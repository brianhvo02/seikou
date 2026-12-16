// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { EditionSummary, SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { OfferFilters } from '@seikou/nas/offers';
import type { NasClient } from './nas-client';
import { SeriesScreen } from './SeriesScreen';

afterEach(cleanup);

const TITLE: TitleSummary = {
  id: 'anilist:1', kind: 'series', names: { english: 'Ember Blade', romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2020, seasons: 2, discs: 3, addedAt: 1, own: false,
};
const season = (id: string, number: number, seasonNumber: number | null, part: number | null, label = 'Ember Blade', joins: number | null = null): SeasonDetail => ({
  id, label, number, seasonNumber, part, joins: joins === null ? null : { season: joins }, prequelId: null, seriesId: 'anilist:11', discs: [], episodes: null, extras: [], editions: [],
});
const DETAIL: TitleDetail = {
  title: TITLE, banner: null, related: [], extras: [], seriesId: TITLE.id, splitFrom: null, joinedWith: null,
  seasons: [season('anilist:11#season', 1, 1, null), season('anilist:12#season', 2, 2, 1, 'Ember Blade Part 1', 1), season('anilist:13#season', 3, 2, 2, 'Ember Blade Part 2', 2)],
};

function show(owner: boolean, setSeasonLink = vi.fn(async () => {}), onChanged = vi.fn(), detail = DETAIL, setSeriesLink = vi.fn(async () => {}), onTitle = vi.fn(), setSeriesJoin = vi.fn(async () => {})): { setSeasonLink: typeof setSeasonLink; onChanged: typeof onChanged; setSeriesLink: typeof setSeriesLink; onTitle: typeof onTitle; setSeriesJoin: typeof setSeriesJoin } {
  const nas = { admin: { setSeasonLink, setSeriesLink, setSeriesJoin } } as unknown as NasClient;
  render(
    <SeriesScreen nas={nas} detail={detail} onBack={() => {}} onSeason={() => {}} onExtras={() => {}} onTitle={onTitle} onOpen={() => {}}
      owner={owner ? { nas, tmdb: false, onChanged } : undefined} />,
  );
  return { setSeasonLink, onChanged, setSeriesLink, onTitle, setSeriesJoin };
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

const WILLOW: TitleSummary = { ...TITLE, id: 'anilist:700', names: { english: 'Willow Gate', romaji: null, native: null, synonyms: [], display: null } };
const FILM: TitleSummary = { ...TITLE, id: 'anilist:701', kind: 'movie', seasons: 0, discs: 0, names: { english: 'Willow Gate: The Movie', romaji: null, native: null, synonyms: [], display: null } };
const inSeries = (s: SeasonDetail, seriesId: string): SeasonDetail => ({ ...s, seriesId });
const JOINED: TitleDetail = {
  ...DETAIL, title: WILLOW, seriesId: 'anilist:700', related: [FILM],
  joinedWith: { titleName: 'Willow Gate Season 2', key: 'anilist:700~>anilist:702' },
  seasons: [
    inSeries(season('anilist:700#season', 1, 1, null, 'Willow Gate'), 'anilist:700'),
    inSeries(season('anilist:702#season', 1, 2, null, 'Willow Gate Season 2'), 'anilist:702'),
  ],
};

describe('a joined title', () => {
  it('a joined title shows Joined with <B> and, for an owner, Separate shows', async () => {
    const { setSeriesJoin, onChanged } = show(true, undefined, undefined, JOINED);
    expect(screen.getByTestId('joined-line').textContent).toContain('Joined with Willow Gate Season 2');
    fireEvent.click(screen.getByTestId('separate-shows'));
    await waitFor(() => expect(setSeriesJoin).toHaveBeenCalledWith('anilist:700~>anilist:702', 'separate'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('shows a viewer the line without the button', () => {
    show(false, undefined, undefined, JOINED);
    expect(screen.getByTestId('joined-line').textContent).toContain('Joined with Willow Gate Season 2');
    expect(screen.queryByTestId('separate-shows')).toBeNull();
  });

  it('shows the error when Separate shows fails', async () => {
    show(true, undefined, undefined, JOINED, undefined, undefined, vi.fn(async () => { throw new Error('The NAS is unreachable.'); }));
    fireEvent.click(screen.getByTestId('separate-shows'));
    expect((await screen.findByRole('alert')).textContent).toContain('unreachable');
  });

  it('the row menu offers Not the same show as the season before', async () => {
    const { setSeriesJoin, onChanged } = show(true, undefined, undefined, JOINED);
    const menus = screen.getAllByTestId('season-link-menu');
    // only the row whose previous season comes from the other series
    expect(menus.map((m) => m.getAttribute('data-menu-id'))).toEqual(['anilist:702']);
    fireEvent.click(menus[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Not the same show as the season before' }));
    await waitFor(() => expect(setSeriesJoin).toHaveBeenCalledWith('anilist:700~>anilist:702', 'separate'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('lists a passed-through film with no disc as a row that opens nothing', () => {
    const { onTitle } = show(false, undefined, undefined, JOINED);
    expect(screen.queryAllByTestId('related-row')).toHaveLength(0);
    const row = screen.getByTestId('related-unopenable');
    expect(row.textContent).toContain('Willow Gate: The Movie');
    expect(row.tagName).not.toBe('BUTTON');
    fireEvent.click(row);
    expect(onTitle).not.toHaveBeenCalled();
  });
});

describe('a title asked for with filters', () => {
  const edition = (key: string, label: string, over: Partial<EditionSummary> = {}): EditionSummary => ({
    key, label, region: null, publisher: null, catalogueNumbers: [], languages: { audio: ['jpn'], subtitles: [] }, discCount: 1, preferred: false, shown: false, ...over,
  });
  const MOVIE: TitleDetail = {
    ...DETAIL,
    title: { ...TITLE, kind: 'movie' },
    seasons: [{ ...season('tmdb:mv5#movie', 1, null, null), editions: [edition('set:jp', 'Japan', { region: 'JP', shown: true, preferred: true, matches: false }), edition('set:us', 'US', { region: 'US', matches: true })] }],
  };
  function showWith(detail: TitleDetail, filters: OfferFilters, onShowAll = vi.fn()): typeof onShowAll {
    const nas = { admin: {} } as unknown as NasClient;
    render(
      <SeriesScreen nas={nas} detail={detail} onBack={() => {}} onSeason={() => {}} onExtras={() => {}} onTitle={() => {}} onOpen={() => {}}
        onPickEdition={async () => {}} filters={filters} onShowAll={onShowAll} />,
    );
    return onShowAll;
  }

  it('says which editions it shows, only the parts set, in order', () => {
    showWith(DETAIL, { audio: 'jpn', subtitles: 'eng', country: 'JP' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions with Japanese audio, English subtitles, from Japan.');
    cleanup();
    showWith(DETAIL, { subtitles: 'eng' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions with English subtitles.');
    cleanup();
    showWith(DETAIL, { country: 'US' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions from the United States.');
  });

  it('shows no line without filters', () => {
    showWith(DETAIL, {});
    expect(screen.queryByTestId('filter-line')).toBeNull();
  });

  it('Show all asks for the title without them', () => {
    const onShowAll = showWith(DETAIL, { audio: 'jpn' });
    fireEvent.click(screen.getByTestId('filter-line-clear'));
    expect(screen.getByTestId('filter-line-clear').textContent).toBe('Show all');
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });

  it('marks the matching editions in the switch', () => {
    showWith(MOVIE, { country: 'US' });
    const options = screen.getAllByTestId('edition-option');
    expect(options.map((o) => o.getAttribute('data-match'))).toEqual([null, 'true']);
    expect(within(options[1]!).getByTestId('edition-match').textContent).toBe('Matches');
    expect(within(options[0]!).queryByTestId('edition-match')).toBeNull();
  });
});
