// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Control, createRing, ringViews } from '@seikou/engine/audio/ring';
import { createGraphicsPlane, GraphicsPlaneReader, GraphicsPlaneWriter } from '@seikou/bdj/graphics-plane';
import { OverlayPlane } from '@seikou/pg';
import type { FrameMetrics } from '@seikou/engine/deinterlace/cadence';
import { metricsFromCounts } from '@seikou/engine/deinterlace/gl-backend';
import { evenTimestamps, simMetrics, telecine, videoFrames } from '@seikou/engine/deinterlace/metric-sequences';
import { DEINTERLACE_DELAY } from './deinterlace';
import type { PlayerNatives } from './engine-host';
import { BdjPlaneView, OverlayColours, hevcIsPq, EngineTimers, HttpBridge, JavaWorkers, copyOverlay, hardwareVideo, pushFromRing, type NativeVideo, type NetAnswer } from './engine-parts';
import { countsFor, fakeNatives, FAKE_PIXELS, type FakeNatives } from './fake-natives';
import { recordedUnits, type RecordedUnit } from './unit-harness';

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('EngineTimers', () => {
  it('runs what is due on the clock it is given, and says how long the next one has', () => {
    let now = 0;
    const timers = new EngineTimers(() => now);
    const ran: string[] = [];
    timers.set(() => ran.push('a'), 100);
    const b = timers.set(() => ran.push('b'), 50);
    timers.set(() => ran.push('c'), 200);
    timers.clear(b);
    expect(timers.nextMs()).toBe(100);
    now = 150;
    timers.runDue();
    expect(ran).toEqual(['a']);
    expect(timers.nextMs()).toBe(50);
    now = 200;
    timers.runDue();
    expect(ran).toEqual(['a', 'c']);
    expect(timers.nextMs()).toBe(-1);
  });

  it('repeats an interval until it is cleared, and never runs a timer cleared by one due with it', () => {
    let now = 0;
    const timers = new EngineTimers(() => now);
    let ticks = 0;
    let late = false;
    const every = timers.every(() => void ticks++, 10);
    let doomed = 0;
    timers.set(() => timers.clear(doomed), 10);
    doomed = timers.set(() => void (late = true), 10);
    for (now = 10; now <= 30; now += 10) timers.runDue();
    timers.clear(every);
    now = 50;
    timers.runDue();
    expect(ticks).toBe(3);
    expect(late).toBe(false);
  });

  it('runs the turns queued before a turn, and says whether more have come', () => {
    const timers = new EngineTimers(() => 0);
    const ran: number[] = [];
    timers.soon(() => {
      ran.push(1);
      timers.soon(() => ran.push(2));
    });
    expect(timers.turn()).toBe(true);
    expect(ran).toEqual([1]);
    expect(timers.turn()).toBe(false);
    expect(ran).toEqual([1, 2]);
  });
});

describe('HttpBridge', () => {
  function setUp() {
    const started: unknown[][] = [];
    const cancelled: number[] = [];
    const answers: NetAnswer[] = [];
    const http = new HttpBridge({ netStart: (...a) => void started.push(a), netCancel: (id) => void cancelled.push(id), netTake: () => answers.splice(0) });
    return { http, started, cancelled, answers };
  }
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('hands a request over with its method and headers, however they are given', () => {
    const { http, started } = setUp();
    void http.fetch('https://nas.invalid/a', { headers: { Range: 'bytes=0-9' } });
    void http.fetch(new URL('https://nas.invalid/b'), { method: 'PUT', headers: new Headers({ authorization: 'Bearer x', 'Content-Type': 'application/json' }), body: '{}' });
    expect(started).toEqual([
      [1, 'https://nas.invalid/a', 'bytes=0-9', '', '', 'GET', ''],
      [2, 'https://nas.invalid/b', '', 'Bearer x', '{}', 'PUT', 'application/json'],
    ]);
  });

  it('refuses a body it cannot send, and asks for nothing', async () => {
    const { http, started } = setUp();
    for (const body of [new Uint8Array([1, 2]), new Blob(['x']), new URLSearchParams('a=1')]) {
      await expect(http.fetch('https://nas.invalid/a', { method: 'PUT', body })).rejects.toThrow(TypeError);
    }
    expect(started).toEqual([]);
    void http.fetch('https://nas.invalid/a', { method: 'POST', body: null });
    expect(started).toEqual([[1, 'https://nas.invalid/a', '', '', '', 'POST', '']]);
  });

  it('answers with the status, the wait and the bytes, readable again from a clone', async () => {
    const { http, answers } = setUp();
    const asked = http.fetch('https://nas.invalid/a');
    answers.push([1, 503, bytes('{"error":"retry"}'), '2']);
    http.pump();
    const res = await asked;
    expect([res.status, res.ok, res.headers.get('retry-after'), res.headers.has('Retry-After'), res.headers.get('Content-Type')]).toEqual([503, false, '2', true, null]);
    expect(await res.clone().json()).toEqual({ error: 'retry' });
    expect(await res.text()).toBe('{"error":"retry"}');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes('{"error":"retry"}'));
  });

  it('rejects as fetch does when the network fails, and when it is aborted', async () => {
    const { http, answers, cancelled, started } = setUp();
    const lost = http.fetch('https://nas.invalid/a');
    answers.push([1, 0, new Uint8Array(0), '']);
    http.pump();
    await expect(lost).rejects.toThrow(TypeError);
    const stop = new AbortController();
    const stopped = http.fetch('https://nas.invalid/b', { signal: stop.signal });
    stop.abort(new Error('left'));
    await expect(stopped).rejects.toThrow('left');
    expect(cancelled).toEqual([2]);
    await expect(http.fetch('https://nas.invalid/c', { signal: stop.signal })).rejects.toThrow('left');
    expect(started).toHaveLength(2);
  });
});

describe('hardwareVideo', () => {
  it('sends every unit to the decoder, tells of the first picture at once and of the rest twelve later', async () => {
    const calls: string[] = [];
    const out: number[] = [];
    const api = hardwareVideo({
      vtDecode: (_, us, key, hevc) => void calls.push(`${us}${key ? ' key' : ''}${hevc ? ' hevc' : ''}`),
      vtFlush: () => void calls.push('flush'),
      vtDrain: () => void calls.push('drain'),
    });
    const decoder = api.create({ output: (f) => void out.push(f.timestamp), error: () => {} });
    decoder.configure({ codec: 'hvc1.2.4.L153' });
    for (let i = 0; i < 14; i++) decoder.decode(api.makeChunk({ type: i === 0 ? 'key' : 'delta', timestamp: i, data: new Uint8Array(1) }));
    expect(calls.slice(0, 3)).toEqual(['flush', '0 key hevc', '1 hevc']);
    expect(out).toEqual([0, 1]);
    await decoder.flush();
    expect(out).toHaveLength(14);
    expect(calls.at(-1)).toBe('drain');
    decoder.reset();
    expect(calls.at(-1)).toBe('flush');
    expect(await api.isConfigSupported({ codec: 'avc1.640028' })).toMatchObject({ supported: true });
  });
});

/** Every native call of a decoder's life over `units`, by name and arguments; bytes by their hash. */
async function nativeCalls(units: readonly RecordedUnit[], make: (native: PlayerNatives) => NativeVideo): Promise<string[]> {
  const calls: string[] = [];
  const said = (arg: unknown): string => (arg instanceof Uint8Array ? createHash('sha256').update(arg).digest('hex') : String(arg));
  const recorder = new Proxy({} as PlayerNatives, {
    get: (_, name) => (...args: unknown[]) => {
      calls.push([String(name), ...args.map(said)].join(' '));
      return name === 'vtCanDeinterlace' ? true : name === 'vtDeinterlaceTake' ? [[], '', 0, 0] : undefined;
    },
  });
  const api = make(recorder);
  const decoder = api.create({ output: () => {}, error: () => {} });
  const codec = units[0]!.hevc ? 'hvc1.2.4.L153' : 'avc1.640029';
  const feed = (some: readonly RecordedUnit[]): void => {
    for (const { data, us, key } of some) {
      decoder.decode(api.makeChunk({ type: key ? 'key' : 'delta', timestamp: us, data }));
      api.pump?.();
    }
  };
  decoder.configure({ codec });
  feed(units);
  decoder.reset();
  decoder.configure({ codec });
  feed(units.slice(0, 8));
  await decoder.flush();
  decoder.close();
  api.pump?.();
  return calls;
}

describe('hardwareVideo with the app’s deinterlacer', () => {
  it('gives a progressive stream and an HEVC stream to the app exactly as before', async () => {
    const before: string[] = [];
    for (const [disc, playlist] of [['disc1', '00000'], ['disc-hevc-sdr', '00000']] as const) {
      const units = await recordedUnits(disc, playlist, 40);
      const without = await nativeCalls(units, (n) => hardwareVideo(n, 2));
      expect(await nativeCalls(units, (n) => hardwareVideo(n, 2, { native: n, nowMs: () => 0, log: () => {} }))).toEqual(without);
      before.push(`${without.length} ${createHash('sha256').update(without.join('\n')).digest('hex')}`);
    }
    // recorded from the decoder as it was before it knew of interlaced streams
    expect(before).toEqual([
      '51 9e6a91884d141ac05ae139b34cbd72d13f11a14e0e88f79c5f09f5647f5e78ec',
      '51 3597cacf7fe8ae1f855e6663262b9b717e1149ec641b1f007d9565550ff2255e',
    ]);
  });

  /** A decoder two pictures behind over the app in memory, set to H.264. */
  function play(over: { can?: boolean } = {}) {
    const fake = fakeNatives(fetch);
    const d = fake.deinterlace;
    d.can = over.can ?? true;
    /** The app's calls that end or drop a stream, among the deinterlacer's. */
    const { vtFlush, vtDrain } = fake.natives;
    fake.natives.vtFlush = () => (void d.calls.push('vtFlush'), vtFlush());
    fake.natives.vtDrain = () => (void d.calls.push('vtDrain'), vtDrain());
    const video = metricsOf(videoFrames(0, 200));
    d.counts = (_, cur) => video[d.indexOf(cur)]!;
    const out: number[] = [];
    const api = hardwareVideo(fake.natives, 2, { native: fake.natives, nowMs: fake.natives.now, log: fake.natives.log });
    const decoder = api.create({ output: (f) => void out.push(f.timestamp), error: () => {} });
    decoder.configure({ codec: 'avc1.640029' });
    const pump = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) {
        api.pump();
        await flush();
      }
    };
    return {
      fake, d, out, api, decoder, pump,
      async decode(units: readonly RecordedUnit[]) {
        for (const { data, us, key } of units) {
          decoder.decode(api.makeChunk({ type: key ? 'key' : 'delta', timestamp: us, data }));
          await pump();
        }
      },
      /** The stream's end, and the pictures it brings. */
      async end() {
        const done = decoder.flush();
        await pump();
        await done;
      },
    };
  }
  const metricsOf = (frames: Parameters<typeof simMetrics>[0]): Uint32Array[] => simMetrics(frames).map((m) => countsFor(m, FAKE_PIXELS));
  const interlaced = (count: number, playlist = '00000'): Promise<RecordedUnit[]> => recordedUnits('disc-interlaced', playlist, count);
  const ascending = (us: readonly number[]): boolean => us.every((at, i) => i === 0 || at > us[i - 1]!);

  it('keeps every unit of an interlaced stream, and tells the engine of its pictures later', async () => {
    const { d, out, decode } = play();
    const units = await interlaced(40);
    await decode(units);
    expect(d.kept).toEqual(units.map((u) => u.us));
    expect(d.decoded).toEqual([]);
    expect(out).toEqual(units.slice(0, 1 + (40 - 1 - (2 + DEINTERLACE_DELAY))).map((u) => u.us));
    expect(d.shown.length).toBeGreaterThan(40);
    expect(ascending(d.shown.map((p) => p.us))).toBe(true);
  });

  it('looks for a parameter set in key units alone', async () => {
    const { d, decode } = play();
    const [first, ...rest] = await interlaced(20);
    await decode([{ ...first!, key: false }]);
    expect(d.kept).toEqual([]);
    await decode([first!, ...rest]);
    expect(d.kept).toHaveLength(20);
  });

  it('gives each picture its unit’s field order', async () => {
    const top = play();
    await top.decode(await interlaced(20));
    expect(top.fake.logged).toEqual(['deinterlace: video, top field first']);
    const bottom = play();
    await bottom.decode(await interlaced(20, '00001'));
    expect(bottom.fake.logged).toEqual(['deinterlace: video, bottom field first']);
  });

  it('shows an interlaced stream as decoded where the app cannot deinterlace', async () => {
    const { d, out, decode, end } = play({ can: false });
    const units = await interlaced(20);
    await decode(units);
    expect(d.decoded).toEqual(units.map((u) => u.us));
    expect(out).toHaveLength(18);
    await end();
    expect(d.calls).toEqual(['vtFlush', expect.stringMatching(/^vtRate 59\.94/), 'vtDrain']);
  });

  it('goes back to showing pictures as decoded from the unit after a failure', async () => {
    const { fake, d, out, decode, pump, end } = play();
    const units = await interlaced(40);
    await decode(units.slice(0, 20));
    d.failure = 'no picture for 5';
    await pump();
    await decode(units.slice(20));
    expect(d.kept).toEqual(units.slice(0, 20).map((u) => u.us));
    expect(d.decoded).toEqual(units.slice(20).map((u) => u.us));
    expect(fake.logged.filter((l) => l.startsWith('Deinterlacing off'))).toEqual(['Deinterlacing off for this stream: no picture for 5']);
    expect(out).toHaveLength(38);
    await end();
    expect(out).toHaveLength(40);
    expect(d.calls.at(-1)).toBe('vtDrain');
  });

  /** The rates asked and what makes the app count again: the ends of streams, and units shown whose parameter sets are new. */
  const rates = (d: FakeNatives['deinterlace']): string[] => d.calls.filter((c) => /^vt(Rate|Flush)/.test(c)).map((c) => c.replace(/(\.\d\d)\d+$/, '$1'));

  it('says the rate itself of an interlaced stream shown as decoded, wherever the app would count its units', async () => {
    const { d, decoder, decode, pump } = play();
    const units = await interlaced(60);
    await decode(units.slice(0, 20));
    d.failure = 'no picture for 5';
    await pump();
    await decode(units.slice(20, 40));
    expect(rates(d)).toEqual(['vtFlush', 'vtRate 59.94']);
    // a seek
    decoder.reset();
    decoder.configure({ codec: 'avc1.640029' });
    d.calls.length = 0;
    await decode(units.slice(0, 40));
    expect(rates(d)).toEqual(['vtRate 59.94']);
    // other parameter sets, and the same ones again
    d.calls.length = 0;
    await decode(from(relevelled(units.slice(0, 40)), 40));
    expect(rates(d)).toEqual(['vtRate 59.94']);
    // a progressive stream's units say its rate
    d.calls.length = 0;
    await decode(from(await interlaced(20, '00003'), 80));
    expect(rates(d)).toEqual([]);
  });

  it('says film’s rate again after a seek where the stream had been found to be film', async () => {
    const { d, decoder, decode, pump } = play();
    const film = metricsOf(telecine(0, 200));
    d.counts = (_, cur) => film[d.indexOf(cur)]!;
    const units = await interlaced(90, '00002');
    await decode(units);
    expect(rates(d)).toEqual(['vtFlush', 'vtRate 23.97']);
    d.failure = 'no picture for 5';
    await pump();
    decoder.reset();
    decoder.configure({ codec: 'avc1.640029' });
    d.calls.length = 0;
    await decode(units.slice(0, 20));
    expect(rates(d)).toEqual(['vtRate 23.97']);
  });

  it('says the rate of an interlaced stream the app cannot deinterlace', async () => {
    const { d, decode } = play({ can: false });
    await decode(await interlaced(40));
    expect(rates(d)).toEqual(['vtFlush', 'vtRate 59.94']);
  });

  it('says the rate again after each unit of another decoder that has the app count anew', async () => {
    const { d, api, decode } = play();
    const units = await interlaced(60);
    await decode(units.slice(0, 20));
    const second = api.create({ output: () => {}, error: () => {} });
    second.configure({ codec: 'avc1.640029' });
    d.calls.length = 0;
    const [key, ...others] = from(await interlaced(20, '00003'), 1000);
    await decode(units.slice(20, 30));
    expect(rates(d)).toEqual(['vtRate 59.94']);
    second.decode(api.makeChunk({ type: 'key', timestamp: key!.us, data: key!.data }));
    await decode(units.slice(30, 32));
    expect(rates(d)).toEqual(['vtRate 59.94', 'vtRate 59.94']);
    for (const { data, us } of others.slice(0, 5)) second.decode(api.makeChunk({ type: 'delta', timestamp: us, data }));
    await decode(units.slice(32, 34));
    expect(rates(d)).toHaveLength(2);
  });

  it('shows the last frames when the stream ends', async () => {
    const { d, out, decode, end } = play();
    const units = await interlaced(20);
    await decode(units);
    await end();
    expect(d.calls.at(-1)).toBe('vtDrain');
    expect(out).toHaveLength(20);
    const last = Math.max(...units.map((u) => u.us));
    expect(d.shown.at(-1)!.us - last).toBeCloseTo(1_001_000 / 60, -1);
  });

  it('shows a still: one key unit, then the end', async () => {
    const { d, decode, end } = play();
    const [unit] = await interlaced(1);
    await decode([unit!]);
    expect(d.shown).toEqual([]);
    await end();
    expect(d.shown.length).toBeGreaterThanOrEqual(1);
    expect(d.shown.length).toBeLessThanOrEqual(2);
    expect(d.shown[0]!.us).toBe(unit!.us);
  });

  it('forgets the stream at a seek and starts again', async () => {
    const { d, decoder, decode, end } = play();
    const units = await interlaced(24);
    await decode(units);
    d.calls.length = 0;
    const shown = d.shown.length;
    decoder.reset();
    expect([...d.calls].sort()).toEqual(['vtDeinterlaceReset', 'vtFlush']);
    decoder.configure({ codec: 'avc1.640029' });
    // back to the start: times already shown are new again
    await decode(units);
    expect(d.calls.filter((c) => c.startsWith('vtBind')).slice(0, 2)).toEqual([`vtBind 0 ${units[0]!.us}`, `vtBind 1 ${units[1]!.us}`]);
    await end();
    expect(d.shown[shown]!.us).toBe(units[0]!.us);
    expect(d.shown).toHaveLength(shown + 48);
  });

  it('does not drain the stream after a seek for a flush from before it', async () => {
    const { d, decoder, decode } = play();
    await decode(await interlaced(10));
    d.answering = false;
    const done = decoder.flush();
    decoder.reset();
    await done;
    expect(d.calls.at(-1)).toBe('vtFlush');
    expect(d.calls).not.toContain('vtDrain');
  });

  it('settles the end of a stream whose measurements a second decoder has the app drop', async () => {
    const { d, api, decode, decoder } = play();
    await decode(await interlaced(10));
    d.answering = false;
    const done = decoder.flush();
    api.create({ output: () => {}, error: () => {} });
    await done;
    expect(d.calls.slice(-2)).toEqual(['vtDeinterlaceReset', 'vtFlush']);
    expect(d.calls).not.toContain('vtDrain');
  });

  it('asks nothing more of the app for a closed decoder when the next one is made', async () => {
    const { d, api, decode, decoder } = play();
    await decode(await interlaced(10));
    decoder.close();
    api.create({ output: () => {}, error: () => {} });
    expect(d.calls.filter((c) => c === 'vtDeinterlaceReset')).toHaveLength(1);
  });

  it('shows a stream as decoded once a second decoder is made, and leaves that one its pictures', async () => {
    const { d, api, decoder, decode, pump } = play();
    const units = await interlaced(60);
    await decode(units.slice(0, 20));
    const second = api.create({ output: () => {}, error: () => {} });
    second.configure({ codec: 'avc1.640029' });
    // the first decoder's units go on coming, in turn with the second's
    const others = from(await interlaced(30), 1000);
    for (const [i, { data, us, key }] of others.entries()) {
      second.decode(api.makeChunk({ type: key ? 'key' : 'delta', timestamp: us, data }));
      await decode(units.slice(20 + i, 21 + i));
    }
    expect(d.decoded).toEqual(units.slice(20, 50).map((u) => u.us));
    expect(d.kept).toEqual([...units.slice(0, 20), ...others].map((u) => u.us));
    d.calls.length = 0;
    decoder.close();
    await pump();
    expect(d.calls).not.toContain('vtDeinterlaceReset');
    const done = second.flush();
    await pump();
    await done;
    expect(d.shown.map((p) => p.us)).toContain(others.at(-1)!.us);
  });

  it('lets go of its pictures when it is closed', async () => {
    const { d, decoder, decode, pump } = play();
    await decode(await interlaced(10));
    decoder.close();
    const calls = d.calls.length;
    await pump();
    expect(d.calls.at(-1)).toBe('vtDeinterlaceReset');
    expect(d.calls).toHaveLength(calls);
  });

  /** `units` with their times following on from picture `from`. */
  const from = (units: readonly RecordedUnit[], first: number): RecordedUnit[] => {
    const at = evenTimestamps(first + units.length);
    return units.map((u, i) => ({ ...u, us: at[first + i]! }));
  };
  /** `units` with another level in their parameter sets, which are then others. */
  const relevelled = (units: readonly RecordedUnit[]): RecordedUnit[] =>
    units.map((u) => {
      const data = u.data.slice();
      const at = Buffer.from(data).indexOf(Buffer.from([0, 0, 1, 0x67]));
      if (at >= 0) data[at + 6] = 0x2a;
      return { ...u, data };
    });
  /** The last frames of a stream: those measured with none after them. */
  const ends = (calls: readonly string[]): number => calls.map((c) => c.split(' ')).filter(([name, , , cur, next]) => name === 'vtMeasure' && cur === next).length;

  it('ends the stream at another parameter set, and goes on', async () => {
    const { fake, d, decode, end } = play();
    const units = [...from(await interlaced(20), 0), ...from(relevelled(await interlaced(20, '00001')), 20)];
    await decode(units);
    await end();
    expect(d.kept).toEqual(units.map((u) => u.us));
    expect(d.decoded).toEqual([]);
    const shown = d.shown.map((p) => p.us);
    expect(ascending(shown)).toBe(true);
    expect(units.every((u) => shown.includes(u.us))).toBe(true);
    expect(ends(d.calls)).toBe(2);
    expect(fake.logged).toEqual(['deinterlace: video, top field first', 'deinterlace: video, bottom field first']);
  });

  it('shows the progressive part of a stream as decoded, once the frames before it are pictures', async () => {
    const { d, out, decode, end } = play();
    const first = from(await interlaced(20), 0);
    const middle = from(await interlaced(20, '00003'), 20);
    const last = from(await interlaced(20), 40);
    await decode([...first, ...middle]);
    expect(d.shown.map((p) => p.us)).toContain(first.at(-1)!.us);
    expect(out).toHaveLength(38);
    await decode(last);
    await end();
    expect(d.kept).toEqual([...first, ...last].map((u) => u.us));
    expect(d.decoded).toEqual(middle.map((u) => u.us));
    expect(d.shown.map((p) => p.us)).toContain(last.at(-1)!.us);
    expect(out).toEqual([...first, ...middle, ...last].map((u) => u.us));
  });
});

describe('the app’s deinterlacer in memory', () => {
  it('turns counts back into the metrics they came from', () => {
    for (const m of simMetrics([...telecine(0, 10), ...videoFrames(10, 5)])) {
      const back = metricsFromCounts(countsFor(m, FAKE_PIXELS), { prev: true, next: true, fieldOrder: 'tff' }, FAKE_PIXELS);
      for (const k of Object.keys(m) as (keyof FrameMetrics)[]) expect(back[k]).toBeCloseTo(m[k], 4);
    }
  });

  it('binds, measures and shows as it is told', () => {
    const { natives: n, deinterlace: d } = fakeNatives(fetch);
    n.vtKeep(new Uint8Array(1), 100, true);
    n.vtBind(0, 100);
    n.vtMeasure(7, 0, 0, 0);
    n.vtDrawRows(0, 0);
    n.vtShow(100, 33_367);
    expect(n.vtDeinterlaceTake()).toEqual([[[7, d.counts(0, 0, 0), FAKE_PIXELS]], '', 1, 0]);
    expect(n.vtDeinterlaceTake()).toEqual([[], '', 0, 0]);
    expect(d.shown).toEqual([{ drawn: 'vtDrawRows 0 0', us: 100, durationUs: 33_367 }]);
    n.vtBind(1, 200);
    expect(n.vtDeinterlaceTake()[1]).toBe('no picture for 200');
  });

  it('fails a picture let go, a picture bound twice and a show with nothing drawn, and forgets everything at a reset', () => {
    const { natives: n, deinterlace: d } = fakeNatives(fetch);
    for (const us of [100, 200, 300]) n.vtKeep(new Uint8Array(1), us, us === 100);
    n.vtForget(100);
    n.vtBind(0, 100);
    expect(n.vtDeinterlaceTake()[1]).toBe('no picture for 100');
    n.vtBind(0, 200);
    n.vtBind(1, 200);
    expect(n.vtDeinterlaceTake()[1]).toBe('no picture for 200');
    n.vtDrawField(0, 0, 0, 0, 1, true, false);
    d.lateUs = 9;
    n.vtShow(200, 1);
    n.vtShow(201, 1);
    expect(n.vtDeinterlaceTake()).toEqual([[], 'nothing drawn', 1, 9]);
    d.answering = false;
    n.vtMeasure(1, 0, 0, 0);
    expect(n.vtDeinterlaceTake()[0]).toEqual([]);
    n.vtDeinterlaceReset();
    d.answering = true;
    expect(n.vtDeinterlaceTake()).toEqual([[], '', 0, 0]);
    expect(d.slots.size).toBe(0);
    n.vtBind(0, 300);
    expect(n.vtDeinterlaceTake()[1]).toBe('no picture for 300');
    n.vtKeep(new Uint8Array(1), 400, true);
    n.vtBind(2, 400);
    expect(d.indexOf(2)).toBe(0);
    expect(d.kept).toEqual([100, 200, 300, 400]);
    expect(d.calls.slice(0, 5)).toEqual(['vtKeep 1 100 true', 'vtKeep 1 200 false', 'vtKeep 1 300 false', 'vtForget 100', 'vtBind 0 100']);
  });
});

describe('the app’s deinterlacer in memory, told wrongly', () => {
  it('fails a measurement of a slot with nothing in it, and a picture drawn from one', () => {
    const { natives: n, deinterlace: d } = fakeNatives(fetch);
    n.vtKeep(new Uint8Array(1), 100, true);
    n.vtBind(0, 100);
    n.vtMeasure(1, 0, 0, 3);
    expect(n.vtDeinterlaceTake()[1]).toBe('nothing in slot 3');
    n.vtDrawRows(0, 4);
    expect(n.vtDeinterlaceTake()[1]).toBe('nothing in slot 4');
    n.vtDrawField(5, 0, 6, 0, 1, false, false);
    expect(n.vtDeinterlaceTake()[1]).toBe('nothing in slot 5');
    expect(d.calls.slice(2)).toEqual(['vtMeasure 1 0 0 3', 'vtDrawRows 0 4', 'vtDrawField 5 0 6 0 1 false false']);
  });

  it('tells nothing from before a reset', () => {
    const { natives: n, deinterlace: d } = fakeNatives(fetch);
    n.vtKeep(new Uint8Array(1), 100, true);
    n.vtBind(0, 100);
    n.vtMeasure(1, 0, 0, 0);
    n.vtDrawRows(0, 0);
    d.lateUs = 9;
    n.vtShow(100, 1);
    n.vtBind(1, 200);
    n.vtDeinterlaceReset();
    expect(n.vtDeinterlaceTake()).toEqual([[], '', 0, 0]);
  });
});

describe('copyOverlay', () => {
  it('hands on the changed rectangle once, as the plane holds it', () => {
    const plane = new OverlayPlane(8, 4);
    const calls: unknown[][] = [];
    const native = { overlayRect: (...a: unknown[]) => void calls.push(a) };
    copyOverlay(native, 1, plane);
    expect(calls).toEqual([]);
    plane.takeDirty = () => ({ x: 6, y: 1, w: 9, h: 2 });
    (plane as unknown as { px: Uint8Array }).px.fill(7);
    copyOverlay(native, 1, plane);
    expect(calls).toEqual([[1, new Uint8Array(2 * 2 * 4).fill(7), 6, 1, 2, 2, 8, 4, false]]);
  });

  it('hands on the whole plane when asked, changed or not', () => {
    const plane = new OverlayPlane(4, 2);
    const calls: unknown[][] = [];
    plane.takeDirty();
    copyOverlay({ overlayRect: (...a: unknown[]) => void calls.push(a) }, 0, plane, true);
    expect(calls.map((c) => c.slice(2))).toEqual([[0, 0, 4, 2, 4, 2, false]]);
  });

  it('draws Java\'s plane whole again after a redraw', () => {
    const buffer = createGraphicsPlane();
    new GraphicsPlaneWriter(buffer).init(1920, 1080);
    const drawn: number[][] = [];
    const view = new BdjPlaneView({ overlayArgb: (which, _, ...rect) => void drawn.push([which, ...rect.slice(0, 6)]), overlayHide: () => undefined }, null);
    const plane = new GraphicsPlaneReader(buffer);
    view.draw(plane);
    view.draw(plane);
    view.redraw();
    view.draw(plane);
    expect(drawn).toEqual([[2, 0, 0, 1920, 1080, 1920, 1080], [2, 0, 0, 1920, 1080, 1920, 1080]]);
  });
});

describe('OverlayColours', () => {
  function setUp() {
    const calls: string[] = [];
    const tables: unknown[][] = [];
    const colours = new OverlayColours(
      { overlayColours: (...t) => void (tables.push(t), calls.push('colours')), overlayPlain: () => void calls.push('plain') },
      () => void calls.push('java'),
    );
    return { calls, tables, colours };
  }
  const pq = { colorSpace: { transfer: 'pq' } };
  const sdr = { colorSpace: { transfer: null } };

  it('has the app convert once a PQ picture is shown, with graphics white as white, and every layer handed over again', () => {
    const { calls, tables, colours } = setUp();
    colours.video(sdr);
    colours.video(null);
    expect(calls).toEqual([]);
    expect(colours.takeWhole(0)).toBe(false);
    colours.video(pq);
    colours.video(pq);
    expect(calls).toEqual(['colours', 'java']);
    expect([colours.takeWhole(0), colours.takeWhole(0), colours.takeWhole(1)]).toEqual([true, false, true]);
    const [nits, matrix, scale, steps, encode] = tables[0] as [Float32Array, Float32Array, Float32Array, number, Uint8Array];
    // code 148 is 203 cd/m2, which the tables make white
    const light = nits[148]! * matrix[0]! + nits[148]! * matrix[1]! + nits[148]! * matrix[2]!;
    const out = light * scale[Math.round(light * steps)]!;
    expect(encode[Math.min(encode.length - 1, Math.round(out * (encode.length - 1)))]).toBeGreaterThan(252);
  });

  it('keeps the reading while nothing is shown, and goes back at an SDR picture or when the disc is closed', () => {
    const { calls, colours } = setUp();
    colours.video(pq);
    colours.video(null);
    expect(calls).toEqual(['colours', 'java']);
    colours.video(sdr);
    expect(calls.slice(2)).toEqual(['plain', 'java']);
    expect(colours.takeWhole(1)).toBe(true);
    colours.video(pq);
    colours.reset();
    colours.reset();
    expect(calls.slice(4)).toEqual(['colours', 'java', 'plain', 'java']);
  });
});

describe('hevcIsPq', () => {
  it('says no of a unit with no readable sequence parameter set', () => {
    expect(hevcIsPq(new Uint8Array([0, 0, 1, 0x42, 1, 1, 2, 3]))).toBe(false);
    expect(hevcIsPq(new Uint8Array(0))).toBe(false);
  });
});

describe('BdjPlaneView', () => {
  function setUp(lock: boolean) {
    const buffer = createGraphicsPlane();
    const writer = new GraphicsPlaneWriter(buffer);
    const drawn: number[][] = [];
    const hidden: number[] = [];
    let now = 0;
    const view = new BdjPlaneView(
      { overlayArgb: (which, _, ...rect) => void drawn.push([which, ...rect.slice(0, 6)]), overlayHide: (which) => void hidden.push(which) },
      lock ? { now: () => now, napUs: (us) => void (now += us / 1000) } : null,
    );
    return { buffer, writer, plane: new GraphicsPlaneReader(buffer), view, drawn, hidden };
  }

  it('draws a new plane whole, then what changed, and hides it with Java', () => {
    const { writer, plane, view, drawn, hidden } = setUp(false);
    writer.init(1920, 1080);
    view.draw(plane);
    expect(drawn).toEqual([[2, 0, 0, 1920, 1080, 1920, 1080]]);
    writer.draw(new Int32Array(1920 * 22).fill(-1), 1920, 10, 20, 11, 21);
    writer.flush();
    view.draw(plane);
    expect(drawn[1]).toEqual([2, 10, 20, 2, 2, 1920, 1080]);
    expect(view.shown).toBe(true);
    expect(plane.copiedVersion()).toBe(plane.version());
    view.clear();
    expect(view.shown).toBe(false);
    expect(hidden).toEqual([2]);
  });

  it('asks the app to count bright pixels, and has a plane of ordinary colours drawn again whole, as it is, for good', () => {
    const buffer = createGraphicsPlane();
    const writer = new GraphicsPlaneWriter(buffer);
    writer.init(1920, 1080);
    const calls: number[][] = [];
    let counted: readonly [number, number] | undefined = [10_000, 100];
    const view = new BdjPlaneView({ overlayArgb: (_w, _p, ...rest) => (calls.push(rest), rest[6]! > 0 ? counted : undefined), overlayHide: () => undefined }, null);
    const plane = new GraphicsPlaneReader(buffer);
    const draw = (): void => {
      writer.draw(new Int32Array(1920 * 2).fill(-1), 1920, 0, 0, 1, 1);
      writer.flush();
      view.draw(plane);
    };
    draw();
    expect(calls.map((c) => c[6])).toEqual([200]);
    counted = [10_000, 9000];
    draw();
    // the count says ordinary: the whole plane again, unconverted, and so from then on
    expect(calls.slice(1)).toEqual([[0, 0, 2, 2, 1920, 1080, 200], [0, 0, 1920, 1080, 1920, 1080, 0]]);
    draw();
    expect(calls.at(-1)![6]).toBe(0);
    // another plane is judged afresh
    const other = createGraphicsPlane();
    new GraphicsPlaneWriter(other).init(1920, 1080);
    counted = [10_000, 0];
    view.draw(new GraphicsPlaneReader(other));
    expect(calls.at(-1)![6]).toBe(200);
  });

  it('leaves the drawing to the next frame while Java holds the plane', () => {
    const { buffer, writer, plane, view, drawn } = setUp(true);
    writer.init(1920, 1080);
    const header = new Int32Array(buffer, 0, 16);
    header[0] = 1;
    view.draw(plane);
    expect(drawn).toEqual([]);
    header[0] = 0;
    view.draw(plane);
    expect(drawn).toHaveLength(1);
    expect(header[0]).toBe(0);
  });
});

describe('pushFromRing', () => {
  it('hands over what the ring holds as the audio thread would, counting an underrun', () => {
    const views = ringViews(createRing(48_000, 0.01));
    const pushes: number[][] = [];
    const push = (_: Float32Array, at: number, available: number, capacity: number, frames: number) => (pushes.push([at, available, capacity, frames]), 0.5);
    expect(pushFromRing(views, push, 128)).toBe(0.5);
    Atomics.store(views.control, Control.Playing, 1);
    Atomics.store(views.counters, 0, 200n);
    pushFromRing(views, push, 128);
    pushFromRing(views, push, 128);
    expect(pushes).toEqual([[0, 0, 480, 128], [0, 128, 480, 128], [128, 72, 480, 128]]);
    expect(Atomics.load(views.counters, 1)).toBe(256n);
    expect(Atomics.load(views.control, Control.Underruns)).toBe(1);
    expect(Atomics.load(views.control, Control.Heartbeat)).toBe(3);
    Atomics.store(views.control, Control.DiscardRequest, 1);
    Atomics.store(views.counters, 0, 900n);
    pushFromRing(views, push, 0);
    expect(Atomics.load(views.counters, 1)).toBe(900n);
    expect(Atomics.load(views.control, Control.DiscardRequest)).toBe(0);
  });
});

describe('JavaWorkers', () => {
  it('joins a worker to Java’s thread, dropping what an earlier one still says', async () => {
    const sent: [string, ArrayBufferLike[]][] = [];
    const arrived: [string, ArrayBuffer[]][] = [];
    const java = new JavaWorkers({ mailSend: (json, buffers) => void sent.push([json, buffers]), mailTake: () => arrived.splice(0) });
    const first = java.createWorker();
    const second = java.createWorker();
    const got: unknown[] = [];
    first.onmessage = () => got.push('first');
    second.onmessage = (e) => got.push(e.data);
    second.postMessage({ type: 'remoteToken', token: 't' });
    expect(JSON.parse(sent[0]![0])).toEqual({ w: 2, m: { type: 'remoteToken', token: 't' } });
    arrived.push(['{"w":1,"m":{"type":"x"}}', []], ['{"w":2,"m":{"at":{"$number":"Infinity"},"b":{"$view":"Uint8Array","buffer":0,"at":1,"length":2}}}', [new Uint8Array([1, 2, 3]).buffer]]);
    java.deliver();
    await flush();
    expect(got).toEqual([{ at: Infinity, b: new Uint8Array([2, 3]) }]);
    second.terminate();
    arrived.push(['{"w":2,"m":{}}', []]);
    java.deliver();
    expect(got).toHaveLength(1);
  });
});
