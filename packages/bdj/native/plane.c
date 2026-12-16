/*
 * The C module's plane copy: Java's back buffer (an int[]) copied into the BD-J graphics plane, as
 * packages/bdj/src/graphics-plane.ts GraphicsPlaneWriter.draw copies it, for a native host that owns the plane's memory
 * and hands it here by pointer (a browser's plane is a SharedArrayBuffer the module cannot reach, and there
 * GraphicsPlaneWriter copies it in TypeScript).
 *
 * Derived from libbluray, src/libbluray/bdj/native/org_videolan_Libbluray.c (_updateGraphic), through graphics-plane.ts.
 * Copyright (C) 2010-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 * Modified for Seikou (2026).
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/*
 * Rows y0 to y1, columns x0 to x1 (inclusive) of the int[] `src`, whose rows are `stride` elements apart, copied to the
 * same place in the plane of `plane_width` × `plane_height` pixels at `plane` (row-major, a row `plane_width` apart),
 * with the change in the number of pixels whose alpha is not 0 in the result area's RESULT_COUNT, a signed word.
 *
 * The rectangle is the one graphics-plane.ts has already clipped and must lie in the plane: KERNEL_BAD_ARGUMENT
 * otherwise, and for a `plane` that is null, not 4-aligned, or whose pixels would pass the end of the address space;
 * KERNEL_BAD_ARRAY for a `src` that is no int[] (arrays.h). A refusal writes nothing, RESULT_COUNT included.
 *
 * Row y's source is s = y * stride + x0, in 64 bits. The copy stops at the first row whose [s, s + n) (n the
 * rectangle's width) leaves `src` (s negative or s + n past its length), as graphics-plane.ts's loop stops at
 * GetIntArrayRegion's exception: the rows before it are written, the rest are not, and RESULT_COUNT counts the pixels of
 * the rows written. That is KERNEL_OK, as it is no error in TypeScript either. Each pixel is read from `src` and the
 * plane before it is written, in the TypeScript loop's order.
 *
 * The plane is the host's memory, not the block's: the one pointer the module takes from its host, which chooses it
 * (natively the plane it mapped, with its own size; Java names only `src`, reached through bdj_addr as every array is).
 * In WebAssembly the module's memory is the block, and the export is there only for tests, whose plane is the elements
 * of a Java int[]: there `plane` must be exactly that (the elements of an array arrays.h accepts as an int[], at least
 * `plane_width` × `plane_height` long), or the call is KERNEL_BAD_ARGUMENT, so that no caller can aim the copy at the
 * block's header, the module's own data and stack, or past the memory's end.
 */
int32_t bdj_plane_copy(uint32_t *plane, int32_t plane_width, int32_t plane_height, uint32_t src, int32_t stride, int32_t x0, int32_t y0, int32_t x1, int32_t y1) {
  if (plane == 0 || ((uintptr_t)plane & 3u) != 0 || plane_width <= 0 || plane_height <= 0) return BDJ_KERNEL_BAD_ARGUMENT;
  /* the plane's pixels must not run past the end of the address space (each factor is below 2^31, the product below 2^64) */
  uint64_t plane_bytes = (uint64_t)plane_width * (uint64_t)plane_height * 4u;
  if (plane_bytes - 1u > (uint64_t)(UINTPTR_MAX - (uintptr_t)plane)) return BDJ_KERNEL_BAD_ARGUMENT;
  if (x0 < 0 || y0 < 0 || x1 < x0 || y1 < y0 || x1 >= plane_width || y1 >= plane_height) return BDJ_KERNEL_BAD_ARGUMENT;
#ifdef __wasm__
  {
    /* the plane's address as a block offset, less the header: the int[] whose elements it must be (an address below
     * the header wraps to a large offset, which arrays.h refuses as outside the objects) */
    uint32_t plane_ref = (uint32_t)(uintptr_t)plane - BDJ_OBJECT_HEADER_BYTES;
    uint32_t plane_length;
    if (bdj_int_array_length(plane_ref, &plane_length) != BDJ_KERNEL_OK) return BDJ_KERNEL_BAD_ARGUMENT;
    if ((uint64_t)plane_length < (uint64_t)plane_width * (uint64_t)plane_height) return BDJ_KERNEL_BAD_ARGUMENT;
  }
#endif
  uint32_t length;
  uint32_t code = bdj_int_array_length(src, &length);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  uint32_t n = (uint32_t)(x1 - x0) + 1u;
  uint32_t elements = src + BDJ_OBJECT_HEADER_BYTES;
  int64_t count = 0;
  for (int32_t y = y0; y <= y1; y++) {
    int64_t s = (int64_t)y * (int64_t)stride + (int64_t)x0;
    /* GetIntArrayRegion's ArrayIndexOutOfBoundsException ends the copy */
    if (s < 0 || s + (int64_t)n > (int64_t)length) break;
    /* inside the array checked against HEAP_TOP, so this cannot wrap */
    uint32_t at = elements + (uint32_t)s * 4u;
    /* y * plane_width + x0 + n <= plane_width * plane_height, which the check above keeps inside the address space */
    uint32_t *row = plane + ((uintptr_t)(uint32_t)y * (uintptr_t)(uint32_t)plane_width + (uintptr_t)(uint32_t)x0);
    for (uint32_t i = 0; i < n; i++, at += 4u) {
      uint32_t v = bdj_u32(at);
      uint32_t was = row[i];
      if (((v ^ was) >> 24) != 0) count += (int64_t)((v >> 24) != 0) - (int64_t)((was >> 24) != 0);
      row[i] = v;
    }
  }
  /* as a 32-bit word, as Atomics.add takes graphics-plane.ts's count (the conversion to unsigned is modular) */
  bdj_result(BDJ_RESULT_COUNT, (uint32_t)(uint64_t)count);
  return BDJ_KERNEL_OK;
}
