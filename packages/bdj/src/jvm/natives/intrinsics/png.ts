/*
 * Original code for Seikou: an intrinsic for sun.awt.image.PNGImageDecoder.update_crc, the class library's CRC-32
 * over each PNG chunk (the CRC-32 of the PNG specification), computed from the class's own crc_table as its bytecode
 * does: with no inversion at either end. When the JVM has the C module and the class's table is the standard one,
 * word for word, zlib's crc32 computes it (inverted on the way in and out, which is the same sum); otherwise, and when
 * C refuses the call, the loop here does. The row loop of PNGImageDecoder.produceImage has its loop hook with the
 * class library (packages/bdj-classlib/intrinsics/png-rows.ts).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JArray } from '../../values';
import { arrayLength, bytes, getStatic, ints } from '../../object';
import { CRC_TABLE } from '../../zip';
import { kernelCrc32 } from '../../native/kernels';
import { DECLINE, perClass, staticFieldOf } from './common';
import type { IntrinsicFn } from './common';

const crcTableField = perClass((cls) => staticFieldOf(cls, 'crc_table', '[I'));

/** Whether `table`'s first 256 words are the standard CRC-32 table's. */
function isStandardTable(table: Int32Array): boolean {
  for (let i = 0; i < 256; i++) if (table[i] !== CRC_TABLE[i]) return false;
  return true;
}

/** PNGImageDecoder.update_crc(int crc, byte[] buf, int offset, int len) (static). */
const updateCrc: IntrinsicFn = (jvm, _t, m, stack, base) => {
  let crc = stack[base] as number;
  const bufArr = stack[base + 1] as JArray | null;
  const offset = stack[base + 2] as number;
  const len = stack[base + 3] as number;
  if (len <= 0) return crc;
  const tableField = crcTableField(m.cls);
  const tableArr = getStatic(tableField.cls, tableField) as JArray | null;
  if (bufArr === null || tableArr === null || arrayLength(tableArr) < 256) return DECLINE;
  const buf = bytes(bufArr);
  if (offset < 0 || offset + len > buf.length) return DECLINE;
  const table = ints(tableArr);
  if (jvm.module !== undefined && isStandardTable(table)) {
    const sum = kernelCrc32(jvm.module, ~crc, bufArr, offset, len);
    if (sum !== null) return ~sum;
  }
  for (let i = offset; i < offset + len; i++) crc = table[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  return crc;
};

/** The intrinsics in this file by native-table key, for NativeTable.intrinsify. */
export const pngIntrinsics: Readonly<Record<string, IntrinsicFn>> = {
  'sun/awt/image/PNGImageDecoder.update_crc(I[BII)I': updateCrc,
};
