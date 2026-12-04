// SPDX-License-Identifier: LGPL-3.0-or-later
// A Video CD's tracks as Blu-ray-shaped playlists, the way @seikou/dvd models a DVD's titles. Original code.
import type { Mpls, PlayItem, PlayListMark, StreamEntry } from '@seikou/bdmv/mpls-parser';
import type { VcdDisc, VcdTrackInfo } from './open-vcd';

/**
 * What a track list needs to know about one track, shaped as the engine's playlist summary.
 * @internal
 */
export interface VcdPlaylistSummary {
  /** The synthetic playlist id (`T02` for track 2, the first stream track). */
  readonly id: string;
  readonly durationUs: number;
  /** The track's entries. */
  readonly chapterCount: number;
  /** The track's one clip. */
  readonly clipIds: readonly string[];
  /** False when the track's file is missing or holds no stream. */
  readonly playable: boolean;
  /** The track's file, when it is unplayable. */
  readonly missingPaths: readonly string[];
  /** Always false. */
  readonly looped: boolean;
}

/** The playlist id of a track number. @internal */
export function vcdTitleId(track: number): string {
  return `T${String(track).padStart(2, '0')}`;
}

/** The track number of a playlist id; null for an id that is none of a Video CD's. @internal */
export function vcdTrackOf(id: string): number | null {
  const m = /^T(\d{2,})$/.exec(id);
  return m ? Number(m[1]) : null;
}

/** The clip id of a track number. @internal */
export function vcdClipId(track: number): string {
  return `TRACK${String(track).padStart(2, '0')}`;
}

/** The stream table's frame rate code of a rate (1: 23.976, 2: 24, 3: 25, 4: 29.97, 6: 50, 7: 59.94); 0 for another. */
function rateCode(rate: number): number {
  const codes: ReadonlyArray<readonly [number, number]> = [[24000 / 1001, 1], [24, 2], [25, 3], [30000 / 1001, 4], [50, 6], [60000 / 1001, 7]];
  return codes.find(([r]) => Math.abs(r - rate) < 0.001)?.[1] ?? 0;
}

/**
 * The stream table's video format code as a Blu-ray's names them, by lines and scan: 1 (480i) and 2 (576i) for an
 * interlaced picture, 3 (480p) and 7 (576p) for a progressive one; a picture of 288 or 576 lines is of the 576 family.
 */
function formatCode(video: { readonly height: number; readonly interlaced: boolean }): number {
  const pal = video.height === 288 || video.height === 576;
  return video.interlaced ? (pal ? 2 : 1) : pal ? 7 : 3;
}

function entry(pid: number, codingType: number, format: number, rate: number): StreamEntry {
  return { pid, codingType, format, rate, lang: '', charCode: 0, subPath: false, streamType: 1, subPathId: 0, subClipId: 0 };
}

const ticks45 = (us: number): number => Math.round((us * 45_000) / 1e6);

function trackMpls(track: VcdTrackInfo): Mpls {
  const item: PlayItem = {
    clipId: vcdClipId(track.number),
    codecId: 'VCD ',
    connectionCondition: 1,
    stcId: 0,
    inTime: 0,
    outTime: Math.max(1, ticks45(track.durationUs)),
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
      video: [entry(0xe0, track.video?.codingType ?? 0x01, track.video ? formatCode(track.video) : 0, track.video ? rateCode(track.video.rate) : 0)],
      // format 1 is mono, 3 stereo, as a Blu-ray's stream table says it
      audio: track.audio.map((a) => entry(a.streamId, a.codingType, a.channels === 1 ? 1 : 3, 0)),
      pg: [],
      ig: [],
      pipPg: [],
      secondaryAudio: [],
      secondaryVideo: [],
    },
  };
  const marks: PlayListMark[] = track.entries.map((e) => ({ type: 1, playItemRef: 0, time: ticks45(e.timeUs), entryEsPid: 0xffff, duration: 0 }));
  return { version: '0000', playbackType: 1, uoMask: new Uint8Array(8), playItems: [item], subPaths: [], marks, pipMetadata: [], extSubPaths: [], dependentVideo: [], baseViewIsRight: false };
}

/**
 * The disc's tracks as playlists, in disc order: `T<nn>` for track nn, one play item in the track's own time (45 kHz
 * ticks from its start), a mark per entry, and a stream table with the video and each audio stream (`pid` is the
 * stream id). The summaries are in the same order.
 * @internal
 */
export function vcdPlaylists(disc: Pick<VcdDisc, 'tracks'>): { playlists: Map<string, Mpls>; summaries: VcdPlaylistSummary[] } {
  const playlists = new Map<string, Mpls>();
  const summaries: VcdPlaylistSummary[] = [];
  for (const track of disc.tracks) {
    const id = vcdTitleId(track.number);
    if (playlists.has(id)) continue;
    const mpls = trackMpls(track);
    playlists.set(id, mpls);
    summaries.push({
      id,
      durationUs: track.durationUs,
      chapterCount: mpls.marks.length,
      clipIds: [vcdClipId(track.number)],
      playable: track.playable,
      missingPaths: track.playable ? [] : [track.path],
      looped: false,
    });
  }
  return { playlists, summaries };
}
