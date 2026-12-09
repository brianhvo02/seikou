// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The names a remux run will write, worked out before it is queued: the release folder and each episode's file, from
 * the playlist, its CLPIs, the saved record and the Episodes page, and the clips' bytes at hand for `{audio}` and
 * `{video}`.
 */
import { basename, resolve } from 'node:path';
import { findEpBefore, stcSpnRange, type Clpi } from '@seikou/bdmv/clpi-parser';
import type { ByteRanges, ClipBytes } from '../disc/clip-range';
import { loadPlaylist, type Playlist, type PlaylistItem } from '../disc/playlist';
import { readRemuxRun } from '../encode';
import { addRange, readState, streamPathOf, type ByteRange } from '../nas/mirror';
import { checkReleasePart } from './release';
import { checkRemuxable, readFirstAudio, releaseNames } from './remux';
import { localReleaseFolders, type ReleaseFolders } from './release';
import { readVideoPicture } from './video-copy';

/**
 * One file of a previewed remux: the episode's number in the list, its absolute path, its extra's label (null for an
 * episode), and whether a file is at that path already (the run replaces it; false for a name with a token still to fill).
 */
export interface RemuxPreviewFile {
  readonly episode: number;
  readonly path: string;
  readonly extra: string | null;
  readonly exists: boolean;
}

/** The names a remux run will write. */
export interface RemuxPreview {
  /** The release folder, absolute; null when there is no release base to name it with yet. */
  readonly folder: string | null;
  /** Whether the folder is there already (named as it would be, or one `releasePaths` adopts), so the run adds to it. */
  readonly folderExists: boolean;
  /** The files in episode order. */
  readonly files: readonly RemuxPreviewFile[];
  /** The tail's tokens left as written because the bytes at hand did not fill them, as in `['{audio}']`. */
  readonly unfilled: readonly string[];
}

/** How much of a local clip a preview reads at each place it reads from: 16 MiB. */
const WINDOW_BYTES = 16 * 1024 * 1024;
/** An m2ts source packet's size. */
const SOURCE_PACKET_SIZE = 192;
/** How far before a start the run's audio and Dolby Vision reads begin, in 45 kHz ticks (1 s). */
const LEAD_45 = 45_000;

/** The ranges a preview may read of each clip, by its path. */
type Held = (path: string) => ByteRanges;

/**
 * The bytes of a local disc's clips a preview reads: `size` bytes from the start of each (its first PTS and PMT), and
 * `size` bytes from the EP entry at or before each play item's in-point and each wanted episode's first chapter, and
 * from the one a second before them (where the run's reads of its first audio frames, its picture and its Dolby Vision
 * layer begin), in the clip and in its enhancement layer's.
 */
function localWindows(playlist: Playlist, starts: readonly number[], size: number): Held {
  const head: ByteRange[] = [[0, size]];
  const windows = new Map<string, ByteRange[]>();
  const add = (path: string, clpi: Clpi, stcId: number, at45: number): void => {
    const map = clpi.epMaps[0];
    for (const t45 of [at45 - LEAD_45, at45]) {
      const ep = map && findEpBefore(map, Math.max(0, t45), stcSpnRange(clpi, stcId));
      const from = (ep?.spn ?? 0) * SOURCE_PACKET_SIZE;
      windows.set(path, addRange(windows.get(path) ?? head, from, from + size));
    }
  };
  const addItem = (item: PlaylistItem, at45: number): void => {
    add(item.m2tsPath, item.clpi, item.stcId, at45);
    const el = item.enhancementLayer;
    if (el) add(el.m2tsPath, el.clpi, el.stcId, at45);
  };
  for (const item of playlist.items) addItem(item, item.inTime45);
  for (const chapter of starts) {
    const mark = playlist.chapters[chapter - 1];
    const item = mark === undefined ? undefined : playlist.items[mark.itemIndex];
    if (mark !== undefined && item !== undefined) addItem(item, mark.time45);
  }
  return (path) => windows.get(path) ?? head;
}

/** The bytes a NAS mirror's `fetch.json` says it holds of each clip in `discDir`; none when it records none. */
async function mirrorWindows(discDir: string): Promise<Held> {
  const state = await readState(discDir);
  const none: ByteRanges = [];
  return (path) => state?.ranges[streamPathOf(basename(path))] ?? none;
}

/**
 * `read` through `held`, answering null when it rejects after wanting bytes `held` did not give (the stream is not
 * read for want of bytes) and rejecting as it does otherwise, so a refusal the run would make comes through. Running
 * out is tracked for the whole call, so a read past a window anywhere in it leaves the tokens unfilled, even when the
 * rejection came from something else.
 */
async function orUnread<T>(held: Held, read: (bytes: ClipBytes) => Promise<T>): Promise<T | null> {
  let ranOut = false;
  try {
    return await read({ held, ranOut: () => (ranOut = true) });
  } catch (e) {
    if (ranOut) return null;
    throw e;
  }
}

/** A token the naming leaves as written when the bytes at hand do not fill it. */
const UNFILLED_TOKEN = /\{(?:audio|video)\}/;

/** Whether `file` (below the release root) is among the folders' files; a name with a token still to fill names no file the run writes, so it is never there. */
function fileThere(listed: { name: string; files: string[] }[], folder: string, file: string): boolean {
  if (UNFILLED_TOKEN.test(file)) return false;
  const prefix = `${folder}/`;
  return file.startsWith(prefix) && (listed.find((f) => f.name === folder)?.files.includes(file.slice(prefix.length)) ?? false);
}

/**
 * The names `encodeEpisodes` with `remux` writes for these options (`base` and `tail` as `--release` and `--tail`
 * take them, the extras from the Episodes page), through the same naming (`releaseNames`, `releasePaths`): a folder
 * that differs only in `{audio}` is adopted as the run adopts it. The episode numbers, the extras and `{res}` come from
 * the playlist, its CLPIs, the saved record and the Episodes page, as `checkRemuxRun` reads them. Each episode is
 * then planned alone and its `{audio}` and `{video}` read by the run's own readers (`readFirstAudio`,
 * `readVideoPicture`) from the bytes at hand only: on a local disc at most `windowBytes` (16 MiB) from the start of
 * each clip, each play item's in-point and each episode's first chapter (see `localWindows`), and with `headsOnly` (a
 * NAS mirror) only what its `fetch.json` says is here, never fetching. A token that runs out of bytes is left as
 * written and listed in `unfilled`, for that episode alone. Each file says whether it is there already (`exists`), so
 * the run would replace it. Throws what the run throws for these inputs: before
 * reading a clip `EpisodeSpecError`, `RemuxNameError`, `RemuxUnsupportedError` and the record's errors, and from the
 * bytes it reads `RemuxCutError` (an HEVC episode that does not start on a key frame: an H.264 episode's picture is
 * not read, so its cut is checked only when the run writes it), `ProbeError`, `PmtError` and any other failure that
 * did not come from running out of bytes.
 */
export async function previewRemux(o: {
  discDir: string;
  playlistId: string;
  episodes: string;
  outDir: string;
  /** Where the release folders are read from, for the names and for which files are there; the folders of `outDir` by default. */
  folders?: ReleaseFolders;
  base: string;
  tail: string;
  dataDir: string;
  headsOnly: boolean;
  /** How much a local disc's clips are read at each place (16 MiB); tests make it smaller than their clips. */
  windowBytes?: number;
  /** The run carries a second disc's dub: names get `Dual-Audio.` as the run's do (an extra's file excepted). */
  dualAudio?: boolean;
}): Promise<RemuxPreview> {
  // The parts are checked before anything is read; the naming checks them again with the rest.
  checkReleasePart(o.base, 'release');
  checkReleasePart(o.tail, 'tail');
  const discDir = resolve(o.discDir);
  const outDir = resolve(o.outDir);
  const run = await readRemuxRun({ discDir, playlistId: o.playlistId, episodes: o.episodes, dataDir: o.dataDir, noSubtitles: false });
  // What the run refuses from the playlist alone is refused before any clip is read, as the run does.
  for (const { plan, audio } of run.shapes) checkRemuxable(plan, audio);
  const starts = run.shapes.flatMap((s) => s.plan.chapters.slice(0, 1).map((c) => c.playlistChapter));
  const held = o.headsOnly ? await mirrorWindows(discDir) : localWindows(await loadPlaylist(discDir, o.playlistId), starts, o.windowBytes ?? WINDOW_BYTES);
  const episodes = [];
  for (const shape of run.shapes) {
    const lead = shape.audio[0];
    const episode = await orUnread(held, (bytes) => run.plan(shape.plan.index, bytes));
    const first = episode === null ? (lead === undefined ? undefined : null) : await orUnread(held, (bytes) => readFirstAudio(episode, bytes));
    const picture = episode === null ? null : await orUnread(held, (bytes) => readVideoPicture(episode.plan, episode.firstFramePlaylistUs, bytes));
    episodes.push({ ...shape, streams: { first, picture } });
  }
  const folders = o.folders ?? localReleaseFolders(outDir);
  const names = await releaseNames({ folders, base: o.base, tail: o.tail, extras: {}, info: run.info, episodes, dualAudio: o.dualAudio === true });
  const listed = await folders.list();
  const files = [...names].sort(([a], [b]) => a - b).map(([episode, n]): RemuxPreviewFile => ({ episode, path: resolve(outDir, n.file), extra: n.extra, exists: fileThere(listed, n.folder, n.file) }));
  const first = names.values().next().value;
  const folderName = first?.folder ?? `${o.base}.${o.tail}`;
  const folder = resolve(outDir, folderName);
  const folderExists = listed.some((f) => f.name === folderName);
  const unfilled = [
    ...(o.tail.includes('{audio}') && episodes.some((e) => e.streams.first === null) ? ['{audio}'] : []),
    ...(o.tail.includes('{video}') && episodes.some((e) => e.streams.picture === null) ? ['{video}'] : []),
  ];
  return { folder, folderExists, files, unfilled };
}
