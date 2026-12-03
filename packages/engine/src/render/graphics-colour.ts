// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The colours of PG and IG palettes over HDR video. On an Ultra HD disc whose video is HDR, the palettes of subtitles
 * and menus are coded like the video: BT.2020 primaries and matrix with the PQ (SMPTE ST 2084) curve, where white
 * text sits near 203 cd/m², a mid grey when read as BT.709. {@link pqPlaneColours} reads an entry that way and puts
 * it through the video's HDR to SDR conversion (`tone-map.ts`).
 * @internal
 */
import type { PlaneColours } from '@seikou/pg';
import { ycrcbToRgb } from '@seikou/pg/palette';
import { toneMapPixel } from './tone-map';

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Palette entries read as BT.2020 PQ and converted to sRGB for a peak of `peakNits` cd/m², as `toneMapPixel` converts
 * a video pixel. With the peak at SDR white (203) nothing is eased: 203 cd/m² and above is white, which is what the
 * HDR overlay wants, since its gain puts white back at 203 cd/m².
 */
export function pqPlaneColours(peakNits: number): PlaneColours {
  return {
    key: pqPlaneColours.key(peakNits),
    rgba: (e) => {
      const [r, g, b] = toneMapPixel(ycrcbToRgb(e, 'bt2020').map(clamp01), peakNits);
      return (((e.t & 0xff) << 24) | (Math.round(b * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(r * 255)) >>> 0;
    },
  };
}

/** The `PlaneColours.key` of {@link pqPlaneColours} for a peak. */
pqPlaneColours.key = (peakNits: number): string => `bt2020-pq:${peakNits}`;
