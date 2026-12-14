/*
 * java.awt.Rectangle: intersection(Rectangle) of a plain Rectangle, for the engine's BDGraphicsBase.drawSpanN
 * intrinsics, and the methods a disc's own repaint bookkeeping calls most: the constructors from four ints and from
 * a Rectangle, reshape, resize, setBounds, setSize, translate, isEmpty, intersects, add, union and intersection.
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
import { classOf, getInt, setInt } from '@seikou/bdj/jvm/object';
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
  const r = rectangleSlots(classOf(clip));
  if (r === null || classOf(clip).state !== 'initialized') return false;
  const f = clip;
  let tx1 = getInt(f, r.x);
  let ty1 = getInt(f, r.y);
  let tx2 = tx1 + getInt(f, r.width); // exact: the sums of two ints are the longs Java computes
  let ty2 = ty1 + getInt(f, r.height);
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
  const f = stack[base] as JObject;
  setInt(f, s.x, stack[base + 1] as number);
  setInt(f, s.y, stack[base + 2] as number);
  setInt(f, s.width, stack[base + 3] as number);
  setInt(f, s.height, stack[base + 4] as number);
  return undefined;
};

/** Rectangle.isEmpty(). */
const isEmpty: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  return getInt(f, s.width) <= 0 || getInt(f, s.height) <= 0 ? 1 : 0;
};

/**
 * Rectangle.add(Rectangle) on a plain Rectangle (a subclass could override the reshape it calls): the union, computed
 * in longs and clamped as the bytecode does. Its first test stores the argument's fields and goes on, as the
 * bytecode does. Declines for a null argument, where the bytecode throws.
 */
const add: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const self = stack[base] as JObject;
  const r = stack[base + 1] as JObject | null;
  if (r === null || rectangleSlots(classOf(self)) === null) return DECLINE;
  const s = slots(m.cls);
  const f = self;
  const g = r;
  let tx2 = getInt(f, s.width); // exact below: every sum and difference of ints fits a double
  let ty2 = getInt(f, s.height);
  if (tx2 < 0 || ty2 < 0) {
    setInt(f, s.x, getInt(g, s.x));
    setInt(f, s.y, getInt(g, s.y));
    setInt(f, s.width, getInt(g, s.width));
    setInt(f, s.height, getInt(g, s.height));
  }
  let rx2 = getInt(g, s.width);
  let ry2 = getInt(g, s.height);
  if (rx2 < 0 || ry2 < 0) return undefined;
  let tx1 = getInt(f, s.x);
  let ty1 = getInt(f, s.y);
  tx2 += tx1;
  ty2 += ty1;
  const rx1 = getInt(g, s.x);
  const ry1 = getInt(g, s.y);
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
  setInt(f, s.x, tx1);
  setInt(f, s.y, ty1);
  setInt(f, s.width, tx2 | 0); // l2i keeps the low 32 bits
  setInt(f, s.height, ty2 | 0);
  return undefined;
};

/** Rectangle(Rectangle r): stores r's four fields. Declines for null, where the bytecode throws. */
const copyFour: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const r = stack[base + 1] as JObject | null;
  if (r === null) return DECLINE;
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  const g = r;
  setInt(f, s.x, getInt(g, s.x));
  setInt(f, s.y, getInt(g, s.y));
  setInt(f, s.width, getInt(g, s.width));
  setInt(f, s.height, getInt(g, s.height));
  return undefined;
};

/** setBounds(Rectangle r) on a plain Rectangle (it calls setBounds(int, int, int, int) and that reshape, virtually). */
const setBoundsFrom: IntrinsicFn = (jvm, t, m, stack, base) =>
  rectangleSlots(classOf((stack[base] as JObject))) === null ? DECLINE : copyFour(jvm, t, m, stack, base);

/** setBounds(int, int, int, int) on a plain Rectangle (it calls reshape virtually). */
const setBounds: IntrinsicFn = (jvm, t, m, stack, base) =>
  rectangleSlots(classOf((stack[base] as JObject))) === null ? DECLINE : setFour(jvm, t, m, stack, base);

/** resize(int width, int height): stores the two fields. */
const resize: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  setInt(f, s.width, stack[base + 1] as number);
  setInt(f, s.height, stack[base + 2] as number);
  return undefined;
};

/** setSize(int, int) on a plain Rectangle (it calls resize virtually). */
const setSize: IntrinsicFn = (jvm, t, m, stack, base) =>
  rectangleSlots(classOf((stack[base] as JObject))) === null ? DECLINE : resize(jvm, t, m, stack, base);

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

/** translate's step for one axis: the moved position, clamped on overflow, with the size adjusted as the bytecode does. */
function moved(f: JObject, at: number, size: number, d: number): void {
  const old = getInt(f, at);
  let v = (old + d) | 0;
  if (d < 0) {
    if (v > old) {
      // moved left or up past the smallest int
      if (getInt(f, size) >= 0) setInt(f, size, (getInt(f, size) + ((v - INT_MIN) | 0)) | 0);
      v = INT_MIN;
    }
  } else if (v < old) {
    // moved right or down past the largest int
    if (getInt(f, size) >= 0) {
      setInt(f, size, (getInt(f, size) + ((v - INT_MAX) | 0)) | 0);
      if (getInt(f, size) < 0) setInt(f, size, INT_MAX);
    }
    v = INT_MAX;
  }
  setInt(f, at, v);
}

/** translate(int dx, int dy). */
const translate: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  moved(f, s.x, s.width, stack[base + 1] as number);
  moved(f, s.y, s.height, stack[base + 2] as number);
  return undefined;
};

/** intersects(Rectangle r), in ints that wrap as the bytecode's do. Declines for null. */
const intersects: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const r = stack[base + 1] as JObject | null;
  if (r === null) return DECLINE;
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  const g = r;
  let tw = getInt(f, s.width);
  let th = getInt(f, s.height);
  let rw = getInt(g, s.width);
  let rh = getInt(g, s.height);
  if (rw <= 0 || rh <= 0 || tw <= 0 || th <= 0) return 0;
  const tx = getInt(f, s.x);
  const ty = getInt(f, s.y);
  const rx = getInt(g, s.x);
  const ry = getInt(g, s.y);
  rw = (rw + rx) | 0;
  rh = (rh + ry) | 0;
  tw = (tw + tx) | 0;
  th = (th + ty) | 0;
  return (rw < rx || rw > tx) && (rh < ry || rh > ty) && (tw < tx || tw > rx) && (th < ty || th > ry) ? 1 : 0;
};

/**
 * A new plain Rectangle with these four fields (what `new Rectangle(x, y, width, height)` makes); DECLINE when the
 * heap has no room, so that the bytecode allocates, after a collection if it must.
 */
function made(jvm: Parameters<IntrinsicFn>[0], m: Parameters<IntrinsicFn>[2], x: number, y: number, width: number, height: number): JObject | typeof DECLINE {
  const s = slots(m.cls);
  const o = jvm.heap.tryNewObject(m.cls);
  if (o === null) return DECLINE;
  setInt(o, s.x, x);
  setInt(o, s.y, y);
  setInt(o, s.width, width);
  setInt(o, s.height, height);
  return o;
}

/** union(Rectangle r): a new Rectangle, computed in longs and clamped as the bytecode does. Declines for null. */
const union: IntrinsicFn = (jvm, _t, m, stack, base) => {
  const r = stack[base + 1] as JObject | null;
  if (r === null) return DECLINE;
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  const g = r;
  let tx2 = getInt(f, s.width); // exact below: every sum and difference of ints fits a double
  let ty2 = getInt(f, s.height);
  if (tx2 < 0 || ty2 < 0) return made(jvm, m, getInt(g, s.x), getInt(g, s.y), getInt(g, s.width), getInt(g, s.height));
  let rx2 = getInt(g, s.width);
  let ry2 = getInt(g, s.height);
  if (rx2 < 0 || ry2 < 0) return made(jvm, m, getInt(f, s.x), getInt(f, s.y), getInt(f, s.width), getInt(f, s.height));
  let tx1 = getInt(f, s.x);
  let ty1 = getInt(f, s.y);
  tx2 += tx1;
  ty2 += ty1;
  const rx1 = getInt(g, s.x);
  const ry1 = getInt(g, s.y);
  rx2 += rx1;
  ry2 += ry1;
  if (tx1 > rx1) tx1 = rx1;
  if (ty1 > ry1) ty1 = ry1;
  if (tx2 < rx2) tx2 = rx2;
  if (ty2 < ry2) ty2 = ry2;
  tx2 -= tx1;
  ty2 -= ty1;
  if (tx2 > INT_MAX) tx2 = INT_MAX;
  if (ty2 > INT_MAX) ty2 = INT_MAX;
  return made(jvm, m, tx1, ty1, tx2 | 0, ty2 | 0);
};

/** intersection(Rectangle r): a new Rectangle, as rectangleIntersection computes it. Declines for null. */
const intersection: IntrinsicFn = (jvm, _t, m, stack, base) => {
  const r = stack[base + 1] as JObject | null;
  if (r === null) return DECLINE;
  const s = slots(m.cls);
  const f = stack[base] as JObject;
  const g = r;
  const rx = getInt(g, s.x);
  const ry = getInt(g, s.y);
  let tx1 = getInt(f, s.x);
  let ty1 = getInt(f, s.y);
  let tx2 = tx1 + getInt(f, s.width);
  let ty2 = ty1 + getInt(f, s.height);
  const rx2 = rx + getInt(g, s.width);
  const ry2 = ry + getInt(g, s.height);
  if (tx1 < rx) tx1 = rx;
  if (ty1 < ry) ty1 = ry;
  if (tx2 > rx2) tx2 = rx2;
  if (ty2 > ry2) ty2 = ry2;
  tx2 -= tx1;
  ty2 -= ty1;
  if (tx2 < INT_MIN) tx2 = INT_MIN;
  if (ty2 < INT_MIN) ty2 = INT_MIN;
  return made(jvm, m, tx1, ty1, tx2 | 0, ty2 | 0);
};

/** The intrinsics in this file by native-table key, for NativeTable.intrinsify. */
export const rectangleIntrinsics: Readonly<Record<string, IntrinsicFn>> = {
  'java/awt/Rectangle.<init>(Ljava/awt/Rectangle;)V': copyFour,
  'java/awt/Rectangle.setBounds(Ljava/awt/Rectangle;)V': setBoundsFrom,
  'java/awt/Rectangle.setBounds(IIII)V': setBounds,
  'java/awt/Rectangle.resize(II)V': resize,
  'java/awt/Rectangle.setSize(II)V': setSize,
  'java/awt/Rectangle.translate(II)V': translate,
  'java/awt/Rectangle.intersects(Ljava/awt/Rectangle;)Z': intersects,
  'java/awt/Rectangle.union(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;': union,
  'java/awt/Rectangle.intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;': intersection,
  'java/awt/Rectangle.<init>(IIII)V': setFour,
  'java/awt/Rectangle.reshape(IIII)V': setFour,
  'java/awt/Rectangle.isEmpty()Z': isEmpty,
  'java/awt/Rectangle.add(Ljava/awt/Rectangle;)V': add,
};
