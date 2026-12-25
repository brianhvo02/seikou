/*
 * Original code for Seikou: the C module's twins of two loop hooks over a byte[] and a char[], each a loop described
 * by its parameter table alone: which locals hold the two arrays, the counters and the limit, and the pc the frame
 * goes on at. Nothing here knows the method or the class a table was written for.
 *
 * Written from these descriptions, not from the class library's code or the hooks that stand beside them:
 *   C_CALL_BYTE_RUN     while (index < limit && (src[index] & 0xff) <= max) dst[at++] = (char) (src[index++] & 0xff);
 *   C_CALL_BYTES_WIDEN  while (count-- > 0) dst[count] = (char) (src[count + offset] & 0xff);
 * Each is taken only when every index the whole loop can use is inside its array, so nothing it writes can be undone
 * by an exception; anything else is left, with nothing written, to the hook and the bytecode.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/* Local `i` of the frame whose locals begin at `locals`, as an int or a reference: the low word of its slot. */
#define RUN_LOCAL(i) bdj_u32(locals + (uint32_t)(i) * BDJ_SLOT_BYTES + BDJ_SLOT_LOW)

/* The length of the live char[] at `ref` (never a short[]), as bdj_array_length answers. */
static inline uint32_t run_chars(uint32_t ref, uint32_t *length) {
  uint32_t n;
  uint32_t code = bdj_array_length(ref, 2, &n);
  if (code != BDJ_KERNEL_OK) return code;
  if ((bdj_u32(bdj_live_class(bdj_u32(ref + BDJ_OBJECT_CLASS)) + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_CHAR_ARRAY) == 0) return BDJ_KERNEL_BAD_ARRAY;
  *length = n;
  return BDJ_KERNEL_OK;
}

int bdj_hook_byte_run(uint32_t locals, uint32_t max_locals, uint32_t p, uint32_t code_length, uint32_t *work, uint32_t *next_pc) {
  uint32_t to = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_TO_PC);
  uint32_t src_at = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_SRC), dst_at = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_DST);
  uint32_t index_at = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_INDEX), at_at = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_AT);
  uint32_t limit_at = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_LIMIT), max = C_PARAM(p, BDJ_C_PARAMS_BYTE_RUN_MAX);
  if (to >= code_length || max > 255u || index_at == at_at) return BDJ_C_LEAVE;
  if (src_at >= max_locals || dst_at >= max_locals || index_at >= max_locals || at_at >= max_locals || limit_at >= max_locals) return BDJ_C_LEAVE;
  uint32_t src = RUN_LOCAL(src_at), dst = RUN_LOCAL(dst_at);
  int32_t index = (int32_t)RUN_LOCAL(index_at), at = (int32_t)RUN_LOCAL(at_at), limit = (int32_t)RUN_LOCAL(limit_at);
  uint32_t src_length, dst_length;
  if (bdj_array_length(src, 1, &src_length) != BDJ_KERNEL_OK || run_chars(dst, &dst_length) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  if (index < 0 || at < 0 || index > limit || (int64_t)limit > (int64_t)src_length) return BDJ_C_LEAVE;
  if ((int64_t)at + ((int64_t)limit - (int64_t)index) > (int64_t)dst_length) return BDJ_C_LEAVE;
  uint32_t from = src + BDJ_OBJECT_HEADER_BYTES, out = dst + BDJ_OBJECT_HEADER_BYTES;
  uint32_t done = 0;
  while (index < limit) {
    uint32_t v = bdj_u8(from + (uint32_t)index);
    if (v > max) break;
    bdj_set_u16(out + 2u * (uint32_t)at, (uint16_t)v);
    index++;
    at++;
    done++;
  }
  bdj_set_u64(locals + index_at * BDJ_SLOT_BYTES, (uint32_t)index);
  bdj_set_u64(locals + at_at * BDJ_SLOT_BYTES, (uint32_t)at);
  *work = done;
  *next_pc = to;
  return BDJ_C_DONE;
}

int bdj_hook_bytes_widen(uint32_t locals, uint32_t max_locals, uint32_t p, uint32_t code_length, uint32_t *work, uint32_t *next_pc) {
  uint32_t to = C_PARAM(p, BDJ_C_PARAMS_BYTES_WIDEN_TO_PC);
  uint32_t src_at = C_PARAM(p, BDJ_C_PARAMS_BYTES_WIDEN_SRC), dst_at = C_PARAM(p, BDJ_C_PARAMS_BYTES_WIDEN_DST);
  uint32_t count_at = C_PARAM(p, BDJ_C_PARAMS_BYTES_WIDEN_COUNT), offset_at = C_PARAM(p, BDJ_C_PARAMS_BYTES_WIDEN_OFFSET);
  if (to >= code_length || count_at == offset_at) return BDJ_C_LEAVE;
  if (src_at >= max_locals || dst_at >= max_locals || count_at >= max_locals || offset_at >= max_locals) return BDJ_C_LEAVE;
  uint32_t src = RUN_LOCAL(src_at), dst = RUN_LOCAL(dst_at);
  int32_t count = (int32_t)RUN_LOCAL(count_at), offset = (int32_t)RUN_LOCAL(offset_at);
  uint32_t src_length, dst_length;
  if (bdj_array_length(src, 1, &src_length) != BDJ_KERNEL_OK || run_chars(dst, &dst_length) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  if (count < 0 || offset < 0 || (int64_t)count > (int64_t)dst_length || (int64_t)offset + (int64_t)count > (int64_t)src_length) return BDJ_C_LEAVE;
  uint32_t from = src + BDJ_OBJECT_HEADER_BYTES + (uint32_t)offset, out = dst + BDJ_OBJECT_HEADER_BYTES;
  /* a byte[] and a char[] are never one object, so the order of the writes cannot be seen */
  for (uint32_t i = 0; i < (uint32_t)count; i++) bdj_set_u16(out + 2u * i, (uint16_t)bdj_u8(from + i));
  bdj_set_u64(locals + count_at * BDJ_SLOT_BYTES, 0xffffffffu);
  *work = (uint32_t)count;
  *next_pc = to;
  return BDJ_C_DONE;
}

#undef RUN_LOCAL
