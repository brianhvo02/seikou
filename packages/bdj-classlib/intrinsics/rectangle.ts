/*
 * java.awt.Rectangle: intersection(Rectangle) of a plain Rectangle, for the engine's BDGraphicsBase.drawSpanN
 * intrinsics, and the methods a disc's own repaint bookkeeping calls most: the four-int constructor, reshape,
 * isEmpty and add(Rectangle).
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

import type { JObject } from '@seikou/bdj/jvm/values';
import { DECLINE, perClass, slotOf } from '@seikou/bdj/jvm/natives/intrinsics/common';
import type { IntrinsicFn, Span } from '@seikou/bdj/jvm/natives/intrinsics/common';

/** java.awt.Rectangle's fields; null for a subclass, whose intersection could be overridden. */
const rectangleSlots = perClass((cls) =>
  cls.name === 'java/awt/Rectangle' && cls.loader === null
    ? { x: slotOf(cls, 'x', 'I'), y: slotOf(cls, 'y', 'I'), width: slotOf(cls, 'width', 'I'), height: slotOf(cls, 'height', 'I') }
    : null,
);

/**
 * clip.intersection(new Rectangle(x, y, w, h)), as Rectangle.intersection computes it (in longs, then narrowed), into
 * `span`; false when the clip is not a plain Rectangle, or Rectangle is not initialised yet (the bytecode's
 * `new Rectangle` would initialise it).
 */
export function rectangleIntersection(clip: JObject, x: number, y: number, w: number, h: number, span: Span): boolean {
  const r = rectangleSlots(clip.cls);
  if (r === null || clip.cls.state !== 'initialized') return false;
  const f = clip.fields;
  let tx1 = f[r.x] as number;
  let ty1 = f[r.y] as number;
  let tx2 = tx1 + (f[r.width] as number); // exact: the sums of two ints are the longs Java computes
  let ty2 = ty1 + (f[r.height] as number);
  const rx2 = x + w;
  const ry2 = y + h;
  if (tx1 < x) tx1 = x;
  if (ty1 < y) ty1 = y;
  if (tx2 > rx2) tx2 = rx2;
  if (ty2 > ry2) ty2 = ry2;
  tx2 -= tx1;
  ty2 -= ty1;
  if (tx2 < -2147483648) tx2 = -2147483648;
  if (ty2 < -2147483648) ty2 = -2147483648;
  span.x = tx1;
  span.y = ty1;
  span.width = tx2 | 0; // l2i keeps the low 32 bits
  span.height = ty2 | 0;
  return true;
}


/** The fields of java.awt.Rectangle, the class that declares the methods below (any receiver has them there). */
const slots = perClass((cls) => ({ x: slotOf(cls, 'x', 'I'), y: slotOf(cls, 'y', 'I'), width: slotOf(cls, 'width', 'I'), height: slotOf(cls, 'height', 'I') }));

/**
 * Rectangle(int x, int y, int width, int height) and reshape(int, int, int, int): both only store the four fields
 * (the constructors above Rectangle's do nothing).
 */
const setFour: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const s = slots(m.cls);
  const f = (stack[base] as JObject).fields;
  f[s.x] = stack[base + 1]!;
  f[s.y] = stack[base + 2]!;
  f[s.width] = stack[base + 3]!;
  f[s.height] = stack[base + 4]!;
  return undefined;
};

/** Rectangle.isEmpty(). */
const isEmpty: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const s = slots(m.cls);
  const f = (stack[base] as JObject).fields;
  return (f[s.width] as number) <= 0 || (f[s.height] as number) <= 0 ? 1 : 0;
};

/**
 * Rectangle.add(Rectangle) on a plain Rectangle (a subclass could override the reshape it calls): the union, computed
 * in longs and clamped as the bytecode does. Its first test stores the argument's fields and goes on, as the
 * bytecode does. Declines for a null argument, where the bytecode throws.
 */
const add: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const self = stack[base] as JObject;
  const r = stack[base + 1] as JObject | null;
  if (r === null || rectangleSlots(self.cls) === null) return DECLINE;
  const s = slots(m.cls);
  const f = self.fields;
  const g = r.fields;
  let tx2 = f[s.width] as number; // exact below: every sum and difference of ints fits a double
  let ty2 = f[s.height] as number;
  if (tx2 < 0 || ty2 < 0) {
    f[s.x] = g[s.x]!;
    f[s.y] = g[s.y]!;
    f[s.width] = g[s.width]!;
    f[s.height] = g[s.height]!;
  }
  let rx2 = g[s.width] as number;
  let ry2 = g[s.height] as number;
  if (rx2 < 0 || ry2 < 0) return undefined;
  let tx1 = f[s.x] as number;
  let ty1 = f[s.y] as number;
  tx2 += tx1;
  ty2 += ty1;
  const rx1 = g[s.x] as number;
  const ry1 = g[s.y] as number;
  rx2 += rx1;
  ry2 += ry1;
  if (tx1 > rx1) tx1 = rx1;
  if (ty1 > ry1) ty1 = ry1;
  if (tx2 < rx2) tx2 = rx2;
  if (ty2 < ry2) ty2 = ry2;
  tx2 -= tx1;
  ty2 -= ty1;
  if (tx2 > 2147483647) tx2 = 2147483647;
  if (ty2 > 2147483647) ty2 = 2147483647;
  f[s.x] = tx1;
  f[s.y] = ty1;
  f[s.width] = tx2 | 0; // l2i keeps the low 32 bits
  f[s.height] = ty2 | 0;
  return undefined;
};

/** The intrinsics in this file by native-table key, for NativeTable.intrinsify. */
export const rectangleIntrinsics: Readonly<Record<string, IntrinsicFn>> = {
  'java/awt/Rectangle.<init>(IIII)V': setFour,
  'java/awt/Rectangle.reshape(IIII)V': setFour,
  'java/awt/Rectangle.isEmpty()Z': isEmpty,
  'java/awt/Rectangle.add(Ljava/awt/Rectangle;)V': add,
};
