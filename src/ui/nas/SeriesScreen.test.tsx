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
const season = (id: string, number: number, seasonNumber: number | null, part: number | null, label = 'Ember Blade', joins: number | null = null): SeasonDetail => ({
  id, label, number, seasonNumber, part, joins: joins === null ? null : { season: joins }, prequelId: null, seriesId: 'anilist:11', discs: [], episodes: null, extras: [],
});
const DETAIL: TitleDetail = {
  title: TITLE, banner: null, related: [], extras: [], seriesId: TITLE.id, splitFrom: null, joinedWith: null,
  seasons: [season('anilist:11#season', 1, 1, null), season('anilist:12#season', 2, 2, 1, 'Ember Blade Part 1', 1), season('anilist:13#season', 3, 2, 2, 'Ember Blade Part 2', 2)],
};

function show(owner: boolean, setSeasonLink = vi.fn(async () => {}), onChanged = vi.fn(), detail = DETAIL, setSeriesLink = vi.fn(async () => {}), onTitle = vi.fn()): { setSeasonLink: typeof setSeasonLink; onChanged: typeof onChanged; setSeriesLink: typeof setSeriesLink; onTitle: typeof onTitle } {
  const nas = { admin: { setSeasonLink, setSeriesLink } } as unknown as NasClient;
  render(
    <SeriesScreen nas={nas} detail={detail} onBack={() => {}} onSeason={() => {}} onExtras={() => {}} onTitle={onTitle} onOpen={() => {}}
      owner={owner ? { nas, tmdb: false, onChanged } : undefined} />,
  );
  return { setSeasonLink, onChanged, setSeriesLink, onTitle };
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

  it('names the season the link joins, not the row above, when the prequel has no disc', async () => {
    // places 1 and 3 have discs; place 3's prequel (place 2, Season 2) has none, so the row above is Season 1
    const gap: TitleDetail = { ...DETAIL, seasons: [season('anilist:11#season', 1, 1, null), season('anilist:13#season', 3, 3, null, 'Ember Blade Season 3', 2)] };
    const { setSeasonLink } = show(true, undefined, undefined, gap);
    fireEvent.click(screen.getAllByTestId('season-link-menu').find((b) => b.getAttribute('data-menu-id') === 'anilist:13')!);
    expect(screen.queryByRole('menuitem', { name: 'Part of Season 1' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Part of Season 2' }));
    await waitFor(() => expect(setSeasonLink).toHaveBeenCalledWith('anilist:13', 'part'));
  });

  it('offers no row menu where a link would do nothing', () => {
    // the first season has no prequel; on an incomplete chain the NAS sends no joins for any row
    const plain: TitleDetail = { ...DETAIL, seasons: [season('anilist:11#season', 1, 1, null), season('anilist:13#season', 3, 3, null, 'Ember Blade Season 3')] };
    show(true, undefined, undefined, plain);
    expect(screen.queryAllByTestId('season-link-menu')).toHaveLength(0);
  });
});

const KILN: TitleSummary = { ...TITLE, id: 'anilist:500', names: { english: 'Kiln Road', romaji: null, native: null, synonyms: [], display: null } };
const TIDE: TitleSummary = { ...TITLE, id: 'anilist:600~split', names: { english: 'Tide Bell Academy', romaji: null, native: null, synonyms: [], display: null } };
const SPLIT: TitleDetail = {
  ...DETAIL, title: TIDE, seriesId: 'anilist:500',
  splitFrom: { titleId: KILN.id, titleName: 'Kiln Road', key: 'anilist:501>anilist:600' },
  seasons: [season('anilist:600#season', 1, 1, null, 'Tide Bell Academy')],
};

describe('a split-off title', () => {
  it('shows Split from <other> with Same show for an owner', async () => {
    const { setSeriesLink, onChanged, onTitle } = show(true, undefined, undefined, SPLIT);
    expect(screen.getByTestId('split-line').textContent).toContain('Split from Kiln Road');
    fireEvent.click(screen.getByTestId('same-show'));
    await waitFor(() => expect(setSeriesLink).toHaveBeenCalledWith('anilist:501>anilist:600', 'same-show'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(onTitle).toHaveBeenCalledWith('anilist:500');
  });

  it('shows a viewer the line without the button, linking to the other title', () => {
    const { onTitle } = show(false, undefined, undefined, SPLIT);
    expect(screen.getByTestId('split-line').textContent).toContain('Split from Kiln Road');
    expect(screen.queryByTestId('same-show')).toBeNull();
    fireEvent.click(screen.getByTestId('split-from'));
    expect(onTitle).toHaveBeenCalledWith('anilist:500');
  });

  it('shows the error when Same show fails', async () => {
    show(true, undefined, undefined, SPLIT, vi.fn(async () => { throw new Error('The NAS is unreachable.'); }));
    fireEvent.click(screen.getByTestId('same-show'));
    expect((await screen.findByRole('alert')).textContent).toContain('unreachable');
  });

  it('names the other side as text when it has no title, and stays after Same show', async () => {
    const lone: TitleDetail = { ...SPLIT, splitFrom: { ...SPLIT.splitFrom!, titleId: null } };
    const { setSeriesLink, onChanged, onTitle } = show(true, undefined, undefined, lone);
    expect(screen.getByTestId('split-line').textContent).toContain('Split from Kiln Road');
    expect(screen.queryByTestId('split-from')).toBeNull();
    expect(screen.getByTestId('split-from-name').textContent).toBe('Kiln Road');
    fireEvent.click(screen.getByTestId('same-show'));
    await waitFor(() => expect(setSeriesLink).toHaveBeenCalledWith('anilist:501>anilist:600', 'same-show'));
    // the title is fetched again where it is; the library leaves it if it answers 404
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(onTitle).not.toHaveBeenCalled();
  });

  it('shows no line on a title that is not split', () => {
    show(true);
    expect(screen.queryByTestId('split-line')).toBeNull();
  });
});

describe('the season row menu', () => {
  const withPrequel = (prequelId: string | null): TitleDetail => ({ ...DETAIL, seasons: [{ ...season('anilist:600#season', 2, 2, null, 'Tide Bell Academy'), prequelId }] });

  it('offers Split off as its own title and PUTs spin-off for the link key', async () => {
    const { setSeriesLink, onChanged } = show(true, undefined, undefined, withPrequel('anilist:501'));
    fireEvent.click(screen.getByTestId('season-link-menu'));
    expect(screen.queryByRole('menuitem', { name: 'Its own season' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Split off as its own title' }));
    await waitFor(() => expect(setSeriesLink).toHaveBeenCalledWith('anilist:501>anilist:600', 'spin-off'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('does not offer it without a prequelId', () => {
    show(true, undefined, undefined, DETAIL);
    fireEvent.click(screen.getAllByTestId('season-link-menu')[0]!);
    expect(screen.queryByRole('menuitem', { name: 'Split off as its own title' })).toBeNull();
  });
});

describe('related', () => {
  it('lists the other split title', () => {
    show(false, undefined, undefined, { ...DETAIL, related: [{ ...TIDE, kind: 'series' }] });
    const row = screen.getByTestId('related-row');
    expect(row.getAttribute('data-title-id')).toBe('anilist:600~split');
    expect(row.textContent).toContain('Tide Bell Academy');
  });
});
