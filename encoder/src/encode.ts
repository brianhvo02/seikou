// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { episodePgsTracks } from './disc/pgs';
import { loadPlaylist, type Playlist } from './disc/playlist';
import { readPlaylistPmts } from './disc/pmt';
import { clipVideo, probeClip, type ClipProbe } from './disc/probe';
import { abortError, muxPlan, type PlanMuxOptions } from './mux/plan-mux';
import { localReleaseFolders, nasReleaseFolders, type ReleaseFolders } from './remux/release';
import { checkReleaseNames, checkRemuxable, releaseFiles, remuxPlan, type RemuxEpisode, type RemuxEpisodeShape } from './remux/remux';
import type { ClipBytes } from './disc/clip-range';
import { assertPlanFetched } from './nas/fetch';
import type { NasClient } from './nas/client';
import { NasUploadFailed } from './nas/nas-episodes';
import { checkNoRemuxReplaced, checkRemuxBase, checkRemuxFolder, checkRemuxNames } from './nas/remux-folder';
import { abandonUpload, uploadFile, type UploadState } from './nas/upload';
import { packageEpisode } from './package/package';
import { readIvf } from './mux/ivf';
import { readOggOpus } from './mux/ogg';
import { audioChain, videoChain, type Chain, type RemuxToolPaths, type ToolPaths } from './pipeline/chain';
import { buildAudioScript, buildVideoScript } from './pipeline/vpy';
import { loadEncodeRecord, NoAudioChosenError } from './subs/encode-record';
import { episodeSubtitleTracks, recordFontLoader } from './subs/episode-subtitles';
import { selectAudio, type SelectedAudio } from './plan/audio-streams';
import { episodeItems, EpisodeSpecError, firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, type EpisodePlan, type EpisodeSpec } from './plan/episodes';
import { chapterName, EpisodeInfoStore, type EpisodeInfo } from './plan/episode-info';
import { discKeyOfFolder } from './disc/disc-key';
import { episodeTags } from './mux/episode-tags';
import type { SubtitleRecord } from './subs/record';
import { DiscLabelStore } from './plan/disc-label';
import { prepareSecondTracks, secondCandidatesOf, secondDiscsOf, type PairedEpisode, type SecondDisc, type SecondDiscOptions } from './remux/second-tracks';
import type { SecondSource } from './second/pairing';
import { labelFirstDisc, unlabelFirstDisc } from './remux/track-names';

/** Everything `encodeEpisodes` needs. */
export interface EncodeOptions {
  /** The decrypted disc folder, or its BDMV folder. */
  discDir: string;
  /** Five-digit playlist id, for example `00000`. */
  playlistId: string;
  /** Chapter ranges, one episode each, in the syntax `parseEpisodeSpec` takes (`1-3,4-6`). */
  episodes: string;
  /** Created if missing. Existing files of the same name are overwritten. */
  outDir: string;
  /** Every `{n}` is replaced by the episode index zero-padded to 2 (see `episodeName`). Default 'episode-{n}'. */
  namePattern: string;
  /** SVT-AV1 constant rate factor; lower is higher quality and larger. */
  crf: number;
  /** SVT-AV1 preset; lower is slower and more efficient. */
  preset: number;
  /** SVT-AV1 film-grain synthesis level (`--film-grain`), 0 to 50; the command line uses 4. */
  filmGrain: number;
  /** Appended last to SVT-AV1's arguments, so they override the defaults. */
  extraSvtArgs: string[];
  /** Opus bitrate in kb/s; by default 160 for stereo or less and 320 above. */
  opusBitrate?: number;
  /** Where BestSource keeps its index files; created if missing and reused between runs. */
  cacheDir: string;
  /** The encode's tools (`findTools()`), or with `remux` the remux's (`findTools(env, { remux: true })`). */
  tools: ToolPaths | RemuxToolPaths;
  /**
   * Remux instead of encode: the disc's streams are copied (LPCM encoded to FLAC) into a release folder named from
   * `base` (`Lantern.Road.S01`) and `tail` (`{res}.BluRay.Remux.{audio}.{video}-grp`), see `releaseFiles`. `extras`
   * maps an episode's number in the list to its extra's label, over the Episodes page's labels. `crf`, `preset`,
   * `filmGrain`, `extraSvtArgs`, `opusBitrate`, `namePattern` and `webDir` are then ignored. With `nas`, the release
   * goes to the NAS's remux folder instead (see `encodeEpisodes`), `outDir` being where each episode is staged.
   * `folders`, when given, are the release folders the names are settled against instead of `nas`'s or `outDir`'s
   * (the app's job runner, which stages under `outDir` and uploads itself, passes the NAS's).
   */
  remux?: { base: string; tail: string; extras: Readonly<Record<number, string>>; nas?: RemuxToNas; folders?: ReleaseFolders };
  /**
   * With `remux`, where each episode's second disc (its English dub and PGS) comes from: null pairs none; left out,
   * the candidates `secondDiscsOf` finds in `dataDir` are paired, and only discs `folderOf` (or `named`) opens can be.
   */
  second?: SecondDiscOptions | null;
  /** Written to the MKV's Info element as the segment title when the record names none for the episode. */
  title?: string;
  /** The app data directory, where the helper's saved subtitle records and fetched files live. */
  dataDir: string;
  /** Ignore the helper's saved record and encode without its subtitle choices. */
  noSubtitles: boolean;
  /**
   * The record to follow, already loaded and checked by `loadEncodeRecord`: a caller that loaded it passes it so the
   * encode uses exactly what it checked, and `null` means no record. When left out, `encodeEpisodes` loads it itself
   * (honouring `noSubtitles`).
   */
  record?: SubtitleRecord | null;
  /** Chapter names and episode titles; when left out, `encodeEpisodes` reads them from `<dataDir>/chapters/…`. `null` writes none. */
  episodeInfo?: EpisodeInfo | null;
  /** Leave the disc's PG subtitle streams out of the MKV. */
  noPgs: boolean;
  /**
   * When set, each episode is packaged for the web player (`packageEpisode`) into `<webDir>/<name>/`
   * as soon as its MKV is complete. A packaging failure stops the run with the MKV kept and no
   * partial directory left.
   */
  webDir?: string;
  /** Aborts the encode: every tool of every running chain is stopped and has exited, the partial file is removed, and `encodeEpisodes` then rejects with an `AbortError`. A signal that is already aborted rejects before anything starts. */
  signal?: AbortSignal;
  /** 1-based episode numbers, as the episode list numbers them, to encode; the others are skipped. Output names still follow the full list's numbering. All episodes when left out. */
  onlyEpisodes?: readonly number[];
  /** Cut only each episode's first audio stream (a test sample's choice). */
  onlyFirstAudio?: boolean;
  /** The clock, in milliseconds, that paces `progress` events. Default `Date.now`. */
  now?: () => number;
}

/**
 * Where a remux goes on the NAS: `client`'s remux folder, a file already there replaced only with `replace`. `sleep`
 * and `chunkBytes` are the uploader's (`UploadOptions`), for tests.
 */
export interface RemuxToNas {
  client: NasClient;
  replace: boolean;
  sleep?: (ms: number) => Promise<void>;
  chunkBytes?: number;
}

/** The release folders a remux run names its files against: its `folders`, else the NAS's with `nas`, else those under `outDir`. */
function remuxFoldersOf(o: Pick<EncodeOptions, 'outDir' | 'remux'>): ReleaseFolders {
  if (o.remux?.folders !== undefined) return o.remux.folders;
  return o.remux?.nas === undefined ? localReleaseFolders(o.outDir) : nasReleaseFolders(o.remux.nas.client);
}

/** Removes the empty folders from `from` up to, but not including, `root`. */
async function removeEmptyBelow(from: string, root: string): Promise<void> {
  const stop = resolve(root);
  for (let dir = resolve(from); dir !== stop && dirname(dir) !== dir; dir = dirname(dir)) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
  }
}

/** Progress notification passed to the callback of `encodeEpisodes`. */
export interface EncodeEvent {
  kind: 'episode-start' | 'episode-done' | 'log' | 'progress' | 'packaged' | 'package-failed' | 'second-lined-up' | 'uploaded';
  /** 1-based episode number. */
  episode: number;
  /** For `package-failed`, the error's message. */
  message: string;
  /** The episode's output file, for `episode-start` and `episode-done`; the package directory for `packaged`; the filed `<folder>/<file>` in the NAS's remux folder for `uploaded`. */
  path?: string;
  /** For `progress`: video frames written so far. At most one event a second per episode, and a last one with `framesDone` equal to `frames` when the episode is complete. */
  framesDone?: number;
  /** For `progress`: the episode's video frames in all. */
  frames?: number;
  /** For `second-lined-up`: where the second disc's episode sits against the first's, in milliseconds (negative when it starts later). */
  offsetMs?: number;
  /** For `second-lined-up`: how much of the second disc's episode's start is left out (logo cards), in milliseconds. */
  trimmedStartMs?: number;
  /** For `second-lined-up`: how far into the episode the second disc's tracks start, in milliseconds. */
  leadMs?: number;
}

/**
 * SVT-AV1 command-line arguments for one encode: the quality knobs from `o`, the encoder's
 * defaults for anime, and `o.extraSvtArgs` last. Colour is tagged as BT.709 limited range
 * (primaries, transfer and matrix 1, range 0) because Blu-ray video is, and `--keyint -2` lets
 * SVT-AV1 pick the key-frame interval (about five seconds).
 */
export function svtArgs(o: Pick<EncodeOptions, 'crf' | 'preset' | 'filmGrain' | 'extraSvtArgs'>): string[] {
  return [
    '--preset', String(o.preset),
    '--crf', String(o.crf),
    '--enable-variance-boost', '1',
    '--tf-strength', '1',
    '--film-grain', String(o.filmGrain),
    // From JET's base list for anime. Sharpness 1 raises the deblocking filter's sharpness, which the
    // JET guide reports as a conservative gain in efficiency and perceived quality. Luma bias 25 gives
    // dark frames more bits, since SVT-AV1 underspends on them; it is unsuited to PQ (HDR10) sources,
    // which this encoder does not take.
    '--sharpness', '1',
    '--luminance-qp-bias', '25',
    // Quantisation matrices with a lower floor: both JET and Codec Wiki recommend them for efficiency.
    '--enable-qm', '1',
    '--qm-min', '0',
    '--tile-columns', '1',
    '--keyint', '-2',
    '--color-primaries', '1',
    '--transfer-characteristics', '1',
    '--matrix-coefficients', '1',
    '--color-range', '0',
    '--progress', '0',
    ...o.extraSvtArgs,
  ];
}

/**
 * opusenc arguments: bitrate in kb/s (the default depends on the channel count) and
 * `--ignorelength`, which makes opusenc read a WAV stream of unknown length from a pipe.
 */
export function opusArgs(channels: number, bitrate?: number): string[] {
  return ['--bitrate', String(bitrate ?? (channels <= 2 ? 160 : 320)), '--ignorelength'];
}

/** An episode's output name without its extension: every `{n}` in `pattern` becomes `index` zero-padded to two digits. */
export function episodeName(pattern: string, index: number): string {
  return pattern.replaceAll('{n}', String(index).padStart(2, '0'));
}

/**
 * Removes `from` and each folder above it up to and including `upTo` while they are empty; the first that is not
 * empty, or cannot be removed, ends it.
 */
async function removeEmptyFolders(from: string, upTo: string): Promise<void> {
  const stop = resolve(upTo);
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    if (dir === stop || dirname(dir) === dir) return;
  }
}

/** `tools` as an encode's, or an error when they are a remux's. */
function encodeToolsOf(tools: ToolPaths | RemuxToolPaths): ToolPaths {
  if ('svt' in tools) return tools;
  throw new Error('An encode needs the encoding tools (vspipe, SvtAv1EncApp and opusenc)');
}

/** `tools` as a remux's, or an error when they are an encode's. */
function remuxToolsOf(tools: ToolPaths | RemuxToolPaths): RemuxToolPaths {
  if ('flac' in tools) return tools;
  throw new Error('A remux needs the remux tools (vspipe and flac)');
}

/** One stretch of a playlist to encode into one MKV, as `encodePlan` takes it: `muxPlan`'s options with the SVT-AV1, Opus and tool settings. */
export interface PlanEncodeOptions extends PlanMuxOptions, Pick<EncodeOptions, 'crf' | 'preset' | 'filmGrain' | 'extraSvtArgs' | 'opusBitrate'> {
  tools: ToolPaths;
}

/**
 * Encodes one plan into one MKV: the video through SVT-AV1 and each of `o.audio` through opusenc, each stream its own
 * chain of tools joined by pipes, muxed as they arrive, with only small scripts written to a temporary folder. The
 * file is written to `<outPath>.partial` and renamed to `outPath` once complete, so an earlier file of that name
 * survives a failure. `progress` events count the video packets written, at most once a second, and a closing one at
 * 100% follows the rename. When any chain fails the others are stopped, every tool has exited and the partial file is
 * removed before the error is thrown: the chain's own (`ChainError`, `WavGuardError`) when there is one, since a
 * downstream parse error is usually its symptom. `o.signal` aborts the same way and rejects with an `AbortError`. On a
 * NAS disc's mirror every clip of the plan must have been fetched whole, else it throws (`assertPlanFetched`) before
 * any tool starts.
 */
export async function encodePlan(o: PlanEncodeOptions, onEvent: (e: EncodeEvent) => void): Promise<void> {
  const { plan, audio, cacheDir } = o;
  await muxPlan(
    o,
    async (tmp) => {
      const videoScript = join(tmp, 'video.vpy');
      await writeFile(videoScript, buildVideoScript(plan, { cacheDir }));
      const audioScripts = audio.map((_, i) => join(tmp, `audio-${i + 1}.vpy`));
      for (const [i, script] of audioScripts.entries()) await writeFile(script, buildAudioScript(plan, { cacheDir }, i));

      // The signal is checked again here, after every await that can let it arrive and before any tool starts.
      if (o.signal?.aborted === true) throw abortError();

      // Every chain starts before any reader awaits, and each audio stream has its own: the writer pulls
      // the tracks in timestamp order, and one producer feeding several pipes would stall on whichever
      // pipe the writer is not reading.
      const chains: Chain[] = [];
      let video: Chain;
      let audioChains: Chain[];
      try {
        video = videoChain(o.tools, videoScript, svtArgs(o));
        chains.push(video);
        audioChains = audio.map((a, i) => {
          const chain = audioChain(o.tools, audioScripts[i]!, opusArgs(a.channels, o.opusBitrate), a);
          chains.push(chain);
          return chain;
        });
      } catch (err) {
        // A chain that could not be made leaves none of those made before it running.
        for (const c of chains) c.abort(err instanceof Error ? err : new Error(String(err)));
        await Promise.all(chains.map((c) => c.exited));
        throw err;
      }
      return {
        chains,
        tracks: async () => {
          // Every reader must attach before any await: Node discards the unread stdout of a child that
          // exits while nobody is reading, which would lose a short audio stream while video starts up.
          const [ivf, ...oggs] = await Promise.all([readIvf(video.stream), ...audioChains.map((c) => readOggOpus(c.stream))]);
          const seq = await ivf.sequenceHeader;
          return {
            video: { width: plan.video.width, height: plan.video.height, fpsNum: plan.video.fpsNum, fpsDen: plan.video.fpsDen, codecPrivate: seq.av1C },
            videoPackets: ivf.packets,
            audio: oggs.map((ogg) => ({
              channels: ogg.head.channels,
              sampleRate: 48000,
              codecPrivate: ogg.head.raw,
              codecDelayNs: (BigInt(ogg.head.preSkip) * 1_000_000_000n) / 48000n,
              seekPreRollNs: 80_000_000n,
              packets: ogg.packets,
              end: ogg.end,
            })),
          };
        },
      };
    },
    onEvent,
  );
}

/** What a run reads before it plans: the playlist, its episodes, the saved record and the Episodes page's choices. */
interface RunInputs {
  playlist: Playlist;
  specs: EpisodeSpec[];
  wanted: (index: number) => boolean;
  record: SubtitleRecord | null;
  discKey: string;
  info: EpisodeInfo | null;
}

/** What `runInputs` reads a run's inputs from. */
type RunInputOptions = Pick<EncodeOptions, 'discDir' | 'playlistId' | 'episodes' | 'onlyEpisodes' | 'record' | 'dataDir' | 'noSubtitles' | 'episodeInfo'>;

/** Reads a run's `RunInputs`. */
async function runInputs(o: RunInputOptions): Promise<RunInputs> {
  const playlist = await loadPlaylist(resolve(o.discDir), o.playlistId);
  const specs = parseEpisodeSpec(o.episodes, playlist.chapters.length);
  if (o.onlyEpisodes?.length === 0) throw new EpisodeSpecError('onlyEpisodes is empty; leave it out to encode every episode');
  for (const n of o.onlyEpisodes ?? []) {
    if (!Number.isInteger(n) || n < 1 || n > specs.length) throw new EpisodeSpecError(`Episode ${String(n)} is not in the episode list, which has ${specs.length}`);
  }
  const wanted = (index: number): boolean => o.onlyEpisodes === undefined || o.onlyEpisodes.includes(index);
  // The record is checked before anything is planned; later steps read the subtitle choices from it, and only from this one read.
  const record =
    o.record !== undefined
      ? o.record
      : await loadEncodeRecord({
          discDir: resolve(o.discDir),
          playlistId: o.playlistId,
          episodeSpec: o.episodes,
          dataDir: o.dataDir,
          noSubtitles: o.noSubtitles,
        });
  const discKey = (await discKeyOfFolder(resolve(o.discDir))).key;
  const info = o.episodeInfo !== undefined ? o.episodeInfo : await new EpisodeInfoStore(o.dataDir).read(discKey, o.playlistId);
  return { playlist, specs, wanted, record, discKey, info };
}

/** Episode `index`'s audio streams: the record's ticked ones (refusing an episode with none), only the first with `onlyFirstAudio`. */
function episodeAudio(
  o: Pick<EncodeOptions, 'onlyFirstAudio'>,
  playlist: Playlist,
  record: SubtitleRecord | null,
  index: number,
  onEvent: (e: EncodeEvent) => void,
): SelectedAudio[] {
  const chosen = selectAudio(playlist, record, index, (message) => onEvent({ kind: 'log', episode: index, message }));
  // The record's ticked streams may all be missing from the playlist; an episode is never encoded without sound.
  if (record !== null && chosen.length === 0) throw new NoAudioChosenError(index);
  return o.onlyFirstAudio === true ? chosen.slice(0, 1) : chosen;
}

/**
 * Checks a remux run as `encodeEpisodes` with `remux` does before writing (`checkReleaseNames`: the streams it can't
 * copy, the names and labels, an episode with no number, two episodes in one file) from the playlist, its CLPIs, the
 * saved record and the Episodes page alone, reading no clip: a run over a NAS disc calls it before fetching any, so a
 * refusal comes before the first clip is fetched. The channels in `{audio}` and the HDR in `{video}`, which need the
 * clips, are not compared; the run checks the names again once they are read. A play item's Dolby Vision enhancement
 * layer is known from the playlist and its CLPIs, so an episode with one on only some of its play items, or with one
 * named that a play item doesn't get, is refused here. Throws as `encodeEpisodes` does for these; nothing is written.
 */
export async function checkRemuxRun(o: RemuxRunOptions & Pick<EncodeOptions, 'outDir' | 'second'> & { remux: NonNullable<EncodeOptions['remux']> }): Promise<void> {
  if (o.remux.nas !== undefined) {
    checkRemuxBase(o.remux.base);
    await checkRemuxFolder(o.remux.nas.client);
  }
  const inputs = await runInputs(o);
  const seconds = await runSeconds(o, inputs, (index) => episodeAudio(o, inputs.playlist, inputs.record, index, () => {}));
  await checkReleaseNames({ ...o.remux, folders: remuxFoldersOf(o), info: inputs.info, episodes: remuxShapes(o, inputs), dualAudio: isDualAudio(o, seconds) });
}

/**
 * Each wanted episode's second disc in a remux run (`secondDiscsOf`), by its number in the list: the run's disc and
 * Episodes page, each episode's spec, the languages of the audio it keeps (`audioOf`) and whether the run's own
 * `extras` make it an extra (the Episodes page's are read there).
 */
async function runSeconds(
  o: Pick<EncodeOptions, 'dataDir' | 'second' | 'remux'>,
  inputs: Pick<RunInputs, 'specs' | 'wanted' | 'discKey' | 'info'>,
  audioOf: (index: number) => readonly Pick<SelectedAudio, 'language'>[],
): Promise<Map<number, SecondDisc | null>> {
  return secondDiscsOf({ dataDir: o.dataDir, discKey: inputs.discKey, info: inputs.info, episodes: pairedEpisodes(o, inputs, audioOf), second: o.second });
}

/** The wanted episodes of a run as pairing takes them. */
function pairedEpisodes(
  o: Pick<EncodeOptions, 'remux'>,
  inputs: Pick<RunInputs, 'specs' | 'wanted'>,
  audioOf: (index: number) => readonly Pick<SelectedAudio, 'language'>[],
): PairedEpisode[] {
  return inputs.specs.flatMap((spec, i) =>
    inputs.wanted(i + 1) ? [{ index: i + 1, spec, audioLanguages: audioOf(i + 1).map((a) => a.language), extra: o.remux?.extras[i + 1] !== undefined }] : [],
  );
}

/**
 * Whether a remux run's files are named `Dual-Audio.`: some episode has a second disc, or the run's pairing was
 * settled when it was queued (`SecondDiscOptions.fixed`) with one, so a run of one extra of that job names its folder
 * as the job's episodes do.
 */
function isDualAudio(o: Pick<EncodeOptions, 'second'>, seconds: ReadonlyMap<number, SecondDisc | null>): boolean {
  return [...seconds.values()].some((s) => s !== null) || Object.keys(o.second?.fixed ?? {}).length > 0;
}

/** One episode of a remux run with its second-disc candidates (`secondCandidatesOf`); an extra has none. */
export interface RemuxSecondCandidates {
  /** The episode's number in the list. */
  readonly index: number;
  /** Whether it is an extra (by the Episodes page or the run's `extras`), never paired. */
  readonly extra: boolean;
  /** The other discs holding the episode, in the order found. */
  readonly candidates: readonly SecondSource[];
  /** The playlist chapter the episode starts at, which keys its saved choice. */
  readonly firstChapter: number;
  /**
   * With several candidates, the index of the one the owner picked last time (`EpisodeInfo.secondChoices`), or null
   * when none was saved or the saved one is no longer a candidate; null with fewer than two.
   */
  readonly savedChoice: number | null;
}

/**
 * Each wanted episode of a remux run with the discs its English tracks could come from, as the run reads its
 * episodes (the playlist, the saved record for the audio each keeps, the Episodes page) and as `secondDiscsOf` looks
 * for them (`secondCandidatesOf`), refusing nothing. `second.folderOf` opens the candidates' discs; one that can't be
 * opened is listed. Throws as `runInputs` does.
 */
export async function remuxSecondCandidates(
  o: RemuxRunOptions & { remux?: EncodeOptions['remux']; second: Pick<SecondDiscOptions, 'folderOf'> },
): Promise<RemuxSecondCandidates[]> {
  const inputs = await runInputs(o);
  const episodes = pairedEpisodes(o, inputs, (index) => episodeAudio(o, inputs.playlist, inputs.record, index, () => {}));
  const found = await secondCandidatesOf({ dataDir: o.dataDir, discKey: inputs.discKey, info: inputs.info, episodes, second: o.second });
  return episodes.map((e) => {
    const candidates = found.get(e.index) ?? [];
    const saved = inputs.info?.secondChoices?.[String(e.spec.from)];
    const at = saved === undefined || candidates.length < 2 ? -1 : candidates.findIndex((c) => c.discKey === saved.discKey && c.playlistId === saved.playlistId);
    return {
      index: e.index,
      extra: e.extra === true || inputs.info?.extras?.[String(e.spec.from)] !== undefined,
      candidates,
      firstChapter: e.spec.from,
      savedChoice: at < 0 ? null : at,
    };
  });
}

/** The wanted episodes of a run as its playlist, its CLPIs and the saved record describe them, for `checkReleaseNames`. */
function remuxShapes(o: Pick<EncodeOptions, 'onlyFirstAudio'>, inputs: Pick<RunInputs, 'playlist' | 'specs' | 'wanted' | 'record'>): RemuxEpisodeShape[] {
  const { playlist, specs, wanted, record } = inputs;
  return specs.flatMap((spec, i) => {
    const index = i + 1;
    if (!wanted(index)) return [];
    const audio = episodeAudio(o, playlist, record, index, () => {});
    const items = episodeItems(playlist, spec);
    const first = items[0];
    if (first === undefined) throw new Error(`Episode ${index} covers no playlist items`);
    const segments = items.map((item) => ({ enhancementLayer: item.enhancementLayer ?? null, item }));
    return [{ plan: { index, chapters: [{ playlistChapter: spec.from }], video: clipVideo(first), segments }, audio }];
  });
}

/**
 * The wanted episodes of a run planned, each with its chosen audio, its plan's `index` its number in the list. Only
 * the clips they play are probed and their PMTs read (through `bytes` when set): on a NAS disc's mirror the others may
 * be only heads, or the episodes may be all a job fetched. Each episode keeps its own audio streams (a record can tick
 * different ones per episode), so each is planned alone.
 */
async function planRun(
  o: Pick<EncodeOptions, 'onlyFirstAudio'>,
  inputs: Pick<RunInputs, 'playlist' | 'specs' | 'wanted' | 'record'>,
  onEvent: (e: EncodeEvent) => void,
  bytes?: ClipBytes,
): Promise<{ plan: EpisodePlan; audio: SelectedAudio[] }[]> {
  const { playlist, specs, wanted, record } = inputs;
  const items = [...new Map(specs.flatMap((spec, i) => (wanted(i + 1) ? episodeItems(playlist, spec) : [])).map((item) => [item.clipId, item])).values()];
  const probes = new Map<string, ClipProbe>();
  for (const item of items) probes.set(item.clipId, await probeClip(item, undefined, bytes));
  const pmts = await readPlaylistPmts({ items }, undefined, bytes);
  return specs.flatMap((spec, i) => {
    const index = i + 1;
    if (!wanted(index)) return [];
    const audio = episodeAudio(o, playlist, record, index, onEvent);
    const [plan] = planEpisodes(playlist, probes, [spec], audio, pmts);
    return [{ plan: { ...plan!, index }, audio }];
  });
}

/** What `readRemuxRun` reads: a remux run's options, without the tools or anything only an encode takes. */
export type RemuxRunOptions = RunInputOptions & Pick<EncodeOptions, 'onlyFirstAudio'>;

/**
 * A remux run's episodes as naming them needs, read as `checkRemuxRun` and `encodeEpisodes` read them: the Episodes
 * page's info, each wanted episode's shape (`RemuxEpisodeShape`, from the playlist, its CLPIs and the record, no clip
 * read), and `plan(index, bytes)`, which plans episode `index` alone as the run does (`planRun`) from the bytes `bytes`
 * gives each clip, resolving to its plan, audio and first frame's playlist time; it rejects as planning does. Throws as
 * `runInputs` does (`EpisodeSpecError`, the record's errors).
 */
export async function readRemuxRun(o: RemuxRunOptions): Promise<{
  info: EpisodeInfo | null;
  shapes: RemuxEpisodeShape[];
  plan: (index: number, bytes: ClipBytes) => Promise<RemuxEpisode>;
}> {
  const inputs = await runInputs(o);
  const plan = async (index: number, bytes: ClipBytes): Promise<RemuxEpisode> => {
    const [e] = await planRun(o, { ...inputs, wanted: (i) => i === index && inputs.wanted(i) }, () => {}, bytes);
    if (e === undefined) throw new RangeError(`Episode ${index} is not one of the run's`);
    return { ...e, firstFramePlaylistUs: firstFramePlaylistUs(inputs.playlist, e.plan) };
  };
  return { info: inputs.info, shapes: remuxShapes(o, inputs), plan };
}

/** How long a stopped remux upload waits for the NAS to drop it, at most. */
const ABANDON_TIMEOUT_MS = 5_000;

/** Deletes a staged remux at `path` and the staging folders it leaves empty below `root`; whether the file is gone. */
export async function removeStaged(path: string, root: string, onError: (message: string) => void): Promise<boolean> {
  const gone = await unlink(path).then(
    () => true,
    (e: unknown) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
      onError(`${path} could not be deleted: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    },
  );
  await removeEmptyBelow(dirname(path), root);
  return gone;
}

/**
 * Uploads a finished remux staged at `path` to `relative` (`<folder>/<file>`) in the NAS's remux folder, then deletes
 * it and the staging folders it leaves empty. A failed upload drops the NAS's open upload (best effort, for a few seconds at most) and throws `NasUploadFailed`, the file kept. A stopped one
 * drops the NAS's upload (best effort, for a few seconds at most), deletes the staged file and throws an `AbortError`.
 */
async function uploadRemux(
  nas: RemuxToNas,
  episode: number,
  path: string,
  relative: string,
  o: Pick<EncodeOptions, 'outDir' | 'signal'>,
  onEvent: (e: EncodeEvent) => void,
): Promise<void> {
  const slash = relative.indexOf('/');
  const target = { kind: 'remux' as const, folder: relative.slice(0, slash), file: relative.slice(slash + 1), replace: nas.replace };
  onEvent({ kind: 'log', episode, message: `Episode ${episode}: uploading to the NAS's remux folder as ${relative}.` });
  const state: UploadState = { id: null, sha256: null, size: 0, sent: 0 };
  let filed: string;
  const log = (message: string): void => onEvent({ kind: 'log', episode, message });
  try {
    filed = await uploadFile(nas.client, path, target, state, { signal: o.signal, sleep: nas.sleep, chunkBytes: nas.chunkBytes });
  } catch (err) {
    if (o.signal?.aborted !== true) {
      // the run never resumes this upload, so the NAS's open upload (8 to a device, kept 24 h) is let go; the staged file stays
      if (state.id !== null) await abandonUpload(nas.client, state.id, 'remux', ABANDON_TIMEOUT_MS).catch(() => undefined);
      throw new NasUploadFailed(episode, path, err);
    }
    if (state.id !== null) await abandonUpload(nas.client, state.id, 'remux', ABANDON_TIMEOUT_MS);
    await removeStaged(path, o.outDir, log);
    throw abortError();
  }
  const gone = await removeStaged(path, o.outDir, (message) => log(`${message} (it is on the NAS)`));
  onEvent({ kind: 'uploaded', episode, message: `Episode ${episode}: on the NAS as ${filed}${gone ? '; the staged file is deleted' : ''}.`, path: filed });
}

/**
 * Cuts and encodes each requested episode of a playlist into `<outDir>/<name>.mkv`, one at a time,
 * and returns the output paths. Video and every chosen audio stream are encoded through pipes (see
 * `pipeline/chain`), one independent chain per stream, and muxed as they arrive, so no intermediate
 * files are written beyond small scripts in a temporary folder. The audio streams and their labels
 * come from `selectAudio`: the helper's saved record when there is one (its order, ticks, names and
 * languages; a stream it does not list is left out with a `log` event), else every audio stream of
 * the playlist in STN order; each becomes an Opus track (160 kb/s up to two channels, 320 above,
 * `opusBitrate` for all when set). The video track takes the record's name and language when there
 * is a record. The MKV's title is the record's episode title, else `title`. A chapter's title is its name in
 * `episodeInfo` (by playlist chapter; read from `<dataDir>/chapters/` when left out), else the record's (a record whose
 * names were not yet moved there), else `Chapter n`. Every MKV is tagged (`episodeTags`) with the disc key, the
 * playlist, the playlist time of its first frame and the encoder, and with the title and episode `episodeInfo`
 * gives the episode's first playlist chapter. With a record, its ticked ASS tracks (retimed by the saved shift or split and the nudge) and fonts
 * are muxed after the audio (`episodeSubtitleTracks`), then the disc's PG subtitle streams as `S_HDMV/PGS` tracks
 * (`episodePgsTracks`) unless `noPgs` is set. `record` is read once: the CLI passes the one it checked, so what is
 * encoded cannot change in between. Every episode is planned before the first is encoded. When any chain fails the others
 * are stopped, the episode's partial file is deleted and the error thrown is the chain's own
 * (`ChainError` from a tool, `WavGuardError` when a decoded stream's channels or rate differ from the
 * playlist's) when there is one, since a downstream parse error is usually its symptom; episodes
 * already finished are kept. With `webDir`, each complete MKV is then packaged into `<webDir>/<name>/`
 * (`packageEpisode`, followed by a `log` event); its errors stop the run, the MKV kept. Throws `EpisodeSpecError` for a bad episode list, and, before any tool starts, `NoAudioChosenError` when the record leaves an episode with no audio stream, and any
 * error from reading or decoding a subtitle track of any episode.
 *
 * Each episode is written to `<name>.mkv.partial` and renamed to `<name>.mkv` once complete, so an earlier file of that
 * name survives a failed run; a failure of any kind removes the partial file. `progress` events count the video
 * packets written (see `EncodeEvent`). With `onlyEpisodes` only those episodes are encoded, named as in the full list.
 * `signal` aborts the run (see `EncodeOptions.signal`). With `webDir`, a `packaged` event follows each package and a
 * failed one sends `package-failed` first, then throws as before, with the MKV kept.
 *
 * Only the clips the encoded episodes play are read: probed and their PMTs read while planning, then read whole. On a
 * NAS disc's mirror those must have been fetched whole (a job holds them) before an episode's PG streams are read, and
 * it throws `Clip <name> is not fetched from the NAS yet` otherwise; the other clips need not be there at all.
 *
 * With `remux`, each episode is remuxed instead (`remuxPlan`): every episode's streams are checked (`checkRemuxable`)
 * before any clip is read, and its file named by `releaseFiles` before the first is written, which throws `RemuxUnsupportedError` or `RemuxNameError` with nothing
 * created; the episodes go to the release folder (extras under `Extras/`), are tagged `SEIKOU_REMUX=1`, and their
 * paths are returned. A folder an episode's remux created is removed again when its failure leaves it empty; one that
 * was there before is never removed. `tools` must then be the remux's, else the encode's; the other kind throws before anything is
 * written. A remux pairs each episode with its second disc (`second`, `secondDiscsOf`) before anything is written, which
 * throws `SecondDiscError` with nothing created; a run with one names its files `Dual-Audio.`. Each paired episode is
 * lined up and its share planned (`prepareSecondTracks`, which sends `second-lined-up`) before its folder is made, and
 * its line-up's `LineUpError` fails it there, the episodes before it kept. A remux of a disc with a release label names
 * its tracks after it (`labelFirstDisc`). The record's PGS rows name and tick the disc's PG streams.
 *
 * With `remux.nas`, the names are settled against the NAS's remux folder (`nasReleaseFolders`), and before anything
 * is read the folder must be set up and there (`checkRemuxFolder`), and without `replace` no file the run names may be
 * there already (`checkNoRemuxReplaced`); each throws `RemuxFolderRefusal` with nothing written, and so does a folder or file name the NAS
 * would refuse (`checkRemuxNames`, a `RemuxNameRefusal`). Each episode is
 * written under `outDir` (the staging folder), uploaded once complete (`uploadFile`) and deleted, with the folders it
 * leaves empty, once the NAS has filed it (an `uploaded` event); the next episode starts after. A failed upload throws
 * `NasUploadFailed` with the staged file kept; a stop deletes the staged file and drops the NAS's upload.
 */
export async function encodeEpisodes(
  o: EncodeOptions,
  onEvent: (e: EncodeEvent) => void,
): Promise<string[]> {
  const isAborted = (): boolean => o.signal?.aborted === true;
  if (isAborted()) throw abortError();
  const now = o.now ?? Date.now;
  const toNas = o.remux?.nas;
  if (toNas !== undefined) {
    checkRemuxBase(o.remux!.base);
    await checkRemuxFolder(toNas.client, o.signal);
  }
  const inputs = await runInputs(o);
  const { playlist, record, discKey, info } = inputs;
  // A remux refuses what it can't copy before any clip is read (a disc whose clips the planner can't read included).
  if (o.remux !== undefined) for (const { plan, audio } of remuxShapes(o, inputs)) checkRemuxable(plan, audio);
  const episodes = (await planRun(o, inputs, onEvent)).map((e) => {
    const metadata = record?.episodes.find((m) => m.index === e.plan.index)?.metadata ?? null;
    // The saved name of a playlist chapter, else the record's (one not yet moved into the chapter file), else `Chapter n`.
    const chapters = e.plan.chapters.map((c, n) => ({ ...c, title: chapterName(info, c.playlistChapter) || metadata?.chapters[n] || c.title }));
    return { plan: { ...e.plan, chapters }, audio: e.audio, metadata };
  });

  // Every episode's subtitles are built before the first encode, so an unreadable or undecodable track fails now and not after hours of encoding.
  const subtitles = new Map<number, Awaited<ReturnType<typeof episodeSubtitleTracks>>>();
  if (record !== null) {
    // One loader for every episode: the fonts are read once and every episode's MKV attaches the same copies.
    const fonts = recordFontLoader(record, o.dataDir);
    for (const { plan } of episodes) subtitles.set(plan.index, await episodeSubtitleTracks(record, plan.index, Number(plan.durationNs / 1_000_000n), o.dataDir, fonts));
  }

  // A remux settles every file's name, and refuses what it can't write, before anything is written.
  const remux = o.remux;
  const run = remux === undefined ? { kind: 'encode' as const, tools: encodeToolsOf(o.tools) } : { kind: 'remux' as const, tools: remuxToolsOf(o.tools) };
  // A remux's second disc is settled for every episode before anything is written, and so is its label.
  const seconds = remux === undefined ? new Map<number, SecondDisc | null>() : await runSeconds(o, inputs, (index) => episodes.find((e) => e.plan.index === index)?.audio ?? []);
  const dualAudio = isDualAudio(o, seconds);
  const label = remux === undefined ? null : await new DiscLabelStore(o.dataDir).read(discKey);
  // A name reads each episode's first audio stream for its layout; on a NAS disc's mirror its clips must be fetched.
  if (remux !== undefined) for (const { plan } of episodes) await assertPlanFetched(plan);
  const folders = remuxFoldersOf(o);
  const remuxFiles =
    remux === undefined
      ? null
      : await releaseFiles({ ...remux, folders, info, dualAudio, episodes: episodes.map((e) => ({ ...e, firstFramePlaylistUs: firstFramePlaylistUs(playlist, e.plan) })) });
  if (toNas !== undefined && remuxFiles !== null) checkRemuxNames(remuxFiles.values());
  if (toNas !== undefined && !toNas.replace && remuxFiles !== null) await checkNoRemuxReplaced(remuxFiles.values(), (path) => folders.exists(path));

  if (isAborted()) throw abortError();
  await mkdir(o.outDir, { recursive: true });
  const cacheDir = resolve(o.cacheDir);
  await mkdir(cacheDir, { recursive: true });

  const outputs: string[] = [];
  for (const { plan, audio, metadata } of episodes) {
    const name = episodeName(o.namePattern, plan.index);
    const relative = remuxFiles?.get(plan.index);
    const outPath = relative === undefined ? join(o.outDir, `${name}.mkv`) : join(o.outDir, relative);
    if (isAborted()) throw abortError();
    onEvent({ kind: 'episode-start', episode: plan.index, message: `${run.kind === 'remux' ? 'Remuxing' : 'Encoding'} episode ${plan.index}`, path: outPath });

    // Read before any tool starts: the PG streams come straight from the disc and need no cleanup when they fail.
    // ASS tracks come first, then the disc's PGS tracks.
    const ass = subtitles.get(plan.index) ?? { tracks: [], attachments: [] };
    // The PG reader and BestSource read the episode's clips whole; on a mirror they must have been fetched.
    await assertPlanFetched(plan);
    const pgs = o.noPgs ? [] : await episodePgsTracks(plan, playlist, (message) => onEvent({ kind: 'log', episode: plan.index, message }), metadata?.pgs);
    const firstUs = firstFramePlaylistUs(playlist, plan);
    // A remux of a labelled disc names its tracks after the label, keeping the names the user typed.
    const named =
      run.kind === 'remux' && label !== null
        ? labelFirstDisc(label, { videoName: metadata?.video.name ?? null, videoLanguage: metadata?.video.language ?? 'und', audio, pgs })
        : null;
    // Anything else never carries a label: a labelled default saved in the record reads as the unlabelled one.
    const plain = named === null ? unlabelFirstDisc({ videoName: metadata?.video.name ?? null, audio, pgs }) : null;
    const common = {
      plan,
      audio: named?.audio ?? plain?.audio ?? audio,
      outPath,
      cacheDir,
      signal: o.signal,
      now,
      title: metadata?.title || o.title,
      metadata: metadata === null ? metadata : { ...metadata, video: { ...metadata.video, name: named?.videoName ?? plain?.videoName ?? metadata.video.name } },
      ...(named === null ? {} : { defaultVideoName: named.videoName }),
      tags: episodeTags({
        discKey,
        playlistId: o.playlistId,
        startMs: Math.round(firstUs / 1000),
        title: plan.chapters[0] === undefined ? null : (info?.titles[String(plan.chapters[0].playlistChapter)] ?? null),
        remux: run.kind === 'remux',
      }),
      subtitles: [...ass.tracks, ...(named?.pgs ?? plain?.pgs ?? pgs)],
      attachments: ass.attachments,
    };
    if (run.kind === 'remux') {
      // The second disc is lined up before any of this episode is written: a refusal leaves nothing behind.
      const pair = seconds.get(plan.index) ?? null;
      const second =
        pair === null
          ? undefined
          : await prepareSecondTracks({
              first: plan,
              firstSide: { discKey, playlistId: o.playlistId, spec: inputs.specs[plan.index - 1]! },
              firstLabel: label ?? '',
              second: pair,
              choice: metadata?.second,
              tools: run.tools,
              cacheDir,
              dataDir: o.dataDir,
              signal: o.signal,
              fetchClips: o.second?.fetchClips,
              onEvent,
            });
      if (isAborted()) throw abortError();
      // The first folder this episode creates (the release folder or its Extras), removed again if a failure leaves it empty.
      const created = await mkdir(dirname(outPath), { recursive: true });
      try {
        await remuxPlan({ ...common, tools: run.tools, firstFramePlaylistUs: firstUs, second }, onEvent);
      } catch (err) {
        if (created !== undefined) await removeEmptyFolders(dirname(outPath), created);
        throw err;
      }
      if (isAborted()) {
        // a stop before its upload leaves nothing staged
        if (toNas !== undefined) await removeStaged(outPath, o.outDir, (message) => onEvent({ kind: 'log', episode: plan.index, message }));
        throw abortError();
      }
      outputs.push(outPath);
      onEvent({ kind: 'episode-done', episode: plan.index, message: `Finished episode ${plan.index}`, path: outPath });
      if (toNas !== undefined && relative !== undefined) await uploadRemux(toNas, plan.index, outPath, relative, o, onEvent);
      continue;
    }
    await encodePlan(
      {
        ...common,
        crf: o.crf,
        preset: o.preset,
        filmGrain: o.filmGrain,
        extraSvtArgs: o.extraSvtArgs,
        opusBitrate: o.opusBitrate,
        tools: run.tools,
      },
      onEvent,
    );
    if (isAborted()) throw abortError();
    if (o.webDir !== undefined) {
      // The MKV is complete and kept even when packaging fails: `package` can be run on it again.
      const webPath = join(o.webDir, name);
      try {
        await packageEpisode(outPath, webPath);
      } catch (err) {
        onEvent({ kind: 'package-failed', episode: plan.index, message: err instanceof Error ? err.message : String(err), path: webPath });
        throw err;
      }
      onEvent({ kind: 'packaged', episode: plan.index, message: `Packaged episode ${plan.index}`, path: webPath });
      onEvent({ kind: 'log', episode: plan.index, message: `Packaged episode ${plan.index} into ${webPath}` });
    }
    outputs.push(outPath);
    onEvent({ kind: 'episode-done', episode: plan.index, message: `Finished episode ${plan.index}`, path: outPath });
  }
  return outputs;
}
