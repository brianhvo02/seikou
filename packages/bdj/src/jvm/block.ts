/*
 * Original code for Seikou: the block of memory Java objects live in, and its allocator.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import {
  BITMAP_BYTES_PER_BYTE,
  BLOCK_MAX_BYTES,
  BLOCK_RESERVED_BYTES,
  HEAP_ALLOCATIONS,
  HEAP_HEADER_BYTES,
  HEAP_HEADS,
  HEAP_LARGE_HEAD,
  HEAP_LIMIT,
  HEAP_LIVE_AFTER,
  HEAP_MARKS,
  HEAP_MARKS_BYTES,
  HEAP_MAX,
  HEAP_RESERVE,
  HEAP_SIZE,
  HEAP_STARTS,
  HEAP_STARTS_BYTES,
  HEAP_TOP,
  HEAP_USED,
  OBJECT_HEADER_BYTES,
  SIZE_CLASS_COUNT,
  SIZE_CLASS_MAX_BYTES,
} from './native/layout';

/**
 * The bytes at the start of every object: class id u32, flags and identity hash u32, monitor word u32, array length
 * u32. A field is 8 bytes at `HEADER_BYTES + 8 * slot`; array elements are packed by type from `HEADER_BYTES`, a
 * reference element taking 4 bytes.
 */
export const HEADER_BYTES = OBJECT_HEADER_BYTES;

/** The largest span served from a size class; a larger one is kept on the first-fit list. */
export const MAX_CLASS_BYTES = SIZE_CLASS_MAX_BYTES;

// The header's words, as indices into the block's 32-bit views.
const TOP = HEAP_TOP >>> 2;
const USED = HEAP_USED >>> 2;
const SIZE = HEAP_SIZE >>> 2;
const MAX = HEAP_MAX >>> 2;
const RESERVE = HEAP_RESERVE >>> 2;
const LARGE = HEAP_LARGE_HEAD >>> 2;
const HEADS = HEAP_HEADS >>> 2;
const STARTS = HEAP_STARTS >>> 2;
const STARTS_BYTES = HEAP_STARTS_BYTES >>> 2;
const MARKS = HEAP_MARKS >>> 2;
const MARKS_BYTES = HEAP_MARKS_BYTES >>> 2;
const LIVE_AFTER = HEAP_LIVE_AFTER >>> 2;
const LIMIT = HEAP_LIMIT >>> 2;
const ALLOCATIONS = HEAP_ALLOCATIONS >>> 2;

/** Rounds up to a multiple of 8 with arithmetic that does not wrap at 32 bits. */
const round8 = (n: number): number => Math.ceil(n / 8) * 8;

/** The bytes of each bitmap for a block of at most `max` bytes: one bit per 8 bytes, rounded up to 8. */
const bitmapBytes = (max: number): number => round8(Math.ceil(max / BITMAP_BYTES_PER_BYTE));

/** The block's size in `buffer`: its length rounded down to 8, at most the block's maximum. */
const sizeOf = (buffer: ArrayBuffer, max: number): number => Math.min(Math.floor(buffer.byteLength / 8) * 8, max);

/**
 * The memory a block lives in. `buffer` is the memory now; `grow` makes it at least `toBytes` long, keeping its bytes,
 * or answers false when it cannot (a memory may come out longer than asked, as a WebAssembly memory grows by pages).
 * After a growth the old buffer may be detached, so the block makes every view afresh from `buffer`.
 */
export interface BlockBacking {
  buffer(): ArrayBuffer;
  grow(toBytes: number): boolean;
}

/**
 * The default backing: an `ArrayBuffer` replaced by a larger copy at each growth, or, with `detach` set (the stress
 * mode), by `ArrayBuffer.prototype.transfer`, which detaches the old one.
 */
class CopyingBacking implements BlockBacking {
  detach = false;
  constructor(private current: ArrayBuffer) {}

  buffer(): ArrayBuffer {
    return this.current;
  }

  grow(toBytes: number): boolean {
    let next: ArrayBuffer;
    // ArrayBuffer.prototype.transfer (ES2024, in every supported browser and Node 24; not in the project's type lib)
    if (this.detach) next = (this.current as ArrayBuffer & { transfer(length: number): ArrayBuffer }).transfer(toBytes);
    else {
      next = new ArrayBuffer(toBytes);
      new Uint8Array(next).set(new Uint8Array(this.current));
    }
    this.current = next;
    return true;
  }
}

/** The bytes of a WebAssembly page. */
const PAGE_BYTES = 65536;

/**
 * A backing on a WebAssembly memory, as the C module gets it: growing calls `memory.grow` by the pages needed (false
 * when that throws, at the memory's maximum) and copies nothing, since the memory keeps its bytes; the old
 * `memory.buffer` is detached then.
 */
export function memoryBacking(memory: WebAssembly.Memory): BlockBacking {
  return {
    buffer: () => memory.buffer,
    grow(toBytes) {
      const pages = Math.ceil(toBytes / PAGE_BYTES) - memory.buffer.byteLength / PAGE_BYTES;
      if (pages <= 0) return true;
      try {
        memory.grow(pages);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * One contiguous block of memory with an allocator. A reference is an object's byte offset in the block and 0 is
 * null. All of the allocator's state is in the block itself, laid out by `native/layout.ts`: after 8 reserved bytes, a
 * header of 32-bit words (the bump pointer, the bytes in use, the collection accounting, the block's size and maximum,
 * the free lists' heads, and where the two bitmaps are), then the C module's own area (NATIVE_AREA: its static data
 * and stack when it runs over this memory; the block never touches it), then the start bitmap and the collector's mark
 * bitmap, each sized for the block's maximum, then the objects. Another party that reads and writes the same words, or a second
 * `Block` attached to the same bytes (`Block.attach`), allocates from the same heap. The bytes are a backing's
 * (`BlockBacking`): by default an `ArrayBuffer` that grows by making a larger one and copying, or a WebAssembly memory
 * (`memoryBacking`) that grows in place. Either way every view is replaced at a growth: code must read the view fields
 * afresh after anything that may allocate and never keep a view across one. The block's size (the header's) is the
 * backing's length rounded down to 8 and capped at the maximum.
 *
 * Free spans are kept in size classes for 8 to 256 bytes, each a list threaded through the freed spans themselves
 * (the first 4 bytes of a free span hold the next span's offset), and one first-fit list for larger spans (next
 * offset, then size). Neighbouring free spans are not merged: coalescing is left out.
 */
export class Block {
  private readonly backing: BlockBacking;
  private buffer: ArrayBuffer;
  private v8: Int8Array;
  private v16u: Uint16Array;
  private v16: Int16Array;
  private v32: Int32Array;
  private v32u: Uint32Array;
  private vf32: Float32Array;
  private vf64: Float64Array;
  private v64: BigInt64Array;
  /** The start bitmap, a view of its place in the block. */
  private starts: Uint8Array;
  /** The mark bitmap, a view of its place in the block. */
  private marks: Uint8Array;
  /** How many times the block has grown: every view is replaced each time. */
  grows = 0;
  /**
   * Test mode (the store's stress mode): growing detaches the old buffer, so that a view taken before the growth reads
   * as empty and writes nothing, as a WebAssembly memory's old buffer would once it grows. Off otherwise: a stale view
   * still reads the values copied at the growth, so detaching would only turn a quiet bug into lost reads for people.
   */
  get detachOnGrow(): boolean {
    return this.backing instanceof CopyingBacking && this.backing.detach;
  }

  set detachOnGrow(on: boolean) {
    // a WebAssembly memory always detaches its old buffer when it grows
    if (this.backing instanceof CopyingBacking) this.backing.detach = on;
  }

  /**
   * A new, empty block of `initialBytes` that may grow to `maxBytes` (rounded down to 8), in a new `ArrayBuffer` or on
   * `backing`, whose bytes must all be zero (a fresh WebAssembly memory is) and which is grown to `initialBytes` if it
   * is shorter. The header and both bitmaps (each `maxBytes / 64` bytes) come first, so a block asked to start
   * smaller than they are and 64 bytes more starts at that size; a maximum too small to hold them and one object is
   * refused with a RangeError. `collectorReserve` (a multiple of 8, 0 by default) is HEAP_RESERVE: the bytes past the
   * top no allocation takes, kept for the C collector's record, roots and mark stack (collector.ts); the block starts
   * large enough to hold them, and a maximum too small to hold them and one object too is refused.
   */
  constructor(
    opts: { initialBytes: number; maxBytes: number; backing?: BlockBacking; collectorReserve?: number } | { attach: ArrayBuffer | BlockBacking },
  ) {
    if ('attach' in opts) {
      this.backing = opts.attach instanceof ArrayBuffer ? new CopyingBacking(opts.attach) : opts.attach;
      this.buffer = this.backing.buffer();
      Block.validate(this.buffer);
    } else {
      const max = Math.min(Math.floor(opts.maxBytes / 8) * 8, BLOCK_MAX_BYTES);
      const bitmap = bitmapBytes(max);
      const first = Block.overhead(max);
      const reserve = opts.collectorReserve ?? 0;
      if (!(reserve >= 0 && reserve % 8 === 0)) throw new RangeError(`a collector reserve of ${reserve} bytes is not a multiple of 8`);
      if (!(max >= first + 8 + reserve)) {
        throw new RangeError(`a block of at most ${opts.maxBytes} bytes cannot hold its header, its bitmaps, an object and the collector's reserve`);
      }
      const initial = Math.min(Math.max(round8(opts.initialBytes), first + 64 + reserve), max);
      this.backing = opts.backing ?? new CopyingBacking(new ArrayBuffer(initial));
      if (this.backing.buffer().byteLength < initial && !this.backing.grow(initial)) {
        throw new RangeError(`the block's memory cannot grow to its first ${initial} bytes`);
      }
      this.buffer = this.backing.buffer();
      const h = new Int32Array(this.buffer);
      h[TOP] = first;
      h[SIZE] = sizeOf(this.buffer, max);
      h[MAX] = max;
      h[RESERVE] = reserve;
      h[STARTS] = HEAP_HEADER_BYTES;
      h[STARTS_BYTES] = bitmap;
      h[MARKS] = HEAP_HEADER_BYTES + bitmap;
      h[MARKS_BYTES] = bitmap;
    }
    const buffer = this.buffer;
    const h = new Int32Array(buffer);
    this.v8 = new Int8Array(buffer);
    this.v16u = new Uint16Array(buffer);
    this.v16 = new Int16Array(buffer);
    this.v32 = h;
    this.v32u = new Uint32Array(buffer);
    this.vf32 = new Float32Array(buffer);
    this.vf64 = new Float64Array(buffer);
    this.v64 = new BigInt64Array(buffer);
    this.starts = new Uint8Array(buffer, h[STARTS]!, h[STARTS_BYTES]!);
    this.marks = new Uint8Array(buffer, h[MARKS]!, h[MARKS_BYTES]!);
  }

  /** The bytes before the first object in a block of at most `maxBytes`: the header and the two bitmaps. */
  static overhead(maxBytes: number): number {
    return HEAP_HEADER_BYTES + 2 * bitmapBytes(Math.min(Math.floor(maxBytes / 8) * 8, BLOCK_MAX_BYTES));
  }

  /**
   * The maximum a block needs for its objects to take `room` bytes (a multiple of 8) beside its header and bitmaps:
   * the fixed point of `room + overhead(max)`, since the bitmaps are sized for the maximum they are part of. It is
   * reached from below in a step or two (the overhead grows by 1/32 of what it is added to), and capped at the
   * largest block.
   */
  static maxFor(room: number): number {
    let max = room;
    for (;;) {
      const next = Math.min(room + Block.overhead(max), BLOCK_MAX_BYTES);
      if (next === max) return max;
      max = next;
    }
  }

  /**
   * A block over `buffer` or a backing's bytes, whose header already describes them (a block's bytes, or memory
   * another party laid out the same way): everything is read from the header and nothing is written. Throws when the
   * header does not fit the bytes.
   */
  static attach(buffer: ArrayBuffer | BlockBacking): Block {
    return new Block({ attach: buffer });
  }

  /** Throws unless the header in `buffer` describes a block of its length laid out as `native/layout.ts` says. */
  private static validate(buffer: ArrayBuffer): void {
    const bytes = buffer.byteLength;
    const fail = (why: string): never => {
      throw new Error(`these ${bytes} bytes are not a block: ${why}`);
    };
    if (bytes < HEAP_HEADER_BYTES || bytes % 8 !== 0) fail('too short, or not a multiple of 8');
    const h = new Int32Array(buffer);
    const max = h[MAX]!;
    if (max > BLOCK_MAX_BYTES || max % 8 !== 0) fail(`the header gives a maximum of ${max}`);
    if (h[SIZE] !== sizeOf(buffer, max)) fail(`the header gives a size of ${h[SIZE]}`);
    const bitmap = bitmapBytes(max);
    if (h[STARTS] !== HEAP_HEADER_BYTES || h[STARTS_BYTES] !== bitmap || h[MARKS] !== HEAP_HEADER_BYTES + bitmap || h[MARKS_BYTES] !== bitmap) {
      fail('the bitmaps are not where the layout puts them');
    }
    const top = h[TOP]!;
    // the top within the block's own size (a memory in whole pages may be longer), so the list heads below it are too
    if (top < HEAP_HEADER_BYTES + 2 * bitmap || top > h[SIZE]! || top % 8 !== 0) fail(`the header gives a top of ${top}`);
    const reserve = h[RESERVE]!;
    if (reserve < 0 || reserve % 8 !== 0 || top + reserve > h[SIZE]!) fail(`the header gives a collector reserve of ${reserve}`);
    if (h[USED]! < 0 || h[USED]! > top) fail(`the header gives ${h[USED]} bytes in use`);
    // the room may be below 0 (an OutOfMemoryError was made from the reserve); the other accounting may not
    if (h[LIVE_AFTER]! < 0 || h[LIMIT]! < 0 || h[ALLOCATIONS]! < 0) fail('the header\'s accounting is negative');
    const large = h[LARGE]!;
    if (large !== 0 && (large < HEAP_HEADER_BYTES + 2 * bitmap || large >= top || large % 8 !== 0)) fail(`the large list starts at ${large}`);
    for (let k = 0; k < SIZE_CLASS_COUNT; k++) {
      const at = h[HEADS + k]!;
      if (at !== 0 && (at < 0 || at >= top || at % 8 !== 0)) fail(`size class ${k} starts at ${at}`);
    }
  }

  /** The block as bytes. */
  get i8(): Int8Array { return this.v8; }
  /** The block as unsigned 16-bit values. */
  get u16(): Uint16Array { return this.v16u; }
  /** The block as signed 16-bit values. */
  get i16(): Int16Array { return this.v16; }
  /** The block as signed 32-bit values. */
  get i32(): Int32Array { return this.v32; }
  /** The block as unsigned 32-bit values. */
  get u32(): Uint32Array { return this.v32u; }
  /** The block as 32-bit floats. */
  get f32(): Float32Array { return this.vf32; }
  /** The block as 64-bit floats. */
  get f64(): Float64Array { return this.vf64; }
  /** The block as signed 64-bit integers. */
  get i64(): BigInt64Array { return this.v64; }

  /** The offset just past the last byte ever handed out; no allocation, live or freed, reaches beyond it. */
  get highWater(): number { return this.v32[TOP]!; }

  /** The sum of the sizes (rounded up to 8) of the allocations not yet freed; the header and bitmaps are not counted. */
  get usedBytes(): number { return this.v32[USED]!; }

  /** The offset of the first byte an object may take: just past the header and the two bitmaps. */
  get firstObject(): number { return this.v32[MARKS]! + this.v32[MARKS_BYTES]!; }

  /** The most bytes the block may grow to. */
  get maxBytes(): number { return this.v32[MAX]!; }

  /** The block's size now (the header's): its memory, rounded down to 8 and at most the maximum. */
  get sizeBytes(): number { return this.v32[SIZE]!; }

  /**
   * HEAP_RESERVE: the bytes past the top that no allocation takes, always within the block's size. The C collector's
   * memory; zero, as the never-used end is, outside a collection.
   */
  get collectorReserve(): number { return this.v32[RESERVE]!; }

  /**
   * Bytes for an object, zeroed and 8-byte aligned; 0 when there is no room even after growing to the maximum, and
   * for any `bytes` that is not a finite number from 0 to the maximum (nothing changes then). `bytes` is rounded up
   * to a multiple of 8; 0 gets the smallest span, 8 bytes, since an object always has a header.
   */
  alloc(bytes: number): number {
    let h = this.v32;
    if (!(bytes >= 0 && bytes <= h[MAX]!)) return 0;
    // the maximum is under 2 GiB, so 32-bit arithmetic rounds it safely
    const n = bytes <= 8 ? 8 : (bytes + 7) & ~7;
    let at: number;
    if (n <= MAX_CLASS_BYTES) {
      // the size class's free list, inline: this runs for nearly every object
      const k = HEADS + (n >>> 3);
      at = h[k]!;
      if (at !== 0) {
        h[k] = h[at >>> 2]!;
        const f = this.vf64;
        for (let i = at >>> 3, end = (at + n) >>> 3; i < end; i++) f[i] = 0;
      }
    } else {
      at = this.takeLarge(n);
      if (at !== 0) this.v8.fill(0, at, at + n);
    }
    if (at === 0) {
      at = h[TOP]!;
      // the collector's reserve stays free past the new top
      const end = at + n + h[RESERVE]!;
      if (end > h[SIZE]!) {
        if (!this.grow(end)) return 0;
        h = this.v32;
      }
      // never handed out before, so still zero
      h[TOP] = at + n;
    }
    this.starts[at >>> 6] |= 1 << ((at >>> 3) & 7);
    h[USED] = h[USED]! + n;
    return at;
  }

  /**
   * Gives back an allocation; `bytes` must be what `alloc` was asked for (only the start is checked, not the size).
   * Throws when `at` is not the start of a live allocation, so a double free cannot corrupt the free lists.
   */
  free(at: number, bytes: number): void {
    if (!this.isObject(at)) throw new Error(`free of ${at}, which is not the start of a live allocation`);
    this.freeSpan(at, Math.max(round8(bytes), 8));
  }

  /**
   * The collector's free: gives back `n` bytes (a multiple of 8, at least 8) at `at`, which the caller knows to be the
   * start of a live allocation of that size; nothing is checked.
   */
  freeSpan(at: number, n: number): void {
    this.starts[at >>> 6] &= ~(1 << ((at >>> 3) & 7));
    this.v32[USED] = this.v32[USED]! - n;
    this.release(at, n);
  }

  /**
   * One bit per 8 bytes of the block, set at the start of every live allocation (bit `(at >>> 3) & 7` of byte
   * `at >>> 6`): a view of the start bitmap in the block. The collector reads it to walk the allocations; it is
   * replaced when the block grows.
   */
  get startBits(): Uint8Array {
    return this.starts;
  }

  /**
   * The collector's mark bitmap, laid out as the start bitmap: a view of its place in the block, all clear outside a
   * collection. It is replaced when the block grows.
   */
  get markBits(): Uint8Array {
    return this.marks;
  }

  /** Whether `at` is the start of a live object. Safe for any number. */
  isObject(at: number): boolean {
    if (!Number.isInteger(at) || at < BLOCK_RESERVED_BYTES || at >= this.v32[TOP]! || (at & 7) !== 0) return false;
    return (this.starts[at >>> 6]! & (1 << ((at >>> 3) & 7))) !== 0;
  }

  /**
   * Calls `visit` with the start of every live allocation, in address order. `visit` may free the allocation it is
   * given; freeing any other allocation or allocating during the walk is not allowed.
   */
  objects(visit: (at: number) => void): void {
    const end = this.v32[TOP]!;
    const starts = this.starts;
    const last = (end - 1) >>> 6;
    for (let i = this.firstObject >>> 6; i <= last; i++) {
      const bits = starts[i]!;
      if (bits === 0) continue;
      for (let bit = 0; bit < 8; bit++) {
        if ((bits & (1 << bit)) === 0) continue;
        const at = (i << 6) + (bit << 3);
        if (at >= end) return;
        visit(at);
      }
    }
  }

  private release(at: number, n: number): void {
    const h = this.v32;
    if (n <= MAX_CLASS_BYTES) {
      const k = HEADS + (n >>> 3);
      h[at >>> 2] = h[k]!;
      h[k] = at;
    } else {
      h[at >>> 2] = h[LARGE]!;
      h[(at >>> 2) + 1] = n;
      h[LARGE] = at;
    }
  }

  private takeLarge(n: number): number {
    const h = this.v32;
    let prev = 0;
    for (let at = h[LARGE]!; at !== 0; prev = at, at = h[at >>> 2]!) {
      const size = h[(at >>> 2) + 1]!;
      if (size < n) continue;
      const next = h[at >>> 2]!;
      if (prev === 0) h[LARGE] = next;
      else h[prev >>> 2] = next;
      if (size > n) this.release(at + n, size - n);
      return at;
    }
    return 0;
  }

  /**
   * Grows the backing to hold at least `needed` bytes (twice the size, when the maximum allows) and makes every view
   * afresh from its buffer; false at the maximum, or when the backing cannot grow.
   */
  private grow(needed: number): boolean {
    const max = this.v32[MAX]!;
    if (needed > max) return false;
    const size = Math.min(Math.max(this.v32[SIZE]! * 2, round8(needed)), max);
    if (!this.backing.grow(size)) return false;
    const buffer = this.backing.buffer();
    const h = new Int32Array(buffer);
    h[SIZE] = sizeOf(buffer, max);
    this.buffer = buffer;
    this.v8 = new Int8Array(buffer);
    this.v16u = new Uint16Array(buffer);
    this.v16 = new Int16Array(buffer);
    this.v32 = h;
    this.v32u = new Uint32Array(buffer);
    this.vf32 = new Float32Array(buffer);
    this.vf64 = new Float64Array(buffer);
    this.v64 = new BigInt64Array(buffer);
    this.starts = new Uint8Array(buffer, h[STARTS]!, h[STARTS_BYTES]!);
    this.marks = new Uint8Array(buffer, h[MARKS]!, h[MARKS_BYTES]!);
    this.grows++;
    return true;
  }
}
