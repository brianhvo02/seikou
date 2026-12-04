// SPDX-License-Identifier: LGPL-3.0-or-later
// A Video CD's entry table (`VCD/ENTRIES.VCD`): the places playback can start at, a track's chapters. Original code,
// written from the measured discs (FORMAT.md).
import { VcdParseError } from './error';

/**
 * One entry: a place in a track.
 * @internal
 */
export interface VcdEntry {
  /** The track's number, as the cue sheet numbers it. */
  readonly track: number;
  /** The entry's disc address in sectors. */
  readonly lba: number;
}

/** Entries read at most. */
const MAX_ENTRIES = 500;

/** A binary coded decimal byte's value; −1 when a digit is not decimal. */
function fromBcd(byte: number): number {
  return (byte >> 4) > 9 || (byte & 0x0f) > 9 ? -1 : (byte >> 4) * 10 + (byte & 0x0f);
}

/**
 * Parses an entry table: at most 500 entries, each a track and a disc address (its time less the 150 sectors a
 * disc's addresses start after). An entry that names track 0, lies before the disc's start, is not decimal, or
 * comes before the entry ahead of it (by track, then address) is dropped. Throws `VcdParseError` for another
 * identifier or a table shorter than its count.
 * @internal
 */
export function parseEntries(bytes: Uint8Array): VcdEntry[] {
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(0, 8)) !== 'ENTRYVCD') throw new VcdParseError('The disc\'s entry table is not a Video CD\'s.');
  const count = (bytes[10] << 8) | bytes[11];
  if (bytes.length < 12 + count * 4) throw new VcdParseError('The disc\'s entry table is cut short.');
  const out: VcdEntry[] = [];
  for (let i = 0; i < Math.min(count, MAX_ENTRIES); i++) {
    const at = 12 + i * 4;
    const [track, minute, second, frame] = [fromBcd(bytes[at]), fromBcd(bytes[at + 1]), fromBcd(bytes[at + 2]), fromBcd(bytes[at + 3])];
    if (track < 1 || minute < 0 || second < 0 || second > 59 || frame < 0 || frame > 74) continue;
    const lba = (minute * 60 + second) * 75 + frame - 150;
    if (lba < 0) continue;
    const last = out[out.length - 1];
    if (last && (track < last.track || lba < last.lba)) continue;
    out.push({ track, lba });
  }
  return out;
}
