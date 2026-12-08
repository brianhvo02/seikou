// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Remuxing an episode: the disc's H.264 video and its AC-3, E-AC-3 and DTS audio copied, its LPCM encoded to FLAC,
 * muxed into one MKV through `muxPlan`; and the release names of a run's episodes, settled before the first is written.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MkvAudioTrack, TrackLabel } from '@seikou/matroska';
import type { EncodeEvent } from '../encode';
import { pidHex } from '../disc/pmt';
import { readOggFlac, withStreamInfoTotals, type OggFlacStream } from '../mux/ogg-flac';
import { abortError, closePackets, muxPlan, type PlanMuxOptions } from '../mux/plan-mux';
import { flacChain, type FlacChain, type RemuxToolPaths } from '../pipeline/chain';
import { buildAudioScript } from '../pipeline/vpy';
import type { SelectedAudio } from '../plan/audio-streams';
import { EXTRA_LABEL, type EpisodeInfo } from '../plan/episode-info';
import type { EpisodeChapter, EpisodePlan } from '../plan/episodes';
import type { VideoProbe } from '../disc/probe';
import { COPIED_AUDIO, copyAudio, readAudioLayout } from './audio-copy';
import { checkReleasePart, releasePaths, releaseTokens, RemuxNameError, type FirstAudio, type ReleaseTokens } from './release';
import { copyVideo } from './video-copy';

/** CLPI stream coding type of H.264 video, the one video a remux copies. */
const H264 = 0x1b;
/** CLPI stream coding type of LPCM audio, which a remux encodes to FLAC. */
const LPCM = 0x80;

const VIDEO_NAMES: Readonly<Record<number, string>> = { 0x02: 'MPEG-2', 0x24: 'HEVC', 0xea: 'VC-1' };
const AUDIO_NAMES: Readonly<Record<number, string>> = { 0x83: 'Dolby TrueHD', 0x85: 'DTS-HD', 0x86: 'DTS-HD' };

/** The video track's name in a remux with no saved record. */
export const REMUX_VIDEO_NAME = 'Video';

/** A stream a remux can't write yet; the command line reports it as refused input (exit 2). */
export class RemuxUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemuxUnsupportedError';
  }
}

/**
 * Throws `RemuxUnsupportedError` when `plan`'s video is not H.264 (`Remux doesn't support HEVC video yet.`) or one of
 * `audio` is neither LPCM nor a coding type `COPIED_AUDIO` holds (`Remux doesn't copy Dolby TrueHD audio yet (stream
 * PID 0x1102).`). It reads nothing, so it runs before anything is written.
 */
export function checkRemuxable(plan: Pick<RemuxShape, 'video'>, audio: readonly Pick<SelectedAudio, 'pid' | 'codingType'>[]): void {
  const video = plan.video.codingType;
  if (video !== H264) {
    throw new RemuxUnsupportedError(`Remux doesn't support ${VIDEO_NAMES[video] ?? `coding type 0x${video.toString(16)}`} video yet.`);
  }
  for (const a of audio) {
    if (a.codingType === LPCM || COPIED_AUDIO.has(a.codingType)) continue;
    const name = AUDIO_NAMES[a.codingType] ?? `coding type 0x${a.codingType.toString(16)}`;
    throw new RemuxUnsupportedError(`Remux doesn't copy ${name} audio yet (stream PID ${pidHex(a.pid)}).`);
  }
}

/** One plan to remux into one MKV, as `remuxPlan` takes it: `muxPlan`'s options, the remux's tools and where the plan starts. */
export interface PlanRemuxOptions extends PlanMuxOptions {
  tools: RemuxToolPaths;
  /** The playlist time of the plan's first frame in microseconds (`firstFramePlaylistUs`), which a refused cut names. */
  firstFramePlaylistUs: number;
}

/**
 * Remuxes one plan into one MKV through `muxPlan`: the video copied by `copyVideo`, each of `o.audio` that is LPCM
 * decoded by the audio script and encoded by `flacChain` (an `A_FLAC` track at the stream's own bit depth, its
 * STREAMINFO's total samples and MD5 set once its frames are written), and each
 * AC-3, DTS or E-AC-3 stream copied by `copyAudio` (its Channels the count its own headers give), in `o.audio`'s order. `checkRemuxable` runs first, and the video's
 * first segment is read before any tool starts, so a refused stream or a cut that is not on a key frame
 * (`RemuxCutError`) throws with nothing running and no partial file. Without a record the video track is named
 * `REMUX_VIDEO_NAME` (`Video`) unless `o.defaultVideoName` says otherwise; with one it takes the record's name, as an encode does. Otherwise as `muxPlan`: written as
 * `<outPath>.partial` and renamed when complete, the chain's own error when one fails, an `AbortError` on abort.
 */
export async function remuxPlan(o: PlanRemuxOptions, onEvent: (e: EncodeEvent) => void): Promise<void> {
  const { plan, audio, cacheDir } = o;
  checkRemuxable(plan, audio);
  await muxPlan(
    { ...o, defaultVideoName: o.defaultVideoName ?? REMUX_VIDEO_NAME },
    async (tmp) => {
      const scripts = audio.map((a, i) => (a.codingType === LPCM ? join(tmp, `audio-${i + 1}.vpy`) : null));
      for (const [i, script] of scripts.entries()) if (script !== null) await writeFile(script, buildAudioScript(plan, { cacheDir }, i));
      if (o.signal?.aborted === true) throw abortError();
      // The copies are checked first: each reads its layout and closes its clip, while the video holds its first clip open from here on.
      const copies = await Promise.all(audio.map((a, i) => (a.codingType === LPCM ? null : copyAudio(plan, i, a.codingType))));
      // Read before any tool starts: a segment that does not start on a key frame refuses the episode with nothing running.
      const video = await copyVideo(plan, o.firstFramePlaylistUs);
      // From here the video holds its first clip open: a failure before `muxPlan` has the packets closes them here.
      let chains: (FlacChain | null)[];
      try {
        // One chain per LPCM stream, started together; the readers attach in `tracks` before any await.
        chains = scripts.map((script, i) => (script === null ? null : flacChain(o.tools, script, audio[i]!)));
      } catch (err) {
        await closePackets(video.packets);
        throw err;
      }
      return {
        chains: chains.filter((c): c is FlacChain => c !== null),
        tracks: async () => {
          const flacs = await Promise.all(chains.map((c) => (c === null ? null : readOggFlac(c.stream)))).catch(async (err: unknown) => {
            await closePackets(video.packets);
            throw err;
          });
          const tracks = audio.map((a, i): Omit<MkvAudioTrack, keyof TrackLabel> => {
            const flac = flacs[i];
            if (flac) {
              const finalCodecPrivate = streamInfoTotals(flac, chains[i]!);
              return { codecId: 'A_FLAC', channels: flac.channels, sampleRate: flac.sampleRate, bitDepth: flac.bitDepth, codecPrivate: flac.codecPrivate, finalCodecPrivate, packets: flac.packets };
            }
            const copy = copies[i]!;
            return { codecId: copy.codecId, channels: copy.channels, sampleRate: a.sampleRate, packets: copy.packets };
          });
          return { video: video.track, videoPackets: video.packets, audio: tracks };
        },
      };
    },
    onEvent,
  );
}

/**
 * The FLAC track's CodecPrivate with STREAMINFO's total samples and MD5 set, once its frames are read and its chain has
 * finished: the samples flac encoded, which must be as many as the WAV's (`chain.pcm`), and the WAV's MD5 when its
 * samples are the FLAC's (integers of the same bits per sample), else an MD5 of 0 (unknown), as STREAMINFO allows.
 * Rejects when the counts differ, and with the chain's error when it fails: a flac that dies after a whole Ogg page
 * ends its output cleanly but leaves the WAV unread, so `pcm` would never settle and the writer would wait forever.
 */
function streamInfoTotals(flac: OggFlacStream, chain: FlacChain): Promise<Uint8Array> {
  // `done` settles once flac's output has ended and both tools have exited, which follows the last frame read.
  const final = Promise.all([flac.totalSamples, chain.pcm, chain.done]).then(([samples, wav]) => {
    if (samples !== wav.frames) throw new Error(`flac encoded ${samples} samples of the ${wav.frames} it was given`);
    const same = !wav.float && wav.bitsPerSample === flac.bitDepth;
    return withStreamInfoTotals(flac.codecPrivate, samples, same ? wav.md5 : new Uint8Array(16));
  });
  // Awaited by the writer only once every frame is written; a mux that fails before then never asks.
  final.catch(() => undefined);
  return final;
}

/** What naming and checking an episode's remux reads of its plan, all of it from the playlist and its CLPIs. */
export interface RemuxShape {
  /** The episode's number in the run's list. */
  index: number;
  /** Its chapters; only the first one's playlist chapter is read. */
  chapters: readonly Pick<EpisodeChapter, 'playlistChapter'>[];
  video: Pick<VideoProbe, 'codingType' | 'height' | 'interlaced'>;
}

/** What `releaseFiles` names: a run's episodes as planned, each with its chosen audio. */
export interface RemuxEpisode {
  plan: EpisodePlan;
  audio: readonly SelectedAudio[];
}

/** What `checkReleaseNames` checks: a run's episodes as their playlist describes them, each with its chosen audio. */
export interface RemuxEpisodeShape {
  plan: RemuxShape;
  audio: readonly Pick<SelectedAudio, 'pid' | 'codingType'>[];
}

/** What naming a run's episodes takes besides the episodes. */
interface ReleaseNaming {
  outDir: string;
  base: string;
  tail: string;
  extras: Readonly<Record<number, string>>;
  info: EpisodeInfo | null;
}

/**
 * The file each of `episodes` is remuxed to, by episode number in the list, all settled before anything is written:
 * every episode is checked with `checkRemuxable`, `base` and `tail` with `checkReleasePart`, and each extra's label
 * with `checkReleasePart` and the Episodes page's label rule. An episode is an extra when `extras` (by episode number
 * in the list) or `info.extras` (by its first playlist chapter) gives it a label; otherwise its number is the one
 * `info.titles` gives its first playlist chapter, and an episode with none is refused (`RemuxNameError`). Every file
 * goes into one release folder, named from the tokens of the run's first episode that is not an extra (else its
 * first episode); see `releasePaths`. Two episodes named the same file are refused. `{audio}`'s layout is read from
 * each episode's first audio stream (`readAudioLayout`), so the clips it starts in must be readable.
 */
export async function releaseFiles(o: ReleaseNaming & { episodes: readonly RemuxEpisode[] }): Promise<Map<number, string>> {
  return nameEpisodes(o, async ({ plan, audio }) => {
    const lead = audio[0];
    return lead === undefined ? undefined : { codingType: lead.codingType, layout: await readAudioLayout(plan, 0, lead.codingType) };
  });
}

/** The layout `checkReleaseNames` names every first audio stream with: one for all, since no stream is read yet. */
const UNREAD_LAYOUT = { channels: 0, lfe: 0 };

/**
 * What `releaseFiles` checks, reading no clip: the same refusals (`RemuxUnsupportedError`, `RemuxNameError`), with
 * every first audio stream's layout taken as one and the same, so two episodes are refused as one file when their
 * names would differ only in `{audio}`'s channels. A run over a NAS disc calls it before fetching any clip.
 */
export async function checkReleaseNames(o: ReleaseNaming & { episodes: readonly RemuxEpisodeShape[] }): Promise<void> {
  await nameEpisodes(o, async ({ audio }) => {
    const lead = audio[0];
    return lead === undefined ? undefined : { codingType: lead.codingType, layout: UNREAD_LAYOUT };
  }, false);
}

/** `releaseFiles` with `firstAudio` giving each episode's first audio stream as its name tells it; `layoutsRead` false says in a duplicate's refusal that the layouts are not read yet. */
async function nameEpisodes<E extends RemuxEpisodeShape>(
  o: ReleaseNaming & { episodes: readonly E[] },
  firstAudio: (episode: E) => Promise<FirstAudio | undefined>,
  layoutsRead = true,
): Promise<Map<number, string>> {
  checkReleasePart(o.base, 'release');
  checkReleasePart(o.tail, 'tail');
  const named: { index: number; extra: string | null; tokens: ReleaseTokens }[] = [];
  for (const episode of o.episodes) {
    const { plan, audio } = episode;
    checkRemuxable(plan, audio);
    const first = plan.chapters[0]?.playlistChapter;
    const key = first === undefined ? undefined : String(first);
    const extra = o.extras[plan.index] ?? (key === undefined ? undefined : o.info?.extras?.[key]) ?? null;
    if (extra !== null) {
      checkReleasePart(extra, 'label');
      if (!EXTRA_LABEL.test(extra)) throw new RemuxNameError(`The label "${extra}" of episode ${plan.index} is not 1 to 32 letters, digits, underscores or hyphens.`);
    }
    const number = key === undefined ? null : (o.info?.titles[key]?.episode ?? null);
    named.push({ index: plan.index, extra, tokens: releaseTokens(plan, await firstAudio(episode), number) });
  }
  const head = named.find((n) => n.extra === null) ?? named[0];
  if (head === undefined) return new Map();
  const folderTokens: ReleaseTokens = head.tokens;
  const files = new Map<number, string>();
  const byFile = new Map<string, number>();
  for (const n of named) {
    const { file } = await releasePaths({ outDir: o.outDir, base: o.base, tail: o.tail, tokens: n.tokens, extra: n.extra, folderTokens, episode: n.index });
    const other = byFile.get(file);
    if (other !== undefined) {
      const unread = layoutsRead ? '' : ' (their audio layouts are not read yet, so names that differ only in them count as one)';
      throw new RemuxNameError(`Episodes ${other} and ${n.index} would both be written to ${file}${unread}.`);
    }
    byFile.set(file, n.index);
    files.set(n.index, file);
  }
  return files;
}
