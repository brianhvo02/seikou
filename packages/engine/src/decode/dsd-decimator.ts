// SPDX-License-Identifier: LGPL-3.0-or-later

/** The rate DSD comes out of FFmpeg's DSD and DST decoders at: one float a DSD byte, 2.8224 MHz / 8. */
export const DSD_PCM_RATE = 352_800;
/** The decimator's output rate, a quarter of `DSD_PCM_RATE`, which the resampler takes on to the output's. */
export const DSD_DECIMATED_RATE = 88_200;

const FACTOR = 4;
const PASS_HZ = 20_000;
const STOP_HZ = 44_100;
/**
 * The attenuation the Kaiser design aims at, 120 dB; the stop band from 44.1 kHz measures 116.3 dB at its worst (115
 * taps), against the 110 dB required.
 */
const DESIGN_DB = 120;

function bessel0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 60; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

/**
 * The decimator's low-pass, computed here: a Kaiser-windowed sinc at 352.8 kHz cut off halfway between 20 and
 * 44.1 kHz, its length and window from Kaiser's formulas for the attenuation aimed at, summing to one.
 * @internal
 */
export function dsdDecimatorTaps(): Float64Array {
  const width = (2 * Math.PI * (STOP_HZ - PASS_HZ)) / DSD_PCM_RATE;
  const taps = Math.ceil((DESIGN_DB - 7.95) / (2.285 * width)) | 1;
  const beta = 0.1102 * (DESIGN_DB - 8.7);
  const cutoff = (PASS_HZ + STOP_HZ) / 2 / DSD_PCM_RATE;
  const half = (taps - 1) / 2;
  const h = new Float64Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const t = i - half;
    const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
    h[i] = sinc * (bessel0(beta * Math.sqrt(1 - (t / half) ** 2)) / bessel0(beta));
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

/**
 * Brings DSD's 352.8 kHz float PCM down to 88.2 kHz, a quarter of the rate: a linear-phase FIR low-pass flat to
 * 20 kHz and 116 dB or more down from 44.1 kHz (so DSD's shaped noise above the audible band does not fold into
 * it), evaluated only at every fourth input sample (the polyphase form of a decimator). The filter's history and the
 * position in the four-sample cycle are kept across pushes, so a stream cut anywhere gives the same output.
 */
export class DsdDecimator {
  /** Reversed, so the newest sample meets `coeffs[taps - 1]`. */
  private readonly coeffs: Float64Array;
  /** Per channel: the last taps − 1 input samples, then room for a push. */
  private work: Float64Array[];
  /** Input samples pushed since the last output sample, modulo four. */
  private phase = 0;

  constructor(readonly channels: number) {
    if (!Number.isInteger(channels) || channels < 1) throw new RangeError(`a decimator needs at least one channel, not ${channels}`);
    this.coeffs = dsdDecimatorTaps().reverse();
    this.work = Array.from({ length: channels }, () => new Float64Array(this.coeffs.length - 1));
  }

  /**
   * Filters one push of 352.8 kHz samples, a plane a channel (all the same length), and returns the 88.2 kHz output
   * samples it completes, a plane a channel. Output sample m stands at input sample 4m (counted from the first push
   * after construction or reset()), delayed by the filter's (taps − 1) / 2 input samples.
   * @throws {RangeError} when the planes are not one a channel of the same length.
   */
  push(planes: readonly Float32Array[]): Float32Array[] {
    if (planes.length !== this.channels) throw new RangeError(`a ${this.channels}-channel decimator got ${planes.length} planes`);
    const n = planes[0].length;
    if (planes.some((p) => p.length !== n)) throw new RangeError('the planes of one push differ in length');
    const taps = this.coeffs.length;
    const history = taps - 1;
    const first = (FACTOR - this.phase) % FACTOR;
    const count = n > first ? Math.floor((n - 1 - first) / FACTOR) + 1 : 0;
    const out: Float32Array[] = [];
    for (let c = 0; c < this.channels; c++) {
      let buf = this.work[c];
      if (buf.length < history + n) {
        const grown = new Float64Array(history + n);
        grown.set(buf.subarray(0, history));
        buf = grown;
        this.work[c] = buf;
      }
      buf.set(planes[c], history);
      const y = new Float32Array(count);
      const h = this.coeffs;
      for (let m = 0; m < count; m++) {
        // input sample first + 4m of this push sits at buf[history + first + 4m]; the window ends there
        const start = first + FACTOR * m;
        let acc = 0;
        for (let k = 0; k < taps; k++) acc += h[k] * buf[start + k];
        y[m] = acc;
      }
      buf.copyWithin(0, n, n + history);
      out.push(y);
    }
    this.phase = (this.phase + n) % FACTOR;
    return out;
  }

  /** Clears the filter's history and its place in the cycle (after a seek). */
  reset(): void {
    for (const buf of this.work) buf.fill(0);
    this.phase = 0;
  }
}
