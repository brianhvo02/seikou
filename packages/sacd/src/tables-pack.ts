// SPDX-License-Identifier: LGPL-3.0-or-later
// The tables of an image gathered into one small file, so a player opens the image without reading it. Original
// code.
import { SacdParseError } from './error';
import { openTables } from './area';
import { SECTOR, readSectors, type SacdRead } from './image';
import { MAX_TABLE_SECTORS } from './master';

/**
 * Where a NAS keeps an image's tables pack, as a path under the disc's own root.
 * @internal
 */
export const SACD_TABLES_PATH = 'SACD/TABLES.BIN';

/** The master table, its text and the rest of the tables around them: sectors 510 to 519. */
const FIRST_SECTOR = 510;
const FIRST_COUNT = 10;

/** A record is its first sector and its sector count (four bytes each, big-endian), then the sectors. */
const HEADER = 8;

/**
 * The largest pack `packTables` writes: sectors 510 to 519 and two area tables of the longest length an image may
 * declare (255 sectors), each with its record header. A reader may refuse a larger one unread.
 * @internal
 */
export const SACD_TABLES_MAX_BYTES = 3 * HEADER + (FIRST_COUNT + 2 * MAX_TABLE_SECTORS) * SECTOR;

function put32(out: Uint8Array, at: number, v: number): void {
  out[at] = (v >>> 24) & 0xff;
  out[at + 1] = (v >>> 16) & 0xff;
  out[at + 2] = (v >>> 8) & 0xff;
  out[at + 3] = v & 0xff;
}

const get32 = (b: Uint8Array, at: number): number => b[at] * 0x1000000 + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];

/**
 * Packs what opening the image reads: sectors 510 to 519 and each area's table, whole. The pack is a run of records,
 * each the first sector, the number of sectors and the sectors' bytes.
 * @throws {SacdParseError} when the tables cannot be opened or the image ends inside them.
 * @internal
 */
export async function packTables(read: SacdRead, size: number): Promise<Uint8Array> {
  const tables = await openTables(read, size);
  const total = Math.floor(size / SECTOR);
  const runs: { sector: number; count: number }[] = [{ sector: FIRST_SECTOR, count: Math.max(1, Math.min(FIRST_COUNT, total - FIRST_SECTOR)) }];
  for (const ref of [tables.master.stereo, tables.master.multichannel]) {
    if (ref !== null) runs.push({ sector: ref.table, count: ref.sectors });
  }
  const parts: Uint8Array[] = [];
  for (const run of runs) {
    const head = new Uint8Array(HEADER);
    put32(head, 0, run.sector);
    put32(head, 4, run.count);
    parts.push(head, await readSectors(read, run.sector, run.count));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * A reader that answers from `pack` a read that lies wholly inside the sectors the pack holds, and passes every other
 * read to `fallback`.
 * @throws {SacdParseError} when the pack's records do not fit its length.
 * @internal
 */
export function packedRead(pack: Uint8Array, fallback: SacdRead): SacdRead {
  const records: { sector: number; count: number; at: number }[] = [];
  for (let at = 0; at < pack.length; ) {
    if (at + HEADER > pack.length) throw new SacdParseError('The tables pack is cut short.');
    const sector = get32(pack, at);
    const count = get32(pack, at + 4);
    at += HEADER;
    if (count * SECTOR > pack.length - at) throw new SacdParseError('The tables pack is cut short.');
    records.push({ sector, count, at });
    at += count * SECTOR;
  }
  return async (offset, length) => {
    if (length > 0 && offset >= 0) {
      const first = Math.floor(offset / SECTOR);
      const last = Math.floor((offset + length - 1) / SECTOR);
      const hit = records.find((r) => r.sector <= first && last < r.sector + r.count);
      if (hit) {
        const from = hit.at + offset - hit.sector * SECTOR;
        return pack.slice(from, from + length);
      }
    }
    return fallback(offset, length);
  };
}
