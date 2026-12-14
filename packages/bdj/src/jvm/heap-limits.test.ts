// SPDX-License-Identifier: LGPL-3.0-or-later
// The heap's limits and its collector, with heaps sized for each test: the heap is the process's, so these tests run
// in a file of their own, each with its own sizes and every JVM disposed after it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Invoke } from './interpreter';
import { Jvm } from './jvm';
import { arrayLength, classOf, ints, monitorOf, nativeData, setMonitor, setNativeData } from './object';
import { check, heapStats, resetHeap, setStress, sideTableSizes } from './store';
import type { HeapSizes } from './store';
import type { JObject } from './values';
import { VirtualClock, assembleClass, keepAlive } from '../../../../tests/helpers/jvm-asm';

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
const INVOKESTATIC = 0xb8, IRETURN = 0xac, T_INT = 10;
const OBJECT = ['class', 'java/lang/Object'] as const;
const KEEP = ['field', 'T', 'keep', '[Ljava/lang/Object;'] as const;

describe('the heap and its collector', () => {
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

  it("keeps an object a native holds only in its continuation across the Java call it makes, through a collection", async () => {
    const jvm = newJvm();
    setStress(true);
    const object = jvm.bootClass('java/lang/Object');
    let checked = false;
    jvm.natives.register({
      // makes a string, calls T.gc() and reads the string afterwards
      'T.hold()I': (ctx) => {
        const s = ctx.jvm.heap.newString('kept by a continuation');
        ctx.jvm.heap.newObject(object); // garbage, which the collection frees
        return new Invoke(gc, [], () => {
          check(s);
          checked = true;
          return ctx.jvm.heap.jsString(s) === 'kept by a continuation' ? 1 : 0;
        });
      },
      'T.gc()V': (ctx) => {
        ctx.jvm.collect();
        return undefined;
      },
    });
    const cls = jvm.loader.define('T', assembleClass('T', [
      { name: 'm', desc: '()I', code: [INVOKESTATIC, { c: ['method', 'T', 'hold', '()I'] }, IRETURN] },
      { name: 'hold', desc: '()I' },
      { name: 'gc', desc: '()V' },
    ]), null, null);
    const gc = cls.methods.get('gc()V')!;
    const freedBefore = heapStats().collections;
    expect(await jvm.callStatic('T', 'm', '()I')).toBe(1);
    expect(checked).toBe(true);
    expect(heapStats().collections).toBeGreaterThan(freedBefore);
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
