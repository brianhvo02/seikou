/*
 * Original code for Seikou: the loading constraints (JVM Specification, Java SE 8, §5.3.4;
 * docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.4 and 7.5), as a table and in a JVM, in the
 * TypeScript interpreter and on the C loop. Under `on` a violation throws LinkageError and is counted; under `count`
 * it is counted and the program comes to what it comes to under `off`; under `off` nothing is counted. Written from
 * the Java Virtual Machine Specification only.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LoadingConstraints, descriptorNames, type BootAnswer } from './constraints';
import type { Jvm, JvmOptions, Refusal, VerifyMode } from './jvm';
import { Invoke, andThen, type NativeResult } from './interpreter';
import type { JClass } from './loader';
import { JavaThrowable, type JObject } from './values';
import { classIdsInUse, collectNow } from './store';
import { Vfs } from './vfs';
import { ZipArchive } from './zip';
import { assembleClass, storedZip } from '../../../../tests/helpers/jvm-asm';
import type { AsmMethod, Const } from '../../../../tests/helpers/jvm-asm';
import { callWithDefaults, javaErrors, jvmInMode, newClassLoader, runOnThread, type KernelMode } from '../../../../tests/helpers/bdj-modes';

describe('LoadingConstraints, the table', () => {
  const L1 = 8 as JObject, L2 = 16 as JObject, L3 = 24 as JObject;
  const A: object = { a: 1 }, B: object = { b: 2 }, BOOT: object = { boot: 3 };
  /** A table over `loaded` (per loader, name to class) and a bootstrap loader that has `Boot` and can never load `Gone`. */
  const table = (loaded: Map<JObject, Map<string, object>> = new Map()): LoadingConstraints =>
    new LoadingConstraints(
      (l, n) => loaded.get(l)?.get(n) ?? null,
      (n): BootAnswer => (n === 'p/Boot' ? BOOT : n === 'p/Gone' ? 'none' : null),
    );

  it('names the classes of a descriptor, an array\'s element class\'s included', () => {
    expect(descriptorNames('(I[Lp/A;JLp/B;[[I)Lp/C;')).toEqual(['p/A', 'p/B', 'p/C']);
    expect(descriptorNames('Lp/A;')).toEqual(['p/A']);
    expect(descriptorNames('(IJ)V')).toEqual([]);
  });

  it('refuses two loaders that already give a name two classes, and records nothing then', () => {
    const t = table(new Map([[L1, new Map([['p/S', A]])], [L2, new Map([['p/S', B]])]]));
    expect(t.record('p/S', L1, L2)).toMatch(/not the same class/);
    expect(t.size).toBe(0);
  });

  it('checks a loader that gives the name a class after the constraint, at that definition', () => {
    const t = table();
    expect(t.record('p/S', L1, L2)).toBeNull();
    expect(t.defined('p/S', L1, A)).toBeNull();
    expect(t.defined('p/S', L2, B)).toMatch(/not the same class/);
    expect(t.defined('p/S', L2, A)).toBeNull();
    // a class about to be defined is a new class: refused where the set gives the name one already
    expect(t.defined('p/S', L2, null)).toMatch(/not the same class/);
    expect(t.defined('p/Other', L2, B)).toBeNull();
  });

  it('closes the constraints under transitivity', () => {
    const t = table();
    expect(t.record('p/S', L1, L2)).toBeNull();
    expect(t.record('p/S', L2, L3)).toBeNull();
    expect(t.defined('p/S', L3, A)).toBeNull();
    expect(t.defined('p/S', L1, B)).toMatch(/not the same class/);
  });

  it('asks the bootstrap loader when it joins, and refuses any class where it can never load the name', () => {
    const t = table(new Map([[L1, new Map([['p/Boot', A], ['p/Gone', A]])]]));
    expect(t.record('p/Boot', L1, null)).toMatch(/not the same class/);
    expect(t.record('p/Boot', L2, null)).toBeNull();
    expect(t.defined('p/Boot', L2, BOOT)).toBeNull();
    expect(t.record('p/Gone', L1, null)).toMatch(/class library cannot load/);
    expect(t.record('p/Gone', L2, null)).toBeNull();
    expect(t.defined('p/Gone', L2, B)).toMatch(/class library cannot load/);
    // and through another loader linked to it
    expect(t.record('p/Gone', L3, L2)).toBeNull();
    expect(t.defined('p/Gone', L3, null)).toMatch(/class library cannot load/);
  });

  it('records a batch all or none, and a class about to be defined with it', () => {
    const t = table(new Map([[L2, new Map([['p/T', B]])]]));
    expect(t.recordAll([['p/S', L1, L2], ['p/T', L1, L3], ['p/T', L3, L2]], { name: 'p/T', loader: L1 })).toMatch(/not the same class/);
    expect(t.size).toBe(0);
    expect(t.recordAll([['p/S', L1, L2], ['p/T', L1, L3]], { name: 'p/T', loader: L1 })).toBeNull();
    expect(t.size).toBe(4);
    expect([...t.loaders()].sort((a, b) => a - b)).toEqual([L1, L2, L3]);
  });

  it('records nothing between a loader and itself', () => {
    const t = table();
    expect(t.record('p/S', L1, L1)).toBeNull();
    expect(t.size).toBe(0);
  });
});

const file = (rel: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
const RT = file('../../../bdj-classlib/rt-bdj.jar');
const LIBRARY = [file('../../../bdj-classlib/libbluray-j2se.jar'), file('../../../bdj-classlib/libbluray-awt-j2se.jar'), RT];

const ICONST_1 = 0x04, BIPUSH = 0x10, LDC_W = 0x13, IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1;
const ICONST_0 = 0x03, ALOAD_0 = 0x2a, ALOAD_1 = 0x2b, ALOAD_2 = 0x2c, ASTORE_2 = 0x4d, ACONST_NULL = 0x01, POP = 0x57, DUP = 0x59, IFNULL = 0xc6;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, PUTFIELD = 0xb5, GETFIELD = 0xb4, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, INVOKEINTERFACE = 0xb9, NEW = 0xbb;
const ACC_PUBLIC = 0x0001;

const c = (k: Const): { c: Const } => ({ c: k });
const m = (owner: string, name: string, desc: string): { c: Const } => c(['method', owner, name, desc]);
const f = (owner: string, name: string, desc: string): { c: Const } => c(['field', owner, name, desc]);
const init = (superName = 'java/lang/Object'): AsmMethod => ({ name: '<init>', desc: '()V', access: ACC_PUBLIC, code: [ALOAD_0, INVOKESPECIAL, m(superName, '<init>', '()V'), RETURN] });
const returns = (n: number): AsmMethod['code'] => [BIPUSH, n, IRETURN];
const one = (name: string, methods: AsmMethod[] = [{ name: 'x', desc: '()I', code: returns(1) }], superName?: string, interfaces?: string[]): Uint8Array =>
  assembleClass(name, methods, [], superName, interfaces ? { interfaces } : {});

/*
 * The class library's side, in the boot jars: zz/C's members name zz/Shared, which the jars hold; zz/Lib's name
 * zz/Gone, which they lack, and zz/Broken, which they hold over a superclass they lack (so the bootstrap loader can
 * never load either); zz/Base and zz/LibBase have instance methods to override, zz/Maker an interface method to
 * implement; zz/Deleg is a class loader that asks another loader for every class it has not defined.
 */
const SHARED = one('zz/Shared');
const C = assembleClass('zz/C', [
  { name: 'take', desc: '(Lzz/Shared;)I', code: returns(1) },
  { name: 'give', desc: '()Lzz/Shared;', code: [ACONST_NULL, ARETURN] },
], [['s', 'Lzz/Shared;']]);
const BASE = assembleClass('zz/Base', [init(), { name: 'take', desc: '(Lzz/Shared;)I', access: ACC_PUBLIC, code: returns(1) }]);
const LIB = assembleClass('zz/Lib', [
  { name: 'take', desc: '(Lzz/Gone;)I', code: returns(1) },
  { name: 'give', desc: '()Lzz/Gone;', code: [ACONST_NULL, ARETURN] },
  { name: 'takeBroken', desc: '(Lzz/Broken;)I', code: returns(1) },
], [['f', 'Lzz/Gone;']]);
const LIB_BASE = assembleClass('zz/LibBase', [init(), { name: 'make', desc: '()Lzz/Gone;', access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }]);
const MAKER = assembleClass('zz/Maker', [{ name: 'make', desc: '()Lzz/Gone;', access: 0x0401 }], [], 'java/lang/Object', { access: 0x0601 });
const BROKEN = one('zz/Broken', undefined, 'zz/Nowhere');
const CL = 'java/lang/ClassLoader';
const DELEG = assembleClass('zz/Deleg', [
  {
    name: '<init>', desc: `(L${CL};)V`, access: ACC_PUBLIC,
    code: [ALOAD_0, ACONST_NULL, INVOKESPECIAL, m(CL, '<init>', `(L${CL};)V`), ALOAD_0, ALOAD_1, PUTFIELD, f('zz/Deleg', 'other', `L${CL};`), RETURN],
  },
  {
    name: 'loadClass', desc: '(Ljava/lang/String;)Ljava/lang/Class;', access: ACC_PUBLIC,
    code: [ALOAD_0, GETFIELD, f('zz/Deleg', 'other', `L${CL};`), ALOAD_1, INVOKEVIRTUAL, m(CL, 'loadClass', '(Ljava/lang/String;)Ljava/lang/Class;'), ARETURN],
  },
], [], CL, { instanceFields: [['other', `L${CL};`]] });
/** 7 when the reference on the stack is not null, else 0. */
const NON_NULL_7 = [IFNULL, 0, 6, BIPUSH, 7, IRETURN, ICONST_0, IRETURN];
/** An interface whose method returns a zz/Shared, and zz/Use, the library's code that calls the two interfaces' make. */
const MAKER3 = assembleClass('zz/Maker3', [{ name: 'make', desc: '()Lzz/Shared;', access: 0x0401 }], [], 'java/lang/Object', { access: 0x0601 });
const USE = assembleClass('zz/Use', [
  { name: 'use', desc: '(Lzz/Maker;)I', code: [ALOAD_0, INVOKEINTERFACE, c(['imethod', 'zz/Maker', 'make', '()Lzz/Gone;']), 1, 0, ...NON_NULL_7] },
  { name: 'use3', desc: '(Lzz/Maker3;)I', code: [ALOAD_0, INVOKEINTERFACE, c(['imethod', 'zz/Maker3', 'make', '()Lzz/Shared;']), 1, 0, ...NON_NULL_7] },
]);
/**
 * zz/Flip: a class loader that asks `next` for a class, except once it is armed: then it first loads the same name
 * through itself (Class.forName, so the JVM records the answer `next` gives), runs `hook`, and answers `armed`'s class
 * of the name instead. Two loads of one name by one loader are then in flight at once, the second ending first.
 */
const LOAD_CLASS = m(CL, 'loadClass', '(Ljava/lang/String;)Ljava/lang/Class;');
const FOR_NAME = m('java/lang/Class', 'forName', `(Ljava/lang/String;ZL${CL};)Ljava/lang/Class;`);
const FLIP_FIELD = (n: string, d = `L${CL};`): { c: Const } => f('zz/Flip', n, d);
const FLIP = assembleClass('zz/Flip', [
  {
    name: '<init>', desc: `(L${CL};)V`, access: ACC_PUBLIC,
    code: [ALOAD_0, ACONST_NULL, INVOKESPECIAL, m(CL, '<init>', `(L${CL};)V`), ALOAD_0, ALOAD_1, PUTFIELD, FLIP_FIELD('next'), RETURN],
  },
  {
    name: 'loadClass', desc: '(Ljava/lang/String;)Ljava/lang/Class;', access: ACC_PUBLIC,
    code: [
      ALOAD_0, GETFIELD, FLIP_FIELD('armed'), IFNULL, 0, 35,
      ALOAD_0, GETFIELD, FLIP_FIELD('armed'), ASTORE_2,
      ALOAD_0, ACONST_NULL, PUTFIELD, FLIP_FIELD('armed'),
      ALOAD_1, ICONST_0, ALOAD_0, INVOKESTATIC, FOR_NAME, POP,
      ALOAD_0, GETFIELD, FLIP_FIELD('hook', 'Ljava/lang/Runnable;'), INVOKEINTERFACE, c(['imethod', 'java/lang/Runnable', 'run', '()V']), 1, 0,
      ALOAD_2, ALOAD_1, INVOKEVIRTUAL, LOAD_CLASS, ARETURN,
      ALOAD_0, GETFIELD, FLIP_FIELD('next'), ALOAD_1, INVOKEVIRTUAL, LOAD_CLASS, ARETURN,
    ],
  },
  { name: 'load', desc: `(Ljava/lang/String;L${CL};)Ljava/lang/Class;`, code: [ALOAD_0, ICONST_0, ALOAD_1, INVOKESTATIC, FOR_NAME, 0xb0] },
], [], CL, { instanceFields: [['next', `L${CL};`], ['armed', `L${CL};`], ['hook', 'Ljava/lang/Runnable;']] });
const TEST_JAR = storedZip(
  ([['zz/Shared', SHARED], ['zz/C', C], ['zz/Base', BASE], ['zz/Lib', LIB], ['zz/LibBase', LIB_BASE], ['zz/Maker', MAKER], ['zz/Broken', BROKEN], ['zz/Deleg', DELEG], ['zz/Maker3', MAKER3], ['zz/Use', USE], ['zz/Flip', FLIP]] as const).map(
    ([n, b]) => [`${n}.class`, b] as const,
  ),
);

/*
 * A disc's side. Each scenario takes classes of its own names (a tag in each), since a refusal is counted once per
 * class and rule: x/D<tag> calls across, x/E<tag> and x/F<tag> override, x/G<tag> implements; a disc's own zz/Shared,
 * zz/Gone and zz/Broken carry the tag in a method's name.
 */
const own = (name: string, tag: string): Uint8Array => one(name, [{ name: `own${tag}`, desc: '()I', code: returns(2) }]);
const caller = (tag: string, owner: string, shared: string): Uint8Array =>
  assembleClass(`x/D${tag}`, [
    { name: 'call', desc: '()I', code: [ACONST_NULL, INVOKESTATIC, m(owner, 'take', `(L${shared};)I`), IRETURN] },
    { name: 'ret', desc: '()I', code: [INVOKESTATIC, m(owner, 'give', `()L${shared};`), POP, ICONST_1, IRETURN] },
    { name: 'field', desc: '()I', code: [GETSTATIC, f(owner, owner === 'zz/Lib' ? 'f' : 's', `L${shared};`), POP, ICONST_1, IRETURN] },
    { name: 'broken', desc: '()I', code: [ACONST_NULL, INVOKESTATIC, m('zz/Lib', 'takeBroken', '(Lzz/Broken;)I'), IRETURN] },
    { name: 'name', desc: '()I', code: [LDC_W, c(['class', shared]), POP, ICONST_1, IRETURN] },
  ]);
/**
 * x/V<tag>: a method handle constant (ldc) to zz/C.take(zz/Shared) and to its static field s of type zz/Shared, and an
 * invokedynamic whose bootstrap method (its own, answering a constant 1) takes the first handle as its static argument.
 */
const handleUser = (tag: string): Uint8Array => {
  const v = `x/V${tag}`;
  const take: Const = ['mhandle', 6, ['method', 'zz/C', 'take', '(Lzz/Shared;)I']];
  const MHS = 'java/lang/invoke/MethodHandles', MH = 'java/lang/invoke/MethodHandle', SITE = 'java/lang/invoke/ConstantCallSite';
  const bsmDesc = `(L${MHS}$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;L${MH};)Ljava/lang/invoke/CallSite;`;
  return assembleClass(v, [
    { name: 'handle', desc: '()I', code: [LDC_W, c(take), POP, ICONST_1, IRETURN] },
    { name: 'fieldHandle', desc: '()I', code: [LDC_W, c(['mhandle', 2, ['field', 'zz/C', 's', 'Lzz/Shared;']]), POP, ICONST_1, IRETURN] },
    { name: 'indy', desc: '()I', code: [0xba, c(['indy', 0, 'one', '()I']), 0, 0, IRETURN] },
    {
      name: 'bsm', desc: bsmDesc, maxLocals: 4, maxStack: 6,
      code: [
        NEW, c(['class', SITE]), DUP, GETSTATIC, f('java/lang/Integer', 'TYPE', 'Ljava/lang/Class;'), ICONST_1,
        INVOKESTATIC, m('java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;'),
        INVOKESTATIC, m(MHS, 'constant', `(Ljava/lang/Class;Ljava/lang/Object;)L${MH};`), INVOKESPECIAL, m(SITE, '<init>', `(L${MH};)V`), ARETURN,
      ],
    },
  ], [], 'java/lang/Object', { bootstrapMethods: [{ ref: ['mhandle', 6, ['method', v, 'bsm', bsmDesc]], args: [take] }] });
};
const overrider = (tag: string): Uint8Array => one(`x/E${tag}`, [init('zz/Base'), { name: 'take', desc: '(Lzz/Shared;)I', access: ACC_PUBLIC, code: returns(3) }, { name: 'x', desc: '()I', code: returns(1) }], 'zz/Base');
const goneOverrider = (tag: string): Uint8Array => one(`x/F${tag}`, [init('zz/LibBase'), { name: 'make', desc: '()Lzz/Gone;', access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }, { name: 'x', desc: '()I', code: returns(1) }], 'zz/LibBase');
const implementer = (tag: string): Uint8Array => one(`x/G${tag}`, [init(), { name: 'make', desc: '()Lzz/Gone;', access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }, { name: 'x', desc: '()I', code: returns(1) }], 'java/lang/Object', ['zz/Maker']);
/** Between two loaders of a disc's: y/C<tag> takes a y/Shared. */
const yC = (tag: string): Uint8Array => assembleClass(`y/C${tag}`, [{ name: 'take', desc: '(Ly/Shared;)I', code: returns(1) }]);

/** An abstract class implementing `iface` and declaring none of its methods. */
const absS = (tag: string, iface: string): Uint8Array => assembleClass(`x/S${tag}`, [init()], [], 'java/lang/Object', { access: 0x0421, interfaces: [iface] });
/** A concrete class whose make returns a new `ret`, implementing nothing. */
const concreteS = (tag: string, ret: string): Uint8Array =>
  assembleClass(`x/S${tag}`, [init(), { name: 'make', desc: `()L${ret};`, access: ACC_PUBLIC, code: [NEW, c(['class', ret]), DUP, INVOKESPECIAL, m(ret, '<init>', '()V'), ARETURN] }]);
/** An interface (extending `ext`, if given) with a default make returning a new `ret`. */
const defJ = (tag: string, ret: string, ext?: string): Uint8Array =>
  assembleClass(`x/J${tag}`, [{ name: 'make', desc: `()L${ret};`, access: ACC_PUBLIC, code: [NEW, c(['class', ret]), DUP, INVOKESPECIAL, m(ret, '<init>', '()V'), ARETURN] }], [], 'java/lang/Object', { access: 0x0601, interfaces: ext ? [ext] : [] });
const concreteK = (tag: string, sup: string, ifs: string[]): Uint8Array => assembleClass(`x/K${tag}`, [init(sup)], [], sup, { interfaces: ifs });
/** go(): a new x/K<tag> handed to the library's zz/Use.<use>, which calls its make through `iface`. */
const handOver = (tag: string, use: string, iface: string): Uint8Array =>
  assembleClass(`x/D${tag}`, [{ name: 'go', desc: '()I', code: [NEW, c(['class', `x/K${tag}`]), DUP, INVOKESPECIAL, m(`x/K${tag}`, '<init>', '()V'), INVOKESTATIC, m('zz/Use', use, `(L${iface};)I`), IRETURN] }]);
/** An own class of a name with a no-argument constructor. */
const ownNew = (name: string, tag: string): Uint8Array => one(name, [init(), { name: `own${tag}`, desc: '()I', code: returns(2) }]);
/** Calls y/C<tag>a.take and y/C<tag>b.take. */
const twoCalls = (tag: string): Uint8Array =>
  assembleClass(`x/D${tag}`, [
    { name: 'goA', desc: '()I', code: [ACONST_NULL, INVOKESTATIC, m(`y/C${tag}a`, 'take', '(Ly/Shared;)I'), IRETURN] },
    { name: 'goB', desc: '()I', code: [ACONST_NULL, INVOKESTATIC, m(`y/C${tag}b`, 'take', '(Ly/Shared;)I'), IRETURN] },
  ]);

/**
 * One step of a scenario: a definition into loader 1, 2 or 3, a call of a static method of a class one of them has, or
 * (with a delegating loader 1) pointing loader 1 at loader 2 or 3 for the classes it has not defined.
 */
type Step = readonly ['define', 1 | 2 | 3, Uint8Array] | readonly ['call', 1 | 2 | 3, string, string] | readonly ['other', 2 | 3];

/**
 * Runs `steps` with three class loaders: loaders 2 and 3 SecureClassLoaders whose parent is the bootstrap loader, and
 * loader 1 either another such (`delegating` false) or a zz/Deleg asking loader 2 (until an `other` step says another)
 * for every class it has not defined itself. Answers what the last step came to, or the exception that stopped it.
 */
function scenario(jvm: Jvm, steps: readonly Step[], delegating = false, loaders?: JObject[]): Promise<string> {
  return runOnThread(jvm, (t) =>
    newClassLoader(jvm, null, (l2) => newClassLoader(jvm, null, (l3) => {
      const withL1 = (k: (l1: JObject) => NativeResult): NativeResult => {
        if (!delegating) return newClassLoader(jvm, null, k);
        const d = jvm.bootClass('zz/Deleg');
        const l1 = jvm.heap.newObject(d);
        return new Invoke(d.methods.get(`<init>(L${CL};)V`)!, [l1, l2], () => k(l1));
      };
      return withL1((l1) => {
        loaders?.push(l1, l2, l3);
        const loader = (n: 1 | 2 | 3): JObject => (n === 1 ? l1 : n === 2 ? l2 : l3);
        const from = (i: number, last: NativeResult): NativeResult => {
          if (i === steps.length) return last;
          const s = steps[i]!;
          if (s[0] === 'other') {
            jvm.setField(l1, 'other', `L${CL};`, loader(s[1]));
            return from(i + 1, last);
          }
          if (s[0] === 'define') {
            return andThen(
              javaErrors(() => {
                jvm.loader.define(jvm.loader.className(s[2]), s[2], loader(s[1]), null);
                return undefined;
              }),
              (v) => from(i + 1, v),
            );
          }
          const cls = jvm.loader.findLoaded(loader(s[1]), s[2]) as JClass;
          return andThen(callWithDefaults(jvm, t, cls, s[3]), (v) => from(i + 1, v));
        };
        return from(0, undefined);
      });
    })),
  );
}

/** x/P<tag>: s, a y/Shared made by prep(); go() hands it to y/C<tag>.take, which answers 7 for one that is not null. */
const holder = (tag: string): Uint8Array =>
  assembleClass(`x/P${tag}`, [
    { name: 'prep', desc: '()I', code: [NEW, c(['class', 'y/Shared']), DUP, INVOKESPECIAL, m('y/Shared', '<init>', '()V'), PUTSTATIC, f(`x/P${tag}`, 's', 'Ly/Shared;'), ICONST_1, IRETURN] },
    { name: 'go', desc: '()I', code: [GETSTATIC, f(`x/P${tag}`, 's', 'Ly/Shared;'), INVOKESTATIC, m(`y/C${tag}`, 'take', '(Ly/Shared;)I'), IRETURN] },
  ], [['s', 'Ly/Shared;']]);
/** x/H<tag>, a Runnable whose run is x/P<tag>.prep(). */
const hook = (tag: string): Uint8Array =>
  assembleClass(`x/H${tag}`, [init(), { name: 'run', desc: '()V', access: ACC_PUBLIC, code: [INVOKESTATIC, m(`x/P${tag}`, 'prep', '()I'), POP, RETURN] }], [], 'java/lang/Object', { interfaces: ['java/lang/Runnable'] });

/**
 * Two loads of y/Shared by one loader in flight at once, for real: loader 1, a zz/Flip asking loader 3, is armed with
 * loader 2 and asked for y/Shared (Class.forName). Its loadClass first loads the name through itself, so the JVM
 * records loader 3's y/Shared for loader 1, then runs x/H<tag>, whose x/P<tag>.prep makes an instance of that class
 * (its constant pool resolved to it), and only then answers loader 2's y/Shared to the first load. Loader 1 is then
 * pointed at loader 2, and x/P<tag>.go hands the instance to loader 2's y/C<tag>.take, whose y/Shared is loader 2's.
 * Answers what the first load came to, then what go came to.
 */
function twoLoadsInFlight(jvm: Jvm, tag: string): Promise<string> {
  return runOnThread(jvm, (t) =>
    newClassLoader(jvm, null, (l2) =>
      newClassLoader(jvm, null, (l3) => {
        const flip = jvm.bootClass('zz/Flip');
        const l1 = jvm.heap.newObject(flip);
        // each definition on its own: one that waits for a class load is made again from its start
        const defines: [string, Uint8Array, JObject][] = [
          ['y/Shared', ownNew('y/Shared', `${tag}a`), l2],
          [`y/C${tag}`, assembleClass(`y/C${tag}`, [{ name: 'take', desc: '(Ly/Shared;)I', code: [ALOAD_0, ...NON_NULL_7] }]), l2],
          ['y/Shared', ownNew('y/Shared', `${tag}b`), l3],
          [`x/P${tag}`, holder(tag), l1],
          [`x/H${tag}`, hook(tag), l1],
        ];
        const defineFrom = (i: number, k: () => NativeResult): NativeResult =>
          i === defines.length
            ? k()
            : andThen(
                javaErrors(() => {
                  jvm.loader.define(defines[i]![0], defines[i]![1], defines[i]![2], null);
                  return undefined;
                }),
                () => defineFrom(i + 1, k),
              );
        return new Invoke(flip.methods.get(`<init>(L${CL};)V`)!, [l1, l3], () =>
          defineFrom(0, () => {
            jvm.setField(l1, 'hook', 'Ljava/lang/Runnable;', jvm.heap.newObject(jvm.loader.findLoaded(l1, `x/H${tag}`)!));
            jvm.setField(l1, 'armed', `L${CL};`, l2);
            const load = flip.methods.get(`load(Ljava/lang/String;L${CL};)Ljava/lang/Class;`)!;
            return jvm.withInit(t, flip, () =>
              new Invoke(load, [jvm.heap.newString('y.Shared'), l1], () => {
                jvm.setField(l1, 'next', `L${CL};`, l2);
                return callWithDefaults(jvm, t, jvm.loader.findLoaded(l1, `x/P${tag}`)!, 'go');
              }),
            );
          }),
        );
      }),
    ),
  );
}

/** y/Shared with an Object field set to itself, and one with an int field. */
const sharedObject = assembleClass('y/Shared', [{ name: '<init>', desc: '()V', access: ACC_PUBLIC, code: [ALOAD_0, INVOKESPECIAL, m('java/lang/Object', '<init>', '()V'), ALOAD_0, ALOAD_0, PUTFIELD, f('y/Shared', 'o', 'Ljava/lang/Object;'), RETURN] }], [], 'java/lang/Object', { instanceFields: [['o', 'Ljava/lang/Object;']] });
const sharedInt = assembleClass('y/Shared', [init()], [], 'java/lang/Object', { instanceFields: [['v', 'I']] });
/** x/R<tag>.prep: a new y/Shared kept in s; x/Q<tag>.go: s's int field v. */
const keeper = (tag: string): Uint8Array =>
  assembleClass(`x/R${tag}`, [{ name: 'prep', desc: '()I', code: [NEW, c(['class', 'y/Shared']), DUP, INVOKESPECIAL, m('y/Shared', '<init>', '()V'), PUTSTATIC, f(`x/R${tag}`, 's', 'Ly/Shared;'), ICONST_1, IRETURN] }], [['s', 'Ly/Shared;']]);
const reader = (tag: string): Uint8Array =>
  assembleClass(`x/Q${tag}`, [{ name: 'go', desc: '()I', code: [GETSTATIC, f(`x/R${tag}`, 's', 'Ly/Shared;'), GETFIELD, f('y/Shared', 'v', 'I'), IRETURN] }]);
/** Loader 1 is given loader 2's y/Shared (by delegation) and makes one, then defines its own y/Shared and reads the int field of its class's from that instance. */
const givenThenDefines = (t: string): readonly Step[] => [
  ['define', 2, sharedObject], ['define', 1, keeper(t)], ['call', 1, `x/R${t}`, 'prep'], ['define', 1, sharedInt], ['define', 1, reader(t)], ['call', 1, `x/Q${t}`, 'go'],
];

interface Case {
  readonly name: string;
  readonly steps: (tag: string) => readonly Step[];
  readonly delegating?: boolean;
  /** The refusals made, as `kind/reason` (under `on`, where it stops at the first, the same here). */
  readonly reasons: readonly string[];
  /** What `on` comes to. */
  readonly on: string;
  /** What `off` comes to, where the test says (and so `count`). */
  readonly off?: string;
}

const LE = 'java.lang.LinkageError';
const CASES: readonly Case[] = [
  {
    name: 'a loader that delegates to its parent calls a library method naming a class the library has',
    steps: (t) => [['define', 1, caller(t, 'zz/C', 'zz/Shared')], ['call', 1, `x/D${t}`, 'call'], ['call', 1, `x/D${t}`, 'name']],
    reasons: [],
    on: 'ok 1',
  },
  {
    name: 'a loader that defines its own class of a name calls a library method whose descriptor names it',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, caller(t, 'zz/C', 'zz/Shared')], ['call', 1, `x/D${t}`, 'call']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
  },
  {
    name: 'the same, through a method\'s return type',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, caller(t, 'zz/C', 'zz/Shared')], ['call', 1, `x/D${t}`, 'ret']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
  },
  {
    name: 'the same, through a field\'s type',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, caller(t, 'zz/C', 'zz/Shared')], ['call', 1, `x/D${t}`, 'field']],
    reasons: ['loading-constraint/field-reference'],
    on: LE,
  },
  // a method handle constant resolves its member as the instruction it stands for does (JVMS 5.4.3.5, with 5.4.3.2
  // and 5.4.3.3), so it records the same constraints (5.3.4): LinkageError from the ldc. With no constraints (off) the
  // class library's own resolution of the handle, which matches the member by its type's classes, finds none (the
  // loader's zz/Shared is not the library's) and answers IllegalAccessError, as it always did
  {
    name: 'the same, through a method handle constant (ldc) of the method',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, handleUser(t)], ['call', 1, `x/V${t}`, 'handle']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
    off: 'java.lang.IllegalAccessError',
  },
  {
    name: 'the same, through a method handle constant (ldc) of the field',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, handleUser(t)], ['call', 1, `x/V${t}`, 'fieldHandle']],
    reasons: ['loading-constraint/field-reference'],
    on: LE,
    off: 'java.lang.IllegalAccessError',
  },
  // a static argument of a bootstrap method is resolved as the constant it is (5.4.3.6), recording the same
  // constraint. The specification has invokedynamic throw a BootstrapMethodError wrapping what resolving its call site
  // specifier threw (6.5, invokedynamic); this JVM throws what the static argument's resolution threw, unwrapped, in
  // every mode (IllegalAccessError under off, as above)
  {
    name: 'the same, through a method handle a bootstrap method is given as its static argument',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, handleUser(t)], ['call', 1, `x/V${t}`, 'indy']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
    off: 'java.lang.IllegalAccessError',
  },
  {
    name: 'a loader defines its own class of a name after a call naming it has resolved: refused at that definition',
    steps: (t) => [['define', 1, caller(t, 'zz/C', 'zz/Shared')], ['call', 1, `x/D${t}`, 'call'], ['define', 1, own('zz/Shared', t)], ['call', 1, `x/D${t}`, 'call']],
    reasons: ['loading-constraint/class-defined'],
    on: LE,
  },
  {
    name: 'a class of a loader with its own class of a name overrides a library method whose descriptor names it',
    steps: (t) => [['define', 1, own('zz/Shared', t)], ['define', 1, overrider(t)], ['call', 1, `x/E${t}`, 'x']],
    reasons: ['loading-constraint/override'],
    on: LE,
  },
  {
    name: 'the override first, the loader\'s own class of the name after: refused at that definition',
    steps: (t) => [['define', 1, overrider(t)], ['define', 1, own('zz/Shared', t)], ['call', 1, `x/E${t}`, 'x']],
    reasons: ['loading-constraint/class-defined'],
    on: LE,
  },
  {
    name: 'an override in a loader that delegates to its parent',
    steps: (t) => [['define', 1, overrider(t)], ['call', 1, `x/E${t}`, 'x']],
    reasons: [],
    on: 'ok 1',
  },
  {
    name: 'two loaders of a disc\'s, each with its own class of a name, one calling the other\'s method naming it',
    delegating: true,
    steps: (t) => [['define', 2, own('y/Shared', `${t}b`)], ['define', 2, yC(t)], ['define', 1, own('y/Shared', t)], ['define', 1, caller(t, `y/C${t}`, 'y/Shared')], ['call', 1, `x/D${t}`, 'call']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
  },
  {
    name: 'two loaders of a disc\'s, neither with the class when the call resolves: refused at the second definition',
    delegating: true,
    steps: (t) => [
      ['define', 2, yC(t)], ['define', 1, caller(t, `y/C${t}`, 'y/Shared')], ['call', 1, `x/D${t}`, 'call'],
      ['define', 2, own('y/Shared', `${t}b`)], ['define', 1, own('y/Shared', t)], ['call', 1, `x/D${t}`, 'call'],
    ],
    reasons: ['loading-constraint/class-defined'],
    on: LE,
  },
  {
    name: 'two loaders of a disc\'s, the caller\'s loader asking the other for the name',
    delegating: true,
    steps: (t) => [['define', 2, yC(t)], ['define', 1, caller(t, `y/C${t}`, 'y/Shared')], ['call', 1, `x/D${t}`, 'call'], ['define', 2, own('y/Shared', t)], ['call', 1, `x/D${t}`, 'name']],
    reasons: [],
    on: 'ok 1',
  },
  {
    name: 'two loaders of a disc\'s, the caller\'s loader given the other\'s class of the name before the call',
    delegating: true,
    steps: (t) => [
      ['define', 2, own('y/Shared', t)], ['define', 1, caller(t, `y/C${t}`, 'y/Shared')], ['call', 1, `x/D${t}`, 'name'],
      ['define', 2, yC(t)], ['call', 1, `x/D${t}`, 'call'],
    ],
    reasons: [],
    on: 'ok 1',
  },
  // the class library lacks the name: no class of it may cross into the library's code
  {
    name: 'a disc\'s class of a name the class library cannot load, passed to a library method naming it',
    steps: (t) => [['define', 1, own('zz/Gone', t)], ['define', 1, caller(t, 'zz/Lib', 'zz/Gone')], ['call', 1, `x/D${t}`, 'call']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
  },
  {
    name: 'the same, returned from a library method naming it',
    steps: (t) => [['define', 1, own('zz/Gone', t)], ['define', 1, caller(t, 'zz/Lib', 'zz/Gone')], ['call', 1, `x/D${t}`, 'ret']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
  },
  {
    name: 'the same, through a library field naming it',
    steps: (t) => [['define', 1, own('zz/Gone', t)], ['define', 1, caller(t, 'zz/Lib', 'zz/Gone')], ['call', 1, `x/D${t}`, 'field']],
    reasons: ['loading-constraint/field-reference'],
    on: LE,
  },
  {
    name: 'the same, a disc\'s override of a library method naming it',
    steps: (t) => [['define', 1, own('zz/Gone', t)], ['define', 1, goneOverrider(t)], ['call', 1, `x/F${t}`, 'x']],
    reasons: ['loading-constraint/override'],
    on: LE,
  },
  {
    name: 'the same, a disc\'s implementation of a library interface method naming it',
    steps: (t) => [['define', 1, own('zz/Gone', t)], ['define', 1, implementer(t)], ['call', 1, `x/G${t}`, 'x']],
    reasons: ['loading-constraint/override'],
    on: LE,
  },
  {
    name: 'the same, the call resolved before the disc defines the class',
    steps: (t) => [['define', 1, caller(t, 'zz/Lib', 'zz/Gone')], ['call', 1, `x/D${t}`, 'call'], ['define', 1, own('zz/Gone', t)], ['call', 1, `x/D${t}`, 'call']],
    reasons: ['loading-constraint/class-defined'],
    on: LE,
  },
  {
    name: 'the same, the override linked before the disc defines the class',
    steps: (t) => [['define', 1, goneOverrider(t)], ['define', 1, own('zz/Gone', t)], ['call', 1, `x/F${t}`, 'x']],
    reasons: ['loading-constraint/class-defined'],
    on: LE,
  },
  {
    name: 'the same, a name the jars hold over a superclass they lack',
    steps: (t) => [['define', 1, own('zz/Broken', t)], ['define', 1, caller(t, 'zz/Lib', 'zz/Gone')], ['call', 1, `x/D${t}`, 'broken']],
    reasons: ['loading-constraint/method-reference'],
    on: LE,
  },
  {
    name: 'a library method naming a class the library cannot load, called by a disc that has none of the name',
    steps: (t) => [['define', 1, caller(t, 'zz/Lib', 'zz/Gone')], ['call', 1, `x/D${t}`, 'call'], ['call', 1, `x/D${t}`, 'ret'], ['call', 1, `x/D${t}`, 'field']],
    reasons: [],
    on: 'ok 1',
  },
  // the override check takes every method the new class's selection gives, inherited interfaces included
  {
    name: 'a default method of a new interface implements an inherited library interface method naming a class the library cannot load',
    steps: (t) => [['define', 1, ownNew('zz/Gone', t)], ['define', 1, absS(t, 'zz/Maker')], ['define', 1, defJ(t, 'zz/Gone')], ['define', 1, concreteK(t, `x/S${t}`, [`x/J${t}`])], ['define', 1, handOver(t, 'use', 'zz/Maker')], ['call', 1, `x/D${t}`, 'go']],
    reasons: ['loading-constraint/override'],
    on: LE,
    off: 'ok 7',
  },
  {
    name: 'the same, the default\'s interface extending the library interface',
    steps: (t) => [['define', 1, ownNew('zz/Gone', t)], ['define', 1, absS(t, 'zz/Maker')], ['define', 1, defJ(t, 'zz/Gone', 'zz/Maker')], ['define', 1, concreteK(t, `x/S${t}`, [`x/J${t}`])], ['define', 1, handOver(t, 'use', 'zz/Maker')], ['call', 1, `x/D${t}`, 'go']],
    reasons: ['loading-constraint/override'],
    on: LE,
    off: 'ok 7',
  },
  {
    name: 'the same, for a name the library has',
    steps: (t) => [['define', 1, ownNew('zz/Shared', t)], ['define', 1, absS(t, 'zz/Maker3')], ['define', 1, defJ(t, 'zz/Shared')], ['define', 1, concreteK(t, `x/S${t}`, [`x/J${t}`])], ['define', 1, handOver(t, 'use3', 'zz/Maker3')], ['call', 1, `x/D${t}`, 'go']],
    reasons: ['loading-constraint/override'],
    on: LE,
    off: 'ok 7',
  },
  {
    name: 'a superclass\'s method implements a library interface method the class takes on',
    steps: (t) => [['define', 1, ownNew('zz/Gone', t)], ['define', 1, concreteS(t, 'zz/Gone')], ['define', 1, concreteK(t, `x/S${t}`, ['zz/Maker'])], ['define', 1, handOver(t, 'use', 'zz/Maker')], ['call', 1, `x/D${t}`, 'go']],
    reasons: ['loading-constraint/override'],
    on: LE,
    off: 'ok 7',
  },
  {
    name: 'an override of a library method two levels up, with a class of a third loader between',
    delegating: true,
    steps: (t) => [['define', 2, one(`x/B${t}`, [init('zz/Base')], 'zz/Base')], ['define', 1, own('zz/Shared', t)], ['define', 1, one(`x/E${t}`, [init(`x/B${t}`), { name: 'take', desc: '(Lzz/Shared;)I', access: ACC_PUBLIC, code: returns(3) }, { name: 'x', desc: '()I', code: returns(1) }], `x/B${t}`)], ['call', 1, `x/E${t}`, 'x']],
    reasons: ['loading-constraint/override'],
    on: LE,
  },
  {
    name: 'three loaders constrained through a third, each of the other two then defining its own class of the name',
    delegating: true,
    steps: (t) => [
      ['define', 2, yC(`${t}a`)], ['define', 3, yC(`${t}b`)], ['define', 1, twoCalls(t)], ['call', 1, `x/D${t}`, 'goA'], ['other', 3], ['call', 1, `x/D${t}`, 'goB'],
      ['define', 2, own('y/Shared', `${t}a`)], ['define', 3, own('y/Shared', `${t}b`)], ['call', 1, `x/D${t}`, 'goA'],
    ],
    reasons: ['loading-constraint/class-defined'],
    on: LE,
  },
  {
    name: 'a loader defining a name twice (in every mode, §5.3.5)',
    steps: (t) => [['define', 2, own(`y/Twice${t}`, `${t}a`)], ['define', 2, own(`y/Twice${t}`, `${t}b`)]],
    reasons: [],
    on: LE,
    off: LE,
  },
  {
    name: 'a loader under a constraint given another loader\'s class of the name by its loadClass',
    delegating: true,
    steps: (t) => [
      ['define', 2, own('y/Shared', `${t}a`)], ['define', 3, own('y/Shared', `${t}b`)], ['define', 2, yC(t)], ['define', 1, caller(t, `y/C${t}`, 'y/Shared')],
      ['call', 1, `x/D${t}`, 'call'], ['other', 3], ['call', 1, `x/D${t}`, 'name'],
    ],
    reasons: ['loading-constraint/class-loaded'],
    on: LE,
  },
];

function options(verify: VerifyMode, refusals: Refusal[]): Omit<JvmOptions, 'native' | 'typescriptThreads'> {
  return {
    bootJars: [...LIBRARY, TEST_JAR],
    nowMs: () => Date.now(),
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(RT), nowMs: () => Date.now() }),
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
    verify,
    onRefused: (r) => refusals.push(r),
  };
}

const MODES: readonly KernelMode[] = ['typescript', 'loop'];
const SWITCHES: readonly VerifyMode[] = ['off', 'count', 'on'];

for (const mode of MODES) {
  describe(`loading constraints in a JVM, ${mode}`, () => {
    const offOutcomes = new Map<string, string>();
    for (const verify of SWITCHES) {
      describe(`verify: '${verify}'`, () => {
        const refusals: Refusal[] = [];
        let jvm: Jvm;
        beforeAll(async () => {
          jvm = jvmInMode(mode, options(verify, refusals));
          await jvm.boot();
        }, 120_000);
        afterAll(() => jvm?.dispose());

        it('boots the class library with nothing refused', () => {
          expect(jvm.verifyStats().refused).toBe(0);
        });

        CASES.forEach((k, i) => {
          it(k.name, async () => {
            refusals.length = 0;
            const outcome = await scenario(jvm, k.steps(`${i}`), k.delegating);
            if (verify === 'off') {
              expect(refusals).toEqual([]);
              if (k.off !== undefined) expect(outcome).toBe(k.off);
              offOutcomes.set(k.name, outcome);
              return;
            }
            expect(refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(k.reasons);
            for (const r of refusals) expect(r.classHash).toMatch(/^[0-9a-f]{16}$/);
            expect(outcome).toBe(verify === 'on' ? k.on : offOutcomes.get(k.name));
          }, 60_000);
        });

        it('refuses a second, different answer for a name a loader has already been given, two loads being in flight at once', async () => {
          refusals.length = 0;
          const outcome = await twoLoadsInFlight(jvm, 'flip');
          if (verify === 'off') {
            expect(refusals).toEqual([]);
            // what goes wrong without the rule: an instance of loader 3's y/Shared reaches loader 2's take(y/Shared)
            expect(outcome).toBe('ok 7');
            return;
          }
          expect(refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(['loading-constraint/initiated-twice']);
          expect(outcome).toBe(verify === 'on' ? LE : 'ok 7');
        }, 60_000);

        it('keeps the class a loader was given for a name: once recorded it never changes', async () => {
          refusals.length = 0;
          const loaders: JObject[] = [];
          const outcome = await scenario(jvm, givenThenDefines('keep'), true, loaders);
          const [l1, l2] = loaders as [JObject, JObject];
          const shared = jvm.loader.findLoaded(l1, 'y/Shared')!;
          if (verify === 'off') {
            // what goes wrong without the rule: loader 1's name now means its own class, and the instance made of loader
            // 2's is read as one of it
            expect(refusals).toEqual([]);
            expect(shared.loader).toBe(l1);
            expect(outcome).toMatch(/^ok /);
            return;
          }
          expect(refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(['loading-constraint/initiated-twice']);
          if (verify === 'on') {
            expect(outcome).toBe(LE);
            expect(shared.loader).toBe(l2);
          } else expect(shared.loader).toBe(l1);
        }, 60_000);

        it('frees what a refused definition made: a loop of them keeps no class id', async () => {
          if (verify !== 'on') return; // only `on` refuses a definition
          refusals.length = 0;
          const TRIES = 200;
          // an override of zz/Base.take(zz/Shared) by a loader with its own zz/Shared, with a static of its own
          const refusedBytes = assembleClass('x/ELoop', [init('zz/Base'), { name: 'take', desc: '(Lzz/Shared;)I', access: ACC_PUBLIC, code: returns(3) }], [['s', 'Ljava/lang/Object;']], 'zz/Base');
          let loader: JObject | null = null;
          let refused = 0;
          /** TRIES refused definitions, a collection between runs (as the scheduler collects), a new class: the ids in use then. */
          const round = async (mark: string): Promise<number> => {
            let tries = 0;
            const outcome = await runOnThread(jvm, () => {
              const go = (l: JObject): NativeResult =>
                javaErrors(() => {
                  // made again from the start after each class load it waits for, so each step only once
                  if (jvm.loader.findLoaded(l, 'zz/Shared') === null) jvm.loader.define('zz/Shared', own('zz/Shared', 'loop'), l, null);
                  loader = l;
                  for (; tries < TRIES; tries++) {
                    try {
                      jvm.loader.define('x/ELoop', refusedBytes, l, null);
                    } catch (e) {
                      if (!(e instanceof JavaThrowable)) throw e;
                      refused++;
                    }
                  }
                  return undefined;
                });
              return loader === null ? newClassLoader(jvm, null, go) : go(loader);
            });
            expect(outcome).toBe('ok undefined');
            collectNow();
            const marked = await runOnThread(jvm, () =>
              javaErrors(() => {
                jvm.loader.define(mark, one(mark), loader!, null);
                return undefined;
              }),
            );
            expect(marked).toBe('ok undefined');
            return classIdsInUse();
          };
          const first = await round('x/MarkA');
          const second = await round('x/MarkB');
          expect(refused).toBe(2 * TRIES);
          expect(refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(['loading-constraint/override']);
          // a round keeps the id of its mark and nothing of its TRIES refused classes (each a class and its statics)
          expect(second - first).toBe(1);
        }, 60_000);

        it('selects for a hostile hierarchy in work linear in its size, at each link', async () => {
          // a chain of DEPTH classes of METHODS methods each, IFACES interfaces each with defaults of the same KEYS
          // names, and a class at the chain's end taking every interface on: what made each link cubic in them
          const DEPTH = 60, METHODS = 10, IFACES = 80, KEYS = 6;
          const obj = '()Ljava/lang/Object;';
          const defs: [string, Uint8Array][] = [];
          for (let d = 0; d < DEPTH; d++) {
            const ms = Array.from({ length: METHODS }, (_, k) => ({ name: `m${d}_${k}`, desc: obj, access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }));
            defs.push([`w/C${d}`, assembleClass(`w/C${d}`, ms, [], d === 0 ? 'java/lang/Object' : `w/C${d - 1}`)]);
          }
          for (let i = 0; i < IFACES; i++) {
            const ms = Array.from({ length: KEYS }, (_, k) => ({ name: `k${k}`, desc: obj, access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }));
            defs.push([`w/I${i}`, assembleClass(`w/I${i}`, ms, [], 'java/lang/Object', { access: 0x0601 })]);
          }
          defs.push(['w/Z', assembleClass('w/Z', [], [], `w/C${DEPTH - 1}`, { interfaces: Array.from({ length: IFACES }, (_, i) => `w/I${i}`) })]);
          const work = new Map<string, number>();
          const outcome = await runOnThread(jvm, () =>
            newClassLoader(jvm, null, (l) =>
              javaErrors(() => {
                for (const [n, b] of defs) {
                  const before = jvm.loader.selectionWork.units;
                  jvm.loader.define(n, b, l, null);
                  work.set(n, jvm.loader.selectionWork.units - before);
                }
                return undefined;
              }),
            ),
          );
          expect(outcome).toBe('ok undefined');
          if (verify === 'off') {
            expect([...work.values()].every((n) => n === 0)).toBe(true);
            return;
          }
          // the chain's last link: its superclass's vtable, then each own method's walk up the chain (DEPTH + Object)
          // and its selection (the same walk and no interfaces)
          const vtable = (DEPTH - 1) * METHODS + 11; // java/lang/Object's instance methods, generously
          expect(work.get(`w/C${DEPTH - 1}`)).toBeLessThanOrEqual(vtable + METHODS * 2 * (DEPTH + 1));
          // w/Z: the vtable, then the KEYS names its new interfaces declare, each a walk up the chain and a few passes
          // over the interfaces; cubic it was KEYS × IFACES × IFACES² steps
          const z = work.get('w/Z')!;
          expect(z).toBeLessThanOrEqual(vtable + METHODS + KEYS * (DEPTH + 2 + 4 * IFACES));
          expect(z).toBeLessThan(KEYS * IFACES * IFACES);
        }, 60_000);

        it('counts a refused resolution once and refuses it every time it is tried', async () => {
          refusals.length = 0;
          const t = 'again';
          const outcome = await scenario(jvm, [['define', 1, own('zz/Shared', t)], ['define', 1, caller(t, 'zz/C', 'zz/Shared')], ['call', 1, `x/D${t}`, 'call']]);
          if (verify === 'off') return;
          expect(refusals.length).toBe(1);
          // each call resolves afresh and is refused again, counted no more
          const d = [...jvm.loader.classById].find((x) => x.name === `x/D${t}`)!;
          const again = await runOnThread(jvm, (th) => callWithDefaults(jvm, th, d, 'call'));
          expect(refusals.length).toBe(1);
          expect([outcome, again]).toEqual(verify === 'on' ? [LE, LE] : ['ok 1', 'ok 1']);
        }, 60_000);

        it('keeps a table bounded by what is loaded, naming only loaders the JVM keeps', () => {
          const kept = new Set(jvm.loader.classById.map((x) => x.loader).filter((l) => l !== null));
          for (const l of jvm.loader.constraints.loaders()) expect(kept.has(l)).toBe(true);
          if (verify === 'off') expect(jvm.loader.constraints.size).toBe(0);
          else expect(jvm.loader.constraints.size).toBeGreaterThan(0);
        });
      });
    }
  });
}
