// SPDX-License-Identifier: LGPL-3.0-or-later
// The visualizer's colours. The engine can't read the page's stylesheet, so these repeat its tokens
// (`src/ui/tokens.css`): `--night-deep` (the background), `--laser` and `--cyan` (the two ends of the pitch ramp,
// bass to treble) and `--ice` (the line of light). Change them together.

/** `--night-deep`: what the screen shows where nothing is drawn. */
export const BACKGROUND = '#070e26';
/** `--night-deep` as RGB. */
export const BACKGROUND_RGB: readonly [number, number, number] = [7, 14, 38];
/** `--laser` as RGB: the ramp's bass end and the glow. */
export const LASER_RGB: readonly [number, number, number] = [91, 140, 255];
/** `--cyan` as RGB: the ramp's treble end. */
export const CYAN_RGB: readonly [number, number, number] = [94, 224, 255];
/** `--ice` as RGB: the line of light. */
export const ICE_RGB: readonly [number, number, number] = [237, 241, 255];

const rgba = (rgb: readonly [number, number, number], alpha: number): string => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000})`;

/** The pitch ramp at `p` (0 bass, `--laser`; 1 treble, `--cyan`) with opacity `alpha`. */
export function ramp(p: number, alpha: number): string {
  const t = Math.max(0, Math.min(1, p));
  const mix = (i: 0 | 1 | 2): number => Math.round(LASER_RGB[i] + (CYAN_RGB[i] - LASER_RGB[i]) * t);
  return rgba([mix(0), mix(1), mix(2)], alpha);
}

/** `--laser` with opacity `alpha`. */
export function laser(alpha: number): string {
  return rgba(LASER_RGB, alpha);
}

/** `--ice` with opacity `alpha`. */
export function ice(alpha: number): string {
  return rgba(ICE_RGB, alpha);
}

/** `--night-deep` with opacity `alpha`. */
export function background(alpha: number): string {
  return rgba(BACKGROUND_RGB, alpha);
}
