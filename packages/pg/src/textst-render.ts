/*
 * Ported from libbluray src/libbluray/decoders/textst_render.c and textst_render.h
 * Copyright (C) 2013  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026. FreeType is reached through the injected TextStGlyphs, so this
 * package loads no WASM.
 *
 * Internal to @seikou/pg: not part of its public API; importable through the package's subpath for Seikou's own use.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { TextStData, TextStDialogRegion, TextStRegionStyle } from './textst';

/**
 * A loaded glyph slot as `_draw_string` reads it: `bitmap.width`, `.rows`, `.pitch`, `bitmap_left`, `bitmap_top`,
 * `metrics.horiAdvance >> 6` as `advanceX`, and the coverage bytes (`buffer[j * pitch + k]`).
 * @internal
 */
export interface TextStSlot {
  readonly width: number;
  readonly rows: number;
  readonly pitch: number;
  readonly left: number;
  readonly top: number;
  readonly advanceX: number;
  readonly buffer: Uint8Array;
}

/**
 * The FreeType calls libbluray's TextST renderer makes, on fonts numbered in the order they were added
 * (`textst_render_add_font`), so `@seikou/pg` needs no WASM; the engine backs it with its FreeType build.
 * @internal
 */
export interface TextStGlyphs {
  /** textst_render_add_font: FT_New_Memory_Face of the bytes; false when FreeType can't open them. */
  addFont(bytes: Uint8Array): boolean;
  /** The fonts added (font_count). */
  fontCount(): number;
  /** FT_Set_Char_Size(face, 0, size << 6, 0, 0). */
  setSize(font: number, size: number): void;
  /** face->style_flags: bit 0 italic, bit 1 bold. */
  styleFlags(font: number): number;
  /** FT_Load_Char with FT_LOAD_DEFAULT or FT_LOAD_RENDER; false when it fails. */
  loadChar(font: number, cp: number, flags: 'default' | 'render'): boolean;
  /** FT_GlyphSlot_Embolden on the loaded slot. */
  embolden(font: number): void;
  /** FT_GlyphSlot_Oblique on the loaded slot. */
  oblique(font: number): void;
  /** FT_Render_Glyph on the loaded slot; false on failure. */
  renderSlot(font: number): boolean;
  /** face->size->metrics.ascender >> 6 at the size last set. */
  ascender(font: number): number;
  /** The loaded slot's bitmap and metrics; null for a slot FreeType gives no bitmap format. */
  slot(font: number): TextStSlot | null;
  /** The loaded outline stroked outward by radiusPx and rendered (outlined text, an addition); null without an outline. */
  stroke(font: number, radiusPx: number): TextStSlot | null;
  /** textst_render_free: forgets every font. */
  reset(): void;
}

/**
 * `TEXTST_BITMAP` (8-bit palette indexes, no ARGB): `width` by `height` pixels, row `y` at `mem[y * stride]`.
 * @internal
 */
export interface TextStBitmap {
  readonly mem: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
}

/**
 * How `textStRender` runs: `additions` turns on what Seikou adds to libbluray (false in every libbluray
 * comparison): outlined text, italic drawn slanted, and strings decoded by the stream's character code.
 * `charCode` is that code (`textst_render_set_char_code`, `bd_char_code_e`; libbluray reads every string as UTF-8
 * whatever it says), and `onError` is told of each string the code's decoder rejects (with additions on).
 * @internal
 */
export interface TextStRenderOptions {
  readonly additions: boolean;
  readonly charCode: number;
  readonly onError?: () => void;
}

const HALIGN_LEFT = 1;
const HALIGN_CENTER = 2;
const HALIGN_RIGHT = 3;
const VALIGN_TOP = 1;
const VALIGN_MIDDLE = 2;
const VALIGN_BOTTOM = 3;
const STYLE_FLAG_ITALIC = 1;
const STYLE_FLAG_BOLD = 2;

/** The style fields `_render_line` changes with inline codes: a mutable `BD_TEXTST_REGION_STYLE`. */
type Style = { -readonly [K in keyof TextStRegionStyle]: TextStRegionStyle[K] };

/** C's int division (truncates toward zero). */
const idiv = (a: number, b: number): number => Math.trunc(a / b);

/** A byte of the string; C reads past the end into what follows, which never continues a UTF-8 sequence here. */
const at = (s: Uint8Array, i: number): number => s[i] ?? 0;

/** _utf8_char_size */
function utf8CharSize(s: Uint8Array, i: number): number {
  if ((at(s, i) & 0xe0) === 0xc0 && (at(s, i + 1) & 0xc0) === 0x80) return 2;
  if ((at(s, i) & 0xf0) === 0xe0 && (at(s, i + 1) & 0xc0) === 0x80 && (at(s, i + 2) & 0xc0) === 0x80) return 3;
  if ((at(s, i) & 0xf8) === 0xf0 && (at(s, i + 1) & 0xc0) === 0x80 && (at(s, i + 2) & 0xc0) === 0x80 && (at(s, i + 3) & 0xc0) === 0x80) {
    return 4;
  }
  return 1;
}

/** _utf8_char_get */
function utf8CharGet(s: Uint8Array, i: number, charSize: number): number {
  switch (charSize) {
    case 2: return ((at(s, i) & 0x1f) << 6) | (at(s, i + 1) & 0x3f);
    case 3: return ((at(s, i) & 0x0f) << 12) | ((at(s, i + 1) & 0x3f) << 6) | (at(s, i + 2) & 0x3f);
    case 4: return ((at(s, i) & 0x07) << 18) | ((at(s, i + 1) & 0x3f) << 12) | ((at(s, i + 2) & 0x3f) << 6) | (at(s, i + 3) & 0x3f);
    default: return at(s, i);
  }
}

/** Shared state of one textst_render call: the glyph source and the face _render_line selected. */
interface RenderState {
  readonly glyphs: TextStGlyphs;
  /** The current face (the FT_Face _render_line keeps), or null before one is chosen. */
  face: number | null;
  readonly opts: TextStRenderOptions;
}

/**
 * An addition to the port: the `TextDecoder` label of each `bd_char_code_e` other than UTF-8 (1), which stays on
 * libbluray's own decoder so its output is unchanged.
 */
const CHAR_CODE_LABELS: Readonly<Record<number, string>> = {
  2: 'utf-16be', 3: 'shift_jis', 4: 'euc-kr', 5: 'gb18030', 6: 'gbk', 7: 'big5',
};

/** The string's code points as _draw_string reads them: libbluray's UTF-8 decoding. */
function utf8CodePoints(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (let ii = 0; ii < bytes.length; ii++) {
    const charSize = utf8CharSize(bytes, ii);
    out.push(utf8CharGet(bytes, ii, charSize));
    ii += charSize - 1;
  }
  return out;
}

/**
 * The string's code points: libbluray's UTF-8 decoding, or with additions on, the stream's character code through
 * `TextDecoder` (an addition to the port). Null when that decoder rejects the bytes.
 */
function codePoints(bytes: Uint8Array, opts: TextStRenderOptions): number[] | null {
  const label = opts.additions ? CHAR_CODE_LABELS[opts.charCode] : undefined;
  if (!label) return utf8CodePoints(bytes);
  try {
    const text = new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes);
    return Array.from(text, (ch) => ch.codePointAt(0)!);
  } catch {
    return null;
  }
}

/** BD_TEXTST_FONT_OUTLINE_THIN, MEDIUM and THICK as stroke radii in pixels (outlined text, an addition to the port). */
const OUTLINE_RADIUS: Readonly<Record<number, number>> = { 1: 1, 2: 2, 3: 3 };

/** Writes the slot's coverage at 0x80 and above in `color`, with the glyph's origin at (x, y) on the baseline. */
function blit(bmp: TextStBitmap, slot: TextStSlot, x: number, y: number, color: number): void {
  for (let jj = 0; jj < slot.rows; jj++) {
    for (let kk = 0; kk < slot.width; kk++) {
      const pixel = slot.buffer[jj * slot.pitch + kk] ?? 0;
      if (pixel & 0x80) {
        const xpos = x + slot.left + kk;
        const ypos = y - slot.top + jj;
        if (xpos >= 0 && xpos < bmp.width && ypos >= 0 && ypos < bmp.height) bmp.mem[xpos + ypos * bmp.stride] = color;
      }
    }
  }
}

/**
 * _draw_string: draws the string at (x, y) on the baseline when `bmp` is given (a dry run otherwise), tracking the
 * line's baseline in `baseline`. Returns the pen's x after the string (-1 for an empty string, as libbluray does).
 */
function drawString(
  st: RenderState, bytes: Uint8Array, bmp: TextStBitmap | null, x: number, y: number, style: Style,
  baseline: { pos: number } | null,
): number {
  const g = st.glyphs;
  const face = st.face!;
  const color = style.fontColor;
  const length = bytes.length;
  if (length <= 0) return -1;

  const chars = codePoints(bytes, st.opts);
  if (!chars) {
    // an addition to the port: the stream's decoder rejected the string, so it draws nothing
    if (bmp) st.opts.onError?.();
    return x;
  }

  const synthBold = style.bold && !(g.styleFlags(face) & STYLE_FLAG_BOLD);
  const synthItalic = style.italic && !(g.styleFlags(face) & STYLE_FLAG_ITALIC);
  // Additions to the port: an outlined style is stroked, and synthesised italic is slanted, on the outline before it
  // is rendered (libbluray obliques the rendered bitmap, which leaves it upright, and draws no outline).
  const radius = st.opts.additions && style.outlineBorder ? (OUTLINE_RADIUS[style.outlineThickness] ?? 0) : 0;
  const outlinePath = bmp !== null && st.opts.additions && (synthItalic || radius > 0);
  const flags = bmp && !outlinePath ? 'render' : 'default';
  // with an outline, every glyph's border is drawn before any fill, so no border covers a neighbour's fill
  const fills: { slot: TextStSlot; x: number }[] = [];

  for (const charCode of chars) {
    if (!g.loadChar(face, charCode, flags)) continue;

    if (synthBold) g.embolden(face);
    if (synthItalic) g.oblique(face);

    let slot: TextStSlot | null;
    if (outlinePath) {
      const border = radius > 0 ? g.stroke(face, radius) : null;
      if (border) blit(bmp!, border, x, y, style.outlineColor);
      if (!g.renderSlot(face)) continue;
      slot = g.slot(face);
      if (slot) fills.push({ slot, x });
    } else {
      slot = g.slot(face);
      if (bmp && slot) blit(bmp, slot, x, y, color);
    }

    // track max baseline when calculating line size
    if (baseline) baseline.pos = Math.max(baseline.pos, g.ascender(face) + 1);

    x += slot ? slot.advanceX : 0;
  }
  for (const fill of fills) blit(bmp!, fill.slot, fill.x, y, color);
  return x;
}

/** _update_face: selects the style's font (keeping the current face, or the first, for a bad id) and sets its size. */
function updateFace(st: RenderState, style: Style): void {
  if (style.fontIdRef >= st.glyphs.fontCount()) {
    // "textst_Render: incorrect font index"
    if (st.face === null) st.face = 0;
  } else {
    st.face = style.fontIdRef;
  }
  st.glyphs.setSize(st.face, style.fontSize);
}

/** Where _render_line is in the region's elements (libbluray's p_ptr and p_elem_count). */
interface Cursor { index: number }

/** _render_line: draws (or measures, without `bmp`) elements up to the next newline, returning the pen's x. */
function renderLine(
  st: RenderState, bmp: TextStBitmap | null, baseStyle: TextStRegionStyle, style: Style,
  elems: readonly TextStData[], cursor: Cursor, xpos: number, ypos: number, baseline: { pos: number } | null,
): number {
  st.face = null;
  updateFace(st, style);

  while (cursor.index < elems.length) {
    const elem = elems[cursor.index++]!;
    switch (elem.type) {
      case 'string':
        xpos = drawString(st, elem.bytes, bmp, xpos, ypos, style, baseline);
        break;
      case 'newline':
        return xpos;
      case 'fontId':
        style.fontIdRef = elem.fontIdRef;
        updateFace(st, style);
        break;
      case 'fontStyle':
        style.bold = elem.bold;
        style.italic = elem.italic;
        style.outlineBorder = elem.outlineBorder;
        style.outlineColor = elem.outlineColor;
        style.outlineThickness = elem.outlineThickness;
        // libbluray: "unsupported style: outline" (drawn with additions on, an addition to the port)
        break;
      case 'fontSize':
        style.fontSize = elem.fontSize;
        updateFace(st, style);
        break;
      case 'fontColor':
        style.fontColor = elem.fontColor;
        break;
      case 'resetStyle':
        Object.assign(style, baseStyle);
        updateFace(st, style);
        break;
    }
  }
  return xpos;
}

/**
 * textst_render: draws a dialog region's text into `bmp` (the text box, already filled with the background) with
 * the region style `baseStyle`. False where libbluray returns -1: no fonts loaded, so nothing is drawn. Text flows
 * other than left to right are drawn left to right, as libbluray does (it only logs them); outlined text is drawn
 * without an outline, as libbluray does, unless `opts.additions` is on.
 * @internal
 */
export function textStRender(
  glyphs: TextStGlyphs, bmp: TextStBitmap, baseStyle: TextStRegionStyle, region: TextStDialogRegion, opts: TextStRenderOptions,
): boolean {
  if (glyphs.fontCount() < 1) return false; // "no fonts loaded"
  // a text flow other than left to right (1): libbluray only logs "unsupported text flow type" and renders it left to right

  const st: RenderState = { glyphs, face: null, opts };
  const s: Style = { ...baseStyle }; // settings can be changed and reset with inline codes: a local copy
  const cursor: Cursor = { index: 0 };
  let xpos = 0;
  let ypos = 0;

  // apply vertical alignment
  switch (s.textValign) {
    case VALIGN_TOP:
      break;
    case VALIGN_BOTTOM:
      ypos = s.textBox.height - region.lineCount * s.lineSpace;
      break;
    case VALIGN_MIDDLE:
      ypos = idiv(s.textBox.height - region.lineCount * s.lineSpace, 2);
      break;
    default:
      break; // "unsupported vertical align"
  }

  for (let line = 0; line < region.lineCount; line++) {
    // dry run on a copy: line width and max ascender
    const styleTmp: Style = { ...s };
    const cursorTmp: Cursor = { index: cursor.index };
    const baseline = { pos: 0 };
    const lineWidth = renderLine(st, null, baseStyle, styleTmp, region.elems, cursorTmp, 0, 0, baseline);

    // adjust to baseline
    ypos += baseline.pos;

    // apply horizontal alignment
    xpos = 0;
    switch (s.textHalign) {
      case HALIGN_LEFT:
        break;
      case HALIGN_RIGHT:
        xpos = s.textBox.width - lineWidth - 1;
        break;
      case HALIGN_CENTER:
        xpos = idiv(s.textBox.width - lineWidth, 2) - 1;
        break;
      default:
        break; // "unsupported horizontal align"
    }

    renderLine(st, bmp, baseStyle, s, region.elems, cursor, xpos, ypos, null);

    ypos += s.lineSpace - baseline.pos;
  }
  return true;
}
