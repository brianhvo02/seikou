/*
 * Seikou's 3D video decoder shim over edge264 (H.264 High and MVC stereo): access units in, pictures out, with the two
 * views of a pair laid side by side in one I420 picture.
 * Copyright (c) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten/emscripten.h>
#include "edge264.h"

/* A decoded picture waiting for mvc_receive: tightly packed I420, of twice a view's width when it is a pair. */
typedef struct Picture {
  struct Picture *next;
  int width;
  int height;
  int stereo;
  size_t size;
  uint8_t data[];
} Picture;

typedef struct Mvc {
  Edge264Decoder *dec;
  /* Non-zero: the base view is the right eye's, so it goes in the right half. */
  int base_is_right;
  Picture *head;
  Picture *tail;
  /* The picture mvc_receive took. */
  Picture *current;
} Mvc;

static void drop_queue(Mvc *m) {
  while (m->head) {
    Picture *p = m->head;
    m->head = p->next;
    free(p);
  }
  m->tail = NULL;
  free(m->current);
  m->current = NULL;
}

/* Copies `rows` rows of one plane of one or two views (side by side) to `out`; returns where the next plane goes. */
static uint8_t *copy_plane(uint8_t *out, const uint8_t *left, const uint8_t *right, int width, int rows, int stride) {
  for (int y = 0; y < rows; y++) {
    memcpy(out, left + (size_t)y * stride, width);
    out += width;
    if (right) {
      memcpy(out, right + (size_t)y * stride, width);
      out += width;
    }
  }
  return out;
}

/* Moves every picture the decoder has ready onto the queue. Returns 0, or -1 when out of memory. */
static int collect(Mvc *m) {
  Edge264Frame f;
  while (!edge264_get_frame(m->dec, &f, 0)) {
    if (f.bit_depth_Y != 8 || f.bit_depth_C != 8) continue;
    int stereo = f.samples_mvc[0] != NULL;
    int views = stereo ? 2 : 1;
    size_t size = (size_t)views * ((size_t)f.width_Y * f.height_Y + 2 * (size_t)f.width_C * f.height_C);
    Picture *p = malloc(sizeof(Picture) + size);
    if (!p) return -1;
    const uint8_t *const *left = stereo && m->base_is_right ? f.samples_mvc : f.samples;
    const uint8_t *const *right = stereo ? (m->base_is_right ? f.samples : f.samples_mvc) : NULL;
    uint8_t *out = p->data;
    out = copy_plane(out, left[0], right ? right[0] : NULL, f.width_Y, f.height_Y, f.stride_Y);
    out = copy_plane(out, left[1], right ? right[1] : NULL, f.width_C, f.height_C, f.stride_C);
    copy_plane(out, left[2], right ? right[2] : NULL, f.width_C, f.height_C, f.stride_C);
    p->next = NULL;
    p->width = views * f.width_Y;
    p->height = f.height_Y;
    p->stereo = stereo;
    p->size = size;
    if (m->tail) m->tail->next = p;
    else m->head = p;
    m->tail = p;
  }
  return 0;
}

EMSCRIPTEN_KEEPALIVE void mvc_close(Mvc *m) {
  if (!m) return;
  drop_queue(m);
  edge264_free(&m->dec);
  free(m);
}

/* Opens a decoder; `base_is_right` puts the base view in the right half of a pair. Returns a handle, 0 when it cannot be opened. */
EMSCRIPTEN_KEEPALIVE Mvc *mvc_open(int base_is_right) {
  Mvc *m = calloc(1, sizeof(Mvc));
  if (!m) return NULL;
  m->base_is_right = base_is_right;
  m->dec = edge264_alloc(0, NULL, NULL, 0, NULL, NULL, NULL);
  if (!m->dec) {
    free(m);
    return NULL;
  }
  return m;
}

/*
 * Decodes the NAL units of `length` bytes of Annex B at `input` (whole units, each after a start code). Returns the
 * units the decoder refused as unsupported or broken, or -1 when out of memory.
 */
EMSCRIPTEN_KEEPALIVE int mvc_push(Mvc *m, const uint8_t *input, int length) {
  const uint8_t *end = input + length;
  const uint8_t *nal = edge264_find_start_code(input, end, 0);
  int refused = 0;
  if (nal >= end) return 0;
  nal += 3;
  while (nal < end) {
    const uint8_t *next = edge264_find_start_code(nal, end, 0);
    int res = edge264_decode_NAL(m->dec, nal, next, NULL, NULL);
    if (res == ENOBUFS) { /* the decoder holds as many pictures as it can: take them and give it the unit again */
      if (collect(m) < 0) return -1;
      continue;
    }
    if (res == ENOMEM) return -1;
    if (res == ENOTSUP || res == EBADMSG) refused++;
    nal = next < end ? next + 3 : end;
  }
  return collect(m) < 0 ? -1 : refused;
}

/* Ends the stream: every picture still held comes out. Returns 0, or -1 when out of memory. */
EMSCRIPTEN_KEEPALIVE int mvc_flush(Mvc *m) {
  static const uint8_t nothing[1] = {0};
  for (;;) {
    int res = edge264_decode_NAL(m->dec, nothing, nothing, NULL, NULL);
    if (collect(m) < 0) return -1;
    if (res != ENOBUFS) return 0;
  }
}

/* Drops every picture held (a seek); decoding starts again at the next key picture. */
EMSCRIPTEN_KEEPALIVE void mvc_reset(Mvc *m) {
  edge264_flush(m->dec);
  drop_queue(m);
}

/* Takes the next picture for the accessors: 1, or 0 when none is ready. */
EMSCRIPTEN_KEEPALIVE int mvc_receive(Mvc *m) {
  free(m->current);
  m->current = m->head;
  if (!m->head) return 0;
  m->head = m->head->next;
  if (!m->head) m->tail = NULL;
  return 1;
}

EMSCRIPTEN_KEEPALIVE const uint8_t *mvc_picture_data(Mvc *m) { return m->current ? m->current->data : NULL; }
EMSCRIPTEN_KEEPALIVE int mvc_picture_size(Mvc *m) { return m->current ? (int)m->current->size : 0; }
EMSCRIPTEN_KEEPALIVE int mvc_picture_width(Mvc *m) { return m->current ? m->current->width : 0; }
EMSCRIPTEN_KEEPALIVE int mvc_picture_height(Mvc *m) { return m->current ? m->current->height : 0; }
EMSCRIPTEN_KEEPALIVE int mvc_picture_stereo(Mvc *m) { return m->current ? m->current->stereo : 0; }
