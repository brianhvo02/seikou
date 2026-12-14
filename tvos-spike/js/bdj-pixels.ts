/*
 * The span-drawing intrinsics of packages/bdj/src/jvm/natives/intrinsics/graphics.ts with their pixel loops in the app
 * (Sources/Pixels.swift): without a JIT those loops took most of a second of a menu's fade on the television. What
 * they compute is unchanged: libbluray's BDGraphicsBase.drawSpanN, applyComposite and alphaBlend.
 *
 * Derived from libbluray, src/libbluray/bdj/java/java/awt/BDGraphicsBase.java, Area.java and BDRootWindow.java.
 * Copyright (C) 2012  libbluray
 * Copyright (C) 2012-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 * Modified for Seikou (2026).
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */
import type { JClass, JMethod } from '../../packages/bdj/src/jvm/loader';
import type { JThread } from '../../packages/bdj/src/jvm/threads';
import type { JArray, JObject } from '../../packages/bdj/src/jvm/values';
import type { Jvm } from '../../packages/bdj/src/jvm/jvm';
import { DECLINE, f2i, monitorFree, perClass, slotOf } from '../../packages/bdj/src/jvm/natives/intrinsics/common';
import type { IntrinsicFn, Span } from '../../packages/bdj/src/jvm/natives/intrinsics/common';

/**
 * The app's loops: pxSpanColor(data, start, length, rgb, rule) and pxSpanPixels(data, dst, src, srcOffset, length,
 * rule, extraAlpha, flipX, xorValue); rule 0 is XOR, else CLEAR, SRC or SRC_OVER.
 */
declare const pxSpanColor: (data: Int32Array, start: number, length: number, rgb: number, rule: number) => void;
declare const pxSpanPixels: (data: Int32Array, dst: number, src: Int32Array, srcOffset: number, length: number, rule: number, extraAlpha: number, flipX: boolean, xorValue: number) => void;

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
  cls.name === 'java/awt/Area' && cls.loader === null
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
function applyComposite(rgb: number, extraAlpha: number): number {
  return (f2i(Math.fround(Math.fround(rgb >>> 24) * extraAlpha)) << 24) | (rgb & 0x00ffffff);
}

/** BDGraphicsBase.alphaBlend (all products stay well inside int range; the divisions are of positive ints). */
/** BDGraphicsBase.alphaBlend, as the app computes it (kept here for reference). */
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
  return dirty !== null && areaSlots(dirty.cls) !== null && monitorFree(t, dirty);
}

/** Area.add(Rectangle) with the span. */
function addDirty(dirty: JObject, s: Span): void {
  const a = areaSlots(dirty.cls)!;
  const f = dirty.fields;
  if ((s.x | s.width | s.y | s.height) >= 0) {
    f[a.x0] = Math.min(f[a.x0] as number, s.x);
    f[a.x1] = Math.max(f[a.x1] as number, (s.x + s.width - 1) | 0);
    f[a.y0] = Math.min(f[a.y0] as number, s.y);
    f[a.y1] = Math.max(f[a.y1] as number, (s.y + s.height - 1) | 0);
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
  const fields = self.fields;
  const clip = fields[g.actualClip] as JObject | null;
  if (clip === null || !intersect(jvm, clip, x, y, length, 1)) return DECLINE;
  const buf = fields[g.backBuffer] as JArray | null;
  if (span.width <= 0 || span.height <= 0 || span.x < 0 || span.y < 0 || buf === null) return undefined;
  x = span.x;
  length = span.width;
  const dirty = fields[g.dirty] as JObject | null;
  if (!canAddDirty(t, dirty)) return DECLINE;
  const data = buf.data as Int32Array;
  const start = (Math.imul(y, fields[g.width] as number) + x) | 0;
  if (start < 0 || start + length > data.length) return DECLINE; // the bytecode throws partway
  const xor = fields[g.xorColor] as JObject | null;
  if (xor !== null) {
    const value = colorValueSlot(xor.cls);
    if (value === null) return DECLINE;
    pxSpanColor(data, start, length, (xor.fields[value] as number) ^ rgb, 0);
    addDirty(dirty, span);
    return undefined;
  }
  const composite = fields[g.composite] as JObject | null;
  if (composite === null) return DECLINE;
  const c = compositeSlots(composite.cls);
  switch (composite.fields[c.rule] as number) {
    case CLEAR:
      pxSpanColor(data, start, length, 0, CLEAR);
      break;
    case SRC:
      pxSpanColor(data, start, length, applyComposite(rgb, composite.fields[c.extraAlpha] as number), SRC);
      break;
    case SRC_OVER:
      pxSpanColor(data, start, length, applyComposite(rgb, composite.fields[c.extraAlpha] as number), SRC_OVER);
      break;
  }
  addDirty(dirty, span);
  return undefined;
};

/** BDGraphicsBase.drawSpanN(int x, int y, int length, int[] src, int srcOffset, boolean flipX): pixels along a span. */
const drawSpanPixels: IntrinsicFn = (jvm, t, m: JMethod, stack, base) =>
  spanPixels(jvm, t, m.cls, stack[base] as JObject, stack[base + 1] as number, stack[base + 2] as number, stack[base + 3] as number, stack[base + 4] as JArray | null, stack[base + 5] as number, (stack[base + 6] as number) !== 0, false);

/** drawSpanN's pixels form; with `dry`, draws nothing and only says whether it would decline. */
/** What the last dry spanPixels would draw: nothing when `length` is 0. */
const planned = { length: 0, dst: 0, src: 0, rule: 0, extra: 0, value: 0, x: 0, y: 0 };
declare const pxImageRows: (data: Int32Array, dst: number, dstStep: number, src: Int32Array, srcOffset: number, srcStep: number, length: number, rows: number, rule: number, extraAlpha: number, flipX: boolean, xorValue: number) => boolean;

function spanPixels(jvm: any, t: any, cls: any, self: JObject, x: number, y: number, length: number, srcArr: JArray | null, srcOffset: number, flipX: boolean, dry: boolean): undefined | typeof DECLINE {
  if (dry) planned.length = 0;
  if (srcArr === null) return DECLINE;
  const src = srcArr.data as Int32Array;
  // avoid overreading source
  if (((srcOffset + length) | 0) > src.length) length = (length - ((((srcOffset + length) | 0) - src.length) | 0)) | 0;
  // avoid underreading source
  if (srcOffset < 0) {
    length = (length + srcOffset) | 0;
    x = (x - srcOffset) | 0;
    srcOffset = 0;
  }
  if (length <= 0) return undefined;
  const g = graphicsSlots(cls);
  const fields = self.fields;
  const clip = fields[g.actualClip] as JObject | null;
  if (clip === null || !intersect(jvm, clip, x, y, length, 1)) return DECLINE;
  const buf = fields[g.backBuffer] as JArray | null;
  if (span.width <= 0 || span.height <= 0 || span.x < 0 || span.y < 0 || buf === null) return undefined;
  srcOffset = (srcOffset + ((span.x - x) | 0)) | 0;
  x = span.x;
  length = span.width;
  const dirty = fields[g.dirty] as JObject | null;
  if (!canAddDirty(t, dirty)) return DECLINE;
  const data = buf.data as Int32Array;
  const dst = (Math.imul(y, fields[g.width] as number) + x) | 0;
  if (dst < 0 || dst + length > data.length) return DECLINE; // the bytecode throws partway
  const xor = fields[g.xorColor] as JObject | null;
  let rule = 0;
  let extraAlpha = 0;
  let value = 0;
  if (xor !== null) {
    const slot = colorValueSlot(xor.cls);
    if (slot === null) return DECLINE;
    value = xor.fields[slot] as number;
  } else {
    const composite = fields[g.composite] as JObject | null;
    if (composite === null) return DECLINE;
    const c = compositeSlots(composite.cls);
    rule = composite.fields[c.rule] as number;
    extraAlpha = composite.fields[c.extraAlpha] as number;
  }
  const readsSrc = xor !== null || rule === SRC || rule === SRC_OVER;
  if (readsSrc && (srcOffset < 0 || srcOffset + length > src.length)) return DECLINE;
  if (dry) {
    if (xor !== null || rule === CLEAR || rule === SRC || rule === SRC_OVER) {
      planned.length = length; planned.dst = dst; planned.src = srcOffset; planned.rule = xor !== null ? 0 : rule; planned.extra = extraAlpha; planned.value = value;
    } else planned.length = -1; // a rule that draws nothing but still marks the area: left to the row-by-row pass
    planned.x = span.x; planned.y = span.y;
    return undefined;
  }
  if (xor !== null || rule === CLEAR || rule === SRC || rule === SRC_OVER) pxSpanPixels(data, dst, src, srcOffset, length, xor !== null ? 0 : rule, extraAlpha, flipX, value);
  addDirty(dirty, span);
  return undefined;
}

/** libbluray's BDImage and BDImageConsumer; null for any other image class. */
const imageSlots = perClass((cls) => {
  if (cls.loader !== null || (cls.name !== 'java/awt/BDImage' && cls.name !== 'java/awt/BDImageConsumer')) return null;
  const image = cls.name === 'java/awt/BDImage' ? cls : cls.superClass!;
  return { width: slotOf(image, 'width', 'I'), height: slotOf(image, 'height', 'I'), backBuffer: slotOf(image, 'backBuffer', '[I'), status: cls === image ? -1 : slotOf(cls, 'status', 'I') };
});

/** The slot of BufferedImage.peer for a BufferedImage or a subclass of it; -1 for any other class. */
const bufferedPeerSlot = perClass((cls): number => {
  for (let c: any | null = cls; c; c = c.superClass) if (c.name === 'java/awt/image/BufferedImage' && c.loader === null) return slotOf(c, 'peer', 'Lsun/awt/image/BufferedImagePeer;');
  return -1;
});

/** The slot of DVBBufferedImage.bufferedImage for exactly that class (a subclass could override getImage()); else -1. */
const dvbImageSlot = perClass((cls): number =>
  cls.name === 'org/dvb/ui/DVBBufferedImage' && cls.loader === null ? slotOf(cls, 'bufferedImage', 'Ljava/awt/image/BufferedImage;') : -1,
);

/**
 * The BDImage whose pixels drawImageN draws for `img`: itself, a BufferedImage's peer, or the peer of a
 * DVBBufferedImage's image. Null where that is not a BDImage or BDImageConsumer (the bytecode then decides).
 */
function pixelImage(img: JObject): JObject | null {
  if (imageSlots(img.cls) !== null) return img;
  let buffered: JObject | null = img;
  const dvb = dvbImageSlot(img.cls);
  if (dvb >= 0) buffered = img.fields[dvb] as JObject | null;
  if (buffered === null) return null;
  const peer = bufferedPeerSlot(buffered.cls);
  if (peer < 0) return null;
  const held = buffered.fields[peer] as JObject | null;
  return held !== null && imageSlots(held.cls) !== null ? held : null;
}

/** BDGraphicsBase.drawImageN, as the JVM's own intrinsic (graphics.ts) with the rows drawn in the app. */
/** How many drawImageN calls were drawn here, and how many were left to the bytecode and why. */
export const imageStat: Record<string, number> = {};
const note = (k: string): typeof DECLINE => { imageStat[k] = (imageStat[k] ?? 0) + 1; return DECLINE; };

const drawImage: IntrinsicFn = (jvm, t, m: JMethod, stack, base) => {
  const self = stack[base] as JObject;
  const img = stack[base + 1] as JObject | null;
  const dx = stack[base + 2] as number, dy = stack[base + 3] as number;
  let dw = stack[base + 4] as number, dh = stack[base + 5] as number;
  const sx = stack[base + 6] as number, sy = stack[base + 7] as number;
  let sw = stack[base + 8] as number, sh = stack[base + 9] as number;
  const flipX = (stack[base + 10] as number) !== 0, flipY = (stack[base + 11] as number) !== 0;
  if (sw === 0 || sh === 0 || dw === 0 || dh === 0) return 0;
  if (img === null) return note('null'); if (stack[base + 12] !== null) return note('background');
  const held = pixelImage(img);
  if (held === null) return note('class ' + img.cls.name);
  const i = imageSlots(held.cls)!;
  const image = held.fields;
  if (i.status >= 0 && ((image[i.status] as number) & 32) === 0) return note('loading');
  const stride = image[i.width] as number;
  if (sw < 0) sw = stride;
  if (sh < 0) sh = image[i.height] as number;
  if (dw < 0) dw = stride;
  if (dh < 0) dh = image[i.height] as number;
  if (dw !== sw || dh !== sh) return note('resize');
  const src = image[i.backBuffer] as JArray | null;
  const g = graphicsSlots(m.cls);
  const x = (dx + (self.fields[g.originX] as number)) | 0;
  const top = (dy + (self.fields[g.originY] as number)) | 0;
  // The dry pass: no row may decline. It also finds whether the rows that draw are one regular block (the same
  // length each, one row of the plane and one of the image apart), which the app then draws in a single call.
  let rows = 0, regular = true, dst0 = 0, src0 = 0, length = 0, dstStep = 0, lastDst = 0, lastSrc = 0, rule = 0, extra = 0, value = 0;
  let x0 = 0, y0 = 0, y1 = 0, ended = false;
  for (let row = 0; row < dh; row++) {
    const y = flipY ? (top + ((dh - 1 - row) | 0)) | 0 : (top + row) | 0;
    const from = (Math.imul(stride, (row + sy) | 0) + sx) | 0;
    if (spanPixels(jvm, t, m.cls, self, x, y, dw, src, from, flipX, true) === DECLINE) return note('row');
    if (planned.length === 0) { if (rows > 0) ended = true; continue; } // clipped away: fine before the block or after it
    if (planned.length < 0 || ended) { regular = false; continue; }
    if (rows === 0) { dst0 = planned.dst; src0 = planned.src; length = planned.length; rule = planned.rule; extra = planned.extra; value = planned.value; x0 = planned.x; y0 = planned.y; }
    else if (rows === 1) { dstStep = planned.dst - lastDst; if (planned.length !== length || planned.src - lastSrc !== stride) regular = false; }
    else if (planned.length !== length || planned.dst - lastDst !== dstStep || planned.src - lastSrc !== stride) regular = false;
    lastDst = planned.dst; lastSrc = planned.src; y1 = planned.y;
    rows++;
  }
  const g2 = graphicsSlots(m.cls);
  const buf = self.fields[g2.backBuffer] as JArray | null;
  if (regular && rows > 1 && src !== null && buf !== null && src !== buf && stride > 0
    && pxImageRows(buf.data as Int32Array, dst0, dstStep, src.data as Int32Array, src0, stride, length, rows, rule, extra, flipX, value)) {
    const dirty = self.fields[g2.dirty] as JObject;
    span.x = x0; span.width = length; span.height = 1;
    span.y = y0; addDirty(dirty, span);
    span.y = y1; addDirty(dirty, span);
    imageStat.blocks = (imageStat.blocks ?? 0) + 1;
  } else {
    for (let row = 0; row < dh; row++) {
      const y = flipY ? (top + ((dh - 1 - row) | 0)) | 0 : (top + row) | 0;
      const from = (Math.imul(stride, (row + sy) | 0) + sx) | 0;
      if (spanPixels(jvm, t, m.cls, self, x, y, dw, src, from, flipX, false) === DECLINE) return note('row');
    }
  }
  imageStat.drawn = (imageStat.drawn ?? 0) + 1;
  return 1;
};


declare const pxAllZero: (data: Int32Array, n: number) => boolean;
declare const pxCrc: (crc: number, buf: Int8Array, offset: number, len: number) => number;

/** BDRootWindow's fields. */
const rootWindowSlots = perClass((cls) => ({ width: slotOf(cls, 'width', 'I'), height: slotOf(cls, 'height', 'I'), backBuffer: slotOf(cls, 'backBuffer', '[I') }));

/** BDRootWindow.isBackBufferClear: whether the first height * width pixels are all 0 (the scan in the app). */
const isBackBufferClear: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const fields = (stack[base] as JObject).fields;
  const w = rootWindowSlots(m.cls);
  const n = Math.imul(fields[w.height] as number, fields[w.width] as number);
  if (n <= 0) return 1;
  const buf = fields[w.backBuffer] as JArray | null;
  if (buf === null || n > buf.data.length) return DECLINE;
  return pxAllZero(buf.data as Int32Array, n) ? 1 : 0;
};

const crcTableSlot = perClass((cls) => slotOf(cls, 'crc_table', '[I', true));

/**
 * PNGImageDecoder.update_crc(int crc, byte[] buf, int offset, int len): the PNG CRC-32 step without its inversions,
 * which the app's zlib crc32 applies (so the step is ~crc32(~crc)). Original code for Seikou.
 */
const updateCrc: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const crc = stack[base] as number;
  const bufArr = stack[base + 1] as JArray | null;
  const offset = stack[base + 2] as number;
  const len = stack[base + 3] as number;
  if (len <= 0) return crc;
  const tableArr = m.cls.staticValues[crcTableSlot(m.cls)] as JArray | null;
  if (bufArr === null || tableArr === null || tableArr.data.length < 256 || (tableArr.data as Int32Array)[1] !== 0x77073096) return DECLINE; // the standard table only
  const buf = bufArr.data as Int8Array;
  if (offset < 0 || offset + len > buf.length) return DECLINE;
  return pxCrc(crc, buf, offset, len) | 0;
};

declare const pxUnfilter: (row: Int8Array, prev: Int8Array | null, type: number, width: number, bpp: number) => boolean;

/**
 * PNGImageDecoder.filterRow(byte[] row, byte[] prev, int filter, int width, int bytesPerSample), undone in the app
 * (Sources/Png.swift, from the PNG specification). Anything out of bounds, or an unknown filter, declines, so the
 * bytecode raises what it would.
 */
const filterRow: IntrinsicFn = (_jvm, _t, _m, stack, base) => {
  const row = stack[base + 1] as JArray | null;
  const prev = stack[base + 2] as JArray | null;
  const type = stack[base + 3] as number, width = stack[base + 4] as number, bpp = stack[base + 5] as number;
  if (row === null || type < 0 || type > 4 || width < 0 || bpp < 1 || width > row.data.length) return DECLINE;
  if (prev !== null && width > prev.data.length) return DECLINE;
  return pxUnfilter(row.data as Int8Array, prev === null ? null : (prev.data as Int8Array), type, width, bpp) ? undefined : DECLINE;
};

/** The two drawSpanN intrinsics, for NativeTable.intrinsify in place of the JVM's own. */
export const nativeSpanIntrinsics: Readonly<Record<string, IntrinsicFn>> = {
  'java/awt/BDGraphicsBase.drawSpanN(IIII)V': drawSpanColor,
  'java/awt/BDGraphicsBase.drawSpanN(III[IIZ)V': drawSpanPixels,
  'java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z': drawImage,
  'java/awt/BDRootWindow.isBackBufferClear()Z': isBackBufferClear,
  'sun/awt/image/PNGImageDecoder.update_crc(I[BII)I': updateCrc,
  'sun/awt/image/PNGImageDecoder.filterRow([B[BIII)V': filterRow,
};
// the types the derived code names
export type { JClass, JThread, Jvm, JArray };
