/*
 * Original code for Seikou: seeded random methods run in the C loop, to show that code the structural check accepts
 * never reaches outside its frame. Each method is made from the instructions the loop carries out, mostly with
 * operand stack depths that agree (so that many pass the check), sometimes not; it goes through codeFor, which runs
 * the check; every accepted one is run with a budget, its frame placed in the middle of the thread's values area and
 * every other slot of the area filled with canary values, which must be unchanged after the run. A run may end only
 * at its budget, a return, or an exception the loop names (ArithmeticException, or VerifyError for a forged ret):
 * never with UNSUPPORTED, never with a trap.
 *
 * BDJ_FUZZ_METHODS sets how many methods (default 20,000), BDJ_FUZZ_SEED the seed.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryBacking } from '@seikou/bdj/jvm/block';
import { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JMethod } from '@seikou/bdj/jvm/loader';
import { U32, createHeapOn, heapBlockSizes, resetHeap, type HeapSizes } from '@seikou/bdj/jvm/store';
import { JThread } from '@seikou/bdj/jvm/threads';
import { KIND_SLOTS, OPCODE_POPS, OPCODE_PUSHES } from '@seikou/bdj/jvm/native/code-check';
import { EXIT_BUDGET, EXIT_RETURNED, EXIT_THROW_NEW, THROW_NEW_ARITHMETIC, THROW_NEW_VERIFY } from '@seikou/bdj/jvm/native/layout';
import { loadNativeModule, type NativeModule } from '@seikou/bdj/jvm/native/module';
import { codeFor, codeRejection } from '@seikou/bdj/jvm/native/tables';
import { createNativeThread, growNativeThread, nativeRecord, popNativeFrame, pushNativeFrame, slotAddress } from '@seikou/bdj/jvm/native/threads-native';
import { VirtualClock, assembleClass, type AsmMethod } from '../helpers/jvm-asm';
import { readNativeModule } from '../helpers/bdj-native';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../packages/bdj-classlib/libbluray-j2se.jar'),
  jar('../../packages/bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../packages/bdj-classlib/rt-bdj.jar'),
];
const SIZES: HeapSizes = { initial: 32 * 1024 * 1024, max: 128 * 1024 * 1024 };
const METHODS = Number(process.env['BDJ_FUZZ_METHODS'] ?? 20_000);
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
  readonly bytes: (pc: number, target: (k: number) => number) => number[];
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

const fixed = (bytes: number[], wants: number[] = []): Ins => ({ bytes: () => bytes, size: () => bytes.length, wants, targets: [] });
/** An instruction of fixed stack effect from code-check's tables, if it fits the depth. */
const effect = (c: Ctx, op: number, bytes: number[]): { ins: Ins; after: number } | null => {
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
  { name: 'return', weight: 2, make: (c) => { const op = 0xac + c.r(6); return effect(c, op, [op]); } },
];
const TOTAL_WEIGHT = ENTRIES.reduce((n, e) => n + e.weight, 0);

/** A random method's code: instructions with their branches resolved to instructions of the depth they want. */
function makeMethod(r: (n: number) => number, name: string): AsmMethod {
  const maxLocals = r(5) === 0 ? 250 + r(60) : 1 + r(8);
  const maxStack = 1 + r(10);
  const list: Ins[] = [];
  const before: number[] = [];
  let depth = 0;
  for (let n = 4 + r(40); n > 0; n--) {
    let made: { ins: Ins; after: number } | null = null;
    for (let tries = 0; tries < 10 && made === null; tries++) {
      let pick = r(TOTAL_WEIGHT);
      let e = ENTRIES[0]!;
      for (const x of ENTRIES) {
        if (pick < x.weight) {
          e = x;
          break;
        }
        pick -= x.weight;
      }
      made = e.make({ r, maxLocals, maxStack, depth });
    }
    if (made === null) continue;
    list.push(made.ins);
    before.push(depth);
    depth = made.after;
  }
  list.push(fixed([0xb1]));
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
  return { name, desc: '()V', maxLocals, maxStack, code };
}

let native: NativeModule;
let jvm: Jvm;
let thread: JThread;

beforeAll(async () => {
  resetHeap();
  native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
  createHeapOn(SIZES, memoryBacking(native.memory));
  const clock = new VirtualClock();
  jvm = new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, native });
  thread = new JThread(3_000_000, null);
  expect(createNativeThread(jvm, thread)).not.toBeNull();
}, 120_000);

afterAll(() => {
  thread.native?.finish();
  jvm.dispose();
  resetHeap();
});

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
    jvm.loader.define('z/Probe', assembleClass('z/Probe', [{ name: 'p', desc: '()V', maxLocals: 1, maxStack: 1, code: [0x03, 0x3b, 0xb1] }]), null, null);
    const m = jvm.loader.loadBoot('z/Probe')!.methods.get('p()V')!;
    expect(codeFor(m)).not.toBe(0);
    expect(runBetweenCanaries(m)).toEqual({ exit: EXIT_RETURNED, exitA: 0 });
    expect(runBetweenCanaries(m, 0)).toMatch(new RegExp(`canaries changed at slots ${BELOW}\\b`));
  });

  it(`never reach outside their frame in C (${METHODS} methods, seed ${SEED})`, () => {
    const r = rng(SEED);
    const counts = { methods: 0, accepted: 0, budget: 0, returned: 0, arithmetic: 0, verify: 0 };
    const wrong: string[] = [];
    const perClass = 100;
    for (let c = 0; c * perClass < METHODS; c++) {
      const methods = Array.from({ length: Math.min(perClass, METHODS - c * perClass) }, (_, k) => makeMethod(r, `m${k}`));
      const name = `z/Fuzz${c}`;
      jvm.loader.define(name, assembleClass(name, methods), null, null);
      const cls = jvm.loader.loadBoot(name)!;
      for (const am of methods) {
        counts.methods++;
        const m = cls.methods.get(`${am.name}()V`)!;
        if (codeFor(m) === 0) {
          expect(codeRejection(m)).toBeDefined();
          continue;
        }
        counts.accepted++;
        const o = runBetweenCanaries(m);
        const what = `${name}.${am.name} [${(am.code as number[]).map((b) => b.toString(16).padStart(2, '0')).join(' ')}] max_locals ${am.maxLocals} max_stack ${am.maxStack}`;
        if (typeof o === 'string') wrong.push(`${what}: ${o}`);
        else if (o.exit === EXIT_BUDGET) counts.budget++;
        else if (o.exit === EXIT_RETURNED) counts.returned++;
        else if (o.exit === EXIT_THROW_NEW && o.exitA === THROW_NEW_ARITHMETIC) counts.arithmetic++;
        else if (o.exit === EXIT_THROW_NEW && o.exitA === THROW_NEW_VERIFY) counts.verify++;
        else wrong.push(`${what}: exit ${o.exit} (${o.exitA})`);
      }
    }
    console.log(`native fuzz: ${JSON.stringify(counts)}`);
    expect(wrong.slice(0, 5), `${wrong.length} of ${counts.accepted} accepted methods`).toEqual([]);
    // the fuzz means something only if a good share is accepted and every way out is seen
    expect(counts.accepted).toBeGreaterThan(counts.methods / 4);
    expect(Math.min(counts.budget, counts.returned, counts.arithmetic, counts.verify)).toBeGreaterThan(0);
  }, 600_000);
});
