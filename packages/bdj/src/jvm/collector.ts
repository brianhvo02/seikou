/*
 * Original code for Seikou: a mark-and-sweep collector for the objects in a block, which never moves them.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * The object layout the collector works on, which is the block's contract:
 *
 * - The header, `HEADER_BYTES` (16): class id u32 at +0; flags and identity hash u32 at +4; monitor word u32 at +8;
 *   array length u32 at +12. The top bit (0x80000000) of the word at +4 is reserved and always 0; its low 31 bits are
 *   the identity hash. The collector marks in a bitmap of its own, never in the header.
 * - An object that is not an array: `slots` fields of 8 bytes each from +16. A reference field holds the referenced
 *   object's offset in the low 4 bytes of its slot, 0 for null.
 * - An array: `length` elements of `elementBytes` each, packed from +16. A reference array's elements are 4-byte
 *   offsets, 0 for null.
 * - An object's size is `objectBytes(shape, length)`, the number it is allocated and freed with.
 *
 * Marking is iterative, with an explicit stack, so a deep object graph cannot overflow the JavaScript stack. The marks
 * are a bitmap in the block, laid out as its start bits (one bit per 8 bytes): the sweep takes `starts & ~marks` a byte at a
 * time, so it touches the dead objects only, and the survivors need no unmarking (the bitmap is cleared at the end).
 * A reachable object's references are read only once its whole extent lies below the block's top.
 *
 * Two collectors decide alike. This file's, in TypeScript; and, when the block is on the C module's memory, the C
 * module's (packages/bdj/native/collect.c), which this class drives: it gathers the roots from its sources (checking
 * each exact root here, as its own marking does), writes them with the shape of every class id and a mark stack into
 * the block's never-used memory past its top, and the C code marks (the native threads' values conservatively too,
 * which their root source hands over instead of scanning them) and sweeps, leaving the same bytes this file's would.
 * Its errors come back as numbers, turned here into the very Errors this file throws. A third mode, for tests, runs
 * both markers on the same heap and compares their marks before the C code sweeps.
 */

import { HEADER_BYTES, MAX_CLASS_BYTES, type Block } from './block';
import {
  COLLECT_BAD_HEAP,
  COLLECT_BAD_ROOT,
  COLLECT_CORRUPT,
  COLLECT_COVERS,
  COLLECT_DEEP_THREAD,
  COLLECT_DETAIL_A,
  COLLECT_DETAIL_B,
  COLLECT_DETAIL_C,
  COLLECT_DETAIL_D,
  COLLECT_DONE,
  COLLECT_FLAGS,
  COLLECT_FREED,
  COLLECT_FREED_BYTES,
  COLLECT_HIGH,
  COLLECT_MARK_ONLY,
  COLLECT_NO_SHAPE,
  COLLECT_PAST_TOP,
  COLLECT_RECORD_BYTES,
  COLLECT_REF_COUNT,
  COLLECT_REFS,
  COLLECT_RESCANS,
  COLLECT_SHAPE_COUNT,
  COLLECT_SHAPES,
  COLLECT_STACK,
  COLLECT_STACK_CAPACITY,
  COLLECT_STRESS,
  COLLECT_SWEEP_ONLY,
  COLLECT_THREAD_COUNT,
  COLLECT_THREADS,
  HEAP_COLLECTION,
  HEAP_HEADS,
  HEAP_USED,
  SHAPE_ELEMENT_SHIFT,
  SHAPE_ENTRY_BYTES,
  SHAPE_KNOWN,
  SHAPE_REF_ELEMENTS,
  THREAD_MAX_FRAMES,
} from './native/layout';

const HEADS = HEAP_HEADS >>> 2;
const USED = HEAP_USED >>> 2;

/** What the collector needs to know of a class to size and trace its objects. */
export interface ObjectShape {
  /** Instance field slots (8 bytes each after the header); 0 for an array class. */
  readonly slots: number;
  /** The slots that hold references, for an object that is not an array. */
  readonly refSlots: Int32Array;
  /** Bytes per array element (1, 2, 4 or 8); 0 when the class is not an array class. */
  readonly elementBytes: number;
  /** Whether the array's elements are references (4 bytes each, an offset or 0). */
  readonly refElements: boolean;
}

/** Something that holds references into the block: a thread's stack, the statics, the interned strings. */
export interface RootSource {
  /**
   * Calls `exact` for each reference held, and `maybe` for each number that may be one. A source of native threads
   * whose areas are in the block, given `thread`, names their exact roots (record and areas) and then hands each
   * thread's record to `thread` for the C collector to scan its values, instead of calling `maybe` for them itself.
   */
  roots(exact: (at: number) => void, maybe: (n: number) => void, thread?: (record: number) => void): void;
}

/** The C module's collector, as the collector calls it (NativeModule.collect). */
export interface NativeCollector {
  /** packages/bdj/native/collect.c bdj_collect: a COLLECT_ result. */
  collect(rootsAt: number, exactCount: number, maybeCount: number): number;
}

/**
 * Which collector collects a block on the C module's memory: the C module's (the default), this file's, or both
 * markers compared before the C code sweeps (tests).
 */
export type CollectorMode = 'c' | 'typescript' | 'crosscheck';

/** The bytes an object of `shape` takes, `arrayLength` elements long when it is an array; what it is allocated with. */
export function objectBytes(shape: ObjectShape, arrayLength: number): number {
  return shape.elementBytes > 0 ? HEADER_BYTES + arrayLength * shape.elementBytes : HEADER_BYTES + 8 * shape.slots;
}

/*
 * The collector's errors, one function each, so that the C collector's answers read exactly as this file's own.
 */

const rootError = (at: unknown): Error => new Error(`root ${at} is not a live object`);
const corruptError = (holder: number, id: number, ref: unknown): Error =>
  new Error(`object ${holder} of class id ${id} holds ${ref}, which is not a live object: the heap is corrupt`);
const noShapeError = (at: number, id: number): Error => new Error(`object ${at} has class id ${id}, which has no shape`);
const pastTopError = (at: number, id: number, length: unknown): Error =>
  new Error(`object ${at} of class id ${id} has length ${length}, which reaches past the used block: the heap is corrupt`);
const coversError = (at: number, id: number, length: number, p: number): Error =>
  new Error(`object ${at} of class id ${id} has length ${length}, which covers the start of object ${p}: the heap is corrupt`);

/** The error both collectors give for a native thread's record that claims more frames than a thread can have. */
export function deepThreadError(record: number, depth: number): Error {
  return new Error(`the thread record at ${record} has ${depth} frames, more than ${THREAD_MAX_FRAMES}: the heap is corrupt`);
}

/** The fewest words of mark stack the C collector is given: with fewer free past the top, this file's collector runs. */
const MIN_STACK_WORDS = 256;
/** The mark stack the C collector is first given, in words; doubled after a collection whose stack overflowed. */
const FIRST_STACK_WORDS = 16384;
/** The most the mark stack is grown to by overflows, in words. */
const MAX_STACK_WORDS = 1 << 22;

/** How the process's collectors have run (tests and measurements). */
const counts = { native: 0, typescript: 0, crossChecked: 0, fallbacks: 0, rescans: 0 };

/**
 * How many collections of blocks on the C module's memory the C collector made, how many this file's made, how many
 * compared both markers, how many fell back to this file's for want of memory past the top, and how many passes an
 * overflowing mark stack took, since the process started.
 */
export function collectorCounts(): { readonly native: number; readonly typescript: number; readonly crossChecked: number; readonly fallbacks: number; readonly rescans: number } {
  return { ...counts };
}

/** A mark-and-sweep collector over one block; it never moves an object, so an offset stays valid while it is live. */
export class Collector {
  private readonly sources: RootSource[] = [];
  private stack = new Uint32Array(1024);
  private depth = 0;
  /** The block's mark bitmap, read at the start of each collection (the block does not grow during one). */
  private marks: Uint8Array = new Uint8Array(0);

  /** Test mode: freed memory is filled with 0xDD before it is freed, so a use of a freed object shows. */
  stress = false;
  /** Which collector collects, when the block is on the C module's memory (`native` given); otherwise this file's. */
  mode: CollectorMode = 'c';

  /** The roots gathered for the C collector, reused from one collection to the next. */
  private exactRoots = new Uint32Array(4096);
  private maybeRoots = new Uint32Array(4096);
  private exactCount = 0;
  private maybeCount = 0;
  private readonly threads: number[] = [];
  /** The shape entries and their reference slots as the C collector reads them; null until made, or after a change. */
  private shapeTable: { readonly entries: Uint32Array; readonly refs: Uint32Array } | null = null;
  /**
   * The words of mark stack the C collector asks for next (it takes fewer when the block has no more room past its
   * top, but at least the smaller of this and 256); doubled after a collection whose stack overflowed, up to 4 Mi.
   * Tests set it low to make the stack overflow.
   */
  stackWords = FIRST_STACK_WORDS;
  /** The passes an overflowing mark stack took in the last C collection. */
  lastRescans = 0;
  /**
   * Called when the C collector's scratch memory grew the block, so that whoever keeps views of it makes them afresh
   * before the cross-check's roots are read again (store.ts keeps its own).
   */
  blockGrew: (() => void) | null = null;

  /**
   * `shapeOf` gives a class id's shape; `shapes`, when given, is the same as an array indexed by class id, which the
   * marking and sweeping loops read instead of calling `shapeOf` once per object, and which the C collector's shape
   * entries are made from (without it, from `shapeOf` of every id up to the largest class id in the block). `native`
   * is the C module whose memory the block is on.
   */
  constructor(
    private readonly block: Block,
    private readonly shapeOf: (classId: number) => ObjectShape | undefined,
    private readonly shapes: readonly (ObjectShape | undefined)[] | null = null,
    private readonly native: NativeCollector | null = null,
  ) {}

  /** Adds a source of roots, read at every collection. */
  addRoots(source: RootSource): void {
    this.sources.push(source);
  }

  /** A class id's shape changed (registered, released): the C collector's shape entries are made again. */
  shapesChanged(): void {
    this.shapeTable = null;
  }

  /**
   * Marks from every source and frees the rest; returns the bytes freed (each object's size rounded up to 8, as the
   * block rounds).
   *
   * `onFree` runs once for each object freed. In this file's collector it runs before that object's memory is
   * released, and if it throws, the objects already swept stay freed and the object it threw for stays allocated, so
   * it may run again for that object at the next collection. In the C collector it runs after the sweep, for each
   * object freed, in address order. It must not allocate, free or collect.
   *
   * Throws for a root or a reference inside an object that is neither 0 nor a live object's start, for an object
   * whose class has no shape, for a reachable object whose references would be read past the used part of the block,
   * for an unreachable object whose size (an array's length word is not trusted) would reach past the used part of the
   * block, or, in stress mode, over another object's start, and for a native thread's record that claims more frames
   * than a thread can have; after a throw, every mark bit is cleared again (and nothing has been freed when it came
   * while marking).
   */
  collect(onFree?: (at: number) => void): number {
    if (this.native !== null && this.mode !== 'typescript') {
      const freed = this.collectNative(onFree);
      if (freed !== null) return freed;
      counts.fallbacks++;
    }
    if (this.native !== null) counts.typescript++;
    this.marks = this.block.markBits;
    try {
      this.mark();
      return this.sweep(onFree);
    } catch (err) {
      this.depth = 0;
      throw err;
    } finally {
      this.clearMarks();
    }
  }

  /** Whether no object is marked (true outside a collection, even after one that threw). */
  marksClear(): boolean {
    return this.block.markBits.every((b) => b === 0);
  }

  /** Throws unless `at` is the start of a live object; its message names the offset. */
  check(at: number): void {
    if (!this.block.isObject(at)) throw new Error(`${at} is not a live object`);
  }

  /** Clears every mark: a mark is set only at an object's start, below the top. */
  private clearMarks(): void {
    this.block.markBits.fill(0, this.block.firstObject >>> 6, (this.block.highWater + 63) >>> 6);
  }

  private mark(): void {
    const block = this.block;
    const exact = (at: number): void => {
      if (at === 0) return;
      if (!block.isObject(at)) throw rootError(at);
      this.push(at);
    };
    const maybe = (n: number): void => {
      if (block.isObject(n)) this.push(n);
    };
    for (const source of this.sources) {
      source.roots(exact, maybe);
      this.drain();
    }
  }

  /** Sets the mark bit of `at` and stacks it to be traced, unless it is marked already. */
  private push(at: number): void {
    const marks = this.marks;
    const bit = 1 << ((at >>> 3) & 7);
    const byte = at >>> 6;
    if ((marks[byte]! & bit) !== 0) return;
    marks[byte] = marks[byte]! | bit;
    if (this.depth === this.stack.length) this.growStack();
    this.stack[this.depth++] = at;
  }

  private growStack(): void {
    const bigger = new Uint32Array(this.stack.length * 2);
    bigger.set(this.stack);
    this.stack = bigger;
  }

  /*
   * The loops below read the block's views and start bits once: nothing allocates during a collection, so they stay
   * the block's own. A reference is checked inline (a multiple of 8 inside the used block, its start bit set), as
   * Block.isObject would, since a call per reference costs as much as the rest of the work without a JIT.
   */

  private drain(): void {
    const block = this.block;
    const u32 = block.u32;
    const starts = block.startBits;
    const top = block.highWater;
    const shapes = this.shapes;
    const marks = this.marks;
    while (this.depth > 0) {
      const at = this.stack[--this.depth]!;
      const id = u32[at >>> 2]!;
      const shape = shapes !== null ? shapes[id] : this.shapeOf(id);
      if (shape === undefined) throw noShapeError(at, id);
      if (shape.elementBytes > 0) {
        if (!shape.refElements) continue;
        const first = (at + HEADER_BYTES) >>> 2;
        const length = u32[(at >>> 2) + 3]!;
        if (at + HEADER_BYTES + 4 * length > top) throw pastTopError(at, id, length);
        for (let i = 0; i < length; i++) {
          const ref = u32[first + i]!;
          if (ref === 0) continue;
          if ((ref & 7) !== 0 || ref >= top || (starts[ref >>> 6]! & (1 << ((ref >>> 3) & 7))) === 0) throw corruptError(at, id, ref);
          const bit = 1 << ((ref >>> 3) & 7);
          const byte = ref >>> 6;
          if ((marks[byte]! & bit) !== 0) continue;
          marks[byte] = marks[byte]! | bit;
          if (this.depth === this.stack.length) this.growStack();
          this.stack[this.depth++] = ref;
        }
      } else {
        const refSlots = shape.refSlots;
        if (refSlots.length === 0) continue;
        if (at + HEADER_BYTES + 8 * shape.slots > top) throw pastTopError(at, id, u32[(at >>> 2) + 3]);
        const fields = (at + HEADER_BYTES) >>> 2;
        for (let i = 0; i < refSlots.length; i++) {
          const ref = u32[fields + 2 * refSlots[i]!]!;
          if (ref === 0) continue;
          if ((ref & 7) !== 0 || ref >= top || (starts[ref >>> 6]! & (1 << ((ref >>> 3) & 7))) === 0) throw corruptError(at, id, ref);
          const bit = 1 << ((ref >>> 3) & 7);
          const byte = ref >>> 6;
          if ((marks[byte]! & bit) !== 0) continue;
          marks[byte] = marks[byte]! | bit;
          if (this.depth === this.stack.length) this.growStack();
          this.stack[this.depth++] = ref;
        }
      }
    }
  }

  /**
   * Stress mode: throws when another object's start bit lies strictly inside the span an unreachable object is about
   * to be freed with, which means its length or class says it is larger than the space it was given.
   */
  private checkSpan(starts: Uint8Array, at: number, n: number, id: number, length: number): void {
    for (let p = at + 8; p < at + n; p += 8) {
      if ((starts[p >>> 6]! & (1 << ((p >>> 3) & 7))) !== 0) throw coversError(at, id, length, p);
    }
  }

  private sweep(onFree: ((at: number) => void) | undefined): number {
    const block = this.block;
    const u32 = block.u32;
    const starts = block.startBits;
    const end = block.highWater;
    const last = (end - 1) >>> 6;
    const shapes = this.shapes;
    const i32 = block.i32;
    const marks = this.marks;
    let freed = 0;
    // the size-class frees are done here, inline (as Block.freeSpan does them), and counted off the block at the end
    let small = 0;
    try {
      // the header and the bitmaps come before the first object, and have no start bits
      for (let i = block.firstObject >>> 6; i <= last; i++) {
        const dead = starts[i]! & ~marks[i]!;
        if (dead === 0) continue;
        for (let bit = 0; bit < 8; bit++) {
          if ((dead & (1 << bit)) === 0) continue;
          const at = (i << 6) + (bit << 3);
          if (at >= end) break;
          const id = u32[at >>> 2]!;
          const shape = shapes !== null ? shapes[id] : this.shapeOf(id);
          if (shape === undefined) throw noShapeError(at, id);
          const length = u32[(at >>> 2) + 3]!;
          const raw = shape.elementBytes > 0 ? HEADER_BYTES + length * shape.elementBytes : HEADER_BYTES + 8 * shape.slots;
          const n = raw < 0x40000000 ? (raw + 7) & ~7 : Math.ceil(raw / 8) * 8;
          if (at + n > end) throw pastTopError(at, id, length);
          if (this.stress) this.checkSpan(starts, at, n, id, length);
          if (onFree !== undefined) onFree(at);
          if (this.stress) block.i8.fill(-0x23, at, at + n);
          if (n <= MAX_CLASS_BYTES) {
            starts[i] = starts[i]! & ~(1 << bit);
            u32[at >>> 2] = i32[HEADS + (n >>> 3)]!;
            i32[HEADS + (n >>> 3)] = at;
            small += n;
          } else {
            block.freeSpan(at, n);
          }
          freed += n;
        }
      }
    } finally {
      i32[USED] = i32[USED]! - small;
    }
    return freed;
  }

  /*
   * The C collector. Its memory is the block's never-used part from the top, which the block keeps zero: the
   * collection record, the shape entries, the threads' records, the roots and the mark stack are written there, and
   * zeroed again once the call returns, whatever it answered.
   */

  /**
   * Collects with the C module; null, having changed nothing, when the block cannot make room past its top for even
   * the smallest mark stack (or, with `onFree`, for a list of every object), which this file's collector then makes.
   */
  private collectNative(onFree: ((at: number) => void) | undefined): number | null {
    const block = this.block;
    this.gather();
    const table = this.shapeEntries();
    const top = block.highWater;
    const fixed = COLLECT_RECORD_BYTES + 4 * (table.entries.length + table.refs.length + this.threads.length + this.exactCount + this.maybeCount);
    // with onFree, the stack's room must hold a list of every object the sweep could free
    const all = onFree === undefined ? 1 : ((top - block.firstObject) >>> 3) + 1;
    const want = Math.max(this.stackWords, all);
    const least = Math.max(Math.min(want, MIN_STACK_WORDS), all);
    const grows = block.grows;
    if (!block.reserveAboveTop(fixed + 4 * want) && !block.reserveAboveTop(fixed + 4 * least)) return null;
    if (block.grows !== grows) this.blockGrew?.();
    const room = Math.floor((block.sizeBytes - top - fixed) / 4);
    const capacity = Math.min(want, room);
    // the regions, in order from the top: record, shape entries, reference slots, threads, roots, stack
    const record = top;
    const shapesAt = record + COLLECT_RECORD_BYTES;
    const refsAt = shapesAt + 4 * table.entries.length;
    const threadsAt = refsAt + 4 * table.refs.length;
    const rootsAt = threadsAt + 4 * this.threads.length;
    const stackAt = rootsAt + 4 * (this.exactCount + this.maybeCount);
    const u32 = block.u32;
    const r = record >>> 2;
    u32[r + (COLLECT_SHAPES >>> 2)] = shapesAt;
    u32[r + (COLLECT_SHAPE_COUNT >>> 2)] = table.entries.length / (SHAPE_ENTRY_BYTES >>> 2);
    u32[r + (COLLECT_REFS >>> 2)] = refsAt;
    u32[r + (COLLECT_REF_COUNT >>> 2)] = table.refs.length;
    u32[r + (COLLECT_THREADS >>> 2)] = threadsAt;
    u32[r + (COLLECT_THREAD_COUNT >>> 2)] = this.threads.length;
    u32[r + (COLLECT_STACK >>> 2)] = stackAt;
    u32[r + (COLLECT_STACK_CAPACITY >>> 2)] = capacity;
    u32.set(table.entries, shapesAt >>> 2);
    u32.set(table.refs, refsAt >>> 2);
    for (let i = 0; i < this.threads.length; i++) u32[(threadsAt >>> 2) + i] = this.threads[i]!;
    u32.set(this.exactRoots.subarray(0, this.exactCount), rootsAt >>> 2);
    u32.set(this.maybeRoots.subarray(0, this.maybeCount), (rootsAt >>> 2) + this.exactCount);
    u32[HEAP_COLLECTION >>> 2] = record;
    const stress = this.stress ? COLLECT_STRESS : 0;
    const call = (flags: number): number => {
      u32[r + (COLLECT_FLAGS >>> 2)] = flags | stress;
      return this.native!.collect(rootsAt, this.exactCount, this.maybeCount) >>> 0;
    };
    let high = 0;
    try {
      let result: number;
      if (this.mode === 'crosscheck') {
        result = call(COLLECT_MARK_ONLY);
        high = u32[r + (COLLECT_HIGH >>> 2)]!;
        this.compareMarks(result, record);
        result = call(COLLECT_SWEEP_ONLY);
      } else {
        result = call(0);
      }
      high = Math.max(high, u32[r + (COLLECT_HIGH >>> 2)]!);
      const rescans = u32[r + (COLLECT_RESCANS >>> 2)]!;
      this.lastRescans = rescans;
      counts.rescans += rescans;
      if (rescans > 0) this.stackWords = Math.min(MAX_STACK_WORDS, 2 * this.stackWords);
      if (result !== COLLECT_DONE) throw this.nativeError(result, record);
      counts.native++;
      if (onFree !== undefined) {
        const n = u32[r + (COLLECT_FREED >>> 2)]!;
        if (n > capacity) throw new Error(`the C collector freed ${n} objects, more than the ${capacity} its list holds`);
        const list = u32.slice(stackAt >>> 2, (stackAt >>> 2) + n);
        for (let i = 0; i < n; i++) onFree(list[i]!);
      }
      return u32[r + (COLLECT_FREED_BYTES >>> 2)]!;
    } finally {
      u32[HEAP_COLLECTION >>> 2] = 0;
      u32.fill(0, record >>> 2, (stackAt >>> 2) + Math.max(high, 1));
      this.clearMarks();
    }
  }

  /** The Error the C collector's result `result` stands for, from the details in the record at `record`. */
  private nativeError(result: number, record: number): Error {
    const u32 = this.block.u32;
    const r = record >>> 2;
    const a = u32[r + (COLLECT_DETAIL_A >>> 2)]!;
    const b = u32[r + (COLLECT_DETAIL_B >>> 2)]!;
    const c = u32[r + (COLLECT_DETAIL_C >>> 2)]!;
    const d = u32[r + (COLLECT_DETAIL_D >>> 2)]!;
    switch (result) {
      case COLLECT_BAD_ROOT: return rootError(a);
      case COLLECT_CORRUPT: return corruptError(a, b, c);
      case COLLECT_NO_SHAPE: return noShapeError(a, b);
      case COLLECT_PAST_TOP: return pastTopError(a, b, c);
      case COLLECT_COVERS: return coversError(a, b, c, d);
      case COLLECT_DEEP_THREAD: return deepThreadError(a, b);
      case COLLECT_BAD_HEAP: return new Error("the C collector found the block's header not laid out as a block's: the heap is corrupt");
      default: return new Error(`the C collector refused its collection record (result ${result})`);
    }
  }

  /**
   * The cross-check: with the C collector's marks set (its result `result`), runs this file's marker on the same heap
   * and throws unless both marked the same objects, or both failed with the same Error (which is thrown). Leaves this
   * file's marks set for the C sweep.
   */
  private compareMarks(result: number, record: number): void {
    const block = this.block;
    const from = block.firstObject >>> 6;
    const to = (block.highWater + 63) >>> 6;
    const cMarks = block.markBits.slice(from, to);
    const cError = result === COLLECT_DONE ? null : this.nativeError(result, record);
    this.clearMarks();
    this.marks = block.markBits;
    let tsError: Error | null = null;
    try {
      this.mark();
    } catch (e) {
      this.depth = 0;
      tsError = e instanceof Error ? e : new Error(String(e));
    }
    const disagree = (why: string): Error => new Error(`the C and TypeScript collectors disagree: ${why}`);
    if (cError !== null || tsError !== null) {
      if (cError === null || tsError === null || cError.message !== tsError.message) {
        throw disagree(`the C one ${cError === null ? 'marked' : `threw "${cError.message}"`}, the TypeScript one ${tsError === null ? 'marked' : `threw "${tsError.message}"`}`);
      }
      throw tsError;
    }
    const marks = block.markBits;
    for (let i = 0; i < cMarks.length; i++) {
      const diff = cMarks[i]! ^ marks[from + i]!;
      if (diff === 0) continue;
      const bit = 31 - Math.clz32(diff & -diff);
      const at = ((from + i) << 6) + (bit << 3);
      throw disagree(`object ${at} is ${(cMarks[i]! & (1 << bit)) !== 0 ? 'marked by the C one only' : 'marked by the TypeScript one only'}`);
    }
    counts.crossChecked++;
  }

  /** Gathers the roots of every source for the C collector, checking each exact root as `mark` does. */
  private gather(): void {
    const block = this.block;
    this.exactCount = 0;
    this.maybeCount = 0;
    this.threads.length = 0;
    const exact = (at: number): void => {
      if (at === 0) return;
      if (!block.isObject(at)) throw rootError(at);
      if (this.exactCount === this.exactRoots.length) this.exactRoots = grown(this.exactRoots);
      this.exactRoots[this.exactCount++] = at;
    };
    // a number that is not a whole number of 32 bits is no offset; the C code checks the rest
    const maybe = (n: number): void => {
      if (n >>> 0 !== n || n === 0) return;
      if (this.maybeCount === this.maybeRoots.length) this.maybeRoots = grown(this.maybeRoots);
      this.maybeRoots[this.maybeCount++] = n;
    };
    const thread = (record: number): void => void this.threads.push(record);
    for (const source of this.sources) source.roots(exact, maybe, thread);
  }

  /** The C collector's shape entries and reference slots, made from the shapes when they changed. */
  private shapeEntries(): { readonly entries: Uint32Array; readonly refs: Uint32Array } {
    if (this.shapeTable !== null) return this.shapeTable;
    let ids: number;
    if (this.shapes !== null) ids = this.shapes.length;
    else {
      // without the array, every id an object in the block has, up to the largest
      ids = 0;
      const u32 = this.block.u32;
      this.block.objects((at) => {
        ids = Math.max(ids, u32[at >>> 2]! + 1);
      });
    }
    const shapeAt = (id: number): ObjectShape | undefined => (this.shapes !== null ? this.shapes[id] : this.shapeOf(id));
    let refCount = 0;
    for (let id = 0; id < ids; id++) refCount += shapeAt(id)?.refSlots.length ?? 0;
    const words = SHAPE_ENTRY_BYTES >>> 2;
    const entries = new Uint32Array(ids * words);
    const refs = new Uint32Array(refCount);
    let next = 0;
    for (let id = 0; id < ids; id++) {
      const s = shapeAt(id);
      if (s === undefined) continue;
      const e = id * words;
      entries[e] = SHAPE_KNOWN | (s.refElements ? SHAPE_REF_ELEMENTS : 0) | (s.elementBytes << SHAPE_ELEMENT_SHIFT);
      entries[e + 1] = s.slots;
      entries[e + 2] = next;
      entries[e + 3] = s.refSlots.length;
      refs.set(s.refSlots, next);
      next += s.refSlots.length;
    }
    // without the array the shapes cannot say when they change: made again at every collection
    const table = { entries, refs };
    if (this.shapes !== null) this.shapeTable = table;
    return table;
  }
}

/** A copy of `a` twice as long. */
function grown(a: Uint32Array<ArrayBuffer>): Uint32Array<ArrayBuffer> {
  const b = new Uint32Array(a.length * 2);
  b.set(a);
  return b;
}
