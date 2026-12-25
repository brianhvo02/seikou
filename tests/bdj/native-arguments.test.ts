/*
 * Original code for Seikou: the references the C loop hands TypeScript. The code check knows no types, so bytecode can
 * present an int, the middle of an object or a freed object where a native, an intrinsic, a loop hook or a native's
 * continuation reads an object. In the loop's mode every such value must be null or a live object of a Java class by
 * the time TypeScript would use it, or the thread gets VerifyError and the TypeScript code never runs: a call's
 * arguments by its target's descriptor (the receiver included), a hooked method's reference parameters, a value a
 * continuation takes as a reference, and the exception an unwind hands TypeScript. A local beyond the parameters that
 * a loop hook names as a reference reaches it as null for 0, and the hook declines unless it is null or an array of
 * the kind it names. Before the check, an int handed to
 * System.arraycopy as its destination wrote the block's header: an inflate stream's state (after which inflating on
 * it never returned) and, through the result area, the C module's own static data.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import type { Jvm, JvmOptions } from '@seikou/bdj/jvm/jvm';
import type { JMethod } from '@seikou/bdj/jvm/loader';
import { Invoke, PendingThrow } from '@seikou/bdj/jvm/interpreter';
import { bytes, ints as intsOf, setRefAt } from '@seikou/bdj/jvm/object';
import { DATA_VALUES, STRESS, U32, U8, allocate } from '@seikou/bdj/jvm/store';
import { JThread } from '@seikou/bdj/jvm/threads';
import type { JArray, JValue } from '@seikou/bdj/jvm/values';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { codeChecksum } from '@seikou/bdj/jvm/natives/intrinsics/common';
import { callExitForTests } from '@seikou/bdj/jvm/native/driver';
import {
  EXIT_CALL, FRAME_FLAGS, FRAME_MARKER, FRAME_RECORD_BYTES, HEAP_HEADER_BYTES, HEAP_MARKS, HEAP_MARKS_BYTES, HEAP_METHOD_DIRECTORY, HEAP_RESULT,
  C_CALL_DRAW_IMAGE, C_CALL_DRAW_SPAN, C_CALL_INFLATE_BYTES, C_CALL_PNG_UPDATE_CRC, C_CALL_RECTANGLE_INIT, C_CALL_RECTANGLE_INTERSECTION, C_CALL_RECTANGLE_IS_EMPTY, C_CALL_RECTANGLE_COPY, C_CALL_RECTANGLE_SET_BOUNDS_FROM, C_CALL_RECTANGLE_SET_BOUNDS, C_CALL_RECTANGLE_RESHAPE, C_CALL_RECTANGLE_SET_SIZE, C_CALL_RECTANGLE_RESIZE, C_CALL_SHA_COMPRESS, C_CALL_DIS_READ_INT, C_CALL_DIS_READ_UNSIGNED_SHORT, C_PARAMS_RECTANGLE_INIT_WORDS, METHOD_C_CALL, METHOD_C_PARAMS, OBJECT_HEADER_BYTES, EXIT_UNSUPPORTED, HEAP_STARTS, HEAP_STARTS_BYTES, HEAP_STREAM_SLOTS, HEAP_TOP, NO_OPCODE, STREAM_ARENA, STREAM_SLOT_BYTES, TABLE_PAYLOAD, THREAD_DEPTH,
  THREAD_BUDGET, THREAD_ENTRY_DEPTH, THREAD_EXIT_A, THREAD_FRAMES, THREAD_MAX_SLOTS, THREAD_VALUES, THREAD_VALUES_LIMIT, OBJECT_LENGTH,
} from '@seikou/bdj/jvm/native/layout';
import { openStream, streamInflate } from '@seikou/bdj/jvm/native/streams';
import { createNativeThread, nativeRecord, pushNativeFrame, writeSlot } from '@seikou/bdj/jvm/native/threads-native';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import { jvmInMode } from '../helpers/bdj-modes';
import { apartFromJarSlot, nativeFixedData, readNativeModule } from '../helpers/bdj-native';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { cCallCounts } from '@seikou/bdj/jvm/native/kernels';
import { methodRecordAt, tablesFor } from '@seikou/bdj/jvm/native/tables';

const file = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const RT = file('../../packages/bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../packages/bdj-classlib/libbluray-j2se.jar'), file('../../packages/bdj-classlib/libbluray-awt-j2se.jar'), RT];

function options(): Omit<JvmOptions, 'native' | 'typescriptThreads'> {
  return {
    bootJars: BOOT_JARS,
    nowMs: () => 0,
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(RT), nowMs: () => 0 }),
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
    // the class library's intrinsics, as the BD-J worker runs: the calls whose twin is one of them have their numbers
    extraIntrinsics: registerClassLibraryIntrinsics,
    systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]),
  };
}

/** A parameter descriptor's letter: I (and the other ints), J, F, D, or L for a reference (an array included). */
function params(desc: string): string[] {
  const out: string[] = [];
  for (let i = 1; desc[i] !== ')'; i++) {
    let c = desc[i]!;
    while (desc[i] === '[') i++;
    if (desc[i] === 'L') i = desc.indexOf(';', i);
    if (c === '[') c = 'L';
    out.push('BCSZ'.includes(c) ? 'I' : c);
  }
  return out;
}

const slotsOf = (p: string): number => (p === 'J' || p === 'D' ? 2 : 1);
const LOAD: Record<string, number> = { I: 0x15, L: 0x15, J: 0x16, F: 0x17, D: 0x18 };

/**
 * A static method that calls `name` of class `cls` (static, or by invokespecial or invokevirtual on its first argument)
 * with its own arguments, each reference of the target's descriptor (and the receiver) taken as an int: what a title's
 * bytecode can do, the code check proving only the stack's depth.
 */
function caller(cls: string, name: string, desc: string, how: 'static' | 'special' | 'virtual'): { name: string; desc: string; method: object } {
  const ps = params(desc);
  const all = how === 'static' ? ps : ['L', ...ps];
  const slots = all.reduce((n, p) => n + slotsOf(p), 0);
  const code: (number | { c: ['method', string, string, string] })[] = [];
  let s = 0;
  for (const p of all) {
    code.push(LOAD[p]!, s);
    s += slotsOf(p);
  }
  code.push(how === 'static' ? 0xb8 : how === 'special' ? 0xb7 : 0xb6, { c: ['method', cls, name, desc] });
  const ret = desc.slice(desc.indexOf(')') + 1);
  code.push(ret === 'V' ? 0xb1 : 0xac);
  const own = `(${all.map((p) => (p === 'L' ? 'I' : p)).join('')})${ret === 'V' ? 'V' : 'I'}`;
  const callerName = `call_${how}_${name}`;
  return { name: callerName, desc: own, method: { name: callerName, desc: own, maxLocals: Math.max(slots, 1), maxStack: Math.max(slots, 1), code } };
}

/** FNV-1a over the block's bytes in each [from, to) of `ranges`. */
function hash(ranges: readonly (readonly [number, number])[]): number {
  let h = 0x811c9dc5;
  for (const [from, to] of ranges) for (let i = from; i < to; i++) h = Math.imul(h ^ U8[i]!, 0x01000193);
  return h >>> 0;
}

/**
 * The header's bytes that nothing but the inflate kernels and the C module change: the start and mark bitmaps' words,
 * the stream slots' count, the C module's static data (below its stack, which grows down from the area's end) but for
 * its C call counters (nativeFixedData), and the stream arena. The allocator's words, the directories, the monitor
 * table's words, the result area and the C call counters change legitimately on any run.
 */
const HEADER: readonly (readonly [number, number])[] = [
  [HEAP_STARTS, HEAP_MARKS_BYTES + 4],
  [HEAP_STREAM_SLOTS, HEAP_STREAM_SLOTS + 4],
  ...nativeFixedData(readNativeModule()),
  [STREAM_ARENA, HEAP_HEADER_BYTES],
];

/** HEADER without the class path's stream slot, which every class the JVM loads changes (apartFromJarSlot). */
const header = (): (readonly [number, number])[] => apartFromJarSlot(jvm, HEADER);

const first = (): number => U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
const top = (): number => U32[HEAP_TOP >>> 2]!;
const startBit = (at: number): boolean => (U8[U32[HEAP_STARTS >>> 2]! + (at >>> 6)]! & (1 << ((at >>> 3) & 7))) !== 0;

const POKE = 'z/Poke';
const REFL = 'z/Refl';
const LINKS = 'z/Links';
const FORGE = 'java/lang/invoke/ZForge';
const ARGS = 'z/Args';
const ILOAD_0 = 0x1a, ILOAD_1 = 0x1b, ILOAD_2 = 0x1c, ALOAD_1 = 0x2b, ICONST_0 = 0x03, IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1, ATHROW = 0xbf;

let jvm: Jvm;
let kept: ReturnType<typeof keepAlive>;
const calls: Record<string, JValue[][]> = {};
const record = (key: string) => (_ctx: unknown, ...args: JValue[]): JValue | undefined => {
  (calls[key] ??= []).push(args);
  return key === 'x' ? 7 : undefined;
};

/** The natives (and the intrinsic) the table goes through: their slots, their kinds, how they are called. */
const TARGETS: readonly { readonly name: string; readonly desc: string; readonly how: 'static' | 'special' | 'virtual'; readonly access: number; readonly what: string }[] = [
  { name: 's', desc: '(JLjava/lang/Object;)V', how: 'static', access: 0x0109, what: 'a static native, a long before the reference' },
  { name: 'a', desc: '(I[BD[I)V', how: 'static', access: 0x0109, what: 'a static native of arrays, a double between them' },
  { name: 'i', desc: '(Ljava/lang/String;)V', how: 'special', access: 0x0102, what: 'a private instance native by invokespecial (receiver unread by C)' },
  { name: 'v', desc: '(Ljava/lang/Object;)V', how: 'virtual', access: 0x0101, what: 'an instance native by invokevirtual' },
  { name: 'y', desc: '(Ljava/lang/Object;)V', how: 'static', access: 0x0129, what: 'a synchronized static native' },
  { name: 'w', desc: '(IIIIILjava/lang/Object;)V', how: 'static', access: 0x0109, what: 'a native of six arguments' },
  { name: 'x', desc: '(Ljava/lang/Object;J[I)I', how: 'static', access: 0x0009, what: 'an intrinsic' },
];

/** The hooked loop: h(Object o, int n) counts i up to n by iinc and a backward goto at pc 10, which the hook ends at once. */
const HOOKED_CODE = [ICONST_0, 0x3d, 0x84, 2, 1, ILOAD_2, ILOAD_1, 0xa2, 0, 6, 0xa7, 0xff, 0xf8, ILOAD_2, IRETURN];

/**
 * A hooked loop whose reference is a local, not a parameter: g(int x) stores x in local 1, then counts i (local 2) up
 * to 3 by iinc and a backward goto at pc 12, which the hook, naming local 1 a byte[], ends at once.
 */
const LOCAL_HOOKED_CODE = [ILOAD_0, 0x3c, ICONST_0, 0x3d, 0x84, 2, 1, ILOAD_2, 0x06, 0xa2, 0, 6, 0xa7, 0xff, 0xf8, ILOAD_2, IRETURN];
/** What the hook on g saw in local 1 at each run. */
const localSeen: JValue[] = [];

let objA: number;
let ints: number;
let args: number;
let hooked = 0;
let thens = 0;

beforeAll(async () => {
  jvm = jvmInMode('loop', options());
  await jvm.boot();
  kept = keepAlive(jvm);
  const natives: Record<string, (...a: never[]) => JValue | undefined> = {};
  for (const t of TARGETS) if (t.name !== 'x') natives[`${ARGS}.${t.name}${t.desc}`] = record(t.name);
  // a native that calls f (a Java method returning a reference) and hands its value on through its continuation
  natives[`${ARGS}.via(I)Ljava/lang/Object;`] = ((ctx: { jvm: Jvm }, n: number) =>
    new Invoke(ctx.jvm.loader.loadBoot(ARGS)!.methods.get('f(I)Ljava/lang/Object;')!, [n], (v) => {
      thens++;
      return v;
    })) as never;
  jvm.natives.register(natives as never);
  jvm.natives.intrinsify({ [`${ARGS}.x(Ljava/lang/Object;J[I)I`]: (_j, _t, _m, stack) => record('x')(null, ...stack) });
  jvm.natives.hookLoops({
    [`${ARGS}.h(Ljava/lang/Object;I)I`]: [{ pc: 10, checksum: codeChecksum(new Uint8Array(HOOKED_CODE)), fn: (_j, _t, _m, locals) => {
      hooked++;
      locals[2] = locals[1]!;
      return 13;
    } }],
    [`${ARGS}.g(I)I`]: [{ pc: 12, checksum: codeChecksum(new Uint8Array(LOCAL_HOOKED_CODE)), refs: { 1: '[B' }, fn: (_j, _t, _m, locals) => {
      const v = locals[1]!;
      localSeen.push(v);
      // read through it, as a hook reads an array it names: its length, plus 100
      locals[2] = 100 + (v === null ? 0 : bytes(v as JArray).length);
      return 15;
    } }],
  });
  const methods: object[] = [];
  for (const t of TARGETS) {
    methods.push(t.name === 'x' ? { name: 'x', desc: t.desc, access: t.access, maxLocals: 5, maxStack: 1, code: [ICONST_0, IRETURN] } : { name: t.name, desc: t.desc, access: t.access });
    methods.push(caller(ARGS, t.name, t.desc, t.how).method);
  }
  methods.push(
    { name: 'h', desc: '(Ljava/lang/Object;I)I', maxLocals: 3, maxStack: 2, code: HOOKED_CODE },
    caller(ARGS, 'h', '(Ljava/lang/Object;I)I', 'static').method,
    { name: 'g', desc: '(I)I', maxLocals: 3, maxStack: 2, code: LOCAL_HOOKED_CODE },
    // f(int): the int returned as a reference (areturn of an int: the code check passes it)
    { name: 'f', desc: '(I)Ljava/lang/Object;', maxLocals: 1, maxStack: 1, code: [ILOAD_0, ARETURN] },
    { name: 'via', desc: '(I)Ljava/lang/Object;', access: 0x0109 },
    // throws(int): the int thrown; caught(int): the same inside a try whose catch class is resolved only when an
    // exception first meets it (the loop leaves that to TypeScript)
    { name: 'throws', desc: '(I)V', maxLocals: 1, maxStack: 1, code: [ILOAD_0, ATHROW] },
    { name: 'caught', desc: '(I)I', maxLocals: 1, maxStack: 2, code: [ILOAD_0, ATHROW, 0x04, IRETURN], handlers: [[0, 2, 2, 'java/lang/VerifyError']] },
  );
  jvm.loader.defineLibraryClass(ARGS, assembleClass(ARGS, methods as never));
  const cls = jvm.loader.loadBoot(ARGS)!;
  args = kept.keep(allocate(cls.classId, 0, false));
  objA = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('B')).classId, 32, false));
  ints = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 16, false));
  // reflection: a counting static native c(Object), a constructor that hands its argument to it, arr(int) making an
  // Object[] whose element is the int (aastore of an int), and viaMethod and viaCtor calling c and the constructor
  // reflectively with an Object[]; pass(int) and passTo(int), natives whose result is an Invoke of c or of the
  // bytecode method b(Object) with the int as its argument, passTo with a continuation for a throw
  const OBJ = 'java/lang/Object';
  const CLASS = 'java/lang/Class';
  const reflNatives: Record<string, (...a: never[]) => JValue | undefined> = {};
  reflNatives[`${REFL}.c(Ljava/lang/Object;)V`] = record('c');
  const reflMethod = (key: string): JMethod => jvm.loader.loadBoot(REFL)!.methods.get(key)!;
  // (as a native hands on a reference it read from a field Java code wrote: null as null, as getRef and refAt give it)
  const asRead = (n: number): JValue => (n === 0 ? null : n);
  reflNatives[`${REFL}.pass(I)V`] = ((_ctx: unknown, n: number) => new Invoke(reflMethod('c(Ljava/lang/Object;)V'), [asRead(n)], () => undefined)) as never;
  reflNatives[`${REFL}.passTo(I)I`] = ((_ctx: unknown, n: number) =>
    new Invoke(reflMethod('b(Ljava/lang/Object;)V'), [asRead(n)], () => 1, () => 2)) as never;
  jvm.natives.register(reflNatives as never);
  jvm.loader.defineLibraryClass(REFL, assembleClass(REFL, [
    { name: 'c', desc: '(Ljava/lang/Object;)V', access: 0x0109 },
    { name: '<init>', desc: '(Ljava/lang/Object;)V', access: 0x0001, maxLocals: 2, maxStack: 1, code: [0x2a, 0xb7, { c: ['method', OBJ, '<init>', '()V'] }, ALOAD_1, 0xb8, { c: ['method', REFL, 'c', '(Ljava/lang/Object;)V'] }, RETURN] },
    { name: 'arr', desc: '(I)[Ljava/lang/Object;', access: 0x0009, maxLocals: 1, maxStack: 4, code: [0x04, 0xbd, { c: ['class', OBJ] }, 0x59, ICONST_0, ILOAD_0, 0x53, ARETURN] },
    { name: 'viaMethod', desc: '([Ljava/lang/Object;)Ljava/lang/Object;', access: 0x0009, maxLocals: 1, maxStack: 6, code: [
      0x13, { c: ['class', REFL] }, 0x13, { c: ['string', 'c'] }, 0x04, 0xbd, { c: ['class', CLASS] }, 0x59, ICONST_0, 0x13, { c: ['class', OBJ] }, 0x53,
      0xb6, { c: ['method', CLASS, 'getMethod', '(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;'] },
      0x01, 0x2a, 0xb6, { c: ['method', 'java/lang/reflect/Method', 'invoke', '(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;'] }, ARETURN,
    ] },
    { name: 'viaCtor', desc: '([Ljava/lang/Object;)Ljava/lang/Object;', access: 0x0009, maxLocals: 1, maxStack: 5, code: [
      0x13, { c: ['class', REFL] }, 0x04, 0xbd, { c: ['class', CLASS] }, 0x59, ICONST_0, 0x13, { c: ['class', OBJ] }, 0x53,
      0xb6, { c: ['method', CLASS, 'getConstructor', '([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;'] },
      0x2a, 0xb6, { c: ['method', 'java/lang/reflect/Constructor', 'newInstance', '([Ljava/lang/Object;)Ljava/lang/Object;'] }, ARETURN,
    ] },
    // viaMethodWith(int) and viaCtorWith(int): the lookup first, then the array made and the int stored in it by
    // aastore, and the reflective call at once, all in one method (no slice boundary between the store and the call)
    { name: 'viaMethodWith', desc: '(I)Ljava/lang/Object;', access: 0x0009, maxLocals: 1, maxStack: 6, code: [
      0x13, { c: ['class', REFL] }, 0x13, { c: ['string', 'c'] }, 0x04, 0xbd, { c: ['class', CLASS] }, 0x59, ICONST_0, 0x13, { c: ['class', OBJ] }, 0x53,
      0xb6, { c: ['method', CLASS, 'getMethod', '(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;'] },
      0x01, 0x04, 0xbd, { c: ['class', OBJ] }, 0x59, ICONST_0, ILOAD_0, 0x53,
      0xb6, { c: ['method', 'java/lang/reflect/Method', 'invoke', '(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;'] }, ARETURN,
    ] },
    { name: 'viaCtorWith', desc: '(I)Ljava/lang/Object;', access: 0x0009, maxLocals: 1, maxStack: 5, code: [
      0x13, { c: ['class', REFL] }, 0x04, 0xbd, { c: ['class', CLASS] }, 0x59, ICONST_0, 0x13, { c: ['class', OBJ] }, 0x53,
      0xb6, { c: ['method', CLASS, 'getConstructor', '([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;'] },
      0x04, 0xbd, { c: ['class', OBJ] }, 0x59, ICONST_0, ILOAD_0, 0x53,
      0xb6, { c: ['method', 'java/lang/reflect/Constructor', 'newInstance', '([Ljava/lang/Object;)Ljava/lang/Object;'] }, ARETURN,
    ] },
    { name: 'b', desc: '(Ljava/lang/Object;)V', access: 0x0009, maxLocals: 1, maxStack: 1, code: [0x2a, 0xb8, { c: ['method', REFL, 'c', '(Ljava/lang/Object;)V'] }, RETURN] },
    { name: 'pass', desc: '(I)V', access: 0x0109 },
    { name: 'passTo', desc: '(I)I', access: 0x0109 },
  ] as never));
  // signature-polymorphic calls whose descriptors the caller writes: linkToStatic and linkToVirtual handed an int as
  // their trailing MemberName, invokeBasic an int as its argument; from a title's class (z/Links) and from a class of
  // java.lang.invoke itself (only the class library has one: the harness defines it on the boot loader), which may
  // also hand a live object of another class where a MemberName or a MethodHandle must be
  const MHC = 'java/lang/invoke/MethodHandle';
  const linkers = (): object[] => [
    { name: 'st', desc: '(I)V', access: 0x0009, maxLocals: 1, maxStack: 1, code: [ILOAD_0, 0xb8, { c: ['method', MHC, 'linkToStatic', '(I)V'] }, RETURN] },
    { name: 'vi', desc: '(I)V', access: 0x0009, maxLocals: 1, maxStack: 2, code: [ILOAD_0, ILOAD_0, 0xb8, { c: ['method', MHC, 'linkToVirtual', '(II)V'] }, RETURN] },
    { name: 'ib', desc: '(I)V', access: 0x0009, maxLocals: 1, maxStack: 2, code: [0x01, ILOAD_0, 0xb6, { c: ['method', MHC, 'invokeBasic', '(I)V'] }, RETURN] },
    { name: 'stObj', desc: '(Ljava/lang/Object;)V', access: 0x0009, maxLocals: 1, maxStack: 1, code: [0x2a, 0xb8, { c: ['method', MHC, 'linkToStatic', '(Ljava/lang/Object;)V'] }, RETURN] },
    // the receiver is whatever object the caller has (the code check knows no types)
    { name: 'ibObj', desc: '(Ljava/lang/Object;)V', access: 0x0009, maxLocals: 1, maxStack: 1, code: [0x2a, 0xb6, { c: ['method', MHC, 'invokeBasic', '()V'] }, RETURN] },
  ];
  jvm.loader.define(LINKS, assembleClass(LINKS, linkers() as never), null, null);
  jvm.loader.defineLibraryClass(FORGE, assembleClass(FORGE, linkers() as never));
  // poke(int at, byte[] src, int n): System.arraycopy(src, 0, (Object) at, 0, n)
  jvm.loader.defineLibraryClass(POKE, assembleClass(POKE, [
    { name: 'poke', desc: '(I[BI)V', maxStack: 5, maxLocals: 3, code: [ALOAD_1, ICONST_0, ILOAD_0, ICONST_0, ILOAD_2, 0xb8, { c: ['method', 'java/lang/System', 'arraycopy', '(Ljava/lang/Object;ILjava/lang/Object;II)V'] }, RETURN] },
  ]));
}, 120_000);

afterAll(() => {
  kept.release();
  jvm.dispose();
});

const B = (): ReturnType<Jvm['loader']['arrayOf']> => jvm.loader.arrayOf(jvm.loader.primitive('B'));

/** Runs `name` of `cls`; the uncaught exception's text, or 'returned <value>'. */
async function run(cls: string, name: string, desc: string, a: readonly JValue[]): Promise<string> {
  try {
    return `returned ${String(await jvm.callStatic(cls, name, desc, a))}`;
  } catch (e) {
    return (e as Error).message;
  }
}

describe('System.arraycopy handed an int as its destination, in the loop', () => {
  it('into an inflate stream\'s slot in the header: VerifyError, the header unchanged, and the stream inflates after', async () => {
    const z = new Uint8Array(deflateRawSync(new Uint8Array(1 << 20), { level: 9 }));
    const id = B().classId;
    const s = openStream(jvm, true)!;
    const slot = STREAM_ARENA + (s.handle - 1) * STREAM_SLOT_BYTES;
    const inA = kept.keep(jvm.heap.newArray(B(), z.length));
    bytes(inA).set(z);
    const outA = kept.keep(jvm.heap.newArray(B(), 1 << 20));
    // `id` bytes of input fed, so that the "array" at the z_stream's total_in has byte[]'s class word
    let fed = 0;
    while (fed < id) {
      const a = streamInflate(s, inA, fed, id - fed, outA, 0, 1 << 20);
      fed += a.consumed;
      if (a.consumed === 0) break;
    }
    const d = slot + 16 + 8;
    expect(U32[d >>> 2]).toBe(id);
    const n = 1400;
    const src = kept.keep(jvm.heap.newArray(B(), n));
    bytes(src).fill(0x41);
    const before = hash(header());
    expect(await run(POKE, 'poke', '(I[BI)V', [d, src, n])).toMatch(new RegExp(`VerifyError: java\\.lang\\.System\\.arraycopy.* given ${d} as a reference, which is no object`));
    expect(hash(header())).toBe(before);
    const a = streamInflate(s, inA, fed, 64, outA, 0, 1000);
    expect(a.code).toBe(0);
  });

  it('into the result area and the C module\'s data: VerifyError, the header unchanged, and an inflate after completes', async () => {
    const id = B().classId;
    const bad = new Uint8Array(id);
    const len = id - 6;
    bad[1] = len & 255;
    bad[2] = len >> 8;
    bad[3] = ~len & 255;
    bad[4] = (~len >> 8) & 255;
    bad[id - 1] = 0x07;
    const s = openStream(jvm, true)!;
    const inA = kept.keep(jvm.heap.newArray(B(), id));
    bytes(inA).set(bad);
    const outA = kept.keep(jvm.heap.newArray(B(), 4096));
    // a corrupt stream: RESULT_IN (the "array"'s class word) is byte[]'s id
    expect(streamInflate(s, inA, 0, id, outA, 0, 4096).zlib).toBe(-3);
    expect(U32[HEAP_RESULT >>> 2]).toBe(id);
    const n = 8 + 4096;
    const src = kept.keep(jvm.heap.newArray(B(), n));
    bytes(src).fill(0x41);
    const before = hash(header());
    expect(await run(POKE, 'poke', '(I[BI)V', [HEAP_RESULT, src, n])).toMatch(/VerifyError: java\.lang\.System\.arraycopy.* given 232 as a reference, which is no object/);
    expect(hash(header())).toBe(before);
    const z2 = new Uint8Array(deflateRawSync(new Uint8Array(1000)));
    const i2 = kept.keep(jvm.heap.newArray(B(), z2.length) as JArray);
    bytes(i2).set(z2);
    const r = streamInflate(openStream(jvm, true)!, i2, 0, z2.length, outA, 0, 4096);
    expect([r.code, r.zlib, r.written]).toEqual([0, 1, 1000]);
  });
});

/** Values that are not null and no object: each must stop the call. */
function forgedValues(): readonly [string, number][] {
  // a large span, freed (no reference keeps it): the allocator gives it out again only to a request as large
  const freed = allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 3001, false);
  jvm.collect();
  expect(startBit(freed)).toBe(false);
  // the method directory, a table: its object starts the header's length before the table's words
  const table = U32[HEAP_METHOD_DIRECTORY >>> 2]! - TABLE_PAYLOAD;
  expect(startBit(table)).toBe(true);
  return [
    ['the header', HEAP_RESULT],
    ['the last word below the first object', first() - 8],
    // HEAP_TOP itself moves as the call allocates: the quick-call test below takes it exactly
    ['past HEAP_TOP', top() + (1 << 20)],
    ['a negative int', -8],
    ['misaligned, in an object', objA + 4],
    ['the middle of a live object', ints + 16],
    ['a freed object', freed],
    ['the tables\' own object', table],
  ];
}

describe('new Rectangle(x, y, width, height), finished in C through its parameter table, in the loop', () => {
  const RECT = 'java/awt/Rectangle';
  const CALLS = 'z/RectCalls';
  let rect: number;
  let init: JMethod;

  beforeAll(async () => {
    await jvm.callStatic('java/lang/Class', 'forName', '(Ljava/lang/String;)Ljava/lang/Class;', [jvm.heap.intern('java.awt.Rectangle')]);
    // the receiver taken as an int (the code check knows no types), then the four ints
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, [{
      name: 'mk', desc: '(IIIII)V', maxLocals: 5, maxStack: 5,
      code: [0x1a, 0x1b, 0x1c, 0x1d, 0x15, 4, 0xb7, { c: ['method', RECT, '<init>', '(IIII)V'] }, RETURN],
    }] as never));
    const cls = jvm.loader.loadBoot(RECT)!;
    init = cls.methods.get('<init>(IIII)V')!;
    rect = kept.keep(allocate(cls.classId, cls.instanceFields.length, false));
  });

  const counts = (): { done: number; left: number } => cCallCounts().get('rectangle_init')!;
  const fields = (o: number): number[] => {
    const cls = jvm.loader.loadBoot(RECT)!;
    return ['x', 'y', 'width', 'height'].map((n) => U32[(o + OBJECT_HEADER_BYTES + 8 * cls.findField(n, 'I')!.slot) >>> 2]! | 0);
  };
  const rec = (): number => methodRecordAt(init.id);

  it('gives the class library\'s constructor its number and a table of its fields\' offsets and its class, kept across collections', () => {
    const cls = jvm.loader.loadBoot(RECT)!;
    expect(init.intrinsic).toBeDefined();
    const off = (n: string): number => OBJECT_HEADER_BYTES + 8 * cls.findField(n, 'I')!.slot;
    const want = [C_CALL_RECTANGLE_INIT, off('x'), off('y'), off('width'), off('height'), cls.classId];
    const tableWords = (at: number): number[] => Array.from({ length: C_PARAMS_RECTANGLE_INIT_WORDS }, (_, k) => U32[(at >>> 2) + k]!);
    expect(U32[(rec() + METHOD_C_CALL) >>> 2]).toBe(C_CALL_RECTANGLE_INIT);
    const table = U32[(rec() + METHOD_C_PARAMS) >>> 2]!;
    expect(table).not.toBe(0);
    expect(tableWords(table)).toEqual(want);
    const t = tablesFor(jvm)!;
    expect(t.cParams.get(C_CALL_RECTANGLE_INIT)).toBe(table);
    expect(t.waitingCCalls.has(init.id)).toBe(false);
    // no other method of the class names a table but intersection and the plain reads and stores of the four fields,
    // calls of their own with their own tables
    const FIELD_CALLS = new Map<string, number>([
      ['isEmpty()Z', C_CALL_RECTANGLE_IS_EMPTY], ['<init>(Ljava/awt/Rectangle;)V', C_CALL_RECTANGLE_COPY],
      ['setBounds(Ljava/awt/Rectangle;)V', C_CALL_RECTANGLE_SET_BOUNDS_FROM], ['setBounds(IIII)V', C_CALL_RECTANGLE_SET_BOUNDS],
      ['reshape(IIII)V', C_CALL_RECTANGLE_RESHAPE], ['setSize(II)V', C_CALL_RECTANGLE_SET_SIZE], ['resize(II)V', C_CALL_RECTANGLE_RESIZE],
    ]);
    for (const o of cls.methods.values()) {
      if (o === init) continue;
      const other = U32[(methodRecordAt(o.id) + METHOD_C_PARAMS) >>> 2]!;
      const fieldCall = FIELD_CALLS.get(o.nativeKey.slice(o.nativeKey.indexOf('.') + 1));
      if (o.name === 'intersection') expect(U32[other >>> 2], o.nativeKey).toBe(C_CALL_RECTANGLE_INTERSECTION);
      else if (fieldCall !== undefined) expect(U32[other >>> 2], o.nativeKey).toBe(fieldCall);
      else expect(other, o.nativeKey).toBe(0);
    }
    jvm.collect();
    expect(tableWords(U32[(rec() + METHOD_C_PARAMS) >>> 2]!)).toEqual(want);
  });

  it('finishes a live Rectangle in C, its four fields set', async () => {
    expect(U32[(rec() + METHOD_C_CALL) >>> 2]).toBe(C_CALL_RECTANGLE_INIT);
    expect(U32[(rec() + METHOD_C_PARAMS) >>> 2]).not.toBe(0);
    const before = counts();
    expect(await run(CALLS, 'mk', '(IIIII)V', [rect, -2147483648, 2147483647, -1, 7])).toBe('returned undefined');
    expect(fields(rect)).toEqual([-2147483648, 2147483647, -1, 7]);
    expect([counts().done - before.done, counts().left - before.left]).toEqual([1, 0]);
  });

  it('leaves a byte[] receiver to TypeScript, its elements untouched by C', async () => {
    bytes(objA as unknown as JArray).fill(0x5a);
    const before = counts();
    const out = await run(CALLS, 'mk', '(IIIII)V', [objA, 1, 2, 3, 4]);
    expect([counts().done - before.done, counts().left - before.left]).toEqual([0, 1]);
    // TypeScript's twin and bytecode: whatever they make of it, the array's own bytes are not the fields C would write
    expect(out).toMatch(/^(returned undefined|java\.lang\.\w+Error|java\.lang\.\w+Exception)/);
  });

  it('leaves a freed receiver to TypeScript, which refuses it: VerifyError', async () => {
    // a large span, freed (no reference keeps it)
    const freed = allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 3001, false);
    jvm.collect();
    expect(startBit(freed)).toBe(false);
    const before = counts();
    expect(await run(CALLS, 'mk', '(IIIII)V', [freed, 1, 2, 3, 4])).toMatch(/^java\.lang\.VerifyError: /);
    expect(counts().done - before.done).toBe(0);
  });

  it('with no table, or a table of another call, leaves the call to TypeScript, which still sets the fields', async () => {
    const r = rec();
    const table = U32[(r + METHOD_C_PARAMS) >>> 2]!;
    // the record is the table's only root: while 'no table' is forged, a collection (the stress mode makes one at
    // every slice) would free the table and the undo write a freed address back; held here, it stays the same table
    kept.keep(table - TABLE_PAYLOAD);
    for (const [label, forge, undo] of [
      ['no table', () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = 0), () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = table)],
      ['another call\'s table', () => void (U32[table >>> 2] = C_CALL_PNG_UPDATE_CRC), () => void (U32[table >>> 2] = C_CALL_RECTANGLE_INIT)],
    ] as const) {
      forge();
      try {
        const before = counts();
        expect(await run(CALLS, 'mk', '(IIIII)V', [rect, 11, 12, 13, 14]), label).toBe('returned undefined');
        expect([counts().done - before.done, counts().left - before.left], label).toEqual([0, 1]);
        expect(fields(rect), label).toEqual([11, 12, 13, 14]);
      } finally {
        undo();
      }
    }
    // put back, finished in C again
    const before = counts();
    expect(await run(CALLS, 'mk', '(IIIII)V', [rect, 21, 22, 23, 24])).toBe('returned undefined');
    expect(fields(rect)).toEqual([21, 22, 23, 24]);
    expect(counts().done - before.done).toBe(1);
  });
});

describe('drawSpanN(x, y, length, colour), finished in C through its parameter table, in the loop', () => {
  const GB = 'java/awt/BDGraphicsBase';
  const CALLS = 'z/SpanCalls';
  const W = 6, H = 3;
  let draw: JMethod;

  beforeAll(() => {
    for (const name of ['java/awt/BDGraphics', 'java/awt/Area', 'java/awt/AlphaComposite', 'java/awt/Color', 'java/awt/Rectangle']) jvm.loader.loadBoot(name);
    // the receiver taken as an int (the code check knows no types), then the four ints; drawSpanN is private, so the
    // caller has the class library's magic access
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, [{
      name: 'span', desc: '(IIIII)V', maxLocals: 5, maxStack: 5,
      code: [0x1a, 0x1b, 0x1c, 0x1d, 0x15, 4, 0xb7, { c: ['method', GB, 'drawSpanN', '(IIII)V'] }, RETURN],
    }], [], 'sun/reflect/MagicAccessorImpl'));
    draw = jvm.loader.loadBoot(GB)!.methods.get('drawSpanN(IIII)V')!;
  });

  const counts = (): { done: number; left: number } => cCallCounts().get('draw_span')!;
  const rec = (): number => methodRecordAt(draw.id);
  const obj = (cls: string, fields: readonly [string, string, JValue][]): number => {
    const o = kept.keep(jvm.heap.newObject(jvm.loader.loadBoot(cls)!));
    for (const [name, desc, v] of fields) jvm.setField(o, name, desc, v);
    return o;
  };
  const intArray = (n: number): JArray => kept.keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), n) as JArray);
  /** A graphics object over a back buffer of `n` ints (W × H by default), SRC with extra alpha 1, clipped to W × H. */
  function graphics(n = W * H): { g: number; buf: JArray } {
    const buf = intArray(n);
    const g = obj('java/awt/BDGraphics', [
      ['width', 'I', W], ['backBuffer', '[I', buf],
      ['actualClip', 'Ljava/awt/Rectangle;', obj('java/awt/Rectangle', [['width', 'I', W], ['height', 'I', H]])],
      ['dirty', 'Ljava/awt/Area;', obj('java/awt/Area', [['x0', 'I', 0x7fffffff], ['y0', 'I', 0x7fffffff], ['x1', 'I', -1], ['y1', 'I', -1]])],
      ['composite', 'Ljava/awt/AlphaComposite;', obj('java/awt/AlphaComposite', [['rule', 'I', 2], ['extraAlpha', 'F', 1]])],
    ]);
    return { g, buf };
  }
  const pixels = (a: JArray): number[] => [...new Int32Array(U32.buffer, a + OBJECT_HEADER_BYTES, U32[(a + OBJECT_LENGTH) >>> 2]!)];

  it('gives the class library\'s drawSpanN its number and a table', () => {
    expect(draw.intrinsic).toBeDefined();
    expect(U32[(rec() + METHOD_C_CALL) >>> 2]).toBe(C_CALL_DRAW_SPAN);
    const table = U32[(rec() + METHOD_C_PARAMS) >>> 2]!;
    expect(table).not.toBe(0);
    expect(U32[table >>> 2]).toBe(C_CALL_DRAW_SPAN);
    expect(tablesFor(jvm)!.cParams.get(C_CALL_DRAW_SPAN)).toBe(table);
  });

  it('finishes a live graphics object\'s span in C', async () => {
    const { g, buf } = graphics();
    const before = counts();
    expect(await run(CALLS, 'span', '(IIIII)V', [g, 1, 2, 3, 0x11223344])).toBe('returned undefined');
    expect([counts().done - before.done, counts().left - before.left]).toEqual([1, 0]);
    expect(pixels(buf)).toEqual(Array.from({ length: W * H }, (_, i) => (i >= 2 * W + 1 && i < 2 * W + 4 ? 0x11223344 : 0)));
  });

  it('leaves a back buffer shorter than width × height says to TypeScript, whose bytecode throws, C having written nothing', async () => {
    const { g, buf } = graphics(W * H - 2);
    const before = counts();
    expect(await run(CALLS, 'span', '(IIIII)V', [g, 1, 2, 5, 0x11223344])).toMatch(/^java\.lang\.ArrayIndexOutOfBoundsException/);
    expect([counts().done - before.done, counts().left - before.left]).toEqual([0, 1]);
    // what the bytecode wrote before it threw, as Java does
    expect(pixels(buf).slice(0, 2 * W + 1)).toEqual(new Array(2 * W + 1).fill(0));
  });

  it('leaves a zero-filled byte[] receiver to TypeScript, its elements untouched by C', async () => {
    const zeros = kept.keep(jvm.heap.newArray(B(), 256) as JArray);
    const before = counts();
    const out = await run(CALLS, 'span', '(IIIII)V', [zeros, 0, 0, 1, 1]);
    expect([counts().done - before.done, counts().left - before.left]).toEqual([0, 1]);
    expect([...bytes(zeros)].every((b) => b === 0)).toBe(true);
    expect(out).toMatch(/^(returned undefined|java\.lang\.\w+(Error|Exception))/);
  });

  it('leaves a freed receiver, and one that is the middle of an object or past the top, to TypeScript, which refuses it: VerifyError', async () => {
    const freed = allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 3001, false);
    jvm.collect();
    expect(startBit(freed)).toBe(false);
    for (const forged of [freed, ints + 16, top() + (1 << 20)]) {
      const before = counts();
      expect(await run(CALLS, 'span', '(IIIII)V', [forged, 0, 0, 1, 1]), String(forged)).toMatch(/^java\.lang\.VerifyError: /);
      expect([counts().done - before.done, counts().left - before.left], String(forged)).toEqual([0, 1]);
    }
  });

  it('with no table, or a table of another call, leaves the call to TypeScript, which still draws', async () => {
    const r = rec();
    const table = U32[(r + METHOD_C_PARAMS) >>> 2]!;
    // the record is the table's only root: while 'no table' is forged, a collection (the stress mode makes one at
    // every slice) would free the table and the undo write a freed address back; held here, it stays the same table
    kept.keep(table - TABLE_PAYLOAD);
    for (const [label, forge, undo] of [
      ['no table', () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = 0), () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = table)],
      ['another call\'s table', () => void (U32[table >>> 2] = C_CALL_RECTANGLE_INIT), () => void (U32[table >>> 2] = C_CALL_DRAW_SPAN)],
    ] as const) {
      const { g, buf } = graphics();
      forge();
      try {
        const before = counts();
        expect(await run(CALLS, 'span', '(IIIII)V', [g, 0, 0, 2, 7]), label).toBe('returned undefined');
        expect([counts().done - before.done, counts().left - before.left], label).toEqual([0, 1]);
        expect(pixels(buf).slice(0, 3), label).toEqual([7, 7, 0]);
      } finally {
        undo();
      }
    }
  });
});

describe('drawImageN(image, …), finished in C through its parameter table, in the loop', () => {
  const GB = 'java/awt/BDGraphicsBase';
  const CALLS = 'z/ImageCalls';
  const KEY = 'drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z';
  const DESC = '(IIIIIIIIIIIIII)Z';
  const W = 6, H = 3, IW = 2, IH = 2;
  let draw: JMethod;

  beforeAll(() => {
    for (const name of ['java/awt/BDGraphics', 'java/awt/Area', 'java/awt/AlphaComposite', 'java/awt/Color', 'java/awt/Rectangle', 'java/awt/BDImage', 'java/awt/BDImageConsumer']) jvm.loader.loadBoot(name);
    draw = jvm.loader.loadBoot(GB)!.methods.get(KEY)!;
    // every reference taken as an int (the code check knows no types); drawImageN is protected, so the caller has the
    // class library's magic access
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, [{
      name: 'image', desc: DESC, maxLocals: 14, maxStack: 14,
      code: [...Array.from({ length: 14 }, (_, i) => [0x15, i]).flat(), 0xb6, { c: ['method', GB, 'drawImageN', KEY.slice('drawImageN'.length)] }, 0xac],
    }], [], 'sun/reflect/MagicAccessorImpl'));
  });

  const counts = (): { done: number; left: number } => cCallCounts().get('draw_image')!;
  const rec = (): number => methodRecordAt(draw.id);
  const obj = (cls: string, fields: readonly [string, string, JValue][]): number => {
    const o = kept.keep(jvm.heap.newObject(jvm.loader.loadBoot(cls)!));
    for (const [name, desc, v] of fields) jvm.setField(o, name, desc, v);
    return o;
  };
  const intArray = (n: number): JArray => kept.keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), n) as JArray);
  const pixels = (a: JArray): number[] => [...new Int32Array(U32.buffer, a + OBJECT_HEADER_BYTES, U32[(a + OBJECT_LENGTH) >>> 2]!)];
  /** A graphics object over a W × H back buffer of 0s, SRC with extra alpha 1, clipped to W × H. */
  function graphics(): { g: number; buf: JArray } {
    const buf = intArray(W * H);
    const g = obj('java/awt/BDGraphics', [
      ['width', 'I', W], ['backBuffer', '[I', buf],
      ['actualClip', 'Ljava/awt/Rectangle;', obj('java/awt/Rectangle', [['width', 'I', W], ['height', 'I', H]])],
      ['dirty', 'Ljava/awt/Area;', obj('java/awt/Area', [['x0', 'I', 0x7fffffff], ['y0', 'I', 0x7fffffff], ['x1', 'I', -1], ['y1', 'I', -1]])],
      ['composite', 'Ljava/awt/AlphaComposite;', obj('java/awt/AlphaComposite', [['rule', 'I', 2], ['extraAlpha', 'F', 1]])],
    ]);
    return { g, buf };
  }
  /** A complete BDImageConsumer of IW × IH pixels 1, 2, 3, …, over a pixel array of `n` ints. */
  function image(n = IW * IH): { img: number; src: JArray } {
    const src = intArray(n);
    for (let i = 0; i < n; i++) new Int32Array(U32.buffer, src + OBJECT_HEADER_BYTES, n)[i] = i + 1;
    return { img: obj('java/awt/BDImageConsumer', [['width', 'I', IW], ['height', 'I', IH], ['backBuffer', '[I', src], ['status', 'I', 32]]), src };
  }
  /** The call's arguments: the image drawn whole at (1, 1). */
  const args = (g: number, img: number): number[] => [g, img, 1, 1, -1, -1, 0, 0, -1, -1, 0, 0, 0, 0];
  /** The back buffer the call draws: the image's rows at (1, 1). */
  const drawn = Array.from({ length: W * H }, (_, i) => (i === W + 1 ? 1 : i === W + 2 ? 2 : i === 2 * W + 1 ? 3 : i === 2 * W + 2 ? 4 : 0));

  it('gives the class library\'s drawImageN its number and a table', () => {
    expect(draw.intrinsic).toBeDefined();
    expect(U32[(rec() + METHOD_C_CALL) >>> 2]).toBe(C_CALL_DRAW_IMAGE);
    const table = U32[(rec() + METHOD_C_PARAMS) >>> 2]!;
    expect(table).not.toBe(0);
    expect(U32[table >>> 2]).toBe(C_CALL_DRAW_IMAGE);
    expect(tablesFor(jvm)!.cParams.get(C_CALL_DRAW_IMAGE)).toBe(table);
  });

  it('finishes a live graphics object\'s image in C', async () => {
    const { g, buf } = graphics();
    const { img } = image();
    const before = counts();
    expect(await run(CALLS, 'image', DESC, args(g, img))).toBe('returned 1');
    expect([counts().done - before.done, counts().left - before.left]).toEqual([1, 0]);
    expect(pixels(buf)).toEqual(drawn);
  });

  it('leaves an image whose pixels are an int[] shorter than its width × height to TypeScript, C having written nothing', async () => {
    const { g, buf } = graphics();
    const { img } = image(IW * IH - 1);
    const before = counts();
    const out = await run(CALLS, 'image', DESC, args(g, img));
    expect([counts().done - before.done, counts().left - before.left]).toEqual([0, 1]);
    // TypeScript's row-by-row drawing: what it draws of the image's first row, and the rest as Java leaves it
    expect(out).toMatch(/^(returned [01]|java\.lang\.\w+(Error|Exception))/);
    expect(pixels(buf).slice(0, W + 1)).toEqual(new Array(W + 1).fill(0));
  });

  it('leaves a zero-filled byte[] image to TypeScript (and a byte[] receiver never reaches C), its elements untouched', async () => {
    const { g } = graphics();
    const { img } = image();
    for (const [label, a] of [['receiver', (z: number) => args(z, img)], ['image', (z: number) => args(g, z)]] as const) {
      const zeros = kept.keep(jvm.heap.newArray(B(), 256) as JArray);
      const before = counts();
      const out = await run(CALLS, 'image', DESC, a(zeros));
      // a receiver the loop's virtual dispatch refuses never reaches the C call; an image does, and is left
      expect([counts().done - before.done, counts().left - before.left], label).toEqual([0, label === 'image' ? 1 : 0]);
      expect([...bytes(zeros)].every((b) => b === 0), label).toBe(true);
      expect(out, label).toMatch(/^(returned [01]|java\.lang\.\w+(Error|Exception))/);
    }
  });

  it('refuses a freed receiver or image, and one that is the middle of an object or past the top: VerifyError, the image left by C and the receiver never reaching it', async () => {
    const { g } = graphics();
    const { img } = image();
    const freed = allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 3001, false);
    jvm.collect();
    expect(startBit(freed)).toBe(false);
    for (const forged of [freed, ints + 16, top() + (1 << 20)]) {
      for (const [label, a] of [['receiver', args(forged, img)], ['image', args(g, forged)]] as const) {
        const before = counts();
        expect(await run(CALLS, 'image', DESC, a), `${label} ${forged}`).toMatch(/^java\.lang\.VerifyError: /);
        expect([counts().done - before.done, counts().left - before.left], `${label} ${forged}`).toEqual([0, label === 'image' ? 1 : 0]);
      }
    }
  });

  it('with no table, or a table of another call, leaves the call to TypeScript, which still draws', async () => {
    const r = rec();
    const table = U32[(r + METHOD_C_PARAMS) >>> 2]!;
    // the record is the table's only root: while 'no table' is forged, a collection (the stress mode makes one at
    // every slice) would free the table and the undo write a freed address back; held here, it stays the same table
    kept.keep(table - TABLE_PAYLOAD);
    for (const [label, forge, undo] of [
      ['no table', () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = 0), () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = table)],
      ['another call\'s table', () => void (U32[table >>> 2] = C_CALL_DRAW_SPAN), () => void (U32[table >>> 2] = C_CALL_DRAW_IMAGE)],
    ] as const) {
      const { g, buf } = graphics();
      const { img } = image();
      forge();
      try {
        const before = counts();
        expect(await run(CALLS, 'image', DESC, args(g, img)), label).toBe('returned 1');
        expect([counts().done - before.done, counts().left - before.left], label).toEqual([0, 1]);
        expect(pixels(buf), label).toEqual(drawn);
      } finally {
        undo();
      }
    }
  });
});

describe('Inflater.inflateBytes, finished in C once its stream is open, in the loop', () => {
  const INF = 'java/util/zip/Inflater';
  const CALLS = 'z/InflateCalls';
  const RAW = '(IJIII)I';
  const DATA = new Uint8Array(6000).map((_, i) => (i * 7) ^ (i >> 5));
  const Z = new Uint8Array(deflateRawSync(DATA));
  let inflate: JMethod;

  beforeAll(async () => {
    jvm.loader.loadBoot('java/util/zip/ZStreamRef');
    inflate = jvm.loader.loadBoot(INF)!.methods.get('inflateBytes(J[BII)I')!;
    // every reference taken as an int (the code check knows no types); inflateBytes is private, so the caller has the
    // class library's magic access
    const m = (name: string, desc: string): object => ({ c: ['method', INF, name, desc] });
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, [
      { name: 'mk', desc: '()I', maxLocals: 0, maxStack: 3, code: [0xbb, { c: ['class', INF] }, 0x59, 0x04, 0xb7, m('<init>', '(Z)V'), 0xac] },
      { name: 'set', desc: '(IIII)V', maxLocals: 4, maxStack: 4, code: [0x15, 0, 0x15, 1, 0x15, 2, 0x15, 3, 0xb6, m('setInput', '([BII)V'), 0xb1] },
      { name: 'inf', desc: '(IIII)I', maxLocals: 4, maxStack: 4, code: [0x15, 0, 0x15, 1, 0x15, 2, 0x15, 3, 0xb6, m('inflate', '([BII)I'), 0xac] },
      { name: 'raw', desc: RAW, maxLocals: 6, maxStack: 6, code: [0x15, 0, 0x16, 1, 0x15, 3, 0x15, 4, 0x15, 5, 0xb7, m('inflateBytes', '(J[BII)I'), 0xac] },
      { name: 'end', desc: '(I)V', maxLocals: 1, maxStack: 1, code: [0x15, 0, 0xb6, m('end', '()V'), 0xb1] },
    ], [], 'sun/reflect/MagicAccessorImpl'));
  });

  const counts = (): { done: number; left: number } => cCallCounts().get('inflate_bytes')!;
  const rec = (): number => methodRecordAt(inflate.id);
  const byteArray = (n: number): JArray => kept.keep(jvm.heap.newArray(B(), n) as JArray);
  /** A raw Inflater over Z, its first inflate done (which opens its C stream): the Inflater, its handle, the output so far and an output array of 64. */
  async function opened(): Promise<{ o: number; h: bigint; got: number[]; out: JArray }> {
    const o = kept.keep(Number(await jvm.callStatic(CALLS, 'mk', '()I', [])));
    const input = byteArray(Z.length);
    bytes(input).set(Z);
    await jvm.callStatic(CALLS, 'set', '(IIII)V', [o, input, 0, Z.length]);
    const out = byteArray(64);
    const got: number[] = [];
    const n = Number(await jvm.callStatic(CALLS, 'inf', '(IIII)I', [o, out, 0, 64]));
    got.push(...bytes(out).subarray(0, n));
    const h = jvm.getField(jvm.getField(o, 'zsRef', 'Ljava/util/zip/ZStreamRef;') as number, 'address', 'J') as bigint;
    return { o, h, got, out };
  }
  /** Reads the rest of the stream through inflate: every call finished in C. */
  async function rest(s: { o: number; got: number[]; out: JArray }): Promise<void> {
    const before = counts();
    for (let k = 0; k < 1000 && s.got.length < DATA.length; k++) {
      const n = Number(await jvm.callStatic(CALLS, 'inf', '(IIII)I', [s.o, s.out, 0, 64]));
      s.got.push(...bytes(s.out).subarray(0, n));
    }
    expect(Buffer.from(Uint8Array.from(s.got, (b) => b & 0xff)).equals(Buffer.from(DATA))).toBe(true);
    expect(counts().left - before.left).toBe(0);
    expect(counts().done - before.done).toBeGreaterThan(50);
  }

  it('gives the class library\'s inflateBytes its number and a table', () => {
    expect(U32[(rec() + METHOD_C_CALL) >>> 2]).toBe(C_CALL_INFLATE_BYTES);
    const table = U32[(rec() + METHOD_C_PARAMS) >>> 2]!;
    expect(U32[table >>> 2]).toBe(C_CALL_INFLATE_BYTES);
    expect(tablesFor(jvm)!.cParams.get(C_CALL_INFLATE_BYTES)).toBe(table);
  });

  it('leaves the first inflate (which opens the stream) to TypeScript and finishes every later one in C', async () => {
    const before = counts();
    const s = await opened();
    expect([counts().done - before.done, counts().left - before.left]).toEqual([0, 1]);
    await rest(s);
    await jvm.callStatic(CALLS, 'end', '(I)V', [s.o]);
  });

  it('leaves a forged handle (0, never given out, ended, another receiver\'s) to TypeScript, C having changed nothing', async () => {
    const s = await opened();
    const other = await opened();
    const ended = await opened();
    await jvm.callStatic(CALLS, 'end', '(I)V', [ended.o]);
    for (const [label, recv, h] of [['0', s.o, 0n], ['another receiver', other.o, s.h], ['ended', ended.o, ended.h], ['another receiver\'s own', s.o, other.h]] as const) {
      const before = counts();
      const off = jvm.getField(s.o, 'off', 'I');
      // TypeScript's twin answers as it does (an ended handle names no stream, nor does 0, for which it opens one)
      await run(CALLS, 'raw', RAW, [recv, h, byteArray(8), 0, 0]);
      expect([counts().done - before.done, counts().left - before.left], label).toEqual([0, 1]);
      if (recv === s.o && label !== '0') expect(jvm.getField(s.o, 'off', 'I'), label).toBe(off);
    }
    await jvm.callStatic(CALLS, 'end', '(I)V', [other.o]);
  });

  it('refuses a freed output array, one that is the middle of an object or past the top: VerifyError, C having written nothing, and the stream reads on', async () => {
    const s = await opened();
    const freed = allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 3001, false);
    jvm.collect();
    for (const forged of [freed, ints + 16, top() + (1 << 20)]) {
      const before = counts();
      expect(await run(CALLS, 'raw', RAW, [s.o, s.h, forged, 0, 8]), `${forged}`).toMatch(/^java\.lang\.VerifyError: /);
      expect(counts().done - before.done, `${forged}`).toBe(0);
    }
    await rest(s);
    await jvm.callStatic(CALLS, 'end', '(I)V', [s.o]);
  });

  it('leaves off and len outside buf to TypeScript (InternalError), and with no table or another call\'s table still inflates', async () => {
    const s = await opened();
    const off = jvm.getField(s.o, 'off', 'I') as number, len = jvm.getField(s.o, 'len', 'I') as number;
    for (const [o2, l2] of [[Z.length, 1], [-1, 2], [0, Z.length + 1], [0x7fffffff, 0x7fffffff]] as const) {
      jvm.setField(s.o, 'off', 'I', o2);
      jvm.setField(s.o, 'len', 'I', l2);
      const before = counts();
      expect(await run(CALLS, 'raw', RAW, [s.o, s.h, s.out, 0, 64]), `${o2}, ${l2}`).toMatch(/^java\.lang\.InternalError: /);
      expect([counts().done - before.done, counts().left - before.left], `${o2}, ${l2}`).toEqual([0, 1]);
    }
    jvm.setField(s.o, 'off', 'I', off);
    jvm.setField(s.o, 'len', 'I', len);
    const r = rec();
    const table = U32[(r + METHOD_C_PARAMS) >>> 2]!;
    // held here, so that a collection while 'no table' is forged does not free it (see drawImageN's)
    kept.keep(table - TABLE_PAYLOAD);
    for (const [label, forge, undo] of [
      ['no table', () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = 0), () => void (U32[(r + METHOD_C_PARAMS) >>> 2] = table)],
      ['another call\'s table', () => void (U32[table >>> 2] = C_CALL_DRAW_SPAN), () => void (U32[table >>> 2] = C_CALL_INFLATE_BYTES)],
    ] as const) {
      forge();
      try {
        const before = counts();
        const n = Number(await jvm.callStatic(CALLS, 'inf', '(IIII)I', [s.o, s.out, 0, 64]));
        s.got.push(...bytes(s.out).subarray(0, n));
        expect(n, label).toBe(64);
        expect([counts().done - before.done, counts().left - before.left], label).toEqual([0, 1]);
      } finally {
        undo();
      }
    }
    await rest(s);
    await jvm.callStatic(CALLS, 'end', '(I)V', [s.o]);
  });
});

describe('the class library\'s small routines, finished in C, in the loop', () => {
  const CALLS = 'z/SmallCalls';
  const UFS = 'java/io/UnixFileSystem';
  const SHA = 'sun/security/provider/SHA';
  /** Each routine: its class, name and descriptor, how it is called, its counter, and its arguments when live (references by name). */
  const ROUTINES: readonly { cls: string; name: string; desc: string; how: 'static' | 'special' | 'virtual'; count: string; live: readonly (string | number)[] }[] = [
    { cls: 'sun/misc/ASCIICaseInsensitiveComparator', name: 'lowerCaseHashCode', desc: '(Ljava/lang/String;)I', how: 'static', count: 'lower_case_hash', live: ['string'] },
    { cls: 'java/util/jar/Attributes$Name', name: 'isValid', desc: '(Ljava/lang/String;)Z', how: 'static', count: 'name_is_valid', live: ['string'] },
    { cls: UFS, name: 'normalize', desc: '(Ljava/lang/String;)Ljava/lang/String;', how: 'virtual', count: 'normalize', live: ['fs', 'string'] },
    { cls: 'java/lang/Integer', name: 'parseInt', desc: '(Ljava/lang/String;I)I', how: 'static', count: 'parse_int', live: ['digits', 10] },
    { cls: 'java/math/BigInteger', name: 'mulAdd', desc: '([I[IIII)I', how: 'static', count: 'big_mul_add', live: ['ints', 'ints', 0, 4, 3] },
    { cls: 'java/math/BigInteger', name: 'addOne', desc: '([IIII)I', how: 'static', count: 'big_add_one', live: ['ints', 0, 1, 1] },
    { cls: 'java/math/BigInteger', name: 'destructiveMulAdd', desc: '([III)V', how: 'static', count: 'big_destructive_mul_add', live: ['ints', 3, 1] },
    { cls: 'sun/security/provider/ByteArrayAccess', name: 'b2iBig', desc: '([BI[III)V', how: 'static', count: 'b2i_big', live: ['bytes', 0, 'ints', 0, 16] },
    { cls: SHA, name: 'implCompress0', desc: '([BI)V', how: 'special', count: 'sha_compress', live: ['sha', 'bytes', 0] },
  ];
  const refs: Record<string, number> = {};
  let compress: JMethod;

  beforeAll(async () => {
    // every reference taken as an int (the code check knows no types); several of the routines are private, so the
    // callers have the class library's magic access
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, [
      ...ROUTINES.map((r) => caller(r.cls, r.name, r.desc, r.how).method),
      { name: 'tsf', desc: '(I)I', maxLocals: 1, maxStack: 1, code: [0x15, 0, 0xb8, { c: ['method', 'java/util/HashMap', 'tableSizeFor', '(I)I'] }, IRETURN] },
    ] as never, [], 'sun/reflect/MagicAccessorImpl'));
    const I = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    refs.string = kept.keep(jvm.heap.newString('Manifest-Version'));
    refs.digits = kept.keep(jvm.heap.newString('-12345'));
    refs.ints = kept.keep(jvm.heap.newArray(I, 4) as number);
    refs.bytes = kept.keep(jvm.heap.newArray(B(), 64) as number);
    const ufs = jvm.loader.loadBoot(UFS)!;
    refs.fs = kept.keep(allocate(ufs.classId, ufs.instanceFields.length, false));
    const sha = jvm.loader.loadBoot(SHA)!;
    refs.sha = kept.keep(allocate(sha.classId, sha.instanceFields.length, false));
    jvm.setField(refs.sha, 'state', '[I', jvm.heap.newArray(I, 5));
    jvm.setField(refs.sha, 'W', '[I', jvm.heap.newArray(I, 80));
    compress = sha.methods.get('implCompress0([BI)V')!;
  });

  const count = (name: string): { done: number; left: number } => cCallCounts().get(name)!;
  const argsOf = (live: readonly (string | number)[]): number[] => live.map((v) => (typeof v === 'string' ? refs[v]! : v));
  const callerOf = (r: (typeof ROUTINES)[number]): { name: string; desc: string } => caller(r.cls, r.name, r.desc, r.how);

  it('finishes each routine in C with live arguments', async () => {
    expect(await run(CALLS, 'tsf', '(I)I', [100])).toBe('returned 128');
    for (const r of ROUTINES) {
      const before = count(r.count);
      const c = callerOf(r);
      const out = await run(CALLS, c.name, c.desc, argsOf(r.live));
      expect(out, r.name).toMatch(/^returned /);
      expect([count(r.count).done - before.done, count(r.count).left - before.left], r.name).toEqual([1, 0]);
    }
    expect(await run(CALLS, callerOf(ROUTINES[3]!).name, callerOf(ROUTINES[3]!).desc, argsOf(ROUTINES[3]!.live))).toBe('returned -12345');
    expect(await run(CALLS, callerOf(ROUTINES[1]!).name, callerOf(ROUTINES[1]!).desc, argsOf(ROUTINES[1]!.live))).toBe('returned 1');
  });

  it('leaves a forged reference in every place a routine reads one to TypeScript, which refuses it: VerifyError, C having finished nothing', async () => {
    const forged = forgedValues();
    for (const r of ROUTINES) {
      const c = callerOf(r);
      for (let at = 0; at < r.live.length; at++) {
        // implCompress0's block is not read (W[0..15] already hold it), so a forged one goes nowhere
        if (typeof r.live[at] !== 'string' || (r.name === 'implCompress0' && at === 1)) continue;
        for (const [label, v] of forged) {
          const a = argsOf(r.live);
          a[at] = v;
          const before = count(r.count);
          expect(await run(CALLS, c.name, c.desc, a), `${r.name}, argument ${at}: ${label}`).toMatch(/^java\.lang\.VerifyError: /);
          expect(count(r.count).done - before.done, `${r.name}, argument ${at}: ${label}`).toBe(0);
        }
      }
    }
  });

  it('SHA.implCompress0 with no table, or a table of another call, is left to TypeScript, which still compresses', async () => {
    const rec = methodRecordAt(compress.id);
    expect(U32[(rec + METHOD_C_CALL) >>> 2]).toBe(C_CALL_SHA_COMPRESS);
    const table = U32[(rec + METHOD_C_PARAMS) >>> 2]!;
    expect(U32[table >>> 2]).toBe(C_CALL_SHA_COMPRESS);
    // the record is the table's only root: held here while it is forged away (a collection would free it)
    kept.keep(table - TABLE_PAYLOAD);
    const c = callerOf(ROUTINES[8]!);
    const state = (): number[] => [...intsOf(jvm.getField(refs.sha!, 'state', '[I') as JArray)];
    for (const [label, forge, undo] of [
      ['no table', () => void (U32[(rec + METHOD_C_PARAMS) >>> 2] = 0), () => void (U32[(rec + METHOD_C_PARAMS) >>> 2] = table)],
      ['another call\'s table', () => void (U32[table >>> 2] = C_CALL_PNG_UPDATE_CRC), () => void (U32[table >>> 2] = C_CALL_SHA_COMPRESS)],
    ] as const) {
      const was = state();
      forge();
      try {
        const before = count('sha_compress');
        expect(await run(CALLS, c.name, c.desc, argsOf(ROUTINES[8]!.live)), label).toBe('returned undefined');
        expect([count('sha_compress').done - before.done, count('sha_compress').left - before.left], label).toEqual([0, 1]);
        expect(state(), label).not.toEqual(was);
      } finally {
        undo();
      }
    }
    const before = count('sha_compress');
    expect(await run(CALLS, c.name, c.desc, argsOf(ROUTINES[8]!.live))).toBe('returned undefined');
    expect(count('sha_compress').done - before.done).toBe(1);
  });
});

describe('the reads of fields, streams and lists, finished in C, in the loop', () => {
  const CALLS = 'z/ReadCalls';
  const AL = 'java/util/ArrayList', DCM = 'java/awt/image/DirectColorModel', DIS = 'java/io/DataInputStream';
  const BAIS = 'java/io/ByteArrayInputStream', FIS = 'java/util/jar/Manifest$FastInputStream', ROOT = 'java/awt/BDRootWindow';
  /** Each read: its class, name and descriptor, how it is called, its counter, and its arguments when live (references by name). */
  const READS: readonly { cls: string; name: string; desc: string; how: 'special' | 'virtual'; count: string; live: readonly (string | number)[] }[] = [
    { cls: AL, name: 'get', desc: '(I)Ljava/lang/Object;', how: 'virtual', count: 'array_list_get', live: ['list', 1] },
    { cls: DCM, name: 'getRGB', desc: '(I)I', how: 'virtual', count: 'direct_get_rgb', live: ['model', 0x123456] },
    { cls: DIS, name: 'readInt', desc: '()I', how: 'virtual', count: 'dis_read_int', live: ['dis'] },
    { cls: DIS, name: 'readUnsignedShort', desc: '()I', how: 'virtual', count: 'dis_read_unsigned_short', live: ['dis'] },
    { cls: FIS, name: 'readLine', desc: '([BII)I', how: 'virtual', count: 'manifest_read_line', live: ['fis', 'bytes', 0, 64] },
    { cls: ROOT, name: 'isBackBufferClear', desc: '()Z', how: 'special', count: 'back_buffer_clear', live: ['root'] },
  ];
  const refs: Record<string, number> = {};

  /** An object of `cls` with `fields` set, held for the file. */
  const object = (cls: string, fields: readonly [string, string, JValue][]): number => {
    const c = jvm.loader.loadBoot(cls)!;
    const o = kept.keep(allocate(c.classId, c.instanceFields.length, false));
    for (const [name, desc, v] of fields) jvm.setField(o, name, desc, v);
    return o;
  };

  beforeAll(async () => {
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, READS.map((r) => caller(r.cls, r.name, r.desc, r.how).method) as never, [], 'sun/reflect/MagicAccessorImpl'));
    const I = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    const elements = kept.keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.loadBoot('java/lang/Object')!), 4) as number);
    setRefAt(elements, 1, kept.keep(jvm.heap.newString('element')));
    refs.list = object(AL, [['elementData', '[Ljava/lang/Object;', elements], ['size', 'I', 2]]);
    refs.model = object(DCM, [
      ['red_mask', 'I', 0xff0000], ['green_mask', 'I', 0xff00], ['blue_mask', 'I', 0xff], ['alpha_mask', 'I', 0],
      ['supportsAlpha', 'Z', 0], ['isAlphaPremultiplied', 'Z', 0], ['is_sRGB', 'Z', 1], ['is_LinearRGB', 'Z', 0],
    ]);
    refs.bais = object(BAIS, [['buf', '[B', kept.keep(jvm.heap.newArray(B(), 64) as number)], ['pos', 'I', 0], ['count', 'I', 64]]);
    refs.dis = object(DIS, [['in', 'Ljava/io/InputStream;', refs.bais], ['readBuffer', '[B', kept.keep(jvm.heap.newArray(B(), 8) as number)]]);
    refs.fis = object(FIS, [['buf', '[B', kept.keep(jvm.heap.newArray(B(), 128) as number)], ['pos', 'I', 0], ['count', 'I', 128]]);
    refs.bytes = kept.keep(jvm.heap.newArray(B(), 64) as number);
    refs.root = object(ROOT, [['width', 'I', 2], ['height', 'I', 2], ['backBuffer', '[I', kept.keep(jvm.heap.newArray(I, 4) as number)]]);
  });

  const count = (name: string): { done: number; left: number } => cCallCounts().get(name)!;
  const argsOf = (live: readonly (string | number)[]): number[] => live.map((v) => (typeof v === 'string' ? refs[v]! : v));
  /** The streams back at their start, so that every run has the bytes it reads. */
  const rewind = (): void => {
    jvm.setField(refs.bais!, 'pos', 'I', 0);
    jvm.setField(refs.fis!, 'pos', 'I', 0);
  };

  it('finishes each read in C with live arguments', async () => {
    for (const r of READS) {
      rewind();
      const before = count(r.count);
      const c = caller(r.cls, r.name, r.desc, r.how);
      expect(await run(CALLS, c.name, c.desc, argsOf(r.live)), r.name).toMatch(/^returned /);
      expect([count(r.count).done - before.done, count(r.count).left - before.left], r.name).toEqual([1, 0]);
    }
    rewind();
    const rgb = caller(DCM, 'getRGB', '(I)I', 'virtual');
    expect(await run(CALLS, rgb.name, rgb.desc, [refs.model!, 0x123456])).toBe(`returned ${0xff123456 | 0}`);
    const line = caller(FIS, 'readLine', '([BII)I', 'virtual');
    expect(await run(CALLS, line.name, line.desc, [refs.fis!, refs.bytes!, 0, 64])).toBe('returned 64');
    expect(jvm.getField(refs.fis!, 'pos', 'I')).toBe(64);
  });

  it('leaves a forged reference in every place a read takes one to TypeScript, which refuses it: VerifyError, C having finished nothing', async () => {
    const forged = forgedValues();
    for (const r of READS) {
      const c = caller(r.cls, r.name, r.desc, r.how);
      for (let at = 0; at < r.live.length; at++) {
        if (typeof r.live[at] !== 'string') continue;
        for (const [label, v] of forged) {
          rewind();
          const a = argsOf(r.live);
          a[at] = v;
          const before = count(r.count);
          expect(await run(CALLS, c.name, c.desc, a), `${r.name}, argument ${at}: ${label}`).toMatch(/^java\.lang\.VerifyError: /);
          expect(count(r.count).done - before.done, `${r.name}, argument ${at}: ${label}`).toBe(0);
        }
      }
    }
  });

  it('readInt with no table, or readUnsignedShort\'s table, is left to TypeScript, which still reads', async () => {
    const m = jvm.loader.loadBoot(DIS)!.methods.get('readInt()I')!;
    const rec = methodRecordAt(m.id);
    expect(U32[(rec + METHOD_C_CALL) >>> 2]).toBe(C_CALL_DIS_READ_INT);
    const table = U32[(rec + METHOD_C_PARAMS) >>> 2]!;
    expect(U32[table >>> 2]).toBe(C_CALL_DIS_READ_INT);
    // the record is the table's only root: held here while it is forged away (a collection would free it)
    kept.keep(table - TABLE_PAYLOAD);
    const c = caller(DIS, 'readInt', '()I', 'virtual');
    for (const [label, forge, undo] of [
      ['no table', () => void (U32[(rec + METHOD_C_PARAMS) >>> 2] = 0), () => void (U32[(rec + METHOD_C_PARAMS) >>> 2] = table)],
      ['another call\'s table', () => void (U32[table >>> 2] = C_CALL_DIS_READ_UNSIGNED_SHORT), () => void (U32[table >>> 2] = C_CALL_DIS_READ_INT)],
    ] as const) {
      rewind();
      forge();
      try {
        const before = count('dis_read_int');
        expect(await run(CALLS, c.name, c.desc, [refs.dis!]), label).toBe('returned 0');
        expect([count('dis_read_int').done - before.done, count('dis_read_int').left - before.left], label).toEqual([0, 1]);
        expect(jvm.getField(refs.bais!, 'pos', 'I'), label).toBe(4);
      } finally {
        undo();
      }
    }
  });
});

describe('the calls that allocate once, finished in C, in the loop', () => {
  const CALLS = 'z/AllocCalls';
  const RECT = 'java/awt/Rectangle';
  /** Each call: its class, name and descriptor, how it is called, its counter, and its arguments when live (references by name). */
  const ALLOCS: readonly { cls: string; name: string; desc: string; how: 'static' | 'special' | 'virtual'; count: string; live: readonly (string | number)[] }[] = [
    { cls: 'java/lang/String', name: '<init>', desc: '([BIILjava/lang/String;)V', how: 'special', count: 'string_from_bytes', live: ['string', 'bytes', 0, 8, 'utf8'] },
    { cls: 'java/util/Arrays', name: 'copyOfRange', desc: '([CII)[C', how: 'static', count: 'copy_of_range_chars', live: ['chars', 1, 6] },
    { cls: 'java/lang/Object', name: 'clone', desc: '()Ljava/lang/Object;', how: 'virtual', count: 'clone_array', live: ['ints'] },
    { cls: RECT, name: 'intersection', desc: `(L${RECT};)L${RECT};`, how: 'virtual', count: 'rectangle_intersection', live: ['rect', 'rect'] },
  ];
  const refs: Record<string, number> = {};

  beforeAll(async () => {
    jvm.loader.defineLibraryClass(CALLS, assembleClass(CALLS, ALLOCS.map((r) => caller(r.cls, r.name, r.desc, r.how).method) as never, [], 'sun/reflect/MagicAccessorImpl'));
    // what String(byte[], int, int, String) and copyOfRange wait for, initialised as a title's first decode and copy would
    for (const name of ['java.lang.StringCoding', 'java.lang.StringCoding$StringDecoder', 'sun.nio.cs.UTF_8', 'java.lang.Math', 'java.awt.Rectangle']) {
      await jvm.callStatic('java/lang/Class', 'forName', '(Ljava/lang/String;)Ljava/lang/Class;', [jvm.heap.intern(name)]);
    }
    const s = jvm.loader.loadBoot('java/lang/String')!;
    refs.string = kept.keep(allocate(s.classId, s.instanceFields.length, false));
    refs.bytes = kept.keep(jvm.heap.newArray(B(), 16) as number);
    bytes(refs.bytes).fill(0x41);
    refs.utf8 = kept.keep(jvm.heap.newString('UTF-8'));
    refs.chars = kept.keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('C')), 8) as number);
    refs.ints = kept.keep(jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 8) as number);
    const r = jvm.loader.loadBoot(RECT)!;
    refs.rect = kept.keep(allocate(r.classId, r.instanceFields.length, false));
  });

  const count = (name: string): { done: number; left: number } => cCallCounts().get(name)!;
  const argsOf = (live: readonly (string | number)[]): number[] => live.map((v) => (typeof v === 'string' ? refs[v]! : v));

  it('finishes each call in C with live arguments', async () => {
    for (const r of ALLOCS) {
      const before = count(r.count);
      const c = caller(r.cls, r.name, r.desc, r.how);
      expect(await run(CALLS, c.name, c.desc, argsOf(r.live)), r.name).toMatch(/^returned /);
      expect([count(r.count).done - before.done, count(r.count).left - before.left], r.name).toEqual([1, 0]);
    }
  });

  it('leaves a forged reference in every place a call reads one to TypeScript, which refuses it: VerifyError, C having finished nothing', async () => {
    const forged = forgedValues();
    for (const r of ALLOCS) {
      const c = caller(r.cls, r.name, r.desc, r.how);
      for (let at = 0; at < r.live.length; at++) {
        if (typeof r.live[at] !== 'string') continue;
        for (const [label, v] of forged) {
          const a = argsOf(r.live);
          a[at] = v;
          const before = count(r.count);
          expect(await run(CALLS, c.name, c.desc, a), `${r.name}, argument ${at}: ${label}`).toMatch(/^java\.lang\.VerifyError: /);
          expect(count(r.count).done - before.done, `${r.name}, argument ${at}: ${label}`).toBe(0);
        }
      }
    }
  });
});

describe('a reference argument the C loop hands TypeScript', () => {
  it('reaches the native or the intrinsic as null and as an object', async () => {
    for (const t of TARGETS) {
      const c = caller(ARGS, t.name, t.desc, t.how);
      const ps = params(t.desc);
      const all = t.how === 'static' ? ps : ['L', ...ps];
      for (const fill of ['null', 'object'] as const) {
        const values: JValue[] = all.map((p, k): JValue => (p === 'J' ? 5n : p === 'D' ? 2.5 : p === 'L' ? (k === 0 && t.how !== 'static' ? args : fill === 'null' ? 0 : objA) : 3));
        const n = calls[t.name]?.length ?? 0;
        expect(await run(ARGS, c.name, c.desc, values), `${t.what}, ${fill}`).toBe(`returned ${t.name === 'x' ? 7 : 'undefined'}`);
        expect(calls[t.name]!.length, t.what).toBe(n + 1);
        const got = calls[t.name]!.at(-1)!;
        const refs = all.flatMap((p, k) => (p === 'L' ? [k] : []));
        // an intrinsic sees the operand stack's entries (a long's second null); a native one value per parameter
        const at = (k: number): number => (t.name === 'x' ? all.slice(0, k).reduce((s, p) => s + slotsOf(p), 0) : k);
        for (const k of refs) expect(got[at(k)], `${t.what}, argument ${k}`).toBe(k === 0 && t.how !== 'static' ? args : fill === 'null' ? null : objA);
      }
    }
  });

  it('that is no object is VerifyError, naming the method, and the native or intrinsic is never called', async () => {
    const forged = forgedValues();
    const seen: string[] = [];
    for (const t of TARGETS) {
      const c = caller(ARGS, t.name, t.desc, t.how);
      const ps = params(t.desc);
      const all = t.how === 'static' ? ps : ['L', ...ps];
      all.forEach((p, k) => {
        if (p !== 'L') return;
        for (const [label, v] of forged) seen.push(`${t.name} ${k} ${label} ${v}`);
      });
      for (let k = 0; k < all.length; k++) {
        if (all[k] !== 'L') continue;
        for (const [label, v] of forged) {
          const values: JValue[] = all.map((p, j): JValue => (j === k ? v : p === 'J' ? 5n : p === 'D' ? 2.5 : p === 'L' ? (j === 0 && t.how !== 'static' ? args : 0) : 3));
          const n = calls[t.name]?.length ?? 0;
          const out = await run(ARGS, c.name, c.desc, values);
          // the receiver of invokevirtual is read by C itself for the selection: C's own VerifyError, or the driver's
          const want = t.how === 'virtual' && k === 0 ? /^java\.lang\.VerifyError: / : new RegExp(`^java\\.lang\\.VerifyError: z\\.Args\\.${t.name}\\(.* given ${v | 0} as a reference, which is no object`);
          expect(out, `${t.what}, argument ${k}: ${label}`).toMatch(want);
          expect(calls[t.name]?.length ?? 0, `${t.what}, argument ${k}: ${label}`).toBe(n);
        }
      }
    }
    expect(seen.length).toBeGreaterThan(9 * 8);
  });

  it('is checked on every way of the call (the marker the loop pushed, and the general path), HEAP_TOP itself included', async () => {
    const cls = jvm.loader.loadBoot(ARGS)!;
    const c = caller(ARGS, 's', '(JLjava/lang/Object;)V', 'static');
    // a first call quickens the invoke
    expect(await run(ARGS, c.name, c.desc, [5n, 0])).toBe('returned undefined');
    const m = cls.methods.get(c.name + c.desc)! as JMethod;
    let id = 9_100_000;
    for (const [quick, value] of [[true, () => ints + 16], [false, () => ints + 16], [true, top], [false, top]] as const) {
      const t = new JThread(id++, null);
      expect(createNativeThread(jvm, t)).not.toBeNull();
      try {
        expect(pushNativeFrame(t, m, 0)).toBe('pushed');
        writeSlot(t, 0, 'J', 5n);
        // nothing allocates from here to the check
        writeSlot(t, 2, 'I', value());
        U32[(t.native!.at + THREAD_ENTRY_DEPTH) >>> 2] = 1;
        expect(jvm.tables!.native.run(t.native!.at, 100)).toBe(EXIT_CALL);
        // the loop has pushed the native's marker
        expect(U32[(nativeRecord(t).frames + FRAME_RECORD_BYTES + FRAME_FLAGS) >>> 2]! & FRAME_MARKER).toBe(FRAME_MARKER);
        const n = calls['s']?.length ?? 0;
        let thrown: unknown = null;
        try {
          callExitForTests(jvm, t, quick);
        } catch (e) {
          thrown = e;
        }
        expect(thrown, quick ? 'quick' : 'general').toBeInstanceOf(PendingThrow);
        expect((thrown as PendingThrow).cls).toBe('java/lang/VerifyError');
        expect(calls['s']?.length ?? 0).toBe(n);
        // the marker taken off: VerifyError is thrown from the caller, at the call
        expect(U32[(t.native!.at + THREAD_DEPTH) >>> 2]).toBe(1);
      } finally {
        t.native!.finish();
      }
    }
  });
});

describe('a thread record whose values area a forged store has rewritten', () => {
  it('runs nothing: the loop gives an empty thread\'s exit at entry, and the block is as it was', async () => {
    const cls = jvm.loader.loadBoot(ARGS)!;
    const c = caller(ARGS, 's', '(JLjava/lang/Object;)V', 'static');
    expect(await run(ARGS, c.name, c.desc, [5n, 0])).toBe('returned undefined');
    const m = cls.methods.get(c.name + c.desc)! as JMethod;
    let id = 9_200_000;
    // a live object of another class: an int[] of 64 elements, whose payload would hold 32 slots
    const ints = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 64, false));
    // misaligned, inside the header, past the top, reaching past the top, longer than any thread's, near 4 GiB; then
    // aligned and inside the objects but no table of values: another live object's payload, the middle of the
    // thread's own values table, the thread's record, its frames' table, and its own table with a limit past its length
    const forgeries: readonly ((values: number, limit: number, rec: number) => [number, number])[] = [
      (v, l) => [v + 4, l],
      () => [HEAP_RESULT, 8],
      () => [(top() + 8) & ~7, 8],
      (v) => [v, (top() - v) / 8 + 1],
      (v) => [v, THREAD_MAX_SLOTS + 1],
      (_v, l) => [0xffffff00, l],
      () => [ints + TABLE_PAYLOAD, 4],
      (v, l) => [v + 8, l - 1],
      (_v, _l, rec) => [rec, 2],
      (_v, _l, rec) => [U32[(rec + THREAD_FRAMES) >>> 2]!, 2],
      (v) => [v, (U32[(v - TABLE_PAYLOAD + OBJECT_LENGTH) >>> 2]! * 4) / 8 + 1],
    ];
    for (const [k, forge] of forgeries.entries()) {
      const t = new JThread(id++, null);
      expect(createNativeThread(jvm, t)).not.toBeNull();
      try {
        expect(pushNativeFrame(t, m, 0)).toBe('pushed');
        writeSlot(t, 0, 'J', 5n);
        writeSlot(t, 2, 'I', 0);
        const rec = t.native!.at;
        U32[(rec + THREAD_ENTRY_DEPTH) >>> 2] = 1;
        const values = U32[(rec + THREAD_VALUES) >>> 2]!;
        const limit = U32[(rec + THREAD_VALUES_LIMIT) >>> 2]!;
        const [fv, fl] = forge(values, limit, rec);
        U32[(rec + THREAD_VALUES) >>> 2] = fv;
        U32[(rec + THREAD_VALUES_LIMIT) >>> 2] = fl;
        const objects: [number, number][] = [[first(), rec], [rec + THREAD_BUDGET + 4, top()]];
        const before = hash([...header(), ...objects]);
        const exit = jvm.tables!.native.run(rec, 100);
        expect(exit, `forgery ${k}`).toBe(EXIT_UNSUPPORTED);
        expect(U32[(rec + THREAD_EXIT_A) >>> 2], `forgery ${k}`).toBe(NO_OPCODE);
        expect(hash([...header(), ...objects]), `forgery ${k}`).toBe(before);
        U32[(rec + THREAD_VALUES) >>> 2] = values;
        U32[(rec + THREAD_VALUES_LIMIT) >>> 2] = limit;
      } finally {
        t.native!.finish();
      }
    }
  });
});

describe('a hooked loop of a method handed a forged reference', () => {
  it('runs the hook for null and for an object', async () => {
    const c = caller(ARGS, 'h', '(Ljava/lang/Object;I)I', 'static');
    const n = hooked;
    expect(await run(ARGS, c.name, c.desc, [0, 50])).toBe('returned 50');
    expect(await run(ARGS, c.name, c.desc, [objA, 60])).toBe('returned 60');
    expect(hooked).toBe(n + 2);
  });

  it('is VerifyError from the goto: the hook never runs', async () => {
    const c = caller(ARGS, 'h', '(Ljava/lang/Object;I)I', 'static');
    const n = hooked;
    for (const [label, v] of forgedValues()) {
      expect(await run(ARGS, c.name, c.desc, [v, 50]), label).toMatch(new RegExp(`^java\\.lang\\.VerifyError: z\\.Args\\.h\\(.* given ${v | 0} as a reference, which is no object`));
    }
    expect(hooked).toBe(n);
  });
});

describe('a hooked loop whose reference local holds what no class library code put there', () => {
  it('reaches the hook as null for 0, and as the array for a byte[]', async () => {
    localSeen.length = 0;
    expect(await run(ARGS, 'g', '(I)I', [0])).toBe('returned 100');
    expect(await run(ARGS, 'g', '(I)I', [objA])).toBe('returned 132');
    expect(localSeen).toEqual([null, objA]);
  });

  it('declines for an int, the middle of an object or an array of another kind: the loop runs, the hook never', async () => {
    localSeen.length = 0;
    for (const [label, v] of [...forgedValues(), ['an int[]', ints] as const, ['a boolean[]', kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('Z')).classId, 8, false))] as const]) {
      expect(await run(ARGS, 'g', '(I)I', [v]), label).toBe('returned 3');
    }
    expect(localSeen).toEqual([]);
  });
});

describe('a value a continuation takes as a reference', () => {
  it('reaches it as null or an object', async () => {
    const n = thens;
    expect(await run(ARGS, 'via', '(I)Ljava/lang/Object;', [0])).toBe('returned null');
    expect(await run(ARGS, 'via', '(I)Ljava/lang/Object;', [objA])).toBe(`returned ${objA}`);
    expect(thens).toBe(n + 2);
  });

  it('that is no object is VerifyError from the return, and the continuation never takes it', async () => {
    const n = thens;
    for (const [label, v] of forgedValues()) {
      expect(await run(ARGS, 'via', '(I)Ljava/lang/Object;', [v]), label).toMatch(new RegExp(`^java\\.lang\\.VerifyError: z\\.Args\\.f\\(I\\)Ljava/lang/Object; returns ${v | 0} as a reference, which is no object`));
    }
    expect(thens).toBe(n);
  });
});

describe('an exception the unwind hands TypeScript', () => {
  it('that is no object is VerifyError in its place: uncaught at the thread\'s end, or caught by the frame\'s own handler', async () => {
    for (const [label, v] of forgedValues()) {
      // the loop's own test (the reference inside the objects) stops one outside them first
      const inside = v >= first() && v + 16 <= top() && (v & 7) === 0;
      expect(await run(ARGS, 'throws', '(I)V', [v]), label).toMatch(inside ? /^java\.lang\.VerifyError: a value used as what it is not/ : /^java\.lang\.VerifyError/);
    }
    // inside a try: TypeScript resolves the catch class when the exception first meets it (EXIT_RESOLVE), the loop
    // finds the forged exception no VerifyError and leaves the frame to TypeScript (EXIT_THROW), where VerifyError
    // takes its place, thrown at the same pc, and the handler catches that
    const [, middle] = forgedValues().find(([label]) => label === 'the middle of a live object')!;
    expect(await run(ARGS, 'caught', '(I)I', [middle])).toBe('returned 1');
  });
});

describe('a signature-polymorphic call, whose descriptor its caller writes', () => {
  /** The three made-up MemberNames: past the heap, a header word, and an interior pointer dressed as a MemberName. */
  function madeUp(): readonly (readonly [string, number])[] {
    // a word of an int[] holding MemberName's class id, and at its native datum's place the index of a MethodTarget
    // (any datum's index: they are small integers)
    const live = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 16, false));
    const at = live + 16;
    U32[at >>> 2] = jvm.loader.loadBoot('java/lang/invoke/MemberName')!.classId;
    const target = DATA_VALUES.findIndex((d) => (d as { constructor?: { name?: string } } | undefined)?.constructor?.name === 'MethodTarget');
    U32[(at + 12) >>> 2] = target > 0 ? target : 1;
    return [['past the heap', 0x7ffffff8], ['a header word', 64], ['an interior pointer dressed as a MemberName', at]];
  }

  it('to linkTo* or invokeBasic from a class outside java.lang.invoke is IllegalAccessError, as the JDK resolves it', async () => {
    for (const [label, v] of madeUp()) {
      for (const [name, linker] of [['st', 'linkToStatic(I)V'], ['vi', 'linkToVirtual(II)V'], ['ib', 'invokeBasic(I)V']] as const) {
        const before = hash(header());
        expect(await run(LINKS, name, '(I)V', [v]), `${name}, ${label}`).toBe(
          `java.lang.IllegalAccessError: tried to access method java.lang.invoke.MethodHandle.${linker} from class z.Links`,
        );
        expect(hash(header()), `${name}, ${label}`).toBe(before);
      }
    }
  });

  it('inside java.lang.invoke, hands linkTo* a MemberName and invokeBasic a MethodHandle, or VerifyError before either is read', async () => {
    for (const [label, v] of madeUp()) {
      for (const name of ['st', 'vi']) {
        const before = hash(header());
        expect(await run(FORGE, name, '(I)V', [v]), `${name}, ${label}`).toBe(`java.lang.VerifyError: linkTo* given as its MemberName ${v | 0} is no object of its class`);
        expect(hash(header()), `${name}, ${label}`).toBe(before);
      }
    }
    // a live object of another class where the MemberName or the MethodHandle must be
    const s = kept.keep(jvm.heap.newString('not a member') as number);
    expect(await run(FORGE, 'stObj', '(Ljava/lang/Object;)V', [s])).toBe(`java.lang.VerifyError: linkTo* given as its MemberName ${s} is no object of its class`);
    expect(await run(FORGE, 'ibObj', '(Ljava/lang/Object;)V', [s])).toBe(`java.lang.VerifyError: invokeBasic given as its handle ${s} is no object of its class`);
  });
});

describe('arguments a native passes on (reflection, an Invoke it returns)', () => {
  /** An Object[] of one element made by Java code: aastore of `v`, an int, as C's aastore takes it. */
  async function arrayHolding(v: number): Promise<number> {
    const r = await jvm.callStatic(REFL, 'arr', '(I)[Ljava/lang/Object;', [v]);
    return kept.keep(r as number);
  }
  const counted = (): number => calls['c']?.length ?? 0;

  it('reach c through Method.invoke and Constructor.newInstance as null and as an object', async () => {
    for (const via of ['viaMethod', 'viaCtor']) {
      const n = counted();
      const holder = await arrayHolding(0);
      setRefAt(holder, 0, objA);
      expect(await run(REFL, via, '([Ljava/lang/Object;)Ljava/lang/Object;', [holder]), via).toMatch(/^returned /);
      expect(counted(), via).toBe(n + 1);
      expect(calls['c']!.at(-1)![0], via).toBe(objA);
    }
  });

  /** An interior pointer C's aastore takes: the first element of an int[] whose word there is Object's class id. */
  function interiorPointer(): number {
    const live = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 16, false));
    U32[(live + 16) >>> 2] = jvm.loader.loadBoot('java/lang/Object')!.classId;
    return live + 16;
  }
  const verifyError = (v: number): RegExp => new RegExp(`^java\\.lang\\.VerifyError: argument 0 of z\\.Refl\\.(c|<init>)\\(Ljava/lang/Object;\\)V given ${v | 0}, which is no object`);

  it('that are no object are VerifyError from Method.invoke and Constructor.newInstance, not wrapped, and c never runs', async () => {
    // an interior pointer stored by aastore (C's reference check for a store has no start bit) and handed to the
    // reflective call in the same method, as a title can: no collection sees the array in between, in any mode
    const interior = interiorPointer();
    for (const via of ['viaMethodWith', 'viaCtorWith']) {
      const n = counted();
      const before = hash(header());
      const text = await run(REFL, via, '(I)Ljava/lang/Object;', [interior]);
      expect(text, via).toMatch(verifyError(interior));
      expect(text, via).not.toMatch(/InvocationTargetException/);
      expect(counted(), via).toBe(n);
      expect(hash(header()), via).toBe(before);
    }
  });

  it('that are no object in an Invoke a native returns are VerifyError, given to its continuation when it has one', async () => {
    const [, middle] = forgedValues().find(([label]) => label === 'the middle of a live object')!;
    const n = counted();
    // under stress a reference our own TypeScript hands on is checked first, an internal error that stops the run
    if (STRESS) {
      expect(await run(REFL, 'pass', '(I)V', [middle])).toBe(`${middle} is not a live object`);
      expect(await run(REFL, 'passTo', '(I)I', [middle])).toBe(`${middle} is not a live object`);
    } else {
      expect(await run(REFL, 'pass', '(I)V', [middle])).toMatch(new RegExp(`^java\\.lang\\.VerifyError: z\\.Refl\\.c\\(Ljava/lang/Object;\\)V given ${middle}`));
      // to a bytecode method, with a continuation for a throw: the continuation takes the VerifyError
      expect(await run(REFL, 'passTo', '(I)I', [middle])).toBe('returned 2');
    }
    expect(counted()).toBe(n);
    expect(await run(REFL, 'passTo', '(I)I', [0])).toBe('returned 1');
    expect(counted()).toBe(n + 1);
  });

  it('that are no object in an array a collection sees first end the run with the heap found corrupt (stress), else VerifyError', async () => {
    // an interior pointer stored by aastore, and a value past the heap put in the element as a forged store would,
    // each left in its array across a slice boundary. Without stress no collection runs before the reflective call,
    // which throws VerifyError. Under stress one runs at the boundary, finds the element, and stops the run: what a
    // title sees today when a collection meets a value it made up (only a verifier refusing the store prevents it).
    const interior = interiorPointer();
    const outside = await arrayHolding(0);
    const past = top() + (1 << 20);
    onTestFinished(() => setRefAt(outside, 0, null));
    if (STRESS) {
      // the collection at the end of the storing call's slice already meets the element: the array never comes back,
      // and the heap is not to be trusted after. Under stress this test depends on running last in the file: the
      // collection stops part way, every test here shares this JVM's heap, and a heap whose collection stopped cannot
      // be made whole again (only made afresh, which the JVM's other tests' set-up does not do), so a test run after
      // it, as `--sequence.shuffle` may order them, can fail for that alone
      const n = counted();
      await expect(arrayHolding(interior)).rejects.toThrow(/is not a live object: the heap is corrupt/);
      expect(counted()).toBe(n);
      return;
    }
    const stored = await arrayHolding(interior);
    onTestFinished(() => setRefAt(stored, 0, null));
    expect(U32[(stored + 16) >>> 2]).toBe(interior);
    setRefAt(outside, 0, past as never);
    for (const via of ['viaMethod', 'viaCtor']) {
      for (const [label, holder, v] of [['an interior pointer', stored, interior], ['a value past the heap', outside, past]] as const) {
        const n = counted();
        const before = hash(header());
        const text = await run(REFL, via, '([Ljava/lang/Object;)Ljava/lang/Object;', [holder]);
        expect(text, `${via}, ${label}`).toMatch(verifyError(v));
        expect(text, `${via}, ${label}`).not.toMatch(/InvocationTargetException/);
        expect(counted(), `${via}, ${label}`).toBe(n);
        expect(hash(header()), `${via}, ${label}`).toBe(before);
      }
    }
  });
});
