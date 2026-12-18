/*
 * Original code for Seikou: tests of the mark-and-sweep collector, on objects built by hand in a block.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Block, memoryBacking } from './block';
import { Collector, collectorCounts, objectBytes, type ObjectShape, type RootSource } from './collector';
import { loadNativeModuleSync, type NativeModule } from './native/module';
import {
  COLLECT_RESERVE_BYTES,
  FRAME_END,
  FRAME_FLAGS,
  FRAME_HOLDS_LOCK,
  FRAME_LOCK,
  FRAME_RECORD_BYTES,
  HEAP_HEADER_BYTES,
  NATIVE_AREA,
  THREAD_DEPTH,
  THREAD_EXCEPTION,
  THREAD_FRAMES,
  THREAD_MAX_FRAMES,
  THREAD_RECORD_BYTES,
  THREAD_VALUES,
} from './native/layout';
import { scanThread } from './native/threads-native';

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
const BIG = 7; // sixty-four slots, the last a reference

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
  [BIG, shape(64, [63])],
]);
const shapeOf = (id: number): ObjectShape | undefined => SHAPES.get(id);
/** The shapes as an array by class id, which the C collector's shape entries are made from. */
const SHAPE_ARRAY: (ObjectShape | undefined)[] = [];
for (const [id, s] of SHAPES) SHAPE_ARRAY[id] = s;

const compiled = new WebAssembly.Module(readFileSync(new URL('../../native/bdj.wasm', import.meta.url)));

/**
 * A block, in an ArrayBuffer of its own or (`native`) on a C module's memory of its own, with that module and the C
 * collector's reserve.
 */
function blockFor(native: boolean, max = 1 << 24): { readonly block: Block; readonly module: NativeModule | null } {
  if (!native) return { block: new Block({ initialBytes: 4096, maxBytes: max }), module: null };
  const module = loadNativeModuleSync(compiled, { initialBytes: Block.overhead(max) + 4096 + COLLECT_RESERVE_BYTES, maxBytes: max });
  const backing = memoryBacking(module.memory);
  return { block: new Block({ initialBytes: 4096, maxBytes: max, backing, collectorReserve: COLLECT_RESERVE_BYTES }), module };
}

/** The class id the tests' C collectors keep their shape table as: an int[], which is untraced. */
const TABLE_CLASS = 2;

/** The collector made for each block (collectorOf), whose shape table liveSet leaves out. */
const collectors = new WeakMap<Block, Collector>();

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

/** The bytes the shape table of the collector made for `b` takes (0 for none). */
function tableBytes(b: Block): number {
  const col = collectors.get(b);
  return col === undefined || col.shapeTable === 0 ? 0 : round8(16 + 4 * col.shapeTableWords);
}

/** The live objects of `b`, but the shape table of the collector made for it. */
function liveSet(b: Block): Set<number> {
  const table = collectors.get(b)?.shapeTable ?? 0;
  const s = new Set<number>();
  b.objects((at) => {
    if (at !== table) s.add(at);
  });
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

describe.each([
  ['TypeScript', false],
  ['C', true],
] as const)('Collector, the %s collector', (_name, native) => {
  /** The blocks this run made, with their modules, so that collectorOf finds a block's module. */
  const modules = new Map<Block, NativeModule | null>();
  const newBlock = (max = 1 << 24): Block => {
    const { block, module } = blockFor(native, max);
    modules.set(block, module);
    return block;
  };
  /** The collector of `b`: this file's, or the C module's, with its shape table made. */
  const collectorOf = (b: Block): Collector => {
    const col = native ? new Collector(b, shapeOf, SHAPE_ARRAY, modules.get(b)!, TABLE_CLASS) : new Collector(b, shapeOf);
    if (native) expect(col.ensureShapeTable()).toBe(true);
    collectors.set(b, col);
    return col;
  };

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
    const col = collectorOf(b);
    col.addRoots(rootsOf([a]));
    const freed = col.collect();
    expect(freed).toBe(64);
    expect(liveSet(b)).toEqual(new Set([a, c, d]));
    // the bytes of the test's objects: a C collector's shape table is in use too
    expect(b.usedBytes - tableBytes(b)).toBe(96);
  });

  it('keeps a reference array\'s elements', () => {
    const b = newBlock();
    const arr = make(b, REFS, 3);
    const p = make(b, PLAIN);
    const q = make(b, PLAIN);
    const r = make(b, PLAIN);
    setElem(b, arr, 0, p);
    setElem(b, arr, 2, q);
    const col = collectorOf(b);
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
    const col = collectorOf(b);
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
    const col = collectorOf(b);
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
    const col = collectorOf(b);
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
    const col = collectorOf(b);
    col.addRoots(rootsOf([kept]));
    expect(col.collect()).toBe(32);
    expect(liveSet(b)).toEqual(new Set([kept]));
  });

  it('keeps an object reached by both an exact and a maybe root, once', () => {
    const b = newBlock();
    const o = make(b, NODE);
    const col = collectorOf(b);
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
    const col = collectorOf(b);
    col.addRoots(rootsOf([a]));
    col.collect();
    expect(b.u32[(a >>> 2) + 1]).toBe(0x7fffffff);
    expect(b.u32[(c >>> 2) + 1]).toBe(0x12345678);
  });

  it('frees nothing on a second collection in a row', () => {
    const b = newBlock();
    const a = make(b, NODE);
    make(b, PLAIN);
    const col = collectorOf(b);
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
    const col = collectorOf(b);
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
    const col = collectorOf(b);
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
    const col = collectorOf(b);
    col.addRoots(rootsOf([a]));
    expect(() => col.collect()).toThrow(new RegExp(`${a}.*${NODE}.*12344`));
    expect(b.u32[(a >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col.marksClear()).toBe(true);
    const arr = make(b, REFS, 1);
    setElem(b, arr, 0, arr + 8);
    setField(b, a, 1, 0);
    const col2 = collectorOf(b);
    col2.addRoots(rootsOf([arr]));
    expect(() => col2.collect()).toThrow(new RegExp(`${arr}.*${REFS}.*${arr + 8}`));
    for (const at of [a, arr]) expect(b.u32[(at >>> 2) + 1]! & 0x80000000).toBe(0);
    expect(col2.marksClear()).toBe(true);
  });

  it('throws for an object whose class has no shape, whether marked or swept', () => {
    const b = newBlock();
    const odd = make(b, 99);
    const col = collectorOf(b);
    col.addRoots(rootsOf([odd]));
    expect(() => col.collect()).toThrow(new RegExp(`${odd}.*99`));
    const b2 = newBlock();
    const kept = make(b2, NODE);
    const odd2 = make(b2, 77);
    const after = make(b2, NODE);
    const col2 = collectorOf(b2);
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
      const col = collectorOf(b);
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
    const col = collectorOf(b);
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
    const col = collectorOf(b);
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

  it('collects an empty block, freeing nothing', () => {
    const b = newBlock();
    const col = collectorOf(b);
    col.addRoots(rootsOf([0], [0, 8, 123456]));
    expect(col.collect()).toBe(0);
    expect(col.collect()).toBe(0);
    expect(col.marksClear()).toBe(true);
  });

  it('throws for a reachable reference array whose length reaches past the used block, reading nothing past it', () => {
    const b = newBlock();
    const arr = make(b, REFS, 2);
    const p = make(b, PLAIN);
    setElem(b, arr, 0, p);
    b.u32[(arr >>> 2) + 3] = 0x7fffffff;
    const col = collectorOf(b);
    col.addRoots(rootsOf([arr]));
    expect(() => col.collect()).toThrow(`object ${arr} of class id ${REFS} has length 2147483647, which reaches past the used block: the heap is corrupt`);
    expect(liveSet(b)).toEqual(new Set([arr, p]));
    expect(col.marksClear()).toBe(true);
  });

  it('throws for a reachable object whose class word names a class larger than it, at the top of the block', () => {
    const b = newBlock();
    // the collector first, so that its shape table is not the object at the top
    const col = collectorOf(b);
    const a = make(b, NODE);
    const last = make(b, PLAIN);
    setField(b, a, 1, last);
    b.u32[last >>> 2] = BIG;
    col.addRoots(rootsOf([a]));
    expect(() => col.collect()).toThrow(`object ${last} of class id ${BIG} has length 0, which reaches past the used block: the heap is corrupt`);
    expect(col.marksClear()).toBe(true);
  });

  it('collects with a mark stack of one word, as with a large one', () => {
    const b = newBlock();
    const nodes: number[] = [];
    for (let i = 0; i < 300; i++) nodes.push(make(b, PAIR));
    // a tree: node i refers to nodes 2i + 1 and 2i + 2, so marking needs more than one word of stack
    for (let i = 0; i < nodes.length; i++) {
      if (2 * i + 1 < nodes.length) setField(b, nodes[i]!, 0, nodes[2 * i + 1]!);
      if (2 * i + 2 < nodes.length) setField(b, nodes[i]!, 2, nodes[2 * i + 2]!);
    }
    const loose = make(b, NODE);
    const col = collectorOf(b);
    col.stackWords = 1;
    col.addRoots(rootsOf([nodes[0]!]));
    expect(col.collect()).toBe(32);
    expect(b.isObject(loose)).toBe(false);
    expect(liveSet(b).size).toBe(300);
    if (native) expect(col.lastRescans).toBeGreaterThan(0);
  });

  // About 1.5 s alone; the default 5 s is too little beside the rest of the suite on a busy machine.
  const RANDOM_GRAPHS_TIMEOUT_MS = 60_000;

  it('frees exactly the unreachable objects of 200 random graphs and leaves survivors unchanged', () => {
    randomGraphs(false);
  }, RANDOM_GRAPHS_TIMEOUT_MS);

  it('does the same under stress, where freed memory is poisoned', () => {
    randomGraphs(true);
  }, RANDOM_GRAPHS_TIMEOUT_MS);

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
      const col = collectorOf(b);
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

describe('the C collector at the block\'s maximum', () => {
  /** Fills `b` with int[16]s until nothing more fits; their offsets. */
  function fill(b: Block): number[] {
    const all: number[] = [];
    for (;;) {
      const at = b.alloc(objectBytes(SHAPES.get(INTS)!, 16));
      if (at === 0) return all;
      b.u32[at >>> 2] = INTS;
      b.u32[(at >>> 2) + 3] = 16;
      all.push(at);
    }
  }

  it('collects in C, in several calls when its roots pass the reserve, after the block has been filled to its maximum, without growing it', () => {
    const { block: b, module } = blockFor(true, 1 << 21);
    const col = new Collector(b, shapeOf, SHAPE_ARRAY, module, TABLE_CLASS);
    expect(col.ensureShapeTable()).toBe(true);
    const all = fill(b);
    expect(b.sizeBytes).toBe(b.maxBytes);
    // the reserve stays free past the top; less than one more int[16] besides it
    expect(b.sizeBytes - b.highWater).toBeGreaterThanOrEqual(COLLECT_RESERVE_BYTES);
    expect(b.sizeBytes - b.highWater).toBeLessThan(COLLECT_RESERVE_BYTES + 80);
    // 3,000 roots: more than the reserve holds at once
    let kept = all.filter((_, i) => i % 3 === 0);
    col.addRoots({ roots: (e) => kept.forEach(e) });
    const before = collectorCounts();
    const size = b.sizeBytes;
    let collections = 0;
    for (let round = 0; round < 5; round++) {
      col.collect();
      collections++;
      expect(b.sizeBytes).toBe(size);
      expect(col.lastCalls).toBeGreaterThan(round === 0 ? 2 : 0);
      expect(col.marksClear()).toBe(true);
      // most of it freed after the first round: fill again, keep fewer
      fill(b);
      kept = kept.filter((_, i) => i % 2 === 0);
    }
    const after = collectorCounts();
    expect(after.native - before.native).toBe(collections);
    expect(after.fallbacks - before.fallbacks).toBe(0);
  });

  it('falls back to the TypeScript collector only while a new class finds no room for the shape table, then collects in C again', () => {
    const { block: b, module } = blockFor(true, 1 << 20);
    const shapes = [...SHAPE_ARRAY];
    const col = new Collector(b, (id) => shapes[id], shapes, module, TABLE_CLASS);
    expect(col.ensureShapeTable()).toBe(true);
    // an int[16,384] (64 KiB) that the first collection frees: the span the larger table is made in after it
    const big = make(b, INTS, 16384);
    const all = fill(b);
    expect(b.isObject(big)).toBe(true);
    // two hundred classes more than the table holds, registered while the block is full
    for (let i = 0; i < 200; i++) shapes.push(shape(1, [0]));
    col.shapesChanged();
    expect(col.ensureShapeTable()).toBe(false);
    col.addRoots(rootsOf(all.slice(0, 10)));
    const before = collectorCounts();
    col.collect();
    let after = collectorCounts();
    expect(after.fallbacks - before.fallbacks).toBe(1);
    expect(after.typescript - before.typescript).toBe(1);
    // the collection allocated nothing: what it freed is free still
    expect(b.isObject(big)).toBe(false);
    // the table is made after it (as the store does once its side tables have let go of what was freed)
    expect(col.tidyShapeTable()).toBe(true);
    col.collect();
    after = collectorCounts();
    expect(after.native - before.native).toBe(1);
    expect(after.fallbacks - before.fallbacks).toBe(1);
  });
});

describe('the C and the TypeScript collectors', () => {
  /** A copy of `b`'s bytes as a block of its own, in an ArrayBuffer. */
  const copyOf = (b: Block): Block => Block.attach(b.i8.buffer.slice(0) as ArrayBuffer);

  /** Whether the two blocks hold the same bytes, the C module's own area (its stack) aside. */
  function sameBytes(c: Block, t: Block): void {
    expect(c.sizeBytes).toBe(t.sizeBytes);
    expect(c.i8.subarray(0, NATIVE_AREA)).toEqual(t.i8.subarray(0, NATIVE_AREA));
    const size = c.sizeBytes;
    const cBytes = new Uint8Array(c.i8.buffer, HEAP_HEADER_BYTES, size - HEAP_HEADER_BYTES);
    const tBytes = new Uint8Array(t.i8.buffer, HEAP_HEADER_BYTES, size - HEAP_HEADER_BYTES);
    if (Buffer.compare(cBytes, tBytes) !== 0) {
      let i = 0;
      while (cBytes[i] === tBytes[i]) i++;
      throw new Error(`the blocks differ first at byte ${HEAP_HEADER_BYTES + i}`);
    }
  }

  /** A native thread laid out by hand: its record, values and frames, each the payload of an int[] (a table object). */
  interface HandThread {
    readonly rec: number;
    readonly areas: readonly number[];
  }

  /**
   * The threads' roots as threads-native.ts gives them: their objects exactly, then each record handed to the C
   * collector, or scanned here by scanThread, as the registry does.
   */
  const threadSource = (b: Block, threads: readonly HandThread[]): RootSource => ({
    roots(exact, maybe, thread) {
      for (const t of threads) {
        for (const at of t.areas) exact(at);
        if (thread !== undefined) thread(t.rec);
        else scanThread(b.u32, t.rec, maybe);
      }
    },
  });

  it('leave the same live set and the same bytes on 1,200 random heaps: large objects, native threads with forged areas, stress, any mark stack and any number of calls', () => {
    const ids = [NODE, INTS, REFS, PLAIN, PAIR, LONGS, BIG];
    const before = collectorCounts();
    let collections = 0;
    let threw = 0;
    for (const stress of [false, true]) {
      for (const [stackWords, rootWords] of [[16384, Infinity], [1, 3], [3, 1]] as const) {
        for (let seed = 1; seed <= 200; seed++) {
          const next = rng(seed * 7 + stackWords);
          const { block: c, module } = blockFor(true);
          const cCol = new Collector(c, shapeOf, SHAPE_ARRAY, module, TABLE_CLASS);
          expect(cCol.ensureShapeTable()).toBe(true);
          const objs: number[] = [];
          const n = 5 + Math.floor(next() * 120);
          for (let i = 0; i < n; i++) {
            const id = ids[Math.floor(next() * ids.length)]!;
            // arrays up to 200 elements (816 bytes of references, 1,616 of longs): the large list too
            const len = SHAPES.get(id)!.elementBytes > 0 ? Math.floor(next() * (next() < 0.2 ? 200 : 12)) : 0;
            const at = make(c, id, len);
            setHash(c, at, Math.floor(next() * 0x80000000));
            objs.push(at);
          }
          // a few freed spans, so the sweep's lists start from something
          for (let i = 0; i < 3; i++) {
            const k = Math.floor(next() * objs.length);
            const at = objs[k]!;
            c.free(at, sizeOf(c, at));
            objs.splice(k, 1);
          }
          const pick = (): number => (next() < 0.25 ? 0 : objs[Math.floor(next() * objs.length)]!);
          for (const at of objs) {
            const s = SHAPES.get(c.u32[at >>> 2]!)!;
            const len = c.u32[(at >>> 2) + 3]!;
            if (s.refElements) for (let i = 0; i < len; i++) setElem(c, at, i, pick());
            else if (s.elementBytes === 4) for (let i = 0; i < len; i++) setElem(c, at, i, next() < 0.5 ? pick() : next() * 1e9);
            else if (s.elementBytes === 0) for (let slot = 0; slot < s.slots; slot++) setField(c, at, slot, s.refSlots.includes(slot) || next() < 0.5 ? pick() : next() * 1e9);
          }
          // up to three native threads: frames that hold monitors, slots that hold references and numbers
          const threads: HandThread[] = [];
          const nThreads = Math.floor(next() * 4);
          for (let k = 0; k < nThreads; k++) {
            const slots = 1 + Math.floor(next() * 40);
            const depth = 1 + Math.floor(next() * 4);
            const recObj = make(c, INTS, THREAD_RECORD_BYTES >>> 2);
            const valObj = make(c, INTS, 2 * slots);
            const frameObj = make(c, INTS, (depth * FRAME_RECORD_BYTES) >>> 2);
            const rec = recObj + 16;
            let values = valObj + 16;
            let frames = frameObj + 16;
            for (let i = 0; i < slots; i++) c.u32[(values + 8 * i) >>> 2] = next() < 0.6 ? pick() : Math.floor(next() * 0x100000000);
            for (let f = 0; f < depth; f++) {
              const fr = frames + f * FRAME_RECORD_BYTES;
              if (next() < 0.5) {
                c.u32[(fr + FRAME_FLAGS) >>> 2] = FRAME_HOLDS_LOCK;
                c.u32[(fr + FRAME_LOCK) >>> 2] = pick();
              }
              c.u32[(fr + FRAME_END) >>> 2] = Math.floor(next() * (slots + 1));
            }
            let end = Math.floor(next() * (slots + 1));
            // forged areas: what code that forges references could write, pointing anywhere
            const forge = next();
            const top = c.highWater;
            const anywhere = [256, NATIVE_AREA + 4096, HEAP_HEADER_BYTES - 64, top, top + 64, 0xfffffff0, values + 2, objs[0]! + 16, 8];
            if (forge < 0.15) values = anywhere[Math.floor(next() * anywhere.length)]!;
            else if (forge < 0.3) frames = anywhere[Math.floor(next() * anywhere.length)]!;
            else if (forge < 0.4) end = next() < 0.5 ? 0x7fffffff : 0xffffffff;
            c.u32[(rec + THREAD_VALUES) >>> 2] = values;
            c.u32[(rec + THREAD_FRAMES) >>> 2] = frames;
            c.u32[(rec + THREAD_DEPTH) >>> 2] = forge > 0.98 ? THREAD_MAX_FRAMES + 1 : depth;
            c.u32[(rec + THREAD_EXCEPTION) >>> 2] = next() < 0.3 ? pick() : 0;
            c.u32[((frameObj + 16) + (depth - 1) * FRAME_RECORD_BYTES + FRAME_END) >>> 2] = end;
            threads.push({ rec, areas: [recObj, valObj, frameObj] });
          }
          const exact: number[] = [];
          const maybe: number[] = [];
          const roots = Math.floor(next() * 6);
          for (let i = 0; i < roots; i++) exact.push(pick());
          for (let i = 0; i < roots; i++) {
            const o = objs[Math.floor(next() * objs.length)]!;
            const r = next();
            maybe.push(r < 0.5 ? o : r < 0.7 ? o + 8 : Math.floor(next() * 1e6));
          }
          const t = copyOf(c);
          const tCol = new Collector(t, shapeOf, SHAPE_ARRAY);
          tCol.useShapeTable(cCol.shapeTable, cCol.shapeTableWords);
          cCol.stackWords = stackWords;
          cCol.rootWords = rootWords;
          tCol.addRoots(rootsOf(exact, maybe));
          tCol.addRoots(threadSource(t, threads));
          cCol.addRoots(rootsOf(exact, maybe));
          cCol.addRoots(threadSource(c, threads));
          for (const col of [tCol, cCol]) col.stress = stress;
          const size = c.sizeBytes;
          const grows = c.grows;
          let tFreed: number | Error;
          let cFreed: number | Error;
          try {
            tFreed = tCol.collect();
          } catch (e) {
            tFreed = e as Error;
          }
          try {
            cFreed = cCol.collect();
          } catch (e) {
            cFreed = e as Error;
          }
          if (tFreed instanceof Error || cFreed instanceof Error) {
            expect(String(cFreed)).toBe(String(tFreed));
            threw++;
          } else {
            expect(cFreed).toBe(tFreed);
            collections++;
          }
          expect(c.sizeBytes).toBe(size);
          expect(c.grows).toBe(grows);
          expect(liveSet(c)).toEqual(liveSet(t));
          sameBytes(c, t);
        }
      }
    }
    expect(collectorCounts().native - before.native).toBe(collections);
    expect(collections + threw).toBe(1200);
    // the forged depths throw; most heaps collect
    expect(collections).toBeGreaterThan(1100);
  });
});
