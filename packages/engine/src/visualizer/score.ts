// SPDX-License-Identifier: LGPL-3.0-or-later
import { BANDS, type VisualFrame } from './analysis';
import { BACKGROUND, background, ice, laser, ramp } from './palette';

/** Seconds of sound shown from the now line to the left edge. */
export const HISTORY_SECONDS_SHOWN = 12;
/** Where what sounds now is written, as a share of the width. */
const NOW = 0.86;
/** The pitch axis's top and bottom, as shares of the height (C7 at the top, C2 at the bottom). */
const TOP = 0.08;
const BOTTOM = 0.92;
/** A band's strength (after its gain) under which no streak is written. */
const FAINT = 0.03;
/** Seconds between two draws past which the history starts afresh: one result is never smeared over a gap. */
const GAP_S = 0.5;

interface History {
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
}

/**
 * Score: pitch on the vertical axis and time on the horizontal. What sounds now is written as streaks at a bright line
 * at 86 % of the width and drifts left, twelve seconds from there to the left edge, so a melody draws its shape; faint
 * lines mark the octaves from C2 to C7, and the now line glows with the level.
 *
 * The streaks are kept on a history canvas of their own (from `createCanvas`), the width of the part left of the now
 * line; `step` 1 or more keeps it at half that width, stretched over the same place. It moves by the time given
 * (`timeS`), not by the number of draws: while the time holds (paused) the picture does. After more than half a
 * second without a draw (a hidden page, a stall) it starts afresh rather than smear one result over the gap. The
 * on-screen context's state is left as it was found.
 */
export class ScoreView {
  private history: History | null = null;
  /** The time of the last draw, in seconds; null after `clear` (the next draw only sets it). */
  private lastS: number | null = null;
  /** History pixels moved but not yet whole. */
  private carry = 0;
  /** Something was written since the history was last emptied. */
  private ink = false;

  constructor(private readonly createCanvas: (width: number, height: number) => OffscreenCanvas) {}

  /** Draws the picture for `timeS` (the playlist time, in seconds) from `frame` (null: silence) on `ctx`. */
  draw(ctx: OffscreenCanvasRenderingContext2D, width: number, height: number, frame: VisualFrame | null, timeS: number, step: number): void {
    const nowX = Math.round(width * NOW);
    const top = height * TOP;
    const bottom = height * BOTTOM;
    const h = this.historyFor(Math.max(1, Math.round(nowX * (step >= 1 ? 0.5 : 1))), Math.max(1, Math.round(height)));
    const hw = h?.canvas.width ?? 0;
    if (h && this.lastS !== null && timeS - this.lastS > GAP_S) {
      this.clear();
    } else if (h && this.lastS !== null && timeS > this.lastS) {
      this.carry += ((timeS - this.lastS) * hw) / HISTORY_SECONDS_SHOWN;
      const dx = Math.min(hw, Math.floor(this.carry));
      if (dx > 0) {
        this.carry -= Math.floor(this.carry);
        this.write(h, dx, frame, top, bottom);
      }
    }
    this.lastS = timeS;

    ctx.save();
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = ice(0.07);
    ctx.lineWidth = 1;
    for (let o = 0; o <= 5; o++) {
      const y = Math.round(bottom - (o / 5) * (bottom - top)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    if (h && this.ink) ctx.drawImage(h.canvas, 0, 0, hw, h.canvas.height, 0, 0, nowX, height);
    // the left edge fades to the background, so notes leave quietly
    const veil = ctx.createLinearGradient(0, 0, width * 0.22, 0);
    veil.addColorStop(0, BACKGROUND);
    veil.addColorStop(1, background(0));
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, width * 0.22, height);
    const level = frame?.level ?? 0;
    ctx.shadowColor = laser(1);
    ctx.shadowBlur = 6 + level * 46;
    ctx.strokeStyle = ice(0.45 + level * 0.55);
    ctx.lineWidth = Math.max(1.5, width / 700);
    ctx.beginPath();
    ctx.moveTo(nowX + 0.5, top * 0.6);
    ctx.lineTo(nowX + 0.5, height - top * 0.6);
    ctx.stroke();
    ctx.restore();
  }

  /** Lets the history canvas go (its backing store freed now); the next draw makes another. */
  release(): void {
    if (this.history) this.history.canvas.width = this.history.canvas.height = 0;
    this.history = null;
    this.lastS = null;
    this.carry = 0;
    this.ink = false;
  }

  /** Empties the history (a seek, an area switch): the old sound is not drawn at the new place. */
  clear(): void {
    const h = this.history;
    if (h) h.ctx.clearRect(0, 0, h.canvas.width, h.canvas.height);
    this.lastS = null;
    this.carry = 0;
    this.ink = false;
  }

  /** Moves the history `dx` pixels left and writes the frame's streaks in the column freed at its right edge. */
  private write(h: History, dx: number, frame: VisualFrame | null, top: number, bottom: number): void {
    const { canvas, ctx } = h;
    const hw = canvas.width;
    if (this.ink) {
      ctx.globalCompositeOperation = 'copy';
      ctx.drawImage(canvas, -dx, 0);
      ctx.globalCompositeOperation = 'source-over';
    }
    if (!frame) return;
    const band = (bottom - top) / (BANDS - 1);
    for (let i = 0; i < BANDS; i++) {
      const e = Math.min(1, frame.bands[i]! * 1.6);
      if (e < FAINT) continue;
      ctx.fillStyle = ramp(i / (BANDS - 1), Math.min(1, e * 1.3));
      const y = bottom - i * band;
      const t = band * (0.5 + e * 1.3);
      ctx.fillRect(hw - dx, y - t / 2, dx, t);
      this.ink = true;
    }
  }

  /** The history canvas at `width` × `height`, made or resized (what it held stretched to the new size). */
  private historyFor(width: number, height: number): History | null {
    const old = this.history;
    if (old && old.canvas.width === width && old.canvas.height === height) return old;
    const canvas = this.createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    if (old && this.ink) ctx.drawImage(old.canvas, 0, 0, old.canvas.width, old.canvas.height, 0, 0, width, height);
    if (old) old.canvas.width = old.canvas.height = 0;
    this.history = { canvas, ctx };
    return this.history;
  }
}
