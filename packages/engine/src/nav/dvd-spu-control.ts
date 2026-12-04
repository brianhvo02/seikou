// SPDX-License-Identifier: LGPL-3.0-or-later
// DVD subpictures on an overlay plane: the selected subpicture stream's units decoded and shown at their times.
// Original code.
import type { DvdClutEntry } from '@seikou/dvd/ifo/pgc';
import { CODING_DVD_SUBPICTURE } from '@seikou/dvd/model';
import { decodeSpu, type SpuDisplay } from '@seikou/dvd/spu/spu-decoder';
import { OverlayPlane, type Rect, type RleElem } from '@seikou/pg';
import { cropRle } from '@seikou/pg/rle';
import type { SubpictureControl } from './subtitles';

/** What `DvdSpuControl` needs from its host. */
export interface DvdSpuControlDeps {
  /** The subtitle display flag: while it is off only forced subpictures show. */
  displayFlag(): boolean;
  /** The 16-entry CLUT of the PGC playing at `ptsUs` (playlist time), or null when none is known. */
  clutAt(ptsUs: number): readonly DvdClutEntry[] | null;
}

/** A unit of the selected subpicture stream: the whole unit (its substream byte removed) and its PTS in playlist time. */
export interface DvdSpuUnit {
  /** The unit's bytes. */
  readonly data: Uint8Array;
  /** Its presentation time, in playlist microseconds. */
  readonly ptsUs: number;
}

/** A decoded unit placed on the playlist's time line. */
interface Shown {
  readonly display: SpuDisplay;
  readonly clut: readonly DvdClutEntry[];
  readonly ptsUs: number;
  readonly onUs: number;
  readonly offUs: number;
}

/** A menu button's highlight: its rectangle in plane pixels and the CLUT entry and contrast of each colour index. */
interface Highlight {
  readonly rect: Rect;
  readonly colors: readonly number[];
  readonly contrast: readonly number[];
}

/** Decoded units kept: what a seek can show again without reading back to them. */
const KEPT = 64;

/**
 * DVD subpictures for one disc: follows the subpicture stream chosen (`setStream`), decodes its units as they arrive
 * and draws the one whose time the clock is in into a 720×480 or 720×576 plane (BT.601, stretched over the video's
 * display rectangle by the compositor), while the display flag is on or the unit is forced. A unit shows from its PTS
 * plus its start delay to its stop delay, or until the next unit starts. Decoded units are kept by their time on the
 * playlist (up to 64), so after a seek, whose read starts at a VOBU past the unit of a subtitle already on screen, the
 * subtitle the clock lands in still shows when it was decoded before; one never decoded (a seek forward into a
 * subtitle not yet read) shows from its next unit. Runs on the engine worker.
 */
export class DvdSpuControl implements SubpictureControl {
  /** The stream table coding type of the streams this control shows. */
  readonly codingType = CODING_DVD_SUBPICTURE;
  private planeValue: OverlayPlane;
  private streamValue: number | null = null;
  private shown: Shown[] = [];
  private drawn: Shown | null = null;
  private highlightValue: Highlight | null = null;
  private dirty = false;
  private decodedCount = 0;
  private errorCount = 0;

  constructor(
    private readonly deps: DvdSpuControlDeps,
    size: { readonly width: number; readonly height: number } = { width: 720, height: 480 },
  ) {
    this.planeValue = DvdSpuControl.makePlane(size.width, size.height);
  }

  private static makePlane(width: number, height: number): OverlayPlane {
    return new OverlayPlane(width, height, { matrix: 'bt601', fitVideo: true });
  }

  /** The plane the subpictures are drawn into: unbuffered, BT.601, `fitVideo`. */
  get plane(): OverlayPlane {
    return this.planeValue;
  }

  /** The subpicture substream (0x20 + n) followed, or null for none. */
  get stream(): number | null {
    return this.streamValue;
  }

  /** Units decoded since the stream was chosen (a unit read again after a seek counts once). */
  get decoded(): number {
    return this.decodedCount;
  }

  /** A subpicture is drawn on the plane now. */
  get showing(): boolean {
    return this.drawn !== null;
  }

  /** Units that didn't decode since the stream was chosen. */
  get errors(): number {
    return this.errorCount;
  }

  /** Follows another substream (or none): what was decoded is forgotten and the plane clears. */
  setStream(substream: number | null): void {
    if (substream === this.streamValue) return;
    this.streamValue = substream;
    this.reset();
  }

  /**
   * A plane of another size (720×576 for PAL): the plane is replaced when its size differs, and what was decoded is
   * forgotten.
   */
  resize(width: number, height: number): void {
    if (width === this.planeValue.width && height === this.planeValue.height) return;
    this.planeValue = DvdSpuControl.makePlane(width, height);
    this.reset();
  }

  /** Decodes a unit of the stream followed; one at the time of a unit already kept replaces it. */
  push(unit: DvdSpuUnit): void {
    if (this.streamValue === null) return;
    const clut = this.deps.clutAt(unit.ptsUs);
    const display = clut ? decodeSpu(unit.data, clut) : null;
    if (!display || !clut) {
      this.errorCount++;
      return;
    }
    const onUs = unit.ptsUs + display.startUs;
    const offUs = display.stopUs === null ? Infinity : unit.ptsUs + display.stopUs;
    const entry: Shown = { display, clut, ptsUs: unit.ptsUs, onUs, offUs };
    const same = this.shown.findIndex((s) => s.ptsUs === unit.ptsUs);
    if (same >= 0) {
      if (this.drawn === this.shown[same]) this.dirty = true;
      this.shown[same] = entry;
      return;
    }
    this.decodedCount++;
    this.shown.push(entry);
    this.shown.sort((a, b) => a.onUs - b.onUs);
    if (this.shown.length > KEPT) {
      const oldest = this.shown.reduce((a, b) => (Math.abs(b.onUs - unit.ptsUs) > Math.abs(a.onUs - unit.ptsUs) ? b : a));
      this.shown.splice(this.shown.indexOf(oldest), 1);
    }
  }

  /** Draws the unit the clock is in (when the flag or the unit lets it show), or clears the plane when none shows. */
  tick(clockUs: number): void {
    let current: Shown | null = null;
    for (let i = 0; i < this.shown.length; i++) {
      const s = this.shown[i]!;
      if (s.onUs > clockUs) break;
      const nextOn = this.shown[i + 1]?.onUs ?? Infinity;
      current = clockUs < s.offUs && clockUs < nextOn ? s : null;
    }
    const visible = current && (current.display.forced || this.deps.displayFlag()) ? current : null;
    if (visible === this.drawn && !this.dirty) return;
    this.dirty = false;
    this.drawn = visible;
    this.draw();
  }

  /** A seek: the plane is drawn again at the next tick from the units kept, as the clock now says. */
  seek(): void {
    this.dirty = true;
  }

  /**
   * A menu button's highlight: the pixels of the shown unit inside `rect` (plane pixels) take, per colour index, the
   * CLUT entry `colors[i]` and contrast `contrast[i]` (0 to 15) in place of the unit's own; null takes it away.
   */
  highlight(rect: Rect | null, colors: readonly number[] = [], contrast: readonly number[] = []): void {
    this.highlightValue = rect ? { rect, colors: [...colors], contrast: [...contrast] } : null;
    this.draw();
  }

  /** Forgets every unit decoded and clears the plane (the stream changed, or the disc closed). */
  reset(): void {
    this.shown = [];
    this.drawn = null;
    this.dirty = false;
    this.decodedCount = 0;
    this.errorCount = 0;
    this.draw();
  }

  /** Clears the plane and draws the unit chosen, then its highlight. */
  private draw(): void {
    const plane = this.planeValue;
    if (plane.hasContent) plane.apply({ cmd: 'clear', pts: -1, x: 0, y: 0, w: 0, h: 0 });
    const s = this.drawn;
    if (!s) return;
    const d = s.display;
    plane.apply({ cmd: 'draw', pts: -1, x: d.x, y: d.y, w: d.width, h: d.height, palette: d.palette, img: d.img });
    const hl = this.highlightValue;
    if (!hl) return;
    const x0 = Math.max(d.x, hl.rect.x);
    const y0 = Math.max(d.y, hl.rect.y);
    const x1 = Math.min(d.x + d.width, hl.rect.x + hl.rect.w);
    const y1 = Math.min(d.y + d.height, hl.rect.y + hl.rect.h);
    if (x1 <= x0 || y1 <= y0) return;
    const palette = [0, 1, 2, 3].map((i) => {
      const e = s.clut[hl.colors[i] ?? d.colors[i]!];
      return { y: e?.y ?? 16, cr: e?.cr ?? 128, cb: e?.cb ?? 128, t: (hl.contrast[i] ?? d.contrast[i]!) * 17 };
    });
    const img = rowEndsOnly(cropRle(d.img, d.width, x0 - d.x, y0 - d.y, x1 - x0, y1 - y0), x1 - x0);
    plane.apply({ cmd: 'draw', pts: -1, x: x0, y: y0, w: x1 - x0, h: y1 - y0, palette, img });
  }
}

/**
 * A cropped image with zero-length runs only at the ends of its `width`-pixel rows: `cropRle` also emits one where a
 * run ends exactly on the crop's left edge, which a reader taking every zero-length run as a row end would misplace.
 */
function rowEndsOnly(img: readonly RleElem[], width: number): RleElem[] {
  const out: RleElem[] = [];
  let col = 0;
  for (const e of img) {
    if (e.len > 0) {
      out.push(e);
      col += e.len;
    } else if (col >= width) {
      out.push(e);
      col = 0;
    }
  }
  return out;
}
