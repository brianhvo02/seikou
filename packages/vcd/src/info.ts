// SPDX-License-Identifier: LGPL-3.0-or-later
// A Video CD's info table (`VCD/INFO.VCD`, `SVCD/INFO.SVD`). Original code, written from the measured discs
// (FORMAT.md).
import { VcdParseError } from './error';

/**
 * What the info table says of a disc.
 * @internal
 */
export interface VcdInfo {
  /** A Video CD, or a Super Video CD (its Chinese forerunner, the "HQ-VCD", counted with it). */
  readonly kind: 'vcd' | 'svcd';
  /** The format's name with its version where the table's numbers are known: `Video CD 1.1`, `Video CD 2.0`, else `Video CD` or `Super Video CD`. */
  readonly version: string;
  /** This disc's number in its set, from 1. */
  readonly volume: number;
  /** The discs in the set, at least `volume`. */
  readonly volumes: number;
}

/** The version and profile bytes of the Video CD versions (1.1 measured; 1.0 and 2.0 as the format's public descriptions give them). */
const VCD_VERSIONS: Record<string, string | undefined> = { '1.0': 'Video CD 1.0', '1.1': 'Video CD 1.1', '2.0': 'Video CD 2.0' };

/**
 * Parses an info table. The album id is not returned. Throws `VcdParseError` for another identifier or a table cut
 * short.
 * @internal
 */
export function parseInfo(bytes: Uint8Array): VcdInfo {
  if (bytes.length < 30) throw new VcdParseError('The disc\'s info table is cut short.');
  const id = String.fromCharCode(...bytes.subarray(0, 8));
  const kind = id === 'VIDEO_CD' ? 'vcd' : id === 'SUPERVCD' || id === 'HQ-VCD  ' ? 'svcd' : null;
  if (!kind) throw new VcdParseError('The disc\'s info table is not a Video CD\'s.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const volume = Math.max(1, view.getUint16(28));
  return {
    kind,
    version: kind === 'svcd' ? 'Super Video CD' : (VCD_VERSIONS[`${bytes[8]}.${bytes[9]}`] ?? 'Video CD'),
    volume,
    volumes: Math.max(volume, view.getUint16(26)),
  };
}
