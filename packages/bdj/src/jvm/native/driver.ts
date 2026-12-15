/*
 * Original code for Seikou: a minimal driver of the C instruction loop, for tests: it enters one static method with
 * its arguments on a native thread and runs it in C to its return, or to the first exit it does not handle, doing
 * between runs what the loop leaves to TypeScript for the instructions it carries out: resolving and quickening an
 * instruction in the block, initialising a class, and carrying out an allocation the loop's fast path refused. Nothing
 * in the player uses it.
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
 * rewrite or an initialisation) the driver gives that one instruction back, so that each instruction the method
 * carries out is counted once, as the TypeScript interpreter counts it.
 */

import type { CpEntry } from '../classfile';
import {
  NEWARRAY_TYPES,
  PendingThrow,
  Q_GETFIELD,
  Q_GETSTATIC,
  Q_PUTFIELD,
  Q_PUTSTATIC,
  andThen,
  complete,
  execute,
  type Frame,
  fieldKind,
  ldc2,
  multiArray,
  resolveClass,
  resolveField,
  resolveLdc,
  retryAfterCollection,
} from '../interpreter';
import type { Jvm } from '../jvm';
import { ACC_ABSTRACT, LoadPending, externalName, type JClass, type JMethod } from '../loader';
import { classOf, getStatic, setStatic } from '../object';
import { I32, U32, allocate, allocateObject, classForId, instanceBytes } from '../store';
import { JThread } from '../threads';
import { JavaThrowable, type JObject, type JValue, type Ref } from '../values';
import { OPCODE_LENGTH } from './code-check';
import type { NativeModule } from './module';
import { codeFor, codeRejection, methodRecordAt } from './tables';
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
  METHOD_CODE_LENGTH,
  NO_OPCODE,
  QUICK_ANEWARRAY,
  QUICK_CHECKCAST,
  QUICK_INSTANCEOF,
  QUICK_KIND_DOUBLE,
  QUICK_KIND_LONG,
  QUICK_KIND_REF,
  QUICK_LDC,
  QUICK_LDC2_W,
  QUICK_LDC_W,
  QUICK_NEEDS_INIT,
  QUICK_NEW,
  QUICK_NEWARRAY,
  THROW_NEW_ARITHMETIC,
  THROW_NEW_ARRAY_INDEX,
  THROW_NEW_ARRAY_STORE,
  THROW_NEW_CLASS_CAST,
  THROW_NEW_NEGATIVE_ARRAY_SIZE,
  THROW_NEW_NULL_POINTER,
  THROW_NEW_VERIFY,
} from './layout';
import {
  createNativeThread,
  growNativeThread,
  nativeFrame,
  nativeRecord,
  popNativeFrame,
  pushNativeFrame,
  readSlot,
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
   * EXIT_RETURNED; EXIT_THROW_NEW (an exception the C loop names); EXIT_THROW (an exception the driver's own work
   * raised: a resolution error, a class's initialisation, OutOfMemoryError); or EXIT_BUDGET.
   */
  readonly exit: number;
  /** The method's return value at EXIT_RETURNED (undefined for a void method). */
  readonly value?: JValue | undefined;
  /** At EXIT_THROW_NEW and EXIT_THROW: the exception, as the TypeScript interpreter would make it. */
  readonly exception?: NativeException | undefined;
  /** The exit's first detail: for EXIT_THROW_NEW, which exception (a THROW_NEW_ value). */
  readonly exitA: number;
  /** The exit's second detail. */
  readonly exitB: number;
  /** The method's pc at the exit: its return instruction, the instruction that throws, or the one the budget stopped before. */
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
 * (codeFor), the arguments into its first locals by descriptor, and its frame pushed; then the C loop runs it, again
 * and again while it stops for the budget, growing the thread's areas when it asks (EXIT_NEEDS_STACK), resolving and
 * quickening an instruction when it asks (EXIT_RESOLVE), initialising a class (EXIT_INIT_CLASS) and carrying out an
 * allocation (EXIT_NO_ROOM) as the TypeScript interpreter would. It answers at EXIT_RETURNED with the return value
 * read by the method's return type; at EXIT_THROW_NEW with which exception, its detail, and the exception's class and
 * message as the TypeScript interpreter would make them (no exception object is made); at EXIT_THROW with an exception
 * the driver's own work raised; at EXIT_BUDGET when `opts.budget` runs out; and with a NativeRejection, without
 * running anything, when the method's code fails the check codeFor makes. The thread is left with no frames. Any
 * other exit throws an error naming it (EXIT_UNSUPPORTED names the opcode and its pc), and so does work the driver
 * cannot do (running Java code to load a class or link a constant, waiting for another thread's initialisation).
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
  try {
    return run(jvm, native, t, m, args, opts);
  } finally {
    while (n.live && n.depth() > 0) popNativeFrame(t);
    if (own) n.finish();
  }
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
  let left = opts.budget ?? Infinity;
  const slice = opts.slice ?? 1_000_000;
  for (;;) {
    const give = Math.min(slice, left);
    const exit = native.run(n.at, give);
    // the C code may have written anything in the block: every read below goes through the views as they are now
    const rec = nativeRecord(t);
    left -= give - (exit === EXIT_BUDGET ? 0 : rec.budget);
    const thrown = (e: unknown): NativeOutcome => ({ exit: EXIT_THROW, exception: describe(jvm, e), exitA: 0, exitB: 0, pc: rec.pc, budgetLeft: left });
    switch (exit) {
      case EXIT_BUDGET:
        if (left > 0) continue;
        return { exit, exitA: 0, exitB: 0, pc: rec.pc, budgetLeft: 0 };
      case EXIT_NEEDS_STACK:
        if (growNativeThread(t, rec.exitA, rec.exitB) !== 'grown') throw new Error(`thread #${t.id} cannot grow to ${rec.exitA} slots and ${rec.exitB} frames`);
        continue;
      case EXIT_RETURNED: {
        const base = nativeFrame(t, n.depth() - 1).base;
        const value = rec.exitA === 0 ? undefined : readSlot(t, base, m.returnType);
        return { exit, value, exitA: rec.exitA, exitB: rec.exitB, pc: rec.pc, budgetLeft: left };
      }
      case EXIT_THROW_NEW:
        return { exit, exception: throwNewException(t, rec.exitA, rec.exitB), exitA: rec.exitA, exitB: rec.exitB, pc: rec.pc, budgetLeft: left };
      case EXIT_RESOLVE:
        try {
          resolveInBlock(jvm, t, topMethod(jvm, t), rec.pc, rec.exitA);
        } catch (e) {
          return thrown(e);
        }
        // the instruction runs again: it is counted once
        left += 1;
        continue;
      case EXIT_INIT_CLASS:
        try {
          if (initThenQuicken(jvm, t, topMethod(jvm, t), rec.pc, rec.exitA)) left += 1;
        } catch (e) {
          return thrown(e);
        }
        continue;
      case EXIT_NO_ROOM:
        try {
          allocateInTypeScript(jvm, t, topMethod(jvm, t), rec.pc);
        } catch (e) {
          return thrown(e);
        }
        continue;
      case EXIT_UNSUPPORTED: {
        const what = rec.exitA === NO_OPCODE ? 'a frame it cannot run' : `opcode 0x${rec.exitA.toString(16)}${rec.exitB !== 0 ? ` (wide 0x${rec.exitB.toString(16)})` : ''}`;
        throw new Error(`the C loop does not carry out ${what} at pc ${rec.pc} of ${m.nativeKey}`);
      }
      default:
        throw new Error(`the C loop exited with ${EXIT_NAMES[exit] ?? exit} at pc ${rec.pc} of ${m.nativeKey}, which this driver does not handle`);
    }
  }
}

/** The method of `t`'s top frame. */
function topMethod(jvm: Jvm, t: JThread): JMethod {
  const id = nativeFrame(t, t.native!.depth() - 1).method;
  const m = jvm.tables?.methodById(id);
  if (m === undefined) throw new Error(`method id ${id} is not one of this virtual machine's`);
  return m;
}

/** The exception `e` (a PendingThrow, a JavaThrowable) as class and message; any other error is the driver's own and propagates. */
function describe(jvm: Jvm, e: unknown): NativeException {
  if (e instanceof PendingThrow) return { cls: e.cls, message: e.message ?? null };
  if (e instanceof JavaThrowable) return objectException(jvm, e.obj);
  if (e instanceof LoadPending) throw new Error('the test driver cannot run Java code to load a class or link a constant');
  throw e;
}

/** A Java exception object as class and message. */
function objectException(jvm: Jvm, o: JObject): NativeException {
  return { cls: classOf(o).name, message: jvm.heap.jsString(jvm.getField(o, 'detailMessage', 'Ljava/lang/String;') as JObject | null) };
}

/**
 * The exception an EXIT_THROW_NEW names, with the message the TypeScript interpreter gives the same exception (built
 * here from the exit's details and the operand stack, which the loop leaves as it was before the instruction).
 */
function throwNewException(t: JThread, kind: number, detail: number): NativeException {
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
    case THROW_NEW_VERIFY:
      return { cls: 'java/lang/VerifyError', message: `a value used as what it is not (${detail | 0})` };
    default:
      return { cls: `THROW_NEW ${kind}`, message: null };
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
  [QUICK_NEEDS_INIT, [0xb2, 0xb3, 0xbb]],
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
 * resolves it, with the same errors in the same order, and quickens it. A static access or new of a class that is not
 * initialised becomes QUICK_NEEDS_INIT. Throws what resolution throws.
 */
function resolveInBlock(jvm: Jvm, t: JThread, m: JMethod, pc: number, op: number): void {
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
      return;
    }
    case 0x14: {
      const v = ldc2(cls, index);
      const big = typeof v === 'bigint' ? BigInt.asUintN(64, v) : doubleBits(v);
      quickenInBlock(m, pc, QUICK_LDC2_W, [Number(big & 0xffffffffn), Number(big >> 32n)]);
      return;
    }
    case 0xb2:
    case 0xb3:
    case 0xbb:
      quickenStaticOrNew(jvm, m, pc, op, index);
      return;
    case 0xb4:
    case 0xb5: {
      const fld = resolveField(jvm, cls, index);
      if (fld.isStatic) throw new PendingThrow('java/lang/IncompatibleClassChangeError', `Expected non-static field ${externalName(fld.cls.name)}.${fld.name}`);
      quickenInBlock(m, pc, (op === 0xb4 ? Q_GETFIELD : Q_PUTFIELD) + fieldKind(fld.desc), [16 + 8 * fld.slot]);
      return;
    }
    case 0xbc: {
      // as the TypeScript interpreter orders it: the count, then the array class
      if (stackInt(t, 1) < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
      const loader = jvm.loader;
      const type = NEWARRAY_TYPES[bytes[pc + 1]!] as 'Z' | 'C' | 'F' | 'D' | 'B' | 'S' | 'I' | 'J';
      quickenInBlock(m, pc, QUICK_NEWARRAY, [loader.arrayOf(loader.primitive(type)).classId]);
      return;
    }
    case 0xbd: {
      // as the TypeScript interpreter orders it: the class, the count, then the array class
      const component = resolveClass(jvm, cls, index);
      if (stackInt(t, 1) < 0) throw new PendingThrow('java/lang/NegativeArraySizeException');
      quickenInBlock(m, pc, QUICK_ANEWARRAY, [jvm.loader.arrayOf(component).classId]);
      return;
    }
    case 0xc0:
    case 0xc1:
      quickenInBlock(m, pc, op === 0xc0 ? QUICK_CHECKCAST : QUICK_INSTANCEOF, [resolveClass(jvm, cls, index).classId]);
      return;
    default:
      throw new Error(`the C loop asked to resolve opcode 0x${op.toString(16)} at pc ${pc} of ${m.nativeKey}`);
  }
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
 * form and answers true (it runs again). While the class's initialisation is in progress on `t` itself, the
 * instruction is carried out here, unquickened, and the frame resumes after it (false). Throws the initialisation's
 * exception (ExceptionInInitializerError, NoClassDefFoundError for a class whose initialisation failed before).
 */
function initThenQuicken(jvm: Jvm, t: JThread, m: JMethod, pc: number, id: number): boolean {
  const c = classForId(id);
  if (c === undefined) throw new Error(`class id ${id} names no class`);
  const word = U32[(codeFor(m) >>> 2) + pc + 2]!;
  const op = word >>> 16;
  const index = word & 0xffff;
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
      if (reason === 'budget') jvm.collect();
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
    jvm.collect();
  }
}
