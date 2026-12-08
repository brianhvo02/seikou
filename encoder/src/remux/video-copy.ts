// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * An episode's H.264 or HEVC video copied from the disc's clips into a Matroska `V_MPEG4/ISO/AVC` or
 * `V_MPEGH/ISO/HEVC` track, without re-encoding.
 */
import { avcDecoderConfig, avcSample } from '@seikou/bdmv/codecs/avcc';
import { analyzeAvc, avcIsInterlaced, avcOrderInfo, avcPictureOrder, type AvcOrderInfo } from '@seikou/bdmv/codecs/h264';
import { readHdrSei } from '@seikou/bdmv/codecs/hdr-sei';
import { hevcUnitInfo } from '@seikou/bdmv/codecs/hevc';
import { hevcDecoderConfig, hevcSample } from '@seikou/bdmv/codecs/hvcc';
import { unescapeRbsp } from '@seikou/bdmv/codecs/nal';
import { readAvcSps, readHevcSps, type ColourDescription } from '@seikou/bdmv/codecs/param-sets';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { MkvColour, MkvVideoPacket, VideoTrackInfo } from '@seikou/matroska';
import { openClip, segmentSpnRange, type ClipBytes } from '../disc/clip-range';
import type { EnhancementLayer } from '../disc/playlist';
import type { EpisodePlan, Segment } from '../plan/episodes';
import { foldPts, videoMs } from '../plan/timing';
import { cutDecodeOrder, RemuxUnsupportedError, type CutUnit } from './cut';
import type { VideoPicture } from './release';
import { dolbyVisionConfig, DVCC_ID_TYPE, hasRpu, mergeEnhancement, type EnhancementUnit } from './dolby-vision';

// On a Blu-ray each PES of the video PID holds one H.264 or HEVC access unit, Annex B, stamped with its PTS (and a DTS
// when it differs). A unit's frame is its PTS measured from the clip's first video frame, as the planner counts frames.
// A field-coded (PAFF) frame is two access units, a top and a bottom field; they are joined into one unit, timed at
// the first field's PTS, so the copy has one block per frame as the plan and BestSource count them.

/** CLPI stream coding type of H.264 video. */
const H264_CODING_TYPE = 0x1b;
/** CLPI stream coding type of HEVC video. */
const HEVC_CODING_TYPE = 0x24;
/** H.273 transfer characteristics of SMPTE ST 2084 (PQ). */
const TRANSFER_PQ = 16;
/** The mastering display SEI codes chromaticities in steps of 0.00002 (H.265 §D.3.28). */
const CHROMA_STEPS = 50_000;
/** The mastering display SEI codes luminance in steps of 0.0001 cd/m² (H.265 §D.3.28). */
const LUMINANCE_STEPS = 10_000;
/**
 * The SEI payload types hvcC carries (H.265 §D.2.1): mastering display colour volume (137), content light level (144)
 * and alternative transfer characteristics (147), which describe the whole stream rather than one picture.
 */
const DECLARATIVE_SEI: ReadonlySet<number> = new Set([137, 144, 147]);
/** How far after a segment's end the read goes, in 45 kHz ticks (1 s): the EP entry after the end, plus a margin. */
const TAIL_45 = 45_000;
/**
 * How much further the enhancement layer is read than the base layer at each end, in 45 kHz ticks (1 s): its packets
 * lie near the base layer's but not on the same packet boundaries, and layer pictures outside the base units read are
 * skipped by the merge.
 */
const EL_MARGIN_45 = 45_000;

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
  /** HEVC only: the VPS NAL unit the unit carries, or null. */
  vps?: Uint8Array | null;
  /** HEVC only: the unit's prefix SEI NAL units. */
  prefixSei?: readonly Uint8Array[];
}

/**
 * One access unit as read, before field pairs are joined.
 * @internal
 */
export interface RawUnit extends VideoUnit {
  field: 'top' | 'bottom' | null;
  /** The PES's 90 kHz PTS. */
  pts90: number;
  /** The PES's 90 kHz DTS, its PTS when it carries none. */
  dts90: number;
}

/** What one PES payload of a segment is, all of a `RawUnit` but its frame and times. */
type Analyze = (payload: Uint8Array) => Omit<RawUnit, 'frame' | 'pts90' | 'dts90'>;

/** A new H.264 analyzer for one segment: it keeps the picture order settings of the last SPS seen. */
function avcAnalyzer(): Analyze {
  let order: AvcOrderInfo | null = null;
  return (payload) => {
    const info = analyzeAvc(payload);
    if (info.sps) order = avcOrderInfo(info.sps) ?? order;
    const picture = order ? avcPictureOrder(info.data, order) : null;
    return {
      key: info.key,
      // Without a readable slice header the unit is taken as a reference, so the cut never drops one a kept unit needs.
      reference: picture?.reference ?? true,
      field: picture?.field ?? null,
      data: info.data,
      sps: info.sps,
      pps: info.pps,
    };
  };
}

/**
 * A new HEVC analyzer for one segment. The top temporal layer is the first SPS's `sps_max_sub_layers_minus1`, so a
 * sub-layer non-reference picture there counts as a non-reference; before any SPS every unit counts as a reference.
 * HEVC on a Blu-ray is coded as frames, so a unit is never a field.
 */
function hevcAnalyzer(): Analyze {
  let top: number | undefined;
  return (payload) => {
    const info = hevcUnitInfo(payload, top);
    if (top === undefined && info.sps && info.sps.length > 2) top = (info.sps[2]! >> 1) & 7;
    return { key: info.key, reference: info.reference, field: null, data: info.data, sps: info.sps, pps: info.pps, vps: info.vps, prefixSei: info.prefixSei };
  };
}

/** The access units of one segment's part of its clip, in stream order, with their frames and times; through `bytes` when set. */
async function* readUnits(segment: Segment, frame90: number, analyze: Analyze, bytes?: ClipBytes): AsyncGenerator<RawUnit> {
  const { item } = segment;
  const range = segmentSpnRange(segment, frame90, 0, TAIL_45);
  for await (const pes of readVideoPes(item.m2tsPath, item.clipId, item.videoPid, range, bytes)) {
    yield { frame: frameOf(segment, frame90, pes.pts90), pts90: pes.pts90, dts90: pes.dts90, ...analyze(pes.data) };
  }
}

/**
 * Each PES of video PID `pid` in clip `clipId` (at `m2tsPath`) over source packets `fromSpn` to `toSpn`, in stream
 * order, as an `EnhancementUnit` has them: its payload and its 90 kHz PTS and DTS (the PTS when it carries none). Throws
 * for a PES with no PTS. The clip is closed when the PES run out or the generator is returned. With `bytes`, only the
 * bytes it gives the clip are read.
 */
async function* readVideoPes(
  m2tsPath: string,
  clipId: string,
  pid: number,
  { fromSpn, toSpn }: { fromSpn: number; toSpn: number },
  bytes?: ClipBytes,
): AsyncGenerator<EnhancementUnit> {
  const clip = await openClip(m2tsPath, bytes);
  try {
    const reader = new M2tsReader({ source: clip.source, path: m2tsPath, startSpn: fromSpn, endSpn: toSpn, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) {
        if (pes.pts === undefined) throw new Error(`Clip ${clipId}: a video PES on PID ${pid} has no PTS`);
        yield { pts90: pes.pts, dts90: pes.dts ?? pes.pts, data: pes.payload };
      }
    }
  } finally {
    await clip.close();
  }
}

/** The clip frame (as the planner counts frames) a 90 kHz PTS of `segment`'s clip shows. */
function frameOf(segment: Segment, frame90: number, pts90: number): number {
  return Math.round(foldPts(pts90 - segment.videoFirstPts90) / frame90);
}

/**
 * The pictures of `segment`'s Dolby Vision enhancement layer `el`, in stream order: its PID read from its clip over the
 * segment's stretch of time, found in that clip's own EP map (the layer's pictures carry the base layer's PTS), a
 * little wider than the base layer's at each end; through `bytes` when set.
 */
function readEnhancement(segment: Segment, el: EnhancementLayer, frame90: number, bytes?: ClipBytes): AsyncGenerator<EnhancementUnit> {
  const range = segmentSpnRange({ ...segment, item: { ...segment.item, clpi: el.clpi, stcId: el.stcId } }, frame90, EL_MARGIN_45, TAIL_45 + EL_MARGIN_45);
  return readVideoPes(el.m2tsPath, el.clipId, el.pid, range, bytes);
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
  return frameText(plan, s, firstFrameUs, plan.segments[s]!.videoFrames[0]);
}

/**
 * `startText` for clip frame `frame` of segment `s` rather than its first: the chapter it falls in (else the episode)
 * and its time on the playlist. A frame before the segment's start is counted back from it.
 */
function frameText(plan: EpisodePlan, s: number, firstFrameUs: number, frame: number): string {
  const { video } = plan;
  const framesBefore = plan.segments.slice(0, s).reduce((n, seg) => n + seg.videoFrames[1] - seg.videoFrames[0], 0);
  const at = framesBefore + frame - plan.segments[s]!.videoFrames[0];
  const atNs = BigInt(videoMs(Math.max(0, at), video)) * 1_000_000n;
  const chapter = plan.chapters.filter((c) => c.startNs <= atNs).at(-1);
  const ms = firstFrameUs / 1000 + (at * video.fpsDen * 1000) / video.fpsNum;
  return `${chapter ? `Chapter ${chapter.playlistChapter}` : `Episode ${plan.index}`} at ${clockText(ms)}`;
}

/** The Matroska colour of an SPS's VUI colour description. */
function colourOf(colour: ColourDescription | null): MkvColour | undefined {
  if (!colour) return undefined;
  return { matrixCoefficients: colour.matrix, transferCharacteristics: colour.transfer, primaries: colour.primaries, range: colour.fullRange ? 2 : 1 };
}

/** The H.264 track of an episode from its first unit, which must carry an SPS and a PPS. */
function avcTrack(unit: VideoUnit, video: EpisodePlan['video']): VideoTrackInfo {
  const sps = unit.sps!;
  const { sar, colour } = readAvcSps(sps);
  const mkvColour = colourOf(colour);
  return {
    codecId: 'V_MPEG4/ISO/AVC',
    codecPrivate: avcDecoderConfig(sps, unit.pps),
    width: video.width,
    height: video.height,
    fpsNum: video.fpsNum,
    fpsDen: video.fpsDen,
    interlaced: avcIsInterlaced(sps),
    displayWidth: Math.round((video.width * sar.width) / sar.height),
    displayHeight: video.height,
    ...(mkvColour ? { colour: mkvColour } : {}),
  };
}

/**
 * Whether every payload of `nal`, a prefix SEI NAL unit with its header, is one of `DECLARATIVE_SEI`'s: payloads are
 * read after removing emulation prevention bytes, up to the RBSP trailing bits (H.265 §7.3.5). One that is malformed
 * or holds no payload counts as not.
 */
function declarativeSei(nal: Uint8Array): boolean {
  const d = unescapeRbsp(nal.subarray(2));
  let o = 0;
  let payloads = 0;
  while (o < d.length && !(o === d.length - 1 && d[o] === 0x80)) {
    let type = 0;
    while (d[o] === 0xff) {
      type += 255;
      o++;
    }
    if (o >= d.length) return false;
    type += d[o++]!;
    let size = 0;
    while (d[o] === 0xff) {
      size += 255;
      o++;
    }
    if (o >= d.length) return false;
    size += d[o++]!;
    if (o + size > d.length || !DECLARATIVE_SEI.has(type)) return false;
    o += size;
    payloads++;
  }
  return payloads > 0;
}

/**
 * The HEVC track of an episode from its first unit's parameter sets and prefix SEI: `V_MPEGH/ISO/HEVC` with the `hvcC`
 * record of the unit's VPS, SPS, PPS and those prefix SEI NAL units whose every payload is mastering display, content
 * light level or alternative transfer characteristics (a NAL unit that also holds any other payload is left out), the SPS's picture size after its conformance window, `video`'s
 * frame rate, progressive, a display width from the SPS's sample aspect ratio (the height kept), and the colour of
 * the SPS's VUI, left out when the VUI describes none. With a colour, the unit's mastering display and content light
 * level SEI become its `mastering`, `maxCll` and `maxFall`, converted to CIE xy and cd/m²; one the unit lacks or
 * can't be read is left out. `hdr` is `hdr10` when the transfer is PQ (16), else `sdr`. Throws when the
 * unit carries no VPS, SPS or PPS, or a ParseError when its SPS is malformed.
 * @internal
 */
export function hevcTrack(
  unit: { readonly vps?: Uint8Array | null; readonly sps: Uint8Array | null; readonly pps: readonly Uint8Array[]; readonly prefixSei?: readonly Uint8Array[] },
  video: EpisodePlan['video'],
): { track: VideoTrackInfo; hdr: 'sdr' | 'hdr10' } {
  const { vps, sps, pps } = unit;
  const sei = unit.prefixSei ?? [];
  if (!vps || !sps || pps.length === 0) throw new Error('The first HEVC picture carries no VPS, SPS and PPS');
  const { sar, colour, width, height } = readHevcSps(sps);
  const mkvColour = colourOf(colour);
  const { mastering, light } = readHdrSei(sei);
  if (mkvColour && mastering) {
    // The SEI codes the primaries green, blue, red.
    const [[gx, gy], [bx, by], [rx, ry]] = mastering.primaries as [[number, number], [number, number], [number, number]];
    const [wx, wy] = mastering.whitePoint;
    const xy = (v: number): number => v / CHROMA_STEPS;
    mkvColour.mastering = {
      primaries: { rx: xy(rx), ry: xy(ry), gx: xy(gx), gy: xy(gy), bx: xy(bx), by: xy(by), wx: xy(wx), wy: xy(wy) },
      maxLuminance: mastering.maxLuminance / LUMINANCE_STEPS,
      minLuminance: mastering.minLuminance / LUMINANCE_STEPS,
    };
  }
  if (mkvColour && light) {
    mkvColour.maxCll = light.maxCll;
    mkvColour.maxFall = light.maxFall;
  }
  const track: VideoTrackInfo = {
    codecId: 'V_MPEGH/ISO/HEVC',
    codecPrivate: hevcDecoderConfig([vps], [sps], pps, sei.filter(declarativeSei)),
    width,
    height,
    fpsNum: video.fpsNum,
    fpsDen: video.fpsDen,
    interlaced: false,
    displayWidth: Math.round((width * sar.width) / sar.height),
    displayHeight: height,
    ...(mkvColour ? { colour: mkvColour } : {}),
  };
  return { track, hdr: mkvColour?.transferCharacteristics === TRANSFER_PQ ? 'hdr10' : 'sdr' };
}

/**
 * An episode's H.264 (coding type 0x1b) or HEVC (0x24) video, copied from the disc: the track settings, its packets,
 * one per frame, in decode order, and whether the picture is `dv` (Dolby Vision), `hdr10` (PQ) or `sdr`.
 * Each segment is read from the EP map entry at or before its first frame to the one after its end, on its play
 * item's video PID; each PES is one access unit, and a field-coded H.264 frame's two fields become one packet. The units
 * are cut by `cutDecodeOrder` to the segment's planned frames, so the episode starts on a key frame (else a
 * `RemuxCutError` naming the playlist chapter and the time on the playlist, `firstFrameUs` being the playlist time of
 * the plan's first frame, `firstFramePlaylistUs`) and leading pictures of that key frame, which show frames before it,
 * are dropped (for HEVC both the RASL and the RADL pictures before the episode's first key frame); only the episode's last segment keeps a trailing reference
 * picture, so no block of one segment is timed on a frame of the next. Packets are numbered in decode order across
 * segments and timed at `videoMs` of their frame on the episode's timeline (a later segment's frames after the frames
 * before it), so blocks share the grid of chapters, subtitles and an encode's frames. Each packet holds the unit's NAL
 * units length-prefixed (`avcSample`, `hevcSample`), without access unit delimiters.
 *
 * The track comes from the first unit. For H.264: `V_MPEG4/ISO/AVC` with the `avcC` record of its SPS and PPS, the
 * plan's (the CLPI's) size and frame rate, interlacing from the SPS, a display width from the sample aspect ratio (the height kept)
 * and the VUI's colour when it has one; `hdr` is `sdr`. For HEVC, as `hevcTrack` builds it. Resolves once that unit
 * is read; rejects when the plan's video is neither, the first unit carries no parameter sets, or the first segment
 * cannot be cut or read. Iterating the packets rejects when a later segment cannot be. The first segment's clip stays
 * open until the packets are read to the end or `return()` is called on them (the packets are their own iterator),
 * also before the first packet is taken. With `bytes`, only the bytes it gives each clip are read (`openClip`).
 *
 * Dolby Vision. When a played segment of an HEVC plan has an enhancement layer (`Segment.enhancementLayer`), each
 * segment's layer is read from its clip over the same stretch of time and merged into the base layer's units by
 * `mergeEnhancement` before the cut, so a picture the cut drops takes its layer picture with it; a refusal from the
 * merge names the playlist chapter and time of the picture, as a cut's does, and a played segment with no layer is
 * refused as missing its pictures at its start. The track then carries a `dvcC` block addition mapping
 * (`dolbyVisionConfig`, profile 7 with the layer present). A plan with no layer whose first unit carries an RPU NAL
 * unit (type 62) is a single-layer stream: its units are copied as they are and the `dvcC` says profile 8. Either
 * way `hdr` is `dv`.
 */
export async function copyVideo(
  plan: EpisodePlan,
  firstFrameUs: number,
  bytes?: ClipBytes,
): Promise<{ track: VideoTrackInfo; packets: AsyncIterable<MkvVideoPacket>; hdr: 'sdr' | 'hdr10' | 'dv' }> {
  const { video } = plan;
  const hevc = video.codingType === HEVC_CODING_TYPE;
  if (!hevc && video.codingType !== H264_CODING_TYPE) {
    throw new Error(`Episode ${plan.index}: the video's coding type is 0x${video.codingType.toString(16)}, not H.264 or HEVC`);
  }
  const frame90 = (video.fpsDen * 90000) / video.fpsNum;
  const sample = hevc ? hevcSample : avcSample;
  // A Dolby Vision enhancement layer is merged into the base layer's units when any played segment has one; a segment
  // without one then has no layer pictures for its base pictures.
  const layered = hevc && plan.segments.some((seg) => seg.videoFrames[1] > seg.videoFrames[0] && seg.enhancementLayer);

  async function* units(): AsyncGenerator<{ unit: VideoUnit; frame: number }> {
    let framesBefore = 0;
    for (const [s, segment] of plan.segments.entries()) {
      const [start, end] = segment.videoFrames;
      if (end > start) {
        // A held reference at the end of a segment would be timed on frames of the next one, so only the last holds it.
        const last = s === plan.segments.length - 1;
        const read = readUnits(segment, frame90, hevc ? hevcAnalyzer() : avcAnalyzer(), bytes);
        let ordered: AsyncIterable<VideoUnit> = hevc ? read : joinFields(read);
        if (layered) {
          const el = segment.enhancementLayer;
          if (!el) throw new RemuxUnsupportedError(`Dolby Vision enhancement layer is missing a picture at ${startText(plan, s, firstFrameUs)}.`);
          // Merged before the cut, so a base picture the cut drops takes its layer picture with it.
          ordered = mergeEnhancement(read, readEnhancement(segment, el, frame90, bytes), (pts90) => frameText(plan, s, firstFrameUs, frameOf(segment, frame90, pts90)));
        }
        const cut = cutDecodeOrder(ordered, start, end, () => startText(plan, s, firstFrameUs), last);
        for await (const unit of cut) yield { unit, frame: framesBefore + unit.frame - start };
      }
      framesBefore += end - start;
    }
  }

  const source = units();
  const first = await source.next();
  if (first.done) throw new Error(`Episode ${plan.index} has no video frames`);
  const head = first.value;
  let made: { track: VideoTrackInfo; hdr: 'sdr' | 'hdr10' | 'dv' };
  try {
    const { sps, pps, vps } = head.unit;
    if (!sps || pps.length === 0 || (hevc && !vps)) {
      throw new Error(`Episode ${plan.index}: its first video frame carries no ${hevc ? 'VPS, ' : ''}SPS and PPS`);
    }
    made = hevc ? hevcTrack(head.unit, video) : { track: avcTrack(head.unit, video), hdr: 'sdr' };
    // Dual layer is profile 7; RPUs in the base layer alone, a single-layer stream, profile 8.
    const profile = layered ? 7 : hevc && hasRpu(head.unit.data) ? 8 : null;
    if (profile !== null) {
      const { width, height } = made.track;
      const transfer = made.track.colour?.transferCharacteristics;
      const dvcC = dolbyVisionConfig({ profile, width, height, fpsNum: video.fpsNum, fpsDen: video.fpsDen, el: profile === 7, ...(transfer === undefined ? {} : { transfer }) });
      made = { track: { ...made.track, blockAdditionMappings: [{ idType: DVCC_ID_TYPE, extraData: dvcC }] }, hdr: 'dv' };
    }
  } catch (err) {
    await source.return(undefined);
    throw err;
  }

  async function* packets(): AsyncGenerator<MkvVideoPacket> {
    let index = 0;
    const toPacket = ({ unit, frame }: { unit: VideoUnit; frame: number }): MkvVideoPacket => ({
      index: index++,
      data: sample(unit.data),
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
  return { track: made.track, packets: iterator, hdr: made.hdr };
}

/**
 * What a release name reads of an episode's video (`VideoPicture`): its coding type, and for HEVC the `hdr` and
 * colour transfer `copyVideo` finds in its first unit, read the same way (a cut that is not on a key frame, or a first
 * unit with no parameter sets, rejects as there); the clip is closed again before it resolves. H.264 is named the same
 * whatever its picture, so nothing is read for it. With `bytes`, only the bytes it gives each clip are read (`openClip`).
 */
export async function readVideoPicture(plan: EpisodePlan, firstFrameUs: number, bytes?: ClipBytes): Promise<VideoPicture> {
  if (plan.video.codingType !== HEVC_CODING_TYPE) return { codingType: plan.video.codingType, hdr: 'sdr' };
  const { track, packets, hdr } = await copyVideo(plan, firstFrameUs, bytes);
  // The packets are their own iterator: returning them closes the clip.
  await packets[Symbol.asyncIterator]().return?.(undefined);
  return { codingType: plan.video.codingType, hdr, transfer: track.colour?.transferCharacteristics };
}
