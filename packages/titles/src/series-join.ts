// SPDX-License-Identifier: LGPL-3.0-or-later
import { isAnilistTv, tvPrequels } from './catalogue';
import type { Series } from './catalogue';
import type { TmdbSeasonIndex } from './season-labels';
import { laterStart, namesUnrelated, startOf, tmdbDifferent } from './series-split';
import type { DisplayTitle } from './series-split';
import type { Entry } from './sources';

/**
 * An owner's setting for one join link: the two raw series are one show whatever the signals say, or stay separate.
 * `manual` is a join the owner made by hand between two series no link connects: the later one follows the earlier one
 * as one show though AniList relates them through no film or special.
 * @internal
 */
export type SeriesJoinAs = 'same-show' | 'separate' | 'manual';

/**
 * The keys the owner joined by hand (`manual`), which name no join link.
 * @internal
 */
export function manualJoins(owner: ReadonlyMap<string, SeriesJoinAs>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [key, as] of owner) if (as === 'manual') out.add(key);
  return out;
}

/** The most non-TV entries a join link may pass through. */
const MAX_HOPS = 3;

/**
 * A join link's key, `<earlier id>~><later id>` (`anilist:1~>anilist:3`), as the owner's settings store it. The `~>`
 * tells it from a spin-off link's `>`.
 * @internal
 */
export function joinKey(earlierId: string, laterId: string): string {
  return `${earlierId}~>${laterId}`;
}

/**
 * The evidence that a join link's two raw series are one show. Each signal is null when the entries can't say.
 * @internal
 */
export interface JoinSignals {
  /** The earlier TV entry, A. */
  readonly earlierId: string;
  /** The later TV entry, B: the root of its raw series. */
  readonly laterId: string;
  /** The non-TV entries the link passes through, from the earlier to the later. */
  readonly via: readonly string[];
  /** A usable name of one contains, or shares a 6-character prefix with, a usable name of the other. */
  readonly namesRelated: boolean | null;
  /** The mapping list puts both on the same TMDB series. */
  readonly tmdbSame: boolean | null;
  /** A starts before B: by the whole date when both are full, else by year alone. */
  readonly datesInOrder: boolean | null;
}

/** The non-TV entries each loaded entry is next to as a prequel: named by its own PREQUEL or by their SEQUEL. */
function prequelsAny(entries: ReadonlyMap<string, Entry>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (id: string, prequel: string): void => {
    let set = out.get(id);
    if (!set) out.set(id, (set = new Set()));
    set.add(prequel);
  };
  for (const en of entries.values()) {
    for (const r of en.relations) {
      if (r.id === en.id) continue;
      if (r.type === 'PREQUEL') add(en.id, r.id);
      else if (r.type === 'SEQUEL') add(r.id, en.id);
    }
  }
  return out;
}

/** The prequel maps of each entries map seen, built once per map as the spin-off rule's index is. */
const walks = new WeakMap<ReadonlyMap<string, Entry>, { readonly size: number; readonly any: Map<string, Set<string>> }>();

function anyPrequels(entries: ReadonlyMap<string, Entry>): Map<string, Set<string>> {
  const known = walks.get(entries);
  if (known && known.size === entries.size) return known.any;
  const any = prequelsAny(entries);
  walks.set(entries, { size: entries.size, any });
  return any;
}

/**
 * Walks back from `root` through loaded non-TV entries, breadth-first, at most `MAX_HOPS` of them deep, and gives the
 * TV entries reached with the non-TV path to each (earlier first). An entry that isn't loaded ends its path.
 */
function reach(root: Entry, entries: ReadonlyMap<string, Entry>): Map<string, readonly string[]> {
  const prequels = anyPrequels(entries);
  const found = new Map<string, readonly string[]>();
  const seen = new Set<string>([root.id]);
  let frontier: { id: string; path: readonly string[] }[] = [{ id: root.id, path: [] }];
  for (let depth = 0; depth <= MAX_HOPS && frontier.length > 0; depth++) {
    const nextFrontier: { id: string; path: readonly string[] }[] = [];
    for (const { id, path } of frontier) {
      for (const p of prequels.get(id) ?? []) {
        const en = entries.get(p);
        if (!en || seen.has(p)) continue;
        seen.add(p);
        if (isAnilistTv(en)) {
          // a TV entry beside the root itself is the root's own series' business, not a link
          if (id !== root.id) found.set(p, path);
        } else if (depth < MAX_HOPS) nextFrontier.push({ id: p, path: [p, ...path] });
      }
    }
    frontier = nextFrontier;
  }
  return found;
}

/**
 * The join links among raw series. A link joins an earlier TV entry A to the later TV entry B, the root of a different
 * raw series, when B's prequel relations reach A through 1 to 3 loaded non-TV entries and reach no other TV entry.
 * A link the spin-off rule splits never joins: nothing is found from a series root that is the later end of a split
 * link, nor from a link whose own key is split. Links come in the order of `seriesOf`, each once.
 * @internal
 */
export function joinLinks(
  seriesOf: ReadonlyMap<string, Series>, entries: ReadonlyMap<string, Entry>, mapping: TmdbSeasonIndex | null, split: ReadonlySet<string>,
): readonly JoinSignals[] {
  const owner = new Map<string, Series>();
  for (const series of seriesOf.values()) for (const m of series.members) owner.set(m.id, series);
  const tvPrev = tvPrequels(entries);
  const splitInto = new Set<string>();
  for (const key of split) {
    const at = key.indexOf('>');
    if (at > 0) splitInto.add(key.slice(at + 1));
  }
  const out: JoinSignals[] = [];
  // `seriesOf` names each series once per member
  const seen = new Set<Series>();
  for (const series of seriesOf.values()) {
    if (seen.has(series)) continue;
    seen.add(series);
    const root = series.members.find((m) => m.id === series.id);
    if (!root || series.provisional || (tvPrev.get(root.id)?.size ?? 0) > 0 || splitInto.has(root.id)) continue;
    const reached = reach(root, entries);
    if (reached.size !== 1) continue;
    const [[earlierId, via]] = [...reached];
    const earlier = entries.get(earlierId!)!;
    if (owner.get(earlierId!) === series || !owner.has(earlierId!)) continue;
    if (via!.length === 0 || split.has(`${earlierId}>${root.id}`)) continue;
    const before = startOf(entries, earlier.id);
    const after = startOf(entries, root.id);
    const names = namesUnrelated(earlier, root);
    const differ = tmdbDifferent(mapping, earlier.id, root.id);
    out.push({
      earlierId: earlier.id,
      laterId: root.id,
      via,
      namesRelated: names === null ? null : !names,
      tmdbSame: differ === null ? null : !differ,
      datesInOrder: before !== null && after !== null ? laterStart(after, before) : null,
    });
  }
  return out;
}

/**
 * Whether a link joins with no owner setting: the names are related, TMDB puts both on one series and A starts before
 * B. A signal that is unknown never counts.
 * @internal
 */
export function autoJoin(s: JoinSignals): boolean {
  return s.namesRelated === true && s.tmdbSame === true && s.datesInOrder === true;
}

/**
 * Whether a link is worth listing for the owner though it doesn't join: the names are related and nothing known
 * contradicts it (a different TMDB series or dates in the wrong order), but TMDB or the dates are unknown.
 * @internal
 */
export function listedJoin(s: JoinSignals): boolean {
  return s.namesRelated === true && !autoJoin(s) && s.tmdbSame !== false && s.datesInOrder !== false;
}

/**
 * The keys of the links that are joined: the owner's setting where there is one, else `autoJoin`, and the keys the
 * owner joined by hand (`manualJoins`). Other settings for keys that name no link in `signals` do nothing.
 * @internal
 */
export function joinedLinks(signals: readonly JoinSignals[], owner: ReadonlyMap<string, SeriesJoinAs>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of signals) {
    const key = joinKey(s.earlierId, s.laterId);
    const set = owner.get(key);
    if (set === 'same-show' || set === 'manual' || (set === undefined && autoJoin(s))) out.add(key);
  }
  for (const key of manualJoins(owner)) out.add(key);
  return out;
}

/**
 * The later ends of the links that stay apart as separate shows: not joined, and either the owner said `separate` or
 * the signals don't make it a candidate (`listedJoin`: the names are unrelated, or TMDB or the dates say otherwise).
 * Such a series starts at Season 1; one whose link is undecided (related names, TMDB or dates unknown) or that has no
 * link may be numbered as the show numbers it.
 * @internal
 */
export function separateShows(
  signals: readonly JoinSignals[], joined: ReadonlySet<string>, owner: ReadonlyMap<string, SeriesJoinAs>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of signals) {
    const key = joinKey(s.earlierId, s.laterId);
    if (joined.has(key)) continue;
    if (owner.get(key) === 'separate' || !listedJoin(s)) out.add(s.laterId);
  }
  return out;
}

/**
 * One display title of a join group, with the raw series it is part of.
 * @internal
 */
export interface JoinedPart {
  readonly part: DisplayTitle;
  readonly raw: Series;
  /** The join key that brought this part in (`<A>~><B>`), null for the group's first part. */
  readonly key: string | null;
  /** The non-TV entries that key's link passes through, earlier first; empty for the first part. */
  readonly via: readonly string[];
}

/**
 * Display titles of different raw series joined into one title.
 * @internal
 */
export interface JoinedTitle {
  /** The first part's display id, which the joined title keeps. */
  readonly id: string;
  /**
   * The parts' members as one series, in part order: `id` the joined id, `number` each part's display places counted
   * on after the highest place of the parts before it, `provisional` when any part is.
   */
  readonly series: Series;
  /** The parts, the earlier end of each join before its later end, later ends of one part by start date. */
  readonly parts: readonly JoinedPart[];
}

/**
 * Groups display titles along the join keys `joins` (from `joinedLinks`). A key joins the display title holding its
 * earlier TV entry A to the one holding its later TV entry B, and only when it names a join link that is there:
 * B is loaded and the root of its raw series, A a member of another raw series, and B's prequels reach A through 1 to
 * 3 loaded non-TV entries. A key is skipped when B's display title already has an earlier end, or when the join would
 * put two display titles of one raw series in one group, so a spin-off is never stitched back into the series it was
 * split from. A key in `manual` (the owner's joins by hand) needs no link: it joins when both entries are loaded, B is
 * the root of its raw series and A a member of another, with nothing between them. Gives each grouped display title's
 * id its group; a display title in no group is absent.
 * @internal
 */
export function joinDisplayTitles(
  seriesOf: ReadonlyMap<string, Series>, partsOf: (raw: Series) => readonly DisplayTitle[], joins: ReadonlySet<string>,
  entries: ReadonlyMap<string, Entry>, manual: ReadonlySet<string> = new Set(),
): ReadonlyMap<string, JoinedTitle> {
  if (joins.size === 0) return new Map();
  const holding = (raw: Series, id: string): DisplayTitle | undefined => partsOf(raw).find((p) => p.series.members.some((m) => m.id === id));
  const node = new Map<string, { part: DisplayTitle; raw: Series }>();
  /** Each later part's earlier part, with the key and the entries between. */
  const up = new Map<string, { from: string; key: string; via: readonly string[] }>();
  const down = new Map<string, string[]>();
  const top = (id: string): string => {
    let at = id;
    for (let link = up.get(at); link; link = up.get(at)) at = link.from;
    return at;
  };
  const rawsBelow = (id: string): Series[] => [node.get(id)!.raw, ...(down.get(id) ?? []).flatMap(rawsBelow)];
  const keys = [...joins].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const key of keys) {
    const at = key.indexOf('~>');
    if (at <= 0) continue;
    const earlierId = key.slice(0, at);
    const laterId = key.slice(at + 2);
    const earlier = entries.get(earlierId);
    const later = entries.get(laterId);
    const ra = seriesOf.get(earlierId);
    const rb = seriesOf.get(laterId);
    const byHand = manual.has(key);
    if (!earlier || !later || !ra || !rb || ra === rb || rb.id !== laterId || (!byHand && !isAnilistTv(later))) continue;
    if (!ra.members.some((m) => m.id === earlierId)) continue;
    const via = byHand ? [] : reach(later, entries).get(earlierId);
    if (!via || (!byHand && via.length === 0)) continue;
    const pa = holding(ra, earlierId);
    const pb = holding(rb, laterId);
    if (!pa || !pb || up.has(pb.id)) continue;
    if (!node.has(pa.id)) node.set(pa.id, { part: pa, raw: ra });
    if (!node.has(pb.id)) node.set(pb.id, { part: pb, raw: rb });
    const groupRaws = new Set(rawsBelow(top(pa.id)));
    if (rawsBelow(pb.id).some((r) => groupRaws.has(r))) continue;
    up.set(pb.id, { from: pa.id, key, via });
    down.set(pa.id, [...(down.get(pa.id) ?? []), pb.id]);
  }

  const out = new Map<string, JoinedTitle>();
  const startOfPart = (id: string): number => {
    const link = up.get(id);
    return (link ? startOf(entries, laterIdOf(link.key)) : null) ?? Number.MAX_SAFE_INTEGER;
  };
  for (const id of node.keys()) {
    if (up.has(id) || !down.has(id)) continue;
    const parts: JoinedPart[] = [];
    const visit = (at: string): void => {
      const link = up.get(at);
      parts.push({ ...node.get(at)!, key: link?.key ?? null, via: link?.via ?? [] });
      const next = [...(down.get(at) ?? [])].sort((x, y) => startOfPart(x) - startOfPart(y) || x.localeCompare(y, undefined, { numeric: true }));
      for (const n of next) visit(n);
    };
    visit(id);
    const number = new Map<string, number>();
    let offset = 0;
    for (const { part } of parts) {
      let highest = 0;
      for (const m of part.series.members) {
        const place = part.series.number.get(m.id);
        if (place === undefined) continue;
        number.set(m.id, offset + place);
        highest = Math.max(highest, place);
      }
      offset += highest;
    }
    const series: Series = {
      id, provisional: parts.some((p) => p.part.series.provisional), members: parts.flatMap((p) => p.part.series.members), number,
    };
    const joined: JoinedTitle = { id, series, parts };
    for (const p of parts) out.set(p.part.id, joined);
  }
  return out;
}

/** A join key's later entry id. */
const laterIdOf = (key: string): string => key.slice(key.indexOf('~>') + 2);
