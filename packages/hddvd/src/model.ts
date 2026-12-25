// SPDX-License-Identifier: LGPL-3.0-or-later
// An HD DVD's titles as Blu-ray-shaped playlists, the way @seikou/dvd models a DVD's, with the names a playlist
// cannot carry beside them. Original code.
import type { Mpls, PlayItem, PlayListMark, StnTable, StreamEntry } from '@seikou/bdmv/mpls-parser';
import { streamLanguage } from '@seikou/dvd/language';
import { AUDIO_SUB_ID, SUBPICTURE_SUB_ID } from './evo';
import { clipIdOf, evoPathOf, type HdDvd } from './open-hddvd';
import type { HdDvdClip, HdDvdCodec, HdDvdStream, HdDvdTitle, HdDvdTrackNav } from './playlist';

/** The synthetic coding type of an `8bitRLC` subtitle stream, outside the byte range Blu-ray coding types use. @internal */
export const CODING_HDDVD_SUBPICTURE = 0x1_0012;

/** The playlist id of the first-play title. @internal */
export const HDDVD_FIRST_PLAY_ID = 'FP';

/** The `pid` of a VC-1 main video entry: the extended stream id and its extension. @internal */
export const HDDVD_VC1_PID = 0xfd55;
/** The `pid` of an MPEG-2 or AVC main video entry: any of 0xE0 to 0xEF carries it. @internal */
export const HDDVD_MPEG_VIDEO_PID = 0xe0;

/**
 * A stream table entry of an HD DVD playlist. For audio and subtitles `pid` is the private stream 1 sub-id, and
 * `track` the title's track number; an entry with coding type 0 names a stream this player has no way to play.
 * @internal
 */
export interface HdDvdStreamEntry extends StreamEntry {
  readonly track: number;
}

/**
 * What a title picker needs to know about one title, shaped as the engine's playlist summary.
 * @internal
 */
export interface HdDvdPlaylistSummary {
  /** The synthetic playlist id (`T01` for title number 1). */
  readonly id: string;
  readonly durationUs: number;
  readonly chapterCount: number;
  /** The clips it plays, in first-use order. */
  readonly clipIds: readonly string[];
  /** It has a clip, a video stream this player decodes, and every clip is on the disc and readable. */
  readonly playable: boolean;
  /** The time map and EVO paths of its clips that could not be opened. */
  readonly missingPaths: readonly string[];
  /** Always false. */
  readonly looped: boolean;
}

/**
 * The names a disc gives one playlist's parts, in the order of its marks and of its first item's stream table.
 * @internal
 */
export interface HdDvdNames {
  readonly title: string | null;
  readonly chapters: readonly (string | null)[];
  readonly audio: readonly (string | null)[];
  readonly subtitles: readonly (string | null)[];
  /** Each audio stream's codec as a person would name it, for a stream the player cannot decode; null where the playlist names none. */
  readonly audioCodecs: readonly (string | null)[];
  /** Each subtitle stream's codec as the playlist names it (`8bitRLC` is the one the player shows). */
  readonly subtitleCodecs: readonly (string | null)[];
}

/** The playlist's name for the subtitle coding the player shows. @internal */
export const HDDVD_SUBPICTURE_CODEC = '8bitRLC';

const CODEC_LABELS: Partial<Record<HdDvdCodec, string>> = {
  ddplus: 'Dolby Digital Plus',
  truehd: 'Dolby TrueHD',
  dts: 'DTS',
  dtshd: 'DTS-HD',
  lpcm: 'LPCM',
  mpeg1audio: 'MPEG audio',
};
/** A codec the playlist does not name in a way this reader knows is shown as the playlist wrote it. */
const codecLabel = (codec: HdDvdCodec | string | null): string | null => (codec === null ? null : (CODEC_LABELS[codec as HdDvdCodec] ?? codec));

const usToTicks45 = (us: number): number => Math.round((us * 9) / 200);
const ticks45ToUs = (ticks: number): number => Math.round((ticks * 200) / 9);

/** Blu-ray coding types for the codecs this player decodes from an EVO, with the sub-id of stream number 1. */
const VIDEO_CODINGS: Partial<Record<HdDvdCodec, { readonly pid: number; readonly codingType: number }>> = {
  vc1: { pid: HDDVD_VC1_PID, codingType: 0xea },
  avc: { pid: HDDVD_MPEG_VIDEO_PID, codingType: 0x1b },
  mpeg2: { pid: HDDVD_MPEG_VIDEO_PID, codingType: 0x02 },
};
const AUDIO_CODINGS: Partial<Record<HdDvdCodec, { readonly base: number; readonly codingType: number }>> = {
  ddplus: { base: AUDIO_SUB_ID, codingType: 0x84 },
  truehd: { base: 0xb0, codingType: 0x83 },
  dts: { base: 0x88, codingType: 0x82 },
};

/** The playlist id of a title number. @internal */
export function hddvdTitleId(number: number): string {
  return number === 0 ? HDDVD_FIRST_PLAY_ID : `T${String(number).padStart(2, '0')}`;
}

function entry(pid: number, codingType: number, lang: string, track: number): HdDvdStreamEntry {
  return { pid, codingType, format: 0, rate: 0, lang, charCode: 0, subPath: false, streamType: 1, subPathId: 0, subClipId: 0, track };
}

const byTrack = (streams: readonly HdDvdStream[]): HdDvdStream[] => [...streams].sort((a, b) => a.track - b.track);
const languageOf = (tracks: readonly HdDvdTrackNav[], track: number): string =>
  streamLanguage(tracks.find((t) => t.track === track)?.language ?? null);

function stnOf(title: HdDvdTitle, clip: HdDvdClip): StnTable {
  const video = clip.video ? VIDEO_CODINGS[clip.video] : undefined;
  const audio = byTrack(clip.audio).map((stream) => {
    const coding = stream.codec ? AUDIO_CODINGS[stream.codec] : undefined;
    const playable = coding && stream.streamNumber <= 8;
    return entry(playable ? coding.base + stream.streamNumber - 1 : 0, playable ? coding.codingType : 0, languageOf(title.audio, stream.track), stream.track);
  });
  const pg = byTrack(clip.subtitles).map((stream) => {
    const playable = stream.codec === '8bitRLC' && stream.streamNumber <= 32;
    return entry(playable ? SUBPICTURE_SUB_ID + stream.streamNumber - 1 : 0, playable ? CODING_HDDVD_SUBPICTURE : 0, languageOf(title.subtitles, stream.track), stream.track);
  });
  return {
    video: [entry(video?.pid ?? 0, video?.codingType ?? 0, '', 1)],
    audio,
    pg,
    ig: [],
    pipPg: [],
    secondaryAudio: [],
    secondaryVideo: [],
  };
}

function titleMpls(title: HdDvdTitle): Mpls {
  const playItems: PlayItem[] = title.clips.map((clip) => {
    const inTime = usToTicks45(clip.clipBeginUs);
    return {
      clipId: clipIdOf(clip.map),
      codecId: 'EVO ',
      connectionCondition: clip.seamless ? 5 : 1,
      stcId: 0,
      inTime,
      outTime: inTime + Math.max(1, usToTicks45(clip.endUs) - usToTicks45(clip.beginUs)),
      uoMask: new Uint8Array(8),
      stillMode: 0,
      stillTime: 0,
      isMultiAngle: false,
      angleCount: 1,
      angleClipIds: [],
      angleStcIds: [],
      isDifferentAudios: false,
      isSeamlessAngleChange: false,
      stn: stnOf(title, clip),
    };
  });
  const marks: PlayListMark[] = [];
  for (const chapter of chaptersIn(title)) {
    const clip = title.clips[chapter.item]!;
    const time = playItems[chapter.item]!.inTime + usToTicks45(chapter.startUs) - usToTicks45(clip.beginUs);
    marks.push({ type: 1, playItemRef: chapter.item, time, entryEsPid: 0xffff, duration: 0 });
  }
  return { version: '0000', playbackType: 1, uoMask: new Uint8Array(8), playItems, subPaths: [], marks, pipMetadata: [], extSubPaths: [], dependentVideo: [], baseViewIsRight: false };
}

/** The title's chapters that fall inside one of its clips, with the clip's index. */
function chaptersIn(title: HdDvdTitle): { name: string | null; startUs: number; item: number }[] {
  const out: { name: string | null; startUs: number; item: number }[] = [];
  for (const chapter of title.chapters) {
    const item = title.clips.findIndex((clip) => chapter.startUs >= clip.beginUs && chapter.startUs < clip.endUs);
    if (item >= 0) out.push({ ...chapter, item });
  }
  return out;
}

function titleOf(disc: HdDvd, id: string): HdDvdTitle | undefined {
  if (id === HDDVD_FIRST_PLAY_ID) return disc.playlist.firstPlay ?? undefined;
  return disc.playlist.titles.find((title) => hddvdTitleId(title.number) === id);
}

/**
 * The disc's titles as playlists: `T<nn>` for title number nn and `FP` for the first-play title. A play item per
 * clip, in the clip's own time (45 kHz ticks from its start), a seamless join as connection condition 5; each
 * item's stream table from its clip's tracks in track order, with the title's track languages; an entry mark per
 * chapter. The summaries list the titles (not the first-play title): the longest playable one first, then the
 * rest by length, the unplayable last.
 * @internal
 */
export function hddvdPlaylists(disc: HdDvd): { playlists: Map<string, Mpls>; summaries: HdDvdPlaylistSummary[] } {
  const playlists = new Map<string, Mpls>();
  const summaries: HdDvdPlaylistSummary[] = [];
  for (const title of disc.playlist.titles) {
    const id = hddvdTitleId(title.number);
    if (playlists.has(id)) continue; // a title number given twice: the first counts
    const mpls = titleMpls(title);
    playlists.set(id, mpls);
    const clipIds = [...new Set(mpls.playItems.map((item) => item.clipId))];
    const missing = [...new Set(title.clips.map((clip) => clip.map))].filter((map) => !disc.clips.has(clipIdOf(map)));
    summaries.push({
      id,
      durationUs: ticks45ToUs(mpls.playItems.reduce((sum, item) => sum + item.outTime - item.inTime, 0)),
      chapterCount: mpls.marks.length,
      clipIds,
      playable: clipIds.length > 0 && missing.length === 0 && mpls.playItems.every((item) => item.stn.video[0]!.codingType !== 0),
      missingPaths: missing.flatMap((map) => [map, evoPathOf(map)]),
      looped: false,
    });
  }
  summaries.sort((a, b) => Number(b.playable) - Number(a.playable) || b.durationUs - a.durationUs || a.id.localeCompare(b.id));
  if (disc.playlist.firstPlay) playlists.set(HDDVD_FIRST_PLAY_ID, titleMpls(disc.playlist.firstPlay));
  return { playlists, summaries };
}

/**
 * The names the disc gives playlist `id`: the title's display name, its chapters' (in mark order), and the
 * descriptions of the audio and subtitle streams of its first clip (in stream table order). Null for an id that is
 * not one of the disc's.
 * @internal
 */
export function hddvdNames(disc: HdDvd, id: string): HdDvdNames | null {
  const title = titleOf(disc, id);
  if (!title) return null;
  const first = title.clips[0];
  return {
    title: title.displayName,
    chapters: chaptersIn(title).map((chapter) => chapter.name),
    audio: first ? byTrack(first.audio).map((stream) => stream.description) : [],
    subtitles: first ? byTrack(first.subtitles).map((stream) => stream.description) : [],
    audioCodecs: first ? byTrack(first.audio).map((stream) => codecLabel(stream.codec)) : [],
    subtitleCodecs: first ? byTrack(first.subtitles).map((stream) => codecLabel(stream.codec)) : [],
  };
}
