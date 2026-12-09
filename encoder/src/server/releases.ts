// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceAtomically } from '@seikou/titles';
import { aniListIdOf, type EpisodeInfo } from '../plan/episode-info';

// The release base last used for each show and each disc, kept in `<data>/releases.json`, so a season's next disc
// offers it, and so does the same disc's extras playlist.

/** The release bases the app remembers, one per show or disc (`showKeysOf`). */
export interface ReleaseStore {
  /** The base last remembered for `show`, or null. */
  baseFor(show: string): Promise<string | null>;
  /** Remembers `base` as `show`'s, in place of any before it. */
  remember(show: string, base: string): Promise<void>;
}

/**
 * A show's key: `anilist:<id>` from the first of the Episodes page's titles (by playlist chapter number) that is an
 * AniList entry, so a playlist whose episodes span several entries is keyed by its first chapter's; else
 * `disc:<discKey>`, so a disc whose episodes have no AniList title remembers its own base.
 */
export function showKeyOf(discKey: string, info: EpisodeInfo | null): string {
  const chapters = Object.keys(info?.titles ?? {}).sort((a, b) => Number(a) - Number(b));
  for (const chapter of chapters) {
    const id = aniListIdOf(info?.titles[chapter]);
    if (id !== null) return `anilist:${id}`;
  }
  return `disc:${discKey}`;
}

/**
 * The keys a disc's playlist remembers its base under, in the order they are tried: its show's AniList key
 * (`showKeyOf`) when it has one, then `disc:<discKey>`. Kept under the disc too, an extras playlist with no AniList
 * title finds the base of the same disc's episodes.
 */
export function showKeysOf(discKey: string, info: EpisodeInfo | null): string[] {
  const show = showKeyOf(discKey, info);
  const disc = `disc:${discKey}`;
  return show === disc ? [disc] : [show, disc];
}

/** The base remembered for a disc's playlist: under the first of its keys (`showKeysOf`) that has one, or null. */
export async function baseForDisc(store: ReleaseStore, discKey: string, info: EpisodeInfo | null): Promise<string | null> {
  for (const key of showKeysOf(discKey, info)) {
    const base = await store.baseFor(key);
    if (base !== null) return base;
  }
  return null;
}

/** Remembers `base` for a disc's playlist under each of its keys (`showKeysOf`). */
export async function rememberForDisc(store: ReleaseStore, discKey: string, info: EpisodeInfo | null, base: string): Promise<void> {
  for (const key of showKeysOf(discKey, info)) await store.remember(key, base);
}

/**
 * The release bases of the app, over `<dataDir>/releases.json` (`{ "bases": { "<show>": "<base>" } }`). A missing
 * file remembers nothing; a file that cannot be read or does not parse remembers nothing either (logged once), and is
 * replaced by the next write. Writes are atomic and one at a time.
 */
export class FileReleaseStore implements ReleaseStore {
  private readonly file: string;
  private logged = false;
  private queue: Promise<unknown> = Promise.resolve();

  /** The store for the data directory `dataDir` (created on the first write); `log` hears about an unreadable file. */
  constructor(
    private readonly dataDir: string,
    private readonly log: (message: string) => void = (m) => console.error(m),
  ) {
    this.file = join(dataDir, 'releases.json');
  }

  private async load(): Promise<Record<string, string>> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      return this.unreadable(e);
    }
    try {
      const { bases } = JSON.parse(text) as { bases?: unknown };
      if (typeof bases !== 'object' || bases === null || Array.isArray(bases)) throw new Error('no bases');
      return Object.fromEntries(Object.entries(bases).filter((e): e is [string, string] => typeof e[1] === 'string'));
    } catch (e) {
      return this.unreadable(e);
    }
  }

  private unreadable(e: unknown): Record<string, string> {
    if (!this.logged) {
      this.logged = true;
      this.log(`releases.json cannot be read (${e instanceof Error ? e.message : String(e)}); no release base is remembered until the next one is.`);
    }
    return {};
  }

  /** Runs `fn` after the calls before it, so two writes never read the same file state. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async baseFor(show: string): Promise<string | null> {
    const bases = await this.load();
    return Object.hasOwn(bases, show) ? (bases[show] ?? null) : null;
  }

  remember(show: string, base: string): Promise<void> {
    return this.serial(async () => {
      const bases = { ...(await this.load()), [show]: base };
      await mkdir(this.dataDir, { recursive: true });
      replaceAtomically(this.file, `${JSON.stringify({ bases }, null, 2)}\n`);
    });
  }
}

const stores = new WeakMap<object, ReleaseStore>();

/** The release store of an app (made once per app context, over its data directory). */
export function releasesOf(app: { readonly dataDir: string }): ReleaseStore {
  let store = stores.get(app);
  if (!store) {
    store = new FileReleaseStore(app.dataDir);
    stores.set(app, store);
  }
  return store;
}
