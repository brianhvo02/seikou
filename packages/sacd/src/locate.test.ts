// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildSoundSectors, SACD_SECTOR } from '../../../tests/helpers/sacd-builders';
import type { SacdArea } from './area';
import { dsdSectorFor, estimateDstSector, refineDstSector } from './locate';
import { frameTimes } from './sound';

function area(patch: Partial<SacdArea>): SacdArea {
  return {
    kind: 'stereo',
    frameFormat: 2,
    channels: 2,
    sampleRateCode: 4,
    frames: 1000,
    soundStart: 552,
    soundEnd: 9000,
    tracks: [],
    accessList: null,
    ...patch,
  };
}

describe('dsdSectorFor', () => {
  it('puts frames 0, 1, 2, 3 of a stereo area at 14 sectors to 3 frames', () => {
    const a = area({});
    expect([0, 1, 2, 3].map((f) => dsdSectorFor(a, f))).toEqual([552, 556, 561, 566]);
  });

  it('counts a frame of a six channel area as 28224 bytes', () => {
    const a = area({ channels: 6 });
    expect(dsdSectorFor(a, 1)).toBe(552 + 14);
    expect(dsdSectorFor(a, 3)).toBe(552 + 42);
  });
});

/** A DST area of uneven frames: sizes from 14 to 3518 bytes, placed in an image of sound sectors from `soundStart`. */
function dstArea(frames: number, listed: boolean): { area: SacdArea; sectors: Uint8Array[]; truth: number[] } {
  const sizes = Array.from({ length: frames }, (_, i) => 14 + ((i * 7919 + (i % 13) * 263) % 3505));
  const data = sizes.map((n, i) => Uint8Array.from({ length: n }, (_, k) => (i + k) & 0xff));
  const image = buildSoundSectors(data, { dst: true, firstFrame: 0 });
  const sectors: Uint8Array[] = [];
  for (let at = 0; at < image.length; at += SACD_SECTOR) sectors.push(image.subarray(at, at + SACD_SECTOR));
  const truth: number[] = new Array<number>(frames).fill(-1);
  sectors.forEach((s, i) => frameTimes(s, true).forEach((t) => (truth[t] = 100 + i)));
  const list = new Uint32Array(Math.ceil(frames / 60));
  for (let i = 0; i < list.length; i++) list[i] = truth[i * 60];
  return {
    area: area({ frameFormat: 0, frames, soundStart: 100, soundEnd: 100 + sectors.length - 1, accessList: listed ? list : null }),
    sectors,
    truth,
  };
}

describe('estimateDstSector', () => {
  it('is proportional to the frame and stays inside the sound range', () => {
    const a = area({ frameFormat: 0, frames: 1000, soundStart: 100, soundEnd: 1100 });
    expect(estimateDstSector(a, 0)).toBe(100);
    expect(estimateDstSector(a, 500)).toBe(600);
    expect(estimateDstSector(a, 999)).toBeLessThanOrEqual(1100);
    expect(estimateDstSector(a, 5000)).toBe(1100);
  });
});

describe('refineDstSector without an access list', () => {
  const { area: a, sectors, truth } = dstArea(600, false);
  const probe = (): { reads: number[]; timesAt: (s: number) => Promise<number[]> } => {
    const reads: number[] = [];
    return {
      reads,
      timesAt: async (s) => {
        reads.push(s);
        return frameTimes(sectors[s - a.soundStart], true);
      },
    };
  };

  for (const [name, frame] of [
    ['the first frame', 0],
    ['half way', 300],
    ['the last frame', 599],
    ['a frame a track starts at', 150],
  ] as const) {
    it(`finds ${name} in at most 6 reads, inside the sound range`, async () => {
      const { reads, timesAt } = probe();
      const sector = await refineDstSector(a, frame, timesAt);
      expect(sector).toBe(truth[frame]);
      expect(reads.length).toBeLessThanOrEqual(6);
      expect(sector).toBeGreaterThanOrEqual(a.soundStart);
      expect(sector).toBeLessThanOrEqual(a.soundEnd);
      expect(reads.every((s) => s >= a.soundStart && s <= a.soundEnd)).toBe(true);
    });
  }

  it('never leaves the range when every read answers nothing', async () => {
    const reads: number[] = [];
    const sector = await refineDstSector(a, 300, async (s) => {
      reads.push(s);
      return [];
    });
    expect(reads.length).toBeLessThanOrEqual(6);
    expect(sector).toBeGreaterThanOrEqual(a.soundStart);
    expect(sector).toBeLessThanOrEqual(a.soundEnd);
  });
});

describe('refineDstSector with an access list', () => {
  const { area: a, truth } = dstArea(600, true);
  const never = async (): Promise<number[]> => {
    throw new Error('read');
  };

  it('returns the listed sector of the block of 60 frames the frame is in, with no reads', async () => {
    expect(await refineDstSector(a, 0, never)).toBe(truth[0]);
    expect(await refineDstSector(a, 150, never)).toBe(truth[120]);
    expect(await refineDstSector(a, 120, never)).toBe(truth[120]);
    expect(await refineDstSector(a, 599, never)).toBe(truth[540]);
  });

  it('is at or before the frame\'s own sector and inside the range', async () => {
    for (const f of [1, 59, 60, 299, 599]) {
      const s = await refineDstSector(a, f, never);
      expect(s).toBeLessThanOrEqual(truth[f]);
      expect(s).toBeGreaterThanOrEqual(a.soundStart);
      expect(s).toBeLessThanOrEqual(a.soundEnd);
    }
  });

  it('uses the last entry for a frame past the list', async () => {
    expect(await refineDstSector(a, 9999, never)).toBe(truth[540]);
  });
});
