import { describe, expect, it } from 'vitest';
import { Control, LATENCY_UNKNOWN, RingWriter, createRing, renderQuantum, ringViews } from './ring';

function stereo(frames: number, value: number): Float32Array {
  return new Float32Array(frames * 2).fill(value);
}

function quantum(views: ReturnType<typeof ringViews>, frames = 128): { left: Float32Array; right: Float32Array } {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  renderQuantum(views, left, right);
  return { left, right };
}

describe('audio ring', () => {
  it('reads an unknown output latency as Infinity, so the audio clock holds, and a known one as published', () => {
    const views = ringViews(createRing(48_000, 0.5));
    const writer = new RingWriter(views);
    Atomics.store(views.control, Control.LatencyUs, LATENCY_UNKNOWN);
    expect(writer.latencyUs()).toBe(Infinity);
    Atomics.store(views.control, Control.LatencyUs, 77_300);
    expect(writer.latencyUs()).toBe(77_300);
  });

  it('stores capacity and sample rate in the buffer', () => {
    const views = ringViews(createRing(48_000, 0.5));
    expect(views.capacity).toBe(24_000);
    expect(views.sampleRate).toBe(48_000);
  });

  it('outputs silence and does not advance while paused', () => {
    const views = ringViews(createRing(48_000, 1));
    const writer = new RingWriter(views);
    writer.writeAt(0, stereo(256, 0.5));
    const { left } = quantum(views);
    expect(left.every((v) => v === 0)).toBe(true);
    expect(writer.readFrames()).toBe(0);
    expect(views.control[Control.Heartbeat]).toBe(1);
  });

  it('plays written frames in order while playing', () => {
    const views = ringViews(createRing(48_000, 1));
    const writer = new RingWriter(views);
    const data = new Float32Array(256);
    for (let i = 0; i < 128; i++) {
      data[i * 2] = i;
      data[i * 2 + 1] = -i;
    }
    writer.writeAt(0, data);
    writer.setPlaying(true);
    const { left, right } = quantum(views);
    expect(left[5]).toBe(5);
    expect(right[5]).toBe(-5);
    expect(writer.readFrames()).toBe(128);
    expect(writer.buffered()).toBe(0);
  });

  it('keeps advancing on underrun and counts it', () => {
    const views = ringViews(createRing(48_000, 1));
    const writer = new RingWriter(views);
    writer.writeAt(0, stereo(64, 0.25));
    writer.setPlaying(true);
    const { left } = quantum(views);
    expect(left[63]).toBe(0.25);
    expect(left[64]).toBe(0);
    expect(writer.readFrames()).toBe(128);
    expect(writer.underruns()).toBe(1);
  });

  it('does not count the silence after the end of a stream as underruns, until playback restarts', () => {
    const views = ringViews(createRing(48_000, 1));
    const writer = new RingWriter(views);
    writer.writeAt(0, stereo(64, 0.25));
    writer.setPlaying(true);
    writer.setDraining(true); // everything the stream has is written
    quantum(views);
    quantum(views);
    expect(writer.readFrames()).toBe(256); // the clock keeps running through the silence
    expect(writer.underruns()).toBe(0);
    writer.setPlaying(false);
    writer.setPlaying(true); // a seek or the next playlist: running dry counts again
    quantum(views);
    expect(writer.underruns()).toBe(1);
  });

  it('writeAt fills gaps with silence, trims overlap and late samples, and refuses when full', () => {
    const views = ringViews(createRing(1000, 1)); // capacity 1000 frames
    const writer = new RingWriter(views);
    expect(writer.writeAt(10, stereo(10, 1))).toBe(true); // gap 0..9 becomes silence
    expect(writer.writtenFrames()).toBe(20);
    expect(writer.writeAt(15, stereo(10, 2))).toBe(true); // overlap 15..19 trimmed
    expect(writer.writtenFrames()).toBe(25);
    expect(writer.writeAt(0, stereo(5, 3))).toBe(true); // entirely late: dropped
    expect(writer.writtenFrames()).toBe(25);
    expect(views.data[0]).toBe(0);
    expect(views.data[10 * 2]).toBe(1);
    expect(views.data[20 * 2]).toBe(2);
    expect(writer.writeAt(25, stereo(976, 4))).toBe(false); // would exceed capacity
    expect(writer.writtenFrames()).toBe(25);
  });

  it('continues writing at the read head after an underrun skipped past the written end', () => {
    const views = ringViews(createRing(48_000, 1));
    const writer = new RingWriter(views);
    writer.setPlaying(true);
    quantum(views); // read = 128, written = 0
    expect(writer.writeAt(100, stereo(100, 1))).toBe(true); // frames 100..127 are late
    expect(writer.writtenFrames()).toBe(200);
    const { left } = quantum(views);
    expect(left[0]).toBe(1);
  });

  it('discards buffered audio via the worklet', async () => {
    const views = ringViews(createRing(48_000, 1));
    const writer = new RingWriter(views);
    writer.writeAt(0, stereo(1000, 1));
    const done = writer.requestDiscard();
    quantum(views);
    await done;
    expect(writer.readFrames()).toBe(1000);
    expect(writer.buffered()).toBe(0);
  });

  it('discards by itself when the worklet is not running', async () => {
    const views = ringViews(createRing(48_000, 1));
    let now = 0;
    const writer = new RingWriter(views, () => (now += 60));
    writer.writeAt(0, stereo(500, 1));
    await writer.requestDiscard();
    expect(writer.readFrames()).toBe(500);
    expect(views.control[Control.DiscardRequest]).toBe(0);
  });

  it('plays frames written across the wrap-around point intact', () => {
    const views = ringViews(createRing(1000, 0.256)); // capacity 256 frames
    const writer = new RingWriter(views);
    const quantum = (): Float32Array => {
      const left = new Float32Array(128);
      renderQuantum(views, left, new Float32Array(128));
      return left;
    };
    writer.setPlaying(true);
    writer.writeAt(0, stereo(200, 0));
    quantum(); // read head at 128
    const data = new Float32Array(150 * 2);
    for (let i = 0; i < 150; i++) data[i * 2] = i + 1;
    expect(writer.writeAt(200, data)).toBe(true); // frames 200..349 → slots 200..255 then wrap to 0..93
    const first = quantum(); // frames 128..255
    expect(first[71]).toBe(0);
    expect(first[72]).toBe(1);
    expect(first[127]).toBe(56);
    const second = quantum(); // frames 256..383, read from wrapped slots 0..
    expect(second[0]).toBe(57);
    expect(second[93]).toBe(150);
    expect(second[94]).toBe(0); // past the written end: silence
  });

  it('carries 6 and 8 channels and plays each to its own output', () => {
    for (const channels of [6, 8]) {
      const views = ringViews(createRing(48_000, 0.5, channels));
      expect(views.channels).toBe(channels);
      const writer = new RingWriter(views);
      const frame = Float32Array.from({ length: channels }, (_, c) => (c + 1) / 10);
      expect(writer.writeAt(0, new Float32Array([...frame, ...frame]))).toBe(true);
      expect(writer.writtenFrames()).toBe(2);
      writer.setPlaying(true);
      const outs = Array.from({ length: channels }, () => new Float32Array(4));
      renderQuantum(views, ...outs);
      outs.forEach((o, c) => expect([...o].map((v) => Math.round(v * 10))).toEqual([c + 1, c + 1, 0, 0]));
      expect(writer.readFrames()).toBe(4);
    }
  });

  it('writes and pads in two runs across the ring\'s end, frame for frame', () => {
    const views = ringViews(createRing(1000, 0.008, 8)); // 8 frames
    const writer = new RingWriter(views);
    const frames = (from: number, n: number): Float32Array => Float32Array.from({ length: n * 8 }, (_, i) => (from + Math.floor(i / 8)) * 10 + (i % 8));
    writer.writeAt(0, frames(0, 6));
    writer.setPlaying(true);
    renderQuantum(views, ...Array.from({ length: 8 }, () => new Float32Array(6))); // read head at 6
    expect(writer.writeAt(7, frames(7, 4))).toBe(true); // a gap at 6, then slots 7, 0, 1, 2
    expect([...views.data.subarray(0, 24)]).toEqual([...frames(8, 3)]);
    expect([...views.data.subarray(48, 64)]).toEqual([...new Float32Array(8), ...frames(7, 1)]);
    renderQuantum(views, ...Array.from({ length: 8 }, () => new Float32Array(5))); // read head at 11
    views.data.fill(1);
    expect(writer.padTo(18)).toBe(18); // frames 11..17: slots 3..7, then 0 and 1
    expect([...views.data.subarray(0, 16)]).toEqual([...new Float32Array(16)]);
    expect([...views.data.subarray(16, 24)]).toEqual([...new Float32Array(8).fill(1)]);
    expect([...views.data.subarray(24, 64)]).toEqual([...new Float32Array(40)]);
  });

  it('defaults to two channels', () => {
    expect(ringViews(createRing(48_000, 0.1)).channels).toBe(2);
  });
});
