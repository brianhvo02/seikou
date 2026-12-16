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
import type { JObject } from './values';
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
const ALOAD_0 = 0x2a, ALOAD_1 = 0x2b, ACONST_NULL = 0x01, POP = 0x57;
const GETSTATIC = 0xb2, PUTFIELD = 0xb5, GETFIELD = 0xb4, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8;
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
const TEST_JAR = storedZip(
  ([['zz/Shared', SHARED], ['zz/C', C], ['zz/Base', BASE], ['zz/Lib', LIB], ['zz/LibBase', LIB_BASE], ['zz/Maker', MAKER], ['zz/Broken', BROKEN], ['zz/Deleg', DELEG]] as const).map(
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
const overrider = (tag: string): Uint8Array => one(`x/E${tag}`, [init('zz/Base'), { name: 'take', desc: '(Lzz/Shared;)I', access: ACC_PUBLIC, code: returns(3) }, { name: 'x', desc: '()I', code: returns(1) }], 'zz/Base');
const goneOverrider = (tag: string): Uint8Array => one(`x/F${tag}`, [init('zz/LibBase'), { name: 'make', desc: '()Lzz/Gone;', access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }, { name: 'x', desc: '()I', code: returns(1) }], 'zz/LibBase');
const implementer = (tag: string): Uint8Array => one(`x/G${tag}`, [init(), { name: 'make', desc: '()Lzz/Gone;', access: ACC_PUBLIC, code: [ACONST_NULL, ARETURN] }, { name: 'x', desc: '()I', code: returns(1) }], 'java/lang/Object', ['zz/Maker']);
/** Between two loaders of a disc's: y/C<tag> takes a y/Shared. */
const yC = (tag: string): Uint8Array => assembleClass(`y/C${tag}`, [{ name: 'take', desc: '(Ly/Shared;)I', code: returns(1) }]);

/** One step of a scenario: a definition into loader 1 or 2, or a call of a static method of a class loader 1 or 2 has. */
type Step = readonly ['define', 1 | 2, Uint8Array] | readonly ['call', 1 | 2, string, string];

/**
 * Runs `steps` with two class loaders: loader 2 a SecureClassLoader whose parent is the bootstrap loader, and loader 1
 * either another such (`delegating` false) or a zz/Deleg asking loader 2 for every class it has not defined itself.
 * Answers what the last step came to, or the exception that stopped it.
 */
function scenario(jvm: Jvm, steps: readonly Step[], delegating = false): Promise<string> {
  return runOnThread(jvm, (t) =>
    newClassLoader(jvm, null, (l2) => {
      const withL1 = (k: (l1: JObject) => NativeResult): NativeResult => {
        if (!delegating) return newClassLoader(jvm, null, k);
        const d = jvm.bootClass('zz/Deleg');
        const l1 = jvm.heap.newObject(d);
        return new Invoke(d.methods.get(`<init>(L${CL};)V`)!, [l1, l2], () => k(l1));
      };
      return withL1((l1) => {
        const loader = (n: 1 | 2): JObject => (n === 1 ? l1 : l2);
        const from = (i: number, last: NativeResult): NativeResult => {
          if (i === steps.length) return last;
          const s = steps[i]!;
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
    }),
  );
}

interface Case {
  readonly name: string;
  readonly steps: (tag: string) => readonly Step[];
  readonly delegating?: boolean;
  /** The refusals made, as `kind/reason` (under `on`, where it stops at the first, the same here). */
  readonly reasons: readonly string[];
  /** What `on` comes to. */
  readonly on: string;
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
              offOutcomes.set(k.name, outcome);
              return;
            }
            expect(refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(k.reasons);
            for (const r of refusals) expect(r.classHash).toMatch(/^[0-9a-f]{16}$/);
            expect(outcome).toBe(verify === 'on' ? k.on : offOutcomes.get(k.name));
          }, 60_000);
        });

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
