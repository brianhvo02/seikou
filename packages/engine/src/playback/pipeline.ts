/*
 * Derived from libbluray src/libbluray/bdnav/navigation.c (_fill_clip: the start packet);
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
import { M2tsReader, type DemuxStats } from '@seikou/bdmv/demux/m2ts-reader';
import type { PlayItem } from '@seikou/bdmv/mpls-parser';
import type { Dsi, Pci } from '@seikou/dvd/ps/nav';
import type { DvdLpcmHeader } from '@seikou/dvd/ps/ps-reader';
import type { Timeline } from '../nav/timeline';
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
   * A play item is about to be read, from `startUs` (playlist time: its start, or the seek target). Called before its
   * PIDs are chosen, so a setPgStream made here applies to this item.
   */
  itemStarted?(index: number, startUs: number): void;
  /**
   * A DVD's NAV pack: its PCI and the DSI of the same pack (null when it doesn't parse), with the VOBU's start time in playlist time. Only a DVD's
   * reads call it.
   */
  nav?(pci: Pci, dsi: Dsi | null, atUs: number): void;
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
  /** The file being read and its rate in bytes per second, for the NAS start-up read-ahead; null between reads. */
  readonly reading: { readonly path: string; readonly recordingRate: number } | null;
  /** Playlist time the data delivered so far has surely reached, or null when unknown. */
  readonly readUs: number | null;
  /** After ended(): the playlist time the reads delivered up to, or null. */
  readonly doneUs: number | null;
  /** Corrupt packets and continuity errors counted so far, across all items read. */
  readonly stats: DemuxStats;
}

/** What a `PlaybackPipeline` reads and how it maps it. */
export interface PipelineConfig {
  /** The disc's files. */
  readonly source: ByteSource;
  /** The playlist's play items on one continuous time line. */
  readonly timeline: Timeline;
  /** The CLPI of each clip, by clip id; its EP map places reads. */
  readonly clips: ReadonlyMap<string, Clpi>;
  /** The video stream's PID in the first play item. */
  readonly videoPid: number;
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
}

/**
 * Reads a playlist's clips in order from a start time and feeds access units to the sinks. It runs on the engine worker:
 * read-ahead through the `ByteSource` and the M2TS demuxer, backpressure from `isFull`, and cancellation of reads that a
 * seek or stop abandons. `start` begins at a playlist time, found through the EP map.
 */
export class PlaybackPipeline implements SessionPipeline {
  private generation = 0;
  private corruptPackets = 0;
  private continuityErrors = 0;
  /** Reader for the item being read; its counts join the totals when the item ends or a new read starts. */
  private current: M2tsReader | null = null;
  /** The stream file `current` reads and its clip's TS_recording_rate. */
  private currentClip: { readonly path: string; readonly recordingRate: number } | null = null;
  /** How `current` maps a source packet to playlist time (readUs). */
  private currentPlace: { readonly item: number; readonly entries: readonly EpEntry[]; readonly startSpn: number; readonly startUs: number; readonly byRate: boolean; readonly recordingRate: number } | null = null;
  /** Playlist time the reads of this start() delivered up to, as of the last play item finished (doneUs). */
  private doneAtUs: number | null = null;
  private audioStream: number | null;
  private igStream: number | null;
  private pgPid: number | null = null;

  constructor(
    private readonly config: PipelineConfig,
    private readonly sinks: PipelineSinks,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.audioStream = config.audioStream;
    this.igStream = config.igStream ?? null;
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
    this.run(gen, fromUs).catch((err: unknown) => {
      if (gen === this.generation) this.sinks.failed(err);
    });
  }

  /** Stops reading and cancels the read in flight. */
  stop(): void {
    this.generation++;
    this.current?.cancel(); // don't let a read nobody wants keep the disk (or network share) busy
  }

  private async run(gen: number, fromUs: number): Promise<void> {
    this.doneAtUs = null;
    const { source, timeline, clips, videoPid, playItems } = this.config;
    const readVideo = this.config.readVideo ?? true;
    const audioStream = this.audioStream;
    const igStream = this.sinks.ig ? this.igStream : null;
    const startPos = timeline.locate(fromUs);

    for (let i = startPos.item.index; i < timeline.items.length; i++) {
      const item = timeline.items[i];
      if (item.outTime <= item.inTime) continue;
      const clip = clips.get(item.clipId);
      if (!clip) throw new DiscError('missing-file', `Missing clip info for ${item.clipId}`, [clipInfoPath(item.clipId)]);
      this.sinks.itemStarted?.(i, i === startPos.item.index ? fromUs : timeline.itemStartUs(i));
      if (gen !== this.generation) return;
      const pgPid = this.sinks.pg ? this.pgPid : null;
      const audioEntry = audioEntryFor(playItems[i], audioStream);
      const pids = new Set<number>(readVideo ? [videoPid] : []);
      if (audioEntry) pids.add(audioEntry.pid);
      const igEntry = igEntryFor(playItems[i], igStream);
      if (igEntry) pids.add(igEntry.pid);
      if (pgPid !== null) pids.add(pgPid);
      const ep = clip.epMaps.find((m) => m.pid === videoPid) ?? clip.epMaps[0];
      const target = i === startPos.item.index ? startPos.clipTime45 : item.inTime;
      // PTS can restart inside a clip; only this item's STC sequence is meaningful (libbluray clpi_lookup_spn).
      const range = stcSpnRange(clip, item.stcId);
      const rangeEnd = Number.isFinite(range.endSpn) ? range.endSpn : undefined;
      // _fill_clip: the first play item and seamless ones (connection 5, 6) start at packet 0, so data muxed ahead of the
      // first keyframe (an IG display set at the clip start) is read; a seek inside the item starts at its keyframe.
      const cc = playItems[i]?.connectionCondition;
      const fromClipStart = target <= item.inTime && (i === 0 || cc === 5 || cc === 6);
      const startSpn = fromClipStart || !ep ? range.startSpn : (findEpBefore(ep, target, range)?.spn ?? range.startSpn);
      const endSpn = ep ? (findEpAfter(ep, item.outTime, range)?.spn ?? rangeEnd) : rangeEnd;
      // A seek inside the item: PG alone from a few seconds earlier (not before the item's IN time, so never a previous
      // item's subtitle), so a subtitle shown since before the keyframe comes back; the reader passes the other PIDs from
      // the keyframe on, as before. The 45 kHz clip time here is unwrapped (IN time plus offset), as for the keyframe.
      let lead: { fromSpn: number; pids: ReadonlySet<number> } | undefined;
      let readerStartSpn = startSpn;
      if (pgPid !== null && ep && i === startPos.item.index && !fromClipStart && target > item.inTime) {
        const leadTarget = Math.max(item.inTime, target - Math.round((PG_SEEK_LEAD_US * 45) / 1000));
        const fromSpn = findEpBefore(ep, leadTarget, range)?.spn ?? range.startSpn;
        if (fromSpn < startSpn) lead = { fromSpn, pids: new Set([pgPid]) };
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
          const graphics = new Set([...pids].filter((pid) => pid === pgPid || pid === igEntry?.pid));
          if (graphics.size > 0) head = { fromSpn: startSpn, toSpn: headEnd, pids: graphics };
          if (pgPid !== null) {
            // a subtitle on screen at the IN time may have begun before it, inside the same clip (a read from packet 0 had it)
            const leadTarget = item.inTime - Math.round((PG_SEEK_LEAD_US * 45) / 1000);
            const fromSpn = findEpBefore(ep, leadTarget, range)?.spn ?? key.spn;
            if (fromSpn < key.spn) lead = { fromSpn, pids: new Set([pgPid]) };
          }
        } else if (readVideo && key && key.pts <= item.inTime && alignedUnit(key.spn) > alignedUnit(startSpn)) {
          readerStartSpn = key.spn;
          lead = { fromSpn: startSpn, pids: new Set([...pids].filter((pid) => pid !== videoPid)) };
        }
      }
      const reader = new M2tsReader({ source, path: streamPath(item.clipId), startSpn: readerStartSpn, endSpn, pids, lead, head });
      this.current?.cancel();
      this.retire(this.current); // a stopped earlier read keeps its counts
      this.current = reader;
      this.currentClip = { path: streamPath(item.clipId), recordingRate: clip.recordingRate };
      const entries = ep?.entries.filter((e) => e.spn >= range.startSpn && e.spn < range.endSpn) ?? [];
      const placeStartUs = i === startPos.item.index ? fromUs : timeline.itemStartUs(i);
      const byRate = clip.recordingRate > 0 && placeStartUs <= timeline.itemStartUs(i) && inTimeAtStcStart(clip, item.stcId, item.inTime);
      this.currentPlace = { item: i, entries, startSpn, startUs: placeStartUs, byRate, recordingRate: clip.recordingRate };

      for (;;) {
        while (this.sinks.isFull()) {
          await this.wait(5);
          if (gen !== this.generation) return;
        }
        if (gen !== this.generation) return;
        const batch = await reader.next();
        if (gen !== this.generation) return;
        if (batch === null) break;
        for (const pes of batch) {
          if (gen !== this.generation) return;
          if (pes.pts === undefined) continue;
          const { us, inRange } = timeline.toPlaylistUs(i, pes.pts);
          if (readVideo && pes.pid === videoPid) this.sinks.video({ data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange });
          else if (igEntry && pes.pid === igEntry.pid) this.sinks.ig?.({ data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange });
          else if (pgPid !== null && pes.pid === pgPid) this.sinks.pg?.({ data: pes.payload, ptsUs: us, dtsUs: pes.dts === undefined ? undefined : timeline.toPlaylistUs(i, pes.dts).us, inRange });
          else if (audioEntry && pes.pid === audioEntry.pid) {
            this.sinks.audio({ data: pes.payload, ptsUs: us, inRange, codingType: audioEntry.codingType, streamIdExtension: pes.streamIdExtension });
          }
        }
      }
      // read to its end (the file not cut short of the range): delivered up to the item's OUT time; else as far as known
      const fileEnd = Math.floor(source.size(streamPath(item.clipId)) / SOURCE_PACKET_SIZE);
      const complete = fileEnd >= (endSpn ?? clip.numSourcePackets);
      this.doneAtUs = complete ? timeline.itemStartUs(i) + ((item.outTime - item.inTime) * 1000) / 45 : (this.readUs ?? this.doneAtUs);
      this.retire(reader);
    }
    if (gen === this.generation) this.sinks.ended();
  }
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
