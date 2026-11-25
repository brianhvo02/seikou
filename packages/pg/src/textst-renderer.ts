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
import type { TextStDialog, TextStDialogStyle, TextStRect, TextStRegionStyle, TextStUserStyle } from './textst';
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
 * Which dialogs `TextStRenderer.update` may draw (an addition to the port; libbluray passes none): starts from
 * `from` (inclusive) to `to` (exclusive), in 90 kHz clip time, and `late` to draw a dialog that started more than
 * half a second ago but has not ended.
 * @internal
 */
export interface TextStWindow {
  readonly from?: number;
  readonly to?: number;
  readonly late?: boolean;
}

/**
 * _find_region_style: the region style with that id, or null.
 * @internal
 */
export function findRegionStyle(style: TextStDialogStyle, regionStyleId: number): TextStRegionStyle | null {
  for (const rs of style.regionStyles) if (rs.regionStyleId === regionStyleId) return rs;
  return null;
}

const PLANE_WIDTH = 1920;
const PLANE_HEIGHT = 1080;

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), Math.max(lo, hi));

/**
 * The region style with a user style's deltas added (an addition to the port; libbluray records the choice and
 * draws without it): the region moved within the 1920×1080 plane, the text box moved and resized within the region,
 * the font size kept within 1 to 255 and the line space at 0 or more.
 * @internal
 */
export function applyUserStyle(rs: TextStRegionStyle, us: TextStUserStyle): TextStRegionStyle {
  const r = rs.region;
  const region: TextStRect = {
    xpos: clamp(r.xpos + us.regionHposDelta, 0, PLANE_WIDTH - r.width),
    ypos: clamp(r.ypos + us.regionVposDelta, 0, PLANE_HEIGHT - r.height),
    width: r.width,
    height: r.height,
  };
  const b = rs.textBox;
  const width = clamp(b.width + us.textBoxWidthDelta, 0, r.width);
  const height = clamp(b.height + us.textBoxHeightDelta, 0, r.height);
  const textBox: TextStRect = {
    xpos: clamp(b.xpos + us.textBoxHposDelta, 0, r.width - width),
    ypos: clamp(b.ypos + us.textBoxVposDelta, 0, r.height - height),
    width,
    height,
  };
  return {
    ...rs, region, textBox,
    fontSize: clamp(rs.fontSize + us.fontSizeDelta, 1, 255),
    lineSpace: Math.max(0, rs.lineSpace + us.lineSpaceDelta),
  };
}

/** The dialog style's palette with a dialog's palette update applied (an addition to the port): listed entries replace the style's, the rest keep them. */
function updatedPalette(palette: readonly PgPaletteEntry[], update: TextStDialog['paletteUpdate']): readonly PgPaletteEntry[] {
  if (!update || update.length === 0) return palette;
  const out = palette.slice();
  for (const { id, y, cr, cb, t } of update) out[id] = { y, cr, cb, t };
  return out;
}

const sameRect = (a: TextStRect, b: TextStRect): boolean =>
  a.xpos === b.xpos && a.ypos === b.ypos && a.width === b.width && a.height === b.height;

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
  private decodeErrors = 0;
  /**
   * Regions a dialog left on the plane for the continuous dialog that starts at its end (an addition to the port):
   * their rectangles and the end time they were not cleared at.
   */
  private kept: { rects: TextStRect[]; pts: number } | null = null;

  constructor(private readonly deps: TextStRendererDeps) {}

  /** The PG overlay is open (pg_open). */
  get open(): boolean {
    return this.pgOpen;
  }

  /**
   * The user style last selected (textst_user_style), or null; libbluray records it and draws without it, and with
   * additions on it is drawn with from the next dialog.
   */
  get selectedUserStyle(): number | null {
    return this.userStyle;
  }

  /** Strings the stream's character code could not decode (with additions on), since the renderer was made. */
  get errors(): number {
    return this.decodeErrors;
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
   *
   * `window` is an addition to the port for the engine, which presents TextST against a play item's clock (libbluray
   * calls it with none): a dialog starting before `from` is passed over, one starting at or after `to` is left for
   * later (a dialog is due only while its start lies in the play item's IN to OUT), and with `late` the "too late"
   * rule is lifted, so after a seek the dialog on screen at `nowPts90k` is drawn at once.
   */
  update(nowPts90k: number, window: TextStWindow = {}): { wakeupPts: number | null } {
    const s = this.style;
    if (!s || this.dialogs.length === 0) return { wakeupPts: null }; // "no TextST decoded"
    if (this.deps.glyphs.fontCount() < 1) return { wakeupPts: null }; // "no TextST renderer (missing fonts ?)"

    const dialog = this.dialogs;
    const now = nowPts90k;

    const additions = this.deps.additions;
    for (let ii = this.nextDialogIdx; ii < dialog.length; ii++) {
      const d = dialog[ii]!;

      // next dialog too far in future ?
      if (now < 1 || d.startPts >= now + 90000) return { wakeupPts: d.startPts };
      // not in this play item yet (an addition: the window)
      if (window.to !== undefined && d.startPts >= window.to) return { wakeupPts: d.startPts };

      this.nextDialogIdx = ii + 1;

      // before this play item (an addition: the window)
      if (window.from !== undefined && d.startPts < window.from) { this.releaseKept(); continue; }

      // too late ? (lifted by the window's `late`, an addition)
      if (!window.late && d.startPts < now - 45000) { this.releaseKept(); continue; } // start time passed
      if (d.endPts < now) { this.releaseKept(); continue; } // hide time passed

      // "Palette update not implemented" in libbluray; with additions on, drawn with the updated palette
      if (d.paletteUpdate && !additions) continue;

      if (!d.regions.length) { this.releaseKept(); continue; }

      // open PG overlay
      if (!this.pgOpen) {
        this.emit('init', -1, 0, 0, 1920, 1080);
        this.pgOpen = true;
      }

      const palette = additions ? updatedPalette(s.palette, d.paletteUpdate) : s.palette;
      const styles = d.regions.map((region) => this.regionStyle(s, region.regionStyleIdRef));

      // a region kept from the dialog before that this one doesn't draw over is cleared now (an addition)
      if (this.kept) {
        for (const rect of this.kept.rects) {
          if (!styles.some((st) => st && sameRect(st.region, rect))) this.emit('wipe', d.startPts, rect.xpos, rect.ypos, rect.width, rect.height);
        }
        this.kept = null;
      }

      // render all regions (continuous_present_flag and forced_on_flag: not implemented in libbluray)
      d.regions.forEach((region, i) => {
        const style = styles[i];
        if (!style) return; // "region style not found"

        const bmp: TextStBitmap = {
          mem: new Uint8Array(style.textBox.width * style.textBox.height).fill(style.backgroundColor),
          width: style.textBox.width,
          height: style.textBox.height,
          stride: style.textBox.width,
        };
        textStRender(this.deps.glyphs, bmp, style, region, {
          additions, charCode: this.charCode, onError: () => this.decodeErrors++,
        });
        this.renderRegion(d.startPts, style, bmp, palette);
      });

      // commit changes
      this.emit('flush', d.startPts);

      // Continuous dialogs, an addition: a region the next dialog continues (it starts exactly at this end, and its
      // region of the same style has continuous_present_flag) is not cleared; the next dialog draws over it.
      const next = additions ? dialog[ii + 1] : undefined;
      const continued = (regionStyleIdRef: number): boolean =>
        !!next && next.startPts === d.endPts
        && next.regions.some((r) => r.continuousPresent && r.regionStyleIdRef === regionStyleIdRef);

      // push hide events
      const kept: TextStRect[] = [];
      let wiped = 0;
      d.regions.forEach((region, i) => {
        const style = styles[i];
        if (!style) return;
        if (continued(region.regionStyleIdRef)) {
          kept.push(style.region);
          return;
        }
        this.emit('wipe', d.endPts, style.region.xpos, style.region.ypos, style.region.width, style.region.height);
        wiped++;
      });
      if (kept.length) {
        this.kept = { rects: kept, pts: d.endPts };
        if (wiped) this.emit('flush', d.endPts); // the plane is not empty: no hide
        continue;
      }
      this.emit('hide', 0);

      // commit changes
      this.emit('flush', d.endPts);
    }
    return { wakeupPts: null };
  }

  /**
   * GC_CTRL_PG_RESET (_reset_pg): closes the overlay if open and starts again from the first dialog. With
   * `keepNext` (an addition, for a play item change in the engine) the overlay closes but the next dialog stays.
   */
  reset(keepNext = false): void {
    if (this.pgOpen) {
      this.emit('close', -1);
      this.pgOpen = false;
    }
    if (!keepNext) this.nextDialogIdx = 0;
    this.kept = null;
  }

  /**
   * GC_CTRL_STYLE_SELECT (_textst_style_select): records the user style (an index into the dialog style's user
   * styles, or null for the disc's own); libbluray draws without it, and with additions on the next dialog drawn
   * uses it.
   */
  selectUserStyle(index: number | null): void {
    this.userStyle = index;
  }

  /** _find_region_style, with the selected user style's deltas added when additions are on. */
  private regionStyle(s: TextStDialogStyle, regionStyleId: number): TextStRegionStyle | null {
    const style = findRegionStyle(s, regionStyleId);
    if (!style || !this.deps.additions || this.userStyle === null) return style;
    const us = s.userStyles[this.userStyle];
    return us ? applyUserStyle(style, us) : style;
  }

  /** A continued region whose next dialog will not be drawn after all is cleared at the end it was kept past (an addition). */
  private releaseKept(): void {
    const kept = this.kept;
    if (!kept) return;
    this.kept = null;
    for (const rect of kept.rects) this.emit('wipe', kept.pts, rect.xpos, rect.ypos, rect.width, rect.height);
    this.emit('hide', 0);
    this.emit('flush', kept.pts);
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
