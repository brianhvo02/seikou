/*
 * Original code for Seikou: TypeScript's side of the C module's kernels, the exports that do a native's heavy work
 * over Java arrays (packages/bdj/native/arrays.h, streams.c): the calls, the answers read from the result area in
 * the block's header (HEAP_RESULT), and counts of the calls C handled and refused, so that a test can tell that the C
 * functions ran rather than every call falling to TypeScript. Natives, intrinsics and hooks reach C only through the
 * functions here: C checks every reference and range it is handed, and a refusal (null here) leaves the call to the
 * native's own TypeScript, which is then the one definition of what it does.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JArray } from '../values';
import { I32, U32 } from '../store';
import { HEAP_RESULT, KERNEL_OK, RESULT_SUM } from './layout';
import type { NativeModule } from './module';

/** The kernels, by the name their counts are kept under. */
export type KernelName = 'crc32' | 'adler32' | 'inflateOpen' | 'inflate' | 'jar' | 'blend' | 'fill' | 'pixels' | 'pngRow' | 'planeCopy';

const NAMES: readonly KernelName[] = ['crc32', 'adler32', 'inflateOpen', 'inflate', 'jar', 'blend', 'fill', 'pixels', 'pngRow', 'planeCopy'];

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
