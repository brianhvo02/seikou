// SPDX-License-Identifier: LGPL-3.0-or-later
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixtureFansubSources } from '@seikou/fansubs/fixture-sources';
import type { Tosho, ToshoRelease } from '@seikou/fansubs/tosho';
import { RateLimited, type PacedOptions } from '@seikou/titles/pacer';
import { downloadsOf } from '../../src/server/fansub-routes';
import { fx } from '../paths';
import { jsonOf, startRouteFixture, type RouteFixture, type SendInit } from './route-fixture';

const FANSUBS = fileURLToPath(new URL('../fixtures/fansubs/', import.meta.url));

interface Row {
  group: string;
  toshoId: number | null;
  unavailable: string | null;
}
interface ReleaseAnswer {
  key: string;
  source: string;
  group: string;
  fonts: { name: string }[];
  match: { rows: { episode: number; fileId: string | null }[]; unmatched: unknown[] };
}

const BATCH = '0123456789abcdef';
let fixture: RouteFixture;
beforeAll(async () => {
  fixture = await startRouteFixture();
});
afterAll(() => fixture.stop());

describe('fansub routes', () => {
  it('seadex route marks unfetchable releases', async () => {
    const reply = await fixture.call('/fansubs/seadex?anilist=900101');
    expect(reply.status).toBe(200);
    const answer = jsonOf<{ notes: string; comparison: string; url: string; releases: Row[] }>(reply);
    expect(answer.notes).toBe('GroupA for video and full subs; GroupB has the better signs.');
    expect(answer.url).toBe('https://releases.moe/900101/');
    expect(answer.releases.map((r) => r.group)).toEqual(['GroupA', 'GroupB', 'GroupC']);
    expect(answer.releases[0]).toMatchObject({ toshoId: 7001, unavailable: null });
    expect(answer.releases[1]).toMatchObject({ toshoId: 7002, unavailable: null });
    expect(answer.releases[2]).toMatchObject({ toshoId: null, unavailable: 'private-tracker' });
  });

  it('rejects a bad anilist id', async () => {
    expect((await fixture.call('/fansubs/seadex?anilist=abc')).status).toBe(400);
  });

  it('searches Anime Tosho', async () => {
    const reply = await fixture.call('/fansubs/search?q=GroupA');
    expect(jsonOf<unknown>(reply)).toEqual([{ toshoId: 7001, title: '[GroupA] Lantern Harbor (BD 1080p)', date: 1700000000 }]);
    expect((await fixture.call('/fansubs/search?q=')).status).toBe(400);
  });

  it('fetch returns the release with matches', async () => {
    const reply = await fixture.call('/fansubs/fetch', { method: 'POST', body: JSON.stringify({ toshoId: 7001 }) });
    expect(reply.status).toBe(200);
    await downloadsOf(fixture.app).idle();
    const release = jsonOf<ReleaseAnswer>(reply);
    expect(release).toMatchObject({ key: 'tosho-7001', source: 'tosho' });
    expect(release.match.rows).toMatchObject([
      { episode: 1, fileId: '7101' },
      { episode: 2, fileId: '7102' },
    ]);
    const again = await fixture.call('/releases/tosho-7001');
    expect(jsonOf<ReleaseAnswer>(again).match.rows[0]!.fileId).toBe('7101');
    // an offset of 1 maps episode 1 to the file numbered 2
    const shifted = jsonOf<ReleaseAnswer>(await fixture.call('/releases/tosho-7001?offset=-1'));
    expect(shifted.match.rows).toMatchObject([{ episode: 1, fileId: null }, { episode: 2, fileId: '7101' }]);
    expect((await fixture.call('/releases/tosho-7001?offset=x')).status).toBe(400);
    expect((await fixture.call('/releases/tosho-999')).status).toBe(404);
  });

  it('serves a font of a release and answers 404 for another', async () => {
    const release = jsonOf<ReleaseAnswer>(await fixture.call('/releases/tosho-7001'));
    expect(release.fonts.length).toBeGreaterThan(0);
    const font = await fixture.call(`/releases/tosho-7001/fonts/${encodeURIComponent(release.fonts[0]!.name)}`);
    expect(font.status).toBe(200);
    expect(font.body.length).toBeGreaterThan(0);
    expect((await fixture.call('/releases/tosho-7001/fonts/nope.ttf')).status).toBe(404);
  });

  it('an unknown Anime Tosho release answers 404 not-on-tosho', async () => {
    const reply = await fixture.call('/fansubs/fetch', { method: 'POST', body: JSON.stringify({ toshoId: 31337 }) });
    expect(reply.status).toBe(404);
    expect(jsonOf<{ error: string }>(reply).error).toBe('not-on-tosho');
    expect((await fixture.call('/fansubs/fetch', { method: 'POST', body: '{}' })).status).toBe(400);
  });

  it('upload then commit adds a local release', async () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello\n';
    const put = await fixture.call(`/uploads/${BATCH}/${encodeURIComponent('Lantern - 01.srt')}`, { method: 'PUT', body: srt });
    expect(put.status).toBe(200);
    const commit = await fixture.call(`/uploads/${BATCH}/commit`, { method: 'POST' });
    expect(commit.status).toBe(200);
    expect(jsonOf<ReleaseAnswer>(commit)).toMatchObject({
      source: 'local',
      match: { rows: [{ episode: 1, fileId: 'f0' }, { episode: 2, fileId: null }] },
    });
    // the batch is gone: committing again finds no subtitle file
    expect((await fixture.call(`/uploads/${BATCH}/commit`, { method: 'POST' })).status).toBe(422);
  });

  it('refuses a bad batch or file name', async () => {
    expect((await fixture.call('/uploads/xyz/a.srt', { method: 'PUT', body: 'x' })).status).toBe(400);
    expect((await fixture.call(`/uploads/${BATCH}/%2E%2E`, { method: 'PUT', body: 'x' })).status).toBe(400);
    expect((await fixture.call(`/uploads/${BATCH}/a%5Cb.srt`, { method: 'PUT', body: 'x' })).status).toBe(400);
    expect((await fixture.call(`/uploads/${BATCH}/a%00b.srt`, { method: 'PUT', body: 'x' })).status).toBe(400);
    expect((await fixture.call('/uploads/xyz/commit', { method: 'POST' })).status).toBe(400);
  });

  it('an oversized upload answers 413', async () => {
    const reply = await fixture.call(`/uploads/${BATCH}/big.ttf`, {
      method: 'PUT',
      body: 'x',
      keepOpen: true,
      headers: { 'content-length': String(60 * 1024 * 1024) },
    });
    expect(reply.status).toBe(413);
    expect(reply.headers['connection']).toBe('close');
  });

  it('a rate-limited source answers 503', async () => {
    const limited = await startRouteFixture({
      seadex: {
        entry: async () => {
          throw new RateLimited(null);
        },
      },
    });
    try {
      const reply = await limited.call('/fansubs/seadex?anilist=900101');
      expect(reply.status).toBe(503);
      expect(jsonOf<unknown>(reply)).toEqual({ error: 'source-unavailable', source: 'seadex' });
    } finally {
      await limited.stop();
    }
  });

  it('an episode list the playlist cannot hold is refused when the session is made, so the routes never match against it', async () => {
    await expect(fixture.server.sessions.create({ discDir: fx('fixtures/disc-speech'), playlistId: '00000', episodeSpec: '1-3,4-9' })).rejects.toMatchObject({
      status: 400,
      code: 'bad-episode-spec',
    });
  });
});

/** The recorded Anime Tosho with its track downloads held until a test opens them, counting the requests made. */
class HeldTosho implements Tosho {
  readonly started: string[] = [];
  readonly aborted: string[] = [];
  listings = 0;
  private readonly opened = new Set<string>();
  private readonly waiting = new Map<string, { open: () => void; fail: (e: Error) => void }>();
  private readonly inner = fixtureFansubSources(FANSUBS).tosho;

  byHash(hash: string): Promise<ToshoRelease | null> {
    return this.inner.byHash(hash);
  }
  byId(id: number): Promise<ToshoRelease | null> {
    this.listings++;
    return this.inner.byId(id);
  }
  search(q: string): Promise<readonly ToshoRelease[]> {
    return this.inner.search(q);
  }
  fontPackUrl(fileId: number): string {
    return this.inner.fontPackUrl(fileId);
  }
  async download(url: string, opts?: PacedOptions, maxBytes?: number): Promise<Buffer> {
    if (!url.includes('/attachments')) {
      this.started.push(url);
      if (!this.opened.has(url)) {
        await new Promise<void>((resolve, reject) => {
          this.waiting.set(url, { open: resolve, fail: reject });
          opts?.signal?.addEventListener(
            'abort',
            () => {
              this.aborted.push(url);
              reject(opts.signal!.reason);
            },
            { once: true },
          );
        });
      }
    }
    return this.inner.download(url, opts, maxBytes);
  }
  /** Lets the track downloads of file `fileId` finish. */
  open(fileId: number): void {
    for (const t of [0, 1]) {
      const url = `https://storage.animetosho.net/attach/0/${fileId}-${t}.ass.xz`;
      this.opened.add(url);
      this.waiting.get(url)?.open();
    }
  }
  /** Fails the held download of file `fileId`'s first track. */
  fail(fileId: number): void {
    this.waiting.get(`https://storage.animetosho.net/attach/0/${fileId}-0.ass.xz`)!.fail(new Error('the source went away'));
  }
}

interface Download {
  key: string;
  state: string;
  files: { id: string; state: string; tracks: number; tracksDone: number }[];
}
type DownloadAnswer = ReleaseAnswer & { label: string; files: { id: string; name: string; tracks: { id: string }[] }[]; download: Download | null };

const fetchBody = (toshoId: number): SendInit => ({ method: 'POST', body: JSON.stringify({ toshoId }) });

describe('release downloads through the routes', () => {
  let held: HeldTosho;
  let routes: RouteFixture;
  beforeAll(async () => {
    held = new HeldTosho();
    routes = await startRouteFixture({ tosho: held });
  });
  afterAll(() => routes.stop());

  it('fetch answers at once with the listing and a running download', async () => {
    const reply = await routes.call('/fansubs/fetch', fetchBody(7001));
    expect(reply.status).toBe(200);
    const answer = jsonOf<DownloadAnswer>(reply);
    expect(answer).toMatchObject({ key: 'tosho-7001', source: 'tosho', label: '[GroupA] Lantern Harbor (BD 1080p)', group: 'GroupA' });
    expect(answer.files.map((f) => [f.id, f.tracks.length])).toEqual([
      ['7101', 0],
      ['7102', 0],
    ]);
    expect(answer.match.rows).toMatchObject([
      { episode: 1, fileId: '7101' },
      { episode: 2, fileId: '7102' },
    ]);
    expect(answer.download).toMatchObject({ key: 'tosho-7001', state: 'running' });
    expect(answer.download!.files.map((f) => f.tracks)).toEqual([2, 1]);
  });

  it('polling shows a file done with its tracks, which the subtitle and font routes serve while the rest download', async () => {
    held.open(7101);
    await vi.waitFor(async () => {
      const answer = jsonOf<DownloadAnswer>(await routes.call('/fansubs/downloads/tosho-7001'));
      expect(answer.download!.files[0]).toMatchObject({ id: '7101', state: 'done', tracksDone: 2 });
    });
    const answer = jsonOf<DownloadAnswer>(await routes.call('/fansubs/downloads/tosho-7001'));
    expect(answer.download!.state).toBe('running');
    expect(answer.download!.files[1]).toMatchObject({ id: '7102', state: 'running' });
    expect(answer.files.map((f) => f.tracks.length)).toEqual([2, 0]);
    expect(answer.fonts.length).toBeGreaterThan(0);
    const subtitle = await routes.call('/episodes/1/subtitle?release=tosho-7001&file=7101&track=t0');
    expect(subtitle.status).toBe(200);
    expect(subtitle.body.toString('utf8')).toContain('[Events]');
    expect((await routes.call('/episodes/2/subtitle?release=tosho-7001&file=7102&track=t0')).status).toBe(404);
    const font = await routes.call(`/releases/tosho-7001/fonts/${encodeURIComponent(answer.fonts[0]!.name)}`);
    expect(font.status).toBe(200);
    const partial = jsonOf<DownloadAnswer>(await routes.call('/releases/tosho-7001'));
    expect(partial.files.map((f) => f.tracks.length)).toEqual([2, 0]);
  });

  it('once complete, the release answers with no download, and a fetch makes no request', async () => {
    held.open(7102);
    await vi.waitFor(async () => {
      expect(jsonOf<DownloadAnswer>(await routes.call('/fansubs/downloads/tosho-7001')).download).toBeNull();
    });
    // the listing the fetch read was the one the download used
    expect(held.listings).toBe(1);
    const listings = held.listings;
    const started = held.started.length;
    const answer = jsonOf<DownloadAnswer>(await routes.call('/fansubs/fetch', fetchBody(7001)));
    expect(answer.download).toBeNull();
    expect(answer.files.map((f) => f.tracks.length)).toEqual([2, 1]);
    expect(held.listings).toBe(listings);
    expect(held.started.length).toBe(started);
  });

  it('a release whose stored files went is downloaded again, though its download ended done', async () => {
    rmSync(join(routes.dataDir, 'releases', 'tosho-7001', '7102-t0.ass'));
    const answer = jsonOf<DownloadAnswer>(await routes.call('/fansubs/fetch', fetchBody(7001)));
    expect(answer.download).not.toBeNull();
    await vi.waitFor(async () => {
      expect(jsonOf<DownloadAnswer>(await routes.call('/fansubs/downloads/tosho-7001')).download).toBeNull();
    });
  });

  it('DELETE by the only session that holds a download cancels it', async () => {
    const answer = jsonOf<DownloadAnswer>(await routes.call('/fansubs/fetch', fetchBody(7002)));
    expect(['queued', 'running']).toContain(answer.download!.state);
    await vi.waitFor(() => expect(held.started).toContain('https://storage.animetosho.net/attach/0/7201-0.ass.xz'));
    const removed = await routes.call('/fansubs/downloads/tosho-7002', { method: 'DELETE' });
    expect(removed.status).toBe(204);
    await vi.waitFor(() => expect(held.aborted).toContain('https://storage.animetosho.net/attach/0/7201-0.ass.xz'));
    expect((await routes.call('/fansubs/downloads/tosho-7002')).status).toBe(404);
  });

  it('a try again keeps the episodes the failed download gave while it waits its turn', async () => {
    const own = new HeldTosho();
    const other = await startRouteFixture({ tosho: own });
    const poll = async (key: string): Promise<DownloadAnswer> => jsonOf<DownloadAnswer>(await other.call(`/fansubs/downloads/${key}`));
    try {
      await other.call('/fansubs/fetch', fetchBody(7001));
      own.open(7101);
      await vi.waitFor(async () => expect((await poll('tosho-7001')).download!.files[0]!.state).toBe('done'));
      await vi.waitFor(() => expect(own.started).toContain('https://storage.animetosho.net/attach/0/7102-0.ass.xz'));
      own.fail(7102);
      await vi.waitFor(async () => expect((await poll('tosho-7001')).download!.state).toBe('failed'));
      // another release holds the queue, so the try again waits
      await other.call('/fansubs/fetch', fetchBody(7002));
      await vi.waitFor(async () => expect((await poll('tosho-7002')).download!.state).toBe('running'));
      const retry = jsonOf<DownloadAnswer>(await other.call('/fansubs/fetch', fetchBody(7001)));
      expect(retry.download!.state).toBe('queued');
      expect(retry.files.map((f) => f.tracks.length)).toEqual([2, 0]);
      expect((await other.call('/episodes/1/subtitle?release=tosho-7001&file=7101&track=t0')).status).toBe(200);
      own.open(7201);
      own.open(7102);
      await vi.waitFor(async () => expect((await poll('tosho-7001')).download).toBeNull());
    } finally {
      await other.stop();
    }
  });

  it('downloads the files in the order of the episodes they match at the offset', async () => {
    const own = new HeldTosho();
    const other = await startRouteFixture({ tosho: own });
    try {
      // at offset 1 the file numbered 02 is episode 1, and the one numbered 01 matches no episode
      await other.call('/fansubs/fetch?offset=1', fetchBody(7001));
      await vi.waitFor(() => expect(own.started.length).toBeGreaterThan(0));
      expect(own.started[0]).toBe('https://storage.animetosho.net/attach/0/7102-0.ass.xz');
    } finally {
      await other.stop();
    }
  });
});
