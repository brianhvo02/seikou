// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { FieldFlags } from '@seikou/engine/deinterlace/field-input';
import {
  evenTimestamps, FILM_FRAME_US, NTSC_FRAME_US, orderFlags, progressiveFrames, SIM_COMB_HIGH, simMetrics, telecine, videoFrames, type SimFrame,
} from '@seikou/engine/deinterlace/metric-sequences';
import { DEINTERLACE_RING, InterlacedFeed, keptPlanes, MAX_WAITING, nativeBackend, REORDER, type FeedDeps } from './deinterlace';
import { countsFor, fakeNatives, FAKE_PIXELS, type FakeNatives } from './fake-natives';

const TFF = orderFlags('tff');

/** Lets what waits on promises run. */
const turns = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The times of the calls named `name`, in order. */
const times = (fake: FakeNatives, name: 'vtBind' | 'vtForget'): number[] =>
  fake.deinterlace.calls.filter((c) => c.startsWith(`${name} `)).map((c) => Number(c.split(' ')[name === 'vtBind' ? 2 : 1]));

const steps = (shown: readonly { readonly us: number }[]): number[] => shown.slice(1).map((p, i) => p.us - shown[i]!.us);

function feed(over: Partial<FeedDeps> = {}) {
  const fake = fakeNatives(fetch);
  const d = fake.deinterlace;
  const f = new InterlacedFeed({ native: fake.natives, frameDurationUs: NTSC_FRAME_US, nowMs: fake.natives.now, log: fake.natives.log, ...over });
  /** A unit, given to the app and to the feed as the decoder does. */
  const unit = (us: number, flags: FieldFlags = TFF): void => {
    fake.natives.vtKeep(new Uint8Array(1), us, false);
    f.add(us, flags, 'bt709');
  };
  /** Pumps until nothing more comes of it; what a promise found out in one round is acted on in the next. */
  const pumpAll = async (): Promise<void> => {
    for (let quiet = 0; quiet < 2; ) {
      const before = d.calls.length;
      f.pump();
      await turns();
      quiet = d.calls.length === before ? quiet + 1 : 0;
    }
  };
  /** The app measures `frames`, whose units come one after another, as fast as there are slots for them. */
  const simulate = async (frames: readonly SimFrame[]): Promise<void> => {
    const metrics = simMetrics(frames);
    d.counts = (_, cur) => countsFor(metrics[d.indexOf(cur)]!, FAKE_PIXELS);
    for (const us of evenTimestamps(frames.length)) {
      while (f.waiting > 0) {
        f.pump();
        await turns();
      }
      unit(us);
    }
  };
  /** Ends the stream, and waits until its pictures are out. */
  const end = async (): Promise<void> => {
    const done = f.flush();
    await pumpAll();
    await done;
  };
  return { fake, d, f, unit, pumpAll, simulate, end };
}

describe('nativeBackend', () => {
  const setUp = () => {
    const fake = fakeNatives(fetch);
    return { d: fake.deinterlace, backend: nativeBackend(fake.natives) };
  };

  it('binds the picture of a time, and measures with what the stream has', async () => {
    const { d, backend } = setUp();
    backend.upload(3, keptPlanes(500, 'bt709'));
    const m = simMetrics(videoFrames(0, 3))[1]!;
    const asked = backend.measure(null, 2, 3, 'tff');
    expect(d.calls).toEqual(['vtBind 3 500', 'vtMeasure 1 2 2 3']);
    backend.settle([[9, countsFor(m, 100), 100], [1, countsFor(m, 100), 100]]);
    const got = await asked;
    expect(got.combWoven).toBeCloseTo(SIM_COMB_HIGH, 3);
    expect(got.combMatchPrev).toBe(got.combWoven);
    expect(got.diffPrev).toBe(1);
    void backend.measure(1, 2, null, 'tff');
    expect(d.calls.at(-1)).toBe('vtMeasure 2 1 2 2');
  });

  it('rejects a measurement that failed, and those the app has dropped', async () => {
    const { backend } = setUp();
    const failed = backend.measure(1, 2, 3, 'tff');
    backend.settle([[1, null, 0]]);
    await expect(failed).rejects.toThrow('measure');
    const dropped = backend.measure(1, 2, 3, 'tff');
    backend.abandon('reset');
    await expect(dropped).rejects.toThrow('reset');
    backend.settle([[2, new Uint32Array(10), 100]]);
  });

  it('draws the rows or the field the engine’s plan names', () => {
    const { d, backend } = setUp();
    const slots = { prev: 1, cur: 2, next: 3 };
    const one = backend.render({ kind: 'match', with: 'next' }, slots, 'tff', 'bt709', false);
    expect(d.calls.at(-1)).toBe('vtDrawRows 3 2');
    expect(backend.render({ kind: 'interpolate', field: 'bottom' }, slots, 'tff', 'bt709', true)).toBe(one);
    expect(d.calls.at(-1)).toBe('vtDrawField 1 2 3 1 0 false true');
    expect(backend.gpuMs).toBeNull();
  });
});

describe('InterlacedFeed', () => {
  it('binds pictures in time order whatever order their units came in', async () => {
    const { fake, unit, pumpAll } = feed();
    const at = evenTimestamps(31);
    const decode = [0, ...Array.from({ length: 10 }, (_, k) => [3 * k + 3, 3 * k + 1, 3 * k + 2]).flat()].slice(0, 30);
    for (const i of decode) {
      unit(at[i]!);
      await pumpAll();
    }
    const sorted = decode.map((i) => at[i]!).sort((a, b) => a - b);
    expect(times(fake, 'vtBind')).toEqual(sorted.slice(0, 30 - REORDER));
  });

  it('gives up a unit earlier than one already entered', async () => {
    const { fake, unit, pumpAll, end } = feed();
    const at = evenTimestamps(12);
    const rest = at.filter((_, i) => i !== 1);
    for (const us of rest) unit(us);
    await pumpAll();
    unit(at[1]!);
    expect(times(fake, 'vtForget')).toEqual([at[1]]);
    await end();
    expect(times(fake, 'vtBind')).toEqual(rest);
  });

  it('draws and shows a picture as soon as it is decided, then lets its slots go', async () => {
    const { d, simulate, end, unit } = feed();
    await simulate(videoFrames(0, 20));
    await end();
    const drawing = d.calls.filter((c) => /^vt(Draw|Show)/.test(c));
    expect(drawing).toHaveLength(80);
    expect(drawing.every((c, i) => c.startsWith(i % 2 === 0 ? 'vtDraw' : 'vtShow'))).toBe(true);
    // every slot is free again: with no answer coming, a whole ring of pictures is bound
    d.answering = false;
    d.calls.length = 0;
    d.counts = () => new Uint32Array(10);
    for (const us of evenTimestamps(DEINTERLACE_RING + REORDER + 3, NTSC_FRAME_US, 1e6)) unit(us);
    expect(d.calls.filter((c) => c.startsWith('vtBind'))).toHaveLength(DEINTERLACE_RING);
  });

  it('shows two pictures a frame for video, half a frame apart', async () => {
    const { fake, d, simulate, end } = feed();
    await simulate(videoFrames(0, 40));
    await end();
    expect(d.shown).toHaveLength(80);
    // the units' times are whole microseconds, so a step may be one off
    expect(steps(d.shown).every((s) => Math.abs(s - NTSC_FRAME_US / 2) <= 1)).toBe(true);
    expect(d.shown.every((p) => p.drawn.startsWith('vtDrawField') && p.drawn.endsWith('false'))).toBe(true);
    expect(fake.logged).toEqual(['deinterlace: video, top field first']);
  });

  it('shows film at its own 24 pictures a second, by rows', async () => {
    const { fake, d, simulate, end } = feed();
    await simulate(telecine(0, 60));
    await end();
    const locked = d.shown.slice(-40);
    expect(steps(locked).every((s) => Math.abs(s - FILM_FRAME_US) <= 1)).toBe(true);
    expect(locked.every((p) => p.drawn.startsWith('vtDrawRows'))).toBe(true);
    expect(fake.logged.at(-1)).toBe('deinterlace: film, top field first');
  });

  it('makes every frame pictures when the stream ends, and a single frame too', async () => {
    const { d, f, unit, end } = feed();
    unit(5e6);
    await end();
    expect(d.shown.length).toBeGreaterThanOrEqual(1);
    expect(d.shown[0]!.us).toBe(5e6);
    // the next stream may start earlier
    unit(1e6);
    await end();
    expect(d.shown.at(-1)!.us).toBeLessThan(2e6);
    await end();
    expect(f.failure).toBeNull();
  });

  it('keeps units that find the ring full, and pushes them when a slot is free', async () => {
    const { fake, d, unit, pumpAll } = feed();
    const at = evenTimestamps(REORDER + DEINTERLACE_RING + 3);
    d.answering = false;
    for (const us of at) unit(us);
    await pumpAll();
    expect(times(fake, 'vtBind')).toEqual(at.slice(0, DEINTERLACE_RING));
    d.answering = true;
    await pumpAll();
    expect(times(fake, 'vtBind')).toEqual(at.slice(0, DEINTERLACE_RING + 3));
  });

  it('counts the units that wait for a slot, and gives up when they become too many', async () => {
    const { d, f, unit, pumpAll } = feed();
    d.answering = false;
    const at = evenTimestamps(REORDER + DEINTERLACE_RING + MAX_WAITING + 1);
    for (const us of at.slice(0, REORDER + DEINTERLACE_RING)) unit(us);
    expect(f.waiting).toBe(0);
    for (const us of at.slice(REORDER + DEINTERLACE_RING, -1)) unit(us);
    await pumpAll();
    expect(f.waiting).toBe(MAX_WAITING);
    expect(f.failure).toBeNull();
    unit(at.at(-1)!);
    expect(f.failure).toBe('pictures are not drawn as fast as they come');
    expect(f.waiting).toBe(0);
    expect(d.calls.at(-1)).toBe('vtDeinterlaceReset');
  });

  it('ends a stream after the units that waited for a slot', async () => {
    const { d, f, unit, pumpAll } = feed();
    const at = evenTimestamps(30);
    d.answering = false;
    for (const us of at) unit(us);
    let ended = false;
    const done = f.flush().then(() => void (ended = true));
    await pumpAll();
    expect(ended).toBe(false);
    d.answering = true;
    await pumpAll();
    await done;
    const shown = d.shown.map((p) => p.us);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
    expect(at.every((us) => shown.includes(us))).toBe(true);
  });

  it('shows nothing from before a seek', async () => {
    const { d, f, unit, pumpAll } = feed();
    d.answering = false;
    for (const us of evenTimestamps(4)) unit(us);
    let ended = 0;
    // one end the deinterlacer has begun, and one still behind units that wait for a slot
    void f.flush().then(() => ended++);
    for (const us of evenTimestamps(20, NTSC_FRAME_US, 1e6)) unit(us);
    void f.flush().then(() => ended++);
    await pumpAll();
    expect(ended).toBe(0);
    f.reset();
    await turns();
    expect(ended).toBe(2);
    d.answering = true;
    await pumpAll();
    expect(d.shown).toEqual([]);
    expect(d.calls.at(-1)).toBe('vtDeinterlaceReset');
    expect(f.failure).toBeNull();
  });

  it('stops once when the app fails, and says why', async () => {
    const { fake, d, f, unit, pumpAll } = feed();
    for (const us of evenTimestamps(20)) unit(us);
    let ended = false;
    void f.flush().then(() => void (ended = true));
    d.failure = 'no picture for 5';
    // the measurements answered with the failure must not draw what the app has dropped
    f.pump();
    await turns();
    expect(f.failure).toBe('no picture for 5');
    expect(ended).toBe(true);
    expect(d.calls.at(-1)).toBe('vtDeinterlaceReset');
    d.failure = 'again';
    await pumpAll();
    const calls = d.calls.length;
    f.add(9e6, TFF, 'bt709');
    await f.flush();
    f.reset();
    expect(d.calls).toHaveLength(calls);
    expect(fake.logged.filter((l) => l.startsWith('Deinterlacing off'))).toEqual(['Deinterlacing off for this stream: no picture for 5']);
  });

  it('asks for the stream’s rate when it stops before it has asked for any', async () => {
    const early = feed();
    for (const us of evenTimestamps(12)) early.unit(us);
    early.d.failure = 'no picture for 5';
    early.f.pump();
    expect(early.d.rates).toEqual([expect.closeTo(59.94, 2)]);
    const late = feed();
    await late.simulate(telecine(0, 80));
    late.d.failure = 'no picture for 5';
    late.f.pump();
    expect(late.f.failure).toBe('no picture for 5');
    expect(late.d.rates).toEqual([expect.closeTo(23.976, 2)]);
  });

  it('stops when a measurement fails', async () => {
    const { fake, d, f, unit, pumpAll } = feed();
    d.counts = () => null;
    for (const us of evenTimestamps(12)) unit(us);
    let ended = false;
    void f.flush().then(() => void (ended = true));
    await pumpAll();
    expect(f.failure).toContain('measure');
    expect(ended).toBe(true);
    expect(d.shown).toEqual([]);
    expect(fake.logged.filter((l) => l.startsWith('Deinterlacing off'))).toHaveLength(1);
  });

  it('asks the television for the rate once thirty pictures are evenly spaced', async () => {
    const { d, simulate, end } = feed();
    await simulate(videoFrames(0, 40));
    await end();
    expect(d.rates).toEqual([expect.closeTo(59.94, 2)]);
    const before = d.calls.slice(0, d.calls.findIndex((c) => c.startsWith('vtRate')));
    // thirty steps lie between thirty-one pictures
    expect(before.filter((c) => c.startsWith('vtShow'))).toHaveLength(31);
  });

  it('asks for film’s rate, not the rate of the frames that went out before the lock', async () => {
    const { d, simulate, end } = feed();
    await simulate(telecine(0, 80));
    await end();
    expect(d.rates).toEqual([expect.closeTo(23.976, 2)]);
  });

  it('asks for the field rate where pictures come one a frame', async () => {
    const { d, simulate, end } = feed();
    await simulate(progressiveFrames(0, 40));
    await end();
    expect(d.rates).toEqual([expect.closeTo(59.94, 2)]);
  });

  it('asks for 50 pictures a second for a progressive film in a stream of 50 fields', async () => {
    const { d, unit, end, pumpAll } = feed({ frameDurationUs: 40_000 });
    d.counts = () => new Uint32Array(10);
    for (const us of evenTimestamps(40, 40_000)) {
      unit(us);
      await pumpAll();
    }
    await end();
    expect(d.rates).toEqual([50]);
  });

  it('asks for film’s rate where the stream’s own frames are film’s', async () => {
    const { d, unit, end, pumpAll } = feed({ frameDurationUs: FILM_FRAME_US });
    d.counts = () => new Uint32Array(10);
    for (const us of evenTimestamps(40, FILM_FRAME_US)) {
      unit(us);
      await pumpAll();
    }
    await end();
    expect(d.rates).toEqual([expect.closeTo(23.976, 2)]);
  });

  it('asks for nothing new when live video stands still for longer than ten seconds, and moves again', async () => {
    const { d, simulate, end } = feed();
    await simulate([...videoFrames(0, 60), ...progressiveFrames(0, 330), ...videoFrames(10_000, 330)]);
    await end();
    expect(d.shown.length).toBeLessThan(2 * 720 - 300);
    expect(d.rates).toEqual([expect.closeTo(59.94, 2)]);
  });

  it('asks for another rate only after ten seconds of it', async () => {
    const inserts = feed();
    await inserts.simulate([...telecine(0, 480), ...videoFrames(10_000, 150), ...telecine(480, 480)]);
    await inserts.end();
    expect(inserts.d.rates).toEqual([expect.closeTo(23.976, 2)]);
    const credits = feed();
    await credits.simulate([...telecine(0, 480), ...videoFrames(10_000, 360)]);
    await credits.end();
    expect(credits.d.rates).toEqual([expect.closeTo(23.976, 2), expect.closeTo(59.94, 2)]);
    // a black that lasts passes for progressive
    const black = feed();
    await black.simulate([...progressiveFrames(0, 60), ...telecine(0, 480)]);
    await black.end();
    expect(black.d.rates).toEqual([expect.closeTo(59.94, 2), expect.closeTo(23.976, 2)]);
  });

  it('keeps the rate asked across a seek', async () => {
    const { d, f, simulate, end } = feed();
    await simulate(videoFrames(0, 40));
    await end();
    f.reset();
    await simulate(videoFrames(0, 40));
    await end();
    expect(d.shown).toHaveLength(160);
    expect(d.rates).toHaveLength(1);
  });

  describe('under load', () => {
    /** Live footage played for as long as a test asks, a unit a frame and a tick of the app's loop every 16 ms. */
    function playing() {
      const all = feed();
      const { fake, d, f, unit } = all;
      const video = countsFor(simMetrics(videoFrames(0, 3))[1]!, FAKE_PIXELS);
      d.counts = () => video;
      let ms = 0;
      let units = 0;
      /** `late` says how late the pictures are so many seconds into the run, in microseconds; without it they stay as they are. */
      const run = async (seconds: number, isPlaying = true, late?: (s: number) => number): Promise<void> => {
        const from = ms;
        for (const until = ms + seconds * 1000; ms < until; ms += 16) {
          fake.advance(16);
          if (late) d.lateUs = late((ms - from) / 1000);
          while (units * NTSC_FRAME_US <= ms * 1000) unit(Math.round(units++ * NTSC_FRAME_US));
          f.pump();
          await turns();
          f.tick(isPlaying);
        }
      };
      return { ...all, run };
    }

    it('draws fields the cheap way once pictures keep coming late', async () => {
      const { d, f, run } = playing();
      d.lateUs = 100_000;
      await run(4);
      expect(f.stats).toMatchObject({ fallback: true, frameRate: false });
      d.calls.length = 0;
      await run(0.5);
      const drawn = d.calls.filter((c) => c.startsWith('vtDrawField'));
      expect(drawn.length).toBeGreaterThan(20);
      expect(drawn.every((c) => c.endsWith('true'))).toBe(true);
    });

    it('goes to a picture a frame when that is not enough, and back at the viewer’s seek', async () => {
      const { d, f, run } = playing();
      d.lateUs = 100_000;
      await run(16);
      expect(f.stats).toMatchObject({ fallback: true, frameRate: true });
      const whole = d.shown.slice(-20);
      expect(steps(whole).every((s) => Math.abs(s - NTSC_FRAME_US) <= 1)).toBe(true);
      f.userSeek();
      expect(f.stats).toMatchObject({ fallback: true, frameRate: false });
      d.lateUs = 0;
      await run(1);
      expect(steps(d.shown.slice(-20)).every((s) => Math.abs(s - NTSC_FRAME_US / 2) <= 1)).toBe(true);
    });

    it('does not count pictures a few milliseconds late, or anything while paused', async () => {
      const slightly = playing();
      slightly.d.lateUs = 5_000;
      await slightly.run(20);
      expect(slightly.f.stats.fallback).toBe(false);
      const paused = playing();
      paused.d.lateUs = 100_000;
      await paused.run(20, false);
      expect(paused.f.stats.fallback).toBe(false);
    });

    it('gives up when the pictures are seconds behind and stay so, whatever they were drawn like', async () => {
      const { fake, d, f, run } = playing();
      await run(2);
      // drawn at half the speed they come at: two seconds late after four
      const falling = (s: number): number => s * 500_000;
      await run(4.5, true, falling);
      expect(f.failure).toBeNull();
      await run(1, true, (s) => falling(4.5 + s));
      expect(f.failure).toBe('the pictures are too late, and do not catch up');
      expect(f.stats.frameRate).toBe(false);
      expect(fake.logged.at(-1)).toBe('Deinterlacing off for this stream: the pictures are too late, and do not catch up');
      expect(d.calls).toContain('vtDeinterlaceReset');
      const steady = playing();
      await steady.run(1.5, true, () => 2_500_000);
      expect(steady.f.failure).not.toBeNull();
    });

    it('waits for pictures that catch up, as those before a seek’s target do', async () => {
      const { f, run } = playing();
      await run(2);
      f.reset();
      await run(8, true, (s) => Math.max(0, 6e6 - s * 1e6));
      expect(f.failure).toBeNull();
    });

    it('is not put off by a few late pictures, a pause, or a script that stood still', async () => {
      const { fake, d, f, run } = playing();
      await run(20, true, (s) => (s % 2 < 0.8 ? 3e6 : 0));
      expect(f.failure).toBeNull();
      for (let i = 0; i < 4; i++) {
        await run(0.8, true, () => 3e6);
        await run(0.1, false);
      }
      expect(f.failure).toBeNull();
      await run(0.5, true, () => 3e6);
      fake.advance(5000);
      await run(0.2, true, () => 8e6);
      expect(f.failure).toBeNull();
      // it has caught up
      await run(1, true, () => 0);
      expect(f.failure).toBeNull();
      expect(d.shown.length).toBeGreaterThan(100);
    });

    it('starts counting again after a seek', async () => {
      const { d, f, run } = playing();
      d.lateUs = 100_000;
      await run(2.5);
      f.reset();
      await run(2.5);
      expect(f.stats.fallback).toBe(false);
      await run(1);
      expect(f.stats.fallback).toBe(true);
    });

    it('counts the picture furthest behind of those told of between two ticks', () => {
      const { fake, f } = feed();
      let late = 0;
      fake.natives.vtDeinterlaceTake = () => [[], '', 1, late];
      for (let t = 0; t < 4000; t += 16) {
        fake.advance(16);
        for (late of [100_000, 0]) f.pump();
        f.tick(true);
      }
      expect(f.stats.fallback).toBe(true);
    });
  });
});
