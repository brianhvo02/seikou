// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { BANDS, SpectrumAnalysis, bandOfMidi, type VisualFrame } from './analysis';

const RATE = 48_000;
const A4_BAND = Math.round(((69 - 36) / 60) * 95);
const A6_BAND = Math.round(((93 - 36) / 60) * 95);

/** `seconds` of a sine at `hz` and `db` full scale, interleaved over `channels` (the same in each, unless `only` names one). */
function sine(hz: number, db: number, seconds: number, channels = 2, only?: number, from = 0): Float32Array {
  const frames = Math.round(seconds * RATE);
  const out = new Float32Array(frames * channels);
  const a = 10 ** (db / 20);
  for (let f = 0; f < frames; f++) {
    const v = a * Math.sin((2 * Math.PI * hz * (from + f)) / RATE);
    for (let c = 0; c < channels; c++) if (only === undefined || only === c) out[f * channels + c] = v;
  }
  return out;
}

/** Pushes `pcm` in chunks of `chunk` frames from ring frame `at`. */
function feed(a: SpectrumAnalysis, pcm: Float32Array, channels: number, at: number, chunk = 1024): number {
  const frames = pcm.length / channels;
  for (let f = 0; f < frames; f += chunk) a.push(pcm.subarray(f * channels, Math.min(frames, f + chunk) * channels), channels, at + f);
  return at + frames;
}

const peakOf = (frame: VisualFrame | null): number => {
  if (!frame) return -2;
  let best = 0;
  for (let i = 1; i < BANDS; i++) if (frame.bands[i]! > frame.bands[best]!) best = i;
  return best;
};

describe('SpectrumAnalysis', () => {
  it('places C2, A4 and C7 on bands 0, 52 and 95', () => {
    expect(bandOfMidi(36)).toBe(0);
    expect(bandOfMidi(69)).toBe(A4_BAND);
    expect(bandOfMidi(96)).toBe(95);
  });

  it('finds a 440 Hz sine in the band holding A4, and a 1760 Hz sine two octaves of bands higher', () => {
    const a = new SpectrumAnalysis(RATE);
    const end = feed(a, sine(440, -12, 1), 2, 10_000);
    const frame = a.at(end - RATE / 4)!;
    expect(frame.peak).toBe(A4_BAND);
    expect(peakOf(frame)).toBe(A4_BAND);
    const b = new SpectrumAnalysis(RATE);
    const end2 = feed(b, sine(1760, -24, 1), 2, 0);
    const high = b.at(end2 - RATE / 4)!;
    expect(high.peak).toBe(A6_BAND);
    expect(A6_BAND - A4_BAND).toBe(38);
    // the bands far from the tone stay dark
    expect(high.bands[10]).toBeLessThan(0.05);
    expect(high.bands[A6_BAND]).toBeGreaterThan(0.5);
  });

  it('reads the level from the amplitude: -12 dB above -24 dB, silence 0 with no peak', () => {
    const loud = new SpectrumAnalysis(RATE);
    const quiet = new SpectrumAnalysis(RATE);
    const silent = new SpectrumAnalysis(RATE);
    const e1 = feed(loud, sine(440, -12, 1), 2, 0);
    const e2 = feed(quiet, sine(440, -24, 1), 2, 0);
    const e3 = feed(silent, new Float32Array(RATE * 2), 2, 0);
    const l1 = loud.at(e1 - RATE / 4)!.level;
    const l2 = quiet.at(e2 - RATE / 4)!.level;
    expect(l1).toBeGreaterThan(l2 + 0.1);
    expect(l2).toBeGreaterThan(0.2);
    expect(l1).toBeLessThanOrEqual(1);
    const s = silent.at(e3 - RATE / 4)!;
    expect(s.level).toBe(0);
    expect(s.peak).toBe(-1);
    expect(Math.max(...s.bands)).toBe(0);
  });

  it('answers with the result stamped latest at or before the frame asked, null before the first', () => {
    const a = new SpectrumAnalysis(RATE);
    expect(a.at(0)).toBeNull();
    feed(a, sine(440, -12, 0.5), 2, 100_000);
    const stamps = a.stamps();
    expect(stamps.length).toBeGreaterThan(20);
    expect(a.at(stamps[0]! - 1)).toBeNull();
    for (const k of [0, 5, 17]) {
      expect(a.at(stamps[k]!)!.stamp).toBe(stamps[k]);
      expect(a.at(stamps[k]! + 1)!.stamp).toBe(stamps[k]);
      expect(a.at(stamps[k + 1]! - 1)!.stamp).toBe(stamps[k]);
    }
    // about sixty a second, a hop of audio apart
    expect(stamps[1]! - stamps[0]!).toBe(800);
    expect(a.at(Number.MAX_SAFE_INTEGER)!.stamp).toBe(stamps.at(-1));
  });

  it('turns to silence across a gap in the frames pushed', () => {
    const a = new SpectrumAnalysis(RATE);
    const end = feed(a, sine(440, -12, 0.5), 2, 0);
    expect(a.at(end - 6000)!.peak).toBe(A4_BAND);
    // two seconds later the next sound: the gap between is silence
    feed(a, sine(440, -12, 0.1), 2, end + 2 * RATE);
    expect(a.at(end + RATE)!.peak).toBe(-1);
  });

  it('holds at most four seconds of results after a minute of pushes with no question', () => {
    const a = new SpectrumAnalysis(RATE);
    let at = 0;
    for (let s = 0; s < 60; s++) at = feed(a, sine(440, -12, 1, 2, undefined, at), 2, at, 4800);
    expect(a.held).toBeGreaterThan(200);
    expect(a.held).toBeLessThanOrEqual(4 * 60);
  });

  it('leaves the low-frequency channel of a 5.1 ring out of the mix', () => {
    const a = new SpectrumAnalysis(RATE);
    // a loud tone on the LFE alone (channel 3 of FL FR FC LFE BL BR), a quiet one on the centre
    const lfe = sine(110, -6, 1, 6, 3);
    const centre = sine(1760, -30, 1, 6, 2);
    for (let i = 0; i < lfe.length; i++) lfe[i] = lfe[i]! + centre[i]!;
    const end = feed(a, lfe, 6, 0);
    expect(a.at(end - RATE / 4)!.peak).toBe(A6_BAND);
    const b = new SpectrumAnalysis(RATE);
    const end2 = feed(b, sine(110, -6, 1, 6, 3), 6, 0);
    expect(b.at(end2 - RATE / 4)!.peak).toBe(-1);
  });

  it('smooths by audio time, not by how often it is asked: the same pushes give the same results', () => {
    const a = new SpectrumAnalysis(RATE);
    const b = new SpectrumAnalysis(RATE);
    const pcm = sine(440, -12, 0.5);
    feed(a, pcm, 2, 0, 256);
    feed(b, pcm, 2, 0, 4000);
    expect(a.stamps()).toEqual(b.stamps());
    const last = a.stamps().at(-1)!;
    expect(Array.from(a.at(last)!.bands)).toEqual(Array.from(b.at(last)!.bands));
    // a tone's band rises over a few results and falls back more slowly once it stops
    const c = new SpectrumAnalysis(RATE);
    const end = feed(c, sine(440, -12, 0.5), 2, 0);
    feed(c, new Float32Array(RATE * 2), 2, end);
    const after = (ms: number): number => c.at(end + 4096 + (ms * RATE) / 1000)!.bands[A4_BAND]!;
    expect(after(50)).toBeLessThan(after(0));
    expect(after(50)).toBeGreaterThan(0.05);
    expect(after(800)).toBeLessThan(0.01);
  });

  it('forgets everything on clear', () => {
    const a = new SpectrumAnalysis(RATE);
    const end = feed(a, sine(440, -12, 0.5), 2, 0);
    a.clear();
    expect(a.held).toBe(0);
    expect(a.at(end)).toBeNull();
    // and starts again at any frame
    const end2 = feed(a, sine(1760, -12, 0.5), 2, 5);
    expect(a.at(end2 - 6000)!.peak).toBe(A6_BAND);
  });
});
