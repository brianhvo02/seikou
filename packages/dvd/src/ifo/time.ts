// SPDX-License-Identifier: LGPL-3.0-or-later
// The DVD's BCD playback time: hours, minutes, seconds and frames, with the frame rate in the frame byte's top bits.

/** Decodes one BCD byte (two decimal digits); a nibble above 9 counts as its binary value, as players read bad discs. */
function bcd(byte: number): number {
  return (byte >> 4) * 10 + (byte & 0x0f);
}

/**
 * The frame rate a playback time's frame byte names in its top two bits: 25 for `01`, 29.97 for `11`, else null
 * (the other values are illegal, and such a time is read as whole seconds).
 * @internal
 */
export function bcdFrameRate(frameByte: number): 25 | 29.97 | null {
  const bits = frameByte >> 6;
  return bits === 1 ? 25 : bits === 3 ? 29.97 : null;
}

/**
 * A 4-byte DVD playback time (`hh mm ss ff` in BCD, the frame rate in the top bits of `ff`) in microseconds. The time
 * is a frame count in non-drop timecode: 25 frames a second at 25 fps, 30 at 29.97 fps, each frame lasting 40 ms or
 * 1001/30 ms, so the cells' times add up to their PGC's exactly. An illegal rate reads the time as whole seconds.
 * @internal
 */
export function bcdTimeUs(time: Uint8Array): number {
  const seconds = bcd(time[0] ?? 0) * 3600 + bcd(time[1] ?? 0) * 60 + bcd(time[2] ?? 0);
  const frameByte = time[3] ?? 0;
  const rate = bcdFrameRate(frameByte);
  if (rate === null) return seconds * 1_000_000;
  const frames = bcd(frameByte & 0x3f);
  if (rate === 25) return (seconds * 25 + frames) * 40_000;
  return Math.round(((seconds * 30 + frames) * 1_001_000) / 30);
}
