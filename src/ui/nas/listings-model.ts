// SPDX-License-Identifier: LGPL-3.0-or-later
import type { AnilistSeasons, DiscListing, DiscListings, SeasonDetail, SeasonPartLabel, TitleSummary } from '@seikou/nas/nas-api';
import { anilistEntryNumber } from './unsorted-model';
import { displayName, seasonLabel } from './title-model';

/** What of the disc a place holds: all of it, one playlist (a film), or a run of its episodes (1-based, inclusive). */
export type ListingWhat = { readonly kind: 'whole' } | { readonly kind: 'playlist'; readonly id: string } | { readonly kind: 'episodes'; readonly from: number; readonly to: number };

/**
 * One place a disc is listed in, as the owner's panel edits it: a title, its season (null for a film or a title with no
 * seasons) and the label shown for that season, what of the disc it holds, how many episodes the NAS finds on the disc
 * for that season (null when unknown or not yet asked), whether the NAS has answered that count, and whether it is the
 * disc's own filing.
 */
export interface ListingRow {
  readonly titleId: string;
  readonly titleName: string;
  readonly season: number | null;
  readonly seasonLabel: string | null;
  readonly what: ListingWhat;
  readonly found: number | null;
  /**
   * Whether `found` is the NAS's answer: false for a row added since, a listing whose title the NAS is still looking up,
   * or an own filing an older NAS gives no count for.
   */
  readonly counted: boolean;
  readonly own: boolean;
}

/** A season a place can name: the raw series id and season the NAS stores, and the label the library shows. */
export interface SeasonChoice {
  readonly titleId: string;
  readonly season: number;
  readonly label: string;
}

/** A playlist as the panel's list names it: its id, its length in hours and minutes, and its chapters. */
export function playlistLabel(p: DiscListings['playlists'][number]): string {
  const min = Math.round(p.durationS / 60);
  const length = min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
  return `${p.id} · ${length} · ${p.chapters} ${p.chapters === 1 ? 'chapter' : 'chapters'}`;
}

const whatOf = (l: DiscListing): ListingWhat =>
  l.episodes !== null ? { kind: 'episodes', from: l.episodes.from, to: l.episodes.to } : l.playlistId !== null ? { kind: 'playlist', id: l.playlistId } : { kind: 'whole' };

/**
 * The rows the panel opens with: the disc's own filing first (as the whole disc, or as the listing that names its
 * title and season and so narrows it), then every other listing in the NAS's order. A disc filed nowhere has no own
 * row. `current` is the title and season on screen (with the raw series the season belongs to), which names the own
 * filing where the NAS gives no name or label, the label only when that series and season are the own filing's.
 * A listed season of an AniList chain has no label until the panel asks for the chain; any other season's number is
 * its label.
 */
export function startRows(
  answer: DiscListings,
  current: { readonly id: string; readonly name: string; readonly season: number | null; readonly seasonLabel: string | null; readonly seriesId?: string },
): ListingRow[] {
  const { own } = answer;
  const narrowing = own === null ? undefined : answer.listings.find((l) => l.titleId === own.titleId && l.season === own.season);
  const rows: ListingRow[] = [];
  if (own !== null) {
    rows.push({
      titleId: own.titleId,
      titleName: own.titleName ?? (own.titleId === current.id ? current.name : own.titleId),
      season: own.season,
      seasonLabel: own.label ?? (own.season !== null && own.season === current.season && (current.seriesId ?? current.id) === own.titleId ? current.seasonLabel : null),
      what: narrowing ? whatOf(narrowing) : { kind: 'whole' },
      found: (narrowing !== undefined ? narrowing.found : own.found) ?? null,
      counted: (narrowing !== undefined ? narrowing.found : own.found) !== undefined,
      own: true,
    });
  }
  for (const l of answer.listings) {
    if (l === narrowing) continue;
    rows.push({
      titleId: l.titleId,
      titleName: l.titleName ?? l.titleId,
      season: l.season,
      seasonLabel: l.season === null || anilistEntryNumber(l.titleId) !== null ? null : `Season ${l.season}`,
      what: whatOf(l),
      found: l.found ?? null,
      counted: l.found !== undefined,
      own: false,
    });
  }
  return rows;
}

/** The listings the rows say, for `PUT … {listings}`: every row but an own filing left as the whole disc. */
export function toListings(rows: readonly ListingRow[]): DiscListing[] {
  return rows
    .filter((r) => !(r.own && r.what.kind === 'whole'))
    .map((r) => ({
      titleId: r.titleId,
      season: r.season,
      playlistId: r.what.kind === 'playlist' ? r.what.id : null,
      episodes: r.what.kind === 'episodes' ? { from: r.what.from, to: r.what.to } : null,
    }));
}

/** What keeps a row from being saved as it stands, in the owner's words; null when nothing does. */
export function rowProblem(row: ListingRow): string | null {
  if (row.what.kind !== 'episodes') return null;
  const { from, to } = row.what;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1) return 'Episodes are counted from 1.';
  if (from > to) return 'The first episode comes after the last.';
  if (row.found !== null && to > row.found) return `This season finds only ${row.found} episodes on this disc`;
  // a share the NAS can't count is shown nowhere: the season's guess finds none of the disc's episodes
  if (row.found === null && row.counted) return "The NAS can't tell this disc's episodes in this season.";
  return null;
}

/** Library titles whose names hold every word of `q`, once each, sorted by name. */
function matching(titles: readonly TitleSummary[], q: string, keep: (t: TitleSummary) => boolean): TitleSummary[] {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w !== '');
  const seen = new Set<string>();
  return titles
    .filter((t) => keep(t) && !seen.has(t.id) && (seen.add(t.id), true))
    .filter((t) => {
      const names = [t.names.display, t.names.english, t.names.romaji, t.names.native, ...t.names.synonyms].filter((n) => n != null).join('\n').toLowerCase();
      return words.every((w) => names.includes(w));
    })
    .sort((a, b) => displayName(a).localeCompare(displayName(b)));
}

/** The titles a film row can name: movies not yet in the rows, those whose names hold every word of `q` first by name. */
export function filmCandidates(titles: readonly TitleSummary[], rows: readonly { readonly titleId: string }[], q: string): TitleSummary[] {
  const taken = new Set(rows.map((r) => r.titleId));
  return matching(titles, q, (t) => t.kind === 'movie' && !taken.has(t.id));
}

/** What a search of the sources (AniList, TMDB) found, and the words it was made for. */
export interface Looked {
  readonly q: string;
  readonly titles: readonly TitleSummary[];
}

/**
 * The titles a place row can name: series, and movies not yet in the rows. The library's are those whose names hold
 * every word of `q`, by name; after them come the titles a search of the sources found for these same words, whatever
 * their names (a source matches on more than the names it sends back).
 */
export function placeCandidates(titles: readonly TitleSummary[], rows: readonly { readonly titleId: string }[], q: string, looked?: Looked): TitleSummary[] {
  const taken = new Set(rows.map((r) => r.titleId));
  const keep = (t: TitleSummary): boolean => t.kind === 'series' || (t.kind === 'movie' && !taken.has(t.id));
  const own = matching(titles, q, keep);
  if (!looked || looked.q.trim() !== q.trim()) return own;
  const seen = new Set(own.map((t) => t.id));
  return [...own, ...looked.titles.filter((t) => keep(t) && !seen.has(t.id) && (seen.add(t.id), true))];
}

/** A season and part as the library labels it: 'Season 2' or 'Season 2 · Part 1'. */
const partText = (l: SeasonPartLabel): string => (l.part !== null ? `Season ${l.season} · Part ${l.part}` : `Season ${l.season}`);

/** The seasons of a library title a place can name, from its detail: each numbered season, by its label. */
export function detailSeasonChoices(detail: { readonly seasons: readonly SeasonDetail[] }): SeasonChoice[] {
  return detail.seasons.flatMap((s) => (s.number === null ? [] : [{ titleId: s.seriesId, season: s.number, label: seasonLabel(s) }]));
}

/** The seasons of an AniList series a place can name, from its chain; a chain split into spin-offs names each one's title. */
export function chainSeasonChoices(a: AnilistSeasons): SeasonChoice[] {
  const split = new Set(a.seasons.map((s) => s.titleName)).size > 1;
  return a.seasons.map((s) => ({ titleId: a.titleId, season: s.place, label: `${split ? `${s.titleName} · ` : ''}${partText(s.label)}` }));
}

/** The label of a listed season `season` of an AniList chain, else null when the chain holds no such place. */
export function chainSeasonLabel(a: AnilistSeasons, season: number): string | null {
  return chainSeasonChoices(a).find((c) => c.season === season)?.label ?? null;
}
