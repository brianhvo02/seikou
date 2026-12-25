/*
 * Intrinsics for libbluray's AWT back buffer: java.awt.BDGraphicsBase's span drawing (drawSpanN with its
 * applyComposite and alphaBlend, the Area.add it calls; the Rectangle.intersection it calls is the class library's
 * helper, NativeTable.helpers.rectangleIntersection) and
 * java.awt.BDRootWindow.isBackBufferClear. They compute what libbluray's Java does, pixel for pixel. On the C module
 * (jvm.module) the pixels of SRC, SRC_OVER and XOR are drawn by its kernels (packages/bdj/native/draw.c, through
 * kernels.ts): the code here still decides everything about the Java objects, and a refusal draws here instead.
 *
 * Derived from libbluray, src/libbluray/bdj/java/java/awt/BDGraphicsBase.java, Area.java and BDRootWindow.java.
 * Copyright (C) 2012  libbluray
 * Copyright (C) 2012-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 * Modified for Seikou (2026).
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { JClass, JMethod } from '../../loader';
import type { JThread } from '../../threads';
import type { JObject } from '../../values';
import type { Jvm } from '../../jvm';
import { arrayLength, classOf, getFloat, getInt, getRef, ints, setInt } from '../../object';
import { DECLINE, f2i, monitorFree, perClass, slotOf } from './common';
import type { IntrinsicFn, Span } from './common';
import { BLEND_FLIP_X, BLEND_SRC, BLEND_SRC_OVER, BLEND_XOR, kernelBlend, kernelFill } from '../../native/kernels';

const CLEAR = 1;
const SRC = 2;
const SRC_OVER = 3;

/** BDGraphicsBase's fields, from the class that declares drawSpanN. */
const graphicsSlots = perClass((cls) => ({
  width: slotOf(cls, 'width', 'I'),
  backBuffer: slotOf(cls, 'backBuffer', '[I'),
  dirty: slotOf(cls, 'dirty', 'Ljava/awt/Area;'),
  composite: slotOf(cls, 'composite', 'Ljava/awt/AlphaComposite;'),
  xorColor: slotOf(cls, 'xorColor', 'Ljava/awt/Color;'),
  actualClip: slotOf(cls, 'actualClip', 'Ljava/awt/Rectangle;'),
  originX: slotOf(cls, 'originX', 'I'),
  originY: slotOf(cls, 'originY', 'I'),
}));

/** libbluray's java.awt.Area; null for anything else. */
const areaSlots = perClass((cls) =>
  cls.name === 'java/awt/Area' && cls.fromBootJars
    ? { x0: slotOf(cls, 'x0', 'I'), y0: slotOf(cls, 'y0', 'I'), x1: slotOf(cls, 'x1', 'I'), y1: slotOf(cls, 'y1', 'I') }
    : null,
);

/** The slot of Color.value when the class does not override getRGB() (so getRGB() returns it); null otherwise. */
const colorValueSlot = perClass((cls): number | null => {
  let color: JClass | null = cls;
  while (color && color.name !== 'java/awt/Color') color = color.superClass;
  const getRGB = color?.methods.get('getRGB()I');
  if (!color || !getRGB || getRGB.vtableIndex < 0 || cls.vtable[getRGB.vtableIndex] !== getRGB) return null;
  return slotOf(color, 'value', 'I');
});

/** AlphaComposite (a final class): rule and extraAlpha. */
const compositeSlots = perClass((cls) => ({ rule: slotOf(cls, 'rule', 'I'), extraAlpha: slotOf(cls, 'extraAlpha', 'F') }));

/** BDGraphicsBase.applyComposite: the alpha scaled by the composite's extra alpha, in float as Java does. */
export function applyComposite(rgb: number, extraAlpha: number): number {
  return (f2i(Math.fround(Math.fround(rgb >>> 24) * extraAlpha)) << 24) | (rgb & 0x00ffffff);
}

/** BDGraphicsBase.alphaBlend (all products stay well inside int range; the divisions are of positive ints). */
export function alphaBlend(dest: number, src: number): number {
  let As = src >>> 24;
  if (As === 0) return dest;
  if (As === 255) return src;
  let Ad = dest >>> 24;
  if (Ad === 0) return src;
  let R = ((src >>> 16) & 255) * As * 255;
  let G = ((src >>> 8) & 255) * As * 255;
  let B = (src & 255) * As * 255;
  Ad = Ad * (255 - As);
  As = As * 255 + Ad;
  R = ((R + ((dest >>> 16) & 255) * Ad) / As) | 0;
  G = ((G + ((dest >>> 8) & 255) * Ad) / As) | 0;
  B = ((B + (dest & 255) * Ad) / As) | 0;
  R = Math.min(255, R);
  G = Math.min(255, G);
  B = Math.min(255, B);
  Ad = Math.min(255, (As / 255) | 0);
  return (Ad << 24) | (R << 16) | (G << 8) | B;
}

const span: Span = { x: 0, y: 0, width: 0, height: 0 };

/**
 * actualClip.intersection(new Rectangle(x, y, w, 1)) into `span`, through the class library's helper; false when there
 * is none or it declines.
 */
function intersect(jvm: Jvm, clip: JObject, x: number, y: number, w: number, h: number): boolean {
  const f = jvm.natives.helpers.rectangleIntersection;
  return f !== undefined && f(clip, x, y, w, h, span);
}

/** Whether `dirty.add(rect)` can be done here: libbluray's Area, its monitor free for `t`. */
function canAddDirty(t: JThread, dirty: JObject | null): dirty is JObject {
  return dirty !== null && areaSlots(classOf(dirty)) !== null && monitorFree(t, dirty);
}

/** Area.add(Rectangle) with the span. */
function addDirty(dirty: JObject, s: Span): void {
  const a = areaSlots(classOf(dirty))!;
  if ((s.x | s.width | s.y | s.height) >= 0) {
    setInt(dirty, a.x0, Math.min(getInt(dirty, a.x0), s.x));
    setInt(dirty, a.x1, Math.max(getInt(dirty, a.x1), (s.x + s.width - 1) | 0));
    setInt(dirty, a.y0, Math.min(getInt(dirty, a.y0), s.y));
    setInt(dirty, a.y1, Math.max(getInt(dirty, a.y1), (s.y + s.height - 1) | 0));
  }
}

/** BDGraphicsBase.drawSpanN(int x, int y, int length, int rgb): one colour along a clipped span. */
const drawSpanColor: IntrinsicFn = (jvm, t, m: JMethod, stack, base) => {
  const self = stack[base] as JObject;
  let x = stack[base + 1] as number;
  const y = stack[base + 2] as number;
  let length = stack[base + 3] as number;
  let rgb = stack[base + 4] as number;
  const g = graphicsSlots(m.cls);
  const clip = getRef(self, g.actualClip);
  if (clip === null || !intersect(jvm, clip, x, y, length, 1)) return DECLINE;
  const buf = getRef(self, g.backBuffer);
  if (span.width <= 0 || span.height <= 0 || span.x < 0 || span.y < 0 || buf === null) return undefined;
  x = span.x;
  length = span.width;
  const dirty = getRef(self, g.dirty);
  if (!canAddDirty(t, dirty)) return DECLINE;
  // the array's length, not a view of it: on the C module the view is only made when C refuses
  const start = (Math.imul(y, getInt(self, g.width)) + x) | 0;
  if (start < 0 || start + length > arrayLength(buf)) return DECLINE; // the bytecode throws partway
  const xor = getRef(self, g.xorColor);
  if (xor !== null) {
    const value = colorValueSlot(classOf(xor));
    if (value === null) return DECLINE;
    const v = getInt(xor, value) ^ rgb;
    if (jvm.module === undefined || !kernelFill(jvm.module, buf, start, length, BLEND_XOR, v)) {
      const data = ints(buf);
      for (let i = 0; i < length; i++) data[start + i] ^= v;
    }
    addDirty(dirty, span);
    return undefined;
  }
  const composite = getRef(self, g.composite);
  if (composite === null) return DECLINE;
  const c = compositeSlots(classOf(composite));
  switch (getInt(composite, c.rule)) {
    case CLEAR:
      ints(buf).fill(0, start, start + length);
      break;
    case SRC:
      rgb = applyComposite(rgb, getFloat(composite, c.extraAlpha));
      if (jvm.module === undefined || !kernelFill(jvm.module, buf, start, length, BLEND_SRC, rgb)) ints(buf).fill(rgb, start, start + length);
      break;
    case SRC_OVER:
      rgb = applyComposite(rgb, getFloat(composite, c.extraAlpha));
      if (jvm.module === undefined || !kernelFill(jvm.module, buf, start, length, BLEND_SRC_OVER, rgb)) {
        const data = ints(buf);
        for (let i = start; i < start + length; i++) data[i] = alphaBlend(data[i]!, rgb);
      }
      break;
  }
  addDirty(dirty, span);
  return undefined;
};

/** BDGraphicsBase.drawSpanN(int x, int y, int length, int[] src, int srcOffset, boolean flipX): pixels along a span. */
const drawSpanPixels: IntrinsicFn = (jvm, t, m: JMethod, stack, base) =>
  spanPixels(jvm, t, m.cls, stack[base] as JObject, stack[base + 1] as number, stack[base + 2] as number, stack[base + 3] as number, stack[base + 4] as JObject | null, stack[base + 5] as number, (stack[base + 6] as number) !== 0, false);

/**
 * drawSpanN's pixels form for `self` (a BDGraphicsBase, whose fields `cls` declares): draws and returns undefined, or
 * returns DECLINE with nothing drawn where the bytecode must run. With `dry`, draws nothing and only says which.
 */
function spanPixels(jvm: Jvm, t: JThread, cls: JClass, self: JObject, x: number, y: number, length: number, srcArr: JObject | null, srcOffset: number, flipX: boolean, dry: boolean): undefined | typeof DECLINE {
  if (srcArr === null) return DECLINE;
  // lengths, not views: on the C module the views are only made when C refuses
  const srcLength = arrayLength(srcArr);
  // avoid overreading source
  if (((srcOffset + length) | 0) > srcLength) length = (length - ((((srcOffset + length) | 0) - srcLength) | 0)) | 0;
  // avoid underreading source
  if (srcOffset < 0) {
    length = (length + srcOffset) | 0;
    x = (x - srcOffset) | 0;
    srcOffset = 0;
  }
  if (length <= 0) return undefined;
  const g = graphicsSlots(cls);
  const clip = getRef(self, g.actualClip);
  if (clip === null || !intersect(jvm, clip, x, y, length, 1)) return DECLINE;
  const buf = getRef(self, g.backBuffer);
  if (span.width <= 0 || span.height <= 0 || span.x < 0 || span.y < 0 || buf === null) return undefined;
  srcOffset = (srcOffset + ((span.x - x) | 0)) | 0;
  x = span.x;
  length = span.width;
  const dirty = getRef(self, g.dirty);
  if (!canAddDirty(t, dirty)) return DECLINE;
  const dst = (Math.imul(y, getInt(self, g.width)) + x) | 0;
  if (dst < 0 || dst + length > arrayLength(buf)) return DECLINE; // the bytecode throws partway
  const xor = getRef(self, g.xorColor);
  let rule = 0;
  let extraAlpha = 0;
  let value = 0;
  if (xor !== null) {
    const slot = colorValueSlot(classOf(xor));
    if (slot === null) return DECLINE;
    value = getInt(xor, slot);
  } else {
    const composite = getRef(self, g.composite);
    if (composite === null) return DECLINE;
    const c = compositeSlots(classOf(composite));
    rule = getInt(composite, c.rule);
    extraAlpha = getFloat(composite, c.extraAlpha);
  }
  const readsSrc = xor !== null || rule === SRC || rule === SRC_OVER;
  if (readsSrc && (srcOffset < 0 || srcOffset + length > srcLength)) return DECLINE;
  if (dry) return undefined;
  if (jvm.module !== undefined && readsSrc) {
    const op = (xor !== null ? BLEND_XOR : rule === SRC ? BLEND_SRC : BLEND_SRC_OVER) | (flipX ? BLEND_FLIP_X : 0);
    if (kernelBlend(jvm.module, buf, dst, 0, srcArr, srcOffset, 0, length, 1, op, extraAlpha, value)) {
      addDirty(dirty, span);
      return undefined;
    }
  }
  const data = ints(buf);
  const src = ints(srcArr);
  if (xor !== null) {
    if (flipX) for (let i = 0; i < length; i++) data[dst + length - 1 - i] ^= value ^ src[srcOffset + i]!;
    else for (let i = 0; i < length; i++) data[dst + i] ^= value ^ src[srcOffset + i]!;
  } else if (rule === CLEAR) {
    data.fill(0, dst, dst + length);
  } else if (rule === SRC) {
    if (flipX) for (let i = 0; i < length; i++) data[dst + length - 1 - i] = applyComposite(src[srcOffset + i]!, extraAlpha);
    else for (let i = 0; i < length; i++) data[dst + i] = applyComposite(src[srcOffset + i]!, extraAlpha);
  } else if (rule === SRC_OVER) {
    if (flipX) {
      for (let i = 0; i < length; i++) {
        const d = dst + length - 1 - i;
        data[d] = alphaBlend(data[d]!, applyComposite(src[srcOffset + i]!, extraAlpha));
      }
    } else {
      for (let i = 0; i < length; i++) data[dst + i] = alphaBlend(data[dst + i]!, applyComposite(src[srcOffset + i]!, extraAlpha));
    }
  }
  addDirty(dirty, span);
  return undefined;
}

const ALLBITS = 32;

/** libbluray's BDImage and BDImageConsumer (which adds `status`); null for any other image class. */
const imageSlots = perClass((cls) => {
  if (!cls.fromBootJars || (cls.name !== 'java/awt/BDImage' && cls.name !== 'java/awt/BDImageConsumer')) return null;
  const image = cls.name === 'java/awt/BDImage' ? cls : cls.superClass!;
  return {
    width: slotOf(image, 'width', 'I'),
    height: slotOf(image, 'height', 'I'),
    backBuffer: slotOf(image, 'backBuffer', '[I'),
    status: cls === image ? -1 : slotOf(cls, 'status', 'I'),
  };
});

/** The slot of BufferedImage.peer for a BufferedImage or a subclass of it; -1 for any other class. */
const bufferedPeerSlot = perClass((cls): number => {
  for (let c: JClass | null = cls; c; c = c.superClass) if (c.name === 'java/awt/image/BufferedImage' && c.fromBootJars) return slotOf(c, 'peer', 'Lsun/awt/image/BufferedImagePeer;');
  return -1;
});

/** The slot of DVBBufferedImage.bufferedImage for exactly that class (a subclass could override getImage()); else -1. */
const dvbImageSlot = perClass((cls): number =>
  cls.name === 'org/dvb/ui/DVBBufferedImage' && cls.fromBootJars ? slotOf(cls, 'bufferedImage', 'Ljava/awt/image/BufferedImage;') : -1,
);

/**
 * The BDImage whose pixels drawImageN draws for `img`: itself, a BufferedImage's peer, or the peer of a
 * DVBBufferedImage's image. Null where that is not a BDImage or BDImageConsumer (the bytecode then decides).
 */
function pixelImage(img: JObject): JObject | null {
  if (imageSlots(classOf(img)) !== null) return img;
  let buffered: JObject | null = img;
  const dvb = dvbImageSlot(classOf(img));
  if (dvb >= 0) buffered = getRef(img, dvb);
  if (buffered === null) return null;
  const peer = bufferedPeerSlot(classOf(buffered));
  if (peer < 0) return null;
  const held = getRef(buffered, peer);
  return held !== null && imageSlots(classOf(held)) !== null ? held : null;
}

/**
 * BDGraphicsBase.drawImageN(Image, dx, dy, dw, dh, sx, sy, sw, sh, flipX, flipY, Color bg, ImageObserver): a complete
 * BDImage drawn at its own size with no background colour, each row as drawSpanN draws it. Declines for anything
 * else (an image still loading, a resize, a background, another image class), and when any row's span would decline,
 * before drawing: the bytecode then draws every row.
 */
const drawImage: IntrinsicFn = (jvm, t, m: JMethod, stack, base) => {
  const self = stack[base] as JObject;
  const img = stack[base + 1] as JObject | null;
  const dx = stack[base + 2] as number;
  const dy = stack[base + 3] as number;
  let dw = stack[base + 4] as number;
  let dh = stack[base + 5] as number;
  const sx = stack[base + 6] as number;
  const sy = stack[base + 7] as number;
  let sw = stack[base + 8] as number;
  let sh = stack[base + 9] as number;
  const flipX = (stack[base + 10] as number) !== 0;
  const flipY = (stack[base + 11] as number) !== 0;
  if (sw === 0 || sh === 0 || dw === 0 || dh === 0) return 0;
  if (img === null || stack[base + 12] !== null) return DECLINE;
  const held = pixelImage(img);
  if (held === null) return DECLINE;
  const i = imageSlots(classOf(held))!;
  if (i.status >= 0 && (getInt(held, i.status) & ALLBITS) === 0) return DECLINE;
  const stride = getInt(held, i.width);
  if (sw < 0) sw = stride;
  if (sh < 0) sh = getInt(held, i.height);
  if (dw < 0) dw = stride;
  if (dh < 0) dh = getInt(held, i.height);
  if (dw !== sw || dh !== sh) return DECLINE;
  const src = getRef(held, i.backBuffer);
  const g = graphicsSlots(m.cls);
  const x = (dx + getInt(self, g.originX)) | 0;
  const top = (dy + getInt(self, g.originY)) | 0;
  if (jvm.module !== undefined && src !== null && drawWhole(jvm, t, m.cls, self, x, top, dw, dh, src, stride, sx, sy, flipX, flipY)) return 1;
  for (let pass = 0; pass < 2; pass++) {
    for (let row = 0; row < dh; row++) {
      const y = flipY ? (top + ((dh - 1 - row) | 0)) | 0 : (top + row) | 0;
      const from = (Math.imul(stride, (row + sy) | 0) + sx) | 0;
      if (spanPixels(jvm, t, m.cls, self, x, y, dw, src, from, flipX, pass === 0) === DECLINE) return DECLINE;
    }
  }
  return 1;
};

/** Whether `v` (a sum of two ints, exact as a double) is an int. */
const isInt = (v: number): boolean => v >= -2147483648 && v <= 2147483647;

/**
 * drawImageN's rows drawn by one call of the C module's kernel, when every row is whole: what the row loop below would
 * draw, row by row in its order (each row as spanPixels draws it), with the dirty area it would leave; true when drawn.
 * False, with nothing drawn, for a call whose rows the loop must take one by one (a rule other than SRC, SRC_OVER or
 * XOR, a span or source row that would be cut or decline, sums outside int range), or when C refuses.
 *
 * The rows draw `R`, the clip's intersection with the whole image's rectangle (x, top, dw, dh): each row inside it is
 * its intersection with that row's span, the same columns, and each outside draws nothing. The source rows run from
 * `stride * sy + sx` by `stride`, the destination's from `R.y * width + R.x` by `width` (from R's last row back with
 * flipY, the order the loop draws them in), and each is checked here for the first and last rows, as exact sums: the
 * loop's int arithmetic gives the same numbers, since they lie in int range.
 */
function drawWhole(jvm: Jvm, t: JThread, cls: JClass, self: JObject, x: number, top: number, dw: number, dh: number, src: JObject, stride: number, sx: number, sy: number, flipX: boolean, flipY: boolean): boolean {
  const g = graphicsSlots(cls);
  const clip = getRef(self, g.actualClip);
  const buf = getRef(self, g.backBuffer);
  const dirty = getRef(self, g.dirty);
  if (clip === null || buf === null || !canAddDirty(t, dirty)) return false;
  const xor = getRef(self, g.xorColor);
  let op: number;
  let extraAlpha = 0;
  let value = 0;
  if (xor !== null) {
    const slot = colorValueSlot(classOf(xor));
    if (slot === null) return false;
    value = getInt(xor, slot);
    op = BLEND_XOR;
  } else {
    const composite = getRef(self, g.composite);
    if (composite === null) return false;
    const c = compositeSlots(classOf(composite));
    const rule = getInt(composite, c.rule);
    if (rule !== SRC && rule !== SRC_OVER) return false;
    op = rule === SRC ? BLEND_SRC : BLEND_SRC_OVER;
    extraAlpha = getFloat(composite, c.extraAlpha);
  }
  if (dw <= 0 || dh <= 0 || !isInt(x + dw) || !isInt(top + dh)) return false;
  if (!intersect(jvm, clip, x, top, dw, dh)) return false;
  const rx = span.x;
  const ry = span.y;
  const rw = span.width;
  const rh = span.height;
  if (rw <= 0 || rh <= 0 || rx < 0 || ry < 0) return false;
  // no row's source is cut: rows 0 and dh - 1, and so every row between
  const srcLength = arrayLength(src);
  const from0 = stride * sy + sx;
  const fromLast = stride * (dh - 1 + sy) + sx;
  if (!(from0 >= 0 && from0 + dw <= srcLength && fromLast >= 0 && fromLast + dw <= srcLength)) return false;
  // no row of R passes the back buffer: its first and last
  const width = getInt(self, g.width);
  const bufLength = arrayLength(buf);
  const d0 = ry * width + rx;
  const dLast = (ry + rh - 1) * width + rx;
  if (!(d0 >= 0 && d0 + rw <= bufLength && dLast >= 0 && dLast + rw <= bufLength)) return false;
  // the first row drawn: R's first, or with flipY its last
  const r0 = flipY ? top + dh - ry - rh : ry - top;
  const y0 = flipY ? ry + rh - 1 : ry;
  const srcAt = stride * (r0 + sy) + sx + (rx - x);
  if (!kernelBlend(jvm.module!, buf, y0 * width + rx, flipY ? -width : width, src, srcAt, stride, rw, rh, op | (flipX ? BLEND_FLIP_X : 0), extraAlpha, value)) return false;
  addDirty(dirty, span);
  return true;
}

/** BDRootWindow's fields. */
const rootWindowSlots = perClass((cls) => ({ width: slotOf(cls, 'width', 'I'), height: slotOf(cls, 'height', 'I'), backBuffer: slotOf(cls, 'backBuffer', '[I') }));

/** BDRootWindow.isBackBufferClear: whether the first height * width pixels are all 0. */
const isBackBufferClear: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const self = stack[base] as JObject;
  const w = rootWindowSlots(m.cls);
  const n = Math.imul(getInt(self, w.height), getInt(self, w.width));
  if (n <= 0) return 1;
  const buf = getRef(self, w.backBuffer);
  if (buf === null || n > arrayLength(buf)) return DECLINE;
  const data = ints(buf);
  for (let i = 0; i < n; i++) if (data[i] !== 0) return 0;
  return 1;
};

/** The intrinsics in this file by native-table key, for NativeTable.intrinsify. */
export const graphicsIntrinsics: Readonly<Record<string, IntrinsicFn>> = {
  'java/awt/BDGraphicsBase.drawSpanN(IIII)V': drawSpanColor,
  // fillRect is finished by the C loop's call alone; anywhere else its bytecode runs (drawSpanN a row)
  'java/awt/BDGraphicsBase.fillRect(IIII)V': () => DECLINE,
  'java/awt/BDGraphicsBase.drawSpanN(III[IIZ)V': drawSpanPixels,
  'java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z': drawImage,
  'java/awt/BDRootWindow.isBackBufferClear()Z': isBackBufferClear,
};
