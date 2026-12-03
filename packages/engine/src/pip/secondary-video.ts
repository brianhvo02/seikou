/*
 * The secondary (picture-in-picture) video of a session: its encoded units, its decoder and its frames.
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { CodingType } from '@seikou/bdmv/stream-types';
import type { DecoderError } from '../decode/decoder';
import { hasSps, type VideoUnit } from '../decode/video-decoder';
import type { PipelineSecondaryUnit } from '../playback/pipeline';
import { VideoPresenter } from '../render/video-presenter';

/** The part of a video decoder the secondary video drives (CanvasVideoDecoder has it). */
export interface SecondaryDecoder {
  configure(config: { readonly codingType: number; readonly firstUnit?: Uint8Array }): Promise<void>;
  decode(unit: VideoUnit): void;
  flush(): Promise<void>;
  reset(): void;
  close(): void;
  onOutput: (frame: VideoFrame) => void;
  onError: (err: DecoderError) => void;
  readonly queueSize: number;
}

/** What the secondary video takes from its session. */
export interface SecondaryVideoDeps {
  /** A decoder for the coding type, as the main video's is made; called when the window is first shown. */
  createDecoder(codingType: number): SecondaryDecoder;
  /** The decoder can't be opened or gave up: the window stays empty for the rest of the session. */
  failed(message: string): void;
}

/** Decoded frames kept ahead of the clock; the pictures are small. */
const MAX_FRAMES = 6;
const MAX_DECODE_QUEUE = 4;
/** The most encoded bytes kept while nothing prunes them (a stream with no random access point the engine can see). */
const MAX_BUFFER_BYTES = 48 * 1024 * 1024;

/** Whether a decode can start at this unit: an SPS (H.264), a sequence header or entry point (VC-1), a sequence header (MPEG-2). */
export function isRandomAccess(codingType: number, data: Uint8Array): boolean {
  if (codingType === CodingType.AVC || codingType === CodingType.HEVC) return hasSps(codingType, data);
  const want = codingType === CodingType.VC1 ? [0x0f, 0x0e] : codingType === CodingType.MPEG2_VIDEO || codingType === CodingType.MPEG1_VIDEO ? [0xb3] : null;
  if (!want) return true;
  const end = Math.min(data.length, 256) - 3;
  for (let i = 0; i < end; i++) if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && want.includes(data[i + 3]!)) return true;
  return false;
}

/**
 * Holds what was read of one secondary video stream from the last random access point at or before the clock, so the
 * window can open at any moment without a re-read: showing it decodes from that point and presents from the clock on.
 * While it is not shown nothing is decoded.
 */
export class SecondaryVideo {
  private readonly presenter = new VideoPresenter<VideoFrame>();
  private units: PipelineSecondaryUnit[] = [];
  private bytes = 0;
  /** Units of `units` already handed to the decoder. */
  private fed = 0;
  private stream = 1;
  private shown = false;
  /** Frames before this time are decoded for reference only. */
  private fromUs = 0;
  private decoder: SecondaryDecoder | null = null;
  private codingType = 0;
  private state: 'none' | 'configuring' | 'configured' | 'failed' = 'none';
  private generation = 0;
  private eof = false;
  private closed = false;

  constructor(private readonly deps: SecondaryVideoDeps) {}

  /** The stream number whose units are kept. */
  get selected(): number {
    return this.stream;
  }

  /** Keeps the units of secondary video stream `stream` (from 1) from now on; what was read of another is dropped. */
  select(stream: number): void {
    if (stream === this.stream) return;
    this.stream = stream;
    this.restart();
  }

  /** A unit the pipeline read. */
  push(unit: PipelineSecondaryUnit): void {
    if (unit.stream !== this.stream || this.closed) return;
    if (this.units.length === 0 && !isRandomAccess(unit.codingType, unit.data)) return; // nothing can start here
    this.units.push(unit);
    this.bytes += unit.data.byteLength;
    this.eof = false;
    while (this.bytes > MAX_BUFFER_BYTES && this.units.length > 1) this.dropFirst();
  }

  /** The pipeline read the playlist to its end: the decoder's last frames are asked for. */
  end(): void {
    this.eof = true;
  }

  /** Shows or hides the window. Showing starts decoding at the random access point before `nowUs`. */
  show(on: boolean, nowUs: number): void {
    if (on === this.shown) return;
    this.shown = on;
    this.stopDecoding();
    this.fromUs = nowUs;
  }

  /** A seek or a re-read: everything read so far is forgotten. */
  restart(): void {
    this.units = [];
    this.bytes = 0;
    this.eof = false;
    this.stopDecoding();
  }

  /**
   * Feeds the decoder and picks the frame for `clockUs`. Returns the frame to draw (owned here; null when there is
   * none) and whether it is another one than at the last call.
   */
  tick(clockUs: number, running: boolean): { readonly frame: VideoFrame | null; readonly changed: boolean } {
    if (!this.shown || this.state === 'failed') {
      this.prune(clockUs);
      return { frame: null, changed: false };
    }
    this.feed();
    const before = this.presenter.current;
    this.presenter.select(clockUs, running);
    const frame = this.presenter.current;
    return { frame, changed: frame !== before };
  }

  /** The frame last picked, for a repaint. */
  get current(): VideoFrame | null {
    return this.shown ? this.presenter.current : null;
  }

  close(): void {
    this.closed = true;
    this.restart();
    this.decoder?.close();
    this.decoder = null;
  }

  private dropFirst(): void {
    const u = this.units.shift();
    if (!u) return;
    this.bytes -= u.data.byteLength;
    if (this.fed > 0) this.fed--;
  }

  /** While hidden: drops what lies before the last random access point at or before the clock. */
  private prune(clockUs: number): void {
    let keep = 0;
    for (let i = 1; i < this.units.length; i++) {
      const u = this.units[i]!;
      if (u.ptsUs > clockUs) break;
      if (isRandomAccess(u.codingType, u.data)) keep = i;
    }
    for (let i = 0; i < keep; i++) this.dropFirst();
  }

  private stopDecoding(): void {
    this.generation++;
    this.fed = 0;
    this.presenter.clear();
    if (this.state === 'configured') this.decoder?.reset();
    else if (this.state === 'configuring') {
      this.decoder?.close();
      this.decoder = null;
      this.state = 'none';
    }
  }

  private feed(): void {
    const first = this.units[0];
    if (!first) return;
    if (this.state === 'none' || (this.state === 'configured' && first.codingType !== this.codingType)) {
      this.decoder?.close();
      const decoder = (this.decoder = this.deps.createDecoder(first.codingType));
      this.codingType = first.codingType;
      this.state = 'configuring';
      const generation = this.generation;
      decoder.onOutput = (frame) => {
        if (this.decoder !== decoder || this.closed || !this.shown) frame.close();
        else this.presenter.push(frame);
      };
      decoder.onError = (err) => {
        if (this.decoder === decoder && err.fatal) this.fail(err.message);
      };
      decoder.configure({ codingType: first.codingType, firstUnit: first.data }).then(
        () => {
          if (this.decoder !== decoder || this.closed) decoder.close();
          else if (generation === this.generation || this.state === 'configuring') this.state = 'configured';
        },
        (err: unknown) => {
          if (this.decoder === decoder) this.fail(err instanceof Error ? err.message : String(err));
        },
      );
      return;
    }
    if (this.state !== 'configured' || !this.decoder) return;
    while (this.fed < this.units.length && this.presenter.size < MAX_FRAMES && this.decoder.queueSize < MAX_DECODE_QUEUE) {
      const u = this.units[this.fed++]!;
      this.decoder.decode({ data: u.data, ptsUs: u.ptsUs, discard: !u.inRange || u.ptsUs < this.fromUs - 1 });
    }
    // what the decoder has is no longer needed for a later start once a newer random access point was fed
    let keep = 0;
    for (let i = 1; i < this.fed; i++) if (isRandomAccess(this.units[i]!.codingType, this.units[i]!.data)) keep = i;
    for (let i = 0; i < keep; i++) this.dropFirst();
    if (this.eof && this.fed === this.units.length) {
      this.eof = false;
      void this.decoder.flush().catch(() => undefined);
    }
  }

  private fail(message: string): void {
    this.state = 'failed';
    this.presenter.clear();
    this.decoder?.close();
    this.decoder = null;
    this.deps.failed(message);
  }
}
