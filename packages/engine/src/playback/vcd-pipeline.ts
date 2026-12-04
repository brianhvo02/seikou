// SPDX-License-Identifier: LGPL-3.0-or-later
// A Video CD or Super Video CD track's reads: its sectors' packs, demultiplexed and put on the track's time line.
// Original code.
import type { DemuxStats } from '@seikou/bdmv/demux/m2ts-reader';
import type { Mpls } from '@seikou/bdmv/mpls-parser';
import type { CdSector } from '@seikou/vcd/cd-image';
import { vcdTrackOf } from '@seikou/vcd/model';
import type { VcdDisc, VcdTrackInfo } from '@seikou/vcd/open-vcd';
import { packClock, VcdStreamReader, type VcdPacket } from '@seikou/vcd/stream';
import { DiscError } from '@seikou/bdmv/byte-source';
import type { Timeline } from '../nav/timeline';
import type { PipelineSinks, SessionPipeline } from './pipeline';
import { audioEntryFor } from './stream-selection';

/** What a `VcdPipeline` reads and how it maps it. */
export interface VcdPipelineConfig {
  /** The opened disc: its tracks and the reader of their sectors. */
  readonly disc: VcdDisc;
  /** The track's synthetic id (`T02`). */
  readonly playlistId: string;
  /** The track's synthetic playlist: one play item with its stream table. */
  readonly playlist: Mpls;
  /** The playlist's play item on its time line. */
  readonly timeline: Timeline;
  /** 1-based audio stream number in the play item's stream table, or null for no audio. */
  readonly audioStream: number | null;
  /** False when nothing decodes the video: its packets are not delivered. */
  readonly readVideo?: boolean;
  /** Sectors per read (default 150: two seconds of a Video CD). */
  readonly chunkSectors?: number;
}

const NO_STATS: DemuxStats = { corruptPackets: 0, continuityErrors: 0 };
const CHUNK_SECTORS = 150;
/** How far before the asked time a start looks for a picture that needs no other: two seconds of a Video CD. */
const STEP_BACK_SECTORS = 150;
/** Reads a start in a track that is not constant rate may spend finding the sector of its time. */
const CLOCK_READS = 6;
/** Sectors read to learn the pack clock at a place. */
const CLOCK_PROBE = 8;
const WRAP = 2 ** 33;
/** Bytes a second of a raw sector image at a Video CD's 75 sectors a second. */
const RAW_RATE = 2352 * 75;

const ticksToUs = (ticks: number): number => Math.round((ticks * 1000) / 90);

/** A unit being joined: a packet with a time stamp, and the packets without one that follow it. */
interface Pending {
  readonly pts: number;
  readonly dts: number | null;
  readonly parts: Uint8Array[];
}

/** Where in `data` a sequence header starts with no picture starting before it; -1 for none. */
function sequenceStart(data: Uint8Array): number {
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1) continue;
    if (data[i + 3] === 0xb3) return i;
    if (data[i + 3] === 0x00) return -1;
  }
  return -1;
}

/**
 * Reads one track from a start time and feeds the sinks the M2TS pipeline feeds. A track's time is its time stamps'
 * distance from the first one of its picture. A start reads from the sector of the asked time (`first pack +
 * time × 75` in a constant-rate track; found by the pack clock in a few reads otherwise), stepped back up to two
 * seconds to the last video packet in which a sequence header starts, and the picture is delivered from that
 * header on; with none there, from the asked sector, for the decoder to wait for one. Video is delivered joined
 * from one time stamp to the next, for a decoder that finds the pictures itself; the chosen audio stream's packets
 * the same way. Reading pauses while the sinks are full, and a new start() or a stop() cancels the read in flight.
 * Runs on the engine worker.
 */
export class VcdPipeline implements SessionPipeline {
  private generation = 0;
  private controller: AbortController | null = null;
  private audioStream: number | null;
  private reached: number | null = null;
  private done: number | null = null;
  private current: { readonly path: string; readonly recordingRate: number } | null = null;

  constructor(
    private readonly config: VcdPipelineConfig,
    private readonly sinks: PipelineSinks,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.audioStream = config.audioStream;
  }

  /** A track has no subtitle stream this player reads; the setting is ignored. */
  setPgStream(_pid: number | null): void {}

  /** Takes effect on the next start(). */
  setAudioStream(stream: number | null): void {
    this.audioStream = stream;
  }

  /** A track has no graphics stream; the setting is ignored. */
  setIgStream(_stream: number | null): void {}

  /** The track's file and the rate its sectors are read at, in bytes per second; null between reads. */
  get reading(): { readonly path: string; readonly recordingRate: number } | null {
    return this.current;
  }

  /** The track time of the last pack read since the last start(): everything before it was delivered. */
  get readUs(): number | null {
    return this.reached;
  }

  /** After ended(): the track's length, or as far as was read when its file ended early. */
  get doneUs(): number | null {
    return this.done;
  }

  /** The pack reader counts no packet errors; always zero. */
  get stats(): DemuxStats {
    return NO_STATS;
  }

  /** Starts reading at `fromUs` (track time), cancelling any read under way; failures reach `sinks.failed`, the end `sinks.ended`. */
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

  /** Stops reading and aborts the read in flight; a later `start` begins afresh. */
  stop(): void {
    this.generation++;
    this.current = null;
    this.controller?.abort(new DOMException('the read was stopped', 'AbortError'));
    this.controller = null;
  }

  /** The track time of a pack clock. */
  private clockUs(track: VcdTrackInfo, scr: number): number {
    return ticksToUs((scr - track.firstScr + WRAP) % WRAP);
  }

  /** The sector a start at `fromUs` reads from, before stepping back: by rate, or by the pack clock where the rate varies. */
  private async sectorAt(track: VcdTrackInfo, fromUs: number, signal: AbortSignal): Promise<number> {
    const last = track.firstSector + track.sectors - 1;
    if (track.constantRate) return Math.min(last, track.firstSector + Math.round((fromUs * 75) / 1e6));
    const perUs = track.durationUs > 0 ? track.sectors / track.durationUs : 0;
    let sector = Math.min(last, track.firstSector + Math.round(fromUs * perUs));
    for (let read = 0; read < CLOCK_READS; read++) {
      const probe = await this.config.disc.read(track.number, sector, Math.min(CLOCK_PROBE, last - sector + 1), signal);
      const scr = probe.map((s) => (s.form === 2 ? packClock(s.data) : null)).find((c) => c !== null);
      if (scr === undefined || scr === null) break;
      const offUs = fromUs - this.clockUs(track, scr);
      const step = Math.round(offUs * perUs);
      // near enough: the step back that follows covers what is left
      if (Math.abs(offUs) < 250_000 || step === 0) break;
      sector = Math.max(track.firstSector, Math.min(last, sector + step));
    }
    return sector;
  }

  private async run(gen: number, fromUs: number, signal: AbortSignal): Promise<void> {
    const { disc, playlist, playlistId } = this.config;
    const readVideo = this.config.readVideo ?? true;
    const chunk = this.config.chunkSectors ?? CHUNK_SECTORS;
    const number = vcdTrackOf(playlistId);
    const track = disc.tracks.find((t) => t.number === number);
    const playItem = playlist.playItems[0];
    if (!track || !track.playable || !playItem) throw new DiscError('missing-file', `Track ${(number ?? 1) - 1} of this disc is missing or holds no picture or sound.`, track ? [track.path] : []);
    const stale = (): boolean => gen !== this.generation;
    const room = async (): Promise<boolean> => {
      while (this.sinks.isFull()) {
        await this.wait(5);
        if (stale()) return false;
      }
      return true;
    };
    this.sinks.itemStarted?.(0, fromUs);
    if (stale()) return;
    const audioEntry = audioEntryFor(playItem, this.audioStream);
    const audioId = audioEntry ? audioEntry.pid : null;
    this.current = { path: track.path, recordingRate: RAW_RATE };
    const zero = track.firstPts ?? track.firstScr;
    const at = (pts: number): { us: number; inRange: boolean } => {
      const us = ticksToUs(pts - zero);
      return { us, inRange: us >= 0 };
    };

    const end = track.firstSector + track.sectors;
    const asked = fromUs <= 0 ? track.firstSector : await this.sectorAt(track, fromUs, signal);
    if (stale()) return;
    let sector = Math.max(track.firstSector, asked - STEP_BACK_SECTORS);
    // the last packet up to the asked sector in which a sequence header starts: the picture is delivered from there
    let first: { sector: number; offset: number } | null = null;
    let held: CdSector[] = [];
    if (asked > track.firstSector) {
      held = await disc.read(track.number, sector, asked - sector + 1, signal);
      if (stale()) return;
      for (const packet of new VcdStreamReader().push(held, sector)) {
        if (packet.kind !== 'video' || packet.pts === null) continue;
        const offset = sequenceStart(packet.data);
        if (offset >= 0) first = { sector: packet.sector, offset };
      }
      if (!first) {
        // none within the step back: read on from the asked sector
        held = held.slice(asked - sector);
        sector = asked;
      } else {
        held = held.slice(first.sector - sector);
        sector = first.sector;
      }
    }

    const reader = new VcdStreamReader();
    let video: Pending | null = null;
    let audio: Pending | null = null;
    const flushVideo = (): void => {
      if (!video) return;
      const { us, inRange } = at(video.pts);
      this.sinks.video({ data: concat(video.parts), ptsUs: us, dtsUs: at(video.dts ?? video.pts).us, inRange });
      video = null;
    };
    const flushAudio = (): void => {
      if (!audio || !audioEntry) return;
      const { us, inRange } = at(audio.pts);
      this.sinks.audio({ data: concat(audio.parts), ptsUs: us, inRange, codingType: audioEntry.codingType });
      audio = null;
    };
    const take = async (packets: readonly VcdPacket[]): Promise<boolean> => {
      for (const packet of packets) {
        if (packet.kind === 'video') {
          if (!readVideo) continue;
          let data = packet.data;
          if (first) {
            // what lies before the sequence header belongs to a picture that was not read
            if (packet.sector !== first.sector || packet.pts === null) continue;
            data = data.subarray(first.offset);
            first = null;
          }
          if (packet.pts === null) {
            video?.parts.push(data); // carries on the pictures before (none yet at the start of a read)
          } else {
            if (!(await room())) return false;
            flushVideo();
            video = { pts: packet.pts, dts: packet.dts, parts: [data] };
          }
        } else if (packet.streamId === audioId) {
          if (packet.pts === null) {
            audio?.parts.push(packet.data); // no frame starts in it: it carries on the unit before
          } else {
            if (!(await room())) return false;
            flushAudio();
            audio = { pts: packet.pts, dts: null, parts: [packet.data] };
          }
        }
      }
      return true;
    };

    let short = false;
    while (sector < end) {
      const count = Math.min(chunk, end - sector);
      const sectors = held.length > 0 ? held : await disc.read(track.number, sector, count, signal);
      held = [];
      if (stale()) return;
      if (sectors.length === 0) {
        short = true; // the file ends before the track does: what it held was delivered
        break;
      }
      if (!(await take(reader.push(sectors, sector)))) return;
      const clock = sectors.map((s) => (s.form === 2 ? packClock(s.data) : null)).findLast((c) => c !== null);
      const us = track.constantRate ? Math.round(((sector + sectors.length - 1 - track.firstSector) * 1e6) / 75) : clock !== undefined && clock !== null ? this.clockUs(track, clock) : null;
      if (us !== null && (this.reached === null || us > this.reached)) this.reached = us;
      sector += sectors.length;
    }
    flushVideo();
    flushAudio();
    if (stale()) return;
    this.done = short ? (this.reached ?? 0) : track.durationUs;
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
