/*
 * Original code for Seikou: what a bytecode verifier cannot see hands verified code only what its types promise
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.1a (b) and 7.7). A native's, an intrinsic's or a
 * continuation's reference result reaches a Java stack only when it is null or of the class the descriptor names; an
 * Invoke's reference arguments only when each is of its parameter's class; Unsafe stores a reference only where the
 * field's or the array's class takes it; and Unsafe answers only the class library, however a class outside it reaches
 * it: directly, through Method.invoke, or through a method handle it looks up. Each under `on` throws, under `count`
 * runs as before and is counted, in the TypeScript interpreter and on the C loop. Written from the Java Virtual
 * Machine Specification, Java SE 8 (4.10, 5.4.4, 6.5).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Invoke, ThrowResult, andThen, type NativeResult } from '@seikou/bdj/jvm/interpreter';
import type { Jvm, VerifyMode } from '@seikou/bdj/jvm/jvm';
import type { JValue } from '@seikou/bdj/jvm/values';
import { wrongArgument } from '@seikou/bdj/jvm/boundary';
import { callWithDefaults, javaErrors, jvmInMode, newClassLoader, runOnThread } from '../helpers/bdj-modes';
import { assembleClass, keepAlive, type AsmMethod, type Const } from '../helpers/jvm-asm';

const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
const LIBRARY = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));

const ACONST_NULL = 0x01, ICONST_0 = 0x03, ICONST_1 = 0x04, ICONST_2 = 0x05, LDC_W = 0x13, ALOAD_0 = 0x2a, ALOAD_1 = 0x2b;
const ALOAD_2 = 0x2c, ASTORE_0 = 0x4b, ASTORE_1 = 0x4c, ASTORE_2 = 0x4d, LSTORE_3 = 0x42, LLOAD_3 = 0x21, AASTORE = 0x53;
const POP = 0x57, DUP = 0x59, I2L = 0x85, IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1, GETSTATIC = 0xb2;
const INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, NEW = 0xbb, NEWARRAY = 0xbc, ANEWARRAY = 0xbd;
const CHECKCAST = 0xc0, T_INT = 10, ICONST_3 = 0x06, BIPUSH = 0x10, LRETURN = 0xad, PUTSTATIC = 0xb3;

const c = (k: Const): { c: Const } => ({ c: k });
const m = (o: string, n: string, d: string): { c: Const } => c(['method', o, n, d]);
const f = (o: string, n: string, d: string): { c: Const } => c(['field', o, n, d]);
const cls = (n: string): { c: Const } => c(['class', n]);
const str = (s: string): { c: Const } => c(['string', s]);
const method = (name: string, desc: string, code: AsmMethod['code'], access = 0x0009): AsmMethod => ({ name, desc, access, code, maxStack: 8, maxLocals: 6 });

const UNSAFE = 'sun/misc/Unsafe';
const OBJ = 'java/lang/Object';
const CLASS = 'java/lang/Class';
const LIB = 'z/BoundaryLib';
const DISC = 'x/BoundaryDisc';
const HIDDEN = 'y/BoundaryHidden';
const ACCESSOR = 'x/BoundaryAccessor';
const FORGED = 'java/lang/invoke/ZBoundaryForged';
const FIELD = 'java/lang/reflect/Field';
const POOL = 'sun/reflect/ConstantPool';
const LOOKUP = 'java/lang/invoke/MethodHandles$Lookup';
const MT = 'java/lang/invoke/MethodType';
const MH = 'java/lang/invoke/MethodHandle';
const GET_UNSAFE = m(UNSAFE, 'getUnsafe', `()L${UNSAFE};`);
const NEW_INTS = [ICONST_1, NEWARRAY, T_INT];
const SX_FIELD = [LDC_W, cls(LIB), LDC_W, str('sx'), INVOKEVIRTUAL, m(CLASS, 'getDeclaredField', `(Ljava/lang/String;)L${FIELD};`)];
const TYPE_OF = (box: string): AsmMethod['code'] => [GETSTATIC, f(box, 'TYPE', `L${CLASS};`)];
/** MethodHandles.lookup(), the caller's own. */
const OWN_LOOKUP = [INVOKESTATIC, m('java/lang/invoke/MethodHandles', 'lookup', `()L${LOOKUP};`)];
/** The caller's own lookup moved to `to` with Lookup.in (which keeps only public access when `to` is in another package). */
const LOOKUP_IN = (to: string): AsmMethod['code'] => [...OWN_LOOKUP, LDC_W, cls(to), INVOKEVIRTUAL, m(LOOKUP, 'in', `(L${CLASS};)L${LOOKUP};`)];
const FIND_VIRTUAL = [INVOKEVIRTUAL, m(LOOKUP, 'findVirtual', `(L${CLASS};Ljava/lang/String;L${MT};)L${MH};`)];
const METHOD_TYPE_N = [INVOKESTATIC, m(MT, 'methodType', `(L${CLASS};[L${CLASS};)L${MT};`)];
/** The parameter classes of Unsafe.getInt, (Object, long). */
const GET_INT_TYPES = [ICONST_2, ANEWARRAY, cls(CLASS), DUP, ICONST_0, LDC_W, cls(OBJ), AASTORE, DUP, ICONST_1, ...TYPE_OF('java/lang/Long'), AASTORE];
/** The parameter classes of Unsafe.putInt, (Object, long, int). */
const PUT_INT_TYPES = [
  ICONST_3, ANEWARRAY, cls(CLASS), DUP, ICONST_0, LDC_W, cls(OBJ), AASTORE, DUP, ICONST_1, ...TYPE_OF('java/lang/Long'), AASTORE,
  DUP, ICONST_2, ...TYPE_OF('java/lang/Integer'), AASTORE,
];
/** A handle to String.length, from the caller's own lookup. */
const LENGTH_HANDLE = [
  ...OWN_LOOKUP, LDC_W, cls('java/lang/String'), LDC_W, str('length'), ...TYPE_OF('java/lang/Integer'),
  INVOKESTATIC, m(MT, 'methodType', `(L${CLASS};)L${MT};`), ...FIND_VIRTUAL,
];
/** A handle's Unsafe.getInt called on the library's Unsafe and a new int[] at its first element. */
const CALL_GET_INT = [
  INVOKESTATIC, m(LIB, 'u', `()L${OBJ};`), ...NEW_INTS, INVOKESTATIC, m(LIB, 'intBase', '()J'),
  INVOKEVIRTUAL, m(MH, 'invoke', `(L${OBJ};L${OBJ};J)I`), IRETURN,
];

/** A library class: natives, an intrinsic and Unsafe's stores, each through a static method of no arguments. */
function libraryClass(): Uint8Array {
  return assembleClass(LIB, [
    { name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, m(OBJ, '<init>', '()V'), RETURN] },
    { name: 'nat', desc: '()Ljava/lang/String;', access: 0x0109 },
    { name: 'cont', desc: '()Ljava/lang/String;', access: 0x0109 },
    { name: 'arg', desc: '()V', access: 0x0109 },
    method('intr', '()Ljava/lang/String;', [ACONST_NULL, ARETURN]),
    method('f', '()Ljava/lang/Object;', [ACONST_NULL, ARETURN]),
    method('take', '(Ljava/lang/String;)V', [RETURN]),
    method('callNat', '()I', [INVOKESTATIC, m(LIB, 'nat', '()Ljava/lang/String;'), POP, ICONST_1, IRETURN]),
    method('callIntr', '()I', [INVOKESTATIC, m(LIB, 'intr', '()Ljava/lang/String;'), POP, ICONST_1, IRETURN]),
    method('callCont', '()I', [INVOKESTATIC, m(LIB, 'cont', '()Ljava/lang/String;'), POP, ICONST_1, IRETURN]),
    method('callArg', '()I', [INVOKESTATIC, m(LIB, 'arg', '()V'), ICONST_1, IRETURN]),
    method('u', '()Ljava/lang/Object;', [INVOKESTATIC, GET_UNSAFE, ARETURN]),
    method('intBase', '()J', [INVOKESTATIC, GET_UNSAFE, LDC_W, cls('[I'), INVOKEVIRTUAL, m(UNSAFE, 'arrayBaseOffset', `(L${CLASS};)I`), I2L, LRETURN]),
    // where this class's static int sx is, as Unsafe names it: its base and its offset
    method('sxBase', '()Ljava/lang/Object;', [INVOKESTATIC, GET_UNSAFE, ...SX_FIELD, INVOKEVIRTUAL, m(UNSAFE, 'staticFieldBase', `(L${FIELD};)L${OBJ};`), ARETURN]),
    method('sxOffset', '()J', [INVOKESTATIC, GET_UNSAFE, ...SX_FIELD, INVOKEVIRTUAL, m(UNSAFE, 'staticFieldOffset', `(L${FIELD};)J`), LRETURN]),
    // a ConstantPool whose pool is a String (put there by the native forgePool), and its size read
    { name: 'forgePool', desc: `(L${OBJ};)V`, access: 0x0109 },
    method('forgedPool', '()I', [
      NEW, cls(POOL), DUP, INVOKESPECIAL, m(POOL, '<init>', '()V'), DUP, INVOKESTATIC, m(LIB, 'forgePool', `(L${OBJ};)V`),
      INVOKEVIRTUAL, m(POOL, 'getSize', '()I'), IRETURN,
    ]),
    // Unsafe.putObject of an int[] into a String[]'s first element, and compareAndSwapObject of one for null
    method('putArr', '()I', [
      INVOKESTATIC, GET_UNSAFE, ASTORE_0, ICONST_2, ANEWARRAY, cls('java/lang/String'), ASTORE_1, ...NEW_INTS, ASTORE_2,
      ALOAD_0, ALOAD_1, ALOAD_0, LDC_W, cls('[Ljava/lang/String;'), INVOKEVIRTUAL, m(UNSAFE, 'arrayBaseOffset', `(L${CLASS};)I`), I2L, ALOAD_2,
      INVOKEVIRTUAL, m(UNSAFE, 'putObject', `(L${OBJ};JL${OBJ};)V`), ICONST_1, IRETURN,
    ]),
    method('casArr', '()I', [
      INVOKESTATIC, GET_UNSAFE, ASTORE_0, ICONST_2, ANEWARRAY, cls('java/lang/String'), ASTORE_1, ...NEW_INTS, ASTORE_2,
      ALOAD_0, ALOAD_1, ALOAD_0, LDC_W, cls('[Ljava/lang/String;'), INVOKEVIRTUAL, m(UNSAFE, 'arrayBaseOffset', `(L${CLASS};)I`), I2L, ACONST_NULL, ALOAD_2,
      INVOKEVIRTUAL, m(UNSAFE, 'compareAndSwapObject', `(L${OBJ};JL${OBJ};L${OBJ};)Z`), IRETURN,
    ]),
    // Unsafe.putObject of an int[] into this class's String field s
    method('putField', '()I', [
      INVOKESTATIC, GET_UNSAFE, ASTORE_0, NEW, cls(LIB), DUP, INVOKESPECIAL, m(LIB, '<init>', '()V'), ASTORE_1, ...NEW_INTS, ASTORE_2,
      ALOAD_0, LDC_W, cls(LIB), LDC_W, str('s'), INVOKEVIRTUAL, m(CLASS, 'getDeclaredField', '(Ljava/lang/String;)Ljava/lang/reflect/Field;'),
      INVOKEVIRTUAL, m(UNSAFE, 'objectFieldOffset', '(Ljava/lang/reflect/Field;)J'), LSTORE_3,
      ALOAD_0, ALOAD_1, LLOAD_3, ALOAD_2, INVOKEVIRTUAL, m(UNSAFE, 'putObject', `(L${OBJ};JL${OBJ};)V`), ICONST_1, IRETURN,
    ]),
  ], [['sx', 'I']], OBJ, { instanceFields: [['s', 'Ljava/lang/String;']] });
}

/** A disc's class (defined by a class loader of its own) reaching Unsafe.getInt three ways, with Unsafe from the library. */
function discClass(): Uint8Array {
  const unsafe = [INVOKESTATIC, m(LIB, 'u', `()L${OBJ};`), CHECKCAST, cls(UNSAFE)];
  const getIntTypes = [ICONST_2, ANEWARRAY, cls(CLASS), DUP, ICONST_0, LDC_W, cls(OBJ), AASTORE, DUP, ICONST_1, GETSTATIC, f('java/lang/Long', 'TYPE', `L${CLASS};`), AASTORE];
  return assembleClass(DISC, [
    method('direct', '()I', [...unsafe, ...NEW_INTS, INVOKESTATIC, m(LIB, 'intBase', '()J'), INVOKEVIRTUAL, m(UNSAFE, 'getInt', `(L${OBJ};J)I`), IRETURN]),
    method('reflect', '()I', [
      LDC_W, cls(UNSAFE), LDC_W, str('getInt'), ...getIntTypes, INVOKEVIRTUAL, m(CLASS, 'getMethod', `(Ljava/lang/String;[L${CLASS};)Ljava/lang/reflect/Method;`),
      ...unsafe, ICONST_2, ANEWARRAY, cls(OBJ), DUP, ICONST_0, ...NEW_INTS, AASTORE, DUP, ICONST_1,
      INVOKESTATIC, m(LIB, 'intBase', '()J'), INVOKESTATIC, m('java/lang/Long', 'valueOf', '(J)Ljava/lang/Long;'), AASTORE,
      INVOKEVIRTUAL, m('java/lang/reflect/Method', 'invoke', `(L${OBJ};[L${OBJ};)L${OBJ};`),
      CHECKCAST, cls('java/lang/Integer'), INVOKEVIRTUAL, m('java/lang/Integer', 'intValue', '()I'), IRETURN,
    ]),
    // a bootstrap method's static argument naming a class it cannot access, and a method handle constant of a member
    // of that class: each resolved as ldc of the class would be
    // a ConstantPool of its own, whose pool is null: what its natives read through
    method('pool', '()I', [
      NEW, cls('sun/reflect/ConstantPool'), DUP, INVOKESPECIAL, m('sun/reflect/ConstantPool', '<init>', '()V'),
      INVOKEVIRTUAL, m('sun/reflect/ConstantPool', 'getSize', '()I'), IRETURN,
    ]),
    method('bsmArg', '()I', [0xba, c(['indy', 0, 'get', `()L${CLASS};`]), 0, 0, POP, ICONST_1, IRETURN]),
    method('mhConst', '()I', [LDC_W, c(['mhandle', 6, ['method', HIDDEN, 'h', '()V']]), POP, ICONST_1, IRETURN]),
    method('bsm', `(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;L${CLASS};)Ljava/lang/invoke/CallSite;`, [
      NEW, cls('java/lang/invoke/ConstantCallSite'), DUP, LDC_W, cls(CLASS), 0x2d,
      INVOKESTATIC, m('java/lang/invoke/MethodHandles', 'constant', `(L${CLASS};L${OBJ};)Ljava/lang/invoke/MethodHandle;`),
      INVOKESPECIAL, m('java/lang/invoke/ConstantCallSite', '<init>', '(Ljava/lang/invoke/MethodHandle;)V'), ARETURN,
    ]),
    method('handle', '()I', [
      INVOKESTATIC, m('java/lang/invoke/MethodHandles', 'lookup', '()Ljava/lang/invoke/MethodHandles$Lookup;'),
      LDC_W, cls(UNSAFE), LDC_W, str('getInt'),
      GETSTATIC, f('java/lang/Integer', 'TYPE', `L${CLASS};`), ...getIntTypes,
      INVOKESTATIC, m('java/lang/invoke/MethodType', 'methodType', `(L${CLASS};[L${CLASS};)Ljava/lang/invoke/MethodType;`),
      INVOKEVIRTUAL, m('java/lang/invoke/MethodHandles$Lookup', 'findVirtual', `(L${CLASS};Ljava/lang/String;Ljava/lang/invoke/MethodType;)Ljava/lang/invoke/MethodHandle;`),
      POP, ICONST_1, IRETURN,
    ]),
    // a disc's own use of method handles, which HotSpot accepts: String.length looked up and called exactly and with
    // invokeWithArguments, and a getter and a setter of its own static int fx (whose lambda forms call Unsafe)
    method('lenExact', '()I', [...LENGTH_HANDLE, LDC_W, str('abcd'), INVOKEVIRTUAL, m(MH, 'invokeExact', '(Ljava/lang/String;)I'), IRETURN]),
    method('lenArgs', '()I', [
      ...LENGTH_HANDLE, ICONST_1, ANEWARRAY, cls(OBJ), DUP, ICONST_0, LDC_W, str('abcd'), AASTORE,
      INVOKEVIRTUAL, m(MH, 'invokeWithArguments', `([L${OBJ};)L${OBJ};`),
      CHECKCAST, cls('java/lang/Integer'), INVOKEVIRTUAL, m('java/lang/Integer', 'intValue', '()I'), IRETURN,
    ]),
    method('staticGet', '()I', [
      BIPUSH, 5, PUTSTATIC, f(DISC, 'fx', 'I'),
      ...OWN_LOOKUP, LDC_W, cls(DISC), LDC_W, str('fx'), ...TYPE_OF('java/lang/Integer'),
      INVOKEVIRTUAL, m(LOOKUP, 'findStaticGetter', `(L${CLASS};Ljava/lang/String;L${CLASS};)L${MH};`),
      INVOKEVIRTUAL, m(MH, 'invokeExact', '()I'), IRETURN,
    ]),
    method('staticSet', '()I', [
      ...OWN_LOOKUP, LDC_W, cls(DISC), LDC_W, str('fx'), ...TYPE_OF('java/lang/Integer'),
      INVOKEVIRTUAL, m(LOOKUP, 'findStaticSetter', `(L${CLASS};Ljava/lang/String;L${CLASS};)L${MH};`),
      BIPUSH, 7, INVOKEVIRTUAL, m(MH, 'invokeExact', '(I)V'), GETSTATIC, f(DISC, 'fx', 'I'), IRETURN,
    ]),
    // Unsafe.getInt looked up with a lookup moved by Lookup.in to Unsafe itself, and to another class of sun.misc
    method('inUnsafe', '()I', [
      ...LOOKUP_IN(UNSAFE), LDC_W, cls(UNSAFE), LDC_W, str('getInt'), ...TYPE_OF('java/lang/Integer'), ...GET_INT_TYPES, ...METHOD_TYPE_N,
      ...FIND_VIRTUAL, ...CALL_GET_INT,
    ]),
    method('inMisc', '()I', [
      ...LOOKUP_IN('sun/misc/VM'), LDC_W, cls(UNSAFE), LDC_W, str('getInt'), ...TYPE_OF('java/lang/Integer'), ...GET_INT_TYPES, ...METHOD_TYPE_N,
      ...FIND_VIRTUAL, ...CALL_GET_INT,
    ]),
    // Unsafe.putInt the same way, of 7 into the library's static int sx at its static base, then sx read back
    method('inUnsafePut', '()I', [
      ...LOOKUP_IN(UNSAFE), LDC_W, cls(UNSAFE), LDC_W, str('putInt'), ...TYPE_OF('java/lang/Void'), ...PUT_INT_TYPES, ...METHOD_TYPE_N,
      ...FIND_VIRTUAL,
      INVOKESTATIC, m(LIB, 'u', `()L${OBJ};`), INVOKESTATIC, m(LIB, 'sxBase', `()L${OBJ};`), INVOKESTATIC, m(LIB, 'sxOffset', '()J'), BIPUSH, 7,
      INVOKEVIRTUAL, m(MH, 'invoke', `(L${OBJ};L${OBJ};JI)V`), GETSTATIC, f(LIB, 'sx', 'I'), IRETURN,
    ]),
    // Unsafe.getInt as a reflective Method, made a handle by Lookup.unreflect
    method('unreflect', '()I', [
      ...OWN_LOOKUP, LDC_W, cls(UNSAFE), LDC_W, str('getInt'), ...GET_INT_TYPES,
      INVOKEVIRTUAL, m(CLASS, 'getMethod', `(Ljava/lang/String;[L${CLASS};)Ljava/lang/reflect/Method;`),
      INVOKEVIRTUAL, m(LOOKUP, 'unreflect', `(Ljava/lang/reflect/Method;)L${MH};`), ...CALL_GET_INT,
    ]),
  ], [['fx', 'I']], OBJ, {
    bootstrapMethods: [{
      ref: ['mhandle', 6, ['method', DISC, 'bsm', `(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;L${CLASS};)Ljava/lang/invoke/CallSite;`]],
      args: [['class', HIDDEN]],
    }],
  });
}

/**
 * A class of java.lang.invoke that is not the class library's (defined into the bootstrap loader as Unsafe.defineClass
 * would, which `count` and `off` allow), calling invokeBasic and linkToStatic from its bytecode, each on a null.
 */
const forgedClass = (): Uint8Array =>
  assembleClass(FORGED, [
    method('basic', '()I', [ACONST_NULL, INVOKEVIRTUAL, m(MH, 'invokeBasic', '()I'), IRETURN]),
    method('link', '()I', [ACONST_NULL, INVOKESTATIC, m(MH, 'linkToStatic', '(Ljava/lang/invoke/MemberName;)I'), IRETURN]),
  ]);

/** A disc's class extending sun.reflect.MethodAccessorImpl, whose frames reflection's caller walk passes over, calling Unsafe.getInt. */
const accessorClass = (): Uint8Array =>
  assembleClass(ACCESSOR, [
    method('direct', '()I', [
      INVOKESTATIC, m(LIB, 'u', `()L${OBJ};`), CHECKCAST, cls(UNSAFE), ...NEW_INTS, INVOKESTATIC, m(LIB, 'intBase', '()J'),
      INVOKEVIRTUAL, m(UNSAFE, 'getInt', `(L${OBJ};J)I`), IRETURN,
    ]),
  ], [], 'sun/reflect/MethodAccessorImpl', { access: 0x0421 });

/** A class of another package the disc's class may not name: package-private, in the same loader. */
const hiddenClass = (): Uint8Array => assembleClass(HIDDEN, [method('h', '()V', [RETURN])], [], OBJ, { access: 0x0020 });

interface Outcome {
  readonly outcome: string;
  readonly reasons: ReadonlyMap<string, number>;
}

/**
 * A JVM in `mode` with `verify`, the library class and its natives in place; `entry` of `main` called (the disc's
 * class in a class loader of its own when `main` is it).
 */
async function run(mode: 'typescript' | 'loop', verify: VerifyMode, main: string, entry: string): Promise<Outcome> {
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
    // what each answers: an int[] where a String is declared
    const wrong = (j: Jvm): JValue => j.heap.newArray(j.loader.arrayOf(j.loader.primitive('I')), 1);
    const own = (key: string) => jvm.loader.loadBoot(LIB)!.methods.get(key)!;
    jvm.natives.register({
      [`${LIB}.nat()Ljava/lang/String;`]: (ctx: { jvm: Jvm }) => wrong(ctx.jvm),
      [`${LIB}.cont()Ljava/lang/String;`]: (ctx: { jvm: Jvm }) => new Invoke(own('f()Ljava/lang/Object;'), [], () => wrong(ctx.jvm)),
      [`${LIB}.arg()V`]: (ctx: { jvm: Jvm }) => new Invoke(own('take(Ljava/lang/String;)V'), [wrong(ctx.jvm)], () => undefined),
      // reflection filters ConstantPool's field out, so its pool is set from here
      [`${LIB}.forgePool(L${OBJ};)V`]: (ctx: { jvm: Jvm }, pool: JValue) =>
        ctx.jvm.setField(pool as never, 'constantPoolOop', `L${OBJ};`, ctx.jvm.heap.newString('pool') as never),
    } as never);
    jvm.natives.intrinsify({ [`${LIB}.intr()Ljava/lang/String;`]: (j: Jvm) => wrong(j) } as never);
    jvm.loader.defineLibraryClass(LIB, libraryClass());
    const outcome = await runOnThread(jvm, (t) => {
      if (main === LIB) return callWithDefaults(jvm, t, jvm.loader.loadBoot(LIB)!, entry);
      if (main === FORGED) return javaErrors(() => callWithDefaults(jvm, t, jvm.loader.define(FORGED, forgedClass(), null, null), entry));
      return newClassLoader(jvm, null, (l): NativeResult =>
        javaErrors(() => {
          if (main === ACCESSOR) return callWithDefaults(jvm, t, jvm.loader.define(ACCESSOR, accessorClass(), l, null), entry);
          jvm.loader.define(HIDDEN, hiddenClass(), l, null);
          jvm.loader.define(DISC, discClass(), l, null);
          return callWithDefaults(jvm, t, jvm.loader.findLoaded(l, DISC)!, entry);
        }),
      );
    });
    return { outcome, reasons: jvm.verifyStats().byReason };
  } finally {
    jvm.dispose();
  }
}

interface Case {
  readonly name: string;
  readonly main: string;
  readonly entry: string;
  /** The refusal counted, kind:reason. */
  readonly reason: string;
  /** What the call answers under `on`. */
  readonly on: string;
  /** What it answers under `count` and `off` (as before the checks). */
  readonly count: string;
}

/** An outcome with a fatal error's text left out (no case expects one: a fatal error fails it by kind). */
const kindOf = (outcome: string): string => (outcome.startsWith('fatal:') ? 'fatal' : outcome);

const CASES: readonly Case[] = [
  { name: 'a native\'s result of another class', main: LIB, entry: 'callNat', reason: 'verify:wrong-return', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'an intrinsic\'s result of another class', main: LIB, entry: 'callIntr', reason: 'verify:wrong-return', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'a continuation\'s result of another class', main: LIB, entry: 'callCont', reason: 'verify:wrong-return', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'an Invoke\'s argument of another class', main: LIB, entry: 'callArg', reason: 'verify:wrong-argument', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'Unsafe.putObject of another class into an array', main: LIB, entry: 'putArr', reason: 'verify:unsafe-store-class', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'Unsafe.compareAndSwapObject of another class into an array', main: LIB, entry: 'casArr', reason: 'verify:unsafe-store-class', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'Unsafe.putObject of another class into a field', main: LIB, entry: 'putField', reason: 'verify:unsafe-store-class', on: 'java.lang.VerifyError', count: 'ok 1' },
  { name: 'Unsafe.getInt called by a disc\'s class', main: DISC, entry: 'direct', reason: 'access:unsafe-caller', on: 'java.lang.IllegalAccessError', count: 'ok 0' },
  { name: 'Unsafe.getInt through Method.invoke from a disc\'s class', main: DISC, entry: 'reflect', reason: 'access:unsafe-caller', on: 'java.lang.reflect.InvocationTargetException', count: 'ok 0' },
  { name: 'Unsafe.getInt looked up as a method handle by a disc\'s class', main: DISC, entry: 'handle', reason: 'access:unsafe-member', on: 'java.lang.IllegalAccessException', count: 'ok 1' },
  { name: 'Unsafe.getInt looked up by a disc\'s class with Lookup.in(Unsafe)', main: DISC, entry: 'inUnsafe', reason: 'access:unsafe-member', on: 'java.lang.IllegalAccessException', count: 'ok 0' },
  { name: 'Unsafe.getInt looked up by a disc\'s class with Lookup.in to another class of sun.misc', main: DISC, entry: 'inMisc', reason: 'access:unsafe-member', on: 'java.lang.IllegalAccessException', count: 'ok 0' },
  { name: 'Unsafe.putInt at a static base, looked up by a disc\'s class with Lookup.in(Unsafe)', main: DISC, entry: 'inUnsafePut', reason: 'access:unsafe-member', on: 'java.lang.IllegalAccessException', count: 'ok 7' },
  { name: 'Unsafe.getInt made a handle by a disc\'s class with Lookup.unreflect', main: DISC, entry: 'unreflect', reason: 'access:unsafe-member', on: 'java.lang.IllegalAccessError', count: 'ok 0' },
  { name: 'a ConstantPool whose pool is no Class', main: LIB, entry: 'forgedPool', reason: 'verify:wrong-argument', on: 'java.lang.VerifyError', count: 'java.lang.IllegalArgumentException' },
  { name: 'a bootstrap argument naming a class the caller cannot access', main: DISC, entry: 'bsmArg', reason: 'access:class-not-accessible', on: 'java.lang.IllegalAccessError', count: 'ok 1' },
  // the class library's own lookup refuses this one too, whatever the switch: the resolution before it now counts it
  { name: 'a method handle constant of a member of a class the caller cannot access', main: DISC, entry: 'mhConst', reason: 'access:class-not-accessible', on: 'java.lang.IllegalAccessError', count: 'java.lang.IllegalAccessError' },
];

describe.each(['typescript', 'loop'] as const)('what the verifier cannot see, in %s', (mode) => {
  for (const k of CASES) {
    it(`${k.name}: ${k.on} under on, counted under count`, async () => {
      const on = await run(mode, 'on', k.main, k.entry);
      expect(on.outcome).toBe(k.on);
      expect(on.reasons.get(k.reason)).toBe(1);
      const count = await run(mode, 'count', k.main, k.entry);
      expect(kindOf(count.outcome)).toBe(k.count);
      expect(count.reasons.get(k.reason)).toBe(1);
      const off = await run(mode, 'off', k.main, k.entry);
      expect(kindOf(off.outcome)).toBe(k.count);
      expect(off.reasons.size).toBe(0);
    }, 60_000);
  }

  // what HotSpot accepts runs in every mode, nothing counted: the calls a lambda form makes for a handle already
  // resolved are the class library's own
  it.each([
    ['lenExact', 'ok 4'],
    ['lenArgs', 'ok 4'],
    ['staticGet', 'ok 5'],
    ['staticSet', 'ok 7'],
  ])('a disc\'s own method handle (%s) gives its value under on, count and off', async (entry, want) => {
    for (const verify of ['on', 'count', 'off'] as const) {
      const r = await run(mode, verify, DISC, entry);
      expect(r.outcome, `${entry} under ${verify}`).toBe(want);
      expect([...r.reasons], `${entry} under ${verify}`).toEqual([]);
    }
  }, 60_000);

  // resolution refuses invokeBasic and linkTo* to a class that is not the class library's, in every mode, before any
  // caller test: they are package-private in java.lang.invoke, and only the library's classes there may name them
  it.each(['basic', 'link'])('a java.lang.invoke class not the library\'s cannot call the handle internals (%s)', async (entry) => {
    for (const verify of ['on', 'count', 'off'] as const) {
      const r = await run(mode, verify, FORGED, entry);
      expect(r.outcome, `${entry} under ${verify}`).toBe('java.lang.IllegalAccessError');
      expect([...r.reasons], `${entry} under ${verify}`).toEqual([]);
    }
  }, 60_000);

  it('an Invoke\'s argument that is no reference at all where a reference is declared is refused as one of another class', async () => {
    for (const verify of ['on', 'count'] as const) {
      const jvm = jvmInMode(mode, { bootJars: LIBRARY, nowMs: () => 0, setTimer: () => () => {}, stdout: () => {}, stderr: () => {}, heapBytes: { initial: 32 << 20, max: 96 << 20 }, verify });
      try {
        await jvm.boot();
        jvm.loader.defineLibraryClass(LIB, libraryClass());
        const take = jvm.loader.loadBoot(LIB)!.methods.get('take(Ljava/lang/String;)V')!;
        const wrong = wrongArgument(jvm, take, [5n as never]);
        if (verify === 'on') expect(wrong).toMatch(/given a bigint, which is no object as its argument 0/);
        else expect(wrong).toBeNull();
        expect(jvm.verifyStats().byReason.get('verify:wrong-argument'), verify).toBe(1);
      } finally {
        jvm.dispose();
      }
    }
  }, 60_000);

  it('a ConstantPool whose pool is null throws NullPointerException in every mode, nothing counted', async () => {
    for (const verify of ['on', 'count', 'off'] as const) {
      const r = await run(mode, verify, DISC, 'pool');
      expect(r.outcome, verify).toBe('java.lang.NullPointerException');
      expect([...r.reasons], verify).toEqual([]);
    }
  }, 60_000);

  it('a disc\'s class extending MethodAccessorImpl that calls Unsafe is counted under count as on refuses it', async () => {
    const on = await run(mode, 'on', ACCESSOR, 'direct');
    expect(on.outcome).toBe('java.lang.IllegalAccessError');
    const count = await run(mode, 'count', ACCESSOR, 'direct');
    expect(count.outcome).toBe('ok 0');
    expect(count.reasons.get('access:superclass-not-accessible')).toBe(1);
    expect(count.reasons.get('access:unsafe-caller')).toBe(1);
    const off = await run(mode, 'off', ACCESSOR, 'direct');
    expect(off.outcome).toBe('ok 0');
    expect(off.reasons.size).toBe(0);
  }, 60_000);
});

const SM_PROBE = 'org/videolan/ZSecurityProbe';
const RF = 'sun/reflect/ReflectionFactory';
const RF_PROBE = 'x/ReflectionFactoryProbe';

/** The class library's side: libbluray's security manager installed, a protection domain with no permissions, ReflectionFactory's Class. */
function securityProbe(): Uint8Array {
  const PD = 'java/security/ProtectionDomain', CS = 'java/security/CodeSource';
  return assembleClass(SM_PROBE, [
    method('install', '()V', [
      NEW, cls('org/videolan/BDJSecurityManager'), DUP, LDC_W, str('/disc'), LDC_W, str('/persistent'), LDC_W, str('/buda'), 0x10, 8,
      INVOKESPECIAL, m('org/videolan/BDJSecurityManager', '<init>', '(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;I)V'),
      INVOKESTATIC, m('java/lang/System', 'setSecurityManager', '(Ljava/lang/SecurityManager;)V'), RETURN,
    ]),
    method('domain', `()L${PD};`, [
      NEW, cls(PD), DUP, NEW, cls(CS), DUP, ACONST_NULL, CHECKCAST, cls('java/net/URL'), ACONST_NULL, CHECKCAST, cls('[Ljava/security/cert/Certificate;'),
      INVOKESPECIAL, m(CS, '<init>', '(Ljava/net/URL;[Ljava/security/cert/Certificate;)V'),
      NEW, cls('java/security/Permissions'), DUP, INVOKESPECIAL, m('java/security/Permissions', '<init>', '()V'),
      INVOKESPECIAL, m(PD, '<init>', `(L${CS};Ljava/security/PermissionCollection;)V`), ARETURN,
    ]),
    method('factoryClass', `()L${CLASS};`, [LDC_W, cls(RF), ARETURN]),
  ]);
}

/** A disc's class reaching ReflectionFactory three ways: by name in its code, by Class.forName, and by reflection on its Class. */
function reflectionFactoryProbe(): Uint8Array {
  return assembleClass(RF_PROBE, [
    method('direct', '()I', [INVOKESTATIC, m(RF, 'getReflectionFactory', `()L${RF};`), POP, ICONST_1, IRETURN]),
    // the Class by name (libbluray's package rules let a disc have it), then getReflectionFactory through Method.invoke
    method('forName', '()I', [
      LDC_W, str('sun.reflect.ReflectionFactory'), INVOKESTATIC, m(CLASS, 'forName', `(Ljava/lang/String;)L${CLASS};`),
      LDC_W, str('getReflectionFactory'), ICONST_0, ANEWARRAY, cls(CLASS),
      INVOKEVIRTUAL, m(CLASS, 'getMethod', `(Ljava/lang/String;[L${CLASS};)Ljava/lang/reflect/Method;`),
      ACONST_NULL, ICONST_0, ANEWARRAY, cls(OBJ), INVOKEVIRTUAL, m('java/lang/reflect/Method', 'invoke', `(L${OBJ};[L${OBJ};)L${OBJ};`), POP, ICONST_1, IRETURN,
    ]),
    method('reflect', '()I', [
      INVOKESTATIC, m(SM_PROBE, 'factoryClass', `()L${CLASS};`), LDC_W, str('getReflectionFactory'), ICONST_0, ANEWARRAY, cls(CLASS),
      INVOKEVIRTUAL, m(CLASS, 'getMethod', `(Ljava/lang/String;[L${CLASS};)Ljava/lang/reflect/Method;`),
      ACONST_NULL, ICONST_0, ANEWARRAY, cls(OBJ), INVOKEVIRTUAL, m('java/lang/reflect/Method', 'invoke', `(L${OBJ};[L${OBJ};)L${OBJ};`), POP, ICONST_1, IRETURN,
    ]),
  ]);
}

/**
 * What each way answers: getReflectionFactory's own permission check, which libbluray's security manager denies a
 * disc; and, by reflection, an earlier failure: listing ReflectionFactory's methods needs java.io.OptionalDataException,
 * which the class library leaves out, so the method cannot even be found.
 */
const WANT: Record<string, readonly [string, string]> = {
  direct: ['java.security.AccessControlException', 'access denied ("java.lang.RuntimePermission" "reflectionFactoryAccess")'],
  forName: ['java.lang.NoClassDefFoundError', 'java/io/OptionalDataException'],
  reflect: ['java.lang.NoClassDefFoundError', 'java/io/OptionalDataException'],
};

describe.each(['typescript', 'loop'] as const)('ReflectionFactory under libbluray\'s security manager, in %s', (mode) => {
  it.each(['direct', 'forName', 'reflect'])('a disc\'s class cannot reach it (%s), under on and count', async (entry) => {
    for (const verify of ['on', 'count'] as const) {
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
        // libbluray's log, which its security manager writes a denial to (the runtime binds it to its host)
        jvm.natives.register({ 'org/videolan/Logger.logN(ZLjava/lang/String;ILjava/lang/String;)V': () => undefined } as never);
        jvm.loader.defineLibraryClass(SM_PROBE, securityProbe());
        // the domain is kept in a JS variable across scheduler runs: held for the test
        const kept = keepAlive(jvm);
        const domain = kept.keep((await jvm.callStatic(SM_PROBE, 'domain', '()Ljava/security/ProtectionDomain;')) as number);
        await jvm.callStatic(SM_PROBE, 'install', '()V');
        let detail = '';
        const outcome = await runOnThread(jvm, (t) =>
          andThen(newClassLoader(jvm, null, (l): NativeResult =>
            javaErrors(() => {
              jvm.loader.define(RF_PROBE, reflectionFactoryProbe(), l, domain as never);
              return callWithDefaults(jvm, t, jvm.loader.findLoaded(l, RF_PROBE)!, entry);
            }),
          ), (v) => v, (e) => {
            const d = jvm.getField(e, 'detailMessage', 'Ljava/lang/String;');
            detail = d === null ? '' : jvm.heap.jsString(d as never);
            return new ThrowResult(e);
          }),
        );

        const want = WANT[entry]!;
        expect(outcome, `${entry} under ${verify}`).toBe(want[0]);
        expect(detail, `${entry} under ${verify}`).toBe(want[1]);
        kept.release();
      } finally {
        jvm.dispose();
      }
    }
  }, 120_000);
});
