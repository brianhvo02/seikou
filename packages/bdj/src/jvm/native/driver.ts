/*
 * Original code for Seikou: the driver of the C instruction loop. It runs a Java thread whose frames are records in the
 * block (threads-native.ts) on the C loop (loop.c, through the module's run), and does between runs what the loop
 * leaves to TypeScript: resolving and quickening an instruction in the block, initialising a class on the thread,
 * carrying out an allocation the loop's fast path refused, a call the loop does not enter (a native, an intrinsic, a
 * synchronized or abstract method, invokedynamic), a monitor instruction, a loop hook, making an exception the loop
 * names, and the part of an unwind that is TypeScript's (a frame's monitor, a native call's continuation, a catch
 * class to resolve). executeNative is what the scheduler runs a thread with in the native mode, as it runs one with
 * the TypeScript interpreter's execute otherwise; completeNative is that mode's complete. executeMethodNative runs one
 * static method to its end, for tests.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * The contract it keeps (code-check.ts's head): the loop resumes only at the instruction that exited (after a rewrite,
 * an initialisation, a collection, or once the thread may go on after waiting) or right after it (once TypeScript has
 * carried it out, with the sp the instruction's checked effect gives). An instruction is rewritten only by
 * quickenInBlock, which keeps its length, its stack effect and every branch. Every view of the block is read afresh
 * after each run of the C loop and after anything that can allocate: the store's views are live bindings, read where
 * used, never kept.
 *
 * As the TypeScript interpreter. A frame's `then` is its record's continuation (NativeThread.continuations, by depth),
 * called exactly once when the frame returns or an exception leaves it, after the frame is popped and its monitor
 * released; a synchronized method's monitor is taken before its frame is pushed (by the loop in the common cases,
 * otherwise by the scheduler's monitorEnter, both on the monitor's entry in the block), and a thread that must wait
 * for one blocks with the instruction still to run; a native runs with a marker frame on top
 * while it runs, in a scope of its thread's (what it allocates is held until its result is final); its result is
 * completed as interpreter.ts complete completes one (completeNative): an Invoke enters its method, a Suspend parks
 * the thread, a ThrowResult is thrown, a value goes onto the caller's stack. Every frame of a thread the scheduler
 * runs is the loop's to run but those of TypeScript's (a continuation, a monitor the loop may not give back, the
 * outermost): the run's entry
 * depth (THREAD_ENTRY_DEPTH) is 1, since no native runs Java code inside its own call.
 *
 * Budget. An instruction that exits for TypeScript has been counted by the loop. When it then runs again at once
 * (after a rewrite, or the thread's areas grown) the driver gives that one instruction back, so that each instruction
 * the method carries out is counted once, as the TypeScript interpreter counts it. An unwind in C costs one
 * instruction per exception table entry looked at and per frame popped, and a method the TypeScript interpreter runs
 * without a frame costs its instructions, which the TypeScript interpreter does not count: a slice in C may end
 * sooner.
 *
 * References. The code check knows no types, and the loop tests a reference only where C itself reads through it, so a
 * slot a descriptor calls a reference may hold an int, the middle of an object or a freed one. Wherever the driver
 * hands such a value to TypeScript code that reads it as an object (a call's arguments, the receiver included, by the
 * descriptor of the method called: checkReferences, in callExit for every form of EXIT_CALL, in callFromExit and in
 * callMethod; the arguments of every Invoke a native, an intrinsic, a continuation or a thread's start hands
 * completeNative, which may come from fields and arrays Java code wrote; a hooked method's reference parameters; a
 * value a continuation takes; the exception an unwind passes on), it must be null or an object (isObject), or the
 * thread gets VerifyError (from the instruction, or given to the Invoke's continuation for a throw) and the TypeScript
 * code never runs.
 *
 * Roots. Between runs the thread's slots, its frames' monitors and its pending exception (THREAD_EXCEPTION) are roots
 * (threads-native.ts); what a native or an intrinsic allocates is held by the thread (setHolder) until its result is
 * in the block. A thread of executeMethodNative's, not the scheduler's, has what it holds read by a root source of
 * the driver's (helpersOf).
 */

import type { CpEntry } from '../classfile';
import {
  Invoke,
  MAX_FRAMES,
  NEWARRAY_TYPES,
  PendingThrow,
  Q_GETFIELD,
  Q_GETSTATIC,
  Q_PUTFIELD,
  Q_PUTSTATIC,
  Suspend,
  ThrowResult,
  andThen,
  bytecodeProfile,
  checkArgs,
  checkResult,
  dropScopes,
  endUncaught,
  handlerFor,
  observeUnwind,
  type ExitReason,
  type NativeResult,
  fieldKind,
  ldc2,
  lockForCall,
  multiArray,
  checkFinalPut,
  classChange,
  nativeOf,
  refused,
  resolveClass,
  resolveField,
  resolveLdc,
  resolveMethod,
  retryAfterCollection,
  verifying,
} from '../interpreter';
import type { Jvm } from '../jvm';
import { ACC_ABSTRACT, JClass, LoadPending, externalName, selectMethod, type JMethod } from '../loader';
import { classOf, getStatic, putStatic } from '../object';
import { CLASSES, F32, F64, I32, I64, STRESS, U32, allocate, isObject, allocateObject, atSafePoint, check, classForId, collectNow, hold, instanceBytes, setHolder } from '../store';
import { JThread, prune } from '../threads';
import { JavaThrowable, type JObject, type JValue, type Ref } from '../values';
import { DECLINE } from '../natives/intrinsics/common';
import { hookLocalDescs, wrongArgument, wrongHookLocal, wrongReturn } from '../boundary';
import { linkCallSite } from '../natives/invoke';
import { OPCODE_LENGTH, RETURN_NAMES, returnOpcode } from './code-check';
import type { NativeModule } from './module';
import { verified } from '../verify/verified';
import { NoRoomForTables, codeFor, writtenCode, codeRejection, methodBeside, methodRecordAt, methodShape, tableHandlerResolved, midWorkCollectionsForced, tableLoneMethod, withTableRetry } from './tables';
import {
  EXIT_BUDGET,
  EXIT_CALL,
  EXIT_HOOK,
  EXIT_INIT_CLASS,
  EXIT_MONITOR,
  EXIT_NEEDS_STACK,
  EXIT_NO_ROOM,
  EXIT_RESOLVE,
  EXIT_RETURNED,
  EXIT_THROW,
  EXIT_THROW_NEW,
  EXIT_UNSUPPORTED,
  FRAME_HAS_CONTINUATION,
  FRAME_HOLDS_LOCK,
  FRAME_BASE,
  FRAME_END,
  FRAME_FLAGS,
  FRAME_MARKER,
  FRAME_METHOD,
  FRAME_NEXT_PC,
  FRAME_PC,
  FRAME_RECORD_BYTES,
  FRAME_SP,
  METHOD_CODE_LENGTH,
  METHOD_FLAGS,
  METHOD_IS_LIVE,
  METHOD_SHAPE,
  MONITOR_ENTER,
  NO_OPCODE,
  QUICK_ANEWARRAY,
  QUICK_CHECKCAST,
  QUICK_INSTANCEOF,
  QUICK_INVOKEINTERFACE,
  QUICK_INVOKESPECIAL,
  QUICK_INVOKESTATIC,
  QUICK_INVOKEVIRTUAL,
  QUICK_KIND_DOUBLE,
  QUICK_KIND_LONG,
  QUICK_KIND_REF,
  QUICK_LDC,
  QUICK_LDC2_W,
  QUICK_LDC_W,
  QUICK_NEEDS_INIT,
  QUICK_NEW,
  QUICK_NEWARRAY,
  RESOLVE_CATCH,
  SLOT_BYTES,
  SLOT_HIGH,
  THREAD_BUDGET,
  THREAD_DEPTH,
  THREAD_BASE,
  THREAD_ENTRY_DEPTH,
  THREAD_EXCEPTION,
  THREAD_EXIT_A,
  THREAD_EXIT_B,
  THREAD_FRAMES,
  THREAD_PC,
  THREAD_SP,
  THREAD_UNWIND_FROM,
  THREAD_VALUES,
  THROW_NEW_ARITHMETIC,
  THROW_NEW_ARRAY_INDEX,
  THROW_NEW_ARRAY_STORE,
  THROW_NEW_CLASS_CAST,
  THROW_NEW_INCOMPATIBLE_CLASS_CHANGE,
  THROW_NEW_NEGATIVE_ARRAY_SIZE,
  THROW_NEW_NULL_POINTER,
  THROW_NEW_STACK_OVERFLOW,
  THROW_NEW_VERIFY,
  THROW_NEW_WRONG_RETURN,
} from './layout';
import {
  createNativeThread,
  growNativeThread,
  nativeFrame,
  nativeRecord,
  popNativeFrame,
  pushNativeFrame,
  pushNativeFrameOnTop,
  pushNativeMarker,
  nativeTopFrame,
  readSlot,
  setNativeFrameContinuation,
  setNativeFrameLock,
  setNativeFramePc,
  slotAddress,
  setNativeSp,
  writeSlot,
} from './threads-native';

/** An exception a run ended with: its class's internal name and its message (null for none). */
export interface NativeException {
  readonly cls: string;
  readonly message: string | null;
}

/** How a run of executeMethodNative ended. */
export interface NativeOutcome {
  /**
   * EXIT_RETURNED; EXIT_THROW_NEW (an uncaught exception the C loop named, made by the driver); EXIT_THROW (any other
   * uncaught exception: thrown by athrow, a native, an intrinsic, or raised by the driver's own work, such as a
   * resolution error, a class's initialisation or OutOfMemoryError); or EXIT_BUDGET.
   */
  readonly exit: number;
  /** The method's return value at EXIT_RETURNED (undefined for a void method). */
  readonly value?: JValue | undefined;
  /** At EXIT_THROW_NEW and EXIT_THROW: the exception's class and message. */
  readonly exception?: NativeException | undefined;
  /** The exit's first detail: for EXIT_THROW_NEW, which exception (a THROW_NEW_ value). */
  readonly exitA: number;
  /** The exit's second detail. */
  readonly exitB: number;
  /**
   * At EXIT_RETURNED, the method's return instruction; at an exception, the method's pc the exception left it from
   * (the instruction that threw, or the call it passed through); at EXIT_BUDGET, the top frame's pc, the instruction
   * the budget stopped before.
   */
  readonly pc: number;
  /** What is left of the whole budget: the budget less every instruction counted. */
  readonly budgetLeft: number;
}

/** executeMethodNative's answer for a method whose code failed the check made before it is written (tables.ts codeFor): the loop never ran. */
export interface NativeRejection {
  readonly exit: 'rejected';
  /** Why the check rejected the code (what VerifyError would say). */
  readonly reason: string;
}

/** Options of executeMethodNative. */
export interface NativeRunOptions {
  /** The instructions the whole run may take (default: no limit); at the limit it ends with EXIT_BUDGET. */
  readonly budget?: number;
  /** The budget given to each call of the C loop (default 1,000,000); the run calls it again while it stops for the budget. */
  readonly slice?: number;
  /**
   * A thread with frames in the block and none on it now (createNativeThread), to run on and leave as it was found;
   * without one a thread is made for the run and finished after it.
   */
  readonly thread?: JThread;
  /**
   * Tests: called after each call of the C loop with the exit it answered, before the driver acts on it, while the
   * thread is as the loop left it.
   */
  readonly observe?: (exit: number) => void;
}

/** The exit kinds by number, for messages. */
const EXIT_NAMES: Readonly<Record<number, string>> = {
  [EXIT_NEEDS_STACK]: 'NEEDS_STACK', [EXIT_BUDGET]: 'BUDGET', [EXIT_RETURNED]: 'RETURNED', [EXIT_CALL]: 'CALL',
  [EXIT_RESOLVE]: 'RESOLVE', [EXIT_INIT_CLASS]: 'INIT_CLASS', [EXIT_THROW_NEW]: 'THROW_NEW', [EXIT_THROW]: 'THROW',
  [EXIT_MONITOR]: 'MONITOR', [EXIT_NO_ROOM]: 'NO_ROOM', [EXIT_UNSUPPORTED]: 'UNSUPPORTED', [EXIT_HOOK]: 'HOOK',
};

/** Thread ids for the threads executeMethodNative makes, far from the scheduler's. */
let nextThreadId = 1 << 30;

/** The exception the C loop named last (EXIT_THROW_NEW), as the driver made it, for the outcome of an uncaught one. */
interface Named {
  readonly exc: number;
  readonly kind: number;
  readonly detail: number;
}

/** One drive of a thread: what the loop is given and what the driver keeps between its runs. */
interface Run {
  /** The depth at which a return or an uncaught exception ends the drive (executeMethodNative's), else 0. */
  readonly entry: number;
  /** The instructions left of the whole budget (Infinity for none). */
  left: number;
  /** The budget each run of the loop is given at most. */
  readonly slice: number;
  /** For executeMethodNative: a failed allocation collects and tries again here, there being no scheduler to end a slice for. */
  readonly local: boolean;
  /** executeMethodNative's outcome, once its method has returned or thrown. */
  outcome: Omit<NativeOutcome, 'budgetLeft'> | null;
  /** The exception the loop named last. */
  named: Named | null;
  readonly observe?: ((exit: number) => void) | undefined;
}

/**
 * Runs thread `t` of `jvm` (made with the C module, JvmOptions.native; the thread's frames in the block) for at most
 * `budget` instructions on the C loop, as the TypeScript interpreter's execute runs a thread with its frames in
 * JavaScript, with the same answers: 'finished' when the thread has ended (returned from its outermost frame, or an
 * exception no frame took), 'blocked' when it waits (a monitor, Object.wait, a sleep, a class another thread
 * initialises, a native's promise), 'budget' when its budget ran out, it was preempted, or an allocation found no room
 * (the scheduler collects before the thread runs again). A JS error escaping here is a fault in the JVM, and so is a
 * trap of the C code (a WebAssembly.RuntimeError), which becomes an Error saying so.
 */
export function executeNative(jvm: Jvm, t: JThread, budget: number): ExitReason {
  if (t.state === 'terminated') return 'finished';
  if (t.state !== 'runnable') return 'blocked';
  const previous = jvm.currentThread;
  jvm.currentThread = t;
  const holder = setHolder(t);
  try {
    return drive(jvm, t, { entry: 0, left: budget, slice: budget, local: false, outcome: null, named: null });
  } finally {
    jvm.currentThread = previous;
    setHolder(holder);
  }
}

/** The C module `jvm` runs on. */
function moduleOf(jvm: Jvm): NativeModule {
  const tables = jvm.tables;
  if (tables === undefined) throw new Error('the C loop runs a thread only of a Jvm made with the C module (JvmOptions.native)');
  return tables.native;
}

/** Runs the C loop once for `t`; a trap of the C code is a fatal error of the virtual machine. */
function runLoop(native: NativeModule, t: JThread, budget: number): number {
  try {
    return native.run(t.native!.at, budget);
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) {
      throw new Error(`fatal: the C loop trapped running thread #${t.id} (${e.message}): the BD-J heap or the thread's records are corrupt`, { cause: e });
    }
    throw e;
  }
}

/** The drive under way on each thread, for an unwind begun outside the drive's own steps (completeNative's). */
const runs = new WeakMap<JThread, Run>();

/** The drive itself (executeNative's answers); executeMethodNative's ends too when its method returns or throws. */
function drive(jvm: Jvm, t: JThread, run: Run): ExitReason {
  const outer = runs.get(t);
  runs.set(t, run);
  try {
    return driveOn(jvm, t, run);
  } finally {
    if (outer === undefined) runs.delete(t);
    else runs.set(t, outer);
  }
}

function driveOn(jvm: Jvm, t: JThread, run: Run): ExitReason {
  const native = moduleOf(jvm);
  const n = t.native!;
  const at = n.at;
  const threads = jvm.threads;
  // profiling (a debug aid) runs one instruction at a time, to know which method each one ran in; it is set between
  // runs of the scheduler, never while a thread runs
  const prof = bytecodeProfile();
  for (;;) {
    if (t.state === 'terminated' || run.outcome !== null) return 'finished';
    if (t.state !== 'runnable') return 'blocked';
    if (threads.preempted) return 'budget';
    if (U32[(at + THREAD_DEPTH) >>> 2] === 0) {
      // a thread with no frame left: ended, by an exception no frame took if one is pending
      const exc = pending(t);
      if (exc !== 0) {
        setPending(t, 0);
        endUncaught(t, exc as JObject);
      } else t.state = 'terminated';
      return 'finished';
    }
    if (run.left <= 0) return 'budget';
    if (n.retrying) {
      // the allocation that found no room, after the collection the slice ended for: here, so that its success or
      // its second failure counts as the TypeScript interpreter counts it (retryAfterCollection)
      n.retrying = false;
      try {
        if (!allocateInTypeScript(jvm, t, topMethod(jvm, t), U32[(at + THREAD_PC) >>> 2]!, run)) {
          n.retrying = true;
          return 'budget';
        }
      } catch (e) {
        raise(jvm, t, e);
      }
      continue;
    }
    U32[(at + THREAD_ENTRY_DEPTH) >>> 2] = run.entry === 0 ? 1 : run.entry;
    const left = run.left;
    const give = prof !== null ? 1 : run.slice < left ? (run.slice < 0x7fffffff ? run.slice : 0x7fffffff) : left < 0x7fffffff ? left : 0x7fffffff;
    const depth = prof !== null ? n.depth() : 0;
    const before = prof !== null ? n.method(depth - 1) : null;
    const exit = runLoop(native, t, give);
    if (run.observe !== undefined) run.observe(exit);
    // the C code may have written anything in the block: every read below goes through the views as they are now
    const used = give - (exit === EXIT_BUDGET ? 0 : I32[(at + THREAD_BUDGET) >>> 2]!);
    run.left = left - used;
    if (prof !== null && before !== null && used > 0) prof.bytecodes.set(before, (prof.bytecodes.get(before) ?? 0) + used);
    const scopes = t.scopes.length;
    const mark = t.held.length;
    try {
      if (exit === EXIT_CALL) callExit(jvm, t);
      else if (handle(jvm, t, exit, run)) return 'budget';
    } catch (e) {
      raise(jvm, t, e);
    } finally {
      // a helper thread is never between slices of the scheduler's, which lets go of what a thread holds past its
      // stack's top: what the exit's work allocated is in the block by now (or held by a native's scope still open)
      if (run.local && t.scopes.length === scopes && t.held.length > mark) t.held.length = mark;
    }
    if (prof !== null && n.live && n.depth() > depth) {
      const callee = n.method(n.depth() - 1);
      prof.calls.set(callee, (prof.calls.get(callee) ?? 0) + 1);
    }
  }
}

/** Sets the exception `t`'s next run unwinds (0 for none), its search from the top frame's first entry. */
function setPending(t: JThread, exc: number): void {
  const at = t.native!.at;
  U32[(at + THREAD_EXCEPTION) >>> 2] = exc;
  U32[(at + THREAD_UNWIND_FROM) >>> 2] = 0;
}

/** The exception `t`'s next run unwinds; 0 for none. */
const pending = (t: JThread): number => U32[(t.native!.at + THREAD_EXCEPTION) >>> 2]!;

/**
 * What the driver does for exit `exit` of a run of `t`'s (interpreter.ts run's cases, one by one); true when the
 * slice ends here (an allocation found no room: the scheduler collects first).
 */
function handle(jvm: Jvm, t: JThread, exit: number, run: Run): boolean {
  if (exit === EXIT_CALL) {
    callExit(jvm, t);
    return false;
  }
  const at = t.native!.at;
  const exitA = U32[(at + THREAD_EXIT_A) >>> 2]!;
  const exitB = U32[(at + THREAD_EXIT_B) >>> 2]!;
  const pc = U32[(at + THREAD_PC) >>> 2]!;
  switch (exit) {
    case EXIT_BUDGET:
      return false;
    case EXIT_NEEDS_STACK: {
      const grown = growNativeThread(t, exitA, exitB);
      if (grown === 'overflow') throw new PendingThrow('java/lang/StackOverflowError');
      if (grown === 'no-room') return noRoom(jvm, t, run);
      t.allocFailedAt = -1;
      // the call runs again: it is counted once
      run.left += 1;
      return false;
    }
    case EXIT_RETURNED:
      returned(jvm, t, exitA, exitB, pc, run);
      return false;
    case EXIT_THROW:
      thrownOut(jvm, t, pc, run);
      return false;
    case EXIT_THROW_NEW: {
      const e = throwNewException(jvm, t, exitA, exitB);
      t.quiet++;
      let exc: JObject;
      try {
        exc = jvm.throwNew(e.cls, e.message ?? undefined).exception;
      } finally {
        t.quiet--;
      }
      run.named = { exc, kind: exitA, detail: exitB };
      setPending(t, exc);
      return false;
    }
    case EXIT_RESOLVE:
      if (exitA === RESOLVE_CATCH) {
        resolveCatch(jvm, t, exitB);
        return false;
      }
      // the instruction runs again (once quickened): it is counted once
      if (resolveInBlock(jvm, t, topMethod(jvm, t), pc, exitA)) run.left += 1;
      return false;
    case EXIT_INIT_CLASS:
      if (initThenQuicken(jvm, t, topMethod(jvm, t), pc, exitA)) run.left += 1;
      return false;
    case EXIT_NO_ROOM:
      if (allocateInTypeScript(jvm, t, topMethod(jvm, t), pc, run)) return false;
      t.native!.retrying = true;
      return true;
    case EXIT_MONITOR: {
      const o = exitB as JObject;
      // the loop checked that the reference lies inside the objects; code that forges one may still name no object
      if (!isObject(o)) throw new PendingThrow('java/lang/VerifyError', `a value used as what it is not (${o})`);
      if (exitA === MONITOR_ENTER) {
        // blocked: the thread enters the monitor when it runs the instruction again
        if (!jvm.threads.monitorEnter(t, o)) return false;
      } else {
        jvm.threads.monitorExit(t, o);
      }
      setNativeSp(t, U32[(at + THREAD_SP) >>> 2]! - 1);
      setNativeFramePc(t, pc + 1, pc + 1);
      return false;
    }
    case EXIT_HOOK:
      runHook(jvm, t, pc);
      return false;
    case EXIT_UNSUPPORTED: {
      const what = exitA === NO_OPCODE ? 'a frame it cannot run' : `opcode 0x${exitA.toString(16)}${exitB !== 0 ? ` (wide 0x${exitB.toString(16)})` : ''}`;
      throw new Error(`fatal: the C loop does not carry out ${what} at pc ${pc} of ${topMethod(jvm, t).nativeKey}`);
    }
    default:
      throw new Error(`fatal: the C loop exited with ${EXIT_NAMES[exit] ?? exit} at pc ${pc} of thread #${t.id}`);
  }
}

/**
 * EXIT_RETURNED: the top frame returned (its value, of `slots` slots, at its base) and is TypeScript's to pop: as the
 * TypeScript interpreter's ret, it is popped, its monitor released, and its value handed to its continuation, or to
 * its caller (its stack past the call site's result slots, its pc at its next pc); the outermost ends the thread. For
 * executeMethodNative, at its method's frame, the drive ends with the value. A reference for a continuation must be
 * null or an object (isObject), or VerifyError is thrown at the return; one going to a caller's slot, or to a test's
 * outcome, is not read here.
 */
function returned(jvm: Jvm, t: JThread, slots: number, op: number, pc: number, run: Run): void {
  const n = t.native!;
  const depth = n.depth();
  const top = nativeFrame(t, depth - 1);
  const tm = methodOf(jvm, top.method);
  const value = slots === 0 ? undefined : readSlot(t, top.base, tm.returnType);
  const lock = (top.flags & FRAME_HOLDS_LOCK) !== 0 ? (top.lock as JObject) : null;
  const k = (top.flags & FRAME_HAS_CONTINUATION) !== 0 ? n.continuations[depth - 1] : undefined;
  // a value a continuation (TypeScript's) takes as a reference: null or an object, or VerifyError from the return, the
  // frame still on the thread (as for a return of the wrong kind)
  if (k !== undefined && value !== null && typeof value === 'number' && kindOf(tm.returnType) === KIND_REF && !isObject(value)) {
    throw new PendingThrow('java/lang/VerifyError', `${externalName(tm.cls.name)}.${tm.name}${tm.desc} returns ${value | 0} as a reference, which is no object`);
  }
  if (depth <= run.entry) {
    if (lock !== null) jvm.threads.monitorExit(t, lock);
    run.outcome = { exit: EXIT_RETURNED, value, exitA: slots, exitB: op, pc };
    return;
  }
  popNativeFrame(t);
  if (lock !== null) jvm.threads.monitorExit(t, lock);
  if (k !== undefined) {
    hold(t, value);
    completeNative(jvm, t, k(value, null));
  } else if (depth === 1) {
    t.state = 'terminated';
  } else {
    // the value is where the caller's operand stack goes on (the frame's base, the arguments' place), its sp past the
    // call site's result slots
    setNativeSp(t, top.base + top.resultSlots);
    const caller = nativeFrame(t, depth - 2);
    setNativeFramePc(t, caller.nextPc, caller.nextPc);
  }
}

/**
 * EXIT_THROW: no handler of the top frame takes the pending exception, and the frame is TypeScript's to pop: the
 * unwind goes on here (unwind), from that frame without a search, once the exception is known to be an object
 * (notForged).
 */
function thrownOut(jvm: Jvm, t: JThread, pc: number, run: Run): void {
  notForged(t);
  unwind(jvm, t, pending(t) as JObject, run, pc);
}

/**
 * The thread's pending exception, which the unwind here and a continuation would read as an object: the loop tests
 * only that it lies inside the objects (BDJ_REF_OK), so one that is no object (isObject) is dropped and VerifyError
 * thrown in its place, from the top frame's pc.
 */
function notForged(t: JThread): void {
  const exc = pending(t);
  if (isObject(exc)) return;
  setPending(t, 0);
  throw new PendingThrow('java/lang/VerifyError', `a value used as what it is not (${exc | 0})`);
}

/**
 * Unwinds `exc` through `t`'s frames as the TypeScript interpreter's throwInto does (§2.10), in TypeScript, so that
 * the natives' scopes close where they close there: from the top frame (whose handler search the loop has made
 * already when `searched` gives its pc), each frame's handlers are searched (interpreter.ts handlerFor); a frame with
 * one takes the exception on its operand stack and goes on at the handler, the scopes of the natives it called
 * closed; one without is popped, its monitor released, and its continuation receives the exception (the unwind goes
 * on only if that throws again), the scopes above it closed. With no frame left, the thread ends with it. For
 * executeMethodNative, the drive ends at its method's frame with the exception none of the method's handlers took.
 * Until it is in a slot or handed on, the exception stays the thread's pending one (THREAD_EXCEPTION, a root): a
 * search may link a catch class, and a link that finds no room for its tables collects.
 */
function unwind(jvm: Jvm, t: JThread, exc: JObject, run: Run | undefined, searched = -1): void {
  const n = t.native!;
  setPending(t, exc);
  for (let first = true; ; first = false) {
    const depth = n.depth();
    if (depth === 0) {
      setPending(t, 0);
      endUncaught(t, exc);
      return;
    }
    const top = nativeFrame(t, depth - 1);
    const m = methodOf(jvm, top.method);
    const skip = first && searched >= 0;
    const handler = skip || m.code === null ? -1 : handlerFor(jvm, m, top.pc, exc);
    if (!skip) observeUnwind(exc, m, handler >= 0);
    // charged as the loop charges an unwind: each entry looked at, and each frame popped
    if (run !== undefined && !skip && m.code !== null) run.left -= entriesLookedAt(m, top.pc, handler);
    if (handler >= 0) {
      // the natives this frame called are done, whatever their continuations were doing
      dropScopes(t, depth - 1);
      const bottom = top.base + Math.max(m.code!.maxLocals, m.argSlots);
      writeSlot(t, bottom, 'L', exc);
      setPending(t, 0);
      setNativeSp(t, bottom + 1);
      setNativeFramePc(t, handler, handler);
      return;
    }
    const lock = (top.flags & FRAME_HOLDS_LOCK) !== 0 ? (top.lock as JObject) : null;
    if (run !== undefined && depth <= run.entry) {
      if (lock !== null) jvm.threads.monitorExit(t, lock);
      const exception = describeObject(jvm, exc);
      setPending(t, 0);
      const named = run.named;
      const pc = skip ? searched : top.pc;
      run.outcome =
        named !== null && named.exc === exc
          ? { exit: EXIT_THROW_NEW, exception, exitA: named.kind, exitB: named.detail, pc }
          : { exit: EXIT_THROW, exception, exitA: exc, exitB: 0, pc };
      return;
    }
    const k = (top.flags & FRAME_HAS_CONTINUATION) !== 0 ? n.continuations[depth - 1] : undefined;
    popNativeFrame(t);
    if (run !== undefined) run.left -= 1;
    if (lock !== null) jvm.threads.monitorExit(t, lock);
    if (k !== undefined) {
      // what ran above this frame is over, natives included; the native this frame belongs to goes on
      dropScopes(t, depth - 1);
      hold(t, exc);
      setPending(t, 0);
      const r = k(undefined, exc);
      if (r instanceof ThrowResult) {
        if (STRESS) check(r.exception);
        exc = r.exception;
        setPending(t, exc);
        continue;
      }
      completeNative(jvm, t, r);
      return;
    }
  }
}

/** The entries of `m`'s exception table a search at `pc` looks at before it finds `handler` (-1: all of them). */
function entriesLookedAt(m: JMethod, pc: number, handler: number): number {
  const handlers = m.code!.handlers;
  if (handler < 0) return handlers.length;
  for (let i = 0; i < handlers.length; i++) {
    const h = handlers[i]!;
    if (h.handlerPc === handler && pc >= h.startPc && pc < h.endPc) return i + 1;
  }
  return handlers.length;
}

/**
 * Where the drive's work found no room for an allocation (the thread's areas, a new object) that a collection might
 * make: the scheduler collects at the end of the slice and the instruction runs again (true), unless that was tried
 * already (interpreter.ts retryAfterCollection), and it throws OutOfMemoryError; executeMethodNative collects here.
 */
function noRoom(jvm: Jvm, t: JThread, run: Run): boolean {
  if (!retryAfterCollection(t)) throw jvm.heap.outOfMemory();
  if (!run.local) return true;
  collectBetween(jvm);
  return false;
}

/**
 * Applies a native's result `r` to thread `t`, whose frames are in the block, as the TypeScript interpreter's complete
 * applies one to a thread whose frames are in JavaScript: an Invoke enters its method (a native or an intrinsic run
 * here; a Java method's frame pushed on top with the Invoke's continuation, for the loop to run; a monitor taken
 * first, or the thread left to try again later), a ThrowResult is thrown at the top frame (the next run unwinds it), a
 * Suspend parks the thread, and a value goes onto the top frame's stack (by the return descriptor of the native call
 * pending there) with its pc at its next pc; with no frame left, the thread ends.
 */
export function completeNative(jvm: Jvm, t: JThread, r: NativeResult): void {
  if (t.state === 'suspended-native') t.state = 'runnable';
  const n = t.native!;
  for (;;) {
    if (r instanceof Invoke) {
      const inv = r;
      const m = inv.method;
      // A reference our own TypeScript hands on is an internal error under stress (checkArgs, first: the run stops
      // loudly); one that is no object otherwise, a value Java code may have written into a field or an array, is
      // VerifyError for the thread, whatever the target, before a lock is taken on its receiver or anything runs.
      if (STRESS) checkArgs(m, inv.args);
      const bad = forgedArgument(m, inv.args);
      if (bad !== 0) {
        const e = jvm.throwNew('java/lang/VerifyError', `${externalName(m.cls.name)}.${m.name}${m.desc} given ${bad | 0} as a reference, which is no object`).exception;
        r = inv.onThrow ? inv.onThrow(e) : new ThrowResult(e);
        continue;
      }
      // each reference argument of its declared class, as complete() tests it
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
        const locked = lock !== null ? lockForCall(jvm, t, lock) : true;
        if (locked === false) {
          jvm.threads.later(t, inv);
          return;
        }
        if (locked !== true) {
          r = inv.onThrow ? inv.onThrow(locked) : new ThrowResult(locked);
          continue;
        }
        // its marker on top of every slot in use while it runs, as the TypeScript interpreter's callNative lays it;
        // the arguments held while the marker may need a collection, then in the native's own scope
        const mark = t.held.length;
        for (const a of inv.args) hold(t, a);
        let pushed: boolean;
        try {
          ensureRecord(jvm, m);
          pushed = pushGrowing(jvm, t, m, -1);
        } catch (e) {
          // no room for its record or its marker (OutOfMemoryError): the monitor it took is given back
          if (t.held.length > mark) t.held.length = mark;
          if (lock !== null) jvm.threads.monitorExit(t, lock);
          if (!(e instanceof JavaThrowable)) throw e;
          r = inv.onThrow ? inv.onThrow(e.obj) : new ThrowResult(e.obj);
          continue;
        }
        if (t.held.length > mark) t.held.length = mark;
        if (!pushed) {
          if (lock !== null) jvm.threads.monitorExit(t, lock);
          r = new ThrowResult(jvm.throwNew('java/lang/StackOverflowError').exception);
          continue;
        }
        // the continuation may keep what the native gives it across a later suspension: the thread holds it
        const onThrow = inv.onThrow;
        const done = unlocking(jvm, t, lock, runNative(jvm, t, m, inv.args, true, inv.library));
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
      if (m.intrinsic !== undefined && m.argSlots === inv.args.length && n.depth() < MAX_FRAMES) {
        // one slot per argument (no long or double), so the arguments are laid out as on an operand stack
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
      if (n.depth() >= MAX_FRAMES) {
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
      // a collection may make room for the method's code or its frame: the arguments are held until they are in it
      const mark = t.held.length;
      for (const a of inv.args) hold(t, a);
      let code: number;
      try {
        code = codeDuringRun(jvm, m);
      } catch (e) {
        if (t.held.length > mark) t.held.length = mark;
        if (!(e instanceof JavaThrowable)) throw e;
        r = thrown(e.obj);
        continue;
      }
      if (code === 0) {
        if (t.held.length > mark) t.held.length = mark;
        r = thrown(jvm.throwNew('java/lang/VerifyError', codeRejection(m) ?? `${m.nativeKey} has no code in the block`).exception);
        continue;
      }
      const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (inv.args[0] as JObject)) : null;
      const locked = lock !== null ? lockForCall(jvm, t, lock) : true;
      if (locked !== true) {
        if (t.held.length > mark) t.held.length = mark;
        if (locked === false) {
          jvm.threads.later(t, inv);
          return;
        }
        r = thrown(locked);
        continue;
      }
      let pushed: boolean;
      try {
        pushed = pushGrowing(jvm, t, m, -1);
      } catch (e) {
        if (t.held.length > mark) t.held.length = mark;
        if (lock !== null) jvm.threads.monitorExit(t, lock);
        if (!(e instanceof JavaThrowable)) throw e;
        r = thrown(e.obj);
        continue;
      }
      if (!pushed) {
        if (t.held.length > mark) t.held.length = mark;
        if (lock !== null) jvm.threads.monitorExit(t, lock);
        r = thrown(jvm.throwNew('java/lang/StackOverflowError').exception);
        continue;
      }
      // nothing below allocates: the arguments go from the Invoke into the frame's locals
      const base = nativeFrame(t, n.depth() - 1).base;
      let s = base;
      let k = 0;
      if (!m.isStatic) writeSlot(t, s++, 'L', inv.args[k++]!);
      for (const a of m.argTypes) {
        writeSlot(t, s, a, a === 'J' ? BigInt.asIntN(64, inv.args[k++] as bigint) : inv.args[k++]!);
        s += slotsOf(a);
      }
      if (t.held.length > mark) t.held.length = mark;
      setNativeFrameContinuation(t, (ret, e) => (e ? thrown(e) : inv.then(ret)));
      if (lock !== null) setNativeFrameLock(t, lock);
      return;
    }
    if (r instanceof ThrowResult) {
      if (STRESS) check(r.exception);
      throwIntoNative(jvm, t, r.exception);
      return;
    }
    if (r instanceof Suspend) {
      jvm.threads.suspend(t, r);
      return;
    }
    // a final value: the caller of the native whose chain this ends takes it
    const depth = n.depth();
    if (depth === 0) {
      t.state = 'terminated';
      return;
    }
    const f = nativeFrame(t, depth - 1);
    if (r !== undefined) {
      const desc = n.returns[depth - 1];
      if (desc === undefined) throw new Error(`no native call is pending at frame ${depth - 1} of thread #${t.id}`);
      // a long a native answers is taken to 64 bits, as a slot holds it
      writeSlot(t, f.sp, desc, desc === 'J' ? BigInt.asIntN(64, r as bigint) : r);
      setNativeSp(t, f.sp + slotsOf(desc));
    }
    setNativeFramePc(t, f.nextPc, f.nextPc);
    return;
  }
}

/** Throws `exc` on `t` from the top frame's pc (unwind), within the drive under way, if any. */
function throwIntoNative(jvm: Jvm, t: JThread, exc: JObject): void {
  unwind(jvm, t, exc, runs.get(t));
}

/**
 * Gives `t`, a thread the scheduler makes in the native mode, its frames in the block (createNativeThread); with no
 * room, a collection and one more try, then a try from the heap's reserve (a thread's stack is not Java's heap, and
 * the TypeScript interpreter's threads start whatever the heap holds), then OutOfMemoryError (a JavaThrowable).
 */
export function startNativeThread(jvm: Jvm, t: JThread): void {
  // only on a thread (store.ts atSafePoint false) is what JS code keeps held: outside every thread, no collection
  const onThread = !atSafePoint();
  // the stress mode collects as if the first try had found no room
  if (!(midWorkCollectionsForced() && onThread) && createNativeThread(jvm, t) !== null) return;
  if (onThread) collectNow();
  if (createNativeThread(jvm, t) !== null || createNativeThread(jvm, t, true) !== null) return;
  throw jvm.heap.outOfMemory();
}

/**
 * Runs the static method `m` of the virtual machine `jvm` (made with the C module, JvmOptions.native) in C, with
 * `args` as JValues of its argument types, on a thread of its own, for tests: the method's code is written into the
 * block (codeFor), the arguments into its first locals by descriptor, and its frame pushed as the run's entry frame
 * (THREAD_ENTRY_DEPTH); then the C loop runs it, again and again while it stops for the budget, the driver carrying
 * out between runs whatever the loop leaves to TypeScript, as for a thread the scheduler runs. It answers at
 * EXIT_RETURNED with the return value read by the method's return type; with an exception no handler took, as
 * EXIT_THROW_NEW (one the loop named: its kind and detail) or EXIT_THROW, its class and message read from the
 * exception object; at EXIT_BUDGET when `opts.budget` runs out; and with a NativeRejection, without running anything,
 * when the method's code fails the check codeFor makes. The thread is left with no frames and no exception. A thread
 * that would have to wait (a monitor another thread owns, a sleep, a native's promise, another thread's class
 * initialisation) throws an Error saying so, there being no scheduler to wait in, and so does any exit the C loop
 * should never give (EXIT_UNSUPPORTED names the opcode and its pc).
 */
export function executeMethodNative(jvm: Jvm, native: NativeModule, m: JMethod, args: readonly JValue[], opts: NativeRunOptions = {}): NativeOutcome | NativeRejection {
  if (!m.isStatic) throw new Error(`executeMethodNative runs static methods only, not ${m.nativeKey}`);
  if (jvm.tables?.native !== native) throw new Error('executeMethodNative runs a method of a Jvm made with this module');
  const own = opts.thread === undefined;
  let t: JThread;
  if (opts.thread !== undefined) {
    t = opts.thread;
  } else {
    t = new JThread(nextThreadId++, null);
    if (createNativeThread(jvm, t) === null) throw new Error('no room in the heap for a native thread');
  }
  const n = t.native;
  if (n === null || !n.live || n.depth() !== 0) throw new Error(`thread #${t.id} has no frames in the block or is running some`);
  const running = helpersOf(jvm);
  running.add(t);
  const previous = jvm.currentThread;
  jvm.currentThread = t;
  const holder = setHolder(t);
  const held = t.held.length;
  try {
    return runMethod(jvm, t, m, args, opts);
  } finally {
    setHolder(holder);
    jvm.currentThread = previous;
    if (n.live) {
      while (n.depth() > 0) popNativeFrame(t);
      setPending(t, 0);
      U32[(n.at + THREAD_ENTRY_DEPTH) >>> 2] = 0;
    }
    t.scopes.length = 0;
    t.held.length = Math.min(t.held.length, held);
    running.delete(t);
    n.returns.length = 0;
    if (own) n.finish();
  }
}

function runMethod(jvm: Jvm, t: JThread, m: JMethod, args: readonly JValue[], opts: NativeRunOptions): NativeOutcome | NativeRejection {
  const code = m.code;
  if (code === null) throw new Error(`${m.nativeKey} has no code`);
  // verified before its code is written, as every other way in is (a refusal or a load it waits for throws here)
  if (m.verdict !== true) verified(jvm, m);
  if (codeFor(m) === 0) {
    const reason = codeRejection(m);
    if (reason !== undefined) return { exit: 'rejected', reason };
    throw new Error(`${m.nativeKey} has no code in the block`);
  }
  const slots = Math.max(code.maxLocals, m.argSlots) + code.maxStack;
  for (;;) {
    const pushed = pushNativeFrame(t, m, 0);
    if (pushed === 'pushed') break;
    if (pushed === 'overflow' || growNativeThread(t, slots, 1) !== 'grown') throw new Error(`no room on thread #${t.id} for ${m.nativeKey}`);
  }
  let at = 0;
  m.argTypes.forEach((desc, i) => {
    writeSlot(t, at, desc, args[i]!);
    at += slotsOf(desc);
  });
  const n = t.native!;
  if (m.isSynchronized) {
    const lock = jvm.mirror(m.cls);
    if (!jvm.threads.monitorEnter(t, lock)) throw new Error(`the test driver cannot wait for the monitor of ${m.nativeKey}`);
    setNativeFrameLock(t, lock);
  }
  const run: Run = { entry: n.depth(), left: opts.budget ?? Infinity, slice: opts.slice ?? 1_000_000, local: true, outcome: null, named: null, observe: opts.observe };
  const reason = drive(jvm, t, run);
  if (run.outcome !== null) return { ...run.outcome, budgetLeft: run.left };
  if (reason === 'budget' && run.left <= 0) return { exit: EXIT_BUDGET, exitA: 0, exitB: 0, pc: nativeRecord(t).pc, budgetLeft: 0 };
  throw new Error(`the test driver cannot wait: thread #${t.id} is ${t.state}`);
}

/**
 * codeFor for a method a running thread calls: no room for its tables is a collection and one more try, then
 * OutOfMemoryError (a JavaThrowable).
 */
function codeDuringRun(jvm: Jvm, m: JMethod): number {
  return withTableRoom(jvm, () => codeFor(m));
}

/** Runs `fn`, which allocates tables; on NoRoomForTables, a collection and one more try, then OutOfMemoryError. */
function withTableRoom<T>(jvm: Jvm, fn: () => T): T {
  try {
    return withTableRetry(STRESS && jvm.onLoop, fn);
  } catch (e) {
    if (e instanceof NoRoomForTables) throw jvm.heap.outOfMemory();
    throw e;
  }
}

/** Tests and diagnostics: the methods given a record by the driver, by kind (a native, or bytecode). */
export const loneMethods = { natives: 0, bytecode: 0 };

/**
 * Gives `m` a record of `jvm`'s when it has none (a method made while Java runs: tables.ts tableLoneMethod), so that a
 * frame on a thread in the block can name it.
 */
function ensureRecord(jvm: Jvm, m: JMethod): void {
  if (m.id !== 0) return;
  withTableRoom(jvm, () => tableLoneMethod(jvm.tables!, m));
  if (m.isNative) loneMethods.natives++;
  else loneMethods.bytecode++;
}

/**
 * An exception from the driver's work at the top frame's pc: a PendingThrow is made into an exception object (its
 * stack trace read from the block's frames), and it or a JavaThrowable's object is unwound (unwind). A LoadPending (Java code must load a class or link a constant first) runs its work on the thread, the
 * instruction to run again after it, as the TypeScript interpreter's caught does. Anything else propagates.
 */
function raise(jvm: Jvm, t: JThread, e: unknown): void {
  t.quiet = 0;
  if (e instanceof PendingThrow) {
    let exc: JObject;
    t.quiet++;
    try {
      exc = jvm.throwNew(e.cls, e.message).exception;
    } finally {
      t.quiet--;
    }
    throwIntoNative(jvm, t, exc);
    return;
  }
  if (e instanceof JavaThrowable) {
    throwIntoNative(jvm, t, e.obj);
    return;
  }
  if (e instanceof LoadPending) {
    const pc = nativeFrame(t, t.native!.depth() - 1).pc;
    setNativeFramePc(t, pc, pc);
    completeNative(jvm, t, andThen(e.work, () => undefined));
    return;
  }
  throw e;
}

/** The method of method id `id`; throws when it is not one of `jvm`'s with a live record. */
function methodOf(jvm: Jvm, id: number): JMethod {
  const m = jvm.tables?.methodById(id);
  if (m === undefined) throw new Error(`method id ${id} is not one of this virtual machine's`);
  return m;
}

/**
 * The method of `t`'s top frame, which the loop ran (its record live when it entered the frame): JvmTables.methodOfLoop,
 * without reading the record again.
 */
function topMethod(jvm: Jvm, t: JThread): JMethod {
  const id = U32[(nativeTopFrame(t) + FRAME_METHOD) >>> 2]!;
  const m = jvm.tables?.methodOfLoop(id);
  if (m === undefined) throw new Error(`method id ${id} is not one of this virtual machine's`);
  return m;
}

/**
 * The first of `args` (an Invoke's arguments for `m`, one a parameter, the receiver first) that `m`'s descriptor types
 * as a reference and that is neither null nor an object (isObject), or 0 when there is none. Reads only.
 */
function forgedArgument(m: JMethod, args: readonly JValue[]): number {
  let k = 0;
  if (!m.isStatic) {
    const v = args[k++];
    if (typeof v === 'number' && v !== 0 && !isObject(v)) return v;
  }
  for (const a of m.argTypes) {
    const v = args[k++];
    if (kindOf(a) === KIND_REF && typeof v === 'number' && v !== 0 && !isObject(v)) return v;
  }
  return 0;
}

/**
 * The first value of the slots `refs` lists (from slot `base` of `t`'s values area) that is not null and not an object
 * (isObject), or 0 when every one is null or an object. Reads only; allocates nothing.
 */
function forgedReference(t: JThread, refs: Int32Array, base: number): number {
  const u32 = U32;
  const values = u32[(t.native!.at + THREAD_VALUES) >>> 2]! + base * SLOT_BYTES;
  for (let i = 0; i < refs.length; i++) {
    const v = u32[(values + refs[i]! * SLOT_BYTES) >>> 2]!;
    if (v !== 0 && !isObject(v)) return v;
  }
  return 0;
}

/** The VerifyError for `m` given `v`, which is no object, as a reference. */
function forged(m: JMethod, v: number): PendingThrow {
  return new PendingThrow('java/lang/VerifyError', `${externalName(m.cls.name)}.${m.name}${m.desc} given ${v | 0} as a reference, which is no object`);
}

/**
 * The rule at every call the driver makes for a thread on the C loop (callExit's forms, callFromExit, callMethod):
 * before anything of the call is done, each of the call's slots from `base` that `m`'s descriptor types as a reference
 * (the receiver included; referenceSlots) must be null or an object (isObject), or the call throws VerifyError from
 * the calling instruction, the callee never run. The loop tests a reference only where C itself reads through it (a
 * receiver whose class selects the method), and the code check knows no types, so a title can present an int, or the
 * middle of an object, where a native or an intrinsic would read and write an object's words.
 */
function checkReferences(t: JThread, m: JMethod, refs: Int32Array, base: number): void {
  if (refs.length === 0) return;
  const v = forgedReference(t, refs, base);
  if (v !== 0) throw forged(m, v);
}

/**
 * An exception object as class and message; one that is not a live object (code that forged a reference threw it) is
 * named so, and an object with no detailMessage field has no message.
 */
function describeObject(jvm: Jvm, o: number): NativeException {
  if (!isObject(o)) return { cls: `not an object (${o})`, message: null };
  const c = classOf(o as JObject);
  // code that forges references may throw an object that is no Throwable
  const field = c.findField('detailMessage', 'Ljava/lang/String;');
  return { cls: c.name, message: field && !field.isStatic ? jvm.heap.jsString(jvm.getField(o as JObject, 'detailMessage', 'Ljava/lang/String;') as JObject | null) : null };
}

/**
 * The exception an EXIT_THROW_NEW names, with the message the TypeScript interpreter gives the same exception (built
 * here from the exit's details and the operand stack, which the loop leaves as it was before the instruction).
 */
function throwNewException(jvm: Jvm, t: JThread, kind: number, detail: number): NativeException {
  const name = (id: number): string => externalName(classForId(id)?.name ?? `class id ${id}`);
  switch (kind) {
    case THROW_NEW_ARITHMETIC:
      return { cls: 'java/lang/ArithmeticException', message: '/ by zero' };
    case THROW_NEW_NULL_POINTER:
      return { cls: 'java/lang/NullPointerException', message: null };
    case THROW_NEW_ARRAY_INDEX:
      return { cls: 'java/lang/ArrayIndexOutOfBoundsException', message: String(detail | 0) };
    case THROW_NEW_NEGATIVE_ARRAY_SIZE:
      return { cls: 'java/lang/NegativeArraySizeException', message: null };
    case THROW_NEW_CLASS_CAST: {
      const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
      const o = U32[slotAddress(t, sp - 1) >>> 2]!;
      return { cls: 'java/lang/ClassCastException', message: `${name(U32[o >>> 2]!)} cannot be cast to ${name(detail)}` };
    }
    case THROW_NEW_ARRAY_STORE:
      return { cls: 'java/lang/ArrayStoreException', message: name(detail) };
    case THROW_NEW_STACK_OVERFLOW:
      return { cls: 'java/lang/StackOverflowError', message: null };
    case THROW_NEW_INCOMPATIBLE_CLASS_CHANGE: {
      // invokeinterface on a receiver whose class does not implement the method's interface
      const resolved = methodOf(jvm, detail);
      const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
      const o = U32[slotAddress(t, sp - resolved.argSlots) >>> 2]!;
      return { cls: 'java/lang/IncompatibleClassChangeError', message: `Class ${name(U32[o >>> 2]!)} does not implement the requested interface ${externalName(resolved.cls.name)}` };
    }
    case THROW_NEW_VERIFY:
      return { cls: 'java/lang/VerifyError', message: `a value used as what it is not (${detail | 0})` };
    case THROW_NEW_WRONG_RETURN: {
      // the return instruction as the class file has it, at the frame's pc
      const f = nativeFrame(t, t.native!.depth() - 1);
      const m = methodOf(jvm, f.method);
      const op = m.code!.code[f.pc]!;
      const want = returnOpcode(m.desc)!;
      return { cls: 'java/lang/VerifyError', message: `${externalName(m.cls.name)}.${m.name}${m.desc} returns the wrong kind: ${RETURN_NAMES[op - 0xac]}, where its descriptor returns by ${RETURN_NAMES[want - 0xac]}` };
    }
    default:
      throw new Error(`fatal: the C loop named exception kind ${kind}, which this driver does not make`);
  }
}

// --- loop hooks ----------------------------------------------------------------------------------------------------

/**
 * EXIT_HOOK at `pc` of the top frame: runs the loop hook there (natives/intrinsics) as the TypeScript interpreter
 * runs it, over the frame's locals as an array of their own: the method's parameters by their descriptors (the
 * receiver first; a long's or a double's second slot null), the locals the hook names as references (LoopHook.refs)
 * as references, 0 as null, and every other local as an int. The locals the hook changed are written back, and the
 * frame goes on at the pc it answers, or at the goto's target when it declines. The parameters' references, which the
 * method's caller chose, are checked first (checkReferences); the named locals are checked by the hook's guard
 * (guardedHook), which declines unless each is null or a live object of its class, so that a value no Java code of the
 * class library could have put there (an int, the middle of an object, an array of another kind) is never read through.
 */
function runHook(jvm: Jvm, t: JThread, pc: number): void {
  const m = topMethod(jvm, t);
  const hook = m.loopHooks?.get(pc);
  if (hook === undefined) throw new Error(`fatal: no loop hook at pc ${pc} of ${m.nativeKey}`);
  const base = U32[(nativeTopFrame(t) + FRAME_BASE) >>> 2]!;
  // the receiver and the reference parameters, which the method's caller chose: each null or an object, or VerifyError
  // from the goto (the hook never runs)
  checkReferences(t, m, referenceSlotsOf(m), base);
  const descs = hookLocalDescs(m, hook);
  const count = descs.length;
  const locals: JValue[] = [];
  for (let i = 0; i < count; i++) {
    const d = descs[i]!;
    locals.push(d === null ? null : readSlot(t, base + i, d));
  }
  const before = locals.slice();
  t.quiet++;
  let next;
  try {
    next = hook.fn(jvm, t, m, locals);
  } finally {
    t.quiet--;
  }
  // a reference local the hook changed must be of its declared class (the checked return path), or VerifyError from
  // the goto with nothing written back
  if (jvm.verify !== 'off') {
    for (let i = 0; i < count; i++) {
      const d = descs[i]!;
      if (d === null || Object.is(locals[i], before[i])) continue;
      const wrong = wrongHookLocal(jvm, m, i, d, locals[i]);
      if (wrong !== null) throw new PendingThrow('java/lang/VerifyError', wrong);
    }
  }
  for (let i = 0; i < count; i++) {
    const d = descs[i]!;
    if (d !== null && !Object.is(locals[i], before[i])) writeSlot(t, base + i, d, locals[i]!);
  }
  const bytes = m.code!.code;
  const to = next === DECLINE ? pc + ((((bytes[pc + 1]! << 8) | bytes[pc + 2]!) << 16) >> 16) : next;
  setNativeFramePc(t, to, to);
}

// --- calls ---------------------------------------------------------------------------------------------------------

const slotsOf = (desc: string): number => (desc === 'J' || desc === 'D' ? 2 : 1);

/** The arguments of a call of `m` whose arguments begin at slot `base` of `t`, one JValue each (the receiver first). */
function argumentsAt(t: JThread, m: JMethod, base: number): JValue[] {
  const out: JValue[] = [];
  let s = base;
  if (!m.isStatic) out.push(readSlot(t, s++, 'L'));
  for (const a of m.argTypes) {
    out.push(readSlot(t, s, a));
    s += slotsOf(a);
  }
  return out;
}

/** The array an intrinsic called from bytecode reads its arguments from, reused (an intrinsic runs no Java code). */
const intrinsicStack: JValue[] = [];

/**
 * The arguments of a call of `m` from slot `base` of `t` as an operand stack holds them, in intrinsicStack: one entry
 * per slot, a long's or a double's second null.
 */
function stackAt(t: JThread, m: JMethod, base: number): JValue[] {
  const out = intrinsicStack;
  out.length = 0;
  let s = base;
  if (!m.isStatic) out.push(readSlot(t, s++, 'L'));
  for (const a of m.argTypes) {
    out.push(readSlot(t, s, a));
    if (slotsOf(a) === 2) out.push(null);
    s += slotsOf(a);
  }
  return out;
}

/**
 * Pushes a frame for `m` on `t`, growing the thread's areas when it must: with its locals at the arguments' base
 * `argsBase` (a call from bytecode), or on top of every slot in use (`argsBase` -1: a call a native made). False at a
 * limit (StackOverflowError); with no room to grow, a collection and one more try, then OutOfMemoryError.
 */
function pushGrowing(jvm: Jvm, t: JThread, m: JMethod, argsBase: number): boolean {
  let collected = false;
  for (;;) {
    const r = argsBase < 0 ? pushNativeFrameOnTop(t, m) : pushNativeFrame(t, m, argsBase);
    if (r === 'pushed') return true;
    if (r === 'overflow') return false;
    // the stress mode collects wherever the thread grows, as if it had found no room
    if (midWorkCollectionsForced() && !collected) {
      collectNow();
      collected = true;
    }
    const depth = t.native!.depth();
    const top = depth === 0 ? 0 : nativeFrame(t, depth - 1).end;
    const frame = m.isNative || m.code === null ? 0 : Math.max(m.code.maxLocals, m.argSlots) + m.code.maxStack;
    const grown = growNativeThread(t, (argsBase < 0 ? top : argsBase) + frame, depth + 1);
    if (grown === 'overflow') return false;
    if (grown === 'no-room') {
      if (collected) throw jvm.heap.outOfMemory();
      collectNow();
      collected = true;
    }
  }
}

/** Whether `m` has a live record, so that its frame can be in the block. */
function hasRecord(m: JMethod): boolean {
  if (m.id === 0) return false;
  const rec = methodRecordAt(m.id);
  return rec !== 0 && (U32[(rec + METHOD_FLAGS) >>> 2]! & METHOD_IS_LIVE) !== 0;
}

/** The kinds of a value in a slot, as a call reads its arguments and writes its result. */
const KIND_INT = 0;
const KIND_FLOAT = 1;
const KIND_LONG = 2;
const KIND_DOUBLE = 3;
const KIND_REF = 4;
const KIND_VOID = 5;

/** A descriptor's kind of slot value. */
function kindOf(desc: string): number {
  switch (desc.charCodeAt(0)) {
    case 0x4a: // J
      return KIND_LONG;
    case 0x44: // D
      return KIND_DOUBLE;
    case 0x46: // F
      return KIND_FLOAT;
    case 0x4c: // L
    case 0x5b: // [
      return KIND_REF;
    case 0x56: // V
      return KIND_VOID;
    default:
      return KIND_INT;
  }
}

/** What a call from bytecode needs of a method, made once per method and kept on it (callInfoOf). */
interface CallInfo {
  /** Each argument's kind, the receiver first. */
  readonly kinds: readonly number[];
  /** The return value's kind (KIND_VOID for none). */
  readonly ret: number;
  /** The slots the return value takes. */
  readonly retSlots: number;
  /** The result slots of the method's record (METHOD_SHAPE >>> 16), which a marker frame of a native carries. */
  readonly recordResultSlots: number;
  /** The argument slots its descriptor types as references (referenceSlots). */
  readonly refs: Int32Array;
}

/**
 * The slots, counted from the arguments' base, of the arguments `m`'s descriptor types as references: the receiver
 * (slot 0) of an instance method, then each `L…;` or array parameter's, a long or a double taking two slots.
 */
function referenceSlots(m: JMethod): Int32Array {
  const at: number[] = [];
  let s = 0;
  if (!m.isStatic) at.push(s++);
  for (const a of m.argTypes) {
    if (kindOf(a) === KIND_REF) at.push(s);
    s += slotsOf(a);
  }
  return at.length === 0 ? NO_REFS : Int32Array.from(at);
}

/** No reference slots, shared. */
const NO_REFS = new Int32Array(0);

/** `m`'s reference slots, kept on its CallInfo when it has a record (callInfoOf), else made for this call. */
function referenceSlotsOf(m: JMethod): Int32Array {
  const known = m.loopCall as CallInfo | undefined;
  if (known !== undefined) return known.refs;
  return hasRecord(m) ? callInfoOf(m).refs : referenceSlots(m);
}

/**
 * `m`'s CallInfo (`m` has a live record), kept on the method itself (JMethod.loopCall): it is collected with the
 * method, and a method that takes over a dead method's id makes its own.
 */
function callInfoOf(m: JMethod): CallInfo {
  const known = m.loopCall as CallInfo | undefined;
  if (known !== undefined) return known;
  const kinds: number[] = [];
  if (!m.isStatic) kinds.push(KIND_REF);
  for (const a of m.argTypes) kinds.push(kindOf(a));
  const ret = kindOf(m.returnType);
  const info: CallInfo = {
    kinds,
    ret,
    retSlots: ret === KIND_VOID ? 0 : ret === KIND_LONG || ret === KIND_DOUBLE ? 2 : 1,
    recordResultSlots: U32[(methodRecordAt(m.id) + METHOD_SHAPE) >>> 2]! >>> 16,
    refs: referenceSlots(m),
  };
  m.loopCall = info;
  return info;
}

/** The value of kind `kind` in the slot at address `a`, as readSlot reads it. */
function slotValue(kind: number, a: number): JValue {
  switch (kind) {
    case KIND_INT:
      return I32[a >>> 2]!;
    case KIND_REF: {
      const r = U32[a >>> 2]!;
      return r === 0 ? null : (r as Ref);
    }
    case KIND_LONG:
      return I64[a >>> 3]!;
    case KIND_DOUBLE:
      return F64[a >>> 3]!;
    default:
      return F32[a >>> 2]!;
  }
}

/** Writes `v` of kind `kind` into the slot at address `a`, as writeSlot writes it (a long taken to 64 bits). */
function setSlotValue(kind: number, a: number, v: JValue): void {
  switch (kind) {
    case KIND_INT:
      I32[a >>> 2] = v as number;
      break;
    case KIND_REF:
      U32[a >>> 2] = v === null ? 0 : (v as number);
      break;
    case KIND_LONG:
      I64[a >>> 3] = BigInt.asIntN(64, v as bigint);
      return;
    case KIND_DOUBLE:
      F64[a >>> 3] = v as number;
      return;
    default:
      F32[a >>> 2] = v as number;
  }
  U32[(a + SLOT_HIGH) >>> 2] = 0;
}

/**
 * EXIT_CALL: the call at the top frame's pc, of the method the loop selected (`exitA`, 0 for none) through the one it
 * resolved (`exitB`). An intrinsic, or a native that is not synchronized, the loop selected is called here straight
 * from the thread's records with what callInfoOf keeps of it (callIntrinsic, callNativeFromLoop); callFromExit takes
 * every other call. Every form checks the call's references first (checkReferences): here, in nativeAtMarker, or in
 * callFromExit and callMethod.
 */
function callExit(jvm: Jvm, t: JThread): void {
  const n = t.native!;
  const at = n.at;
  const u32 = U32;
  const selected = u32[(at + THREAD_EXIT_A) >>> 2]!;
  const depth = u32[(at + THREAD_DEPTH) >>> 2]!;
  const f = u32[(at + THREAD_FRAMES) >>> 2]! + (depth - 1) * FRAME_RECORD_BYTES;
  if ((u32[(f + FRAME_FLAGS) >>> 2]! & FRAME_MARKER) !== 0) {
    nativeAtMarker(jvm, t, selected, depth, f);
    return;
  }
  const pc = u32[(at + THREAD_PC) >>> 2]!;
  const m = selected === 0 ? undefined : n.tables.methodOfLoop(selected);
  if (m === undefined || depth >= MAX_FRAMES || (m.intrinsic === undefined && !m.isNative)) {
    callFromExit(jvm, t, pc, selected, u32[(at + THREAD_EXIT_B) >>> 2]!);
    return;
  }
  // the loop leaves the instruction after the call in the caller's record
  const next = u32[(f + FRAME_NEXT_PC) >>> 2]!;
  const argsBase = u32[(at + THREAD_SP) >>> 2]! - m.argSlots;
  if (!(argsBase >= u32[(f + FRAME_BASE) >>> 2]! && argsBase + m.argSlots <= u32[(f + FRAME_END) >>> 2]!)) {
    throw new RangeError(`the arguments at ${argsBase} are outside the top frame`);
  }
  // the caller still at the call (its pc and sp as the loop left them): VerifyError is thrown from it
  checkReferences(t, m, callInfoOf(m).refs, argsBase);
  if (m.intrinsic !== undefined) callIntrinsic(jvm, t, m, f, argsBase, pc, next);
  else if (m.isSynchronized) callNative(jvm, t, m, argsBase, pc, next);
  else callNativeFromLoop(jvm, t, m, f, argsBase, pc, next);
}

/**
 * An intrinsic `m` called by bytecode from the frame record at `f`, its arguments from slot `argsBase`, laid out as an
 * operand stack holds them (a long's or a double's second entry null); its value goes onto the caller's stack and the
 * caller goes on at `next`. One that declines is called as a method (callMethod).
 */
function callIntrinsic(jvm: Jvm, t: JThread, m: JMethod, f: number, argsBase: number, pc: number, next: number): void {
  const info = callInfoOf(m);
  const kinds = info.kinds;
  const stack = intrinsicStack;
  let a = U32[(t.native!.at + THREAD_VALUES) >>> 2]! + argsBase * SLOT_BYTES;
  let k = 0;
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i]!;
    stack[k++] = slotValue(kind, a);
    if (kind === KIND_LONG || kind === KIND_DOUBLE) {
      stack[k++] = null;
      a += 2 * SLOT_BYTES;
    } else a += SLOT_BYTES;
  }
  stack.length = k;
  t.quiet++;
  let v;
  try {
    v = m.intrinsic!(jvm, t, m, stack, 0);
  } finally {
    t.quiet--;
  }
  if (v === DECLINE) {
    callMethod(jvm, t, m, pc, next, true);
    return;
  }
  if (STRESS) checkResult(m, v);
  const wrong = wrongReturn(jvm, m, v);
  if (wrong !== null) throw new PendingThrow('java/lang/VerifyError', wrong);
  // through the views as they are now: the intrinsic may have allocated, and the block grown
  const top = v === undefined ? argsBase : argsBase + info.retSlots;
  if (top > U32[(f + FRAME_END) >>> 2]!) throw new RangeError(`sp ${top} outside the top frame`);
  const at = t.native!.at;
  if (v !== undefined) setSlotValue(info.ret, U32[(at + THREAD_VALUES) >>> 2]! + argsBase * SLOT_BYTES, v);
  U32[(f + FRAME_SP) >>> 2] = top;
  U32[(f + FRAME_PC) >>> 2] = next;
  U32[(f + FRAME_NEXT_PC) >>> 2] = next;
  U32[(at + THREAD_SP) >>> 2] = top;
  U32[(at + THREAD_PC) >>> 2] = next;
}

/**
 * A native `m` that is not synchronized, called by bytecode from the frame record at `f`, its arguments from slot
 * `argsBase`: as callNative calls it (its marker frame on top while it runs, what it allocates held until its result
 * is final), with the arguments read straight from the slots and a value it answers at once written straight onto
 * the caller's stack. A native of more than five arguments, or one whose marker needs the thread's frames area grown,
 * goes through callNative; any result but a value goes on as callNative's does (completeNative).
 */
function callNativeFromLoop(jvm: Jvm, t: JThread, m: JMethod, f: number, argsBase: number, pc: number, next: number): void {
  const info = callInfoOf(m);
  const kinds = info.kinds;
  const fn = nativeOf(jvm, m);
  const n = t.native!;
  const count = kinds.length;
  if (fn === undefined || count > 5) {
    callNative(jvm, t, m, argsBase, pc, next);
    return;
  }
  const at = n.at;
  // the caller's pc and next pc before the marker goes on, as callNative stores them
  let u32 = U32;
  u32[(f + FRAME_PC) >>> 2] = pc;
  u32[(f + FRAME_NEXT_PC) >>> 2] = next;
  u32[(at + THREAD_PC) >>> 2] = pc;
  // the return descriptor at the caller's index before the marker goes on, as callNative records it
  n.returns[u32[(at + THREAD_DEPTH) >>> 2]! - 1] = m.returnType;
  if (!pushNativeMarker(n, m, argsBase, info.recordResultSlots)) {
    callNative(jvm, t, m, argsBase, pc, next);
    return;
  }
  let a = u32[(at + THREAD_VALUES) >>> 2]! + argsBase * SLOT_BYTES;
  // the arguments, read after the marker is on (it writes no slot): none of this allocates
  let a0: JValue = null, a1: JValue = null, a2: JValue = null, a3: JValue = null, a4: JValue = null;
  for (let i = 0; i < count; i++) {
    const kind = kinds[i]!;
    const v = slotValue(kind, a);
    a += kind === KIND_LONG || kind === KIND_DOUBLE ? 2 * SLOT_BYTES : SLOT_BYTES;
    if (i === 0) a0 = v;
    else if (i === 1) a1 = v;
    else if (i === 2) a2 = v;
    else if (i === 3) a3 = v;
    else a4 = v;
  }
  const depth = u32[(at + THREAD_DEPTH) >>> 2]!;
  const held = t.held;
  const mark = held.length;
  let r: NativeResult;
  try {
    const ctx = { jvm, thread: t, method: m };
    switch (count) {
      case 0: r = fn(ctx); break;
      case 1: r = fn(ctx, a0); break;
      case 2: r = fn(ctx, a0, a1); break;
      case 3: r = fn(ctx, a0, a1, a2); break;
      case 4: r = fn(ctx, a0, a1, a2, a3); break;
      default: r = fn(ctx, a0, a1, a2, a3, a4);
    }
  } catch (e) {
    // a JS error stops the runtime; the marker stays so the fault's stack shows the native
    if (!(e instanceof JavaThrowable)) throw e;
    r = new ThrowResult(e.obj);
  }
  r = checkedReturn(jvm, m, r);
  // the native may have allocated, and the block grown: the views as they are now
  u32 = U32;
  if (n.live && u32[(at + THREAD_DEPTH) >>> 2] === depth) {
    if (typeof r !== 'object' || r === null) {
      // a value, final: the marker popped, the value onto the caller's stack (the views as they are now) and the
      // caller on at its next pc, as popNativeFrame and completeNative leave them
      if (STRESS) checkResult(m, r);
      if (held.length > mark) held.length = mark;
      if (t.state === 'suspended-native') t.state = 'runnable';
      const caller = u32[(at + THREAD_FRAMES) >>> 2]! + (depth - 2) * FRAME_RECORD_BYTES;
      const sp = u32[(caller + FRAME_SP) >>> 2]!;
      let top = sp;
      if (r !== undefined) {
        top = sp + info.retSlots;
        if (top > u32[(caller + FRAME_END) >>> 2]!) throw new RangeError(`sp ${top} outside the top frame`);
        setSlotValue(info.ret, u32[(at + THREAD_VALUES) >>> 2]! + sp * SLOT_BYTES, r);
        u32[(caller + FRAME_SP) >>> 2] = top;
      }
      const nextPc = u32[(caller + FRAME_NEXT_PC) >>> 2]!;
      u32[(caller + FRAME_PC) >>> 2] = nextPc;
      u32[(at + THREAD_DEPTH) >>> 2] = depth - 1;
      if (n.continuations.length >= depth) n.continuations.length = depth - 1;
      u32[(at + THREAD_PC) >>> 2] = nextPc;
      u32[(at + THREAD_SP) >>> 2] = top;
      u32[(at + THREAD_BASE) >>> 2] = u32[(caller + FRAME_BASE) >>> 2]!;
      return;
    }
    popNativeFrame(t);
  }
  if (typeof r !== 'object' || r === null) {
    if (STRESS) checkResult(m, r);
    if (held.length > mark) held.length = mark;
    completeNative(jvm, t, r);
    return;
  }
  completeNative(jvm, t, nativeResult(jvm, t, m, r, mark));
}

/** Scratch words a native's value is taken to bits through, for bdj_native_done. */
const scratch = new ArrayBuffer(8);
const scratchU32 = new Uint32Array(scratch);
const scratchF32 = new Float32Array(scratch);
const scratchF64 = new Float64Array(scratch);
const scratchI64 = new BigInt64Array(scratch);

/**
 * EXIT_CALL with a native's marker frame on top (at `marker`, the thread `depth` frames deep), pushed by the loop for
 * the native it selected (`id`): the native run as callNativeFromLoop runs it, its arguments read from the caller's
 * slots from its sp, and a value it answers at once handed to the C module (bdj_native_done), which pops the marker,
 * writes the value onto the caller's stack and moves the caller on, the words callNativeFromLoop writes. A native of
 * more than five arguments, or one not registered, runs as callNative runs it; any result but a value goes on as
 * callNative's does (completeNative). Should TypeScript take the method for one the loop does not push a marker for,
 * the marker is taken off and the call is made from its instruction (callExit).
 */
function nativeAtMarker(jvm: Jvm, t: JThread, id: number, depth: number, marker: number): void {
  const n = t.native!;
  const at = n.at;
  const m = n.tables.methodOfLoop(id);
  const caller = marker - FRAME_RECORD_BYTES;
  const argsBase = U32[(caller + FRAME_SP) >>> 2]!;
  if (m === undefined) throw new Error(`method id ${id} is not one of this virtual machine's`);
  if (depth < 2 || U32[(marker + FRAME_METHOD) >>> 2] !== id) throw new Error(`fatal: thread #${t.id}'s marker frame does not name the method the loop called`);
  if (!m.isNative || m.intrinsic !== undefined || m.isSynchronized) {
    leaveMarker(t, argsBase + m.argSlots);
    callExit(jvm, t);
    return;
  }
  const info = callInfoOf(m);
  if (info.refs.length !== 0) {
    const v = forgedReference(t, info.refs, argsBase);
    if (v !== 0) {
      // the marker off, the caller at its call with the arguments on its stack: VerifyError is thrown from there
      leaveMarker(t, argsBase + m.argSlots);
      throw forged(m, v);
    }
  }
  const kinds = info.kinds;
  const count = kinds.length;
  const fn = nativeOf(jvm, m);
  if (fn === undefined || count > 5) {
    leaveMarker(t, argsBase + m.argSlots);
    callNative(jvm, t, m, argsBase, U32[(caller + FRAME_PC) >>> 2]!, U32[(caller + FRAME_NEXT_PC) >>> 2]!);
    return;
  }
  // the return descriptor at the caller's index, and no continuation at the marker's, as pushNativeMarker leaves them
  n.returns[depth - 2] = m.returnType;
  if (n.continuations.length > depth - 1) n.continuations[depth - 1] = undefined;
  let a = U32[(at + THREAD_VALUES) >>> 2]! + argsBase * SLOT_BYTES;
  // the arguments, in the caller's slots below the marker: none of this allocates
  let a0: JValue = null, a1: JValue = null, a2: JValue = null, a3: JValue = null, a4: JValue = null;
  for (let i = 0; i < count; i++) {
    const kind = kinds[i]!;
    const v = slotValue(kind, a);
    a += kind === KIND_LONG || kind === KIND_DOUBLE ? 2 * SLOT_BYTES : SLOT_BYTES;
    if (i === 0) a0 = v;
    else if (i === 1) a1 = v;
    else if (i === 2) a2 = v;
    else if (i === 3) a3 = v;
    else a4 = v;
  }
  const held = t.held;
  const mark = held.length;
  let r: NativeResult;
  try {
    const ctx = { jvm, thread: t, method: m };
    switch (count) {
      case 0: r = fn(ctx); break;
      case 1: r = fn(ctx, a0); break;
      case 2: r = fn(ctx, a0, a1); break;
      case 3: r = fn(ctx, a0, a1, a2); break;
      case 4: r = fn(ctx, a0, a1, a2, a3); break;
      default: r = fn(ctx, a0, a1, a2, a3, a4);
    }
  } catch (e) {
    // a JS error stops the runtime; the marker stays so the fault's stack shows the native
    if (!(e instanceof JavaThrowable)) throw e;
    r = new ThrowResult(e.obj);
  }
  // only a reference can be of the wrong class (wrongReturn passes every other kind)
  if (info.ret === KIND_REF) r = checkedReturn(jvm, m, r);
  if (n.live && U32[(at + THREAD_DEPTH) >>> 2] === depth) {
    if (typeof r !== 'object' || r === null) {
      if (STRESS) checkResult(m, r);
      if (held.length > mark) held.length = mark;
      if (t.state === 'suspended-native') t.state = 'runnable';
      // the value as bits, and nothing between here and the C module's write that can allocate
      let slots = 0, lo = 0, hi = 0;
      if (r !== undefined) {
        switch (info.ret) {
          case KIND_INT:
            slots = 1;
            lo = r as number;
            break;
          case KIND_REF:
            slots = 1;
            lo = r === null ? 0 : (r as number);
            break;
          case KIND_FLOAT:
            slots = 1;
            scratchF32[0] = r as number;
            lo = scratchU32[0]!;
            break;
          case KIND_LONG:
            slots = 2;
            scratchI64[0] = r as bigint;
            lo = scratchU32[0]!;
            hi = scratchU32[1]!;
            break;
          case KIND_DOUBLE:
            slots = 2;
            scratchF64[0] = r as number;
            lo = scratchU32[0]!;
            hi = scratchU32[1]!;
            break;
        }
      }
      if (n.continuations.length >= depth) n.continuations.length = depth - 1;
      if (n.tables.native.nativeDone(at, slots, lo, hi) !== 0) {
        throw new Error(`fatal: thread #${t.id}'s records are no native's marker over its caller: the BD-J heap or the thread's records are corrupt`);
      }
      return;
    }
    popNativeFrame(t);
  }
  if (typeof r !== 'object' || r === null) {
    if (STRESS) checkResult(m, r);
    if (held.length > mark) held.length = mark;
    completeNative(jvm, t, r);
    return;
  }
  completeNative(jvm, t, nativeResult(jvm, t, m, r, mark));
}

/**
 * Takes the native's marker the loop pushed off `t`, leaving the caller at its call instruction with the arguments on
 * its stack (its sp `sp`), as the loop leaves an EXIT_CALL it pushes no marker for.
 */
function leaveMarker(t: JThread, sp: number): void {
  popNativeFrame(t);
  setNativeSp(t, sp);
}

/**
 * Tests: carries out the EXIT_CALL `t` was just left with by the C loop, by the quick call of an intrinsic or a native
 * (callExit, the native's marker the loop pushed included) or, with `quick` false, by the general path (callFromExit,
 * after taking off a marker the loop pushed), so that the two can be compared word for word.
 */
export function callExitForTests(jvm: Jvm, t: JThread, quick: boolean): void {
  const at = t.native!.at;
  if (quick) {
    callExit(jvm, t);
    return;
  }
  const top = nativeTopFrame(t);
  if ((U32[(top + FRAME_FLAGS) >>> 2]! & FRAME_MARKER) !== 0) {
    const m = t.native!.tables.methodOfLoop(U32[(at + THREAD_EXIT_A) >>> 2]!)!;
    leaveMarker(t, U32[(top - FRAME_RECORD_BYTES + FRAME_SP) >>> 2]! + m.argSlots);
  }
  callFromExit(jvm, t, U32[(at + THREAD_PC) >>> 2]!, U32[(at + THREAD_EXIT_A) >>> 2]!, U32[(at + THREAD_EXIT_B) >>> 2]!);
}

/**
 * EXIT_CALL at `pc` of the top frame: the call site's references checked by its descriptor (checkReferences: the
 * selection reads the receiver), the selection again in TypeScript when the loop found none (`selected` 0), as the
 * TypeScript interpreter selects (AbstractMethodError when it finds none or an abstract method, for invokevirtual and
 * invokeinterface), then the call (callMethod, which checks them again by the selected method's descriptor).
 */
function callFromExit(jvm: Jvm, t: JThread, pc: number, selected: number, resolvedId: number): void {
  const caller = topMethod(jvm, t);
  const op = U32[(codeFor(caller) >>> 2) + pc]!;
  const resolved = methodOf(jvm, resolvedId);
  const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
  const length = op === QUICK_INVOKEINTERFACE ? 5 : 3;
  const virtual = op === QUICK_INVOKEVIRTUAL || op === QUICK_INVOKEINTERFACE;
  // the call site's arguments by its descriptor first: the receiver the selection below reads, and every reference
  // the call's target (checked again by its own descriptor in callMethod) may be handed
  checkReferences(t, resolved, referenceSlotsOf(resolved), sp - resolved.argSlots);
  const receiverClass = (): JClass => CLASSES[U32[U32[slotAddress(t, sp - resolved.argSlots) >>> 2]! >>> 2]!]!;
  let target: JMethod | null;
  if (selected !== 0) target = methodOf(jvm, selected);
  else if (op === QUICK_INVOKEVIRTUAL) {
    const rc = receiverClass();
    // a method an interface declares, reached through a class: the receiver must implement the interface (the loop
    // selects none for one that does not)
    if (resolved.cls.isInterface && !rc.isSubclassOf(resolved.cls) && refused(jvm, 'class-change', 'interface-not-implemented', caller.cls)) {
      throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Class ${externalName(rc.name)} does not implement the requested interface ${externalName(resolved.cls.name)}`);
    }
    target = resolved.cls.isInterface ? selectMethod(rc, resolved) ?? resolved : resolved.vtableIndex >= 0 ? rc.vtable[resolved.vtableIndex] ?? null : resolved;
    // a receiver that is no instance of the method's class, with a vtable too short for the method's place
    if (target === null) throw new PendingThrow('java/lang/VerifyError', `${externalName(rc.name)} has no method at ${resolved.nativeKey}'s place`);
  } else if (op === QUICK_INVOKEINTERFACE) {
    const rc = receiverClass();
    // the loop selects none for a receiver that does not implement the interface
    if (!rc.isSubclassOf(resolved.cls)) {
      throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Class ${externalName(rc.name)} does not implement the requested interface ${externalName(resolved.cls.name)}`);
    }
    target = selectMethod(rc, resolved);
  } else target = resolved;
  if (virtual) checkShape(t, sp, resolved, target);
  if (virtual && (target === null || target.access & ACC_ABSTRACT)) {
    throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(receiverClass().name)}.${resolved.name}${resolved.desc}`);
  }
  callMethod(jvm, t, target!, pc, pc + length);
}

/**
 * As the loop checks a selected method: one that is not the resolved method `resolved` must take its argument slots
 * and leave its result slots (tables.ts methodShape), else VerifyError with the receiver (the slot under the
 * arguments at `sp`) as its detail.
 */
function checkShape(t: JThread, sp: number, resolved: JMethod, target: JMethod | null): void {
  if (target === null || target === resolved || methodShape(target) === methodShape(resolved)) return;
  const recv = U32[slotAddress(t, sp - resolved.argSlots) >>> 2]!;
  throw new PendingThrow('java/lang/VerifyError', `a value used as what it is not (${recv | 0})`);
}

/**
 * Calls `m` from the top frame of `t`, whose call at `pc` has its arguments on its stack (the arguments' base is its
 * sp less `m`'s argument slots) and continues at `nextPc`: as the TypeScript interpreter's callFrame, in its order (an
 * intrinsic, unless it declines; a native; AbstractMethodError for a method with no code; StackOverflowError at the
 * frame limit; the method's monitor entered, or the thread blocked with the call to run again; a frame pushed for the
 * loop to run, its caller's pc and next pc stored first). A method with no record is given one; one whose code the
 * check rejected throws VerifyError. First of all, the arguments' references by `m`'s descriptor (checkReferences),
 * unless `declined`: the method's intrinsic has declined this call already, its arguments checked by callExit.
 */
function callMethod(jvm: Jvm, t: JThread, m: JMethod, pc: number, nextPc: number, declined = false): void {
  const n = t.native!;
  const depth = n.depth();
  const argsBase = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]! - m.argSlots;
  // an intrinsic that declined was called from callExit, which checked its arguments
  if (!declined) checkReferences(t, m, referenceSlotsOf(m), argsBase);
  const intrinsic = m.intrinsic;
  if (intrinsic !== undefined && depth < MAX_FRAMES && !declined) {
    t.quiet++;
    let v;
    try {
      v = intrinsic(jvm, t, m, stackAt(t, m, argsBase), 0);
    } finally {
      t.quiet--;
    }
    if (v !== DECLINE) {
      if (STRESS) checkResult(m, v);
      const wrong = wrongReturn(jvm, m, v);
      if (wrong !== null) throw new PendingThrow('java/lang/VerifyError', wrong);
      setNativeSp(t, argsBase);
      if (v !== undefined) {
        writeSlot(t, argsBase, m.returnType, m.returnType === 'J' ? BigInt.asIntN(64, v as bigint) : v);
        setNativeSp(t, argsBase + slotsOf(m.returnType));
      }
      setNativeFramePc(t, nextPc, nextPc);
      return;
    }
  }
  if (m.isNative) {
    callNative(jvm, t, m, argsBase, pc, nextPc);
    return;
  }
  if (!m.code) throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(m.cls.name)}.${m.name}${m.desc}`);
  if (depth >= MAX_FRAMES) throw new PendingThrow('java/lang/StackOverflowError');
  // before codeFor writes the code the loop may enter, and before a monitor or a frame: a load it waits for leaves
  // the call to be made again (raise)
  if (m.verdict !== true) verified(jvm, m);
  ensureRecord(jvm, m);
  if (m.code === null || (writtenCode(m) === 0 && codeDuringRun(jvm, m) === 0)) throw new PendingThrow('java/lang/VerifyError', codeRejection(m) ?? `${m.nativeKey} has no code in the block`);
  let lock: JObject | null = null;
  if (m.isSynchronized) {
    lock = m.isStatic ? jvm.mirror(m.cls) : (readSlot(t, argsBase, 'L') as JObject);
    // blocked: the call runs again once the thread may go on
    if (!jvm.threads.monitorEnter(t, lock)) return;
  }
  setNativeFramePc(t, pc, nextPc);
  let pushed: boolean;
  if (lock === null) pushed = pushNativeFrame(t, m, argsBase) === 'pushed' || pushGrowing(jvm, t, m, argsBase);
  else {
    try {
      pushed = pushGrowing(jvm, t, m, argsBase);
    } catch (e) {
      jvm.threads.monitorExit(t, lock);
      throw e;
    }
  }
  if (!pushed) {
    if (lock !== null) jvm.threads.monitorExit(t, lock);
    throw new PendingThrow('java/lang/StackOverflowError');
  }
  if (lock !== null) setNativeFrameLock(t, lock);
}

/**
 * A native `m` called by bytecode from the top frame, its arguments from `argsBase`: its monitor entered when it is
 * synchronized (or the thread blocked, the call to run again), a marker frame pushed while it runs (the caller's sp
 * then the arguments' base), and its result completed (completeNative): a value onto the caller's stack, an exception
 * unwound, a call it makes entered, a suspension.
 */
function callNative(jvm: Jvm, t: JThread, m: JMethod, argsBase: number, pc: number, nextPc: number): void {
  const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (readSlot(t, argsBase, 'L') as JObject)) : null;
  if (lock !== null && !jvm.threads.monitorEnter(t, lock)) return;
  const args = argumentsAt(t, m, argsBase);
  setNativeFramePc(t, pc, nextPc);
  t.native!.returns[t.native!.depth() - 1] = m.returnType;
  let pushed: boolean;
  try {
    ensureRecord(jvm, m);
    pushed = pushGrowing(jvm, t, m, argsBase);
  } catch (e) {
    if (lock !== null) jvm.threads.monitorExit(t, lock);
    throw e;
  }
  if (!pushed) {
    if (lock !== null) jvm.threads.monitorExit(t, lock);
    throw new PendingThrow('java/lang/StackOverflowError');
  }
  completeNative(jvm, t, unlocking(jvm, t, lock, runNative(jvm, t, m, args, false)));
}

/** Releases a synchronized native's monitor once its result is complete, whether it returns or throws. */
function unlocking(jvm: Jvm, t: JThread, lock: JObject | null, r: NativeResult): NativeResult {
  if (lock === null) return r;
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
 * Runs native `m` with `args`, its marker frame (already pushed) on top while it runs and popped after, in a scope of
 * the thread's: what it allocates (and its arguments, with `holdArgs`) is held until its result is final, as the
 * TypeScript interpreter's callNative holds it. `library` is an Invoke's (Invoke.library), given the native as
 * NativeContext.library.
 */
function runNative(jvm: Jvm, t: JThread, m: JMethod, args: readonly JValue[], holdArgs: boolean, library = false): NativeResult {
  const n = t.native!;
  const depth = n.depth();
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
    if (!failed && n.live && n.depth() === depth) popNativeFrame(t);
  }
  if (typeof r !== 'object' || r === null) {
    if (STRESS) checkResult(m, r);
    if (held.length > mark) held.length = mark;
    return checkedReturn(jvm, m, r);
  }
  return nativeResult(jvm, t, m, r, mark);
}

/**
 * The checked return path for a native's result `r`: a value (or null) of `m`'s declared return class as it is,
 * anything else as is; a reference of another class VerifyError from the call when the JVM verifies (boundary.ts).
 */
function checkedReturn(jvm: Jvm, m: JMethod, r: NativeResult): NativeResult {
  if (typeof r === 'object' && r !== null) return r;
  const wrong = wrongReturn(jvm, m, r);
  return wrong === null ? r : jvm.throwNew('java/lang/VerifyError', wrong);
}

/**
 * The rest of a native's call once it has answered `r`, an object (a ThrowResult, an Invoke or a Suspend), its marker
 * popped: a ThrowResult is final, what the native allocated let go (the thread's holds back to `mark`); otherwise the
 * native's scope stays open until the chain's final result, as the TypeScript interpreter's callNative keeps it.
 */
function nativeResult(jvm: Jvm, t: JThread, m: JMethod, r: Exclude<NativeResult, JValue | undefined>, mark: number): NativeResult {
  const n = t.native!;
  const held = t.held;
  if (r instanceof ThrowResult) {
    if (STRESS) check(r.exception);
    if (held.length > mark) held.length = mark;
    return r;
  }
  const scopes = t.scopes;
  const at = scopes.length;
  scopes.push(mark, n.depth());
  const close = (): void => {
    if (scopes.length <= at) return;
    const from = scopes[at]!;
    scopes.length = at;
    if (held.length > from) held.length = from;
  };
  return andThen(
    r,
    (v) => {
      if (STRESS) checkResult(m, v);
      close();
      const wrong = wrongReturn(jvm, m, v);
      return wrong === null ? v : jvm.throwNew('java/lang/VerifyError', wrong);
    },
    (e) => {
      if (STRESS) check(e);
      close();
      return new ThrowResult(e);
    },
  );
}

/**
 * EXIT_RESOLVE for entry `index` of the top frame's exception table, whose catch class the unwind needs: resolved as
 * the TypeScript interpreter's handler search resolves it, its id written into the entry (the search then looks at
 * the entry again); a class that cannot be resolved (a Java error) is passed over, the search going on after it; a
 * class its loader has not loaded yet decides by name, as the TypeScript interpreter decides, against the
 * exception's own superclasses (a match takes the handler here), except under `on`, where the method's verification
 * resolved every catch type before it ran.
 */
function resolveCatch(jvm: Jvm, t: JThread, index: number): void {
  notForged(t);
  const m = topMethod(jvm, t);
  const h = m.code!.handlers[index]!;
  const at = t.native!.at;
  try {
    tableHandlerResolved(m, index, resolveClass(jvm, m.cls, h.catchType));
    U32[(at + THREAD_UNWIND_FROM) >>> 2] = index;
  } catch (e) {
    // a rule of resolution refused (a PendingThrow when the JVM verifies, `on`) passes the entry over, as a Java error
    // does; under `off` and `count` a PendingThrow goes on as it always did
    if (e instanceof JavaThrowable || (e instanceof PendingThrow && jvm.verify === 'on')) {
      U32[(at + THREAD_UNWIND_FROM) >>> 2] = index + 1;
      return;
    }
    if (!(e instanceof LoadPending)) throw e;
    // under `on` the method's verification resolved every catch type before it ran, so this is unreachable there and
    // passes the entry over; under `off` and `count` it is decided by name, as the TypeScript interpreter decides
    if (jvm.verify === 'on') {
      U32[(at + THREAD_UNWIND_FROM) >>> 2] = index + 1;
      return;
    }
    const cp = m.cls.file!.cp;
    const name = (cp[(cp[h.catchType] as { name: number }).name] as Extract<CpEntry, { tag: 'utf8' }>).value;
    const exc = pending(t);
    for (let c: JClass | null = CLASSES[U32[exc >>> 2]!]!; c; c = c.superClass) {
      if (c.name !== name) continue;
      const f = nativeFrame(t, t.native!.depth() - 1);
      const bottom = f.base + Math.max(m.code!.maxLocals, m.argSlots);
      setPending(t, 0);
      writeSlot(t, bottom, 'L', exc as JObject);
      setNativeSp(t, bottom + 1);
      setNativeFramePc(t, h.handlerPc, h.handlerPc);
      return;
    }
    U32[(at + THREAD_UNWIND_FROM) >>> 2] = index + 1;
  }
}

// --- quickening --------------------------------------------------------------------------------------------------

/**
 * The original opcode each quick form may stand for; made on first use, because the interpreter's constants it reads
 * are not yet defined while the modules that import one another are loading.
 */
let quickOf: Map<number, readonly number[]> | null = null;

function quickForms(): Map<number, readonly number[]> {
  if (quickOf !== null) return quickOf;
  const map = new Map<number, readonly number[]>([
    [QUICK_LDC, [0x12]],
    [QUICK_LDC_W, [0x13]],
    [QUICK_LDC2_W, [0x14]],
    [QUICK_NEW, [0xbb]],
    [QUICK_NEWARRAY, [0xbc]],
    [QUICK_ANEWARRAY, [0xbd]],
    [QUICK_CHECKCAST, [0xc0]],
    [QUICK_INSTANCEOF, [0xc1]],
    [QUICK_INVOKEVIRTUAL, [0xb6]],
    [QUICK_INVOKESPECIAL, [0xb7]],
    [QUICK_INVOKESTATIC, [0xb8]],
    [QUICK_INVOKEINTERFACE, [0xb9]],
    [QUICK_NEEDS_INIT, [0xb2, 0xb3, 0xb8, 0xbb]],
  ]);
  for (let k = 0; k <= QUICK_KIND_REF; k++) {
    map.set(Q_GETSTATIC + k, [0xb2]);
    map.set(Q_PUTSTATIC + k, [0xb3]);
    map.set(Q_GETFIELD + k, [0xb4]);
    map.set(Q_PUTFIELD + k, [0xb5]);
  }
  return (quickOf = map);
}

const u2At = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!;

/**
 * Rewrites the instruction at `pc` of `m`'s code in the block (codeFor) to quick form `op` (layout.json's "quick
 * forms"), with `operands` in the words after the opcode word (pc + 1 on; any word it does not give keeps what it
 * held), the operands first and the opcode word last. The one place code in the block is rewritten, and it asserts
 * that the rewrite keeps everything the code check proved: `op` must be a quick form of the instruction the class
 * file has at `pc` (so its length and its branches are the original's), its operands must fit in that length, a
 * field form's kind must take the slots the field reference's descriptor gives (so the stack effect is the checked
 * one), and the word at `pc` must be the original opcode, QUICK_NEEDS_INIT (for a static access or new), or `op`
 * already (a rewrite is idempotent). Throws an Error, changing nothing, when any of that fails. Exported for tests.
 */
export function quickenInBlock(m: JMethod, pc: number, op: number, operands: readonly number[]): void {
  const at = codeFor(m);
  const bytes = m.code?.code;
  if (at === 0 || bytes === undefined) throw new Error(`${m.nativeKey} has no code in the block`);
  if (!(Number.isInteger(pc) && pc >= 0 && pc < bytes.length)) throw new Error(`pc ${pc} is outside ${m.nativeKey}`);
  const original = bytes[pc]!;
  const of = quickForms().get(op);
  if (of === undefined || !of.includes(original)) throw new Error(`0x${op.toString(16)} is not a quick form of opcode 0x${original.toString(16)} (pc ${pc} of ${m.nativeKey})`);
  const length = OPCODE_LENGTH[original]!;
  if (operands.length > length - 1) throw new Error(`${operands.length} operand words do not fit an instruction of ${length} words`);
  if (op >= Q_GETFIELD && op <= Q_PUTSTATIC + QUICK_KIND_REF) {
    const kind = op & 7;
    const ref = m.cls.file!.cp[u2At(bytes, pc + 1)] as { readonly nat: number };
    const nat = m.cls.file!.cp[ref.nat] as Extract<CpEntry, { tag: 'nat' }>;
    const desc = (m.cls.file!.cp[nat.desc] as Extract<CpEntry, { tag: 'utf8' }>).value;
    if ((kind === QUICK_KIND_DOUBLE || kind === QUICK_KIND_LONG) !== (desc === 'J' || desc === 'D')) {
      throw new Error(`quick form 0x${op.toString(16)} does not take the slots of a field of type ${desc}`);
    }
  }
  const w = at >>> 2;
  const now = U32[w + pc]!;
  if (now !== original && now !== QUICK_NEEDS_INIT && now !== op) throw new Error(`pc ${pc} of ${m.nativeKey} holds 0x${now.toString(16)}, not opcode 0x${original.toString(16)}`);
  const codeLength = U32[(methodRecordAt(m.id) + METHOD_CODE_LENGTH) >>> 2];
  if (codeLength !== bytes.length) throw new Error(`${m.nativeKey}'s code in the block is not its bytecode's length`);
  const u32 = U32;
  operands.forEach((v, i) => {
    u32[w + pc + 1 + i] = v >>> 0;
  });
  u32[w + pc] = op;
}

/** A float's IEEE bits. */
const floatBits = (v: number): number => {
  const f = new Float32Array([v]);
  return new Uint32Array(f.buffer)[0]!;
};

/**
 * EXIT_RESOLVE: resolves the operand of the instruction at `pc` of `m` (opcode `op`) as the TypeScript interpreter
 * resolves it, with the same errors in the same order, and quickens it, answering true (it runs again). A static
 * access, new or invokestatic of a class that is not initialised becomes QUICK_NEEDS_INIT. An invoke the loop cannot
 * take, and every invokedynamic, is carried out here, answering false. Throws what resolution throws.
 */
function resolveInBlock(jvm: Jvm, t: JThread, m: JMethod, pc: number, op: number): boolean {
  const bytes = m.code!.code;
  const cls = m.cls;
  const index = op === 0x12 ? bytes[pc + 1]! : u2At(bytes, pc + 1);
  switch (op) {
    case 0x12:
    case 0x13: {
      const v = resolveLdc(jvm, t, cls, index);
      const tag = cls.file!.cp[index]?.tag;
      const bits = tag === 'int' ? (v as number) : tag === 'float' ? floatBits(v as number) : (v as Ref | null) ?? 0;
      quickenInBlock(m, pc, op === 0x12 ? QUICK_LDC : QUICK_LDC_W, [bits]);
      return true;
    }
    case 0x14: {
      const v = ldc2(cls, index);
      const big = typeof v === 'bigint' ? BigInt.asUintN(64, v) : doubleBits(v);
      quickenInBlock(m, pc, QUICK_LDC2_W, [Number(big & 0xffffffffn), Number(big >> 32n)]);
      return true;
    }
    case 0xb2:
    case 0xb3:
    case 0xbb:
      quickenStaticOrNew(jvm, m, pc, op, index);
      return true;
    case 0xb4:
    case 0xb5: {
      const fld = resolveField(jvm, cls, index);
      if (fld.isStatic) throw classChange(jvm, cls, op === 0xb4 ? 'getfield-static-field' : 'putfield-static-field', `Expected non-static field ${externalName(fld.cls.name)}.${fld.name}`);
      if (op === 0xb5) checkFinalPut(jvm, cls, fld);
      quickenInBlock(m, pc, (op === 0xb4 ? Q_GETFIELD : Q_PUTFIELD) + fieldKind(fld.desc), [16 + 8 * fld.slot]);
      return true;
    }
    case 0xbc: {
      // as the TypeScript interpreter orders it: the count, then the array class
      if (stackInt(t, 1) < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
      const loader = jvm.loader;
      const type = NEWARRAY_TYPES[bytes[pc + 1]!] as 'Z' | 'C' | 'F' | 'D' | 'B' | 'S' | 'I' | 'J';
      quickenInBlock(m, pc, QUICK_NEWARRAY, [loader.arrayOf(loader.primitive(type)).classId]);
      return true;
    }
    case 0xbd: {
      // as the TypeScript interpreter orders it: the class, the count, then the array class
      const component = resolveClass(jvm, cls, index);
      if (stackInt(t, 1) < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
      quickenInBlock(m, pc, QUICK_ANEWARRAY, [jvm.loader.arrayOf(component).classId]);
      return true;
    }
    case 0xc0:
    case 0xc1:
      quickenInBlock(m, pc, op === 0xc0 ? QUICK_CHECKCAST : QUICK_INSTANCEOF, [resolveClass(jvm, cls, index).classId]);
      return true;
    case 0xb6:
    case 0xb7:
    case 0xb8:
    case 0xb9:
      return resolveInvoke(jvm, t, m, pc, op, index);
    case 0xba: {
      // invokedynamic: linked once per instruction (the link runs Java code), then a call of its call site
      const site = m.callSites?.get(pc);
      if (site === undefined) throw new LoadPending(linkCallSite(jvm, t, m, pc, index));
      callMethod(jvm, t, site, pc, pc + 5);
      return false;
    }
    default:
      throw new Error(`fatal: the C loop asked to resolve opcode 0x${op.toString(16)} at pc ${pc} of ${m.nativeKey}`);
  }
}

/** The descriptor the method reference at constant `index` of `cls` names (the call site's). */
function siteDescriptor(cls: JClass, index: number): string {
  const cp = cls.file!.cp;
  const ref = cp[index] as { readonly nat: number };
  const nat = cp[ref.nat] as Extract<CpEntry, { tag: 'nat' }>;
  return (cp[nat.desc] as Extract<CpEntry, { tag: 'utf8' }>).value;
}

/**
 * An invoke at `pc` of `m` (opcode `op`, method constant `index`): resolved as the TypeScript interpreter resolves it
 * (invokestatic's IncompatibleClassChangeError for a method that is not static; invokespecial's superclass rule) and
 * quickened to its quick form, whose operand is the method's id (true: it runs again, the loop making the remaining
 * checks, the selection and the call); an invokestatic of a class not initialised becomes QUICK_NEEDS_INIT, or is
 * called at once while its class's initialisation is in progress on `t` itself. A method made while Java runs (a
 * signature-polymorphic call's) is called here, every time, with a record of its own (ensureRecord). A method whose descriptor or static-ness is not
 * the call site's is a fatal error (the loop's stack depths would no longer be the ones the code check proved).
 */
function resolveInvoke(jvm: Jvm, t: JThread, m: JMethod, pc: number, op: number, index: number): boolean {
  const cls = m.cls;
  let r = resolveMethod(jvm, cls, index);
  if (op === 0xb8 && !r.isStatic) throw classChange(jvm, cls, 'invokestatic-instance', `Expected static method ${externalName(r.cls.name)}.${r.name}${r.desc}`);
  if (op !== 0xb8 && r.isStatic) {
    const reason = op === 0xb6 ? 'invokevirtual-static' : op === 0xb7 ? 'invokespecial-static' : 'invokeinterface-static';
    if (refused(jvm, 'class-change', reason, cls)) {
      throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expecting non-static method ${externalName(r.cls.name)}.${r.name}${r.desc}`);
    }
  }
  if (r.desc !== siteDescriptor(cls, index) || r.isStatic !== (op === 0xb8)) {
    throw new Error(`fatal: the call of ${r.nativeKey} at pc ${pc} of ${m.nativeKey} is not of the call site's descriptor or kind`);
  }
  const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
  if (op === 0xb7) {
    if (readSlot(t, sp - r.argSlots, 'L') === null) throw new PendingThrow('java/lang/NullPointerException');
    if (
      r.name !== '<init>' &&
      (r.access & 0x0002) === 0 && // ACC_PRIVATE
      !r.cls.isInterface &&
      r.cls !== cls &&
      (cls.access & 0x0020) !== 0 && // ACC_SUPER
      cls.isSubclassOf(r.cls)
    ) {
      r = cls.superClass!.findMethod(r.name, r.desc) ?? r;
    }
  }
  if (op === 0xb8 && r.cls.state !== 'initialized') {
    if (r.cls.state === 'initializing' && r.cls.initThread === t) {
      callMethod(jvm, t, r, pc, pc + 3);
      return false;
    }
    quickenInBlock(m, pc, QUICK_NEEDS_INIT, [r.cls.classId, (op << 16) | index]);
    return true;
  }
  if (op === 0xb6 || op === 0xb9) {
    // as the TypeScript interpreter: a null receiver before anything of the receiver's class
    if (readSlot(t, sp - r.argSlots, 'L') === null) throw new PendingThrow('java/lang/NullPointerException');
  }
  if (r.cls.methods.get(r.name + r.desc) !== r) {
    // a method no class declares (a signature-polymorphic call's): never selected by a receiver's class, so the
    // instruction stays as it is and the driver calls it every time, as the TypeScript interpreter does
    ensureRecord(jvm, r);
    callMethod(jvm, t, r, pc, pc + (op === 0xb9 ? 5 : 3));
    return false;
  }
  if (hasRecord(r) && methodBeside(m, r.id) === r) {
    const quick = op === 0xb6 ? QUICK_INVOKEVIRTUAL : op === 0xb7 ? QUICK_INVOKESPECIAL : op === 0xb8 ? QUICK_INVOKESTATIC : QUICK_INVOKEINTERFACE;
    quickenInBlock(m, pc, quick, [r.id]);
    return true;
  }
  throw new Error(`fatal: ${r.nativeKey}, called at pc ${pc} of ${m.nativeKey}, is not a method of this virtual machine`);
}

/**
 * Resolves, ahead of their first run, the instructions of `m` (a method of a class library class, its code in the
 * block) that can be resolved with nothing a program could see: a constant, or a reference to a class that is loaded
 * already, with no class loaded or initialised and no Java run. Each becomes the quick form its first run would have
 * made (QUICK_NEEDS_INIT where the class is not initialised yet), so that run leaves the loop for nothing. An
 * instruction whose resolution would throw, load a class, link a call site or need the operand stack is left as it
 * is, for its first run to resolve in its place. Answers how many instructions it rewrote.
 */
export function resolveAhead(jvm: Jvm, m: JMethod): number {
  const cls = m.cls;
  const bytes = m.code?.code;
  if (cls.loader !== null || bytes === undefined || !cls.file) return 0;
  const at = codeFor(m);
  if (at === 0) return 0;
  const cp = cls.file.cp;
  const w = at >>> 2;
  /** The class constant `index` names a class that is resolved or loaded already. */
  const loaded = (index: number): boolean => {
    if (cls.resolved[index]) return true;
    const e = cp[index];
    if (e?.tag !== 'class') return false;
    const name = cp[e.name];
    return name?.tag === 'utf8' && jvm.loader.bootLoaded(name.value) !== undefined;
  };
  const s4 = (i: number): number => ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) | 0;
  let done = 0;
  for (let pc = 0; pc < bytes.length; ) {
    const op = bytes[pc]!;
    let length = OPCODE_LENGTH[op]!;
    if (op === 0xaa || op === 0xab) {
      const p = (pc + 4) & ~3;
      length = op === 0xaa ? p + 12 + 4 * (s4(p + 8) - s4(p + 4) + 1) - pc : p + 8 + 8 * s4(p + 4) - pc;
    } else if (op === 0xc4) {
      length = bytes[pc + 1] === 0x84 ? 6 : 4;
    }
    // an instruction this walk cannot measure ends it: what is left resolves at its first run
    if (!(length > 0)) break;
    if (U32[w + pc] === op) {
      const index = op === 0x12 ? bytes[pc + 1]! : u2At(bytes, pc + 1);
      try {
        switch (op) {
          case 0x12:
          case 0x13: {
            const e = cp[index];
            if (e?.tag === 'int') quickenInBlock(m, pc, op === 0x12 ? QUICK_LDC : QUICK_LDC_W, [e.value]);
            else if (e?.tag === 'float') quickenInBlock(m, pc, op === 0x12 ? QUICK_LDC : QUICK_LDC_W, [floatBits(e.value)]);
            else break;
            done++;
            break;
          }
          case 0x14: {
            const v = ldc2(cls, index);
            const big = typeof v === 'bigint' ? BigInt.asUintN(64, v) : doubleBits(v);
            quickenInBlock(m, pc, QUICK_LDC2_W, [Number(big & 0xffffffffn), Number(big >> 32n)]);
            done++;
            break;
          }
          case 0xb2:
          case 0xb3:
          case 0xb4:
          case 0xb5: {
            const ref = cp[index];
            if (ref?.tag !== 'fieldref' || !loaded(ref.cls)) break;
            if (op === 0xb2 || op === 0xb3) {
              quickenStaticOrNew(jvm, m, pc, op, index);
            } else {
              const fld = resolveField(jvm, cls, index);
              if (fld.isStatic || (op === 0xb5 && (fld.access & 0x0010) !== 0 && fld.cls !== cls)) break;
              quickenInBlock(m, pc, (op === 0xb4 ? Q_GETFIELD : Q_PUTFIELD) + fieldKind(fld.desc), [16 + 8 * fld.slot]);
            }
            done++;
            break;
          }
          case 0xbb:
            if (!loaded(index)) break;
            quickenStaticOrNew(jvm, m, pc, op, index);
            done++;
            break;
          case 0xbd:
            if (!loaded(index)) break;
            quickenInBlock(m, pc, QUICK_ANEWARRAY, [jvm.loader.arrayOf(resolveClass(jvm, cls, index)).classId]);
            done++;
            break;
          case 0xc0:
          case 0xc1:
            if (!loaded(index)) break;
            quickenInBlock(m, pc, op === 0xc0 ? QUICK_CHECKCAST : QUICK_INSTANCEOF, [resolveClass(jvm, cls, index).classId]);
            done++;
            break;
          case 0xb6:
          case 0xb7:
          case 0xb8:
          case 0xb9: {
            const ref = cp[index];
            if ((ref?.tag !== 'methodref' && ref?.tag !== 'imethodref') || !loaded(ref.cls)) break;
            let r = resolveMethod(jvm, cls, index);
            if (r.isStatic !== (op === 0xb8) || r.desc !== siteDescriptor(cls, index)) break;
            if (op === 0xb7 && r.name !== '<init>' && (r.access & 0x0002) === 0 && !r.cls.isInterface && r.cls !== cls && (cls.access & 0x0020) !== 0 && cls.isSubclassOf(r.cls)) {
              r = cls.superClass!.findMethod(r.name, r.desc) ?? r;
            }
            if (r.cls.methods.get(r.name + r.desc) !== r || !hasRecord(r) || methodBeside(m, r.id) !== r) break;
            if (op === 0xb8 && r.cls.state !== 'initialized') {
              if (r.cls.state !== 'loaded' && r.cls.state !== 'linked') break;
              quickenInBlock(m, pc, QUICK_NEEDS_INIT, [r.cls.classId, (op << 16) | index]);
            } else {
              quickenInBlock(m, pc, op === 0xb6 ? QUICK_INVOKEVIRTUAL : op === 0xb7 ? QUICK_INVOKESPECIAL : op === 0xb8 ? QUICK_INVOKESTATIC : QUICK_INVOKEINTERFACE, [r.id]);
            }
            done++;
            break;
          }
          default:
        }
      } catch {
        // its first run resolves it, and throws what this would have
      }
    }
    pc += length;
  }
  return done;
}

/** The int `depth` slots below the top of `t`'s top frame's operand stack (1 is the top). */
function stackInt(t: JThread, depth: number): number {
  const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
  return I32[slotAddress(t, sp - depth) >>> 2]!;
}

/** A double's IEEE bits as an unsigned 64-bit bigint. */
function doubleBits(v: number): bigint {
  return new BigUint64Array(new Float64Array([v]).buffer)[0]!;
}

/**
 * getstatic, putstatic (constant `index`) or new: resolved with the TypeScript interpreter's checks, then quickened to
 * the quick form when the class is initialised, else to QUICK_NEEDS_INIT. Answers the class concerned.
 */
function quickenStaticOrNew(jvm: Jvm, m: JMethod, pc: number, op: number, index: number): JClass {
  if (op === 0xbb) {
    const c = resolveClass(jvm, m.cls, index);
    if (c.isInterface || c.access & ACC_ABSTRACT) throw new PendingThrow('java/lang/InstantiationError', externalName(c.name));
    if (c.state === 'initialized') quickenInBlock(m, pc, QUICK_NEW, [c.classId, instanceBytes(c.classId)]);
    else quickenInBlock(m, pc, QUICK_NEEDS_INIT, [c.classId, (op << 16) | index]);
    return c;
  }
  const fld = resolveField(jvm, m.cls, index);
  if (!fld.isStatic) throw classChange(jvm, m.cls, op === 0xb2 ? 'getstatic-instance-field' : 'putstatic-instance-field', `Expected static field ${externalName(fld.cls.name)}.${fld.name}`);
  if (op === 0xb3) checkFinalPut(jvm, m.cls, fld);
  const c = fld.cls;
  if (c.state === 'initialized') quickenInBlock(m, pc, (op === 0xb2 ? Q_GETSTATIC : Q_PUTSTATIC) + fieldKind(fld.desc), [c.statics + 16 + 8 * fld.slot]);
  else quickenInBlock(m, pc, QUICK_NEEDS_INIT, [c.classId, (op << 16) | index]);
  return c;
}

/**
 * EXIT_INIT_CLASS at `pc` of `m` for class id `id`: initialises the class on `t` as the TypeScript interpreter's
 * ensureInit does (JVM Specification §5.5, loader.initialize): its initialisers run on `t` itself, the instruction to
 * run again once they have (false), and a class another thread is initialising has `t` wait for it. Once the class is
 * initialised, rewrites the instruction to its quick form and answers true (it runs again); an invokestatic is resolved
 * again (resolveInvoke). While the class's initialisation is in progress on `t` itself, the instruction is carried out
 * here, unquickened, and the frame resumes after it (false).
 */
function initThenQuicken(jvm: Jvm, t: JThread, m: JMethod, pc: number, id: number): boolean {
  const c = classForId(id);
  if (c === undefined) throw new Error(`fatal: class id ${id} names no class`);
  const word = U32[(codeFor(m) >>> 2) + pc + 2]!;
  const op = word >>> 16;
  const index = word & 0xffff;
  const r = jvm.loader.initialize(t, c);
  if (r !== null && r !== undefined) {
    // the initialisation runs (or is waited for) first; then the instruction again
    setNativeFramePc(t, pc, pc);
    completeNative(jvm, t, r);
    return false;
  }
  if (op === 0xb8) return resolveInvoke(jvm, t, m, pc, op, index);
  if (c.state === 'initializing' && c.initThread === t) {
    if (op === 0xbb) {
      allocateInTypeScript(jvm, t, m, pc, null);
      return false;
    }
    const fld = resolveField(jvm, m.cls, index);
    if (fld.cls !== c) throw new Error(`fatal: the field at pc ${pc} of ${m.nativeKey} is not of class ${c.name}`);
    const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
    const slots = fld.wide ? 2 : 1;
    if (op === 0xb2) {
      writeSlot(t, sp, fld.desc, getStatic(c, fld));
      setNativeSp(t, sp + slots);
    } else {
      putStatic(c, fld, readSlot(t, sp - slots, fld.desc));
      setNativeSp(t, sp - slots);
    }
    setNativeFramePc(t, pc + 3, pc + 3);
    return false;
  }
  quickenStaticOrNew(jvm, m, pc, op, index);
  return true;
}

/**
 * Collects as the scheduler would between slices: the thread is between runs of the loop, its slots and held values
 * roots, so the Jvm and the store are told no thread runs while the collection is made.
 */
function collectBetween(jvm: Jvm): void {
  const current = jvm.currentThread;
  const holder = setHolder(null);
  jvm.currentThread = null;
  try {
    jvm.collect();
  } finally {
    jvm.currentThread = current;
    setHolder(holder);
  }
}

/** The threads executeMethodNative runs, by Jvm: what they hold is a root of its collections while they run (they are not the scheduler's). */
const helpers = new WeakMap<Jvm, Set<JThread>>();

/** The set of `jvm`'s helper threads, its root source added to the Jvm the first time. */
function helpersOf(jvm: Jvm): Set<JThread> {
  let set = helpers.get(jvm);
  if (set === undefined) {
    const threads = new Set<JThread>();
    set = threads;
    helpers.set(jvm, threads);
    // a thread's slots and monitors are the native threads' root source's; what its JS code holds is read here, let
    // go first where the stack has unwound past it, as the scheduler does for its threads
    jvm.natives.addRoots({
      roots: (_exact, maybe) => {
        for (const t of threads) {
          prune(t);
          for (let i = 0; i < t.held.length; i += 2) maybe(t.held[i]!);
        }
      },
    });
  }
  return set;
}

/**
 * EXIT_NO_ROOM at `pc` of `m`: carries out the allocating instruction there through TypeScript's allocator as the
 * TypeScript interpreter does, the result on the stack and the frame at the next instruction (true); on no room, as
 * noRoom decides: the slice ends, the instruction to run again after a collection (false), or (`run` null, or
 * executeMethodNative's) a collection here and the instruction once more, then OutOfMemoryError. Throws the
 * instruction's exception.
 */
function allocateInTypeScript(jvm: Jvm, t: JThread, m: JMethod, pc: number, run: Run | null): boolean {
  const w = codeFor(m) >>> 2;
  const op = U32[w + pc]!;
  const sp = U32[(nativeTopFrame(t) + FRAME_SP) >>> 2]!;
  const slotInt = (at: number): number => I32[slotAddress(t, at) >>> 2]!;
  let make: () => number;
  let resultAt: number;
  let length: number;
  switch (op) {
    case QUICK_NEW:
    case QUICK_NEEDS_INIT: {
      const id = U32[w + pc + 1]!;
      make = () => allocateObject(id, false);
      resultAt = sp;
      length = 3;
      break;
    }
    case QUICK_NEWARRAY:
    case QUICK_ANEWARRAY: {
      const id = U32[w + pc + 1]!;
      const n = slotInt(sp - 1);
      if (n < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
      make = () => allocate(id, n, false);
      resultAt = sp - 1;
      length = op === QUICK_NEWARRAY ? 2 : 3;
      break;
    }
    case 0xc5: {
      const bytes = m.code!.code;
      const c = resolveClass(jvm, m.cls, u2At(bytes, pc + 1));
      const dims = bytes[pc + 3]!;
      const counts: number[] = [];
      for (let i = 0; i < dims; i++) counts.push(slotInt(sp - dims + i));
      if (counts.some((x) => x < 0)) throw new PendingThrow('java/lang/NegativeArraySizeException');
      make = () => multiArray(c, counts, 0);
      resultAt = sp - dims;
      length = 4;
      break;
    }
    default:
      throw new Error(`fatal: the C loop found no room for opcode 0x${op.toString(16)} at pc ${pc} of ${m.nativeKey}`);
  }
  for (;;) {
    const at = make();
    if (at !== 0) {
      t.allocFailedAt = -1;
      // nothing below allocates: the new object is on the stack before anything could collect
      writeSlot(t, resultAt, 'L', at as Ref);
      setNativeSp(t, resultAt + 1);
      setNativeFramePc(t, pc + length, pc + length);
      return true;
    }
    if (!retryAfterCollection(t)) throw jvm.heap.outOfMemory();
    if (run !== null && !run.local) return false;
    collectBetween(jvm);
  }
}
