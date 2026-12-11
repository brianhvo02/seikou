// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The encodes catalogue: the NAS's encoded episodes, known by title and episode, grouped into shows. AniList titles are
 * grouped into seasons and films the way the disc catalogue groups AniList entries (it uses that catalogue's series and
 * story-link rules); a TMDB series by its season numbers, a TMDB film as one row, an own title by its seasons or as one
 * row. Pure: no network, no clock. Original code.
 */
import { anilistSeries, artIdOf, isAnilistTv, storyParent } from './catalogue';
import type { Series } from './catalogue';
import type { SeasonLabel } from './season-labels';
import { joinDisplayTitles } from './series-join';
import { displayTitles } from './series-split';
import type { DisplayTitle } from './series-split';
import type { Entry } from './sources';
import { nextInShow } from './encode-next';
import type { EncodeEpisode, EncodeSeason, EncodeShow } from '@seikou/nas/nas-api';
import { showIdOfTitle, titlePart } from '@seikou/nas/encode-title';
import type { EncodeTitle } from '@seikou/nas/encode-title';

/** What the catalogue needs of an indexed encode (the server's `EncodeEntry` has all of it). */
export interface EncodeEntryLike {
  readonly id: string;
  readonly title: EncodeTitle;
  /** The `TITLE_NAME` tag: the title's name when nothing else names it. */
  readonly titleName?: string | null;
  readonly episode: number;
  readonly episodeTitle: string | null;
  readonly durationMs: number;
}

export type { EncodeEpisode, EncodeSeason, EncodeShow } from '@seikou/nas/nas-api';

/** The built catalogue. */
export interface EncodeCatalogue {
  /** Shows by name. */
  readonly shows: readonly EncodeShow[];
  /** A show by id, or null. */
  show(id: string): EncodeShow | null;
  /** The source URLs of each poster, by the art id the shows carry. */
  readonly art: ReadonlyMap<string, { readonly small: string; readonly large: string }>;
}

/**
 * A title's name and poster (an art id the caller has registered for the art route) from what the NAS holds: TMDB
 * entries, the owner's own titles. `film` marks an own title that is a film. Null when nothing is known.
 */
export type EncodeNames = (title: EncodeTitle) => { readonly name: string; readonly poster: string | null; readonly film?: boolean } | null;

const anilistKey = (n: number): string => `anilist:${n}`;
const entryName = (en: Entry): string => en.names.english ?? en.names.romaji ?? en.names.native ?? en.id;
const numberOf = (id: string): number => Number(id.slice('anilist:'.length));
/** A show's id from its display title's id: `anilist:42` is `42`, `anilist:42~split` is `42~split`. */
const showIdOf = (titleId: string): string => titleId.slice('anilist:'.length);

/** When an entry started, as YYYYMMDD; the year when the day is unknown; last when unknown. */
function startOf(en: Entry, others: ReadonlyMap<string, Entry>): number {
  if (en.startDate != null) return en.startDate;
  for (const o of others.values()) for (const r of o.relations) if (r.id === en.id && r.startDate !== null) return r.startDate;
  return en.year !== null ? en.year * 10000 : Number.MAX_SAFE_INTEGER;
}

/**
 * Groups encodes into shows. AniList titles: a TV entry linked by PREQUEL/SEQUEL to others is a season of their series, in chain order,
 * and the show is the series' root entry; a film or OVA attaches to the series its story relations name and follows the
 * seasons, by start date; one that names none is a show of its own. An AniList id missing from `anilist` is a show
 * named `AniList <id>` until the metadata arrives. Other titles (`otherShows`): a TMDB series is the show `tv<id>` with
 * its seasons by number, a TMDB film the show `mv<id>` with one film row, an own title the show `own<hex>` with its
 * seasons by number and, for encodes with no season, one row (a film when `names` says so). Their names come from
 * `names`, else the encodes' `TITLE_NAME`, else `TMDB <id>` or `Own title`. Only titles with encodes are listed. With
 * `labels` (a series' season labels by member id) an AniList season row carries its label and is named `Season N` or
 * `Season N · Part M`; its `number` stays the chain place. With `split` (the title service's split links, `linkKey`s) a
 * series is grouped by display title as the disc catalogue groups it: each part is its own show, the part that keeps
 * the series id as before and every other as `<root number>~split`, its seasons named from its own places (`labels`
 * gets the part's series) while their numbers stay the chain places. Without it, or with no link of a series split,
 * the series is one show as before. With `joins` (the join keys, `<earlier id>~><later id>`) display titles of two raw
 * series joined across a film or special are one show with the earlier one's id, its seasons named by places counted
 * on through the join (`labels` gets the joined series), while each season's number stays its place in its own raw
 * series. `manual` are the keys among them the owner joined by hand, which need no film or special between.
 * @example ../examples/build-encode-catalogue.ts
 */
export function buildEncodeCatalogue(
  encodes: readonly EncodeEntryLike[], anilist: ReadonlyMap<number, Entry>, names: EncodeNames = () => null,
  labels?: (series: Series) => ReadonlyMap<string, SeasonLabel>, split?: ReadonlySet<string>, joins?: ReadonlySet<string>,
  manual?: ReadonlySet<string>,
): EncodeCatalogue {
  const byEntry = new Map<number, EncodeEntryLike[]>();
  const others: EncodeEntryLike[] = [];
  for (const e of encodes) {
    if (e.title.source === 'anilist') byEntry.set(e.title.anilistId, [...(byEntry.get(e.title.anilistId) ?? []), e]);
    else others.push(e);
  }
  const entries = new Map<string, Entry>();
  for (const [n, en] of anilist) entries.set(anilistKey(n), en);
  const seriesOf = anilistSeries(entries);

  const art = new Map<string, { small: string; large: string }>();
  const posterOf = (en: Entry | undefined): string | null => {
    if (!en?.poster) return null;
    const id = artIdOf(en.poster);
    art.set(id, { small: en.poster.small, large: en.poster.large });
    return id;
  };
  const episodesOf = (n: number): EncodeEpisode[] => episodeList(byEntry.get(n) ?? []);
  const anilistTitle = (n: number): EncodeTitle => ({ source: 'anilist', anilistId: n });

  // a build per display title (a series with no split link is its one part), found by its id; films attach to these
  // `rawOf`: the raw series of each member, whose places the season numbers keep
  interface Build { readonly series: Series | null; readonly rawOf: (memberId: string) => Series | undefined; readonly rows: Entry[] }
  const builds = new Map<string, Build>();
  const partsOf = (raw: Series): readonly DisplayTitle[] =>
    split && split.size > 0 ? displayTitles(raw, split, entries) : [{ id: raw.id, keepsSeriesId: true, series: raw }];
  const parts = new Map<string, readonly DisplayTitle[]>();
  for (const raw of seriesOf.values()) if (!parts.has(raw.id)) parts.set(raw.id, partsOf(raw));
  const joined = joinDisplayTitles(seriesOf, (raw) => parts.get(raw.id)!, joins ?? new Set(), entries, manual);
  for (const [rawId, of] of parts) {
    const raw = seriesOf.get(rawId)!;
    for (const part of of) {
      const join = joined.get(part.id);
      if (!join) builds.set(part.id, { series: part.series, rawOf: () => raw, rows: [] });
      else if (!builds.has(join.id)) {
        builds.set(join.id, { series: join.series, rawOf: (m) => join.parts.find((p) => p.part.series.members.some((x) => x.id === m))?.raw, rows: [] });
      }
    }
  }
  // each chain id's series as shown, for the story links of films: the display title holding it, else the one that
  // keeps the series id (for a chain id that isn't loaded), as joined
  const shownSeriesOf = new Map<string, Series>();
  for (const [id, raw] of seriesOf) {
    const of = parts.get(raw.id)!;
    const part = of.find((p) => p.series.members.some((m) => m.id === id)) ?? of[0]!;
    shownSeriesOf.set(id, joined.get(part.id)?.series ?? part.series);
  }
  const lone: Entry[] = [];
  const missing: number[] = [];
  for (const n of [...byEntry.keys()].sort((a, b) => a - b)) {
    const en = entries.get(anilistKey(n));
    if (!en) missing.push(n);
    else if (isAnilistTv(en) && seriesOf.has(en.id)) continue; // a season of its series
    else {
      const parent = storyParent(en, shownSeriesOf, builds, [...builds.values()]);
      if (parent) parent.rows.push(en);
      else lone.push(en);
    }
  }

  const rowSeason = (en: Entry): EncodeSeason => ({
    title: anilistTitle(numberOf(en.id)), anilistId: numberOf(en.id), name: entryName(en), kind: en.format === 'MOVIE' ? 'film' : 'other', number: null, label: null, episodes: episodesOf(numberOf(en.id)),
  });
  const shows: EncodeShow[] = [];
  for (const b of builds.values()) {
    const series = b.series!;
    const seasons: EncodeSeason[] = [];
    const labelsOfSeries = labels?.(series);
    series.members.forEach((m, i) => {
      const n = numberOf(m.id);
      if (!byEntry.has(n)) return;
      // the chain place in the raw series, and the place within the display title (the same for an unsplit series)
      const number = b.rawOf(m.id)?.number.get(m.id) ?? null;
      const place = series.number.get(m.id) ?? null;
      const label = labelsOfSeries?.get(m.id) ?? null;
      const shown = label ? (label.part === null ? `Season ${label.season}` : `Season ${label.season} · Part ${label.part}`) : place !== null ? `Season ${place}` : entryName(m);
      seasons.push({ title: anilistTitle(n), anilistId: n, name: shown, kind: 'season', number: number ?? (series.provisional ? null : i + 1), label, episodes: episodesOf(n) });
    });
    const rows = [...b.rows].sort((x, y) => startOf(x, entries) - startOf(y, entries) || numberOf(x.id) - numberOf(y.id));
    seasons.push(...rows.map(rowSeason));
    if (seasons.length === 0) continue;
    const head = series.members[0]!;
    shows.push({ id: showIdOf(series.id), name: entryName(head), poster: posterOf(series.members.find((m) => m.poster !== null)), seasons });
  }
  for (const en of lone) shows.push({ id: String(numberOf(en.id)), name: entryName(en), poster: posterOf(en), seasons: [rowSeason(en)] });
  for (const n of missing) {
    shows.push({ id: String(n), name: `AniList ${n}`, poster: null, seasons: [{ title: anilistTitle(n), anilistId: n, name: `AniList ${n}`, kind: 'season', number: 1, label: null, episodes: episodesOf(n) }] });
  }
  shows.push(...otherShows(others, names));
  shows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const byId = new Map(shows.map((s) => [s.id, s]));
  return { shows, show: (id) => byId.get(id) ?? null, art };
}

function episodeList(encodes: readonly EncodeEntryLike[]): EncodeEpisode[] {
  return encodes.map((e) => ({ episode: e.episode, id: e.id, title: e.episodeTitle, durationMs: e.durationMs })).sort((a, b) => a.episode - b.episode);
}

const seasonOf = (t: EncodeTitle): number | null => (t.source === 'tmdb-tv' || t.source === 'own' ? t.season : null);

/** The shows of TMDB and own titles, unsorted (see `buildEncodeCatalogue`). */
function otherShows(encodes: readonly EncodeEntryLike[], names: EncodeNames): EncodeShow[] {
  const byShow = new Map<string, EncodeEntryLike[]>();
  for (const e of encodes) {
    const id = showIdOfTitle(e.title);
    if (id === null) continue; // AniList: grouped by its chain
    byShow.set(id, [...(byShow.get(id) ?? []), e]);
  }
  const shows: EncodeShow[] = [];
  for (const [id, list] of byShow) {
    // rows by title part, seasons by number, then the row without a season
    const rows = new Map<string, EncodeEntryLike[]>();
    for (const e of list) rows.set(titlePart(e.title), [...(rows.get(titlePart(e.title)) ?? []), e]);
    const ordered = [...rows.values()].sort((a, b) => (seasonOf(a[0]!.title) ?? Number.MAX_SAFE_INTEGER) - (seasonOf(b[0]!.title) ?? Number.MAX_SAFE_INTEGER));
    const head = ordered[0]![0]!.title;
    const known = names(head);
    const tagged = ordered.flatMap((r) => [...r].sort((a, b) => a.episode - b.episode)).find((e) => e.titleName)?.titleName ?? null;
    const name = known?.name ?? tagged ?? (head.source === 'tmdb-tv' || head.source === 'tmdb-movie' ? `TMDB ${head.tmdbId}` : 'Own title');
    const seasons = ordered.map((row): EncodeSeason => {
      const title = row[0]!.title;
      const number = seasonOf(title);
      const kind = number !== null ? 'season' : title.source === 'tmdb-movie' || known?.film === true ? 'film' : 'other';
      return { title, anilistId: null, name: number !== null ? `Season ${number}` : name, kind, number, label: null, episodes: episodeList(row) };
    });
    shows.push({ id, name, poster: known?.poster ?? null, seasons });
  }
  return shows;
}

/** The encode that follows `encodeId` in the show holding it, by `nextInShow`'s rule; null for none. */
export function nextEncodeEpisode(catalogue: EncodeCatalogue, encodeId: string): string | null {
  const show = catalogue.shows.find((s) => s.seasons.some((x) => x.episodes.some((e) => e.id === encodeId)));
  return show ? (nextInShow(show, encodeId)?.id ?? null) : null;
}
