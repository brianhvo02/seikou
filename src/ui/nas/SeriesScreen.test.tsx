// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { NasClient } from './nas-client';
import { SeriesScreen } from './SeriesScreen';

afterEach(cleanup);

const TITLE: TitleSummary = {
  id: 'anilist:1', kind: 'series', names: { english: 'Ember Blade', romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2020, seasons: 2, discs: 3, addedAt: 1, own: false,
};
const season = (id: string, number: number, seasonNumber: number | null, part: number | null, label = 'Ember Blade'): SeasonDetail => ({
  id, label, number, seasonNumber, part, discs: [], episodes: null, extras: [],
});
const DETAIL: TitleDetail = {
  title: TITLE, banner: null, related: [], extras: [],
  seasons: [season('anilist:11#season', 1, 1, null), season('anilist:12#season', 2, 2, 1, 'Ember Blade Part 1'), season('anilist:13#season', 3, 2, 2, 'Ember Blade Part 2')],
};

function show(owner: boolean, setSeasonLink = vi.fn(async () => {}), onChanged = vi.fn()): { setSeasonLink: typeof setSeasonLink; onChanged: typeof onChanged } {
  const nas = { admin: { setSeasonLink } } as unknown as NasClient;
  render(
    <SeriesScreen nas={nas} detail={DETAIL} onBack={() => {}} onSeason={() => {}} onExtras={() => {}} onTitle={() => {}} onOpen={() => {}}
      owner={owner ? { nas, tmdb: false, onChanged } : undefined} />,
  );
  return { setSeasonLink, onChanged };
}

describe('seasons with parts', () => {
  it('renders a season heading over its parts', () => {
    show(false);
    const groups = screen.getAllByTestId('season-group');
    expect(groups).toHaveLength(1);
    const rows = within(groups[0]!).getAllByTestId('season-row');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Part 1'), expect.stringContaining('Part 2')]);
    expect(rows[0]!.textContent).toContain('Ember Blade Part 1');
    expect(within(groups[0]!).getByRole('heading', { level: 3 }).textContent).toBe('Season 2');
    expect(screen.getAllByTestId('season-row')).toHaveLength(3);
  });

  it('shows no row menu to a guest', () => {
    show(false);
    expect(screen.queryAllByTestId('season-link-menu')).toHaveLength(0);
  });

  it('owner menu offers Part of Season N and Its own season', async () => {
    const { setSeasonLink, onChanged } = show(true);
    const second = screen.getAllByTestId('season-link-menu').find((b) => b.getAttribute('data-menu-id') === 'anilist:13')!;
    fireEvent.click(second);
    expect(screen.getByRole('menuitem', { name: 'Part of Season 2' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Its own season' }));
    await waitFor(() => expect(setSeasonLink).toHaveBeenCalledWith('anilist:13', 'season'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('closes the menu with Escape', () => {
    show(true);
    fireEvent.click(screen.getAllByTestId('season-link-menu')[1]!);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
