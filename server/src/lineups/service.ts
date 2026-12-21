// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Lines the library's paired episodes up: one pair at a time, an asked pair before the night's, the night's only
 * while the NAS is otherwise idle, each answer kept so it is found once.
 */
import { checkLineUpLength, lineUp, LineUpError, MAX_LINE_UP_MS, type Fingerprints } from '@seikou/lineup';
import type { OtherReleaseLineUp, ReleasePair, ReleaseSide } from '@seikou/nas/nas-api';
import type { Catalogue } from '@seikou/titles/catalogue';
import { releasePairs } from '@seikou/titles/release-pairs';
import type { DiscInfo } from '../levels/level-version';
import { fingerprintSide, sideStamp, type VideoDecode } from './ffmpeg-fingerprint';
import { pairKey, type LineUpStore } from './store';
import { stretchPieces } from './stretch';

/** The nightly pass polls this often for an idle NAS. */
const IDLE_STEP_MS = 30_000;
/** A scan that ends by day starts nothing: the night begins at 18:00. */
const NIGHT_STARTS_MIN = 18 * 60;
/** How long a disc's navigation files, once read, serve the pairs that follow, and how many discs' are kept. */
const DISC_KEPT_MS = 60_000;
const DISCS_KEPT = 8;
/** A pair's key serves the night's pass and the counts this long: a disc replaced in place gets its new key without a rescan. */
const KEY_KEPT_MS = 10 * 60_000;
/** Asked pairs waiting beyond this many give way, the oldest first: they stay pending for the night. */
const MAX_ASKED = 16;
/** Two episodes whose lengths differ by more than this many seconds are not lined up. */
const MAX_LENGTH_DIFFERENCE_S = 300;

/** How the service reads a side of a pair: what its fingerprints depend on, and the fingerprints. */
export interface SideReader {
  /** The side's stamp (it changes when a clip does) and its length in seconds, with no decode. Rejects when the disc or playlist is gone. */
  plan(side: ReleaseSide): Promise<{ stamp: string; durationS: number }>;
  /** The side's fingerprints; rejects with the signal's reason when aborted. */
  fingerprint(side: ReleaseSide, signal: AbortSignal): Promise<Fingerprints>;
}

/**
 * A `SideReader` over the library's discs, decoding with ffmpeg. `disc` answers null for a disc the library no longer
 * has. A disc's navigation files, once read, serve for a minute (the eight discs read last): a pair's job reads each
 * disc once, and a season's pairs share them. A stamp still looks at the clips each time.
 */
export function discSides(o: { disc: (discId: string) => Promise<DiscInfo | null>; ffmpegPath: string; decode: VideoDecode; now?: () => number }): SideReader {
  const now = o.now ?? Date.now;
  const read = new Map<string, { at: number; disc: Promise<DiscInfo | null> }>();
  const load = (discId: string): Promise<DiscInfo | null> => {
    const kept = read.get(discId);
    if (kept && now() - kept.at < DISC_KEPT_MS) return kept.disc;
    const disc = o.disc(discId);
    read.delete(discId);
    read.set(discId, { at: now(), disc });
    // a failed read, or a disc that is gone, is asked for again
    void disc.then((d) => d === null && read.get(discId)?.disc === disc && read.delete(discId), () => read.get(discId)?.disc === disc && read.delete(discId));
    for (const id of read.keys()) {
      if (read.size <= DISCS_KEPT) break;
      read.delete(id);
    }
    return disc;
  };
  const open = async (side: ReleaseSide): Promise<DiscInfo> => {
    const disc = await load(side.discId);
    if (!disc) throw new Error(`line-up: disc ${side.discId} is gone`);
    return disc;
  };
  return {
    async plan(side) {
      const disc = await open(side);
      const stretch = stretchPieces(disc, side);
      return { stamp: await sideStamp(disc, stretch), durationS: stretch.durationS };
    },
    async fingerprint(side, signal) {
      return fingerprintSide({ disc: await open(side), side, ffmpegPath: o.ffmpegPath, decode: o.decode, signal });
    },
  };
}

/** What `OtherReleaseService` needs. */
export interface OtherReleaseOptions {
  readonly store: LineUpStore;
  readonly sides: SideReader;
  readonly titles: { catalogue(): Catalogue };
  /** When each disc was last watched (ms), read once as a night starts: the night begins with the title watched last. */
  readonly watched: () => ReadonlyMap<string, number>;
  /** Whether a disc is being read (someone is watching). */
  readonly activity: { busy(): boolean };
  /** Whether other heavy work runs: a level encoding, a fansub job. */
  readonly busy: () => boolean;
  /** When the night's pass stops; 08:00 by default. */
  readonly windowEnd?: { readonly hour: number; readonly minute: number };
  readonly now?: () => number;
  /** Waits `ms`; rejects with the signal's reason when aborted. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Receives log lines (disc ids, never names); default none. */
  readonly log?: (message: string) => void;
}

interface Indexed {
  readonly byPlaying: Map<string, ReleasePair[]>;
  readonly byTitle: Map<string, { pairs: ReleasePair[]; refused: ReleasePair[] }>;
}

const sideId = (s: ReleaseSide): string => `${s.discId}/${s.playlistId}/${s.startS ?? ''}/${s.endS ?? ''}`;
const pairId = (p: ReleasePair): string => `${sideId(p.own)}>${sideId(p.other)}`;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** The line-ups of the library's paired episodes. */
export class OtherReleaseService {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly windowEnd: { readonly hour: number; readonly minute: number };
  private readonly closing = new AbortController();
  /** Pairs asked for, the newest first; each runs before anything of the night's. */
  private asked: ReleasePair[] = [];
  private readonly running = new Set<string>();
  private worker: Promise<void> | null = null;
  private nightly: Promise<void> | null = null;
  private nightStartedAt = 0;
  private wake: AbortController | null = null;
  private indexed: { catalogue: Catalogue; index: Indexed } | null = null;
  /** Each pair's key in the store and when it was found. */
  private readonly keys = new Map<string, { at: number; key: Promise<string | null> }>();
  /** The decode running or waiting to: one at a time, the night's and an asked pair's alike. */
  private turn: Promise<void> = Promise.resolve();

  constructor(private readonly opts: OtherReleaseOptions) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.windowEnd = opts.windowEnd ?? { hour: 8, minute: 0 };
  }

  /** The pairs whose playing side is `playlistId` of `discId`: one per episode it holds, none for a playlist with no pair. */
  pairsFor(discId: string, playlistId: string): ReleasePair[] {
    return this.index().index.byPlaying.get(`${discId}/${playlistId}`) ?? [];
  }

  /**
   * Where `pair` stands: the kept answer, `refused` as `no-match` for a pair the catalogue's guards refuse, else
   * `pending`. A pair whose disc or playlist is gone is `refused` as `failed`. Starts nothing. The discs are looked
   * at each time, since the answer is what a player times a borrowed track by: a disc replaced a moment ago is
   * `pending`, never ready with the offset of the disc it replaced.
   */
  state(pair: ReleasePair): Promise<OtherReleaseLineUp> {
    return this.stateOf(pair, true);
  }

  private async stateOf(pair: ReleasePair, fresh: boolean): Promise<OtherReleaseLineUp> {
    if (this.guardRefused(pair)) return { state: 'refused', code: 'no-match' };
    const key = await this.keyOf(pair, fresh);
    if (key === null) return { state: 'refused', code: 'failed' };
    return this.opts.store.get(key)?.value ?? { state: 'pending' };
  }

  /**
   * Lines `pair` up next, after the decode in flight, whatever the hour and whoever is watching; nothing when it is
   * already asked for or running. At most sixteen wait: the oldest give way and stay pending for the night.
   */
  ask(pair: ReleasePair): void {
    if (this.closing.signal.aborted || this.guardRefused(pair)) return;
    const id = pairId(pair);
    if (this.running.has(id) || this.asked.some((p) => pairId(p) === id)) return;
    this.asked.unshift(pair);
    this.asked.length = Math.min(this.asked.length, MAX_ASKED);
    this.wake?.abort();
    this.work();
  }

  /**
   * After a library scan, at night only (18:00 to the window's end): every pending pair, the title watched last
   * first, each waiting for a NAS nobody is watching and that is doing no other heavy work, until the window ends.
   * A pair that `failed` before this night began is tried again. Resolves when the pass ends.
   */
  startNightly(): Promise<void> {
    if (this.closing.signal.aborted) return Promise.resolve();
    const at = new Date(this.now());
    const minutes = at.getHours() * 60 + at.getMinutes();
    if (minutes >= this.windowEnd.hour * 60 + this.windowEnd.minute && minutes < NIGHT_STARTS_MIN) return this.nightly ?? Promise.resolve();
    if (this.nightly) return this.nightly;
    const startedAt = this.now();
    const retryBefore = this.nightStartedAt === 0 || startedAt - this.nightStartedAt >= 12 * 3_600_000 ? startedAt : this.nightStartedAt;
    this.nightStartedAt = retryBefore;
    const end = new Date(startedAt);
    end.setHours(this.windowEnd.hour, this.windowEnd.minute, 0, 0);
    if (end.getTime() <= startedAt) end.setDate(end.getDate() + 1);
    this.nightly = this.night(end.getTime(), retryBefore)
      .catch((err: unknown) => {
        if (!this.closing.signal.aborted) this.opts.log?.(`line-ups: the night's pass stopped: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.nightly = null;
      });
    return this.nightly;
  }

  /** How many of a season's pairs are lined up, waiting, and can't be. */
  async counts(titleId: string, seasonId: string): Promise<{ ready: number; pending: number; refused: number }> {
    const of = this.index().index.byTitle.get(titleId);
    const out = { ready: 0, pending: 0, refused: 0 };
    for (const pair of [...(of?.pairs ?? []), ...(of?.refused ?? [])]) {
      if (pair.seasonId !== seasonId) continue;
      out[(await this.stateOf(pair, false)).state]++;
    }
    return out;
  }

  /** Whether a pair is being lined up or waits to be. */
  busy(): boolean {
    return this.running.size > 0 || this.asked.length > 0;
  }

  /** Resolves when nothing asked for is running or waiting, and the night's pass has ended. */
  async idle(): Promise<void> {
    while (this.worker || this.nightly) await Promise.all([this.worker, this.nightly]);
  }

  /** Stops the running decode and the night's pass; nothing half-done is kept. */
  close(): void {
    this.closing.abort(new DOMException('closed', 'AbortError'));
    this.asked = [];
    this.wake?.abort();
  }

  private index(): { index: Indexed } {
    const catalogue = this.opts.titles.catalogue();
    if (this.indexed?.catalogue === catalogue) return this.indexed;
    const byPlaying = new Map<string, ReleasePair[]>();
    const byTitle = new Map<string, { pairs: ReleasePair[]; refused: ReleasePair[] }>();
    // a stretch's length is its own; a whole playlist's is read with the disc, when the pair is lined up
    const lengthOf = (side: ReleaseSide): number | null => (side.startS !== undefined && side.endS !== undefined ? side.endS - side.startS : null);
    for (const { id } of catalogue.titles) {
      const found = releasePairs(catalogue, id, lengthOf);
      if (found.pairs.length === 0 && found.refused.length === 0) continue;
      byTitle.set(id, found);
      for (const pair of [...found.pairs, ...found.refused]) {
        const at = `${pair.own.discId}/${pair.own.playlistId}`;
        byPlaying.set(at, [...(byPlaying.get(at) ?? []), pair]);
      }
    }
    this.indexed = { catalogue, index: { byPlaying, byTitle } };
    return this.indexed;
  }

  private guardRefused(pair: ReleasePair): boolean {
    const id = pairId(pair);
    return this.index().index.byTitle.get(pair.titleId)?.refused.some((p) => pairId(p) === id) ?? false;
  }

  /**
   * The pair's key in the store, kept ten minutes unless `fresh` asks for the discs to be looked at now; null when a
   * side can't be read now, which is not kept.
   */
  private keyOf(pair: ReleasePair, fresh = false): Promise<string | null> {
    const id = pairId(pair);
    const kept = this.keys.get(id);
    if (!fresh && kept && this.now() - kept.at < KEY_KEPT_MS) return kept.key;
    if (this.keys.size > 10_000) for (const [k, v] of this.keys) if (this.now() - v.at >= KEY_KEPT_MS) this.keys.delete(k);
    const key: Promise<string | null> = Promise.all([this.opts.sides.plan(pair.own), this.opts.sides.plan(pair.other)]).then(
      ([own, other]) => pairKey(own.stamp, other.stamp),
      () => {
        if (this.keys.get(id)?.key === key) this.keys.delete(id);
        return null;
      },
    );
    this.keys.set(id, { at: this.now(), key });
    return key;
  }

  /** Runs `job` when the decode before it has ended. */
  private inTurn(job: () => Promise<void>): Promise<void> {
    const done = this.turn.then(job);
    this.turn = done.catch(() => {});
    return done;
  }

  private work(): void {
    this.worker ??= (async () => {
      while (this.asked.length > 0 && !this.closing.signal.aborted) {
        const pair = this.asked.shift()!;
        await this.inTurn(() => this.run(pair));
      }
    })().finally(() => {
      this.worker = null;
    });
  }

  private async night(endAt: number, retryBefore: number): Promise<void> {
    const { index } = this.index();
    const watched = this.opts.watched();
    const last = new Map<string, number>();
    for (const [titleId, { pairs }] of index.byTitle) {
      last.set(titleId, Math.max(0, ...pairs.flatMap((p) => [watched.get(p.own.discId) ?? 0, watched.get(p.other.discId) ?? 0])));
    }
    const titles = [...index.byTitle.keys()].sort((a, b) => last.get(b)! - last.get(a)! || (a < b ? -1 : 1));
    for (const titleId of titles) {
      for (const pair of index.byTitle.get(titleId)!.pairs) {
        if (this.closing.signal.aborted) return;
        const key = await this.keyOf(pair);
        if (key === null) continue;
        const kept = this.opts.store.get(key);
        if (kept && !(kept.value.state === 'refused' && kept.value.code === 'failed' && kept.at < retryBefore)) continue;
        if (!(await this.waitIdle(endAt))) return;
        await this.inTurn(() => this.run(pair));
      }
    }
  }

  /** Waits for a NAS with nothing else to do and no asked pair running; false when the window closes first. */
  private async waitIdle(endAt: number): Promise<boolean> {
    for (;;) {
      this.closing.signal.throwIfAborted();
      if (this.worker) {
        await this.worker;
        continue;
      }
      if (this.now() >= endAt) return false;
      if (!this.opts.activity.busy() && !this.opts.busy()) return true;
      const wake = new AbortController();
      this.wake = wake;
      try {
        await this.sleep(IDLE_STEP_MS, AbortSignal.any([this.closing.signal, wake.signal]));
      } catch (err) {
        if (this.closing.signal.aborted) throw err;
      } finally {
        this.wake = null;
      }
    }
  }

  private async run(pair: ReleasePair): Promise<void> {
    const id = pairId(pair);
    if (this.running.has(id)) return;
    this.running.add(id);
    const { signal } = this.closing;
    const { store, sides } = this.opts;
    try {
      const [own, other] = await Promise.all([sides.plan(pair.own), sides.plan(pair.other)]);
      const key = pairKey(own.stamp, other.stamp);
      this.keys.set(id, { at: this.now(), key: Promise.resolve(key) });
      const kept = store.get(key);
      if (kept && !(kept.value.state === 'refused' && kept.value.code === 'failed')) return;
      let answer: Exclude<OtherReleaseLineUp, { state: 'pending' }>;
      try {
        if (Math.max(own.durationS, other.durationS) * 1000 > MAX_LINE_UP_MS) throw new LineUpError('too-long', 'too long');
        if (Math.abs(own.durationS - other.durationS) > MAX_LENGTH_DIFFERENCE_S) throw new LineUpError('no-match', 'lengths differ');
        const prints: Fingerprints[] = [];
        for (const [side, plan] of [[pair.own, own], [pair.other, other]] as const) {
          let f = store.fingerprints(plan.stamp);
          if (!f) {
            f = await sides.fingerprint(side, signal);
            signal.throwIfAborted();
            checkLineUpLength({ frameCount: f.frames.length, video: f });
            store.keepFingerprints(plan.stamp, { fpsNum: f.fpsNum, fpsDen: f.fpsDen, frames: f.frames });
          }
          prints.push(f);
        }
        const found = await lineUp(prints[0]!, prints[1]!, { excused: [], labels: { first: 'playing', second: pair.otherLabel } });
        answer = { state: 'ready', offsetFrames: found.offsetFrames, fpsNum: prints[0]!.fpsNum, fpsDen: prints[0]!.fpsDen };
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof LineUpError) answer = { state: 'refused', code: err.code, ...(err.atMs === undefined ? {} : { atMs: Math.round(err.atMs) }) };
        else {
          this.opts.log?.(`line-ups: ${pair.own.discId}/${pair.own.playlistId} with ${pair.other.discId}/${pair.other.playlistId} failed: ${err instanceof Error ? err.message : String(err)}`);
          answer = { state: 'refused', code: 'failed' };
        }
      }
      if (signal.aborted) return;
      store.put(key, answer, this.now());
    } catch (err) {
      // a side that can't be planned (its disc is gone): nothing to key an answer by
      if (!signal.aborted) this.opts.log?.(`line-ups: ${pair.own.discId} with ${pair.other.discId} can't be read: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running.delete(id);
    }
  }
}
