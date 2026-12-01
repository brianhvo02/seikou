// SPDX-License-Identifier: LGPL-3.0-or-later
// @seikou/dvd: the DVD-Video format read without a player. Everything else is internal, reached through ./*.

// Opening a disc's IFO files, with the .BUP fallback.
export { openDvd, type DvdReadFile, type DvdInfo } from './open-dvd';
// A DVD's titles as Blu-ray-shaped playlists.
export { dvdPlaylists, type Dvd, type DvdStreamEntry, type DvdPlaylistSummary } from './model';
// The two IFO parsers and the error they throw.
export { parseVmg, type Vmg } from './ifo/vmg';
export { parseVts, type Vts } from './ifo/vts';
export { DvdParseError } from './ifo/reader';
// The types the parsers' results reach.
export type { Pgc, DvdCell, DvdCellPosition, DvdAudioControl, DvdSubpictureControl, DvdClutEntry, DvdCommand, DvdMenuType, DvdTitlePgc, DvdMenuPgc, DvdMenuUnit } from './ifo/pgc';
export type { DvdTitle, DvdPtt, DvdTimeMap, DvdCellAddress } from './ifo/tables';
export type { DvdDomainAttributes, DvdVideoAttributes, DvdAudioAttributes, DvdAudioCoding, DvdSubpictureAttributes } from './ifo/attributes';
