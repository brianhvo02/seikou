// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { Catalogue } from '@seikou/titles/catalogue';
import { titleUnits } from './units';

// Every name here is made up.

const summary: TitleSummary = {
  id: 'anilist:820', kind: 'series', names: { english: 'Willow Gate', romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2016, seasons: 3, discs: 3, addedAt: 0, own: false,
};
const season = (member: number, seriesId: string, number: number, episodes: number): SeasonDetail => ({
  id: `anilist:${member}#season`, label: `Season ${number}`, number, seasonNumber: number, part: null, joins: null, prequelId: null, seriesId, discs: [], extras: [], editions: [],
  episodes: Array.from({ length: episodes }, (_, i) => ({ number: i + 1, name: null, runtimeMin: null, discId: `d${member}`, playlistId: String(i).padStart(5, '0') })),
});
const catalogueOf = (seasons: SeasonDetail[]): Catalogue => {
  const detail: TitleDetail = { title: summary, banner: null, related: [], extras: [], seriesId: 'anilist:820', splitFrom: null, joinedWith: null, seasons };
  return { titles: [summary], detail: (id: string) => (id === 'anilist:820' || id === 'anilist:822' ? detail : null) } as unknown as Catalogue;
};

describe('titleUnits', () => {
  it('counts absolute episodes along one raw series', () => {
    const units = titleUnits(catalogueOf([season(820, 'anilist:820', 1, 12), season(819, 'anilist:820', 2, 10)]), 'anilist:820');
    expect(units.map((u) => [u.seasonId, u.seriesId, u.season])).toEqual([
      ['anilist:820#season', 'anilist:820', { count: 12, before: 0 }],
      ['anilist:819#season', 'anilist:820', { count: 10, before: 12 }],
    ]);
  });

  it('fansub units count per raw series across a join', () => {
    // Willow Gate (two seasons) joined with Willow Gate Season 2 across a film: the later series counts from its own start
    const cat = catalogueOf([season(820, 'anilist:820', 1, 12), season(819, 'anilist:820', 2, 10), season(822, 'anilist:822', 1, 13), season(823, 'anilist:822', 2, 11)]);
    const expected = [
      ['anilist:820#season', 'anilist:820', { count: 12, before: 0 }],
      ['anilist:819#season', 'anilist:820', { count: 10, before: 12 }],
      ['anilist:822#season', 'anilist:822', { count: 13, before: 0 }],
      ['anilist:823#season', 'anilist:822', { count: 11, before: 13 }],
    ];
    expect(titleUnits(cat, 'anilist:820').map((u) => [u.seasonId, u.seriesId, u.season])).toEqual(expected);
    // B's id answers the joined title
    expect(titleUnits(cat, 'anilist:822').map((u) => [u.seasonId, u.seriesId, u.season])).toEqual(expected);
  });
});
