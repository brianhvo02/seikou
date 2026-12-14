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
 *   array length u32 at +12. The mark bit is the top bit (0x80000000) of the word at +4; its low 31 bits are the
 *   identity hash, which marking and unmarking leave alone. Outside a collection no object has the mark bit set.
 * - An object that is not an array: `slots` fields of 8 bytes each from +16. A reference field holds the referenced
 *   object's offset in the low 4 bytes of its slot, 0 for null.
 * - An array: `length` elements of `elementBytes` each, packed from +16. A reference array's elements are 4-byte
 *   offsets, 0 for null.
 * - An object's size is `objectBytes(shape, length)`, the number it is allocated and freed with.
 *
 * Marking is iterative, with an explicit stack, so a deep object graph cannot overflow the JavaScript stack. The
 * sweep walks every live allocation through `Block.objects`, clears the mark bit of each survivor and frees the rest.
 */

import { HEADER_BYTES, type Block } from './block';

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

const MARK = 0x80000000;
const HASH = 0x7fffffff;

/** A mark-and-sweep collector over one block; it never moves an object, so an offset stays valid while it is live. */
export class Collector {
  private readonly sources: RootSource[] = [];
  private stack = new Uint32Array(1024);
  private depth = 0;

  /** Test mode: freed memory is filled with 0xDD before it is freed, so a use of a freed object shows. */
  stress = false;

  constructor(
    private readonly block: Block,
    private readonly shapeOf: (classId: number) => ObjectShape | undefined,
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
   * reach past the used part of the block; after a throw, every mark bit is cleared again (and nothing has been
   * freed when it came while marking).
   */
  collect(onFree?: (at: number) => void): number {
    try {
      this.mark();
      return this.sweep(onFree);
    } catch (err) {
      this.depth = 0;
      this.unmarkAll();
      throw err;
    }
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
    const u32 = this.block.u32;
    const word = (at >>> 2) + 1;
    const flags = u32[word]!;
    if ((flags & MARK) !== 0) return;
    u32[word] = (flags | MARK) >>> 0;
    if (this.depth === this.stack.length) {
      const bigger = new Uint32Array(this.stack.length * 2);
      bigger.set(this.stack);
      this.stack = bigger;
    }
    this.stack[this.depth++] = at;
  }

  private drain(): void {
    const block = this.block;
    while (this.depth > 0) {
      const at = this.stack[--this.depth]!;
      const u32 = block.u32;
      const id = u32[at >>> 2]!;
      const shape = this.shapeOf(id);
      if (shape === undefined) throw new Error(`object ${at} has class id ${id}, which has no shape`);
      if (shape.elementBytes > 0) {
        if (!shape.refElements) continue;
        const first = (at + HEADER_BYTES) >>> 2;
        const length = u32[(at >>> 2) + 3]!;
        for (let i = 0; i < length; i++) {
          const ref = u32[first + i]!;
          if (ref !== 0) this.reach(at, id, ref);
        }
      } else {
        const refSlots = shape.refSlots;
        const fields = (at + HEADER_BYTES) >>> 2;
        for (let i = 0; i < refSlots.length; i++) {
          const ref = u32[fields + 2 * refSlots[i]!]!;
          if (ref !== 0) this.reach(at, id, ref);
        }
      }
    }
  }

  /** Marks a reference found inside the object at `holder`, which must be a live object's start. */
  private reach(holder: number, id: number, ref: number): void {
    if (!this.block.isObject(ref)) {
      throw new Error(`object ${holder} of class id ${id} holds ${ref}, which is not a live object: the heap is corrupt`);
    }
    this.push(ref);
  }

  private sweep(onFree: ((at: number) => void) | undefined): number {
    const block = this.block;
    let freed = 0;
    block.objects((at) => {
      const u32 = block.u32;
      const word = (at >>> 2) + 1;
      const flags = u32[word]!;
      if ((flags & MARK) !== 0) {
        u32[word] = flags & HASH;
        return;
      }
      const id = u32[at >>> 2]!;
      const shape = this.shapeOf(id);
      if (shape === undefined) throw new Error(`object ${at} has class id ${id}, which has no shape`);
      const length = u32[(at >>> 2) + 3]!;
      const bytes = objectBytes(shape, length);
      if (at + Math.ceil(bytes / 8) * 8 > block.highWater) {
        throw new Error(`object ${at} of class id ${id} has length ${length}, which reaches past the used block: the heap is corrupt`);
      }
      onFree?.(at);
      if (this.stress) block.i8.fill(-0x23, at, at + Math.ceil(bytes / 8) * 8);
      block.free(at, bytes);
      freed += Math.ceil(bytes / 8) * 8;
    });
    return freed;
  }

  private unmarkAll(): void {
    const block = this.block;
    block.objects((at) => {
      const word = (at >>> 2) + 1;
      block.u32[word] = block.u32[word]! & HASH;
    });
  }
}
