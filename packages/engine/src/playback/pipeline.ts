/*
 * Derived from libbluray src/libbluray/bdnav/navigation.c (_fill_clip: the start packet and the angle's clip) and
 * src/libbluray/bluray.c (bd_seamless_angle_change, _bd_read: the change at an angle change point);
 * the rest is original.
 * Copyright (C) 2009-2010  John Stebbins
 * Copyright (C) 2010-2017  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { findEpAfter, findEpBefore, stcSpnRange, type Clpi, type EpEntry } from '@seikou/bdmv/clpi-parser';
import { PACKETS_PER_ALIGNED_UNIT, SOURCE_PACKET_SIZE, TS_PACKET_SIZE } from '@seikou/bdmv/demux/constants';
import { DiscError, type ByteSource } from '@seikou/bdmv/byte-source';
import { clipInfoPath, streamPath } from '../disc/open-disc';
import { DEFAULT_CHUNK_PACKETS, M2tsReader, type DemuxStats } from '@seikou/bdmv/demux/m2ts-reader';
import { angleClip, type PlayItem, type StreamEntry, type SubPath } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import type { Dsi, Pci } from '@seikou/dvd/ps/nav';
import type { DvdLpcmHeader } from '@seikou/dvd/ps/ps-reader';
import { subPathPlace } from '../nav/sub-path';
import type { Timeline } from '../nav/timeline';
import { StereoPairer } from './stereo-pairing';
import { audioEntryFor, igEntryFor } from './stream-selection';

/**
 * How far before a seek target PG is read (playlist time): the display set of a subtitle on screen at the target lies
 * before the keyframe the read starts at when the subtitle began earlier, so the PG PID alone is read from the EP-map
 * entry this much before the target. Display sets that already ended there are drawn and cleared in the same tick.
 */
export const PG_SEEK_LEAD_US = 5_000_000;

/**
 * The head of a clip read for a first play item that starts mid-clip (bytes): its graphics muxed ahead of the first
 * keyframe (an IG menu's display set at the clip start) lie in it. When the keyframe at the IN time is further in than
 * this, only the head's graphics are read and the read jumps to that keyframe, instead of reading every byte before it
 * as libbluray does: over the network those bytes are all downloaded first, a minute or more for a chapter playlist
 * deep into a film's clip.
 */
export const MID_CLIP_HEAD_BYTES = 8 * 1024 * 1024;

/**
 * The longest a seamless angle change may lie ahead of the picture on screen (playlist time). The change is made where
 * reading is, as libbluray's is, and reading runs ahead of the clock by what the decoder or the video element holds
 * (2 to 4 s on the canvas path, with the next point up to a GOP further); past this the change is a re-read at the current time instead, so the viewer never waits long for the new angle.
 */
export const SEAMLESS_ANGLE_MAX_WAIT_US = 5_000_000;

/** One access unit or PES payload the pipeline hands to a sink. */
export interface PipelineUnit {
  /** The payload bytes. */
  readonly data: Uint8Array;
  /** Playlist time. */
  readonly ptsUs: number;
  /** Playlist time of the decode timestamp, when the PES has one. */
  readonly dtsUs?: number;
  /** False when the PTS lies outside the play item's in/out range. */
  readonly inRange: boolean;
  /** The container's key-frame flag (a Matroska block's); absent for M2TS, whose decoders find key units themselves. */
  readonly key?: boolean;
  /** The PTS as the stream carries it (90 kHz, before the timeline); given for menu graphics, whose timeouts are stream times. */
  readonly streamPts?: number;
  /**
   * For a video unit of a 3D playlist read with its dependent view: that view's unit of the same picture, or null when
   * it has none. Absent when the dependent view is not read.
   */
  readonly dependent?: Uint8Array | null;
}

/** An audio unit, with what the decoder needs to know about its stream. */
export interface PipelineAudioUnit extends PipelineUnit {
  /** Coding type of the selected stream in this unit's play item. */
  readonly codingType: number;
  /** The PES header's extension stream id (`stream_id_extension`); absent when the PES has none. */
  readonly streamIdExtension?: number;
  /** A Matroska block's DiscardPadding in microseconds (an encode's last Opus packet). */
  readonly discardPaddingUs?: number;
  /** A DVD LPCM unit's packet header (its first packet's, when several were joined). */
  readonly dvdLpcm?: DvdLpcmHeader;
}

/** A unit of a secondary (picture-in-picture) video or audio stream carried in the main clip. */
export interface PipelineSecondaryUnit extends PipelineUnit {
  /** The stream's number in its play item's STN table, from 1 (what PSR14 holds). */
  readonly stream: number;
  /** Coding type of the stream. */
  readonly codingType: number;
  /** The PES header's extension stream id; absent when the PES has none. */
  readonly streamIdExtension?: number;
}

/** Where a pipeline delivers what it reads; implemented by the session on the engine worker. */
export interface PipelineSinks {
  /** A video unit. */
  video(unit: PipelineUnit): void;
  /** An audio unit of the selected stream. */
  audio(unit: PipelineAudioUnit): void;
  /** Graphics units of the selected IG stream (main path); without this sink no IG PID is read. */
  ig?(unit: PipelineUnit): void;
  /** Units of the PG PID set with setPgStream (main path); without this sink no PG PID is read. */
  pg?(unit: PipelineUnit): void;
  /**
   * Units of every PG stream the play item carries in its own clip, with the stream's PID, whichever is selected (a
   * Blu-ray playlist's pipeline only). With this sink `pg` gets nothing and setPgStream changes nothing: the host
   * decodes the stream it shows and can change to another without a new read.
   */
  pgStreams?(pid: number, unit: PipelineUnit): void;
  /**
   * Units of every secondary video stream the play item carries in its own clip (an in-mux picture-in-picture);
   * without this sink none is read. The session keeps the stream PSR14 selects.
   */
  secondaryVideo?(unit: PipelineSecondaryUnit): void;
  /** Units of every secondary audio stream the play item carries in its own clip; without this sink none is read. */
  secondaryAudio?(unit: PipelineSecondaryUnit): void;
  /**
   * A play item is about to be read, from `startUs` (playlist time: its start, or the seek target). Called before its
   * PIDs are chosen, so a setPgStream made here applies to this item.
   */
  itemStarted?(index: number, startUs: number): void;
  /**
   * A DVD's NAV pack: its PCI and the DSI of the same pack (null when it doesn't parse), with the VOBU's start time in playlist time. Only a DVD's
   * reads call it.
   */
  nav?(pci: Pci, dsi: Dsi | null, atUs: number): void;
  /**
   * The dependent view of a 3D playlist can't be read any more (its clip is missing, unreadable, or ended before the
   * base view's): video units come with no dependent unit from here on. Called once for a start().
   */
  stereoFailed?(reason: string): void;
  /** Backpressure: reading pauses while this returns true. */
  isFull(): boolean;
  /** Every play item has been read to its end. */
  ended(): void;
  /** Reading stopped on an error (a failed read, a damaged file); the pipeline does not go on. */
  failed(err: unknown): void;
}

/**
 * What the player drives a session's reads through: the M2TS reader (PlaybackPipeline), an encode's Matroska reader
 * (EncodePipeline) or a DVD title's program stream reader (DvdPipeline). All feed PipelineSinks.
 */
export interface SessionPipeline {
  /** Starts reading at `fromUs` (playlist time), stopping any read under way. */
  start(fromUs: number): void;
  /** Stops reading; a read in flight is cancelled. */
  stop(): void;
  /** Takes effect on the next play item read (or start()). */
  setPgStream(pid: number | null): void;
  /** Takes effect on the next start(). */
  setAudioStream(stream: number | null): void;
  /** Takes effect on the next start(). */
  setIgStream(stream: number | null): void;
  /**
   * Selects the angle (0-based) while `playheadUs` is on screen. `ok`: nothing more to do (what was read from the
   * playhead on already plays that angle, or the change is made at the next angle change point, or at the next
   * multi-angle play item). `restart`: data of another angle lies between the playhead and where reading is, and the
   * caller must start() again at the playhead to show the angle. Only a Blu-ray playlist's pipeline has angles.
   */
  setAngle?(angle: number, playheadUs: number): 'ok' | 'restart';
  /** The file being read and its rate in bytes per second, for the NAS start-up read-ahead; null between reads. */
  readonly reading: { readonly path: string; readonly recordingRate: number } | null;
  /** Playlist time the data delivered so far has surely reached, or null when unknown. */
  readonly readUs: number | null;
  /** After ended(): the playlist time the reads delivered up to, or null. */
  readonly doneUs: number | null;
  /** Corrupt packets and continuity errors counted so far, across all items read. */
  readonly stats: DemuxStats;
}

/** How far ahead of the main read's delivered time a sub-path's audio is read. */
const SUB_AUDIO_LEAD_US = 500_000;
/** The 33-bit PTS range in 90 kHz ticks. */
const PTS_WRAP = 2 ** 33;

/** The second reader's state for one play item: a sub-path's audio clip and how its times map to the playlist's. */
interface SubAudioRead {
  readonly reader: M2tsReader;
  readonly codingType: number;
  /** Playlist time the read starts at; a unit before it is delivered as out of range. */
  readonly startUs: number;
  /** Playlist time the item's audio ends at: the play item's end or the sub play item's OUT time. */
  readonly endUs: number;
  /** Playlist time of a 90 kHz PTS of the clip. */
  toUs(pts90: number): number;
  /** The latest playlist time delivered. */
  readUs: number;
  /** The clip is read to its end, or to `endUs`. */
  done: boolean;
}

/** What a `PlaybackPipeline` reads and how it maps it. */
export interface PipelineConfig {
  /** The disc's files. */
  readonly source: ByteSource;
  /** The playlist's play items on one continuous time line. */
  readonly timeline: Timeline;
  /** The CLPI of each clip, by clip id; its EP map places reads. */
  readonly clips: ReadonlyMap<string, Clpi>;
  /** The video stream's PID where a play item's own stream table lists no video. */
  readonly videoPid: number;
  /**
   * Reading stops before this play item (as at the playlist's end): the items from it on have another video (coding
   * type, format or rate), which the host opens the playlist again for. Default: the playlist is read to its end.
   */
  readonly endItem?: number;
  /** The playlist's sub-paths: an audio stream on a synchronous one is read from its own clip by a second reader. */
  readonly subPaths?: readonly SubPath[];
  /** False when nothing decodes the video: its PID is dropped by the demuxer (its EP map still places reads). */
  readonly readVideo?: boolean;
  /** Same order as the timeline items; each has its own STN, so a stream's PID can change per item. */
  readonly playItems: readonly PlayItem[];
  /** 1-based audio stream number, or null for no audio. */
  readonly audioStream: number | null;
  /** 1-based IG stream number (PSR0), or null/absent for no IG. */
  readonly igStream?: number | null;
  /** The head of a clip read before a mid-clip first item's keyframe; default MID_CLIP_HEAD_BYTES (tests make it small). */
  readonly midClipHeadBytes?: number;
  /** The angle played at first, 0-based (libbluray `NAV_TITLE.angle`); default 0. `clips` must hold every angle's clip. */
  readonly angle?: number;
  /**
   * For a 3D playlist played in 3D: the dependent view's clip of each play item (`dependentClip`), null where it has
   * none. Each is read beside its base clip and its units come with the video units. `clips` must hold these clips.
   */
  readonly dependentClips?: readonly ({ readonly clipId: string; readonly stcId: number; readonly pid: number } | null)[];
}

/**
 * Reads a playlist's clips in order from a start time and feeds access units to the sinks. It runs on the engine worker:
 * read-ahead through the `ByteSource` and the M2TS demuxer, backpressure from `isFull`, and cancellation of reads that a
 * seek or stop abandons. `start` begins at a playlist time, found through the EP map. A multi-angle play item is read from
 * the clip of the selected angle (`_fill_clip`); the other items play the same at every angle.
 */
export class PlaybackPipeline implements SessionPipeline {
  private generation = 0;
  private corruptPackets = 0;
  private continuityErrors = 0;
  /** Reader for the item being read; its counts join the totals when the item ends or a new read starts. */
  private current: M2tsReader | null = null;
  /** The second reader, of a sub-path's audio clip, beside `current`. */
  private side: M2tsReader | null = null;
  /** The stream file `current` reads and its clip's TS_recording_rate. */
  private currentClip: { readonly path: string; readonly recordingRate: number } | null = null;
  /** How `current` maps a source packet to playlist time (readUs). */
  private currentPlace: { readonly item: number; readonly clipId: string; readonly entries: readonly EpEntry[]; readonly startSpn: number; readonly endSpn: number; readonly startUs: number; readonly byRate: boolean; readonly recordingRate: number } | null = null;
  /** The selected angle, 0-based. */
  private angle: number;
  /** Between start() and stop(): what was read may still be waiting to be shown. */
  private running = false;
  /** The clip each play item was last read from since start(), by item index. */
  private readonly readClips = new Map<number, string>();
  /** A seamless angle change under way: `reader` ends at an angle change point, and the item goes on at `time45` in the selected angle's clip. */
  private pendingChange: { readonly reader: M2tsReader; readonly time45: number } | null = null;
  /** Playlist time the reads of this start() delivered up to, as of the last play item finished (doneUs). */
  private doneAtUs: number | null = null;
  private audioStream: number | null;
  private igStream: number | null;
  private pgPid: number | null = null;
  /** Reader of the dependent view's clip for the item being read. */
  private currentDependent: M2tsReader | null = null;
  /** The dependent view failed since start(): the rest is read without it. */
  private stereoOff = false;

  constructor(
    private readonly config: PipelineConfig,
    private readonly sinks: PipelineSinks,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.audioStream = config.audioStream;
    this.igStream = config.igStream ?? null;
    this.angle = config.angle ?? 0;
  }

  /**
   * Selects the angle (SessionPipeline.setAngle). A change inside the multi-angle item being read is seamless when the
   * item says so (`is_seamless_angle`) and its clip marks an angle change point ahead, no further than
   * SEAMLESS_ANGLE_MAX_WAIT_US from the playhead: reading ends there and goes on at the same time in the other angle's
   * clip (bd_seamless_angle_change). With no point left before the item's end, the item ends in the angle it has, when
   * that end is as near.
   */
  setAngle(angle: number, playheadUs: number): 'ok' | 'restart' {
    if (angle === this.angle) return 'ok';
    this.angle = angle;
    if (!this.running) return 'ok';
    const { timeline, playItems } = this.config;
    const wanted = (index: number): string => angleClip(playItems[index]!, angle).clipId;
    const place = this.currentPlace;
    const reader = this.current;
    // items read to their end that the playhead has not left: all must have been read at this angle
    const last = place ? place.item - 1 : timeline.items.length - 1;
    for (let k = timeline.locate(playheadUs).item.index; k <= last; k++) {
      const read = this.readClips.get(k);
      if (read !== undefined && read !== wanted(k)) return 'restart';
    }
    if (!place || !reader) return 'ok';
    if (this.pendingChange?.reader === reader) return 'ok'; // the change point is set: the angle is read when it is reached
    if (place.clipId === wanted(place.item)) return 'ok';
    if (!playItems[place.item]!.isSeamlessAngleChange) return 'restart';
    const item = timeline.items[place.item]!;
    const points = place.entries.filter((e) => e.angleChange === true);
    if (points.length === 0) return 'restart';
    const from = reader.deliveredSpn;
    const point = points.find((e) => e.spn >= from && e.spn < place.endSpn && e.pts > item.inTime && e.pts < item.outTime);
    // no point left in what is still to read: the item ends in the angle it has, when that end is near
    const atUs = point ? timeline.toPlaylistUs(place.item, point.pts * 2).us : timeline.itemStartUs(place.item) + ((item.outTime - item.inTime) * 1000) / 45;
    if (atUs - playheadUs > SEAMLESS_ANGLE_MAX_WAIT_US) return 'restart';
    if (!point) return 'ok';
    if (!reader.endAt(point.spn)) return 'restart';
    this.pendingChange = { reader, time45: point.pts };
    return 'ok';
  }

  /** Takes effect on the next start(). */
  setIgStream(stream: number | null): void {
    this.igStream = stream;
  }

  /** Takes effect on the next play item read (or start()). */
  setPgStream(pid: number | null): void {
    this.pgPid = pid;
  }

  /** Takes effect on the next start(). */
  setAudioStream(stream: number | null): void {
    this.audioStream = stream;
  }

  /** The clip being read: its stream file and TS_recording_rate (bytes per second); null between reads. */
  get reading(): { readonly path: string; readonly recordingRate: number } | null {
    return this.currentClip;
  }

  /**
   * Playlist time the data delivered so far has surely reached (a lower bound), so reading can be paced on the clock
   * without decoding anything: the EP-map entry at or before the end of the chunks handed out (not the prefetch), else
   * the clip's TS_recording_rate counted from the read's first packet, but only when that packet is where the play
   * item's IN time is: a read from the item's start whose IN time is its STC sequence's start. Null when that is
   * unknown (no EP map, no rate, a seek inside an item without an EP map, or an IN time after the sequence's start):
   * then reading is not paced on it. Null between reads too.
   */
  get readUs(): number | null {
    const reader = this.current;
    const place = this.currentPlace;
    if (!reader || !place) return null;
    const { timeline } = this.config;
    const item = timeline.items[place.item]!;
    const endUs = timeline.itemStartUs(place.item) + ((item.outTime - item.inTime) * 1000) / 45;
    const spn = reader.deliveredSpn;
    const entries = place.entries;
    if (entries.length > 0) {
      let lo = 0;
      let hi = entries.length; // the first entry after spn (entries ascend in spn); the one before it is at or before spn
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (entries[mid]!.spn <= spn) lo = mid + 1;
        else hi = mid;
      }
      if (lo === 0) return null; // not yet at the first entry: a little lead-in, not paced
      return Math.min(endUs, timeline.toPlaylistUs(place.item, entries[lo - 1]!.pts * 2).us);
    }
    if (place.byRate) {
      return Math.min(endUs, place.startUs + (((spn - place.startSpn) * TS_PACKET_SIZE) / place.recordingRate) * 1e6);
    }
    return null;
  }

  /**
   * After ended(): the playlist time the reads delivered up to. That is the last item's OUT time when its data was all
   * there, or as far as known (readUs) when the file ended early. Null when nothing was known.
   */
  get doneUs(): number | null {
    return this.doneAtUs;
  }

  /** Corrupt packets and continuity errors counted so far, over every item read since construction. */
  get stats(): DemuxStats {
    const live = this.current?.stats;
    return { corruptPackets: this.corruptPackets + (live?.corruptPackets ?? 0), continuityErrors: this.continuityErrors + (live?.continuityErrors ?? 0) };
  }

  private retire(reader: M2tsReader | null): void {
    if (!reader) return;
    this.corruptPackets += reader.stats.corruptPackets;
    this.continuityErrors += reader.stats.continuityErrors;
    if (this.current === reader) {
      this.current = null;
      this.currentClip = null;
      this.currentPlace = null;
    }
  }

  /** Starts reading at `fromUs` (playlist microseconds), abandoning any earlier read; failures reach `sinks.failed`. */
  start(fromUs: number): void {
    const gen = ++this.generation;
    this.running = true;
    this.readClips.clear();
    this.pendingChange = null;
    this.run(gen, fromUs).catch((err: unknown) => {
      if (gen === this.generation) this.sinks.failed(err);
    });
  }

  /** Stops reading and cancels the read in flight. */
  stop(): void {
    this.generation++;
    this.running = false;
    this.current?.cancel(); // don't let a read nobody wants keep the disk (or network share) busy
    this.side?.cancel();
    this.currentDependent?.cancel();
  }

  /** The dependent view can't go on: said once for a start(), and the reads after it leave it out. */
  private failStereo(reason: string): void {
    this.currentDependent?.cancel();
    this.currentDependent = null;
    if (this.stereoOff) return;
    this.stereoOff = true;
    this.sinks.stereoFailed?.(reason);
  }

  /**
   * Opens the clip an audio stream on a sub-path is read from, for play item `i` from playlist time `startUs`: the
   * SubPlayItem playing there and its clip entry (subPathPlace), read from the access point at or before its time
   * for `startUs`. Where the sync fields place nothing, the sub play item the stream's id indexes is read on the main
   * clip's own times. Null when there is no such clip to read: the item then plays without sound.
   */
  private openSubAudio(i: number, entry: StreamEntry, startUs: number): SubAudioRead | null {
    const { timeline, clips, source, subPaths } = this.config;
    const item = timeline.items[i]!;
    const start45 = Math.round((startUs * 45) / 1000);
    const placed = subPaths ? subPathPlace(subPaths, timeline.items, entry.subPathId, entry.subClipId, start45) : null;
    const byIndex = subPaths?.[entry.subPathId]?.items[entry.subClipId];
    const place = placed
      ? { clipId: placed.clipId, stcId: placed.stcId, clip45: placed.clip45, out45: placed.out45 }
      : byIndex
        ? { clipId: byIndex.clipId, stcId: byIndex.stcId, clip45: item.inTime + (start45 - item.start), out45: Infinity }
        : null;
    if (!place) return null;
    const itemEndUs = timeline.itemStartUs(i) + ((item.outTime - item.inTime) * 1000) / 45;
    const endUs = Math.min(itemEndUs, startUs + ((place.out45 - place.clip45) * 1000) / 45);
    const clip = clips.get(place.clipId);
    let startSpn = 0;
    let endSpn: number | undefined;
    if (clip) {
      const range = stcSpnRange(clip, place.stcId);
      const rangeEnd = Number.isFinite(range.endSpn) ? range.endSpn : undefined;
      const ep = clip.epMaps.find((m) => m.pid === entry.pid) ?? clip.epMaps[0];
      startSpn = ep ? (findEpBefore(ep, place.clip45, range)?.spn ?? range.startSpn) : range.startSpn;
      endSpn = ep && Number.isFinite(place.out45) ? (findEpAfter(ep, place.out45, range)?.spn ?? rangeEnd) : rangeEnd;
    }
    let reader: M2tsReader;
    try {
      reader = new M2tsReader({ source, path: streamPath(place.clipId), startSpn, endSpn, pids: new Set([entry.pid]) });
    } catch {
      return null; // the clip's file is not there
    }
    this.side?.cancel();
    this.side = reader;
    const clip90 = place.clip45 * 2;
    return {
      reader,
      codingType: entry.codingType,
      startUs,
      endUs,
      // (a clip time before the start, within half the 33-bit range, is before it; past that the PTS wrapped)
      toUs: (pts90) => startUs + (((((pts90 - clip90) % PTS_WRAP) + PTS_WRAP + PTS_WRAP / 2) % PTS_WRAP) - PTS_WRAP / 2) / 0.09,
      readUs: -Infinity,
      done: false,
    };
  }

  /**
   * Hands on the sub-path audio up to playlist time `untilUs` (and no further than its item's end). False when the
   * read was superseded meanwhile. A read that fails ends the item's sound; the picture goes on.
   */
  private async pumpSubAudio(side: SubAudioRead, gen: number, untilUs: number): Promise<boolean> {
    while (!side.done && side.readUs < untilUs) {
      let batch: Awaited<ReturnType<M2tsReader['next']>>;
      try {
        batch = await side.reader.next();
      } catch {
        if (gen !== this.generation) return false;
        side.done = true;
        break;
      }
      if (gen !== this.generation) return false;
      if (batch === null) {
        side.done = true;
        break;
      }
      for (const pes of batch) {
        if (pes.pts === undefined) continue;
        const us = side.toUs(pes.pts);
        if (us >= side.endUs) {
          side.done = true;
          break;
        }
        if (us > side.readUs) side.readUs = us;
        this.sinks.audio({ data: pes.payload, ptsUs: us, inRange: us >= side.startUs, codingType: side.codingType, streamIdExtension: pes.streamIdExtension });
      }
    }
    return true;
  }

  private async run(gen: number, fromUs: number): Promise<void> {
    this.doneAtUs = null;
    this.stereoOff = false;
    const pairer = new StereoPairer();
    const { source, timeline, clips, playItems } = this.config;
    const endItem = Math.min(timeline.items.length, this.config.endItem ?? Infinity);
    const readVideo = this.config.readVideo ?? true;
    const audioStream = this.audioStream;
    const igStream = this.sinks.ig ? this.igStream : null;
    const startPos = timeline.locate(fromUs);

    for (let i = startPos.item.index; i < endItem; i++) {
      const item = timeline.items[i];
      if (item.outTime <= item.inTime) continue;
      // each play item's own stream table names its video
      const videoPid = playItems[i]!.stn.video.find((e) => !e.subPath)?.pid ?? this.config.videoPid;
      // The item is read once, or once more for each seamless angle change inside it: `joinAt` is the 45 kHz clip time
      // at which the read goes on in the selected angle's clip (_change_angle, then _clip_seek_time).
      let joinAt: number | null = null;
      // audio on a sub-path: read from its own clip for this item, in step with the main read (an angle change keeps it)
      const subAudioEntry = audioEntryFor(playItems[i], audioStream, this.config.subPaths);
      const sideAudio = subAudioEntry?.subPath ? this.openSubAudio(i, subAudioEntry, i === startPos.item.index ? fromUs : timeline.itemStartUs(i)) : null;
      for (;;) {
        const { clipId, stcId } = angleClip(playItems[i]!, this.angle);
        const clip = clips.get(clipId);
        if (!clip) throw new DiscError('missing-file', `Missing clip info for ${clipId}`, [clipInfoPath(clipId)]);
        if (joinAt === null) {
          this.sinks.itemStarted?.(i, i === startPos.item.index ? fromUs : timeline.itemStartUs(i));
          if (gen !== this.generation) return;
        }
        const allPg = this.sinks.pgStreams !== undefined;
        const pgPid = !allPg && this.sinks.pg ? this.pgPid : null;
        // every PG stream in the item's own clip when the host takes them all, else the selected one
        const pgPids = new Set<number>(
          allPg ? playItems[i]!.stn.pg.filter((e) => e.streamType === 1 && e.codingType === CodingType.PG && e.pid > 0).map((e) => e.pid) : pgPid !== null ? [pgPid] : [],
        );
        const audioEntry = subAudioEntry?.subPath ? null : subAudioEntry;
        const pids = new Set<number>(readVideo ? [videoPid] : []);
        if (audioEntry) pids.add(audioEntry.pid);
        const igEntry = igEntryFor(playItems[i], igStream);
        if (igEntry) pids.add(igEntry.pid);
        for (const pid of pgPids) pids.add(pid);
        const secondary = new Map<number, { readonly video: boolean; readonly stream: number; readonly codingType: number }>();
        const inMux = (list: readonly StreamEntry[], video: boolean): void => list.forEach((e, n) => {
          if ((e.streamType === 1 || e.streamType === 3) && !pids.has(e.pid)) {
            pids.add(e.pid);
            secondary.set(e.pid, { video, stream: n + 1, codingType: e.codingType });
          }
        });
        if (this.sinks.secondaryVideo && readVideo) inMux(playItems[i].stn.secondaryVideo, true);
        if (this.sinks.secondaryAudio) inMux(playItems[i].stn.secondaryAudio, false);
        const ep = clip.epMaps.find((m) => m.pid === videoPid) ?? clip.epMaps[0];
        const target = joinAt ?? (i === startPos.item.index ? startPos.clipTime45 : item.inTime);
        // PTS can restart inside a clip; only this item's STC sequence is meaningful (libbluray clpi_lookup_spn).
        const range = stcSpnRange(clip, stcId);
        const rangeEnd = Number.isFinite(range.endSpn) ? range.endSpn : undefined;
        // _fill_clip: the first play item and seamless ones (connection 5, 6) start at packet 0, so data muxed ahead of the
        // first keyframe (an IG display set at the clip start) is read; a seek inside the item starts at its keyframe.
        const cc = playItems[i]?.connectionCondition;
        const fromClipStart = joinAt === null && target <= item.inTime && (i === 0 || cc === 5 || cc === 6);
        const startEntry = fromClipStart || !ep ? undefined : findEpBefore(ep, target, range);
        const startSpn = startEntry?.spn ?? range.startSpn;
        /** The 45 kHz time of the key picture the video read starts at; null when it starts at the clip's (or the sequence's) first packet. */
        let videoStart45: number | null = startEntry?.pts ?? null;
        const endSpn = ep ? (findEpAfter(ep, item.outTime, range)?.spn ?? rangeEnd) : rangeEnd;
        // A seek inside the item: PG alone from a few seconds earlier (not before the item's IN time, so never a previous
        // item's subtitle), so a subtitle shown since before the keyframe comes back; the reader passes the other PIDs from
        // the keyframe on, as before. The 45 kHz clip time here is unwrapped (IN time plus offset), as for the keyframe.
        let lead: { fromSpn: number; pids: ReadonlySet<number> } | undefined;
        let readerStartSpn = startSpn;
        if (pgPids.size > 0 && ep && joinAt === null && i === startPos.item.index && !fromClipStart && target > item.inTime) {
          const leadTarget = Math.max(item.inTime, target - Math.round((PG_SEEK_LEAD_US * 45) / 1000));
          const fromSpn = findEpBefore(ep, leadTarget, range)?.spn ?? range.startSpn;
          if (fromSpn < startSpn) lead = { fromSpn, pids: pgPids };
        }
        // The playlist's first item read from packet 0 with its IN time past the clip's first keyframe: video only from the
        // keyframe at or before the IN time, where a decode can start, so the clip's earlier pictures are not decoded for
        // nothing (a software decoder would spend minutes on them before the first picture). Audio and graphics still come
        // from packet 0. A seamless item (connection 5, 6) is never cut: its first pictures may continue the previous clip.
        // When that keyframe lies past the clip's head (MID_CLIP_HEAD_BYTES), only the head's graphics are read, then PG
        // from a few seconds before the IN time as on a seek, then everything from the keyframe: the bytes between are skipped.
        let head: { fromSpn: number; toSpn: number; pids: ReadonlySet<number> } | undefined;
        if (fromClipStart && i === 0 && i === startPos.item.index && ep) {
          const key = findEpBefore(ep, item.inTime, range);
          const headEnd = startSpn + Math.ceil((this.config.midClipHeadBytes ?? MID_CLIP_HEAD_BYTES) / SOURCE_PACKET_SIZE);
          if (key && key.pts <= item.inTime && alignedUnit(key.spn) > alignedUnit(headEnd)) {
            readerStartSpn = key.spn;
            videoStart45 = key.pts;
            const graphics = new Set([...pids].filter((pid) => pgPids.has(pid) || pid === igEntry?.pid));
            if (graphics.size > 0) head = { fromSpn: startSpn, toSpn: headEnd, pids: graphics };
            if (pgPids.size > 0) {
              // a subtitle on screen at the IN time may have begun before it, inside the same clip (a read from packet 0 had it)
              const leadTarget = item.inTime - Math.round((PG_SEEK_LEAD_US * 45) / 1000);
              const fromSpn = findEpBefore(ep, leadTarget, range)?.spn ?? key.spn;
              if (fromSpn < key.spn) lead = { fromSpn, pids: pgPids };
            }
          } else if (readVideo && key && key.pts <= item.inTime && alignedUnit(key.spn) > alignedUnit(startSpn)) {
            readerStartSpn = key.spn;
            videoStart45 = key.pts;
            lead = { fromSpn: startSpn, pids: new Set([...pids].filter((pid) => pid !== videoPid)) };
          }
        }
        // A seamless multi-angle item is read about a second at a time, however low its bit rate: a whole read is
        // handed out at once, and a change can only be made at a point no read has passed.
        const chunkPackets = playItems[i]!.isSeamlessAngleChange && playItems[i]!.angleCount > 1 ? secondOfPackets(clip, item.outTime - item.inTime, range.startSpn, endSpn) : undefined;
        const reader = new M2tsReader({ source, path: streamPath(clipId), startSpn: readerStartSpn, exactStart: joinAt !== null, endSpn, pids, lead, head, chunkPackets });
        this.current?.cancel();
        this.retire(this.current); // a stopped earlier read keeps its counts
        this.current = reader;
        this.currentClip = { path: streamPath(clipId), recordingRate: clip.recordingRate };
        this.readClips.set(i, clipId);
        const entries = ep?.entries.filter((e) => e.spn >= range.startSpn && e.spn < range.endSpn) ?? [];
        const placeStartUs = joinAt !== null ? timeline.itemStartUs(i) + ((joinAt - item.inTime) * 1000) / 45 : i === startPos.item.index ? fromUs : timeline.itemStartUs(i);
        const byRate = clip.recordingRate > 0 && placeStartUs <= timeline.itemStartUs(i) && inTimeAtStcStart(clip, stcId, item.inTime);
        this.currentPlace = { item: i, clipId, entries, startSpn, endSpn: endSpn ?? clip.numSourcePackets, startUs: placeStartUs, byRate, recordingRate: clip.recordingRate };

        // The dependent view of a 3D item, read beside it from the key picture of the same time. Not for a multi-angle
        // item, whose dependent clips per angle are not read.
        pairer.reset();
        this.currentDependent?.cancel();
        this.currentDependent = null;
        const dep = readVideo && !this.stereoOff && joinAt === null && playItems[i]!.angleCount <= 1 ? (this.config.dependentClips?.[i] ?? null) : null;
        const stereo = this.config.dependentClips !== undefined && readVideo;
        let depReader: M2tsReader | null = null;
        if (dep) {
          const depClip = clips.get(dep.clipId);
          if (!depClip || !source.exists(streamPath(dep.clipId))) this.failStereo(`the dependent view's clip ${dep.clipId} is missing`);
          else {
            const depEp = depClip.epMaps.find((m) => m.pid === dep.pid) ?? depClip.epMaps[0];
            const depRange = stcSpnRange(depClip, dep.stcId);
            const depStart = videoStart45 === null || !depEp ? depRange.startSpn : (findEpBefore(depEp, videoStart45, depRange)?.spn ?? depRange.startSpn);
            const depEnd = depEp ? (findEpAfter(depEp, item.outTime, depRange)?.spn ?? (Number.isFinite(depRange.endSpn) ? depRange.endSpn : undefined)) : Number.isFinite(depRange.endSpn) ? depRange.endSpn : undefined;
            depReader = new M2tsReader({ source, path: streamPath(dep.clipId), startSpn: depStart, endSpn: depEnd, pids: new Set([dep.pid]) });
            this.currentDependent = depReader;
          }
        }
        if (!depReader) pairer.dependentEnded(); // an item with no dependent view, or one that can't be read: its units go out alone
        const depPid = dep?.pid;
        /** Sends the video units whose dependent unit is known, reading the dependent clip as far as they need. */
        const sendPairs = async (): Promise<boolean> => {
          for (;;) {
            for (const pair of pairer.take()) this.sinks.video({ ...pair.base, dependent: pair.dependent });
            if (pairer.waiting === 0 || !depReader || this.currentDependent !== depReader) return true;
            let batch: Awaited<ReturnType<M2tsReader['next']>>;
            try {
              batch = await depReader.next();
            } catch (err) {
              if (gen !== this.generation) return false;
              this.failStereo(`the dependent view could not be read: ${err instanceof Error ? err.message : String(err)}`);
              pairer.dependentEnded();
              continue;
            }
            if (gen !== this.generation) return false;
            if (batch === null) {
              // the base view still has pictures the dependent view never gave: it ended early
              if (this.currentDependent === depReader) this.failStereo("the dependent view's clip ended before the base view's");
              pairer.dependentEnded();
              continue;
            }
            for (const pes of batch) {
              if (pes.pid !== depPid || pes.pts === undefined) continue;
              pairer.pushDependent({ data: pes.payload, ptsUs: timeline.toPlaylistUs(i, pes.pts).us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange: true });
            }
          }
        };

        for (;;) {
          while (this.sinks.isFull()) {
            await this.wait(5);
            if (gen !== this.generation) return;
          }
          if (gen !== this.generation) return;
          const batch = await reader.next();
          if (gen !== this.generation) return;
          if (batch === null) break;
          if (sideAudio) {
            // The sub-path's audio for the time this read covers goes first, and a little more: the host counts audio
            // that has not come by the time the video is well past it as missing.
            let reachedUs = -Infinity;
            for (const pes of batch) {
              if (pes.pts === undefined) continue;
              const { us, inRange } = timeline.toPlaylistUs(i, pes.pts);
              if (inRange && us > reachedUs) reachedUs = us;
            }
            if (!(await this.pumpSubAudio(sideAudio, gen, reachedUs + SUB_AUDIO_LEAD_US))) return;
          }
          for (const pes of batch) {
            if (gen !== this.generation) return;
            if (pes.pts === undefined) continue;
            const { us, inRange } = timeline.toPlaylistUs(i, pes.pts);
            if (readVideo && pes.pid === videoPid) {
              const unit: PipelineUnit = { data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange };
              if (stereo) pairer.pushBase(unit);
              else this.sinks.video(unit);
            }
            else if (igEntry && pes.pid === igEntry.pid) this.sinks.ig?.({ data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange, streamPts: pes.pts });
            else if (pgPids.has(pes.pid)) {
              const unit = { data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange };
              if (allPg) this.sinks.pgStreams!(pes.pid, unit);
              else this.sinks.pg?.(unit);
            }
            else if (audioEntry && pes.pid === audioEntry.pid) {
              this.sinks.audio({ data: pes.payload, ptsUs: us, inRange, codingType: audioEntry.codingType, streamIdExtension: pes.streamIdExtension });
            } else {
              const sec = secondary.get(pes.pid);
              if (sec) {
                const unit: PipelineSecondaryUnit = { data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange, stream: sec.stream, codingType: sec.codingType, streamIdExtension: pes.streamIdExtension };
                if (sec.video) this.sinks.secondaryVideo?.(unit);
                else this.sinks.secondaryAudio?.(unit);
              }
            }
          }
          if (stereo && !(await sendPairs())) return;
        }
        if (stereo) {
          if (!(await sendPairs())) return;
          this.currentDependent?.cancel();
          this.currentDependent = null;
        }
        const change = this.pendingChange;
        if (change?.reader === reader) {
          // the angle change point was reached: the item goes on there in the clip of the angle now selected
          this.pendingChange = null;
          this.retire(reader);
          joinAt = change.time45;
          continue;
        }
        // read to its end (the file not cut short of the range): delivered up to the item's OUT time; else as far as known
        const fileEnd = Math.floor(source.size(streamPath(clipId)) / SOURCE_PACKET_SIZE);
        const complete = fileEnd >= (endSpn ?? clip.numSourcePackets);
        this.doneAtUs = complete ? timeline.itemStartUs(i) + ((item.outTime - item.inTime) * 1000) / 45 : (this.readUs ?? this.doneAtUs);
        this.retire(reader);
        break;
      }
      if (sideAudio) {
        // the rest of the item's audio, then the clip is let go
        if (!(await this.pumpSubAudio(sideAudio, gen, Infinity))) return;
        sideAudio.reader.cancel();
        if (this.side === sideAudio.reader) this.side = null;
      }
    }
    if (gen === this.generation) this.sinks.ended();
  }
}

/** About a second of a play item's packets (its packets over its length in 45 kHz ticks), at most a read's usual size. */
function secondOfPackets(clip: Clpi, length45: number, startSpn: number, endSpn: number | undefined): number {
  const packets = (endSpn ?? clip.numSourcePackets) - startSpn;
  if (length45 <= 0 || packets <= 0) return DEFAULT_CHUNK_PACKETS;
  return Math.min(DEFAULT_CHUNK_PACKETS, Math.max(PACKETS_PER_ALIGNED_UNIT, Math.ceil((packets * 45_000) / length45)));
}

/** The first packet of the aligned unit that holds `spn`: where M2tsReader starts a read placed at `spn`. */
function alignedUnit(spn: number): number {
  return Math.floor(spn / PACKETS_PER_ALIGNED_UNIT) * PACKETS_PER_ALIGNED_UNIT;
}

/** Whether the play item's IN time (45 kHz) is where its STC sequence starts, within a frame (the read's first packet is there). */
function inTimeAtStcStart(clip: Clpi, stcId: number, inTime: number): boolean {
  for (const atc of clip.atcSequences) {
    const stc = atc.stc[stcId - atc.offsetStcId];
    if (stc) return Math.abs(inTime - stc.presentationStart) <= 45_000 / 24;
  }
  return false;
}
