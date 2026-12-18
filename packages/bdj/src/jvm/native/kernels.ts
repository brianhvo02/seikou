/*
 * Original code for Seikou: TypeScript's side of the C module's kernels, the exports that do a native's heavy work
 * over Java arrays (packages/bdj/native/arrays.h, streams.c, draw.c, pixels.c, plane.c): the calls, the answers read from the result
 * area in the block's header (HEAP_RESULT), and counts of the calls C handled and refused, so that a test can tell that
 * the C functions ran rather than every call falling to TypeScript. Natives, intrinsics and hooks reach C only through
 * the functions here: C checks every reference and range it is handed, and a refusal (null or false here) leaves the
 * call to the native's own TypeScript, which is then the one definition of what it does.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JArray } from '../values';
import { I32, U32 } from '../store';
import * as layout from './layout';
import { C_BYTECODE, C_DONE, C_LEAVE, HEAP_RESULT, KERNEL_OK, PIXELS_BYTES, RESULT_COUNT, RESULT_SUM } from './layout';
import { moduleOfBuffer, type NativeModule } from './module';

/** The kernels, by the name their counts are kept under. */
export type KernelName = 'crc32' | 'adler32' | 'fnv64' | 'inflateOpen' | 'inflate' | 'jar' | 'blend' | 'fill' | 'pixels' | 'pngRow' | 'planeCopy';

const NAMES: readonly KernelName[] = ['crc32', 'adler32', 'fnv64', 'inflateOpen', 'inflate', 'jar', 'blend', 'fill', 'pixels', 'pngRow', 'planeCopy'];

const zeroCounts = (): Record<KernelName, number> => Object.fromEntries(NAMES.map((n) => [n, 0])) as Record<KernelName, number>;

let handled = zeroCounts();
let refused = zeroCounts();

/** The calls of each kernel C has handled and refused in this process since the last resetKernelCounts (a copy). */
export function kernelCounts(): { readonly handled: Readonly<Record<KernelName, number>>; readonly refused: Readonly<Record<KernelName, number>> } {
  return { handled: { ...handled }, refused: { ...refused } };
}

/** Sets every kernel's counts back to 0. */
export function resetKernelCounts(): void {
  handled = zeroCounts();
  refused = zeroCounts();
}

/** Counts one call of kernel `name` as handled by C, or as refused (for the files here that make the calls). */
export function countKernel(name: KernelName, wasHandled: boolean): void {
  if (wasHandled) handled[name]++;
  else refused[name]++;
}

/** The loop's C call numbers by name: each C_CALL_ entry of the layout (not C_CALL_COUNT), its prefix taken off, lower-cased. */
const C_CALLS: readonly (readonly [string, number])[] = (Object.entries(layout) as [string, unknown][])
  .filter((e): e is [string, number] => e[0].startsWith('C_CALL_') && e[0] !== 'C_CALL_COUNT' && typeof e[1] === 'number')
  .map(([name, which]) => [name.slice('C_CALL_'.length).toLowerCase(), which] as const)
  .sort((a, b) => a[1] - b[1]);

/** How many times one C call has answered each of its three answers. */
export interface CCallCount {
  /** Finished in C (C_DONE). */
  readonly done: number;
  /** Left to TypeScript (C_LEAVE). */
  readonly left: number;
  /** Answered that its bytecode is to run (C_BYTECODE). */
  readonly bytecode: number;
}

/**
 * The C loop's counts of the calls it finishes itself, by call: for each C_CALL_ number of the layout, keyed by its name
 * without the prefix, lower-cased (`'arraycopy'`, `'string_char_at'`), how many times it has answered done, left and
 * bytecode since the C module the heap's block is on was instantiated (NativeModule.cCallCount). Every count is 0 when
 * the block is on no C module.
 */
export function cCallCounts(): ReadonlyMap<string, CCallCount> {
  const m = moduleOfBuffer(U32.buffer);
  const out = new Map<string, CCallCount>();
  for (const [name, which] of C_CALLS) {
    out.set(name, m === undefined
      ? { done: 0, left: 0, bytecode: 0 }
      : { done: m.cCallCount(which, C_DONE), left: m.cCallCount(which, C_LEAVE), bytecode: m.cCallCount(which, C_BYTECODE) });
  }
  return out;
}

/**
 * The word at `field` (a RESULT_ offset of the layout) of the result area, as a signed 32-bit number: what the last
 * kernel call that wrote it left there.
 */
export function resultWord(field: number): number {
  return I32[(HEAP_RESULT + field) >>> 2]!;
}

/** Throws unless the heap's block is in `m`'s memory: a reference means nothing to another module. */
function checkOn(m: NativeModule): void {
  if (m.memory.buffer !== U32.buffer) throw new Error('a kernel was asked of a C module whose memory is not the heap\'s');
}

/**
 * CRC-32 continuing from `crc` over `arr[off, off + len)` (a byte[]) in C (zlib's crc32): the sum, unsigned; null
 * when C refuses the array or the range, having written nothing.
 */
export function kernelCrc32(m: NativeModule, crc: number, arr: JArray, off: number, len: number): number | null {
  checkOn(m);
  if (m.crc32(crc, arr, off, len) !== KERNEL_OK) {
    refused.crc32++;
    return null;
  }
  handled.crc32++;
  return U32[(HEAP_RESULT + RESULT_SUM) >>> 2]!;
}

/**
 * The FNV-1a 64 hash of `arr[off, off + len)` (a byte[]) in C, as loader.ts fnv64Hex writes it (sixteen hex digits,
 * high first); null when C refuses the array or the range, having written nothing.
 */
export function kernelFnv64(m: NativeModule, arr: JArray, off: number, len: number): string | null {
  checkOn(m);
  if (m.fnv64(arr, off, len) !== KERNEL_OK) {
    refused.fnv64++;
    return null;
  }
  handled.fnv64++;
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return hex(U32[(HEAP_RESULT + RESULT_COUNT) >>> 2]!) + hex(U32[(HEAP_RESULT + RESULT_SUM) >>> 2]!);
}

/** Adler-32 continuing from `adler` over `arr[off, off + len)` in C (zlib's adler32), as kernelCrc32: the sum or null. */
export function kernelAdler32(m: NativeModule, adler: number, arr: JArray, off: number, len: number): number | null {
  checkOn(m);
  if (m.adler32(adler, arr, off, len) !== KERNEL_OK) {
    refused.adler32++;
    return null;
  }
  handled.adler32++;
  return U32[(HEAP_RESULT + RESULT_SUM) >>> 2]!;
}

/**
 * bdj_blend's and bdj_fill's operations (the layout's BLEND_ values), for the drawing intrinsics, which do not import
 * the layout.
 */
export { BLEND_FLIP_X, BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR } from './layout';

/** A float's bits, through one shared word. */
const floatWord = new Float32Array(1);
const floatBits = new Uint32Array(floatWord.buffer);

/**
 * Draws `height` rows in C (packages/bdj/native/draw.c, bdj_blend): row k writes the `width` elements of the int[]
 * `dst` from `dstAt + k * dstStep` from those of the int[] `src` (which may be `dst`) from `srcAt + k * srcStep`, as
 * BDGraphicsBase.drawSpanN draws a row, rows and pixels in its order. `op` is BLEND_SRC, BLEND_SRC_OVER or BLEND_XOR,
 * plus BLEND_FLIP_X; `extraAlpha` the composite's extra alpha (a float's value), `xor` the XOR colour. True when C drew;
 * false when it refused, having written nothing (C also refuses rows that overlap: a stride smaller than the width).
 */
export function kernelBlend(m: NativeModule, dst: JArray, dstAt: number, dstStep: number, src: JArray, srcAt: number, srcStep: number, width: number, height: number, op: number, extraAlpha: number, xor: number): boolean {
  checkOn(m);
  floatWord[0] = extraAlpha;
  if (m.blend(dst, dstAt, dstStep, src, srcAt, srcStep, width, height, op, floatBits[0]!, xor) !== KERNEL_OK) {
    refused.blend++;
    return false;
  }
  handled.blend++;
  return true;
}

/**
 * One colour, already composited, along `dst[at, at + length)` of an int[] in C (bdj_fill): set (BLEND_SRC), blended
 * over each pixel (BLEND_SRC_OVER) or xored into each (BLEND_XOR). True when C drew; false when it refused, having
 * written nothing.
 */
export function kernelFill(m: NativeModule, dst: JArray, at: number, length: number, op: number, colour: number): boolean {
  checkOn(m);
  if (m.fill(dst, at, length, op, colour) !== KERNEL_OK) {
    refused.fill++;
    return false;
  }
  handled.fill++;
  return true;
}

/**
 * bdj_pixels_direct's "no alpha" shift and bdj_png_row's kinds (the layout's PIXELS_NO_ALPHA and PNG_ROW_ values), for
 * the image hooks, which do not import the layout.
 */
export { PIXELS_NO_ALPHA, PNG_ROW_BYTES, PNG_ROW_RGB, PNG_ROW_RGBA } from './layout';

/**
 * `count` pixels from `src[srcAt]` (an int[], or a byte[] when `bytes`, each & 0xff) converted in C into the int[]
 * `dst` from `dstAt`, in order (packages/bdj/native/pixels.c, bdj_pixels_direct), as an sRGB DirectColorModel with
 * eight-bit components that is not premultiplied converts them: `shifts` is red | green << 8 | blue << 16 | alpha << 24,
 * each a shift from 0 to 24, alpha PIXELS_NO_ALPHA for a model without alpha. True when C converted; false when it
 * refused, having written nothing.
 */
export function kernelPixelsDirect(m: NativeModule, dst: JArray, dstAt: number, src: JArray, srcAt: number, count: number, shifts: number, bytes: boolean): boolean {
  checkOn(m);
  if (m.pixelsDirect(dst, dstAt, src, srcAt, count, shifts, bytes ? PIXELS_BYTES : 0) !== KERNEL_OK) {
    refused.pixels++;
    return false;
  }
  handled.pixels++;
  return true;
}

/**
 * As kernelPixelsDirect, each pixel p becoming `table[p & mask]` (an IndexColorModel's lookup; `table` an int[], read
 * as each pixel is converted). True when C converted; false when it refused (a mask outside the table among the
 * reasons), having written nothing.
 */
export function kernelPixelsIndexed(m: NativeModule, dst: JArray, dstAt: number, src: JArray, srcAt: number, count: number, table: JArray, mask: number, bytes: boolean): boolean {
  checkOn(m);
  if (m.pixelsIndexed(dst, dstAt, src, srcAt, count, table, mask, bytes ? PIXELS_BYTES : 0) !== KERNEL_OK) {
    refused.pixels++;
    return false;
  }
  handled.pixels++;
  return true;
}

/**
 * `count` pixels of a defiltered PNG row packed in C (bdj_png_row): pixel k from the byte[] `row` at `spos + k * step`
 * into element `at + k * colInc` of `out`, by `kind` (PNG_ROW_RGBA: 4 bytes to ARGB in an int[]; PNG_ROW_RGB: 3 bytes
 * to RGB in an int[], opaque unless equal to `transparent`; PNG_ROW_BYTES: a byte copied into a byte[]). True when C
 * packed the row; false when it refused, having written nothing.
 */
export function kernelPngRow(m: NativeModule, kind: number, row: JArray, spos: number, out: JArray, at: number, colInc: number, count: number, transparent: number): boolean {
  checkOn(m);
  if (m.pngRow(kind, row, spos, out, at, colInc, count, transparent) !== KERNEL_OK) {
    refused.pngRow++;
    return false;
  }
  handled.pngRow++;
  return true;
}

/**
 * The plane copy for one call of updateGraphicN (GraphicsPlaneWriter.draw's `copy`): rows y0 to y1, columns x0 to x1
 * (inclusive, already clipped to the plane) of the back buffer, rows `stride` apart, copied into the plane in C; the
 * change in the plane's count of opaque pixels, or null when C refused, having written nothing (the TypeScript loop then
 * copies).
 */
export type PlaneRowsCopy = (stride: number, x0: number, y0: number, x1: number, y1: number) => number | null;

/**
 * A copy of the int[] `src` into the plane whose buffer is `planeBuffer`, in C: defined only when `m` is a native
 * host's module offering the copy over that very buffer (module.ts PlaneCopy); undefined otherwise, and always in
 * WebAssembly. `src` is a Java reference: use the copy at once, with nothing that can collect between this call and it.
 */
export function planeRowsCopy(m: NativeModule | undefined, planeBuffer: ArrayBufferLike, src: number): PlaneRowsCopy | undefined {
  const plane = m?.planeCopy;
  if (m === undefined || plane === undefined || plane.buffer !== planeBuffer) return undefined;
  checkOn(m);
  return (stride, x0, y0, x1, y1) => {
    if (plane.copy(src, stride, x0, y0, x1, y1) !== KERNEL_OK) {
      refused.planeCopy++;
      return null;
    }
    handled.planeCopy++;
    return resultWord(RESULT_COUNT);
  };
}
