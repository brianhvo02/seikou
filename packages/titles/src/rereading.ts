// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Re-reading discs: an owner's choice filed under a number whose meaning has changed (a plain season across a join, a
 * place number from before seasons had parts, a box filed under one part of a split season) is shown where it
 * belongs, never rewritten. Pure: the catalogue hands it the seasons and the discs. Original code.
 */
import type { DiscEvidence } from './disc-evidence';
import { discEpisodeCount } from './episodes';
import type { SeasonLabel } from './season-labels';

/**
 * Why a disc is shown somewhere other than where it was filed.
 * @internal
 */
export type RereadReason = 'plain-season' | 'parts-changed' | 'box-spans-parts';

/**
 * A place in raw terms: a raw AniList series id and a season number in that series' own chain.
 * @internal
 */
export interface RawPlace {
  readonly seriesId: string;
  readonly place: number;
}

/**
 * One disc's re-reading: where its choice filed it, where it is shown (or suggested), and why. A suggestion
 * (`automatic: false`) moves nothing; its target is what the owner's "Move it" saves.
 * @internal
 */
export interface Rereading {
  readonly discId: string;
  readonly filed: RawPlace;
  /**
   * Where the disc is shown (automatic) or suggested. Null only for a suggestion whose rule found the shape but no one
   * place to suggest: the disc stays where it was filed, and "Keep as filed" is the only action.
   */
  readonly target: RawPlace | null;
  readonly reason: RereadReason;
  readonly automatic: boolean;
  /**
   * For a suggestion with no target, the season it means, as the title that shows it numbers its seasons (the season
   * every candidate part belongs to); null otherwise.
   */
  readonly suggestedSeason: number | null;
}

/**
 * A member season as a numbering reads it.
 * @internal
 */
export interface ReadSeason extends RawPlace {
  /** The title that shows it. */
  readonly title: string;
  /** Whether that title is joined from several raw series. */
  readonly joined: boolean;
  /** Its label in the numbering asked for. */
  readonly label: SeasonLabel;
  readonly episodes: number | null;
  readonly runtimeMin: number | null;
}

/**
 * A disc as the re-reading sees it.
 * @internal
 */
export interface ReadDisc {
  readonly discId: string;
  /** Copies of one disc share it, and count once. */
  readonly slot: string;
  readonly disc: number | null;
  /** The disc's folder, which orders discs with the same number. */
  readonly folder: string;
  readonly playlists: DiscEvidence['playlists'];
  /** The owner's `title` choice, when it names an AniList series and a season, in raw terms; else null. */
  readonly choice: RawPlace | null;
  /** The owner marked it "Keep as filed". */
  readonly keep: boolean;
  /** The member season it is shown in today as a disc (not an extra), else null. */
  readonly shownAt: RawPlace | null;
  /** The plain season (one no member has) it is shown in today, as a disc or an extra, else null. */
  readonly plainAt: RawPlace | null;
  /** The edition it belongs to: discs are grouped, counted and split only with discs of the same edition. */
  readonly edition?: string;
  /** The owner listed the disc in more than one place, so where its episodes go is said: rule 3 leaves it out. */
  readonly shared?: true;
}

/**
 * The seasons the rules read. `plain` asks for the numbering of a title or series that still holds a plain season,
 * which is labelled by place.
 * @internal
 */
export interface RereadModel {
  /**
   * A title's seasons in its own numbering (joined titles numbered through): as shown (`shifted`, counted from the
   * show's season its first one is where `seasonLabels` shifts it), or counted from 1, the numbering the owner's plain
   * season numbers were filed in before any shift existed.
   */
  titleSeasons(title: string, plain: boolean, shifted: boolean): readonly ReadSeason[];
  /**
   * A raw series' seasons in its own numbering: counted from the show's season its first one is (`seasonLabels`'
   * shift) when the series is neither split nor a join's later end, as its title counts them; for a join's later end,
   * as its joined title numbers them (the frame the title shows).
   */
  seriesSeasons(seriesId: string, plain: boolean): readonly ReadSeason[];
  /** The title a raw series' plain seasons are shown in, and whether it is joined; null for an unknown series. */
  plainTitle(seriesId: string): { readonly title: string; readonly joined: boolean } | null;
}

const samePlace = (a: RawPlace, b: RawPlace): boolean => a.seriesId === b.seriesId && a.place === b.place;
const placeKey = (p: RawPlace): string => `${p.seriesId}#${p.place}`;
const naturalOrder = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });

/**
 * How discs in order split into consecutive runs matching `sizes` (episode counts per part, in part order): each
 * disc's part index, or null when no split or more than one works.
 * @internal
 */
export function splitParts(counts: readonly number[], sizes: readonly number[]): number[] | null {
  const found: number[][] = [];
  const go = (i: number, j: number, out: number[]): void => {
    if (found.length > 1) return;
    if (j === sizes.length) {
      if (i === counts.length) found.push(out);
      return;
    }
    let sum = 0;
    for (let k = i; ; k++) {
      if (sum === sizes[j]) go(k, j + 1, [...out, ...Array<number>(k - i).fill(j)]);
      if (k === counts.length || sum > sizes[j]!) break;
      sum += counts[k]!;
    }
  };
  if (counts.length > 0) go(0, 0, []);
  return found.length === 1 ? found[0]! : null;
}

/** Discs in disc-slot order: disc number, then folder; one disc per slot. */
function slotsOf(discs: readonly ReadDisc[]): ReadDisc[][] {
  const bySlot = new Map<string, ReadDisc[]>();
  for (const d of discs) bySlot.set(d.slot, [...(bySlot.get(d.slot) ?? []), d]);
  return [...bySlot.values()]
    .map((ds) => [...ds].sort((a, b) => naturalOrder(a.folder, b.folder)))
    .sort((a, b) => (a[0]!.disc ?? Infinity) - (b[0]!.disc ?? Infinity) || naturalOrder(a[0]!.folder, b[0]!.folder));
}

/** Each slot's episode count (its first copy's), or null when any is unknown. */
function counts(slots: readonly (readonly ReadDisc[])[], runtimeMin: number | null): number[] | null {
  if (runtimeMin === null) return null;
  const out: number[] = [];
  for (const s of slots) {
    const n = discEpisodeCount(s[0]!.playlists, runtimeMin);
    if (n === null) return null;
    out.push(n);
  }
  return out;
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/** A season's parts in part order, when every one has a known episode count. */
function partSizes(parts: readonly ReadSeason[]): number[] | null {
  const sizes = parts.map((p) => p.episodes);
  return sizes.every((n): n is number => n !== null) ? sizes : null;
}

/**
 * Splits a group of discs across a season's parts (rule 3's sums): each slot's part, or null when an episode count
 * is unknown or no single split works.
 */
function partsFor(slots: readonly (readonly ReadDisc[])[], parts: readonly ReadSeason[], runtimeMin: number | null): ReadSeason[] | null {
  const sizes = partSizes(parts);
  const c = counts(slots, runtimeMin);
  if (sizes === null || c === null) return null;
  const at = splitParts(c, sizes);
  return at === null ? null : at.map((j) => parts[j]!);
}

/**
 * Where each owner choice is shown, by the three rules: a plain season across a join is read in the joined
 * numbering; a place number whose meaning season parts changed is read as the season it was meant to be when the
 * discs filed there fit it and not the place; a box filed under one part of a split season is split across the parts
 * at the one point the episode counts allow. A disc moves (`automatic`) only when its rule leaves exactly one target;
 * a choice whose shape is found but whose evidence can't decide is a suggestion. Only `title` choices not kept as
 * filed are re-read; kept discs and matched ones count in the sums but stay. Discs of different editions are grouped,
 * counted and split apart, each edition on its own.
 * @internal
 */
export function rereadDiscs(discs: readonly ReadDisc[], model: RereadModel): Rereading[] {
  const out = new Map<string, Rereading>();
  const movable = (d: ReadDisc): boolean => d.choice !== null && !d.keep;
  const add = (d: ReadDisc, target: RawPlace | null, reason: RereadReason, automatic: boolean, meant: number | null = null): void => {
    if (!movable(d) || out.has(d.discId) || (target !== null && samePlace(d.choice!, target))) return;
    out.set(d.discId, {
      discId: d.discId, filed: d.choice!, target: target === null ? null : { seriesId: target.seriesId, place: target.place }, reason,
      automatic: automatic && target !== null, suggestedSeason: target === null ? meant : null,
    });
  };

  /** A raw place's key within a disc's edition, so the rules read each edition's discs on their own. */
  const inEdition = (d: ReadDisc, p: RawPlace): string => `${placeKey(p)}\n${d.edition ?? ''}`;
  // groups of choices by the raw place they name
  const groups = new Map<string, ReadDisc[]>();
  for (const d of discs) if (d.choice !== null) groups.set(inEdition(d, d.choice), [...(groups.get(inEdition(d, d.choice)) ?? []), d]);

  // rule 1: a plain season of a joined title, read in the joined numbering
  for (const group of groups.values()) {
    const plain = group.filter((d) => d.plainAt !== null && d.shownAt === null);
    if (plain.length === 0) continue;
    const { seriesId, place: n } = group[0]!.choice!;
    const home = model.plainTitle(seriesId);
    if (!home?.joined) continue;
    // a plain number was filed against the numbering counted from 1, never the shifted one
    const cands = model.titleSeasons(home.title, false, false).filter((s) => s.label.season === n);
    if (cands.length === 1 && cands[0]!.label.part === null) {
      for (const d of plain) add(d, cands[0]!, 'plain-season', true);
    } else if (cands.length > 1 && cands.every((s) => s.label.part !== null)) {
      const parts = [...cands].sort((a, b) => a.label.part! - b.label.part!);
      const slots = slotsOf(plain);
      const split = partsFor(slots, parts, parts[0]!.runtimeMin);
      if (split) slots.forEach((s, i) => s.forEach((d) => add(d, split[i]!, 'plain-season', true)));
      else {
        // no one split: discs that only Part 1 could hold (more episodes than any other part, no more than Part 1's: a
        // box missing a volume) suggest Part 1, else the season, as the title shows it; a plain row is never "already
        // in" that season, so it is always listed
        const c = counts(slots, parts[0]!.runtimeMin);
        const first = parts[0]!;
        const total = c === null ? null : sum(c);
        const fitsFirst = total !== null && first.episodes !== null && total <= first.episodes &&
          parts.slice(1).every((x) => x.episodes !== null && total > x.episodes);
        const meant = model.titleSeasons(home.title, false, true).find((x) => samePlace(x, first))?.label.season ?? n;
        for (const d of plain) add(d, fitsFirst ? first : null, 'plain-season', false, meant);
      }
    }
  }

  // what still holds a plain season is labelled by place, so its numbering has no parts
  const plainSeries = new Set<string>();
  const plainTitles = new Set<string>();
  for (const d of discs) {
    if (d.plainAt === null || out.has(d.discId)) continue;
    plainSeries.add(d.plainAt.seriesId);
    const home = model.plainTitle(d.plainAt.seriesId);
    if (home) plainTitles.add(home.title);
  }

  // rule 2, then a joined reading that collides with a stored number
  for (const group of groups.values()) {
    const shown = group.filter((d) => d.shownAt !== null && samePlace(d.shownAt, d.choice!));
    if (shown.length === 0) continue;
    const { seriesId, place: p } = group[0]!.choice!;
    const slots = slotsOf(shown);
    if (partsChanged(seriesId, p, slots)) continue;
    collision(seriesId, p, slots);
  }

  /** A season's number as the title that shows it numbers its seasons. */
  function shownSeason(s: ReadSeason): number {
    return model.titleSeasons(s.title, plainTitles.has(s.title), true).find((x) => samePlace(x, s))?.label.season ?? s.label.season;
  }

  /**
   * Rule 2; true when it found the shape. Place p is read as the show's Season p in the raw series' own labels, which
   * a series that begins after the show's Season 1 counts from the show's season (a shifted series). A choice at the
   * first part of the season p names is the box case, left to rule 3; one at a later part of it (only possible in a
   * shifted series) is read here. A reading in a shifted series leans on the mapping list as well as the labels, so it
   * is only ever suggested, and only when the counts are known and place p's own season can't take the discs (they
   * fit place p, or rule 3 splits them across its parts).
   */
  function partsChanged(seriesId: string, p: number, slots: readonly (readonly ReadDisc[])[]): boolean {
    const own = model.seriesSeasons(seriesId, plainSeries.has(seriesId));
    const at = own.find((s) => s.place === p);
    // unshifted, a label season is at most its place, and equals it only while every earlier member starts a season
    // of its own, so a member labelled {p, k} at place p has k = 1: only a shifted series reaches a later part here
    if (!at || at.label.part === null || (at.label.season === p && at.label.part === 1)) return false;
    const cands = own.filter((s) => s.label.season === p).sort((a, b) => (a.label.part ?? 0) - (b.label.part ?? 0));
    if (cands.length === 0) return false;
    const c = counts(slots, cands[0]!.runtimeMin ?? at.runtimeMin);
    const total = c === null ? null : sum(c);
    const fitsHere = total !== null && at.episodes === total;
    // a labelled chain (and only one has parts) starts at Season 1 unless it is shifted
    const shifted = Math.min(...own.map((s) => s.label.season)) > 1;
    if (shifted) {
      if (total === null || fitsHere) return false;
      const home = own.filter((s) => s.label.season === at.label.season).sort((a, b) => a.label.part! - b.label.part!);
      if (partsFor(slots, home, at.runtimeMin) !== null) return false;
    }
    const meant = shownSeason(cands[0]!);
    // the other places p could mean; place p itself is one of them when it is a later part of that season
    const others = cands.filter((s) => !samePlace(s, at));
    // with place p's count unknown, "doesn't fit place p" can't be decided: a fit is only suggested
    const sure = !shifted && at.episodes !== null;
    const all = (target: RawPlace | null, automatic: boolean): void => {
      // a season with no one part to name, when it is the season the disc is shown in already, says nothing
      if (target === null && meant === shownSeason(at)) return;
      for (const s of slots) for (const d of s) add(d, target, 'parts-changed', automatic, meant);
    };
    if (cands.length === 1) {
      const target = cands[0]!;
      if (total === null || target.episodes === null) all(target, false);
      else if (total === target.episodes) all(fitsHere ? null : target, sure);
      return true;
    }
    if (!cands.every((s) => s.label.part !== null)) return true;
    if (total === null) {
      all(null, false);
      return true;
    }
    const one = others.filter((s) => s.episodes === total);
    const sizes = partSizes(cands);
    const whole = sizes !== null && sum(sizes) === total;
    if (fitsHere) {
      if (one.length > 0 || whole) all(null, false);
    } else if (one.length === 1) {
      all(one[0]!, sure);
    } else if (one.length > 1) {
      all(null, false);
    } else if (whole) {
      const split = partsFor(slots, cands, cands[0]!.runtimeMin ?? at.runtimeMin);
      if (split) slots.forEach((s, i) => s.forEach((d) => add(d, split[i]!, 'parts-changed', sure)));
      else all(null, false);
    }
    return true;
  }

  /** A stored number a member has, which the joined numbering reads as another season: only ever a suggestion. */
  function collision(seriesId: string, n: number, slots: readonly (readonly ReadDisc[])[]): void {
    const stored = model.seriesSeasons(seriesId, false).find((s) => s.place === n);
    if (!stored?.joined) return;
    const cands = model.titleSeasons(stored.title, plainTitles.has(stored.title), false).filter((s) => s.label.season === n);
    if (cands.length !== 1 || cands[0]!.label.part !== null || samePlace(cands[0]!, stored)) return;
    const target = cands[0]!;
    const c = counts(slots, target.runtimeMin);
    if (c === null || target.episodes === null) return;
    const total = sum(c);
    if (total === target.episodes && total !== stored.episodes) for (const s of slots) for (const d of s) add(d, target, 'plain-season', false);
  }

  // rule 3: a box filed under one part of a split season
  const byShown = new Map<string, ReadDisc[]>();
  for (const d of discs) if (d.shownAt !== null && !d.shared && !out.has(d.discId)) byShown.set(inEdition(d, d.shownAt), [...(byShown.get(inEdition(d, d.shownAt)) ?? []), d]);
  for (const shown of byShown.values()) {
    if (!shown.some(movable)) continue;
    const at = shown[0]!.shownAt!;
    const home = model.seriesSeasons(at.seriesId, false).find((s) => s.place === at.place);
    if (!home) continue;
    const numbering = model.titleSeasons(home.title, plainTitles.has(home.title), true);
    const here = numbering.find((s) => samePlace(s, at));
    if (!here || here.label.part === null) continue;
    const parts = numbering.filter((s) => s.label.season === here.label.season).sort((a, b) => a.label.part! - b.label.part!);
    const slots = slotsOf(shown);
    const split = partsFor(slots, parts, here.runtimeMin);
    if (!split) continue;
    slots.forEach((s, i) => {
      if (!samePlace(split[i]!, at)) s.forEach((d) => add(d, split[i]!, 'box-spans-parts', true));
    });
  }

  return discs.flatMap((d) => out.get(d.discId) ?? []);
}
