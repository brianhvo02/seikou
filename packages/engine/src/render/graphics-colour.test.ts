// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { countBright, PqLikelihood, pqPixelColours, pqPlaneColours } from './graphics-colour';
import { pqInverseEotf, toneMapPixel } from './tone-map';

/** A grey entry whose PQ code stands for `nits`, limited range. */
const grey = (nits: number, t = 255) => ({ y: 16 + 219 * pqInverseEotf(nits), cr: 128, cb: 128, t });
const bytes = (word: number): number[] => [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, word >>> 24];

describe('pqPlaneColours', () => {
  it('shows graphics white (203 cd/m²) as white and keeps the entry\'s transparency when the peak is SDR white', () => {
    const c = pqPlaneColours(203);
    expect(bytes(c.rgba(grey(203)))).toEqual([255, 255, 255, 255]);
    expect(bytes(c.rgba(grey(203, 96)))).toEqual([255, 255, 255, 96]);
    expect(bytes(c.rgba(grey(0)))).toEqual([0, 0, 0, 255]);
    // brighter than white is white
    expect(bytes(c.rgba(grey(1000)))).toEqual([255, 255, 255, 255]);
  });

  it('follows the video\'s curve for its peak', () => {
    const c = pqPlaneColours(1000);
    const code = pqInverseEotf(203);
    const want = Math.round(toneMapPixel([code, code, code], 1000)[0] * 255);
    expect(want).toBeLessThan(250);
    expect(bytes(c.rgba(grey(203)))).toEqual([want, want, want, 255]);
  });

  it('reads the entry with BT.2020\'s matrix', () => {
    // pure BT.2020 red at 100 cd/m²: outside BT.709, so green and blue clip to nothing
    const v = pqInverseEotf(100);
    const red = { y: 16 + 219 * 0.2627 * v, cr: 128 + 224 * 0.5 * v, cb: 128 - (224 * 0.2627 * v) / (2 * (1 - 0.0593)), t: 255 };
    const [r, g, b] = bytes(pqPlaneColours(203).rgba(red));
    expect(r).toBeGreaterThan(200);
    expect(g).toBe(0);
    expect(b).toBe(0);
  });

  it('names itself by its peak, so a plane converted for another peak is converted again', () => {
    expect(pqPlaneColours(203).key).not.toBe(pqPlaneColours(1000).key);
    expect(pqPlaneColours(1000).key).toBe(pqPlaneColours(1000).key);
  });
});

describe('pqPixelColours', () => {
  const convert = (peak: number, pixels: number[]): number[] => {
    const data = new Uint8ClampedArray(pixels);
    pqPixelColours(peak).convert(data, pixels.length / 4, { x: 0, y: 0, width: pixels.length / 4, height: 1 });
    return Array.from(data);
  };

  it('agrees with the video\'s conversion within one code value, for the overlay\'s peak and a stream\'s', () => {
    for (const peak of [203, 600, 1000, 4000]) {
      for (const [r, g, b] of [[148, 148, 148], [0, 0, 0], [255, 255, 255], [1, 1, 1], [20, 30, 40], [200, 40, 10], [10, 180, 90], [60, 60, 230], [120, 121, 119]]) {
        const want = toneMapPixel([r! / 255, g! / 255, b! / 255], peak).map((v) => Math.round(v * 255));
        const got = convert(peak, [r!, g!, b!, 255]);
        for (let i = 0; i < 3; i++) expect(Math.abs(got[i]! - want[i]!), `${peak} ${r},${g},${b}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('shows graphics white as white for the overlay, keeps alpha and leaves transparent pixels alone', () => {
    expect(convert(203, [148, 148, 148, 255, 148, 148, 148, 96, 7, 8, 9, 0])).toEqual([255, 255, 255, 255, 255, 255, 255, 96, 7, 8, 9, 0]);
  });

  it('converts only the rectangle asked for', () => {
    const data = new Uint8ClampedArray(4 * 4 * 2).fill(148);
    pqPixelColours(203).convert(data, 4, { x: 1, y: 1, width: 2, height: 1 });
    expect(Array.from(data.slice(0, 16))).toEqual(new Array(16).fill(148));
    expect(Array.from(data.slice(16))).toEqual([148, 148, 148, 148, 255, 255, 255, 148, 255, 255, 255, 148, 148, 148, 148, 148]);
  });

  it('names itself as the palettes\' conversion for the same peak', () => {
    expect(pqPixelColours(600).key).toBe(pqPlaneColours(600).key);
  });
});

describe('PqLikelihood', () => {
  it('takes a plane as PQ-coded until a twentieth of enough opaque pixels are bright, then never again', () => {
    const coded = new PqLikelihood();
    // too few pixels to judge, however bright
    expect(coded.add(1000, 1000)).toBe(true);
    expect(coded.add(100_000, 3000)).toBe(true);
    expect(coded.likely).toBe(true);
    expect(coded.add(1000, 1000)).toBe(true);
    expect(coded.add(10_000, 2000)).toBe(false);
    expect(coded.add(10_000_000, 0)).toBe(false);
    expect(coded.likely).toBe(false);
  });
});

describe('countBright', () => {
  it('counts the opaque pixels of the rectangle and those with a channel over the bright code', () => {
    const data = new Uint8ClampedArray([255, 0, 0, 255, 200, 200, 200, 255, 0, 201, 0, 1, 255, 255, 255, 0, 9, 9, 9, 255, 250, 250, 250, 255]);
    expect(countBright(data, 3, { x: 0, y: 0, width: 3, height: 2 })).toEqual({ opaque: 5, bright: 3 });
    expect(countBright(data, 3, { x: 1, y: 0, width: 1, height: 2 })).toEqual({ opaque: 2, bright: 0 });
  });
});
