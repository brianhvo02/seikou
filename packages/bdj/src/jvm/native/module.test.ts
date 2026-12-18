/*
 * Original code for Seikou: tests of the BD-J C module: its allocator's fast path over the block TypeScript allocates
 * from, against TypeScript's own.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Block, memoryBacking } from '../block';
import { allocateObject, createHeapOn, heapBlockSizes, registerClass, resetHeap } from '../store';
import {
  HEAP_ALLOCATIONS,
  HEAP_HEADER_BYTES,
  HEAP_LIMIT,
  HEAP_LIVE_AFTER,
  HEAP_ROOM,
  HEAP_STARTS_BYTES,
  HEAP_TOP,
  HEAP_RESERVE,
  HEAP_SIZE,
  LAYOUT_VERSION,
  NATIVE_AREA,
  NATIVE_AREA_BYTES,
  SIZE_CLASS_MAX_BYTES,
} from './layout';
import { loadNativeModule, type NativeModule } from './module';
import { readNativeModule } from '../../../../../tests/helpers/bdj-native';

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

const PAGE = 65536;
/** What the allocators make of a size: rounded up to 8, at least 8. */
const span = (n: number): number => (n <= 8 ? 8 : Math.ceil(n / 8) * 8);
/** The bytes before the first object: the header and both bitmaps. */
const front = (b: Block): Uint8Array => new Uint8Array(b.i8.buffer, 0, b.firstObject);

/** A block on a fresh module's memory, with `limit` bytes of room (as the store sets it). */
async function blockOnModule(initialBytes: number, limit: number): Promise<{ mod: NativeModule; b: Block }> {
  const maxBytes = Block.maxFor(limit);
  const mod = await loadNativeModule(readNativeModule(), { initialBytes, maxBytes });
  const b = new Block({ initialBytes, maxBytes, backing: memoryBacking(mod.memory) });
  b.i32[HEAP_LIMIT >>> 2] = limit;
  b.i32[HEAP_ROOM >>> 2] = limit;
  return { mod, b };
}

/** What the store's slow path does for a bare size: the room check, Block.alloc, then the header's accounting. */
function tsAlloc(b: Block, n: number): number {
  const room = b.i32[HEAP_ROOM >>> 2]! - span(n);
  if (room < 0) return 0;
  const at = b.alloc(n);
  if (at === 0) return 0;
  b.i32[HEAP_ROOM >>> 2] = room;
  b.i32[HEAP_ALLOCATIONS >>> 2] = b.i32[HEAP_ALLOCATIONS >>> 2]! + 1;
  return at;
}

afterEach(() => resetHeap());

describe('the C module', () => {
  it('reports the layout version it was built from, and puts nothing outside its own area of the memory', async () => {
    const mod = await loadNativeModule(readNativeModule(), { initialBytes: 9 * PAGE + 1, maxBytes: 15 * PAGE });
    expect(mod.layoutVersion()).toBe(LAYOUT_VERSION);
    const bytes = new Uint8Array(mod.memory.buffer);
    expect(bytes.length).toBe(10 * PAGE);
    const outside = (): number => {
      const u8 = new Uint8Array(mod.memory.buffer);
      for (let i = 0; i < u8.length; i++) if (u8[i] !== 0 && (i < NATIVE_AREA || i >= NATIVE_AREA + NATIVE_AREA_BYTES)) return i;
      return -1;
    };
    expect(outside()).toBe(-1);
    // its data segments lie wholly inside the area
    const segments = dataSegments(readNativeModule());
    expect(segments.length).toBeGreaterThan(0);
    for (const d of segments) {
      expect(d.at).toBeGreaterThanOrEqual(NATIVE_AREA);
      expect(d.end).toBeLessThanOrEqual(NATIVE_AREA + NATIVE_AREA_BYTES);
    }
    // the self-test reads its static data and works on the stack, which stays in the area too
    for (const x of [0, 1, 7, 11, 12, 1000, 0xffffffff]) expect(mod.selftest(x)).toBe(selftest(x));
    expect(outside()).toBe(-1);
    // the memory is the host's: it grows to the maximum asked for, and no further
    expect(mod.memory.grow(5)).toBe(10);
    expect(() => mod.memory.grow(1)).toThrow(RangeError);
  });

  it('makes the memory big enough for the header and the module\'s area, however small it is asked to be', async () => {
    const mod = await loadNativeModule(readNativeModule(), { initialBytes: 0, maxBytes: 0 });
    expect(mod.memory.buffer.byteLength).toBeGreaterThanOrEqual(Math.max(PAGE, NATIVE_AREA + NATIVE_AREA_BYTES));
    expect(mod.selftest(3)).toBe(selftest(3));
  });

  it('refuses a module built from another layout, naming both versions', async () => {
    const other = tinyModule((LAYOUT_VERSION + 41) >>> 0);
    await expect(loadNativeModule(other, { initialBytes: PAGE, maxBytes: PAGE })).rejects.toThrow(
      new RegExp(`${(LAYOUT_VERSION + 41) >>> 0}.*${LAYOUT_VERSION}`),
    );
  });

  it('refuses a module that lacks an export, naming it', async () => {
    const lacking = tinyModule(LAYOUT_VERSION, ['bdj_layout_version', 'bdj_selftest']);
    await expect(loadNativeModule(lacking, { initialBytes: PAGE, maxBytes: PAGE })).rejects.toThrow(/bdj_alloc/);
  });

  it('refuses, changing nothing, any size Block.alloc refuses: never wrapping one to 32 bits', async () => {
    const { mod, b } = await blockOnModule(PAGE, 8 * 1024 * 1024);
    mod.alloc(40);
    const before = front(b).slice();
    for (const n of [2 ** 32 + 8, 2 ** 31, NaN, -8, Infinity, -Infinity, b.maxBytes + 1]) {
      expect(mod.alloc(n)).toBe(0);
      expect(Buffer.compare(Buffer.from(front(b)), Buffer.from(before))).toBe(0);
    }
  });

  it('allocates from the same heap as TypeScript: 20,000 mixed allocations and frees never overlap', async () => {
    const next = rng(20261215);
    const limit = 32 * 1024 * 1024;
    const { mod, b } = await blockOnModule(PAGE, limit);
    // offset -> [asked bytes, fill byte]
    const live = new Map<number, [number, number]>();
    let liveSum = 0;
    let allocated = 0;
    let allocations = 0;
    let byC = 0;
    let refusedByC = 0;
    let fill = 0;
    const verify = (at: number): void => {
      const [n, f] = live.get(at)!;
      const u8 = new Uint8Array(b.i8.buffer, at, span(n));
      const bad = u8.findIndex((x) => x !== f);
      if (bad >= 0) throw new Error(`the allocation at ${at} (${n} bytes) was overwritten at +${bad}`);
    };
    for (let step = 0; step < 20_000; step++) {
      if (live.size > 0 && next() < 0.4) {
        const keys = [...live.keys()];
        const at = keys[Math.floor(next() * keys.length)]!;
        verify(at);
        b.free(at, live.get(at)![0]);
        liveSum -= span(live.get(at)![0]);
        live.delete(at);
      } else {
        const r = next();
        const n = r < 0.7 ? Math.floor(next() * (SIZE_CLASS_MAX_BYTES + 1)) : r < 0.95 ? 257 + Math.floor(next() * 1800) : 2048 + Math.floor(next() * 14000);
        let at = 0;
        if (next() < 0.5) {
          const before = front(b).slice();
          at = mod.alloc(n);
          if (at === 0) {
            refusedByC++;
            // nothing changed: the header and both bitmaps are as they were
            expect(Buffer.compare(Buffer.from(front(b)), Buffer.from(before))).toBe(0);
            at = tsAlloc(b, n);
          } else byC++;
        } else at = tsAlloc(b, n);
        expect(at).toBeGreaterThan(0);
        expect(at % 8).toBe(0);
        const u8 = new Uint8Array(b.i8.buffer, at, span(n));
        expect(u8.findIndex((x) => x !== 0)).toBe(-1);
        fill = (fill % 255) + 1;
        u8.fill(fill);
        live.set(at, [n, fill]);
        liveSum += span(n);
        allocated += span(n);
        allocations++;
      }
      expect(b.usedBytes).toBe(liveSum);
      const h = b.i32;
      expect(h[HEAP_ROOM >>> 2]).toBe(h[HEAP_LIMIT >>> 2]! - h[HEAP_LIVE_AFTER >>> 2]! - allocated);
      expect(h[HEAP_ALLOCATIONS >>> 2]).toBe(allocations);
    }
    for (const at of live.keys()) verify(at);
    // both paths ran, C refused at times (to grow, or for the large list), and the block grew on the memory
    expect(byC).toBeGreaterThan(2000);
    expect(refusedByC).toBeGreaterThan(10);
    expect(b.grows).toBeGreaterThan(0);
    expect(b.i8.buffer).toBe(mod.memory.buffer);
  });

  it('makes the same decision as the store\'s fast path, and leaves the same header and start bitmap', async () => {
    for (const seed of [1, 2, 3]) {
      resetHeap();
      const next = rng(seed);
      // a soft maximum far below the block, so the room runs out (both refuse) long before the block must grow
      const sizes = { initial: 512 * 1024, max: 160 * 1024 };
      const want = heapBlockSizes(sizes);
      const modT = await loadNativeModule(readNativeModule(), want);
      const t = createHeapOn(sizes, memoryBacking(modT.memory));
      // class ids for objects of 16 to 256 bytes: header and 0 to 30 slots
      const ids: number[] = [];
      for (let slots = 0; slots <= 30; slots++) ids.push(registerClass(undefined, { slots, refSlots: new Int32Array(0), elementBytes: 0, refElements: false }));
      // the C heap: a copy of the store's freshly made heap, in another module's memory
      const modC = await loadNativeModule(readNativeModule(), want);
      expect(modC.memory.buffer.byteLength).toBe(modT.memory.buffer.byteLength);
      new Uint8Array(modC.memory.buffer).set(new Uint8Array(modT.memory.buffer));
      const c = Block.attach(memoryBacking(modC.memory));
      const live: [number, number][] = [];
      let refusals = 0;
      for (let step = 0; step < 4000; step++) {
        if (live.length > 0 && next() < 0.35) {
          const [at, n] = live.splice(Math.floor(next() * live.length), 1)[0]!;
          t.free(at, n);
          c.free(at, n);
        } else {
          const slots = Math.floor(next() * 31);
          const n = 16 + 8 * slots;
          const fromT = allocateObject(ids[slots]!, false);
          // C is given sizes that round up to the same span
          const fromC = modC.alloc(n - Math.floor(next() * 8));
          expect(fromC).toBe(fromT);
          if (fromC === 0) refusals++;
          else live.push([fromC, n]);
        }
        const ht = new Uint8Array(t.i8.buffer, 0, HEAP_HEADER_BYTES + t.i32[HEAP_STARTS_BYTES >>> 2]!);
        const hc = new Uint8Array(c.i8.buffer, 0, HEAP_HEADER_BYTES + c.i32[HEAP_STARTS_BYTES >>> 2]!);
        if (Buffer.compare(Buffer.from(ht), Buffer.from(hc)) !== 0) throw new Error(`seed ${seed}, step ${step}: the header or start bitmap differs`);
      }
      expect(refusals).toBeGreaterThan(0);
      expect(t.grows).toBe(0);
      resetHeap();
    }
  });

  it('agrees with the store\'s fast path at the edges: the block\'s size, the room exactly, and a negative room', async () => {
    /** A store heap on one module and a copy of it on another; `same` compares their header and start bitmap. */
    const pair = async (sizes: { initial: number; max: number }) => {
      resetHeap();
      const want = heapBlockSizes(sizes);
      const modT = await loadNativeModule(readNativeModule(), want);
      const t = createHeapOn(sizes, memoryBacking(modT.memory));
      const ids: number[] = [];
      for (let slots = 0; slots <= 30; slots++) ids.push(registerClass(undefined, { slots, refSlots: new Int32Array(0), elementBytes: 0, refElements: false }));
      const modC = await loadNativeModule(readNativeModule(), want);
      new Uint8Array(modC.memory.buffer).set(new Uint8Array(modT.memory.buffer));
      const c = Block.attach(memoryBacking(modC.memory));
      const head = (b: Block): Buffer => Buffer.from(new Uint8Array(b.i8.buffer, 0, HEAP_HEADER_BYTES + b.i32[HEAP_STARTS_BYTES >>> 2]!));
      const same = (): boolean => Buffer.compare(head(t), head(c)) === 0;
      /** Allocates `n` (16 to 256) through both; returns both offsets. */
      const both = (n: number): [number, number] => [allocateObject(ids[(n - 16) / 8]!, false), modC.alloc(n)];
      /** Allocates through both until `left()` is a size a class serves (16 to 256), for the caller to take exactly. */
      const downTo = (left: () => number): void => {
        while (left() > 512) expect(new Set(both(256)).size).toBe(1);
        if (left() > 256) expect(new Set(both(left() - 256 >= 16 ? left() - 256 : left() - 128)).size).toBe(1);
      };
      return { t, c, same, both, downTo };
    };

    // the block's size: an allocation that ends exactly at it is the fast path's; the next is TypeScript's, which grows
    {
      const { t, c, same, both, downTo } = await pair({ initial: 256 * 1024, max: 4 * 1024 * 1024 });
      // the collector's reserve past the top is no one's to allocate: the fast path ends where it starts
      const left = (): number => c.i32[HEAP_SIZE >>> 2]! - c.i32[HEAP_TOP >>> 2]! - c.i32[HEAP_RESERVE >>> 2]!;
      downTo(left);
      const exact = left();
      const [ft, fc] = both(exact);
      expect(fc).toBe(ft);
      expect(fc).toBeGreaterThan(0);
      expect(left()).toBe(0);
      expect(same()).toBe(true);
      const before = Buffer.from(new Uint8Array(c.i8.buffer, 0, HEAP_HEADER_BYTES + c.i32[HEAP_STARTS_BYTES >>> 2]!));
      expect(t.grows).toBe(0);
      const [gt, gc] = both(16);
      expect(gc).toBe(0);
      expect(Buffer.compare(Buffer.from(new Uint8Array(c.i8.buffer, 0, before.length)), before)).toBe(0);
      // TypeScript grew its block and took the bytes C would not
      expect(t.grows).toBe(1);
      expect(gt).toBe(c.i32[HEAP_TOP >>> 2]);
    }

    // the room: an allocation of exactly the room left is taken (room 0); the next is refused by both
    {
      const { t, c, same, both, downTo } = await pair({ initial: 512 * 1024, max: 96 * 1024 });
      const room = (): number => c.i32[HEAP_ROOM >>> 2]!;
      downTo(room);
      const [ft, fc] = both(room());
      expect(fc).toBe(ft);
      expect(fc).toBeGreaterThan(0);
      expect(room()).toBe(0);
      expect(same()).toBe(true);
      expect(both(16)).toEqual([0, 0]);
      expect(same()).toBe(true);
      expect(t.grows).toBe(0);
    }

    // a room already below 0 (an OutOfMemoryError was made from the reserve): both refuse, and nothing changes
    {
      const { t, c, same, both } = await pair({ initial: 512 * 1024, max: 1024 * 1024 });
      both(64);
      t.i32[HEAP_ROOM >>> 2] = -8;
      c.i32[HEAP_ROOM >>> 2] = -8;
      const before = Buffer.from(new Uint8Array(c.i8.buffer, 0, HEAP_HEADER_BYTES + c.i32[HEAP_STARTS_BYTES >>> 2]!));
      for (const n of [16, 24, 256]) expect(both(n)).toEqual([0, 0]);
      expect(Buffer.compare(Buffer.from(new Uint8Array(c.i8.buffer, 0, before.length)), before)).toBe(0);
      expect(same()).toBe(true);
    }
  });

  it('leaves growing to TypeScript, then carries on over the grown memory', async () => {
    const { mod, b } = await blockOnModule(PAGE, 8 * 1024 * 1024);
    const live: [number, number][] = [];
    let at: number;
    // fill the first page from C until its bump pointer would pass the block's size
    while ((at = mod.alloc(200)) !== 0) {
      new Uint8Array(b.i8.buffer, at, 200).fill(live.length % 251 + 1);
      live.push([at, live.length % 251 + 1]);
    }
    const old = mod.memory.buffer;
    expect(b.i32[HEAP_TOP >>> 2]! + 200).toBeGreaterThan(old.byteLength);
    const grown = tsAlloc(b, 200);
    expect(grown).toBeGreaterThan(0);
    expect(b.grows).toBe(1);
    // the memory grew in place: the old buffer is detached, the block's views are the new one's
    expect(old.byteLength).toBe(0);
    expect(mod.memory.buffer.byteLength).toBeGreaterThan(PAGE);
    expect(b.i8.buffer).toBe(mod.memory.buffer);
    for (const [a, f] of live) expect(new Uint8Array(b.i8.buffer, a, 200).findIndex((x) => x !== f)).toBe(-1);
    // both allocators go on, each seeing the other's work
    for (let i = 0; i < 100; i++) {
      const x = i % 2 === 0 ? mod.alloc(200) : tsAlloc(b, 200);
      expect(x).toBeGreaterThan(0);
      expect(b.isObject(x)).toBe(true);
    }
    expect(b.usedBytes).toBe((live.length + 101) * 200);
  });
});

/**
 * What bdj_selftest answers for `x`, computed as the C code does (x + i wrapping at 32 bits): a table of twelve words,
 * xor, and FNV-1a's prime.
 */
function selftest(x: number): number {
  const table = [
    0x9e3779b9, 0x7f4a7c15, 0xf39cc060, 0x5ced1b6f, 0x1b873593, 0xcc9e2d51, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1,
    0xd3a2646c, 0xfd7046c5,
  ];
  let h = 0;
  for (let i = 0; i < 8; i++) h = Math.imul((h ^ (table[((x + i) >>> 0) % 12]! ^ i)) >>> 0, 0x01000193) >>> 0;
  return h;
}

/** The active data segments of a module: where each starts and ends in memory. */
function dataSegments(bytes: Uint8Array): { at: number; end: number }[] {
  let p = 8;
  const u = (): number => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      const x = bytes[p++]!;
      n += (x & 0x7f) * 2 ** shift;
      if ((x & 0x80) === 0) return n;
    }
  };
  const out: { at: number; end: number }[] = [];
  while (p < bytes.length) {
    const id = bytes[p++]!;
    const size = u();
    const end = p + size;
    if (id === 11) {
      for (let n = u(); n > 0; n--) {
        expect(u()).toBe(0); // active, memory 0
        expect(bytes[p++]).toBe(0x41); // i32.const (the offsets here are small and positive)
        const at = u();
        expect(bytes[p++]).toBe(0x0b);
        const length = u();
        p += length;
        out.push({ at, end: at + length });
      }
    }
    p = end;
  }
  return out;
}

/**
 * A hand-made module that imports a memory and exports, of `exports`, bdj_layout_version (answering `version`), and a
 * bdj_alloc and a bdj_selftest that always answer 0.
 */
function tinyModule(version: number, exports = ['bdj_layout_version', 'bdj_alloc', 'bdj_selftest', 'bdj_class_record', 'bdj_assignable', 'bdj_select', 'bdj_method_record', 'bdj_slot_check', 'bdj_run', 'bdj_native_done', 'bdj_c_call_count', 'bdj_fmod', 'bdj_fmodf', 'bdj_collect', 'bdj_crc32', 'bdj_adler32', 'bdj_fnv64', 'bdj_inflate_open', 'bdj_inflate', 'bdj_inflate_reset', 'bdj_inflate_adler', 'bdj_inflate_close', 'bdj_blend', 'bdj_fill', 'bdj_pixels_direct', 'bdj_pixels_indexed', 'bdj_png_row']): Uint8Array<ArrayBuffer> {
  const leb = (n: number): number[] => {
    const out: number[] = [];
    for (;;) {
      const b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) return [...out, b];
      out.push(b | 0x80);
    }
  };
  const name = (s: string): number[] => [s.length, ...[...s].map((ch) => ch.charCodeAt(0))];
  // a section's size as a LEB128 (the export section passes 127 bytes)
  const section = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
  const sized = (body: number[]): number[] => [body.length, ...body];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [2, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]),
    ...section(2, [1, ...name('env'), ...name('memory'), 0x02, 0x00, 1]),
    ...section(3, [2, 0, 1]),
    ...section(7, [exports.length, ...exports.flatMap((e) => [...name(e), 0, e === 'bdj_layout_version' ? 0 : 1])]),
    // two bodies, no locals: i32.const version; and i32.const 0
    ...section(10, [2, ...sized([0, 0x41, ...leb(version | 0), 0x0b]), ...sized([0, 0x41, 0, 0x0b])]),
  ]);
}
