import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { OwnerChoice, OwnTitle, TitleKind } from '@seikou/nas/nas-api';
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
}

const ANILIST_KEY = /^anilist:[1-9][0-9]*$/;
const LINK_KEY = /^anilist:[1-9][0-9]*>anilist:[1-9][0-9]*$/;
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
   * Forces how a join link (a `joinKey`, `anilist:<earlier>~>anilist:<later>`) reads: the `same-show` or `separate` shows; null clears it.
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
    const { choices, ownTitles, displayNames, gate, seasonLinks, seriesLinks, seriesJoins, keepAsFiled } = parsed as Record<string, unknown>;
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
        ((c!.kind === 'title' && str(c!.titleId) && num(c!.season) && num(c!.disc)) ||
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
        if (!JOIN_KEY.test(id) || !isObj(o) || (o!.as !== 'same-show' && o!.as !== 'separate') || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`seriesJoins.${id}`);
      }
    }
    if (keepAsFiled !== undefined) {
      if (!isObj(keepAsFiled)) fail(this.file, '"keepAsFiled" is not an object');
      for (const [id, k] of Object.entries(keepAsFiled as Record<string, unknown>)) {
        const o = k as Record<string, unknown> | null;
        if (!isObj(o) || !(o!.fingerprint === null || str(o!.fingerprint)) || typeof o!.setAt !== 'number' || !Number.isFinite(o!.setAt)) bad(`keepAsFiled.${id}`);
      }
    }
    return parsed as OwnerData;
  }
}
