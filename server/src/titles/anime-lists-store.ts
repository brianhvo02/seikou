// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compactAnimeLists, tmdbSeasonIndex } from '@seikou/titles/anime-lists';
import { replaceAtomically } from '@seikou/titles/atomic-json';
import type { TmdbSeasonIndex } from '@seikou/titles/season-labels';

const WEEK_MS = 7 * 86_400_000;
const DEFAULT_MIN_ROWS = 1000;
const FETCH_TIMEOUT_MS = 60_000;

/** What `AnimeListsStore` needs from its host. */
export interface AnimeListsStoreOptions {
  /** The data directory; the cache is `anime-lists.json` in it. */
  dataDir: string;
  /** Where the mapping list is downloaded from; null disables the store. */
  url: string | null;
  /** The fetch function, injected so tests never reach the network. */
  fetch: typeof fetch;
  /** The clock in milliseconds. */
  now: () => number;
  /** Where a failed refresh is reported (once per run of failures). */
  log: (message: string) => void;
  /** Fewest rows a download must give to be saved (default 1000); a smaller one is a truncated or wrong file. */
  minRows?: number;
  /** Called after a refresh that changed the mapping (not after a failed or unchanged one), so the catalogue can relabel. */
  onChange?: () => void;
}

interface Cache {
  fetchedAt: number;
  rows: Record<string, [number, number]>;
}

/**
 * Keeps the AniList to TMDB season mapping from the anime-lists project in a small cache file,
 * refreshed weekly. A refresh that fails leaves the old cache in place.
 */
export class AnimeListsStore {
  private cache: Cache | null = null;
  private view: TmdbSeasonIndex | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private failing = false;

  constructor(private readonly opts: AnimeListsStoreOptions) {}

  /** The season index, or null while there is no mapping (no URL, or nothing downloaded or cached yet). */
  index(): TmdbSeasonIndex | null {
    return this.view;
  }

  /**
   * Loads the cache (synchronously, before the returned promise first waits, so `index()` has it at once), refreshes
   * when it is missing or over 7 days old, and schedules weekly refreshes.
   */
  async start(): Promise<void> {
    if (this.opts.url === null) return;
    this.load();
    if (this.cache === null || this.opts.now() - this.cache.fetchedAt >= WEEK_MS) await this.refresh();
    this.timer = setInterval(() => void this.refresh(), WEEK_MS);
    this.timer.unref();
  }

  /** Stops the weekly refreshes. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private file(): string {
    return join(this.opts.dataDir, 'anime-lists.json');
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.file(), 'utf8')) as Partial<Cache>;
      if (typeof parsed.fetchedAt !== 'number' || typeof parsed.rows !== 'object' || parsed.rows === null) return;
      // keep only `[tv, season]` number pairs: a hand-edited row could otherwise make two broken rows compare as one season
      const rows: Record<string, [number, number]> = {};
      for (const [id, r] of Object.entries(parsed.rows as Record<string, unknown>)) {
        if (Array.isArray(r) && r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1])) rows[id] = [r[0] as number, r[1] as number];
      }
      this.set({ fetchedAt: parsed.fetchedAt, rows });
    } catch {
      // No cache, or an unreadable one: start without.
    }
  }

  private set(cache: Cache): void {
    this.cache = cache;
    this.view = tmdbSeasonIndex(cache.rows);
  }

  private async refresh(): Promise<void> {
    if (this.opts.url === null) return;
    try {
      const res = await this.opts.fetch(this.opts.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = compactAnimeLists(await res.json());
      const count = Object.keys(rows).length;
      if (count < (this.opts.minRows ?? DEFAULT_MIN_ROWS)) throw new Error(`only ${count} usable rows`);
      const changed = this.cache === null || JSON.stringify(this.cache.rows) !== JSON.stringify(rows);
      const cache: Cache = { fetchedAt: this.opts.now(), rows };
      replaceAtomically(this.file(), JSON.stringify(cache));
      this.set(cache);
      this.failing = false;
      if (changed) this.opts.onChange?.();
    } catch (err) {
      if (!this.failing) this.opts.log(`anime-lists refresh failed, keeping the old mapping: ${err instanceof Error ? err.message : String(err)}`);
      this.failing = true;
    }
  }
}
