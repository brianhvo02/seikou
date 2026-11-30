// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnimeListsStore } from './anime-lists-store';

const DAY = 86_400_000;
const NOW = 100 * DAY;
let dir: string;
let logs: string[];
let store: AnimeListsStore | null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'anime-lists-'));
  logs = [];
  store = null;
});
afterEach(() => {
  store?.stop();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const cacheFile = (): string => join(dir, 'anime-lists.json');
const writeCache = (fetchedAt: number): void => writeFileSync(cacheFile(), JSON.stringify({ fetchedAt, rows: { '1': [10, 1] } }));
const body = (rows: unknown): typeof fetch => vi.fn(async () => new Response(JSON.stringify(rows))) as unknown as typeof fetch;
const make = (url: string | null, f: typeof fetch, now = NOW): AnimeListsStore =>
  (store = new AnimeListsStore({ dataDir: dir, url, fetch: f, now: () => now, log: (m) => logs.push(m), minRows: 1 }));
const row = { anilist_id: 2, themoviedb_id: { tv: 20 }, season: { tmdb: 3 } };

describe('AnimeListsStore', () => {
  it('uses a fresh cache without fetching', async () => {
    writeCache(NOW - DAY);
    const f = body([row]);
    const s = make('https://x/', f);
    await s.start();
    expect(f).not.toHaveBeenCalled();
    expect(s.index()?.get('anilist:1')).toEqual({ tv: 10, season: 1 });
  });

  it('drops cache rows that are not two numbers, so two broken rows never read as one TMDB season', async () => {
    const rows = { '1': ['x', 3], '2': ['x', 3], '3': [7, 2], '4': [7], '5': 'bad', '6': [7, 2, 9], '7': [null, null] };
    writeFileSync(cacheFile(), JSON.stringify({ fetchedAt: NOW - DAY, rows }));
    const s = make('https://x/', body([row]));
    await s.start();
    const index = s.index()!;
    expect(['1', '2', '3', '4', '5', '6', '7'].map((n) => index.get(`anilist:${n}`))).toEqual([null, null, { tv: 7, season: 2 }, null, null, null, null]);
  });

  it('refreshes a stale cache', async () => {
    writeCache(NOW - 8 * DAY);
    const f = body([row]);
    const s = make('https://x/', f);
    await s.start();
    expect(f).toHaveBeenCalledOnce();
    expect(s.index()?.get('anilist:2')).toEqual({ tv: 20, season: 3 });
    expect(JSON.parse(readFileSync(cacheFile(), 'utf8')).fetchedAt).toBe(NOW);
  });

  it('keeps the old cache when the fetch fails, and logs once', async () => {
    vi.useFakeTimers();
    writeCache(NOW - 8 * DAY);
    const f = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const s = make('https://x/', f);
    await s.start();
    await vi.advanceTimersByTimeAsync(15 * DAY);
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
    expect(s.index()?.get('anilist:1')).toEqual({ tv: 10, season: 1 });
    expect(logs).toHaveLength(1);
  });

  it('keeps the old cache on a bad download', async () => {
    writeCache(NOW - 8 * DAY);
    const before = readFileSync(cacheFile(), 'utf8');
    const s = make('https://x/', body({ oops: 1 }));
    await s.start();
    expect(readFileSync(cacheFile(), 'utf8')).toBe(before);
    expect(s.index()?.get('anilist:1')).toEqual({ tv: 10, season: 1 });
    expect(logs).toHaveLength(1);
  });

  it('refuses a download with too few rows', async () => {
    const s = (store = new AnimeListsStore({ dataDir: dir, url: 'https://x/', fetch: body([row]), now: () => NOW, log: (m) => logs.push(m) }));
    await s.start();
    expect(s.index()).toBeNull();
  });

  it('has no index and fetches nothing without a url', async () => {
    const f = body([row]);
    const s = make(null, f);
    await s.start();
    expect(f).not.toHaveBeenCalled();
    expect(s.index()).toBeNull();
  });

  it('has no index when there is no cache and the fetch fails', async () => {
    const s = make('https://x/', vi.fn(async () => new Response('no', { status: 500 })) as unknown as typeof fetch);
    await s.start();
    expect(s.index()).toBeNull();
  });
  it('calls onChange after a refresh that changed the index, never after a failed or unchanged one', async () => {
    vi.useFakeTimers();
    writeCache(NOW - 8 * DAY);
    let answer: unknown = [row];
    let fail = false;
    const f = vi.fn(async () => {
      if (fail) throw new Error('offline');
      return new Response(JSON.stringify(answer));
    }) as unknown as typeof fetch;
    const onChange = vi.fn();
    const s = (store = new AnimeListsStore({ dataDir: dir, url: 'https://x/', fetch: f, now: () => NOW, log: (m) => logs.push(m), minRows: 1, onChange }));
    // the cache's load feeds the index synchronously, before the first refresh resolves
    const started = s.start();
    expect(s.index()?.get('anilist:1')).toEqual({ tv: 10, season: 1 });
    await started;
    expect(onChange).toHaveBeenCalledOnce();
    // the same rows again: unchanged
    await vi.advanceTimersByTimeAsync(7 * DAY);
    expect(f).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledOnce();
    // a failed refresh
    fail = true;
    await vi.advanceTimersByTimeAsync(7 * DAY);
    expect(f).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledOnce();
    // new rows
    fail = false;
    answer = [row, { anilist_id: 3, themoviedb_id: { tv: 30 }, season: { tmdb: 1 } }];
    await vi.advanceTimersByTimeAsync(7 * DAY);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(s.index()?.get('anilist:3')).toEqual({ tv: 30, season: 1 });
  });
});
