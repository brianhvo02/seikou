/*
 * Original code for Seikou: ColorModel.getRGB(int) as a function of the pixel, for the loop hooks over whole pixel
 * arrays, and as the numbers the C module's pixel kernels take. IndexColorModel.getRGB(int) (a palette lookup) is here;
 * other colour models come from the converters and shifts a class library registers (NativeTable.helpers
 * pixelConverters and pixelShifts; DirectColorModel's are in packages/bdj-classlib/intrinsics).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JClass } from '../../loader';
import type { JArray, JObject } from '../../values';
import { arrayLength, classOf, getInt, getRef, ints } from '../../object';
import { perClass, slotOf } from './common';
import type { ClassLibraryHelpers } from './common';

const indexSlots = perClass((cls) => ({ rgb: slotOf(cls, 'rgb', '[I'), pixelMask: slotOf(cls, 'pixel_mask', 'I') }));

/** IndexColorModel.getRGB(int) (final): rgb[pixel & pixel_mask], when no pixel can index outside rgb. */
function indexRGB(cm: JObject): ((pixel: number) => number) | null {
  const s = indexSlots(classOf(cm));
  const rgbArr = getRef(cm, s.rgb);
  const mask = getInt(cm, s.pixelMask);
  if (rgbArr === null || mask < 0 || mask >= arrayLength(rgbArr)) return null;
  const rgb = ints(rgbArr);
  return (pixel) => rgb[pixel & mask]!;
}

/** The class-library class whose getRGB(int) a ColorModel class runs (by virtual selection), or null. */
const getRGBClass = perClass((cls): string | null => {
  let base: JClass | null = cls;
  while (base && base.name !== 'java/awt/image/ColorModel') base = base.superClass;
  const decl = base?.methods.get('getRGB(I)I');
  if (!decl || decl.vtableIndex < 0) return null;
  const selected = cls.vtable[decl.vtableIndex];
  return selected && selected.cls.loader === null ? selected.cls.name : null;
});

/**
 * `cm.getRGB(pixel)` as a function of the pixel, for the colour models with a converter and only when no pixel can make
 * it throw; null otherwise (the caller declines).
 */
export function pixelToRGB(helpers: ClassLibraryHelpers, cm: JObject): ((pixel: number) => number) | null {
  const name = getRGBClass(classOf(cm));
  const convert = name === null ? undefined : helpers.pixelConverters.get(name);
  return convert ? convert(cm) : null;
}

/** What the C module's pixel kernels take for a colour model: a direct model's packed shifts, or a table and its mask. */
export type PixelKernel = { readonly kind: 'direct'; readonly shifts: number } | { readonly kind: 'indexed'; readonly table: JArray; readonly mask: number };

/**
 * `cm.getRGB(pixel)` as the C module's pixel kernels compute it, selected as pixelToRGB selects: an IndexColorModel's
 * table and mask (when no pixel can index outside the table), or the shifts a class library's pixelShifts gives for a
 * model of its class (a DirectColorModel of eight-bit sRGB components, not premultiplied); null for any other model,
 * whose pixels the caller converts in TypeScript.
 */
export function pixelKernel(helpers: ClassLibraryHelpers, cm: JObject): PixelKernel | null {
  const name = getRGBClass(classOf(cm));
  if (name === null) return null;
  if (name === 'java/awt/image/IndexColorModel') {
    const s = indexSlots(classOf(cm));
    const table = getRef(cm, s.rgb);
    const mask = getInt(cm, s.pixelMask);
    return table === null || mask < 0 || mask >= arrayLength(table) ? null : { kind: 'indexed', table, mask };
  }
  const shifts = helpers.pixelShifts.get(name)?.(cm) ?? null;
  return shifts === null ? null : { kind: 'direct', shifts };
}

/** The engine's own converters. */
export const engineColorModels: ReadonlyMap<string, (cm: JObject) => ((pixel: number) => number) | null> = new Map([['java/awt/image/IndexColorModel', indexRGB]]);

