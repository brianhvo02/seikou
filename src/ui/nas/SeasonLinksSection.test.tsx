// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RereadingItem, Rereadings, SeasonLinkItem, SeasonLinks, SeriesJoinItem, SeriesJoins, SeriesLinkItem, SeriesLinks } from '@seikou/nas/nas-api';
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

/** The joins and re-filed discs lists, empty. */
const noJoins = {
  seriesJoins: async (): Promise<SeriesJoins> => ({ suggested: [], decided: [] }),
  setSeriesJoin: async () => {},
  rereadings: async (): Promise<Rereadings> => ({ automatic: [], suggested: [] }),
  setKeepAsFiled: async () => {},
  setChoice: async () => [],
};
const noSeries = { seriesLinks: async (): Promise<SeriesLinks> => ({ suggested: [], decided: [] }), setSeriesLink: async () => {}, ...noJoins };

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
  await waitFor(() => expect(screen.queryByTestId('season-link')).toBeNull());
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
  return { seasonLinks: async () => ({ conflicts: [], decided: [] }), setSeasonLink: async () => {}, seriesLinks, setSeriesLink, ...noJoins };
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

const join: SeriesJoinItem = {
  key: 'anilist:700~>anilist:702',
  earlier: { id: 'anilist:700', name: 'Willow Gate', titleName: 'Willow Gate' },
  later: { id: 'anilist:702', name: 'Willow Gate Season 2', titleName: 'Willow Gate Season 2' },
  via: ['Willow Gate: The Movie'],
  namesRelated: true,
  tmdbSame: null,
  datesInOrder: true,
  joined: false,
  owner: null,
};

function fakeJoins(state: SeriesJoins) {
  let current = state;
  const setSeriesJoin = vi.fn(async (key: string, as: 'same-show' | 'separate' | null) => {
    const it = [...current.suggested, ...current.decided].find((x) => x.key === key)!;
    const moved = { ...it, owner: as, joined: as === 'same-show' };
    current = { suggested: as === null ? [moved] : [], decided: as === null ? [] : [moved] };
  });
  const seriesJoins = vi.fn(async () => current);
  return { ...noSeries, seasonLinks: async () => ({ conflicts: [], decided: [] }), setSeasonLink: async () => {}, seriesJoins, setSeriesJoin };
}

it('Joined shows lists links with Same show / Separate shows', async () => {
  const admin = fakeJoins({ suggested: [join], decided: [] });
  render(<SeasonLinksSection nas={{ admin }} />);
  const row = await screen.findByTestId('series-join');
  expect(row.textContent).toContain('Willow Gate + Willow Gate Season 2');
  expect(screen.getByTestId('series-join-signals').textContent).toBe('Through Willow Gate: The Movie · Names related · Aired in order');
  expect(screen.getByTestId('series-join-state').textContent).toBe('Kept as two shows');
  fireEvent.click(screen.getByTestId('series-join-same-show'));
  await waitFor(() => expect(admin.setSeriesJoin).toHaveBeenCalledWith('anilist:700~>anilist:702', 'same-show'));
  await waitFor(() => expect(screen.queryByTestId('series-join')).toBeNull());
  const decided = screen.getByTestId('series-joins-decided') as HTMLDetailsElement;
  expect(decided.textContent).toContain('Same show');
  expect(screen.getByTestId('series-join-change').textContent).toBe('Separate shows');
  fireEvent.click(screen.getByTestId('series-join-change'));
  await waitFor(() => expect(admin.setSeriesJoin).toHaveBeenLastCalledWith('anilist:700~>anilist:702', 'separate'));
  fireEvent.click(await screen.findByTestId('series-join-undo'));
  await waitFor(() => expect(admin.setSeriesJoin).toHaveBeenLastCalledWith('anilist:700~>anilist:702', null));
  await waitFor(() => expect(screen.getByTestId('series-join')).toBeTruthy());
});

it('Joined shows: a joined suggestion says so, a failed save shows an error, a 404 hides the list', async () => {
  render(<SeasonLinksSection nas={{ admin: fakeJoins({ suggested: [{ ...join, joined: true }], decided: [] }) }} />);
  expect((await screen.findByTestId('series-join-state')).textContent).toBe('Joined now');
  cleanup();
  const failing = { ...fakeJoins({ suggested: [join], decided: [] }), setSeriesJoin: async () => { throw new Error('boom'); } };
  render(<SeasonLinksSection nas={{ admin: failing }} />);
  fireEvent.click(await screen.findByTestId('series-join-separate'));
  expect((await screen.findByTestId('series-joins-error')).textContent).toBe("Couldn't save the joined shows setting: boom");
  cleanup();
  render(<SeasonLinksSection nas={{ admin: { ...fakeJoins({ suggested: [], decided: [] }), seriesJoins: async () => { throw new NasHttpError(404, 'nope'); } } }} />);
  await screen.findByTestId('nas-series-links');
  expect(screen.queryByTestId('nas-series-joins')).toBeNull();
  cleanup();
  render(<SeasonLinksSection nas={{ admin: { ...fakeJoins({ suggested: [], decided: [] }), seriesJoins: async () => { throw new Error('500'); } } }} />);
  expect(await screen.findByText("The joined shows didn't load.")).toBeTruthy();
});

const place = (seriesId: string, place: number, titleName: string, season: number | null, part: number | null = null) => ({
  seriesId, place, titleId: seriesId, titleName, label: season === null ? null : { season, part },
});
const autoRead: RereadingItem = {
  discId: 'd1', folder: 'Willow Gate S2 Disc 1', disc: 1,
  filed: place('anilist:702', 2, 'Willow Gate', null),
  target: place('anilist:700', 2, 'Willow Gate', 2),
  reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate Season 2', automatic: true, suggestedSeason: null,
};
const suggestion: RereadingItem = {
  discId: 'd2', folder: 'Willow Gate S3 Box', disc: 2,
  filed: place('anilist:702', 3, 'Willow Gate', 3),
  target: place('anilist:702', 4, 'Willow Gate', 3, 2),
  reason: 'parts-changed', reasonText: 'Filed as Season 3 before seasons had parts', automatic: false, suggestedSeason: null,
};
const loose: RereadingItem = { ...suggestion, discId: 'd3', folder: 'Willow Gate Extra', target: null, suggestedSeason: 4 };

function fakeRereads(state: Rereadings) {
  let current = state;
  const setKeepAsFiled = vi.fn(async (discId: string, keep: boolean) => {
    if (keep) current = { automatic: current.automatic.filter((x) => x.discId !== discId), suggested: current.suggested.filter((x) => x.discId !== discId) };
  });
  const setChoice = vi.fn(async (discId: string) => {
    current = { ...current, suggested: current.suggested.filter((x) => x.discId !== discId) };
    return [];
  });
  const rereadings = vi.fn(async () => current);
  return { ...noSeries, seasonLinks: async () => ({ conflicts: [], decided: [] }), setSeasonLink: async () => {}, rereadings, setKeepAsFiled, setChoice };
}

it('Re-filed discs lists automatic ones with Keep as filed and suggestions with Move it / Keep as filed', async () => {
  const admin = fakeRereads({ automatic: [autoRead], suggested: [suggestion, loose] });
  render(<SeasonLinksSection nas={{ admin }} />);
  const auto = await screen.findByTestId('reread-automatic');
  expect(auto.textContent).toContain('Willow Gate S2 Disc 1');
  expect(auto.textContent).toContain('Filed as Season 2 of Willow Gate Season 2');
  expect(auto.textContent).toContain('Shown in Willow Gate · Season 2');
  expect(within(auto).queryByTestId('reread-move')).toBeNull();
  const suggested = screen.getAllByTestId('reread-suggested');
  expect(suggested).toHaveLength(2);
  expect(suggested[0]!.textContent).toContain('Suggested: Willow Gate · Season 3 · Part 2');
  expect(within(suggested[0]!).getByTestId('reread-move').textContent).toBe('Move it');
  expect(within(suggested[0]!).getByTestId('reread-keep').textContent).toBe('Keep as filed');
  // no one place to move it to: Keep as filed only
  expect(within(suggested[1]!).queryByTestId('reread-move')).toBeNull();
  expect(suggested[1]!.textContent).toContain('Filed in Willow Gate · Season 3 · Suggested: Season 4');
  expect(within(suggested[1]!).getByTestId('reread-keep')).toBeTruthy();
  // nothing links to a title
  expect(screen.queryAllByRole('link')).toHaveLength(0);

  fireEvent.click(within(suggested[0]!).getByTestId('reread-move'));
  await waitFor(() => expect(admin.setChoice).toHaveBeenCalledWith('d2', { kind: 'title', titleId: 'anilist:702', season: 4, disc: 2 }));
  await waitFor(() => expect(screen.getAllByTestId('reread-suggested')).toHaveLength(1));
  fireEvent.click(within(screen.getByTestId('reread-automatic')).getByTestId('reread-keep'));
  await waitFor(() => expect(admin.setKeepAsFiled).toHaveBeenCalledWith('d1', true));
  await waitFor(() => expect(screen.queryByTestId('reread-automatic')).toBeNull());
});

it('Re-filed discs: an empty list says so, a failed save shows an error, a 404 hides the list', async () => {
  render(<SeasonLinksSection nas={{ admin: fakeRereads({ automatic: [], suggested: [] }) }} />);
  expect(await screen.findByTestId('rereads-empty')).toBeTruthy();
  cleanup();
  const failing = { ...fakeRereads({ automatic: [autoRead], suggested: [] }), setKeepAsFiled: async () => { throw new Error('boom'); } };
  render(<SeasonLinksSection nas={{ admin: failing }} />);
  fireEvent.click(await screen.findByTestId('reread-keep'));
  expect((await screen.findByTestId('rereads-error')).textContent).toBe("Couldn't save the re-filed disc: boom");
  expect(screen.getAllByTestId('reread-automatic')).toHaveLength(1);
  cleanup();
  render(<SeasonLinksSection nas={{ admin: { ...fakeRereads({ automatic: [], suggested: [] }), rereadings: async () => { throw new NasHttpError(404, 'nope'); } } }} />);
  await screen.findByTestId('nas-series-links');
  expect(screen.queryByTestId('nas-rereads')).toBeNull();
});
