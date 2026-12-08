// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The names a remux run will write, worked out before it is queued: the release folder and each episode's file, from
 * the playlist, its CLPIs, the saved record and the Episodes page, and the clips' bytes at hand for `{audio}` and
 * `{video}`.
 */
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { findEpBefore, stcSpnRange, type Clpi } from '@seikou/bdmv/clpi-parser';
import type { ByteRanges, ClipBytes } from '../disc/clip-range';
import { loadPlaylist, type Playlist } from '../disc/playlist';
import { readRemuxRun } from '../encode';
import { addRange, readState, streamPathOf, type ByteRange } from '../nas/mirror';
import { checkReleasePart } from './release';
import { readReleaseStreams, releaseNames } from './remux';

/** One file of a previewed remux: the episode's number in the list, its absolute path, and its extra's label (null for an episode). */
export interface RemuxPreviewFile {
  readonly episode: number;
  readonly path: string;
  readonly extra: string | null;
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

/** How much of a local clip a preview reads from the start of a play item it plays, and from the clip's start: 16 MiB. */
const WINDOW_BYTES = 16 * 1024 * 1024;
/** An m2ts source packet's size. */
const SOURCE_PACKET_SIZE = 192;
/** How far before a play item's in-point the window starts, in 45 kHz ticks (1 s), as an episode's audio is read. */
const LEAD_45 = 45_000;

/**
 * The bytes of a local disc's clips a preview reads: the first 16 MiB of each (its first PTS and PMT), and 16 MiB from
 * the EP entry a second before each play item's in-point (its first audio frames and picture), in its own clip and in
 * its Dolby Vision enhancement layer's.
 */
function localWindows(playlist: Playlist): ClipBytes {
  const head: ByteRange[] = [[0, WINDOW_BYTES]];
  const windows = new Map<string, ByteRange[]>();
  const add = (path: string, clpi: Clpi, stcId: number, in45: number): void => {
    const map = clpi.epMaps[0];
    const ep = map && findEpBefore(map, Math.max(0, in45 - LEAD_45), stcSpnRange(clpi, stcId));
    const from = (ep?.spn ?? 0) * SOURCE_PACKET_SIZE;
    windows.set(path, addRange(windows.get(path) ?? head, from, from + WINDOW_BYTES));
  };
  for (const item of playlist.items) {
    add(item.m2tsPath, item.clpi, item.stcId, item.inTime45);
    const el = item.enhancementLayer;
    if (el) add(el.m2tsPath, el.clpi, el.stcId, item.inTime45);
  }
  return (path) => windows.get(path) ?? head;
}

/** The bytes a NAS mirror's `fetch.json` says it holds of each clip in `discDir`; none when it records none. */
async function mirrorWindows(discDir: string): Promise<ClipBytes> {
  const state = await readState(discDir);
  const none: ByteRanges = [];
  return (path) => state?.ranges[streamPathOf(basename(path))] ?? none;
}

/**
 * The names `encodeEpisodes` with `remux` writes for these options (`base` and `tail` as `--release` and `--tail`
 * take them, the extras from the Episodes page), through the same naming (`releaseNames`, `releasePaths`): a folder
 * that differs only in `{audio}` is adopted as the run adopts it. The episode numbers, the extras and `{res}` come from
 * the playlist, its CLPIs, the saved record and the Episodes page, as `checkRemuxRun` reads them. `{audio}` and
 * `{video}` are read by the run's own readers (`readReleaseStreams`) from the bytes at hand only: on a local disc at
 * most 16 MiB from each play item's in-point, and with `headsOnly` (a NAS mirror) only what its `fetch.json` says is
 * here, never fetching. A token they do not give is left as written and listed in `unfilled`. Throws what the run
 * throws for these inputs before writing: `EpisodeSpecError`, `RemuxNameError`, `RemuxUnsupportedError` and the
 * record's errors.
 */
export async function previewRemux(o: {
  discDir: string;
  playlistId: string;
  episodes: string;
  outDir: string;
  base: string;
  tail: string;
  dataDir: string;
  headsOnly: boolean;
}): Promise<RemuxPreview> {
  // The parts are checked before anything is read; the naming checks them again with the rest.
  checkReleasePart(o.base, 'release');
  checkReleasePart(o.tail, 'tail');
  const discDir = resolve(o.discDir);
  const outDir = resolve(o.outDir);
  const bytes = o.headsOnly ? await mirrorWindows(discDir) : localWindows(await loadPlaylist(discDir, o.playlistId));
  const run = await readRemuxRun({ discDir, playlistId: o.playlistId, episodes: o.episodes, dataDir: o.dataDir, noSubtitles: false }, bytes);
  const planned = new Map((run.episodes ?? []).map((e) => [e.plan.index, e]));
  const episodes = await Promise.all(
    run.shapes.map(async (shape) => {
      const episode = planned.get(shape.plan.index);
      const lead = shape.audio[0];
      const streams = episode !== undefined ? await readReleaseStreams(episode, { bytes, leaveUnread: true }) : { first: lead === undefined ? undefined : null, picture: null };
      return { ...shape, streams };
    }),
  );
  const names = await releaseNames({ outDir, base: o.base, tail: o.tail, extras: {}, info: run.info, episodes });
  const files = [...names].sort(([a], [b]) => a - b).map(([episode, n]): RemuxPreviewFile => ({ episode, path: n.file, extra: n.extra }));
  const folder = names.values().next().value?.folder ?? resolve(outDir, `${o.base}.${o.tail}`);
  const folderExists = await stat(folder).then(
    (s) => s.isDirectory(),
    () => false,
  );
  const unfilled = [
    ...(o.tail.includes('{audio}') && episodes.some((e) => e.streams.first === null) ? ['{audio}'] : []),
    ...(o.tail.includes('{video}') && episodes.some((e) => e.streams.picture === null) ? ['{video}'] : []),
  ];
  return { folder, folderExists, files, unfilled };
}
