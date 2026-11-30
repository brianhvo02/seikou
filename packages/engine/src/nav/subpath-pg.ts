/*
 * Original code for Seikou: PG subtitles on a sub-path, an addition to the port (libbluray keeps no PID for them and shows nothing).
 *
 * Copyright (C) 2026  Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { DiscError } from '@seikou/bdmv/byte-source';
import { pts90ToUs } from '../util/time';
import type { PgUnit } from './subtitles';
import { SubPathDemux } from './textst-control';

const PCS = 0x16;
const END = 0x80;
/** composition_state of an epoch start (the top two bits of the PCS's eighth byte after its header). */
const EPOCH_START = 0x80;
/** Offset of composition_state in a PCS segment: type (1), length (2), video descriptor (5), composition_number (2). */
const COMPOSITION_STATE_OFFSET = 10;

/**
 * A sub-path clip larger than the memory profile's sub-path preload limit: it is not read, so its subtitles or menus
 * don't show.
 * @internal
 */
export class SubPathTooLargeError extends DiscError {
  constructor(path: string, message = `Sub-path clip ${path} is too large to preload`) {
    super('unreadable-stream', message, [path]);
    this.name = 'SubPathTooLargeError';
  }
}

interface IndexedSet {
  /** The PCS PTS in microseconds of clip time. */
  readonly ptsUs: number;
  readonly epochStart: boolean;
  readonly units: PgUnit[];
}

/**
 * The PG PES units of one PID in a sub-path clip, kept as they are on the disc (compressed objects, not bitmaps) and
 * grouped by display set, from a PCS to its END, in stream order. Times are the clip's (its STC, which a synchronous
 * sub-path shares with the main clip) in microseconds. A display set counts only once its END has arrived.
 * @internal
 */
export class SubPathPgIndex {
  private readonly sets: IndexedSet[] = [];
  private open: { ptsUs: number; epochStart: boolean; units: PgUnit[] } | null = null;
  private readonly demux: SubPathDemux;
  private bytesValue = 0;
  private completeValue = false;

  constructor(pid: number) {
    this.demux = new SubPathDemux(pid, (p) => this.onPes(p.payload, p.pts, p.dts));
  }

  /** Demuxes the next chunk of the clip (any size; a source packet cut at its end waits for the next chunk). */
  add(chunk: Uint8Array): void {
    this.demux.push(chunk);
  }

  /** The whole clip has been added. */
  finish(): void {
    this.demux.flush();
    this.completeValue = true;
  }

  /** Bytes of the PES payloads kept (the stream's own size). */
  get bytes(): number {
    return this.bytesValue;
  }

  /** The whole clip is in. */
  get complete(): boolean {
    return this.completeValue;
  }

  /** The PTS of the last whole display set read, or -Infinity before any: every set up to it is in. */
  get readUntilUs(): number {
    return this.sets.at(-1)?.ptsUs ?? -Infinity;
  }

  /** The units of the display sets whose PCS PTS lies in [`ptsUs`, `untilUs`], in stream order. */
  unitsFrom(ptsUs: number, untilUs: number): PgUnit[] {
    const out: PgUnit[] = [];
    for (let i = this.firstAtOrAfter(ptsUs); i < this.sets.length && this.sets[i]!.ptsUs <= untilUs; i++) out.push(...this.sets[i]!.units);
    return out;
  }

  /** The PTS of the last epoch-start display set at or before `us`, or null when none is (read). */
  epochStartAt(us: number): number | null {
    for (let i = this.firstAtOrAfter(us); i >= 0; i--) {
      const set = this.sets[i];
      if (set && set.ptsUs <= us && set.epochStart) return set.ptsUs;
    }
    return null;
  }

  /** The index of the first set whose PTS is ≥ `us` (the sets' length when none is). */
  private firstAtOrAfter(us: number): number {
    let lo = 0;
    let hi = this.sets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sets[mid]!.ptsUs < us) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private onPes(data: Uint8Array, pts: number | undefined, dts: number | undefined): void {
    if (data.length === 0) return;
    const unit: PgUnit = { data, ptsUs: pts90ToUs(pts ?? 0), ...(dts === undefined ? {} : { dtsUs: pts90ToUs(dts) }) };
    if (data[0] === PCS) {
      this.open = { ptsUs: unit.ptsUs, epochStart: ((data[COMPOSITION_STATE_OFFSET] ?? 0) & 0xc0) === EPOCH_START, units: [] };
    }
    const open = this.open;
    if (!open) return; // a set cut at the clip's start
    open.units.push(unit);
    this.bytesValue += data.length;
    if (data[0] === END) {
      this.sets.push(open);
      this.open = null;
    }
  }
}
