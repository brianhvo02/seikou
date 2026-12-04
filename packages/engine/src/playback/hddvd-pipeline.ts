// SPDX-License-Identifier: LGPL-3.0-or-later
// An HD DVD title's reads: its clips' units of their EVO files, demultiplexed and put on the title's time line.
// Original code.
import { DiscError, type ByteSource } from '@seikou/bdmv/byte-source';
import { H264AccessUnitSplitter } from '@seikou/bdmv/codecs/h264-access-units';
import { H264Timer, type TimedH264AccessUnit } from '@seikou/bdmv/codecs/h264-timer';
import type { DemuxStats } from '@seikou/bdmv/demux/m2ts-reader';
import type { Mpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { EVO_PACK, EvoReader } from '@seikou/hddvd/evo';
import type { HdDvd } from '@seikou/hddvd/open-hddvd';
import { SubpictureAssembler } from '@seikou/hddvd/subpicture';
import { unitAtTime } from '@seikou/hddvd/tmap';
import type { Timeline } from '../nav/timeline';
import type { PipelineSinks, SessionPipeline } from './pipeline';
import { audioEntryFor } from './stream-selection';

/** What an `HdDvdPipeline` reads and how it maps it. */
export interface HdDvdPipelineConfig {
  /** The opened disc: its playlist and each clip's time map. */
  readonly disc: HdDvd;
  /** The title's synthetic id (`T01`, `FP`). */
  readonly playlistId: string;
  /** The title's synthetic playlist: a play item per clip, each with its stream table. */
  readonly playlist: Mpls;
  /** The playlist's play items on one continuous time line. */
  readonly timeline: Timeline;
  /** The disc's files. */
  readonly source: ByteSource;
  /** 1-based audio stream number in the play items' stream tables, or null for no audio. */
  readonly audioStream: number | null;
  /** False when nothing decodes the video: its units are not delivered. */
  readonly readVideo?: boolean;
  /** Packs per read (default 512, 1 MiB). */
  readonly chunkPacks?: number;
}

const NO_STATS: DemuxStats = { corruptPackets: 0, continuityErrors: 0 };
const CHUNK_PACKS = 512;

const ticksToUs = (ticks: number): number => Math.round((ticks * 1000) / 90);

/** A unit being joined: a packet with a time stamp, and the packets without one that follow it. */
interface Pending {
  readonly pts: number;
  readonly dts: number | null;
  readonly parts: Uint8Array[];
}

/**
 * Reads an HD DVD title's clips in order from a start time and feeds the sinks the M2TS pipeline feeds. A clip's
 * time map says where each of its units starts in the file and in time, so a start inside a clip reads from the unit
 * holding the time and needs no search. A time stamp is put on the title's time line as `item start + (time stamp −
 * the clip's first start time) − the item's in time`, so a clip joined seamlessly, whose time stamps carry on from
 * the clip before, lands where that one ended. H.264 is cut into access units, each given a time (`H264Timer`:
 * these discs stamp few of them); VC-1 and MPEG-2 are delivered joined from one time stamp to the next, for a
 * decoder that finds the pictures itself. The chosen audio stream's packets are joined the same way and carry the
 * stream table's coding type; the chosen subtitle stream is delivered to `pg` as whole units. Reading pauses while
 * the sinks are full, and a new start() or a stop() cancels the read in flight. Runs on the engine worker.
 */
export class HdDvdPipeline implements SessionPipeline {
  private generation = 0;
  private controller: AbortController | null = null;
  private audioStream: number | null;
  private pgPid: number | null = null;
  private reached: number | null = null;
  private done: number | null = null;
  private current: { readonly path: string; readonly recordingRate: number } | null = null;

  constructor(
    private readonly config: HdDvdPipelineConfig,
    private readonly sinks: PipelineSinks,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.audioStream = config.audioStream;
  }

  /** The subtitle sub-stream (0x20 + n) delivered to `pg`, from the next play item read (or start()); null for none. */
  setPgStream(pid: number | null): void {
    this.pgPid = pid;
  }

  /** Takes effect on the next start(). */
  setAudioStream(stream: number | null): void {
    this.audioStream = stream;
  }

  /** A title played without its menus has no graphics stream; the setting is ignored. */
  setIgStream(_stream: number | null): void {}

  /** The EVO file being read and the clip's average rate in bytes per second; null between reads. */
  get reading(): { readonly path: string; readonly recordingRate: number } | null {
    return this.current;
  }

  /** The start time of the last unit whose navigation pack was read since the last start(): everything before it was delivered. */
  get readUs(): number | null {
    return this.reached;
  }

  /** After ended(): the end of the last clip read whole, or as far as known when a file ended early. */
  get doneUs(): number | null {
    return this.done;
  }

  /** The program stream reader counts no packet errors; always zero. */
  get stats(): DemuxStats {
    return NO_STATS;
  }

  /** Starts reading at `fromUs` (title time), cancelling any read under way; failures reach `sinks.failed`, the end `sinks.ended`. */
  start(fromUs: number): void {
    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.reached = null;
    this.done = null;
    this.run(gen, fromUs, controller.signal).catch((err: unknown) => {
      if (gen !== this.generation) return;
      this.current = null;
      this.sinks.failed(err);
    });
  }

  /** Stops reading and aborts the byte source's read in flight; a later `start` begins afresh. */
  stop(): void {
    this.generation++;
    this.current = null;
    this.controller?.abort(new DOMException('the read was stopped', 'AbortError'));
    this.controller = null;
  }

  private async run(gen: number, fromUs: number, signal: AbortSignal): Promise<void> {
    const { timeline, playlist, disc, source } = this.config;
    const readVideo = this.config.readVideo ?? true;
    const chunk = this.config.chunkPacks ?? CHUNK_PACKS;
    const audioStream = this.audioStream;
    const startPos = timeline.locate(fromUs);
    const stale = (): boolean => gen !== this.generation;
    const room = async (): Promise<boolean> => {
      while (this.sinks.isFull()) {
        await this.wait(5);
        if (stale()) return false;
      }
      return true;
    };
    for (let i = startPos.item.index; i < timeline.items.length; i++) {
      const item = timeline.items[i]!;
      if (item.outTime <= item.inTime) continue;
      const playItem = playlist.playItems[i]!;
      const clip = disc.clips.get(item.clipId);
      if (!clip) throw new DiscError('missing-file', `A stream file of HD DVD title ${this.config.playlistId} is missing or damaged.`, [`HVDVD_TS/${item.clipId}.EVO`]);
      const itemStartUs = timeline.itemStartUs(i);
      const inUs = Math.round((item.inTime * 1000) / 45);
      const itemEndUs = itemStartUs + Math.round(((item.outTime - item.inTime) * 1000) / 45);
      const startUs = i === startPos.item.index ? fromUs : itemStartUs;
      this.sinks.itemStarted?.(i, startUs);
      if (stale()) return;
      const pgPid = this.sinks.pg ? this.pgPid : null;
      const audioEntry = audioEntryFor(playItem, audioStream);
      const audioSubId = audioEntry && audioEntry.pid !== 0 ? audioEntry.pid : null;
      const avc = playItem.stn.video[0]?.codingType === CodingType.AVC;
      const map = clip.timeMap;
      const first = Math.max(0, unitAtTime(map, inUs + (startUs - itemStartUs)));
      const seconds = map.durationUs / 1e6;
      this.current = { path: clip.evo, recordingRate: seconds > 0 ? (map.packs * EVO_PACK) / seconds : 0 };

      const at = (pts: number): { us: number; inRange: boolean } => {
        const us = itemStartUs + ticksToUs(pts - clip.startPts) - inUs;
        return { us, inRange: us >= itemStartUs && us < itemEndUs };
      };
      const reader = new EvoReader();
      const splitter = new H264AccessUnitSplitter();
      const timer = new H264Timer();
      const subtitles = new SubpictureAssembler();
      let video: Pending | null = null;
      let audio: Pending | null = null;
      const sendTimed = async (units: readonly TimedH264AccessUnit[]): Promise<boolean> => {
        for (const unit of units) {
          if (!(await room())) return false;
          const { us, inRange } = at(unit.pts);
          this.sinks.video({ data: unit.data, ptsUs: us, dtsUs: at(unit.dts).us, inRange });
        }
        return true;
      };
      const flushVideo = (): void => {
        if (!video) return;
        const { us, inRange } = at(video.pts);
        this.sinks.video({ data: concat(video.parts), ptsUs: us, ...(video.dts !== null ? { dtsUs: at(video.dts).us } : {}), inRange });
        video = null;
      };
      const flushAudio = (): void => {
        if (!audio || !audioEntry) return;
        const { us, inRange } = at(audio.pts);
        this.sinks.audio({ data: concat(audio.parts), ptsUs: us, inRange, codingType: audioEntry.codingType });
        audio = null;
      };

      let short = false;
      let past = false;
      for (let pack = map.units[first]?.pack ?? 0; pack < map.packs && !past; ) {
        const count = Math.min(chunk, map.packs - pack);
        const bytes = await source.read(clip.evo, pack * EVO_PACK, count * EVO_PACK, signal);
        if (stale()) return;
        const whole = Math.floor(bytes.length / EVO_PACK);
        for (const packet of reader.push(whole * EVO_PACK === bytes.length ? bytes : bytes.subarray(0, whole * EVO_PACK), pack)) {
          if (packet.kind === 'nav') {
            const { us } = at(packet.startPts);
            if (us >= itemEndUs) {
              past = true; // the item ends before its clip does
              break;
            }
            if (this.reached === null || us > this.reached) this.reached = us;
          } else if (packet.kind === 'video') {
            if (!readVideo) continue;
            if (avc) {
              const units = splitter.push(packet.data, packet.pts, packet.dts).flatMap((unit) => timer.push(unit));
              if (!(await sendTimed(units))) return;
            } else if (packet.pts === null) {
              video?.parts.push(packet.data); // carries on the picture before (none yet at the start of a read)
            } else {
              if (!(await room())) return;
              flushVideo();
              video = { pts: packet.pts, dts: packet.dts, parts: [packet.data] };
            }
          } else if (packet.kind === 'audio') {
            if (packet.subId !== audioSubId) continue;
            if (packet.pts === null) {
              audio?.parts.push(packet.data); // no frame starts in it: it carries on the unit before
            } else {
              if (!(await room())) return;
              flushAudio();
              audio = { pts: packet.pts, dts: null, parts: [packet.data] };
            }
          } else if (packet.kind === 'subpicture') {
            if (packet.subId !== pgPid) continue;
            const unit = subtitles.push(packet.data, packet.pts);
            if (unit) {
              const { us, inRange } = at(unit.pts);
              this.sinks.pg?.({ data: unit.unit, ptsUs: us, inRange });
            }
          }
        }
        pack += whole;
        if (whole < count) {
          short = true; // the file ends before its time map does: what it held was delivered
          break;
        }
      }
      if (avc && readVideo && !(await sendTimed([...splitter.flush().flatMap((unit) => timer.push(unit)), ...timer.flush()]))) return;
      flushVideo();
      flushAudio();
      if (short) {
        this.done = this.reached ?? this.done;
        break;
      }
      this.done = itemEndUs;
    }
    if (stale()) return;
    this.current = null;
    this.sinks.ended();
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
