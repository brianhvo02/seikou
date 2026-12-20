/**
 * A viewer's own Anime Tosho pick (spec 2026-10-23-fansubs-design): one track of a file, fetched with its file's font pack, lined up with the
 * episode the viewer plays and kept by `PickStore` (never in the subtitle store) for 30 days after its last use, within
 * the picks' byte budget. Original code.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FansubAlignment, FansubPick, FansubPickRequest, FansubPickTiming } from '@seikou/nas/nas-api';
import { isCode, replaceAtomically } from '@seikou/titles/atomic-json';
import type { AudioDecoder } from '@seikou/fansubs/audio-decoder';
import type { LevelDiscSource } from '../levels/level-discs';
import { align } from '@seikou/fansubs/align';
import { fontsIn7z } from '@seikou/fansubs/archive';
import { languageTag, normalizeLanguage } from '@seikou/fansubs/choose';
import type { FansubDiscs } from './disc-lookup';
import type { FetchCache } from '@seikou/fansubs/fetch-cache';
import { PickStore } from '@seikou/fansubs/pick-store';
import { retime } from '@seikou/fansubs/retime';
import { NotFoundOnTosho, PACK_DOWNLOAD_BYTES } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoRelease, ToshoTrack } from '@seikou/fansubs/tosho';
import type { PacedOptions } from '@seikou/titles/pacer';
import { fetchTrack, languageName, mostDialogue } from '@seikou/fansubs/tracks';

const SWEEP_EVERY_MS = 3_600_000;
const HOUR_MS = 3_600_000;
/** Picks one person may start in a rolling hour; one the NAS already keeps doesn't count. */
export const PICKS_PER_HOUR = 20;
/** Files whose release the picks remember, newest kept. */
const MAX_FILES = 20_000;
const FONT_NAME = /^[^/\\\0]{1,255}$/;
const UNSURE: FansubAlignment = { kind: 'none', reason: 'low-confidence' };

/** Past the person's hourly limit. */
export class TooManyPicks extends Error {
  override name = 'TooManyPicks';
}

/** The file or track isn't one the picks know of, or has nothing in it. */
export class PickNotFound extends Error {
  override name = 'PickNotFound';
  constructor(readonly reason: 'unknown-file' | 'unknown-track' | 'empty') {
    super(reason);
  }
}

/** How far a pick being made has got: fetching its track, fonts and listing, or lining the track up. */
export type PickStage = 'downloading' | 'lining-up';

/** How one call of `FansubPicks.pick` asks for its pick. */
export interface PickOptions {
  /** Counts a new pick against the person's hourly limit; default true. A joined build never counts again. */
  readonly count?: boolean;
  /** The file's release when the caller already has it: its listing isn't asked of Anime Tosho again. */
  readonly release?: ToshoRelease;
  /** Aborting it drops the pick's paced calls while they wait, once every caller sharing the pick has aborted. */
  readonly signal?: AbortSignal;
  /** An interactive pick: its requests start ahead of background ones, and batches hold back while it builds; default true. */
  readonly urgent?: boolean;
}

/** A pick being made, shared by every caller asking for it meanwhile. */
interface Build {
  readonly work: Promise<FansubPick>;
  /** Read by the pacer at each request: a joining interactive caller makes the rest of the build urgent. */
  readonly paced: { urgent: boolean; signal: AbortSignal };
  readonly abort: AbortController;
  /** Some caller has no signal: the build never aborts. */
  keep: boolean;
  readonly signals: AbortSignal[];
}

/** What `FansubPicks` needs: the data volume, the Anime Tosho client and download cache, and the discs to line a track up on. */
export interface FansubPicksOptions {
  /** The server's data volume; picks live under `<dataDir>/fansubs/`. */
  readonly dataDir: string;
  /** Anime Tosho's feed and storage. */
  readonly tosho: Tosho;
  /** The download cache for track files and font packs. */
  readonly cache: FetchCache;
  /** Opens a disc's files by id for its audio; null when the disc is not listed. */
  readonly discs: (discId: string) => Promise<LevelDiscSource | null>;
  /** Disc keys and playlist lengths. */
  readonly lookup: FansubDiscs;
  /** Decodes disc audio for the line-up. */
  readonly decoder: AudioDecoder;
  /** `FANSUB_PICKS_BYTES`: what the picks may hold in all, 2 GB by default. */
  readonly maxBytes?: number;
  /** The clock in milliseconds since the epoch; default `Date.now`. */
  readonly now?: () => number;
  /** Receives warnings; default `console.warn`. */
  readonly log?: (message: string) => void;
}

/** The default byte budget of the picks, 2 GB. */
export const PICKS_LIMIT_BYTES = 2_000_000_000;

/** `p.<fileId>.<track>.<discKey>.<playlistId>`, hashed to 16 hex. */
export function pickId(req: FansubPickRequest): string {
  const part = req.part ? `.${req.part.fromMs}.${req.part.toMs}` : '';
  return createHash('sha256').update(`p.${req.fileId}.${req.track}.${req.discKey}.${req.playlistId}${part}`).digest('hex').slice(0, 16);
}

/** Whether a kept pick is timed as `timing` asks: on its own timing with that offset, or lined up. */
function timedAs(kept: FansubPick, timing: FansubPickTiming): boolean {
  const own = kept.source.alignment.kind === 'original';
  return timing.kind === 'own' ? own && kept.offsetMs === timing.offsetMs : !own;
}

const isAss = (t: ToshoTrack): boolean => /^(ASS|SSA)$/i.test(t.format);
/** `GroupA` from `[GroupA] Starfall Wanderer …`. */
const groupOf = (title: string): string | null => /^\s*\[([^\]]{1,100})\]/.exec(title)?.[1]?.trim() || null;

/**
 * A viewer's own Anime Tosho picks: fetches a track and its fonts, lines the track up with the playing episode, keeps the
 * result in a `PickStore`, and limits each person to `PICKS_PER_HOUR` new picks. Rejects with `TooManyPicks` or `PickNotFound`.
 */
export class FansubPicks {
  private readonly store: PickStore;
  private readonly filesFile: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  /** File id to the id of its release on Anime Tosho, learnt from the releases a viewer opened. */
  private readonly releaseOf = new Map<number, number>();
  private readonly started = new Map<string, number[]>();
  private readonly building = new Map<string, Build>();
  private readonly stages = new Map<string, PickStage>();
  /** Ids of the builds an interactive caller waits on. */
  private readonly interactive = new Set<string>();
  /** Conditions waited on; each is checked again whenever the interactive builds change, and dropped once it holds. */
  private readonly waiters = new Set<() => boolean>();
  private sweptAt = 0;

  constructor(private readonly opts: FansubPicksOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.warn(m));
    this.filesFile = join(opts.dataDir, 'fansubs', 'pick-files.json');
    mkdirSync(join(opts.dataDir, 'fansubs'), { recursive: true, mode: 0o700 });
    try {
      const saved: unknown = JSON.parse(readFileSync(this.filesFile, 'utf8'));
      if (Array.isArray(saved)) {
        for (const e of saved) if (Array.isArray(e) && Number.isInteger(e[0]) && Number.isInteger(e[1])) this.releaseOf.set(e[0] as number, e[1] as number);
      }
    } catch (err) {
      if (!isCode(err, 'ENOENT') && !(err instanceof SyntaxError)) throw err;
    }
    this.store = new PickStore(opts.dataDir, { maxBytes: opts.maxBytes ?? PICKS_LIMIT_BYTES, now: this.now, building: (id) => this.building.has(id) });
    this.sweptAt = this.now();
  }

  /** A release a viewer opened: its files can be picked from now on. */
  noteRelease(release: ToshoRelease): void {
    let changed = false;
    for (const f of release.files) {
      if (this.releaseOf.get(f.id) === release.id) continue;
      this.releaseOf.delete(f.id);
      this.releaseOf.set(f.id, release.id);
      changed = true;
    }
    if (!changed) return;
    for (const id of this.releaseOf.keys()) {
      if (this.releaseOf.size <= MAX_FILES) break;
      this.releaseOf.delete(id);
    }
    replaceAtomically(this.filesFile, JSON.stringify([...this.releaseOf]));
  }

  /**
   * The pick, from what the NAS keeps or fetched and lined up now (a new one counted against `personId`'s hourly limit
   * unless `opts.count` is false). A call for a pick already being made joins it. A request with a `timing` the kept
   * pick doesn't have makes the pick again in its place: the picks are shared, so everyone's next use is timed so.
   */
  async pick(personId: string, req: FansubPickRequest, opts: PickOptions = {}): Promise<FansubPick> {
    this.sweep();
    opts.signal?.throwIfAborted();
    const id = pickId(req);
    const kept = this.store.get(id);
    if (kept && (req.timing === undefined || timedAs(kept.subtitle, req.timing))) {
      this.store.touch(id);
      return kept.subtitle;
    }
    const running = this.building.get(id);
    if (running?.abort.signal.aborted) {
      // a stopped build can't be joined: once it has settled, the pick is kept or made afresh
      await running.work.catch(() => {});
      return this.pick(personId, req, opts);
    }
    if (running) {
      this.join(id, running, opts);
      const made = await running.work;
      // the build under way was asked for with another timing: this request's is made once that one is kept
      return req.timing === undefined || timedAs(made, req.timing) ? made : this.pick(personId, req, opts);
    }
    const abort = new AbortController();
    const paced = { urgent: false, signal: abort.signal };
    const build: Build = {
      work: this.build(id, personId, req, paced, opts).finally(() => {
        this.building.delete(id);
        this.stages.delete(id);
        this.interactive.delete(id);
        this.recheck();
      }),
      paced, abort, keep: false, signals: [],
    };
    this.building.set(id, build);
    this.join(id, build, opts);
    return build.work;
  }

  /** Where the pick of `req` is: being made (its stage), kept by the NAS (`ready`), or neither (`none`). */
  status(req: FansubPickRequest): PickStage | 'ready' | 'none' {
    const id = pickId(req);
    if (this.building.has(id)) return this.stages.get(id) ?? 'downloading';
    return this.store.get(id) ? 'ready' : 'none';
  }

  /** How many picks an interactive caller is waiting on. */
  interactiveBuilding(): number {
    return this.interactive.size;
  }

  /** Resolves once no interactive pick is being made (at once when none is). */
  whenNoInteractive(): Promise<void> {
    return this.until(() => this.interactive.size === 0);
  }

  /** Counts one pick against `personId`'s hourly limit; throws `TooManyPicks` past it. */
  countPick(personId: string): void {
    this.count(personId);
  }

  /** The pick's lined-up file, or null; a use keeps it another 30 days. */
  filePath(id: string): string | null {
    return this.store.filePath(id);
  }

  /** The path of one of the pick's fonts, or null when it has no such font. */
  fontPath(id: string, name: string): string | null {
    return this.store.fontPath(id, name);
  }

  /** A caller joins a build: an interactive one makes it urgent, and only an abort of every caller's signal aborts it. */
  private join(id: string, build: Build, opts: PickOptions): void {
    if (opts.urgent ?? true) {
      build.paced.urgent = true;
      this.interactive.add(id);
      this.recheck();
    }
    const signal = opts.signal;
    if (!signal) {
      build.keep = true;
      return;
    }
    build.signals.push(signal);
    signal.addEventListener('abort', () => {
      if (!build.keep && build.signals.every((s) => s.aborted)) build.abort.abort(signal.reason);
    }, { once: true });
  }

  /** Resolves once `holds` is true (at once when it is), or rejects with the signal's reason once it aborts. */
  private until(holds: () => boolean, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (holds()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        if (!holds()) return false;
        signal?.removeEventListener('abort', abort);
        resolve();
        return true;
      };
      const abort = (): void => {
        this.waiters.delete(check);
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.waiters.add(check);
    });
  }

  private recheck(): void {
    for (const check of [...this.waiters]) if (check()) this.waiters.delete(check);
  }

  private async build(id: string, personId: string, req: FansubPickRequest, paced: PacedOptions, opts: PickOptions): Promise<FansubPick> {
    const { cache } = this.opts;
    // A background build sends no request while an interactive pick is being made, unless a join has made it interactive.
    const turn = (): Promise<void> => this.until(() => paced.urgent === true || this.interactive.size === 0, paced.signal);
    const tosho: Tosho = {
      ...this.opts.tosho,
      byId: async (...a) => (await turn(), this.opts.tosho.byId(...a)),
      download: async (...a) => (await turn(), this.opts.tosho.download(...a)),
    };
    let release = opts.release ?? null;
    if (!release) {
      const releaseId = this.releaseOf.get(req.fileId);
      if (releaseId === undefined) throw new PickNotFound('unknown-file');
      release = await tosho.byId(releaseId, paced);
    }
    const file = release?.files.find((f) => f.id === req.fileId);
    if (!release || !file) throw new PickNotFound('unknown-file');
    const track = file.tracks.find((t) => t.track === req.track && isAss(t));
    if (!track) throw new PickNotFound('unknown-track');
    if (opts.count !== false) this.count(personId);

    this.stages.set(id, 'downloading');
    const text = await fetchTrack(cache, tosho, track, paced);
    if (text === '') throw new PickNotFound('empty');
    // The file's tracks share the offset of the one with the most dialogue: a picked signs track lines up by its Full.
    const own = req.timing?.kind === 'own' ? req.timing : null;
    const siblings: { text: string }[] = [{ text }];
    for (const t of own ? [] : file.tracks) {
      if (t === track || !isAss(t) || normalizeLanguage(t.language) !== normalizeLanguage(track.language)) continue;
      try {
        siblings.push({ text: await fetchTrack(cache, tosho, t, paced) });
      } catch (e) {
        this.log(`fansub pick: track ${t.track} of file ${file.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    let fonts: { name: string; data: Buffer }[] | null = null;
    const packUrl = tosho.fontPackUrl(file.id);
    try {
      fonts = (await fontsIn7z(await cache.get(packUrl, () => tosho.download(packUrl, paced, PACK_DOWNLOAD_BYTES)))).filter((f) => FONT_NAME.test(f.name) && f.name !== '.' && f.name !== '..');
    } catch (e) {
      if (!(e instanceof NotFoundOnTosho)) this.log(`fansub pick: font pack of file ${file.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
    paced.signal?.throwIfAborted();
    if (!own) this.stages.set(id, 'lining-up');
    const alignment: FansubAlignment = own ? { kind: 'original' } : await this.alignOn(req, mostDialogue(siblings).text);

    const trackName = track.name || languageName(track.language);
    const group = groupOf(release.title);
    const data = Buffer.from(retime(text, alignment));
    const byName = new Map((fonts ?? []).map((f) => [f.name, f.data]));
    const subtitle: FansubPick = {
      id, pick: true, name: group ? `${group} · ${trackName}` : trackName, language: languageTag(track.language), offsetMs: own?.offsetMs ?? 0,
      fileName: `${file.id}-${track.track}.ass`, fileSize: data.length, fonts: [...byName].map(([name, d]) => ({ name, size: d.length })),
      attachment: { kind: 'chapter', discKey: req.discKey, playlistId: req.playlistId, chapter: 0 }, uploadedAt: this.now(),
      // what SeaDex makes of the release isn't asked here: a pick is the viewer's own
      source: {
        kind: 'fansub', group: group ?? '', tracker: '', rank: 'other', toshoFileId: file.id, track: track.track, trackName, alignment,
        linedUpOn: { discKey: req.discKey, playlistId: req.playlistId, ...(req.part ? { fromMs: req.part.fromMs } : {}) },
      },
      ...(fonts === null ? { fontsMissing: true } : {}),
    };
    return this.store.put(subtitle, data, byName);
  }

  /** Lined up on the first copy of the disc whose playlist can be read; unsure when none can. */
  private async alignOn(req: FansubPickRequest, main: string): Promise<FansubAlignment> {
    const { lookup } = this.opts;
    for (const discId of lookup.discIds(req.discKey)) {
      const durationMs = lookup.durationMs(discId, req.playlistId);
      const disc = durationMs === null ? null : await this.opts.discs(discId);
      if (disc && durationMs !== null) return align(disc, req.playlistId, durationMs, main, this.opts.decoder, undefined, { log: this.log, ...(req.part ? { part: req.part } : {}) });
    }
    return UNSURE;
  }

  private count(personId: string): void {
    const now = this.now();
    const recent = (this.started.get(personId) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length >= PICKS_PER_HOUR) {
      this.started.set(personId, recent);
      throw new TooManyPicks('too many picks');
    }
    recent.push(now);
    this.started.set(personId, recent);
  }

  /** Removes old and damaged picks; at start and then at most hourly. */
  private sweep(): void {
    const now = this.now();
    if (now - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = now;
    this.store.sweep();
  }
}
