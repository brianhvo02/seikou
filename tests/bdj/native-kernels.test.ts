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
import type { JClass } from '@seikou/bdj/jvm/loader';
import { bytes } from '@seikou/bdj/jvm/object';
import { I32, U32, U8, resetHeap } from '@seikou/bdj/jvm/store';
import type { JArray } from '@seikou/bdj/jvm/values';
import { ZipArchive, adler32, crc32 } from '@seikou/bdj/jvm/zip';
import { DataFormat, ZInflater } from '@seikou/bdj/jvm/natives/zip';
import { kernelAdler32, kernelCounts, kernelCrc32, resetKernelCounts, resultWord } from '@seikou/bdj/jvm/native/kernels';
import { INFLATE_MESSAGES, closeStream, openStream, openStreamCount, streamInflate, streamReset, type NativeStream } from '@seikou/bdj/jvm/native/streams';
import {
  HEAP_CLASS_DIRECTORY, HEAP_HEADER_BYTES, HEAP_RESULT, HEAP_STREAMS, HEAP_TOP, INFLATE_STATE_BYTES, KERNEL_BAD_ARGUMENT, KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE,
  KERNEL_BAD_STREAM, KERNEL_OK, RESULT_BYTES, RESULT_SUM, STREAMS_MAX, TABLE_PAYLOAD,
} from '@seikou/bdj/jvm/native/layout';
import type { NativeModule } from '@seikou/bdj/jvm/native/module';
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
    // the corpus reaches most of zlib's messages
    expect(messages.size).toBeGreaterThanOrEqual(8);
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

  it('forged handles, states and ranges are refused with the block and the result area as they were', () => {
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
    // a stream whose z_stream bytes Java overwrote
    const spoilt = openStream(jvm, true)!;
    const closed = openStream(jvm, false)!;
    const closedHandle = closed.handle;
    closeStream(closed);
    const short = jvm.heap.newArray(byteClass, INFLATE_STATE_BYTES - 1);
    const right = jvm.heap.newArray(byteClass, INFLATE_STATE_BYTES);
    const table = U32[HEAP_STREAMS >>> 2]!;
    const top = U32[HEAP_TOP >>> 2]!;
    expect(table).not.toBe(0);
    const spoiltState = U32[(table >>> 2) + spoilt.handle]!;
    for (let i = 0; i < 56; i++) U8[spoiltState + 16 + i] = 0x5a;

    const before = blockHash();
    const area = (): number[] => Array.from(U32.subarray(HEAP_RESULT >>> 2, (HEAP_RESULT + RESULT_BYTES) >>> 2));
    for (let i = 0; i < RESULT_BYTES / 4; i++) U32[(HEAP_RESULT >>> 2) + i] = 0xa5a5a5a5 ^ i;
    const sentinel = area();
    const h = s.handle;
    const calls: readonly (readonly [what: string, call: () => number, code: number])[] = [
      ['handle 0', () => m.inflate(0, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['handle STREAMS_MAX', () => m.inflate(STREAMS_MAX, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['handle -1', () => m.inflate(-1, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['a closed handle', () => m.inflate(closedHandle, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['a stream whose z_stream was overwritten', () => m.inflate(spoilt.handle, inArr, 0, 10, out, 0, 100), KERNEL_BAD_STREAM],
      ['reset of a closed handle', () => m.inflateReset(closedHandle), KERNEL_BAD_STREAM],
      ['reset of an overwritten stream', () => m.inflateReset(spoilt.handle), KERNEL_BAD_STREAM],
      ['close of handle 0', () => m.inflateClose(0), KERNEL_BAD_STREAM],
      ['close of a closed handle', () => m.inflateClose(closedHandle), KERNEL_BAD_STREAM],
      ['open over an open handle', () => m.inflateOpen(h, right, 0), KERNEL_BAD_STREAM],
      ['open with a state one byte short', () => m.inflateOpen(closedHandle, short, 0), KERNEL_BAD_STREAM],
      ['open with an int[] state', () => m.inflateOpen(closedHandle, ints, 0), KERNEL_BAD_STREAM],
      ['open with a forged state', () => m.inflateOpen(closedHandle, forged, 0), KERNEL_BAD_STREAM],
      ['open with nowrap 2', () => m.inflateOpen(closedHandle, right, 2), KERNEL_BAD_ARGUMENT],
      ['open of handle 0', () => m.inflateOpen(0, right, 0), KERNEL_BAD_STREAM],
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
      expect(m.inflate(h, arr, off, len, out, 0, 100), `input: ${what}`).toBe(code);
      expect(m.inflate(h, inArr, 0, 10, arr, off, len), `output: ${what}`).toBe(code);
      expect(blockHash(), `the block after ${what}`).toBe(before);
      expect(area(), `the result area after ${what}`).toEqual(sentinel);
    }
    expect(blockHash()).toBe(before);
    // the stream refused all of that is untouched: it inflates its data whole
    const c = inflateC(s, z, { inChunk: 64, outChunk: WHOLE }, data.length);
    expect([c.end, c.out.length]).toEqual(['finished', data.length]);
    closeStream(s);
    // an overwritten stream still closes (its handle freed, its word cleared)
    const open = openStreamCount();
    closeStream(spoilt);
    expect(openStreamCount()).toBe(open - 1);
    expect(U32[(table >>> 2) + spoilt.handle]).toBe(0);
  });
});
