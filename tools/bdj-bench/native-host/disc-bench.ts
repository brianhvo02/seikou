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
 * exit counted by what it was about; and the calls the C loop finishes itself are counted by call and answer
 * (`cCalls`, each window's change: done, left and bytecode, a call with none of the three left out). Names are printed only for the class library's classes (loaded by the boot loader
 * from the boot jars); the disc's own code is one bucket, never named. Nothing the disc prints or logs is shown.
 *
 * Arguments (run.sh passes them): <disc folder> <ts|c> [keys] [profile] [still ms], keys comma-separated, profile `natives` (each native's, intrinsic's
 * and loop hook's own time, by a wrapper that adds its own cost), `count` (the TypeScript interpreter's instruction
 * count, which slows it), `link` (the time the C loop's tables and code take to build, from the functions bundle.mjs
 * wraps) or `verify` (the bytecode verifier's cost over what a start-up runs: the methods that have run by Java's first
 * selectPlaylist, kept then and verified once each after the run, with facts answered from the classes their loaders
 * have, never loading one: `verify.boot` and `verify.disc` (the class library's methods, from the boot jars, and the
 * rest) with their methods, bytes of code, milliseconds and verdicts by kind, and `verify.structuralBootMs`, the
 * structural check over the same class-library methods: what trusting the class library saves), or `boundary` (the tests
 * of what natives, intrinsics, hooks and continuations hand Java, counted by kind at the first selectPlaylist and at the
 * end; and the class files the C module hashed, with its time and the TypeScript hash's over as many bytes, timed after
 * the run: what hashing in C saves). The results are one
 * JSON line after `RESULT `.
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
import { BdjRuntime, runtimeHeapSizes } from '@seikou/bdj/runtime';
import { MemoryBdjStore } from '@seikou/bdj/store/bdj-store';
import type { WorkerLike } from '@seikou/bdj/session';
import type { FromBdj, ToBdj } from '@seikou/bdj/worker-protocol';
import { Scheduler } from '@seikou/bdj/jvm/threads';
import { codeFor } from '@seikou/bdj/jvm/native/tables';
import { resolveAhead } from '@seikou/bdj/jvm/native/driver';
import { Collector } from '@seikou/bdj/jvm/collector';
import { NativeTable } from '@seikou/bdj/jvm/natives/index';
import { heapStats } from '@seikou/bdj/jvm/store';
import { cCallCounts, kernelCounts, type CCallCount } from '@seikou/bdj/jvm/native/kernels';
import { setBytecodeProfile, type BytecodeProfile } from '@seikou/bdj/jvm/interpreter';
import { Jvm } from '@seikou/bdj/jvm/jvm';
import { Loader, type JClass, type JMethod } from '@seikou/bdj/jvm/loader';
import type { JObject } from '@seikou/bdj/jvm/values';
import { checkMethodCode } from '@seikou/bdj/jvm/native/code-check';
import { parseClassFile } from '@seikou/bdj/jvm/classfile';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { verifyCode } from '@seikou/bdj/jvm/verify/flow';
import { verifiedProfile } from '@seikou/bdj/jvm/verify/verified';
import { boundaryStats } from '@seikou/bdj/jvm/boundary';
import { fnv64Hex } from '@seikou/bdj/jvm/loader';
import type { ClassFacts, ClassInfo, VerifyInput, VerifyVerdict } from '@seikou/bdj/jvm/verify/types';
import { fakeVideoCodecApi } from '../../../tests/helpers/fake-video-decoder';
import { hostModule, hostNative, sessionPlane } from './native-module';

declare const readFile: (path: string, mode: string) => ArrayBuffer;
declare const listFiles: (dir: string) => string | null;
declare const readRange: (path: string, offset: number, length: number) => ArrayBuffer;
declare const print: (s: string) => void;
declare const scriptArgs: string[];
declare const hostExit: (code: number) => void;

// this host runs no run loop for JavaScriptCore's own tasks, and a module compiled off the thread never comes back:
// the FreeType module is compiled and made on the spot
WebAssembly.compile = (bytes: BufferSource): Promise<WebAssembly.Module> => Promise.resolve(new WebAssembly.Module(bytes));
WebAssembly.instantiate = ((module: WebAssembly.Module, imports?: WebAssembly.Imports) => Promise.resolve(new WebAssembly.Instance(module, imports))) as typeof WebAssembly.instantiate;
const [discDir = '', engine = 'ts', keyArg = '', profile = '', stillArg = '', preloadPath = '', preloadMode = 'load'] = scriptArgs;
const keyList = keyArg.split(',').map((k) => k.trim()).filter((k) => k !== '');
const say = (s: string): void => print(s);
const n = hostNative();
if (n === undefined) throw new Error('disc-bench runs only in the native host');
// with `boundary`: the tests counted, and the C module's hashes of class files timed (a wrapper's cost included)
const hashed = { calls: 0, bytes: 0, cMs: 0 };
if (profile === 'boundary') {
  boundaryStats.counting = true;
  const fnv64 = n.fnv64;
  n.fnv64 = (arr: number, off: number, len: number): number => {
    const t = performance.now();
    const r = fnv64(arr, off, len);
    hashed.cMs += performance.now() - t;
    hashed.calls++;
    hashed.bytes += len;
    return r;
  };
}
let boundaryAtPlaylist: unknown = null;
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
/** Added to the kind of the entries keyed by the method that was running (host.h HOST_KEY_FROM). */
const FROM = 32;
const RESOLVE_CATCH = 65536;

// Java's slices, collections and the rest told apart in the counters, in both engines
const proto = Scheduler.prototype as unknown as { execute(t: unknown): void };
const execute = proto.execute;
/** Each of Java's slices: when it began and how long it ran (ms), and each collection the same, for the turns. */
const sliceLog: number[] = [];
const collectLog: number[] = [];
proto.execute = function (this: unknown, t: unknown): void {
  n.mark(MARK.slice);
  const at = performance.now();
  try {
    execute.call(this, t);
  } finally {
    n.mark(MARK.between);
    sliceLog.push(at, performance.now() - at);
  }
};
const collect = Collector.prototype.collect;
Collector.prototype.collect = function (this: Collector, onFree?: (at: number) => void): number {
  const was = n.mark(MARK.collect);
  const at = performance.now();
  try {
    return collect.call(this, onFree);
  } finally {
    if (was >= 0) n.mark(was);
    collectLog.push(at, performance.now() - at);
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
// with `link`, verification at each method's entry (verify/verified.ts) as well: its calls, milliseconds and bytes by
// whether the method's class came from the boot jars (`trusted`, answered at once; `boot`, verified, none while they
// are trusted) or not (`other`)
if (profile === 'link') verifiedProfile.on = true;
const linkTimes = (): unknown =>
  JSON.parse(JSON.stringify({ ...((globalThis as { __linkTimes?: object }).__linkTimes ?? {}), verifiedByOrigin: { trusted: verifiedProfile.trusted, boot: verifiedProfile.boot, other: verifiedProfile.other } }));
let linkAtPlaylist: unknown = null;
let bytecodesAtPlaylist: number | null = null;
/** With `verify`: the methods with bytecode that had run by the first selectPlaylist (the C loop wrote their code or the
 * TypeScript interpreter made their quick copy). */
let runAtPlaylist: JMethod[] | null = null;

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
  loadFreeType: () => {
    if (profile === 'log') say('BDJ loadFreeType asked');
    freeType ??= loadFreeType(bin('packages/engine/wasm/freetype/freetype.wasm'));
    if (profile === 'log') void freeType.then(() => say('BDJ loadFreeType done'), (e) => say(`BDJ loadFreeType failed: ${String(e)}`));
    return freeType;
  },
  loadDefaultFont: () => Promise.resolve(bin('packages/ass/src/default-font.ttf')),
};

// ---- the verifier's cost (PROFILE=verify) ----

/** Every method with bytecode that has run: its code written for the C loop, or its quick copy made. */
function methodsRun(): JMethod[] {
  const out: JMethod[] = [];
  for (const c of jvmOf()?.loader.classById ?? []) {
    if (c.file === null) continue;
    for (const m of c.methods.values()) if (m.code !== null && (m.loopCode !== undefined || m.quick !== undefined)) out.push(m);
  }
  return out;
}

/** A method of a linked class as the verifier reads it: its code as the loader keeps it, with its hooked gotos. */
function verifyInput(m: JMethod): VerifyInput {
  const code = m.code!;
  const file = m.cls.file!;
  return {
    code: code.code,
    maxStack: code.maxStack,
    maxLocals: code.maxLocals,
    handlers: code.handlers,
    argSlots: m.argSlots,
    desc: m.desc,
    cp: file.cp,
    hookedGotos: m.loopHooks,
    className: m.cls.name,
    superName: file.superName,
    methodName: m.name,
    access: m.access,
    major: file.major,
  };
}

/** The disc's jars (BDMV/JAR/**.jar), opened on first use, in path order: where a disc class not yet loaded is read from. */
let discJars: ZipArchive[] | null = null;
const discJarsOpened = (): ZipArchive[] =>
  (discJars ??= entries
    .filter(([p]) => /^BDMV\/JAR\/.*\.jar$/i.test(p))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([p, blob]) => ZipArchive.open(new Uint8Array(readRange(`${discDir}/${p}`, 0, blob.size)))));

/**
 * The facts of a running machine for code of `loader`, answered from the classes it has defined or loaded (else the
 * bootstrap loader's), never loading one. A name neither has is read from a class file instead (the boot jars, then,
 * for a disc's loader, the disc's jars) and given with its superclasses, as the loader would make it once loaded; the
 * time that reading takes is kept apart (`readMs`), since it is the load's and not the verifier's. For the bootstrap
 * loader a name its jars cannot give is opaque, as `jarFacts` answers it when the class library is verified at build
 * time; for any other loader it is `unloaded`, and that method's verdict is `load`.
 */
function liveFacts(jvm: Jvm, loader: JObject | null): ClassFacts & { readMs: number; read: number; bothHold: number; shadows: Set<string> } {
  const infos = new Map<JClass, ClassInfo>();
  const classes = new Map<ClassInfo, JClass>();
  const fromFiles = new Map<string, ClassInfo | null>();
  const object = jvm.loader.findLoaded(null, 'java/lang/Object')!;
  const info = (c: JClass): ClassInfo => {
    let i = infos.get(c);
    if (i === undefined) {
      const superclass = c.isInterface ? info(object) : c.superClass === null ? null : info(c.superClass);
      i = { name: c.name, isInterface: c.isInterface, superclass, component: null, opaque: false };
      infos.set(c, i);
      classes.set(i, c);
    }
    return i;
  };
  let depth = 0;
  const live = (name: string): JClass | null => jvm.loader.findLoaded(loader, name) ?? jvm.loader.findLoaded(null, name);
  const facts = {
    readMs: 0,
    read: 0,
    /** Names read for a disc's loader that both the boot jars and the disc's jars hold: where parent-first matters. */
    bothHold: 0,
    /** Names a disc's loader has of its own while the bootstrap loader has another class of the name: child-first. */
    shadows: new Set<string>(),
    lookup(name: string): ClassInfo | 'unloaded' {
      const c = live(name);
      if (c !== null) {
        const b = loader === null ? null : jvm.loader.findLoaded(null, name);
        if (b !== null && b !== c) facts.shadows.add(name);
        return info(c);
      }
      const had = fromFiles.get(name);
      if (had !== undefined) return had ?? 'unloaded';
      const t0 = performance.now();
      depth++;
      fromFiles.set(name, null); // a chain that comes back to itself ends here
      let answer: ClassInfo | null = null;
      try {
        const boot = jvm.loader.bootPath.find(`${name}.class`);
        const disc = loader === null ? null : (discJarsOpened().map((z) => z.read(`${name}.class`)).find((b) => b !== null) ?? null);
        if (boot !== null && disc !== null) facts.bothHold++;
        const bytes = boot ?? disc;
        const file = bytes === null ? null : parseClassFile(bytes);
        if (file !== null && file.name === name) {
          const isInterface = (file.access & 0x0200) !== 0;
          const superclass = isInterface || file.superName === null ? (isInterface ? facts.lookup('java/lang/Object') : null) : facts.lookup(file.superName);
          if (superclass !== 'unloaded') answer = { name, isInterface, superclass, component: null, opaque: false };
        }
      } catch {
        // a file that cannot be read or parsed answers nothing
      }
      // the class library's code is judged as at build time (jarFacts): a class its jars cannot give has no instances
      if (answer === null && loader === null) answer = { name, isInterface: false, superclass: null, component: null, opaque: true };
      fromFiles.set(name, answer);
      facts.read++;
      // a superclass read inside is in this reading's time already
      if (--depth === 0) facts.readMs += performance.now() - t0;
      return answer ?? 'unloaded';
    },
    protectedIn(owner: ClassInfo, name: string, desc: string, field: boolean): ClassInfo | null {
      const c = classes.get(owner);
      if (c === undefined) return null;
      let found: { c: JClass; access: number } | null = null;
      if (field) found = fieldIn(c, name, desc);
      else {
        for (let at: JClass | null = c; at !== null && found === null; at = at.superClass) {
          const m = at.methods.get(name + desc);
          if (m !== undefined) found = { c: at, access: m.access };
        }
      }
      return found !== null && (found.access & 0x0004) !== 0 ? info(found.c) : null;
    },
  };
  const fieldIn = (c: JClass, name: string, desc: string): { c: JClass; access: number } | null => {
    const f = c.file?.fields.find((x) => x.name === name && x.desc === desc);
    if (f !== undefined) return { c, access: f.access };
    for (const i of c.interfaces) {
      const found = fieldIn(i, name, desc);
      if (found !== null) return found;
    }
    return c.superClass === null ? null : fieldIn(c.superClass, name, desc);
  };
  return facts;
}

/**
 * The verifier once over each method of `methods`, timed as a whole less the reading of class files not yet loaded
 * (`readMs`, `classFilesRead`; `bothHold`, how many of those names the disc's jars hold as well as the boot jars, and
 * `shadows`, how many names a disc's loader has a class of its own of beside the bootstrap loader's), with the verdicts
 * counted by kind (a reflection accessor's or an anonymous class's
 * apart; a refusal with its reason and the opcode refused).
 */
function verifyAll(jvm: Jvm, methods: readonly JMethod[]): { methods: number; bytes: number; ms: number; verdicts: Record<string, number>; classFilesRead: number; readMs: number; bothHold: number; shadows: number } {
  const facts = new Map<JObject | null, ReturnType<typeof liveFacts>>();
  const inputs = methods.map((m) => {
    let f = facts.get(m.cls.loader);
    if (f === undefined) facts.set(m.cls.loader, (f = liveFacts(jvm, m.cls.loader)));
    return { input: verifyInput(m), facts: f };
  });
  const verdicts: Record<string, number> = {};
  const answers = new Array<VerifyVerdict>(inputs.length);
  const t0 = performance.now();
  for (let i = 0; i < inputs.length; i++) answers[i] = verifyCode(inputs[i]!.input, inputs[i]!.facts);
  // what reading class files not yet loaded took is the load's, not the verifier's
  const readMs = [...facts.values()].reduce((n, f) => n + f.readMs, 0);
  const read = [...facts.values()].reduce((n, f) => n + f.read, 0);
  const bothHold = [...facts.values()].reduce((n, f) => n + f.bothHold, 0);
  const shadows = [...facts.values()].reduce((n, f) => n + f.shadows.size, 0);
  const ms = performance.now() - t0 - readMs;
  answers.forEach((v, i) => {
    const m = methods[i]!;
    const kind = m.cls.reflectionAccessor ? 'reflection accessor ' : m.cls.host !== null ? 'anonymous class ' : '';
    const a = kind + (v.ok === true ? 'accepted' : v.ok === 'load' ? 'load' : `${v.reason} at an opcode 0x${m.code!.code[v.pc]?.toString(16)}`);
    verdicts[a] = (verdicts[a] ?? 0) + 1;
  });
  return { methods: methods.length, bytes: methods.reduce((n, m) => n + m.code!.code.length, 0), ms, verdicts, classFilesRead: read, readMs, bothHold, shadows };
}

/** With `verify`, after the run: the verifier over the methods kept at the first selectPlaylist. */
function verifyProfile(): unknown {
  const jvm = jvmOf();
  if (jvm === null || runAtPlaylist === null) return null;
  const boot = runAtPlaylist.filter((m) => m.cls.fromBootJars);
  const disc = runAtPlaylist.filter((m) => !m.cls.fromBootJars);
  const discResult = verifyAll(jvm, disc);
  const bootResult = verifyAll(jvm, boot);
  const t0 = performance.now();
  for (const m of boot) checkMethodCode(m);
  const structuralBootMs = performance.now() - t0;
  const t1 = performance.now();
  for (const m of disc) checkMethodCode(m);
  const structuralDiscMs = performance.now() - t1;
  return { boot: bootResult, disc: discResult, structuralBootMs, structuralDiscMs };
}

// ---- the run ----

interface Snapshot {
  readonly at: number;
  readonly stats: number[];
  readonly keys: number[];
  readonly collections: number;
  readonly collectMs: number;
  readonly javaMs: number;
  /** The C loop's counts of the calls it finishes itself (kernels.ts cCallCounts). */
  readonly cCalls: ReadonlyMap<string, CCallCount>;
}
// set in callbacks, so declared without the narrowing a null initialiser would give
let worker = null as BdjWorkerHandle | null;
const jvmOf = (): Jvm | null => worker?.runtime?.jvm ?? null;
/** The counters now; without `keys`, the exits by key are left out (a flush's snapshot: there may be thousands). */
const snapshot = (keys = true): Snapshot => {
  const h = heapStats();
  return { at: performance.now(), stats: n.stats_peek(), keys: keys ? n.keys_read() : [], collections: h.collections, collectMs: h.collectMs, javaMs: jvmOf()?.threads.runMs ?? 0, cCalls: cCallCounts() };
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
let preload = null as { asked: number; loaded: number; failed: number; coded: number; resolved: number; loadMs: number; codeMs: number; resolveMs: number } | null;
// the counters as the JDK's own start-up ends (`jdk`) and as the BD-J library's init returns (`init`)
const bootJdk = Jvm.prototype.boot;
Jvm.prototype.boot = async function (this: Jvm): Promise<void> {
  await bootJdk.call(this);
  if (preloadPath !== '' && preload === null) {
    // the classes a start-up loads, there before it asks: what is left of the start-up's cost is not their loading
    const names = JSON.parse(new TextDecoder().decode(new Uint8Array(readFile(preloadPath, 'binary')))) as string[];
    const t = performance.now();
    const before = this.loader.classById.length;
    let failed = 0, coded = 0;
    for (const name of names) {
      try {
        if (this.loader.loadBoot(name) === null) failed++;
      } catch {
        failed++;
      }
    }
    const loadMs = performance.now() - t;
    let resolved = 0;
    if (preloadMode === 'code' || preloadMode === 'resolve') {
      for (const c of this.loader.classById.slice()) {
        if (c.loader !== null) continue;
        for (const m of c.methods.values()) {
          if (!m.code || m.cls !== c) continue;
          try {
            if (codeFor(m) !== 0) coded++;
          } catch {
            // a method whose code cannot be written now is written at its first call, as without the preload
          }
        }
      }
    }
    const codeMs = performance.now() - t - loadMs;
    if (preloadMode === 'resolve') {
      for (const c of this.loader.classById.slice()) {
        if (c.loader !== null) continue;
        for (const m of c.methods.values()) if (m.code && m.cls === c) resolved += resolveAhead(this, m);
      }
    }
    preload = { asked: names.length, loaded: this.loader.classById.length - before, failed, coded, resolved, loadMs, codeMs, resolveMs: performance.now() - t - loadMs - codeMs };
  }
  points['jdk'] ??= snapshot();
};
const bootRuntime = BdjRuntime.prototype.boot;
BdjRuntime.prototype.boot = async function (this: BdjRuntime): Promise<void> {
  await bootRuntime.call(this);
  points['init'] ??= snapshot();
};
/** The class library's packages: a class named outside them is the disc's. */
const LIBRARY = /^(java|javax|org\/havi|org\/dvb|org\/bluray|org\/davic|org\/videolan|sun|com\/sun|jdk)\//;
// the counters as the first class of the disc's own is defined: what came before is the class library's start alone
const defineClass = Loader.prototype.define;
Loader.prototype.define = function (this: Loader, name, bytes, loader, ...rest): JClass {
  if (loader !== null && points['disc'] === undefined && !LIBRARY.test(name)) points['disc'] = snapshot();
  return defineClass.call(this, name, bytes, loader, ...rest);
};
let flushes = 0;
let firstPlaylist = false;

/**
 * With PROFILE=sample: JavaScriptCore's samples since the last dump, written out under `label` (run.sh's samples.mjs
 * reads and sums them up).
 */
const sampleDump = (label: string): void => {
  if (profile !== 'sample') return;
  say(`SAMPLES ${label}`);
  (globalThis as { __dumpAndClearSamplingProfilerSamples?: () => void }).__dumpAndClearSamplingProfilerSamples?.();
};

const onFromBdj = (m: FromBdj): void => {
  // PROFILE=log: Java's log lines and the calls it makes of the player, as they come
  if (profile === 'log' && m.type !== 'flush') say(`BDJ ${Math.round(performance.now() - t0)} ${JSON.stringify(m).slice(0, 400)}`);
  if (m.type === 'call' && m.name === 'selectPlaylist' && !firstPlaylist) {
    firstPlaylist = true;
    sampleDump('startup');
    points['playlist'] = snapshot();
    linkAtPlaylist = linkTimes();
    nativesAtPlaylist = [...nativeTime].map(([k, v]) => ({ key: k, ...v })).sort((x, y) => y.ms - x.ms);
    if (bytecodes) bytecodesAtPlaylist = [...bytecodes.bytecodes.values()].reduce((x, y) => x + y, 0);
    if (profile === 'verify') runAtPlaylist = methodsRun();
    if (profile === 'boundary') boundaryAtPlaylist = { ...boundaryStats, hashed: { ...hashed } };
  }
};
const onBoot = (m: Extract<ToBdj, { type: 'boot' }>): void => {
  plane = new GraphicsPlaneReader(m.plane);
  if (engine !== 'c' || made) return;
  // the heap goes on the host's block at the sizes the runtime will ask its JVM for, and every JVM made without a
  // module of its own (the runtime's) takes the module whose memory the heap is on (jvm.ts, environment.ts)
  hostModule(n, runtimeHeapSizes(m.memory));
  // the environment the host was given (run.sh passes BDJ_VERIFY on) is kept beside it
  g['process'] = { env: { ...((g['process'] as { env?: Record<string, string> } | undefined)?.env ?? {}), BDJ_NATIVE: '1' } };
  made = true;
};
/** Each visible flush's time and the Java time run by then, two values a flush: how evenly the menu's frames come. */
const frameLog: number[] = [];
/** With `natives`: each native's time at the first drawing, for the natives of the menu's appearing. */
let nativesAtDrawn = new Map<string, { calls: number; ms: number }>();
const flush = GraphicsPlaneWriter.prototype.flush;
GraphicsPlaneWriter.prototype.flush = function (this: GraphicsPlaneWriter): void {
  flush.call(this);
  if (!plane?.visible()) return;
  flushes++;
  lastFlush = snapshot(false);
  frameLog.push(lastFlush.at, lastFlush.javaMs);
  if (points['drawn'] === undefined) nativesAtDrawn = new Map([...nativeTime].map(([k, v]) => [k, { ...v }]));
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
  sampleDump(keyIndex < 0 ? 'settle' : `still ${keyIndex}`);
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
  if (events.some((e) => e.type === 'state' && e.state === 'error')) {
    failure = `the player failed: ${JSON.stringify(events.filter((e) => e.type === 'error' || e.type === 'notice' || (e.type === 'state' && e.state === 'error'))).slice(0, 400)}`;
    break;
  }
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
  sampleDump(`change ${keyIndex}`);
  points[`change ${keyIndex}`] = to;
  if (keyIndex === 0) {
    points['change'] = to;
    planeHashes['change'] = hash;
  }
  planeHashes[`change ${keyIndex}`] = hash;
  if (keyIndex + 1 >= keyList.length) break;
  // the counts by method are of the last key's change alone
  if (bytecodes && keyIndex + 2 === keyList.length) { bytecodes.bytecodes.clear(); bytecodes.calls.clear(); }
  await pressKey();
}
if (bytecodes) setBytecodeProfile(null);
if (bytecodes && keyList.length > 1) {
  const all = [...bytecodes.bytecodes.values()].reduce((x, y) => x + y, 0);
  const top = [...bytecodes.bytecodes].sort((x, y) => y[1] - x[1]).slice(0, 40);
  for (const [m, n] of top) print(`COUNTED ${(100 * n / all).toFixed(1)}% ${n} bytecodes, ${bytecodes.calls.get(m) ?? 0} calls: ${m.cls.fromBootJars ? `${m.cls.name}.${m.name}${m.desc}` : `disc class ${m.cls.classId} method ${m.id}`}`);
  print(`COUNTED all ${all} bytecodes`);
}
points['end'] = snapshot();
const verifyResult = profile === 'verify' ? verifyProfile() : null;
/** With `boundary`: the counts, and TypeScript's FNV-1a 64 timed over as many bytes as C hashed (best of three). */
function boundaryProfile(): unknown {
  const bytes = new Uint8Array(hashed.bytes);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 2654435761) >>> 24;
  let tsMs = Infinity;
  for (let round = 0; round < 3; round++) {
    const t = performance.now();
    fnv64Hex(bytes);
    tsMs = Math.min(tsMs, performance.now() - t);
  }
  return { playlist: boundaryAtPlaylist, end: { ...boundaryStats, hashed: { ...hashed } }, tsHashMs: tsMs };
}
const boundaryResult = profile === 'boundary' ? boundaryProfile() : null;

// ---- naming what the exits were about, from the live JVM ----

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
    if (kind >= FROM) continue;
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
/** The C calls' counts between two snapshots, by call, the calls that gave no answer between them left out. */
const cCallsBetween = (a: Snapshot, b: Snapshot): Record<string, CCallCount> => {
  const out: Record<string, CCallCount> = {};
  for (const [name, n] of b.cCalls) {
    const o = a.cCalls.get(name) ?? { done: 0, left: 0, bytecode: 0 };
    // the module's counts wrap at 2^32
    const d = { done: (n.done - o.done) >>> 0, left: (n.left - o.left) >>> 0, bytecode: (n.bytecode - o.bytecode) >>> 0 };
    if (d.done + d.left + d.bytecode !== 0) out[name] = d;
  }
  return out;
};
/**
 * The CALL, RESOLVE and INIT_CLASS exits between two snapshots by whose code was running: the class library's, the
 * disc's, or no frame at all.
 */
const fromBetween = (a: Snapshot, b: Snapshot): Record<string, Record<string, { exits: number; ms: number }>> => {
  const before = new Map<string, [number, number]>();
  for (let i = 0; i < a.keys.length; i += 4) before.set(`${a.keys[i]}:${a.keys[i + 1]}`, [a.keys[i + 2]!, a.keys[i + 3]!]);
  const out: Record<string, Record<string, { exits: number; ms: number }>> = {};
  for (let i = 0; i < b.keys.length; i += 4) {
    const kind = b.keys[i]!, key = b.keys[i + 1]!;
    if (kind < FROM) continue;
    const [e0, ns0] = before.get(`${kind}:${key}`) ?? [0, 0];
    const name = methodName(key);
    const whose = name === 'disc code' ? 'disc' : name.startsWith('(') ? 'none' : 'library';
    const e = ((out[KINDS[kind - FROM]!] ??= {})[whose] ??= { exits: 0, ms: 0 });
    e.exits += b.keys[i + 2]! - e0;
    e.ms += (b.keys[i + 3]! - ns0) / 1e6;
  }
  return out;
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
    from: fromBetween(a, b),
    cCalls: cCallsBetween(a, b),
  };
};
const has = (k: string): boolean => points[k] !== undefined;
const changeSpans = changes.map((c) => ({ key: c.key, flushes: c.flushes, ...span(c.from, c.to), ...(c.natives !== null ? { natives: c.natives } : {}) }));
if (profile === 'classes') say(`CLASSES ${JSON.stringify((jvm?.loader.classById ?? []).filter((c) => c.loader === null && !c.name.startsWith('[')).map((c) => c.name))}`);
/** How evenly the flushes from `from` ms to `to` ms came: the gaps between them and the Java time each took. */
const pacing = (from: number, to: number) => {
  const gaps: number[] = [], java: number[] = [];
  for (let i = 2; i < frameLog.length; i += 2) {
    if (frameLog[i - 2]! < from || frameLog[i]! > to) continue;
    gaps.push(frameLog[i]! - frameLog[i - 2]!);
    java.push(frameLog[i + 1]! - frameLog[i - 1]!);
  }
  const q = (a: number[], f: number): number => (a.length === 0 ? 0 : [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(f * a.length))]!);
  const r = (v: number): number => Math.round(v * 10) / 10;
  return { frames: gaps.length, gapMs: { median: r(q(gaps, 0.5)), p90: r(q(gaps, 0.9)), p99: r(q(gaps, 0.99)), max: r(q(gaps, 1)) }, javaMs: { median: r(q(java, 0.5)), p90: r(q(java, 0.9)), p99: r(q(java, 0.99)), max: r(q(java, 1)), sum: r(java.reduce((x, y) => x + y, 0)) } };
};
/** Java's turns since the open: each turn's start (ms from the open), length, slices and longest slice, the longest first, and how many there were over each length. */
function turnsBetween(): { count: number; over: Record<string, number>; longest: Array<{ at: number; ms: number; slices: number; slice: number }> } {
  const turns: Array<{ at: number; ms: number; slices: number; slice: number }> = [];
  let cur: { at: number; end: number; slices: number; slice: number } | null = null;
  for (let i = 0; i < sliceLog.length; i += 2) {
    const at = sliceLog[i]!, ms = sliceLog[i + 1]!;
    if (cur && at - cur.end < 0.5) { cur.end = at + ms; cur.slices++; cur.slice = Math.max(cur.slice, ms); continue; }
    if (cur) turns.push({ at: Math.round(cur.at - t0), ms: Math.round((cur.end - cur.at) * 10) / 10, slices: cur.slices, slice: Math.round(cur.slice * 10) / 10 });
    cur = { at, end: at + ms, slices: 1, slice: ms };
  }
  if (cur) turns.push({ at: Math.round(cur.at - t0), ms: Math.round((cur.end - cur.at) * 10) / 10, slices: cur.slices, slice: Math.round(cur.slice * 10) / 10 });
  const over: Record<string, number> = {};
  for (const limit of [5, 10, 20, 50, 100]) over[limit] = turns.filter((t) => t.ms > limit).length;
  return { count: turns.length, over, longest: turns.sort((x, y) => y.ms - x.ms).slice(0, 25) };
}
const result = {
  preload,
  pacing: {
    all: pacing(0, Infinity),
    ...(has('drawn') && has('settled') ? { toSettled: pacing(points['drawn']!.at, points['settled']!.at) } : {}),
    changes: changes.map((c) => ({ key: c.key, ...pacing(c.from.at, c.to.at) })),
  },
  frameLog: frameLog.map((v) => Math.round(v * 10) / 10),
  // Java's turns: runs of slices with under half a millisecond between them (the scheduler lets the event loop in
  // every 50 slices), which is how long Java keeps a thread it shares with the player
  turns: turnsBetween(),
  collections: collectLog.map((v, i) => Math.round((i % 2 === 0 ? v - t0 : v) * 10) / 10),
  engine,
  profile: profile || null,
  failure: failure || null,
  flushes,
  pointsMs: Object.fromEntries(Object.entries(points).map(([k, s]) => [k, s.at - t0])),
  jdk: has('jdk') ? span(points['open']!, points['jdk']!) : null,
  init: has('jdk') && has('init') ? span(points['jdk']!, points['init']!) : null,
  toDisc: has('init') && has('disc') ? span(points['init']!, points['disc']!) : null,
  beforeDisc: has('disc') ? span(points['open']!, points['disc']!) : null,
  startup: has('playlist') ? span(points['open']!, points['playlist']!) : null,
  drawn: has('drawn') ? span(points['open']!, points['drawn']!) : null,
  settled: has('settled') ? span(points['open']!, points['settled']!) : null,
  change: changeSpans[0] ?? null,
  changes: changeSpans,
  natives: profile === 'natives' ? { playlist: nativesAtPlaylist, sinceDrawn: nativesSince(nativesAtDrawn), end: [...nativeTime].map(([k, v]) => ({ key: k, ...v })).sort((x, y) => y.ms - x.ms) } : null,
  link: profile === 'link' ? { playlist: linkAtPlaylist, end: linkTimes() } : null,
  verify: verifyResult,
  boundary: boundaryResult,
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
