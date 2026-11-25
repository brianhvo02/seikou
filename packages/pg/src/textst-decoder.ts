/*
 * Ported from libbluray src/libbluray/decoders/textst_decode.c and the TextST parts of graphics_processor.c
 * Copyright (C) 2013  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { ByteReader, ParseError } from '@seikou/bdmv/byte-reader';
import { EMPTY_PALETTE_ENTRY, SegmentType, type PgPaletteEntry } from './segments';
import type {
  TextStData, TextStDialog, TextStDialogRegion, TextStDialogStyle, TextStPaletteUpdateEntry, TextStRect,
  TextStRegionStyle, TextStUserStyle,
} from './textst';

const DATA_STRING = 1;
const DATA_FONT_ID = 2;
const DATA_FONT_STYLE = 3;
const DATA_FONT_SIZE = 4;
const DATA_FONT_COLOR = 5;
const DATA_NEWLINE = 0x0a;
const DATA_RESET_STYLE = 0x0b;

/** `_decode_int8`: a sign bit, then 7 bits of magnitude. */
function decodeInt8(r: ByteReader): number {
  const sign = r.bits(1);
  const val = r.bits(7);
  return sign && val ? -val : val;
}

/** `_decode_int16`: a sign bit, then 15 bits of magnitude. */
function decodeInt16(r: ByteReader): number {
  const sign = r.bits(1);
  const val = r.bits(15);
  return sign && val ? -val : val;
}

/** `_decode_pts`: a 33-bit time. */
function decodePts(r: ByteReader): number {
  return r.bits(1) * 2 ** 32 + r.bits(32);
}

function decodeRect(r: ByteReader): TextStRect {
  return { xpos: r.u16(), ypos: r.u16(), width: r.u16(), height: r.u16() };
}

function decodeFontStyle(r: ByteReader): { bold: boolean; italic: boolean; outlineBorder: boolean } {
  const s = r.u8();
  return { bold: !!(s & 1), italic: !!(s & 2), outlineBorder: !!(s & 4) };
}

function decodeRegionStyle(r: ByteReader): TextStRegionStyle {
  const regionStyleId = r.u8();
  const region = decodeRect(r); // _decode_region_info
  const backgroundColor = r.u8();
  r.skip(1);
  const textBox = decodeRect(r);
  const textFlow = r.u8();
  const textHalign = r.u8();
  const textValign = r.u8();
  const lineSpace = r.u8();
  const fontIdRef = r.u8();
  const { bold, italic, outlineBorder } = decodeFontStyle(r);
  return {
    regionStyleId, region, backgroundColor, textBox, textFlow, textHalign, textValign, lineSpace, fontIdRef,
    bold, italic, outlineBorder, fontSize: r.u8(), fontColor: r.u8(), outlineColor: r.u8(), outlineThickness: r.u8(),
  };
}

function decodeUserStyle(r: ByteReader): TextStUserStyle {
  return {
    userStyleId: r.u8(),
    regionHposDelta: decodeInt16(r),
    regionVposDelta: decodeInt16(r),
    textBoxHposDelta: decodeInt16(r),
    textBoxVposDelta: decodeInt16(r),
    textBoxWidthDelta: decodeInt16(r),
    textBoxHeightDelta: decodeInt16(r),
    fontSizeDelta: decodeInt8(r),
    lineSpaceDelta: decodeInt8(r),
  };
}

function decodeDialogRegion(r: ByteReader): TextStDialogRegion {
  const continuousPresent = r.flag();
  const forcedOn = r.flag();
  r.skipBits(6);
  const regionStyleIdRef = r.u8();
  const dataLength = r.u16();
  const elems: TextStData[] = [];
  let lineCount = 1;
  let bytesRead = 0;
  while (bytesRead < dataLength) {
    const code = r.u8();
    bytesRead++;
    if (code !== 0x1b) continue; // missing escape: this byte is skipped
    const type = r.u8();
    const length = r.u8();
    bytesRead += 2 + length;
    switch (type) {
      case DATA_STRING: elems.push({ type: 'string', bytes: r.take(length).slice() }); break;
      case DATA_FONT_ID: elems.push({ type: 'fontId', fontIdRef: r.u8() }); break;
      case DATA_FONT_STYLE: {
        const s = decodeFontStyle(r);
        elems.push({ type: 'fontStyle', ...s, outlineColor: r.u8(), outlineThickness: r.u8() });
        break;
      }
      case DATA_FONT_SIZE: elems.push({ type: 'fontSize', fontSize: r.u8() }); break;
      case DATA_FONT_COLOR: elems.push({ type: 'fontColor', fontColor: r.u8() }); break;
      case DATA_NEWLINE: lineCount++; elems.push({ type: 'newline' }); break;
      case DATA_RESET_STYLE: elems.push({ type: 'resetStyle' }); break;
      default: r.skip(length); // unknown marker: skipped
    }
  }
  return { continuousPresent, forcedOn, regionStyleIdRef, elems, lineCount };
}

/** `_decode_palette`: the entries the segment lists, by id, and the same as libbluray holds them (256, unlisted zero). */
function decodePaletteEntries(r: ByteReader): { listed: TextStPaletteUpdateEntry[]; full: PgPaletteEntry[] } {
  const count = Math.floor(r.u16() / 5);
  const full = new Array<PgPaletteEntry>(256).fill(EMPTY_PALETTE_ENTRY);
  const listed: TextStPaletteUpdateEntry[] = [];
  for (let i = 0; i < count; i++) {
    const id = r.u8();
    const e = { y: r.u8(), cr: r.u8(), cb: r.u8(), t: r.u8() };
    full[id] = e;
    listed.push({ id, ...e });
  }
  return { listed, full };
}

/** `textst_decode_dialog_style`, then the dialog count `graphics_processor.c` reads after it. Throws `ParseError` on a bad segment. */
function decodeDialogStyle(r: ByteReader): TextStDialogStyle {
  const playerStyleFlag = r.flag();
  r.skipBits(15);
  const regionStyleCount = r.u8();
  const userStyleCount = r.u8();
  const regionStyles: TextStRegionStyle[] = [];
  for (let i = 0; i < regionStyleCount; i++) regionStyles.push(decodeRegionStyle(r));
  const userStyles: TextStUserStyle[] = [];
  for (let i = 0; i < userStyleCount; i++) userStyles.push(decodeUserStyle(r));
  const palette = decodePaletteEntries(r).full;
  if (r.remaining !== 2) throw new ParseError(`dialog style: ${r.remaining} bytes left, expected 2`);
  const totalDialog = r.u16();
  if (totalDialog < 1) throw new ParseError('dialog style: no dialog segments');
  return { playerStyleFlag, regionStyles, userStyles, palette, totalDialog };
}

/** `textst_decode_dialog_presentation`. Throws `ParseError` on a bad segment. */
function decodeDialogPresentation(r: ByteReader): TextStDialog {
  r.skipBits(7);
  const startPts = decodePts(r);
  r.skipBits(7);
  const endPts = decodePts(r);
  const paletteUpdateFlag = r.flag();
  r.skipBits(7);
  let paletteUpdate: TextStPaletteUpdateEntry[] | null = null;
  let paletteUpdateFull: PgPaletteEntry[] | null = null;
  if (paletteUpdateFlag) ({ listed: paletteUpdate, full: paletteUpdateFull } = decodePaletteEntries(r));
  const regionCount = r.u8();
  if (regionCount > 2) throw new ParseError(`too many regions (${regionCount})`);
  const regions: TextStDialogRegion[] = [];
  for (let i = 0; i < regionCount; i++) regions.push(decodeDialogRegion(r));
  return { startPts, endPts, paletteUpdate, paletteUpdateFull, regions };
}

/**
 * Decoder of a TextST (text subtitle) stream: libbluray's `textst_decode.c` with the TextST path of
 * `graphics_processor.c`. Feed it one PES payload (one segment: type, 16-bit length, body) per `push`. A dialog
 * style segment (0x81) replaces `style` and clears `dialogs`; each dialog presentation segment (0x82) adds to
 * `dialogs`, up to the style's `totalDialog`. A corrupt or unexpected segment is dropped and counted in `errors`.
 * @internal
 */
export class TextStDecoder {
  /** The current dialog style, or null before one has decoded. */
  style: TextStDialogStyle | null = null;
  /** The dialogs decoded since the current style. */
  dialogs: TextStDialog[] = [];
  /** The number of segments dropped so far (corrupt, too many regions, or out of order). */
  errors = 0;

  /** Decodes one segment's payload (type, length, body). */
  push(pesPayload: Uint8Array): void {
    if (pesPayload.length <= 2) return; // segment too short, skipping
    try {
      const r = new ByteReader(pesPayload);
      const type = r.u8();
      r.u16(); // length
      if (type === SegmentType.DIALOG_STYLE) {
        this.dialogs = [];
        this.style = null;
        this.style = decodeDialogStyle(r);
      } else if (type === SegmentType.DIALOG_PRESENTATION) {
        if (!this.style) throw new ParseError('dialog presentation before a style');
        if (this.dialogs.length >= this.style.totalDialog) throw new ParseError('unexpected dialog segment');
        this.dialogs.push(decodeDialogPresentation(r));
      }
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      this.errors++;
    }
  }

  /** Forgets the style and the dialogs; `errors` is kept. */
  reset(): void {
    this.style = null;
    this.dialogs = [];
  }
}
