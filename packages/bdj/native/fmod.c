/*
 * Original code for Seikou: the floating-point remainder of Java's drem and frem (Java Language Specification 15.17.3),
 * which is C's fmod: x - n * y, where n is x / y truncated towards zero to an integer, computed exactly. No library is
 * linked into the module, so the module has its own: long division on the significands' bits (one comparison, one
 * subtraction and one shift per bit of the quotient), with no floating-point arithmetic, so that it gives the same
 * bits wherever it runs.
 *
 * What it guarantees, for every pair of operands:
 * - x NaN, y NaN, x infinite, or y a zero: NaN (the default NaN, 0x7ff8000000000000 or 0x7fc00000; Java does not
 *   define a NaN's payload).
 * - otherwise, y infinite or |x| < |y|: x itself, bit for bit (a zero keeps its sign).
 * - otherwise the exact remainder, with x's sign: it is always representable, being a multiple of the smaller of x's
 *   and y's units in the last place and smaller than |y|, so no rounding happens; a zero remainder is a zero of x's
 *   sign. This is JavaScript's % on doubles, and for floats Math.fround of % on the floats as doubles (the exact
 *   remainder is a float, which fround leaves as it is).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "bdj.h"

#define F64_SIGN 0x8000000000000000ull
#define F64_FRACTION 0x000fffffffffffffull
#define F64_ONE_BIT 0x0010000000000000ull
#define F64_INFINITY 0x7ff0000000000000ull
#define F64_NAN 0x7ff8000000000000ull

double bdj_fmod(double x, double y) {
  uint64_t ux = double_bits(x);
  uint64_t sign = ux & F64_SIGN;
  uint64_t ax = ux ^ sign;
  uint64_t ay = double_bits(y) & ~F64_SIGN;
  if (ay == 0 || ax >= F64_INFINITY || ay > F64_INFINITY) return bits_double(F64_NAN);
  /* an infinite y lands here too: every finite x is below it */
  if (ax < ay) return x;
  if (ax == ay) return bits_double(sign);
  /* the significands with their leading 1 at bit 52, a subnormal's shifted up to it and its exponent taken down */
  int32_t ex = (int32_t)(ax >> 52);
  int32_t ey = (int32_t)(ay >> 52);
  uint64_t mx = ax & F64_FRACTION;
  uint64_t my = ay & F64_FRACTION;
  if (ex == 0) {
    for (ex = 1; (mx & F64_ONE_BIT) == 0; ex--) mx <<= 1;
  } else {
    mx |= F64_ONE_BIT;
  }
  if (ey == 0) {
    for (ey = 1; (my & F64_ONE_BIT) == 0; ey--) my <<= 1;
  } else {
    my |= F64_ONE_BIT;
  }
  /* long division, one quotient bit a step, keeping mx below 2 * my (both stay under 2^54) */
  for (; ex > ey; ex--) {
    if (mx >= my) mx -= my;
    mx <<= 1;
  }
  if (mx >= my) mx -= my;
  if (mx == 0) return bits_double(sign);
  /* the remainder is mx units of y's exponent: normalise, then encode (as a subnormal when the exponent is too small,
   * where the shift drops only zero bits, the remainder being exact) */
  for (; (mx & F64_ONE_BIT) == 0; ex--) mx <<= 1;
  if (ex > 0) return bits_double(sign | ((uint64_t)(uint32_t)ex << 52) | (mx & F64_FRACTION));
  return bits_double(sign | (mx >> (uint32_t)(1 - ex)));
}

#define F32_SIGN 0x80000000u
#define F32_FRACTION 0x007fffffu
#define F32_ONE_BIT 0x00800000u
#define F32_INFINITY 0x7f800000u
#define F32_NAN 0x7fc00000u

float bdj_fmodf(float x, float y) {
  uint32_t ux = float_bits(x);
  uint32_t sign = ux & F32_SIGN;
  uint32_t ax = ux ^ sign;
  uint32_t ay = float_bits(y) & ~F32_SIGN;
  if (ay == 0 || ax >= F32_INFINITY || ay > F32_INFINITY) return bits_float(F32_NAN);
  if (ax < ay) return x;
  if (ax == ay) return bits_float(sign);
  int32_t ex = (int32_t)(ax >> 23);
  int32_t ey = (int32_t)(ay >> 23);
  uint32_t mx = ax & F32_FRACTION;
  uint32_t my = ay & F32_FRACTION;
  if (ex == 0) {
    for (ex = 1; (mx & F32_ONE_BIT) == 0; ex--) mx <<= 1;
  } else {
    mx |= F32_ONE_BIT;
  }
  if (ey == 0) {
    for (ey = 1; (my & F32_ONE_BIT) == 0; ey--) my <<= 1;
  } else {
    my |= F32_ONE_BIT;
  }
  /* mx stays below 2 * my, under 2^25 */
  for (; ex > ey; ex--) {
    if (mx >= my) mx -= my;
    mx <<= 1;
  }
  if (mx >= my) mx -= my;
  if (mx == 0) return bits_float(sign);
  for (; (mx & F32_ONE_BIT) == 0; ex--) mx <<= 1;
  if (ex > 0) return bits_float(sign | ((uint32_t)ex << 23) | (mx & F32_FRACTION));
  return bits_float(sign | (mx >> (uint32_t)(1 - ex)));
}
