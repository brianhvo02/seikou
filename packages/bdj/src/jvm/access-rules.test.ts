/*
 * Original code for Seikou: the rules of resolution and definition that follow the verification switch
 * (JvmOptions.verify; docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.1a and 7.6), in the
 * TypeScript interpreter and on the C loop. Under `on` each broken rule throws the error Java names and is counted;
 * under `count` it is counted and the program comes to what it comes to under `off`; under `off` nothing is counted.
 * Written from the Java Virtual Machine Specification, Java SE 8.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Jvm, JvmOptions, Refusal, VerifyMode } from './jvm';
import { Invoke, type NativeResult } from './interpreter';
import { bootGeneratedName, classHash, fnv64Hex } from './loader';
import { nativeData } from './object';
import { byteArray } from './natives/util';
import type { JThread } from './threads';
import type { JObject, JValue } from './values';
import { Vfs } from './vfs';
import { ZipArchive } from './zip';
import { parseClassFile } from './classfile';
import { assembleClass, storedZip } from '../../../../tests/helpers/jvm-asm';
import type { AsmMethod, Const } from '../../../../tests/helpers/jvm-asm';
import { callWithDefaults, jvmInMode, newClassLoader, runCorpusCase, runOnThread, type KernelMode } from '../../../../tests/helpers/bdj-modes';
import { classHash as toolClassHash } from '../../../../tools/bdj-library/classes';

const file = (rel: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
const RT = file('../../../bdj-classlib/rt-bdj.jar');
const LIBRARY = [file('../../../bdj-classlib/libbluray-j2se.jar'), file('../../../bdj-classlib/libbluray-awt-j2se.jar'), RT];
const CORPUS = '../../../../tests/bdj/verify/';
const CONFORMANCE = file('../../../../tests/bdj/conformance.jar');

const ICONST_0 = 0x03, ICONST_1 = 0x04, ICONST_2 = 0x05, BIPUSH = 0x10, LDC_W = 0x13, IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1;
const ALOAD_0 = 0x2a, ALOAD_1 = 0x2b, ALOAD_2 = 0x2c, ALOAD_3 = 0x2d, ACONST_NULL = 0x01, POP = 0x57, DUP = 0x59, ARRAYLENGTH = 0xbe;
const GETSTATIC = 0xb2, GETFIELD = 0xb4, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, NEW = 0xbb, ANEWARRAY = 0xbd, ATHROW = 0xbf, INSTANCEOF = 0xc1;
const ACC_PUBLIC = 0x0001, ACC_PRIVATE = 0x0002, ACC_PROTECTED = 0x0004, ACC_STATIC = 0x0008;

const c = (k: Const): { c: Const } => ({ c: k });
const m = (owner: string, name: string, desc: string): { c: Const } => c(['method', owner, name, desc]);
const cls = (n: string): { c: Const } => c(['class', n]);
const str = (s: string): { c: Const } => c(['string', s]);
const init = (superName = 'java/lang/Object'): AsmMethod => ({ name: '<init>', desc: '()V', access: ACC_PUBLIC, code: [ALOAD_0, INVOKESPECIAL, m(superName, '<init>', '()V'), RETURN] });
const returns = (n: number): AsmMethod['code'] => [BIPUSH, n, IRETURN];

const UNSAFE = 'sun/misc/Unsafe';
/** Boot helpers: Unsafe's definitions, a protection domain of untrusted code, a security manager. */
const DEF = assembleClass('zz/Def', [
  {
    name: 'define',
    desc: '(Ljava/lang/String;[BLjava/lang/ClassLoader;Ljava/security/ProtectionDomain;)Ljava/lang/Class;',
    code: [
      INVOKESTATIC, m(UNSAFE, 'getUnsafe', '()Lsun/misc/Unsafe;'), ALOAD_0, ALOAD_1, ICONST_0, ALOAD_1, ARRAYLENGTH, ALOAD_2, ALOAD_3,
      INVOKEVIRTUAL, m(UNSAFE, 'defineClass', '(Ljava/lang/String;[BIILjava/lang/ClassLoader;Ljava/security/ProtectionDomain;)Ljava/lang/Class;'), ARETURN,
    ],
  },
  {
    name: 'defineAnon',
    desc: '(Ljava/lang/Class;[B)Ljava/lang/Class;',
    code: [
      INVOKESTATIC, m(UNSAFE, 'getUnsafe', '()Lsun/misc/Unsafe;'), ALOAD_0, ALOAD_1, ACONST_NULL,
      INVOKEVIRTUAL, m(UNSAFE, 'defineAnonymousClass', '(Ljava/lang/Class;[B[Ljava/lang/Object;)Ljava/lang/Class;'), ARETURN,
    ],
  },
  {
    // new ProtectionDomain(new CodeSource(new URL("file:/untrusted/"), null), null, null, null): the policy's permissions
    name: 'domain',
    desc: '()Ljava/security/ProtectionDomain;',
    code: [
      NEW, cls('java/security/ProtectionDomain'), DUP,
      NEW, cls('java/security/CodeSource'), DUP,
      NEW, cls('java/net/URL'), DUP, LDC_W, str('file:/untrusted/'), INVOKESPECIAL, m('java/net/URL', '<init>', '(Ljava/lang/String;)V'),
      ACONST_NULL, INVOKESPECIAL, m('java/security/CodeSource', '<init>', '(Ljava/net/URL;[Ljava/security/cert/Certificate;)V'),
      ACONST_NULL, ACONST_NULL, ACONST_NULL,
      INVOKESPECIAL, m('java/security/ProtectionDomain', '<init>', '(Ljava/security/CodeSource;Ljava/security/PermissionCollection;Ljava/lang/ClassLoader;[Ljava/security/Principal;)V'),
      ARETURN,
    ],
  },
  {
    name: 'install',
    desc: '()V',
    code: [NEW, cls('java/lang/SecurityManager'), DUP, INVOKESPECIAL, m('java/lang/SecurityManager', '<init>', '()V'), INVOKESTATIC, m('java/lang/System', 'setSecurityManager', '(Ljava/lang/SecurityManager;)V'), RETURN],
  },
]);
/** A private member to reach. */
const HOST = assembleClass('zz/Host', [{ name: 'secret', desc: '()I', access: ACC_PRIVATE | ACC_STATIC, code: returns(42) }]);
/** A class the boot jars hold that nothing loads. */
const HELD = assembleClass('zz/Held', [{ name: 'x', desc: '()I', code: returns(1) }]);
/** An abstract class that implements Runnable without declaring run, and a subclass that does. */
const ABS = assembleClass('zz/Abs', [init()], [], 'java/lang/Object', { access: 0x0421, interfaces: ['java/lang/Runnable'] });
const IMPL = assembleClass('zz/Impl', [init('zz/Abs'), { name: 'run', desc: '()V', access: ACC_PUBLIC, code: [RETURN] }], [], 'zz/Abs');
/** An interface with a static field. */
const IFACE = assembleClass('zz/IFace', [], [['X', 'I']], 'java/lang/Object', { access: 0x0601 });
const CALLS = assembleClass('zz/Calls', [
  // Runnable.run reached through class zz/Abs, on a String
  { name: 'wrongReceiver', desc: '()I', code: [LDC_W, str('s'), INVOKEVIRTUAL, m('zz/Abs', 'run', '()V'), ICONST_1, IRETURN] },
  { name: 'rightReceiver', desc: '()I', code: [NEW, cls('zz/Impl'), DUP, INVOKESPECIAL, m('zz/Impl', '<init>', '()V'), INVOKEVIRTUAL, m('zz/Abs', 'run', '()V'), ICONST_1, IRETURN] },
  { name: 'interfaceField', desc: '()I', code: [ACONST_NULL, GETFIELD, c(['field', 'zz/IFace', 'X', 'I']), IRETURN] },
  // a class of the boot jars naming a class defined at run time
  { name: 'namesProxy', desc: '()I', code: [LDC_W, cls('com/sun/proxy/$Proxy77'), POP, ICONST_1, IRETURN] },
]);
/** A class of the class library's kind with a protected instance method and a package-private static one. */
const BASE = assembleClass('zz/p/Base', [
  init(),
  { name: '<init>', desc: '(I)V', access: ACC_PUBLIC, maxLocals: 2, code: [ALOAD_0, INVOKESPECIAL, m('java/lang/Object', '<init>', '()V'), RETURN] },
  { name: 'pm', desc: '()I', access: ACC_PROTECTED, code: [ICONST_1, IRETURN] },
  { name: 'packaged', desc: '()I', access: ACC_STATIC, code: [ICONST_2, IRETURN] },
]);
/** A package-private class and a package-private interface of the class library's kind. */
const HIDDEN = assembleClass('zz/p/Hidden', [init(), { name: 'x', desc: '()I', access: ACC_PUBLIC | ACC_STATIC, code: [ICONST_1, IRETURN] }], [], 'java/lang/Object', { access: 0x0020 });
const HIDDEN_I = assembleClass('zz/p/HiddenI', [], [], 'java/lang/Object', { access: 0x0600 });
const RF = 'sun/reflect/ReflectionFactory';
/**
 * make(): an instance of zz/Impl made by a serialization constructor (ReflectionFactory.newConstructorForSerialization,
 * Object's constructor run on a zz/Impl), which the class library's MethodAccessorGenerator spins as a class of its own
 * in a DelegatingClassLoader; 1 when the object is a zz/Impl.
 */
const SER = assembleClass('zz/Ser', [{
  name: 'make',
  desc: '()I',
  maxStack: 6,
  code: [
    INVOKESTATIC, m(RF, 'getReflectionFactory', `()L${RF};`),
    LDC_W, cls('zz/Impl'),
    LDC_W, cls('java/lang/Object'), ICONST_0, ANEWARRAY, cls('java/lang/Class'),
    INVOKEVIRTUAL, m('java/lang/Class', 'getDeclaredConstructor', '([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;'),
    INVOKEVIRTUAL, m(RF, 'newConstructorForSerialization', '(Ljava/lang/Class;Ljava/lang/reflect/Constructor;)Ljava/lang/reflect/Constructor;'),
    ICONST_0, ANEWARRAY, cls('java/lang/Object'),
    INVOKEVIRTUAL, m('java/lang/reflect/Constructor', 'newInstance', '([Ljava/lang/Object;)Ljava/lang/Object;'),
    INSTANCEOF, cls('zz/Impl'), IRETURN,
  ],
}]);
const TEST_JAR = storedZip(
  ([['zz/Def', DEF], ['zz/Host', HOST], ['zz/Held', HELD], ['zz/Abs', ABS], ['zz/Impl', IMPL], ['zz/IFace', IFACE], ['zz/Calls', CALLS], ['zz/p/Base', BASE], ['zz/p/Hidden', HIDDEN], ['zz/p/HiddenI', HIDDEN_I], ['zz/Ser', SER]] as const).map(
    ([n, b]) => [`${n}.class`, b] as const,
  ),
);

/** Classes made at run time. */
const one = (name: string, methods: AsmMethod[] = [{ name: 'x', desc: '()I', code: returns(1) }], superName?: string): Uint8Array =>
  assembleClass(name, methods, [], superName);
const PROXY = one('com/sun/proxy/$Proxy77');
const ANON = one('zz/Host$$Lambda$9', [{ name: 'call', desc: '()I', code: [INVOKESTATIC, m('zz/Host', 'secret', '()I'), IRETURN] }]);
const SECRET_CALL: AsmMethod = { name: 'call', desc: '()I', code: [INVOKESTATIC, m('zz/Host', 'secret', '()I'), IRETURN] };
/** Named as reflection's accessors are, and extending their base, but defined by an ordinary class loader. */
const ACCESSOR = one('sun/reflect/GeneratedMethodAccessor9999', [SECRET_CALL], 'sun/reflect/MagicAccessorImpl');
/** A disc's class that extends reflection's base, to be exempt from access checks as reflection's accessors are. */
const EVIL = one('x/Evil', [SECRET_CALL], 'sun/reflect/MagicAccessorImpl');
/** The same, reading Unsafe.theUnsafe (another class, since each rule a class breaks is counted once). */
const EVIL_UNSAFE = one('x/EvilUnsafe', [{ name: 'unsafe', desc: '()I', code: [GETSTATIC, c(['field', 'sun/misc/Unsafe', 'theUnsafe', 'Lsun/misc/Unsafe;']), POP, ICONST_1, IRETURN] }], 'sun/reflect/MagicAccessorImpl');
/** A disc's class that extends a package-private class of the library, and one that implements a package-private interface of it. */
const SUB = one('x/Sub', [{ name: 'call', desc: '()I', code: [ICONST_1, IRETURN] }], 'zz/p/Hidden');
const IMPLEMENTER = assembleClass('x/Implementer', [{ name: 'call', desc: '()I', code: [ICONST_1, IRETURN] }], [], 'java/lang/Object', { interfaces: ['zz/p/HiddenI'] });
/** new x/A, then invokespecial x/A.<init>(I)V, which only its superclass declares: no constructor of x/A runs. */
const NO_INIT = one('x/A', [
  init('zz/p/Base'),
  { name: 'call', desc: '()I', maxStack: 3, code: [NEW, cls('x/A'), DUP, ICONST_1, INVOKESPECIAL, m('x/A', '<init>', '(I)V'), ICONST_1, IRETURN] },
], 'zz/p/Base');
/** An anonymous class of a boot host named into another package, where it would reach java.lang's package-private Shutdown. */
const ANON_ELSEWHERE = one('java/lang/Zq$$Lambda$1', [{ name: 'call', desc: '()I', code: [LDC_W, cls('java/lang/Shutdown'), POP, ICONST_1, IRETURN] }]);
/** A disc's class named as the class library's Unsafe, with a native method of the library's Unsafe's name. */
const NATIVE_TWIN = one('sun/misc/Unsafe', [{ name: 'addressSize', desc: '()I', access: ACC_PUBLIC | ACC_STATIC | 0x0100 }, { name: 'call', desc: '()I', code: [INVOKESTATIC, m('sun/misc/Unsafe', 'addressSize', '()I'), IRETURN] }]);
/** A disc's class that implements a public interface of a restricted (sun.*) package. */
const RESTRICTED_SUPER = assembleClass('zz/q/Handler', [{ name: 'x', desc: '()I', code: [ICONST_1, IRETURN] }], [], 'java/lang/Object', { interfaces: ['sun/misc/SignalHandler'] });

/**
 * x/Catch.call(): throws a RuntimeException under two handlers, the first of whose catch type is no Class constant
 * (patched to its name's Utf8), the second RuntimeException's.
 */
const BAD_CATCH = ((): Uint8Array => {
  const bytes = one('x/Catch', [{
    name: 'call', desc: '()I', maxStack: 2,
    code: [NEW, cls('java/lang/RuntimeException'), DUP, INVOKESPECIAL, m('java/lang/RuntimeException', '<init>', '()V'), ATHROW, POP, ICONST_1, IRETURN],
    handlers: [[0, 8, 8, 'zz/NotAClass'], [0, 8, 8, 'java/lang/RuntimeException']],
  }]);
  const cf = parseClassFile(bytes);
  const at = cf.cp.findIndex((e) => e?.tag === 'class' && (cf.cp[e.name] as { value: string }).value === 'zz/NotAClass');
  const nameAt = (cf.cp[at] as { name: number }).name;
  const entry = [0, 0, 0, 8, 0, 8, at >> 8, at & 0xff];
  for (let i = 0; i + entry.length <= bytes.length; i++) {
    if (entry.every((b, j) => bytes[i + j] === b)) {
      bytes[i + 6] = nameAt >> 8;
      bytes[i + 7] = nameAt & 0xff;
      return bytes;
    }
  }
  throw new Error('no handler entry');
})();
const IMPOSTER = one(
  'zz/p/Imposter',
  [
    init('zz/p/Base'),
    { name: 'protectedCall', desc: '()I', code: [NEW, cls('zz/p/Base'), DUP, INVOKESPECIAL, m('zz/p/Base', '<init>', '()V'), INVOKEVIRTUAL, m('zz/p/Base', 'pm', '()I'), IRETURN] },
    { name: 'packageCall', desc: '()I', code: [INVOKESTATIC, m('zz/p/Base', 'packaged', '()I'), IRETURN] },
  ],
  'zz/p/Base',
);
const PROBE = one('zz/q/Probe', [{ name: 'touch', desc: '()I', code: [LDC_W, cls('sun/misc/Unsafe'), POP, ICONST_1, IRETURN] }]);
const BIG_INTEGER = one('java/math/BigInteger', [{ name: 'implMulAdd', desc: '([I[IIII)I', code: [ICONST_0, IRETURN] }]);

function options(verify: VerifyMode, refusals: Refusal[], bootJars = [...LIBRARY, TEST_JAR]): Omit<JvmOptions, 'native' | 'typescriptThreads'> {
  return {
    bootJars,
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

/** A static method of a boot class called with `args`, then `k` with its result. */
function callBoot(jvm: Jvm, t: JThread, name: string, method: string, args: JValue[], k: (v: JValue | undefined) => NativeResult = (v) => v): NativeResult {
  const owner = jvm.bootClass(name);
  const target = [...owner.methods.values()].find((x) => x.name === method)!;
  return jvm.withInit(t, owner, () => new Invoke(target, args, k));
}

/** Unsafe.defineClass of `bytes` under `name` into `loader` (with domain `pd`), from a boot class; `k` gets the class. */
function unsafeDefine(jvm: Jvm, t: JThread, name: string, bytes: Uint8Array, loader: JObject | null, pd: JObject | null, k: NativeResult | ((c: JValue | undefined) => NativeResult) = (v) => v): NativeResult {
  const then = typeof k === 'function' ? k : (): NativeResult => k;
  return callBoot(jvm, t, 'zz/Def', 'define', [jvm.heap.newString(name.replace(/\//g, '.')), byteArray(jvm, bytes), loader, pd], then);
}

/** What one program came to, and the refusals it made. */
interface Run {
  readonly outcome: string;
  readonly refusals: readonly Refusal[];
}

/** A case: what it runs, and what `on` must come to (the error thrown, the kinds refused, in order). */
interface Case {
  readonly name: string;
  readonly run: (jvm: Jvm) => Promise<string>;
  readonly on: { readonly outcome: string; readonly kinds: readonly Refusal['kind'][]; readonly reasons?: readonly string[] };
  /** The refusals under `count`, as `kind/reason`, where they are more than under `on` (which stops at the first). */
  readonly countReasons?: readonly string[];
  /** Modes it does not run in under `off` and `count` (where the JVM itself would fail, as it always did). */
  readonly fatalOffIn?: readonly KernelMode[];
}

const IAE = 'java.lang.IllegalAccessError', ICCE = 'java.lang.IncompatibleClassChangeError';
const corpusCases: readonly { id: string; method: string; needs?: string[] }[] = JSON.parse(readFileSync(fileURLToPath(new URL(CORPUS + 'cases.json', import.meta.url)), 'utf8'));
const corpus = (id: string, outcome: string, kinds: Refusal['kind'][] = [], fatalOffIn?: KernelMode[]): Case => {
  const k = corpusCases.find((x) => x.id === id)!;
  const files = [`${id}.class`, ...(k.needs ?? [])].map((f) => file(`${CORPUS}corpus/${f}`));
  return { name: `corpus ${id}`, run: (jvm) => runCorpusCase(jvm, files, k.method), on: { outcome, kinds }, ...(fatalOffIn ? { fatalOffIn } : {}) };
};

/** The cases run in one booted JVM per mode and switch. */
const CASES: readonly Case[] = [
  corpus('private-field-read', IAE, ['access']),
  corpus('private-method-call', IAE, ['access']),
  corpus('final-field-put-other-class', IAE, ['access']),
  corpus('final-field-put-own-class', 'ok undefined'),
  corpus('class-not-public-other-package', IAE, ['access']),
  corpus('class-not-public-same-package', 'ok undefined'),
  corpus('package-method-other-package', IAE, ['access']),
  corpus('package-method-same-package', 'ok undefined'),
  corpus('protected-not-subclass', IAE, ['access']),
  corpus('protected-object-clone-on-array', 'ok undefined'),
  // the loop's driver has always failed on a call of a static method by invokevirtual (the call site's kind)
  corpus('invokevirtual-on-static', ICCE, ['class-change'], ['loop']),
  corpus('invokestatic-on-instance', ICCE, ['class-change']),
  corpus('getstatic-on-instance-field', ICCE, ['class-change']),
  corpus('getfield-on-static-field', ICCE, ['class-change']),
  corpus('methodref-names-interface', ICCE, ['class-change']),
  corpus('interface-methodref-names-class', ICCE, ['class-change']),
  corpus('invokeinterface-receiver-not-implementing', ICCE),
  corpus('final-class-subclassed', 'java.lang.VerifyError', ['final']),
  corpus('final-method-overridden', 'java.lang.VerifyError', ['final']),
  corpus('duplicate-method', 'java.lang.ClassFormatError', ['verify']),
  corpus('bad-method-descriptor', 'java.lang.ClassFormatError', ['verify']),
  corpus('abstract-method-in-concrete-class', 'ok undefined'),
  {
    name: 'invokevirtual of an interface method through a class, on a receiver that does not implement it',
    run: (jvm) => runOnThread(jvm, (t) => callWithDefaults(jvm, t, jvm.bootClass('zz/Calls'), 'wrongReceiver')),
    on: { outcome: ICCE, kinds: ['class-change'] },
  },
  {
    name: 'invokevirtual of an interface method through a class, on a receiver that implements it',
    run: (jvm) => runOnThread(jvm, (t) => callWithDefaults(jvm, t, jvm.bootClass('zz/Calls'), 'rightReceiver')),
    on: { outcome: 'ok 1', kinds: [] },
  },
  {
    name: 'getfield of an interface\'s field',
    run: (jvm) => runOnThread(jvm, (t) => callWithDefaults(jvm, t, jvm.bootClass('zz/Calls'), 'interfaceField')),
    on: { outcome: ICCE, kinds: ['class-change'] },
  },
  {
    name: 'Unsafe.defineClass with no loader, under a name the boot jars hold and nothing has loaded',
    run: (jvm) => runOnThread(jvm, (t) => unsafeDefine(jvm, t, 'zz/Held', HELD, null, null, () => 1)),
    on: { outcome: 'java.lang.LinkageError', kinds: ['loading-constraint'] },
  },
  {
    name: 'Unsafe.defineClass with no loader, under a name the boot jars hold and a class already loaded has',
    run: (jvm) => runOnThread(jvm, (t) => (jvm.bootClass('zz/Host'), unsafeDefine(jvm, t, 'zz/Host', HOST, null, null, () => 1))),
    on: { outcome: 'java.lang.LinkageError', kinds: ['loading-constraint'] },
  },
  {
    name: 'Unsafe.defineClass with no loader, under a name the jars lack and the class library never generates',
    run: (jvm) => runOnThread(jvm, (t) => unsafeDefine(jvm, t, 'zz/Free', one('zz/Free'), null, null, () => 1)),
    on: { outcome: 'java.lang.LinkageError', kinds: ['loading-constraint'] },
  },
  {
    name: 'Unsafe.defineClass with no loader, under a proxy\'s name: made, unflagged; a boot class naming it does not resolve to it',
    run: (jvm) =>
      runOnThread(jvm, (t) =>
        unsafeDefine(jvm, t, 'com/sun/proxy/$Proxy77', PROXY, null, null, (mirror) => {
          const made = nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>;
          if (made.fromBootJars || made.loader !== null) throw new Error('a proxy defined at run time is flagged');
          return callWithDefaults(jvm, t, jvm.bootClass('zz/Calls'), 'namesProxy');
        }),
      ),
    on: { outcome: 'java.lang.NoClassDefFoundError', kinds: ['loading-constraint'] },
  },
  {
    name: 'an anonymous class of a boot host reaches the host\'s private method',
    run: (jvm) =>
      runOnThread(jvm, (t) =>
        callBoot(jvm, t, 'zz/Def', 'defineAnon', [jvm.mirror(jvm.bootClass('zz/Host')), byteArray(jvm, ANON)], (mirror) => {
          const anon = nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>;
          if (anon.fromBootJars || anon.host !== jvm.bootClass('zz/Host')) throw new Error('the anonymous class is flagged or hostless');
          return callWithDefaults(jvm, t, anon, 'call');
        }),
      ),
    on: { outcome: 'ok 42', kinds: [] },
  },
  {
    name: 'an anonymous class of a boot host, under a name the class library never gives one',
    run: (jvm) => runOnThread(jvm, (t) => callBoot(jvm, t, 'zz/Def', 'defineAnon', [jvm.mirror(jvm.bootClass('zz/Host')), byteArray(jvm, one('zz/NotALambda'))], () => 1)),
    on: { outcome: 'java.lang.LinkageError', kinds: ['loading-constraint'] },
  },
  {
    name: 'a class named as reflection\'s accessors and extending their base, defined by an ordinary class loader, is no accessor',
    run: (jvm) =>
      runOnThread(jvm, (t) =>
        newClassLoader(jvm, null, (loader) =>
          unsafeDefine(jvm, t, 'sun/reflect/GeneratedMethodAccessor9999', ACCESSOR, loader, null, (mirror) => callWithDefaults(jvm, t, nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>, 'call')),
        ),
      ),
    on: { outcome: IAE, kinds: ['access'], reasons: ['access/superclass-not-accessible'] },
    countReasons: ['access/superclass-not-accessible', 'access/method-not-accessible'],
  },
  {
    name: 'a disc\'s class extending MagicAccessorImpl calls a private method of the library',
    run: (jvm) => runCorpusCase(jvm, [EVIL], 'call'),
    on: { outcome: IAE, kinds: ['access'], reasons: ['access/superclass-not-accessible'] },
    countReasons: ['access/superclass-not-accessible', 'access/method-not-accessible'],
  },
  {
    name: 'a disc\'s class extending MagicAccessorImpl reads Unsafe.theUnsafe',
    run: (jvm) => runCorpusCase(jvm, [EVIL_UNSAFE], 'unsafe'),
    on: { outcome: IAE, kinds: ['access'], reasons: ['access/superclass-not-accessible'] },
    countReasons: ['access/superclass-not-accessible', 'access/field-not-accessible'],
  },
  {
    name: 'a disc\'s class extending a package-private class of the library',
    run: (jvm) => runCorpusCase(jvm, [SUB], 'call'),
    on: { outcome: IAE, kinds: ['access'], reasons: ['access/superclass-not-accessible'] },
  },
  {
    name: 'a disc\'s class implementing a package-private interface of the library',
    run: (jvm) => runCorpusCase(jvm, [IMPLEMENTER], 'call'),
    on: { outcome: IAE, kinds: ['access'], reasons: ['access/superinterface-not-accessible'] },
  },
  {
    name: 'reflection\'s own accessor, spun for a serialization constructor, still makes its object',
    run: (jvm) => runOnThread(jvm, (t) => callWithDefaults(jvm, t, jvm.bootClass('zz/Ser'), 'make')),
    on: { outcome: 'ok 1', kinds: [], reasons: [] },
  },
  {
    name: 'invokespecial of an instance initialisation method the named class does not declare (only its superclass does)',
    run: (jvm) => runCorpusCase(jvm, [NO_INIT], 'call'),
    on: { outcome: 'java.lang.NoSuchMethodError', kinds: ['class-change'], reasons: ['class-change/init-not-declared'] },
  },
  {
    name: 'an anonymous class of a boot host, named into another package',
    run: (jvm) =>
      runOnThread(jvm, (t) =>
        callBoot(jvm, t, 'zz/Def', 'defineAnon', [jvm.mirror(jvm.bootClass('zz/Host')), byteArray(jvm, ANON_ELSEWHERE)], (mirror) =>
          callWithDefaults(jvm, t, nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>, 'call'),
        ),
      ),
    on: { outcome: 'java.lang.LinkageError', kinds: ['loading-constraint'], reasons: ['loading-constraint/boot-name-not-generated'] },
  },
  {
    name: 'a native method of a disc\'s class, named as one of the library\'s natives',
    run: (jvm) => runCorpusCase(jvm, [NATIVE_TWIN], 'call'),
    on: { outcome: 'java.lang.UnsatisfiedLinkError', kinds: ['access'], reasons: ['access/native-outside-library'] },
    // under count the native is bound and runs, and Unsafe's caller test counts its caller, the disc's own class
    countReasons: ['access/native-outside-library', 'access/unsafe-caller'],
  },
  {
    // a catch type that is no Class constant: ClassFormatError under off, and so under count (when the handler search
    // meets it); under on the method's verification resolves its catch types before it runs, and throws it then
    name: 'a handler whose catch type is no Class constant',
    run: (jvm) => runCorpusCase(jvm, [BAD_CATCH], 'call'),
    on: { outcome: 'java.lang.ClassFormatError', kinds: [], reasons: [] },
    // under count the method runs as under off, the failure counted by its own reason (what on throws)
    countReasons: ['verify/catch-type-not-class'],
  },
  {
    name: 'a class of another loader in a boot package\'s name calls a protected method of the boot class on another receiver',
    run: (jvm) => imposter(jvm, 'protectedCall'),
    on: { outcome: IAE, kinds: ['access'] },
  },
  {
    name: 'a class of another loader in a boot package\'s name calls a package-private method of it',
    run: (jvm) => imposter(jvm, 'packageCall'),
    on: { outcome: IAE, kinds: ['access'] },
  },
  {
    name: 'Unsafe.defineClass into a class loader, in a java package',
    run: (jvm) => runOnThread(jvm, (t) => newClassLoader(jvm, null, (loader) => unsafeDefine(jvm, t, 'java/lang/Zz', one('java/lang/Zz'), loader, null, () => 1))),
    on: { outcome: 'java.lang.SecurityException', kinds: ['access'] },
  },
  {
    name: 'ClassLoader.defineClass in a java package (refused by the class library\'s own Java code, whatever the switch)',
    run: (jvm) =>
      runOnThread(jvm, () =>
        newClassLoader(jvm, null, (loader) => {
          const define = jvm.bootClass('java/lang/ClassLoader').methods.get('defineClass(Ljava/lang/String;[BII)Ljava/lang/Class;')!;
          const bytes = one('java/lang/Zy');
          return new Invoke(define, [loader, jvm.heap.newString('java.lang.Zy'), byteArray(jvm, bytes), 0, bytes.length], () => 1);
        }),
      ),
    on: { outcome: 'java.lang.SecurityException', kinds: [] },
  },
];

/** zz/p/Imposter (in package zz/p, as zz/p/Base of the boot jars) defined in a class loader of its own, then `method`. */
function imposter(jvm: Jvm, method: string): Promise<string> {
  return runOnThread(jvm, (t) =>
    newClassLoader(jvm, null, (loader) => unsafeDefine(jvm, t, 'zz/p/Imposter', IMPOSTER, loader, null, (mirror) => callWithDefaults(jvm, t, nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>, method))),
  );
}

const MODES: readonly KernelMode[] = ['typescript', 'loop'];
/** `off` first: `count` must come to what it came to. */
const SWITCHES: readonly VerifyMode[] = ['off', 'count', 'on'];

for (const mode of MODES) {
  describe(`the rules of resolution and definition, ${mode}`, () => {
    const offOutcomes = new Map<string, string>();
    for (const verify of SWITCHES) {
      describe(`verify: '${verify}'`, () => {
        const refusals: Refusal[] = [];
        let jvm: Jvm;
        beforeAll(async () => {
          jvm = jvmInMode(mode, options(verify, refusals));
          await jvm.boot();
          refusals.length = 0;
        }, 120_000);
        afterAll(() => jvm?.dispose());

        it('boots the class library with nothing refused', () => {
          expect(jvm.verify).toBe(verify);
          expect(jvm.verifyStats().refused).toBe(0);
        });

        for (const k of CASES) {
          const skip = verify !== 'on' && k.fatalOffIn?.includes(mode) === true;
          it.skipIf(skip)(k.name, async () => {
            const before = jvm.verifyStats().refused;
            refusals.length = 0;
            const outcome = await k.run(jvm);
            const run: Run = { outcome, refusals: [...refusals] };
            expect(jvm.verifyStats().refused - before).toBe(run.refusals.length);
            if (verify === 'off') {
              expect(run.refusals).toEqual([]);
              offOutcomes.set(k.name, outcome);
            } else {
              expect(run.refusals.map((r) => r.kind)).toEqual(verify === 'count' && k.countReasons ? k.countReasons.map((r) => r.split('/')[0]) : k.on.kinds);
              const reasons = verify === 'count' ? (k.countReasons ?? k.on.reasons) : k.on.reasons;
              if (reasons !== undefined) expect(run.refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(reasons);
              for (const r of run.refusals) expect(r.classHash).toMatch(/^[0-9a-f]{16}$/);
              if (verify === 'on') expect(outcome).toBe(k.on.outcome);
              else expect(outcome).toBe(offOutcomes.get(k.name));
            }
          }, 60_000);
        }

        it('marks the class reflection spins for a serialization constructor as reflection\'s accessor, and nothing else', async () => {
          const made: ReturnType<Jvm['bootClass']>[] = [];
          const define = jvm.loader.define.bind(jvm.loader);
          jvm.loader.define = (...a: Parameters<typeof define>) => {
            const c = define(...a);
            made.push(c);
            return c;
          };
          try {
            expect(await runOnThread(jvm, (t) => callWithDefaults(jvm, t, jvm.bootClass('zz/Ser'), 'make'))).toBe('ok 1');
            expect(await runCorpusCase(jvm, [one('x/Plain')], 'x')).toBe('ok 1');
          } finally {
            jvm.loader.define = define;
          }
          const accessors = made.filter((c) => c.reflectionAccessor);
          expect(accessors.map((c) => /^sun\/reflect\/GeneratedSerializationConstructorAccessor[0-9]+$/.test(c.name))).toEqual([true]);
          expect(accessors[0]!.loader).not.toBeNull();
          expect(accessors[0]!.fromBootJars).toBe(false);
          expect(made.some((c) => c.name === 'x/Plain' && !c.reflectionAccessor)).toBe(true);
        });

        it('binds no intrinsic to a class defined at run time into the bootstrap loader under a class library name', async () => {
          if (verify === 'on') return; // refused (the name is the jars')
          const outcome = await runOnThread(jvm, (t) => unsafeDefine(jvm, t, 'java/math/BigInteger', BIG_INTEGER, null, null, (mirror) => {
            const made = nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>;
            const mm = made.methods.get('implMulAdd([I[IIII)I')!;
            return [made.fromBootJars, made.loader === null, mm.intrinsic === undefined].map(Number).join('') as unknown as NativeResult;
          }));
          expect(outcome).toBe('ok 011');
          // the class the jars hold, as a boot class, has it
          expect(jvm.bootClass('java/lang/String').methods.get('hashCode()I')!.intrinsic).toBeDefined();
          expect(jvm.bootClass('java/lang/String').fromBootJars).toBe(true);
        });
      });
    }
  });
}

describe('ClassLoader.checkPackageAccess under a security manager', () => {
  for (const mode of MODES) {
    const outcomes = new Map<VerifyMode, string>();
    for (const verify of SWITCHES) {
      it(`is called for a class of a loader with a protection domain that names a sun.* class (${mode}, ${verify})`, async () => {
        const refusals: Refusal[] = [];
        // on the JDK's class path alone: libbluray's FileInputStream logs through natives of its own
        const jvm = jvmInMode(mode, options(verify, refusals, [RT, TEST_JAR]));
        try {
          await jvm.boot();
          const outcome = await runOnThread(jvm, (t) =>
            callBoot(jvm, t, 'zz/Def', 'install', [], () =>
              callBoot(jvm, t, 'zz/Def', 'domain', [], (pd) =>
                newClassLoader(jvm, null, (loader) =>
                  unsafeDefine(jvm, t, 'zz/q/Probe', PROBE, loader, pd as JObject, (mirror) => callWithDefaults(jvm, t, nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>, 'touch')),
                ),
              ),
            ),
          );
          outcomes.set(verify, outcome);
          if (verify === 'off') expect(refusals).toEqual([]);
          else expect(refusals.map((r) => `${r.kind} ${r.reason}`)).toEqual(['access package-access']);
          if (verify === 'on') expect(outcome).toBe('java.security.AccessControlException');
          else expect(outcome).toBe('ok 1');
        } finally {
          jvm.dispose();
        }
      }, 120_000);
    }
  }
});

describe('ClassLoader.checkPackageAccess for a superinterface, under a security manager', () => {
  for (const mode of MODES) {
    for (const verify of SWITCHES) {
      it(`is called as a class of a loader with a protection domain links to a sun.* interface (${mode}, ${verify})`, async () => {
        const refusals: Refusal[] = [];
        const jvm = jvmInMode(mode, options(verify, refusals, [RT, TEST_JAR]));
        try {
          await jvm.boot();
          const outcome = await runOnThread(jvm, (t) =>
            callBoot(jvm, t, 'zz/Def', 'install', [], () =>
              callBoot(jvm, t, 'zz/Def', 'domain', [], (pd) =>
                newClassLoader(jvm, null, (loader) =>
                  unsafeDefine(jvm, t, 'zz/q/Handler', RESTRICTED_SUPER, loader, pd as JObject, (mirror) => callWithDefaults(jvm, t, nativeData(mirror as JObject) as ReturnType<Jvm['bootClass']>, 'x')),
                ),
              ),
            ),
          );
          if (verify === 'off') expect(refusals).toEqual([]);
          else expect(refusals.map((r) => `${r.kind}/${r.reason}`)).toEqual(['access/package-access']);
          expect(outcome).toBe(verify === 'on' ? 'java.security.AccessControlException' : 'ok 1');
        } finally {
          jvm.dispose();
        }
      }, 120_000);
    }
  }
});

describe('the class library\'s trust', () => {
  it('is minted by no code of the package but the boot jars\' loading: nothing under packages/bdj/src calls defineLibraryClass', () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const callers: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const at = join(dir, e.name);
        if (e.isDirectory()) walk(at);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && /\.defineLibraryClass\(/.test(readFileSync(at, 'utf8'))) callers.push(at.slice(root.length));
      }
    };
    walk(join(root, 'src'));
    expect(callers).toEqual([]);
  });
});

describe('the conformance programs that use reflection, lambdas and access control, verifying', () => {
  for (const mode of MODES) {
    it.each([
      ['Reflect', [...LIBRARY, CONFORMANCE]],
      ['FieldReflect', [...LIBRARY, CONFORMANCE]],
      ['Lambdas', [RT, CONFORMANCE]],
      ['Security', [RT, CONFORMANCE]],
    ] as const)(`%s prints what HotSpot prints (${mode})`, async (name, jars) => {
      const refusals: Refusal[] = [];
      let out = '';
      const opts = { ...options('on', refusals, [...jars]), stdout: (s: string) => void (out += s) };
      const jvm = jvmInMode(mode, opts);
      try {
        await jvm.boot();
        const args = jvm.heap.newArray(jvm.loader.arrayOf(jvm.bootClass('java/lang/String')), 0);
        await jvm.callStatic(`conformance/${name}`, 'main', '([Ljava/lang/String;)V', [args]);
        expect(out).toBe(new TextDecoder().decode(file(`../../../../tests/bdj/conformance/${name}.out`)));
        expect(refusals).toEqual([]);
      } finally {
        jvm.dispose();
      }
    }, 120_000);
  }
});

describe('the names the bootstrap loader takes at run time', () => {
  it('match no name a class of the boot jars names and the jars lack, in a Class constant or a descriptor', () => {
    const held = new Set<string>();
    const named = new Set<string>();
    for (const jar of LIBRARY) {
      const zip = ZipArchive.open(jar);
      for (const entry of zip.names) {
        if (!entry.endsWith('.class')) continue;
        held.add(entry.slice(0, -'.class'.length));
        const cf = parseClassFile(zip.read(entry)!);
        for (const e of cf.cp) {
          if (e?.tag !== 'utf8') continue;
          // every class name in any string of the pool: a Class constant's name, or one inside a descriptor
          for (const x of e.value.matchAll(/L([^;()[]+);/g)) named.add(x[1]!);
          if (!e.value.includes('(') && !e.value.includes(';') && !e.value.includes(' ')) named.add(e.value.replace(/^\[+L?/, ''));
        }
      }
    }
    const missing = [...named].filter((n) => !held.has(n));
    expect(missing.length).toBeGreaterThan(793);
    expect(missing.filter((n) => bootGeneratedName(n, null) || /\$\$Lambda\$[0-9]+$/.test(n))).toEqual([]);
    // the shapes do take what the class library was measured defining
    for (const n of ['java/lang/invoke/BoundMethodHandle$Species_LL', 'java/lang/invoke/BoundMethodHandle$Species_L3', 'com/sun/proxy/$Proxy0']) expect(bootGeneratedName(n, null), n).toBe(true);
    expect(bootGeneratedName('java/util/stream/Collectors$$Lambda$12', 'java/util/stream/Collectors')).toBe(true);
    // an anonymous class takes its host's name and package, never another's
    expect(bootGeneratedName('java/lang/Zq$$Lambda$1', 'zz/Host')).toBe(false);
    expect(bootGeneratedName('zz/Host$$Lambda$1', 'zz/Host')).toBe(true);
    expect(bootGeneratedName('zz/Host$Inner$$Lambda$1', 'zz/Host')).toBe(false);
    expect(bootGeneratedName('java/lang/invoke/BoundMethodHandle$Species_L', null)).toBe(true);
    expect(held.has('java/lang/invoke/BoundMethodHandle$Species_L')).toBe(true);
  });
});

describe('the class hash', () => {
  it('is the tools\' FNV-1a 64 of the class file', () => {
    for (const b of [HOST, DEF, new Uint8Array(0)]) expect(fnv64Hex(b)).toBe(toolClassHash(b));
  });

  it('names a class of the boot jars by its bytes in the jar', () => {
    const refusals: Refusal[] = [];
    const jvm = jvmInMode('typescript', options('count', refusals));
    try {
      const host = jvm.bootClass('zz/Host');
      expect(classHash(host)).toBe(fnv64Hex(HOST));
      expect(classHash(jvm.loader.arrayOf(host))).toBe(fnv64Hex(HOST));
    } finally {
      jvm.dispose();
    }
  });
});

describe('BDJ_VERIFY', () => {
  it('sets the switch of a JVM made without one', async () => {
    const { verifyRequested } = await import('./jvm');
    const env = process.env;
    const was = env['BDJ_VERIFY'];
    try {
      env['BDJ_VERIFY'] = 'count';
      expect(verifyRequested()).toBe('count');
      env['BDJ_VERIFY'] = 'nonsense';
      expect(verifyRequested()).toBeUndefined();
    } finally {
      if (was === undefined) delete env['BDJ_VERIFY'];
      else env['BDJ_VERIFY'] = was;
    }
  });
});
