/*
 * Original code for Seikou: the green-thread scheduler of the BD-J virtual machine (Java threads, monitors,
 * wait/notify, sleep, interrupt and parking), all on one JS thread.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { JavaThrowable } from './values';
import type { JObject, JValue } from './values';
import type { JClass, JMethod } from './loader';
import type { Jvm } from './jvm';
import type { Heap } from './heap';
import { chars, classOf, getRef, monitorOf, nativeData, setInt, setMonitor, tryEnterMonitor, tryExitMonitor } from './object';
import { STRESS, collectAtRest, collectIfDue, collectNow, hold, registerThread, setHolder, type BlockMonitor } from './store';
import { BLOCKED, Invoke, Suspend, ThrowResult, andThen, checkArgs, complete, execute } from './interpreter';
import type { Frame, NativeResult } from './interpreter';
import { dropPerClassFastPaths } from './natives/intrinsics/common';
import { frameCount, frameMethod, framePc } from './native/frames';
import type { NativeThread } from './native/threads-native';
import { completeNative, executeNative, startNativeThread } from './native/driver';

/**
 * What a green thread is doing: running or ready (`runnable`), blocked entering a monitor, in Object.wait (untimed,
 * or timed), in Thread.sleep or Thread.yield (`sleeping`), in Unsafe.park, waiting on a native's promise
 * (`suspended-native`, which Java sees as RUNNABLE) or ended.
 */
export type ThreadState =
  | 'runnable'
  | 'blocked-monitor'
  | 'waiting'
  | 'timed-waiting'
  | 'sleeping'
  | 'parked'
  | 'suspended-native'
  | 'terminated';

/** java.lang.Thread.threadStatus values (JVMTI state bits), as HotSpot's java_lang_Thread::ThreadStatus sets them. */
const STATUS_RUNNABLE = 0x0005;
const STATUS_BLOCKED = 0x0401;
const STATUS_WAIT = 0x0191;
const STATUS_TIMED_WAIT = 0x01a1;
const STATUS_SLEEPING = 0x00e1;
const STATUS_PARKED = 0x0291;
const STATUS_PARKED_TIMED = 0x02a1;
const STATUS_TERMINATED = 0x0002;

/**
 * One green thread: its own stack of interpreter frames (§2.5.2), run by the Scheduler on the BD-J worker's one JS
 * thread. `javaThread` is its java.lang.Thread; null for the boot thread until `main` exists and for a thread
 * Jvm.callStatic starts before boot.
 */
export class JThread {
  /** The thread's frames, outermost first; the last is the one running. */
  readonly frames: Frame[] = [];
  /**
   * The local variables and operand stacks of every frame, one after another: a frame is a window on it (`Frame.base`,
   * `Frame.sp`), and a call's arguments become the callee's first locals where they lie. Slots above the top frame's
   * `sp` hold stale values.
   */
  readonly values: JValue[] = [];
  private current: ThreadState = 'runnable';
  /** Thread.interrupt's flag. */
  interrupted = false;
  /** The exception that ended the thread, when no handler took it. */
  uncaught: JObject | null = null;
  /** What the thread's first method returned. */
  result: JValue | undefined = undefined;
  /** The slot of java.lang.Thread.threadStatus in `javaThread`, when the scheduler keeps it in sync; else -1. */
  statusSlot = -1;
  /** A 'sleeping' thread that only yielded, which Java sees as RUNNABLE. */
  yielding = false;
  /** A 'parked' thread parked with a timeout, which Java sees as TIMED_WAITING. */
  parkTimed = false;
  /** The thread has run its exit sequence; Thread.isAlive is false from here on. */
  exited = false;
  /** Called when the thread terminates, so a caller waiting for it can stop the scheduler while others run on. */
  onTerminate: (() => void) | null = null;
  /** The object whose monitor the thread last blocked or waited on (thread dumps only; stale once it runs). */
  blocker: JObject | null = null;
  /**
   * What the thread's JS code keeps across a suspension (a native's continuation, values handed to one, a new thread's
   * arguments): pairs of an object's offset (or a value that may be one) and the stack depth when it was recorded.
   * Roots of the collector. An entry recorded at depth d is let go once a collection finds the stack shallower than
   * d - 1, since no continuation made at that depth can still be pending.
   */
  readonly held: number[] = [];
  /**
   * The natives' scopes still open (callNative), innermost last: pairs of the position in `held` where each began and
   * the depth (frames) of the frame that called the native.
   */
  readonly scopes: number[] = [];
  /** The thread's JVM is disposed: whatever monitors it holds or waits on no longer keep their objects. */
  retired = false;
  /** Above 0 while what the thread's JS code allocates need not be held (store.ts Holder.quiet). */
  quiet = 0;
  /** The collection count when an instruction of the thread last found no room (-1: none pending; every allocation an instruction makes clears it): see the interpreter's retryAfterCollection. */
  allocFailedAt = -1;
  /**
   * The thread's values and frames as records in the block (native/threads-native.ts), when they are there; then
   * `frames` and `values` stay empty. Null for a thread the TypeScript interpreter runs. Read the frames through
   * native/frames.ts, which answers for either kind.
   */
  native: NativeThread | null = null;
  /** The scheduler's, for this thread: what the thread does when it next runs (a wakeup's result, or an Invoke to retry); null for nothing. */
  wakeResult: (() => NativeResult) | null = null;
  /** The scheduler's, for this thread: the continuation of its Suspend; null for none. */
  continuation: ((r: JValue | undefined | ThrowResult) => NativeResult) | null = null;
  /** The scheduler's, for this thread: what cancels its sleep's, timed wait's or park's timer; null while it has none. */
  timerCancel: (() => void) | null = null;
  /** When the timer set (timerCancel not null) fires, on the scheduler's clock in milliseconds. */
  timerDue = 0;
  /**
   * The scheduler's, for this thread: the object it waits on in Object.wait (with the recursion count to take its
   * monitor back at) or for a class's initialisation (count 0); null while it waits on neither.
   */
  waitingOn: { readonly o: JObject; readonly count: number } | null = null;
  /** The scheduler's, for this thread: a woken waiter's place in a monitor's entry set, with the count and result it takes the monitor back with; null otherwise. */
  reacquire: { readonly count: number; readonly result: () => NativeResult } | null = null;
  /** The scheduler's, for this thread: whether it is in the run queue. */
  queued = false;
  /** The thread's monitor token, unique in the process and never 0: what a monitor it owns records as its owner. */
  readonly token: number = registerThread(this);
  constructor(
    readonly id: number,
    public javaThread: JObject | null,
  ) {}

  /** The scheduler's state for the thread. Setting it updates threadStatus when synced and runs `onTerminate` on termination. */
  get state(): ThreadState {
    return this.current;
  }

  set state(s: ThreadState) {
    this.current = s;
    if (s !== 'sleeping') this.yielding = false;
    if (this.statusSlot >= 0 && this.javaThread) setInt(this.javaThread, this.statusSlot, this.status());
    if (s === 'terminated') {
      this.native?.finish();
      this.onTerminate?.();
    }
  }

  /** Starts keeping `javaThread`'s threadStatus field in sync with the scheduler's state. */
  syncStatus(slot: number): void {
    this.statusSlot = slot;
    this.state = this.current;
  }

  private status(): number {
    switch (this.current) {
      case 'runnable':
      case 'suspended-native':
        return STATUS_RUNNABLE;
      case 'blocked-monitor':
        return STATUS_BLOCKED;
      case 'waiting':
        return STATUS_WAIT;
      case 'timed-waiting':
        return STATUS_TIMED_WAIT;
      case 'sleeping':
        return this.yielding ? STATUS_RUNNABLE : STATUS_SLEEPING;
      case 'parked':
        return this.parkTimed ? STATUS_PARKED_TIMED : STATUS_PARKED;
      case 'terminated':
        return STATUS_TERMINATED;
    }
  }
}

/**
 * An object's monitor (JVM Specification, Java SE 8, §2.11.10; wait sets as the Java Language Specification §17.2
 * describes them), made on first use.
 */
export interface Monitor {
  /** The thread that holds it; null when free. */
  owner: JThread | null;
  /** How many times the owner has entered it (monitors are reentrant). */
  count: number;
  /** Threads blocked entering, and woken waiters taking it back, in arrival order. */
  readonly entrySet: JThread[];
  /** Threads in Object.wait on it, and threads waiting for the class it mirrors to finish initialising. */
  readonly waitSet: JThread[];
}

/** How the Scheduler runs and keeps time. */
export interface SchedulerOptions {
  /** Bytecodes a thread runs before the next thread's turn. */
  readonly slice: number;
  /** The clock for Unsafe.park's absolute deadlines, in ms (Java's currentTimeMillis clock). */
  readonly nowMs: () => number;
  /** Runs `fn` after `ms` milliseconds; returns a function that cancels it. */
  readonly setTimer: (ms: number, fn: () => void) => () => void;
  /**
   * A turn of the event loop for the scheduler's periodic yield; setTimer(0) by default, which browsers clamp to
   * 4 ms once timers nest.
   */
  readonly yieldTask?: () => Promise<void>;
  /** Tests only (JvmOptions.collectEvery): collect at every n-th slice boundary, whatever was allocated; 0 or absent never. */
  readonly collectEvery?: number;
}

/** Slices between yields to the event loop, so that I/O promises settle. */
/** How long every thread must still wait for the scheduler to call it rest, and collect ahead of need (Scheduler.atRest). */
const REST_MS = 100;
const YIELD_EVERY = 50;
/** setTimeout's largest delay; a longer timed wait wakes early, which Java allows. */
const MAX_TIMER_MS = 0x7fffffff;

const blocked = (): Suspend => new Suspend(BLOCKED);

/**
 * Runs the JVM's green threads round robin on one JS thread: each runnable thread gets `slice` bytecodes, monitors and
 * wait sets are kept here, and sleeps, timed waits and parks are JS timers. A thread blocked on I/O waits on a promise
 * while the others run. Java code never runs in parallel, so a monitor's state needs no atomics.
 */
export class Scheduler {
  private nextId = 1;
  private threads: JThread[] = [];
  private readonly queue: JThread[] = [];
  /** The threads with a timer set (JThread.timerCancel not null). */
  private timerCount = 0;
  private readonly permits = new Set<JThread>();
  private readonly yielded: JThread[] = [];
  private timerWaiters: (() => void)[] = [];
  private io = 0;
  private wake: (() => void) | null = null;
  private failure: { readonly error: unknown } | null = null;
  private running = false;
  private halted = false;
  /** Set by preempt(): the running thread stops at its next call or return. */
  preempted = false;
  /** Time spent running Java threads' slices, in ms; counted only while `Scheduler.timeRuns` is set (measurements). */
  runMs = 0;
  /** Count runMs (tests/bdj/bench-startup.ts sets it); off, a slice costs no clock reads. */
  static timeRuns = false;
  /** The thread that was running when a JS error escaped the interpreter. */
  faulted: JThread | null = null;
  /** Bytecodes per turn; tests shrink it to force preemption at awkward points. */
  slice: number;

  /**
   * SchedulerOptions.collectEvery, 0 for never: collect at every n-th slice boundary. Tests only; a test that shrinks
   * `slice` to a few bytecodes may raise it to keep the collections as far apart in bytecodes as before.
   */
  collectEvery: number;
  /** Slice boundaries passed, counted only while collectEvery is set. */
  private boundaries = 0;

  constructor(
    private readonly jvm: Jvm,
    private readonly opts: SchedulerOptions,
  ) {
    this.slice = opts.slice;
    this.collectEvery = opts.collectEvery ?? 0;
  }

  /** Retires every thread (Jvm.dispose): none of them runs again, and the monitors they hold keep nothing alive. */
  retire(): void {
    for (const t of this.threads) t.retired = true;
  }

  /** Every thread that has not terminated. */
  get live(): readonly JThread[] {
    return this.threads.filter((t) => t.state !== 'terminated');
  }

  /** Some thread sleeps, parks or waits with a timeout. */
  get timersPending(): boolean {
    return this.timerCount > 0;
  }

  /** Settles when the next sleep, park or timed wait times out. */
  nextTimer(): Promise<void> {
    return new Promise((r) => this.timerWaiters.push(r));
  }

  /**
   * Starts a thread running `method` with `args`, its result kept in `JThread.result`. A static method's class is
   * initialised first, as invokestatic would. After halt() the thread is made terminated and never runs.
   */
  spawn(javaThread: JObject | null, method: JMethod, args: readonly JValue[]): JThread {
    if (STRESS) checkArgs(method, args);
    // the arguments wait in the closure below while the class initialises: the thread holds them until it ends
    return this.spawnWith(javaThread, (t) => {
      const call = (): Invoke =>
        new Invoke(method, args, (ret) => {
          t.result = ret;
          return undefined;
        });
      const start = (): NativeResult => {
        const init = method.isStatic ? this.jvm.loader.initialize(t, method.cls) : null;
        return init === null ? call() : andThen(init, start);
      };
      return start();
    }, args);
  }

  /**
   * A new thread whose work is `start`'s result, usually an Invoke chain. What the thread's JS code makes or keeps is
   * held (JThread.held) until the thread ends, unless it is made inside a native's scope. A chain that keeps running
   * (a watcher that loops on sleeps) must put each unit of its work in `inScope`, or its holds grow for ever; under
   * the stress mode a thread holding more than 10,000 entries outside any scope throws. The thread holds `keep` from
   * the start, before anything could collect.
   */
  spawnWith(javaThread: JObject | null, start: (t: JThread) => NativeResult, keep: readonly JValue[] = []): JThread {
    const t = new JThread(this.nextId++, javaThread);
    if (this.halted) {
      t.state = 'terminated';
      return t;
    }
    // one of the threads (its java.lang.Thread and what it keeps roots) before its frames are made, which may collect
    this.threads.push(t);
    for (const a of keep) hold(t, a);
    // in the native mode every thread's frames are in the block, and the C loop runs them
    if (this.jvm.onLoop) {
      try {
        startNativeThread(this.jvm, t);
      } catch (e) {
        this.threads.splice(this.threads.indexOf(t), 1);
        throw e;
      }
    }
    this.inThread(t, () => this.complete(t, start(t)));
    if (t.state === 'runnable') this.enqueue(t);
    return t;
  }

  /**
   * monitorenter (§6.5): takes or re-enters `o`'s monitor and returns true, or puts `t` in its entry set as
   * 'blocked-monitor' and returns false; the caller then retries the entry when the thread next runs. Throws, changing
   * nothing, OutOfMemoryError when `o` has no monitor yet and the heap has no room for one, and InternalError when `t`
   * has entered it 2^32 - 1 times already: the count has no room for another, and an exception at this enter is what
   * the program can handle (a wrapped count would make a later exit throw IllegalMonitorStateException instead).
   */
  monitorEnter(t: JThread, o: JObject): boolean {
    const r = tryEnterMonitor(o, t.token);
    if (r > 0) return true;
    if (r === -1) throw this.noRoomForMonitor();
    if (r === -2) throw new JavaThrowable(this.jvm.throwNew('java/lang/InternalError', 'a monitor entered 4294967295 times').exception);
    const m = monitorOf(o)!;
    t.state = 'blocked-monitor';
    t.blocker = o;
    if (!m.entrySet.includes(t)) {
      m.entrySet.push(t);
      m.entrySetChanged();
    }
    return false;
  }

  /** monitorexit (§6.5): leaves `o`'s monitor once, freeing it at count 0. Throws IllegalMonitorStateException (a JavaThrowable) when `t` does not own it. */
  monitorExit(t: JThread, o: JObject): void {
    const r = tryExitMonitor(o, t.token);
    if (r === 0) throw this.illegalMonitorState();
    if (r === 2) this.release(monitorOf(o)!);
  }

  /**
   * Object.wait: releases `o`'s monitor entirely and waits until notify, interrupt or `ms` milliseconds (0: no
   * timeout), then takes the monitor back at its old count before returning. Returns the exception to throw instead:
   * IllegalMonitorStateException when `t` does not own the monitor, IllegalArgumentException for a negative timeout,
   * InterruptedException when the thread was already interrupted.
   */
  wait(t: JThread, o: JObject, ms: number): NativeResult {
    const m = monitorOf(o);
    if (m?.ownerToken !== t.token) return this.jvm.throwNew('java/lang/IllegalMonitorStateException');
    if (ms < 0) return this.jvm.throwNew('java/lang/IllegalArgumentException', 'timeout value is negative');
    if (takeInterrupt(t)) return this.jvm.throwNew('java/lang/InterruptedException');
    t.waitingOn = { o, count: m.count };
    t.blocker = o;
    m.waitSet.push(t);
    t.state = ms > 0 ? 'timed-waiting' : 'waiting';
    this.release(m);
    if (ms > 0) this.after(t, ms, () => this.endWait(t, () => undefined));
    return blocked();
  }

  /** Object.notify (the first waiter) and notifyAll (`all`). Throws IllegalMonitorStateException when `t` does not own the monitor. */
  notify(o: JObject, all: boolean, t: JThread): void {
    const m = monitorOf(o);
    if (m?.ownerToken !== t.token) throw this.illegalMonitorState();
    this.wakeWaiters(m, all);
  }

  private wakeWaiters(m: BlockMonitor, all: boolean): void {
    // in the wait set's order, without a copy: endWait takes the woken thread out of the set, at the index read
    const set = m.waitSet;
    for (let i = 0; i < set.length; ) {
      const w = set[i]!;
      if (w.waitingOn!.count === 0) {
        i++; // a class initialisation's waiter, which only initFinished wakes
        continue;
      }
      this.endWait(w, () => undefined);
      if (!all) return;
    }
  }

  /**
   * Thread.sleep for `ms` milliseconds; 0 returns at once. Returns IllegalArgumentException for a negative time and
   * InterruptedException when already interrupted.
   */
  sleep(t: JThread, ms: number): NativeResult {
    if (ms < 0) return this.jvm.throwNew('java/lang/IllegalArgumentException', 'timeout value is negative');
    if (takeInterrupt(t)) return this.jvm.throwNew('java/lang/InterruptedException', 'sleep interrupted');
    if (ms === 0) return undefined;
    t.state = 'sleeping';
    this.after(t, ms, () => this.resume(t, () => undefined));
    return blocked();
  }

  /** Thread.yield: the thread goes to the back of the run queue. */
  yield(t: JThread): NativeResult {
    t.yielding = true;
    t.state = 'sleeping';
    t.wakeResult = () => undefined;
    this.yielded.push(t);
    return blocked();
  }

  /** Unsafe.park: `time` is a deadline in ms when absolute, otherwise a timeout in ns (0: none). */
  park(t: JThread, absolute: boolean, time: bigint): NativeResult {
    if (this.permits.delete(t) || t.interrupted) return undefined;
    let ms = 0;
    if (absolute) {
      ms = Number(time) - this.opts.nowMs();
      if (ms <= 0) return undefined;
    } else if (time < 0n) {
      return undefined;
    } else if (time > 0n) {
      ms = Math.max(1, Math.ceil(Number(time) / 1e6));
    }
    t.parkTimed = ms > 0;
    t.state = 'parked';
    if (ms > 0) this.after(t, ms, () => this.resume(t, () => undefined));
    return blocked();
  }

  /** Unsafe.unpark: wakes a parked thread, or gives it the permit that makes its next park return at once. */
  unpark(t: JThread): void {
    if (t.state === 'parked') this.resume(t, () => undefined);
    else this.permits.add(t);
  }

  /** A sleeping or waiting thread throws InterruptedException and the flag clears; a parked one just returns. */
  interrupt(t: JThread): void {
    t.interrupted = true;
    if (t.state === 'sleeping' && t.timerCancel !== null) {
      t.interrupted = false;
      this.resume(t, () => this.jvm.throwNew('java/lang/InterruptedException', 'sleep interrupted'));
    } else if (t.waitingOn?.count) {
      t.interrupted = false;
      this.endWait(t, () => this.jvm.throwNew('java/lang/InterruptedException'));
    } else if (t.state === 'parked') {
      this.resume(t, () => undefined);
    }
  }

  /** JVM Specification §5.5, step 2: waits on the class's monitor until the initialising thread finishes; the caller then retries. */
  awaitInit(t: JThread, c: JClass): NativeResult {
    const o = this.jvm.mirror(c);
    this.ensureMonitor(o).waitSet.push(t);
    t.waitingOn = { o, count: 0 };
    t.blocker = o;
    t.state = 'waiting';
    return blocked();
  }

  /** Wakes the threads waiting for the class's initialisation, which has just completed or failed. */
  initFinished(c: JClass): void {
    const m = c.mirror ? monitorOf(c.mirror) : null;
    if (!m) return;
    const set = m.waitSet;
    for (let i = 0; i < set.length; ) {
      const w = set[i]!;
      if (w.waitingOn!.count === 0) this.endWait(w, () => undefined);
      else i++;
    }
  }

  /** Parks the thread until `p` settles, its value becoming the pending native call's result. */
  suspendOn(t: JThread, p: Promise<JValue | undefined>): void {
    this.suspend(t, new Suspend(p));
  }

  /** Parks the thread on a Suspend; a BLOCKED one is woken by the scheduler instead of its promise. */
  suspend(t: JThread, s: Suspend): void {
    if (s.k) t.continuation = s.k;
    if (s.promise === BLOCKED) return;
    t.state = 'suspended-native';
    this.io++;
    s.promise.then(
      (v) => {
        this.io--;
        hold(t, v);
        this.resume(t, () => v);
      },
      (e: unknown) => {
        this.io--;
        if (e instanceof JavaThrowable) {
          hold(t, e.obj);
          this.resume(t, () => new ThrowResult(e.obj));
        } else {
          this.failure ??= { error: e };
          this.wake?.();
        }
      },
    );
  }

  /**
   * Runtime.halt: every thread ends where it is; run() returns 'idle' and later wakeups are ignored. Once only: the
   * threads' java.lang.Thread objects may be freed after it (a disposed JVM's are), so a second halt touches nothing.
   */
  halt(): void {
    if (this.halted) return;
    this.halted = true;
    for (const t of this.threads) {
      // a thread that has ended is left alone: its java.lang.Thread is no root once it has ended, and may be freed
      if (t.state === 'terminated') continue;
      this.cancelTimer(t);
      t.frames.length = 0;
      t.state = 'terminated';
    }
    for (const q of this.queue) q.queued = false;
    this.queue.length = 0;
    dropPerClassFastPaths();
    for (const t of this.threads) {
      t.wakeResult = null;
      t.continuation = null;
      t.waitingOn = null;
      t.reacquire = null;
    }
    this.yielded.length = 0;
    this.wake?.();
  }

  /** Ends the running thread's slice at its next method call or return (a native that must stop the run now). */
  preempt(): void {
    if (this.running) this.preempted = true;
  }

  /** Whether halt() has run. */
  get isHalted(): boolean {
    return this.halted;
  }

  /** The thread, already blocked, does `r` when it next runs. */
  later(t: JThread, r: NativeResult): void {
    if (r instanceof Invoke) for (const a of r.args) hold(t, a);
    t.wakeResult = () => r;
  }

  /** The thread, already blocked, computes its result with `fn` when it next runs (to retry a monitor entry). */
  onWake(t: JThread, fn: () => NativeResult): void {
    t.wakeResult = fn;
  }

  /**
   * A thread dump for diagnostics (no effect on the threads): the scheduler's counts, then each live thread's id,
   * name, state, what it waits on and who owns that monitor, and its top `depth` frames, innermost first.
   */
  dump(frameText: (m: JMethod, pc: number) => string, depth = 8): string[] {
    const lines = [
      `threads: ${this.live.length} live, ${this.queue.length} queued, ${this.yielded.length} yielded, ${this.io} on I/O, ${this.timerCount} timed, ` +
        `${this.timerWaiters.length} timer waiters${this.running ? ', running' : ''}${this.halted ? ', halted' : ''}`,
    ];
    for (const t of this.live) {
      let on = '';
      const o = t.blocker;
      if (o && (t.state === 'blocked-monitor' || t.state === 'waiting' || t.state === 'timed-waiting')) {
        const owner = monitorOf(o)?.owner;
        on = ` on ${objectText(this.jvm.heap, o)}${t.waitingOn?.count === 0 ? ' (class initialisation)' : ''}${owner ? `, owned by #${owner.id}` : ''}`;
      }
      const flags = `${t.timerCancel !== null ? ', timer' : ''}${t.queued ? ', queued' : ''}${t.wakeResult !== null ? ', woken' : ''}${this.permits.has(t) ? ', permit' : ''}`;
      lines.push(`#${t.id} "${this.threadName(t)}" ${t.yielding ? 'yielding' : t.state}${on}${flags}`);
      const n = frameCount(t);
      for (let i = n - 1; i >= Math.max(0, n - depth); i--) lines.push(`    at ${frameText(frameMethod(t, i), framePc(t, i))}`);
      if (n > depth) lines.push(`    ... ${n - depth} more`);
    }
    return lines;
  }

  private threadName(t: JThread): string {
    const o = t.javaThread;
    if (!o) return '(attached)';
    const f = classOf(o).findField('name', 'Ljava/lang/String;') ?? classOf(o).findField('name', '[C');
    const v = f && !f.isStatic ? getRef(o, f.slot) : null;
    if (!v) return '?';
    if (classOf(v).name === '[C') return String.fromCharCode(...chars(v));
    return this.jvm.heap.jsString(v) ?? '?';
  }

  /**
   * Runs until no thread can make progress; resolves 'idle' (no live thread, or some thread waits on a timer) or
   * 'deadlock' (every live thread blocked on a monitor or untimed wait). Rejects if a suspension fails with a JS error.
   */
  async run(signal?: AbortSignal): Promise<'idle' | 'deadlock' | 'aborted'> {
    if (this.running) throw new Error('Scheduler.run is already running');
    this.running = true;
    const onAbort = (): void => this.wake?.();
    signal?.addEventListener('abort', onAbort);
    try {
      let slices = 0;
      for (;;) {
        if (this.halted) return 'idle';
        if (this.failure) {
          const { error } = this.failure;
          this.failure = null;
          throw error;
        }
        if (signal?.aborted) return 'aborted';
        if (this.yielded.length > 0) for (const y of this.yielded.splice(0)) this.makeRunnable(y);
        const t = this.queue.shift();
        if (t) {
          t.queued = false;
          if (t.state === 'runnable') {
            try {
              this.step(t);
            } catch (e) {
              this.faulted = t;
              throw e;
            } finally {
              this.preempted = false;
            }
            if (t.state === 'runnable') this.enqueue(t);
          }
          // between slices no Java code or native runs: the one place a collection may
          if (this.collectEvery > 0 && ++this.boundaries % this.collectEvery === 0) collectNow();
          else collectIfDue();
          if (++slices % YIELD_EVERY === 0) await (this.opts.yieldTask ? this.opts.yieldTask() : new Promise<void>((r) => this.opts.setTimer(0, r)));
          continue;
        }
        if (this.io > 0) {
          await new Promise<void>((r) => (this.wake = r));
          this.wake = null;
          continue;
        }
        // every thread waits: a collection now, if none wakes soon, is one fewer in the middle of what comes next
        if (this.atRest()) collectAtRest();
        return this.timerCount > 0 || this.live.length === 0 ? 'idle' : 'deadlock';
      }
    } finally {
      this.running = false;
      this.wake = null;
      signal?.removeEventListener('abort', onAbort);
      this.threads = this.live.slice();
    }
  }

  private step(t: JThread): void {
    const result = t.wakeResult;
    if (result) {
      t.wakeResult = null;
      const k = t.continuation ?? undefined;
      t.continuation = null;
      // inThread's work, written out: a wake-up is the hand-off's commonest step, and this makes no closure for it
      const previous = this.jvm.currentThread;
      this.jvm.currentThread = t;
      const holder = setHolder(t);
      try {
        let r: NativeResult;
        let v: NativeResult = undefined;
        let thrown: ThrowResult | null = null;
        try {
          v = result();
        } catch (e) {
          if (!(e instanceof JavaThrowable)) throw e;
          thrown = new ThrowResult(e.obj);
        }
        try {
          if (thrown) r = k ? k(thrown) : thrown;
          else r = !k ? v : v instanceof Invoke || v instanceof Suspend ? andThen(v, k, (e) => k(new ThrowResult(e))) : k(v);
        } catch (e) {
          if (!(e instanceof JavaThrowable)) throw e;
          r = new ThrowResult(e.obj);
        }
        this.complete(t, r);
      } finally {
        this.jvm.currentThread = previous;
        setHolder(holder);
      }
      if (t.state !== 'runnable') return;
    }
    if (Scheduler.timeRuns) {
      const start = performance.now();
      this.execute(t);
      this.runMs += performance.now() - start;
    } else this.execute(t);
  }

  /** Applies a native's result to `t`, by the interpreter whose frames `t` has (the C loop's in the native mode). */
  private complete(t: JThread, r: NativeResult): void {
    if (t.native !== null) completeNative(this.jvm, t, r);
    else complete(this.jvm, t, r);
  }

  /** Runs `t` for a slice, on the C loop when its frames are in the block. */
  private execute(t: JThread): void {
    if (t.native !== null) executeNative(this.jvm, t, this.slice);
    else execute(this.jvm, t, this.slice);
  }

  private inThread(t: JThread, fn: () => void): void {
    const previous = this.jvm.currentThread;
    this.jvm.currentThread = t;
    const holder = setHolder(t);
    try {
      fn();
    } finally {
      this.jvm.currentThread = previous;
      setHolder(holder);
    }
  }

  /**
   * The collector's roots the threads hold: each live thread's slots up to its top frame's end (any number there may
   * be a reference; a thread whose frames are in the block has its slots scanned by native/threads-native.ts), its frames' monitors, its java.lang.Thread, uncaught exception, blocker and result, what its JS
   * code holds (JThread.held, let go first where the stack has unwound past it), and the objects waited on.
   */
  roots(exact: (at: number) => void, maybe: (n: number) => void): void {
    for (const t of this.threads) {
      if (t.uncaught !== null) exact(t.uncaught);
      if (typeof t.result === 'number') maybe(t.result);
      // an ended thread's exception and result wait for whoever started it, until run() returns
      if (t.state === 'terminated') continue;
      const frames = t.frames;
      const top = frames[frames.length - 1] as (Frame & { readonly end?: number; readonly lock?: JObject | null }) | undefined;
      const end = top?.end ?? 0;
      const values = t.values;
      for (let i = 0; i < end && i < values.length; i++) {
        const v = values[i];
        if (typeof v === 'number') maybe(v);
      }
      for (const f of frames as readonly (Frame & { readonly lock?: JObject | null })[]) if (f.lock) exact(f.lock);
      if (t.javaThread !== null) exact(t.javaThread);
      if (t.blocker !== null) exact(t.blocker);
      prune(t);
      const held = t.held;
      for (let i = 0; i < held.length; i += 2) maybe(held[i]!);
    }
    for (const t of this.threads) if (t.waitingOn !== null) exact(t.waitingOn.o);
  }

  private enqueue(t: JThread): void {
    if (t.queued) return;
    t.queued = true;
    this.queue.push(t);
  }

  private makeRunnable(t: JThread): void {
    if (this.halted) return;
    t.state = 'runnable';
    t.blocker = null; // woken, or given its monitor back
    this.enqueue(t);
    this.wake?.();
  }

  private resume(t: JThread, result: () => NativeResult): void {
    this.cancelTimer(t);
    t.wakeResult = result;
    this.makeRunnable(t);
  }

  /**
   * Frees a monitor and hands it on: to a waiter woken by notify, which takes the monitor back at its old count, or
   * by waking the first thread blocked entering, which retries its entry. Either way the releasing thread's slice
   * ends here (preempt), so the woken thread runs before the releaser goes on, as on HotSpot, where it runs in
   * parallel at once. Without it, a MediaTracker waiter woken by an image's "complete" only ran after the fetcher had
   * also reported its late error, which held some discs back from their menus.
   */
  private release(m: BlockMonitor): void {
    m.owner = null;
    m.count = 0;
    const next = m.entrySet.shift();
    if (!next) return;
    m.entrySetChanged();
    const re = next.reacquire;
    if (!re) {
      this.makeRunnable(next);
      this.preempt();
      return;
    }
    next.reacquire = null;
    m.owner = next;
    m.count = re.count;
    this.resume(next, re.result);
    this.preempt();
  }

  private endWait(t: JThread, result: () => NativeResult): void {
    const w = t.waitingOn;
    if (!w) return;
    t.waitingOn = null;
    this.cancelTimer(t);
    const m = monitorOf(w.o)!;
    m.waitSet.splice(m.waitSet.indexOf(t), 1);
    if (w.count === 0) {
      this.resume(t, result);
    } else if (m.ownerToken === 0) {
      m.owner = t;
      m.count = w.count;
      this.resume(t, result);
    } else {
      t.state = 'blocked-monitor';
      m.entrySet.push(t);
      m.entrySetChanged();
      t.reacquire = { count: w.count, result };
    }
  }

  /** Whether no thread's timer fires within REST_MS: the threads wait for an event, or sleep for a while yet. */
  private atRest(): boolean {
    if (this.timerCount === 0) return true;
    const soon = this.opts.nowMs() + REST_MS;
    for (const t of this.live) if (t.timerCancel !== null && t.timerDue < soon) return false;
    return true;
  }

  private after(t: JThread, ms: number, fn: () => void): void {
    this.cancelTimer(t);
    let cancel: () => void = () => {};
    const fire = (): void => {
      if (t.timerCancel !== cancel) return;
      t.timerCancel = null;
      this.timerCount--;
      fn();
      const waiters = this.timerWaiters;
      this.timerWaiters = [];
      for (const w of waiters) w();
    };
    cancel = this.opts.setTimer(Math.min(ms, MAX_TIMER_MS), fire);
    t.timerCancel = cancel;
    t.timerDue = this.opts.nowMs() + Math.min(ms, MAX_TIMER_MS);
    this.timerCount++;
  }

  private cancelTimer(t: JThread): void {
    const cancel = t.timerCancel;
    if (!cancel) return;
    t.timerCancel = null;
    this.timerCount--;
    cancel();
  }

  private illegalMonitorState(): JavaThrowable {
    return new JavaThrowable(this.jvm.throwNew('java/lang/IllegalMonitorStateException').exception);
  }

  /** OutOfMemoryError, for an object whose first monitor finds no room in the heap. */
  private noRoomForMonitor(): JavaThrowable {
    return new JavaThrowable(this.jvm.throwNew('java/lang/OutOfMemoryError', 'Java heap space').exception);
  }

  /** `o`'s monitor, made free on first use; throws OutOfMemoryError when the heap has no room for it. */
  private ensureMonitor(o: JObject): BlockMonitor {
    const m = monitorOf(o);
    if (m !== null) return m;
    try {
      setMonitor(o, { owner: null, count: 0, entrySet: [], waitSet: [] });
    } catch (e) {
      if (e instanceof RangeError) throw this.noRoomForMonitor();
      throw e;
    }
    return monitorOf(o)!;
  }
}

/** An object as a thread dump names it: its class and identity hash, or the class a mirror stands for. */
function objectText(heap: Heap, o: JObject): string {
  // a Class mirror's native datum is the class it stands for (Jvm.mirror)
  const c = classOf(o).name === 'java/lang/Class' ? (nativeData(o) as JClass | null) : null;
  if (c !== null) return `class ${c.name.replace(/\//g, '.')}`;
  return `${classOf(o).name.replace(/\//g, '.')}@${(heap.storedHash(o) >>> 0).toString(16)}`;
}

function takeInterrupt(t: JThread): boolean {
  const was = t.interrupted;
  t.interrupted = false;
  return was;
}

/**
 * Lets go of what `t` holds that no pending continuation can need: entries recorded deeper than one frame below the
 * stack's top. The scopes' marks move down with the entries let go below them.
 */
export function prune(t: JThread): void {
  const held = t.held;
  const scopes = t.scopes;
  const limit = frameCount(t) + 1;
  let w = 0;
  let m = 0;
  for (let r = 0; r < held.length; r += 2) {
    while (m < scopes.length && scopes[m]! <= r) {
      scopes[m] = w;
      m += 2;
    }
    if (held[r + 1]! <= limit) {
      held[w] = held[r]!;
      held[w + 1] = held[r + 1]!;
      w += 2;
    }
  }
  for (; m < scopes.length; m += 2) scopes[m] = w;
  held.length = w;
}
