/*
 * Loop hooks for java.awt.BDImageConsumer.setPixels, which converts a decoded image into libbluray's back buffer one
 * ColorModel.getRGB call per pixel: the hook does the remaining pixels of the copy loop as the bytecode would, and the
 * method's bytecode goes on from the loop's exit (dirty area, status and observers). On the C module (jvm.module) a
 * colour model the pixel kernels take (color-model.ts pixelKernel) has its rows converted there
 * (packages/bdj/native/pixels.c, through native/kernels.ts). On the C loop, rows through a DirectColorModel never reach
 * these hooks: the loop finishes them itself at the hooked goto (packages/bdj/native/consumer.c, given its gotos and
 * exit pcs by native/tables.ts, which must name the same ones as imageLoopHooks below).
 *
 * Derived from libbluray, src/libbluray/bdj/java/java/awt/BDImageConsumer.java.
 * Copyright (C) 2012  libbluray
 * Copyright (C) 2012-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 * Modified for Seikou (2026).
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { JArray, JObject, JValue } from '../../values';
import { arrayLength, bytes as bytesOf, getInt, getRef, ints } from '../../object';
import { pixelKernel, pixelToRGB } from './color-model';
import type { PixelKernel } from './color-model';
import { kernelPixelsDirect, kernelPixelsIndexed } from '../../native/kernels';
import type { NativeModule } from '../../native/module';
import type { Jvm } from '../../jvm';
import { DECLINE, perClass, slotOf } from './common';
import type { LoopHook, LoopHookFn } from './common';

const consumerSlots = perClass((cls) => ({ width: slotOf(cls, 'width', 'I'), backBuffer: slotOf(cls, 'backBuffer', '[I') }));

/**
 * setPixels(int x, int y, int w, int h, ColorModel cm, <pixels>, int offset, int scansize), hooked at the inner loop's
 * goto, with locals 9 = X (already advanced) and 10 = Y:
 *   for (Y = y; Y < y + h; Y++) for (X = x; X < x + w; X++)
 *     backBuffer[Y * width + X] = cm.getRGB(pixels[offset + (Y - y) * scansize + (X - x)]);
 * `bytes`: the byte[] overload, whose pixels are taken & 0xFF. Returns `exit`, the pc after the loops.
 */
function setPixelsHook(bytes: boolean, exit: number): LoopHookFn {
  return (jvm, _t, m, locals: JValue[]) => {
    const self = locals[0] as JObject;
    const x = locals[1] as number;
    const y = locals[2] as number;
    const w = locals[3] as number;
    const h = locals[4] as number;
    const cm = locals[5] as JObject | null;
    const pixelsArr = locals[6] as JArray | null;
    const offset = locals[7] as number;
    const scansize = locals[8] as number;
    let X = locals[9] as number;
    let Y = locals[10] as number;
    const s = consumerSlots(m.cls);
    const bufArr = getRef(self, s.backBuffer);
    const width = getInt(self, s.width);
    if (cm === null || pixelsArr === null || bufArr === null) return DECLINE;
    const toRGB = pixelToRGB(jvm.natives.helpers, cm);
    if (toRGB === null) return DECLINE;
    const xEnd = (x + w) | 0;
    const yEnd = (y + h) | 0;
    const bufLength = arrayLength(bufArr);
    const pixelsLength = arrayLength(pixelsArr);
    // Every index the remaining iterations use must be in range, or the bytecode runs and throws where Java does.
    // The int arithmetic agrees with these exact sums modulo 2^32, so an exact sum in range is the index Java uses.
    for (let r = Y, c0 = X; r < yEnd; r++, c0 = x) {
      if (c0 >= xEnd) continue;
      const d = r * width;
      const p = offset + (r - y) * scansize - x;
      if (d + c0 < 0 || d + xEnd - 1 >= bufLength || p + c0 < 0 || p + xEnd - 1 >= pixelsLength) return DECLINE;
    }
    const kernel = jvm.module === undefined ? null : pixelKernel(jvm.natives.helpers, cm);
    const done = kernel === null ? null : convertInC(jvm, kernel, bytes, bufArr, pixelsArr, x, y, X, Y, xEnd, yEnd, width, offset, scansize);
    if (done !== null) {
      locals[9] = done;
      locals[10] = yEnd;
      return exit;
    }
    const buf = ints(bufArr);
    const pixels = bytes ? bytesOf(pixelsArr) : ints(pixelsArr);
    for (;;) {
      const d = Math.imul(Y, width);
      const p = (offset + Math.imul(Y - y, scansize) - x) | 0;
      if (bytes) for (; X < xEnd; X++) buf[(d + X) | 0] = toRGB(pixels[(p + X) | 0]! & 0xff);
      else for (; X < xEnd; X++) buf[(d + X) | 0] = toRGB(pixels[(p + X) | 0]!);
      if (++Y >= yEnd) break;
      X = x;
    }
    locals[9] = X;
    locals[10] = Y;
    return exit;
  };
}

/**
 * The loop below with each row's remaining pixels converted by one call of the C module's kernel: rows from Y (its
 * pixels from X) to yEnd - 1 (from x), X and Y stepping as the loop steps them. Returns the X the loop leaves (Y is
 * then yEnd); null, with nothing written, when C refuses the first call. Every call's ranges are those the hook's
 * bounds loop has checked (each row's first and last index, as exact sums in range, equal to the int arithmetic's), the
 * arrays, kind, shifts and mask the same on every call, so C refuses a later call only if the two disagree: an
 * internal error, not a disc's.
 */
function convertInC(jvm: Jvm, k: PixelKernel, bytes: boolean, buf: JArray, pixels: JArray, x: number, y: number, X: number, Y: number, xEnd: number, yEnd: number, width: number, offset: number, scansize: number): number | null {
  const m: NativeModule = jvm.module!;
  let first = true;
  for (;;) {
    if (X < xEnd) {
      const dstAt = (Math.imul(Y, width) + X) | 0;
      const srcAt = (((offset + Math.imul(Y - y, scansize) - x) | 0) + X) | 0;
      const count = xEnd - X;
      const ok = k.kind === 'direct'
        ? kernelPixelsDirect(m, buf, dstAt, pixels, srcAt, count, k.shifts, bytes)
        : kernelPixelsIndexed(m, buf, dstAt, pixels, srcAt, count, k.table, k.mask, bytes);
      if (!ok) {
        if (first) return null;
        throw new Error('setPixels: the C module refused a row after converting the first');
      }
      first = false;
      X = xEnd;
    }
    if (++Y >= yEnd) return X;
    X = x;
  }
}

/**
 * The setPixels loop hooks by native-table key, for NativeTable.hookLoops: each names the pc of the loop's goto and
 * the checksum of the bytecode it was written for, so a changed class library fails loudly when the class is defined.
 */
export const imageLoopHooks: Readonly<Record<string, readonly LoopHook[]>> = {
  'java/awt/BDImageConsumer.setPixels(IIIILjava/awt/image/ColorModel;[III)V': [{ pc: 64, checksum: 0xf38b02b0, fn: setPixelsHook(false, 73) }],
  'java/awt/BDImageConsumer.setPixels(IIIILjava/awt/image/ColorModel;[BII)V': [{ pc: 68, checksum: 0xe4bf8ad9, fn: setPixelsHook(true, 77) }],
};
