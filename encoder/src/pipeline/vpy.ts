// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { EpisodePlan } from '../plan/episodes';

// The encoder never decodes video or audio itself. It writes a small VapourSynth script (.vpy,
// Python) per stream and runs `vspipe` on it; the script opens each clip with the BestSource
// plugin, cuts the planned range and joins the cuts. BestSource decodes frame-accurately by
// indexing the file first (see its README, https://github.com/vapoursynth/bestsource).

/** Options shared by the video and audio script builders. */
export interface VpyOptions {
  /** Directory for BestSource's index files; created by BestSource, not by the encoder. Must not contain a single quote. */
  cacheDir: string;
}

/** Python raw strings cannot hold a single quote or end in a backslash-quote; refuse rather than escape. */
function rawPath(p: string): string {
  if (p.includes("'")) throw new Error(`Path cannot be embedded in a VapourSynth script (contains a single quote): ${p}`);
  return `r'${p}'`;
}

/** Text for a single-quoted Python string literal. */
function pyText(s: string): string {
  return s.replace(/[\\']/g, (ch) => `\\${ch}`);
}

/** BestSource treats cachepath as a filename prefix (index = `<prefix>.<track>.bsindex`), so each clip gets its own. */
function cachePrefix(cacheDir: string, m2tsPath: string): string {
  const hash = createHash('sha1').update(path.resolve(m2tsPath)).digest('hex').slice(0, 12);
  return rawPath(`${cacheDir}/${hash}`);
}

const HEADER = ['import vapoursynth as vs', 'core = vs.core', 'parts = []'];
const JOIN = ['clip = parts[0]', 'for p in parts[1:]:', '    clip = clip + p'];

/**
 * The VapourSynth script that outputs an episode's video: for each segment, BestSource's
 * `VideoSource` on the clip, a frame slice, all joined, then converted to 10-bit 4:2:0
 * (`vs.YUV420P10`) for SVT-AV1. `cachemode=4` has BestSource keep its index under `cachepath`
 * and reuse it on later runs, and `cachepath` is a file prefix, so each clip gets its own prefix.
 * The script raises at run time when a clip has fewer frames than planned, because VapourSynth
 * clamps slices silently and a short clip would shorten the episode. Throws when a path cannot
 * be embedded in a Python raw string.
 */
export function buildVideoScript(plan: EpisodePlan, opts: VpyOptions): string {
  return [...videoSourceLines(plan, opts), 'clip = core.resize.Point(clip, format=vs.YUV420P10)', 'clip.set_output(0)', ''].join('\n');
}

/**
 * The lines of a video script up to the joined episode in `clip`, at the source's own format: each segment's clip
 * through BestSource, its frame slice (raising when the clip is shorter than planned), all joined. `buildVideoScript`
 * and the remux's fingerprint script both start with these, so both see the same frames. Throws when a path cannot be
 * embedded in a Python raw string.
 */
export function videoSourceLines(plan: EpisodePlan, opts: VpyOptions): string[] {
  rawPath(opts.cacheDir);
  const lines = [...HEADER];
  for (const seg of plan.segments) {
    const [start, end] = seg.videoFrames;
    lines.push(`c = core.bs.VideoSource(${rawPath(seg.item.m2tsPath)}, cachepath=${cachePrefix(opts.cacheDir, seg.item.m2tsPath)}, cachemode=4)`);
    // VapourSynth slices clamp silently; a clip shorter than planned would shorten the episode and shift chapters.
    lines.push(`if c.num_frames < ${end}: raise RuntimeError('${pyText(seg.item.clipId)}: expected at least ${end} frames, got %d' % c.num_frames)`);
    lines.push(`parts.append(c[${start}:${end}])`);
  }
  lines.push(...JOIN);
  return lines;
}

/**
 * The VapourSynth script that outputs one planned audio stream of an episode, the `trackIndex`-th (0-based) of the
 * streams given to `planEpisodes`: for each segment, BestSource's `AudioSource` on the clip with that stream's track
 * number in the clip (`audioTracks[trackIndex].bsTrack`, which can differ from clip to clip), the segment's sample
 * slice for it, all joined. The output stays in the source's sample format and rate. Throws when a segment has no
 * planned stream at `trackIndex` or a path cannot be embedded in a Python raw string.
 */
export function buildAudioScript(plan: EpisodePlan, opts: VpyOptions, trackIndex: number): string {
  rawPath(opts.cacheDir);
  const lines = [...HEADER];
  for (const seg of plan.segments) {
    const track = seg.audioTracks[trackIndex];
    if (!track) throw new Error(`Episode ${plan.index}: clip ${seg.item.clipId} has no planned audio stream ${trackIndex + 1}`);
    const [start, end] = track.samples;
    // adjustdelay=-1 makes BestSource pad or trim the audio so sample 0 coincides with the file's first
    // video frame; the planner counts samples from the video's first PTS to match, so the MKV needs no
    // audio offset. track=-n picks the n-th audio stream libavformat finds, which follows the clip's PMT;
    // the planner maps the stream's PID to that n through the PMT, clip by clip.
    lines.push(`c = core.bs.AudioSource(${rawPath(seg.item.m2tsPath)}, track=-${track.bsTrack}, adjustdelay=-1, cachepath=${cachePrefix(opts.cacheDir, seg.item.m2tsPath)}, cachemode=4)`);
    // Audio that started before the video was trimmed at the front, so it can end a little short of the
    // video; pad with silence rather than let the slice clamp and drift.
    lines.push(`if c.num_samples < ${end}: c = c + core.std.BlankAudio(clip=c, length=${end} - c.num_samples)`);
    lines.push(`parts.append(c[${start}:${end}])`);
  }
  lines.push(...JOIN, 'clip.set_output(0)', '');
  return lines.join('\n');
}

/**
 * The VapourSynth script whose audio subtitle alignment listens to: the episode's first planned audio
 * stream (the playlist's first STN audio stream, as the helper plans it) exactly as `buildAudioScript`
 * cuts, joins and pads it for the encode, so a subtitle timed against it is timed against the encoded
 * file. Nothing is converted in VapourSynth (it has no audio resampler); the
 * caller downmixes and decimates the WAV itself. A function of its own so the encode's script can
 * gain a conversion later without changing what alignment hears. Throws as `buildAudioScript` does.
 */
export function buildSpeechAudioScript(plan: EpisodePlan, opts: VpyOptions): string {
  return buildAudioScript(plan, opts, 0);
}
