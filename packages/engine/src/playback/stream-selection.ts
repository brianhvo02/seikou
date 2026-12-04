import type { PlayItem, StnTable, StreamEntry, SubPath } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { CODING_DVD_LPCM } from '@seikou/dvd/model';

/** Audio coding types this build can decode (TrueHD through its AC-3 core, DTS-HD through its DTS core; DVD LPCM; MPEG Layer II; a Super Audio CD's DSD and DST). */
export const PLAYABLE_AUDIO: ReadonlySet<number> = new Set([
  CodingType.MPEG1_AUDIO,
  CodingType.MPEG2_AUDIO,
  CodingType.LPCM,
  CodingType.AC3,
  CodingType.DTS,
  CodingType.TRUEHD,
  CodingType.EAC3,
  CodingType.DTSHD,
  CodingType.DTSHD_MASTER,
  CODING_DVD_LPCM,
  CodingType.SACD_DSD,
  CodingType.SACD_DST,
]);

/** The streams chosen from a play item's STN table when no menu or user has chosen. */
export interface StreamChoice {
  /** The first main-path video stream; null when there is none. */
  readonly video: StreamEntry | null;
  /** The first main-path audio stream this build can decode; null when there is none. */
  readonly audio: StreamEntry | null;
  /** 1-based STN position of `audio` (the Blu-ray audio stream number), or null. */
  readonly audioIndex: number | null;
  /** Main-path audio streams present but not decodable (empty when `audio` is set). */
  readonly unsupportedAudio: readonly StreamEntry[];
}

/**
 * Picks the first main-path video stream and the first main-path audio stream whose coding type is in `playableAudio`
 * (sub-path streams are never chosen). Pure.
 */
export function chooseStreams(stn: StnTable, playableAudio: ReadonlySet<number> = PLAYABLE_AUDIO): StreamChoice {
  const video = stn.video.find((s) => !s.subPath) ?? null;
  const at = stn.audio.findIndex((s) => !s.subPath && playableAudio.has(s.codingType));
  const audio = at >= 0 ? stn.audio[at] : null;
  return { video, audio, audioIndex: at >= 0 ? at + 1 : null, unsupportedAudio: audio ? [] : stn.audio.filter((s) => !s.subPath) };
}

/** The sub-path type of out-of-mux streams played in step with the main path (`mpls_sub_path_type` 5). */
const SYNC_SUB_PATH = 5;

/**
 * Whether a stream entry is read from a clip of its own beside the main one, in step with it: a stream type 2 entry
 * whose sub-path is a synchronous out-of-mux path of `subPaths`. A browsable slideshow's audio (type 2, which runs
 * on its own while the viewer turns the pictures) is not.
 * @internal
 */
export function onSyncSubPath(entry: StreamEntry, subPaths: readonly SubPath[] | undefined): boolean {
  return entry.subPath && entry.streamType === 2 && subPaths?.[entry.subPathId]?.type === SYNC_SUB_PATH;
}

/**
 * The entry for audio stream number `stream` in this play item that can be read: one on the main path, or, with the
 * playlist's `subPaths`, one on a synchronous sub-path (read by a second reader).
 */
export function audioEntryFor(item: PlayItem, stream: number | null, subPaths?: readonly SubPath[]): StreamEntry | null {
  if (stream === null) return null;
  const entry = item.stn.audio[stream - 1];
  return entry && (!entry.subPath || onSyncSubPath(entry, subPaths)) ? entry : null;
}

/** The main-path entry for IG stream number `stream` in this play item, if it has one. */
export function igEntryFor(item: PlayItem, stream: number | null): StreamEntry | null {
  if (stream === null) return null;
  const entry = item.stn.ig[stream - 1];
  return entry && entry.streamType !== 2 ? entry : null; // as _find_ig_stream: only type 2 is a sub-path IG
}

/**
 * The play items around `item` that one video decoder plays: `start` to `end` (exclusive), the run of items whose
 * main-path video has the coding type, format and frame rate of `item`'s. Each play item has its own stream table,
 * and a join promises nothing about the video on either side, so a player takes these per item; an item that lists no
 * video goes on with what plays.
 * @internal
 */
export function videoSpan(playItems: readonly PlayItem[], item: number): { readonly start: number; readonly end: number } {
  const video = (i: number): StreamEntry | null => playItems[i]?.stn.video.find((s) => !s.subPath) ?? null;
  const at = video(item);
  const same = (i: number): boolean => {
    const v = video(i);
    return !at || !v || (v.codingType === at.codingType && v.format === at.format && v.rate === at.rate);
  };
  let start = item;
  while (start > 0 && same(start - 1)) start--;
  let end = item + 1;
  while (end < playItems.length && same(end)) end++;
  return { start, end };
}
