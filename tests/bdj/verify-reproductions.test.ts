/*
 * Original code for Seikou: each fault the bytecode verifier exists to stop
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, sections 1 and 3), reproduced by a disc-like class
 * of a disc-like class loader, in the TypeScript interpreter and on the C loop. Under `off` each case shows what such
 * code does with no verifier (a forged or wrong-class reference reaching a native, a field, a thread record, a throw,
 * an object no constructor ran), or, where a defensive check that stays in the interpreters already stops it, what
 * that check answers. Under `on` each ends in VerifyError before the offending method's first instruction (a counter
 * it bumps first stays 0), and the native it would have reached is never called. Written from the Java Virtual
 * Machine Specification, Java SE 8 (4.10, 6.5).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Invoke, andThen, type NativeResult } from '@seikou/bdj/jvm/interpreter';
import type { Jvm, VerifyMode } from '@seikou/bdj/jvm/jvm';
import type { JClass } from '@seikou/bdj/jvm/loader';
import { classOf, getInt, getLong, getStatic, ints, isObject, setInt } from '@seikou/bdj/jvm/object';
import { OBJECT_HEADER_BYTES } from '@seikou/bdj/jvm/native/layout';
import { STRESS } from '@seikou/bdj/jvm/store';
import type { JThread } from '@seikou/bdj/jvm/threads';
import type { JValue } from '@seikou/bdj/jvm/values';
import { javaErrors, jvmInMode, newClassLoader, runOnThread, type KernelMode } from '../helpers/bdj-modes';
import { assembleClass, keepAlive, type AsmMethod, type Const } from '../helpers/jvm-asm';

const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
const LIBRARY = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));

const ICONST_0 = 0x03, ICONST_1 = 0x04, BIPUSH = 0x10, LDC2_W = 0x14, ILOAD_0 = 0x1a, ALOAD_0 = 0x2a, ALOAD_1 = 0x2b;
const AALOAD = 0x32, ISTORE_1 = 0x3c, ASTORE_1 = 0x4c, AASTORE = 0x53, DUP = 0x59, IADD = 0x60, RET = 0xa9;
const IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1, GETSTATIC = 0xb2, PUTSTATIC = 0xb3, GETFIELD = 0xb4, PUTFIELD = 0xb5;
const INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, NEW = 0xbb, ANEWARRAY = 0xbd, ATHROW = 0xbf;

const c = (k: Const): { c: Const } => ({ c: k });
const m = (o: string, n: string, d: string): { c: Const } => c(['method', o, n, d]);
const f = (o: string, n: string, d: string): { c: Const } => c(['field', o, n, d]);
const cls = (n: string): { c: Const } => c(['class', n]);
const method = (name: string, desc: string, code: AsmMethod['code'], access = 0x0009): AsmMethod => ({ name, desc, access, code, maxStack: 8, maxLocals: 4 });

const OBJ = 'java/lang/Object';
/** The class library's side, as test stand-ins: a class with an invariant its constructor sets, and a native reading it. */
const BOX = 'z/Box';
const SINK = 'z/Sink';
/** A class of the library's beside Box (both only Objects): two int fields where Box has i and ready. */
const OTHER = 'z/Other';
const otherClass = (): Uint8Array =>
  assembleClass(OTHER, [{ name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, m(OBJ, '<init>', '()V'), RETURN] }], [], OBJ, {
    instanceFields: [['secret', 'I'], ['other', 'I']],
  });
const READ = m(SINK, 'read', `(L${BOX};)I`);
/** The disc's side: a class loader of its own, a counter, the probe whose methods each break a rule, and helpers. */
const CNT = 'x/Cnt';
const PROBE = 'x/Probe';
const LBOX = 'x/LBox';
const NO_SUPER = 'x/NoSuper';
/** Bumps the counter: the first instructions of every offending method. */
const BUMP = [GETSTATIC, f(CNT, 'n', 'I'), ICONST_1, IADD, PUTSTATIC, f(CNT, 'n', 'I')];

/** z/Box: public fields `i` and `ready`; its constructor sets ready to 1; `peek` (final) answers `i`. */
const boxClass = (): Uint8Array =>
  assembleClass(BOX, [
    { name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, m(OBJ, '<init>', '()V'), ALOAD_0, ICONST_1, PUTFIELD, f(BOX, 'ready', 'I'), RETURN] },
    { name: 'peek', desc: '()I', access: 0x0011, code: [ALOAD_0, GETFIELD, f(BOX, 'i', 'I'), IRETURN], maxLocals: 1, maxStack: 2 },
  ], [], OBJ, { instanceFields: [['i', 'I'], ['ready', 'I']] });

/** z/Sink: one native, read(Box), which reads the box it is handed. */
const sinkClass = (): Uint8Array => assembleClass(SINK, [{ name: 'read', desc: `(L${BOX};)I`, access: 0x0109 }]);

const probeClass = (): Uint8Array =>
  assembleClass(PROBE, [
    { name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, m(OBJ, '<init>', '()V'), RETURN], maxLocals: 1 },
    // an int handed to the native as a Box
    method('intToNative', '(I)I', [...BUMP, ILOAD_0, INVOKESTATIC, READ, IRETURN]),
    // an int stored by putfield, putstatic and aastore where a Box is declared, read back and handed to the native
    method('putfieldForged', '(I)I', [
      ...BUMP, NEW, cls(PROBE), DUP, INVOKESPECIAL, m(PROBE, '<init>', '()V'), ASTORE_1,
      ALOAD_1, ILOAD_0, PUTFIELD, f(PROBE, 'box', `L${BOX};`), ALOAD_1, GETFIELD, f(PROBE, 'box', `L${BOX};`), INVOKESTATIC, READ, IRETURN,
    ]),
    method('putstaticForged', '(I)I', [...BUMP, ILOAD_0, PUTSTATIC, f(PROBE, 'sbox', `L${BOX};`), GETSTATIC, f(PROBE, 'sbox', `L${BOX};`), INVOKESTATIC, READ, IRETURN]),
    method('aastoreForged', '(I)I', [
      ...BUMP, ICONST_1, ANEWARRAY, cls(BOX), ASTORE_1, ALOAD_1, ICONST_0, ILOAD_0, AASTORE, ALOAD_1, ICONST_0, AALOAD, INVOKESTATIC, READ, IRETURN,
    ]),
    // an int used as a reference to store a long at
    method('longOver', '(I)I', [...BUMP, ILOAD_0, LDC2_W, c(['long', 0x4142434445464748n]), PUTFIELD, f(LBOX, 'v', 'J'), ICONST_1, IRETURN]),
    // an object of another class where a Box is the receiver: getfield, a final method, and an element of an int[]
    method('getfieldWrong', `(L${OBJ};)I`, [...BUMP, ALOAD_0, GETFIELD, f(BOX, 'i', 'I'), IRETURN]),
    method('invokevirtualWrong', `(L${OBJ};)I`, [...BUMP, ALOAD_0, INVOKEVIRTUAL, m(BOX, 'peek', '()I'), IRETURN]),
    method('aaloadWrong', `(L${OBJ};)I`, [...BUMP, ALOAD_0, ICONST_0, AALOAD, INVOKESTATIC, READ, IRETURN]),
    // a live Other where a Box is declared (the static type is Other): handed to the native, stored by putfield and
    // putstatic and read back, returned by areturn, used as getfield's and a final method's receiver
    method('otherToNative', `(L${OTHER};)I`, [...BUMP, ALOAD_0, INVOKESTATIC, READ, IRETURN]),
    method('otherPutfield', `(L${OTHER};)I`, [
      ...BUMP, NEW, cls(PROBE), DUP, INVOKESPECIAL, m(PROBE, '<init>', '()V'), ASTORE_1,
      ALOAD_1, ALOAD_0, PUTFIELD, f(PROBE, 'box', `L${BOX};`), ALOAD_1, GETFIELD, f(PROBE, 'box', `L${BOX};`), INVOKESTATIC, READ, IRETURN,
    ]),
    method('otherPutstatic', `(L${OTHER};)I`, [...BUMP, ALOAD_0, PUTSTATIC, f(PROBE, 'sbox', `L${BOX};`), GETSTATIC, f(PROBE, 'sbox', `L${BOX};`), INVOKESTATIC, READ, IRETURN]),
    method('otherAsBox', `(L${OTHER};)L${BOX};`, [...BUMP, ALOAD_0, ARETURN]),
    method('callsOtherAsBox', `(L${OTHER};)I`, [ALOAD_0, INVOKESTATIC, m(PROBE, 'otherAsBox', `(L${OTHER};)L${BOX};`), INVOKESTATIC, READ, IRETURN]),
    method('otherGetfield', `(L${OTHER};)I`, [...BUMP, ALOAD_0, GETFIELD, f(BOX, 'i', 'I'), IRETURN]),
    method('otherReceiver', `(L${OTHER};)I`, [...BUMP, ALOAD_0, INVOKEVIRTUAL, m(BOX, 'peek', '()I'), IRETURN]),
    // a String thrown
    method('athrowWrong', `(L${OBJ};)I`, [...BUMP, ALOAD_0, ATHROW]),
    // a Box handed to the native before its constructor ran
    method('beforeInit', '()I', [...BUMP, NEW, cls(BOX), INVOKESTATIC, READ, IRETURN]),
    // a NoSuper (whose constructor calls no constructor of Box) handed to the native
    method('noSuper', '()I', [NEW, cls(NO_SUPER), DUP, INVOKESPECIAL, m(NO_SUPER, '<init>', '()V'), INVOKESTATIC, READ, IRETURN]),
    // an int returned by ireturn from a method that returns a Box; its caller hands the "Box" to the native
    method('wrongKind', `(I)L${BOX};`, [...BUMP, ILOAD_0, IRETURN]),
    method('callsWrongKind', '(I)I', [ILOAD_0, INVOKESTATIC, m(PROBE, 'wrongKind', `(I)L${BOX};`), INVOKESTATIC, READ, IRETURN]),
  ], [['sbox', `L${BOX};`]], OBJ, { instanceFields: [['box', `L${BOX};`]] });

/** A ret through a local holding an int, in a class of version 49 (jsr and ret end at 50). */
const retClass = (): Uint8Array =>
  assembleClass('x/Ret', [method('retThroughInt', '()I', [...BUMP, BIPUSH, 7, ISTORE_1, RET, 1, ICONST_0, IRETURN])], [], OBJ, { major: 49 });

const files = (): Uint8Array[] => [
  assembleClass(CNT, [], [['n', 'I']]),
  assembleClass(LBOX, [], [], OBJ, { instanceFields: [['v', 'J']] }),
  assembleClass(NO_SUPER, [{ name: '<init>', desc: '()V', access: 1, code: [...BUMP, RETURN], maxStack: 4, maxLocals: 1 }], [], BOX),
  probeClass(),
  retClass(),
];

/** What the native was handed, call by call. */
interface Seen {
  /** Whether it was a live object. */
  readonly live: boolean;
  /** Its class, when live. */
  readonly cls: string | null;
  /** Box.ready, when it is a Box. */
  readonly ready: number | null;
}

interface Run {
  readonly outcome: string;
  /** The counter the offending method bumps first. */
  readonly counter: number;
  readonly seen: readonly Seen[];
  readonly refusals: ReadonlyMap<string, number>;
  /** What `inspect` answered once the call ended. */
  readonly after: unknown;
}

/** The objects a case makes before its call, its arguments, and what it reads once the call ended. */
interface Setup {
  readonly args: JValue[];
  readonly inspect?: () => unknown;
}

/**
 * A JVM in `mode` with `verify`: z/Box and z/Sink as the class library's, the disc's classes in a class loader of its
 * own, then `entry` of `owner` called with what `setup` makes. Disposed after.
 */
async function run(mode: KernelMode, verify: VerifyMode, owner: string, entry: string, setup: (jvm: Jvm, t: JThread) => Setup): Promise<Run> {
  const jvm = jvmInMode(mode, {
    bootJars: LIBRARY,
    nowMs: () => Date.now(),
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
    verify,
  });
  try {
    await jvm.boot();
    const kept = keepAlive(jvm);
    const box = jvm.loader.defineLibraryClass(BOX, boxClass());
    jvm.loader.defineLibraryClass(SINK, sinkClass());
    const other = jvm.loader.defineLibraryClass(OTHER, otherClass());
    const ready = box.findField('ready', 'I')!.slot;
    const seen: Seen[] = [];
    jvm.natives.register({
      [`${SINK}.read(L${BOX};)I`]: (_ctx: unknown, v: JValue) => {
        const live = isObject(v);
        const k = live ? classOf(v) : null;
        // Box.ready read as the native reads it, from a Box or from an Other handed in its place (its second field)
        seen.push({ live, cls: k?.name ?? null, ready: k !== null && (k.isSubclassOf(box) || k === other) ? getInt(v as number, ready) : null });
        return 0;
      },
    } as never);
    let loader: number | null = null;
    let inspect: (() => unknown) | undefined;
    const outcome = await runOnThread(jvm, (t) =>
      newClassLoader(jvm, null, (l): NativeResult => {
        loader = kept.keep(l);
        const all = files();
        const from = (i: number): NativeResult =>
          i === all.length
            ? javaErrors(() => {
                const target = jvm.loader.findLoaded(l, owner)!;
                const mm = [...target.methods.values()].find((x) => x.name === entry)!;
                const s = setup(jvm, t);
                for (const a of s.args) kept.keep(a);
                inspect = s.inspect;
                return jvm.withInit(t, target, () => new Invoke(mm, s.args, (v) => v));
              })
            : andThen(
                javaErrors(() => {
                  jvm.loader.define(jvm.loader.className(all[i]!), all[i]!, l, null);
                  return undefined;
                }),
                () => from(i + 1),
              );
        return from(0);
      }),
    );
    const cnt: JClass = jvm.loader.findLoaded(loader!, CNT)!;
    return { outcome, counter: getStatic(cnt, cnt.findField('n', 'I')!) as number, seen, refusals: new Map(jvm.verifyStats().byReason), after: inspect?.() };
  } finally {
    jvm.dispose();
  }
}

/** A live Other whose fields are 4242 and 99. */
const anOther = (jvm: Jvm): number => {
  const o = jvm.heap.newObject(jvm.loader.findLoaded(null, OTHER)!) as number;
  setInt(o, 0, 4242);
  setInt(o, 1, 99);
  return o;
};
/** The native was handed one live Other and read its second field as Box.ready. */
const sawOther = (r: Run): void => expect(r.seen).toEqual([{ live: true, cls: OTHER, ready: 99 }]);
/** A live String, the wrong class wherever a Box is declared. */
const aString = (jvm: Jvm): number => jvm.heap.newString('Lantern Road') as number;
/** An int[] whose first element is a live String's reference. */
const intsHolding = (jvm: Jvm): number => {
  const a = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 1) as number;
  ints(a)[0] = aString(jvm);
  return a;
};
/** The native was handed one live String where a Box is declared. */
const sawString = (r: Run): void => expect(r.seen).toEqual([{ live: true, cls: 'java/lang/String', ready: null }]);
/** The native was handed one Box whose constructor never ran (ready 0). */
const sawUnreadyBox = (cls: string) => (r: Run): void => expect(r.seen).toEqual([{ live: true, cls, ready: 0 }]);

interface Case {
  readonly name: string;
  /** The class and static method called. */
  readonly owner: string;
  readonly entry: string;
  /** The refusal counted under `on`, kind:reason. */
  readonly reason: string;
  readonly setup: (jvm: Jvm, t: JThread) => Setup;
  /** What the case shows with no verifier, by interpreter. */
  readonly off: Readonly<Record<KernelMode, (r: Run) => void>>;
}

const both = (check: (r: Run) => void): Readonly<Record<KernelMode, (r: Run) => void>> => ({ typescript: check, loop: check, module: check });

const CASES: readonly Case[] = [
  {
    name: 'an int passed as a reference to a native',
    owner: PROBE, entry: 'intToNative', reason: 'verify:wrong-type',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawString(r);
    }),
  },
  {
    name: 'a forged value stored by putfield and read by a native later',
    owner: PROBE, entry: 'putfieldForged', reason: 'verify:wrong-type',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawString(r);
    }),
  },
  {
    name: 'a forged value stored by putstatic and read by a native later',
    owner: PROBE, entry: 'putstaticForged', reason: 'verify:wrong-type',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawString(r);
    }),
  },
  {
    name: 'a forged value stored by aastore and read by a native later',
    owner: PROBE, entry: 'aastoreForged', reason: 'verify:wrong-type',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    // aastore's own test of the element's class against the array's stops a live object of another class
    off: both((r) => {
      expect(r.outcome).toBe('java.lang.ArrayStoreException');
      expect(r.seen).toEqual([]);
    }),
  },
  {
    name: 'a long stored over a thread record',
    owner: PROBE, entry: 'longOver', reason: 'verify:wrong-type',
    setup: (_jvm, t) => {
      // on the C loop, the thread's record in the block (the long lands on its first two words, the flags and the
      // values area's place); in TypeScript, which keeps no record, the thread's java.lang.Thread
      const target = t.native !== null ? t.native.at - OBJECT_HEADER_BYTES : (t.javaThread as number);
      return { args: [target], inspect: () => (t.native !== null ? null : getLong(t.javaThread as number, 0)) };
    },
    off: {
      // the Thread's first field (a reference) is now the long's bits; the stress mode's check of the heap at the next
      // collection finds a reference to no object there
      typescript: (r) => {
        if (STRESS) return expect(r.outcome).toMatch(/^fatal: .*which is not a live object: the heap is corrupt$/);
        expect(r.outcome).toBe('ok 1');
        expect(r.after).toBe(0x4142434445464748n);
      },
      // the record's values area now lies where the long's high word points: the method's 1 is written where the
      // loop had the area, and read back from the forged place, so the thread ends with no value
      loop: (r) => {
        expect(r.outcome).toBe('ok undefined');
        expect(r.counter).toBe(1);
      },
      module: () => undefined,
    },
  },
  {
    name: 'a wrong-class receiver at getfield',
    owner: PROBE, entry: 'getfieldWrong', reason: 'verify:not-assignable',
    setup: (jvm) => {
      const s = aString(jvm);
      return { args: [s], inspect: () => getInt(s, 0) };
    },
    // Box.i read from a String: the bits of String's first field, its char[]'s reference, as an int
    off: both((r) => expect(r.outcome).toBe(`ok ${r.after as number}`)),
  },
  {
    name: 'a wrong-class receiver at invokevirtual',
    owner: PROBE, entry: 'invokevirtualWrong', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    // the method is selected by the receiver's class at Box.peek's place in the table of virtual methods, so a
    // method of String's runs in its place: its answer is the string's length
    off: both((r) => expect(r.outcome).toBe(`ok ${'Lantern Road'.length}`)),
  },
  {
    name: 'a wrong-class receiver at aaload',
    owner: PROBE, entry: 'aaloadWrong', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [intsHolding(jvm)] }),
    // an int[]'s element read as a reference and handed to the native
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawString(r);
    }),
  },
  {
    name: 'a live object of a sibling class passed to a native',
    owner: PROBE, entry: 'otherToNative', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [anOther(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawOther(r);
    }),
  },
  {
    name: 'a live object of a sibling class stored by putfield and read by a native later',
    owner: PROBE, entry: 'otherPutfield', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [anOther(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawOther(r);
    }),
  },
  {
    name: 'a live object of a sibling class stored by putstatic and read by a native later',
    owner: PROBE, entry: 'otherPutstatic', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [anOther(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawOther(r);
    }),
  },
  {
    name: 'a live object of a sibling class returned by areturn as a Box',
    owner: PROBE, entry: 'callsOtherAsBox', reason: 'verify:return-type',
    setup: (jvm) => ({ args: [anOther(jvm)] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      expect(r.counter).toBe(1);
      sawOther(r);
    }),
  },
  {
    name: 'a live object of a sibling class as getfield\'s receiver',
    owner: PROBE, entry: 'otherGetfield', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [anOther(jvm)] }),
    // Box.i read from an Other: its own first field
    off: both((r) => expect(r.outcome).toBe('ok 4242')),
  },
  {
    name: 'a live object of a sibling class as a final method\'s receiver',
    owner: PROBE, entry: 'otherReceiver', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [anOther(jvm)] }),
    off: {
      // Other's table of virtual methods has no entry at Box.peek's place: the interpreter fails on the missing entry
      typescript: (r) => {
        expect(r.outcome).toBe("fatal: Cannot read properties of undefined (reading 'access')");
        expect(r.counter).toBe(1);
      },
      // the C loop's test of the selected method stops it
      loop: (r) => {
        expect(r.outcome).toBe('java.lang.VerifyError');
        expect(r.counter).toBe(1);
      },
      module: () => undefined,
    },
  },
  {
    name: 'athrow of an object that is no Throwable',
    owner: PROBE, entry: 'athrowWrong', reason: 'verify:not-assignable',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    off: both((r) => expect(r.outcome).toBe('java.lang.String')),
  },
  {
    name: 'ret through an int',
    owner: 'x/Ret', entry: 'retThroughInt', reason: 'verify:return-address',
    setup: () => ({ args: [] }),
    // a ret goes only to one of the method's ret targets in both interpreters, tested when the ret runs (the counter
    // was bumped); this method has none
    off: both((r) => {
      expect(r.outcome).toBe('java.lang.VerifyError');
      expect(r.counter).toBe(1);
    }),
  },
  {
    name: 'an object used before its <init>',
    owner: PROBE, entry: 'beforeInit', reason: 'verify:uninitialised',
    setup: () => ({ args: [] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      sawUnreadyBox(BOX)(r);
    }),
  },
  {
    name: 'a constructor returning with no super()',
    owner: PROBE, entry: 'noSuper', reason: 'verify:constructor',
    setup: () => ({ args: [] }),
    off: both((r) => {
      expect(r.outcome).toBe('ok 0');
      expect(r.counter).toBe(1);
      sawUnreadyBox(NO_SUPER)(r);
    }),
  },
  {
    name: 'a wrong-kind return',
    owner: PROBE, entry: 'callsWrongKind', reason: 'verify:return-kind',
    setup: (jvm) => ({ args: [aString(jvm)] }),
    off: {
      // the int returned reaches the caller as a Box, and the native gets it
      typescript: (r) => {
        expect(r.outcome).toBe('ok 0');
        sawString(r);
      },
      // the C loop's ireturn in a method that returns a reference throws instead of returning
      loop: (r) => {
        expect(r.outcome).toBe('java.lang.VerifyError');
        expect(r.counter).toBe(1);
        expect(r.seen).toEqual([]);
      },
      module: () => undefined,
    },
  },
];

for (const mode of ['typescript', 'loop'] as const) {
  describe(`each forged-reference case (${mode})`, () => {
    for (const k of CASES) {
      it(`${k.name}: under off, what it does with no verifier`, async () => {
        const r = await run(mode, 'off', k.owner, k.entry, k.setup);
        k.off[mode](r);
        expect(r.refusals.size).toBe(0);
      }, 60_000);

      it(`${k.name}: under on, VerifyError with none of the method carried out and the native never called`, async () => {
        const r = await run(mode, 'on', k.owner, k.entry, k.setup);
        expect(r.outcome).toBe('java.lang.VerifyError');
        expect(r.counter).toBe(0);
        expect(r.seen).toEqual([]);
        expect(r.refusals.get(k.reason)).toBe(1);
      }, 60_000);
    }
  });
}
