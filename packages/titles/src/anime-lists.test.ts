// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { compactAnimeLists, tmdbSeasonIndex } from './anime-lists';

describe('compactAnimeLists', () => {
  it('keeps a row with a TMDB series and season', () => {
    expect(compactAnimeLists([{ anilist_id: 5, themoviedb_id: { tv: 9 }, season: { tmdb: 2 } }])).toEqual({ '5': [9, 2] });
  });
  it('takes the first of several series', () => {
    expect(compactAnimeLists([{ anilist_id: 5, themoviedb_id: { tv: [9, 10] }, season: { tmdb: 1 } }])).toEqual({ '5': [9, 1] });
  });
  it('drops rows that lack an id, a series or a TMDB season', () => {
    expect(
      compactAnimeLists([
        { themoviedb_id: { tv: 9 }, season: { tmdb: 1 } },
        { anilist_id: 6, season: { tmdb: 1 } },
        { anilist_id: 7, themoviedb_id: { tv: 9 }, season: { tvdb: 1 } },
        null,
      ]),
    ).toEqual({});
  });
  it('throws on input that is not an array', () => {
    expect(() => compactAnimeLists({})).toThrow();
  });
});

describe('tmdbSeasonIndex', () => {
  it('answers by entry id', () => {
    const index = tmdbSeasonIndex({ '5': [9, 2] });
    expect(index.get('anilist:5')).toEqual({ tv: 9, season: 2 });
    expect(index.get('anilist:6')).toBeNull();
    expect(index.get('tmdb:5')).toBeNull();
  });
});
