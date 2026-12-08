// SPDX-License-Identifier: LGPL-3.0-or-later
/** An episode's AC-3, E-AC-3 or DTS audio copied frame by frame from the disc's clips into a Matroska track. */
import { AudioFramer, type AudioFrame, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { stcSpnRange } from '@seikou/bdmv/clpi-parser';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { MkvAudioPacket } from '@seikou/matroska';
import { openClip, segmentSpnRange } from '../disc/clip-range';
import type { EpisodePlan, Segment } from '../plan/episodes';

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
}

/**
 * The source packets (half-open) to read for `segment`'s audio: `segmentSpnRange`'s with a 1 s lead and tail, except
 * that when the lead reaches before the STC sequence's first EP map entry the read starts at the sequence's start,
 * since a clip's first audio packets can come before the packet its first EP entry points at.
 */
function audioSpnRange(segment: Segment, frame90: number): { fromSpn: number; toSpn: number } {
  const { item, videoFrames, videoFirstPts90 } = segment;
  const range = segmentSpnRange(segment, frame90, LEAD_45, TAIL_45);
  const stc = stcSpnRange(item.clpi, item.stcId);
  const firstEp = item.clpi.epMaps[0]?.entries.find((e) => e.spn >= stc.startSpn && e.spn < stc.endSpn);
  const lead45 = ((videoFirstPts90 + videoFrames[0] * frame90) % PTS_WRAP) / 2 - LEAD_45;
  if (!firstEp || lead45 >= firstEp.pts) return range;
  const fromSpn = Number.isFinite(stc.startSpn) ? stc.startSpn : 0;
  return { fromSpn: Math.min(fromSpn, range.fromSpn), toSpn: range.toSpn };
}

/**
 * The frames of one segment's part of its clip on stream `pid`, timed from the segment's first frame (`videoStart`) in
 * milliseconds, in stream order.
 */
async function* readFrames(segment: Segment, pid: number, kind: FramerKind, frame90: number): AsyncGenerator<AudioFrame & { relMs: number }> {
  const { item, videoFrames, videoFirstPts90 } = segment;
  const videoStart = videoFirstPts90 + videoFrames[0] * frame90;
  const { fromSpn, toSpn } = audioSpnRange(segment, frame90);
  const clip = await openClip(item.m2tsPath);
  const framer = new AudioFramer(kind);
  // A frame's PTS goes into the framer measured from the segment's first frame, so frames timed from the one before
  // (several frames in one PES) are measured the same way and no 33-bit wrap is crossed.
  const timed = (f: AudioFrame): AudioFrame & { relMs: number } => ({ ...f, relMs: Math.round(f.ptsUs * 0.09) / 90 });
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: fromSpn, endSpn: toSpn, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) {
        if (pes.pts === undefined) throw new Error(`Clip ${item.clipId}: an audio PES on PID 0x${pid.toString(16)} has no PTS`);
        const ptsUs = (foldPts(pes.pts - videoStart) * 1000) / 90;
        for (const f of framer.push(pes.payload, ptsUs)) yield timed(f);
      }
    }
    for (const f of framer.flush()) yield timed(f);
  } finally {
    await clip.close();
  }
}

/**
 * `frames` without each frame that starts before the end of the last one kept: where a clip's audio runs past a clip
 * boundary, the next clip's frames it covers are dropped. A gap is left as it is.
 * @internal
 */
export async function* dropOverlaps(frames: AsyncIterable<PlacedFrame>): AsyncGenerator<PlacedFrame> {
  let endMs = -Infinity;
  for await (const frame of frames) {
    if (frame.startMs < endMs - EPSILON_MS) continue;
    endMs = frame.startMs + (frame.samples * 1000) / SAMPLE_RATE;
    yield frame;
  }
}

/**
 * An episode's audio stream copied from the disc: its Matroska codec id and its packets, one per frame (an E-AC-3
 * access unit is one frame). `trackIndex` picks the stream among the plan's audio (`plan.audio` and each segment's
 * `audioTracks`), `codingType` is its CLPI coding type, one of `COPIED_AUDIO`'s.
 *
 * Each segment is read on the stream's PID from the EP map entry 1 s before its first frame (or the STC sequence's
 * start, when that is before its first entry) to the one 1 s after its end. A frame's time on the episode is the segment's start (the planned length of the segments before it) plus its
 * PTS measured from the segment's first video frame; it is kept when that PTS falls in the segment's planned span, and
 * dropped when it starts before the end of the last frame kept (`dropOverlaps`). A packet's `timeMs` is its time
 * rounded to the nearest millisecond; its `durationNs` is its sample count over 48 kHz, as the difference of floored
 * cumulative nanoseconds so the durations add up exactly.
 *
 * Rejects when `codingType` is not copied or the plan has no stream `trackIndex`; iterating the packets rejects when a
 * clip cannot be read or a PES has no PTS.
 */
export async function copyAudio(plan: EpisodePlan, trackIndex: number, codingType: number): Promise<{ codecId: string; packets: AsyncIterable<MkvAudioPacket> }> {
  const copied = COPIED_AUDIO.get(codingType);
  if (!copied) throw new Error(`Episode ${plan.index}: audio coding type 0x${codingType.toString(16)} is not copied`);
  const { video } = plan;
  if (!plan.audio[trackIndex] || plan.segments.some((s) => !s.audioTracks[trackIndex])) {
    throw new Error(`Episode ${plan.index} has no audio stream ${trackIndex}`);
  }
  const frame90 = (video.fpsDen * 90000) / video.fpsNum;

  async function* placed(): AsyncGenerator<PlacedFrame> {
    let framesBefore = 0;
    for (const segment of plan.segments) {
      const [start, end] = segment.videoFrames;
      const startMs = (framesBefore * frame90) / 90;
      const spanMs = ((end - start) * frame90) / 90;
      if (end > start) {
        for await (const f of readFrames(segment, segment.audioTracks[trackIndex]!.pid, copied!.kind, frame90)) {
          if (f.relMs >= 0 && f.relMs < spanMs) yield { data: f.data, startMs: startMs + f.relMs, samples: f.samples };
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
  return { codecId: copied.codecId, packets: packets() };
}
