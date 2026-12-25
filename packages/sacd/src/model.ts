// SPDX-License-Identifier: LGPL-3.0-or-later
// A Super Audio CD image as a disc with Blu-ray-shaped playlists, the way @seikou/vcd models a Video CD. Original
// code.
import type { ByteSource } from '@seikou/bdmv/byte-source';
import type { Mpls, PlayItem, PlayListMark, StreamEntry } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { openTables, type SacdArea } from './area';
import { SacdParseError } from './error';
import { SECTOR, type SacdRead } from './image';
import type { SacdMaster } from './master';
import { packedRead } from './tables-pack';

/** The most frames two areas' track starts may differ by, once each is counted from its own first track, and still align. */
const ALIGN_FRAMES = 75;

/**
 * A Super Audio CD image, opened.
 * @example ../examples/open-sacd.ts#open
 */
export interface SacdDisc {
  /** The image's path in the source. */
  readonly image: string;
  /** The master table. */
  readonly master: SacdMaster;
  /** The album's title, null when the image has none. */
  readonly albumTitle: string | null;
  /** The areas the image has that hold tracks: stereo first, then multichannel. At least one. */
  readonly areas: readonly SacdArea[];
  /**
   * True when there are two areas with the same number of tracks and every track starts within 75 frames of the
   * same place in the other area (each counted from its own first track): one album in two mixes.
   */
  readonly aligned: boolean;
  /** Things worth telling the owner that did not stop the image from opening. */
  readonly warnings: readonly string[];
}

/**
 * Whether two areas hold the same album: the same track count and each track's start, counted from the area's first
 * track, within 75 frames of the other's.
 */
function alignedAreas(a: SacdArea, b: SacdArea): boolean {
  if (a.tracks.length !== b.tracks.length) return false;
  return a.tracks.every((t, i) => Math.abs(t.startFrame - a.tracks[0].startFrame - (b.tracks[i].startFrame - b.tracks[0].startFrame)) <= ALIGN_FRAMES);
}

/**
 * Opens an image: its tables (from `pack` when one is given, the way a NAS sends them, else read from the image),
 * its areas, and whether the areas line up.
 * An area with no tracks is left out, with a warning.
 * @throws {SacdParseError} when the tables are not readable, the image has no area with tracks, or an area's sound
 * ends past the image (code `cut-short`).
 * @example ../examples/open-sacd.ts#open
 */
export async function openSacd(source: ByteSource, image: string, pack?: Uint8Array): Promise<SacdDisc> {
  const size = source.size(image);
  const direct: SacdRead = (offset, length) => source.read(image, offset, length);
  const tables = await openTables(pack ? packedRead(pack, direct) : direct, size);
  const tabled = [tables.stereo, tables.multichannel].filter((a): a is SacdArea => a !== null);
  if (tabled.length === 0) throw new SacdParseError('The image has no audio area.');
  const warnings: string[] = [];
  for (const area of tabled) {
    if ((area.soundEnd + 1) * SECTOR > size) throw new SacdParseError('The image is cut short', 'cut-short');
    if (area.tracks.length === 0) warnings.push(`The ${area.kind} area has no tracks, so it is not offered.`);
  }
  // an area with no tracks has nothing to play: it is left out, and an image with no other is unreadable
  const areas = tabled.filter((a) => a.tracks.length > 0);
  if (areas.length === 0) throw new SacdParseError('The image has no area with tracks.');
  return {
    image,
    master: tables.master,
    albumTitle: tables.albumTitle,
    areas,
    aligned: areas.length === 2 && alignedAreas(areas[0], areas[1]),
    warnings,
  };
}

/**
 * What a track list needs to know about one playlist, shaped as the engine's playlist summary.
 * @example ../examples/open-sacd.ts#playlists
 */
export interface SacdPlaylistSummary {
  /** The synthetic playlist id: `A01`, and `A02` for a second area that does not align with the first. */
  readonly id: string;
  /** What to call it: the album's title for one playlist of the whole album, else the area's name. */
  readonly name: string;
  /**
   * The playlist's length in microseconds, from the first track's start to the last track's end: the longest of its
   * areas', so no area is cut short (a player plays each to its own end).
   */
  readonly durationUs: number;
  /** The number of chapters: one per track. */
  readonly chapterCount: number;
  /** The playlist's one clip. */
  readonly clipIds: readonly string[];
  /** Always true: an opened image's sound is all there. */
  readonly playable: boolean;
  /** Always empty. */
  readonly missingPaths: readonly string[];
  /** Always false. */
  readonly looped: boolean;
  /** The chapters' names: the track's title, or `Track n`. */
  readonly chapterNames: readonly string[];
  /** The audio streams' names, in stream order: `Stereo`, `5.1 surround`. */
  readonly audioNames: readonly string[];
}

const FRAMES_PER_SECOND = 75;
const ticks45 = (us: number): number => Math.round((us * 45_000) / 1e6);
const framesToUs = (frames: number): number => Math.round((frames * 1e6) / FRAMES_PER_SECOND);

/** The first frame of an area's first track: where the album's time starts (0 for an area with no tracks). */
const albumStart = (area: SacdArea): number => area.tracks[0]?.startFrame ?? 0;

/**
 * The frame of an area that album time `timeUs` (microseconds from the first track's start) falls at, to the nearest
 * frame.
 * @internal
 */
export function albumTimeToFrame(area: SacdArea, timeUs: number): number {
  return albumStart(area) + Math.round((Math.max(0, timeUs) * FRAMES_PER_SECOND) / 1e6);
}

/**
 * The album time, in microseconds from the first track's start, of an area's frame `frame`.
 * @internal
 */
export function frameToAlbumTime(area: SacdArea, frame: number): number {
  return framesToUs(frame - albumStart(area));
}

const areaName = (area: SacdArea): string => (area.kind === 'stereo' ? 'Stereo' : '5.1 surround');

/** The audio stream the stream table lists for an area: DST or plain DSD, with a channel layout code. */
function audioEntry(area: SacdArea, index: number): StreamEntry {
  const format = area.channels === 1 ? 1 : area.channels === 2 ? 3 : 6;
  return {
    pid: 0x1100 + index,
    codingType: area.frameFormat === 0 ? CodingType.SACD_DST : CodingType.SACD_DSD,
    format,
    rate: 0,
    lang: '',
    charCode: 0,
    subPath: false,
    streamType: 1,
    subPathId: 0,
    subClipId: 0,
  };
}

/** The frames from the first track's start to the last track's end. */
function albumFrames(area: SacdArea): number {
  const last = area.tracks[area.tracks.length - 1];
  return last ? last.startFrame + last.frames - albumStart(area) : 0;
}

/** The frames of the longest of a playlist's areas, from its first track's start to its last track's end. */
const longest = (areas: readonly SacdArea[]): number => Math.max(...areas.map(albumFrames));

function albumMpls(timing: SacdArea, audio: readonly SacdArea[], clipId: string): Mpls {
  const durationUs = framesToUs(longest(audio));
  const item: PlayItem = {
    clipId,
    codecId: 'SACD',
    connectionCondition: 1,
    stcId: 0,
    inTime: 0,
    outTime: Math.max(1, ticks45(durationUs)),
    uoMask: new Uint8Array(8),
    stillMode: 0,
    stillTime: 0,
    isMultiAngle: false,
    angleCount: 1,
    angleClipIds: [],
    angleStcIds: [],
    isDifferentAudios: false,
    isSeamlessAngleChange: false,
    stn: {
      video: [],
      audio: audio.map(audioEntry),
      pg: [],
      ig: [],
      pipPg: [],
      secondaryAudio: [],
      secondaryVideo: [],
    },
  };
  const marks: PlayListMark[] = timing.tracks.map((t) => ({
    type: 1,
    playItemRef: 0,
    time: ticks45(frameToAlbumTime(timing, t.startFrame)),
    entryEsPid: 0xffff,
    duration: 0,
  }));
  return { version: '0000', playbackType: 1, uoMask: new Uint8Array(8), playItems: [item], subPaths: [], marks, pipMetadata: [], extSubPaths: [], dependentVideo: [], baseViewIsRight: false };
}

function summary(id: string, name: string, timing: SacdArea, audio: readonly SacdArea[], clipId: string): SacdPlaylistSummary {
  return {
    id,
    name,
    durationUs: framesToUs(longest(audio)),
    chapterCount: timing.tracks.length,
    clipIds: [clipId],
    playable: true,
    missingPaths: [],
    looped: false,
    chapterNames: timing.tracks.map((t, i) => t.title ?? `Track ${i + 1}`),
    audioNames: audio.map(areaName),
  };
}

/**
 * The image's sound as playlists. An image with one area, or two aligned areas, is one playlist `A01`: one play item,
 * a mark at each of the first area's track starts, as long as the longer area, and an audio stream for each area
 * (stereo, then multichannel); a player that plays the other area takes its own track starts for chapters
 * (`frameToAlbumTime` of each) and its own end. Two areas that do not
 * align are `A01` (stereo) and `A02` (multichannel). A playlist's time starts at its first track's start, so the
 * lead-in before track 1 is not in it; pauses between tracks are. The play item's clip is `STEREO` or `MULTI` (the
 * first area's), and the summaries are in playlist order.
 * @example ../examples/open-sacd.ts#playlists
 */
export function sacdPlaylists(disc: Pick<SacdDisc, 'areas' | 'aligned' | 'albumTitle'>): { playlists: Map<string, Mpls>; summaries: SacdPlaylistSummary[] } {
  const playlists = new Map<string, Mpls>();
  const summaries: SacdPlaylistSummary[] = [];
  const clip = (area: SacdArea): string => (area.kind === 'stereo' ? 'STEREO' : 'MULTI');
  const groups: SacdArea[][] = disc.areas.length === 1 || disc.aligned ? [[...disc.areas]] : disc.areas.map((a) => [a]);
  groups.forEach((group, i) => {
    const id = `A${String(i + 1).padStart(2, '0')}`;
    const timing = group[0];
    playlists.set(id, albumMpls(timing, group, clip(timing)));
    const whole = groups.length === 1;
    summaries.push(summary(id, whole ? (disc.albumTitle ?? group.map(areaName).join(' and ')) : areaName(timing), timing, group, clip(timing)));
  });
  return { playlists, summaries };
}
