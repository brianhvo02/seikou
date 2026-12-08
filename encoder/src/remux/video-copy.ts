// SPDX-License-Identifier: LGPL-3.0-or-later
/** An episode's H.264 video copied from the disc's clips into a Matroska `V_MPEG4/ISO/AVC` track, without re-encoding. */
import { avcDecoderConfig, avcSample } from '@seikou/bdmv/codecs/avcc';
import { analyzeAvc, avcIsInterlaced, avcOrderInfo, avcPictureOrder, type AvcOrderInfo } from '@seikou/bdmv/codecs/h264';
import { readAvcSps } from '@seikou/bdmv/codecs/param-sets';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { MkvColour, MkvVideoPacket, VideoTrackInfo } from '@seikou/matroska';
import { openClip, segmentSpnRange } from '../disc/clip-range';
import type { EpisodePlan, Segment } from '../plan/episodes';
import { videoMs } from '../plan/timing';
import { cutDecodeOrder, type CutUnit } from './cut';

// On a Blu-ray each PES of the video PID holds one H.264 access unit, Annex B, stamped with its PTS (and a DTS when
// it differs). A unit's frame is its PTS measured from the clip's first video frame, as the planner counts frames.
// A field-coded (PAFF) frame is two access units, a top and a bottom field; they are joined into one unit, timed at
// the first field's PTS, so the copy has one block per frame as the plan and BestSource count them.

/** CLPI stream coding type of H.264 video. */
const H264_CODING_TYPE = 0x1b;
/** PTS is 33 bits (ISO/IEC 13818-1 §2.4.3.7), so it wraps after 2^33 ticks. */
const PTS_WRAP = 2 ** 33;
/** How far after a segment's end the read goes, in 45 kHz ticks (1 s): the EP entry after the end, plus a margin. */
const TAIL_45 = 45_000;

/** `d` folded into (-2^32, 2^32], the nearest way round the 33-bit PTS clock. */
function foldPts(d: number): number {
  const m = ((d % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  return m > PTS_WRAP / 2 ? m - PTS_WRAP : m;
}

/** `ms` as `h:mm:ss.mmm`. */
function clockText(ms: number): string {
  const whole = Math.max(0, Math.round(ms));
  const h = Math.floor(whole / 3_600_000);
  const m = Math.floor(whole / 60_000) % 60;
  const s = Math.floor(whole / 1000) % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(whole % 1000).padStart(3, '0')}`;
}

/**
 * One access unit (or one frame's two fields) of a segment, in decode order.
 * @internal
 */
export interface VideoUnit extends CutUnit {
  /** Annex B bytes, MVC units removed. */
  data: Uint8Array;
  /** The SPS and PPS NAL units the unit carries (the first field's, for a field pair). */
  sps: Uint8Array | null;
  pps: readonly Uint8Array[];
}

/**
 * One access unit as read, before field pairs are joined.
 * @internal
 */
export interface RawUnit extends VideoUnit {
  field: 'top' | 'bottom' | null;
}

/** The access units of one segment's part of its clip, in stream order, with their frames. */
async function* readUnits(segment: Segment, frame90: number): AsyncGenerator<RawUnit> {
  const { item, videoFirstPts90 } = segment;
  const { fromSpn, toSpn } = segmentSpnRange(segment, frame90, 0, TAIL_45);
  const clip = await openClip(item.m2tsPath);
  let order: AvcOrderInfo | null = null;
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: fromSpn, endSpn: toSpn, pids: new Set([item.videoPid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) {
        if (pes.pts === undefined) throw new Error(`Clip ${item.clipId}: a video PES on PID ${item.videoPid} has no PTS`);
        const info = analyzeAvc(pes.payload);
        if (info.sps) order = avcOrderInfo(info.sps) ?? order;
        const picture = order ? avcPictureOrder(info.data, order) : null;
        yield {
          frame: Math.round(foldPts(pes.pts - videoFirstPts90) / frame90),
          key: info.key,
          // Without a readable slice header the unit is taken as a reference, so the cut never drops one a kept unit needs.
          reference: picture?.reference ?? true,
          field: picture?.field ?? null,
          data: info.data,
          sps: info.sps,
          pps: info.pps,
        };
      }
    }
  } finally {
    await clip.close();
  }
}

/**
 * `units` with each field and the opposite field right after it (top then bottom, or bottom then top) joined into
 * one unit: the bytes in order, the first field's frame, key flag, SPS and PPS, a reference when either field is. A
 * field with no opposite field after it is passed on alone.
 * @internal
 */
export async function* joinFields(units: AsyncIterable<RawUnit>): AsyncGenerator<VideoUnit> {
  let pending: RawUnit | null = null;
  for await (const unit of units) {
    if (pending && unit.field !== null && unit.field !== pending.field) {
      const data = new Uint8Array(pending.data.length + unit.data.length);
      data.set(pending.data);
      data.set(unit.data, pending.data.length);
      yield { ...pending, data, reference: pending.reference || unit.reference };
      pending = null;
      continue;
    }
    if (pending) yield pending;
    pending = null;
    if (unit.field !== null) pending = unit;
    else yield unit;
  }
  if (pending) yield pending;
}

/**
 * What `where()` names when segment `s` does not start on a key frame: the playlist chapter the segment starts in (the
 * plan's last chapter at or before it), else the episode, and the segment's start on the playlist, `firstFrameUs`
 * being the playlist time of the plan's first frame.
 */
function startText(plan: EpisodePlan, s: number, firstFrameUs: number): string {
  const { video } = plan;
  const framesBefore = plan.segments.slice(0, s).reduce((n, seg) => n + seg.videoFrames[1] - seg.videoFrames[0], 0);
  const atNs = BigInt(videoMs(framesBefore, video)) * 1_000_000n;
  const chapter = plan.chapters.filter((c) => c.startNs <= atNs).at(-1);
  const ms = firstFrameUs / 1000 + (framesBefore * video.fpsDen * 1000) / video.fpsNum;
  return `${chapter ? `Chapter ${chapter.playlistChapter}` : `Episode ${plan.index}`} at ${clockText(ms)}`;
}

/** The Matroska colour of an SPS's VUI colour description. */
function colourOf(sps: Uint8Array): MkvColour | undefined {
  const colour = readAvcSps(sps).colour;
  if (!colour) return undefined;
  return { matrixCoefficients: colour.matrix, transferCharacteristics: colour.transfer, primaries: colour.primaries, range: colour.fullRange ? 2 : 1 };
}

/**
 * An episode's H.264 video, copied from the disc: the track settings and its packets, one per frame, in decode order.
 * Each segment is read from the EP map entry at or before its first frame to the one after its end, on its play
 * item's video PID; each PES is one access unit, and a field-coded frame's two fields become one packet. The units
 * are cut by `cutDecodeOrder` to the segment's planned frames, so the episode starts on a key frame (else a
 * `RemuxCutError` naming the playlist chapter and the time on the playlist, `firstFrameUs` being the playlist time of
 * the plan's first frame, `firstFramePlaylistUs`) and leading pictures of that key frame are
 * dropped; only the episode's last segment keeps a trailing reference picture, so no block of one segment is timed on
 * a frame of the next. Packets are numbered in decode order across segments and timed at `videoMs` of their frame on the
 * episode's timeline (a later segment's frames after the frames before it), so blocks share the grid of chapters,
 * subtitles and an encode's frames. Each packet holds the unit's NAL units length-prefixed (`avcSample`).
 *
 * The track comes from the first unit: `V_MPEG4/ISO/AVC` with the `avcC` record of its SPS and PPS, the plan's size
 * and frame rate, interlacing from the SPS, a display width from the sample aspect ratio (the height kept) and the
 * VUI's colour when it has one. Resolves once that unit is read; rejects when the plan's video is not H.264, the
 * first unit carries no SPS or PPS, or the first segment cannot be cut or read. Iterating the packets rejects when a
 * later segment cannot be. The first segment's clip stays open until the packets are read to the end or `return()`
 * is called on them (the packets are their own iterator), also before the first packet is taken.
 */
export async function copyH264(plan: EpisodePlan, firstFrameUs: number): Promise<{ track: VideoTrackInfo; packets: AsyncIterable<MkvVideoPacket> }> {
  const { video } = plan;
  if (video.codingType !== H264_CODING_TYPE) {
    throw new Error(`Episode ${plan.index}: the video's coding type is 0x${video.codingType.toString(16)}, not H.264`);
  }
  const frame90 = (video.fpsDen * 90000) / video.fpsNum;

  async function* units(): AsyncGenerator<{ unit: VideoUnit; frame: number }> {
    let framesBefore = 0;
    for (const [s, segment] of plan.segments.entries()) {
      const [start, end] = segment.videoFrames;
      if (end > start) {
        // A held reference at the end of a segment would be timed on frames of the next one, so only the last holds it.
        const last = s === plan.segments.length - 1;
        const cut = cutDecodeOrder(joinFields(readUnits(segment, frame90)), start, end, () => startText(plan, s, firstFrameUs), last);
        for await (const unit of cut) yield { unit, frame: framesBefore + unit.frame - start };
      }
      framesBefore += end - start;
    }
  }

  const source = units();
  const first = await source.next();
  if (first.done) throw new Error(`Episode ${plan.index} has no video frames`);
  const head = first.value;
  const { sps, pps } = head.unit;
  if (!sps || pps.length === 0) {
    await source.return(undefined);
    throw new Error(`Episode ${plan.index}: its first video frame carries no SPS and PPS`);
  }
  const { sar } = readAvcSps(sps);
  const colour = colourOf(sps);
  const track: VideoTrackInfo = {
    codecId: 'V_MPEG4/ISO/AVC',
    codecPrivate: avcDecoderConfig(sps, pps),
    width: video.width,
    height: video.height,
    fpsNum: video.fpsNum,
    fpsDen: video.fpsDen,
    interlaced: avcIsInterlaced(sps),
    displayWidth: Math.round((video.width * sar.width) / sar.height),
    displayHeight: video.height,
    ...(colour ? { colour } : {}),
  };

  async function* packets(): AsyncGenerator<MkvVideoPacket> {
    let index = 0;
    const toPacket = ({ unit, frame }: { unit: VideoUnit; frame: number }): MkvVideoPacket => ({
      index: index++,
      data: avcSample(unit.data),
      keyframe: unit.key,
      timeMs: videoMs(frame, video),
    });
    yield toPacket(head);
    for await (const u of source) yield toPacket(u);
  }
  // Returning the packets closes the units too, also before the first packet is taken, when the generator alone would not.
  const gen = packets();
  const iterator: AsyncIterator<MkvVideoPacket> & AsyncIterable<MkvVideoPacket> = {
    next: () => gen.next(),
    return: async (value?: unknown) => {
      try {
        return await gen.return(value as undefined);
      } finally {
        await source.return(undefined);
      }
    },
    [Symbol.asyncIterator]: () => iterator,
  };
  return { track, packets: iterator };
}
