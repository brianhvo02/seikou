import { parseBdid, type BdidData } from '@seikou/bdmv/bdid-parser';
import { parseClpi, type Clpi } from '@seikou/bdmv/clpi-parser';
import { indexUsesBdj, parseIndex, type IndexBdmv } from '@seikou/bdmv/index-parser';
import { parseMovieObjects, type MovieObjects } from '@seikou/bdmv/mobj-parser';
import { MarkType, parseMpls, type Mpls } from '@seikou/bdmv/mpls-parser';
import { parseSoundBdmv, type SoundData } from '@seikou/bdmv/sound-parser';
import { ALIGNED_UNIT_SIZE, SOURCE_PACKET_SIZE } from '@seikou/bdmv/demux/constants';
import { ParseError } from '@seikou/bdmv/byte-reader';
import { ticks45ToUs } from '../util/time';
import { DiscError, readWhole, type ByteSource } from '@seikou/bdmv/byte-source';
import { chooseMainTitle, hasRepeatedSegments } from './main-title';
import { DvdParseError, dvdPlaylists, openDvd, type Dvd } from '@seikou/dvd';
import { HdDvdParseError } from '@seikou/hddvd/error';
import { hddvdNames, hddvdPlaylists } from '@seikou/hddvd/model';
import { HdDvdStandardContentError, openHdDvd, type HdDvd } from '@seikou/hddvd/open-hddvd';
import { detectVcd } from '@seikou/vcd/detect';
import { VcdMissingFileError, VcdParseError } from '@seikou/vcd/error';
import { vcdPlaylists, vcdTrackOf } from '@seikou/vcd/model';
import { openVcd, type VcdDisc } from '@seikou/vcd/open-vcd';
import { VCD_TABLE_PATH } from '@seikou/vcd/table';
import { SacdParseError } from '@seikou/sacd/error';
import { isSacdImage, SECTOR } from '@seikou/sacd/image';
import { openSacd, sacdPlaylists, type SacdDisc } from '@seikou/sacd/model';
import { frameTimes } from '@seikou/sacd/sound';
import { SACD_TABLES_MAX_BYTES, SACD_TABLES_PATH } from '@seikou/sacd/tables-pack';
import { MULTIPLE_IMAGES } from './paths';

const INDEX_PATH = 'BDMV/INDEX.BDMV';
const MOVIE_OBJECT_PATH = 'BDMV/MOVIEOBJECT.BDMV';
const SOUND_PATH = 'BDMV/AUXDATA/SOUND.BDMV';
/** A DVD's video manager, and its backup. */
const DVD_VMG_PATHS = ['VIDEO_TS/VIDEO_TS.IFO', 'VIDEO_TS/VIDEO_TS.BUP'];
/** bdid_get: id.bdmv, then its backup. */
const BDID_PATHS = ['CERTIFICATE/ID.BDMV', 'CERTIFICATE/BACKUP/ID.BDMV'];

/**
 * The copy of a `BDMV` file in `BDMV/BACKUP`. A disc carries copies of `index.bdmv`, `MovieObject.bdmv`, the playlists
 * and the clip information there, for a player to read when the file itself can't be.
 */
const backupPath = (path: string): string => `BDMV/BACKUP/${path.slice('BDMV/'.length)}`;
/** The file or its backup copy is on the disc. */
const onDisc = (source: ByteSource, path: string): boolean => source.exists(path) || source.exists(backupPath(path));

/**
 * Reads and parses a `BDMV` file, and its copy in `BDMV/BACKUP` when the file is missing, can't be read or doesn't
 * parse. `backup` says the copy was used. When both fail, the error is the file's own.
 */
async function readWithBackup<T>(source: ByteSource, path: string, parse: (bytes: Uint8Array) => T): Promise<{ readonly value: T; readonly backup: boolean }> {
  const copy = backupPath(path);
  if (!source.exists(path) && source.exists(copy)) return { value: parse(await readWhole(source, copy)), backup: true };
  try {
    return { value: parse(await readWhole(source, path)), backup: false };
  } catch (err) {
    if (!source.exists(copy)) throw err;
    try {
      return { value: parse(await readWhole(source, copy)), backup: true };
    } catch {
      throw err;
    }
  }
}

/** `readWithBackup` over several files at once; a failure is an `Error` in the file's place. */
async function readAllWithBackup<T>(source: ByteSource, paths: readonly string[], parse: (bytes: Uint8Array) => T): Promise<Array<{ readonly value: T; readonly backup: boolean } | Error>> {
  const results = await Promise.allSettled(paths.map((path) => readWithBackup(source, path, parse)));
  return results.map((r) => (r.status === 'fulfilled' ? r.value : r.reason instanceof Error ? r.reason : new Error(String(r.reason))));
}

const FROM_BACKUP = 'was read from BDMV/BACKUP.';

/** The disc path of playlist `id` (its file name without extension, such as `00001`). Paths are upper case, as `FileSource` keys them. */
export const playlistPath = (id: string): string => `BDMV/PLAYLIST/${id}.MPLS`;
/** The disc path of clip `clipId`'s CLPI file (clip information: stream attributes and the EP map). */
export const clipInfoPath = (clipId: string): string => `BDMV/CLIPINF/${clipId}.CLPI`;
/** The disc path of clip `clipId`'s M2TS file (the transport stream). */
export const streamPath = (clipId: string): string => `BDMV/STREAM/${clipId}.M2TS`;

/** What the title picker needs to know about one playlist (MPLS file) without parsing it again. */
export interface PlaylistSummary {
  /** The MPLS file name without extension, such as `00001`. */
  readonly id: string;
  /** Sum of the play items' out minus in times, in microseconds. */
  readonly durationUs: number;
  /** Number of chapter (entry) marks. */
  readonly chapterCount: number;
  /** The distinct clips its play items use, in first-use order. */
  readonly clipIds: readonly string[];
  /** Its first play item has a video stream and every clip's CLPI and M2TS file exist. */
  readonly playable: boolean;
  /** The CLPI and M2TS paths of its clips that are not on the disc. */
  readonly missingPaths: readonly string[];
  /** Plays one segment more than twice (a maze or loop playlist); never chosen as the main feature. */
  readonly looped: boolean;
  /** The title's name as an HD DVD's playlist gives it; other discs name no titles. */
  readonly name?: string;
}

/**
 * Everything the engine reads from a disc's metadata files when it opens it. A DVD, an HD DVD and a Video CD are
 * modelled as a Blu-ray: the titles (a Video CD's tracks) are synthetic playlists (`T01` on, from `@seikou/dvd`'s
 * `dvdPlaylists`, `@seikou/hddvd`'s `hddvdPlaylists` and `@seikou/vcd`'s `vcdPlaylists`), the index a stub with no
 * titles, and there are no clips, movie objects or sounds.
 */
export interface DiscModel {
  /** The disc's format: a Blu-ray (`BDMV`), a DVD (`VIDEO_TS`), an HD DVD (`HVDVD_TS`), a Video CD or a Super Video CD (an image by its cue sheet, or a copied `MPEGAV` or `MPEG2` folder), or a Super Audio CD (an `.iso` image). */
  readonly format: 'bdmv' | 'dvd' | 'hddvd' | 'vcd' | 'svcd' | 'sacd';
  /** A DVD's parsed IFO files; absent otherwise. */
  readonly dvd?: Dvd;
  /** An HD DVD's playlist and clips; absent otherwise. */
  readonly hddvd?: HdDvd;
  /** A Video CD's or Super Video CD's tracks; absent otherwise. */
  readonly vcd?: VcdDisc;
  /** A Super Audio CD's image: its album title, areas and tracks; absent otherwise. */
  readonly sacd?: SacdDisc;
  /** The parsed `index.bdmv`: the titles and their objects (for a DVD, a stub with no titles). */
  readonly index: IndexBdmv;
  /** The index names a BD-J object (`indexUsesBdj`). */
  readonly usesBdj: boolean;
  /** Every playlist that parsed, by id (MPLS file name without extension). */
  readonly playlists: ReadonlyMap<string, Mpls>;
  /** The main feature first (libbluray's choice among playable playlists; a DVD's longest title), then the rest longest first, loops last. */
  readonly summaries: readonly PlaylistSummary[];
  /** CLPI of every clip the playlists use, for the HDMV navigator's packet positions; empty for discs without MovieObject.bdmv. */
  readonly clips: ReadonlyMap<string, Clpi>;
  /** null when MovieObject.bdmv is missing or damaged. */
  readonly movieObjects: MovieObjects | null;
  /** BDMV/AUXDATA/sound.bdmv (menu sounds); null when absent or damaged. */
  readonly sounds: SoundData | null;
  /** Problems that did not stop the open, such as a playlist that failed to parse. */
  readonly warnings: readonly string[];
}

/**
 * Reads a disc's metadata. A disc with `BDMV/index.bdmv` is a Blu-ray; one without it but with
 * `VIDEO_TS/VIDEO_TS.IFO` (or its `.BUP`) is a DVD, whose IFO files are read (`openDvd`) and its titles made playlists,
 * and a DVD whose IFOs don't parse throws `DiscError` `not-bdmv`. One with neither but with an `HVDVD_TS` folder is an HD
 * DVD: its playlist and time maps are read (`openHdDvd`) and its titles made playlists; a standard content one throws
 * `hddvd-standard`, a playlist that doesn't parse `not-bdmv`. One with none of those but a cue sheet at its root, or an
 * `MPEGAV` or `MPEG2` folder of stream files, is opened as a Video CD (`openVcd`): each track is a playlist; an image
 * that is no Video CD throws `not-bdmv`, one whose first track's file is missing `missing-file`. One with none of those
 * but one `.iso` image at its root that is a Super Audio CD (or has the tables pack a NAS sends beside it) is opened as an
 * album (`openSacd`): one playlist whose chapters are the tracks and whose audio streams are the areas; an image cut
 * short, one whose sound doesn't parse (still encrypted) or one at another sampling rate throws `not-bdmv`, one that is
 * no Super Audio CD throws `not-bdmv` saying to open it with Open disc image, and two images throw `multiple-discs`
 * saying to pick one that way. For a Blu-ray it reads `index.bdmv`, every playlist,
 * `MovieObject.bdmv` (with the CLPI files its navigator needs), the menu sounds and the disc id, then checks that the main playlist's first clip is readable. Reads are issued
 * together. A file that is missing, can't be read or is damaged is read from its copy in `BDMV/BACKUP` (index,
 * `MovieObject.bdmv`, playlists and clip info), with a warning. It throws `DiscError` with code `not-bdmv` (no index or no playlists, or a damaged index), `encrypted` or
 * `unreadable-stream` (the main clip's packets are not clear MPEG-TS), and passes on a failed read of the source. A
 * damaged playlist or `MovieObject.bdmv` becomes a warning; damaged menu sounds or clip info are skipped silently.
 * Runs on the engine worker.
 * @example ../../examples/open-disc.ts
 */
export async function openDisc(source: ByteSource): Promise<DiscModel> {
  if (!onDisc(source, INDEX_PATH)) {
    if (DVD_VMG_PATHS.some((p) => source.exists(p))) return openDvdDisc(source);
    if (source.list('HVDVD_TS').length > 0) return openHdDvdDisc(source);
    if (detectVcd(source)) return openVcdDisc(source);
    const images = source.list('').filter((name) => /\.iso$/i.test(name));
    if (images.length > 1) throw new DiscError('multiple-discs', MULTIPLE_IMAGES, images);
    const image = images[0];
    if (image !== undefined && (source.exists(SACD_TABLES_PATH) || (await isSacdImage((offset, length) => source.read(image, offset, length), source.size(image))))) {
      return openSacdDisc(source, image);
    }
    // another kind of image (a Blu-ray's, a DVD's) opens through the image button, which reads its file system
    if (image !== undefined && !onDisc(source, INDEX_PATH)) throw new DiscError('not-bdmv', IMAGE_NOT_SACD, [image]);
  }
  const playlistFiles = [...new Set([...source.list('BDMV/PLAYLIST'), ...source.list(backupPath('BDMV/PLAYLIST'))])]
    .filter((name) => name.endsWith('.MPLS'))
    .sort();
  const missing: string[] = [];
  if (!onDisc(source, INDEX_PATH)) missing.push(INDEX_PATH);
  if (playlistFiles.length === 0) missing.push('BDMV/PLAYLIST/*.MPLS');
  if (missing.length > 0) throw new DiscError('not-bdmv', 'This folder is not a Blu-ray (BDMV), DVD (VIDEO_TS), HD DVD (HVDVD_TS), Video CD or Super Audio CD backup.', missing);

  const warnings: string[] = [];
  let index: IndexBdmv;
  try {
    const read = await readWithBackup(source, INDEX_PATH, parseIndex);
    index = read.value;
    if (read.backup) warnings.push(`index.bdmv ${FROM_BACKUP}`);
  } catch (err) {
    if (err instanceof ParseError) throw new DiscError('not-bdmv', `index.bdmv is damaged: ${err.message}`, [INDEX_PATH]);
    throw err;
  }

  const playlists = new Map<string, Mpls>();
  // all reads go out at once (a disc can have hundreds of small files); the results are taken in name order
  const ids = playlistFiles.map((name) => name.slice(0, -'.MPLS'.length));
  const playlistReads = await readAllWithBackup(source, ids.map(playlistPath), parseMpls);
  for (const [i, id] of ids.entries()) {
    const read = playlistReads[i]!;
    if (read instanceof ParseError) {
      warnings.push(`Skipped playlist ${id}: ${read.message}`);
    } else if (read instanceof Error) {
      throw read;
    } else {
      playlists.set(id, read.value);
      if (read.backup) warnings.push(`Playlist ${id} ${FROM_BACKUP}`);
    }
  }

  let movieObjects: MovieObjects | null = null;
  if (onDisc(source, MOVIE_OBJECT_PATH)) {
    try {
      const read = await readWithBackup(source, MOVIE_OBJECT_PATH, parseMovieObjects);
      movieObjects = read.value;
      if (read.backup) warnings.push(`MovieObject.bdmv ${FROM_BACKUP}`);
    } catch (err) {
      if (!(err instanceof ParseError)) throw err;
      warnings.push(`MovieObject.bdmv is damaged and was ignored: ${err.message}`);
    }
  }

  let sounds: SoundData | null = null;
  if (source.exists(SOUND_PATH)) {
    try {
      sounds = parseSoundBdmv(await readWhole(source, SOUND_PATH));
    } catch (err) {
      if (!(err instanceof ParseError)) throw err;
    }
  }

  const usesBdj = indexUsesBdj(index);

  const clips = new Map<string, Clpi>();
  if (movieObjects) {
    const clipIds = [...new Set([...playlists.values()].flatMap((p) => p.playItems.map((i) => i.clipId)))].filter((id) => onDisc(source, clipInfoPath(id)));
    const clipReads = await readAllWithBackup(source, clipIds.map(clipInfoPath), parseClpi);
    for (const [i, clipId] of clipIds.entries()) {
      const read = clipReads[i]!;
      if (read instanceof ParseError) continue;
      if (read instanceof Error) throw read;
      clips.set(clipId, read.value);
      if (read.backup) warnings.push(`Clip info ${clipId} ${FROM_BACKUP}`);
    }
  }

  const all = [...playlists].map(([id, mpls]) => summarize(source, id, mpls));
  const mainId = chooseMainTitle(all.filter((s) => s.playable).map((s) => ({ id: s.id, mpls: playlists.get(s.id) as Mpls })));
  const rank = (s: PlaylistSummary): number => (s.id === mainId ? 0 : s.looped ? 2 : 1);
  const summaries = all.sort((a, b) => rank(a) - rank(b) || b.durationUs - a.durationUs || a.id.localeCompare(b.id));
  const main = summaries.find((s) => s.playable);
  if (main) await checkStreamReadable(source, main.clipIds[0]);
  return { format: 'bdmv', index, usesBdj, playlists, summaries, clips, movieObjects, sounds, warnings };
}

/** The index of a disc without one (a DVD): no titles, and First Play and Top Menu that run nothing. */
const EMPTY_INDEX: IndexBdmv = {
  version: '0000',
  appInfo: { initialOutputModePreference: 0, contentExistFlag: false },
  firstPlay: { kind: 'unknown', objectType: 0 },
  topMenu: { kind: 'unknown', objectType: 0 },
  titles: [],
};

/** Opens a DVD: its IFO files (with the `.BUP` fallback) and its titles as playlists, the longest title first. */
async function openDvdDisc(source: ByteSource): Promise<DiscModel> {
  let dvd: Dvd;
  try {
    dvd = await openDvd((path) => readWhole(source, path));
  } catch (err) {
    if (err instanceof DvdParseError) throw new DiscError('not-bdmv', `This DVD's IFO files are damaged: ${err.message}`, [DVD_VMG_PATHS[0]!]);
    throw err;
  }
  const { playlists, summaries } = dvdPlaylists(dvd);
  return { format: 'dvd', dvd, index: EMPTY_INDEX, usesBdj: false, playlists, summaries, clips: new Map(), movieObjects: null, sounds: null, warnings: [...(dvd.warnings ?? [])] };
}

/**
 * Opens an HD DVD: its playlist and each clip's time map, and its titles as playlists, the longest playable title
 * first. A clip that can't be opened is a warning, and its titles are listed as unplayable.
 */
async function openHdDvdDisc(source: ByteSource): Promise<DiscModel> {
  let hddvd: HdDvd;
  try {
    hddvd = await openHdDvd(source);
  } catch (err) {
    if (err instanceof HdDvdStandardContentError) {
      throw new DiscError('hddvd-standard', 'This HD DVD is a standard content disc, which Seikō does not play yet.', ['ADV_OBJ/VPLST000.XPL']);
    }
    if (err instanceof HdDvdParseError) throw new DiscError('not-bdmv', `This HD DVD's playlist is damaged: ${err.message}`, ['ADV_OBJ']);
    throw err;
  }
  const { playlists, summaries } = hddvdPlaylists(hddvd);
  const named = summaries.map((summary): PlaylistSummary => {
    const name = hddvdNames(hddvd, summary.id)?.title;
    return name ? { ...summary, name } : summary;
  });
  return { format: 'hddvd', hddvd, index: EMPTY_INDEX, usesBdj: false, playlists, summaries: named, clips: new Map(), movieObjects: null, sounds: null, warnings: [...hddvd.warnings] };
}

/** The most a Video CD's track table is read at (99 tracks with their entries stay far under it). */
const MAX_TABLE_BYTES = 1024 * 1024;

/**
 * Opens a Video CD or Super Video CD: each track a playlist, in disc order, named "Track 1" on as a player counts
 * them (the disc's track 2 is its first). A track that can't be played is listed so, with a warning. A source that
 * holds the image's track table (a NAS sends one with a disc's manifest) is opened from it, with no read of the tracks.
 */
async function openVcdDisc(source: ByteSource): Promise<DiscModel> {
  let vcd: VcdDisc;
  try {
    const table = source.exists(VCD_TABLE_PATH) && source.size(VCD_TABLE_PATH) <= MAX_TABLE_BYTES ? await source.read(VCD_TABLE_PATH, 0, source.size(VCD_TABLE_PATH)) : undefined;
    vcd = await openVcd(source, table);
  } catch (err) {
    if (err instanceof VcdMissingFileError) throw new DiscError('missing-file', `${err.message} Put the image's files in one folder and open it again.`, [err.file]);
    if (err instanceof VcdParseError) throw new DiscError('not-bdmv', `This disc image is not a Video CD or Super Video CD that Seikō can play: ${err.message}`);
    throw err;
  }
  const { playlists, summaries } = vcdPlaylists(vcd);
  const named = summaries.map((summary): PlaylistSummary => ({ ...summary, name: `Track ${(vcdTrackOf(summary.id) ?? 2) - 1}` }));
  return { format: vcd.kind, vcd, index: EMPTY_INDEX, usesBdj: false, playlists, summaries: named, clips: new Map(), movieObjects: null, sounds: null, warnings: [...vcd.warnings] };
}

/** The only sampling rate code the format has: 2.8224 MHz, 64 times 44.1 kHz. */
const SACD_RATE_CODE = 4;
/** The most channels an area can carry. */
const SACD_MAX_CHANNELS = 6;
/** Sound sectors read at the start of each area to tell a decrypted image from one that is not. */
const SACD_CHECK_SECTORS = 4;

/** What a picked folder holding one disc image that is not a Super Audio CD is told. */
const IMAGE_NOT_SACD = 'The selected folder holds a disc image that is not a Super Audio CD. Open the image itself with Open disc image.';
const SACD_CUT_SHORT = 'This Super Audio CD image is cut short.';
const SACD_UNREADABLE = "This Super Audio CD image can't be read. It may still be encrypted.";
const SACD_RATE = "This Super Audio CD uses a sampling rate Seikou doesn't play.";

/**
 * Opens a Super Audio CD image as an album: its tables (from the tables pack a NAS sends beside it, else the image), its
 * playlists from `sacdPlaylists`, and a check that each area's first sound sectors parse with a frame starting among
 * them, since an image that was never decrypted holds tables in the clear and sound that is not. An area in the other
 * plain DSD packing (frame format 3) opens when that check passes, with a warning. Every failure is one of three
 * messages: cut short (the package's `cut-short` code), a sampling rate other than 2.8224 MHz, and can't be read
 * (every other parse error, and a channel count outside 1 to 6); the package's own words never reach people.
 */
async function openSacdDisc(source: ByteSource, image: string): Promise<DiscModel> {
  let sacd: SacdDisc;
  try {
    const pack = source.exists(SACD_TABLES_PATH) && source.size(SACD_TABLES_PATH) <= SACD_TABLES_MAX_BYTES ? await readWhole(source, SACD_TABLES_PATH) : undefined;
    sacd = await openSacd(source, image, pack);
  } catch (err) {
    if (err instanceof SacdParseError) throw new DiscError('not-bdmv', err.code === 'cut-short' ? SACD_CUT_SHORT : SACD_UNREADABLE, [image]);
    throw err;
  }
  const warnings = [...sacd.warnings];
  for (const area of sacd.areas) {
    if (area.sampleRateCode !== SACD_RATE_CODE) throw new DiscError('not-bdmv', SACD_RATE, [image]);
    if (!Number.isInteger(area.channels) || area.channels < 1 || area.channels > SACD_MAX_CHANNELS) throw new DiscError('not-bdmv', SACD_UNREADABLE, [image]);
    const count = Math.min(SACD_CHECK_SECTORS, area.soundEnd - area.soundStart + 1);
    const bytes = await source.read(image, area.soundStart * SECTOR, count * SECTOR);
    if (bytes.length < count * SECTOR) throw new DiscError('not-bdmv', SACD_CUT_SHORT, [image]);
    let starts = 0;
    try {
      for (let k = 0; k < count; k++) starts += frameTimes(bytes.subarray(k * SECTOR, (k + 1) * SECTOR), area.frameFormat === 0).length;
    } catch (err) {
      if (err instanceof SacdParseError) throw new DiscError('not-bdmv', err.code === 'cut-short' ? SACD_CUT_SHORT : SACD_UNREADABLE, [image]);
      throw err;
    }
    if (starts === 0) throw new DiscError('not-bdmv', SACD_UNREADABLE, [image]);
    if (area.frameFormat === 3) warnings.push(`The ${area.kind} area's sound uses a packing that is untried in Seikou, so it may not play correctly.`);
  }
  const { playlists, summaries } = sacdPlaylists(sacd);
  const listed = summaries.map(({ id, name, durationUs, chapterCount, clipIds, playable, missingPaths, looped }): PlaylistSummary => ({ id, name, durationUs, chapterCount, clipIds, playable, missingPaths, looped }));
  return { format: 'sacd', sacd, index: EMPTY_INDEX, usesBdj: false, playlists, summaries: listed, clips: new Map(), movieObjects: null, sounds: null, warnings };
}

/**
 * index.bdmv (or its backup copy) read ahead of openDisc, so BD-J can start loading meanwhile; null when it is missing
 * or damaged (openDisc reports that).
 */
export async function peekIndex(source: ByteSource): Promise<IndexBdmv | null> {
  try {
    return onDisc(source, INDEX_PATH) ? (await readWithBackup(source, INDEX_PATH, parseIndex)).value : null;
  } catch {
    return null;
  }
}

/** bdid_get: the first of id.bdmv and its backup that reads and parses (bdj_org_id and bdj_disc_id); null when neither does. */
export async function readBdid(source: ByteSource): Promise<BdidData | null> {
  for (const path of BDID_PATHS) {
    if (!source.exists(path)) continue;
    try {
      return parseBdid(await readWhole(source, path));
    } catch {
      // libbluray's _bdid_get returns NULL on any failure and bdid_get tries the next file
    }
  }
  return null;
}

function summarize(source: ByteSource, id: string, mpls: Mpls): PlaylistSummary {
  const clipIds = [...new Set(mpls.playItems.map((p) => p.clipId))];
  const missingPaths = clipIds.flatMap((c) => [...(onDisc(source, clipInfoPath(c)) ? [] : [clipInfoPath(c)]), ...(source.exists(streamPath(c)) ? [] : [streamPath(c)])]);
  const duration45 = mpls.playItems.reduce((sum, p) => sum + Math.max(0, p.outTime - p.inTime), 0);
  const hasVideo = mpls.playItems.length > 0 && mpls.playItems[0].stn.video.some((v) => !v.subPath);
  return {
    id,
    durationUs: ticks45ToUs(duration45),
    chapterCount: mpls.marks.filter((m) => m.type === MarkType.ENTRY).length,
    clipIds,
    playable: hasVideo && missingPaths.length === 0,
    missingPaths,
    looped: hasRepeatedSegments(mpls),
  };
}

/**
 * Parses the CLPI files of `clipIds`, each from its copy in `BDMV/BACKUP` when the file is missing, can't be read or is
 * damaged. Throws `DiscError` `missing-file` when one is not on the disc at all, and otherwise the first failure in
 * the given order: the parser's `ParseError` for a damaged one (unlike `openDisc`, which skips those).
 */
export async function loadClips(source: ByteSource, clipIds: readonly string[]): Promise<Map<string, Clpi>> {
  for (const clipId of clipIds) {
    const path = clipInfoPath(clipId);
    if (!onDisc(source, path)) throw new DiscError('missing-file', `Missing clip info ${path}`, [path]);
  }
  const reads = await readAllWithBackup(source, clipIds.map(clipInfoPath), parseClpi);
  return new Map(clipIds.map((id, i) => {
    const read = reads[i]!;
    if (read instanceof Error) throw read;
    return [id, read.value];
  }));
}

/**
 * Encrypted aligned units keep only the first 16 bytes in the clear, so later packets lose their sync byte. The check
 * peeks: on a NAS disc a read would start read-ahead through a clip nothing plays yet, ahead of BD-J's own reads.
 */
export async function checkStreamReadable(source: ByteSource, clipId: string): Promise<void> {
  const path = streamPath(clipId);
  const bytes = await (source.peek ? source.peek(path, 0, ALIGNED_UNIT_SIZE) : source.read(path, 0, ALIGNED_UNIT_SIZE));
  const packets = Math.floor(bytes.length / SOURCE_PACKET_SIZE);
  let readable = packets > 0;
  for (let k = 0; k < packets && readable; k++) {
    if (bytes[k * SOURCE_PACKET_SIZE + 4] !== 0x47) readable = false;
  }
  if (readable) return;
  if (source.list('AACS').length > 0) {
    throw new DiscError('encrypted', 'This disc appears to be encrypted (AACS). Only decrypted backups are supported.', [path]);
  }
  throw new DiscError('unreadable-stream', 'The video stream could not be read. The backup may be damaged or encrypted.', [path]);
}
