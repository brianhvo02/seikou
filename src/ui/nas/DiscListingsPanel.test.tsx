// SPDX-License-Identifier: LGPL-3.0-or-later
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DiscListing, DiscListings, DiscRef, SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import { DiscListingsPanel } from './DiscListingsPanel';
import type { OwnerFiling } from './FileDifferently';
import { NasHttpError } from './nas-client';

afterEach(cleanup);

// Every title here is made up.
const summary = (id: string, english: string, kind: TitleSummary['kind']): TitleSummary =>
  ({ id, kind, names: { display: null, english, romaji: null, native: null, synonyms: [] }, poster: null, year: 2020, discs: 1 }) as unknown as TitleSummary;
const season = (id: string, number: number, seriesId: string): SeasonDetail =>
  ({ id, label: `Season ${number}`, number, seasonNumber: number, part: null, seriesId }) as unknown as SeasonDetail;
const DISC: DiscRef = { discId: 'VOL5', root: 'Anime', folder: 'Lantern Road Vol.5', displayName: null, dynamicRange: null };
const PLAYLISTS = [{ id: '00000', durationS: 11640, chapters: 30 }, { id: '00002', durationS: 5940, chapters: 15 }];
const TIDE_POOL = summary('tmdb:tv:5', 'Tide Pool Diaries', 'series');

interface Fakes {
  readonly held: DiscListings | Error;
  readonly answer?: (listings: readonly DiscListing[]) => DiscListings;
  readonly current?: { id: string; name: string; season: number | null; seasonLabel: string | null };
}

function setup({ held, answer, current = { id: 'anilist:10', name: 'Lantern Road', season: 1, seasonLabel: 'Season 1' } }: Fakes) {
  const setDiscListings = vi.fn(async (_id: string, listings: readonly DiscListing[]) => (answer ? answer(listings) : (held as DiscListings)));
  const onChanged = vi.fn();
  const nas = {
    admin: {
      discListings: async () => {
        if (held instanceof Error) throw held;
        return held;
      },
      setDiscListings,
      lookup: async () => [summary('anilist:9', 'Paper Kite: The Feast', 'movie')],
      anilistSeasons: async () => 'not-found',
    },
    titles: async () => [summary('anilist:1', 'Paper Kite: The Vow', 'movie'), summary('anilist:2', 'Paper Kite: The Oath', 'movie'), TIDE_POOL],
    title: async (id: string) => ({ title: TIDE_POOL, seasons: id === 'tmdb:tv:5' ? [season('s1', 1, 'tmdb:tv:5'), season('s2', 2, 'tmdb:tv:5')] : [] }) as unknown as TitleDetail,
  };
  const owner = { nas, tmdb: false, onChanged } as unknown as OwnerFiling;
  render(<DiscListingsPanel owner={owner} disc={DISC} title={current} label="Lantern Road Vol.5" />);
  fireEvent.click(screen.getByRole('button', { name: 'Where Lantern Road Vol.5 is listed' }));
  return { setDiscListings, onChanged };
}

const SERIES_HELD: DiscListings = {
  own: { titleId: 'anilist:10', season: 1, label: 'Season 1', titleName: 'Lantern Road', fromMatch: false },
  listings: [{ titleId: 'anilist:10', season: 1, playlistId: null, episodes: { from: 1, to: 3 }, titleName: 'Lantern Road', found: 3 }],
  playlists: PLAYLISTS,
};

describe('where a disc is listed', () => {
  it('shows the own filing with its episodes, adds a season of a library series, and saves both rows', async () => {
    const { setDiscListings, onChanged } = setup({ held: SERIES_HELD });
    const [own] = await screen.findAllByTestId('listing-row');
    expect(own!.textContent).toContain('Lantern Road');
    expect(own!.textContent).toContain('Season 1');
    expect(own!.textContent).toContain('of 3');
    expect((within(own!).getByTestId('listing-from') as HTMLInputElement).value).toBe('1');
    expect((within(own!).getByTestId('listing-to') as HTMLInputElement).value).toBe('3');
    expect(within(own!).queryByTestId('listing-remove')).toBeNull();
    expect((screen.getByTestId('listings-save') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'tide' } });
    fireEvent.click(await screen.findByTestId('listing-pick-tmdb:tv:5'));
    const seasons = (await screen.findByTestId('listing-season')) as HTMLSelectElement;
    await waitFor(() => expect([...seasons.options].map((o) => o.textContent)).toEqual(['Choose a season', 'Season 1', 'Season 2']));
    fireEvent.change(seasons, { target: { value: '2' } });
    const rows = screen.getAllByTestId('listing-row');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain('Tide Pool Diaries');
    expect(rows[1]!.textContent).toContain('Season 2');
    fireEvent.change(within(rows[1]!).getByTestId('listing-what'), { target: { value: 'episodes' } });
    // a new series row has no count from the NAS yet
    expect(rows[1]!.textContent).not.toContain(' of ');
    fireEvent.change(within(rows[1]!).getByTestId('listing-from'), { target: { value: '1' } });
    fireEvent.change(within(rows[1]!).getByTestId('listing-to'), { target: { value: '2' } });
    fireEvent.change(within(rows[0]!).getByTestId('listing-to'), { target: { value: '1' } });

    fireEvent.click(screen.getByTestId('listings-save'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(setDiscListings).toHaveBeenCalledWith('VOL5', [
      { titleId: 'anilist:10', season: 1, playlistId: null, episodes: { from: 1, to: 1 } },
      { titleId: 'tmdb:tv:5', season: 2, playlistId: null, episodes: { from: 1, to: 2 } },
    ]);
    expect(screen.queryByTestId('listings-panel')).toBeNull();
  });

  it('keeps the panel open on a row past what its season finds, with the count from the NAS', async () => {
    const { setDiscListings, onChanged } = setup({
      held: SERIES_HELD,
      answer: (listings) => ({ ...SERIES_HELD, listings: listings.map((l) => ({ ...l, titleName: l.titleId === 'tmdb:tv:5' ? 'Tide Pool Diaries' : 'Lantern Road', found: 3 })) }),
    });
    await screen.findAllByTestId('listing-row');
    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'tide' } });
    fireEvent.click(await screen.findByTestId('listing-pick-tmdb:tv:5'));
    await waitFor(() => expect((screen.getByTestId('listing-season') as HTMLSelectElement).options).toHaveLength(3));
    fireEvent.change(screen.getByTestId('listing-season'), { target: { value: '2' } });
    const added = screen.getAllByTestId('listing-row')[1]!;
    fireEvent.change(within(added).getByTestId('listing-what'), { target: { value: 'episodes' } });
    fireEvent.change(within(added).getByTestId('listing-to'), { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('listings-save'));
    await waitFor(() => expect(setDiscListings).toHaveBeenCalled());
    expect(await screen.findByText('This season finds only 3 episodes on this disc')).toBeTruthy();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByTestId('listings-panel')).toBeTruthy();
    expect((screen.getByTestId('listings-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('says an older NAS needs an update', async () => {
    setup({ held: new NasHttpError(404, null) });
    expect(await screen.findByText('The NAS needs an update to list a disc in more than one place.')).toBeTruthy();
  });

  it('offers a film disc its playlists, never episodes, adds a film from AniList, and clears the places', async () => {
    const held: DiscListings = {
      own: { titleId: 'anilist:1', season: null, label: null, titleName: 'Paper Kite: The Vow', fromMatch: false },
      listings: [{ titleId: 'anilist:2', season: null, playlistId: null, episodes: null, titleName: 'Paper Kite: The Oath', found: null }],
      playlists: PLAYLISTS,
    };
    const { setDiscListings } = setup({ held, current: { id: 'anilist:1', name: 'Paper Kite: The Vow', season: null, seasonLabel: null } });
    const selects = (await screen.findAllByTestId('listing-playlist')) as HTMLSelectElement[];
    expect(selects).toHaveLength(2);
    expect(screen.queryByTestId('listing-what')).toBeNull();
    expect([...selects[0]!.options].map((o) => o.textContent)).toEqual(['The whole disc, from its menu', '00000 · 3 h 14 min · 30 chapters', '00002 · 1 h 39 min · 15 chapters']);
    fireEvent.change(selects[0]!, { target: { value: '00002' } });
    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'feast' } });
    fireEvent.click(screen.getByTestId('listing-lookup'));
    fireEvent.click(await screen.findByTestId('listing-pick-anilist:9'));
    fireEvent.click(screen.getByTestId('listings-save'));
    await waitFor(() => expect(setDiscListings).toHaveBeenCalledTimes(1));
    expect(setDiscListings).toHaveBeenLastCalledWith('VOL5', [
      { titleId: 'anilist:1', season: null, playlistId: '00002', episodes: null },
      { titleId: 'anilist:2', season: null, playlistId: null, episodes: null },
      { titleId: 'anilist:9', season: null, playlistId: null, episodes: null },
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Where Lantern Road Vol.5 is listed' }));
    fireEvent.click(await screen.findByTestId('listings-clear'));
    await waitFor(() => expect(setDiscListings).toHaveBeenLastCalledWith('VOL5', []));
  });
});
