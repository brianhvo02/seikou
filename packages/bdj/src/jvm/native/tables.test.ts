/*
 * Original code for Seikou: tests of the class and method records the BD-J virtual machine keeps in the block for a
 * Jvm made with the C module.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryBacking } from '../block';
import { JClass, selectMethod, type JMethod } from '../loader';
import { Jvm } from '../jvm';
import { wordCode } from '../interpreter';
import { U32, collectNow, createHeapOn, heapBlockSizes, resetHeap, type HeapSizes } from '../store';
import {
  CLASS_COMPONENT,
  CLASS_DEPTH,
  CLASS_DISPLAY,
  CLASS_ELEMENT_BYTES,
  CLASS_FLAGS,
  CLASS_INSTANCE_BYTES,
  CLASS_INTERFACE_METHODS,
  CLASS_IS_ARRAY,
  CLASS_IS_DEAD,
  CLASS_IS_INITIALISED,
  CLASS_IS_INTERFACE,
  CLASS_IS_LIVE,
  CLASS_IS_PRIMITIVE,
  CLASS_IS_REF_ARRAY,
  CLASS_IS_ROOT,
  CLASS_ITABLE,
  CLASS_ITABLE_LENGTH,
  CLASS_SLOTS,
  CLASS_STATICS,
  CLASS_SUPER,
  CLASS_VTABLE,
  CLASS_VTABLE_LENGTH,
  HANDLER_BYTES,
  HANDLER_CATCH,
  HANDLER_END,
  HANDLER_PC,
  HANDLER_START,
  HEAP_CLASS_DIRECTORY,
  HEAP_CLASS_DIRECTORY_CAPACITY,
  HEAP_METHOD_DIRECTORY,
  HEAP_METHOD_DIRECTORY_CAPACITY,
  HEAP_TABLE_CLASS,
  METHOD_ARG_SLOTS,
  METHOD_CLASS,
  METHOD_CODE,
  METHOD_CODE_LENGTH,
  METHOD_FLAGS,
  METHOD_FRAME_SLOTS,
  METHOD_HANDLERS,
  METHOD_HANDLER_COUNT,
  METHOD_HAS_INTRINSIC,
  METHOD_INTERFACE,
  METHOD_INTERFACE_SLOT,
  METHOD_IS_ABSTRACT,
  METHOD_IS_DEAD,
  METHOD_IS_LIVE,
  METHOD_IS_NATIVE,
  METHOD_IS_STATIC,
  METHOD_IS_SYNCHRONIZED,
  METHOD_MAX_LOCALS,
  METHOD_RETURNS_VOID,
  METHOD_RETURNS_WIDE,
  METHOD_VTABLE_INDEX,
  TABLE_CHUNK_RECORDS,
  TABLE_UNRESOLVED,
} from './layout';
import { loadNativeModule, type NativeModule } from './module';
import { classRecordAt, codeFor, methodRecordAt, setInitialTableChunks, tableMemory, tablesFor } from './tables';
import { VirtualClock, assembleClass, type AsmMethod } from '../../../../../tests/helpers/jvm-asm';
import { readNativeModule } from '../../../../../tests/helpers/bdj-native';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../../bdj-classlib/rt-bdj.jar'),
];
const SIZES: HeapSizes = { initial: 16 * 1024 * 1024, max: 96 * 1024 * 1024 };

const word = (at: number): number => U32[at >>> 2]!;
const signed = (at: number): number => U32[at >>> 2]! | 0;
const words = (at: number, n: number): number[] => (at === 0 ? [] : Array.from(U32.subarray(at >>> 2, (at >>> 2) + n)));

/** A heap on a fresh C module's memory, the process's from now on. */
async function moduleHeap(): Promise<NativeModule> {
  resetHeap();
  const native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
  createHeapOn(SIZES, memoryBacking(native.memory));
  return native;
}

function newJvm(native?: NativeModule, collectEvery?: number): Jvm {
  const clock = new VirtualClock();
  return new Jvm({
    bootJars: BOOT,
    nowMs: clock.nowMs,
    setTimer: clock.setTimer,
    stdout: () => {},
    stderr: () => {},
    ...(native ? { native } : {}),
    ...(collectEvery !== undefined ? { collectEvery } : {}),
  });
}

const ALOAD_0 = 0x2a, ICONST_0 = 0x03, ICONST_1 = 0x04, ICONST_2 = 0x05, IRETURN = 0xac, RETURN = 0xb1, POP = 0x57;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7;
const PUBLIC = 0x0001, STATIC = 0x0008, ABSTRACT = 0x0400;

const init = (sup: string): AsmMethod => ({
  name: '<init>', desc: '()V', access: PUBLIC, maxLocals: 1,
  code: [ALOAD_0, INVOKESPECIAL, { c: ['method', sup, '<init>', '()V'] }, RETURN],
});
const returns = (name: string, value: number, access = PUBLIC): AsmMethod => ({ name, desc: '()I', access, code: [value, IRETURN] });
const count = { c: ['field', 't/A', 'count', 'I'] } as const;

/** The hierarchy: a class, a subclass overriding one method, an interface with two implementers and an abstract one. */
function defineHierarchy(jvm: Jvm): void {
  const define = (name: string, bytes: Uint8Array): JClass => jvm.loader.define(name, bytes, null, null);
  define('t/A', assembleClass('t/A', [
    init('java/lang/Object'),
    returns('f', ICONST_1),
    { name: 'g', desc: '()I', access: PUBLIC, maxLocals: 1, code: [ALOAD_0, INVOKEVIRTUAL, { c: ['method', 't/A', 'f', '()I'] }, IRETURN] },
    { name: '<clinit>', desc: '()V', access: STATIC, code: [ICONST_2, PUTSTATIC, count, RETURN] },
    {
      name: 's', desc: '()I', code: [GETSTATIC, count, IRETURN, POP, ICONST_0, IRETURN],
      handlers: [[0, 3, 3, 'java/lang/RuntimeException'], [0, 3, 3, null]],
    },
    { name: 'n', desc: '(JLjava/lang/Object;)J', access: PUBLIC | 0x0100 },
    { name: 'w', desc: '()D', access: PUBLIC | 0x0020, code: [0x0e, 0xaf], maxLocals: 1 },
  ], [['count', 'I']], 'java/lang/Object', { instanceFields: [['x', 'I'], ['o', 'Ljava/lang/Object;']] }));
  define('t/B', assembleClass('t/B', [init('t/A'), returns('f', ICONST_2)], [], 't/A'));
  define('t/I', assembleClass('t/I', [
    { name: 'h', desc: '()I', access: PUBLIC | ABSTRACT },
    returns('d', ICONST_1),
    returns('k', ICONST_2, PUBLIC | STATIC),
  ], [], 'java/lang/Object', { access: 0x0601 }));
  define('t/C1', assembleClass('t/C1', [init('java/lang/Object'), returns('h', ICONST_1)], [], 'java/lang/Object', { interfaces: ['t/I'] }));
  define('t/C2', assembleClass('t/C2', [init('t/A'), returns('h', ICONST_2), returns('d', ICONST_2)], [], 't/A', { interfaces: ['t/I'] }));
  define('t/Abs', assembleClass('t/Abs', [init('java/lang/Object')], [], 'java/lang/Object', { access: 0x0421, interfaces: ['t/I'] }));
  jvm.loader.loadBoot('[I');
  jvm.loader.loadBoot('[[Ljava/lang/Object;');
}

/** The interface's methods invokeinterface can name, in slot order. */
const interfaceMethods = (i: JClass): JMethod[] =>
  [...i.methods.values()].filter((m) => !m.isStatic && (m.access & 0x0002) === 0 && m.name !== '<clinit>' && m.name !== '<init>');

/** Assignability answered from the records alone, as code over the block alone answers it: no walk of JS objects. */
function assignable(a: number, b: number): boolean {
  if (a === b) return true;
  const ra = classRecordAt(a);
  const rb = classRecordAt(b);
  const fa = word(ra + CLASS_FLAGS);
  const fb = word(rb + CLASS_FLAGS);
  if (((fa | fb) & CLASS_IS_PRIMITIVE) !== 0) return false;
  if ((fb & CLASS_IS_INTERFACE) !== 0) {
    // a binary search of the sorted interface table
    const table = word(ra + CLASS_ITABLE);
    let lo = 0;
    let hi = word(ra + CLASS_ITABLE_LENGTH) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const id = word(table + 8 * mid);
      if (id === b) return true;
      if (id < b) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }
  if ((fb & CLASS_IS_ROOT) !== 0) return true;
  if ((fa & CLASS_IS_ARRAY) !== 0 || (fb & CLASS_IS_ARRAY) !== 0) {
    if ((fa & fb & CLASS_IS_ARRAY) === 0) return false;
    const ca = word(ra + CLASS_COMPONENT);
    const cb = word(rb + CLASS_COMPONENT);
    const primitive = ((word(classRecordAt(ca) + CLASS_FLAGS) | word(classRecordAt(cb) + CLASS_FLAGS)) & CLASS_IS_PRIMITIVE) !== 0;
    return primitive ? ca === cb : assignable(ca, cb);
  }
  const depth = word(rb + CLASS_DEPTH);
  return depth <= word(ra + CLASS_DEPTH) && word(word(ra + CLASS_DISPLAY) + 4 * depth) === b;
}

/** Checks every record of `jvm`'s classes and methods against the loader's own objects. */
function checkRecords(jvm: Jvm, native: NativeModule): void {
  const classes = jvm.loader.classById;
  for (const c of classes) {
    const r = classRecordAt(c.classId);
    expect(r, c.name).not.toBe(0);
    let flags = CLASS_IS_LIVE;
    if (c.isInterface) flags |= CLASS_IS_INTERFACE;
    if (c.componentType) flags |= CLASS_IS_ARRAY;
    if (c.state === 'initialized') flags |= CLASS_IS_INITIALISED;
    if (c.isPrimitive) flags |= CLASS_IS_PRIMITIVE;
    if (c.name === 'java/lang/Object' && c.loader === null) flags |= CLASS_IS_ROOT;
    if (c.componentType && !c.componentType.isPrimitive) flags |= CLASS_IS_REF_ARRAY;
    const supers: number[] = [];
    for (let s = c.superClass; s; s = s.superClass) supers.unshift(s.classId);
    const plain = !c.componentType && !c.isInterface && !c.isPrimitive;
    const itable = [...c.allInterfaces()].sort((x, y) => x.classId - y.classId);
    const itableWords = words(word(r + CLASS_ITABLE), 2 * word(r + CLASS_ITABLE_LENGTH));
    expect({
      flags: word(r + CLASS_FLAGS),
      superId: word(r + CLASS_SUPER),
      depth: word(r + CLASS_DEPTH),
      display: words(word(r + CLASS_DISPLAY), word(r + CLASS_DEPTH) + 1),
      slots: word(r + CLASS_SLOTS),
      elementBytes: word(r + CLASS_ELEMENT_BYTES),
      component: word(r + CLASS_COMPONENT),
      statics: word(r + CLASS_STATICS),
      vtable: words(word(r + CLASS_VTABLE), word(r + CLASS_VTABLE_LENGTH)),
      itable: itableWords.filter((_, i) => i % 2 === 0),
      interfaceMethods: word(r + CLASS_INTERFACE_METHODS),
      instanceBytes: word(r + CLASS_INSTANCE_BYTES),
    }, c.name).toEqual({
      flags,
      superId: c.superClass?.classId ?? 0,
      depth: supers.length,
      display: [...supers, c.classId],
      slots: c.componentType ? 0 : c.instanceFields.length,
      elementBytes: c.elementBytes,
      component: c.componentType?.classId ?? 0,
      statics: c.statics,
      vtable: c.vtable.map((m) => m.id),
      itable: itable.map((i) => i.classId),
      interfaceMethods: c.isInterface ? interfaceMethods(c).length : 0,
      instanceBytes: plain ? (16 + 8 * c.instanceFields.length + 7) & ~7 : 0,
    });
    // each interface's method table: the method invokeinterface selects for each slot
    itable.forEach((i, k) => {
      const table = itableWords[2 * k + 1]!;
      const want = c.isInterface || c.isPrimitive ? [] : interfaceMethods(i).map((m) => selectMethod(c, m)?.id ?? 0);
      expect(words(table, want.length), `${c.name} for ${i.name}`).toEqual(want);
      if (c.isInterface) expect(table).toBe(0);
    });
    expect(native.classRecord(c.classId)).toBe(r);
    for (const m of c.methods.values()) {
      expect(m.id).toBeGreaterThan(0);
      expect(tablesFor(jvm)!.methodById(m.id)).toBe(m);
      const mr = methodRecordAt(m.id);
      expect(native.methodRecord(m.id)).toBe(mr);
      let mf = METHOD_IS_LIVE;
      if (m.isStatic) mf |= METHOD_IS_STATIC;
      if (m.isNative) mf |= METHOD_IS_NATIVE;
      if (m.isSynchronized) mf |= METHOD_IS_SYNCHRONIZED;
      if (m.isAbstract) mf |= METHOD_IS_ABSTRACT;
      if (m.intrinsic !== undefined) mf |= METHOD_HAS_INTRINSIC;
      if (m.returnType === 'J' || m.returnType === 'D') mf |= METHOD_RETURNS_WIDE;
      if (m.returnType === 'V') mf |= METHOD_RETURNS_VOID;
      const slot = c.isInterface ? interfaceMethods(c).indexOf(m) : -1;
      expect({
        flags: word(mr + METHOD_FLAGS),
        cls: word(mr + METHOD_CLASS),
        codeLength: word(mr + METHOD_CODE_LENGTH),
        maxLocals: word(mr + METHOD_MAX_LOCALS),
        argSlots: word(mr + METHOD_ARG_SLOTS),
        frameSlots: word(mr + METHOD_FRAME_SLOTS),
        vtableIndex: signed(mr + METHOD_VTABLE_INDEX),
        iface: word(mr + METHOD_INTERFACE),
        slot: signed(mr + METHOD_INTERFACE_SLOT),
      }, m.nativeKey).toEqual({
        flags: mf,
        cls: c.classId,
        codeLength: m.code?.code.length ?? 0,
        maxLocals: m.code?.maxLocals ?? 0,
        argSlots: m.argSlots,
        frameSlots: m.code ? Math.max(m.code.maxLocals, m.argSlots) + m.code.maxStack : 0,
        vtableIndex: m.vtableIndex,
        iface: slot >= 0 ? c.classId : 0,
        slot,
      });
      if (word(mr + METHOD_CODE) !== 0) checkCode(m);
    }
  }
}

/** The block's copy of `m`'s code and exception table against its word code and its Code attribute. */
function checkCode(m: JMethod): void {
  const mr = methodRecordAt(m.id);
  expect(words(word(mr + METHOD_CODE), word(mr + METHOD_CODE_LENGTH)), m.nativeKey).toEqual(Array.from(wordCode(m)));
  const handlers = m.code!.handlers;
  expect(word(mr + METHOD_HANDLER_COUNT)).toBe(handlers.length);
  const table = word(mr + METHOD_HANDLERS);
  handlers.forEach((h, i) => {
    const e = table + i * HANDLER_BYTES;
    const resolved = h.catchType === 0 ? undefined : m.cls.resolved[h.catchType];
    expect([word(e + HANDLER_START), word(e + HANDLER_END), word(e + HANDLER_PC), word(e + HANDLER_CATCH)]).toEqual([
      h.startPc,
      h.endPc,
      h.handlerPc,
      h.catchType === 0 ? 0 : resolved instanceof JClass ? resolved.classId : TABLE_UNRESOLVED | h.catchType,
    ]);
  });
}

/** For every ordered pair of classes, assignability from the records equals the loader's answer. */
function checkAssignability(jvm: Jvm): number {
  const classes = jvm.loader.classById;
  let pairs = 0;
  const wrong: string[] = [];
  for (const a of classes) {
    for (const b of classes) {
      pairs++;
      if (assignable(a.classId, b.classId) !== a.isSubclassOf(b)) wrong.push(`${a.name} -> ${b.name}`);
    }
  }
  expect(wrong.slice(0, 10)).toEqual([]);
  return pairs;
}

describe('class and method records in the block', () => {
  let native: NativeModule;
  let jvm: Jvm;
  /** Record addresses of the first classes, taken before the directories grew. */
  let early: { cls: JClass; at: number }[];
  let earlyMethods: { m: JMethod; at: number }[];

  beforeAll(async () => {
    native = await moduleHeap();
    setInitialTableChunks(1);
    jvm = newJvm(native, 1);
    defineHierarchy(jvm);
    expect(word(HEAP_CLASS_DIRECTORY_CAPACITY)).toBe(1);
    early = jvm.loader.classById.map((cls) => ({ cls, at: classRecordAt(cls.classId) }));
    earlyMethods = jvm.loader.classById.flatMap((c) => [...c.methods.values()].map((m) => ({ m, at: methodRecordAt(m.id) })));
    await jvm.boot();
    // enough classes beyond the boot's for several chunks of records
    for (let i = 0; i < 600; i++) {
      const name = `t/G${i}`;
      jvm.loader.define(name, assembleClass(name, [init(i % 2 === 0 ? 't/A' : 't/C1'), returns('f', ICONST_2)], [], i % 2 === 0 ? 't/A' : 't/C1'), null, null);
    }
  }, 120_000);

  afterAll(() => {
    jvm.dispose();
    setInitialTableChunks(undefined);
    resetHeap();
  });

  it('grows the directories by chunks without moving a record', () => {
    expect(jvm.loader.classById.length).toBeGreaterThan(3 * TABLE_CHUNK_RECORDS);
    expect(word(HEAP_CLASS_DIRECTORY_CAPACITY)).toBeGreaterThan(2);
    expect(word(HEAP_METHOD_DIRECTORY_CAPACITY)).toBeGreaterThan(1);
    for (const { cls, at } of early) expect(classRecordAt(cls.classId)).toBe(at);
    for (const { m, at } of earlyMethods) expect(methodRecordAt(m.id)).toBe(at);
  });

  it('holds what the loader says of every class and method, where C finds it', () => {
    checkRecords(jvm, native);
    const capacity = word(HEAP_CLASS_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS;
    for (let id = 0; id < capacity + 3; id++) expect(native.classRecord(id)).toBe(classRecordAt(id));
    const methods = word(HEAP_METHOD_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS;
    for (let id = 0; id < methods + 3; id++) expect(native.methodRecord(id)).toBe(methodRecordAt(id));
  });

  it('answers assignability for every pair of loaded classes from the display and the interface table', () => {
    expect(checkAssignability(jvm)).toBeGreaterThan(9 * TABLE_CHUNK_RECORDS * TABLE_CHUNK_RECORDS);
  });

  it('keeps the word code and exception table, unchanged when the method runs and is quickened', async () => {
    const a = jvm.loader.loadBoot('t/A')!;
    const s = a.methods.get('s()I')!;
    expect(s.quick).toBeUndefined();
    const at = codeFor(s);
    expect(codeFor(s)).toBe(at);
    expect(word(methodRecordAt(s.id) + METHOD_CODE)).toBe(at);
    checkCode(s);
    const before = words(at, s.code!.code.length);
    // not initialised until s runs
    expect(word(classRecordAt(a.classId) + CLASS_FLAGS) & CLASS_IS_INITIALISED).toBe(0);
    expect(await jvm.callStatic('t/A', 's', '()I')).toBe(2);
    expect(word(classRecordAt(a.classId) + CLASS_FLAGS) & CLASS_IS_INITIALISED).toBe(CLASS_IS_INITIALISED);
    expect(Array.from(s.quick!)).not.toEqual(before);
    expect(words(at, s.code!.code.length)).toEqual(before);
    checkCode(s);
    // abstract and native methods have no code
    expect(codeFor(a.methods.get('n(JLjava/lang/Object;)J')!)).toBe(0);
  });

  it('keeps every record whole across collections', async () => {
    for (const c of jvm.loader.classById) for (const m of c.methods.values()) if (m.code && m.id % 7 === 0) codeFor(m);
    jvm.collect();
    jvm.collect();
    checkRecords(jvm, native);
    checkAssignability(jvm);
    // collections at every slice boundary while Java runs
    expect(await jvm.callStatic('t/A', 's', '()I')).toBe(2);
    checkRecords(jvm, native);
  });

  it('kills a disposed Jvm\'s records and keeps the tables bounded over 200 Jvms', () => {
    const one = (): Jvm => {
      const j = newJvm(native);
      j.loader.define('t/A', assembleClass('t/A', [init('java/lang/Object'), returns('f', ICONST_1)]), null, null);
      return j;
    };
    const round = (n: number): void => {
      for (let i = 0; i < n; i++) {
        const j = one();
        const ids = j.loader.classById.map((c) => c.classId);
        const methods = j.loader.classById.flatMap((c) => [...c.methods.values()].map((m) => m.id));
        for (const m of j.loader.classById.flatMap((c) => [...c.methods.values()])) if (m.code) codeFor(m);
        j.dispose();
        for (const id of ids) expect(word(classRecordAt(id) + CLASS_FLAGS)).toBe(CLASS_IS_DEAD);
        for (const id of methods) expect(word(methodRecordAt(id) + METHOD_FLAGS)).toBe(METHOD_IS_DEAD);
        for (const id of methods) expect(tablesFor(jvm)!.methodById(id)).toBeUndefined();
        collectNow();
      }
    };
    round(20);
    collectNow();
    const after20 = { memory: tableMemory().bytes, classes: word(HEAP_CLASS_DIRECTORY_CAPACITY), methods: word(HEAP_METHOD_DIRECTORY_CAPACITY) };
    round(180);
    collectNow();
    const after200 = { memory: tableMemory().bytes, classes: word(HEAP_CLASS_DIRECTORY_CAPACITY), methods: word(HEAP_METHOD_DIRECTORY_CAPACITY) };
    expect(after200).toEqual(after20);
    checkRecords(jvm, native);
  }, 120_000);
});

describe('a Jvm without the C module', () => {
  it('keeps no tables and allocates nothing for them', () => {
    resetHeap();
    const jvm = newJvm();
    defineHierarchy(jvm);
    expect([word(HEAP_CLASS_DIRECTORY), word(HEAP_METHOD_DIRECTORY), word(HEAP_TABLE_CLASS)]).toEqual([0, 0, 0]);
    expect(tablesFor(jvm)).toBeUndefined();
    for (const c of jvm.loader.classById) for (const m of c.methods.values()) expect(m.id).toBe(0);
    jvm.dispose();
    resetHeap();
  });

  it('refuses the module while the heap is not on its memory', async () => {
    resetHeap();
    const native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
    expect(() => newJvm(native)).toThrow(/heap.*module's memory/);
    resetHeap();
  });
});
