// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Series } from './catalogue';
import type { Entry } from './sources';

/**
 * A season as the library shows it: its number and, when the season is split, which part of it this is.
 * @internal
 */
export interface SeasonLabel {
  readonly season: number;
  /** 1-based within a split season, null for a season that isn't split. */
  readonly part: number | null;
}

/**
 * Where the mapping list puts an AniList entry on TMDB.
 * @internal
 */
export interface TmdbSeason {
  readonly tv: number;
  readonly season: number;
}

/**
 * The mapping list, by entry id (`anilist:<n>`).
 * @internal
 */
export interface TmdbSeasonIndex {
  /** The TMDB series and season an entry maps to, or null when the list has none. */
  get(entryId: string): TmdbSeason | null;
}

/**
 * An owner's setting for how an entry follows its prequel: as the next part of its season, or as a new season.
 * @internal
 */
export type SeasonLinkAs = 'part' | 'season';

/**
 * The two signals for one link between an entry and its single TV prequel.
 * @internal
 */
export interface LinkSignals {
  readonly prequelId: string;
  readonly entryId: string;
  /** Whether the mapping list puts both on the same TMDB series and season (1 or more); `unknown` when it can't say. */
  readonly mapping: 'same' | 'different' | 'unknown';
  /** The part marker found in the entry's names, or null. */
  readonly marker: string | null;
}

/**
 * Wordings of a later part, matched on NFKC-normalised names without regard to case. Unlike the matcher's sequel
 * marks, `Part 1` counts too, because this list is only one of two votes and never decides alone.
 */
const PART_MARK = new RegExp([
  '\\bpart\\s*(?:\\d+|iii|ii|iv|i)\\b',
  '\\b(?:\\d+(?:st|nd|rd|th)|first|second|third|fourth)\\s+cour\\b',
  '\\bcour\\s*\\d+\\b',
  '第\\s*\\d+\\s*クール',
  '分割',
  '後編',
  '後半',
  '\\bkouhen\\b',
].join('|'), 'i');

/**
 * An entry's names that aren't blank: English, romaji, native, then its synonyms.
 * @internal
 */
export const namesOf = (en: Entry): string[] =>
  [en.names.english, en.names.romaji, en.names.native, ...en.names.synonyms].filter((n): n is string => n !== null && n.trim() !== '');

/**
 * The part marker (`Part 2`, `2nd Cour`, `第2クール`, `後編` and the like) in one of an entry's names, as the
 * normalised text that matched, or null.
 * @internal
 */
export function partMarker(en: Entry): string | null {
  for (const name of namesOf(en)) {
    const hit = PART_MARK.exec(name.normalize('NFKC'));
    if (hit) return hit[0];
  }
  return null;
}

const TV = new Set(['TV', 'TV_SHORT']);

/** The ids of each member's TV prequels: its own PREQUEL relations and the SEQUEL relations that name it. */
function prequelsOf(series: Series): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (id: string, prequel: string): void => {
    let set = out.get(id);
    if (!set) out.set(id, (set = new Set()));
    set.add(prequel);
  };
  for (const en of series.members) {
    for (const r of en.relations) {
      if (r.type === 'PREQUEL' && TV.has(r.format ?? '')) add(en.id, r.id);
      else if (r.type === 'SEQUEL') add(r.id, en.id);
    }
  }
  return out;
}

function mappingSignal(mapping: TmdbSeasonIndex | null, prequelId: string, entryId: string): LinkSignals['mapping'] {
  const a = mapping?.get(prequelId) ?? null;
  const b = mapping?.get(entryId) ?? null;
  if (a === null || b === null || a.season < 1 || b.season < 1) return 'unknown';
  return a.tv === b.tv && a.season === b.season ? 'same' : 'different';
}

/**
 * The signals for every member that has a single TV prequel in the series, one entry each, in member order.
 * @internal
 */
export function seriesLinks(series: Series, mapping: TmdbSeasonIndex | null): readonly LinkSignals[] {
  const prequels = prequelsOf(series);
  const byId = new Map(series.members.map((m) => [m.id, m]));
  const out: LinkSignals[] = [];
  for (const en of series.members) {
    const before = prequels.get(en.id);
    if (!before || before.size !== 1) continue;
    const prequelId = [...before][0]!;
    if (!byId.has(prequelId)) continue;
    out.push({ prequelId, entryId: en.id, mapping: mappingSignal(mapping, prequelId, en.id), marker: partMarker(en) });
  }
  return out;
}

/**
 * A season id the catalogue makes for a season number no loaded member has (`<series>#s<n>`), as an owner's choice
 * of a plain season number does.
 */
const PLAIN_SEASON = /#s\d+$/;

/**
 * Whether any of a series' season ids is a plain `#s<n>` season, one an owner's choice made for a number no loaded
 * member has. Such a series is labelled by place, with no parts.
 * @internal
 */
export function hasPlainSeasons(seasonIds: Iterable<string>): boolean {
  for (const id of seasonIds) if (PLAIN_SEASON.test(id)) return true;
  return false;
}

/**
 * Whether a series can be grouped into parts: its root is loaded (not provisional), every member has its own chain
 * place, and no two members share one (a fork).
 * @internal
 */
export function completeChain(series: Series): boolean {
  const places = series.members.map((m) => series.number.get(m.id));
  if (series.provisional || places.some((n) => n === undefined)) return false;
  return new Set(places).size === places.length;
}

/**
 * The one rule for whether a series is labelled with parts at all: its chain is complete and it holds no plain
 * `#s<n>` season (`plain`). Every other series is labelled by place, and its season links do nothing.
 * @internal
 */
export function labelledChain(series: Series, plain: boolean): boolean {
  return !plain && completeChain(series);
}

/**
 * Whether a display title's season numbers may follow the show's (`seasonLabels`' `shift`): none of its members is
 * an end of a split link in `split` (`linkKey`s), so it is neither split off from a series nor a series that had a
 * spin-off split from it, and none is the later end of a join link that stays apart as separate shows (`separate`,
 * from `separateShows`), so a show Seikou or the owner treats as separate starts at Season 1. A joined title passes
 * when none of its parts is split or separate.
 * @internal
 */
export function shiftable(series: Series, split: ReadonlySet<string>, separate: ReadonlySet<string> = new Set()): boolean {
  if (series.members.some((m) => separate.has(m.id))) return false;
  if (split.size === 0) return true;
  const ids = new Set(series.members.map((m) => m.id));
  for (const key of split) {
    const at = key.indexOf('>');
    if (ids.has(key.slice(0, at)) || ids.has(key.slice(at + 1))) return false;
  }
  return true;
}

/**
 * Each member's season and part, by member id. A member joins its prequel's season as the next part when the owner
 * says `part`, or, with no owner setting, when the mapping list puts both on the same TMDB season and one of its
 * names carries a part marker; otherwise it starts the next season (an owner `season` always does). Only a series
 * that `labelledChain` accepts (`plain`: it holds a plain `#s<n>` season) is grouped: any other is labelled by place,
 * with no parts, for the members that have one. With `shift` (the caller's `shiftable` and whatever else keeps the
 * series from showing the show's numbers), a grouped series whose first season the mapping list puts on TMDB season
 * s > 1 counts its seasons from s: a series AniList starts after the show's Season 1 (its first entry follows a film)
 * is numbered as the show numbers it. The grouping never changes, only the numbers shown.
 * @internal
 */
export function seasonLabels(
  series: Series, mapping: TmdbSeasonIndex | null, links: ReadonlyMap<string, SeasonLinkAs>, plain = false, shift = false,
): ReadonlyMap<string, SeasonLabel> {
  const out = new Map<string, SeasonLabel>();
  const placed = series.members.filter((m) => series.number.has(m.id))
    .sort((a, b) => series.number.get(a.id)! - series.number.get(b.id)!);
  if (!labelledChain(series, plain)) {
    for (const m of placed) out.set(m.id, { season: series.number.get(m.id)!, part: null });
    return out;
  }
  const signals = new Map(seriesLinks(series, mapping).map((l) => [l.entryId, l]));
  const groups: Entry[][] = [];
  for (const m of placed) {
    const link = signals.get(m.id);
    const set = links.get(m.id);
    const joins = link !== undefined && groups.length > 0 &&
      (set === 'part' || (set === undefined && link.mapping === 'same' && link.marker !== null));
    if (joins) groups[groups.length - 1]!.push(m);
    else groups.push([m]);
  }
  const first = shift && groups.length > 0 ? mapping?.get(groups[0]![0]!.id)?.season ?? null : null;
  const offset = first !== null && first > 1 ? first - 1 : 0;
  groups.forEach((group, i) => {
    group.forEach((m, j) => out.set(m.id, { season: offset + i + 1, part: group.length > 1 ? j + 1 : null }));
  });
  return out;
}

/**
 * For each member a season link can move, the season it would join as a part: its single TV prequel's label season,
 * by member id. Empty for a series `labelledChain` refuses, where links do nothing; a member with no single prequel
 * in the series is left out.
 * @internal
 */
export function seasonJoins(
  series: Series, labels: ReadonlyMap<string, SeasonLabel>, plain = false,
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  if (!labelledChain(series, plain)) return out;
  for (const link of seriesLinks(series, null)) {
    const before = labels.get(link.prequelId);
    if (before) out.set(link.entryId, before.season);
  }
  return out;
}
