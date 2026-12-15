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
 */

import { HEADER_BYTES, MAX_CLASS_BYTES, type Block } from './block';
import { HEAP_HEADS, HEAP_USED } from './native/layout';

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
  /** Calls `exact` for each reference held, and `maybe` for each number that may be one. */
  roots(exact: (at: number) => void, maybe: (n: number) => void): void;
}

/** The bytes an object of `shape` takes, `arrayLength` elements long when it is an array; what it is allocated with. */
export function objectBytes(shape: ObjectShape, arrayLength: number): number {
  return shape.elementBytes > 0 ? HEADER_BYTES + arrayLength * shape.elementBytes : HEADER_BYTES + 8 * shape.slots;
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

  /**
   * `shapeOf` gives a class id's shape; `shapes`, when given, is the same as an array indexed by class id, which the
   * marking and sweeping loops read instead of calling `shapeOf` once per object.
   */
  constructor(
    private readonly block: Block,
    private readonly shapeOf: (classId: number) => ObjectShape | undefined,
    private readonly shapes: readonly (ObjectShape | undefined)[] | null = null,
  ) {}

  /** Adds a source of roots, read at every collection. */
  addRoots(source: RootSource): void {
    this.sources.push(source);
  }

  /**
   * Marks from every source and frees the rest; returns the bytes freed (each object's size rounded up to 8, as the
   * block rounds).
   *
   * `onFree` runs once for each object freed, before that object's memory is released. It must not allocate, free
   * or collect. If it throws, the objects already swept stay freed and the object it threw for stays allocated, so
   * it may run again for that object at the next collection.
   *
   * Throws for a root or a reference inside an object that is neither 0 nor a live object's start, for an object
   * whose class has no shape, and for an unreachable object whose size (an array's length word is not trusted) would
   * reach past the used part of the block, or, in stress mode, over another object's start; after a throw, every
   * mark bit is cleared again (and nothing has been freed when it came while marking).
   */
  collect(onFree?: (at: number) => void): number {
    this.marks = this.block.markBits;
    try {
      this.mark();
      return this.sweep(onFree);
    } catch (err) {
      this.depth = 0;
      throw err;
    } finally {
      // a mark is set only at an object's start, below the top
      this.marks.fill(0, this.block.firstObject >>> 6, (this.block.highWater + 63) >>> 6);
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

  private mark(): void {
    const block = this.block;
    const exact = (at: number): void => {
      if (at === 0) return;
      if (!block.isObject(at)) throw new Error(`root ${at} is not a live object`);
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
      if (shape === undefined) throw new Error(`object ${at} has class id ${id}, which has no shape`);
      if (shape.elementBytes > 0) {
        if (!shape.refElements) continue;
        const first = (at + HEADER_BYTES) >>> 2;
        const length = u32[(at >>> 2) + 3]!;
        for (let i = 0; i < length; i++) {
          const ref = u32[first + i]!;
          if (ref === 0) continue;
          if ((ref & 7) !== 0 || ref >= top || (starts[ref >>> 6]! & (1 << ((ref >>> 3) & 7))) === 0) this.corrupt(at, id, ref);
          const bit = 1 << ((ref >>> 3) & 7);
          const byte = ref >>> 6;
          if ((marks[byte]! & bit) !== 0) continue;
          marks[byte] = marks[byte]! | bit;
          if (this.depth === this.stack.length) this.growStack();
          this.stack[this.depth++] = ref;
        }
      } else {
        const refSlots = shape.refSlots;
        const fields = (at + HEADER_BYTES) >>> 2;
        for (let i = 0; i < refSlots.length; i++) {
          const ref = u32[fields + 2 * refSlots[i]!]!;
          if (ref === 0) continue;
          if ((ref & 7) !== 0 || ref >= top || (starts[ref >>> 6]! & (1 << ((ref >>> 3) & 7))) === 0) this.corrupt(at, id, ref);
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

  /** A reference inside the object at `holder` that is not a live object's start: the heap is corrupt. */
  private corrupt(holder: number, id: number, ref: number): never {
    throw new Error(`object ${holder} of class id ${id} holds ${ref}, which is not a live object: the heap is corrupt`);
  }

  /**
   * Stress mode: throws when another object's start bit lies strictly inside the span an unreachable object is about
   * to be freed with, which means its length or class says it is larger than the space it was given.
   */
  private checkSpan(starts: Uint8Array, at: number, n: number, id: number, length: number): void {
    for (let p = at + 8; p < at + n; p += 8) {
      if ((starts[p >>> 6]! & (1 << ((p >>> 3) & 7))) !== 0) {
        throw new Error(`object ${at} of class id ${id} has length ${length}, which covers the start of object ${p}: the heap is corrupt`);
      }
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
          if (shape === undefined) throw new Error(`object ${at} has class id ${id}, which has no shape`);
          const length = u32[(at >>> 2) + 3]!;
          const raw = shape.elementBytes > 0 ? HEADER_BYTES + length * shape.elementBytes : HEADER_BYTES + 8 * shape.slots;
          const n = raw < 0x40000000 ? (raw + 7) & ~7 : Math.ceil(raw / 8) * 8;
          if (at + n > end) {
            throw new Error(`object ${at} of class id ${id} has length ${length}, which reaches past the used block: the heap is corrupt`);
          }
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
}
