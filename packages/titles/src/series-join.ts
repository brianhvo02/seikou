// SPDX-License-Identifier: LGPL-3.0-or-later
import { isAnilistTv, tvPrequels } from './catalogue';
import type { Series } from './catalogue';
import type { TmdbSeasonIndex } from './season-labels';
import { laterStart, namesUnrelated, startOf, tmdbDifferent } from './series-split';
import type { Entry } from './sources';

/**
 * An owner's setting for one join link: the two raw series are one show whatever the signals say, or stay separate.
 * @internal
 */
export type SeriesJoinAs = 'same-show' | 'separate';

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
 * link, nor from a link whose own key is split. Links come in the order of `seriesOf`.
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
  for (const series of seriesOf.values()) {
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
 * The keys of the links that are joined: the owner's setting where there is one, else `autoJoin`. Settings for keys
 * that name no link in `signals` do nothing.
 * @internal
 */
export function joinedLinks(signals: readonly JoinSignals[], owner: ReadonlyMap<string, SeriesJoinAs>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of signals) {
    const key = joinKey(s.earlierId, s.laterId);
    const set = owner.get(key);
    if (set === 'same-show' || (set === undefined && autoJoin(s))) out.add(key);
  }
  return out;
}
