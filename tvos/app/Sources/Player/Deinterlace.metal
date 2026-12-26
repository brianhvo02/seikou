// SPDX-License-Identifier: LGPL-3.0-or-later
// The deinterlacer's field measurements: three kernels that count what the engine's cadence detector reads. Seikou's own
// code, a port of the three measuring passes in packages/engine/src/deinterlace/gl-backend.ts. Kernel by kernel:
// measureBlocks is its BLOCK_FRAGMENT, measureCells its CELL_FRAGMENT and measureFinal its FINAL_FRAGMENT, and the ten
// words of the last must equal what packages/engine/src/deinterlace/metrics-cpu.ts counts in the same frames, in the
// order metricsFromCounts reads them. After them come the vertex function every drawn picture goes through, and the pass
// that takes a picture's rows from kept ones; the one that interpolates a field is in DeinterlaceBwdif.metal. Nothing
// here decides anything.
//
// The app compiles this file at its first use (Deinterlace.swift), so building the app needs no Metal compiler.

#include <metal_stdlib>
using namespace metal;

/** The block measureBlocks counts in, and the cell comb pixels are counted in (COMB_CELL), in pixels. */
constant int BLOCK = 8;
constant int CELL = 64;
/** COMB_LEVEL. */
constant int COMB_LEVEL = 12;
/** A block's or a cell's words: the combing pixels of the five pairings (woven, topPrev, bottomPrev, topNext, bottomNext), then the sum of differences. */
constant uint WORDS = 6;

using Luma = texture2d<float, access::read>;

/** The codec's own 8-bit value. */
static int lumaAt(Luma plane, int x, int y) { return int(plane.read(uint2(x, y)).r * 255.0 + 0.5); }

/** How many of `side` cover `length`. */
static int parts(int length, int side) { return (length + side - 1) / side; }

static int combSign(int c, int up, int down, int up2, int down2) {
  int du = c - up;
  int dd = c - down;
  if ((du > 0) != (dd > 0) || du == 0 || dd == 0) return 0;
  int apart = min(abs(du), abs(dd));
  if (apart <= COMB_LEVEL) return 0;
  if (abs(2 * c - up2 - down2) >= 2 * apart) return 0;
  return du > 0 ? 1 : -1;
}

/** The comb signs at a pixel: of the woven frame, and of the pairings topPrev, bottomPrev, topNext, bottomNext. */
struct Signs {
  int woven;
  int4 pairs;
};

static Signs signsAt(Luma cur, Luma prv, Luma nxt, int x, int y) {
  int c0 = lumaAt(cur, x, y - 2), c1 = lumaAt(cur, x, y - 1), c2 = lumaAt(cur, x, y), c3 = lumaAt(cur, x, y + 1), c4 = lumaAt(cur, x, y + 2);
  int p0 = lumaAt(prv, x, y - 2), p1 = lumaAt(prv, x, y - 1), p2 = lumaAt(prv, x, y), p3 = lumaAt(prv, x, y + 1), p4 = lumaAt(prv, x, y + 2);
  int n0 = lumaAt(nxt, x, y - 2), n1 = lumaAt(nxt, x, y - 1), n2 = lumaAt(nxt, x, y), n3 = lumaAt(nxt, x, y + 1), n4 = lumaAt(nxt, x, y + 2);
  // A row of cur's own field keeps cur's rows two away and takes the other frame's rows above and below; a row of the
  // other field is the other frame's, between cur's rows.
  int prevOwn = combSign(c2, p1, p3, c0, c4);
  int prevOther = combSign(p2, c1, c3, p0, p4);
  int nextOwn = combSign(c2, n1, n3, c0, c4);
  int nextOther = combSign(n2, c1, c3, n0, n4);
  bool even = (y & 1) == 0;
  return { combSign(c2, c1, c3, c0, c4), even ? int4(prevOwn, prevOther, nextOwn, nextOther) : int4(prevOther, prevOwn, nextOther, nextOwn) };
}

/** One thread a block of the luma, `size` pixels. */
kernel void measureBlocks(Luma cur [[texture(0)]], Luma prv [[texture(1)]], Luma nxt [[texture(2)]],
                          device uint *blocks [[buffer(0)]], constant int2 &size [[buffer(1)]], uint2 at [[thread_position_in_grid]]) {
  int W = size.x, H = size.y;
  int across = parts(W, BLOCK);
  if (int(at.x) >= across || int(at.y) >= parts(H, BLOCK)) return;
  int x0 = int(at.x) * BLOCK, x1 = min(x0 + BLOCK, W);
  int y0 = int(at.y) * BLOCK, y1 = min(y0 + BLOCK, H);
  uint woven = 0, diff = 0;
  uint4 pairs = 0;
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) diff += uint(abs(lumaAt(cur, x, y) - lumaAt(prv, x, y)));
    if (y < 2 || y > H - 3) continue;
    int xs = max(x0, 1), xe = min(x1, W - 1);
    if (xs >= xe) continue;
    Signs l = signsAt(cur, prv, nxt, xs - 1, y), m = signsAt(cur, prv, nxt, xs, y);
    for (int x = xs; x < xe; x++) {
      Signs r = signsAt(cur, prv, nxt, x + 1, y);
      if (m.woven != 0 && l.woven == m.woven && r.woven == m.woven) woven++;
      pairs += uint4(m.pairs != 0 && l.pairs == m.pairs && r.pairs == m.pairs);
      l = m;
      m = r;
    }
  }
  device uint *out = blocks + (at.y * uint(across) + at.x) * WORDS;
  out[0] = woven;
  for (uint k = 0; k < 4; k++) out[1 + k] = pairs[k];
  out[5] = diff;
}

/** One thread a cell: the sums of its blocks. */
kernel void measureCells(device const uint *blocks [[buffer(0)]], constant int2 &size [[buffer(1)]], device uint *cells [[buffer(2)]],
                         uint2 at [[thread_position_in_grid]]) {
  int across = parts(size.x, CELL), blocksAcross = parts(size.x, BLOCK), blocksDown = parts(size.y, BLOCK), side = CELL / BLOCK;
  if (int(at.x) >= across || int(at.y) >= parts(size.y, CELL)) return;
  uint sum[WORDS] = { 0 };
  for (int j = int(at.y) * side; j < min((int(at.y) + 1) * side, blocksDown); j++) {
    for (int i = int(at.x) * side; i < min((int(at.x) + 1) * side, blocksAcross); i++) {
      for (uint k = 0; k < WORDS; k++) sum[k] += blocks[uint(j * blocksAcross + i) * WORDS + k];
    }
  }
  for (uint k = 0; k < WORDS; k++) cells[(at.y * uint(across) + at.x) * WORDS + k] = sum[k];
}

/** Word `k` of a cell; past the edge there is nothing. */
static uint cellAt(device const uint *cells, int across, int down, int i, int j, uint k) {
  return i < across && j < down ? cells[uint(j * across + i) * WORDS + k] : 0;
}

/** One thread: the largest count of any window of 2x2 cells for each pairing, the four pairings' totals, and the sum of differences. */
kernel void measureFinal(device const uint *cells [[buffer(0)]], constant int2 &size [[buffer(1)]], device uint *out [[buffer(2)]]) {
  int across = parts(size.x, CELL), down = parts(size.y, CELL);
  // windows start at every cell but the last column and row, or at the one there is
  int wi = max(1, across - 1), wj = max(1, down - 1);
  uint wmax[5] = { 0 }, total[5] = { 0 }, diff = 0;
  for (int j = 0; j < down; j++) {
    for (int i = 0; i < across; i++) {
      diff += cellAt(cells, across, down, i, j, 5);
      for (uint k = 0; k < 5; k++) {
        total[k] += cellAt(cells, across, down, i, j, k);
        if (i >= wi || j >= wj) continue;
        wmax[k] = max(wmax[k], cellAt(cells, across, down, i, j, k) + cellAt(cells, across, down, i + 1, j, k)
                                   + cellAt(cells, across, down, i, j + 1, k) + cellAt(cells, across, down, i + 1, j + 1, k));
      }
    }
  }
  for (uint k = 0; k < 5; k++) out[k] = wmax[k];
  for (uint k = 1; k < 5; k++) out[4 + k] = total[k];
  out[9] = diff;
}

/** The whole of a plane, as one triangle that reaches past it. */
vertex float4 whole(uint corner [[vertex_id]]) {
  return float4(corner == 1 ? 3.0 : -1.0, corner == 2 ? 3.0 : -1.0, 0, 1);
}

/** A pixel of either plane: rows 0, 2, ... from `even` and rows 1, 3, ... from `odd`, counted in the plane's own rows. */
fragment float4 rowsFragment(float4 at [[position]], texture2d<float, access::read> even [[texture(0)]], texture2d<float, access::read> odd [[texture(1)]]) {
  uint2 pixel = uint2(at.xy);
  return (pixel.y & 1) == 0 ? even.read(pixel) : odd.read(pixel);
}
