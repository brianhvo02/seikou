// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { offsetMetadata } from './offset-metadata';

/** A dependent view's access unit whose SEI carries offset metadata, as measured on a disc: `sequences` × `frames` bytes, sequence by sequence. */
function unit(sequences: number, frames: number, value: (sequence: number, frame: number) => number, opts: { escape?: boolean; cut?: number } = {}): Uint8Array {
  const data: number[] = [];
  for (let s = 0; s < sequences; s++) for (let f = 0; f < frames; f++) data.push(value(s, f));
  const uuid = [0x17, 0xee, 0x8c, 0x60, 0xf8, 0x4d, 0x11, 0xd9, 0x8c, 0xd6, 0x08, 0x00, 0x20, 0x0c, 0x9a, 0x66];
  // user_data_unregistered: the UUID, "OFMD", ten header bytes (the sixth-from-last bits hold the counts), the offsets
  const user = [...uuid, 0x4f, 0x46, 0x4d, 0x44, 0x81, 0x00, 0x80, 0x1f, 0xff, 0xf0, 0x80 | sequences, frames, 0x80, 0x00, ...data];
  const size = (n: number): number[] => [...Array<number>(Math.floor(n / 255)).fill(255), n % 255];
  // the MVC scalable nesting message (type 37) holds the user data message (type 5) after one byte of its own
  const nested = [0x40, 5, ...size(user.length), ...user];
  const sei = [6, 37, ...size(nested.length), ...nested, 0x80];
  const body: number[] = [];
  for (const b of sei) {
    // emulation prevention, as a stream has it
    if (opts.escape !== false && body.length >= 2 && body.at(-1) === 0 && body.at(-2) === 0 && b <= 3) body.push(3);
    body.push(b);
  }
  const all = [0, 0, 0, 1, 0x18, 0x10, 0, 0, 0, 1, ...body, 0, 0, 0, 1, 0x74, 1, 2, 3];
  return Uint8Array.from(opts.cut ? all.slice(0, all.length - opts.cut) : all);
}

describe('offsetMetadata', () => {
  it('reads each sequence’s offset for every picture of the group, in front of the screen positive', () => {
    // sequences 0 and 1 at the screen (direction bit set, 0), 2 to 4 five pixels in front, sequence 5 three behind
    const m = offsetMetadata(unit(6, 15, (s) => (s < 2 ? 0x80 : s < 5 ? 5 : 0x83)));
    expect(m).not.toBeNull();
    expect(m!.frames).toBe(15);
    expect(m!.sequences).toHaveLength(6);
    expect([...m!.sequences[0]!]).toEqual(Array(15).fill(0));
    expect([...m!.sequences[2]!]).toEqual(Array(15).fill(5));
    expect([...m!.sequences[5]!]).toEqual(Array(15).fill(-3));
  });

  it('reads offsets that change from picture to picture', () => {
    const m = offsetMetadata(unit(2, 24, (s, f) => (s === 0 ? f : 0x80 | f)));
    expect([...m!.sequences[0]!]).toEqual(Array.from({ length: 24 }, (_, f) => f));
    expect([...m!.sequences[1]!]).toEqual(Array.from({ length: 24 }, (_, f) => -f || 0));
  });

  it('reads through emulation prevention bytes', () => {
    const m = offsetMetadata(unit(3, 16, () => 0)); // runs of zero bytes, escaped in the stream
    expect(m!.sequences.map((s) => [...s])).toEqual(Array(3).fill(Array(16).fill(0)));
  });

  it('answers null for a unit with none, and for one cut short', () => {
    expect(offsetMetadata(Uint8Array.from([0, 0, 0, 1, 0x18, 0x10, 0, 0, 0, 1, 0x74, 1, 2, 3]))).toBeNull();
    expect(offsetMetadata(unit(6, 15, () => 5, { cut: 40 }))).toBeNull();
    expect(offsetMetadata(new Uint8Array(0))).toBeNull();
  });
});
