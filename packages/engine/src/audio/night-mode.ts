// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ChannelLayout } from './channel-map';

/** How far night mode raises the centre channel before the downmix, in dB. @internal */
export const NIGHT_CENTRE_DB = 4;
/** How far night mode moves the low-frequency channels before the downmix, in dB. @internal */
export const NIGHT_LFE_DB = -6;

/** Level above which the compressor starts to turn the sound down, in dBFS. */
const THRESHOLD_DB = -26;
/** Decibels of input above the threshold for one decibel of output. */
const RATIO = 3;
/** Width of the soft knee around the threshold, in dB. */
const KNEE_DB = 6;
/** Time for the gain to follow a rise in level, in seconds. */
const ATTACK_S = 0.01;
/** Time for the gain to come back after the level falls, in seconds. */
const RELEASE_S = 0.3;
/** Gain added after compression, in dB: what brings quiet speech up. */
const MAKEUP_DB = 8;
/** The highest sample value written (−1 dBFS). */
const CEILING = 10 ** (-1 / 20);
/** Time for the limiter to let go, in seconds. */
const LIMITER_RELEASE_S = 0.1;
/** Time over which the processing comes in or goes out when switched, in seconds. */
const SWITCH_S = 0.05;

/**
 * Night mode's processing: a compressor that turns loud passages down and everything up by a fixed gain, then a
 * limiter that keeps every sample under −1 dBFS. One gain serves all channels, so the sound's image doesn't move;
 * the low-frequency channels are left out of the level it follows. It looks at no sample ahead, so it adds no delay.
 * Its state (the level followed and the limiter's gain) carries from one call to the next; `reset` clears it.
 *
 * `setOn` switches it: its gain eases from none to all of it, or back, over 50 ms of the sound processed next, so a
 * switch while playing has no step. While `active` is false, `process` need not be called: it would change nothing.
 * @internal
 */
export class NightMode {
  /** The gain reduction in force, in dB (0 or more). */
  private reductionDb = 0;
  /** The limiter's gain (1 or less). */
  private limiter = 1;
  /** How much of the processing is applied, from 0 (none) to 1. */
  private amount = 0;
  private on = false;

  /** Switches the processing on or off, easing over the next 50 ms of sound. */
  setOn(on: boolean): void {
    this.on = on;
  }

  /** Whether `process` changes the sound: on, or still easing out. */
  get active(): boolean {
    return this.on || this.amount > 0;
  }

  /** Forgets the level followed, and ends any easing: the next sound starts as after silence, fully on or off. */
  reset(): void {
    this.reductionDb = 0;
    this.limiter = 1;
    this.amount = this.on ? 1 : 0;
  }

  /**
   * The first `frames` frames of `samples` (interleaved, `channels` in order, at `sampleRate` Hz) processed, as a new
   * array. A sample that is not a finite number counts as silence and is written as 0.
   */
  process(samples: Float32Array, frames: number, channels: ChannelLayout, sampleRate: number): Float32Array {
    const n = channels.length;
    const out = new Float32Array(frames * n);
    const measured = channels.map((speaker) => speaker !== 'LFE' && speaker !== 'LFE2');
    const attack = 1 - Math.exp(-1 / (ATTACK_S * sampleRate));
    const release = 1 - Math.exp(-1 / (RELEASE_S * sampleRate));
    const limiterRelease = 1 - Math.exp(-1 / (LIMITER_RELEASE_S * sampleRate));
    const slope = 1 - 1 / RATIO;
    const ease = 1 / (SWITCH_S * sampleRate);
    for (let f = 0; f < frames; f++) {
      const base = f * n;
      let level = 0;
      let peak = 0;
      for (let c = 0; c < n; c++) {
        const v = samples[base + c]!;
        const a = Number.isFinite(v) ? Math.abs(v) : 0;
        if (a > peak) peak = a;
        if (measured[c] && a > level) level = a;
      }
      const over = 20 * Math.log10(Math.max(level, 1e-6)) - THRESHOLD_DB;
      let target = 0;
      if (over >= KNEE_DB / 2) target = over * slope;
      else if (over > -KNEE_DB / 2) target = (slope * (over + KNEE_DB / 2) ** 2) / (2 * KNEE_DB);
      this.reductionDb += (target - this.reductionDb) * (target > this.reductionDb ? attack : release);
      const gain = 10 ** ((MAKEUP_DB - this.reductionDb) / 20);
      const needed = peak * gain > CEILING ? CEILING / (peak * gain) : 1;
      this.limiter = needed < this.limiter ? needed : Math.min(needed, this.limiter + (1 - this.limiter) * limiterRelease);
      if (this.on) this.amount = Math.min(1, this.amount + ease);
      else this.amount = Math.max(0, this.amount - ease);
      const g = 1 + this.amount * (gain * this.limiter - 1);
      for (let c = 0; c < n; c++) {
        const v = samples[base + c]!;
        out[base + c] = Number.isFinite(v) ? v * g : 0;
      }
    }
    return out;
  }
}
