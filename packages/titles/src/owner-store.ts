import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscFilm, DiscListing, EditionTag, OwnerChoice, OwnTitle, TitleKind } from '@seikou/nas/nas-api';
import { isCode, lockFile, replaceAtomically } from './atomic-json';
import type { SeasonLinkAs } from './season-labels';
import type { SeriesJoinAs } from './series-join';
import type { SeriesLinkAs } from './series-split';

/** The owner's decisions at one moment, as `OwnerStore.snapshot` reads them. */
export interface OwnerSnapshot {
  /** The choice for each disc, by disc id. */
  readonly choices: ReadonlyMap<string, OwnerChoice>;
  readonly ownTitles: readonly OwnTitle[];
  /** Names the owner gave a disc or a music title, by id. */
  readonly displayNames: ReadonlyMap<string, string>;
  /** Who may use the title routes: `owners`, `everyone`, or null when the owner never set it (the server's default applies). */
  readonly gate: 'owners' | 'everyone' | null;
  /** How the owner forced the link from an AniList entry to its prequel, by entry id (`anilist:<n>`): a part of the same season, or a season of its own. */
  readonly seasonLinks: ReadonlyMap<string, SeasonLinkAs>;
  /** How the owner forced the link from an AniList entry to its prequel to be a spin-off or the same show, by `linkKey` (`anilist:<prequel>>anilist:<entry>`). */
  readonly seriesLinks: ReadonlyMap<string, SeriesLinkAs>;
  /** How the owner decided a join link (`anilist:<earlier>~>anilist:<later>`, a `joinKey`) reads: the `same-show` or `separate` shows. */
  readonly seriesJoins: ReadonlyMap<string, SeriesJoinAs>;
  /** The discs the owner marked "Keep as filed", by disc id, with the copies of them `reattach` found by fingerprint. */
  readonly keepAsFiled: ReadonlySet<string>;
  /** The owner's edition settings. */
  readonly editions: OwnerEditions;
  /** The films of each disc the owner said holds more than one, by disc id (copies of the disc follow it); absent reads as none. */
  readonly discFilms?: ReadonlyMap<string, readonly DiscFilm[]>;
  /** Every disc's listings, by disc id: those in `discFilms` read as listings with no season and no episodes, and the rest as set. */
  readonly discListings?: ReadonlyMap<string, readonly DiscListing[]>;
}

/**
 * The owner's edition settings: `moves` (disc id to edition key; a move follows the disc's fingerprint), `names` (edition
 * key to the owner's label and region), `merged` (edition key to the key it is merged into) and `preferred` (title id to
 * edition key).
 * @internal
 */
export interface OwnerEditions {
  readonly moves: ReadonlyMap<string, string>;
  readonly names: ReadonlyMap<string, { label: string | null; region: string | null }>;
  readonly merged: ReadonlyMap<string, string>;
  readonly preferred: ReadonlyMap<string, string>;
}

interface EditionsData {
  moves?: Record<string, { key: string; fingerprint: string | null; setAt: number }>;
  names?: Record<string, { label: string | null; region: string | null }>;
  merged?: Record<string, string>;
  preferred?: Record<string, string>;
}

/** `direct`: the owner chose for this disc; `group`: filed with "apply to the group" from another disc. */
export type ChoiceOrigin = 'direct' | 'group';

interface OwnerData {
  choices: Record<string, { choice: OwnerChoice; fingerprint: string | null; setAt: number; propagated: boolean; origin: ChoiceOrigin }>;
  ownTitles: OwnTitle[];
  displayNames: Record<string, string>;
  gate: 'owners' | 'everyone' | null;
  seasonLinks?: Record<string, { as: SeasonLinkAs; setAt: number }>;
  seriesLinks?: Record<string, { as: SeriesLinkAs; setAt: number }>;
  seriesJoins?: Record<string, { as: SeriesJoinAs; setAt: number }>;
  keepAsFiled?: Record<string, { fingerprint: string | null; setAt: number }>;
  editions?: EditionsData;
  discFilms?: Record<string, { films: DiscFilm[]; fingerprint: string | null; setAt: number }>;
  discListings?: Record<string, { listings: DiscListing[]; fingerprint: string | null; setAt: number }>;
}

/** The most films one disc can be said to hold. */
export const MAX_DISC_FILMS = 8;
const PLAYLIST_ID = /^[0-9]{1,5}$/;

/**
 * The films in `v` (an array of at most `MAX_DISC_FILMS` `{titleId, playlistId}` with no other keys, a title id of 1
 * to 200 characters named once, and a playlist id of digits or null), or null when it is not that.
 * @internal
 */
export function parseDiscFilms(v: unknown): DiscFilm[] | null {
  if (!Array.isArray(v) || v.length > MAX_DISC_FILMS) return null;
  const out: DiscFilm[] = [];
  for (const x of v as unknown[]) {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== 'titleId' && k !== 'playlistId')) return null;
    if (typeof o.titleId !== 'string' || o.titleId.length < 1 || o.titleId.length > 200 || !(o.playlistId === null || (typeof o.playlistId === 'string' && PLAYLIST_ID.test(o.playlistId)))) return null;
    if (out.some((f) => f.titleId === o.titleId)) return null;
    out.push({ titleId: o.titleId, playlistId: o.playlistId as string | null });
  }
  return out;
}

/**
 * The listings in `v` (an array of at most `MAX_DISC_FILMS` of `{titleId, season, playlistId, episodes}` with no other
 * keys, each (title id, season) once, a season an integer of 1 or more, or null, a playlist id of digits or null, and episodes null or
 * `{from, to}` with `1 <= from <= to` and no playlist id), or null when it is not that.
 * @internal
 */
export function parseDiscListings(v: unknown): DiscListing[] | null {
  if (!Array.isArray(v) || v.length > MAX_DISC_FILMS) return null;
  const out: DiscListing[] = [];
  for (const x of v as unknown[]) {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== 'titleId' && k !== 'season' && k !== 'playlistId' && k !== 'episodes')) return null;
    if (typeof o.titleId !== 'string' || o.titleId.length < 1 || o.titleId.length > 200) return null;
    if (!(o.season === null || (typeof o.season === 'number' && Number.isInteger(o.season) && o.season >= 1))) return null;
    if (!(o.playlistId === null || (typeof o.playlistId === 'string' && PLAYLIST_ID.test(o.playlistId)))) return null;
    let episodes: { from: number; to: number } | null = null;
    if (o.episodes !== null) {
      const e = o.episodes as Record<string, unknown> | undefined;
      if (typeof e !== 'object' || e === null || Array.isArray(e) || Object.keys(e).some((k) => k !== 'from' && k !== 'to')) return null;
      if (!Number.isInteger(e.from) || !Number.isInteger(e.to) || (e.from as number) < 1 || (e.to as number) < (e.from as number) || o.playlistId !== null) return null;
      episodes = { from: e.from as number, to: e.to as number };
    }
    if (out.some((f) => f.titleId === o.titleId && f.season === o.season)) return null;
    out.push({ titleId: o.titleId, season: o.season as number | null, playlistId: o.playlistId as string | null, episodes });
  }
  return out;
}

const asListing = (f: DiscFilm): DiscListing => ({ titleId: f.titleId, season: null, playlistId: f.playlistId, episodes: null });
const asFilm = (l: DiscListing): DiscFilm => ({ titleId: l.titleId, playlistId: l.playlistId });
/**
 * Whether a listing is a film: no season and no share of episodes.
 * @internal
 */
export const filmShaped = (l: DiscListing): boolean => l.season === null && l.episodes === null;

/** A disc's listings from either record. */
function currentListings(d: OwnerData, discId: string): DiscListing[] {
  const l = d.discListings?.[discId];
  if (l) return l.listings;
  return (d.discFilms?.[discId]?.films ?? []).map(asListing);
}

/** Replaces a disc's listings in the record their shape belongs to, removing it from the other; an empty list clears the disc and its copies. */
function writeListings(d: OwnerData, discId: string, listings: readonly DiscListing[], fingerprint: string | null): void {
  const films = d.discFilms ?? {};
  const lists = d.discListings ?? {};
  if (listings.length > 0) {
    const entry = { fingerprint, setAt: Date.now() };
    delete films[discId];
    delete lists[discId];
    if (listings.every(filmShaped)) films[discId] = { films: listings.map(asFilm), ...entry };
    else lists[discId] = { listings: [...listings], ...entry };
  } else {
    const fp = fingerprint ?? films[discId]?.fingerprint ?? lists[discId]?.fingerprint ?? null;
    delete films[discId];
    delete lists[discId];
    if (fp !== null) {
      for (const [id, e] of Object.entries(films)) if (e.fingerprint === fp) delete films[id];
      for (const [id, e] of Object.entries(lists)) if (e.fingerprint === fp) delete lists[id];
    }
  }
  if (Object.keys(films).length > 0) d.discFilms = films;
  else delete d.discFilms;
  if (Object.keys(lists).length > 0) d.discListings = lists;
  else delete d.discListings;
}

const ANILIST_KEY = /^anilist:[1-9][0-9]*$/;
const LINK_KEY = /^anilist:[1-9][0-9]*>anilist:[1-9][0-9]*$/;
const EDITION_KEY = /^[\x21-\x7e]{1,128}$/;
const EDITION_REGION = /^[A-Z]{2}$/;
const EDITION_LABEL_MAX = 200;

/**
 * The edition tag in `e` (a key of 1 to 128 printable ASCII characters, an optional two-letter uppercase region and an
 * optional label of at most 200 characters, and nothing else), or null when it is not one.
 * @internal
 */
export function parseEditionTag(e: unknown): EditionTag | null {
  if (typeof e !== 'object' || e === null || Array.isArray(e)) return null;
  const o = e as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'key' && k !== 'region' && k !== 'label')) return null;
  if (typeof o.key !== 'string' || !EDITION_KEY.test(o.key)) return null;
  if (o.region !== undefined && (typeof o.region !== 'string' || !EDITION_REGION.test(o.region))) return null;
  if (o.label !== undefined && (typeof o.label !== 'string' || o.label.length > EDITION_LABEL_MAX)) return null;
  return { key: o.key, ...(o.region !== undefined ? { region: o.region } : {}), ...(o.label !== undefined ? { label: o.label } : {}) };
}

/** Drops empty edition sections so an untouched file keeps its bytes. */
function pruneEditions(d: OwnerData): void {
  const e = d.editions;
  if (!e) return;
  for (const k of ['moves', 'names', 'merged', 'preferred'] as const) if (e[k] && Object.keys(e[k]!).length === 0) delete e[k];
  if (Object.keys(e).length === 0) delete d.editions;
}

/**
 * Thrown by `OwnerStore.setDiscFilms` and `setDiscListings` when the list is not a valid one, so a caller can tell it
 * from a failed write.
 * @internal
 */
export class DiscListingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscListingsError';
  }
}

/**
 * Thrown by `OwnerStore.setEditionMerge` when the merge would make a cycle, so a caller can tell it from a failed write.
 * @internal
 */
export class MergeCycleError extends Error {
  constructor(from: string, into: string) {
    super(`Merging ${from} into ${into} would make a cycle`);
    this.name = 'MergeCycleError';
  }
}

/** True when following merges from `start` reaches `target` (or `start` is `target`). */
function mergeReaches(merged: Record<string, string>, start: string, target: string): boolean {
  const seen = new Set<string>();
  for (let k: string | undefined = start; k !== undefined && !seen.has(k); k = merged[k]) {
    if (k === target) return true;
    seen.add(k);
  }
  return false;
}

const JOIN_KEY = /^anilist:[1-9][0-9]*~>anilist:[1-9][0-9]*$/;

/** Removes a disc's "Keep as filed" mark and its copies' (the marks sharing a fingerprint). */
function dropKeep(d: OwnerData, discId: string, fingerprint: string | null): void {
  const keep = d.keepAsFiled;
  if (!keep) return;
  const own = keep[discId];
  const fp = fingerprint ?? own?.fingerprint ?? null;
  delete keep[discId];
  if (fp !== null) for (const [id, e] of Object.entries(keep)) if (e.fingerprint === fp) delete keep[id];
  if (Object.keys(keep).length === 0) delete d.keepAsFiled;
}

function fail(file: string, what: string): never {
  throw new Error(`${file} is corrupt: ${what}`);
}

/**
 * The owner's choices per disc, own titles, display names and the library gate, in `<dir>/owner.json`.
 * Choices are keyed by disc id and carry the disc's content fingerprint so `reattach` can follow a moved disc.
 * Every change re-reads the file under a lock and replaces it atomically, like `Store`.
 * @example ../examples/owner-store.ts#construct
 */
export class OwnerStore {
  private readonly file: string;
  /** The gate as last read, and the owner.json it was read from (inode, mtime, size), or 'missing'. */
  private gateRead: { readonly stamp: string; readonly gate: 'owners' | 'everyone' | null } | null = null;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'owner.json');
  }

  /**
   * The owner's choices, own titles, display names and gate as they are on disk now.
   * @example ../examples/owner-store.ts#snapshot
   */
  snapshot(): OwnerSnapshot {
    const data = this.load();
    return {
      choices: new Map(Object.entries(data.choices).map(([id, c]) => [id, c.choice])),
      ownTitles: data.ownTitles,
      displayNames: new Map(Object.entries(data.displayNames)),
      gate: data.gate,
      seasonLinks: new Map(Object.entries(data.seasonLinks ?? {}).map(([id, l]) => [id, l.as])),
      seriesLinks: new Map(Object.entries(data.seriesLinks ?? {}).map(([id, l]) => [id, l.as])),
      seriesJoins: new Map(Object.entries(data.seriesJoins ?? {}).map(([id, l]) => [id, l.as])),
      keepAsFiled: new Set(Object.keys(data.keepAsFiled ?? {})),
      editions: {
        moves: new Map(Object.entries(data.editions?.moves ?? {}).map(([id, m]) => [id, m.key])),
        names: new Map(Object.entries(data.editions?.names ?? {}).map(([k, n]) => [k, { label: n.label, region: n.region }])),
        merged: new Map(Object.entries(data.editions?.merged ?? {})),
        preferred: new Map(Object.entries(data.editions?.preferred ?? {})),
      },
      discFilms: new Map(Object.entries(data.discFilms ?? {}).map(([id, f]) => [id, f.films])),
      discListings: new Map<string, readonly DiscListing[]>([
        ...Object.entries(data.discFilms ?? {}).map(([id, f]): [string, readonly DiscListing[]] => [id, f.films.map(asListing)]),
        ...Object.entries(data.discListings ?? {}).map(([id, f]): [string, readonly DiscListing[]] => [id, f.listings]),
      ]),
    };
  }

  /**
   * The library gate, read again only when owner.json changes: it is asked on every title and art request.
   * @example ../examples/owner-store.ts#gate
   */
  gate(): 'owners' | 'everyone' | null {
    let stamp = 'missing';
    try {
      const st = statSync(this.file);
      stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (!isCode(err, 'ENOENT')) throw err;
    }
    if (this.gateRead?.stamp !== stamp) this.gateRead = { stamp, gate: this.load().gate };
    return this.gateRead.gate;
  }

  /**
   * Records the owner's choice for a disc, with its fingerprint so the choice can follow the disc.
   * @example ../examples/owner-store.ts#setChoice
   */
  setChoice(discId: string, fingerprint: string | null, choice: OwnerChoice, origin: ChoiceOrigin = 'direct'): void {
    if (choice.kind === 'title' && choice.edition !== undefined && parseEditionTag(choice.edition) === null) throw new Error('Bad edition tag');
    this.update((d) => {
      d.choices[discId] = { choice, fingerprint, setAt: Date.now(), propagated: false, origin };
      dropKeep(d, discId, fingerprint); // a new choice ends "Keep as filed", for the disc and its copies
    });
  }

  /**
   * Where a disc's choice comes from: null when it has none, `direct` or `group` when it was set with `setChoice`,
   * otherwise `copy` with the disc whose choice it follows (the newest for its fingerprint, as `reattach` picks it), or
   * null when none is left.
   * @example ../examples/owner-store.ts#choiceOrigin
   */
  choiceOrigin(discId: string): { readonly kind: ChoiceOrigin } | { readonly kind: 'copy'; readonly source: string | null } | null {
    const data = this.load();
    const entry = data.choices[discId];
    if (!entry) return null;
    if (!entry.propagated) return { kind: entry.origin };
    let source: string | null = null;
    let setAt = -Infinity;
    for (const [id, e] of Object.entries(data.choices)) {
      if (e.propagated || e.fingerprint === null || e.fingerprint !== entry.fingerprint) continue;
      if (e.setAt > setAt) {
        source = id;
        setAt = e.setAt;
      }
    }
    return { kind: 'copy', source };
  }

  /**
   * Removes a disc's own choice.
   * @example ../examples/owner-store.ts#clearChoice
   */
  clearChoice(discId: string): void {
    this.update((d) => {
      delete d.choices[discId];
    });
  }

  /**
   * `id` is a disc id or a music title id; null clears the name.
   * @example ../examples/owner-store.ts#setDisplayName
   */
  setDisplayName(id: string, name: string | null): void {
    this.update((d) => {
      if (name === null) delete d.displayNames[id];
      else d.displayNames[id] = name;
    });
  }

  /**
   * Adds an own title the owner can file discs under and returns it.
   * @example ../examples/owner-store.ts#createTitle
   */
  createTitle(kind: TitleKind, name: string, seasons: number | null): OwnTitle {
    const title: OwnTitle = { id: `own:${randomUUID()}`, kind, name, seasons };
    this.update((d) => {
      d.ownTitles.push(title);
    });
    return title;
  }

  /**
   * Renames an own title or changes its season count and returns it; throws when there is no such title.
   * @example ../examples/owner-store.ts#updateTitle
   */
  updateTitle(id: string, change: { name?: string; seasons?: number | null }): OwnTitle {
    return this.update((d) => {
      const at = d.ownTitles.findIndex((t) => t.id === id);
      if (at < 0) throw new Error(`No own title ${id}`);
      const next: OwnTitle = {
        ...d.ownTitles[at]!,
        ...(change.name !== undefined ? { name: change.name } : {}),
        ...(change.seasons !== undefined ? { seasons: change.seasons } : {}),
      };
      d.ownTitles[at] = next;
      return next;
    });
  }

  /**
   * Also clears every choice naming the title, so those discs return to Unsorted.
   * @example ../examples/owner-store.ts#deleteTitle
   */
  deleteTitle(id: string): void {
    this.update((d) => {
      d.ownTitles = d.ownTitles.filter((t) => t.id !== id);
      for (const [discId, c] of Object.entries(d.choices)) {
        if ((c.choice.kind === 'title' || c.choice.kind === 'extras') && c.choice.titleId === id) delete d.choices[discId];
      }
    });
  }

  /**
   * Sets who may use the title routes: `owners` or `everyone`.
   * @example ../examples/owner-store.ts#setGate
   */
  setGate(gate: 'owners' | 'everyone'): void {
    this.update((d) => {
      d.gate = gate;
    });
  }

  /**
   * Forces the link from an AniList entry (`anilist:<n>`) to be a `part` of its prequel's season or a `season` of its own; null clears it.
   * Throws when `entryId` is not an AniList entry id.
   * @example ../examples/owner-store.ts#setSeasonLink
   */
  setSeasonLink(entryId: string, as: SeasonLinkAs | null): void {
    if (!ANILIST_KEY.test(entryId)) throw new Error(`Not an AniList entry id: ${entryId}`);
    this.update((d) => {
      if (as === null) {
        if (d.seasonLinks) delete d.seasonLinks[entryId];
        if (d.seasonLinks && Object.keys(d.seasonLinks).length === 0) delete d.seasonLinks;
      } else {
        d.seasonLinks = { ...d.seasonLinks, [entryId]: { as, setAt: Date.now() } };
      }
    });
  }

  /**
   * Forces the link from an AniList entry to its prequel (a `linkKey`, `anilist:<prequel>>anilist:<entry>`) to be a `spin-off` or the `same-show`; null clears it.
   * Throws when `key` is not such a key.
   * @example ../examples/owner-store.ts#setSeriesLink
   */
  setSeriesLink(key: string, as: SeriesLinkAs | null): void {
    if (!LINK_KEY.test(key)) throw new Error(`Not a series link key: ${key}`);
    this.update((d) => {
      if (as === null) {
        if (d.seriesLinks) delete d.seriesLinks[key];
        if (d.seriesLinks && Object.keys(d.seriesLinks).length === 0) delete d.seriesLinks;
      } else {
        d.seriesLinks = { ...d.seriesLinks, [key]: { as, setAt: Date.now() } };
      }
    });
  }

  /**
   * Forces how a join link (a `joinKey`, `anilist:<earlier>~>anilist:<later>`) reads: the `same-show` or `separate` shows, or joins two
   * series by hand that no link connects (`manual`); null clears it.
   * Throws when `key` is not such a key.
   * @internal
   * @example ../examples/owner-store.ts#setSeriesJoin
   */
  setSeriesJoin(key: string, as: SeriesJoinAs | null): void {
    if (!JOIN_KEY.test(key)) throw new Error(`Not a series join key: ${key}`);
    this.update((d) => {
      if (as === null) {
        if (d.seriesJoins) delete d.seriesJoins[key];
        if (d.seriesJoins && Object.keys(d.seriesJoins).length === 0) delete d.seriesJoins;
      } else {
        d.seriesJoins = { ...d.seriesJoins, [key]: { as, setAt: Date.now() } };
      }
    });
  }

  /**
   * Marks a disc "Keep as filed", so no re-reading moves it, or clears the mark. The fingerprint lets the mark reach
   * copies of the disc at the next `reattach`; clearing it clears the copies' too. A new choice for the disc also clears it.
   * @internal
   * @example ../examples/owner-store.ts#setKeepAsFiled
   */
  setKeepAsFiled(discId: string, keep: boolean, fingerprint: string | null): void {
    this.update((d) => {
      if (keep) d.keepAsFiled = { ...d.keepAsFiled, [discId]: { fingerprint, setAt: Date.now() } };
      else dropKeep(d, discId, fingerprint);
    });
  }

  /**
   * Says which films a disc holds, each on a playlist or as the whole disc (`DiscFilm`), or with null or none clears it. The fingerprint
   * lets it reach copies of the disc at the next `reattach`; clearing it clears the copies' too. Throws
   * `DiscListingsError` when `films` is not a valid list (`parseDiscFilms`).
   * @internal
   * @example ../examples/owner-store.ts#setDiscFilms
   */
  setDiscFilms(discId: string, films: readonly DiscFilm[] | null, fingerprint: string | null): void {
    const parsed = films === null ? [] : parseDiscFilms(films);
    if (parsed === null) throw new DiscListingsError('bad disc films');
    this.update((d) => {
      const kept = currentListings(d, discId).filter((l) => !filmShaped(l));
      const next = [...kept, ...parsed.map(asListing)];
      if (parseDiscListings(next) === null) throw new DiscListingsError('bad disc films');
      writeListings(d, discId, next, fingerprint);
    });
  }

  /**
   * Says where a disc is listed besides its own filing: up to eight titles, each with a season, a playlist or a share
   * of the disc's episodes (`DiscListing`), or with null or none clears them. A disc whose listings are all films is
   * kept in the films record, any other in the listings record. The fingerprint lets it reach copies of the disc at the
   * next `reattach`; clearing it clears the copies' too. Throws `DiscListingsError` when `listings` is not a valid list
   * (`parseDiscListings`).
   * @internal
   * @example ../examples/owner-store.ts#setDiscListings
   */
  setDiscListings(discId: string, listings: readonly DiscListing[] | null, fingerprint: string | null): void {
    const parsed = listings === null ? [] : parseDiscListings(listings);
    if (parsed === null) throw new DiscListingsError('bad disc listings');
    this.update((d) => writeListings(d, discId, parsed, fingerprint));
  }

  /**
   * Moves a disc to the edition with this key, or clears the move. The fingerprint lets the move reach copies of the
   * disc at the next `reattach`; clearing it clears the copies' too. Throws when `key` is not a valid edition key.
   * @internal
   * @example ../examples/owner-store.ts#setEditionMove
   */
  setEditionMove(discId: string, key: string | null, fingerprint: string | null): void {
    if (key !== null && !EDITION_KEY.test(key)) throw new Error(`Not an edition key: ${key}`);
    this.update((d) => {
      const moves = { ...d.editions?.moves };
      const fp = fingerprint ?? moves[discId]?.fingerprint ?? null;
      delete moves[discId];
      if (fp !== null) for (const [id, m] of Object.entries(moves)) if (m.fingerprint === fp) delete moves[id];
      if (key !== null) moves[discId] = { key, fingerprint, setAt: Date.now() };
      d.editions = { ...d.editions, moves };
      pruneEditions(d);
    });
  }

  /**
   * Sets the owner's label and region for an edition key, or clears them with null. Throws on a bad key, region or label.
   * @internal
   * @example ../examples/owner-store.ts#setEditionName
   */
  setEditionName(key: string, name: { label: string | null; region: string | null } | null): void {
    if (!EDITION_KEY.test(key)) throw new Error(`Not an edition key: ${key}`);
    if (name !== null && ((name.region !== null && !EDITION_REGION.test(name.region)) || (name.label !== null && name.label.length > EDITION_LABEL_MAX))) throw new Error('Bad edition name');
    this.update((d) => {
      const names = { ...d.editions?.names };
      if (name === null) delete names[key];
      else names[key] = { label: name.label, region: name.region };
      d.editions = { ...d.editions, names };
      pruneEditions(d);
    });
  }

  /**
   * Merges the edition `from` into `into`, or clears the merge with null. Throws on a bad key, and `MergeCycleError`
   * when the merge would make a cycle (before anything is written).
   * @internal
   * @example ../examples/owner-store.ts#setEditionMerge
   */
  setEditionMerge(from: string, into: string | null): void {
    if (!EDITION_KEY.test(from) || (into !== null && !EDITION_KEY.test(into))) throw new Error('Not an edition key');
    this.update((d) => {
      const merged = { ...d.editions?.merged };
      if (into === null) delete merged[from];
      else {
        if (mergeReaches(merged, into, from)) throw new MergeCycleError(from, into);
        merged[from] = into;
      }
      d.editions = { ...d.editions, merged };
      pruneEditions(d);
    });
  }

  /**
   * Sets the owner's preferred edition of a title (a title id), or clears it with null. Throws on a bad key.
   * @internal
   * @example ../examples/owner-store.ts#setPreferredEdition
   */
  setPreferredEdition(titleId: string, key: string | null): void {
    if (key !== null && !EDITION_KEY.test(key)) throw new Error(`Not an edition key: ${key}`);
    this.update((d) => {
      const preferred = { ...d.editions?.preferred };
      if (key === null) delete preferred[titleId];
      else preferred[titleId] = key;
      d.editions = { ...d.editions, preferred };
      pruneEditions(d);
    });
  }

  /**
   * Applies choices to discs by content fingerprint (copies and moved discs are the same disc), after each scan:
   * - A present disc whose fingerprint is known or changed gets it stored.
   * - Every present disc with a non-null fingerprint and no choice of its own takes the choice stored under that
   *   fingerprint. A present disc's own choice always wins.
   * - Such a copy's entry is marked `propagated`. On every reattach it follows the newest direct choice for its
   *   fingerprint and is removed when none is left (clearing the source clears the copies). A direct choice
   *   (made with `setChoice`) is never overwritten by propagation.
   * - When several direct choices share a fingerprint (copies filed differently), the most recently set one
   *   propagates; ties keep the first in file order.
   * - No direct entry is ever deleted, even one whose disc is absent: a disc that is only offline (a mount down during
   *   the scan) keeps its choice for when it returns. A choice with a null fingerprint stays under its id.
   * - A disc's listings reach its copies the same way, the newest for a fingerprint winning; a disc found in both the
   *   films and the listings record (left so by an older server) keeps its listings record, as `snapshot` reads it.
   * The file is written only when something changed.
   * @example ../examples/owner-store.ts#reattach
   */
  reattach(discs: readonly { id: string; fingerprint: string | null }[]): void {
    this.update((d) => {
      for (const disc of discs) {
        const entry = d.choices[disc.id];
        if (entry && disc.fingerprint !== null && entry.fingerprint !== disc.fingerprint) entry.fingerprint = disc.fingerprint;
      }
      const source = new Map<string, { choice: OwnerChoice; setAt: number }>();
      for (const entry of Object.values(d.choices)) {
        if (entry.propagated || entry.fingerprint === null) continue;
        const best = source.get(entry.fingerprint);
        if (!best || entry.setAt > best.setAt) source.set(entry.fingerprint, { choice: entry.choice, setAt: entry.setAt });
      }
      for (const [id, entry] of Object.entries(d.choices)) {
        if (!entry.propagated) continue;
        const from = entry.fingerprint === null ? undefined : source.get(entry.fingerprint);
        if (!from) delete d.choices[id];
        else {
          entry.choice = from.choice;
          entry.setAt = from.setAt;
        }
      }
      const keep = d.keepAsFiled;
      if (keep) {
        for (const disc of discs) {
          const own = keep[disc.id];
          if (own && disc.fingerprint !== null && own.fingerprint !== disc.fingerprint) own.fingerprint = disc.fingerprint;
        }
        const marks = new Map<string, number>();
        for (const e of Object.values(keep)) if (e.fingerprint !== null && !(marks.get(e.fingerprint)! >= e.setAt)) marks.set(e.fingerprint, e.setAt);
        for (const disc of discs) {
          if (disc.fingerprint === null || keep[disc.id] !== undefined) continue;
          const setAt = marks.get(disc.fingerprint);
          if (setAt !== undefined) keep[disc.id] = { fingerprint: disc.fingerprint, setAt };
        }
      }
      const moves = d.editions?.moves;
      if (moves) {
        for (const disc of discs) {
          const own = moves[disc.id];
          if (own && disc.fingerprint !== null && own.fingerprint !== disc.fingerprint) own.fingerprint = disc.fingerprint;
        }
        const best = new Map<string, { key: string; setAt: number }>();
        for (const m of Object.values(moves)) if (m.fingerprint !== null && (best.get(m.fingerprint) === undefined || best.get(m.fingerprint)!.setAt < m.setAt)) best.set(m.fingerprint, { key: m.key, setAt: m.setAt });
        for (const disc of discs) {
          if (disc.fingerprint === null || moves[disc.id] !== undefined) continue;
          const from = best.get(disc.fingerprint);
          if (from) moves[disc.id] = { key: from.key, fingerprint: disc.fingerprint, setAt: from.setAt };
        }
      }
      const films = d.discFilms ?? {};
      const lists = d.discListings ?? {};
      if (Object.keys(films).length > 0 || Object.keys(lists).length > 0) {
        // a disc an older server left in both records keeps its listings record, as the snapshot reads it
        for (const id of Object.keys(lists)) delete films[id];
        for (const disc of discs) {
          const own = lists[disc.id] ?? films[disc.id];
          if (own && disc.fingerprint !== null && own.fingerprint !== disc.fingerprint) own.fingerprint = disc.fingerprint;
        }
        const newest = new Map<string, { listings: DiscListing[]; setAt: number }>();
        const consider = (fingerprint: string | null, setAt: number, listings: DiscListing[]): void => {
          if (fingerprint !== null && !(newest.get(fingerprint)?.setAt! >= setAt)) newest.set(fingerprint, { listings, setAt });
        };
        for (const e of Object.values(films)) consider(e.fingerprint, e.setAt, e.films.map(asListing));
        for (const e of Object.values(lists)) consider(e.fingerprint, e.setAt, e.listings);
        for (const disc of discs) {
          if (disc.fingerprint === null) continue;
          const from = newest.get(disc.fingerprint);
          const own = lists[disc.id] ?? films[disc.id];
          if (!from || (own !== undefined && own.setAt >= from.setAt)) continue;
          delete films[disc.id];
          delete lists[disc.id];
          const entry = { fingerprint: disc.fingerprint, setAt: from.setAt };
          if (from.listings.every(filmShaped)) films[disc.id] = { films: from.listings.map(asFilm), ...entry };
          else lists[disc.id] = { listings: from.listings, ...entry };
        }
        if (Object.keys(films).length > 0) d.discFilms = films;
        else delete d.discFilms;
        if (Object.keys(lists).length > 0) d.discListings = lists;
        else delete d.discListings;
      }
      for (const disc of discs) {
        if (disc.fingerprint === null || d.choices[disc.id] !== undefined) continue;
        const from = source.get(disc.fingerprint);
        if (from) d.choices[disc.id] = { choice: from.choice, fingerprint: disc.fingerprint, setAt: from.setAt, propagated: true, origin: 'direct' }; // origin is unused while propagated
      }
    });
  }

  private update<T>(change: (data: OwnerData) => T): T {
    const release = lockFile(this.file);
    try {
      const data = this.load();
      const before = JSON.stringify(data);
      const result = change(data);
      const after = JSON.stringify(data);
      if (after !== before) replaceAtomically(this.file, after);
      return result;
    } finally {
      release();
    }
  }

  private load(): OwnerData {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      if (isCode(err, 'ENOENT')) return { choices: {}, ownTitles: [], displayNames: {}, gate: null };
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail(this.file, 'not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail(this.file, 'not a JSON object');
    const { choices, ownTitles, displayNames, gate, seasonLinks, seriesLinks, seriesJoins, keepAsFiled, editions, discFilms, discListings } = parsed as Record<string, unknown>;
    const isObj = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
    if (!isObj(choices)) fail(this.file, '"choices" is not an object');
    if (!Array.isArray(ownTitles)) fail(this.file, '"ownTitles" is not an array');
    if (!isObj(displayNames)) fail(this.file, '"displayNames" is not an object');
    if (gate !== null && gate !== 'owners' && gate !== 'everyone') fail(this.file, '"gate" is not owners, everyone or null');
    const bad = (where: string): never => fail(this.file, `${where} is malformed`);
    const str = (v: unknown): boolean => typeof v === 'string';
    const num = (v: unknown): boolean => v === null || typeof v === 'number';
    const kinds = ['series', 'movie', 'music'];
    for (const [id, e] of Object.entries(choices as Record<string, unknown>)) {
      const entry = e as Record<string, unknown> | null;
      if (!isObj(entry) || !(entry!.fingerprint === null || str(entry!.fingerprint)) || typeof entry!.setAt !== 'number' || typeof entry!.propagated !== 'boolean' || (entry!.origin !== 'direct' && entry!.origin !== 'group')) bad(`choices.${id}`);
      const c = entry!.choice as Record<string, unknown> | null;
      const ok =
        isObj(c) &&
        ((c!.kind === 'title' && str(c!.titleId) && num(c!.season) && num(c!.disc) && (c!.volume === undefined || typeof c!.volume === 'number') && (c!.edition === undefined || parseEditionTag(c!.edition) !== null)) ||
          (c!.kind === 'music' && (c!.name === null || str(c!.name)) && (c!.artist === undefined || c!.artist === null || str(c!.artist)) && (c!.rejectMatch === undefined || typeof c!.rejectMatch === 'boolean')) ||
          (c!.kind === 'extras' && str(c!.titleId) && num(c!.season)) ||
          c!.kind === 'hidden');
      if (!ok) bad(`choices.${id}.choice`);
    }
    (ownTitles as unknown[]).forEach((t, i) => {
      const o = t as Record<string, unknown> | null;
      if (!isObj(o) || !str(o!.id) || !kinds.includes(o!.kind as string) || !str(o!.name) || !num(o!.seasons)) bad(`ownTitles[${i}]`);
    });
    for (const [id, v] of Object.entries(displayNames as Record<string, unknown>)) if (!str(v)) bad(`displayNames.${id}`);
    if (seasonLinks !== undefined) {
      if (!isObj(seasonLinks)) fail(this.file, '"seasonLinks" is not an object');
      for (const [id, l] of Object.entries(seasonLinks as Record<string, unknown>)) {
        const o = l as Record<string, unknown> | null;
        if (!ANILIST_KEY.test(id) || !isObj(o) || (o!.as !== 'part' && o!.as !== 'season') || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`seasonLinks.${id}`);
      }
    }
    if (seriesLinks !== undefined) {
      if (!isObj(seriesLinks)) fail(this.file, '"seriesLinks" is not an object');
      for (const [id, l] of Object.entries(seriesLinks as Record<string, unknown>)) {
        const o = l as Record<string, unknown> | null;
        if (!LINK_KEY.test(id) || !isObj(o) || (o!.as !== 'spin-off' && o!.as !== 'same-show') || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`seriesLinks.${id}`);
      }
    }
    if (seriesJoins !== undefined) {
      if (!isObj(seriesJoins)) fail(this.file, '"seriesJoins" is not an object');
      for (const [id, l] of Object.entries(seriesJoins as Record<string, unknown>)) {
        const o = l as Record<string, unknown> | null;
        if (!JOIN_KEY.test(id) || !isObj(o) || (o!.as !== 'same-show' && o!.as !== 'separate' && o!.as !== 'manual') || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`seriesJoins.${id}`);
      }
    }
    if (keepAsFiled !== undefined) {
      if (!isObj(keepAsFiled)) fail(this.file, '"keepAsFiled" is not an object');
      for (const [id, k] of Object.entries(keepAsFiled as Record<string, unknown>)) {
        const o = k as Record<string, unknown> | null;
        if (!isObj(o) || !(o!.fingerprint === null || str(o!.fingerprint)) || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`keepAsFiled.${id}`);
      }
    }
    if (editions !== undefined) {
      if (!isObj(editions)) fail(this.file, '"editions" is not an object');
      const e = editions as Record<string, unknown>;
      for (const [id, m] of Object.entries((e.moves ?? {}) as Record<string, unknown>)) {
        const o = m as Record<string, unknown> | null;
        if (!isObj(o) || typeof o!.key !== 'string' || !EDITION_KEY.test(o!.key) || !(o!.fingerprint === null || str(o!.fingerprint)) || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`editions.moves.${id}`);
      }
      for (const [k, n] of Object.entries((e.names ?? {}) as Record<string, unknown>)) {
        const o = n as Record<string, unknown> | null;
        if (!EDITION_KEY.test(k) || !isObj(o) || !(o!.label === null || (str(o!.label) && (o!.label as string).length <= EDITION_LABEL_MAX)) || !(o!.region === null || (str(o!.region) && EDITION_REGION.test(o!.region as string)))) bad(`editions.names.${k}`);
      }
      for (const field of ['merged', 'preferred'] as const) {
        for (const [k, v] of Object.entries((e[field] ?? {}) as Record<string, unknown>)) if (!str(v) || !EDITION_KEY.test(v as string)) bad(`editions.${field}.${k}`);
      }
    }
    if (discFilms !== undefined) {
      if (!isObj(discFilms)) fail(this.file, '"discFilms" is not an object');
      for (const [id, k] of Object.entries(discFilms as Record<string, unknown>)) {
        const o = k as Record<string, unknown> | null;
        if (!isObj(o) || !(o!.fingerprint === null || str(o!.fingerprint)) || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt) || !parseDiscFilms(o!.films)?.length) bad(`discFilms.${id}`);
      }
    }
    if (discListings !== undefined) {
      if (!isObj(discListings)) fail(this.file, '"discListings" is not an object');
      for (const [id, k] of Object.entries(discListings as Record<string, unknown>)) {
        const o = k as Record<string, unknown> | null;
        if (!isObj(o) || !(o!.fingerprint === null || str(o!.fingerprint)) || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt) || !parseDiscListings(o!.listings)?.length) bad(`discListings.${id}`);
      }
    }
    return parsed as OwnerData;
  }
}
