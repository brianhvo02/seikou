// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { H264Timer } from './h264-timer';

/** Writes bits, most significant first. */
class Bits {
  private readonly bytes: number[] = [];
  private used = 0;
  u(value: number, bits: number): this {
    for (let i = bits - 1; i >= 0; i--) {
      if (this.used % 8 === 0) this.bytes.push(0);
      this.bytes[this.bytes.length - 1]! |= ((value >> i) & 1) << (7 - (this.used % 8));
      this.used++;
    }
    return this;
  }
  ue(value: number): this {
    const bits = Math.floor(Math.log2(value + 1));
    return this.u(0, bits).u(value + 1, bits + 1);
  }
  done(): number[] {
    return [...this.bytes, 0x80];
  }
}

/** A baseline SPS: 4-bit frame numbers, the given picture order count type, 4-bit order counts (they wrap at 16). */
function sps(pocType = 0, timing = false): number[] {
  const b = new Bits().u(66, 8).u(0, 16).ue(0).ue(0).ue(pocType);
  if (pocType === 0) b.ue(0);
  b.ue(1).u(0, 1).ue(10).ue(10).u(1, 1).u(1, 1).u(0, 1);
  // a VUI with nothing but timing information (a field of 59.94 a tick) and pic_struct in picture timing SEI
  if (timing) b.u(1, 1).u(0, 4).u(1, 1).u(0, 16).u(1001, 16).u(0, 16).u(60000, 16).u(1, 1).u(0, 2).u(1, 1).u(0, 1);
  else b.u(0, 1);
  return [0x67, ...b.done()];
}

/** An access unit: delimiter, an SPS when `withSps`, and one slice of the given order count. */
function au(poc: number, opts: { idr?: boolean; ref?: boolean; sps?: number[]; picStruct?: number } = {}): Uint8Array {
  const slice = new Bits().ue(0).ue(opts.idr ? 7 : 5).ue(0).u(0, 4);
  if (opts.idr) slice.ue(0);
  slice.u(poc & 15, 4);
  const header = ((opts.idr || opts.ref ? 3 : 0) << 5) | (opts.idr ? 5 : 1);
  const sei = opts.picStruct === undefined ? [] : [[0x06, 0x01, 0x01, opts.picStruct << 4, 0x80]];
  const nals = [[0x09, 0xf0], ...(opts.sps ? [opts.sps] : []), ...sei, [header, ...slice.done()]];
  return new Uint8Array(nals.flatMap((nal) => [0, 0, 0, 1, ...nal]));
}

const unit = (data: Uint8Array, pts: number | null, key = false): { data: Uint8Array; pts: number | null; dts: number | null; key: boolean } => ({ data, pts, dts: pts, key });

/** The presentation times of the units, in the order pushed, once the last group is flushed. */
function times(units: Array<ReturnType<typeof unit>>, timer = new H264Timer()): number[] {
  const out = units.flatMap((u) => timer.push(u));
  out.push(...timer.flush());
  expect(out.map((u) => u.data)).toEqual(units.slice(units.length - out.length).map((u) => u.data));
  return out.map((u) => u.pts);
}

describe('H264Timer', () => {
  it('passes on the time stamps units have, each group when the next stamped unit arrives', () => {
    const timer = new H264Timer();
    expect(timer.push(unit(au(0, { idr: true, sps: sps() }), 9000, true))).toEqual([]);
    expect(timer.push(unit(au(2, { ref: true }), 12003)).map((u) => [u.pts, u.key])).toEqual([[9000, true]]);
    expect(timer.flush().map((u) => u.pts)).toEqual([12003]);
    expect(timer.flush()).toEqual([]);
  });

  it('places units with no time stamp by their picture order counts, a field of 29.97 a count until the stream says otherwise', () => {
    // decode order I P B B: the P is three frames on, the B pictures lie between
    expect(times([unit(au(0, { idr: true, sps: sps() }), 9000, true), unit(au(6, { ref: true }), null), unit(au(2), null), unit(au(4), null)])).toEqual([9000, 18009, 12003, 15006]);
  });

  it('measures how long a count lasts between two stamped units of one sequence', () => {
    const at24 = [unit(au(0, { idr: true, sps: sps() }), 9000, true), unit(au(6, { ref: true }), 9000 + 3 * 3750), unit(au(2), null), unit(au(4), null)];
    expect(times(at24)).toEqual([9000, 20250, 12750, 16500]);
  });

  it('follows the order count past its wrap', () => {
    const counts = [6, 2, 4, 12, 8, 10, 18, 14, 16];
    const units = [unit(au(0, { idr: true, sps: sps() }), 0, true), ...counts.map((poc) => unit(au(poc, { ref: poc % 6 === 0 }), null))];
    expect(times(units)).toEqual([0, ...counts.map((poc) => (poc * 3003) / 2)]);
  });

  it('gives each picture the fields its pic_struct says, before and after the stamped one (film with pulldown)', () => {
    // the pattern of a real disc: a key picture, two pictures shown before it, then P B B, frames of 2 and 3 fields
    const group = [
      unit(au(0, { idr: true, sps: sps(0, true), picStruct: 4 }), 30000, true),
      unit(au(-4, { picStruct: 3 }), null),
      unit(au(-2, { picStruct: 5 }), null),
      unit(au(6, { ref: true, picStruct: 5 }), null),
      unit(au(2, { picStruct: 6 }), null),
      unit(au(4, { picStruct: 3 }), null),
    ];
    expect(times(group)).toEqual([0, -5, -3, 7, 2, 5].map((fields) => Math.round(30000 + fields * 1501.5)));
  });

  it('puts an unstamped IDR picture and what follows it after the pictures before it', () => {
    const units = [unit(au(0, { idr: true, sps: sps() }), 0, true), unit(au(4, { ref: true }), null), unit(au(2), null), unit(au(0, { idr: true }), null, true), unit(au(2, { ref: true }), null)];
    expect(times(units)).toEqual([0, 6006, 3003, 9009, 12012]);
  });

  it('counts a frame per unit in decode order when the stream has no order count to read', () => {
    expect(times([unit(au(0, { idr: true, sps: sps(2) }), 9000, true), unit(au(0, { ref: true }), null), unit(au(0, { ref: true }), null)])).toEqual([9000, 12003, 15006]);
  });

  it('drops units until one has a time stamp, and again after a reset', () => {
    const timer = new H264Timer();
    expect(times([unit(au(0, { idr: true, sps: sps() }), null, true), unit(au(2, { ref: true }), 500), unit(au(4, { ref: true }), null)], timer)).toEqual([500, 3503]);
    timer.reset();
    expect(times([unit(au(6, { ref: true }), null)], timer)).toEqual([]);
  });
  it("gives every unit a decode time: the stamped one's, then each picture's length on, in decode order", () => {
    const timer = new H264Timer();
    const group = [
      { data: au(0, { idr: true, sps: sps(0, true), picStruct: 4 }), pts: 30000, dts: 18000, key: true },
      unit(au(-4, { picStruct: 3 }), null),
      unit(au(-2, { picStruct: 5 }), null),
      unit(au(6, { ref: true, picStruct: 5 }), null),
      { data: au(8, { ref: true }), pts: 50000, dts: null, key: false },
    ];
    const out = [...group.flatMap((u) => timer.push(u)), ...timer.flush()];
    // 2, 2 and 3 fields after the first; a stamped unit with no decode time stamp decodes at its presentation time
    expect(out.map((u) => u.dts)).toEqual([18000, 21003, 24006, 28511, 50000]);
  });
});
