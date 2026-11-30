// SPDX-License-Identifier: LGPL-3.0-or-later
import { chainPlace, tvPrequels } from './catalogue';
import type { Series } from './catalogue';
import { namesOf } from './season-labels';
import type { TmdbSeasonIndex } from './season-labels';
import type { Entry } from './sources';

/**
 * An owner's setting for one PREQUEL/SEQUEL link of an AniList series: the later side is a spin-off (its own title),
 * or the same show (the link stays joined whatever the signals say).
 * @internal
 */
export type SeriesLinkAs = 'spin-off' | 'same-show';

/**
 * A link's key, `<prequel id>><entry id>` (`anilist:501>anilist:600`), as the owner's settings store it. Naming both
 * ends tells apart the two links of an entry with two prequels.
 * @internal
 */
export function linkKey(prequelId: string, entryId: string): string {
  return `${prequelId}>${entryId}`;
}

/**
 * The evidence that one link between an entry and its TV prequel joins two different shows. Each signal is null
 * when the entries can't say.
 * @internal
 */
export interface SplitSignals {
  readonly prequelId: string;
  readonly entryId: string;
  /** No usable name of one entry contains, or shares a 6-character prefix with, a usable name of the other. */
  readonly namesUnrelated: boolean | null;
  /** The mapping list puts both on TMDB, on different TMDB series. */
  readonly tmdbDifferent: boolean | null;
  /**
   * The prequel started later than the entry. Two full dates compare as YYYYMMDD; when either has an unknown month or
   * day (`00`), only the years compare, so a date known to the day never reads as later than one known only to its
   * year in the same year.
   */
  readonly reversedDates: boolean | null;
  /** The years between the two starts, either way round; a hint for the owner, never a signal. */
  readonly gapYears: number | null;
}

const TV_FORMATS = new Set(['TV', 'TV_SHORT']);
const PREFIX = 6;
const MIN_NAME = 4;
const MIN_CJK_NAME = 2;
const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー々〆\s]+$/u;

/** A name for comparing: NFKC, lower case, punctuation and symbols folded to spaces, spaces collapsed. */
const normalise = (name: string): string =>
  name.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();

/** An entry's names worth comparing: at least 4 characters, or 2 when the name is all CJK. */
function usableNames(en: Entry): string[] {
  const out: string[] = [];
  for (const raw of namesOf(en)) {
    const name = normalise(raw);
    const length = [...name.replace(/\s/g, '')].length;
    if (length >= (CJK.test(name) ? MIN_CJK_NAME : MIN_NAME)) out.push(name);
  }
  return out;
}

function sharedPrefix(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/**
 * Whether no usable name of `a` contains, or shares a 6-character prefix with, a usable name of `b`; null when either
 * has no usable name.
 * @internal
 */
export function namesUnrelated(a: Entry, b: Entry): boolean | null {
  const left = usableNames(a);
  const right = usableNames(b);
  if (left.length === 0 || right.length === 0) return null;
  for (const x of left) {
    for (const y of right) if (x.includes(y) || y.includes(x) || sharedPrefix(x, y) >= PREFIX) return false;
  }
  return true;
}

/**
 * Whether the mapping list puts two entries on different TMDB series; null when it lacks either.
 * @internal
 */
export function tmdbDifferent(mapping: TmdbSeasonIndex | null, prequelId: string, entryId: string): boolean | null {
  const a = mapping?.get(prequelId) ?? null;
  const b = mapping?.get(entryId) ?? null;
  return a === null || b === null ? null : a.tv !== b.tv;
}

/** What `indexOf` built for one entries map, with the map's size then, so a map that grew is indexed again. */
interface EntriesIndex {
  readonly size: number;
  readonly prequels: ReadonlyMap<string, ReadonlySet<string>>;
  readonly start: (id: string) => number | null;
}

/** The index of each entries map seen, so deciding the links of every series walks the entries once, not per series. */
const indexes = new WeakMap<ReadonlyMap<string, Entry>, EntriesIndex>();
let indexBuilds = 0;

/**
 * How many times an entries map was indexed (its TV prequels and start dates) since the module loaded: one per map
 * (and per change of its size), however many series are decided over it.
 * @internal
 */
export function entriesIndexBuilds(): number {
  return indexBuilds;
}

/** The TV prequels (`tvPrequels`) and start dates of `entries`, built once per map. */
function indexOf(entries: ReadonlyMap<string, Entry>): EntriesIndex {
  const known = indexes.get(entries);
  if (known && known.size === entries.size) return known;
  indexBuilds++;
  const index: EntriesIndex = { size: entries.size, prequels: tvPrequels(entries), start: startDates(entries) };
  indexes.set(entries, index);
  return index;
}

/**
 * Each entry's start as YYYYMMDD (00 for an unknown month or day): the date a relation pointing at it carries, else
 * its own `startDate`, else its year; absent when none is known.
 */
function startDates(entries: ReadonlyMap<string, Entry>): (id: string) => number | null {
  const fromRelations = new Map<string, number>();
  for (const en of entries.values()) {
    for (const r of en.relations) if (r.startDate !== null && !fromRelations.has(r.id)) fromRelations.set(r.id, r.startDate);
  }
  return (id) => {
    const en = entries.get(id);
    return fromRelations.get(id) ?? en?.startDate ?? (en?.year != null ? en.year * 10000 : null);
  };
}

/**
 * An entry's start as YYYYMMDD (00 for an unknown month or day), from the relations that name it, else its own date
 * or year; null when none is known. Read from the index built once per entries map.
 * @internal
 */
export function startOf(entries: ReadonlyMap<string, Entry>, id: string): number | null {
  return indexOf(entries).start(id);
}

/** A YYYYMMDD date with a known month and day. */
const fullDate = (d: number): boolean => d % 100 !== 0 && Math.floor(d / 100) % 100 !== 0;

/**
 * Whether `a` starts later than `b`: by the whole date when both are full, else by year alone.
 * @internal
 */
export const laterStart = (a: number, b: number): boolean =>
  fullDate(a) && fullDate(b) ? a > b : Math.floor(a / 10000) > Math.floor(b / 10000);

/** The TV prequel → member pairs of a series whose both ends are loaded members, in member order. */
function memberLinks(series: Series, entries: ReadonlyMap<string, Entry>): { prequel: Entry; entry: Entry }[] {
  const { prequels } = indexOf(entries);
  const byId = new Map(series.members.map((m) => [m.id, m]));
  const out: { prequel: Entry; entry: Entry }[] = [];
  for (const en of series.members) {
    for (const id of prequels.get(en.id) ?? []) {
      const prequel = byId.get(id);
      if (prequel && prequel !== en) out.push({ prequel, entry: en });
    }
  }
  return out;
}

/**
 * The signals for every link of a raw series: one per TV prequel → member pair whose both ends are loaded members,
 * paired as `tvPrequels` pairs them, in member order.
 * @internal
 */
export function linkSignals(series: Series, entries: ReadonlyMap<string, Entry>, mapping: TmdbSeasonIndex | null): readonly SplitSignals[] {
  const { start } = indexOf(entries);
  return memberLinks(series, entries).map(({ prequel, entry }) => {
    const before = start(prequel.id);
    const after = start(entry.id);
    const known = before !== null && after !== null;
    return {
      prequelId: prequel.id,
      entryId: entry.id,
      namesUnrelated: namesUnrelated(prequel, entry),
      tmdbDifferent: tmdbDifferent(mapping, prequel.id, entry.id),
      reversedDates: known ? laterStart(before, after) : null,
      gapYears: known ? Math.abs(Math.floor(after / 10000) - Math.floor(before / 10000)) : null,
    };
  });
}

/**
 * Whether a link is split with no owner setting: the names are unrelated, and TMDB says different shows or the air
 * dates are reversed. A signal that is unknown never counts.
 * @internal
 */
export function autoSplit(s: SplitSignals): boolean {
  return s.namesUnrelated === true && (s.tmdbDifferent === true || s.reversedDates === true);
}

/**
 * The keys of the links that are split: the owner's setting where there is one, else `autoSplit`. Settings for keys
 * that name no link in `signals` do nothing.
 * @internal
 */
export function splitLinks(signals: readonly SplitSignals[], owner: ReadonlyMap<string, SeriesLinkAs>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of signals) {
    const key = linkKey(s.prequelId, s.entryId);
    const set = owner.get(key);
    if (set === 'spin-off' || (set === undefined && autoSplit(s))) out.add(key);
  }
  return out;
}

/**
 * One title as the library shows it: a connected part of a raw series once its split links are removed.
 * @internal
 */
export interface DisplayTitle {
  /** The raw series id for the part that keeps it, else `<its root member id>~split`. */
  readonly id: string;
  /** Whether this part keeps the raw series id (the part holding the earliest-aired member). */
  readonly keepsSeriesId: boolean;
  /**
   * The part as a series: its members in raw order, `number` their display places (counted along unsplit links
   * only), `provisional` the raw series' value for the part that keeps the id (false for the others), and `id` the
   * display id.
   */
  readonly series: Series;
}

/**
 * The display titles of a raw series under the split links `split`. With no link of this series split, the one
 * display title is the raw series itself (the same object). Otherwise the part holding the earliest-aired member
 * (ties go to the part holding the raw root) keeps the raw id and comes first, and the rest follow by start date.
 * Members joined only through a TV entry that isn't loaded stay together, as in the raw series; an unloaded entry of
 * another format (a film both name as SEQUEL) joins nothing.
 * @internal
 */
export function displayTitles(raw: Series, split: ReadonlySet<string>, entries: ReadonlyMap<string, Entry>): readonly DisplayTitle[] {
  const memberIds = new Set(raw.members.map((m) => m.id));
  // a split key names both ends; one with both among the members may cut this series, any other can't
  const named = [...split].some((key) => {
    const at = key.indexOf('>');
    return at > 0 && memberIds.has(key.slice(0, at)) && memberIds.has(key.slice(at + 1));
  });
  if (!named) return [{ id: raw.id, keepsSeriesId: true, series: raw }];
  const { prequels, start } = indexOf(entries);
  const isSplit = (prequel: string, entry: string): boolean => split.has(linkKey(prequel, entry));
  const touched = [...memberIds].some((id) => [...prequels.get(id) ?? []].some((p) => memberIds.has(p) && isSplit(p, id)));
  if (!touched) return [{ id: raw.id, keepsSeriesId: true, series: raw }];

  // union the members along unsplit links, and through TV entries that aren't loaded, as `anilistSeries` joins them
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const union = (a: string, b: string): void => {
    const x = find(a);
    const y = find(b);
    if (x !== y) parent.set(y, x);
  };
  for (const id of memberIds) parent.set(id, id);
  for (const id of memberIds) {
    for (const p of prequels.get(id) ?? []) if (memberIds.has(p) && !isSplit(p, id)) union(p, id);
  }
  for (const m of raw.members) {
    for (const rel of m.relations) {
      if ((rel.type === 'PREQUEL' || rel.type === 'SEQUEL') && !entries.has(rel.id) && TV_FORMATS.has(rel.format ?? '')) {
        if (!parent.has(rel.id)) parent.set(rel.id, rel.id);
        union(m.id, rel.id);
      }
    }
  }

  const groups = new Map<string, Entry[]>();
  for (const m of raw.members) {
    const key = find(m.id);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = []));
    group.push(m);
  }

  const when = (id: string): number => start(id) ?? Number.MAX_SAFE_INTEGER;
  const earliest = (group: readonly Entry[]): number => Math.min(...group.map((m) => when(m.id)));
  const holdsRoot = (group: readonly Entry[]): boolean => group.some((m) => m.id === raw.id) ||
    (!memberIds.has(raw.id) && parent.has(raw.id) && find(raw.id) === find(group[0]!.id));
  const parts = [...groups.values()].sort((a, b) =>
    earliest(a) - earliest(b) || Number(holdsRoot(b)) - Number(holdsRoot(a)) || raw.members.indexOf(a[0]!) - raw.members.indexOf(b[0]!));

  // display places: chain places with the split links cut
  const cut = new Map<string, Set<string>>();
  for (const [id, before] of prequels) cut.set(id, new Set([...before].filter((p) => !isSplit(p, id))));

  return parts.map((members, i) => {
    const keeps = i === 0;
    const inPart = new Set(members.map((m) => m.id));
    const roots = members.filter((m) => ![...cut.get(m.id) ?? []].some((p) => inPart.has(p)));
    const root = [...(roots.length > 0 ? roots : members)].sort((a, b) => when(a.id) - when(b.id) || members.indexOf(a) - members.indexOf(b))[0]!;
    const id = keeps ? raw.id : `${root.id}~split`;
    const number = new Map<string, number>();
    for (const m of members) {
      const place = chainPlace(m, entries, cut);
      if (place !== null) number.set(m.id, place);
    }
    return { id, keepsSeriesId: keeps, series: { id, provisional: keeps ? raw.provisional : false, members, number } };
  });
}
