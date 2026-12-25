/*
 * Original code for Seikou: the BD-J virtual machine, which runs Java 8 class files on green threads in one JS
 * thread.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { ZipArchive } from './zip';
import { Heap } from './heap';
import { ClassPath, Loader, externalName } from './loader';
import type { JClass, JMethod } from './loader';
import { Invoke, ThrowResult, andThen } from './interpreter';
import type { NativeResult } from './interpreter';
import { JThread, Scheduler } from './threads';
import { NativeTable, registerBootstrapNatives, registerJdkNatives, registerSchedulerNatives } from './natives/index';
import { registerIntrinsics } from './natives/intrinsics/index';
import { openZipStats } from './natives/zip';
import { JavaThrowable } from './values';
import type { JArray, JObject, JValue } from './values';
import type { Vfs } from './vfs';
import { classOf, getStatic, getValue, nativeData, setNativeData, setRef, setRefAt, setValue } from './object';
import { addJvm, atSafePoint, collectNow, collectorStats, configureHeap, heapStats, removeJvm, setCollectorMode, setStress } from './store';
import type { HeapSizes } from './store';
import type { RootSource } from './collector';
import type { JvmMemoryStats } from '@seikou/engine/bdj-types';
import type { NativeModule } from './native/module';
import type { RefusalReason } from './refusal';
import { environmentModule } from './native/environment';
import { BYTECODE_ON_LOOP, closeTables, openTables, tableMirrorMade, type JvmTables } from './native/tables';
import { frameCount, frameMethod, framePc } from './native/frames';
import { closeNativeThreads } from './native/threads-native';
import { closeStreamsOf, jarInflater } from './native/streams';
import { kernelPngRow } from './native/kernels';
export type { JvmMemoryStats } from '@seikou/engine/bdj-types';

/** What a Jvm is built from and how it reaches the outside world. */
export interface JvmOptions {
  /** The boot class path's jars, searched in order (the class library's `rt-bdj.jar` and libbluray's jars). */
  readonly bootJars: readonly Uint8Array[];
  /** Wall-clock time in ms since the epoch: System.currentTimeMillis, nanoTime (scaled) and Unsafe.park deadlines. */
  readonly nowMs: () => number;
  /** Runs `fn` after `ms` milliseconds and returns its cancel function; sleeps, timed waits and parks use it. */
  readonly setTimer: (ms: number, fn: () => void) => () => void;
  /** The scheduler's periodic turn of the event loop (SchedulerOptions.yieldTask). */
  readonly yieldTask?: () => Promise<void>;
  /** What Java writes to standard output (file descriptor 1). */
  readonly stdout: (s: string) => void;
  /** What Java writes to standard error (file descriptor 2). */
  readonly stderr: (s: string) => void;
  /** The file system Java's file natives see; without one, every file open fails with FileNotFoundException. */
  readonly vfs?: Vfs;
  /** Added to the JDK's own (initProperties), as the runtime's -D options are. */
  readonly systemProperties?: ReadonlyMap<string, string>;
  /** JS fast paths for hot class-library methods (natives/intrinsics); default true. */
  readonly intrinsics?: boolean;
  /**
   * Installs intrinsics kept outside the engine (the class library's, packages/bdj-classlib/intrinsics, under its own
   * licence), after the engine's; skipped when `intrinsics` is false.
   */
  readonly extraIntrinsics?: (table: NativeTable) => void;
  /** Class-file bytes the classes may keep (memoryStats().classFileBytes): going over is reported once through `warn`. */
  readonly classBytesBudget?: number;
  /** The VM's own diagnostics (not Java's output). */
  readonly warn?: (line: string) => void;
  /**
   * The Java heap's first and largest size in bytes. The heap is the process's, shared by its JVMs: the first JVM's
   * sizes stand (a desktop's 16 MB growing to 256 MB when it names none), and another JVM naming other sizes while
   * one is alive is an error.
   */
  readonly heapBytes?: HeapSizes;
  /**
   * Tests only: the scheduler collects at every n-th slice boundary, whatever was allocated (1 = every boundary), so
   * an object the collector cannot see is freed while still in use as soon as possible. The heap is the process's, so
   * such a collection reads every live JVM's roots. Unset, collections run only when due.
   */
  readonly collectEvery?: number;
  /**
   * The C module whose memory backs the heap and whose instruction loop runs every Java thread the scheduler runs
   * (native/driver.ts executeNative), the Jvm keeping each class's and method's record in the block
   * (native/tables.ts). The process's heap must already be on the module's memory: `createHeapOn(sizes,
   * memoryBacking(native.memory))`, called once before the first such Jvm, on a memory made for
   * `heapBlockSizes(sizes)`; the constructor throws otherwise. The mode is the process's, as the heap is: every Jvm
   * alive at once is on the same module. Without it the Jvm keeps no tables and the TypeScript interpreter runs its
   * threads, unless the environment asks for the C module (nativeFromEnvironment); null is the TypeScript interpreter
   * whatever the environment asks (a test's reference run beside the C loop's).
   */
  readonly native?: NativeModule | null;
  /**
   * Tests of the tables: the Jvm keeps its records in the block of `native`, but the TypeScript interpreter runs every
   * thread, as it ran them before the C loop could. Default false.
   */
  readonly typescriptThreads?: boolean;
  /**
   * What the JVM does with code and class files that break a rule its proof of safety rests on (bytecode
   * verification, access at resolution, class-level rules): `off` checks nothing beyond what it always checked,
   * `count` checks, counts and reports each refusal and lets the program go on as under `off`, `on` throws the error
   * Java names for it. Unset, the environment's `BDJ_VERIFY` decides (verifyRequested), else `on`.
   */
  readonly verify?: VerifyMode;
  /** Told of each refusal under `count` and `on`, once per rule broken by a class (verifyStats keeps the counts). */
  readonly onRefused?: (r: Refusal) => void;
}

/** The JVM's verification switch (JvmOptions.verify). */
export type VerifyMode = 'off' | 'count' | 'on';

/**
 * One rule broken, as the JVM reports it: what kind of rule, a fixed reason code (never a name from the class), and the
 * class whose code or definition broke it, by the hash of its class file (loader.ts classHash).
 */
export interface Refusal {
  readonly kind: 'verify' | 'access' | 'class-change' | 'loading-constraint' | 'final';
  readonly reason: RefusalReason;
  readonly classHash: string;
}

/** What the JVM has verified and refused so far (Jvm.verifyStats). */
export interface VerifyStats {
  /** Methods verified. */
  readonly verified: number;
  /** Bytes of code in the methods verified. */
  readonly bytes: number;
  /** Refusals: each rule broken by a class (by kind, reason and class hash) counted once, however often it is met. */
  readonly refused: number;
  /** Refusals by `kind:reason`. */
  readonly byReason: ReadonlyMap<string, number>;
  /** The first refusal, or null. */
  readonly first: Refusal | null;
  /** Every refusal counted, in order: each rule broken by a class once. */
  readonly all: readonly Refusal[];
}

/**
 * Tests and tools only: `BDJ_VERIFY=off|count|on` in the environment (Node's `process.env`) sets the verification
 * switch of every JVM made without `JvmOptions.verify`; undefined when it is unset or names none of the three. Read
 * once per JVM, at its construction, beside `BDJ_NATIVE`.
 */
export function verifyRequested(): VerifyMode | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const v = env?.['BDJ_VERIFY'];
  return v === 'off' || v === 'count' || v === 'on' ? v : undefined;
}

/**
 * Tests only: `BDJ_GC_STRESS=1` in the environment (Node's `process.env`; there is none in a browser) runs every JVM
 * under the collector's stress mode (freed memory poisoned, every object access checked; store.setStress) and makes
 * `collectEvery` default to 1, so an existing suite runs under a collection at every safe point unchanged. Read once
 * per JVM, at its construction; unset, it costs nothing more.
 */
function stressFromEnvironment(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.['BDJ_GC_STRESS'] === '1';
}

/**
 * Tests only: `BDJ_NATIVE=1` in the environment (Node's `process.env`) runs every JVM made without `JvmOptions.native`
 * on the C module (packages/bdj/native/bdj.wasm, read from the repository): the heap is made on a module's memory
 * when it is next made, and every Java thread runs on the C loop, so an existing suite runs in that mode unchanged.
 * Read once per JVM, at its construction, beside `BDJ_GC_STRESS`.
 */
function nativeFromEnvironment(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.['BDJ_NATIVE'] === '1';
}

/**
 * Tests only: `BDJ_GC_CROSSCHECK=1` in the environment makes every collection of a heap on the C module's memory run
 * both collectors' markers and compare their marks before the C collector sweeps (store.setCollectorMode
 * 'crosscheck'); with `BDJ_GC_CROSSCHECK_LOG=<prefix>` each JVM's disposal writes the process's collector counts
 * (collector.ts collectorCounts) as JSON to `<prefix>.<process id>`, replacing what an earlier disposal wrote. Read at
 * each JVM's construction.
 */
function crossCheckFromEnvironment(): void {
  const proc = (globalThis as {
    process?: { env?: Record<string, string | undefined>; pid?: number; getBuiltinModule?(name: string): unknown };
  }).process;
  if (proc?.env?.['BDJ_GC_CROSSCHECK'] !== '1') return;
  setCollectorMode('crosscheck');
  const log = proc.env['BDJ_GC_CROSSCHECK_LOG'];
  const fs = proc.getBuiltinModule?.('node:fs') as { writeFileSync(path: string, data: string): void } | undefined;
  if (log === undefined || fs === undefined) return;
  logCrossChecks = () => fs.writeFileSync(`${log}.${proc.pid ?? 0}`, JSON.stringify(collectorStats()));
}

/** Writes the process's collector counts where BDJ_GC_CROSSCHECK_LOG says, or nothing. */
let logCrossChecks: () => void = () => {};

/** What the collector reads of one JVM, until the JVM is disposed. */
class JvmRoots implements RootSource {
  constructor(private readonly jvm: Jvm) {}

  roots(exact: (at: number) => void, maybe: (n: number) => void, _thread?: (record: number) => void, many?: (list: Uint32Array, count: number) => void): void {
    const jvm = this.jvm;
    if (many !== undefined) {
      const interned = jvm.heap.internedList();
      many(interned.list, interned.count);
    } else for (const s of jvm.heap.internedStrings()) exact(s);
    jvm.loader.roots(exact);
    jvm.threads.roots(exact, maybe);
    if (jvm.mainThread !== null) exact(jvm.mainThread);
    for (const p of jvm.pinned) exact(p);
    for (const source of jvm.natives.rootSources) source.roots(exact, maybe);
  }
}

/** What disposing a JVM needs. */
interface Disposal {
  readonly token: object;
  readonly roots: RootSource;
  readonly ids: number[];
  disposed: boolean;
}

function dispose(d: Disposal): void {
  if (d.disposed) return;
  d.disposed = true;
  // the C module's inflate streams the JVM's natives opened: their slots and windows would otherwise stay taken
  closeStreamsOf(d.token);
  removeJvm(d.token, d.roots, d.ids);
}


/** A Throwable's stack, innermost first, kept in its nativeData. */
export interface StackTrace {
  readonly methods: readonly JMethod[];
  readonly pcs: readonly number[];
}

/** HotSpot's MaxJavaStackTraceDepth. */
const MAX_TRACE_DEPTH = 1024;
const TIME_SLICE = 10_000;

/**
 * The BD-J virtual machine: a heap, a class loader over the boot jars, the green-thread scheduler and the native
 * table. It runs on the BD-J worker only, on its one JS thread. boot() starts the JDK; callStatic runs Java code.
 * Java exceptions move through JS as JavaThrowable or ThrowResult; a JS Error means a fault in the JVM itself.
 */
export class Jvm {
  readonly heap: Heap;
  readonly loader: Loader;
  readonly threads: Scheduler;
  /** Native methods, replacements, intrinsics and loop hooks, keyed like `java/lang/Object.hashCode()I`. */
  readonly natives: NativeTable;
  /** The thread the interpreter is running, if any. */
  currentThread: JThread | null = null;
  /** The `main` java.lang.Thread boot() creates; threads callStatic starts run as it, like a JNI-attached thread. */
  mainThread: JObject | null = null;
  /** Set by Runtime.halt (Shutdown.halt0). */
  exitStatus: number | null = null;
  /** Objects the JVM's natives keep for the JVM's life (a linked call site's target); roots of the collector. */
  readonly pinned = new Set<JObject>();
  /** The records this JVM keeps in the block (native/tables.ts); undefined without `JvmOptions.native`. */
  readonly tables: JvmTables | undefined;
  /**
   * The C module the JVM was made with (`JvmOptions.native`, or the environment's), whose memory the heap is on;
   * undefined without one. Natives hand it to native/kernels.ts, which runs their heavy work in C.
   */
  readonly module: NativeModule | undefined;
  /** Whether the C loop runs this JVM's threads (their frames records in the block): with tables, unless `typescriptThreads`. */
  readonly onLoop: boolean;
  private statusSlot = -1;
  private readonly disposal: Disposal;
  /**
   * The JVM's token in the process's heap, which what the JVM keeps outside it is tagged with (the C module's inflate
   * streams, native/streams.ts) so that disposing the JVM can let it go.
   */
  readonly owner: object;
  /** The verification switch (JvmOptions.verify, else the environment's, else `count`). */
  readonly verify: VerifyMode;
  private verifiedMethods = 0;
  private verifiedBytes = 0;
  private refusals = 0;
  private readonly refusedBy = new Map<string, number>();
  private firstRefusal: Refusal | null = null;
  private readonly refusalList: Refusal[] = [];
  /** The refusals counted already, by kind, reason and class hash. */
  private readonly reported = new Set<string>();

  constructor(readonly opts: JvmOptions) {
    this.verify = opts.verify ?? verifyRequested() ?? 'on';
    configureHeap(opts.heapBytes);
    const native = opts.native === undefined ? (nativeFromEnvironment() ? environmentModule() : undefined) : opts.native ?? undefined;
    // before anything else is registered: it throws when the heap is not on the module's memory
    this.tables = native !== undefined ? openTables(native) : undefined;
    this.module = native;
    this.onLoop = this.tables !== undefined && opts.typescriptThreads !== true;
    const stress = stressFromEnvironment();
    if (stress) setStress(true);
    crossCheckFromEnvironment();
    this.disposal = { token: {}, roots: new JvmRoots(this), ids: [], disposed: false };
    this.owner = this.disposal.token;
    addJvm(this.disposal.token, this.disposal.roots);
    // a JVM that cannot be built (an unreadable boot jar) leaves the heap as it found it: a half-built one's roots
    // cannot be read
    try {
      this.heap = new Heap(this);
      this.loader = new Loader(this, new ClassPath(opts.bootJars.map((b) => ZipArchive.open(b)), native !== undefined ? jarInflater(this) : undefined), this.disposal.ids);
      this.natives = new NativeTable();
      // the class library's PNG row hook reaches the C module only through this helper
      if (native !== undefined) {
        this.natives.helpers.packPngRow = (kind, row, spos, out, at, colInc, count, transparent) => kernelPngRow(native, kind, row, spos, out, at, colInc, count, transparent);
      }
      registerBootstrapNatives(this.natives);
      registerSchedulerNatives(this.natives);
      registerJdkNatives(this.natives);
      if (opts.intrinsics !== false) {
        registerIntrinsics(this.natives);
        opts.extraIntrinsics?.(this.natives);
        // on the C loop a small method's bytecode costs less than leaving the loop for its intrinsic
        if (this.onLoop) this.natives.leaveToBytecode(BYTECODE_ON_LOOP);
      }
      this.threads = new Scheduler(this, {
        slice: TIME_SLICE,
        nowMs: opts.nowMs,
        setTimer: opts.setTimer,
        ...(opts.yieldTask ? { yieldTask: opts.yieldTask } : {}),
        collectEvery: opts.collectEvery ?? (stress ? 1 : 0),
      });
    } catch (e) {
      if (this.tables !== undefined) closeTables(this.tables);
      dispose(this.disposal);
      throw e;
    }
  }

  /** Counts a method verified (verify/verified.ts), of `bytes` bytes of code. */
  noteVerified(bytes: number): void {
    this.verifiedMethods++;
    this.verifiedBytes += bytes;
  }

  /** What has been verified and refused so far. */
  verifyStats(): VerifyStats {
    return { verified: this.verifiedMethods, bytes: this.verifiedBytes, refused: this.refusals, byReason: new Map(this.refusedBy), first: this.firstRefusal, all: [...this.refusalList] };
  }

  /**
   * A rule broken: under `count` and `on` the refusal is counted, handed to `onRefused` and reported through `warn` (by
   * kind, reason and class hash, never a name), the first time that class breaks that rule; under `off` nothing
   * happens. Answers whether the caller must
   * throw, which it must only under `on`.
   */
  refuse(r: Refusal): boolean {
    if (this.verify === 'off') return false;
    const key = `${r.kind}:${r.reason}`;
    const once = `${key}:${r.classHash}`;
    if (!this.reported.has(once)) {
      this.reported.add(once);
      this.refusals++;
      this.refusedBy.set(key, (this.refusedBy.get(key) ?? 0) + 1);
      this.firstRefusal ??= r;
      this.refusalList.push({ kind: r.kind, reason: r.reason, classHash: r.classHash });
      this.opts.onRefused?.(r);
      this.opts.warn?.(`BD-J: ${this.verify === 'on' ? 'refused' : 'would refuse'} (${key}) in class ${r.classHash}`);
    }
    return this.verify === 'on';
  }

  /**
   * Collects the process's heap now (every JVM's garbage, not this one's alone); returns the bytes freed. Throws
   * while Java code, a native or a continuation runs (the scheduler collects between slices by itself).
   */
  collect(): number {
    if (this.currentThread !== null || !atSafePoint()) {
      throw new Error('Jvm.collect was called while Java code or a native runs, not at a safe point: collect between runs of the scheduler');
    }
    return collectNow();
  }

  /**
   * Ends the JVM's claim on the heap: its roots go, so the next collection frees its objects, and its classes' ids are
   * released after that. Its threads are halted first; nothing of the JVM may run afterwards, and disposing again does
   * nothing. Throws while Java code, a native or a continuation runs (a native cannot dispose its own JVM: its objects
   * would be freed under it). A JVM must be disposed for its objects ever to be freed: the heap's class table keeps
   * every JVM that is not, and with it everything it holds.
   */
  dispose(): void {
    if (this.disposal.disposed) return;
    if (this.currentThread !== null || !atSafePoint()) {
      throw new Error('Jvm.dispose was called while Java code or a native runs: dispose between runs of the scheduler');
    }
    // the threads end first, while their objects are still there to be told (threadStatus)
    this.threads.halt();
    this.threads.retire();
    this.natives.dispose();
    logCrossChecks();
    if (this.tables !== undefined) {
      closeNativeThreads(this.tables);
      closeTables(this.tables);
    }
    dispose(this.disposal);
  }

  /** What the JVM keeps outside its Java heap, and the process's Java heap. */
  memoryStats(): JvmMemoryStats {
    const vfs = this.opts.vfs?.memoryStats();
    const zips = openZipStats(this);
    const classes = this.loader.classStats;
    const heap = heapStats();
    return {
      heapUsedBytes: heap.usedBytes,
      heapBlockBytes: heap.blockBytes,
      heapMaxBytes: heap.maxBytes,
      heapCollections: heap.collections,
      heapCollectMs: heap.collectMs,
      bootJarBytes: this.opts.bootJars.reduce((n, b) => n + b.byteLength, 0),
      classes: classes.classes,
      classFileBytes: classes.retainedBytes,
      zipHandles: zips.handles,
      zipBytes: zips.bytes,
      vfsFiles: vfs?.memFiles ?? 0,
      vfsBytes: vfs?.memBytes ?? 0,
      vfsUsedBytes: vfs?.memUsed ?? 0,
      jdkFileBytes: vfs?.jdkCacheBytes ?? 0,
    };
  }

  /** Runs a static method on a new Java thread to completion; rejects with the uncaught exception's toString(). */
  async callStatic(cls: string, name: string, desc: string, args: readonly JValue[] = []): Promise<JValue | undefined> {
    let t: JThread;
    try {
      const c = this.loader.loadBoot(cls);
      if (!c) throw new Error(`java.lang.NoClassDefFoundError: ${cls}`);
      const m = c.methods.get(name + desc);
      if (!m?.isStatic) throw new Error(`java.lang.NoSuchMethodError: ${externalName(cls)}.${name}${desc}`);
      t = this.threads.spawn(this.mainThread, m, args);
      if (this.mainThread) setNativeData(this.mainThread, t);
    } catch (e) {
      if (e instanceof JavaThrowable) throw new Error(this.describe(e.obj));
      throw e;
    }
    await this.drive(t, `${externalName(cls)}.${name}`);
    return t.result;
  }

  /** Runs the scheduler until `t` ends; rejects with its uncaught exception's toString(). */
  private async drive(t: JThread, what: string): Promise<void> {
    const ended = new AbortController();
    t.onTerminate = () => ended.abort();
    let outcome = t.state === 'terminated' ? 'idle' : await this.threads.run(ended.signal);
    while (outcome === 'idle' && t.state !== 'terminated' && this.threads.timersPending) {
      await this.threads.nextTimer();
      outcome = await this.threads.run(ended.signal);
    }
    t.onTerminate = null;
    if (t.uncaught) throw new Error(this.describe(t.uncaught));
    if (t.state !== 'terminated') throw new Error(`${what} did not finish (${outcome})`);
  }

  /**
   * JDK startup as HotSpot's Threads::create_vm does it: initialise String, System and ThreadGroup, create the system
   * and main thread groups and the `main` Thread (create_initial_thread_group, create_initial_thread), initialise
   * Class, then run System.initializeSystemClass.
   */
  async boot(): Promise<void> {
    const cls = (name: string): JClass => {
      const c = this.loader.loadBoot(name);
      if (!c) throw new Error(`${name} is not on the boot class path`);
      return c;
    };
    const method = (c: JClass, key: string): JMethod => {
      const m = c.methods.get(key);
      if (!m) throw new Error(`${c.name}.${key} is missing`);
      return m;
    };
    const threadGroup = cls('java/lang/ThreadGroup');
    const thread = cls('java/lang/Thread');
    const system = cls('java/lang/System');
    const t = this.threads.spawnWith(null, (t) => {
      const init = (names: readonly string[], k: () => NativeResult): NativeResult =>
        names.length === 0 ? k() : this.withInit(t, cls(names[0]!), () => init(names.slice(1), k));
      return init(['java/lang/String', 'java/lang/System', 'java/lang/ThreadGroup'], () => {
        const systemGroup = this.heap.newObject(threadGroup);
        const mainGroup = this.heap.newObject(threadGroup);
        return new Invoke(method(threadGroup, '<init>()V'), [systemGroup], () =>
          new Invoke(method(threadGroup, '<init>(Ljava/lang/ThreadGroup;Ljava/lang/String;)V'), [mainGroup, systemGroup, this.heap.intern('main')], () =>
            init(['java/lang/Thread'], () => {
              const main = this.heap.newObject(thread);
              this.setField(main, 'priority', 'I', 5);
              t.javaThread = main;
              setNativeData(main, t);
              this.mainThread = main;
              return new Invoke(method(thread, '<init>(Ljava/lang/ThreadGroup;Ljava/lang/String;)V'), [main, mainGroup, this.heap.intern('main')], () => {
                this.setField(main, 'threadStatus', 'I', 5);
                return init(['java/lang/Class'], () => new Invoke(method(system, 'initializeSystemClass()V'), [], () => undefined));
              });
            }),
          ),
        );
      });
    });
    await this.drive(t, 'System.initializeSystemClass');
  }

  /** Runs `k` once `c` is initialised for thread `t` (JVM Specification §5.5), waiting for or running its initialisers first. */
  withInit(t: JThread, c: JClass, k: () => NativeResult): NativeResult {
    const r = this.loader.initialize(t, c);
    return r === null ? k() : andThen(r, () => this.withInit(t, c, k));
  }

  /** The slot of java.lang.Thread.threadStatus. */
  get threadStatusSlot(): number {
    if (this.statusSlot < 0) this.statusSlot = this.loader.loadBoot('java/lang/Thread')!.declaredField('threadStatus', 'I')!.slot;
    return this.statusSlot;
  }

  /** The class a java.lang.Class instance stands for. */
  classOf(mirror: JObject): JClass {
    return nativeData(mirror) as JClass;
  }

  /** A new array of `component` holding `items`. */
  newArray(component: JClass, items: readonly JValue[]): JArray {
    const arr = this.heap.newArray(this.loader.arrayOf(component), items.length);
    for (let i = 0; i < items.length; i++) setRefAt(arr, i, items[i] as JObject | null);
    return arr;
  }

  /** A boot class that must exist. */
  bootClass(name: string): JClass {
    const c = this.loader.loadBoot(name);
    if (!c) throw new Error(`${name} is not on the boot class path`);
    return c;
  }

  /** Allocates a Throwable without running Java constructors, as HotSpot's own exceptions are. */
  throwNew(cls: string, message?: string): ThrowResult {
    const c = this.loader.loadBoot(cls);
    if (!c) throw new Error(`${cls} is not on the boot class path`);
    const e = this.heap.newObject(c);
    if (message !== undefined) this.setField(e, 'detailMessage', 'Ljava/lang/String;', this.heap.newString(message));
    this.setField(e, 'cause', 'Ljava/lang/Throwable;', e);
    const throwable = this.loader.loadBoot('java/lang/Throwable')!;
    if (throwable.state === 'initialized') {
      const sentinel = throwable.findField('SUPPRESSED_SENTINEL', 'Ljava/util/List;');
      if (sentinel) this.setField(e, 'suppressedExceptions', 'Ljava/util/List;', getStatic(sentinel.cls, sentinel));
    }
    this.fillInStackTrace(e, this.currentThread);
    return new ThrowResult(e);
  }

  /**
   * Records the thread's frames in the Throwable, leaving out fillInStackTrace and the Throwable's own constructors
   * as HotSpot does; `backtrace` becomes non-null so getOurStackTrace builds the elements.
   */
  fillInStackTrace(e: JObject, t: JThread | null): void {
    const methods: JMethod[] = [];
    const pcs: number[] = [];
    let i = t === null ? -1 : frameCount(t) - 1;
    while (i >= 0 && frameMethod(t!, i).name.startsWith('fillInStackTrace')) i--;
    while (i >= 0 && frameMethod(t!, i).name === '<init>' && classOf(e).isSubclassOf(frameMethod(t!, i).cls)) i--;
    for (; i >= 0 && methods.length < MAX_TRACE_DEPTH; i--) {
      methods.push(frameMethod(t!, i));
      pcs.push(framePc(t!, i));
    }
    const trace: StackTrace = { methods, pcs };
    setNativeData(e, trace);
    this.setField(e, 'backtrace', 'Ljava/lang/Object;', e);
  }

  /** The java.lang.Class instance for a class. */
  mirror(cls: JClass): JObject {
    if (!cls.mirror) {
      const classClass = this.loader.loadBoot('java/lang/Class');
      if (!classClass) throw new Error('java/lang/Class is not on the boot class path');
      const m = this.heap.newObject(classClass);
      setNativeData(m, cls);
      const loaderField = classClass.findField('classLoader', 'Ljava/lang/ClassLoader;');
      if (loaderField) setRef(m, loaderField.slot, cls.loader);
      cls.mirror = m;
      if (this.tables !== undefined) tableMirrorMade(this.tables, cls);
    }
    return cls.mirror;
  }

  /** Reads an instance field by name and descriptor (searching superclasses); throws a JS Error when there is none. */
  getField(o: JObject, name: string, desc: string): JValue {
    const f = classOf(o).findField(name, desc);
    if (!f || f.isStatic) throw new Error(`${classOf(o).name} has no field ${name} ${desc}`);
    return getValue(o, f);
  }

  /** Writes an instance field by name and descriptor (searching superclasses); throws a JS Error when there is none. */
  setField(o: JObject, name: string, desc: string, value: JValue): void {
    const f = classOf(o).findField(name, desc);
    if (!f || f.isStatic) throw new Error(`${classOf(o).name} has no field ${name} ${desc}`);
    setValue(o, f, value);
  }

  /** Throwable.toString(), computed natively: the class name, then ': ' and the detail message if there is one. */
  describe(e: JObject): string {
    const message = this.heap.jsString(this.getField(e, 'detailMessage', 'Ljava/lang/String;') as JObject | null);
    return message === null ? externalName(classOf(e).name) : `${externalName(classOf(e).name)}: ${message}`;
  }
}
