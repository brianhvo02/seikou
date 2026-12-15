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
import { crc32 as nodeCrc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass } from '@seikou/bdj/jvm/loader';
import { bytes } from '@seikou/bdj/jvm/object';
import { I32, U32, U8, resetHeap } from '@seikou/bdj/jvm/store';
import type { JArray } from '@seikou/bdj/jvm/values';
import { adler32, crc32 } from '@seikou/bdj/jvm/zip';
import { kernelAdler32, kernelCounts, kernelCrc32, resetKernelCounts, resultWord } from '@seikou/bdj/jvm/native/kernels';
import {
  HEAP_CLASS_DIRECTORY, HEAP_HEADER_BYTES, HEAP_RESULT, HEAP_TOP, KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE, KERNEL_OK, RESULT_BYTES, RESULT_SUM, TABLE_PAYLOAD,
} from '@seikou/bdj/jvm/native/layout';
import type { NativeModule } from '@seikou/bdj/jvm/native/module';
import { VirtualClock } from '../helpers/jvm-asm';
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

/** A new byte[] of `values` (kept alive by nothing: no collection runs in this file, which never runs the scheduler). */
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
