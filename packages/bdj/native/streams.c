/*
 * Original code for Seikou: the C module's kernels over zlib (zlib/, zlib 1.3.1's inflate side, unmodified): CRC-32
 * and Adler-32 over a range of a Java byte[], and inflate streams, one for each java.util.zip.Inflater that has one.
 *
 * zlib works through real pointers. It is handed one only after arrays.h has checked the whole range it will read or
 * write, the pointer being bdj_addr of the range's start, and it keeps none into the block past the call.
 *
 * An inflate stream is named by a handle, 1 to STREAMS_MAX - 1, an index C checks; never by a pointer. Its state is
 * INFLATE_STATE_BYTES of memory holding a struct bdj_stream (zlib's z_stream, then the bytes handed out so far and
 * whether the stream is raw), then zlib's inflate_state, then its 32 KiB window, each piece 8-aligned. zlib asks its
 * allocator (bdj_zalloc) for exactly those two pieces, the state at inflateInit2 and the window at the first output,
 * and is given them from the state's own memory; a third request, or one of another size, answers Z_NULL. Nothing is
 * allocated or freed during a stream's life: inflateReset keeps the window, and bdj_zfree does nothing.
 *
 * Where a stream's state lives differs by build, because zlib keeps real pointers in it:
 *   - In WebAssembly it is the elements of a Java byte[] of exactly INFLATE_STATE_BYTES that TypeScript allocates and
 *     keeps alive (packages/bdj/src/jvm/native/streams.ts), named by the word for the handle in the stream table, an
 *     untraced table object of STREAMS_MAX words whose payload address is in the header's HEAP_STREAMS. Java can reach
 *     that memory with a forged reference, so every call checks the table, the entry (a byte[] of exactly that size,
 *     by arrays.h's check) and the state (bdj_stream_sane: every pointer zlib would follow at the address it must
 *     have, every count inside the arrays it indexes) before zlib runs. What a forged state can still do is make zlib
 *     read or write elsewhere in the module's memory, which bytecode can do already and the sandbox contains.
 *   - Natively it is memory the host hands over through bdj_stream_memory, outside the block's reservation, which no
 *     Java reference can name; the table is a static array of those pointers. With no memory registered every open is
 *     refused.
 *
 * What Java sees is what packages/bdj/src/jvm/natives/zip.ts's own inflater shows, with zlib's messages: a preset
 * dictionary is never set (a stream that asks for one reports Z_NEED_DICT with its two header bytes consumed and an
 * Adler-32 of 1, as often as it is asked), and a raw stream's Adler-32 is 1.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "zlib/zlib.h"
/* zlib's own description of its inflate state (inflate.h), read here to check it and to see the header's progress */
#ifndef ZLIB_INTERNAL
#define ZLIB_INTERNAL
#endif
#include "zlib/inftrees.h"
#include "zlib/inflate.h"

int32_t bdj_crc32(uint32_t crc, uint32_t arr, int32_t off, int32_t len) {
  uint32_t at;
  uint32_t code = bdj_array_span(arr, 1, off, len, &at);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  /* zlib's uLong is 64 bits wide natively: the CRC is its low 32 */
  bdj_result(BDJ_RESULT_SUM, (uint32_t)crc32((uLong)crc, (const Bytef *)bdj_addr(at), (uInt)len));
  return BDJ_KERNEL_OK;
}

int32_t bdj_adler32(uint32_t adler, uint32_t arr, int32_t off, int32_t len) {
  uint32_t at;
  uint32_t code = bdj_array_span(arr, 1, off, len, &at);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  bdj_result(BDJ_RESULT_SUM, (uint32_t)adler32((uLong)adler, (const Bytef *)bdj_addr(at), (uInt)len));
  return BDJ_KERNEL_OK;
}

/* The start of a stream's state: zlib's stream record, then the allocator's own two words. */
struct bdj_stream {
  z_stream z;
  /* the bytes of the state handed out so far, this record's included */
  uint32_t used;
  /* 1 for a raw stream (no zlib wrapper), 0 for a wrapped one */
  uint32_t nowrap;
};

#define BDJ_ALIGN8(n) (((uint32_t)(n) + 7u) & ~7u)
/* Where each piece of the state starts, and the window's size (zlib's for 15 window bits). */
#define BDJ_STREAM_PIECE BDJ_ALIGN8(sizeof(struct bdj_stream))
#define BDJ_INFLATE_PIECE BDJ_ALIGN8(sizeof(struct inflate_state))
#define BDJ_WINDOW_BYTES 32768u
#define BDJ_WINDOW_BITS 15

_Static_assert(BDJ_STREAM_PIECE + BDJ_INFLATE_PIECE + BDJ_WINDOW_BYTES <= BDJ_INFLATE_STATE_BYTES,
               "a stream's record, zlib's inflate state and its window must fit INFLATE_STATE_BYTES");

/*
 * zlib's messages for a corrupt stream, in the order RESULT_MESSAGE numbers them from 1 (packages/bdj/src/jvm/native/
 * streams.ts INFLATE_MESSAGES has the same list, which packages/bdj/src/jvm/zip.ts throws too).
 */
static const char *const BDJ_INFLATE_MESSAGES[BDJ_INFLATE_MESSAGE_OTHER - 1] = {
  "incorrect header check",
  "unknown compression method",
  "invalid window size",
  "invalid block type",
  "invalid stored block lengths",
  "too many length or distance symbols",
  "invalid code lengths set",
  "invalid bit length repeat",
  "invalid code -- missing end-of-block",
  "invalid literal/lengths set",
  "invalid distances set",
  "invalid literal/length code",
  "invalid distance code",
  "invalid distance too far back",
  "incorrect data check",
};

/* zlib's allocator: the state's next piece, for the two requests zlib makes (see the file's head); Z_NULL otherwise. */
static voidpf bdj_zalloc(voidpf opaque, uInt items, uInt size) {
  struct bdj_stream *s = (struct bdj_stream *)opaque;
  uint64_t n = ((uint64_t)items * (uint64_t)size + 7u) & ~(uint64_t)7u;
  uint32_t used = s->used;
  if (used == BDJ_STREAM_PIECE ? n != BDJ_INFLATE_PIECE : used == BDJ_STREAM_PIECE + BDJ_INFLATE_PIECE ? n != BDJ_WINDOW_BYTES : 1) return Z_NULL;
  s->used = used + (uint32_t)n;
  return (voidpf)((uint8_t *)s + used);
}

/* zlib's free: nothing, since the pieces are the state's own memory, given back with it. */
static void bdj_zfree(voidpf opaque, voidpf at) {
  (void)opaque;
  (void)at;
}

#ifndef __wasm__
/* A native build's streams: their state's memory by handle (NULL: not open), and the host's allocator. */
static struct bdj_stream *bdj_streams[BDJ_STREAMS_MAX];
static void *(*bdj_stream_take)(uint32_t bytes);
static void (*bdj_stream_give)(void *at);

void bdj_stream_memory(void *(*take)(uint32_t bytes), void (*give)(void *at)) {
  bdj_stream_take = take;
  bdj_stream_give = give;
}
#endif

#ifdef __wasm__
/*
 * The offset of the stream table's word for `handle` (1 to STREAMS_MAX - 1) in *slot: KERNEL_OK; KERNEL_BAD_STREAM for
 * another handle, or when HEAP_STREAMS names no table: 0, or not the payload of an object that starts there (its start
 * bit), lies below HEAP_TOP and holds at least STREAMS_MAX words by its length word.
 */
static uint32_t bdj_stream_slot(uint32_t handle, uint32_t *slot) {
  if (handle == 0 || handle >= BDJ_STREAMS_MAX) return BDJ_KERNEL_BAD_STREAM;
  uint32_t table = bdj_u32(BDJ_HEAP_STREAMS);
  uint32_t first = bdj_u32(BDJ_HEAP_MARKS) + bdj_u32(BDJ_HEAP_MARKS_BYTES);
  uint32_t top = bdj_u32(BDJ_HEAP_TOP);
  if (table < BDJ_OBJECT_HEADER_BYTES) return BDJ_KERNEL_BAD_STREAM;
  uint32_t object = table - BDJ_OBJECT_HEADER_BYTES;
  if (!BDJ_REF_OK(first, top, object, BDJ_OBJECT_HEADER_BYTES + (uint64_t)BDJ_STREAMS_MAX * 4u)) return BDJ_KERNEL_BAD_STREAM;
  if (((bdj_u8(bdj_u32(BDJ_HEAP_STARTS) + (object >> 6)) >> ((object >> 3) & 7)) & 1) == 0) return BDJ_KERNEL_BAD_STREAM;
  if (bdj_u32(object + BDJ_OBJECT_LENGTH) < BDJ_STREAMS_MAX) return BDJ_KERNEL_BAD_STREAM;
  *slot = table + handle * 4u;
  return BDJ_KERNEL_OK;
}

/* Whether `ref` is a byte[] of exactly INFLATE_STATE_BYTES (arrays.h's check): a state's array. */
static int bdj_state_array(uint32_t ref) {
  uint32_t length;
  return bdj_array_length(ref, 1, &length) == BDJ_KERNEL_OK && length == BDJ_INFLATE_STATE_BYTES;
}
#endif

/* The open stream `handle` names in *s: KERNEL_OK, or KERNEL_BAD_STREAM (no such handle, not open, a bad state array). */
static uint32_t bdj_stream_find(uint32_t handle, struct bdj_stream **s) {
#ifdef __wasm__
  uint32_t slot;
  uint32_t code = bdj_stream_slot(handle, &slot);
  if (code != BDJ_KERNEL_OK) return code;
  uint32_t state = bdj_u32(slot);
  if (state == 0 || !bdj_state_array(state)) return BDJ_KERNEL_BAD_STREAM;
  *s = (struct bdj_stream *)bdj_addr(state + BDJ_OBJECT_HEADER_BYTES);
#else
  if (handle == 0 || handle >= BDJ_STREAMS_MAX || bdj_streams[handle] == 0) return BDJ_KERNEL_BAD_STREAM;
  *s = bdj_streams[handle];
#endif
  return BDJ_KERNEL_OK;
}

/* zlib's inflate state inside a stream's state. */
static inline struct inflate_state *bdj_inflate_state(struct bdj_stream *s) {
  return (struct inflate_state *)(void *)((uint8_t *)s + BDJ_STREAM_PIECE);
}

#ifdef __wasm__
/* Whether a pointer zlib keeps lies in [from, from + bytes). */
static inline int bdj_inside(const void *p, const void *from, uint32_t bytes) {
  uintptr_t at = (uintptr_t)p;
  uintptr_t start = (uintptr_t)from;
  return at >= start && at - start < bytes;
}
#endif

/*
 * KERNEL_OK when a stream's state is one zlib can be run on: its record's pointers are the ones bdj_inflate_open set
 * (zlib's state, the allocator, its own address), the allocator has handed out one or both pieces, zlib's state points
 * back at the record, its mode is one of zlib's, the window is absent or the state's own with counts inside it, the
 * window bits are 15, the check of distances too far back is on, and the counts zlib indexes its tables and arrays by
 * are inside them; in WebAssembly also that the code tables zlib follows are in the state's own space or in the module's
 * static data (zlib's fixed tables). KERNEL_BAD_STREAM otherwise. zlib's own state check (inflateStateCheck) covers
 * less, and in WebAssembly the state is memory Java can reach.
 */
static uint32_t bdj_stream_sane(struct bdj_stream *s) {
  z_stream *z = &s->z;
  struct inflate_state *st = bdj_inflate_state(s);
  if (z->state != (struct internal_state *)(void *)st || z->zalloc != bdj_zalloc || z->zfree != bdj_zfree || z->opaque != (voidpf)s) return BDJ_KERNEL_BAD_STREAM;
  if (s->used != BDJ_STREAM_PIECE + BDJ_INFLATE_PIECE && s->used != BDJ_STREAM_PIECE + BDJ_INFLATE_PIECE + BDJ_WINDOW_BYTES) return BDJ_KERNEL_BAD_STREAM;
  if (s->nowrap > 1 || st->wrap != (s->nowrap ? 0 : 5)) return BDJ_KERNEL_BAD_STREAM;
  if (st->strm != z || st->mode < HEAD || st->mode > SYNC) return BDJ_KERNEL_BAD_STREAM;
  unsigned char *window = (unsigned char *)st + BDJ_INFLATE_PIECE;
  if (st->window != Z_NULL && (st->window != window || s->used != BDJ_STREAM_PIECE + BDJ_INFLATE_PIECE + BDJ_WINDOW_BYTES)) return BDJ_KERNEL_BAD_STREAM;
  if (st->wbits != BDJ_WINDOW_BITS || (st->wsize != 0 && (st->wsize != BDJ_WINDOW_BYTES || st->window == Z_NULL))) return BDJ_KERNEL_BAD_STREAM;
  if (st->whave > st->wsize || st->wnext > st->wsize || st->sane != 1) return BDJ_KERNEL_BAD_STREAM;
  if (st->bits > 32 || st->lenbits > 9 || st->distbits > 6) return BDJ_KERNEL_BAD_STREAM;
  if (st->ncode > 19 || st->nlen > 288 || st->ndist > 32 || st->have > 320) return BDJ_KERNEL_BAD_STREAM;
#ifdef __wasm__
  const uint32_t codes = (uint32_t)sizeof(st->codes);
  const void *area = (const void *)(uintptr_t)BDJ_NATIVE_AREA;
  if (!bdj_inside(st->next, st->codes, codes + 1)) return BDJ_KERNEL_BAD_STREAM;
  if (!bdj_inside(st->lencode, st->codes, codes) && !bdj_inside(st->lencode, area, BDJ_NATIVE_AREA_BYTES)) return BDJ_KERNEL_BAD_STREAM;
  if (!bdj_inside(st->distcode, st->codes, codes) && !bdj_inside(st->distcode, area, BDJ_NATIVE_AREA_BYTES)) return BDJ_KERNEL_BAD_STREAM;
#endif
  return BDJ_KERNEL_OK;
}

/*
 * RESULT_MESSAGE for zlib's message `msg`: its place in BDJ_INFLATE_MESSAGES from 1, compared byte by byte; or
 * INFLATE_MESSAGE_OTHER for none, another text, or (in WebAssembly, where the state is memory Java can reach) a
 * pointer outside the module's static data, where zlib's texts are.
 */
static uint32_t bdj_message_index(const char *msg) {
  if (msg == Z_NULL) return BDJ_INFLATE_MESSAGE_OTHER;
#ifdef __wasm__
  uintptr_t at = (uintptr_t)msg;
  if (at < BDJ_NATIVE_AREA || at >= BDJ_NATIVE_AREA + BDJ_NATIVE_AREA_BYTES) return BDJ_INFLATE_MESSAGE_OTHER;
  uintptr_t room = BDJ_NATIVE_AREA + BDJ_NATIVE_AREA_BYTES - at;
#else
  uintptr_t room = UINTPTR_MAX;
#endif
  for (uint32_t i = 0; i < BDJ_INFLATE_MESSAGE_OTHER - 1; i++) {
    const char *want = BDJ_INFLATE_MESSAGES[i];
    for (uintptr_t k = 0; k < room && msg[k] == want[k]; k++) {
      if (want[k] == 0) return i + 1;
    }
  }
  return BDJ_INFLATE_MESSAGE_OTHER;
}

int32_t bdj_inflate_open(uint32_t handle, uint32_t state, uint32_t nowrap) {
  if (nowrap > 1) return BDJ_KERNEL_BAD_ARGUMENT;
  struct bdj_stream *s;
#ifdef __wasm__
  uint32_t slot;
  uint32_t code = bdj_stream_slot(handle, &slot);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (bdj_u32(slot) != 0 || !bdj_state_array(state)) return BDJ_KERNEL_BAD_STREAM;
  s = (struct bdj_stream *)bdj_addr(state + BDJ_OBJECT_HEADER_BYTES);
#else
  if (state != 0) return BDJ_KERNEL_BAD_ARGUMENT;
  if (handle == 0 || handle >= BDJ_STREAMS_MAX || bdj_streams[handle] != 0) return BDJ_KERNEL_BAD_STREAM;
  if (bdj_stream_take == 0 || bdj_stream_give == 0) return BDJ_KERNEL_BAD_STREAM;
  s = (struct bdj_stream *)bdj_stream_take(BDJ_INFLATE_STATE_BYTES);
  if (s == 0) return BDJ_KERNEL_BAD_STREAM;
#endif
  /* all of the state zeroed, so that every field bdj_stream_sane reads has a value before zlib sets it */
  uint8_t *bytes = (uint8_t *)s;
  for (uint32_t i = 0; i < BDJ_INFLATE_STATE_BYTES; i++) bytes[i] = 0;
  s->used = BDJ_STREAM_PIECE;
  s->nowrap = nowrap;
  s->z.zalloc = bdj_zalloc;
  s->z.zfree = bdj_zfree;
  s->z.opaque = (voidpf)s;
  if (inflateInit2(&s->z, nowrap ? -BDJ_WINDOW_BITS : BDJ_WINDOW_BITS) != Z_OK) {
#ifndef __wasm__
    bdj_stream_give(s);
#endif
    return BDJ_KERNEL_BAD_STREAM;
  }
#ifdef __wasm__
  bdj_set_u32(slot, state);
#else
  bdj_streams[handle] = s;
#endif
  return BDJ_KERNEL_OK;
}

int32_t bdj_inflate(uint32_t handle, uint32_t in, int32_t in_off, int32_t in_len, uint32_t out, int32_t out_off, int32_t out_len) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_find(handle, &s);
  if (code == BDJ_KERNEL_OK) code = bdj_stream_sane(s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  uint32_t in_at = 0;
  if (in != 0) {
    code = bdj_array_span(in, 1, in_off, in_len, &in_at);
    if (code != BDJ_KERNEL_OK) return (int32_t)code;
  } else if (in_len != 0) {
    return BDJ_KERNEL_BAD_ARRAY;
  }
  uint32_t out_at;
  code = bdj_array_span(out, 1, out_off, out_len, &out_at);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;

  z_stream *z = &s->z;
  struct inflate_state *st = bdj_inflate_state(s);
  z->next_in = in != 0 ? (z_const Bytef *)bdj_addr(in_at) : Z_NULL;
  z->avail_in = (uInt)in_len;
  z->next_out = (Bytef *)bdj_addr(out_at);
  z->avail_out = (uInt)out_len;
  int ret;
  if (!s->nowrap && st->mode == DICTID) {
    /* a stream that asked for a dictionary goes on asking, consuming nothing */
    ret = Z_NEED_DICT;
  } else {
    int asked = 0;
    if (!s->nowrap && st->mode == HEAD) {
      /* the header's two bytes alone first, so that a stream asking for a dictionary stops before its DICTID */
      uLong taken = z->total_in;
      uInt cap = taken < 2 ? (uInt)(2 - taken) : 0;
      uInt rest = 0;
      if (z->avail_in > cap) {
        rest = z->avail_in - cap;
        z->avail_in = cap;
      }
      ret = inflate(z, Z_PARTIAL_FLUSH);
      z->avail_in += rest;
      asked = st->mode == DICTID;
    }
    ret = asked ? Z_NEED_DICT : inflate(z, Z_PARTIAL_FLUSH);
  }
  bdj_result(BDJ_RESULT_IN, (uint32_t)in_len - (uint32_t)z->avail_in);
  bdj_result(BDJ_RESULT_OUT, (uint32_t)out_len - (uint32_t)z->avail_out);
  bdj_result(BDJ_RESULT_SUM, s->nowrap || ret == Z_NEED_DICT ? 1u : (uint32_t)z->adler);
  bdj_result(BDJ_RESULT_ZLIB, (uint32_t)ret);
  bdj_result(BDJ_RESULT_MESSAGE, ret == Z_DATA_ERROR ? bdj_message_index(z->msg) : 0u);
  /* nothing of the block is kept past the call */
  z->next_in = Z_NULL;
  z->next_out = Z_NULL;
  z->avail_in = 0;
  z->avail_out = 0;
  return BDJ_KERNEL_OK;
}

int32_t bdj_inflate_reset(uint32_t handle) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_find(handle, &s);
  if (code == BDJ_KERNEL_OK) code = bdj_stream_sane(s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  return inflateReset(&s->z) == Z_OK ? BDJ_KERNEL_OK : BDJ_KERNEL_BAD_STREAM;
}

int32_t bdj_inflate_close(uint32_t handle) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_find(handle, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  /* zlib's end only over a state that passes the check (inflateEnd calls through its pointers); the entry goes either way */
  code = bdj_stream_sane(s);
  if (code == BDJ_KERNEL_OK) inflateEnd(&s->z);
#ifdef __wasm__
  uint32_t slot;
  if (bdj_stream_slot(handle, &slot) == BDJ_KERNEL_OK) bdj_set_u32(slot, 0);
#else
  bdj_streams[handle] = 0;
  if (bdj_stream_give != 0) bdj_stream_give(s);
#endif
  return (int32_t)code;
}
