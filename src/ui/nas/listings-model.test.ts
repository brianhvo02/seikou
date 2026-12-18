// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { AnilistSeasons, DiscListings, SeasonDetail, TitleSummary } from '@seikou/nas/nas-api';
import { chainSeasonChoices, detailSeasonChoices, filmCandidates, placeCandidates, playlistLabel, rowProblem, startRows, toListings, type ListingRow } from './listings-model';

// Every title here is made up.
const title = (id: string, english: string, kind: TitleSummary['kind'] = 'movie'): TitleSummary =>
  ({ id, kind, names: { display: null, english, romaji: null, native: null, synonyms: [] }, poster: null, year: null, discs: 1 }) as unknown as TitleSummary;

const PLAYLISTS = [{ id: '00001', durationS: 5700, chapters: 17 }];
const CURRENT = { id: 'anilist:10', name: 'Lantern Road', season: 1, seasonLabel: 'Season 1' };

describe('places on a disc', () => {
  it('names a playlist by its id, length and chapters', () => {
    expect(playlistLabel({ id: '00001', durationS: 5700, chapters: 17 })).toBe('00001 · 1 h 35 min · 17 chapters');
    expect(playlistLabel({ id: '00009', durationS: 1080, chapters: 1 })).toBe('00009 · 18 min · 1 chapter');
  });

  it('puts the own filing first, narrowed by the listing that names its title and season', () => {
    const answer: DiscListings = {
      own: { titleId: 'anilist:10', season: 1, label: 'Season 1', titleName: 'Lantern Road', fromMatch: false },
      listings: [
        { titleId: 'anilist:10', season: 2, playlistId: null, episodes: { from: 2, to: 3 }, titleName: 'Lantern Road', found: 3 },
        { titleId: 'anilist:10', season: 1, playlistId: null, episodes: { from: 1, to: 1 }, titleName: 'Lantern Road', found: 3 },
        { titleId: 'tmdb:tv:5', season: 2, playlistId: null, episodes: null, titleName: 'Tide Pool Diaries', found: null },
        { titleId: 'anilist:30', season: null, playlistId: '00001', episodes: null, titleName: null, found: null },
      ],
      playlists: PLAYLISTS,
    };
    expect(startRows(answer, CURRENT)).toEqual([
      { titleId: 'anilist:10', titleName: 'Lantern Road', season: 1, seasonLabel: 'Season 1', what: { kind: 'episodes', from: 1, to: 1 }, found: 3, counted: true, own: true },
      { titleId: 'anilist:10', titleName: 'Lantern Road', season: 2, seasonLabel: null, what: { kind: 'episodes', from: 2, to: 3 }, found: 3, counted: true, own: false },
      { titleId: 'tmdb:tv:5', titleName: 'Tide Pool Diaries', season: 2, seasonLabel: 'Season 2', what: { kind: 'whole' }, found: null, counted: true, own: false },
      { titleId: 'anilist:30', titleName: 'anilist:30', season: null, seasonLabel: null, what: { kind: 'playlist', id: '00001' }, found: null, counted: true, own: false },
    ]);
  });

  it('shows the own filing as the whole disc without a listing, and no own row for a disc filed nowhere', () => {
    const own = { titleId: 'anilist:10', season: 1, label: null, titleName: null, fromMatch: true };
    expect(startRows({ own, listings: [], playlists: PLAYLISTS }, CURRENT)).toEqual([
      { titleId: 'anilist:10', titleName: 'Lantern Road', season: 1, seasonLabel: 'Season 1', what: { kind: 'whole' }, found: null, counted: false, own: true },
    ]);
    expect(startRows({ own: null, listings: [{ titleId: 'anilist:30', season: null, playlistId: null, episodes: null, titleName: 'Starfall Wanderer', found: null }], playlists: PLAYLISTS }, CURRENT))
      .toEqual([{ titleId: 'anilist:30', titleName: 'Starfall Wanderer', season: null, seasonLabel: null, what: { kind: 'whole' }, found: null, counted: true, own: false }]);
  });

  it('counts the own filing\'s episodes from the NAS\'s answer, without any listing narrowing it', () => {
    const own = { titleId: 'anilist:10', season: 1, label: 'Season 1', titleName: 'Lantern Road', fromMatch: false, found: 4 };
    expect(startRows({ own, listings: [], playlists: PLAYLISTS }, CURRENT)[0]).toMatchObject({ own: true, what: { kind: 'whole' }, found: 4, counted: true });
    expect(startRows({ own: { ...own, found: null }, listings: [], playlists: PLAYLISTS }, CURRENT)[0]).toMatchObject({ found: null, counted: true });
  });

  it('takes a listing the NAS answers without a count as not counted yet, so it shows no problem', () => {
    const answer: DiscListings = {
      own: { titleId: 'anilist:10', season: 1, label: 'Season 1', titleName: 'Lantern Road', fromMatch: false, found: 3 },
      listings: [{ titleId: 'anilist:70', season: 1, playlistId: null, episodes: { from: 1, to: 2 }, titleName: null }],
      playlists: PLAYLISTS,
    };
    const rows = startRows(answer, CURRENT);
    expect(rows[1]).toMatchObject({ titleId: 'anilist:70', found: null, counted: false });
    expect(rowProblem(rows[1]!)).toBeNull();
  });

  it('labels the own filing from the screen only when the screen shows its series and season', () => {
    const own = { titleId: 'anilist:10', season: 1, label: null, titleName: 'Lantern Road', fromMatch: false };
    const answer = { own, listings: [], playlists: PLAYLISTS };
    expect(startRows(answer, { ...CURRENT, seriesId: 'anilist:10' })[0]!.seasonLabel).toBe('Season 1');
    // a joined title's season 1 of its second series is another season
    expect(startRows(answer, { ...CURRENT, id: 'anilist:10', seriesId: 'anilist:50', seasonLabel: 'Season 2' })[0]!.seasonLabel).toBeNull();
  });

  it('turns rows back into listings, leaving out an own filing that keeps the whole disc', () => {
    const answer: DiscListings = {
      own: { titleId: 'anilist:10', season: 1, label: 'Season 1', titleName: 'Lantern Road', fromMatch: false },
      listings: [
        { titleId: 'anilist:10', season: 1, playlistId: null, episodes: { from: 1, to: 1 }, titleName: 'Lantern Road', found: 3 },
        { titleId: 'anilist:10', season: 2, playlistId: null, episodes: { from: 2, to: 3 }, titleName: 'Lantern Road', found: 3 },
        { titleId: 'anilist:30', season: null, playlistId: '00001', episodes: null, titleName: null, found: null },
      ],
      playlists: PLAYLISTS,
    };
    const rows = startRows(answer, CURRENT);
    expect(toListings(rows)).toEqual(answer.listings.map(({ titleId, season, playlistId, episodes }) => ({ titleId, season, playlistId, episodes })));
    const whole = rows.map((r): ListingRow => (r.own ? { ...r, what: { kind: 'whole' } } : r));
    expect(toListings(whole).map((l) => l.season)).toEqual([2, null]);
  });

  it('says when a row runs past the episodes its season finds, or its numbers are out of order', () => {
    const row: ListingRow = { titleId: 'anilist:10', titleName: 'Lantern Road', season: 2, seasonLabel: 'Season 2', what: { kind: 'episodes', from: 2, to: 4 }, found: 3, counted: true, own: false };
    expect(rowProblem(row)).toBe('This season finds only 3 episodes on this disc');
    expect(rowProblem({ ...row, what: { kind: 'episodes', from: 2, to: 3 } })).toBeNull();
    // a row added since the last answer has no count yet; one the NAS answered with none can't hold a share
    expect(rowProblem({ ...row, found: null, counted: false })).toBeNull();
    expect(rowProblem({ ...row, found: null })).toBe("The NAS can't tell this disc's episodes in this season.");
    expect(rowProblem({ ...row, found: null, what: { kind: 'whole' } })).toBeNull();
    expect(rowProblem({ ...row, what: { kind: 'episodes', from: 3, to: 2 } })).not.toBeNull();
    expect(rowProblem({ ...row, what: { kind: 'episodes', from: 0, to: 2 } })).not.toBeNull();
    expect(rowProblem({ ...row, what: { kind: 'whole' } })).toBeNull();
  });

  it('offers movies not already rows that hold every word, once each, by name', () => {
    const titles = [title('a', 'Paper Kite: The Vow'), title('b', 'Paper Kite: The Oath'), title('b', 'Paper Kite: The Oath'), title('c', 'Paper Kite', 'series'), title('d', 'Lantern Road')];
    expect(filmCandidates(titles, [{ titleId: 'a' }], 'kite paper').map((t) => t.id)).toEqual(['b']);
    expect(filmCandidates(titles, [], '').map((t) => t.id)).toEqual(['d', 'b', 'a']);
  });

  it('offers series too as places, even one already listed in another season, and never music', () => {
    const titles = [title('a', 'Paper Kite: The Vow'), title('c', 'Paper Kite', 'series'), title('m', 'Paper Kite Sounds', 'music')];
    expect(placeCandidates(titles, [{ titleId: 'a' }, { titleId: 'c' }], 'kite').map((t) => t.id)).toEqual(['c']);
  });

  it('keeps what a search of the sources found for these words, whatever its names, after the library’s', () => {
    const library = [title('c', 'Paper Kite', 'series'), title('z', 'Tide Pool', 'series')];
    const found = [title('anilist:7', 'Kami no Tako'), title('c', 'Paper Kite', 'series'), title('m', 'Kite Sounds', 'music'), title('a', 'Kite Film')];
    expect(placeCandidates(library, [{ titleId: 'a' }], 'paper kite', { q: 'paper kite', titles: found }).map((t) => t.id)).toEqual(['c', 'anilist:7']);
    // what was found for other words is not offered for these
    expect(placeCandidates(library, [], 'paper', { q: 'paper kite', titles: found }).map((t) => t.id)).toEqual(['c']);
  });

  it('lists a series’ seasons by label, from its detail or its AniList chain', () => {
    const season = (id: string, number: number | null, seasonNumber: number | null, part: number | null, seriesId: string): SeasonDetail =>
      ({ id, label: 'x', number, seasonNumber, part, seriesId }) as unknown as SeasonDetail;
    expect(detailSeasonChoices({ seasons: [season('s1', 1, 1, null, 'anilist:10'), season('s2', 2, 2, 1, 'anilist:10'), season('x', null, null, null, 'anilist:10')] })).toEqual([
      { titleId: 'anilist:10', season: 1, label: 'Season 1' },
      { titleId: 'anilist:10', season: 2, label: 'Season 2 · Part 1' },
    ]);
    const chain: AnilistSeasons = {
      titleId: 'anilist:10',
      seasons: [
        { place: 1, label: { season: 1, part: null }, name: 'Lantern Road', entryId: 'anilist:10', titleName: 'Lantern Road' },
        { place: 2, label: { season: 2, part: 1 }, name: 'Lantern Road 2', entryId: 'anilist:11', titleName: 'Lantern Road' },
      ],
    };
    expect(chainSeasonChoices(chain)).toEqual([
      { titleId: 'anilist:10', season: 1, label: 'Season 1' },
      { titleId: 'anilist:10', season: 2, label: 'Season 2 · Part 1' },
    ]);
  });
});
