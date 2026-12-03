// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { pqEotf } from './hdr-overlay';
import { DEFAULT_PEAK_NITS, SDR_WHITE_NITS, TONE_MAP_FRAGMENT, pqInverseEotf, streamMaxCll, toneCurve, toneMapPeak, toneMapPixel } from './tone-map';

const pq = (nits: number): number => pqInverseEotf(nits);
const grey = (nits: number, peak: number): number[] => toneMapPixel([pq(nits), pq(nits), pq(nits)], peak).map((v) => Math.round(v * 255));
// BT.709 primaries in BT.2020 (BT.2087)
const from709 = (r: number, g: number, b: number): [number, number, number] => [
  0.6274 * r + 0.3293 * g + 0.0433 * b, 0.0691 * r + 0.9195 * g + 0.0114 * b, 0.0164 * r + 0.088 * g + 0.8956 * b,
];

describe('pqInverseEotf', () => {
  it('is the inverse of the PQ EOTF', () => {
    for (const nits of [0, 0.5, 100, 203, 1000, 4000, 10000]) expect(pqEotf(pqInverseEotf(nits))).toBeCloseTo(nits, 3);
    expect(pqInverseEotf(100)).toBeCloseTo(0.5081, 4);
    expect(pqInverseEotf(10000)).toBe(1);
  });
});

describe('toneCurve', () => {
  it('leaves everything under the knee as it is', () => {
    for (const nits of [0, 1, 20, 80]) expect(toneCurve(nits, 1000)).toBeCloseTo(nits, 6);
  });

  it('takes the peak to SDR white and never passes it', () => {
    expect(toneCurve(1000, 1000)).toBeCloseTo(SDR_WHITE_NITS, 3);
    expect(toneCurve(4000, 4000)).toBeCloseTo(SDR_WHITE_NITS, 3);
    expect(toneCurve(9000, 1000)).toBeCloseTo(SDR_WHITE_NITS, 3); // brighter than the stream said it would get
  });

  it('rises all the way, with no step at the knee', () => {
    for (const peak of [400, 1000, 4000, 10000]) {
      let last = -1;
      for (let nits = 0; nits <= peak; nits += peak / 400) {
        const out = toneCurve(nits, peak);
        expect(out).toBeGreaterThanOrEqual(last);
        expect(out - Math.max(last, 0)).toBeLessThan(peak / 400 + 1e-6); // never steeper than the input
        last = out;
      }
    }
  });

  it('is the identity for a stream no brighter than SDR white', () => {
    for (const nits of [10, 100, 203]) expect(toneCurve(nits, 203)).toBeCloseTo(nits, 6);
    expect(toneCurve(150, 100)).toBeCloseTo(150, 6);
    expect(toneCurve(500, 100)).toBeCloseTo(SDR_WHITE_NITS, 6);
  });

  it('keeps HDR reference white bright in a 1000 cd/m² stream', () => {
    const white = toneCurve(203, 1000);
    expect(white).toBeGreaterThan(145);
    expect(white).toBeLessThan(165);
  });
});

describe('toneMapPixel', () => {
  it('maps greys to sRGB with SDR white at 203 cd/m²', () => {
    expect(grey(0, 1000)).toEqual([0, 0, 0]);
    expect(grey(1000, 1000)).toEqual([255, 255, 255]);
    expect(grey(10000, 1000)).toEqual([255, 255, 255]);
    const mid = grey(100, 1000);
    expect(mid[0]).toBe(mid[1]);
    expect(mid[1]).toBe(mid[2]);
    expect(mid[0]).toBeGreaterThan(180); // 100/203 of white, where the browsers' own conversion gives about 135
    expect(mid[0]).toBeLessThan(190);
    expect(grey(203, 1000)[0]).toBeGreaterThan(220);
  });

  it('brings BT.2020 colours to BT.709', () => {
    const [r, g, b] = from709(60, 0, 0);
    const red = toneMapPixel([pq(r), pq(g), pq(b)], 1000);
    expect(red[0]).toBeGreaterThan(0.5);
    expect(red[1]).toBeLessThan(0.02);
    expect(red[2]).toBeLessThan(0.02);
    const out = toneMapPixel([0, pq(150), 0], 1000); // a green outside BT.709
    expect(out[0]).toBe(0);
    expect(out[2]).toBe(0);
    expect(out[1]).toBeGreaterThan(0.8);
    expect(out[1]).toBeLessThanOrEqual(1);
  });

  it('keeps the hue of a bright colour while bringing it into range', () => {
    const [r, g, b] = from709(900, 450, 0);
    const out = toneMapPixel([pq(r), pq(g), pq(b)], 1000);
    expect(Math.max(...out)).toBeLessThanOrEqual(1);
    expect(out[0]).toBeGreaterThan(out[1]!);
    expect(out[1]).toBeGreaterThan(out[2]! + 0.2);
  });
});

describe('toneMapPeak', () => {
  it('takes the content light level, 1000 cd/m² without one, and never less than SDR white', () => {
    expect(toneMapPeak(null)).toBe(DEFAULT_PEAK_NITS);
    expect(toneMapPeak(0)).toBe(DEFAULT_PEAK_NITS);
    expect(toneMapPeak(Number.NaN)).toBe(DEFAULT_PEAK_NITS);
    expect(toneMapPeak(650)).toBe(650);
    expect(toneMapPeak(4000)).toBe(4000);
    expect(toneMapPeak(50)).toBe(SDR_WHITE_NITS);
    expect(toneMapPeak(60000)).toBe(10000);
  });
});

describe('streamMaxCll', () => {
  const START = [0, 0, 0, 1];
  it('reads the content light level SEI of an access unit', () => {
    const sei = [0x4e, 0x01, 144, 4, 0x02, 0x8a, 0x01, 0x90, 0x80]; // maxCll 650, maxFall 400
    expect(streamMaxCll(new Uint8Array([...START, 0x46, 0x01, 0x50, ...START, ...sei]))).toBe(650);
  });

  it('is null without one', () => {
    expect(streamMaxCll(new Uint8Array([...START, 0x46, 0x01, 0x50]))).toBeNull();
    expect(streamMaxCll(new Uint8Array(0))).toBeNull();
  });
});

describe('TONE_MAP_FRAGMENT', () => {
  it('carries the constants of the reference', () => {
    expect(TONE_MAP_FRAGMENT).toContain('#version 300 es');
    for (const text of ['0.1593017578125', '78.84375', '0.8359375', '18.8515625', '18.6875', '1.6605', '203.0']) expect(TONE_MAP_FRAGMENT).toContain(text);
  });
});
