// SPDX-License-Identifier: LGPL-3.0-or-later
/** An episode's AC-3, E-AC-3, DTS, DTS-HD or Dolby TrueHD audio copied from the disc's clips into a Matroska track. */
import { AudioFramer, isTrueHdMajorSync, isTrueHdPes, type AudioFrame, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { PesPacket } from '@seikou/bdmv/demux/pes-assembler';
import type { MkvAudioPacket } from '@seikou/matroska';
import { openClip, segmentSpnRange } from '../disc/clip-range';
import { SEAMLESS_CONNECTIONS } from '../disc/playlist';
import type { EpisodePlan, Segment } from '../plan/episodes';
import { ac3Layout, dtsHdLayout, dtsLayout, eac3Layout, lpcmLayout, trueHdLayout, type AudioLayout, type DtsHdLayout } from './audio-layout';

// Every AC-3, E-AC-3, DTS and DTS-HD frame (a core with its extension substream) is a decoder start point, so a copy can't be cut inside a frame: a segment takes the
// frames whose start falls inside its planned span, and the track is at most one frame off at each end. A frame's time
// on the episode is its PTS measured from the segment's first video frame, plus the planned length of the segments
// before it, the same timeline the video's blocks are on.
//
// TrueHD is different: only an access unit that carries a major sync is a decoder start point, the units between
// lean on the one before them. The track starts at the first major sync at or after the episode's start, and so does
// each segment after a plain (non-seamless) join, since its units can't lean on another clip's. At a seamless join the
// clips may still be independently encoded streams, so the next clip restarts at its own first major sync before its
// start when it has one there, the earlier clip's units it overlaps dropped; with none there the two are one stream
// cut in two, and it runs on from the unit that straddles the start (`placeFrames`, `joinTrueHd`). Units (1/1200 s each) are written several to a block, a block starting at
// every major sync (`trueHdBlocks`).

/** The coding types copied as they are, with the framer that cuts them and their Matroska codec id. */
export const COPIED_AUDIO: ReadonlyMap<number, { kind: FramerKind; codecId: string }> = new Map([
  [0x81, { kind: 'ac3', codecId: 'A_AC3' }],
  [0x84, { kind: 'eac3', codecId: 'A_EAC3' }],
  // The `dts` framer drops DTS-HD extension substreams, so it cuts only DTS without an extension (0x82).
  [0x82, { kind: 'dts', codecId: 'A_DTS' }],
  // DTS-HD High Resolution (0x85) and Master Audio (0x86), DTS:X among them: the `dtshd` framer keeps each core and
  // its extension substream together as one frame.
  [0x85, { kind: 'dtshd', codecId: 'A_DTS' }],
  [0x86, { kind: 'dtshd', codecId: 'A_DTS' }],
  // The PID's AC-3 version of the audio (PES stream_id_extension 0x76) is left out before framing.
  [0x83, { kind: 'truehd', codecId: 'A_TRUEHD' }],
]);

/** CLPI stream coding type of LPCM audio. */
const LPCM = 0x80;
/** Reads the layout of one frame of each copied kind. */
const FRAME_LAYOUT: Readonly<Partial<Record<FramerKind, (frame: Uint8Array) => AudioLayout>>> = {
  ac3: ac3Layout,
  eac3: eac3Layout,
  dts: dtsLayout,
  dtshd: dtsHdLayout,
  truehd: trueHdLayout,
};
/** How many DTS-HD frames must each carry the DTS:X word for a stream to be named DTS:X, so a chance match names none. */
const DTSX_FRAMES = 3;
/** How many PES of a stream are read for its layout before giving up. */
const LAYOUT_PES = 64;

/** PTS is 33 bits (ISO/IEC 13818-1 §2.4.3.7), so it wraps after 2^33 ticks. */
const PTS_WRAP = 2 ** 33;
/** How far before a segment's first frame the read starts, in 45 kHz ticks (1 s), for audio muxed ahead of the video. */
const LEAD_45 = 45_000;
/** How far after a segment's end the read goes, in 45 kHz ticks (1 s). */
const TAIL_45 = 45_000;
/**
 * The rate frames' sample counts are at: every AC-3, E-AC-3, DTS and DTS-HD core runs at 48 kHz on a Blu-ray, and the
 * framer counts a TrueHD unit as 40 samples, its 1/1200 s at 48 kHz, whatever the stream's own rate.
 */
const SAMPLE_RATE = 48_000;
/** The most TrueHD units in one block: 24 units are 20 ms. */
const TRUEHD_BLOCK_UNITS = 24;
/** How many of a clip's last TrueHD units are held back until the next clip's first unit shows whether they overlap it. */
const TRUEHD_TAIL_UNITS = 24;
/** One TrueHD unit, in ms. */
const TRUEHD_UNIT_MS = 1000 / 1200;
/**
 * How far before a seamless segment's start its own major sync may be taken, in units: two fewer than `joinTrueHd`
 * holds back, so every unit of the earlier segment that the major sync overlaps is still held and can be dropped.
 */
const TRUEHD_OVERLAP_UNITS = TRUEHD_TAIL_UNITS - 2;
/** Two TrueHD units more than one 90 kHz tick apart are not consecutive, so they are not put in one block. */
const TRUEHD_GAP_MS = 1 / 90;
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
  /** TrueHD: the unit carries a major sync, so a decoder can start at it. */
  major?: boolean;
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

/**
 * The PES of stream `pid` in the part of its clip `segment` plays, read over `segmentSpnRange` with a 1 s lead and
 * tail. For `truehd` the AC-3 stream on the same PID is left out.
 */
async function* readPes(segment: Segment, pid: number, frame90: number, kind: FramerKind | null): AsyncGenerator<PesPacket> {
  const { item } = segment;
  const { fromSpn, toSpn } = segmentSpnRange(segment, frame90, LEAD_45, TAIL_45);
  const clip = await openClip(item.m2tsPath);
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: fromSpn, endSpn: toSpn, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const p of batch) if (kind !== 'truehd' || isTrueHdPes(p)) yield p;
    }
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
 * `frames` (TrueHD units, in order) with the overlap at each clip change settled so that no major sync is lost. The
 * last 24 units of a segment are held back; when the next segment's first unit arrives, each held unit at the end that
 * runs past that unit's start is dropped, unless it carries a major sync and the new unit does not: then the earlier
 * major sync stays, and every unit of the new segment that starts before it ends is dropped instead, up to the first
 * one carrying a major sync, which always stays. A gap is left as it is, and units within one segment are all kept.
 * An overlap longer than the held units falls back to dropping the new segment's units that start before the last
 * unit given out ends, as `dropOverlaps` does; when that drops a major sync, the segment's units after it are dropped
 * too, up to its next major sync, since they would lean on the dropped one.
 * @internal
 */
export async function* joinTrueHd(frames: AsyncIterable<PlacedFrame>): AsyncGenerator<PlacedFrame> {
  const endOf = (f: PlacedFrame): number => f.startMs + (f.samples * 1000) / SAMPLE_RATE;
  const tail: PlacedFrame[] = [];
  let released: PlacedFrame | null = null;
  /** The segment whose units are dropped up to its next major sync, after one of its major syncs was dropped. */
  let skipping: number | null = null;
  for await (const frame of frames) {
    if (skipping === frame.segment && frame.major !== true) continue;
    skipping = null;
    const before: PlacedFrame | null = tail.at(-1) ?? released;
    if (before !== null && before.segment !== frame.segment) {
      for (let last = tail.at(-1); last !== undefined && last.segment !== frame.segment && endOf(last) > frame.startMs + EPSILON_MS; last = tail.at(-1)) {
        if (last.major === true && frame.major !== true) break;
        tail.pop();
      }
      const kept: PlacedFrame | null = tail.at(-1) ?? released;
      if (kept !== null && kept.segment !== frame.segment && frame.startMs < endOf(kept) - EPSILON_MS && (frame.major !== true || kept === released)) {
        if (frame.major === true) skipping = frame.segment;
        continue;
      }
    }
    tail.push(frame);
    if (tail.length > TRUEHD_TAIL_UNITS) {
      released = tail.shift()!;
      yield released;
    }
  }
  yield* tail;
}

/**
 * TrueHD units grouped into blocks: consecutive units of one segment, a new block at every major sync, after a gap of
 * more than a 90 kHz tick, and after 24 units (20 ms).
 * @internal
 */
export async function* trueHdBlocks(frames: AsyncIterable<PlacedFrame>): AsyncGenerator<PlacedFrame[]> {
  let block: PlacedFrame[] = [];
  for await (const frame of frames) {
    const last = block.at(-1);
    const consecutive = last !== undefined && last.segment === frame.segment && Math.abs(frame.startMs - (last.startMs + (last.samples * 1000) / SAMPLE_RATE)) <= TRUEHD_GAP_MS;
    if (block.length > 0 && (frame.major === true || !consecutive || block.length >= TRUEHD_BLOCK_UNITS)) {
      yield block;
      block = [];
    }
    block.push(frame);
  }
  if (block.length > 0) yield block;
}

/**
 * The layout of a DTS-HD stream from its first frames (`frames`, in order, at least one): channels, LFE and `kind` from
 * the first frame (`dtsHdLayout`), and DTS:X only when every frame carries the DTS:X word, so a chance match in one
 * frame names no stream. Fewer than three frames are judged on what there is. A later frame whose extension substream
 * cannot be read counts as not DTS:X; the first frame's throws.
 * @internal
 */
export function dtsHdStreamLayout(frames: readonly AudioFrame[]): DtsHdLayout {
  const [first, ...rest] = frames;
  if (first === undefined) throw new Error('A DTS-HD stream has no frame to read the layout from');
  const layout = dtsHdLayout(first.data);
  const marked = (frame: AudioFrame): boolean => {
    try {
      return dtsHdLayout(frame.data).dtsx;
    } catch {
      return false;
    }
  };
  return { ...layout, dtsx: layout.dtsx && rest.every(marked) };
}

/**
 * The channel layout of the plan's audio stream `trackIndex`, whose CLPI coding type is `codingType` (LPCM or one of
 * `COPIED_AUDIO`'s), read from the stream itself where the plan's first segment with frames starts: an LPCM PES's
 * header, or the first AC-3, E-AC-3, DTS or DTS-HD frame or TrueHD major sync (`audio-layout.ts`). A DTS-HD stream is
 * DTS:X only when each of its first three frames carries the DTS:X word (fewer when the stream has fewer). Only the
 * first PES are read, and the clip is closed after. Rejects for another coding type, a plan without that stream, a
 * clip that cannot be read, or no readable header in the first 64 PES.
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
  // The frames whose layouts are read: the first, and for DTS-HD the first three (`dtsHdStreamLayout`).
  const wanted = kind === 'dtshd' ? DTSX_FRAMES : 1;
  const frames: AudioFrame[] = [];
  const layout = (): AudioLayout => (kind === 'dtshd' ? dtsHdStreamLayout(frames) : layoutOf(frames[0]!));
  let read = 0;
  // Leaving the loop closes the reader, and with it the clip.
  for await (const p of readPes(segment, track.pid, frame90, kind ?? null)) {
    if (framer === null) {
      if (p.payload.length >= 4) return lpcmLayout(p.payload);
    } else {
      frames.push(...framer.push(p.payload, 0));
      if (frames.length >= wanted) {
        frames.length = wanted;
        return layout();
      }
    }
    if (++read >= LAYOUT_PES) break;
  }
  frames.push(...(framer?.flush() ?? []));
  if (frames.length > 0) return layout();
  throw new Error(`${where}: no audio header found to read the channel layout from`);
}

/**
 * One segment as `placeFrames` takes it: where it starts on the episode and how long it plays, whether it joins the
 * segment before it seamlessly, and its frames, each timed from its first video frame (`segmentFrames`).
 * @internal
 */
export interface PlacingSegment {
  /** Start on the episode in ms: the planned length of the segments before it. */
  startMs: number;
  /** Its planned length in ms; a segment of none is not read. */
  spanMs: number;
  /** It joins the segment before it with a seamless `connection_condition` (`SEAMLESS_CONNECTIONS`). */
  seamless: boolean;
  /** Its frames in stream order, read when called. */
  frames: () => AsyncIterable<AudioFrame & { relMs: number }>;
}

/**
 * The frames of `segments` placed on the episode's timeline, in order. A frame is kept when its start falls inside
 * its segment's planned span. With `trueHd`, the track starts at the first unit carrying a major sync, and so does
 * each segment after a plain join. At a seamless join a segment's units from before its start are let through from
 * its first major sync in the overlap window: from the end of the last unit given out (or, when that runs later, 22
 * units before the segment's start, what `joinTrueHd` still holds) up to the start. `joinTrueHd` then drops the
 * earlier segment's units that overlap that major sync, so the stream restarts cleanly there, as two independently
 * encoded clips need. With no major sync in the window only the unit that straddles the start is let through, and
 * the stream runs on, as one stream cut in two does.
 * @internal
 */
export async function* placeFrames(segments: readonly PlacingSegment[], trueHd: boolean): AsyncGenerator<PlacedFrame> {
  // A TrueHD track can only start where a decoder can: at a unit carrying a major sync.
  let started = !trueHd;
  /** Where the last unit given out ends on the episode, in ms. */
  let endMs = -Infinity;
  for (const [s, { startMs, spanMs, seamless: joinsSeamlessly, frames }] of segments.entries()) {
    // After a plain join a segment's TrueHD restarts at a major sync; after a seamless one it runs on.
    const seamless = s > 0 && joinsSeamlessly;
    if (trueHd && !seamless) started = false;
    if (spanMs <= 0) continue;
    const windowMs = Math.min(endMs, startMs - TRUEHD_OVERLAP_UNITS * TRUEHD_UNIT_MS);
    /** A major sync in the window has been let through, and the units after it follow. */
    let leading = false;
    for await (const f of frames()) {
      if (f.relMs >= spanMs) continue;
      const major = trueHd && isTrueHdMajorSync(f.data);
      if (f.relMs < 0) {
        if (!(trueHd && seamless && started)) continue;
        if (!leading && major && startMs + f.relMs >= windowMs - EPSILON_MS) leading = true;
        const straddling = f.relMs + TRUEHD_UNIT_MS > EPSILON_MS;
        if (!leading && !straddling) continue;
      }
      if (!started && !major) continue;
      started = true;
      endMs = startMs + f.relMs + (f.samples * 1000) / SAMPLE_RATE;
      yield { data: f.data, startMs: startMs + f.relMs, samples: f.samples, segment: s, ...(trueHd ? { major } : {}) };
    }
  }
}

/**
 * An episode's audio stream copied from the disc: its Matroska codec id, its channel count (`readAudioLayout`) and
 * its packets, one per frame (an E-AC-3 access unit is one frame, a DTS-HD core with its extension substream another), or for TrueHD one per block of units
 * (`trueHdBlocks`). `trackIndex` picks the stream among the plan's audio (`plan.audio` and each segment's
 * `audioTracks`), `codingType` is its CLPI coding type, one of `COPIED_AUDIO`'s.
 *
 * Each segment is read on the stream's PID over `segmentSpnRange`, from 1 s before its first frame to 1 s after its
 * end. A frame's time on the episode is the segment's start (the planned length of the segments before it) plus its
 * PTS measured from the segment's first video frame; it is kept when that PTS falls in the segment's planned span, and
 * a later segment's frame is dropped when it starts before the end of the last frame kept (`dropOverlaps`). TrueHD
 * starts at the first unit carrying a major sync whose time is at or after the episode's start, and again at a
 * segment after a join whose `connection_condition` is not seamless (`SEAMLESS_CONNECTIONS`); it keeps the units that
 * start before each segment's planned end; at a seamless join it also takes the segment's units before its start from
 * its first major sync near the start, else the unit that straddles the start (`placeFrames`), and `joinTrueHd`
 * settles the overlap. A packet's
 * `timeMs` is its first frame's time rounded to the nearest millisecond; its `durationNs` is its sample count over
 * 48 kHz, as the difference of floored cumulative nanoseconds so the durations add up exactly.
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

  const trueHd = kind === 'truehd';

  /** Each segment's frames, read only when `placeFrames` reaches a segment it plays frames of. */
  const segments: PlacingSegment[] = [];
  let framesBefore = 0;
  for (const [s, segment] of plan.segments.entries()) {
    const { item, videoFrames, videoFirstPts90 } = segment;
    const [start, end] = videoFrames;
    const pid = segment.audioTracks[trackIndex]!.pid;
    const where = `Clip ${item.clipId}, PID 0x${pid.toString(16)}`;
    segments.push({
      startMs: (framesBefore * frame90) / 90,
      spanMs: ((end - start) * frame90) / 90,
      seamless: s > 0 && SEAMLESS_CONNECTIONS.has(item.connectionCondition),
      frames: () => segmentFrames(readPes(segment, pid, frame90, kind), kind, videoFirstPts90 + start * frame90, where),
    });
    framesBefore += end - start;
  }
  const placed = (): AsyncGenerator<PlacedFrame> => placeFrames(segments, trueHd);

  async function* single(frames: AsyncIterable<PlacedFrame>): AsyncGenerator<PlacedFrame[]> {
    for await (const frame of frames) yield [frame];
  }

  async function* packets(): AsyncGenerator<MkvAudioPacket> {
    const nsAt = (samples: bigint): bigint => (samples * 1_000_000_000n) / BigInt(SAMPLE_RATE);
    let samplesBefore = 0n;
    const blocks = trueHd ? trueHdBlocks(joinTrueHd(placed())) : single(dropOverlaps(placed()));
    for await (const block of blocks) {
      const samples = BigInt(block.reduce((n, f) => n + f.samples, 0));
      const data = block.length === 1 ? block[0]!.data : concat(block.map((f) => f.data));
      yield { data, timeMs: Math.round(block[0]!.startMs), durationNs: nsAt(samplesBefore + samples) - nsAt(samplesBefore) };
      samplesBefore += samples;
    }
  }
  const { channels } = await readAudioLayout(plan, trackIndex, codingType);
  return { codecId, channels, packets: packets() };
}

/** `parts` joined into one array. */
function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
