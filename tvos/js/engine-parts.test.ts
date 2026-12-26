// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { Control, createRing, ringViews } from '@seikou/engine/audio/ring';
import { createGraphicsPlane, GraphicsPlaneReader, GraphicsPlaneWriter } from '@seikou/bdj/graphics-plane';
import { OverlayPlane } from '@seikou/pg';
import type { FrameMetrics } from '@seikou/engine/deinterlace/cadence';
import { metricsFromCounts } from '@seikou/engine/deinterlace/gl-backend';
import { simMetrics, telecine, videoFrames } from '@seikou/engine/deinterlace/metric-sequences';
import { BdjPlaneView, EngineTimers, HttpBridge, JavaWorkers, copyOverlay, hardwareVideo, pushFromRing, type NetAnswer } from './engine-parts';
import { countsFor, fakeNatives, FAKE_PIXELS } from './fake-natives';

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
});

describe('BdjPlaneView', () => {
  function setUp(lock: boolean) {
    const buffer = createGraphicsPlane();
    const writer = new GraphicsPlaneWriter(buffer);
    const drawn: number[][] = [];
    const hidden: number[] = [];
    let now = 0;
    const view = new BdjPlaneView(
      { overlayArgb: (which, _, ...rect) => void drawn.push([which, ...rect]), overlayHide: (which) => void hidden.push(which) },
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
