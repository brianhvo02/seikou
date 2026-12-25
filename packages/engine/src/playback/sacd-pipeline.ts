// SPDX-License-Identifier: LGPL-3.0-or-later
// A Super Audio CD album's reads: one area's sound sectors, put back together as frames and put on the album's time
// line. Original code.
import type { ByteSource } from '@seikou/bdmv/byte-source';
import type { DemuxStats } from '@seikou/bdmv/demux/m2ts-reader';
import type { Mpls } from '@seikou/bdmv/mpls-parser';
import type { SacdArea } from '@seikou/sacd/area';
import { SacdParseError } from '@seikou/sacd/error';
import { SECTOR } from '@seikou/sacd/image';
import { dsdSectorFor, refineDstSector } from '@seikou/sacd/locate';
import { albumTimeToFrame, frameToAlbumTime, type SacdDisc } from '@seikou/sacd/model';
import { frameTimes, SoundReader } from '@seikou/sacd/sound';
import type { Chapter } from '../nav/timeline';
import type { PipelineSinks, SessionPipeline } from './pipeline';
import { audioEntryFor } from './stream-selection';

/** What a `SacdPipeline` reads. */
export interface SacdPipelineConfig {
  /** The opened image. */
  readonly disc: SacdDisc;
  /** The source holding the image (`disc.image`). */
  readonly source: ByteSource;
  /** The album's synthetic playlist: one play item whose audio streams are the areas. */
  readonly playlist: Mpls;
  /** 1-based audio stream number (the area: 1 stereo, 2 multichannel when the album has both), or null for no sound. */
  readonly audioStream: number | null;
  /** Sectors per read (default 140: three seconds of a 5.1 DST area, ten of stereo). */
  readonly chunkSectors?: number;
}

const NO_STATS: DemuxStats = { corruptPackets: 0, continuityErrors: 0 };
const CHUNK_SECTORS = 140;
const FRAMES_PER_SECOND = 75;

/** The area frame just past an area's last track: the album's end in that area. */
function endFrame(area: SacdArea): number {
  const last = area.tracks[area.tracks.length - 1];
  return last ? last.startFrame + last.frames : area.frames;
}

/**
 * The areas whose sound a playlist of the album plays, in its audio stream order: every area for an album of one area
 * or of two that line up, else the one area the playlist's clip names (`STEREO` or `MULTI`).
 */
export function sacdPlaylistAreas(disc: SacdDisc, playlist: Mpls): readonly SacdArea[] {
  const item = playlist.playItems[0];
  if (!item || item.stn.audio.length === disc.areas.length) return disc.areas;
  const kind = item.clipId === 'MULTI' ? 'multichannel' : 'stereo';
  return disc.areas.filter((a) => a.kind === kind);
}

/** The album time (microseconds from the first track's start) at which an area's last track ends. */
export function sacdAlbumEndUs(area: SacdArea): number {
  return frameToAlbumTime(area, endFrame(area));
}

/**
 * An album's chapters (one a track, in order) moved to the track starts of `area`, the area that plays: two areas
 * that line up may start a track a few frames apart, and a chapter change should come at the sound's own track start.
 */
export function sacdChapters(chapters: readonly Chapter[], area: SacdArea): Chapter[] {
  return chapters.map((c) => {
    const track = area.tracks[c.index];
    return track ? { ...c, startUs: frameToAlbumTime(area, track.startFrame) } : c;
  });
}

/**
 * Where play at album time `timeUs` goes on in an area: there, or at the start of its last track when the area ends
 * before it (an area switched to that is shorter than the other).
 */
export function sacdStartUs(area: SacdArea, timeUs: number): number {
  if (timeUs < sacdAlbumEndUs(area)) return timeUs;
  const last = area.tracks[area.tracks.length - 1];
  return last ? frameToAlbumTime(area, last.startFrame) : 0;
}

/**
 * Reads one area of a Super Audio CD from an album time and hands each sound frame (1/75 s, plain DSD or a DST frame)
 * to the audio sink as one unit, at its album time. A start finds its sector from the frame of the time: plain DSD by
 * the fixed frame size, DST through the area's access list (or a few reads where it has none). Frames before the
 * asked one and the lead-in before the first track are not delivered, and reading stops after the last frame of the
 * last track. With no stream chosen the area of the first stream is read for its time alone. Reading pauses while the
 * sinks are full, and a new start() or a stop() cancels the read in flight. Runs on the engine worker.
 */
export class SacdPipeline implements SessionPipeline {
  private generation = 0;
  private controller: AbortController | null = null;
  private audioStream: number | null;
  private reached: number | null = null;
  private done: number | null = null;
  private current: { readonly path: string; readonly recordingRate: number } | null = null;

  constructor(
    private readonly config: SacdPipelineConfig,
    private readonly sinks: PipelineSinks,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.audioStream = config.audioStream;
  }

  /** An album has no subtitle stream; the setting is ignored. */
  setPgStream(_pid: number | null): void {}

  /** Selects the area to read; takes effect on the next start(). */
  setAudioStream(stream: number | null): void {
    this.audioStream = stream;
  }

  /** An album has no graphics stream; the setting is ignored. */
  setIgStream(_stream: number | null): void {}

  /** The image and the rate its area's sectors are read at, in bytes per second; null between reads. */
  get reading(): { readonly path: string; readonly recordingRate: number } | null {
    return this.current;
  }

  /** The album time of the last frame delivered (or passed over) since the last start(). */
  get readUs(): number | null {
    return this.reached;
  }

  /** After ended(): the album's end in the area read. */
  get doneUs(): number | null {
    return this.done;
  }

  /** The sector reader counts no packet errors; always zero. */
  get stats(): DemuxStats {
    return NO_STATS;
  }

  /** Starts reading at `fromUs` (album time), cancelling any read under way; failures reach `sinks.failed`, the end `sinks.ended`. */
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

  /** `count` whole sectors of the image from `sector`. */
  private async sectors(sector: number, count: number, signal: AbortSignal): Promise<Uint8Array> {
    const bytes = await this.config.source.read(this.config.disc.image, sector * SECTOR, count * SECTOR, signal);
    if (bytes.length < count * SECTOR) throw new SacdParseError('The image is cut short', 'cut-short');
    return bytes;
  }

  private async run(gen: number, fromUs: number, signal: AbortSignal): Promise<void> {
    const { disc, playlist } = this.config;
    const chunk = this.config.chunkSectors ?? CHUNK_SECTORS;
    const areas = sacdPlaylistAreas(disc, playlist);
    const item = playlist.playItems[0];
    const entry = item ? audioEntryFor(item, this.audioStream) : null;
    const area = (entry && this.audioStream !== null ? areas[this.audioStream - 1] : undefined) ?? areas[0];
    const stale = (): boolean => gen !== this.generation;
    if (!area) throw new SacdParseError('The album has no area to play.');
    const dst = area.frameFormat === 0;
    const last = endFrame(area);
    const endUs = frameToAlbumTime(area, last);
    const startUs = Math.min(Math.max(0, fromUs), endUs);
    this.sinks.itemStarted?.(0, startUs);
    if (stale()) return;
    const target = albumTimeToFrame(area, startUs);
    if (target >= last) {
      this.done = endUs;
      this.sinks.ended();
      return;
    }
    this.current = { path: disc.image, recordingRate: ((area.soundEnd - area.soundStart + 1) * SECTOR * FRAMES_PER_SECOND) / Math.max(1, area.frames) };
    let sector = dst
      ? await refineDstSector(area, target, async (s) => frameTimes(await this.sectors(s, 1, signal), true))
      : Math.min(area.soundEnd, dsdSectorFor(area, target));
    if (stale()) return;
    const reader = new SoundReader(dst, area.channels);
    const room = async (): Promise<boolean> => {
      while (this.sinks.isFull()) {
        await this.wait(5);
        if (stale()) return false;
      }
      return true;
    };
    let finished = false;
    while (!finished && sector <= area.soundEnd) {
      if (!(await room())) return; // with no sound delivered, the read still keeps its pace
      const count = Math.min(chunk, area.soundEnd - sector + 1);
      const bytes = await this.sectors(sector, count, signal);
      if (stale()) return;
      sector += count;
      const frames = [];
      for (let at = 0; at < bytes.length; at += SECTOR) frames.push(...reader.push(bytes.subarray(at, at + SECTOR)));
      if (sector > area.soundEnd) frames.push(...reader.flush());
      for (const frame of frames) {
        if (frame.frame >= last) {
          finished = true;
          break;
        }
        const ptsUs = frameToAlbumTime(area, frame.frame);
        if (frame.frame < target) {
          this.reached = ptsUs; // passed over on the way to the start: read, so counted
          continue;
        }
        if (entry) {
          if (!(await room())) return;
          this.sinks.audio({ data: frame.data, ptsUs, inRange: true, codingType: entry.codingType });
          if (stale()) return;
        }
        this.reached = ptsUs;
      }
    }
    this.done = endUs;
    this.current = null;
    this.sinks.ended();
  }
}
