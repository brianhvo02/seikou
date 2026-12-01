/*
 * Ported from FFmpeg's libavcodec/dvdsubdec.c (DVD subtitle decoding: decode_run_2bit, decode_rle and the control
 * sequence parsing of decode_dvd_subtitles), FFmpeg n9.0.2.
 * Copyright (c) 2005 Fabrice Bellard
 *
 * Ported to TypeScript and modified for Seikou, 2026: only the DVD-Video subpicture (2-bit run lengths, 16-bit
 * offsets) is decoded, with no palette guessing and no cropping to the drawn pixels; the image comes out as run-length
 * rows for an overlay plane, with both fields interleaved, and the palette from the disc's CLUT. A forced start
 * (command 0x00) also sets the start delay.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { DvdClutEntry } from '../ifo/pgc';

/** A run of `len` pixels of colour index `color` (0 to 3); a zero-length run ends a row. Shaped as `@seikou/pg`'s `RleElem`. @internal */
export interface SpuRun {
  /** Pixels in the run, or 0 at the end of a row. */
  readonly len: number;
  /** The colour index (0 to 3) into the display's palette. */
  readonly color: number;
}

/** A palette entry as an overlay plane takes it: Y, Cr, Cb and T (alpha, 0 to 255). @internal */
export interface SpuPaletteEntry {
  /** Luma. */
  readonly y: number;
  /** Red-difference chroma. */
  readonly cr: number;
  /** Blue-difference chroma. */
  readonly cb: number;
  /** Opacity, the contrast (0 to 15) times 17. */
  readonly t: number;
}

/** One decoded subpicture unit. @internal */
export interface SpuDisplay {
  /** The display area's left edge, in plane pixels. */
  readonly x: number;
  /** The display area's top edge, in plane pixels. */
  readonly y: number;
  /** The display area's width. */
  readonly width: number;
  /** The display area's height (both fields). */
  readonly height: number;
  /** From the unit's PTS to its start (STA_DSP or FSTA_DSP), in microseconds. */
  readonly startUs: number;
  /** From the unit's PTS to its stop (STP_DSP), in microseconds; null when it shows until the next unit. */
  readonly stopUs: number | null;
  /** The CLUT entry (0 to 15) of each of the four colour indices (SET_COLOR). */
  readonly colors: readonly number[];
  /** The contrast (0 transparent to 15 opaque) of each colour index (SET_CONTR). */
  readonly contrast: readonly number[];
  /** The four colour indices' palette entries: the CLUT entry each names, with its contrast as T. */
  readonly palette: readonly SpuPaletteEntry[];
  /** The image as run-length rows, top to bottom, each ended by a zero-length run: the two fields' lines interleaved. */
  readonly img: readonly SpuRun[];
  /** Shown whatever the subtitle display flag says (FSTA_DSP). */
  readonly forced: boolean;
}

/** Ticks of a control sequence's date (1024 at 90 kHz) to microseconds: FFmpeg's `(date << 10) / 90` ms. */
const dateToUs = (date: number): number => Math.round((date * 1024 * 1000) / 90);

const rb16 = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!;

/** Reads 4-bit nibbles from a byte offset: FFmpeg's GetBitContext as decode_run_2bit uses it. */
class NibbleReader {
  private pos: number;
  constructor(private readonly buf: Uint8Array, start: number) {
    this.pos = start * 2;
  }
  /** Nibbles read so far, counted from the buffer's start, in bits. */
  get bitPos(): number {
    return this.pos * 4;
  }
  get4(): number {
    const byte = this.buf[this.pos >> 1] ?? 0;
    const v = this.pos & 1 ? byte & 0x0f : byte >> 4;
    this.pos++;
    return v;
  }
  alignByte(): void {
    this.pos = (this.pos + 1) & ~1;
  }
}

/** decode_run_2bit: one run's length (Infinity to the end of the line) and colour. */
function decodeRun2bit(r: NibbleReader): { len: number; color: number } {
  let v = 0;
  for (let t = 1; v < t && t <= 0x40; t <<= 2) v = (v << 4) | r.get4();
  const color = v & 3;
  if (v < 4) return { len: Infinity, color }; // code for fill rest of line
  return { len: v >> 2, color };
}

/** decode_rle: `h` rows of `w` pixels from `start`, each row's runs followed by a zero-length run; null on bad data. */
function decodeRle(buf: Uint8Array, start: number, w: number, h: number): SpuRun[][] | null {
  if (start >= buf.length || w <= 0 || h <= 0) return null;
  const bitEnd = buf.length * 8;
  const r = new NibbleReader(buf, start);
  const rows: SpuRun[][] = [];
  let row: SpuRun[] = [];
  let x = 0;
  for (;;) {
    if (r.bitPos > bitEnd) return null;
    const run = decodeRun2bit(r);
    if (run.len !== Infinity && run.len > w - x) return null;
    const len = Math.min(run.len, w - x);
    if (len > 0) row.push({ len, color: run.color });
    x += len;
    if (x >= w) {
      rows.push(row);
      if (rows.length >= h) break;
      row = [];
      x = 0;
      r.alignByte();
    }
  }
  return rows;
}

/**
 * Decodes one whole DVD subpicture unit (its substream byte removed, as the program stream reader gives it), with
 * the PGC's 16-entry CLUT for its palette: decode_dvd_subtitles' control sequences (forced start, start and stop
 * dates, colours, contrast, display area, field offsets) and the two fields' run lengths. Null for a unit cut short,
 * one that sets no image, or bad data; null too for the 4-byte-offset HD form, which DVD-Video doesn't use.
 * @internal
 */
export function decodeSpu(buf: Uint8Array, clut: readonly DvdClutEntry[]): SpuDisplay | null {
  if (buf.length < 10) return null;
  if (rb16(buf, 0) === 0) return null; // HD subpicture with 4-byte offsets
  const offsetSize = 2;
  let cmdPos = rb16(buf, 2);
  if (cmdPos < 0 || cmdPos > buf.length - 2 - offsetSize) return null; // incomplete (FFmpeg waits for more)

  const colormap = [0, 0, 0, 0];
  const alpha = [0, 0, 0, 0];
  let startUs: number | null = null;
  let stopUs: number | null = null;
  let forced = false;
  let display: Omit<SpuDisplay, 'startUs' | 'stopUs' | 'forced'> | null = null;

  while (cmdPos > 0 && cmdPos < buf.length - 2 - offsetSize) {
    const date = rb16(buf, cmdPos);
    const nextCmdPos = rb16(buf, cmdPos + 2);
    let pos = cmdPos + 2 + offsetSize;
    let offset1 = -1;
    let offset2 = -1;
    let x1 = 0;
    let y1 = 0;
    let x2 = 0;
    let y2 = 0;
    parse: while (pos < buf.length) {
      const cmd = buf[pos++]!;
      switch (cmd) {
        case 0x00: // menu subpicture: forced start
          forced = true;
          startUs ??= dateToUs(date);
          break;
        case 0x01: // set start date
          startUs = dateToUs(date);
          break;
        case 0x02: // set end date
          stopUs = dateToUs(date);
          break;
        case 0x03: // set colormap
          if (buf.length - pos < 2) return null;
          colormap[3] = buf[pos]! >> 4;
          colormap[2] = buf[pos]! & 0x0f;
          colormap[1] = buf[pos + 1]! >> 4;
          colormap[0] = buf[pos + 1]! & 0x0f;
          pos += 2;
          break;
        case 0x04: // set alpha
          if (buf.length - pos < 2) return null;
          alpha[3] = buf[pos]! >> 4;
          alpha[2] = buf[pos]! & 0x0f;
          alpha[1] = buf[pos + 1]! >> 4;
          alpha[0] = buf[pos + 1]! & 0x0f;
          pos += 2;
          break;
        case 0x05:
          if (buf.length - pos < 6) return null;
          x1 = (buf[pos]! << 4) | (buf[pos + 1]! >> 4);
          x2 = ((buf[pos + 1]! & 0x0f) << 8) | buf[pos + 2]!;
          y1 = (buf[pos + 3]! << 4) | (buf[pos + 4]! >> 4);
          y2 = ((buf[pos + 4]! & 0x0f) << 8) | buf[pos + 5]!;
          pos += 6;
          break;
        case 0x06:
          if (buf.length - pos < 4) return null;
          offset1 = rb16(buf, pos);
          offset2 = rb16(buf, pos + 2);
          pos += 4;
          break;
        case 0xff:
          break parse;
        default: // unrecognised subpicture command (CHG_COLCON among them): the rest of the sequence is skipped
          break parse;
      }
    }
    if (offset1 >= buf.length || offset2 >= buf.length) return null;
    if (offset1 >= 0 && offset2 >= 0) {
      const w = Math.max(0, x2 - x1 + 1);
      const h = Math.max(0, y2 - y1 + 1);
      if (w > 0 && h > 1) {
        const top = decodeRle(buf, offset1, w, (h + 1) >> 1);
        const bottom = decodeRle(buf, offset2, w, h >> 1);
        if (!top || !bottom) return null;
        const img: SpuRun[] = [];
        for (let line = 0; line < h; line++) {
          img.push(...(line & 1 ? bottom[line >> 1]! : top[line >> 1]!), { len: 0, color: 0 });
        }
        const palette = colormap.map((c, i): SpuPaletteEntry => {
          const e = clut[c];
          return { y: e?.y ?? 0, cr: e?.cr ?? 128, cb: e?.cb ?? 128, t: alpha[i]! * 17 };
        });
        display = { x: x1, y: y1, width: w, height: h, colors: [...colormap], contrast: [...alpha], palette, img };
      }
    }
    if (nextCmdPos < cmdPos) break; // invalid command offset
    if (nextCmdPos === cmdPos) break;
    cmdPos = nextCmdPos;
  }
  if (!display) return null;
  return { ...display, startUs: startUs ?? 0, stopUs, forced };
}
