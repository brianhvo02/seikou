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
  ({ discId: id(path), path, fingerprint: null, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [], playlists, dynamicRange: null });
const filed = (path: string, entryId: string, season: number | null, disc: number | null): DiscMatch =>
  ({ discId: id(path), status: 'filed', entryId, season, disc, bonus: false, via: ['folder'] });

function owner(choices: Record<string, OwnerChoice> = {}, keep: readonly string[] = []): OwnerSnapshot {
  return {
    choices: new Map(Object.entries(choices)), ownTitles: [], displayNames: new Map(), gate: null, seasonLinks: new Map(), seriesLinks: new Map(),
    seriesJoins: new Map(), keepAsFiled: new Set(keep),
  };
}
const title = (titleId: string, season: number, disc: number | null = null): OwnerChoice => ({ kind: 'title', titleId, season, disc });

function build(input: { entries: Entry[]; evidence: DiscEvidence[]; matches?: DiscMatch[]; owner?: OwnerSnapshot; tmdb?: TmdbSeasonIndex; joins?: string[] }): Catalogue {
  return buildCatalogue({
    matches: input.matches ?? [], entries: new Map(input.entries.map((en) => [en.id, en])), evidence: input.evidence, owner: input.owner ?? owner(),
    discdb: { lookup: () => null }, addedAt: new Map(), downloadRoots: new Set(), music: new Map(), folderCovers: new Map(),
    tmdbSeasons: input.tmdb ?? null, splitLinks: new Set(), joinLinks: new Set(input.joins ?? []),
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

describe('re-reading discs', () => {
  it('plain season across a join', () => {
    const disc = ev('media5/Willow/S2 Disc 1', episodes(3));
    const cat = build({ entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }), tmdb: willowIndex, joins: [JOIN] });
    expect(cat.rereadings).toEqual([
      { discId: disc.discId, filed: { seriesId: B, place: 2 }, target: { seriesId: B, place: 1 }, reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate Season 2', automatic: true },
    ]);
    expect(where(cat, disc.discId)).toEqual([[A, `${B}#season`, 1, 'Filed as Season 2 of Willow Gate Season 2']]);
    // not joined, the plain season stays
    const apart = build({ entries: [WA, WM, WB], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }), tmdb: willowIndex });
    expect(apart.rereadings).toEqual([]);
    expect(where(apart, disc.discId)).toEqual([[B, `${B}#s2`, 1, null]]);
  });

  it('a number that collides is suggested, not moved', () => {
    const disc = ev('media5/Willow/S2 Box', episodes(3));
    const cat = build({ entries: [WA, WM, WB_MORE, WB3], evidence: [disc], owner: owner({ [disc.discId]: title(B, 2, 1) }), tmdb: willowIndex, joins: [JOIN] });
    expect(cat.rereadings).toEqual([
      { discId: disc.discId, filed: { seriesId: B, place: 2 }, target: { seriesId: B, place: 1 }, reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate Season 2', automatic: false },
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
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: { seriesId: R1, place: 3 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: true })));
    expect(discs.map((d) => where(cat, d.discId))).toEqual(discs.map((_, i) => [[R1, `${R3}#season`, i + 1, 'Filed as Season 2 before seasons had parts']]));
  });

  it('parts-changed with unknown episodes is a suggestion', () => {
    const discs = [1, 2].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, n === 1 ? episodes(2) : UNSURE));
    const cat = build({ entries: kiln(), evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: { seriesId: R1, place: 3 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false })));
    expect(where(cat, discs[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
  });

  it('parts-changed with place p\'s count unknown is a suggestion', () => {
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: null } : en));
    const cat = build({ entries, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: { seriesId: R1, place: 3 }, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false })));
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
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: null, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false })));
    expect(where(a, unsure[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
    // a sum that fits both place 2 and the real Season 2
    const discs = [1, 2, 3, 4].map((n) => ev(`media5/Kiln/S2 Disc ${n}`, episodes(2)));
    const both = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    const b = build({ entries: both, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 2, i + 1)]))), tmdb: kilnIndex });
    expect(b.rereadings).toEqual(discs.map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 2 }, target: null, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false })));
    expect(where(b, discs[0]!.discId)).toEqual([[R1, `${R2}#season`, 1, null]]);
  });

  it('box spans parts', () => {
    const discs = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, episodes(2)));
    // Part 1 has 6 episodes and Part 2 8, so the box splits after its third disc
    const entries = kiln().map((en) => (en.id === R2 ? { ...en, episodes: 8 } : en));
    const cat = build({ entries, evidence: discs, owner: owner(Object.fromEntries(discs.map((d, i) => [d.discId, title(R1, 1, i + 1)]))), tmdb: kilnIndex });
    expect(cat.rereadings).toEqual(discs.slice(3).map((d) => (
      { discId: d.discId, filed: { seriesId: R1, place: 1 }, target: { seriesId: R1, place: 2 }, reason: 'box-spans-parts', reasonText: 'Box spans both parts', automatic: true })));
    expect(discs.map((d) => where(cat, d.discId))).toEqual(discs.map((_, i) =>
      [i < 3 ? [R1, `${R1}#season`, i + 1, null] : [R1, `${R2}#season`, i + 1, 'Box spans both parts']]));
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
