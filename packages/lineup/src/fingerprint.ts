// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A picture as a tiny greyscale fingerprint: 64 by 36 luma values, evened out for brightness and contrast, so two
 * encodes of one picture give nearly the same values.
 */

/** Width of a fingerprint in pixels. */
export const FINGERPRINT_WIDTH = 64;
/** Height of a fingerprint in pixels. */
export const FINGERPRINT_HEIGHT = 36;
/** Values in one fingerprint: one per pixel, row by row. */
export const FINGERPRINT_SIZE = FINGERPRINT_WIDTH * FINGERPRINT_HEIGHT;

/**
 * A fingerprint keeps each normalised value times this, rounded and clamped to a signed byte: steps of 1/32 of a
 * standard deviation, out to about four either side, which holds all but a few values of any real picture.
 *
 * @internal
 */
export const FINGERPRINT_SCALE = 32;

/**
 * A frame whose luma spreads less than this (on the 0 to 255 scale) is taken as flat and left all zeros: normalising
 * a black frame's dither would make loud noise of it, different on every disc.
 */
const FLAT_SPREAD = 1;

/** An episode's fingerprints and its frame rate. */
export interface Fingerprints {
  fpsNum: number;
  fpsDen: number;
  /**
   * One per frame of the episode, in order: the frame's luma values with their mean subtracted, divided by their
   * standard deviation, in units of 1/`FINGERPRINT_SCALE` (a flat frame stays all zeros).
   */
  frames: Int8Array[];
}

/**
 * `values` with their mean subtracted, divided by their (population) standard deviation, times `FINGERPRINT_SCALE`,
 * rounded and clamped to -127 to 127; all zeros when the standard deviation is under one level of 255, which a flat
 * frame's is.
 *
 * @example ../examples/normalise-fingerprint.ts
 */
export function normaliseFingerprint(values: ArrayLike<number>): Int8Array {
  const n = values.length;
  const out = new Int8Array(n);
  if (n === 0) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i]!;
  const mean = sum / n;
  let squares = 0;
  for (let i = 0; i < n; i++) squares += (values[i]! - mean) ** 2;
  const spread = Math.sqrt(squares / n);
  if (spread < FLAT_SPREAD) return out;
  const scale = FINGERPRINT_SCALE / spread;
  for (let i = 0; i < n; i++) out[i] = Math.max(-127, Math.min(127, Math.round((values[i]! - mean) * scale)));
  return out;
}
