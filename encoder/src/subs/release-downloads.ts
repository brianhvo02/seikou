// SPDX-License-Identifier: LGPL-3.0-or-later
/** Anime Tosho release downloads queued one at a time, shared by whoever asks for them, with progress per file. */
import type { ToshoFile } from '@seikou/fansubs/tosho';
import type { CachedRelease, ReleaseCache } from './release-cache';

/** Where one file of a downloading release is. */
export type FileState = 'queued' | 'running' | 'done' | 'failed';

/** A release download's state as the page sees it. */
export interface ReleaseDownload {
  /** The release's cache key, `tosho-<id>`. */
  readonly key: string;
  readonly state: 'queued' | 'running' | 'done' | 'failed';
  /** The release's files in listing order, each with its track count and the tracks done; empty until the listing is in. */
  readonly files: readonly { id: string; state: FileState; tracks: number; tracksDone: number }[];
  /** Why the download failed; only on `failed`. */
  readonly reason?: string;
}

type FileOrder = (files: readonly ToshoFile[]) => readonly number[];

interface Entry {
  readonly key: string;
  readonly toshoId: number;
  readonly holders: Set<string>;
  order: FileOrder;
  state: ReleaseDownload['state'];
  files: { id: string; state: FileState; tracks: number; tracksDone: number }[];
  reason?: string;
  partial: CachedRelease | null;
  readonly abort: AbortController;
}

/**
 * Downloads Anime Tosho releases into a `ReleaseCache`, one release at a time in the order they were asked for. A
 * download is shared: a request for a release already queued or downloading adds its holder and puts the files still
 * to come in the newest request's order, and the download is cancelled once its last holder lets it go. While a
 * release downloads, the files done so far are served from memory (`partial`); `release.json` is still written only
 * once the release is complete.
 */
export class ReleaseDownloads {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: Entry[] = [];
  /** The download running, or one cancelled that is still stopping; the next starts once it settles. */
  private busy: Promise<void> | null = null;

  /** Downloads into `cache`. */
  constructor(private readonly cache: ReleaseCache) {}

  /**
   * Asks for release `toshoId` on behalf of `holder`, and answers its state. A release queued or downloading gains the
   * holder, and `fileOrder` (indices into the listing) orders the files not yet started; one failed or done is queued
   * again, keeping its holders (a try again keeps the tracks already stored, through the download cache, and answers
   * the files the failed download did as done; a done release is asked for again only when its stored files went, so
   * the caller looks in the cache first).
   */
  request(toshoId: number, fileOrder: FileOrder, holder: string): ReleaseDownload {
    const key = `tosho-${toshoId}`;
    const existing = this.entries.get(key);
    if (existing && existing.state !== 'failed' && existing.state !== 'done') {
      existing.holders.add(holder);
      existing.order = fileOrder;
      return snapshot(existing);
    }
    // A try again keeps serving the files the failed download did until they are done again; a done release asked
    // for again lost stored files, so its partial is not trusted.
    const partial = existing?.state === 'failed' ? existing.partial : null;
    const kept = new Set(partial?.files.map((f) => f.id) ?? []);
    const entry: Entry = {
      key,
      toshoId,
      // A try again keeps everyone who held the earlier download.
      holders: new Set([...(existing?.holders ?? []), holder]),
      order: fileOrder,
      state: 'queued',
      // A try again keeps the files the failed download did as done, so they never show as queued again.
      files: partial
        ? (existing?.files ?? []).map((f) => (kept.has(f.id) ? { ...f, state: 'done', tracksDone: f.tracks } : { ...f, state: 'queued', tracksDone: 0 }))
        : [],
      partial,
      abort: new AbortController(),
    };
    this.entries.set(key, entry);
    this.queue.push(entry);
    this.pump();
    return snapshot(entry);
  }

  /** The state of the download of `key`, or null when there is none (never asked for, or cancelled). */
  state(key: string): ReleaseDownload | null {
    const entry = this.entries.get(key);
    return entry ? snapshot(entry) : null;
  }

  /** `holder` no longer wants `key`; once no holder is left the download is cancelled (or forgotten, when it ended). */
  release(key: string, holder: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.holders.delete(holder);
    if (entry.holders.size > 0) return;
    this.entries.delete(key);
    const at = this.queue.indexOf(entry);
    if (at >= 0) this.queue.splice(at, 1);
    entry.abort.abort(new Error('download cancelled'));
    this.cache.forgetListing(entry.toshoId);
  }

  /**
   * The release as far as it has downloaded: the files done with their tracks (stored under the release folder) and
   * the fonts so far, or the whole release once done; null before the first file is done or when there is no download.
   */
  partial(key: string): CachedRelease | null {
    return this.entries.get(key)?.partial ?? null;
  }

  /** Settles once no download is queued or running. */
  async idle(): Promise<void> {
    while (this.busy) await this.busy;
  }

  private pump(): void {
    if (this.busy) return;
    const entry = this.queue.shift();
    if (!entry) return;
    entry.state = 'running';
    this.busy = this.run(entry).finally(() => {
      this.busy = null;
      this.pump();
    });
  }

  private async run(entry: Entry): Promise<void> {
    const file = (id: string): Entry['files'][number] | undefined => entry.files.find((f) => f.id === id);
    try {
      const release = await this.cache.fetchTosho(entry.toshoId, entry.abort.signal, {
        order: (files) => {
          if (entry.files.length === 0) {
            entry.files = files.map((f) => ({ id: String(f.id), state: 'queued', tracks: f.tracks.length, tracksDone: 0 }));
          }
          return entry.order(files);
        },
        // a file a try again kept as done is read again from the download cache without showing as running
        onFileStart: (id) => {
          const f = file(id);
          if (f && f.state !== 'done') f.state = 'running';
        },
        onTrack: (id) => {
          const f = file(id);
          if (f && f.state !== 'done') f.tracksDone++;
        },
        onFile: (partial, id) => {
          const f = file(id);
          if (f) f.state = 'done';
          entry.partial = withEarlier(partial, entry.partial);
        },
      });
      if (entry.abort.signal.aborted) return;
      entry.state = 'done';
      entry.partial = release;
      if (entry.files.length === 0) {
        // Already stored complete: no listing was read.
        entry.files = release.files.map((f) => ({ id: f.id, state: 'done', tracks: f.tracks.length, tracksDone: f.tracks.length }));
      }
    } catch (e) {
      if (entry.abort.signal.aborted) return;
      entry.state = 'failed';
      entry.reason = e instanceof Error ? e.message : String(e);
      for (const f of entry.files) if (f.state === 'running') f.state = 'failed';
    }
  }
}

/** `partial` with the files and fonts of `earlier` (a try again's earlier download) it lacks so far. */
function withEarlier(partial: CachedRelease, earlier: CachedRelease | null): CachedRelease {
  if (!earlier) return partial;
  const ids = new Set(partial.files.map((f) => f.id));
  const fonts = new Set(partial.fonts.map((f) => `${f.name}\0${f.path}`));
  return {
    ...partial,
    files: [...partial.files, ...earlier.files.filter((f) => !ids.has(f.id))],
    fonts: [...partial.fonts, ...earlier.fonts.filter((f) => !fonts.has(`${f.name}\0${f.path}`))],
  };
}

function snapshot(entry: Entry): ReleaseDownload {
  return {
    key: entry.key,
    state: entry.state,
    files: entry.files.map((f) => ({ ...f })),
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
  };
}
