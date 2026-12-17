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
  readonly seasons?: readonly SeasonDetail[];
  readonly library?: readonly TitleSummary[];
  readonly tmdb?: boolean;
  readonly lookup?: (q: string, source: string) => Promise<TitleSummary[]>;
}

function setup({ held, answer, current = { id: 'anilist:10', name: 'Lantern Road', season: 1, seasonLabel: 'Season 1' }, seasons, library, tmdb = false, lookup }: Fakes) {
  const setDiscListings = vi.fn(async (_id: string, listings: readonly DiscListing[]) => (answer ? answer(listings) : (held as DiscListings)));
  const onChanged = vi.fn();
  const nas = {
    admin: {
      discListings: async () => {
        if (held instanceof Error) throw held;
        return held;
      },
      setDiscListings,
      lookup: lookup ?? (async () => [summary('anilist:9', 'Paper Kite: The Feast', 'movie')]),
      anilistSeasons: async () => 'not-found',
    },
    titles: async () => library ?? [summary('anilist:1', 'Paper Kite: The Vow', 'movie'), summary('anilist:2', 'Paper Kite: The Oath', 'movie'), TIDE_POOL],
    title: async (id: string) => ({ title: TIDE_POOL, seasons: seasons ?? (id === 'tmdb:tv:5' ? [season('s1', 1, 'tmdb:tv:5'), season('s2', 2, 'tmdb:tv:5')] : []) }) as unknown as TitleDetail,
  };
  const owner = { nas, tmdb, onChanged } as unknown as OwnerFiling;
  render(<DiscListingsPanel owner={owner} disc={DISC} title={current} label="Lantern Road Vol.5" />);
  fireEvent.click(screen.getByRole('button', { name: 'Where Lantern Road Vol.5 is listed' }));
  return { setDiscListings, onChanged };
}

/** Picks a season in the add-a-place list by the label it shows. */
function chooseSeason(label: string): void {
  const select = screen.getByTestId('listing-season') as HTMLSelectElement;
  const option = [...select.options].find((o) => o.textContent === label);
  if (!option) throw new Error(`no season ${label}`);
  fireEvent.change(select, { target: { value: option.value } });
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
    chooseSeason('Season 2');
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
    chooseSeason('Season 2');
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

  it('keeps the panel open on a share the NAS can\'t count in its season', async () => {
    const { setDiscListings, onChanged } = setup({
      held: SERIES_HELD,
      answer: (listings) => ({ ...SERIES_HELD, listings: listings.map((l) => ({ ...l, titleName: 'Tide Pool Diaries', found: l.titleId === 'tmdb:tv:5' ? null : 3 })) }),
    });
    await screen.findAllByTestId('listing-row');
    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'tide' } });
    fireEvent.click(await screen.findByTestId('listing-pick-tmdb:tv:5'));
    await waitFor(() => expect((screen.getByTestId('listing-season') as HTMLSelectElement).options).toHaveLength(3));
    chooseSeason('Season 2');
    const added = screen.getAllByTestId('listing-row')[1]!;
    fireEvent.change(within(added).getByTestId('listing-what'), { target: { value: 'episodes' } });
    fireEvent.change(within(added).getByTestId('listing-to'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('listings-save'));
    await waitFor(() => expect(setDiscListings).toHaveBeenCalled());
    expect(await screen.findByText("The NAS can't tell this disc's episodes in this season.")).toBeTruthy();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByTestId('listings-panel')).toBeTruthy();
    expect((screen.getByTestId('listings-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes after saving a share whose title the NAS is still looking up', async () => {
    const { setDiscListings, onChanged } = setup({
      held: SERIES_HELD,
      // the NAS answers the new title's listing without a count until its matching run ends
      answer: (listings) => ({ ...SERIES_HELD, listings: listings.map((l) => (l.titleId === 'tmdb:tv:5' ? { ...l, titleName: null } : { ...l, titleName: 'Lantern Road', found: 3 })) }),
    });
    await screen.findAllByTestId('listing-row');
    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'tide' } });
    fireEvent.click(await screen.findByTestId('listing-pick-tmdb:tv:5'));
    await waitFor(() => expect((screen.getByTestId('listing-season') as HTMLSelectElement).options).toHaveLength(3));
    chooseSeason('Season 2');
    const added = screen.getAllByTestId('listing-row')[1]!;
    fireEvent.change(within(added).getByTestId('listing-what'), { target: { value: 'episodes' } });
    fireEvent.change(within(added).getByTestId('listing-to'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('listings-save'));
    await waitFor(() => expect(setDiscListings).toHaveBeenCalled());
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.queryByTestId('listings-panel')).toBeNull();
  });

  it('opens the own filing\'s share at every episode its season finds, before any listing narrows it', async () => {
    setup({ held: { own: { ...SERIES_HELD.own!, found: 3 }, listings: [], playlists: PLAYLISTS } });
    const [own] = await screen.findAllByTestId('listing-row');
    expect(within(own!).queryByTestId('listing-from')).toBeNull();
    fireEvent.change(within(own!).getByTestId('listing-what'), { target: { value: 'episodes' } });
    expect((within(own!).getByTestId('listing-from') as HTMLInputElement).value).toBe('1');
    expect((within(own!).getByTestId('listing-to') as HTMLInputElement).value).toBe('3');
    expect(own!.textContent).toContain('of 3');
    expect(screen.queryByTestId('listing-problem')).toBeNull();
  });

  it('adds the season of the series picked on a joined title, whose series repeat season numbers', async () => {
    const joined = summary('anilist:40', 'Starfall Wanderer', 'series');
    const { setDiscListings } = setup({
      held: SERIES_HELD,
      library: [joined],
      seasons: [season('j1', 1, 'anilist:40'), { ...season('j2', 1, 'anilist:50'), seasonNumber: 2 } as SeasonDetail],
    });
    await screen.findAllByTestId('listing-row');
    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'starfall' } });
    fireEvent.click(await screen.findByTestId('listing-pick-anilist:40'));
    await waitFor(() => expect((screen.getByTestId('listing-season') as HTMLSelectElement).options).toHaveLength(3));
    chooseSeason('Season 2');
    fireEvent.click(screen.getByTestId('listings-save'));
    await waitFor(() => expect(setDiscListings).toHaveBeenCalled());
    expect(setDiscListings).toHaveBeenCalledWith('VOL5', [
      { titleId: 'anilist:10', season: 1, playlistId: null, episodes: { from: 1, to: 3 } },
      { titleId: 'anilist:50', season: 1, playlistId: null, episodes: null },
    ]);
  });

  it('names a typed place of an AniList series whose chain the NAS could not list by its position', async () => {
    setup({ held: SERIES_HELD, library: [summary('anilist:60', 'Lantern Road Again', 'series')] });
    await screen.findAllByTestId('listing-row');
    fireEvent.change(screen.getByTestId('listing-search'), { target: { value: 'again' } });
    fireEvent.click(await screen.findByTestId('listing-pick-anilist:60'));
    fireEvent.change(await screen.findByTestId('listing-season-number'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add this season' }));
    expect(screen.getAllByTestId('listing-row')[1]!.textContent).toContain('Position 3 in the AniList chain');
  });

  it('says an older NAS needs an update', async () => {
    setup({ held: new NasHttpError(404, null) });
    expect(await screen.findByText('The NAS needs an update to list a disc in more than one place.')).toBeTruthy();
  });

  it('asks the NAS for one source at a time, as it allows one lookup a device', async () => {
    const held: DiscListings = { own: { titleId: 'anilist:1', season: null, label: null, titleName: 'Paper Kite: The Vow', fromMatch: false }, listings: [], playlists: PLAYLISTS };
    let inFlight = 0;
    const lookup = async (_q: string, source: string): Promise<TitleSummary[]> => {
      if (inFlight > 0) throw new Error('The NAS answered 429 (lookup-busy).');
      inFlight++;
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return source === 'anilist' ? [summary('anilist:9', 'Paper Kite: The Feast', 'movie')] : [summary('tmdb:movie:7', 'Ember Blade: The Feast', 'movie')];
    };
    setup({ held, current: { id: 'anilist:1', name: 'Paper Kite: The Vow', season: null, seasonLabel: null }, tmdb: true, lookup });
    fireEvent.change(await screen.findByTestId('listing-search'), { target: { value: 'feast' } });
    fireEvent.click(screen.getByTestId('listing-lookup'));
    expect(await screen.findByTestId('listing-pick-anilist:9')).toBeTruthy();
    expect(await screen.findByTestId('listing-pick-tmdb:movie:7')).toBeTruthy();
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
