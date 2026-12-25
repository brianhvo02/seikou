// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { StereoOffsets } from './stereo-offsets';

const FRAME_US = 41_708;
const group = (frames: number, value: (sequence: number, frame: number) => number) => ({
  frames,
  sequences: [0, 1, 2].map((s) => Int8Array.from({ length: frames }, (_, f) => value(s, f))),
});

describe('StereoOffsets', () => {
  it("answers a sequence's offset at the picture a time falls in, within the group that holds it", () => {
    const o = new StereoOffsets(FRAME_US);
    o.add(1_000_000, group(24, (s, f) => (s === 2 ? f : 0)));
    o.add(1_000_000 + 24 * FRAME_US, group(24, (s) => (s === 2 ? -4 : 1)));
    expect(o.at(1_000_000, 2)).toBe(0);
    expect(o.at(1_000_000 + 5 * FRAME_US + 100, 2)).toBe(5);
    expect(o.at(1_000_000 + 23 * FRAME_US, 2)).toBe(23);
    expect(o.at(1_000_000 + 24 * FRAME_US, 2)).toBe(-4);
    expect(o.at(1_000_000 + 30 * FRAME_US, 1)).toBe(1);
  });

  it('holds a group’s last offset past its pictures until the next group, and answers 0 before any group or for no such sequence', () => {
    const o = new StereoOffsets(FRAME_US);
    o.add(2_000_000, group(10, (_s, f) => f));
    expect(o.at(1_999_000, 0)).toBe(0);
    expect(o.at(2_000_000 + 40 * FRAME_US, 0)).toBe(9);
    expect(o.at(2_000_000, 7)).toBe(0);
    expect(o.at(2_000_000, null)).toBe(0);
  });

  it('takes groups in any order (a seek back) and keeps a bounded number of them', () => {
    const o = new StereoOffsets(FRAME_US);
    o.add(5_000_000, group(24, () => 5));
    o.add(1_000_000, group(24, () => 1));
    expect(o.at(1_500_000, 0)).toBe(1);
    expect(o.at(5_500_000, 0)).toBe(5);
    for (let i = 0; i < 400; i++) o.add(10_000_000 + i * 1_000_000, group(24, () => 2));
    expect(o.size).toBeLessThanOrEqual(256);
    expect(o.at(10_000_000 + 399 * 1_000_000, 0)).toBe(2);
    // a seek back after many groups: the group just read is kept, and the farthest from it go
    o.add(10_000_000, group(24, () => 7));
    expect(o.at(10_500_000, 0)).toBe(7);
    o.clear();
    expect(o.at(5_500_000, 0)).toBe(0);
  });
});
