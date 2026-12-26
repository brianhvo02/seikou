/*
 * The C module's drawing kernels: libbluray's BDGraphicsBase span drawing over Java int[]s, for the drawSpanN and
 * drawImageN intrinsics (packages/bdj/src/jvm/natives/intrinsics/graphics.ts, which keep every decision about the Java
 * objects and hand these the arrays, offsets and the composite): bdj_blend draws rows of source pixels into a
 * destination, bdj_fill one colour along a span. They compute what libbluray's Java computes, pixel for pixel,
 * applyComposite's float step included, and write in the order the Java loop and graphics.ts write, so that a source
 * that is the destination array reads each pixel as it stands at that moment. The file also holds the loop's drawing
 * calls: drawSpanN, fillRect and drawImageN with the dirty area's Area.add, and BDRootWindow.isBackBufferClear.
 *
 * Derived from libbluray, src/libbluray/bdj/java/java/awt/BDGraphicsBase.java (alphaBlend, applyComposite, drawSpanN,
 * fillRect, drawImageN), Area.java (add) and BDRootWindow.java (isBackBufferClear).
 * Copyright (C) 2012  libbluray
 * Copyright (C) 2012-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 * Modified for Seikou (2026).
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

#include <float.h>

/* applyComposite's one float multiply must be rounded once, to float: no contraction, no wider evaluation. */
#pragma STDC FP_CONTRACT OFF
#if !defined(FLT_EVAL_METHOD) || FLT_EVAL_METHOD != 0
#error "draw.c needs float arithmetic evaluated in float (FLT_EVAL_METHOD 0)"
#endif

/*
 * BDGraphicsBase.applyComposite: the alpha scaled by the extra alpha in float, as Java (and graphics.ts, through
 * Math.fround) computes it, and narrowed by Java's float-to-int (java_d2i: NaN 0, saturating), whose low 8 bits become
 * the alpha. Everything else is unsigned: a signed shift past the sign is undefined in C.
 */
static inline uint32_t draw_composite(uint32_t rgb, float extra) {
  float a = (float)(rgb >> 24) * extra;
  return ((uint32_t)java_d2i((double)a) << 24) | (rgb & 0x00ffffffu);
}

/* |v| in 64 bits (INT32_MIN's too). */
static inline int64_t llabs_i32(int32_t v) {
  return v < 0 ? -(int64_t)v : (int64_t)v;
}

static inline uint32_t draw_min255(uint32_t v) {
  return v < 255u ? v : 255u;
}

/* BDGraphicsBase.alphaBlend, line for line: every product stays below 2^25 and every division is of unsigned values. */
static inline uint32_t draw_alpha_blend(uint32_t dest, uint32_t src) {
  uint32_t as = src >> 24;
  if (as == 0) return dest;
  if (as == 255) return src;
  uint32_t ad = dest >> 24;
  if (ad == 0) return src;
  uint32_t r = ((src >> 16) & 255u) * as * 255u;
  uint32_t g = ((src >> 8) & 255u) * as * 255u;
  uint32_t b = (src & 255u) * as * 255u;
  ad = ad * (255u - as);
  as = as * 255u + ad;
  r = (r + ((dest >> 16) & 255u) * ad) / as;
  g = (g + ((dest >> 8) & 255u) * ad) / as;
  b = (b + (dest & 255u) * ad) / as;
  r = draw_min255(r);
  g = draw_min255(g);
  b = draw_min255(b);
  ad = draw_min255(as / 255u);
  return (ad << 24) | (r << 16) | (g << 8) | b;
}

/*
 * alphaBlend where neither alpha is 0 and the source's is not 255, for a run of pixels: its three divisions share
 * one divisor, at most 65025, and each quotient is at most 255, so each is its numerator times the divisor's
 * reciprocal 2^40 / divisor + 1, shifted down 40 (exact for every such numerator: 255 * divisor^2 < 2^40). The
 * reciprocal is kept from pixel to pixel in `divisor` and `reciprocal`, since neighbours often share their alphas;
 * the caller starts both at 0.
 */
static inline uint32_t draw_alpha_blend_run(uint32_t dest, uint32_t src, uint32_t *divisor, uint64_t *reciprocal) {
  uint32_t as = src >> 24, ad = dest >> 24;
  uint32_t r = ((src >> 16) & 255u) * as * 255u;
  uint32_t g = ((src >> 8) & 255u) * as * 255u;
  uint32_t b = (src & 255u) * as * 255u;
  ad = ad * (255u - as);
  as = as * 255u + ad;
  if (as != *divisor) {
    *divisor = as;
    *reciprocal = ((uint64_t)1 << 40) / as + 1u;
  }
  uint64_t m = *reciprocal;
  r = (uint32_t)(((uint64_t)(r + ((dest >> 16) & 255u) * ad) * m) >> 40);
  g = (uint32_t)(((uint64_t)(g + ((dest >> 8) & 255u) * ad) * m) >> 40);
  b = (uint32_t)(((uint64_t)(b + (dest & 255u) * ad) * m) >> 40);
  r = draw_min255(r);
  g = draw_min255(g);
  b = draw_min255(b);
  ad = draw_min255(as / 255u);
  return (ad << 24) | (r << 16) | (g << 8) | b;
}

/*
 * Whether `count` elements from index `at` + k * `step` lie inside an array of `length`, for k = 0 and k = rows - 1
 * (rows at least 1), in 64 bits: the rows between start between those two, so they lie inside too.
 */
static inline int draw_rows_inside(int32_t at, int32_t step, int32_t count, int32_t rows, uint32_t length) {
  int64_t last = (int64_t)at + (int64_t)(rows - 1) * (int64_t)step;
  return at >= 0 && (int64_t)at + count <= (int64_t)length && last >= 0 && last + count <= (int64_t)length;
}

/*
 * Rows of source pixels drawn into the destination int[] `dst`: row k (0 to height - 1) writes the `width` elements
 * from dst_at + k * dst_step, from the `width` elements from src_at + k * src_step of the int[] `src` (which may be
 * `dst`). `op` is BLEND_SRC, BLEND_SRC_OVER or BLEND_XOR, plus BLEND_FLIP_X; `extra_alpha_bits` is the composite's
 * extra alpha as a float's bits, `xor_value` the XOR colour (BLEND_XOR only). Rows are written in order, and in each
 * the i-th source pixel, read when it is drawn, goes to the row's i-th element, or its (width - 1 - i)-th with
 * BLEND_FLIP_X. Both arrays and every row's two ranges are checked first (the first and last rows, in 64 bits), and a
 * call of more than one row whose rows overlap in either array (a stride smaller than the width, 0 included) is
 * refused, so that a call never does more than one pass over each array: KERNEL_OK, or KERNEL_BAD_ARGUMENT for another
 * operation or overlapping rows, KERNEL_BAD_ARRAY for a reference that is not an int[], KERNEL_BAD_RANGE for a negative
 * width or height or a row outside its array, with nothing written.
 */
int32_t bdj_blend(uint32_t dst, int32_t dst_at, int32_t dst_step, uint32_t src, int32_t src_at, int32_t src_step, int32_t width, int32_t height,
                  uint32_t op, uint32_t extra_alpha_bits, int32_t xor_value) {
  uint32_t kind = op & ~(uint32_t)BDJ_BLEND_FLIP_X;
  if (kind != BDJ_BLEND_SRC && kind != BDJ_BLEND_SRC_OVER && kind != BDJ_BLEND_XOR) return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t dst_length, src_length;
  uint32_t code = bdj_int_array_length(dst, &dst_length);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  code = bdj_int_array_length(src, &src_length);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (width < 0 || height < 0) return BDJ_KERNEL_BAD_RANGE;
  if (height == 0) return BDJ_KERNEL_OK;
  /* rows that overlap their neighbours: the work is then not bounded by the arrays' lengths */
  if (height > 1 && (llabs_i32(dst_step) < width || llabs_i32(src_step) < width)) return BDJ_KERNEL_BAD_ARGUMENT;
  if (!draw_rows_inside(dst_at, dst_step, width, height, dst_length) || !draw_rows_inside(src_at, src_step, width, height, src_length)) {
    return BDJ_KERNEL_BAD_RANGE;
  }
  if (width == 0) return BDJ_KERNEL_OK;
  int flip = (op & BDJ_BLEND_FLIP_X) != 0;
  float extra = bits_float(extra_alpha_bits);
  uint32_t value = (uint32_t)xor_value;
  /* each row's first element's offset, in uint32_t arithmetic that wraps: every row's lies inside its array */
  uint32_t drow = dst + BDJ_OBJECT_HEADER_BYTES + (uint32_t)dst_at * 4u;
  uint32_t srow = src + BDJ_OBJECT_HEADER_BYTES + (uint32_t)src_at * 4u;
  uint32_t dnext = (uint32_t)dst_step * 4u, snext = (uint32_t)src_step * 4u;
  /* the element the i-th source pixel goes to: from the row's first forward, or from its last back */
  uint32_t dfirst = flip ? (uint32_t)(width - 1) * 4u : 0u;
  uint32_t dinc = flip ? (uint32_t)0u - 4u : 4u;
  uint32_t n = (uint32_t)width;
  /*
   * applyComposite changes a pixel's alpha alone, and by its alpha alone: for more than a few pixels the 256 answers
   * are worked out once, by draw_composite itself, and each pixel looks its own up. Where every alpha keeps its value
   * (an extra alpha of 1) and the arrays are two, BLEND_SRC is a copy of each row.
   */
  uint8_t alphas[256];
  int mapped = kind != BDJ_BLEND_XOR && (int64_t)width * height >= 1024, same = mapped;
  if (mapped) {
    for (uint32_t a = 0; a < 256u; a++) {
      alphas[a] = (uint8_t)(draw_composite(a << 24, extra) >> 24);
      if (alphas[a] != a) same = 0;
    }
  }
  for (int32_t k = 0; k < height; k++) {
    uint32_t d = drow + dfirst;
    uint32_t s = srow;
    if (mapped && kind == BDJ_BLEND_SRC) {
      if (same && !flip && src != dst) {
        const uint32_t *from = (const uint32_t *)bdj_addr(s);
        uint32_t *to = (uint32_t *)bdj_addr(d);
        for (uint32_t i = 0; i < n; i++) to[i] = from[i];
      } else {
        for (uint32_t i = 0; i < n; i++, d += dinc, s += 4u) { uint32_t v = bdj_u32(s); bdj_set_u32(d, ((uint32_t)alphas[v >> 24] << 24) | (v & 0x00ffffffu)); }
      }
    } else if (mapped && kind == BDJ_BLEND_SRC_OVER && !flip && src != dst) {
      /*
       * Two arrays, left to right: alphaBlend's answers that need no arithmetic taken in the loop itself (a clear
       * source pixel leaves the destination, an opaque one or a clear destination takes the source), the rest its own.
       */
      const uint32_t *from = (const uint32_t *)bdj_addr(s);
      uint32_t *to = (uint32_t *)bdj_addr(d);
      uint32_t divisor = 0;
      uint64_t reciprocal = 0;
      for (uint32_t i = 0; i < n; i++) {
        uint32_t v = from[i], as = alphas[v >> 24];
        if (as == 0) continue;
        uint32_t px = (as << 24) | (v & 0x00ffffffu), under = to[i];
        to[i] = as == 255u || (under >> 24) == 0 ? px : draw_alpha_blend_run(under, px, &divisor, &reciprocal);
      }
    } else if (mapped && kind == BDJ_BLEND_SRC_OVER) {
      for (uint32_t i = 0; i < n; i++, d += dinc, s += 4u) {
        uint32_t v = bdj_u32(s), as = (uint32_t)alphas[v >> 24] << 24;
        /* alphaBlend's first answer: a clear pixel leaves the destination as it is */
        if (as != 0) bdj_set_u32(d, draw_alpha_blend(bdj_u32(d), as | (v & 0x00ffffffu)));
      }
    } else if (kind == BDJ_BLEND_SRC) {
      for (uint32_t i = 0; i < n; i++, d += dinc, s += 4u) bdj_set_u32(d, draw_composite(bdj_u32(s), extra));
    } else if (kind == BDJ_BLEND_SRC_OVER) {
      for (uint32_t i = 0; i < n; i++, d += dinc, s += 4u) bdj_set_u32(d, draw_alpha_blend(bdj_u32(d), draw_composite(bdj_u32(s), extra)));
    } else {
      for (uint32_t i = 0; i < n; i++, d += dinc, s += 4u) bdj_set_u32(d, bdj_u32(d) ^ (value ^ bdj_u32(s)));
    }
    drow += dnext;
    srow += snext;
  }
  return BDJ_KERNEL_OK;
}

/*
 * One colour along the `length` elements from index `at` of the int[] `dst`: BLEND_SRC sets them to `colour`,
 * BLEND_SRC_OVER blends it over each (alphaBlend), BLEND_XOR xors each with it; the colour is already composited (and
 * for BLEND_XOR, already the XOR value xored with the pixel). KERNEL_OK, or KERNEL_BAD_ARGUMENT for another operation
 * (a flip included), KERNEL_BAD_ARRAY or KERNEL_BAD_RANGE as arrays.h answers them, with nothing written.
 */
int32_t bdj_fill(uint32_t dst, int32_t at, int32_t length, uint32_t op, int32_t colour) {
  if (op != BDJ_BLEND_SRC && op != BDJ_BLEND_SRC_OVER && op != BDJ_BLEND_XOR) return BDJ_KERNEL_BAD_ARGUMENT;
  uint32_t n;
  uint32_t code = bdj_int_array_length(dst, &n);
  if (code != BDJ_KERNEL_OK) return (int32_t)code;
  if (at < 0 || length < 0 || (int64_t)at + (int64_t)length > (int64_t)n) return BDJ_KERNEL_BAD_RANGE;
  uint32_t c = (uint32_t)colour;
  uint32_t d = dst + BDJ_OBJECT_HEADER_BYTES + (uint32_t)at * 4u;
  uint32_t end = d + (uint32_t)length * 4u;
  /* alphaBlend's own first two answers, taken once for the span: a clear colour leaves every pixel, an opaque one replaces it */
  if (op == BDJ_BLEND_SRC_OVER && (c >> 24) == 0) return BDJ_KERNEL_OK;
  if (op == BDJ_BLEND_SRC || (op == BDJ_BLEND_SRC_OVER && (c >> 24) == 255u)) {
    uint32_t *q = (uint32_t *)bdj_addr(d);
    for (int32_t i = 0; i < length; i++) q[i] = c;
  } else if (op == BDJ_BLEND_SRC_OVER) {
    /* the colour's alpha is neither 0 nor 255 here: a clear pixel takes the colour, any other the blend */
    uint32_t *q = (uint32_t *)bdj_addr(d);
    uint32_t divisor = 0;
    uint64_t reciprocal = 0;
    for (int32_t i = 0; i < length; i++) q[i] = (q[i] >> 24) == 0 ? c : draw_alpha_blend_run(q[i], c, &divisor, &reciprocal);
  } else {
    for (; d != end; d += 4u) bdj_set_u32(d, bdj_u32(d) ^ c);
  }
  return BDJ_KERNEL_OK;
}

/*
 * The loop's C call for drawSpanN(int x, int y, int length, int rgb) (layout.json's C_CALL_DRAW_SPAN): the tests on
 * the Java objects graphics.ts's drawSpanColor makes, then bdj_fill, then the dirty area's Area.add. This file comes
 * after loop.c in the module's one translation unit (exports.c), so it reads the arguments and the parameter table
 * through loop.c's own helpers (C_ARG, C_PARAM, object_class, int_field_ok, monitor_free); loop.c reaches it through
 * its declaration in bdj.h. Where drawSpanColor declines, takes a slower path or reads an object of a class it does not
 * name exactly, the answer is C_LEAVE with nothing changed: every test comes before the first write.
 */

/* AlphaComposite's rules drawSpanN draws (the Java API's constant values). */
#define DRAW_RULE_CLEAR 1
#define DRAW_RULE_SRC 2
#define DRAW_RULE_SRC_OVER 3

/*
 * The instance bytes of the object at `ref` when it is a live object of exactly the class `id` whose instance bytes
 * all lie below the top; 0 otherwise (null included).
 */
static inline uint32_t draw_exact(uint32_t first, uint32_t top, uint32_t ref, uint32_t id) {
  uint32_t rec = ref == 0 ? 0 : object_class(first, top, ref);
  if (rec == 0 || bdj_u32(ref + BDJ_OBJECT_CLASS) != id) return 0;
  uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
  return BDJ_REF_OK(first, top, ref, size) ? size : 0;
}

/* Whether the parameters `from` to `to` of the table at `p` all name 4-byte fields inside an instance of `size` bytes. */
static inline int draw_fields_ok(uint32_t p, uint32_t from, uint32_t to, uint32_t size) {
  for (uint32_t i = from; i <= to; i++) {
    if (!int_field_ok(C_PARAM(p, i), size)) return 0;
  }
  return 1;
}

uint32_t bdj_call_draw_span(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t g = C_ARG(0);
  int32_t x = as_i32(C_ARG(1)), y = as_i32(C_ARG(2)), length = as_i32(C_ARG(3));
  uint32_t rgb = C_ARG(4);
  const uint32_t p = params;
  /* the receiver: assignable to BDGraphicsBase, its fields inside it */
  uint32_t grec = g == 0 ? 0 : object_class(first, top, g);
  if (grec == 0 || !bdj_is_assignable(bdj_u32(g + BDJ_OBJECT_CLASS), C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_GRAPHICS))) return BDJ_C_LEAVE;
  uint32_t gsize = bdj_u32(grec + BDJ_CLASS_INSTANCE_BYTES);
  if (!draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_WIDTH, BDJ_C_PARAMS_DRAW_SPAN_ACTUAL_CLIP, gsize) || !BDJ_REF_OK(first, top, g, gsize)) return BDJ_C_LEAVE;
  /* the clip: exactly a Rectangle; the span's intersection with it, in 64 bits */
  uint32_t clip = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_ACTUAL_CLIP));
  uint32_t csize = draw_exact(first, top, clip, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECTANGLE));
  if (csize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_X, BDJ_C_PARAMS_DRAW_SPAN_RECT_HEIGHT, csize)) return BDJ_C_LEAVE;
  int64_t cx = bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_X)), cy = bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_Y));
  int64_t cr = cx + bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_WIDTH)), cb = cy + bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_HEIGHT));
  int64_t left = cx > x ? cx : x, upper = cy > y ? cy : y;
  int64_t right = cr < (int64_t)x + length ? cr : (int64_t)x + length, lower = cb < (int64_t)y + 1 ? cb : (int64_t)y + 1;
  if (right <= left || lower <= upper || left < 0 || upper < 0) {
    *work = 0;
    return BDJ_C_DONE;
  }
  /* not empty: the row is y, the width at most length's */
  int32_t sx = (int32_t)left, sw = (int32_t)(right - left);
  /* the back buffer, a live int[] */
  uint32_t buf = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_BACK_BUFFER));
  uint32_t n;
  if (buf == 0 || bdj_int_array_length(buf, &n) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  /* the dirty area: exactly an Area, its monitor free for this thread */
  uint32_t dirty = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_DIRTY));
  uint32_t dsize = draw_exact(first, top, dirty, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA));
  if (dsize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_X0, BDJ_C_PARAMS_DRAW_SPAN_AREA_Y1, dsize) || !monitor_free(dirty, thread_token)) return BDJ_C_LEAVE;
  /* the span inside the back buffer, its start y * width + x wrapping as Java's int arithmetic */
  int32_t start = (int32_t)((uint32_t)y * (uint32_t)bdj_i32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_WIDTH)) + (uint32_t)sx);
  if (start < 0 || (int64_t)start + sw > (int64_t)n) return BDJ_C_LEAVE;
  /* the colour: the XOR colour, exactly a Color; else the composite, exactly an AlphaComposite of a rule drawn here */
  uint32_t op, colour;
  uint32_t xor = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_XOR_COLOR));
  if (xor != 0) {
    uint32_t xsize = draw_exact(first, top, xor, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR));
    if (xsize == 0 || !int_field_ok(C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR_VALUE), xsize)) return BDJ_C_LEAVE;
    op = BDJ_BLEND_XOR;
    colour = bdj_u32(xor + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR_VALUE)) ^ rgb;
  } else {
    uint32_t comp = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COMPOSITE));
    uint32_t ksize = draw_exact(first, top, comp, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_ALPHA_COMPOSITE));
    if (ksize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_RULE, BDJ_C_PARAMS_DRAW_SPAN_EXTRA_ALPHA, ksize)) return BDJ_C_LEAVE;
    int32_t rule = bdj_i32(comp + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RULE));
    float extra = bits_float(bdj_u32(comp + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_EXTRA_ALPHA)));
    if (rule == DRAW_RULE_CLEAR) {
      op = BDJ_BLEND_SRC;
      colour = 0;
    } else if (rule == DRAW_RULE_SRC || rule == DRAW_RULE_SRC_OVER) {
      op = rule == DRAW_RULE_SRC ? BDJ_BLEND_SRC : BDJ_BLEND_SRC_OVER;
      colour = draw_composite(rgb, extra);
    } else {
      return BDJ_C_LEAVE;
    }
  }
  /* every test passed: the fill cannot refuse (its array and range are the ones tested above) */
  if (bdj_fill(buf, start, sw, op, (int32_t)colour) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  /* Area.add of (sx, y, sw, 1): every part is not negative here, so it always takes the span */
  uint32_t ax0 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_X0), ay0 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_Y0);
  uint32_t ax1 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_X1), ay1 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_Y1);
  int32_t last = (int32_t)((uint32_t)sx + (uint32_t)sw - 1u);
  if (bdj_i32(ax0) > sx) bdj_set_u32(ax0, (uint32_t)sx);
  if (bdj_i32(ax1) < last) bdj_set_u32(ax1, (uint32_t)last);
  if (bdj_i32(ay0) > y) bdj_set_u32(ay0, (uint32_t)y);
  if (bdj_i32(ay1) < y) bdj_set_u32(ay1, (uint32_t)y);
  *work = (uint32_t)sw;
  return BDJ_C_DONE;
}

/*
 * The loop's C call for BDGraphicsBase.fillRect(x, y, w, h) (layout.json's C_CALL_FILL_RECT): libbluray's method moves
 * the rectangle by the origin, intersects it with the clip, reads the foreground's colour and calls drawSpanN for each
 * row. Here every row is drawn by the kernel drawSpanN's call draws with, once every test that call makes has passed
 * for all of them, so nothing is drawn unless all is; C_BYTECODE (the method's own bytecode) with nothing changed
 * otherwise, and where the method would throw. The table's first 22 parameters are drawSpanN's, at their indexes.
 */
uint32_t bdj_call_fill_rect(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t g = C_ARG(0);
  const uint32_t p = params;
  uint32_t grec = g == 0 ? 0 : object_class(first, top, g);
  if (grec == 0 || !bdj_is_assignable(bdj_u32(g + BDJ_OBJECT_CLASS), C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_GRAPHICS))) return BDJ_C_BYTECODE;
  uint32_t gsize = bdj_u32(grec + BDJ_CLASS_INSTANCE_BYTES);
  if (!draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_WIDTH, BDJ_C_PARAMS_DRAW_SPAN_ACTUAL_CLIP, gsize) ||
      !draw_fields_ok(p, BDJ_C_PARAMS_FILL_RECT_ORIGIN_X, BDJ_C_PARAMS_FILL_RECT_FOREGROUND, gsize) || !BDJ_REF_OK(first, top, g, gsize)) return BDJ_C_BYTECODE;
  /* x and y moved by the origin, wrapping as Java's ints */
  int32_t x = (int32_t)(C_ARG(1) + bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_FILL_RECT_ORIGIN_X)));
  int32_t y = (int32_t)(C_ARG(2) + bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_FILL_RECT_ORIGIN_Y)));
  int32_t w = as_i32(C_ARG(3)), h = as_i32(C_ARG(4));
  /* the clip, exactly a Rectangle, and the foreground, exactly a Color or one of libbluray's two (another subclass may answer getRGB() otherwise) */
  uint32_t clip = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_ACTUAL_CLIP));
  uint32_t csize = draw_exact(first, top, clip, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECTANGLE));
  if (csize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_X, BDJ_C_PARAMS_DRAW_SPAN_RECT_HEIGHT, csize)) return BDJ_C_BYTECODE;
  uint32_t fg = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_FILL_RECT_FOREGROUND));
  uint32_t fsize = draw_exact(first, top, fg, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR));
  /* libbluray's AlphaColor and DVBColor answer getRGB() with Color's; each id is 0 until its class is linked */
  for (uint32_t i = BDJ_C_PARAMS_FILL_RECT_ALPHA_COLOR; fsize == 0 && i <= BDJ_C_PARAMS_FILL_RECT_DVB_COLOR; i++) {
    if (C_PARAM(p, i) != 0) fsize = draw_exact(first, top, fg, C_PARAM(p, i));
  }
  /* a subclass that does not override getRGB(): its vtable holds Color's own method */
  if (fsize == 0 && fg != 0) {
    uint32_t frec = object_class(first, top, fg), id = C_PARAM(p, BDJ_C_PARAMS_FILL_RECT_GET_RGB);
    uint32_t index = C_PARAM(p, BDJ_C_PARAMS_FILL_RECT_GET_RGB_INDEX);
    if (frec != 0 && id != 0 && bdj_is_assignable(bdj_u32(fg + BDJ_OBJECT_CLASS), C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR))) {
      uint32_t vtable = bdj_u32(frec + BDJ_CLASS_VTABLE), size = bdj_u32(frec + BDJ_CLASS_INSTANCE_BYTES);
      if (vtable != 0 && index < bdj_u32(frec + BDJ_CLASS_VTABLE_LENGTH) && bdj_u32(vtable + 4u * index) == id && BDJ_REF_OK(first, top, fg, size)) fsize = size;
    }
  }
  if (fsize == 0 || !int_field_ok(C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR_VALUE), fsize)) return BDJ_C_BYTECODE;
  uint32_t rgb = bdj_u32(fg + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR_VALUE));
  /*
   * The intersection as Rectangle.intersection gives it (64 bits, a width or height below an int's range held at its
   * lowest), then the method's own row loop in ints: where its end y + height does not fit an int the bytecode
   * decides (it may run rows without end).
   */
  int64_t cx = bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_X)), cy = bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_Y));
  int64_t cr = cx + bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_WIDTH)), cb = cy + bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RECT_HEIGHT));
  int64_t left = cx > x ? cx : x, upper = cy > y ? cy : y;
  int64_t right = cr < (int64_t)x + w ? cr : (int64_t)x + w, lower = cb < (int64_t)y + h ? cb : (int64_t)y + h;
  int64_t rw = right - left, rh = lower - upper;
  if (rh < -0x80000000ll) rh = -0x80000000ll;
  if (upper + rh > 0x7fffffff || upper + rh < -0x80000000ll) return BDJ_C_BYTECODE;
  /* no row, rows of no width, or rows drawSpanN draws nothing on (left of 0, or all above it) */
  if (rh <= 0 || rw <= 0 || left < 0 || lower <= 0) {
    *work = 0;
    return BDJ_C_DONE;
  }
  /* drawSpanN draws nothing on a row above 0 */
  if (upper < 0) upper = 0;
  int64_t sw = right - left, rows = lower - upper;
  uint32_t buf = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_BACK_BUFFER));
  uint32_t n;
  if (buf == 0 || bdj_int_array_length(buf, &n) != BDJ_KERNEL_OK) return BDJ_C_BYTECODE;
  uint32_t dirty = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_DIRTY));
  uint32_t dsize = draw_exact(first, top, dirty, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA));
  if (dsize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_X0, BDJ_C_PARAMS_DRAW_SPAN_AREA_Y1, dsize) || !monitor_free(dirty, thread_token)) return BDJ_C_BYTECODE;
  /* every row's span inside the back buffer, with no wrapping: the first and the last are, so all between are */
  int64_t width = bdj_i32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_WIDTH));
  if (width < 0 || upper * width + left + sw > (int64_t)n || (lower - 1) * width + left + sw > (int64_t)n) return BDJ_C_BYTECODE;
  uint32_t op, colour;
  uint32_t xor = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_XOR_COLOR));
  if (xor != 0) {
    uint32_t xsize = draw_exact(first, top, xor, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR));
    if (xsize == 0 || !int_field_ok(C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR_VALUE), xsize)) return BDJ_C_BYTECODE;
    op = BDJ_BLEND_XOR;
    colour = bdj_u32(xor + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COLOR_VALUE)) ^ rgb;
  } else {
    uint32_t comp = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_COMPOSITE));
    uint32_t ksize = draw_exact(first, top, comp, C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_ALPHA_COMPOSITE));
    if (ksize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_SPAN_RULE, BDJ_C_PARAMS_DRAW_SPAN_EXTRA_ALPHA, ksize)) return BDJ_C_BYTECODE;
    int32_t rule = bdj_i32(comp + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_RULE));
    float extra = bits_float(bdj_u32(comp + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_EXTRA_ALPHA)));
    if (rule == DRAW_RULE_CLEAR) {
      op = BDJ_BLEND_SRC;
      colour = 0;
    } else if (rule == DRAW_RULE_SRC || rule == DRAW_RULE_SRC_OVER) {
      op = rule == DRAW_RULE_SRC ? BDJ_BLEND_SRC : BDJ_BLEND_SRC_OVER;
      colour = draw_composite(rgb, extra);
    } else {
      return BDJ_C_BYTECODE;
    }
  }
  /* the first row tells whether the kernel takes the fill; the rest are the same fill a row on */
  if (bdj_fill(buf, (int32_t)(upper * width + left), (int32_t)sw, op, (int32_t)colour) != BDJ_KERNEL_OK) return BDJ_C_BYTECODE;
  for (int64_t row = upper + 1; row < lower; row++) (void)bdj_fill(buf, (int32_t)(row * width + left), (int32_t)sw, op, (int32_t)colour);
  /* Area.add of each row's span, all at once */
  uint32_t ax0 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_X0), ay0 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_Y0);
  uint32_t ax1 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_X1), ay1 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_SPAN_AREA_Y1);
  int32_t sx = (int32_t)left, last = (int32_t)(right - 1), y0 = (int32_t)upper, y1 = (int32_t)(lower - 1);
  if (bdj_i32(ax0) > sx) bdj_set_u32(ax0, (uint32_t)sx);
  if (bdj_i32(ax1) < last) bdj_set_u32(ax1, (uint32_t)last);
  if (bdj_i32(ay0) > y0) bdj_set_u32(ay0, (uint32_t)y0);
  if (bdj_i32(ay1) < y1) bdj_set_u32(ay1, (uint32_t)y1);
  int64_t total = sw * rows;
  *work = total > 0x7fffffff ? 0x7fffffffu : (uint32_t)total;
  return BDJ_C_DONE;
}

/* ImageObserver.ALLBITS: a BDImageConsumer's status once its pixels are complete. */
#define DRAW_ALLBITS 32

/*
 * The loop's C call for drawImageN(Image, dx, dy, dw, dh, sx, sy, sw, sh, flipX, flipY, Color bg, ImageObserver)
 * (layout.json's C_CALL_DRAW_IMAGE): the cases graphics.ts's drawImage finishes through its drawWhole (a complete
 * BDImage drawn at its own size, every row whole, by one bdj_blend), the call that draws nothing for a zero size (false)
 * and the call whose image rectangle the clip does not meet (true, nothing drawn). Every other case is C_LEAVE with
 * nothing changed, every test made before the first write: drawImage's row-by-row path, an image of another class (a
 * BufferedImage whose peer is neither), a background colour, a scaled image, and whatever drawWhole declines. A
 * BufferedImage, and a DVBBufferedImage through its image, is drawn as its peer when that is one of the two.
 * Its helpers are drawSpanN's, above, and loop.c's.
 */
uint32_t bdj_call_draw_image(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work) {
  const uint32_t p = params;
  uint32_t g = C_ARG(0), img = C_ARG(1);
  int32_t dx = as_i32(C_ARG(2)), dy = as_i32(C_ARG(3)), dw = as_i32(C_ARG(4)), dh = as_i32(C_ARG(5));
  int32_t sx = as_i32(C_ARG(6)), sy = as_i32(C_ARG(7)), sw = as_i32(C_ARG(8)), sh = as_i32(C_ARG(9));
  int flip_x = as_i32(C_ARG(10)) != 0, flip_y = as_i32(C_ARG(11)) != 0;
  uint32_t bg = C_ARG(12);
  /* the receiver: assignable to BDGraphicsBase, its fields inside it */
  uint32_t grec = g == 0 ? 0 : object_class(first, top, g);
  if (grec == 0 || !bdj_is_assignable(bdj_u32(g + BDJ_OBJECT_CLASS), C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_GRAPHICS))) return BDJ_C_LEAVE;
  uint32_t gsize = bdj_u32(grec + BDJ_CLASS_INSTANCE_BYTES);
  if (!draw_fields_ok(p, BDJ_C_PARAMS_DRAW_IMAGE_WIDTH, BDJ_C_PARAMS_DRAW_IMAGE_ORIGIN_Y, gsize) || !BDJ_REF_OK(first, top, g, gsize)) return BDJ_C_LEAVE;
  /* a zero size draws nothing: false */
  if (sw == 0 || sh == 0 || dw == 0 || dh == 0) {
    *work = 0;
    return (uint32_t)c_done(args, 0);
  }
  /* the image: no background colour; exactly a BDImage, or exactly a BDImageConsumer whose pixels are complete */
  if (img == 0 || bg != 0) return BDJ_C_LEAVE;
  uint32_t irec = object_class(first, top, img);
  if (irec == 0) return BDJ_C_LEAVE;
  uint32_t icls = bdj_u32(img + BDJ_OBJECT_CLASS), isize = bdj_u32(irec + BDJ_CLASS_INSTANCE_BYTES);
  /*
   * drawImageN draws a buffered image through its peer, as BDGraphicsBase does: exactly a DVBBufferedImage's
   * bufferedImage first (a subclass may answer getImage() differently), then the peer of a BufferedImage or of a
   * subclass of it. Each class's two parameters are 0 until it is linked, and no image is of a class not linked.
   */
  uint32_t dvb = C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_DVB_IMAGE), buffered = C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_BUFFERED_IMAGE);
  if (dvb != 0 && icls == dvb) {
    uint32_t off = C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_DVB_BUFFERED);
    if (!int_field_ok(off, isize) || !BDJ_REF_OK(first, top, img, isize)) return BDJ_C_LEAVE;
    img = bdj_u32(img + off);
    irec = img == 0 ? 0 : object_class(first, top, img);
    if (irec == 0) return BDJ_C_LEAVE;
    icls = bdj_u32(img + BDJ_OBJECT_CLASS);
    isize = bdj_u32(irec + BDJ_CLASS_INSTANCE_BYTES);
  }
  if (buffered != 0 && bdj_is_assignable(icls, buffered)) {
    uint32_t off = C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_BUFFERED_PEER);
    if (!int_field_ok(off, isize) || !BDJ_REF_OK(first, top, img, isize)) return BDJ_C_LEAVE;
    img = bdj_u32(img + off);
    irec = img == 0 ? 0 : object_class(first, top, img);
    if (irec == 0) return BDJ_C_LEAVE;
    icls = bdj_u32(img + BDJ_OBJECT_CLASS);
    isize = bdj_u32(irec + BDJ_CLASS_INSTANCE_BYTES);
  }
  int consumer = icls == C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_CONSUMER);
  if (!consumer && icls != C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_IMAGE)) return BDJ_C_LEAVE;
  if (!draw_fields_ok(p, BDJ_C_PARAMS_DRAW_IMAGE_IMAGE_WIDTH, BDJ_C_PARAMS_DRAW_IMAGE_IMAGE_BACK_BUFFER, isize) || !BDJ_REF_OK(first, top, img, isize)) return BDJ_C_LEAVE;
  if (consumer) {
    if (!int_field_ok(C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_CONSUMER_STATUS), isize)) return BDJ_C_LEAVE;
    if ((bdj_u32(img + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_CONSUMER_STATUS)) & DRAW_ALLBITS) == 0) return BDJ_C_LEAVE;
  }
  /* sizes: a negative one is the image's own; drawn at its own size only, a whole rectangle in int range */
  int32_t stride = bdj_i32(img + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_IMAGE_WIDTH)), iheight = bdj_i32(img + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_IMAGE_HEIGHT));
  if (sw < 0) sw = stride;
  if (sh < 0) sh = iheight;
  if (dw < 0) dw = stride;
  if (dh < 0) dh = iheight;
  if (dw != sw || dh != sh || dw <= 0 || dh <= 0) return BDJ_C_LEAVE;
  /* the image's pixels, a live int[] */
  uint32_t src = bdj_u32(img + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_IMAGE_BACK_BUFFER));
  uint32_t src_length;
  if (src == 0 || bdj_int_array_length(src, &src_length) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  /* the image's rectangle, at the origin (32-bit, wrapping as Java's int arithmetic), its right and bottom ints */
  int32_t x = (int32_t)((uint32_t)dx + bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_ORIGIN_X)));
  int32_t y = (int32_t)((uint32_t)dy + bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_ORIGIN_Y)));
  if ((int64_t)x + dw > INT32_MAX || (int64_t)y + dh > INT32_MAX) return BDJ_C_LEAVE;
  /* the clip: exactly a Rectangle; R, its intersection with the image's rectangle, in 64 bits */
  uint32_t clip = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_ACTUAL_CLIP));
  uint32_t csize = draw_exact(first, top, clip, C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_RECTANGLE));
  if (csize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_IMAGE_RECT_X, BDJ_C_PARAMS_DRAW_IMAGE_RECT_HEIGHT, csize)) return BDJ_C_LEAVE;
  int64_t cx = bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_RECT_X)), cy = bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_RECT_Y));
  int64_t cr = cx + bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_RECT_WIDTH)), cb = cy + bdj_i32(clip + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_RECT_HEIGHT));
  int64_t left = cx > x ? cx : x, upper = cy > y ? cy : y;
  int64_t right = cr < (int64_t)x + dw ? cr : (int64_t)x + dw, lower = cb < (int64_t)y + dh ? cb : (int64_t)y + dh;
  /* R empty: every row's span lies inside the image's rectangle, so none meets the clip; true, nothing drawn */
  if (right <= left || lower <= upper) {
    *work = 0;
    return (uint32_t)c_done(args, 1);
  }
  if (left < 0 || upper < 0) return BDJ_C_LEAVE;
  int32_t rx = (int32_t)left, ry = (int32_t)upper, rw = (int32_t)(right - left), rh = (int32_t)(lower - upper);
  /* the back buffer, a live int[]; the dirty area exactly an Area, its monitor free for this thread */
  uint32_t buf = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_BACK_BUFFER));
  uint32_t buf_length;
  if (buf == 0 || bdj_int_array_length(buf, &buf_length) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  uint32_t dirty = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_DIRTY));
  uint32_t dsize = draw_exact(first, top, dirty, C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_AREA));
  if (dsize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_IMAGE_AREA_X0, BDJ_C_PARAMS_DRAW_IMAGE_AREA_Y1, dsize) || !monitor_free(dirty, thread_token)) return BDJ_C_LEAVE;
  /* the operation: the XOR colour, exactly a Color; else the composite, exactly an AlphaComposite, SRC or SRC_OVER */
  uint32_t op, extra_bits = 0, value = 0;
  uint32_t xor = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_XOR_COLOR));
  if (xor != 0) {
    uint32_t xsize = draw_exact(first, top, xor, C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_COLOR));
    if (xsize == 0 || !int_field_ok(C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_COLOR_VALUE), xsize)) return BDJ_C_LEAVE;
    op = BDJ_BLEND_XOR;
    value = bdj_u32(xor + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_COLOR_VALUE));
  } else {
    uint32_t comp = bdj_u32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_COMPOSITE));
    uint32_t ksize = draw_exact(first, top, comp, C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_ALPHA_COMPOSITE));
    if (ksize == 0 || !draw_fields_ok(p, BDJ_C_PARAMS_DRAW_IMAGE_RULE, BDJ_C_PARAMS_DRAW_IMAGE_EXTRA_ALPHA, ksize)) return BDJ_C_LEAVE;
    int32_t rule = bdj_i32(comp + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_RULE));
    if (rule != DRAW_RULE_SRC && rule != DRAW_RULE_SRC_OVER) return BDJ_C_LEAVE;
    op = rule == DRAW_RULE_SRC ? BDJ_BLEND_SRC : BDJ_BLEND_SRC_OVER;
    extra_bits = bdj_u32(comp + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_EXTRA_ALPHA));
  }
  /* no source row is cut: the whole rows sy and sy + dh - 1 from sx, at the stride, inside the image's pixels */
  int64_t from0 = (int64_t)stride * sy + sx, from_last = (int64_t)stride * ((int64_t)dh - 1 + sy) + sx;
  if (from0 < 0 || from0 + dw > (int64_t)src_length || from_last < 0 || from_last + dw > (int64_t)src_length) return BDJ_C_LEAVE;
  /* no row of R passes the back buffer: its first and last, at the graphics object's width */
  int64_t width = bdj_i32(g + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_WIDTH));
  int64_t d0 = (int64_t)ry * width + rx, d_last = ((int64_t)ry + rh - 1) * width + rx;
  if (d0 < 0 || d0 + rw > (int64_t)buf_length || d_last < 0 || d_last + rw > (int64_t)buf_length) return BDJ_C_LEAVE;
  /* R's rows in the order the row loop draws them: from its first, or with flipY from its last back */
  int64_t r0 = flip_y ? (int64_t)y + dh - ry - rh : (int64_t)ry - y;
  int64_t y0 = flip_y ? (int64_t)ry + rh - 1 : ry;
  int64_t src_at = (int64_t)stride * (r0 + sy) + sx + ((int64_t)rx - x);
  /* every value is inside its array here; the kernel tests them again and refuses overlapping rows, changing nothing */
  if (bdj_blend(buf, (int32_t)(y0 * width + rx), flip_y ? (int32_t)-width : (int32_t)width, src, (int32_t)src_at, stride, rw, rh,
                op | (flip_x ? BDJ_BLEND_FLIP_X : 0u), extra_bits, (int32_t)value) != BDJ_KERNEL_OK) {
    return BDJ_C_LEAVE;
  }
  /* Area.add of R: every part is not negative here, so it always takes it */
  uint32_t ax0 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_AREA_X0), ay0 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_AREA_Y0);
  uint32_t ax1 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_AREA_X1), ay1 = dirty + C_PARAM(p, BDJ_C_PARAMS_DRAW_IMAGE_AREA_Y1);
  int32_t last_x = rx + rw - 1, last_y = ry + rh - 1;
  if (bdj_i32(ax0) > rx) bdj_set_u32(ax0, (uint32_t)rx);
  if (bdj_i32(ax1) < last_x) bdj_set_u32(ax1, (uint32_t)last_x);
  if (bdj_i32(ay0) > ry) bdj_set_u32(ay0, (uint32_t)ry);
  if (bdj_i32(ay1) < last_y) bdj_set_u32(ay1, (uint32_t)last_y);
  *work = (uint32_t)rw * (uint32_t)rh;
  return (uint32_t)c_done(args, 1);
}

/*
 * The loop's C call for BDRootWindow.isBackBufferClear() (layout.json's C_CALL_BACK_BUFFER_CLEAR): whether the first
 * height * width pixels of the back buffer are all 0, as graphics.ts's isBackBufferClear answers it.
 */
int bdj_call_back_buffer_clear(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t w = C_ARG(0);
  uint32_t rec = w == 0 ? 0 : object_class(first, top, w);
  if (rec == 0 || !bdj_is_assignable(bdj_u32(w + BDJ_OBJECT_CLASS), C_PARAM(p, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_CLASS))) return BDJ_C_LEAVE;
  uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
  if (!draw_fields_ok(p, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_WIDTH, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_BACK_BUFFER, size) || !BDJ_REF_OK(first, top, w, size)) return BDJ_C_LEAVE;
  int32_t n = as_i32(bdj_u32(w + C_PARAM(p, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_HEIGHT)) * bdj_u32(w + C_PARAM(p, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_WIDTH)));
  if (n <= 0) return c_done(args, 1);
  uint32_t buf = bdj_u32(w + C_PARAM(p, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_BACK_BUFFER)), length;
  if (bdj_int_array_length(buf, &length) != BDJ_KERNEL_OK || (uint32_t)n > length) return BDJ_C_LEAVE;
  uint32_t px = buf + BDJ_OBJECT_HEADER_BYTES;
  for (uint32_t i = 0; i < (uint32_t)n; i++) {
    if (bdj_u32(px + 4u * i) != 0) {
      *work = i + 1;
      return c_done(args, 0);
    }
  }
  *work = (uint32_t)n;
  return c_done(args, 1);
}
