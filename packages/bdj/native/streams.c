/*
 * Original code for Seikou: the C module's kernels over zlib (zlib/, zlib 1.3.1's inflate side, unmodified): CRC-32
 * and Adler-32 over a range of a Java byte[].
 *
 * zlib works through real pointers. It is handed one only after arrays.h has checked the whole range it will read,
 * the pointer being bdj_addr of the range's start, and it keeps none past the call.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "zlib/zlib.h"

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
