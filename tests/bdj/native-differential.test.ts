/*
 * Original code for Seikou: the C instruction loop against the TypeScript interpreter. Each test assembles methods,
 * runs each in a TypeScript-mode Jvm through the real interpreter and in a native-mode Jvm through the C loop
 * (native/driver.ts), and expects the same: the same return value, bit for bit (a float or a double compared by its
 * bits, except that any NaN equals any NaN: NaN bit patterns are not compared, since Java defines no arithmetic NaN's
 * payload and a JavaScript number need not keep one; the one rule Java does give for a NaN's bits, that fneg and
 * dneg flip only the sign, is checked in C on raw slot bits that never pass through a number), or the same exception
 * at the same pc (its class and message), or, stopped by the budget, the same pc. Both Jvms run on one heap, on the C module's memory. Every
 * method also passes through the code check before C runs it (codeFor); a rejection fails the comparison.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { constants as zlibConstants, deflateRawSync, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryBacking } from '@seikou/bdj/jvm/block';
import { Jvm, type VerifyMode } from '@seikou/bdj/jvm/jvm';
import type { JClass, JMethod } from '@seikou/bdj/jvm/loader';
import { Invoke, complete, execute, setBytecodeProfile, setUnwindObserver, type BytecodeProfile, type Frame } from '@seikou/bdj/jvm/interpreter';
import { bytes, chars, classOf, ints, monitorOf, nativeData } from '@seikou/bdj/jvm/object';
import { I32, STRESS, U32, classForId, collectNow, collectionCount, createHeapOn, heapBlockSizes, resetHeap, type HeapSizes } from '@seikou/bdj/jvm/store';
import { JThread } from '@seikou/bdj/jvm/threads';
import { JavaThrowable, type JValue } from '@seikou/bdj/jvm/values';
import { DECLINE, codeChecksum } from '@seikou/bdj/jvm/natives/intrinsics/common';
import { callExitForTests, executeMethodNative, executeNative, quickenInBlock } from '@seikou/bdj/jvm/native/driver';
import { CLASS_COMPONENT, C_CALL_CLONE_ARRAY, C_CALL_COPY_OF_RANGE_CHARS, C_CALL_FILL_RECT, C_CALL_RECTANGLE_INTERSECTION, C_CALL_STRING_FROM_BYTES, HEAP_ALLOCATIONS, HEAP_ROOM, HEAP_TOP, HEAP_USED, C_CALL_ARRAY_LIST_GET, C_CALL_BACK_BUFFER_CLEAR, C_CALL_DIRECT_GET_RGB, C_CALL_DIS_READ_INT, C_CALL_DIS_READ_UNSIGNED_SHORT, C_CALL_MANIFEST_READ_LINE, C_CALL_ARRAYCOPY, C_CALL_B2I_BIG, C_CALL_BIG_ADD_ONE, C_CALL_BIG_DESTRUCTIVE_MUL_ADD, C_CALL_BIG_MUL_ADD, C_CALL_LOWER_CASE_HASH, C_CALL_NAME_IS_VALID, C_CALL_NORMALIZE, C_CALL_PARSE_INT, C_CALL_SHA_COMPRESS, C_CALL_TABLE_SIZE_FOR, C_CALL_DRAW_IMAGE, C_CALL_INFLATE_BYTES, C_CALL_DRAW_SPAN, C_CALL_RECTANGLE_INIT, EXIT_CALL, FRAME_FLAGS, FRAME_MARKER, METHOD_C_CALL, EXIT_INIT_CLASS, EXIT_RESOLVE, TABLE_CHUNK_RECORDS, FRAME_RECORD_BYTES, METHOD_SHAPE, QUICK_INVOKEINTERFACE, QUICK_INVOKESPECIAL, QUICK_INVOKESTATIC, QUICK_INVOKEVIRTUAL, THREAD_ENTRY_DEPTH, THREAD_VALUES, THREAD_PC, THREAD_SP, THREAD_BASE, THREAD_DEPTH, THREAD_FRAMES_CAPACITY, THREAD_FRAMES, THREAD_RECORD_BYTES, THREAD_TOKEN, EXIT_BUDGET, EXIT_RETURNED, EXIT_THROW, EXIT_THROW_NEW, METHOD_CODE, METHOD_CODE_LENGTH, METHOD_CODE_REJECTED, METHOD_FLAGS, HEAP_TABLE_CLASS, QUICK_CHECKCAST, QUICK_INSTANCEOF, QUICK_KIND_INT, QUICK_KIND_LONG, QUICK_LDC, QUICK_LDC2_W, QUICK_NEEDS_INIT, QUICK_NEW, THROW_NEW_VERIFY } from '@seikou/bdj/jvm/native/layout';
import { loadNativeModule, type WasmNativeModule } from '@seikou/bdj/jvm/native/module';
import { cCallCounts, type CCallCount } from '@seikou/bdj/jvm/native/kernels';
import { classRecordAt, codeFor, codeRejection, failTableAllocation, tableCounters, tableLoneMethod, methodRecordAt, recordIsAssignable, recordSelectInterface, recordSelectVirtual } from '@seikou/bdj/jvm/native/tables';
import { createNativeThread, nativeFrame, nativeRecord, popNativeFrame, pushNativeFrame, pushNativeMarker, setNativeFramePc, setNativeSp, writeSlot } from '@seikou/bdj/jvm/native/threads-native';
import { VirtualClock, assembleClass, keepAlive, type AsmClassOptions, type AsmMethod, type Const } from '../helpers/jvm-asm';
import { readNativeModule } from '../helpers/bdj-native';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../packages/bdj-classlib/libbluray-j2se.jar'),
  jar('../../packages/bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../packages/bdj-classlib/rt-bdj.jar'),
];
const SIZES: HeapSizes = { initial: 32 * 1024 * 1024, max: 128 * 1024 * 1024 };


// --- a small assembler with labels ---------------------------------------------------------------------------------

/** One item of code: a byte, a label's place, a branch to a label, or a whole switch instruction. */
type Item =
  | number
  | { readonly at: string }
  | { readonly jump: number; readonly to: string }
  | { readonly jumpWide: number; readonly to: string }
  | { readonly table: { readonly low: number; readonly targets: readonly string[]; readonly dflt: string } }
  | { readonly lookup: { readonly pairs: readonly (readonly [number, string])[]; readonly dflt: string } };

const be4 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const be2 = (v: number): number[] => [(v >>> 8) & 0xff, v & 0xff];

/** The bytes of `items`, branches and switch tables resolved (a switch's padding follows its own pc). */
function asm(items: readonly Item[]): number[] {
  const size = (it: Item, pc: number): number => {
    if (typeof it === 'number') return 1;
    if ('at' in it) return 0;
    if ('jump' in it) return 3;
    if ('jumpWide' in it) return 5;
    const pad = 3 - (pc & 3);
    if ('table' in it) return 1 + pad + 12 + 4 * it.table.targets.length;
    return 1 + pad + 8 + 8 * it.lookup.pairs.length;
  };
  const labels = new Map<string, number>();
  let pc = 0;
  for (const it of items) {
    if (typeof it === 'object' && 'at' in it) labels.set(it.at, pc);
    pc += size(it, pc);
  }
  const to = (name: string): number => {
    const v = labels.get(name);
    if (v === undefined) throw new Error(`no label ${name}`);
    return v;
  };
  const out: number[] = [];
  for (const it of items) {
    const here = out.length;
    if (typeof it === 'number') out.push(it & 0xff);
    else if ('at' in it) continue;
    else if ('jump' in it) out.push(it.jump, ...be2(to(it.to) - here));
    else if ('jumpWide' in it) out.push(it.jumpWide, ...be4(to(it.to) - here));
    else {
      out.push('table' in it ? 0xaa : 0xab);
      while ((out.length & 3) !== 0) out.push(0);
      if ('table' in it) {
        const t = it.table;
        out.push(...be4(to(t.dflt) - here), ...be4(t.low), ...be4(t.low + t.targets.length - 1));
        for (const target of t.targets) out.push(...be4(to(target) - here));
      } else {
        const l = it.lookup;
        out.push(...be4(to(l.dflt) - here), ...be4(l.pairs.length));
        for (const [k, target] of l.pairs) out.push(...be4(k), ...be4(to(target) - here));
      }
    }
  }
  return out;
}

// --- opcodes -------------------------------------------------------------------------------------------------------

const NOP = 0x00, ACONST_NULL = 0x01, ICONST_0 = 0x03, LCONST_0 = 0x09, BIPUSH = 0x10, SIPUSH = 0x11, LDC_W = 0x13;
const ILOAD = 0x15, LLOAD = 0x16, FLOAD = 0x17, DLOAD = 0x18, ALOAD = 0x19;
const ISTORE = 0x36, LSTORE = 0x37, FSTORE = 0x38, DSTORE = 0x39, ASTORE = 0x3a;
const IADD = 0x60, LADD = 0x61, IMUL = 0x68, LMUL = 0x69, ISHR = 0x7a, LSHL = 0x79, IINC = 0x84, I2L = 0x85;
const IF_ICMPGE = 0xa2, GOTO = 0xa7, JSR = 0xa8, RET = 0xa9;
const IRETURN = 0xac, LRETURN = 0xad, FRETURN = 0xae, DRETURN = 0xaf, ARETURN = 0xb0, RETURN = 0xb1;
const WIDE = 0xc4, GOTO_W = 0xc8, JSR_W = 0xc9;

/** A method's argument and return kinds by descriptor letter. */
type Kind = 'I' | 'J' | 'F' | 'D' | 'L';
const OBJ = 'Ljava/lang/Object;';
const descOf = (k: Kind): string => (k === 'L' ? OBJ : k);
const wide = (k: Kind): boolean => k === 'J' || k === 'D';
const LOAD: Record<Kind, number> = { I: ILOAD, J: LLOAD, F: FLOAD, D: DLOAD, L: ALOAD };
const STORE: Record<Kind, number> = { I: ISTORE, J: LSTORE, F: FSTORE, D: DSTORE, L: ASTORE };
const RETURNS: Record<Kind, number> = { I: IRETURN, J: LRETURN, F: FRETURN, D: DRETURN, L: ARETURN };
/** The first of each kind's four `_<n>` load and store forms. */
const LOAD_N: Record<Kind, number> = { I: 0x1a, J: 0x1e, F: 0x22, D: 0x26, L: 0x2a };
const STORE_N: Record<Kind, number> = { I: 0x3b, J: 0x3f, F: 0x43, D: 0x47, L: 0x4b };

/** Code that loads arguments of `kinds` (a static method's, from local 0) with the indexed load forms. */
function loadArgs(kinds: readonly Kind[]): number[] {
  const out: number[] = [];
  let slot = 0;
  for (const k of kinds) {
    out.push(LOAD[k], slot);
    slot += wide(k) ? 2 : 1;
  }
  return out;
}
const slotsOf = (kinds: readonly Kind[]): number => kinds.reduce((n, k) => n + (wide(k) ? 2 : 1), 0);

// --- operands ------------------------------------------------------------------------------------------------------

/** A seeded generator (mulberry32): the same operands on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

const INT_MIN = -2147483648, INT_MAX = 2147483647;
const LONG_MIN = -(2n ** 63n), LONG_MAX = 2n ** 63n - 1n;
const INT_EXTREMES: readonly number[] = [0, 1, -1, INT_MIN, INT_MAX, 31, 32, 33, 63, 64];
const LONG_EXTREMES: readonly bigint[] = [0n, 1n, -1n, LONG_MIN, LONG_MAX, 31n, 32n, 33n, 63n, 64n, 65n];
const DOUBLE_EXTREMES: readonly number[] = [
  0, -0, 1, -1, Number.MIN_VALUE, -Number.MIN_VALUE, Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, NaN,
  2 ** 31, 2 ** 31 - 1, -(2 ** 31) - 1, -(2 ** 31), 2147483647.5, -2147483648.5, 2 ** 63, -(2 ** 63), 9223372036854774784, 1e30, -1e30, 0.5, -2.5,
];
const F32_MIN = 1.401298464324817e-45, F32_MAX = 3.4028234663852886e38;
const FLOAT_EXTREMES: readonly number[] = [
  ...new Set([
    0, -0, 1, -1, F32_MIN, -F32_MIN, F32_MAX, -F32_MAX, Infinity, -Infinity, NaN,
    2 ** 31, -(2 ** 31), 2147483520, -2147483904, 2 ** 63, -(2 ** 63), 9223371487098961920, 1e30, -1e30, 0.5, -2.5, 1.17549435e-38,
  ].map(Math.fround)),
];

const f64 = new Float64Array(1);
const u32x2 = new Uint32Array(f64.buffer);
const f32 = new Float32Array(1);
const u32x1 = new Uint32Array(f32.buffer);

function randomInt(r: () => number): number {
  switch (r() % 4) {
    case 0: return r() | 0;
    case 1: return (r() % 201) - 100;
    case 2: return ((1 << (r() % 32)) + (r() % 3) - 1) | 0;
    default: return -(r() % 70) | 0;
  }
}
function randomLong(r: () => number): bigint {
  switch (r() % 4) {
    case 0: return BigInt.asIntN(64, (BigInt(r()) << 32n) | BigInt(r()));
    case 1: return BigInt((r() % 201) - 100);
    case 2: return BigInt.asIntN(64, (1n << BigInt(r() % 64)) + BigInt((r() % 3) - 1));
    default: return BigInt(r() | 0);
  }
}
function randomDouble(r: () => number): number {
  switch (r() % 3) {
    case 0:
      u32x2[0] = r();
      u32x2[1] = r();
      return f64[0]!;
    case 1:
      return ((r() / 2 ** 32) - 0.5) * 2 ** ((r() % 140) - 70);
    default:
      return (r() % 2001) - 1000 + (r() % 4) / 4;
  }
}
function randomFloat(r: () => number): number {
  if (r() % 3 === 0) {
    u32x1[0] = r();
    return f32[0]!;
  }
  return Math.fround(randomDouble(r));
}
const RANDOM: Record<Exclude<Kind, 'L'>, (r: () => number) => JValue> = { I: randomInt, J: randomLong, F: randomFloat, D: randomDouble };
const EXTREMES: Record<Exclude<Kind, 'L'>, readonly JValue[]> = { I: INT_EXTREMES, J: LONG_EXTREMES, F: FLOAT_EXTREMES, D: DOUBLE_EXTREMES };

/** Operand tuples of `kinds`: every combination of the extremes (one or two operands), then `count` seeded random ones. */
function tuples(kinds: readonly Exclude<Kind, 'L'>[], seed: number, count = 200): JValue[][] {
  const out: JValue[][] = [];
  if (kinds.length === 1) for (const a of EXTREMES[kinds[0]!]) out.push([a]);
  else if (kinds.length === 2) for (const a of EXTREMES[kinds[0]!]) for (const b of EXTREMES[kinds[1]!]) out.push([a, b]);
  const r = rng(seed);
  for (let i = 0; i < count; i++) {
    // a random operand next to an extreme now and then, and equal operands, as well as two random ones
    const t = kinds.map((k) => (r() % 5 === 0 ? EXTREMES[k][r() % EXTREMES[k].length]! : RANDOM[k](r)));
    if (kinds.length === 2 && kinds[0] === kinds[1] && r() % 10 === 0) t[1] = t[0]!;
    out.push(t);
  }
  return out;
}

// --- the two modes -------------------------------------------------------------------------------------------------

let native: WasmNativeModule;
let tsJvm: Jvm;
let nJvm: Jvm;
/** The native thread every native run reuses. */
let nThread: JThread;
let nextId = 2_000_000;
/** Objects for reference operands, on the shared heap. */
let objA: number;
let objB: number;

function newJvm(module?: NativeModule, verify?: VerifyMode, library = false): Jvm {
  const clock = new VirtualClock();
  return new Jvm({
    bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, native: module ?? null,
    ...(verify ? { verify } : {}),
    // the class library's intrinsics, and the file system and toolkit a boot needs (the AWT classes' initialisers read them)
    ...(library ? {
      extraIntrinsics: registerClassLibraryIntrinsics,
      vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(BOOT[2]!), nowMs: () => 0 }),
      systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]),
    } : {}),
  });
}

/**
 * Pairs of Jvms (with the native thread) of a stated verification mode, or with the class library's intrinsics
 * ('library'), made on the file's heap when first asked for.
 */
const modePairs = new Map<VerifyMode | 'library', { readonly ts: Jvm; readonly n: Jvm; readonly thread: JThread }>();

/**
 * Runs `fn` with tsJvm, nJvm and nThread standing for a pair of Jvms whose verification mode is `verify`, whatever
 * the environment asks of the file's own pair: for a test whose methods break a rule on purpose, so that what it
 * asserts does not depend on BDJ_VERIFY. With 'library', a pair (of the environment's mode) that has the class
 * library's intrinsics, for the calls whose TypeScript twin is one of them (bootLibraryPair boots it first).
 */
function withVerify<T>(verify: VerifyMode | 'library', fn: () => T): T {
  let p = modePairs.get(verify);
  if (p === undefined) {
    const thread = new JThread(nextId++, null);
    const mode = verify === 'library' ? undefined : verify;
    const n = newJvm(native, mode, verify === 'library');
    expect(createNativeThread(n, thread)).not.toBeNull();
    p = { ts: newJvm(undefined, mode, verify === 'library'), n, thread };
    modePairs.set(verify, p);
  }
  const saved = { ts: tsJvm, n: nJvm, thread: nThread };
  tsJvm = p.ts;
  nJvm = p.n;
  nThread = p.thread;
  try {
    return fn();
  } finally {
    tsJvm = saved.ts;
    nJvm = saved.n;
    nThread = saved.thread;
  }
}

/**
 * Makes the 'library' pair of withVerify, boots both its Jvms and initialises there the class library's classes the
 * tests use whose initialisers need a booted Jvm and a Java thread.
 */
async function bootLibraryPair(): Promise<void> {
  if (modePairs.has('library')) return;
  const p = withVerify('library', () => ({ ts: tsJvm, n: nJvm }));
  for (const jvm of [p.ts, p.n]) {
    await jvm.boot();
    // the AWT classes the tests make, initialised on a thread of the Jvm's own (their initialisers read its Java thread),
    // and the decoder String(byte[], int, int, String)'s twin waits for (which a title's first decode with a name makes)
    for (const name of ['java.awt.Rectangle', 'java.lang.StringCoding', 'java.lang.StringCoding$StringDecoder', 'sun.nio.cs.UTF_8']) {
      await jvm.callStatic('java/lang/Class', 'forName', '(Ljava/lang/String;)Ljava/lang/Class;', [jvm.heap.intern(name)]);
    }
  }
}

/** The same class in both Jvms. */
interface Pair {
  readonly ts: JClass;
  readonly nat: JClass;
}

let classCount = 0;
/** Defines a class of `methods` (named uniquely) in both Jvms, as a class of the class library, with `statics`, a superclass and `opts`. */
function defineBoth(methods: readonly AsmMethod[], name = `d/C${classCount++}`, statics: readonly [string, string][] = [], superName?: string, opts?: AsmClassOptions): Pair {
  const bytes = assembleClass(name, methods, statics, superName, opts);
  tsJvm.loader.defineLibraryClass(name, bytes);
  nJvm.loader.defineLibraryClass(name, bytes);
  return { ts: tsJvm.loader.loadBoot(name)!, nat: nJvm.loader.loadBoot(name)! };
}

/** How a run ended, in terms both modes share. */
type Outcome =
  | { readonly kind: 'value'; readonly value: JValue | undefined; readonly used?: number }
  | { readonly kind: 'throw'; readonly cls: string; readonly message: string | null; readonly pc: number }
  | { readonly kind: 'budget'; readonly pc: number };

/** The thread runTs runs, whose values are roots of tsJvm's collections while it runs (it is not the scheduler's). */
let tsThread: JThread | null = null;

/**
 * Runs `m` in the TypeScript interpreter on a thread of its own, with `budget` instructions at most. A slice the
 * interpreter ends for want of room is followed by a collection, as the scheduler makes, and the run goes on.
 */
function runTs(m: JMethod, args: readonly JValue[], budget = 1e9, count = false): Outcome {
  const t = new JThread(nextId++, null);
  tsThread = t;
  let value: JValue | undefined;
  let thrown: number | null = null;
  let throwPc = -1;
  complete(tsJvm, t, new Invoke(m, args, (ret) => ((value = ret), undefined), (e) => ((thrown = e), undefined)));
  setUnwindObserver((_e, method) => {
    // the last time the unwind passes through m: where the exception finally left it (a finally may rethrow)
    if (method === m) throwPc = (t.frames[t.frames.length - 1] as Frame).pc;
  });
  const profile: BytecodeProfile | null = count ? { bytecodes: new Map(), calls: new Map() } : null;
  setBytecodeProfile(profile);
  let reason;
  try {
    for (;;) {
      reason = execute(tsJvm, t, budget);
      if (reason !== 'budget' || t.allocFailedAt < 0) break;
      tsJvm.collect();
    }
  } finally {
    setUnwindObserver(null);
    setBytecodeProfile(null);
    tsThread = null;
  }
  if (reason === 'budget') return { kind: 'budget', pc: (t.frames[t.frames.length - 1] as Frame).pc };
  if (reason !== 'finished') throw new Error(`the TypeScript run of ${m.nativeKey} ended ${reason}`);
  if (thrown !== null) {
    const message = tsJvm.heap.jsString(tsJvm.getField(thrown, 'detailMessage', 'Ljava/lang/String;') as number | null);
    return { kind: 'throw', cls: classOf(thrown).name, message, pc: throwPc };
  }
  return { kind: 'value', value, ...(profile ? { used: profile.bytecodes.get(m) ?? 0 } : {}) };
}

/** Runs `m` in C through the driver on the reused native thread. */
function runNative(m: JMethod, args: readonly JValue[], budget = 1e9, slice?: number): Outcome {
  const o = executeMethodNative(nJvm, native, m, args, { thread: nThread, budget, ...(slice !== undefined ? { slice } : {}) });
  if (o.exit === 'rejected') throw new Error(`the code check rejected ${m.nativeKey}: ${o.reason}`);
  if (o.exit === EXIT_BUDGET) return { kind: 'budget', pc: o.pc };
  if (o.exit === EXIT_THROW_NEW || o.exit === EXIT_THROW) return { kind: 'throw', cls: o.exception!.cls, message: o.exception!.message, pc: o.pc };
  expect(o.exit).toBe(EXIT_RETURNED);
  return { kind: 'value', value: o.value, used: budget - o.budgetLeft };
}

/** Equal values: numbers bit for bit by Object.is, but any NaN equals any NaN. */
function sameValue(a: JValue | undefined, b: JValue | undefined): boolean {
  if (typeof a === 'number' && typeof b === 'number') return (a !== a && b !== b) || Object.is(a, b);
  return a === b;
}

function sameOutcome(a: Outcome, b: Outcome): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'value') return sameValue(a.value, (b as typeof a).value);
  if (a.kind === 'throw') return a.cls === (b as typeof a).cls && a.message === (b as typeof a).message && a.pc === (b as typeof a).pc;
  return a.pc === (b as typeof a).pc;
}

const show = (o: Outcome): string => JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : typeof v === 'number' && !Number.isFinite(v) ? String(v) : Object.is(v, -0) ? '-0' : v));
const showArgs = (args: readonly JValue[]): string => args.map((a) => (typeof a === 'bigint' ? `${a}n` : Object.is(a, -0) ? '-0' : String(a))).join(', ');

/** The counts of what the file ran, for the summary at its end. */
const counts = { methods: 0, tuples: 0 };

/**
 * The slices every tuple also runs in natively, beside the default: the C loop stops every 1, 2, 3 or 7 instructions
 * (unwinds included, which count too) and the driver resumes it, so a run resumed anywhere, in the middle of a call,
 * a return or an unwind, must end as the whole run does.
 */
const SLICES: readonly number[] = [1, 2, 3, 7];

/**
 * Runs method `name``desc` of `pair` with every tuple in both modes and expects the same outcome for each, natively
 * also in each of `slices`; returns the outcomes (the TypeScript mode's).
 */
function sameInBothModes(pair: Pair, name: string, desc: string, argTuples: readonly (readonly JValue[])[], slices: readonly number[] = SLICES): Outcome[] {
  const tm = pair.ts.methods.get(name + desc);
  const nm = pair.nat.methods.get(name + desc);
  if (tm === undefined || nm === undefined) throw new Error(`no method ${name}${desc}`);
  counts.methods++;
  const wrong: string[] = [];
  const outcomes: Outcome[] = [];
  for (const args of argTuples) {
    counts.tuples++;
    const a = runTs(tm, args);
    let b: Outcome;
    try {
      b = runNative(nm, args);
    } catch (e) {
      wrong.push(`${name}${desc}(${showArgs(args)}): TypeScript ${show(a)}, C ${(e as Error).message}`);
      continue;
    }
    if (!sameOutcome(a, b)) wrong.push(`${name}${desc}(${showArgs(args)}): TypeScript ${show(a)}, C ${show(b)}`);
    // each sliced run beside a run in TypeScript, so that both modes go through the same runs (a class's failed
    // initialisation, say, answers differently the second time)
    for (const slice of slices) {
      const a2 = runTs(tm, args);
      let c: Outcome;
      try {
        c = runNative(nm, args, 1e9, slice);
      } catch (e) {
        wrong.push(`${name}${desc}(${showArgs(args)}) in slices of ${slice}: TypeScript ${show(a2)}, C ${(e as Error).message}`);
        continue;
      }
      if (!sameOutcome(a2, c)) wrong.push(`${name}${desc}(${showArgs(args)}) in slices of ${slice}: TypeScript ${show(a2)}, C ${show(c)}`);
    }
    outcomes.push(a);
  }
  expect(wrong.slice(0, 8), `${wrong.length} of ${argTuples.length} differ`).toEqual([]);
  return outcomes;
}

beforeAll(async () => {
  resetHeap();
  native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
  createHeapOn(SIZES, memoryBacking(native.memory));
  tsJvm = newJvm();
  nJvm = newJvm(native);
  tsJvm.natives.addRoots({
    roots: (exact, maybe) => {
      // the objects the tuples pass, kept for the whole file (a link that finds no room for its tables collects)
      if (objA !== undefined) exact(objA);
      if (objB !== undefined) exact(objB);
      const t = tsThread;
      if (t === null) return;
      for (const v of t.values) if (typeof v === 'number') maybe(v);
      for (let i = 0; i < t.held.length; i += 2) maybe(t.held[i]!);
    },
  });
  nThread = new JThread(nextId++, null);
  expect(createNativeThread(nJvm, nThread)).not.toBeNull();
  const object = tsJvm.loader.loadBoot('java/lang/Object')!;
  objA = tsJvm.heap.newObject(object);
  objB = tsJvm.heap.newObject(object);
}, 120_000);

afterAll(() => {
  nThread.state = 'terminated';
  tsJvm.dispose();
  nJvm.dispose();
  for (const p of modePairs.values()) {
    p.thread.state = 'terminated';
    p.ts.dispose();
    p.n.dispose();
  }
  resetHeap();
  console.log(`native differential: ${counts.methods} methods, ${counts.tuples} operand tuples`);
});

// --- the tests -----------------------------------------------------------------------------------------------------

describe('fmod', () => {
  it('equals JavaScript % on doubles, bit for bit, over edges and random pairs', () => {
    const r = rng(7);
    const xs: number[] = [...DOUBLE_EXTREMES, 3, -3, 7.5, 1e-310, -1e-310, 2.2250738585072014e-308, 5e-324 * 3];
    let n = 0;
    const wrong: string[] = [];
    const check = (x: number, y: number): void => {
      n++;
      const want = x % y;
      const got = native.fmod(x, y);
      if (!((want !== want && got !== got) || Object.is(want, got))) wrong.push(`${x} % ${y}: ${want}, C ${got}`);
    };
    for (const x of xs) for (const y of xs) check(x, y);
    for (let i = 0; i < 300_000; i++) {
      const y = randomDouble(r);
      // near multiples of y as well as anything: the long division's every step
      const x = i % 3 === 0 ? y * ((r() % 100000) - 50000) + randomDouble(r) * 1e-6 : randomDouble(r);
      check(x, y);
    }
    expect(wrong.slice(0, 8), `${wrong.length} of ${n}`).toEqual([]);
  });

  it('equals Math.fround of % on floats, bit for bit', () => {
    const r = rng(8);
    const xs = [...FLOAT_EXTREMES, Math.fround(3), Math.fround(-7.25), Math.fround(1e-40), Math.fround(-1e-44)];
    let n = 0;
    const wrong: string[] = [];
    const check = (x: number, y: number): void => {
      n++;
      // the exact remainder of two floats is a float: % on the two as doubles is exact, and fround leaves it as it is
      const want = Math.fround(x % y);
      const got = native.fmodf(x, y);
      if (!((want !== want && got !== got) || Object.is(want, got))) wrong.push(`${x} % ${y}: ${want}, C ${got}`);
    };
    for (const x of xs) for (const y of xs) check(x, y);
    for (let i = 0; i < 300_000; i++) {
      const y = randomFloat(r);
      const x = i % 3 === 0 ? Math.fround(y * ((r() % 2000) - 1000) + randomFloat(r) * 1e-3) : randomFloat(r);
      check(x, y);
    }
    expect(wrong.slice(0, 8), `${wrong.length} of ${n}`).toEqual([]);
  });
});

/** An operator applied to arguments of `args` and returned as `ret`: one generated method. */
interface OpCase {
  readonly name: string;
  readonly op: number;
  readonly args: readonly Exclude<Kind, 'L'>[];
  readonly ret: Kind;
}

const op = (name: string, opcode: number, args: string, ret: Kind): OpCase => ({ name, op: opcode, args: [...args] as Exclude<Kind, 'L'>[], ret });
const OPS: readonly OpCase[] = [
  op('iadd', 0x60, 'II', 'I'), op('ladd', 0x61, 'JJ', 'J'), op('fadd', 0x62, 'FF', 'F'), op('dadd', 0x63, 'DD', 'D'),
  op('isub', 0x64, 'II', 'I'), op('lsub', 0x65, 'JJ', 'J'), op('fsub', 0x66, 'FF', 'F'), op('dsub', 0x67, 'DD', 'D'),
  op('imul', 0x68, 'II', 'I'), op('lmul', 0x69, 'JJ', 'J'), op('fmul', 0x6a, 'FF', 'F'), op('dmul', 0x6b, 'DD', 'D'),
  op('idiv', 0x6c, 'II', 'I'), op('ldiv', 0x6d, 'JJ', 'J'), op('fdiv', 0x6e, 'FF', 'F'), op('ddiv', 0x6f, 'DD', 'D'),
  op('irem', 0x70, 'II', 'I'), op('lrem', 0x71, 'JJ', 'J'), op('frem', 0x72, 'FF', 'F'), op('drem', 0x73, 'DD', 'D'),
  op('ineg', 0x74, 'I', 'I'), op('lneg', 0x75, 'J', 'J'), op('fneg', 0x76, 'F', 'F'), op('dneg', 0x77, 'D', 'D'),
  op('ishl', 0x78, 'II', 'I'), op('lshl', 0x79, 'JI', 'J'), op('ishr', 0x7a, 'II', 'I'), op('lshr', 0x7b, 'JI', 'J'),
  op('iushr', 0x7c, 'II', 'I'), op('lushr', 0x7d, 'JI', 'J'), op('iand', 0x7e, 'II', 'I'), op('land', 0x7f, 'JJ', 'J'),
  op('ior', 0x80, 'II', 'I'), op('lor', 0x81, 'JJ', 'J'), op('ixor', 0x82, 'II', 'I'), op('lxor', 0x83, 'JJ', 'J'),
  op('i2l', 0x85, 'I', 'J'), op('i2f', 0x86, 'I', 'F'), op('i2d', 0x87, 'I', 'D'), op('l2i', 0x88, 'J', 'I'),
  op('l2f', 0x89, 'J', 'F'), op('l2d', 0x8a, 'J', 'D'), op('f2i', 0x8b, 'F', 'I'), op('f2l', 0x8c, 'F', 'J'),
  op('f2d', 0x8d, 'F', 'D'), op('d2i', 0x8e, 'D', 'I'), op('d2l', 0x8f, 'D', 'J'), op('d2f', 0x90, 'D', 'F'),
  op('i2b', 0x91, 'I', 'I'), op('i2c', 0x92, 'I', 'I'), op('i2s', 0x93, 'I', 'I'), op('lcmp', 0x94, 'JJ', 'I'),
  op('fcmpl', 0x95, 'FF', 'I'), op('fcmpg', 0x96, 'FF', 'I'), op('dcmpl', 0x97, 'DD', 'I'), op('dcmpg', 0x98, 'DD', 'I'),
];

const methodDesc = (args: readonly Kind[], ret: Kind | 'V'): string => `(${args.map(descOf).join('')})${ret === 'V' ? 'V' : descOf(ret)}`;

describe('arithmetic, logic, conversions and comparisons', () => {
  let pair: Pair;
  beforeAll(() => {
    pair = defineBoth(OPS.map((o) => ({ name: o.name, desc: methodDesc(o.args, o.ret), maxLocals: slotsOf(o.args), maxStack: 4, code: [...loadArgs(o.args), o.op, RETURNS[o.ret]] })));
  });
  OPS.forEach((o, i) => {
    it(`${o.name} on extremes and 200 random operand tuples`, () => {
      sameInBothModes(pair, o.name, methodDesc(o.args, o.ret), tuples(o.args, 1000 + i));
    });
  });

  it('a division by zero throws ArithmeticException at the same pc, past instructions before it', () => {
    const pair2 = defineBoth([
      { name: 'i', desc: '(II)I', maxLocals: 2, code: [NOP, ...loadArgs(['I', 'I']), NOP, 0x6c, IRETURN] },
      { name: 'r', desc: '(JJ)J', maxLocals: 4, code: [...loadArgs(['J', 'J']), 0x71, LRETURN] },
    ]);
    const o = sameInBothModes(pair2, 'i', '(II)I', [[5, 0], [INT_MIN, 0], [0, 0]]);
    expect(o.every((x) => x.kind === 'throw' && x.pc === 6 && x.cls === 'java/lang/ArithmeticException')).toBe(true);
    const p = sameInBothModes(pair2, 'r', '(JJ)J', [[5n, 0n], [LONG_MIN, -1n]]);
    expect(p[0]).toEqual({ kind: 'throw', cls: 'java/lang/ArithmeticException', message: '/ by zero', pc: 4 });
    expect(p[1]).toEqual({ kind: 'value', value: 0n });
  });

  it('conversions at their rounding and saturation edges', () => {
    const dBits = (x: number): bigint => ((f64[0] = x), (BigInt(u32x2[1]!) << 32n) | BigInt(u32x2[0]!));
    const dOf = (b: bigint): number => ((u32x2[0] = Number(b & 0xffffffffn)), (u32x2[1] = Number((b >> 32n) & 0xffffffffn)), f64[0]!);
    /** x and the doubles next to it on either side. */
    const dNear = (x: number): number[] => [dOf(dBits(x) - 1n), x, dOf(dBits(x) + 1n)];
    /** x (a float) and the floats next to it on either side. */
    const fNear = (x: number): number[] => {
      f32[0] = x;
      const b = u32x1[0]!;
      return [b - 1, b, b + 1].map((v) => ((u32x1[0] = v), f32[0]!));
    };
    const both = <T>(xs: T[], neg: (x: T) => T): T[] => [...xs, ...xs.map(neg)];
    // l2f: longs whose rounding to a double lands on a float's halfway point, so that rounding twice would differ
    const l2f = both([
      2n ** 60n + 2n ** 36n + 1n, 2n ** 60n + 2n ** 36n, 2n ** 60n + 2n ** 36n - 1n, 2n ** 60n + 3n * 2n ** 36n, 2n ** 62n + 2n ** 38n + 1n,
      2n ** 24n + 1n, 2n ** 24n + 3n, 2n ** 53n + 1n, 2n ** 40n + 2n ** 16n + 1n, LONG_MAX, 2n ** 63n - 2n ** 39n, 2n ** 63n - 2n ** 39n - 1n,
    ], (x) => -x).concat([LONG_MIN]);
    const l2d = both([2n ** 53n + 1n, 2n ** 53n + 3n, 2n ** 54n + 2n, 2n ** 54n + 6n, 2n ** 62n + 2n ** 9n, 2n ** 62n + 2n ** 9n + 1n, LONG_MAX], (x) => -x).concat([LONG_MIN]);
    // d2f: the float maximum and the halfway point above it, halfway points between floats, the subnormal boundaries
    const half = F32_MAX + 2 ** 103;
    const d2f = both([
      ...dNear(F32_MAX), ...dNear(half), ...dNear(2 ** -149), ...dNear(2 ** -150), ...dNear(3 * 2 ** -150),
      ...dNear(2 ** -126), ...dNear(2 ** -126 - 2 ** -150), ...dNear(1 + 2 ** -24), ...dNear(1 + 3 * 2 ** -24), 2 ** 128, Infinity,
    ], (x) => -x).concat([NaN]);
    // i2f: ties at and above 2^24
    const i2f = both([16777216, 16777217, 16777218, 16777219, 16777220, 33554433, 33554434, 33554435, 33554438, INT_MAX, INT_MAX - 64, INT_MAX - 63, 2 ** 30 + 64, 2 ** 30 + 65], (x) => -x).concat([INT_MIN, INT_MIN + 1]);
    // float and double to int and long: at and beside 2^31 and 2^63, either sign
    const fEdges = both([...fNear(2 ** 31), ...fNear(2 ** 63), ...fNear(2 ** 31 - 128), Infinity, 0.5, 1.5], (x) => -x).concat([NaN]);
    const dEdges = both([...dNear(2 ** 31), ...dNear(2 ** 31 - 1), ...dNear(2 ** 63), ...dNear(2 ** 63 - 1024), 2147483647.5, Infinity, 0.5], (x) => -x).concat([NaN]);
    const run = (name: string, values: JValue[]): void => {
      const o = OPS.find((x) => x.name === name)!;
      sameInBothModes(pair, name, methodDesc(o.args, o.ret), values.map((v) => [v]));
    };
    run('l2f', l2f);
    run('l2d', l2d);
    run('d2f', d2f);
    run('i2f', i2f);
    for (const name of ['f2i', 'f2l', 'f2d']) run(name, fEdges);
    for (const name of ['d2i', 'd2l']) run(name, dEdges);
  });
});

describe('raw bits', () => {
  it('fneg and dneg flip exactly the sign bit of a NaN with a payload, in C, on slot bits no number carries', () => {
    // the argument goes in as an int or a long, is loaded as a float or a double, negated, and comes back as an int
    // or a long: its bits are written and read as slot bits only
    const pair = defineBoth([
      { name: 'dneg', desc: '(J)J', maxLocals: 4, maxStack: 2, code: [DLOAD, 0, 0x77, DSTORE, 2, LLOAD, 2, LRETURN] },
      { name: 'fneg', desc: '(I)I', maxLocals: 2, maxStack: 1, code: [FLOAD, 0, 0x76, FSTORE, 1, ILOAD, 1, IRETURN] },
    ]);
    const dm = pair.nat.methods.get('dneg(J)J')!;
    const fm = pair.nat.methods.get('fneg(I)I')!;
    for (const bits of [0x7ff0000000000001n, 0x7ff8deadbeef0001n, 0x7fffffffffffffffn, BigInt.asIntN(64, 0xfff0000000000123n), BigInt.asIntN(64, 0xfff8000000000000n)]) {
      const o = executeMethodNative(nJvm, native, dm, [bits], { thread: nThread });
      expect(o, bits.toString(16)).toMatchObject({ exit: EXIT_RETURNED, value: BigInt.asIntN(64, bits ^ (1n << 63n)) });
    }
    for (const bits of [0x7f800001, 0x7fc12345, 0x7fffffff, 0xff800abc | 0, 0xffc00000 | 0]) {
      const o = executeMethodNative(nJvm, native, fm, [bits], { thread: nThread });
      expect(o, bits.toString(16)).toMatchObject({ exit: EXIT_RETURNED, value: (bits ^ 0x80000000) | 0 });
    }
  });
});

describe('the code check', () => {
  it('rejects a method whose store would land past its frame: no code is written and the loop never runs it', () => {
    // iconst_0; wide istore 65534; return, in a method of one local
    const pair = defineBoth([{ name: 'probe', desc: '()V', maxLocals: 1, maxStack: 1, code: [ICONST_0, WIDE, ISTORE, 0xff, 0xfe, RETURN] }]);
    const m = pair.nat.methods.get('probe()V')!;
    const o = executeMethodNative(nJvm, native, m, [], { thread: nThread });
    expect(o).toEqual({ exit: 'rejected', reason: 'pc 1: local 65534 past max_locals 1' });
    expect(codeFor(m)).toBe(0);
    expect(codeRejection(m)).toBe('pc 1: local 65534 past max_locals 1');
    const rec = methodRecordAt(m.id);
    expect(U32[(rec + METHOD_FLAGS) >>> 2]! & METHOD_CODE_REJECTED).toBe(METHOD_CODE_REJECTED);
    expect(U32[(rec + METHOD_CODE) >>> 2]).toBe(0);
  });

  it('accepts a finally compiled with jsr and ret, subroutines nested, and runs it as the TypeScript interpreter does', () => {
    const code = [
      0x1a, 0x3c, JSR, 0, 11, 0x1b, IRETURN, // 0 x = a; 2 jsr finally; 5 return x
      0x4d, JSR, 0, 5, 0x2c, 0xbf, // 7 the catch-all: keep the exception, jsr finally, throw it again
      0x4e, IINC, 1, 5, JSR, 0, 5, RET, 3, // 13 finally: x += 5, then the inner finally, ret
      ASTORE, 4, 0x1b, ICONST_0 + 3, IMUL, 0x3c, RET, 4, // 22 inner finally: x *= 3, ret
    ];
    const pair = defineBoth([{ name: 'f', desc: '(I)I', maxLocals: 5, maxStack: 2, code, handlers: [[0, 2, 7, null]] }]);
    const o = sameInBothModes(pair, 'f', '(I)I', [[0], [1], [-5], [INT_MAX], [INT_MIN]]);
    expect(o.map((x) => (x as { value: number }).value)).toEqual([0, 1, -5, INT_MAX, INT_MIN].map((a) => Math.imul((a + 5) | 0, 3)));
  });

  it('accepts a ret whose local was forged, and the C loop stops it with VerifyError, never jumping', () => {
    // x = a; jsr S; return 0 (at 5) ... S: keep the return address in local 2, then ret 1: local 1 holds the argument
    const tail = (ret: number[]): number[] => [0x1a, 0x3c, JSR, 0, 6, ICONST_0, IRETURN, NOP, 0x4d, ...ret];
    const pair = defineBoth([
      { name: 'ret', desc: '(I)I', maxLocals: 3, maxStack: 1, code: tail([RET, 1]) },
      { name: 'wideRet', desc: '(I)I', maxLocals: 3, maxStack: 1, code: tail([WIDE, RET, 0, 1]) },
      { name: 'noJsr', desc: '(I)I', maxLocals: 2, maxStack: 1, code: [0x1a, 0x3c, RET, 1] },
    ]);
    for (const name of ['ret', 'wideRet']) {
      const m = pair.nat.methods.get(`${name}(I)I`)!;
      // 5 follows the jsr: a ret may go there
      expect(executeMethodNative(nJvm, native, m, [5], { thread: nThread })).toMatchObject({ exit: EXIT_RETURNED, value: 0 });
      for (const forged of [0, 2, 3, 6, 7, 8, 9, 100, -1, INT_MIN]) {
        const o = executeMethodNative(nJvm, native, m, [forged], { thread: nThread });
        expect(o, `${name} to ${forged}`).toMatchObject({ exit: EXIT_THROW_NEW, exitA: THROW_NEW_VERIFY, pc: 9 });
        expect((o as { exitB: number }).exitB | 0).toBe(forged);
      }
    }
    const m = pair.nat.methods.get('noJsr(I)I')!;
    for (const forged of [0, 1, 2, 3, 4]) expect(executeMethodNative(nJvm, native, m, [forged], { thread: nThread })).toMatchObject({ exit: EXIT_THROW_NEW, exitA: THROW_NEW_VERIFY, pc: 2 });
  });
});

describe('constants', () => {
  it('every constant push, bipush and sipush over their whole ranges', () => {
    const methods: AsmMethod[] = [
      { name: 'null', desc: `()${OBJ}`, maxLocals: 0, code: [ACONST_NULL, ARETURN] },
      ...[-1, 0, 1, 2, 3, 4, 5].map((v) => ({ name: `i${v + 1}`, desc: '()I', maxLocals: 0, code: [0x03 + v, IRETURN] })),
      ...[0, 1].map((v) => ({ name: `l${v}`, desc: '()J', maxLocals: 0, code: [0x09 + v, LRETURN] })),
      ...[0, 1, 2].map((v) => ({ name: `f${v}`, desc: '()F', maxLocals: 0, code: [0x0b + v, FRETURN] })),
      ...[0, 1].map((v) => ({ name: `d${v}`, desc: '()D', maxLocals: 0, code: [0x0e + v, DRETURN] })),
      ...Array.from({ length: 256 }, (_, b) => ({ name: `b${b}`, desc: '()I', maxLocals: 0, code: [BIPUSH, b, IRETURN] })),
      ...[0x0000, 0x0001, 0x007f, 0x0080, 0x00ff, 0x0100, 0x7fff, 0x8000, 0x8001, 0xfffe, 0xffff, 0x1234, 0xabcd].map((s) => ({ name: `s${s}`, desc: '()I', maxLocals: 0, code: [SIPUSH, ...be2(s), IRETURN] })),
    ];
    const pair = defineBoth(methods);
    const outs = methods.map((m) => sameInBothModes(pair, m.name, m.desc, [[]])[0]);
    // and they are the constants themselves
    expect(outs.slice(0, 15).map((o) => (o!.kind === 'value' ? o!.value : o))).toEqual([null, -1, 0, 1, 2, 3, 4, 5, 0n, 1n, 0, 1, 2, 0, 1]);
    expect(outs[15 + 0x80]).toEqual({ kind: 'value', value: -128 });
    expect(outs[15 + 256 + 7]).toEqual({ kind: 'value', value: -32768 });
  });
});

describe('locals', () => {
  /** The value of each kind the store-then-load methods move. */
  const values = (k: Kind, seed: number): JValue[][] =>
    k === 'L' ? [[null], [objA], [objB]] : tuples([k], seed, 20);

  /** A store form and a load form of kind `k` at local `n`: `_<n>`, indexed or wide. */
  const forms = (k: Kind, n: number): { name: string; store: number[]; load: number[] }[] => {
    const out: { name: string; store: number[]; load: number[] }[] = [];
    if (n <= 3) out.push({ name: 'short', store: [STORE_N[k] + n], load: [LOAD_N[k] + n] });
    if (n <= 255) out.push({ name: 'indexed', store: [STORE[k], n], load: [LOAD[k], n] });
    out.push({ name: 'wide', store: [WIDE, STORE[k], ...be2(n)], load: [WIDE, LOAD[k], ...be2(n)] });
    return out;
  };

  for (const k of ['I', 'J', 'F', 'D', 'L'] as const) {
    it(`every load and store form of ${k}, up to the highest local a wide form reaches`, () => {
      // 65535 is the most locals a method has: an int-like value's highest local is 65534, a wide one's 65533
      const highest = wide(k) ? 65533 : 65534;
      const locals = [0, 1, 2, 3, 4, 200, 255, 256, 300, highest];
      const methods: AsmMethod[] = [];
      for (const n of locals) {
        const fs = forms(k, n);
        // every store form with every load form at the same local
        for (const s of fs) for (const l of fs) {
          methods.push({
            name: `m${n}_${s.name}_${l.name}`,
            desc: methodDesc([k], k),
            maxLocals: Math.max(n + (wide(k) ? 2 : 1), 2),
            maxStack: 2,
            code: [LOAD[k], 0, ...s.store, ...l.load, RETURNS[k]],
          });
        }
      }
      const pair = defineBoth(methods);
      for (const m of methods) {
        const outs = sameInBothModes(pair, m.name, m.desc, values(k, 77));
        // and the value comes back as it went in
        values(k, 77).forEach((args, i) => expect(sameValue((outs[i] as { value: JValue }).value, args[0]!)).toBe(true));
      }
    });
  }

  it('iinc and wide iinc with negative and 16-bit increments', () => {
    const methods: AsmMethod[] = [];
    for (const c of [-128, -1, 0, 1, 5, 127]) methods.push({ name: `i${c + 128}`, desc: '(I)I', maxLocals: 1, code: [IINC, 0, c & 0xff, ILOAD, 0, IRETURN] });
    for (const c of [-32768, -129, -1, 0, 1, 128, 255, 256, 32767, 12345]) {
      methods.push({ name: `w${c + 32768}`, desc: '(I)I', maxLocals: 1, code: [WIDE, IINC, 0, 0, ...be2(c), ILOAD, 0, IRETURN] });
      methods.push({ name: `h${c + 32768}`, desc: '(I)I', maxLocals: 301, code: [ILOAD, 0, WIDE, ISTORE, ...be2(300), WIDE, IINC, ...be2(300), ...be2(c), WIDE, ILOAD, ...be2(300), IRETURN] });
    }
    const pair = defineBoth(methods);
    for (const m of methods) sameInBothModes(pair, m.name, m.desc, tuples(['I'], 5, 40));
  });
});

describe('stack operations', () => {
  /** A form: the kinds on the stack before (bottom first) and, by index into them, what is there after. */
  interface Form {
    readonly name: string;
    readonly op: number;
    readonly before: readonly ('I' | 'J')[];
    readonly after: readonly number[];
  }
  const FORMS: readonly Form[] = [
    { name: 'pop', op: 0x57, before: ['I', 'I'], after: [0] },
    { name: 'pop2_1', op: 0x58, before: ['I', 'I', 'I'], after: [0] },
    { name: 'pop2_2', op: 0x58, before: ['I', 'J'], after: [0] },
    { name: 'dup', op: 0x59, before: ['I'], after: [0, 0] },
    { name: 'dup_x1', op: 0x5a, before: ['I', 'I'], after: [1, 0, 1] },
    { name: 'dup_x2_1', op: 0x5b, before: ['I', 'I', 'I'], after: [2, 0, 1, 2] },
    { name: 'dup_x2_2', op: 0x5b, before: ['J', 'I'], after: [1, 0, 1] },
    { name: 'dup2_1', op: 0x5c, before: ['I', 'I'], after: [0, 1, 0, 1] },
    { name: 'dup2_2', op: 0x5c, before: ['J'], after: [0, 0] },
    { name: 'dup2_x1_1', op: 0x5d, before: ['I', 'I', 'I'], after: [1, 2, 0, 1, 2] },
    { name: 'dup2_x1_2', op: 0x5d, before: ['I', 'J'], after: [1, 0, 1] },
    { name: 'dup2_x2_1', op: 0x5e, before: ['I', 'I', 'I', 'I'], after: [2, 3, 0, 1, 2, 3] },
    { name: 'dup2_x2_2', op: 0x5e, before: ['I', 'I', 'J'], after: [2, 0, 1, 2] },
    { name: 'dup2_x2_3', op: 0x5e, before: ['J', 'I', 'I'], after: [1, 2, 0, 1, 2] },
    { name: 'dup2_x2_4', op: 0x5e, before: ['J', 'J'], after: [1, 0, 1] },
    { name: 'swap', op: 0x5f, before: ['I', 'I'], after: [1, 0] },
  ];

  /** Distinct sentinels: ints that fit sipush, and longs with distinct high and low words. */
  const intSentinel = (i: number): number => 0x1111 * (i + 1) + 3;
  const longSentinel = (i: number): bigint => (BigInt(i + 5) << 32n) + BigInt(0x60 + i);

  /**
   * A method that pushes a bottom int, then the form's values, applies the operation, stores what is left into locals
   * and returns h = h * 31 + v over it, bottom first, as a long: a wrong order, a lost value or a value of the wrong
   * category changes it.
   */
  function method(f: Form): { m: AsmMethod; expected: bigint } {
    const before: ('I' | 'J')[] = ['I', ...f.before];
    const after = [0, ...f.after.map((i) => i + 1)];
    const code: number[] = [];
    const value = (i: number): bigint => (before[i] === 'J' ? longSentinel(i) : BigInt(intSentinel(i)));
    before.forEach((k, i) => {
      if (k === 'I') code.push(SIPUSH, ...be2(intSentinel(i)));
      else code.push(BIPUSH, i + 5, I2L, BIPUSH, 32, LSHL, BIPUSH, 0x60 + i, I2L, LADD);
    });
    code.push(f.op);
    // locals for what is left, then store it, top first
    const local: number[] = [];
    let next = 0;
    for (const i of after) {
      local.push(next);
      next += before[i] === 'J' ? 2 : 1;
    }
    for (let p = after.length - 1; p >= 0; p--) code.push(before[after[p]!] === 'J' ? LSTORE : ISTORE, local[p]!);
    code.push(LCONST_0);
    let expected = 0n;
    after.forEach((i, p) => {
      code.push(BIPUSH, 31, I2L, LMUL);
      if (before[i] === 'J') code.push(LLOAD, local[p]!);
      else code.push(ILOAD, local[p]!, I2L);
      code.push(LADD);
      expected = BigInt.asIntN(64, expected * 31n + value(i));
    });
    code.push(LRETURN);
    return { m: { name: f.name, desc: '()J', maxLocals: next, maxStack: 16, code }, expected };
  }

  it('each operation in each of its category forms, values distinct, against the specification', () => {
    const built = FORMS.map(method);
    const pair = defineBoth(built.map((b) => b.m));
    for (const b of built) {
      const [o] = sameInBothModes(pair, b.m.name, b.m.desc, [[]]);
      expect(o, b.m.name).toEqual({ kind: 'value', value: b.expected });
    }
  });
});

describe('branches', () => {
  const UNARY = [['ifeq', 0x99], ['ifne', 0x9a], ['iflt', 0x9b], ['ifge', 0x9c], ['ifgt', 0x9d], ['ifle', 0x9e]] as const;
  const BINARY = [['if_icmpeq', 0x9f], ['if_icmpne', 0xa0], ['if_icmplt', 0xa1], ['if_icmpge', 0xa2], ['if_icmpgt', 0xa3], ['if_icmple', 0xa4]] as const;
  /** Returns 1 when the branch is taken, 0 when not. */
  const brancher = (args: readonly Kind[], opcode: number): number[] =>
    asm([...loadArgs(args), { jump: opcode, to: 'yes' }, ICONST_0, IRETURN, { at: 'yes' }, ICONST_0 + 1, IRETURN]);

  it('every conditional branch, taken and not', () => {
    const methods: AsmMethod[] = [
      ...UNARY.map(([name, o]) => ({ name, desc: '(I)I', maxLocals: 1, code: brancher(['I'], o) })),
      ...BINARY.map(([name, o]) => ({ name, desc: '(II)I', maxLocals: 2, code: brancher(['I', 'I'], o) })),
      { name: 'if_acmpeq', desc: `(${OBJ}${OBJ})I`, maxLocals: 2, code: brancher(['L', 'L'], 0xa5) },
      { name: 'if_acmpne', desc: `(${OBJ}${OBJ})I`, maxLocals: 2, code: brancher(['L', 'L'], 0xa6) },
      { name: 'ifnull', desc: `(${OBJ})I`, maxLocals: 1, code: brancher(['L'], 0xc6) },
      { name: 'ifnonnull', desc: `(${OBJ})I`, maxLocals: 1, code: brancher(['L'], 0xc7) },
    ];
    const pair = defineBoth(methods);
    for (const [name] of UNARY) {
      const o = sameInBothModes(pair, name, '(I)I', tuples(['I'], 31));
      expect(new Set(o.map((x) => (x as { value: number }).value))).toEqual(new Set([0, 1]));
    }
    for (const [name] of BINARY) {
      const o = sameInBothModes(pair, name, '(II)I', tuples(['I', 'I'], 32));
      expect(new Set(o.map((x) => (x as { value: number }).value))).toEqual(new Set([0, 1]));
    }
    const refs = [null, objA, objB];
    const refPairs = refs.flatMap((a) => refs.map((b) => [a, b]));
    for (const name of ['if_acmpeq', 'if_acmpne']) sameInBothModes(pair, name, `(${OBJ}${OBJ})I`, refPairs);
    for (const name of ['ifnull', 'ifnonnull']) sameInBothModes(pair, name, `(${OBJ})I`, refs.map((r) => [r]));
  });

  /** sum over i < n of i * 31 + (i >> 3), the loop closed by `back`. */
  const sumLoop = (back: Item, prefix: Item[] = []): number[] =>
    asm([
      ...prefix,
      ICONST_0, 0x3d /* istore_2 */, ICONST_0, 0x3c /* istore_1 */,
      { at: 'top' }, 0x1b /* iload_1 */, 0x1a /* iload_0 */, { jump: IF_ICMPGE, to: 'end' },
      0x1c /* iload_2 */, 0x1b, BIPUSH, 31, IMUL, 0x1b, ICONST_0 + 3, ISHR, IADD, IADD, 0x3d,
      IINC, 1, 1, back,
      { at: 'end' }, 0x1c, IRETURN,
    ]);
  const sumOf = (n: number): number => {
    let s = 0;
    for (let i = 0; i < n; i++) s = (s + ((Math.imul(i, 31) + (i >> 3)) | 0)) | 0;
    return s;
  };
  const N = [[0], [1], [2], [9], [1000], [-5], [100_000]];

  it('backward branches: loops by goto and by goto_w, entered by a forward goto_w', () => {
    const methods: AsmMethod[] = [
      { name: 'byGoto', desc: '(I)I', maxLocals: 3, code: sumLoop({ jump: GOTO, to: 'top' }) },
      { name: 'byGotoW', desc: '(I)I', maxLocals: 3, code: sumLoop({ jumpWide: GOTO_W, to: 'top' }, [{ jumpWide: GOTO_W, to: 'in' }, NOP, NOP, { at: 'in' }]) },
    ];
    const pair = defineBoth(methods);
    for (const m of methods) {
      const o = sameInBothModes(pair, m.name, m.desc, N);
      expect(o.map((x) => (x as { value: number }).value)).toEqual(N.map(([n]) => sumOf(n!)));
    }
  });

  it('a goto the class library hooks (opcode 0xcb in the code) is the goto it replaced, hook or no hook', () => {
    const code = sumLoop({ jump: GOTO, to: 'top' });
    const gotoPc = 23;
    expect(code[gotoPc]).toBe(GOTO);
    const checksum = codeChecksum(new Uint8Array(code));
    // one hook declines (the interpreter takes the goto), one runs the rest of the loop itself and leaves at its end
    const finish = (_jvm: unknown, _t: unknown, _m: unknown, locals: JValue[]): number => {
      let i = locals[1] as number;
      let s = locals[2] as number;
      for (; i < (locals[0] as number); i++) s = (s + ((Math.imul(i, 31) + (i >> 3)) | 0)) | 0;
      locals[1] = i;
      locals[2] = s;
      return gotoPc + 3;
    };
    for (const jvm of [tsJvm, nJvm]) {
      jvm.natives.hookLoops({
        'h/Hooked.declines(I)I': [{ pc: gotoPc, checksum, fn: () => DECLINE }],
        'h/Hooked.finishes(I)I': [{ pc: gotoPc, checksum, fn: finish }],
      });
    }
    const pair = defineBoth([
      { name: 'declines', desc: '(I)I', maxLocals: 3, code },
      { name: 'finishes', desc: '(I)I', maxLocals: 3, code },
    ], 'h/Hooked');
    for (const name of ['declines', 'finishes']) {
      const m = pair.nat.methods.get(`${name}(I)I`)!;
      expect(I32[(codeFor(m) >>> 2) + gotoPc]).toBe(0xcb);
      const o = sameInBothModes(pair, name, '(I)I', N);
      expect(o.map((x) => (x as { value: number }).value)).toEqual(N.map(([n]) => sumOf(n!)));
    }
  });

  it('jsr and ret, jsr_w and wide ret: a subroutine called twice', () => {
    const sub = (store: number[], ret: number[]): Item[] => [{ at: 'sub' }, ...store, IINC, 1, 5, ...ret];
    const body = (call: Item): Item[] => [ILOAD, 0, ISTORE, 1, call, call, ILOAD, 1, IRETURN];
    const methods: AsmMethod[] = [
      { name: 'jsr', desc: '(I)I', maxLocals: 3, code: asm([...body({ jump: JSR, to: 'sub' }), ...sub([ASTORE, 2], [RET, 2])]) },
      { name: 'jsrW', desc: '(I)I', maxLocals: 3, code: asm([...body({ jumpWide: JSR_W, to: 'sub' }), ...sub([ASTORE, 2], [RET, 2])]) },
      { name: 'wideRet', desc: '(I)I', maxLocals: 400, code: asm([...body({ jump: JSR, to: 'sub' }), ...sub([WIDE, ASTORE, ...be2(399)], [WIDE, RET, ...be2(399)])]) },
    ];
    const pair = defineBoth(methods);
    for (const m of methods) {
      const o = sameInBothModes(pair, m.name, m.desc, [[0], [7], [INT_MAX]]);
      expect(o.map((x) => (x as { value: number }).value)).toEqual([10, 17, (INT_MAX + 10) | 0]);
    }
  });
});

describe('switches', () => {
  /** A switch on the int argument after `pad` nops (so its table starts at each alignment), each case returning its own number. */
  function tableMethod(name: string, low: number, count: number, hole: number, pad: number): AsmMethod {
    const targets = Array.from({ length: count }, (_, i) => (i === hole ? 'dflt' : `c${i}`));
    const items: Item[] = [...Array<number>(pad).fill(NOP), ILOAD, 0, { table: { low, targets, dflt: 'dflt' } }];
    for (let i = 0; i < count; i++) items.push({ at: `c${i}` }, SIPUSH, ...be2(1000 + i), IRETURN);
    items.push({ at: 'dflt' }, SIPUSH, ...be2(0xfff9), IRETURN);
    return { name, desc: '(I)I', maxLocals: 1, code: asm(items) };
  }
  function lookupMethod(name: string, keys: readonly number[], pad: number): AsmMethod {
    const items: Item[] = [...Array<number>(pad).fill(NOP), ILOAD, 0, { lookup: { pairs: keys.map((k, i) => [k, `c${i}`] as const), dflt: 'dflt' } }];
    keys.forEach((_, i) => items.push({ at: `c${i}` }, SIPUSH, ...be2(1000 + i), IRETURN));
    items.push({ at: 'dflt' }, SIPUSH, ...be2(0xfff9), IRETURN);
    return { name, desc: '(I)I', maxLocals: 1, code: asm(items) };
  }
  const keysAround = (ks: readonly number[]): number[][] => {
    const out = new Set<number>([INT_MIN, INT_MAX, 0, -1, 1]);
    for (const k of ks) for (const d of [-1, 0, 1]) out.add((k + d) | 0);
    const r = rng(ks.length + 3);
    for (let i = 0; i < 20; i++) out.add(randomInt(r));
    return [...out].map((k) => [k]);
  };

  it('tableswitch: negative bounds, a hole, the extreme keys, one entry, the default, at each alignment', () => {
    const tables: [string, number, number, number][] = [
      ['small', 0, 4, -1], ['negative', -5, 4, -1], ['hole', -2, 5, 2], ['lowest', INT_MIN, 3, -1], ['highest', INT_MAX - 2, 3, -1], ['one', 7, 1, -1], ['oneMin', INT_MIN, 1, -1],
      ['bottom4', INT_MIN, 4, -1], ['top4', INT_MAX - 3, 4, -1], ['oneMax', INT_MAX, 1, -1],
    ];
    const methods: AsmMethod[] = [];
    for (const [name, low, count, hole] of tables) for (let pad = 0; pad < 4; pad++) methods.push(tableMethod(`${name}${pad}`, low, count, hole, pad));
    const pair = defineBoth(methods);
    for (const [name, low, count] of tables) {
      for (let pad = 0; pad < 4; pad++) {
        const o = sameInBothModes(pair, `${name}${pad}`, '(I)I', keysAround([low, (low + count - 1) | 0]));
        expect(o.some((x) => (x as { value: number }).value === -7)).toBe(true);
        expect(o.some((x) => (x as { value: number }).value === 1000)).toBe(true);
      }
    }
  });

  it('lookupswitch: no pairs, one pair, many sorted pairs; misses below, between and above, at each alignment', () => {
    const sets: [string, number[]][] = [
      ['empty', []], ['single', [42]], ['many', [INT_MIN, -1000, -3, 0, 2, 7, 100, 65536, 1 << 30, INT_MAX]], ['negatives', [-9, -8, -6]],
    ];
    const methods: AsmMethod[] = [];
    for (const [name, keys] of sets) for (let pad = 0; pad < 4; pad++) methods.push(lookupMethod(`${name}${pad}`, keys, pad));
    const pair = defineBoth(methods);
    for (const [name, keys] of sets) {
      for (let pad = 0; pad < 4; pad++) {
        const o = sameInBothModes(pair, `${name}${pad}`, '(I)I', keysAround(keys));
        expect(o.filter((x) => (x as { value: number }).value >= 1000).length).toBe(keys.length);
      }
    }
  });
});

describe('returns', () => {
  it('every return kind', () => {
    const methods: AsmMethod[] = [
      { name: 'v', desc: '()V', maxLocals: 0, code: [RETURN] },
      ...(['I', 'J', 'F', 'D', 'L'] as const).map((k) => ({ name: `r${k}`, desc: methodDesc([k], k), maxLocals: 2, code: [LOAD[k], 0, RETURNS[k]] })),
    ];
    const pair = defineBoth(methods);
    expect(sameInBothModes(pair, 'v', '()V', [[]])).toEqual([{ kind: 'value', value: undefined }]);
    for (const k of ['I', 'J', 'F', 'D'] as const) sameInBothModes(pair, `r${k}`, methodDesc([k], k), tuples([k], 90, 20));
    sameInBothModes(pair, 'rL', methodDesc(['L'], 'L'), [[null], [objA]]);
  });
});

describe('the budget', () => {
  const sumOf12 = ((): number => {
    let s = 0;
    for (let i = 0; i < 12; i++) s = (s + Math.imul(i, 31) + (i >> 3)) | 0;
    return s;
  })();

  let pair: Pair;
  beforeAll(() => {
    pair = defineBoth([
      {
        name: 'sum', desc: '(I)I', maxLocals: 3,
        code: asm([
          ICONST_0, 0x3d, ICONST_0, 0x3c, { at: 'top' }, 0x1b, 0x1a, { jump: IF_ICMPGE, to: 'end' },
          0x1c, 0x1b, BIPUSH, 31, IMUL, 0x1b, ICONST_0 + 3, ISHR, IADD, IADD, 0x3d, IINC, 1, 1, { jump: GOTO, to: 'top' },
          { at: 'end' }, 0x1c, IRETURN,
        ]),
      },
    ]);
  });

  it('a run stops before the same instruction in both modes, for every budget up to the whole run', () => {
    const tm = pair.ts.methods.get('sum(I)I')!;
    const nm = pair.nat.methods.get('sum(I)I')!;
    const whole = runTs(tm, [12], 1e9, true);
    expect(whole.kind).toBe('value');
    const used = (whole as { used: number }).used;
    // 4 to set up, 15 an iteration, 5 to leave (the test that ends the loop, then the load and the return)
    expect(used).toBe(4 + 12 * 15 + 5);
    for (let budget = 0; budget <= used + 2; budget++) {
      const a = runTs(tm, [12], budget, true);
      const b = runNative(nm, [12], budget);
      expect(sameOutcome(a, b), `budget ${budget}: TypeScript ${show(a)}, C ${show(b)}`).toBe(true);
      if (budget < used) expect(b.kind).toBe('budget');
      else expect(b).toEqual({ kind: 'value', value: sumOf12, used });
    }
  });

  it('the same result and the same instructions counted, whatever the slices it runs in', () => {
    const nm = pair.nat.methods.get('sum(I)I')!;
    for (const slice of [1, 2, 3, 7, 15, 16, 100]) expect(runNative(nm, [12], 10_000, slice)).toEqual({ kind: 'value', value: sumOf12, used: 189 });
  });
});

describe('what the loop leaves to the driver', () => {
  it('a trap of the C code (a forged thread record) is a fatal error of the virtual machine, not a WebAssembly error', () => {
    const pair = defineBoth([{ name: 'one', desc: '()I', maxLocals: 0, code: [ICONST_0 + 1, IRETURN] }]);
    const m = pair.nat.methods.get('one()I')!;
    expect(codeFor(m)).not.toBe(0);
    const t = new JThread(nextId++, null);
    const n = createNativeThread(nJvm, t)!;
    expect(pushNativeFrame(t, m, 0)).toBe('pushed');
    // the frames area moved past the end of the memory (a values area there is refused at entry, before any read)
    const word = (n.at + THREAD_FRAMES) >>> 2;
    const frames = U32[word]!;
    U32[word] = 0xfffffff0;
    try {
      expect(() => executeNative(nJvm, t, 100)).toThrow(/^fatal: the C loop trapped/);
    } finally {
      U32[word] = frames;
      n.finish();
    }
    // the virtual machine runs on
    sameInBothModes(pair, 'one', '()I', [[]]);
  });

  it('invokedynamic: the call site linked once by Java code, then called every time, as the TypeScript interpreter does', () => {
    const name = `d/C${classCount++}`;
    const bsm: Const = ['mhandle', 6, ['method', 'java/lang/invoke/LambdaMetafactory', 'metafactory', '(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;Ljava/lang/invoke/MethodType;Ljava/lang/invoke/MethodHandle;Ljava/lang/invoke/MethodType;)Ljava/lang/invoke/CallSite;']];
    const args: Const[] = [['mtype', '()V'], ['mhandle', 6, ['method', name, 'r', '()V']], ['mtype', '()V']];
    const pair = defineBoth(
      [
        // k(n): n times, a Runnable from the call site, run; then 0
        { name: 'k', desc: '(I)I', maxLocals: 1, maxStack: 2, code: lasm([
          { at: 'top' }, ILOAD, 0, { jump: IFEQ, to: 'out' },
          0xba, { c: ['indy', 0, 'run', '()Ljava/lang/Runnable;'] }, 0, 0,
          INVOKEINTERFACE, { c: ['imethod', 'java/lang/Runnable', 'run', '()V'] }, 1, 0,
          0x84, 0, 0xff, { jump: 0xa7, to: 'top' },
          { at: 'out' }, ICONST_0, IRETURN,
        ]).code },
        { name: 'r', desc: '()V', maxLocals: 0, code: [RETURN] },
      ],
      name,
      [],
      undefined,
      { bootstrapMethods: [{ ref: bsm, args }] },
    );
    sameInBothModes(pair, 'k', '(I)I', [[0], [1], [5]]);
  });

  it('an exception being unwound stays a root while a catch class is linked, a link that finds no room collecting', () => {
    const rte = 'java/lang/RuntimeException';
    // a catch class of the class library no other test loads: the search links it there
    const unloaded = 'java/util/zip/DataFormatException';
    expect(nJvm.loader.findLoaded(null, unloaded)).toBeFalsy();
    const make = [0xbb, { c: ['class', rte] as Const }, 0x59, 0xb7, { c: ['method', rte, '<init>', '()V'] as Const }];
    const name = `d/C${classCount++}`;
    const pair = defineBoth([
      // synchronized (its frame popped, its monitor given back, by the loop or by the driver); its locals put the
      // exception above the caller's frame, where no scan of the thread's slots looks once the frame is gone
      { name: 'thrower', desc: '()V', access: 0x0029, maxLocals: 4, maxStack: 2, code: [...make, 0xbf] },
      {
        name: 'caller', desc: '()I', maxLocals: 0, maxStack: 1,
        code: [INVOKESTATIC, { c: ['method', name, 'thrower', '()V'] }, ICONST_0, IRETURN, 0xc1, { c: ['class', rte] }, IRETURN],
        handlers: [[0, 3, 5, unloaded], [0, 3, 5, rte]],
      },
      { name: 'warm', desc: '()V', maxLocals: 0, maxStack: 2, code: [...make, 0x57, RETURN] },
    ], name);
    // a thread of its own, no other thread's stale values naming what it allocates
    const t = new JThread(nextId++, null);
    expect(createNativeThread(nJvm, t)).not.toBeNull();
    // RuntimeException's constructors written and quickened first, so that the throw allocates no table
    expect(executeMethodNative(nJvm, native, pair.nat.methods.get('warm()V')!, [], { thread: t })).toMatchObject({ exit: EXIT_RETURNED });
    const caller = pair.nat.methods.get('caller()I')!;
    expect(codeFor(caller)).not.toBe(0);
    expect(codeFor(pair.nat.methods.get('thrower()V')!)).not.toBe(0);
    const before = collectionCount();
    let armed = false;
    try {
      const o = executeMethodNative(nJvm, native, caller, [], {
        thread: t,
        observe: (exit) => {
          // the catch class's link at the search finds no room once, and collects: the search is the driver's once an
          // exit leaves the unwind to it (EXIT_THROW), or the loop's, which exits to have the class linked
          if ((exit === EXIT_THROW || exit === EXIT_RESOLVE) && !armed) {
            armed = true;
            failTableAllocation(1);
          }
        },
      });
      expect(armed).toBe(true);
      expect(collectionCount()).toBeGreaterThan(before);
      expect(o).toMatchObject({ exit: EXIT_RETURNED, value: 1 });
    } finally {
      failTableAllocation(undefined);
      t.native!.finish();
    }
    sameInBothModes(pair, 'caller', '()I', [[]]);
  });

  it('an exception the loop leaves to the driver to unwind (a lock it cannot give back) stays a root while a catch class is linked', () => {
    const rte = 'java/lang/RuntimeException';
    // another catch class of the class library no other test loads
    const unloaded = 'java/io/UTFDataFormatException';
    expect(nJvm.loader.findLoaded(null, unloaded)).toBeFalsy();
    const make = [0xbb, { c: ['class', rte] as Const }, 0x59, 0xb7, { c: ['method', rte, '<init>', '()V'] as Const }];
    const name = `d/C${classCount++}`;
    const pair = defineBoth([
      { name: 'thrower', desc: '()V', access: 0x0029, maxLocals: 4, maxStack: 2, code: [...make, 0xbf] },
      {
        name: 'caller', desc: '()I', maxLocals: 0, maxStack: 1,
        code: [INVOKESTATIC, { c: ['method', name, 'thrower', '()V'] }, ICONST_0, IRETURN, 0xc1, { c: ['class', rte] }, IRETURN],
        handlers: [[0, 3, 5, unloaded], [0, 3, 5, rte]],
      },
      { name: 'warm', desc: '()V', maxLocals: 0, maxStack: 2, code: [...make, 0x57, RETURN] },
    ], name);
    const t = new JThread(nextId++, null);
    expect(createNativeThread(nJvm, t)).not.toBeNull();
    expect(executeMethodNative(nJvm, native, pair.nat.methods.get('warm()V')!, [], { thread: t })).toMatchObject({ exit: EXIT_RETURNED });
    const caller = pair.nat.methods.get('caller()I')!;
    expect(codeFor(caller)).not.toBe(0);
    expect(codeFor(pair.nat.methods.get('thrower()V')!)).not.toBe(0);
    // the class's monitor made, then another thread put in its entry set: the loop takes the monitor at the call
    // (it is free), but cannot give it back at the unwind (a release must hand it on), and exits there
    const mirror = nJvm.mirror(pair.nat);
    const waiter = new JThread(nextId++, null);
    expect(nJvm.threads.monitorEnter(waiter, mirror)).toBe(true);
    nJvm.threads.monitorExit(waiter, mirror);
    const m = monitorOf(mirror)!;
    m.entrySet.push(waiter);
    m.entrySetChanged();
    const before = collectionCount();
    const exits: number[] = [];
    let armed = false;
    try {
      const o = executeMethodNative(nJvm, native, caller, [], {
        thread: t,
        observe: (exit) => {
          exits.push(exit);
          if (exit === EXIT_THROW && !armed) {
            armed = true;
            // the waiter goes (it never runs), so that the release the driver makes hands the monitor to no one
            m.entrySet.length = 0;
            m.entrySetChanged();
            failTableAllocation(1);
          }
        },
      });
      expect(exits).toContain(EXIT_THROW);
      expect(armed).toBe(true);
      expect(collectionCount()).toBeGreaterThan(before);
      expect(o).toMatchObject({ exit: EXIT_RETURNED, value: 1 });
      expect(monitorOf(mirror)?.owner ?? null).toBeNull();
    } finally {
      m.entrySet.length = 0;
      m.entrySetChanged();
      failTableAllocation(undefined);
      t.native!.finish();
    }
    sameInBothModes(pair, 'caller', '()I', [[]]);
  });
});

// --- calls, returns and exceptions ---------------------------------------------------------------------------------

const INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, INVOKEINTERFACE = 0xb9;
const MONITORENTER = 0xc2, MONITOREXIT = 0xc3, ICONST_1 = 0x04, IFEQ = 0x99, ISUB = 0x64, IRETURN_ = IRETURN;
const I2L_ = I2L, F2L = 0x8c, D2L = 0x8f, LCONST_1 = 0x0a, ARETURN_ = ARETURN;

/** Code with labels and constants: a byte, a label's place, a 2-byte branch to a label, or a 2-byte constant index. */
type LItem = number | { readonly at: string } | { readonly jump: number; readonly to: string } | { readonly c: Const };

/** The code of `items` (constants left for the assembler) and the pc of each label. */
function lasm(items: readonly LItem[]): { code: Code; at: (label: string) => number } {
  const labels = new Map<string, number>();
  let pc = 0;
  for (const it of items) {
    if (typeof it === 'number') pc++;
    else if ('at' in it) labels.set(it.at, pc);
    else pc += 'jump' in it ? 3 : 2;
  }
  const at = (l: string): number => {
    const v = labels.get(l);
    if (v === undefined) throw new Error(`no label ${l}`);
    return v;
  };
  const code: Code = [];
  for (const it of items) {
    if (typeof it === 'number') code.push(it);
    else if ('at' in it) continue;
    else if ('jump' in it) {
      const here = codeBytes(code);
      code.push(it.jump, ...be2(at(it.to) - here));
    } else code.push(it);
  }
  return { code, at };
}

const ACC_PUBLIC = 0x0001, ACC_ABSTRACT_ = 0x0400, ACC_INTERFACE = 0x0200, ACC_SYNC = 0x0020;
const OBJECT_INIT: Const = ['method', 'java/lang/Object', '<init>', '()V'];
/** A constructor that calls Object's. */
const initMethod: AsmMethod = { name: '<init>', desc: '()V', access: ACC_PUBLIC, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKESPECIAL, { c: OBJECT_INIT }, RETURN] };

/** Code that makes a new object of class `cls` with its no-argument constructor, leaving it on the stack. */
const make = (cls: string): Code => [NEW, { c: ['class', cls] }, DUP, INVOKESPECIAL, { c: ['method', cls, '<init>', '()V'] }];
/** Code that throws a new `cls` (a Throwable with a no-argument constructor). */
const throwNew = (cls: string): Code => [...make(cls), ATHROW];

/** Runs each tuple twice in both modes: the first run resolves and quickens, the second runs the quick forms. */
function twice(pair: Pair, name: string, desc: string, argTuples: readonly (readonly JValue[])[] = [[]]): Outcome[] {
  return sameInBothModes(pair, name, desc, argTuples.flatMap((t) => [t, t]));
}

let callClasses = 0;
/** The classes the tests below define, for the selection check. */
const callClassNames: string[] = [];
const callName = (base: string): string => {
  const name = `c/${base}${callClasses++}`;
  callClassNames.push(name);
  return name;
};
/** A name for a class defined only in a pair of a stated mode (withVerify), left out of the selection check. */
const modeName = (base: string): string => `c/${base}${callClasses++}`;

/** The code that folds arguments of `kinds` (a static method's) into one long: acc = acc * 31 + arg as a long. */
function foldArgs(kinds: readonly Kind[]): number[] {
  const out: number[] = [LCONST_0];
  let slot = 0;
  for (const k of kinds) {
    out.push(SIPUSH, 0, 31, I2L_, LMUL, LOAD[k], slot);
    if (k === 'I') out.push(I2L_);
    else if (k === 'F') out.push(F2L);
    else if (k === 'D') out.push(D2L);
    // a reference as 1, null as 0 (instanceof would take only this Jvm's objects)
    else if (k === 'L') out.push(0xc6, 0, 7, ICONST_1, GOTO, 0, 4, ICONST_0, I2L_);
    out.push(LADD);
    slot += wide(k) ? 2 : 1;
  }
  return out;
}

/** A value of kind `k` from `r`; references are objA, objB or null. */
function valueOf(k: Kind, r: () => number): JValue {
  if (k === 'L') return [objA, objB, null][r() % 3]!;
  return r() % 4 === 0 ? EXTREMES[k][r() % EXTREMES[k].length]! : RANDOM[k](r);
}

describe('calls, returns and exceptions', () => {
  it('static calls with every mix of argument kinds: 0 to 12 arguments, wide ones first, in the middle and last, and 255 argument slots', () => {
    const r = rng(71);
    const lists: Kind[][] = [[], ['I'], ['J'], ['D'], ['F'], ['L'], ['J', 'I'], ['I', 'J'], ['I', 'J', 'I'], ['D', 'F', 'L'], ['F', 'D'], ['J', 'D', 'J'], ['L', 'J', 'L', 'D']];
    const all: Kind[] = ['I', 'J', 'F', 'D', 'L'];
    for (let i = 0; i < 16; i++) lists.push(Array.from({ length: 1 + (r() % 12) }, () => all[r() % 5]!));
    lists.push(['I', ...Array.from({ length: 127 }, (): Kind => 'J')]);
    lists.push([...Array.from({ length: 127 }, (): Kind => 'D'), 'L']);
    for (const kinds of lists) {
      const cls = callName('Args');
      const desc = `(${kinds.map(descOf).join('')})J`;
      const slots = slotsOf(kinds);
      const foldCode = foldArgs(kinds);
      const pair = defineBoth(
        [
          { name: 'f', desc, maxLocals: slots, maxStack: 8, code: [...foldCode, LRETURN] },
          { name: 't', desc, maxLocals: slots, maxStack: slots + 2, code: [...loadArgs(kinds), INVOKESTATIC, { c: ['method', cls, 'f', desc] }, LRETURN] },
        ],
        cls,
      );
      const argTuples = Array.from({ length: 6 }, () => kinds.map((k) => valueOf(k, r)));
      twice(pair, 't', desc, argTuples);
    }
  });

  it('returns of every kind, through one and two calls', () => {
    for (const k of ['I', 'J', 'F', 'D', 'L'] as const) {
      const cls = callName('Ret');
      const d = descOf(k);
      const pair = defineBoth(
        [
          { name: 'id', desc: `(${d})${d}`, maxLocals: 2, maxStack: 2, code: [LOAD[k], 0, RETURNS[k]] },
          { name: 'mid', desc: `(${d})${d}`, maxLocals: 2, maxStack: 2, code: [LOAD[k], 0, INVOKESTATIC, { c: ['method', cls, 'id', `(${d})${d}`] }, RETURNS[k]] },
          { name: 't', desc: `(${d})${d}`, maxLocals: 2, maxStack: 4, code: [LOAD[k], 0, INVOKESTATIC, { c: ['method', cls, 'mid', `(${d})${d}`] }, RETURNS[k]] },
        ],
        cls,
      );
      twice(pair, 't', `(${d})${d}`, k === 'L' ? [[null], [objA], [objB]] : tuples([k], 72, 20));
    }
  });

  it('a void call leaves the caller its stack: what lies below the arguments survives', () => {
    const cls = callName('Void');
    const pair = defineBoth(
      [
        { name: 'v', desc: '(JI)V', maxLocals: 3, maxStack: 1, code: [RETURN] },
        { name: 't', desc: '(I)I', maxLocals: 1, maxStack: 6, code: [ILOAD, 0, LCONST_1, ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'v', '(JI)V'] }, ICONST_1, IADD, IRETURN_] },
      ],
      cls,
    );
    twice(pair, 't', '(I)I', [[5], [-7]]);
  });

  it('virtual calls: overridden three levels down, final, through an abstract class, private and super calls by invokespecial, constructors', () => {
    const a = callName('A'), b = callName('B'), c = callName('C'), x = callName('X'), y = callName('Y');
    const aPair = defineBoth([initMethod,
      { name: 'f', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, code: [ILOAD, 1, ICONST_1, IADD, IRETURN_] },
      { name: 'fin', desc: '()I', access: ACC_PUBLIC | 0x0010, maxLocals: 1, code: [BIPUSH, 40, IRETURN_] },
      { name: 'p', desc: '()I', access: 0x0002, maxLocals: 1, code: [BIPUSH, 9, IRETURN_] },
      { name: 'callP', desc: '()I', access: ACC_PUBLIC, maxLocals: 1, maxStack: 2, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', a, 'p', '()I'] }, IRETURN_] },
      // invokespecial of its own private method on null
      { name: 'nullS', desc: '()I', maxLocals: 1, maxStack: 4, code: [ACONST_NULL, INVOKESPECIAL, { c: ['method', a, 'p', '()I'] }, IRETURN_] },
    ], a);
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', a, '<init>', '()V'] }, RETURN] },
      { name: 'f', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, code: [ILOAD, 1, BIPUSH, 2, IADD, IRETURN_] },
    ], b, [], a);
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', b, '<init>', '()V'] }, RETURN] },
      // 100 + super.f(n)
      { name: 'f', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, maxStack: 3, code: [BIPUSH, 100, ALOAD, 0, ILOAD, 1, INVOKESPECIAL, { c: ['method', b, 'f', '(I)I'] }, IADD, IRETURN_] },
    ], c, [], b);
    defineBoth([initMethod, { name: 'g', desc: '(J)J', access: ACC_PUBLIC | ACC_ABSTRACT_ }], x, [], undefined, { access: 0x0421 });
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', x, '<init>', '()V'] }, RETURN] },
      { name: 'g', desc: '(J)J', access: ACC_PUBLIC, maxLocals: 3, maxStack: 4, code: [LLOAD, 1, LLOAD, 1, LMUL, LRETURN] },
    ], y, [], x);
    // a concrete class that leaves the abstract method unimplemented (bytecode may): the call throws AbstractMethodError
    const z = callName('Z');
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', x, '<init>', '()V'] }, RETURN] }], z, [], x);
    const k = callName('K');
    defineBoth([
      { name: '<init>', desc: '(IJ)V', access: ACC_PUBLIC, maxLocals: 4, maxStack: 3, code: [ALOAD, 0, INVOKESPECIAL, { c: OBJECT_INIT }, ALOAD, 0, ILOAD, 1, PUTFIELD, { c: ['field', k, 'v', 'I'] }, ALOAD, 0, LLOAD, 2, PUTFIELD, { c: ['field', k, 'w', 'J'] }, RETURN] },
    ], k, [], undefined, { instanceFields: [['v', 'I'], ['w', 'J']] });
    const virt = (cls: string): Code => [...make(cls), ILOAD, 0, INVOKEVIRTUAL, { c: ['method', a, 'f', '(I)I'] }, IRETURN_];
    const pair = defineBoth([
      { name: 'onA', desc: '(I)I', maxLocals: 1, maxStack: 4, code: virt(a) },
      { name: 'onB', desc: '(I)I', maxLocals: 1, maxStack: 4, code: virt(b) },
      { name: 'onC', desc: '(I)I', maxLocals: 1, maxStack: 4, code: virt(c) },
      { name: 'fin', desc: '()I', maxLocals: 1, maxStack: 4, code: [...make(c), INVOKEVIRTUAL, { c: ['method', a, 'fin', '()I'] }, IRETURN_] },
      { name: 'abs', desc: '(J)J', maxLocals: 2, maxStack: 4, code: [...make(y), LLOAD, 0, INVOKEVIRTUAL, { c: ['method', x, 'g', '(J)J'] }, LRETURN] },
      { name: 'absMissing', desc: '(J)J', maxLocals: 2, maxStack: 4, code: [...make(z), LLOAD, 0, INVOKEVIRTUAL, { c: ['method', x, 'g', '(J)J'] }, LRETURN] },
      { name: 'priv', desc: '()I', maxLocals: 1, maxStack: 4, code: [...make(c), INVOKEVIRTUAL, { c: ['method', a, 'callP', '()I'] }, IRETURN_] },
      { name: 'ctor', desc: '(IJ)J', maxLocals: 4, maxStack: 6, code: [NEW, { c: ['class', k] }, DUP, ILOAD, 0, LLOAD, 1, INVOKESPECIAL, { c: ['method', k, '<init>', '(IJ)V'] }, ASTORE, 3, ALOAD, 3, GETFIELD, { c: ['field', k, 'w', 'J'] }, ALOAD, 3, GETFIELD, { c: ['field', k, 'v', 'I'] }, I2L_, LADD, LRETURN] },
      { name: 'nullV', desc: '()I', maxLocals: 1, maxStack: 4, code: [ACONST_NULL, ICONST_1, INVOKEVIRTUAL, { c: ['method', a, 'f', '(I)I'] }, IRETURN_] },
    ], callName('V'));
    for (const n of ['onA', 'onB', 'onC']) twice(pair, n, '(I)I', [[1], [-5]]);
    twice(pair, 'fin', '()I');
    twice(pair, 'abs', '(J)J', [[3n], [LONG_MIN]]);
    // the second run goes through the quick form
    expect(twice(pair, 'absMissing', '(J)J', [[3n]])).toEqual(Array(2).fill({ kind: 'throw', cls: 'java/lang/AbstractMethodError', message: `${z.replace(/\//g, '.')}.g(J)J`, pc: 9 }));
    twice(pair, 'priv', '()I');
    twice(pair, 'ctor', '(IJ)J', [[4, 5n], [-1, LONG_MAX]]);
    expect(twice(pair, 'nullV', '()I')[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 2 });
    expect(twice(aPair, 'nullS', '()I')[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 1 });
    // A's private method by invokespecial from another class, on null: no access check lets it resolve, so the null
    // receiver is met only where none is made (off), and under on the call is IllegalAccessError before it
    const otherNullS = (): Outcome[] => {
      const owner = modeName('PA');
      defineBoth([initMethod, { name: 'p', desc: '()I', access: 0x0002, maxLocals: 1, code: [BIPUSH, 9, IRETURN_] }], owner);
      const caller = defineBoth([
        { name: 'nullS', desc: '()I', maxLocals: 1, maxStack: 4, code: [ACONST_NULL, INVOKESPECIAL, { c: ['method', owner, 'p', '()I'] }, IRETURN_] },
      ], modeName('PV'));
      return twice(caller, 'nullS', '()I');
    };
    expect(withVerify('off', otherNullS)[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 1 });
    expect(withVerify('on', otherNullS)[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IllegalAccessError', pc: 1 });
  });

  it('interface calls: two interfaces with one method, implemented by a superclass, a missing method, a method that is not public, a receiver that does not implement it, null', () => {
    const i1 = callName('I'), i2 = callName('J');
    const iface = { access: ACC_PUBLIC | ACC_INTERFACE | ACC_ABSTRACT_ };
    defineBoth([{ name: 'm', desc: '(IJ)J', access: ACC_PUBLIC | ACC_ABSTRACT_ }], i1, [], undefined, iface);
    defineBoth([{ name: 'm', desc: '(IJ)J', access: ACC_PUBLIC | ACC_ABSTRACT_ }], i2, [], undefined, iface);
    const p = callName('P'), r0 = callName('R'), q = callName('Q'), miss = callName('Miss'), np = callName('NP');
    const body = (n: number): AsmMethod => ({ name: 'm', desc: '(IJ)J', access: ACC_PUBLIC, maxLocals: 4, maxStack: 4, code: [LLOAD, 2, ILOAD, 1, I2L_, LADD, SIPUSH, 0, n, I2L_, LADD, LRETURN] });
    defineBoth([initMethod, body(1)], p, [], undefined, { interfaces: [i1, i2] });
    defineBoth([initMethod, body(2)], r0);
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', r0, '<init>', '()V'] }, RETURN] }], q, [], r0, { interfaces: [i1] });
    defineBoth([initMethod], miss, [], undefined, { interfaces: [i1], access: 0x21 });
    defineBoth([initMethod, { ...body(3), access: 0 }], np, [], undefined, { interfaces: [i1] });
    const call = (cls: string, via: string): Code => [...make(cls), ILOAD, 0, LLOAD, 1, INVOKEINTERFACE, { c: ['imethod', via, 'm', '(IJ)J'] }, 4, 0, LRETURN];
    const pair = defineBoth([
      { name: 'p1', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: call(p, i1) },
      { name: 'p2', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: call(p, i2) },
      { name: 'q', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: call(q, i1) },
      { name: 'miss', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: call(miss, i1) },
      { name: 'np', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: call(np, i1) },
      { name: 'not', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: call(r0, i1) },
      { name: 'nul', desc: '(IJ)J', maxLocals: 3, maxStack: 6, code: [ACONST_NULL, ILOAD, 0, LLOAD, 1, INVOKEINTERFACE, { c: ['imethod', i1, 'm', '(IJ)J'] }, 4, 0, LRETURN] },
    ], callName('U'));
    const args: JValue[][] = [[1, 2n], [INT_MIN, LONG_MAX]];
    twice(pair, 'p1', '(IJ)J', args);
    twice(pair, 'p2', '(IJ)J', args);
    twice(pair, 'q', '(IJ)J', args);
    expect(twice(pair, 'miss', '(IJ)J', args)[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/AbstractMethodError' });
    twice(pair, 'np', '(IJ)J', args);
    expect(twice(pair, 'not', '(IJ)J', args)[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IncompatibleClassChangeError' });
    expect(twice(pair, 'nul', '(IJ)J', args)[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 5 });
  });

  it('recursion to the frame limit: the depth StackOverflowError is thrown at is the same, and a frame that does not catch it passes it on', () => {
    const cls = callName('Rec');
    const deep = lasm([
      { at: 's' }, ILOAD, 0, ICONST_1, IADD, INVOKESTATIC, { c: ['method', cls, 'd', '(I)I'] }, { at: 'e' }, IRETURN_,
      { at: 'h' }, POP, ILOAD, 0, IRETURN_,
    ]);
    const pair = defineBoth([
      { name: 'd', desc: '(I)I', maxLocals: 1, maxStack: 2, code: deep.code, handlers: [[deep.at('s'), deep.at('e'), deep.at('h'), 'java/lang/StackOverflowError']] },
      { name: 'down', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, ICONST_1, IADD, INVOKESTATIC, { c: ['method', cls, 'down', '(I)I'] }, IRETURN_] },
    ], cls);
    const depth = twice(pair, 'd', '(I)I', [[1]]);
    // the entry frame is depth 1: the deepest call is made from depth 4000
    expect(depth[0]).toEqual({ kind: 'value', value: 4000 });
    expect(twice(pair, 'down', '(I)I', [[0]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/StackOverflowError', pc: 4 });
  });

  it('a thread whose areas grow in the middle of a deep recursion keeps every frame\'s locals', () => {
    const cls = callName('Grow');
    // g(n, x, d) = n == 0 ? x : g(n - 1, x * 3 + n, d + 0.5) + n + x (with d kept in each frame)
    const g = lasm([
      ILOAD, 0, { jump: IFEQ, to: 'z' },
      ILOAD, 0, ICONST_1, ISUB, LLOAD, 1, SIPUSH, 0, 3, I2L_, LMUL, ILOAD, 0, I2L_, LADD, DLOAD, 3, INVOKESTATIC, { c: ['method', cls, 'g', '(IJD)J'] },
      ILOAD, 0, I2L_, LADD, LLOAD, 1, LADD, DLOAD, 3, D2L, LADD, LRETURN,
      { at: 'z' }, LLOAD, 1, LRETURN,
    ]);
    const pair = defineBoth([{ name: 'g', desc: '(IJD)J', maxLocals: 40, maxStack: 8, code: g.code }], cls);
    twice(pair, 'g', '(IJD)J', [[3000, 1n, 0.25], [50, -7n, 1e9]]);
  });

  it('a frame the loop pushes is the frame pushNativeFrame pushes, word for word', () => {
    const cls = callName('Push');
    const pair = defineBoth([
      { name: 'callee', desc: '(JI)I', maxLocals: 6, maxStack: 3, code: [ILOAD, 2, IRETURN_] },
      { name: 'caller', desc: '(JI)I', maxLocals: 3, maxStack: 5, code: [NOP, LLOAD, 0, ILOAD, 2, INVOKESTATIC, { c: ['method', cls, 'callee', '(JI)I'] }, IRETURN_] },
    ], cls);
    const caller = pair.nat.methods.get('caller(JI)I')!;
    const callee = pair.nat.methods.get('callee(JI)I')!;
    // a first run quickens the call
    expect(runNative(caller, [1n, 2])).toMatchObject({ kind: 'value', value: 2 });
    const frameWords = (t: JThread, i: number): number[] => {
      const rec = nativeRecord(t);
      const at = rec.frames + i * FRAME_RECORD_BYTES;
      return Array.from(U32.subarray(at >>> 2, (at + FRAME_RECORD_BYTES) >>> 2));
    };
    const enter = (t: JThread): void => {
      expect(pushNativeFrame(t, caller, 0)).toBe('pushed');
      writeSlot(t, 0, 'J', 1n);
      writeSlot(t, 2, 'I', 2);
      U32[(t.native!.at + THREAD_ENTRY_DEPTH) >>> 2] = 1;
    };
    const t1 = new JThread(nextId++, null);
    const t2 = new JThread(nextId++, null);
    expect(createNativeThread(nJvm, t1)).not.toBeNull();
    expect(createNativeThread(nJvm, t2)).not.toBeNull();
    try {
      enter(t1);
      // nop, two loads and the call: the budget ends at the callee's first instruction
      expect(native.run(t1.native!.at, 4)).toBe(EXIT_BUDGET);
      expect(nativeRecord(t1).depth).toBe(2);
      enter(t2);
      setNativeSp(t2, 3 + 3);
      setNativeFramePc(t2, 5, 8);
      expect(pushNativeFrame(t2, callee, 3)).toBe('pushed');
      expect(frameWords(t1, 1)).toEqual(frameWords(t2, 1));
      expect(frameWords(t1, 0)).toEqual(frameWords(t2, 0));
      // and the run goes on from there to the return
      expect(native.run(t1.native!.at, 100)).toBe(EXIT_RETURNED);
      expect(nativeRecord(t1).depth).toBe(1);
    } finally {
      t1.native!.finish();
      t2.native!.finish();
    }
  });

  it('an exception thrown three frames down and caught two up has the same stack trace, method and pc, in both modes', () => {
    const cls = callName('Trace');
    const a = lasm([
      { at: 's' }, ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'b', '(I)V'] }, ACONST_NULL, ARETURN_, { at: 'e' },
      { at: 'h' }, ARETURN_,
    ]);
    const pair = defineBoth([
      { name: 'top', desc: '(I)Ljava/lang/Object;', maxLocals: 1, maxStack: 2, code: [NOP, ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'a', '(I)Ljava/lang/Object;'] }, ARETURN_] },
      { name: 'a', desc: '(I)Ljava/lang/Object;', maxLocals: 1, maxStack: 2, code: a.code, handlers: [[a.at('s'), a.at('e'), a.at('h'), 'java/lang/RuntimeException']] },
      { name: 'b', desc: '(I)V', maxLocals: 1, maxStack: 2, code: [NOP, NOP, ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'c', '(I)V'] }, RETURN] },
      { name: 'c', desc: '(I)V', maxLocals: 1, maxStack: 3, code: [NOP, ...throwNew('java/lang/IllegalStateException')] },
    ], cls);
    const traceOf = (o: Outcome): string[] => {
      if (o.kind !== 'value' || typeof o.value !== 'number') throw new Error(`no exception: ${show(o)}`);
      const trace = nativeData(o.value) as { methods: JMethod[]; pcs: number[] };
      return trace.methods.map((m, i) => `${m.name}${m.desc}@${trace.pcs[i]}`);
    };
    for (let round = 0; round < 2; round++) {
      const ts = traceOf(runTs(pair.ts.methods.get('top(I)Ljava/lang/Object;')!, [round]));
      const c = traceOf(runNative(pair.nat.methods.get('top(I)Ljava/lang/Object;')!, [round]));
      expect(c).toEqual(ts);
      expect(ts.slice(0, 4)).toEqual(['c(I)V@5', 'b(I)V@4', 'a(I)Ljava/lang/Object;@2', 'top(I)Ljava/lang/Object;@3']);
    }
  });

  it('handlers: a superclass and an interface of the exception, an unrelated class passed over, the first of overlapping ranges, a finally that rethrows, a finally by jsr and ret', () => {
    const marker = callName('Marker');
    defineBoth([], marker, [], undefined, { access: ACC_PUBLIC | ACC_INTERFACE | ACC_ABSTRACT_ });
    const ex = callName('Ex');
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', 'java/lang/IllegalStateException', '<init>', '()V'] }, RETURN] }], ex, [], 'java/lang/IllegalStateException', { interfaces: [marker] });
    const caught = (type: string, n: number): AsmMethod => {
      const l = lasm([{ at: 's' }, ...throwNew(ex), { at: 'e' }, { at: 'h' }, POP, BIPUSH, n, IRETURN_]);
      return { name: `by${n}`, desc: '()I', maxLocals: 1, maxStack: 3, code: l.code, handlers: [[l.at('s'), l.at('e'), l.at('h'), type]] };
    };
    const cls = callName('H');
    // an unrelated handler first, then the one that takes it, nested in the same range
    const two = lasm([{ at: 's' }, ...throwNew(ex), { at: 'e' }, { at: 'h1' }, POP, BIPUSH, 1, IRETURN_, { at: 'h2' }, POP, BIPUSH, 2, IRETURN_]);
    // overlapping ranges both taking it: the first entry wins
    const over = lasm([NOP, { at: 's' }, NOP, ...throwNew(ex), { at: 'e' }, { at: 'h1' }, POP, BIPUSH, 1, IRETURN_, { at: 'h2' }, POP, BIPUSH, 2, IRETURN_]);
    // try { throw } finally { local 1 += 5; rethrow }: the rethrow leaves the method from the handler's athrow
    const fin = lasm([ICONST_0, ISTORE, 1, { at: 's' }, ...throwNew(ex), { at: 'e' }, { at: 'h' }, ASTORE, 2, IINC, 1, 5, ALOAD, 2, ATHROW]);
    // try { if (n == 0) throw; return n } finally (by jsr) { n += 3 }: a handler that calls the subroutine and rethrows
    const jsr = lasm([
      { at: 's' }, ILOAD, 0, { jump: IFEQ, to: 'thr' }, { jump: JSR, to: 'sub' }, ILOAD, 0, IRETURN_,
      { at: 'thr' }, ...throwNew(ex), { at: 'e' },
      { at: 'h' }, ASTORE, 1, { jump: JSR, to: 'sub' }, ALOAD, 1, ATHROW,
      { at: 'sub' }, ASTORE, 2, IINC, 0, 3, RET, 2,
    ]);
    // a handler whose range covers itself: a throw from the handler is caught by the handler again, until a count ends it
    const self = lasm([
      ICONST_0, ISTORE, 0,
      { at: 's' }, ...throwNew(ex),
      { at: 'h' }, POP, IINC, 0, 1, ILOAD, 0, BIPUSH, 5, { jump: IF_ICMPGE, to: 'out' }, ...throwNew(ex), { at: 'e' },
      { at: 'out' }, ILOAD, 0, IRETURN_,
    ]);
    const pair = defineBoth([
      caught('java/lang/RuntimeException', 3),
      caught(marker, 4),
      caught('java/lang/Throwable', 5),
      { name: 'two', desc: '()I', maxLocals: 1, maxStack: 3, code: two.code, handlers: [[two.at('s'), two.at('e'), two.at('h1'), 'java/lang/ArithmeticException'], [two.at('s'), two.at('e'), two.at('h2'), 'java/lang/RuntimeException']] },
      { name: 'over', desc: '()I', maxLocals: 1, maxStack: 3, code: over.code, handlers: [[over.at('s'), over.at('e'), over.at('h1'), marker], [0, over.at('e'), over.at('h2'), null]] },
      { name: 'fin', desc: '()I', maxLocals: 3, maxStack: 3, code: fin.code, handlers: [[fin.at('s'), fin.at('e'), fin.at('h'), null]] },
      { name: 'jsr', desc: '(I)I', maxLocals: 3, maxStack: 3, code: jsr.code, handlers: [[jsr.at('s'), jsr.at('e'), jsr.at('h'), null]] },
      { name: 'self', desc: '()I', maxLocals: 1, maxStack: 3, code: self.code, handlers: [[self.at('s'), self.at('e'), self.at('h'), null]] },
      { name: 'unrelated', desc: '()I', maxLocals: 1, maxStack: 3, code: caught('java/lang/ArithmeticException', 6).code!, handlers: caught('java/lang/ArithmeticException', 6).handlers! },
    ], cls);
    expect(twice(pair, 'by3', '()I')[0]).toEqual({ kind: 'value', value: 3 });
    expect(twice(pair, 'by4', '()I')[0]).toEqual({ kind: 'value', value: 4 });
    expect(twice(pair, 'by5', '()I')[0]).toEqual({ kind: 'value', value: 5 });
    expect(twice(pair, 'two', '()I')[0]).toEqual({ kind: 'value', value: 2 });
    expect(twice(pair, 'over', '()I')[0]).toEqual({ kind: 'value', value: 1 });
    expect(twice(pair, 'fin', '()I')[0]).toMatchObject({ kind: 'throw', cls: ex, pc: fin.at('e') + 7 });
    twice(pair, 'jsr', '(I)I', [[0], [4]]);
    expect(twice(pair, 'self', '()I')[0]).toEqual({ kind: 'value', value: 5 });
    expect(twice(pair, 'unrelated', '()I')[0]).toMatchObject({ kind: 'throw', cls: ex, pc: 7 });
  });

  it('a catch class that cannot be loaded is passed over, as the TypeScript interpreter passes it over', () => {
    const l = lasm([{ at: 's' }, ...throwNew('java/lang/IllegalStateException'), { at: 'e' }, { at: 'h1' }, POP, BIPUSH, 1, IRETURN_, { at: 'h2' }, POP, BIPUSH, 2, IRETURN_]);
    const pair = defineBoth([
      { name: 'm', desc: '()I', maxLocals: 1, maxStack: 3, code: l.code, handlers: [[l.at('s'), l.at('e'), l.at('h1'), 'c/NoSuchClass'], [l.at('s'), l.at('e'), l.at('h2'), null]] },
    ], callName('Missing'));
    expect(twice(pair, 'm', '()I')[0]).toEqual({ kind: 'value', value: 2 });
  });

  it('an exception through a synchronized method releases its monitor; through a native\'s continuation calls it once', () => {
    const cls = callName('Sync');
    let calls = 0;
    for (const jvm of [tsJvm, nJvm]) {
      jvm.natives.register({
        [`${cls}.k()I`]: (ctx) => new Invoke(ctx.method.cls.methods.get('s()I')!, [], (v) => v, () => {
          calls++;
          return 7;
        }),
      });
    }
    const pair = defineBoth([
      { name: 's', desc: '()I', access: 0x0009 | ACC_SYNC, maxLocals: 1, maxStack: 3, code: throwNew('java/lang/IllegalStateException') },
      { name: 'k', desc: '()I', access: 0x0009 },
      { name: 't', desc: '()I', maxLocals: 1, maxStack: 3, code: [INVOKESTATIC, { c: ['method', cls, 's', '()I'] }, IRETURN_] },
      { name: 'viaK', desc: '()I', maxLocals: 1, maxStack: 3, code: [INVOKESTATIC, { c: ['method', cls, 'k', '()I'] }, ICONST_1, IADD, IRETURN_] },
    ], cls);
    expect(twice(pair, 't', '()I')[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IllegalStateException', pc: 0 });
    for (const [jvm, c] of [[tsJvm, pair.ts], [nJvm, pair.nat]] as const) {
      // another thread takes the class's monitor at once: no thread holds it
      const other = new JThread(nextId++, null);
      expect(jvm.threads.monitorEnter(other, jvm.mirror(c))).toBe(true);
      jvm.threads.monitorExit(other, jvm.mirror(c));
    }
    calls = 0;
    expect(twice(pair, 'viaK', '()I')[0]).toEqual({ kind: 'value', value: 8 });
    // once a run: two tuples, each run once whole and once in every slicing, in both modes
    expect(calls).toBe(2 * 2 * (1 + SLICES.length));
  });

  it('a synchronized native a continuation calls gives its monitor back when it finds no room for its record (OutOfMemoryError)', () => {
    const cls = callName('SyncNat');
    // a synchronized native no class declares (as a method made while Java runs is): it has no record until called
    let lone: JMethod | null = null;
    nJvm.natives.register({
      [`${cls}.sn()I`]: () => 3,
      [`${cls}.k()I`]: () => new Invoke(lone!, [], (v) => v),
    });
    const bytes = assembleClass(cls, [
      { name: 'sn', desc: '()I', access: 0x0009 | ACC_SYNC | 0x0100 },
      { name: 'k', desc: '()I', access: 0x0009 | 0x0100 },
      { name: 'viaK', desc: '()I', access: 0x0009, maxLocals: 0, maxStack: 1, code: [INVOKESTATIC, { c: ['method', cls, 'k', '()I'] }, IRETURN_] },
    ]);
    nJvm.loader.defineLibraryClass(cls, bytes);
    const c = nJvm.loader.loadBoot(cls)!;
    const viaK = c.methods.get('viaK()I')!;
    expect(codeFor(viaK)).not.toBe(0);
    const t = new JThread(nextId++, null);
    expect(createNativeThread(nJvm, t)).not.toBeNull();
    try {
      // a first run through the declared native: the classes initialised, the call quickened
      lone = c.methods.get('sn()I')!;
      expect(executeMethodNative(nJvm, native, viaK, [], { thread: t })).toMatchObject({ exit: EXIT_RETURNED, value: 3 });
      lone = { ...lone, id: 0 };
      // the method ids taken up to the end of a chunk of records, so that the next record needs a new chunk
      for (let filler = tableCounters(); filler.freeMethodIds > 0 || filler.nextMethodId % TABLE_CHUNK_RECORDS !== 0; filler = tableCounters()) {
        tableLoneMethod(nJvm.tables!, { ...lone, id: 0 });
      }
      // its record finds no room, and none after the collection either
      failTableAllocation(1, 2);
      const o = executeMethodNative(nJvm, native, viaK, [], { thread: t });
      expect(o).toMatchObject({ exit: EXIT_THROW, exception: { cls: 'java/lang/OutOfMemoryError' } });
      // another thread takes the class's monitor at once: no thread holds it
      const other = new JThread(nextId++, null);
      expect(nJvm.threads.monitorEnter(other, nJvm.mirror(c))).toBe(true);
      nJvm.threads.monitorExit(other, nJvm.mirror(c));
    } finally {
      failTableAllocation(undefined);
      t.native!.finish();
    }
  });

  it('exceptions from a native and from an intrinsic are caught by the caller; an intrinsic that declines runs the bytecode', () => {
    const cls = callName('Nat');
    for (const jvm of [tsJvm, nJvm]) {
      jvm.natives.register({ [`${cls}.n(I)I`]: (ctx, v) => ((v as number) === 0 ? ctx.jvm.throwNew('java/lang/IllegalStateException', 'from a native') : (v as number) * 2) });
      jvm.natives.intrinsify({
        [`${cls}.i(I)I`]: (j, _t, _m, stack, base) => {
          const v = stack[base] as number;
          if (v === 0) throw new JavaThrowable(j.throwNew('java/lang/IllegalArgumentException', 'from an intrinsic').exception);
          return v < 0 ? DECLINE : v * 3;
        },
      });
    }
    const guarded = (name: string): AsmMethod => {
      const l = lasm([{ at: 's' }, ILOAD, 0, INVOKESTATIC, { c: ['method', cls, name, '(I)I'] }, IRETURN_, { at: 'e' }, { at: 'h' }, POP, BIPUSH, -1, IRETURN_]);
      return { name: `g${name}`, desc: '(I)I', maxLocals: 1, maxStack: 2, code: l.code, handlers: [[l.at('s'), l.at('e'), l.at('h'), 'java/lang/RuntimeException']] };
    };
    const pair = defineBoth([
      { name: 'n', desc: '(I)I', access: 0x0009 },
      { name: 'i', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, BIPUSH, 10, IADD, IRETURN_] },
      guarded('n'),
      guarded('i'),
      { name: 'raw', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'n', '(I)I'] }, IRETURN_] },
    ], cls);
    twice(pair, 'gn', '(I)I', [[0], [5]]);
    twice(pair, 'gi', '(I)I', [[0], [5], [-4]]);
    expect(twice(pair, 'raw', '(I)I', [[0]])[0]).toEqual({ kind: 'throw', cls: 'java/lang/IllegalStateException', message: 'from a native', pc: 2 });
  });

  it('natives returning each kind, and a synchronized native', () => {
    const cls = callName('NatRet');
    const values: Record<Kind, JValue> = { I: -5, J: LONG_MIN + 3n, F: Math.fround(1.5), D: -0, L: null };
    for (const jvm of [tsJvm, nJvm]) {
      const entries: Record<string, (ctx: unknown, ...a: JValue[]) => JValue> = {};
      for (const k of ['I', 'J', 'F', 'D', 'L'] as const) entries[`${cls}.r${k}(I)${descOf(k)}`] = () => values[k];
      entries[`${cls}.sy(J)J`] = (_c, v) => (v as bigint) + 1n;
      jvm.natives.register(entries);
    }
    const methods: AsmMethod[] = [{ name: 'sy', desc: '(J)J', access: 0x0009 | ACC_SYNC }, { name: 'tsy', desc: '(J)J', maxLocals: 2, maxStack: 4, code: [LLOAD, 0, INVOKESTATIC, { c: ['method', cls, 'sy', '(J)J'] }, LRETURN] }];
    for (const k of ['I', 'J', 'F', 'D', 'L'] as const) {
      methods.push({ name: `r${k}`, desc: `(I)${descOf(k)}`, access: 0x0009 });
      methods.push({ name: `t${k}`, desc: `()${descOf(k)}`, maxLocals: 1, maxStack: 3, code: [ICONST_1, INVOKESTATIC, { c: ['method', cls, `r${k}`, `(I)${descOf(k)}`] }, RETURNS[k]] });
    }
    const pair = defineBoth(methods, cls);
    for (const k of ['I', 'J', 'F', 'D', 'L'] as const) twice(pair, `t${k}`, `()${descOf(k)}`);
    twice(pair, 'tsy', '(J)J', [[1n], [LONG_MIN]]);
    // a long past 64 bits from a native: the driver takes it to 64 bits, as a slot holds it (the TypeScript
    // interpreter hands the native's bigint on as it is)
    for (const slice of [undefined, 1]) expect(runNative(pair.nat.methods.get('tsy(J)J')!, [LONG_MAX], 1e9, slice)).toMatchObject({ kind: 'value', value: LONG_MIN });
  });

  it('monitorenter and monitorexit: balanced, on null, and an exit without an enter', () => {
    const pair = defineBoth([
      { name: 'bal', desc: '(Ljava/lang/Object;)I', maxLocals: 1, maxStack: 2, code: [ALOAD, 0, MONITORENTER, ALOAD, 0, MONITORENTER, ALOAD, 0, MONITOREXIT, ALOAD, 0, MONITOREXIT, ICONST_1, IRETURN_] },
      { name: 'nul', desc: '()I', maxLocals: 1, maxStack: 2, code: [NOP, ACONST_NULL, MONITORENTER, ICONST_1, IRETURN_] },
      { name: 'nulx', desc: '()I', maxLocals: 1, maxStack: 2, code: [ACONST_NULL, MONITOREXIT, ICONST_1, IRETURN_] },
      { name: 'unowned', desc: '(Ljava/lang/Object;)I', maxLocals: 1, maxStack: 2, code: [NOP, ALOAD, 0, MONITOREXIT, ICONST_1, IRETURN_] },
    ], callName('Mon'));
    twice(pair, 'bal', '(Ljava/lang/Object;)I', [[objA]]);
    expect(twice(pair, 'nul', '()I')[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 2 });
    expect(twice(pair, 'nulx', '()I')[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 1 });
    expect(twice(pair, 'unowned', '(Ljava/lang/Object;)I', [[objB]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IllegalMonitorStateException', pc: 3 });
  });

  it('a static call to a class not yet initialised runs its initialiser once; an initialiser that throws', () => {
    const ok = callName('Init'), bad = callName('Bad');
    defineBoth([
      { name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, maxStack: 2, code: [GETSTATIC, { c: ['field', ok, 'n', 'I'] }, ICONST_1, IADD, PUTSTATIC, { c: ['field', ok, 'n', 'I'] }, RETURN] },
      { name: 'get', desc: '()I', maxLocals: 0, maxStack: 1, code: [GETSTATIC, { c: ['field', ok, 'n', 'I'] }, IRETURN_] },
    ], ok, [['n', 'I']]);
    defineBoth([
      { name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, maxStack: 2, code: throwNew('java/lang/IllegalStateException') },
      { name: 'get', desc: '()I', maxLocals: 0, maxStack: 1, code: [ICONST_1, IRETURN_] },
    ], bad);
    const pair = defineBoth([
      { name: 'ok', desc: '()I', maxLocals: 0, maxStack: 2, code: [INVOKESTATIC, { c: ['method', ok, 'get', '()I'] }, INVOKESTATIC, { c: ['method', ok, 'get', '()I'] }, IADD, IRETURN_] },
      { name: 'bad', desc: '()I', maxLocals: 0, maxStack: 2, code: [NOP, INVOKESTATIC, { c: ['method', bad, 'get', '()I'] }, IRETURN_] },
    ], callName('Calls'));
    expect(twice(pair, 'ok', '()I')).toEqual([{ kind: 'value', value: 2 }, { kind: 'value', value: 2 }]);
    const [first, second] = twice(pair, 'bad', '()I');
    expect(first).toMatchObject({ kind: 'throw', cls: 'java/lang/ExceptionInInitializerError', pc: 1 });
    expect(second).toMatchObject({ kind: 'throw', cls: 'java/lang/NoClassDefFoundError', pc: 1 });
  });

  it('the invoke instructions are rewritten to their quick forms', () => {
    const cls = callName('Q');
    const iface = callName('QI');
    defineBoth([{ name: 'm', desc: '()I', access: ACC_PUBLIC | ACC_ABSTRACT_ }], iface, [], undefined, { access: ACC_PUBLIC | ACC_INTERFACE | ACC_ABSTRACT_ });
    const impl = callName('QC');
    defineBoth([initMethod, { name: 'm', desc: '()I', access: ACC_PUBLIC, maxLocals: 1, code: [BIPUSH, 6, IRETURN_] }], impl, [], undefined, { interfaces: [iface] });
    const code: Code = [
      INVOKESTATIC, { c: ['method', cls, 'one', '()I'] },
      ...make(impl), INVOKEVIRTUAL, { c: ['method', impl, 'm', '()I'] }, IADD,
      ...make(impl), INVOKEINTERFACE, { c: ['imethod', iface, 'm', '()I'] }, 1, 0, IADD, IRETURN_,
    ];
    const pair = defineBoth([
      { name: 'one', desc: '()I', maxLocals: 0, maxStack: 1, code: [ICONST_1, IRETURN_] },
      { name: 't', desc: '()I', maxLocals: 0, maxStack: 4, code },
    ], cls);
    // invokestatic at 0, new at 3, dup at 6, invokespecial at 7, invokevirtual at 10, new 14, invokespecial 18, invokeinterface 21
    expect(quickensInBothModes(pair, 't', '()I', [[], []], [0, 7, 10, 18, 21])[0]).toEqual({ kind: 'value', value: 13 });
    const m = pair.nat.methods.get('t()I')!;
    expect([0, 10, 21].map((pc) => blockWord(m, pc).word)).toEqual([QUICK_INVOKESTATIC, QUICK_INVOKEVIRTUAL, QUICK_INVOKEINTERFACE]);
    expect(blockWord(m, 7).word).toBe(QUICK_INVOKESPECIAL);
  });

  it('the C selection equals tables.ts over every pair of these classes and methods', () => {
    let pairs = 0;
    const wrong: string[] = [];
    const classes = callClassNames.map((n) => nJvm.loader.loadBoot(n)!).filter((c) => c.classId !== 0);
    for (const rc of classes) {
      if (rc.isInterface) continue;
      for (const mc of classes) {
        for (const m of mc.methods.values()) {
          if (m.id === 0 || m.isStatic) continue;
          pairs++;
          const v = native.select(rc.classId, m.id, false), vt = recordSelectVirtual(rc.classId, m.id);
          const i = native.select(rc.classId, m.id, true), it = recordSelectInterface(rc.classId, m.id);
          if (v !== vt || i !== it) wrong.push(`${rc.name} ${m.nativeKey}: C ${v}/${i}, tables.ts ${vt}/${it}`);
        }
      }
    }
    expect(pairs).toBeGreaterThan(100);
    expect(wrong.slice(0, 8)).toEqual([]);
  });

  it('assignability ends, false, on array classes whose components lead round in a cycle', () => {
    const a = nJvm.loader.arrayOf(nJvm.loader.loadBoot('java/lang/String')!);
    const b = nJvm.loader.arrayOf(nJvm.loader.loadBoot('java/lang/Thread')!);
    const ra = classRecordAt(a.classId), rb = classRecordAt(b.classId);
    const saved = [U32[(ra + CLASS_COMPONENT) >>> 2]!, U32[(rb + CLASS_COMPONENT) >>> 2]!];
    try {
      U32[(ra + CLASS_COMPONENT) >>> 2] = a.classId;
      U32[(rb + CLASS_COMPONENT) >>> 2] = b.classId;
      expect(native.assignable(a.classId, b.classId)).toBe(false);
    } finally {
      U32[(ra + CLASS_COMPONENT) >>> 2] = saved[0]!;
      U32[(rb + CLASS_COMPONENT) >>> 2] = saved[1]!;
    }
    expect(native.assignable(a.classId, b.classId)).toBe(false);
    expect(native.assignable(a.classId, nJvm.loader.arrayOf(nJvm.loader.loadBoot('java/lang/Object')!).classId)).toBe(true);
  });
});

describe('call shapes', () => {
  /** A loop of 9,000 calls of `callee`, each result popped, then 100 constants pushed and popped; answers the count. */
  function churnCalls(callee: Const): Code {
    return lasm([
      ICONST_0, ISTORE, 0,
      { at: 'top' }, ILOAD, 0, SIPUSH, ...be2(9000), { jump: IF_ICMPGE, to: 'end' },
      INVOKESTATIC, { c: callee }, POP,
      ...Array<number>(100).fill(ICONST_0), ...Array<number>(100).fill(POP),
      IINC, 0, 1, { jump: GOTO, to: 'top' },
      { at: 'end' }, ILOAD, 0, IRETURN_,
    ]).code;
  }

  it('a return of another kind than its method\'s descriptor\'s is accepted and fails when it runs: VerifyError at the return, caught in the caller, no slot gained', () => {
    const cls = callName('BadRet');
    // for (i = 0; i < 10000; i++) { try { bad(); } catch (VerifyError e) {} } return i
    const c = lasm([
      ICONST_0, ISTORE, 0,
      { at: 'top' }, ILOAD, 0, SIPUSH, ...be2(10_000), { jump: IF_ICMPGE, to: 'end' },
      { at: 's' }, INVOKESTATIC, { c: ['method', cls, 'bad', '()I'] }, POP, { at: 'e' }, { jump: GOTO, to: 'next' },
      { at: 'h' }, POP,
      { at: 'next' }, IINC, 0, 1, { jump: GOTO, to: 'top' },
      { at: 'end' }, ILOAD, 0, IRETURN_,
    ]);
    const pair = defineBoth([
      // bad()I { lconst_0; lreturn }
      { name: 'bad', desc: '()I', maxLocals: 0, maxStack: 2, code: [LCONST_0, LRETURN] },
      { name: 'churn', desc: '()I', maxLocals: 1, maxStack: 101, code: churnCalls(['method', cls, 'bad', '()I']) },
      { name: 'catcher', desc: '()I', maxLocals: 1, maxStack: 2, code: c.code, handlers: [[c.at('s'), c.at('e'), c.at('h'), 'java/lang/VerifyError']] },
      // the frames below: a long the calls must leave alone
      { name: 'outer', desc: '(J)J', maxLocals: 2, maxStack: 4, code: [INVOKESTATIC, { c: ['method', cls, 'catcher', '()I'] }, I2L_, LLOAD, 0, LADD, LRETURN] },
    ], cls);
    const bad = pair.nat.methods.get('bad()I')!;
    expect(codeFor(bad)).not.toBe(0);
    expect(codeRejection(bad)).toBeUndefined();
    const message = `${cls.replace(/\//g, '.')}.bad()I returns the wrong kind: lreturn, where its descriptor returns by ireturn`;
    const before = nativeRecord(nThread).depth;
    for (const slice of [undefined, 1, 7]) {
      // uncaught, it passes out of the entry method at its call
      expect(runNative(pair.nat.methods.get('churn()I')!, [], 1e9, slice)).toEqual({ kind: 'throw', cls: 'java/lang/VerifyError', message, pc: 11 });
      expect(nativeRecord(nThread).depth).toBe(before);
      // thrown at the return itself, every time; caught by the caller, whose stack is as it was
      let atReturn = 0;
      let worst = -Infinity;
      const o = executeMethodNative(nJvm, native, pair.nat.methods.get('outer(J)J')!, [1n << 40n], {
        thread: nThread,
        ...(slice === undefined ? {} : { slice }),
        observe: (exit) => {
          const rec = nativeRecord(nThread);
          const top = nativeFrame(nThread, rec.depth - 1);
          worst = Math.max(worst, rec.sp - top.end);
          if (exit === EXIT_THROW_NEW && top.method === bad.id && top.pc === 1) atReturn++;
        },
      });
      expect(o).toMatchObject({ exit: EXIT_RETURNED, value: (1n << 40n) + 10_000n });
      expect(atReturn).toBe(10_000);
      expect(worst).toBeLessThanOrEqual(0);
      expect(nativeRecord(nThread).depth).toBe(before);
    }
  });

  it('a return of the wrong kind on a path not taken: the method runs and returns its value, in both modes', () => {
    const pair = defineBoth([
      // ok(I)I { if (i != 0) { lconst_0; lreturn } return 5 }
      { name: 'ok', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, IFEQ, ...be2(5), LCONST_0, LRETURN, BIPUSH, 5, IRETURN_] },
      // ref(I)Ljava/lang/Object; { if (i != 0) return; return null }
      { name: 'ref', desc: '(I)Ljava/lang/Object;', maxLocals: 1, maxStack: 1, code: [ILOAD, 0, IFEQ, ...be2(4), RETURN, ACONST_NULL, ARETURN] },
    ], callName('NotTaken'));
    expect(sameInBothModes(pair, 'ok', '(I)I', [[0]])).toEqual([{ kind: 'value', value: 5 }]);
    expect(sameInBothModes(pair, 'ref', '(I)Ljava/lang/Object;', [[0]])).toEqual([{ kind: 'value', value: null }]);
    expect(runNative(pair.nat.methods.get('ok(I)I')!, [1])).toMatchObject({ kind: 'throw', cls: 'java/lang/VerifyError', pc: 6 });
  });

  it('no room for a called method\'s code in the block is a collection and one more try, then OutOfMemoryError at the call, not an error of the driver', () => {
    const cls = callName('NoRoom');
    const pair = defineBoth([
      { name: 'callee', desc: '()I', maxLocals: 0, maxStack: 1, code: [BIPUSH, 9, IRETURN_] },
      { name: 'caller', desc: '()I', maxLocals: 0, maxStack: 1, code: [NOP, INVOKESTATIC, { c: ['method', cls, 'callee', '()I'] }, IRETURN_] },
    ], cls);
    const caller = pair.nat.methods.get('caller()I')!;
    nJvm.loader.loadBoot('java/lang/OutOfMemoryError');
    codeFor(caller);
    // no room twice: before the collection and after it
    failTableAllocation(1, 2);
    try {
      expect(runNative(caller, [])).toMatchObject({ kind: 'throw', cls: 'java/lang/OutOfMemoryError', pc: 1 });
    } finally {
      failTableAllocation(undefined);
    }
    // no room once: the collection makes room, and the call runs
    const once = callName('NoRoomOnce');
    const again = defineBoth([
      { name: 'callee', desc: '()I', maxLocals: 0, maxStack: 1, code: [BIPUSH, 7, IRETURN_] },
      { name: 'caller', desc: '()I', maxLocals: 0, maxStack: 1, code: [NOP, INVOKESTATIC, { c: ['method', once, 'callee', '()I'] }, IRETURN_] },
    ], once);
    const caller2 = again.nat.methods.get('caller()I')!;
    codeFor(caller2);
    failTableAllocation(1);
    try {
      expect(runNative(caller2, [])).toMatchObject({ kind: 'value', value: 7 });
    } finally {
      failTableAllocation(undefined);
    }
    // with room, the same call runs
    expect(runNative(caller, [])).toMatchObject({ kind: 'value', value: 9 });
  });

  it('a return leaves its caller\'s sp by the call site\'s result, whatever slots a forged return instruction moved', () => {
    const cls = callName('Forged');
    const pair = defineBoth([
      { name: 'good', desc: '()I', maxLocals: 0, maxStack: 2, code: [ICONST_0 + 5, IRETURN_] },
      { name: 'churn', desc: '()I', maxLocals: 1, maxStack: 101, code: churnCalls(['method', cls, 'good', '()I']) },
      // the frames below the churn's: a canary the forged returns must leave alone
      { name: 'outer', desc: '(J)J', maxLocals: 2, maxStack: 4, code: [INVOKESTATIC, { c: ['method', cls, 'churn', '()I'] }, I2L_, LLOAD, 0, LADD, LRETURN] },
    ], cls);
    const outer = pair.nat.methods.get('outer(J)J')!;
    // a first run writes the code and quickens the calls
    expect(runNative(outer, [1n << 40n])).toMatchObject({ kind: 'value', value: (1n << 40n) + 9000n });
    // good's ireturn (one slot) forged into lreturn (two): the C loop's caller would gain a slot at every call
    const good = pair.nat.methods.get('good()I')!;
    const words = new Uint32Array(native.memory.buffer);
    const at = (codeFor(good) >>> 2) + 1;
    expect(words[at]).toBe(IRETURN_);
    words[at] = LRETURN;
    try {
      const before = nativeRecord(nThread).depth;
      for (const slice of [1, 3, 1_000_000]) {
        // at every exit the running frame's sp is inside its frame
        let worst = 0;
        const o = executeMethodNative(nJvm, native, outer, [1n << 40n], {
          thread: nThread,
          slice,
          observe: () => {
            const rec = nativeRecord(nThread);
            const top = nativeFrame(nThread, rec.depth - 1);
            worst = Math.max(worst, rec.sp - top.end);
          },
        });
        expect(o).toMatchObject({ exit: EXIT_RETURNED, value: (1n << 40n) + 9000n });
        expect(worst).toBeLessThanOrEqual(0);
        expect(nativeRecord(nThread).depth).toBe(before);
      }
    } finally {
      words[at] = IRETURN_;
    }
  });

  it('receivers of an unrelated class: a selected method of the call site\'s shape runs as TypeScript runs it; one of another shape, or none, is VerifyError', () => {
    const s = callName('S'), same = callName('Same'), other = callName('Other'), short = callName('Short');
    defineBoth([initMethod, { name: 'f', desc: '()I', access: ACC_PUBLIC, maxLocals: 1, code: [BIPUSH, 7, IRETURN_] }], s);
    // each class's first method of its own takes the same vtable place as S.f
    defineBoth([initMethod, { name: 'h', desc: '()I', access: ACC_PUBLIC, maxLocals: 1, code: [BIPUSH, 11, IRETURN_] }], same);
    defineBoth([initMethod, { name: 'h', desc: '()J', access: ACC_PUBLIC, maxLocals: 1, maxStack: 2, code: [LCONST_1, LRETURN] }], other);
    defineBoth([initMethod], short);
    const confused = (cls: string): AsmMethod => ({ name: `on${cls.slice(cls.lastIndexOf('/') + 1)}`, desc: '()I', maxLocals: 0, maxStack: 2, code: [...make(cls), INVOKEVIRTUAL, { c: ['method', s, 'f', '()I'] }, IRETURN_] });
    const pair = defineBoth([confused(s), confused(same), confused(other), confused(short)], callName('Conf'));
    const name = (cls: string): string => `on${cls.slice(cls.lastIndexOf('/') + 1)}`;
    expect(twice(pair, name(s), '()I')[0]).toEqual({ kind: 'value', value: 7 });
    expect(twice(pair, name(same), '()I')[0]).toEqual({ kind: 'value', value: 11 });
    // TypeScript runs these too, on stacks a verifier would have refused: only the native runs are compared
    for (const cls of [other, short]) {
      const m = pair.nat.methods.get(`${name(cls)}()I`)!;
      for (const slice of [undefined, 1]) for (let k = 0; k < 2; k++) expect(runNative(m, [], 1e9, slice)).toMatchObject({ kind: 'throw', cls: 'java/lang/VerifyError', pc: 7 });
    }
  });

  it('a selected method whose record has another shape is VerifyError, by invokevirtual and by invokeinterface', () => {
    const i = callName('I'), b = callName('B'), d = callName('D');
    defineBoth([{ name: 'm', desc: '(I)I', access: ACC_PUBLIC | ACC_ABSTRACT_ }], i, [], undefined, { access: ACC_PUBLIC | ACC_INTERFACE | ACC_ABSTRACT_ });
    defineBoth([initMethod, { name: 'm', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, maxStack: 2, code: [ILOAD, 1, ICONST_1, IADD, IRETURN_] }], b, [], undefined, { interfaces: [i] });
    const dm = defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', b, '<init>', '()V'] }, RETURN] },
      { name: 'm', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, maxStack: 2, code: [ILOAD, 1, ICONST_1 + 1, IADD, IRETURN_] }], d, [], b).nat.methods.get('m(I)I')!;
    const pair = defineBoth([
      { name: 'v', desc: '(I)I', maxLocals: 1, maxStack: 3, code: [...make(d), ILOAD, 0, INVOKEVIRTUAL, { c: ['method', b, 'm', '(I)I'] }, IRETURN_] },
      { name: 'i', desc: '(I)I', maxLocals: 1, maxStack: 3, code: [...make(d), ILOAD, 0, INVOKEINTERFACE, { c: ['imethod', i, 'm', '(I)I'] }, 2, 0, IRETURN_] },
    ], callName('Shape'));
    expect(twice(pair, 'v', '(I)I', [[5]])[0]).toEqual({ kind: 'value', value: 7 });
    expect(twice(pair, 'i', '(I)I', [[5]])[0]).toEqual({ kind: 'value', value: 7 });
    const words = new Uint32Array(native.memory.buffer);
    // D.m's record says it leaves two slots
    const shapeAt = (methodRecordAt(dm.id) + METHOD_SHAPE) >>> 2;
    const shape = words[shapeAt]!;
    expect(shape).toBe(2 | (1 << 16));
    words[shapeAt] = 2 | (2 << 16);
    try {
      for (const n of ['v', 'i']) {
        for (const slice of [undefined, 1]) expect(runNative(pair.nat.methods.get(`${n}(I)I`)!, [5], 1e9, slice)).toMatchObject({ kind: 'throw', cls: 'java/lang/VerifyError', pc: 9 });
      }
    } finally {
      words[shapeAt] = shape;
    }
    expect(runNative(pair.nat.methods.get('v(I)I')!, [5])).toMatchObject({ kind: 'value', value: 7 });
  });

  it('invokevirtual of a default method an interface gives a class, and of an Object method on an array', () => {
    const dI = callName('DI'), e = callName('E'), f = callName('F');
    defineBoth([{ name: 'd', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, maxStack: 2, code: [ILOAD, 1, BIPUSH, 20, IADD, IRETURN_] }], dI, [], undefined, { access: ACC_PUBLIC | ACC_INTERFACE | ACC_ABSTRACT_ });
    defineBoth([initMethod], e, [], undefined, { interfaces: [dI] });
    defineBoth([{ ...initMethod, code: [ALOAD, 0, INVOKESPECIAL, { c: ['method', e, '<init>', '()V'] }, RETURN] },
      { name: 'd', desc: '(I)I', access: ACC_PUBLIC, maxLocals: 2, maxStack: 2, code: [ILOAD, 1, BIPUSH, 30, IADD, IRETURN_] }], f, [], e);
    const pair = defineBoth([
      { name: 'onE', desc: '(I)I', maxLocals: 1, maxStack: 3, code: [...make(e), ILOAD, 0, INVOKEVIRTUAL, { c: ['method', e, 'd', '(I)I'] }, IRETURN_] },
      { name: 'onF', desc: '(I)I', maxLocals: 1, maxStack: 3, code: [...make(f), ILOAD, 0, INVOKEVIRTUAL, { c: ['method', e, 'd', '(I)I'] }, IRETURN_] },
      { name: 'arr', desc: '()I', maxLocals: 1, maxStack: 3, code: [ICONST_0 + 3, NEWARRAY, 10, DUP, INVOKEVIRTUAL, { c: ['method', 'java/lang/Object', 'equals', '(Ljava/lang/Object;)Z'] }, IRETURN_] },
      { name: 'arrs', desc: '()I', maxLocals: 1, maxStack: 4, code: [ICONST_0 + 3, NEWARRAY, 10, ICONST_0 + 3, NEWARRAY, 10, INVOKEVIRTUAL, { c: ['method', 'java/lang/Object', 'equals', '(Ljava/lang/Object;)Z'] }, IRETURN_] },
    ], callName('Def'));
    expect(twice(pair, 'onE', '(I)I', [[1]])[0]).toEqual({ kind: 'value', value: 21 });
    expect(twice(pair, 'onF', '(I)I', [[1]])[0]).toEqual({ kind: 'value', value: 31 });
    expect(twice(pair, 'arr', '()I')[0]).toEqual({ kind: 'value', value: 1 });
    expect(twice(pair, 'arrs', '()I')[0]).toEqual({ kind: 'value', value: 0 });
  });

  it('a continuation that throws in the middle of an unwind: the new exception goes on to the caller', () => {
    const cls = callName('KThrow');
    for (const jvm of [tsJvm, nJvm]) {
      jvm.natives.register({
        [`${cls}.k()I`]: (ctx) => new Invoke(ctx.method.cls.methods.get('s()I')!, [], (v) => v, () => ctx.jvm.throwNew('java/lang/IllegalArgumentException', 'from the continuation')),
      });
    }
    const caught = lasm([{ at: 's' }, NOP, INVOKESTATIC, { c: ['method', cls, 'mid', '()I'] }, { at: 'e' }, IRETURN_, { at: 'h' }, POP, BIPUSH, 55, IRETURN_]);
    const pair = defineBoth([
      { name: 's', desc: '()I', access: 0x0009 | ACC_SYNC, maxLocals: 1, maxStack: 3, code: throwNew('java/lang/IllegalStateException') },
      { name: 'k', desc: '()I', access: 0x0009 },
      // between the native and its caller: a frame the unwind passes through
      { name: 'mid', desc: '()I', maxLocals: 0, maxStack: 2, code: [NOP, NOP, INVOKESTATIC, { c: ['method', cls, 'k', '()I'] }, ICONST_1, IADD, IRETURN_] },
      { name: 'caught', desc: '()I', maxLocals: 1, maxStack: 2, code: caught.code, handlers: [[caught.at('s'), caught.at('e'), caught.at('h'), 'java/lang/IllegalArgumentException']] },
      { name: 'uncaught', desc: '()I', maxLocals: 1, maxStack: 2, code: [NOP, INVOKESTATIC, { c: ['method', cls, 'mid', '()I'] }, IRETURN_] },
    ], cls);
    expect(twice(pair, 'caught', '()I')[0]).toEqual({ kind: 'value', value: 55 });
    expect(twice(pair, 'uncaught', '()I')[0]).toEqual({ kind: 'throw', cls: 'java/lang/IllegalArgumentException', message: 'from the continuation', pc: 1 });
  });

  it('an invokestatic waiting for its class, met by the thread that initialises it, calls the method without waiting', () => {
    const w = callName('W');
    const c = defineBoth([
      { name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, maxStack: 0, code: [RETURN] },
      { name: 'get', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, BIPUSH, 3, IADD, IRETURN_] },
    ], w).nat;
    const pair = defineBoth([{ name: 'cw', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, INVOKESTATIC, { c: ['method', w, 'get', '(I)I'] }, IRETURN_] }], callName('CW'));
    expect(c.state).not.toBe('initialized');
    const was = c.state;
    let forced = 0;
    // the exit for the class's initialisation, met while `nThread` is the class's initialising thread (as when its
    // static initialiser calls code that calls the class's methods)
    const o = executeMethodNative(nJvm, native, pair.nat.methods.get('cw(I)I')!, [4], {
      thread: nThread,
      observe: (exit) => {
        if (exit !== EXIT_INIT_CLASS || forced++ > 0) return;
        c.state = 'initializing';
        c.initThread = nThread;
      },
    });
    c.state = was;
    c.initThread = null;
    expect(forced).toBe(1);
    expect(o).toMatchObject({ exit: EXIT_RETURNED, value: 7 });
    // and once the class is free, the call initialises it and is quickened as usual
    twice(pair, 'cw', '(I)I', [[4]]);
    expect(c.state).toBe('initialized');
  });
});

// --- monitors on the C loop ----------------------------------------------------------------------------------------

/** The kinds of exit a run of `m` in C makes (executeMethodNative's observe), on the reused native thread. */
function exitsOf(m: JMethod, args: readonly JValue[]): number[] {
  const exits: number[] = [];
  const o = executeMethodNative(nJvm, native, m, args, { thread: nThread, observe: (e) => exits.push(e) });
  if (o.exit === 'rejected') throw new Error(`the code check rejected ${m.nativeKey}`);
  return exits;
}

/** The exits of `exits` other than the run's last (the entry frame's return or throw, always TypeScript's). */
const midRun = (exits: readonly number[]): number[] => exits.slice(0, -1);

describe('monitors on the C loop', () => {
  const IFNE = 0x9a, IFLE = 0x9e;
  const OBJECT_WAIT: Const = ['method', 'java/lang/Object', 'wait', '()V'];
  const OBJECT_NOTIFY: Const = ['method', 'java/lang/Object', 'notify', '()V'];

  it('monitorenter and monitorexit, nested and recursive, run in C with no exit, the monitor free after', () => {
    const pair = defineBoth([
      { name: 'rec', desc: '(Ljava/lang/Object;Ljava/lang/Object;)I', maxLocals: 2, maxStack: 2, code: [
        ALOAD, 0, MONITORENTER, ALOAD, 0, MONITORENTER, ALOAD, 1, MONITORENTER, ALOAD, 0, MONITORENTER,
        ALOAD, 0, MONITOREXIT, ALOAD, 1, MONITOREXIT, ALOAD, 0, MONITOREXIT, ALOAD, 0, MONITOREXIT, ICONST_1, IRETURN_,
      ] },
    ], callName('MonRec'));
    twice(pair, 'rec', '(Ljava/lang/Object;Ljava/lang/Object;)I', [[objA, objB]]);
    const m = pair.nat.methods.get('rec(Ljava/lang/Object;Ljava/lang/Object;)I')!;
    expect(midRun(exitsOf(m, [objA, objB]))).toEqual([]);
    for (const jvm of [tsJvm, nJvm]) {
      const other = new JThread(nextId++, null);
      for (const o of [objA, objB]) {
        expect(jvm.threads.monitorEnter(other, o)).toBe(true);
        expect(monitorOf(o)).toMatchObject({ owner: other, count: 1 });
        jvm.threads.monitorExit(other, o);
      }
    }
  });

  it('a monitorexit of a monitor another thread holds is IllegalMonitorStateException in both modes, that thread still its owner', () => {
    const pair = defineBoth([
      { name: 'x', desc: '(Ljava/lang/Object;)I', maxLocals: 1, maxStack: 2, code: [NOP, ALOAD, 0, MONITOREXIT, ICONST_1, IRETURN_] },
      { name: 'ex', desc: '(Ljava/lang/Object;)I', maxLocals: 1, maxStack: 2, code: [ALOAD, 0, MONITORENTER, ALOAD, 0, MONITOREXIT, ALOAD, 0, MONITOREXIT, ICONST_1, IRETURN_] },
    ], callName('MonOther'));
    const other = new JThread(nextId++, null);
    expect(tsJvm.threads.monitorEnter(other, objB)).toBe(true);
    try {
      expect(twice(pair, 'x', '(Ljava/lang/Object;)I', [[objB]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IllegalMonitorStateException', pc: 3 });
      expect(monitorOf(objB)).toMatchObject({ owner: other, count: 1 });
    } finally {
      tsJvm.threads.monitorExit(other, objB);
    }
    // one exit too many, of a monitor the thread took in C
    expect(twice(pair, 'ex', '(Ljava/lang/Object;)I', [[objA]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IllegalMonitorStateException', pc: 8 });
    expect(monitorOf(objA)?.owner ?? null).toBeNull();
  });

  it('synchronized methods that return, throw, are unwound through and are static are entered and left in C, the lock given back once', () => {
    const cls = callName('SyncC');
    const catchAll = (body: LItem[], after: LItem[]): { code: Code; handlers: [number, number, number, null][] } => {
      const l = lasm([{ at: 's' }, ...body, { at: 'e' }, ...after]);
      return { code: l.code, handlers: [[l.at('s'), l.at('e'), l.at('h'), null]] };
    };
    const callerCatch = catchAll([ALOAD, 0, INVOKESTATIC, { c: ['method', cls, 'sthrow', '(Ljava/lang/Throwable;)I'] }, IRETURN_], [{ at: 'h' }, POP, BIPUSH, -1, IRETURN_]);
    const deep = catchAll([ALOAD, 0, INVOKESTATIC, { c: ['method', cls, 'mid', '(Ljava/lang/Throwable;)I'] }, IRETURN_], [{ at: 'h' }, POP, BIPUSH, -2, IRETURN_]);
    const pair = defineBoth([
      initMethod,
      { name: 'sv', desc: '(I)I', access: ACC_PUBLIC | ACC_SYNC, maxLocals: 2, maxStack: 2, code: [ILOAD, 1, ICONST_1, IADD, IRETURN_] },
      { name: 'ss', desc: '(I)I', access: 0x0009 | ACC_SYNC, maxLocals: 1, maxStack: 2, code: [ILOAD, 0, ICONST_1, ISUB, IRETURN_] },
      { name: 'sthrow', desc: '(Ljava/lang/Throwable;)I', access: 0x0009 | ACC_SYNC, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, ATHROW] },
      { name: 'mid', desc: '(Ljava/lang/Throwable;)I', maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKESTATIC, { c: ['method', cls, 'sthrow', '(Ljava/lang/Throwable;)I'] }, IRETURN_] },
      { name: 'callerCatch', desc: '(Ljava/lang/Throwable;)I', maxLocals: 1, maxStack: 2, code: callerCatch.code, handlers: callerCatch.handlers },
      { name: 'deep', desc: '(Ljava/lang/Throwable;)I', maxLocals: 1, maxStack: 2, code: deep.code, handlers: deep.handlers },
      { name: 'viaStatic', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'ss', '(I)I'] }, INVOKESTATIC, { c: ['method', cls, 'ss', '(I)I'] }, IRETURN_] },
      // its receiver an object of its own virtual machine's class, kept in a static field (its monitor made by its first call)
      { name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, maxStack: 2, code: [...make(cls), PUTSTATIC, { c: ['field', cls, 'inst', `L${cls};`] }, RETURN] },
      { name: 'viaInstance', desc: '(I)I', maxLocals: 1, maxStack: 3, code: [GETSTATIC, { c: ['field', cls, 'inst', `L${cls};`] }, ILOAD, 0, INVOKEVIRTUAL, { c: ['method', cls, 'sv', '(I)I'] }, IRETURN_] },
    ], cls, [['inst', `L${cls};`]]);
    const { keep, release } = keepAlive(tsJvm);
    try {
      const exc = keep(tsJvm.throwNew('java/lang/IllegalStateException', 'held').exception);
      twice(pair, 'viaStatic', '(I)I', [[5], [INT_MIN]]);
      twice(pair, 'viaInstance', '(I)I', [[7]]);
      expect(twice(pair, 'callerCatch', '(Ljava/lang/Throwable;)I', [[exc]])[0]).toEqual({ kind: 'value', value: -1 });
      expect(twice(pair, 'deep', '(Ljava/lang/Throwable;)I', [[exc]])[0]).toEqual({ kind: 'value', value: -2 });
      // once warm, none of them leaves the loop before its own end
      for (const [name, desc, args] of [['viaStatic', '(I)I', [5]], ['viaInstance', '(I)I', [7]], ['callerCatch', '(Ljava/lang/Throwable;)I', [exc]], ['deep', '(Ljava/lang/Throwable;)I', [exc]]] as const) {
        expect(midRun(exitsOf(pair.nat.methods.get(name + desc)!, args)), name).toEqual([]);
      }
      // each lock given back exactly once: another thread takes it at a count of 1
      for (const [jvm, c] of [[tsJvm, pair.ts], [nJvm, pair.nat]] as const) {
        const other = new JThread(nextId++, null);
        const lock = jvm.mirror(c);
        expect(jvm.threads.monitorEnter(other, lock)).toBe(true);
        expect(monitorOf(lock)).toMatchObject({ owner: other, count: 1 });
        jvm.threads.monitorExit(other, lock);
      }
    } finally {
      release();
    }
  });

  it('a monitor taken in C is the one the natives see: Thread.holdsLock inside a synchronized method and a monitorenter', () => {
    const cls = callName('Holds');
    const holds: Code = [LDC_W, { c: ['class', cls] }, INVOKESTATIC, { c: ['method', 'java/lang/Thread', 'holdsLock', '(Ljava/lang/Object;)Z'] }];
    const pair = defineBoth([
      { name: 'in', desc: '()I', access: 0x0009 | ACC_SYNC, maxLocals: 0, maxStack: 1, code: [...holds, IRETURN_] },
      { name: 'out', desc: '()I', maxLocals: 0, maxStack: 1, code: [INVOKESTATIC, { c: ['method', cls, 'in', '()I'] }, POP, ...holds, IRETURN_] },
      { name: 'block', desc: '(Ljava/lang/Object;)I', maxLocals: 1, maxStack: 2, code: [ALOAD, 0, MONITORENTER, ALOAD, 0, INVOKESTATIC, { c: ['method', 'java/lang/Thread', 'holdsLock', '(Ljava/lang/Object;)Z'] }, ALOAD, 0, MONITOREXIT, IRETURN_] },
    ], cls);
    expect(twice(pair, 'in', '()I')[0]).toEqual({ kind: 'value', value: 1 });
    expect(twice(pair, 'out', '()I')[0]).toEqual({ kind: 'value', value: 0 });
    expect(twice(pair, 'block', '(Ljava/lang/Object;)I', [[objA]])[0]).toEqual({ kind: 'value', value: 1 });
  });

  /** A class whose threads contend for a synchronized static method and for a monitor on an object in a static field, and wait and notify. */
  function contention(cls: string): AsmMethod[] {
    const n: Const = ['field', cls, 'n', 'I'];
    const k: Const = ['field', cls, 'k', 'I'];
    const lock: Const = ['field', cls, 'lock', OBJ];
    const flag: Const = ['field', cls, 'flag', 'I'];
    const value: Const = ['field', cls, 'value', 'I'];
    const loop = lasm([
      { at: 's' }, ILOAD, 0, { jump: IFLE, to: 'end' },
      INVOKESTATIC, { c: ['method', cls, 'inc', '()V'] },
      GETSTATIC, { c: lock }, MONITORENTER, GETSTATIC, { c: k }, ICONST_1, IADD, PUTSTATIC, { c: k }, GETSTATIC, { c: lock }, MONITOREXIT,
      IINC, 0, -1, { jump: GOTO, to: 's' },
      { at: 'end' }, RETURN,
    ]);
    const consumer = lasm([
      GETSTATIC, { c: lock }, DUP, ASTORE, 0, MONITORENTER,
      { at: 'w' }, GETSTATIC, { c: flag }, { jump: IFNE, to: 'got' }, GETSTATIC, { c: lock }, INVOKEVIRTUAL, { c: OBJECT_WAIT }, { jump: GOTO, to: 'w' },
      { at: 'got' }, GETSTATIC, { c: value }, ISTORE, 1, ALOAD, 0, MONITOREXIT, ILOAD, 1, IRETURN_,
    ]);
    return [
      { name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, maxStack: 2, code: [...make('java/lang/Object'), PUTSTATIC, { c: lock }, RETURN] },
      { name: 'inc', desc: '()V', access: 0x0009 | ACC_SYNC, maxLocals: 0, maxStack: 2, code: [GETSTATIC, { c: n }, ICONST_1, IADD, PUTSTATIC, { c: n }, RETURN] },
      { name: 'loop', desc: '(I)V', maxLocals: 1, maxStack: 2, code: loop.code },
      { name: 'consumer', desc: '()I', maxLocals: 2, maxStack: 2, code: consumer.code },
      { name: 'producer', desc: '()V', maxLocals: 1, maxStack: 2, code: [
        GETSTATIC, { c: lock }, DUP, ASTORE, 0, MONITORENTER, BIPUSH, 42, PUTSTATIC, { c: value }, ICONST_1, PUTSTATIC, { c: flag },
        GETSTATIC, { c: lock }, INVOKEVIRTUAL, { c: OBJECT_NOTIFY }, ALOAD, 0, MONITOREXIT, RETURN,
      ] },
      { name: 'get', desc: '()I', maxLocals: 0, maxStack: 2, code: [GETSTATIC, { c: n }, GETSTATIC, { c: k }, IADD, IRETURN_] },
    ];
  }

  /** Counts the times `jvm`'s scheduler finds a monitor taken and blocks a thread on it, while `fn` runs. */
  async function countingBlocks(jvm: Jvm, fn: () => Promise<void>): Promise<number> {
    const sched = jvm.threads;
    const enter = sched.monitorEnter;
    let blocks = 0;
    sched.monitorEnter = (t, o) => {
      const r = enter.call(sched, t, o);
      if (!r) blocks++;
      return r;
    };
    try {
      await fn();
    } finally {
      sched.monitorEnter = enter;
    }
    return blocks;
  }

  /** The value of `get()I` of `pair` in the mode of `jvm`. */
  const getOf = (jvm: Jvm, pair: Pair): number =>
    (jvm === tsJvm ? (runTs(pair.ts.methods.get('get()I')!, []) as { value: number }) : (runNative(pair.nat.methods.get('get()I')!, []) as { value: number })).value;

  it('two threads contending for monitors and a synchronized method: the blocked thread resumes and no increment is lost, in both modes, at several slices', async () => {
    const cls = callName('Contend');
    const pair = defineBoth(contention(cls), cls, [['n', 'I'], ['k', 'I'], ['lock', OBJ], ['flag', 'I'], ['value', 'I']]);
    for (const [jvm, c] of [[tsJvm, pair.ts], [nJvm, pair.nat]] as const) {
      for (const slice of [3, 7, 50]) {
        const before = getOf(jvm, pair);
        const saved = jvm.threads.slice;
        jvm.threads.slice = slice;
        try {
          const blocks = await countingBlocks(jvm, async () => {
            const a = jvm.threads.spawn(null, c.methods.get('loop(I)V')!, [300]);
            const b = jvm.threads.spawn(null, c.methods.get('loop(I)V')!, [300]);
            expect(await jvm.threads.run()).toBe('idle');
            expect([a.state, b.state, a.uncaught, b.uncaught]).toEqual(['terminated', 'terminated', null, null]);
          });
          expect(blocks, `slice ${slice}`).toBeGreaterThan(0);
        } finally {
          jvm.threads.slice = saved;
        }
        expect(getOf(jvm, pair) - before).toBe(1200);
      }
    }
  });

  it('a blocked thread is woken by a release in C: a slice that ends inside the monitor, then the holder leaves it', async () => {
    const cls = callName('Wake');
    const pair = defineBoth(contention(cls), cls, [['n', 'I'], ['k', 'I'], ['lock', OBJ], ['flag', 'I'], ['value', 'I']]);
    for (const [jvm, c] of [[tsJvm, pair.ts], [nJvm, pair.nat]] as const) {
      const saved = jvm.threads.slice;
      // the first thread stops inside its first synchronized call, and the second blocks on the class's monitor
      jvm.threads.slice = 6;
      try {
        const blocks = await countingBlocks(jvm, async () => {
          const a = jvm.threads.spawn(null, c.methods.get('loop(I)V')!, [1]);
          const b = jvm.threads.spawn(null, c.methods.get('loop(I)V')!, [1]);
          expect(await jvm.threads.run()).toBe('idle');
          expect([a.state, b.state]).toEqual(['terminated', 'terminated']);
        });
        expect(blocks).toBeGreaterThan(0);
      } finally {
        jvm.threads.slice = saved;
      }
    }
  });

  it('wait and notify across monitors taken and left in C: the consumer waits, the producer notifies and leaves, the consumer takes the value', async () => {
    const cls = callName('WaitNotify');
    const pair = defineBoth(contention(cls), cls, [['n', 'I'], ['k', 'I'], ['lock', OBJ], ['flag', 'I'], ['value', 'I']]);
    for (const [jvm, c] of [[tsJvm, pair.ts], [nJvm, pair.nat]] as const) {
      const consumer = jvm.threads.spawn(null, c.methods.get('consumer()I')!, []);
      const producer = jvm.threads.spawn(null, c.methods.get('producer()V')!, []);
      expect(await jvm.threads.run()).toBe('idle');
      expect([consumer.state, producer.state, consumer.uncaught, producer.uncaught]).toEqual(['terminated', 'terminated', null, null]);
      expect(consumer.result).toBe(42);
    }
  });

  it('an uncontended loop of monitors and synchronized calls leaves the C loop only for its slices', async () => {
    const cls = callName('Quiet');
    const pair = defineBoth(contention(cls), cls, [['n', 'I'], ['k', 'I'], ['lock', OBJ], ['flag', 'I'], ['value', 'I']]);
    const loop = pair.nat.methods.get('loop(I)V')!;
    // the class initialised and every instruction quickened first
    await nJvm.callStatic(cls, 'loop', '(I)V', [1]);
    exitsOf(loop, [1]);
    const exits = midRun(exitsOf(loop, [1000]));
    expect(exits.filter((e) => e !== EXIT_BUDGET)).toEqual([]);
  });
});

// --- intrinsics and natives the loop calls -------------------------------------------------------------------------

describe('intrinsics and natives the loop selects', () => {
  const CALOAD = 0x34, NEWARRAY_ = 0xbc, T_CHAR = 5, INVOKEVIRTUAL_ = 0xb6, INVOKESTATIC_ = 0xb8;
  const GET_CHARS: Const = ['method', 'java/lang/String', 'getChars', '(II[CI)V'];
  const ARRAYCOPY: Const = ['method', 'java/lang/System', 'arraycopy', '(Ljava/lang/Object;ILjava/lang/Object;II)V'];
  const CHAR_AT: Const = ['method', 'java/lang/String', 'charAt', '(I)C'];

  it('an intrinsic that answers, one that declines and throws, and a native that returns or throws, warm, in slices', () => {
    const cls = callName('Calls');
    // getChars(0, n, new char[size], 0), then the array's last char
    const chars = (n: number, size: number): Code => [
      LDC_W, { c: ['string', 'abc'] }, 0x03, BIPUSH, n, BIPUSH, size, NEWARRAY_, T_CHAR, DUP, ASTORE, 1, 0x03, INVOKEVIRTUAL_, { c: GET_CHARS },
      ALOAD, 1, BIPUSH, size - 1, CALOAD, IRETURN,
    ];
    // arraycopy of `len` chars of a char[3] into a char[2], then the copy's first char
    const copy: Code = [
      0x06, NEWARRAY_, T_CHAR, DUP, 0x03, BIPUSH, 0x41, 0x55, ASTORE, 0, ALOAD, 0, 0x03,
      0x05, NEWARRAY_, T_CHAR, DUP, ASTORE, 1, 0x03, ILOAD, 2, INVOKESTATIC_, { c: ARRAYCOPY },
      ALOAD, 1, 0x03, CALOAD, IRETURN,
    ];
    const pair = defineBoth([
      { name: 'fits', desc: '()I', maxLocals: 2, maxStack: 6, code: chars(3, 3) },
      { name: 'short', desc: '()I', maxLocals: 2, maxStack: 6, code: chars(3, 2) },
      { name: 'copy', desc: '(I)I', maxLocals: 3, maxStack: 6, code: [ILOAD, 0, ISTORE, 2, ...copy] },
      { name: 'at', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [LDC_W, { c: ['string', 'xyz'] }, ILOAD, 0, INVOKEVIRTUAL_, { c: CHAR_AT }, IRETURN] },
    ], cls);
    expect(twice(pair, 'fits', '()I')[0]).toEqual({ kind: 'value', value: 0x63 });
    expect(twice(pair, 'short', '()I')[0]).toMatchObject({ kind: 'throw' });
    const kinds = (name: string, args: readonly number[]): string[] => args.map((a) => twice(pair, name, '(I)I', [[a]])[0]!.kind);
    expect(kinds('copy', [1, 2, 3, -1])).toEqual(['value', 'value', 'throw', 'throw']);
    expect(kinds('at', [0, 2, 3, -1])).toEqual(['value', 'value', 'throw', 'throw']);
  });
});

/** Words of a thread record that differ between two threads in the same state: where their areas lie, and the token. */
const THREAD_OWN_WORDS = [THREAD_FRAMES >>> 2, THREAD_VALUES >>> 2, THREAD_TOKEN >>> 2];

describe('the driver\'s call of a native the loop leaves to it', () => {
  it('natives of 0 to 7 arguments of every kind, each kind of result and void: the arguments arrive and the result lands as in TypeScript', () => {
    const r = rng(907);
    const lists: Kind[][] = [[], ['I'], ['J'], ['D'], ['F'], ['L'], ['J', 'D'], ['L', 'F', 'I'], ['I', 'J', 'F', 'D'], ['I', 'J', 'F', 'D', 'L'], ['D', 'J', 'D', 'J', 'I'], ['I', 'I', 'J', 'I', 'D', 'L'], ['L', 'L', 'L', 'L', 'L', 'L', 'L']];
    const results = ['I', 'J', 'F', 'D', 'L', 'V'] as const;
    for (const kinds of lists) {
      for (const rk of results) {
        const cls = callName('NatArgs');
        const desc = `(${kinds.map(descOf).join('')})${rk === 'V' ? 'V' : descOf(rk)}`;
        // a value of the result's kind made from every argument, so that a misplaced one shows
        const fold = (...a: JValue[]): JValue | undefined => {
          let i = 0, j = 7n, f = Math.fround(0.5), d = 0.25;
          let o: JValue = null;
          a.forEach((v, n) => {
            const k = kinds[n]!;
            if (k === 'I') i = (i * 31 + (v as number)) | 0;
            else if (k === 'J') j = BigInt.asIntN(64, j * 3n + (v as bigint));
            else if (k === 'F') f = Math.fround(f + (v as number));
            else if (k === 'D') d = d * 2 + (v as number);
            else o = v;
            i = (i + n) | 0;
          });
          return rk === 'I' ? i : rk === 'J' ? j : rk === 'F' ? f : rk === 'D' ? d : rk === 'L' ? o : undefined;
        };
        for (const jvm of [tsJvm, nJvm]) jvm.natives.register({ [`${cls}.n${desc}`]: (_c: unknown, ...a: JValue[]) => fold(...a) });
        const slots = slotsOf(kinds);
        const ret = rk === 'V' ? [ICONST_0, IRETURN] : [RETURNS[rk]];
        const tdesc = `(${kinds.map(descOf).join('')})${rk === 'V' ? 'I' : descOf(rk)}`;
        const pair = defineBoth([
          { name: 'n', desc, access: 0x0009 },
          { name: 't', desc: tdesc, maxLocals: slots, maxStack: slots + 2, code: [...loadArgs(kinds), INVOKESTATIC, { c: ['method', cls, 'n', desc] }, ...ret] },
        ], cls);
        twice(pair, 't', tdesc, Array.from({ length: 3 }, () => kinds.map((k) => valueOf(k, r))));
      }
    }
  });

  it('the marker the quick call pushes is the frame pushNativeFrame pushes for the native, word for word, and it changes nothing when the frames area is full', () => {
    const cls = callName('Marker');
    nJvm.natives.register({ [`${cls}.n(JI)I`]: () => 0 });
    tsJvm.natives.register({ [`${cls}.n(JI)I`]: () => 0 });
    const pair = defineBoth([
      { name: 'n', desc: '(JI)I', access: 0x0009 },
      { name: 'caller', desc: '(JI)I', maxLocals: 3, maxStack: 5, code: [LLOAD, 0, ILOAD, 2, INVOKESTATIC, { c: ['method', cls, 'n', '(JI)I'] }, IRETURN_] },
    ], cls);
    const caller = pair.nat.methods.get('caller(JI)I')!;
    const callee = pair.nat.methods.get('n(JI)I')!;
    const words = (at: number, bytes: number): number[] => Array.from(U32.subarray(at >>> 2, (at + bytes) >>> 2));
    const record = (t: JThread): number[] => [THREAD_PC, THREAD_SP, THREAD_BASE, THREAD_DEPTH].map((o) => U32[(t.native!.at + o) >>> 2]!);
    const frames = (t: JThread): number[] => words(nativeRecord(t).frames, 2 * FRAME_RECORD_BYTES);
    const enter = (t: JThread): void => {
      expect(pushNativeFrame(t, caller, 0)).toBe('pushed');
      writeSlot(t, 0, 'J', 1n);
      writeSlot(t, 2, 'I', 2);
      setNativeSp(t, 3 + 3);
      setNativeFramePc(t, 5, 8);
    };
    const t1 = new JThread(nextId++, null);
    const t2 = new JThread(nextId++, null);
    expect(createNativeThread(nJvm, t1)).not.toBeNull();
    expect(createNativeThread(nJvm, t2)).not.toBeNull();
    try {
      enter(t1);
      enter(t2);
      expect(pushNativeMarker(t1.native!, callee, 3, U32[(methodRecordAt(callee.id) + METHOD_SHAPE) >>> 2]! >>> 16)).toBe(true);
      expect(pushNativeFrame(t2, callee, 3)).toBe('pushed');
      expect(frames(t1)).toEqual(frames(t2));
      expect(record(t1)).toEqual(record(t2));
      expect(t1.native!.continuations[1]).toBeUndefined();
      // a frames area with no room for one more: false, and the thread as it was
      popNativeFrame(t1);
      const capacity = U32[(t1.native!.at + THREAD_FRAMES_CAPACITY) >>> 2]!;
      U32[(t1.native!.at + THREAD_FRAMES_CAPACITY) >>> 2] = 1;
      const before = [...frames(t1), ...record(t1)];
      expect(pushNativeMarker(t1.native!, callee, 3, 1)).toBe(false);
      expect([...frames(t1), ...record(t1)]).toEqual(before);
      U32[(t1.native!.at + THREAD_FRAMES_CAPACITY) >>> 2] = capacity;
    } finally {
      t1.native!.finish();
      t2.native!.finish();
    }
  });

  it('a native on every frame of a deep recursion: the frames area grows under a marker, and at the frame limit the call is StackOverflowError as in TypeScript', () => {
    const cls = callName('NatRec');
    for (const jvm of [tsJvm, nJvm]) jvm.natives.register({ [`${cls}.n(I)I`]: (_c: unknown, v: JValue) => ((v as number) * 7 + 1) | 0 });
    const N: Const = ['method', cls, 'n', '(I)I'];
    // r(k) = k == 0 ? n(0) : n(k) + r(k - 1)
    const rec = lasm([
      ILOAD, 0, { jump: IFEQ, to: 'z' },
      ILOAD, 0, INVOKESTATIC, { c: N }, ILOAD, 0, ICONST_1, ISUB, INVOKESTATIC, { c: ['method', cls, 'r', '(I)I'] }, IADD, IRETURN_,
      { at: 'z' }, ICONST_0, INVOKESTATIC, { c: N }, IRETURN_,
    ]);
    // d(k): n(k), then d(k + 1), the depth reached when StackOverflowError comes back
    const deep = lasm([
      { at: 's' }, ILOAD, 0, INVOKESTATIC, { c: N }, POP, ILOAD, 0, ICONST_1, IADD, INVOKESTATIC, { c: ['method', cls, 'd', '(I)I'] }, { at: 'e' }, IRETURN_,
      { at: 'h' }, POP, ILOAD, 0, IRETURN_,
    ]);
    const pair = defineBoth([
      { name: 'n', desc: '(I)I', access: 0x0009 },
      { name: 'r', desc: '(I)I', maxLocals: 1, maxStack: 3, code: rec.code },
      { name: 'd', desc: '(I)I', maxLocals: 1, maxStack: 2, code: deep.code, handlers: [[deep.at('s'), deep.at('e'), deep.at('h'), 'java/lang/StackOverflowError']] },
    ], cls);
    twice(pair, 'r', '(I)I', [[1], [40], [3000]]);
    twice(pair, 'd', '(I)I', [[1]]);
  });

  it('the marker the loop pushes at a call of a native is the frame pushNativeMarker pushes, word for word', () => {
    const cls = callName('LoopMarker');
    for (const jvm of [tsJvm, nJvm]) jvm.natives.register({ [`${cls}.n(JI)I`]: () => 5 });
    const pair = defineBoth([
      { name: 'n', desc: '(JI)I', access: 0x0009 },
      { name: 'caller', desc: '(JI)I', maxLocals: 3, maxStack: 6, code: [NOP, LLOAD, 0, ILOAD, 2, INVOKESTATIC, { c: ['method', cls, 'n', '(JI)I'] }, IRETURN_] },
    ], cls);
    const caller = pair.nat.methods.get('caller(JI)I')!;
    const callee = pair.nat.methods.get('n(JI)I')!;
    expect(runNative(caller, [1n, 2])).toMatchObject({ kind: 'value', value: 5 });
    const words = (at: number, bytes: number): number[] => Array.from(U32.subarray(at >>> 2, (at + bytes) >>> 2));
    const state = (t: JThread): number[] => [
      ...[THREAD_PC, THREAD_SP, THREAD_BASE, THREAD_DEPTH].map((o) => U32[(t.native!.at + o) >>> 2]!),
      ...words(nativeRecord(t).frames, 2 * FRAME_RECORD_BYTES),
      ...words(U32[(t.native!.at + THREAD_VALUES) >>> 2]!, 8 * 8),
    ];
    const enter = (t: JThread): void => {
      expect(createNativeThread(nJvm, t)).not.toBeNull();
      expect(pushNativeFrame(t, caller, 0)).toBe('pushed');
      writeSlot(t, 0, 'J', 1n);
      writeSlot(t, 2, 'I', 2);
      U32[(t.native!.at + THREAD_ENTRY_DEPTH) >>> 2] = 1;
    };
    const t1 = new JThread(nextId++, null);
    const t2 = new JThread(nextId++, null);
    try {
      enter(t1);
      enter(t2);
      // nop, two loads, then the call: the loop pushes the marker and exits
      expect(native.run(t1.native!.at, 100)).toBe(EXIT_CALL);
      expect(U32[(nativeRecord(t1).frames + FRAME_RECORD_BYTES + FRAME_FLAGS) >>> 2]! & FRAME_MARKER).toBe(FRAME_MARKER);
      // the same call laid out in TypeScript: the loads' values, the caller's pc at the call and next pc after it
      writeSlot(t2, 3, 'J', 1n);
      writeSlot(t2, 5, 'I', 2);
      setNativeSp(t2, 6);
      setNativeFramePc(t2, 5, 8);
      expect(pushNativeMarker(t2.native!, callee, 3, U32[(methodRecordAt(callee.id) + METHOD_SHAPE) >>> 2]! >>> 16)).toBe(true);
      expect(state(t1)).toEqual(state(t2));
    } finally {
      t1.native!.finish();
      t2.native!.finish();
    }
  });

  it('the quick call leaves the thread record, the frames and the caller\'s slots word for word as the general path does, for every kind of result', () => {
    const kinds = ['I', 'J', 'F', 'D', 'L', 'V'] as const;
    const answers: Record<(typeof kinds)[number], JValue | undefined> = { I: -7, J: LONG_MIN + 5n, F: Math.fround(-2.5), D: 1e300, L: null, V: undefined };
    for (const k of kinds) {
      const cls = callName('Pin');
      const desc = `(JI)${k === 'V' ? 'V' : descOf(k)}`;
      for (const jvm of [tsJvm, nJvm]) jvm.natives.register({ [`${cls}.n${desc}`]: () => (k === 'L' ? objA : answers[k]) });
      const pair = defineBoth([
        { name: 'n', desc, access: 0x0009 },
        { name: 'caller', desc: '(JI)I', maxLocals: 3, maxStack: 6, code: [NOP, LLOAD, 0, ILOAD, 2, INVOKESTATIC, { c: ['method', cls, 'n', desc] }, ICONST_0, IRETURN_] },
      ], cls);
      const caller = pair.nat.methods.get('caller(JI)I')!;
      // a first run quickens the call and writes the native's record
      expect(runNative(caller, [1n, 2])).toMatchObject({ kind: 'value', value: 0 });
      const words = (at: number, bytes: number): number[] => Array.from(U32.subarray(at >>> 2, (at + bytes) >>> 2));
      const state = (t: JThread): number[] => {
        const rec = nativeRecord(t);
        return [...words(t.native!.at, THREAD_RECORD_BYTES).filter((_, i) => !THREAD_OWN_WORDS.includes(i)), ...words(rec.frames, 2 * FRAME_RECORD_BYTES), ...words(U32[(t.native!.at + THREAD_VALUES) >>> 2]!, 8 * 8)];
      };
      const run = (quick: boolean): { state: number[]; returns: string[] } => {
        const t = new JThread(nextId++, null);
        expect(createNativeThread(nJvm, t)).not.toBeNull();
        try {
          expect(pushNativeFrame(t, caller, 0)).toBe('pushed');
          writeSlot(t, 0, 'J', 1n);
          writeSlot(t, 2, 'I', 2);
          U32[(t.native!.at + THREAD_ENTRY_DEPTH) >>> 2] = 1;
          // nop, two loads, then the call exits to TypeScript
          expect(native.run(t.native!.at, 100)).toBe(EXIT_CALL);
          // the loop has pushed the native's marker; the general path takes it off and calls from the call instruction
          expect(U32[(nativeRecord(t).frames + FRAME_RECORD_BYTES + FRAME_FLAGS) >>> 2]! & FRAME_MARKER).toBe(FRAME_MARKER);
          callExitForTests(nJvm, t, quick);
          return { state: state(t), returns: [...t.native!.returns] };
        } finally {
          t.native!.finish();
        }
      };
      const quick = run(true);
      const general = run(false);
      expect(quick.state, `result ${k}`).toEqual(general.state);
      expect(quick.returns, `result ${k}`).toEqual(general.returns);
    }
  });

  it('a method that takes over a disposed Jvm\'s method id is called as itself through the quick call, never as the dead method', () => {
    const goneIds = new Set<number>();
    {
      const gone = newJvm(native);
      const cls = callName('GoneIds');
      const natives: Record<string, (c: unknown, v: JValue) => JValue> = {};
      const methods: AsmMethod[] = [];
      const code: Code = [];
      for (let i = 0; i < 40; i++) {
        natives[`${cls}.n${i}(I)I`] = (_c, v) => ((v as number) + 1) | 0;
        methods.push({ name: `n${i}`, desc: '(I)I', access: 0x0009 });
        code.push(ILOAD, 0, INVOKESTATIC, { c: ['method', cls, `n${i}`, '(I)I'] }, POP);
      }
      gone.natives.register(natives);
      methods.push({ name: 't', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [...code, ICONST_0, IRETURN_] });
      gone.loader.defineLibraryClass(cls, assembleClass(cls, methods));
      const c = gone.loader.loadBoot(cls)!;
      expect(executeMethodNative(gone, native, c.methods.get('t(I)I')!, [5])).toMatchObject({ exit: EXIT_RETURNED, value: 0 });
      for (let i = 0; i < 40; i++) goneIds.add(c.methods.get(`n${i}(I)I`)!.id);
      gone.dispose();
    }
    const cls = callName('TakesIds');
    const natives: Record<string, (c: unknown, a: JValue, b: JValue) => JValue> = {};
    const methods: AsmMethod[] = [];
    for (let i = 0; i < 400; i++) {
      natives[`${cls}.m${i}(JI)J`] = (_c, a, b) => (a as bigint) * 3n + BigInt(b as number) + BigInt(i);
      methods.push({ name: `m${i}`, desc: '(JI)J', access: 0x0009 });
    }
    nJvm.natives.register(natives);
    nJvm.loader.defineLibraryClass(cls, assembleClass(cls, methods));
    const c = nJvm.loader.loadBoot(cls)!;
    const taken = [...c.methods.values()].filter((m) => goneIds.has(m.id));
    expect(taken.length, 'a method of the new class took a dead method\'s id').toBeGreaterThan(0);
    for (const m of taken) {
      const i = Number(m.name.slice(1));
      const callerName = callName('TakesIdsCaller');
      nJvm.loader.defineLibraryClass(callerName, assembleClass(callerName, [{ name: 't', desc: '(J)J', maxLocals: 2, maxStack: 4, code: [LLOAD, 0, BIPUSH, 9, INVOKESTATIC, { c: ['method', cls, m.name, '(JI)J'] }, LRETURN] }]));
      const t = nJvm.loader.loadBoot(callerName)!.methods.get('t(J)J')!;
      for (const v of [4n, -11n]) expect(executeMethodNative(nJvm, native, t, [v])).toMatchObject({ exit: EXIT_RETURNED, value: v * 3n + 9n + BigInt(i) });
    }
  });

  it('a disposed Jvm\'s methods that went through the quick call are collected with it', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const ref = ((): WeakRef<JMethod> => {
      const gone = newJvm(native);
      const cls = callName('Collected');
      gone.natives.register({ [`${cls}.n(I)I`]: (_c: unknown, v: JValue) => ((v as number) * 2) | 0 });
      gone.loader.defineLibraryClass(cls, assembleClass(cls, [
        { name: 'n', desc: '(I)I', access: 0x0009 },
        { name: 't', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 'n', '(I)I'] }, IRETURN_] },
      ]));
      const c = gone.loader.loadBoot(cls)!;
      expect(executeMethodNative(gone, native, c.methods.get('t(I)I')!, [21])).toMatchObject({ exit: EXIT_RETURNED, value: 42 });
      const w = new WeakRef(c.methods.get('n(I)I')!);
      gone.dispose();
      // the heap gives a disposed Jvm's class ids back (and lets go of its classes) at its next collection
      collectNow();
      return w;
    })();
    // deref keeps its target alive to the end of the job it runs in: each collection runs in a job of its own
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    let alive = true;
    for (let i = 0; i < 10 && alive; i++) {
      await tick();
      gc();
      await tick();
      alive = ref.deref() !== undefined;
    }
    expect(alive).toBe(false);
  });

  it('what a native allocates for its result is held until the result is on the caller\'s stack, through collections', () => {
    const cls = callName('NatAlloc');
    for (const jvm of [tsJvm, nJvm]) {
      jvm.natives.register({
        // a string, with garbage made before and after it
        [`${cls}.s(I)Ljava/lang/String;`]: (ctx: { jvm: Jvm }, v: JValue) => {
          ctx.jvm.heap.newString('garbage before');
          const out = ctx.jvm.heap.newString(`value ${v as number}`);
          ctx.jvm.heap.newString('garbage after');
          return out;
        },
      });
    }
    const HASH: Const = ['method', 'java/lang/String', 'hashCode', '()I'];
    const pair = defineBoth([
      { name: 's', desc: '(I)Ljava/lang/String;', access: 0x0009 },
      { name: 't', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, INVOKESTATIC, { c: ['method', cls, 's', '(I)Ljava/lang/String;'] }, INVOKEVIRTUAL, { c: HASH }, IRETURN_] },
    ], cls);
    const want = (k: number): number => {
      let h = 0;
      for (const ch of `value ${k}`) h = (h * 31 + ch.charCodeAt(0)) | 0;
      return h;
    };
    for (const k of [0, 5, -3]) expect(twice(pair, 't', '(I)I', [[k]])[0]).toMatchObject({ kind: 'value', value: want(k) });
  });
});

// --- objects and arrays --------------------------------------------------------------------------------------------

const LDC = 0x12, LDC2_W = 0x14, POP = 0x57, DUP = 0x59, IF_ACMPEQ = 0xa5, ATHROW = 0xbf;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, GETFIELD = 0xb4, PUTFIELD = 0xb5, NEW = 0xbb, NEWARRAY = 0xbc, ANEWARRAY = 0xbd;
const ARRAYLENGTH = 0xbe, CHECKCAST = 0xc0, INSTANCEOF = 0xc1, MULTIANEWARRAY = 0xc5, AALOAD = 0x32, AASTORE = 0x53, IFNULL = 0xc6;

/** Code: bytes and constant-pool operands (2-byte, or 1-byte for ldc). */
type Code = (number | { readonly c: Const } | { readonly c1: Const })[];
/** The bytes `code` takes. */
const codeBytes = (code: Code): number => code.reduce<number>((n, x) => n + (typeof x === 'number' ? 1 : 'c' in x ? 2 : 1), 0);

/** A field's descriptor letter and the kind of value that carries it on the stack. */
const FIELD_KINDS = ['Z', 'B', 'C', 'S', 'I', 'F', 'J', 'D', 'L'] as const;
type FieldKind = (typeof FIELD_KINDS)[number];
const stackKind = (k: FieldKind): Kind => (k === 'Z' || k === 'B' || k === 'C' || k === 'S' ? 'I' : k);
const fieldDesc = (k: FieldKind): string => (k === 'L' ? OBJ : k);
/** Values for a field of kind `k`: what Java code may store there, including ints beyond a narrow field's range. */
function fieldValues(k: FieldKind, seed: number): JValue[][] {
  if (k === 'L') return [[null], [objA], [objB]];
  const sk = stackKind(k) as Exclude<Kind, 'L'>;
  const extra = sk === 'I' ? [0x1ff, 0x1ffff, -129, 128, 255, 256, 65535, 65536, -32769, 32768].map((v) => [v]) : [];
  return [...tuples([sk], seed, 12), ...extra];
}

/** The word at `pc` of `m`'s code in the block, and the code's length there. */
function blockWord(m: JMethod, pc: number): { word: number; length: number } {
  return { word: U32[(codeFor(m) >>> 2) + pc]!, length: U32[(methodRecordAt(m.id) + METHOD_CODE_LENGTH) >>> 2]! };
}

/**
 * sameInBothModes, with the instructions at `pcs` of the C mode's method checked: their opcodes as the class file has
 * them before the first run (which resolves and rewrites them), quick forms after, the code's length unchanged; the
 * later tuples run the quick forms.
 */
function quickensInBothModes(pair: Pair, name: string, desc: string, argTuples: readonly (readonly JValue[])[], pcs: readonly number[]): Outcome[] {
  const m = pair.nat.methods.get(name + desc)!;
  // the code is written into the block at the first run: write it now to see the words before
  expect(codeFor(m)).not.toBe(0);
  const bytes = m.code!.code;
  const before = pcs.map((pc) => blockWord(m, pc));
  pcs.forEach((pc, i) => expect(before[i]!.word, `${name} pc ${pc} before`).toBe(bytes[pc]));
  const out = sameInBothModes(pair, name, desc, argTuples);
  pcs.forEach((pc, i) => {
    const after = blockWord(m, pc);
    expect(after.word, `${name} pc ${pc} after`).toBeGreaterThanOrEqual(0x100);
    expect(after.length).toBe(before[i]!.length);
  });
  return out;
}

const LOAD_OF: Record<Kind, number> = LOAD;
const RET_OF: Record<Kind, number> = RETURNS;

describe('fields', () => {
  let n = 0;
  const unique = (base: string): string => `${base}${n++}`;

  /** A class with an instance field and a static field of every kind, named f<kind>, and a subclass of it. */
  function fieldClasses(): { f: string; g: string; s: string } {
    const f = unique('d/F');
    const g = unique('d/G');
    const s = unique('d/S');
    const fields = FIELD_KINDS.map((k) => [`f${k}`, fieldDesc(k)] as [string, string]);
    defineBoth([], f, [], undefined, { instanceFields: fields });
    defineBoth([], g, [], f);
    defineBoth([], s, fields);
    return { f, g, s };
  }

  it('every kind of instance and static field, written and read, through the class and through a subclass, then quick', () => {
    const { f, g, s } = fieldClasses();
    const methods: AsmMethod[] = [];
    for (const k of FIELD_KINDS) {
      const sk = stackKind(k);
      const slots = wide(sk) ? 2 : 1;
      const ref = (cls: string): { c: Const } => ({ c: ['field', cls, `f${k}`, fieldDesc(k)] });
      const inst = (cls: string, owner: string): Code => [
        NEW, { c: ['class', cls] }, ASTORE, slots, ALOAD, slots, LOAD_OF[sk], 0, PUTFIELD, ref(owner), ALOAD, slots, GETFIELD, ref(owner), RET_OF[sk],
      ];
      methods.push({ name: `inst${k}`, desc: methodDesc([sk], sk), maxLocals: slots + 1, maxStack: 4, code: inst(f, f) });
      methods.push({ name: `sub${k}`, desc: methodDesc([sk], sk), maxLocals: slots + 1, maxStack: 4, code: inst(g, g) });
      methods.push({ name: `stat${k}`, desc: methodDesc([sk], sk), maxLocals: slots, maxStack: 4, code: [LOAD_OF[sk], 0, PUTSTATIC, ref(s), GETSTATIC, ref(s), RET_OF[sk]] });
      methods.push({ name: `zero${k}`, desc: methodDesc([], sk), maxLocals: 0, maxStack: 2, code: [NEW, { c: ['class', f] }, GETFIELD, ref(f), RET_OF[sk]] });
    }
    const pair = defineBoth(methods);
    for (const k of FIELD_KINDS) {
      const sk = stackKind(k);
      const desc = methodDesc([sk], sk);
      quickensInBothModes(pair, `inst${k}`, desc, fieldValues(k, 40), [0, 9, 14]);
      quickensInBothModes(pair, `sub${k}`, desc, fieldValues(k, 41), [0, 9, 14]);
      quickensInBothModes(pair, `stat${k}`, desc, fieldValues(k, 42), [2, 5]);
      const z = quickensInBothModes(pair, `zero${k}`, methodDesc([], sk), [[], []], [0, 3]);
      expect(sameValue((z[0] as { value: JValue }).value, k === 'L' ? null : k === 'J' ? 0n : 0)).toBe(true);
    }
  });

  it('a null receiver for every field instruction, and a static instruction on an instance field and back', () => {
    const { f, s } = fieldClasses();
    const methods: AsmMethod[] = [];
    const zeroOf: Record<Kind, number> = { I: ICONST_0, J: LCONST_0, F: 0x0b, D: 0x0e, L: ACONST_NULL };
    for (const k of FIELD_KINDS) {
      const sk = stackKind(k);
      const ref: { c: Const } = { c: ['field', f, `f${k}`, fieldDesc(k)] };
      methods.push({ name: `get${k}`, desc: methodDesc([], sk), maxLocals: 0, code: [ACONST_NULL, GETFIELD, ref, RET_OF[sk]] });
      methods.push({ name: `put${k}`, desc: '()V', maxLocals: 0, code: [ACONST_NULL, zeroOf[sk], PUTFIELD, ref, RETURN] });
    }
    methods.push({ name: 'staticAsInstance', desc: '()I', maxLocals: 0, code: [GETSTATIC, { c: ['field', f, 'fI', 'I'] }, IRETURN] });
    methods.push({ name: 'instanceAsStatic', desc: '()I', maxLocals: 0, code: [ACONST_NULL, GETFIELD, { c: ['field', s, 'fI', 'I'] }, IRETURN] });
    methods.push({ name: 'noField', desc: '()I', maxLocals: 0, code: [GETSTATIC, { c: ['field', s, 'missing', 'I'] }, IRETURN] });
    const pair = defineBoth(methods);
    for (const k of FIELD_KINDS) {
      const sk = stackKind(k);
      for (const [name, desc, pc] of [[`get${k}`, methodDesc([], sk), 1], [`put${k}`, '()V', 2]] as const) {
        const [o] = sameInBothModes(pair, name, desc, [[], []]);
        expect(o).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc });
      }
    }
    expect(sameInBothModes(pair, 'staticAsInstance', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IncompatibleClassChangeError' });
    expect(sameInBothModes(pair, 'instanceAsStatic', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IncompatibleClassChangeError' });
    expect(sameInBothModes(pair, 'noField', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NoSuchFieldError' });
  });

  it('a static of a class not yet initialised: its initialiser runs once; one whose initialiser throws; new of such a class', () => {
    const count = unique('d/Count');
    const u = unique('d/U');
    const w = unique('d/W');
    const t = unique('d/T');
    const bump: Code = [GETSTATIC, { c: ['field', count, 'n', 'I'] }, ICONST_0 + 1, IADD, PUTSTATIC, { c: ['field', count, 'n', 'I'] }];
    defineBoth([], count, [['n', 'I']]);
    defineBoth([{ name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, code: [...bump, BIPUSH, 42, PUTSTATIC, { c: ['field', u, 'v', 'I'] }, RETURN] }], u, [['v', 'I']]);
    defineBoth([{ name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, code: [...bump, RETURN] }], w, [], undefined, { instanceFields: [['x', 'I']] });
    defineBoth([{ name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, code: [ACONST_NULL, ATHROW] }], t, [['v', 'I']]);
    const pair = defineBoth([
      { name: 'u', desc: '()I', maxLocals: 0, code: [GETSTATIC, { c: ['field', u, 'v', 'I'] }, IRETURN] },
      { name: 'w', desc: '()I', maxLocals: 0, code: [NEW, { c: ['class', w] }, GETFIELD, { c: ['field', w, 'x', 'I'] }, IRETURN] },
      { name: 'n', desc: '()I', maxLocals: 0, code: [GETSTATIC, { c: ['field', count, 'n', 'I'] }, IRETURN] },
      { name: 't', desc: '()I', maxLocals: 0, code: [GETSTATIC, { c: ['field', t, 'v', 'I'] }, IRETURN] },
      { name: 'tput', desc: '()V', maxLocals: 0, code: [ICONST_0, PUTSTATIC, { c: ['field', t, 'v', 'I'] }, RETURN] },
    ]);
    expect(quickensInBothModes(pair, 'u', '()I', [[], [], []], [0]).map((o) => (o as { value: number }).value)).toEqual([42, 42, 42]);
    expect(quickensInBothModes(pair, 'w', '()I', [[], []], [0, 3]).map((o) => (o as { value: number }).value)).toEqual([0, 0]);
    expect(sameInBothModes(pair, 'n', '()I', [[]])).toEqual([{ kind: 'value', value: 2 }]);
    const [first, second] = sameInBothModes(pair, 't', '()I', [[], []]);
    expect(first).toMatchObject({ kind: 'throw', cls: 'java/lang/ExceptionInInitializerError', pc: 0 });
    expect(second).toEqual({ kind: 'throw', cls: 'java/lang/NoClassDefFoundError', message: `Could not initialize class ${t.replace('/', '.')}`, pc: 0 });
    expect(sameInBothModes(pair, 'tput', '()V', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NoClassDefFoundError', pc: 1 });
    // a static access never initialised stays unquickened in the block
    expect(blockWord(pair.nat.methods.get('t()I')!, 0).word).toBe(QUICK_NEEDS_INIT);
  });

  it('new of an interface or an abstract class, and of a class that does not exist', () => {
    const i = unique('d/I');
    const a = unique('d/A');
    defineBoth([], i, [], undefined, { access: 0x0601 });
    defineBoth([], a, [], undefined, { access: 0x0421 });
    const pair = defineBoth([
      { name: 'i', desc: '()I', maxLocals: 0, code: [NEW, { c: ['class', i] }, POP, ICONST_0, IRETURN] },
      { name: 'a', desc: '()I', maxLocals: 0, code: [NEW, { c: ['class', a] }, POP, ICONST_0, IRETURN] },
      { name: 'x', desc: '()I', maxLocals: 0, code: [NEW, { c: ['class', 'd/NoSuchClass'] }, POP, ICONST_0, IRETURN] },
    ]);
    expect(sameInBothModes(pair, 'i', '()I', [[]])[0]).toEqual({ kind: 'throw', cls: 'java/lang/InstantiationError', message: i.replace('/', '.'), pc: 0 });
    expect(sameInBothModes(pair, 'a', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/InstantiationError', pc: 0 });
    expect(sameInBothModes(pair, 'x', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NoClassDefFoundError', pc: 0 });
  });
});

describe('arrays', () => {
  /** Each array type: newarray's code (0 for Object[] through anewarray), the element kind, load and store opcodes. */
  const TYPES = [
    { t: 'Z', code: 4, k: 'I', load: 0x33, store: 0x54 },
    { t: 'C', code: 5, k: 'I', load: 0x34, store: 0x55 },
    { t: 'F', code: 6, k: 'F', load: 0x30, store: 0x51 },
    { t: 'D', code: 7, k: 'D', load: 0x31, store: 0x52 },
    { t: 'B', code: 8, k: 'I', load: 0x33, store: 0x54 },
    { t: 'S', code: 9, k: 'I', load: 0x35, store: 0x56 },
    { t: 'I', code: 10, k: 'I', load: 0x2e, store: 0x4f },
    { t: 'J', code: 11, k: 'J', load: 0x2f, store: 0x50 },
    { t: 'L', code: 0, k: 'L', load: AALOAD, store: AASTORE },
  ] as const;
  const make = (code: number): Code => (code === 0 ? [ANEWARRAY, { c: ['class', 'java/lang/Object'] }] : [NEWARRAY, code]);
  const LENGTHS = [0, 1, 3, 1000, -1];
  const INDEXES = [0, 1, 2, 999, 1000, -1, INT_MAX, INT_MIN];

  it('every array type made, stored into and loaded from, values truncated as Java does, indexes in and out of range', () => {
    const methods: AsmMethod[] = [];
    for (const { t, code, k, load, store } of TYPES) {
      const slots = wide(k) ? 2 : 1;
      const arr = 2 + slots;
      methods.push({
        name: `rw${t}`, desc: methodDesc(['I', 'I', k], k), maxLocals: arr + 1, maxStack: 5,
        code: [ILOAD, 0, ...make(code), ASTORE, arr, ALOAD, arr, ILOAD, 1, LOAD_OF[k], 2, store, ALOAD, arr, ILOAD, 1, load, RET_OF[k]],
      });
      methods.push({ name: `ld${t}`, desc: methodDesc(['I', 'I'], k), maxLocals: 2, maxStack: 3, code: [ILOAD, 0, ...make(code), ILOAD, 1, load, RET_OF[k]] });
      methods.push({ name: `len${t}`, desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, ...make(code), ARRAYLENGTH, IRETURN] });
    }
    // an object of the mode's own made and stored (an object made by one Jvm is of a class the other does not have)
    methods.push({
      name: 'rwObject', desc: '(II)I', maxLocals: 3, maxStack: 5,
      code: [ILOAD, 0, ...make(0), ASTORE, 2, ALOAD, 2, ILOAD, 1, NEW, { c: ['class', 'java/lang/Object'] }, AASTORE, ALOAD, 2, ILOAD, 1, AALOAD, INSTANCEOF, { c: ['class', 'java/lang/Object'] }, IRETURN],
    });
    const pair = defineBoth(methods);
    for (const { t, code, k } of TYPES) {
      const vs = k === 'L' ? [[null]] : [...tuples([k], 50 + code, 6), ...(k === 'I' ? [[0x1ff], [0x1ffff], [-129], [0x18000], [3]] : [])];
      const rw: JValue[][] = [];
      let i = 0;
      for (const len of LENGTHS) for (const idx of INDEXES) rw.push([len, idx, vs[i++ % vs.length]![0]!]);
      // and every value at a good index
      for (const v of vs) rw.push([4, 3, v[0]!]);
      quickensInBothModes(pair, `rw${t}`, methodDesc(['I', 'I', k], k), rw, [2]);
      quickensInBothModes(pair, `ld${t}`, methodDesc(['I', 'I'], k), LENGTHS.flatMap((len) => INDEXES.map((idx) => [len, idx])), [2]);
      const lens = quickensInBothModes(pair, `len${t}`, '(I)I', [...LENGTHS.map((l) => [l]), [100_000]], [2]);
      expect(lens.slice(0, 4).map((o) => (o as { value: number }).value)).toEqual([0, 1, 3, 1000]);
      expect(lens[4]).toEqual({ kind: 'throw', cls: 'java/lang/NegativeArraySizeException', message: null, pc: 2 });
    }
    const objs = quickensInBothModes(pair, 'rwObject', '(II)I', LENGTHS.flatMap((len) => INDEXES.map((idx) => [len, idx])), [2, 11, 20]);
    expect(objs.filter((o) => o.kind === 'value' && o.value === 1).length).toBeGreaterThan(4);
  });

  it('a null array for every load, store and arraylength', () => {
    const zeroOf: Record<Kind, number> = { I: ICONST_0, J: LCONST_0, F: 0x0b, D: 0x0e, L: ACONST_NULL };
    const methods: AsmMethod[] = [{ name: 'len', desc: '()I', maxLocals: 0, code: [ACONST_NULL, ARRAYLENGTH, IRETURN] }];
    for (const { t, k, load, store } of TYPES) {
      methods.push({ name: `ld${t}`, desc: methodDesc([], k), maxLocals: 0, code: [ACONST_NULL, ICONST_0, load, RET_OF[k]] });
      methods.push({ name: `st${t}`, desc: '()V', maxLocals: 0, code: [ACONST_NULL, ICONST_0, zeroOf[k], store, RETURN] });
    }
    const pair = defineBoth(methods);
    expect(sameInBothModes(pair, 'len', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 1 });
    for (const { t, k } of TYPES) {
      expect(sameInBothModes(pair, `ld${t}`, methodDesc([], k), [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 2 });
      expect(sameInBothModes(pair, `st${t}`, '()V', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException', pc: 3 });
    }
  });

  it('aastore: the wrong type, null, a subtype, into Object[], an interface array, int[][]', () => {
    /** An array of `cls` with one element, then a store of what `value` pushes; returns 1 when it is stored. */
    const store = (name: string, cls: string, value: Code): AsmMethod => ({
      name, desc: '()I', maxLocals: 1, maxStack: 4,
      code: [ICONST_0 + 1, ANEWARRAY, { c: ['class', cls] }, ASTORE, 0, ALOAD, 0, ICONST_0, ...value, AASTORE, ICONST_0 + 1, IRETURN],
    });
    const obj: Code = [NEW, { c: ['class', 'java/lang/Object'] }];
    const str: Code = [LDC, { c1: ['string', 'a string'] }];
    const methods = [
      store('objIntoObjects', 'java/lang/Object', obj),
      store('stringIntoObjects', 'java/lang/Object', str),
      store('intsIntoObjects', 'java/lang/Object', [ICONST_0 + 2, NEWARRAY, 10]),
      store('objIntoStrings', 'java/lang/String', obj),
      store('nullIntoStrings', 'java/lang/String', [ACONST_NULL]),
      store('stringIntoStrings', 'java/lang/String', str),
      store('stringIntoComparables', 'java/lang/Comparable', str),
      store('objIntoComparables', 'java/lang/Comparable', obj),
      store('intsIntoIntArrays', '[I', [ICONST_0 + 2, NEWARRAY, 10]),
      store('longsIntoIntArrays', '[I', [ICONST_0 + 2, NEWARRAY, 11]),
      store('objIntoIntArrays', '[I', obj),
      store('intArraysIntoCloneables', 'java/lang/Cloneable', [ICONST_0 + 2, NEWARRAY, 10]),
      store('stringsIntoObjectArrays', '[Ljava/lang/Object;', [ICONST_0 + 1, ANEWARRAY, { c: ['class', 'java/lang/String'] }]),
      store('objectsIntoStringArrays', '[Ljava/lang/String;', [ICONST_0 + 1, ANEWARRAY, { c: ['class', 'java/lang/Object'] }]),
    ];
    const pair = defineBoth(methods);
    const got = Object.fromEntries(methods.map((m) => [m.name, quickensInBothModes(pair, m.name, m.desc, [[], []], [1])[0]!]));
    for (const ok of ['objIntoObjects', 'stringIntoObjects', 'intsIntoObjects', 'nullIntoStrings', 'stringIntoStrings', 'stringIntoComparables', 'intsIntoIntArrays', 'intArraysIntoCloneables', 'stringsIntoObjectArrays']) {
      expect(got[ok], ok).toEqual({ kind: 'value', value: 1 });
    }
    expect(got.objIntoStrings).toMatchObject({ kind: 'throw', cls: 'java/lang/ArrayStoreException', message: 'java.lang.Object' });
    expect(got.objIntoComparables).toMatchObject({ kind: 'throw', cls: 'java/lang/ArrayStoreException', message: 'java.lang.Object' });
    expect(got.longsIntoIntArrays).toMatchObject({ kind: 'throw', cls: 'java/lang/ArrayStoreException', message: '[J' });
    expect(got.objIntoIntArrays).toMatchObject({ kind: 'throw', cls: 'java/lang/ArrayStoreException' });
    expect(got.objectsIntoStringArrays).toMatchObject({ kind: 'throw', cls: 'java/lang/ArrayStoreException', message: '[Ljava.lang.Object;' });
  });

  it('a negative count is NegativeArraySizeException before the array class is made, as TypeScript orders it', () => {
    // anewarray of a class whose array class does not exist yet: making it allocates tables, which here fail
    defineBoth([], 'd/NeverArrayed');
    const pair = defineBoth([{ name: 'neg', desc: '(I)I', maxLocals: 1, code: [ILOAD, 0, ANEWARRAY, { c: ['class', 'd/NeverArrayed'] }, ARRAYLENGTH, IRETURN] }]);
    // the method's code is in the block first (codeFor allocates), so the next table allocation is the array class's
    expect(codeFor(pair.nat.methods.get('neg(I)I')!)).not.toBe(0);
    failTableAllocation(1);
    try {
      expect(sameInBothModes(pair, 'neg', '(I)I', [[-1]])[0]).toEqual({ kind: 'throw', cls: 'java/lang/NegativeArraySizeException', message: null, pc: 2 });
    } finally {
      failTableAllocation(undefined);
    }
    // newarray's primitive array classes exist from the start: the same order there is not visible
    expect(sameInBothModes(pair, 'neg', '(I)I', [[3], [-2]]).map((o) => o.kind)).toEqual(['value', 'throw']);
  });

  it('multianewarray of three dimensions, counts zero and negative, always through TypeScript', () => {
    const m3: Code = [ILOAD, 0, ILOAD, 1, ILOAD, 2, MULTIANEWARRAY, { c: ['class', '[[[I'] }, 3, ASTORE, 3];
    const pair = defineBoth([
      { name: 'outer', desc: '(III)I', maxLocals: 4, code: [...m3, ALOAD, 3, ARRAYLENGTH, IRETURN] },
      { name: 'inner', desc: '(III)I', maxLocals: 4, code: [...m3, ALOAD, 3, ICONST_0, AALOAD, ICONST_0, AALOAD, ARRAYLENGTH, IRETURN] },
      { name: 'two', desc: '(II)I', maxLocals: 4, code: [ILOAD, 0, ILOAD, 1, MULTIANEWARRAY, { c: ['class', '[[[J'] }, 2, ICONST_0, AALOAD, ARRAYLENGTH, IRETURN] },
    ]);
    const counts3 = [[2, 3, 4], [0, 3, 4], [2, 0, 4], [2, 3, 0], [-1, 3, 4], [2, -1, 4], [2, 3, -1], [0, -1, 4], [0, 0, 0]];
    const outer = sameInBothModes(pair, 'outer', '(III)I', counts3);
    expect(outer[0]).toEqual({ kind: 'value', value: 2 });
    expect(outer[4]).toEqual({ kind: 'throw', cls: 'java/lang/NegativeArraySizeException', message: null, pc: 6 });
    const inner = sameInBothModes(pair, 'inner', '(III)I', counts3);
    expect(inner[0]).toEqual({ kind: 'value', value: 4 });
    expect(sameInBothModes(pair, 'two', '(II)I', [[2, 5], [1, 0], [0, 1]])[0]).toEqual({ kind: 'value', value: 5 });
  });
});

describe('type tests', () => {
  it('checkcast and instanceof over a hierarchy with interfaces, arrays of arrays, primitive arrays and null', () => {
    const iface = 'd/TIface';
    const base = 'd/TBase';
    const sub = 'd/TSub';
    defineBoth([], iface, [], undefined, { access: 0x0601 });
    defineBoth([], base);
    defineBoth([], sub, [], base, { interfaces: [iface] });
    const OBJECTS: Record<string, Code> = {
      null: [ACONST_NULL],
      object: [NEW, { c: ['class', 'java/lang/Object'] }],
      string: [LDC, { c1: ['string', 'a string'] }],
      ints: [ICONST_0 + 1, NEWARRAY, 10],
      intArrays: [ICONST_0 + 1, ANEWARRAY, { c: ['class', '[I'] }],
      strings: [ICONST_0 + 1, ANEWARRAY, { c: ['class', 'java/lang/String'] }],
      objects: [ICONST_0 + 1, ANEWARRAY, { c: ['class', 'java/lang/Object'] }],
      base: [NEW, { c: ['class', base] }],
      sub: [NEW, { c: ['class', sub] }],
      subs: [ICONST_0 + 1, ANEWARRAY, { c: ['class', sub] }],
    };
    const TARGETS = [
      'java/lang/Object', 'java/lang/String', 'java/lang/Comparable', iface, base, sub, '[I', '[J', '[Ljava/lang/Object;', '[Ljava/lang/String;',
      '[[I', 'java/lang/Cloneable', 'java/io/Serializable', `[L${iface};`, `[L${base};`,
    ];
    let yes = 0;
    let casts = 0;
    for (const [what, push] of Object.entries(OBJECTS)) {
      const methods: AsmMethod[] = [];
      TARGETS.forEach((target, i) => {
        methods.push({ name: `is${i}`, desc: '()I', maxLocals: 0, code: [...push, INSTANCEOF, { c: ['class', target] }, IRETURN] });
        methods.push({ name: `cast${i}`, desc: '()I', maxLocals: 0, code: [...push, CHECKCAST, { c: ['class', target] }, POP, ICONST_0 + 1, IRETURN] });
      });
      const pair = defineBoth(methods);
      TARGETS.forEach((target, i) => {
        const pcs = what === 'null' ? [] : [codeBytes(push)];
        const [is] = quickensInBothModes(pair, `is${i}`, '()I', [[], []], pcs);
        const [cast] = quickensInBothModes(pair, `cast${i}`, '()I', [[], []], pcs);
        if ((is as { value: number }).value === 1) yes++;
        if (cast!.kind === 'throw') {
          casts++;
          expect(cast!.cls, `${what} as ${target}`).toBe('java/lang/ClassCastException');
        } else expect((is as { value: number }).value === 1 || what === 'null', `${what} as ${target}`).toBe(true);
      });
    }
    // both answers happen, and null is an instance of nothing
    expect(yes).toBeGreaterThan(20);
    expect(casts).toBeGreaterThan(50);
  });

  it('the C answer of assignability equals recordIsAssignable over every pair of loaded classes', () => {
    const ids: number[] = [0];
    for (let id = 1, gap = 0; gap < 500; id++) {
      if (classForId(id) !== undefined) {
        ids.push(id);
        gap = 0;
      } else gap++;
    }
    // ids past the end, and one that never was
    ids.push(ids[ids.length - 1]! + 1, 0xfffff, 0xffffffff);
    // ids with no Java class: what statics objects and the tables are made of (both answers false, but each to itself
    // when it has a live record)
    const strange = new Set<number>([U32[HEAP_TABLE_CLASS >>> 2]!]);
    for (const c of [nJvm.loader.loadBoot('java/lang/String')!, nJvm.loader.loadBoot('java/lang/Object')!, tsJvm.loader.loadBoot('java/lang/String')!]) {
      if (c.statics !== 0) strange.add(U32[c.statics >>> 2]!);
    }
    for (const id of strange) expect(classForId(id), `id ${id}`).toBeUndefined();
    ids.push(...strange);
    let n = 0;
    const wrong: string[] = [];
    for (const a of ids) {
      for (const b of ids) {
        n++;
        if (native.assignable(a, b) !== recordIsAssignable(a, b)) wrong.push(`${a} -> ${b}`);
      }
    }
    expect(wrong.slice(0, 8), `${wrong.length} of ${n}`).toEqual([]);
    expect(ids.length).toBeGreaterThan(100);
    for (const a of strange) {
      for (const b of ids) {
        if (a === b) continue;
        expect(native.assignable(a, b), `${a} -> ${b}`).toBe(false);
        expect(native.assignable(b, a), `${b} -> ${a}`).toBe(false);
      }
    }
    console.log(`assignability: ${ids.length} ids, ${strange.size} with no Java class`);
  });
});

describe('constants by ldc', () => {
  it('int, float, long and double constants at their extremes, by ldc, ldc_w and ldc2_w, then quick', () => {
    const ints = INT_EXTREMES;
    const floats = FLOAT_EXTREMES;
    const methods: AsmMethod[] = [
      ...ints.map((v, i) => ({ name: `i${i}`, desc: '()I', maxLocals: 0, code: [LDC, { c1: ['int', v] as Const }, IRETURN] })),
      ...ints.map((v, i) => ({ name: `iw${i}`, desc: '()I', maxLocals: 0, code: [LDC_W, { c: ['int', v] as Const }, IRETURN] })),
      ...floats.map((v, i) => ({ name: `f${i}`, desc: '()F', maxLocals: 0, code: [LDC, { c1: ['float', v] as Const }, FRETURN] })),
    ];
    const wides: AsmMethod[] = [
      ...LONG_EXTREMES.map((v, i) => ({ name: `l${i}`, desc: '()J', maxLocals: 0, code: [LDC2_W, { c: ['long', v] as Const }, LRETURN] })),
      ...DOUBLE_EXTREMES.map((v, i) => ({ name: `d${i}`, desc: '()D', maxLocals: 0, code: [LDC2_W, { c: ['double', v] as Const }, DRETURN] })),
    ];
    const pair = defineBoth(methods);
    const wpair = defineBoth(wides);
    ints.forEach((v, i) => {
      expect(quickensInBothModes(pair, `i${i}`, '()I', [[], []], [0])).toEqual([{ kind: 'value', value: v }, { kind: 'value', value: v }]);
      quickensInBothModes(pair, `iw${i}`, '()I', [[], []], [0]);
    });
    floats.forEach((_, i) => quickensInBothModes(pair, `f${i}`, '()F', [[], []], [0]));
    LONG_EXTREMES.forEach((v, i) => expect(quickensInBothModes(wpair, `l${i}`, '()J', [[], []], [0])[1]).toEqual({ kind: 'value', value: v }));
    DOUBLE_EXTREMES.forEach((_, i) => quickensInBothModes(wpair, `d${i}`, '()D', [[], []], [0]));
  });

  it('a String constant is one object across methods and classes, and is what String.intern gives an equal string', () => {
    const text = 'shared by two classes';
    const a = defineBoth([{ name: 's', desc: '()Ljava/lang/String;', maxLocals: 0, code: [LDC, { c1: ['string', text] }, ARETURN] }]);
    const b = defineBoth([
      { name: 's', desc: '()Ljava/lang/String;', maxLocals: 0, code: [LDC_W, { c: ['string', text] }, ARETURN] },
      { name: 't', desc: '()Ljava/lang/String;', maxLocals: 0, code: [LDC, { c1: ['string', text] }, ARETURN] },
    ]);
    for (const [jvm, run, pa, pb] of [[nJvm, runNative, a.nat, b.nat], [tsJvm, runTs, a.ts, b.ts]] as const) {
      const got = [pa.methods.get('s()Ljava/lang/String;')!, pb.methods.get('s()Ljava/lang/String;')!, pb.methods.get('t()Ljava/lang/String;')!]
        .flatMap((m) => [run(m, []), run(m, [])])
        .map((o) => (o as { value: number }).value);
      expect(new Set(got).size).toBe(1);
      // String.intern of a string made at run time with the same text
      expect(jvm.heap.internObject(jvm.heap.newString(text))).toBe(got[0]);
    }
  });

  it('a String constant is the same object each time, by ldc and ldc_w, and stays so across collections; a Class constant is the mirror', () => {
    const pair = defineBoth([
      { name: 'same', desc: '()I', maxLocals: 0, code: [LDC, { c1: ['string', 'kept by ldc'] }, LDC_W, { c: ['string', 'kept by ldc'] }, IF_ACMPEQ, 0, 5, ICONST_0, IRETURN, ICONST_0 + 1, IRETURN] },
      { name: 'str', desc: '()Ljava/lang/String;', maxLocals: 0, code: [LDC, { c1: ['string', 'a constant for the collector'] }, ARETURN] },
      { name: 'cls', desc: '()Ljava/lang/Class;', maxLocals: 0, code: [LDC, { c1: ['class', 'java/lang/String'] }, ARETURN] },
    ]);
    expect(quickensInBothModes(pair, 'same', '()I', [[], []], [0, 2])).toEqual([{ kind: 'value', value: 1 }, { kind: 'value', value: 1 }]);
    const m = pair.nat.methods.get('str()Ljava/lang/String;')!;
    const first = runNative(m, []) as { value: number };
    expect(blockWord(m, 0).word).toBe(QUICK_LDC);
    expect(U32[(codeFor(m) >>> 2) + 1]).toBe(first.value);
    nJvm.collect();
    nJvm.collect();
    const again = runNative(m, []) as { value: number };
    expect(again.value).toBe(first.value);
    expect(nJvm.heap.jsString(again.value)).toBe('a constant for the collector');
    const c = pair.nat.methods.get('cls()Ljava/lang/Class;')!;
    expect(runNative(c, [])).toMatchObject({ value: nJvm.mirror(nJvm.loader.loadBoot('java/lang/String')!) });
    nJvm.collect();
    expect(runNative(c, [])).toMatchObject({ value: nJvm.mirror(nJvm.loader.loadBoot('java/lang/String')!) });
    expect(runTs(pair.ts.methods.get('cls()Ljava/lang/Class;')!, [])).toMatchObject({ value: tsJvm.mirror(tsJvm.loader.loadBoot('java/lang/String')!) });
  });
});

describe('quickening', () => {
  it('rewrites an instruction only to a quick form of it, of its length and stack effect, and again to the same form', () => {
    defineBoth([], 'd/QBox', [], undefined, { instanceFields: [['i', 'I'], ['j', 'J']] });
    const pair = defineBoth([{
      name: 'q', desc: '()I', maxLocals: 1, maxStack: 4,
      code: [NEW, { c: ['class', 'd/QBox'] }, DUP, GETFIELD, { c: ['field', 'd/QBox', 'j', 'J'] }, 0x88, POP, CHECKCAST, { c: ['class', 'java/lang/Object'] }, GETFIELD, { c: ['field', 'd/QBox', 'i', 'I'] }, IRETURN],
    }]);
    const m = pair.nat.methods.get('q()I')!;
    expect(codeFor(m)).not.toBe(0);
    const words = (): number[] => Array.from({ length: m.code!.code.length }, (_, pc) => U32[(codeFor(m) >>> 2) + pc]!);
    const before = words();
    // another instruction's form, a field form of the wrong width, operands past the instruction, a pc outside
    expect(() => quickenInBlock(m, 0, QUICK_CHECKCAST, [1])).toThrow(/not a quick form of opcode 0xbb/);
    expect(() => quickenInBlock(m, 4, 0x110 + QUICK_KIND_INT, [24])).toThrow(/does not take the slots of a field of type J/);
    expect(() => quickenInBlock(m, 12, 0x110 + QUICK_KIND_LONG, [16])).toThrow(/does not take the slots of a field of type I/);
    expect(() => quickenInBlock(m, 0, QUICK_NEW, [1, 2, 3])).toThrow(/do not fit/);
    expect(() => quickenInBlock(m, 0, QUICK_LDC2_W, [1, 2])).toThrow(/not a quick form/);
    expect(() => quickenInBlock(m, 99, QUICK_NEW, [1, 2])).toThrow(/outside/);
    expect(() => quickenInBlock(m, 9, QUICK_INSTANCEOF, [1])).toThrow(/not a quick form of opcode 0xc0/);
    expect(words()).toEqual(before);
    // the run rewrites each, once; a second rewrite to the same form is allowed and changes nothing more
    expect(runNative(m, [])).toEqual({ kind: 'value', value: 0, used: 8 });
    const after = words();
    expect(after.length).toBe(before.length);
    expect([0, 4, 9, 12].map((pc) => after[pc]! >= 0x100)).toEqual([true, true, true, true]);
    quickenInBlock(m, 12, after[12]!, [after[13]!]);
    expect(words()).toEqual(after);
    expect(runNative(m, [])).toEqual({ kind: 'value', value: 0, used: 8 });
  });
});

// --- calls the loop finishes itself --------------------------------------------------------------------------------

describe('calls the loop finishes itself (METHOD_C_CALL)', () => {
  const STRING = 'java/lang/String';
  const T_CHAR = 5, CALOAD_ = 0x34, CASTORE = 0x55, IALOAD = 0x2e, SWAP = 0x5f, IADD_ = 0x60;
  const NEWARRAY_ = 0xbc, ANEWARRAY_ = 0xbd, ICONST_0_ = 0x03, IF_ACMPNE = 0xa6, IAND_ = 0x7e, GOTO_ = 0xa7;
  /** The bytes `code` takes: a constant operand two. */
  const bytesOf = (code: Code): number => code.reduce<number>((n, x) => n + (typeof x === 'number' ? 1 : 2), 0);
  const m = (cls: string, name: string, desc: string): Const => ['method', cls, name, desc];
  const MIN = m('java/lang/Math', 'min', '(II)I');
  const MAX = m('java/lang/Math', 'max', '(II)I');
  const ARRAYCOPY = m('java/lang/System', 'arraycopy', '(Ljava/lang/Object;ILjava/lang/Object;II)V');
  const CHAR_AT = m(STRING, 'charAt', '(I)C');
  const GET_CHARS = m(STRING, 'getChars', '(II[CI)V');
  const INDEX_OF = m(STRING, 'indexOf', '(II)I');
  const HASH = m(STRING, 'hashCode', '()I');
  const EQUALS = m(STRING, 'equals', '(Ljava/lang/Object;)Z');
  const STARTS_WITH = m(STRING, 'startsWith', '(Ljava/lang/String;I)Z');
  const STRING_INIT = m(STRING, '<init>', '([C)V');
  const SB = 'java/lang/StringBuilder';
  const SBUF = 'java/lang/StringBuffer';
  const GET_CLASS = m('java/lang/Object', 'getClass', '()Ljava/lang/Class;');
  const EDGES = [0, 1, 2, 3, 5, 7, 8, -1, -2, INT_MIN, INT_MAX, INT_MIN + 1, INT_MAX - 1];
  /** Strings as char codes: empty, plain, repeated, with a surrogate pair and lone surrogates, NUL and U+FFFF, long. */
  const STRINGS: readonly (readonly number[])[] = [
    [],
    [0x61],
    [0x61, 0x62, 0x63],
    [0x61, 0x62, 0x63, 0x61, 0x62, 0x63],
    [0xd83d, 0xde00, 0x78, 0xd800, 0xdc00, 0xdfff],
    [0x00, 0xffff, 0xe9, 0x7f, 0x80],
    [...Array.from({ length: 40 }, (_, i) => 0x41 + (i % 26)), 0x79],
  ];

  /** Code that leaves a new String of `codes` on the stack (its hash not yet cached). */
  const str = (codes: readonly number[]): Code => {
    const out: Code = [NEW, { c: ['class', STRING] }, DUP, SIPUSH, ...be2(codes.length), NEWARRAY_, T_CHAR];
    codes.forEach((c, i) => out.push(DUP, SIPUSH, ...be2(i), SIPUSH, ...be2(c), CASTORE));
    out.push(INVOKESPECIAL, { c: STRING_INIT });
    return out;
  };
  /** Code that leaves Arrays.hashCode of the char[] in local `slot`. */
  const hashChars = (slot: number): Code => [ALOAD, slot, INVOKESTATIC, { c: m('java/util/Arrays', 'hashCode', '([C)I') }];

  /** Runs each tuple twice in both modes, and natively once more with the exits observed: whether any was EXIT_CALL. */
  function callsIn(pair: Pair, name: string, desc: string, args: readonly JValue[]): boolean {
    twice(pair, name, desc, [args]);
    // the run's last exit is its return or throw, never a call: every exit counts
    return exitsOf(pair.nat.methods.get(name + desc)!, args).includes(EXIT_CALL);
  }

  it('Math.min and Math.max on ints: every pair of edges, and no exit', () => {
    const pair = defineBoth([
      { name: 'min', desc: '(II)I', maxLocals: 2, maxStack: 2, code: [ILOAD, 0, ILOAD, 1, INVOKESTATIC, { c: MIN }, IRETURN] },
      { name: 'max', desc: '(II)I', maxLocals: 2, maxStack: 2, code: [ILOAD, 0, ILOAD, 1, INVOKESTATIC, { c: MAX }, IRETURN] },
    ], callName('CMath'));
    const pairs = EDGES.flatMap((a) => EDGES.map((b) => [a, b]));
    const mins = sameInBothModes(pair, 'min', '(II)I', pairs);
    expect(mins.map((o) => (o as { value: number }).value)).toEqual(pairs.map(([a, b]) => Math.min(a!, b!)));
    sameInBothModes(pair, 'max', '(II)I', pairs);
    expect(callsIn(pair, 'min', '(II)I', [INT_MIN, 3])).toBe(false);
    expect(callsIn(pair, 'max', '(II)I', [INT_MAX, -3])).toBe(false);
  });

  it('counts the calls it finishes and the calls it leaves', () => {
    const pair = defineBoth([
      { name: 'at2', desc: '(I)I', maxLocals: 1, maxStack: 8, code: [...str([0x61, 0x62, 0x63]), ILOAD, 0, INVOKEVIRTUAL, { c: CHAR_AT }, IRETURN] },
    ], callName('CCount'));
    // resolved and quickened first, so that each run below makes exactly one call of charAt
    twice(pair, 'at2', '(I)I', [[1], [3]]);
    const m = pair.nat.methods.get('at2(I)I')!;
    const charAt = (): { done: number; left: number; bytecode: number } => cCallCounts().get('string_char_at')!;
    const before = charAt();
    expect(runNative(m, [1])).toEqual({ kind: 'value', value: 0x62, used: expect.any(Number) });
    const easy = charAt();
    expect([easy.done - before.done, easy.left - before.left, easy.bytecode - before.bytecode]).toEqual([1, 0, 0]);
    expect(runNative(m, [3])).toMatchObject({ kind: 'throw', cls: 'java/lang/StringIndexOutOfBoundsException' });
    const left = charAt();
    expect([left.done - easy.done, left.left - easy.left, left.bytecode - easy.bytecode]).toEqual([0, 1, 0]);
    // every call number has its row, named without the prefix
    expect([...cCallCounts().keys()]).toEqual(expect.arrayContaining(['math_min_int', 'arraycopy', 'string_char_at', 'float_to_raw_int_bits']));
  });

  it('a call finished in place under other values of the caller: its arguments read from its own base', () => {
    // a + max(g, h) of eight arguments, with a below the call's two on the stack
    const pair = defineBoth([
      { name: 'max8', desc: '(IIIIIIII)I', maxLocals: 8, maxStack: 3, code: [ILOAD, 0, ILOAD, 6, ILOAD, 7, INVOKESTATIC, { c: MAX }, IADD_, IRETURN] },
    ], callName('CMax8'));
    const r = rng(0x8a8a);
    const tuples = [
      [1, 2, 3, 4, 5, 6, 7, 8],
      [INT_MIN, 0, 0, 0, 0, 0, INT_MAX, -1],
      ...Array.from({ length: 24 }, () => Array.from({ length: 8 }, () => r() | 0)),
    ];
    const out = sameInBothModes(pair, 'max8', '(IIIIIIII)I', tuples);
    expect(out.map((o) => (o as { value: number }).value)).toEqual(tuples.map((t) => (t[0]! + Math.max(t[6]!, t[7]!)) | 0));
    expect(callsIn(pair, 'max8', '(IIIIIIII)I', tuples[0]!)).toBe(false);
  });

  it('String.charAt, indexOf, hashCode, equals and startsWith over edge strings and indexes', () => {
    const methods: AsmMethod[] = [];
    STRINGS.forEach((s, k) => {
      methods.push({ name: `at${k}`, desc: '(I)I', maxLocals: 1, maxStack: 8, code: [...str(s), ILOAD, 0, INVOKEVIRTUAL, { c: CHAR_AT }, IRETURN] });
      methods.push({ name: `idx${k}`, desc: '(II)I', maxLocals: 2, maxStack: 8, code: [...str(s), ILOAD, 0, ILOAD, 1, INVOKEVIRTUAL, { c: INDEX_OF }, IRETURN] });
      // twice: the second answers from the cached hash
      methods.push({ name: `hash${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(s), DUP, INVOKEVIRTUAL, { c: HASH }, SWAP, INVOKEVIRTUAL, { c: HASH }, IADD_, IRETURN] });
      methods.push({ name: `eqNull${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(s), ACONST_NULL, INVOKEVIRTUAL, { c: EQUALS }, IRETURN] });
      methods.push({ name: `eqSelf${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(s), DUP, INVOKEVIRTUAL, { c: EQUALS }, IRETURN] });
      methods.push({ name: `eqObject${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(s), ...make('java/lang/Object'), INVOKEVIRTUAL, { c: EQUALS }, IRETURN] });
      methods.push({ name: `eqChars${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(s), ICONST_0_ + 2, NEWARRAY_, T_CHAR, INVOKEVIRTUAL, { c: EQUALS }, IRETURN] });
      methods.push({ name: `swNull${k}`, desc: '(I)I', maxLocals: 1, maxStack: 8, code: [...str(s), ACONST_NULL, ILOAD, 0, INVOKEVIRTUAL, { c: STARTS_WITH }, IRETURN] });
      STRINGS.forEach((t, j) => {
        methods.push({ name: `eq${k}_${j}`, desc: '()I', maxLocals: 0, maxStack: 12, code: [...str(s), ...str(t), INVOKEVIRTUAL, { c: EQUALS }, IRETURN] });
        methods.push({ name: `sw${k}_${j}`, desc: '(I)I', maxLocals: 1, maxStack: 12, code: [...str(s), ...str(t), ILOAD, 0, INVOKEVIRTUAL, { c: STARTS_WITH }, IRETURN] });
      });
    });
    const pair = defineBoth(methods, callName('CStr'));
    STRINGS.forEach((s, k) => {
      const at = sameInBothModes(pair, `at${k}`, '(I)I', [...EDGES, s.length - 1, s.length, s.length + 1].map((i) => [i]));
      at.forEach((o, i) => {
        const idx = [...EDGES, s.length - 1, s.length, s.length + 1][i]!;
        if (idx >= 0 && idx < s.length) expect(o).toEqual({ kind: 'value', value: s[idx] });
        else expect(o).toMatchObject({ kind: 'throw', cls: 'java/lang/StringIndexOutOfBoundsException' });
      });
      const chs = [0x61, 0x62, 0x79, 0xd83d, 0xde00, 0xd800, 0xdfff, 0, 0xffff, 0x10000, 0x1f600, -1, INT_MIN];
      const froms = [INT_MIN, -1, 0, 1, 3, s.length - 1, s.length, s.length + 1, INT_MAX];
      sameInBothModes(pair, `idx${k}`, '(II)I', chs.flatMap((c) => froms.map((f) => [c, f])), [1, 3]);
      const [h] = sameInBothModes(pair, `hash${k}`, '()I', [[]]);
      let want = 0;
      for (const c of s) want = (Math.imul(31, want) + c) | 0;
      expect(h).toEqual({ kind: 'value', value: (2 * want) | 0 });
      for (const name of ['eqNull', 'eqSelf', 'eqObject', 'eqChars']) {
        expect(sameInBothModes(pair, `${name}${k}`, '()I', [[]])[0]).toEqual({ kind: 'value', value: name === 'eqSelf' ? 1 : 0 });
      }
      sameInBothModes(pair, `swNull${k}`, '(I)I', [[0], [-1]]);
      STRINGS.forEach((t, j) => {
        expect(sameInBothModes(pair, `eq${k}_${j}`, '()I', [[]])[0]).toEqual({ kind: 'value', value: k === j ? 1 : 0 });
        sameInBothModes(pair, `sw${k}_${j}`, '(I)I', [...EDGES, s.length - t.length, s.length - t.length + 1].map((i) => [i]), j === k ? SLICES : []);
      });
    });
    // the easy cases take no exit; an index outside the string is TypeScript's
    expect(callsIn(pair, 'at2', '(I)I', [1])).toBe(false);
    expect(callsIn(pair, 'at2', '(I)I', [3])).toBe(true);
    expect(callsIn(pair, 'idx3', '(II)I', [0x63, 1])).toBe(false);
    expect(callsIn(pair, 'idx4', '(II)I', [0x1f600, 0])).toBe(true);
    expect(callsIn(pair, 'hash6', '()I', [])).toBe(false);
    expect(callsIn(pair, 'eq3_3', '()I', [])).toBe(false);
    expect(callsIn(pair, 'eqObject3', '()I', [])).toBe(false);
    expect(callsIn(pair, 'sw3_2', '(I)I', [3])).toBe(false);
    expect(callsIn(pair, 'swNull3', '(I)I', [0])).toBe(true);
  });

  it('String.getChars: bounds one past, overlapping no, null and short destinations', () => {
    const methods: AsmMethod[] = [];
    STRINGS.forEach((s, k) => {
      // getChars(begin, end, new char[size], at), then the destination's hash
      methods.push({
        name: `gc${k}`, desc: '(IIII)I', maxLocals: 5, maxStack: 12,
        code: [...str(s), ILOAD, 0, ILOAD, 1, ILOAD, 2, NEWARRAY_, T_CHAR, DUP, ASTORE, 4, ILOAD, 3, INVOKEVIRTUAL, { c: GET_CHARS }, ...hashChars(4), IRETURN],
      });
      methods.push({ name: `gcNull${k}`, desc: '()I', maxLocals: 0, maxStack: 12, code: [...str(s), ICONST_0_, ICONST_0_, ACONST_NULL, ICONST_0_, INVOKEVIRTUAL, { c: GET_CHARS }, ICONST_0_ + 1, IRETURN] });
    });
    const pair = defineBoth(methods, callName('CChars'));
    STRINGS.forEach((s, k) => {
      const n = s.length;
      const tuples4: number[][] = [];
      for (const begin of [0, 1, -1, n, n + 1]) {
        for (const end of [0, n, n - 1, n + 1, 1]) for (const [size, at] of [[n, 0], [n + 3, 3], [n + 3, 4], [n, 1], [n + 1, -1], [0, 0], [n + 3, INT_MAX]]) tuples4.push([begin, end, size!, at!]);
      }
      sameInBothModes(pair, `gc${k}`, '(IIII)I', tuples4, k === 6 ? SLICES : [1]);
      expect(sameInBothModes(pair, `gcNull${k}`, '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
    });
    expect(callsIn(pair, 'gc6', '(IIII)I', [0, 41, 45, 4])).toBe(false);
    expect(callsIn(pair, 'gc6', '(IIII)I', [0, 41, 44, 4])).toBe(true);
  });

  it('StringBuilder and StringBuffer append(String): below, exactly at and past capacity, null', () => {
    const methods: AsmMethod[] = [];
    for (const [tag, cls] of [['b', SB], ['f', SBUF]] as const) {
      const APPEND = m(cls, 'append', `(Ljava/lang/String;)L${cls};`);
      STRINGS.forEach((s, k) => {
        STRINGS.forEach((t, j) => {
          // new <cls>(capacity).append(s).append(t).toString().hashCode()
          methods.push({
            name: `${tag}${k}_${j}`, desc: '(I)I', maxLocals: 1, maxStack: 14,
            code: [NEW, { c: ['class', cls] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(cls, '<init>', '(I)V') }, ...str(s), INVOKEVIRTUAL, { c: APPEND }, ...str(t), INVOKEVIRTUAL, { c: APPEND },
              INVOKEVIRTUAL, { c: m(cls, 'toString', '()Ljava/lang/String;') }, INVOKEVIRTUAL, { c: HASH }, IRETURN],
          });
        });
      });
      methods.push({
        name: `${tag}Null`, desc: '(I)I', maxLocals: 1, maxStack: 6,
        code: [NEW, { c: ['class', cls] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(cls, '<init>', '(I)V') }, ACONST_NULL, INVOKEVIRTUAL, { c: APPEND },
          INVOKEVIRTUAL, { c: m(cls, 'toString', '()Ljava/lang/String;') }, INVOKEVIRTUAL, { c: HASH }, IRETURN],
      });
    }
    // the count after one append of `s` into a builder of capacity 1 + s's length: no other call
    methods.push({
      name: 'count', desc: '(I)I', maxLocals: 1, maxStack: 14,
      code: [NEW, { c: ['class', SB] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(SB, '<init>', '(I)V') }, ...str(STRINGS[3]!), INVOKEVIRTUAL, { c: m(SB, 'append', `(Ljava/lang/String;)L${SB};`) },
        INVOKEVIRTUAL, { c: m(SB, 'length', '()I') }, IRETURN],
    });
    const pair = defineBoth(methods, callName('CAppend'));
    for (const tag of ['b', 'f']) {
      STRINGS.forEach((s, k) => {
        STRINGS.forEach((t, j) => {
          const caps = [0, 1, s.length, s.length + t.length - 1, s.length + t.length, s.length + t.length + 1, -1];
          const outs = sameInBothModes(pair, `${tag}${k}_${j}`, '(I)I', caps.map((c) => [c]), (k + j) % 3 === 0 ? SLICES : []);
          outs.forEach((o, i) => expect(o, `${tag}${k}_${j}(${caps[i]})`).toMatchObject({ kind: caps[i]! >= 0 ? 'value' : 'throw' }));
        });
      });
      sameInBothModes(pair, `${tag}Null`, '(I)I', [[0], [4], [5], [16]]);
    }
    // exactly at capacity: no exit; one short: the builder grows in the method's own bytecode, which the loop enters
    expect(callsIn(pair, 'count', '(I)I', [6])).toBe(false);
    expect(callsIn(pair, 'count', '(I)I', [5])).toBe(false);
  });

  /** Each array kind: newarray's code, or 0 for anewarray of `cls`, or -1 for a plain object. */
  const KINDS = [
    { t: 'I', code: 10 }, { t: 'C', code: 5 }, { t: 'S', code: 9 }, { t: 'B', code: 8 }, { t: 'Z', code: 4 },
    { t: 'J', code: 11 }, { t: 'D', code: 7 }, { t: 'F', code: 6 },
    { t: 'String', code: 0, cls: STRING }, { t: 'Object', code: 0, cls: 'java/lang/Object' }, { t: 'Comparable', code: 0, cls: 'java/lang/Comparable' },
    { t: 'plain', code: -1 },
  ] as const;
  type ArrayKind = (typeof KINDS)[number];
  const STORE_OF: Record<string, number> = { I: 0x4f, C: 0x55, S: 0x56, B: 0x54, Z: 0x54, J: 0x50, D: 0x52, F: 0x51 };
  const descOfKind = (k: ArrayKind): string => (k.code > 0 ? `[${k.t}` : k.code === 0 ? '[Ljava/lang/Object;' : '');
  /** Code that leaves an array of kind `k` with `n` elements on the stack, element i holding i * 7 + 1 (a String for references). */
  const filled = (k: ArrayKind, n: number): Code => {
    if (k.code < 0) return make('java/lang/Object');
    const out: Code = [BIPUSH, n, ...(k.code > 0 ? [NEWARRAY_, k.code] : [ANEWARRAY_, { c: ['class', k.cls] } as const])];
    for (let i = 0; i < n; i++) {
      out.push(DUP, BIPUSH, i);
      if (k.code === 0) out.push(...str([0x30 + ((i * 7 + 1) % 40)]), AASTORE);
      else {
        out.push(BIPUSH, (i * 7 + 1) & 0x7f);
        if (k.t === 'J') out.push(I2L);
        else if (k.t === 'D') out.push(0x87);
        else if (k.t === 'F') out.push(0x86);
        out.push(STORE_OF[k.t]!);
      }
    }
    return out;
  };
  /** Code that leaves Arrays.hashCode of the array of kind `k` in local `slot` (1 for a plain object). */
  const hashOf = (k: ArrayKind, slot: number): Code => (k.code < 0 ? [ICONST_0_ + 1] : [ALOAD, slot, INVOKESTATIC, { c: m('java/util/Arrays', 'hashCode', `(${descOfKind(k)})I`) }]);
  /** arraycopy(src of kind s, sp, dst of kind d (or src itself), dp, len); then the destination's hash. */
  const copyMethod = (name: string, s: ArrayKind, d: ArrayKind | 'same' | 'nullSrc' | 'nullDst'): AsmMethod => {
    const src: Code = d === 'nullSrc' ? [ACONST_NULL] : filled(s, 10);
    const dst: Code = d === 'same' ? [ALOAD, 3] : d === 'nullDst' ? [ACONST_NULL] : filled(d === 'nullSrc' ? s : d, 8);
    const dk = d === 'same' || typeof d === 'string' ? s : d;
    return {
      name, desc: '(III)I', maxLocals: 5, maxStack: 14,
      code: [...src, ASTORE, 3, ...dst, ASTORE, 4, ALOAD, 3, ILOAD, 0, ALOAD, 4, ILOAD, 1, ILOAD, 2, INVOKESTATIC, { c: ARRAYCOPY }, ...hashOf(dk, 4), IRETURN],
    };
  };
  const BOUNDS: readonly (readonly number[])[] = [
    [0, 0, 0], [0, 0, 8], [2, 0, 8], [3, 0, 8], [0, 1, 7], [0, 1, 8], [9, 7, 1], [10, 8, 0], [10, 8, 1], [11, 0, 0],
    [-1, 0, 1], [0, -1, 1], [0, 0, -1], [INT_MAX, 0, 1], [1, 0, INT_MAX], [0, 1, INT_MAX], [INT_MIN, 0, 0], [5, 5, 0], [9, 0, 2],
  ];
  const SAME_BOUNDS: readonly (readonly number[])[] = [...BOUNDS, [0, 1, 9], [1, 0, 9], [0, 2, 8], [2, 0, 8], [3, 3, 7], [0, 0, 10], [1, 0, 10]];

  it('System.arraycopy: every pair of kinds, the same array overlapping, nulls, bounds one past and wrapping', () => {
    const methods: AsmMethod[] = [];
    KINDS.forEach((s, a) => {
      KINDS.forEach((d, b) => methods.push(copyMethod(`c${a}_${b}`, s, d)));
      methods.push(copyMethod(`same${a}`, s, 'same'));
      methods.push(copyMethod(`nullSrc${a}`, s, 'nullSrc'));
      methods.push(copyMethod(`nullDst${a}`, s, 'nullDst'));
    });
    methods.push({
      name: 'ints', desc: '(III)I', maxLocals: 5, maxStack: 8,
      code: [BIPUSH, 10, NEWARRAY_, 10, ASTORE, 3, BIPUSH, 8, NEWARRAY_, 10, ASTORE, 4, ALOAD, 3, ILOAD, 0, ALOAD, 4, ILOAD, 1, ILOAD, 2, INVOKESTATIC, { c: ARRAYCOPY }, ALOAD, 4, ICONST_0_, IALOAD, IRETURN],
    });
    const pair = defineBoth(methods, callName('CCopy'));
    const kinds: Record<string, number> = {};
    KINDS.forEach((s, a) => {
      KINDS.forEach((d, b) => {
        const outs = sameInBothModes(pair, `c${a}_${b}`, '(III)I', a === b ? BOUNDS : BOUNDS.slice(0, 4), a === b ? SLICES : []);
        for (const o of outs) kinds[o.kind === 'throw' ? o.cls : o.kind] = (kinds[o.kind === 'throw' ? o.cls : o.kind] ?? 0) + 1;
      });
      sameInBothModes(pair, `same${a}`, '(III)I', SAME_BOUNDS, s.code === -1 ? [] : SLICES);
      sameInBothModes(pair, `nullSrc${a}`, '(III)I', [[0, 0, 0], [0, 0, 1]], []);
      sameInBothModes(pair, `nullDst${a}`, '(III)I', [[0, 0, 0], [0, 0, 1]], []);
    });
    for (const k of ['value', 'java/lang/ArrayStoreException', 'java/lang/ArrayIndexOutOfBoundsException']) expect(kinds[k] ?? 0, k).toBeGreaterThan(0);
    // the same kinds, and references needing no store check, take no exit; the rest are TypeScript's
    expect(callsIn(pair, 'ints', '(III)I', [2, 0, 8])).toBe(false);
    expect(callsIn(pair, 'ints', '(III)I', [3, 0, 8])).toBe(true);
    const index = (t: string): number => KINDS.findIndex((k) => k.t === t);
    expect(callsIn(pair, `c${index('C')}_${index('C')}`, '(III)I', [2, 0, 8])).toBe(false);
    expect(callsIn(pair, `same${index('J')}`, '(III)I', [0, 1, 9])).toBe(false);
    expect(callsIn(pair, `c${index('String')}_${index('Object')}`, '(III)I', [2, 0, 8])).toBe(false);
    expect(callsIn(pair, `c${index('String')}_${index('String')}`, '(III)I', [2, 0, 8])).toBe(false);
    expect(callsIn(pair, `c${index('Object')}_${index('String')}`, '(III)I', [2, 0, 8])).toBe(true);
    expect(callsIn(pair, `c${index('String')}_${index('Comparable')}`, '(III)I', [2, 0, 8])).toBe(true);
    expect(callsIn(pair, `c${index('C')}_${index('S')}`, '(III)I', [0, 0, 1])).toBe(true);
  });

  it('HashMap.hash and Object.getClass', () => {
    const HASHMAP_HASH = m('java/util/HashMap', 'hash', '(Ljava/lang/Object;)I');
    const methods: AsmMethod[] = [];
    STRINGS.forEach((s, k) => {
      methods.push({ name: `hm${k}`, desc: '()I', maxLocals: 0, maxStack: 10, code: [...str(s), DUP, INVOKESTATIC, { c: HASHMAP_HASH }, SWAP, INVOKESTATIC, { c: HASHMAP_HASH }, IADD_, IRETURN] });
    });
    methods.push({ name: 'hmNull', desc: '()I', maxLocals: 0, maxStack: 2, code: [ACONST_NULL, INVOKESTATIC, { c: HASHMAP_HASH }, IRETURN] });
    methods.push({ name: 'hmObject', desc: '()I', maxLocals: 0, maxStack: 4, code: [...make('java/lang/Object'), INVOKESTATIC, { c: HASHMAP_HASH }, POP, ICONST_0_ + 1, IRETURN] });
    methods.push({ name: 'hmLiteral', desc: '()I', maxLocals: 0, maxStack: 2, code: [LDC_W, { c: ['string', 'a literal'] }, INVOKESTATIC, { c: HASHMAP_HASH }, IRETURN] });
    /** 1 when getClass of what `code` pushes is the class `cls` names. */
    const isClass = (name: string, code: Code, cls: string): AsmMethod => ({
      name, desc: '()I', maxLocals: 0, maxStack: 14,
      code: [...code, INVOKEVIRTUAL, { c: GET_CLASS }, LDC_W, { c: ['class', cls] }, IF_ACMPNE, 0, 5, ICONST_0_ + 1, IRETURN, ICONST_0_, IRETURN],
    });
    methods.push(isClass('gcString', str(STRINGS[2]!), STRING));
    methods.push(isClass('gcObject', make('java/lang/Object'), 'java/lang/Object'));
    methods.push(isClass('gcInts', [ICONST_0_ + 2, NEWARRAY_, 10], '[I'));
    // a class whose java.lang.Class object nothing has asked for yet
    const fresh = callName('CFresh');
    defineBoth([initMethod], fresh);
    methods.push(isClass('gcFresh', make(fresh), fresh));
    // HashMap.hash is package-private: the caller is in java/util
    const pair = defineBoth(methods, `java/util/CHash${callClasses++}`);
    STRINGS.forEach((s, k) => {
      let h = 0;
      for (const c of s) h = (Math.imul(31, h) + c) | 0;
      expect(sameInBothModes(pair, `hm${k}`, '()I', [[]])[0]).toEqual({ kind: 'value', value: (2 * (h ^ (h >>> 16))) | 0 });
    });
    expect(sameInBothModes(pair, 'hmNull', '()I', [[]])[0]).toEqual({ kind: 'value', value: 0 });
    sameInBothModes(pair, 'hmObject', '()I', [[]]);
    sameInBothModes(pair, 'hmLiteral', '()I', [[]]);
    for (const name of ['gcString', 'gcObject', 'gcInts', 'gcFresh']) expect(sameInBothModes(pair, name, '()I', [[]])[0], name).toEqual({ kind: 'value', value: 1 });
    expect(callsIn(pair, 'hmNull', '()I', [])).toBe(false);
    expect(callsIn(pair, 'hmLiteral', '()I', [])).toBe(false);
    expect(callsIn(pair, 'hmObject', '()I', [])).toBe(true);
    expect(callsIn(pair, 'gcObject', '()I', [])).toBe(false);
  });

  it('String(char[], int, int) and lastIndexOf: edge strings, offsets and counts, nulls; a copy of its own', () => {
    const FROM_CHARS = m(STRING, '<init>', '([CII)V');
    const LAST_INDEX_OF = m(STRING, 'lastIndexOf', '(II)I');
    /** Code that leaves a char[] of `codes` on the stack. */
    const charsOf = (codes: readonly number[]): Code => {
      const out: Code = [SIPUSH, ...be2(codes.length), NEWARRAY_, T_CHAR];
      codes.forEach((c, i) => out.push(DUP, SIPUSH, ...be2(i), SIPUSH, ...be2(c), CASTORE));
      return out;
    };
    const methods: AsmMethod[] = [];
    STRINGS.forEach((s, k) => {
      // new String(chars, offset, count): its hash, and after a change to the chars the string's hash again (a copy)
      methods.push({
        name: `fc${k}`, desc: '(II)I', maxLocals: 3, maxStack: 12,
        code: [...charsOf(s), ASTORE, 2, NEW, { c: ['class', STRING] }, DUP, ALOAD, 2, ILOAD, 0, ILOAD, 1, INVOKESPECIAL, { c: FROM_CHARS },
          DUP, INVOKEVIRTUAL, { c: m(STRING, 'length', '()I') }, SWAP, ALOAD, 2, ARRAYLENGTH, IFEQ, ...be2(10),
          ALOAD, 2, ICONST_0_, SIPUSH, ...be2(0x7a), CASTORE, INVOKEVIRTUAL, { c: HASH }, IADD_, IRETURN],
      });
      methods.push({ name: `li${k}`, desc: '(II)I', maxLocals: 2, maxStack: 8, code: [...str(s), ILOAD, 0, ILOAD, 1, INVOKEVIRTUAL, { c: LAST_INDEX_OF }, IRETURN] });
    });
    methods.push({ name: 'fcNull', desc: '(II)I', maxLocals: 2, maxStack: 8, code: [NEW, { c: ['class', STRING] }, DUP, ACONST_NULL, ILOAD, 0, ILOAD, 1, INVOKESPECIAL, { c: FROM_CHARS }, POP, ICONST_0_ + 1, IRETURN] });
    const pair = defineBoth(methods, callName('CFromChars'));
    STRINGS.forEach((s, k) => {
      const n = s.length;
      const tuples: number[][] = [];
      for (const offset of [0, 1, n - 1, n, n + 1, -1, INT_MIN, INT_MAX]) for (const count of [0, 1, n, n - 1, n + 1, -1, INT_MAX, INT_MIN]) tuples.push([offset, count]);
      const outs = sameInBothModes(pair, `fc${k}`, '(II)I', tuples, k === 6 ? SLICES : [1, 7]);
      outs.forEach((o, i) => expect(o.kind, `fc${k}(${tuples[i]})`).toMatch(/value|throw/));
      const chs = [0x61, 0x62, 0x79, 0xd83d, 0xde00, 0xd800, 0xdfff, 0, 0xffff, 0x10000, 0x1f600, -1, INT_MIN];
      const froms = [INT_MIN, -1, 0, 1, 3, n - 1, n, n + 1, INT_MAX];
      sameInBothModes(pair, `li${k}`, '(II)I', chs.flatMap((c) => froms.map((f) => [c, f])), k === 3 ? [1, 3] : []);
    });
    expect(sameInBothModes(pair, 'fcNull', '(II)I', [[0, 1], [0, 0], [-1, 1]]).map((o) => o.kind)).toEqual(['throw', 'throw', 'throw']);
    // the easy cases take no exit once Math and Arrays are initialised; an empty or out-of-range count runs the
    // method's own bytecode, the empty one with no exit (an out-of-range one's exception still has a native to call)
    expect(callsIn(pair, 'fc6', '(II)I', [2, 30])).toBe(false);
    expect(callsIn(pair, 'fc6', '(II)I', [2, 0])).toBe(false);
    expect(callsIn(pair, 'fc2', '(II)I', [2, 2])).toBe(true);
    expect(callsIn(pair, 'li3', '(II)I', [0x61, 5])).toBe(false);
    expect(callsIn(pair, 'li4', '(II)I', [0x1f600, 5])).toBe(true);
  });

  describe('a call C hands to the method\'s own bytecode', () => {
    beforeAll(bootLibraryPair, 120_000);

    const FROM_CHARS = m(STRING, '<init>', '([CII)V');
    const LENGTH = m(STRING, 'length', '()I');
    const bytecodeOf = (call: string): number => cCallCounts().get(call)!.bytecode;
    /** new String(new char[n], offset, count).length(), n the first argument. */
    const fromChars: AsmMethod = {
      name: 'fc', desc: '(III)I', maxLocals: 4, maxStack: 6,
      code: [ILOAD, 0, NEWARRAY_, T_CHAR, ASTORE, 3, NEW, { c: ['class', STRING] }, DUP, ALOAD, 3, ILOAD, 1, ILOAD, 2, INVOKESPECIAL, { c: FROM_CHARS },
        INVOKEVIRTUAL, { c: LENGTH }, IRETURN],
    };

    it('append(String) that must grow, and of null: the same in both modes, and once the code is written, no exit', () => {
      const methods: AsmMethod[] = [];
      for (const [tag, cls] of [['b', SB], ['f', SBUF]] as const) {
        const APPEND = m(cls, 'append', `(Ljava/lang/String;)L${cls};`);
        // new <cls>(capacity).append(s).append(t).toString().hashCode(): below s's length, both appends grow
        methods.push({
          name: `${tag}Grow`, desc: '(I)I', maxLocals: 1, maxStack: 14,
          code: [NEW, { c: ['class', cls] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(cls, '<init>', '(I)V') }, ...str(STRINGS[6]!), INVOKEVIRTUAL, { c: APPEND }, ...str(STRINGS[3]!), INVOKEVIRTUAL, { c: APPEND },
            INVOKEVIRTUAL, { c: m(cls, 'toString', '()Ljava/lang/String;') }, INVOKEVIRTUAL, { c: HASH }, IRETURN],
        });
        methods.push({
          name: `${tag}Null`, desc: '(I)I', maxLocals: 1, maxStack: 6,
          code: [NEW, { c: ['class', cls] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(cls, '<init>', '(I)V') }, ACONST_NULL, INVOKEVIRTUAL, { c: APPEND }, ACONST_NULL, INVOKEVIRTUAL, { c: APPEND },
            INVOKEVIRTUAL, { c: m(cls, 'toString', '()Ljava/lang/String;') }, INVOKEVIRTUAL, { c: HASH }, IRETURN],
        });
      }
      const pair = defineBoth(methods, callName('CGrow'));
      for (const tag of ['b', 'f']) {
        sameInBothModes(pair, `${tag}Grow`, '(I)I', [[0], [1], [6], [40], [41], [46], [47], [48], [100]], tag === 'b' ? SLICES : []);
        sameInBothModes(pair, `${tag}Null`, '(I)I', [[0], [3], [4], [8], [16]], tag === 'b' ? SLICES : []);
      }
      // StringBuilder's append is a C call; StringBuffer's is synchronized and never one
      const before = bytecodeOf('append_string');
      expect(callsIn(pair, 'bGrow', '(I)I', [1])).toBe(false);
      expect(callsIn(pair, 'bGrow', '(I)I', [41])).toBe(false);
      expect(callsIn(pair, 'bNull', '(I)I', [0])).toBe(false);
      expect(bytecodeOf('append_string') - before).toBeGreaterThan(0);
    });

    it('new String(chars, offset, 0), and its other declined cases: the same in both modes, and the empty one with no exit', () => {
      const pair = defineBoth([fromChars], callName('CEmpty'));
      const tuples: number[][] = [];
      for (const n of [0, 1, 3]) for (const offset of [0, 1, n, n + 1, -1, INT_MIN, INT_MAX]) for (const count of [0, -1, INT_MIN, n + 1, INT_MAX]) tuples.push([n, offset, count]);
      const outs = sameInBothModes(pair, 'fc', '(III)I', tuples, [1, 3]);
      expect(outs.filter((o) => o.kind === 'value').length).toBeGreaterThan(0);
      expect(outs.filter((o) => o.kind === 'throw').length).toBeGreaterThan(0);
      const before = bytecodeOf('string_from_chars');
      expect(callsIn(pair, 'fc', '(III)I', [3, 0, 0])).toBe(false);
      expect(callsIn(pair, 'fc', '(III)I', [3, 3, 0])).toBe(false);
      expect(bytecodeOf('string_from_chars') - before).toBeGreaterThan(0);
    });

    it('HashMap.hash of an Integer and of a key whose hashCode throws: the same in both modes, the Integer with no exit', () => withVerify('library', () => {
      const HASHMAP_HASH = m('java/util/HashMap', 'hash', '(Ljava/lang/Object;)I');
      const INTEGER_OF = m('java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;');
      // a key whose hashCode throws NullPointerException
      const thrower = `java/util/CThrowingKey${callClasses++}`;
      defineBoth([initMethod, { name: 'hashCode', desc: '()I', access: ACC_PUBLIC, maxLocals: 1, maxStack: 1, code: [ACONST_NULL, ATHROW] }], thrower);
      // HashMap.hash is package-private: the caller is in java/util
      const pair = defineBoth([
        { name: 'hInt', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD, 0, INVOKESTATIC, { c: INTEGER_OF }, INVOKESTATIC, { c: HASHMAP_HASH }, IRETURN] },
        { name: 'hThrow', desc: '()I', maxLocals: 0, maxStack: 3, code: [...make(thrower), INVOKESTATIC, { c: HASHMAP_HASH }, IRETURN] },
        { name: 'hString', desc: '()I', maxLocals: 0, maxStack: 2, code: [LDC_W, { c: ['string', 'a key'] }, INVOKESTATIC, { c: HASHMAP_HASH }, IRETURN] },
      ], `java/util/CHashKeys${callClasses++}`);
      expect(U32[(methodRecordAt(nJvm.loader.loadBoot('java/util/HashMap')!.methods.get('hash(Ljava/lang/Object;)I')!.id) + METHOD_C_CALL) >>> 2]).not.toBe(0);
      const ints = [0, 1, -1, 127, 128, 1000, 0x12345678, INT_MIN, INT_MAX];
      const outs = sameInBothModes(pair, 'hInt', '(I)I', ints.map((n) => [n]), SLICES);
      expect(outs).toEqual(ints.map((n) => ({ kind: 'value', value: n ^ (n >>> 16) })));
      expect(sameInBothModes(pair, 'hThrow', '()I', [[]], SLICES)[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
      const before = bytecodeOf('hashmap_hash');
      expect(callsIn(pair, 'hInt', '(I)I', [1000])).toBe(false);
      expect(callsIn(pair, 'hString', '()I', [])).toBe(false);
      expect(bytecodeOf('hashmap_hash') - before).toBeGreaterThan(0);
    }));

    it('a method whose code is not yet written, or rejected, is still left to TypeScript', () => {
      // a Jvm of its own, whose String(char[], int, int) has never run: its first call leaves, its second does not
      const fresh = newJvm(native);
      try {
        const cls = callName('CFirst');
        fresh.loader.defineLibraryClass(cls, assembleClass(cls, [
          fromChars,
          // Math and Arrays initialised, as the call's number waits for
          { name: 'ready', desc: '()I', maxLocals: 0, maxStack: 2, code: [ICONST_0_, ICONST_0_ + 1, INVOKESTATIC, { c: MIN }, ICONST_0_ + 1, NEWARRAY_, T_CHAR, INVOKESTATIC, { c: m('java/util/Arrays', 'hashCode', '([C)I') }, IADD_, IRETURN] },
        ]));
        const c = fresh.loader.loadBoot(cls)!;
        const run = (name: string, args: readonly JValue[]): number[] => {
          const exits: number[] = [];
          const o = executeMethodNative(fresh, native, c.methods.get(name)!, args, { observe: (e) => exits.push(e) });
          expect(o.exit).toBe(EXIT_RETURNED);
          return exits;
        };
        run('ready()I', []);
        const init = fresh.loader.loadBoot(STRING)!.methods.get('<init>([CII)V')!;
        const rec = methodRecordAt(init.id);
        expect(U32[(rec + METHOD_C_CALL) >>> 2]).not.toBe(0);
        expect(U32[(rec + METHOD_CODE) >>> 2]).toBe(0);
        expect(run('fc(III)I', [3, 0, 0])).toContain(EXIT_CALL);
        expect(U32[(rec + METHOD_CODE) >>> 2]).not.toBe(0);
        expect(run('fc(III)I', [3, 0, 0])).not.toContain(EXIT_CALL);
      } finally {
        fresh.dispose();
      }
      // a record marked rejected: left, TypeScript running the code it has
      const pair = defineBoth([fromChars], callName('CRejected'));
      twice(pair, 'fc', '(III)I', [[3, 0, 0]]);
      const rec = methodRecordAt(nJvm.loader.loadBoot(STRING)!.methods.get('<init>([CII)V')!.id);
      const flags = U32[(rec + METHOD_FLAGS) >>> 2]!;
      const before = cCallCounts().get('string_from_chars')!;
      U32[(rec + METHOD_FLAGS) >>> 2] = flags | METHOD_CODE_REJECTED;
      try {
        expect(callsIn(pair, 'fc', '(III)I', [3, 0, 0])).toBe(true);
      } finally {
        U32[(rec + METHOD_FLAGS) >>> 2] = flags;
      }
      const after = cCallCounts().get('string_from_chars')!;
      expect(after.bytecode - before.bytecode).toBeGreaterThan(0);
      expect(callsIn(pair, 'fc', '(III)I', [3, 0, 0])).toBe(false);
    });
  });

  // Each method reads Unsafe's private theUnsafe itself, as only Unsafe may: what is under test is what Unsafe's
  // natives and the loop's calls do with what they are handed, so the Jvms make no access check (off). Under on the
  // read is IllegalAccessError, as the next test asserts.
  it('Unsafe getObject, putObject and compareAndSwapObject on reference arrays, and on what is not one', () => withVerify('off', () => {
    const UNSAFE = 'sun/misc/Unsafe';
    const THE_UNSAFE: Const = ['field', UNSAFE, 'theUnsafe', `L${UNSAFE};`];
    const GET = m(UNSAFE, 'getObject', '(Ljava/lang/Object;J)Ljava/lang/Object;');
    const GET_V = m(UNSAFE, 'getObjectVolatile', '(Ljava/lang/Object;J)Ljava/lang/Object;');
    const PUT = m(UNSAFE, 'putObject', '(Ljava/lang/Object;JLjava/lang/Object;)V');
    const PUT_V = m(UNSAFE, 'putObjectVolatile', '(Ljava/lang/Object;JLjava/lang/Object;)V');
    const PUT_O = m(UNSAFE, 'putOrderedObject', '(Ljava/lang/Object;JLjava/lang/Object;)V');
    const CAS = m(UNSAFE, 'compareAndSwapObject', '(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z');
    const N = 6;
    /** A String[] (or an Object[]) of N one-char strings in local `slot`. */
    const arrayIn = (cls: string, slot: number): Code => {
      const out: Code = [BIPUSH, N, ANEWARRAY_, { c: ['class', cls] }];
      for (let i = 0; i < N; i++) out.push(DUP, BIPUSH, i, ...str([0x41 + i]), AASTORE);
      out.push(ASTORE, slot);
      return out;
    };
    /** The hash of the String the stack holds, or 7 for null. */
    const hashOrSeven: Code = [DUP, IFNULL, ...be2(7), INVOKEVIRTUAL, { c: HASH }, IRETURN, POP, BIPUSH, 7, IRETURN];
    const methods: AsmMethod[] = [];
    for (const [tag, cls] of [['s', STRING], ['o', 'java/lang/Object']] as const) {
      for (const [g, get] of [['g', GET], ['gv', GET_V]] as const) {
        methods.push({ name: `${g}${tag}`, desc: '(I)I', maxLocals: 2, maxStack: 10, code: [...arrayIn(cls, 1), GETSTATIC, { c: THE_UNSAFE }, ALOAD, 1, ILOAD, 0, I2L, INVOKEVIRTUAL, { c: get }, ...hashOrSeven] });
      }
      for (const [p, put] of [['p', PUT], ['pv', PUT_V], ['po', PUT_O]] as const) {
        // put a new string, or null with an odd index, then read the element back with aaload
        methods.push({
          name: `${p}${tag}`, desc: '(I)I', maxLocals: 2, maxStack: 12,
          code: [...arrayIn(cls, 1), GETSTATIC, { c: THE_UNSAFE }, ALOAD, 1, ILOAD, 0, I2L, ILOAD, 0, ICONST_0_ + 1, IAND_, IFEQ, ...be2(7), ACONST_NULL, GOTO_, ...be2(3 + bytesOf(str([0x7a, 0x7a]))), ...str([0x7a, 0x7a]),
            INVOKEVIRTUAL, { c: put }, ALOAD, 1, ILOAD, 0, AALOAD, ...hashOrSeven],
        });
      }
      // compareAndSwap with the element itself (it swaps) or another string (it does not): the answer times 1000 plus the element's hash
      methods.push({
        name: `cas${tag}`, desc: '(II)I', maxLocals: 3, maxStack: 14,
        code: [...arrayIn(cls, 2), GETSTATIC, { c: THE_UNSAFE }, ALOAD, 2, ILOAD, 0, I2L, ALOAD, 2, ILOAD, 1, AALOAD, ...str([0x79]),
          INVOKEVIRTUAL, { c: CAS }, SIPUSH, ...be2(1000), IMUL, ALOAD, 2, ILOAD, 0, AALOAD, INVOKEVIRTUAL, { c: HASH }, IADD_, IRETURN],
      });
    }
    // not a reference array: a String's field by its slot (its value), TypeScript's
    methods.push({ name: 'gField', desc: '()I', maxLocals: 2, maxStack: 10, code: [GETSTATIC, { c: THE_UNSAFE }, ...str([0x61]), LCONST_0, INVOKEVIRTUAL, { c: GET }, IFNULL, ...be2(5), ICONST_0_ + 1, IRETURN, ICONST_0_, IRETURN] });
    const pair = defineBoth(methods, modeName('CUnsafe'));
    const indexes = Array.from({ length: N }, (_, i) => [i]);
    for (const tag of ['s', 'o']) {
      for (const g of ['g', 'gv']) {
        const outs = sameInBothModes(pair, `${g}${tag}`, '(I)I', indexes);
        outs.forEach((o, i) => expect(o).toEqual({ kind: 'value', value: 0x41 + i }));
      }
      for (const p of ['p', 'pv', 'po']) sameInBothModes(pair, `${p}${tag}`, '(I)I', indexes);
      const casOuts = sameInBothModes(pair, `cas${tag}`, '(II)I', indexes.flatMap(([i]) => [[i!, i!], [i!, (i! + 1) % N]]));
      casOuts.forEach((o, k) => expect((o as { value: number }).value >= 1000, `cas${tag} ${k}`).toBe(k % 2 === 0));
    }
    expect(sameInBothModes(pair, 'gField', '()I', [[]])[0]).toEqual({ kind: 'value', value: 1 });
    expect(callsIn(pair, 'gs', '(I)I', [3])).toBe(false);
    // the stress mode leaves put and compare-and-swap to TypeScript, whose native checks the reference it stores
    expect(callsIn(pair, 'pvo', '(I)I', [2])).toBe(STRESS);
    expect(callsIn(pair, 'cass', '(II)I', [1, 1])).toBe(STRESS);
    expect(callsIn(pair, 'gField', '()I', [])).toBe(true);
  }));

  it('under on, a class of the library other than Unsafe reading Unsafe\'s private theUnsafe is IllegalAccessError, in both interpreters', () => withVerify('on', () => {
    const UNSAFE = 'sun/misc/Unsafe';
    const pair = defineBoth([
      { name: 'read', desc: '()I', maxLocals: 1, maxStack: 2, code: [GETSTATIC, { c: ['field', UNSAFE, 'theUnsafe', `L${UNSAFE};`] }, POP, ICONST_0_, IRETURN] },
    ], modeName('CUnsafeOn'));
    expect(sameInBothModes(pair, 'read', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/IllegalAccessError', pc: 0 });
  }));

  // As above: the methods read theUnsafe themselves, so the Jvms make no access check (off).
  it('Unsafe refuses an offset outside the object it names, or of the wrong kind, with InternalError, leaving the next object as it was', () => withVerify('off', () => {
    const UNSAFE = 'sun/misc/Unsafe';
    const THE_UNSAFE: Const = ['field', UNSAFE, 'theUnsafe', `L${UNSAFE};`];
    const um = (name: string, desc: string): Const => m(UNSAFE, name, desc);
    const OBJ_ = 'Ljava/lang/Object;';
    const T_BYTE = 8, T_INT = 10, POP2 = 0x58;
    const N = 4;
    /** Array A (or another base) in local 2, made first, then B, its neighbour, an Object[N] of one-char strings, in local 3. */
    const arrays = (a: Code): Code => {
      const out: Code = [...a, ASTORE, 2, BIPUSH, N, ANEWARRAY_, { c: ['class', 'java/lang/Object'] }, ASTORE, 3];
      for (let i = 0; i < N; i++) out.push(ALOAD, 3, BIPUSH, i, ...str([0x41 + i]), AASTORE);
      return out;
    };
    /** The sum of B's strings' hashes: 266 while B is as it was made. */
    const sumB: Code = [ICONST_0_];
    for (let i = 0; i < N; i++) sumB.push(ALOAD, 3, BIPUSH, i, AALOAD, INVOKEVIRTUAL, { c: HASH }, IADD_);
    const B_SUM = 0x41 + 0x42 + 0x43 + 0x44;
    /**
     * A method of the offset (a long): makes its base and B, calls Unsafe on the base at the offset, and answers B's sum,
     * or B's sum plus 1000 when the call threw InternalError.
     */
    const probe = (name: string, base: Code, call: Code): AsmMethod => {
      const pre = arrays(base);
      const body: Code = [GETSTATIC, { c: THE_UNSAFE }, ALOAD, 2, LLOAD, 0, ...call];
      const start = codeBytes(pre);
      const end = start + codeBytes(body);
      const normal: Code = [...sumB, IRETURN];
      return {
        name, desc: '(J)I', maxLocals: 4, maxStack: 14,
        code: [...pre, ...body, ...normal, POP, ...sumB, SIPUSH, ...be2(1000), IADD_, IRETURN],
        handlers: [[start, end, end + codeBytes(normal), 'java/lang/InternalError']],
      };
    };
    const objects: Code = [BIPUSH, N, ANEWARRAY_, { c: ['class', 'java/lang/Object'] }];
    const ints: Code = [BIPUSH, N, NEWARRAY_, T_INT];
    const bytes16: Code = [BIPUSH, 16, NEWARRAY_, T_BYTE];
    const aString: Code = str([0x61]);
    const zz = str([0x7a, 0x7a]);
    const methods: AsmMethod[] = [
      // reference arrays: the C loop's calls, which leave what they refuse to TypeScript
      probe('getO', objects, [INVOKEVIRTUAL, { c: um('getObject', `(${OBJ_}J)${OBJ_}`) }, POP]),
      probe('getOV', objects, [INVOKEVIRTUAL, { c: um('getObjectVolatile', `(${OBJ_}J)${OBJ_}`) }, POP]),
      probe('putO', objects, [...zz, INVOKEVIRTUAL, { c: um('putObject', `(${OBJ_}J${OBJ_})V`) }]),
      probe('putOO', objects, [...zz, INVOKEVIRTUAL, { c: um('putOrderedObject', `(${OBJ_}J${OBJ_})V`) }]),
      probe('casO', objects, [ACONST_NULL, ...zz, INVOKEVIRTUAL, { c: um('compareAndSwapObject', `(${OBJ_}J${OBJ_}${OBJ_})Z`) }, POP]),
      // primitive arrays, and the wrong kind of access, TypeScript's in both modes
      probe('getI', ints, [INVOKEVIRTUAL, { c: um('getInt', `(${OBJ_}J)I`) }, POP]),
      probe('putI', ints, [SIPUSH, ...be2(0x1234), INVOKEVIRTUAL, { c: um('putInt', `(${OBJ_}JI)V`) }]),
      probe('casI', ints, [ICONST_0_, SIPUSH, ...be2(0x1234), INVOKEVIRTUAL, { c: um('compareAndSwapInt', `(${OBJ_}JII)Z`) }, POP]),
      probe('getOofI', ints, [INVOKEVIRTUAL, { c: um('getObject', `(${OBJ_}J)${OBJ_}`) }, POP]),
      probe('putIofO', objects, [SIPUSH, ...be2(0x1234), INVOKEVIRTUAL, { c: um('putInt', `(${OBJ_}JI)V`) }]),
      probe('getJB', bytes16, [INVOKEVIRTUAL, { c: um('getLong', `(${OBJ_}J)J`) }, POP2]),
      probe('putJB', bytes16, [LCONST_0, INVOKEVIRTUAL, { c: um('putLong', `(${OBJ_}JJ)V`) }]),
      // an object's fields by slot, and memory off the heap
      probe('getOF', aString, [INVOKEVIRTUAL, { c: um('getObject', `(${OBJ_}J)${OBJ_}`) }, POP]),
      probe('putOF', aString, [...zz, INVOKEVIRTUAL, { c: um('putObject', `(${OBJ_}J${OBJ_})V`) }]),
      probe('getIF', aString, [INVOKEVIRTUAL, { c: um('getInt', `(${OBJ_}J)I`) }, POP]),
      probe('getJN', [ACONST_NULL], [INVOKEVIRTUAL, { c: um('getLong', `(${OBJ_}J)J`) }, POP2]),
    ];
    const pair = defineBoth(methods, modeName('CUnsafeBounds'));
    const outside = [-1n, -4n, BigInt(N), BigInt(N + 1), BigInt(N + 3), BigInt(N + 6), 1n << 32n, (1n << 32n) + 1n, LONG_MIN, LONG_MAX];
    const run = (name: string, offsets: readonly bigint[]): number[] =>
      sameInBothModes(pair, name, '(J)I', offsets.map((o) => [o])).map((o) => {
        expect(o.kind, `${name}: ${show(o)}`).toBe('value');
        return (o as { value: number }).value;
      });
    const refusedEach = (n: number): number[] => Array<number>(n).fill(B_SUM + 1000);
    const acceptedEach = (n: number): number[] => Array<number>(n).fill(B_SUM);
    for (const name of ['getO', 'getOV', 'putO', 'putOO', 'casO', 'getI', 'putI', 'casI']) {
      expect(run(name, outside), name).toEqual(refusedEach(outside.length));
      expect(run(name, [0n, BigInt(N - 1)]), name).toEqual(acceptedEach(2));
    }
    // a reference read from an int[], an int written into an Object[]: inside the array, of the wrong kind
    expect(run('getOofI', [0n, 1n])).toEqual(refusedEach(2));
    expect(run('putIofO', [0n, 1n])).toEqual(refusedEach(2));
    // a long of a byte[16] fits at 0 to 8
    expect(run('getJB', [0n, 8n])).toEqual(acceptedEach(2));
    expect(run('putJB', [0n, 8n])).toEqual(acceptedEach(2));
    expect(run('getJB', [9n, 15n, 16n, -1n, 1n << 32n])).toEqual(refusedEach(5));
    expect(run('putJB', [9n, 15n, 16n, -1n, 1n << 32n])).toEqual(refusedEach(5));
    // a String's fields: its char[] by slot; past its fields, or its char[] read as an int, refused
    const value = BigInt(tsJvm.loader.loadBoot('java/lang/String')!.findField('value', '[C')!.slot);
    const fields = BigInt(tsJvm.loader.loadBoot('java/lang/String')!.instanceFields.length);
    expect(run('getOF', [value])).toEqual(acceptedEach(1));
    expect(run('getOF', [-1n, fields, fields + 10n, 1n << 32n])).toEqual(refusedEach(4));
    expect(run('putOF', [-1n, fields, fields + 10n, 1n << 32n])).toEqual(refusedEach(4));
    expect(run('getIF', [value])).toEqual(refusedEach(1));
    // no memory was allocated off the heap
    expect(run('getJN', [0n, 1n, -8n, 1n << 62n])).toEqual(refusedEach(4));
  }));

  it('Object.hashCode once given, and Float.intBitsToFloat and floatToRawIntBits but for NaNs', () => {
    const OBJECT_HASH = m('java/lang/Object', 'hashCode', '()I');
    const methods: AsmMethod[] = [
      // the hash twice: 1 when both are the same (the first gives it, in TypeScript)
      { name: 'oh', desc: '()I', maxLocals: 0, maxStack: 6, code: [...make('java/lang/Object'), DUP, INVOKEVIRTUAL, { c: OBJECT_HASH }, SWAP, INVOKEVIRTUAL, { c: OBJECT_HASH }, ISUB, IFEQ, ...be2(5), ICONST_0_, IRETURN, ICONST_0_ + 1, IRETURN] },
      {
        name: 'bits', desc: '(I)I', maxLocals: 1, maxStack: 2,
        code: [ILOAD, 0, INVOKESTATIC, { c: m('java/lang/Float', 'intBitsToFloat', '(I)F') }, INVOKESTATIC, { c: m('java/lang/Float', 'floatToRawIntBits', '(F)I') }, IRETURN],
      },
    ];
    const pair = defineBoth(methods, callName('CBits'));
    expect(sameInBothModes(pair, 'oh', '()I', [[], []])).toEqual([{ kind: 'value', value: 1 }, { kind: 'value', value: 1 }]);
    const bits = [...EDGES, 0x3f800000, 0x7f800000, 0xff800000 | 0, 0x80000000 | 0, 0x00000001, 0x007fffff, 0x7f7fffff, 0x7fc00000, 0x7f800001, 0xffc00001 | 0, 0x7fffffff];
    const outs = sameInBothModes(pair, 'bits', '(I)I', bits.map((b) => [b]));
    outs.forEach((o, i) => {
      const b = bits[i]!;
      const nan = (b & 0x7f800000) === 0x7f800000 && (b & 0x7fffff) !== 0;
      if (!nan) expect(o, `bits ${b}`).toEqual({ kind: 'value', value: b });
    });
    // the second hash is C's; a NaN's bits are TypeScript's
    expect(exitsOf(pair.nat.methods.get('oh()I')!, []).filter((e) => e === EXIT_CALL)).toHaveLength(1);
    expect(callsIn(pair, 'bits', '(I)I', [0x3f800000])).toBe(false);
    expect(callsIn(pair, 'bits', '(I)I', [0x7fc00000])).toBe(true);
  });

  describe('CRC-32 over a byte array', () => {
    const CRC32_UPDATE = m('java/util/zip/CRC32', 'updateBytes', '(I[BII)I');
    const PNG_UPDATE = m('sun/awt/image/PNGImageDecoder', 'update_crc', '(I[BII)I');
    const BASTORE = 0x54, T_BYTE_ = 8, IF_ICMPGE_ = 0xa2, ALOAD_ = 0x19;
    /**
     * A method of (crc, off, len, n, seed): a byte[n] whose element i is i * seed + (i >> 2) (null when `nullArray`),
     * then the call at `call` over it.
     */
    const crcMethod = (name: string, call: Const, nullArray = false): AsmMethod => {
      const body: Code = [ALOAD_, 5, ILOAD, 6, ILOAD, 6, ILOAD, 4, IMUL, ILOAD, 6, ICONST_0_ + 2, ISHR, IADD, BASTORE, IINC, 6, 1];
      const loop: Code = [ILOAD, 6, ILOAD, 3, IF_ICMPGE_, ...be2(3 + bytesOf(body) + 3), ...body, GOTO_, ...be2((-(4 + 3 + bytesOf(body))) & 0xffff)];
      const fill: Code = [ILOAD, 3, NEWARRAY_, T_BYTE_, ASTORE, 5, ICONST_0_, ISTORE, 6];
      return {
        name, desc: '(IIIII)I', maxLocals: 7, maxStack: 8,
        code: [...fill, ...loop, ILOAD, 0, ...(nullArray ? [ACONST_NULL] : [ALOAD_, 5]), ILOAD, 1, ILOAD, 2, INVOKESTATIC, { c: call }, IRETURN],
      };
    };
    /** A method of (crc) over the nine ASCII bytes "123456789" (CRC-32: 0xcbf43926). */
    const asciiMethod = (name: string, call: Const): AsmMethod => {
      const code: Code = [BIPUSH, 9, NEWARRAY_, T_BYTE_, ASTORE, 1];
      for (let i = 0; i < 9; i++) code.push(ALOAD_, 1, BIPUSH, i, BIPUSH, 0x31 + i, BASTORE);
      code.push(ILOAD, 0, ALOAD_, 1, ICONST_0_, BIPUSH, 9, INVOKESTATIC, { c: call }, IRETURN);
      return { name, desc: '(I)I', maxLocals: 2, maxStack: 8, code };
    };
    let made: Pair | undefined;
    /** The callers, defined on first use in the pair the test runs in (updateBytes is private to CRC32: only verify off lets a caller reach it). */
    const crcPair = (): Pair => (made ??= defineBoth([
      crcMethod('std', CRC32_UPDATE), crcMethod('png', PNG_UPDATE),
      crcMethod('stdNull', CRC32_UPDATE, true), crcMethod('pngNull', PNG_UPDATE, true),
      asciiMethod('asciiStd', CRC32_UPDATE), asciiMethod('asciiPng', PNG_UPDATE),
    ], modeName('CCrc')));
    const LENGTHS = [0, 1, 7, 8, 9, 4096];
    const CRCS = [0, -1, 0x12345678, INT_MIN, INT_MAX];

    it('both calls equal on both interpreters over seeded arrays and every offset and length edge', () => withVerify('off', () => {
      for (const name of ['std', 'png']) {
        for (const n of LENGTHS) {
          const seed = 31 + n * 7;
          const spans: [number, number][] = [[0, 0], [0, n], [n, 0], [0, 1], [n > 0 ? n - 1 : 0, n > 0 ? 1 : 0], [Math.floor(n / 2), n - Math.floor(n / 2)], [1, n - 1], [0, n - 1]];
          const tuples = spans.filter(([o, l]) => o >= 0 && l >= 0).flatMap(([o, l]) => CRCS.map((c) => [c, o, l, n, seed]));
          sameInBothModes(crcPair(), name, '(IIIII)I', tuples, n === 7 ? SLICES : []);
        }
      }
    }));

    it('known values: the standard CRC-32, and the raw register form without inversions', () => withVerify('off', () => {
      // the check value of CRC-32: "123456789" is 0xcbf43926 from 0; the raw register of the PNG form, started from
      // 0xffffffff and not inverted at the end, is its complement
      expect(sameInBothModes(crcPair(), 'asciiStd', '(I)I', [[0]])[0]).toEqual({ kind: 'value', value: 0xcbf43926 | 0 });
      expect(sameInBothModes(crcPair(), 'asciiPng', '(I)I', [[-1]])[0]).toEqual({ kind: 'value', value: ~0xcbf43926 });
      expect(callsIn(crcPair(), 'asciiStd', '(I)I', [0])).toBe(false);
      expect(callsIn(crcPair(), 'asciiPng', '(I)I', [-1])).toBe(false);
      const std = sameInBothModes(crcPair(), 'std', '(IIIII)I', [[0, 0, 4096, 4096, 5]]);
      const png = sameInBothModes(crcPair(), 'png', '(IIIII)I', [[-1, 0, 4096, 4096, 5]]);
      expect((png[0] as { value: number }).value).toBe(~(std[0] as { value: number }).value);
      expect(sameInBothModes(crcPair(), 'std', '(IIIII)I', [[0x1234, 3, 0, 8, 1]])[0]).toEqual({ kind: 'value', value: 0x1234 });
      expect(sameInBothModes(crcPair(), 'png', '(IIIII)I', [[0x1234, 3, 0, 8, 1]])[0]).toEqual({ kind: 'value', value: 0x1234 });
    }));

    it('a value continued across two calls equals one call over the whole', () => withVerify('off', () => {
      for (const [name, start] of [['std', 0], ['png', -1]] as const) {
        const whole = sameInBothModes(crcPair(), name, '(IIIII)I', [[start, 0, 4096, 4096, 9]])[0] as { value: number };
        const first = sameInBothModes(crcPair(), name, '(IIIII)I', [[start, 0, 1000, 4096, 9]])[0] as { value: number };
        const second = sameInBothModes(crcPair(), name, '(IIIII)I', [[first.value, 1000, 3096, 4096, 9]])[0] as { value: number };
        expect(second.value).toBe(whole.value);
      }
    }));

    it('a null array, a negative offset or length, a range past the end or overflowing: the same in both modes, TypeScript\'s', () => withVerify('off', () => {
      const bad: number[][] = [[0, -1, 1, 8, 3], [0, 0, -1, 8, 3], [0, 1, 8, 8, 3], [0, 9, 0, 8, 3], [0, 0, 9, 8, 3], [0, INT_MAX, INT_MAX, 8, 3], [0, 4, INT_MAX, 8, 3], [0, INT_MIN, 1, 8, 3], [0, 0, INT_MIN, 8, 3], [5, 8, INT_MAX, 8, 3]];
      for (const name of ['std', 'png']) sameInBothModes(crcPair(), name, '(IIIII)I', bad);
      for (const name of ['stdNull', 'pngNull']) sameInBothModes(crcPair(), name, '(IIIII)I', [[0, 0, 0, 8, 3], [0, 0, 4, 8, 3], [0, -1, 4, 8, 3]]);
    }));

    it('finishes the good cases without an exit and leaves the bad ones to TypeScript', () => withVerify('off', () => {
      for (const name of ['std', 'png']) {
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, 0, 8, 8, 3]), name).toBe(false);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, 8, 0, 8, 3]), name).toBe(false);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, 2, 4, 8, 3]), name).toBe(false);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, 0, 0, 8, 3]), name).toBe(false);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, -1, 1, 8, 3]), name).toBe(true);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, 0, -1, 8, 3]), name).toBe(true);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, 1, 8, 8, 3]), name).toBe(true);
        expect(callsIn(crcPair(), name, '(IIIII)I', [0, INT_MAX, INT_MAX, 8, 3]), name).toBe(true);
      }
      expect(callsIn(crcPair(), 'stdNull', '(IIIII)I', [0, 0, 4, 8, 3])).toBe(true);
      expect(callsIn(crcPair(), 'pngNull', '(IIIII)I', [0, 0, 4, 8, 3])).toBe(true);
      const counts = cCallCounts();
      expect(counts.get('crc32_update_bytes')!.done).toBeGreaterThan(0);
      expect(counts.get('png_update_crc')!.done).toBeGreaterThan(0);
    }));
  });

  describe('Rectangle(int,int,int,int)', () => {
    beforeAll(bootLibraryPair, 120_000);

    it('sets each of the four fields as TypeScript does, on edge and seeded values, for a Rectangle and through a subclass\'s super(), finished in C with no exit', () => withVerify('library', () => {
      const RECT = 'java/awt/Rectangle';
      const INIT = m(RECT, '<init>', '(IIII)V');
      const sub = defineBoth([
        { name: '<init>', desc: '(IIII)V', access: 0x0001, maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: INIT }, RETURN] },
      ], modeName('CSubRect'), [], RECT, { instanceFields: [['z', 'I']] });
      const FIELDS = ['x', 'y', 'width', 'height'] as const;
      const methods: AsmMethod[] = [];
      for (const [prefix, cls] of [['r', RECT], ['s', sub.nat.name]] as const) {
        FIELDS.forEach((f, k) => methods.push({
          name: `${prefix}${k}`, desc: '(IIII)I', maxLocals: 4, maxStack: 6,
          code: [NEW, { c: ['class', cls] }, DUP, ILOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, INVOKESPECIAL, { c: m(cls, '<init>', '(IIII)V') }, GETFIELD, { c: ['field', RECT, f, 'I'] }, IRETURN],
        }));
      }
      const pair = defineBoth(methods, modeName('CRect'));
      const nrect = nJvm.loader.loadBoot(RECT)!.methods.get('<init>(IIII)V')!;
      expect(U32[(methodRecordAt(nrect.id) + METHOD_C_CALL) >>> 2]).toBe(C_CALL_RECTANGLE_INIT);
      const r = rng(0x5ec7);
      const quads: number[][] = [
        [0, 0, 0, 0], [1, 2, 3, 4], [INT_MIN, INT_MAX, -1, 0], [INT_MAX, INT_MIN, INT_MAX, INT_MIN], [-5, -6, -7, -8],
        ...EDGES.map((e) => [e, -e | 0, e ^ 0x55, ~e]),
        ...Array.from({ length: 24 }, () => [randomInt(r), randomInt(r), randomInt(r), randomInt(r)]),
      ];
      const before = cCallCounts().get('rectangle_init')!;
      for (const prefix of ['r', 's']) {
        FIELDS.forEach((_f, k) => {
          const outs = sameInBothModes(pair, `${prefix}${k}`, '(IIII)I', quads, k === 0 ? SLICES : [3]);
          expect(outs.map((o) => (o.kind === 'value' ? o.value : JSON.stringify(o))), `${prefix}${k}`).toEqual(quads.map((q) => q[k]));
        });
        expect(callsIn(pair, `${prefix}0`, '(IIII)I', [INT_MIN, 1, 2, INT_MAX]), prefix).toBe(false);
        expect(callsIn(pair, `${prefix}3`, '(IIII)I', [7, 8, 9, -10]), prefix).toBe(false);
      }
      const after = cCallCounts().get('rectangle_init')!;
      expect(after.done - before.done).toBeGreaterThan(0);
      expect(after.left - before.left).toBe(0);
    }));
  });

  describe('drawSpanN(x, y, length, colour)', () => {
    beforeAll(bootLibraryPair, 120_000);

    const GB = 'java/awt/BDGraphicsBase';
    const KEY = 'drawSpanN(IIII)V';
    const DRAW = m(GB, 'drawSpanN', '(IIII)V');
    const DIRTY_F: Const = ['field', GB, 'dirty', 'Ljava/awt/Area;'];
    const DESC = `(L${GB};IIII)V`;
    /** A graphics object's state for one case, built afresh in each Jvm. */
    interface Spec {
      readonly cls: string;
      readonly width: number;
      readonly buf: readonly number[] | null;
      readonly clip: readonly [number, number, number, number] | null;
      readonly clipCls?: string;
      readonly area: readonly [number, number, number, number] | null;
      readonly composite: readonly [rule: number, alpha: number] | null;
      readonly xor: number | null;
      readonly xorCls?: string;
      /** fillRect's foreground (null: none) with its class, and the origin. */
      readonly fg?: number | null;
      readonly fgCls?: string;
      readonly origin?: readonly [number, number];
    }
    let pair: Pair;
    /** Color subclasses: one overriding getRGB (the twin declines), one not; and a subclass of Rectangle. */
    let ownRgb: string, plainColor: string, subRect: string;

    /** The callers, of a class with the class library's magic access (drawSpanN is private), and the subclasses. */
    function setUp(): void {
      if (pair !== undefined) return;
      for (const name of ['java/awt/BDGraphics', 'java/awt/Area', 'java/awt/AlphaComposite', 'java/awt/Color', GB]) {
        expect(tsJvm.loader.loadBoot(name), name).not.toBeNull();
        expect(nJvm.loader.loadBoot(name), name).not.toBeNull();
      }
      const color = (name: string, override: boolean): string => {
        defineBoth(override ? [{ name: 'getRGB', desc: '()I', access: 0x0001, maxLocals: 1, maxStack: 1, code: [0x13, { c: ['int', 0x12345678] }, IRETURN] }] : [], name, [], 'java/awt/Color');
        return name;
      };
      ownRgb = color(modeName('CSpanOwnRgb'), true);
      plainColor = color(modeName('CSpanPlainColor'), false);
      subRect = modeName('CSpanSubRect');
      defineBoth([], subRect, [], 'java/awt/Rectangle');
      pair = defineBoth([
        { name: 'd', desc: DESC, maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: DRAW }, RETURN] },
        // fillRect(x, y, w, h), whose rows are drawSpanN's
        { name: 'f', desc: DESC, maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKEVIRTUAL, { c: m(GB, 'fillRect', '(IIII)V') }, RETURN] },
        // the same call with the dirty area's monitor taken by the caller around it
        { name: 'held', desc: DESC, maxLocals: 5, maxStack: 6, code: [
          ALOAD, 0, GETFIELD, { c: DIRTY_F }, MONITORENTER,
          ALOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: DRAW },
          ALOAD, 0, GETFIELD, { c: DIRTY_F }, MONITOREXIT, RETURN,
        ] },
      ], modeName('CSpan'), [], 'sun/reflect/MagicAccessorImpl');
    }

    /** The objects of `s` in `jvm`, kept by `keep`: the graphics object, its back buffer and its dirty area. */
    function build(jvm: Jvm, keep: <T>(v: T) => T, s: Spec): { g: number; buf: number | null; area: number | null } {
      const obj = (cls: string, fields: readonly [string, string, JValue][]): number => {
        const o = keep(jvm.heap.newObject(jvm.loader.loadBoot(cls)!));
        for (const [name, desc, v] of fields) jvm.setField(o, name, desc, v);
        return o;
      };
      let buf: number | null = null;
      if (s.buf !== null) {
        buf = keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), s.buf.length));
        ints(buf).set(s.buf);
      }
      const clip = s.clip === null ? null : obj(s.clipCls ?? 'java/awt/Rectangle', [['x', 'I', s.clip[0]], ['y', 'I', s.clip[1]], ['width', 'I', s.clip[2]], ['height', 'I', s.clip[3]]]);
      const area = s.area === null ? null : obj('java/awt/Area', [['x0', 'I', s.area[0]], ['y0', 'I', s.area[1]], ['x1', 'I', s.area[2]], ['y1', 'I', s.area[3]]]);
      const comp = s.composite === null ? null : obj('java/awt/AlphaComposite', [['rule', 'I', s.composite[0]], ['extraAlpha', 'F', s.composite[1]]]);
      const xor = s.xor === null ? null : obj(s.xorCls ?? 'java/awt/Color', [['value', 'I', s.xor]]);
      const g = obj(s.cls, [
        ['width', 'I', s.width], ['backBuffer', '[I', buf], ['actualClip', 'Ljava/awt/Rectangle;', clip], ['dirty', 'Ljava/awt/Area;', area],
        ['composite', 'Ljava/awt/AlphaComposite;', comp], ['xorColor', 'Ljava/awt/Color;', xor],
        ['foreground', 'Ljava/awt/Color;', s.fg === undefined || s.fg === null ? null : obj(s.fgCls ?? 'java/awt/Color', [['value', 'I', s.fg]])],
        ['originX', 'I', s.origin?.[0] ?? 0], ['originY', 'I', s.origin?.[1] ?? 0],
      ]);
      return { g, buf, area };
    }

    /** The back buffer's pixels and the dirty area's four ints. */
    function stateOf(jvm: Jvm, o: { buf: number | null; area: number | null }): unknown {
      return {
        buf: o.buf === null ? null : [...ints(o.buf)],
        area: o.area === null ? null : ['x0', 'y0', 'x1', 'y1'].map((f) => jvm.getField(o.area!, f, 'I')),
      };
    }

    /** Runs `name` on `s` and `args` in both modes (natively in slices of `slice` too), for at most `budget` instructions: outcomes and states. */
    function both(name: string, s: Spec, args: readonly number[], slice?: number, budget = 1e9): { ts: unknown; c: unknown } {
      const tk = keepAlive(tsJvm), nk = keepAlive(nJvm);
      try {
        const a = build(tsJvm, tk.keep, s);
        const ta = runTs(pair.ts.methods.get(name + DESC)!, [a.g, ...args], budget);
        const b = build(nJvm, nk.keep, s);
        const nb = runNative(pair.nat.methods.get(name + DESC)!, [b.g, ...args], budget, slice);
        const strip = (o: Outcome): Outcome => (o.kind === 'value' ? { kind: 'value', value: o.value } : o);
        return { ts: { out: strip(ta), state: stateOf(tsJvm, a) }, c: { out: strip(nb), state: stateOf(nJvm, b) } };
      } finally {
        tk.release();
        nk.release();
      }
    }

    /** Whether the native run of `name` on a fresh `s` makes an EXIT_CALL (the call left to TypeScript). */
    function leaves(name: string, s: Spec, args: readonly number[]): boolean {
      const nk = keepAlive(nJvm);
      try {
        const b = build(nJvm, nk.keep, s);
        return exitsOf(pair.nat.methods.get(name + DESC)!, [b.g, ...args]).includes(EXIT_CALL);
      } finally {
        nk.release();
      }
    }

    const W = 7, H = 4;
    const base: Spec = {
      cls: 'java/awt/BDGraphics', width: W, buf: Array.from({ length: W * H }, (_, i) => ((i * 0x01030507) ^ 0x80402010) | 0),
      clip: [0, 0, W, H], area: [INT_MAX, INT_MAX, -1, -1], composite: [3, 1], xor: null,
    };
    const pixel = (r: () => number): number => {
      const a = [0, 255, r() % 256][r() % 3]!;
      return ((a << 24) | (r() & 0xffffff)) | 0;
    };

    it('the class library\'s drawSpanN gets the call number once its classes are linked', () => withVerify('library', () => {
      setUp();
      const nm = nJvm.loader.loadBoot(GB)!.methods.get(KEY)!;
      expect(U32[(methodRecordAt(nm.id) + METHOD_C_CALL) >>> 2]).toBe(C_CALL_DRAW_SPAN);
    }));

    it('pixels, dirty area and outcomes equal in both modes over seeded spans, clips, buffers, colours and composites', () => withVerify('library', () => {
      setUp();
      const before = cCallCounts().get('draw_span')!;
      const wrong: string[] = [];
      const edge = [0, 1, -1, 2, INT_MIN, INT_MAX, INT_MIN + 1, INT_MAX - 1, W, W - 1, H, -W];
      let thrown = 0, drawn = 0;
      for (let i = 0; i < 300; i++) {
        const r = rng(0xd5a0 + i);
        const width = 1 + (r() % 12), height = 1 + (r() % 5);
        const pick = <T,>(xs: readonly T[]): T => xs[r() % xs.length]!;
        const near = (lo: number, hi: number): number => lo + (r() % (hi - lo + 1));
        const s: Spec = {
          cls: r() % 4 === 0 ? GB : 'java/awt/BDGraphics',
          width,
          buf: r() % 25 === 0 ? null : Array.from({ length: width * height - (r() % 8 === 0 ? 1 + (r() % 4) : 0) }, () => pixel(r)),
          clip: r() % 30 === 0 ? null : r() % 8 === 0 ? [pick(edge), near(-5, 5), pick(edge), near(-5, 20)] : r() % 2 === 0 ? [0, 0, width, height] : [near(-5, width), near(-2, height), near(-3, width + 5), near(-1, height + 2)],
          area: r() % 2 === 0 ? [INT_MAX, INT_MAX, -1, -1] : [near(0, 10), near(0, 3), near(0, 50), near(0, 8)],
          composite: r() % 30 === 0 ? null : [pick([1, 2, 3, 3, 3, 2, near(0, 12)]), pick([1, 0.5, Math.fround((r() % 1000) / 999), 0, Math.fround(0.3)])],
          xor: r() % 8 === 0 ? (r() | 0) : null,
        };
        // mostly inside the buffer
        const x = r() % 8 === 0 ? pick(edge) : r() % 10 < 7 ? near(0, width - 1) : near(-6, width + 4);
        const y = r() % 8 === 0 ? pick(edge) : r() % 10 < 8 ? near(0, height - 1) : near(-3, height + 3);
        const len = r() % 5 === 0 ? pick(edge) : pick([near(-3, width + 6), near(1, width), 1, 0, INT_MAX]);
        const args = [x, y, len, pixel(r)];
        const out = both('d', s, args, i % 10 === 0 ? 1 + (i % 7) : undefined);
        if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`case ${i} (${args.join(', ')}): TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
        if ((out.ts as { out: Outcome }).out.kind === 'throw') thrown++;
        const after = (out.ts as { state: { buf: number[] | null } }).state.buf;
        if (after !== null && s.buf !== null && after.some((v, k) => v !== s.buf![k])) drawn++;
      }
      expect(wrong.slice(0, 6), `${wrong.length} differ`).toEqual([]);
      // exceptions and drawing both occur
      expect(thrown).toBeGreaterThan(3);
      expect(drawn).toBeGreaterThan(25);
      // most calls finished in C (a span clipped to nothing included), some left
      const after = cCallCounts().get('draw_span')!;
      expect(after.done - before.done).toBeGreaterThan(150);
      expect(after.left - before.left).toBeGreaterThan(10);
    }));

    it('edges: spans outside the clip and the buffer, empty and negative lengths, INT_MIN and INT_MAX, each rule, the XOR colour', () => withVerify('library', () => {
      setUp();
      const cases: [Spec, number[]][] = [];
      const coords = [INT_MIN, INT_MIN + 1, -W, -1, 0, 1, W - 1, W, INT_MAX - 1, INT_MAX];
      for (const x of coords) for (const len of [INT_MIN, -1, 0, 1, 3, W, INT_MAX]) cases.push([base, [x, 1, len, 0x80ff8040]]);
      for (const y of coords) cases.push([base, [2, y, 3, 0x11223344]]);
      const clips: [number, number, number, number][] = [
        [2, 1, 3, 2], [INT_MAX, 0, INT_MAX, H], [INT_MIN, INT_MIN, INT_MAX, INT_MAX], [-5, -5, INT_MAX, INT_MAX], [0, 0, -1, H], [0, 0, W, 0], [0, 0, 0, 0], [3, 0, INT_MIN, H],
      ];
      for (const clip of clips) for (const x of [INT_MIN, -1, 0, 2, 5, INT_MAX]) for (const len of [1, 4, INT_MAX]) cases.push([{ ...base, clip }, [x, 1, len, 0x7f102030]]);
      for (const rule of [0, 1, 2, 3, 4, 9, 12]) for (const alpha of [0, 0.25, 1]) cases.push([{ ...base, composite: [rule, alpha] }, [1, 2, 4, 0xc0102030 | 0]]);
      for (const xor of [0, -1, 0x00ff00ff]) cases.push([{ ...base, xor }, [0, 3, W, 0x0f0f0f0f]]);
      cases.push([{ ...base, xor: 5, xorCls: ownRgb }, [0, 0, 3, 1]], [{ ...base, xor: 5, xorCls: plainColor }, [0, 0, 3, 1]]);
      cases.push([{ ...base, clipCls: subRect }, [1, 1, 3, 2]], [{ ...base, buf: base.buf!.slice(0, W * H - 2) }, [3, H - 1, 4, 9]], [{ ...base, width: INT_MAX }, [1, 2, 3, 4]], [{ ...base, width: -W }, [1, 2, 3, 4]]);
      cases.push([{ ...base, buf: null }, [1, 1, 2, 3]], [{ ...base, area: null }, [1, 1, 2, 3]], [{ ...base, composite: null }, [1, 1, 2, 3]], [{ ...base, clip: null }, [1, 1, 2, 3]], [{ ...base, area: [0, 0, 100, 100] }, [1, 1, 2, 3]]);
      const wrong: string[] = [];
      cases.forEach(([s, args], i) => {
        const out = both('d', s, args, i % 9 === 0 ? 2 : undefined);
        if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`case ${i} (${args.join(', ')}): TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
      });
      expect(wrong.slice(0, 6), `${wrong.length} of ${cases.length} differ`).toEqual([]);
    }));

    it('finishes the plain cases in C with no exit, and leaves to TypeScript what its twin declines or does another way', () => withVerify('library', () => {
      setUp();
      // each warmed (resolved, quickened) first
      both('d', base, [0, 0, 1, 1]);
      both('held', base, [0, 0, 1, 1]);
      const done: [string, Spec, number[]][] = [
        ['SRC_OVER', base, [1, 1, 4, 0x80ff0000 | 0]],
        ['SRC', { ...base, composite: [2, 0.5] }, [0, 0, W, 0x11223344]],
        ['CLEAR', { ...base, composite: [1, 1] }, [2, 3, 3, 5]],
        ['XOR', { ...base, xor: 0x00ffff00 }, [0, 2, 5, 7]],
        ['clipped to nothing', base, [W + 3, 0, 4, 1]],
        ['a negative length', base, [1, 1, -4, 1]],
        ['an abstract graphics class itself', { ...base, cls: GB }, [1, 1, 2, 1]],
        ['a dirty area at INT_MIN', { ...base, area: [INT_MIN, INT_MIN, INT_MIN, INT_MIN] }, [1, 1, 2, 1]],
      ];
      for (const [label, s, args] of done) expect(leaves('d', s, args), label).toBe(false);
      // the caller holding the dirty area's monitor itself: free for it
      expect(leaves('held', base, [1, 1, 2, 3]), 'held by the caller').toBe(false);
      const left: [string, Spec, number[]][] = [
        ['another rule', { ...base, composite: [9, 1] }, [1, 1, 2, 3]],
        ['a Color overriding getRGB', { ...base, xor: 5, xorCls: ownRgb }, [1, 1, 2, 3]],
        ['a Color subclass', { ...base, xor: 5, xorCls: plainColor }, [1, 1, 2, 3]],
        ['a Rectangle subclass', { ...base, clipCls: subRect }, [1, 1, 2, 3]],
        ['a short back buffer', { ...base, buf: base.buf!.slice(0, W * H - 2) }, [3, H - 1, 4, 9]],
        ['no back buffer', { ...base, buf: null }, [1, 1, 2, 3]],
        ['no clip', { ...base, clip: null }, [1, 1, 2, 3]],
        ['no composite', { ...base, composite: null }, [1, 1, 2, 3]],
      ];
      for (const [label, s, args] of left) expect(leaves('d', s, args), label).toBe(true);
    }));

    it('fillRect: pixels, dirty area and outcomes equal in both modes over seeded rectangles, origins, clips, foregrounds and composites; finished in C', () => withVerify('library', () => {
      setUp();
      const nm = nJvm.loader.loadBoot(GB)!.methods.get('fillRect(IIII)V')!;
      expect(U32[(methodRecordAt(nm.id) + METHOD_C_CALL) >>> 2]).toBe(C_CALL_FILL_RECT);
      both('f', { ...base, fg: 1 }, [0, 0, 1, 1]);
      const before = { ...cCallCounts().get('fill_rect')! };
      const wrong: string[] = [];
      const edge = [0, 1, -1, 2, INT_MIN, INT_MAX, INT_MIN + 1, INT_MAX - 1, W, H, -W];
      let thrown = 0, drawn = 0, endless = 0;
      for (let i = 0; i < 400; i++) {
        const r = rng(0xf177 + i);
        const width = 1 + (r() % 12), height = 1 + (r() % 6);
        const pick = <T,>(xs: readonly T[]): T => xs[r() % xs.length]!;
        const near = (lo: number, hi: number): number => lo + (r() % (hi - lo + 1));
        const s: Spec = {
          cls: 'java/awt/BDGraphics',
          width: r() % 40 === 0 ? pick([0, -width, INT_MAX]) : width,
          buf: r() % 30 === 0 ? null : Array.from({ length: width * height - (r() % 10 === 0 ? 1 + (r() % 4) : 0) }, () => pixel(r)),
          clip: r() % 40 === 0 ? null : r() % 12 === 0 ? [pick(edge), near(-5, 5), pick(edge), pick(edge)] : r() % 3 !== 0 ? [0, 0, width, height] : [near(-3, width - 1), near(-2, height - 1), near(1, width + 5), near(1, height + 4)],
          clipCls: r() % 30 === 0 ? subRect : undefined,
          area: r() % 40 === 0 ? null : r() % 2 === 0 ? [INT_MAX, INT_MAX, -1, -1] : [near(0, 10), near(0, 3), near(0, 50), near(0, 8)],
          composite: r() % 40 === 0 ? null : [pick([1, 2, 3, 3, 3, 2, near(0, 12)]), pick([1, 0.5, Math.fround((r() % 1000) / 999), 0, Math.fround(0.3)])],
          xor: r() % 8 === 0 ? (r() | 0) : null,
          fg: r() % 40 === 0 ? null : pixel(r),
          fgCls: pick([undefined, undefined, undefined, plainColor, ownRgb]),
          origin: r() % 3 === 0 ? [near(-3, 3), near(-2, 2)] : r() % 25 === 0 ? [pick(edge), pick(edge)] : undefined,
        };
        const args = [
          r() % 12 === 0 ? pick(edge) : near(-2, width - 1), r() % 12 === 0 ? pick(edge) : near(-1, height - 1),
          r() % 10 === 0 ? pick(edge) : near(0, width + 3), r() % 10 === 0 ? pick(edge) : near(0, height + 2),
        ];
        // every rectangle that ends does so in far fewer instructions than this budget
        const out = both('f', s, args, i % 10 === 0 ? 1 + (i % 7) : undefined, 1e6);
        // a row loop with no end (a height past an int's range) stops at the budget in both, at whichever instruction
        if ((out.ts as { out: Outcome }).out.kind === 'budget') endless++;
        for (const o of [out.ts, out.c] as { out: Outcome }[]) if (o.out.kind === 'budget') o.out = { kind: 'budget' } as Outcome;
        if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`case ${i} (${args.join(', ')}) ${JSON.stringify(s)}: TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
        if ((out.ts as { out: Outcome }).out.kind === 'throw') thrown++;
        const after = (out.ts as { state: { buf: number[] | null } }).state.buf;
        if (after !== null && s.buf !== null && after.some((v, k) => v !== s.buf![k])) drawn++;
      }
      expect(wrong.slice(0, 4), `${wrong.length} differ`).toEqual([]);
      expect(thrown).toBeGreaterThan(3);
      expect(drawn).toBeGreaterThan(80);
      // the one seeded rectangle whose row loop has no end; any more would be ones the budget cut short
      expect(endless).toBe(1);
      // most finished in C (a Color subclass that keeps Color's getRGB included); the rest ran the method's bytecode
      const after = cCallCounts().get('fill_rect')!;
      expect(after.done - before.done).toBeGreaterThan(200);
      expect(after.bytecode - before.bytecode).toBeGreaterThan(30);
    }));

    it('a dirty area whose monitor another thread holds: left to TypeScript, the pixels and the area the same in both modes', () => withVerify('library', () => {
      setUp();
      const args = [1, 2, 4, 0x80204060 | 0];
      const states: unknown[] = [];
      for (const [jvm, run] of [
        [tsJvm, (g: number) => runTs(pair.ts.methods.get('d' + DESC)!, [g, ...args])],
        [nJvm, (g: number) => {
          const exits: number[] = [];
          try {
            // a thread of its own: this one is left waiting for the monitor
            executeMethodNative(nJvm, native, pair.nat.methods.get('d' + DESC)!, [g, ...args], { observe: (e) => exits.push(e) });
          } finally {
            expect(exits).toContain(EXIT_CALL);
          }
        }],
      ] as const) {
        const k = keepAlive(jvm);
        const o = build(jvm, k.keep, base);
        const other = new JThread(nextId++, null);
        expect(jvm.threads.monitorEnter(other, o.area!)).toBe(true);
        const was = cCallCounts().get('draw_span')!;
        let blocked = false;
        try {
          run(o.g);
        } catch (e) {
          blocked = /wait|blocked/.test((e as Error).message);
          if (!blocked) throw e;
        }
        if (jvm === nJvm) expect(cCallCounts().get('draw_span')!.done - was.done).toBe(0);
        states.push({ blocked, state: stateOf(jvm, o), owner: monitorOf(o.area!)?.owner === other });
        // the monitor stays the other thread's: the objects are let go with it
        k.release();
      }
      expect(states[1]).toEqual(states[0]);
    }));
  });

  describe('drawImageN(image, dx, dy, dw, dh, sx, sy, sw, sh, flipX, flipY, bg, observer)', () => {
    beforeAll(bootLibraryPair, 120_000);

    const GB = 'java/awt/BDGraphicsBase';
    const KEY = 'drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z';
    const DIRTY_F: Const = ['field', GB, 'dirty', 'Ljava/awt/Area;'];
    const DESC = `(L${GB};Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z`;
    /** The image of one case: its class (BDImage, BDImageConsumer or a subclass), size, pixels and status. */
    interface Img {
      readonly cls: string;
      readonly width: number;
      readonly height: number;
      /** The pixels; null for none, 'buf' for the graphics object's own back buffer. */
      readonly pixels: readonly number[] | null | 'buf';
      readonly status?: number;
    }
    /** A graphics object's state and its image for one case, built afresh in each Jvm. */
    interface Spec {
      readonly cls: string;
      readonly width: number;
      readonly buf: readonly number[] | null;
      readonly origin: readonly [number, number];
      readonly clip: readonly [number, number, number, number] | null;
      readonly area: readonly [number, number, number, number] | null;
      readonly composite: readonly [rule: number, alpha: number] | null;
      readonly xor: number | null;
      readonly img: Img | null;
      readonly bg?: number;
    }
    let pair: Pair;
    /** A subclass of BDImage: the twin takes only BDImage and BDImageConsumer themselves. */
    let subImage: string;
    const IMAGE = 'java/awt/BDImage', CONSUMER = 'java/awt/BDImageConsumer';

    /** The callers, of a class with the class library's magic access, and the image subclass. */
    function setUp(): void {
      if (pair !== undefined) return;
      for (const name of ['java/awt/BDGraphics', 'java/awt/Area', 'java/awt/AlphaComposite', 'java/awt/Color', IMAGE, CONSUMER, GB]) {
        expect(tsJvm.loader.loadBoot(name), name).not.toBeNull();
        expect(nJvm.loader.loadBoot(name), name).not.toBeNull();
      }
      subImage = modeName('CImageSub');
      defineBoth([], subImage, [], IMAGE);
      // drawImageN is protected: the caller has the class library's magic access
      const call: Code = [ALOAD, 0, ALOAD, 1, ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].flatMap((i) => [ILOAD, i]), ALOAD, 12, ALOAD, 13, INVOKEVIRTUAL, { c: m(GB, 'drawImageN', KEY.slice('drawImageN'.length)) }];
      pair = defineBoth([
        { name: 'd', desc: DESC, maxLocals: 14, maxStack: 14, code: [...call, IRETURN] },
        // the same call with the dirty area's monitor taken by the caller around it
        { name: 'held', desc: DESC, maxLocals: 14, maxStack: 15, code: [
          ALOAD, 0, GETFIELD, { c: DIRTY_F }, MONITORENTER, ...call, ALOAD, 0, GETFIELD, { c: DIRTY_F }, MONITOREXIT, IRETURN,
        ] },
      ], modeName('CImage'), [], 'sun/reflect/MagicAccessorImpl');
    }

    /** The objects of `s` in `jvm`, kept by `keep`: the graphics object, the image, the back buffer and the dirty area. */
    function build(jvm: Jvm, keep: <T>(v: T) => T, s: Spec): { g: number; img: number | null; bg: number | null; buf: number | null; src: number | null; area: number | null } {
      const obj = (cls: string, fields: readonly [string, string, JValue][]): number => {
        const o = keep(jvm.heap.newObject(jvm.loader.loadBoot(cls)!));
        for (const [name, desc, v] of fields) jvm.setField(o, name, desc, v);
        return o;
      };
      const intArray = (xs: readonly number[]): number => {
        const a = keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), xs.length));
        ints(a).set(xs);
        return a;
      };
      const buf = s.buf === null ? null : intArray(s.buf);
      const clip = s.clip === null ? null : obj('java/awt/Rectangle', [['x', 'I', s.clip[0]], ['y', 'I', s.clip[1]], ['width', 'I', s.clip[2]], ['height', 'I', s.clip[3]]]);
      const area = s.area === null ? null : obj('java/awt/Area', [['x0', 'I', s.area[0]], ['y0', 'I', s.area[1]], ['x1', 'I', s.area[2]], ['y1', 'I', s.area[3]]]);
      const comp = s.composite === null ? null : obj('java/awt/AlphaComposite', [['rule', 'I', s.composite[0]], ['extraAlpha', 'F', s.composite[1]]]);
      const xor = s.xor === null ? null : obj('java/awt/Color', [['value', 'I', s.xor]]);
      const g = obj(s.cls, [
        ['width', 'I', s.width], ['backBuffer', '[I', buf], ['actualClip', 'Ljava/awt/Rectangle;', clip], ['dirty', 'Ljava/awt/Area;', area],
        ['composite', 'Ljava/awt/AlphaComposite;', comp], ['xorColor', 'Ljava/awt/Color;', xor], ['originX', 'I', s.origin[0]], ['originY', 'I', s.origin[1]],
      ]);
      let img: number | null = null, src: number | null = null;
      if (s.img !== null) {
        const i = s.img;
        src = i.pixels === null ? null : i.pixels === 'buf' ? buf : intArray(i.pixels);
        img = obj(i.cls, [['width', 'I', i.width], ['height', 'I', i.height], ['backBuffer', '[I', src], ...(i.status === undefined || i.cls !== CONSUMER ? [] : [['status', 'I', i.status] as [string, string, JValue]])]);
      }
      const bg = s.bg === undefined ? null : obj('java/awt/Color', [['value', 'I', s.bg]]);
      return { g, img, bg, buf, src, area };
    }

    /** The back buffer's pixels, the image's and the dirty area's four ints. */
    function stateOf(jvm: Jvm, o: { buf: number | null; src: number | null; area: number | null }): unknown {
      return {
        buf: o.buf === null ? null : [...ints(o.buf)],
        src: o.src === null ? null : [...ints(o.src)],
        area: o.area === null ? null : ['x0', 'y0', 'x1', 'y1'].map((f) => jvm.getField(o.area!, f, 'I')),
      };
    }

    const argsOf = (o: { g: number; img: number | null; bg: number | null }, a: readonly number[]): JValue[] => [o.g, o.img, ...a, o.bg, null];

    /** Runs `name` on `s` and `a` (dx to flipY) in both modes (natively in slices of `slice` too): outcomes and states. */
    function both(name: string, s: Spec, a: readonly number[], slice?: number): { ts: unknown; c: unknown } {
      const tk = keepAlive(tsJvm), nk = keepAlive(nJvm);
      try {
        const x = build(tsJvm, tk.keep, s);
        const tx = runTs(pair.ts.methods.get(name + DESC)!, argsOf(x, a));
        const y = build(nJvm, nk.keep, s);
        const ny = runNative(pair.nat.methods.get(name + DESC)!, argsOf(y, a), 1e9, slice);
        const strip = (o: Outcome): Outcome => (o.kind === 'value' ? { kind: 'value', value: o.value } : o);
        return { ts: { out: strip(tx), state: stateOf(tsJvm, x) }, c: { out: strip(ny), state: stateOf(nJvm, y) } };
      } finally {
        tk.release();
        nk.release();
      }
    }

    /** The C call's answers in a native run of `name` on a fresh `s`: done and left, and whether the run made an EXIT_CALL. */
    function callsIn(name: string, s: Spec, a: readonly number[]): { done: number; left: number; exit: boolean } {
      const nk = keepAlive(nJvm);
      try {
        const y = build(nJvm, nk.keep, s);
        const was = cCallCounts().get('draw_image')!;
        const exit = exitsOf(pair.nat.methods.get(name + DESC)!, argsOf(y, a)).includes(EXIT_CALL);
        const now = cCallCounts().get('draw_image')!;
        return { done: now.done - was.done, left: now.left - was.left, exit };
      } finally {
        nk.release();
      }
    }

    const W = 9, H = 6;
    const pixel = (r: () => number): number => {
      const a = [0, 255, r() % 256][r() % 3]!;
      return ((a << 24) | (r() & 0xffffff)) | 0;
    };
    const seq = (n: number, k: number): number[] => Array.from({ length: n }, (_, i) => ((i * 0x01030507 + k) ^ 0x80402010) | 0);
    const IW = 4, IH = 3;
    const image: Img = { cls: CONSUMER, width: IW, height: IH, pixels: seq(IW * IH, 0x55).map((v, i) => (i % 3 === 0 ? v | 0xff000000 : v)), status: 32 | 2 };
    const base: Spec = {
      cls: 'java/awt/BDGraphics', width: W, buf: seq(W * H, 7), origin: [0, 0], clip: [0, 0, W, H], area: [INT_MAX, INT_MAX, -1, -1],
      composite: [3, 1], xor: null, img: image,
    };
    /** dx, dy, dw, dh, sx, sy, sw, sh, flipX, flipY: the image drawn whole at (x, y). */
    const at = (x: number, y: number, flipX = 0, flipY = 0): number[] => [x, y, -1, -1, 0, 0, -1, -1, flipX, flipY];

    it('the class library\'s drawImageN gets the call number once its classes are linked', () => withVerify('library', () => {
      setUp();
      const nm = nJvm.loader.loadBoot(GB)!.methods.get(KEY)!;
      expect(U32[(methodRecordAt(nm.id) + METHOD_C_CALL) >>> 2]).toBe(C_CALL_DRAW_IMAGE);
    }));

    it('pixels, dirty area, image and results equal in both modes over seeded images, places, sizes, clips, flips and composites', () => withVerify('library', () => {
      setUp();
      const before = cCallCounts().get('draw_image')!;
      const wrong: string[] = [];
      let thrown = 0, drawn = 0;
      for (let i = 0; i < 300; i++) {
        const r = rng(0x1a6e + i);
        const pick = <T,>(xs: readonly T[]): T => xs[r() % xs.length]!;
        const near = (lo: number, hi: number): number => lo + (r() % (hi - lo + 1));
        const width = 3 + (r() % 8), height = 2 + (r() % 5);
        const iw = 1 + (r() % 5), ih = 1 + (r() % 4);
        const img: Img | null = r() % 40 === 0 ? null : {
          cls: pick([IMAGE, CONSUMER, CONSUMER, CONSUMER, r() % 4 === 0 ? subImage : CONSUMER]),
          width: iw, height: ih,
          pixels: r() % 25 === 0 ? null : r() % 20 === 0 ? 'buf' : Array.from({ length: iw * ih - (r() % 10 === 0 ? 1 + (r() % 3) : 0) }, () => pixel(r)),
          status: pick([32, 32 | 3, 32, 0, 2]),
        };
        const s: Spec = {
          cls: r() % 4 === 0 ? GB : 'java/awt/BDGraphics',
          width,
          buf: r() % 30 === 0 ? null : Array.from({ length: width * height - (r() % 10 === 0 ? 1 + (r() % 4) : 0) }, () => pixel(r)),
          origin: r() % 4 === 0 ? [near(-3, 3), near(-2, 2)] : [0, 0],
          clip: r() % 40 === 0 ? null : r() % 2 === 0 ? [0, 0, width, height] : [near(-3, width), near(-2, height), near(-2, width + 4), near(-1, height + 3)],
          area: r() % 2 === 0 ? [INT_MAX, INT_MAX, -1, -1] : [near(0, 10), near(0, 3), near(0, 30), near(0, 8)],
          composite: r() % 30 === 0 ? null : [pick([2, 3, 3, 3, 2, 1, near(0, 12)]), pick([1, 0.5, Math.fround((r() % 1000) / 999), 0])],
          xor: r() % 8 === 0 ? (r() | 0) : null,
          img,
          ...(r() % 12 === 0 ? { bg: pixel(r) } : {}),
        };
        const size = (own: number): number => pick([-1, -1, -1, own, own, 0, near(1, own + 2)]);
        const dw = size(iw), dh = size(ih);
        const scaled = r() % 6 === 0;
        const a = [
          // mostly inside the back buffer
          r() % 10 < 7 ? near(0, Math.max(0, width - iw)) : near(-iw - 1, width + 1), r() % 10 < 7 ? near(0, Math.max(0, height - ih)) : near(-ih - 1, height + 1), dw, dh,
          r() % 5 === 0 ? near(-2, 2) : 0, r() % 5 === 0 ? near(-2, 2) : 0, scaled ? size(iw) : dw, scaled ? size(ih) : dh,
          r() % 2, r() % 2,
        ];
        const out = both('d', s, a, i % 10 === 0 ? 1 + (i % 7) : undefined);
        if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`case ${i} (${a.join(', ')}): TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
        if ((out.ts as { out: Outcome }).out.kind === 'throw') thrown++;
        const after = (out.ts as { state: { buf: number[] | null } }).state.buf;
        if (after !== null && s.buf !== null && after.some((v, k) => v !== s.buf![k])) drawn++;
      }
      expect(wrong.slice(0, 4), `${wrong.length} differ`).toEqual([]);
      // drawing and exceptions both occur
      expect(drawn).toBeGreaterThan(30);
      expect(thrown).toBeGreaterThan(3);
      // most calls finished in C (zero sizes and images clipped to nothing included), some left
      const after = cCallCounts().get('draw_image')!;
      expect(after.done - before.done).toBeGreaterThan(120);
      expect(after.left - before.left).toBeGreaterThan(30);
    }));

    it('edges: images partly outside the clip and the buffer, source rectangles partly outside the image, flips, INT_MIN and INT_MAX, each rule', () => withVerify('library', () => {
      setUp();
      const cases: [Spec, number[]][] = [];
      const coords = [INT_MIN, INT_MIN + 1, -IW, -1, 0, 1, W - 1, W, INT_MAX - IW, INT_MAX - 1, INT_MAX];
      for (const x of coords) for (const flip of [0, 1]) cases.push([base, at(x, 1, flip, 0)], [base, at(2, x, 0, flip)]);
      for (const origin of [[INT_MAX, 0], [0, INT_MAX], [INT_MIN, INT_MIN], [-2, -1], [3, 2]] as const) cases.push([{ ...base, origin }, at(1, 1, 1, 1)]);
      const clips: [number, number, number, number][] = [
        [2, 1, 3, 2], [INT_MAX, 0, INT_MAX, H], [INT_MIN, INT_MIN, INT_MAX, INT_MAX], [-5, -5, INT_MAX, INT_MAX], [0, 0, -1, H], [0, 0, W, 0], [0, 0, 0, 0], [3, 0, INT_MIN, H], [W - 2, H - 1, 5, 5],
      ];
      for (const clip of clips) for (const [x, y] of [[0, 0], [-2, -1], [W - 3, H - 2], [INT_MAX - 1, 0]]) for (const fy of [0, 1]) cases.push([{ ...base, clip }, at(x!, y!, fy, fy)]);
      // the source rectangle partly outside the image's pixels; sizes given, negative and zero
      for (const [sx, sy] of [[-1, 0], [0, -1], [1, 0], [0, 1], [IW, 0], [0, IH], [INT_MAX, 0], [0, INT_MIN]]) cases.push([base, [1, 1, -1, -1, sx!, sy!, -1, -1, 0, 0]]);
      for (const [dw, dh, sw, sh] of [[IW, IH, IW, IH], [IW, IH, -1, -1], [2, 2, 2, 2], [IW, IH, IW + 1, IH], [0, 1, 1, 1], [1, 1, 0, 1], [-1, 0, -1, -1], [-2, -2, -2, -2], [INT_MAX, 1, INT_MAX, 1]]) {
        cases.push([base, [1, 1, dw!, dh!, 0, 0, sw!, sh!, 0, 0]]);
      }
      for (const rule of [0, 1, 2, 3, 4, 9]) for (const alpha of [0, 0.25, 1]) cases.push([{ ...base, composite: [rule, alpha] }, at(1, 2, 1, 0)]);
      for (const xor of [0, -1, 0x00ff00ff]) cases.push([{ ...base, xor }, at(0, 3, 0, 1)]);
      // the images: BDImage, still loading, no pixels, too few, an image's own sizes odd, the graphics object's own buffer
      cases.push(
        [{ ...base, img: { ...image, cls: IMAGE } }, at(2, 2)],
        [{ ...base, img: { ...image, status: 2 } }, at(2, 2)],
        [{ ...base, img: { ...image, pixels: null } }, at(2, 2)],
        [{ ...base, img: { ...image, pixels: image.pixels !== null && image.pixels !== 'buf' ? image.pixels.slice(0, IW * IH - 1) : null } }, at(2, 2)],
        [{ ...base, img: { ...image, width: 0 } }, at(2, 2)],
        [{ ...base, img: { ...image, width: -2 } }, at(2, 2)],
        [{ ...base, img: { ...image, width: W, height: 2, pixels: 'buf' } }, at(0, 2)],
        [{ ...base, img: { ...image, width: W, height: 2, pixels: 'buf' } }, at(0, 1, 0, 1)],
        [{ ...base, img: { ...image, cls: subImage } }, at(2, 2)],
        [{ ...base, img: null }, at(2, 2)],
        [{ ...base, bg: 0x10203040 }, at(2, 2)],
        [{ ...base, buf: null }, at(2, 2)],
        [{ ...base, buf: base.buf!.slice(0, W * H - 3) }, at(W - IW, H - IH)],
        [{ ...base, area: null }, at(2, 2)],
        [{ ...base, composite: null }, at(2, 2)],
        [{ ...base, clip: null }, at(2, 2)],
        [{ ...base, width: INT_MAX }, at(1, 1)],
        [{ ...base, width: 2 }, at(1, 1)],
        [{ ...base, width: -W }, at(1, 1)],
      );
      const wrong: string[] = [];
      cases.forEach(([s, a], i) => {
        const out = both('d', s, a, i % 9 === 0 ? 2 : undefined);
        if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`case ${i} (${a.join(', ')}): TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
      });
      expect(wrong.slice(0, 4), `${wrong.length} of ${cases.length} differ`).toEqual([]);
    }));

    it('finishes the plain cases in C with no exit, and leaves to TypeScript what its twin declines or draws row by row', () => withVerify('library', () => {
      setUp();
      // each warmed (resolved, quickened) first
      both('d', base, at(0, 0));
      both('held', base, at(0, 0));
      const done: [string, Spec, number[]][] = [
        ['unscaled, SRC_OVER', base, at(1, 1)],
        ['a BDImage', { ...base, img: { ...image, cls: IMAGE } }, at(1, 1)],
        ['its own size given', base, [2, 1, IW, IH, 0, 0, IW, IH, 0, 0]],
        ['flipped both ways', base, at(1, 2, 1, 1)],
        ['SRC', { ...base, composite: [2, 0.5] }, at(0, 0, 0, 1)],
        ['XOR', { ...base, xor: 0x00ffff00 }, at(3, 1, 1, 0)],
        ['partly outside the clip', { ...base, clip: [2, 1, 3, 2] }, at(0, 0, 1, 1)],
        ['partly outside the buffer', base, at(W - 2, H - 1)],
        ['wholly outside the clip', base, at(W + 1, 0)],
        ['wholly outside, no back buffer or dirty area', { ...base, buf: null, area: null }, at(-IW - 3, 0)],
        ['a zero width', base, [1, 1, 0, -1, 0, 0, -1, -1, 0, 0]],
        ['a zero size with a background', { ...base, bg: 5 }, [1, 1, -1, -1, 0, 0, -1, 0, 0, 0]],
        ['the abstract graphics class itself', { ...base, cls: GB }, at(1, 1)],
        ['at an origin', { ...base, origin: [2, 1] }, at(1, 1)],
      ];
      for (const [label, s, a] of done) expect(callsIn('d', s, a), label).toEqual({ done: 1, left: 0, exit: false });
      // the caller holding the dirty area's monitor itself: free for it
      expect(callsIn('held', base, at(1, 1)), 'held by the caller').toEqual({ done: 1, left: 0, exit: false });
      const left: [string, Spec, number[]][] = [
        ['scaled', base, [1, 1, IW * 2, IH, 0, 0, -1, -1, 0, 0]],
        ['a background colour', { ...base, bg: 0x10203040 }, at(1, 1)],
        ['an image still loading', { ...base, img: { ...image, status: 2 } }, at(1, 1)],
        ['an image whose pixels are null', { ...base, img: { ...image, pixels: null } }, at(1, 1)],
        ['an image of another class', { ...base, img: { ...image, cls: subImage } }, at(1, 1)],
        ['no image', { ...base, img: null }, at(1, 1)],
        ['a source rectangle partly outside the image', base, [1, 1, -1, -1, 1, 0, -1, -1, 0, 0]],
        ['CLEAR', { ...base, composite: [1, 1] }, at(1, 1)],
        ['another rule', { ...base, composite: [9, 1] }, at(1, 1)],
        ['R starting at a negative column', { ...base, clip: [-3, 0, W + 3, H] }, at(-1, 1)],
        ['a short back buffer', { ...base, buf: base.buf!.slice(0, W * H - 3) }, at(W - IW, H - IH)],
        ['no back buffer', { ...base, buf: null }, at(1, 1)],
        ['no composite', { ...base, composite: null }, at(1, 1)],
        ['no clip', { ...base, clip: null }, at(1, 1)],
      ];
      for (const [label, s, a] of left) expect(callsIn('d', s, a), label).toMatchObject({ done: 0, left: 1, exit: true });
    }));

    it('a dirty area whose monitor another thread holds: left to TypeScript, the pixels and the area the same in both modes', () => withVerify('library', () => {
      setUp();
      const a = at(1, 2, 1, 0);
      const states: unknown[] = [];
      for (const [jvm, run] of [
        [tsJvm, (args: JValue[]) => runTs(pair.ts.methods.get('d' + DESC)!, args)],
        [nJvm, (args: JValue[]) => {
          const exits: number[] = [];
          try {
            // a thread of its own: this one is left waiting for the monitor
            executeMethodNative(nJvm, native, pair.nat.methods.get('d' + DESC)!, args, { observe: (e) => exits.push(e) });
          } finally {
            expect(exits).toContain(EXIT_CALL);
          }
        }],
      ] as const) {
        const k = keepAlive(jvm);
        const o = build(jvm, k.keep, base);
        const other = new JThread(nextId++, null);
        expect(jvm.threads.monitorEnter(other, o.area!)).toBe(true);
        const was = cCallCounts().get('draw_image')!;
        let blocked = false;
        try {
          run(argsOf(o, a));
        } catch (e) {
          blocked = /wait|blocked/.test((e as Error).message);
          if (!blocked) throw e;
        }
        if (jvm === nJvm) expect(cCallCounts().get('draw_image')!.done - was.done).toBe(0);
        states.push({ blocked, state: stateOf(jvm, o), owner: monitorOf(o.area!)?.owner === other });
        // the monitor stays the other thread's: the objects are let go with it
        k.release();
      }
      expect(states[1]).toEqual(states[0]);
    }));
  });

  it('a call that touches n elements takes n / 8 instructions more, and a slice of any size still ends', () => {
    // a 4000-char copy in slices of 1: it is finished whole, and the slice after it ends at once
    const pair = defineBoth([
      { name: 'big', desc: '(I)I', maxLocals: 3, maxStack: 8, code: [
        SIPUSH, ...be2(4000), NEWARRAY_, T_CHAR, ASTORE, 1, SIPUSH, ...be2(4000), NEWARRAY_, T_CHAR, ASTORE, 2,
        ALOAD, 1, ICONST_0_, ALOAD, 2, ICONST_0_, ILOAD, 0, INVOKESTATIC, { c: ARRAYCOPY }, ICONST_0_ + 1, IRETURN,
      ] },
    ], callName('CBudget'));
    const nm = pair.nat.methods.get('big(I)I')!;
    expect(sameInBothModes(pair, 'big', '(I)I', [[4000], [0]])).toEqual([{ kind: 'value', value: 1 }, { kind: 'value', value: 1 }]);
    const used = (n: number): number => (runNative(nm, [n]) as { used: number }).used;
    expect(used(4000) - used(0)).toBe(500);
    expect(used(7) - used(0)).toBe(0);
    expect(used(8) - used(0)).toBe(1);
    // with less budget left than the work: done, the budget spent, the run going on in the next slice
    for (const slice of [1, 2, 3, 7, 100]) expect(runNative(nm, [4000], 1e9, slice)).toMatchObject({ kind: 'value', value: 1 });
  });

  it('random arguments, valid and not, seeded, in both modes', () => {
    const r = rng(0xc0ca11);
    const pick = (): number => {
      const k = r() % 4;
      return k === 0 ? EDGES[r() % EDGES.length]! : k === 1 ? (r() % 24) - 4 : k === 2 ? (r() | 0) : r() % 0x20000;
    };
    const methods: AsmMethod[] = [
      { name: 'min', desc: '(II)I', maxLocals: 2, maxStack: 2, code: [ILOAD, 0, ILOAD, 1, INVOKESTATIC, { c: MIN }, IRETURN] },
      { name: 'max', desc: '(II)I', maxLocals: 2, maxStack: 2, code: [ILOAD, 0, ILOAD, 1, INVOKESTATIC, { c: MAX }, IRETURN] },
      { name: 'at', desc: '(I)I', maxLocals: 1, maxStack: 8, code: [...str(STRINGS[6]!), ILOAD, 0, INVOKEVIRTUAL, { c: CHAR_AT }, IRETURN] },
      { name: 'idx', desc: '(II)I', maxLocals: 2, maxStack: 8, code: [...str(STRINGS[6]!), ILOAD, 0, ILOAD, 1, INVOKEVIRTUAL, { c: INDEX_OF }, IRETURN] },
      { name: 'sw', desc: '(I)I', maxLocals: 1, maxStack: 12, code: [...str(STRINGS[6]!), ...str(STRINGS[1]!), ILOAD, 0, INVOKEVIRTUAL, { c: STARTS_WITH }, IRETURN] },
      {
        name: 'gc', desc: '(IIII)I', maxLocals: 5, maxStack: 12,
        code: [...str(STRINGS[6]!), ILOAD, 0, ILOAD, 1, ILOAD, 2, NEWARRAY_, T_CHAR, DUP, ASTORE, 4, ILOAD, 3, INVOKEVIRTUAL, { c: GET_CHARS }, ...hashChars(4), IRETURN],
      },
      {
        name: 'ap', desc: '(I)I', maxLocals: 1, maxStack: 14,
        code: [NEW, { c: ['class', SB] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(SB, '<init>', '(I)V') }, ...str(STRINGS[6]!), INVOKEVIRTUAL, { c: m(SB, 'append', `(Ljava/lang/String;)L${SB};`) },
          INVOKEVIRTUAL, { c: m(SB, 'toString', '()Ljava/lang/String;') }, INVOKEVIRTUAL, { c: HASH }, IRETURN],
      },
      copyMethod('copyInts', KINDS[0], KINDS[0]),
      copyMethod('copySame', KINDS[1], 'same'),
      copyMethod('copyStrings', KINDS[8], KINDS[9]),
    ];
    const pair = defineBoth(methods, callName('CRandom'));
    const random = (n: number): number[][] => Array.from({ length: 150 }, () => Array.from({ length: n }, pick));
    // small values often enough that many calls are the easy case
    const small = (n: number): number[][] => Array.from({ length: 150 }, () => Array.from({ length: n }, () => r() % 12));
    for (const [name, desc, n] of [['min', '(II)I', 2], ['max', '(II)I', 2], ['at', '(I)I', 1], ['idx', '(II)I', 2], ['sw', '(I)I', 1], ['gc', '(IIII)I', 4], ['ap', '(I)I', 1],
      ['copyInts', '(III)I', 3], ['copySame', '(III)I', 3], ['copyStrings', '(III)I', 3]] as const) {
      sameInBothModes(pair, name, desc, [...random(n), ...small(n)].map((t) => (name === 'gc' ? [t[0]!, t[1]!, Math.min(Math.abs(t[2]!), 200), t[3]!] : name === 'ap' ? [Math.min(t[0]!, 300)] : t)), [1, 7]);
    }
  });

  describe('Inflater.inflate', () => {
    beforeAll(bootLibraryPair, 120_000);

    const INF = 'java/util/zip/Inflater';
    const L_INF = `L${INF};`;
    const inf = (name: string, desc: string): Const => ['method', INF, name, desc];
    /** The callers, of a class with the class library's magic access (inflateBytes is private). */
    let callers: Pair | undefined;
    const pairOf = (): Pair => (callers ??= defineBoth([
      { name: 'mk', desc: `(Z)${L_INF}`, maxLocals: 1, maxStack: 3, code: [NEW, { c: ['class', INF] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: inf('<init>', '(Z)V') }, ARETURN] },
      { name: 'set', desc: `(${L_INF}[BII)V`, maxLocals: 4, maxStack: 4, code: [ALOAD, 0, ALOAD, 1, ILOAD, 2, ILOAD, 3, INVOKEVIRTUAL, { c: inf('setInput', '([BII)V') }, RETURN] },
      { name: 'inf', desc: `(${L_INF}[BII)I`, maxLocals: 4, maxStack: 4, code: [ALOAD, 0, ALOAD, 1, ILOAD, 2, ILOAD, 3, INVOKEVIRTUAL, { c: inf('inflate', '([BII)I') }, IRETURN] },
      { name: 'raw', desc: `(${L_INF}J[BII)I`, maxLocals: 6, maxStack: 6, code: [ALOAD, 0, LLOAD, 1, ALOAD, 3, ILOAD, 4, ILOAD, 5, INVOKESPECIAL, { c: inf('inflateBytes', '(J[BII)I') }, IRETURN] },
      ...([['adler', 'getAdler', 'I'], ['tin', 'getTotalIn', 'I'], ['tout', 'getTotalOut', 'I'], ['rem', 'getRemaining', 'I'], ['fin', 'finished', 'Z'], ['dict', 'needsDictionary', 'Z'], ['need', 'needsInput', 'Z']] as const)
        .map(([name, call, t]) => ({ name, desc: `(${L_INF})I`, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKEVIRTUAL, { c: inf(call, `()${t}`) }, IRETURN] })),
      ...(['end', 'reset'] as const).map((name) => ({ name, desc: `(${L_INF})V`, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKEVIRTUAL, { c: inf(name, '()V') }, RETURN] })),
    ], modeName('CInflate'), [], 'sun/reflect/MagicAccessorImpl'));

    /** One Jvm of the pair, driven call by call: each run's outcome, and for the C loop whether it left a call to TypeScript. */
    class Side {
      readonly kept: ReturnType<typeof keepAlive>;
      constructor(readonly c: boolean) {
        this.kept = keepAlive(c ? nJvm : tsJvm);
      }
      get jvm(): Jvm {
        return this.c ? nJvm : tsJvm;
      }
      run(name: string, desc: string, args: readonly JValue[]): { out: Outcome; left: boolean } {
        const p = pairOf();
        if (!this.c) return { out: runTs(p.ts.methods.get(name + desc)!, args), left: false };
        const exits: number[] = [];
        const o = executeMethodNative(nJvm, native, p.nat.methods.get(name + desc)!, args, { thread: nThread, budget: 1e9, observe: (e) => exits.push(e) });
        if (o.exit === 'rejected') throw new Error(`the code check rejected ${name}`);
        const out: Outcome = o.exit === EXIT_THROW_NEW || o.exit === EXIT_THROW
          ? { kind: 'throw', cls: o.exception!.cls, message: o.exception!.message, pc: o.pc }
          : o.exit === EXIT_BUDGET ? { kind: 'budget', pc: o.pc } : { kind: 'value', value: o.value };
        return { out, left: exits.includes(EXIT_CALL) };
      }
      int(name: string, o: number): number {
        const r = this.run(name, `(${L_INF})I`, [o]).out;
        if (r.kind !== 'value') throw new Error(`${name}: ${show(r)}`);
        return r.value as number;
      }
      array(data: Uint8Array | number): number {
        const n = typeof data === 'number' ? data : data.length;
        const a = this.kept.keep(this.jvm.heap.newArray(this.jvm.loader.arrayOf(this.jvm.loader.primitive('B')), n));
        if (typeof data !== 'number') bytes(a).set(data);
        return a;
      }
      make(nowrap: boolean): number {
        const r = this.run('mk', `(Z)${L_INF}`, [nowrap ? 1 : 0]).out;
        if (r.kind !== 'value') throw new Error(show(r));
        return this.kept.keep(r.value as number);
      }
      handle(o: number): bigint {
        return this.jvm.getField(this.jvm.getField(o, 'zsRef', 'Ljava/util/zip/ZStreamRef;') as number, 'address', 'J') as bigint;
      }
    }

    /** What reading one stream came to on one side: the bytes, each inflate's outcome and the state after it, and which calls were left. */
    interface Reading {
      out: number[];
      steps: unknown[];
      left: boolean[];
      end: unknown;
    }

    /**
     * Reads `z` through `given` or a new Inflater on `side`, `inChunk` bytes in and `outChunk` out at a time, as
     * InflaterInputStream does; a new Inflater is ended after (its C stream given back, as the arena's slots are few).
     */
    function read(side: Side, z: Uint8Array, nowrap: boolean, inChunk: number, outChunk: number, given?: number): Reading {
      const o = given ?? side.make(nowrap);
      const input = side.array(z);
      const output = side.array(outChunk);
      const r: Reading = { out: [], steps: [], left: [], end: null };
      let pos = 0;
      let idle = 0;
      for (let calls = 0; calls < 100_000; calls++) {
        if (side.int('need', o) !== 0 && pos < z.length) {
          const n = Math.min(inChunk, z.length - pos);
          side.run('set', `(${L_INF}[BII)V`, [o, input, pos, n]);
          pos += n;
        }
        const got = side.run('inf', `(${L_INF}[BII)I`, [o, output, 0, outChunk]);
        r.left.push(got.left);
        if (got.out.kind !== 'value') {
          r.steps.push(got.out);
          break;
        }
        const n = got.out.value as number;
        for (let i = 0; i < n; i++) r.out.push(bytes(output)[i]! & 0xff);
        // the whole state after every call while pieces are not single bytes (the state at the end otherwise)
        const state = outChunk > 1 ? ['adler', 'tin', 'tout', 'rem', 'fin', 'dict'].map((g) => side.int(g, o)) : [0, 0, 0, 0, side.int('fin', o), side.int('dict', o)];
        r.steps.push([n, ...state]);
        if (state[4] !== 0 || state[5] !== 0) break;
        // all the input given and nothing more coming out: a truncated stream, or one whose input zlib holds on to
        if (n === 0 && pos >= z.length && (side.int('need', o) !== 0 || ++idle > 2)) break;
        if (n !== 0) idle = 0;
      }
      r.end = ['adler', 'tin', 'tout', 'rem', 'fin', 'dict'].map((g) => side.int(g, o));
      if (given === undefined) side.run('end', `(${L_INF})V`, [o]);
      return r;
    }

    const u8 = (b: Uint8Array): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.length);
    const text = (n: number, seed: number): Uint8Array => {
      const r = rng(seed);
      const words = ['lantern', 'road', 'starfall', 'wanderer', 'menu', 'chapter', '\n'];
      let s = '';
      while (s.length < n) s += words[r() % words.length]! + ' ';
      return new TextEncoder().encode(s.slice(0, n));
    };
    const DATA = text(260, 0x1f1a);
    const STREAMS = (['stored', 'fixed', 'dynamic'] as const).flatMap((how) => [false, true].map((nowrap) => {
      const opts = how === 'stored' ? { level: 0 } : how === 'fixed' ? { level: 6, strategy: zlibConstants.Z_FIXED } : { level: 9 };
      return { how, nowrap, z: u8(nowrap ? deflateRawSync(DATA, opts) : deflateSync(DATA, opts)) };
    }));
    /** Calls a stream leaves to TypeScript at most when it is good: its first (which opens it), and a wrapped one's while its header is not through. */
    const leftAtMost = (nowrap: boolean, inChunk: number): number => (nowrap ? 1 : inChunk === 1 ? 2 : 1);

    it('the class library\'s inflateBytes gets the call number once its class is linked', () => withVerify('library', () => {
      pairOf();
      const nm = nJvm.loader.loadBoot(INF)!.methods.get('inflateBytes(J[BII)I')!;
      expect(U32[(methodRecordAt(nm.id) + METHOD_C_CALL) >>> 2]).toBe(C_CALL_INFLATE_BYTES);
    }));

    it('stored, fixed and dynamic streams, wrapped and raw, 1, 5 or all bytes in and 1, 7 or 4,096 out: the bytes and final state of both interpreters, every call after the first finished in C', () => withVerify('library', () => {
      const before = cCallCounts().get('inflate_bytes')!;
      const ts = new Side(false), c = new Side(true);
      try {
        for (const s of STREAMS) {
          for (const inChunk of [1, 5, s.z.length]) {
            for (const outChunk of [1, 7, 4096]) {
              const what = `${s.how}, ${s.nowrap ? 'raw' : 'wrapped'}, in ${inChunk}, out ${outChunk}`;
              const a = read(ts, s.z, s.nowrap, inChunk, outChunk);
              const b = read(c, s.z, s.nowrap, inChunk, outChunk);
              expect(Buffer.from(b.out).equals(Buffer.from(DATA)), what).toBe(true);
              expect(b.out, what).toEqual(a.out);
              expect(b.end, what).toEqual(a.end);
              // call by call where the output takes whatever is ready (the TypeScript inflater decodes ahead of C)
              if (outChunk === 4096) expect(b.steps, what).toEqual(a.steps);
              // the first call opens the stream in TypeScript; every later one is C's (a wrapped stream's second too
              // while its header is not through)
              expect(b.left[0], what).toBe(true);
              expect(b.left.filter((l) => l).length, what).toBeLessThanOrEqual(leftAtMost(s.nowrap, inChunk));
              ts.kept.release();
              c.kept.release();
            }
          }
        }
      } finally {
        ts.kept.release();
        c.kept.release();
      }
      const after = cCallCounts().get('inflate_bytes')!;
      expect(after.done - before.done).toBeGreaterThan(500);
    }));

    it('a corrupt stream throws DataFormatException with zlib\'s message on both interpreters, the C call leaving it; getAdler after it agrees', () => withVerify('library', () => {
      const r = rng(0xc0bb);
      let leftAtFault = 0;
      for (let k = 0; k < 60; k++) {
        const s = STREAMS[k % STREAMS.length]!;
        const z = s.z.slice();
        if (s.how === 'stored' && !s.nowrap) z[z.length - 1] = z[z.length - 1]! ^ 0x40;
        else for (let n = 1 + (r() % 3); n > 0; n--) { const i = 2 + (r() % (z.length - 2)); z[i] = z[i]! ^ (1 << (r() % 8)); }
        const ts = new Side(false), c = new Side(true);
        try {
          // whole output: the TypeScript inflater decodes ahead, so smaller pieces could see the fault a call early
          const a = read(ts, z, s.nowrap, 64, 4096);
          const b = read(c, z, s.nowrap, 64, 4096);
          const what = `corrupt ${k} (${s.how}, ${s.nowrap ? 'raw' : 'wrapped'})`;
          const last = (x: Reading): unknown => x.steps[x.steps.length - 1];
          expect(last(b), what).toEqual(last(a));
          expect(b.end, what).toEqual(a.end);
          if ((last(b) as Outcome).kind === 'throw' && b.left.length > 1) {
            expect((last(b) as { cls: string }).cls).toBe('java/util/zip/DataFormatException');
            if (b.left[b.left.length - 1]) leftAtFault++;
          }
        } finally {
          ts.kept.release();
          c.kept.release();
        }
      }
      // the fault found by inflate in the C call is handed to TypeScript, which reports it
      expect(leftAtFault).toBeGreaterThan(10);
    }));

    it('a truncated stream and a preset dictionary end alike on both interpreters', () => withVerify('library', () => {
      for (const [z, nowrap] of [[STREAMS[5]!.z.subarray(0, 300), true], [STREAMS[4]!.z.subarray(0, 300), false], [Uint8Array.of(0x78, 0xbb, 0x12, 0x34, 0x56, 0x78, 0x03, 0x00), false]] as const) {
        const ts = new Side(false), c = new Side(true);
        try {
          for (const inChunk of [1, 5, 300]) {
            const a = read(ts, z, nowrap, inChunk, 7);
            const b = read(c, z, nowrap, inChunk, 7);
            // the bytes and the state at the end (how much one call hands out mid-stream is each inflater's own)
            expect([b.out, b.end]).toEqual([a.out, a.end]);
          }
        } finally {
          ts.kept.release();
          c.kept.release();
        }
      }
    }));

    it('reset between two streams: the second reads as a new Inflater would, finished in C after its header', () => withVerify('library', () => {
      const ts = new Side(false), c = new Side(true);
      try {
        for (const [first, second] of [[STREAMS[4]!, STREAMS[2]!], [STREAMS[5]!, STREAMS[1]!]] as const) {
          const ends: Reading[][] = [];
          for (const side of [ts, c]) {
            const o = side.make(first.nowrap);
            const one = read(side, first.z, first.nowrap, 100, 4096, o);
            side.run('reset', `(${L_INF})V`, [o]);
            const two = read(side, second.z, second.nowrap, 100, 4096, o);
            side.run('end', `(${L_INF})V`, [o]);
            ends.push([one, two]);
          }
          const [[a1, a2], [b1, b2]] = ends as [[Reading, Reading], [Reading, Reading]];
          expect([b1.out, b1.end, b2.out, b2.end]).toEqual([a1.out, a1.end, a2.out, a2.end]);
          expect(Buffer.from(b2.out).equals(Buffer.from(DATA))).toBe(true);
          // after the reset, a wrapped stream's first call (its header) is TypeScript's, a raw one's is C's
          expect(b2.left.filter((l) => l).length).toBe(second.nowrap ? 0 : 1);
        }
      } finally {
        ts.kept.release();
        c.kept.release();
      }
    }));

    it('two Inflaters interleaved each read their own stream in C', () => withVerify('library', () => {
      const c = new Side(true);
      try {
        const [x, y] = [STREAMS[4]!, STREAMS[3]!];
        const ox = c.make(x.nowrap), oy = c.make(y.nowrap);
        const ix = c.array(x.z), iy = c.array(y.z), out = c.array(64);
        c.run('set', `(${L_INF}[BII)V`, [ox, ix, 0, x.z.length]);
        c.run('set', `(${L_INF}[BII)V`, [oy, iy, 0, y.z.length]);
        const got: number[][] = [[], []];
        const left = [0, 0];
        for (let turn = 0; turn < 200; turn++) {
          const k = turn % 2;
          const o = k === 0 ? ox : oy;
          if (c.int('fin', o) !== 0) continue;
          const r = c.run('inf', `(${L_INF}[BII)I`, [o, out, 0, 64]);
          if (r.left) left[k]!++;
          for (let i = 0; i < (r.out as { value: number }).value; i++) got[k]!.push(bytes(out)[i]! & 0xff);
        }
        expect(Buffer.from(got[0]!).equals(Buffer.from(DATA))).toBe(true);
        expect(Buffer.from(got[1]!).equals(Buffer.from(DATA))).toBe(true);
        expect(left).toEqual([1, 1]);
      } finally {
        c.kept.release();
      }
    }));

    it('forged: a handle of 0, one never given out, a stale one after end, and an off or len outside buf are left to TypeScript', () => withVerify('library', () => {
      const RAW = `(${L_INF}J[BII)I`;
      const c = new Side(true);
      try {
        const s = STREAMS[5]!;
        const o = c.make(true);
        const input = c.array(s.z), out = c.array(64);
        c.run('set', `(${L_INF}[BII)V`, [o, input, 0, s.z.length]);
        // the first call opens the stream; the second is C's
        expect(c.run('inf', `(${L_INF}[BII)I`, [o, out, 0, 64]).left).toBe(true);
        expect(c.run('inf', `(${L_INF}[BII)I`, [o, out, 0, 64]).left).toBe(false);
        const h = c.handle(o);
        expect(c.run('raw', RAW, [o, h, out, 0, 64]).left).toBe(false);
        // another Inflater's object with this one's handle, and handles that name no stream
        const other = c.make(true);
        c.run('set', `(${L_INF}[BII)V`, [other, input, 0, s.z.length]);
        for (const [what, recv, handle] of [['another receiver', other, h], ['0', o, 0n], ['never given out', o, h + 2n], ['another high word', o, h | (1n << 40n)]] as const) {
          expect(c.run('raw', RAW, [recv, handle, out, 0, 64]).left, what).toBe(true);
        }
        // off and len outside buf (set as reflection could): TypeScript's InternalError
        for (const [off, len] of [[s.z.length, 1], [-1, 2], [0, s.z.length + 1], [INT_MAX, INT_MAX]] as const) {
          nJvm.setField(o, 'off', 'I', off);
          nJvm.setField(o, 'len', 'I', len);
          const r = c.run('raw', RAW, [o, h, out, 0, 64]);
          expect(r.left, `off ${off}, len ${len}`).toBe(true);
          expect(r.out.kind === 'throw' ? r.out.cls : '', `off ${off}, len ${len}`).toBe('java/lang/InternalError');
        }
        // an output range outside the array: TypeScript's ArrayIndexOutOfBoundsException
        nJvm.setField(o, 'off', 'I', 0);
        nJvm.setField(o, 'len', 'I', 0);
        const oob = c.run('raw', RAW, [o, h, out, 60, 5]);
        expect([oob.left, oob.out.kind === 'throw' ? oob.out.cls : '']).toEqual([true, 'java/lang/ArrayIndexOutOfBoundsException']);
        // after end, the handle is stale: the call is TypeScript's
        c.run('end', `(${L_INF})V`, [o]);
        expect(c.run('raw', RAW, [o, h, out, 0, 64]).left).toBe(true);
        c.run('end', `(${L_INF})V`, [o]);
        c.run('end', `(${L_INF})V`, [other]);
      } finally {
        c.kept.release();
      }
    }));
  });

  it('a method of a class another loader defines, with the name and descriptor of one the loop finishes, is never given the C form', () => {
    const boot = nJvm.loader.loadBoot('java/lang/System')!.methods.get('arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V')!;
    expect(U32[(methodRecordAt(boot.id) + METHOD_C_CALL) >>> 2]).toBe(C_CALL_ARRAYCOPY);
    // a loader object of its own, whose name space has java/lang/Object already
    const loaderObj = nJvm.heap.newObject(nJvm.loader.loadBoot('java/lang/Object')!);
    keepAlive(nJvm).keep(loaderObj);
    (nJvm.loader as unknown as { record(l: number, n: string, c: JClass): void }).record(loaderObj, 'java/lang/Object', nJvm.loader.loadBoot('java/lang/Object')!);
    const bytes = assembleClass('java/lang/System', [
      { name: 'arraycopy', desc: '(Ljava/lang/Object;ILjava/lang/Object;II)V' },
      { name: 'charAt', desc: '(I)C', access: 0x0001, maxLocals: 2, maxStack: 1, code: [ICONST_0_, IRETURN] },
    ]);
    const cls = nJvm.loader.define('java/lang/System', bytes, loaderObj, null);
    expect(cls.loader).toBe(loaderObj);
    for (const method of cls.methods.values()) expect(U32[(methodRecordAt(method.id) + METHOD_C_CALL) >>> 2], method.name).toBe(0);
  });

  describe('the class library\'s small routines: tableSizeFor, the manifest\'s strings, normalize, parseInt, BigInteger, b2iBig, SHA-1', () => {
    beforeAll(bootLibraryPair, 120_000);

    const IALOAD_ = 0x2e, BALOAD_ = 0x33, IASTORE_ = 0x4f, BASTORE_ = 0x54, ARRAYLENGTH_ = 0xbe, IF_ICMPGE_ = 0xa2, IXOR_ = 0x82;
    const T_INT = 10, T_BYTE = 8, ISTORE_ = 0x36;
    const HASHMAP = 'java/util/HashMap', BIG = 'java/math/BigInteger', BAA = 'sun/security/provider/ByteArrayAccess', SHA_ = 'sun/security/provider/SHA';
    const TABLE_SIZE_FOR = m(HASHMAP, 'tableSizeFor', '(I)I');
    const LOWER_HASH = m('sun/misc/ASCIICaseInsensitiveComparator', 'lowerCaseHashCode', '(Ljava/lang/String;)I');
    const IS_VALID = m('java/util/jar/Attributes$Name', 'isValid', '(Ljava/lang/String;)Z');
    const NORMALIZE = m('java/io/FileSystem', 'normalize', '(Ljava/lang/String;)Ljava/lang/String;');
    const PARSE_INT = m('java/lang/Integer', 'parseInt', '(Ljava/lang/String;I)I');
    const MUL_ADD = m(BIG, 'mulAdd', '([I[IIII)I');
    const ADD_ONE = m(BIG, 'addOne', '([IIII)I');
    const DMA = m(BIG, 'destructiveMulAdd', '([III)V');
    const B2I = m(BAA, 'b2iBig', '([BI[III)V');
    const COMPRESS0 = m(SHA_, 'implCompress0', '([BI)V');

    /** `for (i = 0; i < n; i++) body`, locals i and n. */
    const loop = (i: number, n: number, body: Code): Code => {
      const inner: Code = [...body, IINC, i, 1];
      const b = bytesOf(inner);
      return [ICONST_0_, ISTORE_, i, ILOAD, i, ILOAD, n, IF_ICMPGE_, ...be2(3 + b + 3), ...inner, GOTO_, ...be2((-(4 + 3 + b)) & 0xffff)];
    };
    /** A new array of `type` (T_INT or T_BYTE), its length in local `len`, into local `a`, element i set to i * local `mul` + local `add`. */
    const filled = (type: number, len: number, a: number, i: number, mul: number, add: number): Code => [
      ILOAD, len, NEWARRAY_, type, ASTORE, a,
      ...loop(i, len, [ALOAD, a, ILOAD, i, ILOAD, i, ILOAD, mul, IMUL, ILOAD, add, IADD, type === T_INT ? IASTORE_ : BASTORE_]),
    ];
    /** h = h * 31 + a[i] over the array in local `a` (int[] or byte[]), its length into local `n`. */
    const fold = (a: number, h: number, i: number, n: number, bytes = false): Code => [
      ALOAD, a, ARRAYLENGTH_, ISTORE_, n,
      ...loop(i, n, [ILOAD, h, BIPUSH, 31, IMUL, ALOAD, a, ILOAD, i, bytes ? BALOAD_ : IALOAD_, IADD, ISTORE_, h]),
    ];

    /** Strings as char codes for the string calls: manifest names, edges of each char class, the limits on length, non-ASCII. */
    const STRING_SET: readonly (readonly number[])[] = (() => {
      const s = (t: string): number[] => [...t].map((c) => c.charCodeAt(0));
      const r = rng(0x57a1);
      const pool = s('aAzZ09_-.:/ @[`{/\\');
      const random = Array.from({ length: 12 }, (_, k) => Array.from({ length: 1 + (r() % (k < 6 ? 12 : 75)) }, () => pool[r() % pool.length]!));
      return [
        [], s('a'), s('Z'), s('Manifest-Version'), s('Created-By'), s('SHA1-Digest'), s('x_y-Z09'), s('Main Class'), s('Name:'),
        s('ABCXYZ@[`{'), [0x40], [0x5b], [0x60], [0x7b], [0x2f], [0x3a], [0xe9], [0x540d], [0xd83d, 0xde00], [0xff21], [0x0130],
        Array(70).fill(0x41), Array(71).fill(0x61), [...Array(69).fill(0x30), 0x2e], ...random,
      ];
    })();

    /** Digit strings for parseInt, and what else a number can look like. */
    const NUMBERS: readonly [readonly number[], number][] = (() => {
      const s = (t: string): number[] => [...t].map((c) => c.charCodeAt(0));
      const r = rng(0x9a75);
      const out: [number[], number][] = [];
      for (const t of ['0', '-0', '-', '', '+1', '2147483647', '-2147483648', '999999999', '-999999999', '1000000000', '000000001', '0000000001', '7', '-7', '12a', 'a12', '1 ', ' 1', '--1', '-+1', '1-']) out.push([s(t), 10]);
      out.push([[0xff11], 10], [[0x0661, 0x0662], 10], [s('ff'), 16], [s('10'), 16], [s('10'), 2], [s('10'), 36], [s('10'), 1], [s('10'), 37], [s('10'), 0], [s('-10'), 8]);
      // every radix the twin serves, at its edges: both letter cases, the int's limits, overflows, signs, leading zeros
      for (const t of ['ff', 'FF', 'fF', '7fffffff', '-7fffffff', '-80000000', '80000000', '-80000001', '+80000000', 'ffffffff', '100000000', '+1', '-1', '+', '-', '', '0000000000ff', '00000000000000000000007fffffff', 'g', 'G', '1g', 'z', '-0', '+0', 'ff ', '1_0', '0x10'])
        out.push([s(t), 16]);
      for (const t of ['2147483647', '-2147483648', '2147483648', '-2147483649', '+2147483647', '+2147483648', '0000000000000002147483647', '4294967296', '99999999999', '+1', '+-1'])
        out.push([s(t), 10]);
      for (const t of ['1111111111111111111111111111111', '-10000000000000000000000000000000', '10000000000000000000000000000000', '+1', '2', '-', '0000000000000000000000000000000000001'])
        out.push([s(t), 2]);
      for (const t of ['17777777777', '-20000000000', '20000000000', '+1', '8', '777'])
        out.push([s(t), 8]);
      for (const t of ['zik0zj', 'ZIK0ZJ', '-zik0zk', 'zik0zk', '-zik0zl', '+1', 'z', 'Z', 'zz', '{', '@', '[', '`', '/', ':'])
        out.push([s(t), 36]);
      for (const radix of [1, 37, -10, 3, 11, 35]) out.push([s('+1'), radix], [s('10'), radix]);
      out.push([s('a'), 10], [s('A'), 11], [s('b'), 11], [s('y'), 35], [s('Z'), 35], [s('-'), 36], [s(''), 36], [[0x2d, 0xff11], 16], [[0x2b, 0x0661], 10]);
      for (let k = 0; k < 40; k++) {
        const digits = Array.from({ length: 1 + (r() % 10) }, () => 0x30 + (r() % 10));
        out.push([r() % 3 === 0 ? [0x2d, ...digits] : digits, 10]);
      }
      return out;
    })();
    const PATHS: readonly (readonly number[])[] = (() => {
      const s = (t: string): number[] => [...t].map((c) => c.charCodeAt(0));
      const r = rng(0x7a75);
      const pool = s('//a.b');
      return [
        ...['', '/', '//', 'a', '/a', '/a/b', 'a/', '/a/b/', '/a//b', 'a///', '/usr/lib/x.jar', '/BDMV/JAR/00000.jar', '\\', 'a\\b', './a', '../', '/é/'].map(s),
        ...Array.from({ length: 16 }, () => Array.from({ length: 1 + (r() % 9) }, () => pool[r() % pool.length]!)),
      ];
    })();

    let made: Pair | undefined;
    /** The callers, of a class with the class library's magic access (several of the routines are private). */
    const callers = (): Pair => (made ??= defineBoth([
      { name: 'tsf', desc: '(I)I', maxLocals: 1, maxStack: 1, code: [ILOAD, 0, INVOKESTATIC, { c: TABLE_SIZE_FOR }, IRETURN] },
      ...STRING_SET.flatMap((codes, k) => [
        { name: `lh${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(codes), INVOKESTATIC, { c: LOWER_HASH }, IRETURN] },
        { name: `iv${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(codes), INVOKESTATIC, { c: IS_VALID }, IRETURN] },
      ]),
      { name: 'lhNull', desc: '()I', maxLocals: 0, maxStack: 1, code: [ACONST_NULL, INVOKESTATIC, { c: LOWER_HASH }, IRETURN] },
      { name: 'ivNull', desc: '()I', maxLocals: 0, maxStack: 1, code: [ACONST_NULL, INVOKESTATIC, { c: IS_VALID }, IRETURN] },
      // the normalized path's hash * 2, plus 1 when it is the argument itself
      ...PATHS.map((codes, k) => ({
        name: `nz${k}`, desc: '()I', maxLocals: 2, maxStack: 8,
        code: [
          ...str(codes), ASTORE, 0, GETSTATIC, { c: ['field', 'java/io/File', 'fs', 'Ljava/io/FileSystem;'] }, ALOAD, 0, INVOKEVIRTUAL, { c: NORMALIZE }, ASTORE, 1,
          ALOAD, 1, INVOKEVIRTUAL, { c: HASH }, ICONST_0_ + 2, IMUL, ALOAD, 1, ALOAD, 0, IF_ACMPNE, 0, 7, ICONST_0_ + 1, GOTO_, 0, 4, ICONST_0_, IADD, IRETURN,
        ] as Code,
      })),
      { name: 'nzNull', desc: '()I', maxLocals: 0, maxStack: 2, code: [GETSTATIC, { c: ['field', 'java/io/File', 'fs', 'Ljava/io/FileSystem;'] }, ACONST_NULL, INVOKEVIRTUAL, { c: NORMALIZE }, POP, ICONST_0_, IRETURN] },
      ...NUMBERS.map(([codes, radix], k) => ({ name: `pi${k}`, desc: '()I', maxLocals: 0, maxStack: 8, code: [...str(codes), BIPUSH, radix & 0xff, INVOKESTATIC, { c: PARSE_INT }, IRETURN] as Code })),
      { name: 'piNull', desc: '()I', maxLocals: 0, maxStack: 2, code: [ACONST_NULL, BIPUSH, 10, INVOKESTATIC, { c: PARSE_INT }, IRETURN] },
      // ma(outLen, outMul, outAdd, inLen, inMul, inAdd, offset, len, k): out's words folded, times 31, plus the carry
      { name: 'ma', desc: '(IIIIIIIII)I', maxLocals: 15, maxStack: 8, code: [
        ...filled(T_INT, 0, 9, 11, 1, 2), ...filled(T_INT, 3, 10, 11, 4, 5),
        ALOAD, 9, ALOAD, 10, ILOAD, 6, ILOAD, 7, ILOAD, 8, INVOKESTATIC, { c: MUL_ADD }, ISTORE_, 13,
        ICONST_0_, ISTORE_, 12, ...fold(9, 12, 11, 14), ILOAD, 12, BIPUSH, 31, IMUL, ILOAD, 13, IADD, IRETURN,
      ] },
      // the same with out and in one array
      { name: 'maSame', desc: '(IIIIII)I', maxLocals: 12, maxStack: 8, code: [
        ...filled(T_INT, 0, 6, 7, 1, 2), ALOAD, 6, ALOAD, 6, ILOAD, 3, ILOAD, 4, ILOAD, 5, INVOKESTATIC, { c: MUL_ADD }, ISTORE_, 9,
        ICONST_0_, ISTORE_, 8, ...fold(6, 8, 7, 10), ILOAD, 8, BIPUSH, 31, IMUL, ILOAD, 9, IADD, IRETURN,
      ] },
      { name: 'maNull', desc: '(I)I', maxLocals: 1, maxStack: 8, code: [ICONST_0_ + 2, NEWARRAY_, T_INT, ACONST_NULL, ICONST_0_, ILOAD, 0, ICONST_0_ + 3, INVOKESTATIC, { c: MUL_ADD }, IRETURN] },
      // ao(len, mul, add, offset, mlen, carry): a's words folded, times 31, plus the answer
      { name: 'ao', desc: '(IIIIII)I', maxLocals: 11, maxStack: 8, code: [
        ...filled(T_INT, 0, 6, 7, 1, 2), ALOAD, 6, ILOAD, 3, ILOAD, 4, ILOAD, 5, INVOKESTATIC, { c: ADD_ONE }, ISTORE_, 9,
        ICONST_0_, ISTORE_, 8, ...fold(6, 8, 7, 10), ILOAD, 8, BIPUSH, 31, IMUL, ILOAD, 9, IADD, IRETURN,
      ] },
      // dm(len, mul, add, y, z): x's words folded
      { name: 'dm', desc: '(IIIII)I', maxLocals: 9, maxStack: 8, code: [
        ...filled(T_INT, 0, 5, 6, 1, 2), ALOAD, 5, ILOAD, 3, ILOAD, 4, INVOKESTATIC, { c: DMA },
        ICONST_0_, ISTORE_, 7, ...fold(5, 7, 6, 8), ILOAD, 7, IRETURN,
      ] },
      // bi(inLen, mul, add, outLen, inOfs, outOfs, len): out's words folded (it starts as zeros)
      { name: 'bi', desc: '(IIIIIII)I', maxLocals: 12, maxStack: 8, code: [
        ...filled(T_BYTE, 0, 7, 8, 1, 2), ILOAD, 3, NEWARRAY_, T_INT, ASTORE, 9,
        ALOAD, 7, ILOAD, 4, ALOAD, 9, ILOAD, 5, ILOAD, 6, INVOKESTATIC, { c: B2I },
        ICONST_0_, ISTORE_, 10, ...fold(9, 10, 8, 11), ILOAD, 10, IRETURN,
      ] },
      { name: 'biNull', desc: '()V', maxLocals: 0, maxStack: 8, code: [ACONST_NULL, ICONST_0_, ICONST_0_ + 1, NEWARRAY_, T_INT, ICONST_0_, ICONST_0_ + 4, INVOKESTATIC, { c: B2I }, RETURN] },
      ...[true, false].map((iv) => ({
        // sha(mul, add, smul): a new SHA, W[0..15] = i * mul + add, the state (unless kept, the standard IV) i * smul + add,
        // one block, then the state and all of W folded
        name: iv ? 'shaIv' : 'sha', desc: '(III)I', maxLocals: 10, maxStack: 8, code: [
          NEW, { c: ['class', SHA_] }, DUP, INVOKESPECIAL, { c: m(SHA_, '<init>', '()V') }, ASTORE, 3,
          ALOAD, 3, GETFIELD, { c: ['field', SHA_, 'W', '[I'] }, ASTORE, 4,
          BIPUSH, 16, ISTORE_, 5, ...loop(6, 5, [ALOAD, 4, ILOAD, 6, ILOAD, 6, ILOAD, 0, IMUL, ILOAD, 1, IADD, IASTORE_]),
          ALOAD, 3, GETFIELD, { c: ['field', SHA_, 'state', '[I'] }, ASTORE, 7,
          ...(iv ? [] : [ICONST_0_ + 5, ISTORE_, 5, ...loop(6, 5, [ALOAD, 7, ILOAD, 6, ILOAD, 6, ILOAD, 2, IMUL, ILOAD, 1, IXOR_, IASTORE_])]),
          ALOAD, 3, BIPUSH, 64, NEWARRAY_, T_BYTE, ICONST_0_, INVOKESPECIAL, { c: COMPRESS0 },
          ICONST_0_, ISTORE_, 8, ...fold(7, 8, 6, 9), ...fold(4, 8, 6, 9), ILOAD, 8, IRETURN,
        ] as Code,
      })),
      // digest(len, mul, add): SHA-1 of len bytes i * mul + add through DigestBase, the 20 bytes folded
      { name: 'digest', desc: '(III)I', maxLocals: 9, maxStack: 8, code: [
        NEW, { c: ['class', SHA_] }, DUP, INVOKESPECIAL, { c: m(SHA_, '<init>', '()V') }, ASTORE, 3,
        ...filled(T_BYTE, 0, 4, 5, 1, 2),
        ALOAD, 3, ALOAD, 4, ICONST_0_, ILOAD, 0, INVOKEVIRTUAL, { c: m('sun/security/provider/DigestBase', 'engineUpdate', '([BII)V') },
        ALOAD, 3, INVOKEVIRTUAL, { c: m('sun/security/provider/DigestBase', 'engineDigest', '()[B') }, ASTORE, 4,
        ICONST_0_, ISTORE_, 6, ...fold(4, 6, 5, 7, true), ILOAD, 6, IRETURN,
      ] },
    ], modeName('CSmall'), [], 'sun/reflect/MagicAccessorImpl'));

    /** The C call number of a boot method of the library pair's C loop Jvm. */
    const numberOf = (cls: string, key: string): number => U32[(methodRecordAt(nJvm.loader.loadBoot(cls)!.methods.get(key)!.id) + METHOD_C_CALL) >>> 2]!;
    const counted = (name: string): CCallCount => cCallCounts().get(name)!;
    const delta = (a: CCallCount, b: CCallCount): [number, number] => [b.done - a.done, b.left - a.left];
    /** h * 31 + v over `values`, as the callers' fold computes it. */
    const foldOf = (values: Iterable<number>, h = 0): number => {
      for (const v of values) h = (Math.imul(h, 31) + v) | 0;
      return h;
    };
    const valueOf = (o: Outcome): unknown => (o.kind === 'value' ? o.value : JSON.stringify(o));

    it('each routine of the class library has its call number in the C loop\'s Jvm', () => withVerify('library', () => {
      callers();
      expect(numberOf(HASHMAP, 'tableSizeFor(I)I')).toBe(C_CALL_TABLE_SIZE_FOR);
      expect(numberOf('sun/misc/ASCIICaseInsensitiveComparator', 'lowerCaseHashCode(Ljava/lang/String;)I')).toBe(C_CALL_LOWER_CASE_HASH);
      expect(numberOf('java/util/jar/Attributes$Name', 'isValid(Ljava/lang/String;)Z')).toBe(C_CALL_NAME_IS_VALID);
      expect(numberOf('java/io/UnixFileSystem', 'normalize(Ljava/lang/String;)Ljava/lang/String;')).toBe(C_CALL_NORMALIZE);
      expect(numberOf('java/lang/Integer', 'parseInt(Ljava/lang/String;I)I')).toBe(C_CALL_PARSE_INT);
      expect(numberOf(BIG, 'mulAdd([I[IIII)I')).toBe(C_CALL_BIG_MUL_ADD);
      expect(numberOf(BIG, 'addOne([IIII)I')).toBe(C_CALL_BIG_ADD_ONE);
      expect(numberOf(BIG, 'destructiveMulAdd([III)V')).toBe(C_CALL_BIG_DESTRUCTIVE_MUL_ADD);
      expect(numberOf(BAA, 'b2iBig([BI[III)V')).toBe(C_CALL_B2I_BIG);
      expect(numberOf(SHA_, 'implCompress0([BI)V')).toBe(C_CALL_SHA_COMPRESS);
    }));

    it('HashMap.tableSizeFor: every edge, the powers of two and their neighbours, seeded values; equal, as its formula gives, with no exit', () => withVerify('library', () => {
      const r = rng(0x7a61);
      const caps = [...EDGES, ...Array.from({ length: 32 }, (_, k) => [(1 << k) - 1, 1 << k, (1 << k) + 1]).flat(), (1 << 30) + 1, (1 << 30) - 1, ...Array.from({ length: 40 }, () => randomInt(r))];
      const before = counted('table_size_for');
      const outs = sameInBothModes(callers(), 'tsf', '(I)I', caps.map((c) => [c | 0]), [1, 3]);
      const want = (cap: number): number => {
        let n = (cap - 1) | 0;
        for (const s of [1, 2, 4, 8, 16]) n |= n >>> s;
        return n < 0 ? 1 : n >= 1 << 30 ? 1 << 30 : n + 1;
      };
      expect(outs.map(valueOf)).toEqual(caps.map((c) => want(c | 0)));
      for (const c of [0, 1, 17, INT_MIN, INT_MAX, (1 << 30) + 1]) expect(callsIn(callers(), 'tsf', '(I)I', [c]), String(c)).toBe(false);
      const after = counted('table_size_for');
      expect(delta(before, after)[0]).toBeGreaterThan(0);
      expect(delta(before, after)[1]).toBe(0);
    }));

    it('lowerCaseHashCode and Attributes.Name.isValid over manifest names, char-class edges, 70 and 71 chars and seeded strings; null left', () => withVerify('library', () => {
      const lower = (c: number): number => (c >= 0x41 && c <= 0x5a ? c + 0x20 : c);
      const valid = (codes: readonly number[]): number => (codes.length >= 1 && codes.length <= 70 && codes.every((c) => /[A-Za-z0-9_-]/.test(String.fromCharCode(c))) ? 1 : 0);
      const lh = counted('lower_case_hash'), iv = counted('name_is_valid');
      STRING_SET.forEach((codes, k) => {
        const slices = k % 5 === 0 ? [1, 7] : [];
        expect(sameInBothModes(callers(), `lh${k}`, '()I', [[]], slices).map(valueOf), `lh${k}`).toEqual([foldOf(codes.map(lower))]);
        expect(sameInBothModes(callers(), `iv${k}`, '()I', [[]], slices).map(valueOf), `iv${k}`).toEqual([valid(codes)]);
        expect(callsIn(callers(), `lh${k}`, '()I', []), `lh${k}`).toBe(false);
        expect(callsIn(callers(), `iv${k}`, '()I', []), `iv${k}`).toBe(false);
      });
      for (const name of ['lhNull', 'ivNull']) {
        expect(sameInBothModes(callers(), name, '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
        expect(callsIn(callers(), name, '()I', []), name).toBe(true);
      }
      expect(delta(lh, counted('lower_case_hash'))[0]).toBeGreaterThan(0);
      expect(delta(iv, counted('name_is_valid'))[0]).toBeGreaterThan(0);
    }));

    it('UnixFileSystem.normalize: a path needing no change answers itself with no exit; a doubled or trailing \'/\' and null are left, the same in both modes', () => withVerify('library', () => {
      const before = counted('normalize');
      PATHS.forEach((codes, k) => {
        const text = String.fromCharCode(...codes);
        const unchanged = !text.includes('//') && !text.endsWith('/');
        const out = sameInBothModes(callers(), `nz${k}`, '()I', [[]], k % 4 === 0 ? [1, 7] : [])[0]!;
        // the answer is the argument itself exactly when nothing changes
        if (unchanged) expect(out, text).toEqual({ kind: 'value', value: (Math.imul(foldOf(codes), 2) + 1) | 0 });
        expect(callsIn(callers(), `nz${k}`, '()I', []), text).toBe(!unchanged);
      });
      expect(sameInBothModes(callers(), 'nzNull', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
      expect(callsIn(callers(), 'nzNull', '()I', [])).toBe(true);
      expect(delta(before, counted('normalize'))[0]).toBeGreaterThan(0);
    }));

    /**
     * What TypeScript's parseInt intrinsic serves, written out on its own: radix 2 to 36, an optional '-' or '+' then
     * one or more ASCII digits of the radix, a value from Integer.MIN_VALUE to MAX_VALUE; null for what it declines.
     */
    const twinParseInt = (codes: readonly number[], radix: number): number | null => {
      if (radix < 2 || radix > 36 || codes.length === 0) return null;
      const sign = codes[0] === 0x2d ? -1 : codes[0] === 0x2b ? 1 : 0;
      const digits = sign === 0 ? codes : codes.slice(1);
      if (digits.length === 0) return null;
      let value = 0n;
      for (const c of digits) {
        const d = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x7a ? c - 0x57 : c >= 0x41 && c <= 0x5a ? c - 0x37 : 99;
        if (d >= radix) return null;
        value = value * BigInt(radix) + BigInt(d);
      }
      const v = sign === -1 ? -value : value;
      return v < -2147483648n || v > 2147483647n ? null : Number(v);
    };

    it('Integer.parseInt: every radix 2 to 36 with an optional sign, both letter cases and the int\'s limits finished in C; empty strings, lone signs, other chars, overflows, other radixes and null left, values and exceptions equal', () => withVerify('library', () => {
      const before = counted('parse_int');
      NUMBERS.forEach(([codes, radix], k) => {
        const text = String.fromCharCode(...codes);
        const out = sameInBothModes(callers(), `pi${k}`, '()I', [[]], k % 6 === 0 ? [1, 7] : [])[0]!;
        const served = twinParseInt(codes, radix);
        if (served !== null) expect(out, `${text} (radix ${radix})`).toEqual({ kind: 'value', value: served });
        else if (radix >= 2 && radix <= 36 && codes.every((c) => c < 128)) expect(out, `${text} (radix ${radix})`).toMatchObject({ kind: 'throw', cls: 'java/lang/NumberFormatException' });
        expect(callsIn(callers(), `pi${k}`, '()I', []), `${text} (radix ${radix})`).toBe(served === null);
      });
      expect(sameInBothModes(callers(), 'piNull', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NumberFormatException' });
      expect(callsIn(callers(), 'piNull', '()I', [])).toBe(true);
      expect(delta(before, counted('parse_int'))[0]).toBeGreaterThan(0);
    }));

    it('BigInteger.mulAdd: zero length, carries through every word, offsets at both ends, out and in one array, seeded words; out of range and null left', () => withVerify('library', () => {
      const before = counted('big_mul_add');
      const r = rng(0xb16a);
      const tuples: number[][] = [];
      // (outLen, outMul, outAdd, inLen, inMul, inAdd, offset, len, k)
      for (const [on, inn] of [[1, 1], [3, 2], [5, 5], [8, 3]] as const) {
        for (let offset = -1; offset <= on; offset++) {
          for (const len of [-1, 0, 1, inn, inn + 1, on - offset, on - offset + 1]) {
            tuples.push([on, 0, -1, inn, 0, -1, offset, len, -1]);
            tuples.push([on, 7, 3, inn, -5, 11, offset, len, 0x12345]);
          }
        }
      }
      for (let i = 0; i < 40; i++) {
        const on = 1 + (r() % 9), inn = 1 + (r() % 9);
        const offset = r() % on;
        tuples.push([on, randomInt(r), randomInt(r), inn, randomInt(r), randomInt(r), offset, r() % (Math.min(inn, on - offset) + 1), randomInt(r)]);
      }
      tuples.push([4, 1, 0, 4, 1, 0, INT_MAX, 1, 3], [4, 1, 0, 4, 1, 0, INT_MIN, 1, 3], [4, 1, 0, 4, 1, 0, 0, INT_MAX, 3], [4, 1, 0, 4, 1, 0, 1, INT_MIN, 3]);
      sameInBothModes(callers(), 'ma', '(IIIIIIIII)I', tuples, [3]);
      sameInBothModes(callers(), 'maSame', '(IIIIII)I', [[4, 0, -1, 0, 4, -1], [4, 3, 1, 1, 3, 7], [6, -9, 2, 2, 2, 0x10001], [3, 1, 1, 0, 4, 5]]);
      sameInBothModes(callers(), 'maNull', '(I)I', [[0], [1], [-1]]);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 0, -1, 5, 0, -1, 0, 5, -1])).toBe(false);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 0, -1, 5, 0, -1, 4, 1, -1])).toBe(false);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 1, 2, 3, 4, 5, 2, 0, 9])).toBe(false);
      expect(callsIn(callers(), 'maSame', '(IIIIII)I', [4, 3, 1, 1, 3, 7])).toBe(false);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 0, -1, 5, 0, -1, 0, 6, -1])).toBe(true);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 0, -1, 5, 0, -1, -1, 0, -1])).toBe(true);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 0, -1, 5, 0, -1, 5, 0, -1])).toBe(true);
      expect(callsIn(callers(), 'ma', '(IIIIIIIII)I', [5, 0, -1, 5, 0, -1, 1, 5, -1])).toBe(true);
      expect(callsIn(callers(), 'maNull', '(I)I', [1])).toBe(true);
      expect(delta(before, counted('big_mul_add'))[0]).toBeGreaterThan(0);
    }));

    it('BigInteger.addOne: a carry rippling out of every word, stopping inside, none; first index at both ends and outside; mlen at its edges', () => withVerify('library', () => {
      const before = counted('big_add_one');
      const r = rng(0xadd1);
      const tuples: number[][] = [];
      // (len, mul, add, offset, mlen, carry)
      for (const n of [1, 2, 5]) {
        for (let offset = -2; offset <= n + 1; offset++) {
          for (const mlen of [-1, 0, 1, n - 1, n, n + 3, INT_MAX, INT_MIN]) {
            tuples.push([n, 0, -1, offset, mlen, 1], [n, 0, -1, offset, mlen, -1], [n, 1, 5, offset, mlen, 0], [n, 0, -1, offset, mlen, 0]);
          }
        }
      }
      for (let i = 0; i < 40; i++) {
        const n = 1 + (r() % 8);
        tuples.push([n, r() % 2 === 0 ? 0 : randomInt(r), r() % 2 === 0 ? -1 : randomInt(r), (r() % (n + 2)) - 1, (r() % (n + 2)) - 1, randomInt(r)]);
      }
      tuples.push([3, 0, -1, INT_MAX, INT_MIN, 1], [3, 0, -1, INT_MIN, INT_MAX, 1]);
      sameInBothModes(callers(), 'ao', '(IIIIII)I', tuples, [2]);
      expect(callsIn(callers(), 'ao', '(IIIIII)I', [5, 0, -1, 0, 4, 1])).toBe(false);
      expect(callsIn(callers(), 'ao', '(IIIIII)I', [5, 0, -1, 4, 0, 1])).toBe(false);
      expect(callsIn(callers(), 'ao', '(IIIIII)I', [5, 1, 5, 2, 1, 0])).toBe(false);
      expect(callsIn(callers(), 'ao', '(IIIIII)I', [5, 0, -1, 5, 0, 1])).toBe(true);
      expect(callsIn(callers(), 'ao', '(IIIIII)I', [5, 0, -1, -1, 0, 1])).toBe(true);
      expect(delta(before, counted('big_add_one'))[0]).toBeGreaterThan(0);
    }));

    it('BigInteger.destructiveMulAdd: one word to many, carries through every word, y and z at their edges; an empty array left', () => withVerify('library', () => {
      const before = counted('big_destructive_mul_add');
      const r = rng(0xd3a);
      const tuples: number[][] = [];
      for (const n of [0, 1, 2, 7]) for (const [y, z] of [[0, 0], [1, 0], [0, -1], [-1, -1], [10, 7], [INT_MIN, INT_MAX]]) tuples.push([n, 0, -1, y!, z!], [n, 3, 9, y!, z!]);
      for (let i = 0; i < 30; i++) tuples.push([1 + (r() % 9), randomInt(r), randomInt(r), randomInt(r), randomInt(r)]);
      sameInBothModes(callers(), 'dm', '(IIIII)I', tuples, [2]);
      expect(callsIn(callers(), 'dm', '(IIIII)I', [4, 0, -1, -1, -1])).toBe(false);
      expect(callsIn(callers(), 'dm', '(IIIII)I', [1, 5, 6, 10, 0])).toBe(false);
      expect(callsIn(callers(), 'dm', '(IIIII)I', [0, 5, 6, 10, 0])).toBe(true);
      expect(delta(before, counted('big_destructive_mul_add'))[0]).toBeGreaterThan(0);
    }));

    it('ByteArrayAccess.b2iBig: whole words in range finished; a length not of whole words, ranges outside either array and null left', () => withVerify('library', () => {
      const before = counted('b2i_big');
      const tuples: number[][] = [];
      // (inLen, mul, add, outLen, inOfs, outOfs, len)
      for (const [inLen, outLen] of [[0, 0], [8, 2], [16, 4], [13, 5], [64, 16]] as const) {
        for (const inOfs of [-1, 0, 1, 4, inLen - 4, inLen]) {
          for (const outOfs of [-1, 0, 1, outLen - 1, outLen]) {
            for (const len of [-4, 0, 3, 4, 8, inLen - inOfs, 64]) tuples.push([inLen, 37, -3, outLen, inOfs, outOfs, len]);
          }
        }
      }
      sameInBothModes(callers(), 'bi', '(IIIIIII)I', tuples, []);
      sameInBothModes(callers(), 'bi', '(IIIIIII)I', [[64, 37, -3, 16, 0, 0, 64], [13, 1, 0x80, 5, 1, 1, 12]]);
      sameInBothModes(callers(), 'biNull', '()V', [[]]);
      expect(callsIn(callers(), 'bi', '(IIIIIII)I', [64, 37, -3, 16, 0, 0, 64])).toBe(false);
      expect(callsIn(callers(), 'bi', '(IIIIIII)I', [13, 1, 0x80, 5, 1, 1, 12])).toBe(false);
      expect(callsIn(callers(), 'bi', '(IIIIIII)I', [8, 1, 0, 2, 0, 0, 0])).toBe(false);
      expect(callsIn(callers(), 'bi', '(IIIIIII)I', [8, 1, 0, 2, 0, 0, 3])).toBe(true);
      expect(callsIn(callers(), 'bi', '(IIIIIII)I', [8, 1, 0, 2, 4, 0, 8])).toBe(true);
      expect(callsIn(callers(), 'bi', '(IIIIIII)I', [8, 1, 0, 1, 0, 0, 8])).toBe(true);
      expect(callsIn(callers(), 'biNull', '()V', [])).toBe(true);
      expect(delta(before, counted('b2i_big'))[0]).toBeGreaterThan(0);
    }));

    it('SHA.implCompress0: raw blocks over seeded words and states, the standard IV kept, the schedule left in W; finished in C with no exit', () => withVerify('library', () => {
      const before = counted('sha_compress');
      const r = rng(0x5a1);
      const tuples: number[][] = [[0, 0, 0], [0, -1, 0], [1, 0, 1], [INT_MIN, INT_MAX, -1], ...Array.from({ length: 20 }, () => [randomInt(r), randomInt(r), randomInt(r)])];
      sameInBothModes(callers(), 'sha', '(III)I', tuples, [7]);
      sameInBothModes(callers(), 'shaIv', '(III)I', tuples.slice(0, 8), [7]);
      expect(callsIn(callers(), 'sha', '(III)I', [5, 6, 7])).toBe(false);
      expect(callsIn(callers(), 'shaIv', '(III)I', [5, 6, 7])).toBe(false);
      expect(delta(before, counted('sha_compress'))).toEqual([expect.any(Number), 0]);
      expect(delta(before, counted('sha_compress'))[0]).toBeGreaterThan(0);
    }));

    it('SHA-1 digests through the provider\'s DigestBase: the FIPS 180 vector "abc" and seeded messages of every length around a block, as node computes them', () => withVerify('library', () => {
      const before = counted('sha_compress');
      const message = (len: number, mul: number, add: number): Uint8Array => Uint8Array.from({ length: len }, (_, i) => (Math.imul(i, mul) + add) & 0xff);
      const want = (len: number, mul: number, add: number): number => foldOf([...createHash('sha1').update(message(len, mul, add)).digest()].map((b) => (b << 24) >> 24));
      const tuples: number[][] = [[0, 0, 0], [3, 1, 0x61], [55, 1, 0], [56, 3, 7], [63, 5, 1], [64, 7, 2], [65, 11, 3], [119, 13, 4], [128, 1, 0], [300, 9, 9]];
      // (MessageDigest.getInstance needs java.security.Security, whose initialiser needs the runtime's natives: the
      // provider's own digest object is used, as MessageDigest's SHA-1 delegates to it)
      const outs = sameInBothModes(callers(), 'digest', '(III)I', tuples, [7]);
      expect(outs.map(valueOf)).toEqual(tuples.map(([len, mul, add]) => want(len!, mul!, add!)));
      // "abc" (FIPS 180-2, appendix A): a9993e36 4706816a ba3e2571 7850c26c 9cd0d89d
      expect(createHash('sha1').update('abc').digest('hex')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
      expect(delta(before, counted('sha_compress'))[0]).toBeGreaterThan(0);
    }));
  });

  describe('the reads of fields, streams and lists: ArrayList.get, DirectColorModel.getRGB, DataInputStream, readLine, isBackBufferClear', () => {
    beforeAll(bootLibraryPair, 120_000);

    const BALOAD_ = 0x33, BASTORE_ = 0x54, ARRAYLENGTH_ = 0xbe, IF_ICMPGE_ = 0xa2, PUTFIELD_ = 0xb5, CHECKCAST_ = 0xc0, IFNULL_ = 0xc6, ICONST_M1_ = 0x02;
    const T_BYTE = 8, ISTORE_ = 0x36;
    const AL = 'java/util/ArrayList', DCM = 'java/awt/image/DirectColorModel', CM = 'java/awt/image/ColorModel';
    const DIS = 'java/io/DataInputStream', BAIS = 'java/io/ByteArrayInputStream', FIS = 'java/util/jar/Manifest$FastInputStream', ROOT = 'java/awt/BDRootWindow';
    const GET = m(AL, 'get', '(I)Ljava/lang/Object;');
    const GET_RGB = m(DCM, 'getRGB', '(I)I');
    const READ_INT = m(DIS, 'readInt', '()I');
    const READ_USHORT = m(DIS, 'readUnsignedShort', '()I');
    const READ_LINE = m(FIS, 'readLine', '([BII)I');
    const CLEAR = m(ROOT, 'isBackBufferClear', '()Z');
    const POS_F: Const = ['field', BAIS, 'pos', 'I'];
    const READ_BUFFER_F: Const = ['field', DIS, 'readBuffer', '[B'];

    /** `for (i = 0; i < n; i++) body`, locals i and n. */
    const loop = (i: number, n: number, body: Code): Code => {
      const inner: Code = [...body, IINC, i, 1];
      const b = bytesOf(inner);
      return [ICONST_0_, ISTORE_, i, ILOAD, i, ILOAD, n, IF_ICMPGE_, ...be2(3 + b + 3), ...inner, GOTO_, ...be2((-(4 + 3 + b)) & 0xffff)];
    };
    /** A new byte[] of `len` (local), into local `a`, element i set to i * local `mul` + local `add`. */
    const filled = (len: number, a: number, i: number, mul: number, add: number): Code => [
      ILOAD, len, NEWARRAY_, T_BYTE, ASTORE, a,
      ...loop(i, len, [ALOAD, a, ILOAD, i, ILOAD, i, ILOAD, mul, IMUL, ILOAD, add, IADD, BASTORE_]),
    ];
    /** h = h * 31 + a[i] over the byte[] in local `a`, its length into local `n`. */
    const fold = (a: number, h: number, i: number, n: number): Code => [
      ALOAD, a, ARRAYLENGTH_, ISTORE_, n,
      ...loop(i, n, [ILOAD, h, BIPUSH, 31, IMUL, ALOAD, a, ILOAD, i, BALOAD_, IADD, ISTORE_, h]),
    ];
    /** Code that leaves a new byte[] of `values` on the stack. */
    const byteArray = (values: readonly number[]): Code => {
      const out: Code = [SIPUSH, ...be2(values.length), NEWARRAY_, T_BYTE];
      values.forEach((v, i) => out.push(DUP, SIPUSH, ...be2(i), BIPUSH, v & 0xff, BASTORE_));
      return out;
    };
    const text = (t: string): number[] => [...t].map((c) => c.charCodeAt(0));

    /** Lines for readLine: LF, CR LF, CR alone, none at the end, empty lines, a long line. */
    const LINES: readonly (readonly number[])[] = [
      text('abc\ndef\n'), text('a\r\nb\rc\n'), text('\n\n\n'), text('line without an end'), text('\r'), text('x\r'), text('x\r\n'),
      text('\r\r\n\r'), text(`Manifest-Version: 1.0\r\nCreated-By: x\r\n\r\nName: a/b.class\nSHA1-Digest: 0\n\n`),
      [...Array(100).fill(0x41), 0x0a, 0x42], [0x0a], [], [0x80, 0xff, 0x0d, 0x00, 0x0a, 0x7f],
    ];

    let made: Pair | undefined;
    let subList = '', subModel = '', subStream = '';
    /** The callers, of a class with the class library's magic access (readLine's class and isBackBufferClear are private), and the subclasses. */
    const callers = (): Pair => {
      if (made !== undefined) return made;
      const init = (cls: string, desc: string, loads: Code): AsmMethod => ({ name: '<init>', desc, access: 0x0001, maxLocals: 6, maxStack: 8, code: [ALOAD, 0, ...loads, INVOKESPECIAL, { c: m(cls, '<init>', desc) }, RETURN] });
      subList = modeName('CListSub');
      defineBoth([init(AL, '(I)V', [ILOAD, 1])], subList, [], AL);
      subModel = modeName('CModelSub');
      defineBoth([init(DCM, '(IIIII)V', [ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, ILOAD, 5])], subModel, [], DCM);
      subStream = modeName('CStreamSub');
      defineBoth([init(BAIS, '([BII)V', [ALOAD, 1, ILOAD, 2, ILOAD, 3])], subStream, [], BAIS);
      // al(cap, n, idx): a list of n Integers i * 7 + 1 (then a null with `withNull`), its element idx as an int, -1 for null
      const list = (cls: string, withNull: boolean): Code => [
        NEW, { c: ['class', cls] }, DUP, ILOAD, 0, INVOKESPECIAL, { c: m(cls, '<init>', '(I)V') }, ASTORE, 4,
        ...loop(5, 1, [ALOAD, 4, ILOAD, 5, BIPUSH, 7, IMUL, ICONST_0_ + 1, IADD, INVOKESTATIC, { c: m('java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;') }, INVOKEVIRTUAL, { c: m(AL, 'add', '(Ljava/lang/Object;)Z') }, POP]),
        ...(withNull ? [ALOAD, 4, ACONST_NULL, INVOKEVIRTUAL, { c: m(AL, 'add', '(Ljava/lang/Object;)Z') }, POP] as Code : []),
        ALOAD, 4, ILOAD, 2, INVOKEVIRTUAL, { c: GET }, ASTORE, 6,
        ALOAD, 6, IFNULL_, 0, 12, ALOAD, 6, CHECKCAST_, { c: ['class', 'java/lang/Integer'] }, INVOKEVIRTUAL, { c: m('java/lang/Integer', 'intValue', '()I') }, IRETURN,
        ICONST_M1_, IRETURN,
      ];
      // dcm(bits, r, g, b, a, pixel, premultiplied, sRGB): a model of the masks, its two flags set, getRGB(pixel)
      const model = (cls: string): Code => [
        NEW, { c: ['class', cls] }, DUP, ILOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: m(cls, '<init>', '(IIIII)V') }, ASTORE, 8,
        ALOAD, 8, ILOAD, 6, PUTFIELD_, { c: ['field', CM, 'isAlphaPremultiplied', 'Z'] },
        ALOAD, 8, ILOAD, 7, PUTFIELD_, { c: ['field', CM, 'is_sRGB', 'Z'] },
        ALOAD, 8, ILOAD, 5, INVOKEVIRTUAL, { c: GET_RGB }, IRETURN,
      ];
      // dis(len, mul, add, off, length, n): n reads over a ByteArrayInputStream(buf, off, length) of len bytes i * mul + add,
      // folded, then the stream's readBuffer folded, then the byte stream's pos
      const stream = (cls: string, read: Const): Code => [
        ...filled(0, 6, 7, 1, 2),
        NEW, { c: ['class', cls] }, DUP, ALOAD, 6, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: m(cls, '<init>', '([BII)V') }, ASTORE, 8,
        NEW, { c: ['class', DIS] }, DUP, ALOAD, 8, INVOKESPECIAL, { c: m(DIS, '<init>', '(Ljava/io/InputStream;)V') }, ASTORE, 9,
        ICONST_0_, ISTORE_, 10,
        ...loop(7, 5, [ILOAD, 10, BIPUSH, 31, IMUL, ALOAD, 9, INVOKEVIRTUAL, { c: read }, IADD, ISTORE_, 10]),
        ALOAD, 9, GETFIELD, { c: READ_BUFFER_F }, ASTORE, 6, ...fold(6, 10, 7, 11),
        ILOAD, 10, BIPUSH, 31, IMUL, ALOAD, 8, GETFIELD, { c: POS_F }, IADD, IRETURN,
      ];
      // rl<k>(size, blen, off, len, times): a FastInputStream of `size` over the line set's bytes, readLine(b, off, len)
      // `times` times into one b of blen, the answers folded, then b, then the stream's pos and count
      const lines = (values: readonly number[]): Code => [
        NEW, { c: ['class', FIS] }, DUP, NEW, { c: ['class', BAIS] }, DUP, ...byteArray(values), INVOKESPECIAL, { c: m(BAIS, '<init>', '([B)V') },
        ILOAD, 0, INVOKESPECIAL, { c: m(FIS, '<init>', '(Ljava/io/InputStream;I)V') }, ASTORE, 5,
        ILOAD, 1, NEWARRAY_, T_BYTE, ASTORE, 6, ICONST_0_, ISTORE_, 7,
        ...loop(8, 4, [ILOAD, 7, BIPUSH, 31, IMUL, ALOAD, 5, ALOAD, 6, ILOAD, 2, ILOAD, 3, INVOKEVIRTUAL, { c: READ_LINE }, IADD, ISTORE_, 7]),
        ...fold(6, 7, 8, 9),
        ILOAD, 7, BIPUSH, 31, IMUL, ALOAD, 5, GETFIELD, { c: ['field', FIS, 'pos', 'I'] }, IADD,
        BIPUSH, 31, IMUL, ALOAD, 5, GETFIELD, { c: ['field', FIS, 'count', 'I'] }, IADD, IRETURN,
      ];
      made = defineBoth([
        { name: 'al', desc: '(III)I', maxLocals: 7, maxStack: 8, code: list(AL, false) },
        { name: 'alNull', desc: '(III)I', maxLocals: 7, maxStack: 8, code: list(AL, true) },
        { name: 'alSub', desc: '(III)I', maxLocals: 7, maxStack: 8, code: list(subList, false) },
        { name: 'dcm', desc: '(IIIIIIII)I', maxLocals: 9, maxStack: 8, code: model(DCM) },
        { name: 'dcmSub', desc: '(IIIIIIII)I', maxLocals: 9, maxStack: 8, code: model(subModel) },
        { name: 'disI', desc: '(IIIIII)I', maxLocals: 12, maxStack: 8, code: stream(BAIS, READ_INT) },
        { name: 'disS', desc: '(IIIIII)I', maxLocals: 12, maxStack: 8, code: stream(BAIS, READ_USHORT) },
        { name: 'disSubI', desc: '(IIIIII)I', maxLocals: 12, maxStack: 8, code: stream(subStream, READ_INT) },
        ...LINES.map((values, k) => ({ name: `rl${k}`, desc: '(IIIII)I', maxLocals: 10, maxStack: 10, code: lines(values) })),
        // on objects built from outside
        { name: 'ri', desc: `(L${DIS};)I`, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKEVIRTUAL, { c: READ_INT }, IRETURN] },
        { name: 'rs', desc: `(L${DIS};)I`, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKEVIRTUAL, { c: READ_USHORT }, IRETURN] },
        { name: 'bb', desc: `(L${ROOT};)I`, maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKESPECIAL, { c: CLEAR }, IRETURN] },
      ], modeName('CReads'), [], 'sun/reflect/MagicAccessorImpl');
      return made;
    };

    const numberOf = (cls: string, key: string): number => U32[(methodRecordAt(nJvm.loader.loadBoot(cls)!.methods.get(key)!.id) + METHOD_C_CALL) >>> 2]!;
    const counted = (name: string): CCallCount => cCallCounts().get(name)!;
    const valueOf = (o: Outcome): unknown => (o.kind === 'value' ? o.value : JSON.stringify(o));
    /**
     * One native run of caller `name``desc` (warmed first in both modes): how many calls of the C call counted as `key` it
     * finished and left (the callers' constructors may call TypeScript's natives, so an exit alone says nothing).
     */
    const doneLeft = (name: string, desc: string, args: readonly JValue[], key: string): [number, number] => {
      twice(callers(), name, desc, [args]);
      const a = counted(key);
      runNative(callers().nat.methods.get(name + desc)!, args);
      const b = counted(key);
      return [b.done - a.done, b.left - a.left];
    };

    /** Objects built afresh in each Jvm: the arguments of a run, and what to compare after it. */
    type Build = (jvm: Jvm, keep: <T>(v: T) => T) => { readonly args: readonly JValue[]; readonly state: () => unknown };
    const newObject = (jvm: Jvm, keep: <T>(v: T) => T, cls: string, fields: readonly [string, string, JValue][]): number => {
      const o = keep(jvm.heap.newObject(jvm.loader.loadBoot(cls)!));
      for (const [name, desc, v] of fields) jvm.setField(o, name, desc, v);
      return o;
    };
    const newArray = (jvm: Jvm, keep: <T>(v: T) => T, kind: 'B' | 'I', values: readonly number[]): number => {
      const a = keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive(kind)), values.length));
      (kind === 'B' ? bytes(a) : ints(a)).set(values);
      return a;
    };
    /** Runs caller `name``desc` on what `build` makes in both modes (natively in slices of `slice` too): outcomes and states. */
    function built(name: string, desc: string, build: Build, slice?: number): { ts: unknown; c: unknown } {
      const tk = keepAlive(tsJvm), nk = keepAlive(nJvm);
      try {
        const a = build(tsJvm, tk.keep);
        const ta = runTs(callers().ts.methods.get(name + desc)!, a.args);
        const b = build(nJvm, nk.keep);
        const nb = runNative(callers().nat.methods.get(name + desc)!, b.args, 1e9, slice);
        const strip = (o: Outcome): Outcome => (o.kind === 'value' ? { kind: 'value', value: o.value } : o);
        return { ts: { out: strip(ta), state: a.state() }, c: { out: strip(nb), state: b.state() } };
      } finally {
        tk.release();
        nk.release();
      }
    }
    /** Whether the native run of `name``desc` on what `build` makes leaves the call to TypeScript (an EXIT_CALL). */
    function leavesBuilt(name: string, desc: string, build: Build): boolean {
      const nk = keepAlive(nJvm);
      try {
        return exitsOf(callers().nat.methods.get(name + desc)!, build(nJvm, nk.keep).args).includes(EXIT_CALL);
      } finally {
        nk.release();
      }
    }

    it('each read of the class library has its call number in the C loop\'s Jvm', () => withVerify('library', () => {
      callers();
      expect(numberOf(AL, 'get(I)Ljava/lang/Object;')).toBe(C_CALL_ARRAY_LIST_GET);
      expect(numberOf(DCM, 'getRGB(I)I')).toBe(C_CALL_DIRECT_GET_RGB);
      expect(numberOf(DIS, 'readInt()I')).toBe(C_CALL_DIS_READ_INT);
      expect(numberOf(DIS, 'readUnsignedShort()I')).toBe(C_CALL_DIS_READ_UNSIGNED_SHORT);
      expect(numberOf(FIS, 'readLine([BII)I')).toBe(C_CALL_MANIFEST_READ_LINE);
      expect(numberOf(ROOT, 'isBackBufferClear()Z')).toBe(C_CALL_BACK_BUFFER_CLEAR);
    }));

    it('ArrayList.get: every index edge against size and capacity, a null element; finished in C, a subclass and an index outside left', () => withVerify('library', () => {
      const before = counted('array_list_get');
      const tuples: number[][] = [];
      for (const [cap, n] of [[0, 0], [1, 1], [10, 3], [2, 9], [16, 16], [40, 33]] as const) {
        for (const idx of [INT_MIN, -1, 0, 1, n - 1, n, n + 1, cap - 1, cap, INT_MAX]) tuples.push([cap, n, idx]);
      }
      const outs = sameInBothModes(callers(), 'al', '(III)I', tuples, [1, 3]);
      expect(outs.map((o, k) => (o.kind === 'value' ? o.value : 'throw'))).toEqual(tuples.map(([, n, idx]) => (idx! >= 0 && idx! < n! ? idx! * 7 + 1 : 'throw')));
      sameInBothModes(callers(), 'alNull', '(III)I', [[4, 3, 3], [4, 3, 2], [4, 3, 4]], [2]);
      sameInBothModes(callers(), 'alSub', '(III)I', [[4, 3, 1], [4, 3, 3]], [2]);
      expect(callsIn(callers(), 'al', '(III)I', [10, 3, 0])).toBe(false);
      expect(callsIn(callers(), 'al', '(III)I', [10, 3, 2])).toBe(false);
      expect(callsIn(callers(), 'alNull', '(III)I', [4, 3, 3])).toBe(false);
      expect(callsIn(callers(), 'al', '(III)I', [10, 3, 3])).toBe(true);
      expect(callsIn(callers(), 'al', '(III)I', [10, 3, -1])).toBe(true);
      expect(callsIn(callers(), 'alSub', '(III)I', [4, 3, 1])).toBe(true);
      const after = counted('array_list_get');
      expect(after.done - before.done).toBeGreaterThan(20);
      expect(after.left - before.left).toBeGreaterThan(10);
    }));

    it('DirectColorModel.getRGB: byte masks in every place, with and without alpha, seeded pixels; 5-6-5, wider masks, premultiplied, not sRGB and a subclass left', () => withVerify('library', () => {
      const before = counted('direct_get_rgb');
      const r = rng(0xdc3);
      const tuples: number[][] = [];
      // (bits, r, g, b, a, pixel, premultiplied, sRGB)
      const pixels = [0, -1, 0x12345678, INT_MIN, INT_MAX, 0x00ff00ff, ...Array.from({ length: 6 }, () => randomInt(r))];
      const models: [number, number, number, number, number][] = [
        [32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0], [24, 0xff0000, 0xff00, 0xff, 0], [32, 0xff, 0xff00, 0xff0000, 0xff000000 | 0],
        [32, 0xff000000 | 0, 0xff0000, 0xff00, 0xff], [32, 0xff00, 0xff0000, 0xff000000 | 0, 0], [24, 0xff, 0xff00, 0xff0000, 0],
        [16, 0xf800, 0x7e0, 0x1f, 0], [16, 0x7c00, 0x3e0, 0x1f, 0x8000], [32, 0x3ff00000, 0xffc00, 0x3ff, 0], [12, 0xf00, 0xf0, 0xf, 0],
        [32, 0xff0000, 0xff00, 0xff, 0x0f000000], [32, 0x1fe0000, 0x1fe00, 0x1fe, 0], [8, 0xe0, 0x1c, 0x3, 0], [32, 0, 0xff00, 0xff, 0],
      ];
      for (const [bits, rm, gm, bm, am] of models) {
        for (const p of pixels) tuples.push([bits, rm, gm, bm, am, p, 0, 1]);
        tuples.push([bits, rm, gm, bm, am, 0x80808080 | 0, 1, 1], [bits, rm, gm, bm, am, 0x80808080 | 0, 0, 0]);
      }
      const outs = sameInBothModes(callers(), 'dcm', '(IIIIIIII)I', tuples, [2]);
      // the plain 8-bit cases as the conversion gives them
      const want = (p: number, rm: number, gm: number, bm: number, am: number): number => {
        const c = (mask: number): number => ((p & mask) >>> (31 - Math.clz32(mask & -mask))) & 0xff;
        return ((am === 0 ? 0xff : c(am)) << 24 | c(rm) << 16 | c(gm) << 8 | c(bm)) | 0;
      };
      for (const p of pixels) {
        expect(valueOf(outs[pixels.indexOf(p)]!), `0x${(p >>> 0).toString(16)}`).toBe(want(p, 0xff0000, 0xff00, 0xff, 0xff000000 | 0));
      }
      sameInBothModes(callers(), 'dcmSub', '(IIIIIIII)I', [[32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0, 0x11223344, 0, 1]], [2]);
      const D = '(IIIIIIII)I', K = 'direct_get_rgb';
      expect(doneLeft('dcm', D, [32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0, 0x11223344, 0, 1], K)).toEqual([1, 0]);
      expect(doneLeft('dcm', D, [24, 0xff, 0xff00, 0xff0000, 0, 0x11223344, 0, 1], K)).toEqual([1, 0]);
      expect(doneLeft('dcm', D, [16, 0xf800, 0x7e0, 0x1f, 0, 0x1234, 0, 1], K)).toEqual([0, 1]);
      expect(doneLeft('dcm', D, [32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0, 0x11223344, 1, 1], K)).toEqual([0, 1]);
      expect(doneLeft('dcm', D, [32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0, 0x11223344, 0, 0], K)).toEqual([0, 1]);
      expect(doneLeft('dcmSub', D, [32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0, 0x11223344, 0, 1], K)).toEqual([0, 1]);
      expect(counted('direct_get_rgb').done - before.done).toBeGreaterThan(50);
    }));

    it('DataInputStream.readInt and readUnsignedShort over a ByteArrayInputStream: every position, exactly enough and one too few bytes, readBuffer and pos the same in both modes', () => withVerify('library', () => {
      const ri = counted('dis_read_int'), rs = counted('dis_read_unsigned_short');
      const tuples: number[][] = [];
      // (len, mul, add, off, length, n)
      for (const len of [0, 1, 2, 3, 4, 5, 7, 8, 9, 16]) {
        for (const off of [0, 1, 2, 3, len - 1, len]) {
          for (const n of [0, 1, 2, 3, 5]) tuples.push([len, 37, -3, off, len - off, n]);
        }
        tuples.push([len, 1, 0x80, 1, len - 2, 2], [len, 255, 0x7f, 0, INT_MAX, 4]);
      }
      sameInBothModes(callers(), 'disI', '(IIIIII)I', tuples, [3]);
      sameInBothModes(callers(), 'disS', '(IIIIII)I', tuples, [3]);
      sameInBothModes(callers(), 'disSubI', '(IIIIII)I', [[8, 1, 0, 0, 8, 2], [8, 1, 0, 0, 8, 3]], [2]);
      expect(callsIn(callers(), 'disI', '(IIIIII)I', [8, 3, 1, 0, 8, 2])).toBe(false);
      expect(callsIn(callers(), 'disS', '(IIIIII)I', [8, 3, 1, 1, 7, 3])).toBe(false);
      expect(callsIn(callers(), 'disI', '(IIIIII)I', [8, 3, 1, 1, 7, 2])).toBe(true);
      expect(callsIn(callers(), 'disS', '(IIIIII)I', [8, 3, 1, 3, 5, 3])).toBe(true);
      expect(callsIn(callers(), 'disSubI', '(IIIIII)I', [8, 1, 0, 0, 8, 1])).toBe(true);
      expect(counted('dis_read_int').done - ri.done).toBeGreaterThan(50);
      expect(counted('dis_read_unsigned_short').done - rs.done).toBeGreaterThan(50);
    }));

    /** A DataInputStream over a ByteArrayInputStream of `buf` at `pos` to `count`, each field as given (null for none). */
    const stream = (buf: readonly number[] | null, pos: number, count: number, readBuffer = 8, inCls = BAIS): Build => (jvm, keep) => {
      const b = buf === null ? null : newArray(jvm, keep, 'B', buf);
      const bais = newObject(jvm, keep, inCls, [['buf', '[B', b], ['pos', 'I', pos], ['count', 'I', count]]);
      const rb = readBuffer < 0 ? null : newArray(jvm, keep, 'B', Array(readBuffer).fill(0x55));
      const dis = newObject(jvm, keep, DIS, [['in', 'Ljava/io/InputStream;', bais], ['readBuffer', '[B', rb]]);
      return { args: [dis], state: () => ({ pos: jvm.getField(bais, 'pos', 'I'), rb: rb === null ? null : [...bytes(rb)] }) };
    };

    it('DataInputStream reads on streams built from outside: pos and count at their edges, count past the buffer, no buffer, no readBuffer', () => withVerify('library', () => {
      const buf = [0x80, 0x01, 0xfe, 0x7f, 0x00, 0xff, 0x10, 0x20];
      const cases: Build[] = [];
      for (const pos of [INT_MIN, -1, 0, 1, 4, 5, 6, 7, 8, 9, INT_MAX]) {
        for (const count of [INT_MIN, -1, 0, 2, 4, 6, 8, 9, 12, INT_MAX]) cases.push(stream(buf, pos, count));
      }
      cases.push(stream(null, 0, 4), stream(buf, 0, 8, -1), stream(buf, 0, 8, 0), stream(buf, 2, 8, 2), stream([], 0, 0));
      const wrong: string[] = [];
      for (const name of ['ri', 'rs']) {
        cases.forEach((b, i) => {
          const out = built(name, `(L${DIS};)I`, b, i % 7 === 0 ? 1 : undefined);
          if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`${name} case ${i}: TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
        });
      }
      expect(wrong.slice(0, 6), `${wrong.length} differ`).toEqual([]);
      expect(leavesBuilt('ri', `(L${DIS};)I`, stream(buf, 4, 8))).toBe(false);
      expect(leavesBuilt('rs', `(L${DIS};)I`, stream(buf, 6, 8))).toBe(false);
      expect(leavesBuilt('ri', `(L${DIS};)I`, stream(buf, 5, 8))).toBe(true);
      expect(leavesBuilt('ri', `(L${DIS};)I`, stream(buf, 6, 12))).toBe(true);
      expect(leavesBuilt('ri', `(L${DIS};)I`, stream(buf, -1, 8))).toBe(true);
    }));

    it('a byte stream whose monitor another thread holds: left to TypeScript, pos the same in both modes', () => withVerify('library', () => {
      callers();
      const buf = [1, 2, 3, 4, 5, 6, 7, 8];
      const states: unknown[] = [];
      for (const [jvm, run] of [
        [tsJvm, (d: number) => runTs(callers().ts.methods.get(`ri(L${DIS};)I`)!, [d])],
        [nJvm, (d: number) => {
          const exits: number[] = [];
          try {
            executeMethodNative(nJvm, native, callers().nat.methods.get(`ri(L${DIS};)I`)!, [d], { observe: (e) => exits.push(e) });
          } finally {
            expect(exits).toContain(EXIT_CALL);
          }
        }],
      ] as const) {
        const k = keepAlive(jvm);
        const b = stream(buf, 0, 8)(jvm, k.keep);
        const bais = jvm.getField(b.args[0] as number, 'in', 'Ljava/io/InputStream;') as number;
        const other = new JThread(nextId++, null);
        expect(jvm.threads.monitorEnter(other, bais)).toBe(true);
        const was = counted('dis_read_int');
        let blocked = false;
        try {
          run(b.args[0] as number);
        } catch (e) {
          blocked = /wait|blocked/.test((e as Error).message);
          if (!blocked) throw e;
        }
        if (jvm === nJvm) expect(counted('dis_read_int').done - was.done).toBe(0);
        states.push({ blocked, state: b.state(), owner: monitorOf(bais)?.owner === other });
        k.release();
      }
      expect(states[1]).toEqual(states[0]);
    }));

    it('Manifest.FastInputStream.readLine: LF, CR LF, CR alone, lines ending at the buffer\'s end, longer than len, len 0, refills; the same in both modes', () => withVerify('library', () => {
      const before = counted('manifest_read_line');
      const tuples: number[][] = [];
      // (size, blen, off, len, times)
      for (const size of [1, 2, 3, 4, 8, 512]) {
        for (const [off, len] of [[0, 64], [5, 59], [0, 1], [0, 3], [2, 0], [0, 0], [60, 10], [-1, 4], [0, -1], [64, 0]]) tuples.push([size, 64, off!, len!, 6]);
      }
      const wrong: string[] = [];
      LINES.forEach((_, k) => {
        try {
          sameInBothModes(callers(), `rl${k}`, '(IIIII)I', tuples, k % 4 === 0 ? [1, 5] : []);
        } catch (e) {
          wrong.push(`rl${k}: ${(e as Error).message}`);
        }
      });
      expect(wrong.slice(0, 4), `${wrong.length} differ`).toEqual([]);
      // a refill leaves; the reads from the buffer after it are finished in C
      expect(callsIn(callers(), 'rl0', '(IIIII)I', [512, 64, 0, 64, 1])).toBe(true);
      const after = counted('manifest_read_line');
      expect(after.done - before.done).toBeGreaterThan(200);
      expect(after.left - before.left).toBeGreaterThan(50);
    }));

    /** A BDRootWindow of `width` by `height` over a back buffer of `buf` (null for none). */
    const root = (width: number, height: number, buf: readonly number[] | null): Build => (jvm, keep) => {
      const b = buf === null ? null : newArray(jvm, keep, 'I', buf);
      const w = newObject(jvm, keep, ROOT, [['width', 'I', width], ['height', 'I', height], ['backBuffer', '[I', b]]);
      return { args: [w], state: () => (b === null ? null : [...ints(b)]) };
    };

    it('BDRootWindow.isBackBufferClear: cleared, one pixel set anywhere, sizes at their edges, short and missing buffers; the same in both modes', () => withVerify('library', () => {
      const before = counted('back_buffer_clear');
      const cases: Build[] = [];
      for (const [w, h] of [[0, 0], [1, 1], [4, 3], [-1, 3], [3, -1], [-2, -3], [0x10000, 0x10000], [0x10001, 0x10000], [INT_MAX, 2], [INT_MIN, 1]] as const) {
        const n = Math.max(0, Math.imul(w, h));
        const len = Math.min(n, 64);
        cases.push(root(w, h, Array(len).fill(0)), root(w, h, null), root(w, h, Array(len + 2).fill(0)), root(w, h, Array(Math.max(0, len - 1)).fill(0)));
        for (const at of [0, len - 1, len >> 1]) if (at >= 0 && at < len) cases.push(root(w, h, Array.from({ length: len }, (_, i) => (i === at ? 0x00000001 : 0))));
      }
      cases.push(root(4, 3, [...Array(12).fill(0), 7]), root(4, 3, [0, 0, 0, INT_MIN, ...Array(8).fill(0)]));
      const wrong: string[] = [];
      cases.forEach((b, i) => {
        const out = built('bb', `(L${ROOT};)I`, b, i % 6 === 0 ? 1 : undefined);
        if (JSON.stringify(out.ts) !== JSON.stringify(out.c)) wrong.push(`case ${i}: TypeScript ${JSON.stringify(out.ts)}, C ${JSON.stringify(out.c)}`);
      });
      expect(wrong.slice(0, 6), `${wrong.length} differ`).toEqual([]);
      expect(leavesBuilt('bb', `(L${ROOT};)I`, root(4, 3, Array(12).fill(0)))).toBe(false);
      expect(leavesBuilt('bb', `(L${ROOT};)I`, root(4, 3, [0, 5, ...Array(10).fill(0)]))).toBe(false);
      expect(leavesBuilt('bb', `(L${ROOT};)I`, root(-4, 3, null))).toBe(false);
      expect(leavesBuilt('bb', `(L${ROOT};)I`, root(4, 3, null))).toBe(true);
      expect(leavesBuilt('bb', `(L${ROOT};)I`, root(4, 3, Array(11).fill(0)))).toBe(true);
      const after = counted('back_buffer_clear');
      expect(after.done - before.done).toBeGreaterThan(20);
    }));
  });

  describe('the calls that allocate once: String(byte[], int, int, String), Arrays.copyOfRange, Object.clone of an array, Rectangle.intersection', () => {
    beforeAll(bootLibraryPair, 120_000);

    const BASTORE_ = 0x54, CASTORE_ = 0x55, IASTORE_ = 0x4f, ARRAYLENGTH_ = 0xbe, IF_ICMPGE_ = 0xa2, ISTORE_ = 0x36;
    const T_BYTE = 8, T_INT = 10;
    const ARRAYS = 'java/util/Arrays', RECT = 'java/awt/Rectangle', LIST = 'java/util/ArrayList';
    const FROM_BYTES = m(STRING, '<init>', '([BIILjava/lang/String;)V');
    const COPY_OF_RANGE = m(ARRAYS, 'copyOfRange', '([CII)[C');
    const INTERSECTION = m(RECT, 'intersection', `(L${RECT};)L${RECT};`);
    const RECT_INIT = m(RECT, '<init>', '(IIII)V');
    const LENGTH = m(STRING, 'length', '()I');
    const cloneOf = (cls: string): Const => m(cls, 'clone', '()Ljava/lang/Object;');
    const RECT_FIELDS = ['x', 'y', 'width', 'height'] as const;
    /** Rectangle's plain reads and stores of its fields that the C loop finishes: the callers' names, and each call's counter. */
    const FIELD_OPS = ['isEmpty', 'copy', 'setBoundsFrom', 'setBounds', 'reshape', 'setSize', 'resize'] as const;
    type FieldOp = (typeof FIELD_OPS)[number];
    const FIELD_COUNTERS: Record<FieldOp, string> = {
      isEmpty: 'rectangle_is_empty', copy: 'rectangle_copy', setBoundsFrom: 'rectangle_set_bounds_from', setBounds: 'rectangle_set_bounds',
      reshape: 'rectangle_reshape', setSize: 'rectangle_set_size', resize: 'rectangle_resize',
    };

    /** `for (i = 0; i < n; i++) body`, locals i and n. */
    const loop = (i: number, n: number, body: Code): Code => {
      const inner: Code = [...body, IINC, i, 1];
      const b = bytesOf(inner);
      return [ICONST_0_, ISTORE_, i, ILOAD, i, ILOAD, n, IF_ICMPGE_, ...be2(3 + b + 3), ...inner, GOTO_, ...be2((-(4 + 3 + b)) & 0xffff)];
    };
    /** Code that leaves a new byte[] of `values` on the stack. */
    const byteArray = (values: readonly number[]): Code => {
      const out: Code = [SIPUSH, ...be2(values.length), NEWARRAY_, T_BYTE];
      values.forEach((v, i) => out.push(DUP, SIPUSH, ...be2(i), BIPUSH, v & 0xff, BASTORE_));
      return out;
    };
    const text = (t: string): number[] => [...t].map((c) => c.charCodeAt(0));
    /** The Java hash of the chars `codes`. */
    const hashOf = (codes: readonly number[]): number => codes.reduce((h, c) => (Math.imul(h, 31) + c) | 0, 0);

    /** Byte sets for the strings: empty, one, plain text, every ASCII byte, a 0x80 at each place of eight, 0xff, a UTF-8 é. */
    const ASCII = text('Hello, World 0123456789 ~!');
    const BYTE_SETS: readonly (readonly number[])[] = [
      [], text('a'), ASCII, Array.from({ length: 128 }, (_, i) => i), [0x7f, 0, 0x7f],
      ...Array.from({ length: 8 }, (_, k) => text('abcdefgh').map((c, i) => (i === k ? 0x80 : c))),
      [0xff], [...text('ab'), 0xc3, 0xa9],
    ];
    /** Charset names, and whether the C call takes each (UTF-8 in its spellings, in any case of ASCII letters). */
    const NAMES: readonly [string, boolean][] = [
      ['UTF-8', true], ['utf-8', true], ['Utf-8', true], ['uTF-8', true], ['UTF8', true], ['utf8', true], ['UtF8', true],
      ['UTF_8', false], ['UTF-16', false], ['US-ASCII', false], ['ISO-8859-1', false], ['latin1', false], ['utf-88', false],
      ['utf-8 ', false], [' utf8', false], ['', false], ['utf', false], ['ＵTF-8', false], ['UTF‐8', false],
    ];
    /** (offset, length) pairs at the ends of an array of n bytes, inside and outside it. */
    const ranges = (n: number): number[][] =>
      [[0, n], [0, 0], [n, 0], [1, n - 1], [n - 1, 1], [0, n + 1], [n, 1], [-1, 1], [0, -1], [INT_MAX, 1], [1, INT_MAX], [INT_MIN, 0], [2, n - 3]]
        .filter(([o, l]) => o! >= INT_MIN && l! >= INT_MIN);
    /** Whether new String(bytes, off, len, name) is finished in C, and its fold when it is. */
    const stringCase = (bytes: readonly number[], name: boolean, off: number, len: number): number | null => {
      if (!name || off < 0 || len < 0 || off + len > bytes.length) return null;
      const slice = bytes.slice(off, off + len);
      if (slice.some((b) => b >= 0x80)) return null;
      return (Math.imul(len, 31) + hashOf(slice)) | 0;
    };

    /** The kinds of primitive array: newarray's type, the store, the load, an int's conversion to the kind and back. */
    const KINDS: readonly { k: string; t: number; st: number; ld: number; to: Code; back: Code }[] = [
      { k: 'Z', t: 4, st: 0x54, ld: 0x33, to: [ICONST_0_ + 1, IAND_], back: [] },
      { k: 'B', t: 8, st: 0x54, ld: 0x33, to: [0x91], back: [] },
      { k: 'C', t: 5, st: 0x55, ld: 0x34, to: [0x92], back: [] },
      { k: 'S', t: 9, st: 0x56, ld: 0x35, to: [0x93], back: [] },
      { k: 'I', t: 10, st: 0x4f, ld: 0x2e, to: [], back: [] },
      { k: 'F', t: 6, st: 0x51, ld: 0x30, to: [0x86], back: [0x8b] },
      { k: 'J', t: 11, st: 0x50, ld: 0x2f, to: [0x85], back: [0x88] },
      { k: 'D', t: 7, st: 0x52, ld: 0x31, to: [0x87], back: [0x8e] },
    ];

    let made: Pair | undefined;
    let subRect = '';
    let overRect = '';
    /** The callers, of a class with the class library's magic access (String's hash is private, Object.clone protected). */
    const callers = (): Pair => {
      if (made !== undefined) return made;
      subRect = modeName('CRectSub');
      defineBoth([{ name: '<init>', desc: '(IIII)V', access: 0x0001, maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: RECT_INIT }, RETURN] }], subRect, [], RECT);
      // a subclass whose reshape and resize differ from Rectangle's: setBounds and setSize, which call them, must reach them
      overRect = modeName('CRectOver');
      defineBoth([
        { name: '<init>', desc: '(IIII)V', access: 0x0001, maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: RECT_INIT }, RETURN] },
        { name: 'reshape', desc: '(IIII)V', access: 0x0001, maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ILOAD, 1, ICONST_1, IADD, ILOAD, 2, ILOAD, 3, ILOAD, 4, INVOKESPECIAL, { c: m(RECT, 'reshape', '(IIII)V') }, RETURN] },
        { name: 'resize', desc: '(II)V', access: 0x0001, maxLocals: 3, maxStack: 3, code: [ALOAD, 0, ILOAD, 1, ICONST_1, IADD, ILOAD, 2, INVOKESPECIAL, { c: m(RECT, 'resize', '(II)V') }, RETURN] },
      ], overRect, [], RECT);
      // (off, len): new String(bytes, off, len, name), then (hash field * 31 + length) * 31 + hashCode
      const fromBytes = (bytesCode: Code, nameCode: Code): AsmMethod => ({
        name: '', desc: '(II)I', maxLocals: 3, maxStack: 10, code: [
          NEW, { c: ['class', STRING] }, DUP, ...bytesCode, ILOAD, 0, ILOAD, 1, ...nameCode, INVOKESPECIAL, { c: FROM_BYTES }, ASTORE, 2,
          ALOAD, 2, GETFIELD, { c: ['field', STRING, 'hash', 'I'] }, BIPUSH, 31, IMUL, ALOAD, 2, INVOKEVIRTUAL, { c: LENGTH }, IADD,
          BIPUSH, 31, IMUL, ALOAD, 2, INVOKEVIRTUAL, { c: HASH }, IADD, IRETURN,
        ],
      });
      const utf8: Code = [LDC_W, { c: ['string', 'UTF-8'] }];
      // cr(len, mul, add, from, to): a char[] of len chars i * mul + add, copyOfRange(from, to), its chars folded and its length
      const range: Code = [
        ILOAD, 0, NEWARRAY_, T_CHAR, ASTORE, 5,
        ...loop(6, 0, [ALOAD, 5, ILOAD, 6, ILOAD, 6, ILOAD, 1, IMUL, ILOAD, 2, IADD, CASTORE_]),
        ALOAD, 5, ILOAD, 3, ILOAD, 4, INVOKESTATIC, { c: COPY_OF_RANGE }, ASTORE, 7,
        ICONST_0_, ISTORE_, 8, ALOAD, 7, ARRAYLENGTH_, ISTORE_, 9,
        ...loop(6, 9, [ILOAD, 8, BIPUSH, 31, IMUL, ALOAD, 7, ILOAD, 6, CALOAD_, IADD, ISTORE_, 8]),
        ILOAD, 8, BIPUSH, 31, IMUL, ILOAD, 9, IADD, IRETURN,
      ];
      // cl<k>(len, mul, add): an array of len elements i * mul + add, cloned, the original zeroed, the copy folded and its length
      const clone = (kind: (typeof KINDS)[number]): Code => [
        ILOAD, 0, NEWARRAY_, kind.t, ASTORE, 3,
        ...loop(4, 0, [ALOAD, 3, ILOAD, 4, ILOAD, 4, ILOAD, 1, IMUL, ILOAD, 2, IADD, ...kind.to, kind.st]),
        ALOAD, 3, INVOKEVIRTUAL, { c: cloneOf(`[${kind.k}`) }, CHECKCAST, { c: ['class', `[${kind.k}`] }, ASTORE, 5,
        ...loop(4, 0, [ALOAD, 3, ILOAD, 4, ICONST_0_, ...kind.to, kind.st]),
        ICONST_0_, ISTORE_, 6, ALOAD, 5, ARRAYLENGTH_, ISTORE_, 7,
        ...loop(4, 7, [ILOAD, 6, BIPUSH, 31, IMUL, ALOAD, 5, ILOAD, 4, kind.ld, ...kind.back, IADD, ISTORE_, 6]),
        ILOAD, 6, BIPUSH, 31, IMUL, ILOAD, 7, IADD, IRETURN,
      ];
      // clMulti(len, mul, add): an int[][] of len int[1] {i * mul + add}, cloned (shallow: the inner arrays shared); then
      // each inner [0] set to i * 7 and each outer element replaced in the original; the copy's inner [0]s folded
      const multi: Code = [
        ILOAD, 0, ANEWARRAY_, { c: ['class', '[I'] }, ASTORE, 3,
        ...loop(4, 0, [ALOAD, 3, ILOAD, 4, ICONST_0_ + 1, NEWARRAY_, T_INT, DUP, ICONST_0_, ILOAD, 4, ILOAD, 1, IMUL, ILOAD, 2, IADD, IASTORE_, AASTORE]),
        ALOAD, 3, INVOKEVIRTUAL, { c: cloneOf('[[I') }, CHECKCAST, { c: ['class', '[[I'] }, ASTORE, 5,
        ...loop(4, 0, [ALOAD, 3, ILOAD, 4, AALOAD, ICONST_0_, ILOAD, 4, BIPUSH, 7, IMUL, IASTORE_]),
        ...loop(4, 0, [ALOAD, 3, ILOAD, 4, ICONST_0_ + 1, NEWARRAY_, T_INT, AASTORE]),
        ICONST_0_, ISTORE_, 6, ALOAD, 5, ARRAYLENGTH_, ISTORE_, 7,
        ...loop(4, 7, [ILOAD, 6, BIPUSH, 31, IMUL, ALOAD, 5, ILOAD, 4, AALOAD, ICONST_0_, IALOAD, IADD, ISTORE_, 6]),
        ILOAD, 6, BIPUSH, 31, IMUL, ILOAD, 7, IADD, IRETURN,
      ];
      // clStr(len, mul, add): a String[] of len "s" + nothing, cloned; the copy's hashes folded
      const strings: Code = [
        ILOAD, 0, ANEWARRAY_, { c: ['class', STRING] }, ASTORE, 3,
        ...loop(4, 0, [ALOAD, 3, ILOAD, 4, LDC_W, { c: ['string', 'seven'] }, AASTORE]),
        ALOAD, 3, INVOKEVIRTUAL, { c: cloneOf(`[L${STRING};`) }, CHECKCAST, { c: ['class', `[L${STRING};`] }, ASTORE, 5,
        ICONST_0_, ISTORE_, 6, ALOAD, 5, ARRAYLENGTH_, ISTORE_, 7,
        ...loop(4, 7, [ILOAD, 6, BIPUSH, 31, IMUL, ALOAD, 5, ILOAD, 4, AALOAD, INVOKEVIRTUAL, { c: HASH }, IADD, ISTORE_, 6]),
        ILOAD, 6, BIPUSH, 31, IMUL, ILOAD, 7, IADD, IRETURN,
      ];
      // rx<cls of this><cls of r>(x1, y1, w1, h1, x2, y2, w2, h2): the intersection's four fields folded
      const rect = (a: string, b: string | null): Code => [
        NEW, { c: ['class', a] }, DUP, ILOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, INVOKESPECIAL, { c: m(a, '<init>', '(IIII)V') }, ASTORE, 8,
        ...(b === null ? [ACONST_NULL] as Code : [NEW, { c: ['class', b] }, DUP, ILOAD, 4, ILOAD, 5, ILOAD, 6, ILOAD, 7, INVOKESPECIAL, { c: m(b, '<init>', '(IIII)V') }] as Code),
        ASTORE, 9, ALOAD, 8, ALOAD, 9, INVOKEVIRTUAL, { c: INTERSECTION }, ASTORE, 10, ICONST_0_,
        ...RECT_FIELDS.flatMap((f) => [BIPUSH, 31, IMUL, ALOAD, 10, GETFIELD, { c: ['field', RECT, f, 'I'] }, IADD] as Code),
        IRETURN,
      ];
      // rf<op>(x1, y1, w1, h1, x2, y2, w2, h2): a Rectangle `a` of the first four and `b` of the last (or null), one of
      // the field calls on them, then its int result (0 for a void one) and the four fields of what it wrote, folded
      const fold = (local: number): Code => RECT_FIELDS.flatMap((f) => [BIPUSH, 31, IMUL, ALOAD, local, GETFIELD, { c: ['field', RECT, f, 'I'] }, IADD] as Code);
      const fieldCall = (op: FieldOp, a: string, b: string | null): Code => [
        NEW, { c: ['class', a] }, DUP, ILOAD, 0, ILOAD, 1, ILOAD, 2, ILOAD, 3, INVOKESPECIAL, { c: m(a, '<init>', '(IIII)V') }, ASTORE, 8,
        ...(b === null ? [ACONST_NULL] as Code : [NEW, { c: ['class', b] }, DUP, ILOAD, 4, ILOAD, 5, ILOAD, 6, ILOAD, 7, INVOKESPECIAL, { c: m(b, '<init>', '(IIII)V') }] as Code),
        ASTORE, 9,
        ...({
          isEmpty: [ALOAD, 8, INVOKEVIRTUAL, { c: m(RECT, 'isEmpty', '()Z') }],
          copy: [NEW, { c: ['class', RECT] }, DUP, ALOAD, 9, INVOKESPECIAL, { c: m(RECT, '<init>', `(L${RECT};)V`) }, ASTORE, 8, ICONST_0_],
          setBoundsFrom: [ALOAD, 8, ALOAD, 9, INVOKEVIRTUAL, { c: m(RECT, 'setBounds', `(L${RECT};)V`) }, ICONST_0_],
          setBounds: [ALOAD, 8, ILOAD, 4, ILOAD, 5, ILOAD, 6, ILOAD, 7, INVOKEVIRTUAL, { c: m(RECT, 'setBounds', '(IIII)V') }, ICONST_0_],
          reshape: [ALOAD, 8, ILOAD, 4, ILOAD, 5, ILOAD, 6, ILOAD, 7, INVOKEVIRTUAL, { c: m(RECT, 'reshape', '(IIII)V') }, ICONST_0_],
          setSize: [ALOAD, 8, ILOAD, 4, ILOAD, 5, INVOKEVIRTUAL, { c: m(RECT, 'setSize', '(II)V') }, ICONST_0_],
          resize: [ALOAD, 8, ILOAD, 4, ILOAD, 5, INVOKEVIRTUAL, { c: m(RECT, 'resize', '(II)V') }, ICONST_0_],
        } as Record<FieldOp, Code>)[op],
        ...fold(8), IRETURN,
      ];
      const fieldCalls: AsmMethod[] = FIELD_OPS.flatMap((op) => [
        { name: `rf_${op}`, desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: fieldCall(op, RECT, RECT) },
        { name: `rf_${op}_SubThis`, desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: fieldCall(op, subRect, RECT) },
        { name: `rf_${op}_OverThis`, desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: fieldCall(op, overRect, RECT) },
        { name: `rf_${op}_SubArg`, desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: fieldCall(op, RECT, overRect) },
        { name: `rf_${op}_Null`, desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: fieldCall(op, RECT, null) },
      ]);
      made = defineBoth([
        ...fieldCalls,
        ...BYTE_SETS.map((b, k) => ({ ...fromBytes(byteArray(b), utf8), name: `sb${k}` })),
        ...NAMES.map(([n], k) => ({ ...fromBytes(byteArray(ASCII), [LDC_W, { c: ['string', n] }]), name: `sn${k}` })),
        { ...fromBytes([ACONST_NULL], utf8), name: 'sbNull' },
        { ...fromBytes(byteArray(ASCII), [ACONST_NULL]), name: 'snNull' },
        { name: 'cr', desc: '(IIIII)I', maxLocals: 10, maxStack: 8, code: range },
        { name: 'crNull', desc: '(II)I', maxLocals: 2, maxStack: 4, code: [ACONST_NULL, ILOAD, 0, ILOAD, 1, INVOKESTATIC, { c: COPY_OF_RANGE }, ARRAYLENGTH_, IRETURN] },
        ...KINDS.map((kind) => ({ name: `cl${kind.k}`, desc: '(III)I', maxLocals: 8, maxStack: 10, code: clone(kind) })),
        { name: 'clMulti', desc: '(III)I', maxLocals: 8, maxStack: 10, code: multi },
        { name: 'clStr', desc: '(III)I', maxLocals: 8, maxStack: 10, code: strings },
        // a Cloneable that is no array (an ArrayList, through its own clone's super.clone()), and a plain Object, which is not Cloneable
        { name: 'clList', desc: '()I', maxLocals: 0, maxStack: 4, code: [
          NEW, { c: ['class', LIST] }, DUP, INVOKESPECIAL, { c: m(LIST, '<init>', '()V') }, DUP, LDC_W, { c: ['string', 'x'] }, INVOKEVIRTUAL, { c: m(LIST, 'add', '(Ljava/lang/Object;)Z') }, POP,
          INVOKEVIRTUAL, { c: cloneOf(LIST) }, CHECKCAST, { c: ['class', LIST] }, INVOKEVIRTUAL, { c: m(LIST, 'size', '()I') }, IRETURN,
        ] },
        { name: 'clObject', desc: '()I', maxLocals: 0, maxStack: 2, code: [NEW, { c: ['class', 'java/lang/Object'] }, DUP, INVOKESPECIAL, { c: OBJECT_INIT }, INVOKEVIRTUAL, { c: cloneOf('java/lang/Object') }, POP, ICONST_0_, IRETURN] },
        { name: 'rx', desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: rect(RECT, RECT) },
        { name: 'rxSubThis', desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: rect(subRect, RECT) },
        { name: 'rxSubArg', desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: rect(RECT, subRect) },
        { name: 'rxNull', desc: '(IIIIIIII)I', maxLocals: 11, maxStack: 8, code: rect(RECT, null) },
        // on objects built from outside, the call alone: nothing allocated before it
        { name: 'rawS', desc: '(Ljava/lang/String;[BIILjava/lang/String;)V', maxLocals: 5, maxStack: 5, code: [ALOAD, 0, ALOAD, 1, ILOAD, 2, ILOAD, 3, ALOAD, 4, INVOKESPECIAL, { c: FROM_BYTES }, RETURN] },
        { name: 'rawC', desc: '([CII)[C', maxLocals: 3, maxStack: 3, code: [ALOAD, 0, ILOAD, 1, ILOAD, 2, INVOKESTATIC, { c: COPY_OF_RANGE }, ARETURN] },
        { name: 'rawK', desc: '([I)Ljava/lang/Object;', maxLocals: 1, maxStack: 1, code: [ALOAD, 0, INVOKEVIRTUAL, { c: cloneOf('[I') }, ARETURN] },
        { name: 'rawR', desc: `(L${RECT};L${RECT};)L${RECT};`, maxLocals: 2, maxStack: 2, code: [ALOAD, 0, ALOAD, 1, INVOKEVIRTUAL, { c: INTERSECTION }, ARETURN] },
      ] as AsmMethod[], modeName('CAlloc'), [], 'sun/reflect/MagicAccessorImpl');
      return made;
    };

    const numberOf = (cls: string, key: string): number => U32[(methodRecordAt(nJvm.loader.loadBoot(cls)!.methods.get(key)!.id) + METHOD_C_CALL) >>> 2]!;
    const counted = (name: string): CCallCount => cCallCounts().get(name)!;
    const valueOf = (o: Outcome): unknown => (o.kind === 'value' ? o.value : `${o.kind} ${o.kind === 'throw' ? o.cls : ''}`);

    it('each call that allocates has its call number in the C loop\'s Jvm', () => withVerify('library', () => {
      callers();
      // String(byte[], int, int, String) waits for the decoder's classes, which its own bytecode initialises
      sameInBothModes(callers(), 'sb2', '(II)I', [[0, ASCII.length]], []);
      expect(numberOf(STRING, '<init>([BIILjava/lang/String;)V')).toBe(C_CALL_STRING_FROM_BYTES);
      expect(numberOf(ARRAYS, 'copyOfRange([CII)[C')).toBe(C_CALL_COPY_OF_RANGE_CHARS);
      expect(numberOf('java/lang/Object', 'clone()Ljava/lang/Object;')).toBe(C_CALL_CLONE_ARRAY);
      expect(numberOf(RECT, `intersection(L${RECT};)L${RECT};`)).toBe(C_CALL_RECTANGLE_INTERSECTION);
    }));

    it('String(byte[], int, int, String): ASCII bytes in UTF-8\'s spellings finished in C, a new value, hash 0; a byte of 0x80 or more, other names, ranges outside and nulls left, the same in both modes', () => withVerify('library', () => {
      const before = counted('string_from_bytes');
      const wrong: string[] = [];
      const check = (name: string, bytes: readonly number[], accepted: boolean, slices: readonly number[]): void => {
        const tuples = ranges(bytes.length);
        const outs = sameInBothModes(callers(), name, '(II)I', tuples, slices);
        tuples.forEach(([off, len], i) => {
          const want = stringCase(bytes, accepted, off!, len!);
          if (want !== null && valueOf(outs[i]!) !== want) wrong.push(`${name}(${off}, ${len}): ${valueOf(outs[i]!)}, want ${want}`);
        });
        // one call that is finished and one that is left, where the set has them; the finished one's value within the
        // allocator's size classes (120 chars, 256 bytes), since a larger one is left whenever the large free list is not
        // empty (bdj_alloc leaves that list to TypeScript), as it is after some collections
        const easy = tuples.find(([o, l]) => l! <= 120 && stringCase(bytes, accepted, o!, l!) !== null);
        const hard = tuples.find(([o, l]) => stringCase(bytes, accepted, o!, l!) === null);
        if (easy) expect(callsIn(callers(), name, '(II)I', easy), `${name}(${easy})`).toBe(false);
        if (hard) expect(callsIn(callers(), name, '(II)I', hard), `${name}(${hard})`).toBe(true);
      };
      BYTE_SETS.forEach((b, k) => check(`sb${k}`, b, true, k % 4 === 0 ? [1, 7] : []));
      NAMES.forEach(([, accepted], k) => check(`sn${k}`, ASCII, accepted, k % 5 === 0 ? [2] : []));
      expect(wrong.slice(0, 8), `${wrong.length} differ`).toEqual([]);
      for (const name of ['sbNull', 'snNull']) {
        expect(sameInBothModes(callers(), name, '(II)I', [[0, 1]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
        expect(callsIn(callers(), name, '(II)I', [0, 1]), name).toBe(true);
      }
      // a 0x80 at each of eight places: left whenever the range holds it
      for (let k = 0; k < 8; k++) {
        expect(callsIn(callers(), `sb${5 + k}`, '(II)I', [0, 8]), `0x80 at ${k}`).toBe(true);
        if (k > 0) expect(callsIn(callers(), `sb${5 + k}`, '(II)I', [0, k]), `0x80 at ${k}, range before it`).toBe(false);
      }
      const after = counted('string_from_bytes');
      expect(after.done - before.done).toBeGreaterThan(100);
      expect(after.left - before.left).toBeGreaterThan(100);
    }));

    it('Arrays.copyOfRange(char[], int, int): to past the length padded with zeros, from at the length, from past to, negatives; finished in C or left, the same in both modes', () => withVerify('library', () => {
      const before = counted('copy_of_range_chars');
      const tuples: number[][] = [];
      // (len, mul, add, from, to)
      for (const len of [0, 1, 5, 16]) {
        for (const [from, to] of [[0, len], [0, len + 3], [len, len], [len, len + 2], [1, len], [0, 0], [1, 0], [2, 1], [-1, 2], [len + 1, len + 2], [INT_MIN, 0], [0, INT_MIN], [3, 3], [0, 4096]]) {
          tuples.push([len, 0x1357, -5, from!, to!]);
        }
      }
      tuples.push([3, 0x10001, 0xfffe, 0, 3], [8, 31, 0xd800, 2, 6]);
      const outs = sameInBothModes(callers(), 'cr', '(IIIII)I', tuples, [1, 3]);
      const want = ([len, mul, add, from, to]: number[]): number | null => {
        if (from! < 0 || from! > len! || to! < from!) return null;
        const codes = Array.from({ length: to! - from! }, (_, i) => (from! + i < len! ? (Math.imul(from! + i, mul!) + add!) & 0xffff : 0));
        return (Math.imul(hashOf(codes), 31) + codes.length) | 0;
      };
      const wrong = tuples.flatMap((t, i) => (want(t) !== null && valueOf(outs[i]!) !== want(t) ? [`cr(${t}): ${valueOf(outs[i]!)}, want ${want(t)}`] : []));
      expect(wrong).toEqual([]);
      for (const t of [[5, 3, 1, 0, 5], [5, 3, 1, 5, 5], [5, 3, 1, 2, 9], [0, 1, 1, 0, 0]]) expect(callsIn(callers(), 'cr', '(IIIII)I', t), `cr(${t})`).toBe(false);
      for (const t of [[5, 3, 1, 2, 1], [5, 3, 1, -1, 2], [5, 3, 1, 6, 7]]) expect(callsIn(callers(), 'cr', '(IIIII)I', t), `cr(${t})`).toBe(true);
      expect(sameInBothModes(callers(), 'crNull', '(II)I', [[0, 1]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
      expect(callsIn(callers(), 'crNull', '(II)I', [0, 1])).toBe(true);
      const after = counted('copy_of_range_chars');
      expect(after.done - before.done).toBeGreaterThan(50);
      expect(after.left - before.left).toBeGreaterThan(20);
    }));

    it('Object.clone of every primitive array kind, a String[], an int[][] (shallow) and empty arrays finished in C; an ArrayList and a plain Object left, the same in both modes', () => withVerify('library', () => {
      const before = counted('clone_array');
      const tuples = [[0, 1, 0], [1, 7, -3], [5, 0x10001, 0x7f], [33, -1, 0x12345678], [200, 977, 3]];
      for (const kind of KINDS) {
        sameInBothModes(callers(), `cl${kind.k}`, '(III)I', tuples, kind.k === 'J' || kind.k === 'Z' ? [1, 3] : []);
        expect(callsIn(callers(), `cl${kind.k}`, '(III)I', [5, 3, 1]), kind.k).toBe(false);
        expect(callsIn(callers(), `cl${kind.k}`, '(III)I', [0, 3, 1]), `${kind.k}, empty`).toBe(false);
      }
      // the copy of an int[]: elements i * mul + add, unchanged by the zeroed original
      const ints5 = Array.from({ length: 5 }, (_, i) => (Math.imul(i, 0x10001) + 0x7f) | 0);
      expect(sameInBothModes(callers(), 'clI', '(III)I', [[5, 0x10001, 0x7f]], [])[0]).toMatchObject({ kind: 'value', value: (Math.imul(hashOf(ints5), 31) + 5) | 0 });
      const multi = sameInBothModes(callers(), 'clMulti', '(III)I', tuples, [2]);
      // shallow: the copy's inner arrays are the original's, whose [0] became i * 7
      expect(multi.map(valueOf)).toEqual(tuples.map(([len]) => (Math.imul(hashOf(Array.from({ length: len! }, (_, i) => i * 7)), 31) + len!) | 0));
      sameInBothModes(callers(), 'clStr', '(III)I', tuples, [2]);
      expect(callsIn(callers(), 'clMulti', '(III)I', [4, 1, 1])).toBe(false);
      expect(callsIn(callers(), 'clStr', '(III)I', [4, 1, 1])).toBe(false);
      const left = counted('clone_array');
      expect(sameInBothModes(callers(), 'clList', '()I', [[]])[0]).toMatchObject({ kind: 'value', value: 1 });
      expect(sameInBothModes(callers(), 'clObject', '()I', [[]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/CloneNotSupportedException' });
      expect(callsIn(callers(), 'clList', '()I', [])).toBe(true);
      expect(callsIn(callers(), 'clObject', '()I', [])).toBe(true);
      const after = counted('clone_array');
      expect(after.done - before.done).toBeGreaterThan(100);
      expect(after.left - left.left).toBeGreaterThan(4);
      expect(after.done - left.done).toBe(0);
    }));

    it('Rectangle.intersection: disjoint, touching, nested, empty and negative sizes, coordinates near INT_MIN and INT_MAX, seeded; a subclass on either side and null left, the same in both modes', () => withVerify('library', () => {
      const before = counted('rectangle_intersection');
      const RECTS: readonly (readonly [number, number, number, number])[] = [
        [0, 0, 10, 10], [5, 5, 10, 10], [10, 0, 5, 5], [20, 20, 5, 5], [2, 2, 3, 3], [0, 0, 0, 0], [-5, -5, 3, 3], [0, 0, -4, 6],
        [INT_MIN, INT_MIN, INT_MAX, INT_MAX], [INT_MAX, INT_MAX, INT_MAX, INT_MAX], [INT_MIN, 0, 10, 10], [INT_MAX - 5, 0, 10, 1],
        [0, INT_MIN, 1, -1], [INT_MIN, INT_MIN, -1, -1], [INT_MAX, INT_MIN, INT_MIN, INT_MAX], [INT_MIN, INT_MIN, INT_MIN, INT_MIN],
      ];
      const r = rng(0x5ec7);
      const tuples: number[][] = RECTS.flatMap((a) => RECTS.map((b) => [...a, ...b]));
      for (let i = 0; i < 60; i++) tuples.push(Array.from({ length: 8 }, (_, k) => (k % 4 < 2 ? (r() % 200) - 100 : (r() % 120) - 20)));
      for (let i = 0; i < 20; i++) tuples.push(Array.from({ length: 8 }, () => randomInt(r)));
      const outs = sameInBothModes(callers(), 'rx', '(IIIIIIII)I', tuples, []);
      const want = ([x1, y1, w1, h1, x2, y2, w2, h2]: number[]): number => {
        const x = Math.max(x1!, x2!), y = Math.max(y1!, y2!);
        const w = Math.max(INT_MIN, Math.min(x1! + w1!, x2! + w2!) - x), h = Math.max(INT_MIN, Math.min(y1! + h1!, y2! + h2!) - y);
        return [x, y, w, h].reduce((f, v) => (Math.imul(f, 31) + v) | 0, 0);
      };
      const wrong = tuples.flatMap((t, i) => (valueOf(outs[i]!) !== want(t) ? [`rx(${t}): ${valueOf(outs[i]!)}, want ${want(t)}`] : []));
      expect(wrong.slice(0, 8), `${wrong.length} differ from the specification`).toEqual([]);
      sameInBothModes(callers(), 'rx', '(IIIIIIII)I', tuples.filter((_, i) => i % 9 === 0), [1, 3]);
      for (const t of [[0, 0, 10, 10, 5, 5, 10, 10], [0, 0, 10, 10, 20, 20, 5, 5], [INT_MIN, INT_MIN, INT_MAX, INT_MAX, INT_MAX, INT_MAX, INT_MAX, INT_MAX]]) {
        expect(callsIn(callers(), 'rx', '(IIIIIIII)I', t), `rx(${t})`).toBe(false);
      }
      const subs = tuples.filter((_, i) => i % 23 === 0);
      sameInBothModes(callers(), 'rxSubThis', '(IIIIIIII)I', subs, []);
      sameInBothModes(callers(), 'rxSubArg', '(IIIIIIII)I', subs, []);
      expect(callsIn(callers(), 'rxSubThis', '(IIIIIIII)I', [0, 0, 10, 10, 5, 5, 10, 10])).toBe(true);
      expect(callsIn(callers(), 'rxSubArg', '(IIIIIIII)I', [0, 0, 10, 10, 5, 5, 10, 10])).toBe(true);
      expect(sameInBothModes(callers(), 'rxNull', '(IIIIIIII)I', [[0, 0, 1, 1, 0, 0, 0, 0]])[0]).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
      expect(callsIn(callers(), 'rxNull', '(IIIIIIII)I', [0, 0, 1, 1, 0, 0, 0, 0])).toBe(true);
      const after = counted('rectangle_intersection');
      expect(after.done - before.done).toBeGreaterThan(300);
      expect(after.left - before.left).toBeGreaterThan(10);
    }));

    it('Rectangle\'s plain field calls (isEmpty, the copy constructor, setBounds both ways, reshape, setSize, resize): finished in C on a Rectangle, by the documentation\'s values; setBounds and setSize left on a subclass, whose reshape and resize they reach; null left; the same in both modes', () => withVerify('library', () => {
      const r = rng(0x7ec7);
      const EDGES: readonly (readonly number[])[] = [
        [0, 0, 10, 10, 5, 6, 7, 8], [1, 2, 0, 5, 9, 9, 0, 0], [1, 2, 5, 0, -3, -4, -5, -6], [1, 2, -1, 5, 0, 0, 1, 1], [3, 4, 5, -1, 1, 1, 1, 0],
        [INT_MIN, INT_MAX, INT_MAX, INT_MIN, INT_MAX, INT_MIN, INT_MIN, INT_MAX], [0, 0, 1, 1, INT_MAX, INT_MAX, INT_MAX, INT_MAX], [0, 0, INT_MIN, 1, 0, 0, 1, INT_MIN],
      ];
      const tuples: number[][] = [...EDGES.map((t) => [...t])];
      for (let i = 0; i < 24; i++) tuples.push(Array.from({ length: 8 }, (_, k) => (i % 3 === 0 ? randomInt(r) : (r() % 40) - (k % 4 < 2 ? 20 : 8))));
      const folded = (first: number, f: readonly number[]): number => f.reduce((v, n) => (Math.imul(v, 31) + n) | 0, first);
      // what the Java SE documentation says each leaves in the Rectangle read back, on a plain Rectangle
      const want: Record<FieldOp, (t: readonly number[]) => number> = {
        isEmpty: ([x, y, w, h]) => folded(w! <= 0 || h! <= 0 ? 1 : 0, [x!, y!, w!, h!]),
        copy: (t) => folded(0, t.slice(4)),
        setBoundsFrom: (t) => folded(0, t.slice(4)),
        setBounds: (t) => folded(0, t.slice(4)),
        reshape: (t) => folded(0, t.slice(4)),
        setSize: ([x, y, , , w, h]) => folded(0, [x!, y!, w!, h!]),
        resize: ([x, y, , , w, h]) => folded(0, [x!, y!, w!, h!]),
      };
      // the subclass's reshape adds 1 to x and its resize 1 to the width; setBounds and setSize call them
      const wantOver: Partial<Record<FieldOp, (t: readonly number[]) => number>> = {
        setBoundsFrom: ([, , , , x, y, w, h]) => folded(0, [(x! + 1) | 0, y!, w!, h!]),
        setBounds: ([, , , , x, y, w, h]) => folded(0, [(x! + 1) | 0, y!, w!, h!]),
        reshape: ([, , , , x, y, w, h]) => folded(0, [(x! + 1) | 0, y!, w!, h!]),
        setSize: ([x, y, , , w, h]) => folded(0, [x!, y!, (w! + 1) | 0, h!]),
        resize: ([x, y, , , w, h]) => folded(0, [x!, y!, (w! + 1) | 0, h!]),
      };
      const DESC = '(IIIIIIII)I';
      const delta = (op: FieldOp, run: () => void): CCallCount => {
        const before = counted(FIELD_COUNTERS[op]);
        run();
        const after = counted(FIELD_COUNTERS[op]);
        return { done: after.done - before.done, left: after.left - before.left, bytecode: after.bytecode - before.bytecode };
      };
      const wrong: string[] = [];
      const check = (name: string, outs: readonly Outcome[], f: (t: readonly number[]) => number): void => {
        tuples.forEach((t, i) => {
          if (valueOf(outs[i]!) !== f(t)) wrong.push(`${name}(${t}): ${valueOf(outs[i]!)}, want ${f(t)}`);
        });
      };
      for (const op of FIELD_OPS) {
        expect(numberOf(RECT, { isEmpty: 'isEmpty()Z', copy: `<init>(L${RECT};)V`, setBoundsFrom: `setBounds(L${RECT};)V`, setBounds: 'setBounds(IIII)V', reshape: 'reshape(IIII)V', setSize: 'setSize(II)V', resize: 'resize(II)V' }[op]), op).toBeGreaterThan(0);
        // a Rectangle, and a Rectangle or a subclass of one as the argument: every call finished
        const plain = delta(op, () => {
          check(`rf_${op}`, sameInBothModes(callers(), `rf_${op}`, DESC, tuples, [1, 3]), want[op]);
          check(`rf_${op}_SubArg`, sameInBothModes(callers(), `rf_${op}_SubArg`, DESC, tuples, []), want[op]);
        });
        expect(plain.done, `${op} done`).toBeGreaterThan(100);
        expect(plain.left, `${op} left`).toBe(0);
        // a subclass as the receiver (the copy's receiver is always the new Rectangle)
        const exact = op === 'setBoundsFrom' || op === 'setBounds' || op === 'setSize';
        const sub = delta(op, () => check(`rf_${op}_SubThis`, sameInBothModes(callers(), `rf_${op}_SubThis`, DESC, tuples, []), want[op]));
        const over = delta(op, () => {
          const outs = sameInBothModes(callers(), `rf_${op}_OverThis`, DESC, tuples, [2]);
          // reshape and resize called on the subclass are its own methods: only the calls that reach them through Rectangle are checked
          if (op !== 'reshape' && op !== 'resize') check(`rf_${op}_OverThis`, outs, wantOver[op] ?? want[op]);
          else check(`rf_${op}_OverThis`, outs, wantOver[op]!);
        });
        if (exact) {
          expect(sub.done + over.done, `${op} done on a subclass`).toBe(0);
          expect(sub.left, `${op} left on a subclass`).toBeGreaterThan(20);
          expect(over.left, `${op} left on an overriding subclass`).toBeGreaterThan(20);
        } else {
          expect(sub.left, `${op} left on a subclass`).toBe(0);
          expect(sub.done, `${op} done on a subclass`).toBeGreaterThan(20);
        }
        // null where a Rectangle is read: left, and the same NullPointerException; elsewhere `b` is not used
        const nulls = delta(op, () => {
          const out = sameInBothModes(callers(), `rf_${op}_Null`, DESC, [[1, 2, 3, 4, 5, 6, 7, 8]])[0]!;
          if (op === 'copy' || op === 'setBoundsFrom') expect(out, op).toMatchObject({ kind: 'throw', cls: 'java/lang/NullPointerException' });
          else expect(valueOf(out), op).toBe(want[op]([1, 2, 3, 4, 5, 6, 7, 8]));
        });
        if (op === 'copy' || op === 'setBoundsFrom') {
          expect(nulls.done, `${op} done with null`).toBe(0);
          expect(nulls.left, `${op} left with null`).toBeGreaterThan(0);
        }
      }
      expect(wrong.slice(0, 8), `${wrong.length} differ from the documentation`).toEqual([]);
    }));

    /** Arguments built afresh in a Jvm for one of the raw callers, and what to compare after the run (its result too). */
    type Raw = (jvm: Jvm, keep: <T>(v: T) => T) => { readonly args: readonly JValue[]; readonly state: (result: JValue | undefined) => unknown };
    const charArray = (jvm: Jvm, keep: <T>(v: T) => T, codes: readonly number[]): number => {
      const a = keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('C')), codes.length) as number);
      chars(a).set(codes);
      return a;
    };
    const rectangle = (jvm: Jvm, keep: <T>(v: T) => T, values: readonly number[]): number => {
      const o = keep(jvm.heap.newObject(jvm.loader.loadBoot(RECT)!) as number);
      RECT_FIELDS.forEach((f, i) => jvm.setField(o, f, 'I', values[i]!));
      return o;
    };
    const RAWS: readonly [string, string, string, Raw][] = [
      ['string_from_bytes', 'rawS', '(Ljava/lang/String;[BIILjava/lang/String;)V', (jvm, keep) => {
        const s = keep(jvm.heap.newObject(jvm.loader.loadBoot(STRING)!) as number);
        const b = keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('B')), ASCII.length) as number);
        bytes(b).set(ASCII);
        return { args: [s, b, 2, 9, keep(jvm.heap.newString('utf8'))], state: () => [jvm.heap.jsString(s), jvm.getField(s, 'hash', 'I')] };
      }],
      ['copy_of_range_chars', 'rawC', '([CII)[C', (jvm, keep) => ({
        args: [charArray(jvm, keep, text('copy of a range')), 3, 20],
        state: (r) => (typeof r === 'number' && r !== 0 ? [...chars(r)] : r),
      })],
      ['clone_array', 'rawK', '([I)Ljava/lang/Object;', (jvm, keep) => {
        const a = keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 40) as number);
        ints(a).set(Array.from({ length: 40 }, (_, i) => i * 0x01010101));
        return { args: [a], state: (r) => (typeof r === 'number' && r !== 0 ? [r !== a, ...ints(r)] : r) };
      }],
      ['rectangle_intersection', 'rawR', `(L${RECT};L${RECT};)L${RECT};`, (jvm, keep) => ({
        args: [rectangle(jvm, keep, [0, 0, 10, 10]), rectangle(jvm, keep, [4, -3, 20, 8])],
        state: (r) => (typeof r === 'number' && r !== 0 ? RECT_FIELDS.map((f) => jvm.getField(r, f, 'I')) : r),
      })],
    ];

    it('a refused allocation: with the fast path\'s room gone, each call is left with the receiver, the heap\'s use and its allocation count as they were, and TypeScript\'s result is the same', () => withVerify('library', () => {
      for (const [count, name, desc, raw] of RAWS) {
        const tm = callers().ts.methods.get(name + desc)!, nm = callers().nat.methods.get(name + desc)!;
        const runIn = (jvm: Jvm, starve: boolean): { state: unknown; seen: unknown; delta: [number, number] } => {
          const k = keepAlive(jvm);
          try {
            const b = raw(jvm, k.keep);
            if (jvm === tsJvm) {
              const o = runTs(tm, b.args);
              return { state: { kind: o.kind, state: b.state(o.kind === 'value' ? o.value : undefined) }, seen: null, delta: [0, 0] };
            }
            const was = counted(count);
            const words = (): number[] => [I32[HEAP_USED >>> 2]!, I32[HEAP_ALLOCATIONS >>> 2]!, U32[HEAP_TOP >>> 2]!];
            const start = { words: words(), state: JSON.stringify(b.state(undefined)) };
            const room = I32[HEAP_ROOM >>> 2]!;
            let seen: unknown = null;
            // no room in the fast path: bdj_alloc refuses every allocation; given back once the call has been left
            if (starve) I32[HEAP_ROOM >>> 2] = 0;
            let o;
            try {
              o = executeMethodNative(nJvm, native, nm, b.args, {
                thread: nThread,
                observe: (e) => {
                  if (!starve || seen !== null || e !== EXIT_CALL) return;
                  seen = { same: JSON.stringify({ words: words(), state: JSON.stringify(b.state(undefined)) }) === JSON.stringify(start) };
                  I32[HEAP_ROOM >>> 2] = room;
                },
              });
            } finally {
              if (starve && seen === null) I32[HEAP_ROOM >>> 2] = room;
            }
            const now = counted(count);
            return { state: { kind: o.exit === EXIT_RETURNED ? 'value' : 'other', state: b.state(o.exit === EXIT_RETURNED ? o.value : undefined) }, seen, delta: [now.done - was.done, now.left - was.left] };
          } finally {
            k.release();
          }
        };
        // warmed: resolved and quickened, so that the starved run makes the call and nothing else
        for (let i = 0; i < 2; i++) runIn(tsJvm, false), runIn(nJvm, false);
        const ts = runIn(tsJvm, false);
        const done = runIn(nJvm, false);
        expect(done.delta, `${name}, with room`).toEqual([1, 0]);
        expect(done.state, `${name}, with room`).toEqual(ts.state);
        const starved = runIn(nJvm, true);
        expect(starved.delta, `${name}, starved`).toEqual([0, 1]);
        expect(starved.seen, `${name}, starved`).toEqual({ same: true });
        expect(starved.state, `${name}, starved`).toEqual(ts.state);
      }
    }));
  });
});

// Last in the file. Neighbouring free spans are not merged, so once these loops have filled the heap with objects of
// one size, an allocation of another size may find no room until the heap is made again: every class and every
// method's code the tests below need is made first, while there is room, and the tests only run them.
describe('allocation', () => {
  /** The methods below, by name, in both modes. */
  const made = new Map<string, Pair>();
  let newAt = 0;

  beforeAll(() => {
    // <clinit>: a = new int[1]; a[0] = 42; 25,000 times new int[1024]; v = a[0]
    const cls = 'd/KeepsLocal';
    const clinit = asm([
      ICONST_0 + 1, NEWARRAY, 10, ASTORE, 0, ALOAD, 0, ICONST_0, BIPUSH, 42, 0x4f,
      ICONST_0, ISTORE, 1,
      { at: 'top' }, ILOAD, 1, SIPUSH, ...be2(25_000), { jump: IF_ICMPGE, to: 'end' },
      SIPUSH, 4, 0, NEWARRAY, 10, POP, IINC, 1, 1, { jump: GOTO, to: 'top' },
      { at: 'end' }, ALOAD, 0, ICONST_0, 0x2e, 0xff, 0xff, 0xff, RETURN,
    ]);
    // the three placeholder bytes before the return are putstatic
    const code: Code = [...clinit.slice(0, clinit.length - 4), PUTSTATIC, { c: ['field', cls, 'v', 'I'] }, RETURN];
    defineBoth([{ name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 2, maxStack: 4, code }], cls, [['v', 'I']]);
    made.set('v', defineBoth([{ name: 'v', desc: '()I', maxLocals: 0, code: [GETSTATIC, { c: ['field', cls, 'v', 'I'] }, IRETURN] }]));

    // for (i = 0; i < n; i++) { a = new int[1024]; a[0] = i; s += a[0]; } return s
    made.set('churn', defineBoth([{ name: 'churn', desc: '(I)I', maxLocals: 3, maxStack: 4, code: asm([
      ICONST_0, ISTORE, 1, ICONST_0, ISTORE, 2,
      { at: 'top' }, ILOAD, 2, ILOAD, 0, { jump: IF_ICMPGE, to: 'end' },
      SIPUSH, 4, 0, NEWARRAY, 10, DUP, ICONST_0, ILOAD, 2, 0x4f, ICONST_0, 0x2e, ILOAD, 1, IADD, ISTORE, 1,
      IINC, 2, 1, { jump: GOTO, to: 'top' },
      { at: 'end' }, ILOAD, 1, IRETURN,
    ]) }]));

    // a = null; for (;;) { b = new Object[2]; b[0] = a; b[1] = new int[1 << 20]; a = b; }
    made.set('hog', defineBoth([{ name: 'hog', desc: '()I', maxLocals: 2, maxStack: 4, code: [
      ACONST_NULL, ASTORE, 0,
      ICONST_0 + 2, ANEWARRAY, { c: ['class', 'java/lang/Object'] }, ASTORE, 1,
      ALOAD, 1, ICONST_0, ALOAD, 0, AASTORE,
      ALOAD, 1, ICONST_0 + 1, LDC_W, { c: ['int', 1 << 20] }, NEWARRAY, 10, AASTORE,
      ALOAD, 1, ASTORE, 0, GOTO, ...be2(3 - 28),
    ] }]));
    made.set('k', defineBoth([{ name: 'k', desc: '()I', maxLocals: 0, code: [SIPUSH, 4, 0, NEWARRAY, 10, ARRAYLENGTH, IRETURN] }]));

    // objects of 16 + 61 * 8 = 504 bytes, past the C allocator's size classes: made and dropped, then made and kept
    const big = 'd/Big';
    defineBoth([], big, [], undefined, { instanceFields: [...Array.from({ length: 60 }, (_, i) => [`l${i}`, 'J'] as [string, string]), ['next', OBJ]] });
    // what the error is made of
    for (const jvm of [tsJvm, nJvm]) for (const name of ['java/lang/String', 'java/lang/OutOfMemoryError', '[I', '[Ljava/lang/Object;']) jvm.loader.loadBoot(name);
    const churn = asm([
      ICONST_0, ISTORE, 1,
      { at: 'top' }, ILOAD, 1, ILOAD, 0, { jump: IF_ICMPGE, to: 'end' },
      NEW, 0xfe, 0xfe, POP, IINC, 1, 1, { jump: GOTO, to: 'top' },
      { at: 'end' }, ILOAD, 1, IRETURN,
    ]);
    newAt = churn.indexOf(NEW);
    const churnCode: Code = [...churn.slice(0, newAt), NEW, { c: ['class', big] }, ...churn.slice(newAt + 3)];
    // a = null; for (;;) { b = new Big; b.next = a; a = b; }
    const keepCode: Code = [ACONST_NULL, ASTORE, 0, NEW, { c: ['class', big] }, DUP, ALOAD, 0, PUTFIELD, { c: ['field', big, 'next', OBJ] }, ASTORE, 0, GOTO, ...be2(3 - 14)];
    made.set('objects', defineBoth([
      { name: 'churn', desc: '(I)I', maxLocals: 2, maxStack: 3, code: churnCode },
      { name: 'keep', desc: '()I', maxLocals: 1, maxStack: 3, code: keepCode },
    ]));
    for (const pair of made.values()) for (const m of pair.nat.methods.values()) if (m.code !== null && m.cls.loader === null) codeFor(m);
  });

  it('an initialiser that allocates past the heap keeps what its own locals hold across the collections', () => {
    expect(sameInBothModes(made.get('v')!, 'v', '()I', [[], []])).toEqual([{ kind: 'value', value: 42 }, { kind: 'value', value: 42 }]);
  });

  it('a loop that allocates far more than the heap holds: no room, a collection, the instruction again', () => {
    const pair = made.get('churn')!;
    const n = 100_000;
    const want = { kind: 'value', value: ((n * (n - 1)) / 2) | 0 };
    // 400 MB of arrays through a heap that starts at 32: collections run in each mode
    let before = collectionCount();
    expect(runTs(pair.ts.methods.get('churn(I)I')!, [n])).toEqual(want);
    const tsCollections = collectionCount() - before;
    before = collectionCount();
    expect(runNative(pair.nat.methods.get('churn(I)I')!, [n])).toMatchObject(want);
    const cCollections = collectionCount() - before;
    console.log(`allocation loop: ${tsCollections} collections in TypeScript, ${cCollections} in C`);
    expect(tsCollections).toBeGreaterThanOrEqual(2);
    expect(cCollections).toBeGreaterThanOrEqual(2);
  });

  it('a loop that keeps all it allocates ends in OutOfMemoryError in both modes, at the same instruction', () => {
    // whole runs only: each run fills the heap with arrays of 4 MiB
    const [o] = sameInBothModes(made.get('hog')!, 'hog', '()I', [[]], []);
    expect(o).toEqual({ kind: 'throw', cls: 'java/lang/OutOfMemoryError', message: 'Java heap space', pc: 21 });
    // and the heap is usable after: what the loop kept is garbage now
    tsJvm.collect();
    expect(sameInBothModes(made.get('k')!, 'k', '()I', [[]])[0]).toEqual({ kind: 'value', value: 1024 });
  });

  it('objects by new: a loop through no room, a collection and the instruction again; one that keeps them ends in OutOfMemoryError', () => {
    tsJvm.collect();
    const pair = made.get('objects')!;
    const n = 800_000;
    let before = collectionCount();
    expect(runTs(pair.ts.methods.get('churn(I)I')!, [n])).toEqual({ kind: 'value', value: n });
    const tsCollections = collectionCount() - before;
    before = collectionCount();
    expect(runNative(pair.nat.methods.get('churn(I)I')!, [n])).toMatchObject({ kind: 'value', value: n });
    const cCollections = collectionCount() - before;
    console.log(`object allocation loop: ${tsCollections} collections in TypeScript, ${cCollections} in C`);
    expect(tsCollections).toBeGreaterThanOrEqual(2);
    expect(cCollections).toBeGreaterThanOrEqual(2);
    expect(blockWord(pair.nat.methods.get('churn(I)I')!, newAt).word).toBe(QUICK_NEW);
    // whole runs only, as for the arrays above
    expect(sameInBothModes(pair, 'keep', '()I', [[]], [])[0]).toEqual({ kind: 'throw', cls: 'java/lang/OutOfMemoryError', message: 'Java heap space', pc: 3 });
  });
});


