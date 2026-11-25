/*
 * Ported from libbluray src/libbluray/decoders/graphics_controller.c (TextST: _render_textst, _render_textst_region,
 * _find_region_style, _textst_style_select, and the PG plane overlay operations they make)
 * Copyright (C) 2010-2013  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * Internal to @seikou/pg: not part of its public API; importable through the package's subpath for Seikou's own use.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { OverlayCmd } from './overlay-plane';
import type { PgRendererDeps } from './pg-renderer';
import { RleEncoder } from './rle-encode';
import type { PgPaletteEntry } from './segments';
import type { TextStDialog, TextStDialogStyle, TextStRegionStyle } from './textst';
import { textStRender, type TextStBitmap, type TextStGlyphs } from './textst-render';

/**
 * What `TextStRenderer` needs: the PG renderer's host (`displayFlag` is not read: libbluray draws TextST whatever
 * PSR2 says), the glyph source, and whether Seikou's additions to libbluray are on.
 * @internal
 */
export interface TextStRendererDeps extends PgRendererDeps {
  readonly glyphs: TextStGlyphs;
  readonly additions: boolean;
}

/**
 * _find_region_style: the region style with that id, or null.
 * @internal
 */
export function findRegionStyle(style: TextStDialogStyle, regionStyleId: number): TextStRegionStyle | null {
  for (const rs of style.regionStyles) if (rs.regionStyleId === regionStyleId) return rs;
  return null;
}

/**
 * The TextST half of libbluray's graphics controller: turns the decoded dialogs into PG plane overlay operations
 * at their start and end times, as `_render_textst` does on each GC_CTRL_PG_UPDATE.
 * @internal
 */
export class TextStRenderer {
  private pgOpen = false;
  private nextDialogIdx = 0;
  private style: TextStDialogStyle | null = null;
  private dialogs: readonly TextStDialog[] = [];
  private charCode = 1;
  private userStyle: number | null = null;

  constructor(private readonly deps: TextStRendererDeps) {}

  /** The PG overlay is open (pg_open). */
  get open(): boolean {
    return this.pgOpen;
  }

  /** The user style last selected (textst_user_style), or null; libbluray records it and draws without it. */
  get selectedUserStyle(): number | null {
    return this.userStyle;
  }

  /** The decoded stream (the TextST display set) and its character code (GC_CTRL_PG_CHARCODE). */
  setDialogs(style: TextStDialogStyle, dialogs: readonly TextStDialog[], charCode: number): void {
    this.style = style;
    this.dialogs = dialogs;
    this.charCode = charCode;
  }

  /**
   * _render_textst at the 90 kHz time `nowPts90k`: draws every dialog starting within the next second (skipping
   * ones that started over half a second ago, have ended, or only update the palette), with each one's clear
   * queued at its end. `wakeupPts` is the start of the first dialog left for later, or null.
   */
  update(nowPts90k: number): { wakeupPts: number | null } {
    const s = this.style;
    if (!s || this.dialogs.length === 0) return { wakeupPts: null }; // "no TextST decoded"
    if (this.deps.glyphs.fontCount() < 1) return { wakeupPts: null }; // "no TextST renderer (missing fonts ?)"

    const dialog = this.dialogs;
    const now = nowPts90k;

    for (let ii = this.nextDialogIdx; ii < dialog.length; ii++) {
      const d = dialog[ii]!;

      // next dialog too far in future ?
      if (now < 1 || d.startPts >= now + 90000) return { wakeupPts: d.startPts };

      this.nextDialogIdx = ii + 1;

      // too late ?
      if (d.startPts < now - 45000) continue; // start time passed
      if (d.endPts < now) continue; // hide time passed

      if (d.paletteUpdate) continue; // "Palette update not implemented"

      if (!d.regions.length) continue;

      // open PG overlay
      if (!this.pgOpen) {
        this.emit('init', -1, 0, 0, 1920, 1080);
        this.pgOpen = true;
      }

      // render all regions (continuous_present_flag and forced_on_flag: not implemented in libbluray)
      for (const region of d.regions) {
        const style = findRegionStyle(s, region.regionStyleIdRef);
        if (!style) continue; // "region style not found"

        const bmp: TextStBitmap = {
          mem: new Uint8Array(style.textBox.width * style.textBox.height).fill(style.backgroundColor),
          width: style.textBox.width,
          height: style.textBox.height,
          stride: style.textBox.width,
        };
        textStRender(this.deps.glyphs, bmp, style, region, { additions: this.deps.additions, charCode: this.charCode });
        this.renderRegion(d.startPts, style, bmp, s.palette);
      }

      // commit changes
      this.emit('flush', d.startPts);

      // push hide events
      for (const region of d.regions) {
        const style = findRegionStyle(s, region.regionStyleIdRef);
        if (!style) continue;
        this.emit('wipe', d.endPts, style.region.xpos, style.region.ypos, style.region.width, style.region.height);
      }
      this.emit('hide', 0);

      // commit changes
      this.emit('flush', d.endPts);
    }
    return { wakeupPts: null };
  }

  /** GC_CTRL_PG_RESET (_reset_pg): closes the overlay if open and starts again from the first dialog. */
  reset(): void {
    if (this.pgOpen) {
      this.emit('close', -1);
      this.pgOpen = false;
    }
    this.nextDialogIdx = 0;
  }

  /** GC_CTRL_STYLE_SELECT (_textst_style_select): records the user style; libbluray draws without it. */
  selectUserStyle(index: number | null): void {
    this.userStyle = index;
  }

  /** _render_textst_region: the region as one RLE image (background, the text box rows, background) drawn at its place. */
  private renderRegion(pts: number, style: TextStRegionStyle, bmp: TextStBitmap, palette: readonly PgPaletteEntry[]): void {
    const rle = new RleEncoder();
    const bg = style.backgroundColor;
    const region = style.region;
    const box = style.textBox;
    for (let y = 0, bmpY = 0; y < region.height; y++) {
      if (y < box.ypos || y >= box.ypos + box.height) {
        rle.addBite(bg, region.width);
      } else {
        rle.addBite(bg, box.xpos);
        rle.compressChunk(bmp.mem, bmp.stride * bmpY, bmp.width);
        bmpY++;
        rle.addBite(bg, region.width - box.width - box.xpos);
      }
      rle.addEol();
    }
    // _render_rle
    this.deps.onOverlay({
      cmd: 'draw', pts, x: region.xpos, y: region.ypos, w: region.width, h: region.height, palette, img: rle.get(), paletteUpdate: false,
    });
  }

  private emit(cmd: OverlayCmd, pts: number, x = 0, y = 0, w = 0, h = 0): void {
    this.deps.onOverlay({ cmd, pts, x, y, w, h });
  }
}
