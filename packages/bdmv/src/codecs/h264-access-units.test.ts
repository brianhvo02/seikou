// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { avcAu } from '../../../../tests/helpers/h264-units';
import { H264AccessUnitSplitter } from './h264-access-units';

const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

describe('H264AccessUnitSplitter', () => {
  const idr = avcAu({ idr: true, fill: 300 });
  const p1 = avcAu({ fill: 120 });
  const p2 = avcAu({ fill: 80 });
  const stream = join([idr, p1, p2]);

  it('splits a stream cut at arbitrary places into its access units, with each one\'s time stamps and key flag', () => {
    for (const cut of [1, 3, 5, 64, 157, 1000]) {
      const splitter = new H264AccessUnitSplitter();
      const out = [];
      // The time stamps of a packet belong to the access unit that starts in it.
      const starts = [0, idr.length, idr.length + p1.length];
      const stamps = [[9000, 6000], [12003, 9003], [15006, null]] as const;
      for (let at = 0; at < stream.length; at += cut) {
        const k = starts.findIndex((s) => s >= at && s < at + cut);
        out.push(...splitter.push(stream.subarray(at, at + cut), k >= 0 ? stamps[k]![0] : null, k >= 0 ? stamps[k]![1] : null));
      }
      out.push(...splitter.flush());
      // Only the first unit starting in a packet gets that packet's time stamps.
      const stamped = (k: number): readonly [number | null, number | null] =>
        starts.findIndex((s) => Math.floor(s / cut) === Math.floor(starts[k]! / cut)) === k ? stamps[k]! : [null, null];
      expect(out.map((u) => [u.data.length, u.pts, u.dts, u.key])).toEqual([
        [idr.length, ...stamped(0), true],
        [p1.length, ...stamped(1), false],
        [p2.length, ...stamped(2), false],
      ]);
      expect(Buffer.from(join(out.map((u) => u.data))).equals(Buffer.from(stream))).toBe(true);
    }
  });

  it('gives a time stamp only to the first access unit that starts in a packet', () => {
    const splitter = new H264AccessUnitSplitter();
    const out = [...splitter.push(stream, 9000, null), ...splitter.flush()];
    expect(out.map((u) => u.pts)).toEqual([9000, null, null]);
  });

  it('drops everything before the first access unit with a parameter set', () => {
    const splitter = new H264AccessUnitSplitter();
    const out = [...splitter.push(join([new Uint8Array([1, 2, 3, 4]), p1, p2, idr, p1]), 1, null), ...splitter.flush()];
    expect(out.map((u) => [u.data.length, u.key])).toEqual([[idr.length, true], [p1.length, false]]);
  });

  it('emits nothing until a unit is known to be complete, then the last one on flush, and starts over after reset', () => {
    const splitter = new H264AccessUnitSplitter();
    expect(splitter.push(idr, 1, null)).toEqual([]);
    expect(splitter.push(p1.subarray(0, 3), 2, null)).toEqual([]);
    splitter.reset();
    expect(splitter.flush()).toEqual([]);
    expect([...splitter.push(stream, 5, null), ...splitter.flush()]).toHaveLength(3);
  });

  it('holds no more than the bytes of the unit in progress', () => {
    const splitter = new H264AccessUnitSplitter();
    for (let i = 0; i < 200; i++) splitter.push(i === 0 ? idr : p1, i, null);
    expect(splitter.bufferedBytes).toBeLessThanOrEqual(p1.length);
  });
});
