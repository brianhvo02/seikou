// SPDX-License-Identifier: LGPL-3.0-or-later
// A title set's VOB files as one run of sectors. Original code.

import { SECTOR } from '../ifo/reader';

/**
 * One VOB file of a domain, in order: a title set's `VTS_nn_1.VOB` to `VTS_nn_9.VOB`, or a menu's single
 * `VIDEO_TS.VOB` or `VTS_nn_0.VOB`. `path` is whatever the host's reader takes.
 * @internal
 */
export interface VobFile {
  /** The file's path, passed back to the reader. */
  readonly path: string;
  /** The file's size in bytes. */
  readonly size: number;
}

/** Where a logical sector lies: its file and its byte offset in that file. @internal */
export interface VobPosition {
  /** The file's path. */
  readonly path: string;
  /** The sector's byte offset within the file. */
  readonly offset: number;
}

/**
 * Maps a logical sector of a domain (the sector numbers the IFO's cells and the NAV packs use, counted from the
 * domain's first VOB) onto its file and byte offset, the files laid end to end in order. A title set's VOBs are
 * whole sectors long (1 GB less a little each), so a sector never straddles two files. Answers null for a sector
 * past the last file's end.
 * @internal
 */
export function vobFileOf(files: readonly VobFile[], sector: number): VobPosition | null {
  const found = locate(files, sector);
  return found ? { path: files[found.index]!.path, offset: found.offset } : null;
}

/** The index of the file holding `sector` and the sector's byte offset in it, or null. */
function locate(files: readonly VobFile[], sector: number): { index: number; offset: number } | null {
  if (!Number.isInteger(sector) || sector < 0) return null;
  let at = sector * SECTOR;
  for (let index = 0; index < files.length; index++) {
    const whole = Math.floor(files[index]!.size / SECTOR) * SECTOR;
    if (at < whole) return { index, offset: at };
    at -= whole;
  }
  return null;
}

/**
 * The run of whole sectors of one file that holds `sector`, from it to the file's last whole sector, as the file's
 * position and the count of sectors left in the file from there. Null past the end.
 * @internal
 */
export function vobRunOf(files: readonly VobFile[], sector: number): (VobPosition & { readonly sectors: number }) | null {
  const found = locate(files, sector);
  if (!found) return null;
  const f = files[found.index]!;
  return { path: f.path, offset: found.offset, sectors: Math.floor((f.size - found.offset) / SECTOR) };
}
