// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Remuxing an episode: the disc's H.264 or HEVC video (with a Dolby Vision enhancement layer in the one track) and its
 * AC-3, E-AC-3, DTS, DTS-HD and TrueHD audio copied, its LPCM
 * encoded to FLAC, muxed into one MKV through `muxPlan`; and the release names of a run's episodes, settled before the
 * first is written.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MkvAudioPacket, MkvAudioTrack, TrackLabel } from '@seikou/matroska';
import type { EncodeEvent } from '../encode';
import { pidHex } from '../disc/pmt';
import { readOggFlac, withStreamInfoTotals, type OggFlacStream } from '../mux/ogg-flac';
import { abortError, closePackets, muxPlan, type PlanMuxOptions } from '../mux/plan-mux';
import { assertPlanFetched } from '../nas/fetch';
import { flacChain, type FlacChain, type RemuxToolPaths } from '../pipeline/chain';
import { buildAudioScript } from '../pipeline/vpy';
import type { SelectedAudio } from '../plan/audio-streams';
import { EXTRA_LABEL, type EpisodeInfo } from '../plan/episode-info';
import type { EpisodeChapter, EpisodePlan, Segment } from '../plan/episodes';
import type { PlaylistItem } from '../disc/playlist';
import type { ClipBytes } from '../disc/clip-range';
import type { VideoProbe } from '../disc/probe';
import { COPIED_AUDIO, copyAudio, readAudioLayout } from './audio-copy';
import { checkReleasePart, releasePaths, type ReleaseFolders, releaseTokens, RemuxNameError, type FirstAudio, type ReleaseTokens, type VideoPicture } from './release';
import { RemuxUnsupportedError } from './cut';
import { copyVideo, readVideoPicture } from './video-copy';
import { shiftAudioPackets, shiftPgsTrack, type SecondTracks } from './second-tracks';

/** CLPI stream coding types of the video a remux copies: H.264 and HEVC. */
const COPIED_VIDEO: ReadonlySet<number> = new Set([0x1b, 0x24]);
/** CLPI stream coding type of LPCM audio, which a remux encodes to FLAC. */
const LPCM = 0x80;

const VIDEO_NAMES: Readonly<Record<number, string>> = { 0x02: 'MPEG-2', 0xea: 'VC-1' };
const AUDIO_NAMES: Readonly<Record<number, string>> = { 0xa1: 'secondary Dolby Digital Plus', 0xa2: 'DTS Express' };

/** The video track's name in a remux with no saved record. */
export const REMUX_VIDEO_NAME = 'Video';

// The refusal lives beside the cut's, so the video copy can throw it without importing this module.
export { RemuxUnsupportedError } from './cut';

/**
 * Throws `RemuxUnsupportedError` when `plan`'s video is neither H.264 nor HEVC (`Remux doesn't support MPEG-2 video
 * yet.`, or VC-1), when some of the play items it plays frames of have a Dolby Vision enhancement layer and others
 * don't (`Remux doesn't support episode 2 yet: some of the episode's play items have a Dolby Vision enhancement layer
 * and others don't.`), when the playlist has a type 10 sub-path or a played item's clip lists PID 0x1015
 * (`PlaylistItem.signalsEnhancementLayer`) but a played item got no layer (`Play item 0 of playlist 00001 has a Dolby
 * Vision enhancement layer the remux can't place.`, rather than writing the episode as HDR10), or when one of `audio` is neither LPCM nor a coding type `COPIED_AUDIO` holds (`Remux doesn't
 * copy DTS Express audio yet (stream PID 0x1101).`). It reads nothing but the plan, which the playlist and its CLPIs
 * give, so it runs before anything is written and, on a NAS disc, before any clip is fetched.
 *
 * A segment counts for the layer check unless its `videoFrames` say it plays no frame. Before planning (the shape
 * `checkRemuxRun` and `encodeEpisodes` build from `episodeItems`, with no `videoFrames`) every play item the
 * episode's span overlaps counts, so an episode that runs less than a frame into an item without a layer is refused
 * there, though its plan would play no frame of that item.
 */
export function checkRemuxable(plan: Pick<RemuxShape, 'index' | 'video' | 'segments'>, audio: readonly Pick<SelectedAudio, 'pid' | 'codingType'>[]): void {
  const video = plan.video.codingType;
  if (!COPIED_VIDEO.has(video)) {
    throw new RemuxUnsupportedError(`Remux doesn't support ${VIDEO_NAMES[video] ?? `coding type 0x${video.toString(16)}`} video yet.`);
  }
  // A segment the plan plays no frame of is not read, so its layer does not count.
  const played = plan.segments.filter((s) => s.videoFrames === undefined || s.videoFrames[1] > s.videoFrames[0]);
  const layered = played.filter((s) => s.enhancementLayer);
  if (layered.length > 0 && layered.length < played.length) {
    throw new RemuxUnsupportedError(`Remux doesn't support episode ${plan.index} yet: some of the episode's play items have a Dolby Vision enhancement layer and others don't.`);
  }
  // A layer the playlist or a clip names but no play item got: written without it, the episode would pass as HDR10.
  if (played.some((s) => s.item?.signalsEnhancementLayer === true)) {
    const missing = played.find((s) => !s.enhancementLayer);
    if (missing !== undefined) {
      const item = missing.item;
      const where = item === undefined ? `A play item of episode ${plan.index}` : `Play item ${item.index}${item.playlistId === undefined ? '' : ` of playlist ${item.playlistId}`}`;
      throw new RemuxUnsupportedError(`${where} has a Dolby Vision enhancement layer the remux can't place.`);
    }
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
  /** A second disc's English tracks, written beside the first disc's (see `remuxPlan`). */
  second?: SecondTracks | undefined;
}

/** One audio stream a remux writes: the plan it is cut from, its index among that plan's audio, its labels, and how far it moves. */
interface RemuxAudio {
  plan: EpisodePlan;
  index: number;
  selected: SelectedAudio;
  /** 0 for the first disc's streams; a second disc's lead and end otherwise. */
  shift: { leadMs: number; endMs: number } | null;
}

/**
 * Remuxes one plan into one MKV through `muxPlan`: the video copied by `copyVideo`, each of `o.audio` that is LPCM
 * decoded by the audio script and encoded by `flacChain` (an `A_FLAC` track at the stream's own bit depth, its
 * STREAMINFO's total samples and MD5 set once its frames are written), and each
 * AC-3, DTS, E-AC-3 or Dolby TrueHD stream copied by `copyAudio` (its Channels the count its own headers give), in `o.audio`'s order. `checkRemuxable` runs first, and the video's
 * first segment is read before any tool starts, so a refused stream or a cut that is not on a key frame
 * (`RemuxCutError`) throws with nothing running and no partial file. Without a record the video track is named
 * `REMUX_VIDEO_NAME` (`Video`) unless `o.defaultVideoName` says otherwise; with one it takes the record's name, as an encode does. Otherwise as `muxPlan`: written as
 * `<outPath>.partial` and renamed when complete, the chain's own error when one fails, an `AbortError` on abort.
 *
 * With `o.second`, its audio streams are cut from its plan the same way (LPCM to FLAC, the rest copied), moved
 * `leadMs` later and, when copied, cut at `endMs` (`shiftAudioPackets`; a FLAC track keeps every frame, so its
 * STREAMINFO's count and MD5 hold), and written after the first of `o.audio` and before the rest
 * (the first disc's original audio, the dub, then its commentaries); its PGS tracks, moved the same way
 * (`shiftPgsTrack`), go before the first of `o.subtitles`' `S_HDMV/PGS` tracks (after the ASS tracks, before the first
 * disc's PGS). Its plan's clips must be fetched as the first's.
 */
export async function remuxPlan(o: PlanRemuxOptions, onEvent: (e: EncodeEvent) => void): Promise<void> {
  const { plan, cacheDir, second } = o;
  checkRemuxable(plan, o.audio);
  if (second !== undefined) {
    checkRemuxable(second.plan, second.audio);
    await assertPlanFetched(second.plan);
  }
  const firsts: RemuxAudio[] = o.audio.map((selected, index) => ({ plan, index, selected, shift: null }));
  // A FLAC track is never cut at the end: its STREAMINFO counts every sample flac encoded, and `planSecond` already
  // ends the stretch with the first episode; a copied stream's whole frames may run past it.
  const seconds: RemuxAudio[] = (second?.audio ?? []).map((selected, index) => ({
    plan: second!.plan,
    index,
    selected,
    shift: { leadMs: second!.leadMs, endMs: selected.codingType === LPCM ? Infinity : second!.endMs },
  }));
  const audio = [...firsts.slice(0, 1), ...seconds, ...firsts.slice(1)];
  const firstPgs = (o.subtitles ?? []).findIndex((t) => t.codecId === 'S_HDMV/PGS');
  const subtitles =
    second === undefined
      ? o.subtitles
      : (() => {
          const own = o.subtitles ?? [];
          const at = firstPgs < 0 ? own.length : firstPgs;
          return [...own.slice(0, at), ...second.pgs.map((t) => shiftPgsTrack(t, second.leadMs, second.endMs)), ...own.slice(at)];
        })();
  await muxPlan(
    { ...o, audio: audio.map((a) => a.selected), subtitles, defaultVideoName: o.defaultVideoName ?? REMUX_VIDEO_NAME },
    async (tmp) => {
      const scripts = audio.map((a, i) => (a.selected.codingType === LPCM ? join(tmp, `audio-${i + 1}.vpy`) : null));
      for (const [i, script] of scripts.entries()) if (script !== null) await writeFile(script, buildAudioScript(audio[i]!.plan, { cacheDir }, audio[i]!.index));
      if (o.signal?.aborted === true) throw abortError();
      // The copies are checked first: each reads its layout and closes its clip, while the video holds its first clip open from here on.
      const copies = await Promise.all(audio.map((a) => (a.selected.codingType === LPCM ? null : copyAudio(a.plan, a.index, a.selected.codingType))));
      // Read before any tool starts: a segment that does not start on a key frame refuses the episode with nothing running.
      const video = await copyVideo(plan, o.firstFramePlaylistUs);
      // From here the video holds its first clip open: a failure before `muxPlan` has the packets closes them here.
      let chains: (FlacChain | null)[];
      try {
        // One chain per LPCM stream, started together; the readers attach in `tracks` before any await.
        chains = scripts.map((script, i) => (script === null ? null : flacChain(o.tools, script, audio[i]!.selected)));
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
            const shifted = (packets: AsyncIterable<MkvAudioPacket>): AsyncIterable<MkvAudioPacket> =>
              a.shift === null ? packets : shiftAudioPackets(packets, a.shift.leadMs, a.shift.endMs);
            if (flac) {
              const finalCodecPrivate = streamInfoTotals(flac, chains[i]!);
              return { codecId: 'A_FLAC', channels: flac.channels, sampleRate: flac.sampleRate, bitDepth: flac.bitDepth, codecPrivate: flac.codecPrivate, finalCodecPrivate, packets: shifted(flac.packets) };
            }
            const copy = copies[i]!;
            return { codecId: copy.codecId, channels: copy.channels, sampleRate: a.selected.sampleRate, packets: shifted(copy.packets) };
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
  /**
   * Its segments, one per play item, in order: each one's Dolby Vision enhancement layer (null or left out when it
   * has none), its play item's number, playlist and whether a layer is named for it (left out where a plan is made
   * by hand) and, once planned, the frames it plays (a segment with none is not read).
   */
  segments: readonly (Pick<Segment, 'enhancementLayer'> & { item?: Pick<PlaylistItem, 'index' | 'playlistId' | 'signalsEnhancementLayer'> } & Partial<Pick<Segment, 'videoFrames'>>)[];
}

/** What `releaseFiles` names: a run's episodes as planned, each with its chosen audio. */
export interface RemuxEpisode {
  plan: EpisodePlan;
  audio: readonly SelectedAudio[];
  /** The playlist time of the plan's first frame in microseconds (`firstFramePlaylistUs`), which a refused cut names. */
  firstFramePlaylistUs: number;
}

/** What `checkReleaseNames` checks: a run's episodes as their playlist describes them, each with its chosen audio. */
export interface RemuxEpisodeShape {
  plan: RemuxShape;
  audio: readonly Pick<SelectedAudio, 'pid' | 'codingType'>[];
}

/** What naming a run's episodes takes besides the episodes. */
interface ReleaseNaming {
  /** The folders the release goes below; every name answered is relative to them. */
  folders: ReleaseFolders;
  base: string;
  tail: string;
  extras: Readonly<Record<number, string>>;
  info: EpisodeInfo | null;
  /** Every episode carries a second disc's dub: `{audio}` starts `Dual-Audio.` (see `releaseTokens`), in the folder and each episode's file but not an extra's, which has no dub. */
  dualAudio?: boolean;
}

/**
 * The file (below the release root) each of `episodes` is remuxed to, by episode number in the list, all settled before anything is written:
 * every episode is checked with `checkRemuxable`, `base` and `tail` with `checkReleasePart`, and each extra's label
 * with `checkReleasePart` and the Episodes page's label rule. An episode is an extra when `extras` (by episode number
 * in the list) or `info.extras` (by its first playlist chapter) gives it a label; otherwise its number is the one
 * `info.titles` gives its first playlist chapter, and an episode with none is refused (`RemuxNameError`). Every file
 * goes into one release folder, named from the tokens of the run's first episode that is not an extra (else its
 * first episode); see `releasePaths`. Two episodes named the same file are refused. `{audio}`'s layout is read from
 * each episode's first audio stream (`readAudioLayout`), and an HEVC episode's `{video}` from its first picture
 * (`readVideoPicture`, which refuses a first segment that does not start on a key frame as the remux would), so the
 * clips it starts in must be readable.
 */
export async function releaseFiles(o: ReleaseNaming & { episodes: readonly RemuxEpisode[] }): Promise<Map<number, string>> {
  const named = await nameEpisodes(o, async (episode) => ({ first: await readFirstAudio(episode), picture: await readVideoPicture(episode.plan, episode.firstFramePlaylistUs) }));
  return new Map([...named].map(([index, n]) => [index, n.file]));
}

/**
 * What an episode's release name reads of its first audio stream: its coding type and layout (`readAudioLayout`), or
 * undefined when the episode has none. With `bytes` only the bytes it gives each clip are read. Its picture is
 * `readVideoPicture`'s.
 */
export async function readFirstAudio({ plan, audio }: Pick<RemuxEpisode, 'plan' | 'audio'>, bytes?: ClipBytes): Promise<FirstAudio | undefined> {
  const lead = audio[0];
  return lead === undefined ? undefined : { codingType: lead.codingType, layout: await readAudioLayout(plan, 0, lead.codingType, bytes) };
}

/** Where `releaseNames` puts one episode, below the release root: its release folder, its file (`<folder>/<file>`), and its extra's label (null for an episode). */
export interface ReleaseName {
  folder: string;
  file: string;
  extra: string | null;
}

/**
 * `releaseFiles` from streams already read: each of `episodes` carries what `readFirstAudio` and `readVideoPicture` gave it (`streams`, a
 * null in it leaving `{audio}` or `{video}` as written), and the answer gives each episode's folder and extra's label
 * beside its file. The same checks and refusals as `releaseFiles`.
 */
export async function releaseNames(
  o: ReleaseNaming & { episodes: readonly (RemuxEpisodeShape & { streams: { first: FirstAudio | undefined | null; picture: VideoPicture | null } })[] },
): Promise<Map<number, ReleaseName>> {
  return nameEpisodes(o, async ({ streams }) => streams);
}

/** The layout `checkReleaseNames` names every first audio stream with: one for all, since no stream is read yet. */
const UNREAD_LAYOUT = { channels: 0, lfe: 0 };

/**
 * What `releaseFiles` checks, reading no clip: the same refusals (`RemuxUnsupportedError`, `RemuxNameError`), with
 * every first audio stream's layout taken as one and the same, and every HEVC picture as SDR, so two episodes are
 * refused as one file when their names would differ only in `{audio}`'s channels or `{video}`'s HDR. A run over a NAS
 * disc calls it before fetching any clip, and a local run before reading one.
 */
export async function checkReleaseNames(o: ReleaseNaming & { episodes: readonly RemuxEpisodeShape[] }): Promise<void> {
  await nameEpisodes(o, async ({ plan, audio }) => {
    const lead = audio[0];
    return { first: lead === undefined ? undefined : { codingType: lead.codingType, layout: UNREAD_LAYOUT }, picture: { codingType: plan.video.codingType, hdr: 'sdr' } };
  }, false);
}

/**
 * `releaseFiles` with `read` giving each episode's first audio stream and its picture as its name tells them;
 * `streamsRead` false says in a duplicate's refusal that the layouts and pictures are not read yet.
 */
async function nameEpisodes<E extends RemuxEpisodeShape>(
  o: ReleaseNaming & { episodes: readonly E[] },
  read: (episode: E) => Promise<{ first: FirstAudio | undefined | null; picture: VideoPicture | null }>,
  streamsRead = true,
): Promise<Map<number, ReleaseName>> {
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
    const { first: lead, picture } = await read(episode);
    named.push({ index: plan.index, extra, tokens: releaseTokens(plan, lead, number, picture, { dualAudio: o.dualAudio === true && extra === null }) });
  }
  const head = named.find((n) => n.extra === null) ?? named[0];
  if (head === undefined) return new Map();
  const folderTokens: ReleaseTokens = head.tokens;
  const files = new Map<number, ReleaseName>();
  const byFile = new Map<string, number>();
  for (const n of named) {
    const { folder, file } = await releasePaths({ folders: o.folders, base: o.base, tail: o.tail, tokens: n.tokens, extra: n.extra, folderTokens, episode: n.index });
    const other = byFile.get(file);
    if (other !== undefined) {
      const unread = streamsRead ? '' : ' (their audio layouts and HDR are not read yet, so names that differ only in them count as one)';
      throw new RemuxNameError(`Episodes ${other} and ${n.index} would both be written to ${file}${unread}.`);
    }
    byFile.set(file, n.index);
    files.set(n.index, { folder, file, extra: n.extra });
  }
  return files;
}
