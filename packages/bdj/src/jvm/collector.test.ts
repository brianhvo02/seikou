/*
 * Original code for Seikou: tests of the mark-and-sweep collector, on objects built by hand in a block.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { Block } from './block';
import { Collector, objectBytes, type ObjectShape, type RootSource } from './collector';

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

const round8 = (n: number): number => Math.ceil(n / 8) * 8;

const NODE = 1; // two slots, slot 1 a reference
const INTS = 2; // int[]
const REFS = 3; // Object[]
const PLAIN = 4; // three slots, no references
const PAIR = 5; // three slots, slots 0 and 2 references
const LONGS = 6; // long[]

const shape = (slots: number, refSlots: number[], elementBytes = 0, refElements = false): ObjectShape => ({
  slots,
  refSlots: Int32Array.from(refSlots),
  elementBytes,
  refElements,
});

const SHAPES = new Map<number, ObjectShape>([
  [NODE, shape(2, [1])],
  [INTS, shape(0, [], 4)],
  [REFS, shape(0, [], 4, true)],
  [PLAIN, shape(3, [])],
  [PAIR, shape(3, [0, 2])],
  [LONGS, shape(0, [], 8)],
]);
const shapeOf = (id: number): ObjectShape | undefined => SHAPES.get(id);

const newBlock = (max = 1 << 24): Block => new Block({ initialBytes: 4096, maxBytes: max });

function make(b: Block, id: number, length = 0): number {
  const s = SHAPES.get(id);
  const at = b.alloc(objectBytes(s ?? shape(0, []), length));
  expect(at).toBeGreaterThan(0);
  b.u32[at >>> 2] = id;
  b.u32[(at >>> 2) + 3] = length;
  return at;
}
const setField = (b: Block, at: number, slot: number, v: number): void => {
  b.u32[(at + 16 + 8 * slot) >>> 2] = v;
};
const setElem = (b: Block, at: number, i: number, v: number): void => {
  b.u32[(at + 16 + 4 * i) >>> 2] = v;
};
const setHash = (b: Block, at: number, hash: number): void => {
  b.u32[(at >>> 2) + 1] = hash & 0x7fffffff;
};

function rootsOf(exact: number[], maybe: number[] = []): RootSource {
  return {
    roots(e, m) {
      for (const x of exact) e(x);
      for (const x of maybe) m(x);
    },
  };
}

function liveSet(b: Block): Set<number> {
  const s = new Set<number>();
  b.objects((at) => s.add(at));
  return s;
}

function sizeOf(b: Block, at: number): number {
  const s = SHAPES.get(b.u32[at >>> 2]!)!;
  return round8(objectBytes(s, b.u32[(at >>> 2) + 3]!));
}

describe('objectBytes', () => {
  it('sizes objects by slots and arrays by elements', () => {
    expect(objectBytes(SHAPES.get(NODE)!, 0)).toBe(32);
    expect(objectBytes(SHAPES.get(INTS)!, 3)).toBe(28);
    expect(objectBytes(SHAPES.get(LONGS)!, 2)).toBe(32);
    expect(objectBytes(SHAPES.get(REFS)!, 0)).toBe(16);
  });
});

describe('Collector', () => {
  it('keeps a chain reachable from an exact root and frees an unreachable cycle', () => {
    const b = newBlock();
    const a = make(b, NODE);
    const c = make(b, NODE);
    const d = make(b, NODE);
    setField(b, a, 1, c);
    setField(b, c, 1, d);
    const x = make(b, NODE);
    const y = make(b, NODE);
    setField(b, x, 1, y);
    setField(b, y, 1, x);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([a]));
    const freed = col.collect();
    expect(freed).toBe(64);
    expect(liveSet(b)).toEqual(new Set([a, c, d]));
    expect(b.usedBytes).toBe(96);
  });

  it('keeps a reference array\'s elements', () => {
    const b = newBlock();
    const arr = make(b, REFS, 3);
    const p = make(b, PLAIN);
    const q = make(b, PLAIN);
    const r = make(b, PLAIN);
    setElem(b, arr, 0, p);
    setElem(b, arr, 2, q);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([arr]));
    col.collect();
    expect(liveSet(b)).toEqual(new Set([arr, p, q]));
    expect(b.isObject(r)).toBe(false);
  });

  it('keeps nothing through an int[] whose elements equal live offsets, nor through a plain field', () => {
    const b = newBlock();
    const ints = make(b, INTS, 2);
    const plain = make(b, PLAIN);
    const p = make(b, PLAIN);
    const q = make(b, PLAIN);
    setElem(b, ints, 0, p);
    setElem(b, ints, 1, q);
    setField(b, plain, 0, p);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([ints, plain]));
    col.collect();
    expect(liveSet(b)).toEqual(new Set([ints, plain]));
  });

  it('keeps an object a maybe root names, and nothing for a maybe inside an object or in freed space', () => {
    const b = newBlock();
    const kept = make(b, NODE);
    const inner = make(b, NODE);
    const gone = make(b, PLAIN);
    b.free(gone, objectBytes(SHAPES.get(PLAIN)!, 0));
    const other = make(b, INTS, 10);
    expect(other).not.toBe(gone);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([], [kept, inner + 8, inner + 4, gone, 3.5, -8, 1e12, NaN, 0]));
    const freed = col.collect();
    expect(liveSet(b)).toEqual(new Set([kept]));
    expect(freed).toBe(32 + 56);
    expect(b.isObject(other)).toBe(false);
  });

  it('marks a 100,000-node list without recursion', () => {
    const b = newBlock(1 << 26);
    const nodes: number[] = [];
    for (let i = 0; i < 100_000; i++) nodes.push(make(b, NODE));
    for (let i = 0; i + 1 < nodes.length; i++) setField(b, nodes[i]!, 1, nodes[i + 1]!);
    const loose = make(b, NODE);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([nodes[0]!]));
    expect(col.collect()).toBe(32);
    expect(b.isObject(loose)).toBe(false);
    expect(liveSet(b).size).toBe(100_000);
  });

  it('handles a self-referencing object', () => {
    const b = newBlock();
    const kept = make(b, NODE);
    setField(b, kept, 1, kept);
    const lost = make(b, NODE);
    setField(b, lost, 1, lost);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([kept]));
    expect(col.collect()).toBe(32);
    expect(liveSet(b)).toEqual(new Set([kept]));
  });

  it('keeps an object reached by both an exact and a maybe root, once', () => {
    const b = newBlock();
    const o = make(b, NODE);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([o], [o]));
    col.addRoots(rootsOf([o]));
    expect(col.collect()).toBe(0);
    expect(liveSet(b)).toEqual(new Set([o]));
    expect(b.u32[(o >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col.marksClear()).toBe(true);
  });

  it('keeps identity hashes and leaves no mark bit set', () => {
    const b = newBlock();
    const a = make(b, NODE);
    const c = make(b, NODE);
    setField(b, a, 1, c);
    setHash(b, a, 0x7fffffff);
    setHash(b, c, 0x12345678);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([a]));
    col.collect();
    expect(b.u32[(a >>> 2) + 1]).toBe(0x7fffffff);
    expect(b.u32[(c >>> 2) + 1]).toBe(0x12345678);
  });

  it('frees nothing on a second collection in a row', () => {
    const b = newBlock();
    const a = make(b, NODE);
    make(b, PLAIN);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([a]));
    expect(col.collect()).toBe(40);
    expect(col.collect()).toBe(0);
    expect(liveSet(b)).toEqual(new Set([a]));
  });

  it('calls onFree once for each freed object, before it is freed, and never for a survivor', () => {
    const b = newBlock();
    const a = make(b, NODE);
    const x = make(b, PLAIN);
    const y = make(b, INTS, 5);
    const z = make(b, REFS, 1);
    setElem(b, z, 0, a);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([a]));
    const seen: number[] = [];
    col.collect((at) => {
      expect(b.isObject(at)).toBe(true);
      seen.push(at);
    });
    expect(seen.sort((p, q) => p - q)).toEqual([x, y, z].sort((p, q) => p - q));
  });

  it('throws for an exact root that is not an object, naming the value, and stays usable', () => {
    const b = newBlock();
    const a = make(b, NODE);
    const c = make(b, NODE);
    setField(b, a, 1, c);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([a, 0, a + 8]));
    expect(() => col.collect()).toThrow(String(a + 8));
    expect(liveSet(b)).toEqual(new Set([a, c]));
    for (const at of [a, c]) expect(b.u32[(at >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col.marksClear()).toBe(true);
  });

  it('throws for a field holding something that is not an object, naming holder, class and value', () => {
    const b = newBlock();
    const a = make(b, NODE);
    setField(b, a, 1, 12344);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([a]));
    expect(() => col.collect()).toThrow(new RegExp(`${a}.*${NODE}.*12344`));
    expect(b.u32[(a >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col.marksClear()).toBe(true);
    const arr = make(b, REFS, 1);
    setElem(b, arr, 0, arr + 8);
    setField(b, a, 1, 0);
    const col2 = new Collector(b, shapeOf);
    col2.addRoots(rootsOf([arr]));
    expect(() => col2.collect()).toThrow(new RegExp(`${arr}.*${REFS}.*${arr + 8}`));
    for (const at of [a, arr]) expect(b.u32[(at >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col2.marksClear()).toBe(true);
  });

  it('throws for an object whose class has no shape, whether marked or swept', () => {
    const b = newBlock();
    const odd = make(b, 99);
    const col = new Collector(b, shapeOf);
    col.addRoots(rootsOf([odd]));
    expect(() => col.collect()).toThrow(new RegExp(`${odd}.*99`));
    const b2 = newBlock();
    const kept = make(b2, NODE);
    const odd2 = make(b2, 77);
    const after = make(b2, NODE);
    const col2 = new Collector(b2, shapeOf);
    col2.addRoots(rootsOf([kept, after]));
    expect(() => col2.collect()).toThrow(new RegExp(`${odd2}.*77`));
    for (const at of [kept, after]) expect(b2.u32[(at >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col2.marksClear()).toBe(true);
  });

  it('throws for an unreachable array whose length runs past the block, freeing nothing and leaving no mark', () => {
    for (const stress of [false, true]) {
      const b = newBlock();
      const kept = make(b, NODE);
      const bad = make(b, INTS, 2);
      const after = make(b, PLAIN);
      b.i8.fill(0x42, after + 16, after + 40);
      setField(b, kept, 1, 0);
      b.u32[(bad >>> 2) + 3] = 0x7fffffff;
      const col = new Collector(b, shapeOf);
      col.stress = stress;
      col.addRoots(rootsOf([kept, after]));
      expect(() => col.collect()).toThrow(new RegExp(`${bad}.*${INTS}.*2147483647`));
      expect(b.isObject(bad)).toBe(true);
      for (const at of [kept, bad, after]) expect(b.u32[(at >>> 2) + 1]! & 0x80000000).toBe(0);
      expect(col.marksClear()).toBe(true);
      for (let k = after + 16; k < after + 40; k++) expect(b.i8[k]).toBe(0x42);
    }
  });

  it('in stress, throws for an unreachable array whose length covers the next object, though it ends inside the block', () => {
    const b = newBlock();
    const bad = make(b, INTS, 2); // 24 bytes
    const live = make(b, PLAIN); // 40 bytes, right after it
    make(b, PLAIN); // so that the raised length still ends inside the used block
    b.i8.fill(0x42, live + 16, live + 40);
    b.u32[(bad >>> 2) + 3] = 6; // 40 bytes: over the live object's start
    expect(bad + objectBytes(SHAPES.get(INTS)!, 6)).toBeLessThanOrEqual(b.highWater);
    const col = new Collector(b, shapeOf);
    col.stress = true;
    col.addRoots(rootsOf([live]));
    expect(() => col.collect()).toThrow(new RegExp(`object ${bad} of class id ${INTS} has length 6.*${live}.*corrupt`));
    expect(b.isObject(live)).toBe(true);
    for (let k = live + 16; k < live + 40; k++) expect(b.i8[k]).toBe(0x42);
    expect(col.marksClear()).toBe(true);
  });

  it('in stress, fills freed objects with 0xDD and check throws for them', () => {
    const b = newBlock();
    const a = make(b, NODE);
    const big = make(b, INTS, 100);
    b.i8.fill(7, big + 16, big + 416);
    const col = new Collector(b, shapeOf);
    col.stress = true;
    col.addRoots(rootsOf([a]));
    col.check(a);
    col.check(big);
    col.collect();
    // The first 8 bytes of a free span carry the free list's link.
    for (let k = big + 8; k < big + 416; k++) expect(b.i8[k]! & 0xff).toBe(0xdd);
    expect(() => col.check(big)).toThrow(String(big));
    expect(() => col.check(a + 8)).toThrow(String(a + 8));
    col.check(a);
  });

  it('frees exactly the unreachable objects of 200 random graphs and leaves survivors unchanged', () => {
    randomGraphs(false);
  });

  it('does the same under stress, where freed memory is poisoned', () => {
    randomGraphs(true);
  });

  /** Builds 200 random graphs and checks a collection (with `stress` as given) against a walk of the test's own. */
  function randomGraphs(stress: boolean): void {
    const ids = [NODE, INTS, REFS, PLAIN, PAIR, LONGS];
    for (let seed = 1; seed <= 200; seed++) {
      const next = rng(seed);
      const b = newBlock();
      const objs: number[] = [];
      const n = 5 + Math.floor(next() * 80);
      for (let i = 0; i < n; i++) {
        const id = ids[Math.floor(next() * ids.length)]!;
        const len = SHAPES.get(id)!.elementBytes > 0 ? Math.floor(next() * 12) : 0;
        const at = make(b, id, len);
        setHash(b, at, Math.floor(next() * 0x80000000));
        objs.push(at);
      }
      const pick = (): number => (next() < 0.25 ? 0 : objs[Math.floor(next() * objs.length)]!);
      for (const at of objs) {
        const id = b.u32[at >>> 2]!;
        const s = SHAPES.get(id)!;
        const len = b.u32[(at >>> 2) + 3]!;
        if (s.refElements) for (let i = 0; i < len; i++) setElem(b, at, i, pick());
        else if (s.elementBytes === 4) for (let i = 0; i < len; i++) setElem(b, at, i, next() < 0.5 ? pick() : next() * 1e9);
        else if (s.elementBytes === 8) for (let i = 0; i < 2 * len; i++) setElem(b, at, i, pick());
        else {
          for (let slot = 0; slot < s.slots; slot++) {
            if (s.refSlots.includes(slot)) setField(b, at, slot, pick());
            else {
              setField(b, at, slot, pick());
              b.u32[(at + 20 + 8 * slot) >>> 2] = Math.floor(next() * 0x100000000);
            }
          }
        }
      }
      const exact: number[] = [];
      const maybe: number[] = [];
      const roots = Math.floor(next() * 5);
      for (let i = 0; i < roots; i++) exact.push(pick());
      for (let i = 0; i < roots; i++) {
        const r = next();
        const o = objs[Math.floor(next() * objs.length)]!;
        maybe.push(r < 0.4 ? o : r < 0.6 ? o + 8 : r < 0.8 ? Math.floor(next() * 1e6) : -o);
      }
      // The expected live set, by a walk of our own.
      const expected = new Set<number>();
      const work = [...exact.filter((x) => x !== 0), ...maybe.filter((x) => objs.includes(x))];
      while (work.length > 0) {
        const at = work.pop()!;
        if (expected.has(at)) continue;
        expected.add(at);
        const s = SHAPES.get(b.u32[at >>> 2]!)!;
        const len = b.u32[(at >>> 2) + 3]!;
        const refs: number[] = [];
        if (s.refElements) for (let i = 0; i < len; i++) refs.push(b.u32[(at + 16 + 4 * i) >>> 2]!);
        else if (s.elementBytes === 0) for (const slot of s.refSlots) refs.push(b.u32[(at + 16 + 8 * slot) >>> 2]!);
        for (const r of refs) if (r !== 0) work.push(r);
      }
      const before = new Map<number, Uint8Array>();
      for (const at of expected) before.set(at, b.i8.slice(at, at + sizeOf(b, at)) as unknown as Uint8Array);
      let expectFreed = 0;
      for (const at of objs) if (!expected.has(at)) expectFreed += sizeOf(b, at);
      const col = new Collector(b, shapeOf);
      col.stress = stress;
      col.addRoots(rootsOf(exact, maybe));
      const freedList: number[] = [];
      expect(col.collect((at) => freedList.push(at))).toBe(expectFreed);
      expect(liveSet(b)).toEqual(expected);
      expect(new Set(freedList)).toEqual(new Set(objs.filter((at) => !expected.has(at))));
      expect(freedList.length).toBe(objs.length - expected.size);
      for (const [at, bytes] of before) {
        expect(b.i8.slice(at, at + bytes.length)).toEqual(bytes);
        expect(b.u32[(at >>> 2) + 1]! & 0x80000000).toBe(0);
        expect(col.marksClear()).toBe(true);
      }
    }
  }
});
