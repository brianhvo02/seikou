/*
 * Original code for Seikou: tests of the block of memory and its allocator.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Block, HEADER_BYTES, memoryBacking } from './block';
import { Jvm } from './jvm';
import { classForId } from './store';
import {
  BITMAP_BYTES_PER_BYTE,
  HEAP_ALLOCATIONS,
  HEAP_HEADER_BYTES,
  HEAP_HEADS,
  HEAP_LARGE_HEAD,
  HEAP_LIMIT,
  HEAP_LIVE_AFTER,
  HEAP_ROOM,
  HEAP_MARKS,
  HEAP_MARKS_BYTES,
  HEAP_MAX,
  HEAP_SIZE,
  HEAP_STARTS,
  HEAP_STARTS_BYTES,
  HEAP_TOP,
  HEAP_USED,
} from './native/layout';
import { VirtualClock, assembleClass } from '../../../../tests/helpers/jvm-asm';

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

const round8 = (n: number): number => (n + 7) & ~7;

/** How many of the `length` bytes from `at` are not `value`, counted in a plain loop so a test needs one `expect`. */
function mismatches(b: Block, at: number, length: number, value: number): number {
  let count = 0;
  for (let k = 0; k < length; k++) if (b.i8[at + k] !== value) count++;
  return count;
}

describe('Block', () => {
  it('has a 16-byte header', () => {
    expect(HEADER_BYTES).toBe(16);
  });

  it('hands out zeroed, aligned, disjoint spans, never at 0', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    const spans: [number, number][] = [];
    for (const n of [16, 24, 1, 100, 256, 300, 8]) {
      const at = b.alloc(n);
      expect(at).toBeGreaterThan(0);
      expect(at % 8).toBe(0);
      for (let i = 0; i < round8(n); i++) expect(b.i8[at + i]).toBe(0);
      b.i8.fill(0x55, at, at + round8(n));
      spans.push([at, round8(n)]);
    }
    spans.sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < spans.length; i++) expect(spans[i - 1]![0] + spans[i - 1]![1]).toBeLessThanOrEqual(spans[i]![0]);
  });

  it('reuses a freed span for a same-size allocation, zeroed', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    b.alloc(32);
    const at = b.alloc(48);
    b.i8.fill(0x77, at, at + 48);
    b.free(at, 48);
    const again = b.alloc(48);
    expect(again).toBe(at);
    for (let i = 0; i < 48; i++) expect(b.i8[again + i]).toBe(0);
    const big = b.alloc(1000);
    b.i8.fill(1, big, big + 1000);
    b.free(big, 1000);
    const bigAgain = b.alloc(1000);
    expect(bigAgain).toBe(big);
    for (let i = 0; i < 1000; i++) expect(b.i8[bigAgain + i]).toBe(0);
  });

  it('reports the offset just past the last byte ever handed out', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    const start = b.highWater;
    const a = b.alloc(40);
    expect(b.highWater).toBe(a + 40);
    b.free(a, 40);
    expect(b.highWater).toBe(a + 40);
    expect(start).toBeLessThanOrEqual(a);
  });

  it('knows exactly the starts of live objects', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    const at = b.alloc(40);
    expect(b.isObject(at)).toBe(true);
    expect(b.isObject(at - 8)).toBe(false);
    expect(b.isObject(at + 8)).toBe(false);
    expect(b.isObject(at + 4)).toBe(false);
    b.free(at, 40);
    expect(b.isObject(at)).toBe(false);
  });

  it('answers false for any number that is not an object', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    const at = b.alloc(16);
    for (const x of [-8, -1, 0, 0.5, at + 0.5, NaN, Infinity, -Infinity, 1e12, 2 ** 32 + at, b.i8.length, b.i8.length + 8]) {
      expect(b.isObject(x)).toBe(false);
    }
  });

  it('grows past the initial size and keeps earlier contents and views current', () => {
    const b = new Block({ initialBytes: 256, maxBytes: 1 << 20 });
    const first = b.alloc(64);
    b.i32[first >> 2] = 0x1234567;
    b.f64[(first + 8) >> 3] = 2.5;
    const before = b.i8.length;
    const second = b.alloc(1000);
    expect(second).toBeGreaterThan(0);
    expect(b.i8.length).toBeGreaterThan(before);
    expect(b.i32.length * 4).toBe(b.i8.length);
    expect(b.i32[first >> 2]).toBe(0x1234567);
    expect(b.f64[(first + 8) >> 3]).toBe(2.5);
    expect(b.isObject(first)).toBe(true);
    expect(b.isObject(second)).toBe(true);
    for (const v of [b.u16, b.i16, b.u32, b.f32, b.i64]) expect(v.buffer).toBe(b.i8.buffer);
  });

  it('returns 0 past maxBytes and changes nothing', () => {
    // room for 1024 bytes of objects beside the header and the bitmaps
    const max = Block.maxFor(1024);
    const b = new Block({ initialBytes: 256, maxBytes: max });
    const unchanged = (n: number): void => {
      const used = b.usedBytes;
      const len = b.i8.length;
      expect(b.alloc(n)).toBe(0);
      expect(b.usedBytes).toBe(used);
      expect(b.i8.length).toBe(len);
    };
    unchanged(2000);
    let last = 1;
    for (let i = 0; i < 100 && last !== 0; i++) last = b.alloc(64);
    expect(last).toBe(0);
    expect(b.i8.length).toBeLessThanOrEqual(max);
    unchanged(64);
  });

  it('refuses sizes it cannot hold without wrapping', () => {
    const b = new Block({ initialBytes: 256, maxBytes: 1 << 20 });
    for (const n of [2 ** 31, 2 ** 32 + 16, (1 << 20) + 1, -5, NaN, Infinity, -Infinity, 2 ** 53]) {
      const used = b.usedBytes;
      const len = b.i8.length;
      expect(b.alloc(n)).toBe(0);
      expect(b.usedBytes).toBe(used);
      expect(b.i8.length).toBe(len);
    }
    // a zero-byte request still gets the smallest span
    const z = b.alloc(0);
    expect(z).toBeGreaterThan(0);
    expect(b.usedBytes).toBe(8);
  });

  it('rounds the maximum down to a multiple of 8', () => {
    const max = HEAP_HEADER_BYTES + 32768;
    const b = new Block({ initialBytes: 64, maxBytes: max + 1 });
    expect(b.alloc(max + 1)).toBe(0);
    let n = 0;
    while (b.alloc(8) !== 0) n++;
    expect(b.i8.length).toBe(max);
    // every byte past the header and the bitmaps, which are sized for the maximum
    expect(n).toBe((max - b.firstObject) / 8);
    expect(b.firstObject).toBe(HEAP_HEADER_BYTES + 2 * Math.ceil(Math.ceil(max / BITMAP_BYTES_PER_BYTE) / 8) * 8);
  });

  it('refuses frees that are not an allocation start', () => {
    const b = new Block({ initialBytes: 1024, maxBytes: 1 << 20 });
    const at = b.alloc(32);
    expect(() => b.free(at + 8, 24)).toThrow(Error);
    expect(() => b.free(0, 8)).toThrow(Error);
    expect(() => b.free(NaN, 8)).toThrow(Error);
    b.free(at, 32);
    expect(() => b.free(at, 32)).toThrow(Error);
    expect(b.usedBytes).toBe(0);
    const x = b.alloc(32);
    const y = b.alloc(32);
    expect(x).not.toBe(y);
  });

  it('walks every live allocation in order, and lets the walk free the one it is given', () => {
    const b = new Block({ initialBytes: 64, maxBytes: 1 << 21 });
    const next = rng(777);
    const live = new Map<number, number>();
    for (let i = 0; i < 2000; i++) {
      const n = 1 + Math.floor(next() * 600);
      live.set(b.alloc(n), n);
    }
    for (const [at, n] of [...live].filter(() => next() < 0.5)) {
      b.free(at, n);
      live.delete(at);
    }
    const seen: number[] = [];
    b.objects((at) => seen.push(at));
    expect(seen).toEqual([...live.keys()].sort((x, y) => x - y));
    const freed: number[] = [];
    b.objects((at) => {
      if (next() < 0.5) {
        b.free(at, live.get(at)!);
        freed.push(at);
      }
    });
    const after: number[] = [];
    b.objects((at) => after.push(at));
    expect(after).toEqual(seen.filter((at) => !freed.includes(at)));
    const empty = new Block({ initialBytes: 64, maxBytes: Block.maxFor(1024) });
    empty.objects(() => { throw new Error('no objects'); });
  });

  it('keeps live allocations disjoint over random allocations and frees', () => {
    const b = new Block({ initialBytes: 1024, maxBytes: 1 << 24 });
    const next = rng(12345);
    const live = new Map<number, { n: number; fill: number }>();
    let sum = 0;
    let counter = 0;
    for (let i = 0; i < 10000; i++) {
      if (live.size > 0 && next() < 0.45) {
        const keys = [...live.keys()];
        const at = keys[Math.floor(next() * keys.length)]!;
        const { n, fill } = live.get(at)!;
        expect(mismatches(b, at, round8(n), fill)).toBe(0);
        b.free(at, n);
        live.delete(at);
        sum -= round8(n);
        expect(b.isObject(at)).toBe(false);
      } else {
        const n = next() < 0.8 ? 1 + Math.floor(next() * 256) : 257 + Math.floor(next() * 2000);
        const at = b.alloc(n);
        expect(at).toBeGreaterThan(0);
        expect(live.has(at)).toBe(false);
        expect(mismatches(b, at, round8(n), 0)).toBe(0);
        const fill = (++counter % 127) + 1;
        b.i8.fill(fill, at, at + round8(n));
        live.set(at, { n, fill });
        sum += round8(n);
      }
      expect(b.usedBytes).toBe(sum);
    }
    for (const [at, { n, fill }] of live) {
      expect(b.isObject(at)).toBe(true);
      expect(mismatches(b, at, round8(n), fill)).toBe(0);
    }
  });

  it('keeps all of its state in the block: a block attached to the same bytes allocates next what it would', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const next = rng(seed);
      const b = new Block({ initialBytes: 4096, maxBytes: 1 << 22 });
      const live = new Map<number, number>();
      const steps = 200 + Math.floor(next() * 2000);
      for (let i = 0; i < steps; i++) {
        if (live.size > 0 && next() < 0.4) {
          const keys = [...live.keys()];
          const at = keys[Math.floor(next() * keys.length)]!;
          b.free(at, live.get(at)!);
          live.delete(at);
        } else {
          const n = next() < 0.8 ? Math.floor(next() * 257) : 257 + Math.floor(next() * 3000);
          live.set(b.alloc(n), n);
        }
      }
      // a copy of the bytes, attached: it must answer and allocate exactly as the original does
      const copy = Block.attach(b.i8.buffer.slice(0) as ArrayBuffer);
      expect(copy.usedBytes).toBe(b.usedBytes);
      expect(copy.highWater).toBe(b.highWater);
      expect(copy.i8.length).toBe(b.i8.length);
      let disagree = 0;
      for (let at = 0; at < b.highWater + 64; at += 8) if (copy.isObject(at) !== b.isObject(at)) disagree++;
      expect(disagree).toBe(0);
      const walked: number[] = [];
      copy.objects((at) => walked.push(at));
      expect(walked).toEqual([...live.keys()].sort((x, y) => x - y));
      for (let i = 0; i < 300; i++) {
        const n = next() < 0.7 ? Math.floor(next() * 257) : 257 + Math.floor(next() * 3000);
        expect(copy.alloc(n)).toBe(b.alloc(n));
      }
      expect(copy.usedBytes).toBe(b.usedBytes);
      // and one attached to the very same bytes sees, and makes, the same changes
      const same = Block.attach(b.i8.buffer as ArrayBuffer);
      const at = same.alloc(40);
      expect(b.isObject(at)).toBe(true);
      expect(b.usedBytes).toBe(same.usedBytes);
      expect(b.highWater).toBe(same.highWater);
      b.free(at, 40);
      expect(same.isObject(at)).toBe(false);
      expect(same.alloc(40)).toBe(at);
    }
  });

  it('maxFor gives the maximum whose objects can take exactly the room asked for', () => {
    for (const room of [8, 1024, 1 << 20, 33 * (1 << 20) + 512 * 1024, 100 * (1 << 20) + 8]) {
      const max = Block.maxFor(room);
      const b = new Block({ initialBytes: 64, maxBytes: max });
      expect(b.maxBytes).toBe(max);
      expect(max - b.firstObject).toBe(room);
    }
  });

  it('attaching reads the header and changes nothing', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    b.alloc(24);
    b.free(b.alloc(300), 300);
    const before = b.i8.slice();
    Block.attach(b.i8.buffer as ArrayBuffer);
    expect(b.i8).toEqual(before);
  });

  it('refuses to attach to bytes whose header does not describe them', () => {
    const b = new Block({ initialBytes: 4096, maxBytes: 1 << 20 });
    expect(() => Block.attach(new ArrayBuffer(4096))).toThrow(Error);
    expect(() => Block.attach(b.i8.buffer.slice(0, 2048) as ArrayBuffer)).toThrow(Error);
    // a length that is not a multiple of 8 gets the same plain refusal, not a typed array's RangeError
    const odd = (): Block => Block.attach(b.i8.buffer.slice(0, b.i8.length - 3) as ArrayBuffer);
    expect(odd).toThrow(/not a block/);
    expect(odd).not.toThrow(RangeError);
    const spoiled = (word: number, value: number): void => {
      const copy = b.i8.buffer.slice(0) as ArrayBuffer;
      new Int32Array(copy)[word >>> 2] = value;
      expect(() => Block.attach(copy)).toThrow(/not a block/);
    };
    spoiled(HEAP_LARGE_HEAD, 12); // inside the header, and not 8-aligned
    spoiled(HEAP_LARGE_HEAD, b.highWater + 8); // past the top
    spoiled(HEAP_LIVE_AFTER, -8);
    spoiled(HEAP_LIMIT, -1);
    spoiled(HEAP_ALLOCATIONS, -1);
    // the room alone may be below 0 (the reserve was used)
    const copy = b.i8.buffer.slice(0) as ArrayBuffer;
    new Int32Array(copy)[HEAP_ROOM >>> 2] = -64;
    expect(() => Block.attach(copy)).not.toThrow();
  });

  it('on a memory longer than the block\'s maximum, refuses a header whose top or a list head passes its own size', () => {
    // a maximum that is not a whole number of pages: the memory, in pages, is longer than the block may be
    const max = Block.maxFor(100_000) + 8;
    const memory = new WebAssembly.Memory({ initial: Math.ceil(max / 65536), maximum: Math.ceil(max / 65536) });
    const b = new Block({ initialBytes: max, maxBytes: max, backing: memoryBacking(memory) });
    expect(b.i32[HEAP_SIZE >>> 2]).toBe(b.maxBytes);
    expect(memory.buffer.byteLength).toBeGreaterThan(b.maxBytes);
    expect(() => Block.attach(memoryBacking(memory))).not.toThrow();
    const size = b.i32[HEAP_SIZE >>> 2]!;
    const spoiled = (word: number, value: number): void => {
      const keep = b.i32[word >>> 2]!;
      b.i32[word >>> 2] = value;
      expect(() => Block.attach(memoryBacking(memory))).toThrow(/not a block/);
      b.i32[word >>> 2] = keep;
    };
    spoiled(HEAP_TOP, size + 8); // inside the memory, but past the block's own size
    spoiled(HEAP_LARGE_HEAD, size + 8);
    spoiled(HEAP_HEADS + 4 * 2, size);
  });

  it('reserves the two bitmaps, sized for the maximum, before the first object, outside the used bytes', () => {
    const max = 1 << 20;
    const b = new Block({ initialBytes: 64, maxBytes: max });
    const at = b.alloc(8);
    expect(at).toBeGreaterThanOrEqual(HEAP_HEADER_BYTES + 2 * (max / BITMAP_BYTES_PER_BYTE));
    expect(b.usedBytes).toBe(8);
    expect(b.u32[HEAP_STARTS >>> 2]).toBe(HEAP_HEADER_BYTES);
    expect(b.u32[HEAP_STARTS_BYTES >>> 2]).toBe(max / BITMAP_BYTES_PER_BYTE);
    expect(b.u32[HEAP_MARKS >>> 2]).toBe(HEAP_HEADER_BYTES + max / BITMAP_BYTES_PER_BYTE);
    expect(b.u32[HEAP_MARKS_BYTES >>> 2]).toBe(max / BITMAP_BYTES_PER_BYTE);
    expect(b.u32[HEAP_TOP >>> 2]).toBe(at + 8);
    expect(b.u32[HEAP_USED >>> 2]).toBe(8);
    expect(b.u32[HEAP_SIZE >>> 2]).toBe(b.i8.length);
    expect(b.u32[HEAP_MAX >>> 2]).toBe(max);
  });
});

describe('class layout facts', () => {
  const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
  const newJvm = (): Jvm => {
    const clock = new VirtualClock();
    return new Jvm({
      bootJars: [
        jar('../../../bdj-classlib/libbluray-j2se.jar'),
        jar('../../../bdj-classlib/libbluray-awt-j2se.jar'),
        jar('../../../bdj-classlib/rt-bdj.jar'),
      ],
      nowMs: clock.nowMs,
      setTimer: clock.setTimer,
      stdout: () => {},
      stderr: () => {},
    });
  };

  it('names the reference slots, the superclass first, and gives each class its own id in the heap\'s table', () => {
    const jvm = newJvm();
    const a = jvm.loader.define('A', assembleClass('A', [], [], 'java/lang/Object', { instanceFields: [['x', 'I'], ['o', 'Ljava/lang/Object;'], ['l', 'J'], ['a', '[I']] }), null, null);
    expect([...a.refSlots]).toEqual([1, 3]);
    const b = jvm.loader.define('B', assembleClass('B', [], [], 'A', { instanceFields: [['p', 'F'], ['q', 'Ljava/lang/String;']] }), null, null);
    expect([...b.refSlots]).toEqual([1, 3, 5]);
    const arr = jvm.loader.arrayOf(a);
    expect(arr.refSlots.length).toBe(0);
    expect(jvm.loader.primitive('I').refSlots.length).toBe(0);
    for (const c of [a, b, arr]) {
      expect(c.classId).toBeGreaterThan(0);
      expect(classForId(c.classId)).toBe(c);
    }
    expect(b.classId).not.toBe(a.classId);
    const ids = jvm.loader.classById.map((c) => c.classId);
    expect(new Set(ids).size).toBe(ids.length);
    jvm.loader.classById.forEach((c) => expect(classForId(c.classId)).toBe(c));
  });
});
