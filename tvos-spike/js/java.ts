// SPDX-License-Identifier: LGPL-3.0-or-later
// Java's own script engine, on its own thread (Sources/JavaThread.swift, launch argument --java-thread): the BD-J
// worker the player's engine would otherwise run on its thread (js/play.ts bdjWorker), with this thread's timers,
// its own reads of the disc and the C module. The app calls turn() whenever something may be due, then waitMs().
import { registerClassLibraryIntrinsics } from '../../packages/bdj-classlib/intrinsics/index';
import { runBdjWorker, type BdjPort } from '../../packages/bdj/src/bdj-worker';
import { MemoryBdjStore } from '../../packages/bdj/src/store/bdj-store';
import { GraphicsPlaneWriter, PLANE_LAYOUT } from '../../packages/bdj/src/graphics-plane';
import { runtimeHeapSizes } from '../../packages/bdj/src/runtime';
import { Scheduler } from '../../packages/bdj/src/jvm/threads';
import { loadFreeType } from '../../packages/engine/src/fonts/freetype';
import { appPixelIntrinsics } from './bdj-pixels';
import { fillIntrinsics } from './bdj-fills';
import { appNative, hostModule } from './native-module';
import { sendMail, takeMail } from './mail';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
declare const netStart: (id: number, url: string, range: string, auth: string, body: string) => void;
declare const netCancel: (id: number) => void; declare const netTake: () => Array<[number, number, Uint8Array, string]>;
declare const napUs: (us: number) => void;

const g = globalThis as any;

// ---- this thread's timers and queued turns ----
interface Timer { id: number; due: number; fn: () => void }
let timers: Timer[] = []; let nextTimer = 1;
const immediates: Array<() => void> = [];
g.setTimeout = (fn: () => void, ms = 0): number => { timers.push({ id: nextTimer, due: now() + ms, fn }); return nextTimer++; };
g.clearTimeout = (id: number): void => { timers = timers.filter((t) => t.id !== id); };
g.setInterval = (fn: () => void, ms = 0): number => { const id = nextTimer++; const again = (): void => { timers.push({ id, due: now() + ms, fn: () => { again(); fn(); } }); }; again(); return id; };
g.clearInterval = g.clearTimeout;
g.setImmediate = (fn: () => void): number => { immediates.push(fn); return 0; };
function runDueTimers(): void {
  const a = now();
  const due = timers.filter((t) => t.due <= a);
  if (due.length) { timers = timers.filter((t) => t.due > a); for (const t of due) t.fn(); }
}

// ---- fetch over the app's HTTP, as the player's engine has it ----
const waiting = new Map<number, { res: (v: any) => void; rej: (e: any) => void }>(); let netId = 1;
g.fetch = (url: any, init: any = {}): Promise<any> => new Promise((res, rej) => {
  const id = netId++;
  if (init.signal?.aborted) { rej(init.signal.reason ?? new DOMException('aborted', 'AbortError')); return; }
  waiting.set(id, { res, rej });
  netStart(id, String(url), init.headers?.Range ?? '', init.headers?.Authorization ?? '', typeof init.body === 'string' ? init.body : '');
  init.signal?.addEventListener('abort', () => { if (waiting.delete(id)) { netCancel(id); rej(init.signal.reason ?? new DOMException('aborted', 'AbortError')); } });
});
function netPump(): void {
  for (const [id, status, bytes, retryAfter] of netTake()) {
    const w = waiting.get(id); if (!w) continue; waiting.delete(id);
    if (status === 0) { w.rej(new TypeError('network failed')); continue; }
    const text = (): string => new TextDecoder().decode(bytes);
    w.res({ status, ok: status >= 200 && status < 300, headers: { get: (k: string) => (k.toLowerCase() === 'retry-after' && retryAfter ? retryAfter : null), has: (k: string) => k.toLowerCase() === 'retry-after' && !!retryAfter },
      arrayBuffer: async () => bytes.buffer, text: async () => text(), json: async () => JSON.parse(text()) });
  }
}

// ---- the C module, the heap and the plane's lock ----
const bdjNative = appNative();
if (typeof bdjNative === 'string') say(`Java's thread: ${bdjNative}`);
/** host.c's marks (host.h HOST_MARK_): Java's slices and the time between them told apart in the exit counters. */
const MARK_BETWEEN = 16, MARK_SLICE = 17;
if (typeof bdjNative !== 'string') {
  const n = bdjNative;
  const proto = Scheduler.prototype as unknown as { execute(t: unknown): void };
  const execute = proto.execute;
  proto.execute = function (this: unknown, t: unknown): void {
    n.mark(MARK_SLICE);
    try { execute.call(this, t); } finally { n.mark(MARK_BETWEEN); }
  };
}
// The plane's lock between two engines: the package waits for it with Atomics.wait, which a buffer the app made does
// not allow, so the wait here is a short sleep of the app's. The player's engine holds the lock only while it copies
// the changed rectangle to the screen.
const LOCK = 0;
(GraphicsPlaneWriter.prototype as any).acquire = function (this: any, ms: number): boolean {
  const deadline = ms === Infinity ? Infinity : now() + ms;
  if (Atomics.compareExchange(this.header, LOCK, 0, 1) === 0) return true;
  const t0 = now();
  try {
    while (Atomics.compareExchange(this.header, LOCK, 0, 1) !== 0) {
      if (now() >= deadline) return false;
      napUs(100);
    }
    return true;
  } finally { lockWait.ms += now() - t0; lockWait.n++; }
};
(GraphicsPlaneWriter.prototype as any).release = function (this: any): void { Atomics.store(this.header, LOCK, 0); };
let nativeHeap = false;
const SLICE: number = g.BDJ_SLICE > 0 ? g.BDJ_SLICE : 1000;

/** Time spent in each native method (its synchronous part) in two seconds, and the waits for the plane's lock. */
const nativeMs = new Map<string, { ms: number; n: number }>();
const lockWait = { ms: 0, n: 0 };
function timeNatives(table: any): void {
  for (const map of [table.fns, table.intrinsicFns]) {
    const get = map.get.bind(map); const wrapped = new Map<string, any>();
    map.get = (key: string): any => {
      const fn = get(key); if (typeof fn !== 'function') return fn;
      let w = wrapped.get(key);
      if (!w) {
        w = function (this: any, ...args: any[]): any { const t0 = now(); try { return fn.apply(this, args); } finally { const d = now() - t0; if (d > 0.5) { const e = nativeMs.get(key) ?? { ms: 0, n: 0 }; e.ms += d; e.n++; nativeMs.set(key, e); } } };
        wrapped.set(key, w);
      }
      return w;
    };
  }
}
let saidAt = 0;
function nativesLine(): void {
  if (!nativeMs.size && !lockWait.n) return;
  const top = [...nativeMs].sort((x, y) => y[1].ms - x[1].ms).slice(0, 8);
  say(`Java's thread, natives over 0.5 ms in two seconds: ${top.map(([k, v]) => `${k.replace(/\(.*$/, '').split('/').pop()} ${v.ms.toFixed(0)} ms/${v.n}`).join('; ')}; waits for the plane's lock ${lockWait.ms.toFixed(0)} ms/${lockWait.n}`);
  nativeMs.clear(); lockWait.ms = 0; lockWait.n = 0;
}
// ---- the worker ----
interface Running { id: number; port: BdjPort; handle: any; closed: boolean }
let running: Running | null = null;
function start(id: number): Running {
  const r: Running = { id, port: { onmessage: null, postMessage: (m: any) => { if (!r.closed) sendMail({ w: id, m }); } }, handle: null, closed: false };
  r.handle = runBdjWorker(r.port, {
    extraIntrinsics: (table: any) => { registerClassLibraryIntrinsics(table); table.intrinsify(appPixelIntrinsics); table.intrinsify(fillIntrinsics); if (g.TRAIL) timeNatives(table); },
    loadFreeType: () => { const t0 = now(); return loadFreeType(readBin('freetype.wasm')).then((f) => { say(`BD-J: FreeType ready in ${(now() - t0).toFixed(0)} ms`); return f; }); },
    loadDefaultFont: async () => readBin('default-font.ttf'),
    createStore: () => new MemoryBdjStore(),
    fetch: g.fetch,
  } as any);
  return r;
}
function onMail(mail: any): void {
  const { w, m } = mail as { w: number; m: any };
  if (m?.type === '$terminate') {
    if (running?.id === w) { running.closed = true; running.handle?.runtime?.jvm.threads.halt(); }
    return;
  }
  if (running?.id !== w) running = start(w);
  // the heap goes on the app's block at the sizes the runtime will ask its JVM for, before the JVM is made (js/play.ts)
  if (m?.type === 'boot' && typeof bdjNative !== 'string' && !nativeHeap) {
    const t0 = now();
    const module = hostModule(bdjNative, runtimeHeapSizes(m.memory));
    g.process = { env: { ...(g.process?.env ?? {}), BDJ_NATIVE: '1' } };
    nativeHeap = true;
    bdjNative.stats_start();
    say(`BD-J: the heap on the app's block in ${(now() - t0).toFixed(0)} ms, ${(module.memory.buffer.byteLength / 1048576).toFixed(0)} MB open, on Java's thread; plane copy ${module.planeCopy ? 'in C' : 'ABSENT'}`);
  }
  // the plane arrives as a buffer over the app's mapping; the module's C copy is taken only into this engine's own
  // buffer of that mapping (kernels.ts planeRowsCopy compares the buffers), so the writer is given that one
  if (m?.type === 'boot' && typeof bdjNative !== 'string') {
    const own = bdjNative.plane_open(PLANE_LAYOUT.headerBytes, PLANE_LAYOUT.width, PLANE_LAYOUT.height);
    if (own.byteLength === m.plane.byteLength) m.plane = own; else say("Java's thread: the plane is not the app's mapping; its copy stays in script");
  }
  running.port.onmessage?.({ data: m } as any);
}
/** What is due now: the other engine's messages, reads that ended, timers, and the turns Java's scheduler queued. */
g.turn = (): void => {
  for (const m of takeMail()) { try { onMail(m); } catch (e) { say(`Java's thread: a message failed: ${String((e as Error)?.stack ?? e).slice(0, 600)}`); } }
  netPump();
  runDueTimers();
  const th = running?.handle?.runtime?.jvm?.threads;
  if (th && th.slice !== SLICE) th.slice = SLICE;
  const batch = immediates.splice(0);
  for (const f of batch) f();
  if (g.TRAIL && now() - saidAt >= 2000) { saidAt = now(); nativesLine(); }
};
/** Asked after turn()'s promise jobs have run: how long this thread may wait (0: more is queued; -1: nothing is scheduled). */
g.waitMs = (): number => {
  if (immediates.length) return 0;
  if (!timers.length) return -1;
  let d = Infinity; for (const t of timers) if (t.due < d) d = t.due;
  return Math.max(0, d - now());
};
