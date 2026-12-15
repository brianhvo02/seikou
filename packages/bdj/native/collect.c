/*
 * Original code for Seikou: the block's mark-and-sweep collector in C, deciding as the TypeScript collector
 * (packages/bdj/src/jvm/collector.ts) decides and leaving the same bytes: the same objects marked, the same objects
 * freed in the same order onto the same free lists, the same accounting, the same poison in the stress mode, and the
 * same error, by a COLLECT_ result TypeScript turns into the Error its own collector throws.
 *
 * What it is given. TypeScript gathers the roots its sources name (it has checked every exact root already) and writes
 * them, with a collection record (layout.json, "collection record"), the list of the native threads' records and room
 * for a mark stack, into the collector's reserve at HEAP_TOP (HEAP_RESERVE, which no allocation takes); HEAP_COLLECTION
 * names the record. The shape of every class id is the payload of a table object of TypeScript's, written again before
 * every collection. The C code marks from the roots and, conservatively, from every listed thread's values (as
 * threads-native.ts scanThread does), then sweeps. When the roots do not fit the reserve at once, TypeScript makes
 * several calls, all but the last with COLLECT_MORE: each marks and drains, and the last finishes the marking and sweeps.
 *
 * Trust. The record and its regions are TypeScript's, written just before the call, and still checked: the record's
 * regions between HEAP_TOP and HEAP_SIZE, the shapes inside one live object below HEAP_TOP, every shape entry well
 * formed. Everything else it reads is heap contents, which code that forges references can overwrite (class words,
 * lengths, reference fields, thread records and frames), so:
 * - an object is read only after its start bit is found (a start bit is set only by an allocation: nothing Java can
 *   write reaches the bitmaps), and its fields or elements only once its whole extent, by its class's shape and its
 *   length word in 64-bit arithmetic, lies below HEAP_TOP (COLLECT_PAST_TOP otherwise, which the TypeScript collector
 *   answers too);
 * - a thread's frames and values are read only where a thread's areas can be, among the objects below HEAP_TOP, a word
 *   anywhere else counting as 0 (as threads-native.ts reads it, so that both collectors read the same words whatever
 *   the record says, and neither reads the reserve or the C module's own area), with offsets in 32-bit arithmetic that
 *   wraps as TypeScript's `>>> 2` does, from the 4-aligned word an address falls in; a depth past THREAD_MAX_FRAMES is
 *   an error, so a forged one cannot make either side loop for billions of frames;
 * - the heap's header is checked first (COLLECT_BAD_HEAP);
 * - nothing follows a free list: the sweep pushes onto the lists' heads and never reads a link, so a forged list,
 *   cycles included, cannot stop it.
 * Every loop is bounded by the heap (objects, bitmap bytes, a thread's slots below HEAP_SIZE) and there is no
 * recursion: marking is a stack in the block, and when it is full a marked object is left unstacked and found again by
 * a pass over the marked objects in address order (each such pass marks at least one more object, so there are at most
 * as many passes as objects). Every access goes through bdj.h's accessors with a 32-bit offset.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "bdj.h"

/* What one collection works with: offsets and counts only, read from the header and the record once. */
typedef struct {
  uint32_t first;     /* the first object's offset */
  uint32_t top;       /* HEAP_TOP */
  uint32_t size;      /* HEAP_SIZE */
  uint32_t starts;    /* the start bitmap */
  uint32_t marks;     /* the mark bitmap */
  uint32_t shapes;
  uint32_t shape_count;
  uint32_t refs;
  uint32_t ref_count;
  uint32_t stack;
  uint32_t capacity;
  uint32_t depth;     /* words on the mark stack now */
  uint32_t high;      /* the most words of the stack's room ever written */
  uint32_t overflow;  /* a marked object was left unstacked */
  uint32_t rescans;
  uint32_t detail[4];
} collect_state;

static inline uint32_t collect_bit(uint32_t at) { return 1u << ((at >> 3) & 7); }

/* Whether `n` is a live object's start, as Block.isObject decides for a whole number (32 bits here). */
static inline int collect_is_object(const collect_state *s, uint32_t n) {
  return n >= BDJ_BLOCK_RESERVED_BYTES && n < s->top && (n & 7u) == 0 && (bdj_u8(s->starts + (n >> 6)) & collect_bit(n)) != 0;
}

/*
 * A thread area's word: the 4-aligned word `at` falls in, or 0 when that word is not among the objects (from the first
 * object to HEAP_TOP), where a thread's record, values and frames always are; threads-native.ts threadWord reads the
 * same.
 */
static inline uint32_t collect_word(const collect_state *s, uint32_t at) {
  at &= ~3u;
  return at >= s->first && at < s->top ? bdj_u32(at) : 0;
}

static inline uint32_t collect_error(collect_state *s, uint32_t code, uint32_t a, uint32_t b, uint32_t c, uint32_t d) {
  s->detail[0] = a;
  s->detail[1] = b;
  s->detail[2] = c;
  s->detail[3] = d;
  return code;
}

/* Sets the mark of `at` (a live object) and stacks it, unless it is marked already; a full stack notes an overflow. */
static inline void collect_push(collect_state *s, uint32_t at) {
  uint32_t byte = s->marks + (at >> 6);
  uint8_t bits = bdj_u8(byte);
  uint32_t bit = collect_bit(at);
  if ((bits & bit) != 0) return;
  bdj_set_u8(byte, (uint8_t)(bits | bit));
  if (s->depth == s->capacity) {
    s->overflow = 1;
    return;
  }
  bdj_set_u32(s->stack + 4u * s->depth, at);
  s->depth++;
  if (s->depth > s->high) s->high = s->depth;
}

/* The bytes an object takes by its shape's word and its length word, rounded up to 8, in 64 bits. */
static inline uint64_t collect_bytes(uint32_t flags, uint32_t slots, uint32_t length) {
  uint32_t eb = flags >> BDJ_SHAPE_ELEMENT_SHIFT;
  uint64_t raw = eb > 0 ? BDJ_OBJECT_HEADER_BYTES + (uint64_t)length * eb : BDJ_OBJECT_HEADER_BYTES + 8 * (uint64_t)slots;
  return (raw + 7) & ~(uint64_t)7;
}

/* Marks and stacks every object the marked object at `at` refers to; a COLLECT_ result. */
static uint32_t collect_trace(collect_state *s, uint32_t at) {
  uint32_t id = bdj_u32(at);
  uint32_t entry = s->shapes + id * BDJ_SHAPE_ENTRY_BYTES;
  uint32_t flags = id < s->shape_count ? bdj_u32(entry + BDJ_SHAPE_FLAGS) : 0;
  if ((flags & BDJ_SHAPE_KNOWN) == 0) return collect_error(s, BDJ_COLLECT_NO_SHAPE, at, id, 0, 0);
  uint32_t eb = flags >> BDJ_SHAPE_ELEMENT_SHIFT;
  if (eb > 0 && (flags & BDJ_SHAPE_REF_ELEMENTS) == 0) return BDJ_COLLECT_DONE;
  uint32_t count = eb > 0 ? 0 : bdj_u32(entry + BDJ_SHAPE_REF_COUNT);
  if (eb == 0 && count == 0) return BDJ_COLLECT_DONE;
  /* an object starts at least 8 bytes below HEAP_TOP; its length word is read only once it lies below HEAP_TOP too */
  uint32_t length = (uint64_t)at + BDJ_OBJECT_HEADER_BYTES <= s->top ? bdj_u32(at + BDJ_OBJECT_LENGTH) : 0;
  uint32_t slots = bdj_u32(entry + BDJ_SHAPE_SLOTS);
  if ((uint64_t)at + collect_bytes(flags, slots, length) > s->top) return collect_error(s, BDJ_COLLECT_PAST_TOP, at, id, length, 0);
  uint32_t top = s->top;
  uint32_t starts = s->starts;
  if (eb > 0) {
    uint32_t p = at + BDJ_OBJECT_HEADER_BYTES;
    for (uint32_t i = 0; i < length; i++, p += 4) {
      uint32_t ref = bdj_u32(p);
      if (ref == 0) continue;
      if ((ref & 7u) != 0 || ref >= top || (bdj_u8(starts + (ref >> 6)) & collect_bit(ref)) == 0) {
        return collect_error(s, BDJ_COLLECT_CORRUPT, at, id, ref, 0);
      }
      collect_push(s, ref);
    }
  } else {
    uint32_t list = s->refs + 4u * bdj_u32(entry + BDJ_SHAPE_REFS);
    for (uint32_t i = 0; i < count; i++) {
      uint32_t ref = bdj_u32(at + BDJ_OBJECT_HEADER_BYTES + 8u * bdj_u32(list + 4u * i));
      if (ref == 0) continue;
      if ((ref & 7u) != 0 || ref >= top || (bdj_u8(starts + (ref >> 6)) & collect_bit(ref)) == 0) {
        return collect_error(s, BDJ_COLLECT_CORRUPT, at, id, ref, 0);
      }
      collect_push(s, ref);
    }
  }
  return BDJ_COLLECT_DONE;
}

/* Traces the stacked objects until the stack is empty. */
static uint32_t collect_drain(collect_state *s) {
  while (s->depth > 0) {
    s->depth--;
    uint32_t r = collect_trace(s, bdj_u32(s->stack + 4u * s->depth));
    if (r != BDJ_COLLECT_DONE) return r;
  }
  return BDJ_COLLECT_DONE;
}

/*
 * After an overflow: traces every marked object again, in address order, draining after each, until a pass ends with
 * no overflow. A pass that overflows has marked an object that was not marked before it, so the passes are at most as
 * many as the objects.
 */
static uint32_t collect_rescan(collect_state *s) {
  while (s->overflow != 0) {
    s->overflow = 0;
    s->rescans++;
    uint32_t last = (s->top - 1) >> 6;
    for (uint32_t i = s->first >> 6; i <= last; i++) {
      uint32_t live = bdj_u8(s->starts + i) & bdj_u8(s->marks + i);
      if (live == 0) continue;
      for (uint32_t bit = 0; bit < 8; bit++) {
        if ((live & (1u << bit)) == 0) continue;
        uint32_t at = (i << 6) + (bit << 3);
        if (at >= s->top) break;
        uint32_t r = collect_trace(s, at);
        if (r == BDJ_COLLECT_DONE) r = collect_drain(s);
        if (r != BDJ_COLLECT_DONE) return r;
      }
    }
  }
  return BDJ_COLLECT_DONE;
}

/* A number that may be a reference: marked and stacked when it is a live object's start. */
static inline void collect_maybe(collect_state *s, uint32_t n) {
  if (collect_is_object(s, n)) collect_push(s, n);
}

/*
 * The conservative roots of the native thread whose record is at `rec` (threads-native.ts scan, after its exact
 * roots): the exception an unwind holds, the objects whose monitors its frames hold, and the low word of every slot
 * from 0 to the top frame's FRAME_END.
 */
static uint32_t collect_thread(collect_state *s, uint32_t rec) {
  uint32_t exc = bdj_u32(rec + BDJ_THREAD_EXCEPTION);
  if (exc != 0) collect_maybe(s, exc);
  uint32_t depth = bdj_u32(rec + BDJ_THREAD_DEPTH);
  if (depth == 0) return BDJ_COLLECT_DONE;
  if (depth > BDJ_THREAD_MAX_FRAMES) return collect_error(s, BDJ_COLLECT_DEEP_THREAD, rec, depth, 0, 0);
  uint32_t frames = bdj_u32(rec + BDJ_THREAD_FRAMES);
  uint32_t f = frames;
  for (uint32_t i = 0; i < depth; i++, f += BDJ_FRAME_RECORD_BYTES) {
    if ((collect_word(s, f + BDJ_FRAME_FLAGS) & BDJ_FRAME_HOLDS_LOCK) != 0) collect_maybe(s, collect_word(s, f + BDJ_FRAME_LOCK));
  }
  uint32_t end = collect_word(s, frames + (depth - 1) * BDJ_FRAME_RECORD_BYTES + BDJ_FRAME_END);
  /* as TypeScript's `values >>> 2` reads, from the word that holds a forged unaligned address */
  uint32_t values = bdj_u32(rec + BDJ_THREAD_VALUES) & ~3u;
  /* the slots that lie among the objects: from the first object, or the values if later, to HEAP_TOP at most */
  uint64_t stop = (uint64_t)values + (uint64_t)end * BDJ_SLOT_BYTES;
  if (stop > s->top) stop = s->top;
  uint64_t w = values;
  if (w < s->first) w += ((uint64_t)(s->first - values) + BDJ_SLOT_BYTES - 1) / BDJ_SLOT_BYTES * BDJ_SLOT_BYTES;
  for (; w + 4 <= stop; w += BDJ_SLOT_BYTES) {
    uint32_t v = bdj_u32((uint32_t)w);
    if (v != 0) collect_maybe(s, v);
  }
  return BDJ_COLLECT_DONE;
}

/*
 * Marks from the roots and the threads, then drains, and (unless more roots follow, `more`) makes the passes an
 * overflow left; a COLLECT_ result.
 */
static uint32_t collect_mark(collect_state *s, uint32_t roots_at, uint32_t exact_count, uint32_t maybe_count, uint32_t threads, uint32_t thread_count, uint32_t more) {
  for (uint32_t i = 0; i < exact_count; i++) {
    uint32_t at = bdj_u32(roots_at + 4u * i);
    if (at == 0) continue;
    if (!collect_is_object(s, at)) return collect_error(s, BDJ_COLLECT_BAD_ROOT, at, 0, 0, 0);
    collect_push(s, at);
  }
  uint32_t maybe_at = roots_at + 4u * exact_count;
  for (uint32_t i = 0; i < maybe_count; i++) collect_maybe(s, bdj_u32(maybe_at + 4u * i));
  for (uint32_t i = 0; i < thread_count; i++) {
    uint32_t r = collect_thread(s, bdj_u32(threads + 4u * i));
    if (r != BDJ_COLLECT_DONE) return r;
  }
  uint32_t r = collect_drain(s);
  return r != BDJ_COLLECT_DONE || more != 0 ? r : collect_rescan(s);
}

/*
 * Frees every object with a start bit and no mark, in address order, as collector.ts sweep does (onto the size class's
 * list, or the large list past SIZE_CLASS_MAX_BYTES); the bytes in use go down by what was freed even when it stops at
 * an error.
 */
static uint32_t collect_sweep(collect_state *s, uint32_t stress, uint32_t *freed_count, uint64_t *freed_bytes) {
  uint32_t end = s->top;
  uint32_t last = (end - 1) >> 6;
  uint64_t small = 0;
  uint32_t result = BDJ_COLLECT_DONE;
  for (uint32_t i = s->first >> 6; i <= last && result == BDJ_COLLECT_DONE; i++) {
    uint32_t dead = bdj_u8(s->starts + i) & (uint32_t)~bdj_u8(s->marks + i) & 0xffu;
    if (dead == 0) continue;
    for (uint32_t bit = 0; bit < 8; bit++) {
      if ((dead & (1u << bit)) == 0) continue;
      uint32_t at = (i << 6) + (bit << 3);
      if (at >= end) break;
      uint32_t id = bdj_u32(at);
      uint32_t entry = s->shapes + id * BDJ_SHAPE_ENTRY_BYTES;
      uint32_t flags = id < s->shape_count ? bdj_u32(entry + BDJ_SHAPE_FLAGS) : 0;
      if ((flags & BDJ_SHAPE_KNOWN) == 0) {
        result = collect_error(s, BDJ_COLLECT_NO_SHAPE, at, id, 0, 0);
        break;
      }
      uint32_t length = (uint64_t)at + BDJ_OBJECT_HEADER_BYTES <= end ? bdj_u32(at + BDJ_OBJECT_LENGTH) : 0;
      uint64_t n = collect_bytes(flags, bdj_u32(entry + BDJ_SHAPE_SLOTS), length);
      if ((uint64_t)at + n > end) {
        result = collect_error(s, BDJ_COLLECT_PAST_TOP, at, id, length, 0);
        break;
      }
      uint32_t bytes = (uint32_t)n;
      if (stress != 0) {
        for (uint32_t p = at + 8; p < at + bytes; p += 8) {
          if ((bdj_u8(s->starts + (p >> 6)) & collect_bit(p)) != 0) {
            result = collect_error(s, BDJ_COLLECT_COVERS, at, id, length, p);
            break;
          }
        }
        if (result != BDJ_COLLECT_DONE) break;
        for (uint32_t p = at; p < at + bytes; p += 8) bdj_set_u64(p, 0xddddddddddddddddull);
      }
      uint32_t sbyte = s->starts + (at >> 6);
      bdj_set_u8(sbyte, (uint8_t)(bdj_u8(sbyte) & ~collect_bit(at)));
      if (bytes <= BDJ_SIZE_CLASS_MAX_BYTES) {
        uint32_t head = BDJ_HEAP_HEADS + (bytes >> 3) * 4;
        bdj_set_u32(at, bdj_u32(head));
        bdj_set_u32(head, at);
        small += bytes;
      } else {
        bdj_set_i32(BDJ_HEAP_USED, bdj_i32(BDJ_HEAP_USED) - (int32_t)bytes);
        bdj_set_u32(at, bdj_u32(BDJ_HEAP_LARGE_HEAD));
        bdj_set_u32(at + 4, bytes);
        bdj_set_u32(BDJ_HEAP_LARGE_HEAD, at);
      }
      (*freed_count)++;
      *freed_bytes += bytes;
    }
  }
  bdj_set_i32(BDJ_HEAP_USED, bdj_i32(BDJ_HEAP_USED) - (int32_t)(uint32_t)small);
  return result;
}

/* Whether `bytes` bytes at `at` lie between the top and the block's size (scratch memory, never an object's). */
static inline int collect_scratch(const collect_state *s, uint32_t at, uint64_t bytes) {
  return at >= s->top && (at & 3u) == 0 && (uint64_t)at + bytes <= s->size;
}

/* Reads the header and the record into `s` and checks both; a COLLECT_ result. */
static uint32_t collect_begin(collect_state *s, uint32_t record, uint32_t roots_at, uint32_t exact_count, uint32_t maybe_count) {
  uint32_t starts = bdj_u32(BDJ_HEAP_STARTS);
  uint32_t starts_bytes = bdj_u32(BDJ_HEAP_STARTS_BYTES);
  uint32_t marks = bdj_u32(BDJ_HEAP_MARKS);
  uint32_t max = bdj_u32(BDJ_HEAP_MAX);
  s->size = bdj_u32(BDJ_HEAP_SIZE);
  s->top = bdj_u32(BDJ_HEAP_TOP);
  s->starts = starts;
  s->marks = marks;
  s->first = marks + starts_bytes;
  if (starts != BDJ_HEAP_HEADER_BYTES || max > BDJ_BLOCK_MAX_BYTES || (max & 7u) != 0 || starts_bytes > max ||
      (uint64_t)starts_bytes * BDJ_BITMAP_BYTES_PER_BYTE < max || marks != starts + starts_bytes ||
      bdj_u32(BDJ_HEAP_MARKS_BYTES) != starts_bytes || s->size > max || (s->size & 7u) != 0 || (s->top & 7u) != 0 ||
      s->top < s->first || s->top > s->size) {
    return BDJ_COLLECT_BAD_HEAP;
  }
  if (!collect_scratch(s, record, BDJ_COLLECT_RECORD_BYTES)) return BDJ_COLLECT_BAD_RECORD;
  s->shapes = bdj_u32(record + BDJ_COLLECT_SHAPES);
  s->shape_count = bdj_u32(record + BDJ_COLLECT_SHAPE_COUNT);
  s->refs = bdj_u32(record + BDJ_COLLECT_REFS);
  s->ref_count = bdj_u32(record + BDJ_COLLECT_REF_COUNT);
  s->stack = bdj_u32(record + BDJ_COLLECT_STACK);
  s->capacity = bdj_u32(record + BDJ_COLLECT_STACK_CAPACITY);
  uint32_t threads = bdj_u32(record + BDJ_COLLECT_THREADS);
  uint32_t thread_count = bdj_u32(record + BDJ_COLLECT_THREAD_COUNT);
  /* the shapes and their reference slots: in the payload of one live object, which lies below the top */
  uint32_t holder = s->shapes - BDJ_OBJECT_HEADER_BYTES;
  if (s->shapes < BDJ_OBJECT_HEADER_BYTES || !collect_is_object(s, holder) || (uint64_t)holder + BDJ_OBJECT_HEADER_BYTES > s->top) {
    return BDJ_COLLECT_BAD_RECORD;
  }
  uint64_t holder_end = (uint64_t)s->shapes + 4 * (uint64_t)bdj_u32(holder + BDJ_OBJECT_LENGTH);
  uint64_t shapes_end = (uint64_t)s->shapes + (uint64_t)s->shape_count * BDJ_SHAPE_ENTRY_BYTES;
  uint64_t refs_end = (uint64_t)s->refs + 4 * (uint64_t)s->ref_count;
  if (holder_end > s->top || shapes_end > holder_end || s->refs < s->shapes || (s->refs & 3u) != 0 || refs_end > holder_end) {
    return BDJ_COLLECT_BAD_RECORD;
  }
  if (!collect_scratch(s, threads, 4 * (uint64_t)thread_count) ||
      !collect_scratch(s, roots_at, 4 * ((uint64_t)exact_count + maybe_count)) || s->capacity == 0 ||
      !collect_scratch(s, s->stack, 4 * (uint64_t)s->capacity)) {
    return BDJ_COLLECT_BAD_RECORD;
  }
  for (uint32_t id = 0; id < s->shape_count; id++) {
    uint32_t entry = s->shapes + id * BDJ_SHAPE_ENTRY_BYTES;
    uint32_t flags = bdj_u32(entry + BDJ_SHAPE_FLAGS);
    if ((flags & BDJ_SHAPE_KNOWN) == 0) continue;
    uint32_t eb = flags >> BDJ_SHAPE_ELEMENT_SHIFT;
    uint32_t slots = bdj_u32(entry + BDJ_SHAPE_SLOTS);
    uint32_t first_ref = bdj_u32(entry + BDJ_SHAPE_REFS);
    uint32_t count = bdj_u32(entry + BDJ_SHAPE_REF_COUNT);
    if (eb != 0 && eb != 1 && eb != 2 && eb != 4 && eb != 8) return BDJ_COLLECT_BAD_RECORD;
    if ((flags & BDJ_SHAPE_REF_ELEMENTS) != 0 && eb != 4) return BDJ_COLLECT_BAD_RECORD;
    if (eb != 0 && (slots != 0 || count != 0)) return BDJ_COLLECT_BAD_RECORD;
    if ((uint64_t)first_ref + count > s->ref_count) return BDJ_COLLECT_BAD_RECORD;
    for (uint32_t k = 0; k < count; k++) {
      if (bdj_u32(s->refs + 4u * (first_ref + k)) >= slots) return BDJ_COLLECT_BAD_RECORD;
    }
  }
  for (uint32_t i = 0; i < thread_count; i++) {
    uint32_t rec = bdj_u32(threads + 4u * i);
    if (rec < s->first || (rec & 3u) != 0 || (uint64_t)rec + BDJ_THREAD_RECORD_BYTES > s->top) return BDJ_COLLECT_BAD_RECORD;
  }
  /* carried from the calls before this one of the same collection (0 at its first) */
  s->depth = 0;
  s->high = bdj_u32(record + BDJ_COLLECT_HIGH);
  s->overflow = bdj_u32(record + BDJ_COLLECT_OVERFLOW) != 0;
  s->rescans = bdj_u32(record + BDJ_COLLECT_RESCANS);
  return BDJ_COLLECT_DONE;
}

uint32_t bdj_collect(uint32_t roots_at, uint32_t exact_count, uint32_t maybe_count) {
  /* collect_begin sets every field it is read for; the details are set here, field by field (no memset to call) */
  collect_state s;
  s.detail[0] = 0;
  s.detail[1] = 0;
  s.detail[2] = 0;
  s.detail[3] = 0;
  uint32_t record = bdj_u32(BDJ_HEAP_COLLECTION);
  uint32_t r = collect_begin(&s, record, roots_at, exact_count, maybe_count);
  if (r != BDJ_COLLECT_DONE) return r;
  uint32_t flags = bdj_u32(record + BDJ_COLLECT_FLAGS);
  uint32_t more = flags & BDJ_COLLECT_MORE;
  uint32_t sweeps = more == 0 && (flags & BDJ_COLLECT_MARK_ONLY) == 0;
  uint32_t freed_count = 0;
  uint64_t freed_bytes = 0;
  if ((flags & BDJ_COLLECT_SWEEP_ONLY) == 0) {
    r = collect_mark(&s, roots_at, exact_count, maybe_count, bdj_u32(record + BDJ_COLLECT_THREADS), bdj_u32(record + BDJ_COLLECT_THREAD_COUNT), more);
  }
  /* the shapes' own object must be marked, or the sweep would free the entries it reads */
  uint32_t holder = s.shapes - BDJ_OBJECT_HEADER_BYTES;
  if (r == BDJ_COLLECT_DONE && sweeps && (bdj_u8(s.marks + (holder >> 6)) & collect_bit(holder)) == 0) r = BDJ_COLLECT_BAD_RECORD;
  if (r == BDJ_COLLECT_DONE && sweeps) r = collect_sweep(&s, flags & BDJ_COLLECT_STRESS, &freed_count, &freed_bytes);
  if (r != BDJ_COLLECT_DONE || sweeps) {
    /* a mark is set only at an object's start, below the top (as collector.ts clears them) */
    uint32_t from = s.first >> 6, to = (s.top + 63) >> 6;
    for (uint32_t i = from; i < to; i++) bdj_set_u8(s.marks + i, 0);
  }
  bdj_set_u32(record + BDJ_COLLECT_FREED, freed_count);
  bdj_set_u32(record + BDJ_COLLECT_FREED_BYTES, (uint32_t)freed_bytes);
  bdj_set_u32(record + BDJ_COLLECT_HIGH, s.high);
  bdj_set_u32(record + BDJ_COLLECT_RESCANS, s.rescans);
  bdj_set_u32(record + BDJ_COLLECT_OVERFLOW, s.overflow);
  bdj_set_u32(record + BDJ_COLLECT_DETAIL_A, s.detail[0]);
  bdj_set_u32(record + BDJ_COLLECT_DETAIL_B, s.detail[1]);
  bdj_set_u32(record + BDJ_COLLECT_DETAIL_C, s.detail[2]);
  bdj_set_u32(record + BDJ_COLLECT_DETAIL_D, s.detail[3]);
  return r;
}
