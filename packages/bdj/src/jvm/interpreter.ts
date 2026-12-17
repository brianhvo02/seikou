/*
 * Original code for Seikou: the bytecode interpreter of the BD-J virtual machine (JVM specification, chapter 6).
 * Java calls never recurse in JS: each pushes a Frame on the thread, so a green thread can park mid-stack.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { CpEntry } from './classfile';
import { ACC_ABSTRACT, ACC_FINAL, ACC_PRIVATE, LoadPending, classHash, externalName, selectMethod } from './loader';
import { classAccessible, finalPutAllowed, memberAccessible, protectedAcrossLoaders } from './access';
import type { Refusal } from './jvm';
import type { NativeFn } from './natives/index';
import { tableHandlerResolved } from './native/tables';
import { checkStructure } from './native/code-check';
import { isVerified, verified } from './verify/verified';
import { frameCount } from './native/frames';
import type { JClass, JField, JMethod } from './loader';
import { JavaThrowable, isWide } from './values';
import type { JObject, JValue, Ref } from './values';
import { descriptorNames } from './constraints';
import type { JThread } from './threads';
import type { Jvm } from './jvm';
import { linkCallSite, resolveConstant, signaturePolymorphic } from './natives/invoke';
import { DECLINE } from './natives/intrinsics/common';
import { hookLocalDescs, wrongArgument, wrongHookLocal, wrongReturn } from './boundary';
import { CLASSES, F32, F64, I16, I32, I64, I8, STRESS, U16, U32, allocate, allocateObject, check, collectionCount, enterMonitor, exitMonitor, hold, setHolder } from './store';
import { getStatic, getValue, putStatic, putValue } from './object';

/**
 * A method's frame (JVM Specification, Java SE 8, §2.6): its local variables and operand stack, a long or double
 * taking two slots in each. The slots are a window on the thread's `values`: the locals from `base`, the operand
 * stack after them. A native method has a marker frame with no slots while it runs.
 */
export interface Frame {
  readonly method: JMethod;
  /** The bytecode offset of the instruction running, or to run next once the frame resumes. */
  pc: number;
  /** Where the local variables (§2.6.1, parameters first) start in the thread's `values`. */
  readonly base: number;
  /** One past the top of the operand stack (§2.6.2), as an index into the thread's `values`. */
  sp: number;
  /** Receives the frame's return value or exception instead of its caller, for a call a native made (Invoke). */
  then?: (ret: JValue | undefined, thrown: JObject | null) => NativeResult;
}

/**
 * What a native method gives back: a value (a JValue, or undefined for void), a Suspend to park the thread, an
 * Invoke to call a Java method and continue with its result, or a ThrowResult to throw.
 */
export type NativeResult = JValue | undefined | Suspend | Invoke | ThrowResult;

/**
 * The thread parks until the promise settles; its value, passed through `k` when given, is the native method's result
 * (a rejection with a JavaThrowable reaches `k` as a ThrowResult). The promise must resolve to a plain JValue or
 * undefined, never to an Invoke or a Frame: both have a `then` property, so the promise machinery would call it as a
 * thenable and the thread would hang without an error.
 */
export class Suspend {
  constructor(
    readonly promise: Promise<JValue | undefined>,
    readonly k?: (r: JValue | undefined | ThrowResult) => NativeResult,
  ) {}
}

/** The promise of a Suspend the scheduler settles itself: the thread is in a monitor wait, a sleep or a park. */
export const BLOCKED: Promise<never> = new Promise<never>(() => {});

/** Calls exactly `method` (no virtual selection, no class initialisation) and continues with `then`. */
export class Invoke {
  constructor(
    readonly method: JMethod,
    readonly args: readonly JValue[],
    readonly then: (ret: JValue | undefined) => NativeResult,
    /** Receives an exception the call throws; without it the exception propagates. */
    readonly onThrow?: (thrown: JObject) => NativeResult,
    /**
     * The call is the class library's own whoever's frame is below it: a lambda form's, made for a method handle
     * whose member was resolved (and so tested) already. A native it reaches sees NativeContext.library.
     */
    readonly library = false,
  ) {}
}

/** A native's result that throws `exception` in the calling thread. */
export class ThrowResult {
  constructor(readonly exception: JObject) {}
}

/** Why execute() returned: its bytecode budget ran out or the thread was preempted, it blocked, or it ended. */
export type ExitReason = 'budget' | 'blocked' | 'finished';

/** The deepest a thread's stack gets: a call beyond it throws StackOverflowError (§2.5.2). */
export const MAX_FRAMES = 4000;

class JFrame implements Frame {
  pc: number;
  /** Where to continue once the call made at `pc` completes; `pc` itself to retry the instruction. */
  nextPc: number;
  /** The pending native call returns a double, which takes two slots (a number alone does not say so). */
  wideResult: boolean;
  then: ((ret: JValue | undefined, thrown: JObject | null) => NativeResult) | undefined;
  /** The monitor a synchronized method holds. */
  lock: JObject | null;
  constructor(
    readonly method: JMethod,
    readonly base: number,
    public sp: number,
    /** One past the frame's last slot: where the next frame's slots may start when this one is not calling it. */
    readonly end: number,
  ) {
    // assigned here, not as field initialisers: JavaScriptCore without a JIT makes an object with initialisers at
    // half the speed, and a frame is made for every call
    this.pc = 0;
    this.nextPc = 0;
    this.wideResult = false;
    this.then = undefined;
    this.lock = null;
  }
}

/** An exception the interpreter raises, created once the frame's pc is saved so the stack trace is right. */
export class PendingThrow {
  constructor(
    readonly cls: string,
    readonly message?: string,
  ) {}
}

/** Runs `k` on the result of `r` once any calls and suspensions it makes complete; exceptions go to `onThrow` when given. */
export function andThen(
  r: NativeResult,
  k: (ret: JValue | undefined) => NativeResult,
  onThrow?: (thrown: JObject) => NativeResult,
): NativeResult {
  if (r instanceof Invoke) {
    return new Invoke(
      r.method,
      r.args,
      (ret) => andThen(r.then(ret), k, onThrow),
      (e) => (r.onThrow ? andThen(r.onThrow(e), k, onThrow) : onThrow ? onThrow(e) : new ThrowResult(e)),
      r.library,
    );
  }
  if (r instanceof ThrowResult) return onThrow ? onThrow(r.exception) : r;
  if (r instanceof Suspend) {
    const s = r;
    return new Suspend(s.promise, (v) => andThen(s.k ? s.k(v) : v, k, onThrow));
  }
  return k(r);
}

/** Sets and returns how many slots `m`'s local variables take, and sets how many its whole frame takes. */
function sizeFrame(m: JMethod): number {
  const code = m.code!;
  const locals = (m.frameLocals = Math.max(code.maxLocals, m.argSlots));
  m.frameSlots = locals + code.maxStack;
  return locals;
}

/** A frame for `m` whose locals start at `base` of `t.values`, which grows to hold it. */
function newFrame(t: JThread, m: JMethod, base: number): JFrame {
  const locals = m.frameLocals ?? sizeFrame(m);
  const end = base + m.frameSlots!;
  const values = t.values;
  if (end > values.length) for (let n = end + 256; values.length < n; ) values.push(null);
  return new JFrame(m, base, base + locals, end);
}

/** Where a frame pushed on `t` by anything but a call from its top frame starts: past every slot in use. */
function freeBase(t: JThread): number {
  const n = t.frames.length;
  return n === 0 ? 0 : (t.frames[n - 1] as JFrame).end;
}

/** Whether a field, parameter or return descriptor names a reference (`L…;` or an array). */
const isRefDesc = (d: string): boolean => d.charCodeAt(0) === 0x4c || d.charCodeAt(0) === 0x5b;

/**
 * Stress mode (store.setStress): throws unless every reference among `args`, by `m`'s descriptor (the receiver, then
 * the `L…;` and array parameters; null skipped), is a live object. Called where values from the TypeScript side
 * become Java-visible: an Invoke's arguments, a new thread's. One entry per argument, as Invoke carries them.
 */
export function checkArgs(m: JMethod, args: readonly (JValue | undefined)[]): void {
  let k = 0;
  if (!m.isStatic) {
    const v = args[k++];
    if (v !== null && v !== undefined) check(v as number);
  }
  for (const a of m.argTypes) {
    const v = args[k++];
    if (v !== null && v !== undefined && isRefDesc(a)) check(v as number);
  }
}

/** Stress mode: throws unless `v`, what `m` returns, is a live object when `m` returns a reference (null skipped). */
export function checkResult(m: JMethod, v: unknown): void {
  if (v !== null && v !== undefined && isRefDesc(m.returnType)) check(v as number);
}

/**
 * monitorenter for `t` on `o`, its common case (a free monitor, or one `t` holds) here over the block, and the rest
 * the scheduler's (Scheduler.monitorEnter): true when `t` holds it, false when `t` blocked on it.
 */
function enter(jvm: Jvm, t: JThread, o: JObject): boolean {
  if (STRESS) check(o);
  return enterMonitor(o, t.token) === 1 || jvm.threads.monitorEnter(t, o);
}

/** monitorexit for `t` on `o`, its common case here over the block, and the rest the scheduler's (Scheduler.monitorExit). */
function leave(jvm: Jvm, t: JThread, o: JObject): void {
  if (STRESS) check(o);
  if (exitMonitor(o, t.token) !== 1) jvm.threads.monitorExit(t, o);
}

/**
 * Takes the monitor of `lock` for a synchronized call by `t`, before anything of the call is made: true when `t` holds
 * it; false when `t` blocked on it (the call is tried again when the thread next runs); or the OutOfMemoryError the
 * call throws instead, when the object has no monitor yet and the heap has no room for one.
 */
export function lockForCall(jvm: Jvm, t: JThread, lock: JObject): boolean | JObject {
  try {
    return jvm.threads.monitorEnter(t, lock);
  } catch (e) {
    if (e instanceof JavaThrowable) return e.obj;
    throw e;
  }
}

/** Applies a native's result to the thread's top frame, or ends the thread when it has none. */
export function complete(jvm: Jvm, t: JThread, r: NativeResult): void {
  if (t.state === 'suspended-native') t.state = 'runnable';
  for (;;) {
    if (r instanceof Invoke) {
      const inv = r;
      const m = inv.method;
      // each reference argument of its declared class, whoever made the Invoke, before anything of the call is made
      const wrong = wrongArgument(jvm, m, inv.args);
      if (wrong !== null) {
        const e = jvm.throwNew('java/lang/VerifyError', wrong).exception;
        r = inv.onThrow ? inv.onThrow(e) : new ThrowResult(e);
        continue;
      }
      if (m.isNative) {
        if (jvm.threads.preempted) {
          jvm.threads.later(t, inv);
          return;
        }
        const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (inv.args[0] as JObject)) : null;
        const locked = lock ? lockForCall(jvm, t, lock) : true;
        if (locked === false) {
          jvm.threads.later(t, inv);
          return;
        }
        if (locked !== true) {
          r = inv.onThrow ? inv.onThrow(locked) : new ThrowResult(locked);
          continue;
        }
        if (STRESS) checkArgs(m, inv.args);
        // the continuation may keep what the native gives it across a later suspension: the thread holds it
        const onThrow = inv.onThrow;
        const done = unlocking(jvm, t, lock, callNative(jvm, t, m, inv.args, true, inv.library));
        if (typeof done !== 'object' || done === null) {
          hold(t, done);
          r = inv.then(done);
        } else if (done instanceof ThrowResult) {
          if (onThrow) {
            hold(t, done.exception);
            r = onThrow(done.exception);
          } else r = done;
        } else {
          r = andThen(
            done,
            (v) => {
              hold(t, v);
              return inv.then(v);
            },
            onThrow &&
              ((e) => {
                hold(t, e);
                return onThrow(e);
              }),
          );
        }
        continue;
      }
      if (m.intrinsic !== undefined && m.argSlots === inv.args.length && t.frames.length < MAX_FRAMES) {
        // one slot per argument (no long or double), so the arguments are laid out as on an operand stack; what the
        // intrinsic allocates is handed straight on, so the thread lets it go
        if (STRESS) checkArgs(m, inv.args);
        t.quiet++;
        let v;
        try {
          v = m.intrinsic(jvm, t, m, inv.args, 0);
        } finally {
          t.quiet--;
        }
        if (v !== DECLINE) {
          if (STRESS) checkResult(m, v);
          hold(t, v);
          r = inv.then(v);
          continue;
        }
      }
      const thrown = (e: JObject): NativeResult => (inv.onThrow ? inv.onThrow(e) : new ThrowResult(e));
      if (!m.code) {
        r = thrown(jvm.throwNew('java/lang/AbstractMethodError', `${externalName(m.cls.name)}.${m.name}${m.desc}`).exception);
        continue;
      }
      if (t.frames.length >= MAX_FRAMES) {
        r = thrown(jvm.throwNew('java/lang/StackOverflowError').exception);
        continue;
      }
      // verified before anything of the call is made: a load it waits for runs first, then the Invoke again
      if (m.verdict !== true) {
        const failed = verifying(jvm, m, inv, thrown);
        if (failed !== null) {
          r = failed;
          continue;
        }
      }
      if (STRESS) checkArgs(m, inv.args);
      // the monitor first, so that a thread that blocks or cannot have it leaves nothing of the call behind
      const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (inv.args[0] as JObject)) : null;
      const locked = lock !== null ? lockForCall(jvm, t, lock) : true;
      if (locked === false) {
        jvm.threads.later(t, inv);
        return;
      }
      if (locked !== true) {
        r = thrown(locked);
        continue;
      }
      const callee = newFrame(t, m, freeBase(t));
      const values = t.values;
      let s = callee.base;
      let k = 0;
      if (!m.isStatic) values[s++] = inv.args[k++]!;
      for (const a of m.argTypes) {
        values[s] = inv.args[k++]!;
        s += isWide(a) ? 2 : 1;
      }
      callee.then = (ret, e) => (e ? thrown(e) : inv.then(ret));
      if (lock !== null) callee.lock = lock;
      t.frames.push(callee);
      return;
    }
    if (r instanceof ThrowResult) {
      if (STRESS) check(r.exception);
      throwInto(jvm, t, r.exception);
      return;
    }
    if (r instanceof Suspend) {
      jvm.threads.suspend(t, r);
      return;
    }
    const caller = t.frames[t.frames.length - 1] as JFrame | undefined;
    if (!caller) {
      t.state = 'terminated';
      return;
    }
    if (r !== undefined) {
      t.values[caller.sp++] = r;
      if (typeof r === 'bigint' || caller.wideResult) caller.sp++;
    }
    caller.pc = caller.nextPc;
    return;
  }
}

/**
 * verified(m) for an Invoke `inv` of `m`: null when the call may go on; otherwise what to complete instead: the class
 * load the verification waits for, then `inv` again (a failed load handed to `thrown`), or the error the verification
 * throws, handed to `thrown`.
 */
export function verifying(jvm: Jvm, m: JMethod, inv: Invoke, thrown: (e: JObject) => NativeResult): NativeResult | null {
  try {
    verified(jvm, m);
    return null;
  } catch (e) {
    if (e instanceof LoadPending) return andThen(e.work, () => inv, thrown);
    if (e instanceof PendingThrow) return thrown(jvm.throwNew(e.cls, e.message).exception);
    if (e instanceof JavaThrowable) return thrown(e.obj);
    throw e;
  }
}

/** Releases a synchronized native's monitor once its result is complete, whether it returns or throws. */
function unlocking(jvm: Jvm, t: JThread, lock: JObject | null, r: NativeResult): NativeResult {
  if (!lock) return r;
  return andThen(
    r,
    (v) => {
      jvm.threads.monitorExit(t, lock);
      return v;
    },
    (e) => {
      jvm.threads.monitorExit(t, lock);
      return new ThrowResult(e);
    },
  );
}

/**
 * Runs a native with a marker frame on the thread while it runs synchronously, so stack walks (exceptions it
 * throws, getCallerClass) see it as HotSpot's native frame; the marker is gone before its result is applied.
 * `library` is an Invoke's (Invoke.library), given the native as NativeContext.library.
 */
function callNative(jvm: Jvm, t: JThread, m: JMethod, args: readonly JValue[], holdArgs = false, library = false): NativeResult {
  const top = freeBase(t);
  t.frames.push(new JFrame(m, top, top, top));
  // the native's scope: what it allocates (and, called from a continuation, its arguments) is held until its final
  // result; a native that returns a value at once needs no more than a truncation
  const held = t.held;
  const mark = held.length;
  if (holdArgs) for (const a of args) hold(t, a);
  let failed = false;
  let r: NativeResult;
  try {
    const fn = nativeOf(jvm, m);
    r = fn ? fn(library ? { jvm, thread: t, method: m, library } : { jvm, thread: t, method: m }, ...args) : jvm.throwNew('java/lang/UnsatisfiedLinkError', m.nativeKey);
  } catch (e) {
    if (e instanceof JavaThrowable) r = new ThrowResult(e.obj);
    else {
      failed = true; // a JS error stops the runtime; the marker stays so the fault's stack shows the native
      throw e;
    }
  } finally {
    if (!failed && t.frames[t.frames.length - 1]?.method === m) t.frames.pop();
  }
  // a value or a ThrowResult is final (an object is what only Invoke, Suspend and ThrowResult are)
  if (typeof r !== 'object' || r === null || r instanceof ThrowResult) {
    if (STRESS) {
      if (r instanceof ThrowResult) check(r.exception);
      else checkResult(m, r);
    }
    if (held.length > mark) held.length = mark;
    if (!(r instanceof ThrowResult)) {
      // the checked return path: a reference of the method's declared return class, or VerifyError from the call
      const wrong = wrongReturn(jvm, m, r);
      if (wrong !== null) return jvm.throwNew('java/lang/VerifyError', wrong);
    }
    return r;
  }
  // the scope stays open until the chain's final result: it is the scopes' entry at `at`, (mark, the caller's depth)
  const scopes = t.scopes;
  const at = scopes.length;
  scopes.push(mark, t.frames.length);
  return andThen(
    r,
    (v) => {
      if (STRESS) checkResult(m, v);
      closeScope(t, at);
      const wrong = wrongReturn(jvm, m, v);
      return wrong === null ? v : jvm.throwNew('java/lang/VerifyError', wrong);
    },
    (e) => {
      if (STRESS) check(e);
      closeScope(t, at);
      return new ThrowResult(e);
    },
  );
}

/**
 * Runs `work` (a chain of Invokes and continuations, as a native returns) in a scope of its own on `t`: what it holds
 * is let go once its chain has its final result, as a native's are. A thread's start chain that goes on for long (a
 * watcher that loops on sleeps) runs each unit of its work so, since holds outside any scope last until the thread
 * ends. The final value is handed on unheld: store it where the collector sees it before the next safe point.
 */
export function inScope(t: JThread, work: () => NativeResult): NativeResult {
  const scopes = t.scopes;
  const at = scopes.length;
  scopes.push(t.held.length, frameCount(t));
  let r: NativeResult;
  try {
    r = work();
  } catch (e) {
    closeScope(t, at);
    throw e;
  }
  if (typeof r !== 'object' || r === null || r instanceof ThrowResult) {
    closeScope(t, at);
    return r;
  }
  return andThen(
    r,
    (v) => {
      closeScope(t, at);
      return v;
    },
    (e) => {
      closeScope(t, at);
      return new ThrowResult(e);
    },
  );
}

/** Closes the native scope at `at` in `t.scopes` and any opened after it: what was held since it opened is let go. */
function closeScope(t: JThread, at: number): void {
  const scopes = t.scopes;
  if (scopes.length <= at) return;
  const mark = scopes[at]!;
  scopes.length = at;
  if (t.held.length > mark) t.held.length = mark;
}

/**
 * Closes the scopes of the natives called from deeper than `depth` frames: an exception unwound past them, so their
 * continuations will never run (and never close them).
 */
export function dropScopes(t: JThread, depth: number): void {
  const scopes = t.scopes;
  let n = scopes.length;
  if (n === 0 || scopes[n - 1]! <= depth) return;
  while (n > 0 && scopes[n - 1]! > depth) n -= 2;
  closeScope(t, n);
}

/**
 * A debug aid (the BD-J library check): sees each Java method an exception unwinds into, in order, with whether a
 * handler there takes it, and `method` null when it ends its thread uncaught. A rethrow of the same object unwinds
 * again, so the observer sees every method the object ever reached.
 */
export type UnwindObserver = (exc: JObject, method: JMethod | null, caught: boolean) => void;

let unwindObserver: UnwindObserver | null = null;

/** Starts observing unwinds (null stops). */
export function setUnwindObserver(o: UnwindObserver | null): void {
  unwindObserver = o;
}

/** Tells the unwind observer (setUnwindObserver), if any, that `exc` passes through `m` (null: no frame took it), caught there or not. */
export function observeUnwind(exc: JObject, m: JMethod | null, caught: boolean): void {
  unwindObserver?.(exc, m, caught);
}

/**
 * Ends thread `t` with `exc`, an exception no frame took: the unwind observer sees it, every native scope still open
 * closes, and the thread terminates with it as its uncaught exception.
 */
export function endUncaught(t: JThread, exc: JObject): void {
  unwindObserver?.(exc, null, false);
  dropScopes(t, -1);
  t.uncaught = exc;
  t.state = 'terminated';
}

/** Unwinds to the nearest handler for `exc` (JVM §2.10); a frame with `then` receives the exception instead. */
export function throwInto(jvm: Jvm, t: JThread, exc: JObject): void {
  for (;;) {
    const f = t.frames[t.frames.length - 1] as JFrame | undefined;
    if (!f) {
      endUncaught(t, exc);
      return;
    }
    const handler = findHandler(jvm, f, exc);
    unwindObserver?.(exc, f.method, handler >= 0);
    if (handler >= 0) {
      // the natives this frame called are done, whatever their continuations were doing
      dropScopes(t, t.frames.length - 1);
      const bottom = f.base + f.method.frameLocals!;
      t.values[bottom] = exc;
      f.sp = bottom + 1;
      f.pc = handler;
      return;
    }
    t.frames.pop();
    if (f.lock) jvm.threads.monitorExit(t, f.lock);
    if (f.then) {
      // what ran above this frame is over, natives included; the native this frame belongs to goes on
      dropScopes(t, t.frames.length);
      hold(t, exc);
      const r = f.then(undefined, exc);
      if (r instanceof ThrowResult) {
        exc = r.exception;
        if (STRESS) check(exc);
        continue;
      }
      complete(jvm, t, r);
      return;
    }
  }
}

function findHandler(jvm: Jvm, f: JFrame, exc: JObject): number {
  return handlerFor(jvm, f.method, f.pc, exc);
}

/**
 * The pc of the handler of `m` at `pc` that takes `exc` (§2.10), or -1: the entries in order, a catch class resolved
 * when first needed (an unresolvable one passed over; one its loader has not loaded yet decided by name against the
 * exception's own superclasses, except under `on`, where verification resolved them all before the method ran), and
 * the block's copy of the exception table told of each class resolved.
 */
export function handlerFor(jvm: Jvm, m: JMethod, pc: number, exc: JObject): number {
  const handlers = m.code!.handlers;
  for (let i = 0; i < handlers.length; i++) {
    const h = handlers[i]!;
    if (pc < h.startPc || pc >= h.endPc) continue;
    if (h.catchType === 0) return h.handlerPc;
    let type: JClass;
    try {
      type = resolveClass(jvm, m.cls, h.catchType);
      // the block's copy of the exception table, if the JVM keeps one, learns the class too
      if (jvm.tables !== undefined) tableHandlerResolved(m, i, type);
    } catch (e) {
      // a rule of resolution refused (a PendingThrow when the JVM verifies, `on`) passes the entry over, as a Java
      // error does; under `off` and `count` a PendingThrow goes on as it always did
      if (e instanceof JavaThrowable || (e instanceof PendingThrow && jvm.verify === 'on')) continue;
      if (!(e instanceof LoadPending)) throw e;
      // The frame's loader has not loaded the catch type yet. Under `on` no method runs before its verification has
      // resolved every catch type (one that cannot be loaded stops it at the call), so this is unreachable there and
      // passes the entry over. Under `off` and `count` it is decided by name, against the exception's own superclasses,
      // as it always was (under `count` a method whose verification could not load a class runs as under `off`).
      if (jvm.verify === 'on') continue;
      const name = utf8(m.cls, (cpEntry(m.cls, h.catchType) as { name: number }).name);
      for (let c: JClass | null = CLASSES[U32[exc >>> 2]!]!; c; c = c.superClass) if (c.name === name) return h.handlerPc;
      continue;
    }
    if (CLASSES[U32[exc >>> 2]!]!.isSubclassOf(type)) return h.handlerPc;
  }
  return -1;
}

function cpEntry(cls: JClass, index: number): CpEntry {
  return cls.file!.cp[index] ?? null;
}

function utf8(cls: JClass, index: number): string {
  const e = cpEntry(cls, index);
  if (e?.tag !== 'utf8') throw new PendingThrow('java/lang/ClassFormatError', `constant ${index} is not a Utf8`);
  return e.value;
}

/**
 * A rule broken by code of `cls` (Jvm.refuse): whether the caller must throw, which it must only when the JVM verifies
 * (`on`); under `off` nothing is counted.
 */
export function refused(jvm: Jvm, kind: Refusal['kind'], reason: Refusal['reason'], cls: JClass): boolean {
  return jvm.verify !== 'off' && jvm.refuse({ kind, reason, classHash: classHash(cls) });
}

/**
 * The native function bound to native method `m`, by its native-table key, bound once (JMethod.native); undefined for
 * none. The table's natives are the class library's: one bound to a method of a class from anywhere but the boot jars
 * is a refusal of kind `access`, and unbound (UnsatisfiedLinkError) when the JVM verifies, so a class that takes a
 * library class's name in a loader of its own gets none of its natives.
 */
export function nativeOf(jvm: Jvm, m: JMethod): NativeFn | undefined {
  if (m.native !== undefined) return m.native;
  const fn = jvm.natives.get(m.nativeKey);
  if (fn !== undefined && !m.cls.fromBootJars && refused(jvm, 'access', 'native-outside-library', m.cls)) return undefined;
  return (m.native = fn);
}

/** An array class's element class (the class itself for any other). */
function elementOf(c: JClass): JClass {
  let e = c;
  while (e.componentType !== null) e = e.componentType;
  return e;
}

/**
 * The rules of a class reference of `cls` resolved to `c`, when the JVM verifies anything: `c` is accessible to `cls`
 * (§5.4.4; IllegalAccessError); a class of the boot jars never resolves to a class made from any other class file
 * (NoClassDefFoundError), so nothing defined at run time stands in for a class the library names; and, for a class a
 * Java class loader defined with a protection domain, `ClassLoader.checkPackageAccess` (Loader.packageAccessCheck),
 * through LoadPending, the resolution being made again once it has run.
 */
function checkClassReference(jvm: Jvm, cls: JClass, c: JClass): void {
  const e = elementOf(c);
  if (!classAccessible(cls, c) && refused(jvm, 'access', 'class-not-accessible', cls)) {
    throw new PendingThrow('java/lang/IllegalAccessError', `tried to access class ${externalName(e.name)} from class ${externalName(cls.name)}`);
  }
  if (cls.fromBootJars && e.file !== null && !e.fromBootJars && refused(jvm, 'loading-constraint', 'library-names-run-time-class', cls)) {
    throw new PendingThrow('java/lang/NoClassDefFoundError', externalName(e.name));
  }
  // the resolving class's hash only if the check refuses: most resolutions are the class library's own, whose hash
  // would mean reading its class file again
  const check = jvm.loader.packageAccessCheck(cls.loader, cls.protectionDomain, () => classHash(cls), e);
  if (check !== null) throw new LoadPending(check);
}

/**
 * The rules of a member reference of `cls` resolved, when the JVM verifies anything: the member is accessible to
 * `cls` through class `owner` (§5.4.4), and a protected instance member of the class library is not reached from a
 * package of the same name and another loader, where the bytecode verifier took the two for one package
 * (access.ts protectedAcrossLoaders); IllegalAccessError.
 */
function checkMemberReference(jvm: Jvm, cls: JClass, owner: JClass, declaring: JClass, access: number, name: string, what: 'field' | 'method'): void {
  const accessible = memberAccessible(cls, owner, declaring, access);
  if (accessible ? protectedAcrossLoaders(cls, declaring, access) && refused(jvm, 'access', 'protected-across-loaders', cls) : refused(jvm, 'access', `${what}-not-accessible`, cls)) {
    throw new PendingThrow('java/lang/IllegalAccessError', `tried to access ${what} ${externalName(declaring.name)}.${name} from class ${externalName(cls.name)}`);
  }
}

/**
 * putfield's and putstatic's rule for a final field (§6.5): only its own class writes it, else IllegalAccessError (a
 * refusal, thrown when the JVM verifies). Called once the field is resolved, before the instruction is quickened.
 */
export function checkFinalPut(jvm: Jvm, cls: JClass, fld: JField): void {
  if ((fld.access & ACC_FINAL) !== 0 && jvm.verify !== 'off' && !finalPutAllowed(cls, fld.cls) && refused(jvm, 'access', 'final-field-put', cls)) {
    throw new PendingThrow('java/lang/IllegalAccessError', `tried to put final field ${externalName(fld.cls.name)}.${fld.name} from class ${externalName(cls.name)}`);
  }
}

/**
 * IncompatibleClassChangeError for a field or method used as the kind it is not (a static one by an instance
 * instruction or the other way round), with `message`; counted as a refusal of `cls`'s (`reason`) when the JVM
 * verifies anything. Thrown whatever the switch: the interpreters always threw it.
 */
export function classChange(jvm: Jvm, cls: JClass, reason: Refusal['reason'], message: string): PendingThrow {
  refused(jvm, 'class-change', reason, cls);
  return new PendingThrow('java/lang/IncompatibleClassChangeError', message);
}

/**
 * The loading constraints of a member reference of `cls` resolved to a member that a class of loader `declaring`
 * declares, with descriptor `desc` (§5.3.4, §5.4.3.2, §5.4.3.3, §5.4.3.4), when the JVM verifies anything and the two
 * loaders differ: each class name of the descriptor must be one class to both. A violation is a refusal of kind
 * `loading-constraint` (`reason`), LinkageError when the JVM verifies; nothing is recorded then.
 */
function checkConstraints(jvm: Jvm, cls: JClass, declaring: JObject | null, desc: string, reason: Refusal['reason']): void {
  if (cls.loader === declaring) return;
  const violation = jvm.loader.constraints.recordAll(descriptorNames(desc).map((n) => [n, cls.loader, declaring] as const));
  if (violation !== null && refused(jvm, 'loading-constraint', reason, cls)) throw new PendingThrow('java/lang/LinkageError', violation);
}

/** The class constant `index` of `cls` resolved (§5.4.3.1), cached in `cls.resolved`; throws PendingThrow or the loader's errors. */
export function resolveClass(jvm: Jvm, cls: JClass, index: number): JClass {
  const hit = cls.resolved[index];
  if (hit) return hit as JClass;
  const e = cpEntry(cls, index);
  if (e?.tag !== 'class') throw new PendingThrow('java/lang/ClassFormatError', `constant ${index} is not a Class`);
  const c = jvm.loader.resolveClass(cls, utf8(cls, e.name));
  if (jvm.verify !== 'off') checkClassReference(jvm, cls, c);
  cls.resolved[index] = c;
  return c;
}

/** The field constant `index` of `cls` resolved (§5.4.3.2), cached in `cls.resolved`; throws PendingThrow or the loader's errors. */
export function resolveField(jvm: Jvm, cls: JClass, index: number): JField {
  const hit = cls.resolved[index];
  if (hit) return hit as JField;
  const e = cpEntry(cls, index);
  if (e?.tag !== 'fieldref') throw new PendingThrow('java/lang/ClassFormatError', `constant ${index} is not a Fieldref`);
  const owner = resolveClass(jvm, cls, e.cls);
  const nat = cpEntry(cls, e.nat);
  if (nat?.tag !== 'nat') throw new PendingThrow('java/lang/ClassFormatError', `constant ${e.nat} is not a NameAndType`);
  const name = utf8(cls, nat.name);
  const f = owner.findField(name, utf8(cls, nat.desc));
  if (!f) throw new PendingThrow('java/lang/NoSuchFieldError', name);
  if (jvm.verify !== 'off') {
    checkMemberReference(jvm, cls, owner, f.cls, f.access, name, 'field');
    checkConstraints(jvm, cls, f.cls.loader, f.desc, 'field-reference');
  }
  cls.resolved[index] = f;
  return f;
}

/**
 * The method constant `index` of `cls` resolved (§5.4.3.3, §5.4.3.4), cached in `cls.resolved`; throws PendingThrow or
 * the loader's errors.
 */
export function resolveMethod(jvm: Jvm, cls: JClass, index: number): JMethod {
  const hit = cls.resolved[index];
  if (hit) return hit as JMethod;
  const e = cpEntry(cls, index);
  if (e?.tag !== 'methodref' && e?.tag !== 'imethodref') {
    throw new PendingThrow('java/lang/ClassFormatError', `constant ${index} is not a Methodref`);
  }
  const owner = resolveClass(jvm, cls, e.cls);
  const nat = cpEntry(cls, e.nat);
  if (nat?.tag !== 'nat') throw new PendingThrow('java/lang/ClassFormatError', `constant ${e.nat} is not a NameAndType`);
  const name = utf8(cls, nat.name);
  const desc = utf8(cls, nat.desc);
  // a Methodref names a class and an InterfaceMethodref an interface (§5.4.3.3, §5.4.3.4)
  if (e.tag === 'methodref' && owner.isInterface && refused(jvm, 'class-change', 'methodref-names-interface', cls)) {
    throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Found interface ${externalName(owner.name)}, but class was expected`);
  }
  if (e.tag === 'imethodref' && !owner.isInterface && refused(jvm, 'class-change', 'interface-methodref-names-class', cls)) {
    throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Found class ${externalName(owner.name)}, but interface was expected`);
  }
  // a signature-polymorphic method takes the call site's descriptor, whose types the method handle tests at run time:
  // it is no member of the descriptor's classes, so no constraint is made for it
  const polymorphic = e.tag === 'methodref' ? signaturePolymorphic(jvm, cls, owner, name, desc) : null;
  const m = polymorphic ?? (e.tag === 'imethodref' ? owner.findInterfaceMethod(name, desc) : owner.findMethod(name, desc));
  if (!m) throw new PendingThrow('java/lang/NoSuchMethodError', `${externalName(owner.name)}.${name}${desc}`);
  // an instance initialisation method is looked up in the named class only (§5.4.3.3): one of a superclass makes no
  // object of the named class
  if (name === '<init>' && m.cls !== owner && refused(jvm, 'class-change', 'init-not-declared', cls)) {
    throw new PendingThrow('java/lang/NoSuchMethodError', `${externalName(owner.name)}.${name}${desc}`);
  }
  if (jvm.verify !== 'off') {
    checkMemberReference(jvm, cls, owner, m.cls, m.access, name + desc, 'method');
    if (polymorphic === null) checkConstraints(jvm, cls, m.cls.loader, m.desc, 'method-reference');
  }
  cls.resolved[index] = m;
  return m;
}

/** ldc and ldc_w: int, float, String, Class, MethodType or MethodHandle. */
export function resolveLdc(jvm: Jvm, t: JThread, cls: JClass, index: number): JValue {
  const e = cpEntry(cls, index);
  switch (e?.tag) {
    case 'int':
    case 'float':
      return e.value;
    case 'string': {
      const hit = cls.resolved[index];
      if (hit) return hit as JObject;
      const s = jvm.heap.intern(utf8(cls, e.utf8));
      cls.resolved[index] = s;
      return s;
    }
    case 'class':
      return jvm.mirror(resolveClass(jvm, cls, index));
    case 'mtype':
    case 'mhandle': {
      const hit = cls.resolved[index];
      if (hit) return hit as JObject;
      throw new LoadPending(resolveConstant(jvm, t, cls, index));
    }
    default:
      throw new PendingThrow('java/lang/ClassFormatError', `bad ldc constant ${index}`);
  }
}

/** ldc2_w: the long or double constant `index` of `cls`. */
export function ldc2(cls: JClass, index: number): number | bigint {
  const e = cpEntry(cls, index);
  if (e?.tag === 'long' || e?.tag === 'double') return e.value;
  throw new PendingThrow('java/lang/ClassFormatError', `bad ldc2_w constant ${index}`);
}

/**
 * A method whose whole bytecode is one of a few shapes that cannot throw or call anything (javac's empty methods and
 * constructors chaining to one, constant returns, field getters and setters on `this`), which a call can do without a
 * frame. Shapes with a constant-pool reference count only once it is resolved, so recognising one has no effects.
 * Every shape has the one layout, so that reading it is one property access whatever the shape: `op` names it (see
 * the TINY_ constants), `offset` is a field's byte offset in the object and `value` a constant.
 */
export interface Tiny {
  readonly op: number;
  readonly offset: number;
  readonly value: JValue;
}

/** Tiny ops: an empty method; a constant; an array field's length; a field get, or set, plus the field's kind (`fieldKind`). */
const TINY_VOID_OP = 0;
const TINY_CONST = 1;
const TINY_LENGTH = 2;
const TINY_GET = 10;
const TINY_SET = 20;

const TINY_VOID: Tiny = { op: TINY_VOID_OP, offset: 0, value: null };
const RETURNS = new Set([0xac, 0xad, 0xae, 0xaf, 0xb0]);

/** m's Tiny shape, null when it has none; undefined (and nothing cached) while a reference it needs is unresolved. */
function tinyOf(jvm: Jvm, m: JMethod): Tiny | null | undefined {
  if (m.tiny !== undefined) return m.tiny;
  const code = m.code?.code;
  if (!code || m.isNative || m.isSynchronized || m.intrinsic !== undefined || m.loopHooks !== undefined || code.length > 6) return (m.tiny = null);
  // the getfield or putfield's resolved field (resolved entries of a Fieldref are JFields, which alone have a slot)
  const resolvedField = (at: number): JField | undefined | null => {
    const hit = m.cls.resolved[(code[at]! << 8) | code[at + 1]!] as JField | undefined;
    if (hit === undefined) return undefined;
    return typeof hit.slot === 'number' && !hit.isStatic ? hit : null;
  };
  let tiny: Tiny | null | undefined = null;
  if (code.length === 1 && code[0] === 0xb1) tiny = TINY_VOID;
  else if (code.length === 2 && code[0]! >= 0x02 && code[0]! <= 0x08 && code[1] === 0xac) tiny = { op: TINY_CONST, offset: 0, value: code[0]! - 0x03 };
  else if (code.length === 2 && code[0] === 0x01 && code[1] === 0xb0) tiny = { op: TINY_CONST, offset: 0, value: null };
  else if (!m.isStatic && code[0] === 0x2a && code[1] === 0xb4 && code.length === 5 && RETURNS.has(code[4]!)) {
    const fld = resolvedField(2);
    tiny = fld ? { op: TINY_GET + fieldKind(fld.desc), offset: 16 + 8 * fld.slot, value: null } : fld;
  } else if (!m.isStatic && code[0] === 0x2a && code[1] === 0xb4 && code.length === 6 && code[4] === 0xbe && code[5] === 0xac) {
    const fld = resolvedField(2);
    tiny = fld ? { op: TINY_LENGTH, offset: 16 + 8 * fld.slot, value: null } : fld;
  } else if (!m.isStatic && code[0] === 0x2a && code.length === 6 && code[2] === 0xb5 && code[5] === 0xb1 && [0x1b, 0x1f, 0x23, 0x27, 0x2b].includes(code[1]!)) {
    const fld = resolvedField(3);
    // a final field of another class is never written without its putfield's rule (checkFinalPut)
    tiny = fld && (fld.access & ACC_FINAL) !== 0 && !finalPutAllowed(m.cls, fld.cls) ? null : fld ? { op: TINY_SET + fieldKind(fld.desc), offset: 16 + 8 * fld.slot, value: null } : fld;
  } else if (!m.isStatic && m.name === '<init>' && code.length === 5 && code[0] === 0x2a && code[1] === 0xb7 && code[4] === 0xb1) {
    // a constructor that only chains to an empty no-argument one
    const hit = m.cls.resolved[(code[2]! << 8) | code[3]!] as JMethod | undefined;
    // the constructor chained to is read, never entered: it is known only once it has passed verification itself
    // (its first call, from the bytecode, verifies it)
    if (hit === undefined || !isVerified(jvm, hit)) tiny = undefined;
    else if (hit.name === '<init>' && hit.desc === '()V') {
      const inner = tinyOf(jvm, hit);
      tiny = inner === undefined ? undefined : inner?.op === TINY_VOID_OP ? TINY_VOID : null;
    }
  }
  if (tiny !== undefined) m.tiny = tiny;
  return tiny;
}

/** Pops the arguments for `m` from `f` and calls it: a new frame for Java code, the native function otherwise. */
function call(jvm: Jvm, t: JThread, f: JFrame, m: JMethod, nextPc: number): void {
  if (profile) profile.calls.set(m, (profile.calls.get(m) ?? 0) + 1);
  // before anything of the call, its frameless shape included, reads a byte of the method's code
  if (m.verdict !== true) verified(jvm, m);
  const tiny = m.tiny === null ? null : tinyOf(jvm, m);
  if (tiny && t.frames.length < MAX_FRAMES) {
    const base = f.sp - m.argSlots;
    const stack = t.values;
    // the cases are number literals, so that the switch is a jump table (see the TINY_ constants)
    switch (tiny.op) {
      case 0: // TINY_VOID_OP
        f.sp = base;
        break;
      case 1: // TINY_CONST
        stack[base] = tiny.value;
        f.sp = base + 1;
        break;
      case 2: { // TINY_LENGTH
        const arr = U32[((stack[base] as number) + tiny.offset) >>> 2]!;
        if (arr === 0) return callFrame(jvm, t, f, m, nextPc); // the bytecode throws the NullPointerException
        stack[base] = U32[(arr >>> 2) + 3]!;
        f.sp = base + 1;
        break;
      }
      case 10: // TINY_GET, int-like
        stack[base] = I32[((stack[base] as number) + tiny.offset) >>> 2]!;
        f.sp = base + 1;
        break;
      case 11: // float
        stack[base] = F32[((stack[base] as number) + tiny.offset) >>> 2]!;
        f.sp = base + 1;
        break;
      case 12: // double
        stack[base] = F64[((stack[base] as number) + tiny.offset) >>> 3]!;
        f.sp = base + 2;
        break;
      case 13: // long
        stack[base] = I64[((stack[base] as number) + tiny.offset) >>> 3]!;
        f.sp = base + 2;
        break;
      case 14: // reference
        stack[base] = U32[((stack[base] as number) + tiny.offset) >>> 2] || null;
        f.sp = base + 1;
        break;
      case 20: // TINY_SET, int-like
        I32[((stack[base] as number) + tiny.offset) >>> 2] = stack[base + 1] as number;
        f.sp = base;
        break;
      case 21: // float
        F32[((stack[base] as number) + tiny.offset) >>> 2] = stack[base + 1] as number;
        f.sp = base;
        break;
      case 22: // double
        F64[((stack[base] as number) + tiny.offset) >>> 3] = stack[base + 1] as number;
        f.sp = base;
        break;
      case 23: // long
        I64[((stack[base] as number) + tiny.offset) >>> 3] = stack[base + 1] as bigint;
        f.sp = base;
        break;
      case 24: { // reference
        const v = stack[base + 1];
        U32[((stack[base] as number) + tiny.offset) >>> 2] = v === null ? 0 : (v as number);
        f.sp = base;
        break;
      }
    }
    f.pc = nextPc;
    return;
  }
  callFrame(jvm, t, f, m, nextPc);
}

function callFrame(jvm: Jvm, t: JThread, f: JFrame, m: JMethod, nextPc: number): void {
  const stack = t.values;
  const intrinsic = m.intrinsic;
  // at the frame limit the call throws StackOverflowError, as the bytecode's frame would
  if (intrinsic !== undefined && t.frames.length < MAX_FRAMES) {
    const base = f.sp - m.argSlots;
    // what an intrinsic allocates goes straight onto the stack: the thread lets it go
    // (an exception an intrinsic throws reaches caught(), which sets quiet back)
    t.quiet++;
    const v = intrinsic(jvm, t, m, stack, base);
    t.quiet--;
    if (v !== DECLINE) {
      if (STRESS) checkResult(m, v);
      const wrong = wrongReturn(jvm, m, v);
      if (wrong !== null) throw new PendingThrow('java/lang/VerifyError', wrong);
      f.sp = base;
      if (v !== undefined) {
        stack[base] = v;
        f.sp = base + (m.returnType === 'J' || m.returnType === 'D' ? 2 : 1);
      }
      f.pc = nextPc;
      return;
    }
  }
  if (m.isNative) {
    let s = f.sp - m.argSlots;
    const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (stack[s] as JObject)) : null;
    if (lock && !enter(jvm, t, lock)) return; // blocked: the instruction runs again
    f.sp = s;
    const args: JValue[] = [];
    if (!m.isStatic) args.push(stack[s++]!);
    for (const a of m.argTypes) {
      args.push(stack[s]!);
      s += isWide(a) ? 2 : 1;
    }
    f.nextPc = nextPc;
    f.wideResult = m.returnType === 'D';
    complete(jvm, t, unlocking(jvm, t, lock, callNative(jvm, t, m, args)));
    return;
  }
  if (!m.code) throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(m.cls.name)}.${m.name}${m.desc}`);
  if (t.frames.length >= MAX_FRAMES) throw new PendingThrow('java/lang/StackOverflowError');
  let lock: JObject | null = null;
  if (m.isSynchronized) {
    lock = m.isStatic ? jvm.mirror(m.cls) : (stack[f.sp - m.argSlots] as JObject);
    if (!enter(jvm, t, lock)) return; // blocked: the instruction runs again
  }
  if (m.plain === undefined) m.plain = !m.isSynchronized && intrinsic === undefined && m.tiny === null;
  // the arguments on the caller's stack become the callee's first locals where they lie
  const base = f.sp - m.argSlots;
  const callee = newFrame(t, m, base);
  callee.lock = lock;
  f.sp = base;
  f.nextPc = nextPc;
  t.frames.push(callee);
}

/** Pops the returning frame and hands its value to the caller. */
function ret(jvm: Jvm, t: JThread, f: JFrame, v: JValue | undefined, wide: boolean): void {
  t.frames.pop();
  if (f.lock) leave(jvm, t, f.lock);
  if (f.then) {
    hold(t, v);
    complete(jvm, t, f.then(v, null));
    return;
  }
  const caller = t.frames[t.frames.length - 1] as JFrame | undefined;
  if (!caller) {
    t.state = 'terminated';
    return;
  }
  if (v !== undefined) {
    t.values[caller.sp] = v;
    caller.sp += wide ? 2 : 1;
  }
  caller.pc = caller.nextPc;
}

/** Class initialisation before new, getstatic, putstatic and invokestatic; false when the frame must retry later. */
function ensureInit(jvm: Jvm, t: JThread, f: JFrame, c: JClass): boolean {
  const r = jvm.loader.initialize(t, c);
  if (r === null || r === undefined) return true;
  f.nextPc = f.pc;
  f.wideResult = false;
  complete(jvm, t, r);
  return false;
}

const INT_MIN = -2147483648;
const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;

function toInt(v: number): number {
  if (v !== v) return 0;
  if (v >= 2147483647) return 2147483647;
  if (v <= INT_MIN) return INT_MIN;
  return Math.trunc(v) | 0;
}

function toLong(v: number): bigint {
  if (v !== v) return 0n;
  if (v >= 9223372036854775807) return LONG_MAX;
  if (v <= -9223372036854775808) return LONG_MIN;
  return BigInt(Math.trunc(v));
}

/** Rounds once, to float: Number(bigint) first would round to double and then again. */
function longToFloat(a: bigint): number {
  const n = Number(a);
  if (Math.abs(n) < 2 ** 53) return Math.fround(n);
  const neg = a < 0n;
  const x = neg ? -a : a;
  const shift = x.toString(2).length - 26;
  const big = BigInt(shift);
  const sticky = (x & ((1n << big) - 1n)) !== 0n ? 1n : 0n;
  const r = Math.fround(Number((x >> big) | sticky) * 2 ** shift);
  return neg ? -r : r;
}

function fcmp(a: number, b: number, nan: number): number {
  if (a > b) return 1;
  if (a < b) return -1;
  if (a === b) return 0;
  return nan;
}

/** The array at `arr` (an offset, null for null) once its index `i` is checked. */
function checkIndex(arr: number | null, i: number): number {
  if (arr === null) throw new PendingThrow('java/lang/NullPointerException');
  if (i >>> 0 >= U32[(arr >>> 2) + 3]!) throw new PendingThrow('java/lang/ArrayIndexOutOfBoundsException', String(i));
  return arr;
}

/**
 * multianewarray's arrays, the outermost first; each inner array is stored in its parent as soon as it is made. 0
 * when the heap has no room (what was made is garbage then).
 */
export function multiArray(cls: JClass, counts: readonly number[], d: number): number {
  const arr = allocate(cls.classId, counts[d]!, false);
  if (arr === 0 || d + 1 >= counts.length) return arr;
  const n = counts[d]!;
  for (let i = 0; i < n; i++) {
    const inner = multiArray(cls.componentType!, counts, d + 1);
    if (inner === 0) return 0;
    U32[((arr + 16) >>> 2) + i] = inner;
  }
  return arr;
}

/**
 * After an allocation of an instruction found no room: true to end the slice with the instruction to run again, so
 * that the scheduler collects first (the failed allocation makes a collection due); false, so that it throws
 * OutOfMemoryError, when it failed before and a collection has run since with no allocation of its own succeeding in
 * between. Any collection counts, not only the next: with several threads failing in turn, each one's retry follows
 * other threads' collections, and waiting for one right after its own failure would never throw.
 */
export function retryAfterCollection(t: JThread): boolean {
  const c = collectionCount();
  if (t.allocFailedAt >= 0 && c > t.allocFailedAt) {
    t.allocFailedAt = -1;
    return false;
  }
  // (an instruction that allocates clears allocFailedAt, so only a failure with no allocation since the last one counts)
  t.allocFailedAt = c;
  return true;
}

/** newarray's type codes (§6.5 newarray, 4 to 11) as primitive descriptors. */
export const NEWARRAY_TYPES = ['', '', '', '', 'Z', 'C', 'F', 'D', 'B', 'S', 'I', 'J'];

/** Per-method counts while profiling (a debug aid): bytecodes run in the method itself, and calls of it. */
export interface BytecodeProfile {
  readonly bytecodes: Map<JMethod, number>;
  readonly calls: Map<JMethod, number>;
}

let profile: BytecodeProfile | null = null;

/** Starts counting bytecodes and calls per method (null stops); the counts slow the interpreter down. */
export function setBytecodeProfile(p: BytecodeProfile | null): void {
  profile = p;
}

/** The profile setBytecodeProfile started, if any: native/driver.ts counts into it too. */
export function bytecodeProfile(): BytecodeProfile | null {
  return profile;
}

/**
 * Runs thread `t`'s top frames for at most `budget` bytecodes, carrying out the instructions of chapter 6 (§6.5).
 * Calls push frames and returns pop them without JS recursion, exceptions unwind to handlers (§2.10), and the thread
 * stops early when it blocks on a monitor, suspends or is preempted. A JS error escaping here is a fault in the JVM
 * and stops the runtime.
 */
export function execute(jvm: Jvm, t: JThread, budget: number): ExitReason {
  if (t.state === 'terminated') return 'finished';
  if (t.state !== 'runnable') return 'blocked';
  const previous = jvm.currentThread;
  jvm.currentThread = t;
  const holder = setHolder(t);
  try {
    return run(jvm, t, budget);
  } finally {
    jvm.currentThread = previous;
    setHolder(holder);
  }
}

/**
 * What follows an exception escaping the instruction at `f.pc`, whose operand stack held `sp` slots: a pending load
 * (LoadPending) runs first and the instruction runs again; a Java exception unwinds to its handler; anything else is
 * a fault in the JVM and propagates.
 */
function caught(jvm: Jvm, t: JThread, f: JFrame, e: unknown, sp: number): void {
  // an intrinsic or loop hook that threw left the thread quiet
  t.quiet = 0;
  if (e instanceof LoadPending) {
    // A Java class loader must load a class, or Java code link a call site or constant, first; the instruction
    // runs again afterwards.
    f.sp = sp;
    f.nextPc = f.pc;
    f.wideResult = false;
    complete(jvm, t, andThen(e.work, () => undefined));
    return;
  }
  let exc: JObject;
  if (e instanceof PendingThrow) {
    // the exception goes straight to its handler's slot or to a continuation, which holds it then
    t.quiet++;
    try {
      exc = jvm.throwNew(e.cls, e.message).exception;
    } finally {
      t.quiet--;
    }
  }
  else if (e instanceof JavaThrowable) exc = e.obj;
  else throw e;
  throwInto(jvm, t, exc);
}

/**
 * Quick forms: what an instruction becomes once its reference is resolved, written over it in `JMethod.quick`
 * (numbered above every real opcode). The interpreter's cases name them by number: JavaScriptCore makes a jump table
 * of a switch only when every case is a number literal, and without one each instruction tests the cases in turn. The word after the opcode is an index into `JMethod.refs` (the field or method
 * resolved), or for the instance field forms the field's slot.
 *
 * Each field instruction has one form per kind of field, its base plus the kind's offset (`fieldKind`): int-like
 * (`Z B C S I`) +0, float +1, double +2, long +3, reference +4. getfield is 0x110–0x114, putfield 0x118–0x11c,
 * getstatic 0x120–0x124 and putstatic 0x128–0x12c, so the instruction loop knows a field's type without looking at the
 * field. Long and double take two stack slots. `Q_GETFIELD` and the others below name each instruction's int-like
 * form, the base the kind's offset is added to.
 */
export const Q_GETFIELD = 0x110;
/** putfield's int-like quick form, the base of its kinds; the word after it is the field's byte offset. */
export const Q_PUTFIELD = 0x118;
/** A static field of an initialised class: the word after it is the address of the field's slot in the statics object. */
export const Q_GETSTATIC = 0x120;
/** putstatic's int-like quick form, as Q_GETSTATIC. */
export const Q_PUTSTATIC = 0x128;
/** refs holds the method resolved; the target is picked from the receiver's vtable. */
const Q_INVOKEVIRTUAL = 0x106;
/** refs holds the method called (after invokespecial's superclass rule). */
const Q_INVOKESPECIAL = 0x107;
/** refs holds the method called, of an initialised class. */
const Q_INVOKESTATIC = 0x108;

/** The offset of a field's kind from its instruction's first quick form: int-like 0, float 1, double 2, long 3, reference 4. */
export function fieldKind(desc: string): number {
  switch (desc.charCodeAt(0)) {
    case 0x46: return 1; // F
    case 0x44: return 2; // D
    case 0x4a: return 3; // J
    case 0x4c: case 0x5b: return 4; // L [
    default: return 0;
  }
}

/**
 * A method's word code: one 32-bit word per byte of its bytecode (with any loop-hooked gotos rewritten), at the same
 * pcs, before any instruction is rewritten to a quick form; a constant-pool operand is still its index's two bytes.
 * The interpreter's quick code starts as this, and so does the copy of a method's code in the block (native/tables.ts).
 */
export function wordCode(m: JMethod): Int32Array {
  return Int32Array.from(m.code!.code);
}

/**
 * Makes `m`'s quick code: its word code, with no instruction quickened yet. Every frame passes here before its first
 * instruction, and every way into a frame verified its method first (verified): a method that has not passed is a
 * fault in the JVM, and stops it.
 */
function quicken(jvm: Jvm, m: JMethod): Int32Array {
  if (!isVerified(jvm, m)) throw new Error(`${m.nativeKey} reached the interpreter without passing verification`);
  m.refs = [];
  return (m.quick = wordCode(m));
}

/**
 * Rewrites a getstatic or putstatic at `pc` to quick form `op`, whose word is the byte offset of the field in the
 * heap: the class's statics object never moves and lives as long as the class (its statics are laid out before it
 * is made, and JClass.addStatic refuses one after).
 */
function quickenStatic(code: Int32Array, pc: number, op: number, fld: JField): void {
  code[pc + 1] = fld.cls.statics + 16 + 8 * fld.slot;
  code[pc] = op;
}

/** Rewrites the instruction at `pc` of `code` to quick form `op`, referring to `ref` through `refs`. */
function quickenRef(code: Int32Array, refs: unknown[], pc: number, op: number, ref: unknown): void {
  code[pc + 1] = refs.length;
  refs.push(ref);
  code[pc] = op;
}

function run(jvm: Jvm, t: JThread, budget: number): ExitReason {
  const prof = profile;
  const frames = t.frames;
  let profMethod: JMethod | null = null;
  let profBudget = budget;
  outer: for (;;) {
    if (prof && profMethod) {
      prof.bytecodes.set(profMethod, (prof.bytecodes.get(profMethod) ?? 0) + (profBudget - budget));
      profMethod = null;
    }
    if (t.state === 'terminated') return 'finished';
    if (t.state !== 'runnable') return 'blocked';
    if (jvm.threads.preempted) return 'budget';
    const top = frames[frames.length - 1] as JFrame | undefined;
    if (!top) {
      t.state = 'terminated';
      return 'finished';
    }
    // The frame running and what the loop keeps of it. A plain call or return changes them in place (below); every
    // other change of frame comes back through here.
    let f = top;
    if (prof) {
      profMethod = f.method;
      profBudget = budget;
    }
    let cls = f.method.cls;
    let code = f.method.quick ?? quicken(jvm, f.method);
    let refs = f.method.refs!;
    const stack = t.values;
    let lb = f.base;
    let pc = f.pc;
    let sp = f.sp;
    try {
      for (;;) {
        if (--budget < 0) {
          f.pc = pc;
          f.sp = sp;
          if (prof) prof.bytecodes.set(f.method, (prof.bytecodes.get(f.method) ?? 0) + (profBudget - budget - 1));
          return 'budget';
        }
        const op = code[pc]!;
        // An instruction that calls, loads or initialises a class, makes an exception on the spot or waits on a monitor
        // stores the frame's pc first (`f.pc = pc`), since those can see it; the others throw only PendingThrow, whose
        // catch below stores it.
        switch (op) {
          case 0x00: // nop
            pc++;
            break;
          case 0x01: // aconst_null
            stack[sp++] = null;
            pc++;
            break;
          case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07: case 0x08: // iconst_<i>
            stack[sp++] = op - 0x03;
            pc++;
            break;
          case 0x09: case 0x0a: // lconst_<l>
            stack[sp] = BigInt(op - 0x09);
            sp += 2;
            pc++;
            break;
          case 0x0b: case 0x0c: case 0x0d: // fconst_<f>
            stack[sp++] = op - 0x0b;
            pc++;
            break;
          case 0x0e: case 0x0f: // dconst_<d>
            stack[sp] = op - 0x0e;
            sp += 2;
            pc++;
            break;
          case 0x10: // bipush
            stack[sp++] = (code[pc + 1]! << 24) >> 24;
            pc += 2;
            break;
          case 0x11: // sipush
            stack[sp++] = (((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16;
            pc += 3;
            break;
          case 0x12: { // ldc
            f.pc = pc;
            const v = resolveLdc(jvm, t, cls, code[pc + 1]!);
            stack[sp++] = v;
            pc += 2;
            break;
          }
          case 0x13: { // ldc_w
            f.pc = pc;
            const v = resolveLdc(jvm, t, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            stack[sp++] = v;
            pc += 3;
            break;
          }
          case 0x14: // ldc2_w
            stack[sp] = ldc2(cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            sp += 2;
            pc += 3;
            break;
          case 0x15: case 0x17: case 0x19: // iload, fload, aload
            stack[sp++] = stack[lb + code[pc + 1]!]!;
            pc += 2;
            break;
          case 0x16: case 0x18: // lload, dload
            stack[sp] = stack[lb + code[pc + 1]!]!;
            sp += 2;
            pc += 2;
            break;
          case 0x1a: case 0x1b: case 0x1c: case 0x1d: // iload_<n>
            stack[sp++] = stack[lb + op - 0x1a]!;
            pc++;
            break;
          case 0x1e: case 0x1f: case 0x20: case 0x21: // lload_<n>
            stack[sp] = stack[lb + op - 0x1e]!;
            sp += 2;
            pc++;
            break;
          case 0x22: case 0x23: case 0x24: case 0x25: // fload_<n>
            stack[sp++] = stack[lb + op - 0x22]!;
            pc++;
            break;
          case 0x26: case 0x27: case 0x28: case 0x29: // dload_<n>
            stack[sp] = stack[lb + op - 0x26]!;
            sp += 2;
            pc++;
            break;
          case 0x2a: case 0x2b: case 0x2c: case 0x2d: // aload_<n>
            stack[sp++] = stack[lb + op - 0x2a]!;
            pc++;
            break;
          case 0x2e: { // iaload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = I32[((arr + 16) >>> 2) + i]!;
            pc++;
            break;
          }
          case 0x30: { // faload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = F32[((arr + 16) >>> 2) + i]!;
            pc++;
            break;
          }
          case 0x32: { // aaload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = U32[((arr + 16) >>> 2) + i] || null;
            pc++;
            break;
          }
          case 0x33: { // baload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = I8[arr + 16 + i]!;
            pc++;
            break;
          }
          case 0x34: { // caload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = U16[((arr + 16) >>> 1) + i]!;
            pc++;
            break;
          }
          case 0x35: { // saload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = I16[((arr + 16) >>> 1) + i]!;
            pc++;
            break;
          }
          case 0x2f: { // laload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = I64[((arr + 16) >>> 3) + i]!;
            sp++;
            pc++;
            break;
          }
          case 0x31: { // daload
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[sp - 1] as number | null, i);
            stack[sp - 1] = F64[((arr + 16) >>> 3) + i]!;
            sp++;
            pc++;
            break;
          }
          case 0x36: case 0x38: case 0x3a: // istore, fstore, astore
            stack[lb + code[pc + 1]!] = stack[--sp]!;
            pc += 2;
            break;
          case 0x37: case 0x39: // lstore, dstore
            sp -= 2;
            stack[lb + code[pc + 1]!] = stack[sp]!;
            pc += 2;
            break;
          case 0x3b: case 0x3c: case 0x3d: case 0x3e: // istore_<n>
            stack[lb + op - 0x3b] = stack[--sp]!;
            pc++;
            break;
          case 0x3f: case 0x40: case 0x41: case 0x42: // lstore_<n>
            sp -= 2;
            stack[lb + op - 0x3f] = stack[sp]!;
            pc++;
            break;
          case 0x43: case 0x44: case 0x45: case 0x46: // fstore_<n>
            stack[lb + op - 0x43] = stack[--sp]!;
            pc++;
            break;
          case 0x47: case 0x48: case 0x49: case 0x4a: // dstore_<n>
            sp -= 2;
            stack[lb + op - 0x47] = stack[sp]!;
            pc++;
            break;
          case 0x4b: case 0x4c: case 0x4d: case 0x4e: // astore_<n>
            stack[lb + op - 0x4b] = stack[--sp]!;
            pc++;
            break;
          case 0x4f: { // iastore
            const v = stack[--sp] as number;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            I32[((arr + 16) >>> 2) + i] = v;
            pc++;
            break;
          }
          case 0x51: { // fastore
            const v = stack[--sp] as number;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            F32[((arr + 16) >>> 2) + i] = v;
            pc++;
            break;
          }
          case 0x55: { // castore
            const v = stack[--sp] as number;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            U16[((arr + 16) >>> 1) + i] = v;
            pc++;
            break;
          }
          case 0x56: { // sastore
            const v = stack[--sp] as number;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            I16[((arr + 16) >>> 1) + i] = v;
            pc++;
            break;
          }
          case 0x54: { // bastore
            const v = stack[--sp] as number;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            // boolean[] keeps the low bit only (a class id compared, not a name)
            I8[arr + 16 + i] = U32[arr >>> 2] === jvm.loader.booleanArrayId ? v & 1 : v;
            pc++;
            break;
          }
          case 0x50: { // lastore
            sp -= 2;
            const v = stack[sp] as bigint;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            I64[((arr + 16) >>> 3) + i] = v;
            pc++;
            break;
          }
          case 0x52: { // dastore
            sp -= 2;
            const v = stack[sp] as number;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            F64[((arr + 16) >>> 3) + i] = v;
            pc++;
            break;
          }
          case 0x53: { // aastore
            const v = stack[--sp] as number | null;
            const i = stack[--sp] as number;
            const arr = checkIndex(stack[--sp] as number | null, i);
            if (v !== null) {
              const vc = CLASSES[U32[v >>> 2]!]!;
              if (!vc.isSubclassOf(CLASSES[U32[arr >>> 2]!]!.componentType!)) {
                throw new PendingThrow('java/lang/ArrayStoreException', externalName(vc.name));
              }
            }
            U32[((arr + 16) >>> 2) + i] = v === null ? 0 : v;
            pc++;
            break;
          }
          case 0x57: // pop
            sp--;
            pc++;
            break;
          case 0x58: // pop2
            sp -= 2;
            pc++;
            break;
          case 0x59: // dup
            stack[sp] = stack[sp - 1]!;
            sp++;
            pc++;
            break;
          case 0x5a: { // dup_x1
            const v1 = stack[sp - 1]!;
            stack[sp - 1] = stack[sp - 2]!;
            stack[sp - 2] = v1;
            stack[sp++] = v1;
            pc++;
            break;
          }
          case 0x5b: { // dup_x2
            const v1 = stack[sp - 1]!;
            stack[sp - 1] = stack[sp - 2]!;
            stack[sp - 2] = stack[sp - 3]!;
            stack[sp - 3] = v1;
            stack[sp++] = v1;
            pc++;
            break;
          }
          case 0x5c: // dup2
            stack[sp] = stack[sp - 2]!;
            stack[sp + 1] = stack[sp - 1]!;
            sp += 2;
            pc++;
            break;
          case 0x5d: { // dup2_x1
            const v1 = stack[sp - 1]!;
            const v2 = stack[sp - 2]!;
            const v3 = stack[sp - 3]!;
            stack[sp - 3] = v2;
            stack[sp - 2] = v1;
            stack[sp - 1] = v3;
            stack[sp] = v2;
            stack[sp + 1] = v1;
            sp += 2;
            pc++;
            break;
          }
          case 0x5e: { // dup2_x2
            const v1 = stack[sp - 1]!;
            const v2 = stack[sp - 2]!;
            const v3 = stack[sp - 3]!;
            const v4 = stack[sp - 4]!;
            stack[sp - 4] = v2;
            stack[sp - 3] = v1;
            stack[sp - 2] = v4;
            stack[sp - 1] = v3;
            stack[sp] = v2;
            stack[sp + 1] = v1;
            sp += 2;
            pc++;
            break;
          }
          case 0x5f: { // swap
            const v1 = stack[sp - 1]!;
            stack[sp - 1] = stack[sp - 2]!;
            stack[sp - 2] = v1;
            pc++;
            break;
          }
          case 0x60: // iadd
            sp--;
            stack[sp - 1] = ((stack[sp - 1] as number) + (stack[sp] as number)) | 0;
            pc++;
            break;
          case 0x61: // ladd
            sp -= 2;
            stack[sp - 2] = BigInt.asIntN(64, (stack[sp - 2] as bigint) + (stack[sp] as bigint));
            pc++;
            break;
          case 0x62: // fadd
            sp--;
            stack[sp - 1] = Math.fround((stack[sp - 1] as number) + (stack[sp] as number));
            pc++;
            break;
          case 0x63: // dadd
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as number) + (stack[sp] as number);
            pc++;
            break;
          case 0x64: // isub
            sp--;
            stack[sp - 1] = ((stack[sp - 1] as number) - (stack[sp] as number)) | 0;
            pc++;
            break;
          case 0x65: // lsub
            sp -= 2;
            stack[sp - 2] = BigInt.asIntN(64, (stack[sp - 2] as bigint) - (stack[sp] as bigint));
            pc++;
            break;
          case 0x66: // fsub
            sp--;
            stack[sp - 1] = Math.fround((stack[sp - 1] as number) - (stack[sp] as number));
            pc++;
            break;
          case 0x67: // dsub
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as number) - (stack[sp] as number);
            pc++;
            break;
          case 0x68: // imul
            sp--;
            stack[sp - 1] = Math.imul(stack[sp - 1] as number, stack[sp] as number);
            pc++;
            break;
          case 0x69: // lmul
            sp -= 2;
            stack[sp - 2] = BigInt.asIntN(64, (stack[sp - 2] as bigint) * (stack[sp] as bigint));
            pc++;
            break;
          case 0x6a: // fmul
            sp--;
            stack[sp - 1] = Math.fround((stack[sp - 1] as number) * (stack[sp] as number));
            pc++;
            break;
          case 0x6b: // dmul
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as number) * (stack[sp] as number);
            pc++;
            break;
          case 0x6c: { // idiv
            const b = stack[--sp] as number;
            if (b === 0) throw new PendingThrow('java/lang/ArithmeticException', '/ by zero');
            stack[sp - 1] = ((stack[sp - 1] as number) / b) | 0;
            pc++;
            break;
          }
          case 0x6d: { // ldiv
            sp -= 2;
            const b = stack[sp] as bigint;
            if (b === 0n) throw new PendingThrow('java/lang/ArithmeticException', '/ by zero');
            stack[sp - 2] = BigInt.asIntN(64, (stack[sp - 2] as bigint) / b);
            pc++;
            break;
          }
          case 0x6e: // fdiv
            sp--;
            stack[sp - 1] = Math.fround((stack[sp - 1] as number) / (stack[sp] as number));
            pc++;
            break;
          case 0x6f: // ddiv
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as number) / (stack[sp] as number);
            pc++;
            break;
          case 0x70: { // irem
            const b = stack[--sp] as number;
            if (b === 0) throw new PendingThrow('java/lang/ArithmeticException', '/ by zero');
            stack[sp - 1] = ((stack[sp - 1] as number) % b) | 0;
            pc++;
            break;
          }
          case 0x71: { // lrem
            sp -= 2;
            const b = stack[sp] as bigint;
            if (b === 0n) throw new PendingThrow('java/lang/ArithmeticException', '/ by zero');
            stack[sp - 2] = (stack[sp - 2] as bigint) % b;
            pc++;
            break;
          }
          case 0x72: // frem
            sp--;
            stack[sp - 1] = Math.fround((stack[sp - 1] as number) % (stack[sp] as number));
            pc++;
            break;
          case 0x73: // drem
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as number) % (stack[sp] as number);
            pc++;
            break;
          case 0x74: // ineg
            stack[sp - 1] = -(stack[sp - 1] as number) | 0;
            pc++;
            break;
          case 0x75: // lneg
            stack[sp - 2] = BigInt.asIntN(64, -(stack[sp - 2] as bigint));
            pc++;
            break;
          case 0x76: // fneg
            stack[sp - 1] = -(stack[sp - 1] as number);
            pc++;
            break;
          case 0x77: // dneg
            stack[sp - 2] = -(stack[sp - 2] as number);
            pc++;
            break;
          case 0x78: // ishl
            sp--;
            stack[sp - 1] = (stack[sp - 1] as number) << (stack[sp] as number);
            pc++;
            break;
          case 0x79: // lshl
            sp--;
            stack[sp - 2] = BigInt.asIntN(64, (stack[sp - 2] as bigint) << BigInt((stack[sp] as number) & 63));
            pc++;
            break;
          case 0x7a: // ishr
            sp--;
            stack[sp - 1] = (stack[sp - 1] as number) >> (stack[sp] as number);
            pc++;
            break;
          case 0x7b: // lshr
            sp--;
            stack[sp - 2] = (stack[sp - 2] as bigint) >> BigInt((stack[sp] as number) & 63);
            pc++;
            break;
          case 0x7c: // iushr
            sp--;
            stack[sp - 1] = ((stack[sp - 1] as number) >>> (stack[sp] as number)) | 0;
            pc++;
            break;
          case 0x7d: // lushr
            sp--;
            stack[sp - 2] = BigInt.asIntN(64, BigInt.asUintN(64, stack[sp - 2] as bigint) >> BigInt((stack[sp] as number) & 63));
            pc++;
            break;
          case 0x7e: // iand
            sp--;
            stack[sp - 1] = (stack[sp - 1] as number) & (stack[sp] as number);
            pc++;
            break;
          case 0x7f: // land
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as bigint) & (stack[sp] as bigint);
            pc++;
            break;
          case 0x80: // ior
            sp--;
            stack[sp - 1] = (stack[sp - 1] as number) | (stack[sp] as number);
            pc++;
            break;
          case 0x81: // lor
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as bigint) | (stack[sp] as bigint);
            pc++;
            break;
          case 0x82: // ixor
            sp--;
            stack[sp - 1] = (stack[sp - 1] as number) ^ (stack[sp] as number);
            pc++;
            break;
          case 0x83: // lxor
            sp -= 2;
            stack[sp - 2] = (stack[sp - 2] as bigint) ^ (stack[sp] as bigint);
            pc++;
            break;
          case 0x84: { // iinc
            const n = code[pc + 1]!;
            stack[lb + n] = ((stack[lb + n] as number) + ((code[pc + 2]! << 24) >> 24)) | 0;
            pc += 3;
            break;
          }
          case 0x85: // i2l
            stack[sp - 1] = BigInt(stack[sp - 1] as number);
            sp++;
            pc++;
            break;
          case 0x86: // i2f
            stack[sp - 1] = Math.fround(stack[sp - 1] as number);
            pc++;
            break;
          case 0x87: // i2d
            sp++;
            pc++;
            break;
          case 0x88: // l2i
            sp--;
            stack[sp - 1] = Number(BigInt.asIntN(32, stack[sp - 1] as bigint));
            pc++;
            break;
          case 0x89: // l2f
            sp--;
            stack[sp - 1] = longToFloat(stack[sp - 1] as bigint);
            pc++;
            break;
          case 0x8a: // l2d
            stack[sp - 2] = Number(stack[sp - 2] as bigint);
            pc++;
            break;
          case 0x8b: // f2i
            stack[sp - 1] = toInt(stack[sp - 1] as number);
            pc++;
            break;
          case 0x8c: // f2l
            stack[sp - 1] = toLong(stack[sp - 1] as number);
            sp++;
            pc++;
            break;
          case 0x8d: // f2d
            sp++;
            pc++;
            break;
          case 0x8e: // d2i
            sp--;
            stack[sp - 1] = toInt(stack[sp - 1] as number);
            pc++;
            break;
          case 0x8f: // d2l
            stack[sp - 2] = toLong(stack[sp - 2] as number);
            pc++;
            break;
          case 0x90: // d2f
            sp--;
            stack[sp - 1] = Math.fround(stack[sp - 1] as number);
            pc++;
            break;
          case 0x91: // i2b
            stack[sp - 1] = ((stack[sp - 1] as number) << 24) >> 24;
            pc++;
            break;
          case 0x92: // i2c
            stack[sp - 1] = (stack[sp - 1] as number) & 0xffff;
            pc++;
            break;
          case 0x93: // i2s
            stack[sp - 1] = ((stack[sp - 1] as number) << 16) >> 16;
            pc++;
            break;
          case 0x94: { // lcmp
            sp -= 4;
            const a = stack[sp] as bigint;
            const b = stack[sp + 2] as bigint;
            stack[sp++] = a > b ? 1 : a < b ? -1 : 0;
            pc++;
            break;
          }
          case 0x95: case 0x96: // fcmpl, fcmpg
            sp--;
            stack[sp - 1] = fcmp(stack[sp - 1] as number, stack[sp] as number, op === 0x95 ? -1 : 1);
            pc++;
            break;
          case 0x97: case 0x98: // dcmpl, dcmpg
            sp -= 4;
            stack[sp] = fcmp(stack[sp] as number, stack[sp + 2] as number, op === 0x97 ? -1 : 1);
            sp++;
            pc++;
            break;
          case 0x99: case 0x9a: case 0x9b: case 0x9c: case 0x9d: case 0x9e: { // if<cond>
            const v = stack[--sp] as number;
            const taken =
              op === 0x99 ? v === 0 : op === 0x9a ? v !== 0 : op === 0x9b ? v < 0 : op === 0x9c ? v >= 0 : op === 0x9d ? v > 0 : v <= 0;
            const to = pc + (taken ? (((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16 : 3);
            pc = to;
            break;
          }
          case 0x9f: case 0xa0: case 0xa1: case 0xa2: case 0xa3: case 0xa4: { // if_icmp<cond>
            sp -= 2;
            const a = stack[sp] as number;
            const b = stack[sp + 1] as number;
            const taken =
              op === 0x9f ? a === b : op === 0xa0 ? a !== b : op === 0xa1 ? a < b : op === 0xa2 ? a >= b : op === 0xa3 ? a > b : a <= b;
            const to = pc + (taken ? (((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16 : 3);
            pc = to;
            break;
          }
          case 0xa5: case 0xa6: { // if_acmpeq, if_acmpne
            sp -= 2;
            const same = stack[sp] === stack[sp + 1];
            const to = pc + (same === (op === 0xa5) ? (((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16 : 3);
            pc = to;
            break;
          }
          case 0xa7: { // goto
            const to = pc + ((((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16);
            pc = to;
            break;
          }
          case 0xa8: // jsr
            stack[sp++] = pc + 3;
            pc += (((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16;
            break;
          case 0xa9: // ret
            pc = retTarget(f.method, stack[lb + code[pc + 1]!]);
            break;
          case 0xaa: { // tableswitch
            const p = (pc + 4) & ~3;
            const i = stack[--sp] as number;
            const low = s32(code, p + 4);
            const high = s32(code, p + 8);
            pc += i < low || i > high ? s32(code, p) : s32(code, p + 12 + (i - low) * 4);
            break;
          }
          case 0xab: { // lookupswitch
            const p = (pc + 4) & ~3;
            const key = stack[--sp] as number;
            let lo = 0;
            let hi = s32(code, p + 4) - 1;
            let offset = s32(code, p);
            while (lo <= hi) {
              const mid = (lo + hi) >> 1;
              const k = s32(code, p + 8 + mid * 8);
              if (k < key) lo = mid + 1;
              else if (k > key) hi = mid - 1;
              else {
                offset = s32(code, p + 12 + mid * 8);
                break;
              }
            }
            pc += offset;
            break;
          }
          case 0xac: case 0xae: case 0xb0: // ireturn, freturn, areturn
            if (f.lock === null && f.then === undefined && prof === null && frames.length > 1) {
              // a plain return to the Java frame that called: the same as ret() and the loop's start, in place
              const v = stack[sp - 1]!;
              frames.pop();
              f = frames[frames.length - 1] as JFrame;
              sp = f.sp;
              stack[sp++] = v;
              pc = f.nextPc;
              const m = f.method;
              cls = m.cls;
              code = m.quick!;
              refs = m.refs!;
              lb = f.base;
              break;
            }
            ret(jvm, t, f, stack[sp - 1]!, false);
            continue outer;
          case 0xad: case 0xaf: // lreturn, dreturn
            if (f.lock === null && f.then === undefined && prof === null && frames.length > 1) {
              // a plain return to the Java frame that called: the same as ret() and the loop's start, in place
              const v = stack[sp - 2]!;
              frames.pop();
              f = frames[frames.length - 1] as JFrame;
              sp = f.sp;
              stack[sp] = v;
              sp += 2;
              pc = f.nextPc;
              const m = f.method;
              cls = m.cls;
              code = m.quick!;
              refs = m.refs!;
              lb = f.base;
              break;
            }
            ret(jvm, t, f, stack[sp - 2]!, true);
            continue outer;
          case 0xb1: // return
            if (f.lock === null && f.then === undefined && prof === null && frames.length > 1) {
              // a plain return to the Java frame that called: the same as ret() and the loop's start, in place
              frames.pop();
              f = frames[frames.length - 1] as JFrame;
              sp = f.sp;
              pc = f.nextPc;
              const m = f.method;
              cls = m.cls;
              code = m.quick!;
              refs = m.refs!;
              lb = f.base;
              break;
            }
            ret(jvm, t, f, undefined, false);
            continue outer;
          case 0xb2: { // getstatic
            f.pc = pc;
            const fld = resolveField(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (!fld.isStatic) throw classChange(jvm, cls, 'getstatic-instance-field', `Expected static field ${externalName(fld.cls.name)}.${fld.name}`);
            if (fld.cls.state !== 'initialized') {
              f.sp = sp;
              if (!ensureInit(jvm, t, f, fld.cls)) continue outer;
            }
            if (fld.cls.state === 'initialized') quickenStatic(code, pc, Q_GETSTATIC + fieldKind(fld.desc), fld);
            stack[sp] = getStatic(fld.cls, fld);
            sp += fld.wide ? 2 : 1;
            pc += 3;
            break;
          }
          case 0xb3: { // putstatic
            f.pc = pc;
            const fld = resolveField(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (!fld.isStatic) throw classChange(jvm, cls, 'putstatic-instance-field', `Expected static field ${externalName(fld.cls.name)}.${fld.name}`);
            checkFinalPut(jvm, cls, fld);
            if (fld.cls.state !== 'initialized') {
              f.sp = sp;
              if (!ensureInit(jvm, t, f, fld.cls)) continue outer;
            }
            if (fld.cls.state === 'initialized') quickenStatic(code, pc, Q_PUTSTATIC + fieldKind(fld.desc), fld);
            sp -= fld.wide ? 2 : 1;
            putStatic(fld.cls, fld, stack[sp]!);
            pc += 3;
            break;
          }
          case 0xb4: { // getfield
            f.pc = pc;
            const fld = resolveField(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (fld.isStatic) throw classChange(jvm, cls, 'getfield-static-field', `Expected non-static field ${externalName(fld.cls.name)}.${fld.name}`);
            code[pc + 1] = 16 + 8 * fld.slot;
            code[pc] = Q_GETFIELD + fieldKind(fld.desc);
            const o = stack[sp - 1] as JObject | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = getValue(o, fld);
            if (fld.wide) sp++;
            pc += 3;
            break;
          }
          case 0xb5: { // putfield
            f.pc = pc;
            const fld = resolveField(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (fld.isStatic) throw classChange(jvm, cls, 'putfield-static-field', `Expected non-static field ${externalName(fld.cls.name)}.${fld.name}`);
            checkFinalPut(jvm, cls, fld);
            code[pc + 1] = 16 + 8 * fld.slot;
            code[pc] = Q_PUTFIELD + fieldKind(fld.desc);
            sp -= fld.wide ? 2 : 1;
            const v = stack[sp]!;
            const o = stack[--sp] as JObject | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            putValue(o, fld, v);
            pc += 3;
            break;
          }
          case 0xb6: { // invokevirtual
            f.pc = pc;
            const m = resolveMethod(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (m.isStatic && refused(jvm, 'class-change', 'invokevirtual-static', cls)) {
              throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expecting non-static method ${externalName(m.cls.name)}.${m.name}${m.desc}`);
            }
            const recv = stack[sp - m.argSlots] as JObject | null;
            if (recv === null) throw new PendingThrow('java/lang/NullPointerException');
            if (!m.cls.isInterface) quickenRef(code, refs, pc, Q_INVOKEVIRTUAL, m);
            const rc = CLASSES[U32[recv >>> 2]!]!;
            let target = m;
            if (m.cls.isInterface) {
              // a method an interface declares, reached through a class: the receiver must implement the interface
              if (!rc.isSubclassOf(m.cls) && refused(jvm, 'class-change', 'interface-not-implemented', cls)) {
                throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Class ${externalName(rc.name)} does not implement the requested interface ${externalName(m.cls.name)}`);
              }
              target = selectMethod(rc, m) ?? m;
            }
            else if (m.vtableIndex >= 0) target = rc.vtable[m.vtableIndex]!;
            if (target.access & ACC_ABSTRACT) {
              throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(rc.name)}.${m.name}${m.desc}`);
            }
            f.sp = sp;
            call(jvm, t, f, target, pc + 3);
            continue outer;
          }
          case 0xb7: { // invokespecial
            f.pc = pc;
            let m = resolveMethod(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (m.isStatic && refused(jvm, 'class-change', 'invokespecial-static', cls)) {
              throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expecting non-static method ${externalName(m.cls.name)}.${m.name}${m.desc}`);
            }
            if (stack[sp - m.argSlots] === null) throw new PendingThrow('java/lang/NullPointerException');
            if (
              m.name !== '<init>' &&
              (m.access & ACC_PRIVATE) === 0 &&
              !m.cls.isInterface &&
              m.cls !== cls &&
              (cls.access & 0x0020) !== 0 && // ACC_SUPER
              cls.isSubclassOf(m.cls)
            ) {
              m = cls.superClass!.findMethod(m.name, m.desc) ?? m;
            }
            quickenRef(code, refs, pc, Q_INVOKESPECIAL, m);
            f.sp = sp;
            call(jvm, t, f, m, pc + 3);
            continue outer;
          }
          case 0xb8: { // invokestatic
            f.pc = pc;
            const m = resolveMethod(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (!m.isStatic) throw classChange(jvm, cls, 'invokestatic-instance', `Expected static method ${externalName(m.cls.name)}.${m.name}${m.desc}`);
            f.sp = sp;
            if (m.cls.state !== 'initialized' && !ensureInit(jvm, t, f, m.cls)) continue outer;
            if (m.cls.state === 'initialized') quickenRef(code, refs, pc, Q_INVOKESTATIC, m);
            call(jvm, t, f, m, pc + 3);
            continue outer;
          }
          case 0xb9: { // invokeinterface
            f.pc = pc;
            const m = resolveMethod(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (m.isStatic && refused(jvm, 'class-change', 'invokeinterface-static', cls)) {
              throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expecting non-static method ${externalName(m.cls.name)}.${m.name}${m.desc}`);
            }
            const recv = stack[sp - m.argSlots] as JObject | null;
            if (recv === null) throw new PendingThrow('java/lang/NullPointerException');
            const rc = CLASSES[U32[recv >>> 2]!]!;
            if (!rc.isSubclassOf(m.cls)) {
              throw new PendingThrow(
                'java/lang/IncompatibleClassChangeError',
                `Class ${externalName(rc.name)} does not implement the requested interface ${externalName(m.cls.name)}`,
              );
            }
            const target = selectMethod(rc, m);
            if (!target || target.isAbstract) {
              throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(rc.name)}.${m.name}${m.desc}`);
            }
            f.sp = sp;
            call(jvm, t, f, target, pc + 5);
            continue outer;
          }
          case 0xba: { // invokedynamic: linked once per instruction, then a call of its call site
            f.pc = pc;
            const site = f.method.callSites?.get(pc);
            if (!site) throw new LoadPending(linkCallSite(jvm, t, f.method, pc, (code[pc + 1]! << 8) | code[pc + 2]!));
            f.sp = sp;
            call(jvm, t, f, site, pc + 5);
            continue outer;
          }
          case 0xbb: { // new
            f.pc = pc;
            const c = resolveClass(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            if (c.isInterface || c.access & ACC_ABSTRACT) throw new PendingThrow('java/lang/InstantiationError', externalName(c.name));
            if (c.state !== 'initialized') {
              f.sp = sp;
              if (!ensureInit(jvm, t, f, c)) continue outer;
            }
            const at = allocateObject(c.classId, false);
            if (at === 0) {
              f.pc = pc;
              f.sp = sp;
              if (retryAfterCollection(t)) return 'budget';
              throw jvm.heap.outOfMemory();
            }
            t.allocFailedAt = -1;
            stack[sp++] = at as Ref;
            pc += 3;
            break;
          }
          case 0xbc: { // newarray
            f.pc = pc;
            const n = stack[sp - 1] as number;
            if (n < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
            const loader = jvm.loader;
            const type = NEWARRAY_TYPES[code[pc + 1]!] as 'Z' | 'C' | 'F' | 'D' | 'B' | 'S' | 'I' | 'J';
            const at = allocate(loader.arrayOf(loader.primitive(type)).classId, n, false);
            if (at === 0) {
              f.pc = pc;
              f.sp = sp;
              if (retryAfterCollection(t)) return 'budget';
              throw jvm.heap.outOfMemory();
            }
            t.allocFailedAt = -1;
            stack[sp - 1] = at as Ref;
            pc += 2;
            break;
          }
          case 0xbd: { // anewarray
            f.pc = pc;
            const c = resolveClass(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            const n = stack[sp - 1] as number;
            if (n < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
            const at = allocate(jvm.loader.arrayOf(c).classId, n, false);
            if (at === 0) {
              f.pc = pc;
              f.sp = sp;
              if (retryAfterCollection(t)) return 'budget';
              throw jvm.heap.outOfMemory();
            }
            t.allocFailedAt = -1;
            stack[sp - 1] = at as Ref;
            pc += 3;
            break;
          }
          case 0xbe: { // arraylength
            const arr = stack[sp - 1] as number | null;
            if (arr === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = U32[(arr >>> 2) + 3]!;
            pc++;
            break;
          }
          case 0xbf: { // athrow
            f.pc = pc;
            const e = stack[sp - 1] as JObject | null;
            if (e === null) throw new PendingThrow('java/lang/NullPointerException');
            throwInto(jvm, t, e);
            continue outer;
          }
          case 0xc0: { // checkcast
            f.pc = pc;
            const o = stack[sp - 1] as JObject | null;
            if (o !== null) {
              const c = resolveClass(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
              const oc = CLASSES[U32[o >>> 2]!]!;
              if (!oc.isSubclassOf(c)) {
                throw new PendingThrow('java/lang/ClassCastException', `${externalName(oc.name)} cannot be cast to ${externalName(c.name)}`);
              }
            }
            pc += 3;
            break;
          }
          case 0xc1: { // instanceof
            f.pc = pc;
            const o = stack[sp - 1] as JObject | null;
            stack[sp - 1] = o !== null && CLASSES[U32[o >>> 2]!]!.isSubclassOf(resolveClass(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!)) ? 1 : 0;
            pc += 3;
            break;
          }
          case 0xc2: { // monitorenter
            f.pc = pc;
            const o = stack[sp - 1] as JObject | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            if (!enter(jvm, t, o)) {
              f.sp = sp;
              continue outer;
            }
            sp--;
            pc++;
            break;
          }
          case 0xc3: { // monitorexit
            f.pc = pc;
            const o = stack[--sp] as JObject | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            leave(jvm, t, o);
            pc++;
            if (jvm.threads.preempted) {
              // the monitor passed to another thread, which runs before this one goes on, as it would in parallel on HotSpot
              f.pc = pc;
              f.sp = sp;
              // this instruction counted, unlike at the budget check (which stops before running one)
              if (prof) prof.bytecodes.set(f.method, (prof.bytecodes.get(f.method) ?? 0) + (profBudget - budget));
              return 'budget';
            }
            break;
          }
          case 0xc4: { // wide
            const wop = code[pc + 1]!;
            const n = (code[pc + 2]! << 8) | code[pc + 3]!;
            switch (wop) {
              case 0x15: case 0x17: case 0x19:
                stack[sp++] = stack[lb + n]!;
                break;
              case 0x16: case 0x18:
                stack[sp] = stack[lb + n]!;
                sp += 2;
                break;
              case 0x36: case 0x38: case 0x3a:
                stack[lb + n] = stack[--sp]!;
                break;
              case 0x37: case 0x39:
                sp -= 2;
                stack[lb + n] = stack[sp]!;
                break;
              case 0xa9:
                pc = retTarget(f.method, stack[lb + n]);
                continue;
              case 0x84:
                stack[lb + n] = ((stack[lb + n] as number) + ((((code[pc + 4]! << 8) | code[pc + 5]!) << 16) >> 16)) | 0;
                pc += 6;
                continue;
              default:
                throw new PendingThrow('java/lang/VerifyError', `bad wide opcode ${wop}`);
            }
            pc += 4;
            break;
          }
          case 0xc5: { // multianewarray
            f.pc = pc;
            const c = resolveClass(jvm, cls, (code[pc + 1]! << 8) | code[pc + 2]!);
            const dims = code[pc + 3]!;
            sp -= dims;
            const counts = stack.slice(sp, sp + dims) as number[];
            if (counts.some((n) => n < 0)) throw new PendingThrow('java/lang/NegativeArraySizeException');
            const at = multiArray(c, counts, 0);
            if (at === 0) {
              f.pc = pc;
              f.sp = sp + dims;
              if (retryAfterCollection(t)) return 'budget';
              throw jvm.heap.outOfMemory();
            }
            t.allocFailedAt = -1;
            stack[sp++] = at as Ref;
            pc += 4;
            break;
          }
          case 0xc6: case 0xc7: { // ifnull, ifnonnull
            const isNull = stack[--sp] === null;
            const to = pc + (isNull === (op === 0xc6) ? (((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16 : 3);
            pc = to;
            break;
          }
          case 0xcb: { // a goto with a loop hook (natives/intrinsics)
            f.pc = pc;
            // a hook takes the locals as an array of their own; hooks are rare and each stands for a whole loop
            const n = f.method.frameLocals!;
            const locals = stack.slice(lb, lb + n);
            const hook = f.method.loopHooks!.get(pc)!;
            t.quiet++;
            const next = hook.fn(jvm, t, f.method, locals);
            t.quiet--;
            // a reference local the hook changed must be of its declared class (the checked return path), or VerifyError
            // from the goto with nothing written back
            if (jvm.verify !== 'off') {
              const descs = hookLocalDescs(f.method, hook);
              for (let i = 0; i < n; i++) {
                if (locals[i] === stack[lb + i]) continue;
                const wrong = wrongHookLocal(jvm, f.method, i, descs[i] ?? 'I', locals[i]);
                if (wrong !== null) throw new PendingThrow('java/lang/VerifyError', wrong);
              }
            }
            for (let i = 0; i < n; i++) stack[lb + i] = locals[i]!;
            pc = next === DECLINE ? pc + ((((code[pc + 1]! << 8) | code[pc + 2]!) << 16) >> 16) : next;
            break;
          }
          case 0xc8: // goto_w
            pc += s32(code, pc + 1);
            break;
          case 0xc9: // jsr_w
            stack[sp++] = pc + 5;
            pc += s32(code, pc + 1);
            break;
          case 0x110: { // Q_GETFIELD_INT
            const o = stack[sp - 1] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = I32[(o + code[pc + 1]!) >>> 2]!;
            pc += 3;
            break;
          }
          case 0x111: { // Q_GETFIELD_FLOAT
            const o = stack[sp - 1] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = F32[(o + code[pc + 1]!) >>> 2]!;
            pc += 3;
            break;
          }
          case 0x112: { // Q_GETFIELD_DOUBLE
            const o = stack[sp - 1] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = F64[(o + code[pc + 1]!) >>> 3]!;
            sp++;
            pc += 3;
            break;
          }
          case 0x113: { // Q_GETFIELD_LONG
            const o = stack[sp - 1] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = I64[(o + code[pc + 1]!) >>> 3]!;
            sp++;
            pc += 3;
            break;
          }
          case 0x114: { // Q_GETFIELD_REF
            const o = stack[sp - 1] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            stack[sp - 1] = U32[(o + code[pc + 1]!) >>> 2] || null;
            pc += 3;
            break;
          }
          case 0x118: { // Q_PUTFIELD_INT
            const v = stack[--sp]!;
            const o = stack[--sp] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            I32[(o + code[pc + 1]!) >>> 2] = v as number;
            pc += 3;
            break;
          }
          case 0x119: { // Q_PUTFIELD_FLOAT
            const v = stack[--sp]!;
            const o = stack[--sp] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            F32[(o + code[pc + 1]!) >>> 2] = v as number;
            pc += 3;
            break;
          }
          case 0x11a: { // Q_PUTFIELD_DOUBLE
            sp -= 2;
            const v = stack[sp]!;
            const o = stack[--sp] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            F64[(o + code[pc + 1]!) >>> 3] = v as number;
            pc += 3;
            break;
          }
          case 0x11b: { // Q_PUTFIELD_LONG
            sp -= 2;
            const v = stack[sp]!;
            const o = stack[--sp] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            I64[(o + code[pc + 1]!) >>> 3] = v as bigint;
            pc += 3;
            break;
          }
          case 0x11c: { // Q_PUTFIELD_REF
            const v = stack[--sp]!;
            const o = stack[--sp] as number | null;
            if (o === null) throw new PendingThrow('java/lang/NullPointerException');
            U32[(o + code[pc + 1]!) >>> 2] = v === null ? 0 : (v as number);
            pc += 3;
            break;
          }
          case 0x120: { // Q_GETSTATIC_INT
            stack[sp] = I32[code[pc + 1]! >>> 2]!;
            sp += 1;
            pc += 3;
            break;
          }
          case 0x121: { // Q_GETSTATIC_FLOAT
            stack[sp] = F32[code[pc + 1]! >>> 2]!;
            sp += 1;
            pc += 3;
            break;
          }
          case 0x122: { // Q_GETSTATIC_DOUBLE
            stack[sp] = F64[code[pc + 1]! >>> 3]!;
            sp += 2;
            pc += 3;
            break;
          }
          case 0x123: { // Q_GETSTATIC_LONG
            stack[sp] = I64[code[pc + 1]! >>> 3]!;
            sp += 2;
            pc += 3;
            break;
          }
          case 0x124: { // Q_GETSTATIC_REF
            stack[sp] = U32[code[pc + 1]! >>> 2] || null;
            sp += 1;
            pc += 3;
            break;
          }
          case 0x128: { // Q_PUTSTATIC_INT
            sp -= 1;
            I32[code[pc + 1]! >>> 2] = stack[sp] as number;
            pc += 3;
            break;
          }
          case 0x129: { // Q_PUTSTATIC_FLOAT
            sp -= 1;
            F32[code[pc + 1]! >>> 2] = stack[sp] as number;
            pc += 3;
            break;
          }
          case 0x12a: { // Q_PUTSTATIC_DOUBLE
            sp -= 2;
            F64[code[pc + 1]! >>> 3] = stack[sp] as number;
            pc += 3;
            break;
          }
          case 0x12b: { // Q_PUTSTATIC_LONG
            sp -= 2;
            I64[code[pc + 1]! >>> 3] = stack[sp] as bigint;
            pc += 3;
            break;
          }
          case 0x12c: { // Q_PUTSTATIC_REF
            const v = stack[--sp];
            U32[code[pc + 1]! >>> 2] = v === null ? 0 : (v as number);
            pc += 3;
            break;
          }
          case 0x106: { // Q_INVOKEVIRTUAL
            f.pc = pc;
            const m = refs[code[pc + 1]!] as JMethod;
            const recv = stack[sp - m.argSlots] as JObject | null;
            if (recv === null) throw new PendingThrow('java/lang/NullPointerException');
            const target = m.vtableIndex >= 0 ? CLASSES[U32[recv >>> 2]!]!.vtable[m.vtableIndex]! : m;
            if (target.plain === true && prof === null && frames.length < MAX_FRAMES && sp - target.argSlots + target.frameSlots! <= stack.length) {
              // a plain call: the same as call() and the loop's start, in place
              const base = sp - target.argSlots;
              f.sp = base;
              f.nextPc = pc + 3;
              f = new JFrame(target, base, base + target.frameLocals!, base + target.frameSlots!);
              frames.push(f);
              cls = target.cls;
              code = target.quick ?? quicken(jvm, target);
              refs = target.refs!;
              lb = base;
              sp = f.sp;
              pc = 0;
              break;
            }
            if (target.access & ACC_ABSTRACT) {
              throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(CLASSES[U32[recv >>> 2]!]!.name)}.${m.name}${m.desc}`);
            }
            f.sp = sp;
            call(jvm, t, f, target, pc + 3);
            continue outer;
          }
          case 0x107: { // Q_INVOKESPECIAL
            f.pc = pc;
            const m = refs[code[pc + 1]!] as JMethod;
            if (stack[sp - m.argSlots] === null) throw new PendingThrow('java/lang/NullPointerException');
            if (m.plain === true && prof === null && frames.length < MAX_FRAMES && sp - m.argSlots + m.frameSlots! <= stack.length) {
              const base = sp - m.argSlots;
              f.sp = base;
              f.nextPc = pc + 3;
              f = new JFrame(m, base, base + m.frameLocals!, base + m.frameSlots!);
              frames.push(f);
              cls = m.cls;
              code = m.quick ?? quicken(jvm, m);
              refs = m.refs!;
              lb = base;
              sp = f.sp;
              pc = 0;
              break;
            }
            f.sp = sp;
            call(jvm, t, f, m, pc + 3);
            continue outer;
          }
          case 0x108: { // Q_INVOKESTATIC
            f.pc = pc;
            const m = refs[code[pc + 1]!] as JMethod;
            if (m.plain === true && prof === null && frames.length < MAX_FRAMES && sp - m.argSlots + m.frameSlots! <= stack.length) {
              const base = sp - m.argSlots;
              f.sp = base;
              f.nextPc = pc + 3;
              f = new JFrame(m, base, base + m.frameLocals!, base + m.frameSlots!);
              frames.push(f);
              cls = m.cls;
              code = m.quick ?? quicken(jvm, m);
              refs = m.refs!;
              lb = base;
              sp = f.sp;
              pc = 0;
              break;
            }
            f.sp = sp;
            call(jvm, t, f, m, pc + 3);
            continue outer;
          }
          default:
            throw new PendingThrow('java/lang/VerifyError', `bad opcode ${op} in ${externalName(cls.name)}.${f.method.name}`);
        }
      }
    } catch (e) {
      f.pc = pc;
      caught(jvm, t, f, e, sp);
    }
  }
}


/** The ret targets the interpreter worked out for a method the verifier did not accept (retTarget). */
const ownRetTargets = new WeakMap<JMethod, Uint32Array | null>();

/**
 * Where a ret through `v` goes in `m`: `v` itself when it is one of the method's ret targets (a pc that follows one
 * of its jsr or jsr_w instructions), else VerifyError. The targets are the verifier's when it accepted the method, or
 * worked out here once (the structural check's), so that a ret through anything else (an int stored in the local,
 * when nothing verified the method) never jumps.
 */
function retTarget(m: JMethod, v: JValue | undefined): number {
  let targets = m.retTargets ?? ownRetTargets.get(m);
  if (targets === undefined) {
    const code = m.code!;
    const s = checkStructure({ code: code.code, maxStack: code.maxStack, maxLocals: code.maxLocals, handlers: code.handlers, argSlots: m.argSlots, desc: m.desc, cp: m.cls.file?.cp ?? [], hookedGotos: m.loopHooks });
    targets = s.ok ? s.retTargets : null;
    ownRetTargets.set(m, targets);
  }
  if (typeof v !== 'number' || targets === null || v >>> 5 >= targets.length || (targets[v >>> 5]! & (1 << (v & 31))) === 0) {
    throw new PendingThrow('java/lang/VerifyError', `ret through ${String(v)}, no return address of ${externalName(m.cls.name)}.${m.name}${m.desc}`);
  }
  return v;
}

function s32(code: Int32Array, p: number): number {
  return (code[p]! << 24) | (code[p + 1]! << 16) | (code[p + 2]! << 8) | code[p + 3]!;
}

