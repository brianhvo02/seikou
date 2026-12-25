// SPDX-License-Identifier: LGPL-3.0-or-later
// The Super Audio CD master table (sector 510). Original code, written from the measurements in FORMAT.md.
import { SacdParseError } from './error';
import { KNOWN_CHARSET } from './text';

/**
 * Where an area's table and its copy lie.
 */
export interface AreaRef {
  /** The table's first sector. */
  readonly table: number;
  /** The first sector of its copy, the sector after the area's last sound sector. */
  readonly copy: number;
  /** The table's length in sectors. */
  readonly sectors: number;
}

/**
 * What the master table tells.
 */
export interface SacdMaster {
  /** The stereo area, or null when there is none. */
  readonly stereo: AreaRef | null;
  /** The multichannel area, or null when there is none. */
  readonly multichannel: AreaRef | null;
  /** The album's catalogue number, null when blank or in a character set the format has not established. */
  readonly catalogueNumber: string | null;
  /** The first text channel's character set code. */
  readonly charset: number;
}

/**
 * The longest table accepted, in sectors (the measured ones are 8 and 40).
 * @internal
 */
export const MAX_TABLE_SECTORS = 255;

const SIGNATURE = 'SACDMTOC';

function u32(b: Uint8Array, at: number): number {
  return b[at] * 0x1000000 + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
}

function areaRef(b: Uint8Array, tableAt: number, lengthAt: number): AreaRef | null {
  const table = u32(b, tableAt);
  if (table === 0) return null;
  const sectors = (b[lengthAt] << 8) | b[lengthAt + 1];
  if (sectors === 0 || sectors > MAX_TABLE_SECTORS) throw new SacdParseError('The master table gives an area a table length no image has.');
  return { table, copy: u32(b, tableAt + 4), sectors };
}

/**
 * Parses the master table: the two areas' places (an area with a zero table sector is absent), the catalogue number
 * at bytes 24 to 39 (trailing spaces and zeros dropped) and the text channel's character set code.
 * @throws {SacdParseError} for a sector without the `SACDMTOC` signature, shorter than its fields, or an area whose table length is zero or over 255 sectors.
 * @internal
 */
export function parseMaster(sector: Uint8Array): SacdMaster {
  if (sector.length < 139 || String.fromCharCode(...sector.subarray(0, 8)) !== SIGNATURE) {
    throw new SacdParseError('The image\'s master table is not a Super Audio CD\'s.');
  }
  const charset = sector[138];
  let catalogueNumber: string | null = null;
  if (charset === KNOWN_CHARSET) {
    let end = 40;
    while (end > 24 && (sector[end - 1] === 0 || sector[end - 1] === 0x20)) end--;
    let text = '';
    let plain = true;
    for (let i = 24; i < end; i++) {
      if (sector[i] === 0 || sector[i] >= 0x80) plain = false;
      text += String.fromCharCode(sector[i]);
    }
    if (plain && text !== '') catalogueNumber = text;
  }
  return { stereo: areaRef(sector, 64, 84), multichannel: areaRef(sector, 72, 86), catalogueNumber, charset };
}
