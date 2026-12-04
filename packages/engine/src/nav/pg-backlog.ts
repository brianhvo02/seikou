/*
 * Original code for Seikou: the PG units of every stream in the playing clip, kept so a subtitle switch needs no re-read.
 *
 * Copyright (C) 2026  Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { PgUnit } from './subtitles';

const PCS = 0x16;
/** Offset of composition_state in a PCS segment: type (1), length (2), video descriptor (5), composition_number (2). */
const COMPOSITION_STATE_OFFSET = 10;
/** Kept across all streams by default: PG is a few tens of kilobits a second per stream. */
const DEFAULT_MAX_BYTES = 48 * 1024 * 1024;

interface KeptSet {
  /** The PCS PTS, playlist time in microseconds. */
  readonly ptsUs: number;
  /** A decoder with nothing held can start here: an epoch start, an acquisition point or an epoch continue. */
  readonly restart: boolean;
  readonly units: PgUnit[];
  bytes: number;
}

/**
 * The PG segments of each stream of the clip being read, as they are on the disc, from the last display set a decoder
 * can start at (an epoch start or an acquisition point) that is due at the playhead, up to where reading is. A player
 * feeds its subtitle decoder by PID beside the others; Seikou decodes one stream, and on a switch decodes the new
 * stream's units from here, so picture and sound go on. Segments ahead of a stream's first PCS are not kept.
 * @internal
 */
export class PgBacklog {
  private readonly streams = new Map<number, KeptSet[]>();
  private bytesValue = 0;

  constructor(private readonly maxBytes = DEFAULT_MAX_BYTES) {}

  /** Keeps one segment of stream `pid`, in stream order. */
  add(pid: number, unit: PgUnit): void {
    let sets = this.streams.get(pid);
    if (!sets) this.streams.set(pid, (sets = []));
    if (unit.data[0] === PCS) sets.push({ ptsUs: unit.ptsUs, restart: ((unit.data[COMPOSITION_STATE_OFFSET] ?? 0) & 0xc0) !== 0, units: [], bytes: 0 });
    const open = sets.at(-1);
    if (!open) return;
    open.units.push(unit);
    open.bytes += unit.data.length;
    this.bytesValue += unit.data.length;
    while (this.bytesValue > this.maxBytes && this.dropOldest());
  }

  /** Whether any segment of stream `pid` has been seen since the last clear (kept or not). */
  has(pid: number): boolean {
    return this.streams.has(pid);
  }

  /** The kept segments of stream `pid`, in stream order. */
  units(pid: number): PgUnit[] {
    return (this.streams.get(pid) ?? []).flatMap((set) => set.units);
  }

  /** Bytes of the segments kept. */
  get bytes(): number {
    return this.bytesValue;
  }

  /** Drops, in each stream, the display sets before the last one a decoder can start at that is due at `clockUs`. */
  prune(clockUs: number): void {
    for (const sets of this.streams.values()) {
      let keep = 0;
      for (let i = sets.length - 1; i > 0; i--) {
        if (sets[i]!.restart && sets[i]!.ptsUs <= clockUs) {
          keep = i;
          break;
        }
      }
      for (const set of sets.splice(0, keep)) this.bytesValue -= set.bytes;
    }
  }

  /** Forgets everything: a seek, or another playlist. */
  clear(): void {
    this.streams.clear();
    this.bytesValue = 0;
  }

  /** Drops the earliest display set of any stream that has more than one; false when there is none to drop. */
  private dropOldest(): boolean {
    let oldest: KeptSet[] | null = null;
    for (const sets of this.streams.values()) {
      if (sets.length > 1 && (oldest === null || sets[0]!.ptsUs < oldest[0]!.ptsUs)) oldest = sets;
    }
    if (!oldest) return false;
    this.bytesValue -= oldest.shift()!.bytes;
    return true;
  }
}
