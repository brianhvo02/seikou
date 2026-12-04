// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { clearSegments, subtitleSegments } from '../../../../tests/helpers/pg-builders';
import { PgBacklog } from './pg-backlog';

const add = (backlog: PgBacklog, pid: number, segs: Uint8Array[], ptsUs: number): void => segs.forEach((data) => backlog.add(pid, { data, ptsUs }));
const times = (backlog: PgBacklog, pid: number): number[] => [...new Set(backlog.units(pid).map((u) => u.ptsUs))];

describe('PgBacklog', () => {
  it('keeps each stream\'s segments in order, and none ahead of its first PCS', () => {
    const backlog = new PgBacklog();
    const first = subtitleSegments({});
    backlog.add(0x1200, { data: first.at(-1)!, ptsUs: 500_000 }); // the END of a set cut at the read's start
    add(backlog, 0x1200, first, 1_000_000);
    add(backlog, 0x1201, subtitleSegments({ x: 300 }), 2_000_000);
    expect(backlog.units(0x1200).map((u) => u.data)).toEqual(first);
    expect(times(backlog, 0x1201)).toEqual([2_000_000]);
    expect(backlog.has(0x1200)).toBe(true);
    expect(backlog.has(0x1202)).toBe(false);
    expect(backlog.units(0x1202)).toEqual([]);
    expect(backlog.bytes).toBe([...backlog.units(0x1200), ...backlog.units(0x1201)].reduce((n, u) => n + u.data.length, 0));
  });

  it('drops what lies before the last set a decoder can start at that is due at the playhead', () => {
    const backlog = new PgBacklog();
    add(backlog, 0x1200, subtitleSegments({}), 1_000_000); // an epoch start
    add(backlog, 0x1200, clearSegments(1), 2_000_000); // a normal case set: it needs the epoch before it
    add(backlog, 0x1200, subtitleSegments({ x: 300 }), 5_000_000);
    add(backlog, 0x1200, subtitleSegments({ x: 400 }), 9_000_000);
    backlog.prune(4_999_999);
    expect(times(backlog, 0x1200)).toEqual([1_000_000, 2_000_000, 5_000_000, 9_000_000]);
    backlog.prune(5_000_000);
    expect(times(backlog, 0x1200)).toEqual([5_000_000, 9_000_000]);
    expect(backlog.bytes).toBe(backlog.units(0x1200).reduce((n, u) => n + u.data.length, 0));
  });

  it('past its limit drops the earliest sets, never a stream\'s last', () => {
    const one = subtitleSegments({}).reduce((n, s) => n + s.length, 0);
    const backlog = new PgBacklog(one * 2);
    add(backlog, 0x1200, subtitleSegments({}), 1_000_000);
    add(backlog, 0x1201, subtitleSegments({}), 2_000_000);
    add(backlog, 0x1200, subtitleSegments({}), 3_000_000);
    expect(times(backlog, 0x1200)).toEqual([3_000_000]);
    expect(times(backlog, 0x1201)).toEqual([2_000_000]);
    add(backlog, 0x1202, subtitleSegments({}), 4_000_000); // over the limit with one set a stream: all stay
    expect(times(backlog, 0x1201)).toEqual([2_000_000]);
    backlog.clear();
    expect(backlog.bytes).toBe(0);
    expect(backlog.has(0x1200)).toBe(false);
  });
});
