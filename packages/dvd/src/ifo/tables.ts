// SPDX-License-Identifier: LGPL-3.0-or-later
// The search and address tables of the IFO files: TT_SRPT, VTS_PTT_SRPT, VTS_TMAPT, C_ADT and VOBU_ADMAP. Original
// code from the public description of the IFO tables.
import { DvdParseError, type IfoBytes } from './reader';

/** One title of the disc, from the VMG's title search pointer table (TT_SRPT). */
export interface DvdTitle {
  /** The playback type flags (bit 6 marks a title that is not one sequential PGC; bits 0 and 1 the UO restrictions). */
  readonly playbackType: number;
  /** The number of angles (1 to 9). */
  readonly angleCount: number;
  /** The number of chapters (PTTs). */
  readonly chapterCount: number;
  /** The parental management mask. */
  readonly parentalMask: number;
  /** The title set holding the title (1-based). */
  readonly vtsNumber: number;
  /** The title's number within its title set (1-based). */
  readonly vtsTitleNumber: number;
  /** The title set's start sector on the disc. */
  readonly vtsStartSector: number;
}

/** One chapter of a title: the PGC and program it starts at. */
export interface DvdPtt {
  /** The PGC number (1-based into the title set's PGCIT). */
  readonly pgcn: number;
  /** The program number within that PGC (1-based). */
  readonly pgn: number;
}

/** One PGC's time map: the VOBU sector at every `timeUnitSeconds` of the chain. */
export interface DvdTimeMap {
  /** The seconds between entries (0 when the chain has no map). */
  readonly timeUnitSeconds: number;
  /** Each entry's sector, relative to the title VOBS. */
  readonly sectors: readonly number[];
  /** Entries whose VOBU is not continuous with the one before (the entry's top bit). */
  readonly discontinuous: readonly boolean[];
}

/** One cell's extent in the cell address table (C_ADT). */
export interface DvdCellAddress {
  /** The VOB id. */
  readonly vobId: number;
  /** The cell id. */
  readonly cellId: number;
  /** The first sector, relative to the domain's VOBS. */
  readonly startSector: number;
  /** The last sector. */
  readonly lastSector: number;
}

/** Reads the table's 8-byte header (`count` at `at`, the end address at `at + 4`) and checks it fits the file. */
function header(ifo: IfoBytes, at: number, what: string): { count: number; end: number } {
  const count = ifo.u16(at, what);
  const end = ifo.u32(at + 4, what);
  ifo.need(at, 8, what);
  return { count, end };
}

/**
 * Reads the VMG's title search pointer table (TT_SRPT) at byte `at`.
 * @internal
 */
export function parseTitleSearch(ifo: IfoBytes, at: number): DvdTitle[] {
  const what = 'TT_SRPT';
  const { count, end } = header(ifo, at, what);
  // the DVD-Video format allows at most 99 titles on a disc, so a larger count is a damaged table
  if (count < 1 || count > 99 || 8 + count * 12 > end + 1) throw new DvdParseError(`${what}: ${count} titles do not fit in ${end + 1} bytes`);
  return Array.from({ length: count }, (_, i): DvdTitle => {
    const e = at + 8 + i * 12;
    ifo.need(e, 12, what);
    return {
      playbackType: ifo.u8(e, what),
      angleCount: ifo.u8(e + 1, what),
      chapterCount: ifo.u16(e + 2, what),
      parentalMask: ifo.u16(e + 4, what),
      vtsNumber: ifo.u8(e + 6, what),
      vtsTitleNumber: ifo.u8(e + 7, what),
      vtsStartSector: ifo.u32(e + 8, what),
    };
  });
}

/**
 * Reads a title set's PTT search pointer table (VTS_PTT_SRPT) at byte `at`: each VTS title's chapters in order. A
 * title's chapters run from its offset to the next higher offset any title has (or the table's end), so titles listed
 * out of order never take each other's chapters; a title whose offset lies outside the table gets no chapters, and the
 * table is cut at the end of the file, so one bad title doesn't cost the others theirs. Only a header that can't hold
 * its own offsets throws.
 * @internal
 */
export function parsePttSearch(ifo: IfoBytes, at: number): DvdPtt[][] {
  const what = 'VTS_PTT_SRPT';
  const { count, end } = header(ifo, at, what);
  if (count < 1 || count > 99 || 8 + count * 4 > end + 1) throw new DvdParseError(`${what}: ${count} titles do not fit in ${end + 1} bytes`);
  const offsets = Array.from({ length: count }, (_, i) => ifo.u32(at + 8 + i * 4, what));
  const first = 8 + count * 4;
  const tableEnd = Math.min(end + 1, ifo.length - at);
  const starts = offsets.filter((o) => o >= first && o < tableEnd).sort((a, b) => a - b);
  return offsets.map((offset) => {
    if (offset < first || offset >= tableEnd) return [];
    const stop = starts.find((o) => o > offset) ?? tableEnd;
    return Array.from({ length: Math.floor((stop - offset) / 4) }, (_, j): DvdPtt => {
      const p = at + offset + j * 4;
      return { pgcn: ifo.u16(p, what), pgn: ifo.u16(p + 2, what) };
    });
  });
}

/**
 * Reads a title set's time map table (VTS_TMAPT) at byte `at`: one map per PGC of the PGCIT.
 * @internal
 */
export function parseTimeMaps(ifo: IfoBytes, at: number): DvdTimeMap[] {
  const what = 'VTS_TMAPT';
  const { count, end } = header(ifo, at, what);
  if (8 + count * 4 > end + 1) throw new DvdParseError(`${what}: ${count} maps do not fit in ${end + 1} bytes`);
  return Array.from({ length: count }, (_, i): DvdTimeMap => {
    const offset = ifo.u32(at + 8 + i * 4, what);
    if (offset > end) throw new DvdParseError(`${what}: map ${i + 1} at offset ${offset} lies outside the table`);
    const m = at + offset;
    const entries = ifo.u16(m + 2, what);
    const raw = Array.from({ length: entries }, (_, j) => ifo.u32(m + 4 + j * 4, what));
    return {
      timeUnitSeconds: ifo.u8(m, what),
      sectors: raw.map((v) => v & 0x7fffffff),
      discontinuous: raw.map((v) => v >= 0x80000000),
    };
  });
}

/**
 * Reads a cell address table (VMGM_C_ADT, VTSM_C_ADT or VTS_C_ADT) at byte `at`. Its entry count comes from the end
 * address, since the stated count is the number of VOB ids, not of cells.
 * @internal
 */
export function parseCellAddresses(ifo: IfoBytes, at: number): DvdCellAddress[] {
  const what = 'C_ADT';
  const end = ifo.u32(at + 4, what);
  if (end < 7) throw new DvdParseError(`${what}: end address ${end} is inside its header`);
  ifo.need(at, end + 1, what);
  return Array.from({ length: Math.floor((end + 1 - 8) / 12) }, (_, i): DvdCellAddress => {
    const e = at + 8 + i * 12;
    return { vobId: ifo.u16(e, what), cellId: ifo.u8(e + 2, what), startSector: ifo.u32(e + 4, what), lastSector: ifo.u32(e + 8, what) };
  });
}

/**
 * Reads a VOBU address map (VMGM_VOBU_ADMAP, VTSM_VOBU_ADMAP or VTS_VOBU_ADMAP) at byte `at`: every VOBU's start
 * sector, in order.
 * @internal
 */
export function parseVobuAddresses(ifo: IfoBytes, at: number): Uint32Array {
  const what = 'VOBU_ADMAP';
  const end = ifo.u32(at, what);
  if (end < 3) throw new DvdParseError(`${what}: end address ${end} is inside its header`);
  ifo.need(at, end + 1, what);
  const out = new Uint32Array(Math.floor((end + 1 - 4) / 4));
  for (let i = 0; i < out.length; i++) out[i] = ifo.u32(at + 4 + i * 4, what);
  return out;
}
