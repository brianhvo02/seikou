// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: Seikou's Player plays a packed disc in real time, and the app's hardware decoder shows the video.
// The app calls frame() sixty times a second; vtDecode, vtFlush and vtClock are the app's (Sources/Video.swift).
import { Control, createRing, ringViews } from '../../packages/engine/src/audio/ring';
import { createAudioDecoderFactory } from '../../packages/engine/src/decode/audio-decoder';
import { loadAudioWasm } from '../../packages/engine/src/decode/wasm-audio';
import { Player } from '../../packages/engine/src/player';
import type { EngineEvent } from '../../packages/engine/src/protocol';
import { loadFreeType } from '../../packages/engine/src/fonts/freetype';
import { registerClassLibraryIntrinsics } from '../../packages/bdj-classlib/intrinsics/index';
import { runBdjWorker, type BdjPort } from '../../packages/bdj/src/bdj-worker';
import { seikouBdjProvider } from '../../packages/bdj/src/provider';
import { verifyRequested } from '../../packages/bdj/src/jvm/jvm';
import { MemoryBdjStore } from '../../packages/bdj/src/store/bdj-store';
import { GraphicsPlaneReader, GraphicsPlaneWriter } from '../../packages/bdj/src/graphics-plane';
import { runtimeHeapSizes } from '../../packages/bdj/src/runtime';
import { heapStats } from '../../packages/bdj/src/jvm/store';
import { Scheduler } from '../../packages/bdj/src/jvm/threads';
import { appDrawingIntrinsics, appPixelIntrinsics, imageStat } from './bdj-pixels';
import { appNative, exitsLine, hostModule, javaParts, sessionPlane } from './native-module';
import { fillIntrinsics } from './bdj-fills';
import { sendMail, takeMail } from './mail';
import { setBytecodeProfile } from '../../packages/bdj/src/jvm/interpreter';
import { frameCount, frameMethod } from '../../packages/bdj/src/jvm/native/frames';
import { arrayLength, bytes as arrayBytes } from '../../packages/bdj/src/jvm/object';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
declare const vtDecode: (data: Uint8Array, ptsUs: number, key: boolean, hevc: boolean) => void;
declare const vtFlush: () => void;
declare const vtClock: (us: number, playing: boolean) => void;
declare const vtStatus: () => string;
declare const overlayRect: (which: number, ycrcbt: Uint8Array, x: number, y: number, w: number, h: number, planeW: number, planeH: number, bt601: boolean) => void;
declare const keysTake: () => string;
declare const overlayRgba: (which: number, rgba: Uint8Array, x: number, y: number, w: number, h: number, planeW: number, planeH: number) => void; declare const overlayHide: (which: number) => void;
/** Queues `frames` frames for the output: `available` of them from the stereo ring's samples starting at frame `at` (wrapping at `capacity`), silence after; the peak. */
declare const audioPushRing: (ring: Float32Array, at: number, available: number, capacity: number, frames: number) => number; declare const audioPlayed: () => number; declare const audioLatency: () => number; declare const audioRoute: () => string; let lastRoute = ''; declare const audioState: () => string;

const g = globalThis as any;
let awayMs = 0; let awaySince = 0; let active = true;
/** The time the engine lives by: the host's, less the time the app spent off screen. */
const time = (): number => now() - awayMs;
declare const vtResume: () => void; declare const vtDrain: () => void; declare const vtClear: () => void;
interface Timer { id: number; due: number; fn: () => void }
let timers: Timer[] = []; let nextTimer = 1;
/** What the 8 s after a key waited on: the lengths of the timers set, and the steps of the playback clock (ms). */
const waits = { timers: new Map<number, number>(), steps: [] as number[], stepAt: 0 };
/**
 * Why a change waits, in the 8 s after a key: what each Java thread is doing at every frame (its state and its innermost
 * class-library frames, the disc's own code only as "disc code"), how late each timer under a second ran, by the
 * function that set it, and each gap between drawings split into Java, the frame loop and the rest.
 */
const why = { engineAt: 0, javaAt: 0, on: false, samples: 0, states: new Map<string, number>(), late: new Map<string, { n: number; total: number; worst: number }>(), frameMs: 0 };
/** The function that called setTimeout, from a stack line ("name@url:line:col"); the bundle's names, nothing of a disc's. */
function setter(): string {
  const lines = String(new Error().stack ?? '').split('\n');
  const names: string[] = [];
  for (const l of lines.slice(1, 8)) { const n = l.split('@')[0]!.trim(); if (n && n !== 'setter' && n !== 'setTimeout' && n !== 'setInterval' && names.length < 2) names.push(n); }
  return names.join(' < ') || '?';
}
g.setTimeout = (fn: () => void, ms = 0): number => {
  const r = Math.round(ms); waits.timers.set(r, (waits.timers.get(r) ?? 0) + 1);
  const due = time() + ms;
  let run = fn;
  if (why.on && ms < 1000) {
    const site = `${setter()} ${r} ms`;
    run = () => { const l = time() - due; const e = why.late.get(site) ?? { n: 0, total: 0, worst: 0 }; e.n++; e.total += l; e.worst = Math.max(e.worst, l); why.late.set(site, e); fn(); };
  }
  timers.push({ id: nextTimer, due, fn: run }); return nextTimer++;
};
const LIBRARY = /^(java|javax|org\/havi|org\/dvb|org\/bluray|org\/davic|org\/videolan|sun|com\/sun|jdk)\//;
/** A thread's innermost frames, up to three, class-library methods by name and the disc's runs as "disc code". */
function whereIs(t: any): string {
  const out: string[] = [];
  try {
    for (let i = frameCount(t) - 1; i >= 0 && out.length < 3; i--) {
      const m: any = frameMethod(t, i);
      const c = m?.cls;
      const name = c && c.loader === null && c.fromBootJars && LIBRARY.test(c.name) ? `${c.name.split('/').pop()}.${m.name}` : 'disc code';
      if (out[out.length - 1] !== name) out.push(name);
    }
  } catch { out.push('(frames unreadable)'); }
  return out.join(' < ') || '(no frames)';
}
/** Four times a second after a key: what the player's start-up and reading wait on. */
function engineLine(): void {
  const p: any = player; const s: any = p.session;
  // the threads not in an idle wait (queues, reference handling, the event queue, idle timers), and Java's time since the last line
  const th: any = bdjHandle()?.runtime?.jvm?.threads;
  if (th) {
    const IDLE = /^(waiting: Object\.wait < (BDJActionQueue|BDJAppProxy|Reference\.tryHandlePending|TimerThread\.mainLoop)|waiting: ReferenceQueue\.remove|parked: LockSupport\.park < AbstractQueuedSynchronizer\$ConditionObject\.await < EventQueue|timed-waiting: AWTAutoShutdown)/;
    const busy: string[] = [];
    for (const t of th.live ?? []) { const k = `${t.yielding ? 'yielding' : t.state}: ${whereIs(t)}`; if (!IDLE.test(k)) busy.push(k); }
    const j = idleTotal(); say(`  java ${(time() - trail.at).toFixed(0)}: ${(j - why.javaAt).toFixed(0)} ms; ${busy.join(' | ')}`); why.javaAt = j;
  }
  if (!s) { say(`  engine ${(time() - trail.at).toFixed(0)}: state ${p.state}, no session`); return; }
  let blocked = '?'; try { blocked = String(p.readerBlocked(s)); } catch { /* */ }
  say(`  engine ${(time() - trail.at).toFixed(0)}: state ${p.state}${p.wantPlaying ? ' (wants playing)' : ''}${p.held ? ' held' : ''}, video ${s.videoState}, presenter ${p.presenter?.size}${p.presenter?.current ? '+current' : ''}, queue ${s.decoder?.queueSize}, pending ${s.pendingVideo?.length}, eof ${s.eof}, flush ${s.flushStarted}, blocked ${blocked}, audio ${s.audioActive}, clock ${p.clock?.mode} ${(p.clock?.nowUs() / 1e6).toFixed(2)} s, read ${s.pipeline?.readUs !== undefined ? (s.pipeline.readUs / 1e6).toFixed(2) : '-'}`);
}
/** Each frame in the 8 s after a key: every live Java thread's state and place, counted. */
function sampleThreads(): void {
  const th: any = bdjHandle()?.runtime?.jvm?.threads;
  if (!th) return;
  why.samples++;
  for (const t of th.live ?? []) {
    const state = t.yielding ? 'yielding' : t.state;
    const k = `${state}: ${whereIs(t)}`;
    why.states.set(k, (why.states.get(k) ?? 0) + 1);
  }
}
g.clearTimeout = (id: number): void => { timers = timers.filter((t) => t.id !== id); };
g.setInterval = (fn: () => void, ms = 0): number => { const id = nextTimer++; const again = (): void => { timers.push({ id, due: time() + ms, fn: () => { again(); fn(); } }); }; again(); return id; };
g.clearInterval = g.clearTimeout;

function blob(bytes: Uint8Array, size: number): Blob {
  const make = (from: number, to: number): any => ({
    size: Math.max(0, to - from),
    slice: (a = 0, b?: number) => make(Math.min(to, from + a), Math.min(to, b === undefined ? to : from + b)),
    arrayBuffer: async () => { const out = new Uint8Array(Math.max(0, to - from)); out.set(bytes.subarray(Math.min(from, bytes.length), Math.min(to, bytes.length))); return out.buffer; },
    stream: () => { let sent = false; return { getReader: () => ({ read: async () => { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes.subarray(Math.min(from, bytes.length), Math.min(to, bytes.length)) }; }, cancel: async () => undefined }) }; },
  });
  return make(0, size);
}
function unpack(pack: Uint8Array): Array<readonly [string, Blob]> {
  let nl = 0; while (pack[nl] !== 10) nl++;
  const index: Array<{ path: string; size: number; kept: number }> = JSON.parse(new TextDecoder().decode(pack.subarray(0, nl)));
  let at = nl + 1;
  return index.map((f) => { const b = blob(pack.subarray(at, at + f.kept), f.size); at += f.kept; return [f.path, b] as const; });
}

const HELD: number = (globalThis as any).HELD > 0 ? (globalThis as any).HELD : 12;
const events: EngineEvent[] = [];
const drawn = [0, 0]; let keys = 0;
/** A plane's changed rectangle goes to the app's layer for it (0 subtitles, 1 the menu), as the real compositor uploads it. */
function overlay(which: number, plane: any): void {
  const d = plane.takeDirty();
  if (!d) return;
  const x = Math.max(0, d.x); const y = Math.max(0, d.y);
  const w = Math.min(plane.width, d.x + d.w) - x; const h = Math.min(plane.height, d.y + d.h) - y;
  if (w <= 0 || h <= 0) return;
  // the plane's own bytes (Y, Cr, Cb, T a pixel) for the rectangle: the app turns them into colours, which took the
  // script a third of a second for a whole screen
  const px: Uint8Array = plane.px; const row = w * 4;
  const raw = new Uint8Array(row * h);
  for (let j = 0; j < h; j++) { const at = ((y + j) * plane.width + x) * 4; raw.set(px.subarray(at, at + row), j * row); }
  overlayRect(which, raw, x, y, w, h, plane.width, plane.height, plane.matrix === 'bt601');
  drawn[which]!++;
}
const sent = { units: 0, bytes: 0, keys: 0, flushes: 0 };

// ---- BD-J on this thread ----
// A macrotask queue: the JVM yields to it every few dozen time slices, and messages between the engine and Java go
// through it. The app calls idle() again and again for the rest of each frame while it holds work; each call returns
// before the next, so the promises a turn settles run in between.
const immediates: Array<() => void> = [];
g.setImmediate = (fn: () => void): number => { immediates.push(fn); return 0; };
declare const idleWorst: () => number; declare const idleTotal: () => number;
/** Runs the timers that are due now (frame() and idle() both do, so a sleep ends when it is due, not at the next frame). */
function runDueTimers(): void {
  const a = time();
  const due = timers.filter((t) => t.due <= a);
  if (due.length) { timers = timers.filter((t) => t.due > a); for (const t of due) t.fn(); }
}
let timersLive = false;
/** Whether a turn is queued, asked by the app after idle()'s promise jobs have run (they queue Java's next turn). */
g.hasWork = (): boolean => immediates.length > 0;
g.idle = (): boolean => { g.javaMail(); if (timersLive && !(globalThis as any).TIMERS_AT_FRAME) runDueTimers(); const batch = immediates.splice(0); for (const f of batch) f(); return immediates.length > 0; };
/** Milliseconds to the earliest timer (-1: none, or timers are not running), for the app to wait no longer than that. */
g.nextTimerMs = (): number => { if (!timersLive || (globalThis as any).TIMERS_AT_FRAME || !timers.length) return -1; let d = Infinity; for (const t of timers) if (t.due < d) d = t.due; return Math.max(0, d - time()); };
/** The last key press: every drawing in the eight seconds after it is logged, to time a change of menu. */
const trail = { at: 0, busy: 0 };
/** `--trail`: the lines and samples after each key (they cost time in the very frames they describe); else a summary. */
const TRAIL = !!(globalThis as any).TRAIL;
/** Each drawing's gap from the one before since the last key, with Java's and the frame loop's share of it (ms). */
const gaps = { gap: [] as number[], java: [] as number[], frame: [] as number[] };
/** The previous drawing after a key (or the key): its time, Java's total and the frame loop's total then. */
const gapAt = { t: 0, java: 0, frame: 0 };
const bdjStat = { boots: 0, turns: 0, draws: 0, keys: 0, bootMs: 0, firstDrawMs: 0, lastKeyAt: 0, busyAtKey: 0, keyToDraw: [] as string[], javaAtBoot: null as ReturnType<typeof javaNow> };
/** The last key's change: Java's counters at the key, and the drawings after it (their times from the key, ms). */
const change = { key: '', at: null as ReturnType<typeof javaNow>, last: null as ReturnType<typeof javaNow>, draws: [] as number[], busy: 0, javaMs: 0 };
/**
 * Bytecodes in each of Java's time slices. The scheduler lets the event loop in every 50 slices; at its usual 10,000
 * that was a quarter of a second without a JIT, which held up the picture and the sound.
 */
const SLICE: number = (globalThis as any).BDJ_SLICE > 0 ? (globalThis as any).BDJ_SLICE : 1000;
let bdjHandle = (): any => null;
/**
 * Native mode: the C module compiled into the app (Sources/NativeLoop.swift) runs Java's threads, with the heap on the
 * app's block and the natives in C (inflate, drawing, pixels, PNG rows, the plane copy), as the Mac native host runs
 * them (tools/bdj-bench/native-host). Off with `--bdj-ts`, or when the app could not reserve the block: then the
 * TypeScript interpreter runs Java, with the app's own Swift loops for inflate, drawing and the plane.
 */
const bdjNative = appNative();
say(typeof bdjNative === 'string' ? `BD-J: TypeScript mode (${bdjNative})` : 'BD-J: native mode (the C loop, natives in C)');
say(`BD-J: verifier ${verifyRequested() ?? 'on (default)'}`);
/**
 * A thread for Java (the default in native mode; `--one-thread` turns it off): the BD-J worker runs in Java's own script engine
 * (js/java.ts), and this engine only exchanges messages with it and shares the registers, the status block and the plane.
 */
const JAVA_THREAD = !!g.JAVA_THREAD && typeof bdjNative !== 'string';
if (g.JAVA_THREAD) say(JAVA_THREAD ? "BD-J: on a thread of its own" : "BD-J: a thread for Java needs native mode; Java stays on this thread");
/** The worker now running on Java's thread, by its number: an earlier session's late messages are dropped. */
let javaCurrent: any = null; let javaWorkers = 0;
function javaWorker(): any {
  const id = ++javaWorkers;
  const worker: any = {
    id, onmessage: null,
    postMessage: (m: any) => {
      if (m?.type === 'boot') bdjStat.javaAtBoot = javaNow();
      sendMail({ w: id, m });
    },
    terminate: () => { sendMail({ w: id, m: { type: '$terminate' } }); if (javaCurrent === worker) javaCurrent = null; },
  };
  javaCurrent = worker;
  bdjStat.boots++; bdjStat.bootMs = time(); bdjStat.firstDrawMs = 0;
  say("BD-J: a worker on Java's thread");
  return worker;
}
/** Java's messages for the player, handed on as a worker's onmessage would be (the app calls this as they arrive). */
g.javaMail = (): void => {
  if (!JAVA_THREAD) return;
  for (const x of takeMail() as Array<{ w: number; m: unknown }>) if (javaCurrent?.id === x.w) javaCurrent.onmessage?.({ data: x.m });
};
/** Whether the heap is on the app's block yet (the first BD-J boot lays it, hostModule; one heap a process). */
let nativeHeap = false;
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
/** The exit counters and the collections now, in native mode (null in the TypeScript mode). */
function javaNow(): { stats: number[]; collections: number; collectMs: number } | null {
  if (typeof bdjNative === 'string') return null;
  // the heap's own figures are Java's engine's to read when it has a thread of its own
  const h = JAVA_THREAD ? { collections: 0, collectMs: 0 } : heapStats();
  return { stats: bdjNative.stats_peek(), collections: h.collections, collectMs: h.collectMs };
}
/** One log line of what Java did between two readings of javaNow: the exits by kind and the collections. */
function javaLine(from: ReturnType<typeof javaNow>, to: ReturnType<typeof javaNow>): string {
  if (to === null) return `collections ${heapStats().collections}`;
  return `${exitsLine(from?.stats ?? null, to.stats)}; collections ${to.collections - (from?.collections ?? 0)} (${(to.collectMs - (from?.collectMs ?? 0)).toFixed(0)} ms)`;
}
/**
 * java.util.zip.Inflater over the app's zlib (Sources/Zlib.swift), in place of the JVM's own inflate: the input range
 * is the Inflater's buf/off/len fields, and off/len move on by what zlib consumed, as the JDK's native does.
 */
declare const zInit: (nowrap: boolean) => number; declare const zError: () => string; declare const zAdler: (id: number) => number;
declare const zReset: (id: number) => void; declare const zEnd: (id: number) => void;
declare const zInflate: (id: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number) => number[];
function appInflater(table: any): void {
  // the views are taken after the last allocation of the call (getField allocates nothing) and before the setFields
  const bytes = (a: any): Uint8Array => { const d = arrayBytes(a); return new Uint8Array(d.buffer, d.byteOffset, d.length); };
  table.register({
    'java/util/zip/Inflater.init(Z)J': (_ctx: any, nowrap: number) => BigInt(zInit(nowrap === 1)),
    'java/util/zip/Inflater.inflateBytes(J[BII)I': (ctx: any, self: any, addr: bigint, b: any, off: number, len: number) => {
      const jvm = ctx.jvm;
      if (b === null) return jvm.throwNew('java/lang/NullPointerException');
      if (off < 0 || len < 0 || off + len > arrayLength(b)) return jvm.throwNew('java/lang/ArrayIndexOutOfBoundsException');
      const buf = jvm.getField(self, 'buf', '[B');
      const inOff = jvm.getField(self, 'off', 'I') as number; const inLen = jvm.getField(self, 'len', 'I') as number;
      const [n, used, flags] = zInflate(Number(addr), buf === null ? null : bytes(buf), inOff, buf === null ? 0 : inLen, bytes(b), off, len) as [number, number, number];
      if (n < 0) return jvm.throwNew('java/util/zip/DataFormatException', zError());
      jvm.setField(self, 'off', 'I', inOff + used);
      jvm.setField(self, 'len', 'I', inLen - used);
      if (flags & 1) jvm.setField(self, 'finished', 'Z', 1);
      if (flags & 2) jvm.setField(self, 'needDict', 'Z', 1);
      return n;
    },
    'java/util/zip/Inflater.getAdler(J)I': (_ctx: any, addr: bigint) => zAdler(Number(addr)) | 0,
    'java/util/zip/Inflater.reset(J)V': (_ctx: any, addr: bigint) => { zReset(Number(addr)); },
    'java/util/zip/Inflater.end(J)V': (_ctx: any, addr: bigint) => { zEnd(Number(addr)); },
  });
}
/**
 * The graphics plane's draw (updateGraphicN) with its copy in the app: the same clipping, opaque count and dirty
 * rectangle as GraphicsPlaneWriter.draw, the pixel loop in Sources/Pixels.swift.
 */
declare const pxPlaneDraw: (plane: ArrayBuffer, argb: Int32Array, stride: number, x0: number, y0: number, x1: number, y1: number) => number;
const planeDraw = GraphicsPlaneWriter.prototype.draw;
(GraphicsPlaneWriter.prototype as any).draw = function (this: any, argb: Int32Array, stride: number, x0: number, y0: number, x1: number, y1: number, copy?: unknown): void {
  // native mode: the module's C copy into the plane the app mapped (kernels.ts planeRowsCopy), the package's own path
  if (copy !== undefined) return planeDraw.call(this, argb, stride, x0, y0, x1, y1, copy as any);
  const cx0 = Math.max(0, x0), cy0 = Math.max(0, y0), cx1 = Math.min(1919, x1), cy1 = Math.min(1079, y1);
  if (cx1 < cx0 || cy1 < cy0) return;
  this.lock();
  try {
    Atomics.add(this.header, 10, pxPlaneDraw(this.buffer, argb, stride, cx0, cy0, cx1, cy1));
    this.px0 = Math.min(this.px0, cx0); this.py0 = Math.min(this.py0, cy0);
    this.px1 = Math.max(this.px1, cx1); this.py1 = Math.max(this.py1, cy1);
  } finally { this.unlock(); }
};
// --bdj-profile: bytecodes per Java method until the first drawing, the twelve busiest by class and method
const profile = (globalThis as any).BDJ_PROFILE ? { bytecodes: new Map<any, number>(), calls: new Map<any, number>() } : null;
const profileKeys = (globalThis as any).BDJ_PROFILE === 'keys';
if (profile && !profileKeys) setBytecodeProfile(profile);
function reportProfile(): void {
  if (!profile) return;
  setBytecodeProfile(null);
  const total = [...profile.bytecodes.values()].reduce((a, b) => a + b, 0);
  const byClass = new Map<string, number>();
  for (const [m, n] of profile.bytecodes) { const c = m.cls.name.split('/').slice(0, -1).join('/') || '(default)'; byClass.set(c, (byClass.get(c) ?? 0) + n); }
  say(`BD-J profile: ${(total / 1e6).toFixed(1)} M bytecodes; packages: ` + [...byClass].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c, n]) => `${c} ${(100 * n / total).toFixed(0)}%`).join(', '));
  const top = [...profile.bytecodes].sort((a, b) => b[1] - a[1]).slice(0, 40);
  for (const [m, n] of top) say(`  ${(100 * n / total).toFixed(1)}% ${m.cls.name.split('/').pop()}.${m.name}${m.desc ?? m.descriptor ?? ''} (${profile.calls.get(m) ?? 0} calls)`);
}
/**
 * Java runs several times slower here than in a browser with a JIT, so a disc gets 60 s, not 20, to show something or
 * pick a playlist before the player falls back to its title list (the session's selectTimeoutMs).
 */
function slowerStart(p: any): any {
  return { ...p, createSession: (deps: any) => p.createSession({ ...deps, selectTimeoutMs: 60_000 }) };
}
/** Time spent in each native method (its synchronous part), for the log: where Java's long turns go. */
const nativeMs = new Map<string, { ms: number; n: number }>();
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
/** The engine's end and Java's end of one in-process BD-J worker, as the bdj-trace replay joins them. */
function bdjWorker(): any {
  if (!JAVA_THREAD) return localWorker();
  // which worker is known at the boot message: a NAS disc's goes to Java's thread, a bundled disc's stays here
  let inner: any = null;
  const worker: any = {
    onmessage: null,
    postMessage: (m: any) => {
      if (!inner) {
        const remote = m?.type !== 'boot' || m.disc?.kind === 'remote';
        if (!remote) say("BD-J: a bundled disc's files cannot cross to Java's thread; Java stays on this one");
        inner = remote ? javaWorker() : localWorker();
        inner.onmessage = (e: any) => worker.onmessage?.(e);
      }
      inner.postMessage(m);
    },
    terminate: () => inner?.terminate(),
  };
  return worker;
}
function localWorker(): any {
  let closed = false; let handle: any = null;
  bdjHandle = (): any => handle;
  const port: BdjPort = { onmessage: null, postMessage: (m: any) => g.setImmediate(() => { if (!closed) worker.onmessage?.({ data: m }); }) };
  const worker: any = {
    onmessage: null,
    postMessage: (m: any) => {
      // native mode: the heap goes on the app's block at the sizes the runtime will ask its JVM for, before the JVM is
      // made, and every JVM made without a module of its own takes the module whose memory the heap is on (jvm.ts,
      // environment.ts), as the Mac host's disc bench does
      if (m?.type === 'boot' && typeof bdjNative !== 'string' && !nativeHeap) {
        const t0 = now();
        let module: ReturnType<typeof hostModule>;
        try { module = hostModule(bdjNative, runtimeHeapSizes(m.memory)); } catch (e) { say(`BD-J: the heap could not go on the app's block: ${String((e as Error)?.stack ?? e).slice(0, 600)}`); throw e; }
        g.process = { env: { ...(g.process?.env ?? {}), BDJ_NATIVE: '1' } };
        nativeHeap = true;
        bdjNative.stats_start();
        say(`BD-J: the heap on the app's block in ${(now() - t0).toFixed(0)} ms, ${(module.memory.buffer.byteLength / 1048576).toFixed(0)} MB open; plane copy ${module.planeCopy ? 'in C' : 'ABSENT'}, inflate state in ${module.hostStreams ? 'host memory' : 'the heap'}`);
      }
      if (m?.type === 'boot') bdjStat.javaAtBoot = javaNow();
      g.setImmediate(() => { if (!closed) port.onmessage?.({ data: m } as any); });
    },
    terminate: () => { closed = true; handle?.runtime?.jvm.threads.halt(); },
  };
  bdjStat.boots++; bdjStat.bootMs = time(); bdjStat.firstDrawMs = 0;
  handle = runBdjWorker(port, {
    // the TypeScript mode keeps the app's own Swift loops for inflate and drawing; native mode leaves those to the
    // package's natives, which call C, and keeps only what the package has no intrinsic for
    extraIntrinsics: (table: any) => {
      registerClassLibraryIntrinsics(table);
      if (typeof bdjNative === 'string') { appInflater(table); table.intrinsify(appDrawingIntrinsics); }
      table.intrinsify(appPixelIntrinsics); table.intrinsify(fillIntrinsics); timeNatives(table);
    },
    loadFreeType: () => { const t0 = now(); return loadFreeType(readBin('freetype.wasm')).then((f) => { say(`BD-J: FreeType ready in ${(now() - t0).toFixed(0)} ms`); return f; }); },
    loadDefaultFont: async () => readBin('default-font.ttf'),
    createStore: () => new MemoryBdjStore(),
    fetch: g.fetch,
  } as any);
  say('BD-J: a worker on this thread');
  return worker;
}
/**
 * The BD-J plane's changed rectangle goes to the app as the plane holds it (ARGB words, read natively): converting the
 * pixels here took a quarter of a second for a whole screen without a JIT. One thread, so the writer never holds the
 * plane's lock while this runs; the dirty rectangle is taken and cleared as the reader's copyDirtyInto does.
 */
declare const overlayArgb: (which: number, plane: ArrayBuffer, x: number, y: number, w: number, h: number, planeW: number, planeH: number) => void;
let bdjPlane: any = null; let bdjShown = false;
declare const napUs: (us: number) => void;
function drawBdj(plane: any): void {
  const hd = new Int32Array(plane.buffer, 0, 16);
  const all = bdjPlane !== plane;
  // with a thread for Java the plane's lock (its header's first word) is taken while the changed rectangle is read
  // and copied to the screen, as the package's reader takes it; Java holds it only for a draw, so the wait is short,
  // and a frame that cannot have it leaves the drawing to the next
  if (JAVA_THREAD) {
    const until = now() + 3;
    while (Atomics.compareExchange(hd, 0, 0, 1) !== 0) { if (now() >= until) return; napUs(100); }
  }
  try { drawBdjLocked(plane, hd, all); } finally { if (JAVA_THREAD) Atomics.store(hd, 0, 0); }
  const shown = bdjPlane === plane && plane.visible();
  if (shown !== bdjShown) {
    bdjShown = shown; if (!shown) overlayHide(2);
    // Java drawing on the screen counts as a menu up: select is OK to it, and back closes the pop-up the viewer opened
    if (!shown && !menuUp) popupAsked = false;
    say('BD-J plane ' + (shown ? 'shown' : 'hidden'));
    menuShown(menuUp || shown, (menuUp || shown) && popupAsked);
  }
}
function drawBdjLocked(plane: any, hd: Int32Array, all: boolean): void {
  let x0 = hd[3]!, y0 = hd[4]!, x1 = hd[5]!, y1 = hd[6]!;
  if (all || x1 >= 0) {
    hd[3] = 1920; hd[4] = 1080; hd[5] = -1; hd[6] = -1;
    if (all) { x0 = 0; y0 = 0; x1 = 1919; y1 = 1079; }
    if (x1 >= x0 && y1 >= y0) {
      plane.copied = hd[9]; // what copiedVersion() reports to the player
      bdjPlane = plane;
      const width = hd[1]!, height = hd[2]!;
      overlayArgb(2, plane.buffer, x0, y0, x1 - x0 + 1, y1 - y0 + 1, width || 1920, height || 1080);
      bdjStat.draws++;
      if (!bdjStat.firstDrawMs) {
        bdjStat.firstDrawMs = time(); if (!profileKeys) reportProfile();
        say(`BD-J: first drawing ${((bdjStat.firstDrawMs - bdjStat.bootMs) / 1000).toFixed(1)} s after the start (Java busy ${(idleTotal() / 1000).toFixed(1)} s of it), plane ${width}x${height}`);
        say(`BD-J start-up: ${javaLine(bdjStat.javaAtBoot, javaNow())}`);
      }
      if (trail.at && time() - trail.at < 8000) {
        const gap = time() - gapAt.t; const gj = idleTotal() - gapAt.java; const gf = why.frameMs - gapAt.frame;
        gaps.gap.push(gap); gaps.java.push(gj); gaps.frame.push(gf);
        parts.frame = why.frameMs; split.last = { ...parts };
        if (TRAIL) say(`  drawing ${(time() - trail.at).toFixed(0)} ms after the key (Java ${(idleTotal() - trail.busy).toFixed(0)} ms); gap ${gap.toFixed(0)}: Java ${gj.toFixed(0)}, frame loop ${gf.toFixed(0)}, rest ${(gap - gj - gf).toFixed(0)}`);
        gapAt.t = time(); gapAt.java = idleTotal(); gapAt.frame = why.frameMs;
        change.draws.push(time() - trail.at); change.last = javaNow(); change.javaMs = idleTotal() - trail.busy;
      }
      if (bdjStat.lastKeyAt) { bdjStat.keyToDraw.push(`${(time() - bdjStat.lastKeyAt).toFixed(0)} (Java ${(idleTotal() - bdjStat.busyAtKey).toFixed(0)})`); bdjStat.lastKeyAt = 0; }
    }
  }
}
const player = new Player({
  emit: (e: EngineEvent) => { events.push(e); if ((e as any).type === 'remoteTokenNeeded') renewToken('the NAS asked'); if ((e as any).type === 'audioDecoding') say('sound: ' + (e as any).description + ' (' + (e as any).part + ')'); if ((e as any).type === 'error' || (e as any).type === 'unsupported') say('engine: ' + JSON.stringify(e).slice(0, 300)); if ((e as any).type === 'state') state = (e as any).state; if ((e as any).type === 'menuActive') { menuUp = (e as any).active; say('menu ' + (menuUp ? 'up' : 'down') + (popupAsked ? ' (pop-up asked)' : '')); if (!menuUp) popupAsked = false; menuShown(menuUp, menuUp && popupAsked); } if ((e as any).type === 'chapters') { say('playlist ' + (e as any).playlistId); if (g.DEMO && (e as any).playlistId === '00000') for (const [at, key] of [[10, 'popup'], [12, 'down'], [13, 'right'], [18, 'popup']] as const) g.setTimeout(() => { keys++; void player.handle({ type: 'menuKey', key } as any); }, at * 1000); g.setTimeout(() => void player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } } as any).catch(() => undefined), 1500); } if ((e as any).type === 'notice' || (e as any).type === 'error') say(JSON.stringify(e).slice(0, 200)); },
  videoCodecApi: {
    // the hardware decoder shows each picture itself at its time; the engine is told at once that it came out
    // It also holds back word of the last HELD pictures, as a decoder with pictures still inside it would: the engine
    // keeps eight decoded pictures ahead, a third of a second, and a busy moment in the script longer than that showed
    // as a stutter. With these the hardware has most of a second in hand.
    // a new decoder is a new stream (a seek or another playlist): the pictures the screen still holds from the last one
    // go first, or they keep their later times ahead of the new ones and the picture freezes on the old stream
    // The first picture of a stream is told at once: the player starts its clock only when one has come out, and a
    // clip shorter than HELD pictures (a menu's third-of-a-second transition) would otherwise never start.
    create: (init: any) => { vtFlush(); sent.flushes++; const held: any[] = []; let first = true; const out = (c: any): void => init.output({ timestamp: c.timestamp, displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080, close: () => undefined }); return { state: 'unconfigured', decodeQueueSize: 0, hevc: false, configure(config: any) { this.state = 'configured'; this.hevc = /^(hvc|hev)/.test(config?.codec ?? ''); say('video ' + config?.codec); },
      decode(chunk: any) { vtDecode(chunk.data, chunk.timestamp, chunk.type === 'key', this.hevc); sent.units++; sent.bytes += chunk.data.length; if (chunk.type === 'key') sent.keys++; if (first) { first = false; out(chunk); } else { held.push(chunk); if (held.length > HELD) out(held.shift()); } }, // not a Java object
      async flush() { while (held.length) out(held.shift()); vtDrain(); }, reset() { held.length = 0; first = true; this.state = 'unconfigured'; vtFlush(); sent.flushes++; }, close() { this.state = 'closed'; } }; },
    isConfigSupported: async (config: any) => ({ supported: true, config }),
    makeChunk: (init: any) => init,
  },
  nowMs: () => time(),
  fetch: g.fetch,
  requestFrame: () => undefined,
  createAudioDecoder: createAudioDecoderFactory(() => loadAudioWasm(readBin('audio.wasm'))),
  createCompositor: () => ({ resize: () => undefined, drawVideo: () => undefined, drawPg: (p: any) => overlay(0, p), drawIg: (p: any) => overlay(1, p),
    drawBdj, clearBdj: () => { bdjPlane = null; bdjShown = false; overlayHide(2); } }),
  bdj: slowerStart({
    ...seikouBdjProvider({
      missing: [],
      createWorker: bdjWorker,
      loadClassLibrary: async () => { const t0 = now(); const c = { rt: readBin('rt-bdj.jar'), libbluray: readBin('libbluray-j2se.jar'), libblurayAwt: readBin('libbluray-awt-j2se.jar') }; say(`BD-J: class library read in ${(now() - t0).toFixed(0)} ms`); return c; },
    } as any),
    // native mode: the plane is the app's own mapping, which the module's C copy writes, made new for each session as a
    // browser's is (the Mac host's sessionPlane)
    ...(typeof bdjNative !== 'string' ? { createGraphicsPlane: () => new GraphicsPlaneReader(sessionPlane(bdjNative)) } : {}),
  }),
  bdjLog: (line: string) => { if (/error|exception|fail/i.test(line)) say('BD-J log: ' + line.slice(0, 160)); },
  setTimer: (ms: number, fn: () => void) => { const id = g.setTimeout(fn, ms); return () => g.clearTimeout(id); },
} as any);

const ring = createRing(48_000, 2); const views = ringViews(ring);
/** Frames kept queued in the app's audio output ahead of what it has played. */
const AHEAD = 0.35 * 48_000;
let pushed = 0; let lead = 0; let peak = 0;
/**
 * Hands the output `need` frames of the ring, as the ring's own renderChannels would (heartbeat, a discard asked for,
 * silence when not playing or short, the underrun count, the read counter), but the samples are copied by the app,
 * not by a script loop over each one. The peak of what was handed over.
 */
function pushFromRing(need: number): number {
  const { counters, control, data, capacity } = views;
  Atomics.add(control, Control.Heartbeat, 1);
  // the counters: frames written at 0, frames read at 1 (ring.ts)
  if (Atomics.load(control, Control.DiscardRequest) === 1) {
    Atomics.store(counters, 1, Atomics.load(counters, 0));
    Atomics.store(control, Control.DiscardRequest, 0);
  }
  if (Atomics.load(control, Control.Playing) !== 1) return audioPushRing(data, 0, 0, capacity, need);
  const read = Number(Atomics.load(counters, 1));
  const available = Math.max(0, Math.min(need, Number(Atomics.load(counters, 0)) - read));
  if (available < need && Atomics.load(control, Control.Draining) !== 1) Atomics.add(control, Control.Underruns, 1);
  Atomics.store(counters, 1, BigInt(read + need));
  return audioPushRing(data, read % capacity, available, capacity, need);
}
let state = ''; let movedAt = 0; let still = 0; let menuUp = false;
declare const menuShown: (up: boolean, popup: boolean) => void; let popupAsked = false; declare const showPaused: (paused: boolean) => void;
let open = false; let lastUs = -1; let lastSay = 0; let worst = 0; let work = 0;
// fetch over the app's HTTP: what the engine's NAS reader needs of it (a Range, a signal, status, headers, bytes)
declare const netStart: (id: number, url: string, range: string, auth: string, body: string) => void; declare const authJwk: () => string; declare const authSign: (text: string) => string; declare const storeGet: (k: string) => string; declare const storeSet: (k: string, v: string) => void; declare const netCancel: (id: number) => void; declare const netTake: () => Array<[number, number, Uint8Array, string]>;
const waiting = new Map<number, { res: (v: any) => void; rej: (e: any) => void }>(); let netId = 1;
const net = { requests: 0, bytes: 0 };
g.fetch = (url: any, init: any = {}): Promise<any> => new Promise((res, rej) => {
  const id = netId++;
  if (init.signal?.aborted) { rej(init.signal.reason ?? new DOMException('aborted', 'AbortError')); return; }
  if (why.on) {
    // after a key: each read's kind of file (its extension only, never a path), its size and how long it took
    const at = time(); const k = (time() - trail.at).toFixed(0);
    const seg = decodeURIComponent(String(url).split('?')[0]!.split('/').pop() ?? ''); const ext = /\.([A-Za-z0-9]{1,5})$/.exec(seg)?.[1]?.toLowerCase() ?? '-';
    const m = /bytes=(\d+)-(\d*)/.exec(init.headers?.Range ?? ''); const size = m ? (m[2] ? `${Number(m[2]) - Number(m[1]) + 1} B` : 'to the end') : 'whole';
    const done = (how: string): void => { if (why.on) say(`  net ${k}: ${ext} ${size}, ${how} after ${(time() - at).toFixed(0)} ms`); };
    const r0 = res; const j0 = rej;
    res = ((v: any) => { done('answered ' + (v?.status ?? '')); r0(v); }) as any; rej = ((e: any) => { done('failed'); j0(e); }) as any;
  }
  waiting.set(id, { res, rej });
  netStart(id, String(url), init.headers?.Range ?? '', init.headers?.Authorization ?? '', typeof init.body === 'string' ? init.body : '');
  init.signal?.addEventListener('abort', () => { if (waiting.delete(id)) { netCancel(id); rej(init.signal.reason ?? new DOMException('aborted', 'AbortError')); } });
});
// Java's calls into the player and the player's word back to Java, logged in the 8 s after a key (not the frequent
// position reports): the name, the arguments (playlist ids and numbers), and when a call's promise settles
{
  const t = (): string => (time() - trail.at).toFixed(0);
  const short = (a: unknown[]): string => JSON.stringify(a).slice(0, 80);
  const orig = (player as any).bdjPort.bind(player);
  (player as any).bdjPort = (live?: () => boolean) => {
    const port = orig(live);
    for (const k of Object.keys(port)) {
      const f = port[k];
      if (typeof f !== 'function' || k === 'currentClipTime45' || k === 'playlistOpen') continue;
      port[k] = (...a: unknown[]) => {
        if (k === 'setListener' && a[0]) {
          const l: any = a[0];
          for (const lk of Object.keys(l).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(l) ?? {}))) {
            const lf = l[lk];
            if (typeof lf !== 'function' || lk === 'constructor' || lk === 'position') continue;
            l[lk] = (...b: unknown[]) => { if (why.on) say(`  to Java ${t()}: ${lk} ${short(b)}`); return lf.apply(l, b); };
          }
        }
        const on = why.on; const at = t();
        const r = f(...a);
        if (on) say(`  from Java ${at}: ${k} ${short(a)}${r instanceof Promise ? ' (promise)' : ''}`);
        if (on && r instanceof Promise) r.then((v: unknown) => say(`  from Java ${at}: ${k} settled at ${t()} with ${String(v)}`), (e: unknown) => say(`  from Java ${at}: ${k} failed at ${t()}: ${String(e).slice(0, 80)}`));
        return r;
      };
    }
    return port;
  };
}
function netPump(): void {
  for (const [id, status, bytes, retryAfter] of netTake()) {
    const w = waiting.get(id); if (!w) continue; waiting.delete(id);
    if (status === 0) { w.rej(new TypeError('network failed')); continue; }
    net.requests++; net.bytes += bytes.length;
    const text = (): string => new TextDecoder().decode(bytes);
    w.res({ status, ok: status >= 200 && status < 300, headers: { get: (k: string) => (k.toLowerCase() === 'retry-after' && retryAfter ? retryAfter : null), has: (k: string) => k.toLowerCase() === 'retry-after' && !!retryAfter },
      arrayBuffer: async () => bytes.buffer, text: async () => text(), json: async () => JSON.parse(text()) });
  }
}
// The device's own pairing with a NAS: its key is the app's (the keychain), the pairing (base and device id) is kept
// in the app's settings, and a session token comes from signing the NAS's challenge, as the web app does.
const post = (body: unknown): any => ({ method: 'POST', body: JSON.stringify(body) });
async function nasPair(base: string, code: string): Promise<void> {
  const jwk = authJwk(); if (!jwk) throw new Error('no device key');
  const r = await g.fetch(base + 'pair/redeem', post({ code: code.trim().toUpperCase(), deviceName: 'Apple TV', publicKeyJwk: JSON.parse(jwk) }));
  if (!r.ok) throw new Error('pairing: HTTP ' + r.status);
  const { deviceId, owner } = await r.json();
  storeSet('nas', JSON.stringify({ base, deviceId }));
  say('paired' + (owner ? ' as an owner device' : ''));
}
async function nasToken(): Promise<{ base: string; token: string } | null> {
  const saved = storeGet('nas'); if (!saved) return null;
  const { base, deviceId } = JSON.parse(saved);
  const c = await g.fetch(base + 'session/challenge', post({ deviceId }));
  if (!c.ok) throw new Error('session challenge: HTTP ' + c.status);
  const { challenge } = await c.json();
  const s = await g.fetch(base + 'session', post({ deviceId, challenge, signature: authSign(challenge) }));
  if (!s.ok) throw new Error('session: HTTP ' + s.status);
  return { base, token: (await s.json()).token };
}
let session: { base: string; token: string } | null = null;
let renewing = false;
function renewToken(why: string): void {
  if (renewing) return; renewing = true;
  nasToken().then((t) => { if (t) { session = t; tokens++; say('new session token (' + why + ')'); return player.handle({ type: 'remoteToken', token: t.token } as any); } })
    .catch((e) => say('token renewal failed ' + e)).then(() => { renewing = false; });
}
let tokens = 0;
g.frame = (): void => {
  g.javaMail();
  netPump();
  g.uiPump?.();
  { const th = bdjHandle()?.runtime?.jvm?.threads; if (th && th.slice !== SLICE) { th.slice = SLICE; say('BD-J: slices of ' + SLICE + ' bytecodes'); } }
  for (const k of keysTake().split(',')) if (k) remote(k);
  if (!active) { timersLive = false; return; }
  const a = time();
  timersLive = true;
  runDueTimers();
  const afterTimers = time(); parts.timers += afterTimers - a; parts.frames++;
  if (!open) return;
  // the audio ring is drained as the output plays: enough each frame to stay AHEAD of it
  const played = audioPlayed();
  const need = Math.min(24_000, Math.floor(played + AHEAD - pushed));
  if (need >= 128) {
    peak = Math.max(peak, pushFromRing(need));
    pushed += need;
  }
  // what the ring has handed out is heard this much later, so the picture is held back by as much
  lead = (pushed - played) / 48_000 + audioLatency();
  const beforeTick = time(); parts.sound += beforeTick - afterTimers;
  player.tick();
  parts.tick += time() - beforeTick;
  const us: number = (player as any).clock.nowUs();
  // The clock moves in steps (it counts the sound handed over, and some frames hand over none), so a frame on which it
  // has not moved is no pause: the picture's clock stops only when the engine says so, or the clock stands for 0.4 s.
  if (us !== lastUs) { waits.steps.push(Math.round(a - waits.stepAt)); waits.stepAt = a; movedAt = a; } else if (state === 'playing') still++;
  vtClock(us - lead * 1e6, state === 'playing' && a - movedAt < 400);
  lastUs = us;
  const took = time() - a; worst = Math.max(worst, took); work += took; why.frameMs += took;
  if (why.on) { sampleThreads(); if (a - why.engineAt >= 250) { why.engineAt = a; engineLine(); } }
  if (a - lastSay >= 1000) { const r = audioRoute(); if (r !== lastRoute) { lastRoute = r; say('sound out: ' + r); } }
  if (a - lastSay >= 5000) {
    say(`clock ${(us / 1e6).toFixed(1)} s; sent ${sent.units} pictures (${sent.keys} key, ${(sent.bytes / 1e6).toFixed(0)} MB, ${sent.flushes} flushes); script ${(work / 50).toFixed(0)}% of a core, worst frame ${worst.toFixed(0)} ms; network ${net.requests} reads, ${(net.bytes / 1e6).toFixed(0)} MB; subtitles ${drawn[0]}, menu ${drawn[1]}, keys ${keys}; sound ${audioState()}, peak ${peak.toFixed(2)}, ${(played / 48_000).toFixed(1)} s played, ${(lead * 1000).toFixed(0)} ms ahead (${(audioLatency() * 1000).toFixed(0)} ms output); ${vtStatus()}`);
    if (nativeMs.size) { const top = [...nativeMs].sort((a, b) => b[1].ms - a[1].ms).slice(0, 6); say('BD-J natives: ' + top.map(([k, v]) => `${k.replace(/\(.*$/, '').split('/').pop()} ${v.ms.toFixed(0)} ms/${v.n}`).join('; ')); nativeMs.clear(); }
    if (bdjStat.boots && Object.keys(imageStat).length) say('BD-J images: ' + Object.entries(imageStat).map(([k, n]) => `${k} ${n}`).join(', '));
    if (bdjStat.boots) { const k = bdjStat.keyToDraw.splice(0); say(`BD-J: longest Java turn ${idleWorst().toFixed(0)} ms; ${bdjStat.draws} drawings; key to drawing ${k.length ? k.join(', ') + ' ms' : '-'}`); }
    // a key's change, once its eight seconds of drawings are over: how many drawings and how fast they came, Java's
    // time, and in native mode the exits by kind and the collections from the key to its last drawing
    if (change.key && time() - trail.at >= 8000) {
      gapSummary();
      const d = change.draws;
      const span = d.length > 1 ? d[d.length - 1]! - d[0]! : 0;
      const rate = span > 0 ? `${((d.length - 1) * 1000 / span).toFixed(1)} a second from the first to the last` : 'no rate (fewer than two)';
      say(`BD-J change after ${change.key}: ${d.length} drawings, the first ${d.length ? d[0]!.toFixed(0) : '-'} ms and the last ${d.length ? d[d.length - 1]!.toFixed(0) : '-'} ms after the key, ${rate}; Java ${change.javaMs.toFixed(0)} ms`);
      if (change.last !== null || typeof bdjNative === 'string') say(`BD-J change after ${change.key}: ${javaLine(change.at, change.last ?? javaNow())}`);
      say(`BD-J waits after ${change.key}: timers set (ms x count) ${[...waits.timers].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([m, n]) => `${m}x${n}`).join(' ')}; clock steps (ms between moves) ${waits.steps.slice(0, 60).join(' ')}`);
      if (why.samples) {
        const top = [...why.states].sort((x, y) => y[1] - x[1]).slice(0, 16);
        say(`BD-J threads after ${change.key} (${why.samples} frames; share of frames each thread was so):`);
        for (const [k, n] of top) say(`  ${(100 * n / why.samples).toFixed(0)}% ${k}`);
      }
      const late = [...why.late].sort((x, y) => y[1].total - x[1].total).slice(0, 12);
      say(`BD-J timers after ${change.key} (set by, delay: count, mean late, worst late): ` + late.map(([k, e]) => `${k}: ${e.n}, ${(e.total / e.n).toFixed(1)}, ${e.worst.toFixed(0)}`).join('; '));
      why.on = false;
      change.key = '';
    }
    lastSay = a; worst = 0; work = 0; peak = 0; still = 0;
  }
};
// Leaving the app holds playback, and it stays held when the app comes back until the viewer presses play, as other
// players on the television do. Held, time stands still for the engine (its clock and timers read time(), and frame()
// only reads the remote), whatever the disc allows: a disc may refuse a pause, as this one does during its opening.
function hold(): void {
  if (!active) return;
  awaySince = now(); active = false;
  vtClock(lastUs - lead * 1e6, false);
  showPaused(true);
}
function release(): void {
  if (active) return;
  awayMs += now() - awaySince;
  pushed = audioPlayed();
  active = true;
  showPaused(false);
}
g.setActive = (on: boolean): void => {
  say(on ? 'back on screen' : 'left the screen');
  if (!on) hold();
  else { vtResume(); say('after the return: ' + vtStatus().split(';')[0]); } // the hardware decoder gets the pictures it had lost again, so the held picture shows
};
/** The drawings since the last key, in a line: how many, their gaps by size, and the middle Java and frame-loop time of a gap. */
function gapSummary(): void {
  const n = gaps.gap.length;
  if (!change.key || n === 0) return;
  const mid = (v: number[]): number => [...v].sort((x, y) => x - y)[v.length >> 1]!;
  const c = (lo: number, hi: number): number => gaps.gap.filter((g) => g > lo && g <= hi).length;
  say(`BD-J drawings after ${change.key}: ${n}; gaps up to 20 ms ${c(-1, 20)}, to 40 ms ${c(20, 40)}, to 100 ms ${c(40, 100)}, longer ${c(100, Infinity)}; the first ${gaps.gap[0]!.toFixed(0)} ms after the key; a gap's Java ${mid(gaps.java).toFixed(1)} ms and frame loop ${mid(gaps.frame).toFixed(1)} ms in the middle, Java at most ${Math.max(...gaps.java).toFixed(0)} ms`);
  // where the thread's time went from the key to the last drawing, a drawing: Java by part, the other queued work
  // (the player's reading and splitting of the film), and the frame loop by part
  if (n >= 5 && change.at !== null && change.last !== null) {
    const j = javaParts(change.at.stats, change.last.stats);
    const per = (v: number): string => (v / n).toFixed(1);
    const f = split.last;
    const fr = Math.max(1, f.frames - split.key.frames); const pf = (v: number): string => (v / fr).toFixed(1);
    say(`BD-J split after ${change.key} (ms a drawing, ${n} drawings over ${change.draws[n - 1]!.toFixed(0)} ms): Java ${per(j.inside + j.call + j.otherExits + j.collecting)} (inside the loop ${per(j.inside)}, calls out ${per(j.call)}, other exits ${per(j.otherExits)}, collecting ${per(j.collecting)}; between slices, waiting included, ${per(j.between)}); frame loop, ms a frame over ${fr} frames: ${pf(f.frame - split.key.frame)} (timers ${pf(f.timers - split.key.timers)}, sound ${pf(f.sound - split.key.sound)}, player ${pf(f.tick - split.key.tick)})`);
  }
  gaps.gap = []; gaps.java = []; gaps.frame = [];
}
/** The frame loop's time by part since the start, and its readings at the last key and at the last drawing after it. */
const parts = { frame: 0, timers: 0, sound: 0, tick: 0, frames: 0 };
const split = { key: { ...parts }, last: { ...parts } };
/** The remote: play/pause pauses and plays; select opens the pop-up menu when no menu is up; back closes a menu. */
function remote(k: string): void {
  gapSummary();
  parts.frame = why.frameMs; split.key = { ...parts }; split.last = { ...parts };
  keys++; say('key ' + k); bdjStat.keys++; bdjStat.lastKeyAt = time(); bdjStat.busyAtKey = idleTotal(); trail.at = time(); trail.busy = idleTotal();
  waits.timers.clear(); waits.steps = []; waits.stepAt = time();
  why.javaAt = idleTotal(); why.on = TRAIL; why.samples = 0; why.states.clear(); why.late.clear(); gapAt.t = time(); gapAt.java = idleTotal(); gapAt.frame = why.frameMs;
  change.key = k; change.at = javaNow(); change.last = null; change.draws = []; change.javaMs = 0;
  if (profile && profileKeys && bdjStat.keys === 1) { setBytecodeProfile(profile); setTimeout(reportProfile, 25_000); }
  if (k === 'playpause') {
    if (!active) release();
    else if (state === 'paused') { void player.handle({ type: 'play' } as any); showPaused(false); }
    else void player.handle({ type: 'pause' } as any).then(() => { if (state === 'paused') showPaused(true); else hold(); }); // a disc that refuses the pause is held instead
    return;
  }
  if (!active) return;
  const up = menuUp || bdjShown;
  const key = k === 'back' ? 'popup' : k === 'ok' && !up ? 'popup' : k;
  if (k === 'ok' && !up) popupAsked = true; // the menu that comes up next is the pop-up menu
  void player.handle({ type: 'menuKey', key } as any).catch((e) => say('key failed ' + e));
}
// The screens (Sources/Front.swift): the script says what is on screen and takes what they ask.
declare const uiState: (json: string) => void; declare const uiTake: () => string;
const RENDEZVOUS = 'https://bluray-rendezvous.brianhvo02.workers.dev'; // the built-in service, as docs/self-hosting.md names it
let shown: any = { screen: 'starting' };
const front = (o: any): void => { shown = o; uiState(JSON.stringify(o)); };
const fail = (e: any): void => { say('screen: ' + (e?.message ?? e)); front({ ...shown, busy: false, message: String(e?.message ?? e) }); };
async function signedIn(): Promise<{ base: string; token: string } | null> {
  if (!session) { session = await nasToken(); if (session && !renewTimer) renewTimer = g.setInterval(() => renewToken('40 minutes'), 40 * 60_000); }
  return session;
}
let renewTimer = 0;
async function nasGet(path: string): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const s = await signedIn(); if (!s) throw new Error('This device is not paired.');
    const r = await g.fetch(s.base + path, { headers: { Authorization: 'Bearer ' + s.token } });
    if (r.status === 401 && attempt === 0) { session = null; continue; }
    if (!r.ok) throw new Error('The NAS answered ' + r.status + '.');
    return r.json();
  }
}
async function showLibrary(path: string): Promise<void> {
  if (!storeGet('nas')) { front({ screen: 'pair' }); return; }
  front({ screen: 'library', path, folders: shown.screen === 'library' ? shown.folders : [], discs: shown.screen === 'library' ? shown.discs : [], busy: true });
  let l: any;
  try { l = await nasGet('library?path=' + encodeURIComponent(path)); } catch (e: any) { front({ screen: 'library', path, folders: [], discs: [], message: e instanceof TypeError ? 'The NAS cannot be reached.' : String(e?.message ?? e) }); return; }
  front({ screen: 'library', path, folders: (l.folders ?? []).map((f: any) => ({ name: f.name, path: f.path, discs: f.discs ?? 0 })),
    discs: (l.discs ?? []).map((d: any) => ({ id: d.id, name: d.name, kind: ({ dvd: 'DVD', hddvd: 'HD DVD', vcd: 'Video CD', svcd: 'Super Video CD' } as any)[d.format] ?? 'Blu-ray', gb: (d.sizeBytes ?? 0) / 1e9 })) });
}
/**
 * A test's way to a disc without its id (`--ui openpath <folder>/<folder>/<disc>`): from the library's top, into the
 * folder whose name is one of the path's parts, until a disc there has one of those names (or is its folder's only one).
 */
async function openByPath(path: string): Promise<void> {
  const parts = new Set(path.split('/').filter((p) => p !== ''));
  let at = '';
  for (let depth = 0; depth < 8; depth++) {
    const l: any = await nasGet('library?path=' + encodeURIComponent(at));
    const disc = (l.discs ?? []).find((d: any) => parts.has(d.name)) ?? ((l.discs ?? []).length === 1 && at !== '' ? l.discs[0] : undefined);
    if (disc) return openNasDisc(disc.id);
    const folder = (l.folders ?? []).find((f: any) => parts.has(f.name));
    if (!folder) throw new Error('openpath: nothing of that path in ' + (at === '' ? 'the library' : 'the folder reached'));
    parts.delete(folder.name); at = folder.path;
  }
}
async function pairByCode(typed: string): Promise<void> {
  const code = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  front({ screen: 'pair', busy: true });
  let base: string = g.PAIR_NAS;
  if (!base) {
    let r: any;
    try { r = await g.fetch(RENDEZVOUS + '/codes/lookup', post({ code })); } catch { throw new Error('The pairing service cannot be reached.'); }
    if (r.status === 404) throw new Error('That code is not known, or it has run out.');
    if (!r.ok) throw new Error('The pairing service answered ' + r.status + '.');
    base = (await r.json()).routes?.https;
    if (!base) throw new Error('That NAS has no HTTPS address; this app cannot reach it yet.');
  }
  await nasPair(base.endsWith('/') ? base : base + '/', code);
  session = null;
  await showLibrary('');
}
let libraryPath = '';
async function openNasDisc(id: string): Promise<void> {
  if (shown.screen === 'library') { libraryPath = shown.path; front({ ...shown, busy: true, message: '' }); }
  // the last disc opened is kept, so a test's `--ui reopen` can open it again without knowing its id
  if (!id) id = storeGet('last-disc') ?? '';
  const manifest = await nasGet('discs/' + encodeURIComponent(id) + '/manifest');
  storeSet('last-disc', id);
  say(`manifest: ${manifest.files.length} files, ${(manifest.files.reduce((n: number, f: any) => n + f.size, 0) / 1e9).toFixed(1)} GB`);
  vtClear();
  front({ screen: 'playing' });
  await play({ kind: 'remote', base: session!.base + 'discs/' + encodeURIComponent(id) + '/', token: session!.token, manifest });
}
async function play(disc: any): Promise<void> {
  const opening = player.handle({ type: 'open', disc } as any);
  open = true;
  await opening;
  say('disc open');
}
function command(line: string): void {
  const at = line.indexOf(' '); const verb = at < 0 ? line : line.slice(0, at); const arg = at < 0 ? '' : line.slice(at + 1);
  const run = verb === 'pair' ? pairByCode(arg) : verb === 'list' ? showLibrary(arg) : verb === 'open' ? openNasDisc(arg) : verb === 'reopen' ? openNasDisc('') : verb === 'openpath' ? openByPath(arg) : verb === 'openfirst' ? openNasDisc(shown.discs?.find((d: any) => d.name === arg)?.id ?? shown.discs?.[0]?.id)
    : verb === 'close' ? player.handle({ type: 'close' } as any).then(() => { vtClear(); showPaused(false); if (!active) release(); return showLibrary(libraryPath); })
    : verb === 'forget' ? Promise.resolve().then(() => { storeSet('nas', ''); session = null; front({ screen: 'pair' }); }) : Promise.resolve();
  run.catch(fail);
}
g.uiPump = (): void => { for (const line of uiTake().split('\n')) if (line) command(line); };
(async () => {
  await player.handle({ type: 'attachAudio', ring } as any);
  await player.handle({ type: 'attachCanvas', canvas: {} as any } as any);
  if (g.PAIR_BASE) await nasPair(g.PAIR_BASE, g.PAIR_CODE);
  // launch arguments that name a disc play it at once (the measurements); with none, the screens take over
  if (!g.NAS_BASE && !g.NAS_DISC && !g.NAS_FIRST && !g.DISC) { await showLibrary(''); return; }
  front({ screen: 'playing' });
  let disc: any;
  if (!g.NAS_BASE && (g.NAS_DISC || g.NAS_FIRST)) {
    const t = await signedIn(); if (!t) throw new Error('not paired with a NAS');
    let id = g.NAS_DISC;
    if (!id) { // the first disc of the library, looked for two folders deep
      const root = await nasGet('library?path=');
      id = root.discs?.[0]?.id;
      for (const f of root.folders ?? []) { if (id) break; id = (await nasGet('library?path=' + encodeURIComponent(f.path))).discs?.[0]?.id; }
      if (!id) throw new Error('no disc in the library');
    }
    g.NAS_BASE = t.base + 'discs/' + id + '/'; g.NAS_TOKEN = t.token;
    if (g.RENEW_TEST) g.setTimeout(() => renewToken('a test'), 8000);
  }
  if (g.NAS_BASE) {
    const r = await g.fetch(g.NAS_BASE + 'manifest', { headers: { Authorization: 'Bearer ' + g.NAS_TOKEN } });
    if (!r.ok) throw new Error('manifest: HTTP ' + r.status);
    const manifest = await r.json();
    say(`manifest: ${manifest.files.length} files, ${(manifest.files.reduce((n: number, f: any) => n + f.size, 0) / 1e9).toFixed(1)} GB`);
    disc = { kind: 'remote', base: g.NAS_BASE, token: g.NAS_TOKEN, manifest };
  } else disc = { kind: 'files', entries: unpack(readBin(g.DISC + '.pack')) };
  await play(disc);
  if (g.PLAYLIST) await player.handle({ type: 'playPlaylist', playlistId: g.PLAYLIST } as any);
  // a packed disc plays its playlist 00000 at once, but for the owner's own pack and the synthetic BD-J discs, which start as a player starts them
  else if (!g.NAS_BASE && g.DISC !== 'real' && !String(g.DISC).startsWith('disc-bdj')) await player.handle({ type: 'playPlaylist', playlistId: '00000' } as any);
  if (g.AUDIO >= 0) g.setTimeout(() => void player.handle({ type: 'selectAudio', index: g.AUDIO } as any).catch((e: any) => say('audio pick failed ' + e)), 800);
})().catch((e) => say('FAILED ' + (e?.stack ?? e)));
