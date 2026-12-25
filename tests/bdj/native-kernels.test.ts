/*
 * Original code for Seikou: the C module's kernels against the TypeScript they stand in for, export by export, over
 * Java arrays made in a heap on the module's memory; and every export handed forged arguments (a reference into a
 * byte[]'s elements over a header written there, past HEAP_TOP, misaligned, into the header, a table object, arrays of
 * the wrong kind, ranges that are negative, past the end or wrap), each of which must answer its KERNEL_ code with the
 * block's bytes and the result area as they were.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { crc32 as nodeCrc32, deflateRawSync, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import { fnv64Hex, type JClass } from '@seikou/bdj/jvm/loader';
import { bytes, floats as floatsOf, ints } from '@seikou/bdj/jvm/object';
import { I32, U32, U8, collectDue, resetHeap } from '@seikou/bdj/jvm/store';
import { ZipArchive, adler32, crc32, inflateAll } from '@seikou/bdj/jvm/zip';
import { DataFormat, ZInflater } from '@seikou/bdj/jvm/natives/zip';
import {
  cCallCounts, kernelAdler32, kernelBlend, kernelCounts, kernelCrc32, kernelFill, kernelFnv64, kernelPixelsDirect, kernelPixelsIndexed, kernelPngRow, planeRowsCopy, resetKernelCounts, resultWord,
} from '@seikou/bdj/jvm/native/kernels';
import { GraphicsPlaneWriter, PLANE_HEIGHT, PLANE_LAYOUT, PLANE_WIDTH, createGraphicsPlane } from '@seikou/bdj/graphics-plane';
import type { JArray, JObject, JValue } from '@seikou/bdj/jvm/values';
import type { Jvm as JvmType } from '@seikou/bdj/jvm/jvm';
import type { JThread } from '@seikou/bdj/jvm/threads';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { NativeTable } from '@seikou/bdj/jvm/natives/index';
import { alphaBlend, applyComposite } from '@seikou/bdj/jvm/natives/intrinsics/graphics';
import {
  INFLATE_MESSAGES, closeStream, closeStreamsOf, jarInflater, jarStream, openStream, openStreamCount, streamInflate, streamReset, type NativeStream,
} from '@seikou/bdj/jvm/native/streams';
import {
  BLEND_FLIP_X, BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR, PIXELS_BYTES, PIXELS_NO_ALPHA, PNG_ROW_BYTES, PNG_ROW_RGB, PNG_ROW_RGBA, HEAP_CLASS_DIRECTORY, HEAP_HEADER_BYTES, HEAP_MARKS, HEAP_MARKS_BYTES, HEAP_RESULT, HEAP_STREAM_SLOTS, HEAP_TOP, INFLATE_WINDOW_BYTES, KERNEL_BAD_ARGUMENT,
  KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE, KERNEL_BAD_STREAM, KERNEL_OK, RESULT_BYTES, RESULT_COUNT, RESULT_SUM, STREAM_ARENA, STREAM_ARENA_BYTES, STREAM_SLOTS,
  STREAM_SLOT_BYTES, STREAMS_COLLECT_AT, STREAMS_MAX, TABLE_PAYLOAD, NATIVE_AREA,
} from '@seikou/bdj/jvm/native/layout';
import * as layout from '@seikou/bdj/jvm/native/layout';
import type { NativeModule, WasmNativeModule } from '@seikou/bdj/jvm/native/module';
import { VirtualClock, keepAlive } from '../helpers/jvm-asm';
import { jvmInMode } from '../helpers/bdj-modes';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../packages/bdj-classlib/libbluray-j2se.jar'),
  jar('../../packages/bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../packages/bdj-classlib/rt-bdj.jar'),
];
const MB = 1024 * 1024;

/** A seeded generator of whole numbers below `n`. */
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** FNV-1a (32 bits) of the block from the end of its header (the bitmaps, then every object) to HEAP_TOP. */
function blockHash(): number {
  const top = U32[HEAP_TOP >>> 2]!;
  let h = 0x811c9dc5;
  for (let i = HEAP_HEADER_BYTES; i < top; i++) h = Math.imul(h ^ U8[i]!, 0x01000193);
  return h >>> 0;
}

let jvm: Jvm;
let m: NativeModule;
let byteClass: JClass;

/**
 * A new byte[] of `values`, kept alive by nothing: the scheduler never runs in this file, and the inflate tests collect
 * only between calls, when what they made before is garbage.
 */
function byteArray(values: ArrayLike<number>): JArray {
  const a = jvm.heap.newArray(byteClass, values.length);
  bytes(a).set(values);
  return a;
}

/** `n` seeded bytes. */
function randomBytes(r: (n: number) => number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = r(256);
  return out;
}

beforeAll(() => {
  const clock = new VirtualClock();
  jvm = jvmInMode('loop', { bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {}, heapBytes: { initial: 32 * MB, max: 64 * MB } });
  m = jvm.module!;
  byteClass = jvm.loader.arrayOf(jvm.loader.primitive('B'));
}, 120_000);

afterAll(() => {
  jvm.dispose();
  resetHeap();
});

describe('the C calls\' counts', () => {
  it('one row for each C_CALL_ number, named without its prefix, each the module\'s own counts; none past the numbers', () => {
    const calls = Object.entries(layout).filter(([k, v]) => k.startsWith('C_CALL_') && k !== 'C_CALL_COUNT' && typeof v === 'number') as [string, number][];
    expect(calls.length).toBe(layout.C_CALL_COUNT - 1);
    const counts = cCallCounts();
    expect([...counts.keys()].sort()).toEqual(calls.map(([k]) => k.slice('C_CALL_'.length).toLowerCase()).sort());
    expect(counts.get('arraycopy')).toBeDefined();
    expect(counts.get('string_char_at')).toBeDefined();
    for (const [k, which] of calls) {
      const row = counts.get(k.slice('C_CALL_'.length).toLowerCase())!;
      expect(row).toEqual({ done: m.cCallCount(which, layout.C_DONE), left: m.cCallCount(which, layout.C_LEAVE), bytecode: m.cCallCount(which, layout.C_BYTECODE) });
    }
    // no number at or past the count, and no fourth answer
    expect([m.cCallCount(layout.C_CALL_COUNT, layout.C_DONE), m.cCallCount(0xffffffff, layout.C_LEAVE), m.cCallCount(layout.C_CALL_ARRAYCOPY, 3), m.cCallCount(layout.C_CALL_ARRAYCOPY, 0xffffffff)]).toEqual([0, 0, 0, 0]);
  });
});

describe('CRC-32 and Adler-32', () => {
  /** 500 seeded ranges over arrays of 0 bytes to 1 MiB: length 0, whole arrays, and ranges inside them. */
  function cases(): { a: JArray; data: Uint8Array; off: number; len: number }[] {
    const r = rng(0x5eed1);
    const arrays = [0, 1, 7, 64, 1000, 65536, MB].map((n) => {
      const data = randomBytes(r, n);
      return { a: byteArray(data), data };
    });
    const out: { a: JArray; data: Uint8Array; off: number; len: number }[] = [];
    for (let k = 0; k < 500; k++) {
      const { a, data } = arrays[k % arrays.length]!;
      const n = data.length;
      const kind = k % 5;
      const off = kind === 0 ? 0 : kind === 1 ? r(n + 1) : r(n + 1);
      const len = kind === 0 ? n : kind === 1 ? 0 : r(n - off + 1);
      out.push({ a, data, off, len });
    }
    return out;
  }

  it('kernelCrc32 equals zip.ts crc32 and node:zlib crc32, and is counted', () => {
    resetKernelCounts();
    const all = cases();
    for (const [k, c] of all.entries()) {
      const view = c.data;
      const want = crc32(view, c.off, c.off + c.len, 0);
      expect(nodeCrc32(view.subarray(c.off, c.off + c.len), 0), `case ${k}`).toBe(want);
      expect(kernelCrc32(m, 0, c.a, c.off, c.len), `case ${k}`).toBe(want);
    }
    // continuing from a running CRC
    const r = rng(7);
    for (let k = 0; k < 50; k++) {
      const c = all[k]!;
      const seed = (r(0x10000) * 0x10000 + r(0x10000)) >>> 0;
      expect(kernelCrc32(m, seed, c.a, c.off, c.len), `seeded case ${k}`).toBe(crc32(c.data, c.off, c.off + c.len, seed));
    }
    expect(kernelCounts().handled.crc32).toBe(all.length + 50);
    expect(kernelCounts().refused.crc32).toBe(0);
  });

  it('kernelFnv64 equals loader.ts fnv64Hex over random bytes and every edge length, and is counted', () => {
    resetKernelCounts();
    const all = cases();
    for (const [k, c] of all.entries()) {
      expect(kernelFnv64(m, c.a, c.off, c.len), `case ${k}`).toBe(fnv64Hex(c.data.subarray(c.off, c.off + c.len)));
    }
    // lengths about each limb and word boundary, and bytes that are all 0 or all 0xff
    const r = rng(11);
    let edges = 0;
    for (const fill of [-1, 0, 0xff]) {
      for (let len = 0; len <= 40; len++) {
        const data = fill < 0 ? randomBytes(r, len) : new Uint8Array(len).fill(fill);
        expect(kernelFnv64(m, byteArray(data), 0, len), `fill ${fill} length ${len}`).toBe(fnv64Hex(data));
        edges++;
      }
    }
    expect(kernelCounts().handled.fnv64).toBe(all.length + edges);
    expect(kernelCounts().refused.fnv64).toBe(0);
  });

  it('kernelAdler32 equals zip.ts adler32, and is counted', () => {
    resetKernelCounts();
    const all = cases();
    for (const [k, c] of all.entries()) {
      expect(kernelAdler32(m, 1, c.a, c.off, c.len), `case ${k}`).toBe(adler32(c.data, c.off, c.off + c.len, 1));
    }
    // continuing from a running Adler-32 (each half below 65521, as one is)
    for (const [k, c] of all.slice(0, 50).entries()) {
      const seed = adler32(c.data, 0, c.off, 1);
      expect(kernelAdler32(m, seed, c.a, c.off, c.len), `seeded case ${k}`).toBe(adler32(c.data, c.off, c.off + c.len, seed));
    }
    expect(kernelCounts().handled.adler32).toBe(all.length + 50);
  });
});

describe('forged arguments', () => {
  it('each answers its KERNEL_ code, with the block and the result area as they were', () => {
    const arr = byteArray(randomBytes(rng(3), 256));
    const ints = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 16);
    const booleans = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('Z')), 64);
    const objects = jvm.heap.newArray(jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')), 16);
    const plain = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    // a header written inside a byte[]'s elements: byte[]'s class id, a length that fits and one that does not
    const holder = byteArray(new Uint8Array(512));
    const forged = (holder + 16 + 64) >>> 0;
    const forgedLong = (holder + 16 + 256) >>> 0;
    I32[forged >>> 2] = byteClass.classId;
    I32[(forged >>> 2) + 3] = 32;
    I32[forgedLong >>> 2] = byteClass.classId;
    I32[(forgedLong >>> 2) + 3] = 0x7fffffff;
    const top = U32[HEAP_TOP >>> 2]!;
    const directory = U32[HEAP_CLASS_DIRECTORY >>> 2]!;
    expect(directory).not.toBe(0);
    const table = directory - TABLE_PAYLOAD;

    const table_: readonly (readonly [what: string, arr: number, off: number, len: number, code: number])[] = [
      ['null', 0, 0, 1, KERNEL_BAD_ARRAY],
      ['a forged header inside a byte[] (no start bit)', forged, 0, 1, KERNEL_BAD_ARRAY],
      ['a forged header with a huge length', forgedLong, 0, 1, KERNEL_BAD_ARRAY],
      ['the top', top, 0, 1, KERNEL_BAD_ARRAY],
      ['one past the top', top + 8, 0, 1, KERNEL_BAD_ARRAY],
      ['the last word', 0xfffffff8, 0, 1, KERNEL_BAD_ARRAY],
      ['misaligned', arr + 1, 0, 1, KERNEL_BAD_ARRAY],
      ['in the middle of the array', arr + 8, 0, 1, KERNEL_BAD_ARRAY],
      ['the header', 64, 0, 1, KERNEL_BAD_ARRAY],
      ['the start bitmap', HEAP_HEADER_BYTES, 0, 1, KERNEL_BAD_ARRAY],
      ['a table object', table, 0, 1, KERNEL_BAD_ARRAY],
      ['an int[]', ints, 0, 1, KERNEL_BAD_ARRAY],
      ['a boolean[]', booleans, 0, 1, KERNEL_BAD_ARRAY],
      ['an Object[]', objects, 0, 1, KERNEL_BAD_ARRAY],
      ['an Object', plain, 0, 1, KERNEL_BAD_ARRAY],
      ['off 0x7fffffff, len 2', arr, 0x7fffffff, 2, KERNEL_BAD_RANGE],
      ['off 2, len 0x7fffffff', arr, 2, 0x7fffffff, KERNEL_BAD_RANGE],
      ['a negative length', arr, 0, -1, KERNEL_BAD_RANGE],
      ['the most negative length', arr, 0, -0x80000000, KERNEL_BAD_RANGE],
      ['a negative offset', arr, -1, 1, KERNEL_BAD_RANGE],
      ['one past the end', arr, 200, 57, KERNEL_BAD_RANGE],
      ['an offset past the end', arr, 257, 0, KERNEL_BAD_RANGE],
    ];
    const before = blockHash();
    const area = (): number[] => Array.from(U32.subarray(HEAP_RESULT >>> 2, (HEAP_RESULT + RESULT_BYTES) >>> 2));
    for (let i = 0; i < RESULT_BYTES / 4; i++) U32[(HEAP_RESULT >>> 2) + i] = 0xa5a5a5a5 ^ i;
    const sentinel = area();
    resetKernelCounts();
    for (const [what, a, off, len, code] of table_) {
      expect(m.crc32(0x12345678, a, off, len), `crc32: ${what}`).toBe(code);
      expect(m.adler32(1, a, off, len), `adler32: ${what}`).toBe(code);
      expect(m.fnv64(a, off, len), `fnv64: ${what}`).toBe(code);
      expect(kernelCrc32(m, 0, a, off, len), `kernelCrc32: ${what}`).toBeNull();
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    expect(kernelCounts().refused.crc32).toBe(table_.length);
    expect(blockHash()).toBe(before);
    // the edges that are allowed
    expect(m.crc32(0x12345678, arr, 256, 0)).toBe(KERNEL_OK);
    expect(resultWord(RESULT_SUM) >>> 0).toBe(0x12345678);
    expect(m.crc32(0, arr, 0, 256)).toBe(KERNEL_OK);
    expect(resultWord(RESULT_SUM) >>> 0).toBe(crc32(new Uint8Array(bytes(arr).buffer, bytes(arr).byteOffset, 256)));
  });
});

/** A float's bits, and the float with given bits. */
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const bitsOf = (v: number): number => ((f32[0] = v), u32[0]!);
const floatOf = (bits: number): number => ((u32[0] = bits), f32[0]!);

/** FNV-1a, by words, of the pixels the alpha table below must leave; native-check.c holds the same number. */
const ALPHA_TABLE_HASH = 0xaa0dc865;

/** The extra alphas the drawing tests use: 1, 0, 0.5, the float below 1, NaN, -1 and 3 (by their bits). */
const EXTRA_ALPHA_BITS = [0x3f800000, 0, 0x3f000000, 0x3f7fffff, 0x7fc00000, 0xbf800000, 0x40400000] as const;

/**
 * BDGraphicsBase.drawSpanN's rows as graphics.ts's spanPixels draws each, in its order, over plain arrays (`src` may be
 * `dst`): what bdj_blend must leave.
 */
function referenceBlend(dst: Int32Array, dstAt: number, dstStep: number, src: Int32Array, srcAt: number, srcStep: number, width: number, height: number, op: number, extraAlpha: number, xor: number): void {
  const flipX = (op & BLEND_FLIP_X) !== 0;
  const kind = op & ~BLEND_FLIP_X;
  for (let k = 0; k < height; k++) {
    const d0 = dstAt + k * dstStep;
    const s0 = srcAt + k * srcStep;
    if (kind === BLEND_XOR) {
      if (flipX) for (let i = 0; i < width; i++) dst[d0 + width - 1 - i] ^= xor ^ src[s0 + i]!;
      else for (let i = 0; i < width; i++) dst[d0 + i] ^= xor ^ src[s0 + i]!;
    } else if (kind === BLEND_SRC) {
      if (flipX) for (let i = 0; i < width; i++) dst[d0 + width - 1 - i] = applyComposite(src[s0 + i]!, extraAlpha);
      else for (let i = 0; i < width; i++) dst[d0 + i] = applyComposite(src[s0 + i]!, extraAlpha);
    } else if (flipX) {
      for (let i = 0; i < width; i++) {
        const d = d0 + width - 1 - i;
        dst[d] = alphaBlend(dst[d]!, applyComposite(src[s0 + i]!, extraAlpha));
      }
    } else {
      for (let i = 0; i < width; i++) dst[d0 + i] = alphaBlend(dst[d0 + i]!, applyComposite(src[s0 + i]!, extraAlpha));
    }
  }
}

describe('drawing', () => {
  let intClass: JClass;
  beforeAll(() => {
    intClass = jvm.loader.arrayOf(jvm.loader.primitive('I'));
  });
  const intArray = (values: ArrayLike<number>): JArray => {
    const a = jvm.heap.newArray(intClass, values.length);
    ints(a).set(values);
    return a;
  };
  /** A seeded pixel, its alpha often 0 or 255. */
  const pixel = (r: (n: number) => number): number => {
    const a = [0, 255, r(256)][r(3)]!;
    return ((a << 24) | (r(0x10000) * 0x100 + r(0x100))) | 0;
  };

  it('every source alpha against every destination alpha, for each extra alpha, under SRC and SRC_OVER: TypeScript\'s pixels', () => {
    // pixel i: the source's alpha i & 255 and the destination's i >> 8, the colours from a linear congruential generator
    // (the native check makes the same table and expects the same hash)
    let x = 20261215;
    const next = (): number => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0);
    const srcValues = new Int32Array(65536);
    const dstValues = new Int32Array(65536);
    for (let i = 0; i < 65536; i++) {
      srcValues[i] = ((i & 255) << 24) | (next() >>> 8);
      dstValues[i] = ((i >>> 8) << 24) | (next() >>> 8);
    }
    const src = intArray(srcValues);
    const dst = intArray(dstValues);
    resetKernelCounts();
    let h = 0x811c9dc5;
    let wrong = 0;
    for (const bits of EXTRA_ALPHA_BITS) {
      for (const op of [BLEND_SRC_OVER, BLEND_SRC]) {
        ints(dst).set(dstValues);
        expect(kernelBlend(m, dst, 0, 256, src, 0, 256, 256, 256, op, floatOf(bits), 0)).toBe(true);
        const want = dstValues.slice();
        referenceBlend(want, 0, 256, srcValues, 0, 256, 256, 256, op, floatOf(bits), 0);
        const got = ints(dst);
        for (let i = 0; i < 65536; i++) {
          if (got[i] !== want[i]) wrong++;
          h = Math.imul(h ^ want[i]!, 0x01000193);
        }
      }
    }
    expect(wrong).toBe(0);
    // the table's hash, which tools/bdj-native/native-check.c expects of the native build
    expect(h >>> 0).toBe(ALPHA_TABLE_HASH);
    // extra alphas that drive Java's float-to-int past an int either way, and to NaN (0 times an infinity), outside the
    // hash: the conversion saturates, and the alpha is the low 8 bits of Integer.MAX_VALUE (255) or MIN_VALUE (0)
    const LIMIT_BITS = [0x7f800000, 0xff800000, 0x7f7fffff, 0xff7fffff, 0x4b800000, 0xcb800000, 0x4b000000, 0x80000000, 0x00000001] as const;
    for (const bits of LIMIT_BITS) {
      for (const op of [BLEND_SRC_OVER, BLEND_SRC]) {
        ints(dst).set(dstValues);
        expect(kernelBlend(m, dst, 0, 256, src, 0, 256, 256, 256, op, floatOf(bits), 0)).toBe(true);
        const want = dstValues.slice();
        referenceBlend(want, 0, 256, srcValues, 0, 256, 256, 256, op, floatOf(bits), 0);
        const got = ints(dst);
        for (let i = 0; i < 65536; i++) if (got[i] !== want[i]) wrong++;
        if (op !== BLEND_SRC) continue;
        // SRC copies the composited source: pixel i has the source alpha i & 255, so pixel 1 is alpha 1 and pixel 0 alpha 0
        const alphaOf = (i: number): number => got[i]! >>> 24;
        if (bits === 0x7f800000) expect([alphaOf(1), alphaOf(200), alphaOf(0)], 'times +infinity: MAX_VALUE, and NaN for alpha 0').toEqual([255, 255, 0]);
        if (bits === 0xff800000) expect([alphaOf(1), alphaOf(200)], 'times -infinity: MIN_VALUE').toEqual([0, 0]);
        if (bits === 0x4b800000) expect([alphaOf(127), alphaOf(128), alphaOf(255)], 'times 2^24: in range below 128, MAX_VALUE from it').toEqual([0, 255, 255]);
        if (bits === 0xcb800000) expect([alphaOf(127), alphaOf(128)], 'times -2^24: in range below 128, MIN_VALUE from it').toEqual([0, 0]);
      }
    }
    expect(wrong).toBe(0);
    expect(kernelCounts().handled.blend).toBe((EXTRA_ALPHA_BITS.length + LIMIT_BITS.length) * 2);
  });

  it('XOR, every flip, widths 1 to 70, rows forward and back, seeded extra alphas: TypeScript\'s pixels', () => {
    const r = rng(0xd7a1);
    resetKernelCounts();
    let calls = 0;
    for (let width = 1; width <= 70; width++) {
      for (const op of [BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR]) {
        for (const flip of [0, BLEND_FLIP_X]) {
          const height = 1 + r(4);
          const dstStride = width + r(5);
          const srcStride = width + r(5);
          const dstValues = Int32Array.from({ length: dstStride * (height + 1) + r(4) }, () => pixel(r));
          const srcValues = Int32Array.from({ length: srcStride * (height + 1) + r(4) }, () => pixel(r));
          const back = r(2) === 1;
          const dstAt = (back ? height - 1 : 0) * dstStride + r(dstStride - width + 1);
          const srcAt = r(srcStride - width + 1);
          const extra = r(3) === 0 ? floatOf(EXTRA_ALPHA_BITS[r(EXTRA_ALPHA_BITS.length)]!) : Math.fround(r(1000) / 999);
          const xor = (r(0x10000) * 0x10000 + r(0x10000)) | 0;
          const dst = intArray(dstValues);
          const src = intArray(srcValues);
          expect(kernelBlend(m, dst, dstAt, back ? -dstStride : dstStride, src, srcAt, srcStride, width, height, op | flip, extra, xor)).toBe(true);
          referenceBlend(dstValues, dstAt, back ? -dstStride : dstStride, srcValues, srcAt, srcStride, width, height, op | flip, extra, xor);
          expect(Array.from(ints(dst)), `width ${width} op ${op | flip}`).toEqual(Array.from(dstValues));
          expect(Array.from(ints(src))).toEqual(Array.from(srcValues));
          calls++;
        }
      }
    }
    expect(kernelCounts().handled.blend).toBe(calls);
  });

  it('a back buffer drawn onto itself, rows one above or below and columns one either side, every flip: as the TypeScript loop leaves it', () => {
    // more than 1024 pixels a call, so that the kernel's table of composited alphas is the path taken
    const W = 64;
    const H = 30;
    const r = rng(0xa11a5);
    const width = W - 8;
    const height = H - 4;
    let overlapping = 0;
    let cases = 0;
    for (const dRow of [-1, 0, 1]) {
      for (const dCol of [-1, 0, 1]) {
        for (const flipX of [0, BLEND_FLIP_X]) {
          for (const flipY of [false, true]) {
            for (const op of [BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR]) {
              for (const extra of [1, 0.5, Math.fround(0.3)]) {
                const values = Int32Array.from({ length: W * H }, () => pixel(r));
                const buf = intArray(values);
                const srcAt = 2 * W + 3;
                // the destination's first row: the source's moved by dRow and dCol, or with flipY the last of them
                const dstAt = (flipY ? 2 + dRow + height - 1 : 2 + dRow) * W + 3 + dCol;
                const dstStep = flipY ? -W : W;
                const xor = (r(0x10000) * 0x10000 + r(0x10000)) | 0;
                expect(kernelBlend(m, buf, dstAt, dstStep, buf, srcAt, W, width, height, op | flipX, extra, xor)).toBe(true);
                referenceBlend(values, dstAt, dstStep, values, srcAt, W, width, height, op | flipX, extra, xor);
                expect(Array.from(ints(buf)), `rows ${dRow}, columns ${dCol}, flips ${flipX} ${flipY}, op ${op}, extra ${extra}`).toEqual(Array.from(values));
                if (dRow !== 0 || dCol !== 0 || flipX !== 0 || flipY) overlapping++;
                cases++;
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(3 * 3 * 2 * 2 * 3 * 3);
    expect(overlapping).toBeGreaterThan(300);
  });

  it('bdj_fill sets, blends and xors one colour as drawSpanN\'s colour form does', () => {
    const r = rng(0xf111);
    resetKernelCounts();
    for (let k = 0; k < 300; k++) {
      const values = Int32Array.from({ length: 1 + r(80) }, () => pixel(r));
      const a = intArray(values);
      const at = r(values.length + 1);
      const length = r(values.length - at + 1);
      const op = [BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR][k % 3]!;
      const colour = pixel(r);
      expect(kernelFill(m, a, at, length, op, colour)).toBe(true);
      for (let i = at; i < at + length; i++) values[i] = op === BLEND_SRC ? colour : op === BLEND_XOR ? values[i]! ^ colour : alphaBlend(values[i]!, colour);
      expect(Array.from(ints(a)), `case ${k}`).toEqual(Array.from(values));
    }
    expect(kernelCounts().handled.fill).toBe(300);
  });

  it('forged arrays, operations and ranges are refused with their codes, the block and the result area as they were', () => {
    const target = intArray(Int32Array.from({ length: 64 }, (_, i) => i * 0x01010101));
    const other = intArray(new Int32Array(16));
    const floats = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('F')), 16);
    const longs = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('J')), 16);
    const byteArr = byteArray(new Uint8Array(256));
    const objects = jvm.heap.newArray(jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')), 16);
    const plain = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    // int[] headers written inside an int[]'s elements: one that fits, one far too long
    const holder = intArray(new Int32Array(128));
    const forged = (holder + 16 + 64) >>> 0;
    const forgedLong = (holder + 16 + 256) >>> 0;
    I32[forged >>> 2] = intClass.classId;
    I32[(forged >>> 2) + 3] = 8;
    I32[forgedLong >>> 2] = intClass.classId;
    I32[(forgedLong >>> 2) + 3] = 0x7fffffff;
    const top = U32[HEAP_TOP >>> 2]!;
    const table = U32[HEAP_CLASS_DIRECTORY >>> 2]! - TABLE_PAYLOAD;
    const one = bitsOf(1);
    const badRefs: readonly (readonly [string, number])[] = [
      ['null', 0],
      ['an int[] header forged in an int[] (no start bit)', forged],
      ['a forged header with a huge length', forgedLong],
      ['the top', top],
      ['past the top', top + 64],
      ['the last word', 0xfffffff8],
      ['misaligned', target + 4],
      ['in the middle of the array', target + 8],
      ['the header', 64],
      ['the start bitmap', HEAP_HEADER_BYTES],
      ['the stream arena', STREAM_ARENA],
      ['a slot of the stream arena', STREAM_ARENA + 3 * STREAM_SLOT_BYTES],
      ['a table object', table],
      ['a float[]', floats],
      ['a long[]', longs],
      ['a byte[]', byteArr],
      ['an Object[]', objects],
      ['an Object', plain],
    ];
    type Call = readonly [what: string, call: () => number, code: number];
    const calls: Call[] = [];
    for (const [what, ref] of badRefs) {
      calls.push([`blend into ${what}`, () => m.blend(ref, 0, 0, target, 0, 0, 1, 1, BLEND_SRC, one, 0), KERNEL_BAD_ARRAY]);
      calls.push([`blend from ${what}`, () => m.blend(target, 0, 0, ref, 0, 0, 1, 1, BLEND_SRC_OVER, one, 0), KERNEL_BAD_ARRAY]);
      calls.push([`fill ${what}`, () => m.fill(ref, 0, 1, BLEND_XOR, -1), KERNEL_BAD_ARRAY]);
    }
    const blend = (dstAt: number, dstStep: number, srcAt: number, srcStep: number, width: number, height: number, op = BLEND_SRC): number =>
      m.blend(target, dstAt, dstStep, other, srcAt, srcStep, width, height, op, one, 0);
    calls.push(
      ['an operation of 0', () => blend(0, 0, 0, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['CLEAR', () => blend(0, 0, 0, 0, 1, 1, 1), KERNEL_BAD_ARGUMENT],
      ['an operation of 5', () => blend(0, 0, 0, 0, 1, 1, 5), KERNEL_BAD_ARGUMENT],
      ['a flip alone', () => blend(0, 0, 0, 0, 1, 1, BLEND_FLIP_X), KERNEL_BAD_ARGUMENT],
      ['another high bit', () => blend(0, 0, 0, 0, 1, 1, BLEND_SRC | 0x200), KERNEL_BAD_ARGUMENT],
      ['the operation before the arrays', () => m.blend(0, 0, 0, 0, 0, 0, 1, 1, 7, one, 0), KERNEL_BAD_ARGUMENT],
      ['a fill flipped', () => m.fill(target, 0, 1, BLEND_SRC | BLEND_FLIP_X, 0), KERNEL_BAD_ARGUMENT],
      ['a fill of CLEAR', () => m.fill(target, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['a negative width', () => blend(0, 0, 0, 0, -1, 1), KERNEL_BAD_RANGE],
      ['a negative height', () => blend(0, 0, 0, 0, 1, -1), KERNEL_BAD_RANGE],
      ['the most negative width', () => blend(0, 0, 0, 0, -0x80000000, 1), KERNEL_BAD_RANGE],
      ['a negative destination start', () => blend(-1, 0, 0, 0, 1, 1), KERNEL_BAD_RANGE],
      ['a negative source start', () => blend(0, 0, -1, 0, 1, 1), KERNEL_BAD_RANGE],
      ['a row past the destination\'s end', () => blend(60, 0, 0, 0, 5, 1), KERNEL_BAD_RANGE],
      ['a row past the source\'s end', () => blend(0, 0, 12, 0, 5, 1), KERNEL_BAD_RANGE],
      ['a start whose row wraps', () => blend(0x7fffffff, 0, 0, 0, 2, 1), KERNEL_BAD_RANGE],
      ['the last row past the end', () => blend(0, 16, 0, 4, 4, 5), KERNEL_BAD_RANGE],
      ['a destination stride that wraps on the last row', () => blend(0, 0x40000000, 0, 1, 1, 5), KERNEL_BAD_RANGE],
      ['a source stride that wraps on the last row', () => blend(0, 1, 0, 0x40000000, 1, 5), KERNEL_BAD_RANGE],
      ['a stride whose product wraps to a row inside', () => blend(8, 0x7fffffff, 0, 1, 1, 3), KERNEL_BAD_RANGE],
      ['the last row before the start', () => blend(10, -4, 0, 1, 1, 4), KERNEL_BAD_RANGE],
      ['the most negative stride', () => blend(10, -0x80000000, 0, 1, 1, 2), KERNEL_BAD_RANGE],
      ['a height of 2^30 over arrays of 64 and 16', () => blend(0, 1, 0, 1, 1, 1 << 30), KERNEL_BAD_RANGE],
      ['the largest height', () => blend(0, 1, 0, 1, 1, 0x7fffffff), KERNEL_BAD_RANGE],
      ['a height of 2^30 on one row, strides 0', () => blend(0, 0, 0, 0, 1, 1 << 30), KERNEL_BAD_ARGUMENT],
      ['destination rows that overlap', () => blend(0, 3, 0, 4, 4, 2), KERNEL_BAD_ARGUMENT],
      ['source rows that overlap, backwards', () => blend(0, 4, 8, -3, 4, 2), KERNEL_BAD_ARGUMENT],
      ['the most negative stride and a width past it', () => m.blend(target, 0, -0x80000000, other, 0, 4, 4, 2, BLEND_SRC, one, 0), KERNEL_BAD_RANGE],
      ['a fill at a negative index', () => m.fill(target, -1, 1, BLEND_SRC, 0), KERNEL_BAD_RANGE],
      ['a fill of a negative length', () => m.fill(target, 0, -1, BLEND_SRC, 0), KERNEL_BAD_RANGE],
      ['a fill past the end', () => m.fill(target, 60, 5, BLEND_SRC, 0), KERNEL_BAD_RANGE],
      ['a fill whose end wraps', () => m.fill(target, 0x7fffffff, 2, BLEND_SRC, 0), KERNEL_BAD_RANGE],
    );
    const area = (): number[] => Array.from(U32.subarray(HEAP_RESULT >>> 2, (HEAP_RESULT + RESULT_BYTES) >>> 2));
    for (let i = 0; i < RESULT_BYTES / 4; i++) U32[(HEAP_RESULT >>> 2) + i] = 0x5a5a5a5a ^ i;
    const sentinel = area();
    const before = blockHash();
    const arena = Uint8Array.from(U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES));
    for (const [what, call, code] of calls) {
      const t0 = performance.now();
      expect(call(), what).toBe(code);
      // a refusal is decided from the first and last rows, never by walking the rows
      expect(performance.now() - t0, `${what}: time`).toBeLessThan(50);
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    expect(blockHash()).toBe(before);
    expect(Buffer.compare(arena, U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES))).toBe(0);
    resetKernelCounts();
    expect(kernelBlend(m, target, 0, 0, floats, 0, 0, 1, 1, BLEND_SRC, 1, 0)).toBe(false);
    expect(kernelFill(m, floats, 0, 1, BLEND_SRC, 0)).toBe(false);
    expect(kernelCounts().refused.blend).toBe(1);
    expect(kernelCounts().refused.fill).toBe(1);
    // the edges allowed: nothing to draw, a row ending at the end, the last row at the start
    expect(blend(0, 0, 0, 0, 0, 0)).toBe(KERNEL_OK);
    expect(blend(64, 1, 16, 1, 0, 1)).toBe(KERNEL_OK);
    expect(blend(0, 0x7fffffff, 0, 0x7fffffff, 1, 0)).toBe(KERNEL_OK);
    expect(blend(60, -20, 12, -4, 4, 4)).toBe(KERNEL_OK);
    expect(m.fill(target, 64, 0, BLEND_SRC, 0)).toBe(KERNEL_OK);
    expect(area()).toEqual(sentinel);
  });
});

describe('pixels through a colour model, and PNG rows', () => {
  // the class library's DirectColorModel converter and shifts, and its produceImage row hook, as a JVM is given them
  const library = new NativeTable();
  registerClassLibraryIntrinsics(library);
  const DIRECT = 'java/awt/image/DirectColorModel';
  const directRGB = (cm: JObject): ((pixel: number) => number) | null => library.helpers.pixelConverters.get(DIRECT)!(cm);
  const directShifts = (cm: JObject): number | null => library.helpers.pixelShifts.get(DIRECT)!(cm);
  let intClass: JClass;
  beforeAll(() => {
    intClass = jvm.loader.arrayOf(jvm.loader.primitive('I'));
  });
  const intArray = (values: ArrayLike<number>): JArray => {
    const a = jvm.heap.newArray(intClass, values.length);
    ints(a).set(values);
    return a;
  };
  const anyInt = (r: (n: number) => number): number => (r(0x10000) * 0x10000 + r(0x10000)) | 0;

  /**
   * A DirectColorModel made by setting its fields (no constructor runs): eight-bit components at `offsets` (red, green,
   * blue, alpha; alpha null for none), sRGB and not premultiplied unless asked, scale factors 1 unless given.
   */
  function directModel(offsets: readonly [number, number, number, number | null], opts: { sRGB?: boolean; premultiplied?: boolean; scale?: number } = {}): JObject {
    const cm = jvm.heap.newObject(jvm.bootClass('java/awt/image/DirectColorModel'));
    const alpha = offsets[3] !== null;
    const used = alpha ? 4 : 3;
    const masks = new Int32Array(used);
    const at = new Int32Array(used);
    for (let i = 0; i < used; i++) {
      at[i] = offsets[i]!;
      masks[i] = 0xff << offsets[i]!;
    }
    const scales = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('F')), used);
    for (let i = 0; i < used; i++) floatsOf(scales)[i] = i === 1 && opts.scale !== undefined ? opts.scale : 1;
    jvm.setField(cm, 'is_sRGB', 'Z', opts.sRGB === false ? 0 : 1);
    jvm.setField(cm, 'supportsAlpha', 'Z', alpha ? 1 : 0);
    jvm.setField(cm, 'isAlphaPremultiplied', 'Z', opts.premultiplied ? 1 : 0);
    jvm.setField(cm, 'maskArray', '[I', intArray(masks));
    jvm.setField(cm, 'maskOffsets', '[I', intArray(at));
    jvm.setField(cm, 'scaleFactors', '[F', scales);
    return cm;
  }

  /** Every arrangement of red, green and blue at three of the four byte places, alpha at the fourth or absent. */
  function arrangements(): [number, number, number, number | null][] {
    const out: [number, number, number, number | null][] = [];
    for (let r = 0; r < 4; r++) {
      for (let g = 0; g < 4; g++) {
        for (let b = 0; b < 4; b++) {
          if (r === g || r === b || g === b) continue;
          out.push([8 * r, 8 * g, 8 * b, 8 * (6 - r - g - b)], [8 * r, 8 * g, 8 * b, null]);
        }
      }
    }
    return out;
  }

  it('bdj_pixels_direct converts int[] and byte[] pixels as directRGB does, for every arrangement of byte components', () => {
    const r = rng(0xc0102);
    const N = 10_000;
    const intValues = Int32Array.from({ length: N }, () => anyInt(r));
    const byteValues = Int8Array.from({ length: N }, () => r(256) - 128);
    const src = intArray(intValues);
    const srcBytes = byteArray(new Uint8Array(byteValues.buffer));
    const dst = intArray(new Int32Array(N + 8));
    resetKernelCounts();
    let calls = 0;
    // and some components that are not at byte places
    const all = [...arrangements(), [13, 4, 0, 24], [1, 9, 17, null], [24, 0, 12, null]] as [number, number, number, number | null][];
    expect(all.length).toBe(51);
    for (const offsets of all) {
      const cm = directModel(offsets);
      const shifts = directShifts(cm);
      expect(shifts, `${offsets}`).toBe((offsets[0] | (offsets[1] << 8) | (offsets[2] << 16) | ((offsets[3] ?? PIXELS_NO_ALPHA) << 24)) >>> 0);
      const want = directRGB(cm)!;
      for (const bytes of [false, true]) {
        ints(dst).fill(0x5a5a5a5a);
        expect(kernelPixelsDirect(m, dst, 3, bytes ? srcBytes : src, 0, N, shifts!, bytes)).toBe(true);
        const got = ints(dst);
        let wrong = 0;
        for (let i = 0; i < N; i++) if (got[i + 3] !== want(bytes ? byteValues[i]! & 0xff : intValues[i]!)) wrong++;
        expect(wrong, `${offsets}, ${bytes ? 'byte[]' : 'int[]'}`).toBe(0);
        expect([got[0], got[1], got[2], got[N + 3]]).toEqual([0x5a5a5a5a, 0x5a5a5a5a, 0x5a5a5a5a, 0x5a5a5a5a]);
        calls++;
      }
    }
    expect(kernelCounts().handled.pixels).toBe(calls);
  });

  it('directShifts declines the models C does not take: premultiplied, scaled, not sRGB, or a mask that is not eight bits', () => {
    expect(directShifts(directModel([16, 8, 0, 24], { premultiplied: true }))).toBeNull();
    expect(directShifts(directModel([16, 8, 0, 24], { scale: 0.5 }))).toBeNull();
    expect(directShifts(directModel([16, 8, 0, null], { sRGB: false }))).toBeNull();
    const narrow = directModel([16, 8, 0, 24]);
    ints(jvm.getField(narrow, 'maskArray', '[I') as JArray)[1] = 0x7f << 8;
    expect(directShifts(narrow)).toBeNull();
    const high = directModel([16, 8, 0, 24]);
    ints(jvm.getField(high, 'maskOffsets', '[I') as JArray)[0] = 25;
    expect(directShifts(high)).toBeNull();
    expect(directShifts(directModel([16, 8, 0, 24]))).toBe((16 | (8 << 8) | (24 << 24)) >>> 0);
  });

  it('bdj_pixels_indexed looks each pixel up as rgb[p & mask], masks 0, 1, 255 and the table\'s last index', () => {
    const r = rng(0x1d3e);
    const N = 10_000;
    const T = 300;
    const intValues = Int32Array.from({ length: N }, () => anyInt(r));
    const byteValues = Uint8Array.from({ length: N }, () => r(256));
    const table = Int32Array.from({ length: T }, () => anyInt(r));
    const src = intArray(intValues);
    const srcBytes = byteArray(byteValues);
    const rgb = intArray(table);
    const dst = intArray(new Int32Array(N));
    resetKernelCounts();
    for (const mask of [0, 1, 255, T - 1]) {
      for (const bytes of [false, true]) {
        expect(kernelPixelsIndexed(m, dst, 0, bytes ? srcBytes : src, 0, N, rgb, mask, bytes)).toBe(true);
        const got = ints(dst);
        let wrong = 0;
        for (let i = 0; i < N; i++) if (got[i] !== table[(bytes ? byteValues[i]! : intValues[i]!) & mask]) wrong++;
        expect(wrong, `mask ${mask}, ${bytes ? 'byte[]' : 'int[]'}`).toBe(0);
      }
    }
    expect(kernelCounts().handled.pixels).toBe(8);
  });

  it('an int[] converted in place, one element either way, and through a table that is the array itself: as the TypeScript loop leaves it', () => {
    const r = rng(0x1a7e);
    const argb = directRGB(directModel([16, 8, 0, 24]))!;
    for (const by of [-1, 0, 1]) {
      for (const indexed of [false, true]) {
        const values = Int32Array.from({ length: 300 }, () => anyInt(r));
        const a = intArray(values);
        const dstAt = 5 + by;
        const ok = indexed
          ? kernelPixelsIndexed(m, a, dstAt, a, 5, 200, a, 255, false)
          : kernelPixelsDirect(m, a, dstAt, a, 5, 200, (16 | (8 << 8) | (24 << 24)) >>> 0, false);
        expect(ok).toBe(true);
        for (let k = 0; k < 200; k++) values[dstAt + k] = indexed ? values[values[5 + k]! & 255]! : argb(values[5 + k]!);
        expect(Array.from(ints(a)), `by ${by}, ${indexed ? 'table' : 'direct'}`).toEqual(Array.from(values));
      }
    }
  });

  it('bdj_png_row packs 8-bit RGBA, RGB and byte rows as produceImage\'s row hook does, the locals left alike', () => {
    const decoderClass = jvm.bootClass('sun/awt/image/PNGImageDecoder');
    const method = decoderClass.methods.get('produceImage()V')!;
    const hook = library.loopHooks.get('sun/awt/image/PNGImageDecoder.produceImage()V')![0]!.fn;
    // the hook run without the helper: its own TypeScript, the reference
    const plain = { natives: { helpers: { pixelConverters: new Map(), pixelShifts: new Map() } } } as unknown as JvmType;
    const thread = null as unknown as JThread;
    const r = rng(0x9e6);
    resetKernelCounts();
    let calls = 0;
    for (const [type, depth] of [[70, 8], [66, 8], [0, 8]] as const) {
      for (const colInc of [1, 2, 4, 8]) {
        for (const t of ['none', 'zero', 'pixel'] as const) {
          const width = 37 + r(20);
          const step = type === 70 ? 4 : type === 66 ? 3 : 1;
          const startCol = r(Math.min(colInc, width));
          const n = Math.ceil((width - startCol) / colInc);
          const rowValues = Uint8Array.from({ length: n * step + 1 + r(9) }, () => r(256));
          // the row's third pixel's colour, as a transparent colour that some pixels match
          if (type === 66) for (let k = 0; k < n; k += 3) rowValues.copyWithin(k * step, 2 * step, 3 * step);
          const transparent = t === 'none' ? -1 : t === 'zero' ? 0 : (rowValues[6]! << 16) | (rowValues[7]! << 8) | rowValues[8]!;
          const rowOffset = r(5);
          const outLength = rowOffset + width + r(4);
          const outInit = type === 0 ? Uint8Array.from({ length: outLength }, () => r(256)) : Int32Array.from({ length: outLength }, () => anyInt(r));
          const results = [];
          for (const which of [plain, jvm]) {
            const decoder = jvm.heap.newObject(decoderClass);
            jvm.setField(decoder, 'width', 'I', width);
            jvm.setField(decoder, 'bitDepth', 'I', depth);
            jvm.setField(decoder, 'transparentPixel', 'I', transparent);
            const row = byteArray(rowValues);
            const out = type === 0 ? byteArray(outInit as Uint8Array) : intArray(outInit as Int32Array);
            const locals: JValue[] = new Array(40).fill(0);
            locals[0] = decoder;
            locals[2] = type === 0 ? out : null;
            locals[3] = type === 0 ? null : out;
            locals[7] = type;
            locals[17] = colInc;
            locals[24] = rowOffset;
            locals[26] = row;
            locals[29] = startCol;
            locals[30] = 0;
            locals[31] = 0x13579bdf;
            locals[32] = 77;
            locals[33] = 88;
            const before = kernelCounts().handled.pngRow;
            expect(hook(which, thread, method, locals)).toBe(1702);
            expect(kernelCounts().handled.pngRow - before, `${which === jvm ? 'C' : 'TypeScript'} row`).toBe(which === jvm ? 1 : 0);
            results.push({ out: Array.from(type === 0 ? bytes(out) : ints(out)), row: Array.from(bytes(row)), locals: locals.slice(29, 34) });
          }
          expect(results[1], `type ${type}, colInc ${colInc}, transparent ${t}`).toEqual(results[0]);
          calls++;
        }
      }
    }
    expect(kernelCounts().handled.pngRow).toBe(calls);
    expect(kernelCounts().refused.pngRow).toBe(0);
  });

  it('bdj_png_row matches the specification\'s packing for column steps of either sign, and copies a byte row into itself in order', () => {
    const r = rng(0x9e7);
    for (const kind of [PNG_ROW_RGBA, PNG_ROW_RGB, PNG_ROW_BYTES]) {
      const step = kind === PNG_ROW_RGBA ? 4 : kind === PNG_ROW_RGB ? 3 : 1;
      for (const colInc of [1, 3, -1, -4, 0]) {
        const count = 50;
        const rowValues = Uint8Array.from({ length: 400 }, () => r(256));
        const spos = 7;
        const at = colInc < 0 ? 300 : 9;
        const transparent = (rowValues[spos + 3]! << 16) | (rowValues[spos + 4]! << 8) | rowValues[spos + 5]!;
        if (kind === PNG_ROW_BYTES) {
          const row = byteArray(rowValues);
          const want = Int8Array.from(rowValues);
          for (let k = 0; k < count; k++) want[at + k * colInc] = want[spos + k]!;
          expect(kernelPngRow(m, kind, row, spos, row, at, colInc, count, 0)).toBe(true);
          expect(Array.from(bytes(row)), `bytes, colInc ${colInc}`).toEqual(Array.from(want));
          continue;
        }
        const row = byteArray(rowValues);
        const outValues = Int32Array.from({ length: 400 }, () => anyInt(r));
        const out = intArray(outValues);
        for (let k = 0; k < count; k++) {
          const q = spos + k * step;
          const [R, G, B] = [rowValues[q]!, rowValues[q + 1]!, rowValues[q + 2]!];
          const rgb = (R << 16) | (G << 8) | B;
          outValues[at + k * colInc] = kind === PNG_ROW_RGBA ? (rowValues[q + 3]! << 24) | rgb : rgb === transparent ? rgb : rgb | 0xff000000;
        }
        expect(kernelPngRow(m, kind, row, spos, out, at, colInc, count, transparent)).toBe(true);
        expect(Array.from(ints(out)), `kind ${kind}, colInc ${colInc}`).toEqual(Array.from(outValues));
      }
    }
  });

  it('forged arrays, kinds, shifts, masks and ranges are refused with their codes, the block and the result area as they were', () => {
    const target = intArray(Int32Array.from({ length: 64 }, (_, i) => i * 0x01010101));
    const pixels = intArray(new Int32Array(16));
    const table = intArray(new Int32Array(16));
    const row = byteArray(new Uint8Array(64));
    const outBytes = byteArray(new Uint8Array(64));
    const floats = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('F')), 16);
    const longs = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('J')), 16);
    const booleans = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('Z')), 64);
    const shorts = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('S')), 64);
    const objects = jvm.heap.newArray(jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')), 16);
    const plain = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    // a byte[] header written inside a byte[]'s elements, and an int[]'s inside an int[]'s: no start bit
    const holder = intArray(new Int32Array(128));
    const forgedInts = (holder + 16 + 64) >>> 0;
    I32[forgedInts >>> 2] = intClass.classId;
    I32[(forgedInts >>> 2) + 3] = 8;
    const forgedBytes = (holder + 16 + 192) >>> 0;
    I32[forgedBytes >>> 2] = byteClass.classId;
    I32[(forgedBytes >>> 2) + 3] = 8;
    const top = U32[HEAP_TOP >>> 2]!;
    const tableObject = U32[HEAP_CLASS_DIRECTORY >>> 2]! - TABLE_PAYLOAD;
    const ARGB = (16 | (8 << 8) | (24 << 24)) >>> 0;
    const common: readonly (readonly [string, number])[] = [
      ['null', 0],
      ['the top', top],
      ['past the top', top + 64],
      ['the last word', 0xfffffff8],
      ['misaligned', target + 4],
      ['in the middle of an array', target + 8],
      ['the header', 64],
      ['the start bitmap', HEAP_HEADER_BYTES],
      ['the stream arena', STREAM_ARENA],
      ['a table object', tableObject],
      ['a long[]', longs],
      ['an Object[]', objects],
      ['an Object', plain],
    ];
    const notInts = [...common, ['an int[] header forged in an int[]', forgedInts], ['a float[]', floats], ['a byte[]', row]] as const;
    const notBytes = [...common, ['a byte[] header forged in an int[]', forgedBytes], ['a boolean[]', booleans], ['a short[]', shorts], ['an int[]', pixels]] as const;
    type Call = readonly [what: string, call: () => number, code: number];
    const calls: Call[] = [];
    for (const [what, ref] of notInts) {
      calls.push([`direct into ${what}`, () => m.pixelsDirect(ref, 0, pixels, 0, 1, ARGB, 0), KERNEL_BAD_ARRAY]);
      calls.push([`direct from ${what} as an int[]`, () => m.pixelsDirect(target, 0, ref, 0, 1, ARGB, 0), KERNEL_BAD_ARRAY]);
      calls.push([`indexed into ${what}`, () => m.pixelsIndexed(ref, 0, pixels, 0, 1, table, 0, 0), KERNEL_BAD_ARRAY]);
      calls.push([`indexed from ${what} as an int[]`, () => m.pixelsIndexed(target, 0, ref, 0, 1, table, 0, 0), KERNEL_BAD_ARRAY]);
      calls.push([`indexed through ${what}`, () => m.pixelsIndexed(target, 0, pixels, 0, 1, ref, 0, 0), KERNEL_BAD_ARRAY]);
      calls.push([`an RGBA row into ${what}`, () => m.pngRow(PNG_ROW_RGBA, row, 0, ref, 0, 1, 1, 0), KERNEL_BAD_ARRAY]);
      calls.push([`an RGB row into ${what}`, () => m.pngRow(PNG_ROW_RGB, row, 0, ref, 0, 1, 1, 0), KERNEL_BAD_ARRAY]);
    }
    for (const [what, ref] of notBytes) {
      calls.push([`direct from ${what} as a byte[]`, () => m.pixelsDirect(target, 0, ref, 0, 1, ARGB, PIXELS_BYTES), KERNEL_BAD_ARRAY]);
      calls.push([`indexed from ${what} as a byte[]`, () => m.pixelsIndexed(target, 0, ref, 0, 1, table, 0, PIXELS_BYTES), KERNEL_BAD_ARRAY]);
      calls.push([`a row from ${what}`, () => m.pngRow(PNG_ROW_RGB, ref, 0, target, 0, 1, 1, 0), KERNEL_BAD_ARRAY]);
      calls.push([`a byte row into ${what}`, () => m.pngRow(PNG_ROW_BYTES, row, 0, ref, 0, 1, 1, 0), KERNEL_BAD_ARRAY]);
    }
    const direct = (dstAt: number, srcAt: number, count: number, shifts = ARGB, flags = 0): number => m.pixelsDirect(target, dstAt, pixels, srcAt, count, shifts, flags);
    const indexed = (dstAt: number, srcAt: number, count: number, mask = 0, flags = 0): number => m.pixelsIndexed(target, dstAt, pixels, srcAt, count, table, mask, flags);
    const rgb = (spos: number, at: number, colInc: number, count: number): number => m.pngRow(PNG_ROW_RGB, row, spos, target, at, colInc, count, 0);
    calls.push(
      ['a flag of 2', () => direct(0, 0, 1, ARGB, 2), KERNEL_BAD_ARGUMENT],
      ['a high flag', () => direct(0, 0, 1, ARGB, 0x80000000), KERNEL_BAD_ARGUMENT],
      ['an indexed flag of 2', () => indexed(0, 0, 1, 0, 2), KERNEL_BAD_ARGUMENT],
      ['the flag before the arrays', () => m.pixelsDirect(0, 0, 0, 0, 1, ARGB, 4), KERNEL_BAD_ARGUMENT],
      ['a red shift of 25', () => direct(0, 0, 1, 25), KERNEL_BAD_ARGUMENT],
      ['a green shift of 32', () => direct(0, 0, 1, 32 << 8), KERNEL_BAD_ARGUMENT],
      ['a blue shift of 255', () => direct(0, 0, 1, 255 << 16), KERNEL_BAD_ARGUMENT],
      ['a red shift of 255', () => direct(0, 0, 1, 255), KERNEL_BAD_ARGUMENT],
      ['an alpha shift of 25', () => direct(0, 0, 1, (25 << 24) >>> 0), KERNEL_BAD_ARGUMENT],
      ['an alpha shift of 254', () => direct(0, 0, 1, (254 << 24) >>> 0), KERNEL_BAD_ARGUMENT],
      ['a negative count', () => direct(0, 0, -1), KERNEL_BAD_RANGE],
      ['the most negative count', () => direct(0, 0, -0x80000000), KERNEL_BAD_RANGE],
      ['the largest count', () => direct(0, 0, 0x7fffffff), KERNEL_BAD_RANGE],
      ['a negative destination start', () => direct(-1, 0, 1), KERNEL_BAD_RANGE],
      ['a negative source start', () => direct(0, -1, 1), KERNEL_BAD_RANGE],
      ['past the destination\'s end', () => direct(60, 0, 5), KERNEL_BAD_RANGE],
      ['past the source\'s end', () => direct(0, 12, 5), KERNEL_BAD_RANGE],
      ['a destination start whose range wraps', () => direct(0x7fffffff, 0, 2), KERNEL_BAD_RANGE],
      ['a source start whose range wraps', () => direct(0, 0x7fffffff, 2), KERNEL_BAD_RANGE],
      ['bytes past the byte[]\'s end', () => m.pixelsDirect(target, 0, row, 10, 55, ARGB, PIXELS_BYTES), KERNEL_BAD_RANGE],
      ['a negative mask', () => indexed(0, 0, 1, -1), KERNEL_BAD_RANGE],
      ['a mask of the table\'s length', () => indexed(0, 0, 1, 16), KERNEL_BAD_RANGE],
      ['the largest mask', () => indexed(0, 0, 1, 0x7fffffff), KERNEL_BAD_RANGE],
      ['the most negative mask', () => indexed(0, 0, 1, -0x80000000), KERNEL_BAD_RANGE],
      ['the largest indexed count', () => indexed(0, 0, 0x7fffffff), KERNEL_BAD_RANGE],
      ['a kind of 0', () => m.pngRow(0, row, 0, target, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['16-bit RGBA', () => m.pngRow(134, row, 0, target, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['16-bit RGB', () => m.pngRow(130, row, 0, target, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['grey and alpha', () => m.pngRow(68, row, 0, target, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['a kind with a high bit', () => m.pngRow(PNG_ROW_RGBA | 0x100, row, 0, target, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['the kind before the arrays', () => m.pngRow(16, 0, 0, 0, 0, 1, 1, 0), KERNEL_BAD_ARGUMENT],
      ['a negative sample start', () => rgb(-1, 0, 1, 1), KERNEL_BAD_RANGE],
      ['a negative pixel count', () => rgb(0, 0, 1, -1), KERNEL_BAD_RANGE],
      ['the most negative pixel count', () => rgb(0, 0, 1, -0x80000000), KERNEL_BAD_RANGE],
      ['samples past the row\'s end', () => rgb(2, 0, 1, 21), KERNEL_BAD_RANGE],
      ['the largest pixel count', () => rgb(0, 0, 0, 0x7fffffff), KERNEL_BAD_RANGE],
      ['a sample start whose range wraps', () => rgb(0x7fffffff, 0, 1, 1), KERNEL_BAD_RANGE],
      ['RGBA samples past the row\'s end', () => m.pngRow(PNG_ROW_RGBA, row, 1, target, 0, 1, 16, 0), KERNEL_BAD_RANGE],
      ['a first pixel before the output', () => rgb(0, -1, 1, 1), KERNEL_BAD_RANGE],
      ['a first pixel past the output', () => rgb(0, 64, 1, 1), KERNEL_BAD_RANGE],
      ['a last pixel past the output', () => rgb(0, 0, 4, 17), KERNEL_BAD_RANGE],
      ['a last pixel before the output, stepping back', () => rgb(0, 10, -1, 12), KERNEL_BAD_RANGE],
      ['a column step whose product wraps', () => rgb(0, 0, 0x7fffffff, 2), KERNEL_BAD_RANGE],
      ['the most negative column step', () => rgb(0, 63, -0x80000000, 2), KERNEL_BAD_RANGE],
      ['a column step of 2^30 over five pixels', () => rgb(0, 0, 0x40000000, 5), KERNEL_BAD_RANGE],
      ['a byte row\'s last pixel past its output', () => m.pngRow(PNG_ROW_BYTES, row, 0, outBytes, 0, 2, 33, 0), KERNEL_BAD_RANGE],
    );
    const area = (): number[] => Array.from(U32.subarray(HEAP_RESULT >>> 2, (HEAP_RESULT + RESULT_BYTES) >>> 2));
    for (let i = 0; i < RESULT_BYTES / 4; i++) U32[(HEAP_RESULT >>> 2) + i] = 0x5a5a5a5a ^ i;
    const sentinel = area();
    const before = blockHash();
    const arena = Uint8Array.from(U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES));
    for (const [what, call, code] of calls) {
      const t0 = performance.now();
      expect(call(), what).toBe(code);
      // a refusal is decided from the first and last pixels, never by walking them
      expect(performance.now() - t0, `${what}: time`).toBeLessThan(50);
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    expect(blockHash()).toBe(before);
    expect(Buffer.compare(arena, U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES))).toBe(0);
    resetKernelCounts();
    expect(kernelPixelsDirect(m, target, 0, floats, 0, 1, ARGB, false)).toBe(false);
    expect(kernelPixelsIndexed(m, target, 0, pixels, 0, 1, table, 16, false)).toBe(false);
    expect(kernelPngRow(m, PNG_ROW_RGB, booleans, 0, target, 0, 1, 1, 0)).toBe(false);
    expect(kernelCounts().refused.pixels).toBe(2);
    expect(kernelCounts().refused.pngRow).toBe(1);
    expect(kernelCounts().handled.pixels + kernelCounts().handled.pngRow).toBe(0);
    // the edges allowed: nothing to convert, a range ending at the end, a last pixel stepping back to 0
    expect(direct(64, 16, 0)).toBe(KERNEL_OK);
    expect(indexed(48, 0, 16, 15)).toBe(KERNEL_OK);
    expect(rgb(0, 10, -1, 11)).toBe(KERNEL_OK);
    expect(rgb(64, 64, 1, 0)).toBe(KERNEL_OK);
    expect(m.pngRow(PNG_ROW_BYTES, row, 63, outBytes, 63, 1, 1, 0)).toBe(KERNEL_OK);
    expect(area()).toEqual(sentinel);
  });
});

/** What inflating a whole stream came to: the output, the input consumed, the last Adler-32 and how it ended. */
interface Inflated {
  out: number[];
  consumed: number;
  adler: number;
  end: 'finished' | 'dictionary' | 'stalled' | 'error';
  message: string | null;
}

/** Input fed `inChunk` bytes at a time (as Java's setInput), output asked `outChunk` bytes at a time (0: all of it). */
interface Feed {
  readonly inChunk: number;
  readonly outChunk: number;
}

const WHOLE = 0;

/**
 * The input and output byte[] the inflate tests use, made once and kept: the heap's allocator does not join free spans,
 * so arrays of many sizes made and freed by the thousand would leave it no span long enough.
 */
const BUFFER_BYTES = 256 * 1024;
const buffers: { input: JArray; output: JArray } = { input: 0 as JArray, output: 0 as JArray };

/**
 * Inflates `data` as java.util.zip.Inflater's callers do, through the C stream `s`: a new piece of input (inChunk bytes,
 * or all) whenever the last is used up, and an inflate call after each, until the stream ends, asks for a dictionary,
 * fails, or wants input there is no more of.
 */
function inflateC(s: NativeStream, data: Uint8Array, f: Feed, expectSize: number): Inflated {
  const inArr = buffers.input;
  const outArr = buffers.output;
  bytes(inArr).set(data);
  const outLen = Math.min(f.outChunk === WHOLE ? Math.max(expectSize, 1) + 64 : f.outChunk, BUFFER_BYTES);
  const r: Inflated = { out: [], consumed: 0, adler: 1, end: 'stalled', message: null };
  let pos = 0;
  let off = 0;
  let avail = 0;
  for (let calls = 0; ; calls++) {
    if (calls > 4_000_000) throw new Error('inflate made no progress');
    if (avail === 0) {
      const n = f.inChunk === WHOLE ? data.length - pos : Math.min(f.inChunk, data.length - pos);
      off = pos;
      avail = n;
      pos += n;
    }
    const a = streamInflate(s, inArr, off, avail, outArr, 0, outLen);
    expect(a.code).toBe(KERNEL_OK);
    // a corrupt stream's call throws in Java: what it wrote is not handed on
    if (a.zlib === -3) {
      r.end = 'error';
      r.message = a.message;
      return r;
    }
    r.consumed += a.consumed;
    off += a.consumed;
    avail -= a.consumed;
    for (let i = 0; i < a.written; i++) r.out.push(bytes(outArr)[i]! & 0xff);
    // never Z_STREAM_ERROR or Z_MEM_ERROR
    expect([0, 1, 2, -5]).toContain(a.zlib);
    r.adler = a.adler;
    if (a.zlib === 1) {
      r.end = 'finished';
      return r;
    }
    if (a.zlib === 2) {
      r.end = 'dictionary';
      return r;
    }
    if (a.written === 0 && avail === 0 && pos >= data.length) return r;
  }
}

/** The same through zip.ts's TypeScript inflater, as the Inflater natives drive it without the C module. */
function inflateTs(nowrap: boolean, data: Uint8Array, f: Feed, expectSize: number): Inflated {
  const z = new ZInflater(nowrap);
  const outLen = f.outChunk === WHOLE ? Math.max(expectSize, 1) + 64 : f.outChunk;
  const out = new Uint8Array(outLen);
  const r: Inflated = { out: [], consumed: 0, adler: 1, end: 'stalled', message: null };
  let pos = 0;
  let fed = 0;
  let avail = 0;
  for (let calls = 0; ; calls++) {
    if (calls > 4_000_000) throw new Error('inflate made no progress');
    if (avail === 0) {
      const n = f.inChunk === WHOLE ? data.length - pos : Math.min(f.inChunk, data.length - pos);
      z.give(data.slice(pos, pos + n));
      pos += n;
      fed += n;
    }
    let n: number;
    try {
      n = z.inflate(out, 0, outLen);
    } catch (e) {
      if (!(e instanceof DataFormat)) throw e;
      r.end = 'error';
      r.message = e.message;
      r.consumed = fed - z.remaining;
      return r;
    }
    avail = z.remaining;
    r.consumed = fed - avail;
    for (let i = 0; i < n; i++) r.out.push(out[i]!);
    r.adler = z.adler;
    if (z.finished) {
      r.end = 'finished';
      return r;
    }
    if (z.needDict) {
      r.end = 'dictionary';
      return r;
    }
    if (n === 0 && avail === 0 && pos >= data.length) return r;
  }
}

/** Seeded inputs of each kind the brief names: text, class files from the committed jars, noise and long runs. */
function samples(size: number, seed: number): { readonly name: string; readonly data: Uint8Array }[] {
  const r = rng(seed);
  const words = ['lantern', 'road', 'starfall', 'wanderer', 'the', 'of', 'a', 'menu', 'chapter', 'title', 'and', 'disc', '\n', 'playlist', 'audio'];
  let text = '';
  while (text.length < size) text += words[r(words.length)]! + (r(9) === 0 ? '.\n' : ' ');
  const rt = ZipArchive.open(BOOT[2]!);
  const classes: number[] = [];
  const names = rt.list.filter((e) => e.name.endsWith('.class')).map((e) => e.name);
  while (classes.length < size) classes.push(...rt.read(names[r(names.length)]!)!);
  const runs: number[] = [];
  while (runs.length < size) {
    const b = r(256);
    for (let n = 1 + r(3000); n > 0; n--) runs.push(b);
  }
  return [
    { name: 'text', data: new TextEncoder().encode(text).subarray(0, size) },
    { name: 'class files', data: Uint8Array.from(classes.slice(0, size)) },
    { name: 'noise', data: randomBytes(r, Math.min(size, 3000)) },
    { name: 'runs', data: Uint8Array.from(runs.slice(0, size)) },
  ];
}

function compress(data: Uint8Array, level: number, nowrap: boolean): Uint8Array {
  const b = nowrap ? deflateRawSync(data, { level }) : deflateSync(data, { level });
  return new Uint8Array(b.buffer, b.byteOffset, b.length);
}

/** Bits written as deflate writes them: values from their low bit, Huffman codes from their high bit. */
class BitWriter {
  private readonly out: number[] = [];
  private bit = 0;

  bits(value: number, n: number): this {
    for (let i = 0; i < n; i++) this.push((value >>> i) & 1);
    return this;
  }

  code(code: number, n: number): this {
    for (let i = n - 1; i >= 0; i--) this.push((code >>> i) & 1);
    return this;
  }

  bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }

  private push(b: number): void {
    if (this.bit === 0) this.out.push(0);
    this.out[this.out.length - 1]! |= b << this.bit;
    this.bit = (this.bit + 1) & 7;
  }
}

/** The order deflate sends the code-length code's lengths in. */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * A raw dynamic block (final) with HLIT, HDIST, the code-length code's lengths `cl` (by symbol) and the lengths of the
 * literal/length and distance codes sent with code-length symbols 0 and 1 only (each of length 1, so sym 0 is bit 0
 * and sym 1 bit 1), then `tail`.
 */
function dynamicBlock(nlen: number, ndist: number, lengths: readonly number[], tail: (w: BitWriter) => void): Uint8Array {
  const w = new BitWriter().bits(1, 1).bits(2, 2).bits(nlen - 257, 5).bits(ndist - 1, 5);
  const cl = new Array<number>(19).fill(0);
  cl[0] = 1;
  cl[1] = 1;
  // code-length lengths up to symbol 1's place in the order
  const hclen = CL_ORDER.indexOf(1) + 1;
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.bits(cl[CL_ORDER[i]!]!, 3);
  for (const l of lengths) w.code(l, 1);
  tail(w);
  w.bits(0, 16);
  return w.bytes();
}

/** Literal/length then distance lengths: `ones` (indices) of length 1 among `nlen`, and `dists` likewise among `ndist`. */
function lengthsOf(nlen: number, ones: readonly number[], ndist: number, dists: readonly number[]): number[] {
  const l = new Array<number>(nlen + ndist).fill(0);
  for (const i of ones) l[i] = 1;
  for (const i of dists) l[nlen + i] = 1;
  return l;
}

/** Streams made to end in each of zlib's messages: [the message, raw, the stream]. */
const TARGETED: readonly (readonly [string, boolean, Uint8Array])[] = (() => {
  const list: [string, boolean, Uint8Array][] = [];
  const good = compress(new TextEncoder().encode('lantern road '.repeat(50)), 6, false);
  list.push(['incorrect header check', false, Uint8Array.of(0x78, 0x9d, 0x03, 0x00)]);
  // CM 7, a right check
  list.push(['unknown compression method', false, Uint8Array.of(0x77, 0x09, 0x03, 0x00)]);
  // CINFO 8 (a 64 KiB window), a right check
  list.push(['invalid window size', false, Uint8Array.of(0x88, 0x1c, 0x03, 0x00)]);
  list.push(['invalid block type', true, Uint8Array.of(0x07, 0x00)]);
  list.push(['invalid stored block lengths', true, Uint8Array.of(0x01, 0x01, 0x00, 0x01, 0x00, 0x41)]);
  // HLIT 30: 287 literal/length codes
  list.push(['too many length or distance symbols', true, new BitWriter().bits(1, 1).bits(2, 2).bits(30, 5).bits(0, 5).bits(0, 4).bits(0, 16).bytes()]);
  // a code-length code of one length-1 symbol: incomplete
  list.push(['invalid code lengths set', true, new BitWriter().bits(1, 1).bits(2, 2).bits(0, 5).bits(0, 5).bits(0, 4).bits(1, 3).bits(0, 9).bits(0, 16).bytes()]);
  // code-length symbols 0 (bit 0) and 16 (bit 1): a repeat first
  list.push(['invalid bit length repeat', true, new BitWriter().bits(1, 1).bits(2, 2).bits(0, 5).bits(0, 5).bits(0, 4).bits(1, 3).bits(0, 3).bits(0, 3).bits(1, 3).code(1, 1).bits(0, 2).bits(0, 16).bytes()]);
  list.push(['invalid code -- missing end-of-block', true, dynamicBlock(257, 1, lengthsOf(257, [0, 1], 1, [0]), () => {})]);
  list.push(['invalid literal/lengths set', true, dynamicBlock(257, 1, lengthsOf(257, [0, 1, 256], 1, [0]), () => {})]);
  list.push(['invalid distances set', true, dynamicBlock(257, 3, lengthsOf(257, [0, 256], 3, [0, 1, 2]), () => {})]);
  // one literal/length code (end-of-block, bit 0), allowed incomplete: bit 1 names nothing
  list.push(['invalid literal/length code', true, dynamicBlock(257, 1, lengthsOf(257, [256], 1, [0]), (w) => w.code(1, 1))]);
  // end-of-block and length 3 (bit 1), one distance code (bit 0): bit 1 names none
  list.push(['invalid distance code', true, dynamicBlock(258, 1, lengthsOf(258, [256, 257], 1, [0]), (w) => w.code(1, 1).code(1, 1))]);
  // a fixed block whose first symbol is a match (length 3: 0000001, distance 1: 00000) with nothing before it
  list.push(['invalid distance too far back', true, new BitWriter().bits(1, 1).bits(1, 2).code(1, 7).code(0, 5).bits(0, 16).bytes()]);
  const bad = good.slice();
  bad[bad.length - 1] = bad[bad.length - 1]! ^ 0x40;
  list.push(['incorrect data check', false, bad]);
  return list;
})();

// before the WebAssembly streams' tests, which must find every slot's handle still theirs
describe('streams on a native host', () => {
  it('ask for a collection when STREAMS_COLLECT_AT more are open than just after the last collection', () => {
    const ok = (): number => KERNEL_OK;
    const host: NativeModule = { ...m, hostStreams: true, inflateOpen: ok, inflate: ok, inflateReset: ok, inflateClose: ok };
    const owner = {};
    const hostJvm = { module: host, owner, threads: jvm.threads, loader: jvm.loader } as unknown as Jvm;
    jvm.collect();
    // what is open already: the class path's stream, once a test has loaded a class from the jars
    const base = openStreamCount();
    const open: NativeStream[] = [];
    const more = (n: number): void => {
      for (let k = 0; k < n; k++) open.push(openStream(hostJvm, false)!);
    };
    more(STREAMS_COLLECT_AT);
    expect(collectDue()).toBe(false);
    more(1);
    expect(collectDue()).toBe(true);
    // asked once: more opens before the collection ask nothing new, and the collection clears it
    more(10);
    jvm.collect();
    expect(collectDue()).toBe(false);
    // the count starts again from what is still open after the collection
    for (const s of open.splice(0, 100)) closeStream(s);
    jvm.collect();
    const still = openStreamCount();
    expect(still).toBe(base + STREAMS_COLLECT_AT + 11 - 100);
    more(STREAMS_COLLECT_AT);
    expect(collectDue()).toBe(false);
    more(1);
    expect(collectDue()).toBe(true);
    expect(openStreamCount()).toBe(still + STREAMS_COLLECT_AT + 1);
    closeStreamsOf(owner);
    jvm.collect();
    expect(openStreamCount()).toBe(base);
    expect(collectDue()).toBe(false);
  });

  it('the class path\'s stream is part of the count the opens are measured from: its open never makes the streams ask for a collection', () => {
    const ok = (): number => KERNEL_OK;
    const host: NativeModule = { ...m, hostStreams: true, inflateOpen: ok, inflate: ok, inflateReset: ok, inflateClose: ok };
    const owner = {};
    const hostJvm = { module: host, owner, threads: jvm.threads, loader: jvm.loader, pinned: new Set() } as unknown as Jvm;
    jvm.collect();
    const base = openStreamCount();
    // the first read sets the stream up (the fake host's answers are no inflate's: the read itself is refused)
    const archive = ZipArchive.open(BOOT[0]!);
    const e = archive.list.find((x) => x.method === 8)!;
    jarInflater(hostJvm).inflate(archive.raw(e), e.size);
    expect(jarStream(hostJvm)).not.toBeNull();
    expect(openStreamCount()).toBe(base + 1);
    for (let k = 0; k < STREAMS_COLLECT_AT; k++) openStream(hostJvm, false);
    expect(collectDue()).toBe(false);
    openStream(hostJvm, false);
    expect(collectDue()).toBe(true);
    closeStreamsOf(owner);
    expect(jarStream(hostJvm)).toBeNull();
    jvm.collect();
    expect(openStreamCount()).toBe(base);
  });

  it('handles a host gave back past the arena\'s slots are never offered to a WebAssembly stream', () => {
    const ok = (): number => KERNEL_OK;
    const host: NativeModule = { ...m, hostStreams: true, inflateOpen: ok, inflate: ok, inflateReset: ok, inflateClose: ok };
    const hostJvm = { module: host, owner: {}, threads: jvm.threads, loader: jvm.loader } as unknown as Jvm;
    jvm.collect();
    // the arena's slots not yet taken: all of them but the class path's stream's, once a test has loaded a class
    const base = openStreamCount();
    const free = STREAM_SLOTS - base;
    const hs: NativeStream[] = [];
    for (let k = 0; k < 100; k++) hs.push(openStream(hostJvm, false)!);
    for (const s of hs) closeStream(s);
    resetKernelCounts();
    const open: NativeStream[] = [];
    for (let k = 0; k < free; k++) {
      const s = openStream(jvm, k % 2 === 0);
      expect(s, `stream ${k + 1}`).not.toBeNull();
      expect(s!.handle).toBeLessThanOrEqual(STREAM_SLOTS);
      open.push(s!);
    }
    expect(kernelCounts()).toMatchObject({ handled: { inflateOpen: free }, refused: { inflateOpen: 0 } });
    for (const s of open) closeStream(s);
    // and the host's handles are still there for a host
    const back = openStream(hostJvm, false);
    expect(back).not.toBeNull();
    closeStream(back!);
    jvm.collect();
    expect(openStreamCount()).toBe(base);
  });
});

describe('inflate streams', () => {
  beforeAll(() => {
    const kept = keepAlive(jvm);
    buffers.input = kept.keep(jvm.heap.newArray(byteClass, BUFFER_BYTES));
    buffers.output = kept.keep(jvm.heap.newArray(byteClass, BUFFER_BYTES));
  });
  beforeEach(() => void jvm.collect());

  const FEEDS: Feed[] = [];
  for (const inChunk of [1, 2, 3, 7, 64, 899, 8192, WHOLE]) for (const outChunk of [1, 899, 8192, WHOLE]) FEEDS.push({ inChunk, outChunk });

  it('C inflates good streams as the TypeScript inflater does, for every level, wrap and piece size', () => {
    resetKernelCounts();
    const open0 = openStreamCount();
    let runs = 0;
    for (const { name, data } of samples(6000, 0x1f1a7e)) {
      for (let level = 0; level <= 9; level++) {
        for (const nowrap of [false, true]) {
          const z = compress(data, level, nowrap);
          for (const f of FEEDS) {
            jvm.collect();
            const s = openStream(jvm, nowrap)!;
            expect(s).not.toBeNull();
            const c = inflateC(s, z, f, data.length);
            closeStream(s);
            const t = inflateTs(nowrap, z, f, data.length);
            const what = `${name}, level ${level}, ${nowrap ? 'raw' : 'wrapped'}, in ${f.inChunk}, out ${f.outChunk}`;
            expect(c.end, what).toBe('finished');
            expect(c.consumed, what).toBe(z.length);
            expect(Buffer.from(c.out).equals(Buffer.from(data)), what).toBe(true);
            expect(c.adler, what).toBe(nowrap ? 1 : adler32(data));
            expect({ ...c, out: c.out.length }, what).toEqual({ ...t, out: t.out.length });
            expect(Buffer.from(c.out).equals(Buffer.from(t.out)), what).toBe(true);
            runs++;
          }
        }
      }
    }
    expect(openStreamCount()).toBe(open0);
    expect(kernelCounts().handled.inflate).toBeGreaterThan(runs);
    expect(kernelCounts().refused.inflate).toBe(0);
  }, 600_000);

  it('a window past 32 KiB, and a raw stream\'s Adler-32 of 1 throughout', () => {
    for (const { name, data } of samples(100_000, 0xb16)) {
      for (const level of [1, 6, 9]) {
        for (const nowrap of [false, true]) {
          const z = compress(data, level, nowrap);
          for (const f of [{ inChunk: 899, outChunk: 8192 }, { inChunk: 7, outChunk: 899 }, { inChunk: WHOLE, outChunk: WHOLE }]) {
            const s = openStream(jvm, nowrap)!;
            const inArr = buffers.input;
            bytes(inArr).set(z);
            const outArr = buffers.output;
            const outLen = f.outChunk === WHOLE ? data.length + 64 : f.outChunk;
            const got: number[] = [];
            let off = 0;
            let ended = false;
            while (!ended) {
              const n = f.inChunk === WHOLE ? z.length - off : Math.min(f.inChunk, z.length - off);
              const a = streamInflate(s, inArr, off, n, outArr, 0, outLen);
              expect(a.code).toBe(KERNEL_OK);
              if (nowrap) expect(a.adler).toBe(1);
              off += a.consumed;
              for (let i = 0; i < a.written; i++) got.push(bytes(outArr)[i]! & 0xff);
              ended = a.zlib === 1;
              expect([0, 1, -5]).toContain(a.zlib);
            }
            closeStream(s);
            expect(Buffer.from(got).equals(Buffer.from(data)), `${name} ${level} ${nowrap}`).toBe(true);
            expect(off).toBe(z.length);
          }
        }
      }
    }
  }, 120_000);

  it('a header asking for a preset dictionary: Z_NEED_DICT, two bytes consumed, Adler-32 1, and again on the next call', () => {
    // 0x78 0xbb: FDICT set, a valid header check; then a DICTID and a body
    const head = [0x78, 0xbb, 0x12, 0x34, 0x56, 0x78, 0x03, 0x00];
    expect(((head[0]! << 8) | head[1]!) % 31).toBe(0);
    for (const f of [{ inChunk: 1, outChunk: 64 }, { inChunk: WHOLE, outChunk: 64 }]) {
      const s = openStream(jvm, false)!;
      const inArr = byteArray(head);
      const outArr = jvm.heap.newArray(byteClass, 64);
      let off = 0;
      let a = streamInflate(s, inArr, 0, f.inChunk === WHOLE ? head.length : 1, outArr, 0, 64);
      off += a.consumed;
      if (f.inChunk === 1) {
        expect([a.zlib, a.consumed]).toEqual([-5, 1]);
        a = streamInflate(s, inArr, off, 1, outArr, 0, 64);
        off += a.consumed;
        expect(a.consumed).toBe(1);
      } else expect(a.consumed).toBe(2);
      expect([a.code, a.zlib, a.written, a.adler]).toEqual([KERNEL_OK, 2, 0, 1]);
      expect(off).toBe(2);
      a = streamInflate(s, inArr, off, head.length - off, outArr, 0, 64);
      expect([a.code, a.zlib, a.consumed, a.written, a.adler]).toEqual([KERNEL_OK, 2, 0, 0, 1]);
      closeStream(s);
      const t = inflateTs(false, Uint8Array.from(head), f, 0);
      expect([t.end, t.consumed, t.out.length, t.adler]).toEqual(['dictionary', 2, 0, 1]);
      // the TypeScript inflater too goes on asking, consuming nothing
      const z = new ZInflater(false);
      z.give(Uint8Array.from(head));
      expect(z.inflate(new Uint8Array(64), 0, 64)).toBe(0);
      expect([z.needDict, z.remaining]).toEqual([true, head.length - 2]);
      expect(z.inflate(new Uint8Array(64), 0, 64)).toBe(0);
      expect(z.remaining).toBe(head.length - 2);
    }
  });

  it('truncated streams never finish, in either inflater', () => {
    const r = rng(0x7c);
    for (const { data } of samples(5000, 0x7c)) {
      for (const nowrap of [false, true]) {
        const z = compress(data, 6, nowrap);
        for (let k = 0; k < 40; k++) {
          const cut = z.subarray(0, r(z.length));
          const f = { inChunk: [1, 7, 899, WHOLE][r(4)]!, outChunk: WHOLE };
          jvm.collect();
          const s = openStream(jvm, nowrap)!;
          const c = inflateC(s, cut, f, data.length);
          closeStream(s);
          const t = inflateTs(nowrap, cut, f, data.length);
          expect(c.end).not.toBe('finished');
          expect(t.end).not.toBe('finished');
          expect({ ...c, out: c.out.length }).toEqual({ ...t, out: t.out.length });
        }
      }
    }
  }, 120_000);

  it('a seeded corrupt corpus ends as the TypeScript inflater ends it: the same bytes, then the same message, or the same clean end', () => {
    const messages = new Map<string, number>();
    for (const seed of [1, 2, 3, 4]) {
      const r = rng(0xc0 + seed);
      const streams: { data: Uint8Array; z: Uint8Array; nowrap: boolean }[] = [];
      for (const { data } of samples(2500, 0xc0de + seed)) {
        for (const level of [0, 1, 6, 9]) for (const nowrap of [false, true]) streams.push({ data, z: compress(data, level, nowrap), nowrap });
      }
      for (let k = 0; k < 2000; k++) {
        const { data, z, nowrap } = streams[r(streams.length)]!;
        const bad = z.slice();
        const kind = r(3);
        if (kind === 0) for (let n = 1 + r(3); n > 0; n--) { const i = r(bad.length); bad[i] = bad[i]! ^ (1 << r(8)); }
        else if (kind === 1) for (let n = 1 + r(3); n > 0; n--) bad[r(bad.length)] = r(256);
        const input = kind === 2 ? bad.subarray(0, r(bad.length)) : bad;
        // output asked for whole, and in pieces: the TypeScript inflater decodes ahead of what it hands out (up to its
        // 64 KiB ring), so with pieces it can meet the corruption a call or more before zlib does
        const f = { inChunk: [1, 3, 64, 899, WHOLE][r(5)]!, outChunk: r(4) === 0 ? 899 : WHOLE };
        jvm.collect();
        const s = openStream(jvm, nowrap)!;
        const c = inflateC(s, input, f, data.length + 70_000);
        closeStream(s);
        const t = inflateTs(nowrap, input, f, data.length + 70_000);
        const what = `seed ${seed}, case ${k} (${['bit flips', 'substitutions', 'truncation'][kind]}, ${nowrap ? 'raw' : 'wrapped'}, in ${f.inChunk}, out ${f.outChunk})`;
        expect(c.end, what).toBe(t.end);
        expect(c.message, what).toBe(t.message);
        if (f.outChunk === WHOLE || c.end !== 'error') {
          expect(c.out.length, what).toBe(t.out.length);
          expect(Buffer.from(c.out).equals(Buffer.from(t.out)), what).toBe(true);
        } else {
          const n = Math.min(c.out.length, t.out.length);
          expect(Buffer.from(c.out.slice(0, n)).equals(Buffer.from(t.out.slice(0, n))), what).toBe(true);
        }
        if (c.end !== 'error') expect([c.consumed, c.adler], what).toEqual([t.consumed, t.adler]);
        if (c.message !== null) {
          expect(INFLATE_MESSAGES).toContain(c.message);
          messages.set(c.message, (messages.get(c.message) ?? 0) + 1);
        }
      }
    }
    // streams made to end in each of zlib's messages, through the same comparison
    for (const [name, nowrap, z] of TARGETED) {
      for (const inChunk of [1, 7, WHOLE]) {
        const s = openStream(jvm, nowrap)!;
        const c = inflateC(s, z, { inChunk, outChunk: WHOLE }, 70_000);
        closeStream(s);
        const t = inflateTs(nowrap, z, { inChunk, outChunk: WHOLE }, 70_000);
        const what = `the stream made for "${name}", in ${inChunk}`;
        expect([c.end, c.message], what).toEqual(['error', name]);
        expect([t.end, t.message, t.out.length], what).toEqual(['error', name, c.out.length]);
        messages.set(name, (messages.get(name) ?? 0) + 1);
      }
    }
    // every one of zlib's messages, each by name
    for (const name of INFLATE_MESSAGES.slice(1)) expect(messages.get(name) ?? 0, name).toBeGreaterThan(0);
    expect(messages.size).toBe(INFLATE_MESSAGES.length - 1);
  }, 600_000);

  it('a thousand resets of one stream, mid-stream and after its end, beside a stream of the other wrap: each whole, never out of memory', () => {
    const data = samples(20_000, 0x5e7)[0]!.data;
    const zw = compress(data, 6, false);
    const zr = compress(data, 9, true);
    const wrapped = openStream(jvm, false)!;
    const raw = openStream(jvm, true)!;
    const inW = byteArray(zw);
    const inR = byteArray(zr);
    const out = jvm.heap.newArray(byteClass, data.length + 64);
    const run = (s: NativeStream, inArr: JArray, z: Uint8Array, upTo: number): { got: Uint8Array; end: boolean } => {
      let off = 0;
      let written = 0;
      let end = false;
      while (off < upTo && !end) {
        const a = streamInflate(s, inArr, off, Math.min(899, upTo - off), out, written, data.length + 64 - written);
        expect(a.code).toBe(KERNEL_OK);
        expect(a.zlib).not.toBe(-4);
        expect([0, 1, -5]).toContain(a.zlib);
        off += a.consumed;
        written += a.written;
        end = a.zlib === 1;
      }
      return { got: Uint8Array.from(bytes(out).subarray(0, written)), end };
    };
    const r = rng(0x1000);
    for (let i = 0; i < 1000; i++) {
      const s = i % 2 === 0 ? wrapped : raw;
      const [arr, z] = s === wrapped ? [inW, zw] : [inR, zr];
      const whole = r(3) !== 0;
      const res = run(s, arr, z, whole ? z.length : r(z.length));
      if (whole) {
        expect(res.end, `reset ${i}`).toBe(true);
        expect(Buffer.from(res.got).equals(Buffer.from(data)), `reset ${i}`).toBe(true);
      }
      streamReset(s);
    }
    closeStream(wrapped);
    closeStream(raw);
  }, 120_000);

  it('forged handles, windows and ranges are refused with the block, the arena and the result area as they were', () => {
    const data = samples(2000, 9)[0]!.data;
    const z = compress(data, 6, false);
    const inArr = byteArray(z);
    const out = jvm.heap.newArray(byteClass, 4096);
    const ints = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 16);
    const booleans = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('Z')), 64);
    const holder = byteArray(new Uint8Array(512));
    const forged = (holder + 16 + 64) >>> 0;
    I32[forged >>> 2] = byteClass.classId;
    I32[(forged >>> 2) + 3] = 32;
    const s = openStream(jvm, false)!;
    const closed = openStream(jvm, false)!;
    const closedHandle = closed.handle;
    closeStream(closed);
    const short = jvm.heap.newArray(byteClass, INFLATE_WINDOW_BYTES - 1);
    const right = jvm.heap.newArray(byteClass, INFLATE_WINDOW_BYTES);
    const longer = jvm.heap.newArray(byteClass, INFLATE_WINDOW_BYTES + 1);
    const top = U32[HEAP_TOP >>> 2]!;
    const slots = U32[HEAP_STREAM_SLOTS >>> 2]!;
    expect(slots).toBe(STREAM_SLOTS);

    const before = blockHash();
    const arena = Uint8Array.from(U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES));
    const area = (): number[] => Array.from(U32.subarray(HEAP_RESULT >>> 2, (HEAP_RESULT + RESULT_BYTES) >>> 2));
    for (let i = 0; i < RESULT_BYTES / 4; i++) U32[(HEAP_RESULT >>> 2) + i] = 0xa5a5a5a5 ^ i;
    const sentinel = area();
    const h = s.handle;
    const calls: readonly (readonly [what: string, call: () => number, code: number])[] = [
      ['handle 0', () => m.inflate(0, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['a handle past the slots', () => m.inflate(slots + 1, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['handle STREAMS_MAX', () => m.inflate(STREAMS_MAX, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['handle -1', () => m.inflate(-1, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['a closed handle', () => m.inflate(closedHandle, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['reset of a closed handle', () => m.inflateReset(closedHandle), KERNEL_BAD_STREAM],
      ['close of handle 0', () => m.inflateClose(0), KERNEL_BAD_STREAM],
      ['close of a handle past the slots', () => m.inflateClose(slots + 1), KERNEL_BAD_STREAM],
      ['close of a closed handle', () => m.inflateClose(closedHandle), KERNEL_BAD_STREAM],
      ['open over an open handle', () => m.inflateOpen(h, right, 0), KERNEL_BAD_STREAM],
      ['open with a window one byte short', () => m.inflateOpen(closedHandle, short, 0), KERNEL_BAD_STREAM],
      ['open with a window one byte long', () => m.inflateOpen(closedHandle, longer, 0), KERNEL_BAD_STREAM],
      ['open with an int[] window', () => m.inflateOpen(closedHandle, ints, 0), KERNEL_BAD_STREAM],
      ['open with a forged window', () => m.inflateOpen(closedHandle, forged, 0), KERNEL_BAD_STREAM],
      ['open with no window', () => m.inflateOpen(closedHandle, 0, 0), KERNEL_BAD_STREAM],
      ['open with a window in the arena', () => m.inflateOpen(closedHandle, STREAM_ARENA + 64, 0), KERNEL_BAD_STREAM],
      ['open with nowrap 2', () => m.inflateOpen(closedHandle, right, 2), KERNEL_BAD_ARGUMENT],
      ['open of handle 0', () => m.inflateOpen(0, right, 0), KERNEL_BAD_STREAM],
      ['open of a handle past the slots', () => m.inflateOpen(slots + 1, right, 0), KERNEL_BAD_STREAM],
      ['open of handle STREAMS_MAX', () => m.inflateOpen(STREAMS_MAX, right, 0), KERNEL_BAD_STREAM],
      ['no input array with a length', () => m.inflate(h, 0, 0, 1, out, 0, 100), KERNEL_BAD_ARRAY],
    ];
    const arrays: readonly (readonly [what: string, arr: number, off: number, len: number, code: number])[] = [
      ['a forged header inside a byte[]', forged, 0, 1, KERNEL_BAD_ARRAY],
      ['the top', top, 0, 1, KERNEL_BAD_ARRAY],
      ['misaligned', inArr + 1, 0, 1, KERNEL_BAD_ARRAY],
      ['the middle of an array', inArr + 8, 0, 1, KERNEL_BAD_ARRAY],
      ['the header', 64, 0, 1, KERNEL_BAD_ARRAY],
      ['an int[]', ints, 0, 1, KERNEL_BAD_ARRAY],
      ['a boolean[]', booleans, 0, 1, KERNEL_BAD_ARRAY],
      ['the stream\'s window', s.window, 0, 1, KERNEL_OK],
      ['off 0x7fffffff, len 2', inArr, 0x7fffffff, 2, KERNEL_BAD_RANGE],
      ['a negative length', inArr, 0, -1, KERNEL_BAD_RANGE],
      ['a negative offset', inArr, -1, 1, KERNEL_BAD_RANGE],
      ['past the end', inArr, z.length - 2, 3, KERNEL_BAD_RANGE],
    ];
    for (const [what, call, code] of calls) {
      expect(call(), what).toBe(code);
      expect(blockHash(), `the block after ${what}`).toBe(before);
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    for (const [what, arr, off, len, code] of arrays) {
      if (code === KERNEL_OK) continue;
      expect(m.inflate(h, arr, off, len, out, 0, 100), `input: ${what}`).toBe(code);
      expect(m.inflate(h, inArr, 0, 10, arr, off, len), `output: ${what}`).toBe(code);
      expect(blockHash(), `the block after ${what}`).toBe(before);
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    expect(blockHash()).toBe(before);
    expect(Buffer.compare(arena, U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES))).toBe(0);
    // the stream refused all of that is untouched: it inflates its data whole
    const c = inflateC(s, z, { inChunk: 64, outChunk: WHOLE }, data.length);
    expect([c.end, c.out.length]).toEqual(['finished', data.length]);
    closeStream(s);
  }, 120_000);

  it('no address in the arena, where zlib\'s state lives, passes any export\'s reference check', () => {
    // the arena lies below the first object, so the reference check every export and the C loop make refuses it
    const first = U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
    expect(STREAM_ARENA + STREAM_ARENA_BYTES).toBeLessThanOrEqual(first);
    const s = openStream(jvm, true)!;
    const z = compress(samples(3000, 4)[0]!.data, 6, true);
    const inArr = byteArray(z);
    const out = jvm.heap.newArray(byteClass, 8192);
    expect(streamInflate(s, inArr, 0, 100, out, 0, 8192).code).toBe(KERNEL_OK);
    const before = blockHash();
    const arena = Uint8Array.from(U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES));
    let tried = 0;
    // every 8 bytes of the first slots (each z_stream, inflate_state and code table), and slot starts throughout
    const addresses: number[] = [];
    for (let at = STREAM_ARENA; at < STREAM_ARENA + 2 * STREAM_SLOT_BYTES; at += 8) addresses.push(at);
    for (let k = 0; k < STREAM_SLOTS; k++) addresses.push(STREAM_ARENA + k * STREAM_SLOT_BYTES, STREAM_ARENA + k * STREAM_SLOT_BYTES + 16);
    for (const at of addresses) {
      tried++;
      const as = [
        m.crc32(0, at, 0, 1), m.adler32(1, at, 0, 1),
        m.inflate(s.handle, at, 0, 1, out, 0, 8192), m.inflate(s.handle, inArr, 0, 1, at, 0, 1),
      ];
      expect(as, `at ${at}`).toEqual([KERNEL_BAD_ARRAY, KERNEL_BAD_ARRAY, KERNEL_BAD_ARRAY, KERNEL_BAD_ARRAY]);
      expect(m.inflateOpen(STREAM_SLOTS, at, 0), `a window at ${at}`).toBe(KERNEL_BAD_STREAM);
    }
    expect(tried).toBeGreaterThan(1800);
    expect(blockHash()).toBe(before);
    expect(Buffer.compare(arena, U8.subarray(STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES))).toBe(0);
    closeStream(s);
  });

  it('a window array that stops being one is refused; its bytes overwritten mid-stream change only what is inflated', () => {
    const data = samples(60_000, 0x77)[1]!.data;
    const z = compress(data, 9, false);
    const IN_BYTES = 80_000;
    const inArr = jvm.heap.newArray(byteClass, IN_BYTES);
    bytes(inArr).set(z);
    const out = jvm.heap.newArray(byteClass, 70_000);
    // the window's class or length changed: refused until put back
    const s = openStream(jvm, false)!;
    expect(streamInflate(s, inArr, 0, 4000, out, 0, 70_000).code).toBe(KERNEL_OK);
    const w = s.window;
    const id = U32[w >>> 2]!;
    U32[w >>> 2] = jvm.loader.arrayOf(jvm.loader.primitive('Z')).classId;
    expect(m.inflate(s.handle, inArr, 0, 1, out, 0, 1)).toBe(KERNEL_BAD_STREAM);
    expect(m.inflateReset(s.handle)).toBe(KERNEL_BAD_STREAM);
    U32[w >>> 2] = id;
    U32[(w >>> 2) + 3] = INFLATE_WINDOW_BYTES - 8;
    expect(m.inflate(s.handle, inArr, 0, 1, out, 0, 1)).toBe(KERNEL_BAD_STREAM);
    U32[(w >>> 2) + 3] = INFLATE_WINDOW_BYTES;
    expect(m.inflate(s.handle, inArr, 0, 0, out, 0, 1)).toBe(KERNEL_OK);
    closeStream(s);

    // the window's bytes overwritten between calls, many times: the output may change or end in zlib's error, nothing more
    const r = rng(0x3d);
    let errors = 0;
    let ends = 0;
    for (let k = 0; k < 200; k++) {
      const t = openStream(jvm, k % 2 === 1)!;
      const zz = k % 2 === 1 ? compress(data, 1 + (k % 9), true) : z;
      bytes(inArr).set(zz);
      const n = zz.length;
      let off = 0;
      for (let calls = 0; calls < 10_000; calls++) {
        const outOff = r(1000);
        const outLen = 1 + r(4000);
        const lo = out + 16 + outOff;
        const snapshot = Uint8Array.from(U8.subarray(HEAP_HEADER_BYTES, U32[HEAP_TOP >>> 2]!));
        const win = U8.subarray(t.window + 16, t.window + 16 + INFLATE_WINDOW_BYTES);
        for (let i = r(64); i > 0; i--) win[r(INFLATE_WINDOW_BYTES)] = r(256);
        if (r(20) === 0) win.fill(r(256));
        const a = streamInflate(t, inArr, off, Math.min(1 + r(3000), n - off), out, outOff, outLen);
        expect(a.code).toBe(KERNEL_OK);
        expect(a.written).toBeLessThanOrEqual(outLen);
        // nothing changed outside the output range and the window (whose bytes zlib keeps writing)
        const now = U8.subarray(HEAP_HEADER_BYTES, U32[HEAP_TOP >>> 2]!);
        const ranges: [number, number][] = [[lo, lo + outLen], [t.window + 16, t.window + 16 + INFLATE_WINDOW_BYTES]].sort((x, y) => x[0] - y[0]) as [number, number][];
        let at = HEAP_HEADER_BYTES;
        for (const [a0, a1] of [...ranges, [now.length + HEAP_HEADER_BYTES, 0] as [number, number]]) {
          if (a0 > at) expect(Buffer.compare(snapshot.subarray(at - HEAP_HEADER_BYTES, a0 - HEAP_HEADER_BYTES), now.subarray(at - HEAP_HEADER_BYTES, a0 - HEAP_HEADER_BYTES)), `stream ${k}, call ${calls}`).toBe(0);
          at = Math.max(at, a1);
        }
        off += a.consumed;
        if (a.zlib === -3) {
          errors++;
          expect(INFLATE_MESSAGES).toContain(a.message);
          break;
        }
        expect([0, 1, -5]).toContain(a.zlib);
        if (a.zlib === 1) {
          ends++;
          break;
        }
        if (off >= n && a.written === 0) break;
      }
      closeStream(t);
    }
    expect(errors + ends).toBeGreaterThan(100);
  }, 300_000);

  it('the arena\'s slots are the handles: with every slot open no stream opens, and closing one frees its slot', () => {
    // the streams open now (the class path's, once a class was read from the jars, and any other test left open)
    // hold their slots: the rest are free, and this test fills only those
    const base = openStreamCount();
    const taken = jarStream(jvm)?.handle;
    const open: NativeStream[] = [];
    for (let k = 0; k < STREAM_SLOTS - base; k++) {
      const s = openStream(jvm, k % 2 === 0);
      expect(s, `stream ${k + 1}`).not.toBeNull();
      open.push(s!);
    }
    // each a slot of its own, none the class path's
    const handles = new Set(open.map((s) => s.handle));
    expect(handles.size).toBe(STREAM_SLOTS - base);
    expect([...handles].every((h) => h >= 1 && h <= STREAM_SLOTS && h !== taken)).toBe(true);
    expect(openStream(jvm, false)).toBeNull();
    const freed = open[17]!;
    closeStream(freed);
    const again = openStream(jvm, true)!;
    expect(again.handle).toBe(freed.handle);
    const data = samples(5000, 0x65)[0]!.data;
    const c = inflateC(again, compress(data, 6, true), { inChunk: 512, outChunk: WHOLE }, data.length);
    expect([c.end, Buffer.from(c.out).equals(Buffer.from(data))]).toEqual(['finished', true]);
    for (const s of open) closeStream(s);
    closeStream(again);
    expect(openStreamCount()).toBe(base);
  });
});

describe('the class library\'s jars through C', () => {
  beforeEach(() => void jvm.collect());

  it('every deflated entry of every jar inflates as inflateAll does, with the directory\'s CRC, each read counted', () => {
    const before = openStreamCount();
    // the class loader's own inflater, asked for again: the same one, its stream already open once a class was read
    const j = jarInflater(jvm);
    expect(jarInflater(jvm)).toBe(j);
    const opened = jarStream(jvm) === null ? 1 : 0;
    resetKernelCounts();
    let n = 0;
    for (const bytes of BOOT) {
      const archive = ZipArchive.open(bytes);
      for (const e of archive.list) {
        if (e.method !== 8) continue;
        const raw = archive.raw(e);
        const got = j.inflate(raw, e.size);
        expect(got, e.name).not.toBeNull();
        expect(got!.crc, e.name).toBe(e.crc);
        expect(Buffer.from(got!.data).equals(Buffer.from(inflateAll(raw, e.size))), e.name).toBe(true);
        n++;
      }
    }
    expect(n).toBeGreaterThan(1000);
    const counts = kernelCounts();
    expect([counts.handled.jar, counts.refused.jar]).toEqual([n, 0]);
    // the reads are not counted as an Inflater's (nor their CRCs as update_crc's)
    expect([counts.handled.inflate, counts.handled.inflateOpen, counts.handled.crc32]).toEqual([0, 0, 0]);
    // one stream, opened by the first read and kept
    expect(openStreamCount()).toBe(before + opened);
    expect(jarStream(jvm)).not.toBeNull();
  }, 120_000);

  it('a corrupt or cut entry, or a size that is not the entry\'s, answers null; the next entry inflates', () => {
    const j = jarInflater(jvm);
    const archive = ZipArchive.open(BOOT[2]!);
    const entries = archive.list.filter((e) => e.method === 8 && e.size > 3 * 32768);
    const e = entries[0]!;
    const raw = archive.raw(e);
    const want = inflateAll(raw, e.size);
    const good = (): void => {
      const got = j.inflate(raw, e.size)!;
      expect(Buffer.from(got.data).equals(Buffer.from(want))).toBe(true);
    };
    resetKernelCounts();
    // the first block's type made reserved (11): zlib's 'invalid block type'
    // copies: the jar's bytes are a Buffer, whose slice() shares them
    const bad = new Uint8Array(raw);
    bad[0] = bad[0]! | 0x06;
    expect(j.inflate(bad, e.size)).toBeNull();
    good();
    // cut short, cut to nothing, and past the first input piece
    expect(j.inflate(raw.subarray(0, raw.length - 1), e.size)).toBeNull();
    expect(j.inflate(raw.subarray(0, 0), e.size)).toBeNull();
    expect(j.inflate(raw.subarray(0, 40_000), e.size)).toBeNull();
    good();
    // a size one short (the output would pass it) and one long (the stream ends first)
    expect(j.inflate(raw, e.size - 1)).toBeNull();
    expect(j.inflate(raw, e.size + 1)).toBeNull();
    good();
    // seeded damage anywhere: null, or (where zlib cannot see it) bytes the CRC check then refuses
    const r = rng(0x1a5);
    let nulls = 0;
    for (let k = 0; k < 200; k++) {
      const x = new Uint8Array(raw);
      for (let i = 1 + r(4); i > 0; i--) x[r(x.length)] = r(256);
      const got = j.inflate(x, e.size);
      if (got === null) nulls++;
      else expect(got.data.length).toBe(e.size);
    }
    expect(nulls).toBeGreaterThan(50);
    good();
    expect(kernelCounts().handled.jar).toBe(4 + 200 - nulls);
    expect(kernelCounts().refused.jar).toBe(6 + nulls);
  });

  it('before byte[]\'s class is made answers null, makes nothing and counts nothing', () => {
    const early = { module: m, owner: {}, loader: { madeByteArray: () => null }, pinned: new Set() } as unknown as Jvm;
    const archive = ZipArchive.open(BOOT[1]!);
    const e = archive.list.find((x) => x.method === 8)!;
    const before = openStreamCount();
    const top = U32[HEAP_TOP >>> 2];
    resetKernelCounts();
    expect(jarInflater(early).inflate(archive.raw(e), e.size)).toBeNull();
    expect(kernelCounts().handled.jar + kernelCounts().refused.jar).toBe(0);
    expect([openStreamCount(), U32[HEAP_TOP >>> 2], jarStream(early)]).toEqual([before, top, null]);
  });

  it('its stream and arrays outlive collections, which find it never dead, and its reads ask for none', () => {
    const j = jarInflater(jvm);
    const archive = ZipArchive.open(BOOT[0]!);
    const list = archive.list.filter((e) => e.method === 8);
    const read = (k: number): void => {
      const e = list[k % list.length]!;
      expect(j.inflate(archive.raw(e), e.size)?.crc).toBe(e.crc);
    };
    read(0);
    const s = jarStream(jvm)!;
    const open = openStreamCount();
    for (let k = 0; k < 3; k++) {
      jvm.collect();
      expect(jarStream(jvm)).toBe(s);
      for (let i = 0; i < 300; i++) read(k * 300 + i);
      expect(collectDue()).toBe(false);
    }
    expect(openStreamCount()).toBe(open);
  });
});

// last in the file: its 1920 x 1080 stand-in plane and back buffers move HEAP_TOP up by some 20 MB, which would slow
// every later test that hashes the block to the top
describe('the plane copy', () => {
  let intClass: JClass;
  let wasm: WasmNativeModule;
  beforeAll(() => {
    intClass = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    wasm = m as WasmNativeModule;
  });
  const W = PLANE_WIDTH;
  const H = PLANE_HEIGHT;
  /** The plane's count of pixels with a non-zero alpha over rows y0..y1, columns x0..x1 of `px` (W wide). */
  const opaqueIn = (px: Int32Array, x0: number, y0: number, x1: number, y1: number): number => {
    let n = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (px[y * W + x]! >>> 24 !== 0) n++;
    return n;
  };

  it('bdj_plane_copy over an int[] standing in for the plane leaves GraphicsPlaneWriter.draw\'s pixels and opaque count, for 300 seeded rectangles', () => {
    const r = rng(0x706c616e);
    const pixel = (): number => (([0, 255, r(256)][r(3)]! << 24) | (r(0x10000) * 0x100 + r(0x100))) | 0;
    // the stand-in plane, and the TypeScript plane beside it, both starting with the same pixels
    const stand = jvm.heap.newArray(intClass, W * H);
    const buffer = createGraphicsPlane();
    const writer = new GraphicsPlaneWriter(buffer);
    const tsPixels = new Int32Array(buffer, PLANE_LAYOUT.headerBytes, W * H);
    for (let i = 0; i < W * H; i += 1 + r(5)) tsPixels[i] = pixel();
    ints(stand).set(tsPixels);
    // the back buffers: one of the whole plane, and shorter ones, which the rows often run past
    const pool = [W * H, 1_000_000, 300_000, 100_000, 20_000, 3_000, 500, 0].map((n) => {
      const a = jvm.heap.newArray(intClass, n);
      return a;
    });
    const counts = { calls: 0, cut: 0, cutMidway: 0, negative: 0, gained: 0, lost: 0, whole: 0 };
    for (let k = 0; k < 300; k++) {
      const shape = r(10);
      let src: JArray;
      let stride: number;
      let x0: number;
      let y0: number;
      let x1: number;
      let y1: number;
      if (k < 3 || shape === 0) {
        src = pool[0]!;
        stride = W;
        [x0, y0, x1, y1] = [0, 0, W - 1, H - 1];
        counts.whole++;
      } else {
        src = pool[1 + r(pool.length - 1)]!;
        x0 = r(W + 40) - 20;
        y0 = r(H + 40) - 20;
        x1 = x0 + r(r(4) === 0 ? 600 : 80);
        y1 = y0 + r(r(4) === 0 ? 300 : 40);
        stride = shape === 1 ? -(1 + r(W)) : shape === 2 ? r(W) : shape === 3 ? r(1200) : x1 + 1 + r(200);
        if (stride < 0) counts.negative++;
      }
      const s = ints(src);
      for (let i = r(7); i < s.length; i += 1 + r(7)) s[i] = pixel();
      const cx0 = Math.max(0, x0), cy0 = Math.max(0, y0), cx1 = Math.min(W - 1, x1), cy1 = Math.min(H - 1, y1);
      if (cx1 < cx0 || cy1 < cy0) continue;
      const before = opaqueIn(tsPixels, cx0, cy0, cx1, cy1);
      writer.draw(s, stride, x0, y0, x1, y1);
      const want = opaqueIn(tsPixels, cx0, cy0, cx1, cy1) - before;
      U32[(HEAP_RESULT + RESULT_COUNT) >>> 2] = 0xdeadbeef;
      const code = wasm.planeCopyAt(stand + 16, W, H, src, stride, cx0, cy0, cx1, cy1);
      expect(code, `call ${k}`).toBe(KERNEL_OK);
      expect(resultWord(RESULT_COUNT), `call ${k}: the opaque change`).toBe(want);
      const standBytes = new Uint8Array(U8.buffer, stand + 16, W * H * 4);
      expect(Buffer.compare(new Uint8Array(tsPixels.buffer, tsPixels.byteOffset, tsPixels.byteLength), standBytes), `call ${k}: the pixels`).toBe(0);
      counts.calls++;
      if (want > 0) counts.gained++;
      if (want < 0) counts.lost++;
      for (let y = cy0; y <= cy1; y++) {
        const s0 = y * stride + cx0;
        if (s0 < 0 || s0 + cx1 - cx0 + 1 > s.length) {
          counts.cut++;
          if (y > cy0) counts.cutMidway++;
          break;
        }
      }
    }
    console.log(`plane copy: ${JSON.stringify(counts)}`);
    expect(counts.calls).toBeGreaterThan(200);
    for (const k of ['cut', 'cutMidway', 'negative', 'gained', 'lost', 'whole'] as const) expect(counts[k], k).toBeGreaterThan(2);
  }, 120_000);

  it('rectangles outside the plane, a forged or wrong array and a bad plane are refused with the block and the result area as they were', () => {
    const stand = jvm.heap.newArray(intClass, 64 * 32);
    const target = jvm.heap.newArray(intClass, 64 * 32);
    ints(target).fill(-1);
    const holder = jvm.heap.newArray(intClass, 128);
    const forged = (holder + 16 + 64) >>> 0;
    I32[forged >>> 2] = intClass.classId;
    I32[(forged >>> 2) + 3] = 8;
    const floats = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('F')), 64);
    const p = stand + 16;
    type Call = readonly [what: string, call: () => number, code: number];
    const calls: Call[] = [
      ['x1 past the plane', () => wasm.planeCopyAt(p, 64, 32, target, 64, 0, 0, 64, 0), KERNEL_BAD_ARGUMENT],
      ['y1 past the plane', () => wasm.planeCopyAt(p, 64, 32, target, 64, 0, 0, 0, 32), KERNEL_BAD_ARGUMENT],
      ['a negative x0', () => wasm.planeCopyAt(p, 64, 32, target, 64, -1, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a negative y0', () => wasm.planeCopyAt(p, 64, 32, target, 64, 0, -1, 0, 0), KERNEL_BAD_ARGUMENT],
      ['an empty rectangle', () => wasm.planeCopyAt(p, 64, 32, target, 64, 5, 0, 4, 0), KERNEL_BAD_ARGUMENT],
      ['a plane of width 0', () => wasm.planeCopyAt(p, 0, 32, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a negative plane height', () => wasm.planeCopyAt(p, 64, -32, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a null plane', () => wasm.planeCopyAt(0, 64, 32, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a misaligned plane', () => wasm.planeCopyAt(p + 2, 64, 32, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a plane past the end of the address space', () => wasm.planeCopyAt(0xfffff000, 0x7fffffff, 2, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      // in WebAssembly the plane must be the elements of an int[] at least as long as the plane
      ['the heap header as the plane', () => wasm.planeCopyAt(HEAP_TOP & ~3, 1, 1, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['the module\'s stack as the plane', () => wasm.planeCopyAt(NATIVE_AREA + 4096, 4, 1, target, 64, 0, 0, 3, 0), KERNEL_BAD_ARGUMENT],
      ['the end of the memory as the plane', () => wasm.planeCopyAt(wasm.memory.buffer.byteLength - 64, 4, 8, target, 64, 0, 0, 3, 7), KERNEL_BAD_ARGUMENT],
      ['an int[]\'s header as the plane', () => wasm.planeCopyAt(stand, 64, 32, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['the middle of an int[] as the plane', () => wasm.planeCopyAt(p + 64, 4, 4, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['an int[] shorter than the plane', () => wasm.planeCopyAt(p, 64, 33, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a float[]\'s elements as the plane', () => wasm.planeCopyAt(floats + 16, 8, 8, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a forged int[] as the plane', () => wasm.planeCopyAt(forged + 16, 2, 4, target, 64, 0, 0, 0, 0), KERNEL_BAD_ARGUMENT],
      ['a null source', () => wasm.planeCopyAt(p, 64, 32, 0, 64, 0, 0, 0, 0), KERNEL_BAD_ARRAY],
      ['a forged source', () => wasm.planeCopyAt(p, 64, 32, forged, 64, 0, 0, 0, 0), KERNEL_BAD_ARRAY],
      ['a float[] source', () => wasm.planeCopyAt(p, 64, 32, floats, 64, 0, 0, 0, 0), KERNEL_BAD_ARRAY],
      ['a misaligned source', () => wasm.planeCopyAt(p, 64, 32, target + 4, 64, 0, 0, 0, 0), KERNEL_BAD_ARRAY],
      ['a source past the top', () => wasm.planeCopyAt(p, 64, 32, U32[HEAP_TOP >>> 2]! + 64, 64, 0, 0, 0, 0), KERNEL_BAD_ARRAY],
    ];
    const area = (): number[] => Array.from(U32.subarray(HEAP_RESULT >>> 2, (HEAP_RESULT + RESULT_BYTES) >>> 2));
    for (let i = 0; i < RESULT_BYTES / 4; i++) U32[(HEAP_RESULT >>> 2) + i] = 0x5a5a5a5a ^ i;
    const sentinel = area();
    const before = blockHash();
    for (const [what, call, code] of calls) {
      expect(call(), what).toBe(code);
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    expect(blockHash()).toBe(before);
    // what the TypeScript loop leaves for a negative stride, a stride whose product passes 2^31, and a source cut short
    const cases: readonly (readonly [string, number, number, number])[] = [
      // [what, stride, source length, rows written]
      ['a negative stride: only row 0', -1, 64 * 32, 1],
      ['a stride whose row 1 passes 2^31', 0x40000000, 64 * 32, 1],
      ['a source two rows long', 64, 2 * 64, 2],
      ['a source of no whole row', 64, 3, 0],
    ];
    for (const [what, stride, len, rows] of cases) {
      ints(stand).fill(0);
      const src = jvm.heap.newArray(intClass, len);
      ints(src).fill(-1);
      expect(wasm.planeCopyAt(p, 64, 32, src, stride, 0, 0, 3, 5), what).toBe(KERNEL_OK);
      expect(resultWord(RESULT_COUNT), what).toBe(rows * 4);
      const px = ints(stand);
      for (let y = 0; y < 6; y++) expect(Array.from(px.subarray(y * 64, y * 64 + 5)), `${what}: row ${y}`).toEqual([...new Array<number>(4).fill(y < rows ? -1 : 0), 0]);
    }
  });

  it('planeRowsCopy is defined only for a module offering the copy over that very buffer, counts its calls and answers null on a refusal', () => {
    const plane = createGraphicsPlane();
    expect(planeRowsCopy(undefined, plane, 8)).toBeUndefined();
    expect(planeRowsCopy(m, plane, 8)).toBeUndefined(); // a WebAssembly module offers none
    const answers: number[] = [];
    const host = { ...m, planeCopy: { buffer: plane, copy: () => answers.shift()! } };
    expect(planeRowsCopy(host, createGraphicsPlane(), 8)).toBeUndefined(); // another plane
    const copy = planeRowsCopy(host, plane, 8)!;
    resetKernelCounts();
    U32[(HEAP_RESULT + RESULT_COUNT) >>> 2] = -3 >>> 0;
    answers.push(KERNEL_OK, KERNEL_BAD_ARRAY);
    expect(copy(64, 0, 0, 1, 1)).toBe(-3);
    expect(copy(64, 0, 0, 1, 1)).toBeNull();
    expect(kernelCounts().handled.planeCopy).toBe(1);
    expect(kernelCounts().refused.planeCopy).toBe(1);
  });
});
