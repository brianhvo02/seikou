// SPDX-License-Identifier: LGPL-3.0-or-later
// HD DVD subtitles on an overlay plane: the selected subtitle stream's units decoded and shown at their times.
// Original code.
import { CODING_HDDVD_SUBPICTURE } from '@seikou/hddvd/model';
import { decodeSubpicture, type HdSubpicture } from '@seikou/hddvd/subpicture';
import { OverlayPlane, type RleElem } from '@seikou/pg';
import type { SubpictureControl } from './subtitles';

/** What `HdDvdSpuControl` needs from its host. */
export interface HdDvdSpuControlDeps {
  /** The subtitle display flag: while it is off only forced subtitles show. */
  displayFlag(): boolean;
}

/** A decoded unit placed on the title's time line. */
interface Shown {
  readonly picture: HdSubpicture;
  readonly img: readonly RleElem[];
  readonly ptsUs: number;
  readonly onUs: number;
  readonly offUs: number;
}

/** Decoded units kept: what a seek can show again without reading back to them. */
const KEPT = 64;

/**
 * HD DVD subtitles (`8bitRLC`) for one disc: follows the subtitle stream chosen (`setStream`), decodes its units as
 * they arrive and draws the one whose time the clock is in into a plane of the playlist's aperture (1920×1080 unless
 * told otherwise; BT.709, stretched over the video's display rectangle by the compositor), while the display flag is
 * on or the unit is forced. A unit shows from its time stamp plus its start delay to its stop delay, or until the
 * next unit starts. Decoded units are kept by their time (up to 64), so a subtitle on screen at a seek's target shows
 * again when it was decoded before. Runs on the engine worker.
 */
export class HdDvdSpuControl implements SubpictureControl {
  /** The stream table coding type of the streams this control shows. */
  readonly codingType = CODING_HDDVD_SUBPICTURE;
  private planeValue: OverlayPlane;
  private streamValue: number | null = null;
  private shown: Shown[] = [];
  private drawn: Shown | null = null;
  private dirty = false;
  private decodedCount = 0;
  private errorCount = 0;

  constructor(
    private readonly deps: HdDvdSpuControlDeps,
    size: { readonly width: number; readonly height: number } = { width: 1920, height: 1080 },
  ) {
    this.planeValue = HdDvdSpuControl.makePlane(size.width, size.height);
  }

  private static makePlane(width: number, height: number): OverlayPlane {
    return new OverlayPlane(width, height, { matrix: 'bt709', fitVideo: true });
  }

  /** The plane the subtitles are drawn into: unbuffered, BT.709, `fitVideo`. */
  get plane(): OverlayPlane {
    return this.planeValue;
  }

  /** The subtitle sub-stream (0x20 + n) followed, or null for none. */
  get stream(): number | null {
    return this.streamValue;
  }

  /** Units decoded since the stream was chosen (a unit read again after a seek counts once). */
  get decoded(): number {
    return this.decodedCount;
  }

  /** A subtitle is drawn on the plane now. */
  get showing(): boolean {
    return this.drawn !== null;
  }

  /** Units that didn't decode since the stream was chosen. */
  get errors(): number {
    return this.errorCount;
  }

  /** Follows another sub-stream (or none): what was decoded is forgotten and the plane clears. */
  setStream(substream: number | null): void {
    if (substream === this.streamValue) return;
    this.streamValue = substream;
    this.reset();
  }

  /** A plane of another size: the plane is replaced when its size differs, and what was decoded is forgotten. */
  resize(width: number, height: number): void {
    if (width === this.planeValue.width && height === this.planeValue.height) return;
    this.planeValue = HdDvdSpuControl.makePlane(width, height);
    this.reset();
  }

  /** Decodes a whole unit of the stream followed; one at the time of a unit already kept replaces it. */
  push(unit: { readonly data: Uint8Array; readonly ptsUs: number }): void {
    if (this.streamValue === null) return;
    const picture = decodeSubpicture(unit.data);
    if (!picture) {
      this.errorCount++;
      return;
    }
    const onUs = unit.ptsUs + picture.startUs;
    const offUs = picture.stopUs === null ? Infinity : unit.ptsUs + picture.stopUs;
    const entry: Shown = { picture, img: runs(picture), ptsUs: unit.ptsUs, onUs, offUs };
    const same = this.shown.findIndex((s) => s.ptsUs === unit.ptsUs);
    if (same >= 0) {
      if (this.drawn === this.shown[same]) {
        this.drawn = entry;
        this.dirty = true;
      }
      this.shown[same] = entry;
      return;
    }
    this.decodedCount++;
    this.shown.push(entry);
    this.shown.sort((a, b) => a.onUs - b.onUs);
    if (this.shown.length > KEPT) {
      const farthest = this.shown.reduce((a, b) => (Math.abs(b.onUs - unit.ptsUs) > Math.abs(a.onUs - unit.ptsUs) ? b : a));
      this.shown.splice(this.shown.indexOf(farthest), 1);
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
    const visible = current && (current.picture.forced || this.deps.displayFlag()) ? current : null;
    if (visible === this.drawn && !this.dirty) return;
    this.dirty = false;
    this.drawn = visible;
    this.draw();
  }

  /** A seek: the plane is drawn again at the next tick from the units kept, as the clock now says. */
  seek(): void {
    this.dirty = true;
  }

  /** Forgets every unit decoded and clears the plane (the stream changed, or another title opened). */
  reset(): void {
    this.shown = [];
    this.drawn = null;
    this.dirty = false;
    this.decodedCount = 0;
    this.errorCount = 0;
    this.draw();
  }

  /** Clears the plane and draws the unit chosen. */
  private draw(): void {
    const plane = this.planeValue;
    if (plane.hasContent) plane.apply({ cmd: 'clear', pts: -1, x: 0, y: 0, w: 0, h: 0 });
    const s = this.drawn;
    if (!s) return;
    const p = s.picture;
    // a bitmap reaching past the plane (a disc authored for a larger aperture than its playlist says) is not drawn
    if (p.x + p.width > plane.width || p.y + p.height > plane.height) return;
    plane.apply({ cmd: 'draw', pts: -1, x: p.x, y: p.y, w: p.width, h: p.height, palette: [...p.palette], img: [...s.img] });
  }
}

/** The bitmap as runs of one colour, a zero-length run ending each row, as the overlay plane takes them. */
function runs(picture: HdSubpicture): RleElem[] {
  const { width, height, pixels } = picture;
  const out: RleElem[] = [];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; ) {
      const color = pixels[row + x]!;
      let len = 1;
      while (x + len < width && pixels[row + x + len] === color) len++;
      out.push({ color, len });
      x += len;
    }
    out.push({ color: 0, len: 0 });
  }
  return out;
}
