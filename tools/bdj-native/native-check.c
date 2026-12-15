/*
 * Original code for Seikou: runs the BD-J C module's allocator natively, over a block in the process's own memory
 * (malloc), as a native host would: lays out a header as Block does for a small maximum, attaches the block, and
 * allocates and frees a few thousand times, checking that allocations never overlap, come zeroed, and leave the
 * header's accounting right. Built and run by native-check.sh (npm run bdj-native:check).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bdj.h"

#define MAX_BYTES (BDJ_HEAP_HEADER_BYTES + 4u * 1024 * 1024)
#define LIMIT (3 * 1024 * 1024)
#define LIVE 16384

static uint8_t *block;
static int failures;

static void fail(const char *what, unsigned step) {
  if (failures++ < 10) fprintf(stderr, "native-check: step %u: %s\n", step, what);
}

static uint32_t word(uint32_t at) {
  uint32_t v;
  memcpy(&v, block + at, 4);
  return v;
}

static void set_word(uint32_t at, uint32_t v) {
  memcpy(block + at, &v, 4);
}

/*
 * What Block.freeSpan does: clear the span's start bit, take it from the bytes in use, and list it, on its size
 * class's list or (over 256 bytes) the large list, after which the C allocator leaves every larger size to TypeScript.
 */
static void release(uint32_t at, uint32_t n) {
  block[BDJ_HEAP_HEADER_BYTES + (at >> 6)] &= (uint8_t)~(1u << ((at >> 3) & 7));
  set_word(BDJ_HEAP_USED, word(BDJ_HEAP_USED) - n);
  if (n <= BDJ_SIZE_CLASS_MAX_BYTES) {
    uint32_t head = BDJ_HEAP_HEADS + (n >> 3) * 4;
    set_word(at, word(head));
    set_word(head, at);
  } else {
    set_word(at, word(BDJ_HEAP_LARGE_HEAD));
    set_word(at + 4, n);
    set_word(BDJ_HEAP_LARGE_HEAD, at);
  }
}

int main(void) {
  /* 8-aligned, zeroed, laid out as Block lays out a new block of MAX_BYTES at most, all of it there from the start */
  block = calloc(1, MAX_BYTES);
  if (block == NULL) return 2;
  uint32_t bitmap = ((MAX_BYTES + 63) / 64 + 7) / 8 * 8;
  uint32_t first = BDJ_HEAP_HEADER_BYTES + 2 * bitmap;
  set_word(BDJ_HEAP_TOP, first);
  set_word(BDJ_HEAP_SIZE, MAX_BYTES);
  set_word(BDJ_HEAP_MAX, MAX_BYTES);
  set_word(BDJ_HEAP_STARTS, BDJ_HEAP_HEADER_BYTES);
  set_word(BDJ_HEAP_STARTS_BYTES, bitmap);
  set_word(BDJ_HEAP_MARKS, BDJ_HEAP_HEADER_BYTES + bitmap);
  set_word(BDJ_HEAP_MARKS_BYTES, bitmap);
  set_word(BDJ_HEAP_LIMIT, LIMIT);
  set_word(BDJ_HEAP_ROOM, LIMIT);
  bdj_attach(block);

  static uint32_t at_of[LIVE], n_of[LIVE];
  static uint8_t fill_of[LIVE];
  unsigned live = 0, allocations = 0, frees = 0, refusals = 0;
  uint64_t live_sum = 0, allocated = 0;
  uint32_t rng = 20261215;
  for (unsigned step = 0; step < 8000; step++) {
    rng = rng * 1664525u + 1013904223u;
    unsigned r = rng >> 8;
    /* the first half only allocates: the room then is the limit less the bytes in use */
    if (step >= 4000 && live > 0 && r % 10 < 4) {
      unsigned i = (r / 10) % live;
      uint32_t at = at_of[i], n = n_of[i];
      for (uint32_t k = 0; k < n; k++) {
        if (block[at + k] != fill_of[i]) {
          fail("an allocation was overwritten", step);
          break;
        }
      }
      release(at, n);
      live_sum -= n;
      at_of[i] = at_of[live - 1];
      n_of[i] = n_of[live - 1];
      fill_of[i] = fill_of[live - 1];
      live--;
      frees++;
      continue;
    }
    uint32_t bytes = (r % 8 < 7) ? r % (BDJ_SIZE_CLASS_MAX_BYTES + 1) : 257 + r % 3000;
    uint32_t n = bytes <= 8 ? 8 : (bytes + 7) & ~7u;
    uint32_t at = bdj_alloc(bytes);
    if (at == 0) {
      refusals++;
      continue;
    }
    if (at % 8 != 0 || at < first || at + n > MAX_BYTES) fail("an allocation outside the block's objects", step);
    for (uint32_t k = 0; k < n; k++) {
      if (block[at + k] != 0) {
        fail("an allocation was not zeroed", step);
        break;
      }
    }
    if (live == LIVE) {
      fail("too many live allocations for the check", step);
      break;
    }
    uint8_t fill = (uint8_t)(1 + allocations % 255);
    memset(block + at, fill, n);
    at_of[live] = at;
    n_of[live] = n;
    fill_of[live] = fill;
    live++;
    allocations++;
    live_sum += n;
    allocated += n;
    if (word(BDJ_HEAP_USED) != live_sum) fail("the bytes in use are not the live sum", step);
    if ((int32_t)word(BDJ_HEAP_ROOM) != (int32_t)(LIMIT - allocated)) fail("the room is not the limit less the bytes allocated", step);
    if (step < 4000 && (int32_t)word(BDJ_HEAP_ROOM) != (int32_t)(LIMIT - word(BDJ_HEAP_USED))) fail("ROOM != LIMIT - USED", step);
    if (word(BDJ_HEAP_ALLOCATIONS) != allocations) fail("the allocation count is wrong", step);
  }
  for (unsigned i = 0; i < live; i++) {
    for (uint32_t k = 0; k < n_of[i]; k++) {
      if (block[at_of[i] + k] != fill_of[i]) {
        fail("an allocation was overwritten (at the end)", 8000);
        break;
      }
    }
  }
  if (allocations < 3000 || frees < 500 || refusals == 0) fail("too few allocations or frees to mean anything", 8000);
  printf("native-check: %u allocations, %u frees, %u refused, %u live (%llu bytes), top %u of %u: %s\n", allocations, frees,
    refusals, live, (unsigned long long)live_sum, word(BDJ_HEAP_TOP), MAX_BYTES, failures == 0 ? "ok" : "FAILED");
  free(block);
  return failures == 0 ? 0 : 1;
}
