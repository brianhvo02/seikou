/*
 * Original code for Seikou: a driver of the C instruction loop, for tests: it enters one static method with its
 * arguments on a native thread and runs it in C to its return or its uncaught exception, doing between runs what the
 * loop leaves to TypeScript: resolving and quickening an instruction in the block, initialising a class, carrying out
 * an allocation the loop's fast path refused, a call the loop does not enter (a native, an intrinsic, a synchronized
 * or abstract method, or one whose code is not in the block), a monitor instruction, making an exception the loop
 * names, and the part of an unwind that is TypeScript's (a frame's monitor, a native call's continuation, a catch
 * class to resolve). Nothing in the player uses it.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * The contract it keeps (code-check.ts's head): the loop resumes only at the instruction that exited (after a rewrite,
 * an initialisation, or a collection) or right after it (once TypeScript has carried it out, with the sp the
 * instruction's checked effect gives). An instruction is rewritten only by quickenInBlock, which keeps its length,
 * its stack effect and every branch. Every view of the block is read afresh after each run of the C loop and after
 * anything that can allocate: the store's views are live bindings, read where used, never kept.
 *
 * Budget. An instruction that exits for TypeScript has been counted by the loop. When it then runs again (after a
 * rewrite, an initialisation or the thread's areas grown) the driver gives that one instruction back, so that each
 * instruction the method carries out is counted once, as the TypeScript interpreter counts it. An unwind in C costs
 * one instruction per exception table entry looked at and per frame popped, which the TypeScript interpreter does not
 * count: a run that throws may use more of its budget in C.
 *
 * What it refuses, with an Error naming the case: a monitor another thread owns (it cannot wait), a native that
 * suspends the thread, an initialisation another thread has in progress, Java code to run for a class load or a
 * constant (LoadPending), invokedynamic, and an invoke whose resolved method's descriptor or static-ness is not the
 * call site's (the loop's stack depths would no longer be the ones the code check proved). A method with no record
 * (one made while Java runs) is run to its end on a TypeScript thread of its own, its frames not on this thread.
 *
 * Roots. While it runs, the thread is one of the driver's helper threads (helpersOf), whose held values are roots of
 * the Jvm's collections; what a native or an intrinsic allocates is held by the thread (setHolder) until its result
 * is in the block, where the thread's slots and its pending exception (THREAD_EXCEPTION) are roots.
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
  complete,
  execute,
  type Frame,
  type NativeResult,
  fieldKind,
  ldc2,
  multiArray,
  resolveClass,
  resolveField,
  resolveLdc,
  resolveMethod,
  retryAfterCollection,
} from '../interpreter';
import type { Jvm } from '../jvm';
import { ACC_ABSTRACT, JClass, LoadPending, externalName, selectMethod, type JMethod } from '../loader';
import { classOf, getStatic, setStatic } from '../object';
import { CLASSES, I32, U32, allocate, allocateObject, check, classForId, hold, instanceBytes, setHolder } from '../store';
import { JThread } from '../threads';
import { JavaThrowable, type JObject, type JValue, type Ref } from '../values';
import { DECLINE } from '../natives/intrinsics/common';
import { OPCODE_LENGTH, RETURN_NAMES, returnOpcode } from './code-check';
import type { NativeModule } from './module';
import { NoRoomForTables, codeFor, codeRejection, methodBeside, methodRecordAt, methodShape, tableHandlerResolved } from './tables';
import {
  EXIT_BUDGET,
  EXIT_CALL,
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
  METHOD_CODE_LENGTH,
  METHOD_FLAGS,
  METHOD_IS_LIVE,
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
  THREAD_ENTRY_DEPTH,
  THREAD_EXCEPTION,
  THREAD_UNWIND_FROM,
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

/** How a run of executeNative ended. */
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

/** executeNative's answer for a method whose code failed the check made before it is written (tables.ts codeFor): the loop never ran. */
export interface NativeRejection {
  readonly exit: 'rejected';
  /** Why the check rejected the code (what VerifyError would say). */
  readonly reason: string;
}

/** Options of executeNative. */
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
  [EXIT_MONITOR]: 'MONITOR', [EXIT_NO_ROOM]: 'NO_ROOM', [EXIT_UNSUPPORTED]: 'UNSUPPORTED',
};

/** Thread ids for the threads the driver makes, far from the scheduler's. */
let nextThreadId = 1 << 30;

/**
 * Runs the static method `m` of the virtual machine `jvm` (made with the C module, JvmOptions.native) in C, with
 * `args` as JValues of its argument types, on a thread of its own: the method's code is written into the block
 * (codeFor), the arguments into its first locals by descriptor, and its frame pushed as the run's entry frame
 * (THREAD_ENTRY_DEPTH); then the C loop runs it, again and again while it stops for the budget, the driver carrying
 * out between runs whatever the loop leaves to TypeScript (the file's head). It answers at EXIT_RETURNED with the
 * return value read by the method's return type; with an exception no handler took, as EXIT_THROW_NEW (one the loop
 * named: its kind and detail) or EXIT_THROW, its class and message read from the exception object; at EXIT_BUDGET when
 * `opts.budget` runs out; and with a NativeRejection, without running anything, when the method's code fails the
 * check codeFor makes. The thread is left with no frames and no exception. Any exit it does not handle throws an
 * Error naming it (EXIT_UNSUPPORTED names the opcode and its pc), and so does a case it refuses.
 */
export function executeNative(jvm: Jvm, native: NativeModule, m: JMethod, args: readonly JValue[], opts: NativeRunOptions = {}): NativeOutcome | NativeRejection {
  if (!m.isStatic) throw new Error(`executeNative runs static methods only, not ${m.nativeKey}`);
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
    return run(jvm, native, t, m, args, opts);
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
    returns.delete(t);
    if (own) n.finish();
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

/** The exception the C loop named last (EXIT_THROW_NEW), as the driver made it, for the outcome of an uncaught one. */
interface Named {
  readonly exc: number;
  readonly kind: number;
  readonly detail: number;
}

function run(jvm: Jvm, native: NativeModule, t: JThread, m: JMethod, args: readonly JValue[], opts: NativeRunOptions): NativeOutcome | NativeRejection {
  const code = m.code;
  if (code === null) throw new Error(`${m.nativeKey} has no code`);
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
    at += desc === 'J' || desc === 'D' ? 2 : 1;
  });
  const n = t.native!;
  const entry = n.depth();
  U32[(n.at + THREAD_ENTRY_DEPTH) >>> 2] = entry;
  if (m.isSynchronized) {
    const lock = jvm.mirror(m.cls);
    if (!jvm.threads.monitorEnter(t, lock)) throw new Error(`the test driver cannot wait for the monitor of ${m.nativeKey}`);
    setNativeFrameLock(t, lock);
  }
  let named: Named | null = null;
  let left = opts.budget ?? Infinity;
  const slice = opts.slice ?? 1_000_000;
  for (;;) {
    const give = Math.min(slice, left);
    const exit = native.run(n.at, give);
    opts.observe?.(exit);
    // the C code may have written anything in the block: every read below goes through the views as they are now
    const rec = nativeRecord(t);
    left -= give - (exit === EXIT_BUDGET ? 0 : rec.budget);
    const scopes = t.scopes.length;
    const mark = t.held.length;
    try {
      switch (exit) {
        case EXIT_BUDGET:
          if (left > 0) continue;
          return { exit, exitA: 0, exitB: 0, pc: rec.pc, budgetLeft: 0 };
        case EXIT_NEEDS_STACK:
          if (growNativeThread(t, rec.exitA, rec.exitB) !== 'grown') throw new Error(`thread #${t.id} cannot grow to ${rec.exitA} slots and ${rec.exitB} frames`);
          // the call runs again: it is counted once
          left += 1;
          continue;
        case EXIT_RETURNED: {
          const depth = n.depth();
          const top = nativeFrame(t, depth - 1);
          const tm = methodOf(jvm, top.method);
          const value = rec.exitA === 0 ? undefined : readSlot(t, top.base, tm.returnType);
          const lock = (top.flags & FRAME_HOLDS_LOCK) !== 0 ? n.locks[depth - 1] ?? null : null;
          const k = (top.flags & FRAME_HAS_CONTINUATION) !== 0 ? n.continuations[depth - 1] : undefined;
          if (depth <= entry) {
            if (lock !== null) jvm.threads.monitorExit(t, lock);
            return { exit, value, exitA: rec.exitA, exitB: rec.exitB, pc: rec.pc, budgetLeft: left };
          }
          popNativeFrame(t);
          if (lock !== null) jvm.threads.monitorExit(t, lock);
          if (k !== undefined) {
            hold(t, value);
            completeNative(jvm, t, k(value, null));
          } else {
            // the value is where the caller's operand stack goes on (the frame's base, the arguments' place), its sp
            // past the call site's result slots
            setNativeSp(t, top.base + top.resultSlots);
            const caller = nativeFrame(t, depth - 2);
            setNativeFramePc(t, caller.nextPc, caller.nextPc);
          }
          continue;
        }
        case EXIT_THROW: {
          const exc = pending(t);
          const depth = n.depth();
          const top = nativeFrame(t, depth - 1);
          const lock = (top.flags & FRAME_HOLDS_LOCK) !== 0 ? n.locks[depth - 1] ?? null : null;
          const k = (top.flags & FRAME_HAS_CONTINUATION) !== 0 ? n.continuations[depth - 1] : undefined;
          if (depth <= entry) {
            if (lock !== null) jvm.threads.monitorExit(t, lock);
            const exception = describeObject(jvm, exc);
            if (named !== null && named.exc === exc) return { exit: EXIT_THROW_NEW, exception, exitA: named.kind, exitB: named.detail, pc: rec.pc, budgetLeft: left };
            return { exit: EXIT_THROW, exception, exitA: exc, exitB: 0, pc: rec.pc, budgetLeft: left };
          }
          popNativeFrame(t);
          if (lock !== null) jvm.threads.monitorExit(t, lock);
          if (k !== undefined) {
            // the continuation receives the exception; the unwind goes on only if it throws again
            setPending(t, 0);
            hold(t, exc);
            const r = k(undefined, exc as JObject);
            if (r instanceof ThrowResult) setPending(t, r.exception);
            else completeNative(jvm, t, r);
          }
          continue;
        }
        case EXIT_THROW_NEW: {
          const e = throwNewException(jvm, t, rec.exitA, rec.exitB);
          const exc = jvm.throwNew(e.cls, e.message ?? undefined).exception;
          named = { exc, kind: rec.exitA, detail: rec.exitB };
          setPending(t, exc);
          continue;
        }
        case EXIT_RESOLVE:
          if (rec.exitA === RESOLVE_CATCH) {
            resolveCatch(jvm, t, rec.exitB);
            continue;
          }
          // the instruction runs again (once quickened): it is counted once
          if (resolveInBlock(jvm, t, topMethod(jvm, t), rec.pc, rec.exitA)) left += 1;
          continue;
        case EXIT_INIT_CLASS:
          if (initThenQuicken(jvm, t, topMethod(jvm, t), rec.pc, rec.exitA)) left += 1;
          continue;
        case EXIT_NO_ROOM:
          allocateInTypeScript(jvm, t, topMethod(jvm, t), rec.pc);
          continue;
        case EXIT_CALL:
          callFromExit(jvm, t, rec.pc, rec.exitA, rec.exitB);
          continue;
        case EXIT_MONITOR: {
          const o = rec.exitB as JObject;
          // the loop checked that the reference lies inside the objects; code that forges one may still name no object
          if (!isObject(o)) throw new PendingThrow('java/lang/VerifyError', `a value used as what it is not (${o})`);
          if (rec.exitA === MONITOR_ENTER) {
            if (!jvm.threads.monitorEnter(t, o)) throw new Error(`the test driver cannot wait for a monitor another thread owns (pc ${rec.pc})`);
          } else {
            jvm.threads.monitorExit(t, o);
          }
          setNativeSp(t, rec.sp - 1);
          setNativeFramePc(t, rec.pc + 1, rec.pc + 1);
          continue;
        }
        case EXIT_UNSUPPORTED: {
          const what = rec.exitA === NO_OPCODE ? 'a frame it cannot run' : `opcode 0x${rec.exitA.toString(16)}${rec.exitB !== 0 ? ` (wide 0x${rec.exitB.toString(16)})` : ''}`;
          throw new Error(`the C loop does not carry out ${what} at pc ${rec.pc} of ${topMethod(jvm, t).nativeKey}`);
        }
        default:
          throw new Error(`the C loop exited with ${EXIT_NAMES[exit] ?? exit} at pc ${rec.pc} of ${m.nativeKey}, which this driver does not handle`);
      }
    } catch (e) {
      raise(jvm, t, e);
    } finally {
      // what the driver's work allocated is in the block by now (or held by a native's scope still open)
      if (t.scopes.length === scopes && t.held.length > mark) t.held.length = mark;
    }
  }
}

/**
 * codeFor for a method a running thread calls: no room for its tables is OutOfMemoryError, as at a class's link (the
 * scheduler's driver would collect and try again first).
 */
function codeDuringRun(jvm: Jvm, m: JMethod): number {
  try {
    return codeFor(m);
  } catch (e) {
    if (e instanceof NoRoomForTables) throw jvm.heap.outOfMemory();
    throw e;
  }
}

/**
 * An exception from the driver's work at the top frame's pc: a PendingThrow is made into an exception object (its
 * stack trace read from the block's frames), and it or a JavaThrowable's object becomes the exception the next run
 * unwinds. Anything else propagates.
 */
function raise(jvm: Jvm, t: JThread, e: unknown): void {
  if (e instanceof PendingThrow) {
    setPending(t, jvm.throwNew(e.cls, e.message).exception);
    return;
  }
  if (e instanceof JavaThrowable) {
    setPending(t, e.obj);
    return;
  }
  if (e instanceof LoadPending) throw new Error('the test driver cannot run Java code to load a class or link a constant');
  throw e;
}

/** The method of method id `id`; throws when it is not one of `jvm`'s with a live record. */
function methodOf(jvm: Jvm, id: number): JMethod {
  const m = jvm.tables?.methodById(id);
  if (m === undefined) throw new Error(`method id ${id} is not one of this virtual machine's`);
  return m;
}

/** The method of `t`'s top frame. */
function topMethod(jvm: Jvm, t: JThread): JMethod {
  return methodOf(jvm, nativeFrame(t, t.native!.depth() - 1).method);
}

/** Whether `at` is a live object's offset. */
function isObject(at: number): boolean {
  try {
    check(at);
    return true;
  } catch {
    return false;
  }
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
      const sp = nativeFrame(t, t.native!.depth() - 1).sp;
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
      const sp = nativeFrame(t, t.native!.depth() - 1).sp;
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
      throw new Error(`the C loop named exception kind ${kind}, which this driver does not make`);
  }
}

// --- calls ---------------------------------------------------------------------------------------------------------

/** By thread, the return descriptor of the native call pending at each frame (by index), for the value its chain ends with. */
const returns = new WeakMap<JThread, string[]>();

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

/** The arguments of a call of `m` from slot `base` of `t` as an operand stack holds them: one entry per slot, a long's or a double's second null. */
function stackAt(t: JThread, m: JMethod, base: number): JValue[] {
  const out: JValue[] = [];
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
 * limit (StackOverflowError); throws when the heap has no room to grow.
 */
function pushGrowing(t: JThread, m: JMethod, argsBase: number): boolean {
  for (;;) {
    const r = argsBase < 0 ? pushNativeFrameOnTop(t, m) : pushNativeFrame(t, m, argsBase);
    if (r === 'pushed') return true;
    if (r === 'overflow') return false;
    const depth = t.native!.depth();
    const top = depth === 0 ? 0 : nativeFrame(t, depth - 1).end;
    const frame = m.isNative || m.code === null ? 0 : Math.max(m.code.maxLocals, m.argSlots) + m.code.maxStack;
    if (growNativeThread(t, (argsBase < 0 ? top : argsBase) + frame, depth + 1) !== 'grown') throw new Error(`no room in the heap to grow thread #${t.id}`);
  }
}

/** Whether `m` has a live record, so that its frame can be in the block. */
function hasRecord(m: JMethod): boolean {
  if (m.id === 0) return false;
  const rec = methodRecordAt(m.id);
  return rec !== 0 && (U32[(rec + METHOD_FLAGS) >>> 2]! & METHOD_IS_LIVE) !== 0;
}

/**
 * EXIT_CALL at `pc` of the top frame: the selection again in TypeScript when the loop found none (`selected` 0), as
 * the TypeScript interpreter selects (AbstractMethodError when it finds none or an abstract method, for invokevirtual
 * and invokeinterface), then the call.
 */
function callFromExit(jvm: Jvm, t: JThread, pc: number, selected: number, resolvedId: number): void {
  const caller = topMethod(jvm, t);
  const op = U32[(codeFor(caller) >>> 2) + pc]!;
  const resolved = methodOf(jvm, resolvedId);
  const sp = nativeFrame(t, t.native!.depth() - 1).sp;
  const length = op === QUICK_INVOKEINTERFACE ? 5 : 3;
  const virtual = op === QUICK_INVOKEVIRTUAL || op === QUICK_INVOKEINTERFACE;
  const receiverClass = (): JClass => CLASSES[U32[U32[slotAddress(t, sp - resolved.argSlots) >>> 2]! >>> 2]!]!;
  let target: JMethod | null;
  if (selected !== 0) target = methodOf(jvm, selected);
  else if (op === QUICK_INVOKEVIRTUAL) {
    const rc = receiverClass();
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
 * sp less `m`'s argument slots) and continues at `nextPc`: as the TypeScript interpreter's call, in its order (an
 * intrinsic, unless it declines; a native; AbstractMethodError for a method with no code; StackOverflowError at the
 * frame limit; the method's monitor entered; a frame pushed for the loop to run, its caller's pc and next pc stored
 * first). A method with no record runs to its end on a TypeScript thread of its own; one whose code the check
 * rejected throws VerifyError.
 */
function callMethod(jvm: Jvm, t: JThread, m: JMethod, pc: number, nextPc: number): void {
  const n = t.native!;
  const depth = n.depth();
  const argsBase = nativeFrame(t, depth - 1).sp - m.argSlots;
  const intrinsic = m.intrinsic;
  if (intrinsic !== undefined && depth < MAX_FRAMES) {
    t.quiet++;
    let v;
    try {
      v = intrinsic(jvm, t, m, stackAt(t, m, argsBase), 0);
    } finally {
      t.quiet--;
    }
    if (v !== DECLINE) {
      setNativeSp(t, argsBase);
      if (v !== undefined) {
        writeSlot(t, argsBase, m.returnType, v);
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
  if (!hasRecord(m)) {
    const v = runInTypeScript(jvm, m, argumentsAt(t, m, argsBase));
    setNativeSp(t, argsBase);
    if (v !== undefined) {
      writeSlot(t, argsBase, m.returnType, v);
      setNativeSp(t, argsBase + slotsOf(m.returnType));
    }
    setNativeFramePc(t, nextPc, nextPc);
    return;
  }
  if (codeDuringRun(jvm, m) === 0) throw new PendingThrow('java/lang/VerifyError', codeRejection(m) ?? `${m.nativeKey} has no code in the block`);
  let lock: JObject | null = null;
  if (m.isSynchronized) {
    lock = m.isStatic ? jvm.mirror(m.cls) : (readSlot(t, argsBase, 'L') as JObject);
    if (!jvm.threads.monitorEnter(t, lock)) throw new Error(`the test driver cannot wait for the monitor of ${m.nativeKey}`);
  }
  setNativeFramePc(t, pc, nextPc);
  if (!pushGrowing(t, m, argsBase)) {
    if (lock !== null) jvm.threads.monitorExit(t, lock);
    throw new PendingThrow('java/lang/StackOverflowError');
  }
  if (lock !== null) setNativeFrameLock(t, lock);
}

/**
 * A native `m` called by bytecode from the top frame, its arguments from `argsBase`: its monitor entered when it is
 * synchronized, a marker frame pushed while it runs (the caller's sp then the arguments' base), and its result
 * completed (completeNative): a value onto the caller's stack, an exception unwound, a call it makes entered.
 */
function callNative(jvm: Jvm, t: JThread, m: JMethod, argsBase: number, pc: number, nextPc: number): void {
  const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (readSlot(t, argsBase, 'L') as JObject)) : null;
  if (lock !== null && !jvm.threads.monitorEnter(t, lock)) throw new Error(`the test driver cannot wait for the monitor of ${m.nativeKey}`);
  const args = argumentsAt(t, m, argsBase);
  setNativeFramePc(t, pc, nextPc);
  let list = returns.get(t);
  if (list === undefined) returns.set(t, (list = []));
  list[t.native!.depth() - 1] = m.returnType;
  if (!pushGrowing(t, m, argsBase)) {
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
 * TypeScript interpreter's callNative holds it.
 */
function runNative(jvm: Jvm, t: JThread, m: JMethod, args: readonly JValue[], holdArgs: boolean): NativeResult {
  const n = t.native!;
  const depth = n.depth();
  const held = t.held;
  const mark = held.length;
  if (holdArgs) for (const a of args) hold(t, a);
  let r: NativeResult;
  try {
    const fn = (m.native ??= jvm.natives.get(m.nativeKey));
    r = fn ? fn({ jvm, thread: t, method: m }, ...args) : jvm.throwNew('java/lang/UnsatisfiedLinkError', m.nativeKey);
  } catch (e) {
    if (!(e instanceof JavaThrowable)) throw e;
    r = new ThrowResult(e.obj);
  } finally {
    if (n.live && n.depth() === depth) popNativeFrame(t);
  }
  if (typeof r !== 'object' || r === null || r instanceof ThrowResult) {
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
      close();
      return v;
    },
    (e) => {
      close();
      return new ThrowResult(e);
    },
  );
}

/**
 * Applies a native's result to `t`, as the TypeScript interpreter's complete() does for its frames: an Invoke enters
 * its method (a native or an intrinsic run here, a frame pushed on top with the Invoke's continuation, for the loop to
 * run), a ThrowResult becomes the exception the next run unwinds, and a value goes onto the top frame's stack (by the
 * return descriptor of the native call pending there) with its pc at its next pc. A Suspend is refused.
 */
function completeNative(jvm: Jvm, t: JThread, r: NativeResult): void {
  const n = t.native!;
  for (;;) {
    if (r instanceof Invoke) {
      const inv = r;
      const m = inv.method;
      if (m.isNative) {
        const lock = m.isSynchronized ? (m.isStatic ? jvm.mirror(m.cls) : (inv.args[0] as JObject)) : null;
        if (lock !== null && !jvm.threads.monitorEnter(t, lock)) throw new Error(`the test driver cannot wait for the monitor of ${m.nativeKey}`);
        if (!pushGrowing(t, m, -1)) {
          if (lock !== null) jvm.threads.monitorExit(t, lock);
          r = inv.onThrow ? inv.onThrow(jvm.throwNew('java/lang/StackOverflowError').exception) : jvm.throwNew('java/lang/StackOverflowError');
          continue;
        }
        const onThrow = inv.onThrow;
        const done = unlocking(jvm, t, lock, runNative(jvm, t, m, inv.args, true));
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
        t.quiet++;
        let v;
        try {
          v = m.intrinsic(jvm, t, m, inv.args, 0);
        } finally {
          t.quiet--;
        }
        if (v !== DECLINE) {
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
      if (!hasRecord(m)) {
        try {
          const v = runInTypeScript(jvm, m, inv.args);
          hold(t, v);
          r = inv.then(v);
        } catch (e) {
          if (!(e instanceof JavaThrowable)) throw e;
          r = thrown(e.obj);
        }
        continue;
      }
      let code: number;
      try {
        code = codeDuringRun(jvm, m);
      } catch (e) {
        if (!(e instanceof JavaThrowable)) throw e;
        r = thrown(e.obj);
        continue;
      }
      if (code === 0) {
        r = thrown(jvm.throwNew('java/lang/VerifyError', codeRejection(m) ?? `${m.nativeKey} has no code in the block`).exception);
        continue;
      }
      if (!pushGrowing(t, m, -1)) {
        r = thrown(jvm.throwNew('java/lang/StackOverflowError').exception);
        continue;
      }
      const base = nativeFrame(t, n.depth() - 1).base;
      let s = base;
      let k = 0;
      if (!m.isStatic) writeSlot(t, s++, 'L', inv.args[k++]!);
      for (const a of m.argTypes) {
        writeSlot(t, s, a, inv.args[k++]!);
        s += slotsOf(a);
      }
      setNativeFrameContinuation(t, (ret, e) => (e ? thrown(e) : inv.then(ret)));
      if (m.isSynchronized) {
        const lock = m.isStatic ? jvm.mirror(m.cls) : (inv.args[0] as JObject);
        if (!jvm.threads.monitorEnter(t, lock)) throw new Error(`the test driver cannot wait for the monitor of ${m.nativeKey}`);
        setNativeFrameLock(t, lock);
      }
      return;
    }
    if (r instanceof ThrowResult) {
      setPending(t, r.exception);
      return;
    }
    if (r instanceof Suspend) throw new Error('the test driver cannot suspend a thread (a native waits or sleeps)');
    // a final value: the caller of the native whose chain this ends takes it
    const depth = n.depth();
    const f = nativeFrame(t, depth - 1);
    if (r !== undefined) {
      const desc = returns.get(t)?.[depth - 1];
      if (desc === undefined) throw new Error(`no native call is pending at frame ${depth - 1} of thread #${t.id}`);
      // a long a native answers is taken to 64 bits, as a slot holds it
      writeSlot(t, f.sp, desc, desc === 'J' ? BigInt.asIntN(64, r as bigint) : r);
      setNativeSp(t, f.sp + slotsOf(desc));
    }
    setNativeFramePc(t, f.nextPc, f.nextPc);
    return;
  }
}

/**
 * Runs `m` (a method with no record: made while Java runs) with `args` to its end on a TypeScript thread of its own,
 * a root of the Jvm's collections while it runs; answers its value or throws its exception (a JavaThrowable).
 */
function runInTypeScript(jvm: Jvm, m: JMethod, args: readonly JValue[]): JValue | undefined {
  const helper = new JThread(nextThreadId++, null);
  const running = helpersOf(jvm);
  running.add(helper);
  let value: JValue | undefined;
  let thrown: JObject | null = null;
  try {
    complete(jvm, helper, new Invoke(m, args, (ret) => ((value = ret), undefined), (e) => ((thrown = e), undefined)));
    while (helper.state !== 'terminated') {
      const reason = execute(jvm, helper, 1_000_000);
      if (reason === 'blocked') throw new Error(`${m.nativeKey} blocked on a TypeScript thread of the test driver`);
      if (reason === 'budget') collectBetween(jvm);
    }
  } finally {
    helper.state = 'terminated';
    running.delete(helper);
  }
  if (thrown !== null) throw new JavaThrowable(thrown);
  return value;
}

/**
 * EXIT_RESOLVE for entry `index` of the top frame's exception table, whose catch class the unwind needs: resolved as
 * the TypeScript interpreter's handler search resolves it, its id written into the entry (the search then looks at
 * the entry again); a class that cannot be resolved (a Java error) is passed over, the search going on after it; a
 * class its loader has not loaded yet decides by name, as the TypeScript interpreter decides, against the exception's
 * own superclasses (a match takes the handler here).
 */
function resolveCatch(jvm: Jvm, t: JThread, index: number): void {
  const m = topMethod(jvm, t);
  const h = m.code!.handlers[index]!;
  const at = t.native!.at;
  try {
    tableHandlerResolved(m, index, resolveClass(jvm, m.cls, h.catchType));
    U32[(at + THREAD_UNWIND_FROM) >>> 2] = index;
  } catch (e) {
    if (e instanceof JavaThrowable) {
      U32[(at + THREAD_UNWIND_FROM) >>> 2] = index + 1;
      return;
    }
    if (!(e instanceof LoadPending)) throw e;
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

/** The original opcode each quick form may stand for. */
const QUICK_OF = new Map<number, readonly number[]>([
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
  QUICK_OF.set(Q_GETSTATIC + k, [0xb2]);
  QUICK_OF.set(Q_PUTSTATIC + k, [0xb3]);
  QUICK_OF.set(Q_GETFIELD + k, [0xb4]);
  QUICK_OF.set(Q_PUTFIELD + k, [0xb5]);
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
  const of = QUICK_OF.get(op);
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
 * take (resolveInvoke) is carried out here, answering false. Throws what resolution throws.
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
      if (fld.isStatic) throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expected non-static field ${externalName(fld.cls.name)}.${fld.name}`);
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
    default:
      throw new Error(`the C loop asked to resolve opcode 0x${op.toString(16)} at pc ${pc} of ${m.nativeKey}`);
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
 * checks, the selection and the call); an invokestatic of a class not initialised becomes QUICK_NEEDS_INIT. A method
 * with no record is not quickened: the call is carried out here, as the TypeScript interpreter carries it out (false).
 * Refuses a method whose descriptor or static-ness is not the call site's.
 */
function resolveInvoke(jvm: Jvm, t: JThread, m: JMethod, pc: number, op: number, index: number): boolean {
  const cls = m.cls;
  let r = resolveMethod(jvm, cls, index);
  if (op === 0xb8 && !r.isStatic) throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expected static method ${externalName(r.cls.name)}.${r.name}${r.desc}`);
  if (r.desc !== siteDescriptor(cls, index) || r.isStatic !== (op === 0xb8)) {
    throw new Error(`the test driver cannot carry out the call of ${r.nativeKey} at pc ${pc} of ${m.nativeKey}: not the call site's descriptor or kind`);
  }
  const sp = nativeFrame(t, t.native!.depth() - 1).sp;
  if (op === 0xb7) {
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
  if (hasRecord(r) && methodBeside(m, r.id) === r) {
    const quick = op === 0xb6 ? QUICK_INVOKEVIRTUAL : op === 0xb7 ? QUICK_INVOKESPECIAL : op === 0xb8 ? QUICK_INVOKESTATIC : QUICK_INVOKEINTERFACE;
    quickenInBlock(m, pc, quick, [r.id]);
    return true;
  }
  // no record: the TypeScript interpreter's checks and selection, then the call
  let target = r;
  if (op === 0xb6 || op === 0xb9) {
    const recv = readSlot(t, sp - r.argSlots, 'L') as JObject | null;
    if (recv === null) throw new PendingThrow('java/lang/NullPointerException');
    const rc = classOf(recv);
    if (op === 0xb9 && !rc.isSubclassOf(r.cls)) {
      throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Class ${externalName(rc.name)} does not implement the requested interface ${externalName(r.cls.name)}`);
    }
    const picked = op === 0xb9 ? selectMethod(rc, r) : r.cls.isInterface ? selectMethod(rc, r) ?? r : r.vtableIndex >= 0 ? rc.vtable[r.vtableIndex] ?? null : r;
    if (picked === null && op === 0xb6) throw new PendingThrow('java/lang/VerifyError', `${externalName(rc.name)} has no method at ${r.nativeKey}'s place`);
    // as the loop: a method selected for a receiver of another class runs only with the call site's shape
    checkShape(t, sp, r, picked);
    if (!picked || picked.access & ACC_ABSTRACT) throw new PendingThrow('java/lang/AbstractMethodError', `${externalName(rc.name)}.${r.name}${r.desc}`);
    target = picked;
  } else if (op === 0xb7 && readSlot(t, sp - r.argSlots, 'L') === null) {
    throw new PendingThrow('java/lang/NullPointerException');
  }
  callMethod(jvm, t, target, pc, pc + (op === 0xb9 ? 5 : 3));
  return false;
}

/** The int `depth` slots below the top of `t`'s top frame's operand stack (1 is the top). */
function stackInt(t: JThread, depth: number): number {
  const sp = nativeFrame(t, t.native!.depth() - 1).sp;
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
  if (!fld.isStatic) throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expected static field ${externalName(fld.cls.name)}.${fld.name}`);
  const c = fld.cls;
  if (c.state === 'initialized') quickenInBlock(m, pc, (op === 0xb2 ? Q_GETSTATIC : Q_PUTSTATIC) + fieldKind(fld.desc), [c.statics + 16 + 8 * fld.slot]);
  else quickenInBlock(m, pc, QUICK_NEEDS_INIT, [c.classId, (op << 16) | index]);
  return c;
}

/**
 * EXIT_INIT_CLASS at `pc` of `m` for class id `id`: initialises the class through the loader on a TypeScript thread
 * of its own (its static initialiser runs in the TypeScript interpreter), then rewrites the instruction to its quick
 * form and answers true (it runs again); an invokestatic is resolved again once its class is initialised
 * (resolveInvoke). While the class's initialisation is in progress on `t` itself, the
 * instruction is carried out here, unquickened, and the frame resumes after it (false). Throws the initialisation's
 * exception (ExceptionInInitializerError, NoClassDefFoundError for a class whose initialisation failed before).
 */
function initThenQuicken(jvm: Jvm, t: JThread, m: JMethod, pc: number, id: number): boolean {
  const c = classForId(id);
  if (c === undefined) throw new Error(`class id ${id} names no class`);
  const word = U32[(codeFor(m) >>> 2) + pc + 2]!;
  const op = word >>> 16;
  const index = word & 0xffff;
  if (op === 0xb8) {
    // an initialisation in progress on `t` itself: resolveInvoke calls the method without waiting for it
    if (!(c.state === 'initializing' && c.initThread === t)) initialise(jvm, c);
    return resolveInvoke(jvm, t, m, pc, op, index);
  }
  if (c.state === 'initializing' && c.initThread === t) {
    if (op === 0xbb) {
      allocateInTypeScript(jvm, t, m, pc);
      return false;
    }
    const fld = resolveField(jvm, m.cls, index);
    if (fld.cls !== c) throw new Error(`the field at pc ${pc} of ${m.nativeKey} is not of class ${c.name}`);
    const sp = nativeFrame(t, t.native!.depth() - 1).sp;
    const slots = fld.wide ? 2 : 1;
    if (op === 0xb2) {
      writeSlot(t, sp, fld.desc, getStatic(c, fld));
      setNativeSp(t, sp + slots);
    } else {
      setStatic(c, fld, readSlot(t, sp - slots, fld.desc));
      setNativeSp(t, sp - slots);
    }
    setNativeFramePc(t, pc + 3, pc + 3);
    return false;
  }
  initialise(jvm, c);
  quickenStaticOrNew(jvm, m, pc, op, index);
  return true;
}

/**
 * Collects as the scheduler would between slices: the driver's thread is between runs of the loop, its slots and held
 * values roots, so the Jvm and the store are told no thread runs while the collection is made.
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

/** The threads the driver runs initialisers on, by Jvm: roots of its collections while they run (they are not the scheduler's). */
const helpers = new WeakMap<Jvm, Set<JThread>>();

/** The set of `jvm`'s helper threads, its root source added to the Jvm the first time. */
function helpersOf(jvm: Jvm): Set<JThread> {
  let set = helpers.get(jvm);
  if (set === undefined) {
    const threads = new Set<JThread>();
    set = threads;
    helpers.set(jvm, threads);
    // as the scheduler reads a thread's roots (threads.ts Scheduler.roots): its values up to its top frame's end, the
    // monitors its frames hold, and what its JS code holds
    jvm.natives.addRoots({
      roots: (exact, maybe) => {
        for (const t of threads) {
          const frames = t.frames as readonly (Frame & { readonly end?: number; readonly lock?: JObject | null })[];
          const end = frames[frames.length - 1]?.end ?? 0;
          for (let i = 0; i < end && i < t.values.length; i++) {
            const v = t.values[i];
            if (typeof v === 'number') maybe(v);
          }
          for (const f of frames) if (f.lock) exact(f.lock);
          for (let i = 0; i < t.held.length; i += 2) maybe(t.held[i]!);
        }
      },
    });
  }
  return set;
}

/**
 * Initialises class `c` through the loader (JVM Specification §5.5) on a TypeScript thread of its own, run to its
 * end; throws the exception initialisation ends with. The thread is a root of the Jvm's collections while it runs
 * (the driver collects when a slice ends for want of room) and is ended and dropped after. Throws an Error for an
 * initialisation another thread has in progress (the driver cannot wait). A driver that runs whole programs runs an
 * initialiser on the thread that triggered it, as the TypeScript interpreter does; this one, which runs one method,
 * uses a thread of its own.
 */
function initialise(jvm: Jvm, c: JClass): void {
  if (c.state === 'initialized') return;
  if (c.state === 'initializing') throw new Error(`${c.name} is being initialised by another thread: the test driver cannot wait`);
  const helper = new JThread(nextThreadId++, null);
  const running = helpersOf(jvm);
  running.add(helper);
  let thrown: JObject | null = null;
  try {
    const r = jvm.loader.initialize(helper, c);
    complete(jvm, helper, andThen(r ?? undefined, () => undefined, (e) => ((thrown = e), undefined)));
    while (helper.state !== 'terminated') {
      const reason = execute(jvm, helper, 1_000_000);
      if (reason === 'blocked') throw new Error(`the initialisation of ${c.name} blocked`);
      // a slice ended for want of room: the scheduler would collect before the next
      if (reason === 'budget') collectBetween(jvm);
    }
  } finally {
    helper.state = 'terminated';
    running.delete(helper);
  }
  // nothing between here and the throw's reader allocates or collects
  if (thrown !== null) throw new JavaThrowable(thrown);
}

/**
 * EXIT_NO_ROOM at `pc` of `m`: carries out the allocating instruction there through TypeScript's allocator as the
 * TypeScript interpreter does: on no room, a collection (as the scheduler makes at the end of the slice the
 * interpreter ends) and the instruction once more, then OutOfMemoryError (interpreter.ts retryAfterCollection); then
 * the result on the stack and the frame at the next instruction. Throws the instruction's exception.
 */
function allocateInTypeScript(jvm: Jvm, t: JThread, m: JMethod, pc: number): void {
  const w = codeFor(m) >>> 2;
  const op = U32[w + pc]!;
  const sp = nativeFrame(t, t.native!.depth() - 1).sp;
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
      throw new Error(`the C loop found no room for opcode 0x${op.toString(16)} at pc ${pc} of ${m.nativeKey}`);
  }
  for (;;) {
    const at = make();
    if (at !== 0) {
      t.allocFailedAt = -1;
      // nothing below allocates: the new object is on the stack before anything could collect
      writeSlot(t, resultAt, 'L', at as Ref);
      setNativeSp(t, resultAt + 1);
      setNativeFramePc(t, pc + length, pc + length);
      return;
    }
    if (!retryAfterCollection(t)) throw jvm.heap.outOfMemory();
    collectBetween(jvm);
  }
}
