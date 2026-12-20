// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Season batches of a viewer's Anime Tosho picks (spec 2026-12-09-subtitle-downloads-design): one release's track for
 * every other episode of the season of the one playing, each item exactly a `FansubPicks.pick`. A batch counts as one
 * pick against the hourly limit, runs with the pacer's background option, and starts nothing while an interactive pick
 * builds. Kept in memory only.
 */
import { randomUUID } from 'node:crypto';
import type { FansubBatch, FansubBatchItem, FansubBatchRequest, FansubPickRequest, FansubPickTiming } from '@seikou/nas/nas-api';
import { Semaphore } from '@seikou/fansubs/semaphore';
import { NotFoundOnTosho } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoRelease } from '@seikou/fansubs/tosho';
import { RateLimited } from '@seikou/titles/pacer';
import { SourceUnavailable } from '@seikou/titles/sources';
import { PickNotFound } from './picks';
import type { FansubPicks } from './picks';

/** The most items one batch holds (a long season's cap). */
export const MAX_BATCH_ITEMS = 60;
/** Items being made at once; their requests are still paced. */
const AT_ONCE = 3;
/** How long a finished batch stays readable. */
const KEEP_FINISHED_MS = 3_600_000;

/** One episode a batch would get: the disc and playlist Up next would play for it, and the release's file and track for it. */
export interface BatchTarget {
  readonly episode: number;
  readonly discKey: string;
  readonly playlistId: string;
  /** Anime Tosho's file id and the track's number in it. */
  readonly fileId: number;
  readonly track: number;
}

/** What the season holds for a batch: the playing episode's number, and the other episodes the release has the track for. */
export interface BatchTargets {
  /** The episode playing; items are ordered later ones first, then earlier ones. */
  readonly playing: number;
  readonly targets: readonly BatchTarget[];
}

/** Where a batch's item is. */
export type BatchItemStatus = FansubBatchItem['status'];

/** The part of `FansubPicks` a batch uses. */
export type BatchPicks = Pick<FansubPicks, 'pick' | 'status' | 'whenNoInteractive' | 'countPick' | 'noteRelease'>;

/** What `FansubBatches` needs. */
export interface FansubBatchesOptions {
  /** The picks each item is made by. */
  readonly picks: BatchPicks;
  /** Anime Tosho's feed, asked for the release's listing once per batch. */
  readonly tosho: Tosho;
  /** The season's other episodes the release has the track for, and the playing episode's number. */
  readonly targets: (req: FansubBatchRequest, release: ToshoRelease) => BatchTargets;
  /** The clock in milliseconds since the epoch; default `Date.now`. */
  readonly now?: () => number;
  /** Receives warnings; default `console.warn`. */
  readonly log?: (message: string) => void;
}

/** No other episode of the season has the track. */
export class NothingToGet extends Error {
  override name = 'NothingToGet';
}

/** The person already has a batch running; `id` is that batch. */
export class BatchRunning extends Error {
  override name = 'BatchRunning';
  constructor(readonly id: string) {
    super('a batch is running');
  }
}

type Reason = NonNullable<FansubBatchItem['reason']>;

interface Item {
  readonly target: BatchTarget;
  state: 'queued' | 'running' | 'ready' | 'failed';
  pickId?: string;
  reason?: Reason;
}

interface Run {
  readonly id: string;
  readonly personId: string;
  /** How the batch's picks are timed; lined up when the request gave none. */
  readonly timing?: FansubPickTiming;
  state: FansubBatch['state'];
  readonly items: Item[];
  endedAt: number | null;
  readonly abort: AbortController;
}

/** The items a batch gets: one per episode, never the one playing, later episodes first, then earlier, at most `MAX_BATCH_ITEMS`. */
export function batchOrder(season: BatchTargets): BatchTarget[] {
  const byEpisode = new Map<number, BatchTarget>();
  for (const t of season.targets) if (t.episode !== season.playing && !byEpisode.has(t.episode)) byEpisode.set(t.episode, t);
  const sorted = [...byEpisode.values()].sort((a, b) => a.episode - b.episode);
  return [...sorted.filter((t) => t.episode > season.playing), ...sorted.filter((t) => t.episode < season.playing)].slice(0, MAX_BATCH_ITEMS);
}

const requestOf = (t: BatchTarget, timing?: FansubPickTiming): FansubPickRequest => ({
  fileId: t.fileId, track: t.track, discKey: t.discKey, playlistId: t.playlistId, ...(timing ? { timing } : {}),
});

/** Resolves with `p`, or rejects with the signal's reason once it aborts. */
function unlessAborted(p: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Batches of picks, one running per person: `start` works out the episodes and counts one pick, items run three at a
 * time and only while no interactive pick builds, and `get` reads where each is. Rejects with `NothingToGet`,
 * `BatchRunning`, `TooManyPicks` or `PickNotFound`.
 */
export class FansubBatches {
  private readonly runs = new Map<string, Run>();
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly opts: FansubBatchesOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.warn(m));
  }

  /**
   * How many episodes a batch would get now; 0 while the person has a batch running. Counts nothing against the limit,
   * and asks for the listing as an interactive request, since the viewer waits on it.
   */
  async preview(personId: string, req: FansubBatchRequest): Promise<number> {
    if (this.runningOf(personId)) return 0;
    const release = await this.release(req, true);
    return batchOrder(this.opts.targets(req, release)).length;
  }

  /** Starts a batch for the episode `req` names as playing; counts one pick against `personId`'s hourly limit. */
  async start(personId: string, req: FansubBatchRequest): Promise<FansubBatch> {
    const before = this.runningOf(personId);
    if (before) throw new BatchRunning(before.id);
    const release = await this.release(req, false);
    const targets = batchOrder(this.opts.targets(req, release));
    // another start may have won while the listing came
    const running = this.runningOf(personId);
    if (running) throw new BatchRunning(running.id);
    if (targets.length === 0) throw new NothingToGet('no other episode has the track');
    this.opts.picks.countPick(personId);
    this.opts.picks.noteRelease(release);
    const run: Run = {
      id: randomUUID(), personId, ...(req.timing ? { timing: req.timing } : {}), state: 'running', items: targets.map((target) => ({ target, state: 'queued' })), endedAt: null,
      abort: new AbortController(),
    };
    this.runs.set(run.id, run);
    this.work(run, release);
    return this.view(run);
  }

  /** The batch, or null when it is unknown, forgotten, or another person's. */
  get(personId: string, id: string): FansubBatch | null {
    const run = this.find(personId, id);
    return run ? this.view(run) : null;
  }

  /** Stops the batch: what isn't ready fails with `stopped`, what is stays. Null as `get`. */
  stop(personId: string, id: string): FansubBatch | null {
    const run = this.find(personId, id);
    if (!run) return null;
    if (run.state === 'running') {
      run.state = 'stopped';
      run.endedAt = this.now();
      for (const item of run.items) {
        if (item.state === 'ready') continue;
        item.state = 'failed';
        item.reason = 'stopped';
      }
      run.abort.abort(new Error('stopped'));
    }
    return this.view(run);
  }

  private async release(req: FansubBatchRequest, urgent: boolean): Promise<ToshoRelease> {
    const release = await this.opts.tosho.byId(req.releaseId, { urgent });
    if (!release) throw new PickNotFound('unknown-file');
    return release;
  }

  private work(run: Run, release: ToshoRelease): void {
    const { picks } = this.opts;
    const signal = run.abort.signal;
    const slots = new Semaphore(AT_ONCE);
    const jobs = run.items.map((item) =>
      slots
        .run(async () => {
          await unlessAborted(picks.whenNoInteractive(), signal);
          item.state = 'running';
          const pick = await picks.pick(run.personId, requestOf(item.target, run.timing), { count: false, urgent: false, release, signal });
          if (item.state !== 'running') return;
          item.state = 'ready';
          item.pickId = pick.id;
        }, signal)
        .catch((e: unknown) => {
          if (item.state === 'ready' || item.state === 'failed') return;
          item.state = 'failed';
          item.reason = this.reasonOf(e, signal, item.target);
        }),
    );
    void Promise.all(jobs).then(() => {
      if (run.state !== 'running') return;
      run.state = 'done';
      run.endedAt = this.now();
    });
  }

  private reasonOf(e: unknown, signal: AbortSignal, t: BatchTarget): Reason {
    if (signal.aborted) return 'stopped';
    if (e instanceof PickNotFound) return e.reason === 'empty' ? 'empty' : 'not-found';
    if (e instanceof NotFoundOnTosho) return 'not-found';
    if (!(e instanceof SourceUnavailable) && !(e instanceof RateLimited)) {
      this.log(`fansub batch: episode ${t.episode}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return 'unavailable';
  }

  private view(run: Run): FansubBatch {
    const items = run.items.map((item): FansubBatchItem => {
      const { episode, discKey, playlistId } = item.target;
      const base = { episode, discKey, playlistId };
      switch (item.state) {
        case 'queued':
          return { ...base, status: 'queued' };
        case 'running': {
          // a pick kept but not yet answered here is past its line-up
          const stage = this.opts.picks.status(requestOf(item.target));
          return { ...base, status: stage === 'lining-up' || stage === 'ready' ? 'lining-up' : 'downloading' };
        }
        case 'ready':
          return { ...base, status: 'ready', pickId: item.pickId! };
        case 'failed':
          return { ...base, status: 'failed', reason: item.reason ?? 'unavailable' };
      }
    });
    return { id: run.id, state: run.state, items };
  }

  private find(personId: string, id: string): Run | null {
    this.forget();
    const run = this.runs.get(id);
    return run && run.personId === personId ? run : null;
  }

  private runningOf(personId: string): Run | null {
    this.forget();
    for (const run of this.runs.values()) if (run.personId === personId && run.state === 'running') return run;
    return null;
  }

  /** Drops batches that ended an hour ago or more. */
  private forget(): void {
    const now = this.now();
    for (const [id, run] of this.runs) if (run.endedAt !== null && now - run.endedAt >= KEEP_FINISHED_MS) this.runs.delete(id);
  }
}
