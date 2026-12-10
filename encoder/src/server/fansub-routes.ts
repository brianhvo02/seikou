// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { rankReleases } from '@seikou/fansubs/choose';
import { FetchCache } from '@seikou/fansubs/fetch-cache';
import type { SeaDexRelease } from '@seikou/fansubs/seadex';
import { NotFoundOnTosho, type ToshoFile, type ToshoRelease } from '@seikou/fansubs/tosho';
import { readBody } from '../../../server/src/http';
import { ReleaseCache, UploadRejected, type CachedRelease } from '../subs/release-cache';
import { ReleaseDownloads, type ReleaseDownload } from '../subs/release-downloads';
import { matchRelease } from '../subs/release-match';
import { SubtitleEncodingError } from '../subs/srt-to-ass';
import { DiscRequestError, episodePlans } from './disc-routes';
import { httpError, json, sessionRoute, type AppContext, type HelperSession, type RouteTable } from './http';
import { answerUnavailable } from './title-routes';

// The fansub half of the helper's API: SeaDex's recommendations for the show the user picked, Anime Tosho search and
// fetch, the user's own uploads, and the releases the cache holds, each with its match against the session's episodes.

/** Budget of the download cache under `<data>/cache/fansubs`. */
const FETCH_CACHE_BYTES = 512 * 1024 * 1024;
/** Largest single upload: a font's limit, since the release cache holds subtitle files to a lower one. */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Files one upload batch may hold. */
const MAX_BATCH_FILES = 200;
const BATCH_PATTERN = /^[0-9a-f]{16}$/;

const caches = new WeakMap<AppContext, ReleaseCache>();

/**
 * The one `ReleaseCache` of the app, made on first use from its data directory and Anime Tosho source; every route
 * of every session that reads releases shares it.
 */
export function releaseCacheOf(app: AppContext): ReleaseCache {
  let cache = caches.get(app);
  if (!cache) {
    const fetchCache = new FetchCache(join(app.dataDir, 'cache', 'fansubs'), FETCH_CACHE_BYTES);
    cache = new ReleaseCache(app.dataDir, { tosho: app.sources.tosho, fetchCache });
    caches.set(app, cache);
  }
  return cache;
}

const downloads = new WeakMap<AppContext, ReleaseDownloads>();

/**
 * The one `ReleaseDownloads` of the app, over its `ReleaseCache`: every Anime Tosho release the helper downloads goes
 * through it, so the app's sessions share one queue and one partial state per release.
 */
export function downloadsOf(app: AppContext): ReleaseDownloads {
  let queue = downloads.get(app);
  if (!queue) {
    queue = new ReleaseDownloads(releaseCacheOf(app));
    downloads.set(app, queue);
  }
  return queue;
}

/** The Anime Tosho id of a release key `tosho-<id>`, or null for any other key. */
function toshoIdOf(key: string): number | null {
  const m = /^tosho-(\d{1,15})$/.exec(key);
  return m ? Number(m[1]) : null;
}

/**
 * A release as far as it is known: the one stored complete, with no download; else, while a download of it is
 * known, the release built from its listing (every file, those not done yet with no tracks) and the files and fonts
 * done so far, with the download's state. Null when neither is.
 */
async function knownRelease(app: AppContext, key: string): Promise<{ release: CachedRelease; download: ReleaseDownload | null } | null> {
  const cache = releaseCacheOf(app);
  const complete = await cache.getComplete(key);
  if (complete) return { release: complete, download: null };
  const queue = downloadsOf(app);
  const download = queue.state(key);
  const toshoId = toshoIdOf(key);
  if (!download || toshoId === null) return null;
  const listing = cache.knownListing(toshoId);
  return { release: downloadingRelease(key, listing, queue.partial(key)), download: listed(download, listing) };
}

/** `download` with its files listed from `listing` as queued while the download has not read its listing yet. */
function listed(download: ReleaseDownload, listing: ToshoRelease | null): ReleaseDownload {
  if (download.files.length > 0 || !listing) return download;
  return { ...download, files: listing.files.map((f) => ({ id: String(f.id), state: 'queued', tracks: f.tracks.length, tracksDone: 0 })) };
}

/** A downloading release: `listing`'s files in order, each from `partial` once done, else with no tracks yet. */
function downloadingRelease(key: string, listing: ToshoRelease | null, partial: CachedRelease | null): CachedRelease {
  const done = new Map((partial?.files ?? []).map((f) => [f.id, f]));
  const files = listing ? listing.files.map((f) => done.get(String(f.id)) ?? { id: String(f.id), name: f.name, tracks: [] }) : [...done.values()];
  const title = listing?.title ?? partial?.label ?? '';
  return {
    key,
    source: 'tosho',
    label: title,
    group: partial?.group ?? /^\[([^\]]+)\]/.exec(title)?.[1] ?? '',
    files,
    fonts: partial?.fonts ?? [],
    ...(partial?.skipped ? { skipped: partial.skipped } : {}),
  };
}

/**
 * The order to download a release's files in for episodes 1 to `count` at `offset`: each episode's chosen file in
 * episode order, then the episodes' other candidates, then (as `fetchTosho` goes on in listing order) the rest.
 */
function fileOrder(count: number, offset: number): (files: readonly ToshoFile[]) => readonly number[] {
  const episodes = Array.from({ length: count }, (_, i) => i + 1);
  return (files) => {
    const at = new Map(files.map((f, i) => [String(f.id), i]));
    const { rows } = matchRelease(
      files.map((f) => ({ id: String(f.id), name: f.name, tracks: [] })),
      episodes,
      offset,
    );
    const ids = [...rows.flatMap((r) => (r.fileId === null ? [] : [r.fileId])), ...rows.flatMap((r) => r.candidates.slice(1))];
    return ids.map((id) => at.get(id)!);
  };
}

/** The number of episodes in the session's plan, or null after answering as `answerRelease` does when there is none. */
async function episodeCount(res: ServerResponse, session: HelperSession): Promise<number | null> {
  try {
    return (await episodePlans(session)).length;
  } catch (e) {
    if (e instanceof DiscRequestError) {
      httpError(res, e.status, e.code, e.message);
      return null;
    }
    throw e;
  }
}

/** The request's query parameters. */
function queryOf(req: IncomingMessage): URLSearchParams {
  return new URL(req.url ?? '/', 'http://helper.invalid').searchParams;
}

/** The `offset` query parameter (episodes the release numbered before this disc's first), 0 when absent; null when it is not a whole number. */
function offsetOf(req: IncomingMessage): number | null {
  const raw = queryOf(req).get('offset');
  if (raw === null || raw === '') return 0;
  return /^-?\d{1,6}$/.test(raw) ? Number(raw) : null;
}

/**
 * Answers `release` with `extra` and its `match` against the session's episodes, 1 to N for the N episodes of its plan
 * (`episodePlans`, the one `GET /api/sessions/<id>/episodes` answers from); a playlist the plan cannot be made for
 * answers as that route does (422 `bad-episode-spec` or `no-audio`).
 */
async function answerRelease(
  res: ServerResponse,
  session: HelperSession,
  release: CachedRelease,
  offset: number,
  extra: { download?: ReleaseDownload | null } = {},
): Promise<void> {
  const count = await episodeCount(res, session);
  if (count === null) return;
  const episodes = Array.from({ length: count }, (_, i) => i + 1);
  json(res, 200, { ...release, match: matchRelease(release.files, episodes, offset), ...extra });
}

/**
 * Runs `body`, turning an upstream failure into its answer: 503 `source-unavailable` for a failing or throttled
 * `source`, 404 `not-on-tosho` for a release or download Anime Tosho lacks. Other errors propagate.
 */
async function upstream(res: ServerResponse, source: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    if (e instanceof NotFoundOnTosho) return httpError(res, 404, 'not-on-tosho', 'Anime Tosho does not have that release.');
    if (!answerUnavailable(res, e, source)) throw e;
  }
}

/** Percent-decodes a path part; null when it does not decode. */
function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** Whether `name` is a plain file name: no slash, backslash, NUL, `.` or `..`, at most 255 bytes. */
function plainName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name) && Buffer.byteLength(name) <= 255;
}

/** Answers 413 with `Connection: close`, so a client still sending its body is cut off. */
function tooLarge(res: ServerResponse): void {
  res.setHeader('Connection', 'close');
  httpError(res, 413, 'too-large', 'That file is too large.');
}

/** The folder a batch's files wait in until commit. */
const batchDir = (app: AppContext, batch: string): string => join(app.dataDir, 'uploads', batch);

interface SeaDexRow {
  readonly group: string;
  readonly tracker: string;
  readonly isBest: boolean;
  readonly dualAudio: boolean;
  readonly tags: readonly string[];
  readonly toshoId: number | null;
  readonly unavailable: null | 'private-tracker' | 'not-on-tosho';
}

/**
 * A session's fansub routes, under `/api/sessions/<id>`:
 *
 *   GET  /fansubs/seadex?anilist=<id>     `{ notes, comparison, url, releases }`: the public releases in
 *                                         `rankReleases` order, then the private-tracker ones, each with its
 *                                         Anime Tosho id (`toshoId`) or why it has none (`unavailable`)
 *   GET  /fansubs/search?q=               Anime Tosho releases `{ toshoId, title, date }[]`, date in epoch seconds
 *   POST /fansubs/fetch?offset=           body `{ toshoId }`; answers at once: a release stored complete plus `match`
 *                                         and `download: null`; else, after reading its listing, the release as
 *                                         far as it has downloaded (every file listed, those not done with no
 *                                         tracks) plus `match` and `download` (`ReleaseDownload`), with the
 *                                         session as one of the download's holders and its files ordered by the
 *                                         episodes they match at `offset`
 *   GET  /fansubs/downloads/<key>?offset= the same answer for a release stored or downloading, as it is now;
 *                                         404 `not-found` otherwise
 *   DELETE /fansubs/downloads/<key>       204: the session no longer holds the download, which is cancelled once
 *                                         no session does
 *   PUT  /uploads/<batch>/<name>          one raw file of an upload batch (`batch`: 16 lower-case hex digits)
 *   POST /uploads/<batch>/commit?offset=  stores the batch as a local release and removes it; answers as fetch does
 *   GET  /releases/<key>?offset=          a cached release plus `match`, or a downloading one as far as it goes,
 *                                         with `download` as the downloads route answers it
 *   GET  /releases/<key>/fonts/<name>     a font of the release, or of the files a download has done so far
 *
 * `match` is `matchRelease` of the release's files against the session's episodes 1 to N, with `offset` as the
 * episode offset. Errors: 400 `bad-request` or `empty-query`, 404 `not-on-tosho` or `not-found`, 413 `too-large`,
 * 422 `upload-rejected` or `bad-encoding`, 503 `source-unavailable` with the failing `source`.
 */
export const fansubRoutes: RouteTable = [
  [
    'GET',
    /^\/fansubs\/seadex$/,
    sessionRoute(async (req, res, _match, app) => {
      const raw = queryOf(req).get('anilist') ?? '';
      if (!/^\d{1,9}$/.test(raw)) return httpError(res, 400, 'bad-request', 'anilist must be an AniList id.');
      const alId = Number(raw);
      await upstream(res, 'seadex', async () => {
        const entry = await app.sources.seadex.entry(alId, { urgent: true });
        const releases: SeaDexRow[] = [];
        const row = async (r: SeaDexRelease): Promise<SeaDexRow> => {
          const toshoId = r.infoHash === null ? null : ((await app.sources.tosho.byHash(r.infoHash, { urgent: true }))?.id ?? null);
          const unavailable = r.infoHash === null ? 'private-tracker' : toshoId === null ? 'not-on-tosho' : null;
          return { group: r.group, tracker: r.tracker, isBest: r.isBest, dualAudio: r.dualAudio, tags: r.tags, toshoId, unavailable };
        };
        if (entry) {
          for (const { release } of rankReleases(entry)) releases.push(await row(release));
          for (const r of entry.releases) if (r.infoHash === null) releases.push(await row(r));
        }
        json(res, 200, { notes: entry?.notes ?? '', comparison: entry?.comparison ?? '', url: `https://releases.moe/${alId}/`, releases });
      });
    }),
  ],
  [
    'GET',
    /^\/fansubs\/search$/,
    sessionRoute(async (req, res, _match, app) => {
      const q = queryOf(req).get('q')?.trim() ?? '';
      if (q === '') return httpError(res, 400, 'empty-query', 'Type something to search for.');
      await upstream(res, 'tosho', async () => {
        const found = await app.sources.tosho.search(q, { urgent: true });
        json(res, 200, found.map((r) => ({ toshoId: r.id, title: r.title, date: r.date })));
      });
    }),
  ],
  [
    'POST',
    /^\/fansubs\/fetch$/,
    sessionRoute(async (req, res, _match, app, session) => {
      const offset = offsetOf(req);
      if (offset === null) return httpError(res, 400, 'bad-request', 'offset must be a whole number.');
      const bytes = await readBody(req, 16 * 1024);
      if (bytes === null) return tooLarge(res);
      let toshoId: unknown;
      try {
        toshoId = (JSON.parse(bytes.toString('utf8')) as { toshoId?: unknown } | null)?.toshoId;
      } catch {
        toshoId = undefined;
      }
      if (typeof toshoId !== 'number' || !Number.isSafeInteger(toshoId) || toshoId <= 0) {
        return httpError(res, 400, 'bad-request', 'The body must be { "toshoId": <number> }.');
      }
      const id = toshoId;
      const key = `tosho-${id}`;
      const cache = releaseCacheOf(app);
      // a release stored complete needs no download; a download only remembered as done is not trusted
      const complete = await cache.getComplete(key);
      if (complete) return answerRelease(res, session, complete, offset, { download: null });
      await upstream(res, 'tosho', async () => {
        const listing = await cache.toshoListing(id);
        const count = await episodeCount(res, session);
        if (count === null) return;
        const queue = downloadsOf(app);
        const download = listed(queue.request(id, fileOrder(count, offset), session.id), listing);
        await answerRelease(res, session, downloadingRelease(key, listing, queue.partial(key)), offset, { download });
      });
    }),
  ],
  [
    'GET',
    /^\/fansubs\/downloads\/([^/]+)$/,
    sessionRoute(async (req, res, match, app, session) => {
      const offset = offsetOf(req);
      if (offset === null) return httpError(res, 400, 'bad-request', 'offset must be a whole number.');
      const known = await knownRelease(app, decode(match[1]!) ?? '');
      if (!known) return httpError(res, 404, 'not-found', 'No such release or download.');
      await answerRelease(res, session, known.release, offset, { download: known.download });
    }),
  ],
  [
    'DELETE',
    /^\/fansubs\/downloads\/([^/]+)$/,
    sessionRoute(async (_req, res, match, app, session) => {
      const key = decode(match[1]!);
      if (key === null || toshoIdOf(key) === null) return httpError(res, 400, 'bad-request', 'Bad release key.');
      downloadsOf(app).release(key, session.id);
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
    }),
  ],
  [
    'PUT',
    /^\/uploads\/([^/]+)\/([^/]+)$/,
    sessionRoute(async (req, res, match, app) => {
      const batch = decode(match[1]!);
      const name = decode(match[2]!);
      if (batch === null || !BATCH_PATTERN.test(batch) || name === null || !plainName(name)) {
        return httpError(res, 400, 'bad-request', 'Bad batch or file name.');
      }
      const dir = batchDir(app, batch);
      const present = await readdir(dir).catch(() => [] as string[]);
      if (present.length >= MAX_BATCH_FILES && !present.includes(name)) {
        return httpError(res, 400, 'bad-request', 'Too many files in one upload.');
      }
      const body = await readBody(req, MAX_UPLOAD_BYTES);
      if (body === null) return tooLarge(res);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, name), body);
      json(res, 200, { name, size: body.length });
    }),
  ],
  [
    'POST',
    /^\/uploads\/([^/]+)\/commit$/,
    sessionRoute(async (req, res, match, app, session) => {
      const batch = decode(match[1]!);
      const offset = offsetOf(req);
      if (batch === null || !BATCH_PATTERN.test(batch) || offset === null) return httpError(res, 400, 'bad-request', 'Bad batch or offset.');
      const dir = batchDir(app, batch);
      let release: CachedRelease;
      try {
        const names = await readdir(dir).catch(() => [] as string[]);
        const files = await Promise.all(names.map(async (name) => ({ name, bytes: new Uint8Array(await readFile(join(dir, name))) })));
        release = await releaseCacheOf(app).addLocal(files);
      } catch (e) {
        // the batch goes before the answer, so a retry never finds it half removed
        await rm(dir, { recursive: true, force: true });
        if (e instanceof UploadRejected) return json(res, 422, { error: 'upload-rejected', message: e.message, fileName: e.fileName });
        if (e instanceof SubtitleEncodingError) return json(res, 422, { error: 'bad-encoding', message: e.message });
        throw e;
      }
      await rm(dir, { recursive: true, force: true });
      await answerRelease(res, session, release, offset);
    }),
  ],
  [
    'GET',
    /^\/releases\/([^/]+)$/,
    sessionRoute(async (req, res, match, app, session) => {
      const offset = offsetOf(req);
      if (offset === null) return httpError(res, 400, 'bad-request', 'offset must be a whole number.');
      const key = decode(match[1]!) ?? '';
      const known = await knownRelease(app, key);
      if (known) return answerRelease(res, session, known.release, offset, { download: known.download });
      // stored with a file gone and not downloading: answered as stored, as before
      const stored = await releaseCacheOf(app).get(key);
      if (!stored) return httpError(res, 404, 'not-found', 'No such release.');
      await answerRelease(res, session, stored, offset);
    }),
  ],
  [
    'GET',
    /^\/releases\/([^/]+)\/fonts\/([^/]+)$/,
    sessionRoute(async (_req, res, match, app) => {
      const cache = releaseCacheOf(app);
      const key = decode(match[1]!) ?? '';
      const name = decode(match[2]!);
      const font =
        downloadsOf(app).partial(key)?.fonts.find((f) => f.name === name) ?? (await cache.get(key))?.fonts.find((f) => f.name === name);
      if (!font) return httpError(res, 404, 'not-found', 'No such font.');
      const bytes = await cache.read(font.path);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.length),
        'Cache-Control': 'no-store',
      });
      res.end(bytes);
    }),
  ],
];
