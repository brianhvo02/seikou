/*
 * Ported from libbluray src/libbluray/bdnav/mpls_parse.c
 * Copyright (C) 2009-2010  John Stebbins
 * Copyright (C) 2012  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { ByteReader, ParseError } from './byte-reader';
import { CodingType, isAudioCoding, isVideoCoding } from './stream-types';
import { checkVersion } from './version';

/**
 * One stream of a play item's STN table: where the stream is and what it holds. It mirrors libbluray `MPLS_STREAM`
 * (`mpls_data.h`), read by `_parse_stream` in `mpls_parse.c`; the Dolby Vision and HDR fields libbluray also reads for
 * HEVC are not kept.
 */
export interface StreamEntry {
  /** `pid`: the transport stream PID of the stream in its clip. */
  readonly pid: number;
  /** `coding_type`: the stream's codec, one of `CodingType`. */
  readonly codingType: number;
  /** `format`: for video the video format code (such as 1080p), for audio the channel layout code; 0 otherwise. */
  readonly format: number;
  /** `rate`: for video the frame rate code, for audio the sample rate code; 0 otherwise. */
  readonly rate: number;
  /** `lang`: the ISO 639-2 language code of audio, PG, IG and text subtitle streams; empty for video. */
  readonly lang: string;
  /** `char_code`: the character code of a text subtitle stream (coding type 0x92); 0 otherwise. */
  readonly charCode: number;
  /** True when the entry names a sub-path (stream_type 2, 3 or 4) instead of the play item's own clip (stream_type 1). */
  readonly subPath: boolean;
  /** STN stream_type: 1 main clip, 2 sub-path clip, 3 and 4 other sub-path streams. libbluray's IG lookup treats only 2 as a sub-path IG. */
  readonly streamType: number;
  /** STN subpath_id (stream_type 2, 3, 4); 0 for main-path entries. */
  readonly subPathId: number;
  /** STN subclip_id (stream_type 2); 0 otherwise. */
  readonly subClipId: number;
}

/**
 * A play item's STN table (stream number table): the streams a player may select while the item plays, in stream
 * number order, so `audio[0]` is audio stream number 1. It mirrors libbluray `MPLS_STN` (`mpls_data.h`), read by
 * `_parse_stn`. libbluray keeps PG and PiP PG entries in one `pg` array (the `num_pg` entries, then the `num_pip_pg`
 * ones); here they are split. The secondary streams' reference lists and the Dolby Vision entries are skipped.
 */
export interface StnTable {
  /** Primary video streams (`num_video`). */
  readonly video: readonly StreamEntry[];
  /** Primary audio streams (`num_audio`). */
  readonly audio: readonly StreamEntry[];
  /** Presentation graphics (subtitle) and text subtitle streams (`num_pg`). */
  readonly pg: readonly StreamEntry[];
  /** Interactive graphics (menu) streams (`num_ig`). */
  readonly ig: readonly StreamEntry[];
  /** Picture-in-picture presentation graphics streams (`num_pip_pg`). */
  readonly pipPg: readonly StreamEntry[];
  /** Secondary audio streams (`num_secondary_audio`). */
  readonly secondaryAudio: readonly StreamEntry[];
  /** Secondary (picture-in-picture) video streams (`num_secondary_video`). */
  readonly secondaryVideo: readonly StreamEntry[];
}

/**
 * One play item: a stretch of one clip that the playlist plays. It mirrors libbluray `MPLS_PI` (`mpls_data.h`), read
 * by `_parse_playitem` in `mpls_parse.c`.
 */
export interface PlayItem {
  /** `clip[0].clip_id`: the 5-digit name of the clip, `BDMV/CLIPINF/<clipId>.clpi` and `BDMV/STREAM/<clipId>.m2ts`. */
  readonly clipId: string;
  /** `clip[0].codec_id`: `M2TS` (libbluray also accepts `FMTS`). */
  readonly codecId: string;
  /**
   * `connection_condition`: how this item joins the previous one, 1 for a non-seamless join, 5 and 6 for seamless
   * joins (libbluray `navigation.c` `_fill_clip` then starts reading the clip at packet 0).
   */
  readonly connectionCondition: number;
  /** `clip[0].stc_id`: the STC sequence of the clip that `inTime` and `outTime` refer to (see `stcSpnRange`). */
  readonly stcId: number;
  /** `in_time`: where the item starts, in 45 kHz clip time. */
  readonly inTime: number;
  /** `out_time`: where the item ends, in 45 kHz clip time (exclusive). */
  readonly outTime: number;
  /** `uo_mask`: the 8 bytes of the item's user-operation mask table as stored (libbluray decodes them in `uo_mask_parse`). */
  readonly uoMask: Uint8Array;
  /**
   * `random_access_flag`, present when set: a viewer may not jump into this item from another one. A player sends
   * such a jump to the item's start; jumps inside the item and the disc's own commands are free.
   */
  readonly randomAccessFlag?: boolean;
  /** `still_mode`: 0 for no still, 1 for a still of `stillTime` seconds, 2 for an infinite still (`bd_still_mode_e`). */
  readonly stillMode: number;
  /** `still_time`: the still's length in seconds when `stillMode` is 1; 0 otherwise. */
  readonly stillTime: number;
  /** `is_multi_angle`: the item has more than one camera angle. */
  readonly isMultiAngle: boolean;
  /** `angle_count`: 1 for single-angle items (and for a stored 0, as libbluray). */
  readonly angleCount: number;
  /** `clip[1..].clip_id`: the clips of angles 2 and up, in order; empty for single-angle items. */
  readonly angleClipIds: readonly string[];
  /** `clip[1..].stc_id`: the STC sequence of each clip of `angleClipIds`, in the same order. */
  readonly angleStcIds: readonly number[];
  /** `is_different_audio`: the angles carry different audio; false for single-angle items. */
  readonly isDifferentAudios: boolean;
  /** `is_seamless_angle`: an angle change joins at an angle change point with no break; false for single-angle items. */
  readonly isSeamlessAngleChange: boolean;
  /** `stn`: the streams selectable while this item plays. */
  readonly stn: StnTable;
}

/** One clip entry of a sub play item (libbluray `MPLS_CLIP`). */
export interface SubClipEntry {
  /** `clip_id`: the 5-digit name of the clip. */
  readonly clipId: string;
  /** `codec_id`: `M2TS`. */
  readonly codecId: string;
  /** `stc_id`: the clip's STC sequence the item's times refer to. */
  readonly stcId: number;
}

/**
 * One sub play item: a stretch of a clip that a sub-path plays beside the main path, such as an out-of-mux IG menu or
 * text subtitle. It mirrors libbluray `MPLS_SUB_PI` (`mpls_data.h`), read by `_parse_subplayitem` in `mpls_parse.c`.
 */
export interface SubPlayItem {
  /** `clip[0].clip_id`: the 5-digit name of the clip. */
  readonly clipId: string;
  /** `clip[0].codec_id`: `M2TS` (libbluray also accepts `FMTS`). */
  readonly codecId: string;
  /** `connection_condition`: how this item joins the previous one, 1 non-seamless, 5 and 6 seamless. */
  readonly connectionCondition: number;
  /** `is_multi_clip`: the item names more than one clip (`clips`). */
  readonly isMultiClip: boolean;
  /**
   * `clip`: every clip entry of the item, the first being `clipId`, `codecId` and `stcId` above. A stream entry's
   * `subClipId` names one of them.
   */
  readonly clips: readonly SubClipEntry[];
  /** `clip[0].stc_id`: the STC sequence of the clip that `inTime` and `outTime` refer to. */
  readonly stcId: number;
  /** `in_time`: where the item starts, in 45 kHz clip time. */
  readonly inTime: number;
  /** `out_time`: where the item ends, in 45 kHz clip time. */
  readonly outTime: number;
  /** `sync_play_item_id`: the main-path play item this item starts in. */
  readonly syncPlayItemId: number;
  /** `sync_pts`: the 45 kHz time within that play item's clip where this item starts. */
  readonly syncPts: number;
}

/**
 * One sub-path of a playlist: a second timeline of clips played beside the main path. It mirrors libbluray `MPLS_SUB`
 * (`mpls_data.h`), read by `_parse_subpath` in `mpls_parse.c`.
 */
export interface SubPath {
  /**
   * `type` (`mpls_sub_path_type`): 2 the audio of a browsable slideshow, 3 an interactive graphics menu, 4 a text
   * subtitle, 5 out-of-mux synchronous streams, 6 asynchronous and 7 synchronous picture-in-picture, 8 stereoscopic
   * video, 10 a Dolby Vision enhancement layer.
   */
  readonly type: number;
  /** `is_repeat`: the sub-path's items repeat. */
  readonly isRepeat: boolean;
  /** `sub_play_item`: the sub-path's items in order. */
  readonly items: readonly SubPlayItem[];
}

/**
 * One playlist mark, libbluray `MPLS_PLM` (`mpls_data.h`), read by `_parse_playlistmark` in `mpls_parse.c`. Entry marks
 * are the chapters.
 */
export interface PlayListMark {
  /** `mark_type`: one of `MarkType`, 1 for an entry mark (a chapter) and 2 for a link point. */
  readonly type: number;
  /** `play_item_ref`: the index of the play item the mark lies in. */
  readonly playItemRef: number;
  /** `time`: the mark's 45 kHz clip time within the referenced play item. */
  readonly time: number;
  /** `entry_es_pid`: the elementary stream PID the mark is bound to. */
  readonly entryEsPid: number;
  /** `duration`: the mark's duration in 45 kHz ticks, as stored. */
  readonly duration: number;
}

/** One position of a picture-in-picture window, libbluray `MPLS_PIP_DATA` (`mpls_data.h`). */
export interface PipPosition {
  /** `time`: the 45 kHz time from which the position holds, on the timeline `PipMetadata.timelineType` names. */
  readonly time: number;
  /** `xpos`: the left edge of the window, in pixels of the main video. */
  readonly x: number;
  /** `ypos`: the top edge of the window, in pixels of the main video. */
  readonly y: number;
  /** `scale_factor` (`mpls_pip_scaling`): 1 unscaled, 2 half, 3 a quarter, 4 one and a half, 5 the main video's size. */
  readonly scale: number;
}

/**
 * Where and how one secondary video stream of one play item (or sub play item) is shown: libbluray
 * `MPLS_PIP_METADATA`, read by `_parse_pip_metadata_block` in `mpls_parse.c`.
 */
export interface PipMetadata {
  /** `clip_ref`: the index of the play item, or for an asynchronous window the sub play item, the block is for. */
  readonly clipRef: number;
  /** `secondary_video_ref`: the index of the secondary video stream in that item's STN table. */
  readonly secondaryVideoRef: number;
  /** `timeline_type` (`mpls_pip_timeline`): 1 synchronous on the main path's time, 2 asynchronous on the sub-path's, 3 asynchronous on the main path's. */
  readonly timelineType: number;
  /** `luma_key_flag`: pixels of the secondary video no brighter than `upperLimitLumaKey` are transparent. */
  readonly lumaKey: boolean;
  /** `trick_play_flag`: the window stays in step with the main video during trick play. */
  readonly trickPlay: boolean;
  /** `upper_limit_luma_key`: the highest luma value that is transparent; 0 when `lumaKey` is off. */
  readonly upperLimitLumaKey: number;
  /** `data`: the window's positions in time order. */
  readonly positions: readonly PipPosition[];
}

/** The dependent view's stream of one play item of a 3D playlist, from `STN_table_SS`. */
export interface DependentVideo {
  /** The stream's PID in the dependent view's clip. */
  readonly pid: number;
  /** Its coding type; 0x20 (MVC) on a 3D Blu-ray. */
  readonly codingType: number;
  /** Which sub-path carries it, counted through `Mpls.subPaths` and on into `Mpls.extSubPaths`. */
  readonly subPathId: number;
  /** The clip entry of a multi-clip sub play item. */
  readonly subClipId: number;
  /** How many offset sequences the dependent view's stream carries for this play item; 0 when the table says none. */
  readonly offsetSequences: number;
  /**
   * The offset sequence each PG stream of the play item sits at (same order as its STN's PG streams), which places the
   * subtitle in depth; empty when the table does not give them in the layout this parser reads.
   */
  readonly pgOffsetSequences: readonly number[];
}

/**
 * A parsed `BDMV/PLAYLIST/*.mpls` playlist, libbluray `MPLS_PL` (`mpls_data.h`). Of its extension data the
 * picture-in-picture metadata and the 3D tables are read.
 */
export interface Mpls {
  /** The four version characters after the `MPLS` signature, such as `0200`. */
  readonly version: string;
  /** `MPLS_AI.playback_type`; libbluray reads a `playback_count` after it when the value is 2 or 3. */
  readonly playbackType: number;
  /** `MPLS_AI.uo_mask`: the 8 bytes of the playlist's user-operation mask table as stored. */
  readonly uoMask: Uint8Array;
  /**
   * `MPLS_AI.random_access_flag`, present when set: the playlist is to be entered at its beginning. Read and not
   * acted on: Seikou enters a playlist where the disc's program, a resume or the viewer's pick says.
   */
  readonly randomAccessFlag?: boolean;
  /** `play_item`: the main path, in play order. */
  readonly playItems: readonly PlayItem[];
  /** `sub_path`: the sub-paths, in file order (a stream's `subPathId` indexes this). */
  readonly subPaths: readonly SubPath[];
  /** `play_mark`: the marks in file order; empty when the file has no mark section. */
  readonly marks: readonly PlayListMark[];
  /** `ext_pip_data`: the picture-in-picture metadata of the extension data; empty when the file has none or it can't be read. */
  readonly pipMetadata: readonly PipMetadata[];
  /** `ext_sub_path`: the sub-paths of the sub-path extension; a 3D playlist keeps its dependent view's (type 8) here. Empty when the file has none. */
  readonly extSubPaths: readonly SubPath[];
  /** The dependent view's stream of each play item (null where the table names none); empty when the playlist is not 3D. */
  readonly dependentVideo: readonly (DependentVideo | null)[];
  /** `MPLS_AI.mvc_base_view_r_flag`: the base view of a 3D playlist is the right eye's (the left eye's otherwise). */
  readonly baseViewIsRight: boolean;
}

/** `PlayListMark.type` values, libbluray `BD_MARK_ENTRY` and `BD_MARK_LINK`. */
export const MarkType = { ENTRY: 1, LINK: 2 } as const;

/**
 * Parses the bytes of a `.mpls` playlist (libbluray `_parse_playlist` and `_parse_playlistmark`). Throws a ParseError
 * for a bad signature, an unsupported version, a play item shorter than 18 bytes, a sub play item shorter than 24
 * bytes, or a read past the end of the file.
 *
 * @example ../examples/parse-mpls.ts#parse
 */
export function parseMpls(bytes: Uint8Array): Mpls {
  const r = new ByteReader(bytes);
  const signature = r.ascii(4);
  const version = r.ascii(4);
  if (signature !== 'MPLS') throw new ParseError(`mpls: bad signature "${signature}"`);
  checkVersion('mpls', version);
  const listPos = r.u32();
  const markPos = r.u32();
  const extPos = r.u32();

  r.seek(40);
  const appInfoLength = r.u32();
  const appInfoStart = r.position;
  r.skip(1);
  const playbackType = r.u8();
  r.skip(2);
  const uoMask = r.take(8).slice();
  let randomAccessFlag = false;
  let baseViewIsRight = false;
  if (appInfoLength >= 13) {
    randomAccessFlag = r.flag();
    r.skipBits(2); // audio_mix_flag, lossless_bypass_flag
    baseViewIsRight = r.flag();
  }
  r.seek(appInfoStart + appInfoLength);

  r.seek(listPos);
  r.u32(); // length
  r.skip(2);
  const itemCount = r.u16();
  const subPathCount = r.u16();
  const playItems: PlayItem[] = [];
  for (let i = 0; i < itemCount; i++) playItems.push(readPlayItem(r));
  const subPaths: SubPath[] = [];
  for (let i = 0; i < subPathCount; i++) subPaths.push(readSubPath(r));

  const extensions = readExtensions(bytes, extPos);
  return {
    version,
    playbackType,
    uoMask,
    ...(randomAccessFlag ? { randomAccessFlag } : {}),
    playItems,
    subPaths,
    marks: readMarks(r, markPos),
    pipMetadata: readPipMetadata(bytes, extensions),
    extSubPaths: readExtSubPaths(bytes, extensions),
    dependentVideo: readDependentVideo(bytes, extensions, playItems),
    baseViewIsRight,
  };
}

/** One entry of a playlist's extension data: its two ids and where its bytes lie in the file. */
interface ExtensionEntry {
  readonly id1: number;
  readonly id2: number;
  readonly start: number;
  readonly length: number;
}

/**
 * `bdmv_parse_extension_data` (`extdata_parse.c`): the entries of the extension data that lie inside the file. As in
 * libbluray a broken extension is not an error of the playlist: it reads as no entries.
 */
function readExtensions(bytes: Uint8Array, extPos: number): ExtensionEntry[] {
  if (extPos < 1 || extPos + 12 > bytes.length) return [];
  const out: ExtensionEntry[] = [];
  try {
    const r = new ByteReader(bytes);
    r.seek(extPos);
    if (r.u32() < 1) return [];
    r.skip(7); // relative start address, padding
    const count = r.u8();
    for (let i = 0; i < count; i++) {
      const id1 = r.u16();
      const id2 = r.u16();
      const start = r.u32();
      const length = r.u32();
      if (extPos + start + length > bytes.length) return [];
      out.push({ id1, id2, start: extPos + start, length });
    }
  } catch {
    return []; // a read past the end
  }
  return out;
}

/**
 * `_parse_subpath_extension`: the sub-paths of the extension entry with ID1 2 and ID2 2, where a 3D playlist keeps the
 * sub-path of its dependent view (type 8). Empty when the playlist has none or it can't be read.
 */
function readExtSubPaths(bytes: Uint8Array, extensions: readonly ExtensionEntry[]): SubPath[] {
  const entry = extensions.find((e) => e.id1 === 2 && e.id2 === 2);
  if (!entry) return [];
  try {
    const r = new ByteReader(bytes.subarray(0, entry.start + entry.length));
    r.seek(entry.start);
    r.u32(); // length
    const count = r.u16();
    const out: SubPath[] = [];
    for (let i = 0; i < count; i++) out.push(readSubPath(r));
    return out;
  } catch {
    return [];
  }
}

/**
 * The dependent view's stream of each play item, from `STN_table_SS` (the extension entry with ID1 2 and ID2 1): one
 * table per play item, each a 16-bit length, 16 bits of flags, then the dependent video's stream entry and its
 * attributes, the number of offset sequences and each PG stream's offset sequence (what follows for the menu
 * streams is not read). libbluray skips this entry;
 * the layout is as measured on a disc. Null for a play item whose entry is not a stream on a sub-path; empty when the
 * playlist has no table, or the table does not hold one whole entry per play item.
 */
function readDependentVideo(bytes: Uint8Array, extensions: readonly ExtensionEntry[], playItems: readonly PlayItem[]): (DependentVideo | null)[] {
  const entry = extensions.find((e) => e.id1 === 2 && e.id2 === 1);
  if (!entry) return [];
  const end = entry.start + entry.length;
  const out: (DependentVideo | null)[] = [];
  try {
    const r = new ByteReader(bytes.subarray(0, end));
    let at = entry.start;
    for (let i = 0; i < playItems.length; i++) {
      r.seek(at);
      const length = r.u16();
      const next = at + 2 + length;
      if (next > end) return [];
      r.skip(2); // fixed_offset_during_PopUp_flag and reserved bits
      const entryLength = r.u8();
      const entryStart = r.position;
      const type = r.u8();
      const subPathId = r.u8();
      const subClipId = r.u8();
      const pid = r.u16();
      r.seek(entryStart + entryLength);
      const attributesLength = r.u8();
      const attributesStart = r.position;
      const codingType = r.u8();
      if (r.position > next) return [];
      // then the number of offset sequences and, for each PG stream, its offset sequence and a byte of flags; a set
      // flag means more follows for that stream (views of its own), which is not read
      let offsetSequences = 0;
      let pgOffsetSequences: number[] = [];
      const after = attributesStart + attributesLength;
      if (after + 2 <= next) {
        r.seek(after);
        offsetSequences = r.u16() & 0x3f;
        const pgCount = playItems[i]!.stn.pg.length;
        if (r.position + 2 * pgCount <= next) {
          for (let k = 0; k < pgCount; k++) {
            const sequence = r.u8();
            if (r.u8() !== 0) {
              pgOffsetSequences = [];
              break;
            }
            pgOffsetSequences.push(sequence);
          }
        }
      }
      out.push(type === 2 ? { pid, codingType, subPathId, subClipId, offsetSequences, pgOffsetSequences } : null);
      at = next;
    }
  } catch {
    return [];
  }
  return out;
}

/**
 * The dependent view's clip of play item `index` of a 3D playlist: the clip the type 8 sub-path of the sub-path
 * extension gives that play item, with the PID `STN_table_SS` names. Null when the playlist is not 3D there.
 * @internal
 */
export function dependentClip(mpls: Mpls, index: number): { readonly clipId: string; readonly stcId: number; readonly pid: number } | null {
  const video = mpls.dependentVideo[index];
  if (!video) return null;
  // a sub-path id counts through the playlist's own sub-paths and on into the extension's
  const path = mpls.extSubPaths[video.subPathId - mpls.subPaths.length];
  if (!path || path.type !== 8) return null;
  const at = path.items[index];
  const item = at && at.syncPlayItemId === index ? at : path.items.find((i) => i.syncPlayItemId === index);
  return item ? { clipId: item.clipId, stcId: item.stcId, pid: video.pid } : null;
}

/**
 * `_parse_pip_metadata_extension`: the extension entry with ID1 1 and ID2 1. As in libbluray a broken extension is not
 * an error of the playlist: it reads as no metadata.
 */
function readPipMetadata(bytes: Uint8Array, extensions: readonly ExtensionEntry[]): PipMetadata[] {
  const entry = extensions.find((e) => e.id1 === 1 && e.id2 === 1);
  if (!entry) return [];
  try {
    const r = new ByteReader(bytes);
    return readPipBlocks(r, entry.start);
  } catch {
    return []; // a read past the end: no metadata
  }
}

function readPipBlocks(r: ByteReader, start: number): PipMetadata[] {
  r.seek(start);
  const length = r.u32();
  const count = r.u16();
  if (length < 1) return [];
  const out: PipMetadata[] = [];
  for (let i = 0; i < count; i++) {
    const clipRef = r.u16();
    const secondaryVideoRef = r.u8();
    r.skip(1);
    const timelineType = r.bits(4);
    const lumaKey = r.flag();
    const trickPlay = r.flag();
    r.skipBits(10);
    r.skip(1);
    const limit = r.u8();
    r.skip(2);
    const dataAddress = r.u32();
    const next = r.position;
    r.seek(start + dataAddress);
    const positions: PipPosition[] = [];
    const entries = r.u16();
    for (let k = 0; k < entries; k++) {
      const time = r.u32();
      const x = r.bits(12);
      const y = r.bits(12);
      const scale = r.bits(4);
      r.skipBits(4);
      positions.push({ time, x, y, scale });
    }
    r.seek(next);
    out.push({ clipRef, secondaryVideoRef, timelineType, lumaKey, trickPlay, upperLimitLumaKey: lumaKey ? limit : 0, positions });
  }
  return out;
}

function readSubPath(r: ByteReader): SubPath {
  const length = r.u32();
  const end = r.position + length;
  r.skip(1);
  const type = r.u8();
  r.skipBits(15);
  const isRepeat = r.flag();
  r.skip(1);
  const count = r.u8();
  const items: SubPlayItem[] = [];
  for (let i = 0; i < count; i++) items.push(readSubPlayItem(r));
  r.seek(end);
  return { type, isRepeat, items };
}

function readSubPlayItem(r: ByteReader): SubPlayItem {
  const length = r.u16();
  if (length < 24) throw new ParseError(`mpls: sub play item length ${length} is too short`); // as libbluray
  const start = r.position;
  const clipId = r.ascii(5);
  const codecId = r.ascii(4);
  r.skipBits(27);
  const connectionCondition = r.bits(4);
  const isMultiClip = r.flag();
  const stcId = r.u8();
  const inTime = r.u32();
  const outTime = r.u32();
  const syncPlayItemId = r.u16();
  const syncPts = r.u32();
  const clips: SubClipEntry[] = [{ clipId, codecId, stcId }];
  if (isMultiClip) {
    // as libbluray: a count under 1 is 1; an entry the item's length cuts off is left out
    const count = Math.max(1, r.u8());
    for (let i = 1; i < count && r.position + 10 <= start + length; i++) clips.push({ clipId: r.ascii(5), codecId: r.ascii(4), stcId: r.u8() });
  }
  r.seek(start + length);
  return { clipId, codecId, connectionCondition, isMultiClip, stcId, inTime, outTime, syncPlayItemId, syncPts, clips };
}

function readPlayItem(r: ByteReader): PlayItem {
  const length = r.u16();
  if (length < 18) throw new ParseError(`mpls: play item length ${length} is too short`); // as libbluray
  const start = r.position;
  const clipId = r.ascii(5);
  const codecId = r.ascii(4);
  r.skipBits(11);
  const isMultiAngle = r.flag();
  const connectionCondition = r.bits(4);
  const stcId = r.u8();
  const inTime = r.u32();
  const outTime = r.u32();
  const uoMask = r.take(8).slice();
  const randomAccessFlag = r.flag();
  r.skipBits(7);
  const stillMode = r.u8();
  const stillTimeField = r.u16();
  const angleClipIds: string[] = [];
  const angleStcIds: number[] = [];
  let angleCount = 1;
  let isDifferentAudios = false;
  let isSeamlessAngleChange = false;
  if (isMultiAngle) {
    angleCount = Math.max(1, r.u8());
    r.skipBits(6);
    isDifferentAudios = r.flag();
    isSeamlessAngleChange = r.flag();
    for (let a = 1; a < angleCount; a++) {
      angleClipIds.push(r.ascii(5));
      r.skip(4); // codec id
      angleStcIds.push(r.u8());
    }
  }
  const stn = readStn(r);
  r.seek(start + length);
  return {
    clipId,
    codecId,
    connectionCondition,
    stcId,
    inTime,
    outTime,
    uoMask,
    ...(randomAccessFlag ? { randomAccessFlag } : {}),
    stillMode,
    stillTime: stillMode === 1 ? stillTimeField : 0,
    isMultiAngle,
    angleCount,
    angleClipIds,
    angleStcIds,
    isDifferentAudios,
    isSeamlessAngleChange,
    stn,
  };
}

/**
 * The clip a play item plays at an angle (0-based) and its STC sequence, after libbluray `_fill_clip`: the angle's own
 * clip when the item has that angle, else the item's first clip, so a single-angle item plays the same at every angle.
 * @internal
 */
export function angleClip(item: PlayItem, angle: number): { readonly clipId: string; readonly stcId: number } {
  if (angle < 1 || angle >= item.angleCount) return { clipId: item.clipId, stcId: item.stcId };
  const clipId = item.angleClipIds[angle - 1];
  return clipId === undefined ? { clipId: item.clipId, stcId: item.stcId } : { clipId, stcId: item.angleStcIds[angle - 1] ?? 0 };
}

function readStn(r: ByteReader): StnTable {
  const length = r.u16();
  const start = r.position;
  r.skip(2);
  const videoCount = r.u8();
  const audioCount = r.u8();
  const pgCount = r.u8();
  const igCount = r.u8();
  const secondaryAudioCount = r.u8();
  const secondaryVideoCount = r.u8();
  const pipPgCount = r.u8();
  r.skip(5); // num_dv, reserved
  const readMany = (n: number, extra?: () => void): StreamEntry[] =>
    Array.from({ length: n }, () => {
      const s = readStream(r);
      extra?.();
      return s;
    });
  const refs = (): void => {
    const n = r.u8();
    r.skip(1 + n + (n % 2));
  };
  const video = readMany(videoCount);
  const audio = readMany(audioCount);
  const pg = readMany(pgCount);
  const pipPg = readMany(pipPgCount);
  const ig = readMany(igCount);
  const secondaryAudio = readMany(secondaryAudioCount, refs);
  const secondaryVideo = readMany(secondaryVideoCount, () => {
    refs();
    refs();
  });
  r.seek(start + length);
  return { video, audio, pg, ig, pipPg, secondaryAudio, secondaryVideo };
}

function readStream(r: ByteReader): StreamEntry {
  const entryLength = r.u8();
  const entryStart = r.position;
  const streamType = r.u8();
  let pid = 0;
  let subPathId = 0;
  let subClipId = 0;
  switch (streamType) {
    case 1:
      pid = r.u16();
      break;
    case 2:
      subPathId = r.u8();
      subClipId = r.u8();
      pid = r.u16();
      break;
    case 3:
    case 4:
      subPathId = r.u8();
      pid = r.u16();
      break;
    default:
      break;
  }
  r.seek(entryStart + entryLength);

  const attrLength = r.u8();
  const attrStart = r.position;
  const codingType = r.u8();
  let format = 0;
  let rate = 0;
  let lang = '';
  let charCode = 0;
  if (isVideoCoding(codingType)) {
    format = r.bits(4);
    rate = r.bits(4);
  } else if (isAudioCoding(codingType)) {
    format = r.bits(4);
    rate = r.bits(4);
    lang = r.ascii(3);
  } else if (codingType === CodingType.PG || codingType === CodingType.IG) {
    lang = r.ascii(3);
  } else if (codingType === CodingType.TEXT_SUBTITLE) {
    charCode = r.u8();
    lang = r.ascii(3);
  }
  r.seek(attrStart + attrLength);
  return { pid, codingType, format, rate, lang, charCode, subPath: streamType !== 1, streamType, subPathId, subClipId };
}

function readMarks(r: ByteReader, markPos: number): PlayListMark[] {
  if (markPos === 0) return [];
  r.seek(markPos);
  r.u32(); // length
  const count = r.u16();
  const marks: PlayListMark[] = [];
  for (let i = 0; i < count; i++) {
    r.skip(1);
    const type = r.u8();
    const playItemRef = r.u16();
    const time = r.u32();
    const entryEsPid = r.u16();
    const duration = r.u32();
    marks.push({ type, playItemRef, time, entryEsPid, duration });
  }
  return marks;
}
