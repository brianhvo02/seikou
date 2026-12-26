/*
 * Ported from FFmpeg libavfilter/bwdifdsp.c (ff_bwdif_filter_intra_c, ff_bwdif_filter_line_c,
 * ff_bwdif_filter_edge_c) and libavfilter/vf_bwdif.c (filter_slice), FFmpeg n9.0.2
 * BobWeaver Deinterlacing Filter
 * Copyright (C) 2016 Thomas Mundt <loudmax@yahoo.de>
 * Based on YADIF (Yet Another Deinterlacing Filter)
 * Copyright (C) 2006-2011 Michael Niedermayer <michaelni@gmx.at>
 *               2010      James Darnley <james.darnley@gmail.com>
 * With use of Weston 3 Field Deinterlacing Filter algorithm
 * Copyright (C) 2012 British Broadcasting Corporation, All Rights Reserved
 * Author of de-interlace algorithm: Jim Easterbrook for BBC R&D
 * Based on the process described by Martin Weston for BBC R&D
 * Ported to the Metal Shading Language (8-bit planes only, one fragment per output pixel) and modified for Seikou, 2026.
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

// One field of a picture kept and the other rows interpolated: packages/engine/src/deinterlace/gl-shaders.ts in Metal,
// function for function and in whole numbers, so that it gives the bytes that file and bwdif-cpu.ts beside it give. The
// C macros FILTER_INTRA, FILTER1, SPAT_CHECK, FILTER_LINE, FILTER_EDGE and FILTER2 are written out in the functions that
// use them; a row offset (prefs, mrefs, ...) is a number of rows rather than of bytes. Xcode compiles this file into
// the app's default library, and Deinterlace.swift draws it with the vertex function of Deinterlace.metal.

#include <metal_stdlib>
using namespace metal;

/*
 * Filter coefficients coef_lf and coef_hf taken from BBC PH-2071 (Weston 3 Field Deinterlacer).
 * Used when there is spatial and temporal interpolation.
 * Filter coefficients coef_sp are used when there is spatial interpolation only.
 * Adjusted for matching visual sharpness impression of spatial and temporal interpolation.
 */
constant int COEF_LF0 = 4309;
constant int COEF_LF1 = 213;
constant int COEF_HF0 = 5570;
constant int COEF_HF1 = 3801;
constant int COEF_HF2 = 1016;
constant int COEF_SP0 = 5077;
constant int COEF_SP1 = 981;

using Plane = texture2d<float, access::read>;

/**
 * What the app is told of the picture (`Field` in Deinterlace.swift): the plane's size; the kept field (0 top, 1 bottom:
 * its rows are copied, the others interpolated); that parity xor top field first (vf_bwdif.c's `parity ^ tff`); whether it
 * is a stream's first field (spatial interpolation only); and whether plain line averaging of the kept field takes
 * bwdif's place (the fall-back for a device that can't keep up).
 */
struct Field {
  int2 u_size;
  int u_parity;
  int u_dspParity;
  int u_intra;
  int u_cheap;
};

/** The filter of one component `c` of a plane, over the previous, current and next frame's texture of it. */
struct Bwdif {
  Plane p0, c0, n0;
  Field u;

  /** The codec's own 8-bit value. */
  static int value(Plane plane, int c, int x, int y) { return int(plane.read(uint2(x, y))[c] * 255.0 + 0.5); }

  int P(int c, int x, int y) const { return value(p0, c, x, y); }
  int C(int c, int x, int y) const { return value(c0, c, x, y); }
  int N(int c, int x, int y) const { return value(n0, c, x, y); }
  // prev2 = parity ? prev : cur; next2 = parity ? cur : next
  int PREV2(int c, int x, int y) const { return u.u_dspParity != 0 ? P(c, x, y) : C(c, x, y); }
  int NEXT2(int c, int x, int y) const { return u.u_dspParity != 0 ? C(c, x, y) : N(c, x, y); }

  // bwdifdsp.c ff_bwdif_filter_intra_c (FILTER_INTRA)
  int filterIntra(int c, int x, int y, int prefs, int mrefs, int prefs3, int mrefs3) const {
    int interpol = (COEF_SP0 * (C(c, x, y + mrefs) + C(c, x, y + prefs)) - COEF_SP1 * (C(c, x, y + mrefs3) + C(c, x, y + prefs3))) >> 13;
    return clamp(interpol, 0, 255);
  }

  // bwdifdsp.c ff_bwdif_filter_line_c (mode 0) and ff_bwdif_filter_edge_c (mode 1 with spat, mode 2 without), which
  // share FILTER1, SPAT_CHECK and FILTER2.
  int filterLine(int c, int x, int y, int prefs, int mrefs, int prefs2, int mrefs2, int prefs3, int mrefs3, int prefs4, int mrefs4, int mode) const {
    // FILTER1
    int cc = C(c, x, y + mrefs);
    int prev2 = PREV2(c, x, y), next2 = NEXT2(c, x, y);
    int d = (prev2 + next2) >> 1;
    int e = C(c, x, y + prefs);
    int temporalDiff0 = abs(prev2 - next2);
    int temporalDiff1 = (abs(P(c, x, y + mrefs) - cc) + abs(P(c, x, y + prefs) - e)) >> 1;
    int temporalDiff2 = (abs(N(c, x, y + mrefs) - cc) + abs(N(c, x, y + prefs) - e)) >> 1;
    int diff = max(max(temporalDiff0 >> 1, temporalDiff1), temporalDiff2);
    if (diff == 0) return d;
    if (mode != 2) {
      // SPAT_CHECK
      int b = ((PREV2(c, x, y + mrefs2) + NEXT2(c, x, y + mrefs2)) >> 1) - cc;
      int f = ((PREV2(c, x, y + prefs2) + NEXT2(c, x, y + prefs2)) >> 1) - e;
      int dc = d - cc;
      int de = d - e;
      int mx = max(max(de, dc), min(b, f));
      int mn = min(min(de, dc), max(b, f));
      diff = max(max(diff, mn), -mx);
    }
    int interpol;
    if (mode == 0) {
      // FILTER_LINE
      if (abs(cc - e) > temporalDiff0) {
        interpol = (((COEF_HF0 * (prev2 + next2)
            - COEF_HF1 * (PREV2(c, x, y + mrefs2) + NEXT2(c, x, y + mrefs2) + PREV2(c, x, y + prefs2) + NEXT2(c, x, y + prefs2))
            + COEF_HF2 * (PREV2(c, x, y + mrefs4) + NEXT2(c, x, y + mrefs4) + PREV2(c, x, y + prefs4) + NEXT2(c, x, y + prefs4))) >> 2)
            + COEF_LF0 * (cc + e) - COEF_LF1 * (C(c, x, y + mrefs3) + C(c, x, y + prefs3))) >> 13;
      } else {
        interpol = (COEF_SP0 * (cc + e) - COEF_SP1 * (C(c, x, y + mrefs3) + C(c, x, y + prefs3))) >> 13;
      }
    } else {
      // FILTER_EDGE
      interpol = (cc + e) >> 1;
    }
    // FILTER2
    if (interpol > d + diff) interpol = d + diff;
    else if (interpol < d - diff) interpol = d - diff;
    return clamp(interpol, 0, 255);
  }

  // vf_bwdif.c filter_slice for one pixel: the kept field's rows copied, filter_intra for a stream's first field,
  // filter_edge in the four rows at either edge, filter_line between.
  int pixel(int c, int x, int y) const {
    int h = u.u_size.y;
    if (((y ^ u.u_parity) & 1) == 0) return C(c, x, y);
    // the fall-back: plain field interpolation, the average of the kept field's rows above and below
    if (u.u_cheap != 0) return (C(c, x, y + (y > 0 ? -1 : 1)) + C(c, x, y + (y + 1 < h ? 1 : -1))) >> 1;
    if (u.u_intra != 0) return filterIntra(c, x, y, y + 1 < h ? 1 : -1, y > 0 ? -1 : 1, y + 3 < h ? 3 : -1, y > 2 ? -3 : 1);
    if (y < 4 || y + 5 > h) return filterLine(c, x, y, y + 1 < h ? 1 : -1, y > 0 ? -1 : 1, 2, -2, 0, 0, 0, 0, (y < 2 || y + 3 > h) ? 2 : 1);
    return filterLine(c, x, y, 1, -1, 2, -2, 3, -3, 4, -4, 0);
  }
};

/** A pixel of the luma plane. */
fragment float4 lumaField(float4 at [[position]], Plane prv [[texture(0)]], Plane cur [[texture(1)]], Plane nxt [[texture(2)]],
                          constant Field &field [[buffer(0)]]) {
  Bwdif filter = { prv, cur, nxt, field };
  return float4(float(filter.pixel(0, int(at.x), int(at.y))) / 255.0, 0, 0, 1);
}

/** A pixel of the chroma plane, both components. */
fragment float4 chromaField(float4 at [[position]], Plane prv [[texture(0)]], Plane cur [[texture(1)]], Plane nxt [[texture(2)]],
                            constant Field &field [[buffer(0)]]) {
  Bwdif filter = { prv, cur, nxt, field };
  int x = int(at.x), y = int(at.y);
  return float4(float(filter.pixel(0, x, y)) / 255.0, float(filter.pixel(1, x, y)) / 255.0, 0, 1);
}
