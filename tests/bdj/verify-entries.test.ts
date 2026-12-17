/*
 * Original code for Seikou: every way into a method's bytecode passes the verifier first
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.1a (a)), in the TypeScript interpreter and on the
 * C loop: a method that fails verification throws VerifyError from each entry with none of its instructions carried
 * out; a verification that has to wait for a Java class loader leaves nothing of the call behind and is made again
 * from its start; a class that cannot be loaded throws what the load threw and keeps no verdict. Written from the Java
 * Virtual Machine Specification, Java SE 8 (4.10, 5.3, 6.5).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Invoke, PendingThrow, andThen, type NativeResult } from '@seikou/bdj/jvm/interpreter';
import { loadFailure } from '@seikou/bdj/jvm/verify/verified';
import type { Jvm, VerifyMode } from '@seikou/bdj/jvm/jvm';
import { externalName, type JClass } from '@seikou/bdj/jvm/loader';
import { classOf, getStatic } from '@seikou/bdj/jvm/object';
import { JavaThrowable, type JObject } from '@seikou/bdj/jvm/values';
import { callWithDefaults, javaErrors, jvmInMode, newClassLoader, runOnThread } from '../helpers/bdj-modes';
import { assembleClass, type AsmMethod, type Const } from '../helpers/jvm-asm';

const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
const LIBRARY = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));

const ACONST_NULL = 0x01, ICONST_0 = 0x03, ICONST_1 = 0x04, BIPUSH = 0x10, LDC_W = 0x13, ILOAD_0 = 0x1a, ALOAD_0 = 0x2a;
const ISTORE_0 = 0x3b, POP = 0x57, DUP = 0x59, IADD = 0x60, IINC = 0x84, IFEQ = 0x99, GOTO = 0xa7, RET = 0xa9;
const IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1, GETSTATIC = 0xb2, PUTSTATIC = 0xb3, GETFIELD = 0xb4;
const INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, NEW = 0xbb, ANEWARRAY = 0xbd, ATHROW = 0xbf;
const CHECKCAST = 0xc0;

type Item = number | { readonly c: Const } | { readonly c1: Const } | { readonly l: string } | { readonly j: number; readonly to: string };

/** Code with labels: `{ l }` marks a place, `{ j, to }` is a branch instruction of three bytes to a label. */
function code(items: readonly Item[]): { code: (number | { c: Const } | { c1: Const })[]; at: Record<string, number> } {
  const at: Record<string, number> = {};
  let pc = 0;
  for (const i of items) {
    if (typeof i === 'number') pc++;
    else if ('l' in i) at[i.l] = pc;
    else if ('j' in i) pc += 3;
    else pc += 'c' in i ? 2 : 1;
  }
  const out: (number | { c: Const } | { c1: Const })[] = [];
  pc = 0;
  for (const i of items) {
    if (typeof i === 'number') {
      out.push(i);
      pc++;
    } else if ('l' in i) continue;
    else if ('j' in i) {
      const d = at[i.to]! - pc;
      out.push(i.j, (d >> 8) & 0xff, d & 0xff);
      pc += 3;
    } else {
      out.push(i);
      pc += 'c' in i ? 2 : 1;
    }
  }
  return { code: out, at };
}

const c = (k: Const): { c: Const } => ({ c: k });
const m = (o: string, n: string, d: string): { c: Const } => c(['method', o, n, d]);
const f = (o: string, n: string, d: string): { c: Const } => c(['field', o, n, d]);
const cls = (n: string): { c: Const } => c(['class', n]);
const init = (sup = 'java/lang/Object'): AsmMethod => ({ name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, m(sup, '<init>', '()V'), RETURN] });
/** The counter every bad method bumps with its first instructions. */
const COUNTER = assembleClass('x/Cnt', [], [['n', 'I']]);
const BUMP: Item[] = [GETSTATIC, f('x/Cnt', 'n', 'I'), ICONST_1, IADD, PUTSTATIC, f('x/Cnt', 'n', 'I')];
/** Bumps the counter, then throws an int: no verifier accepts it (an athrow of something that is no reference). */
const BAD: Item[] = [...BUMP, ICONST_0, ATHROW];
/** `body` with handlers given by label, as a method of `cls`. */
function method(name: string, desc: string, items: readonly Item[], handlers: readonly (readonly [string, string, string, string | null])[] = [], access = 0x0009): AsmMethod {
  const { code: bytes, at } = code(items);
  return { name, desc, access, code: bytes, maxStack: 8, maxLocals: 4, handlers: handlers.map(([s, e, h, t]) => [at[s]!, at[e]!, at[h]!, t] as const) };
}
/** Calls `call` twice, each in a handler for `caught`; answers how many times it was caught. */
function twice(call: readonly Item[], caught: string, name = 'go'): AsmMethod {
  return method(name, '()I', [
    ICONST_0, ISTORE_0,
    { l: 's1' }, ...call, { l: 'e1' }, { j: GOTO, to: 'n1' }, { l: 'h1' }, POP, IINC, 0, 1,
    { l: 'n1' }, { l: 's2' }, ...call, { l: 'e2' }, { j: GOTO, to: 'out' }, { l: 'h2' }, POP, IINC, 0, 1,
    { l: 'out' }, ILOAD_0, IRETURN,
  ], [['s1', 'e1', 'h1', caught], ['s2', 'e2', 'h2', caught]]);
}

interface Run {
  readonly outcome: string;
  readonly counter: number;
  readonly refused: number;
  readonly verifyRefusals: number;
  readonly stderr: string;
  readonly jvm: Jvm;
  readonly loader: JObject;
}

/**
 * The classes `files` defined in a new class loader whose parent is the bootstrap loader (the counter first, then in
 * order), then static `go` of `main` called; the JVM, in `mode` with `verify`, is disposed after `check`.
 */
async function scenario(mode: 'typescript' | 'loop', verify: VerifyMode, files: readonly Uint8Array[], main: string, check: (r: Run) => void, entry = 'go'): Promise<void> {
  let stderr = '';
  const jvm = jvmInMode(mode, {
    bootJars: LIBRARY,
    nowMs: () => Date.now(),
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: (s) => (stderr += s),
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
    verify,
  });
  try {
    await jvm.boot();
    let loader: JObject | null = null;
    const all = [COUNTER, ...files];
    const outcome = await runOnThread(jvm, (t) =>
      newClassLoader(jvm, null, (l) => {
        loader = l;
        const from = (i: number): NativeResult =>
          i === all.length
            ? callWithDefaults(jvm, t, jvm.loader.findLoaded(l, main)!, entry)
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
    const cnt = jvm.loader.findLoaded(loader!, 'x/Cnt')!;
    const stats = jvm.verifyStats();
    const verifyRefusals = [...stats.byReason].filter(([k]) => k.startsWith('verify:')).reduce((n, [, v]) => n + v, 0);
    check({ outcome, counter: getStatic(cnt, cnt.findField('n', 'I')!) as number, refused: stats.refused, verifyRefusals, stderr, jvm, loader: loader! });
  } finally {
    jvm.dispose();
  }
}

/** One way into a bad method's code: the classes that make it, the class whose `go` takes it. */
interface Entry {
  readonly name: string;
  readonly files: readonly Uint8Array[];
  readonly main: string;
  /** What `go` answers under `on`. */
  readonly on: (r: Run) => void;
  /** The static method called; `go` when absent. */
  readonly entry?: string;
}

const BAD_CLASS = assembleClass('x/B', [method('bad', '()I', BAD)]);
const ENTRIES: readonly Entry[] = [
  {
    name: 'an Invoke the runtime makes (complete)',
    files: [BAD_CLASS],
    main: 'x/B',
    entry: 'bad',
    on: (r) => expect(r.outcome).toBe('java.lang.VerifyError'),
  },
  {
    name: 'invokestatic, twice (the second through the quick form)',
    files: [BAD_CLASS, assembleClass('x/C', [twice([INVOKESTATIC, m('x/B', 'bad', '()I'), POP], 'java/lang/VerifyError')])],
    main: 'x/C',
    on: (r) => expect(r.outcome).toBe('ok 2'),
  },
  {
    name: 'a frameless constructor chaining to one that fails verification',
    files: [
      // x/TA's constructor calls no constructor of its superclass: refused (`constructor`)
      assembleClass('x/TA', [{ name: '<init>', desc: '()V', access: 1, code: [RETURN] }]),
      assembleClass('x/TB', [init('x/TA')], [], 'x/TA'),
      assembleClass('x/C', [twice([NEW, cls('x/TB'), DUP, INVOKESPECIAL, m('x/TB', '<init>', '()V'), POP], 'java/lang/VerifyError')]),
    ],
    main: 'x/C',
    on: (r) => expect(r.outcome).toBe('ok 2'),
  },
  {
    name: 'a method of a frameless shape (a field getter) that fails verification',
    files: [
      assembleClass('x/TG', [
        init(),
        // an Object field returned as an int: refused
        { name: 'bad', desc: '()I', access: 1, code: [ALOAD_0, GETFIELD, f('x/TG', 'o', 'Ljava/lang/Object;'), IRETURN] },
        // reads the field first, so that the getter's constant is resolved before it is called
        method('go', '()I', [
          NEW, cls('x/TG'), DUP, INVOKESPECIAL, m('x/TG', '<init>', '()V'), GETFIELD, f('x/TG', 'o', 'Ljava/lang/Object;'), POP,
          INVOKESTATIC, m('x/TG', 'calls', '()I'), IRETURN,
        ]),
        twice([NEW, cls('x/TG'), DUP, INVOKESPECIAL, m('x/TG', '<init>', '()V'), INVOKEVIRTUAL, m('x/TG', 'bad', '()I'), POP], 'java/lang/VerifyError', 'calls'),
      ], [], 'java/lang/Object', { instanceFields: [['o', 'Ljava/lang/Object;']] }),
    ],
    main: 'x/TG',
    on: (r) => expect(r.outcome).toBe('ok 2'),
  },
  {
    name: 'reflection (Method.invoke)',
    files: [
      BAD_CLASS,
      assembleClass('x/C', [method('go', '()I', [
        LDC_W, cls('x/B'), LDC_W, c(['string', 'bad']), ICONST_0, ANEWARRAY, cls('java/lang/Class'),
        INVOKEVIRTUAL, m('java/lang/Class', 'getDeclaredMethod', '(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;'),
        ACONST_NULL, ICONST_0, ANEWARRAY, cls('java/lang/Object'),
        INVOKEVIRTUAL, m('java/lang/reflect/Method', 'invoke', '(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;'), POP, ICONST_1, IRETURN,
      ])]),
    ],
    main: 'x/C',
    // reflection hands an error of the method's on, wrapped as Method.invoke wraps what the method throws
    on: (r) => expect(r.outcome).toMatch(/^java\.lang\.(VerifyError|reflect\.InvocationTargetException)$/),
  },
  {
    name: 'a method handle (findStatic, invokeExact)',
    files: [
      BAD_CLASS,
      assembleClass('x/C', [method('go', '()I', [
        INVOKESTATIC, m('java/lang/invoke/MethodHandles', 'lookup', '()Ljava/lang/invoke/MethodHandles$Lookup;'),
        LDC_W, cls('x/B'), LDC_W, c(['string', 'bad']),
        GETSTATIC, f('java/lang/Integer', 'TYPE', 'Ljava/lang/Class;'),
        INVOKESTATIC, m('java/lang/invoke/MethodType', 'methodType', '(Ljava/lang/Class;)Ljava/lang/invoke/MethodType;'),
        INVOKEVIRTUAL, m('java/lang/invoke/MethodHandles$Lookup', 'findStatic', '(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/invoke/MethodType;)Ljava/lang/invoke/MethodHandle;'),
        INVOKEVIRTUAL, m('java/lang/invoke/MethodHandle', 'invokeExact', '()I'), IRETURN,
      ])]),
    ],
    main: 'x/C',
    on: (r) => expect(r.outcome).toBe('java.lang.VerifyError'),
  },
  {
    name: 'a class initialiser',
    files: [
      assembleClass('x/CI', [method('<clinit>', '()V', BAD, [], 0x0008)], [['v', 'I']]),
      assembleClass('x/C', [method('go', '()I', [GETSTATIC, f('x/CI', 'v', 'I'), IRETURN])]),
    ],
    main: 'x/C',
    on: (r) => expect(r.outcome).toBe('java.lang.VerifyError'),
  },
  {
    name: 'a thread\'s run',
    files: [
      assembleClass('x/TH', [init('java/lang/Thread'), method('run', '()V', BAD, [], 0x0001)], [], 'java/lang/Thread'),
      assembleClass('x/C', [method('go', '()I', [
        NEW, cls('x/TH'), DUP, INVOKESPECIAL, m('x/TH', '<init>', '()V'), DUP,
        INVOKEVIRTUAL, m('java/lang/Thread', 'start', '()V'), INVOKEVIRTUAL, m('java/lang/Thread', 'join', '()V'), ICONST_1, IRETURN,
      ])]),
    ],
    main: 'x/C',
    on: (r) => {
      expect(r.outcome).toBe('ok 1');
      expect(r.stderr).toMatch(/VerifyError/);
    },
  },
  {
    name: 'a native\'s call into Java (AccessController.doPrivileged)',
    files: [
      assembleClass('x/PA', [init(), method('run', '()Ljava/lang/Object;', BAD, [], 0x0001)], [], 'java/lang/Object', { interfaces: ['java/security/PrivilegedAction'] }),
      assembleClass('x/C', [method('go', '()I', [
        NEW, cls('x/PA'), DUP, INVOKESPECIAL, m('x/PA', '<init>', '()V'),
        INVOKESTATIC, m('java/security/AccessController', 'doPrivileged', '(Ljava/security/PrivilegedAction;)Ljava/lang/Object;'), POP, ICONST_1, IRETURN,
      ])]),
    ],
    main: 'x/C',
    on: (r) => expect(r.outcome).toBe('java.lang.VerifyError'),
  },
];

for (const mode of ['typescript', 'loop'] as const) {
  describe(`every way into a method's code verifies it first (${mode})`, () => {
    for (const e of ENTRIES) {
      it(`${e.name}: VerifyError under on, nothing of the method carried out`, async () => {
        await scenario(mode, 'on', e.files, e.main, (r) => {
          e.on(r);
          expect(r.counter).toBe(0);
          expect(r.verifyRefusals).toBeGreaterThan(0);
        }, e.entry);
      }, 60_000);
    }

    it('under count, the bad method runs as it always did and the refusal is counted', async () => {
      // a constructor that calls no constructor of its superclass: refused (`constructor`), and harmless to run
      const k = assembleClass('x/K', [{ name: '<init>', desc: '()V', access: 1, code: [...(BUMP as never[]), RETURN] }]);
      const caller = assembleClass('x/C', [method('go', '()I', [NEW, cls('x/K'), DUP, INVOKESPECIAL, m('x/K', '<init>', '()V'), POP, NEW, cls('x/K'), DUP, INVOKESPECIAL, m('x/K', '<init>', '()V'), POP, ICONST_1, IRETURN])]);
      await scenario(mode, 'count', [k, caller], 'x/C', (r) => {
        expect(r.outcome).toBe('ok 1');
        expect(r.counter).toBe(2);
        expect(r.jvm.verifyStats().byReason.get('verify:constructor')).toBe(1);
        expect(r.refused).toBe(1);
      });
    }, 60_000);

    it('a verification that waits for the class loader leaves no frame and no monitor, and the call is made once', async () => {
      // String and Boolean meet: the verifier needs both classes, which this loader has not been asked for yet
      const pending = assembleClass('x/PL', [
        { ...method('m', '(Z)Ljava/lang/Object;', [...BUMP, ILOAD_0, { j: IFEQ, to: 'a' }, LDC_W, c(['string', 's']), { j: GOTO, to: 'join' }, { l: 'a' }, GETSTATIC, f('java/lang/Boolean', 'TRUE', 'Ljava/lang/Boolean;'), { l: 'join' }, ARETURN]), access: 0x0029 },
      ]);
      const caller = assembleClass('x/C', [method('go', '()I', [
        ICONST_1, INVOKESTATIC, m('x/PL', 'm', '(Z)Ljava/lang/Object;'), POP,
        LDC_W, cls('x/PL'), INVOKESTATIC, m('java/lang/Thread', 'holdsLock', '(Ljava/lang/Object;)Z'), IRETURN,
      ])]);
      await scenario(mode, 'on', [pending, caller], 'x/C', (r) => {
        expect(r.outcome).toBe('ok 0');
        expect(r.counter).toBe(1);
        expect(r.refused).toBe(0);
        // the verifier asked the class loader for the classes it needed
        expect(r.jvm.loader.findLoaded(r.loader, 'java/lang/Boolean')).not.toBe(null);
      });
    }, 60_000);

    it('a class that cannot be loaded: what the load threw, each time, and no verdict kept', async () => {
      const missing = assembleClass('x/PM', [method('m', '(Z)Ljava/lang/Object;', [ILOAD_0, { j: IFEQ, to: 'a' }, LDC_W, c(['string', 's']), { j: GOTO, to: 'join' }, { l: 'a' }, ACONST_NULL, CHECKCAST, cls('x/Missing'), { l: 'join' }, ARETURN])]);
      const caller = assembleClass('x/C', [twice([ICONST_1, INVOKESTATIC, m('x/PM', 'm', '(Z)Ljava/lang/Object;'), POP], 'java/lang/NoClassDefFoundError')]);
      await scenario(mode, 'on', [missing, caller], 'x/C', (r) => {
        expect(r.outcome).toBe('ok 2');
        expect(r.refused).toBe(0);
        expect(r.jvm.loader.findLoaded(r.loader, 'x/PM')!.methods.get('m(Z)Ljava/lang/Object;')!.verdict).toBe(undefined);
      });
    }, 60_000);

    it('a handler whose catch type the verifier loads first catches a subclass thrown later', async () => {
      const ex = assembleClass('x/MyEx', [init('java/lang/IllegalStateException')], [], 'java/lang/IllegalStateException');
      const thrower = assembleClass('x/T', [method('fire', '()V', [NEW, cls('x/MyEx'), DUP, INVOKESPECIAL, m('x/MyEx', '<init>', '()V'), ATHROW])]);
      const caller = assembleClass('x/C', [method('go', '()I', [{ l: 's' }, INVOKESTATIC, m('x/T', 'fire', '()V'), { l: 'e' }, ICONST_0, IRETURN, { l: 'h' }, POP, ICONST_1, IRETURN], [['s', 'e', 'h', 'java/lang/RuntimeException']])]);
      await scenario(mode, 'on', [ex, thrower, caller], 'x/C', (r) => {
        expect(r.outcome).toBe('ok 1');
        expect(r.refused).toBe(0);
      });
    }, 60_000);

    it('a catch type is resolved by the verifier, so a loader that later defines its own class of the name is refused', async () => {
      // the shape a by-name match let through: loader 1's handler names y/Ex, which it has not loaded when loader 2's
      // y/Ex is thrown; loader 1 then defines a y/Ex of its own and reads the object caught at that class's layout
      await twoLoaders(mode, (r) => {
        expect(r.go1).toBe('ok 1');
        expect(r.defineOwn).toBe('java.lang.LinkageError');
        expect(r.go2).not.toMatch(/^ok /);
      });
    }, 60_000);

    it('a disc class named as reflection\'s generated accessor is verified, and refused when its code is bad', async () => {
      const named = assembleClass('sun/reflect/GeneratedSerializationConstructorAccessor7', [method('bad', '()I', BAD), method('go', '()I', [INVOKESTATIC, m('sun/reflect/GeneratedSerializationConstructorAccessor7', 'bad', '()I'), IRETURN])]);
      await scenario(mode, 'on', [named], 'sun/reflect/GeneratedSerializationConstructorAccessor7', (r) => {
        expect(r.outcome).toBe('java.lang.VerifyError');
        expect(r.counter).toBe(0);
      });
    }, 60_000);

    it('a disc class extending reflection\'s accessor base is verified, and its bad code counted', async () => {
      const sub = assembleClass('x/Acc', [method('bad', '()I', BAD), method('go', '()I', [INVOKESTATIC, m('x/Acc', 'bad', '()I'), IRETURN])], [], 'sun/reflect/SerializationConstructorAccessorImpl', { access: 0x0421 });
      // under count the class links (its superclass's access refused and counted, not thrown) and its method runs
      await scenario(mode, 'count', [sub], 'x/Acc', (r) => {
        expect(r.counter).toBe(1);
        expect(r.jvm.verifyStats().byReason.get('verify:wrong-type')).toBe(1);
      });
      // under on, it never links
      await scenario(mode, 'on', [sub], 'x/Acc', (r) => {
        expect(r.outcome).toMatch(/^java\.lang\.(IllegalAccessError|VerifyError)$/);
        expect(r.counter).toBe(0);
      });
    }, 60_000);

    it('ret through an int that is no return address throws VerifyError, verifier off', async () => {
      // pc 0 bipush 7, 2 istore_0, 3 ret 0, 5 iconst_0, 6 ireturn, 7: the counter bumped, 1 returned
      const forged = assembleClass('x/R', [{ name: 'go', desc: '()I', access: 0x0009, code: [BIPUSH, 7, ISTORE_0, RET, 0, ICONST_0, IRETURN, ...(BUMP as never[]), ICONST_1, IRETURN], maxStack: 4, maxLocals: 2 }], [], 'java/lang/Object', { major: 49 });
      await scenario(mode, 'off', [forged], 'x/R', (r) => {
        expect(r.outcome).toBe('java.lang.VerifyError');
        expect(r.counter).toBe(0);
      });
    }, 60_000);
  });
}

/** What loader 1's three steps came to in `twoLoaders`. */
interface TwoLoaders {
  readonly go1: string;
  readonly defineOwn: string;
  readonly go2: string;
}

/**
 * Loader 2 defines y/Ex (an Object field) and y/T, which throws one; loader 1 delegates every name it does not define
 * to loader 2 and defines x/D2, whose go1 catches y/Ex around y/T.fire and keeps what it caught, and whose go2 reads
 * the int field of loader 1's own y/Ex, which loader 1 then tries to define. Run under `on`.
 */
async function twoLoaders(mode: 'typescript' | 'loop', check: (r: TwoLoaders) => void): Promise<void> {
  const CL = 'java/lang/ClassLoader';
  const deleg = assembleClass('zz/Deleg', [
    { name: '<init>', desc: `(L${CL};)V`, access: 1, code: [ALOAD_0, ACONST_NULL, INVOKESPECIAL, m(CL, '<init>', `(L${CL};)V`), ALOAD_0, 0x2b, 0xb5, f('zz/Deleg', 'other', `L${CL};`), RETURN] },
    { name: 'loadClass', desc: '(Ljava/lang/String;)Ljava/lang/Class;', access: 1, code: [ALOAD_0, 0x2b, INVOKEVIRTUAL, m(CL, 'findLoadedClass', '(Ljava/lang/String;)Ljava/lang/Class;'), DUP, 0xc6, 0, 4, ARETURN, POP, ALOAD_0, GETFIELD, f('zz/Deleg', 'other', `L${CL};`), 0x2b, INVOKEVIRTUAL, m(CL, 'loadClass', '(Ljava/lang/String;)Ljava/lang/Class;'), ARETURN] },
  ], [], CL, { instanceFields: [['other', `L${CL};`]] });
  const exB = assembleClass('y/Ex', [{ name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, m('java/lang/RuntimeException', '<init>', '()V'), ALOAD_0, ALOAD_0, 0xb5, f('y/Ex', 'o', 'Ljava/lang/Object;'), RETURN] }], [], 'java/lang/RuntimeException', { instanceFields: [['o', 'Ljava/lang/Object;']] });
  const t = assembleClass('y/T', [method('fire', '()V', [NEW, cls('y/Ex'), DUP, INVOKESPECIAL, m('y/Ex', '<init>', '()V'), ATHROW])]);
  const exA = assembleClass('y/Ex', [init('java/lang/RuntimeException')], [], 'java/lang/RuntimeException', { instanceFields: [['v', 'I']] });
  const d2 = assembleClass('x/D2', [
    method('go1', '()I', [{ l: 's' }, INVOKESTATIC, m('y/T', 'fire', '()V'), { l: 'e' }, ICONST_0, IRETURN, { l: 'h' }, PUTSTATIC, f('x/D2', 'e', 'Ly/Ex;'), ICONST_1, IRETURN], [['s', 'e', 'h', 'y/Ex']]),
    method('go2', '()I', [GETSTATIC, f('x/D2', 'e', 'Ly/Ex;'), GETFIELD, f('y/Ex', 'v', 'I'), IRETURN]),
  ], [['e', 'Ly/Ex;']]);
  const jvm = jvmInMode(mode, {
    bootJars: [...LIBRARY, (await import('../helpers/jvm-asm')).storedZip([['zz/Deleg.class', deleg]])],
    nowMs: () => Date.now(),
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
    verify: 'on',
  });
  try {
    await jvm.boot();
    const results: string[] = [];
    await runOnThread(jvm, (th) =>
      newClassLoader(jvm, null, (l2) => {
        const d = jvm.bootClass('zz/Deleg');
        const l1 = jvm.heap.newObject(d);
        return new Invoke(d.methods.get(`<init>(L${CL};)V`)!, [l1, l2], () => {
          const define = (bytes: Uint8Array, loader: JObject): NativeResult =>
            javaErrors(() => {
              jvm.loader.define(jvm.loader.className(bytes), bytes, loader, null);
              return undefined;
            });
          const call = (name: string): NativeResult => {
            const k: JClass = jvm.loader.findLoaded(l1, 'x/D2')!;
            return callWithDefaults(jvm, th, k, name);
          };
          const record = (r: NativeResult): NativeResult =>
            andThen(
              javaErrors(() => r),
              (v) => (results.push(`ok ${String(v)}`), undefined),
              (e) => (results.push(describeClass(jvm, e)), undefined),
            );
          return andThen(define(exB, l2), () =>
            andThen(define(t, l2), () =>
              andThen(define(d2, l1), () =>
                andThen(record(call('go1')), () => andThen(record(define(exA, l1)), () => record(call('go2'))))),
            ),
          );
        });
      }),
    );
    check({ go1: results[0]!, defineOwn: results[1]!, go2: results[2]! });
  } finally {
    jvm.dispose();
  }
}

/** The external name of a Java exception's class. */
function describeClass(_jvm: Jvm, e: JObject): string {
  return externalName(classOf(e).name);
}

const NOP = 0x00, ICONST_2 = 0x05, ICONST_3 = 0x06, INVOKEVIRTUAL_ = 0xb6, ANEWARRAY_ = 0xbd, ATHROW_ = 0xbf;

/** x/K.a: a handler for x/Missing (no loader has it) over a nop; answers 1. x/K.b: the same handler, then one for IllegalStateException, over code that throws one; answers 3. */
const MISSING_CATCH = assembleClass('x/K', [
  method('a', '()I', [{ l: 's' }, NOP, { l: 'e' }, ICONST_1, IRETURN, { l: 'h' }, POP, ICONST_2, IRETURN], [['s', 'e', 'h', 'x/Missing']]),
  method('b', '()I', [
    { l: 's' }, NEW, cls('java/lang/IllegalStateException'), DUP, INVOKESPECIAL, m('java/lang/IllegalStateException', '<init>', '()V'), ATHROW_, { l: 'e' },
    { l: 'h' }, POP, ICONST_2, IRETURN, { l: 'h2' }, POP, ICONST_3, IRETURN,
  ], [['s', 'e', 'h', 'x/Missing'], ['s', 'e', 'h2', 'java/lang/IllegalStateException']]),
  // the flow needs x/Missing (a merge of String with it), which the loader cannot give: answers 1
  method('c', '()I', [ICONST_1, { j: IFEQ, to: 'n' }, LDC_W, c(['string', 's']), { j: GOTO, to: 'j' }, { l: 'n' }, ACONST_NULL, CHECKCAST, cls('x/Missing'), { l: 'j' }, POP, ICONST_1, IRETURN]),
]);

/**
 * x/Go.go: a serialization constructor of x/Sub (ReflectionFactory.newConstructorForSerialization) whose superclass
 * x/Thrower's constructor throws IllegalStateException; answers 1 when Constructor.newInstance wraps it in
 * InvocationTargetException (the accessor's own handler), 2 when it escapes as it is.
 */
const ACCESSOR_FILES = ((): Uint8Array[] => {
  const thrower = assembleClass('x/Thrower', [{ name: '<init>', desc: '()V', access: 1, maxStack: 4, maxLocals: 1, code: [ALOAD_0, INVOKESPECIAL, m('java/lang/Object', '<init>', '()V'), NEW, cls('java/lang/IllegalStateException'), DUP, INVOKESPECIAL, m('java/lang/IllegalStateException', '<init>', '()V'), ATHROW_] }]);
  const sub = assembleClass('x/Sub', [init('x/Thrower')], [], 'x/Thrower');
  const go = assembleClass('x/Go', [method('go', '()I', [
    { l: 's' },
    INVOKESTATIC, m('sun/reflect/ReflectionFactory', 'getReflectionFactory', '()Lsun/reflect/ReflectionFactory;'),
    LDC_W, cls('x/Sub'), LDC_W, cls('x/Thrower'), ICONST_0, ANEWARRAY_, cls('java/lang/Class'),
    INVOKEVIRTUAL_, m('java/lang/Class', 'getDeclaredConstructor', '([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;'),
    INVOKEVIRTUAL_, m('sun/reflect/ReflectionFactory', 'newConstructorForSerialization', '(Ljava/lang/Class;Ljava/lang/reflect/Constructor;)Ljava/lang/reflect/Constructor;'),
    ICONST_0, ANEWARRAY_, cls('java/lang/Object'),
    INVOKEVIRTUAL_, m('java/lang/reflect/Constructor', 'newInstance', '([Ljava/lang/Object;)Ljava/lang/Object;'), POP,
    { l: 'e' }, ICONST_0, IRETURN, { l: 'h1' }, POP, ICONST_1, IRETURN, { l: 'h2' }, POP, ICONST_2, IRETURN,
  ], [['s', 'e', 'h1', 'java/lang/reflect/InvocationTargetException'], ['s', 'e', 'h2', 'java/lang/IllegalStateException']])]);
  return [thrower, sub, go];
})();

/**
 * Defines x/V (a handler for x/Fake over a nop; answers 1) in a class loader of its own, zz/Prim, that answers int's
 * Class for the name x.Fake and asks the bootstrap loader for any other; then calls x/V.go. With `forName`, x/V.go
 * asks Class.forName for x.Fake through its own loader instead.
 */
async function primitiveAnswer(mode: 'typescript' | 'loop', verify: VerifyMode, forName = false): Promise<{ outcome: string; refusals: Map<string, number> }> {
  const CL = 'java/lang/ClassLoader';
  const prim = assembleClass('zz/Prim', [
    { name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, ACONST_NULL, INVOKESPECIAL, m(CL, '<init>', `(L${CL};)V`), RETURN] },
    method('loadClass', '(Ljava/lang/String;)Ljava/lang/Class;', [
      0x2b, LDC_W, c(['string', 'x.Fake']), INVOKEVIRTUAL_, m('java/lang/String', 'equals', '(Ljava/lang/Object;)Z'), { j: IFEQ, to: 'other' },
      GETSTATIC, f('java/lang/Integer', 'TYPE', 'Ljava/lang/Class;'), ARETURN,
      { l: 'other' }, ALOAD_0, 0x2b, INVOKESPECIAL, m(CL, 'loadClass', '(Ljava/lang/String;)Ljava/lang/Class;'), ARETURN,
    ], [], 0x0001),
  ], [], CL);
  const v = forName
    ? assembleClass('x/V', [method('go', '()I', [
      LDC_W, c(['string', 'x.Fake']), ICONST_0, LDC_W, cls('x/V'), INVOKEVIRTUAL_, m('java/lang/Class', 'getClassLoader', `()L${CL};`),
      INVOKESTATIC, m('java/lang/Class', 'forName', `(Ljava/lang/String;ZL${CL};)Ljava/lang/Class;`), POP, ICONST_1, IRETURN,
    ])])
    : assembleClass('x/V', [method('go', '()I', [{ l: 's' }, NOP, { l: 'e' }, ICONST_1, IRETURN, { l: 'h' }, POP, ICONST_2, IRETURN], [['s', 'e', 'h', 'x/Fake']])]);
  const jvm = jvmInMode(mode, {
    bootJars: [...LIBRARY, (await import('../helpers/jvm-asm')).storedZip([['zz/Prim.class', prim]])],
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
    const outcome = await runOnThread(jvm, (t) => {
      const d = jvm.bootClass('zz/Prim');
      const l = jvm.heap.newObject(d);
      return new Invoke(d.methods.get('<init>()V')!, [l], () =>
        andThen(
          javaErrors(() => {
            jvm.loader.define('x/V', v, l, null);
            return undefined;
          }),
          () => callWithDefaults(jvm, t, jvm.loader.findLoaded(l, 'x/V')!, 'go'),
        ),
      );
    });
    return { outcome, refusals: new Map(jvm.verifyStats().byReason) };
  } finally {
    jvm.dispose();
  }
}

for (const mode of ['typescript', 'loop'] as const) {
  describe(`what verification cannot load, and handlers, under count as under off (${mode})`, () => {
    const expectations: Record<string, { off: string; count: string; on: string }> = {
      a: { off: 'ok 1', count: 'ok 1', on: 'java.lang.NoClassDefFoundError' },
      b: { off: 'ok 3', count: 'ok 3', on: 'java.lang.NoClassDefFoundError' },
      c: { off: 'ok 1', count: 'ok 1', on: 'java.lang.NoClassDefFoundError' },
    };
    for (const [entry, want] of Object.entries(expectations)) {
      for (const verify of ['off', 'count', 'on'] as const) {
        it(`x/K.${entry} under ${verify}: ${want[verify]}`, async () => {
          await scenario(mode, verify, [MISSING_CATCH], 'x/K', (r) => {
            expect(r.outcome).toBe(want[verify]);
            // under count, the class verification could not load is counted, once, and nothing else
            if (verify === 'count') expect([...r.jvm.verifyStats().byReason]).toEqual([['verify:missing-class', 1]]);
            // and listed by the class's hash, as the library check records it
            if (verify === 'count') expect(r.jvm.verifyStats().all).toEqual([{ kind: 'verify', reason: 'missing-class', classHash: expect.stringMatching(/^[0-9a-f]{16}$/) }]);
            if (verify === 'on') expect(r.refused).toBe(0);
          }, entry);
        }, 60_000);
      }
    }

    for (const verify of ['off', 'count', 'on'] as const) {
      it(`a serialization constructor's accessor wraps what the constructor throws, under ${verify}`, async () => {
        await scenario(mode, verify, ACCESSOR_FILES, 'x/Go', (r) => expect(r.outcome).toBe('ok 1'));
      }, 60_000);

      it(`a class loader that answers a primitive class for a name is a Java error, never a fault, under ${verify}`, async () => {
        const { outcome, refusals } = await primitiveAnswer(mode, verify);
        expect(outcome).toBe(verify === 'on' ? 'java.lang.NoClassDefFoundError' : 'ok 1');
        if (verify === 'count') expect([...refusals]).toEqual([['verify:missing-class', 1]]);
      }, 60_000);

      it(`Class.forName answered a class of another name is ClassNotFoundException (as when none is found), under ${verify}`, async () => {
        const { outcome, refusals } = await primitiveAnswer(mode, verify, true);
        expect(outcome).toBe('java.lang.ClassNotFoundException');
        expect(refusals.size).toBe(0);
      }, 60_000);
    }
  });
}

describe('what a failed load or resolution under count is counted as', () => {
  it('each kind of failure by its own reason, an access refusal by none (its rule counted it)', async () => {
    const jvm = jvmInMode('typescript', { bootJars: LIBRARY, nowMs: () => 0, setTimer: () => () => {}, stdout: () => {}, stderr: () => {}, verify: 'count' });
    try {
      await jvm.boot();
      const of = (cls: string, message = ''): string | null => loadFailure(jvm, new PendingThrow(cls, message));
      expect(of('java/lang/NoClassDefFoundError')).toBe('missing-class');
      expect(of('java/lang/ClassFormatError', 'constant 7 is not a Class')).toBe('catch-type-not-class');
      expect(of('java/lang/ClassFormatError', 'Truncated class file')).toBe('class-format');
      expect(of('java/lang/UnsupportedClassVersionError')).toBe('class-format');
      expect(of('java/lang/ClassCircularityError')).toBe('class-circularity');
      expect(of('java/lang/IncompatibleClassChangeError')).toBe('class-change');
      expect(of('java/lang/AbstractMethodError')).toBe('class-change');
      expect(of('java/lang/VerifyError')).toBe('linkage');
      expect(of('java/lang/LinkageError')).toBe('linkage');
      expect(of('java/lang/IllegalAccessError')).toBeNull();
      expect(of('java/lang/OutOfMemoryError')).toBe('load-failed');
      const thrown = jvm.throwNew('java/lang/ClassCircularityError', 'x/A').exception;
      expect(loadFailure(jvm, new JavaThrowable(thrown))).toBe('class-circularity');
    } finally {
      jvm.dispose();
    }
  }, 60_000);
});
