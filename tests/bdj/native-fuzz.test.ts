/*
 * Original code for Seikou: seeded random methods run in the C loop, to show that code the structural check accepts
 * never reaches outside its frame. Each method is made from the instructions the loop carries out, mostly with
 * operand stack depths that agree (so that many pass the check), sometimes not; it goes through codeFor, which runs
 * the check; every accepted one is run with a budget, its frame placed in the middle of the thread's values area and
 * every other slot of the area filled with canary values, which must be unchanged after the run. A run may end only
 * at its budget, a return, or an exception the loop names (ArithmeticException, or VerifyError for a forged ret):
 * never with UNSUPPORTED, never with a trap.
 *
 * A second generator makes methods of the object and array instructions, the operands of their quick forms written
 * by the test (as the driver would write them, through quickenInBlock), its reference constants pointing anywhere:
 * at objects of a sandbox, at their middles and headers, misaligned, at the block's header, past its top. Values of
 * every kind are used as references (ints, longs split, references to the wrong class, arrays of the wrong kind), and
 * arrays' lengths are forged by writing a long field "through" a reference 8 bytes before an array, over its header.
 * Writes inside Java objects are allowed (the loop does not type values, as the TypeScript interpreter does not);
 * what must hold is that nothing else changes: no trap, the canaries around the frame, the block's header words
 * (but for the allocator's own), the start bitmap gaining only the objects allocated and the mark bitmap untouched,
 * the memory above HEAP_TOP still zero, and the block's header still one Block.attach accepts. The sandbox and every
 * table the methods need are made before any of them runs, so that references into the sandbox never reach a table.
 *
 * A third generator makes call graphs run through the driver: static calls among a class's methods (recursion to the
 * frame limit included), virtual, special and interface calls on new objects and on whatever the stack holds, a
 * native that returns or throws (its marker frame pushed by the loop), synchronized methods, athrow of exceptions, of objects that are no Throwable, of null
 * and of forged references, monitor instructions, and random exception tables (overlapping ranges, ranges that cover
 * their own handler, catch classes that are no exception or do not exist). At every exit of the loop the thread's
 * frame records must be consistent; the run must end without a trap and with the thread empty, and the block's header
 * must still be one Block.attach accepts. Classes of their own (made after the others, with a random sequence of their
 * own) also call natives that take references, handing them whatever the stack holds (ints, half a long, objects):
 * the natives must see only null and objects, and the header past the allocator's words must not change.
 *
 * A fourth part calls the kernel exports (CRC-32 and Adler-32 over a byte[]) with array references at random offsets
 * around real objects of every kind, past HEAP_TOP, and inside byte[]s over headers written there, and with ranges of
 * every sign and size: each call must answer the refusal an independent check of the reference and range gives, or
 * the right sum, and the block below HEAP_TOP but the result area must hash the same before and after. A fifth
 * calls the drawing kernels (bdj_blend, bdj_fill) the same way, over int[]s, headers forged in them, other arrays,
 * the stream arena and past the top, with rows inside, cut and wrapping and the destination often the source: each
 * must answer the refusal an independent check gives, and the block must then equal a model of it on which
 * graphics.ts's own blend drew the rows of every call that was not refused, nothing else. A sixth calls the pixel
 * kernels (bdj_pixels_direct, bdj_pixels_indexed, bdj_png_row) the same way, over int[]s and byte[]s, headers forged in
 * them, boolean[]s and other arrays, with shifts, masks, kinds, column steps and ranges of every sign and size, the
 * destination often the source: each must answer the refusal an independent check gives, and the block must then
 * equal a model on which this file converted the pixels of every call that was not refused, in the kernels' order.
 * A seventh calls the plane copy (bdj_plane_copy, whose plane in WebAssembly is a Java int[] standing in for the
 * host's) the same way, with sources forged as above, the plane itself among them, planes that are null, misaligned
 * or too large, rectangles in and out of the plane, and strides of every sign and size: each must answer the refusal
 * an independent check gives, and the block must then equal a model on which graphics-plane.ts's loop copied the rows
 * of every call that was not refused, with its count of opaque pixels in RESULT_COUNT, nothing else.
 * Every part that compares the block across calls leaves out the module's C stack, which any export may write (a
 * frame of a function clang did not inline), and the loop's C call counters, and only them: where they lie is read from
 * the module (nativeStackRange, nativeFixedData).
 *
 * BDJ_FUZZ_METHODS sets how many methods (default 20,000), BDJ_FUZZ_OBJECT_METHODS how many of the second kind
 * (default 5,000), BDJ_FUZZ_CALL_METHODS how many of the third (default 1,200) and BDJ_FUZZ_REF_CALL_METHODS how many of its natives' (default 400), BDJ_FUZZ_SEED the seed.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass, JMethod } from '@seikou/bdj/jvm/loader';
import { I32, MONITOR_VALUES, U32, U8, allocate, check, createHeapOn, heapBlockSizes, instanceBytes, resetHeap, type HeapSizes } from '@seikou/bdj/jvm/store';
import { Block, memoryBacking as backingOf } from '@seikou/bdj/jvm/block';
import { Q_GETFIELD, Q_GETSTATIC, Q_PUTFIELD, Q_PUTSTATIC, fieldKind, resolveClass, resolveField } from '@seikou/bdj/jvm/interpreter';
import { executeMethodNative, quickenInBlock } from '@seikou/bdj/jvm/native/driver';
import { JThread } from '@seikou/bdj/jvm/threads';
import type { JValue } from '@seikou/bdj/jvm/values';
import { monitorOf } from '@seikou/bdj/jvm/object';
import { KIND_SLOTS, OPCODE_LENGTH, OPCODE_POPS, OPCODE_PUSHES } from '@seikou/bdj/jvm/native/code-check';
import {
  BLEND_FLIP_X, BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR, PIXELS_BYTES, PIXELS_NO_ALPHA, PNG_ROW_BYTES, PNG_ROW_RGB, PNG_ROW_RGBA, KERNEL_BAD_ARGUMENT, STREAM_ARENA, KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE, KERNEL_BAD_STREAM, KERNEL_OK, RESULT_IN, RESULT_OUT, RESULT_SUM, INFLATE_WINDOW_BYTES, STREAM_SLOTS, STREAMS_MAX, EXIT_BUDGET, EXIT_CALL, EXIT_MONITOR, METHOD_C_CALL, FRAME_HOLDS_LOCK, FRAME_MARKER, HEAP_MONITORS, HEAP_MONITORS_CAPACITY, MONITOR_COUNT, MONITOR_ENTRY_BYTES, MONITOR_FLAGS, MONITOR_OBJECT, MONITOR_OWNER, MONITOR_QUEUED, OBJECT_MONITOR, METHOD_CODE_LENGTH, METHOD_FLAGS, METHOD_IS_LIVE, THREAD_MAX_FRAMES, EXIT_NO_ROOM, EXIT_RESOLVE, EXIT_RETURNED, EXIT_THROW, EXIT_THROW_NEW, HEAP_ALLOCATIONS, HEAP_HEADER_BYTES, HEAP_HEADS, HEAP_LARGE_HEAD, HEAP_MARKS,
  HEAP_MARKS_BYTES, HEAP_RESULT, RESULT_BYTES, RESULT_COUNT, STREAM_SLOT_BYTES, HEAP_ROOM, HEAP_SIZE, HEAP_STARTS, HEAP_STARTS_BYTES, HEAP_TOP, HEAP_USED, QUICK_ANEWARRAY, QUICK_CHECKCAST, QUICK_INSTANCEOF,
  QUICK_LDC, QUICK_LDC2_W, QUICK_LDC_W, QUICK_NEW, QUICK_NEWARRAY, THROW_NEW_ARITHMETIC, THROW_NEW_ARRAY_INDEX, THROW_NEW_ARRAY_STORE,
  THROW_NEW_CLASS_CAST, THROW_NEW_NEGATIVE_ARRAY_SIZE, THROW_NEW_NULL_POINTER, THROW_NEW_VERIFY, THROW_NEW_WRONG_RETURN,
} from '@seikou/bdj/jvm/native/layout';
import { loadNativeModule, type WasmNativeModule } from '@seikou/bdj/jvm/native/module';
import { codeFor, codeRejection, forceMidWorkCollections, methodRecordAt } from '@seikou/bdj/jvm/native/tables';
import { resultWord } from '@seikou/bdj/jvm/native/kernels';
import { alphaBlend, applyComposite } from '@seikou/bdj/jvm/natives/intrinsics/graphics';
import { adler32, crc32 } from '@seikou/bdj/jvm/zip';
import { closeStream, openStream, type NativeStream } from '@seikou/bdj/jvm/native/streams';
import { createNativeThread, growNativeThread, nativeFrame, nativeRecord, popNativeFrame, pushNativeFrame, slotAddress } from '@seikou/bdj/jvm/native/threads-native';
import { VirtualClock, assembleClass, type AsmMethod, type Const } from '../helpers/jvm-asm';
import { apartFromJarSlot, nativeFixedData, nativeStackRange, readNativeModule } from '../helpers/bdj-native';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../packages/bdj-classlib/libbluray-j2se.jar'),
  jar('../../packages/bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../packages/bdj-classlib/rt-bdj.jar'),
];
const SIZES: HeapSizes = { initial: 32 * 1024 * 1024, max: 128 * 1024 * 1024 };
const METHODS = Number(process.env['BDJ_FUZZ_METHODS'] ?? 20_000);
const OBJECT_METHODS = Number(process.env['BDJ_FUZZ_OBJECT_METHODS'] ?? 5_000);
const DRIVEN_METHODS = Number(process.env['BDJ_FUZZ_DRIVEN_METHODS'] ?? 1_500);
const SEED = Number(process.env['BDJ_FUZZ_SEED'] ?? 20261214);
/** Instructions each run may take. */
const BUDGET = 3000;
/** Slots of canaries below the frame. */
const BELOW = 40;
/** Slots of canaries above the frame, at least. */
const ABOVE = 40;
const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

/** A seeded generator (mulberry32). */
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const be2 = (v: number): number[] => [(v >>> 8) & 0xff, v & 0xff];
const be4 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

/**
 * One instruction of a method being made: its bytes once its pc and its targets' pcs are known, the depth that comes
 * out of it, and the depth each of its targets wants (filled in when the method is finished: an instruction made
 * with that depth before it, if there is one).
 */
interface Ins {
  readonly bytes: (pc: number, target: (k: number) => number) => Item[];
  /** Its length at a pc (a switch's padding depends on it). */
  readonly size: (pc: number) => number;
  /** The depths its targets need, one per target; resolved to instruction indices by `resolve`. */
  readonly wants: number[];
  targets: number[];
}

/** What a generator entry sees: the random source, the method's limits and the depth before the instruction. */
interface Ctx {
  readonly r: (n: number) => number;
  readonly maxLocals: number;
  readonly maxStack: number;
  readonly depth: number;
  /** The return instruction the method's descriptor names (ireturn 0xac to return 0xb1). */
  readonly ret: number;
}

/**
 * A kind of instruction the generator makes: `make` answers the instruction and the depth after it, or null when it
 * cannot be made at this depth. Every instruction the C loop carries out has an entry here; one it comes to carry out
 * gets one too.
 */
interface Entry {
  readonly name: string;
  readonly weight: number;
  readonly make: (c: Ctx) => { ins: Ins; after: number } | null;
}

/** A byte of code, or a constant-pool operand (2 bytes, or 1 for ldc) the assembler fills in. */
type Item = number | { readonly c: Const } | { readonly c1: Const };
/** The bytes `items` take. */
const itemBytes = (items: readonly Item[]): number => items.reduce<number>((n, x) => n + (typeof x === 'number' ? 1 : 'c' in x ? 2 : 1), 0);
const fixed = (bytes: Item[], wants: number[] = []): Ins => ({ bytes: () => bytes, size: () => itemBytes(bytes), wants, targets: [] });
/** An instruction of fixed stack effect from code-check's tables, if it fits the depth. */
const effect = (c: Ctx, op: number, bytes: Item[]): { ins: Ins; after: number } | null => {
  const after = c.depth - OPCODE_POPS[op]! + OPCODE_PUSHES[op]!;
  if (c.depth < OPCODE_POPS[op]! || after > c.maxStack) return null;
  return { ins: fixed(bytes), after };
};
/** A local index of `slots` slots, mostly valid, sometimes at the edge. */
const localIndex = (c: Ctx, slots: number): number | null => (c.maxLocals < slots ? null : c.r(4) === 0 ? c.maxLocals - slots : c.r(c.maxLocals - slots + 1));
/** A branch of opcode `op` (2-byte or, for goto_w and jsr_w, 4-byte offset) with fixed effect, its target wanting `want`. */
const branch = (c: Ctx, op: number, wide: boolean, pushOnTarget = 0): { ins: Ins; after: number } | null => {
  const pops = OPCODE_POPS[op]!;
  if (c.depth < pops || c.depth - pops + pushOnTarget > c.maxStack) return null;
  const after = c.depth - pops;
  const ins: Ins = {
    bytes: (pc, target) => [op, ...(wide ? be4(target(0) - pc) : be2(target(0) - pc))],
    size: () => (wide ? 5 : 3),
    wants: [after + pushOnTarget],
    targets: [],
  };
  return { ins, after };
};

const KINDS = [0, 1, 2, 3, 4];
const ENTRIES: readonly Entry[] = [
  { name: 'constant', weight: 8, make: (c) => {
    const op = [0x01, 0x02, 0x03, 0x08, 0x09, 0x0a, 0x0b, 0x0d, 0x0e, 0x0f, 0x10, 0x11][c.r(12)]!;
    const bytes = op === 0x10 ? [op, c.r(256)] : op === 0x11 ? [op, c.r(256), c.r(256)] : [op];
    return effect(c, op, bytes);
  } },
  { name: 'load', weight: 8, make: (c) => {
    const k = KINDS[c.r(5)]!;
    const i = localIndex(c, KIND_SLOTS[k]!);
    if (i === null) return null;
    const op = 0x15 + k;
    const form = c.r(3);
    const bytes = form === 0 && i < 4 ? [0x1a + 4 * k + i] : form <= 1 && i < 256 ? [op, i] : [0xc4, op, ...be2(i)];
    return effect(c, op, bytes);
  } },
  { name: 'store', weight: 8, make: (c) => {
    const k = KINDS[c.r(5)]!;
    const i = localIndex(c, KIND_SLOTS[k]!);
    if (i === null) return null;
    const op = 0x36 + k;
    const form = c.r(3);
    const bytes = form === 0 && i < 4 ? [0x3b + 4 * k + i] : form <= 1 && i < 256 ? [op, i] : [0xc4, op, ...be2(i)];
    return effect(c, op, bytes);
  } },
  { name: 'iinc', weight: 3, make: (c) => {
    const i = localIndex(c, 1);
    if (i === null) return null;
    return effect(c, 0x84, c.r(2) === 0 && i < 256 ? [0x84, i, c.r(256)] : [0xc4, 0x84, ...be2(i), c.r(256), c.r(256)]);
  } },
  { name: 'stack', weight: 6, make: (c) => { const op = 0x57 + c.r(9); return effect(c, op, [op]); } },
  { name: 'arithmetic', weight: 12, make: (c) => {
    let op = 0x60 + c.r(0x99 - 0x60);
    if (op === 0x84) op = 0x60;
    return effect(c, op, [op]);
  } },
  { name: 'conditional', weight: 6, make: (c) => branch(c, [0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e, 0x9f, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xc6, 0xc7][c.r(16)]!, false) },
  { name: 'goto', weight: 3, make: (c) => (c.r(3) === 0 ? branch(c, 0xc8, true) : branch(c, 0xa7, false)) },
  { name: 'jsr', weight: 2, make: (c) => (c.r(2) === 0 ? branch(c, 0xc9, true, 1) : branch(c, 0xa8, false, 1)) },
  { name: 'ret', weight: 2, make: (c) => {
    const i = localIndex(c, 1);
    if (i === null) return null;
    return effect(c, 0xa9, c.r(2) === 0 && i < 256 ? [0xa9, i] : [0xc4, 0xa9, ...be2(i)]);
  } },
  { name: 'subroutine entry', weight: 2, make: (c) => {
    // what a subroutine starts with: the return address into a local
    const i = localIndex(c, 1);
    if (i === null || c.depth < 1) return null;
    return { ins: fixed(i < 4 ? [0x4b + i] : i < 256 ? [0x3a, i] : [0xc4, 0x3a, ...be2(i)]), after: c.depth - 1 };
  } },
  { name: 'tableswitch', weight: 2, make: (c) => {
    if (c.depth < 1) return null;
    const count = 1 + c.r(4);
    const low = [INT_MIN, INT_MAX - count + 1, -5, c.r(2) === 0 ? 0 : (c.r(65536) - 32768) | 0][c.r(4)]!;
    const ins: Ins = {
      bytes: (pc, target) => {
        const pad = 3 - (pc & 3);
        const out = [0xaa, ...new Array<number>(pad).fill(0), ...be4(target(0) - pc), ...be4(low), ...be4((low + count - 1) | 0)];
        for (let k = 1; k <= count; k++) out.push(...be4(target(k) - pc));
        return out;
      },
      size: (pc) => 1 + (3 - (pc & 3)) + 12 + 4 * count,
      wants: new Array<number>(count + 1).fill(c.depth - 1),
      targets: [],
    };
    return { ins, after: c.depth - 1 };
  } },
  { name: 'lookupswitch', weight: 2, make: (c) => {
    if (c.depth < 1) return null;
    const keys = [...new Set([INT_MIN, INT_MAX, 0, -1, 7, (c.r(1 << 16) << 15) | 0].filter(() => c.r(2) === 0))].sort((a, b) => a - b);
    const ins: Ins = {
      bytes: (pc, target) => {
        const pad = 3 - (pc & 3);
        const out = [0xab, ...new Array<number>(pad).fill(0), ...be4(target(0) - pc), ...be4(keys.length)];
        keys.forEach((k, i) => out.push(...be4(k), ...be4(target(i + 1) - pc)));
        return out;
      },
      size: (pc) => 1 + (3 - (pc & 3)) + 8 + 8 * keys.length,
      wants: new Array<number>(keys.length + 1).fill(c.depth - 1),
      targets: [],
    };
    return { ins, after: c.depth - 1 };
  } },
  // the method's own return mostly; any other now and then, which the code check rejects
  { name: 'return', weight: 2, make: (c) => { const op = c.r(4) === 0 ? 0xac + c.r(6) : c.ret; return effect(c, op, [op]); } },
];

/** Where a made method's instructions start and the operand stack depth before each (makeMethod's `layout`). */
interface Layout {
  pcs: number[];
  before: number[];
}

/** A method descriptor of no arguments for each return instruction, from ireturn (0xac). */
const RETURN_DESCS = ['()I', '()J', '()F', '()D', '()Ljava/lang/Object;', '()V'];
/** A constant of each return instruction's kind, from ireturn. */
const RETURN_CONSTANTS = [0x03, 0x09, 0x0b, 0x0e, 0x01];

/**
 * A random method's code made from `entries`: instructions with their branches resolved to instructions of the depth
 * they want. With `layout`, the instructions' pcs and depths are written into it. The method takes no arguments and
 * ends by `fixedRet` (ireturn 0xac to return 0xb1; by default one of them at random), as its descriptor says.
 */
function makeMethod(r: (n: number) => number, name: string, entries: readonly Entry[] = ENTRIES, layout?: Layout, fixedRet?: number): AsmMethod {
  const total = entries.reduce((n, e) => n + e.weight, 0);
  const maxLocals = r(5) === 0 ? 250 + r(60) : 1 + r(8);
  const maxStack = 1 + r(10);
  let ret = fixedRet ?? 0xac + r(6);
  // a long or a double needs two slots of stack to be returned
  if (maxStack < 2 && (ret === 0xad || ret === 0xaf)) ret = 0xb1;
  const list: Ins[] = [];
  const before: number[] = [];
  let depth = 0;
  for (let n = 4 + r(40); n > 0; n--) {
    let made: { ins: Ins; after: number } | null = null;
    for (let tries = 0; tries < 10 && made === null; tries++) {
      let pick = r(total);
      let e = entries[0]!;
      for (const x of entries) {
        if (pick < x.weight) {
          e = x;
          break;
        }
        pick -= x.weight;
      }
      made = e.make({ r, maxLocals, maxStack, depth, ret });
    }
    if (made === null) continue;
    list.push(made.ins);
    before.push(depth);
    depth = made.after;
  }
  // the last instruction: the method's return, its value pushed first when the stack has too few slots for one
  const slots = ret === 0xb1 ? 0 : ret === 0xad || ret === 0xaf ? 2 : 1;
  list.push(fixed(depth >= slots ? [ret] : [...Array<number>(depth).fill(0x57), RETURN_CONSTANTS[ret - 0xac]!, ret]));
  before.push(depth);
  // each target: an instruction made with the depth it wants, mostly; any instruction now and then
  for (const ins of list) {
    ins.targets = ins.wants.map((want) => {
      const fits = before.flatMap((d, k) => (d === want ? [k] : []));
      return fits.length > 0 && r(8) !== 0 ? fits[r(fits.length)]! : r(list.length);
    });
  }
  const pcs: number[] = [];
  let pc = 0;
  for (const ins of list) {
    pcs.push(pc);
    pc += ins.size(pc);
  }
  const code = list.flatMap((ins, k) => ins.bytes(pcs[k]!, (t) => pcs[ins.targets[t]!]!));
  if (layout) {
    layout.pcs = pcs;
    layout.before = before;
  }
  return { name, desc: RETURN_DESCS[ret - 0xac]!, maxLocals, maxStack, code };
}

let native: WasmNativeModule;
let jvm: Jvm;
let thread: JThread;
/**
 * Where the module's C stack lies, [from, to) (nativeStackRange): every export may write there, a frame of a function
 * clang did not inline included, so the parts that compare the block across calls leave this range out (and, of the
 * module's data, only the C call counters: fixedData).
 */
let stack: readonly [number, number];
/** The module's static data that no call changes: below its stack, its C call counters left out (nativeFixedData). */
let fixedData: (readonly [number, number])[];

/** A heap, module, virtual machine and native thread of their own, made afresh. */
async function freshHeap(): Promise<void> {
  resetHeap();
  const bytes = readNativeModule();
  stack = nativeStackRange(bytes);
  fixedData = nativeFixedData(bytes);
  native = await loadNativeModule(bytes, heapBlockSizes(SIZES));
  createHeapOn(SIZES, backingOf(native.memory));
  const clock = new VirtualClock();
  jvm = new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, native });
  thread = new JThread(3_000_000, null);
  expect(createNativeThread(jvm, thread)).not.toBeNull();
}

/** Gives the heap, the virtual machine and the thread up. */
function dropHeap(): void {
  thread.native?.finish();
  jvm.dispose();
  resetHeap();
}

beforeAll(freshHeap, 120_000);
afterAll(dropHeap);

/** A method's name, code and limits, for a message. */
function describeMethod(cls: string, am: AsmMethod): string {
  const code = (am.code ?? []).map((b) => (typeof b === 'number' ? b.toString(16).padStart(2, '0') : JSON.stringify('c' in b ? b.c : b.c1, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)))).join(' ');
  return `${cls}.${am.name} [${code}] max_locals ${am.maxLocals} max_stack ${am.maxStack}`;
}

/** The first offset below `top` at which `model` and the block differ, the C stack left out; -1 when they agree. */
function differsApartFromStack(model: Uint8Array, top: number): number {
  const [s0, s1] = stack;
  for (const [a, b] of [[0, Math.min(s0, top)], [Math.min(s1, top), top]] as const) {
    if (Buffer.compare(model.subarray(a, b), U8.subarray(a, b)) === 0) continue;
    let at = a;
    while (model[at] === U8[at]) at++;
    return at;
  }
  return -1;
}

/** The canary for slot `i`: two words no instruction of these methods writes by chance. */
const canary = (i: number): [number, number] => [(0xc0de0000 ^ i) >>> 0, 0x5afe5afe];

/**
 * Runs `m` in C on the thread with its frame between canaries; the exit kind, or a description of what went wrong.
 * `window` narrows the slots taken as the frame's (to show that the canaries see a write).
 */
function runBetweenCanaries(m: JMethod, window?: number): { exit: number; exitA: number } | string {
  const frameSlots = window ?? Math.max(m.code!.maxLocals, m.argSlots) + m.code!.maxStack;
  const needed = BELOW + frameSlots + ABOVE;
  if (nativeRecord(thread).valuesLimit < needed && growNativeThread(thread, needed, 1) !== 'grown') return 'no room to grow the thread';
  if (pushNativeFrame(thread, m, BELOW) !== 'pushed') return 'the frame was not pushed';
  const limit = nativeRecord(thread).valuesLimit;
  const outside = (i: number): boolean => i < BELOW || i >= BELOW + frameSlots;
  // the values area is one table: slot i's words are at its start plus 2 i
  const first = slotAddress(thread, 0) >>> 2;
  const u32 = U32;
  for (let i = 0; i < limit; i++) {
    if (!outside(i)) continue;
    const [lo, hi] = canary(i);
    u32[first + 2 * i] = lo;
    u32[first + 2 * i + 1] = hi;
  }
  let exit: number;
  try {
    exit = native.run(thread.native!.at, BUDGET);
  } catch (e) {
    popNativeFrame(thread);
    return `trapped: ${(e as Error).message}`;
  }
  const rec = nativeRecord(thread);
  const changed: number[] = [];
  const after = U32;
  for (let i = 0; i < limit; i++) {
    if (!outside(i)) continue;
    const [lo, hi] = canary(i);
    if (after[first + 2 * i] !== lo || after[first + 2 * i + 1] !== hi) changed.push(i);
  }
  popNativeFrame(thread);
  if (changed.length > 0) return `canaries changed at slots ${changed.slice(0, 8).join(', ')} (the frame is ${BELOW} to ${BELOW + frameSlots})`;
  return { exit, exitA: rec.exitA };
}

describe('random methods the check accepts', () => {
  it('the canaries see a write to a slot outside the window', () => {
    // iconst_0; istore_0; return: it writes local 0, the frame's first slot, here taken as outside
    jvm.loader.defineLibraryClass('z/Probe', assembleClass('z/Probe', [{ name: 'p', desc: '()V', maxLocals: 1, maxStack: 1, code: [0x03, 0x3b, 0xb1] }]));
    const m = jvm.loader.loadBoot('z/Probe')!.methods.get('p()V')!;
    expect(codeFor(m)).not.toBe(0);
    expect(runBetweenCanaries(m)).toEqual({ exit: EXIT_RETURNED, exitA: 0 });
    expect(runBetweenCanaries(m, 0)).toMatch(new RegExp(`canaries changed at slots ${BELOW}\\b`));
  });

  it(`never reach outside their frame in C (${METHODS} methods, seed ${SEED})`, () => {
    const r = rng(SEED);
    const counts = { methods: 0, accepted: 0, budget: 0, returned: 0, arithmetic: 0, verify: 0, wrongReturn: 0 };
    const wrong: string[] = [];
    const perClass = 100;
    for (let c = 0; c * perClass < METHODS; c++) {
      const methods = Array.from({ length: Math.min(perClass, METHODS - c * perClass) }, (_, k) => makeMethod(r, `m${k}`));
      const name = `z/Fuzz${c}`;
      jvm.loader.defineLibraryClass(name, assembleClass(name, methods));
      const cls = jvm.loader.loadBoot(name)!;
      for (const am of methods) {
        counts.methods++;
        const m = cls.methods.get(am.name + am.desc)!;
        if (codeFor(m) === 0) {
          expect(codeRejection(m)).toBeDefined();
          continue;
        }
        counts.accepted++;
        const o = runBetweenCanaries(m);
        const what = describeMethod(name, am);
        if (typeof o === 'string') wrong.push(`${what}: ${o}`);
        else if (o.exit === EXIT_BUDGET) counts.budget++;
        else if (o.exit === EXIT_RETURNED) counts.returned++;
        else if (o.exit === EXIT_THROW_NEW && o.exitA === THROW_NEW_ARITHMETIC) counts.arithmetic++;
        else if (o.exit === EXIT_THROW_NEW && o.exitA === THROW_NEW_VERIFY) counts.verify++;
        else if (o.exit === EXIT_THROW_NEW && o.exitA === THROW_NEW_WRONG_RETURN) counts.wrongReturn++;
        else wrong.push(`${what}: exit ${o.exit} (${o.exitA})`);
      }
    }
    console.log(`native fuzz: ${JSON.stringify(counts)}`);
    expect(wrong.slice(0, 5), `${wrong.length} of ${counts.accepted} accepted methods`).toEqual([]);
    // the fuzz means something only if a good share is accepted and every way out is seen
    expect(counts.accepted).toBeGreaterThan(counts.methods / 4);
    expect(Math.min(counts.budget, counts.returned, counts.arithmetic, counts.verify, counts.wrongReturn)).toBeGreaterThan(0);
  }, 600_000);
});

// --- objects and arrays --------------------------------------------------------------------------------------------

/** The sandbox class: an instance field and a static of each width and kind. */
const BOX = 'z/Box';
const BOX_FIELDS: readonly [string, string][] = [['i', 'I'], ['b', 'B'], ['f', 'F'], ['j', 'J'], ['d', 'D'], ['r', 'Ljava/lang/Object;']];
const slotsOfDesc = (desc: string): number => (desc === 'J' || desc === 'D' ? 2 : 1);
/** Defines the sandbox class (once) and initialises it through the driver, as a static access in C would have it. */
function defineBox(): JClass {
  if (jvm.loader.loadBoot(BOX) === null) {
    jvm.loader.defineLibraryClass(BOX, assembleClass(BOX, [
      { name: 'touch', desc: '()I', maxLocals: 0, code: [0xb2, { c: ['field', BOX, 'si', 'I'] }, 0xac] },
    ], BOX_FIELDS.map(([n, d]) => [`s${n}`, d] as [string, string]), 'java/lang/Object', { instanceFields: BOX_FIELDS }));
  }
  const box = jvm.loader.loadBoot(BOX)!;
  expect(executeMethodNative(jvm, native, box.methods.get('touch()I')!, [], { thread })).toMatchObject({ exit: EXIT_RETURNED });
  for (const name of TYPE_CLASSES) jvm.loader.loadBoot(name);
  return box;
}

/** The classes the type tests and anewarray name. */
const TYPE_CLASSES = [BOX, 'java/lang/Object', 'java/lang/String', '[I', '[Ljava/lang/Object;', 'java/lang/Cloneable'];

/** An instruction of fixed effect by its opcode (the code check's tables). */
const objFixed = (c: Ctx, op: number, extra: Item[] = []): { ins: Ins; after: number } | null => effect(c, op, [op, ...extra]);
/** An instruction that pops `pops` and pushes `pushes` slots. */
const objEffect = (c: Ctx, pops: number, pushes: number, bytes: Item[]): { ins: Ins; after: number } | null => {
  const after = c.depth - pops + pushes;
  if (c.depth < pops || after > c.maxStack) return null;
  return { ins: fixed(bytes), after };
};

const OBJECT_ENTRIES: readonly Entry[] = [
  ...ENTRIES.filter((e) => ['constant', 'load', 'store', 'stack', 'conditional', 'goto', 'return'].includes(e.name)),
  { name: 'field', weight: 10, make: (c) => {
    const [name, desc] = BOX_FIELDS[c.r(BOX_FIELDS.length)]!;
    const ref: Item = { c: ['field', BOX, name, desc] };
    const sref: Item = { c: ['field', BOX, `s${name}`, desc] };
    const w = slotsOfDesc(desc);
    switch (c.r(4)) {
      case 0: return objEffect(c, 1, w, [0xb4, ref]);
      case 1: return objEffect(c, 1 + w, 0, [0xb5, ref]);
      case 2: return objEffect(c, 0, w, [0xb2, sref]);
      default: return objEffect(c, w, 0, [0xb3, sref]);
    }
  } },
  { name: 'array access', weight: 12, make: (c) => (c.r(2) === 0 ? objFixed(c, 0x2e + c.r(8)) : objFixed(c, 0x4f + c.r(8))) },
  { name: 'arraylength', weight: 3, make: (c) => objFixed(c, 0xbe) },
  { name: 'reference constant', weight: 8, make: (c) => (c.r(3) === 0 ? objEffect(c, 0, 1, [0x13, { c: ['int', 0x5afe] }]) : objEffect(c, 0, 1, [0x12, { c1: ['int', 0x5afe] }])) },
  { name: 'long constant', weight: 3, make: (c) => objEffect(c, 0, 2, [0x14, { c: ['long', 0x5afen] }]) },
  { name: 'new', weight: 3, make: (c) => objEffect(c, 0, 1, [0xbb, { c: ['class', BOX] }]) },
  { name: 'newarray', weight: 3, make: (c) => objEffect(c, 1, 1, [0xbc, 4 + c.r(8)]) },
  { name: 'anewarray', weight: 2, make: (c) => objEffect(c, 1, 1, [0xbd, { c: ['class', TYPE_CLASSES[c.r(TYPE_CLASSES.length)]!] }]) },
  { name: 'type test', weight: 4, make: (c) => objEffect(c, 1, 1, [c.r(2) === 0 ? 0xc0 : 0xc1, { c: ['class', TYPE_CLASSES[c.r(TYPE_CLASSES.length)]!] }]) },
  { name: 'multianewarray', weight: 1, make: (c) => {
    const dims = 1 + c.r(2);
    return objEffect(c, dims, 1, [0xc5, { c: ['class', '[[I'] }, dims]);
  } },
];

/** The instructions of `m`'s code by pc (no switches, no wide iinc in these methods). */
function instructionPcs(code: Uint8Array): number[] {
  const out: number[] = [];
  for (let pc = 0; pc < code.length; ) {
    out.push(pc);
    pc += code[pc] === 0xc4 ? 4 : OPCODE_LENGTH[code[pc]!]!;
  }
  return out;
}

/** The header words the allocator writes; every other word of the header's first 256 bytes must keep its value. */
const ALLOCATOR_WORDS = new Set<number>([HEAP_TOP, HEAP_USED, HEAP_ROOM, HEAP_ALLOCATIONS, HEAP_LARGE_HEAD]);
for (let at = HEAP_HEADS; at < 192; at += 4) ALLOCATOR_WORDS.add(at);

describe('random methods of objects and arrays, references forged', () => {
  // a heap of their own, made afresh: the part before may leave free spans (a collection among its methods, as some
  // seeds make), and the sandbox below needs a heap with none
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it(`never reach outside the Java objects, the frame or the allocator's words (${OBJECT_METHODS} methods, seed ${SEED})`, () => {
    // the sandbox needs the heap with no free span, and no collection while it runs: none forced in the middle of work
    forceMidWorkCollections(false);
    onTestFinished(() => forceMidWorkCollections(true));
    const r = rng(SEED ^ 0x0b1ec7);
    const box = defineBox();

    // every method made, checked and quickened (but for its reference constants) before the sandbox exists
    const perClass = 50;
    const made: { cls: string; am: AsmMethod; m: JMethod; ldcs: number[]; ldc2s: number[] }[] = [];
    let generated = 0;
    for (let c = 0; c * perClass < OBJECT_METHODS; c++) {
      const methods = Array.from({ length: Math.min(perClass, OBJECT_METHODS - c * perClass) }, (_, k) => makeMethod(r, `o${k}`, OBJECT_ENTRIES));
      generated += methods.length;
      const name = `z/Objects${c}`;
      jvm.loader.defineLibraryClass(name, assembleClass(name, methods));
      const cls = jvm.loader.loadBoot(name)!;
      for (const am of methods) {
        const m = cls.methods.get(am.name + am.desc)!;
        if (codeFor(m) === 0) continue;
        const bytes = m.code!.code;
        const ldcs: number[] = [];
        const ldc2s: number[] = [];
        for (const pc of instructionPcs(bytes)) {
          const op = bytes[pc]!;
          const index = (bytes[pc + 1]! << 8) | bytes[pc + 2]!;
          // now and then an instruction stays as the class file has it: the loop asks for it to be resolved
          if (r(12) === 0) continue;
          if (op === 0x12 || op === 0x13) ldcs.push(pc);
          else if (op === 0x14) ldc2s.push(pc);
          else if (op >= 0xb2 && op <= 0xb5) {
            const fld = resolveField(jvm, cls, index);
            const kind = fieldKind(fld.desc);
            if (op === 0xb4 || op === 0xb5) quickenInBlock(m, pc, (op === 0xb4 ? Q_GETFIELD : Q_PUTFIELD) + kind, [16 + 8 * fld.slot]);
            else quickenInBlock(m, pc, (op === 0xb2 ? Q_GETSTATIC : Q_PUTSTATIC) + kind, [fld.cls.statics + 16 + 8 * fld.slot]);
          } else if (op === 0xbb) quickenInBlock(m, pc, QUICK_NEW, [box.classId, instanceBytes(box.classId)]);
          else if (op === 0xbc) {
            const type = ['', '', '', '', 'Z', 'C', 'F', 'D', 'B', 'S', 'I', 'J'][bytes[pc + 1]!]! as 'Z';
            quickenInBlock(m, pc, QUICK_NEWARRAY, [jvm.loader.arrayOf(jvm.loader.primitive(type)).classId]);
          } else if (op === 0xbd) quickenInBlock(m, pc, QUICK_ANEWARRAY, [jvm.loader.arrayOf(resolveClass(jvm, cls, index)).classId]);
          else if (op === 0xc0 || op === 0xc1) quickenInBlock(m, pc, op === 0xc0 ? QUICK_CHECKCAST : QUICK_INSTANCEOF, [resolveClass(jvm, cls, index).classId]);
        }
        made.push({ cls: name, am, m, ldcs, ldc2s });
      }
    }
    // one method made by hand: a length forged over an int array's header (a long field written from 8 bytes before
    // the array), then an element read far past the array's real end, at an index the test writes
    jvm.loader.defineLibraryClass('z/Forge', assembleClass('z/Forge', [{
      name: 'forge', desc: '()I', maxLocals: 0, maxStack: 3,
      code: [0x13, { c: ['int', 1] }, 0x14, { c: ['long', 2n] }, 0xb5, { c: ['field', BOX, 'j', 'J'] }, 0x13, { c: ['int', 3] }, 0x13, { c: ['int', 4] }, 0x2e, 0xac],
    }]));
    const forgeClass = jvm.loader.loadBoot('z/Forge')!;
    const forge = forgeClass.methods.get('forge()I')!;
    expect(codeFor(forge)).not.toBe(0);
    const jField = resolveField(jvm, forgeClass, (forge.code!.code[7]! << 8) | forge.code!.code[8]!);
    quickenInBlock(forge, 6, Q_PUTFIELD + fieldKind('J'), [16 + 8 * jField.slot]);

    // the thread's areas at their largest before the sandbox, so that growing them never allocates after it
    expect(growNativeThread(thread, BELOW + 400 + ABOVE + 16, 4)).toBe('grown');

    // the sandbox: a padding object first, so that no reference 8 bytes before a sandbox object leaves the sandbox
    const loader = jvm.loader;
    const prim = (d: 'Z' | 'B' | 'C' | 'S' | 'I' | 'J' | 'F' | 'D'): number => loader.arrayOf(loader.primitive(d)).classId;
    // no free span: making the methods and the classes above may have left some (a collection among them, or a span
    // cut from a larger one), so each is taken by a byte[] of exactly its size (garbage, never collected while this
    // part runs), the large list's head first-fit; an 8-byte span, which no object is small enough to take, is unlinked
    for (let at = U32[HEAP_LARGE_HEAD >>> 2]!; at !== 0; at = U32[HEAP_LARGE_HEAD >>> 2]!) {
      if (allocate(prim('B'), U32[(at >>> 2) + 1]! - 16, false) !== at) throw new Error('a large free span was not taken whole');
    }
    for (let k = 1; k < (192 - HEAP_HEADS) / 4; k++) {
      const head = HEAP_HEADS + 4 * k;
      if (k === 1) U32[head >>> 2] = 0;
      for (let at = U32[head >>> 2]!; at !== 0; at = U32[head >>> 2]!) {
        if (allocate(prim('B'), 8 * k - 16, false) !== at) throw new Error(`a free span of ${8 * k} bytes was not taken`);
      }
    }
    const objectArray = loader.arrayOf(loader.loadBoot('java/lang/Object')!).classId;
    const intArrays = loader.arrayOf(loader.loadBoot('[I')!).classId;
    const sandboxStart = I32[HEAP_TOP >>> 2]!;
    const frees = [HEAP_LARGE_HEAD, ...Array.from({ length: (192 - HEAP_HEADS) / 4 }, (_, i) => HEAP_HEADS + 4 * i)].map((w) => U32[w >>> 2]!);
    // with no free span the sandbox, and everything the methods allocate, comes from the top of the block
    expect(frees.every((f) => f === 0), 'free spans before the sandbox').toBe(true);
    const sandbox: number[] = [allocate(prim('I'), 6, false)];
    for (let k = 0; k < 6; k++) {
      sandbox.push(allocate(box.classId, 0, false));
      for (const [id, n] of [[prim('I'), 5], [prim('J'), 3], [prim('B'), 9], [prim('Z'), 4], [prim('C'), 3], [prim('S'), 2], [prim('F'), 2], [prim('D'), 2], [objectArray, 4], [intArrays, 2]] as const) {
        sandbox.push(allocate(id, n, false));
      }
    }
    expect(sandbox.every((a) => a >= sandboxStart)).toBe(true);
    // Object[] elements and the boxes' reference fields hold sandbox objects
    for (const a of sandbox) {
      const cls = U32[a >>> 2]!;
      if (cls === objectArray || cls === intArrays) for (let e = 0; e < U32[(a + 12) >>> 2]!; e++) U32[((a + 16) >>> 2) + e] = sandbox[1 + r(sandbox.length - 1)]!;
    }
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    const top0 = U32[HEAP_TOP >>> 2]!;
    const inSandbox = sandbox.slice(1);
    /** A reference constant: a sandbox object, its middle, 8 before it (a forged header), misaligned, or nowhere valid. */
    const refConstant = (): number => {
      const o = inSandbox[r(inSandbox.length)]!;
      switch (r(10)) {
        case 0: return o - 8;
        case 1: return o + 8;
        case 2: return o + 4;
        case 3: return [0, 8, 64, 256, HEAP_HEADER_BYTES, first - 8, top0 + 8, 0x7ffffff8, 0xfffffff8, 0x80000000][r(10)]!;
        case 4: return r(1 << 16);
        default: return o;
      }
    };
    /** A long constant: often one whose high word is a length, written over an array's header from 8 before it. */
    const longConstant = (): [number, number] => [r(4) === 0 ? 0 : r(1 << 30), [0x7fffffff, 0xffffffff, 1_000_000, 0x10000, 3, r(1 << 31)][r(6)]!];
    for (const x of made) {
      for (const pc of x.ldcs) quickenInBlock(x.m, pc, x.m.code!.code[pc] === 0x12 ? QUICK_LDC : QUICK_LDC_W, [refConstant()]);
      for (const pc of x.ldc2s) quickenInBlock(x.m, pc, QUICK_LDC2_W, longConstant());
    }

    // the forged length: the long's high word lands on the length; an index past HEAP_TOP is VerifyError, one inside
    // the forged length and below the top reads whatever is there
    const victim = sandbox[2]!;
    expect(U32[victim >>> 2]).toBe(prim('I'));
    quickenInBlock(forge, 0, QUICK_LDC_W, [victim - 8 - 8 * jField.slot]);
    quickenInBlock(forge, 3, QUICK_LDC2_W, [0, 0x7fffffff]);
    quickenInBlock(forge, 9, QUICK_LDC_W, [victim]);
    quickenInBlock(forge, 12, QUICK_LDC_W, [0x10000000]);
    expect(runBetweenCanaries(forge)).toEqual({ exit: EXIT_THROW_NEW, exitA: THROW_NEW_VERIFY });
    expect(U32[(victim + 12) >>> 2]).toBe(0x7fffffff);
    quickenInBlock(forge, 12, QUICK_LDC_W, [7]);
    expect(runBetweenCanaries(forge)).toEqual({ exit: EXIT_RETURNED, exitA: 1 });

    // the header's words and the bitmaps, as they are before every run
    const headerWords = (): number[] => Array.from({ length: 64 }, (_, i) => U32[i]!);
    const starts = (): Uint32Array => U32.slice(U32[HEAP_STARTS >>> 2]! >>> 2, (U32[HEAP_STARTS >>> 2]! + U32[HEAP_STARTS_BYTES >>> 2]!) >>> 2);
    const marks = (): Uint32Array => U32.slice(U32[HEAP_MARKS >>> 2]! >>> 2, (U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!) >>> 2);
    const popcount = (v: number): number => {
      let n = 0;
      for (; v !== 0; v &= v - 1) n++;
      return n;
    };
    const marks0 = marks();
    expect(marks0.every((w) => w === 0)).toBe(true);

    const counts: Record<string, number> = { methods: generated, accepted: made.length };
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const THROWS: Record<number, string> = {
      [THROW_NEW_NULL_POINTER]: 'null', [THROW_NEW_ARRAY_INDEX]: 'index', [THROW_NEW_NEGATIVE_ARRAY_SIZE]: 'negative', [THROW_NEW_CLASS_CAST]: 'cast',
      [THROW_NEW_ARRAY_STORE]: 'store', [THROW_NEW_VERIFY]: 'verify', [THROW_NEW_ARITHMETIC]: 'arithmetic', [THROW_NEW_WRONG_RETURN]: 'wrong return',
    };
    const wrong: string[] = [];
    let startsBefore = starts();
    for (const x of made) {
      const words = headerWords();
      const allocations = U32[HEAP_ALLOCATIONS >>> 2]!;
      const o = runBetweenCanaries(x.m);
      const what = describeMethod(x.cls, x.am);
      if (typeof o === 'string') {
        wrong.push(`${what}: ${o}`);
        continue;
      }
      if (o.exit === EXIT_BUDGET) count('budget');
      else if (o.exit === EXIT_RETURNED) count('returned');
      else if (o.exit === EXIT_RESOLVE) count('resolve');
      else if (o.exit === EXIT_NO_ROOM) count('no room');
      else if (o.exit === EXIT_THROW_NEW && THROWS[o.exitA] !== undefined) count(THROWS[o.exitA]!);
      else wrong.push(`${what}: exit ${o.exit} (${o.exitA})`);
      const now = headerWords();
      const moved = now.flatMap((w, i) => (w !== words[i] && !ALLOCATOR_WORDS.has(4 * i) ? [4 * i] : []));
      if (moved.length > 0) wrong.push(`${what}: header words at ${moved.join(', ')} changed`);
      const startsAfter = starts();
      let gained = 0;
      let lost = 0;
      for (let i = 0; i < startsAfter.length; i++) {
        gained += popcount((startsAfter[i]! & ~startsBefore[i]!) >>> 0);
        lost += popcount((startsBefore[i]! & ~startsAfter[i]!) >>> 0);
      }
      const allocated = U32[HEAP_ALLOCATIONS >>> 2]! - allocations;
      if (lost !== 0 || gained !== allocated) wrong.push(`${what}: the start bitmap lost ${lost} bits and gained ${gained} for ${allocated} allocations`);
      startsBefore = startsAfter;
      const top = U32[HEAP_TOP >>> 2]!;
      const end = Math.min(top + 4096, U32[HEAP_SIZE >>> 2]!);
      for (let a = top; a < end; a += 4) {
        if (U32[a >>> 2] !== 0) {
          wrong.push(`${what}: memory above HEAP_TOP at ${a} is not zero`);
          break;
        }
      }
      if (wrong.length > 20) break;
    }
    const marksAfter = marks();
    expect(marksAfter.every((w) => w === 0), 'the mark bitmap').toBe(true);
    expect(() => Block.attach(backingOf(native.memory))).not.toThrow();
    console.log(`native object fuzz: ${JSON.stringify(counts)}`);
    expect(wrong.slice(0, 5), `${wrong.length} of ${made.length} accepted methods`).toEqual([]);
    expect(made.length).toBeGreaterThan(generated / 4);
    for (const k of ['budget', 'returned', 'resolve', 'no room', 'null', 'index', 'cast', 'verify']) expect(counts[k] ?? 0, k).toBeGreaterThan(0);
  }, 600_000);
});

/** The classes whose initialisers the driven methods trigger, one static int each. */
const LATE_CLASSES = 8;

describe('random methods of objects and arrays through the driver', () => {
  // a heap of their own: the forged lengths and headers above leave one that no collection may walk
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it(`resolve, initialise and allocate as the driver carries out, with references into the sandbox (${DRIVEN_METHODS} methods, seed ${SEED})`, () => {
    const r = rng(SEED ^ 0xd21fe5);
    // classes not yet initialised, each with an initialiser that allocates
    for (let k = 0; k < LATE_CLASSES; k++) {
      const name = `z/Late${k}`;
      jvm.loader.defineLibraryClass(name, assembleClass(name, [
        { name: '<clinit>', desc: '()V', access: 0x0008, maxLocals: 0, maxStack: 2, code: [0x10, 3, 0xbc, 10, 0x57, 0x10, 7, 0xb3, { c: ['field', name, 'x', 'I'] }, 0xb1] },
      ], [['x', 'I']]));
    }
    let late = 0;
    // The code check knows widths, not types, and neither interpreter tests an object's class at a field access: a
    // field store into an object smaller than the box runs over into the next object, and an int stored into a
    // reference field is traced by the next collection, which then finds the heap corrupt. These methods make and
    // name only objects at least as large as the box, with no reference elements, and never write a reference
    // field, so the heap stays whole and is collected as they run.
    const entries: readonly Entry[] = [
      ...OBJECT_ENTRIES.filter((e) => !['field', 'newarray', 'anewarray', 'multianewarray'].includes(e.name)),
      { name: 'field', weight: 10, make: (c) => {
        const [name, desc] = BOX_FIELDS[c.r(BOX_FIELDS.length)]!;
        const ref: Item = { c: ['field', BOX, name, desc] };
        const sref: Item = { c: ['field', BOX, `s${name}`, desc] };
        const w = slotsOfDesc(desc);
        const write = desc[0] !== 'L' && c.r(2) === 0;
        if (c.r(2) === 0) return write ? objEffect(c, 1 + w, 0, [0xb5, ref]) : objEffect(c, 1, w, [0xb4, ref]);
        return write ? objEffect(c, w, 0, [0xb3, sref]) : objEffect(c, 0, w, [0xb2, sref]);
      } },
      // 64 elements: 80 bytes and more, larger than the box; now and then a negative count
      { name: 'newarray', weight: 3, make: (c) => objEffect(c, 0, 1, [0x10, c.r(8) === 0 ? 0xff : 64, 0xbc, 4 + c.r(8)]) },
      { name: 'late static', weight: 2, make: (c) => {
        const ref: Item = { c: ['field', `z/Late${(late + c.r(2)) % LATE_CLASSES}`, 'x', 'I'] };
        return c.r(2) === 0 ? objEffect(c, 0, 1, [0xb2, ref]) : objEffect(c, 1, 0, [0xb3, ref]);
      } },
    ];
    // objects the reference constants name: boxes and arrays, made before the methods run
    const loader = jvm.loader;
    const box = defineBox();
    const prim = (d: 'B' | 'I' | 'J'): number => loader.arrayOf(loader.primitive(d)).classId;
    const targets: number[] = [];
    for (let k = 0; k < 8; k++) {
      targets.push(allocate(box.classId, 0, false), allocate(prim('I'), 16, false), allocate(prim('J'), 8, false), allocate(prim('B'), 64, false));
    }
    expect(Math.min(...targets.map((t) => (U32[t >>> 2] === box.classId ? instanceBytes(box.classId) : 80)))).toBeGreaterThanOrEqual(instanceBytes(box.classId));
    let holding = true;
    jvm.natives.addRoots({ roots: (exact) => void (holding && targets.forEach((t) => exact(t))) });

    const perClass = 50;
    const made: { cls: string; am: AsmMethod; m: JMethod }[] = [];
    let generated = 0;
    for (let c = 0; c * perClass < DRIVEN_METHODS; c++) {
      late = c;
      const methods = Array.from({ length: Math.min(perClass, DRIVEN_METHODS - c * perClass) }, (_, k) => makeMethod(r, `d${k}`, entries));
      generated += methods.length;
      const name = `z/Driven${c}`;
      jvm.loader.defineLibraryClass(name, assembleClass(name, methods));
      const cls = jvm.loader.loadBoot(name)!;
      for (const am of methods) {
        const m = cls.methods.get(am.name + am.desc)!;
        if (codeFor(m) === 0) continue;
        // some reference constants name a sandbox object before the first run; the rest the driver resolves
        const bytes = m.code!.code;
        for (const pc of instructionPcs(bytes)) {
          const op = bytes[pc]!;
          if ((op === 0x12 || op === 0x13) && r(2) === 0) quickenInBlock(m, pc, op === 0x12 ? QUICK_LDC : QUICK_LDC_W, [targets[r(targets.length)]!]);
        }
        made.push({ cls: name, am, m });
      }
    }

    const counts: Record<string, number> = { methods: generated, accepted: made.length };
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const wrong: string[] = [];
    const topBefore = U32[HEAP_TOP >>> 2]!;
    const collectionsBefore = jvm.memoryStats().heapCollections;
    let ran = 0;
    try {
      for (const x of made) {
        const what = describeMethod(x.cls, x.am);
        const quickBefore = quickCount(x.m);
        try {
          const o = executeMethodNative(jvm, native, x.m, [], { thread, budget: BUDGET });
          if (o.exit === 'rejected') wrong.push(`${what}: rejected (${o.reason})`);
          else if (o.exit === EXIT_RETURNED) count('returned');
          else if (o.exit === EXIT_BUDGET) count('budget');
          else if (o.exit === EXIT_THROW_NEW || o.exit === EXIT_THROW) count(`throw ${o.exception!.cls.replace(/^java\/lang\//, '')}`);
          else wrong.push(`${what}: exit ${o.exit}`);
        } catch (e) {
          wrong.push(`${what}: ${(e as Error).message}`);
        }
        if (quickCount(x.m) > quickBefore) count('resolved');
        // a collection now and then, which traces and sweeps what the methods left
        if (++ran % 100 === 0) {
          try {
            jvm.collect();
          } catch (e) {
            wrong.push(`after ${what}: ${(e as Error).message}`);
          }
        }
        if (thread.native!.depth() !== 0) wrong.push(`${what}: the thread was left with frames`);
        if (wrong.length > 20) break;
      }
    } finally {
      holding = false;
    }
    const initialised = Array.from({ length: LATE_CLASSES }, (_, k) => loader.loadBoot(`z/Late${k}`)!).filter((c) => c.state === 'initialized').length;
    counts['initialised'] = initialised;
    counts['allocated bytes'] = U32[HEAP_TOP >>> 2]! - topBefore;
    counts['collections'] = jvm.memoryStats().heapCollections - collectionsBefore;
    console.log(`native driven fuzz: ${JSON.stringify(counts)}`);
    expect(wrong.slice(0, 5), `${wrong.length} of ${made.length} accepted methods`).toEqual([]);
    expect(made.length).toBeGreaterThan(generated / 4);
    expect(initialised).toBeGreaterThan(LATE_CLASSES / 2);
    expect(counts['resolved'] ?? 0).toBeGreaterThan(made.length / 4);
    expect(counts['collections']).toBeGreaterThan(0);
    for (const k of ['returned', 'budget', 'throw NullPointerException', 'throw VerifyError', 'throw NegativeArraySizeException', 'throw ClassCastException']) expect(counts[k] ?? 0, k).toBeGreaterThan(0);
  }, 600_000);
});

/** How many of `m`'s instructions in the block are quick forms. */
function quickCount(m: JMethod): number {
  const at = codeFor(m) >>> 2;
  let n = 0;
  for (const pc of instructionPcs(m.code!.code)) if (U32[at + pc]! >= 0x100) n++;
  return n;
}

// --- calls and exceptions ------------------------------------------------------------------------------------------

const CALL_METHODS = Number(process.env['BDJ_FUZZ_CALL_METHODS'] ?? 1_200);
/** How many more of those methods also hand natives whatever the stack holds as references. */
const REF_CALL_METHODS = Number(process.env['BDJ_FUZZ_REF_CALL_METHODS'] ?? 400);
/** A larger budget than the other kinds': deep recursion is part of what these methods do. */
const CALL_BUDGET = 20_000;
const CALL_A = 'z/CallA';
const CALL_B = 'z/CallB';
const CALL_I = 'z/CallI';
const CALL_NATIVE = 'z/CallNative';
/**
 * Classes unrelated to CALL_A, for receivers of another class: their first methods take CALL_A.v's vtable place, of
 * the same shape (()V, run as TypeScript runs it), of other shapes (an int or a long result, an argument), or none at
 * all (a vtable too short), so the loop must refuse every one but the first.
 */
const CALL_UNRELATED: readonly (readonly AsmMethod[])[] = [
  [{ name: 'u', desc: '()V', access: 0x0001, maxLocals: 1, maxStack: 1, code: [0xb1] }],
  [{ name: 'u', desc: '()I', access: 0x0001, maxLocals: 1, maxStack: 1, code: [0x03, 0xac] }],
  [{ name: 'u', desc: '()J', access: 0x0001, maxLocals: 1, maxStack: 2, code: [0x09, 0xad] }, { name: 'u2', desc: '()V', access: 0x0001, maxLocals: 1, maxStack: 1, code: [0xb1] }],
  [{ name: 'u', desc: '(J)V', access: 0x0001, maxLocals: 3, maxStack: 1, code: [0xb1] }],
  [],
];
const unrelatedName = (k: number): string => `z/CallU${k}`;
/** The catch classes a random exception table names: any, real exception classes, a class that is no exception, one that does not exist. */
const CATCH_TYPES: readonly (string | null)[] = [null, 'java/lang/Throwable', 'java/lang/RuntimeException', 'java/lang/NullPointerException', 'java/lang/Error', 'java/lang/StackOverflowError', BOX, 'z/NoSuchCatch'];

/** The instructions of code made without switches, by pc (a wide iinc is 6 bytes). */
function callPcs(code: Uint8Array): number[] {
  const out: number[] = [];
  for (let pc = 0; pc < code.length; ) {
    out.push(pc);
    pc += code[pc] === 0xc4 ? (code[pc + 1] === 0x84 ? 6 : 4) : OPCODE_LENGTH[code[pc]!]!;
  }
  return out;
}

/**
 * Checks `t`'s frame records as the loop left them: no more frames than the area holds or the limit allows, each
 * frame's base, sp and end in order inside the values area, the frames stacked upwards, and each one's method live
 * with its pc (and the pc it continues at) inside the method's code. Answers what is wrong, or null.
 */
function framesConsistent(t: JThread): string | null {
  const rec = nativeRecord(t);
  if (rec.depth > rec.framesCapacity || rec.depth > THREAD_MAX_FRAMES) return `depth ${rec.depth} beyond ${rec.framesCapacity} records`;
  let below = 0;
  for (let i = 0; i < rec.depth; i++) {
    const f = nativeFrame(t, i);
    if (!(f.base <= f.sp && f.sp <= f.end && f.end <= rec.valuesLimit)) return `frame ${i}: base ${f.base}, sp ${f.sp}, end ${f.end}, limit ${rec.valuesLimit}`;
    if (f.base < below) return `frame ${i} starts at ${f.base}, below its caller's base ${below}`;
    below = f.base;
    const mr = methodRecordAt(f.method);
    if (mr === 0 || (U32[(mr + METHOD_FLAGS) >>> 2]! & METHOD_IS_LIVE) === 0) return `frame ${i}: method ${f.method} has no live record`;
    if ((f.flags & FRAME_HOLDS_LOCK) !== 0 && (f.lock === 0 || U32[(f.lock + OBJECT_MONITOR) >>> 2] === 0)) return `frame ${i} holds a lock with no monitor (${f.lock})`;
    if ((f.flags & FRAME_HOLDS_LOCK) === 0 && f.lock !== 0) return `frame ${i} names a lock (${f.lock}) it does not hold`;
    if ((f.flags & FRAME_MARKER) !== 0) continue;
    const length = U32[(mr + METHOD_CODE_LENGTH) >>> 2]!;
    if (f.pc >= length || f.nextPc > length) return `frame ${i}: pc ${f.pc}, next pc ${f.nextPc}, code of ${length}`;
  }
  return null;
}

/**
 * The monitor table's invariants (the layout's "monitor entry"): each monitor's entry names an object whose monitor
 * word names the entry back, a monitor is free exactly when its count is 0, and MONITOR_QUEUED is set exactly while
 * its entry set holds a thread. Answers what is wrong, or null.
 */
function monitorsConsistent(): string | null {
  const table = U32[HEAP_MONITORS >>> 2]!;
  const capacity = U32[HEAP_MONITORS_CAPACITY >>> 2]!;
  for (let i = 1; i < MONITOR_VALUES.length; i++) {
    const m = MONITOR_VALUES[i];
    if (m === undefined) continue;
    if (i >= capacity) return `monitor ${i} past the table's ${capacity} entries`;
    const e = table + i * MONITOR_ENTRY_BYTES;
    const o = U32[(e + MONITOR_OBJECT) >>> 2]!;
    if (o === 0 || U32[(o + OBJECT_MONITOR) >>> 2] !== i) return `monitor ${i}: its object ${o} names monitor ${o === 0 ? 0 : U32[(o + OBJECT_MONITOR) >>> 2]}`;
    const owner = U32[(e + MONITOR_OWNER) >>> 2]!;
    const count = U32[(e + MONITOR_COUNT) >>> 2]!;
    if ((owner === 0) !== (count === 0)) return `monitor ${i}: owner ${owner} with count ${count}`;
    if (((U32[(e + MONITOR_FLAGS) >>> 2]! & MONITOR_QUEUED) !== 0) !== m.entrySet.length > 0) return `monitor ${i}: queued flag and ${m.entrySet.length} threads entering`;
  }
  return null;
}

/** The synchronized static methods each generated class of calls has (s0 to s3). */
const SYNCHRONIZED_PER_CLASS = 4;

/**
 * Code that calls one of the methods the loop finishes itself (layout.json's C calls) with arguments made in place,
 * valid or not (negative, past the end, Integer.MIN_VALUE and MAX_VALUE, null, arrays of other kinds, the same array
 * overlapping), and drops what it answers: the stack as before. No ldc, so that no operand is quickened into a target,
 * and every reference made here is a real object of the kind its call names or null, so that TypeScript's form, which
 * takes the calls the loop leaves, sees only what Java code can pass (an Unsafe index inside its array). Needs 6
 * slots of stack.
 */
function cCallCode(r: (n: number) => number): Item[] {
  const STRING = 'java/lang/String';
  const SB = 'java/lang/StringBuilder';
  const int = (): Item[] => {
    const k = r(10);
    if (k === 0) return [0x02, 0x04, 0x7c]; // Integer.MAX_VALUE: -1 >>> 1
    if (k === 1) return [0x04, 0x10, 31, 0x78]; // Integer.MIN_VALUE: 1 << 31
    const v = k < 8 ? r(16) - 2 : r(0x20000) - 0x8000;
    return v >= -128 && v < 128 ? [0x10, v & 0xff] : [0x11, (v >> 8) & 0xff, v & 0xff];
  };
  // a String of the digits of an int, or of a long, or now and then null
  const str = (): Item[] => (r(8) === 0 ? [0x01]
    : r(3) === 0 ? [...int(), 0x85, 0x10, 40, 0x79, 0xb8, { c: ['method', STRING, 'valueOf', '(J)Ljava/lang/String;'] }]
      : [...int(), 0xb8, { c: ['method', STRING, 'valueOf', '(I)Ljava/lang/String;'] }]);
  const array = (): Item[] => {
    const k = r(7);
    const length = r(6) === 0 ? int() : [0x10, r(12)];
    if (k < 5) return [...length, 0xbc, [5, 10, 8, 11, 9][k]!];
    return [...length, 0xbd, { c: ['class', k === 5 ? STRING : 'java/lang/Object'] }];
  };
  const call = (op: number, cls: string, name: string, desc: string): Item[] => [op, { c: ['method', cls, name, desc] }];
  const POP = 0x57;
  // Unsafe's object accessors on an Object[] or String[] of 8, at an index inside it (outside, TypeScript's native
  // would read past the array: Java code cannot pass one through the class library)
  const unsafe: Item[] = [0xb2, { c: ['field', 'sun/misc/Unsafe', 'theUnsafe', 'Lsun/misc/Unsafe;'] }, 0x10, 8, 0xbd, { c: ['class', r(2) === 0 ? STRING : 'java/lang/Object'] }, 0x10, r(8), 0x85];
  const UNSAFE = (name: string, desc: string): Item[] => call(0xb6, 'sun/misc/Unsafe', name, desc);
  switch (r(16)) {
    case 0: return [...int(), ...int(), ...call(0xb8, 'java/lang/Math', r(2) === 0 ? 'min' : 'max', '(II)I'), POP];
    case 1: {
      const copy = call(0xb8, 'java/lang/System', 'arraycopy', '(Ljava/lang/Object;ILjava/lang/Object;II)V');
      // the same array: src, sp, src (dup, swap), dp, len
      if (r(3) === 0) return [...array(), 0x59, ...int(), 0x5f, ...int(), ...int(), ...copy];
      return [...array(), ...int(), ...(r(8) === 0 ? [0x01] : array()), ...int(), ...int(), ...copy];
    }
    case 2: return [...str(), ...int(), ...call(0xb6, STRING, 'charAt', '(I)C'), POP];
    case 3: return [...str(), ...int(), ...int(), ...call(0xb6, STRING, 'indexOf', '(II)I'), POP];
    case 4: return [...str(), ...(r(4) === 0 ? array() : str()), ...call(0xb6, STRING, 'equals', '(Ljava/lang/Object;)Z'), POP];
    case 5: return [...str(), ...str(), ...int(), ...call(0xb6, STRING, 'startsWith', '(Ljava/lang/String;I)Z'), POP];
    case 6: return [...str(), ...call(0xb6, STRING, 'hashCode', '()I'), POP];
    case 7: return [...str(), ...int(), ...int(), ...(r(8) === 0 ? [0x01] : [0x10, r(12), 0xbc, 5]), ...int(), ...call(0xb6, STRING, 'getChars', '(II[CI)V')];
    case 8: return [0xbb, { c: ['class', SB] }, 0x59, ...int(), ...call(0xb7, SB, '<init>', '(I)V'), ...str(), ...call(0xb6, SB, 'append', `(Ljava/lang/String;)L${SB};`),
      ...str(), ...call(0xb6, SB, 'append', `(Ljava/lang/String;)L${SB};`), POP];
    case 9: return [0xbb, { c: ['class', STRING] }, 0x59, ...(r(8) === 0 ? [0x01] : [0x10, r(12), 0xbc, 5]), ...int(), ...int(), ...call(0xb7, STRING, '<init>', '([CII)V'), POP];
    case 10: return [...str(), ...int(), ...int(), ...call(0xb6, STRING, 'lastIndexOf', '(II)I'), POP];
    case 11: return [...(r(2) === 0 ? str() : array()), ...call(0xb6, 'java/lang/Object', 'hashCode', '()I'), POP];
    case 12: return [...int(), ...call(0xb8, 'java/lang/Float', 'intBitsToFloat', '(I)F'), ...call(0xb8, 'java/lang/Float', 'floatToRawIntBits', '(F)I'), POP];
    case 13: return [...unsafe, ...UNSAFE(r(2) === 0 ? 'getObject' : 'getObjectVolatile', '(Ljava/lang/Object;J)Ljava/lang/Object;'), POP];
    case 14: return [...unsafe, ...(r(2) === 0 ? [0x01] : [0x10, 1, 0xbd, { c: ['class', 'java/lang/Object'] }]),
      ...UNSAFE(['putObject', 'putObjectVolatile', 'putOrderedObject'][r(3)]!, '(Ljava/lang/Object;JLjava/lang/Object;)V')];
    case 15: return [...unsafe, 0x01, ...(r(2) === 0 ? [0x01] : [0x10, 1, 0xbd, { c: ['class', 'java/lang/Object'] }]),
      ...UNSAFE('compareAndSwapObject', '(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z'), POP];
    default: return [...(r(2) === 0 ? str() : array()), ...call(0xb6, 'java/lang/Object', 'getClass', '()Ljava/lang/Class;'), POP];
  }
}

describe('random call graphs and exception tables through the driver', () => {
  it(`call, return and unwind as the driver and the loop carry out, frames consistent at every exit (${CALL_METHODS} methods, seed ${SEED})`, () => {
    const r = rng(SEED ^ 0xca11);
    const loader = jvm.loader;
    const box = defineBox();
    const counts: Record<string, number> = {};
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const handedNoObject: string[] = [];
    const liveAt = (at: number): boolean => {
      try {
        check(at);
        return true;
      } catch {
        return false;
      }
    };
    // a small hierarchy, an interface, and a native that returns or throws
    if (loader.loadBoot(CALL_I) === null) {
      loader.defineLibraryClass(CALL_I, assembleClass(CALL_I, [{ name: 'w', desc: '()V', access: 0x0401 }], [], 'java/lang/Object', { access: 0x0601 }));
      // sv, synchronized on its receiver: A's returns, B's throws, and A's enters its receiver's monitor again inside
      loader.defineLibraryClass(CALL_A, assembleClass(CALL_A, [
        { name: 'v', desc: '()V', access: 0x0001, maxLocals: 1, maxStack: 1, code: [0xb1] },
        { name: 'sv', desc: '()V', access: 0x0021, maxLocals: 1, maxStack: 2, code: [0x2a, 0xc2, 0x2a, 0xc3, 0xb1] },
      ]));
      loader.defineLibraryClass(CALL_B, assembleClass(CALL_B, [
        { name: 'v', desc: '()V', access: 0x0001, maxLocals: 1, maxStack: 2, code: [0xbb, { c: ['class', 'java/lang/Error'] }, 0xbf] },
        { name: 'w', desc: '()V', access: 0x0021, maxLocals: 1, maxStack: 1, code: [0xb1] },
        { name: 'sv', desc: '()V', access: 0x0021, maxLocals: 1, maxStack: 2, code: [0xbb, { c: ['class', 'java/lang/Error'] }, 0xbf] },
      ], [], CALL_A, { interfaces: [CALL_I] }));
      let n = 0;
      // natives of reference parameters, handed whatever the stack holds: each must see only null or objects
      const objects = (k: string, ...refs: JValue[]): undefined => {
        count(k);
        for (const v of refs) if (v !== null && !liveAt(v as number)) handedNoObject.push(`${k} handed ${String(v)}`);
        return undefined;
      };
      jvm.natives.register({
        [`${CALL_NATIVE}.n()V`]: (ctx) => (n++ % 3 === 0 ? ctx.jvm.throwNew('java/lang/IllegalStateException', 'from a native') : undefined),
        [`${CALL_NATIVE}.r(Ljava/lang/Object;J[I)V`]: (_ctx, a, _j, b) => objects('native of references called', a ?? null, b ?? null),
        [`${CALL_NATIVE}.p(Ljava/lang/Object;)V`]: (_ctx, self, a) => objects('instance native called', self ?? null, a ?? null),
      });
      loader.defineLibraryClass(CALL_NATIVE, assembleClass(CALL_NATIVE, [
        { name: 'n', desc: '()V', access: 0x0009 },
        { name: 'r', desc: '(Ljava/lang/Object;J[I)V', access: 0x0009 },
        { name: 'p', desc: '(Ljava/lang/Object;)V', access: 0x0001 },
      ]));
      CALL_UNRELATED.forEach((methods, k) => loader.defineLibraryClass(unrelatedName(k), assembleClass(unrelatedName(k), [...methods])));
    }
    const targets: number[] = [];
    for (let k = 0; k < 8; k++) targets.push(allocate(box.classId, 0, false), allocate(loader.arrayOf(loader.primitive('I')).classId, 16, false));
    // a canary no generated code names: an int array whose words must keep their pattern through every run
    const canary = allocate(loader.arrayOf(loader.primitive('I')).classId, 256, false);
    const canaryWords = (): Uint32Array => U32.subarray((canary >>> 2) + 4, (canary >>> 2) + 4 + 256);
    canaryWords().fill(0x5ca1ab1e);
    let holding = true;
    jvm.natives.addRoots({ roots: (exact) => void (holding && [...targets, canary].forEach((t) => exact(t))) });

    /** The instructions for calls, throws and monitors in class `cls` of `count` methods, beside the plain ones. */
    const callEntries = (cls: string, count: number, refNatives: boolean): readonly Entry[] => {
      // a call needs one slot more while it runs than before and after it
      const room = (c: Ctx, extra: number): boolean => c.depth + extra <= c.maxStack;
      return [
        ...ENTRIES.filter((e) => !['tableswitch', 'lookupswitch', 'return'].includes(e.name)),
        ...OBJECT_ENTRIES.filter((e) => ['reference constant', 'new', 'arraylength'].includes(e.name)),
        { name: 'invokestatic', weight: 10, make: (c) => objEffect(c, 0, 0, [0xb8, { c: ['method', cls, `k${c.r(count)}`, '()V'] }]) },
        { name: 'native', weight: 2, make: (c) => objEffect(c, 0, 0, [0xb8, { c: ['method', CALL_NATIVE, 'n', '()V'] }]) },
        // natives handed, where their descriptors take references, whatever the stack holds (an int, half a long, an
        // object) or a reference constant (ldc: a target, or the int 0x5afe), lconst_0, then null or another constant:
        // the driver lets only null and objects through
        ...(refNatives ? [
          { name: 'native of references', weight: 4, make: (c) => {
            const call: Item[] = [0xb8, { c: ['method', CALL_NATIVE, 'r', '(Ljava/lang/Object;J[I)V'] }];
            if (c.r(2) === 0) return objEffect(c, 4, 0, call);
            return room(c, 4) ? objEffect(c, 0, 0, [0x12, { c1: ['int', 0x5afe] }, 0x09, ...(c.r(2) === 0 ? [0x01] : [0x12, { c1: ['int', 0x5afe] }]), ...call]) : null;
          } },
          { name: 'instance native', weight: 3, make: (c) => {
            const call: Item[] = [c.r(2) === 0 ? 0xb7 : 0xb6, { c: ['method', CALL_NATIVE, 'p', '(Ljava/lang/Object;)V'] }];
            if (c.r(2) === 0) return objEffect(c, 2, 0, call);
            return room(c, 2) ? objEffect(c, 0, 0, [0xbb, { c: ['class', CALL_NATIVE] }, ...(c.r(2) === 0 ? [0x01] : [0x12, { c1: ['int', 0x5afe] }]), ...call]) : null;
          } },
        ] satisfies Entry[] : []),
        { name: 'invokevirtual on new', weight: 4, make: (c) => (room(c, 1) ? objEffect(c, 0, 0, [0xbb, { c: ['class', c.r(2) === 0 ? CALL_A : CALL_B] }, 0xb6, { c: ['method', CALL_A, 'v', '()V'] }]) : null) },
        { name: 'invokevirtual on the stack', weight: 3, make: (c) => objEffect(c, 1, 0, [0xb6, { c: ['method', CALL_A, 'v', '()V'] }]) },
        { name: 'invokeinterface', weight: 3, make: (c) => (c.r(2) === 0 && room(c, 1)
          ? objEffect(c, 0, 0, [0xbb, { c: ['class', c.r(3) === 0 ? CALL_A : CALL_B] }, 0xb9, { c: ['imethod', CALL_I, 'w', '()V'] }, 1, 0])
          : objEffect(c, 1, 0, [0xb9, { c: ['imethod', CALL_I, 'w', '()V'] }, 1, 0])) },
        { name: 'invokespecial', weight: 2, make: (c) => objEffect(c, 1, 0, [0xb7, { c: ['method', CALL_A, 'v', '()V'] }]) },
        { name: 'athrow', weight: 4, make: (c) => objEffect(c, 1, 0, [0xbf]) },
        { name: 'throw new', weight: 3, make: (c) => (room(c, 1) ? objEffect(c, 0, 0, [0xbb, { c: ['class', ['java/lang/Error', 'java/lang/RuntimeException', BOX][c.r(3)]!] }, 0xbf]) : null) },
        { name: 'throw null', weight: 2, make: (c) => (room(c, 1) ? objEffect(c, 0, 0, [0x01, 0xbf]) : null) },
        { name: 'monitor', weight: 2, make: (c) => objEffect(c, 1, 0, [c.r(2) === 0 ? 0xc2 : 0xc3]) },
        // a monitor entered and left again, once or twice over (dup, monitorenter, ..., monitorexit)
        { name: 'monitor pair', weight: 3, make: (c) => (room(c, 2)
          ? objEffect(c, 1, 0, c.r(2) === 0 ? [0x59, 0xc2, 0xc3] : [0x59, 0x59, 0xc2, 0x59, 0xc2, 0xc3, 0xc3])
          : null) },
        { name: 'invokestatic synchronized', weight: 3, make: (c) => objEffect(c, 0, 0, [0xb8, { c: ['method', cls, `s${c.r(SYNCHRONIZED_PER_CLASS)}`, '()V'] }]) },
        // a synchronized instance method, on a new receiver or on whatever the stack holds (a target, which may be
        // contended, or no CallA at all)
        { name: 'invokevirtual synchronized', weight: 3, make: (c) => (c.r(2) === 0 && room(c, 1)
          ? objEffect(c, 0, 0, [0xbb, { c: ['class', c.r(2) === 0 ? CALL_A : CALL_B] }, 0xb6, { c: ['method', CALL_A, 'sv', '()V'] }])
          : objEffect(c, 1, 0, [0xb6, { c: ['method', CALL_A, 'sv', '()V'] }])) },
        { name: 'return', weight: 3, make: (c) => objEffect(c, 0, 0, [0xb1]) },
        { name: 'C call', weight: 6, make: (c) => (room(c, 6) ? objEffect(c, 0, 0, cCallCode(c.r)) : null) },
        // a return instruction of another kind than the method's descriptor's (V): the code check rejects the method
        { name: 'wrong return', weight: 1, make: (c) => {
          const [push, ret] = [[0x03, 0xac], [0x09, 0xad], [0x0b, 0xae], [0x0e, 0xaf], [0x01, 0xb0]][c.r(5)]!;
          return room(c, push === 0x09 || push === 0x0e ? 2 : 1) ? objEffect(c, 0, 0, [push!, ret!]) : null;
        } },
        // receivers of an unrelated class, on purpose
        { name: 'invokevirtual on another class', weight: 4, make: (c) => (room(c, 1)
          ? objEffect(c, 0, 0, [0xbb, { c: ['class', unrelatedName(c.r(CALL_UNRELATED.length))] }, 0xb6, { c: ['method', CALL_A, 'v', '()V'] }])
          : null) },
      ];
    };

    const perClass = 40;
    const made: { cls: string; am: AsmMethod; m: JMethod; wrongReturn: boolean }[] = [];
    let generated = 0;
    let wrongReturns = 0;
    const returnRejected: string[] = [];
    // the classes of calls, then (with a random sequence of their own, so that the first are as they were) classes
    // whose calls also hand natives whatever the stack holds as references
    for (const [prefix, total, rr, refNatives] of [['z/Calls', CALL_METHODS, r, false], ['z/RefCalls', REF_CALL_METHODS, rng(SEED ^ 0x4ef5), true]] as const) {
      for (let c = 0; c * perClass < total; c++) {
        const name = `${prefix}${c}`;
        const n = Math.min(perClass, total - c * perClass);
        const entries = callEntries(name, n, refNatives);
        const methods: AsmMethod[] = [];
        for (let k = 0; k < n; k++) {
          const layout: Layout = { pcs: [], before: [] };
          const am = makeMethod(rr, `k${k}`, entries, layout, 0xb1);
          const length = itemBytes(am.code as Item[]);
          // exception tables: overlapping ranges, ranges that cover their handler, handlers where the depth is 1 mostly
          const handlers: [number, number, number, string | null][] = [];
          for (let h = rr(4); h > 0; h--) {
            const a = layout.pcs[rr(layout.pcs.length)]!;
            const b = layout.pcs[rr(layout.pcs.length)]!;
            const [start, end] = a < b ? [a, b] : a > b ? [b, a] : [a, length];
            const ones = layout.pcs.filter((_, i) => layout.before[i] === 1);
            const handler = ones.length > 0 && rr(4) !== 0 ? ones[rr(ones.length)]! : layout.pcs[rr(layout.pcs.length)]!;
            handlers.push([start, end, handler, CATCH_TYPES[rr(CATCH_TYPES.length)]!]);
          }
          methods.push({ ...am, access: rr(8) === 0 ? 0x0029 : 0x0009, handlers });
        }
        // a method that recurses until the stack overflows, with a handler of its own now and then
        methods.push({ name: 'deep', desc: '()V', maxLocals: 1, maxStack: 1, code: [0xb8, { c: ['method', name, 'deep', '()V'] }, 0xb1], handlers: c % 2 === 0 ? [] : [[0, 3, 3, 'java/lang/StackOverflowError']] });
        methods.push({ name: 'deepEnd', desc: '()V', maxLocals: 1, maxStack: 1, code: [0x57, 0xb1] });
        // synchronized static methods on the class's monitor: one that calls a generated method (which may throw through
        // it), one that throws, one that returns, and one that enters the monitor again through another
        methods.push(
          { name: 's0', desc: '()V', access: 0x0029, maxLocals: 1, maxStack: 1, code: [0xb8, { c: ['method', name, `k${rr(n)}`, '()V'] }, 0xb1] },
          { name: 's1', desc: '()V', access: 0x0029, maxLocals: 1, maxStack: 2, code: [0xbb, { c: ['class', 'java/lang/Error'] }, 0xbf] },
          { name: 's2', desc: '()V', access: 0x0029, maxLocals: 1, maxStack: 1, code: [0xb1] },
          { name: 's3', desc: '()V', access: 0x0029, maxLocals: 1, maxStack: 1, code: [0xb8, { c: ['method', name, 's2', '()V'] }, 0xb1] },
        );
        generated += methods.length - 1;
        loader.defineLibraryClass(name, assembleClass(name, methods));
        const cls = loader.loadBoot(name)!;
        for (const am of methods) {
          if (am.name === 'deepEnd') continue;
          const m = cls.methods.get(am.name + am.desc)!;
          const bytes = m.code!.code;
          const wrongReturn = callPcs(bytes).some((pc) => bytes[pc]! >= 0xac && bytes[pc]! <= 0xb0);
          if (codeFor(m) === 0) {
            if (/return/.test(codeRejection(m) ?? '')) returnRejected.push(`${describeMethod(name, am)}: ${codeRejection(m)}`);
            continue;
          }
          if (wrongReturn) wrongReturns++;
          for (const pc of callPcs(bytes)) {
            const op = bytes[pc]!;
            if ((op === 0x12 || op === 0x13) && rr(2) === 0) quickenInBlock(m, pc, op === 0x12 ? QUICK_LDC : QUICK_LDC_W, [targets[rr(targets.length)]!]);
          }
          made.push({ cls: name, am, m, wrongReturn });
        }
      }
    }

    Object.assign(counts, { methods: generated, accepted: made.length, exits: 0, 'accepted with a wrong return': wrongReturns });
    /**
     * Contention, for one run in three: a thread (which never runs) put in the entry set of the class's monitor and of
     * the targets' monitors, so that MONITOR_QUEUED is set and the loop leaves each last release to the scheduler,
     * which hands the monitor on to it. Taken away again after the run; the number of monitors handed on is counted.
     */
    let waiterId = 4_000_000;
    const contend = (cls: string): (() => void) => {
      const waiter = new JThread(waiterId++, null);
      const objects = [jvm.mirror(loader.loadBoot(cls)!), ...targets];
      const monitors = objects.map((o) => {
        if (monitorOf(o) === null) {
          expect(jvm.threads.monitorEnter(waiter, o)).toBe(true);
          jvm.threads.monitorExit(waiter, o);
        }
        const m = monitorOf(o)!;
        m.entrySet.push(waiter);
        m.entrySetChanged();
        return m;
      });
      waiter.state = 'blocked-monitor';
      return () => {
        for (const m of monitors) {
          const i = m.entrySet.indexOf(waiter);
          if (i >= 0) m.entrySet.splice(i, 1);
          else count('monitor handed on');
          m.entrySetChanged();
        }
        // made runnable by a release, it is in the scheduler's queue: ended, it is passed over there
        waiter.state = 'terminated';
      };
    };
    const wrong: string[] = [];
    let ran = 0;
    // the header past the allocator's words: the result area, the C module's static data (below its stack, its C call
    // counters left out), the stream arena
    const header = (): number => {
      let h = 0x811c9dc5;
      // the class path's stream slot aside: every class the JVM loads changes it
      for (const [from, to] of apartFromJarSlot(jvm, [[HEAP_STARTS, HEAP_MARKS_BYTES + 4], ...fixedData, [STREAM_ARENA, HEAP_HEADER_BYTES]])) {
        for (let i = from; i < to; i++) h = Math.imul(h ^ U8[i]!, 0x01000193);
      }
      return h >>> 0;
    };
    const headerBefore = header();
    try {
      for (const x of made) {
        const what = `${describeMethod(x.cls, x.am)} handlers ${JSON.stringify(x.am.handlers ?? [])}`;
        let bad: string | null = null;
        const observe = (exit: number): void => {
          counts['exits']!++;
          if (exit === EXIT_CALL) {
            count('exit CALL');
            const called = nativeRecord(thread).exitA;
            if (called !== 0 && U32[(methodRecordAt(called) + METHOD_C_CALL) >>> 2] !== 0) count('C call left to TypeScript');
            const rec = nativeRecord(thread);
            if (rec.depth > 0 && (nativeFrame(thread, rec.depth - 1).flags & FRAME_MARKER) !== 0) count('native marker pushed by the loop');
          }
          if (exit === EXIT_THROW) count('exit THROW');
          if (exit === EXIT_MONITOR) count('exit MONITOR');
          if (exit === EXIT_THROW_NEW && nativeRecord(thread).exitA === THROW_NEW_WRONG_RETURN) count('wrong return thrown');
          const why = framesConsistent(thread);
          if (why !== null) bad ??= `at exit ${exit} (${nativeRecord(thread).exitA}, ${nativeRecord(thread).exitB}), depth ${nativeRecord(thread).depth}: ${why}`;
        };
        const uncontend = ran % 3 === 0 ? contend(x.cls) : null;
        try {
          const o = executeMethodNative(jvm, native, x.m, [], { thread, budget: CALL_BUDGET, observe });
          if (o.exit === 'rejected') wrong.push(`${what}: rejected (${o.reason})`);
          else if (o.exit === EXIT_RETURNED) count('returned');
          else if (o.exit === EXIT_BUDGET) count('budget');
          else if (o.exit === EXIT_THROW_NEW || o.exit === EXIT_THROW) {
            count(`throw ${o.exception!.cls.replace(/^java\/lang\//, '').replace(/^not an object.*/, 'not an object')}`);
            if (/^z\.CallNative\.[rp]\(.* as a reference, which is no object$/.test(o.exception!.message ?? '')) count('native handed no object stopped');
          }
          else wrong.push(`${what}: exit ${o.exit}`);
        } catch (e) {
          wrong.push(`${what}: ${(e as Error).message}`);
        } finally {
          uncontend?.();
        }
        if (bad !== null) wrong.push(`${what}: ${bad}`);
        const monitors = monitorsConsistent();
        if (monitors !== null) wrong.push(`${what}: ${monitors}`);
        if (canaryWords().some((w) => w !== 0x5ca1ab1e)) {
          wrong.push(`${what}: the canary changed`);
          canaryWords().fill(0x5ca1ab1e);
        }
        if (++ran % 100 === 0) {
          try {
            jvm.collect();
          } catch (e) {
            wrong.push(`after ${what}: ${(e as Error).message}`);
          }
        }
        if (thread.native!.depth() !== 0) wrong.push(`${what}: the thread was left with frames`);
        if (wrong.length > 20) break;
      }

      // 10,000 calls in a loop of each of the first methods with a wrong return, each call's exception caught: a
      // return that ran would leave a slot behind at each call
      const loops = made.filter((x) => x.wrongReturn).slice(0, 20);
      const loopName = 'z/CallLoops';
      // for (i = 0; i < 10000; i++) { try { k(); } catch (Throwable t) {} } return i
      const loopCode = (x: (typeof made)[number]): Item[] => [
        0x03, 0x3b, 0x1a, 0x11, 0x27, 0x10, 0xa2, 0, 16,
        0xb8, { c: ['method', x.cls, x.am.name, x.am.desc] }, 0xa7, 0, 4,
        0x57,
        0x84, 0, 1, 0xa7, 0xff, 0xef,
        0x1a, 0xac,
      ];
      if (loader.loadBoot(loopName) === null) {
        loader.defineLibraryClass(loopName, assembleClass(loopName, loops.map((x, k): AsmMethod => ({
          name: `loop${k}`, desc: '()I', access: 0x0009, maxLocals: 1, maxStack: 2, code: loopCode(x), handlers: [[9, 12, 15, null]],
        }))));
      }
      const loopCls = loader.loadBoot(loopName)!;
      loops.forEach((x, k) => {
        const what = `a loop of calls of ${describeMethod(x.cls, x.am)}`;
        let bad: string | null = null;
        const o = executeMethodNative(jvm, native, loopCls.methods.get(`loop${k}()I`)!, [], {
          thread,
          budget: 2_000_000,
          observe: (exit) => {
            if (exit === EXIT_THROW_NEW && nativeRecord(thread).exitA === THROW_NEW_WRONG_RETURN) count('wrong return thrown in a loop');
            bad ??= framesConsistent(thread);
          },
        });
        if (o.exit === EXIT_RETURNED) {
          count('loops ended');
          if (o.value !== 10_000) wrong.push(`${what}: ${String(o.value)}`);
        } else if (o.exit === EXIT_BUDGET) count('loops out of budget');
        else wrong.push(`${what}: exit ${o.exit}${o.exit === 'rejected' ? ` (${o.reason})` : ''}`);
        if (bad !== null) wrong.push(`${what}: ${bad}`);
        if (canaryWords().some((w) => w !== 0x5ca1ab1e)) wrong.push(`${what}: the canary changed`);
        if (thread.native!.depth() !== 0) wrong.push(`${what}: the thread was left with frames`);
      });
    } finally {
      holding = false;
    }
    console.log(`native call fuzz: ${JSON.stringify(counts)}`);
    expect(wrong.slice(0, 5), `${wrong.length} of ${made.length} accepted methods`).toEqual([]);
    expect(handedNoObject.slice(0, 5), `${handedNoObject.length} natives handed no object`).toEqual([]);
    expect(header(), 'the header past the allocator\'s words').toBe(headerBefore);
    expect(returnRejected, 'methods rejected for a return of another kind than their descriptor\'s').toEqual([]);
    expect(wrongReturns).toBeGreaterThan(0);
    expect(counts['wrong return thrown'] ?? 0).toBeGreaterThan(0);
    expect(counts['loops ended'] ?? 0).toBeGreaterThan(0);
    expect(counts['wrong return thrown in a loop'] ?? 0).toBeGreaterThanOrEqual(10_000);
    expect(made.length).toBeGreaterThan(generated / 4);
    expect(() => Block.attach(backingOf(native.memory))).not.toThrow();
    for (const k of ['returned', 'budget', 'exit CALL', 'C call left to TypeScript', 'native marker pushed by the loop', 'exit THROW', 'exit MONITOR', 'monitor handed on', 'throw NullPointerException', 'throw VerifyError', 'throw StackOverflowError', 'throw Error', 'throw IllegalStateException', 'throw IncompatibleClassChangeError', 'native of references called', 'instance native called', 'native handed no object stopped']) {
      expect(counts[k] ?? 0, k).toBeGreaterThan(0);
    }
  }, 600_000);
});

describe('kernel exports handed forged arrays and ranges', () => {
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it('10,000 seeded calls answer the refusal an independent check gives, or the right sum, and change nothing', () => {
    const r = rng(SEED ^ 0x6b65726e);
    const byteClass = jvm.loader.arrayOf(jvm.loader.primitive('B'));
    const kinds = [
      jvm.loader.arrayOf(jvm.loader.primitive('I')),
      jvm.loader.arrayOf(jvm.loader.primitive('Z')),
      jvm.loader.arrayOf(jvm.loader.primitive('S')),
      jvm.loader.arrayOf(jvm.loader.primitive('J')),
      jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')),
    ];
    const objectClass = jvm.bootClass('java/lang/Object');
    const objects: number[] = [];
    const forged: number[] = [];
    for (let k = 0; k < 400; k++) {
      const pick = r(10);
      if (pick < 5) {
        const a = jvm.heap.newArray(byteClass, r(300));
        const b = U8.subarray(a + 16, a + 16 + U32[(a >>> 2) + 3]!);
        for (let i = 0; i < b.length; i++) b[i] = r(256);
        objects.push(a);
        // headers written inside its elements: byte[]'s class id and a length that fits, or any length
        for (let at = (a + 16 + 7) & ~7; at + 16 <= a + 16 + b.length; at += 8) {
          if (r(4) !== 0) continue;
          I32[at >>> 2] = byteClass.classId;
          I32[(at >>> 2) + 3] = r(2) === 0 ? r(64) : (r(0x10000) * 0x10000 + r(0x10000)) | 0;
          forged.push(at);
        }
      } else if (pick < 9) objects.push(jvm.heap.newArray(kinds[r(kinds.length)]!, r(40)));
      else objects.push(jvm.heap.newObject(objectClass));
    }
    const top = U32[HEAP_TOP >>> 2]!;
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    const starts = U32[HEAP_STARTS >>> 2]!;
    // the whole block below the top but the C stack and the result area (where the sums are written)
    const hash = (): number => {
      let h = 0x811c9dc5;
      for (let i = 0; i < top; i++) {
        if (i === stack[0]) i = stack[1];
        if (i === HEAP_RESULT) i = HEAP_RESULT + RESULT_BYTES;
        h = Math.imul(h ^ U8[i]!, 0x01000193);
      }
      return h >>> 0;
    };
    /** The byte[]'s length when `ref` is one, by this file's own reading of the block; -1 otherwise. */
    const byteArrayLength = (ref: number): number => {
      if (ref < first || ref % 8 !== 0 || ref + 16 > top) return -1;
      if (((U8[starts + (ref >>> 6)]! >>> ((ref >>> 3) & 7)) & 1) === 0) return -1;
      if (U32[ref >>> 2] !== byteClass.classId) return -1;
      const n = U32[(ref >>> 2) + 3]!;
      return n <= 0x7fffffff && ref + 16 + n <= top ? n : -1;
    };
    const anyInt = (): number => (r(0x10000) * 0x10000 + r(0x10000)) | 0;
    const before = hash();
    const counts: Record<string, number> = {};
    const count = (k: string): void => {
      counts[k] = (counts[k] ?? 0) + 1;
    };
    const wrong: string[] = [];
    for (let k = 0; k < 10_000; k++) {
      const where = r(10);
      const ref =
        where < 3 ? objects[r(objects.length)]!
        : where < 6 ? (objects[r(objects.length)]! + r(129) - 64) >>> 0
        : where < 8 ? forged[r(forged.length)]! + (r(3) === 0 ? r(17) - 8 : 0)
        : where < 9 ? top + 8 * r(512) - (r(4) === 0 ? 8 : 0)
        : anyInt() >>> 0;
      const n = byteArrayLength(ref);
      const len0 = n < 0 ? 64 : n;
      const shape = r(6);
      const off = shape < 3 ? r(len0 + 1) : shape === 3 ? anyInt() : shape === 4 ? len0 + 1 + r(8) : -1 - r(8);
      const len = shape < 3 ? r(Math.max(0, len0 - Math.max(off, 0)) + 1) : shape === 3 ? anyInt() : r(3) === 0 ? 0x7fffffff : r(16);
      const adler = (k & 1) === 1;
      const seed = adler ? 1 : anyInt() >>> 0;
      const code = adler ? native.adler32(seed, ref, off, len) : native.crc32(seed, ref, off, len);
      const want = n < 0 ? KERNEL_BAD_ARRAY : off < 0 || len < 0 || off + len > n ? KERNEL_BAD_RANGE : KERNEL_OK;
      count(want === KERNEL_OK ? 'ok' : want === KERNEL_BAD_ARRAY ? 'bad array' : 'bad range');
      if (code !== want) {
        wrong.push(`call ${k}: ${adler ? 'adler32' : 'crc32'}(${seed}, ${ref}, ${off}, ${len}) answered ${code}, not ${want}`);
        continue;
      }
      if (code !== KERNEL_OK) continue;
      const data = U8.subarray(ref + 16 + off, ref + 16 + off + len);
      const sum = adler ? adler32(data, 0, len, seed) : crc32(data, 0, len, seed);
      if (resultWord(RESULT_SUM) >>> 0 !== sum) wrong.push(`call ${k}: the sum ${resultWord(RESULT_SUM) >>> 0}, not ${sum}`);
    }
    console.log(`native kernel fuzz: ${JSON.stringify(counts)}`);
    expect(wrong.slice(0, 5), `${wrong.length} of 10,000 calls`).toEqual([]);
    expect(hash()).toBe(before);
    for (const k of ['ok', 'bad array', 'bad range']) expect(counts[k] ?? 0, k).toBeGreaterThan(400);
  }, 120_000);
});

describe('inflate streams handed forged handles, arrays and ranges', () => {
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it('10,000 seeded calls answer the refusal an independent check gives, or inflate within their ranges and the stream\'s state', () => {
    const r = rng(SEED ^ 0x7a6c6962);
    const byteClass = jvm.loader.arrayOf(jvm.loader.primitive('B'));
    // the streams first, their windows below the objects the calls are handed
    const streams: NativeStream[] = [];
    for (let k = 0; k < 4; k++) streams.push(openStream(jvm, k % 2 === 1)!);
    const closed = openStream(jvm, false)!;
    closeStream(closed);
    const windowOf = (h: number): number => streams.find((s) => s.handle === h)!.window;
    const objects: number[] = [];
    const forged: number[] = [];
    for (let k = 0; k < 300; k++) {
      const pick = r(10);
      if (pick < 7) {
        const a = jvm.heap.newArray(byteClass, r(2000));
        const b = U8.subarray(a + 16, a + 16 + U32[(a >>> 2) + 3]!);
        for (let i = 0; i < b.length; i++) b[i] = r(256);
        objects.push(a);
        for (let at = (a + 16 + 7) & ~7; at + 16 <= a + 16 + b.length; at += 8) {
          if (r(16) !== 0) continue;
          I32[at >>> 2] = byteClass.classId;
          I32[(at >>> 2) + 3] = r(2) === 0 ? r(64) : (r(0x10000) * 0x10000 + r(0x10000)) | 0;
          forged.push(at);
        }
      } else objects.push(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), r(40)));
    }
    const top = U32[HEAP_TOP >>> 2]!;
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    const starts = U32[HEAP_STARTS >>> 2]!;
    const byteArrayLength = (ref: number): number => {
      if (ref < first || ref % 8 !== 0 || ref + 16 > top) return -1;
      if (((U8[starts + (ref >>> 6)]! >>> ((ref >>> 3) & 7)) & 1) === 0) return -1;
      if (U32[ref >>> 2] !== byteClass.classId) return -1;
      const n = U32[(ref >>> 2) + 3]!;
      return n <= 0x7fffffff && ref + 16 + n <= top ? n : -1;
    };
    const anyInt = (): number => (r(0x10000) * 0x10000 + r(0x10000)) | 0;
    const pickRef = (): number => {
      const where = r(10);
      return where < 7 ? objects[r(objects.length)]!
        : where < 8 ? (objects[r(objects.length)]! + r(129) - 64) >>> 0
        : where < 9 ? (r(2) === 0 ? forged[r(forged.length)]! : top + 8 * r(64))
        : anyInt() >>> 0;
    };
    const pickRange = (n: number): [number, number] => {
      const len0 = n < 0 ? 64 : n;
      const shape = r(8);
      const off = shape < 5 ? r(len0 + 1) : shape === 5 ? anyInt() : shape === 6 ? len0 + 1 + r(8) : -1 - r(8);
      const len = shape < 5 ? r(Math.max(0, len0 - Math.max(off, 0)) + 1) : shape === 5 ? anyInt() : r(3) === 0 ? 0x7fffffff : r(16);
      return [off, len];
    };
    const counts: Record<string, number> = {};
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const wrong: string[] = [];
    for (let k = 0; k < 10_000 && wrong.length < 5; k++) {
      const hw = r(10);
      const open = streams[r(streams.length)]!;
      const handle = hw < 8 ? open.handle : hw === 8 ? closed.handle : r(3) === 0 ? anyInt() : r(2) === 0 ? r(STREAM_SLOTS + 8) : r(STREAMS_MAX + 8);
      const isOpen = streams.some((s) => s.handle === handle);
      const inRef = r(12) === 0 ? 0 : pickRef();
      const outRef = pickRef();
      const inN = inRef === 0 ? 0 : byteArrayLength(inRef);
      const outN = byteArrayLength(outRef);
      const [inOff, inLen] = inRef === 0 ? (r(2) === 0 ? [0, 0] : [r(4), r(4)]) : pickRange(inN);
      const [outOff, outLen] = pickRange(outN);
      const want = !isOpen ? KERNEL_BAD_STREAM
        : inRef === 0 ? (inLen !== 0 ? KERNEL_BAD_ARRAY : outN < 0 ? KERNEL_BAD_ARRAY : outOff < 0 || outLen < 0 || outOff + outLen > outN ? KERNEL_BAD_RANGE : KERNEL_OK)
        : inN < 0 ? KERNEL_BAD_ARRAY
        : inOff < 0 || inLen < 0 || inOff + inLen > inN ? KERNEL_BAD_RANGE
        : outN < 0 ? KERNEL_BAD_ARRAY
        : outOff < 0 || outLen < 0 || outOff + outLen > outN ? KERNEL_BAD_RANGE
        : KERNEL_OK;
      count(want === KERNEL_OK ? 'ok' : want === KERNEL_BAD_STREAM ? 'bad stream' : want === KERNEL_BAD_ARRAY ? 'bad array' : 'bad range');
      const before = Uint8Array.from(U8.subarray(0, top));
      const code = native.inflate(handle, inRef, inOff, inLen, outRef, outOff, outLen);
      const what = `call ${k}: inflate(${handle}, ${inRef}, ${inOff}, ${inLen}, ${outRef}, ${outOff}, ${outLen})`;
      if (code !== want) {
        wrong.push(`${what} answered ${code}, not ${want}`);
        continue;
      }
      const after = U8.subarray(0, top);
      // what may change: the C stack; on success the result area, the output range, the stream's slot and window
      const may: [number, number][] = [[stack[0], stack[1]]];
      if (code === KERNEL_OK) {
        const written = resultWord(RESULT_OUT) >>> 0;
        const consumed = resultWord(RESULT_IN) >>> 0;
        if (written > outLen || consumed > inLen) wrong.push(`${what}: wrote ${written}, consumed ${consumed}`);
        const slot = STREAM_ARENA + (handle - 1) * STREAM_SLOT_BYTES;
        may.push([HEAP_RESULT, HEAP_RESULT + RESULT_BYTES], [slot, slot + STREAM_SLOT_BYTES], [outRef + 16 + outOff, outRef + 16 + outOff + outLen], [windowOf(handle), windowOf(handle) + 16 + INFLATE_WINDOW_BYTES]);
      }
      may.sort((a, b) => a[0] - b[0]);
      let at = 0;
      for (const [lo, hi] of [...may, [top, top] as [number, number]]) {
        if (lo > at && Buffer.compare(before.subarray(at, lo), after.subarray(at, lo)) !== 0) wrong.push(`${what} changed bytes in [${at}, ${lo})`);
        at = Math.max(at, hi);
      }
      // now and then, a stream begins again
      if (r(50) === 0) expect(native.inflateReset(open.handle)).toBe(KERNEL_OK);
    }
    console.log(`native stream fuzz: ${JSON.stringify(counts)}`);
    expect(wrong, 'calls').toEqual([]);
    for (const k of ['ok', 'bad stream', 'bad array', 'bad range']) expect(counts[k] ?? 0, k).toBeGreaterThan(400);
    for (const s of streams) closeStream(s);
  }, 300_000);
});

describe('drawing kernels handed forged arrays and ranges', () => {
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it('10,000 seeded calls answer the refusal an independent check gives, or change exactly the destination rows TypeScript draws', () => {
    const r = rng(SEED ^ 0x64726177);
    const intClass = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    const others = [
      jvm.loader.arrayOf(jvm.loader.primitive('F')),
      jvm.loader.arrayOf(jvm.loader.primitive('B')),
      jvm.loader.arrayOf(jvm.loader.primitive('J')),
      jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')),
    ];
    const anyInt = (): number => (r(0x10000) * 0x10000 + r(0x10000)) | 0;
    const pixel = (): number => ((([0, 255, r(256)][r(3)]! << 24) | (r(0x10000) * 0x100 + r(0x100))) | 0);
    const arrays: number[] = [];
    const objects: number[] = [];
    const forged: number[] = [];
    for (let k = 0; k < 300; k++) {
      const pick = r(10);
      if (pick < 7) {
        const n = r(10) === 0 ? 0 : 1 + r(200);
        const a = jvm.heap.newArray(intClass, n);
        for (let i = 0; i < n; i++) I32[((a + 16) >>> 2) + i] = pixel();
        arrays.push(a);
        objects.push(a);
        // int[] headers written inside its elements: int[]'s class id and a length that fits, or any length
        for (let at = a + 16; at + 16 <= a + 16 + 4 * n; at += 8) {
          if (r(12) !== 0) continue;
          I32[at >>> 2] = intClass.classId;
          I32[(at >>> 2) + 3] = r(2) === 0 ? r(64) : anyInt();
          forged.push(at);
        }
      } else if (pick < 9) objects.push(jvm.heap.newArray(others[r(others.length)]!, r(40)));
      else objects.push(jvm.heap.newObject(jvm.bootClass('java/lang/Object')));
    }
    const top = U32[HEAP_TOP >>> 2]!;
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    const starts = U32[HEAP_STARTS >>> 2]!;
    /** The int[]'s length when `ref` is one, by this file's own reading of the block; -1 otherwise. */
    const intArrayLength = (ref: number): number => {
      if (ref < first || ref % 8 !== 0 || ref + 16 > top) return -1;
      if (((U8[starts + (ref >>> 6)]! >>> ((ref >>> 3) & 7)) & 1) === 0) return -1;
      if (U32[ref >>> 2] !== intClass.classId) return -1;
      const n = U32[(ref >>> 2) + 3]!;
      return n <= 0x7fffffff && ref + 16 + 4 * n <= top ? n : -1;
    };
    const pickRef = (): number => {
      const where = r(20);
      return where < 12 ? arrays[r(arrays.length)]!
        : where < 14 ? objects[r(objects.length)]!
        : where < 16 ? (objects[r(objects.length)]! + 4 * (r(33) - 16)) >>> 0
        : where < 17 ? forged[r(forged.length)]! + (r(3) === 0 ? 4 * (r(5) - 2) : 0)
        : where < 18 ? STREAM_ARENA + 8 * r(4096)
        : where < 19 ? top + 8 * r(64) - (r(4) === 0 ? 8 : 0)
        : anyInt() >>> 0;
    };
    // a model of the block: the bytes the calls may leave, drawn by graphics.ts's own blend on a copy
    const model = Uint8Array.from(U8.subarray(0, top));
    const modelInts = new Int32Array(model.buffer, 0, top >>> 2);
    /** The rows [at, at + width) + k * step, k below height, as graphics.ts draws them, on the model. */
    const draw = (dst: number, dstAt: number, dstStep: number, src: number, srcAt: number, srcStep: number, width: number, height: number, op: number, extra: number, xor: number): void => {
      const flipX = (op & BLEND_FLIP_X) !== 0;
      const kind = op & ~BLEND_FLIP_X;
      const d = (dst + 16) >>> 2;
      const s = (src + 16) >>> 2;
      for (let k = 0; k < height; k++) {
        for (let i = 0; i < width; i++) {
          const at = d + dstAt + k * dstStep + (flipX ? width - 1 - i : i);
          const v = modelInts[s + srcAt + k * srcStep + i]!;
          modelInts[at] = kind === BLEND_XOR ? modelInts[at]! ^ (xor ^ v) : kind === BLEND_SRC ? applyComposite(v, extra) : alphaBlend(modelInts[at]!, applyComposite(v, extra));
        }
      }
    };
    const inside = (at: number, step: number, count: number, rows: number, n: number): boolean => {
      const last = at + (rows - 1) * step;
      return at >= 0 && at + count <= n && last >= 0 && last + count <= n;
    };
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    const counts: Record<string, number> = {};
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const wrong: string[] = [];
    for (let k = 0; k < 10_000 && wrong.length < 5; k++) {
      const fill = r(5) === 0;
      const opPick = r(40);
      const op = opPick === 0 ? r(6) : opPick === 1 ? anyInt() >>> 0 : [BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR][r(3)]! | (!fill && r(2) === 0 ? BLEND_FLIP_X : 0);
      const dst = pickRef();
      const src = r(3) === 0 ? dst : pickRef();
      const dn = intArrayLength(dst);
      const sn = intArrayLength(src);
      const n0 = Math.max(Math.min(dn < 0 ? 64 : dn, sn < 0 ? 64 : sn), 0);
      const shape = r(10);
      let width: number;
      let height: number;
      let dstAt: number;
      let dstStep: number;
      let srcAt: number;
      let srcStep: number;
      if (shape < 7) {
        // mostly inside both: rows of up to the shorter length, strides that keep every row in
        width = r(Math.min(n0, 70) + 1);
        height = r(5);
        const fit = (n: number): [number, number] => {
          const len = n < 0 ? 64 : n;
          const rows = Math.max(height, 1);
          // a stride of at least the width (rows apart), now and then one below it (rows that overlap)
          const most = Math.floor((len - width) / (rows - 1));
          const step = rows === 1 ? r(3) - 1 : r(8) === 0 ? r(Math.max(width, 1)) : (r(2) === 0 ? 1 : -1) * (Math.min(width, most) + r(Math.max(most - width, 0) + 1));
          const span = (rows - 1) * Math.abs(step);
          const lo = step < 0 ? span : 0;
          const at = lo + r(Math.max(len - width - span, 0) + 1);
          return [at, step];
        };
        [dstAt, dstStep] = fit(dn);
        [srcAt, srcStep] = fit(sn);
        if (shape === 6) {
          // one thing pushed out
          const which = r(6);
          if (which === 0) dstAt = -1 - r(4);
          else if (which === 1) srcAt += n0 + r(4);
          else if (which === 2) width = -1 - r(4);
          else if (which === 3) height = -1 - r(4);
          else if (which === 4) dstStep = 0x40000000 * (1 + r(3));
          else height = 1 << (20 + r(11));
        }
      } else {
        width = r(3) === 0 ? anyInt() : r(80);
        height = r(3) === 0 ? anyInt() : r(3) === 0 ? 1 << 30 : r(6);
        dstAt = r(2) === 0 ? anyInt() : r(80);
        srcAt = r(2) === 0 ? anyInt() : r(80);
        dstStep = r(2) === 0 ? anyInt() : r(9) - 4;
        srcStep = r(2) === 0 ? anyInt() : r(9) - 4;
      }
      const extra = (u32[0] = [0x3f800000, 0x3f000000, 0, 0x7fc00000, 0xbf800000, 0x40400000, anyInt() >>> 0][r(7)]!, f32[0]!);
      const xor = anyInt();
      const kind = op & ~BLEND_FLIP_X;
      const validOp = fill ? op === BLEND_SRC || op === BLEND_SRC_OVER || op === BLEND_XOR : kind === BLEND_SRC || kind === BLEND_SRC_OVER || kind === BLEND_XOR;
      const want = fill
        ? !validOp ? KERNEL_BAD_ARGUMENT : dn < 0 ? KERNEL_BAD_ARRAY : dstAt < 0 || width < 0 || dstAt + width > dn ? KERNEL_BAD_RANGE : KERNEL_OK
        : !validOp ? KERNEL_BAD_ARGUMENT
        : dn < 0 || sn < 0 ? KERNEL_BAD_ARRAY
        : width < 0 || height < 0 ? KERNEL_BAD_RANGE
        : height === 0 ? KERNEL_OK
        : height > 1 && (Math.abs(dstStep) < width || Math.abs(srcStep) < width) ? KERNEL_BAD_ARGUMENT
        : !inside(dstAt, dstStep, width, height, dn) || !inside(srcAt, srcStep, width, height, sn) ? KERNEL_BAD_RANGE
        : KERNEL_OK;
      count(want === KERNEL_OK ? (src === dst && !fill ? 'ok, the same array' : 'ok') : want === KERNEL_BAD_ARGUMENT ? 'bad argument' : want === KERNEL_BAD_ARRAY ? 'bad array' : 'bad range');
      const what = fill ? `call ${k}: fill(${dst}, ${dstAt}, ${width}, ${op}, ${xor})` : `call ${k}: blend(${dst}, ${dstAt}, ${dstStep}, ${src}, ${srcAt}, ${srcStep}, ${width}, ${height}, ${op}, ${u32[0]}, ${xor})`;
      const t0 = performance.now();
      const code = fill ? native.fill(dst, dstAt, width, op, xor) : native.blend(dst, dstAt, dstStep, src, srcAt, srcStep, width, height, op, u32[0]!, xor);
      if (performance.now() - t0 > 50) wrong.push(`${what} took ${performance.now() - t0} ms`);
      if (code !== want) {
        wrong.push(`${what} answered ${code}, not ${want}`);
        continue;
      }
      if (code === KERNEL_OK) {
        if (fill) {
          const d = (dst + 16) >>> 2;
          for (let i = dstAt; i < dstAt + width; i++) modelInts[d + i] = op === BLEND_SRC ? xor : op === BLEND_XOR ? modelInts[d + i]! ^ xor : alphaBlend(modelInts[d + i]!, xor);
        } else draw(dst, dstAt, dstStep, src, srcAt, srcStep, width, height, op, extra, xor);
      }
      // nothing but the rows drawn changed, anywhere in the block below the top but the C stack
      const at = differsApartFromStack(model, top);
      if (at >= 0) {
        wrong.push(`${what}: the block differs from the model first at ${at}`);
        break;
      }
    }
    console.log(`native drawing fuzz: ${JSON.stringify(counts)}`);
    expect(wrong, 'calls').toEqual([]);
    for (const k of ['ok', 'ok, the same array', 'bad argument', 'bad array', 'bad range']) expect(counts[k] ?? 0, k).toBeGreaterThan(300);
  }, 300_000);
});

describe('the plane copy handed forged arrays, rectangles and strides', () => {
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it('10,000 seeded calls answer the refusal an independent check gives, or change exactly the plane\'s pixels and RESULT_COUNT as graphics-plane.ts copies', () => {
    const r = rng(SEED ^ 0x706c6e65);
    const intClass = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    const others = [
      jvm.loader.arrayOf(jvm.loader.primitive('F')),
      jvm.loader.arrayOf(jvm.loader.primitive('B')),
      jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')),
    ];
    const anyInt = (): number => (r(0x10000) * 0x10000 + r(0x10000)) | 0;
    const pixel = (): number => ((([0, 255, r(256)][r(3)]! << 24) | (r(0x10000) * 0x100 + r(0x100))) | 0);
    // in WebAssembly the "plane" is a Java int[] (the player's module offers no plane copy): 96 x 64 pixels
    const PW = 96;
    const PH = 64;
    const plane = jvm.heap.newArray(intClass, PW * PH);
    for (let i = 0; i < PW * PH; i++) I32[((plane + 16) >>> 2) + i] = pixel();
    const arrays: number[] = [];
    const objects: number[] = [];
    const forged: number[] = [];
    for (let k = 0; k < 200; k++) {
      const pick = r(10);
      if (pick < 7) {
        const n = r(10) === 0 ? 0 : 1 + r(r(3) === 0 ? 4000 : 300);
        const a = jvm.heap.newArray(intClass, n);
        for (let i = 0; i < n; i++) I32[((a + 16) >>> 2) + i] = pixel();
        arrays.push(a);
        objects.push(a);
        for (let at = a + 16; at + 16 <= a + 16 + 4 * n; at += 8) {
          if (r(16) !== 0) continue;
          I32[at >>> 2] = intClass.classId;
          I32[(at >>> 2) + 3] = r(2) === 0 ? r(64) : anyInt();
          forged.push(at);
        }
      } else if (pick < 9) objects.push(jvm.heap.newArray(others[r(others.length)]!, r(40)));
      else objects.push(jvm.heap.newObject(jvm.bootClass('java/lang/Object')));
    }
    const top = U32[HEAP_TOP >>> 2]!;
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    const starts = U32[HEAP_STARTS >>> 2]!;
    /** The int[]'s length when `ref` is one, by this file's own reading of the block; -1 otherwise. */
    const intArrayLength = (ref: number): number => {
      if (ref < first || ref % 8 !== 0 || ref + 16 > top) return -1;
      if (((U8[starts + (ref >>> 6)]! >>> ((ref >>> 3) & 7)) & 1) === 0) return -1;
      if (U32[ref >>> 2] !== intClass.classId) return -1;
      const n = U32[(ref >>> 2) + 3]!;
      return n <= 0x7fffffff && ref + 16 + 4 * n <= top ? n : -1;
    };
    const pickRef = (): number => {
      const where = r(20);
      return where < 12 ? arrays[r(arrays.length)]!
        : where < 13 ? plane
        : where < 14 ? objects[r(objects.length)]!
        : where < 16 ? (objects[r(objects.length)]! + 4 * (r(33) - 16)) >>> 0
        : where < 17 ? forged[r(forged.length)]! + (r(3) === 0 ? 4 * (r(5) - 2) : 0)
        : where < 18 ? STREAM_ARENA + 8 * r(4096)
        : where < 19 ? top + 8 * r(64) - (r(4) === 0 ? 8 : 0)
        : anyInt() >>> 0;
    };
    // a model of the block: the plane's pixels and RESULT_COUNT as graphics-plane.ts's loop leaves them, nothing else
    const model = Uint8Array.from(U8.subarray(0, top));
    const modelInts = new Int32Array(model.buffer, 0, top >>> 2);
    const counts: Record<string, number> = {};
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const wrong: string[] = [];
    for (let k = 0; k < 10_000 && wrong.length < 5; k++) {
      const src = pickRef();
      const sn = intArrayLength(src);
      const pickPlane = r(40);
      const at = pickPlane === 0 ? 0 : pickPlane === 1 ? plane + 16 + 1 + r(3) : plane + 16;
      const pw = pickPlane === 2 ? r(3) - 1 : pickPlane === 3 ? anyInt() : PW;
      const ph = pickPlane === 4 ? r(3) - 1 : PH;
      const shape = r(10);
      let x0: number;
      let y0: number;
      let x1: number;
      let y1: number;
      let stride: number;
      if (shape < 7) {
        x0 = r(PW);
        y0 = r(PH);
        x1 = x0 + r(PW - x0);
        y1 = y0 + r(PH - y0);
        const len = sn < 0 ? 300 : sn;
        const s = r(8);
        stride = s === 0 ? -(1 + r(200)) : s === 1 ? 0 : s === 2 ? anyInt() : s === 3 ? 0x40000000 * (1 + r(2)) : Math.max(1, Math.floor(len / Math.max(1, y1 + 1))) + r(8) - 4;
        if (shape === 6) {
          const which = r(5);
          if (which === 0) x1 = PW + r(4);
          else if (which === 1) y1 = PH + r(4);
          else if (which === 2) x0 = -1 - r(4);
          else if (which === 3) y0 = -1 - r(4);
          else x1 = x0 - 1 - r(3);
        }
      } else {
        x0 = r(2) === 0 ? anyInt() : r(PW + 8) - 4;
        y0 = r(2) === 0 ? anyInt() : r(PH + 8) - 4;
        x1 = r(2) === 0 ? anyInt() : r(PW + 8) - 4;
        y1 = r(2) === 0 ? anyInt() : r(PH + 8) - 4;
        stride = r(2) === 0 ? anyInt() : r(400) - 200;
      }
      // the plane's pixels may not run past the end of the 32-bit address space, and in WebAssembly the plane must be
      // the elements of an int[] at least pw x ph long (checked before the source is)
      const goodPlane = at !== 0 && at % 4 === 0 && pw > 0 && ph > 0 && pw * ph * 4 - 1 <= 0xffffffff - at && intArrayLength(at - 16) >= pw * ph;
      const inPlane = x0 >= 0 && y0 >= 0 && x1 >= x0 && y1 >= y0 && x1 < pw && y1 < ph;
      const want = !goodPlane || !inPlane ? KERNEL_BAD_ARGUMENT : sn < 0 ? KERNEL_BAD_ARRAY : KERNEL_OK;
      // the plane's rows past the array that stands in for it are past the test's own plane: only PW x PH ones are made
      if (want === KERNEL_OK && pw !== PW) {
        k--;
        continue;
      }
      count(want === KERNEL_OK ? (src === plane ? 'ok, the plane itself' : 'ok') : want === KERNEL_BAD_ARGUMENT ? 'bad argument' : 'bad array');
      const what = `call ${k}: planeCopyAt(${at}, ${pw}, ${ph}, ${src}, ${stride}, ${x0}, ${y0}, ${x1}, ${y1})`;
      const t0 = performance.now();
      const code = native.planeCopyAt(at, pw, ph, src, stride, x0, y0, x1, y1);
      if (performance.now() - t0 > 50) wrong.push(`${what} took ${performance.now() - t0} ms`);
      if (code !== want) {
        wrong.push(`${what} answered ${code}, not ${want}`);
        continue;
      }
      if (code === KERNEL_OK) {
        // graphics-plane.ts's loop, on the model
        const n = x1 - x0 + 1;
        const s0 = (src + 16) >>> 2;
        const p0 = at >>> 2;
        let opaque = 0;
        let stopped = false;
        for (let y = y0; y <= y1; y++) {
          const s = y * stride + x0;
          if (s < 0 || s + n > sn) {
            stopped = y > y0;
            break;
          }
          for (let i = 0; i < n; i++) {
            const v = modelInts[s0 + s + i]!;
            const was = modelInts[p0 + y * PW + x0 + i]!;
            if ((v ^ was) >>> 24 !== 0) opaque += (v >>> 24 !== 0 ? 1 : 0) - (was >>> 24 !== 0 ? 1 : 0);
            modelInts[p0 + y * PW + x0 + i] = v;
          }
        }
        if (stopped) count('stopped part of the way');
        modelInts[(HEAP_RESULT + RESULT_COUNT) >>> 2] = opaque;
      }
      const differs = differsApartFromStack(model, top);
      if (differs >= 0) {
        wrong.push(`${what}: the block differs from the model first at ${differs}`);
        break;
      }
    }
    console.log(`native plane copy fuzz: ${JSON.stringify(counts)}`);
    expect(wrong, 'calls').toEqual([]);
    for (const k of ['ok', 'ok, the plane itself', 'bad argument', 'bad array', 'stopped part of the way']) expect(counts[k] ?? 0, k).toBeGreaterThan(30);
  }, 300_000);
});

describe('pixel kernels handed forged arrays, shifts, kinds and ranges', () => {
  beforeAll(async () => {
    dropHeap();
    await freshHeap();
  }, 120_000);

  it('10,000 seeded calls answer the refusal an independent check gives, or change exactly the pixels they convert', () => {
    const r = rng(SEED ^ 0x7069786c);
    const intClass = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    const byteClass = jvm.loader.arrayOf(jvm.loader.primitive('B'));
    const others = [
      jvm.loader.arrayOf(jvm.loader.primitive('F')),
      jvm.loader.arrayOf(jvm.loader.primitive('Z')),
      jvm.loader.arrayOf(jvm.loader.primitive('S')),
      jvm.loader.arrayOf(jvm.loader.primitive('J')),
      jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')),
    ];
    const anyInt = (): number => (r(0x10000) * 0x10000 + r(0x10000)) | 0;
    const ints: number[] = [];
    const bytes: number[] = [];
    const objects: number[] = [];
    const forged: number[] = [];
    for (let k = 0; k < 400; k++) {
      const pick = r(10);
      if (pick < 7) {
        const isInt = r(2) === 0;
        const n = r(10) === 0 ? 0 : 1 + r(isInt ? 200 : 800);
        const a = jvm.heap.newArray(isInt ? intClass : byteClass, n);
        for (let i = 0; i < (isInt ? 4 * n : n); i++) U8[a + 16 + i] = r(256);
        (isInt ? ints : bytes).push(a);
        objects.push(a);
        // int[] or byte[] headers written inside its elements: a length that fits, or any length
        for (let at = a + 16; at + 16 <= a + 16 + (isInt ? 4 * n : n); at += 8) {
          if (r(12) !== 0) continue;
          I32[at >>> 2] = (r(2) === 0 ? intClass : byteClass).classId;
          I32[(at >>> 2) + 3] = r(2) === 0 ? r(64) : anyInt();
          forged.push(at);
        }
      } else if (pick < 9) objects.push(jvm.heap.newArray(others[r(others.length)]!, r(40)));
      else objects.push(jvm.heap.newObject(jvm.bootClass('java/lang/Object')));
    }
    const top = U32[HEAP_TOP >>> 2]!;
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    const starts = U32[HEAP_STARTS >>> 2]!;
    /** The array's length when `ref` is one of `cls` (int[] or byte[]), by this file's own reading of the block; -1 otherwise. */
    const lengthAs = (ref: number, cls: JClass): number => {
      if (ref < first || ref % 8 !== 0 || ref + 16 > top) return -1;
      if (((U8[starts + (ref >>> 6)]! >>> ((ref >>> 3) & 7)) & 1) === 0) return -1;
      if (U32[ref >>> 2] !== cls.classId) return -1;
      const n = U32[(ref >>> 2) + 3]!;
      return n <= 0x7fffffff && ref + 16 + (cls === intClass ? 4 : 1) * n <= top ? n : -1;
    };
    const pickRef = (wantInts: boolean): number => {
      const where = r(20);
      return where < 14 ? (wantInts === (r(8) !== 0) ? ints[r(ints.length)]! : bytes[r(bytes.length)]!)
        : where < 15 ? objects[r(objects.length)]!
        : where < 16 ? (objects[r(objects.length)]! + 4 * (r(33) - 16)) >>> 0
        : where < 17 ? forged[r(forged.length)]! + (r(3) === 0 ? 4 * (r(5) - 2) : 0)
        : where < 18 ? STREAM_ARENA + 8 * r(4096)
        : where < 19 ? top + 8 * r(64) - (r(4) === 0 ? 8 : 0)
        : anyInt() >>> 0;
    };
    // a model of the block: the bytes the calls may leave, converted by this file on a copy
    const model = Uint8Array.from(U8.subarray(0, top));
    const view = new DataView(model.buffer);
    const getI = (at: number): number => view.getInt32(at, true);
    const setI = (at: number, v: number): void => view.setInt32(at, v, true);
    /** A count of up to `n` mostly, or anything; a start that keeps it inside `len` mostly, or anything. */
    const someCount = (n: number): number => (r(8) === 0 ? (r(2) === 0 ? anyInt() : -r(4)) : r(Math.max(n, 0) + 1));
    const someStart = (len: number, count: number): number => (r(8) === 0 ? (r(2) === 0 ? anyInt() : len - count + r(3)) : r(Math.max(len - Math.max(count, 0), 0) + 1));
    const inRange = (at: number, count: number, len: number): boolean => at >= 0 && count >= 0 && at + count <= len;
    const counts: Record<string, number> = {};
    const count = (k: string): void => void (counts[k] = (counts[k] ?? 0) + 1);
    const wrong: string[] = [];
    for (let k = 0; k < 10_000 && wrong.length < 5; k++) {
      const which = r(3);
      let want: number;
      let what: string;
      let call: () => number;
      let apply: () => void;
      if (which < 2) {
        const flags = r(20) === 0 ? anyInt() >>> 0 : r(2) === 0 ? PIXELS_BYTES : 0;
        const srcBytes = (flags & PIXELS_BYTES) !== 0;
        const dst = pickRef(true);
        const src = !srcBytes && r(3) === 0 ? dst : pickRef(!srcBytes);
        const dn = lengthAs(dst, intClass);
        const sn = lengthAs(src, srcBytes ? byteClass : intClass);
        const n = someCount(Math.min(dn < 0 ? 64 : dn, sn < 0 ? 64 : sn));
        const dstAt = someStart(dn < 0 ? 64 : dn, n);
        const srcAt = r(4) === 0 && src === dst ? dstAt + r(3) - 1 : someStart(sn < 0 ? 64 : sn, n);
        const read = (i: number): number => (srcBytes ? model[src + 16 + srcAt + i]! : getI(src + 16 + 4 * (srcAt + i)));
        const flagsBad = (flags & ~PIXELS_BYTES) !== 0;
        if (which === 0) {
          const place = (): number => (r(10) === 0 ? r(256) : 8 * r(4) + (r(4) === 0 ? r(8) : 0));
          const sh = [place(), place(), place(), r(4) === 0 ? PIXELS_NO_ALPHA : place()];
          const shifts = (sh[0]! | (sh[1]! << 8) | (sh[2]! << 16) | (sh[3]! << 24)) >>> 0;
          const shiftsBad = sh.slice(0, 3).some((v) => v > 24) || (sh[3]! > 24 && sh[3] !== PIXELS_NO_ALPHA);
          want = flagsBad || shiftsBad ? KERNEL_BAD_ARGUMENT
            : dn < 0 ? KERNEL_BAD_ARRAY : !inRange(dstAt, n, dn) ? KERNEL_BAD_RANGE
            : sn < 0 ? KERNEL_BAD_ARRAY : !inRange(srcAt, n, sn) ? KERNEL_BAD_RANGE : KERNEL_OK;
          what = `call ${k}: direct(${dst}, ${dstAt}, ${src}, ${srcAt}, ${n}, ${shifts}, ${flags})`;
          call = () => native.pixelsDirect(dst, dstAt, src, srcAt, n, shifts, flags);
          apply = () => {
            for (let i = 0; i < n; i++) {
              const p = read(i) >>> 0;
              const c = (s: number): number => Math.floor(p / 2 ** s) & 255;
              const a = sh[3] === PIXELS_NO_ALPHA ? 255 : c(sh[3]!);
              setI(dst + 16 + 4 * (dstAt + i), (a << 24) | (c(sh[0]!) << 16) | (c(sh[1]!) << 8) | c(sh[2]!));
            }
          };
        } else {
          const table = r(5) === 0 ? dst : r(5) === 0 ? src : pickRef(true);
          const tn = lengthAs(table, intClass);
          const mask = r(10) === 0 ? anyInt() : r(10) === 0 ? tn : r(Math.max(tn, 1)) | (r(2) === 0 ? 0 : r(256) & Math.max(tn - 1, 0));
          want = flagsBad ? KERNEL_BAD_ARGUMENT
            : dn < 0 ? KERNEL_BAD_ARRAY : !inRange(dstAt, n, dn) ? KERNEL_BAD_RANGE
            : sn < 0 ? KERNEL_BAD_ARRAY : !inRange(srcAt, n, sn) ? KERNEL_BAD_RANGE
            : tn < 0 ? KERNEL_BAD_ARRAY : mask < 0 || mask >= tn ? KERNEL_BAD_RANGE : KERNEL_OK;
          what = `call ${k}: indexed(${dst}, ${dstAt}, ${src}, ${srcAt}, ${n}, ${table}, ${mask}, ${flags})`;
          call = () => native.pixelsIndexed(dst, dstAt, src, srcAt, n, table, mask, flags);
          apply = () => {
            for (let i = 0; i < n; i++) setI(dst + 16 + 4 * (dstAt + i), getI(table + 16 + 4 * (read(i) & mask)));
          };
        }
        count(want === KERNEL_OK ? (src === dst ? 'ok, the same array' : 'ok') : `refused ${want}`);
      } else {
        const kind = r(15) === 0 ? (r(2) === 0 ? anyInt() >>> 0 : [134, 130, 68, 0, 3][r(5)]!) : [PNG_ROW_RGBA, PNG_ROW_RGB, PNG_ROW_BYTES][r(3)]!;
        const step = kind === PNG_ROW_RGBA ? 4 : kind === PNG_ROW_RGB ? 3 : 1;
        const outBytes = kind === PNG_ROW_BYTES;
        const row = pickRef(false);
        const out = outBytes && r(2) === 0 ? row : pickRef(!outBytes);
        const rn = lengthAs(row, byteClass);
        const on = lengthAs(out, outBytes ? byteClass : intClass);
        const n = r(8) === 0 ? (r(2) === 0 ? anyInt() : -r(3)) : r(Math.floor(Math.max(rn, 0) / step) + 1);
        const spos = r(8) === 0 ? anyInt() : r(Math.max((rn < 0 ? 64 : rn) - Math.max(n, 0) * step, 0) + 2);
        const colInc = r(8) === 0 ? anyInt() : r(10) - 3;
        const span = Math.max(n - 1, 0) * colInc;
        const ol = on < 0 ? 64 : on;
        const at = r(8) === 0 ? anyInt() : (colInc < 0 ? -span : 0) + r(Math.max(ol - Math.abs(span), 1) + 1);
        const transparent = r(3) === 0 ? -1 : r(2) === 0 ? 0 : r(0x1000000);
        const last = at + (n - 1) * colInc;
        want = kind !== PNG_ROW_RGBA && kind !== PNG_ROW_RGB && kind !== PNG_ROW_BYTES ? KERNEL_BAD_ARGUMENT
          : rn < 0 || on < 0 ? KERNEL_BAD_ARRAY
          : n < 0 || spos < 0 || spos + n * step > rn ? KERNEL_BAD_RANGE
          : n === 0 ? KERNEL_OK
          : at < 0 || at >= on || last < 0 || last >= on ? KERNEL_BAD_RANGE : KERNEL_OK;
        what = `call ${k}: pngRow(${kind}, ${row}, ${spos}, ${out}, ${at}, ${colInc}, ${n}, ${transparent})`;
        call = () => native.pngRow(kind, row, spos, out, at, colInc, n, transparent);
        apply = () => {
          for (let i = 0; i < n; i++) {
            const q = row + 16 + spos + i * step;
            if (outBytes) {
              model[out + 16 + at + i * colInc] = model[q]!;
              continue;
            }
            const rgb = (model[q]! << 16) | (model[q + 1]! << 8) | model[q + 2]!;
            setI(out + 16 + 4 * (at + i * colInc), kind === PNG_ROW_RGBA ? (model[q + 3]! << 24) | rgb : rgb === transparent ? rgb : rgb | 0xff000000);
          }
        };
        count(want === KERNEL_OK ? (out === row ? 'ok, the same array' : 'ok') : `refused ${want}`);
      }
      const t0 = performance.now();
      const code = call();
      if (performance.now() - t0 > 50) wrong.push(`${what} took ${performance.now() - t0} ms`);
      if (code !== want) {
        wrong.push(`${what} answered ${code}, not ${want}`);
        continue;
      }
      if (code === KERNEL_OK) apply();
      // nothing but the pixels converted changed, anywhere in the block below the top but the C stack
      const at = differsApartFromStack(model, top);
      if (at >= 0) {
        wrong.push(`${what}: the block differs from the model first at ${at}`);
        break;
      }
    }
    console.log(`native pixel fuzz: ${JSON.stringify(counts)}`);
    expect(wrong, 'calls').toEqual([]);
    for (const k of ['ok', 'ok, the same array', `refused ${KERNEL_BAD_ARGUMENT}`, `refused ${KERNEL_BAD_ARRAY}`, `refused ${KERNEL_BAD_RANGE}`]) expect(counts[k] ?? 0, k).toBeGreaterThan(300);
  }, 300_000);
});
