/*
 * A loop hook for the row loop of sun.awt.image.PNGImageDecoder.produceImage (pc 960 to 1699), which turns a
 * filtered row into pixels as that method does. On the C module, 8-bit RGBA and RGB rows and the 8-bit byte path are
 * packed there, through the helper the JVM sets (NativeTable.helpers.packPngRow).
 *
 * Derived from OpenJDK 8 (the class library in packages/bdj-classlib/rt-bdj.jar, whose source is named in
 * packages/bdj-classlib/NOTICE); see NOTICE in this directory.
 * Copyright (c) 1995, 2013, Oracle and/or its affiliates. All rights reserved.
 * Modified for bluray-web (2026).
 *
 * This code is free software; you can redistribute it and/or modify it under the terms of the GNU General Public
 * License version 2 only, as published by the Free Software Foundation, with the Classpath Exception (see LICENSE and
 * ASSEMBLY_EXCEPTION in packages/bdj-classlib/).
 *
 * SPDX-License-Identifier: GPL-2.0-only WITH Classpath-exception-2.0
 */

import type { JArray, JObject, JValue } from '@seikou/bdj/jvm/values';
import { arrayLength, bytes, getInt, getRef, ints } from '@seikou/bdj/jvm/object';
import { DECLINE, perClass, slotOf } from '@seikou/bdj/jvm/natives/intrinsics/common';
import { PNG_ROW_BYTES, PNG_ROW_RGB, PNG_ROW_RGBA } from '@seikou/bdj/jvm/native/kernels';
import type { LoopHook, LoopHookFn } from '@seikou/bdj/jvm/natives/intrinsics/common';

const decoderSlots = perClass((cls) => ({
  width: slotOf(cls, 'width', 'I'),
  bitDepth: slotOf(cls, 'bitDepth', 'I'),
  transparentPixel: slotOf(cls, 'transparentPixel', 'I'),
  transparentPixel16: slotOf(cls, 'transparentPixel_16', '[B'),
}));

/** Per combined type (colorType | bitDepth << 3) of the int[] path: source bytes per pixel and the last byte read. */
const INT_TYPES: Readonly<Record<number, readonly [step: number, last: number]>> = {
  70: [4, 3], // RGBA, 8 bits
  134: [8, 6], // RGBA, 16 bits
  66: [3, 2], // RGB, 8 bits
  130: [6, 5], // RGB, 16 bits (the transparency test reads up to 5)
  68: [2, 1], // grey and alpha, 8 bits
  132: [4, 2], // grey and alpha, 16 bits
};

/** Per bit depth of the byte[] path: the shift from sample position to byte, and samples per pixel step. */
const BYTE_DEPTHS: Readonly<Record<number, readonly [shift: number, step: number]>> = { 1: [3, 1], 2: [2, 1], 4: [1, 1], 8: [0, 1], 16: [0, 2] };

/**
 * produceImage's pixel loop, hooked at its goto (pc 1699) with locals 2 = bPixels, 3 = wPixels, 7 = combinedType,
 * 17 = colInc, 24 = rowOffset, 26 = rowByteBuffer, 29 = col, 30 = spos, 31 = pixel (and 32, 33 as scratch):
 *   for (col = startingCol, spos = 0; col < width; col += colInc) { <one pixel from rowByteBuffer[spos...]> }
 * Exits to pc 1702.
 */
const produceRow: LoopHookFn = (jvm, _t, m, locals: JValue[]) => {
  const decoder = locals[0] as JObject;
  const s = decoderSlots(m.cls);
  const width = getInt(decoder, s.width);
  const colInc = locals[17] as number;
  let col = locals[29] as number;
  let spos = locals[30] as number;
  const rowOffset = locals[24] as number;
  const rowArr = locals[26] as JArray | null;
  const wArr = locals[3] as JArray | null;
  const bArr = locals[2] as JArray | null;
  if (col >= width || colInc <= 0 || width > 0x3fffffff || rowArr === null) return DECLINE;
  const n = Math.ceil((width - col) / colInc);
  const lastCol = col + (n - 1) * colInc;
  const row = bytes(rowArr);
  if (wArr !== null) {
    const type = locals[7] as number;
    const t = INT_TYPES[type];
    if (t === undefined) return DECLINE;
    const [step, last] = t;
    const out = ints(wArr);
    const tp16Arr = getRef(decoder, s.transparentPixel16);
    if (col + rowOffset < 0 || lastCol + rowOffset >= out.length) return DECLINE;
    if (spos < 0 || spos + (n - 1) * step + last >= row.length) return DECLINE;
    if (type === 130 && tp16Arr !== null && arrayLength(tp16Arr) < 6) return DECLINE;
    const tp16 = tp16Arr === null ? null : bytes(tp16Arr);
    const transparent = getInt(decoder, s.transparentPixel);
    // the checks above are C's: the first and last pixel inside `out`, every sample inside the row
    const pack = jvm.natives.helpers.packPngRow;
    if (pack !== undefined && (type === 70 || type === 66) && pack(type === 70 ? PNG_ROW_RGBA : PNG_ROW_RGB, rowArr, spos, wArr, col + rowOffset, colInc, n, transparent)) {
      // as the loop leaves them: col and spos past the row, and for RGB the last pixel in local 31
      locals[29] = col + n * colInc;
      locals[30] = spos + n * step;
      if (type === 66) locals[31] = out[lastCol + rowOffset]!;
      return 1702;
    }
    let pixel = locals[31] as number;
    let l32 = locals[32] as JValue;
    let l33 = locals[33] as JValue;
    for (; col < width; col += colInc) {
      const i = col + rowOffset;
      switch (type) {
        case 70:
          out[i] = ((row[spos]! & 255) << 16) | ((row[spos + 1]! & 255) << 8) | (row[spos + 2]! & 255) | ((row[spos + 3]! & 255) << 24);
          spos += 4;
          break;
        case 134:
          out[i] = ((row[spos]! & 255) << 16) | ((row[spos + 2]! & 255) << 8) | (row[spos + 4]! & 255) | ((row[spos + 6]! & 255) << 24);
          spos += 8;
          break;
        case 66:
          pixel = ((row[spos]! & 255) << 16) | ((row[spos + 1]! & 255) << 8) | (row[spos + 2]! & 255);
          if (pixel !== transparent) pixel |= 0xff000000;
          out[i] = pixel;
          spos += 3;
          break;
        case 130: {
          pixel = ((row[spos]! & 255) << 16) | ((row[spos + 2]! & 255) << 8) | (row[spos + 4]! & 255);
          let isTransparent = tp16 !== null ? 1 : 0;
          let k = 0;
          while (isTransparent !== 0 && k < 6) {
            isTransparent &= (row[spos + k]! & 255) === (tp16![k]! & 255) ? 1 : 0;
            k++;
          }
          if (isTransparent === 0) pixel |= 0xff000000;
          out[i] = pixel;
          spos += 6;
          l32 = isTransparent;
          l33 = k;
          break;
        }
        case 68: {
          const c = row[spos]! & 255;
          out[i] = (c << 16) | (c << 8) | c | ((row[spos + 1]! & 255) << 24);
          spos += 2;
          l33 = c;
          break;
        }
        case 132: {
          const c = row[spos]! & 255;
          out[i] = (c << 16) | (c << 8) | c | ((row[spos + 2]! & 255) << 24);
          spos += 4;
          l33 = c;
          break;
        }
      }
    }
    locals[31] = pixel;
    locals[32] = l32;
    locals[33] = l33;
  } else {
    if (bArr === null) return DECLINE;
    const depth = getInt(decoder, s.bitDepth);
    const d = BYTE_DEPTHS[depth];
    if (d === undefined) return DECLINE;
    const [shift, step] = d;
    const out = bytes(bArr);
    if (col + rowOffset < 0 || lastCol + rowOffset >= out.length) return DECLINE;
    if (spos < 0 || (spos + (n - 1) * step) >> shift >= row.length) return DECLINE;
    const pack = jvm.natives.helpers.packPngRow;
    if (pack !== undefined && depth === 8 && pack(PNG_ROW_BYTES, rowArr, spos, bArr, col + rowOffset, colInc, n, 0)) {
      locals[29] = col + n * colInc;
      locals[30] = spos + n;
      return 1702;
    }
    for (; col < width; col += colInc) {
      const i = col + rowOffset;
      switch (depth) {
        case 1:
          out[i] = (row[spos >> 3]! >> (7 - (spos & 7))) & 1;
          spos++;
          break;
        case 2:
          out[i] = (row[spos >> 2]! >> ((3 - (spos & 3)) * 2)) & 3;
          spos++;
          break;
        case 4:
          out[i] = (row[spos >> 1]! >> ((1 - (spos & 1)) * 4)) & 15;
          spos++;
          break;
        case 8:
          out[i] = row[spos++]!;
          break;
        case 16:
          out[i] = row[spos]!;
          spos += 2;
          break;
      }
    }
  }
  locals[29] = col;
  locals[30] = spos;
  return 1702;
};

export const pngLoopHooks: Readonly<Record<string, readonly LoopHook[]>> = {
  'sun/awt/image/PNGImageDecoder.produceImage()V': [{ pc: 1699, checksum: 0xde6a4fe3, fn: produceRow, refs: { 2: '[B', 3: '[I', 26: '[B' } }],
};
