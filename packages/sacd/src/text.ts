// SPDX-License-Identifier: LGPL-3.0-or-later
// The text of a Super Audio CD: the master text sector, and the decoding the other tables share. Original code,
// written from the measurements in FORMAT.md.
import { SacdParseError } from './error';

/**
 * The character set code the format's text is known in: every text byte seen is below 0x80 under it.
 * @internal
 */
export const KNOWN_CHARSET = 1;

/**
 * The text at `at` in `bytes`, up to a zero byte (and at most `end`), decoded under `charset`; null when the code is
 * not the one the format has established or a byte is 0x80 or more (text in another code is not decoded).
 * @throws {SacdParseError} when no zero byte ends the text before `end`.
 * @internal
 */
export function readText(bytes: Uint8Array, at: number, end: number, charset: number): string | null {
  const limit = Math.min(end, bytes.length);
  let stop = at;
  while (stop < limit && bytes[stop] !== 0) stop++;
  if (stop >= limit) throw new SacdParseError('A text in the image does not end.');
  if (charset !== KNOWN_CHARSET) return null;
  let out = '';
  for (let i = at; i < stop; i++) {
    if (bytes[i] >= 0x80) return null;
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

const SIGNATURE = 'SACDText';

/** The first byte a text can start at: after the sixteen two-byte offsets that open the sector. */
const FIRST_TEXT = 48;

/**
 * The album's title from the master text sector (the first sector of `textSectors`): the text at the offset in byte
 * 16, or the one in byte 32 where that is zero. Null when neither is set, or when `charset` is not one the format
 * has established (text in another code is not decoded).
 * @throws {SacdParseError} when the sector lacks its signature, or an offset leads outside it or to a text that does not end.
 * @internal
 */
export function albumTitle(textSectors: Uint8Array, charset: number): string | null {
  if (textSectors.length < FIRST_TEXT || String.fromCharCode(...textSectors.subarray(0, 8)) !== SIGNATURE) {
    throw new SacdParseError('The image\'s master text is not a Super Audio CD\'s.');
  }
  const sector = textSectors.subarray(0, 2048);
  const offset = (sector[16] << 8) | sector[17] || (sector[32] << 8) | sector[33];
  if (offset === 0) return null;
  if (offset < FIRST_TEXT) throw new SacdParseError('A master text offset lies inside the offset table.');
  return readText(sector, offset, sector.length, charset);
}
