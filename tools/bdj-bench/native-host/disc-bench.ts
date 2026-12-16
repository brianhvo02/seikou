// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A BD-J disc's Java start-up in the native host (main.swift, JavaScriptCore with its JIT off), on either engine: the
 * real Player with BD-J in process, as tests/bdj/replay-player.ts runs it in Node (fake video decoders, no compressed
 * audio, the bdj-trace harness's player settings, the player's clock stepped ahead as fast as the script keeps up).
 * Run by `sh tools/bdj-bench/native-host/run.sh disc <alias>`, which hands this the disc's folder; the host reads its
 * files where they lie (listFiles, readRange) and the class library and fonts from the repository (readFile).
 *
 * The points measured, each from the open command:
 * - `playlist`: Java's first selectPlaylist reaching the engine (what tests/bdj/bench-startup.ts times);
 * - `drawn`: the first flush of the graphics plane while it is visible (the first frame Java draws that shows);
 * - `settled`: the last flush before the visible plane has been still for 1.5 s (the menu fully drawn).
 * The plane's hash is printed when it is found still (`planeHashes`), so that the two engines' planes can be compared;
 * on the C loop the plane is the host's own mapping, Java's back buffer copied into it by the C module
 * (`planeCopies` counts those copies).
 * A disc may wait for its playlist to reach a time before it draws: the player's clock runs ahead of wall time, so such
 * waits are short, and the time Java ran (`javaMs`) is the figure to compare. With keys (`KEY=right`, or a sequence
 * `KEY=right,ok,up`), the first key goes in once the menu has settled, the player's clock now kept to wall time, and
 * each next one once the plane has been still for 1.5 s again (`STILL=<ms>` changes the wait, for a change with longer
 * pauses between its flushes). `changes` has one entry per key: the key, the span from it to the last flush before the
 * plane went still again (`javaMs` the time Java ran in it; the key's own snapshot when it drew nothing), the flushes in
 * it, and with `PROFILE=natives` each native's own time in it. `change` is the first entry, for older readers.
 *
 * At each point the host's counters are read (host.c): wall time split into the C loop, the JavaScript after each kind
 * of exit, Java's slices outside the loop, collections, the time outside Java's slices and the host asleep, and every
 * exit counted by what it was about. Names are printed only for the class library's classes (loaded by the boot loader
 * from the boot jars); the disc's own code is one bucket, never named. Nothing the disc prints or logs is shown.
 *
 * Arguments (run.sh passes them): <disc folder> <ts|c> [keys] [profile] [still ms], keys comma-separated, profile `natives` (each native's, intrinsic's
 * and loop hook's own time, by a wrapper that adds its own cost), `count` (the TypeScript interpreter's instruction
 * count, which slows it) or `link` (the time the C loop's tables and code take to build, from the functions bundle.mjs
 * wraps). The results are one JSON line after `RESULT `.
 */
import { createRing, renderQuantum, ringViews } from '@seikou/engine/audio/ring';
import { createAudioDecoderFactory } from '@seikou/engine/decode/audio-decoder';
import { loadFreeType, type FreeType } from '@seikou/engine/fonts/freetype';
import { Player } from '@seikou/engine/player';
import type { EngineEvent, MenuKey } from '@seikou/engine/protocol';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { runBdjWorker, type BdjPort, type BdjWorkerHandle } from '@seikou/bdj/bdj-worker';
import { GraphicsPlaneReader, GraphicsPlaneWriter } from '@seikou/bdj/graphics-plane';
import { seikouBdjProvider } from '@seikou/bdj/provider';
import { runtimeHeapSizes } from '@seikou/bdj/runtime';
import { MemoryBdjStore } from '@seikou/bdj/store/bdj-store';
import type { WorkerLike } from '@seikou/bdj/session';
import type { FromBdj, ToBdj } from '@seikou/bdj/worker-protocol';
import { Scheduler } from '@seikou/bdj/jvm/threads';
import { Collector } from '@seikou/bdj/jvm/collector';
import { NativeTable } from '@seikou/bdj/jvm/natives/index';
import { heapStats } from '@seikou/bdj/jvm/store';
import { kernelCounts } from '@seikou/bdj/jvm/native/kernels';
import { setBytecodeProfile, type BytecodeProfile } from '@seikou/bdj/jvm/interpreter';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass } from '@seikou/bdj/jvm/loader';
import { fakeVideoCodecApi } from '../../../tests/helpers/fake-video-decoder';
import { hostModule, hostNative, sessionPlane } from './native-module';

declare const readFile: (path: string, mode: string) => ArrayBuffer;
declare const listFiles: (dir: string) => string | null;
declare const readRange: (path: string, offset: number, length: number) => ArrayBuffer;
declare const print: (s: string) => void;
declare const scriptArgs: string[];
declare const hostExit: (code: number) => void;

const [discDir = '', engine = 'ts', keyArg = '', profile = '', stillArg = ''] = scriptArgs;
const keyList = keyArg.split(',').map((k) => k.trim()).filter((k) => k !== '');
const say = (s: string): void => print(s);
const n = hostNative();
if (n === undefined) throw new Error('disc-bench runs only in the native host');
// nothing the disc prints or logs is shown: the runtime's console lines go nowhere
const quiet = (): void => undefined;
(globalThis as { console: unknown }).console = { log: quiet, warn: quiet, error: quiet, info: quiet, debug: quiet };
const g = globalThis as unknown as Record<string, unknown>;
g['setImmediate'] = (fn: () => void): unknown => setTimeout(fn, 0);

/** The marks host.c charges time to (host.h HOST_MARK_). */
const MARK = { between: 16, slice: 17, collect: 18, idle: 19 } as const;
const KINDS = ['NONE', 'NEEDS_STACK', 'BUDGET', 'RETURNED', 'CALL', 'RESOLVE', 'INIT_CLASS', 'THROW_NEW', 'THROW', 'MONITOR', 'NO_ROOM', 'UNSUPPORTED', 'HOOK', '13', '14', '15', 'between slices', 'slice start', 'collector', 'idle'];
const EXIT_KINDS = 16;
const UNSELECTED = 0x80000000;
const RESOLVE_CATCH = 65536;

// Java's slices, collections and the rest told apart in the counters, in both engines
const proto = Scheduler.prototype as unknown as { execute(t: unknown): void };
const execute = proto.execute;
proto.execute = function (this: unknown, t: unknown): void {
  n.mark(MARK.slice);
  try {
    execute.call(this, t);
  } finally {
    n.mark(MARK.between);
  }
};
const collect = Collector.prototype.collect;
Collector.prototype.collect = function (this: Collector, onFree?: (at: number) => void): number {
  const was = n.mark(MARK.collect);
  try {
    return collect.call(this, onFree);
  } finally {
    if (was >= 0) n.mark(was);
  }
};
Scheduler.timeRuns = true;

/** With `natives`: the time inside each native and intrinsic, by key (its own wrapper's cost included). */
const nativeTime = new Map<string, { calls: number; ms: number }>();
if (profile === 'natives') {
  const timed = <F extends (...a: never[]) => unknown>(key: string, fn: F): F =>
    function (this: unknown, ...a: Parameters<F>): ReturnType<F> {
      const t0 = performance.now();
      try {
        return fn.apply(this, a) as ReturnType<F>;
      } finally {
        const e = nativeTime.get(key) ?? { calls: 0, ms: 0 };
        e.calls++;
        e.ms += performance.now() - t0;
        nativeTime.set(key, e);
      }
    } as F;
  const wrapAll = <F extends (...a: never[]) => unknown>(entries: Readonly<Record<string, F>>, tag: string): Record<string, F> =>
    Object.fromEntries(Object.entries(entries).map(([k, f]) => [k, timed(`${tag} ${k}`, f)]));
  const table = NativeTable.prototype;
  const register = table.register, replace = table.replace, intrinsify = table.intrinsify, hookLoops = table.hookLoops;
  table.register = function (this: NativeTable, e) { register.call(this, wrapAll(e, 'native')); };
  table.replace = function (this: NativeTable, e) { replace.call(this, wrapAll(e, 'replaced')); };
  table.intrinsify = function (this: NativeTable, e) { intrinsify.call(this, wrapAll(e, 'intrinsic')); };
  table.hookLoops = function (this: NativeTable, e) {
    hookLoops.call(this, Object.fromEntries(Object.entries(e).map(([k, list]) => [k, list.map((h) => ({ ...h, fn: timed(`hook ${k}`, h.fn) }))])));
  };
}
const bytecodes: BytecodeProfile | null = profile === 'count' ? { bytecodes: new Map(), calls: new Map() } : null;
/** The natives' times, the link times (bundle.mjs) and the instruction count at `playlist`. */
let nativesAtPlaylist: Array<{ key: string; calls: number; ms: number }> | null = null;
const linkTimes = (): unknown => JSON.parse(JSON.stringify((globalThis as { __linkTimes?: unknown }).__linkTimes ?? null));
let linkAtPlaylist: unknown = null;
let bytecodesAtPlaylist: number | null = null;

/** A Blob over a file the host reads in ranges, as FileSource uses one: size, slice, arrayBuffer and stream. */
function fileBlob(path: string, start: number, end: number): Blob {
  const read = (): Uint8Array => new Uint8Array(readRange(path, start, Math.max(0, end - start)));
  return {
    size: Math.max(0, end - start),
    slice: (from = 0, to?: number): Blob => fileBlob(path, Math.min(end, start + from), Math.min(end, to === undefined ? end : start + to)),
    arrayBuffer: async (): Promise<ArrayBuffer> => read().buffer as ArrayBuffer,
    stream: () => {
      let sent = false;
      return {
        getReader: () => ({
          read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: read() })),
          cancel: async () => undefined,
          releaseLock: () => undefined,
        }),
      };
    },
  } as unknown as Blob;
}

const listing = listFiles(discDir);
if (listing === null) throw new Error('the disc folder is not a directory');
const entries = (JSON.parse(listing) as [string, number][]).map(([p, size]) => [p, fileBlob(`${discDir}/${p}`, 0, size)] as [string, Blob]);
const bin = (p: string): Uint8Array => new Uint8Array(readFile(p, 'binary'));
const classes = { rt: bin('packages/bdj-classlib/rt-bdj.jar'), libbluray: bin('packages/bdj-classlib/libbluray-j2se.jar'), libblurayAwt: bin('packages/bdj-classlib/libbluray-awt-j2se.jar') };
let freeType: Promise<FreeType> | null = null;
const fonts = {
  loadFreeType: () => (freeType ??= loadFreeType(bin('packages/engine/wasm/freetype/freetype.wasm'))),
  loadDefaultFont: () => Promise.resolve(bin('packages/ass/src/default-font.ttf')),
};

// ---- the run ----

interface Snapshot {
  readonly at: number;
  readonly stats: number[];
  readonly keys: number[];
  readonly collections: number;
  readonly collectMs: number;
  readonly javaMs: number;
}
// set in callbacks, so declared without the narrowing a null initialiser would give
let worker = null as BdjWorkerHandle | null;
const jvmOf = (): Jvm | null => worker?.runtime?.jvm ?? null;
/** The counters now; without `keys`, the exits by key are left out (a flush's snapshot: there may be thousands). */
const snapshot = (keys = true): Snapshot => {
  const h = heapStats();
  return { at: performance.now(), stats: n.stats_peek(), keys: keys ? n.keys_read() : [], collections: h.collections, collectMs: h.collectMs, javaMs: jvmOf()?.threads.runMs ?? 0 };
};

let made = false;
const inProcessWorker = (onFromBdj: (m: FromBdj) => void, onBoot: (m: Extract<ToBdj, { type: 'boot' }>) => void): WorkerLike => {
  let closed = false;
  let handle: BdjWorkerHandle | null = null;
  const port: BdjPort = {
    onmessage: null,
    postMessage: (m) =>
      setTimeout(() => {
        if (closed) return;
        onFromBdj(m);
        w.onmessage?.({ data: m } as MessageEvent<FromBdj>);
      }, 0),
  };
  const w: WorkerLike = {
    onmessage: null,
    postMessage: (m) => {
      if (m.type === 'boot') onBoot(m);
      setTimeout(() => {
        if (!closed) port.onmessage?.({ data: m });
      }, 0);
    },
    terminate: () => {
      closed = true;
      handle?.runtime?.close();
    },
  };
  handle = runBdjWorker(port, { extraIntrinsics: registerClassLibraryIntrinsics, ...fonts, createStore: () => store });
  worker = handle;
  return w;
};

const store = new MemoryBdjStore();
const events: EngineEvent[] = [];
const clock = { ms: 1000 };
let plane = null as GraphicsPlaneReader | null;
const points: Record<string, Snapshot> = {};
/** The plane's hash when it was found still (`settled`, and `change` after a key): for comparing the engines' planes. */
const planeHashes: Record<string, string | null> = {};
let lastFlush = null as Snapshot | null;
let flushes = 0;
let firstPlaylist = false;

const onFromBdj = (m: FromBdj): void => {
  if (m.type === 'call' && m.name === 'selectPlaylist' && !firstPlaylist) {
    firstPlaylist = true;
    points['playlist'] = snapshot();
    linkAtPlaylist = linkTimes();
    nativesAtPlaylist = [...nativeTime].map(([k, v]) => ({ key: k, ...v })).sort((x, y) => y.ms - x.ms);
    if (bytecodes) bytecodesAtPlaylist = [...bytecodes.bytecodes.values()].reduce((x, y) => x + y, 0);
  }
};
const onBoot = (m: Extract<ToBdj, { type: 'boot' }>): void => {
  plane = new GraphicsPlaneReader(m.plane);
  if (engine !== 'c' || made) return;
  // the heap goes on the host's block at the sizes the runtime will ask its JVM for, and every JVM made without a
  // module of its own (the runtime's) takes the module whose memory the heap is on (jvm.ts, environment.ts)
  hostModule(n, runtimeHeapSizes(m.memory));
  g['process'] = { env: { BDJ_NATIVE: '1' } };
  made = true;
};
const flush = GraphicsPlaneWriter.prototype.flush;
GraphicsPlaneWriter.prototype.flush = function (this: GraphicsPlaneWriter): void {
  flush.call(this);
  if (!plane?.visible()) return;
  flushes++;
  lastFlush = snapshot(false);
  points['drawn'] ??= lastFlush;
};

const player = new Player({
  emit: (e) => events.push(e),
  videoCodecApi: fakeVideoCodecApi,
  nowMs: () => clock.ms,
  requestFrame: () => undefined,
  capabilities: 'libbluray',
  navigation: 'libbluray',
  createAudioDecoder: createAudioDecoderFactory(() => Promise.reject(new Error('no wasm audio here'))),
  createCompositor: () => ({ resize: () => undefined, drawVideo: () => undefined }),
  setTimer: () => () => undefined,
  textStAdditions: false,
  // on the C loop the plane is the host's own mapping, which the module's plane copy writes, made new for each session
  // as a browser's is (native-module.ts sessionPlane)
  bdj: {
    ...seikouBdjProvider({ missing: [], createWorker: () => inProcessWorker(onFromBdj, onBoot), loadClassLibrary: async () => classes }),
    ...(engine === 'c' ? { createGraphicsPlane: () => new GraphicsPlaneReader(sessionPlane(n)) } : {}),
  },
  playerSettings: { audioLanguage: 'eng', pgLanguage: 'eng', menuLanguage: 'eng', country: 'us' },
});

const STEP_MS = 640 / 48;
const STILL_MS = stillArg === '' ? 1500 : Number(stillArg);
if (!(STILL_MS > 0)) throw new Error('STILL is a number of milliseconds');
const TIMEOUT_MS = 300_000;
const ring = createRing(48_000, 2);
const views = ringViews(ring);
const left = new Float32Array(128);
const right = new Float32Array(128);
await player.handle({ type: 'attachAudio', ring });
await player.handle({ type: 'attachCanvas', canvas: {} as OffscreenCanvas });
n.stats_start();
if (bytecodes) setBytecodeProfile(bytecodes);
const t0 = performance.now();
points['open'] = snapshot();
await player.handle({ type: 'open', disc: { kind: 'files', entries } });
/** Where the player's clock follows wall time from (once the menu has settled). */
let wallFrom: { clock: number; at: number } | null = null;
let keyAt: Snapshot | null = null;
/** The key in the sequence now being timed, and each key's span once the plane is still after it. */
let keyIndex = -1;
let flushesAtKey = 0;
let nativesAtKey = new Map<string, { calls: number; ms: number }>();
const changes: Array<{ key: string; flushes: number; from: Snapshot; to: Snapshot; hash: string | null; natives: Array<{ key: string; calls: number; ms: number }> | null }> = [];
/** Each native's own time since `before` (a copy of nativeTime), the most first. */
const nativesSince = (before: Map<string, { calls: number; ms: number }>): Array<{ key: string; calls: number; ms: number }> =>
  [...nativeTime]
    .map(([k, v]) => ({ key: k, calls: v.calls - (before.get(k)?.calls ?? 0), ms: v.ms - (before.get(k)?.ms ?? 0) }))
    .filter((e) => e.calls > 0)
    .sort((x, y) => y.ms - x.ms);
const pressKey = async (): Promise<void> => {
  keyIndex++;
  keyAt = snapshot();
  points[`key ${keyIndex}`] = keyAt;
  points['key'] ??= keyAt;
  flushesAtKey = flushes;
  nativesAtKey = new Map([...nativeTime].map(([k, v]) => [k, { ...v }]));
  await player.handle({ type: 'menuKey', key: keyList[keyIndex] as MenuKey });
};
let failure = '';
for (;;) {
  const now = performance.now();
  if (now - t0 > TIMEOUT_MS) { failure = 'timed out'; break; }
  if (events.some((e) => e.type === 'notice' && e.code === 'bdj-failed')) { failure = 'BD-J failed'; break; }
  if (events.some((e) => e.type === 'state' && e.state === 'error')) { failure = 'the player failed'; break; }
  if (wallFrom === null || clock.ms - wallFrom.clock <= now - wallFrom.at) {
    clock.ms += STEP_MS;
    for (let q = 0; q < 5; q++) renderQuantum(views, left, right);
  }
  player.tick();
  await new Promise((r) => setTimeout(r, 1));
  const still = lastFlush !== null && plane?.visible() === true && performance.now() - Math.max(lastFlush.at, keyAt?.at ?? 0) >= STILL_MS;
  if (!firstPlaylist || !still) continue;
  // the exits by key are read here, when the plane is found still, not at its last flush
  const keys = n.keys_read();
  if (points['settled'] === undefined) {
    points['settled'] = { ...lastFlush!, keys };
    planeHashes['settled'] = plane?.hash() ?? null;
    wallFrom = { clock: clock.ms, at: performance.now() };
    if (keyList.length === 0) break;
    await pressKey();
    continue;
  }
  const to = lastFlush!.at > keyAt!.at ? { ...lastFlush!, keys } : { ...keyAt!, keys };
  const hash = plane?.hash() ?? null;
  changes.push({ key: keyList[keyIndex]!, flushes: flushes - flushesAtKey, from: keyAt!, to, hash, natives: profile === 'natives' ? nativesSince(nativesAtKey) : null });
  points[`change ${keyIndex}`] = to;
  if (keyIndex === 0) {
    points['change'] = to;
    planeHashes['change'] = hash;
  }
  planeHashes[`change ${keyIndex}`] = hash;
  if (keyIndex + 1 >= keyList.length) break;
  await pressKey();
}
if (bytecodes) setBytecodeProfile(null);
points['end'] = snapshot();

// ---- naming what the exits were about, from the live JVM ----

const LIBRARY = /^(java|javax|org\/havi|org\/dvb|org\/bluray|org\/davic|org\/videolan|sun|com\/sun|jdk)\//;
/** A class library class's name, or null for anything else (the disc's code). */
const libraryName = (c: JClass | undefined): string | null => (c !== undefined && c.loader === null && LIBRARY.test(c.name) ? c.name : null);
const jvm = jvmOf();
const methodName = (id: number): string => {
  const m = jvm?.tables?.methodById(id);
  if (m === undefined) return id === 0 ? '(no frame)' : '(method gone)';
  const c = libraryName(m.cls);
  return c === null ? 'disc code' : `${c}.${m.name}${m.desc}${m.isNative ? ' native' : ''}${m.intrinsic !== undefined ? ' intrinsic' : ''}`;
};
const keyName = (kind: number, key: number): string => {
  if (kind === 4) return key >= UNSELECTED ? `${methodName(key - UNSELECTED)} (not selected)` : methodName(key);
  if (kind === 5) return key === RESOLVE_CATCH ? 'a catch class' : `opcode 0x${key.toString(16)}`;
  if (kind === 6) {
    const c = libraryName(jvm?.tables?.classById(key));
    return c ?? (jvm?.tables?.classById(key) === undefined ? '(class gone)' : 'disc code');
  }
  return methodName(key);
};
/** The exits between two snapshots, by kind and name (the disc's code merged into one entry per kind). */
const keysBetween = (a: Snapshot, b: Snapshot): Array<{ kind: string; name: string; exits: number; ms: number }> => {
  const before = new Map<string, [number, number]>();
  for (let i = 0; i < a.keys.length; i += 4) before.set(`${a.keys[i]}:${a.keys[i + 1]}`, [a.keys[i + 2]!, a.keys[i + 3]!]);
  const out = new Map<string, { kind: string; name: string; exits: number; ms: number }>();
  for (let i = 0; i < b.keys.length; i += 4) {
    const kind = b.keys[i]!, key = b.keys[i + 1]!;
    const [e0, ns0] = before.get(`${kind}:${key}`) ?? [0, 0];
    const exits = b.keys[i + 2]! - e0, ns = b.keys[i + 3]! - ns0;
    if (exits === 0 && ns === 0) continue;
    const name = keyName(kind, key);
    const id = `${kind}:${name}`;
    const e = out.get(id) ?? { kind: KINDS[kind]!, name, exits: 0, ms: 0 };
    e.exits += exits;
    e.ms += ns / 1e6;
    out.set(id, e);
  }
  return [...out.values()].sort((x, y) => y.ms - x.ms);
};
const span = (a: Snapshot, b: Snapshot) => {
  const d = (i: number): number => b.stats[i]! - a.stats[i]!;
  return {
    wallMs: b.at - a.at,
    javaMs: b.javaMs - a.javaMs,
    insideMs: d(1) / 1e6,
    runs: d(2),
    instructions: d(3),
    exits: Object.fromEntries(KINDS.slice(0, EXIT_KINDS).map((k, i) => [k, d(4 + i)]).filter(([, v]) => v !== 0)),
    ms: Object.fromEntries(KINDS.map((k, i) => [k, d(4 + EXIT_KINDS + i) / 1e6]).filter(([, v]) => v !== 0)),
    collections: b.collections - a.collections,
    collectMs: b.collectMs - a.collectMs,
    keys: keysBetween(a, b),
  };
};
const has = (k: string): boolean => points[k] !== undefined;
const changeSpans = changes.map((c) => ({ key: c.key, flushes: c.flushes, ...span(c.from, c.to), ...(c.natives !== null ? { natives: c.natives } : {}) }));
const result = {
  engine,
  profile: profile || null,
  failure: failure || null,
  flushes,
  pointsMs: Object.fromEntries(Object.entries(points).map(([k, s]) => [k, s.at - t0])),
  startup: has('playlist') ? span(points['open']!, points['playlist']!) : null,
  drawn: has('drawn') ? span(points['open']!, points['drawn']!) : null,
  settled: has('settled') ? span(points['open']!, points['settled']!) : null,
  change: changeSpans[0] ?? null,
  changes: changeSpans,
  natives: profile === 'natives' ? { playlist: nativesAtPlaylist, end: [...nativeTime].map(([k, v]) => ({ key: k, ...v })).sort((x, y) => y.ms - x.ms) } : null,
  link: profile === 'link' ? { playlist: linkAtPlaylist, end: linkTimes() } : null,
  bytecodes: bytecodes ? { playlist: bytecodesAtPlaylist, end: [...bytecodes.bytecodes.values()].reduce((x, y) => x + y, 0) } : null,
  planeHashes,
  planeCopies: kernelCounts().handled.planeCopy,
  planeCopiesRefused: kernelCounts().refused.planeCopy,
};
say(`RESULT ${JSON.stringify(result)}`);
say(`disc-bench (${engine}${profile ? `, ${profile}` : ''}): ${Object.entries(result.pointsMs).map(([k, v]) => `${k} ${v.toFixed(0)} ms`).join(', ')}${failure ? `; ${failure}` : ''}`);
await player.handle({ type: 'close' }).catch(() => undefined);
worker?.runtime?.close();
hostExit(failure ? 1 : 0);
