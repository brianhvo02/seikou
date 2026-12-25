// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A remux's second disc: which disc gives each episode its English dub and PGS, the stretch of its episode that shows
 * the first disc's picture (lined up by `lineUp`, cut by `planSecond`), and its tracks moved onto the first disc's
 * timeline.
 */
import type { MkvAudioPacket, MkvSubtitleTrack } from '@seikou/matroska';
import { discKeyOfFolder } from '../disc/disc-key';
import { episodePgsTracks } from '../disc/pgs';
import { clipsOfEpisode } from '../nas/fetch';
import { loadPlaylist, type Playlist } from '../disc/playlist';
import { readPlaylistPmts } from '../disc/pmt';
import { probeClip, type ClipProbe } from '../disc/probe';
import type { EncodeEvent } from '../encode';
import { selectSecondAudio, type SelectedAudio } from '../plan/audio-streams';
import { aniListIdOf, type EpisodeInfo } from '../plan/episode-info';
import { episodeItems, firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, type EpisodePlan, type EpisodeSpec } from '../plan/episodes';
import type { SecondChoice } from '../subs/record';
import { fingerprintEpisode } from '../second/fingerprint';
import { checkLineUpLength, lineUp, type FrameRange, type LineUpResult } from '@seikou/lineup';
import { LineUpCache, lineUpKey } from '../second/lineup-cache';
import { findSecondSources, type SecondSource } from '../second/pairing';
import { planSecond } from '../second/second-plan';
import { labelledName, relabelSecondPgsName, signsStreamIndex } from './track-names';

/** What a remux writes from its second disc for one episode, as `remuxPlan` takes it. */
export interface SecondTracks {
  /** The stretch of the second disc's episode that shows the first's picture (`planSecond`), planned with `audio`. */
  plan: EpisodePlan;
  /** The second disc's audio streams, in track order, named and never default; `plan.audio[i]` is `audio[i]`. */
  audio: readonly SelectedAudio[];
  /** Its PGS tracks, named, timed from `plan`'s first frame (`shiftPgsTrack` moves them). */
  pgs: readonly MkvSubtitleTrack[];
  /** How far after the first disc's first frame the second disc's tracks start, in milliseconds. */
  leadMs: number;
  /** The first disc's episode length in milliseconds: no copied audio frame or PGS set of the second disc starts at or after it (a FLAC track is not cut). */
  endMs: number;
  /** The second disc's release label. */
  label: string;
}

/** A packet's start in milliseconds, from its `timeMs` or its 48 kHz sample position. */
function packetMs(p: MkvAudioPacket): number {
  return 'timeMs' in p ? p.timeMs : p.pts48 / 48;
}

/**
 * `packets` moved `leadMs` later (`timeMs` plus `leadMs`; a packet stamped in 48 kHz samples, `leadMs` × 48 samples
 * later), without those that would start at or after `endMs`. `leadMs` is a whole number of milliseconds. `packets`
 * is read to its end even so, since a tool's output left unread would stall it.
 */
export async function* shiftAudioPackets(packets: AsyncIterable<MkvAudioPacket>, leadMs: number, endMs: number): AsyncGenerator<MkvAudioPacket> {
  for await (const p of packets) {
    if (packetMs(p) + leadMs >= endMs) continue;
    if (leadMs === 0) yield p;
    else if ('timeMs' in p) yield { ...p, timeMs: p.timeMs + leadMs };
    else yield { ...p, pts48: p.pts48 + leadMs * 48 };
  }
}

/** Offset of the composition_state byte in a block that starts with a PCS: the 3-byte header, the video descriptor, composition_number. */
const PCS_STATE_OFFSET = 10;

/** Whether a PGS block starts with a PCS whose composition_state is Epoch Start or Acquisition Point. */
function startsEpoch(data: Uint8Array): boolean {
  return data[0] === 0x16 && data.length > PCS_STATE_OFFSET && (data[PCS_STATE_OFFSET]! & 0xc0) !== 0;
}

/**
 * `track` with every block `leadMs` later, the blocks starting at or after `endMs` dropped, and those before its first
 * Epoch Start or Acquisition Point dropped too (a player could not draw them); its labels unchanged.
 */
export function shiftPgsTrack(track: MkvSubtitleTrack, leadMs: number, endMs: number): MkvSubtitleTrack {
  const from = track.blocks.findIndex((b) => startsEpoch(b.data));
  const blocks = from < 0 ? [] : track.blocks.slice(from).map((b) => ({ ...b, timeMs: b.timeMs + leadMs })).filter((b) => b.timeMs < endMs);
  return { ...track, blocks };
}

/**
 * The second disc's PGS tracks an episode keeps, from `episodePgsTracks` on its stretch (one per PG stream, in STN
 * order). Its English streams are kept under default names: one is `[<label>] Subtitles`; of two, the one with under a
 * quarter of the other's display sets (`signsStreamIndex`) is `[<label>] Signs & Songs`, marked forced, and the other
 * `[<label>] Full Subtitles`; otherwise `[<label>] Subtitles` then `Subtitles 2` and on. `choice` (the record's, by
 * language and place among that language's streams) overrides a stream's name (a default name saved under another
 * label takes this one, `relabelSecondPgsName`), tick and forced flag, and can keep a stream of another language; a
 * stream it does not list keeps its default.
 */
export function secondPgsTracks(tracks: readonly MkvSubtitleTrack[], choice: readonly SecondChoice[] | undefined, label: string): MkvSubtitleTrack[] {
  const nth = new Map<string, number>();
  const placed = tracks.map((track) => {
    const n = (nth.get(track.language) ?? 0) + 1;
    nth.set(track.language, n);
    return { track, n };
  });
  const english = placed.filter((p) => p.track.language === 'eng');
  const signs = signsStreamIndex(english.map((p) => p.track.blocks.length));
  const defaults = new Map<MkvSubtitleTrack, { name: string; forced: boolean }>();
  for (const [i, p] of english.entries()) {
    if (signs !== null) defaults.set(p.track, i === signs ? { name: labelledName(label, 'Signs & Songs'), forced: true } : { name: labelledName(label, 'Full Subtitles'), forced: false });
    else defaults.set(p.track, { name: labelledName(label, i === 0 ? 'Subtitles' : `Subtitles ${i + 1}`), forced: false });
  }
  return placed.flatMap(({ track, n }) => {
    const c = choice?.find((x) => x.language === track.language && x.nth === n);
    const d = defaults.get(track);
    if (c !== undefined) return c.included ? [{ ...track, name: c.name !== '' ? relabelSecondPgsName(label, c.name) : (d?.name ?? track.name), isForced: c.forced ?? d?.forced ?? false }] : [];
    return d === undefined ? [] : [{ ...track, name: d.name, isForced: d.forced }];
  });
}

/** A chapter name that marks an opening or an ending, which may differ between two releases. */
const OPENING_OR_ENDING = /^(opening|op|ending|ed)$/i;

/** The frames of `plan`'s chapters titled `Opening`, `OP`, `Ending` or `ED` (any case), each to the next chapter or the episode's end. */
export function excusedRanges(plan: Pick<EpisodePlan, 'chapters' | 'frameCount' | 'video'>): FrameRange[] {
  const { fpsNum, fpsDen } = plan.video;
  const frameAt = (ns: bigint): number => Math.round((Number(ns) * fpsNum) / (fpsDen * 1e9));
  return plan.chapters.flatMap((c, i) => {
    if (!OPENING_OR_ENDING.test(c.title.trim())) return [];
    const next = plan.chapters[i + 1];
    return [{ fromFrame: frameAt(c.startNs), toFrame: next === undefined ? plan.frameCount : frameAt(next.startNs) }];
  });
}

/** A run's second disc can't be settled: an episode with more than one, a disc that can't be opened, or a run whose episodes don't agree. */
export class SecondDiscError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecondDiscError';
  }
}

/** Where a remux finds its second disc. */
export interface SecondDiscOptions {
  /**
   * The disc named on the command line (`--second`): its folder, and the playlist to take the episodes from when
   * given. Only that disc is then paired.
   */
  named?: { discDir: string; playlistId?: string };
  /** The folder of the disc with key `discKey`, or null when it can't be opened here. Without it only `named` opens. */
  folderOf?: (discKey: string) => Promise<string | null>;
  /** Makes the stream files (`00001.M2TS`) of the disc in `discDir` readable before they are read: fetches a NAS disc's. */
  fetchClips?: (discKey: string, discDir: string, clips: readonly string[], signal?: AbortSignal) => Promise<void>;
  /**
   * The pairing settled already, as the app settles it when a job is queued: each episode's second disc by its number
   * in the list (as text); an episode it does not give has none. Nothing is looked for in the data folder, and a disc
   * whose folder `folderOf` can't give is refused in the app's words (`secondDiscUnavailable`).
   */
  fixed?: Readonly<Record<string, SecondSource>>;
}

/** Why an app job's episode fails when its second disc can't be opened: the remux is never written without its dub. */
export function secondDiscUnavailable(label: string): string {
  return `The ${label} disc can't be opened. Put it back, or turn off "Add a second release's tracks" in the profile.`;
}

/** One episode of a run, as pairing it needs it. */
export interface PairedEpisode {
  index: number;
  spec: EpisodeSpec;
  /** The languages of the first disc's audio the episode keeps. */
  audioLanguages: readonly string[];
  /** An extra (the run's own label, or the Episodes page's): never paired, and left out of the run's agreement. */
  extra?: boolean;
}

/** An episode's second disc: where it is, and its folder. */
export interface SecondDisc extends SecondSource {
  discDir: string;
}

/** Whether `e` is an extra: the run's own label, or the Episodes page's by its first chapter. */
function isExtra(e: PairedEpisode, info: EpisodeInfo | null): boolean {
  return e.extra === true || info?.extras?.[String(e.spec.from)] !== undefined;
}

/** The folder of each disc key, `named`'s first and then `folderOf`'s, asked once per key. */
function folderLookup(second: SecondDiscOptions | undefined, namedKey: string | null): (key: string) => Promise<string | null> {
  const folders = new Map<string, Promise<string | null>>();
  return (key) => {
    let dir = folders.get(key);
    if (dir === undefined) folders.set(key, (dir = key === namedKey ? Promise.resolve(second!.named!.discDir) : second?.folderOf?.(key).then((d) => d ?? null) ?? Promise.resolve(null)));
    return dir;
  };
}

/** What `secondCandidatesOf` and `secondDiscsOf` take. */
interface PairingInput {
  dataDir: string;
  discKey: string;
  info: EpisodeInfo | null;
  episodes: readonly PairedEpisode[];
  second: SecondDiscOptions | undefined;
}

/** `findSecondSources` for `o`, with the folder lookup it used. */
async function candidatesWith(o: PairingInput, namedKey: string | null, folderOf: (key: string) => Promise<string | null>): Promise<Map<number, SecondSource[]>> {
  const named = o.second?.named;
  const playlistOf = async (key: string, playlistId: string): Promise<Playlist | null> => {
    const dir = await folderOf(key);
    return dir === null ? null : loadPlaylist(dir, playlistId);
  };
  const wanted = (key: string, playlistId: string): boolean => namedKey === null || (key === namedKey && (named?.playlistId === undefined || playlistId === named.playlistId));
  return findSecondSources({
    dataDir: o.dataDir,
    discKey: o.discKey,
    episodes: o.episodes.map((e) => {
      const t = o.info?.titles[String(e.spec.from)];
      return { index: e.index, anilistId: aniListIdOf(t), episode: t?.episode ?? null, extra: isExtra(e, o.info) };
    }),
    firstHasEnglish: o.episodes.some((e) => e.audioLanguages.includes('eng')),
    hasEnglishAudio: async (key, playlistId) => {
      if (!wanted(key, playlistId)) return false;
      const playlist = await playlistOf(key, playlistId);
      return playlist === null || (playlist.items[0]?.audioLanguages.includes('eng') ?? false);
    },
    chapterCount: async (key, playlistId) => (wanted(key, playlistId) ? ((await playlistOf(key, playlistId))?.chapters.length ?? null) : null),
  });
}

/**
 * Each of `episodes`' second-disc candidates by index, as `secondDiscsOf` finds them (`findSecondSources` over
 * `dataDir`, only `second.named`'s disc when it names one), refusing nothing: an episode may have none, one or
 * several, and a candidate whose folder can't be opened is listed. Extras have none. The app shows these when a job is
 * queued and settles the pairing from them (`SecondDiscOptions.fixed`).
 */
export async function secondCandidatesOf(o: PairingInput): Promise<Map<number, SecondSource[]>> {
  const namedKey = o.second?.named === undefined ? null : (await discKeyOfFolder(o.second.named.discDir)).key;
  return candidatesWith(o, namedKey, folderLookup(o.second, namedKey));
}

/**
 * Each of `episodes`' second disc by index, or null for none, settled before anything is written. With `second` null
 * none is paired. With `second.fixed` (an app job's pairing) each episode it gives is paired with that disc, which
 * must open (`folderOf`), else `SecondDiscError` with `secondDiscUnavailable`'s words; extras never are. Otherwise
 * `findSecondSources` over `dataDir` finds the candidates (`secondCandidatesOf`: nothing when the first disc has no
 * label or keeps English audio); with `second.named` only that disc (and its playlist when named) is a candidate. A
 * candidate's English audio is looked for in its playlist when its folder opens; one that doesn't open is kept, and
 * refused below. Throws `SecondDiscError` when an episode has more than one candidate, when a candidate's disc can't
 * be opened (naming `--second`), when some of the episodes have a second disc and others don't (naming those without;
 * extras, never paired, don't count), and when `named` holds none of them.
 */
export async function secondDiscsOf(o: Omit<PairingInput, 'second'> & { second: SecondDiscOptions | null | undefined }): Promise<Map<number, SecondDisc | null>> {
  const out = new Map<number, SecondDisc | null>(o.episodes.map((e) => [e.index, null]));
  if (o.second === null) return out;
  const second = o.second;
  const fixed = second?.fixed;
  if (fixed !== undefined) {
    const folderOf = folderLookup(second, null);
    for (const e of o.episodes) {
      const source = fixed[String(e.index)];
      if (source === undefined || isExtra(e, o.info)) continue;
      const discDir = await folderOf(source.discKey);
      if (discDir === null) throw new SecondDiscError(secondDiscUnavailable(source.label));
      out.set(e.index, { ...source, discDir });
    }
    return out;
  }
  const named = second?.named;
  const namedKey = named === undefined ? null : (await discKeyOfFolder(named.discDir)).key;
  const folderOf = folderLookup(second, namedKey);
  const found = await candidatesWith({ ...o, second }, namedKey, folderOf);
  for (const e of o.episodes) {
    const candidates = found.get(e.index) ?? [];
    if (candidates.length > 1) {
      throw new SecondDiscError(`Episode ${e.index}'s English tracks are on more than one disc (${candidates.map((c) => c.label).join(', ')}); name one with --second.`);
    }
    const source = candidates[0];
    if (source === undefined) continue;
    const discDir = await folderOf(source.discKey);
    if (discDir === null) {
      throw new SecondDiscError(`Episode ${e.index}'s English tracks are on the ${source.label} disc (${source.discKey}), which can't be opened here; name its folder with --second, or remux without it with --no-second.`);
    }
    out.set(e.index, { ...source, discDir });
  }
  // Extras are never paired, so they don't count for or against the run's agreement.
  const episodes = o.episodes.filter((e) => !isExtra(e, o.info));
  const without = episodes.filter((e) => out.get(e.index) === null).map((e) => e.index);
  if (named !== undefined && without.length === episodes.length && episodes.length > 0) {
    throw new SecondDiscError(`The disc named by --second holds none of these episodes: its Episodes page must title them as this disc's are, and give it a release label.`);
  }
  if (without.length > 0 && without.length < episodes.length) {
    const list = without.length === 1 ? `Episode ${without[0]} has` : `Episodes ${without.slice(0, -1).join(', ')} and ${without[without.length - 1]} have`;
    throw new SecondDiscError(`${list} no second disc, while the others of this run do; remux them in a run of their own, or pass --no-second.`);
  }
  return out;
}

/**
 * Lines `second`'s episode up with `first` and plans its share of the remux: the second disc's playlist, clips and
 * PMTs read (its clips fetched first through `fetchClips`), its episode planned whole with `selectSecondAudio`'s
 * streams, then lined up (`lineUp`, the opening and ending chapters of `first` excused, `excusedRanges`; the result
 * kept in `LineUpCache` under `dataDir`, so a rerun fingerprints nothing), cut by `planSecond`, and its PGS read and
 * named (`secondPgsTracks`). Fingerprints are made one episode after the other and let go of after the line-up, so no
 * more than the two are held. Sends a `second-lined-up` event. Throws `LineUpError` when the pictures don't line up,
 * and what `planSecond` and `selectSecondAudio` throw.
 */
export async function prepareSecondTracks(o: {
  first: EpisodePlan;
  firstSide: { discKey: string; playlistId: string; spec: EpisodeSpec };
  firstLabel: string;
  second: SecondDisc;
  choice: { audio: SecondChoice[]; pgs: SecondChoice[] } | undefined;
  tools: { vspipe: string };
  cacheDir: string;
  dataDir: string;
  signal?: AbortSignal | undefined;
  fetchClips?: SecondDiscOptions['fetchClips'];
  onEvent: (e: EncodeEvent) => void;
}): Promise<SecondTracks> {
  const { first, second } = o;
  const playlist = await loadPlaylist(second.discDir, second.playlistId);
  const [spec] = parseEpisodeSpec(second.episodeSpec, playlist.chapters.length);
  const items = episodeItems(playlist, spec!);
  if (o.fetchClips !== undefined) await o.fetchClips(second.discKey, second.discDir, await clipsOfEpisode(second.discDir, second.playlistId, second.episodeSpec, 1), o.signal);
  const probes = new Map<string, ClipProbe>();
  for (const item of items) if (!probes.has(item.clipId)) probes.set(item.clipId, await probeClip(item));
  const pmts = await readPlaylistPmts({ items });
  const audio = selectSecondAudio(playlist, o.choice?.audio, second.label);
  const [whole] = planEpisodes(playlist, probes, [spec!], audio, pmts);

  const cache = new LineUpCache(o.dataDir);
  const excused = excusedRanges(first);
  const key = lineUpKey(o.firstSide, { discKey: second.discKey, playlistId: second.playlistId, spec: spec! }, excused);
  let line: LineUpResult | null = await cache.get(key);
  if (line === null) {
    checkLineUpLength(first);
    checkLineUpLength(whole!);
    const firstPrints = await fingerprintEpisode(first, o.tools, o.cacheDir, o.signal);
    const secondPrints = await fingerprintEpisode(whole!, o.tools, o.cacheDir, o.signal);
    line = await lineUp(firstPrints, secondPrints, { excused, labels: { first: o.firstLabel, second: second.label } });
    await cache.put(key, line);
  }

  const { plan, leadMs } = planSecond({
    first,
    secondPlaylist: playlist,
    secondProbes: probes,
    secondPmts: pmts,
    secondEpisodeStartMs: firstFramePlaylistUs(playlist, whole!) / 1000,
    secondFrameCount: whole!.frameCount,
    offsetFrames: line.offsetFrames,
    audio,
  });
  const frameMs = (first.video.fpsDen * 1000) / first.video.fpsNum;
  const offsetMs = Math.round(line.offsetFrames * frameMs);
  const trimmedStartMs = Math.round(Math.max(0, line.offsetFrames) * frameMs);
  o.onEvent({
    kind: 'second-lined-up',
    episode: first.index,
    message: `Episode ${first.index}: lined up with the ${second.label} disc's episode (${offsetMs} ms apart; ${trimmedStartMs} ms of its start left out, its tracks starting ${leadMs} ms in).`,
    offsetMs,
    trimmedStartMs,
    leadMs,
  });
  const log = (message: string): void => o.onEvent({ kind: 'log', episode: first.index, message });
  const pgs = secondPgsTracks(await episodePgsTracks({ ...plan, index: first.index }, playlist, log), o.choice?.pgs, second.label);
  return { plan: { ...plan, index: first.index }, audio, pgs, leadMs, endMs: Number(first.durationNs / 1_000_000n), label: second.label };
}
