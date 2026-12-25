import { describe, expect, it } from 'vitest';
import type { PcmChunk } from '../decode/lpcm';
import { AudioWriter } from './audio-writer';
import { NightMode } from './night-mode';
import { Control, RingWriter, createRing, renderQuantum, ringViews } from './ring';

function chunk(ptsUs: number, frames: number, value: number, sampleRate = 48_000): PcmChunk {
  return { ptsUs, sampleRate, frames, channels: ['FL', 'FR'], samples: new Float32Array(frames * 2).fill(value) };
}

function setup(seconds = 1): { writer: AudioWriter; ring: RingWriter; views: ReturnType<typeof ringViews> } {
  const views = ringViews(createRing(48_000, seconds));
  const ring = new RingWriter(views);
  return { writer: new AudioWriter(ring), ring, views };
}

describe('AudioWriter', () => {
  it('places chunks by PTS relative to the start time', () => {
    const { writer, ring, views } = setup();
    writer.start(10_000_000);
    writer.enqueue(chunk(10_000_000, 240, 1));
    writer.enqueue(chunk(10_010_000, 240, 2)); // 5 ms gap → 240 frames of silence
    expect(ring.writtenFrames()).toBe(720);
    expect(views.data[239 * 2]).toBe(1);
    expect(views.data[240 * 2]).toBe(0);
    expect(views.data[480 * 2]).toBe(2);
  });

  it('drops samples before the start time (seek trimming)', () => {
    const { writer, ring, views } = setup();
    writer.start(1_000_000);
    writer.enqueue(chunk(995_000, 480, 7)); // first 240 frames precede the start
    expect(ring.writtenFrames()).toBe(240);
    expect(views.data[0]).toBe(7);
  });

  it('queues chunks while the ring is full and drains when the reader advances', () => {
    const { writer, ring, views } = setup(0.01); // 480 frames
    writer.start(0);
    writer.enqueue(chunk(0, 480, 1));
    writer.enqueue(chunk(10_000, 240, 2));
    expect(writer.queuedChunks).toBe(1);
    ring.setPlaying(true);
    renderQuantum(views, new Float32Array(128), new Float32Array(128));
    renderQuantum(views, new Float32Array(128), new Float32Array(128));
    writer.drain();
    expect(writer.queuedChunks).toBe(0);
    expect(ring.writtenFrames()).toBe(720);
  });

  it('fills silence where no audio will come, as the ring has room, after queued chunks and without trimming later audio', () => {
    const { writer, ring, views } = setup(0.01); // 480 frames
    writer.start(0);
    writer.enqueue(chunk(0, 480, 1));
    writer.enqueue(chunk(10_000, 240, 2)); // waits for room
    writer.fillSilenceTo(1_000_000);
    expect(writer.queuedChunks).toBe(1); // the queued chunk keeps its place: silence never goes ahead of it
    expect(ring.writtenFrames()).toBe(480);
    ring.setPlaying(true);
    for (let q = 0; q < 4; q++) renderQuantum(views, new Float32Array(128), new Float32Array(128));
    writer.drain();
    expect(writer.queuedChunks).toBe(0);
    expect(ring.writtenFrames()).toBe(512 + 480); // the chunk, then silence up to the ring's capacity
    expect(views.data[(700 % 480) * 2]).toBe(2);
    expect(views.data[(800 % 480) * 2]).toBe(0);
    writer.start(0);
    expect(ring.writtenFrames()).toBe(992); // start() forgets the silence target
    writer.drain();
    expect(ring.writtenFrames()).toBe(992);
  });

  it('maps media time to frames from the read head at start()', () => {
    const { writer, ring, views } = setup();
    ring.setPlaying(true);
    renderQuantum(views, new Float32Array(128), new Float32Array(128));
    writer.start(2_000_000);
    expect(writer.frameAt(2_000_000)).toBe(128);
    expect(writer.frameAt(2_001_000)).toBe(176);
  });

  it('rejects chunks at the wrong sample rate', () => {
    const { writer } = setup();
    writer.start(0);
    expect(() => writer.enqueue(chunk(0, 10, 1, 96_000))).toThrow(/sample rate/);
  });

  it('butts chunks together when their timestamps round within one frame of each other', () => {
    for (const nextPtsUs of [5_021, 4_979]) {
      const { writer, ring, views } = setup();
      writer.start(0);
      writer.enqueue(chunk(0, 240, 1)); // frames 0..239
      writer.enqueue(chunk(nextPtsUs, 240, 2)); // rounds to frame 241 or 239 — one frame off contiguous
      expect(ring.writtenFrames()).toBe(480);
      expect(views.data[240 * 2]).toBe(2); // no silent gap sample, no trimmed first sample
      expect(views.data[479 * 2]).toBe(2);
    }
  });

  it('mixes a 5.1 chunk into a stereo ring and passes it whole into a 5.1 ring', () => {
    const five: PcmChunk = { ptsUs: 0, sampleRate: 48_000, frames: 1, channels: ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'], samples: new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]) };
    const stereo = setup();
    stereo.writer.start(0);
    stereo.writer.enqueue(five);
    const norm = 1 / (1 + 2 * Math.SQRT1_2);
    expect(stereo.views.data[0]).toBeCloseTo((0.1 + 0.3 * Math.SQRT1_2 + 0.5 * Math.SQRT1_2) * norm, 6);
    const views = ringViews(createRing(48_000, 1, 6));
    const writer = new AudioWriter(new RingWriter(views));
    writer.start(0);
    writer.enqueue(five);
    expect([...views.data.subarray(0, 6)].map((v) => Math.round(v * 10) / 10)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  });

  it('puts a stereo chunk on the front pair of a 7.1 ring and leaves the rest silent', () => {
    const views = ringViews(createRing(48_000, 1, 8));
    const writer = new AudioWriter(new RingWriter(views));
    writer.start(0);
    writer.enqueue(chunk(0, 2, 0.5));
    expect([...views.data.subarray(0, 16)]).toEqual([0.5, 0.5, 0, 0, 0, 0, 0, 0, 0.5, 0.5, 0, 0, 0, 0, 0, 0]);
    const outs = Array.from({ length: 8 }, () => new Float32Array(2));
    Atomics.store(views.control, 0, 1);
    renderQuantum(views, ...outs);
    expect(outs.map((o) => o[0])).toEqual([0.5, 0.5, 0, 0, 0, 0, 0, 0]);
  });
});

describe('AudioWriter secondary audio', () => {
  const ms = (n: number): number => n * 1000;

  it('adds secondary PCM over the primary at its time, whichever came first, and writes nothing early', () => {
    const { writer, ring, views } = setup(2);
    writer.start(0);
    writer.setSecondary(true);
    writer.enqueue(chunk(0, 480, 0.25)); // 0 to 10 ms
    writer.enqueue(chunk(ms(10), 480, 0.25)); // 10 to 20 ms
    expect(ring.writtenFrames()).toBe(0); // waiting for the secondary audio over them
    expect(writer.queuedChunks).toBe(0); // and reading does not wait on that
    // mono secondary from 5 ms to 15 ms
    writer.enqueueSecondary({ ptsUs: ms(5), sampleRate: 48_000, frames: 480, channels: ['FC'], samples: new Float32Array(480).fill(0.5) });
    expect(ring.writtenFrames()).toBe(480); // the first chunk is covered to its end
    writer.enqueueSecondary({ ptsUs: ms(15), sampleRate: 48_000, frames: 480, channels: ['FC'], samples: new Float32Array(480).fill(0.5) });
    expect(ring.writtenFrames()).toBe(960);
    const centre = 0.5; // mono goes to both speakers at its own level
    expect(views.data[0]).toBeCloseTo(0.25, 5);
    expect(views.data[239 * 2]).toBeCloseTo(0.25, 5);
    expect(views.data[240 * 2]).toBeCloseTo(0.25 + centre, 5);
    expect(views.data[959 * 2 + 1]).toBeCloseTo(0.25 + centre, 5);
  });

  it('stops waiting once reading is half a second past a chunk, and at the end of reading', () => {
    const { writer, ring } = setup(2);
    writer.start(0);
    writer.setSecondary(true);
    for (let i = 0; i < 50; i++) writer.enqueue(chunk(ms(10 * i), 480, 0.1));
    expect(ring.writtenFrames()).toBe(0);
    writer.enqueue(chunk(ms(500), 480, 0.1)); // reading is now 0.5 s past the first chunk's end
    expect(ring.writtenFrames()).toBe(480);
    writer.flushHeld();
    expect(ring.writtenFrames()).toBe(480 * 51);
  });

  it('writes at once while secondary audio is off, and drops secondary PCM then', () => {
    const { writer, ring, views } = setup(2);
    writer.start(0);
    writer.enqueueSecondary({ ptsUs: 0, sampleRate: 48_000, frames: 480, channels: ['FL', 'FR'], samples: new Float32Array(960).fill(0.5) });
    writer.enqueue(chunk(0, 480, 0.25));
    expect(ring.writtenFrames()).toBe(480);
    expect(views.data[0]).toBeCloseTo(0.25, 5);
    // turned off with chunks waiting: they are written as they are
    writer.setSecondary(true);
    writer.enqueue(chunk(ms(10), 480, 0.25));
    writer.setSecondary(false);
    expect(ring.writtenFrames()).toBe(960);
  });
});

describe('AudioWriter stop', () => {
  it('drops what is queued and writes nothing until the next start', () => {
    const { writer, ring, views } = setup(0.1); // room for 4800 frames
    writer.start(0);
    for (let i = 0; i < 20; i++) writer.enqueue(chunk(i * 10_000, 480, 0.25));
    expect(ring.writtenFrames()).toBe(4800);
    expect(writer.queuedChunks).toBe(10);
    writer.stop();
    expect(writer.queuedChunks).toBe(0);
    // the output's side of a seek: the ring is empty again
    Atomics.store(views.control, Control.DiscardRequest, 1);
    renderQuantum(views, new Float32Array(128), new Float32Array(128));
    writer.drain();
    writer.enqueue(chunk(200_000, 480, 0.25));
    writer.fillSilenceTo(1_000_000);
    expect(ring.writtenFrames()).toBe(ring.readFrames());
    writer.start(500_000);
    writer.enqueue(chunk(500_000, 480, 0.25));
    expect(ring.writtenFrames()).toBe(ring.readFrames() + 480);
  });
});

describe('AudioWriter night mode', () => {
  const up = (db: number): number => 10 ** (db / 20);
  const five = (fl: number, fc: number, lfe: number, frames = 1): PcmChunk => {
    const samples = new Float32Array(frames * 6);
    for (let f = 0; f < frames; f++) samples.set([fl, 0, fc, lfe, 0, 0], f * 6);
    return { ptsUs: 0, sampleRate: 48_000, frames, channels: ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'], samples };
  };

  it('writes the same samples as before when night mode is off', () => {
    const plain = setup();
    const off = setup();
    off.writer.setNightMode(true);
    off.writer.setNightMode(false);
    for (const s of [plain, off]) {
      s.writer.start(0);
      s.writer.enqueue(five(0.3, 0.2, 0.1, 480));
      s.writer.enqueue(chunk(10_000, 480, 0.4));
    }
    expect(off.views.data.subarray(0, 1920)).toEqual(plain.views.data.subarray(0, 1920));
    const same = chunk(0, 4, 0.5);
    expect(off.writer.mixToOutput(same)).toBe(same);
  });

  it('lifts the centre into a stereo downmix', () => {
    const { writer, views } = setup();
    writer.setNightMode(true);
    writer.start(0);
    writer.enqueue(five(0, 0.01, 0));
    const norm = 1 / (1 + 2 * Math.SQRT1_2);
    expect(views.data[0]).toBeCloseTo(0.01 * Math.SQRT1_2 * norm * up(4) * up(8), 5);
  });

  it('lifts the centre and lowers the LFE when the layout already matches', () => {
    const views = ringViews(createRing(48_000, 1, 6));
    const writer = new AudioWriter(new RingWriter(views));
    writer.setNightMode(true);
    writer.start(0);
    writer.enqueue(five(0.01, 0.01, 0.01));
    expect(views.data[0]).toBeCloseTo(0.01 * up(8), 5);
    expect(views.data[2]).toBeCloseTo(0.01 * up(4) * up(8), 5);
    expect(views.data[3]).toBeCloseTo(0.01 * up(-6) * up(8), 5);
  });

  it('gives a source with no centre no lift', () => {
    const { writer, views } = setup();
    writer.setNightMode(true);
    writer.start(0);
    writer.enqueue(chunk(0, 4, 0.01));
    expect(views.data[0]).toBeCloseTo(0.01 * up(8), 5);
    expect(views.data[7]).toBeCloseTo(0.01 * up(8), 5);
  });

  it('compresses the secondary audio with the film', () => {
    const { writer, views } = setup(2);
    writer.setNightMode(true);
    writer.start(0);
    writer.setSecondary(true);
    writer.enqueue(chunk(0, 480, 0.01));
    writer.enqueueSecondary({ ptsUs: 5000, sampleRate: 48_000, frames: 240, channels: ['FC'], samples: new Float32Array(240).fill(0.9) });
    const sum = new Float32Array(960).fill(0.01);
    sum.fill(0.91, 480);
    const reference = new NightMode();
    reference.setOn(true);
    reference.reset();
    const expected = reference.process(sum, 480, ['FL', 'FR'], 48_000);
    for (const i of [0, 479, 480, 600, 959]) expect(views.data[i]).toBeCloseTo(expected[i]!, 6);
    expect(Math.max(...views.data.subarray(0, 960))).toBeLessThanOrEqual(up(-1) + 1e-6);
  });

  it('processes each chunk once, in order, when switched while chunks are queued, easing in from the next chunk written', () => {
    const { writer, ring, views } = setup(0.01); // 480 frames
    const capacity = views.data.length / 2;
    writer.start(0);
    writer.enqueue(chunk(0, 480, 0.01));
    writer.enqueue(chunk(10_000, 240, 0.01));
    writer.enqueue(chunk(15_000, 240, 0.01));
    expect(writer.queuedChunks).toBe(2);
    writer.setNightMode(true);
    ring.setPlaying(true);
    for (let i = 0; i < 4; i++) {
      renderQuantum(views, new Float32Array(128), new Float32Array(128));
      writer.drain();
    }
    expect(writer.queuedChunks).toBe(0);
    expect(ring.writtenFrames()).toBe(960);
    expect(views.data[(480 % capacity) * 2]).toBeCloseTo(0.01, 4); // no step at the switch
    const tenMsIn = 1 + 0.2 * (up(8) - 1); // a fifth of the way through the 50 ms
    expect(views.data[(959 % capacity) * 2]).toBeCloseTo(0.01 * tenMsIn, 4);
  });

  it('eases the centre lift in, and writes the decoded samples again once night mode has eased out', () => {
    const { writer, views } = setup(2);
    writer.start(0);
    const norm = 1 / (1 + 2 * Math.SQRT1_2);
    const plain = 0.01 * Math.SQRT1_2 * norm;
    const at = (n: number): PcmChunk => ({ ...five(0, 0.01, 0, 4800), ptsUs: n * 100_000 });
    writer.enqueue(at(0));
    writer.setNightMode(true);
    writer.enqueue(at(1));
    for (let f = 4800; f < 9599; f++) expect(Math.abs(views.data[(f + 1) * 2]! / views.data[f * 2]! - 1)).toBeLessThan(0.002);
    expect(views.data[9599 * 2]).toBeCloseTo(plain * up(4) * up(8), 5);
    writer.setNightMode(false);
    writer.enqueue(at(2));
    writer.enqueue(at(3));
    expect(views.data[(14400 + 100) * 2]).toBe(Math.fround(plain));
    expect(views.data[19199 * 2]).toBe(Math.fround(plain));
  });

  it('gives a mono source no lift', () => {
    const { writer, views } = setup();
    writer.setNightMode(true);
    writer.start(0);
    writer.enqueue({ ptsUs: 0, sampleRate: 48_000, frames: 4, channels: ['FC'], samples: new Float32Array(4).fill(0.01) });
    expect(views.data[0]).toBeCloseTo(0.01 * up(8), 5);
  });

  it('does not lift a chunk again that was mixed to the output before it was queued', () => {
    const views = ringViews(createRing(48_000, 1, 6));
    const writer = new AudioWriter(new RingWriter(views));
    writer.setNightMode(true);
    writer.start(0);
    const seven: PcmChunk = { ptsUs: 0, sampleRate: 48_000, frames: 1, channels: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'], samples: new Float32Array([0, 0, 0.01, 0.01, 0, 0, 0, 0]) };
    writer.enqueue(writer.mixToOutput(seven), true);
    expect(views.data[2]).toBeCloseTo(0.01 * up(4) * up(8), 5);
    expect(views.data[3]).toBeCloseTo(0.01 * up(-6) * up(8), 5);
  });

  it('resets the level at start()', () => {
    const { writer, ring, views } = setup();
    const capacity = views.data.length / 2;
    writer.setNightMode(true);
    writer.start(0);
    writer.enqueue(chunk(0, 4800, 0.9));
    ring.setPlaying(true);
    for (let i = 0; i < 40; i++) renderQuantum(views, new Float32Array(128), new Float32Array(128));
    writer.stop();
    writer.start(1_000_000);
    const at = ring.readFrames();
    writer.enqueue(chunk(1_000_000, 4, 0.01));
    expect(views.data[(at % capacity) * 2]).toBeCloseTo(0.01 * up(8), 5);
  });

  describe('tap', () => {
    function tapped(seconds = 1, channels: 2 | 6 = 2) {
      const views = ringViews(createRing(48_000, seconds, channels));
      const ring = new RingWriter(views);
      const taps: Array<{ samples: number[]; channels: number; at: number }> = [];
      const writer = new AudioWriter(ring);
      writer.setTap((pcm, ch, at) => void taps.push({ samples: Array.from(pcm), channels: ch, at }));
      return { writer, ring, views, taps };
    }

    it('is called only while set: none before, and none after it is cleared, padding included', () => {
      const { writer, taps } = tapped();
      expect(writer.hasTap).toBe(true);
      writer.setTap(null);
      expect(writer.hasTap).toBe(false);
      writer.start(0);
      writer.enqueue(chunk(0, 480, 1));
      writer.fillSilenceTo(100_000);
      expect(taps).toEqual([]);
      expect(new AudioWriter(new RingWriter(ringViews(createRing(48_000, 1)))).hasTap).toBe(false);
    });

    it('sees each chunk as the ring takes it: mixed to its channels, at its ring frame', () => {
      const { writer, taps } = tapped(1, 6);
      writer.start(0);
      writer.enqueue(chunk(0, 4, 0.5));
      writer.enqueue(chunk(1_000_000 / 48_000 * 10, 2, 0.25));
      expect(taps.map((t) => [t.channels, t.at, t.samples.length])).toEqual([[6, 0, 24], [6, 10, 12]]);
      // stereo onto 5.1: the fronts carry it
      expect(taps[0]!.samples.slice(0, 6)).toEqual([0.5, 0.5, 0, 0, 0, 0]);
    });

    it('sees nothing while the ring has no room, and the chunk once it has', () => {
      const { writer, views, taps } = tapped(0.01);
      writer.start(0);
      writer.enqueue(chunk(0, 480, 1));
      writer.enqueue(chunk(10_000, 240, 2));
      expect(taps.map((t) => t.at)).toEqual([0]);
      const left = new Float32Array(128);
      const right = new Float32Array(128);
      Atomics.store(views.control, Control.Playing, 1);
      for (let i = 0; i < 2; i++) renderQuantum(views, left, right);
      writer.drain();
      expect(taps.map((t) => t.at)).toEqual([0, 480]);
    });

    it('sees the silence padded after the last chunk as zeros at their frames', () => {
      const { writer, taps } = tapped();
      writer.start(0);
      writer.enqueue(chunk(0, 480, 1));
      writer.fillSilenceTo(200_000);
      const padded = taps.slice(1);
      expect(padded[0]!.at).toBe(480);
      expect(padded.reduce((n, t) => n + t.samples.length / 2, 0)).toBe(9600 - 480);
      expect(padded.every((t) => t.samples.every((v) => v === 0))).toBe(true);
    });
  });
});
