/*
 * Original code for Seikou: java.util.zip.Inflater as Java sees it in each of the three ways natives run (no C module,
 * the C loop, the TypeScript interpreter on the C module): the same bytes as node:zlib for good streams, the same
 * exception and zlib's message for corrupt ones, the same Adler-32, needsDictionary and reset; and the C streams'
 * lives tied to their JVM's and to their Inflaters': an Inflater never ended (as a PNG decode's) gives its stream back
 * when a collection finds it dead, so that thousands of them all run in C.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { constants as zlibConstants, deflateRawSync, deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { Jvm, type JvmOptions } from '@seikou/bdj/jvm/jvm';
import { bytes } from '@seikou/bdj/jvm/object';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import type { JArray, JObject } from '@seikou/bdj/jvm/values';
import { kernelCounts, resetKernelCounts } from '@seikou/bdj/jvm/native/kernels';
import { INFLATE_MESSAGES, jarStream, openStreamCount } from '@seikou/bdj/jvm/native/streams';
import { STREAM_SLOTS } from '@seikou/bdj/jvm/native/layout';
import { openZipStats } from '@seikou/bdj/jvm/natives/zip';
import { STRESS, collectionCount } from '@seikou/bdj/jvm/store';
import type { JValue } from '@seikou/bdj/jvm/values';
import { assembleClass, keepAlive, type Const } from '../helpers/jvm-asm';
import { jvmInMode, type KernelMode } from '../helpers/bdj-modes';
import { decodePng, randomPng, runOnThread, type PngJava } from '../helpers/bdj-png';

const file = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const RT = file('../../packages/bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../packages/bdj-classlib/libbluray-j2se.jar'), file('../../packages/bdj-classlib/libbluray-awt-j2se.jar'), RT];

const ILOAD_0 = 0x1a, ILOAD_1 = 0x1b, ILOAD_2 = 0x1c, ALOAD_0 = 0x2a, DUP = 0x59, IRETURN = 0xac, RETURN = 0xb1;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, NEW = 0xbb;

const INFLATER = 'java/util/zip/Inflater';
const FIELD: { c: Const } = { c: ['field', 'Inf', 'inf', 'Ljava/util/zip/Inflater;'] };
const KEPT: { c: Const } = { c: ['field', 'Inf', 'kept', '[Ljava/util/zip/Inflater;'] };
const ANEWARRAY = 0xbd, AALOAD = 0x32, AASTORE = 0x53;
const ICONST_0 = 0x03, ILOAD_3 = 0x1d, ALOAD_2 = 0x2c, ILOAD = 0x15, ISTORE = 0x36, IADD = 0x60, IINC = 0x84, IF_ICMPGE = 0xa2, GOTO = 0xa7;
const call = (name: string, desc: string): { c: Const } => ({ c: ['method', INFLATER, name, desc] });

/** A static Inflater and a method for each of its calls a stream's reader makes. */
const INF = assembleClass(
  'Inf',
  [
    { name: 'open', desc: '(Z)V', maxStack: 3, maxLocals: 1, code: [NEW, { c: ['class', INFLATER] }, DUP, ILOAD_0, INVOKESPECIAL, call('<init>', '(Z)V'), PUTSTATIC, FIELD, RETURN] },
    { name: 'setInput', desc: '([BII)V', maxStack: 4, maxLocals: 3, code: [GETSTATIC, FIELD, ALOAD_0, ILOAD_1, ILOAD_2, INVOKEVIRTUAL, call('setInput', '([BII)V'), RETURN] },
    { name: 'inflate', desc: '([BII)I', maxStack: 4, maxLocals: 3, code: [GETSTATIC, FIELD, ALOAD_0, ILOAD_1, ILOAD_2, INVOKEVIRTUAL, call('inflate', '([BII)I'), IRETURN] },
    ...(['needsInput', 'needsDictionary', 'finished'] as const).map((n) => ({ name: n, desc: '()Z', maxStack: 1, maxLocals: 0, code: [GETSTATIC, FIELD, INVOKEVIRTUAL, call(n, '()Z'), IRETURN] })),
    ...(['getAdler', 'getTotalIn', 'getTotalOut', 'getRemaining'] as const).map((n) => ({
      name: n === 'getAdler' ? 'adler' : n, desc: '()I', maxStack: 1, maxLocals: 0, code: [GETSTATIC, FIELD, INVOKEVIRTUAL, call(n, '()I'), IRETURN],
    })),
    ...(['reset', 'end'] as const).map((n) => ({ name: n, desc: '()V', maxStack: 1, maxLocals: 0, code: [GETSTATIC, FIELD, INVOKEVIRTUAL, call(n, '()V'), RETURN] })),
    // kept = new Inflater[n]; kept[i] = inf; inf = kept[i]: many Inflaters open at once
    { name: 'keep', desc: '(I)V', maxStack: 1, maxLocals: 1, code: [ILOAD_0, ANEWARRAY, { c: ['class', INFLATER] }, PUTSTATIC, KEPT, RETURN] },
    { name: 'stash', desc: '(I)V', maxStack: 3, maxLocals: 1, code: [GETSTATIC, KEPT, ILOAD_0, GETSTATIC, FIELD, AASTORE, RETURN] },
    { name: 'take', desc: '(I)V', maxStack: 2, maxLocals: 1, code: [GETSTATIC, KEPT, ILOAD_0, AALOAD, PUTSTATIC, FIELD, RETURN] },
    // leak(z, zlen, out, n): n times, new Inflater(), setInput(z, 0, zlen), sum += inflate(out); never end(); the sum
    {
      name: 'leak', desc: '([BI[BI)I', maxStack: 5, maxLocals: 6,
      code: [
        ICONST_0, ISTORE, 4, ICONST_0, ISTORE, 5,
        /* 6 */ ILOAD, 4, ILOAD_3, /* 9 */ IF_ICMPGE, 0, 32,
        NEW, { c: ['class', INFLATER] }, DUP, INVOKESPECIAL, call('<init>', '()V'),
        DUP, ALOAD_0, ICONST_0, ILOAD_1, INVOKEVIRTUAL, call('setInput', '([BII)V'),
        ALOAD_2, INVOKEVIRTUAL, call('inflate', '([B)I'),
        ILOAD, 5, IADD, ISTORE, 5, IINC, 4, 1, /* 38 */ GOTO, 0xff, 0xe0,
        /* 41 */ ILOAD, 5, IRETURN,
      ],
    },
    // churn(z, zlen, out, n): as leak, but each Inflater is ended as soon as it has inflated
    {
      name: 'churn', desc: '([BI[BI)I', maxStack: 5, maxLocals: 6,
      code: [
        ICONST_0, ISTORE, 4, ICONST_0, ISTORE, 5,
        /* 6 */ ILOAD, 4, ILOAD_3, /* 9 */ IF_ICMPGE, 0, 36,
        NEW, { c: ['class', INFLATER] }, DUP, INVOKESPECIAL, call('<init>', '()V'),
        DUP, ALOAD_0, ICONST_0, ILOAD_1, INVOKEVIRTUAL, call('setInput', '([BII)V'),
        /* 26 */ DUP, ALOAD_2, INVOKEVIRTUAL, call('inflate', '([B)I'),
        ILOAD, 5, IADD, ISTORE, 5, /* 36 */ INVOKEVIRTUAL, call('end', '()V'), IINC, 4, 1, /* 42 */ GOTO, 0xff, 0xdc,
        /* 45 */ ILOAD, 5, IRETURN,
      ],
    },
  ],
  [['inf', 'Ljava/util/zip/Inflater;'], ['kept', '[Ljava/util/zip/Inflater;']],
);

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
    systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]),
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
  };
}

/** decodePng's calls into a JVM; what they make is kept until `release`. */
class PngCaller implements PngJava {
  private readonly kept: ReturnType<typeof keepAlive>;

  constructor(readonly jvm: Jvm) {
    this.kept = keepAlive(jvm);
  }

  keep<T>(v: T): T {
    return this.kept.keep(v);
  }

  release(): void {
    this.kept.release();
  }

  /** The uncaught exception, described, or null. */
  async call(cls: string, key: string, args: readonly JValue[]): Promise<string | null> {
    const c = this.jvm.bootClass(cls);
    for (const a of args) this.keep(a);
    const t = await runOnThread(this.jvm, c.methods.get(key)!, args, c);
    return t.uncaught ? this.jvm.describe(t.uncaught) : null;
  }

  async construct(cls: string, desc: string, args: readonly JValue[]): Promise<JObject> {
    const o = this.keep(this.jvm.heap.newObject(this.jvm.bootClass(cls)));
    const thrown = await this.call(cls, `<init>${desc}`, [o, ...args]);
    if (thrown !== null) throw new Error(thrown);
    return o;
  }
}

/** mulberry32: a number below `n`. */
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** What Java's reading of one stream came to. */
interface Read {
  out: number[];
  adler: number;
  finished: boolean;
  needsDictionary: boolean;
  /** The uncaught exception, as `Class: message`, or null. */
  thrown: string | null;
  /** How much of the data was handed to setInput. */
  given: number;
  /** After each inflate call that returned: its count, then getAdler, getTotalIn, getTotalOut and getRemaining. */
  trail: number[][];
}

/** One JVM with Inf defined, and Java byte[] made from JS kept alive across its runs. */
class Java {
  private readonly kept: ReturnType<typeof keepAlive>;

  constructor(readonly jvm: Jvm) {
    this.kept = keepAlive(jvm);
  }

  static async boot(jvm: Jvm): Promise<Java> {
    await jvm.boot();
    jvm.loader.define('Inf', INF, null, null);
    return new Java(jvm);
  }

  byteArray(data: Uint8Array | number): JArray {
    const n = typeof data === 'number' ? data : data.length;
    const a = this.kept.keep(this.jvm.heap.newArray(this.jvm.loader.arrayOf(this.jvm.loader.primitive('B')), n) as JArray);
    if (typeof data !== 'number') bytes(a).set(data);
    return a;
  }

  release(): void {
    this.kept.release();
  }

  async call(name: string, desc: string, args: readonly (number | JArray)[] = []): Promise<number> {
    return (await this.jvm.callStatic('Inf', name, desc, args as never)) as number;
  }

  /** Opens an Inflater. */
  async open(nowrap: boolean): Promise<void> {
    await this.call('open', '(Z)V', [nowrap ? 1 : 0]);
  }

  /**
   * Reads `data` through the open Inflater as InflaterInputStream does: input `inChunk` bytes at a time when it needs
   * input, output `outChunk` bytes at a time, until it finishes, asks for a dictionary, throws, or wants input there is
   * no more of. `stopAfter` stops after that many inflate calls, leaving the stream open mid-way; `from` carries on
   * handing over the data from there.
   */
  async read(data: Uint8Array, inChunk: number, outChunk: number, stopAfter = Infinity, from = 0): Promise<Read> {
    const input = this.byteArray(data);
    const output = this.byteArray(outChunk);
    const r: Read = { out: [], adler: 0, finished: false, needsDictionary: false, thrown: null, given: 0, trail: [] };
    let pos = from;
    try {
      for (let calls = 0; calls < stopAfter; calls++) {
        if ((await this.call('needsInput', '()Z')) !== 0 && pos < data.length) {
          const n = Math.min(inChunk, data.length - pos);
          await this.call('setInput', '([BII)V', [input, pos, n]);
          pos += n;
        }
        const n = await this.call('inflate', '([BII)I', [output, 0, outChunk]);
        for (let i = 0; i < n; i++) r.out.push(bytes(output)[i]! & 0xff);
        const state = [n];
        for (const m of ['adler', 'getTotalIn', 'getTotalOut', 'getRemaining']) state.push(await this.call(m, '()I'));
        r.trail.push(state);
        if ((await this.call('finished', '()Z')) !== 0) {
          r.finished = true;
          break;
        }
        if ((await this.call('needsDictionary', '()Z')) !== 0) {
          r.needsDictionary = true;
          break;
        }
        if (n === 0 && pos >= data.length && (await this.call('needsInput', '()Z')) !== 0) break;
      }
    } catch (e) {
      r.thrown = (e as Error).message;
    }
    r.adler = (await this.call('adler', '()I')) >>> 0;
    r.given = pos;
    return r;
  }
}

/** Seeded data: text, noise and long runs. */
function sample(kind: number, size: number, seed: number): Uint8Array {
  const r = rng(seed);
  const out = new Uint8Array(size);
  if (kind === 0) {
    const words = ['lantern', 'road', 'starfall', 'wanderer', 'menu', 'title', 'the', 'of', 'chapter', '\n'];
    let s = '';
    while (s.length < size) s += words[r(words.length)]! + ' ';
    out.set(new TextEncoder().encode(s.slice(0, size)));
  } else if (kind === 1) for (let i = 0; i < size; i++) out[i] = r(256);
  else for (let i = 0; i < size; ) for (let b = r(256), n = 1 + r(900); n > 0 && i < size; n--) out[i++] = b;
  return out;
}

const Z_FIXED = zlibConstants.Z_FIXED;
const u8 = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.length);

/** zlib's Adler-32 of `data`. */
function adler32Of(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const v of data) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

interface Case {
  readonly name: string;
  readonly nowrap: boolean;
  readonly z: Uint8Array;
  readonly inChunk: number;
  readonly outChunk: number;
  /** node:zlib's answer for a good stream; null for a corrupt one. */
  readonly expect: Uint8Array | null;
}

/** The cases every mode reads: good streams at several piece sizes, a dictionary header, truncated and corrupt ones. */
function cases(): Case[] {
  const list: Case[] = [];
  for (let kind = 0; kind < 3; kind++) {
    const data = sample(kind, 40_000, 0x1ee7 + kind);
    for (const level of [0, 1, 6, 9]) {
      for (const nowrap of [false, true]) {
        const z = u8(nowrap ? deflateRawSync(data, { level }) : deflateSync(data, { level }));
        const plain = u8(nowrap ? inflateRawSync(z) : inflateSync(z));
        for (const [inChunk, outChunk] of [[512, 4096], [8192, 65536], [z.length, data.length + 16]] as const) {
          list.push({ name: `kind ${kind}, level ${level}, ${nowrap ? 'raw' : 'wrapped'}, in ${inChunk}, out ${outChunk}`, nowrap, z, inChunk, outChunk, expect: plain });
        }
      }
    }
  }
  // small streams stored, with fixed codes and with dynamic ones, a byte, 5 bytes or all of them in at a time, and 1, 7
  // or 4,096 bytes out: every call's state compared
  const small = sample(0, 700, 0x5a11);
  for (const [how, opts] of [['stored', { level: 0 }], ['fixed', { level: 6, strategy: Z_FIXED }], ['dynamic', { level: 9 }]] as const) {
    for (const nowrap of [false, true]) {
      const z = u8(nowrap ? deflateRawSync(small, opts) : deflateSync(small, opts));
      for (const inChunk of [1, 5, z.length]) {
        for (const outChunk of [1, 7, 4096]) list.push({ name: `${how}, ${nowrap ? 'raw' : 'wrapped'}, in ${inChunk}, out ${outChunk}`, nowrap, z, inChunk, outChunk, expect: small });
      }
    }
  }
  list.push({ name: 'a preset dictionary', nowrap: false, z: Uint8Array.of(0x78, 0xbb, 0x12, 0x34, 0x56, 0x78, 0x03, 0x00), inChunk: 1, outChunk: 64, expect: null });
  const r = rng(0xbad);
  const base = sample(0, 6000, 0xbad);
  for (let k = 0; k < 120; k++) {
    const nowrap = k % 2 === 1;
    const z = u8(nowrap ? deflateRawSync(base, { level: 1 + (k % 9) }) : deflateSync(base, { level: 1 + (k % 9) })).slice();
    const kind = k % 3;
    let bad = z;
    if (kind === 0) for (let n = 1 + r(3); n > 0; n--) { const i = r(z.length); z[i] = z[i]! ^ (1 << r(8)); }
    else if (kind === 1) for (let n = 1 + r(3); n > 0; n--) z[r(z.length)] = r(256);
    else bad = z.subarray(0, r(z.length));
    // whole output: the inflater without the C module decodes ahead, so smaller pieces could see the fault a call early
    list.push({ name: `corrupt ${k}`, nowrap, z: bad, inChunk: [7, 512, 4096][r(3)]!, outChunk: 70_000, expect: null });
  }
  return list;
}

const CASES = cases();
const MODES: readonly KernelMode[] = ['typescript', 'loop', 'module'];
const results = new Map<KernelMode, Read[]>();
const resets = new Map<KernelMode, Read[]>();
const interleaved = new Map<KernelMode, Read[]>();

describe.each(MODES)('Inflater in %s mode', (mode) => {
  let java: Java;
  /** The class path's stream (jarStream), open for the JVM's life on the C module: 1 there, 0 without the module. */
  let jar = 0;
  /** The arena's slots an Inflater can have. */
  let free = STREAM_SLOTS;

  afterAll(() => {
    java?.release();
    java?.jvm.dispose();
  });

  it('reads good streams as node:zlib does, and corrupt ones to an exception', async () => {
    java = await Java.boot(jvmInMode(mode, options()));
    // the boot read the class library through C, and its stream stays open
    jar = jarStream(java.jvm) !== null ? 1 : 0;
    expect(jar).toBe(mode === 'typescript' ? 0 : 1);
    // (the counts were set back to 0 by the mode before, or never counted)
    const boot = kernelCounts();
    if (mode === 'typescript') expect(boot.handled.jar).toBe(0);
    else expect(boot.handled.jar).toBeGreaterThan(100);
    expect(boot.refused.jar).toBe(0);
    free = STREAM_SLOTS - jar;
    resetKernelCounts();
    const reads: Read[] = [];
    for (const c of CASES) {
      await java.open(c.nowrap);
      const got = await java.read(c.z, c.inChunk, c.outChunk);
      await java.call('end', '()V');
      if (c.expect !== null) {
        expect(got.thrown, c.name).toBeNull();
        expect(got.finished, c.name).toBe(true);
        expect(Buffer.from(got.out).equals(Buffer.from(c.expect)), c.name).toBe(true);
      }
      if (got.thrown !== null && got.thrown.startsWith('java.util.zip.DataFormatException')) {
        expect(INFLATE_MESSAGES, c.name).toContain(got.thrown.slice('java.util.zip.DataFormatException: '.length));
      }
      reads.push(got);
      java.release();
    }
    results.set(mode, reads);
    const counts = kernelCounts();
    if (mode === 'typescript') expect(counts.handled.inflate).toBe(0);
    else expect(counts.handled.inflate).toBeGreaterThan(CASES.length);
    expect(counts.refused.inflate).toBe(0);
    expect(openStreamCount()).toBe(jar);
  }, 600_000);

  it('a preset dictionary: needsDictionary, no bytes, Adler-32 1, and the same again on the next call', async () => {
    const dict = CASES.find((c) => c.name === 'a preset dictionary')!;
    await java.open(false);
    const first = await java.read(dict.z, 8, 64);
    expect([first.needsDictionary, first.finished, first.out.length, first.adler, first.thrown]).toEqual([true, false, 0, 1, null]);
    const again = await java.read(dict.z.subarray(2), 8, 64, 1);
    expect([again.out.length, again.thrown]).toEqual([0, null]);
    await java.call('end', '()V');
    java.release();
  }, 60_000);

  it('past every slot of the arena, an Inflater runs on the TypeScript inflater with the same output; closing one frees a slot', async () => {
    const data = sample(0, 20_000, 0x65);
    const z = u8(deflateSync(data, { level: 6 }));
    await java.call('keep', '(I)V', [STREAM_SLOTS + 2]);
    const counts = (): number => kernelCounts().handled.inflate ?? 0;
    // an Inflater for every free slot, each with its stream open (a stream opens at the first inflate)
    for (let i = 0; i < free; i++) {
      await java.open(i % 2 === 1);
      await java.read(i % 2 === 1 ? u8(deflateRawSync(data)) : z, 64, 64, 1);
      await java.call('stash', '(I)V', [i]);
    }
    const native = mode !== 'typescript';
    expect(openStreamCount()).toBe(native ? STREAM_SLOTS : 0);
    // one more: every slot taken, it inflates on the TypeScript inflater, the same bytes
    await java.open(false);
    const before = counts();
    const past = await java.read(z, 512, 4096);
    expect(counts()).toBe(before);
    expect(past.finished).toBe(true);
    expect(Buffer.from(past.out).equals(Buffer.from(data))).toBe(true);
    expect(past.adler).toBe(adler32Of(data));
    await java.call('end', '()V');
    // one of the first closed: the next Inflater has its slot, on C
    await java.call('take', '(I)V', [7]);
    await java.call('end', '()V');
    expect(openStreamCount()).toBe(native ? STREAM_SLOTS - 1 : 0);
    await java.open(false);
    const again = await java.read(z, 512, 4096);
    expect(counts() > before).toBe(native);
    expect(Buffer.from(again.out).equals(Buffer.from(data))).toBe(true);
    expect(openStreamCount()).toBe(native ? STREAM_SLOTS : 0);
    await java.call('end', '()V');
    for (let i = 0; i < free; i++) {
      if (i === 7) continue;
      await java.call('take', '(I)V', [i]);
      await java.call('end', '()V');
    }
    expect(openStreamCount()).toBe(jar);
    java.release();
  }, 300_000);

  it('3,000 Inflaters never ended all run in C: a collection finds each dead and gives its stream back', async () => {
    const data = sample(0, 2000, 0x1ea);
    const z = u8(deflateSync(data, { level: 6 }));
    const zArr = java.byteArray(z);
    const out = java.byteArray(data.length + 16);
    resetKernelCounts();
    const c0 = collectionCount();
    expect(await java.call('leak', '([BI[BI)I', [zArr, z.length, out, 3000])).toBe(3000 * data.length);
    const counts = kernelCounts();
    const native = mode !== 'typescript';
    // every Inflater had its stream in C: none fell to the TypeScript inflater
    expect([counts.handled.inflateOpen, counts.refused.inflateOpen]).toEqual(native ? [3000, 0] : [0, 0]);
    // on the C module the streams asked for a collection every STREAM_SLOTS - SLOTS_SPARE + 1 Inflaters or so
    if (native) expect(collectionCount() - c0).toBeGreaterThanOrEqual(3000 / STREAM_SLOTS);
    java.jvm.collect();
    expect(openStreamCount()).toBeLessThanOrEqual(1 + jar);
    expect(openZipStats(java.jvm).inflaters).toBeLessThanOrEqual(1);
    java.release();
  }, 300_000);

  it('200 PNG decodes (whose Inflaters the class library never ends) all run in C, and leave no stream open', async () => {
    const png = new PngCaller(java.jvm);
    resetKernelCounts();
    for (let i = 0; i < 200; i++) {
      const r = rng(0x9e0 + i);
      const image = randomPng(() => r(1 << 30) / (1 << 30), { colorType: 6, depth: 8, interlace: i % 2 === 1, trns: false });
      const got = (await decodePng(png, image, '/tmp/leak.png')) as { width: number; height: number; buf: number[] | null };
      expect(got.buf?.length, `image ${i}`).toBe(got.width * got.height);
      png.release();
    }
    const counts = kernelCounts();
    expect([counts.handled.inflateOpen, counts.refused.inflateOpen]).toEqual(mode !== 'typescript' ? [200, 0] : [0, 0]);
    java.jvm.collect();
    expect(openStreamCount()).toBeLessThanOrEqual(1 + jar);
    expect(openZipStats(java.jvm).inflaters).toBeLessThanOrEqual(1);
  }, 300_000);

  it('with every slot held by a live Inflater, more fall to the TypeScript inflater without a collection each; once those die, new ones are in C', async () => {
    const data = sample(1, 3000, 0x5107);
    const z = u8(deflateSync(data, { level: 6 }));
    const zArr = java.byteArray(z);
    const out = java.byteArray(data.length + 16);
    await java.call('keep', '(I)V', [STREAM_SLOTS]);
    for (let i = 0; i < free; i++) {
      await java.open(false);
      await java.read(z, 64, 64, 1);
      await java.call('stash', '(I)V', [i]);
    }
    const native = mode !== 'typescript';
    expect(openStreamCount()).toBe(native ? STREAM_SLOTS : 0);
    resetKernelCounts();
    const c0 = collectionCount();
    expect(await java.call('leak', '([BI[BI)I', [zArr, z.length, out, 200])).toBe(200 * data.length);
    expect(kernelCounts().refused.inflateOpen).toBe(native ? 200 : 0);
    // each collection asked for that gives no slot back doubles the opens before the next: 16, 32, 64, 128 at most (the
    // collection stress mode collects at every slice boundary besides)
    if (!STRESS) expect(collectionCount() - c0).toBeLessThanOrEqual(4);
    if (native) expect(collectionCount() - c0).toBeGreaterThan(0);
    // the 64 let go (the last one still in Inf.inf, ended); a collection gives their slots back
    await java.call('keep', '(I)V', [1]);
    await java.call('end', '()V');
    java.jvm.collect();
    expect(openStreamCount()).toBe(jar);
    resetKernelCounts();
    expect(await java.call('leak', '([BI[BI)I', [zArr, z.length, out, 200])).toBe(200 * data.length);
    const counts = kernelCounts();
    expect([counts.handled.inflateOpen, counts.refused.inflateOpen]).toEqual(native ? [200, 0] : [0, 0]);
    java.release();
  }, 300_000);

  it.each([49, 63])('with %i of the slots held, 320 more Inflaters each ended at once all run in C, and the asked-for collections stay few', async (taken) => {
    // the class path's stream holds one of them
    const hold = taken - jar;
    const data = sample(0, 2000, 0xc4);
    const z = u8(deflateSync(data, { level: 6 }));
    const zArr = java.byteArray(z);
    const out = java.byteArray(data.length + 16);
    await java.call('keep', '(I)V', [hold]);
    for (let i = 0; i < hold; i++) {
      await java.open(false);
      await java.read(z, 64, 64, 1);
      await java.call('stash', '(I)V', [i]);
    }
    java.jvm.collect();
    const native = mode !== 'typescript';
    expect(openStreamCount()).toBe(native ? taken : 0);
    resetKernelCounts();
    const c0 = collectionCount();
    expect(await java.call('churn', '([BI[BI)I', [zArr, z.length, out, 320])).toBe(320 * data.length);
    const counts = kernelCounts();
    expect([counts.handled.inflateOpen, counts.refused.inflateOpen]).toEqual(native ? [320, 0] : [0, 0]);
    // Every open leaves fewer than SLOTS_SPARE slots free, and no collection finds a dead Inflater holding a stream (each
    // was ended), so every asked-for collection doubles the step: asks after 16, 48, 112 and 240 opens, the next not before
    // 496. 4 asked for, and at most 2 more for allocation (320 windows of 32 KiB, 10 MiB, past the 8 MiB that makes one due).
    if (!STRESS) expect(collectionCount() - c0).toBeLessThanOrEqual(6);
    await java.call('keep', '(I)V', [1]);
    await java.call('end', '()V');
    java.jvm.collect();
    expect(openStreamCount()).toBe(jar);
    java.release();
  }, 300_000);

  it('an Inflater made and never inflated leaves no native state', async () => {
    const before = openZipStats(java.jvm).inflaters;
    for (let i = 0; i < 50; i++) await java.open(i % 2 === 0);
    expect(openZipStats(java.jvm).inflaters).toBe(before);
    // and the one left in Inf.inf still answers as a new Inflater does, and inflates
    expect((await java.call('adler', '()I')) >>> 0).toBe(1);
    await java.call('reset', '()V');
    const data = sample(0, 3000, 0x1a2);
    const got = await java.read(u8(deflateSync(data)), 512, 4096);
    expect(Buffer.from(got.out).equals(Buffer.from(data))).toBe(true);
    await java.call('end', '()V');
    java.release();
  }, 60_000);

  it('two Inflaters interleaved call by call each read their own stream; after end, a further call throws', async () => {
    const streams = [
      { nowrap: false, z: u8(deflateSync(sample(0, 9000, 0x17), { level: 9 })), data: sample(0, 9000, 0x17) },
      { nowrap: true, z: u8(deflateRawSync(sample(2, 7000, 0x18), { level: 1 })), data: sample(2, 7000, 0x18) },
    ];
    await java.call('keep', '(I)V', [2]);
    for (let k = 0; k < 2; k++) {
      await java.open(streams[k]!.nowrap);
      await java.call('stash', '(I)V', [k]);
    }
    const reads: Read[] = [0, 1].map(() => ({ out: [], adler: 0, finished: false, needsDictionary: false, thrown: null, given: 0, trail: [] }));
    for (let turn = 0; turn < 400 && reads.some((r) => !r.finished && r.thrown === null); turn++) {
      const k = turn % 2;
      const r = reads[k]!;
      if (r.finished) continue;
      await java.call('take', '(I)V', [k]);
      const one = await java.read(streams[k]!.z, 333, 517, 1, r.given);
      r.out.push(...one.out);
      r.trail.push(...one.trail);
      [r.given, r.finished, r.thrown, r.adler] = [one.given, one.finished, one.thrown, one.adler];
    }
    for (let k = 0; k < 2; k++) {
      expect(reads[k]!.finished, `stream ${k}`).toBe(true);
      expect(Buffer.from(reads[k]!.out).equals(Buffer.from(streams[k]!.data)), `stream ${k}`).toBe(true);
      expect(reads[k]!.adler).toBe(streams[k]!.nowrap ? 1 : adler32Of(streams[k]!.data));
    }
    interleaved.set(mode, reads);
    // the first ended: inflate and getAdler on it throw as Java's ensureOpen does; the second still answers
    await java.call('take', '(I)V', [0]);
    await java.call('end', '()V');
    const out = java.byteArray(16);
    await expect(java.call('inflate', '([BII)I', [out, 0, 16])).rejects.toThrow(/NullPointerException/);
    await expect(java.call('adler', '()I')).rejects.toThrow(/NullPointerException/);
    await java.call('take', '(I)V', [1]);
    expect(await java.call('adler', '()I')).toBe(1);
    await java.call('end', '()V');
    java.release();
  }, 120_000);

  it('reset starts the Inflater again, mid-stream and after its end', async () => {
    const data = sample(0, 30_000, 0x5e7);
    const z = u8(deflateSync(data, { level: 6 }));
    const reads: Read[] = [];
    await java.open(false);
    for (let i = 0; i < 6; i++) {
      const whole = i % 2 === 0;
      const got = await java.read(z, 1024, 4096, whole ? Infinity : 3);
      if (whole) {
        expect(got.finished).toBe(true);
        expect(Buffer.from(got.out).equals(Buffer.from(data))).toBe(true);
      }
      reads.push(got);
      await java.call('reset', '()V');
      expect((await java.call('adler', '()I')) >>> 0).toBe(1);
      java.release();
    }
    await java.call('end', '()V');
    resets.set(mode, reads);
  }, 120_000);
});

describe('the three modes', () => {
  it('end every stream alike: the same bytes, Adler-32, flags and exception', () => {
    const ts = results.get('typescript')!;
    for (const mode of ['loop', 'module'] as const) {
      const got = results.get(mode)!;
      expect(got.length).toBe(CASES.length);
      for (let i = 0; i < CASES.length; i++) {
        const what = `${mode}: ${CASES[i]!.name}`;
        // call by call (the trail) only between the two on C streams: the TypeScript inflater decodes ahead
        expect({ ...got[i]!, out: got[i]!.out.length, trail: null }, what).toEqual({ ...ts[i]!, out: ts[i]!.out.length, trail: null });
        if (mode === 'loop') expect(got[i]!.trail, what).toEqual(results.get('module')![i]!.trail);
        expect(Buffer.from(got[i]!.out).equals(Buffer.from(ts[i]!.out)), what).toBe(true);
      }
      // whole reads only: how much one call hands out mid-stream is the decoder's own (the TypeScript one decodes ahead)
      const whole = (m: KernelMode): Read[] => resets.get(m)!.filter((_, k) => k % 2 === 0).map((r) => ({ ...r, trail: [] }));
      expect(whole(mode)).toEqual(whole('typescript'));
      if (mode === 'loop') expect(resets.get(mode)).toEqual(resets.get('module'));
    }
    expect(interleaved.get('loop')).toEqual(interleaved.get('module'));
    expect(interleaved.get('typescript')!.map((r) => ({ ...r, trail: [] }))).toEqual(interleaved.get('module')!.map((r) => ({ ...r, trail: [] })));
    // the corpus reaches DataFormatException
    expect(ts.filter((r) => r.thrown?.startsWith('java.util.zip.DataFormatException')).length).toBeGreaterThan(30);
  });
});

describe('streams and their JVMs', () => {
  it('disposing a JVM closes its streams (its class path\'s too) and only its own; a JVM that cannot be built opens none', async () => {
    const opts = options();
    const first = await Java.boot(jvmInMode('module', opts));
    const second = await Java.boot(new Jvm({ ...opts, native: first.jvm.module!, typescriptThreads: true }));
    const data = sample(2, 50_000, 0x2);
    const z = u8(deflateSync(data, { level: 9 }));
    const before = openStreamCount();
    await first.open(false);
    await first.read(z, 512, 1024, 4);
    await second.open(false);
    const part = await second.read(z, 512, 1024, 4);
    expect(openStreamCount()).toBe(before + 2);

    // the first JVM's class path stream is among `before`, and goes with it
    expect(jarStream(first.jvm)).not.toBeNull();
    expect(jarStream(second.jvm)).not.toBeNull();
    first.release();
    first.jvm.dispose();
    // its Inflater's stream and its class path's closed
    expect(jarStream(first.jvm)).toBeNull();
    expect(openStreamCount()).toBe(before);
    second.jvm.collect();

    const rest = await second.read(z, 512, 1024, Infinity, part.given);
    expect(rest.thrown).toBeNull();
    expect(rest.finished).toBe(true);
    expect(Buffer.from([...part.out, ...rest.out]).equals(Buffer.from(data))).toBe(true);

    expect(() => new Jvm({ ...opts, bootJars: [Uint8Array.of(1, 2, 3)], native: second.jvm.module!, typescriptThreads: true })).toThrow();
    expect(openStreamCount()).toBe(before);

    await second.call('end', '()V');
    expect(openStreamCount()).toBe(before - 1);
    second.release();
    second.jvm.dispose();
  }, 120_000);
});
