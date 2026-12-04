// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildSoundSectors, SACD_SECTOR } from '../../../tests/helpers/sacd-builders';
import { SacdParseError } from './error';
import { DSD_FRAME_BYTES, DSD_SECTORS_PER_3_FRAMES, DST_FRAME_MAX_BYTES, frameSpan, frameTimes, SoundReader } from './sound';

function frameOf(length: number, seed: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (seed * 31 + i * 7) & 0xff);
}

function sectorsOf(image: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < image.length; at += SACD_SECTOR) out.push(image.subarray(at, at + SACD_SECTOR));
  return out;
}

function readAll(reader: SoundReader, sectors: Uint8Array[]): { frame: number; data: Uint8Array }[] {
  return [...sectors.flatMap((s) => reader.push(s)), ...reader.flush()];
}

describe('constants', () => {
  it('are the measured stereo frame and the derived 5.1 one', () => {
    expect(DSD_SECTORS_PER_3_FRAMES).toBe(14);
    expect(DSD_FRAME_BYTES(2)).toBe(9408);
    expect(DSD_FRAME_BYTES(6)).toBe(28224);
  });
});

describe('plain DSD sectors', () => {
  const frames = [frameOf(9408, 1), frameOf(9408, 2), frameOf(9408, 3), frameOf(9408, 4)];
  const sectors = sectorsOf(buildSoundSectors(frames, { dst: false, firstFrame: 150 }));

  it('are built as measured', () => {
    expect(sectors.length).toBe(19);
    expect(sectors[0][0]).toBe(0x44);
    expect([...sectors[0].subarray(1, 5)]).toEqual([0x18, 0x18, 0x97, 0xe0]);
    expect([...sectors[0].subarray(5, 8)]).toEqual([0, 2, 0]);
  });

  it('yield whole frames in order, counting up by one', () => {
    const got = readAll(new SoundReader(false), sectors);
    expect(got.map((f) => f.frame)).toEqual([150, 151, 152, 153]);
    got.forEach((f, i) => expect(f.data).toEqual(frames[i]));
  });

  it('start a frame at sector floor(14 n / 3)', () => {
    const starts = sectors.flatMap((s, i) => frameTimes(s, false).map(() => i));
    expect(starts).toEqual([0, 4, 9, 14]);
  });

  it('give no frame span', () => {
    expect(frameSpan(sectors[0], false)).toEqual([]);
  });
});

describe('DST sectors', () => {
  const frames = [frameOf(14, 1), frameOf(3836, 2), frameOf(9287, 3), frameOf(14, 4)];
  const sectors = sectorsOf(buildSoundSectors(frames, { dst: true, firstFrame: 75 * 61 }));

  it('are built as measured', () => {
    expect(sectors[0][0] & 1).toBe(1);
    expect(sectors[0][0] >> 5).toBe(2);
  });

  it('come back whole when frames run across sectors', () => {
    const got = readAll(new SoundReader(true), sectors);
    expect(got.map((f) => f.frame)).toEqual([4575, 4576, 4577, 4578]);
    got.forEach((f, i) => expect(f.data).toEqual(frames[i]));
  });

  it('list the frame starts and spans of a sector', () => {
    expect(frameTimes(sectors[0], true)).toEqual([4575, 4576]);
    expect(frameSpan(sectors[0], true)).toEqual([1, 2]);
    expect(frameSpan(sectors[2], true)).toEqual([]);
  });

  it('with one sound packet filling a sector read as 0x25 and 0x97f9', () => {
    const one = sectorsOf(buildSoundSectors([frameOf(5000, 9)], { dst: true, firstFrame: 0 }));
    expect(one[0][0]).toBe(0x25);
    expect((one[0][1] << 8) | one[0][2]).toBe(0x97f9);
  });
});

describe('SoundReader', () => {
  const dstFrames = [frameOf(5000, 1), frameOf(5000, 2), frameOf(5000, 3), frameOf(5000, 4)];
  const dstSectors = sectorsOf(buildSoundSectors(dstFrames, { dst: true, firstFrame: 0 }));
  const frames = [frameOf(9408, 1), frameOf(9408, 2), frameOf(9408, 3)];
  const sectors = sectorsOf(buildSoundSectors(frames, { dst: false, firstFrame: 0 }));

  it('drops a frame under way on reset (plain DSD)', () => {
    const reader = new SoundReader(false);
    expect(sectors.slice(0, 6).flatMap((s) => reader.push(s)).map((f) => f.frame)).toEqual([0]);
    reader.reset();
    // sectors 6 to 8 hold the rest of frame 1; sector 9 starts frame 2 (1 * 9408 mod 2016 = 1344 into sector 4)
    const got = readAll(reader, sectors.slice(6));
    expect(got.map((f) => f.frame)).toEqual([2]);
    expect(got[0].data).toEqual(frames[2]);
  });

  it('drops a frame under way on reset (DST)', () => {
    const reader = new SoundReader(true);
    expect(dstSectors.slice(0, 1).flatMap((s) => reader.push(s))).toEqual([]);
    reader.reset();
    expect(reader.flush()).toEqual([]);
    const got = readAll(reader, dstSectors.slice(1));
    expect(got.map((f) => f.frame)).toEqual([1, 2, 3]);
    got.forEach((f, i) => expect(f.data).toEqual(dstFrames[i + 1]));
  });

  it('starts a plain DSD reader inside a frame group and keeps the frames aligned', () => {
    const four = [frameOf(9408, 1), frameOf(9408, 2), frameOf(9408, 3), frameOf(9408, 4)];
    const all = sectorsOf(buildSoundSectors(four, { dst: false, firstFrame: 150 }));
    for (const [sector, first] of [[4, 1], [9, 2], [14, 3]]) {
      const got = readAll(new SoundReader(false), all.slice(sector));
      expect(got.map((f) => f.frame)).toEqual(Array.from({ length: 4 - first }, (_, i) => 150 + first + i));
      got.forEach((f, i) => expect(f.data).toEqual(four[first + i]));
      expect(got.length).toBe(4 - first);
    }
  });

  it('refuses a channel count that is not 1 to 6', () => {
    for (const n of [0, -1, 1.5, 7, Number.NaN]) expect(() => new SoundReader(false, n)).toThrow(SacdParseError);
    expect(() => new SoundReader(false, 1)).not.toThrow();
    expect(() => new SoundReader(false, 6)).not.toThrow();
  });

  it('yields nothing from a reader started mid-frame until the next frame start', () => {
    const reader = new SoundReader(true);
    expect(dstSectors.slice(1, 2).flatMap((s) => reader.push(s))).toEqual([]);
    const got = readAll(reader, dstSectors.slice(2));
    expect(got.map((f) => f.frame)).toEqual([1, 2, 3]);
  });

  it('copies what it holds, so a reused buffer cannot change a frame', () => {
    const reader = new SoundReader(false);
    const buffer = new Uint8Array(SACD_SECTOR);
    const got: { frame: number; data: Uint8Array }[] = [];
    for (const s of sectors) {
      buffer.set(s);
      got.push(...reader.push(buffer));
    }
    got.push(...reader.flush());
    got.forEach((f, i) => expect(f.data).toEqual(frames[i]));
  });

  it('skips packets of other kinds, and a frame start stamped on one', () => {
    const s = new Uint8Array(SACD_SECTOR);
    // two packets: a sound packet starting a frame (4 bytes), then a kind 7 packet starting a "frame" (3 bytes)
    s[0] = (2 << 5) | (2 << 2) | 1;
    s.set([0x80 | (2 << 3), 4, 0x80 | (7 << 3), 3], 1);
    s.set([0, 1, 0, 0, 0xff, 0xff, 0xff, 0], 5);
    s.set([1, 2, 3, 4, 9, 9, 9], 13);
    const got = new SoundReader(true).push(s);
    expect(got.length).toBe(1);
    expect(got[0].frame).toBe(75);
    expect([...got[0].data]).toEqual([1, 2, 3, 4]);
  });

  it('throws for a malformed sector', () => {
    const reader = new SoundReader(false);
    const pastEnd = new Uint8Array(SACD_SECTOR);
    pastEnd[0] = (1 << 5) | (1 << 2);
    pastEnd.set([0x80 | (2 << 3) | 7, 0xff], 1); // 2047 bytes of sound after a header of 7
    expect(() => reader.push(pastEnd)).toThrow(SacdParseError);
    expect(() => reader.push(new Uint8Array(0))).toThrow(SacdParseError);
    expect(() => reader.push(new Uint8Array(SACD_SECTOR + 1))).toThrow(SacdParseError);
    expect(() => reader.push(Uint8Array.of(7 << 5, 0, 0))).toThrow(SacdParseError);
    expect(() => frameTimes(sectors[0].subarray(0, 100), false)).toThrow(SacdParseError);
    const dstFlag = Uint8Array.from(sectors[0]);
    expect(() => new SoundReader(true).push(dstFlag)).toThrow(SacdParseError);
    const miscount = Uint8Array.from(sectors[0]);
    miscount[0] = (miscount[0] & ~0x1c) | (2 << 2);
    expect(() => reader.push(miscount)).toThrow(SacdParseError);
    expect(() => frameTimes(pastEnd, false)).toThrow(SacdParseError);
    const none = new Uint8Array(SACD_SECTOR);
    expect(() => reader.push(none)).toThrow(SacdParseError);
  });
});

describe('a DST frame under assembly', () => {
  it('may be as large as a frame stored not coded, and no larger', () => {
    expect(DST_FRAME_MAX_BYTES(2)).toBe(2 * 4704 + 1);
    expect(DST_FRAME_MAX_BYTES(6)).toBe(6 * 4704 + 1);
    const largest = [frameOf(DST_FRAME_MAX_BYTES(2), 1), frameOf(14, 2)];
    const got = readAll(new SoundReader(true, 2), sectorsOf(buildSoundSectors(largest, { dst: true, firstFrame: 0 })));
    expect(got.map((f) => f.data.length)).toEqual([DST_FRAME_MAX_BYTES(2), 14]);
    const over = [frameOf(DST_FRAME_MAX_BYTES(2) + 1, 1), frameOf(14, 2)];
    expect(() => readAll(new SoundReader(true, 2), sectorsOf(buildSoundSectors(over, { dst: true, firstFrame: 0 })))).toThrow(SacdParseError);
  });

  it('that never ends throws once it passes that size, holding no more than the sector that passed it', () => {
    // one frame start, then sectors that only continue it
    const sectors = sectorsOf(buildSoundSectors([frameOf(40_000, 3)], { dst: true, firstFrame: 0 }));
    const reader = new SoundReader(true, 2);
    let threwAt = -1;
    for (let i = 0; i < sectors.length; i++) {
      try {
        reader.push(sectors[i]);
      } catch (err) {
        expect(err).toBeInstanceOf(SacdParseError);
        threwAt = i;
        break;
      }
    }
    // 2041 bytes in the first sector and 2045 in each after: the fifth sector passes 9409
    expect(threwAt).toBe(4);
    // what it held is dropped, so nothing comes back at the end
    expect(reader.flush()).toEqual([]);
  });
});
