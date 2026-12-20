import type { DiscFilm, DiscFilms, DiscListing, DiscListings, OwnerChoice, TitleDetail, TitleKind } from '@seikou/nas/nas-api';
import { AuthConflict, AuthNotFound } from '../auth';
import type { Auth, Device, Person, PersonRef } from '../auth';
import type { BdjStore } from '../bdj-store';
import { DEFAULT_APP_URL } from '../config';
import { formatCode, pairingLink, unregisterCodes } from '../codes';
import type { CodeRegistrar } from '../codes';
import { HttpError, json, readJson } from '../http';
import type { Handler, Response } from '../http';
import type { Library } from '../library';
import { LEVEL_LABELS } from '../levels/level-service';
import type { LevelService } from '../levels/level-service';
import type { OtherReleaseService } from '../lineups/service';
import type { RelayState } from '../rtc/relay';
import type { DiscEvidence } from '../titles/evidence';
import { groupKey } from '@seikou/titles/match';
import { foundEpisodeCount } from '@seikou/titles/episodes';
import { DiscListingsError, filmShaped, MergeCycleError, parseDiscFilms, parseDiscListings, parseEditionTag } from '@seikou/titles/owner-store';
import { parseName } from '@seikou/titles/parse-name';
import { SourceUnavailable } from '@seikou/titles/sources';
import { discVolume } from '@seikou/titles/volume';
import type { TitleLibrary } from './titles';

/** What `adminRoutes` needs; each optional piece left out makes its routes answer 404. */
export interface AdminOptions {
  /** The disc library: rescans, drives, and the evidence discs are filed from. */
  library: Library;
  /** Each person's BD-J saved data: its size is listed, and it is cleared with the person. */
  bdjStore: BdjStore;
  /** The `https` route registered with each code: this server's public API base. */
  publicBase: string;
  /** The player pairing links open (ends in `/`); the hosted app by default. */
  appUrl?: string;
  /** The rendezvous Worker pairing links name; without one they name this server. */
  rendezvousUrl?: string;
  /** Absent until the rendezvous client exists: codes then come back with `rendezvous: false`. */
  registrar?: CodeRegistrar;
  /** How long a code waits for its rendezvous registration before it is returned with `rendezvous: false`. */
  registrarDeadlineMs?: number;
  /** The title library; its owner routes answer 404 without it. */
  titles?: TitleLibrary;
  /** The Cloudflare relay's settings and usage; `admin/relay` answers 404 without it. */
  relay?: RelayState;
  /** The line-ups of episodes two editions both hold: a season's counts go out with its editions. */
  lineUps?: Pick<OtherReleaseService, 'counts'>;
  /** The quality levels; `admin/encoding` answers 404 without them. */
  levels?: Pick<LevelService, 'encodingNow'>;
  /** The clock in milliseconds since the epoch (the lookup limiter's); default `Date.now`. */
  now?: () => number;
  /** How long an owner's lookup may take before it answers 503. Default 10 s. */
  lookupTimeoutMs?: number;
}

const REGISTRAR_DEADLINE_MS = 5_000;

/** `promise`, or a rejection once `ms` have passed. */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The bearer token of `Authorization`, if any. */
export function bearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return m ? m[1]! : null;
}

/** An Auth failure as its answer: 404 for an unknown person or device, 409 for the last owner, 400 for a bad name. */
function authFailure(err: unknown): Response {
  if (err instanceof AuthNotFound) return json(404, { error: err.message });
  if (err instanceof AuthConflict) return json(409, { error: err.reason });
  if (err instanceof RangeError) return json(400, { error: 'bad name' });
  throw err;
}

/** Runs an Auth change, answering its failure. */
function attempt<T>(change: () => T): { ok: T } | { failed: Response } {
  try {
    return { ok: change() };
  } catch (err) {
    return { failed: authFailure(err) };
  }
}

/** A person as the admin screen shows them, with their devices and saved bytes. */
function personView(person: Person, devices: readonly Device[], store: BdjStore) {
  return {
    id: person.id,
    name: person.name,
    owner: person.owner,
    createdAt: person.createdAt,
    savedBytes: store.usage(person.id),
    devices: devices.filter((d) => d.personId === person.id).map(({ id, name, pairedAt, lastSeen, lastRoute }) => ({ id, name, pairedAt, lastSeen, lastRoute })),
  };
}

/** `{personId}` or `{newPerson: {name, owner}}`, each with an optional `invite`; null for anything else. */
function parseCodeRequest(body: unknown): { ref: PersonRef; invite: boolean } | null {
  if (!isObject(body)) return null;
  const invite = body.invite ?? false;
  if (typeof invite !== 'boolean') return null;
  if (hasKeys(body, ['personId'], ['invite'])) return typeof body.personId === 'string' ? { ref: { personId: body.personId }, invite } : null;
  if (!hasKeys(body, ['newPerson'], ['invite'])) return null;
  const p = body.newPerson;
  if (!isObject(p) || !hasKeys(p, ['name', 'owner']) || typeof p.name !== 'string' || typeof p.owner !== 'boolean') return null;
  return { ref: { newPerson: { name: p.name, owner: p.owner } }, invite };
}

/** `GET admin/relay` → `{enabled, allowPaid, usage}`; `PUT admin/relay {enabled?, allowPaid?}` changes the settings and answers the same. */
async function relayRoute(req: Parameters<Handler>[0], relay: RelayState): Promise<Response> {
  if (req.method === 'PUT') {
    const body = await readJson(req);
    if (!isObject(body) || Object.keys(body).length === 0 || !hasKeys(body, [], ['enabled', 'allowPaid'])) throw new HttpError(400, 'bad relay settings');
    if ((body.enabled !== undefined && typeof body.enabled !== 'boolean') || (body.allowPaid !== undefined && typeof body.allowPaid !== 'boolean')) {
      throw new HttpError(400, 'bad relay settings');
    }
    relay.set({ ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}), ...(body.allowPaid !== undefined ? { allowPaid: body.allowPaid as boolean } : {}) });
  }
  return json(200, { ...relay.settings(), usage: relay.usage() });
}

/**
 * `GET admin/encoding` → `{encoding}`: each viewing the GPU is leased to, with the person, device, disc and level. The
 * disc is named by the catalogue's display name when it is filed and has one, else the last segment of its folder.
 */
function encodingRoute(auth: Auth, levels: Pick<LevelService, 'encodingNow'>, library: Library, titles: TitleLibrary | undefined): Response {
  const viewings = levels.encodingNow();
  const devices = new Map(auth.devices().map((d) => [d.id, d]));
  const people = new Map(auth.people().map((p) => [p.id, p.name]));
  const filed = new Map<string, string>();
  if (viewings.length > 0 && titles) {
    const catalogue = titles.service.catalogue();
    const slots = (s: { copies: readonly { discId: string; displayName: string | null }[] }): void => {
      for (const c of s.copies) if (c.displayName) filed.set(c.discId, c.displayName);
    };
    for (const t of catalogue.titles) {
      const detail = catalogue.detail(t.id);
      if (!detail) continue;
      detail.extras.forEach(slots);
      for (const s of detail.seasons) [...s.discs, ...s.extras].forEach(slots);
    }
  }
  const encoding = viewings.map((v) => {
    const device = devices.get(v.deviceId);
    const disc = library.disc(v.discId);
    return {
      personName: (device && people.get(device.personId)) ?? 'Unknown',
      deviceName: device?.name ?? 'Unknown device',
      discName: filed.get(v.discId) ?? (disc ? disc.path.slice(disc.path.lastIndexOf('/') + 1) : 'Unknown disc'),
      level: v.level,
      label: LEVEL_LABELS[v.level],
      gpuPercent: Math.round(v.gpuShare * 100),
    };
  });
  return json(200, { encoding }, { 'Cache-Control': 'no-store' });
}

/**
 * `/api/admin/*`, for owner devices only; the token must come as `Authorization: Bearer` (a `t=` query is not accepted
 * here). 401 `unauthorized` without a valid token, 403 `forbidden` for a device that is not an owner's. Routes, with
 * their errors:
 * - `GET people`, `POST people {name, owner?}` (201), `PATCH people/<id> {name?, owner?}`, `DELETE people/<id>` (204,
 *   clears the person's saved data and unregisters their codes): 400 for a bad body or name, 404 for an unknown person,
 *   409 `last-owner` when the change would leave no owner device. `DELETE people/<id>/saved-data` (204) clears only the
 *   saved data; its one error is 404 `unknown person`.
 * - `GET devices`, `PATCH devices/<id> {personId}` (move), `DELETE devices/<id>` (revoke): the same errors.
 * - `GET codes`, `POST codes {personId | newPerson: {name, owner}, invite?}` (answers the code, link and whether the
 *   rendezvous registered it), `DELETE codes/<id>`.
 * - `GET drives`, `POST drives/<name>/forget` (404 `unknown-drive`, 409 `drive-present` or `scanning`), `POST rescan` (202).
 * - With the title library: `GET lookup`, `GET anilist-place/<id>`, `GET anilist-seasons/<id>`, the disc choices, own
 *   titles, names, music, season links, series links, series joins (`GET series-joins`, `PUT series-joins/<key>
 *   {as}`: 400 `bad key` or `bad join`; `POST series-joins {first, second}` joins two series titles by hand, the
 *   second after the first: 409 `cannot-join`), re-readings (`GET rereadings`, `PUT rereadings/<discId> {keepAsFiled}`: 400
 *   `bad keep`, 404 `unknown disc`), editions (`GET editions/<titleId>`, `PUT editions/<key>`,
 *   `PUT editions/discs/<discId>`, `PUT editions/preferred/<titleId>`: `editionRoute`, `editionTargetRoute`), the
 *   Unsorted and Hidden lists, `PUT settings/title-library` and `GET metadata/status` (`titleAdminRoute`, `choiceRoute`).
 * - `GET` and `PUT relay` with the relay, `GET encoding` with the quality levels.
 */
export function adminRoutes(auth: Auth, opts: AdminOptions): Handler {
  const lookups = new LookupLimiter(opts.now ?? Date.now);
  return async (req, url) => {
    const path = url.pathname;
    if (path !== '/api/admin' && !path.startsWith('/api/admin/')) return null;
    const token = bearerToken(req.headers.authorization);
    const device = token === null ? null : auth.verify(token);
    if (!device) return json(401, { error: 'unauthorized' });
    if (!device.owner) return json(403, { error: 'forbidden' });

    const [, , , collection, id, ...rest] = path.split('/');
    if (rest.length > 0) {
      // the three-segment routes
      if (opts.titles && collection === 'discs' && rest.length === 1 && rest[0] === 'choice') return choiceRoute(req.method, decode(id!), req, opts.library, opts.titles);
      if (opts.titles && collection === 'discs' && rest.length === 1 && rest[0] === 'films') return filmsRoute(req.method, decode(id!), req, opts.library, opts.titles);
      if (opts.titles && collection === 'discs' && rest.length === 1 && rest[0] === 'listings') return listingsRoute(req.method, decode(id!), req, opts.library, opts.titles);
      if (opts.titles && req.method === 'PUT' && collection === 'editions' && rest.length === 1 && (id === 'discs' || id === 'preferred')) {
        return editionTargetRoute(id, decode(rest[0]!), req, opts.library, opts.titles);
      }
      if (req.method === 'POST' && collection === 'drives' && rest.length === 1 && rest[0] === 'forget') {
        const outcome = await opts.library.forget(decode(id!));
        if (outcome === 'unknown') return json(404, { error: 'unknown-drive' });
        if (outcome === 'present') return json(409, { error: 'drive-present', message: 'This drive was found at the last scan, so its discs stay.' });
        if (outcome === 'scanning') return json(409, { error: 'scanning', message: 'The library is being scanned. Try again when the scan has finished.' });
        return json(200, { drives: opts.library.drives() });
      }
      if (req.method === 'DELETE' && collection === 'people' && rest.length === 1 && rest[0] === 'saved-data') {
        const target = decode(id!);
        if (!auth.people().some((p) => p.id === target)) return json(404, { error: 'unknown person' });
        opts.bdjStore.clear(target);
        return { status: 204 };
      }
      return null;
    }
    const route = `${req.method} ${collection ?? ''}${id === undefined ? '' : '/:id'}`;
    if (opts.titles) {
      if (route === 'GET lookup') return lookupRoute(url, device.id, opts.titles, lookups, opts.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
      if (route === 'GET anilist-place/:id') return anilistPlaceRoute(id!, device.id, opts.titles, lookups, opts.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
      if (route === 'GET anilist-seasons/:id') return anilistSeasonsRoute(id!, device.id, opts.titles, lookups, opts.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
      const answer = await titleAdminRoute(route, id === undefined ? undefined : decode(id), req, url, opts.library, opts.titles, opts.lineUps);
      if (answer) return answer;
    }
    if (opts.relay && (route === 'GET relay' || route === 'PUT relay')) return relayRoute(req, opts.relay);
    if (opts.levels && route === 'GET encoding') return encodingRoute(auth, opts.levels, opts.library, opts.titles);
    switch (route) {
      case 'GET devices':
        return json(200, {
          devices: auth.devices().map(({ id, name, owner, personId, personName, pairedAt, lastSeen }) => ({ id, name, owner, personId, personName, pairedAt, lastSeen })),
        });
      case 'GET people': {
        auth.pruneOrphans();
        const devices = auth.devices();
        return json(200, { people: auth.people().map((p) => personView(p, devices, opts.bdjStore)) });
      }
      case 'POST people': {
        const body = await readJson(req);
        if (!isObject(body) || !hasKeys(body, ['name'], ['owner']) || typeof body.name !== 'string') throw new HttpError(400, 'bad person');
        const owner = body.owner ?? false;
        if (typeof owner !== 'boolean') throw new HttpError(400, 'bad person');
        const made = attempt(() => auth.createPerson(body.name as string, owner));
        return 'failed' in made ? made.failed : json(201, personView(made.ok, [], opts.bdjStore));
      }
      case 'PATCH people/:id': {
        const body = await readJson(req);
        if (!isObject(body) || !hasKeys(body, [], ['name', 'owner']) || Object.keys(body).length === 0) throw new HttpError(400, 'bad person');
        if ((body.name !== undefined && typeof body.name !== 'string') || (body.owner !== undefined && typeof body.owner !== 'boolean')) throw new HttpError(400, 'bad person');
        const change = { ...(body.name !== undefined ? { name: body.name as string } : {}), ...(body.owner !== undefined ? { owner: body.owner as boolean } : {}) };
        const updated = attempt(() => auth.updatePerson(decode(id!), change));
        return 'failed' in updated ? updated.failed : json(200, personView(updated.ok, auth.devices(), opts.bdjStore));
      }
      case 'DELETE people/:id': {
        const target = decode(id!);
        const codes = auth.codes().filter((c) => c.personId === target).map((c) => c.hash);
        const removed = attempt(() => auth.removePerson(target));
        if ('failed' in removed) return removed.failed;
        opts.bdjStore.clear(target);
        unregisterCodes(opts.registrar, codes);
        return { status: 204 };
      }
      case 'PATCH devices/:id': {
        const body = await readJson(req);
        if (!isObject(body) || !hasKeys(body, ['personId']) || typeof body.personId !== 'string') throw new HttpError(400, 'bad device');
        const moved = attempt(() => auth.moveDevice(decode(id!), body.personId as string));
        return 'failed' in moved ? moved.failed : { status: 204 };
      }
      case 'GET codes': {
        auth.pruneOrphans();
        const names = new Map(auth.people().map((p) => [p.id, p.name]));
        return json(200, {
          codes: auth.codes().map(({ id, personId, invite, expiresAt }) => ({ id, personId, personName: names.get(personId) ?? '', invite, expiresAt })),
        });
      }
      case 'POST codes': {
        const request = parseCodeRequest(await readJson(req));
        if (request === null) throw new HttpError(400, 'bad request');
        const minted = attempt(() => auth.createCode(request.ref, { invite: request.invite }));
        if ('failed' in minted) return minted.failed;
        const { record, code, person } = minted.ok;
        let rendezvous = false;
        if (opts.registrar) {
          try {
            await withDeadline(
              opts.registrar.registerCode(record.hash, { https: opts.publicBase }, record.expiresAt),
              opts.registrarDeadlineMs ?? REGISTRAR_DEADLINE_MS,
              'rendezvous registration',
            );
            rendezvous = true;
          } catch (err) {
            console.error('rendezvous registration failed', err);
          }
        }
        return json(200, {
          code: formatCode(code), link: pairingLink(code, { appUrl: opts.appUrl ?? DEFAULT_APP_URL, publicBase: opts.publicBase, rendezvousUrl: opts.rendezvousUrl }), expiresAt: record.expiresAt, rendezvous, personId: person.id, personName: person.name, invite: record.invite,
        });
      }
      case 'DELETE devices/:id': {
        const target = decode(id!);
        if (!auth.devices().some((d) => d.id === target)) return json(404, { error: 'unknown device' });
        const revoked = attempt(() => auth.revokeDevice(target));
        return 'failed' in revoked ? revoked.failed : { status: 204 };
      }
      case 'DELETE codes/:id': {
        const target = decode(id!);
        const found = auth.codes().find((c) => c.id === target);
        if (!found) return json(404, { error: 'unknown code' });
        auth.deleteCode(target);
        unregisterCodes(opts.registrar, [found.hash]);
        return { status: 204 };
      }
      case 'GET drives':
        return json(200, { drives: opts.library.drives() });
      case 'POST rescan':
        opts.library.scan().catch((err: unknown) => console.error('library scan failed', err));
        return json(202, { scanning: true });
      default:
        return null;
    }
  };
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'bad request');
  }
}

const MAX_NAME = 200;
const MAX_QUERY = 200;
const MAX_NUMBER = 1000;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;
/**
 * Ids a choice may file a disc under: a source entry or an own title. A spin-off's display id (`anilist:<n>~split`) is
 * taken too, and stored as the raw series id it was split from (`TitleService.rawTitleId`).
 */
const TITLE_ID = /^(?:anilist:\d+(?:~split)?|tmdb-(?:tv|movie):\d+|own:[0-9a-f-]{36})$/;
/** A series link's key, `anilist:<prequel>>anilist:<entry>`. */
const SERIES_LINK_KEY = /^anilist:[1-9]\d{0,9}>anilist:[1-9]\d{0,9}$/;
/** A join link's key, `anilist:<earlier>~>anilist:<later>`. */
const SERIES_JOIN_KEY = /^anilist:[1-9]\d{0,9}~>anilist:[1-9]\d{0,9}$/;
const KINDS: readonly TitleKind[] = ['series', 'movie', 'music'];
const LOOKUP_TIMEOUT_MS = 10_000;
const LOOKUPS_PER_MINUTE = 20;
const MINUTE_MS = 60_000;

/** Per device: one lookup in flight and 20 started in any minute. */
class LookupLimiter {
  private readonly busy = new Set<string>();
  private readonly starts = new Map<string, number[]>();

  constructor(private readonly now: () => number) {}

  /** Starts a lookup for `device`, or the 429 that refuses it. Call `done` once it ends. */
  start(device: string): Response | null {
    if (this.busy.has(device)) return json(429, { error: 'lookup-busy' });
    const t = this.now();
    for (const [d, ts] of this.starts) {
      const live = ts.filter((s) => s > t - MINUTE_MS);
      if (live.length === 0) this.starts.delete(d);
      else this.starts.set(d, live);
    }
    const mine = this.starts.get(device) ?? [];
    if (mine.length >= LOOKUPS_PER_MINUTE) {
      const wait = Math.max(1, Math.ceil((mine[0]! + MINUTE_MS - t) / 1000));
      return json(429, { error: 'too-many-lookups' }, { 'Retry-After': String(wait) });
    }
    this.starts.set(device, [...mine, t]);
    this.busy.add(device);
    return null;
  }

  /** Marks the device's lookup as finished, so it may start another. */
  done(device: string): void {
    this.busy.delete(device);
  }
}

/** `GET admin/lookup?q&source`: paced ahead of matching, limited per device, given up after `timeoutMs`. 400 `bad query` unless `q` is 1 to 200 characters and `source` is `anilist`, `tmdb` or `own`; 429 `lookup-busy` or `too-many-lookups` (with `Retry-After`), 503 `source-unreachable`. */
async function lookupRoute(url: URL, device: string, titles: TitleLibrary, limiter: LookupLimiter, timeoutMs: number): Promise<Response> {
  const q = url.searchParams.get('q')?.trim() ?? '';
  const source = url.searchParams.get('source');
  if (q.length < 1 || q.length > MAX_QUERY || (source !== 'anilist' && source !== 'tmdb' && source !== 'own')) throw new HttpError(400, 'bad query');
  // own titles are searched locally, so they are not limited
  if (source === 'own') return json(200, { titles: await titles.service.lookup(q, source) });
  return limitedLookup(device, limiter, timeoutMs, async (signal) => json(200, { titles: await titles.service.lookup(q, source, signal) }));
}

/**
 * Runs an owner's lookup under the device's limits (`limiter`), aborting its signal and answering 503
 * `source-unreachable` after `timeoutMs`, or when the source is down.
 */
async function limitedLookup(device: string, limiter: LookupLimiter, timeoutMs: number, work: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
  const refused = limiter.start(device);
  if (refused) return refused;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new SourceUnavailable(`lookup took over ${timeoutMs} ms`)), timeoutMs);
  try {
    const timedOut = new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason as Error), { once: true }));
    return await Promise.race([work(abort.signal), timedOut]);
  } catch (err) {
    if (err instanceof SourceUnavailable) return json(503, { error: 'source-unreachable' });
    throw err;
  } finally {
    clearTimeout(timer);
    limiter.done(device);
  }
}

/**
 * `GET admin/anilist-place/<anilistId>`: where an owner's choice files a disc under that AniList entry, even when the
 * NAS holds no disc of it (`TitleService.anilistPlace`), under the lookups' limits. 404 `not-found` for an entry AniList
 * doesn't know, 409 `no-season` for a TV entry whose chain gives it no season number, or one another member of
 * its series shares.
 */
async function anilistPlaceRoute(rawId: string, device: string, titles: TitleLibrary, limiter: LookupLimiter, timeoutMs: number): Promise<Response> {
  const n = anilistNumber(rawId);
  return limitedLookup(device, limiter, timeoutMs, async (signal) => {
    const place = await titles.service.anilistPlace(n, signal);
    if (place === 'not-found') return json(404, { error: 'not-found' });
    if (place === 'no-season') return json(409, { error: 'no-season' });
    return json(200, place);
  });
}

/** An AniList id as a route gives it: 1 to 2^31 - 1 in plain digits, else 400 `bad id`. */
function anilistNumber(rawId: string): number {
  const n = /^[1-9]\d{0,9}$/.test(rawId) ? Number(rawId) : NaN;
  if (!Number.isSafeInteger(n) || n > 2 ** 31 - 1) throw new HttpError(400, 'bad id');
  return n;
}

/**
 * `GET admin/anilist-seasons/<anilistId>`: every member of that AniList entry's chain with the season and part the
 * library shows for it, even when the NAS holds no disc of it (`TitleService.anilistSeasons`), under the lookups'
 * limits, which it shares with `anilist-place`. 404 `not-found` for an entry AniList doesn't know, 409 `no-season` for
 * an entry that isn't TV or a chain that can't be numbered whole (a fork, a missing prequel).
 */
async function anilistSeasonsRoute(rawId: string, device: string, titles: TitleLibrary, limiter: LookupLimiter, timeoutMs: number): Promise<Response> {
  const n = anilistNumber(rawId);
  return limitedLookup(device, limiter, timeoutMs, async (signal) => {
    const seasons = await titles.service.anilistSeasons(n, signal);
    if (seasons === 'not-found') return json(404, { error: 'not-found' });
    if (seasons === 'no-season') return json(409, { error: 'no-season' });
    return json(200, seasons);
  });
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Exactly these keys, the optional ones may be absent. */
const hasKeys = (o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean =>
  required.every((k) => k in o) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k));
const isCount = (v: unknown): v is number | null => v === null || (Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_NUMBER);
/** A trimmed name of 1 to 200 characters, or undefined. */
function name(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length >= 1 && t.length <= MAX_NAME ? t : undefined;
}

/** An owner choice from a request body, or null unless it has exactly the fields of one of the four kinds. */
function parseChoice(v: unknown): OwnerChoice | null {
  if (!isObject(v)) return null;
  switch (v.kind) {
    case 'title':
      if (!hasKeys(v, ['kind', 'titleId', 'season', 'disc'], ['edition', 'volume']) || typeof v.titleId !== 'string' || !TITLE_ID.test(v.titleId) || !isCount(v.season) || !isCount(v.disc)) return null;
      if (v.volume !== undefined && (v.volume === null || !isCount(v.volume))) return null;
      const volume = v.volume === undefined ? {} : { volume: v.volume as number };
      if (v.edition === undefined) return { kind: 'title', titleId: v.titleId, season: v.season, disc: v.disc, ...volume };
      const edition = parseEditionTag(v.edition);
      return edition === null ? null : { kind: 'title', titleId: v.titleId, season: v.season, disc: v.disc, ...volume, edition };
    case 'extras':
      return hasKeys(v, ['kind', 'titleId', 'season']) && typeof v.titleId === 'string' && TITLE_ID.test(v.titleId) && isCount(v.season)
        ? { kind: 'extras', titleId: v.titleId, season: v.season }
        : null;
    case 'music': {
      if (!hasKeys(v, ['kind', 'name'])) return null;
      if (v.name === null) return { kind: 'music', name: null };
      const n = name(v.name);
      return n === undefined ? null : { kind: 'music', name: n };
    }
    case 'hidden':
      return hasKeys(v, ['kind']) ? { kind: 'hidden' } : null;
    default:
      return null;
  }
}

/** The disc or volume number a disc's own folder or titles carry, for "parsed order". */
function parsedNumber(e: DiscEvidence): number | null {
  for (const text of [e.path.slice(e.path.lastIndexOf('/') + 1), ...e.discTitles.map((t) => t.name)]) {
    const p = parseName(text);
    const n = p.volume ?? p.disc;
    if (n !== null) return n;
  }
  return null;
}

/**
 * The volume and disc a disc's names give: its path's (`discVolume`), else the first of its disc titles that names a
 * volume (`Deep Tide 第2巻` on a disc whose folder is only `DEEP_TIDE_2`); null when none does.
 */
function volumeOf(e: DiscEvidence): { volume: number; disc: number | null } | null {
  const fromPath = discVolume(e.path);
  if (fromPath !== null) return fromPath;
  for (const t of e.discTitles) {
    const p = parseName(t.name);
    if (p.volume !== null && p.box === null) return { volume: p.volume, disc: p.disc };
  }
  return null;
}

/** A number of at most three digits at the end of a disc's folder name, after `_` or a space or run onto the name, with the name before it. */
function tailNumber(e: DiscEvidence): { stem: string; n: number } | null {
  const m = /^(.*\D)(\d{1,3})$/.exec(e.path.slice(e.path.lastIndexOf('/') + 1).replace(/\.iso$/i, ''));
  return m ? { stem: m[1]!, n: Number(m[2]) } : null;
}

const naturalOrder = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });

/**
 * After an owner change: the catalogue is built again at once; a title choice with a season also holds the entries
 * between seasons it names (`fetchBetweenNow`); a choice naming an entry that isn't loaded
 * (its disc stays Unsorted as `no-title`) also starts a run in the background to load it, and so does filing a disc as
 * Music, so its release is looked up and its folder cover found.
 */
function rebuildAfter(titles: TitleLibrary, library: Library, discId?: string, choice?: OwnerChoice): void {
  // copies of a disc follow its choice at once
  titles.owner.reattach(library.evidence().map((e) => ({ id: e.discId, fingerprint: e.fingerprint })));
  titles.service.rebuild();
  if (choice?.kind === 'music') {
    titles.service.runNow().catch((err: unknown) => console.error('title matching failed', err));
    return;
  }
  if (discId === undefined || choice === undefined || (choice.kind !== 'title' && choice.kind !== 'extras') || choice.titleId.startsWith('own:')) return;
  // a plain season past the series' last one fetches the film and the season it may join
  if (choice.kind === 'title' && choice.season !== null) titles.service.fetchBetweenNow();
  if (titles.service.catalogue().unsorted.some((u) => u.discId === discId && u.reason === 'no-title')) {
    titles.service.runNow().catch((err: unknown) => console.error('title matching failed', err));
  }
}

/** A playlist shorter than this is no film to choose. */
const FILM_PLAYLIST_MIN_S = 300;

/** The disc's playlists of five minutes or more, longest first, as the films and listings routes offer them. */
function choosablePlaylists(disc: DiscEvidence): DiscFilms['playlists'] {
  return disc.playlists
    .filter((p) => p.durationS >= FILM_PLAYLIST_MIN_S)
    .sort((a, b) => b.durationS - a.durationS || (a.id < b.id ? -1 : 1))
    .slice(0, 40)
    .map((p) => ({ id: p.id, durationS: Math.round(p.durationS), chapters: p.chapters }));
}

/**
 * Refuses (400) a title or playlist a disc's listings can't name: an own title that is no movie for a listing with no
 * season, an own movie or a season past an own series' seasons for one with a season, and a playlist the disc lacks.
 */
function checkListings(listings: readonly DiscListing[], titles: TitleLibrary, disc: DiscEvidence): void {
  const own = titles.owner.snapshot().ownTitles;
  for (const l of listings) {
    if (!TITLE_ID.test(l.titleId)) throw new HttpError(400, 'bad listings');
    if (l.titleId.startsWith('own:')) {
      const t = own.find((o) => o.id === l.titleId);
      if (l.season === null ? t?.kind !== 'movie' : t === undefined || t.kind === 'movie' || (t.seasons !== null && l.season > t.seasons)) throw new HttpError(400, 'unknown title');
    }
    if (l.playlistId !== null && !disc.playlists.some((p) => p.id === l.playlistId)) throw new HttpError(400, 'unknown playlist');
  }
}

/** Looks up the titles of listings the library holds no entry for yet, as a film's title always was. */
function lookUpUnknown(listings: readonly DiscListing[], titles: TitleLibrary): void {
  const known = new Set(titles.service.catalogue().titles.map((t) => t.id));
  if (listings.some((l) => !known.has(l.titleId))) titles.service.runNow().catch((err: unknown) => console.error('title matching failed', err));
}

/** Each title's shown name by id. */
function titleNames(titles: TitleLibrary): Map<string, string | null> {
  return new Map(titles.service.catalogue().titles.map((t) => [t.id, t.names.display ?? t.names.english ?? t.names.romaji ?? t.names.native]));
}

/**
 * `GET admin/discs/<id>/films` answers the films the owner said a disc holds and its playlists to choose from
 * (`DiscFilms`): the listings with no season, whatever the disc's season listings; `PUT … {films}` sets them (an empty
 * list clears them, and the season listings stay) and answers the same (400 `bad films`, or
 * `unknown title` for an own title that is no movie, or `unknown playlist` for one the disc lacks; 404 `unknown disc`).
 * A film's title then lists the disc, at its playlist when one is named, beside wherever the disc is filed. Null for another method.
 */
async function filmsRoute(method: string | undefined, discId: string, req: Parameters<Handler>[0], library: Library, titles: TitleLibrary): Promise<Response | null> {
  if (method !== 'GET' && method !== 'PUT') return null;
  const disc = library.evidence().find((e) => e.discId === discId);
  if (!disc) return json(404, { error: 'unknown disc' });
  const { owner } = titles;
  if (method === 'PUT') {
    const body = await readJson(req);
    const films = isObject(body) && hasKeys(body, ['films']) ? parseDiscFilms(body.films) : null;
    if (films === null || films.some((f) => !TITLE_ID.test(f.titleId))) throw new HttpError(400, 'bad films');
    checkListings(films.map((f) => ({ ...f, season: null, episodes: null })), titles, disc);
    try {
      owner.setDiscFilms(discId, films, disc.fingerprint);
    } catch (err) {
      // only a list the store refuses is the request's fault; a failed write is the server's
      if (err instanceof DiscListingsError) throw new HttpError(400, 'bad films');
      throw err;
    }
    rebuildAfter(titles, library);
    // a film the library holds no entry for yet is looked up
    lookUpUnknown(films.map((f) => ({ ...f, season: null, episodes: null })), titles);
  }
  const names = titleNames(titles);
  const films = (owner.snapshot().discListings?.get(discId) ?? []).filter(filmShaped);
  const answer: DiscFilms = {
    films: films.map((l): DiscFilm & { titleName: string | null } => ({ titleId: l.titleId, playlistId: l.playlistId, titleName: names.get(l.titleId) ?? null })),
    playlists: choosablePlaylists(disc),
  };
  return json(200, answer, { 'Cache-Control': 'no-store' });
}

/** The label a season is shown by, 'Season 2 · Part 1' or 'Season 2'; null for a season with no number. */
function seasonText(s: { readonly seasonNumber: number | null; readonly part: number | null }): string | null {
  return s.seasonNumber === null ? null : s.part !== null ? `Season ${s.seasonNumber} · Part ${s.part}` : `Season ${s.seasonNumber}`;
}

/**
 * The name of the title that shows a listing's `titleId` (a raw id: any member of an AniList chain names its series),
 * else the id's own entry in the catalogue; null when the library shows none.
 */
function listedTitleName(titles: TitleLibrary, names: ReadonlyMap<string, string | null>, titleId: string): string | null {
  const direct = names.get(titleId);
  if (direct !== undefined) return direct;
  const catalogue = titles.service.catalogue();
  for (const t of catalogue.titles) {
    if (catalogue.detail(t.id)?.seasons.some((s) => s.id.startsWith(`${titleId}#`))) return names.get(t.id) ?? null;
  }
  return null;
}

/**
 * Whether the library holds listing title `titleId` (a raw id): an own title, a title of the catalogue, or a member of
 * one of its AniList chains. False while a matching run is still looking it up.
 */
function heldTitle(titles: TitleLibrary, titleId: string): boolean {
  if (titleId.startsWith('own:')) return titles.owner.snapshot().ownTitles.some((t) => t.id === titleId);
  const catalogue = titles.service.catalogue();
  return catalogue.titles.some((t) => t.id === titleId || catalogue.detail(t.id)?.seasons.some((s) => s.seriesId === titleId || s.id.startsWith(`${titleId}#`)) === true);
}

/**
 * Where the catalogue shows disc `discId` in its own filing (not as a listing): its title and the season holding it.
 * A match names an entry, and a season of that entry (`<entry>#season`) is preferred when the disc is shown in more
 * than one, as an AniList film is under its series too.
 */
function shownAt(titles: TitleLibrary, discId: string, entryId: string | null): { detail: TitleDetail; season: TitleDetail['seasons'][number] } | null {
  const catalogue = titles.service.catalogue();
  let first: { detail: TitleDetail; season: TitleDetail['seasons'][number] } | null = null;
  for (const t of catalogue.titles) {
    const detail = catalogue.detail(t.id);
    for (const season of detail?.seasons ?? []) {
      if (!season.discs.some((d) => d.also !== true && d.copies.some((c) => c.discId === discId))) continue;
      if (entryId !== null && season.id.startsWith(`${entryId}#`)) return { detail: detail!, season };
      first ??= { detail: detail!, season };
    }
  }
  return first;
}

/** The label of the season a choice names (its raw series id and season number), as the catalogue shows it; null when it shows none. */
function choiceSeasonLabel(catalogue: ReturnType<TitleLibrary['service']['catalogue']>, seriesId: string, number: number | null): string | null {
  for (const t of catalogue.titles) {
    const season = catalogue.detail(t.id)?.seasons.find((x) => x.seriesId === seriesId && x.number === number);
    if (season) return seasonText(season);
  }
  return null;
}

/**
 * `GET admin/discs/<id>/listings` answers the places the owner listed a disc in besides its own filing (`DiscListings`:
 * each with its title's name and, for a season, how many of the disc's episodes that season's runtime finds, left out
 * while the catalogue doesn't hold the title yet), the
 * disc's own filing (an owner choice, else the match, with `fromMatch`) and its playlists to choose from. `PUT …
 * {listings}` sets them (an empty list clears them) and answers the same; when it leaves at least one listing and the
 * own filing comes from the match, the match is saved as the disc's owner choice, so a later change of match can't
 * move the disc's own filing from under a listing that narrows it. 400 `bad listings`, `unknown title` or `unknown
 * playlist`; 404 `unknown disc`. Null for another method.
 */
async function listingsRoute(method: string | undefined, discId: string, req: Parameters<Handler>[0], library: Library, titles: TitleLibrary): Promise<Response | null> {
  if (method !== 'GET' && method !== 'PUT') return null;
  const disc = library.evidence().find((e) => e.discId === discId);
  if (!disc) return json(404, { error: 'unknown disc' });
  const { owner, service } = titles;
  const match = service.matchOf(discId);
  const matched = match?.status === 'filed' && !match.bonus ? match : null;
  if (method === 'PUT') {
    const body = await readJson(req);
    const parsed = isObject(body) && hasKeys(body, ['listings']) ? parseDiscListings(body.listings) : null;
    // a spin-off's display id is stored as its raw series when the listing names a season, as a choice's is; two
    // listings that then name one season are refused
    const listings = parsed === null ? null : parseDiscListings(parsed.map((l) => (l.season !== null ? { ...l, titleId: service.rawTitleId(l.titleId) } : l)));
    if (listings === null) throw new HttpError(400, 'bad listings');
    checkListings(listings, titles, disc);
    // the own filing from the match becomes the owner's choice, never over one the owner made; written after the
    // listings so a refused listings write leaves no choice behind
    let pinned: OwnerChoice | undefined;
    if (listings.length > 0 && matched !== null && !owner.snapshot().choices.has(discId)) {
      const at = shownAt(titles, discId, matched.entryId);
      if (at !== null) {
        const volume = discVolume(disc.path);
        pinned = {
          kind: 'title', titleId: at.season.seriesId, season: at.season.number, disc: volume !== null ? volume.disc : matched.disc, ...(volume !== null ? { volume: volume.volume } : {}),
        };
      }
    }
    owner.setDiscListings(discId, listings, disc.fingerprint);
    if (pinned !== undefined) owner.setChoice(discId, disc.fingerprint, pinned);
    rebuildAfter(titles, library, discId, pinned);
    lookUpUnknown(listings, titles);
  }
  const catalogue = service.catalogue();
  const names = titleNames(titles);
  const choice = owner.snapshot().choices.get(discId);
  let own: DiscListings['own'] = null;
  // how many episodes the disc holds in its own filing's season, so the panel can offer a share before any listing
  const ownRuntime = catalogue.ownRuntime(discId);
  const ownFound = ownRuntime === null ? null : foundEpisodeCount(disc.playlists, ownRuntime);
  if (choice?.kind === 'title') {
    own = {
      titleId: choice.titleId, season: choice.season, titleName: listedTitleName(titles, names, choice.titleId), fromMatch: false,
      label: choiceSeasonLabel(catalogue, choice.titleId, choice.season), found: choice.season === null ? null : ownFound,
    };
  } else if (choice === undefined && matched !== null) {
    const at = shownAt(titles, discId, matched.entryId);
    if (at !== null) {
      own = {
        titleId: at.season.seriesId, season: at.season.number, titleName: names.get(at.detail.title.id) ?? null, fromMatch: true, label: seasonText(at.season),
        found: at.season.number === null ? null : ownFound,
      };
    }
  }
  const answer: DiscListings = {
    own,
    listings: (owner.snapshot().discListings?.get(discId) ?? []).map((l) => {
      const titleName = listedTitleName(titles, names, l.titleId);
      // a title the catalogue doesn't hold yet (a matching run is looking it up) can't be counted yet: no `found`
      if (!heldTitle(titles, l.titleId)) return { ...l, titleName };
      const runtime = l.season === null ? null : catalogue.listingRuntime(l.titleId, l.season);
      return { ...l, titleName, found: runtime === null ? null : foundEpisodeCount(disc.playlists, runtime) };
    }),
    playlists: choosablePlaylists(disc),
  };
  return json(200, answer, { 'Cache-Control': 'no-store' });
}

/**
 * `PUT admin/discs/<id>/choice {choice, applyToGroup?}` files a disc (204, or 200 `{skipped}` with `applyToGroup`; 400
 * `bad choice`, `disc-required` or `unknown title`, 404 `unknown disc`) and `DELETE` clears its choice (204; 409
 * `copy-follows-source` for a copy whose source disc has one). Null for another method.
 */
async function choiceRoute(method: string | undefined, discId: string, req: Parameters<Handler>[0], library: Library, titles: TitleLibrary): Promise<Response | null> {
  const { owner } = titles;
  if (method === 'DELETE') {
    const origin = owner.choiceOrigin(discId);
    // a copy's choice follows its source, so clearing it would not last; with no source left, it can go
    if (origin?.kind === 'copy' && origin.source !== null) return json(409, { error: 'copy-follows-source', source: origin.source });
    owner.clearChoice(discId);
    rebuildAfter(titles, library);
    return { status: 204 };
  }
  if (method !== 'PUT') return null;
  const body = await readJson(req);
  const parsed = isObject(body) && hasKeys(body, ['choice'], ['applyToGroup']) ? parseChoice(body.choice) : null;
  // a spin-off's display id is stored as its raw series when the choice names a season, so it keeps its meaning whatever
  // is split later; with no season the title id itself says which part holds the disc, so it is kept as sent
  const choice = parsed !== null && (parsed.kind === 'title' || parsed.kind === 'extras') && parsed.season !== null ? { ...parsed, titleId: titles.service.rawTitleId(parsed.titleId) } : parsed;
  const applyToGroup = isObject(body) ? (body.applyToGroup ?? false) : false;
  if (choice === null || typeof applyToGroup !== 'boolean') throw new HttpError(400, 'bad choice');
  // the other discs are numbered from this one's number, so it needs one
  if (applyToGroup && choice.kind === 'title' && choice.disc === null && choice.volume === undefined) throw new HttpError(400, 'disc-required');
  const evidence = library.evidence();
  const disc = evidence.find((e) => e.discId === discId);
  if (!disc) return json(404, { error: 'unknown disc' });
  if (choice.kind === 'title' || choice.kind === 'extras') {
    if (choice.titleId.startsWith('own:') && !owner.snapshot().ownTitles.some((t) => t.id === choice.titleId)) throw new HttpError(400, 'unknown title');
  }
  owner.setChoice(discId, disc.fingerprint, choice);
  const skipped: { discId: string; reason: 'direct' | 'copy' | 'no-number' | 'conflict' }[] = [];
  if (applyToGroup) {
    // the group's discs in parsed order (number, then folder). A disc the owner chose for itself keeps its choice,
    // while one filed with a group takes the new one; a copy keeps following its source while there is one. Under a
    // title, the others are numbered by their own numbers, keeping their distance from this one's: a missing volume
    // leaves a gap. Only when no disc in the group has a number, at its name's end
    // either, are they numbered by place (the volumes of a volume set too, when each is one disc); when some have one, those without are left as they are ('no-number'). When this disc has no number of its
    // own, the others keep theirs, and one that would take the number given here is left as it is ('conflict').
    const group = groupKey(disc);
    const order = evidence
      .filter((e) => groupKey(e) === group)
      .sort((a, b) => (parsedNumber(a) ?? Infinity) - (parsedNumber(b) ?? Infinity) || naturalOrder(a.path, b.path));
    const at = order.indexOf(disc);
    const own = parsedNumber(disc);
    const anyNumber = order.some((e) => parsedNumber(e) !== null);
    // volumes of one disc each, in a folder where no name gives a volume or a number: the volumes go by place too
    const noVolumes = order.every((e) => volumeOf(e) === null);
    // with no number read from the names, a number at the end of a name is one (`SHOW_2`, `SHOW2_4`), for the discs
    // named like this one up to that number; then nothing goes by place, and a disc named otherwise is left
    const mine = own === null && noVolumes ? tailNumber(disc) : null;
    const tailOf = (e: DiscEvidence): number | null => {
      const t = mine !== null ? tailNumber(e) : null;
      return t !== null && t.stem === mine!.stem ? t.n - mine!.n : null;
    };
    const byTail = order.some((e) => e !== disc && tailOf(e) !== null);
    const volumesByPlace = choice.kind === 'title' && choice.disc === null && !anyNumber && noVolumes && !byTail;
    for (const [i, e] of order.entries()) {
      if (e === disc) continue;
      const origin = owner.choiceOrigin(e.discId);
      if (origin?.kind === 'direct' || (origin?.kind === 'copy' && origin.source !== null)) {
        skipped.push({ discId: e.discId, reason: origin.kind });
        continue;
      }
      let c: OwnerChoice = choice;
      if (choice.kind === 'title' && choice.volume !== undefined) {
        // a volume set: each disc takes the volume and disc its own names give
        const byPlace = choice.volume + i - at;
        const tail = byTail ? tailOf(e) : null;
        const theirs = volumeOf(e)
          ?? (tail !== null ? (choice.disc === null ? { volume: choice.volume + tail, disc: null } : { volume: choice.volume, disc: choice.disc + tail }) : null)
          ?? (volumesByPlace ? { volume: byPlace, disc: null } : null);
        if (theirs === null || theirs.volume < 1 || theirs.volume > 1000 || (theirs.disc !== null && theirs.disc < 1)) {
          skipped.push({ discId: e.discId, reason: 'no-number' });
          continue;
        }
        c = { ...choice, volume: theirs.volume, disc: theirs.disc };
      } else if (choice.kind === 'title' && choice.disc !== null) {
        const theirs = parsedNumber(e);
        const tail = byTail && theirs === null ? tailOf(e) : null;
        const n = theirs !== null ? (own !== null ? theirs - own + choice.disc : theirs) : tail !== null ? choice.disc + tail : anyNumber || byTail ? null : choice.disc + i - at;
        if (own === null && theirs !== null && theirs === choice.disc) {
          skipped.push({ discId: e.discId, reason: 'conflict' });
          continue;
        }
        if (n === null || n < 1) {
          skipped.push({ discId: e.discId, reason: 'no-number' });
          continue;
        }
        c = { ...choice, disc: n };
      }
      owner.setChoice(e.discId, e.fingerprint, c, 'group');
    }
  }
  rebuildAfter(titles, library, discId, choice);
  return applyToGroup ? json(200, { skipped }) : { status: 204 };
}

/** The discs of a music release with the origin a new choice on each takes; a copy that follows its source is left out. */
function musicReleaseDiscs(titles: TitleLibrary, library: Library, id: string): { discId: string; fingerprint: string | null; origin: 'group' | 'direct' }[] {
  const byId = new Map(library.evidence().map((e) => [e.discId, e]));
  const detail = titles.service.catalogue().detail(id);
  const discIds = [...(detail?.seasons ?? []).flatMap((s) => s.discs), ...(detail?.extras ?? [])].flatMap((slot) => slot.copies.map((c) => c.discId));
  const out: { discId: string; fingerprint: string | null; origin: 'group' | 'direct' }[] = [];
  for (const discId of discIds) {
    const origin = titles.owner.choiceOrigin(discId);
    if (origin?.kind === 'copy' && origin.source !== null) continue;
    out.push({ discId, fingerprint: byId.get(discId)?.fingerprint ?? null, origin: origin?.kind === 'group' ? 'group' : 'direct' });
  }
  return out;
}

/** The owner's title routes, or null for another route. `id` is decoded. `route` is `<METHOD> <collection>[/:id]`. */
async function titleAdminRoute(route: string, id: string | undefined, req: Parameters<Handler>[0], url: URL, library: Library, titles: TitleLibrary, lineUps?: Pick<OtherReleaseService, 'counts'>): Promise<Response | null> {
  const { service, owner } = titles;
  switch (route) {
    case 'GET unsorted': {
      const page = (key: string, fallback: number, max: number): number => {
        const raw = url.searchParams.get(key);
        if (raw === null) return fallback;
        const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(n) || n > max) throw new HttpError(400, 'bad paging');
        return n;
      };
      const offset = page('offset', 0, Number.MAX_SAFE_INTEGER);
      const limit = page('limit', DEFAULT_PAGE, MAX_PAGE);
      const all = service.catalogue().unsorted;
      return json(200, { items: all.slice(offset, offset + limit), total: all.length });
    }
    case 'GET hidden':
      return json(200, { discs: service.catalogue().hidden });
    case 'PUT names/:id': {
      const body = await readJson(req);
      const value = isObject(body) && hasKeys(body, ['name']) ? (body.name === null ? null : name(body.name)) : undefined;
      if (value === undefined) throw new HttpError(400, 'bad name');
      const music = service.catalogue().titles.some((t) => t.id === id && t.kind === 'music' && !t.own);
      const known = music || library.evidence().some((e) => e.discId === id);
      if (!known) return json(404, { error: 'unknown id' });
      owner.setDisplayName(id!, value);
      // a music title's id comes from its folder; the name is also kept in each disc's music choice, which follows the
      // disc when the folder moves. A copy keeps following its source.
      if (music) {
        for (const d of musicReleaseDiscs(titles, library, id!)) {
          const had = owner.snapshot().choices.get(d.discId);
          if (value === null && had?.kind !== 'music') continue;
          owner.setChoice(d.discId, d.fingerprint, { ...(had?.kind === 'music' ? had : {}), kind: 'music', name: value }, d.origin);
        }
      }
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    case 'PUT music/:id': {
      const body = await readJson(req);
      if (!isObject(body) || !hasKeys(body, [], ['artist', 'rejectMatch']) || (body.artist === undefined && body.rejectMatch === undefined)) throw new HttpError(400, 'bad music');
      const artist = body.artist === undefined || body.artist === null ? body.artist : name(body.artist);
      if (artist === undefined && body.artist !== undefined) throw new HttpError(400, 'bad music');
      if (body.rejectMatch !== undefined && typeof body.rejectMatch !== 'boolean') throw new HttpError(400, 'bad music');
      if (!service.catalogue().titles.some((t) => t.id === id && t.kind === 'music' && !t.own)) return json(404, { error: 'unknown id' });
      // every disc of the release keeps its own name; only the fields sent change
      for (const d of musicReleaseDiscs(titles, library, id!)) {
        const had = owner.snapshot().choices.get(d.discId);
        const prev = had?.kind === 'music' ? had : null;
        const keptArtist = artist !== undefined ? artist : prev?.artist;
        const reject = body.rejectMatch !== undefined ? body.rejectMatch : prev?.rejectMatch;
        if (prev === null && (keptArtist === undefined || keptArtist === null) && reject !== true) continue;
        const next: OwnerChoice = { kind: 'music', name: prev?.name ?? null, ...(keptArtist !== undefined ? { artist: keptArtist } : {}), ...(reject === true ? { rejectMatch: true } : {}) };
        owner.setChoice(d.discId, d.fingerprint, next, d.origin);
      }
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    case 'POST titles': {
      const body = await readJson(req);
      if (!isObject(body) || !hasKeys(body, ['kind', 'name'], ['seasons'])) throw new HttpError(400, 'bad title');
      const kind = KINDS.find((k) => k === body.kind);
      const n = name(body.name);
      const seasons = body.seasons ?? null;
      if (kind === undefined || n === undefined || !isCount(seasons) || (kind !== 'series' && seasons !== null)) throw new HttpError(400, 'bad title');
      const title = owner.createTitle(kind, n, seasons);
      rebuildAfter(titles, library);
      return json(200, title);
    }
    case 'PATCH titles/:id': {
      const body = await readJson(req);
      if (!isObject(body) || !hasKeys(body, [], ['name', 'seasons']) || Object.keys(body).length === 0) throw new HttpError(400, 'bad title');
      const n = body.name === undefined ? undefined : name(body.name);
      if (body.name !== undefined && n === undefined) throw new HttpError(400, 'bad title');
      if (body.seasons !== undefined && !isCount(body.seasons)) throw new HttpError(400, 'bad title');
      const existing = owner.snapshot().ownTitles.find((t) => t.id === id);
      if (!existing) return json(404, { error: 'unknown title' });
      if (existing.kind !== 'series' && body.seasons !== undefined && body.seasons !== null) throw new HttpError(400, 'bad title');
      const title = owner.updateTitle(existing.id, { ...(n !== undefined ? { name: n } : {}), ...(body.seasons !== undefined ? { seasons: body.seasons as number | null } : {}) });
      rebuildAfter(titles, library);
      return json(200, title);
    }
    case 'DELETE titles/:id': {
      if (!owner.snapshot().ownTitles.some((t) => t.id === id)) return json(404, { error: 'unknown title' });
      owner.deleteTitle(id!);
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    case 'PUT settings/:id': {
      if (id !== 'title-library') return null;
      const body = await readJson(req);
      const gate = isObject(body) && hasKeys(body, ['gate']) ? body.gate : undefined;
      if (gate !== 'owners' && gate !== 'everyone') throw new HttpError(400, 'bad gate');
      owner.setGate(gate);
      return { status: 204 };
    }
    case 'GET metadata/:id':
      return id === 'status' ? json(200, service.status()) : null;
    case 'GET season-links':
      return json(200, service.seasonLinks());
    case 'PUT season-links/:id': {
      // the later entry of the link, by its AniList id
      if (!id!.startsWith('anilist:')) throw new HttpError(400, 'bad id');
      anilistNumber(id!.slice('anilist:'.length));
      const body = await readJson(req);
      const as = isObject(body) && hasKeys(body, ['as']) ? body.as : undefined;
      if (as !== 'part' && as !== 'season' && as !== null) throw new HttpError(400, 'bad link');
      owner.setSeasonLink(id!, as);
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    // a link between an AniList entry and its TV prequel, by its key: a spin-off of its own, or the same show
    case 'GET series-links':
      return json(200, service.seriesLinks());
    case 'PUT series-links/:id': {
      if (!SERIES_LINK_KEY.test(id!)) throw new HttpError(400, 'bad key');
      const body = await readJson(req);
      const as = isObject(body) && hasKeys(body, ['as']) ? body.as : undefined;
      if (as !== 'spin-off' && as !== 'same-show' && as !== null) throw new HttpError(400, 'bad link');
      owner.setSeriesLink(id!, as);
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    // a link between two AniList series across a film or special, by its key: one show, or two
    case 'GET series-joins':
      return json(200, service.seriesJoins());
    case 'PUT series-joins/:id': {
      if (!SERIES_JOIN_KEY.test(id!)) throw new HttpError(400, 'bad key');
      const body = await readJson(req);
      const as = isObject(body) && hasKeys(body, ['as']) ? body.as : undefined;
      if (as !== 'same-show' && as !== 'separate' && as !== null) throw new HttpError(400, 'bad join');
      // A join made by hand has no link behind it, so it is only ever on or gone. A site from before hand joins shows
      // it with the two buttons of a link: its "Same show" keeps the join, its "Separate shows" removes it.
      const byHand = service.manualJoinsNow().has(id!) && !service.joinLinksNow().has(id!);
      if (byHand && as === 'same-show') return { status: 204 };
      owner.setSeriesJoin(id!, byHand ? null : as);
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    // two series titles joined by hand, the second after the first: they show as one title
    case 'POST series-joins': {
      const body = await readJson(req);
      if (!isObject(body) || !hasKeys(body, ['first', 'second']) || typeof body.first !== 'string' || typeof body.second !== 'string') throw new HttpError(400, 'bad join');
      const key = service.manualJoinKey(body.first, body.second);
      if (key === null) return json(409, { error: 'cannot-join', message: "These two can't be joined: each must be a series from AniList, and the second can't already follow another title." });
      owner.setSeriesJoin(key, 'manual');
      rebuildAfter(titles, library);
      return json(200, { key });
    }
    // a title's editions season by season, and an edition's name, region and merge, by its key
    case 'GET editions/:id':
    case 'PUT editions/:id':
      return editionRoute(route, id!, req, library, titles, lineUps);
    // owner choices shown elsewhere than filed, or suggested, and the disc's "Keep as filed"
    case 'GET rereadings':
      return json(200, service.rereadings());
    case 'PUT rereadings/:id': {
      const body = await readJson(req);
      const keep = isObject(body) && hasKeys(body, ['keepAsFiled']) ? body.keepAsFiled : undefined;
      if (typeof keep !== 'boolean') throw new HttpError(400, 'bad keep');
      const disc = library.evidence().find((e) => e.discId === id);
      if (!disc) return json(404, { error: 'unknown disc' });
      owner.setKeepAsFiled(disc.discId, keep, disc.fingerprint);
      rebuildAfter(titles, library);
      return { status: 204 };
    }
    default:
      return null;
  }
}

/** `v` when it is an edition key (`parseEditionTag`'s rule), else a 400 `bad key`. */
function editionKey(v: unknown): string {
  if (typeof v !== 'string' || parseEditionTag({ key: v }) === null) throw new HttpError(400, 'bad key');
  return v;
}

/** The `{key}` body of a disc move or a preferred edition: an edition key, or null to clear; else 400 `bad edition`. */
async function editionKeyBody(req: Parameters<Handler>[0]): Promise<string | null> {
  const body = await readJson(req);
  if (!isObject(body) || !hasKeys(body, ['key'])) throw new HttpError(400, 'bad edition');
  if (body.key === null) return null;
  if (typeof body.key !== 'string' || parseEditionTag({ key: body.key }) === null) throw new HttpError(400, 'bad edition');
  return body.key;
}

/**
 * `GET admin/editions/<titleId>` answers `{seasons: [{seasonId, editions}]}`, each season's editions as the shared
 * catalogue shows them (empty for a season of one; 404 `unknown title`), with `lineUps` (how many of its episode pairs
 * across editions are lined up, waiting and can't be) when it has a pair. `PUT admin/editions/<key> {label?, region?,
 * mergeInto?}` sets the owner's label and region of an edition (a field left out keeps its value, null clears it) and
 * merges it into another edition (null undoes the merge), then rebuilds (204). The key is percent-decoded and must be an
 * edition key (400 `bad key`); a bad body is 400 `bad edition`, and a merge that would make a cycle 409 `merge-cycle`.
 */
async function editionRoute(route: string, rawKey: string, req: Parameters<Handler>[0], library: Library, titles: TitleLibrary, lineUps?: Pick<OtherReleaseService, 'counts'>): Promise<Response> {
  const { service, owner } = titles;
  if (route === 'GET editions/:id') {
    const detail = service.catalogue().detail(rawKey);
    if (!detail) return json(404, { error: 'unknown title' });
    const seasons = [];
    for (const x of detail.seasons) {
      const counts = x.editions.length > 1 ? await lineUps?.counts(rawKey, x.id) : undefined;
      const any = counts !== undefined && counts.ready + counts.pending + counts.refused > 0;
      seasons.push({ seasonId: x.id, editions: x.editions, ...(any ? { lineUps: counts } : {}) });
    }
    return json(200, { seasons });
  }
  const key = editionKey(rawKey);
  const body = await readJson(req);
  if (!isObject(body) || Object.keys(body).length === 0 || !hasKeys(body, [], ['label', 'region', 'mergeInto'])) throw new HttpError(400, 'bad edition');
  const label = body.label === undefined || body.label === null ? body.label : name(body.label);
  if (label === undefined && body.label !== undefined) throw new HttpError(400, 'bad edition');
  const region = body.region;
  if (region !== undefined && region !== null && (typeof region !== 'string' || parseEditionTag({ key, region }) === null)) throw new HttpError(400, 'bad edition');
  const mergeInto = body.mergeInto;
  if (mergeInto !== undefined && mergeInto !== null && (typeof mergeInto !== 'string' || parseEditionTag({ key: mergeInto }) === null)) throw new HttpError(400, 'bad edition');
  if (mergeInto !== undefined) {
    try {
      owner.setEditionMerge(key, mergeInto as string | null);
    } catch (err) {
      // only a cycle is the owner's to fix; a failed write goes to the 500 handler
      if (err instanceof MergeCycleError) return json(409, { error: 'merge-cycle' });
      throw err;
    }
  }
  if (label !== undefined || region !== undefined) {
    const had = owner.snapshot().editions.names.get(key) ?? { label: null, region: null };
    const next = { label: label !== undefined ? label : had.label, region: region !== undefined ? (region as string | null) : had.region };
    owner.setEditionName(key, next.label === null && next.region === null ? null : next);
  }
  rebuildAfter(titles, library);
  return { status: 204 };
}

/**
 * `PUT admin/editions/discs/<discId> {key}` moves a disc (and its copies, by fingerprint) to the edition with that key,
 * null to undo the move (404 `unknown disc`); `PUT admin/editions/preferred/<titleId> {key}` sets the title's preferred
 * edition, null to clear it (404 `unknown title`; a joined-in title's id names the joined title). Both rebuild (204) and
 * answer 400 `bad edition` to a bad body.
 */
async function editionTargetRoute(target: 'discs' | 'preferred', id: string, req: Parameters<Handler>[0], library: Library, titles: TitleLibrary): Promise<Response> {
  const { service, owner } = titles;
  const key = await editionKeyBody(req);
  if (target === 'discs') {
    const disc = library.evidence().find((e) => e.discId === id);
    if (!disc) return json(404, { error: 'unknown disc' });
    owner.setEditionMove(disc.discId, key, disc.fingerprint);
  } else {
    const detail = service.catalogue().detail(id);
    if (!detail) return json(404, { error: 'unknown title' });
    owner.setPreferredEdition(detail.title.id, key);
  }
  rebuildAfter(titles, library);
  return { status: 204 };
}
