// SPDX-License-Identifier: LGPL-3.0-or-later
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchCache } from '@seikou/fansubs/fetch-cache';
import { NotFoundOnTosho } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoFile, ToshoRelease } from '@seikou/fansubs/tosho';
import { ReleaseCache } from '../../src/subs/release-cache';
import { ReleaseDownloads } from '../../src/subs/release-downloads';

const xz = readFileSync(fileURLToPath(new URL('../fixtures/fansubs/files/7102-0.ass.xz', import.meta.url)));

/** `[grp] Lantern Road` release `id` with `count` files of `tracks` ASS tracks each; file ids are `id * 100 + n`. */
function release(id: number, count: number, tracks = 1): ToshoRelease {
  const files: ToshoFile[] = [];
  for (let n = 1; n <= count; n++) {
    const fileId = id * 100 + n;
    files.push({
      id: fileId,
      name: `[grp] Lantern Road - ${String(n).padStart(2, '0')}.mkv`,
      size: 1000,
      tracks: Array.from({ length: tracks }, (_, t) => ({
        track: t,
        language: 'eng',
        name: t === 0 ? 'Full' : 'Signs',
        format: 'ASS',
        url: `https://storage.animetosho.net/attach/${fileId}-${t}.ass.xz`,
        isDefault: t === 0,
        forced: false,
      })),
    });
  }
  return { id, title: '[grp] Lantern Road (BD 1080p)', infoHash: 'a'.repeat(40), status: 'complete', isSeadex: false, date: 0, files };
}

/** A fake Anime Tosho whose track downloads wait until the test opens them. */
class GatedTosho implements Tosho {
  readonly releases = new Map<number, ToshoRelease>();
  /** Every track download started, by URL, in order. */
  readonly started: string[] = [];
  private readonly gates = new Map<string, { open: () => void; fail: (e: Error) => void }>();
  private readonly opened = new Set<string>();
  inFlight = 0;
  maxInFlight = 0;

  byHash(): Promise<ToshoRelease | null> {
    return Promise.resolve(null);
  }
  byId(id: number): Promise<ToshoRelease | null> {
    return Promise.resolve(this.releases.get(id) ?? null);
  }
  search(): Promise<readonly ToshoRelease[]> {
    return Promise.resolve([]);
  }
  fontPackUrl(fileId: number): string {
    return `https://animetosho.net/download/file/${fileId}/attachments`;
  }
  async download(url: string, opts?: { signal?: AbortSignal }): Promise<Buffer> {
    if (url.includes('/attachments')) throw new NotFoundOnTosho(url);
    this.started.push(url);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (!this.opened.has(url)) {
        await new Promise<void>((resolve, reject) => {
          this.gates.set(url, { open: resolve, fail: reject });
          opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
        });
      }
      return xz;
    } finally {
      this.inFlight--;
    }
  }
  /** Lets the download of `url` finish (now, or as soon as it starts). */
  open(url: string): void {
    this.opened.add(url);
    this.gates.get(url)?.open();
  }
  fail(url: string, e: Error): void {
    this.gates.get(url)!.fail(e);
  }
  /** Opens every download from now on. */
  openAll(): void {
    for (const r of this.releases.values()) for (const f of r.files) for (const t of f.tracks) this.open(t.url);
  }
}

const url = (fileId: number, t = 0): string => `https://storage.animetosho.net/attach/${fileId}-${t}.ass.xz`;
const identity = (files: readonly ToshoFile[]): readonly number[] => files.map((_, i) => i);
const reversed = (files: readonly ToshoFile[]): readonly number[] => files.map((_, i) => files.length - 1 - i);

let dir: string;
let tosho: GatedTosho;
let cache: ReleaseCache;
let downloads: ReleaseDownloads;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'release-downloads-'));
  tosho = new GatedTosho();
  cache = new ReleaseCache(join(dir, 'data'), { tosho, fetchCache: new FetchCache(join(dir, 'fetch'), 1 << 30) });
  downloads = new ReleaseDownloads(cache);
});
afterEach(async () => {
  tosho.openAll();
  await rm(dir, { recursive: true, force: true });
});

const doneIds = (key: string): string[] => (downloads.partial(key)?.files ?? []).map((f) => f.id);

describe('ReleaseDownloads', () => {
  it('downloads files in the asked order and publishes each when done', async () => {
    tosho.releases.set(81, release(81, 3, 2));
    const first = downloads.request(81, reversed, 'a');
    expect(first.key).toBe('tosho-81');
    await vi.waitFor(() => expect(tosho.started).toContain(url(8103)));
    expect(downloads.partial('tosho-81')).toBeNull();
    tosho.open(url(8103, 0));
    await vi.waitFor(() => expect(downloads.state('tosho-81')!.files.find((f) => f.id === '8103')!.tracksDone).toBe(1));
    expect(doneIds('tosho-81')).toEqual([]);
    tosho.open(url(8103, 1));
    await vi.waitFor(() => expect(doneIds('tosho-81')).toEqual(['8103']));
    const partial = downloads.partial('tosho-81')!;
    expect(partial.files[0]!.tracks).toHaveLength(2);
    expect(existsSync(join(dir, 'data', partial.files[0]!.tracks[0]!.path))).toBe(true);
    expect(await cache.get('tosho-81')).toBeNull();
    const s = downloads.state('tosho-81')!;
    expect(s.state).toBe('running');
    expect(s.files.find((f) => f.id === '8103')).toEqual({ id: '8103', state: 'done', tracks: 2, tracksDone: 2 });
    tosho.open(url(8102, 0));
    tosho.open(url(8102, 1));
    await vi.waitFor(() => expect(doneIds('tosho-81')).toEqual(['8102', '8103']));
    tosho.open(url(8101, 0));
    tosho.open(url(8101, 1));
    await vi.waitFor(() => expect(downloads.state('tosho-81')!.state).toBe('done'));
    const stored = await cache.get('tosho-81');
    expect(stored!.files.map((f) => f.id)).toEqual(['8101', '8102', '8103']);
    expect(downloads.partial('tosho-81')).toEqual(stored);
  });

  it('at most three files download at once', async () => {
    tosho.releases.set(82, release(82, 6));
    downloads.request(82, identity, 'a');
    await vi.waitFor(() => expect(tosho.started).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 30));
    expect(tosho.started).toEqual([url(8201), url(8202), url(8203)]);
    expect(downloads.state('tosho-82')!.files.map((f) => f.state)).toEqual(['running', 'running', 'running', 'queued', 'queued', 'queued']);
    tosho.open(url(8202));
    await vi.waitFor(() => expect(tosho.started).toHaveLength(4));
    expect(tosho.started[3]).toBe(url(8204));
    tosho.openAll();
    await vi.waitFor(() => expect(downloads.state('tosho-82')!.state).toBe('done'));
    expect(tosho.maxInFlight).toBe(3);
  });

  it('a second request attaches and reorders what is left', async () => {
    tosho.releases.set(83, release(83, 6));
    const a = downloads.request(83, identity, 'a');
    await vi.waitFor(() => expect(tosho.started).toHaveLength(3));
    const b = downloads.request(83, reversed, 'b');
    expect(b.key).toBe(a.key);
    expect(b.state).toBe('running');
    tosho.open(url(8301));
    await vi.waitFor(() => expect(tosho.started).toHaveLength(4));
    expect(tosho.started[3]).toBe(url(8306));
    tosho.open(url(8302));
    await vi.waitFor(() => expect(tosho.started).toHaveLength(5));
    expect(tosho.started[4]).toBe(url(8305));
    tosho.openAll();
    await vi.waitFor(() => expect(downloads.state('tosho-83')!.state).toBe('done'));
    expect(tosho.started).toHaveLength(6);
    expect(new Set(tosho.started).size).toBe(6);
  });

  it('releases queue one at a time', async () => {
    tosho.releases.set(84, release(84, 1));
    tosho.releases.set(85, release(85, 1));
    downloads.request(84, identity, 'a');
    expect(downloads.request(85, identity, 'a').state).toBe('queued');
    await vi.waitFor(() => expect(tosho.started).toEqual([url(8401)]));
    await new Promise((r) => setTimeout(r, 30));
    expect(downloads.state('tosho-85')!.state).toBe('queued');
    expect(tosho.started).toEqual([url(8401)]);
    tosho.open(url(8401));
    await vi.waitFor(() => expect(downloads.state('tosho-84')!.state).toBe('done'));
    await vi.waitFor(() => expect(tosho.started).toEqual([url(8401), url(8501)]));
    expect(downloads.state('tosho-85')!.state).toBe('running');
    tosho.open(url(8501));
    await vi.waitFor(() => expect(downloads.state('tosho-85')!.state).toBe('done'));
  });

  it("the last holder's release cancels and writes no release.json", async () => {
    tosho.releases.set(86, release(86, 2));
    downloads.request(86, identity, 'a');
    downloads.request(86, identity, 'b');
    await vi.waitFor(() => expect(tosho.started).toHaveLength(2));
    tosho.open(url(8601));
    await vi.waitFor(() => expect(doneIds('tosho-86')).toEqual(['8601']));
    downloads.release('tosho-86', 'a');
    expect(downloads.state('tosho-86')!.state).toBe('running');
    downloads.release('tosho-86', 'b');
    expect(downloads.state('tosho-86')).toBeNull();
    expect(downloads.partial('tosho-86')).toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(await cache.get('tosho-86')).toBeNull();
    expect(existsSync(join(dir, 'data', 'releases', 'tosho-86', 'release.json'))).toBe(false);

    tosho.openAll();
    downloads.request(86, identity, 'c');
    await vi.waitFor(() => expect(downloads.state('tosho-86')!.state).toBe('done'));
    expect((await cache.get('tosho-86'))!.files.map((f) => f.id)).toEqual(['8601', '8602']);
  });

  it('a failed download keeps the files done so far and reports the reason', async () => {
    tosho.releases.set(87, release(87, 5));
    downloads.request(87, identity, 'a');
    await vi.waitFor(() => expect(tosho.started).toHaveLength(3));
    tosho.open(url(8701));
    await vi.waitFor(() => expect(doneIds('tosho-87')).toEqual(['8701']));
    await vi.waitFor(() => expect(tosho.started).toHaveLength(4));
    tosho.fail(url(8702), new Error('Anime Tosho answered 503'));
    await vi.waitFor(() => expect(downloads.state('tosho-87')!.state).toBe('failed'));
    const s = downloads.state('tosho-87')!;
    expect(s.reason).toBe('Anime Tosho answered 503');
    expect(s.files.find((f) => f.id === '8701')!.state).toBe('done');
    expect(s.files.find((f) => f.id === '8702')!.state).toBe('failed');
    expect(s.files.find((f) => f.id === '8703')!.state).toBe('failed');
    expect(s.files.find((f) => f.id === '8704')!.state).toBe('failed');
    expect(s.files.find((f) => f.id === '8705')!.state).toBe('queued');
    expect(tosho.started).toHaveLength(4);
    expect(doneIds('tosho-87')).toEqual(['8701']);
    expect(await cache.get('tosho-87')).toBeNull();
  });

  it('try again keeps every holder of the failed release', async () => {
    tosho.releases.set(88, release(88, 1));
    downloads.request(88, identity, 'a');
    downloads.request(88, identity, 'b');
    await vi.waitFor(() => expect(tosho.started).toEqual([url(8801)]));
    tosho.fail(url(8801), new Error('Anime Tosho answered 503'));
    await vi.waitFor(() => expect(downloads.state('tosho-88')!.state).toBe('failed'));
    expect(downloads.request(88, identity, 'a').state).not.toBe('failed');
    downloads.release('tosho-88', 'a');
    expect(downloads.state('tosho-88')).not.toBeNull();
    tosho.open(url(8801));
    await vi.waitFor(() => expect(downloads.state('tosho-88')!.state).toBe('done'));
    downloads.release('tosho-88', 'b');
    expect(downloads.state('tosho-88')).toBeNull();
  });

  it('try again keeps the files the failed download did done', async () => {
    tosho.releases.set(89, release(89, 3, 2));
    downloads.request(89, identity, 'a');
    await vi.waitFor(() => expect(tosho.started).toHaveLength(3));
    tosho.open(url(8901, 0));
    tosho.open(url(8901, 1));
    await vi.waitFor(() => expect(doneIds('tosho-89')).toEqual(['8901']));
    tosho.fail(url(8902), new Error('Anime Tosho answered 503'));
    await vi.waitFor(() => expect(downloads.state('tosho-89')!.state).toBe('failed'));
    const done = { id: '8901', state: 'done', tracks: 2, tracksDone: 2 };
    const retry = downloads.request(89, identity, 'a');
    expect(retry.files.find((f) => f.id === '8901')).toEqual(done);
    expect(retry.files.find((f) => f.id === '8902')).toEqual({ id: '8902', state: 'queued', tracks: 2, tracksDone: 0 });
    const seen: string[] = [];
    const watch = setInterval(() => { const f = downloads.state('tosho-89')?.files.find((x) => x.id === '8901'); if (f) seen.push(`${f.state}:${f.tracksDone}`); }, 1);
    tosho.openAll();
    await vi.waitFor(() => expect(downloads.state('tosho-89')!.state).toBe('done'));
    clearInterval(watch);
    expect(new Set(seen)).toEqual(new Set(['done:2']));
    expect(downloads.state('tosho-89')!.files.find((f) => f.id === '8901')).toEqual(done);
  });
});
