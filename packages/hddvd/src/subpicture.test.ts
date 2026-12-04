// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { encodeSubpicture, type BuiltSubpicture } from '../../../tests/helpers/hddvd-builders';
import { decodeSubpicture, SubpictureAssembler } from './subpicture';

const DATE_US = (1024 * 1_000_000) / 90_000;

function bitmap(width: number, height: number, colour: (x: number, y: number) => number): BuiltSubpicture {
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels[y * width + x] = colour(x, y);
  const palette = new Uint8Array(768);
  const alpha = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    palette.set([i, 255 - i, (i * 7) & 0xff], i * 3);
    alpha[i] = i === 0 ? 0 : 255 - (i % 5);
  }
  return { x: 600, y: 900, width, height, pixels, palette, alpha, start: 0, stop: 176 };
}

describe('decodeSubpicture', () => {
  // Five colours, two of them past the 2-bit range, with runs of 1, 2 to 9, 10 to 136 and over 136 pixels.
  const five = bitmap(300, 8, (x, y) => (x < 3 ? 1 : x < 4 ? 200 : x < 12 ? 2 : x < 60 ? 77 : x < 290 ? (y % 2 ? 3 : 0) : 77));

  it('decodes a bitmap of five colours back to its pixels, both fields interleaved', () => {
    const decoded = decodeSubpicture(encodeSubpicture(five));
    expect(decoded).not.toBeNull();
    expect([decoded!.x, decoded!.y, decoded!.width, decoded!.height]).toEqual([600, 900, 300, 8]);
    expect(Buffer.from(decoded!.pixels).equals(Buffer.from(five.pixels))).toBe(true);
  });

  it('reads the palette as Y, Cr, Cb with the stored contrast inverted to opacity', () => {
    const { palette } = decodeSubpicture(encodeSubpicture(five))!;
    expect(palette).toHaveLength(256);
    expect(palette[0]).toEqual({ y: 0, cr: 255, cb: 0, t: 0 });
    expect(palette[200]).toEqual({ y: 200, cr: 55, cb: (200 * 7) & 0xff, t: 255 });
    expect(palette[77]!.t).toBe(253);
  });

  it('reads the start and stop delays in microseconds', () => {
    const decoded = decodeSubpicture(encodeSubpicture({ ...five, start: 3, stop: 176 }))!;
    expect(decoded.startUs).toBe(Math.round(3 * DATE_US));
    expect(decoded.stopUs).toBe(Math.round(176 * DATE_US));
    expect(decoded.forced).toBe(false);
  });

  it('has no stop time when the unit has no stop command, and marks a forced one', () => {
    const decoded = decodeSubpicture(encodeSubpicture({ ...five, stop: undefined, forced: true }))!;
    expect(decoded.stopUs).toBeNull();
    expect(decoded.forced).toBe(true);
  });

  it('decodes an odd height and a one-pixel-wide bitmap', () => {
    for (const sub of [bitmap(5, 7, (x, y) => (x + y) % 6), bitmap(1, 4, (_, y) => y)]) {
      const decoded = decodeSubpicture(encodeSubpicture(sub))!;
      expect([...decoded.pixels]).toEqual([...sub.pixels]);
    }
  });

  it('returns null for a truncated unit, a DVD-style unit and garbage, and never throws', () => {
    const unit = encodeSubpicture(five);
    for (let cut = 0; cut < unit.length; cut += 37) expect(() => decodeSubpicture(unit.subarray(0, cut))).not.toThrow();
    expect(decodeSubpicture(unit.subarray(0, unit.length - 400))).toBeNull();
    expect(decodeSubpicture(new Uint8Array([0x00, 0x20, 0x00, 0x10, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
    expect(decodeSubpicture(new Uint8Array(64).fill(0xff))).toBeNull();
    expect(decodeSubpicture(new Uint8Array(0))).toBeNull();
  });

  it('returns null when the rectangle is larger than a subtitle can be', () => {
    const unit = encodeSubpicture(five);
    const at = unit.indexOf(0x85, 10 + 768);
    const huge = unit.slice();
    huge.set([0x00, 0x0f, 0xff, 0x00, 0x0f, 0xff], at + 1); // 4096 × 4096 with the same short data
    expect(decodeSubpicture(huge)).toBeNull();
  });
});

describe('SubpictureAssembler', () => {
  const unit = encodeSubpicture(bitmap(1920, 180, (x, y) => (x * 31 + y * 17) & 0xff));

  it('joins the pieces of a unit over 64 KiB and returns it with the first piece time stamp', () => {
    expect(unit.length).toBeGreaterThan(65536);
    const assembler = new SubpictureAssembler();
    let done = null;
    for (let at = 0; at < unit.length; at += 2000) {
      const out = assembler.push(unit.subarray(at, at + 2000), at === 0 ? 441835 : null);
      if (at + 2000 < unit.length) expect(out).toBeNull();
      else done = out;
    }
    expect(done?.pts).toBe(441835);
    expect(Buffer.from(done!.unit).equals(Buffer.from(unit))).toBe(true);
  });

  it('drops pieces of a unit whose start it did not see, and a unit cut short by the next one', () => {
    const assembler = new SubpictureAssembler();
    expect(assembler.push(unit.subarray(4000, 6000), null)).toBeNull();
    expect(assembler.push(unit.subarray(0, 2000), 100)).toBeNull();
    const small = encodeSubpicture(bitmap(4, 2, () => 1));
    expect(assembler.push(small, 200)).toEqual({ unit: small, pts: 200 });
  });

  it('drops a unit that is not 8bitRLC or claims an absurd size', () => {
    const assembler = new SubpictureAssembler();
    expect(assembler.push(new Uint8Array([0x12, 0x34, 0, 0, 0, 0, 0, 0]), 1)).toBeNull();
    expect(assembler.push(new Uint8Array([0, 0, 0x7f, 0xff, 0xff, 0xff, 0, 0, 0, 0]), 2)).toBeNull();
    expect(assembler.push(new Uint8Array(100), null)).toBeNull();
  });
});
