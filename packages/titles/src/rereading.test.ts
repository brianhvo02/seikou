import { describe, expect, it } from 'vitest';
import type { OwnerChoice } from '@seikou/nas/nas-api';
import { buildCatalogue } from './catalogue';
import type { Catalogue } from './catalogue';
import type { DiscEvidence } from './disc-evidence';
import type { DiscMatch } from './match';
import type { OwnerSnapshot } from './owner-store';
import { splitParts } from './rereading';
import type { TmdbSeasonIndex } from './season-labels';
import { joinKey } from './series-join';
import { linkKey } from './series-split';
import type { Entry, EntryNames } from './sources';

// Every title and path here is made up.

function entry(id: string, names: Partial<EntryNames>, more: Partial<Entry> = {}): Entry {
  return {
    source: 'anilist', id, kind: 'series', format: 'TV',
    names: { english: null, romaji: null, native: null, synonyms: [], ...names },
    animation: true, year: null, episodes: null, runtimeMin: null, seasons: [], relations: [], poster: null, banner: null,
    ...more,
  };
}

type Playlist = DiscEvidence['playlists'][number];
const pl = (id: string, minutes: number, clips: readonly string[]): Playlist => ({ id, durationS: minutes * 60, chapters: 6, clips });
/** `n` 24-minute episodes. */
const episodes = (n: number): Playlist[] => Array.from({ length: n }, (_, i) => pl(`0000${i + 1}`, 24, [`0000${i + 1}`]));
/** A disc whose one playlist may or may not be an episode. */
const UNSURE = [pl('00001', 16, ['00001'])];

const id = (path: string): string => `id:${path}`;
const ev = (path: string, playlists: Playlist[] = []): DiscEvidence =>
  ({ discId: id(path), path, fingerprint: null, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [], playlists, dynamicRange: null, languages: null });
const filed = (path: string, entryId: string, season: number | null, disc: number | null): DiscMatch =>
  ({ discId: id(path), status: 'filed', entryId, season, disc, bonus: false, via: ['folder'] });

function owner(choices: Record<string, OwnerChoice> = {}, keep: readonly string[] = []): OwnerSnapshot {
  return {
    choices: new Map(Object.entries(choices)), ownTitles: [], displayNames: new Map(), gate: null, seasonLinks: new Map(), seriesLinks: new Map(),
    seriesJoins: new Map(), keepAsFiled: new Set(keep), editions: { moves: new Map(), names: new Map(), merged: new Map(), preferred: new Map() },
  };
}
const title = (titleId: string, season: number, disc: number | null = null): OwnerChoice => ({ kind: 'title', titleId, season, disc });

function build(input: { entries: Entry[]; evidence: DiscEvidence[]; matches?: DiscMatch[]; owner?: OwnerSnapshot; tmdb?: TmdbSeasonIndex; joins?: string[]; splits?: string[]; separate?: string[] }): Catalogue {
  return buildCatalogue({
    matches: input.matches ?? [], entries: new Map(input.entries.map((en) => [en.id, en])), evidence: input.evidence, owner: input.owner ?? owner(),
    discdb: { lookup: () => null }, addedAt: new Map(), firstSeen: () => 0, downloadRoots: new Set(), music: new Map(), folderCovers: new Map(),
    tmdbSeasons: input.tmdb ?? null, splitLinks: new Set(input.splits ?? []), joinLinks: new Set(input.joins ?? []), separateShows: new Set(input.separate ?? []),
  });
}

/** Where each disc is shown: title id, season id, disc number and the slot's re-reading mark. */
function where(cat: Catalogue, discId: string): unknown[] {
  return cat.titles.flatMap((t) => cat.detail(t.id)!.seasons.flatMap((s) => s.discs
    .filter((d) => d.copies.some((c) => c.discId === discId)).map((d) => [t.id, s.id, d.number, d.rereadReason])));
}

// Willow Gate (TV) → Willow Gate: The Movie → Willow Gate Season 2 (TV), joined across the film.
const A = 'anilist:800';
const MOVIE = 'anilist:801';
const B = 'anilist:802';
const B3 = 'anilist:804';
const WA = entry(A, { english: 'Willow Gate' }, {
  year: 2016, startDate: 20160401, episodes: 3, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: MOVIE, format: 'MOVIE', startDate: 20180301 }],
});
const WM = entry(MOVIE, { english: 'Willow Gate: The Movie' }, {
  kind: 'movie', format: 'MOVIE', year: 2018, startDate: 20180301,
  relations: [{ type: 'PREQUEL', id: A, format: 'TV', startDate: 20160401 }, { type: 'SEQUEL', id: B, format: 'TV', startDate: 20200401 }],
});
const WB = entry(B, { english: 'Willow Gate Season 2' }, {
  year: 2020, startDate: 20200401, episodes: 3, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: MOVIE, format: 'MOVIE', startDate: 20180301 }],
});
/** B followed by a third season of its own, so B's raw series has a place 2. */
const WB_MORE = { ...WB, relations: [...WB.relations, { type: 'SEQUEL', id: B3, format: 'TV', startDate: 20220401 }] };
const WB3 = entry(B3, { english: 'Willow Gate Season 3' }, {
  year: 2022, startDate: 20220401, episodes: 12, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: B, format: 'TV', startDate: 20200401 }],
});
const willowIndex: TmdbSeasonIndex = {
  get: (x) => ({ [A]: { tv: 40, season: 1 }, [B]: { tv: 40, season: 2 }, [B3]: { tv: 40, season: 3 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
};
const JOIN = joinKey(A, B);

// Kiln Road: a first season in two cours (R1, R2), then Season 2 (R3).
const R1 = 'anilist:900';
const R2 = 'anilist:901';
const R3 = 'anilist:902';
const rel = (type: 'PREQUEL' | 'SEQUEL', to: string) => ({ type, id: to, format: 'TV', startDate: null });
const kiln = (r3Episodes = 8): Entry[] => [
  entry(R1, { english: 'Kiln Road' }, { year: 2010, episodes: 6, runtimeMin: 24, relations: [rel('SEQUEL', R2)] }),
  entry(R2, { english: 'Kiln Road Part 2' }, { year: 2011, episodes: 6, runtimeMin: 24, relations: [rel('PREQUEL', R1), rel('SEQUEL', R3)] }),
  entry(R3, { english: 'Kiln Road Season 2' }, { year: 2013, episodes: r3Episodes, runtimeMin: 24, relations: [rel('PREQUEL', R2)] }),
];
const kilnIndex: TmdbSeasonIndex = {
  get: (x) => ({ [R1]: { tv: 50, season: 1 }, [R2]: { tv: 50, season: 1 }, [R3]: { tv: 50, season: 2 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
};

// Harbor Light: Season 1 (H1), a film, then the show's Season 2 in two cours (Y1, Y2) and Season 3 (Y3). Y1's prequel
// is the film, so Y1 starts a raw series of its own, not joined, that counts its seasons from 1 while TMDB and the
// owner number them from 2.
const H1 = 'anilist:700';
const HFILM = 'anilist:701';
const Y1 = 'anilist:702';
const Y2 = 'anilist:703';
const Y3 = 'anilist:704';
const harbor = (): Entry[] => [
  entry(H1, { english: 'Harbor Light' }, { year: 2015, episodes: 12, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: HFILM, format: 'MOVIE', startDate: 20170101 }] }),
  entry(HFILM, { english: 'Harbor Light: The Movie' }, {
    kind: 'movie', format: 'MOVIE', year: 2017, relations: [rel('PREQUEL', H1), { type: 'SEQUEL', id: Y1, format: 'TV', startDate: 20190101 }],
  }),
  entry(Y1, { english: 'Harbor Light Season 2' }, {
    year: 2019, episodes: 13, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: HFILM, format: 'MOVIE', startDate: 20170101 }, rel('SEQUEL', Y2)],
  }),
  entry(Y2, { english: 'Harbor Light Season 2 Part 2' }, { year: 2019, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', Y1), rel('SEQUEL', Y3)] }),
  entry(Y3, { english: 'Harbor Light Season 3' }, { year: 2021, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', Y2)] }),
];
const harborIndex: TmdbSeasonIndex = {
  get: (x) => ({ [H1]: { tv: 60, season: 1 }, [Y1]: { tv: 60, season: 2 }, [Y2]: { tv: 60, season: 2 }, [Y3]: { tv: 60, season: 3 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
};
/** The two "2nd Season" volumes, filed before seasons had parts as Season 2 of Y1's title, with their episodes. */
const harborVols = (perDisc: readonly Playlist[][]): { discs: DiscEvidence[]; owner: OwnerSnapshot } => {
  const discs = perDisc.map((p, i) => ev(`media5/Harbor/Harbor Light 2nd Season Vol.${i + 1}`, p));
  return { discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(Y1, 2, i + 1)]))) };
};

describe('re-reading discs', () => {
  it('plain season across a join', () => {
    const disc = ev('media5/Willow/S2 Disc 1', episodes(3));
    const cat = build({ entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }), tmdb: willowIndex, joins: [JOIN] });
    expect(cat.rereadings).toEqual([
      { discId: disc.discId, filed: { seriesId: B, place: 2 }, target: { seriesId: B, place: 1 }, reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate Season 2', automatic: true, suggestedSeason: null },
    ]);
    expect(where(cat, disc.discId)).toEqual([[A, `${B}#season`, 1, 'Filed as Season 2 of Willow Gate Season 2']]);
    // not joined, the plain season stays
    const apart = build({ entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }), tmdb: willowIndex });
    expect(apart.rereadings).toEqual([]);
    expect(where(apart, disc.discId)).toEqual([[B, `${B}#s2`, 1, null]]);
  });

  it('a plain season across a join is read in the numbering counted from 1, even when the joined title is shifted', () => {
    // TMDB puts A on Season 2 and B on Season 3, so the joined title shows them as Season 2 and 3
    const shifted: TmdbSeasonIndex = { get: (x) => ({ [A]: { tv: 40, season: 2 }, [B]: { tv: 40, season: 3 } } as Record<string, { tv: number; season: number }>)[x] ?? null };
    const disc = ev('media5/Willow/S Disc 1', episodes(3));
    const filedAs = (n: number) => build({ entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: title(B, n, 1) }), tmdb: shifted, joins: [JOIN] });
    // Season 2, filed before any shift, is B: moved there as without the shift
    const two = filedAs(2);
    expect(two.rereadings).toEqual([
      { discId: disc.discId, filed: { seriesId: B, place: 2 }, target: { seriesId: B, place: 1 }, reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate Season 2', automatic: true, suggestedSeason: null },
    ]);
    expect(two.detail(A)!.seasons.map((x) => [x.id, x.number, x.seasonNumber])).toEqual([[`${B}#season`, 1, 3]]);
    // Season 3 names no season in that numbering: it stays a plain season
    const three = filedAs(3);
    expect(three.rereadings).toEqual([]);
    expect(three.detail(A)!.seasons.map((x) => x.id)).toEqual([`${B}#s3`]);
  });

  it('a number that collides is suggested, not moved', () => {
    const disc = ev('media5/Willow/S2 Box', episodes(3));
    const cat = build({ entries: [WA, WM, WB_MORE, WB3], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }), tmdb: willowIndex, joins: [JOIN] });
    expect(cat.rereadings).toEqual([
      { discId: disc.discId, filed: { seriesId: B, place: 2 }, target: { seriesId: B, place: 1 }, reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate Season 2', automatic: false, suggestedSeason: null },
    ]);
    expect(where(cat, disc.discId)).toEqual([[A, `${B3}#season`, 1, null]]);
    // episodes that fit the stored season: nothing to suggest
    const fits = ev('media5/Willow/S3 Box', episodes(12));
    expect(build({ entries: [WA, WM, WB_MORE, WB3], evidence: [fits], owner: owner({ [fits.discId]: title(B, 2, 1) }), tmdb: willowIndex, joins: [JOIN] }).rereadings).toEqual([]);
  });

  it('parts-changed moves a group that fits', () => {
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const cat = build({ entries: kiln(), evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: { seriesId: R1, place: 3 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: true, suggestedSeason: null })));
    expect(discs.map((d) => where(cat, d.discId))).toEqual(discs.map((_, i) => [[R1, `${R3}#season`, i + 1, 'Filed as Season 2 before seasons had parts']]));
  });

  it('parts-changed with unknown episodes is a suggestion', () => {
    const discs = [1, 2].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, n === 1 ? episodes(2) : UNSURE));
    const cat = build({ entries: kiln(), evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: { seriesId: R1, place: 3 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: null })));
    expect(where(cat, discs[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
  });

  it('parts-changed with place p\'s count unknown is a suggestion', () => {
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: null } : en));
    const cat = build({ entries, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: { seriesId: R1, place: 3 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: null })));
    expect(where(cat, discs[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
  });

  it('parts-changed with no one place to suggest is listed with no target', () => {
    // Season 2 in two cours, and discs whose episodes are unknown: no part can be named
    const R4 = 'anilist:903';
    const cours = [
      ...kiln().map((en) => (en.id === R3 ? { ...en, episodes: 6, relations: [...en.relations, rel('SEQUEL', R4)] } : en)),
      entry(R4, { english: 'Kiln Road Season 2 Part 2' }, { year: 2014, episodes: 6, runtimeMin: 24, relations: [rel('PREQUEL', R3)] }),
    ];
    const coursIndex: TmdbSeasonIndex = { get: (x) => (x === R4 ? { tv: 50, season: 2 } : kilnIndex.get(x)) };
    const unsure = [1, 2].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, UNSURE));
    const a = build({ entries: cours, evidence: unsure, owner: owner(Object.fromEntries(unsure.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: coursIndex });
    expect(a.rereadings).toEqual(unsure.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: null, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: 2 })));
    expect(where(a, unsure[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
    // a sum that fits both place 2 and the real Season 2
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const both = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    const b = build({ entries: both, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(b.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: null, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: 2 })));
    expect(where(b, discs[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
  });

  it('parts-changed reads a later series in the show\'s numbers, only as a suggestion', () => {
    // the title numbers Y's seasons as the show does (its row reads Season 2 · Part 2), as the re-reading's labels do
    const unsure = harborVols([UNSURE, UNSURE]);
    const a = build({ entries: harbor(), evidence: unsure.discs, owner: unsure.owner, tmdb: harborIndex });
    expect(a.detail(Y1)!.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.part, s.label])).toEqual([[`${Y2}#season`, 2, 2, 2, 'Harbor Light Season 2 Part 2']]);
    // the owner's Season 2 is the show's Season 2, Y's own Season 1, never Y3; with no episodes no part can be
    // named, and the disc is in that season already: nothing to say
    expect(a.rereadings).toEqual([]);
    // a Part 2 filing whose volumes hold Part 1's 13 episodes and not Part 2's 12: suggested, never moved
    const part1 = harborVols([episodes(7), episodes(6)]);
    const b = build({ entries: harbor(), evidence: part1.discs, owner: part1.owner, tmdb: harborIndex });
    expect(b.rereadings).toEqual(part1.discs.map((d) => (
      { discId: d.discId, filed: { seriesId: Y1, place: 2 }, target: { seriesId: Y1, place: 1 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: null })));
    expect(where(b, part1.discs[0]!.discId)).toEqual([[Y1, `${Y2}#season`, 1, null]]);
    // volumes that hold Part 2's 12 are where they belong, though Season 3 has 12 too
    const part2 = harborVols([episodes(6), episodes(6)]);
    expect(build({ entries: harbor(), evidence: part2.discs, owner: part2.owner, tmdb: harborIndex }).rereadings).toEqual([]);
  });

  it('a box a later series\' own numbers read rightly is split by rule 3, not shifted', () => {
    // Y1 is the show's Season 2 in one entry; Y2 and Y3 its Season 3 in two parts. The Season 3 box filed as
    // Season 2 means Y's own place 2, and 24 episodes fitting Y1 must not move it there
    const entries = harbor().map((en) => {
      if (en.id === Y1) return { ...en, episodes: 24 };
      if (en.id === Y2) return { ...en, names: { ...en.names, english: 'Harbor Light Season 3' } };
      if (en.id === Y3) return { ...en, names: { ...en.names, english: 'Harbor Light Season 3 Part 2' } };
      return en;
    });
    const index: TmdbSeasonIndex = { get: (x) => (x === Y2 || x === Y3 ? { tv: 60, season: 3 } : harborIndex.get(x)) };
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Harbor/S3 Box Vol.${n}`, episodes(6)));
    const cat = build({ entries, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(Y1, 2, i + 1)]))), tmdb: index });
    expect(cat.rereadings).toEqual(discs.slice(2).map((d) => (
      { discId: d.discId, filed: { seriesId: Y1, place: 2 }, target: { seriesId: Y1, place: 3 }, reason: 'box-spans-parts', reasonText: 'Box spans both parts', automatic: true, suggestedSeason: null })));
    expect(discs.map((d) => where(cat, d.discId))).toEqual(discs.map((_, i) =>
      [i < 2 ? [Y1, `${Y2}#season`, i + 1, null] : [Y1, `${Y3}#season`, i + 1, 'Box spans both parts']]));
  });

  it('a later series split is never shifted; joined, it is read in the joined numbering with the same guards', () => {
    const part1 = harborVols([episodes(7), episodes(6)]);
    // joined to the show: read as its title numbers it (Season 2 · Part 1/2), so a Part 2 filing holding Part 1's 13
    // episodes is suggested for Part 1, as an unjoined shifted series' is, never moved
    const joined = build({ entries: harbor(), evidence: part1.discs, owner: part1.owner, tmdb: harborIndex, joins: [joinKey(H1, Y1)] });
    expect(joined.rereadings).toEqual(part1.discs.map((d) => (
      { discId: d.discId, filed: { seriesId: Y1, place: 2 }, target: { seriesId: Y1, place: 1 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: null })));
    // a spin-off after Y3, split off into its own title, which TMDB files as Season 2 of its parent
    const SPIN = 'anilist:705';
    const spun = [
      ...harbor().map((en) => (en.id === Y3 ? { ...en, relations: [...en.relations, rel('SEQUEL', SPIN)] } : en)),
      entry(SPIN, { english: 'Harbor Light Side Stories' }, { year: 2022, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', Y3)] }),
    ];
    const index: TmdbSeasonIndex = { get: (x) => (x === SPIN ? { tv: 60, season: 2 } : harborIndex.get(x)) };
    const split = build({ entries: spun, evidence: part1.discs, owner: part1.owner, tmdb: index, splits: [linkKey(Y3, SPIN)] });
    expect(split.rereadings).toEqual([]);
  });

  it('a join\'s later end reads rule 2 in the joined title\'s numbering, and its own season takes the discs', () => {
    // Harbor Light joined across its film: Season 1, Season 2 · Part 1/2, Season 3. The two "2nd Season" volumes,
    // filed as Y's Season 2 before parts, are shown at Season 2 · Part 2; never suggested for Y3
    const joins = [joinKey(H1, Y1)];
    const unsure = harborVols([UNSURE, UNSURE]);
    const a = build({ entries: harbor(), evidence: [ev('media5/Harbor/S1', episodes(6)), ...unsure.discs], matches: [filed('media5/Harbor/S1', H1, 1, 1)], owner: unsure.owner, tmdb: harborIndex, joins });
    expect(a.detail(H1)!.seasons.map((s) => [s.id, s.seasonNumber, s.part])).toEqual([[`${H1}#season`, 1, null], [`${Y2}#season`, 2, 2]]);
    expect(a.rereadings).toEqual([]);
    // volumes whose counts fit Part 2, or Season 3's 12 as well: nothing either
    const part2 = harborVols([episodes(6), episodes(6)]);
    expect(build({ entries: harbor(), evidence: part2.discs, owner: part2.owner, tmdb: harborIndex, joins }).rereadings).toEqual([]);
  });

  it('a plain number that only a reading by place would find moves nothing', () => {
    // Ash Hollow, its Season 2 in two cours (places 2 and 3), a film, then Ash Hollow Season 3 (B), joined. While the
    // title holds the plain Season 4 it is labelled by place, so B shows as Season 4 beside the plain row; in parts B
    // is Season 3, and the plain Season 4 may be a season AniList keeps out of the chain: nothing is read
    const S1 = 'anilist:960';
    const S2 = 'anilist:961';
    const S3 = 'anilist:962';
    const FILM = 'anilist:963';
    const S4 = 'anilist:964';
    const ash = [
      entry(S1, { english: 'Ash Hollow' }, { year: 2010, episodes: 12, runtimeMin: 24, relations: [rel('SEQUEL', S2)] }),
      entry(S2, { english: 'Ash Hollow Season 2' }, { year: 2012, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', S1), rel('SEQUEL', S3)] }),
      entry(S3, { english: 'Ash Hollow Season 2 Part 2' }, { year: 2013, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', S2), { type: 'SEQUEL', id: FILM, format: 'MOVIE', startDate: 20160101 }] }),
      entry(FILM, { english: 'Ash Hollow: The Movie' }, { kind: 'movie', format: 'MOVIE', year: 2016, relations: [rel('PREQUEL', S3), { type: 'SEQUEL', id: S4, format: 'TV', startDate: 20180101 }] }),
      entry(S4, { english: 'Ash Hollow Season 3' }, { year: 2018, episodes: 12, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: FILM, format: 'MOVIE', startDate: 20160101 }] }),
    ];
    const index: TmdbSeasonIndex = { get: (x) => ({ [S1]: { tv: 70, season: 1 }, [S2]: { tv: 70, season: 2 }, [S3]: { tv: 70, season: 2 }, [S4]: { tv: 70, season: 3 } } as Record<string, { tv: number; season: number }>)[x] ?? null };
    const early = [1, 2, 3].map((n) => ev(`media5/Ash/S${n}`, episodes(12)));
    const late = [2, 3, 4, 5, 6].map((n) => ev(`media5/Ash/S4 Vol.${n}`, episodes(2)));
    const build4 = (keep: readonly string[]) => build({
      entries: ash, evidence: [...early, ...late], matches: early.map((d, i) => filed(d.path, [S1, S2, S3][i]!, i + 1, 1)),
      owner: owner(Object.fromEntries(late.map((d, i) => [d.discId, title(S4, 4, i + 2)])), keep), tmdb: index, joins: [joinKey(S3, S4)],
    });
    // kept as filed: the plain row, the title labelled by place
    expect(build4(late.map((d) => d.discId)).detail(S1)!.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.part, s.discs.length])).toEqual([
      [`${S1}#season`, 1, 1, null, 1], [`${S2}#season`, 2, 2, null, 1], [`${S3}#season`, 3, 3, null, 1], [`${S4}#s4`, 4, 4, null, 5],
    ]);
    expect(build4([]).rereadings).toEqual([]);
    // the owner's real Season 4, an ONA outside the chain: 10 episodes never move onto B's 12
    const ona = [1, 2].map((n) => ev(`media5/Ash/S4 ONA Vol.${n}`, episodes(5)));
    const onaCat = build({
      entries: ash, evidence: ona, owner: owner(Object.fromEntries(ona.map((d, i) => [d.discId, title(S4, 4, i + 1)]))), tmdb: index, joins: [joinKey(S3, S4)],
    });
    expect(onaCat.rereadings).toEqual([]);
    expect(onaCat.detail(S1)!.seasons.map((s) => s.id)).toEqual([`${S4}#s4`]);
  });

  it('a plain season whose number is split into parts, with no unique split, is suggested', () => {
    // Fern Hill Seasons 1-3, a special, then Fern Hill Season 4 in two cours (B1 13 episodes, B2 12), joined. Volumes
    // 2-6 of the first cour (Vol.1 missing, a bonus disc beside Vol.3) were filed as the plain Season 4 of B
    const [F1, F2, F3, SP, B1, B2] = ['anilist:970', 'anilist:971', 'anilist:972', 'anilist:973', 'anilist:974', 'anilist:975'];
    const fern = [
      entry(F1, { english: 'Fern Hill' }, { year: 2010, episodes: 12, runtimeMin: 24, relations: [rel('SEQUEL', F2)] }),
      entry(F2, { english: 'Fern Hill Season 2' }, { year: 2012, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', F1), rel('SEQUEL', F3)] }),
      entry(F3, { english: 'Fern Hill Season 3' }, { year: 2014, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', F2), { type: 'SEQUEL', id: SP, format: 'SPECIAL', startDate: 20160101 }] }),
      entry(SP, { english: 'Fern Hill Special' }, { kind: 'movie', format: 'SPECIAL', year: 2016, relations: [rel('PREQUEL', F3), { type: 'SEQUEL', id: B1, format: 'TV', startDate: 20180101 }] }),
      entry(B1, { english: 'Fern Hill Season 4' }, { year: 2018, episodes: 13, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: SP, format: 'SPECIAL', startDate: 20160101 }, rel('SEQUEL', B2)] }),
      entry(B2, { english: 'Fern Hill Season 4 Part 2' }, { year: 2019, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', B1)] }),
    ];
    const index: TmdbSeasonIndex = {
      get: (x) => ({ [F1]: { tv: 80, season: 1 }, [F2]: { tv: 80, season: 2 }, [F3]: { tv: 80, season: 3 }, [B1]: { tv: 80, season: 4 }, [B2]: { tv: 80, season: 4 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
    };
    const early = [1, 2, 3].map((n) => ev(`media5/Fern/S${n}`, episodes(12)));
    const fernBuild = (perVol: Playlist[][]) => {
      const vols = perVol.map((p, i) => ev(`media5/Fern/S4 Vol.${i + 2}`, p));
      const bonus = ev('media5/Fern/S4 Vol.3 Bonus', UNSURE);
      const choices = Object.fromEntries([...vols.map((d, i) => [d.discId, title(B1, 4, i + 2)]), [bonus.discId, title(B1, 4, 3)]]);
      const cat = build({
        entries: fern, evidence: [...early, ...vols, bonus], matches: early.map((d, i) => filed(d.path, [F1, F2, F3][i]!, i + 1, 1)),
        owner: owner(choices), tmdb: index, joins: [joinKey(F3, B1)],
      });
      return { cat, discs: [...vols, bonus] };
    };
    const item = (discId: string, target: { seriesId: string; place: number } | null, suggestedSeason: number | null) =>
      ({ discId, filed: { seriesId: B1, place: 4 }, target, reason: 'plain-season', reasonText: 'Filed as Season 4 of Fern Hill Season 4', automatic: false, suggestedSeason });
    // 11 episodes: Part 1 (13) or Part 2 (12) could hold them, so only the season is suggested, nothing moves
    const known = fernBuild([episodes(2), episodes(2), episodes(2), episodes(2), episodes(3)]);
    expect(known.cat.rereadings).toEqual(known.discs.map((d) => item(d.discId, null, 4)));
    expect(known.cat.detail(F1)!.seasons.map((s) => [s.id, s.seasonNumber, s.discs.length])).toEqual([
      [`${F1}#season`, 1, 1], [`${F2}#season`, 2, 1], [`${F3}#season`, 3, 1], [`${B1}#s4`, 4, 5],
    ]);
    // 13 episodes, more than Part 2's 12: only Part 1 could hold them, so Part 1 is suggested
    const first = fernBuild([episodes(2), episodes(2), episodes(3), episodes(3), episodes(3)]);
    expect(first.cat.rereadings).toEqual(first.discs.map((d) => item(d.discId, { seriesId: B1, place: 1 }, null)));
    // a whole Part 2 box (12) fits within Part 1's 13 too, but Part 2 holds it as well: only the season
    const second = fernBuild([episodes(2), episodes(2), episodes(2), episodes(3), episodes(3)]);
    expect(second.cat.rereadings).toEqual(second.discs.map((d) => item(d.discId, null, 4)));
    // a volume with unknown episodes: no part to name, Season 4 suggested, still listed from the plain row
    const unsure = fernBuild([episodes(2), UNSURE, episodes(2), episodes(2), episodes(3)]);
    expect(unsure.cat.rereadings).toEqual(unsure.discs.map((d) => item(d.discId, null, 4)));
  });

  it('box spans parts', () => {
    const discs = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    // Part 1 has 6 episodes and Part 2 8, so the box splits after its third disc
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    const cat = build({ entries, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 1, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.slice(3).map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 1 }, target: { seriesId: R1, place: 2 }, reason: 'box-spans-parts', reasonText: 'Box spans both parts', automatic: true, suggestedSeason: null })));
    expect(discs.map((d) => where(cat, d.discId))).toEqual(discs.map((_, i) =>
      [i < 3 ? [R1, `${R1}#season`, i + 1, null] : [R1, `${R2}#season`, i + 1, 'Box spans both parts']]));
  });

  it('box spans parts leaves out a disc listed in more than one place', () => {
    // seven discs of two episodes are 14, past Part 1 (6) and Part 2 (6); without the listed seventh they split after the third
    const discs = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    const listings = new Map([[discs[6]!.discId, [{ titleId: R3, season: 1, playlistId: null, episodes: { from: 1, to: 1 } }]]]);
    const choices = Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 1, i + 1)]));
    const plain = build({ entries: kiln(), evidence: discs, owner: owner(choices), tmdb: kilnIndex });
    expect(plain.rereadings).toEqual([]);
    const cat = build({ entries: kiln(), evidence: discs, owner: { ...owner(choices), discListings: listings }, tmdb: kilnIndex });
    expect(cat.rereadings.map((r) => [r.discId, r.reason])).toEqual(discs.slice(3, 6).map((d) => [d.discId, 'box-spans-parts']));
  });

  it('box with no unique k stays', () => {
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    // a disc with no episodes at the cut: two ways to split
    const zero = [2, 2, 2, 0, 2, 2, 2, 2].map((n, i) => ev(`media5/Kiln/S1 Vol ${i + 1}`, episodes(n)));
    const a = build({ entries, evidence: zero, owner: owner(Object.fromEntries(zero.map((d, i) => [d.discId, title(R1, 1, i + 1)]))), tmdb: kilnIndex });
    expect(a.rereadings).toEqual([]);
    // a disc whose episodes are unknown
    const unsure = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, n === 5 ? UNSURE : episodes(2)));
    expect(build({ entries, evidence: unsure, owner: owner(Object.fromEntries(unsure.map((d, i) => [d.discId, title(R1, 1, i + 1)]))), tmdb: kilnIndex }).rereadings).toEqual([]);
    // a box that only covers Part 1
    const short = [1, 2, 3].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    expect(build({ entries, evidence: short, owner: owner(Object.fromEntries(short.map((d, i) => [d.discId, title(R1, 1, i + 1)]))), tmdb: kilnIndex }).rereadings).toEqual([]);
  });

  it('keep as filed wins', () => {
    const disc = ev('media5/Willow/S2 Disc 1', episodes(3));
    const cat = build({ entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }, [disc.discId]), tmdb: willowIndex, joins: [JOIN] });
    expect(cat.rereadings).toEqual([]);
    expect(where(cat, disc.discId)).toEqual([[A, `${B}#s2`, 1, null]]);
    // a kept disc of a box counts in the sums but stays
    const discs = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    const box = build({
      entries, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 1, i + 1)])), [discs[4]!.discId]), tmdb: kilnIndex,
    });
    expect(box.rereadings.map((r) => r.discId)).toEqual([discs[3]!, discs[5]!, discs[6]!].map((d) => d.discId));
    expect(where(box, discs[4]!.discId)).toEqual([[R1, `${R1}#season`, 5, null]]);
  });

  it('extras are never re-read', () => {
    const disc = ev('media5/Willow/S2 Extras', episodes(3));
    const cat = build({
      entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: { kind: 'extras', titleId: B, season: 2 } }), tmdb: willowIndex, joins: [JOIN],
    });
    expect(cat.rereadings).toEqual([]);
    expect(cat.detail(A)!.seasons.find((s) => s.id === `${B}#s2`)!.extras.map((d) => d.copies[0]!.discId)).toEqual([disc.discId]);
  });

  it('a disc filed where it belongs stays', () => {
    const s1 = ev('media5/Willow/S1', episodes(3));
    const s2 = ev('media5/Willow/S2', episodes(3));
    const willow = build({ entries: [WA, WM, WB], evidence: [s1, s2], owner: owner({ [s1.discId]: title(A, 1, 1), [s2.discId]: title(B, 1, 1) }), tmdb: willowIndex, joins: [JOIN] });
    expect(willow.rereadings).toEqual([]);
    expect(where(willow, s2.discId)).toEqual([[A, `${B}#season`, 1, null]]);
    // Kiln Road: the real Season 2 at its own place, and Season 1's parts at theirs
    const s2discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const p1 = [1, 2, 3].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    const p2 = [4, 5, 6].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    const kilnCat = build({
      entries: kiln(), evidence: [...s2discs, ...p1, ...p2], tmdb: kilnIndex,
      owner: owner(Object.fromEntries([
        ...s2discs.map((d, i) => [d.discId, title(R1, 3, i + 1)]), ...p1.map((d, i) => [d.discId, title(R1, 1, i + 1)]), ...p2.map((d, i) => [d.discId, title(R1, 2, i + 4)]),
      ])),
    });
    expect(kilnCat.rereadings).toEqual([]);
    // a matched disc in a part is never moved
    const matched = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    expect(build({ entries, evidence: matched, matches: matched.map((d, i) => filed(d.path, R1, 1, i + 1)), tmdb: kilnIndex }).rereadings).toEqual([]);
  });

  it('metadata change moves it back', () => {
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const choices = owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)])));
    const before = build({ entries: kiln(8), evidence: discs, owner: choices, tmdb: kilnIndex });
    expect(where(before, discs[0]!.discId)).toEqual([[R1, `${R3}#season`, 1, 'Filed as Season 2 before seasons had parts']]);
    // AniList now says Season 2 has 10 episodes: the discs no longer fit, so they are shown where they were filed
    const after = build({ entries: kiln(10), evidence: discs, owner: choices, tmdb: kilnIndex });
    expect(after.rereadings).toEqual([]);
    expect(where(after, discs[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
  });
});

describe('season numbers as the show numbers them', () => {
  /** One disc matched into each of Y's three seasons, so the title shows them all. */
  const harborDiscs = [1, 2, 3].map((n) => ev(`media5/Harbor/Season Disc ${n}`, episodes(6)));
  const harborMatches = harborDiscs.map((d, i) => filed(d.path, [Y1, Y2, Y3][i]!, i + 1, 1));
  const rows = (cat: Catalogue, titleId: string) => cat.detail(titleId)!.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.part]);
  const SPIN = 'anilist:705';
  const spun = (): Entry[] => [
    ...harbor().map((en) => (en.id === Y3 ? { ...en, relations: [...en.relations, rel('SEQUEL', SPIN)] } : en)),
    entry(SPIN, { english: 'Harbor Light Side Stories' }, { year: 2022, episodes: 12, runtimeMin: 24, relations: [rel('PREQUEL', Y3)] }),
  ];

  it('a series that begins at the show\'s Season 2 shows Season 2 Part 1/2 and Season 3, with its places stored as they were', () => {
    const cat = build({ entries: harbor(), evidence: harborDiscs, matches: harborMatches, tmdb: harborIndex });
    expect(rows(cat, Y1)).toEqual([[`${Y1}#season`, 1, 2, 1], [`${Y2}#season`, 2, 2, 2], [`${Y3}#season`, 3, 3, null]]);
    expect(cat.titles.find((t) => t.id === Y1)!.seasons).toBe(2);
  });

  it('a split series, a show kept apart and a joined title\'s later end are not shifted', () => {
    const split = build({ entries: spun(), evidence: harborDiscs, matches: harborMatches, tmdb: harborIndex, splits: [linkKey(Y3, SPIN)] });
    expect(rows(split, Y1)).toEqual([[`${Y1}#season`, 1, 1, 1], [`${Y2}#season`, 2, 1, 2], [`${Y3}#season`, 3, 2, null]]);
    const apart = build({ entries: harbor(), evidence: harborDiscs, matches: harborMatches, tmdb: harborIndex, separate: [Y1] });
    expect(rows(apart, Y1)).toEqual([[`${Y1}#season`, 1, 1, 1], [`${Y2}#season`, 2, 1, 2], [`${Y3}#season`, 3, 2, null]]);
    // joined, Y is numbered on from Harbor Light's Season 1 (TMDB season 1), never shifted again
    const joined = build({
      entries: harbor(), evidence: [ev('media5/Harbor/S1', episodes(6)), ...harborDiscs], matches: [filed('media5/Harbor/S1', H1, 1, 1), ...harborMatches],
      tmdb: harborIndex, joins: [joinKey(H1, Y1)],
    });
    expect(rows(joined, H1)).toEqual([[`${H1}#season`, 1, 1, null], [`${Y1}#season`, 1, 2, 1], [`${Y2}#season`, 2, 2, 2], [`${Y3}#season`, 3, 3, null]]);
  });

  it('a typical library whose first seasons map to TMDB season 1 is numbered exactly as before', () => {
    const discs = [1, 2, 3].map((n) => ev(`media5/Kiln/Disc ${n}`, episodes(2)));
    const cat = build({ entries: kiln(), evidence: discs, matches: discs.map((d, i) => filed(d.path, [R1, R2, R3][i]!, i + 1, 1)), tmdb: kilnIndex });
    expect(rows(cat, R1)).toEqual([[`${R1}#season`, 1, 1, 1], [`${R2}#season`, 2, 1, 2], [`${R3}#season`, 3, 2, null]]);
    const unmapped = build({ entries: kiln(), evidence: discs, matches: discs.map((d, i) => filed(d.path, [R1, R2, R3][i]!, i + 1, 1)) });
    expect(rows(unmapped, R1)).toEqual([[`${R1}#season`, 1, 1, null], [`${R2}#season`, 2, 2, null], [`${R3}#season`, 3, 3, null]]);
  });
});

describe('splitParts', () => {
  it('finds the one split', () => {
    expect(splitParts([2, 2, 2, 2, 2, 2, 2], [6, 8])).toEqual([0, 0, 0, 1, 1, 1, 1]);
    expect(splitParts([3, 3, 3], [3, 3, 3])).toEqual([0, 1, 2]);
  });
  it('answers null for none or several', () => {
    expect(splitParts([2, 2, 2, 0, 2], [6, 2])).toBeNull();
    expect(splitParts([2, 2, 2], [6, 2])).toBeNull();
    expect(splitParts([3, 3], [2, 4])).toBeNull();
    expect(splitParts([], [6, 8])).toBeNull();
  });
});
