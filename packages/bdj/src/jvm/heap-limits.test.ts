// SPDX-License-Identifier: LGPL-3.0-or-later
// The heap's limits and its collector, with heaps sized for each test: the heap is the process's, so these tests run
// in a file of their own, each with its own sizes and every JVM disposed after it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Invoke, Suspend } from './interpreter';
import { JavaThrowable } from './values';
import { Jvm } from './jvm';
import { arrayLength, classOf, getInt, ints, monitorOf, nativeData, setMonitor, setNativeData } from './object';
import { U32, check, collectorStats, heapBuffer, heapStats, inEmergency, resetHeap, setStress, sideTableSizes } from './store';
import { moduleOfBuffer } from './native/module';
import { HEAP_MONITORS, MONITOR_ENTRY_BYTES, MONITOR_OBJECT, OBJECT_MONITOR } from './native/layout';
import type { HeapSizes } from './store';
import type { JObject } from './values';
import type { JClass } from './loader';
import type { JThread } from './threads';
import { VirtualClock, assembleClass, keepAlive, storedZip } from '../../../../tests/helpers/jvm-asm';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../bdj-classlib/rt-bdj.jar'),
];
const MB = 1 << 20;

const made: Jvm[] = [];
const newJvm = (heapBytes?: HeapSizes): Jvm => {
  const clock = new VirtualClock();
  const jvm = new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, ...(heapBytes ? { heapBytes } : {}) });
  made.push(jvm);
  return jvm;
};

afterEach(() => {
  setStress(false);
  for (const jvm of made.splice(0)) jvm.dispose();
  resetHeap();
});

const BIPUSH = 0x10, LDC_W = 0x13, ISTORE_0 = 0x3b, ILOAD_0 = 0x1a, IFLE = 0x9e, IREM = 0x70, NEWARRAY = 0xbc;
const ANEWARRAY = 0xbd, AASTORE = 0x53, IINC = 0x84, GOTO = 0xa7, RETURN = 0xb1, GETSTATIC = 0xb2, PUTSTATIC = 0xb3;
const ACONST_NULL = 0x01, ASTORE_0 = 0x4b, ALOAD_0 = 0x2a, ICONST_0 = 0x03, ICONST_2 = 0x05, DUP = 0x59;
const INVOKESTATIC = 0xb8, IRETURN = 0xac, T_INT = 10, POP = 0x57, ICONST_M1 = 0x02;
const OBJECT = ['class', 'java/lang/Object'] as const;
const KEEP = ['field', 'T', 'keep', '[Ljava/lang/Object;'] as const;

describe('the heap and its collector', () => {
  it('the memory figures carry the heap in use, its block, its maximum, and the collections and the time they took', () => {
    const jvm = newJvm({ initial: 1 * MB, max: 8 * MB });
    jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    const before = jvm.memoryStats();
    jvm.collect();
    jvm.collect();
    const after = jvm.memoryStats();
    expect(after.heapCollections - before.heapCollections).toBe(2);
    expect(after.heapCollectMs).toBeGreaterThanOrEqual(before.heapCollectMs);
    expect(before.heapUsedBytes).toBeGreaterThan(0);
    expect(after.heapUsedBytes).toBeLessThan(before.heapUsedBytes);
    expect(after.heapBlockBytes).toBeGreaterThanOrEqual(before.heapUsedBytes);
    expect(after.heapMaxBytes).toBe(8 * MB);
  });

  it('a loop that makes 200,000 arrays, keeping the last 10, runs in an 8 MB heap and leaves under 2 MB in use', async () => {
    const jvm = newJvm({ initial: 1 * MB, max: 8 * MB });
    // keep = new Object[10]; for (int i = 200000; i > 0; i--) keep[i % 10] = new int[16];
    const code = [
      BIPUSH, 10, ANEWARRAY, { c: OBJECT }, PUTSTATIC, { c: KEEP }, // 0..7
      LDC_W, { c: ['int', 200_000] as const }, ISTORE_0, // 8..11
      ILOAD_0, IFLE, 0, 21, // 12..15: to 34
      GETSTATIC, { c: KEEP }, ILOAD_0, BIPUSH, 10, IREM, BIPUSH, 16, NEWARRAY, T_INT, AASTORE, // 16..27
      IINC, 0, 0xff, GOTO, 0xff, 0xed, // 28..33: back to 12
      RETURN, // 34
    ];
    jvm.loader.define('T', assembleClass('T', [{ name: 'm', desc: '()V', code }], [['keep', '[Ljava/lang/Object;']]), null, null);
    await jvm.callStatic('T', 'm', '()V');
    // 200,000 arrays of 80 bytes are 16 MB: the scheduler collected between slices
    expect(heapStats().collections).toBeGreaterThan(0);
    jvm.collect();
    expect(heapStats().usedBytes).toBeLessThan(2 * MB);
  });

  it('a loop that allocates many times the heap within one time slice, keeping only the last few, collects as often as it must', async () => {
    const jvm = newJvm({ initial: 1 * MB, max: 8 * MB });
    jvm.threads.slice = 1e9; // the whole loop in one slice: no collection between slices to rely on
    const code = [
      BIPUSH, 10, ANEWARRAY, { c: OBJECT }, PUTSTATIC, { c: KEEP },
      LDC_W, { c: ['int', 800_000] as const }, ISTORE_0, // 800,000 arrays of 80 bytes: 8 times the heap
      ILOAD_0, IFLE, 0, 21,
      GETSTATIC, { c: KEEP }, ILOAD_0, BIPUSH, 10, IREM, BIPUSH, 16, NEWARRAY, T_INT, AASTORE,
      IINC, 0, 0xff, GOTO, 0xff, 0xed,
      RETURN,
    ];
    jvm.loader.define('T', assembleClass('T', [{ name: 'm', desc: '()V', code }], [['keep', '[Ljava/lang/Object;']]), null, null);
    await jvm.callStatic('T', 'm', '()V');
    expect(heapStats().collections).toBeGreaterThan(2);
  });

  it('a heap filled to its maximum and then freed is collected by the C collector afterwards, in the C mode', async () => {
    const jvm = newJvm({ initial: 1 * MB, max: 1 * MB });
    // Object[] list = null; for (;;) { Object[] node = new Object[2]; node[0] = list; list = node; }: to the maximum
    const fill = [
      ACONST_NULL, ASTORE_0,
      ICONST_2, ANEWARRAY, { c: OBJECT }, DUP, ICONST_0, ALOAD_0, AASTORE, ASTORE_0,
      GOTO, 0xff, 0xf7,
    ];
    // keep = new Object[10]; for (int i = 50000; i > 0; i--) keep[i % 10] = new int[16];
    const churn = [
      BIPUSH, 10, ANEWARRAY, { c: OBJECT }, PUTSTATIC, { c: KEEP },
      LDC_W, { c: ['int', 50_000] as const }, ISTORE_0,
      ILOAD_0, IFLE, 0, 21,
      GETSTATIC, { c: KEEP }, ILOAD_0, BIPUSH, 10, IREM, BIPUSH, 16, NEWARRAY, T_INT, AASTORE,
      IINC, 0, 0xff, GOTO, 0xff, 0xed,
      RETURN,
    ];
    jvm.loader.define('T', assembleClass('T', [{ name: 'fill', desc: '()V', code: fill }, { name: 'churn', desc: '()V', code: churn }], [['keep', '[Ljava/lang/Object;']]), null, null);
    await expect(jvm.callStatic('T', 'fill', '()V')).rejects.toThrow('java.lang.OutOfMemoryError: Java heap space');
    const before = collectorStats();
    const collectionsBefore = heapStats().collections;
    // the list is garbage now: 50,000 arrays of 80 bytes (4 MB) through the freed heap, then one more collection
    await jvm.callStatic('T', 'churn', '()V');
    jvm.collect();
    const after = collectorStats();
    const collections = heapStats().collections - collectionsBefore;
    expect(collections).toBeGreaterThan(2);
    expect(heapStats().usedBytes).toBeLessThan(MB / 2);
    // the C mode: the heap is on the C module's memory (BDJ_NATIVE=1)
    if (moduleOfBuffer(heapBuffer()!) !== undefined) {
      // every one in C: none fell back to the TypeScript collector
      expect(after.native - before.native).toBe(collections);
      expect(after.fallbacks - before.fallbacks).toBe(0);
    } else {
      expect(after.native - before.native).toBe(0);
    }
  });

  it('a heap of 1 MB that every object stays reachable from throws OutOfMemoryError', async () => {
    const jvm = newJvm({ initial: 1 * MB, max: 1 * MB });
    // Object[] list = null; for (;;) { Object[] node = new Object[2]; node[0] = list; list = node; }
    const code = [
      ACONST_NULL, ASTORE_0, // 0..1
      ICONST_2, ANEWARRAY, { c: OBJECT }, DUP, ICONST_0, ALOAD_0, AASTORE, ASTORE_0, // 2..10
      GOTO, 0xff, 0xf7, // 11..13: back to 2
    ];
    jvm.loader.define('T', assembleClass('T', [{ name: 'm', desc: '()V', code }]), null, null);
    await expect(jvm.callStatic('T', 'm', '()V')).rejects.toThrow('java.lang.OutOfMemoryError: Java heap space');
  });

  it('two threads that each keep everything they make on a 1 MB heap both get OutOfMemoryError within a few collections', { timeout: 20_000 }, async () => {
    const jvm = newJvm({ initial: 1 * MB, max: 1 * MB });
    let b: JThread | null = null;
    let caughtByA = '';
    let bEnded: () => void = () => {};
    const bDone = new Promise<undefined>((r) => (bEnded = () => r(undefined)));
    const T = (): JClass => jvm.loader.loadBoot('T')!;
    jvm.natives.register({
      'T.spawnB()V': (ctx) => {
        b = ctx.jvm.threads.spawn(null, T().methods.get('chain()V')!, []);
        b.onTerminate = bEnded;
        return undefined;
      },
      'T.gotA(Ljava/lang/Throwable;)V': (ctx, e) => void (caughtByA = ctx.jvm.describe(e as JObject)),
      'T.waitB()V': () => new Suspend(bDone),
    });
    // chain(): Object[] list = null; for (;;) { Object[] node = new Object[2]; node[0] = list; list = node; }
    const chain = [ACONST_NULL, ASTORE_0, ICONST_2, ANEWARRAY, { c: OBJECT }, DUP, ICONST_0, ALOAD_0, AASTORE, ASTORE_0, GOTO, 0xff, 0xf7];
    // m(): spawnB(); try { chain(); } catch (Throwable e) { gotA(e); } waitB();
    const m = [
      INVOKESTATIC, { c: ['method', 'T', 'spawnB', '()V'] as const }, // 0..2
      INVOKESTATIC, { c: ['method', 'T', 'chain', '()V'] as const }, // 3..5
      GOTO, 0, 6, // 6..8: to 12
      INVOKESTATIC, { c: ['method', 'T', 'gotA', '(Ljava/lang/Throwable;)V'] as const }, // 9..11
      INVOKESTATIC, { c: ['method', 'T', 'waitB', '()V'] as const }, // 12..14
      RETURN, // 15
    ];
    jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()V', code: m, handlers: [[3, 6, 9, 'java/lang/Throwable']] },
      { name: 'chain', desc: '()V', code: chain },
      { name: 'spawnB', desc: '()V' },
      { name: 'gotA', desc: '(Ljava/lang/Throwable;)V' },
      { name: 'waitB', desc: '()V' },
    ]), null, null);
    const before = heapStats().collections;
    await jvm.callStatic('T', 'm', '()V');
    expect(caughtByA).toBe('java.lang.OutOfMemoryError: Java heap space');
    const bt = b as JThread | null;
    expect(bt!.state).toBe('terminated');
    expect(bt!.uncaught).not.toBeNull();
    expect(jvm.describe(bt!.uncaught!)).toBe('java.lang.OutOfMemoryError: Java heap space');
    expect(heapStats().collections - before).toBeLessThan(100);
  });

  it('a class whose static fields find no room gets OutOfMemoryError in Java, and loads once memory is freed', async () => {
    // Big has 65,000 int statics, a statics object of 520,016 bytes
    const fields: [string, string][] = Array.from({ length: 65_000 }, (_, i) => [`f${i}`, 'I']);
    const big = storedZip([['Big.class', assembleClass('Big', [], fields)]]);
    const clock = new VirtualClock();
    resetHeap({ initial: 1 * MB, max: 1 * MB });
    const jvm = new Jvm({ bootJars: [...BOOT, big], nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} });
    made.push(jvm);
    let caught = '';
    jvm.natives.register({ 'T.got(Ljava/lang/Throwable;)V': (_ctx, e) => void (caught = jvm.describe(e as JObject)) });
    // m(): try { return Big.f0; } catch (Throwable e) { got(e); return -1; }
    jvm.loader.define('T', assembleClass('T', [
      {
        name: 'm', desc: '()I', handlers: [[0, 4, 4, 'java/lang/Throwable']],
        code: [GETSTATIC, { c: ['field', 'Big', 'f0', 'I'] }, IRETURN, INVOKESTATIC, { c: ['method', 'T', 'got', '(Ljava/lang/Throwable;)V'] }, ICONST_M1, IRETURN],
      },
      { name: 'got', desc: '(Ljava/lang/Throwable;)V' },
    ]), null, null);
    // the OutOfMemoryError's classes first, so that making one takes little of the reserve
    jvm.loader.loadBoot('java/lang/OutOfMemoryError');
    // 1.2 MB kept, from the reserve: past the heap's maximum, with too little of the block left for Big's statics
    const k = keepAlive(jvm);
    k.keep(inEmergency(() => jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 300_000)));
    expect(await jvm.callStatic('T', 'm', '()I')).toBe(-1);
    expect(caught).toBe('java.lang.OutOfMemoryError: Java heap space');
    k.release();
    jvm.collect();
    expect(await jvm.callStatic('T', 'm', '()I')).toBe(0);
  });

  it('an allocating intrinsic on a heap full of garbage lets its bytecode collect and go on, where it threw OutOfMemoryError', async () => {
    const jvm = newJvm({ initial: 16 * MB, max: 32 * MB });
    await jvm.boot();
    jvm.threads.slice = 1e9; // the whole loop in one slice: the heap fills with garbage before any slice boundary
    const SIPUSH = 0x11, T_CHAR = 5, ASTORE_1 = 0x4c, ALOAD_1 = 0x2b;
    // char[] src = new char[4096]; for (int i = 10000; i > 0; i--) Arrays.copyOfRange(src, 0, 4096);
    // (8 KB a copy, 80 MB in all: more than twice the heap)
    const code = [
      SIPUSH, 0x10, 0x00, NEWARRAY, T_CHAR, ASTORE_1, // 0..5
      LDC_W, { c: ['int', 10_000] as const }, ISTORE_0, // 6..9
      ILOAD_0, IFLE, 0, 18, // 10..13: to 29
      ALOAD_1, ICONST_0, SIPUSH, 0x10, 0x00, INVOKESTATIC, { c: ['method', 'java/util/Arrays', 'copyOfRange', '([CII)[C'] as const }, POP, // 14..22
      IINC, 0, 0xff, GOTO, 0xff, 0xf0, // 23..28: back to 10
      RETURN, // 29
    ];
    jvm.loader.define('T', assembleClass('T', [{ name: 'm', desc: '()V', code }]), null, null);
    const before = heapStats().collections;
    await jvm.callStatic('T', 'm', '()V');
    expect(heapStats().collections - before).toBeGreaterThan(1);
  });

  it('in stress, a view of the block taken before it grows is empty after, and the data is in the new block', () => {
    const jvm = newJvm({ initial: 1 * MB, max: 64 * MB });
    setStress(true);
    const intArray = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    const a = jvm.heap.newArray(intArray, 4);
    const stale = ints(a);
    stale.set([1, 2, 3, 4]);
    const blockBefore = heapStats().blockBytes;
    jvm.heap.newArray(intArray, blockBefore / 4); // more than the whole block: it grows
    expect(heapStats().blockBytes).toBeGreaterThan(blockBefore);
    expect(stale.length).toBe(0);
    stale[0] = 99; // writes nothing
    expect([...ints(a)]).toEqual([1, 2, 3, 4]);
  });

  it("keeps an object a native holds only in its continuation across the Java call it makes, through a collection", async () => {
    const jvm = newJvm();
    setStress(true);
    const object = jvm.bootClass('java/lang/Object');
    let checked = false;
    let waiting = false;
    let resume: () => void = () => {};
    jvm.natives.register({
      // makes a string, calls T.wait() and reads the string afterwards
      'T.hold()I': (ctx) => {
        const s = ctx.jvm.heap.newString('kept by a continuation');
        ctx.jvm.heap.newObject(object); // garbage, which the collection frees
        return new Invoke(pause, [], () => {
          check(s);
          checked = true;
          return ctx.jvm.heap.jsString(s) === 'kept by a continuation' ? 1 : 0;
        });
      },
      // the thread suspends here, so the test can collect at a safe point
      'T.pause()V': () => {
        waiting = true;
        return new Suspend(new Promise<undefined>((r) => (resume = () => r(undefined))));
      },
      'T.collectHere()V': (ctx) => {
        ctx.jvm.collect();
        return undefined;
      },
    });
    const cls = jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()I', code: [INVOKESTATIC, { c: ['method', 'T', 'hold', '()I'] }, IRETURN] },
      { name: 'hold', desc: '()I' },
      { name: 'pause', desc: '()V' },
      { name: 'collectHere', desc: '()V' },
      { name: 'unsafe', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'collectHere', '()V'] }, RETURN] },
    ]), null, null);
    const pause = cls.methods.get('pause()V')!;
    const done = jvm.callStatic('T', 'm', '()I');
    while (!waiting) await new Promise((r) => setTimeout(r, 1));
    const before = heapStats().collections;
    jvm.collect();
    expect(heapStats().collections).toBe(before + 1);
    resume();
    expect(await done).toBe(1);
    expect(checked).toBe(true);
    // a collection while Java code or a native runs is refused
    await expect(jvm.callStatic('T', 'unsafe', '()V')).rejects.toThrow(/not at a safe point/);
  });

  it("lets go of a native's scope whose continuation threw, and keeps a still-suspended outer native's object", async () => {
    const jvm = newJvm();
    let resume: () => void = () => {};
    let heldAtStart = -1;
    let heldInSuspend = -1;
    let heldAfterOuterAlloc = -1;
    let outerObject = 0;
    jvm.natives.register({
      // makes an object, then runs mid(), and reads the object when mid() returns
      'T.outer()I': (ctx) => {
        heldAtStart = ctx.thread.held.length;
        const x = ctx.jvm.heap.newString('kept by the outer native');
        outerObject = x;
        heldAfterOuterAlloc = ctx.thread.held.length;
        return new Invoke(ctx.jvm.loader.loadBoot('T')!.methods.get('mid()V')!, [], () => {
          check(x);
          return ctx.jvm.heap.jsString(x) === 'kept by the outer native' ? 1 : 0;
        });
      },
      // makes an object and runs nop(); its continuation makes another and throws
      'T.inner()V': (ctx) => {
        ctx.jvm.heap.newString('the inner native\'s');
        return new Invoke(ctx.jvm.loader.loadBoot('T')!.methods.get('nop()V')!, [], () => {
          ctx.jvm.heap.newString('dropped');
          throw new JavaThrowable(ctx.jvm.throwNew('java/lang/RuntimeException', 'from a continuation').exception);
        });
      },
      'T.susp()V': (ctx) => {
        heldInSuspend = ctx.thread.held.length;
        return new Suspend(new Promise<undefined>((r) => (resume = () => r(undefined))));
      },
    });
    jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()I', code: [INVOKESTATIC, { c: ['method', 'T', 'outer', '()I'] }, IRETURN] },
      // try { inner(); } catch (Throwable e) {} susp();
      { name: 'mid', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'inner', '()V'] }, GOTO, 0, 4, POP, INVOKESTATIC, { c: ['method', 'T', 'susp', '()V'] }, RETURN], handlers: [[0, 3, 6, 'java/lang/Throwable']] },
      { name: 'nop', desc: '()V', code: [RETURN] },
      { name: 'outer', desc: '()I' },
      { name: 'inner', desc: '()V' },
      { name: 'susp', desc: '()V' },
    ]), null, null);
    const done = jvm.callStatic('T', 'm', '()I');
    while (heldInSuspend < 0) await new Promise((r) => setTimeout(r, 1));
    // the inner native's scope is gone with its continuation: only what the outer one holds is left
    expect(heldInSuspend).toBe(heldAfterOuterAlloc);
    expect(heldAtStart).toBeGreaterThanOrEqual(0);
    jvm.collect(); // the thread is suspended: a safe point
    check(outerObject);
    resume();
    expect(await done).toBe(1);
  });

  it("leaves a suspended thread's native scopes alone while another thread's exception unwinds through its own", async () => {
    const jvm = newJvm();
    setStress(true);
    jvm.threads.collectEvery = 1;
    let resume: () => void = () => {};
    let suspended: { scopes: number[]; held: number } | null = null;
    let a: JThread | null = null;
    let b: JThread | null = null;
    let outerObject = 0;
    const T = (): JClass => jvm.loader.loadBoot('T')!;
    jvm.natives.register({
      // thread A: makes an object, starts thread B, then runs mid() (which suspends), and reads the object after
      'T.outer()I': (ctx) => {
        a = ctx.thread;
        const x = ctx.jvm.heap.newString('kept by the suspended native');
        outerObject = x;
        b = ctx.jvm.threads.spawn(null, T().methods.get('b()V')!, []);
        return new Invoke(T().methods.get('mid()V')!, [], () => (ctx.jvm.heap.jsString(x) === 'kept by the suspended native' ? 1 : 0));
      },
      // thread B: makes objects in a native whose continuation throws, unwinding past its scope to a handler
      'T.inner()V': (ctx) => {
        // thread A is suspended by now: what its scopes are while it waits
        const at = a as JThread | null;
        if (at?.state === 'suspended-native') suspended = { scopes: [...at.scopes], held: at.held.length };
        ctx.jvm.heap.newString("thread B's");
        return new Invoke(T().methods.get('nop()V')!, [], () => {
          throw new JavaThrowable(ctx.jvm.throwNew('java/lang/RuntimeException', 'from a continuation').exception);
        });
      },
      'T.susp()V': () => {
        return new Suspend(new Promise<undefined>((r) => (resume = () => r(undefined))));
      },
    });
    jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()I', code: [INVOKESTATIC, { c: ['method', 'T', 'outer', '()I'] }, IRETURN] },
      { name: 'mid', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'susp', '()V'] }, RETURN] },
      // try { inner(); } catch (Throwable e) {}
      { name: 'b', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'inner', '()V'] }, GOTO, 0, 4, POP, RETURN], handlers: [[0, 3, 6, 'java/lang/Throwable']] },
      { name: 'nop', desc: '()V', code: [RETURN] },
      { name: 'outer', desc: '()I' },
      { name: 'inner', desc: '()V' },
      { name: 'susp', desc: '()V' },
    ]), null, null);
    const done = jvm.callStatic('T', 'm', '()I');
    while (suspended === null || (b as JThread | null)?.state !== 'terminated') await new Promise((r) => setTimeout(r, 1));
    const s = suspended as { scopes: number[]; held: number };
    // thread B's exception closed its own scope; thread A's (the outer and the suspended natives', open while it
    // waits) are as they were
    expect(s.scopes.length).toBe(4);
    expect((a as JThread | null)!.scopes).toEqual(s.scopes);
    expect((a as JThread | null)!.held.length).toBe(s.held);
    expect((b as JThread | null)!.scopes).toEqual([]);
    jvm.collect();
    check(outerObject);
    resume();
    expect(await done).toBe(1);
  });

  it("frees an unreachable object's monitor and native data with it", () => {
    const jvm = newJvm();
    jvm.collect();
    const before = sideTableSizes();
    const o = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    setMonitor(o, { owner: null, count: 0, entrySet: [], waitSet: [] });
    setNativeData(o, { note: 'gone with its object' });
    expect(monitorOf(o)).not.toBeNull();
    expect(nativeData(o)).not.toBeNull();
    expect(sideTableSizes()).toEqual({ monitors: before.monitors + 1, nativeData: before.nativeData + 1 });
    jvm.collect();
    expect(sideTableSizes()).toEqual(before);
  });

  describe('a monitor entry overwritten from Java (a forged reference can reach the table)', () => {
    /** A thread that waits for ever on a native suspension (alive, never running). */
    const waiting = (jvm: Jvm): JThread => jvm.threads.spawnWith(null, () => new Suspend(new Promise(() => {})));
    /** A JVM, a thread holding the monitor of `o` (kept), and the 32-bit word index of that monitor's entry. */
    const held = (): { jvm: Jvm; o: JObject; other: JThread; entry: number } => {
      const jvm = newJvm();
      const { keep } = keepAlive(jvm);
      const o = keep(jvm.heap.newObject(jvm.bootClass('java/lang/Object')));
      const other = waiting(jvm);
      expect(jvm.threads.monitorEnter(other, o)).toBe(true);
      const i = U32[(o + OBJECT_MONITOR) >>> 2]!;
      return { jvm, o, other, entry: (U32[HEAP_MONITORS >>> 2]! + i * MONITOR_ENTRY_BYTES) >>> 2 };
    };

    it('a non-object in the entry does not stop the collector, and the monitor stays held', () => {
      const { jvm, o, other, entry } = held();
      U32[entry + (MONITOR_OBJECT >>> 2)] = 12345;
      jvm.collect();
      expect(monitorOf(o)).toMatchObject({ owner: other, count: 1 });
      expect(U32[entry + (MONITOR_OBJECT >>> 2)]).toBe(o);
    });

    it('a dead value in the entry does not free the monitor its object still names', () => {
      const { jvm, o, other, entry } = held();
      U32[entry + (MONITOR_OBJECT >>> 2)] = 0;
      jvm.collect();
      expect(monitorOf(o)).toMatchObject({ owner: other, count: 1 });
      // the index is not handed to another object while `o` still has it
      const p = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
      expect(jvm.threads.monitorEnter(waiting(jvm), p)).toBe(true);
      expect(U32[(p + OBJECT_MONITOR) >>> 2]).not.toBe(U32[(o + OBJECT_MONITOR) >>> 2]);
    });

    it("an object whose header names another object's monitor has none of its own", () => {
      const { jvm, o, other } = held();
      const p = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
      U32[(p + OBJECT_MONITOR) >>> 2] = U32[(o + OBJECT_MONITOR) >>> 2]!;
      expect(monitorOf(p)).toBeNull();
      // taking it gives `p` a monitor of its own and leaves `o`'s alone
      const third = waiting(jvm);
      expect(jvm.threads.monitorEnter(third, p)).toBe(true);
      expect(monitorOf(p)).toMatchObject({ owner: third, count: 1 });
      expect(monitorOf(o)).toMatchObject({ owner: other, count: 1 });
      setMonitor(p, null);
      expect(monitorOf(o)).toMatchObject({ owner: other, count: 1 });
    });
  });

  it("frees a disposed JVM's objects at the next collection", () => {
    const jvm = newJvm();
    jvm.heap.intern('held by the intern table');
    jvm.collect();
    expect(heapStats().usedBytes).toBeGreaterThan(0);
    jvm.dispose();
    made.splice(made.indexOf(jvm), 1);
    jvm.collect();
    expect(heapStats().usedBytes).toBe(0);
  });

  it("halts a disposed JVM's threads once: a later halt or dispose touches none of its freed objects", async () => {
    for (const haltFirst of [true, false]) {
      const a = newJvm();
      await a.boot();
      setStress(true);
      // as BdjRuntime.close does on a stop, and again when the worker is terminated
      if (haltFirst) a.threads.halt();
      a.dispose();
      made.splice(made.indexOf(a), 1);
      newJvm().collect(); // another JVM's collection frees the disposed JVM's objects, its java.lang.Threads among them
      expect(() => a.threads.halt()).not.toThrow();
      expect(() => a.dispose()).not.toThrow();
      setStress(false);
      for (const jvm of made.splice(0)) jvm.dispose();
    }
  });

  it("halts while a run is under way without touching an ended thread's freed java.lang.Thread", async () => {
    const jvm = newJvm();
    setStress(true);
    // a java.lang.Thread nothing in Java reaches, made outside any thread's code: only thread B holds it, while B lives
    // (kept by the test until B has it: A's run may collect before, where it links a class)
    const { keep, release } = keepAlive(jvm);
    const threadObject = keep(jvm.heap.newObject(jvm.bootClass('java/lang/Thread')));
    let b: JThread | null = null;
    jvm.natives.register({
      // thread A starts thread B, then waits on the host
      'T.go()V': (ctx) => {
        b = ctx.jvm.threads.spawn(threadObject, ctx.jvm.loader.loadBoot('T')!.methods.get('nop()V')!, []);
        release();
        b.syncStatus(ctx.jvm.threadStatusSlot);
        return new Suspend(new Promise<undefined>(() => {}));
      },
    });
    jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'go', '()V'] }, RETURN] },
      { name: 'nop', desc: '()V', code: [RETURN] },
      { name: 'go', desc: '()V' },
    ]), null, null);
    const done = jvm.callStatic('T', 'm', '()V');
    while ((b as JThread | null)?.state !== 'terminated') await new Promise((r) => setTimeout(r, 1));
    // B has ended, and a collection frees its Thread: A is suspended, the run still under way
    jvm.collect();
    expect(() => check(threadObject)).toThrow(/not a live object/);
    expect(() => jvm.threads.halt()).not.toThrow();
    await done;
  });

  it('leaves nothing registered with the heap when a JVM cannot be built (an unreadable boot jar)', () => {
    const clock = new VirtualClock();
    expect(() => new Jvm({ bootJars: [new Uint8Array(16)], nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} })).toThrow();
    // the next collection reads only whole JVMs' roots, and no JVM is left undisposed
    const jvm = newJvm();
    expect(() => jvm.collect()).not.toThrow();
    jvm.dispose();
    made.splice(made.indexOf(jvm), 1);
    expect(() => resetHeap()).not.toThrow();
  });

  it('refuses to dispose a JVM from inside one of its natives', async () => {
    const jvm = newJvm();
    jvm.natives.register({ 'T.closeMe()V': (ctx) => void ctx.jvm.dispose() });
    jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'closeMe', '()V'] }, RETURN] },
      { name: 'closeMe', desc: '()V' },
    ]), null, null);
    await expect(jvm.callStatic('T', 'm', '()V')).rejects.toThrow(/Jvm.dispose was called while Java code or a native runs/);
  });

  it('gives a cloned object its own native data, which outlives the original', () => {
    const jvm = newJvm();
    const o = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    const original = { note: 'the original' };
    setNativeData(o, original);
    const copy = jvm.heap.clone(o);
    expect(nativeData(copy)).toBe(original);
    setNativeData(copy, { note: 'the copy' });
    expect(nativeData(o)).toBe(original);
    setNativeData(copy, null);
    expect(nativeData(o)).toBe(original);
    expect(nativeData(copy)).toBeNull();
    const kept = { note: 'kept' };
    setNativeData(copy, kept);
    const k = keepAlive(jvm);
    k.keep(copy);
    jvm.collect(); // frees the original
    expect(nativeData(copy)).toBe(kept);
    const other = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    setNativeData(other, { note: 'another' });
    expect(nativeData(copy)).toBe(kept);
  });

  it('clones an array with its length and contents', () => {
    const jvm = newJvm();
    const a = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 3);
    ints(a).set([4, 5, 6]);
    const b = jvm.heap.clone(a);
    expect(arrayLength(b)).toBe(3);
    expect([...ints(b)]).toEqual([4, 5, 6]);
  });

  it('in stress, an accessor refuses a null or 0 object instead of reading the block', () => {
    newJvm();
    setStress(true);
    expect(() => getInt(null as unknown as JObject, 0)).toThrow(/not a live object/);
    expect(() => getInt(0 as JObject, 0)).toThrow(/not a live object/);
  });

  it('keeps interned strings through a collection', () => {
    const jvm = newJvm();
    setStress(true);
    const s: JObject = jvm.heap.intern('a survivor');
    jvm.heap.newString('garbage');
    jvm.collect();
    check(s);
    expect(classOf(s).name).toBe('java/lang/String');
    expect(jvm.heap.jsString(s)).toBe('a survivor');
    expect(jvm.heap.intern('a survivor')).toBe(s);
  });
});

describe('in stress, a reference is checked where it enters Java from the TypeScript side', () => {
  const ARETURN = 0xb0;
  /** A JVM in stress with class T, and an object made, then freed by a collection, whose offset is still known. */
  const setUp = (natives: Parameters<Jvm['natives']['register']>[0]): { jvm: Jvm; freed: number; ran: () => boolean } => {
    const jvm = newJvm();
    setStress(true);
    let ran = false;
    jvm.natives.register({ 'T.mark()V': () => void (ran = true), ...natives });
    jvm.loader.define('T', assembleClass('T', [
      // take(o) { mark(); }: its bytecode runs only if the call goes through
      { name: 'take', desc: '(Ljava/lang/Object;)V', code: [INVOKESTATIC, { c: ['method', 'T', 'mark', '()V'] }, RETURN] },
      { name: 'id', desc: '(I)I', code: [ILOAD_0, IRETURN] },
      { name: 'callTake', desc: '()V', code: [INVOKESTATIC, { c: ['method', 'T', 'go', '()V'] }, RETURN] },
      { name: 'callGive', desc: '()Ljava/lang/Object;', code: [INVOKESTATIC, { c: ['method', 'T', 'give', '()Ljava/lang/Object;'] }, ARETURN] },
      { name: 'callId', desc: '()I', code: [INVOKESTATIC, { c: ['method', 'T', 'goInt', '()I'] }, IRETURN] },
      { name: 'mark', desc: '()V' },
      { name: 'go', desc: '()V' },
      { name: 'give', desc: '()Ljava/lang/Object;' },
      { name: 'goInt', desc: '()I' },
    ]), null, null);
    const freed = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    jvm.collect();
    expect(() => check(freed)).toThrow(/not a live object/);
    return { jvm, freed, ran: () => ran };
  };

  it('a freed object passed as an Invoke argument throws at the call, before any bytecode of the callee runs', async () => {
    let freed = 0;
    const s = setUp({ 'T.go()V': (ctx) => new Invoke(ctx.jvm.loader.loadBoot('T')!.methods.get('take(Ljava/lang/Object;)V')!, [freed as JObject], () => undefined) });
    freed = s.freed;
    await expect(s.jvm.callStatic('T', 'callTake', '()V')).rejects.toThrow(`${freed} is not a live object`);
    expect(s.ran()).toBe(false);
  });

  it('a native returning a freed object throws at the return', async () => {
    let freed = 0;
    const s = setUp({ 'T.give()Ljava/lang/Object;': () => freed });
    freed = s.freed;
    await expect(s.jvm.callStatic('T', 'callGive', '()Ljava/lang/Object;')).rejects.toThrow(`${freed} is not a live object`);
  });

  it('a freed object handed to a new thread throws at the spawn', () => {
    const s = setUp({});
    expect(() => s.jvm.threads.spawn(null, s.jvm.loader.loadBoot('T')!.methods.get('take(Ljava/lang/Object;)V')!, [s.freed as JObject])).toThrow(/not a live object/);
  });

  it('an int whose value equals a freed offset is no reference: it passes and returns unchecked', async () => {
    let freed = 0;
    const s = setUp({ 'T.goInt()I': (ctx) => new Invoke(ctx.jvm.loader.loadBoot('T')!.methods.get('id(I)I')!, [freed], (v) => v) });
    freed = s.freed;
    expect(await s.jvm.callStatic('T', 'callId', '()I')).toBe(freed);
  });
});
