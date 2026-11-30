// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SeasonLinkItem, SeasonLinks, SeriesLinkItem, SeriesLinks } from '@seikou/nas/nas-api';
import { SeasonLinksSection } from './SeasonLinksSection';
import { NasHttpError } from './nas-client';

afterEach(cleanup);

const conflict: SeasonLinkItem = {
  titleId: 'anilist:1',
  titleName: 'Ember Blade',
  prequel: { id: 'anilist:1', name: 'Ember Blade Season 3', label: { season: 3, part: null } },
  entry: { id: 'anilist:2', name: 'Ember Blade Season 3 Part 2', label: { season: 4, part: 2 } },
  tmdb: { prequel: { tv: 77, season: 3 }, entry: { tv: 77, season: 3 } },
  mapping: 'same',
  marker: 'Part 2',
  owner: null,
};

const noSeries = { seriesLinks: async (): Promise<SeriesLinks> => ({ suggested: [], decided: [] }), setSeriesLink: async () => {} };

function fake(state: SeasonLinks) {
  let current = state;
  const setSeasonLink = vi.fn(async (id: string, as: 'part' | 'season' | null) => {
    const all = [...current.conflicts, ...current.decided];
    const it = all.find((x) => x.entry.id === id)!;
    const moved = { ...it, owner: as };
    current = {
      conflicts: as === null ? [moved] : [],
      decided: as === null ? [] : [moved],
    };
  });
  const seasonLinks = vi.fn(async () => current);
  return { setSeasonLink, seasonLinks, ...noSeries };
}

it('lists a conflict with its signals and two buttons, and a click saves it and moves it to Decided', async () => {
  const admin = fake({ conflicts: [conflict], decided: [] });
  render(<SeasonLinksSection nas={{ admin }} />);
  expect((await screen.findByTestId('season-link')).textContent).toContain('Ember Blade Season 3 → Ember Blade Season 3 Part 2');
  expect(screen.getByTestId('season-link-signals').textContent).toBe('TMDB: same season · Name: “Part 2”');
  expect(screen.getByTestId('season-link-part').textContent).toBe('Part of Season 3');
  expect(screen.getByTestId('season-link-season').textContent).toBe('Its own season');
  fireEvent.click(screen.getByTestId('season-link-part'));
  await waitFor(() => expect(screen.getByText('Nothing to check')).toBeTruthy());
  expect(admin.setSeasonLink).toHaveBeenCalledWith('anilist:2', 'part');
  const decided = screen.getByTestId('season-links-decided') as HTMLDetailsElement;
  expect(decided.open).toBe(false);
  expect(decided.textContent).toContain('Ember Blade Season 3 Part 2');
});

it('undoes a decided link with null', async () => {
  const admin = fake({ conflicts: [], decided: [{ ...conflict, owner: 'season' }] });
  render(<SeasonLinksSection nas={{ admin }} />);
  fireEvent.click(await screen.findByTestId('season-link-undo'));
  await waitFor(() => expect(admin.setSeasonLink).toHaveBeenCalledWith('anilist:2', null));
  await waitFor(() => expect(screen.getAllByTestId('season-link-part')).toHaveLength(1));
});

it('shows Nothing to check for an empty list and an error when a save fails', async () => {
  const empty = { ...noSeries, seasonLinks: async () => ({ conflicts: [], decided: [] }), setSeasonLink: async () => {} };
  render(<SeasonLinksSection nas={{ admin: empty }} />);
  expect(await screen.findByText('Nothing to check')).toBeTruthy();
  cleanup();
  const admin = {
    ...noSeries,
    seasonLinks: async () => ({ conflicts: [conflict], decided: [] }),
    setSeasonLink: async () => {
      throw new Error('boom');
    },
  };
  render(<SeasonLinksSection nas={{ admin }} />);
  fireEvent.click(await screen.findByTestId('season-link-season'));
  expect((await screen.findByTestId('season-links-error')).textContent).toBe("Couldn't save the season link: boom");
});

it('offers the opposite choice on a decided link and keeps a conflict whose save failed', async () => {
  const admin = fake({ conflicts: [], decided: [{ ...conflict, owner: 'season' }] });
  render(<SeasonLinksSection nas={{ admin }} />);
  await screen.findByTestId('season-links-decided');
  expect(screen.getByTestId('season-link-change').textContent).toBe('Part of Season 3');
  fireEvent.click(screen.getByTestId('season-link-change'));
  await waitFor(() => expect(admin.setSeasonLink).toHaveBeenCalledWith('anilist:2', 'part'));
  cleanup();
  const partDecided = fake({ conflicts: [], decided: [{ ...conflict, owner: 'part' }] });
  render(<SeasonLinksSection nas={{ admin: partDecided }} />);
  await screen.findByTestId('season-links-decided');
  expect(screen.getByTestId('season-link-change').textContent).toBe('Its own season');
  fireEvent.click(screen.getByTestId('season-link-change'));
  await waitFor(() => expect(partDecided.setSeasonLink).toHaveBeenCalledWith('anilist:2', 'season'));
});

it('keeps the item in conflicts when the save fails, and says so when only the reload fails', async () => {
  const failing = {
    ...noSeries,
    seasonLinks: async () => ({ conflicts: [conflict], decided: [] }),
    setSeasonLink: async () => {
      throw new Error('boom');
    },
  };
  render(<SeasonLinksSection nas={{ admin: failing }} />);
  fireEvent.click(await screen.findByTestId('season-link-part'));
  await screen.findByTestId('season-links-error');
  expect(screen.getAllByTestId('season-link')).toHaveLength(1);
  cleanup();
  let calls = 0;
  const reload = {
    ...noSeries,
    seasonLinks: async () => {
      if (calls++ > 0) throw new Error('offline');
      return { conflicts: [conflict], decided: [] };
    },
    setSeasonLink: async () => {},
  };
  render(<SeasonLinksSection nas={{ admin: reload }} />);
  fireEvent.click(await screen.findByTestId('season-link-part'));
  expect((await screen.findByTestId('season-links-error')).textContent).toBe("Saved, but couldn't reload the list: offline");
});

const spin: SeriesLinkItem = {
  key: 'anilist:501>anilist:600',
  prequel: { id: 'anilist:501', name: 'Kiln Road Final', titleId: 'anilist:500', titleName: 'Kiln Road' },
  entry: { id: 'anilist:600', name: 'Tide Bell Academy', titleId: 'anilist:500', titleName: 'Kiln Road' },
  namesUnrelated: true,
  tmdbDifferent: true,
  reversedDates: false,
  gapYears: 2,
  split: false,
  owner: null,
};

function fakeSeries(state: SeriesLinks) {
  let current = state;
  const setSeriesLink = vi.fn(async (key: string, as: 'spin-off' | 'same-show' | null) => {
    const it = [...current.suggested, ...current.decided].find((x) => x.key === key)!;
    const moved = { ...it, owner: as };
    current = { suggested: as === null ? [moved] : [], decided: as === null ? [] : [moved] };
  });
  const seriesLinks = vi.fn(async () => current);
  return { seasonLinks: async () => ({ conflicts: [], decided: [] }), setSeasonLink: async () => {}, seriesLinks, setSeriesLink };
}

it('lists suggested spin-offs', async () => {
  render(<SeasonLinksSection nas={{ admin: fakeSeries({ suggested: [spin], decided: [] }) }} />);
  const row = await screen.findByTestId('series-link');
  expect(row.textContent).toContain('Kiln Road Final → Tide Bell Academy');
  expect(screen.getByTestId('series-link-signals').textContent).toBe('Names unrelated · TMDB: different shows');
  expect(screen.getByTestId('series-link-state').textContent).toBe('Kept as one show');
  expect(screen.getByTestId('series-link-spin-off').textContent).toBe('Spin-off');
  expect(screen.getByTestId('series-link-same-show').textContent).toBe('Same show');
});

it('says a suggested link the rule split is split now', async () => {
  render(<SeasonLinksSection nas={{ admin: fakeSeries({ suggested: [{ ...spin, split: true, entry: { ...spin.entry, titleId: 'anilist:600~split', titleName: 'Tide Bell Academy' } }], decided: [] }) }} />);
  await screen.findByTestId('series-link');
  expect(screen.getByTestId('series-link-state').textContent).toBe('Split now');
});

it('a click PUTs and moves the row to Decided', async () => {
  const admin = fakeSeries({ suggested: [spin], decided: [] });
  render(<SeasonLinksSection nas={{ admin }} />);
  fireEvent.click(await screen.findByTestId('series-link-spin-off'));
  await waitFor(() => expect(screen.queryByTestId('series-link')).toBeNull());
  expect(admin.setSeriesLink).toHaveBeenCalledWith('anilist:501>anilist:600', 'spin-off');
  const decided = screen.getByTestId('series-links-decided') as HTMLDetailsElement;
  expect(decided.open).toBe(false);
  expect(decided.textContent).toContain('Kiln Road Final → Tide Bell Academy');
});

it('a decided row can be switched or undone', async () => {
  const admin = fakeSeries({ suggested: [], decided: [{ ...spin, owner: 'spin-off', split: true }] });
  render(<SeasonLinksSection nas={{ admin }} />);
  await screen.findByTestId('series-links-decided');
  expect(screen.getByTestId('series-link-change').textContent).toBe('Same show');
  fireEvent.click(screen.getByTestId('series-link-change'));
  await waitFor(() => expect(admin.setSeriesLink).toHaveBeenCalledWith('anilist:501>anilist:600', 'same-show'));
  await waitFor(() => expect(screen.getByTestId('series-link-change').textContent).toBe('Spin-off'));
  fireEvent.click(screen.getByTestId('series-link-undo'));
  await waitFor(() => expect(admin.setSeriesLink).toHaveBeenLastCalledWith('anilist:501>anilist:600', null));
  await waitFor(() => expect(screen.getByTestId('series-link')).toBeTruthy());
});

it('an empty spin-off list shows Nothing to check, and a failed save shows an error', async () => {
  render(<SeasonLinksSection nas={{ admin: fakeSeries({ suggested: [], decided: [] }) }} />);
  expect(await screen.findByTestId('series-links-empty')).toBeTruthy();
  cleanup();
  const admin = { ...fakeSeries({ suggested: [spin], decided: [] }), setSeriesLink: async () => { throw new Error('boom'); } };
  render(<SeasonLinksSection nas={{ admin }} />);
  fireEvent.click(await screen.findByTestId('series-link-same-show'));
  expect((await screen.findByTestId('series-links-error')).textContent).toBe("Couldn't save the spin-off setting: boom");
  expect(screen.getAllByTestId('series-link')).toHaveLength(1);
});

it('shows a load failure for the spin-offs, hides the list on a 404, and shows it when Season parts 404s', async () => {
  const base = fakeSeries({ suggested: [], decided: [] });
  render(<SeasonLinksSection nas={{ admin: { ...base, seriesLinks: async () => { throw new Error('500'); } } }} />);
  expect((await screen.findByText("The spin-offs didn't load.")).tagName).toBe('P');
  cleanup();
  const gone = { ...base, seriesLinks: async () => { throw new NasHttpError(404, 'nope'); } };
  render(<SeasonLinksSection nas={{ admin: gone }} />);
  await screen.findByText('Nothing to check');
  expect(screen.queryByTestId('nas-series-links')).toBeNull();
  cleanup();
  const noSeason = { ...fakeSeries({ suggested: [spin], decided: [] }), seasonLinks: async () => { throw new NasHttpError(404, 'nope'); } };
  render(<SeasonLinksSection nas={{ admin: noSeason }} />);
  expect(await screen.findByTestId('series-link')).toBeTruthy();
});
