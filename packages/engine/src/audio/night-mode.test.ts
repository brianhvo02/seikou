// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { NightMode } from './night-mode';
import { SURROUND_51, type ChannelLayout } from './channel-map';

const STEREO: ChannelLayout = ['FL', 'FR'];
const amp = (db: number): number => 10 ** (db / 20);
const toDb = (a: number): number => 20 * Math.log10(a);

/** A 1 kHz sine at `db[c]` dBFS peak on channel c (null leaves it silent). */
function tone(db: readonly (number | null)[], frames: number, rate = 48000, from = 0): Float32Array {
  const n = db.length;
  const out = new Float32Array(frames * n);
  for (let f = 0; f < frames; f++) {
    const s = Math.sin((2 * Math.PI * 1000 * (from + f)) / rate);
    for (let c = 0; c < n; c++) if (db[c] !== null) out[f * n + c] = s * amp(db[c]!);
  }
  return out;
}

/** The peak, in dBFS, of channel `c` over the last half of the samples. */
function peakDb(samples: Float32Array, channels: number, c: number): number {
  let peak = 0;
  const frames = samples.length / channels;
  for (let f = frames >> 1; f < frames; f++) peak = Math.max(peak, Math.abs(samples[f * channels + c]!));
  return toDb(peak);
}

describe('NightMode', () => {
  it('lifts a quiet tone by the make-up gain', () => {
    const out = new NightMode().process(tone([-40, -40], 48000), 48000, STEREO, 48000);
    expect(Math.abs(peakDb(out, 2, 0) - -32)).toBeLessThan(0.5);
  });

  it('brings a loud tone down along the 3:1 curve', () => {
    const out = new NightMode().process(tone([-8, -8], 48000), 48000, STEREO, 48000);
    expect(Math.abs(peakDb(out, 2, 0) - -12)).toBeLessThan(1);
  });

  it('never passes the ceiling', () => {
    const frames = 48000;
    const input = new Float32Array(frames * 2);
    for (let f = frames / 2; f < frames; f++) input[f * 2] = input[f * 2 + 1] = f % 48 < 24 ? 1 : -1;
    const out = new NightMode().process(input, frames, STEREO, 48000);
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThanOrEqual(amp(-1) + 1e-6);
  });

  it('uses one gain for all channels', () => {
    const input = tone([-8, -40], 9600);
    const out = new NightMode().process(input, 9600, STEREO, 48000);
    for (let f = 100; f < 9600; f += 37) {
      if (Math.abs(input[f * 2]!) < 1e-4) continue;
      expect(out[f * 2 + 1]! / input[f * 2 + 1]!).toBeCloseTo(out[f * 2]! / input[f * 2]!, 3);
    }
  });

  it('leaves the LFE out of the measurement', () => {
    const out = new NightMode().process(tone([-40, -40, -40, -12, -40, -40], 48000), 48000, SURROUND_51, 48000);
    expect(Math.abs(peakDb(out, 6, 0) - -32)).toBeLessThan(0.5);
  });

  it('gives the same samples however the input is chunked', () => {
    const input = tone([-8, -30], 4800);
    const whole = new NightMode().process(input, 4800, STEREO, 48000);
    const parts = new NightMode();
    const joined = new Float32Array(4800 * 2);
    let at = 0;
    for (const n of [480, 1000, 3320]) {
      joined.set(parts.process(input.subarray(at * 2, (at + n) * 2), n, STEREO, 48000), at * 2);
      at += n;
    }
    expect(joined).toEqual(whole);
  });

  it('keeps attack and release times at another sample rate', () => {
    for (const rate of [48000, 96000]) {
      const night = new NightMode();
      night.process(tone([-40, -40], rate, rate), rate, STEREO, rate);
      const loud = tone([-8, -8], rate, rate);
      const out = night.process(loud, rate, STEREO, rate);
      const at = Math.round(rate * 0.05);
      let early = 0;
      for (let f = at; f < at + rate / 100; f++) early = Math.max(early, Math.abs(out[f * 2]!));
      expect(Math.abs(toDb(early) - peakDb(out, 2, 0))).toBeLessThan(1);
    }
  });

  it('writes non-finite samples as 0 and recovers', () => {
    const night = new NightMode();
    const bad = night.process(new Float32Array([NaN, Infinity, -Infinity, 0.5]), 2, STEREO, 48000);
    expect([...bad].every(Number.isFinite)).toBe(true);
    expect(bad[0]).toBe(0);
    const out = night.process(tone([-40, -40], 48000), 48000, STEREO, 48000);
    expect([...out].every(Number.isFinite)).toBe(true);
    expect(Math.abs(peakDb(out, 2, 0) - -32)).toBeLessThan(0.5);
  });

  it('forgets its level on reset', () => {
    const night = new NightMode();
    night.process(tone([-3, -3], 48000), 48000, STEREO, 48000);
    night.reset();
    const input = tone([-40, -40], 48, 48000, 5);
    const out = night.process(input, 48, STEREO, 48000);
    for (let f = 0; f < 10; f++) expect(Math.abs(toDb(out[f * 2]! / input[f * 2]!) - 8)).toBeLessThan(0.5);
  });

  it('does not write to its input', () => {
    const input = tone([-8, -8], 480);
    const copy = input.slice();
    new NightMode().process(input, 480, STEREO, 48000);
    expect(input).toEqual(copy);
  });
});
