// SPDX-License-Identifier: LGPL-3.0-or-later
// H.264 access units cut from a byte stream that arrives in arbitrary pieces (a program stream's PES payloads),
// where a transport stream's demuxer gets them whole. Original code.
import { analyzeAvc } from './h264';

/**
 * One access unit: Annex B bytes from its access unit delimiter to the next one's. The time stamps (90 kHz ticks)
 * are those of the packet the unit starts in, null when that packet had none or an earlier unit took them.
 * @internal
 */
export interface H264AccessUnit {
  readonly data: Uint8Array;
  readonly pts: number | null;
  readonly dts: number | null;
  /** Whether a decoder can start here. */
  readonly key: boolean;
}

interface Stamp {
  /** Stream offset of the packet's first byte. */
  readonly at: number;
  readonly pts: number | null;
  readonly dts: number | null;
  used: boolean;
}

/**
 * Splits an H.264 byte stream at its access unit delimiters (NAL type 9), which the stream must carry. Units before
 * the first one with a sequence parameter set are dropped, so the first unit out can start a decoder. A unit is
 * emitted when the next one's delimiter arrives; `flush` emits the last.
 * @internal
 */
export class H264AccessUnitSplitter {
  private buffer = new Uint8Array(0);
  /** Stream offset of `buffer[0]`. */
  private base = 0;
  /** Where in `buffer` the unit in progress starts; −1 before the first delimiter. */
  private unitAt = -1;
  /** Where the search for the next delimiter resumes. */
  private scanAt = 0;
  private stamps: Stamp[] = [];
  private started = false;

  /** The bytes held for the unit in progress. */
  get bufferedBytes(): number {
    return this.buffer.length;
  }

  /** Adds one packet's payload with its time stamps; returns the units it completes. */
  push(data: Uint8Array, pts: number | null, dts: number | null): H264AccessUnit[] {
    this.stamps.push({ at: this.base + this.buffer.length, pts, dts, used: false });
    const joined = new Uint8Array(this.buffer.length + data.length);
    joined.set(this.buffer);
    joined.set(data, this.buffer.length);
    this.buffer = joined;
    const out: H264AccessUnit[] = [];
    for (;;) {
      const next = this.findDelimiter();
      if (next < 0) break;
      if (this.unitAt >= 0) this.emit(this.unitAt, next, out);
      this.unitAt = next;
      this.scanAt = next + 3;
    }
    this.trim();
    return out;
  }

  /** The unit in progress, at the end of the stream or before a jump; the splitter then starts afresh. */
  flush(): H264AccessUnit[] {
    const out: H264AccessUnit[] = [];
    if (this.unitAt >= 0 && this.buffer.length > this.unitAt) this.emit(this.unitAt, this.buffer.length, out);
    const started = this.started;
    this.reset();
    this.started = started;
    return out;
  }

  /** Forgets everything, the parameter sets seen included (a seek). */
  reset(): void {
    this.buffer = new Uint8Array(0);
    this.base = 0;
    this.unitAt = -1;
    this.scanAt = 0;
    this.stamps = [];
    this.started = false;
  }

  /** The buffer offset of the next delimiter's start code (its leading zero byte included), or −1. */
  private findDelimiter(): number {
    const b = this.buffer;
    for (let i = Math.max(this.scanAt, 0); i + 3 < b.length; i++) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && (b[i + 3]! & 0x9f) === 9) {
        return i > 0 && b[i - 1] === 0 && i - 1 > this.unitAt ? i - 1 : i;
      }
    }
    // The last three bytes may be the start of a start code.
    this.scanAt = Math.max(this.scanAt, b.length - 3, 0);
    return -1;
  }

  private emit(from: number, to: number, out: H264AccessUnit[]): void {
    const data = this.buffer.slice(from, to);
    const start = this.base + from;
    const end = this.base + to;
    // The packet the unit starts in gives its time stamps, once.
    let stamp: Stamp | undefined;
    for (let i = this.stamps.length - 1; i >= 0; i--) {
      if (this.stamps[i]!.at <= start) {
        stamp = this.stamps[i];
        break;
      }
    }
    const fresh = stamp && !stamp.used ? stamp : undefined;
    if (stamp) stamp.used = true;
    this.stamps = this.stamps.filter((s) => s.at >= end || s === this.stamps.findLast((x) => x.at <= end));
    const info = analyzeAvc(data);
    if (!this.started) {
      if (!info.sps) return;
      this.started = true;
    }
    out.push({ data, pts: fresh?.pts ?? null, dts: fresh?.dts ?? null, key: info.key });
  }

  /** Drops the bytes before the unit in progress (or all but a possible four-byte start code's head before the first). */
  private trim(): void {
    const keepFrom = this.unitAt >= 0 ? this.unitAt : Math.max(0, this.buffer.length - 4);
    if (keepFrom === 0) return;
    this.buffer = this.buffer.slice(keepFrom);
    this.base += keepFrom;
    this.scanAt = Math.max(0, this.scanAt - keepFrom);
    if (this.unitAt >= 0) this.unitAt = 0;
    const first = this.stamps.findLastIndex((s) => s.at <= this.base);
    if (first > 0) this.stamps = this.stamps.slice(first);
  }
}
