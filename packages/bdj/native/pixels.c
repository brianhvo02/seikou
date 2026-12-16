/*
 * Original code for Seikou: the C module's pixel kernels, for the image loop hooks
 * (packages/bdj/src/jvm/natives/intrinsics/image.ts and the class library's PNG row hook, which keep every decision
 * about the Java objects and hand these arrays and numbers). bdj_pixels_direct and bdj_pixels_indexed turn a run of
 * decoded pixels into ARGB through a colour model reduced to numbers: for a direct model, the place of each of its
 * eight-bit components; for an indexed one, its table and mask. bdj_png_row turns the samples of a defiltered PNG row
 * into pixels.
 *
 * Written from the behaviour java.awt.image.DirectColorModel.getRGB(int) is specified to have (for an sRGB model that
 * is not premultiplied, each component is its masked bits shifted down, and alpha is 255 when the model has none) and
 * IndexColorModel's (the table's entry for the pixel's masked bits), and from the PNG specification (ISO/IEC 15948,
 * section 7.2: the samples of a pixel in the order R, G, B, A for colour types 2 and 6, one byte each at bit depth 8;
 * section 11.3.2.1, tRNS: a colour type 2 pixel equal to the transparent colour is transparent), not from the class
 * library's code. Each writes in the order the hook it stands in for writes, so that a source that is the destination
 * array reads each element as it stands at that moment.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/* Whether every element at `at` + k * `step`, for k from 0 to `count` - 1 (count at least 1), lies in an array of
 * `length`, in 64 bits: the first and the last, since the rest lie between them. */
static inline int pixels_strided_inside(int32_t at, int32_t step, int32_t count, uint32_t length) {
  int64_t last = (int64_t)at + (int64_t)(count - 1) * (int64_t)step;
  return at >= 0 && (int64_t)at < (int64_t)length && last >= 0 && last < (int64_t)length;
}

/*
 * The source pixels of bdj_pixels_direct and bdj_pixels_indexed: a byte[] with PIXELS_BYTES, else an int[], and
 * `count` of them from `at` inside it; KERNEL_OK with the first one's offset in *first, or a refusal.
 */
static inline __attribute__((always_inline)) uint32_t pixels_source(uint32_t src, int32_t at, int32_t count, uint32_t flags, uint32_t *first) {
  uint32_t length;
  uint32_t code = (flags & BDJ_PIXELS_BYTES) != 0 ? bdj_array_length(src, 1, &length) : bdj_int_array_length(src, &length);
  if (code != BDJ_KERNEL_OK) return code;
  if (at < 0 || count < 0 || (int64_t)at + (int64_t)count > (int64_t)length) return BDJ_KERNEL_BAD_RANGE;
  *first = src + BDJ_OBJECT_HEADER_BYTES + (uint32_t)at * ((flags & BDJ_PIXELS_BYTES) != 0 ? 1u : 4u);
  return BDJ_KERNEL_OK;
}

/* The int[] `dst` and its `count` elements from `at`: KERNEL_OK with the first one's offset in *first, or a refusal. */
static inline __attribute__((always_inline)) uint32_t pixels_destination(uint32_t dst, int32_t at, int32_t count, uint32_t *first) {
  uint32_t length;
  uint32_t code = bdj_int_array_length(dst, &length);
  if (code != BDJ_KERNEL_OK) return code;
  if (at < 0 || count < 0 || (int64_t)at + (int64_t)count > (int64_t)length) return BDJ_KERNEL_BAD_RANGE;
  *first = dst + BDJ_OBJECT_HEADER_BYTES + (uint32_t)at * 4u;
  return BDJ_KERNEL_OK;
}

/*
 * `count` pixels from index `src_at` of `src` (an int[], or a byte[] with PIXELS_BYTES, its pixels taken & 0xff)
 * converted into the int[] `dst` from `dst_at`, in order, each read just before its conversion is written: pixel p
 * becomes A << 24 | R << 16 | G << 8 | B, where R is (p >> red) & 255 for red the low byte of `shifts`, G and B
 * likewise from its second and third bytes, and A from its top byte, or 255 when that is PIXELS_NO_ALPHA. KERNEL_OK;
 * or a refusal, with nothing written: KERNEL_BAD_ARGUMENT for a flag other than PIXELS_BYTES or a shift above 24
 * (other than PIXELS_NO_ALPHA for alpha), KERNEL_BAD_ARRAY or KERNEL_BAD_RANGE as arrays.h answers them.
 */
int32_t bdj_pixels_direct(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t shifts, uint32_t flags) {
  if ((flags & ~(uint32_t)BDJ_PIXELS_BYTES) != 0) return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t r = shifts & 255u, g = (shifts >> 8) & 255u, b = (shifts >> 16) & 255u, a = shifts >> 24;
  if (r > 24u || g > 24u || b > 24u || (a > 24u && a != BDJ_PIXELS_NO_ALPHA)) return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t d, s;
  uint32_t code = pixels_destination(dst, dst_at, count, &d);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  code = pixels_source(src, src_at, count, flags, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  /* no alpha: a shift of 0 and an alpha forced to 255 by the or */
  uint32_t alpha_or = a == BDJ_PIXELS_NO_ALPHA ? 0xff000000u : 0u;
  uint32_t alpha_mask = a == BDJ_PIXELS_NO_ALPHA ? 0u : 255u;
  uint32_t as = a == BDJ_PIXELS_NO_ALPHA ? 0u : a;
  uint32_t n = (uint32_t)count;
  if ((flags & BDJ_PIXELS_BYTES) != 0) {
    for (uint32_t k = 0; k < n; k++, d += 4u, s += 1u) {
      uint32_t p = bdj_u8(s);
      bdj_set_u32(d, alpha_or | (((p >> as) & alpha_mask) << 24) | (((p >> r) & 255u) << 16) | (((p >> g) & 255u) << 8) | ((p >> b) & 255u));
    }
  } else {
    for (uint32_t k = 0; k < n; k++, d += 4u, s += 4u) {
      uint32_t p = bdj_u32(s);
      bdj_set_u32(d, alpha_or | (((p >> as) & alpha_mask) << 24) | (((p >> r) & 255u) << 16) | (((p >> g) & 255u) << 8) | ((p >> b) & 255u));
    }
  }
  return BDJ_KERNEL_OK;
}

/*
 * `count` pixels from index `src_at` of `src` (an int[], or a byte[] with PIXELS_BYTES, taken & 0xff) converted into
 * the int[] `dst` from `dst_at`, in order: pixel p becomes the element (p & mask) of the int[] `table`, read when the
 * pixel is converted (the table may be either array). KERNEL_OK; or a refusal, with nothing written:
 * KERNEL_BAD_ARGUMENT for a flag other than PIXELS_BYTES, KERNEL_BAD_ARRAY as arrays.h answers it, KERNEL_BAD_RANGE
 * for a range outside its array or a mask that is negative or not below the table's length.
 */
int32_t bdj_pixels_indexed(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t table, int32_t mask, uint32_t flags) {
  if ((flags & ~(uint32_t)BDJ_PIXELS_BYTES) != 0) return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t d, s, entries;
  uint32_t code = pixels_destination(dst, dst_at, count, &d);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  code = pixels_source(src, src_at, count, flags, &s);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  code = bdj_int_array_length(table, &entries);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (mask < 0 || (uint32_t)mask >= entries) return BDJ_KERNEL_BAD_RANGE;
  /* p & mask is at most mask, below the table's length */
  uint32_t t = table + BDJ_OBJECT_HEADER_BYTES;
  uint32_t m = (uint32_t)mask;
  uint32_t n = (uint32_t)count;
  if ((flags & BDJ_PIXELS_BYTES) != 0) {
    for (uint32_t k = 0; k < n; k++, d += 4u, s += 1u) bdj_set_u32(d, bdj_u32(t + (bdj_u8(s) & m) * 4u));
  } else {
    for (uint32_t k = 0; k < n; k++, d += 4u, s += 4u) bdj_set_u32(d, bdj_u32(t + (bdj_u32(s) & m) * 4u));
  }
  return BDJ_KERNEL_OK;
}

/*
 * `count` pixels of a defiltered PNG row: pixel k reads its samples from index `spos` + k * step of the byte[] `row`
 * and writes element `at` + k * `col_inc` of `out` (`col_inc` of either sign, or 0), k from 0 up, each pixel's
 * samples read just before it is written. By `kind`:
 *   PNG_ROW_RGBA: step 4, R, G, B, A to A << 24 | R << 16 | G << 8 | B in the int[] `out`;
 *   PNG_ROW_RGB: step 3, R, G, B to R << 16 | G << 8 | B, or'd with 0xff000000 unless it equals `transparent`, in the
 *     int[] `out`;
 *   PNG_ROW_BYTES: step 1, the byte itself into the byte[] `out` (which may be `row`).
 * KERNEL_OK; or a refusal, with nothing written: KERNEL_BAD_ARGUMENT for another kind, KERNEL_BAD_ARRAY as arrays.h
 * answers it, KERNEL_BAD_RANGE for a negative count or `spos`, samples past the row's end, or a first or last pixel
 * outside `out`, each checked in 64 bits before anything is written.
 */
int32_t bdj_png_row(uint32_t kind, uint32_t row, int32_t spos, uint32_t out, int32_t at, int32_t col_inc, int32_t count, int32_t transparent) {
  uint32_t step;
  if (kind == BDJ_PNG_ROW_RGBA) step = 4u;
  else if (kind == BDJ_PNG_ROW_RGB) step = 3u;
  else if (kind == BDJ_PNG_ROW_BYTES) step = 1u;
  else return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t row_length, out_length;
  uint32_t code = bdj_array_length(row, 1, &row_length);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  code = kind == BDJ_PNG_ROW_BYTES ? bdj_array_length(out, 1, &out_length) : bdj_int_array_length(out, &out_length);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (count < 0 || spos < 0 || (int64_t)spos + (int64_t)count * (int64_t)step > (int64_t)row_length) return BDJ_KERNEL_BAD_RANGE;
  if (count == 0) return BDJ_KERNEL_OK;
  if (!pixels_strided_inside(at, col_inc, count, out_length)) return BDJ_KERNEL_BAD_RANGE;
  uint32_t s = row + BDJ_OBJECT_HEADER_BYTES + (uint32_t)spos;
  uint32_t n = (uint32_t)count;
  if (kind == BDJ_PNG_ROW_BYTES) {
    /* in uint32_t arithmetic that wraps: every pixel's element lies inside `out` */
    uint32_t o = out + BDJ_OBJECT_HEADER_BYTES + (uint32_t)at;
    uint32_t inc = (uint32_t)col_inc;
    for (uint32_t k = 0; k < n; k++, s += 1u, o += inc) bdj_set_u8(o, bdj_u8(s));
    return BDJ_KERNEL_OK;
  }
  uint32_t o = out + BDJ_OBJECT_HEADER_BYTES + (uint32_t)at * 4u;
  uint32_t inc = (uint32_t)col_inc * 4u;
  if (kind == BDJ_PNG_ROW_RGBA) {
    for (uint32_t k = 0; k < n; k++, s += 4u, o += inc) {
      bdj_set_u32(o, ((uint32_t)bdj_u8(s + 3u) << 24) | ((uint32_t)bdj_u8(s) << 16) | ((uint32_t)bdj_u8(s + 1u) << 8) | (uint32_t)bdj_u8(s + 2u));
    }
  } else {
    uint32_t clear = (uint32_t)transparent;
    for (uint32_t k = 0; k < n; k++, s += 3u, o += inc) {
      uint32_t p = ((uint32_t)bdj_u8(s) << 16) | ((uint32_t)bdj_u8(s + 1u) << 8) | (uint32_t)bdj_u8(s + 2u);
      bdj_set_u32(o, p == clear ? p : p | 0xff000000u);
    }
  }
  return BDJ_KERNEL_OK;
}
