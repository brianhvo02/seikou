// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { pqPlaneColours } from './graphics-colour';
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
