// SPDX-License-Identifier: LGPL-3.0-or-later
// The ISO 9660 file system of a Video CD's first track: enough of ECMA-119 to find the disc's tables and stream
// files. Original code, written from that standard's directory record and the measured discs (FORMAT.md).
import type { CdImage } from './cd-image';
import { VcdParseError } from './error';

/**
 * The files of an image's file system.
 * @internal
 */
export interface Iso9660 {
  /** The first disc address and the size in bytes of the file at `path` (folders separated by `/`, without case); null when there is none. */
  find(path: string): { lba: number; size: number } | null;
  /** The names of the files directly inside `dir` (`''` is the root), upper case, without their version, sorted. */
  list(dir: string): string[];
  /** The whole file at `path`. Throws `VcdParseError` when it is not there, is larger than 1 MiB, or its sectors cannot be read as data. */
  read(path: string): Promise<Uint8Array>;
}

/** Folders are read this many levels down, the root counted. */
const MAX_DEPTH = 8;
/** Directory records read in all. */
const MAX_RECORDS = 4096;
/** The sectors of one directory that are read. */
const MAX_DIRECTORY_SECTORS = 64;
/** The largest file `read` returns. */
const MAX_FILE_BYTES = 1024 * 1024;
const SECTOR = 2048;

/** `count` form 1 sectors from disc address `lba`, as far as they are there. */
async function readSectors(image: CdImage, lba: number, count: number): Promise<Uint8Array[]> {
  const at = image.discSector(lba);
  if (!at) return [];
  const sectors = await image.readData(at.track, at.sector, count);
  const out: Uint8Array[] = [];
  for (const s of sectors) {
    if (s.form !== 1 || s.data.length < SECTOR) break;
    out.push(s.data);
  }
  return out;
}

/**
 * Reads the file system of the image's first track: every folder's records, down to 8 levels and 4096 records in
 * all. A folder that leads back to one already read is not followed; a record that cannot be one ends its folder.
 * Throws `VcdParseError` when the track holds no ISO 9660 volume with 2048-byte blocks.
 * @internal
 */
export async function openIso9660(image: CdImage): Promise<Iso9660> {
  const first = image.tracks[0];
  const [pvd] = first && first.mode !== 'AUDIO' ? await readSectors(image, first.startLba + 16, 1) : [];
  if (!pvd || pvd[0] !== 1 || String.fromCharCode(...pvd.subarray(1, 6)) !== 'CD001') throw new VcdParseError('The disc image has no ISO 9660 file system.');
  const view = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
  if (view.getUint16(128, true) !== SECTOR) throw new VcdParseError('The disc image\'s file system does not use 2048-byte blocks.');

  const files = new Map<string, { lba: number; size: number }>();
  const seen = new Set<number>();
  let records = 0;
  const walk = async (lba: number, size: number, prefix: string, depth: number): Promise<void> => {
    if (seen.has(lba)) return;
    seen.add(lba);
    const sectors = await readSectors(image, lba, Math.min(Math.ceil(size / SECTOR), MAX_DIRECTORY_SECTORS));
    const folders: Array<{ lba: number; size: number; name: string }> = [];
    scan: for (const sector of sectors) {
      const v = new DataView(sector.buffer, sector.byteOffset, sector.byteLength);
      let at = 0;
      // a zero length ends the sector's records: the next record starts the next sector
      while (at < SECTOR && sector[at] !== 0) {
        const length = sector[at];
        const nameLength = sector[at + 32] ?? 0;
        if (length < 34 || at + length > SECTOR || 33 + nameLength > length) break scan;
        if (++records > MAX_RECORDS) break scan;
        const extent = v.getUint32(at + 2, true);
        const bytes = v.getUint32(at + 10, true);
        const isFolder = (sector[at + 25] & 0x02) !== 0;
        const raw = sector.subarray(at + 33, at + 33 + nameLength);
        at += length;
        // the folder itself and its parent
        if (nameLength === 1 && raw[0] <= 1) continue;
        const name = String.fromCharCode(...raw).replace(/;\d+$/, '').replace(/\.$/, '').toUpperCase();
        if (name === '' || name.includes('/')) continue;
        if (isFolder) folders.push({ lba: extent, size: bytes, name });
        else if (!files.has(prefix + name)) files.set(prefix + name, { lba: extent, size: bytes });
      }
    }
    if (depth + 1 >= MAX_DEPTH) return;
    for (const f of folders) await walk(f.lba, f.size, `${prefix}${f.name}/`, depth + 1);
  };
  await walk(view.getUint32(156 + 2, true), view.getUint32(156 + 10, true), '', 0);

  return {
    find(path) {
      const file = files.get(path.toUpperCase());
      return file ? { ...file } : null;
    },
    list(dir) {
      const prefix = dir === '' ? '' : `${dir.toUpperCase().replace(/\/$/, '')}/`;
      const names: string[] = [];
      for (const path of files.keys()) {
        if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/')) names.push(path.slice(prefix.length));
      }
      return names.sort();
    },
    async read(path) {
      const file = files.get(path.toUpperCase());
      if (!file) throw new VcdParseError(`The disc has no ${path}.`);
      if (file.size > MAX_FILE_BYTES) throw new VcdParseError(`${path} is too large to be one of the disc's tables.`);
      const count = Math.ceil(file.size / SECTOR);
      const sectors = await readSectors(image, file.lba, count);
      if (sectors.length < count) throw new VcdParseError(`${path} cannot be read from the disc image.`);
      const out = new Uint8Array(file.size);
      sectors.forEach((s, i) => out.set(s.subarray(0, Math.min(SECTOR, file.size - i * SECTOR)), i * SECTOR));
      return out;
    },
  };
}
