/*
 * Original code for Seikou: tests of a Java thread's values and frame records in the block, and of the one interface
 * every reader of a thread's frames goes through.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryBacking } from '../block';
import { Jvm, type StackTrace } from '../jvm';
import { nativeData } from '../object';
import type { JClass, JMethod } from '../loader';
import { JThread } from '../threads';
import { Invoke, type Frame } from '../interpreter';
import { STRESS, U32, U8, check, setStress, createHeapOn, heapBlockSizes, heapStats, resetHeap, type HeapSizes } from '../store';
import type { JObject, JValue } from '../values';
import { frameCount, frameMethod, framePc } from './frames';
import { FRAME_MARKER, TABLE_PAYLOAD, THREAD_INITIAL_FRAMES, THREAD_INITIAL_SLOTS, THREAD_IS_DEAD, THREAD_IS_LIVE, THREAD_MAX_FRAMES, THREAD_MAX_SLOTS } from './layout';
import { loadNativeModule, type NativeModule, type WasmNativeModule } from './module';
import { failTableAllocation } from './tables';
import {
  closeNativeThreads,
  createNativeThread,
  growNativeThread,
  nativeFrame,
  nativeRecord,
  nativeThreadAt,
  nativeThreadCount,
  nativeThreadCountOf,
  popNativeFrame,
  pushNativeFrame,
  pushNativeFrameOnTop,
  readSlot,
  setNativeFrameContinuation,
  setNativeFrameLock,
  setNativeFramePc,
  setNativeSp,
  slotAddress,
  writeSlot,
  type NativeThread,
} from './threads-native';
import { VirtualClock, assembleClass, type AsmMethod } from '../../../../../tests/helpers/jvm-asm';
import { readNativeModule } from '../../../../../tests/helpers/bdj-native';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../../bdj-classlib/rt-bdj.jar'),
];
const SIZES: HeapSizes = { initial: 16 * 1024 * 1024, max: 96 * 1024 * 1024 };

function newJvm(native: NativeModule): Jvm {
  const clock = new VirtualClock();
  return new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, native, typescriptThreads: true });
}

const ILOAD_0 = 0x1a, ILOAD_1 = 0x1b, LLOAD_1 = 0x1f, DLOAD_3 = 0x29, ALOAD = 0x19, ALOAD_0 = 0x2a, ICONST_1 = 0x04;
const ISUB = 0x64, IFLE = 0x9e, RETURN = 0xb1, CHECKCAST = 0xc0, INVOKESTATIC = 0xb8, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7;
const PUBLIC = 0x0001;

const N = (name: string, desc: string) => ({ c: ['method', 't/N', name, desc] }) as const;
const A_DESC = '(IJDLjava/lang/Object;)V';
/**
 * The call chain: a(int, long, double, Object) static, passing all four on to b, which calls the instance method c on
 * its Object, which calls d(n), which recurses down to d(0), which calls the native probe.
 */
const METHODS: AsmMethod[] = [
  { name: '<init>', desc: '()V', access: PUBLIC, maxLocals: 1, code: [ALOAD_0, INVOKESPECIAL, { c: ['method', 'java/lang/Object', '<init>', '()V'] }, RETURN] },
  { name: 'a', desc: A_DESC, maxLocals: 7, maxStack: 8, code: [ILOAD_0, LLOAD_1, DLOAD_3, ALOAD, 5, INVOKESTATIC, N('b', A_DESC), RETURN] },
  { name: 'b', desc: A_DESC, maxLocals: 6, maxStack: 3, code: [ALOAD, 5, CHECKCAST, { c: ['class', 't/N'] }, ILOAD_0, INVOKEVIRTUAL, N('c', '(I)V'), RETURN] },
  { name: 'c', desc: '(I)V', access: PUBLIC, maxLocals: 5, maxStack: 2, code: [ILOAD_1, INVOKESTATIC, N('d', '(I)V'), RETURN] },
  // 0 iload_0; 1 ifle 11; 4 iload_0; 5 iconst_1; 6 isub; 7 invokestatic d; 10 return; 11 invokestatic probe; 14 return
  { name: 'd', desc: '(I)V', maxLocals: 1, maxStack: 2, code: [ILOAD_0, IFLE, 0, 10, ILOAD_0, ICONST_1, ISUB, INVOKESTATIC, N('d', '(I)V'), RETURN, INVOKESTATIC, N('probe', '()V'), RETURN] },
  { name: 'probe', desc: '()V' },
  // e(k) calls the native cont(k), whose continuation calls d(k), or probe when k < 0 (a native called from a continuation)
  { name: 'e', desc: '(I)V', maxLocals: 1, maxStack: 1, code: [ILOAD_0, INVOKESTATIC, N('cont', '(I)V'), RETURN] },
  { name: 'cont', desc: '(I)V' },
  { name: 'tiny', desc: '()V', maxLocals: 0, maxStack: 1, code: [RETURN] },
];

/** d's argument in the chain: 3 + 47 + 1 = 51 frames at the probe. */
const DEPTH_ARG = 46;

interface TsFrame {
  readonly method: JMethod;
  readonly base: number;
  readonly sp: number;
  readonly end: number;
  readonly pc: number;
}

let native: WasmNativeModule;
let jvm: Jvm;
let cls: JClass;
const method = (name: string, desc: string): JMethod => cls.methods.get(`${name}${desc}`)!;
let nextId = 100_000;
const newThread = (): JThread => new JThread(nextId++, null);

/** A native thread on a fresh JThread; fails the test if the heap has no room. */
function nativeThread(): { t: JThread; n: NativeThread } {
  const t = newThread();
  const n = createNativeThread(jvm, t);
  expect(n).not.toBeNull();
  return { t, n: n! };
}

/** What a probe in TypeScript mode saw. */
let seen: { frames: TsFrame[]; values: JValue[]; count: number; methods: JMethod[]; pcs: number[]; nativeField: unknown } | null = null;

beforeAll(async () => {
  resetHeap();
  native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
  createHeapOn(SIZES, memoryBacking(native.memory));
  jvm = newJvm(native);
  jvm.loader.define('t/N', assembleClass('t/N', METHODS, [], 'java/lang/Object', { instanceFields: [['next', 'Ljava/lang/Object;']] }), null, null);
  cls = jvm.loader.loadBoot('t/N')!;
  jvm.natives.register({
    't/N.probe()V': (ctx) => {
      const t = ctx.thread;
      const frames = t.frames as unknown as readonly (Frame & { readonly end: number })[];
      seen = {
        frames: frames.map((f) => ({ method: f.method, base: f.base, sp: f.sp, end: f.end, pc: f.pc })),
        values: t.values.slice(),
        count: frameCount(t),
        methods: frames.map((_, i) => frameMethod(t, i)),
        pcs: frames.map((_, i) => framePc(t, i)),
        nativeField: t.native,
      };
      return undefined;
    },
    't/N.cont(I)V': (_ctx, k) => ((k as number) < 0 ? new Invoke(method('probe', '()V'), [], () => undefined) : new Invoke(method('d', '(I)V'), [k as number], () => undefined)),
  });
}, 120_000);

afterAll(() => {
  jvm.dispose();
  resetHeap();
});

describe('slots', () => {
  it('reads back exactly every kind of value written', () => {
    const { t } = nativeThread();
    const o = jvm.heap.newObject(cls);
    const cases: [string, JValue][] = [
      ['I', -2147483648], ['I', 2147483647], ['I', 0], ['I', -1],
      ['C', 0xffff], ['C', 0], ['Z', 1], ['Z', 0], ['B', -128], ['S', -32768],
      ['F', -0], ['F', Infinity], ['F', -Infinity], ['F', Math.fround(1.1)], ['F', Math.fround(-3.4e38)], ['F', 1.401298464324817e-45],
      ['D', -0], ['D', Number.MIN_VALUE], ['D', -Number.MAX_VALUE], ['D', Infinity], ['D', Math.PI],
      ['J', -(2n ** 63n)], ['J', 2n ** 63n - 1n], ['J', 0n], ['J', -1n],
      ['Ljava/lang/Object;', o], ['[I', o], ['Ljava/lang/Object;', null],
    ];
    cases.forEach(([desc, v], i) => writeSlot(t, 2 * i, desc, v));
    cases.forEach(([desc, v], i) => expect(Object.is(readSlot(t, 2 * i, desc), v), `${desc} ${String(v)}`).toBe(true));
    // a NaN stays a NaN
    writeSlot(t, 200, 'F', NaN);
    writeSlot(t, 202, 'D', NaN);
    expect(readSlot(t, 200, 'F')).toBeNaN();
    expect(readSlot(t, 202, 'D')).toBeNaN();
    // a 4-byte kind leaves the slot's high word 0, even over a long's
    writeSlot(t, 300, 'J', -1n);
    writeSlot(t, 300, 'I', 5);
    expect(U32[(slotAddress(t, 300) >>> 2) + 1]).toBe(0);
    expect(() => readSlot(t, THREAD_INITIAL_SLOTS, 'I')).toThrow(RangeError);
    t.state = 'terminated';
  });

  it('C reads what TypeScript writes, and TypeScript reads what C writes, bit for bit', () => {
    const { t, n } = nativeThread();
    const ref = jvm.heap.newObject(cls);
    const ints = 6;
    // C writes, then checks with its own getters
    expect(native.slotCheck(n.at, 10, ints, ref, 0)).toBe(0);
    const intAt = (k: number): number => (k === 0 ? -2147483648 : k === 1 ? 2147483647 : Math.imul(k, 2654435761 | 0));
    for (let k = 0; k < ints; k++) expect(readSlot(t, 10 + k, 'I')).toBe(intAt(k));
    const k0 = 10 + ints;
    expect(readSlot(t, k0, 'J')).toBe(-(2n ** 63n));
    expect(readSlot(t, k0 + 2, 'J')).toBe(2n ** 63n - 1n);
    expect(Object.is(readSlot(t, k0 + 4, 'D'), -0)).toBe(true);
    expect(readSlot(t, k0 + 6, 'D')).toBeNaN();
    expect(readSlot(t, k0 + 8, 'F')).toBeNaN();
    expect(Object.is(readSlot(t, k0 + 9, 'F'), -0)).toBe(true);
    expect(readSlot(t, k0 + 10, 'Ljava/lang/Object;')).toBe(ref);
    expect(readSlot(t, k0 + 11, 'Ljava/lang/Object;')).toBeNull();
    // the NaNs' payloads as C wrote them, by their bytes (little-endian): a JavaScript number need not keep a NaN's
    // payload, and Java asks only that a NaN stays a NaN (Float.intBitsToFloat and floatToRawIntBits may change one)
    const bytes = (slot: number, n: number): number[] => Array.from(U8.subarray(slotAddress(t, slot), slotAddress(t, slot) + n));
    expect(bytes(k0 + 6, 8)).toEqual([0xef, 0xbe, 0xad, 0xde, 0x00, 0x00, 0xf8, 0x7f]);
    expect(bytes(k0 + 8, 8)).toEqual([0x01, 0x00, 0xa0, 0x7f, 0, 0, 0, 0]);
    expect(bytes(10, 8)).toEqual([0, 0, 0, 0x80, 0, 0, 0, 0]);

    // TypeScript writes the same pattern elsewhere; C's getters find it
    const at = 100;
    for (let k = 0; k < ints; k++) writeSlot(t, at + k, 'I', intAt(k));
    const k1 = at + ints;
    writeSlot(t, k1, 'J', -(2n ** 63n));
    writeSlot(t, k1 + 2, 'J', 2n ** 63n - 1n);
    writeSlot(t, k1 + 4, 'D', -0);
    writeSlot(t, k1 + 6, 'D', NaN);
    writeSlot(t, k1 + 8, 'F', NaN);
    writeSlot(t, k1 + 9, 'F', -0);
    writeSlot(t, k1 + 10, 'Ljava/lang/Object;', ref);
    writeSlot(t, k1 + 11, 'Ljava/lang/Object;', null);
    expect(native.slotCheck(n.at, at, ints, ref, 1)).toBe(0);
    // and the check is a check: one wrong int is found
    writeSlot(t, at + 3, 'I', 12345);
    expect(native.slotCheck(n.at, at, ints, ref, 1)).toBe(1);
    t.state = 'terminated';
  });
});

/** Runs the chain in TypeScript and returns what the probe saw. */
async function runChain(obj: JObject): Promise<NonNullable<typeof seen>> {
  seen = null;
  await jvm.callStatic('t/N', 'a', A_DESC, [DEPTH_ARG, 5n, 2.5, obj]);
  expect(seen).not.toBeNull();
  return seen!;
}

/** Pushes on `t`, through pushNativeFrame, the frames the chain has at the probe, writing each call's arguments first. */
function pushChain(t: JThread, obj: JObject): void {
  const push = (m: JMethod, args: [string, JValue][]): void => {
    const depth = frameCount(t);
    // the arguments lie at the top of the caller's operand stack: here, every call is made on an empty one
    const argsBase = depth === 0 ? 0 : nativeFrame(t, depth - 1).sp;
    let s = argsBase;
    for (const [desc, v] of args) {
      writeSlot(t, s, desc, v);
      s += desc === 'J' || desc === 'D' ? 2 : 1;
    }
    expect(pushNativeFrame(t, m, argsBase)).toBe('pushed');
  };
  const a: [string, JValue][] = [['I', DEPTH_ARG], ['J', 5n], ['D', 2.5], ['Ljava/lang/Object;', obj]];
  push(method('a', A_DESC), a);
  push(method('b', A_DESC), a);
  push(method('c', '(I)V'), [['Lt/N;', obj], ['I', DEPTH_ARG]]);
  for (let k = DEPTH_ARG; k >= 0; k--) push(method('d', '(I)V'), [['I', k]]);
  push(method('probe', '()V'), []);
}

describe('frames', () => {
  it('in TypeScript mode, frameCount, frameMethod and framePc answer what t.frames holds', async () => {
    const s = await runChain(jvm.heap.newObject(cls));
    expect(s.nativeField).toBeNull();
    expect(s.count).toBe(s.frames.length);
    expect(s.count).toBe(3 + DEPTH_ARG + 1 + 1);
    expect(s.methods).toEqual(s.frames.map((f) => f.method));
    expect(s.pcs).toEqual(s.frames.map((f) => f.pc));
    // a caller's pc is the call it makes
    expect(s.pcs[0]).toBe(5);
    expect(s.methods.at(-1)!.name).toBe('probe');
  });

  it('frames pushed through pushNativeFrame follow the window rule, frame for frame as the TypeScript interpreter lays them', async () => {
    const obj = jvm.heap.newObject(cls);
    const s = await runChain(obj);
    const { t } = nativeThread();
    pushChain(t, obj);
    const count = frameCount(t);
    expect(count).toBe(s.frames.length);
    expect(count).toBeGreaterThanOrEqual(50);
    for (let i = 0; i < count; i++) {
      const ts = s.frames[i]!;
      const nf = nativeFrame(t, i);
      expect(frameMethod(t, i), `frame ${i}`).toBe(ts.method);
      expect({ base: nf.base, sp: nf.sp, end: nf.end }, `frame ${i} ${ts.method.name}`).toEqual({ base: ts.base, sp: ts.sp, end: ts.end });
      expect(nf.flags).toBe(ts.method.isNative ? FRAME_MARKER : 0);
      // each frame's arguments where the TypeScript thread has them
      const m = ts.method;
      const descs = [...(m.isStatic ? [] : ['Lt/N;']), ...m.argTypes];
      let at = ts.base;
      for (const d of descs) {
        expect(readSlot(t, at, d), `frame ${i} slot ${at}`).toEqual(s.values[at]);
        at += d === 'J' || d === 'D' ? 2 : 1;
      }
    }
    // the thread record caches the top frame
    const rec = nativeRecord(t);
    const top = nativeFrame(t, count - 1);
    expect([rec.depth, rec.sp, rec.base, rec.pc, rec.flags]).toEqual([count, top.sp, top.base, top.pc, THREAD_IS_LIVE]);
    // pcs, as a driver sets them, are what framePc answers
    setNativeFramePc(t, 11, 14);
    expect(framePc(t, count - 1)).toBe(11);
    expect(nativeRecord(t).pc).toBe(11);
    expect(nativeFrame(t, count - 1).nextPc).toBe(14);
    // popping restores each caller on top with the sp it had: its arguments' base
    for (let i = count - 1; i > 0; i--) {
      const calleeBase = nativeFrame(t, i).base;
      popNativeFrame(t);
      expect(frameCount(t)).toBe(i);
      expect(nativeFrame(t, i - 1).sp).toBe(s.frames[i - 1]!.sp);
      expect(nativeRecord(t).sp).toBe(nativeFrame(t, i - 1).sp);
      if (!s.frames[i]!.method.isNative) expect(nativeRecord(t).sp).toBe(calleeBase);
    }
    popNativeFrame(t);
    expect(frameCount(t)).toBe(0);
    expect(() => popNativeFrame(t)).toThrow(/no frame/);
    t.state = 'terminated';
  });

  for (const [what, k] of [['a method', 3], ['a native', -1]] as const) {
    it(`${what} a continuation calls is pushed through pushNativeFrameOnTop at the top frame's end, the caller's sp left alone, as the TypeScript interpreter lays it`, async () => {
      seen = null;
      await jvm.callStatic('t/N', 'e', '(I)V', [k]);
      const s = seen!;
      expect(s).not.toBeNull();
      const { t } = nativeThread();
      const e = method('e', '(I)V');
      expect(pushNativeFrame(t, e, 0)).toBe('pushed');
      writeSlot(t, 0, 'I', k);
      // e's call of cont, from bytecode: the argument goes on e's operand stack, then the call takes it off
      const argsBase = nativeFrame(t, 0).sp;
      writeSlot(t, argsBase, 'I', k);
      setNativeSp(t, argsBase + 1);
      expect(nativeRecord(t).sp).toBe(argsBase + 1);
      expect(pushNativeFrame(t, method('cont', '(I)V'), argsBase)).toBe('pushed');
      expect(nativeFrame(t, 0).sp).toBe(argsBase);
      // cont returns its Invoke: its marker is gone before the continuation's call is made
      popNativeFrame(t);
      const eEnd = nativeFrame(t, 0).end;
      if (k < 0) {
        expect(pushNativeFrameOnTop(t, method('probe', '()V'))).toBe('pushed');
      } else {
        expect(pushNativeFrameOnTop(t, method('d', '(I)V'))).toBe('pushed');
        expect(nativeFrame(t, 1).base).toBe(eEnd);
        writeSlot(t, eEnd, 'I', k);
        for (let j = k - 1; j >= 0; j--) {
          const at = nativeFrame(t, frameCount(t) - 1).sp;
          writeSlot(t, at, 'I', j);
          expect(pushNativeFrame(t, method('d', '(I)V'), at)).toBe('pushed');
        }
        expect(pushNativeFrame(t, method('probe', '()V'), nativeFrame(t, frameCount(t) - 1).sp)).toBe('pushed');
      }
      expect(nativeFrame(t, 0).sp).toBe(argsBase);
      expect(frameCount(t)).toBe(s.frames.length);
      for (let i = 0; i < s.frames.length; i++) {
        const ts = s.frames[i]!;
        const nf = nativeFrame(t, i);
        expect(frameMethod(t, i)).toBe(ts.method);
        expect({ base: nf.base, sp: nf.sp, end: nf.end }, `frame ${i} ${ts.method.name}`).toEqual({ base: ts.base, sp: ts.sp, end: ts.end });
        if (!ts.method.isNative && ts.method.name === 'd') expect(readSlot(t, ts.base, 'I')).toBe(s.values[ts.base]);
      }
      t.state = 'terminated';
    });
  }

  it('setNativeSp keeps the sp within the top frame', () => {
    const { t } = nativeThread();
    expect(() => setNativeSp(t, 0)).toThrow(/no frame/);
    pushNativeFrame(t, method('c', '(I)V'), 0);
    const f = nativeFrame(t, 0);
    setNativeSp(t, f.end);
    expect(nativeFrame(t, 0).sp).toBe(f.end);
    expect(() => setNativeSp(t, f.end + 1)).toThrow(RangeError);
    expect(() => setNativeSp(t, f.base - 1)).toThrow(RangeError);
    expect(nativeRecord(t).sp).toBe(f.end);
    t.state = 'terminated';
  });

  it('a stack trace and a thread dump read a native thread\'s frames through the same functions', () => {
    const obj = jvm.heap.newObject(cls);
    const { t } = nativeThread();
    pushChain(t, obj);
    const e = jvm.heap.newObject(jvm.loader.loadBoot('java/lang/Throwable')!);
    jvm.fillInStackTrace(e, t);
    const trace = nativeData(e) as StackTrace;
    expect(trace.methods.length).toBe(frameCount(t));
    expect(trace.methods[0]!.name).toBe('probe');
    expect(trace.methods.at(-1)!.name).toBe('a');
    t.state = 'terminated';
  });

  it('keeps continuations and monitors by depth, with the flags that say so', () => {
    const { t, n } = nativeThread();
    pushNativeFrame(t, method('tiny', '()V'), 0);
    const lock = jvm.heap.newObject(cls);
    const k = (): undefined => undefined;
    setNativeFrameContinuation(t, k);
    setNativeFrameLock(t, lock);
    expect(nativeFrame(t, 0).flags & 3).toBe(3);
    expect(n.continuations[0]).toBe(k);
    expect(n.locks[0]).toBe(lock);
    // the monitor is a root while the frame holds it
    jvm.collect();
    expect(() => check(lock)).not.toThrow();
    setNativeFrameContinuation(t, undefined);
    setNativeFrameLock(t, null);
    expect(nativeFrame(t, 0).flags & 3).toBe(0);
    popNativeFrame(t);
    expect(n.continuations.length).toBe(0);
    t.state = 'terminated';
  });
});

describe('roots', () => {
  it('an object reachable only from a slot survives collections; above the top frame\'s end it does not', () => {
    const { t } = nativeThread();
    expect(pushNativeFrame(t, method('a', A_DESC), 0)).toBe('pushed');
    const end = nativeFrame(t, 0).end;
    // a chain of objects from the slot
    const head = jvm.heap.newObject(cls);
    let last = head;
    const chain = [head];
    for (let i = 0; i < 50; i++) {
      const o = jvm.heap.newObject(cls);
      jvm.setField(last, 'next', 'Ljava/lang/Object;', o);
      chain.push((last = o));
    }
    writeSlot(t, 5, 'Ljava/lang/Object;', head);
    // in the last slot of the frame (stale or not, it is below the end)
    const atEnd = jvm.heap.newObject(cls);
    writeSlot(t, end - 1, 'Ljava/lang/Object;', atEnd);
    const above = jvm.heap.newObject(cls);
    writeSlot(t, end, 'Ljava/lang/Object;', above);
    // under the stress mode: freed memory is poisoned and every access checked
    const was = STRESS;
    setStress(true);
    try {
      for (let round = 0; round < 20; round++) {
        // garbage between the collections
        for (let i = 0; i < 200; i++) jvm.heap.newObject(cls);
        jvm.collect();
        let o = readSlot(t, 5, 'Ljava/lang/Object;') as JObject;
        for (const want of chain) {
          expect(o).toBe(want);
          check(o);
          o = jvm.getField(o, 'next', 'Ljava/lang/Object;') as JObject;
        }
        expect(o).toBeNull();
        expect(() => check(atEnd)).not.toThrow();
      }
    } finally {
      setStress(was);
    }
    expect(() => check(above)).toThrow(/not a live object/);
    expect(readSlot(t, 5, 'Ljava/lang/Object;')).toBe(head);
    t.state = 'terminated';
  });

  it('an int slot equal to a live object\'s offset keeps it; one equal to a freed object\'s frees nothing and resurrects nothing', () => {
    const { t } = nativeThread();
    pushNativeFrame(t, method('a', A_DESC), 0);
    const kept = jvm.heap.newObject(cls);
    const gone = jvm.heap.newObject(cls);
    writeSlot(t, 0, 'I', kept);
    jvm.collect();
    expect(() => check(kept)).not.toThrow();
    expect(() => check(gone)).toThrow(/not a live object/);
    writeSlot(t, 1, 'I', gone);
    jvm.collect();
    expect(() => check(gone)).toThrow(/not a live object/);
    expect(() => check(kept)).not.toThrow();
    t.state = 'terminated';
  });

  it("a long's high word is never read as a reference: an object named only there is freed", () => {
    const { t } = nativeThread();
    pushNativeFrame(t, method('a', A_DESC), 0);
    const high = jvm.heap.newObject(cls);
    const low = jvm.heap.newObject(cls);
    // slot 2 holds `high` in its high word only; slot 4's low word is `low`, as conservative as an int
    writeSlot(t, 2, 'J', BigInt(high) << 32n);
    writeSlot(t, 4, 'J', (5n << 32n) | BigInt(low));
    jvm.collect();
    expect(() => check(high)).toThrow(/not a live object/);
    expect(() => check(low)).not.toThrow();
    t.state = 'terminated';
  });
});

describe('growth and limits', () => {
  it('the values and frame areas grow, contents and records the same, at new addresses, and the old areas are collected', () => {
    const { t } = nativeThread();
    const tiny = method('tiny', '()V');
    const a = method('a', A_DESC);
    for (let i = 0; i < THREAD_INITIAL_FRAMES; i++) expect(pushNativeFrame(t, tiny, 0)).toBe('pushed');
    expect(pushNativeFrame(t, tiny, 0)).toBe('grow');
    for (let i = 0; i < 64; i++) writeSlot(t, i, 'I', i * 7 + 1);
    writeSlot(t, THREAD_INITIAL_SLOTS - 2, 'J', 0x1234_5678_9abc_def0n);
    const before = nativeRecord(t);
    const allFrames = (): ReturnType<typeof nativeFrame>[] => Array.from({ length: frameCount(t) }, (_, i) => nativeFrame(t, i));
    const frames = allFrames();
    expect(growNativeThread(t, 0, THREAD_INITIAL_FRAMES + 1)).toBe('grown');
    expect(allFrames()).toEqual(frames);
    const mid = nativeRecord(t);
    expect(mid.frames).not.toBe(before.frames);
    expect(mid.framesCapacity).toBe(2 * THREAD_INITIAL_FRAMES);
    expect(mid.values).toBe(before.values);
    expect(pushNativeFrame(t, tiny, 0)).toBe('pushed');
    popNativeFrame(t);
    // a frame that would end past the values area
    expect(pushNativeFrame(t, a, THREAD_INITIAL_SLOTS - 3)).toBe('grow');
    expect(frameCount(t)).toBe(THREAD_INITIAL_FRAMES);
    const framesBefore = allFrames();
    expect(growNativeThread(t, THREAD_INITIAL_SLOTS + 20, 0)).toBe('grown');
    expect(allFrames()).toEqual(framesBefore);
    const after = nativeRecord(t);
    expect(after.values).not.toBe(before.values);
    expect(after.valuesLimit).toBe(2 * THREAD_INITIAL_SLOTS);
    expect(after.frames).toBe(mid.frames);
    expect(pushNativeFrame(t, a, THREAD_INITIAL_SLOTS - 3)).toBe('pushed');
    popNativeFrame(t);
    for (let i = 0; i < 64; i++) expect(readSlot(t, i, 'I')).toBe(i * 7 + 1);
    expect(readSlot(t, THREAD_INITIAL_SLOTS - 2, 'J')).toBe(0x1234_5678_9abc_def0n);
    jvm.collect();
    expect(() => check(before.values - TABLE_PAYLOAD)).toThrow(/not a live object/);
    expect(() => check(before.frames - TABLE_PAYLOAD)).toThrow(/not a live object/);
    expect(() => check(after.values - TABLE_PAYLOAD)).not.toThrow();
    expect(() => check(after.frames - TABLE_PAYLOAD)).not.toThrow();
    t.state = 'terminated';
  });

  it('growth with no room changes nothing, and a retry succeeds', () => {
    const { t } = nativeThread();
    for (const n of [1, 2]) {
      const before = nativeRecord(t);
      failTableAllocation(n);
      expect(growNativeThread(t, THREAD_INITIAL_SLOTS + 1, THREAD_INITIAL_FRAMES + 1)).toBe('no-room');
      failTableAllocation(undefined);
      expect(nativeRecord(t)).toEqual(before);
    }
    expect(growNativeThread(t, THREAD_INITIAL_SLOTS + 1, THREAD_INITIAL_FRAMES + 1)).toBe('grown');
    t.state = 'terminated';
  });

  it('reports an overflow at the limits instead of throwing', () => {
    const { t } = nativeThread();
    const before = nativeRecord(t);
    expect(growNativeThread(t, THREAD_MAX_SLOTS + 1, 0)).toBe('overflow');
    expect(growNativeThread(t, 0, THREAD_MAX_FRAMES + 1)).toBe('overflow');
    expect(pushNativeFrame(t, method('a', A_DESC), THREAD_MAX_SLOTS - 3)).toBe('overflow');
    expect(nativeRecord(t)).toEqual(before);
    const tiny = method('tiny', '()V');
    for (let i = 0; i < THREAD_MAX_FRAMES; i++) {
      let r = pushNativeFrame(t, tiny, 0);
      if (r === 'grow') {
        expect(growNativeThread(t, 0, i + 1)).toBe('grown');
        r = pushNativeFrame(t, tiny, 0);
      }
      expect(r).toBe('pushed');
    }
    expect(frameCount(t)).toBe(THREAD_MAX_FRAMES);
    expect(pushNativeFrame(t, tiny, 0)).toBe('overflow');
    expect(frameCount(t)).toBe(THREAD_MAX_FRAMES);
    t.state = 'terminated';
  });
});

describe('creation and release', () => {
  it('creation with no room at any of its allocations changes nothing, and a retry succeeds', () => {
    const count = nativeThreadCount();
    for (const n of [1, 2, 3]) {
      const t = newThread();
      failTableAllocation(n);
      expect(createNativeThread(jvm, t)).toBeNull();
      failTableAllocation(undefined);
      expect(t.native).toBeNull();
      expect(nativeThreadCount()).toBe(count);
      const n2 = createNativeThread(jvm, t);
      expect(n2).not.toBeNull();
      expect(nativeThreadAt(t)).toBe(n2!.at);
      t.state = 'terminated';
    }
    expect(nativeThreadCount()).toBe(count);
  });

  it('2,000 threads created and finished leave the heap and the count where they were', () => {
    jvm.collect();
    const base = heapStats().usedBytes;
    const count = nativeThreadCount();
    const owned = nativeThreadCountOf(jvm.tables!);
    const obj = jvm.heap.newObject(cls);
    const records: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const t = newThread();
      let n = createNativeThread(jvm, t);
      if (n === null) {
        jvm.collect();
        n = createNativeThread(jvm, t);
      }
      expect(n).not.toBeNull();
      if (i % 500 === 0) records.push(n!.at);
      pushNativeFrame(t, method('a', A_DESC), 0);
      writeSlot(t, 5, 'Ljava/lang/Object;', obj);
      t.state = 'terminated';
      expect(n!.live).toBe(false);
      expect(U32[(n!.at >>> 2)]).toBe(THREAD_IS_DEAD);
      if (i % 100 === 99) {
        jvm.collect();
        expect(heapStats().usedBytes - base).toBeLessThan(64 * 1024);
        expect(nativeThreadCount()).toBe(count);
        expect(nativeThreadCountOf(jvm.tables!)).toBe(owned);
      }
    }
    for (const at of records) expect(() => check(at - TABLE_PAYLOAD)).toThrow(/not a live object/);
  });

  it('a disposed Jvm\'s native threads are dead and kept no more', async () => {
    const other = newJvm(native);
    const t = newThread();
    const n = createNativeThread(other, t)!;
    const t2 = newThread();
    const n2 = createNativeThread(other, t2)!;
    expect(nativeThreadCount()).toBeGreaterThanOrEqual(2);
    const before = nativeThreadCount();
    other.dispose();
    expect(nativeThreadCount()).toBe(before - 2);
    for (const x of [n, n2]) {
      expect(x.live).toBe(false);
      expect(U32[x.at >>> 2]).toBe(THREAD_IS_DEAD);
    }
    expect(() => nativeThreadAt(t)).toThrow(/no live frames/);
    // closing again does nothing
    closeNativeThreads(other.tables!);
    jvm.collect();
    expect(() => check(n.at - TABLE_PAYLOAD)).toThrow(/not a live object/);
  });

  it('refuses a thread that has frames already, and a Jvm without the C module', () => {
    const { t } = nativeThread();
    expect(() => createNativeThread(jvm, t)).toThrow(/already has frames/);
    expect(() => createNativeThread({ tables: undefined }, newThread())).toThrow(/C module/);
    t.state = 'terminated';
  });
});
