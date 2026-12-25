// SPDX-License-Identifier: LGPL-3.0-or-later
// A Super Audio CD image as numbered sectors, and the check that a file is one. Original code, written from the
// measurements in FORMAT.md.
import { SacdParseError } from './error';

/**
 * Reads `length` bytes of an image from byte `offset`. It may return fewer bytes at the end of the image, never more.
 * @example ../examples/is-sacd-image.ts#check
 */
export type SacdRead = (offset: number, length: number) => Promise<Uint8Array>;

/** The size of a sector of an image, in bytes. */
export const SECTOR = 2048;

/** The sector the master table (`SACDMTOC`) starts at. */
const MASTER_SECTOR = 510;

const MASTER_SIGNATURE = [0x53, 0x41, 0x43, 0x44, 0x4d, 0x54, 0x4f, 0x43]; // SACDMTOC

/**
 * Whether an image of `size` bytes is a Super Audio CD image: a whole number of 2048-byte sectors with the master
 * table's signature (`SACDMTOC`) at the start of sector 510. A file too short to hold that sector is not one; this
 * never throws for a short or unreadable image.
 * @example ../examples/is-sacd-image.ts#check
 */
export async function isSacdImage(read: SacdRead, size: number): Promise<boolean> {
  if (size % SECTOR !== 0 || size < (MASTER_SECTOR + 1) * SECTOR) return false;
  let bytes: Uint8Array;
  try {
    bytes = await read(MASTER_SECTOR * SECTOR, MASTER_SIGNATURE.length);
  } catch {
    return false;
  }
  return bytes.length >= MASTER_SIGNATURE.length && MASTER_SIGNATURE.every((c, i) => bytes[i] === c);
}

/**
 * Reads `count` whole sectors from sector `sector`.
 * @throws {SacdParseError} when the image ends before the last of them.
 */
export async function readSectors(read: SacdRead, sector: number, count: number): Promise<Uint8Array> {
  const bytes = await read(sector * SECTOR, count * SECTOR);
  if (bytes.length < count * SECTOR) {
    throw new SacdParseError(`The image ends inside sectors ${sector} to ${sector + count - 1}.`, 'cut-short');
  }
  return bytes;
}
