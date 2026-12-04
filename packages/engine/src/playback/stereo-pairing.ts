// SPDX-License-Identifier: LGPL-3.0-or-later
import type { PipelineUnit } from './pipeline';

/** A base view's unit with the dependent view's unit of the same picture, or null when that view has none for it. */
export interface StereoPair {
  readonly base: PipelineUnit;
  readonly dependent: Uint8Array | null;
}

/** When a unit is decoded: its decode time, or its presentation time when the stream stamps only that. */
const decodeUs = (u: PipelineUnit): number => u.dtsUs ?? u.ptsUs;

/** Two times name the same picture when they differ by less than this (a rounding of the same 90 kHz stamp). */
const SAME_PICTURE_US = 2;

/**
 * Pairs a 3D playlist's base view units with its dependent view units. A disc stamps the two views' units of one
 * picture with the same times, and each clip is read in decode order, so the pair of a base unit is the dependent unit
 * of equal decode time. A dependent unit with no base unit (the two reads started on different pictures) is dropped;
 * a base unit the dependent view has passed, or that waits when that view has ended, goes out alone.
 */
export class StereoPairer {
  private readonly base: PipelineUnit[] = [];
  private readonly dependent: PipelineUnit[] = [];
  private ended = false;

  /** Base units waiting for their dependent unit. */
  get waiting(): number {
    return this.base.length;
  }

  /** The next unit of the base view. */
  pushBase(unit: PipelineUnit): void {
    this.base.push(unit);
  }

  /** The next unit of the dependent view. */
  pushDependent(unit: PipelineUnit): void {
    this.dependent.push(unit);
  }

  /** The dependent view has no more units: waiting base units go out alone, and so does every later one. */
  dependentEnded(): void {
    this.ended = true;
  }

  /** The base units whose pair is known, in order. */
  take(): StereoPair[] {
    const out: StereoPair[] = [];
    while (this.base.length > 0) {
      const at = decodeUs(this.base[0]!);
      while (this.dependent.length > 0 && decodeUs(this.dependent[0]!) < at - SAME_PICTURE_US) this.dependent.shift();
      const next = this.dependent[0];
      if (next && Math.abs(decodeUs(next) - at) <= SAME_PICTURE_US) {
        this.dependent.shift();
        out.push({ base: this.base.shift()!, dependent: next.data });
      } else if (next || this.ended) out.push({ base: this.base.shift()!, dependent: null });
      else break;
    }
    return out;
  }

  /** Forgets both sides (a new read). */
  reset(): void {
    this.base.length = 0;
    this.dependent.length = 0;
    this.ended = false;
  }
}
