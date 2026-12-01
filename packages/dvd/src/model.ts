// SPDX-License-Identifier: LGPL-3.0-or-later
// A DVD's titles as Blu-ray-shaped playlists, so a player built for Blu-ray playlists (timeline, chapters, track
// menus, places, the title picker) can list and time them. Original code.
import type { Mpls, PlayItem, PlayListMark, StnTable, StreamEntry } from '@seikou/bdmv/mpls-parser';
import type { DvdAudioAttributes, DvdDomainAttributes } from './ifo/attributes';
import type { DvdCell, Pgc } from './ifo/pgc';
import type { DvdPtt, DvdTitle } from './ifo/tables';
import type { Vts } from './ifo/vts';
import { streamLanguage } from './language';
import type { DvdInfo } from './open-dvd';

/** A DVD as the model reads it: its video manager and title sets, as `openDvd` gives them. */
export type Dvd = DvdInfo;

/** The synthetic coding type of DVD LPCM audio, outside the byte range Blu-ray coding types use. @internal */
export const CODING_DVD_LPCM = 0x1_0010;
/** The synthetic coding type of a DVD subpicture stream, outside the byte range Blu-ray coding types use. @internal */
export const CODING_DVD_SUBPICTURE = 0x1_0011;

/**
 * A stream table entry of a DVD playlist. `pid` holds where the stream lies in the program stream: the video's stream
 * id (0xE0), an audio stream's private stream 1 substream id (AC-3 0x80 + n, DTS 0x88 + n, LPCM 0xA0 + n) or MPEG
 * audio stream id (0xC0 + n), a subpicture's substream id (0x20 + n).
 */
export interface DvdStreamEntry extends StreamEntry {
  /** The DVD stream number (0-based) the entry stands for: audio 0 to 7, subpicture 0 to 31; 0 for video. */
  readonly dvdStream: number;
}

/** What a title picker needs to know about one DVD title, shaped as the engine's playlist summary. */
export interface DvdPlaylistSummary {
  /** The synthetic playlist id (`T01`). */
  readonly id: string;
  /** The sum of the play items' lengths, in microseconds. */
  readonly durationUs: number;
  /** The number of chapters (one per PTT). */
  readonly chapterCount: number;
  /** The distinct cells it plays (their synthetic clip ids), in first-use order. */
  readonly clipIds: readonly string[];
  /** Always true: a DVD title's files are its title set's, which `openDvd` already read. */
  readonly playable: boolean;
  /** Always empty. */
  readonly missingPaths: readonly string[];
  /** Always false. */
  readonly looped: boolean;
}

/** The private stream 1 substream base of each audio coding, and the coding type the stream table gives it. */
const AUDIO_CODINGS: Partial<Record<DvdAudioAttributes['coding'], { readonly base: number; readonly codingType: number }>> = {
  ac3: { base: 0x80, codingType: 0x81 },
  dts: { base: 0x88, codingType: 0x82 },
  lpcm: { base: 0xa0, codingType: CODING_DVD_LPCM },
  mpeg1: { base: 0xc0, codingType: 0x03 },
  mpeg2ext: { base: 0xc0, codingType: 0x04 },
};

/** The video's stream id in a DVD program stream. */
const VIDEO_STREAM_ID = 0xe0;
/** The subpicture substreams' base. */
const SUBPICTURE_BASE = 0x20;

/**
 * The playlist id of title number `n` (1-based): `T01` to `T99`, three digits past 99.
 * @internal
 */
export function dvdTitleId(n: number): string {
  return `T${String(n).padStart(2, '0')}`;
}

/** Microseconds to 45 kHz ticks, as the engine rounds them. */
const usToTicks45 = (us: number): number => Math.round((us * 9) / 200);
/** 45 kHz ticks to microseconds, as the engine rounds them. */
const ticks45ToUs = (ticks: number): number => Math.round((ticks * 200) / 9);

/** A stream table entry with the fields a DVD stream doesn't use left empty. */
function entry(pid: number, codingType: number, format: number, rate: number, lang: string, dvdStream: number): DvdStreamEntry {
  return { pid, codingType, format, rate, lang, charCode: 0, subPath: false, streamType: 1, subPathId: 0, subClipId: 0, dvdStream };
}

/** Blu-ray's audio format code for a channel count: 1 mono, 3 stereo, 6 multichannel. */
const audioFormat = (channels: number): number => (channels <= 1 ? 1 : channels === 2 ? 3 : 6);

/** The stream table of one PGC: its video, the audio and subpicture streams its stream control makes available. */
function stnOf(pgc: Pgc, attributes: DvdDomainAttributes): StnTable {
  const { video } = attributes;
  const pal = video.system === 'pal';
  const audio = attributes.audio.flatMap((a, i): DvdStreamEntry[] => {
    const control = pgc.audioControl[i];
    const coding = AUDIO_CODINGS[a.coding];
    if (!control?.available || !coding) return [];
    return [entry(coding.base + control.stream, coding.codingType, audioFormat(a.channels), a.sampleRate === 96000 ? 4 : 1, streamLanguage(a.language), i)];
  });
  const wide = video.aspect === '16:9';
  const pg = attributes.subpictures.flatMap((s, i): DvdStreamEntry[] => {
    const control = pgc.subpictureControl[i];
    if (!control?.available) return [];
    return [entry(SUBPICTURE_BASE + (wide ? control.wide : control.stream4x3), CODING_DVD_SUBPICTURE, 0, 0, streamLanguage(s.language), i)];
  });
  return {
    video: [entry(VIDEO_STREAM_ID, video.coding === 'mpeg1' ? 0x01 : 0x02, pal ? 2 : 1, pal ? 3 : 4, '', 0)],
    audio,
    pg,
    ig: [],
    pipPg: [],
    secondaryAudio: [],
    secondaryVideo: [],
  };
}

/** A cell's clip id: `V`, the title set number in two digits and the cell's entry in the cell address table in four. */
function clipIdOf(vtsNumber: number, vts: Vts, pgc: Pgc, cell: number): string {
  const position = pgc.cellPositions[cell];
  const address = vts.cellAddresses.findIndex((a) => a.vobId === position?.vobId && a.cellId === position.cellId);
  // a cell the address table doesn't list still gets an id of its own, from its VOB and cell ids
  const number = address >= 0 ? String(address + 1).padStart(4, '0') : `-${position?.vobId ?? 0}-${position?.cellId ?? 0}`;
  return `V${String(vtsNumber).padStart(2, '0')}${number}`;
}

/** Blu-ray's still mode for a cell's still time: 0 none, 1 for that many seconds, 2 until the user acts (255). */
function stillOf(cell: DvdCell): { stillMode: number; stillTime: number } {
  if (cell.stillTime === 0) return { stillMode: 0, stillTime: 0 };
  if (cell.stillTime === 255) return { stillMode: 2, stillTime: 0 };
  return { stillMode: 1, stillTime: cell.stillTime };
}

/** Plays the first angle only: a cell of an angle block counts when it is the block's first. */
const firstAngle = (cell: DvdCell): boolean => cell.blockType !== 1 || cell.blockMode === 1;

/** One cell a title plays, in play item order. @internal */
export interface DvdTitleCell {
  /** The PGC (1-based, in the title set's PGCIT) the cell belongs to. */
  readonly pgcn: number;
  /** The cell's index (0-based) in its PGC. */
  readonly cellIndex: number;
  /** The cell's playback information: its sectors and its playing time. */
  readonly cell: DvdCell;
  /** The playing time of the PGC's cells before it (first angle only), in microseconds: where the cell starts in the PGC's time map. */
  readonly pgcStartUs: number;
}

/** The cells one title plays, as `dvdTitleCells` gives them. @internal */
export interface DvdTitleCells {
  /** The title set (1-based) whose VOB files hold the cells. */
  readonly vtsNumber: number;
  /** The cells, one per play item of the title's playlist, in order. */
  readonly cells: readonly DvdTitleCell[];
}

/** The cells of one title's PGCs, first angle only, in the order its chapters name the PGCs; null when they don't resolve. */
function titleCells(title: DvdTitle, dvd: Dvd): { vts: Vts; ptts: readonly DvdPtt[]; cells: DvdTitleCell[] } | null {
  const vts = dvd.titleSets[title.vtsNumber - 1];
  const ptts = vts?.titles[title.vtsTitleNumber - 1];
  if (!vts || !ptts || ptts.length === 0) return null;
  // the title's PGCs in the order its chapters name them
  const chain = [...new Set(ptts.map((p) => p.pgcn))];
  const cells: DvdTitleCell[] = [];
  for (const pgcn of chain) {
    const pgc = vts.pgcs[pgcn - 1]?.pgc;
    if (!pgc) continue;
    let pgcStartUs = 0;
    pgc.cells.forEach((cell, cellIndex) => {
      if (!firstAngle(cell)) return;
      cells.push({ pgcn, cellIndex, cell, pgcStartUs });
      pgcStartUs += cell.playbackTimeUs;
    });
  }
  return { vts, ptts, cells };
}

/** One title as a playlist, or null when its title set, chapters or cells don't resolve. */
function titleMpls(title: DvdTitle, dvd: Dvd): Mpls | null {
  const found = titleCells(title, dvd);
  if (!found || found.cells.length === 0) return null;
  const { vts, ptts, cells } = found;
  const playItems: PlayItem[] = [];
  const itemAt = new Map<string, number>(); // `pgcn:cell` (0-based cell) to its play item
  for (const { pgcn, cellIndex, cell } of cells) {
    const pgc = vts.pgcs[pgcn - 1]!.pgc;
    itemAt.set(`${pgcn}:${cellIndex}`, playItems.length);
    playItems.push({
      clipId: clipIdOf(title.vtsNumber, vts, pgc, cellIndex),
      codecId: 'VOB ',
      connectionCondition: cell.seamless ? 5 : 1,
      stcId: 0,
      inTime: 0,
      outTime: Math.max(1, usToTicks45(cell.playbackTimeUs)),
      uoMask: new Uint8Array(8),
      ...stillOf(cell),
      isMultiAngle: false,
      angleCount: 1,
      angleClipIds: [],
      stn: stnOf(pgc, vts.attributes),
    });
  }
  const marks: PlayListMark[] = [];
  for (const { pgcn, pgn } of ptts) {
    const pgc = vts.pgcs[pgcn - 1]!.pgc;
    // a program entering a later angle's cell starts at the next cell played
    let item: number | undefined;
    for (let c = pgc.programs[pgn - 1]! - 1; item === undefined && c < pgc.cells.length; c++) item = itemAt.get(`${pgcn}:${c}`);
    if (item !== undefined) marks.push({ type: 1, playItemRef: item, time: 0, entryEsPid: VIDEO_STREAM_ID, duration: 0 });
  }
  return { version: '0000', playbackType: 1, uoMask: new Uint8Array(8), playItems, subPaths: [], marks };
}

/**
 * The cells a title playlist (`T01` on, as `dvdPlaylists` names them) plays, one per play item and in the same order,
 * with the title set that holds them; null for an id that names no title or a title that doesn't resolve.
 * @internal
 */
export function dvdTitleCells(dvd: Dvd, playlistId: string): DvdTitleCells | null {
  const m = /^T(\d{2,})$/.exec(playlistId);
  const title = m ? dvd.vmg.titles[Number(m[1]) - 1] : undefined;
  if (!title) return null;
  const found = titleCells(title, dvd);
  return found && found.cells.length > 0 ? { vtsNumber: title.vtsNumber, cells: found.cells } : null;
}

/**
 * The disc's titles as synthetic playlists, one per title the disc's TT_SRPT lists (ids `T01` on, by title number):
 * a play item per cell of the title's PGCs (first angle only), each 0 to the cell's playing time in 45 kHz ticks, its
 * clip id `V<title set><cell address entry>`, condition 5 after a seamless cell, the cell's still, and the PGC's
 * stream table (`DvdStreamEntry`, with DVD LPCM and subpictures under `CODING_DVD_LPCM` and `CODING_DVD_SUBPICTURE`,
 * AC-3 as 0x81 and DTS as 0x82); an entry mark per chapter. A title whose title set, chapters or cells don't resolve
 * is left out. The summaries list the longest title first, then by length and id.
 * @example ../examples/dvd-playlists.ts
 */
export function dvdPlaylists(dvd: Dvd): { playlists: Map<string, Mpls>; summaries: DvdPlaylistSummary[] } {
  const playlists = new Map<string, Mpls>();
  const summaries: DvdPlaylistSummary[] = [];
  dvd.vmg.titles.forEach((title, i) => {
    const mpls = titleMpls(title, dvd);
    if (!mpls) return;
    const id = dvdTitleId(i + 1);
    playlists.set(id, mpls);
    summaries.push({
      id,
      durationUs: ticks45ToUs(mpls.playItems.reduce((sum, p) => sum + p.outTime - p.inTime, 0)),
      chapterCount: mpls.marks.length,
      clipIds: [...new Set(mpls.playItems.map((p) => p.clipId))],
      playable: true,
      missingPaths: [],
      looped: false,
    });
  });
  summaries.sort((a, b) => b.durationUs - a.durationUs || a.id.localeCompare(b.id));
  return { playlists, summaries };
}
