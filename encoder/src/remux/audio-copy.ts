// SPDX-License-Identifier: LGPL-3.0-or-later
/** An episode's AC-3, E-AC-3 or DTS audio copied frame by frame from the disc's clips into a Matroska track. */
import { AudioFramer, type AudioFrame, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { MkvAudioPacket } from '@seikou/matroska';
import { openClip, segmentSpnRange } from '../disc/clip-range';
import type { EpisodePlan, Segment } from '../plan/episodes';
import { ac3Layout, dtsLayout, eac3Layout, lpcmLayout, type AudioLayout } from './audio-layout';

// Every AC-3, E-AC-3 and DTS frame is a decoder start point, so a copy can't be cut inside a frame: a segment takes the
// frames whose start falls inside its planned span, and the track is at most one frame off at each end. A frame's time
// on the episode is its PTS measured from the segment's first video frame, plus the planned length of the segments
// before it, the same timeline the video's blocks are on.

/** The coding types copied as they are, with the framer that cuts them and their Matroska codec id. */
export const COPIED_AUDIO: ReadonlyMap<number, { kind: FramerKind; codecId: string }> = new Map([
  [0x81, { kind: 'ac3', codecId: 'A_AC3' }],
  [0x84, { kind: 'eac3', codecId: 'A_EAC3' }],
  // The `dts` framer drops DTS-HD extension substreams, so only DTS without an extension (0x82) is copied.
  [0x82, { kind: 'dts', codecId: 'A_DTS' }],
]);

/** CLPI stream coding type of LPCM audio. */
const LPCM = 0x80;
/** Reads the layout of one frame of each copied kind. */
const FRAME_LAYOUT: Readonly<Partial<Record<FramerKind, (frame: Uint8Array) => AudioLayout>>> = { ac3: ac3Layout, eac3: eac3Layout, dts: dtsLayout };
/** How many PES of a stream are read for its layout before giving up. */
const LAYOUT_PES = 64;

/** PTS is 33 bits (ISO/IEC 13818-1 §2.4.3.7), so it wraps after 2^33 ticks. */
const PTS_WRAP = 2 ** 33;
/** How far before a segment's first frame the read starts, in 45 kHz ticks (1 s), for audio muxed ahead of the video. */
const LEAD_45 = 45_000;
/** How far after a segment's end the read goes, in 45 kHz ticks (1 s). */
const TAIL_45 = 45_000;
/** Every copied codec runs at 48 kHz on a Blu-ray. */
const SAMPLE_RATE = 48_000;
/** Slack when comparing a frame's start with the previous frame's end, in ms: their PTS round to 90 kHz ticks. */
const EPSILON_MS = 0.001;

/** `d` folded into (-2^32, 2^32], the nearest way round the 33-bit PTS clock. */
function foldPts(d: number): number {
  const m = ((d % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  return m > PTS_WRAP / 2 ? m - PTS_WRAP : m;
}

/**
 * One copied frame placed on the episode's timeline.
 * @internal
 */
export interface PlacedFrame {
  data: Uint8Array;
  /** Start in milliseconds from the episode's first video frame, unrounded. */
  startMs: number;
  /** Length in sample frames at 48 kHz. */
  samples: number;
  /** The index of the segment (clip part) the frame was read from. */
  segment: number;
}

/**
 * The frames `kind`'s framer cuts from `pes` (one stream's PES, in stream order), each with its start in milliseconds
 * from `videoStart90` (90 kHz ticks, the segment's first video frame), rounded to a 90 kHz tick. A PTS goes into the
 * framer measured from `videoStart90`, folded across the 33-bit wrap, so frames timed from the one before them
 * (several in one PES) are measured the same way. Rejects on a PES with no PTS, naming `where`.
 * @internal
 */
export async function* segmentFrames(
  pes: AsyncIterable<{ pts?: number; payload: Uint8Array }>,
  kind: FramerKind,
  videoStart90: number,
  where: string,
): AsyncGenerator<AudioFrame & { relMs: number }> {
  const framer = new AudioFramer(kind);
  const timed = (f: AudioFrame): AudioFrame & { relMs: number } => ({ ...f, relMs: Math.round(f.ptsUs * 0.09) / 90 });
  for await (const p of pes) {
    if (p.pts === undefined) throw new Error(`${where}: an audio PES has no PTS`);
    for (const f of framer.push(p.payload, (foldPts(p.pts - videoStart90) * 1000) / 90)) yield timed(f);
  }
  for (const f of framer.flush()) yield timed(f);
}

/** The PES of stream `pid` in the part of its clip `segment` plays, read over `segmentSpnRange` with a 1 s lead and tail. */
async function* readPes(segment: Segment, pid: number, frame90: number): AsyncGenerator<{ pts?: number; payload: Uint8Array }> {
  const { item } = segment;
  const { fromSpn, toSpn } = segmentSpnRange(segment, frame90, LEAD_45, TAIL_45);
  const clip = await openClip(item.m2tsPath);
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: fromSpn, endSpn: toSpn, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) yield* batch;
  } finally {
    await clip.close();
  }
}

/**
 * `frames` without each frame of a new segment that starts before the end of the last one kept: where a clip's audio
 * runs past a clip boundary, the next clip's frames it covers are dropped. A gap is left as it is, and frames within
 * one segment are all kept.
 * @internal
 */
export async function* dropOverlaps(frames: AsyncIterable<PlacedFrame>): AsyncGenerator<PlacedFrame> {
  let endMs = -Infinity;
  let segment: number | null = null;
  for await (const frame of frames) {
    if (frame.segment !== segment && frame.startMs < endMs - EPSILON_MS) continue;
    segment = frame.segment;
    endMs = frame.startMs + (frame.samples * 1000) / SAMPLE_RATE;
    yield frame;
  }
}

/**
 * The channel layout of the plan's audio stream `trackIndex`, whose CLPI coding type is `codingType` (LPCM or one of
 * `COPIED_AUDIO`'s), read from the stream itself where the plan's first segment with frames starts: an LPCM PES's
 * header, or the first AC-3, E-AC-3 or DTS frame (`audio-layout.ts`). Only the first PES are read, and the clip is
 * closed after. Rejects for another coding type, a plan without that stream, a clip that cannot be read, or no
 * readable header in the first 64 PES.
 */
export async function readAudioLayout(plan: EpisodePlan, trackIndex: number, codingType: number): Promise<AudioLayout> {
  const kind = COPIED_AUDIO.get(codingType)?.kind;
  if (codingType !== LPCM && kind === undefined) throw new Error(`Episode ${plan.index}: no channel layout is read for audio coding type 0x${codingType.toString(16)}`);
  const segment = plan.segments.find((s) => s.videoFrames[1] > s.videoFrames[0]) ?? plan.segments[0];
  const track = segment?.audioTracks[trackIndex];
  if (segment === undefined || track === undefined) throw new Error(`Episode ${plan.index} has no audio stream ${trackIndex}`);
  const frame90 = (plan.video.fpsDen * 90000) / plan.video.fpsNum;
  const where = `Clip ${segment.item.clipId}, PID 0x${track.pid.toString(16)}`;
  const framer = kind === undefined ? null : new AudioFramer(kind);
  const layoutOf = (frame: AudioFrame): AudioLayout => FRAME_LAYOUT[kind!]!(frame.data);
  let read = 0;
  // Leaving the loop closes the reader, and with it the clip.
  for await (const p of readPes(segment, track.pid, frame90)) {
    if (framer === null) {
      if (p.payload.length >= 4) return lpcmLayout(p.payload);
    } else {
      const [first] = framer.push(p.payload, 0);
      if (first !== undefined) return layoutOf(first);
    }
    if (++read >= LAYOUT_PES) break;
  }
  const [last] = framer?.flush() ?? [];
  if (last !== undefined) return layoutOf(last);
  throw new Error(`${where}: no audio header found to read the channel layout from`);
}

/**
 * An episode's audio stream copied from the disc: its Matroska codec id, its channel count (`readAudioLayout`) and
 * its packets, one per frame (an E-AC-3 access unit is one frame). `trackIndex` picks the stream among the plan's audio (`plan.audio` and each segment's
 * `audioTracks`), `codingType` is its CLPI coding type, one of `COPIED_AUDIO`'s.
 *
 * Each segment is read on the stream's PID over `segmentSpnRange`, from 1 s before its first frame to 1 s after its
 * end. A frame's time on the episode is the segment's start (the planned length of the segments before it) plus its
 * PTS measured from the segment's first video frame; it is kept when that PTS falls in the segment's planned span, and
 * a later segment's frame is dropped when it starts before the end of the last frame kept (`dropOverlaps`). A
 * packet's `timeMs` is its time rounded to the nearest millisecond; its `durationNs` is its sample count over 48 kHz,
 * as the difference of floored cumulative nanoseconds so the durations add up exactly.
 *
 * Rejects when `codingType` is not copied, the plan has no stream `trackIndex` or its layout can't be read; iterating
 * the packets rejects when a clip cannot be read or a PES has no PTS.
 */
export async function copyAudio(
  plan: EpisodePlan,
  trackIndex: number,
  codingType: number,
): Promise<{ codecId: string; channels: number; packets: AsyncIterable<MkvAudioPacket> }> {
  const copied = COPIED_AUDIO.get(codingType);
  if (!copied) throw new Error(`Episode ${plan.index}: audio coding type 0x${codingType.toString(16)} is not copied`);
  const { video } = plan;
  if (!plan.audio[trackIndex] || plan.segments.some((s) => !s.audioTracks[trackIndex])) {
    throw new Error(`Episode ${plan.index} has no audio stream ${trackIndex}`);
  }
  const frame90 = (video.fpsDen * 90000) / video.fpsNum;
  const { kind, codecId } = copied;

  async function* placed(): AsyncGenerator<PlacedFrame> {
    let framesBefore = 0;
    for (const [s, segment] of plan.segments.entries()) {
      const { item, videoFrames, videoFirstPts90 } = segment;
      const [start, end] = videoFrames;
      const startMs = (framesBefore * frame90) / 90;
      const spanMs = ((end - start) * frame90) / 90;
      if (end > start) {
        const pid = segment.audioTracks[trackIndex]!.pid;
        const where = `Clip ${item.clipId}, PID 0x${pid.toString(16)}`;
        const frames = segmentFrames(readPes(segment, pid, frame90), kind, videoFirstPts90 + start * frame90, where);
        for await (const f of frames) {
          if (f.relMs >= 0 && f.relMs < spanMs) yield { data: f.data, startMs: startMs + f.relMs, samples: f.samples, segment: s };
        }
      }
      framesBefore += end - start;
    }
  }

  async function* packets(): AsyncGenerator<MkvAudioPacket> {
    const nsAt = (samples: bigint): bigint => (samples * 1_000_000_000n) / BigInt(SAMPLE_RATE);
    let samplesBefore = 0n;
    for await (const frame of dropOverlaps(placed())) {
      const samples = BigInt(frame.samples);
      yield { data: frame.data, timeMs: Math.round(frame.startMs), durationNs: nsAt(samplesBefore + samples) - nsAt(samplesBefore) };
      samplesBefore += samples;
    }
  }
  const { channels } = await readAudioLayout(plan, trackIndex, codingType);
  return { codecId, channels, packets: packets() };
}
