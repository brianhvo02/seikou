/*
 * Original implementation for Seikou, 2026; palette entry semantics from
 * libbluray src/libbluray/decoders/overlay.h (BD_PG_PALETTE_ENTRY).
 *
 * Internal to @seikou/pg: not part of its public API; importable through the package's subpath for Seikou's own use.
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { PgPaletteEntry } from './segments';

/**
 * The YCrCb to RGB matrix of a palette: BT.709 for Blu-ray PG and IG, BT.601 for DVD subpictures, BT.2020 for PG and
 * IG over HDR video on an Ultra HD disc.
 */
export type YcrcbMatrix = 'bt709' | 'bt601' | 'bt2020';

/** Limited-range conversion factors of a matrix with luma weights `kr` and `kb`. */
function factors(kr: number, kb: number) {
  const kg = 1 - kr - kb;
  const krv = (255 / 224) * 2 * (1 - kr);
  const kbu = (255 / 224) * 2 * (1 - kb);
  return { ky: 255 / 219, krv, kbu, kgu: (kbu * kb) / kg, kgv: (krv * kr) / kg };
}

const MATRICES = { bt709: factors(0.2126, 0.0722), bt601: factors(0.299, 0.114), bt2020: factors(0.2627, 0.0593) } as const;

function clamp8(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/** One entry, limited range in the given matrix (BT.709 by default), packed 0xAABBGGRR; alpha is T (not premultiplied). */
export function ycrcbToRgba(e: PgPaletteEntry | undefined, matrix: YcrcbMatrix = 'bt709'): number {
  if (!e) return 0;
  const k = MATRICES[matrix];
  const y = k.ky * (e.y - 16);
  const cr = e.cr - 128;
  const cb = e.cb - 128;
  const r = clamp8(y + k.krv * cr);
  const g = clamp8(y - k.kgu * cb - k.kgv * cr);
  const b = clamp8(y + k.kbu * cb);
  return (((e.t & 0xff) << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/**
 * One entry's R'G'B' as fractions of full scale, limited range in the given matrix, not clamped: for a caller that
 * goes on to another transfer curve (PQ palettes) rather than to 8-bit sRGB.
 */
export function ycrcbToRgb(e: PgPaletteEntry, matrix: YcrcbMatrix): [number, number, number] {
  const k = MATRICES[matrix];
  const y = k.ky * (e.y - 16);
  const cr = e.cr - 128;
  const cb = e.cb - 128;
  return [(y + k.krv * cr) / 255, (y - k.kgu * cb - k.kgv * cr) / 255, (y + k.kbu * cb) / 255];
}

/** 256 entries packed 0xAABBGGRR (the byte order of little-endian ImageData). */
export function paletteToRgba(entries: readonly PgPaletteEntry[]): Uint32Array {
  const out = new Uint32Array(256);
  for (let i = 0; i < 256; i++) out[i] = ycrcbToRgba(entries[i]);
  return out;
}
