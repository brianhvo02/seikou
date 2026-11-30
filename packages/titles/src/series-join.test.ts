// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { anilistSeries } from './catalogue';
import type { TmdbSeason, TmdbSeasonIndex } from './season-labels';
import { autoJoin, joinKey, joinLinks, joinedLinks, listedJoin } from './series-join';
import type { SeriesJoinAs } from './series-join';
import type { Entry, EntryNames } from './sources';

// Every title here is made up.

type Rel = { readonly type: 'PREQUEL' | 'SEQUEL'; readonly id: string; readonly format?: string; readonly startDate?: number | null };

function entry(id: string, name: string, format: string, rels: readonly Rel[], more: Partial<Entry> = {}): Entry {
  const names: EntryNames = { english: name, romaji: name, native: null, synonyms: [] };
  return {
    source: 'anilist', id, kind: format === 'MOVIE' ? 'movie' : 'series', format, names, animation: true,
    year: null, episodes: null, runtimeMin: null, seasons: [],
    relations: rels.map((r) => ({ type: r.type, id: r.id, format: r.format ?? 'TV', startDate: r.startDate ?? null })),
    poster: null, banner: null, ...more,
  };
}
const mapOf = (list: readonly Entry[]): Map<string, Entry> => new Map(list.map((e) => [e.id, e]));
const index = (rows: Record<string, TmdbSeason>): TmdbSeasonIndex => ({ get: (id) => rows[id] ?? null });
const links = (entries: Map<string, Entry>, mapping: TmdbSeasonIndex | null, split: ReadonlySet<string> = new Set()) =>
  joinLinks(anilistSeries(entries), entries, mapping, split);

const A = 'anilist:1';
const FILM = 'anilist:2';
const B = 'anilist:3';
const sameShow = index({ [A]: { tv: 30, season: 1 }, [B]: { tv: 30, season: 2 } });

/** Willow Gate (2016), its film (2018) and Willow Gate Season 2 (2020). */
const willow = (): Map<string, Entry> => mapOf([
  entry(A, 'Willow Gate', 'TV', [{ type: 'SEQUEL', id: FILM, format: 'MOVIE', startDate: 20180301 }], { year: 2016, startDate: 20160401 }),
  entry(FILM, 'Willow Gate: The Movie', 'MOVIE',
    [{ type: 'PREQUEL', id: A, startDate: 20160401 }, { type: 'SEQUEL', id: B, startDate: 20200401 }], { year: 2018, startDate: 20180301 }),
  entry(B, 'Willow Gate Season 2', 'TV', [{ type: 'PREQUEL', id: FILM, format: 'MOVIE', startDate: 20180301 }], { year: 2020, startDate: 20200401 }),
]);

describe('join links', () => {
  it('a film between seasons is a join link', () => {
    const found = links(willow(), sameShow);
    expect(found).toEqual([{
      earlierId: A, laterId: B, via: [FILM], namesRelated: true, tmdbSame: true, datesInOrder: true,
    }]);
    expect(joinKey(A, B)).toBe('anilist:1~>anilist:3');
    expect(autoJoin(found[0]!)).toBe(true);
  });

  it('a later series of several seasons gives its link once', () => {
    const entries = willow();
    const C = 'anilist:4';
    entries.set(B, { ...entries.get(B)!, relations: [...entries.get(B)!.relations, { type: 'SEQUEL', id: C, format: 'TV', startDate: 20220401 }] });
    entries.set(C, entry(C, 'Willow Gate Season 3', 'TV', [{ type: 'PREQUEL', id: B, startDate: 20200401 }], { year: 2022, startDate: 20220401 }));
    expect(links(entries, sameShow).map((s) => [s.earlierId, s.laterId])).toEqual([[A, B]]);
  });

  it('a special and a different-format prequel are links too', () => {
    const entries = mapOf([
      entry(A, 'Willow Gate', 'TV', [{ type: 'SEQUEL', id: FILM, format: 'OVA' }], { year: 2016, startDate: 20160401 }),
      entry(FILM, 'Willow Gate Special', 'OVA', [{ type: 'PREQUEL', id: A }, { type: 'SEQUEL', id: B }], { year: 2017 }),
      entry(B, 'Willow Gate Season 2', 'TV', [{ type: 'PREQUEL', id: FILM, format: 'OVA' }], { year: 2020, startDate: 20200401 }),
    ]);
    expect(links(entries, sameShow).map((s) => [s.earlierId, s.laterId, s.via])).toEqual([[A, B, [FILM]]]);
  });

  it('a four-entry franchise joins through two entries', () => {
    const entries = mapOf([
      entry(A, 'Willow Gate', 'TV', [{ type: 'SEQUEL', id: 'anilist:10', format: 'ONA' }], { year: 2016, startDate: 20160401 }),
      entry('anilist:10', 'Willow Gate Shorts', 'ONA', [{ type: 'PREQUEL', id: A }, { type: 'SEQUEL', id: FILM, format: 'MOVIE' }], { year: 2017 }),
      entry(FILM, 'Willow Gate: The Movie', 'MOVIE', [{ type: 'PREQUEL', id: 'anilist:10', format: 'ONA' }, { type: 'SEQUEL', id: B }], { year: 2018 }),
      entry(B, 'Willow Gate Season 2', 'TV', [{ type: 'PREQUEL', id: FILM, format: 'MOVIE' }], { year: 2020, startDate: 20200401 }),
    ]);
    const found = links(entries, sameShow);
    expect(found).toHaveLength(1);
    expect(found[0]!.via).toEqual(['anilist:10', FILM]);
  });

  it('a branch is no link', () => {
    const entries = willow();
    entries.set('anilist:4', entry('anilist:4', 'Willow Gate Gaiden', 'TV', [{ type: 'SEQUEL', id: FILM, format: 'MOVIE' }], { year: 2017 }));
    entries.set(FILM, entry(FILM, 'Willow Gate: The Movie', 'MOVIE',
      [{ type: 'PREQUEL', id: A }, { type: 'PREQUEL', id: 'anilist:4' }, { type: 'SEQUEL', id: B }], { year: 2018 }));
    expect(links(entries, sameShow)).toEqual([]);
  });

  it('more than 3 hops is no link', () => {
    const chain = ['anilist:11', 'anilist:12', 'anilist:13', 'anilist:14'];
    const prev = [A, ...chain];
    const entries = mapOf([
      entry(A, 'Willow Gate', 'TV', [{ type: 'SEQUEL', id: chain[0]!, format: 'OVA' }], { year: 2016 }),
      ...chain.map((id, i) => entry(id, `Willow Gate Extra ${i}`, 'OVA',
        [{ type: 'PREQUEL', id: prev[i]!, format: i === 0 ? 'TV' : 'OVA' }, { type: 'SEQUEL', id: i === 3 ? B : chain[i + 1]!, format: i === 3 ? 'TV' : 'OVA' }], { year: 2017 })),
      entry(B, 'Willow Gate Season 2', 'TV', [{ type: 'PREQUEL', id: chain[3]!, format: 'OVA' }], { year: 2020 }),
    ]);
    expect(links(entries, sameShow)).toEqual([]);
    // three non-TV entries still reach it
    const shorter = new Map([...entries].filter(([id]) => id !== chain[3]));
    shorter.set(B, entry(B, 'Willow Gate Season 2', 'TV', [{ type: 'PREQUEL', id: chain[2]!, format: 'OVA' }], { year: 2020 }));
    expect(links(shorter, sameShow)).toHaveLength(1);
  });

  it('different TMDB ids neither join nor list', () => {
    const [s] = links(willow(), index({ [A]: { tv: 30, season: 1 }, [B]: { tv: 31, season: 1 } }));
    expect(s!.tmdbSame).toBe(false);
    expect(autoJoin(s!)).toBe(false);
    expect(listedJoin(s!)).toBe(false);
  });

  it('unknown TMDB or dates list, don\'t join', () => {
    const [noTmdb] = links(willow(), null);
    expect(noTmdb).toMatchObject({ tmdbSame: null, datesInOrder: true });
    expect(autoJoin(noTmdb!)).toBe(false);
    expect(listedJoin(noTmdb!)).toBe(true);

    const entries = willow();
    entries.set(A, entry(A, 'Willow Gate', 'TV', [{ type: 'SEQUEL', id: FILM, format: 'MOVIE' }]));
    entries.set(B, entry(B, 'Willow Gate Season 2', 'TV', [{ type: 'PREQUEL', id: FILM, format: 'MOVIE' }]));
    entries.set(FILM, entry(FILM, 'Willow Gate: The Movie', 'MOVIE', [{ type: 'PREQUEL', id: A }, { type: 'SEQUEL', id: B }]));
    const [noDates] = links(entries, sameShow);
    expect(noDates).toMatchObject({ tmdbSame: true, datesInOrder: null });
    expect(autoJoin(noDates!)).toBe(false);
    expect(listedJoin(noDates!)).toBe(true);
  });

  it('unrelated names neither join nor list', () => {
    const entries = willow();
    entries.set(B, entry(B, 'Harbour Lamps', 'TV', [{ type: 'PREQUEL', id: FILM, format: 'MOVIE' }], { year: 2020, startDate: 20200401 }));
    const [s] = links(entries, sameShow);
    expect(s!.namesRelated).toBe(false);
    expect(autoJoin(s!)).toBe(false);
    expect(listedJoin(s!)).toBe(false);
  });

  it('a split link never joins', () => {
    // Willow Gate 2 is split off Willow Gate Zero (X>Y); its film prequel leads back to Willow Gate, another series
    const entries = mapOf([
      entry(A, 'Willow Gate', 'TV', [{ type: 'SEQUEL', id: FILM, format: 'MOVIE' }], { year: 2016, startDate: 20160401 }),
      entry(FILM, 'Willow Gate: The Movie', 'MOVIE', [{ type: 'PREQUEL', id: A }, { type: 'SEQUEL', id: 'anilist:5' }], { year: 2018 }),
      entry('anilist:4', 'Zero Hour Stories', 'TV', [{ type: 'SEQUEL', id: 'anilist:5' }], { year: 2019 }),
      entry('anilist:5', 'Willow Gate Season 2', 'TV',
        [{ type: 'PREQUEL', id: 'anilist:4' }, { type: 'PREQUEL', id: FILM, format: 'MOVIE' }], { year: 2020, startDate: 20200401 }),
    ]);
    const split = new Set(['anilist:4>anilist:5']);
    expect(links(entries, sameShow, split)).toEqual([]);
  });

  it('owner beats the rule', () => {
    const [s] = links(willow(), sameShow);
    const key = joinKey(A, B);
    expect(joinedLinks([s!], new Map())).toEqual(new Set([key]));
    expect(joinedLinks([s!], new Map<string, SeriesJoinAs>([[key, 'separate']]))).toEqual(new Set());
    const [weak] = links(willow(), null);
    expect(joinedLinks([weak!], new Map())).toEqual(new Set());
    expect(joinedLinks([weak!], new Map<string, SeriesJoinAs>([[key, 'same-show']]))).toEqual(new Set([key]));
    expect(joinedLinks([s!], new Map<string, SeriesJoinAs>([['anilist:9~>anilist:8', 'same-show']]))).toEqual(new Set([key]));
  });
});
