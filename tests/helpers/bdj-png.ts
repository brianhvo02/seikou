/*
 * Original code for Seikou: PNG images for BD-J tests: random ones made here (rows of random filtered bytes, zlib and
 * CRC from Node), and a decode of one through the class library as libbluray's toolkit images decode them
 * (FileImageSource into a BDImageConsumer), on a thread of the caller's JVM. Each decode makes an Inflater the class
 * library never ends.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { deflateSync } from 'node:zlib';
import { Invoke } from '@seikou/bdj/jvm/interpreter';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass, JMethod } from '@seikou/bdj/jvm/loader';
import { ints } from '@seikou/bdj/jvm/object';
import type { JThread } from '@seikou/bdj/jvm/threads';
import type { JArray, JObject, JValue } from '@seikou/bdj/jvm/values';

const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
const u32 = (v: number): number[] => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** A PNG of random filtered rows (`r` a generator of numbers in [0, 1)): crc and zlib from Node. */
export function randomPng(r: () => number, opts: { colorType: number; depth: number; interlace: boolean; trns: boolean }): Uint8Array {
  const width = int(r, 1, 64);
  const height = int(r, 1, 9);
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[opts.colorType]!;
  const bpp = channels * opts.depth;
  const passes = opts.interlace
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  const raw: number[] = [];
  for (const [c0, r0, ci, ri] of passes) {
    const cols = Math.ceil((width - c0!) / ci!);
    if (cols <= 0) continue;
    for (let y = r0!; y < height; y += ri!) {
      raw.push(int(r, 0, 4));
      for (let k = 0; k < Math.ceil((cols * bpp) / 8); k++) raw.push(int(r, 0, 255));
    }
  }
  const chunks: Uint8Array[] = [];
  const chunk = (type: string, data: ArrayLike<number>): void => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let k = 0; k < 4; k++) out[4 + k] = type.charCodeAt(k);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    chunks.push(out);
  };
  chunk('IHDR', [...u32(width), ...u32(height), opts.depth, opts.colorType, 0, 0, opts.interlace ? 1 : 0]);
  if (opts.colorType === 3) chunk('PLTE', Array.from({ length: 3 * (1 << opts.depth) }, () => int(r, 0, 255)));
  if (opts.trns) {
    if (opts.colorType === 3) chunk('tRNS', Array.from({ length: int(r, 1, 1 << opts.depth) }, () => int(r, 0, 255)));
    else if (opts.colorType === 2) chunk('tRNS', Array.from({ length: 6 }, () => (opts.depth === 8 ? pick(r, [0, int(r, 0, 255)]) : int(r, 0, 255))));
    else if (opts.colorType === 0) chunk('tRNS', [0, int(r, 0, (1 << Math.min(opts.depth, 8)) - 1)]);
  }
  chunk('IDAT', deflateSync(Uint8Array.from(raw)));
  chunk('IEND', []);
  const total = chunks.reduce((n, c) => n + c.length, 8);
  const png = new Uint8Array(total);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let at = 8;
  for (const c of chunks) {
    png.set(c, at);
    at += c.length;
  }
  return png;
}

/**
 * Runs `m` with `args` on a new thread of `jvm` (initialising `init`, by default `m`'s class, first) until the thread
 * ends, and answers the thread: its `result`, or its `uncaught` exception. Throws if it never ends.
 */
export async function runOnThread(jvm: Jvm, m: JMethod, args: readonly JValue[], init: JClass = m.cls): Promise<JThread> {
  const t = jvm.threads.spawnWith(jvm.mainThread, (t) =>
    jvm.withInit(t, init, () =>
      new Invoke(m, args, (ret) => {
        t.result = ret;
        return undefined;
      }),
    ),
  );
  const ended = new AbortController();
  t.onTerminate = () => ended.abort();
  let outcome = t.state === 'terminated' ? 'idle' : await jvm.threads.run(ended.signal);
  while (outcome === 'idle' && t.state !== 'terminated' && jvm.threads.timersPending) {
    await jvm.threads.nextTimer();
    outcome = await jvm.threads.run(ended.signal);
  }
  t.onTerminate = null;
  if (t.state !== 'terminated') throw new Error(`${m.cls.name}.${m.name}${m.desc} did not finish (${outcome})`);
  return t;
}

/** What decodePng needs of a test's JVM: object-making and calls whose results it keeps alive while it needs them. */
export interface PngJava {
  readonly jvm: Jvm;
  /** Keeps `v` alive across the JVM's collections (until the caller lets go). */
  keep<T>(v: T): T;
  /** A new instance of `cls` through its constructor `desc`, kept alive. */
  construct(cls: string, desc: string, args: readonly JValue[]): Promise<JObject>;
  /** Runs `cls.key` (instance methods take the receiver first) to its end; what it answers is the decode's. */
  call(cls: string, key: string, args: readonly JValue[]): Promise<unknown>;
}

/**
 * Decodes `png` written at `path` in the JVM's Vfs, the way libbluray's toolkit images do (FileImageSource into a
 * BDImageConsumer), on a thread of the caller's: what addConsumer and doFetch answered, and the image's size, status
 * and pixels (null with no back buffer). The JVM needs `awt.toolkit` set to java.awt.BDToolkit.
 */
export async function decodePng(java: PngJava, png: Uint8Array, path: string): Promise<unknown> {
  const jvm = java.jvm;
  const vfs = jvm.opts.vfs!;
  const h = vfs.open(path, 'w')!;
  vfs.write(h, png, 0, png.length);
  vfs.close(h);
  const src = await java.construct('sun/awt/image/FileImageSource', '(Ljava/lang/String;)V', [java.keep(jvm.heap.newString(path))]);
  const image = await java.construct('java/awt/BDImageConsumer', '(Ljava/awt/image/ImageProducer;)V', [src]);
  jvm.setField(src, 'awaitingFetch', 'Z', 1); // fetch here, not on an ImageFetcher thread
  const added = await java.call('sun/awt/image/InputStreamImageSource', 'addConsumer(Ljava/awt/image/ImageConsumer;)V', [src, image]);
  const fetched = await java.call('sun/awt/image/InputStreamImageSource', 'doFetch()V', [src]);
  const buf = jvm.getField(image, 'backBuffer', '[I') as JArray | null;
  return {
    added,
    fetched,
    width: jvm.getField(image, 'width', 'I'),
    height: jvm.getField(image, 'height', 'I'),
    status: jvm.getField(image, 'status', 'I'),
    buf: buf ? [...ints(buf)] : null,
  };
}
