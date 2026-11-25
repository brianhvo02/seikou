/*
 * Original code for Seikou: the TextST renderer's glyph source (@seikou/pg's TextStGlyphs) on the engine's FreeType.
 *
 * Copyright (C) 2026  Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { TextStGlyphs, TextStSlot } from '@seikou/pg/textst-render';
import type { FreeType, FreeTypeGlyph } from './freetype';

function toSlot(g: FreeTypeGlyph): TextStSlot {
  // the shim copies the bitmap row by row, width bytes a row
  return { width: g.width, rows: g.rows, pitch: g.width, left: g.left, top: g.top, advanceX: g.advance, buffer: g.bitmap };
}

/**
 * TextStGlyphs on FreeType: fonts numbered in the order they were added, as libbluray's `textst_render_add_font`
 * numbers them, and freed by `reset`.
 * @internal
 */
export function createTextStGlyphs(ft: FreeType): TextStGlyphs {
  let faces: number[] = [];
  const face = (font: number): number => {
    const f = faces[font];
    if (f === undefined) throw new Error(`TextST: no font ${font}`);
    return f;
  };
  return {
    addFont(bytes) {
      try {
        faces.push(ft.newFace(bytes, 0));
        return true;
      } catch {
        return false; // "Unsupport font file format" / "Loading font failed"
      }
    },
    fontCount: () => faces.length,
    setSize: (font, size) => void ft.setSize(face(font), size),
    styleFlags: (font) => ft.styleFlags(face(font)),
    loadChar: (font, cp, flags) => ft.loadChar(face(font), cp, flags),
    embolden: (font) => ft.embolden(face(font)),
    oblique: (font) => ft.oblique(face(font)),
    renderSlot: (font) => ft.renderSlot(face(font)),
    ascender: (font) => ft.metrics(face(font)).ascent,
    slot(font) {
      const g = ft.slotGlyph(face(font));
      return g ? toSlot(g) : null;
    },
    stroke(font, radiusPx) {
      const g = ft.strokeSlot(face(font), radiusPx);
      return g ? toSlot(g) : null;
    },
    reset() {
      for (const f of faces) ft.free(f);
      faces = [];
    },
  };
}
