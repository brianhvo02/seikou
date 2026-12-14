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
import { Block, HEADER_BYTES } from './block';
import { Jvm } from './jvm';
import { classForId } from './store';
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
    const b = new Block({ initialBytes: 256, maxBytes: 1024 });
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
    expect(b.i8.length).toBeLessThanOrEqual(1024);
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
    const b = new Block({ initialBytes: 64, maxBytes: 1001 });
    expect(b.alloc(1001)).toBe(0);
    let n = 0;
    while (b.alloc(8) !== 0) n++;
    expect(b.i8.length).toBe(1000);
    expect(n).toBe((1000 - 8) / 8);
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
    const b = new Block({ initialBytes: 64, maxBytes: 1 << 20 });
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
    const empty = new Block({ initialBytes: 64, maxBytes: 1024 });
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
