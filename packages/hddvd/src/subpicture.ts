/*
 * Derived from FFmpeg's libavcodec/dvdsubdec.c (the HD DVD path of decode_dvd_subtitles: 4-byte offsets and the
 * commands 0x83 to 0x86; decode_run_8bit; decode_rle), FFmpeg n9.0.2.
 * Copyright (c) 2005 Fabrice Bellard
 *
 * Written in TypeScript and modified for Seikou, 2026: only the HD DVD subpicture (8-bit run lengths, 4-byte
 * offsets) is decoded; the image comes out as palette indices with the unit's own palette as Y, Cr, Cb and
 * opacity, not as RGBA; sizes are bounded; and a unit is joined from its packets by SubpictureAssembler.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/** A palette entry as an overlay plane takes it: Y, Cr, Cb and T (opacity, 0 to 255). @internal */
export interface HdSubpicturePaletteEntry {
  readonly y: number;
  readonly cr: number;
  readonly cb: number;
  readonly t: number;
}

/** One decoded `8bitRLC` subtitle. @internal */
export interface HdSubpicture {
  /** The bitmap's left and top edges on the picture, in pixels. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** From the unit's time stamp to its start, in microseconds. */
  readonly startUs: number;
  /** From the unit's time stamp to its stop; null when it shows until the next unit. */
  readonly stopUs: number | null;
  /** Shown whatever the subtitle display setting says. */
  readonly forced: boolean;
  /** One palette index per pixel, row by row. */
  readonly pixels: Uint8Array;
  /** The unit's 256 colours. */
  readonly palette: readonly HdSubpicturePaletteEntry[];
}

/** The largest bitmap decoded: a full HD picture. */
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1088;
/** The largest unit joined: several times a full-screen bitmap's worst case would be malformed. */
const MAX_UNIT_BYTES = 8 * 1024 * 1024;

/** A command sequence's date counts 1024/90000 s. */
const dateUs = (date: number): number => Math.round((date * 1024 * 1_000_000) / 90_000);

const u16 = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!;
const u32 = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

/** Decodes one field's rows into every second row of `pixels`; false when the data runs out or a run is too long. */
function decodeField(pixels: Uint8Array, width: number, rows: number, firstRow: number, buf: Uint8Array, start: number): boolean {
  if (start >= buf.length || rows <= 0) return rows <= 0;
  const bitEnd = buf.length * 8;
  let bit = start * 8;
  const read = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++, bit++) value = (value << 1) | (bit < bitEnd ? (buf[bit >> 3]! >> (7 - (bit & 7))) & 1 : 0);
    return value;
  };
  let x = 0;
  let row = 0;
  for (;;) {
    if (bit > bitEnd) return false;
    const hasRun = read(1);
    const color = read(read(1) ? 8 : 2);
    let length = 1;
    if (hasRun) {
      if (read(1)) {
        length = read(7);
        length = length === 0 ? width - x : length + 9;
      } else length = read(3) + 2;
    }
    if (length > width - x) return false;
    const at = (firstRow + row * 2) * width + x;
    pixels.fill(color, at, at + length);
    x += length;
    if (x >= width) {
      if (++row >= rows) return bit <= bitEnd;
      x = 0;
      bit = (bit + 7) & ~7;
    }
  }
}

/**
 * Decodes one whole subtitle unit (as `SubpictureAssembler` returns it). Null for a unit that is not an `8bitRLC`
 * one, is cut short, has no bitmap or palette, or names a rectangle larger than the picture; it never throws.
 * @internal
 */
export function decodeSubpicture(buf: Uint8Array): HdSubpicture | null {
  if (buf.length < 10 || u16(buf, 0) !== 0) return null;
  let commandAt = u32(buf, 6);
  let palette: Uint8Array | null = null;
  let alpha: Uint8Array | null = null;
  let rect: { x1: number; y1: number; x2: number; y2: number } | null = null;
  let offsets: [number, number] | null = null;
  let startUs = 0;
  let stopUs: number | null = null;
  let forced = false;

  while (commandAt > 0 && commandAt < buf.length - 6) {
    const date = u16(buf, commandAt);
    const next = u32(buf, commandAt + 2);
    let at = commandAt + 6;
    sequence: while (at < buf.length) {
      const command = buf[at++]!;
      switch (command) {
        case 0x00:
          forced = true;
          break;
        case 0x01:
          startUs = dateUs(date);
          break;
        case 0x02:
          stopUs = dateUs(date);
          break;
        case 0x03:
        case 0x04:
          at += 2; // the DVD colour map and contrast: not used by an 8-bit bitmap
          break;
        case 0x85:
          if (buf.length - at < 6) return null;
          rect = {
            x1: (buf[at]! << 4) | (buf[at + 1]! >> 4),
            x2: ((buf[at + 1]! & 0x0f) << 8) | buf[at + 2]!,
            y1: (buf[at + 3]! << 4) | (buf[at + 4]! >> 4),
            y2: ((buf[at + 4]! & 0x0f) << 8) | buf[at + 5]!,
          };
          at += 6;
          break;
        case 0x86:
          if (buf.length - at < 8) return null;
          offsets = [u32(buf, at), u32(buf, at + 4)];
          at += 8;
          break;
        case 0x83:
          if (buf.length - at < 768) return null;
          palette = buf.subarray(at, at + 768);
          at += 768;
          break;
        case 0x84:
          if (buf.length - at < 256) return null;
          alpha = buf.subarray(at, at + 256);
          at += 256;
          break;
        default:
          // 0xFF ends the sequence; so does a command this decoder does not know (the DVD's 0x05 and 0x06 included).
          break sequence;
      }
    }
    if (next <= commandAt) break;
    commandAt = next;
  }

  if (!rect || !offsets || !palette || !alpha) return null;
  const width = rect.x2 - rect.x1 + 1;
  const height = rect.y2 - rect.y1 + 1;
  if (width <= 0 || height <= 0 || width > MAX_WIDTH || height > MAX_HEIGHT) return null;
  if (offsets[0] >= buf.length || offsets[1] >= buf.length) return null;
  const pixels = new Uint8Array(width * height);
  if (!decodeField(pixels, width, (height + 1) >> 1, 0, buf, offsets[0])) return null;
  if (!decodeField(pixels, width, height >> 1, 1, buf, offsets[1])) return null;
  const entries: HdSubpicturePaletteEntry[] = [];
  // The palette is Y, Cr, Cb per entry; the stored contrast is the inverse of opacity.
  for (let i = 0; i < 256; i++) entries.push({ y: palette[i * 3]!, cr: palette[i * 3 + 1]!, cb: palette[i * 3 + 2]!, t: 0xff - alpha[i]! });
  return { x: rect.x1, y: rect.y1, width, height, startUs, stopUs, forced, pixels, palette: entries };
}

/**
 * Joins the packets of one subtitle stream into whole units. A unit starts at a packet with a time stamp and its
 * first bytes give its size; pieces of a unit whose start was not read, a unit cut short by the next one's start,
 * and a unit that is not `8bitRLC` are dropped.
 * @internal
 */
export class SubpictureAssembler {
  private parts: Uint8Array[] = [];
  private size = 0;
  private want = 0;
  private pts = 0;
  private open = false;

  /** Adds one packet's bytes (the sub-id removed); returns the unit this completes, with its time stamp. */
  push(data: Uint8Array, pts: number | null): { unit: Uint8Array; pts: number } | null {
    if (pts !== null) {
      this.parts = [];
      this.size = 0;
      this.want = 0;
      this.pts = pts;
      this.open = true;
    }
    if (!this.open) return null;
    this.parts.push(data.slice());
    this.size += data.length;
    if (this.want === 0 && this.size >= 6) {
      const head = this.join().subarray(0, 6);
      this.want = u16(head, 0) === 0 ? u32(head, 2) : 0;
      if (this.want < 10 || this.want > MAX_UNIT_BYTES) {
        this.reset();
        return null;
      }
    }
    if (this.want === 0 || this.size < this.want) return null;
    const unit = this.join().subarray(0, this.want);
    const out = { unit, pts: this.pts };
    this.reset();
    return out;
  }

  /** Forgets the unit in progress (a seek). */
  reset(): void {
    this.parts = [];
    this.size = 0;
    this.want = 0;
    this.open = false;
  }

  private join(): Uint8Array {
    if (this.parts.length === 1) return this.parts[0]!;
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    this.parts = [out];
    return out;
  }
}
