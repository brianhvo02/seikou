import { describe, expect, it } from 'vitest';
import { muxM2ts } from '../../../../tests/helpers/ts-muxer';
import { clearSegments, subtitleSegments } from '../../../../tests/helpers/pg-builders';
import { SubPathPgIndex } from './subpath-pg';

const PID = 0x1200;
const at = (seconds: number): number => 900_000 + Math.round(seconds * 90_000);
const us = (seconds: number): number => (at(seconds) * 100) / 9;

/** A PG clip: a subtitle at 1 s cleared at 3 s, a second epoch at 5 s cleared at 6 s, and a stray PID. */
function clip(): Uint8Array {
  const units = [
    ...subtitleSegments({}).map((payload) => ({ pid: PID, streamId: 0xbd, pts: at(1), payload })),
    { pid: 0x1011, streamId: 0xe0, pts: at(1), payload: new Uint8Array(300) },
    ...clearSegments(1).map((payload) => ({ pid: PID, streamId: 0xbd, pts: at(3), payload })),
    ...subtitleSegments({ x: 300, compositionNumber: 2 }).map((payload) => ({ pid: PID, streamId: 0xbd, pts: at(5), payload })),
    ...clearSegments(3).map((payload) => ({ pid: PID, streamId: 0xbd, pts: at(6), payload })),
  ];
  return muxM2ts(units).bytes;
}

describe('SubPathPgIndex', () => {
  it('keeps the PID\'s PES units by display set, from chunks that cut source packets', () => {
    const bytes = clip();
    const index = new SubPathPgIndex(PID);
    for (let o = 0; o < bytes.length; o += 1000) index.add(bytes.subarray(o, o + 1000));
    expect(index.complete).toBe(false);
    index.finish();
    expect(index.complete).toBe(true);
    const all = index.unitsFrom(0, Infinity);
    expect(all.length).toBe(subtitleSegments({}).length * 2 + clearSegments(1).length * 2);
    expect(index.bytes).toBe(all.reduce((n, u) => n + u.data.length, 0));
    expect(all[0]!.ptsUs).toBeCloseTo(us(1));
    // the display sets whose composition PTS lies in the range, whole
    expect(index.unitsFrom(us(2), us(5)).map((u) => Math.round(u.ptsUs))).toEqual([
      ...clearSegments(1).map(() => Math.round(us(3))), ...subtitleSegments({}).map(() => Math.round(us(5))),
    ]);
    expect(index.readUntilUs).toBeCloseTo(us(6));
  });

  it('finds the epoch start at or before a time', () => {
    const index = new SubPathPgIndex(PID);
    index.add(clip());
    index.finish();
    expect(index.epochStartAt(us(0.5))).toBeNull();
    expect(index.epochStartAt(us(2))).toBeCloseTo(us(1));
    expect(index.epochStartAt(us(4.9))).toBeCloseTo(us(1));
    expect(index.epochStartAt(us(7))).toBeCloseTo(us(5));
  });

  it('a display set counts as read only once its END segment is in', () => {
    const bytes = clip();
    const index = new SubPathPgIndex(PID);
    expect(index.readUntilUs).toBe(-Infinity);
    // the first display set's PES without the END's
    index.add(bytes.subarray(0, 192 * 4));
    expect(index.unitsFrom(0, Infinity)).toEqual([]);
  });
});
