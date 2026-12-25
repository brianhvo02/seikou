/**
 * Each intrinsic and loop hook (packages/bdj/src/jvm/natives/intrinsics, and the class library's own in
 * packages/bdj-classlib/intrinsics) against the Java it replaces: the same calls on
 * seeded random inputs, in a JVM with intrinsics off and one with them on, must leave the same arrays, fields, return
 * values and exceptions (class, message and stack trace).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { setBytecodeProfile } from '@seikou/bdj/jvm/interpreter';
import type { BytecodeProfile } from '@seikou/bdj/jvm/interpreter';
import { Jvm } from '@seikou/bdj/jvm/jvm';
import type { StackTrace } from '@seikou/bdj/jvm/jvm';
import { JClass } from '@seikou/bdj/jvm/loader';
import { parseClassFile } from '@seikou/bdj/jvm/classfile';
import * as O from '@seikou/bdj/jvm/object';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import type { JArray, JObject, JValue } from '@seikou/bdj/jvm/values';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import { decodePng, randomPng, runOnThread } from '../helpers/bdj-png';
import { MAX_FRAMES } from '@seikou/bdj/jvm/interpreter';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { PNG_ROW_BYTES, PNG_ROW_RGB, PNG_ROW_RGBA, kernelCounts, resetKernelCounts } from '@seikou/bdj/jvm/native/kernels';

const file = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const RT = file('../../packages/bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../packages/bdj-classlib/libbluray-j2se.jar'), file('../../packages/bdj-classlib/libbluray-awt-j2se.jar'), RT];

/** intrinsics: 'off', the engine's only, or with the class library's (as the BD-J worker runs). */
function newJvm(intrinsics: 'off' | 'engine' | 'all'): Jvm {
  return new Jvm({
    bootJars: BOOT_JARS,
    nowMs: () => 0,
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(RT), nowMs: () => 0 }),
    systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]),
    intrinsics: intrinsics !== 'off',
    ...(intrinsics === 'all' ? { extraIntrinsics: registerClassLibraryIntrinsics } : {}),
  });
}

/** mulberry32. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Outcome {
  readonly ret: JValue | undefined;
  /** Throwable.toString() and the stack, innermost first, as method@pc. */
  readonly thrown: string | null;
}

/** The return descriptor of the method each Outcome comes from (whether its `ret` is a reference). */
const returnTypes = new WeakMap<Outcome, string>();

/** Whether an Outcome's value is a reference (its method returns a class or an array type). */
const returnsRef = (o: Outcome): boolean => /^[L[]/.test(returnTypes.get(o) ?? '');

/**
 * One side of the comparison: a booted JVM, with helpers to build objects and call methods in it. What the helpers
 * make or get back is kept alive across collections (`keep`) until the test ends.
 */
class Side {
  private readonly kept: ReturnType<typeof keepAlive>;

  constructor(readonly jvm: Jvm) {
    this.kept = keepAlive(jvm);
  }

  /** Keeps `v` alive across the JVM's collections until the test ends. */
  keep<T>(v: T): T {
    return this.kept.keep(v);
  }

  /** Lets go of what the helpers kept. */
  release(): void {
    this.kept.release();
  }

  cls(name: string): JClass {
    return this.jvm.bootClass(name);
  }

  intArray(values: ArrayLike<number>): JArray {
    const a = this.keep(this.jvm.heap.newArray(this.jvm.loader.arrayOf(this.jvm.loader.primitive('I')), values.length));
    O.ints(a).set(values);
    return a;
  }

  byteArray(values: ArrayLike<number>): JArray {
    const a = this.keep(this.jvm.heap.newArray(this.jvm.loader.arrayOf(this.jvm.loader.primitive('B')), values.length));
    O.bytes(a).set(values);
    return a;
  }

  /** A new object whose fields are set directly (no constructor runs). */
  object(cls: string, fields: Readonly<Record<string, readonly [desc: string, value: JValue]>> = {}): JObject {
    const o = this.keep(this.jvm.heap.newObject(this.cls(cls)));
    for (const [name, [desc, value]] of Object.entries(fields)) this.jvm.setField(o, name, desc, value);
    return o;
  }

  field(o: JObject, name: string, desc: string): JValue {
    return this.jvm.getField(o, name, desc);
  }

  /** Runs `cls.key` with `args` on a new thread (initialising `cls` first) until it ends. */
  async call(cls: string, key: string, args: readonly JValue[]): Promise<Outcome> {
    const c = this.cls(cls);
    const m = c.methods.get(key);
    if (!m) throw new Error(`${cls}.${key} is missing`);
    const jvm = this.jvm;
    for (const a of args) this.keep(a);
    const t = await runOnThread(jvm, m, args, c);
    let out: Outcome;
    if (!t.uncaught) out = { ret: this.keep(t.result), thrown: null };
    else {
      const trace = O.nativeData(t.uncaught) as StackTrace;
      const where = trace.methods.map((m, i) => `${m.nativeKey}@${trace.pcs[i]}`);
      out = { ret: undefined, thrown: [jvm.describe(t.uncaught), ...where].join('\n  ') };
    }
    returnTypes.set(out, m.returnType);
    return out;
  }

  /** A new instance through its constructor. */
  async construct(cls: string, desc: string, args: readonly JValue[]): Promise<JObject> {
    const o = this.keep(this.jvm.heap.newObject(this.cls(cls)));
    const r = await this.call(cls, `<init>${desc}`, [o, ...args]);
    if (r.thrown) throw new Error(r.thrown);
    return o;
  }
}

/** A Color whose getRGB() is overridden (to 0x12345678), which the drawSpanN intrinsics decline. */
const XOR_COLOR = assembleClass(
  'XorColor',
  [
    { name: '<init>', desc: '(I)V', access: 0x0001, code: [0x2a, 0x1b, 0xb7, { c: ['method', 'java/awt/Color', '<init>', '(I)V'] }, 0xb1] },
    { name: 'getRGB', desc: '()I', access: 0x0001, code: [0x13, { c: ['int', 0x12345678] }, 0xac] },
  ],
  [],
  'java/awt/Color',
);

/** A disc's own ColorModel: getRGB(pixel) = pixel ^ 0x5a5a5a5a, which the setPixels hooks decline. */
const ODD_MODEL = assembleClass(
  'OddModel',
  [
    { name: '<init>', desc: '(I)V', access: 0x0001, code: [0x2a, 0x1b, 0xb7, { c: ['method', 'java/awt/image/ColorModel', '<init>', '(I)V'] }, 0xb1] },
    { name: 'getRGB', desc: '(I)I', access: 0x0001, maxStack: 2, maxLocals: 2, code: [0x1b, 0x13, { c: ['int', 0x5a5a5a5a] }, 0x82, 0xac] },
  ],
  [],
  'java/awt/image/ColorModel',
);

/** Calls from bytecode (the interpreter's invoke path; Side.call starts methods through an Invoke). */
const CALLS = assembleClass('IntrinsicCalls', [
  {
    name: 'getRGB',
    desc: '(Ljava/awt/image/ColorModel;I)I',
    code: [0x2a, 0x1b, 0xb6, { c: ['method', 'java/awt/image/ColorModel', 'getRGB', '(I)I'] }, 0xac],
  },
]);

/** static int d(int n) { return n == 0 ? "x".hashCode() : d(n - 1); }: an intrinsic called at a chosen depth. */
const DEEP = assembleClass('Deep', [
  {
    name: 'd',
    desc: '(I)I',
    maxStack: 2,
    maxLocals: 1,
    code: [0x1a, 0x9a, 0, 10, 0x13, { c: ['string', 'x'] }, 0xb6, { c: ['method', 'java/lang/String', 'hashCode', '()I'] }, 0xac,
      0x1a, 0x04, 0x64, 0xb8, { c: ['method', 'Deep', 'd', '(I)I'] }, 0xac],
  },
]);

const sides: { off: Side; on: Side } = {} as { off: Side; on: Side };
let profile: BytecodeProfile;

beforeAll(async () => {
  const off = newJvm('off');
  const on = newJvm('all');
  await off.boot();
  await on.boot();
  for (const jvm of [off, on]) {
    jvm.loader.define('XorColor', XOR_COLOR, null, null);
    jvm.loader.define('IntrinsicCalls', CALLS, null, null);
    jvm.loader.define('Deep', DEEP, null, null);
    jvm.loader.define('OddModel', ODD_MODEL, null, null);
  }
  sides.off = new Side(off);
  sides.on = new Side(on);
  profile = { bytecodes: new Map(), calls: new Map() };
  setBytecodeProfile(profile);
  return () => setBytecodeProfile(null);
}, 60_000);

afterEach(() => {
  sides.off.release();
  sides.on.release();
});

/** Bytecodes a side's JVM (by default the one with intrinsics) has run in the method `key` (class.name+desc). */
function bytecodesIn(key: string, side: 'on' | 'off' = 'on'): number {
  let n = 0;
  const jvm = sides[side].jvm;
  for (const [m, count] of profile.bytecodes) if (`${m.cls.name}.${m.name}${m.desc}` === key && jvm.loader.loadBoot(m.cls.name) === m.cls) n += count;
  return n;
}

/** Both sides' results for the same case, built by `run` on each. */
async function both<T>(run: (s: Side) => Promise<T>): Promise<{ off: T; on: T }> {
  return { off: await run(sides.off), on: await run(sides.on) };
}

const pick = <T,>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const anyInt = (r: () => number): number => (r() * 4294967296) | 0;

/** A random ARGB pixel, its alpha often 0 or 255. */
const pixel = (r: () => number): number => {
  const a = pick(r, [0, 255, int(r, 1, 254)]);
  return ((a << 24) | int(r, 0, 0xffffff)) | 0;
};

/**
 * On the C module (BDJ_NATIVE=1), that its drawing kernel `name` drew some of the cases since the last
 * resetKernelCounts; without it, that it drew none.
 */
function expectKernels(name: 'blend' | 'fill'): void {
  if (process.env['BDJ_NATIVE'] === '1') expect(kernelCounts().handled[name]).toBeGreaterThan(0);
  else expect(kernelCounts().handled[name]).toBe(0);
}

describe('scope', () => {
  it("applies only to the class library's classes, not to a disc's class of the same name", () => {
    const jvm = sides.on.jvm;
    const bytes = assembleClass('sun/awt/image/PNGImageDecoder', [
      { name: 'update_crc', desc: '(I[BII)I', code: [0x03, 0xac] },
      { name: 'produceImage', desc: '()V', access: 0x0001, code: [0xb1] },
    ]);
    const object = jvm.bootClass('java/lang/Object');
    const cls = new JClass({
      name: 'sun/awt/image/PNGImageDecoder',
      file: parseClassFile(bytes),
      superClass: object,
      interfaces: [],
      loader: jvm.heap.newObject(object), // a disc's class loader
      protectionDomain: null,
      componentType: null,
      primitive: false,
      objectClass: object,
      intrinsics: jvm.natives.intrinsics,
      loopHooks: jvm.natives.loopHooks,
    });
    expect(cls.methods.get('update_crc(I[BII)I')!.intrinsic).toBeUndefined();
    expect(cls.methods.get('produceImage()V')!.loopHooks).toBeUndefined();
    const boot = jvm.bootClass('sun/awt/image/PNGImageDecoder');
    expect(boot.methods.get('update_crc(I[BII)I')!.intrinsic).toBeDefined();
    expect(boot.methods.get('produceImage()V')!.loopHooks).toBeDefined();
  });
});

describe('frame limit', () => {
  it('an intrinsic called at the frame limit throws StackOverflowError where the bytecode would', async () => {
    // d(n) calls hashCode from frame n + 1: at MAX_FRAMES frames the call overflows, one below it does not
    for (const n of [MAX_FRAMES - 2, MAX_FRAMES - 1]) {
      const res = await both((s) => s.call('Deep', 'd(I)I', [n]));
      expect(res.on, `n = ${n}`).toEqual(res.off);
      expect(res.off.thrown?.startsWith('java.lang.StackOverflowError') ?? false).toBe(n === MAX_FRAMES - 1);
    }
  });
});

describe('without the class library intrinsics', () => {
  it("the engine's drawSpanN declines without Rectangle.intersection, and the bytecode draws", async () => {
    const jvm = newJvm('engine');
    await jvm.boot();
    expect(jvm.natives.helpers.rectangleIntersection).toBeUndefined();
    expect(jvm.natives.helpers.pixelConverters.has('java/awt/image/DirectColorModel')).toBe(false);
    expect(jvm.bootClass('sun/awt/image/PNGImageDecoder').methods.get('produceImage()V')!.loopHooks).toBeUndefined();
    const s = new Side(jvm);
    await s.construct('java/awt/Rectangle', '()V', []);
    const buf = s.intArray([0, 0, 0, 0]);
    const g = s.object('java/awt/BDGraphicsBase', {
      width: ['I', 4],
      backBuffer: ['[I', buf],
      actualClip: ['Ljava/awt/Rectangle;', s.object('java/awt/Rectangle', { width: ['I', 4], height: ['I', 1] })],
      dirty: ['Ljava/awt/Area;', s.object('java/awt/Area', { x0: ['I', 0x7fffffff], y0: ['I', 0x7fffffff], x1: ['I', -1], y1: ['I', -1] })],
      composite: ['Ljava/awt/AlphaComposite;', (await s.call('java/awt/AlphaComposite', 'getInstance(IF)Ljava/awt/AlphaComposite;', [2, 1])).ret as JObject],
      xorColor: ['Ljava/awt/Color;', null],
    });
    expect(await s.call('java/awt/BDGraphicsBase', 'drawSpanN(IIII)V', [g, 1, 0, 2, 0x11223344])).toEqual({ ret: undefined, thrown: null });
    expect([...O.ints(buf)]).toEqual([0, 0x11223344, 0x11223344, 0]);
  });
});

describe('BDGraphicsBase.drawSpanN', () => {
  interface Graphics {
    readonly width: number;
    readonly height: number;
    readonly buf: readonly number[] | null;
    readonly clip: readonly [number, number, number, number] | null;
    readonly area: readonly [number, number, number, number];
    readonly composite: readonly [rule: number, alpha: number] | null;
    readonly xor: number | null;
    readonly xorSubclass: boolean;
  }

  function randomGraphics(r: () => number): Graphics {
    const width = int(r, 1, 40);
    const height = int(r, 1, 6);
    const buf = r() < 0.04 ? null : Array.from({ length: width * height - (r() < 0.1 ? int(r, 1, 5) : 0) }, () => pixel(r));
    const edge = (): number => pick(r, [0x7fffffff, -0x80000000, 0x7ffffff0]);
    const clip: Graphics['clip'] =
      r() < 0.03
        ? null
        : r() < 0.1
          ? [edge(), int(r, -5, 5), edge(), int(r, -5, 20)]
          : r() < 0.6
            ? [0, 0, width, height]
            : [int(r, -5, width), int(r, -2, height), int(r, -3, width + 5), int(r, -1, height + 2)];
    const area: Graphics['area'] = r() < 0.5 ? [0x7fffffff, 0x7fffffff, -1, -1] : [int(r, 0, 10), int(r, 0, 3), int(r, 0, 50), int(r, 0, 8)];
    const composite: Graphics['composite'] =
      r() < 0.03 ? null : [pick(r, [1, 2, 3, 3, 3, 2, int(r, 1, 12)]), pick(r, [1, 0.5, Math.fround(r()), Math.fround(r()), 0])];
    const xor = r() < 0.1 ? anyInt(r) : null;
    return { width, height, buf, clip, area, composite, xor, xorSubclass: xor !== null && r() < 0.3 };
  }

  /** A column or row, mostly inside the buffer. */
  const col = (r: () => number, g: Graphics): number => (r() < 0.7 ? int(r, 0, g.width - 1) : int(r, -6, g.width + 4));
  const row = (r: () => number, g: Graphics): number => (r() < 0.8 ? int(r, 0, g.height - 1) : int(r, -3, g.height + 3));

  async function build(s: Side, g: Graphics): Promise<JObject> {
    const rect = s.cls('java/awt/Rectangle');
    if (rect.state !== 'initialized') await s.construct('java/awt/Rectangle', '()V', []);
    const composite = g.composite ? ((await s.call('java/awt/AlphaComposite', 'getInstance(IF)Ljava/awt/AlphaComposite;', g.composite)).ret as JObject) : null;
    let xorColor: JObject | null = null;
    if (g.xor !== null) {
      xorColor = g.xorSubclass ? await s.construct('XorColor', '(I)V', [g.xor]) : await s.construct('java/awt/Color', '(IZ)V', [g.xor, 1]);
    }
    return s.object('java/awt/BDGraphicsBase', {
      width: ['I', g.width],
      backBuffer: ['[I', g.buf ? s.intArray(g.buf) : null],
      actualClip: ['Ljava/awt/Rectangle;', g.clip ? s.object('java/awt/Rectangle', { x: ['I', g.clip[0]], y: ['I', g.clip[1]], width: ['I', g.clip[2]], height: ['I', g.clip[3]] }) : null],
      dirty: ['Ljava/awt/Area;', s.object('java/awt/Area', { x0: ['I', g.area[0]], y0: ['I', g.area[1]], x1: ['I', g.area[2]], y1: ['I', g.area[3]] })],
      composite: ['Ljava/awt/AlphaComposite;', composite],
      xorColor: ['Ljava/awt/Color;', xorColor],
    });
  }

  /** Counts a case: thrown, or drew (changed a pixel), and whether the intrinsic ran it (no bytecode ran). */
  function tally(counts: { thrown: number; drawn: number; intrinsic: number }, g: Graphics, off: { out: Outcome; state: unknown }, intrinsic: boolean): void {
    if (off.out.thrown) counts.thrown++;
    const buf = (off.state as { buf: number[] | null }).buf;
    if (buf && g.buf && buf.some((v, k) => v !== g.buf![k])) {
      counts.drawn++;
      if (intrinsic) counts.intrinsic++;
    }
  }

  function state(s: Side, o: JObject): unknown {
    const buf = s.field(o, 'backBuffer', '[I') as JArray | null;
    const dirty = s.field(o, 'dirty', 'Ljava/awt/Area;') as JObject;
    return { buf: buf ? [...O.ints(buf)] : null, dirty: ['x0', 'y0', 'x1', 'y1'].map((f) => s.field(dirty, f, 'I')) };
  }

  it('one colour along a span: identical pixels, dirty area and exceptions', async () => {
    const key = 'java/awt/BDGraphicsBase.drawSpanN(IIII)V';
    const counts = { thrown: 0, drawn: 0, intrinsic: 0 };
    resetKernelCounts();
    for (let i = 0; i < 400; i++) {
      const r = rng(1000 + i);
      const g = randomGraphics(r);
      const args = [col(r, g), row(r, g), pick(r, [int(r, -3, g.width + 6), int(r, 1, g.width), 1, 0x7fffffff]), pixel(r)];
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const o = await build(s, g);
        const out = await s.call('java/awt/BDGraphicsBase', 'drawSpanN(IIII)V', [o, ...args]);
        return { out, state: state(s, o) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      tally(counts, g, res.off, bytecodesIn(key) === before);
    }
    // exceptions, drawing and declines all occur, and the intrinsic drew most of what was drawn
    expect(counts.thrown).toBeGreaterThan(5);
    expect(counts.drawn).toBeGreaterThan(100);
    expect(counts.intrinsic).toBeGreaterThan(counts.drawn * 0.7);
    expectKernels('fill');
  });

  it('pixels along a span, flipped or not: identical pixels, dirty area and exceptions', async () => {
    const key = 'java/awt/BDGraphicsBase.drawSpanN(III[IIZ)V';
    const counts = { thrown: 0, drawn: 0, intrinsic: 0 };
    resetKernelCounts();
    for (let i = 0; i < 400; i++) {
      const r = rng(5000 + i);
      const g = randomGraphics(r);
      const src = r() < 0.03 ? null : Array.from({ length: int(r, 0, 50) }, () => pixel(r));
      const length = pick(r, [int(r, -3, g.width + 6), int(r, 1, g.width), int(r, 1, g.width), 0x7fffffff]);
      const args = [col(r, g), row(r, g), length, pick(r, [int(r, -8, 30), int(r, 0, 10), 0]), int(r, 0, 1)];
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const o = await build(s, g);
        const out = await s.call('java/awt/BDGraphicsBase', key.slice(key.indexOf('.') + 1), [o, args[0]!, args[1]!, args[2]!, src ? s.intArray(src) : null, args[3]!, args[4]!]);
        return { out, state: state(s, o) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      tally(counts, g, res.off, bytecodesIn(key) === before);
    }
    expect(counts.thrown).toBeGreaterThan(5);
    expect(counts.drawn).toBeGreaterThan(100);
    expect(counts.intrinsic).toBeGreaterThan(counts.drawn * 0.7);
    expectKernels('blend');
  });

  it('an image whose rows are all whole is one call of the C module\'s blend, flipped or not, the dirty area as the rows leave it', async () => {
    const key = 'java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z';
    const r = rng(91000);
    for (let i = 0; i < 16; i++) {
      const g: Graphics = {
        width: 40, height: 12, buf: Array.from({ length: 480 }, () => pixel(r)), clip: [3, 1, 30, 9],
        area: [0x7fffffff, 0x7fffffff, -1, -1], composite: [pick(r, [2, 3]), pick(r, [1, 0.5])], xor: i % 4 === 3 ? anyInt(r) : null, xorSubclass: false,
      };
      const w = 9;
      const h = 5;
      const pixels = Array.from({ length: w * h }, () => pixel(r));
      // inside the clip, or cut by it on the left and at the top: R is the clip's part either way
      const at = i % 2 === 0 ? [6, 3] : [1, 0];
      const flips = [(i >> 1) & 1, (i >> 2) & 1];
      resetKernelCounts();
      const res = await both(async (s) => {
        const o = await build(s, g);
        const held = s.object('java/awt/BDImage', { width: ['I', w], height: ['I', h], backBuffer: ['[I', s.intArray(pixels)] });
        const out = await s.call('java/awt/BDGraphicsBase', key.slice(key.indexOf('.') + 1), [o, held, at[0]!, at[1]!, -1, -1, 0, 0, -1, -1, flips[0]!, flips[1]!, null, null]);
        return { out, state: state(s, o) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      expect(res.on.out.ret).toBe(1);
      // the side with intrinsics drew with one call, not one a row
      if (process.env['BDJ_NATIVE'] === '1') expect(kernelCounts().handled.blend, `case ${i}`).toBe(1);
      else expect(kernelCounts().handled.blend).toBe(0);
    }
  });

  it('an image drawn onto its own back buffer, one row and one column along, reads the rows as the Java loop does', async () => {
    const key = 'java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z';
    const r = rng(93000);
    const before = bytecodesIn(key);
    for (let i = 0; i < 24; i++) {
      const width = 13;
      const height = 7;
      const g: Graphics = {
        width, height, buf: Array.from({ length: width * height }, () => pixel(r)), clip: [0, 0, width, height],
        area: [0x7fffffff, 0x7fffffff, -1, -1], composite: [[2, 3, 3][i % 3]!, pick(r, [1, 0.5, Math.fround(r())])], xor: i % 6 === 5 ? anyInt(r) : null, xorSubclass: false,
      };
      // down and right of the pixels it reads, or up and left
      const down = i % 2 === 0;
      const flips = [(i >> 1) & 1, (i >> 2) & 1];
      resetKernelCounts();
      const res = await both(async (s) => {
        const o = await build(s, g);
        const back = s.field(o, 'backBuffer', '[I') as JArray;
        const held = s.object('java/awt/BDImage', { width: ['I', width], height: ['I', height], backBuffer: ['[I', back] });
        const [at, from] = down ? [1, 0] : [0, 1];
        const out = await s.call('java/awt/BDGraphicsBase', key.slice(key.indexOf('.') + 1), [o, held, at, at, width - 1, height - 1, from, from, width - 1, height - 1, flips[0]!, flips[1]!, null, null]);
        return { out, state: state(s, o) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      expect(res.on.out.ret).toBe(1);
      expect((res.off.state as { buf: number[] }).buf).not.toEqual(g.buf);
      if (process.env['BDJ_NATIVE'] === '1') expect(kernelCounts().handled.blend, `case ${i}`).toBe(1);
      else expect(kernelCounts().handled.blend).toBe(0);
    }
    // the intrinsic drew them, not the bytecode
    expect(bytecodesIn(key) - before).toBe(0);
  });

  it('a whole image (drawImageN): identical pixels, dirty area, result and exceptions, complete or not, flipped or not', async () => {
    const key = 'java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z';
    const counts = { thrown: 0, drawn: 0, intrinsic: 0 };
    resetKernelCounts();
    for (let i = 0; i < 800; i++) {
      const r = rng(7000 + i);
      const g = randomGraphics(r);
      const w = int(r, 1, 12);
      const h = int(r, 1, 5);
      const pixels = r() < 0.03 ? null : Array.from({ length: w * h - (r() < 0.05 ? int(r, 1, 3) : 0) }, () => pixel(r));
      const consumer = r() < 0.5;
      const status = r() < 0.85 ? 32 | int(r, 0, 31) : int(r, 0, 31);
      const noImage = r() < 0.02;
      const kind = pick(r, ['plain', 'plain', 'buffered', 'dvb', 'empty'] as const);
      const sw = pick(r, [-1, -1, w, int(r, 0, w + 1)]);
      const sh = pick(r, [-1, -1, h, int(r, 0, h + 1)]);
      const dw = r() < 0.9 ? sw : pick(r, [-1, 0, int(r, 1, w + 2)]);
      const dh = r() < 0.9 ? sh : pick(r, [-1, 0, int(r, 1, h + 2)]);
      const origin = [int(r, -2, 3), int(r, -1, 2)];
      const bg = r() < 0.05 ? pixel(r) : null;
      const ints = [int(r, -4, g.width - 1), int(r, -2, g.height - 1), dw, dh, pick(r, [0, 0, int(r, -1, 3)]), pick(r, [0, 0, int(r, -1, 2)]), sw, sh, int(r, 0, 1), int(r, 0, 1)];
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const o = await build(s, g);
        s.jvm.setField(o, 'originX', 'I', origin[0]!);
        s.jvm.setField(o, 'originY', 'I', origin[1]!);
        const fields = { width: ['I', w], height: ['I', h], backBuffer: ['[I', pixels ? s.intArray(pixels) : null] } as const;
        const held = consumer ? s.object('java/awt/BDImageConsumer', { ...fields, status: ['I', status] }) : s.object('java/awt/BDImage', fields);
        // the image itself, or one a BufferedImage or a DVBBufferedImage holds (or would: 'empty' holds none)
        const buffered = (peer: JObject | null): JObject => s.object('java/awt/image/BufferedImage', { peer: ['Lsun/awt/image/BufferedImagePeer;', peer] });
        const img = noImage
          ? null
          : kind === 'plain'
            ? held
            : kind === 'buffered'
              ? buffered(held)
              : s.object('org/dvb/ui/DVBBufferedImage', { bufferedImage: ['Ljava/awt/image/BufferedImage;', kind === 'empty' ? (i % 2 ? null : buffered(null)) : buffered(held)] });
        const colour = bg === null ? null : await s.construct('java/awt/Color', '(IZ)V', [bg, 1]);
        const out = await s.call('java/awt/BDGraphicsBase', key.slice(key.indexOf('.') + 1), [o, img, ...ints, colour, null]);
        return { out, state: state(s, o) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      tally(counts, g, res.off, bytecodesIn(key) === before);
    }
    expect(counts.thrown).toBeGreaterThan(5);
    expect(counts.drawn).toBeGreaterThan(100);
    expect(counts.intrinsic).toBeGreaterThan(counts.drawn * 0.5);
    expectKernels('blend');
  });
});

describe('Rectangle: the constructor, reshape, isEmpty and add', () => {
  it('leave the fields the Java code leaves, and throw where it throws', async () => {
    const R = 'java/awt/Rectangle';
    const edge = (r: () => number): number => pick(r, [int(r, -20, 60), int(r, -20, 60), int(r, 0, 2000), 0x7fffffff, -0x80000000, 0x7ffffff0, -1, 0]);
    let intrinsic = 0;
    for (let i = 0; i < 400; i++) {
      const r = rng(52000 + i);
      const a = [edge(r), edge(r), edge(r), edge(r)];
      const b = [edge(r), edge(r), edge(r), edge(r)];
      const c = [edge(r), edge(r), edge(r), edge(r)];
      const other = pick(r, ['rect', 'rect', 'rect', 'rect', 'self', 'null'] as const);
      const before = bytecodesIn(`${R}.add(Ljava/awt/Rectangle;)V`);
      const res = await both(async (s) => {
        const four = (o: JObject): JValue[] => ['x', 'y', 'width', 'height'].map((f) => s.field(o, f, 'I'));
        const t = await s.construct(R, '(IIII)V', a);
        const made = four(t);
        const empty = (await s.call(R, 'isEmpty()Z', [t])).ret;
        const o = other === 'null' ? null : other === 'self' ? t : await s.construct(R, '(IIII)V', b);
        const added = await s.call(R, 'add(Ljava/awt/Rectangle;)V', [t, o]);
        const sum = four(t);
        await s.call(R, 'reshape(IIII)V', [t, ...c]);
        const reshaped = four(t);
        const emptyAfter = (await s.call(R, 'isEmpty()Z', [t])).ret;
        // the rest of the bookkeeping methods, each on the rectangle as the one before left it
        const more: unknown[] = [];
        const result = async (key: string, args: JValue[]): Promise<void> => {
          const out = await s.call(R, key, [t, ...args]);
          more.push(key, out.thrown ?? (out.ret === undefined || !returnsRef(out) || out.ret === null ? out.ret : [out.ret === t ? 'this' : 'new', ...four(out.ret as JObject)]), four(t));
        };
        await result('intersects(Ljava/awt/Rectangle;)Z', [o]);
        await result('union(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;', [o]);
        await result('intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;', [o]);
        await result('translate(II)V', [b[0]!, a[1]!]);
        await result('setSize(II)V', [a[2]!, b[3]!]);
        await result('resize(II)V', [c[2]!, a[3]!]);
        await result('setBounds(IIII)V', b);
        await result('intersects(Ljava/awt/Rectangle;)Z', [o]);
        await result('setBounds(Ljava/awt/Rectangle;)V', [o]);
        const copy = s.keep(s.jvm.heap.newObject(s.cls(R)));
        const copied = await s.call(R, '<init>(Ljava/awt/Rectangle;)V', [copy, o]);
        return { made, empty, added, sum, reshaped, emptyAfter, more, copied: copied.thrown ?? four(copy) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(`${R}.add(Ljava/awt/Rectangle;)V`) === before) intrinsic++;
    }
    // on the C module the loop runs add's own bytecode, which costs less there than the trip out to the intrinsic
    // (BYTECODE_ON_LOOP); everywhere else the intrinsic takes all but the cases it leaves
    if (process.env['BDJ_NATIVE'] === '1') expect(intrinsic).toBe(0);
    else expect(intrinsic).toBeGreaterThan(300);
    expect(bytecodesIn(`${R}.<init>(IIII)V`)).toBe(0);
    expect(bytecodesIn(`${R}.reshape(IIII)V`)).toBe(0);
    expect(bytecodesIn(`${R}.isEmpty()Z`)).toBe(0);
    expect(bytecodesIn(`${R}.resize(II)V`)).toBe(0);
    // translate, like add, is left to its bytecode on the C module
    if (process.env['BDJ_NATIVE'] === '1') expect(bytecodesIn(`${R}.translate(II)V`)).toBeGreaterThan(0);
    else expect(bytecodesIn(`${R}.translate(II)V`)).toBe(0);
  });
});

describe('ArrayList.get', () => {
  it('returns the element the Java code returns, and throws where it throws', async () => {
    const L = 'java/util/ArrayList';
    const key = `${L}.get(I)Ljava/lang/Object;`;
    let intrinsic = 0;
    for (let i = 0; i < 60; i++) {
      const r = rng(53000 + i);
      const items = Array.from({ length: int(r, 0, 12) }, () => (r() < 0.1 ? null : `item ${int(r, 0, 99)}`));
      const indexes = Array.from({ length: 6 }, () => (r() < 0.8 ? int(r, 0, Math.max(0, items.length - 1)) : int(r, -2, items.length + 12)));
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const list = await s.construct(L, '()V', []);
        for (const item of items) await s.call(L, 'add(Ljava/lang/Object;)Z', [list, item === null ? null : s.keep(s.jvm.heap.newString(item))]);
        const outs: unknown[] = [];
        for (const index of indexes) {
          const o = await s.call(L, 'get(I)Ljava/lang/Object;', [list, index]);
          outs.push(o.thrown ?? (o.ret === null ? null : s.jvm.heap.jsString(o.ret as JObject)));
        }
        return outs;
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(15);
  });
});

describe('BDGraphicsBase.drawSpanN reading its own back buffer (src aliases backBuffer)', () => {
  it('reads pixels the same span has already overwritten exactly as the Java loop does, flipped or not', async () => {
    const key = 'java/awt/BDGraphicsBase.drawSpanN(III[IIZ)V';
    let drawn = 0;
    let overlapping = 0;
    const before = bytecodesIn(key);
    resetKernelCounts();
    for (let i = 0; i < 300; i++) {
      const r = rng(40000 + i);
      const width = int(r, 2, 40);
      const height = int(r, 1, 5);
      const buf = Array.from({ length: width * height }, () => pixel(r));
      const y = int(r, 0, height - 1);
      const x = int(r, -2, width - 1);
      const length = int(r, 1, width + 2);
      // a source offset near the destination, so the source and destination ranges overlap either way
      const srcOffset = y * width + x + int(r, -4, 4);
      const flip = int(r, 0, 1);
      const rule = pick(r, [2, 3, 3, 1]);
      const extraAlpha = pick(r, [1, 0.5, Math.fround(r())]);
      if (Math.abs(srcOffset - (y * width + x)) < length) overlapping++;
      const res = await both(async (s) => {
        const rect = s.cls('java/awt/Rectangle');
        if (rect.state !== 'initialized') await s.construct('java/awt/Rectangle', '()V', []);
        const composite = (await s.call('java/awt/AlphaComposite', 'getInstance(IF)Ljava/awt/AlphaComposite;', [rule, extraAlpha])).ret as JObject;
        const back = s.intArray(buf);
        const o = s.object('java/awt/BDGraphicsBase', {
          width: ['I', width],
          backBuffer: ['[I', back],
          actualClip: ['Ljava/awt/Rectangle;', s.object('java/awt/Rectangle', { x: ['I', 0], y: ['I', 0], width: ['I', width], height: ['I', height] })],
          dirty: ['Ljava/awt/Area;', s.object('java/awt/Area', { x0: ['I', 0x7fffffff], y0: ['I', 0x7fffffff], x1: ['I', -1], y1: ['I', -1] })],
          composite: ['Ljava/awt/AlphaComposite;', composite],
          xorColor: ['Ljava/awt/Color;', null],
        });
        const out = await s.call('java/awt/BDGraphicsBase', key.slice(key.indexOf('.') + 1), [o, x, y, length, back, srcOffset, flip]);
        return { out, buf: [...O.ints(back)] };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (res.off.buf.some((v, k) => v !== buf[k])) drawn++;
    }
    expect(overlapping).toBeGreaterThan(150);
    expect(drawn).toBeGreaterThan(150);
    // the intrinsic ran these, not the bytecode
    expect(bytecodesIn(key) - before).toBe(0);
    expectKernels('blend');
  });
});

describe('BDImageConsumer.setPixels: every colour model gives the pixels the Java loop gives', () => {
  /** A contiguous mask of `bits` bits at `shift`. */
  const mask = (bits: number, shift: number): number => (bits === 0 ? 0 : (((2 ** bits - 1) * 2 ** shift) | 0));

  /**
   * Kinds: a DirectColorModel (random sRGB masks, with or without alpha), the default RGB model, a disc's own, or an
   * IndexColorModel of 8 bits (a random palette).
   */
  async function model(s: Side, r: () => number, kind: number): Promise<JObject> {
    if (kind === 1) return (await s.call('java/awt/image/ColorModel', 'getRGBdefault()Ljava/awt/image/ColorModel;', [])).ret as JObject;
    if (kind === 2) return s.construct('OddModel', '(I)V', [32]);
    if (kind === 3) return s.construct('java/awt/image/IndexColorModel', '(II[IIZII)V', [8, 256, s.intArray(Array.from({ length: 256 }, () => anyInt(r))), 0, 1, -1, 0]);
    const bits = [int(r, 1, 8), int(r, 1, 8), int(r, 1, 8), pick(r, [0, 8, int(r, 1, 8)])];
    const masks = bits.map((b, k) => mask(b, [24, 16, 8, 32][k]! - b));
    // (a premultiplied model needs sun.java2d.cmm, which the trimmed class library leaves out)
    return s.construct('java/awt/image/DirectColorModel', '(IIIII)V', [32, masks[0]!, masks[1]!, masks[2]!, masks[3]!]);
  }

  it.each([['int[]', false], ['byte[]', true]] as const)('%s pixels: identical back buffers, and exceptions where Java throws', async (_name, bytes) => {
    const key = `java/awt/BDImageConsumer.setPixels(IIIILjava/awt/image/ColorModel;${bytes ? '[B' : '[I'}II)V`;
    const kinds = [0, 0, 0, 0];
    const before = [bytecodesIn(key), bytecodesIn(key, 'off')];
    resetKernelCounts();
    for (let i = 0; i < 240; i++) {
      const r = rng((bytes ? 52000 : 51000) + i);
      const kind = i % 4;
      const width = int(r, 1, 24);
      const height = int(r, 1, 8);
      const w = int(r, 0, width);
      const h = int(r, 0, height);
      const x = r() < 0.9 ? int(r, 0, width - w) : int(r, -2, width);
      const y = r() < 0.9 ? int(r, 0, height - h) : int(r, -2, height);
      const scansize = w + int(r, 0, 3);
      const count = h * scansize + int(r, -2, 4);
      const pixels = Array.from({ length: Math.max(0, count) }, () => (bytes ? int(r, -128, 127) : anyInt(r)));
      const seed = r() * 1e9;
      const res = await both(async (s) => {
        const cm = await model(s, rng(seed), kind);
        const image = await s.construct('java/awt/BDImageConsumer', '(Ljava/awt/image/ImageProducer;)V', [null]);
        const dims = await s.call('java/awt/BDImageConsumer', 'setDimensions(II)V', [image, width, height]);
        const px = bytes ? s.byteArray(pixels) : s.intArray(pixels);
        const out = await s.call('java/awt/BDImageConsumer', key.slice(key.indexOf('.') + 1), [image, x, y, w, h, cm, px, 0, scansize]);
        const buf = s.field(image, 'backBuffer', '[I') as JArray | null;
        return { dims, out, buf: buf ? [...O.ints(buf)] : null };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (!res.off.out.thrown && w > 0 && h > 0) kinds[kind]!++;
    }
    // each kind drew images, through the hook (Direct, default, indexed) or the bytecode (the disc's model, a quarter)
    expect(kinds.every((n) => n > 25), String(kinds)).toBe(true);
    expect(bytecodesIn(key) - before[0]!).toBeLessThan((bytecodesIn(key, 'off') - before[1]!) * 0.75);
    // on the C module its pixel kernels converted the rows of the models it takes (the default model, eight-bit masks
    // and the palettes); without it, none
    if (process.env['BDJ_NATIVE'] === '1') expect(kernelCounts().handled.pixels).toBeGreaterThan(50);
    else expect(kernelCounts().handled.pixels).toBe(0);
    expect(kernelCounts().refused.pixels).toBe(0);
  });

  it.each([['premultiplied'], ['scaled'], ['not sRGB']] as const)('a %s model: the same back buffers, its pixels converted in TypeScript, never by the C module', async (what) => {
    const key = 'java/awt/BDImageConsumer.setPixels(IIIILjava/awt/image/ColorModel;[III)V';
    resetKernelCounts();
    let drawn = 0;
    for (let i = 0; i < 12; i++) {
      const r = rng(53000 + i);
      const width = int(r, 4, 16);
      const height = int(r, 2, 5);
      const pixels = Array.from({ length: width * height }, () => anyInt(r));
      const res = await both(async (s) => {
        // eight-bit masks, which C would take but for the one field set here (a 5-6-5 model for 'scaled')
        const cm = what === 'scaled'
          ? await s.construct('java/awt/image/DirectColorModel', '(IIIII)V', [16, 0xf800, 0x07e0, 0x001f, 0])
          : await s.construct('java/awt/image/DirectColorModel', '(IIIII)V', [32, 0xff0000, 0xff00, 0xff, 0xff000000 | 0]);
        if (what === 'premultiplied') s.jvm.setField(cm, 'isAlphaPremultiplied', 'Z', 1);
        if (what === 'not sRGB') s.jvm.setField(cm, 'is_sRGB', 'Z', 0);
        const image = await s.construct('java/awt/BDImageConsumer', '(Ljava/awt/image/ImageProducer;)V', [null]);
        await s.call('java/awt/BDImageConsumer', 'setDimensions(II)V', [image, width, height]);
        const out = await s.call('java/awt/BDImageConsumer', key.slice(key.indexOf('.') + 1), [image, 0, 0, width, height, cm, s.intArray(pixels), 0, width]);
        const buf = s.field(image, 'backBuffer', '[I') as JArray | null;
        return { out, buf: buf ? [...O.ints(buf)] : null };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (!res.off.out.thrown) drawn++;
    }
    // (a model that is not sRGB needs colour conversion the trimmed class library leaves out: both sides throw alike)
    if (what !== 'not sRGB') expect(drawn).toBeGreaterThan(0);
    expect(kernelCounts().handled.pixels).toBe(0);
  });
});

describe('BDRootWindow.isBackBufferClear', () => {
  it('returns what the Java loop returns, and throws where it throws', async () => {
    for (let i = 0; i < 200; i++) {
      const r = rng(9000 + i);
      const width = int(r, -2, 30);
      const height = int(r, -2, 10);
      const n = Math.max(0, width * height) + (r() < 0.2 ? int(r, -5, 5) : 0);
      const buf = r() < 0.05 ? null : Array.from({ length: Math.max(0, n) }, () => (r() < 0.02 ? anyInt(r) : 0));
      const res = await both(async (s) => {
        const o = s.object('java/awt/BDRootWindow', { width: ['I', width], height: ['I', height], backBuffer: ['[I', buf ? s.intArray(buf) : null] });
        return s.call('java/awt/BDRootWindow', 'isBackBufferClear()Z', [o]);
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
  });
});

describe('Arrays.fill(int[], int)', () => {
  it('fills as the Java loop does, and throws for null', async () => {
    for (let i = 0; i < 20; i++) {
      const r = rng(12000 + i);
      const a = i === 0 ? null : Array.from({ length: int(r, 0, 40) }, () => anyInt(r));
      const v = anyInt(r);
      const res = await both(async (s) => {
        const arr = a ? s.intArray(a) : null;
        const out = await s.call('java/util/Arrays', 'fill([II)V', [arr, v]);
        return { out, arr: arr ? [...O.ints(arr)] : null };
      });
      expect(res.on).toEqual(res.off);
    }
  });
});

describe('PNGImageDecoder.update_crc', () => {
  it('returns the Java CRC, and throws where Java throws', async () => {
    resetKernelCounts();
    for (let i = 0; i < 200; i++) {
      const r = rng(13000 + i);
      const buf = r() < 0.05 ? null : Array.from({ length: int(r, 0, 64) }, () => int(r, -128, 127));
      const args = [anyInt(r), int(r, -3, 70), int(r, -3, 70)];
      const res = await both((s) => s.call('sun/awt/image/PNGImageDecoder', 'update_crc(I[BII)I', [args[0]!, buf ? s.byteArray(buf) : null, args[1]!, args[2]!]));
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    // on the C module (BDJ_NATIVE=1) zlib computes the CRCs the intrinsic takes; without it, none
    if (process.env['BDJ_NATIVE'] === '1') expect(kernelCounts().handled.crc32).toBeGreaterThan(0);
    else expect(kernelCounts().handled.crc32).toBe(0);
  });
});

describe('DirectColorModel.getRGB(int)', () => {
  /** A contiguous mask of `bits` bits at `shift`. */
  const mask = (bits: number, shift: number): number => (bits === 0 ? 0 : (((2 ** bits - 1) * 2 ** shift) | 0));

  it('converts pixels as the Java getters do, sRGB with and without alpha, premultiplied or not', async () => {
    const key = 'java/awt/image/DirectColorModel.getRGB(I)I';
    const before = bytecodesIn(key);
    let models = 0;
    for (let i = 0; i < 60; i++) {
      const r = rng(15000 + i);
      const bits = [int(r, 1, 8), int(r, 1, 8), int(r, 1, 8), pick(r, [0, 8, int(r, 1, 8)])];
      const shifts = [24 - bits[0]!, 16 - bits[1]!, 8 - bits[2]!, 32 - bits[3]!];
      const masks = bits.map((b, k) => mask(b, shifts[k]!));
      const premultiplied = masks[3] !== 0 && r() < 0.5 ? 1 : 0;
      const pixels = Array.from({ length: 30 }, () => anyInt(r));
      const res = await both(async (s) => {
        let cm: JObject;
        try {
          if (premultiplied) {
            const cs = (await s.call('java/awt/color/ColorSpace', 'getInstance(I)Ljava/awt/color/ColorSpace;', [1000])).ret as JObject;
            cm = await s.construct('java/awt/image/DirectColorModel', '(Ljava/awt/color/ColorSpace;IIIIIZI)V', [cs, 32, masks[0]!, masks[1]!, masks[2]!, masks[3]!, 1, 3]);
          } else {
            cm = await s.construct('java/awt/image/DirectColorModel', '(IIIII)V', [32, masks[0]!, masks[1]!, masks[2]!, masks[3]!]);
          }
        } catch (e) {
          return { model: String(e), out: [] };
        }
        const out: Outcome[] = [];
        for (const p of pixels) {
          out.push(await s.call('java/awt/image/DirectColorModel', 'getRGB(I)I', [cm, p]));
          out.push(await s.call('IntrinsicCalls', 'getRGB(Ljava/awt/image/ColorModel;I)I', [cm, p]));
        }
        return { model: 'ok', out };
      });
      expect(res.on, `model ${i}`).toEqual(res.off);
      if (res.off.model === 'ok') models++;
    }
    expect(models).toBeGreaterThan(40);
    expect(bytecodesIn(key) - before).toBe(0);
  });
});

describe('SHA.implCompress0', () => {
  it('expands W and adds the block into state as the Java rounds do', async () => {
    const key = 'sun/security/provider/SHA.implCompress0([BI)V';
    for (let i = 0; i < 60; i++) {
      const r = rng(17000 + i);
      const w = Array.from({ length: i < 3 ? int(r, 70, 80) : 80 }, () => anyInt(r));
      const state = Array.from({ length: i === 3 ? 4 : 5 }, () => anyInt(r));
      const res = await both(async (s) => {
        const sha = await s.construct('sun/security/provider/SHA', '()V', []);
        const W = s.intArray(w);
        const st = s.intArray(state);
        s.jvm.setField(sha, 'W', '[I', W);
        s.jvm.setField(sha, 'state', '[I', st);
        const out = await s.call('sun/security/provider/SHA', 'implCompress0([BI)V', [sha, null, 0]);
        return { out, W: [...O.ints(W)], state: [...O.ints(st)] };
      });
      expect(res.on, `block ${i}`).toEqual(res.off);
    }
    // the four short-array cases ran the bytecode (and threw); the rest ran the intrinsic
    expect(bytecodesIn(key)).toBeLessThan(bytecodesIn(key, 'off') / 10);
  });
});

describe('BigInteger.implMulAdd', () => {
  it('multiply-accumulates words and returns the carry as the Java loop does, throwing where it throws', async () => {
    const key = 'java/math/BigInteger.implMulAdd([I[IIII)I';
    let intrinsic = 0;
    for (let i = 0; i < 300; i++) {
      const r = rng(19000 + i);
      const word = (): number => pick(r, [anyInt(r), anyInt(r), -1, 0, 1, -2147483648]);
      const out = r() < 0.02 ? null : Array.from({ length: int(r, 0, 12) }, word);
      const input = r() < 0.02 ? null : Array.from({ length: int(r, 0, 12) }, word);
      // mostly in range: offset counts from the end of out, len words of in
      const len = r() < 0.8 && input ? int(r, 0, input.length) : int(r, -1, 13);
      const offset = r() < 0.8 && out ? int(r, 0, Math.max(0, out.length - Math.max(len, 0))) : int(r, -2, 13);
      const args = [offset, len, word()];
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const o = out ? s.intArray(out) : null;
        const ret = await s.call('java/math/BigInteger', 'implMulAdd([I[IIII)I', [o, input ? s.intArray(input) : null, args[0]!, args[1]!, args[2]!]);
        return { ret, out: o ? [...O.ints(o)] : null };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(150);
  });
});

describe('String methods and the UTF-8 decoder', () => {
  /** A random string: ASCII mostly, sometimes Latin-1, BMP and surrogate chars. */
  const randomString = (r: () => number, max = 12): string =>
    Array.from({ length: int(r, 0, max) }, () => String.fromCharCode(pick(r, [int(r, 97, 100), int(r, 32, 126), int(r, 0x80, 0xff), int(r, 0x100, 0xd7ff), int(r, 0xd800, 0xdfff)]))).join('');

  it('hashCode, charAt, equals, indexOf, lastIndexOf and startsWith return what the Java code returns', async () => {
    const S = 'java/lang/String';
    for (let i = 0; i < 300; i++) {
      const r = rng(21000 + i);
      const a = randomString(r);
      const b = r() < 0.3 ? a : r() < 0.5 ? a.slice(0, int(r, 0, a.length)) : randomString(r);
      const ch = pick(r, [a.charCodeAt(int(r, 0, Math.max(0, a.length - 1))) || 97, int(r, 97, 100), -1, 0x10000 + int(r, 0, 0xfff), 0xffff]);
      const from = pick(r, [int(r, -3, a.length + 3), 0, -0x80000000, 0x7fffffff]);
      const at = int(r, -2, a.length + 1);
      const other = pick(r, ['b', 'a', null] as const);
      const prefix = r() < 0.05 ? null : 'b';
      const offset = pick(r, [0, int(r, -2, a.length + 2)]);
      const res = await both(async (s) => {
        const sa = s.keep(s.jvm.heap.newString(a));
        const sb = s.keep(s.jvm.heap.newString(b));
        const out: Outcome[] = [];
        out.push(await s.call(S, 'hashCode()I', [sa]));
        out.push(await s.call(S, 'hashCode()I', [sa])); // cached
        out.push(await s.call(S, 'charAt(I)C', [sa, at]));
        out.push(await s.call(S, 'equals(Ljava/lang/Object;)Z', [sa, other === 'b' ? sb : other === 'a' ? sa : null]));
        out.push(await s.call(S, 'equals(Ljava/lang/Object;)Z', [sa, s.jvm.mirror(s.cls(S))])); // not a String
        out.push(await s.call(S, 'indexOf(II)I', [sa, ch, from]));
        out.push(await s.call(S, 'lastIndexOf(II)I', [sa, ch, from]));
        out.push(await s.call(S, 'startsWith(Ljava/lang/String;I)Z', [sa, prefix === null ? null : sb, offset]));
        return { out, hash: s.field(sa, 'hash', 'I') };
      });
      expect(res.on, `case ${i}: ${JSON.stringify([a, b])}`).toEqual(res.off);
    }
  });

  it('UTF_8.Decoder.decode copies ASCII as the Java loops do, and leaves the rest to them', async () => {
    const key = 'sun/nio/cs/UTF_8$Decoder.decode([BII[C)I';
    let intrinsic = 0;
    for (let i = 0; i < 200; i++) {
      const r = rng(23000 + i);
      const bytes = Array.from({ length: int(r, 0, 24) }, () => (r() < 0.9 ? int(r, 0, 127) : int(r, -128, -1)));
      // the last cases: sp + len wraps past sp, so the bytecode reads (and throws) though len <= 0
      const wrap = i >= 195;
      const sp = wrap ? -2147483000 - i : r() < 0.8 ? int(r, 0, bytes.length) : int(r, -2, bytes.length + 2);
      const len = wrap ? -1000 : r() < 0.8 ? int(r, 0, Math.max(0, bytes.length - Math.max(sp, 0))) : int(r, -2, 30);
      const daLen = r() < 0.8 ? Math.max(len, 0) + int(r, 0, 3) : int(r, 0, 30);
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const charset = (await s.call('java/nio/charset/Charset', 'forName(Ljava/lang/String;)Ljava/nio/charset/Charset;', [s.keep(s.jvm.heap.newString('UTF-8'))])).ret as JObject;
        const decoder = (await s.call(O.classOf(charset).name, 'newDecoder()Ljava/nio/charset/CharsetDecoder;', [charset])).ret as JObject;
        const da = s.keep(s.jvm.heap.newArray(s.jvm.loader.arrayOf(s.jvm.loader.primitive('C')), daLen));
        const out = await s.call('sun/nio/cs/UTF_8$Decoder', 'decode([BII[C)I', [decoder, s.byteArray(bytes), sp, len, da]);
        return { out, da: [...O.chars(da)] };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(60);
  });
});

describe('PNG decoding into an image (PNGImageDecoder.produceImage row loop, BDImageConsumer.setPixels)', () => {
  let files = 0;

  /** Decodes `png` the way libbluray's toolkit images do (FileImageSource into a BDImageConsumer), on this thread. */
  const decode = (s: Side, png: Uint8Array): Promise<unknown> => decodePng(s, png, `/tmp/intrinsics-${files++}.png`);

  const TYPES: readonly [colorType: number, depth: number][] = [
    [0, 1], [0, 2], [0, 4], [0, 8], [0, 16],
    [2, 8], [2, 16],
    [3, 1], [3, 2], [3, 4], [3, 8],
    [4, 8], [4, 16],
    [6, 8], [6, 16],
  ];

  it.each(TYPES)('colour type %i, %i bits: the same image, interlaced or not, with or without tRNS', async (colorType, depth) => {
    const key = 'sun/awt/image/PNGImageDecoder.produceImage()V';
    const before = [bytecodesIn(key), bytecodesIn(key, 'off')];
    resetKernelCounts();
    // the kinds of row C was asked to pack
    const helpers = sides.on.jvm.natives.helpers;
    const pack = helpers.packPngRow;
    const kinds = new Set<number>();
    if (pack !== undefined) helpers.packPngRow = (kind, ...rest) => (kinds.add(kind), pack(kind, ...rest));
    onTestFinished(() => void (helpers.packPngRow = pack));
    let pixels = 0;
    for (let i = 0; i < 6; i++) {
      const r = rng(20000 + colorType * 100 + depth * 10 + i);
      const png = randomPng(r, { colorType, depth, interlace: i % 2 === 1, trns: i >= 2 && r() < 0.7 });
      const res = await both((s) => decode(s, png));
      expect(res.on, `image ${i}`).toEqual(res.off);
      const off = res.off as { buf: number[] | null; status: number };
      pixels += off.buf?.length ?? 0;
    }
    // on the C module, 8-bit RGB and RGBA rows and 8-bit grey and palette samples are packed there; 16-bit rows,
    // fewer bits and grey with alpha stay in TypeScript
    const packed = process.env['BDJ_NATIVE'] === '1' && depth === 8 && colorType !== 4;
    if (packed) {
      expect(kernelCounts().handled.pngRow).toBeGreaterThan(0);
      expect([...kinds]).toEqual([colorType === 6 ? PNG_ROW_RGBA : colorType === 2 ? PNG_ROW_RGB : PNG_ROW_BYTES]);
    } else expect(kernelCounts().handled.pngRow).toBe(0);
    expect(kernelCounts().refused.pngRow).toBe(0);
    expect(pixels).toBeGreaterThan(0);
    // the row loop ran in the hook: the Java loop's ten and more bytecodes a pixel not run (the method's work outside
    // it, a grey image's 256-entry palette among it, is the same on both sides)
    expect((bytecodesIn(key, 'off') - before[1]!) - (bytecodesIn(key) - before[0]!)).toBeGreaterThan(10 * pixels);
  });

  it('a truncated PNG fails the same way', async () => {
    for (let i = 0; i < 6; i++) {
      const r = rng(30000 + i);
      const png = randomPng(r, { colorType: pick(r, [2, 6, 3]), depth: 8, interlace: r() < 0.5, trns: false });
      const cut = png.subarray(0, int(r, 40, png.length - 13));
      const res = await both((s) => decode(s, cut));
      expect(res.on, `image ${i}`).toEqual(res.off);
    }
  });
});

// ---- the start-up intrinsics and loop hooks (5d Task 11) ----

/** An Outcome with a returned String or array as its contents (objects of the two JVMs are never equal themselves). */
function plain(s: Side, o: Outcome): { ret: unknown; thrown: string | null } {
  const v = o.ret;
  if (v === null || v === undefined || !returnsRef(o)) return { ret: v, thrown: o.thrown };
  if (O.isArray(v as JObject)) return { ret: [...O.elements(v as JObject)] as unknown[], thrown: o.thrown };
  const obj = v as JObject;
  return { ret: O.classOf(obj).name === 'java/lang/String' ? `"${s.jvm.heap.jsString(obj)}"` : `<${O.classOf(obj).name}>`, thrown: o.thrown };
}

/** A random string: ASCII letters, digits and punctuation mostly, sometimes Latin-1 or beyond. */
const textOf = (r: () => number, max = 16): string =>
  Array.from({ length: int(r, 0, max) }, () =>
    String.fromCharCode(pick(r, [int(r, 65, 90), int(r, 97, 122), int(r, 48, 57), pick(r, [45, 95, 47, 32, 58, 46]), int(r, 32, 126), int(r, 0x80, 0xff), int(r, 0x100, 0x7ff)])),
  ).join('');

/** Random bytes, mostly printable ASCII and line ends, with a share of negative (non-ASCII) ones. */
const asciiBytes = (r: () => number, n: number, high = 0.05): number[] =>
  Array.from({ length: n }, () => (r() < high ? int(r, -128, -1) : pick(r, [int(r, 32, 126), 10, 13, int(r, 0, 127)])));

/** A string's chars as signed bytes (each char's low byte). */
const bytesOf = (text: string): number[] => [...text].map((c) => ((c.charCodeAt(0) & 0xff) << 24) >> 24);

describe('start-up intrinsics: java.lang and java.util', () => {
  const S = 'java/lang/String';
  const APPEND = 'java/lang/AbstractStringBuilder.append(Ljava/lang/String;)Ljava/lang/AbstractStringBuilder;';

  it('String.getChars and StringBuilder/AbstractStringBuilder.append(String) copy as the Java code does', async () => {
    let intrinsic = 0;
    for (let i = 0; i < 200; i++) {
      const r = rng(40000 + i);
      const a = textOf(r);
      const begin = r() < 0.8 ? int(r, 0, a.length) : int(r, -2, a.length + 2);
      const end = r() < 0.8 ? int(r, begin, a.length) : int(r, -2, a.length + 2);
      const dstLen = r() < 0.05 ? null : int(r, 0, 20);
      const at = r() < 0.8 ? int(r, 0, Math.max(0, (dstLen ?? 0) - (end - begin))) : int(r, -2, 22);
      const cap = int(r, 0, 24);
      const append = r() < 0.05 ? null : textOf(r, 20);
      const before = bytecodesIn(APPEND);
      const res = await both(async (s) => {
        const dst = dstLen === null ? null : s.keep(s.jvm.heap.newArray(s.jvm.loader.arrayOf(s.jvm.loader.primitive('C')), dstLen));
        const got = await s.call(S, 'getChars(II[CI)V', [s.keep(s.jvm.heap.newString(a)), begin, end, dst, at]);
        const sb = await s.construct('java/lang/StringBuilder', '(I)V', [cap]);
        const outs: unknown[] = [];
        for (const [cls, key] of [
          ['java/lang/StringBuilder', 'append(Ljava/lang/String;)Ljava/lang/StringBuilder;'],
          ['java/lang/AbstractStringBuilder', 'append(Ljava/lang/String;)Ljava/lang/AbstractStringBuilder;'],
        ] as const) {
          const o = await s.call(cls, key, [sb, append === null ? null : s.keep(s.jvm.heap.newString(append))]);
          outs.push(o.thrown ?? (o.ret === sb ? 'this' : 'other'));
        }
        const str = (await s.call('java/lang/StringBuilder', 'toString()Ljava/lang/String;', [sb])).ret as JObject;
        return { got, dst: dst ? [...O.chars(dst)] : null, outs, text: s.jvm.heap.jsString(str), capacity: O.arrayLength(s.field(sb, 'value', '[C') as JArray) };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(APPEND) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(50);
  });

  it('Integer.parseInt and Character.digit give what the Java code gives, and throw where it throws', async () => {
    const SPECIAL = ['2147483647', '2147483648', '-2147483648', '-2147483649', '+0', '-', '+', '', '007', '\u0661\u0662', '12\u00b2', 'zz', 'ZZ', '7fffffff', '-80000000', '80000000'];
    const key = 'java/lang/Integer.parseInt(Ljava/lang/String;I)I';
    let intrinsic = 0;
    for (let i = 0; i < 300; i++) {
      const r = rng(41000 + i);
      const str = i < SPECIAL.length ? SPECIAL[i]! : r() < 0.05 ? null : pick(r, [String(int(r, -99999, 99999)), (r() < 0.5 ? '-' : '') + textOf(r, 8), int(r, 0, 2 ** 31).toString(36)]);
      const radix = pick(r, [10, 10, 16, 36, int(r, -1, 40)]);
      const c = pick(r, [int(r, 0, 127), int(r, 128, 0x7ff), -1, 0x10000 + int(r, 0, 99)]);
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const js = str === null ? null : s.keep(s.jvm.heap.newString(str));
        return [
          await s.call('java/lang/Integer', 'parseInt(Ljava/lang/String;I)I', [js, radix]),
          await s.call('java/lang/Integer', 'parseInt(Ljava/lang/String;)I', [js]),
          await s.call('java/lang/Character', 'digit(II)I', [c, radix]),
          await s.call('java/lang/Character', 'digit(CI)I', [c & 0xffff, radix]),
        ];
      });
      expect(res.on, `case ${i}: ${JSON.stringify([str, radix, c])}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(30);
  });

  it('new String(bytes, offset, length, charsetName), new String(chars, offset, count) and Arrays.copyOfRange(char[]) build the same strings', async () => {
    const key = 'java/lang/String.<init>([BIILjava/lang/String;)V';
    let intrinsic = 0;
    for (let i = 0; i < 200; i++) {
      const r = rng(42000 + i);
      const bytes = r() < 0.03 ? null : asciiBytes(r, int(r, 0, 24), 0.1);
      const n = bytes?.length ?? 0;
      const off = r() < 0.85 ? int(r, 0, n) : int(r, -2, n + 2);
      const len = r() < 0.85 ? int(r, 0, Math.max(0, n - Math.max(off, 0))) : int(r, -2, n + 2);
      const name = pick(r, ['UTF8', 'UTF-8', 'utf-8', 'Utf8', 'ISO-8859-1', 'US-ASCII', null] as const);
      const chars = r() < 0.03 ? null : Array.from({ length: int(r, 0, 20) }, () => int(r, 0, 0xffff));
      const from = int(r, -2, (chars?.length ?? 0) + 2);
      const to = int(r, from - 2, (chars?.length ?? 0) + 6);
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const b = bytes === null ? null : s.byteArray(bytes);
        const c = chars === null ? null : s.keep(s.jvm.heap.newArray(s.jvm.loader.arrayOf(s.jvm.loader.primitive('C')), chars.length));
        if (c && chars) O.chars(c).set(chars);
        const results: unknown[] = [];
        const viaBytes = s.keep(s.jvm.heap.newObject(s.cls(S)));
        const o1 = await s.call(S, '<init>([BIILjava/lang/String;)V', [viaBytes, b, off, len, name === null ? null : s.keep(s.jvm.heap.newString(name))]);
        results.push(o1.thrown ?? s.jvm.heap.jsString(viaBytes));
        const viaChars = s.keep(s.jvm.heap.newObject(s.cls(S)));
        const o2 = await s.call(S, '<init>([CII)V', [viaChars, c, from, to - from]);
        results.push(o2.thrown ?? s.jvm.heap.jsString(viaChars));
        results.push(plain(s, await s.call('java/util/Arrays', 'copyOfRange([CII)[C', [c, from, to])));
        return results;
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(30);
  });

  it('String.toLowerCase(Locale) and toUpperCase(Locale) give the same strings (or the string itself), Turkish and Lithuanian too', async () => {
    const key = 'java/lang/String.toLowerCase(Ljava/util/Locale;)Ljava/lang/String;';
    let intrinsic = 0;
    for (let i = 0; i < 200; i++) {
      const r = rng(43000 + i);
      const text = r() < 0.7 ? Array.from({ length: int(r, 0, 14) }, () => String.fromCharCode(int(r, 32, 126))).join('') : textOf(r);
      const tag = pick(r, [['en'], [''], ['tr'], ['az'], ['lt'], ['fr', 'CA'], ['TR'], null] as const);
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const str = s.keep(s.jvm.heap.newString(text));
        const locale = tag === null ? null : await s.construct('java/util/Locale', '(Ljava/lang/String;Ljava/lang/String;)V', [s.keep(s.jvm.heap.newString(tag[0]!)), s.keep(s.jvm.heap.newString(tag[1] ?? ''))]);
        const lower = await s.call(S, 'toLowerCase(Ljava/util/Locale;)Ljava/lang/String;', [str, locale]);
        const upper = await s.call(S, 'toUpperCase(Ljava/util/Locale;)Ljava/lang/String;', [str, locale]);
        return [plain(s, lower), lower.ret === str, plain(s, upper), upper.ret === str];
      });
      expect(res.on, `case ${i}: ${JSON.stringify([text, tag])}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(50);
  });

  it('Math.min, Math.max, HashMap.tableSizeFor and HashMap.hash return what the Java code returns', async () => {
    for (let i = 0; i < 100; i++) {
      const r = rng(44000 + i);
      const a = pick(r, [anyInt(r), int(r, -5, 5), -2147483648, 2147483647, 1073741824, 1073741825]);
      const b = anyInt(r);
      const kind = pick(r, ['string', 'empty', 'null', 'integer'] as const);
      const text = textOf(r);
      const res = await both(async (s) => {
        const k =
          kind === 'string' ? s.keep(s.jvm.heap.newString(text)) : kind === 'empty' ? s.keep(s.jvm.heap.newString('')) : kind === 'null' ? null : (await s.call('java/lang/Integer', 'valueOf(I)Ljava/lang/Integer;', [b])).ret;
        const out = [
          await s.call('java/lang/Math', 'min(II)I', [a, b]),
          await s.call('java/lang/Math', 'max(II)I', [a, b]),
          await s.call('java/util/HashMap', 'tableSizeFor(I)I', [a]),
          await s.call('java/util/HashMap', 'hash(Ljava/lang/Object;)I', [k ?? null]),
        ];
        return { out, cached: kind === 'string' ? s.field(k as JObject, 'hash', 'I') : null };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
  });

  it('BigInteger.destructiveMulAdd, mulAdd and addOne leave the same words and carries', async () => {
    const key = 'java/math/BigInteger.addOne([IIII)I';
    let intrinsic = 0;
    const word = (r: () => number): number => pick(r, [anyInt(r), anyInt(r), -1, 0, 1, -2147483648]);
    for (let i = 0; i < 200; i++) {
      const r = rng(45000 + i);
      const x = Array.from({ length: i < 3 ? 0 : int(r, 1, 9) }, () => word(r));
      const out = Array.from({ length: int(r, 1, 12) }, () => word(r));
      const input = Array.from({ length: int(r, 0, 12) }, () => word(r));
      const len = r() < 0.8 ? int(r, 0, Math.min(input.length, out.length)) : int(r, -1, 13);
      const offset = r() < 0.8 ? int(r, 0, Math.max(0, out.length - Math.max(len, 0))) : int(r, -2, 13);
      const mlen = r() < 0.8 ? int(r, 0, out.length - 1) : int(r, -1, 14);
      const aOff = r() < 0.8 ? int(r, 0, Math.max(0, out.length - 1 - mlen)) : int(r, -2, 14);
      const [y, z, k, carry] = [word(r), word(r), word(r), pick(r, [word(r), 1, 0])];
      const before = bytecodesIn(key);
      const res = await both(async (s) => {
        const xa = s.intArray(x);
        const o1 = await s.call('java/math/BigInteger', 'destructiveMulAdd([III)V', [xa, y, z]);
        const oa = s.intArray(out);
        const o2 = await s.call('java/math/BigInteger', 'mulAdd([I[IIII)I', [oa, s.intArray(input), offset, len, k]);
        const aa = s.intArray(out);
        const o3 = await s.call('java/math/BigInteger', 'addOne([IIII)I', [aa, aOff, mlen, carry]);
        return [o1, [...O.ints(xa)], o2, [...O.ints(oa)], o3, [...O.ints(aa)]];
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
      if (bytecodesIn(key) === before) intrinsic++;
    }
    expect(intrinsic).toBeGreaterThan(100);
  });
});

describe("start-up intrinsics and loop hooks: the class library's jar, manifest and data code", () => {
  it('JarFile.match finds Class-Path in a manifest as the Java search does', async () => {
    const key = 'java/util/jar/JarFile.match([C[B[I[I)Z';
    const method = key.slice(key.indexOf('.') + 1);
    const statics = (s: Side, name: string, desc: string): JValue => {
      const c = s.cls('java/util/jar/JarFile');
      return O.getStatic(c, c.findField(name, desc)!);
    };
    // a first call initialises JarFile, whose static tables the search uses
    for (const s of [sides.off, sides.on]) {
      await s.call('java/util/jar/JarFile', method, [null, s.keep(s.jvm.heap.newArray(s.jvm.loader.arrayOf(s.jvm.loader.primitive('C')), 1)), s.byteArray([]), s.intArray(new Array(128).fill(0)), s.intArray([1])]);
    }
    const before = [bytecodesIn(key), bytecodesIn(key, 'off')];
    for (let i = 0; i < 100; i++) {
      const r = rng(46000 + i);
      const parts = Array.from({ length: int(r, 0, 8) }, () =>
        pick(r, ['Class-Path: a.jar\r\n', 'class-path', 'CLASS-PATH', 'Class-Pat', 'Manifest-Version: 1.0\n', String.fromCharCode(...asciiBytes(r, int(r, 0, 30)).map((b) => b & 0xff))]),
      );
      const bytes = bytesOf(parts.join(''));
      const res = await both((s) =>
        s.call('java/util/jar/JarFile', method, [null, statics(s, 'CLASSPATH_CHARS', '[C'), s.byteArray(bytes), statics(s, 'CLASSPATH_LASTOCC', '[I'), statics(s, 'CLASSPATH_OPTOSFT', '[I')]),
      );
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    expect(bytecodesIn(key) - before[0]!).toBeLessThan((bytecodesIn(key, 'off') - before[1]!) / 10);
  });

  it('UnixFileSystem.normalize, ASCIICaseInsensitiveComparator.lowerCaseHashCode and Attributes.Name.isValid return what the Java code returns', async () => {
    for (let i = 0; i < 200; i++) {
      const r = rng(47000 + i);
      const path = r() < 0.05 ? null : pick(r, [textOf(r), `/${textOf(r, 6)}/${textOf(r, 6)}`, '//a//b/', '/', '', 'a/b/']);
      const name = r() < 0.03 ? null : pick(r, [textOf(r, 80), 'Manifest-Version', 'Class_Path-2', 'a'.repeat(int(r, 69, 71))]);
      const res = await both(async (s) => {
        const p = path === null ? null : s.keep(s.jvm.heap.newString(path));
        const fs = s.object('java/io/UnixFileSystem');
        const norm = await s.call('java/io/UnixFileSystem', 'normalize(Ljava/lang/String;)Ljava/lang/String;', [fs, p]);
        const n = name === null ? null : s.keep(s.jvm.heap.newString(name));
        return [
          plain(s, norm),
          norm.ret === p,
          await s.call('sun/misc/ASCIICaseInsensitiveComparator', 'lowerCaseHashCode(Ljava/lang/String;)I', [n]),
          await s.call('java/util/jar/Attributes$Name', 'isValid(Ljava/lang/String;)Z', [n]),
        ];
      });
      expect(res.on, `case ${i}: ${JSON.stringify([path, name])}`).toEqual(res.off);
    }
  });

  it('ByteArrayAccess.b2iBig and Cache.EqualByteArray.hashCode read the same words and hashes', async () => {
    for (let i = 0; i < 150; i++) {
      const r = rng(48000 + i);
      const bytes = r() < 0.03 ? null : Array.from({ length: int(r, 0, 72) }, () => int(r, -128, 127));
      const n = bytes?.length ?? 0;
      const inOfs = r() < 0.8 ? int(r, 0, n) : int(r, -2, n + 2);
      const len = r() < 0.8 ? 4 * int(r, 0, Math.floor((n - Math.max(inOfs, 0)) / 4)) : int(r, -4, n + 4);
      const outLen = int(r, 0, 20);
      const outOfs = r() < 0.8 ? int(r, 0, Math.max(0, outLen - Math.floor(Math.max(len, 0) / 4))) : int(r, -2, 22);
      const res = await both(async (s) => {
        const out = s.intArray(new Array(outLen).fill(0));
        const got = await s.call('sun/security/provider/ByteArrayAccess', 'b2iBig([BI[III)V', [bytes === null ? null : s.byteArray(bytes), inOfs, out, outOfs, len]);
        const eq = bytes === null ? null : await s.construct('sun/security/util/Cache$EqualByteArray', '([B)V', [s.byteArray(bytes)]);
        const hash = 'hashCode()I';
        const hashes = eq ? [await s.call('sun/security/util/Cache$EqualByteArray', hash, [eq]), await s.call('sun/security/util/Cache$EqualByteArray', hash, [eq])] : null;
        return { got, out: [...O.ints(out)], hashes };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
  });

  it('DataInputStream over a ByteArrayInputStream: readInt, readUnsignedShort and readUTF read the same values, to the same EOF', async () => {
    const read = 'java/io/ByteArrayInputStream.read()I';
    const before = [bytecodesIn(read), bytecodesIn(read, 'off')];
    for (let i = 0; i < 60; i++) {
      const r = rng(49000 + i);
      const asUtf = r() < 0.5;
      const data = asUtf
        ? Array.from({ length: int(r, 0, 6) }, () => {
            // ASCII runs, with some two-byte sequences (C3 A9) and some broken ones
            const body = asciiBytes(r, int(r, 0, 30), 0.08).map((b) => (b < 0 ? pick(r, [-61, -87]) : b));
            return [(body.length >> 8) & 255, body.length & 255, ...body];
          }).flat()
        : Array.from({ length: int(r, 0, 40) }, () => int(r, -128, 127));
      const res = await both(async (s) => {
        const bais = await s.construct('java/io/ByteArrayInputStream', '([B)V', [s.byteArray(data)]);
        const din = await s.construct('java/io/DataInputStream', '(Ljava/io/InputStream;)V', [bais]);
        const steps = rng(49500 + i);
        const reads: unknown[] = [];
        for (let k = 0; k < 40; k++) {
          const which = asUtf ? 'readUTF(Ljava/io/DataInput;)Ljava/lang/String;' : pick(steps, ['readInt()I', 'readUnsignedShort()I']);
          const o = await s.call('java/io/DataInputStream', which, [din]);
          reads.push(plain(s, o));
          if (o.thrown) break;
        }
        return { reads, pos: s.field(bais, 'pos', 'I') };
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    // readInt and readUnsignedShort took the bytes themselves: far fewer ByteArrayInputStream.read() calls ran
    expect(bytecodesIn(read) - before[0]!).toBeLessThan((bytecodesIn(read, 'off') - before[1]!) / 4);
  });

  it('Manifest.FastInputStream.readLine returns the same lines, across buffer refills, as the Java loop does', async () => {
    const key = 'java/util/jar/Manifest$FastInputStream.readLine([BII)I';
    const before = [bytecodesIn(key), bytecodesIn(key, 'off')];
    for (let i = 0; i < 60; i++) {
      const r = rng(50000 + i);
      const data = asciiBytes(r, int(r, 0, 300), 0.02).map((b) => (r() < 0.06 ? 10 : b));
      const size = int(r, 1, 64);
      const lineLen = int(r, 1, 90);
      const res = await both(async (s) => {
        const bais = await s.construct('java/io/ByteArrayInputStream', '([B)V', [s.byteArray(data)]);
        const fin = await s.construct('java/util/jar/Manifest$FastInputStream', '(Ljava/io/InputStream;I)V', [bais, size]);
        const lines: unknown[] = [];
        for (let k = 0; k < 400; k++) {
          const b = s.byteArray(new Array(lineLen + 4).fill(0));
          const o = await s.call('java/util/jar/Manifest$FastInputStream', 'readLine([BII)I', [fin, b, k % 3, lineLen]);
          lines.push(o, [...O.bytes(b)]);
          if (o.thrown || o.ret === -1) break;
        }
        return lines;
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    expect(bytecodesIn(key) - before[0]!).toBeLessThan((bytecodesIn(key, 'off') - before[1]!) / 3);
  });

  it('Properties.load (LineReader.readLine) reads the same properties, comments, escapes and continued lines included', async () => {
    const key = 'java/util/Properties$LineReader.readLine()I';
    const before = [bytecodesIn(key), bytecodesIn(key, 'off')];
    for (let i = 0; i < 40; i++) {
      const r = rng(51000 + i);
      const lines = Array.from({ length: int(r, 0, 12) }, () =>
        pick(r, [`# ${textOf(r, 120)}`, '! comment', `${textOf(r, 10).replace(/[=: \\]/g, '')}=${textOf(r, 100)}`, 'key\\ with\\:escapes = value \\\n    continued', `  indented: ${textOf(r, 20)}`, '', 'trailing\\']),
      );
      const bytes = bytesOf(lines.join(pick(r, ['\n', '\r\n', '\r'])));
      const res = await both(async (s) => {
        const props = await s.construct('java/util/Properties', '()V', []);
        const bais = await s.construct('java/io/ByteArrayInputStream', '([B)V', [s.byteArray(bytes)]);
        const load = await s.call('java/util/Properties', 'load(Ljava/io/InputStream;)V', [props, bais]);
        return [load, plain(s, await s.call('java/util/Hashtable', 'toString()Ljava/lang/String;', [props]))];
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    expect(bytecodesIn(key) - before[0]!).toBeLessThan((bytecodesIn(key, 'off') - before[1]!) / 2);
  });

  it('ManifestDigester.findSection finds the same sections as the Java loop does', async () => {
    const key = 'sun/security/util/ManifestDigester.findSection(ILsun/security/util/ManifestDigester$Position;)Z';
    const method = key.slice(key.indexOf('.') + 1);
    const before = [bytecodesIn(key), bytecodesIn(key, 'off')];
    for (let i = 0; i < 60; i++) {
      const r = rng(52000 + i);
      const nl = pick(r, ['\n', '\r\n', '\r']);
      const sections = Array.from({ length: int(r, 0, 6) }, () => [`Name: ${textOf(r, 30)}`, `SHA-256-Digest: ${textOf(r, 44)}`, ...(r() < 0.3 ? [' continued'] : [])].join(nl));
      const bytes = bytesOf(sections.join(nl + nl) + (r() < 0.5 ? nl : ''));
      const res = await both(async (s) => {
        const md = s.object('sun/security/util/ManifestDigester', { rawBytes: ['[B', s.byteArray(bytes)] });
        const pos = s.object('sun/security/util/ManifestDigester$Position');
        const found: unknown[] = [];
        let offset = 0;
        for (let k = 0; k < 20; k++) {
          const o = await s.call('sun/security/util/ManifestDigester', method, [md, offset, pos]);
          const fields = ['endOfFirstLine', 'endOfSection', 'startOfNext'].map((f) => s.field(pos, f, 'I'));
          found.push(o, fields);
          if (o.thrown || o.ret !== 1) break;
          offset = fields[2] as number;
        }
        return found;
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    expect(bytecodesIn(key) - before[0]!).toBeLessThan((bytecodesIn(key, 'off') - before[1]!) / 2);
  });

  it('new String(ascii, hibyte, offset, count) and a UTF-8 CharsetDecoder (decodeArrayLoop) give the same chars', async () => {
    const keys = ['java/lang/String.<init>([BIII)V', 'sun/nio/cs/UTF_8$Decoder.decodeArrayLoop(Ljava/nio/ByteBuffer;Ljava/nio/CharBuffer;)Ljava/nio/charset/CoderResult;'];
    const before = keys.map((k) => [bytecodesIn(k), bytecodesIn(k, 'off')]);
    for (let i = 0; i < 80; i++) {
      const r = rng(53000 + i);
      const bytes = asciiBytes(r, int(r, 0, 60), 0.05);
      const n = bytes.length;
      const off = r() < 0.85 ? int(r, 0, n) : int(r, -2, n + 2);
      const count = r() < 0.85 ? int(r, 0, Math.max(0, n - Math.max(off, 0))) : int(r, -2, n + 2);
      const hibyte = r() < 0.8 ? 0 : int(r, -300, 300);
      const res = await both(async (s) => {
        const str = s.keep(s.jvm.heap.newObject(s.cls('java/lang/String')));
        const made = await s.call('java/lang/String', '<init>([BIII)V', [str, s.byteArray(bytes), hibyte, off, count]);
        const charset = (await s.call('java/nio/charset/Charset', 'forName(Ljava/lang/String;)Ljava/nio/charset/Charset;', [s.keep(s.jvm.heap.newString('UTF-8'))])).ret as JObject;
        const decoder = (await s.call(O.classOf(charset).name, 'newDecoder()Ljava/nio/charset/CharsetDecoder;', [charset])).ret as JObject;
        const buf = (await s.call('java/nio/ByteBuffer', 'wrap([B)Ljava/nio/ByteBuffer;', [s.byteArray(bytes)])).ret as JObject;
        const decoded = await s.call('java/nio/charset/CharsetDecoder', 'decode(Ljava/nio/ByteBuffer;)Ljava/nio/CharBuffer;', [decoder, buf]);
        const text = decoded.thrown ?? plain(s, await s.call('java/nio/CharBuffer', 'toString()Ljava/lang/String;', [decoded.ret as JObject]));
        return [made.thrown ?? s.jvm.heap.jsString(str), text];
      });
      expect(res.on, `case ${i}`).toEqual(res.off);
    }
    keys.forEach((k, j) => expect(bytecodesIn(k) - before[j]![0]!, k).toBeLessThan((bytecodesIn(k, 'off') - before[j]![1]!) / 2));
  });
});
