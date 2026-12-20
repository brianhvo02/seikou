/**
 * Runs the fansub search for a title: per season, SeaDex's ranked releases looked up on Anime Tosho, the tracks of each
 * episode's chosen file fetched, lined up with the owner's disc and attached in the subtitle store. One title runs at a
 * time, from the owner's button or the nightly pass. The same queue lines up the owner's release uploads (tracks pulled
 * from a release's MKV), and a title's run leaves an episode that holds one alone. Original code.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  EpisodeRef, FansubAlignment, FansubChosenReason, FansubChosenRequest, FansubChosenRun, FansubEpisodeMark, FansubPickTiming, FansubSeasonLine, FansubSource,
  FansubTitleState, StoredSubtitle, SubtitleAttachment,
} from '@seikou/nas/nas-api';
import { isFansub, isRelease } from '@seikou/nas/nas-api';
import type { DiscActivity } from '../disc-activity';
import type { AudioDecoder } from '@seikou/fansubs/audio-decoder';
import type { LevelDiscSource } from '../levels/level-discs';
import type { SubtitleStore } from '../subtitle-store';
import { TooLargeError } from '../subtitle-store';
import type { Catalogue } from '@seikou/titles/catalogue';
import { RateLimited } from '@seikou/titles/pacer';
import { SourceUnavailable } from '@seikou/titles/sources';
import { align } from '@seikou/fansubs/align';
import { fontsIn7z, TooLargeArchive } from '@seikou/fansubs/archive';
import { choosePerEpisode, languageTag, rankReleases } from '@seikou/fansubs/choose';
import type { Candidate, EpisodeChoice } from '@seikou/fansubs/choose';
import { dialogueIntervals } from '@seikou/fansubs/dialogue';
import { retime } from '@seikou/fansubs/retime';
import { episodeOfFile, mainFile, seasonEpisode } from '@seikou/fansubs/episode-files';
import type { FetchCache } from '@seikou/fansubs/fetch-cache';
import type { SeaDex, SeaDexRelease } from '@seikou/fansubs/seadex';
import type { FansubState } from './state';
import { NotFoundOnTosho, PACK_DOWNLOAD_BYTES } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoFile, ToshoRelease, ToshoTrack } from '@seikou/fansubs/tosho';
import { fetchTrack, languageName, mostDialogue } from '@seikou/fansubs/tracks';
import { titleUnits } from './units';
import type { Unit, UnitEpisode } from './units';
import { episodeOnEdition, sameSeries, seasonDiscIds, seasonInSeries } from '../titles/season-lookup';

const IDLE_STEP_MS = 30_000;
/** The nightly pass starts no earlier than 18:00 local time. */
const NIGHT_STARTS_MIN = 18 * 60;
const UNSURE: FansubAlignment = { kind: 'none', reason: 'low-confidence' };
/** An SRT track: the aligner reads ASS dialogue only, so it keeps the release's own timing, as Use original timing does. */
const NOT_ASS: FansubAlignment = { kind: 'original' };
const isSrt = (s: StoredSubtitle): boolean => /\.srt$/i.test(s.fileName);

/** What `FansubService` needs: where fansubs are stored, the sources they come from and the discs they are lined up on. */
export interface FansubServiceOptions {
  /** The subtitle store fansubs are attached in. */
  readonly store: SubtitleStore;
  /** Per-title run state, languages, owner edits and deleted tracks. */
  readonly state: FansubState;
  /** SeaDex's ranked releases by AniList id. */
  readonly seadex: SeaDex;
  /** Anime Tosho's feed and storage. */
  readonly tosho: Tosho;
  /** The download cache for track files and font packs. */
  readonly cache: FetchCache;
  /** The current catalogue, to find a title's seasons, episodes and discs. */
  readonly titles: { catalogue(): Catalogue };
  /** Opens a disc's files by id for its audio; null when the disc is not listed. */
  readonly discs: (discId: string) => Promise<LevelDiscSource | null>;
  /** The key a disc's links carry; null when the disc is not listed. */
  readonly discKey: (discId: string) => string | null;
  /** The length of a playlist in milliseconds; null when unknown. */
  readonly durationMs: (discId: string, playlistId: string) => number | null;
  /** Decodes disc audio for the line-up. */
  readonly decoder: AudioDecoder;
  /** Tells whether a disc is being read, so the nightly pass can wait. */
  readonly activity: DiscActivity;
  /** A quality level is encoding. */
  readonly encoding: () => boolean;
  /** The clock in milliseconds since the epoch; default `Date.now`. */
  readonly now?: () => number;
  /** Receives warnings; default `console.warn`. */
  readonly log?: (message: string) => void;
  /** Local time the nightly pass stops at; 08:00 by default. */
  readonly windowEnd?: { readonly hour: number; readonly minute: number };
  /** Waits `ms`, rejecting on abort (tests pass a fake clock's). */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Lines a script up with a disc's playlist; `align` from `@seikou/fansubs` by default (tests pass a stand-in). */
  readonly aligner?: typeof align;
}

/** A release on Anime Tosho, null when it has none, `down` when it couldn't be asked. */
type LookedUp = ToshoRelease | null | 'down';

interface Job {
  /** A title's id, or `release:<disc key>:<size>:<file name>` for the line-up of a release file's uploads. */
  readonly key: string;
  urgent: boolean;
  /** The nightly pass's end, for its own jobs; they also wait while a disc is read or a level encodes. */
  readonly windowEndAt: number | null;
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
  /** Ends the nightly wait at once when the owner's button makes the job urgent. */
  wake: AbortController | null;
  start(): void;
}

/** A chosen release the service won't start: `reason` names what is wrong with the request (`running`: the title's last one still goes). */
export class ChosenRefused extends Error {
  override name = 'ChosenRefused';
  constructor(readonly reason: 'release' | 'file' | 'track' | 'episode' | 'running') {
    super(`chosen release refused: ${reason}`);
  }
}

type ChosenItem = FansubChosenRun['items'][number];
/** A chosen release's run as it is kept: the wire's run, with items that change as the work goes. */
interface ChosenRun { readonly id: string; state: FansubChosenRun['state']; items: ChosenItem[] }
const groupOf = (title: string): string => /^\s*\[([^\]]{1,100})\]/.exec(title)?.[1]?.trim() ?? '';
const isAss = (format: string): boolean => /^(ASS|SSA)$/i.test(format);

/** The nightly window closed while a title waited: it ends without counting as run. */
class WindowClosed extends Error {
  override name = 'WindowClosed';
}

/** Pacer options that read the job's urgency when the call is made: the owner's button can raise it mid-run. */
const pacedOf = (job: Job): { readonly urgent: boolean; readonly signal: AbortSignal } => ({
  get urgent() { return job.urgent; },
  signal: job.controller.signal,
});

const isServiceError = (e: unknown): boolean => e instanceof SourceUnavailable || e instanceof RateLimited;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Where a track is lined up: a disc's playlist, and for an episode that is one part of a play-all, that part in playlist milliseconds. */
interface LineUpTarget { readonly discId: string; readonly discKey: string; readonly playlistId: string; readonly part?: { readonly fromMs: number; readonly toMs: number } }

/** The part of its playlist an episode is, when it is one. */
const partOf = (ep: { readonly startS?: number; readonly endS?: number }): { part?: { fromMs: number; toMs: number } } =>
  ep.startS !== undefined && ep.endS !== undefined ? { part: { fromMs: Math.round(ep.startS * 1000), toMs: Math.round(ep.endS * 1000) } } : {};

const blank = (titleId: string): FansubTitleState => ({ titleId, lastRunAt: null, running: false, nothingFound: false, seasons: {}, episodes: {} });
const trackKey = (fileId: number, track: number): string => `${fileId}:${track}`;

/**
 * Finds, fetches, lines up and attaches fansub subtitles one title at a time, from the owner's button or the nightly pass
 * (which starts at 18:00 local time or later and stops at the window's end). Jobs are queued, urgent ones first, and the
 * nightly pass waits while a disc is read or a level encodes.
 */
export class FansubService {
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly windowEnd: { readonly hour: number; readonly minute: number };
  private readonly aligner: typeof align;
  private active: Job | null = null;
  private readonly queue: Job[] = [];
  private closed = false;
  /** Each title's latest chosen release, for the life of the process. */
  private readonly chosen = new Map<string, ChosenRun>();
  private nightly: Promise<void> | null = null;
  private nightlyEndAt = 0;
  /** Titles the current nightly pass has already run (one that stays due isn't run again until the next scan). */
  private tried = new Set<string>();

  constructor(private readonly opts: FansubServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.warn(m));
    this.sleep = opts.sleep ?? abortableSleep;
    this.windowEnd = opts.windowEnd ?? { hour: 8, minute: 0 };
    this.aligner = opts.aligner ?? align;
    // A run that was going when the process stopped is over.
    opts.state.clearRunning();
    // Line-ups the process stopped before are queued again: a release upload stays hidden until it is lined up.
    for (const s of opts.store.list()) {
      if (isRelease(s) && s.fileSize > 0 && s.source.alignment === null) this.lineUpRelease(s.id);
    }
  }

  /** Runs a title now or after the one running; a title already queued or running gives that run's answer. */
  runTitle(titleId: string, opts: { urgent?: boolean; signal?: AbortSignal } = {}): Promise<FansubTitleState> {
    return this.enqueue(titleId, opts.urgent ?? false, null, (job) => this.execute(job), opts.signal);
  }

  /** The owner's button: the title runs next, ahead of the nightly pass. Answers the title's state at once. */
  runNow(titleId: string): FansubTitleState {
    const existing = this.find(titleId);
    if (existing) {
      if (existing === this.active) {
        existing.urgent = true;
        existing.wake?.abort();
      } else if (!existing.urgent) {
        this.promote(titleId);
      }
      return this.opts.state.title(titleId) ?? { ...blank(titleId), running: true };
    }
    const queued = { ...(this.opts.state.title(titleId) ?? blank(titleId)), running: true };
    this.opts.state.put(queued);
    this.enqueue(titleId, true, null, (job) => this.execute(job)).catch((e: unknown) => {
      if (!this.closed) this.log(`fansubs: ${titleId}: ${e instanceof Error ? e.message : String(e)}`);
    });
    return queued;
  }

  /**
   * A release the owner chose for a title: each file's ticked tracks go to the episode the owner gave it, in place of
   * the episode's fansubs, and the nightly pass then leaves that episode alone. Starts at once, ahead of the nightly
   * pass; `run` is the state as it starts and `done` the state it ends in. Throws `ChosenRefused` for a release, file,
   * track or episode that isn't there, and while the title's last chosen release still runs.
   */
  async chooseRelease(titleId: string, req: FansubChosenRequest): Promise<{ run: FansubChosenRun; done: Promise<FansubChosenRun> }> {
    if (this.chosen.get(titleId)?.state === 'running') throw new ChosenRefused('running');
    const release = await this.opts.tosho.byId(req.releaseId, { urgent: true });
    if (!release) throw new ChosenRefused('release');
    if (this.chosen.get(titleId)?.state === 'running') throw new ChosenRefused('running');
    const units = titleUnits(this.opts.titles.catalogue(), titleId);
    const work = req.items.map((item) => {
      const file = release.files.find((f) => f.id === item.fileId);
      if (!file) throw new ChosenRefused('file');
      const tracks = item.tracks.map((n) => file.tracks.find((t) => t.track === n && isAss(t.format)));
      if (tracks.some((t) => t === undefined)) throw new ChosenRefused('track');
      const unit = units.find((u) => u.seasonId === item.seasonId);
      const ep = unit?.season === null ? (item.episode === 1 ? unit.episodes[0] : undefined) : unit?.episodes.find((e) => e.number === item.episode);
      if (!unit || !ep) throw new ChosenRefused('episode');
      return { item, file, tracks: tracks as ToshoTrack[], unit, ep };
    });
    const run: ChosenRun = { id: randomUUID(), state: 'running', items: req.items.map(({ fileId, seasonId, episode }) => ({ fileId, seasonId, episode, state: 'waiting' })) };
    this.chosen.set(titleId, run);
    const snapshot = (): FansubChosenRun => ({ id: run.id, state: run.state, items: [...run.items] });
    const seadex: SeaDexRelease = { tracker: '', infoHash: null, isBest: false, dualAudio: false, group: groupOf(release.title), tags: [], files: [] };
    const candidate: Candidate = { release, seadex, rank: 'other' };
    const started = snapshot();
    // the owner is waiting: a run in the nightly pass's wait for an idle NAS is hurried through, as the owner's button hurries it
    if (this.active && !this.active.urgent) {
      this.active.urgent = true;
      this.active.wake?.abort();
    }
    const done = this.enqueue(`chosen:${titleId}:${run.id}`, true, null, async (job) => {
      const set = (i: number, state: ChosenItem['state'], reason?: FansubChosenReason): void => {
        run.items[i] = { ...run.items[i]!, state, ...(reason ? { reason } : {}) };
      };
      try {
        for (const [i, w] of work.entries()) {
          job.controller.signal.throwIfAborted();
          set(i, 'working');
          try {
            let ep = w.ep;
            if (w.unit.season === null) {
              const playlistId = await this.longestPlaylist(ep.discId);
              if (playlistId === null) {
                set(i, 'failed', 'no-disc');
                continue;
              }
              ep = { ...ep, playlistId };
            }
            if (this.holdsRelease(titleId, w.unit, ep)) {
              set(i, 'failed', 'release-upload');
              continue;
            }
            const mark = await this.episode(titleId, w.unit, ep, { candidate, file: w.file, tracks: w.tracks }, [], async () => null, job, req.timing);
            if (mark.status === 'attached') set(i, 'attached');
            else set(i, 'failed', mark.reason === 'no-release' ? 'no-disc' : mark.reason === 'no-tracks' || mark.reason === 'too-large' || mark.reason === 'service-unavailable' ? mark.reason : 'failed');
          } catch (e) {
            job.controller.signal.throwIfAborted();
            this.log(`fansubs: chosen file ${w.file.id}: ${e instanceof Error ? e.message : String(e)}`);
            set(i, 'failed', 'failed');
          }
        }
      } finally {
        // a run the process closed under leaves its unreached files failed, never waiting for ever
        for (const [i, it] of run.items.entries()) if (it.state === 'waiting' || it.state === 'working') set(i, 'failed', 'failed');
        run.state = 'done';
      }
      return snapshot();
    }, undefined, false);
    return { run: started, done };
  }

  /** Whether a chosen release can be sent to the title: it has a season or a film the fansub runs know (an AniList one). */
  takesChosen(titleId: string): boolean {
    return titleUnits(this.opts.titles.catalogue(), titleId).length > 0;
  }

  /** How far the title's latest chosen release has got, or null when none ran since the NAS started. */
  chosenRun(titleId: string): FansubChosenRun | null {
    const run = this.chosen.get(titleId);
    return run ? { id: run.id, state: run.state, items: [...run.items] } : null;
  }

  /**
   * After a library scan: runs the due AniList titles one by one until the window's end (08:00 by default). Only at
   * night: a scan that ends between the window's end and 18:00 starts nothing.
   */
  startNightly(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const at = new Date(this.now());
    const minutes = at.getHours() * 60 + at.getMinutes();
    if (minutes >= this.windowEnd.hour * 60 + this.windowEnd.minute && minutes < NIGHT_STARTS_MIN) return this.nightly ?? Promise.resolve();
    this.nightlyEndAt = this.nextWindowEnd();
    this.tried = new Set();
    this.nightly ??= this.nightlyPass().finally(() => { this.nightly = null; });
    return this.nightly;
  }

  /** Stops the running title (its reads and ffmpeg) and the nightly pass; queued titles are dropped. */
  close(): void {
    this.closed = true;
    const err = new DOMException('closed', 'AbortError');
    this.active?.controller.abort(err);
    // each queued job's abort listener takes it out of the queue and rejects its promise
    for (const job of [...this.queue]) job.controller.abort(err);
  }

  /**
   * The delete route deleted a fansub: its track isn't attached again until the owner asks. A track of a release the
   * owner chose is not remembered: deleting it gives the episode back to the runs as it was.
   */
  deleted(subtitle: StoredSubtitle): void {
    if (!isFansub(subtitle) || subtitle.source.chosen === true) return;
    const { source, attachment } = subtitle;
    if (attachment.titleId === undefined) {
      this.log(`fansubs: deleted subtitle ${subtitle.id} names no title; its track isn't remembered`);
      return;
    }
    // remembered against the title its season shows under now (a spin-off's own), so that title's undelete finds it
    const shownIn = attachment.kind === 'episode' ? seasonInSeries(this.opts.titles.catalogue(), attachment.titleId, attachment.seasonId)?.titleId : undefined;
    this.opts.state.markDeleted(shownIn ?? attachment.titleId, source.toshoFileId, source.track);
  }

  /** The disc and playlist (and the part of it, in a play-all) a fansub would be lined up on now: its episode's current one, else its attachment's. */
  private target(s: StoredSubtitle): LineUpTarget | null {
    const a = s.attachment;
    const catalogue = this.opts.titles.catalogue();
    const detail = a.titleId !== undefined ? catalogue.detail(a.titleId) : null;
    if (a.kind === 'episode') {
      const ep = this.episodeOf(a);
      const key = ep ? this.opts.discKey(ep.discId) : null;
      if (ep && key !== null) return { discId: ep.discId, discKey: key, playlistId: ep.playlistId, ...partOf(ep) };
    }
    // the season discs of every edition: an attachment stays on its own disc whichever edition is shown
    const ids = detail ? detail.seasons.flatMap((x) => seasonDiscIds(catalogue, detail.title.id, x, false)) : [];
    for (const id of ids) {
      if (this.opts.discKey(id) === a.discKey) return { discId: id, discKey: a.discKey, playlistId: a.playlistId };
    }
    return null;
  }

  /**
   * An episode attachment's episode now: in its season, in the edition of the attachment's own disc (so a preferred
   * edition that changes never moves it), else in the edition the season shows.
   */
  private episodeOf(a: Extract<SubtitleAttachment, { kind: 'episode' }>): EpisodeRef | undefined {
    const catalogue = this.opts.titles.catalogue();
    const at = seasonInSeries(catalogue, a.titleId, a.seasonId);
    return at ? episodeOnEdition(catalogue, at.titleId, at.season, a.episode, a.discKey, (id) => this.opts.discKey(id)) : undefined;
  }

  /** Lined up on a disc or playlist its episode no longer resolves to. */
  stale(subtitle: StoredSubtitle): boolean {
    const on = subtitle.source?.linedUpOn;
    if (!on) return false;
    const a = subtitle.attachment;
    const ep = a.kind === 'episode' ? this.episodeOf(a) : undefined;
    const key = ep ? this.opts.discKey(ep.discId) : null;
    const now = ep && key !== null ? { discKey: key, playlistId: ep.playlistId, fromMs: partOf(ep).part?.fromMs } : { discKey: a.discKey, playlistId: a.playlistId, fromMs: on.fromMs };
    return on.discKey !== now.discKey || on.playlistId !== now.playlistId || on.fromMs !== now.fromMs;
  }

  /**
   * A release upload's file has landed: lines it up with its episode's disc in the queue, together with the other ASS
   * tracks of the same release file. `urgent` (the owner's upload, like the Find fansubs button) goes ahead of the
   * nightly work and doesn't wait for the discs to be idle, and hurries a waiting line-up of the same file; otherwise
   * (one left from before a restart) it waits like the nightly pass while a disc is read or a level encodes. An SRT
   * track is shown at once at the release's own timing.
   */
  lineUpRelease(subtitleId: string, opts: { urgent?: boolean } = {}): void {
    const urgent = opts.urgent === true;
    const s = this.opts.store.get(subtitleId);
    if (!s || !isRelease(s) || s.fileSize === 0) return;
    if (isSrt(s)) {
      this.place(s, NOT_ASS, this.target(s) ?? this.attachedOn(s));
      return;
    }
    const file = { discKey: s.attachment.discKey, fileName: s.source.fileName, fileSize: s.source.fileSize };
    const key = `release:${file.discKey}:${file.fileSize}:${file.fileName}`;
    // a line-up of the same file still waiting takes this track too (hurried when this one is the owner's upload);
    // one already running may have missed it
    const waiting = this.queue.find((j) => j.key === key);
    if (waiting) {
      if (urgent && !waiting.urgent) this.promote(key);
      return;
    }
    if (urgent && this.active?.key === key && !this.active.urgent && this.active.wake) {
      // still waiting for the disc to be idle: hurry it; its run takes this track
      this.active.urgent = true;
      this.active.wake.abort();
      return;
    }
    this.enqueue(key, urgent, null, (job) => this.lineUpFile(file, job), undefined, false).catch((e: unknown) => {
      if (!this.closed) this.log(`fansubs: line-up of release upload ${subtitleId}: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  /** Lines a fansub or release upload up again from its original, on its episode's current disc and playlist. */
  async realign(subtitleId: string): Promise<StoredSubtitle | null> {
    const s = this.opts.store.get(subtitleId);
    if (!s || !(isFansub(s) || isRelease(s)) || this.opts.store.originalPath(subtitleId) === null) return null;
    const target = this.target(s);
    if (!target) return null;
    if (isSrt(s)) return this.place(s, NOT_ASS, target);
    const alignment = await this.alignOn(target, this.siblings(s), s);
    return alignment ? this.place(s, alignment, target) : null;
  }

  /** Goes back to the track as fetched or uploaded, unshifted. */
  useOriginal(subtitleId: string): StoredSubtitle | null {
    const s = this.opts.store.get(subtitleId);
    const original = s ? this.opts.store.originalPath(subtitleId) : null;
    if (!s || original === null) return null;
    if (isFansub(s)) return this.opts.store.replaceFile(subtitleId, readFileSync(original), { ...s.source, alignment: { kind: 'original' } });
    if (isRelease(s)) return this.opts.store.setReleaseAlignment(subtitleId, readFileSync(original), { kind: 'original' }, s.source.linedUpOn ?? this.attachedOn(s));
    return null;
  }

  /** The disc and playlist a subtitle's attachment names. */
  private attachedOn(s: StoredSubtitle): { discKey: string; playlistId: string } {
    return { discKey: s.attachment.discKey, playlistId: s.attachment.playlistId };
  }

  /**
   * The tracks lined up together with `s` (itself included), on the same disc key: a fansub's from the same Anime Tosho
   * file, a release upload's ASS tracks from the same release file (by name and size) that have their file.
   */
  private siblings(s: StoredSubtitle): StoredSubtitle[] {
    return this.opts.store.list().filter((o) => {
      if (o.attachment.discKey !== s.attachment.discKey) return false;
      if (isFansub(s)) return isFansub(o) && o.source.toshoFileId === s.source.toshoFileId;
      return isRelease(s) && isRelease(o) && o.source.fileName === s.source.fileName && o.source.fileSize === s.source.fileSize
        && o.fileSize > 0 && !isSrt(o);
    });
  }

  /**
   * Lines up the original with the most dialogue among `members` (a signs track has too little to go on), `first`'s
   * when none has more; null when the disc or the playlist's length can't be had.
   */
  private async alignOn(
    target: Pick<LineUpTarget, 'discId' | 'playlistId' | 'part'>, members: readonly StoredSubtitle[], first: StoredSubtitle, signal?: AbortSignal,
  ): Promise<FansubAlignment | null> {
    const disc = await this.opts.discs(target.discId);
    const duration = this.opts.durationMs(target.discId, target.playlistId);
    if (!disc || duration === null) return null;
    let base: string | null = null;
    let most = -1;
    for (const o of [first, ...members.filter((m) => m.id !== first.id)]) {
      const path = this.opts.store.originalPath(o.id);
      if (path === null) continue;
      const text = readFileSync(path, 'utf8');
      const n = dialogueIntervals(text).length;
      if (n > most) { base = text; most = n; }
    }
    if (base === null) return null;
    return this.aligner(disc, target.playlistId, duration, base, this.opts.decoder, signal, { log: this.log, ...(target.part ? { part: target.part } : {}) });
  }

  /** Writes a track retimed by `alignment` from its original, notes what it was lined up on, and follows its episode to `on`. */
  private place(s: StoredSubtitle, alignment: FansubAlignment, on: Pick<LineUpTarget, 'discKey' | 'playlistId' | 'part'>): StoredSubtitle | null {
    const { store } = this.opts;
    const original = store.originalPath(s.id);
    if (original === null) return null;
    const data = Buffer.from(retime(readFileSync(original, 'utf8'), alignment));
    const linedUpOn = { discKey: on.discKey, playlistId: on.playlistId, ...(on.part ? { fromMs: on.part.fromMs } : {}) };
    const done = isFansub(s) ? store.replaceFile(s.id, data, { ...s.source, alignment, linedUpOn })
      : isRelease(s) ? store.setReleaseAlignment(s.id, data, alignment, linedUpOn) : null;
    if (!done) return null;
    if (s.attachment.kind === 'episode' && (s.attachment.discKey !== on.discKey || s.attachment.playlistId !== on.playlistId || s.attachment.startMs !== on.part?.fromMs)) {
      const { startMs: _, ...rest } = s.attachment;
      return store.update(s.id, { attachment: { ...rest, discKey: on.discKey, playlistId: on.playlistId, ...(on.part ? { startMs: on.part.fromMs } : {}) } });
    }
    return done;
  }

  /**
   * The queued line-up of a release file's ASS tracks: one alignment from the track with the most dialogue, given to
   * every track of the file except one the owner set to its original timing. With no disc to line up on, or a line-up
   * that fails (the disc's audio won't decode), the tracks show at their own timing, marked for the owner.
   */
  private async lineUpFile(file: { discKey: string; fileName: string; fileSize: number }, job: Job): Promise<void> {
    await this.waitIdle(job);
    // the file's tracks as they are now: one that joined may since have been deleted or moved to another disc
    const s = this.opts.store.list().find((o) => isRelease(o) && o.attachment.discKey === file.discKey && o.source.fileName === file.fileName
      && o.source.fileSize === file.fileSize && o.fileSize > 0 && !isSrt(o));
    if (!s) return;
    const members = this.siblings(s);
    const target = this.target(s);
    let alignment: FansubAlignment = UNSURE;
    try {
      alignment = (target ? await this.alignOn(target, members, s, job.controller.signal) : null) ?? UNSURE;
    } catch (err) {
      if (job.controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // a disc whose audio won't decode: the tracks show at their own timing, marked for the owner
      this.log(`fansubs: line-up of release file ${file.fileName} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    job.controller.signal.throwIfAborted();
    for (const m of members) {
      const now = this.opts.store.get(m.id);
      if (!now || !isRelease(now) || now.source.alignment?.kind === 'original') continue;
      this.place(now, alignment, target ?? this.attachedOn(now));
    }
  }

  // --- the queue ---

  private find(key: string): Job | undefined {
    return this.active?.key === key ? this.active : this.queue.find((j) => j.key === key);
  }

  private promote(key: string): void {
    const at = this.queue.findIndex((j) => j.key === key);
    if (at < 0) return;
    const [job] = this.queue.splice(at, 1);
    job!.urgent = true;
    this.insert(job!);
  }

  /** Urgent jobs go after the other urgent ones, ahead of the rest. */
  private insert(job: Job): void {
    const before = job.urgent ? this.queue.findIndex((j) => !j.urgent) : -1;
    if (before < 0) this.queue.push(job);
    else this.queue.splice(before, 0, job);
  }

  /** Queues `run` under `key`; a job queued or running under the same key gives its answer instead, unless `join` is false. */
  private enqueue<T>(
    key: string, urgent: boolean, windowEndAt: number | null, run: (job: Job) => Promise<T>, signal?: AbortSignal, join = true,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new DOMException('closed', 'AbortError'));
    const existing = join ? this.find(key) : undefined;
    if (existing) return existing.promise as Promise<T>;
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    }
    let start!: () => void;
    const promise = new Promise<T>((resolve, reject) => {
      start = () => {
        // The queue moves on before the caller hears back, so a caller running the same title again starts a new run.
        const done = (): void => {
          this.active = null;
          this.pump();
        };
        run(job).then((v) => { done(); resolve(v); }, (e: unknown) => { done(); reject(e); });
      };
      controller.signal.addEventListener('abort', () => {
        // Dropped while it waited its turn.
        const at = this.queue.indexOf(job);
        if (at >= 0) {
          this.queue.splice(at, 1);
          reject(controller.signal.reason);
        }
      }, { once: true });
    });
    const job: Job = { key, urgent, windowEndAt, controller, promise, wake: null, start: () => start() };
    this.insert(job);
    this.pump();
    return promise;
  }

  /** Whether a job is running or waits to: other background work holds off while it does. */
  busy(): boolean {
    return this.active !== null || this.queue.length > 0;
  }

  private pump(): void {
    if (this.active || this.closed) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = job;
    job.start();
  }

  private nextWindowEnd(): number {
    const now = this.now();
    const end = new Date(now);
    end.setHours(this.windowEnd.hour, this.windowEnd.minute, 0, 0);
    if (end.getTime() <= now) end.setDate(end.getDate() + 1);
    return end.getTime();
  }

  private async nightlyPass(): Promise<void> {
    while (!this.closed && this.now() < this.nightlyEndAt) {
      const ids = this.opts.titles.catalogue().titles.map((t) => t.id).filter((id) => /^anilist:\d+(?:~split)?$/.test(id));
      const next = this.opts.state.due(ids, this.now()).find((id) => !this.tried.has(id));
      if (next === undefined) return;
      this.tried.add(next);
      try {
        await this.enqueue(next, false, this.nightlyEndAt, (job) => this.execute(job));
      } catch (e) {
        if (this.closed) return;
        this.log(`fansubs: ${next}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // --- one title ---

  private async longestPlaylist(discId: string): Promise<string | null> {
    const disc = await this.opts.discs(discId);
    if (!disc) return null;
    let best: { id: string; ms: number } | null = null;
    for (const f of (await disc.manifest()).files) {
      const id = /^BDMV\/PLAYLIST\/(\d{5})\.MPLS$/.exec(f.path)?.[1];
      const ms = id !== undefined ? this.opts.durationMs(discId, id) : null;
      if (id !== undefined && ms !== null && (!best || ms > best.ms)) best = { id, ms };
    }
    return best?.id ?? null;
  }

  private async execute(job: Job): Promise<FansubTitleState> {
    const { key: titleId } = job;
    const { state } = this.opts;
    const prev = state.title(titleId);
    let cur: FansubTitleState = { ...(prev ?? blank(titleId)), titleId, running: true };
    state.put(cur);
    const marks: FansubEpisodeMark[] = [];
    try {
      for (const unit of titleUnits(this.opts.titles.catalogue(), titleId)) {
        const line = await this.runUnit(titleId, unit, job, (n, mark) => {
          marks.push(mark);
          cur = { ...cur, episodes: { ...cur.episodes, [`${unit.seasonId}#${n}`]: mark } };
          state.put(cur);
        });
        if (line) {
          cur = { ...cur, seasons: { ...cur.seasons, [unit.seasonId]: line } };
          state.put(cur);
        }
      }
    } catch (e) {
      cur = { ...cur, running: false };
      state.put(cur);
      if (e instanceof WindowClosed) return cur;
      throw e;
    }
    // A run where any episode met an unreachable service stays due: the next night tries again.
    const unavailable = marks.some((m) => m.reason === 'service-unavailable');
    cur = unavailable
      ? { ...cur, running: false }
      : { ...cur, running: false, lastRunAt: this.now(), nothingFound: !marks.some((m) => m.status === 'attached') };
    state.put(cur);
    return cur;
  }

  /** The nightly pass waits while a disc is read or a level encodes, and gives up at the window's end. */
  private async waitIdle(job: Job): Promise<void> {
    const { signal } = job.controller;
    signal.throwIfAborted();
    // urgency is read each time round: the owner's button can raise it during the wait
    while (!job.urgent) {
      if (job.windowEndAt !== null && this.now() >= job.windowEndAt) throw new WindowClosed();
      if (!this.opts.activity.busy() && !this.opts.encoding()) return;
      const wake = new AbortController();
      job.wake = wake;
      try {
        await this.sleep(IDLE_STEP_MS, AbortSignal.any([signal, wake.signal]));
      } catch (e) {
        if (signal.aborted || !wake.signal.aborted) throw e;
      } finally {
        job.wake = null;
      }
    }
  }

  private async runUnit(
    titleId: string, unit: Unit, job: Job, mark: (episode: number, m: FansubEpisodeMark) => void,
  ): Promise<FansubSeasonLine | null> {
    const { seadex, tosho, state } = this.opts;
    const paced = pacedOf(job);
    const all = (m: FansubEpisodeMark): null => {
      for (const e of unit.episodes) mark(e.number, m);
      return null;
    };
    let episodes = unit.episodes;
    if (unit.season === null) {
      const playlistId = await this.longestPlaylist(episodes[0]!.discId);
      if (playlistId === null) {
        this.log(`fansubs: ${titleId}: the movie's disc can't be read`);
        return null;
      }
      episodes = [{ ...episodes[0]!, playlistId }];
    }

    let entry;
    try {
      entry = await seadex.entry(unit.alId, paced);
    } catch (e) {
      if (!isServiceError(e)) throw e;
      this.log(`fansubs: ${titleId}: SeaDex: ${(e as Error).message}`);
      return all({ status: 'not-found', reason: 'service-unavailable' });
    }
    if (!entry) return all({ status: 'not-found', reason: 'no-release' });
    const ranked = rankReleases(entry);
    const line = (used: readonly Candidate[]): FansubSeasonLine => ({
      bestGroup: ranked.find((r) => r.rank === 'best')?.release.group ?? null,
      usedGroups: used.filter((c, i) => used.findIndex((o) => o.seadex.group === c.seadex.group && o.rank === c.rank) === i)
        .map((c) => ({ group: c.seadex.group, rank: c.rank })),
    });

    // Each release on Anime Tosho by hash, best first, until every episode is covered.
    let serviceDown = false;
    const looked = new Map<SeaDexRelease, LookedUp>();
    const lookUp = async (r: SeaDexRelease): Promise<LookedUp> => {
      if (looked.has(r)) return looked.get(r)!;
      let release: LookedUp = null;
      try {
        release = await tosho.byHash(r.infoHash!, paced);
      } catch (e) {
        if (!isServiceError(e)) throw e;
        serviceDown = true;
        release = 'down';
        this.log(`fansubs: ${titleId}: Anime Tosho: ${(e as Error).message}`);
      }
      looked.set(r, release);
      return release;
    };
    const languages = state.languages();
    const numbers = episodes.map((e) => e.number);
    const candidates: Candidate[] = [];
    // The first release Anime Tosho couldn't be asked about: an episode chosen from a lesser one waits for the next run.
    let firstDown = Infinity;
    for (const [i, r] of ranked.entries()) {
      if (choosePerEpisode(candidates, numbers, unit.season, languages).size === numbers.length) break;
      const release = await lookUp(r.release);
      if (release === 'down') firstDown = Math.min(firstDown, i);
      else if (release) candidates.push({ release, seadex: r.release, rank: r.rank });
    }
    const choices = choosePerEpisode(candidates, numbers, unit.season, languages);

    const used: Candidate[] = [];
    for (const ep of episodes) {
      await this.waitIdle(job);
      // the owner's release upload, or a release the owner chose, stands for the episode: nothing is fetched, attached, replaced or deleted there
      if (this.holdsRelease(titleId, unit, ep) || this.holdsChosen(titleId, unit, ep)) {
        mark(ep.number, { status: 'attached' });
        continue;
      }
      const choice = choices.get(ep.number);
      if (!choice) {
        mark(ep.number, { status: 'not-found', reason: serviceDown ? 'service-unavailable' : candidates.length === 0 ? 'no-release' : 'no-tracks' });
        continue;
      }
      if (ranked.findIndex((r) => r.release === choice.candidate.seadex) > firstDown) {
        mark(ep.number, { status: 'not-found', reason: 'service-unavailable' });
        continue;
      }
      const m = await this.episode(titleId, unit, ep, choice, ranked.map((r) => r.release), lookUp, job);
      if (m.status === 'attached') used.push(choice.candidate);
      mark(ep.number, m);
    }
    return line(used);
  }

  /** Whether an episode (a movie's playlist) holds a release upload, lined up or not, its file landed or still on its way. */
  private holdsRelease(titleId: string, unit: Unit, ep: UnitEpisode): boolean {
    return this.opts.store.releases().some((s) => this.onEpisode(s, titleId, unit, ep));
  }

  /** Whether an episode (a movie's playlist) holds tracks of a release the owner chose for it. */
  private holdsChosen(titleId: string, unit: Unit, ep: UnitEpisode): boolean {
    return this.opts.store.list().some((s) => isFansub(s) && s.source.chosen === true && this.onEpisode(s, titleId, unit, ep));
  }

  /**
   * Whether a subtitle is attached to this episode of the title, or to the movie. An episode matches by season and
   * number under any id of the same series (`sameSeries`): the raw series id fansubs and uploads store, or a display
   * title's, so a spin-off's run finds what the combined title attached and the other way round.
   */
  private onEpisode(s: StoredSubtitle, titleId: string, unit: Unit, ep: UnitEpisode): boolean {
    const a = s.attachment;
    if (a.titleId === undefined) return false;
    if (unit.season === null) return a.kind === 'chapter' && a.titleId === titleId;
    return a.kind === 'episode' && a.seasonId === unit.seasonId && a.episode === ep.number && sameSeries(this.opts.titles.catalogue(), a.titleId, titleId);
  }

  /** The files of `release` for one episode, best first; a movie's main file. */
  private filesFor(release: ToshoRelease, unit: Unit, episode: number): ToshoFile[] {
    if (unit.season === null) {
      const f = mainFile(release.files);
      return f ? [f] : [];
    }
    const season = unit.season;
    return release.files.filter((f) => {
      const n = episodeOfFile(f.name);
      return n !== null && seasonEpisode(n, season) === episode;
    });
  }

  /** The fonts of a file's pack; when it has none on Anime Tosho, the same group's other release's pack for the episode. */
  private async fonts(
    unit: Unit, episode: number, choice: EpisodeChoice, releases: readonly SeaDexRelease[],
    lookUp: (r: SeaDexRelease) => Promise<LookedUp>, job: Job,
  ): Promise<{ name: string; data: Buffer }[] | 'missing' | 'down'> {
    const paced = pacedOf(job);
    let down = false;
    const pack = async (fileId: number): Promise<{ name: string; data: Buffer }[] | null> => {
      const url = this.opts.tosho.fontPackUrl(fileId);
      try {
        return await fontsIn7z(await this.opts.cache.get(url, () => this.opts.tosho.download(url, paced, PACK_DOWNLOAD_BYTES)));
      } catch (e) {
        if (job.controller.signal.aborted) throw e;
        if (isServiceError(e)) down = true;
        if (!(e instanceof NotFoundOnTosho)) this.log(`fansubs: font pack of file ${fileId}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    };
    const own = await pack(choice.file.id);
    if (own) return own;
    for (const r of releases) {
      if (r === choice.candidate.seadex || r.group !== choice.candidate.seadex.group || r.infoHash === null) continue;
      const release = await lookUp(r);
      if (release === 'down') down = true;
      for (const f of release && release !== 'down' ? this.filesFor(release, unit, episode) : []) {
        const fonts = await pack(f.id);
        if (fonts) return fonts;
      }
    }
    // A pack Anime Tosho couldn't serve may be there next time: not the same as none at all.
    return down ? 'down' : 'missing';
  }

  /**
   * Fetches, lines up and attaches one episode's tracks, replacing its earlier fansubs. With `chosen` (the owner chose
   * the release and the episode) every track of the choice is fetched, a deleted one too, each is timed as `chosen`
   * says and marked as chosen.
   */
  private async episode(
    titleId: string, unit: Unit, ep: UnitEpisode, choice: EpisodeChoice, releases: readonly SeaDexRelease[],
    lookUp: (r: SeaDexRelease) => Promise<LookedUp>, job: Job, chosen?: FansubPickTiming,
  ): Promise<FansubEpisodeMark> {
    const { store, state, tosho, cache } = this.opts;
    const { signal } = job.controller;
    const paced = pacedOf(job);
    const discKey = this.opts.discKey(ep.discId);
    if (discKey === null) return { status: 'not-found', reason: 'no-release' };

    const tracks = chosen ? choice.tracks : choice.tracks.filter((t) => !state.isDeleted(choice.file.id, t.track));
    const fetched: { track: ToshoTrack; text: string }[] = [];
    let tooLarge = false;
    for (const track of tracks) {
      try {
        const text = await fetchTrack(cache, tosho, track, paced);
        if (text === '') this.log(`fansubs: track ${track.track} of file ${choice.file.id} is empty; skipped`);
        else fetched.push({ track, text });
      } catch (e) {
        signal.throwIfAborted();
        // a track Anime Tosho couldn't serve now: the episode keeps what it has and waits for the next run
        if (isServiceError(e)) return { status: 'not-found', reason: 'service-unavailable' };
        if (e instanceof TooLargeArchive) tooLarge = true;
        else if (!(e instanceof NotFoundOnTosho)) this.log(`fansubs: track ${track.track} of file ${choice.file.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (fetched.length === 0) return { status: 'not-found', reason: tooLarge ? 'too-large' : 'no-tracks' };

    const packed = await this.fonts(unit, ep.number, choice, releases, lookUp, job);
    if (packed === 'down') return { status: 'not-found', reason: 'service-unavailable' };
    const fonts = packed === 'missing' ? null : packed;
    const main = mostDialogue(fetched);
    const { part } = partOf(ep);
    const disc = await this.opts.discs(ep.discId);
    const duration = this.opts.durationMs(ep.discId, ep.playlistId);
    const alignment: FansubAlignment = chosen?.kind === 'own' ? { kind: 'original' }
      : disc && duration !== null
        ? await this.aligner(disc, ep.playlistId, duration, main.text, this.opts.decoder, signal, { log: this.log, ...partOf(ep) })
        : UNSURE;
    signal.throwIfAborted();

    // an episode is stored under the raw series that holds its season (a spin-off's `seriesId`, the later series of a
    // joined title), as every attachment is
    const attachment: SubtitleAttachment = unit.season === null
      ? { kind: 'chapter', discKey, playlistId: ep.playlistId, chapter: 0, titleId }
      : { kind: 'episode', discKey, playlistId: ep.playlistId, titleId: unit.seriesId, seasonId: unit.seasonId, episode: ep.number, ...(part ? { startMs: part.fromMs } : {}) };
    // The episode's earlier fansubs make way for the new ones; the owner's edits to a track carry over to its new copy.
    // A release upload made on the episode while its tracks were fetched: it is left alone all the same. From here to
    // the last `createFansub` nothing awaits, so none can arrive unseen.
    if (this.holdsRelease(titleId, unit, ep)) return { status: 'attached' };
    // Only fansubs: an owner's upload, a release upload above all, is never deleted here.
    const earlier = store.list().filter((s): s is StoredSubtitle & { source: FansubSource } => isFansub(s) && this.onEpisode(s, titleId, unit, ep));
    const kept = new Map(earlier.map((s) => [trackKey(s.source.toshoFileId, s.source.track), s]));
    const files = fetched.map(({ track, text }) => ({ track, data: Buffer.from(retime(text, alignment)), original: Buffer.from(text) }));
    const fit = store.fansubSwap(earlier.map((s) => s.id), files, fonts ?? []);
    if (fit.keep > fit.room && fit.swap > fit.room) {
      this.log(`fansubs: the fansub store is full; file ${choice.file.id} left out`);
      return { status: 'not-found', reason: 'too-large' };
    }
    // New first, old after, so a failure keeps the old; only when the budget can't hold both for a moment do the old go first.
    const oldFirst = fit.keep > fit.room;
    if (oldFirst) for (const s of earlier) store.delete(s.id);
    const made: string[] = [];
    try {
      for (const { track, data, original } of files) {
        const trackName = track.name || languageName(track.language);
        const was = kept.get(trackKey(choice.file.id, track.track));
        const source: FansubSource = {
          kind: 'fansub', group: choice.candidate.seadex.group, tracker: choice.candidate.seadex.tracker, rank: choice.candidate.rank,
          toshoFileId: choice.file.id, track: track.track, trackName, alignment, linedUpOn: { discKey, playlistId: ep.playlistId, ...(part ? { fromMs: part.fromMs } : {}) },
          ...(chosen ? { chosen: true as const } : {}),
        };
        made.push(store.createFansub(
          {
            name: was?.name ?? `${choice.candidate.seadex.group} · ${trackName}`, language: was?.language ?? languageTag(track.language),
            // a chosen release states its timing whole: no move is carried over from the tracks it replaces
            offsetMs: chosen ? (chosen.kind === 'own' ? chosen.offsetMs : 0) : was?.offsetMs ?? 0, attachment, source, ...(fonts === null ? { fontsMissing: true } : {}),
          },
          { name: `${choice.file.id}-${track.track}.ass`, data, original },
          fonts ?? [],
        ).id);
      }
    } catch (e) {
      for (const id of made) store.delete(id);
      if (!(e instanceof TooLargeError)) throw e;
      this.log(`fansubs: the fansub store is full; file ${choice.file.id} left out`);
      return { status: 'not-found', reason: 'too-large' };
    }
    if (!oldFirst) for (const s of earlier) store.delete(s.id);
    return { status: 'attached' };
  }
}
