// SPDX-License-Identifier: LGPL-3.0-or-later
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DiscFilms, DiscRef, TitleSummary } from '@seikou/nas/nas-api';
import { DiscFilmsPanel } from './DiscFilmsPanel';
import type { OwnerFiling } from './FileDifferently';

afterEach(cleanup);

// Every title here is made up.
const movie = (id: string, english: string): TitleSummary =>
  ({ id, kind: 'movie', names: { display: null, english, romaji: null, native: null, synonyms: [] }, poster: null, year: 2020, discs: 1 }) as unknown as TitleSummary;
const DISC: DiscRef = { discId: 'BOTH', root: 'media5', folder: 'Paper Kite Films', displayName: null, dynamicRange: null };
const PLAYLISTS = [{ id: '00000', durationS: 11640, chapters: 30 }, { id: '00002', durationS: 5940, chapters: 15 }, { id: '00001', durationS: 5700, chapters: 17 }];

function setup(held: DiscFilms) {
  const setDiscFilms = vi.fn(async () => held);
  const onChanged = vi.fn();
  const nas = { admin: { discFilms: async () => held, setDiscFilms, lookup: async () => [movie('anilist:9', 'Paper Kite: The Feast')] }, titles: async () => [movie('anilist:1', 'Paper Kite: The Vow'), movie('anilist:2', 'Paper Kite: The Oath')] };
  const owner = { nas, tmdb: false, onChanged } as unknown as OwnerFiling;
  render(<DiscFilmsPanel owner={owner} disc={DISC} title={{ id: 'anilist:1', name: 'Paper Kite: The Vow' }} label="Paper Kite Films" />);
  fireEvent.click(screen.getByTestId('disc-films'));
  return { setDiscFilms, onChanged };
}

describe('films on a disc', () => {
  it('starts with the movie on screen, adds another from the library, and saves both as the whole disc', async () => {
    const { setDiscFilms, onChanged } = setup({ films: [], playlists: PLAYLISTS });
    await waitFor(() => expect(screen.getAllByTestId('film-row')).toHaveLength(1));
    expect((screen.getByTestId('films-save') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('film-search'), { target: { value: 'oath' } });
    fireEvent.click(await screen.findByTestId('film-pick-anilist:2'));
    expect(screen.getAllByTestId('film-row')).toHaveLength(2);
    fireEvent.click(screen.getByTestId('films-save'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(setDiscFilms).toHaveBeenCalledWith('BOTH', [{ titleId: 'anilist:1', playlistId: null }, { titleId: 'anilist:2', playlistId: null }]);
    expect(screen.queryByTestId('films-panel')).toBeNull();
  });

  it('saves the playlist picked for a film, finds a movie outside the library, and clears the films', async () => {
    const held: DiscFilms = { films: [{ titleId: 'anilist:1', titleName: 'Paper Kite: The Vow', playlistId: null }, { titleId: 'anilist:2', titleName: 'Paper Kite: The Oath', playlistId: null }], playlists: PLAYLISTS };
    const { setDiscFilms } = setup(held);
    const selects = (await screen.findAllByTestId('film-playlist')) as HTMLSelectElement[];
    expect([...selects[1]!.options].map((o) => o.textContent)).toEqual(['The whole disc, from its menu', '00000 · 3 h 14 min · 30 chapters', '00002 · 1 h 39 min · 15 chapters', '00001 · 1 h 35 min · 17 chapters']);
    fireEvent.change(selects[1]!, { target: { value: '00002' } });
    fireEvent.change(screen.getByTestId('film-search'), { target: { value: 'feast' } });
    fireEvent.click(screen.getByTestId('film-lookup'));
    fireEvent.click(await screen.findByTestId('film-pick-anilist:9'));
    fireEvent.click(screen.getByTestId('films-save'));
    await waitFor(() => expect(setDiscFilms).toHaveBeenCalledTimes(1));
    expect(setDiscFilms).toHaveBeenLastCalledWith('BOTH', [{ titleId: 'anilist:1', playlistId: null }, { titleId: 'anilist:2', playlistId: '00002' }, { titleId: 'anilist:9', playlistId: null }]);

    fireEvent.click(screen.getByTestId('disc-films'));
    fireEvent.click(await screen.findByTestId('films-clear'));
    await waitFor(() => expect(setDiscFilms).toHaveBeenLastCalledWith('BOTH', []));
  });
});
