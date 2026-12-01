// SPDX-License-Identifier: LGPL-3.0-or-later
// The video title set information (VTS_nn_0.IFO). Original code from the public description of the VTSI_MAT and its
// tables.
import { parseDomainAttributes, type DvdDomainAttributes } from './attributes';
import { parseMenuUnits, parseTitlePgcit, type DvdMenuUnit, type DvdTitlePgc } from './pgc';
import { IfoBytes } from './reader';
import { parseCellAddresses, parsePttSearch, parseTimeMaps, parseVobuAddresses, type DvdCellAddress, type DvdPtt, type DvdTimeMap } from './tables';
import { checkIfo, tableAt } from './vmg';

/** A video title set: its titles' chapters, PGCs, menus, attributes and address tables. */
export interface Vts {
  /** The specification version. */
  readonly version: number;
  /** The VTS category (1 marks a karaoke title set). */
  readonly category: number;
  /** The title set's last sector (IFO, VOBS and backup). */
  readonly lastSector: number;
  /** The IFO's last sector. */
  readonly ifoLastSector: number;
  /** The start sector of the menu VOBS (VTS_nn_0.VOB) within the title set, 0 when there is none. */
  readonly menuVobsSector: number;
  /** The start sector of the title VOBS (VTS_nn_1.VOB onward) within the title set. */
  readonly titleVobsSector: number;
  /**
   * Each VTS title's chapters (VTS_PTT_SRPT), indexed by VTS title number minus one. A title's list stops before the
   * first chapter naming a PGC or program the title set lacks, and is empty when none resolves.
   */
  readonly titles: readonly (readonly DvdPtt[])[];
  /** The title PGCs (VTS_PGCIT), numbered from 1 in this order. */
  readonly pgcs: readonly DvdTitlePgc[];
  /** The title set's menu language units (VTSM_PGCI_UT), empty when it has no menus. */
  readonly menuUnits: readonly DvdMenuUnit[];
  /** The titles' video, audio (at most 8) and subpicture (at most 32) attributes. */
  readonly attributes: DvdDomainAttributes;
  /** The menus' attributes. */
  readonly menuAttributes: DvdDomainAttributes;
  /** One time map per title PGC (VTS_TMAPT), empty when the table is absent. */
  readonly timeMaps: readonly DvdTimeMap[];
  /** The title cells' extents (VTS_C_ADT). */
  readonly cellAddresses: readonly DvdCellAddress[];
  /** The title VOBUs' start sectors (VTS_VOBU_ADMAP). */
  readonly vobuAddresses: Uint32Array;
  /** The menu cells' extents (VTSM_C_ADT), empty without menus. */
  readonly menuCellAddresses: readonly DvdCellAddress[];
  /** The menu VOBUs' start sectors (VTSM_VOBU_ADMAP), empty without menus. */
  readonly menuVobuAddresses: Uint32Array;
}

/** A title's chapters up to the first one naming a PGC or program the title set doesn't have. */
function resolvableChapters(ptts: readonly DvdPtt[], pgcs: readonly DvdTitlePgc[]): DvdPtt[] {
  const bad = ptts.findIndex(({ pgcn, pgn }) => pgn < 1 || pgn > (pgcs[pgcn - 1]?.pgc.programs.length ?? 0));
  return ptts.slice(0, bad < 0 ? ptts.length : bad);
}

/**
 * Parses a `VTS_nn_0.IFO` (or its `.BUP`).
 * @example ../../examples/parse-vts.ts
 */
export function parseVts(bytes: Uint8Array): Vts {
  const ifo = new IfoBytes(bytes);
  checkIfo(ifo, 'DVDVIDEO-VTS');
  const pttAt = tableAt(ifo, 0xc8, 'VTS_PTT_SRPT', true)!;
  const pgcitAt = tableAt(ifo, 0xcc, 'VTS_PGCIT', true)!;
  const menuUnitsAt = tableAt(ifo, 0xd0, 'VTSM_PGCI_UT', false);
  const tmapAt = tableAt(ifo, 0xd4, 'VTS_TMAPT', false);
  const menuCellsAt = tableAt(ifo, 0xd8, 'VTSM_C_ADT', false);
  const menuVobusAt = tableAt(ifo, 0xdc, 'VTSM_VOBU_ADMAP', false);
  const cellsAt = tableAt(ifo, 0xe0, 'VTS_C_ADT', true)!;
  const vobusAt = tableAt(ifo, 0xe4, 'VTS_VOBU_ADMAP', true)!;
  const pgcs = parseTitlePgcit(ifo, pgcitAt);
  return {
    version: ifo.u16(0x20, 'version'),
    category: ifo.u32(0x22, 'category'),
    lastSector: ifo.u32(0x0c, 'VTS last sector'),
    ifoLastSector: ifo.u32(0x1c, 'IFO last sector'),
    menuVobsSector: ifo.u32(0xc0, 'menu VOBS sector'),
    titleVobsSector: ifo.u32(0xc4, 'title VOBS sector'),
    titles: parsePttSearch(ifo, pttAt).map((ptts) => resolvableChapters(ptts, pgcs)),
    pgcs,
    menuUnits: menuUnitsAt === null ? [] : parseMenuUnits(ifo, menuUnitsAt),
    attributes: parseDomainAttributes(ifo, 0x200, 32),
    menuAttributes: parseDomainAttributes(ifo, 0x100, 1),
    timeMaps: tmapAt === null ? [] : parseTimeMaps(ifo, tmapAt),
    cellAddresses: parseCellAddresses(ifo, cellsAt),
    vobuAddresses: parseVobuAddresses(ifo, vobusAt),
    menuCellAddresses: menuCellsAt === null ? [] : parseCellAddresses(ifo, menuCellsAt),
    menuVobuAddresses: menuVobusAt === null ? new Uint32Array(0) : parseVobuAddresses(ifo, menuVobusAt),
  };
}
