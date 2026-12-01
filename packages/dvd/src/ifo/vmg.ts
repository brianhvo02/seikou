// SPDX-License-Identifier: LGPL-3.0-or-later
// The video manager information (VIDEO_TS.IFO). Original code from the public description of the VMGI_MAT and its
// tables.
import { parseDomainAttributes, type DvdDomainAttributes } from './attributes';
import { parseMenuUnits, parsePgc, type DvdMenuUnit, type Pgc } from './pgc';
import { DvdParseError, IfoBytes, SECTOR } from './reader';
import { parseCellAddresses, parseTitleSearch, parseVobuAddresses, type DvdCellAddress, type DvdTitle } from './tables';

/** The video manager: the disc's titles, its first-play PGC and the VMG menus. */
export interface Vmg {
  /** The specification version (major in bits 4 to 7, minor in 0 to 3). */
  readonly version: number;
  /** The VMG category (the region mask is bits 16 to 23). */
  readonly category: number;
  /** The provider id, trimmed. */
  readonly providerId: string;
  /** The VMG's last sector (IFO, menu VOBS and backup). */
  readonly lastSector: number;
  /** The IFO's last sector. */
  readonly ifoLastSector: number;
  /** The number of title sets on the disc, 1 to 99 (any other count fails the parse). */
  readonly titleSetCount: number;
  /** The first-play PGC, null when the disc has none. */
  readonly firstPlayPgc: Pgc | null;
  /** The disc's titles (TT_SRPT), in title number order. */
  readonly titles: readonly DvdTitle[];
  /** The VMG menu language units (empty when the disc has no VMG menu). */
  readonly menuUnits: readonly DvdMenuUnit[];
  /** The VMG menus' video, audio and subpicture attributes. */
  readonly menuAttributes: DvdDomainAttributes;
  /** The start sector of the menu VOBS (VIDEO_TS.VOB) within the VMG, 0 when there is none. */
  readonly menuVobsSector: number;
  /** The menu cells' extents (VMGM_C_ADT), empty without menus. */
  readonly menuCellAddresses: readonly DvdCellAddress[];
  /** The menu VOBUs' start sectors (VMGM_VOBU_ADMAP), empty without menus. */
  readonly menuVobuAddresses: Uint32Array;
  /** The sectors of the tables this parser keeps raw: parental management (VMG_PTL_MAIT), title set attributes (VMG_VTS_ATRT) and text data (VMG_TXTDT_MG), 0 when absent. */
  readonly tableSectors: { readonly parental: number; readonly titleSetAttributes: number; readonly textData: number };
}

/**
 * The byte offset of the table whose sector pointer is at `pointerAt`, or null when the pointer is 0. Throws when the
 * table would start past the IFO's end.
 * @internal
 */
export function tableAt(ifo: IfoBytes, pointerAt: number, name: string, required: boolean): number | null {
  const sector = ifo.u32(pointerAt, `${name} pointer`);
  if (sector === 0) {
    if (required) throw new DvdParseError(`${name} is missing`);
    return null;
  }
  const at = sector * SECTOR;
  if (at >= ifo.length) throw new DvdParseError(`${name} at sector ${sector} lies past the ${ifo.length}-byte file`);
  return at;
}

/**
 * Checks an IFO's identifier and that the file holds every sector its header says the IFO has.
 * @internal
 */
export function checkIfo(ifo: IfoBytes, id: string): void {
  if (ifo.length < 0x400) throw new DvdParseError(`a ${ifo.length}-byte file is too short for an IFO`);
  const found = ifo.ascii(0, 12, 'identifier');
  if (found !== id) throw new DvdParseError(`expected ${id}, found ${JSON.stringify(found)}`);
  const ifoLast = ifo.u32(0x1c, 'IFO last sector');
  if ((ifoLast + 1) * SECTOR > ifo.length) throw new DvdParseError(`the IFO says it ends at sector ${ifoLast}, but the file holds ${ifo.length} bytes`);
}

/**
 * Parses `VIDEO_TS.IFO` (or its `.BUP`). A count of title sets outside 1 to 99 throws `DvdParseError`, as any other
 * malformed field does, so `openDvd` falls back to the `.BUP` for it.
 * @example ../../examples/parse-vmg.ts
 */
export function parseVmg(bytes: Uint8Array): Vmg {
  const ifo = new IfoBytes(bytes);
  checkIfo(ifo, 'DVDVIDEO-VMG');
  const fpAt = ifo.u32(0x84, 'first-play PGC pointer');
  if (fpAt !== 0 && (fpAt < 0x400 || fpAt >= ifo.length)) throw new DvdParseError(`the first-play PGC at byte ${fpAt} lies outside the IFO`);
  const titleSetCount = ifo.u16(0x3e, 'title set count');
  if (titleSetCount < 1 || titleSetCount > 99) throw new DvdParseError(`the VMG counts ${titleSetCount} title sets`);
  const titleSearch = tableAt(ifo, 0xc4, 'TT_SRPT', true)!;
  const menuUnitsAt = tableAt(ifo, 0xc8, 'VMGM_PGCI_UT', false);
  const menuCellsAt = tableAt(ifo, 0xd8, 'VMGM_C_ADT', false);
  const menuVobusAt = tableAt(ifo, 0xdc, 'VMGM_VOBU_ADMAP', false);
  return {
    version: ifo.u16(0x20, 'version'),
    category: ifo.u32(0x22, 'category'),
    providerId: ifo.ascii(0x40, 32, 'provider id').replace(/[\0 ]+$/, ''),
    lastSector: ifo.u32(0x0c, 'VMG last sector'),
    ifoLastSector: ifo.u32(0x1c, 'IFO last sector'),
    titleSetCount,
    firstPlayPgc: fpAt === 0 ? null : parsePgc(ifo, fpAt),
    titles: parseTitleSearch(ifo, titleSearch),
    menuUnits: menuUnitsAt === null ? [] : parseMenuUnits(ifo, menuUnitsAt),
    menuAttributes: parseDomainAttributes(ifo, 0x100, 1),
    menuVobsSector: ifo.u32(0xc0, 'menu VOBS sector'),
    menuCellAddresses: menuCellsAt === null ? [] : parseCellAddresses(ifo, menuCellsAt),
    menuVobuAddresses: menuVobusAt === null ? new Uint32Array(0) : parseVobuAddresses(ifo, menuVobusAt),
    tableSectors: {
      parental: ifo.u32(0xcc, 'VMG_PTL_MAIT pointer'),
      titleSetAttributes: ifo.u32(0xd0, 'VMG_VTS_ATRT pointer'),
      textData: ifo.u32(0xd4, 'VMG_TXTDT_MG pointer'),
    },
  };
}
