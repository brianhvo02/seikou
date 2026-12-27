// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The colours of PG and IG palettes over HDR video. On an Ultra HD disc whose video is HDR, the palettes of subtitles
 * and menus are coded like the video: BT.2020 primaries and matrix with the PQ (SMPTE ST 2084) curve, where white
 * text sits near 203 cd/m², a mid grey when read as BT.709. {@link pqPlaneColours} reads an entry that way and puts
 * it through the video's HDR to SDR conversion (`tone-map.ts`). A disc's Java draws its menus in full colour, not
 * through a palette, and codes them the same way: {@link pqPixelColours} converts such pixels.
 * @internal
 */
import type { PlaneColours } from '@seikou/pg';
import { ycrcbToRgb } from '@seikou/pg/palette';
import { pqEotf } from './hdr-overlay';
import { BT2020_TO_BT709, SDR_WHITE_NITS, toneCurve, toneMapPixel } from './tone-map';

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

/** How the pixels of a full-colour plane (a disc's Java graphics) are read over HDR video. */
export interface PixelColours {
  /** Names the conversion: pixels converted under another key are converted again from the plane. */
  readonly key: string;
  /**
   * Converts the pixels of `rect` in `data` (RGBA, straight alpha, `stride` pixels a row) in place. Alpha is kept, and
   * a wholly transparent pixel is left as it is.
   */
  convert(data: Uint8ClampedArray, stride: number, rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): void;
}

/** Steps of the scale table per cd/m², and its last entry (PQ's 10000 cd/m²). */
const SCALE_STEPS = 4;
const SCALE_LAST = 10000 * SCALE_STEPS;
/** The last entry of the sRGB encoding table: fine enough that a step is a fifth of a code value at black. */
const ENCODE_LAST = 16384;

const srgbEncode = (v: number): number => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

/**
 * The conversion of {@link pqPixelColours} as its tables, for a host that converts the pixels itself: a channel's code
 * value to cd/m² (`nits`, 256 entries), BT.2020 to BT.709 in linear light (`matrix`, row by row), what the brightest
 * channel's light, times `scaleSteps` and rounded, multiplies all three by to give light in [0, 1] of SDR white
 * (`scale`), and the sRGB code of light in [0, 1] times the table's last index (`encode`).
 */
export interface PqColourTables {
  readonly nits: Float32Array;
  readonly matrix: Float32Array;
  readonly scale: Float32Array;
  readonly scaleSteps: number;
  readonly encode: Uint8Array;
}

/** The tables of the conversion from BT.2020 PQ to sRGB for a peak of `peakNits` cd/m². */
export function pqColourTables(peakNits: number): PqColourTables {
  const nits = new Float32Array(256);
  for (let i = 0; i < 256; i++) nits[i] = pqEotf(i / 255);
  const scale = new Float32Array(SCALE_LAST + 1);
  for (let i = 0; i <= SCALE_LAST; i++) {
    const n = Math.max(i, 0.2) / SCALE_STEPS;
    scale[i] = toneCurve(n, peakNits) / n / SDR_WHITE_NITS;
  }
  const encode = new Uint8Array(ENCODE_LAST + 1);
  for (let i = 0; i <= ENCODE_LAST; i++) encode[i] = Math.round(255 * srgbEncode(i / ENCODE_LAST));
  return { nits, matrix: Float32Array.from(BT2020_TO_BT709.flat()), scale, scaleSteps: SCALE_STEPS, encode };
}

/**
 * Pixels read as BT.2020 PQ and converted to sRGB for a peak of `peakNits` cd/m², as {@link pqPlaneColours} converts
 * a palette entry, from tables: a plane has two million pixels, and a menu's page change redraws most of them. The
 * result is within one code value of `toneMapPixel`.
 */
export function pqPixelColours(peakNits: number): PixelColours {
  const { nits, scale, encode } = pqColourTables(peakNits);
  const [m0, m1, m2] = BT2020_TO_BT709;
  const out = (v: number): number => encode[v >= 1 ? ENCODE_LAST : Math.round(v * ENCODE_LAST)]!;
  return {
    key: pqPlaneColours.key(peakNits),
    convert: (data, stride, rect) => {
      // a menu's flat areas repeat one colour: the last pixel's answer is kept
      let last = -1;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = rect.y; y < rect.y + rect.height; y++) {
        let o = (y * stride + rect.x) * 4;
        for (let x = 0; x < rect.width; x++, o += 4) {
          if (data[o + 3] === 0) continue;
          const packed = (data[o]! << 16) | (data[o + 1]! << 8) | data[o + 2]!;
          if (packed !== last) {
            last = packed;
            const lr = nits[data[o]!]!;
            const lg = nits[data[o + 1]!]!;
            const lb = nits[data[o + 2]!]!;
            const cr = Math.max(0, m0[0] * lr + m0[1] * lg + m0[2] * lb);
            const cg = Math.max(0, m1[0] * lr + m1[1] * lg + m1[2] * lb);
            const cb = Math.max(0, m2[0] * lr + m2[1] * lg + m2[2] * lb);
            const k = scale[Math.min(SCALE_LAST, Math.round(Math.max(cr, cg, cb) * SCALE_STEPS))]!;
            r = out(cr * k);
            g = out(cg * k);
            b = out(cb * k);
          }
          data[o] = r;
          data[o + 1] = g;
          data[o + 2] = b;
        }
      }
    },
  };
}

/** A channel over this code value would be brighter than about 1800 cd/m2 in PQ: no menu is drawn up there. */
export const PQ_BRIGHT_OVER = 200;
/** The fewest opaque pixels a judgement is made on, and the share of them (one in this many) that may be bright. */
const PQ_JUDGED_PIXELS = 4096;
const PQ_BRIGHT_SHARE = 20;

/**
 * Whether a disc's Java graphics over HDR video look coded as BT.2020 PQ, judged by what Java has drawn. An Ultra HD
 * disc's Java says which way it draws through its graphics configuration (`org.blurayx.uhd.ui`), which the class
 * library does not pass on; some discs draw HDR-coded pictures, with white near code 148, and others ordinary ones,
 * which converted would be blown out. Pictures coded for HDR hardly use the codes over {@link PQ_BRIGHT_OVER}, and
 * ordinary ones are full of them: once more than a twentieth of the opaque pixels counted are that bright, the
 * plane is taken as ordinary, for good.
 */
export class PqLikelihood {
  private opaque = 0;
  private bright = 0;
  private ordinary = false;

  /** Counts a drawn area: its pixels that are not transparent, and those of them with a channel over {@link PQ_BRIGHT_OVER}. Says whether the plane still looks PQ-coded. */
  add(opaque: number, bright: number): boolean {
    this.opaque += opaque;
    this.bright += bright;
    if (this.opaque >= PQ_JUDGED_PIXELS && this.bright * PQ_BRIGHT_SHARE > this.opaque) this.ordinary = true;
    return !this.ordinary;
  }

  /** Whether the plane still looks PQ-coded. */
  get likely(): boolean {
    return !this.ordinary;
  }
}

/** The pixels of `rect` in `data` (RGBA, `stride` pixels a row) that are not transparent, and those of them with a channel over {@link PQ_BRIGHT_OVER}. */
export function countBright(data: Uint8ClampedArray, stride: number, rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): { opaque: number; bright: number } {
  let opaque = 0;
  let bright = 0;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    let o = (y * stride + rect.x) * 4;
    for (let x = 0; x < rect.width; x++, o += 4) {
      if (data[o + 3] === 0) continue;
      opaque++;
      if (data[o]! > PQ_BRIGHT_OVER || data[o + 1]! > PQ_BRIGHT_OVER || data[o + 2]! > PQ_BRIGHT_OVER) bright++;
    }
  }
  return { opaque, bright };
}
