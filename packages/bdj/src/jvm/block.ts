/*
 * Original code for Seikou: the block of memory Java objects live in, and its allocator.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/**
 * The bytes at the start of every object: class id u32, flags and identity hash u32, monitor word u32, array length
 * u32. A field is 8 bytes at `HEADER_BYTES + 8 * slot`; array elements are packed by type from `HEADER_BYTES`, a
 * reference element taking 4 bytes.
 */
export const HEADER_BYTES = 16;

/** The bytes at the start of the block that are never handed out, so that offset 0 can mean null. */
const RESERVED = 8;
/** The largest span served from a size class; a larger one is kept on the first-fit list. */
export const MAX_CLASS_BYTES = 256;
const CLASS_COUNT = MAX_CLASS_BYTES / 8 + 1;
/** The largest block: offsets stay below 2 GiB, so they fit the int32 words of quickened code and 32-bit arithmetic. */
const MAX_BLOCK = 0x7ffffff8;

/** Rounds up to a multiple of 8 with arithmetic that does not wrap at 32 bits. */
const round8 = (n: number): number => Math.ceil(n / 8) * 8;

/**
 * One contiguous block of memory with an allocator. A reference is an object's byte offset in the block and 0 is
 * null. `starts`, `top`, `used`, `heads`, `capacity` and `vf64` are the allocator's own state, public only so that
 * the store's allocation of small objects (store.ts allocateObject) can do what `alloc` does without a call: nothing
 * else may touch them. The block grows by making a new, larger `ArrayBuffer` and copying, so every view is replaced then: code must
 * read the view fields afresh after anything that may allocate and never keep a view across one.
 *
 * Free spans are kept in size classes for 8 to 256 bytes, each a list threaded through the freed spans themselves
 * (the first 4 bytes of a free span hold the next span's offset), and one first-fit list for larger spans (next
 * offset, then size). Neighbouring free spans are not merged: coalescing is left out.
 */
export class Block {
  private readonly maxBytes: number;
  private buffer: ArrayBuffer;
  private v8: Int8Array;
  private v16u: Uint16Array;
  private v16: Int16Array;
  private v32: Int32Array;
  private v32u: Uint32Array;
  private vf32: Float32Array;
  /** The block as 64-bit floats (`f64`); the store's fast path zeroes reused spans through it. */
  vf64: Float64Array;
  private v64: BigInt64Array;
  /** One bit per 8 bytes of the block: set at the start of every live object. */
  starts: Uint8Array;
  /** The next never-used byte. */
  top = RESERVED;
  /** The bytes allocated and not freed (usedBytes). */
  used = 0;
  /** Head of each size class's free list, by span bytes / 8; 0 is an empty list. */
  readonly heads = new Int32Array(CLASS_COUNT);
  private largeHead = 0;
  /** How many times the block has grown: every view is replaced each time. */
  grows = 0;
  /** The buffer's size in bytes (kept apart: reading an ArrayBuffer's byteLength is a call without a JIT). */
  capacity: number;
  /**
   * Test mode (the store's stress mode): growing detaches the old buffer, so that a view taken before the growth reads
   * as empty and writes nothing, as a WebAssembly memory's old buffer would once it grows. Off otherwise: a stale view
   * still reads the values copied at the growth, so detaching would only turn a quiet bug into lost reads for people.
   */
  detachOnGrow = false;

  constructor(opts: { initialBytes: number; maxBytes: number }) {
    this.maxBytes = Math.min(Math.floor(opts.maxBytes / 8) * 8, MAX_BLOCK);
    const initial = Math.min(Math.max(round8(opts.initialBytes), 64), this.maxBytes);
    this.buffer = new ArrayBuffer(initial);
    this.capacity = initial;
    this.starts = new Uint8Array(Math.ceil(initial / 64));
    this.v8 = new Int8Array(this.buffer);
    this.v16u = new Uint16Array(this.buffer);
    this.v16 = new Int16Array(this.buffer);
    this.v32 = new Int32Array(this.buffer);
    this.v32u = new Uint32Array(this.buffer);
    this.vf32 = new Float32Array(this.buffer);
    this.vf64 = new Float64Array(this.buffer);
    this.v64 = new BigInt64Array(this.buffer);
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
  get highWater(): number { return this.top; }

  /** The sum of the sizes (rounded up to 8) of the allocations not yet freed. */
  get usedBytes(): number { return this.used; }

  /**
   * Bytes for an object, zeroed and 8-byte aligned; 0 when there is no room even after growing to the maximum, and
   * for any `bytes` that is not a finite number from 0 to the maximum (nothing changes then). `bytes` is rounded up
   * to a multiple of 8; 0 gets the smallest span, 8 bytes, since an object always has a header.
   */
  alloc(bytes: number): number {
    if (!(bytes >= 0 && bytes <= this.maxBytes)) return 0;
    // the maximum is under 2 GiB, so 32-bit arithmetic rounds it safely
    const n = bytes <= 8 ? 8 : (bytes + 7) & ~7;
    let at: number;
    if (n <= MAX_CLASS_BYTES) {
      // the size class's free list, inline: this runs for nearly every object
      const k = n >>> 3;
      at = this.heads[k]!;
      if (at !== 0) {
        this.heads[k] = this.v32u[at >>> 2]!;
        const f = this.vf64;
        for (let i = at >>> 3, end = (at + n) >>> 3; i < end; i++) f[i] = 0;
      }
    } else {
      at = this.takeLarge(n);
      if (at !== 0) this.v8.fill(0, at, at + n);
    }
    if (at === 0) {
      if (this.top + n > this.capacity && !this.grow(this.top + n)) return 0;
      // never handed out before, so still zero
      at = this.top;
      this.top += n;
    }
    this.starts[at >>> 6] |= 1 << ((at >>> 3) & 7);
    this.used += n;
    return at;
  }

  /**
   * Gives back an allocation; `bytes` must be what `alloc` was asked for (only the start is checked, not the size).
   * Throws when `at` is not the start of a live allocation, so a double free cannot corrupt the free lists.
   */
  free(at: number, bytes: number): void {
    if (!this.isObject(at)) throw new Error(`free of ${at}, which is not the start of a live allocation`);
    const n = Math.max(round8(bytes), 8);
    this.starts[at >>> 6] &= ~(1 << ((at >>> 3) & 7));
    this.used -= n;
    this.release(at, n);
  }

  /**
   * The collector's free: gives back `n` bytes (a multiple of 8, at least 8) at `at`, which the caller knows to be the
   * start of a live allocation of that size; nothing is checked.
   */
  freeSpan(at: number, n: number): void {
    this.starts[at >>> 6] &= ~(1 << ((at >>> 3) & 7));
    this.used -= n;
    this.release(at, n);
  }

  /**
   * One bit per 8 bytes of the block, set at the start of every live allocation (bit `(at >>> 3) & 7` of byte
   * `at >>> 6`). The collector reads it to walk the allocations; it is replaced when the block grows.
   */
  get startBits(): Uint8Array {
    return this.starts;
  }

  /** Whether `at` is the start of a live object. Safe for any number. */
  isObject(at: number): boolean {
    if (!Number.isInteger(at) || at < RESERVED || at >= this.top || (at & 7) !== 0) return false;
    return (this.starts[at >>> 6]! & (1 << ((at >>> 3) & 7))) !== 0;
  }

  /**
   * Calls `visit` with the start of every live allocation, in address order. `visit` may free the allocation it is
   * given; freeing any other allocation or allocating during the walk is not allowed.
   */
  objects(visit: (at: number) => void): void {
    const end = this.top;
    const last = (end - 1) >>> 6;
    for (let i = RESERVED >>> 6; i <= last; i++) {
      const bits = this.starts[i]!;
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
    if (n <= MAX_CLASS_BYTES) {
      this.v32u[at >>> 2] = this.heads[n >>> 3]!;
      this.heads[n >>> 3] = at;
    } else {
      this.v32u[at >>> 2] = this.largeHead;
      this.v32u[(at >>> 2) + 1] = n;
      this.largeHead = at;
    }
  }

  private takeLarge(n: number): number {
    let prev = 0;
    for (let at = this.largeHead; at !== 0; prev = at, at = this.v32u[at >>> 2]!) {
      const size = this.v32u[(at >>> 2) + 1]!;
      if (size < n) continue;
      const next = this.v32u[at >>> 2]!;
      if (prev === 0) this.largeHead = next;
      else this.v32u[prev >>> 2] = next;
      if (size > n) this.release(at + n, size - n);
      return at;
    }
    return 0;
  }

  /** Replaces the buffer and every view with a larger copy holding at least `needed` bytes; false at the maximum. */
  private grow(needed: number): boolean {
    if (needed > this.maxBytes) return false;
    const size = Math.min(Math.max(this.buffer.byteLength * 2, round8(needed)), this.maxBytes);
    let buffer: ArrayBuffer;
    // ArrayBuffer.prototype.transfer (ES2024, in every supported browser and Node 24; not in the project's type lib)
    if (this.detachOnGrow) buffer = (this.buffer as ArrayBuffer & { transfer(length: number): ArrayBuffer }).transfer(size);
    else {
      buffer = new ArrayBuffer(size);
      new Uint8Array(buffer).set(this.v8);
    }
    const starts = new Uint8Array(Math.ceil(size / 64));
    starts.set(this.starts);
    this.buffer = buffer;
    this.capacity = size;
    this.starts = starts;
    this.v8 = new Int8Array(buffer);
    this.v16u = new Uint16Array(buffer);
    this.v16 = new Int16Array(buffer);
    this.v32 = new Int32Array(buffer);
    this.v32u = new Uint32Array(buffer);
    this.vf32 = new Float32Array(buffer);
    this.vf64 = new Float64Array(buffer);
    this.v64 = new BigInt64Array(buffer);
    this.grows++;
    return true;
  }
}
