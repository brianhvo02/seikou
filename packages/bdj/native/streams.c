/*
 * Original code for Seikou: the C module's kernels over zlib (zlib/, zlib 1.3.1's inflate side, unmodified): CRC-32
 * and Adler-32 over a range of a Java byte[], and inflate streams, one for each java.util.zip.Inflater that has one.
 *
 * zlib works through real pointers. It is handed one into the block only after arrays.h has checked the whole range
 * it will read or write, the pointer being bdj_addr of the range's start, and it keeps none into Java's objects past
 * the call but the window's, which each call sets afresh from a checked array.
 *
 * An inflate stream is named by a handle, an index C checks; never by a pointer. Its state is a struct bdj_stream (the
 * handle that owns it, its window, the pieces handed out so far, whether it is raw, and zlib's z_stream), then zlib's
 * inflate_state, in STREAM_SLOT_BYTES; then its window of INFLATE_WINDOW_BYTES. zlib asks its allocator (bdj_zalloc)
 * for exactly two pieces, the inflate_state at inflateInit2 and the window at the first output; a third request, or
 * one of another size, answers Z_NULL. Nothing is allocated or freed during a stream's life: inflateReset keeps the
 * window, and bdj_zfree does nothing.
 *
 * zlib's state holds pointers it follows and counts it trusts, so it lives where nothing but C can write it:
 *   - In WebAssembly, in a slot of the header's STREAM_ARENA, the slot of handle h being the h-th (handles 1 to the
 *     header's HEAP_STREAM_SLOTS, at most STREAM_SLOTS). The arena lies below the first object, so no reference that
 *     the C loop, a kernel or a native accepts names any of it. A slot's first word is the handle that owns it (0 when
 *     free), which C alone sets. The window is data only, and a Java byte[] of exactly INFLATE_WINDOW_BYTES that
 *     TypeScript allocates before the open and keeps alive (packages/bdj/src/jvm/native/streams.ts); its reference is
 *     kept in the slot, every call checks it with arrays.h's check and sets zlib's window pointer from it. Whatever its
 *     bytes, zlib reads it only within its size, so they can change only what the stream inflates.
 *   - Natively, in memory the host hands over through bdj_stream_memory (STREAM_SLOT_BYTES and the window after it),
 *     outside the block's reservation, by a static table of pointers indexed by handle, 1 to STREAMS_MAX - 1. With no
 *     memory registered every open is refused.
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
/* zlib's own description of its inflate state (inflate.h), to size it and to see the header's progress */
#ifndef ZLIB_INTERNAL
#define ZLIB_INTERNAL
#endif
#include "zlib/inftrees.h"
#include "zlib/inflate.h"

int32_t bdj_crc32_of(uint32_t crc, uint32_t arr, int32_t off, int32_t len, uint32_t *out) {
  uint32_t at;
  uint32_t code = bdj_array_span(arr, 1, off, len, &at);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  /* zlib's uLong is 64 bits wide natively: the CRC is its low 32 */
  *out = (uint32_t)crc32((uLong)crc, (const Bytef *)bdj_addr(at), (uInt)len);
  return BDJ_KERNEL_OK;
}

int32_t bdj_crc32(uint32_t crc, uint32_t arr, int32_t off, int32_t len) {
  uint32_t sum;
  int32_t code = bdj_crc32_of(crc, arr, off, len, &sum);
  if (code != BDJ_KERNEL_OK) return code;
  bdj_result(BDJ_RESULT_SUM, sum);
  return BDJ_KERNEL_OK;
}

int32_t bdj_adler32(uint32_t adler, uint32_t arr, int32_t off, int32_t len) {
  uint32_t at;
  uint32_t code = bdj_array_span(arr, 1, off, len, &at);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  bdj_result(BDJ_RESULT_SUM, (uint32_t)adler32((uLong)adler, (const Bytef *)bdj_addr(at), (uInt)len));
  return BDJ_KERNEL_OK;
}

int32_t bdj_fnv64(uint32_t arr, int32_t off, int32_t len) {
  uint32_t at;
  uint32_t code = bdj_array_span(arr, 1, off, len, &at);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  const uint8_t *p = (const uint8_t *)bdj_addr(at);
  uint64_t h = 0xcbf29ce484222325ull;
  for (int32_t i = 0; i < len; i++) {
    h ^= p[i];
    h *= 0x100000001b3ull;
  }
  bdj_result(BDJ_RESULT_SUM, (uint32_t)h);
  bdj_result(BDJ_RESULT_COUNT, (uint32_t)(h >> 32));
  return BDJ_KERNEL_OK;
}

/* A stream's record, at the start of its slot. */
struct bdj_stream {
  /* the handle the slot belongs to; 0 when free */
  uint32_t handle;
  /* in WebAssembly, the window byte[]'s reference */
  uint32_t window;
  /* the pieces zlib has been handed: 0, 1 (its inflate_state) or 2 (and the window) */
  uint32_t used;
  /* 1 for a raw stream (no zlib wrapper), 0 for a wrapped one */
  uint32_t nowrap;
  z_stream z;
  /*
   * The Adler-32 Java's Inflater.getAdler answers (bdj_inflate_adler): 1 at the open and after a reset; after each
   * inflate whose answer Java takes (Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_BUF_ERROR, or Z_DATA_ERROR for a wrong
   * trailer) the call's RESULT_SUM; after any other answer (a fault inside the data, Z_MEM_ERROR) as it was, though
   * zlib's own sum may have taken in the bytes that call wrote. The one copy of it: TypeScript keeps none.
   */
  uint32_t adler;
};

#define BDJ_ALIGN8(n) (((uint32_t)(n) + 7u) & ~7u)
/* Where zlib's inflate_state starts in a slot, and its size as zlib asks for it. */
#define BDJ_STREAM_PIECE BDJ_ALIGN8(sizeof(struct bdj_stream))
#define BDJ_INFLATE_PIECE BDJ_ALIGN8(sizeof(struct inflate_state))
#define BDJ_WINDOW_BITS 15

_Static_assert(BDJ_STREAM_PIECE + BDJ_INFLATE_PIECE <= BDJ_STREAM_SLOT_BYTES, "a slot must hold a stream's record and zlib's inflate state");
_Static_assert(BDJ_STREAM_SLOT_BYTES % 8 == 0, "slots must stay 8-aligned");
_Static_assert(BDJ_STREAM_ARENA_BYTES == BDJ_STREAM_SLOTS * BDJ_STREAM_SLOT_BYTES, "the arena holds STREAM_SLOTS slots");
_Static_assert(BDJ_STREAM_ARENA % 8 == 0 && BDJ_STREAM_ARENA + BDJ_STREAM_ARENA_BYTES <= BDJ_HEAP_HEADER_BYTES, "the arena lies in the header");
_Static_assert(BDJ_STREAM_SLOTS < BDJ_STREAMS_MAX, "the arena's handles are among the handles");
_Static_assert(BDJ_INFLATE_WINDOW_BYTES == 1u << BDJ_WINDOW_BITS, "the window is zlib's for 15 window bits");
_Static_assert(BDJ_INFLATERS + BDJ_INFLATER_ENTRIES * BDJ_INFLATER_ENTRY_BYTES <= BDJ_HEAP_HEADER_BYTES, "the inflaters' table lies in the header");
_Static_assert((BDJ_INFLATER_ENTRIES & (BDJ_INFLATER_ENTRIES - 1)) == 0 && (BDJ_INFLATER_ENTRIES >> (32 - BDJ_INFLATER_HASH_SHIFT)) == 1, "the inflaters' table is a power of two its hash's shift spans");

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

/* The window zlib is handed: in WebAssembly the elements of the stream's window array, natively the bytes past its slot. */
static inline unsigned char *bdj_window_of(struct bdj_stream *s) {
#ifdef __wasm__
  return (unsigned char *)bdj_addr(s->window + BDJ_OBJECT_HEADER_BYTES);
#else
  return (unsigned char *)s + BDJ_STREAM_SLOT_BYTES;
#endif
}

/* zlib's allocator: its inflate_state, then its window (see the file's head); Z_NULL for anything else. */
static voidpf bdj_zalloc(voidpf opaque, uInt items, uInt size) {
  struct bdj_stream *s = (struct bdj_stream *)opaque;
  uint64_t n = (uint64_t)items * (uint64_t)size;
  if (s->used == 0 && BDJ_ALIGN8(n) == BDJ_INFLATE_PIECE && n <= BDJ_INFLATE_PIECE) {
    s->used = 1;
    return (voidpf)((uint8_t *)s + BDJ_STREAM_PIECE);
  }
  if (s->used == 1 && n == BDJ_INFLATE_WINDOW_BYTES) {
    s->used = 2;
    return (voidpf)bdj_window_of(s);
  }
  return Z_NULL;
}

/* zlib's free: nothing, since the pieces are the slot's and the window's own memory. */
static void bdj_zfree(voidpf opaque, voidpf at) {
  (void)opaque;
  (void)at;
}

/* zlib's inflate state in a stream's slot. */
static inline struct inflate_state *bdj_inflate_state(struct bdj_stream *s) {
  return (struct inflate_state *)(void *)((uint8_t *)s + BDJ_STREAM_PIECE);
}

#ifdef __wasm__
/* The arena slot of `handle` in *s: KERNEL_OK, or KERNEL_BAD_STREAM for a handle outside 1 to the heap's slots. */
static uint32_t bdj_stream_slot(uint32_t handle, struct bdj_stream **s) {
  uint32_t slots = bdj_u32(BDJ_HEAP_STREAM_SLOTS);
  if (slots > BDJ_STREAM_SLOTS) slots = BDJ_STREAM_SLOTS;
  if (handle == 0 || handle > slots) return BDJ_KERNEL_BAD_STREAM;
  *s = (struct bdj_stream *)bdj_addr(BDJ_STREAM_ARENA + (handle - 1) * BDJ_STREAM_SLOT_BYTES);
  return BDJ_KERNEL_OK;
}

/* Whether `ref` is a byte[] of exactly INFLATE_WINDOW_BYTES, by arrays.h's check: a window. */
static int bdj_window_array(uint32_t ref) {
  uint32_t length;
  return bdj_array_length(ref, 1, &length) == BDJ_KERNEL_OK && length == BDJ_INFLATE_WINDOW_BYTES;
}
#else
/* A native build's streams by handle (NULL: not open), and the host's allocator. */
static struct bdj_stream *bdj_streams[BDJ_STREAMS_MAX];
static void *(*bdj_stream_take)(uint32_t bytes);
static void (*bdj_stream_give)(void *at);

void bdj_stream_memory(void *(*take)(uint32_t bytes), void (*give)(void *at)) {
  bdj_stream_take = take;
  bdj_stream_give = give;
}
#endif

/* The open stream `handle` names in *s: KERNEL_OK, or KERNEL_BAD_STREAM (no such handle, not open). */
static uint32_t bdj_stream_find(uint32_t handle, struct bdj_stream **s) {
#ifdef __wasm__
  uint32_t code = bdj_stream_slot(handle, s);
  if (code != BDJ_KERNEL_OK) return code;
  if ((*s)->handle != handle) return BDJ_KERNEL_BAD_STREAM;
#else
  if (handle == 0 || handle >= BDJ_STREAMS_MAX || bdj_streams[handle] == 0) return BDJ_KERNEL_BAD_STREAM;
  *s = bdj_streams[handle];
#endif
  return BDJ_KERNEL_OK;
}

/*
 * The open stream `handle` names, ready for zlib, in *s: in WebAssembly its window array checked again (a byte[] of
 * INFLATE_WINDOW_BYTES) and zlib's window pointer set from it. KERNEL_OK, or KERNEL_BAD_STREAM.
 */
static uint32_t bdj_stream_ready(uint32_t handle, struct bdj_stream **s) {
  uint32_t code = bdj_stream_find(handle, s);
  if (code != BDJ_KERNEL_OK) return code;
#ifdef __wasm__
  if (!bdj_window_array((*s)->window)) return BDJ_KERNEL_BAD_STREAM;
  struct inflate_state *st = bdj_inflate_state(*s);
  if (st->window != Z_NULL) st->window = bdj_window_of(*s);
#endif
  return BDJ_KERNEL_OK;
}

/* RESULT_MESSAGE for zlib's message `msg`: its place in BDJ_INFLATE_MESSAGES from 1, or INFLATE_MESSAGE_OTHER. */
static uint32_t bdj_message_index(const char *msg) {
  if (msg == Z_NULL) return BDJ_INFLATE_MESSAGE_OTHER;
  for (uint32_t i = 0; i < BDJ_INFLATE_MESSAGE_OTHER - 1; i++) {
    const char *want = BDJ_INFLATE_MESSAGES[i];
    for (uint32_t k = 0; msg[k] == want[k]; k++) {
      if (want[k] == 0) return i + 1;
    }
  }
  return BDJ_INFLATE_MESSAGE_OTHER;
}

int32_t bdj_inflate_open(uint32_t handle, uint32_t window, uint32_t nowrap) {
  if (nowrap > 1) return BDJ_KERNEL_BAD_ARGUMENT;
  struct bdj_stream *s;
#ifdef __wasm__
  uint32_t code = bdj_stream_slot(handle, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (s->handle != 0 || !bdj_window_array(window)) return BDJ_KERNEL_BAD_STREAM;
#else
  if (window != 0) return BDJ_KERNEL_BAD_ARGUMENT;
  if (handle == 0 || handle >= BDJ_STREAMS_MAX || bdj_streams[handle] != 0) return BDJ_KERNEL_BAD_STREAM;
  if (bdj_stream_take == 0 || bdj_stream_give == 0) return BDJ_KERNEL_BAD_STREAM;
  s = (struct bdj_stream *)bdj_stream_take(BDJ_STREAM_SLOT_BYTES + BDJ_INFLATE_WINDOW_BYTES);
  if (s == 0) return BDJ_KERNEL_BAD_STREAM;
#endif
  uint8_t *bytes = (uint8_t *)s;
  for (uint32_t i = 0; i < BDJ_STREAM_SLOT_BYTES; i++) bytes[i] = 0;
  s->window = window;
  s->nowrap = nowrap;
  s->adler = 1;
  s->z.zalloc = bdj_zalloc;
  s->z.zfree = bdj_zfree;
  s->z.opaque = (voidpf)s;
  if (inflateInit2(&s->z, nowrap ? -BDJ_WINDOW_BITS : BDJ_WINDOW_BITS) != Z_OK) {
#ifndef __wasm__
    bdj_stream_give(s);
#endif
    return BDJ_KERNEL_BAD_STREAM;
  }
  s->handle = handle;
#ifndef __wasm__
  bdj_streams[handle] = s;
#endif
  return BDJ_KERNEL_OK;
}

/*
 * zlib's inflate of `in_len` bytes at `in_at` (0: none) into `out_len` bytes at `out_at` on the ready stream `s`, as
 * Java's Inflater asks it (Z_PARTIAL_FLUSH; a wrapped stream's header first on its own, so that one asking for a
 * dictionary answers Z_NEED_DICT before its DICTID): zlib's answer, the bytes read and written in *consumed and
 * *written, the sum Java's getAdler then answers in *sum and the message's number (RESULT_MESSAGE) in *message. Keeps
 * that sum as the stream's adler when Java takes the answer; keeps nothing of the input or output past the call.
 */
static int bdj_inflate_run(struct bdj_stream *s, uint32_t in_at, int32_t in_len, uint32_t out_at, int32_t out_len,
                           uint32_t *consumed, uint32_t *written, uint32_t *sum, uint32_t *message) {
  z_stream *z = &s->z;
  struct inflate_state *st = bdj_inflate_state(s);
  z->next_in = in_at != 0 ? (z_const Bytef *)bdj_addr(in_at) : Z_NULL;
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
  *sum = s->nowrap || ret == Z_NEED_DICT ? 1u : (uint32_t)z->adler;
  *message = ret == Z_DATA_ERROR ? bdj_message_index(z->msg) : 0u;
  *consumed = (uint32_t)in_len - (uint32_t)z->avail_in;
  *written = (uint32_t)out_len - (uint32_t)z->avail_out;
  /* the sum Java sees (struct bdj_stream's adler): "incorrect data check" is the last of BDJ_INFLATE_MESSAGES */
  if (ret == Z_OK || ret == Z_STREAM_END || ret == Z_NEED_DICT || ret == Z_BUF_ERROR || (ret == Z_DATA_ERROR && *message == BDJ_INFLATE_MESSAGE_OTHER - 1)) s->adler = *sum;
  z->next_in = Z_NULL;
  z->next_out = Z_NULL;
  z->avail_in = 0;
  z->avail_out = 0;
  return ret;
}

int32_t bdj_inflate(uint32_t handle, uint32_t in, int32_t in_off, int32_t in_len, uint32_t out, int32_t out_off, int32_t out_len) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_ready(handle, &s);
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
  uint32_t consumed, written, sum, message;
  int ret = bdj_inflate_run(s, in != 0 ? in_at : 0, in_len, out_at, out_len, &consumed, &written, &sum, &message);
  bdj_result(BDJ_RESULT_IN, consumed);
  bdj_result(BDJ_RESULT_OUT, written);
  bdj_result(BDJ_RESULT_SUM, sum);
  bdj_result(BDJ_RESULT_ZLIB, (uint32_t)ret);
  bdj_result(BDJ_RESULT_MESSAGE, message);
  return BDJ_KERNEL_OK;
}

/*
 * The stream handle of the inflaters' table's entry for the Inflater handle (low, high) of the JVM whose Inflater
 * class id is `owner`, made by the Inflater `at`'s first inflate: 0 when there is none (linear probing from the
 * handle's hash, as packages/bdj/src/jvm/native/streams.ts enters it, stops at an empty entry).
 */
static uint32_t bdj_inflater_stream(uint32_t low, uint32_t high, uint32_t owner, uint32_t at) {
  uint32_t i = ((low ^ high * BDJ_INFLATER_HASH) * BDJ_INFLATER_HASH) >> BDJ_INFLATER_HASH_SHIFT;
  for (uint32_t k = 0; k < BDJ_INFLATER_ENTRIES; k++, i = (i + 1) & (BDJ_INFLATER_ENTRIES - 1)) {
    uint32_t e = BDJ_INFLATERS + i * BDJ_INFLATER_ENTRY_BYTES;
    uint32_t stream = bdj_u32(e + BDJ_INFLATER_STREAM);
    if (stream == 0) return 0;
    if (bdj_u32(e + BDJ_INFLATER_KEY_LOW) == low && bdj_u32(e + BDJ_INFLATER_KEY_HIGH) == high && bdj_u32(e + BDJ_INFLATER_OWNER) == owner) {
      return bdj_u32(e + BDJ_INFLATER_AT) == at ? stream : 0;
    }
  }
  return 0;
}

uint32_t bdj_call_inflate_bytes(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t r = C_ARG(0), low = C_ARG(1), high = C_ARG_HIGH(1), b = C_ARG(3);
  int32_t b_off = (int32_t)C_ARG(4), b_len = (int32_t)C_ARG(5);
  uint32_t cls = C_PARAM(p, BDJ_C_PARAMS_INFLATE_BYTES_CLASS);
  /* the receiver: assignable to this JVM's Inflater, its fields inside it */
  uint32_t rec = r == 0 ? 0 : object_class(first, top, r);
  if (rec == 0 || bdj_live_class(cls) == 0 || !bdj_is_assignable(bdj_u32(r + BDJ_OBJECT_CLASS), cls)) return BDJ_C_LEAVE;
  uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
  uint32_t f_buf = C_PARAM(p, BDJ_C_PARAMS_INFLATE_BYTES_BUF), f_off = C_PARAM(p, BDJ_C_PARAMS_INFLATE_BYTES_OFF);
  uint32_t f_len = C_PARAM(p, BDJ_C_PARAMS_INFLATE_BYTES_LEN), f_fin = C_PARAM(p, BDJ_C_PARAMS_INFLATE_BYTES_FINISHED);
  uint32_t f_dict = C_PARAM(p, BDJ_C_PARAMS_INFLATE_BYTES_NEED_DICT);
  if (!int_field_ok(f_buf, size) || !int_field_ok(f_off, size) || !int_field_ok(f_len, size) || !int_field_ok(f_fin, size) || !int_field_ok(f_dict, size)) return BDJ_C_LEAVE;
  if (!BDJ_REF_OK(first, top, r, size)) return BDJ_C_LEAVE;
  /* the stream: this JVM's entry for the handle, made by this receiver; open, ready, past a wrapped header, not failed */
  uint32_t handle = bdj_inflater_stream(low, high, cls, r);
  struct bdj_stream *s;
  if (handle == 0 || bdj_stream_ready(handle, &s) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  int mode = bdj_inflate_state(s)->mode;
  if ((!s->nowrap && (mode == HEAD || mode == DICTID)) || mode == BAD || mode == MEM) return BDJ_C_LEAVE;
  /* the input the fields name (none when buf is null) and the output, each inside its byte[] */
  uint32_t buf = bdj_u32(r + f_buf);
  int32_t in_off = bdj_i32(r + f_off), in_len = bdj_i32(r + f_len);
  uint32_t in_at = 0, out_at;
  if (buf != 0 && bdj_array_span(buf, 1, in_off, in_len, &in_at) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  if (buf == 0) in_len = 0;
  if (bdj_array_span(b, 1, b_off, b_len, &out_at) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  uint32_t consumed, written, sum, message;
  int ret = bdj_inflate_run(s, buf != 0 ? in_at : 0, in_len, out_at, b_len, &consumed, &written, &sum, &message);
  /* a fault stays in zlib's BAD or MEM mode, which the native finds again, reading and writing nothing */
  if (ret != Z_OK && ret != Z_STREAM_END && ret != Z_NEED_DICT && ret != Z_BUF_ERROR) return BDJ_C_LEAVE;
  if (buf != 0) {
    bdj_set_u32(r + f_off, (uint32_t)in_off + consumed);
    bdj_set_u32(r + f_len, (uint32_t)in_len - consumed);
  }
  if (ret == Z_STREAM_END) bdj_set_u32(r + f_fin, 1);
  if (ret == Z_NEED_DICT) bdj_set_u32(r + f_dict, 1);
  *work = consumed + written;
  bdj_set_u64(args, written);
  return BDJ_C_DONE;
}

int32_t bdj_inflate_reset(uint32_t handle) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_ready(handle, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (inflateReset(&s->z) != Z_OK) return BDJ_KERNEL_BAD_STREAM;
  s->adler = 1;
  return BDJ_KERNEL_OK;
}

int32_t bdj_inflate_adler(uint32_t handle) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_find(handle, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  bdj_result(BDJ_RESULT_SUM, s->adler);
  return BDJ_KERNEL_OK;
}

int32_t bdj_inflate_close(uint32_t handle) {
  struct bdj_stream *s;
  uint32_t code = bdj_stream_find(handle, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  /* zlib's end frees through bdj_zfree, which does nothing; the window array is not touched */
  inflateEnd(&s->z);
  s->handle = 0;
#ifndef __wasm__
  bdj_streams[handle] = 0;
  bdj_stream_give(s);
#endif
  return BDJ_KERNEL_OK;
}
