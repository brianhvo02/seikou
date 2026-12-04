// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { Resampler } from './resampler';
import type { PcmChunk } from './lpcm';

function tone(rate: number, frames: number, hz: number, ptsUs = 0, from = 0): PcmChunk {
  const stereo = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = hz === 0 ? 0.5 : 0.5 * Math.sin((2 * Math.PI * hz * (i + from)) / rate);
    stereo[i * 2] = v;
    stereo[i * 2 + 1] = -v;
  }
  return { ptsUs, sampleRate: rate, frames, channels: ['FL', 'FR'], samples: stereo };
}

function measure(samples: Float32Array, skipFrames: number, rate: number): { rms: number; hz: number } {
  let sum = 0;
  let n = 0;
  let crossings = 0;
  for (let i = skipFrames * 2; i < samples.length; i += 2) {
    sum += samples[i] * samples[i];
    if (i > skipFrames * 2 && samples[i - 2] < 0 && samples[i] >= 0) crossings++;
    n++;
  }
  return { rms: Math.sqrt(sum / n), hz: (crossings * rate) / n };
}

describe('Resampler', () => {
  it('turns one second of 44.1 kHz into one second of 48 kHz, keeping DC', () => {
    const out = new Resampler(44_100).process(tone(44_100, 44_100, 0));
    expect(out.sampleRate).toBe(48_000);
    expect(out.frames).toBe(48_000);
    expect(out.channels).toEqual(['FL', 'FR']);
    expect(out.samples[30_000 * 2]).toBeCloseTo(0.5, 3);
    expect(out.samples[30_000 * 2 + 1]).toBeCloseTo(-0.5, 3);
  });

  it('keeps a 1 kHz tone at its pitch and level, and a 19 kHz tone within 1 dB', () => {
    const low = measure(new Resampler(44_100).process(tone(44_100, 44_100, 1000)).samples, 400, 48_000);
    expect(low.rms).toBeCloseTo(0.5 / Math.SQRT2, 3);
    expect(low.hz).toBeGreaterThan(995);
    expect(low.hz).toBeLessThan(1005);
    const high = measure(new Resampler(44_100).process(tone(44_100, 44_100, 19_000)).samples, 400, 48_000);
    expect(high.rms).toBeGreaterThan((0.5 / Math.SQRT2) * 0.89);
  });

  it('gives the same samples when the input arrives in pieces, with each piece timed', () => {
    const whole = new Resampler(44_100).process(tone(44_100, 4608, 440));
    const r = new Resampler(44_100);
    const parts: number[] = [];
    let at = 0;
    let frames = 0;
    for (const n of [1152, 1, 1151, 2304]) {
      const out = r.process(tone(44_100, n, 440, (at * 1e6) / 44_100, at));
      // a piece's time is where its first output sample lies on the input's clock
      expect(out.ptsUs).toBeCloseTo((frames * 1e6) / 48_000, 3);
      parts.push(...out.samples);
      frames += out.frames;
      at += n;
    }
    expect(parts).toEqual([...whole.samples]);
    expect(frames).toBe(Math.ceil((4608 * 160) / 147));
  });

  it('resamples 32 kHz, and starts afresh after reset()', () => {
    const r = new Resampler(32_000);
    const first = r.process(tone(32_000, 3200, 440));
    expect(first).toMatchObject({ sampleRate: 48_000, frames: 4800 });
    r.reset();
    expect([...r.process(tone(32_000, 3200, 440)).samples]).toEqual([...first.samples]);
  });

  it('refuses a rate it was not made for', () => {
    expect(() => new Resampler(44_100).process(tone(32_000, 10, 0))).toThrow(RangeError);
  });
});
