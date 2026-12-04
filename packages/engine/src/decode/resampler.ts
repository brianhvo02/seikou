// SPDX-License-Identifier: LGPL-3.0-or-later
import { OUTPUT_SAMPLE_RATE } from '../audio/ring';
import type { PcmChunk } from './lpcm';

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

/** Input frames each output sample is made from. */
const TAPS = 48;

/**
 * Converts a rate that is no whole multiple of the output's (44.1 kHz: a Video CD's sound; 32 kHz) to 48 kHz: a
 * polyphase filter over a Kaiser-windowed sinc, one phase per position an output sample can take between two input
 * samples (160 for 44.1 kHz), stateful across chunks.
 */
export class Resampler {
  /** Output samples per `down` input samples. */
  private readonly up: number;
  private readonly down: number;
  /** `up` phases of `TAPS` coefficients; phase p's k-th weighs the input sample k before the newest. */
  private readonly coeffs: Float32Array;
  private history: Float32Array;
  private channels = 2;
  /** Where the next output sample lies, in 1/`up` of an input sample from the next chunk's first. */
  private pos = 0;
  private work = new Float32Array(0);
  private acc = new Float64Array(2);

  constructor(readonly inputRate: number) {
    if (!Number.isInteger(inputRate) || inputRate <= 0 || inputRate >= OUTPUT_SAMPLE_RATE * 2) throw new RangeError(`cannot resample ${inputRate} Hz`);
    const g = gcd(inputRate, OUTPUT_SAMPLE_RATE);
    this.up = OUTPUT_SAMPLE_RATE / g;
    this.down = inputRate / g;
    const up = this.up;
    const length = TAPS * up;
    // The band kept ends just under the lower of the two Nyquist rates, as a fraction of the rate the phases stand at.
    const cutoff = (0.5 * 0.96) / Math.max(up, this.down);
    const mid = (length - 1) / 2;
    const beta = 9;
    const i0 = (x: number): number => {
      let sum = 1;
      let term = 1;
      for (let k = 1; k < 40; k++) {
        term *= (x / (2 * k)) ** 2;
        sum += term;
      }
      return sum;
    };
    const proto = new Float64Array(length);
    for (let n = 0; n < length; n++) {
      const x = n - mid;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      proto[n] = sinc * (i0(beta * Math.sqrt(1 - (x / mid) ** 2)) / i0(beta));
    }
    const coeffs = new Float32Array(length);
    for (let p = 0; p < up; p++) {
      let sum = 0;
      for (let k = 0; k < TAPS; k++) sum += proto[p + k * up];
      // each phase sums to one, so a steady level stays exactly where it is
      for (let k = 0; k < TAPS; k++) coeffs[p * TAPS + k] = proto[p + k * up] / sum;
    }
    this.coeffs = coeffs;
    this.history = new Float32Array((TAPS - 1) * this.channels);
  }

  /** Filters one chunk of any channel count to 48 kHz (a change of channel count starts the filter afresh). */
  process(input: PcmChunk): PcmChunk {
    if (input.sampleRate !== this.inputRate) throw new RangeError(`a ${this.inputRate} Hz resampler got ${input.sampleRate} Hz`);
    const { up, down } = this;
    const ch = input.channels.length;
    const historyFrames = TAPS - 1;
    if (ch !== this.channels) {
      this.channels = ch;
      this.history = new Float32Array(historyFrames * ch);
      this.acc = new Float64Array(ch);
      this.pos = 0;
    }
    const total = historyFrames + input.frames;
    if (this.work.length < total * ch) this.work = new Float32Array(total * ch);
    const buf = this.work;
    buf.set(this.history);
    buf.set(input.samples.subarray(0, input.frames * ch), this.history.length);

    const firstPos = this.pos;
    const limit = input.frames * up;
    const out = new Float32Array((Math.ceil((limit - firstPos) / down) + 1) * ch);
    const acc = this.acc;
    let frames = 0;
    let pos = firstPos;
    for (; pos < limit; pos += down) {
      const newest = historyFrames + Math.floor(pos / up);
      const phase = (pos % up) * TAPS;
      acc.fill(0);
      for (let k = 0; k < TAPS; k++) {
        const idx = (newest - k) * ch;
        const c = this.coeffs[phase + k];
        for (let j = 0; j < ch; j++) acc[j] += buf[idx + j] * c;
      }
      for (let j = 0; j < ch; j++) out[frames * ch + j] = acc[j];
      frames++;
    }
    this.pos = pos - limit;
    this.history.set(buf.subarray((total - historyFrames) * ch, total * ch));
    return {
      ptsUs: input.ptsUs + (firstPos * 1e6) / (up * input.sampleRate),
      sampleRate: OUTPUT_SAMPLE_RATE,
      frames,
      channels: input.channels,
      samples: out.subarray(0, frames * ch),
    };
  }

  /** Clears the filter's history (after a seek). */
  reset(): void {
    this.history.fill(0);
    this.pos = 0;
  }
}
