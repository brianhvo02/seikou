// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FansubBatchRequest, FansubPick, FansubPickRequest } from '@seikou/nas/nas-api';
import type { AudioDecoder } from '@seikou/fansubs/audio-decoder';
import type { FetchCache } from '@seikou/fansubs/fetch-cache';
import { NotFoundOnTosho } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoRelease } from '@seikou/fansubs/tosho';
import { SourceUnavailable } from '@seikou/titles/sources';
import type { FansubDiscs } from './disc-lookup';
import { BatchRunning, FansubBatches, NothingToGet } from './batches';
import type { BatchPicks, BatchTarget } from './batches';
import { FansubPicks, TooManyPicks } from './picks';
import type { PickOptions, PickStage } from './picks';

const trackUrl = (fileId: number): string => `https://tosho.example/attach/${fileId}-0.ass.xz`;
const fileOf = (episode: number): ToshoRelease['files'][number] => ({
  id: 100 + episode, name: `[grp] Lantern Road - 0${episode}.mkv`, size: 1000,
  tracks: [{ track: 0, language: 'eng', name: 'Full', format: 'ASS', url: trackUrl(100 + episode), isDefault: true, forced: false }],
});
const RELEASE = { id: 900, title: '[grp] Lantern Road [1080p]', infoHash: 'a'.repeat(40), date: 0, files: [1, 2, 3, 4, 5, 6].map(fileOf) } as unknown as ToshoRelease;
const REQ: FansubBatchRequest = { releaseId: 900, trackName: 'Full', discKey: 'disc-a', playlistId: '00003' };
const target = (episode: number): BatchTarget => ({ episode, discKey: 'disc-a', playlistId: `0000${episode}`, fileId: 100 + episode, track: 0 });
const SEASON = { playing: 3, targets: [1, 2, 4, 5, 6].map(target) };

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

/** Picks held until a test settles them. */
function fakePicks() {
  const calls: { req: FansubPickRequest; opts: PickOptions | undefined; done: Deferred<FansubPick> }[] = [];
  const stages = new Map<string, PickStage>();
  let idle: Promise<void> = Promise.resolve();
  const picks = {
    calls,
    stages,
    setIdle(p: Promise<void>) { idle = p; },
    pick: vi.fn((_person: string, req: FansubPickRequest, opts?: PickOptions) => {
      const done = deferred<FansubPick>();
      calls.push({ req, opts, done });
      return done.promise;
    }),
    status: (req: FansubPickRequest) => stages.get(req.playlistId) ?? 'none',
    whenNoInteractive: () => idle,
    countPick: vi.fn(),
    noteRelease: vi.fn(),
    /** Settles the pick of `episode` as ready. */
    ready(episode: number) {
      const c = calls.find((x) => x.req.playlistId === `0000${episode}`)!;
      c.done.resolve({ id: `pick-${episode}` } as FansubPick);
    },
    callFor(episode: number) {
      return calls.find((x) => x.req.playlistId === `0000${episode}`);
    },
  };
  return picks;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(check()).toBe(true);
}

function make(opts: { targets?: (r: FansubBatchRequest, rel: ToshoRelease) => { playing: number; targets: readonly BatchTarget[] }; now?: () => number } = {}) {
  const picks = fakePicks();
  const byId = vi.fn(async () => RELEASE);
  const tosho = { byId } as unknown as Tosho;
  const batches = new FansubBatches({ picks: picks as unknown as BatchPicks, tosho, targets: opts.targets ?? (() => SEASON), now: opts.now, log: () => {} });
  return { picks, byId, batches };
}

describe('FansubBatches', () => {
  it('start counts one pick and lists later episodes first', async () => {
    const { picks, byId, batches } = make();
    const batch = await batches.start('p1', REQ);
    expect(batch.state).toBe('running');
    expect(batch.items.map((i) => i.episode)).toEqual([4, 5, 6, 1, 2]);
    expect(picks.countPick).toHaveBeenCalledTimes(1);
    expect(byId).toHaveBeenCalledTimes(1);
    expect(byId.mock.calls[0]).toEqual([900, { urgent: false }]);
    for (const e of [4, 5, 6, 1, 2]) {
      await until(() => picks.callFor(e) !== undefined);
      expect(picks.callFor(e)!.opts).toMatchObject({ count: false, urgent: false, release: RELEASE });
      expect(picks.callFor(e)!.req).toEqual({ fileId: 100 + e, track: 0, discKey: 'disc-a', playlistId: `0000${e}` });
      picks.ready(e);
    }
    await settle();
    const done = batches.get('p1', batch.id)!;
    expect(done.state).toBe('done');
    expect(done.items.map((i) => [i.status, i.pickId])).toEqual([4, 5, 6, 1, 2].map((e) => ['ready', `pick-${e}`]));
  });

  it("hands the batch's timing to every pick, and none when it has none", async () => {
    const timed = make();
    await timed.batches.start('p1', { ...REQ, timing: { kind: 'own', offsetMs: 120 } });
    await vi.waitFor(() => expect(timed.picks.calls.length).toBeGreaterThan(0));
    expect(timed.picks.calls[0]!.req.timing).toEqual({ kind: 'own', offsetMs: 120 });
    const plain = make();
    await plain.batches.start('p1', REQ);
    await vi.waitFor(() => expect(plain.picks.calls.length).toBeGreaterThan(0));
    expect('timing' in plain.picks.calls[0]!.req).toBe(false);
  });

  it('preview counts the episodes a batch would get and nothing against the limit', async () => {
    const { picks, byId, batches } = make();
    await expect(batches.preview('p1', REQ)).resolves.toBe(5);
    expect(picks.countPick).not.toHaveBeenCalled();
    // the viewer waits on a preview, so its listing goes ahead of background requests
    expect(byId.mock.calls[0]).toEqual([900, { urgent: true }]);
    await batches.start('p1', REQ);
    await expect(batches.preview('p1', REQ)).resolves.toBe(0);
  });

  it('at most three items build at once', async () => {
    const { picks, batches } = make();
    const batch = await batches.start('p1', REQ);
    await settle();
    expect(picks.calls).toHaveLength(3);
    const view = batches.get('p1', batch.id)!;
    expect(view.items.map((i) => i.status)).toEqual(['downloading', 'downloading', 'downloading', 'queued', 'queued']);
    picks.stages.set('00004', 'lining-up');
    expect(batches.get('p1', batch.id)!.items[0]!.status).toBe('lining-up');
    picks.ready(4);
    await settle();
    expect(picks.calls).toHaveLength(4);
  });

  it('holds back while an interactive pick builds', async () => {
    const { picks, batches } = make();
    const interactive = deferred<void>();
    picks.setIdle(interactive.promise);
    const batch = await batches.start('p1', REQ);
    await settle();
    expect(picks.calls).toHaveLength(0);
    expect(batches.get('p1', batch.id)!.items.every((i) => i.status === 'queued')).toBe(true);
    picks.setIdle(Promise.resolve());
    interactive.resolve();
    await settle();
    expect(picks.calls).toHaveLength(3);
  });

  it('an unavailable source fails the item and the batch goes on', async () => {
    const { picks, batches } = make();
    const batch = await batches.start('p1', REQ);
    await until(() => picks.calls.length === 3);
    picks.callFor(5)!.done.reject(new SourceUnavailable('down'));
    for (const e of [4, 6, 1, 2]) {
      await until(() => picks.callFor(e) !== undefined);
      picks.ready(e);
    }
    await settle();
    const view = batches.get('p1', batch.id)!;
    expect(view.state).toBe('done');
    expect(view.items.map((i) => i.status)).toEqual(['ready', 'failed', 'ready', 'ready', 'ready']);
    expect(view.items[1]!.reason).toBe('unavailable');
  });

  it('a missing file or an empty track fails with its reason', async () => {
    const { picks, batches } = make();
    const batch = await batches.start('p1', REQ);
    await until(() => picks.calls.length === 3);
    const { PickNotFound } = await import('./picks');
    picks.callFor(4)!.done.reject(new PickNotFound('empty'));
    picks.callFor(5)!.done.reject(new NotFoundOnTosho('gone'));
    picks.callFor(6)!.done.reject(new PickNotFound('unknown-track'));
    await settle();
    expect(batches.get('p1', batch.id)!.items.slice(0, 3).map((i) => i.reason)).toEqual(['empty', 'not-found', 'not-found']);
  });

  it("stop fails what isn't ready with stopped", async () => {
    const { picks, batches } = make();
    const batch = await batches.start('p1', REQ);
    await until(() => picks.calls.length === 3);
    picks.ready(4);
    await settle();
    const stopped = batches.stop('p1', batch.id)!;
    expect(stopped.state).toBe('stopped');
    expect(stopped.items.map((i) => [i.status, i.reason])).toEqual([['ready', undefined], ...[5, 6, 1, 2].map(() => ['failed', 'stopped'])]);
    expect(picks.callFor(5)!.opts!.signal!.aborted).toBe(true);
    // a pick that lands after the stop doesn't change the answer, and nothing more starts
    picks.ready(5);
    await settle();
    expect(batches.get('p1', batch.id)!.items[1]!.status).toBe('failed');
    expect(picks.calls).toHaveLength(4);
  });

  it('one running batch per person', async () => {
    const { batches } = make();
    const first = await batches.start('p1', REQ);
    await expect(batches.start('p1', REQ)).rejects.toSatisfy((e) => e instanceof BatchRunning && e.id === first.id);
    await expect(batches.start('p2', REQ)).resolves.toMatchObject({ state: 'running' });
  });

  it("another person's batch is not found", async () => {
    const { batches } = make();
    const batch = await batches.start('p1', REQ);
    expect(batches.get('p2', batch.id)).toBeNull();
    expect(batches.stop('p2', batch.id)).toBeNull();
    expect(batches.get('p1', batch.id)).not.toBeNull();
  });

  it('more than 60 targets keeps the first 60', async () => {
    const many = Array.from({ length: 80 }, (_, i) => target(i + 1));
    const { batches } = make({ targets: () => ({ playing: 10, targets: many }) });
    const batch = await batches.start('p1', REQ);
    expect(batch.items).toHaveLength(60);
    expect(batch.items[0]!.episode).toBe(11);
    expect(batch.items[59]!.episode).toBe(70);
  });

  it('no target rejects NothingToGet', async () => {
    const { picks, batches } = make({ targets: () => ({ playing: 3, targets: [target(3)] }) });
    await expect(batches.start('p1', REQ)).rejects.toBeInstanceOf(NothingToGet);
    expect(picks.countPick).not.toHaveBeenCalled();
  });

  it('past the hourly limit nothing starts', async () => {
    const { picks, batches } = make();
    picks.countPick.mockImplementation(() => {
      throw new TooManyPicks('too many picks');
    });
    await expect(batches.start('p1', REQ)).rejects.toBeInstanceOf(TooManyPicks);
    await settle();
    expect(picks.calls).toHaveLength(0);
    await expect(batches.preview('p1', REQ)).resolves.toBe(5);
  });

  it('a finished batch is forgotten after an hour', async () => {
    let now = 1_000_000;
    const { picks, batches } = make({ now: () => now });
    const batch = await batches.start('p1', REQ);
    batches.stop('p1', batch.id);
    now += 3_599_000;
    expect(batches.get('p1', batch.id)).not.toBeNull();
    now += 2_000;
    expect(batches.get('p1', batch.id)).toBeNull();
    // and a new batch may start
    await expect(batches.start('p1', REQ)).resolves.toMatchObject({ state: 'running' });
    void picks;
  });
});

describe('FansubBatches with the real picks', () => {
  let tmp: string;
  beforeEach(() => (tmp = mkdtempSync(join(tmpdir(), 'fansub-batches-'))));
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('Up next joins a building item', async () => {
    const trackXz = readFileSync(new URL('../../../packages/fansubs/src/__fixtures__/track.ass.xz', import.meta.url));
    const gate = deferred<void>();
    const downloads: string[] = [];
    const byId = vi.fn(async () => RELEASE);
    const tosho = {
      byId,
      async download(url: string) {
        if (url.endsWith('/attachments')) throw new NotFoundOnTosho('no pack');
        downloads.push(url);
        await gate.promise;
        return trackXz;
      },
      fontPackUrl: (fileId: number) => `https://tosho.example/file/${fileId}/attachments`,
    } as unknown as Tosho;
    const cache = { get: (_url: string, fn: () => Promise<Buffer>) => fn() } as unknown as FetchCache;
    const lookup = { discIds: () => [], durationMs: () => null } as unknown as FansubDiscs;
    const picks = new FansubPicks({ dataDir: tmp, tosho, cache, discs: async () => null, lookup, decoder: {} as AudioDecoder, log: () => {} });
    const batches = new FansubBatches({ picks, tosho, targets: () => SEASON, log: () => {} });

    const batch = await batches.start('p1', REQ);
    await until(() => downloads.includes(trackUrl(104)));
    const upNext = picks.pick('p1', { fileId: 104, track: 0, discKey: 'disc-a', playlistId: '00004' });
    gate.resolve();
    const pick = await upNext;
    await until(() => batches.get('p1', batch.id)!.state === 'done');
    const item = batches.get('p1', batch.id)!.items[0]!;
    expect(item).toMatchObject({ episode: 4, status: 'ready', pickId: pick.id });
    expect(byId).toHaveBeenCalledTimes(1);
    expect(downloads.filter((u) => u === trackUrl(104))).toHaveLength(1);
    // the batch counted once; Up next's join counted nothing
    for (let i = 0; i < 19; i++) picks.countPick('p1');
    expect(() => picks.countPick('p1')).toThrow(TooManyPicks);
  });

  it('Up next after a stop makes the pick afresh', async () => {
    const trackXz = readFileSync(new URL('../../../packages/fansubs/src/__fixtures__/track.ass.xz', import.meta.url));
    const gate = deferred<void>();
    const downloads: string[] = [];
    const tosho = {
      byId: async () => RELEASE,
      async download(url: string) {
        if (url.endsWith('/attachments')) throw new NotFoundOnTosho('no pack');
        downloads.push(url);
        await gate.promise;
        return trackXz;
      },
      fontPackUrl: (fileId: number) => `https://tosho.example/file/${fileId}/attachments`,
    } as unknown as Tosho;
    const cache = { get: (_url: string, fn: () => Promise<Buffer>) => fn() } as unknown as FetchCache;
    const lookup = { discIds: () => [], durationMs: () => null } as unknown as FansubDiscs;
    const picks = new FansubPicks({ dataDir: tmp, tosho, cache, discs: async () => null, lookup, decoder: {} as AudioDecoder, log: () => {} });
    const batches = new FansubBatches({ picks, tosho, targets: () => SEASON, log: () => {} });

    const batch = await batches.start('p1', REQ);
    await until(() => downloads.includes(trackUrl(104)));
    batches.stop('p1', batch.id);
    const upNext = picks.pick('p1', { fileId: 104, track: 0, discKey: 'disc-a', playlistId: '00004' });
    gate.resolve();
    await expect(upNext).resolves.toMatchObject({ pick: true });
    expect(picks.status({ fileId: 104, track: 0, discKey: 'disc-a', playlistId: '00004' })).toBe('ready');
    expect(batches.get('p1', batch.id)!.items[0]).toMatchObject({ status: 'failed', reason: 'stopped' });
  });
});
