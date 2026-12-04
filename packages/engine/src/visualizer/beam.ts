// SPDX-License-Identifier: LGPL-3.0-or-later
import { BANDS, type VisualFrame } from './analysis';
import { BACKGROUND, ice, laser, ramp } from './palette';

/** Filaments drawn at full quality (two for each pitch band); a step down draws half. */
export const FILAMENTS = BANDS * 2;
/** Where the line starts and ends, as shares of the width. */
const LEFT = 0.06;
const RIGHT = 0.94;
/** A filament's strength under which it isn't drawn. */
const FAINT = 0.02;

/**
 * A band's strength as a filament's: lifted by a power curve, so quiet passages still raise the beam, then capped at 1.
 */
function lift(strength: number): number {
  return Math.min(1, Math.pow(Math.max(0, strength), 0.55) * 1.15);
}

/**
 * Beam: one horizontal line of light across the middle, all there is in silence (`frame` null or silent). Each pitch
 * band lifts a filament out of it at its place, bass at the left (6 % of the width) and treble at the right (94 %),
 * as tall as the band is strong, shading from `--laser` to `--cyan` with pitch; the line thickens and the glow behind
 * it grows with the level. `step` 1 or more draws half the filaments. The same arguments draw the same picture, and
 * the context's state is left as it was found.
 */
export function drawBeam(ctx: OffscreenCanvasRenderingContext2D, width: number, height: number, frame: VisualFrame | null, step: number): void {
  const cy = height / 2;
  const left = width * LEFT;
  const right = width * RIGHT;
  const span = right - left;
  const level = frame?.level ?? 0;
  ctx.save();
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, width, height);
  if (frame && level > 0) {
    const glow = ctx.createRadialGradient(width / 2, cy, 0, width / 2, cy, width * 0.55);
    glow.addColorStop(0, laser(level * 0.22));
    glow.addColorStop(1, laser(0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
  }
  if (frame) {
    const lines = step >= 1 ? FILAMENTS / 2 : FILAMENTS;
    const bands = frame.bands;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, (span / lines) * 0.55);
    for (let k = 0; k < lines; k++) {
      const f = (k / (lines - 1)) * (BANDS - 1);
      const i = Math.floor(f);
      const u = f - i;
      const e = lift(bands[i]! * (1 - u) + bands[Math.min(BANDS - 1, i + 1)]! * u);
      if (e < FAINT) continue;
      const x = left + (k / (lines - 1)) * span;
      const len = e * height * 0.4;
      const g = ctx.createLinearGradient(0, cy - len, 0, cy + len);
      g.addColorStop(0, laser(0));
      g.addColorStop(0.5, ramp(f / (BANDS - 1), 0.25 + e));
      g.addColorStop(1, laser(0));
      ctx.strokeStyle = g;
      ctx.beginPath();
      ctx.moveTo(x, cy - len);
      ctx.lineTo(x, cy + len);
      ctx.stroke();
    }
  }
  ctx.shadowColor = laser(1);
  ctx.shadowBlur = 8 + level * 60;
  ctx.strokeStyle = ice(0.55 + level * 0.45);
  ctx.lineWidth = Math.max(1.5, height / 360) * (1 + level * 1.6);
  ctx.beginPath();
  ctx.moveTo(left, cy);
  ctx.lineTo(right, cy);
  ctx.stroke();
  ctx.restore();
}
