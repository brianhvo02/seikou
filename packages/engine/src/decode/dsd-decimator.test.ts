// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { DSD_SILENCE, modulate } from '../../../../tests/helpers/dsd-modulator';
import { DsdDecimator, dsdDecimatorTaps } from './dsd-decimator';

const PCM_RATE = 44_100;
const DSD_RATE = PCM_RATE * 64;
const IN_RATE = 352_800;
const OUT_RATE = 88_200;

function bessel0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 60; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

/** A Kaiser-windowed sinc low-pass of `taps` taps cut off at `cutoff` (a fraction of the rate), summing to one. */
function kaiserSinc(taps: number, cutoff: number, beta: number): Float64Array {
  const half = (taps - 1) / 2;
  const h = new Float64Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const t = i - half;
    const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
    h[i] = sinc * (bessel0(beta * Math.sqrt(Math.max(0, 1 - (t / half) ** 2))) / bessel0(beta));
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

/**
 * DSD to 352.8 kHz as a player's first stage does it, written here without FFmpeg: the bits as +1 and -1 through a
 * Kaiser low-pass flat to 40 kHz and 140 dB down from 320 kHz (so nothing folds onto 0 to 32 kHz), every eighth
 * sample kept. What lies between 44.1 and 176.4 kHz (most of DSD's shaped noise) stays for the decimator to remove.
 */
function dsdTo352k(dsd: Uint8Array): Float32Array {
  const x = new Float64Array(dsd.length * 8);
  for (let i = 0; i < dsd.length; i++) for (let b = 0; b < 8; b++) x[i * 8 + b] = (dsd[i] >> (7 - b)) & 1 ? 1 : -1;
  const width = (2 * Math.PI * 280_000) / DSD_RATE;
  const taps = Math.ceil((140 - 8) / (2.285 * width)) | 1;
  const h = kaiserSinc(taps, 180_000 / DSD_RATE, 0.1102 * (140 - 8.7));
  const out = new Float32Array(Math.floor((x.length - taps) / 8));
  for (let n = 0; n < out.length; n++) {
    let acc = 0;
    for (let i = 0; i < taps; i++) acc += h[i] * x[n * 8 + i];
    out[n] = acc;
  }
  return out;
}

/** The reference decimation: a 4096-tap Kaiser-windowed sinc in float64 (flat to about 21.6 kHz, some 150 dB down from 22.5 kHz), every fourth sample. */
function referenceDecimate(x: Float32Array): Float64Array {
  const taps = 4096;
  const h = kaiserSinc(taps, 22_050 / IN_RATE, 14);
  const out = new Float64Array(Math.floor((x.length - taps) / 4));
  for (let n = 0; n < out.length; n++) {
    let acc = 0;
    for (let i = 0; i < taps; i++) acc += h[i] * x[n * 4 + i];
    out[n] = acc;
  }
  return out;
}

/** In-place radix-2 FFT of `re` and `im` (length a power of two). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(angle * k);
        const wi = Math.sin(angle * k);
        const ar = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
        const ai = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
      }
    }
  }
}

/** The least-squares fit of `y` (at `rate`) to a sine of `hz` with an offset: its amplitude, and what is left over. */
function fitSine(y: ArrayLike<number>, hz: number, rate: number): { amplitude: number; residual: Float64Array } {
  const w = (2 * Math.PI * hz) / rate;
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const r = [0, 0, 0];
  for (let n = 0; n < y.length; n++) {
    const basis = [Math.sin(w * n), Math.cos(w * n), 1];
    for (let a = 0; a < 3; a++) {
      r[a] += basis[a] * y[n];
      for (let b = 0; b < 3; b++) m[a][b] += basis[a] * basis[b];
    }
  }
  const a = m.map((row, i) => [...row, r[i]]);
  for (let col = 0; col < 3; col++) {
    for (let row = col + 1; row < 3; row++) {
      const f = a[row][col] / a[col][col];
      for (let k = col; k < 4; k++) a[row][k] -= f * a[col][k];
    }
  }
  const c = [0, 0, 0];
  for (let row = 2; row >= 0; row--) {
    let s = a[row][3];
    for (let k = row + 1; k < 3; k++) s -= a[row][k] * c[k];
    c[row] = s / a[row][row];
  }
  const residual = new Float64Array(y.length);
  for (let n = 0; n < y.length; n++) residual[n] = y[n] - (c[0] * Math.sin(w * n) + c[1] * Math.cos(w * n) + c[2]);
  return { amplitude: Math.hypot(c[0], c[1]), residual };
}

/** The power of `x` (at `rate`) from `lowHz` to `highHz`, Hann-windowed, relative to a full-scale sine, in dB. */
function bandPowerDb(x: Float64Array, rate: number, lowHz: number, highHz: number): number {
  const n = x.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let windowEnergy = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    re[i] = x[i] * w;
    windowEnergy += w * w;
  }
  fft(re, im);
  let power = 0;
  for (let k = Math.ceil((lowHz * n) / rate); k <= Math.floor((highHz * n) / rate); k++) power += re[k] ** 2 + im[k] ** 2;
  return 10 * Math.log10((2 * power) / (n * windowEnergy) / 0.5);
}

function sine(hz: number, db: number, samples: number): Float64Array {
  const a = 10 ** (db / 20);
  return Float64Array.from({ length: samples }, (_, n) => a * Math.sin((2 * Math.PI * hz * n) / PCM_RATE));
}

/** The filter's gain at `hz`, in dB. */
function responseDb(h: Float64Array, hz: number): number {
  const w = (2 * Math.PI * hz) / IN_RATE;
  let re = 0;
  let im = 0;
  for (let k = 0; k < h.length; k++) {
    re += h[k] * Math.cos(w * k);
    im -= h[k] * Math.sin(w * k);
  }
  return 20 * Math.log10(Math.hypot(re, im));
}

describe('DsdDecimator', () => {
  // 0.4 s of a 1 kHz tone at -6 dB, modulated to DSD and brought to 352.8 kHz
  const tone = dsdTo352k(modulate(sine(1000, -6, 17_640), 64));

  it('keeps a 1 kHz tone within 0.1 dB of its level, with in-band noise within 1 dB of a reference decimation', () => {
    const [out] = new DsdDecimator(1).push([tone]);
    expect(out.length).toBe(tone.length / 4);
    const ref = referenceDecimate(tone);
    // the reference's output n is centred on input 4n + 2047.5; ours on input 4n - (taps - 1) / 2
    const from = 1_000;
    const length = 16_384;
    const ours = fitSine(out.subarray(from, from + length), 1000, OUT_RATE);
    const theirs = fitSine(ref.subarray(from, from + length), 1000, OUT_RATE);
    const levelError = 20 * Math.log10(ours.amplitude / 0.5);
    const ourNoise = bandPowerDb(ours.residual, OUT_RATE, 20, 20_000);
    const refNoise = bandPowerDb(theirs.residual, OUT_RATE, 20, 20_000);
    expect(Math.abs(levelError)).toBeLessThan(0.1);
    expect(Math.abs(ourNoise - refNoise)).toBeLessThan(1);
  });

  it('keeps digital silence (the idle pattern 0x69) below -100 dB full scale', () => {
    const [out] = new DsdDecimator(1).push([dsdTo352k(new Uint8Array(44_100).fill(DSD_SILENCE))]);
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    expect(20 * Math.log10(peak)).toBeLessThan(-100);
  });

  it('is flat to 20 kHz and at least 110 dB down from 44.1 kHz', () => {
    const h = dsdDecimatorTaps();
    let ripple = 0;
    for (let hz = 0; hz <= 20_000; hz += 100) ripple = Math.max(ripple, Math.abs(responseDb(h, hz)));
    let stop = -Infinity;
    for (let hz = 44_100; hz <= IN_RATE / 2; hz += 50) stop = Math.max(stop, responseDb(h, hz));
    expect(ripple).toBeLessThan(0.01);
    expect(stop).toBeLessThan(-110);
  });

  it('gives the same output split across pushes of 1, 4703 and 4704 samples as in one push, for each channel', () => {
    const left = tone.subarray(0, 9408);
    const right = tone.subarray(9408, 2 * 9408);
    const whole = new DsdDecimator(2).push([left, right]);
    const split = new DsdDecimator(2);
    const parts = [
      split.push([left.subarray(0, 1), right.subarray(0, 1)]),
      split.push([left.subarray(1, 4704), right.subarray(1, 4704)]),
      split.push([left.subarray(4704), right.subarray(4704)]),
    ];
    expect(whole[0].length).toBe(2352);
    for (let c = 0; c < 2; c++) {
      const joined = Float32Array.from(parts.flatMap((p) => [...p[c]]));
      expect(joined).toEqual(whole[c]);
    }
  });

  it('starts afresh after reset()', () => {
    const d = new DsdDecimator(1);
    const first = d.push([tone.subarray(0, 4704)]);
    d.push([tone.subarray(4704, 4706)]);
    d.reset();
    expect(d.push([tone.subarray(0, 4704)])).toEqual(first);
  });

  it('refuses planes that do not match its channel count', () => {
    expect(() => new DsdDecimator(2).push([new Float32Array(4)])).toThrow(RangeError);
    expect(() => new DsdDecimator(2).push([new Float32Array(4), new Float32Array(3)])).toThrow(RangeError);
  });
});
