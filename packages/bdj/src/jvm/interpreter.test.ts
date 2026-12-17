import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { execute } from './interpreter';
import { Jvm } from './jvm';
import { VirtualClock, assembleClass, keepAlive } from '../../../../tests/helpers/jvm-asm';
import type { AsmMethod } from '../../../../tests/helpers/jvm-asm';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../bdj-classlib/rt-bdj.jar'),
];

const newJvm = (): Jvm => {
  const clock = new VirtualClock();
  return new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} });
};

/** A JVM the TypeScript interpreter runs whatever the environment asks: for what only that interpreter keeps (t.frames). */
const tsJvm = (): Jvm => {
  const clock = new VirtualClock();
  return new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, native: null });
};

/** Defines a class `T` with one static method `m` and calls it. */
async function run1(desc: string, code: AsmMethod['code'], maxLocals?: number): Promise<unknown> {
  const jvm = newJvm();
  jvm.loader.define('T', assembleClass('T', [{ name: 'm', desc, code, maxLocals }]), null, null);
  return jvm.callStatic('T', 'm', desc);
}

const ICONST_M1 = 0x02, ICONST_0 = 0x03, ICONST_1 = 0x04, FCONST_1 = 0x0c, BIPUSH = 0x10, LDC_W = 0x13, LDC2_W = 0x14;
const IDIV = 0x6c, LDIV = 0x6d, ISHL = 0x78, LUSHR = 0x7d, F2I = 0x8b, D2L = 0x8f, FCMPL = 0x95, FCMPG = 0x96;
const IADD = 0x60, POP = 0x57, DUP = 0x59, IRETURN = 0xac, LRETURN = 0xad, RETURN = 0xb1, ATHROW = 0xbf;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, NEW = 0xbb;

describe('interpreter arithmetic (Review Focus 5)', () => {
  it('idiv by zero throws ArithmeticException', async () => {
    await expect(run1('()I', [ICONST_1, ICONST_0, IDIV, IRETURN])).rejects.toThrow('java.lang.ArithmeticException: / by zero');
  });
  it('Integer.MIN_VALUE / -1 wraps', async () => {
    expect(await run1('()I', [LDC_W, { c: ['int', -2147483648] }, ICONST_M1, IDIV, IRETURN])).toBe(-2147483648);
  });
  it('Long.MIN_VALUE / -1L wraps', async () => {
    expect(await run1('()J', [LDC2_W, { c: ['long', -(2n ** 63n)] }, LDC2_W, { c: ['long', -1n] }, LDIV, LRETURN])).toBe(-(2n ** 63n));
  });
  it('f2i saturates and maps NaN to 0', async () => {
    expect(await run1('()I', [LDC_W, { c: ['float', NaN] }, F2I, IRETURN])).toBe(0);
    expect(await run1('()I', [LDC_W, { c: ['float', 1e20] }, F2I, IRETURN])).toBe(2147483647);
  });
  it('d2l of -1e30 is Long.MIN_VALUE', async () => {
    expect(await run1('()J', [LDC2_W, { c: ['double', -1e30] }, D2L, LRETURN])).toBe(-(2n ** 63n));
  });
  it('shifts mask the distance', async () => {
    expect(await run1('()I', [ICONST_1, BIPUSH, 33, ISHL, IRETURN])).toBe(2);
    expect(await run1('()J', [LDC2_W, { c: ['long', -1n] }, BIPUSH, 60, LUSHR, LRETURN])).toBe(15n);
  });
  it('fcmpl and fcmpg differ on NaN', async () => {
    expect(await run1('()I', [LDC_W, { c: ['float', NaN] }, FCONST_1, FCMPL, IRETURN])).toBe(-1);
    expect(await run1('()I', [LDC_W, { c: ['float', NaN] }, FCONST_1, FCMPG, IRETURN])).toBe(1);
  });
});

describe('stack overflow (Review Focus 2)', () => {
  const depth = { c: ['field', 'R', 'depth', 'I'] } as const;
  const self = { c: ['method', 'R', 'r', '()V'] } as const;
  const cls = (): Uint8Array => assembleClass('R', [
    { name: 'r', desc: '()V', code: [GETSTATIC, depth, ICONST_1, IADD, PUTSTATIC, depth, INVOKESTATIC, self, RETURN] },
    { name: 'depth', desc: '()I', code: [GETSTATIC, depth, IRETURN] },
    { name: 'caught', desc: '()I', code: [INVOKESTATIC, self, ICONST_0, IRETURN, POP, ICONST_1, IRETURN], handlers: [[0, 3, 5, 'java/lang/StackOverflowError']] },
  ], [['depth', 'I']]);

  it('ends the thread with StackOverflowError at depth 4,000', async () => {
    const jvm = newJvm();
    jvm.loader.define('R', cls(), null, null);
    await expect(jvm.callStatic('R', 'r', '()V')).rejects.toThrow(/^java\.lang\.StackOverflowError$/);
    expect(await jvm.callStatic('R', 'depth', '()I')).toBe(4000);
  });
  it('is catchable in Java', async () => {
    const jvm = newJvm();
    jvm.loader.define('R', cls(), null, null);
    expect(await jvm.callStatic('R', 'caught', '()I')).toBe(1);
  });
});

describe('failing class initialiser (Review Focus 4)', () => {
  it('throws ExceptionInInitializerError once, then NoClassDefFoundError, and the class is erroneous', async () => {
    const jvm = newJvm();
    const rte = 'java/lang/RuntimeException';
    jvm.loader.define('Bad', assembleClass('Bad', [
      { name: '<clinit>', desc: '()V', code: [NEW, { c: ['class', rte] }, DUP, INVOKESPECIAL, { c: ['method', rte, '<init>', '()V'] }, ATHROW] },
    ], [['x', 'I']]), null, null);
    jvm.loader.define('U', assembleClass('U', [{ name: 'get', desc: '()I', code: [GETSTATIC, { c: ['field', 'Bad', 'x', 'I'] }, IRETURN] }]), null, null);
    await expect(jvm.callStatic('U', 'get', '()I')).rejects.toThrow(/^java\.lang\.ExceptionInInitializerError$/);
    await expect(jvm.callStatic('U', 'get', '()I')).rejects.toThrow('java.lang.NoClassDefFoundError: Could not initialize class Bad');
    expect(jvm.loader.loadBoot('Bad')?.state).toBe('erroneous');
  });
});

describe('class initialisation order (JVM §5.5)', () => {
  it('marks the class initialising before its superclass, so the superclass sees its default statics', async () => {
    const jvm = newJvm();
    const px = { c: ['field', 'P', 'x', 'I'] } as const;
    const cy = { c: ['field', 'C', 'y', 'I'] } as const;
    jvm.loader.define('P', assembleClass('P', [
      { name: '<clinit>', desc: '()V', code: [GETSTATIC, cy, PUTSTATIC, px, RETURN] },
      { name: 'x', desc: '()I', code: [GETSTATIC, px, IRETURN] },
    ], [['x', 'I']]), null, null);
    jvm.loader.define('C', assembleClass('C', [
      { name: '<clinit>', desc: '()V', code: [BIPUSH, 5, PUTSTATIC, cy, RETURN] },
      { name: 'y', desc: '()I', code: [GETSTATIC, cy, IRETURN] },
    ], [['y', 'I']], 'P'), null, null);
    expect(await jvm.callStatic('C', 'y', '()I')).toBe(5);
    expect(await jvm.callStatic('P', 'x', '()I')).toBe(0);
  });
});

describe('conversions', () => {
  it('l2f rounds once, not through double', async () => {
    const L2F = 0x89, FRETURN = 0xae;
    expect(await run1('()F', [LDC2_W, { c: ['long', 2n ** 60n + 2n ** 36n + 1n] }, L2F, FRETURN])).toBe(2 ** 60 + 2 ** 37);
  });
});

describe('time slice', () => {
  it('execute returns budget on a spinning thread and keeps its place', () => {
    const jvm = tsJvm();
    jvm.loader.define('S', assembleClass('S', [{ name: 'spin', desc: '()V', code: [0xa7, 0, 0] }]), null, null);
    const t = jvm.threads.spawn(null, jvm.loader.loadBoot('S')!.methods.get('spin()V')!, []);
    expect(execute(jvm, t, 1000)).toBe('budget');
    expect(t.frames.length).toBe(1);
    expect(t.frames[0]!.pc).toBe(0);
  });
});

describe('quick forms', () => {
  const ALOAD_0 = 0x2a, LLOAD_1 = 0x1f, ICONST_2 = 0x05, GETFIELD = 0xb4, PUTFIELD = 0xb5, INVOKEVIRTUAL = 0xb6;
  const INSTANCE = 0x0001;
  const quickOp = (jvm: Jvm, cls: string, name: string, desc: string, pc: number): number =>
    jvm.loader.loadBoot(cls)!.findMethod(name, desc)!.quick![pc]!;
  /**
   * Whether the TypeScript interpreter runs `jvm`'s threads, so that its own quick forms and in-place calls are there
   * to look at; what Java sees is checked whichever runs them.
   */
  const inTypeScript = (jvm: Jvm): boolean => !jvm.onLoop;

  /** A with an int and a long field and f() = 1; B extends A with f() = 2 and a call of A's f through invokespecial. */
  function defineShapes(jvm: Jvm): void {
    const af = { c: ['method', 'A', 'f', '()I'] } as const;
    jvm.loader.define('A', assembleClass('A', [
      { name: 'f', desc: '()I', access: INSTANCE, code: [ICONST_1, IRETURN] },
      { name: 'get', desc: '(LA;)I', code: [ALOAD_0, GETFIELD, { c: ['field', 'A', 'v', 'I'] }, IRETURN] },
      { name: 'set', desc: '(LA;)V', code: [ALOAD_0, BIPUSH, 9, PUTFIELD, { c: ['field', 'A', 'v', 'I'] }, RETURN] },
      { name: 'wide', desc: '(LA;J)J', code: [
        ALOAD_0, LLOAD_1, PUTFIELD, { c: ['field', 'A', 'w', 'J'] },
        ALOAD_0, GETFIELD, { c: ['field', 'A', 'w', 'J'] }, LRETURN,
      ] },
      { name: 'call', desc: '(LA;)I', code: [ALOAD_0, INVOKEVIRTUAL, af, IRETURN] },
    ], [], 'java/lang/Object', { instanceFields: [['v', 'I'], ['w', 'J']] }), null, null);
    jvm.loader.define('B', assembleClass('B', [
      { name: 'f', desc: '()I', access: INSTANCE, code: [ICONST_2, IRETURN] },
      { name: 'superF', desc: '(LB;)I', code: [ALOAD_0, INVOKESPECIAL, af, IRETURN] },
    ], [], 'A'), null, null);
  }

  it('instance fields read and write the same after quickening, and still throw on null', async () => {
    const jvm = newJvm();
    defineShapes(jvm);
    // the test holds its objects across runs of the scheduler, where the collector cannot see them
    const { keep } = keepAlive(jvm);
    const a = keep(jvm.heap.newObject(jvm.loader.loadBoot('A')!));
    for (let i = 0; i < 2; i++) {
      expect(await jvm.callStatic('A', 'get', '(LA;)I', [a])).toBe(i === 0 ? 0 : 9);
      await jvm.callStatic('A', 'set', '(LA;)V', [a]);
      expect(await jvm.callStatic('A', 'wide', '(LA;J)J', [a, 2n ** 40n + BigInt(i), null])).toBe(2n ** 40n + BigInt(i));
    }
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'A', 'get', '(LA;)I', 1)).toBeGreaterThanOrEqual(0x100);
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'A', 'set', '(LA;)V', 3)).toBeGreaterThanOrEqual(0x100);
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'A', 'wide', '(LA;J)J', 2)).toBeGreaterThanOrEqual(0x100);
    await expect(jvm.callStatic('A', 'get', '(LA;)I', [null])).rejects.toThrow('java.lang.NullPointerException');
    await expect(jvm.callStatic('A', 'set', '(LA;)V', [null])).rejects.toThrow('java.lang.NullPointerException');
    await expect(jvm.callStatic('A', 'wide', '(LA;J)J', [null, 1n, null])).rejects.toThrow('java.lang.NullPointerException');
  });

  it('each kind of field has its own quick form, which reads and writes the field\'s value', async () => {
    const jvm = newJvm();
    // the test holds its objects across runs of the scheduler, where the collector cannot see them
    const { keep } = keepAlive(jvm);
    const obj = keep(jvm.heap.newObject(jvm.loader.loadBoot('java/lang/Object')!));
    const obj2 = keep(jvm.heap.newObject(jvm.loader.loadBoot('java/lang/Object')!));
    // [descriptor, load of local 0, return, value, quick getfield, putfield, getstatic, putstatic, the second run's
    // value: written by the quick forms, so a quick put that wrote nothing would read the first value back]
    const kinds = [
      ['I', 0x1a, 0xac, 7, 0x110, 0x118, 0x120, 0x128, -123456],
      ['F', 0x22, 0xae, Math.fround(1.1), 0x111, 0x119, 0x121, 0x129, -2.5],
      ['D', 0x26, 0xaf, 1.1, 0x112, 0x11a, 0x122, 0x12a, -4],
      ['J', 0x1e, 0xad, 2n ** 40n, 0x113, 0x11b, 0x123, 0x12b, -(2n ** 50n) - 3n],
      ['Ljava/lang/Object;', 0x2a, 0xb0, obj, 0x114, 0x11c, 0x124, 0x12c, obj2],
    ] as const;
    const name = (d: string): string => d[0]!;
    const methods: AsmMethod[] = [];
    for (const [d, load0, ret] of kinds) {
      const n = name(d);
      const fld = { c: ['field', 'K', `i${n}`, d] } as const;
      const sfld = { c: ['field', 'K', `s${n}`, d] } as const;
      methods.push(
        { name: `get${n}`, desc: `(LK;)${d}`, code: [ALOAD_0, GETFIELD, fld, ret] },
        { name: `set${n}`, desc: `(LK;${d})V`, code: [ALOAD_0, load0 + 1, PUTFIELD, fld, RETURN] },
        { name: `sget${n}`, desc: `()${d}`, code: [GETSTATIC, sfld, ret] },
        { name: `sput${n}`, desc: `(${d})V`, code: [load0, PUTSTATIC, sfld, RETURN] },
      );
    }
    jvm.loader.define('K', assembleClass('K', methods, kinds.map(([d]) => [`s${name(d)}`, d]), 'java/lang/Object', {
      instanceFields: kinds.map(([d]) => [`i${name(d)}`, d]),
    }), null, null);
    const k = keep(jvm.heap.newObject(jvm.loader.loadBoot('K')!));
    for (const [d, , , value, qGet, qPut, qSget, qSput, second] of kinds) {
      const n = name(d);
      const wide = d === 'J' || d === 'D';
      for (const v of [value, second]) {
        const arg = wide ? [v, null] : [v];
        await jvm.callStatic('K', `set${n}`, `(LK;${d})V`, [k, ...arg]);
        expect(await jvm.callStatic('K', `get${n}`, `(LK;)${d}`, [k])).toBe(v);
        await jvm.callStatic('K', `sput${n}`, `(${d})V`, arg);
        expect(await jvm.callStatic('K', `sget${n}`, `()${d}`)).toBe(v);
      }
      const arg = wide ? [value, null] : [value];
      if (inTypeScript(jvm)) expect(quickOp(jvm, 'K', `get${n}`, `(LK;)${d}`, 1)).toBe(qGet);
      if (inTypeScript(jvm)) expect(quickOp(jvm, 'K', `set${n}`, `(LK;${d})V`, 2)).toBe(qPut);
      if (inTypeScript(jvm)) expect(quickOp(jvm, 'K', `sget${n}`, `()${d}`, 0)).toBe(qSget);
      if (inTypeScript(jvm)) expect(quickOp(jvm, 'K', `sput${n}`, `(${d})V`, 1)).toBe(qSput);
      await expect(jvm.callStatic('K', `get${n}`, `(LK;)${d}`, [null])).rejects.toThrow('java.lang.NullPointerException');
      await expect(jvm.callStatic('K', `set${n}`, `(LK;${d})V`, [null, ...arg])).rejects.toThrow('java.lang.NullPointerException');
    }
  });

  it('a quickened virtual call still picks the receiver\'s method, and a quickened invokespecial the named one', async () => {
    const jvm = newJvm();
    defineShapes(jvm);
    // the test holds its objects across runs of the scheduler, where the collector cannot see them
    const { keep } = keepAlive(jvm);
    const a = keep(jvm.heap.newObject(jvm.loader.loadBoot('A')!));
    const b = keep(jvm.heap.newObject(jvm.loader.loadBoot('B')!));
    for (let i = 0; i < 2; i++) {
      expect(await jvm.callStatic('A', 'call', '(LA;)I', [a])).toBe(1);
      expect(await jvm.callStatic('A', 'call', '(LA;)I', [b])).toBe(2);
      expect(await jvm.callStatic('B', 'superF', '(LB;)I', [b])).toBe(1);
    }
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'A', 'call', '(LA;)I', 1)).toBeGreaterThanOrEqual(0x100);
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'B', 'superF', '(LB;)I', 1)).toBeGreaterThanOrEqual(0x100);
    await expect(jvm.callStatic('A', 'call', '(LA;)I', [null])).rejects.toThrow('java.lang.NullPointerException');
    await expect(jvm.callStatic('B', 'superF', '(LB;)I', [null])).rejects.toThrow('java.lang.NullPointerException');
  });

  it('a static access is quickened only once its class is initialised, and the initialiser runs once', async () => {
    const jvm = newJvm();
    const sx = { c: ['field', 'S', 'x', 'I'] } as const;
    const sn = { c: ['field', 'S', 'n', 'I'] } as const;
    jvm.loader.define('S', assembleClass('S', [
      { name: '<clinit>', desc: '()V', code: [GETSTATIC, sn, ICONST_1, IADD, PUTSTATIC, sn, BIPUSH, 7, PUTSTATIC, sx, RETURN] },
      { name: 'five', desc: '()I', code: [BIPUSH, 5, IRETURN] },
    ], [['x', 'I'], ['n', 'I']]), null, null);
    jvm.loader.define('U', assembleClass('U', [
      { name: 'get', desc: '()I', code: [GETSTATIC, sx, IRETURN] },
      { name: 'bump', desc: '()I', code: [GETSTATIC, sx, ICONST_1, IADD, PUTSTATIC, sx, GETSTATIC, sx, IRETURN] },
      { name: 'five', desc: '()I', code: [INVOKESTATIC, { c: ['method', 'S', 'five', '()I'] }, IRETURN] },
      { name: 'inits', desc: '()I', code: [GETSTATIC, sn, IRETURN] },
    ]), null, null);
    expect(await jvm.callStatic('U', 'five', '()I')).toBe(5);
    expect(await jvm.callStatic('U', 'five', '()I')).toBe(5);
    expect(await jvm.callStatic('U', 'get', '()I')).toBe(7);
    expect(await jvm.callStatic('U', 'bump', '()I')).toBe(8);
    expect(await jvm.callStatic('U', 'bump', '()I')).toBe(9);
    expect(await jvm.callStatic('U', 'get', '()I')).toBe(9);
    expect(await jvm.callStatic('U', 'inits', '()I')).toBe(1);
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'U', 'five', '()I', 0)).toBeGreaterThanOrEqual(0x100);
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'U', 'get', '()I', 0)).toBeGreaterThanOrEqual(0x100);
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'U', 'bump', '()I', 5)).toBeGreaterThanOrEqual(0x100);
  });

  it('a static access whose class fails to initialise is never quickened', async () => {
    const jvm = newJvm();
    const rte = 'java/lang/RuntimeException';
    jvm.loader.define('Bad', assembleClass('Bad', [
      { name: '<clinit>', desc: '()V', code: [NEW, { c: ['class', rte] }, DUP, INVOKESPECIAL, { c: ['method', rte, '<init>', '()V'] }, ATHROW] },
    ], [['x', 'I']]), null, null);
    jvm.loader.define('U', assembleClass('U', [{ name: 'get', desc: '()I', code: [GETSTATIC, { c: ['field', 'Bad', 'x', 'I'] }, IRETURN] }]), null, null);
    await expect(jvm.callStatic('U', 'get', '()I')).rejects.toThrow(/ExceptionInInitializerError/);
    await expect(jvm.callStatic('U', 'get', '()I')).rejects.toThrow('java.lang.NoClassDefFoundError');
    if (inTypeScript(jvm)) expect(quickOp(jvm, 'U', 'get', '()I', 0)).toBe(GETSTATIC);
  });

  it('a plain call made in place passes wide arguments and returns wide values like the first, slower one', async () => {
    const jvm = newJvm();
    const I2L = 0x85, LADD = 0x61, ILOAD_0 = 0x1a, LLOAD_1b = 0x1f;
    jvm.loader.define('W', assembleClass('W', [
      { name: 'add', desc: '(IJ)J', code: [ILOAD_0, I2L, LLOAD_1b, LADD, LRETURN] },
      { name: 'go', desc: '()J', code: [ICONST_2, LDC2_W, { c: ['long', 2n ** 40n] }, INVOKESTATIC, { c: ['method', 'W', 'add', '(IJ)J'] }, LRETURN] },
    ]), null, null);
    for (let i = 0; i < 3; i++) expect(await jvm.callStatic('W', 'go', '()J')).toBe(2n ** 40n + 2n);
    if (inTypeScript(jvm)) expect(jvm.loader.loadBoot('W')!.findMethod('add', '(IJ)J')!.plain).toBe(true);
  });

  it('an exception from a callee entered in place reaches the caller\'s handler with a clean stack', async () => {
    const jvm = newJvm();
    jvm.loader.define('X', assembleClass('X', [
      { name: 'boom', desc: '()I', code: [ICONST_1, ICONST_0, IDIV, IRETURN] },
      {
        name: 'safe', desc: '()I',
        code: [ICONST_2, INVOKESTATIC, { c: ['method', 'X', 'boom', '()I'] }, IADD, IRETURN, POP, BIPUSH, 7, IRETURN],
        handlers: [[0, 5, 6, 'java/lang/ArithmeticException']],
      },
    ]), null, null);
    for (let i = 0; i < 3; i++) expect(await jvm.callStatic('X', 'safe', '()I')).toBe(7);
  });
});
