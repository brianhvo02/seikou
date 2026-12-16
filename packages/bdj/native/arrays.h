/*
 * Original code for Seikou: what the C module's kernels share: the check of a Java array they are handed, and the
 * result area they answer through.
 *
 * A kernel export takes array references (byte offsets in the block) and integers, all of them untrusted: Java code
 * can forge a reference (an int used as one, a header written inside a byte[]'s elements) and any length. Before it
 * reads or writes an array a kernel asks bdj_array_span or bdj_array_length, which answer KERNEL_OK only for a
 * reference that is the start of a live allocation (its bit in the start bitmap set, which a header forged inside
 * another object's elements never has), inside the objects (BDJ_REF_OK), not a table object, whose class is a live
 * array class of primitives with the element size the kernel reads (never a reference array; never a boolean[] for
 * bytes; bdj_int_array_length also refuses a float[]), and whose elements by its length word lie below HEAP_TOP (BDJ_SPAN_OK); and, for a range, only for one
 * whose start and count are not negative and end inside the length, in 64-bit arithmetic that cannot wrap. The loop
 * itself takes a reference into the middle of an object (bdj.h); a kernel must not, or a forged header would let it
 * write outside the object it was handed. Any other answer is a refusal (a KERNEL_ code of the layout), and the kernel
 * then writes nothing, the result area included.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_ARRAYS_H
#define BDJ_ARRAYS_H

#include "bdj.h"
#include "tables.h"

/*
 * The array at `ref` checked as above for elements of `element_bytes` (1, 2, 4 or 8; anything else is
 * KERNEL_BAD_ARGUMENT): KERNEL_OK with its length in *length, or KERNEL_BAD_ARRAY with *length untouched.
 */
static inline uint32_t bdj_array_length(uint32_t ref, uint32_t element_bytes, uint32_t *length) {
  if (element_bytes != 1 && element_bytes != 2 && element_bytes != 4 && element_bytes != 8) return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t first = bdj_u32(BDJ_HEAP_MARKS) + bdj_u32(BDJ_HEAP_MARKS_BYTES);
  uint32_t top = bdj_u32(BDJ_HEAP_TOP);
  if (ref == 0 || !BDJ_REF_OK(first, top, ref, BDJ_OBJECT_HEADER_BYTES)) return BDJ_KERNEL_BAD_ARRAY;
  if (((bdj_u8(bdj_u32(BDJ_HEAP_STARTS) + (ref >> 6)) >> ((ref >> 3) & 7)) & 1) == 0) return BDJ_KERNEL_BAD_ARRAY;
  uint32_t id = bdj_u32(ref + BDJ_OBJECT_CLASS);
  uint32_t table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
  if (id == 0 || (table != 0 && id == table)) return BDJ_KERNEL_BAD_ARRAY;
  uint32_t record = bdj_live_class(id);
  if (record == 0) return BDJ_KERNEL_BAD_ARRAY;
  uint32_t flags = bdj_u32(record + BDJ_CLASS_FLAGS);
  if ((flags & BDJ_CLASS_IS_ARRAY) == 0 || (flags & BDJ_CLASS_IS_REF_ARRAY) != 0) return BDJ_KERNEL_BAD_ARRAY;
  if (element_bytes == 1 && (flags & BDJ_CLASS_IS_BOOLEAN_ARRAY) != 0) return BDJ_KERNEL_BAD_ARRAY;
  if (bdj_u32(record + BDJ_CLASS_ELEMENT_BYTES) != element_bytes) return BDJ_KERNEL_BAD_ARRAY;
  uint32_t n = bdj_u32(ref + BDJ_OBJECT_LENGTH);
  if (n > (uint32_t)INT32_MAX) return BDJ_KERNEL_BAD_ARRAY;
  if (!BDJ_SPAN_OK(top, (uint64_t)ref + BDJ_OBJECT_HEADER_BYTES, (uint64_t)n * element_bytes)) return BDJ_KERNEL_BAD_ARRAY;
  *length = n;
  return BDJ_KERNEL_OK;
}

/* The array at `ref` checked as bdj_array_length does for an int[] (CLASS_IS_INT_ARRAY; a float[] is refused). */
static inline uint32_t bdj_int_array_length(uint32_t ref, uint32_t *length) {
  uint32_t n;
  uint32_t code = bdj_array_length(ref, 4, &n);
  if (code != BDJ_KERNEL_OK) return code;
  if ((bdj_u32(bdj_live_class(bdj_u32(ref + BDJ_OBJECT_CLASS)) + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_INT_ARRAY) == 0) return BDJ_KERNEL_BAD_ARRAY;
  *length = n;
  return BDJ_KERNEL_OK;
}

/*
 * The `count` elements of `element_bytes` from index `from` of the array at `ref`: KERNEL_OK with the offset of
 * element `from` in *at (the array's end when `count` is 0 and `from` its length); KERNEL_BAD_ARRAY as
 * bdj_array_length; KERNEL_BAD_RANGE for a negative `from` or `count` or a range ending past the length. *at is
 * untouched on a refusal.
 */
static inline uint32_t bdj_array_span(uint32_t ref, uint32_t element_bytes, int32_t from, int32_t count, uint32_t *at) {
  uint32_t length;
  uint32_t code = bdj_array_length(ref, element_bytes, &length);
  if (code != BDJ_KERNEL_OK) return code;
  if (from < 0 || count < 0 || (int64_t)from + (int64_t)count > (int64_t)length) return BDJ_KERNEL_BAD_RANGE;
  *at = ref + BDJ_OBJECT_HEADER_BYTES + (uint32_t)from * element_bytes;
  return BDJ_KERNEL_OK;
}

/* Writes `value` to the result area's field at `field` (a RESULT_ offset of the layout; any other does nothing). */
static inline void bdj_result(uint32_t field, uint32_t value) {
  if (field <= BDJ_RESULT_BYTES - 4 && (field & 3u) == 0) bdj_set_u32(BDJ_HEAP_RESULT + field, value);
}

#endif
