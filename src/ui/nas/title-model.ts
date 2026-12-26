import type { DiscSlot, EpisodeRef, SeasonDetail, TitleDetail, TitleKind, TitleSummary } from '@seikou/nas/nas-api';
import { normalizeTitle, titleMatches } from '@seikou/nas/title-text';

/** The library's view of the NAS's titles: search, shelves and the labels the title screens show. Original code. */

const byName = (a: TitleSummary, b: TitleSummary): number => displayName(a).localeCompare(displayName(b), undefined, { numeric: true, sensitivity: 'base' });

/**
 * Every name a title is found by: the display name, English, romaji, native and synonyms, and for a music release its
 * title, concert name and artist names, as the cards show them.
 */
function searchNames(t: TitleSummary): string[] {
  const { display, english, romaji, native, synonyms } = t.names;
  const m = t.music;
  const music = m ? [m.title, m.concertName, m.artist.name, m.artist.otherName] : [];
  return [display, english, romaji, native, ...synonyms, ...music].filter((n): n is string => n !== null && n !== undefined && n !== '');
}

/**
 * The titles matching `query` on any name, best first: titles with a name that starts with the query, then those with
 * the query inside a name, each A–Z. A blank query matches nothing; the library shows its shelves then.
 */
export function searchTitles(titles: readonly TitleSummary[], query: string): TitleSummary[] {
  const q = normalizeTitle(query);
  const ranked: { t: TitleSummary; rank: number }[] = [];
  for (const t of titles) {
    const names = searchNames(t);
    if (!titleMatches(query, names)) continue;
    ranked.push({ t, rank: names.some((n) => normalizeTitle(n).startsWith(q)) ? 0 : 1 });
  }
  return ranked.sort((a, b) => a.rank - b.rank || byName(a.t, b.t)).map((r) => r.t);
}

/** One shelf's titles, A–Z by the displayed name. */
export function shelf(titles: readonly TitleSummary[], kind: TitleKind): TitleSummary[] {
  return titles.filter((t) => t.kind === kind).sort(byName);
}

/** Whether the library's own list holds titles of this kind: music has its shelf. */
export function isWatchable(kind: TitleKind): boolean {
  return kind === 'series' || kind === 'movie';
}

/** The library's own list: its series and movies together, by name. */
export function watchable(titles: readonly TitleSummary[]): TitleSummary[] {
  return titles.filter((t) => isWatchable(t.kind)).sort(byName);
}

/** What the library's own list is called, by what it holds. */
export function watchableLabel(series: number, movies: number): string {
  return series > 0 && movies > 0 ? 'Series and movies' : movies > 0 ? 'Movies' : 'Series';
}

/** The `n` titles added last, newest first. */
export function recentlyAdded(titles: readonly TitleSummary[], n = 9): TitleSummary[] {
  return [...titles].sort((a, b) => b.addedAt - a.addedAt || byName(a, b)).slice(0, n);
}

/** The name a title is shown by: the owner's display name, then a music release's title, then English, romaji, native. */
export function displayName(t: TitleSummary): string {
  const { display, english, romaji, native } = t.names;
  return display ?? (t.music?.title || null) ?? english ?? romaji ?? native ?? '';
}

/** The native name, shown under the displayed one when it differs. */
export function secondaryName(t: TitleSummary): string | null {
  const { native } = t.names;
  return native !== null && native !== displayName(t) ? native : null;
}

/** A poster placeholder's text: the first letters of the first two words (one character for a name without spaces). */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => /^[\p{L}\p{N}]/u.test(w));
  return words
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join('');
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** How many seasons, in words: '1 season', '5 seasons'. */
export function seasonCountText(n: number): string {
  return plural(n, 'season');
}

/** A season's row label: 'Season 3 · Part 2', 'Season 3', or the source's label when the season has no number. */
export function seasonLabel(s: SeasonDetail): string {
  if (s.seasonNumber === null) return s.label;
  return s.part !== null ? `Season ${s.seasonNumber} · Part ${s.part}` : `Season ${s.seasonNumber}`;
}

/**
 * The series screen's rows in groups: consecutive rows that share a season number and have parts form one group,
 * and every other row (a season without parts, a movie, an extra) is a group of its own.
 */
export function seasonGroups(seasons: readonly SeasonDetail[]): readonly { readonly seasonNumber: number | null; readonly rows: readonly SeasonDetail[] }[] {
  const groups: { seasonNumber: number | null; rows: SeasonDetail[] }[] = [];
  for (const s of seasons) {
    const last = groups[groups.length - 1];
    if (last && s.part !== null && s.seasonNumber !== null && last.seasonNumber === s.seasonNumber && last.rows[0]!.part !== null) last.rows.push(s);
    else groups.push({ seasonNumber: s.seasonNumber, rows: [s] });
  }
  return groups;
}

/** '12 episodes · 6 discs', or just the discs when the episodes aren't known. */
export function seasonCounts(s: SeasonDetail): string {
  const discs = plural(s.discs.length, 'disc');
  return s.episodes ? `${plural(s.episodes.length, 'episode')} · ${discs}` : discs;
}

/** The series screen's meta line: 'TV · 2016–2023 · 5 seasons, 1 movie'. */
export function titleMeta(d: TitleDetail): string {
  const kind = d.title.kind === 'series' ? 'TV' : d.title.kind === 'movie' ? 'Movie' : 'Music';
  const years = [d.title.year, ...d.related.map((r) => r.year)].filter((y): y is number => y !== null);
  const parts = [kind];
  if (years.length > 0) {
    const lo = Math.min(...years);
    const hi = Math.max(...years);
    parts.push(lo === hi ? String(lo) : `${lo}–${hi}`);
  }
  if (d.title.kind === 'series') {
    const counts = [seasonCountText(new Set(d.seasons.map((s) => s.seasonNumber).filter((n) => n !== null)).size)];
    const movies = d.related.filter((r) => r.kind === 'movie').length;
    if (movies > 0) counts.push(plural(movies, 'movie'));
    parts.push(counts.join(', '));
  }
  return parts.join(' · ');
}

/** What a related title is, under its name on the title's screen: 'Movie · 2023', or the kind alone without a year. */
export function relatedLine(r: Pick<TitleSummary, 'kind' | 'year'>): string {
  return [r.kind === 'movie' ? 'Movie' : r.kind === 'music' ? 'Music' : 'Series', r.year].filter((x) => x !== null).join(' · ');
}

/** The disc slot an episode plays from: the one holding its disc among its copies. */
export function episodeDisc(s: SeasonDetail, e: EpisodeRef): DiscSlot | null {
  return s.discs.find((d) => d.copies.some((c) => c.discId === e.discId)) ?? null;
}

/** An episode's length, '24 min'; null when it isn't known. */
export function runtimeText(e: EpisodeRef): string | null {
  return e.runtimeMin !== null && e.runtimeMin > 0 ? `${e.runtimeMin} min` : null;
}

/** An episode row's detail: '24 min · Disc 1', leaving out what isn't known. */
export function episodeMeta(s: SeasonDetail, e: EpisodeRef): string {
  return [runtimeText(e), episodeDisc(s, e)?.label].filter((p) => p !== null && p !== undefined).join(' · ');
}

/**
 * The first and last episode numbers a disc holds: the NAS's (`DiscSlot.episodes`), else read from the season's
 * episode list; null when neither says.
 */
export function discEpisodes(s: SeasonDetail, d: DiscSlot): { readonly first: number; readonly last: number } | null {
  const ids = new Set(d.copies.map((c) => c.discId));
  const numbers = (s.episodes ?? []).filter((e) => ids.has(e.discId)).map((e) => e.number);
  return d.episodes ?? (numbers.length > 0 ? { first: Math.min(...numbers), last: Math.max(...numbers) } : null);
}

/** A disc card's title: 'Disc 1 · Episodes 1–3', 'Disc 4 · Episode 10', or the label alone (`discEpisodes`). */
export function discHeading(s: SeasonDetail, d: DiscSlot): string {
  const range = discEpisodes(s, d);
  if (range === null) return d.label;
  return `${d.label} · ${range.first === range.last ? `Episode ${range.first}` : `Episodes ${range.first}–${range.last}`}`;
}

/** A disc's copies: '2 copies', or null for one. */
export function copiesLabel(d: DiscSlot): string | null {
  return d.copies.length > 1 ? plural(d.copies.length, 'copy', 'copies') : null;
}

/**
 * What an empty library says: to an owner, how far the matching run is, from `admin/metadata/status`; to a
 * guest, who sees the library only once the gate is open, that it is being prepared.
 */
export function emptyLibraryText(owner: boolean, status: { readonly running: boolean; readonly groupsDone: number; readonly groupsTotal: number } | null): string {
  if (!owner) return 'The library is being prepared';
  if (status?.running && status.groupsTotal > 0) return `Matching your library… ${status.groupsDone} of ${status.groupsTotal} folders`;
  return 'No titles yet. The NAS files discs under titles after each scan.';
}
