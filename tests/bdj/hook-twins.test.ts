/*
 * Original code for Seikou: the class library's BDImageConsumer.setPixels (both overloads), whose copy loop has a loop
 * hook, run on the TypeScript interpreter and on the C loop over the same cases, with the back buffer, the pixels and
 * the call's outcome compared word for word. The hook runs from the loop's second pixel on (the first is the
 * bytecode's own cm.getRGB), so every case that reaches it enters mid-row. The cases: the colour models a hook
 * converts itself (an eight-bit DirectColorModel with and without alpha and in another order, IndexColorModels of
 * three sizes) and those it declines (five-six-five, premultiplied, a subclass with and without its own getRGB, a
 * model whose table cannot take every pixel), int and byte pixels, empty and negative sizes, rows that run outside
 * either array, pixels converted in place, a null model and null pixels, a boolean[] handed as the byte[] (which
 * baload reads as it reads a byte[]), and two hundred generated ones.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Jvm, JvmOptions } from '@seikou/bdj/jvm/jvm';
import { bytes as bytesOf, ints as intsOf } from '@seikou/bdj/jvm/object';
import type { JArray, JValue } from '@seikou/bdj/jvm/values';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { cCallCounts } from '@seikou/bdj/jvm/native/kernels';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import { jvmInMode, type KernelMode } from '../helpers/bdj-modes';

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
    extraIntrinsics: registerClassLibraryIntrinsics,
    systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]),
  };
}

const CONSUMER = 'java/awt/BDImageConsumer';
const CM = 'java/awt/image/ColorModel';
const DCM = 'java/awt/image/DirectColorModel';
const ICM = 'java/awt/image/IndexColorModel';
const PX = 'z/Px';
const SUB = 'z/SubDirect';
const SUB_OWN = 'z/SubDirectOwn';
const INTS_DESC = `(IIIIL${CM};[III)V`;
const BYTES_DESC = `(IIIIL${CM};[BII)V`;

/** A colour model, as data: made anew in each virtual machine. */
type Model =
  | { readonly kind: 'direct' | 'premultiplied' | 'linear' | 'sub' | 'subOwn'; readonly bits: number; readonly masks: readonly [number, number, number, number] }
  | { readonly kind: 'index'; readonly bits: number; readonly size: number; readonly set?: readonly (readonly [string, string, JValue])[] }
  | { readonly kind: 'null' };

/** One call of setPixels, as data. */
export interface Case {
  readonly label: string;
  readonly model: Model;
  /** The byte[] overload. */
  readonly bytes: boolean;
  /** The consumer's width and its back buffer's length. */
  readonly width: number;
  readonly buffer: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly offset: number;
  readonly scansize: number;
  /** The pixel array's length; -1 for null. */
  readonly pixels: number;
  /** The int[] of pixels is the back buffer itself. */
  readonly inPlace?: boolean;
  /** The byte[] of pixels is a boolean[], handed through a caller that takes it as an int. */
  readonly booleans?: boolean;
  /** The consumer has no back buffer. */
  readonly noBuffer?: boolean;
  /** Handed where the byte[] goes, through that caller: an int[] of the pixels' length, or the consumer itself. */
  readonly wrongPixels?: 'ints' | 'object';
  /** The consumer itself handed where the model goes, through a caller that takes the model as an int. */
  readonly wrongModel?: boolean;
}

/** What a case left: the call's outcome as text, the back buffer and the pixels. */
interface Result {
  readonly outcome: string;
  readonly buffer: readonly number[];
  readonly pixels: readonly number[];
}

const ARGB: Model = { kind: 'direct', bits: 32, masks: [0xff0000, 0xff00, 0xff, 0xff000000 | 0] };
const RGB: Model = { kind: 'direct', bits: 24, masks: [0xff0000, 0xff00, 0xff, 0] };
const ABGR: Model = { kind: 'direct', bits: 32, masks: [0xff, 0xff00, 0xff0000, 0xff000000 | 0] };
const RGB565: Model = { kind: 'direct', bits: 16, masks: [0xf800, 0x7e0, 0x1f, 0] };
const PREMULTIPLIED: Model = { kind: 'premultiplied', bits: 32, masks: [0xff0000, 0xff00, 0xff, 0xff000000 | 0] };
const INDEX2: Model = { kind: 'index', bits: 1, size: 2 };
const INDEX16: Model = { kind: 'index', bits: 4, size: 16 };
const INDEX256: Model = { kind: 'index', bits: 8, size: 256 };
const MODELS: readonly Model[] = [ARGB, RGB, ABGR, INDEX2, INDEX16, INDEX256, RGB565, PREMULTIPLIED, { ...ARGB, kind: 'sub' }, { ...ARGB, kind: 'subOwn' }];

const base = (label: string, model: Model, bytes: boolean, over: Partial<Case> = {}): Case => ({
  label, model, bytes, width: 8, buffer: 48, x: 1, y: 1, w: 5, h: 3, offset: 0, scansize: 5, pixels: 15, ...over,
});

/** The written cases, then the generated ones. */
export function setPixelsCases(): Case[] {
  const out: Case[] = [];
  const names = ['ARGB', 'RGB', 'ABGR', 'index 2', 'index 16', 'index 256', '565', 'premultiplied', 'subclass', 'subclass with its own getRGB'];
  MODELS.forEach((m, i) => {
    for (const bytes of [false, true]) {
      const kind = `${names[i]}, ${bytes ? 'bytes' : 'ints'}`;
      out.push(base(`${kind}: rows`, m, bytes));
      out.push(base(`${kind}: one pixel`, m, bytes, { w: 1, h: 1, scansize: 1, pixels: 1 }));
      out.push(base(`${kind}: a full row`, m, bytes, { x: 0, w: 8, h: 1, scansize: 8, pixels: 8 }));
      out.push(base(`${kind}: scansize above the width, an offset`, m, bytes, { offset: 3, scansize: 7, pixels: 3 + 2 * 7 + 5 }));
    }
  });
  for (const bytes of [false, true]) {
    const k = bytes ? 'bytes' : 'ints';
    out.push(base(`${k}: no width`, ARGB, bytes, { w: 0 }));
    out.push(base(`${k}: no height`, ARGB, bytes, { h: 0 }));
    out.push(base(`${k}: a negative width`, ARGB, bytes, { w: -3 }));
    out.push(base(`${k}: a negative height`, ARGB, bytes, { h: -2 }));
    out.push(base(`${k}: a null model`, { kind: 'null' }, bytes));
    out.push(base(`${k}: null pixels`, ARGB, bytes, { pixels: -1 }));
    out.push(base(`${k}: pixels one short`, ARGB, bytes, { pixels: 14 }));
    out.push(base(`${k}: a back buffer one row short`, ARGB, bytes, { buffer: 24 }));
    out.push(base(`${k}: a negative offset`, ARGB, bytes, { offset: -1 }));
    out.push(base(`${k}: a negative x`, ARGB, bytes, { x: -1 }));
    out.push(base(`${k}: a negative y`, INDEX16, bytes, { y: -1 }));
    out.push(base(`${k}: a negative scansize`, ARGB, bytes, { scansize: -5, offset: 10 }));
    out.push(base(`${k}: an offset that overflows`, ARGB, bytes, { offset: 0x7ffffffe }));
    out.push(base(`${k}: a y that overflows`, ARGB, bytes, { y: 0x7fffffff, h: 2 }));
    out.push(base(`${k}: an x and a width that overflow`, INDEX256, bytes, { x: 0x7ffffffd, w: 5 }));
    out.push(base(`${k}: a width whose rows wrap in the buffer`, ARGB, bytes, { width: 0x20000000, x: 0, y: 8 }));
    out.push(base(`${k}: an index model whose mask is negative`, { ...INDEX16, set: [['pixel_mask', 'I', -1]] }, bytes));
    out.push(base(`${k}: an index model whose mask is its table's length`, { ...INDEX16, set: [['pixel_mask', 'I', 16]] }, bytes));
    out.push(base(`${k}: an index model with no table`, { ...INDEX16, set: [['rgb', '[I', null]] }, bytes));
  }
  // what javac never emits and the code check passes: baload reads a boolean[] as it reads a byte[]
  for (const m of [ARGB, INDEX2, RGB565]) out.push(base(`bytes: a boolean[] as the pixels, ${m.kind} ${m.bits}`, m, true, { booleans: true }));
  const LINEAR: Model = { ...ARGB, kind: 'linear' };
  for (const bytes of [false, true]) {
    const k = bytes ? 'bytes' : 'ints';
    out.push(base(`${k}: no back buffer`, ARGB, bytes, { noBuffer: true }));
    out.push(base(`${k}: a linear RGB model`, LINEAR, bytes));
    out.push(base(`${k}: a negative consumer width`, ARGB, bytes, { width: -1 }));
    out.push(base(`${k}: a scansize of 2^30`, ARGB, bytes, { scansize: 0x40000000 }));
    out.push(base(`${k}: a scansize of -2^31`, ARGB, bytes, { scansize: -0x80000000 }));
    // more rows left than one answer of the twin converts: TypeScript's hook takes them
    out.push(base(`${k}: 65,538 rows of one pixel`, ARGB, bytes, { width: 1, buffer: 65_540, x: 0, y: 0, w: 1, h: 65_538, scansize: 1, pixels: 65_538 }));
  }
  out.push(base('bytes: an int[] as the pixels', ARGB, true, { wrongPixels: 'ints' }));
  out.push(base('bytes: an object as the pixels', ARGB, true, { wrongPixels: 'object' }));
  out.push(base('bytes: an object that is no model as the model', ARGB, true, { wrongModel: true }));
  out.push(base('ints: converted in place, forwards', ARGB, false, { inPlace: true, x: 2, y: 1, offset: 0, scansize: 8 }));
  out.push(base('ints: converted in place, onto themselves', ABGR, false, { inPlace: true, x: 0, y: 0, w: 8, h: 3, offset: 0, scansize: 8 }));
  out.push(base('ints: converted in place, backwards', INDEX256, false, { inPlace: true, x: 0, y: 0, w: 5, h: 3, offset: 9, scansize: 8 }));
  // generated: small sizes, every model, ranges inside and just outside both arrays
  let seed = 0x5e1c0;
  const next = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  for (let i = 0; i < 200; i++) {
    const width = 1 + next(8);
    const rows = 1 + next(6);
    const w = next(10) === 0 ? -next(3) : next(width + 2);
    const h = next(10) === 0 ? -next(3) : next(rows + 2);
    const scansize = next(8) === 0 ? next(4) : Math.max(w, 0) + next(3);
    const offset = next(12) === 0 ? -1 - next(2) : next(5);
    const need = Math.max(0, offset + Math.max(h - 1, 0) * scansize + Math.max(w, 0));
    out.push({
      label: `generated ${i}`, model: MODELS[next(MODELS.length)]!, bytes: next(2) === 1, width, buffer: Math.max(0, width * rows - (next(8) === 0 ? 1 + next(3) : 0)),
      x: next(10) === 0 ? -1 : next(3), y: next(10) === 0 ? -1 : next(3), w, h, offset, scansize, pixels: Math.max(0, need - (next(6) === 0 ? 1 + next(3) : 0)),
    });
  }
  return out;
}

const ILOAD = 0x15, ALOAD = 0x19, NEW = 0xbb, DUP = 0x59, INVOKESPECIAL = 0xb7, INVOKEVIRTUAL = 0xb6, INVOKESTATIC = 0xb8, ARETURN = 0xb0, RETURN = 0xb1;
const iloads = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => [ILOAD, from + i]).flat();
/** A load of each local in turn: `kinds` has I for an int and L for a reference. */
const loads = (kinds: string): number[] => [...kinds].map((k, i) => [k === 'L' ? ALOAD : ILOAD, i]).flat();

/** A static method of five ints that makes a `cls` by its (IIIII) constructor: bits and the four masks. */
const maker = (name: string, cls: string): object => ({
  name, desc: `(IIIII)L${CM};`, maxLocals: 5, maxStack: 7,
  code: [NEW, { c: ['class', cls] }, DUP, ...iloads(0, 5), INVOKESPECIAL, { c: ['method', cls, '<init>', '(IIIII)V'] }, ARETURN],
});

/** A subclass of DirectColorModel with its (IIIII) constructor, and its own getRGB (the pixel xor 0x55) when asked. */
const subclass = (name: string, own: boolean): Uint8Array =>
  assembleClass(name, [
    { name: '<init>', desc: '(IIIII)V', access: 0x0001, maxLocals: 6, maxStack: 6, code: [0x2a, ...iloads(1, 5), INVOKESPECIAL, { c: ['method', DCM, '<init>', '(IIIII)V'] }, RETURN] },
    ...(own ? [{ name: 'getRGB', desc: '(I)I', access: 0x0001, maxLocals: 2, maxStack: 2, code: [0x1b, 0x10, 0x55, 0x82, 0xac] }] : []),
  ] as never, [], DCM);

/** Every case run in `mode`, in a virtual machine of its own. */
async function runAll(mode: KernelMode, cases: readonly Case[], after?: (jvm: Jvm, c: Case, i: number) => void): Promise<Result[]> {
  const jvm = jvmInMode(mode, options());
  const kept = keepAlive(jvm);
  try {
    await jvm.boot();
    jvm.loader.defineLibraryClass(SUB, subclass(SUB, false));
    jvm.loader.defineLibraryClass(SUB_OWN, subclass(SUB_OWN, true));
    jvm.loader.defineLibraryClass(PX, assembleClass(PX, [
      maker('direct', DCM), maker('sub', SUB), maker('subOwn', SUB_OWN),
      // new DirectColorModel(ColorSpace.getInstance(CS_sRGB), bits, r, g, b, a, true, DataBuffer.TYPE_INT)
      { name: 'premultiplied', desc: `(IIIII)L${CM};`, maxLocals: 5, maxStack: 10, code: [
        NEW, { c: ['class', DCM] }, DUP, 0x11, 0x03, 0xe8, INVOKESTATIC, { c: ['method', 'java/awt/color/ColorSpace', 'getInstance', '(I)Ljava/awt/color/ColorSpace;'] },
        ...iloads(0, 5), 0x04, 0x06, INVOKESPECIAL, { c: ['method', DCM, '<init>', '(Ljava/awt/color/ColorSpace;IIIIIZI)V'] }, ARETURN,
      ] },
      // the same over ColorSpace.CS_LINEAR_RGB, not premultiplied
      { name: 'linear', desc: `(IIIII)L${CM};`, maxLocals: 5, maxStack: 10, code: [
        NEW, { c: ['class', DCM] }, DUP, 0x11, 0x03, 0xec, INVOKESTATIC, { c: ['method', 'java/awt/color/ColorSpace', 'getInstance', '(I)Ljava/awt/color/ColorSpace;'] },
        ...iloads(0, 5), 0x03, 0x06, INVOKESPECIAL, { c: ['method', DCM, '<init>', '(Ljava/awt/color/ColorSpace;IIIIIZI)V'] }, ARETURN,
      ] },
      { name: 'index', desc: `(II[B[B[B)L${CM};`, maxLocals: 5, maxStack: 7, code: [
        NEW, { c: ['class', ICM] }, DUP, ...iloads(0, 2), ALOAD, 2, ALOAD, 3, ALOAD, 4, INVOKESPECIAL, { c: ['method', ICM, '<init>', '(II[B[B[B)V'] }, ARETURN,
      ] },
      // new BDImageConsumer(null), then setDimensions(1, 1): the consumer as the toolkit makes one, before its pixels
      { name: 'consumer', desc: `()L${CONSUMER};`, maxLocals: 0, maxStack: 4, code: [
        NEW, { c: ['class', CONSUMER] }, DUP, 0x01, INVOKESPECIAL, { c: ['method', CONSUMER, '<init>', '(Ljava/awt/image/ImageProducer;)V'] },
        DUP, 0x04, 0x04, INVOKEVIRTUAL, { c: ['method', CONSUMER, 'setDimensions', '(II)V'] }, ARETURN,
      ] },
      { name: 'ints', desc: `(L${CONSUMER};IIIIL${CM};[III)V`, maxLocals: 9, maxStack: 9, code: [...loads('LIIIILLII'), INVOKEVIRTUAL, { c: ['method', CONSUMER, 'setPixels', INTS_DESC] }, RETURN] },
      { name: 'bytes', desc: `(L${CONSUMER};IIIIL${CM};[BII)V`, maxLocals: 9, maxStack: 9, code: [...loads('LIIIILLII'), INVOKEVIRTUAL, { c: ['method', CONSUMER, 'setPixels', BYTES_DESC] }, RETURN] },
      // the pixels taken as an int, as a title's bytecode can hand any array where a byte[] goes
      { name: 'forged', desc: `(L${CONSUMER};IIIIL${CM};III)V`, maxLocals: 9, maxStack: 9, code: [...loads('LIIIILIII'), INVOKEVIRTUAL, { c: ['method', CONSUMER, 'setPixels', BYTES_DESC] }, RETURN] },
      // and the model taken as an int
      { name: 'forgedModel', desc: `(L${CONSUMER};IIIII[BII)V`, maxLocals: 9, maxStack: 9, code: [...loads('LIIIIILII'), INVOKEVIRTUAL, { c: ['method', CONSUMER, 'setPixels', BYTES_DESC] }, RETURN] },
      // BDImageConsumer is package-private: the caller has the class library's own access
    ] as never, [], 'sun/reflect/MagicAccessorImpl'));
    const I = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    const B = jvm.loader.arrayOf(jvm.loader.primitive('B'));
    const Z = jvm.loader.arrayOf(jvm.loader.primitive('Z'));
    const models = new Map<string, JValue>();
    const model = async (m: Model): Promise<JValue> => {
      if (m.kind === 'null') return null;
      const key = JSON.stringify(m);
      let made = models.get(key);
      if (made !== undefined) return made;
      if (m.kind === 'index') {
        const channel = (mul: number): JArray => {
          const a = kept.keep(jvm.heap.newArray(B, m.size) as JArray);
          bytesOf(a).set(Array.from({ length: m.size }, (_, i) => (i * mul + 5) & 0xff));
          return a;
        };
        made = kept.keep((await jvm.callStatic(PX, 'index', `(II[B[B[B)L${CM};`, [m.bits, m.size, channel(7), channel(13), channel(29)]))!);
        for (const [name, desc, v] of m.set ?? []) jvm.setField(made as never, name, desc, v);
      } else {
        made = kept.keep((await jvm.callStatic(PX, m.kind, `(IIIII)L${CM};`, [m.bits, ...m.masks]))!);
      }
      models.set(key, made);
      return made;
    };
    const out: Result[] = [];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const scope = keepAlive(jvm);
      const buffer = scope.keep(jvm.heap.newArray(I, c.buffer) as JArray);
      intsOf(buffer).set(Array.from({ length: c.buffer }, (_, k) => ~(k * 0x01020305)));
      const consumer = scope.keep((await jvm.callStatic(PX, 'consumer', `()L${CONSUMER};`, []))!);
      jvm.setField(consumer as never, 'width', 'I', c.width);
      jvm.setField(consumer as never, 'backBuffer', '[I', c.noBuffer === true ? null : buffer);
      let pixels: JArray | null = null;
      let handed: JValue | undefined;
      if (c.wrongPixels === 'object') handed = consumer;
      else if (c.wrongPixels === 'ints') {
        pixels = scope.keep(jvm.heap.newArray(I, c.pixels) as JArray);
        intsOf(pixels).set(Array.from({ length: c.pixels }, (_, k) => Math.imul(k + 1, 0x9e3779b1)));
      } else if (c.inPlace === true) pixels = buffer;
      else if (c.pixels >= 0) {
        pixels = scope.keep(jvm.heap.newArray(c.bytes ? (c.booleans === true ? Z : B) : I, c.pixels) as JArray);
        if (c.bytes) bytesOf(pixels).set(Array.from({ length: c.pixels }, (_, k) => (c.booleans === true ? k & 1 : (k * 37 + 11) & 0xff)));
        else intsOf(pixels).set(Array.from({ length: c.pixels }, (_, k) => Math.imul(k + 1, 0x9e3779b1)));
      }
      const cm = await model(c.model);
      let outcome: string;
      try {
        const forged = c.booleans === true || c.wrongPixels !== undefined;
        const name = c.wrongModel === true ? 'forgedModel' : forged ? 'forged' : c.bytes ? 'bytes' : 'ints';
        const desc = c.wrongModel === true ? `(L${CONSUMER};IIIII[BII)V` : `(L${CONSUMER};IIIIL${CM};${forged ? 'I' : c.bytes ? '[B' : '[I'}II)V`;
        await jvm.callStatic(PX, name, desc, [consumer, c.x, c.y, c.w, c.h, c.wrongModel === true ? consumer : cm, handed ?? pixels, c.offset, c.scansize]);
        outcome = 'returned';
      } catch (e) {
        outcome = (e as Error).message;
      }
      out.push({
        outcome,
        buffer: Array.from(intsOf(buffer)),
        pixels: pixels === null ? [] : c.bytes && c.wrongPixels === undefined ? Array.from(bytesOf(pixels)) : Array.from(intsOf(pixels)),
      });
      after?.(jvm, c, i);
      scope.release();
    }
    return out;
  } finally {
    kept.release();
    jvm.dispose();
  }
}

describe('BDImageConsumer.setPixels on the C loop and on the TypeScript interpreter', () => {
  const cases = setPixelsCases();
  let typescript: Result[];
  let loop: Result[];
  /** How many times the twins answered done during each case on the loop. */
  const done: number[] = [];
  const twinDone = (): number => cCallCounts().get('set_pixels_ints')!.done + cCallCounts().get('set_pixels_bytes')!.done;

  beforeAll(async () => {
    typescript = await runAll('typescript', cases);
    let before = twinDone();
    loop = await runAll('loop', cases, () => {
      const now = twinDone();
      done.push(now - before);
      before = now;
    });
  }, 600_000);

  it('finishes a DirectColorModel\'s rows in C, both overloads, and nothing else', () => {
    const took = (bytes: boolean): number => cases.filter((c, i) => c.bytes === bytes && done[i]! > 0).length;
    expect(took(false)).toBeGreaterThan(10);
    expect(took(true)).toBeGreaterThan(10);
    for (const [i, c] of cases.entries()) {
      // the twin takes only the exact class, sRGB and not premultiplied, over a real int[] or byte[]
      if (c.model.kind !== 'direct' || c.booleans === true || c.wrongPixels !== undefined || c.wrongModel === true || c.noBuffer === true) expect(done[i], c.label).toBe(0);
      // nor more rows than one answer converts
      if (c.h > 65_536) expect(done[i], c.label).toBe(0);
      // and never a call that throws: the bytecode runs to the instruction that does
      if (loop[i]!.outcome !== 'returned') expect(done[i], c.label).toBe(0);
    }
    // pixels that are the back buffer are the twin's too, in the loop's order
    for (const [i, c] of cases.entries()) {
      if (c.inPlace === true && c.model.kind === 'direct' && loop[i]!.outcome === 'returned') expect(done[i], c.label).toBe(1);
    }
    expect(cases.filter((c, i) => c.inPlace === true && done[i] === 1).length).toBe(2);
    // every plain case of rows through a direct model is the twin's
    for (const [i, c] of cases.entries()) {
      if (c.model.kind === 'direct' && c.model.bits !== 16 && /: (rows|a full row)$/.test(c.label) && loop[i]!.outcome === 'returned' && c.w * c.h > 1) expect(done[i], c.label).toBe(1);
    }
  });

  it('has cases that reach the hook and cases that throw', () => {
    expect(cases.length).toBeGreaterThan(300);
    expect(typescript.filter((r) => r.outcome === 'returned').length).toBeGreaterThan(150);
    expect(typescript.filter((r) => r.outcome.includes('ArrayIndexOutOfBounds')).length).toBeGreaterThan(20);
    expect(typescript.filter((r) => r.outcome.includes('NullPointer')).length).toBeGreaterThan(3);
    // a case's first pixel is the bytecode's; one that returned with more than a pixel went through the hook or its decline
    expect(cases.filter((c, i) => typescript[i]!.outcome === 'returned' && c.w * c.h > 1).length).toBeGreaterThan(100);
  });

  it.each(cases.map((c, i) => [c.label, i] as const))('%s', (_label, i) => {
    // a receiver that is no model fails at the first pixel's getRGB, before the hook, and the two interpreters name
    // that differently (the caller here is a library class, which nothing verifies): both must throw, having drawn nothing
    if (cases[i]!.wrongModel === true) {
      expect(loop[i]!.outcome).not.toBe('returned');
      expect(typescript[i]!.outcome).not.toBe('returned');
      expect(loop[i]!.buffer).toEqual(typescript[i]!.buffer);
      return;
    }
    expect(loop[i]).toEqual(typescript[i]);
  });

  it('writes what the model says, pixel by pixel (ARGB ints over three rows)', () => {
    const i = cases.findIndex((c) => c.label === 'ARGB, ints: rows');
    const r = loop[i]!;
    const expected = Array.from({ length: 48 }, (_, k) => ~(k * 0x01020305));
    for (let row = 0; row < 3; row++) for (let col = 0; col < 5; col++) expected[(1 + row) * 8 + 1 + col] = Math.imul(row * 5 + col + 1, 0x9e3779b1);
    expect(r.outcome).toBe('returned');
    expect(r.buffer).toEqual(expected);
  });
});
