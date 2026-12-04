// SPDX-License-Identifier: LGPL-3.0-or-later
import { instantiateStandaloneWasm } from '../util/standalone-wasm';

/** The exports of mvc.wasm (packages/engine/wasm/mvc/shim.c) plus its allocator. Pointers are byte offsets into `memory`. */
export interface MvcWasm {
  readonly memory: WebAssembly.Memory;
  /** Opens a decoder; a non-zero `baseIsRight` puts the base view in the right half of a pair. Returns a handle, 0 when it cannot be opened. */
  mvc_open(baseIsRight: number): number;
  /** Decodes the whole NAL units of `length` bytes of Annex B at `input`. Returns the units refused, or -1 when out of memory. */
  mvc_push(handle: number, input: number, length: number): number;
  /** Ends the stream: every picture still held comes out. Returns 0, or -1 when out of memory. */
  mvc_flush(handle: number): number;
  /** Takes the next picture for the accessors: 1, or 0 when none is ready. */
  mvc_receive(handle: number): number;
  /** Drops every picture held (a seek); decoding starts again at the next key picture. */
  mvc_reset(handle: number): void;
  mvc_close(handle: number): void;
  /** Where the taken picture's planes are, tightly packed I420. */
  mvc_picture_data(handle: number): number;
  /** The planes' size in bytes. */
  mvc_picture_size(handle: number): number;
  mvc_picture_width(handle: number): number;
  mvc_picture_height(handle: number): number;
  /** Non-zero when the picture is a pair, its two views side by side. */
  mvc_picture_stereo(handle: number): number;
  malloc(size: number): number;
  free(ptr: number): void;
}

/**
 * One decoded picture, in presentation order: a pair, the left eye's view in the left half and the right eye's in the
 * right half, or a single view when the stream gave no dependent view for it.
 */
export interface DecodedPair {
  /** The time of the access unit it came from, in microseconds. */
  readonly ptsUs: number;
  /** The picture's size in pixels; a pair is twice a view's width. */
  readonly width: number;
  readonly height: number;
  /** Whether it holds two views. */
  readonly stereo: boolean;
  /** I420, tightly packed: Y at width × height, then U and V at (width/2) × (height/2). */
  readonly data: Uint8Array;
}

/** Instantiates mvc.wasm (the package's wasm/mvc/) without emscripten's JS glue. */
export function loadMvcWasm(source: BufferSource | Promise<Response>): Promise<MvcWasm> {
  return instantiateStandaloneWasm<MvcWasm>(source, 'mvc.wasm', '3D video decoder');
}

/** An end of sequence NAL unit: after it the decoder takes single pictures again until it meets a subset sequence parameter set. */
const END_OF_SEQUENCE = new Uint8Array([0, 0, 1, 0x0a]);

/** Whether an Annex B access unit holds an IDR slice (NAL type 5). */
function hasIdr(unit: Uint8Array): boolean {
  for (let i = unit.indexOf(1, 2); i >= 2 && i + 1 < unit.length; i = unit.indexOf(1, i + 1)) {
    if (unit[i - 1] === 0 && unit[i - 2] === 0 && (unit[i + 1]! & 31) === 5) return true;
  }
  return false;
}

/**
 * One edge264 decoder inside the module, for an H.264 base view and its MVC dependent view. Synchronous: access units
 * go in with `push`, in decode order, and decoded pictures come out of `drain` and `flush` in presentation order, each
 * a copy safe to keep. A picture takes the earliest time not yet given out, which is its own as long as every access
 * unit gives a picture.
 */
export class MvcPictureDecoder {
  private readonly handle: number;
  private inPtr = 0;
  private inCap = 0;
  /** Times of the access units pushed and not yet given to a picture, ascending. */
  private readonly times: number[] = [];
  /** The decoder has met a dependent view since it last started a sequence. */
  private stereo = false;
  private closed = false;
  /** NAL units the decoder refused, since the decoder was made. */
  refused = 0;

  constructor(
    private readonly wasm: MvcWasm,
    opts: { readonly baseViewIsRight: boolean },
  ) {
    this.handle = wasm.mvc_open(opts.baseViewIsRight ? 1 : 0);
    if (this.handle === 0) throw new Error('the 3D video decoder could not be opened');
  }

  /**
   * One access unit of the base view (Annex B) with the dependent view's unit of the same picture, or null for the
   * base view alone. Once the dependent view stops coming, single pictures start at the next IDR picture.
   */
  push(base: Uint8Array, dependent: Uint8Array | null, ptsUs: number): void {
    if (dependent) this.stereo = true;
    else if (this.stereo && hasIdr(base)) {
      this.feed(END_OF_SEQUENCE);
      this.stereo = false;
    }
    this.feed(base);
    if (dependent) this.feed(dependent);
    let at = this.times.length;
    while (at > 0 && this.times[at - 1]! > ptsUs) at--;
    this.times.splice(at, 0, ptsUs);
  }

  /** The pictures ready now. */
  drain(): DecodedPair[] {
    const out: DecodedPair[] = [];
    const { wasm, handle } = this;
    while (wasm.mvc_receive(handle) === 1) {
      const at = wasm.mvc_picture_data(handle);
      const size = wasm.mvc_picture_size(handle);
      out.push({
        ptsUs: this.times.shift() ?? 0,
        width: wasm.mvc_picture_width(handle),
        height: wasm.mvc_picture_height(handle),
        stereo: wasm.mvc_picture_stereo(handle) !== 0,
        data: new Uint8Array(wasm.memory.buffer, at, size).slice(),
      });
    }
    return out;
  }

  /** Ends the stream: every picture still held, in order. */
  flush(): DecodedPair[] {
    if (this.wasm.mvc_flush(this.handle) < 0) throw new Error('the 3D video decoder ran out of memory');
    const out = this.drain();
    this.times.length = 0;
    return out;
  }

  /** Drops what is held (a seek): the next unit pushed should be a key picture's. */
  reset(): void {
    this.wasm.mvc_reset(this.handle);
    this.times.length = 0;
    this.stereo = false;
  }

  /** Frees the decoder; it must not be used after. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wasm.mvc_close(this.handle);
    if (this.inPtr !== 0) this.wasm.free(this.inPtr);
  }

  private feed(bytes: Uint8Array): void {
    const { wasm } = this;
    if (bytes.length > this.inCap) {
      if (this.inPtr !== 0) wasm.free(this.inPtr);
      this.inCap = Math.max(bytes.length * 2, 1 << 16);
      this.inPtr = wasm.malloc(this.inCap);
      if (this.inPtr === 0) throw new Error('the 3D video decoder ran out of memory');
    }
    new Uint8Array(wasm.memory.buffer, this.inPtr, bytes.length).set(bytes);
    const refused = wasm.mvc_push(this.handle, this.inPtr, bytes.length);
    if (refused < 0) throw new Error('the 3D video decoder ran out of memory');
    this.refused += refused;
  }
}
