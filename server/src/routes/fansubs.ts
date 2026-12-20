import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { parseChosenRequest, parsePickTiming } from '@seikou/nas/nas-api';
import type { FansubBatchRequest, FansubPickRequest, FansubPickStatus, FansubTitleState, SeaDexRank, StoredSubtitle, ToshoReleaseFiles, ToshoSearchResult } from '@seikou/nas/nas-api';
import { parseDiscKey } from '@seikou/nas/disc-key';
import type { Auth } from '../auth';
import { TooLargeArchive } from '@seikou/fansubs/archive';
import { rankReleases } from '@seikou/fansubs/choose';
import type { FansubDiscs } from '../fansubs/disc-lookup';
import { episodeOfFile, mainFile, seasonEpisode } from '@seikou/fansubs/episode-files';
import { PickTooLarge } from '@seikou/fansubs/pick-store';
import { BatchRunning, NothingToGet } from '../fansubs/batches';
import type { BatchTarget, BatchTargets, FansubBatches } from '../fansubs/batches';
import { PickNotFound, TooManyPicks } from '../fansubs/picks';
import type { FansubPicks } from '../fansubs/picks';
import type { SeaDex } from '@seikou/fansubs/seadex';
import { ChosenRefused } from '../fansubs/service';
import type { FansubService } from '../fansubs/service';
import type { FansubState } from '../fansubs/state';
import { NotFoundOnTosho } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoFile, ToshoRelease } from '@seikou/fansubs/tosho';
import { titleUnits } from '../fansubs/units';
import type { Catalogue } from '@seikou/titles/catalogue';
import { json, readJson } from '../http';
import type { Handler, Response } from '../http';
import { RateLimited } from '@seikou/titles/pacer';
import { SourceUnavailable } from '@seikou/titles/sources';
import { decodeSegment, requestDevice } from './titles';
import type { TitleLibrary } from './titles';

const PREFIX = '/api/fansubs/';
/** How long `realign` waits for the alignment before answering 503 (it carries on). */
const REALIGN_WAIT_MS = 5 * 60_000;
const LANGUAGE = /^[a-z]{3}$/;
const MAX_LANGUAGES = 20;
const MAX_QUERY = 200;
const PLAYLIST = /^\d{5}$/;
/** A track name as a place keeps it, clipped as the player clips it (`placeTrackName`). */
const MAX_TRACK_NAME = 256;

/** What the fansub routes work with; built once in `main.ts`. */
export interface FansubRouteOptions {
  readonly service: FansubService;
  readonly state: FansubState;
  readonly seadex: SeaDex;
  readonly tosho: Tosho;
  readonly picks: FansubPicks;
  /** Season batches of picks, made with `batchTargets`. */
  readonly batches: FansubBatches;
  readonly lookup: FansubDiscs;
}

const notFound = (error = 'not found'): Response => json(404, { error });
const bad = (): Response => json(400, { error: 'bad-request' });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 2 ** 31;
const isAss = (format: string): boolean => /^(ASS|SSA)$/i.test(format);
const blank = (titleId: string): FansubTitleState => ({ titleId, lastRunAt: null, running: false, nothingFound: false, seasons: {}, episodes: {} });
const interactive = { urgent: true } as const;
const noStore = { 'Cache-Control': 'no-store' } as const;

/** The file of episode `number` of `season` among `files` with an ASS track (a file without one is never a match), or null. */
function fileOfEpisode<F extends ToshoFile>(files: readonly F[], season: Parameters<typeof seasonEpisode>[1], number: number): F | null {
  return files.find((f) => { const n = episodeOfFile(f.name); return n !== null && seasonEpisode(n, season) === number && f.tracks.some((t) => isAss(t.format)); }) ?? null;
}

/**
 * What a season batch gets, for `FansubBatches`: the season (the catalogue's unit) holding the playing disc's playlist,
 * and for each of its episodes the release's file of that episode and its ASS track of the asked name (as the player's
 * `sameTrack` matches it). An episode on more than one disc is targeted on the playing disc's copy when it has one, else
 * on the first the unit lists. A disc the units don't hold (a movie, or an edition other than the season's preferred
 * one) has no targets.
 */
export function batchTargets(catalogue: () => Catalogue, lookup: FansubDiscs): (req: FansubBatchRequest, release: ToshoRelease) => BatchTargets {
  return (req, release) => {
    const cat = catalogue();
    for (const t of cat.titles) {
      for (const unit of titleUnits(cat, t.id)) {
        const season = unit.season;
        if (season === null) continue;
        const ep = unit.episodes.find((e) => e.playlistId === req.playlistId && lookup.discKey(e.discId) === req.discKey);
        if (!ep) continue;
        const chosen = new Map<number, BatchTarget>();
        for (const e of unit.episodes) {
          const discKey = lookup.discKey(e.discId);
          if (discKey === null || (chosen.has(e.number) && discKey !== req.discKey)) continue;
          const file = fileOfEpisode(release.files, season, e.number);
          const track = file?.tracks.find((tr) => isAss(tr.format) && tr.name.slice(0, MAX_TRACK_NAME) === req.trackName);
          if (!file || !track) continue;
          const sameDisc = chosen.get(e.number)?.discKey === req.discKey;
          if (!sameDisc) chosen.set(e.number, { episode: e.number, discKey, playlistId: e.playlistId, fileId: file.id, track: track.track });
        }
        return { playing: ep.number, targets: [...chosen.values()] };
      }
    }
    return { playing: 0, targets: [] };
  };
}

/**
 * `/api/fansubs/…`, behind `requireToken` (401 `unauthorized` without a device). The owner's routes answer 403 `forbidden`
 * to anyone else: `GET` and `PUT languages {languages}` (400 `bad-request`), `GET titles/<id>` (the title's state),
 * `POST titles/<id>/chosen {releaseId, timing, items}` (a release the owner chose, each file to the episode given: 202 the run; 409
 * `chosen-refused` with the `reason`) and `GET` of the same (the latest run, 404 when none),
 * `POST titles/<id>/run` (202, the title runs next) and `POST titles/<id>/undelete` (204), `POST subtitles/<id>/realign`
 * (200 the subtitle, or 503 `busy` with `Retry-After: 60` when the line-up outlasts the wait and carries on) and
 * `POST subtitles/<id>/original`. The viewer routes are open to every paired person whatever `TITLE_LIBRARY` says, since a
 * pick is their own viewing (spec 2026-10-23-fansubs-design): `GET search?q&titleId`, `GET releases/<id>?discKey&playlistId`,
 * `POST picks {fileId, track, discKey, playlistId, part?, timing?}`, `GET picks/status?fileId&track&discKey&playlistId[&fromMs&toMs]` (`{stage}`, how far
 * the pick has got), `GET picks/<id>/file` and `picks/<id>/fonts/<name>`, and the season batches (spec
 * 2026-12-09-subtitle-downloads-design): `GET batches/preview?releaseId&trackName&discKey&playlistId` (`{count}`),
 * `POST batches {releaseId, trackName, discKey, playlistId, timing?}` (201 the batch; 409 `nothing-to-get`, or `batch-running` with
 * the running batch's `id`), and `GET` or `DELETE` (stop) `batches/<id>`, 404 to anyone but the person who made it. Behind a
 * closed gate a guest's search just gets no SeaDex ranks and no file matched to the playing episode, and a guest gets no
 * batches (a preview counts 0, a start is 409 `nothing-to-get`). Another method on a known route is 405, a malformed ask
 * 400 `bad-request`, an unknown title, release, pick or file 404 (`gone` when Anime Tosho no longer has it), a pick or batch
 * past the hourly limit 429 `too-many`, an archive too large 413 `too-large`, and a source that cannot be reached 503 `unavailable`.
 */
export function fansubRoutes(auth: Auth, opts: FansubRouteOptions, titles?: TitleLibrary): Handler {
  const { service, state, seadex, tosho, picks, batches, lookup } = opts;
  const catalogue = titles ? () => titles.service.catalogue() : null;

  const withMark = (s: StoredSubtitle): StoredSubtitle => (service.stale(s) ? { ...s, stale: true } : s);

  /** The ids with a saved state that are joined into title `titleId` (`aliasOf`): a later series' own id, from before the join. */
  const joinedIn = (titleId: string, cat: Catalogue): string[] => state.ids().filter((other) => other !== titleId && cat.aliasOf(other) === titleId);
  /**
   * Title `titleId`'s state, with what was saved under the ids joined into it read in for their seasons: their season
   * lines and episode marks fill in what the title's own state lacks, so a joined series' fansubs stay where they were.
   */
  const joinedState = (titleId: string, cat: Catalogue): FansubTitleState => {
    const own = state.title(titleId);
    const others = joinedIn(titleId, cat).map((other) => state.title(other)).filter((t): t is FansubTitleState => t !== null);
    if (others.length === 0) return own ?? blank(titleId);
    const runs = others.flatMap((t) => (t.lastRunAt === null ? [] : [t.lastRunAt]));
    const base = own ?? { ...blank(titleId), lastRunAt: runs.length > 0 ? Math.max(...runs) : null, nothingFound: others.every((t) => t.nothingFound) };
    return {
      ...base,
      running: base.running || others.some((t) => t.running),
      seasons: Object.assign({}, ...others.map((t) => t.seasons), base.seasons),
      episodes: Object.assign({}, ...others.map((t) => t.episodes), base.episodes),
    };
  };

  const download = async (path: string | null): Promise<Response> => {
    if (path === null) return notFound();
    try {
      const { size } = await stat(path);
      return { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'Cache-Control': 'private, no-cache' }, body: createReadStream(path) };
    } catch {
      return notFound();
    }
  };

  /** SeaDex's rank of each release (by info hash) in the entries of a title's seasons and movie; empty when SeaDex can't say. */
  const ranksFor = async (titleId: string | null): Promise<Map<string, SeaDexRank>> => {
    const ranks = new Map<string, SeaDexRank>();
    if (titleId === null || !catalogue) return ranks;
    for (const alId of new Set(titleUnits(catalogue(), titleId).map((u) => u.alId))) {
      try {
        const entry = await seadex.entry(alId, interactive);
        for (const r of entry ? rankReleases(entry) : []) if (!ranks.has(r.release.infoHash!)) ranks.set(r.release.infoHash!, r.rank);
      } catch (e) {
        if (!(e instanceof SourceUnavailable || e instanceof RateLimited)) throw e;
      }
    }
    return ranks;
  };
  const result = (r: ToshoRelease, ranks: ReadonlyMap<string, SeaDexRank>): ToshoSearchResult =>
    ({ id: r.id, title: r.title, date: r.date, seadex: ranks.get(r.infoHash.toLowerCase()) ?? null });

  /**
   * The file of the episode a disc's playlist is (a movie: the release's main file), or null when it isn't one. `parts` is how many episodes the asker's playlist plays in a row, when it plays several: a playlist that is no
   * episode's own is then the disc's play-all when the disc holds that many episodes, and its file is the first one's.
   */
  const matchedFile = (files: readonly ToshoFile[], discKey: string | null, playlistId: string | null, parts: number | null = null): ToshoFile | null => {
    if (discKey === null || playlistId === null || !catalogue) return null;
    const cat = catalogue();
    for (const t of cat.titles) {
      for (const unit of titleUnits(cat, t.id)) {
        if (unit.season === null) {
          if (unit.episodes.some((e) => lookup.discKey(e.discId) === discKey)) return mainFile(files);
          continue;
        }
        const ep = unit.episodes.find((e) => e.playlistId === playlistId && lookup.discKey(e.discId) === discKey);
        const season = unit.season;
        if (ep) return fileOfEpisode(files, season, ep.number);
        if (parts !== null) {
          const onDisc = unit.episodes.filter((e) => lookup.discKey(e.discId) === discKey);
          if (onDisc.length === parts) return fileOfEpisode(files, season, Math.min(...onDisc.map((e) => e.number)));
        }
      }
    }
    return null;
  };

  /** `seesCatalogue`: the asker may learn of the title library (an owner, or the gate is open), so the episode's file is matched. */
  const releaseFiles = async (id: number, query: URLSearchParams, seesCatalogue: boolean): Promise<Response> => {
    const release = await tosho.byId(id, interactive);
    if (!release) return notFound();
    picks.noteRelease(release);
    const files = release.files
      .map((f) => ({ file: f, tracks: f.tracks.filter((t) => isAss(t.format)).map(({ track, language, name }) => ({ track, language, name })) }))
      .filter((f) => f.tracks.length > 0);
    const parts = /^\d{1,3}$/.test(query.get('parts') ?? '') ? Number(query.get('parts')) : null;
    const matched = seesCatalogue ? matchedFile(files.map((f) => f.file), query.get('discKey'), query.get('playlistId'), parts !== null && parts >= 2 ? parts : null) : null;
    const body: ToshoReleaseFiles = {
      release: result(release, new Map()),
      files: files.map(({ file, tracks }) => ({ id: file.id, name: file.name, episode: episodeOfFile(file.name), tracks })),
      matchedFileId: matched?.id ?? null,
      timings: true,
    };
    return json(200, body, { 'Cache-Control': 'no-store' });
  };

  const parsePick = (v: unknown): FansubPickRequest | null => {
    const keys = isObject(v) ? Object.keys(v).filter((k) => k !== 'timing').sort().join() : '';
    if (!isObject(v) || !['discKey,fileId,playlistId,track', 'discKey,fileId,part,playlistId,track'].includes(keys)) return null;
    const { fileId, track, discKey, playlistId } = v;
    const timing = 'timing' in v ? parsePickTiming(v.timing) : undefined;
    if (timing === null) return null;
    const part = 'part' in v ? parsePart(isObject(v.part) ? v.part.fromMs : null, isObject(v.part) ? v.part.toMs : null) : undefined;
    return part !== null && isIndex(fileId) && isIndex(track) && typeof discKey === 'string' && parseDiscKey(discKey) !== null && typeof playlistId === 'string' && PLAYLIST.test(playlistId)
      ? { fileId, track, discKey, playlistId, ...(part ? { part } : {}), ...(timing ? { timing } : {}) }
      : null;
  };
  /** One episode's stretch of a playlist: whole milliseconds, at least a minute long and inside a day. */
  const parsePart = (fromMs: unknown, toMs: unknown): { fromMs: number; toMs: number } | null =>
    isIndex(fromMs) && isIndex(toMs) && toMs - fromMs >= 60_000 && toMs <= 86_400_000 ? { fromMs, toMs } : null;

  const isTrackName = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_TRACK_NAME;
  const isPlaying = (discKey: unknown, playlistId: unknown): boolean =>
    typeof discKey === 'string' && parseDiscKey(discKey) !== null && typeof playlistId === 'string' && PLAYLIST.test(playlistId);
  /** A whole number from a query string, or null. */
  const queryIndex = (v: string | null): number | null => (v !== null && /^\d{1,10}$/.test(v) && isIndex(Number(v)) ? Number(v) : null);

  const parseBatch = (v: unknown): FansubBatchRequest | null => {
    if (!isObject(v) || Object.keys(v).filter((k) => k !== 'timing').sort().join() !== 'discKey,playlistId,releaseId,trackName') return null;
    const { releaseId, trackName, discKey, playlistId } = v;
    const timing = 'timing' in v ? parsePickTiming(v.timing) : undefined;
    if (timing === null) return null;
    return isIndex(releaseId) && isTrackName(trackName) && isPlaying(discKey, playlistId)
      ? { releaseId, trackName, discKey: discKey as string, playlistId: playlistId as string, ...(timing ? { timing } : {}) }
      : null;
  };
  const batchQuery = (q: URLSearchParams): FansubBatchRequest | null => {
    const releaseId = queryIndex(q.get('releaseId'));
    const trackName = q.get('trackName');
    const discKey = q.get('discKey');
    const playlistId = q.get('playlistId');
    return releaseId !== null && isTrackName(trackName) && isPlaying(discKey, playlistId) ? { releaseId, trackName, discKey: discKey!, playlistId: playlistId! } : null;
  };
  const pickQuery = (q: URLSearchParams): FansubPickRequest | null => {
    const fileId = queryIndex(q.get('fileId'));
    const track = queryIndex(q.get('track'));
    const discKey = q.get('discKey');
    const playlistId = q.get('playlistId');
    const part = q.has('fromMs') || q.has('toMs') ? parsePart(queryIndex(q.get('fromMs')), queryIndex(q.get('toMs'))) : undefined;
    return part !== null && fileId !== null && track !== null && isPlaying(discKey, playlistId) ? { fileId, track, discKey: discKey!, playlistId: playlistId!, ...(part ? { part } : {}) } : null;
  };

  /** `batches…`: a guest behind a closed gate gets none, since a batch lists the season's episodes the gate hides. */
  const batchRoutes = async (req: Parameters<Handler>[0], url: URL, personId: string, seesCatalogue: boolean, segments: readonly string[]): Promise<Response> => {
    const method = req.method ?? 'GET';
    const [, id] = segments;
    if (segments.length === 1) {
      if (method !== 'POST') return json(405, { error: 'method not allowed' }, { Allow: 'POST' });
      const body = parseBatch(await readJson(req));
      if (!body) return bad();
      if (!seesCatalogue) return json(409, { error: 'nothing-to-get' });
      return json(201, await batches.start(personId, body), noStore);
    }
    if (segments.length !== 2 || !id) return notFound();
    if (id === 'preview') {
      if (method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
      const ask = batchQuery(url.searchParams);
      if (!ask) return bad();
      return json(200, { count: seesCatalogue ? await batches.preview(personId, ask) : 0 }, noStore);
    }
    if (method !== 'GET' && method !== 'DELETE') return json(405, { error: 'method not allowed' }, { Allow: 'GET, DELETE' });
    const batch = method === 'GET' ? batches.get(personId, id) : batches.stop(personId, id);
    return batch ? json(200, batch, noStore) : notFound();
  };

  const viewer = async (req: Parameters<Handler>[0], url: URL, device: { personId: string; owner: boolean }, segments: readonly string[]): Promise<Response | null> => {
    const method = req.method ?? 'GET';
    const { personId } = device;
    // Behind a closed gate (`TITLE_LIBRARY=owners`) a guest's search learns nothing of the catalogue: no ranks, no matched file.
    const seesCatalogue = device.owner || titles?.service.gate() === 'everyone';
    const [what, id, part, name, ...extra] = segments;
    if (what === 'search' && segments.length === 1) {
      if (method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
      const q = url.searchParams.get('q')?.trim() ?? '';
      if (q === '' || q.length > MAX_QUERY) return bad();
      const [found, ranks] = await Promise.all([tosho.search(q, interactive), ranksFor(seesCatalogue ? url.searchParams.get('titleId') : null)]);
      return json(200, found.map((r) => result(r, ranks)), { 'Cache-Control': 'no-store' });
    }
    if (what === 'releases' && segments.length === 2) {
      if (method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
      return /^\d{1,10}$/.test(id!) ? await releaseFiles(Number(id), url.searchParams, seesCatalogue) : notFound();
    }
    if (what === 'batches') return batchRoutes(req, url, personId, seesCatalogue, segments);
    if (what !== 'picks') return null;
    if (id === 'status' && segments.length === 2) {
      if (method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
      const ask = pickQuery(url.searchParams);
      if (!ask) return bad();
      const body: FansubPickStatus = { stage: picks.status(ask) };
      return json(200, body, noStore);
    }
    if (segments.length === 1) {
      if (method !== 'POST') return json(405, { error: 'method not allowed' }, { Allow: 'POST' });
      const body = parsePick(await readJson(req));
      return body ? json(200, await picks.pick(personId, body)) : bad();
    }
    const shape = part === 'file' && segments.length === 3 ? 'file' : part === 'fonts' && segments.length === 4 ? 'font' : null;
    if (shape === null || extra.length > 0) return notFound();
    if (method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
    return download(shape === 'file' ? picks.filePath(id!) : picks.fontPath(id!, name!));
  };

  const owner = async (req: Parameters<Handler>[0], segments: readonly string[]): Promise<Response | null> => {
    const method = req.method ?? 'GET';
    const allow = (m: string): Response | null => (method === m ? null : json(405, { error: 'method not allowed' }, { Allow: m }));
    const [what, id, action, ...extra] = segments;
    if (extra.length > 0) return notFound();
    if (what === 'languages' && segments.length === 1) {
      if (method === 'GET') return json(200, { languages: state.languages() });
      if (method !== 'PUT') return json(405, { error: 'method not allowed' }, { Allow: 'GET, PUT' });
      const body = await readJson(req);
      const codes = isObject(body) && Object.keys(body).join() === 'languages' ? body.languages : null;
      if (!Array.isArray(codes) || codes.length < 1 || codes.length > MAX_LANGUAGES || !codes.every((c) => typeof c === 'string' && LANGUAGE.test(c))) return bad();
      state.setLanguages(codes as string[]);
      return json(200, { languages: state.languages() });
    }
    if (what === 'titles' && id !== undefined && id !== '') {
      const cat = catalogue?.();
      const detail = cat?.detail(id);
      if (!cat || !detail) return notFound();
      // a joined-in title's id answers the joined title: its runs, its state and its deleted tracks are the joined title's
      const titleId = detail.title.id;
      if (action === undefined) return allow('GET') ?? json(200, { ...joinedState(titleId, cat), ...(service.takesChosen(titleId) ? { takesChosen: true as const } : {}) }, { 'Cache-Control': 'no-store' });
      if (action === 'chosen') {
        if (method === 'GET') {
          const run = service.chosenRun(titleId);
          return run ? json(200, run, { 'Cache-Control': 'no-store' }) : notFound();
        }
        if (method !== 'POST') return json(405, { error: 'method not allowed' }, { Allow: 'GET, POST' });
        const ask = parseChosenRequest(await readJson(req));
        if (!ask) return bad();
        const { run, done } = await service.chooseRelease(titleId, ask);
        // the work goes on after the answer; what each file came to is in the run
        done.catch((e: unknown) => console.warn(`fansubs: chosen release for ${titleId}: ${e instanceof Error ? e.message : String(e)}`));
        return json(202, run, { 'Cache-Control': 'no-store' });
      }
      if (action === 'run') {
        const refused = allow('POST');
        if (refused) return refused;
        // a title that already runs (a nightly run waiting for the NAS to be idle) is hurried
        return json(202, service.runNow(titleId));
      }
      if (action === 'undelete') {
        const refused = allow('POST');
        if (refused) return refused;
        for (const one of [titleId, ...joinedIn(titleId, cat)]) state.undelete(one);
        return { status: 204 };
      }
      return notFound();
    }
    if (what === 'subtitles' && id !== undefined && (action === 'realign' || action === 'original')) {
      const refused = allow('POST');
      if (refused) return refused;
      if (action === 'original') {
        const s = service.useOriginal(id);
        return s ? json(200, withMark(s)) : notFound();
      }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), REALIGN_WAIT_MS); });
      const work = service.realign(id);
      // the alignment carries on after a late answer; its failure then is only logged
      work.catch((e: unknown) => console.warn(`fansubs: realign ${id}: ${e instanceof Error ? e.message : String(e)}`));
      try {
        const s = await Promise.race([work, late]);
        if (s === 'late') return json(503, { error: 'busy' }, { 'Retry-After': '60' });
        return s ? json(200, withMark(s)) : notFound();
      } finally {
        clearTimeout(timer);
      }
    }
    return notFound();
  };

  return async (req, url) => {
    if (!url.pathname.startsWith(PREFIX)) return null;
    const device = requestDevice(auth, req.headers.authorization, url);
    if (!device) return json(401, { error: 'unauthorized' });
    const segments = url.pathname.slice(PREFIX.length).split('/').map(decodeSegment);
    try {
      const open = await viewer(req, url, device, segments);
      if (open) return open;
      if (!device.owner) return json(403, { error: 'forbidden' });
      return await owner(req, segments);
    } catch (e) {
      if (e instanceof TooManyPicks) return json(429, { error: 'too-many' }, { 'Retry-After': '600' });
      if (e instanceof PickNotFound) return notFound(e.reason);
      if (e instanceof NothingToGet) return json(409, { error: 'nothing-to-get' });
      if (e instanceof ChosenRefused) return json(409, { error: 'chosen-refused', reason: e.reason });
      if (e instanceof BatchRunning) return json(409, { error: 'batch-running', id: e.id });
      if (e instanceof NotFoundOnTosho) return notFound('gone');
      if (e instanceof TooLargeArchive || e instanceof PickTooLarge) return json(413, { error: 'too-large' });
      if (e instanceof SourceUnavailable || e instanceof RateLimited) return json(503, { error: 'unavailable' }, { 'Retry-After': '30' });
      throw e;
    }
  };
}
