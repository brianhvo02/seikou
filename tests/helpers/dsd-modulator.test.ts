// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { DSD_SILENCE, modulate } from './dsd-modulator';

const PCM_RATE = 44_100;
const DSD_RATE = PCM_RATE * 64;

/** The DSD bits of one channel as +1 and -1, most significant bit first. */
function bits(dsd: Uint8Array): Float64Array {
  const out = new Float64Array(dsd.length * 8);
  for (let i = 0; i < dsd.length; i++) {
    for (let b = 0; b < 8; b++) out[i * 8 + b] = (dsd[i] >> (7 - b)) & 1 ? 1 : -1;
  }
  return out;
}

function bessel0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

/**
 * The reference low-pass: a Kaiser-windowed sinc at the DSD rate, flat to 20 kHz and at least 140 dB down from
 * 24.1 kHz (whatever lies above folds onto 0 to 20 kHz when decimated by 64), applied at every 64th sample.
 */
function decimate(x: Float64Array): Float64Array {
  const attenuation = 140;
  const beta = 0.1102 * (attenuation - 8.7);
  const width = (2 * Math.PI * 4_100) / DSD_RATE;
  const taps = Math.ceil((attenuation - 8) / (2.285 * width)) | 1;
  const cutoff = 22_050 / DSD_RATE;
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
  const out = new Float64Array(Math.floor((x.length - taps) / 64));
  for (let n = 0; n < out.length; n++) {
    let acc = 0;
    const at = n * 64;
    for (let i = 0; i < taps; i++) acc += h[i] * x[at + i];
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

/** The least-squares fit of `y` to a sine of `hz` (with an offset): its amplitude, and what is left over. */
function fitSine(y: Float64Array, hz: number): { amplitude: number; residual: Float64Array } {
  const w = (2 * Math.PI * hz) / PCM_RATE;
  // normal equations for [sin, cos, 1]
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const r = [0, 0, 0];
  for (let n = 0; n < y.length; n++) {
    const basis = [Math.sin(w * n), Math.cos(w * n), 1];
    for (let a = 0; a < 3; a++) {
      r[a] += basis[a] * y[n];
      for (let b = 0; b < 3; b++) m[a][b] += basis[a] * basis[b];
    }
  }
  const c = solve3(m, r);
  const residual = new Float64Array(y.length);
  for (let n = 0; n < y.length; n++) residual[n] = y[n] - (c[0] * Math.sin(w * n) + c[1] * Math.cos(w * n) + c[2]);
  return { amplitude: Math.hypot(c[0], c[1]), residual };
}

function solve3(m: number[][], r: number[]): number[] {
  const a = m.map((row, i) => [...row, r[i]]);
  for (let col = 0; col < 3; col++) {
    for (let row = col + 1; row < 3; row++) {
      const f = a[row][col] / a[col][col];
      for (let k = col; k < 4; k++) a[row][k] -= f * a[col][k];
    }
  }
  const x = [0, 0, 0];
  for (let row = 2; row >= 0; row--) {
    let s = a[row][3];
    for (let k = row + 1; k < 3; k++) s -= a[row][k] * x[k];
    x[row] = s / a[row][row];
  }
  return x;
}

/** The power of `x` from `lowHz` to `highHz`, Hann-windowed, relative to a full-scale sine (amplitude 1), in dB. */
function bandPowerDb(x: Float64Array, lowHz: number, highHz: number): number {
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
  for (let k = Math.ceil((lowHz * n) / PCM_RATE); k <= Math.floor((highHz * n) / PCM_RATE); k++) power += re[k] ** 2 + im[k] ** 2;
  const meanSquare = (2 * power) / (n * windowEnergy);
  return 10 * Math.log10(meanSquare / 0.5);
}

function sine(hz: number, db: number, samples: number): Float64Array {
  const a = 10 ** (db / 20);
  return Float64Array.from({ length: samples }, (_, n) => a * Math.sin((2 * Math.PI * hz * n) / PCM_RATE));
}

describe('modulate', () => {
  it('writes eight DSD samples a byte, 64 to each input sample', () => {
    expect(modulate(new Float64Array(441), 64).length).toBe(441 * 8);
  });

  it('turns a 1 kHz sine at -6 dB into DSD that decimates back to it within 0.1 dB, with noise below -90 dB from 20 Hz to 20 kHz', () => {
    const input = sine(1000, -6, 22_050);
    const pcm = decimate(bits(modulate(input, 64)));
    const window = pcm.subarray(2_000, 2_000 + 16_384);
    const { amplitude, residual } = fitSine(window, 1000);
    expect(Math.abs(20 * Math.log10(amplitude / 10 ** (-6 / 20)))).toBeLessThan(0.1);
    expect(bandPowerDb(residual, 20, 20_000)).toBeLessThan(-90);
  });

  it('is the same every time', () => {
    const input = sine(440, -12, 4_410);
    expect(modulate(input, 64)).toEqual(modulate(input, 64));
  });

  it('holds about as many ones as zeros for silence', () => {
    const dsd = modulate(new Float64Array(4_410), 64);
    const ones = bits(dsd).reduce((n, b) => n + (b > 0 ? 1 : 0), 0);
    expect(Math.abs(ones / (dsd.length * 8) - 0.5)).toBeLessThan(0.01);
    expect(DSD_SILENCE).toBe(0x69);
  });
});
