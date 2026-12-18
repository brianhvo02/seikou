import type { IncomingMessage } from 'node:http';
import { parseDiscKey } from '@seikou/nas/disc-key';
import { ENCODE_PLAYLIST, parsePlaceKey } from '@seikou/nas/place-key';
import { LockHeldError } from '@seikou/titles/atomic-json';
import type { Auth } from '../auth';
import { HttpError, json } from '../http';
import type { Handler, Response } from '../http';
import { fitsKey, isPlaybackPlace, isPlaylistId, PLACE_LIMIT_BYTES } from '../playback-store';
import type { PlaybackStore } from '../playback-store';
import type { Catalogue } from '@seikou/titles/catalogue';
import type { Library } from '../library';
import { continueWatching, continueWatchingEncodes, encodeShowProgress, titleProgress } from '@seikou/titles/up-next';
import { buildEncodeCatalogue } from '@seikou/titles/encode-catalogue';
import type { EncodeIndex } from '../encodes/index-store';
import { encodeCatalogueOf, encodeShow, FIRST_SCAN_WAIT_MS } from './encodes';
import { decodeSegment, requestDevice } from './titles';
import type { TitleLibrary } from './titles';

const EMPTY: Catalogue = { titles: [], detail: () => null, unsorted: [], hidden: [], art: () => null, provisional: [], aliasOf: () => null, rereadings: [], editionOf: () => null, editionKey: (_t: string, _s: string, k: string) => k, seasonEdition: () => null, listingRuntime: () => null, ownRuntime: () => null };
const NO_ENCODES = buildEncodeCatalogue([], new Map());
const LIST = '/api/me/playback';
const PREFIX = `${LIST}/`;
const TITLE_PREFIX = `${PREFIX}title/`;

/**
 * What the lists and the progress work out from; all optional (without them a list holds only resume cards). `encodes`
 * is the encodes folder's index, and `encodesWaitMs` how long a request waits for its first scan (default 30 s).
 */
export interface PlaybackCatalogue { readonly titles?: TitleLibrary | undefined; readonly library?: Library | undefined; readonly encodes?: EncodeIndex | undefined; readonly encodesWaitMs?: number | undefined }

/** The disc ids a disc key stands for: every listed disc with an `f.` key's fingerprint, the one id of a `d.` key. */
function discsOfFor(library: Library | undefined): (discKey: string) => readonly string[] {
  return (discKey) => {
    const parsed = parseDiscKey(discKey);
    if (parsed?.kind === 'disc') return [parsed.discId];
    if (parsed?.kind !== 'fingerprint' || !library) return [];
    return library.evidence().filter((ev) => ev.fingerprint === parsed.fingerprint).map((ev) => ev.discId);
  };
}

/** The body as JSON, a 413 once it passes the limit (declared or streamed), a 400 when it doesn't parse. */
async function readPlace(req: IncomingMessage): Promise<unknown> {
  const tooLarge = new HttpError(413, 'body too large', { Connection: 'close' });
  if (Number(req.headers['content-length'] ?? 0) > PLACE_LIMIT_BYTES) throw tooLarge;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > PLACE_LIMIT_BYTES) throw tooLarge;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'bad request');
  }
}

/**
 * `GET` and `DELETE /api/me/playback/<key>`, `PUT` and `DELETE /api/me/playback/<key>/<playlistId>`: the token's own
 * person's places, of a disc (`f.`/`d.` key) or an encoded episode (`e.` key, whose one playlist is `mkv`).
 * `GET /api/me/playback` is the discs' Continue watching row and `GET /api/me/playback/title/<id>` a title's progress;
 * with `?library=encodes` they are the encodes' row and an encodes show's progress (by show id, keyed by encode id).
 * Behind `requireToken`; any paired device may call it, for its own person only. Errors: 404 `bad-key` for a malformed
 * key or playlist id, 404 `not found` for no place or an unknown title or show, 400 `bad library`, `bad-place` or
 * `key-mismatch` (a place whose key differs from the path's), 409 `stale` when the NAS holds a newer place, 413 past
 * `PLACE_LIMIT_BYTES`, 503 `indexing` while the encodes' first scan runs, 503 `busy` while the person's file is locked.
 */
export function playbackRoutes(auth: Auth, store: PlaybackStore, catalogue: PlaybackCatalogue = {}): Handler {
  const discsOf = discsOfFor(catalogue.library);
  const keyOf = (discId: string): string => {
    const fingerprint = catalogue.library?.evidence().find((ev) => ev.discId === discId)?.fingerprint;
    return fingerprint ? `f.${fingerprint}` : `d.${discId}`;
  };
  const encodesWaitMs = catalogue.encodesWaitMs ?? FIRST_SCAN_WAIT_MS;
  /**
   * The encodes' row (`show` null) or a show's progress. Behind the title gate, as the encodes routes are, a guest's
   * row holds bare resume cards and a show answers 404.
   */
  const encodeAnswer = async (show: string | null, person: string, owner: boolean): Promise<Response> => {
    const titles = catalogue.titles;
    const open = titles === undefined || owner || titles.service.gate() === 'everyone';
    const places = store.all(person, 'encode');
    const encodes = catalogue.encodes;
    if (open && encodes && !(await encodes.ready(encodesWaitMs))) return json(503, { error: 'indexing' }, { 'Retry-After': '5' });
    const built = open && encodes ? encodeCatalogueOf(encodes, titles) : null;
    if (show === null) {
      const items = built ? continueWatchingEncodes(places, built) : continueWatchingEncodes(places.filter((p) => !p.finished), NO_ENCODES);
      return json(200, items, { 'Cache-Control': 'no-store' });
    }
    // a show joined into another answers the joined show (`encodeShow`)
    const found = built && !show.includes('/') ? encodeShow(built, decodeSegment(show), titles) : null;
    return found ? json(200, encodeShowProgress(places, found), { 'Cache-Control': 'no-store' }) : json(404, { error: 'not found' });
  };
  return async (req, url) => {
    const isList = url.pathname === LIST;
    if (!isList && !url.pathname.startsWith(PREFIX)) return null;
    const method = req.method;
    if (method !== 'GET' && method !== 'PUT' && method !== 'DELETE') return json(405, { error: 'method not allowed' }, { Allow: 'GET, PUT, DELETE' });
    const device = requestDevice(auth, req.headers.authorization, url);
    if (!device) return json(401, { error: 'unauthorized' });
    const person = device.personId;
    const titles = catalogue.titles;
    // The title gate hides the library from a guest, and so what the catalogue would add to the list.
    const open = titles !== undefined && (device.owner || titles.service.gate() === 'everyone');
    const isTitle = url.pathname.startsWith(TITLE_PREFIX);
    if (isList || isTitle) {
      if (method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
      const library = url.searchParams.get('library');
      if (library !== null && library !== 'discs' && library !== 'encodes') return json(400, { error: 'bad library' });
      if (library === 'encodes') return encodeAnswer(isList ? null : url.pathname.slice(TITLE_PREFIX.length), person, device.owner);
    }
    if (isList) {
      const places = store.all(person, 'disc');
      const items = open ? continueWatching(places, titles.service.catalogue(), discsOf, keyOf) : continueWatching(places.filter((p) => !p.finished), EMPTY, discsOf);
      return json(200, items, { 'Cache-Control': 'no-store' });
    }
    if (isTitle) {
      const segments = url.pathname.slice(TITLE_PREFIX.length).split('/');
      const built = open ? titles.service.catalogue() : null;
      const detail = built && segments.length === 1 ? built.detail(decodeSegment(segments[0]!)) : null;
      // every edition's discs: a place stays on its own disc whichever edition the viewer is shown
      return built && detail ? json(200, titleProgress(store.all(person, 'disc'), detail, discsOf, built), { 'Cache-Control': 'no-store' }) : json(404, { error: 'not found' });
    }
    const [discKey, playlistId, ...rest] = url.pathname.slice(PREFIX.length).split('/');
    const parsed = parsePlaceKey(discKey!);
    const badPlaylist = playlistId !== undefined && (parsed?.kind === 'encode' ? playlistId !== ENCODE_PLAYLIST : !isPlaylistId(playlistId));
    // `bad-key`: the app drops a place answered so, where a 404 from a NAS without these routes keeps it for later
    if (rest.length > 0 || parsed === null || badPlaylist) return json(404, { error: 'bad-key' }, method === 'PUT' ? { Connection: 'close' } : {});
    try {
      if (method === 'GET') {
        if (playlistId !== undefined) return json(405, { error: 'method not allowed' }, { Allow: 'PUT, DELETE' });
        const places = store.get(person, discKey!);
        return places ? json(200, places, { 'Cache-Control': 'no-store' }) : json(404, { error: 'not found' });
      }
      if (method === 'DELETE') {
        store.delete(person, discKey!, playlistId);
        return { status: 204 };
      }
      if (playlistId === undefined) return json(405, { error: 'method not allowed' }, { Allow: 'GET, DELETE', Connection: 'close' });
      const body = await readPlace(req);
      if (!isPlaybackPlace(body)) return json(400, { error: 'bad-place' });
      if (body.discKey !== discKey || body.playlistId !== playlistId) return json(400, { error: 'key-mismatch' });
      if (!fitsKey(body)) return json(400, { error: 'bad-place' });
      return store.put(person, body) === 'stale' ? json(409, { error: 'stale' }) : { status: 204 };
    } catch (err) {
      if (err instanceof LockHeldError) return json(503, { error: 'busy' }, { 'Retry-After': '1' });
      throw err;
    }
  };
}
