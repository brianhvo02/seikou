// SPDX-License-Identifier: LGPL-3.0-or-later
// Presentation times for H.264 access units that carry none: a program stream stamps only the first unit starting
// in a packet, and an HD DVD often only the first of each group of pictures. Original code.
import { analyzeAvc, avcOrderInfo, avcPicStruct, avcPictureOrder, avcTiming, type AvcOrderInfo, type AvcTiming } from './h264';
import type { H264AccessUnit } from './h264-access-units';

/**
 * An access unit with a presentation time (90 kHz ticks).
 * @internal
 */
export interface TimedH264AccessUnit {
  readonly data: Uint8Array;
  readonly pts: number;
  /** The decode time: the stream's, or one counted on from the last stamped unit's. */
  readonly dts: number;
  readonly key: boolean;
}

/** One picture order count at 29.97 frames a second with a count of two a frame: a field, in 90 kHz ticks. */
const DEFAULT_TICKS_PER_COUNT = 1501.5;
/** Outside these a length of a count is not believed (60 frames a second gives 750, 23.976 gives 1877). */
const MIN_TICKS_PER_COUNT = 700;
const MAX_TICKS_PER_COUNT = 4000;
/** A group is given its times at this many units even when no stamped unit has ended it. */
const MAX_GROUP = 600;
/** Fields a picture is shown for, by pic_struct (H.264 Table D-1). */
const FIELDS = [2, 1, 1, 2, 2, 3, 3, 4, 6];

interface Held {
  readonly unit: H264AccessUnit;
  /** The picture order count, continued over IDR pictures; null when the stream gives none. */
  readonly count: number | null;
  /** How long the picture is shown, from its pic_struct; null when unknown. */
  readonly ticks: number | null;
}

/**
 * Gives every access unit a presentation time. Units are held in groups, each from a unit with a time stamp to the
 * next one, and a group is returned, in decode order, when the next begins (or at `flush`). Within a group the
 * stamped unit keeps its time and the others are laid out around it in picture order count order, each picture
 * lasting what its picture timing SEI's pic_struct says (so film carried with pulldown flags, frames of two and
 * three fields, comes out exact) or, without pic_struct, the difference of the counts times the length of one
 * count: the SPS's timing information, else what two stamped units of one sequence measure, else a field of 29.97.
 * A stream whose counts are not in its slice headers (types 1 and 2, which have no reordering in practice) is laid
 * out in decode order. Decode times are counted on from the stamped unit's the same way, in decode order. Units
 * before the first stamped one are dropped.
 * @internal
 */
export class H264Timer {
  private info: AvcOrderInfo | null = null;
  private timing: AvcTiming | null = null;
  private ticksPerCount = DEFAULT_TICKS_PER_COUNT;
  /** The previous reference picture's order count, for the most significant bits (H.264 §8.2.1.1). */
  private prevMsb = 0;
  private prevLsb = 0;
  /** Added to the counts since the last IDR picture, so they carry on from the ones before it. */
  private offset = 0;
  private highest = -Infinity;
  private group: Held[] = [];
  /** The last stamped unit, to measure the length of a count from. */
  private stamped: { readonly pts: number; readonly count: number } | null = null;

  /** Takes the next unit in decode order; returns the group it ends, if any, with its times. */
  push(unit: H264AccessUnit): TimedH264AccessUnit[] {
    const sps = analyzeAvc(unit.data).sps;
    if (sps) {
      this.info = avcOrderInfo(sps) ?? this.info;
      this.timing = avcTiming(sps);
      const tick = (this.timing.tickSeconds ?? 0) * 90_000;
      if (tick >= MIN_TICKS_PER_COUNT && tick <= MAX_TICKS_PER_COUNT) this.ticksPerCount = tick;
    }
    const order = this.info ? avcPictureOrder(unit.data, this.info) : null;
    if (order?.idr) {
      this.prevMsb = 0;
      this.prevLsb = 0;
      this.offset = Number.isFinite(this.highest) ? this.highest + 2 : 0;
      this.stamped = null;
    }
    const count = order && order.lsb !== null ? this.offset + this.countOf(order.lsb, order.reference) : null;
    if (count !== null) this.highest = Math.max(this.highest, count);
    const struct = this.timing ? avcPicStruct(unit.data, this.timing) : null;
    const tick = this.timing?.tickSeconds ?? null;
    const ticks = struct !== null && tick !== null && FIELDS[struct] !== undefined ? FIELDS[struct] * tick * 90_000 : null;

    let out: TimedH264AccessUnit[] = [];
    if (unit.pts !== null) {
      if (count !== null) {
        if (this.stamped && count !== this.stamped.count && this.timing?.tickSeconds == null) {
          const measured = (unit.pts - this.stamped.pts) / (count - this.stamped.count);
          if (measured >= MIN_TICKS_PER_COUNT && measured <= MAX_TICKS_PER_COUNT) this.ticksPerCount = measured;
        }
        this.stamped = { pts: unit.pts, count };
      }
      out = this.flush();
    } else if (this.group.length === 0) {
      return []; // nothing stamped yet to place it from
    } else if (this.group.length >= MAX_GROUP) {
      // no stamped unit ended the group: it is placed as it is, and this unit starts one from the time it gets
      const placed = this.place([...this.group, { unit, count, ticks }]);
      this.group = [];
      const last = placed.pop()!;
      this.group.push({ unit: { ...unit, pts: last.pts }, count, ticks });
      return placed;
    }
    this.group.push({ unit, count, ticks });
    return out;
  }

  /** The group in progress with its times (the end of the stream, or before a jump). */
  flush(): TimedH264AccessUnit[] {
    const out = this.place(this.group);
    this.group = [];
    return out;
  }

  /** Forgets everything (a seek): units are dropped again until one has a time stamp. */
  reset(): void {
    this.info = null;
    this.timing = null;
    this.ticksPerCount = DEFAULT_TICKS_PER_COUNT;
    this.prevMsb = 0;
    this.prevLsb = 0;
    this.offset = 0;
    this.highest = -Infinity;
    this.group = [];
    this.stamped = null;
  }

  /** The times of a group whose first unit is stamped, in decode order. */
  private place(group: readonly Held[]): TimedH264AccessUnit[] {
    if (group.length === 0) return [];
    const anchor = group[0]!;
    // presentation order: by count, or decode order when the stream gives none
    const order = group.every((held) => held.count !== null) ? [...group].sort((a, b) => a.count! - b.count!) : [...group];
    const at = order.indexOf(anchor);
    /** From `order[i]`'s start to `order[i + 1]`'s. */
    const span = (i: number): number => {
      const held = order[i]!;
      if (held.ticks !== null) return held.ticks;
      const next = order[i + 1]!;
      return held.count !== null && next.count !== null ? (next.count - held.count) * this.ticksPerCount : 2 * this.ticksPerCount;
    };
    const times = new Map<Held, number>([[anchor, anchor.unit.pts!]]);
    for (let i = at + 1, t = anchor.unit.pts!; i < order.length; i++) times.set(order[i]!, (t += span(i - 1)));
    for (let i = at - 1, t = anchor.unit.pts!; i >= 0; i--) times.set(order[i]!, (t -= span(i)));
    // decode times run on from the stamped unit's, each picture's length at a time, in decode order
    let dts = anchor.unit.dts ?? anchor.unit.pts!;
    return group.map((held, i) => {
      if (i > 0) dts += group[i - 1]!.ticks ?? 2 * this.ticksPerCount;
      return { data: held.unit.data, pts: Math.round(times.get(held)!), dts: Math.round(dts), key: held.unit.key };
    });
  }

  /** The whole picture order count of a picture with the given low bits. */
  private countOf(lsb: number, reference: boolean): number {
    const max = 2 ** this.info!.pocLsbBits;
    let msb = this.prevMsb;
    if (lsb < this.prevLsb && this.prevLsb - lsb >= max / 2) msb += max;
    else if (lsb > this.prevLsb && lsb - this.prevLsb > max / 2) msb -= max;
    if (reference) {
      this.prevMsb = msb;
      this.prevLsb = lsb;
    }
    return msb + lsb;
  }
}
