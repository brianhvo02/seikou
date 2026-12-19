// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { EditionSummary, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { OfferFilters, TitleOffer } from '@seikou/nas/offers';
import type { PlayerController } from '@seikou/engine/controller/player-controller';
import type { PlaceSaver } from '../place-saver';
import type { NasClient } from './nas-client';
import { NasHistory } from './nas-history';
import type { PlayingRoute } from './playing-route';
import { displayName } from './title-model';
import { TitleCard, TitleLibrary, TitleRow } from './TitleLibrary';
import type { WatchScrolledPast } from './scrolled-past';

afterEach(cleanup);

const nas = { art: vi.fn() } as unknown as NasClient;

const title = (more: Partial<TitleSummary>): TitleSummary => ({
  id: 'anilist:1', kind: 'series', names: { english: 'Starfall Wanderer', romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2024, seasons: 1, discs: 2, addedAt: 0, own: false, ...more,
});

describe('a title\'s languages', () => {
  const languages = { audio: ['jpn', 'eng'], subtitles: ['eng'] };

  it('shows a card two-letter chips, audio first, each named in full', () => {
    render(<ul><TitleCard nas={nas} title={title({ languages })} onOpen={() => {}} /></ul>);
    const chips = within(screen.getByTestId('title-language-chips')).getAllByTitle(/: /);
    expect(chips.map((c) => c.textContent!.slice(0, 2))).toEqual(['JA', 'EN', 'EN']);
    expect(chips[0]!.getAttribute('title')).toBe('Japanese: audio');
    expect(chips[2]!.getAttribute('title')).toBe('English: subtitles');
  });

  it('spells the languages out on a row of the list', () => {
    render(<ul><TitleRow nas={nas} title={title({ languages })} onOpen={() => {}} /></ul>);
    expect(screen.getByTestId('disc-languages').textContent).toContain('English (audio and subtitles)');
  });

  it('shows nothing for a title whose languages are unknown', () => {
    render(<ul><TitleCard nas={nas} title={title({})} onOpen={() => {}} /><TitleRow nas={nas} title={title({})} onOpen={() => {}} /></ul>);
    expect(screen.queryByTestId('title-language-chips')).toBeNull();
    expect(screen.queryByTestId('disc-languages')).toBeNull();
  });
});

describe('the library\'s filters', () => {
  const offer = (audio: string[], subtitles: string[], country: string | null): TitleOffer => ({ audio, subtitles, country });
  const STARFALL = title({ id: 'anilist:1', offers: [offer(['jpn'], ['eng'], 'JP')] });
  const LANTERN = title({ id: 'anilist:2', names: { english: 'Lantern Road', romaji: null, native: null, synonyms: [], display: null }, offers: [offer(['eng'], [], 'US')] });
  // two editions: Japanese audio from Japan, and English audio from the US; no one edition has both
  const KITE = title({ id: 'tmdb:mv3', kind: 'movie', names: { english: 'Paper Kite', romaji: null, native: null, synonyms: [], display: null }, offers: [offer(['jpn'], [], 'JP'), offer(['eng'], ['eng'], 'US')] });
  const LIBRARY_TITLES = [STARFALL, LANTERN, KITE];
  // a series of two editions in its season, Japanese and US, with extras of its own
  const MOSS = title({ id: 'anilist:9', names: { english: 'Moss Harbour', romaji: null, native: null, synonyms: [], display: null }, offers: [offer(['jpn'], [], 'JP'), offer(['eng'], ['eng'], 'US')] });

  const edition = (key: string, label: string, over: Partial<EditionSummary> = {}): EditionSummary => ({
    key, label, region: null, publisher: null, catalogueNumbers: [], languages: { audio: ['jpn'], subtitles: [] }, discCount: 1, preferred: false, shown: false, ...over,
  });
  const detailOf = (t: TitleSummary, filters: OfferFilters, related: TitleSummary[] = []): TitleDetail => {
    const asked = Object.keys(filters).length > 0;
    const editions = (t.offers?.length ?? 0) > 1
      ? [edition('set:jp', 'Japan', { region: 'JP', shown: true, preferred: true, ...(asked ? { matches: false } : {}) }), edition('set:us', 'US', { region: 'US', languages: { audio: ['eng'], subtitles: ['eng'] }, ...(asked ? { matches: true } : {}) })]
      : [];
    return {
      title: t, banner: null, related, extras: t.id === MOSS.id ? [{ number: null, label: 'Bonus', episodes: null, copies: [] } as unknown as TitleDetail['extras'][number]] : [], seriesId: t.id, splitFrom: null, joinedWith: null,
      seasons: [{ id: `${t.id}#season`, label: displayName(t), number: 1, seasonNumber: t.kind === 'series' ? 1 : null, part: null, joins: null, prequelId: null, seriesId: t.id, discs: [], episodes: null, extras: [], editions }],
    };
  };
  function fakeNas(titles: TitleSummary[]) {
    return {
      art: vi.fn(),
      titles: vi.fn(async () => titles),
      library: vi.fn(async () => ({ folders: [{ name: 'mediaA', path: 'mediaA', discs: 1200 }, { name: 'mediaB', path: 'mediaB', discs: 34 }], discs: [], scanning: false })),
      // Starfall Wanderer lists Lantern Road as related
      title: vi.fn(async (id: string, filters: OfferFilters = {}) => detailOf(titles.find((t) => t.id === id)!, filters, id === STARFALL.id ? titles.filter((t) => t.id === LANTERN.id) : [])),
      titleProgress: vi.fn(async () => ({})),
      subtitlesForTitle: vi.fn(async () => []),
      manifest: vi.fn(),
      continueWatching: vi.fn(async () => []),
      setEditionPick: vi.fn(async () => {}),
      pairing: vi.fn(async () => null),
      currentRoute: () => null,
    };
  }
  function open(path: string, titles: TitleSummary[] = LIBRARY_TITLES, watchFilterRow?: WatchScrolledPast) {
    window.history.replaceState(null, '', path);
    const history = new NasHistory(window);
    const fake = fakeNas(titles);
    const noop = (): void => {};
    render(
      <TitleLibrary nas={fake as unknown as NasClient} controller={{} as PlayerController} history={history} playingRoute={{} as PlayingRoute} places={{} as PlaceSaver}
        onLaunch={noop} owner={false} onGateClosed={noop} onTitleMissing={noop} onClose={noop} {...(watchFilterRow ? { watchFilterRow } : {})} />,
    );
    return Object.assign(fake, { history });
  }
  /** window.history.back(), once its popstate has been handled. */
  const goBack = async (): Promise<void> => {
    const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    window.history.back();
    await popped;
  };
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const rowNames = (): string[] => screen.queryAllByTestId('title-row').map((r) => r.getAttribute('data-name')!);
  const where = (): string => window.location.pathname + window.location.search;

  afterEach(() => window.history.replaceState(null, '', '/'));

  it('lists only the titles one of whose editions has every filter, with the count, and hides the rows above', async () => {
    open('/nas?audio=jpn');
    await screen.findByTestId('filter-bar');
    expect(rowNames()).toEqual(['Paper Kite', 'Starfall Wanderer']);
    expect(screen.getByText(/^Series and movies/).textContent).toBe('Series and movies · 2 · A–Z');
    expect(screen.queryByText('Recently added')).toBeNull();
    expect(screen.queryByTestId('continue-row')).toBeNull();
    expect((screen.getByTestId('filter-audio') as HTMLSelectElement).value).toBe('jpn');
  });

  it('says how many discs the NAS holds beside the heading, each counted once', async () => {
    const fake = open('/nas');
    expect((await screen.findByTestId('library-disc-count')).textContent).toBe('1,234 discs');
    expect(fake.library).toHaveBeenCalledWith('');
  });

  it('leaves the count out when the NAS doesn\'t answer it', async () => {
    window.history.replaceState(null, '', '/nas');
    const fake = { ...fakeNas(LIBRARY_TITLES), library: vi.fn(async () => { throw new Error('offline'); }) };
    const noop = (): void => {};
    render(
      <TitleLibrary nas={fake as unknown as NasClient} controller={{} as PlayerController} history={new NasHistory(window)} playingRoute={{} as PlayingRoute} places={{} as PlaceSaver}
        onLaunch={noop} owner={false} onGateClosed={noop} onTitleMissing={noop} onClose={noop} />,
    );
    await screen.findAllByTestId('title-card');
    expect(screen.queryByTestId('library-disc-count')).toBeNull();
  });

  it('shows the whole library, with Recently added, with no filter set', async () => {
    open('/nas');
    await screen.findByTestId('filter-bar');
    expect(rowNames()).toEqual(['Lantern Road', 'Paper Kite', 'Starfall Wanderer']);
    expect(screen.getByText('Recently added')).toBeTruthy();
    expect(screen.queryByTestId('filter-clear')).toBeNull();
  });

  it('pushes a picked filter, keeping the shelf and the search', async () => {
    open('/nas?shelf=series&q=star');
    await screen.findByTestId('filter-bar');
    fireEvent.change(screen.getByTestId('filter-country'), { target: { value: 'JP' } });
    expect(where()).toBe('/nas?shelf=series&q=star&country=JP');
    expect((window.history.state as { nasDepth: number }).nasDepth).toBe(1);
  });

  describe('the marker in the pinned header', () => {
    /** A watcher of the filter row the test drives, and the row it was given. */
    const rowWatch = () => {
      const at: { el: Element | null; report: ((past: boolean) => void) | null } = { el: null, report: null };
      const watch: WatchScrolledPast = (el, _inset, onChange) => {
        at.el = el;
        at.report = onChange;
        return () => {
          if (at.el === el) at.report = null;
        };
      };
      return { watch, at, scrollOff: () => act(() => at.report?.(true)) };
    };

    it('shows in the pinned header once the filter row has scrolled off, with the count of filters', async () => {
      const w = rowWatch();
      open('/nas?audio=jpn&country=JP', LIBRARY_TITLES, w.watch);
      await screen.findByTestId('filter-bar');
      expect(w.at.el).toBe(screen.getByTestId('filter-bar'));
      expect(screen.queryByTestId('filter-marker')).toBeNull();
      w.scrollOff();
      const marker = screen.getByTestId('filter-marker');
      expect(screen.getByTestId('titles-sticky').contains(marker)).toBe(true);
      expect(screen.getByTestId('filter-marker-show').textContent).toBe('2 filters');
    });

    it('shows nothing with no filter set', async () => {
      const w = rowWatch();
      open('/nas', LIBRARY_TITLES, w.watch);
      await screen.findByTestId('filter-bar');
      w.scrollOff();
      expect(screen.queryByTestId('filter-marker')).toBeNull();
    });

    it('brings the filter row back and focuses its first picker', async () => {
      const w = rowWatch();
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      try {
        open('/nas?audio=jpn', LIBRARY_TITLES, w.watch);
        await screen.findByTestId('filter-bar');
        w.scrollOff();
        fireEvent.click(screen.getByTestId('filter-marker-show'));
        expect(scrollTo).toHaveBeenCalled();
        expect(document.activeElement).toBe(screen.getByTestId('filter-audio'));
      } finally {
        scrollTo.mockRestore();
      }
    });

    it('clears every filter, like Clear filters, and leaves the focus on the shelves', async () => {
      const w = rowWatch();
      open('/nas?shelf=series&audio=jpn&country=JP', LIBRARY_TITLES, w.watch);
      await screen.findByTestId('filter-bar');
      w.scrollOff();
      fireEvent.click(screen.getByTestId('filter-marker-clear'));
      expect(where()).toBe('/nas?shelf=series');
      expect(screen.queryByTestId('filter-marker')).toBeNull();
      expect(document.activeElement?.getAttribute('data-testid')).toBe('title-shelf');
    });
  });

  it('lists the shelf\'s values only, and filters its grid', async () => {
    open('/nas?shelf=movie&audio=eng');
    await screen.findByTestId('filter-bar');
    expect(screen.getAllByTestId('title-card').map((c) => c.getAttribute('data-name'))).toEqual(['Paper Kite']);
    const audio = [...(screen.getByTestId('filter-audio') as HTMLSelectElement).options].map((o) => o.textContent);
    expect(audio).toEqual(['Any', 'English (1)', 'Japanese (1)']);
  });

  it('keeps the filters when a shelf is picked and when the search is written', async () => {
    open('/nas?audio=jpn');
    await screen.findByTestId('filter-bar');
    fireEvent.click(screen.getAllByTestId('title-shelf').find((b) => b.getAttribute('data-shelf') === 'series')!);
    expect(where()).toBe('/nas?shelf=series&audio=jpn');
    const search = screen.getByTestId('title-search');
    fireEvent.change(search, { target: { value: 'star' } });
    fireEvent.blur(search);
    expect(where()).toBe('/nas?shelf=series&q=star&audio=jpn');
  });

  it('filters the search results', async () => {
    open('/nas?q=a&country=US');
    await screen.findByTestId('filter-bar');
    expect(within(screen.getByTestId('title-results')).getAllByTestId('title-row').map((r) => r.getAttribute('data-name'))).toEqual(['Lantern Road', 'Paper Kite']);
  });

  it('lists no title whose two editions each have one of the filters, and offers Clear filters', async () => {
    open('/nas?audio=jpn&country=US');
    const empty = await screen.findByTestId('filter-empty');
    expect(empty.textContent).toContain('No titles match these filters.');
    expect(rowNames()).toEqual([]);
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(where()).toBe('/nas');
  });

  it('keeps a value the library no longer has: set in its picker, with the no-match line', async () => {
    open('/nas?audio=fra');
    await screen.findByTestId('filter-empty');
    expect((screen.getByTestId('filter-audio') as HTMLSelectElement).value).toBe('fra');
  });

  it('on a NAS that sends no offers: no pickers, the whole library, and a title asked for without filters', async () => {
    const bare = LIBRARY_TITLES.map(({ offers: _offers, ...t }) => t);
    const fake = open('/nas?audio=jpn', bare);
    await screen.findAllByTestId('title-row');
    expect(screen.queryByTestId('filter-bar')).toBeNull();
    expect(rowNames()).toEqual(['Lantern Road', 'Paper Kite', 'Starfall Wanderer']);
    expect(screen.getByText(/^Series and movies/).textContent).toBe('Series and movies · A–Z');
    expect(screen.getByText('Recently added')).toBeTruthy();
    fireEvent.click(screen.getAllByTestId('title-row')[0]!);
    expect(where()).toBe('/nas/title/anilist%3A2');
    await screen.findByTestId('series-screen');
    expect(fake.title).toHaveBeenLastCalledWith('anilist:2', {});
    expect(screen.queryByTestId('filter-line')).toBeNull();
  });

  it('on a NAS that sends no offers, a title\'s address with filters asks for it without them', async () => {
    const bare = LIBRARY_TITLES.map(({ offers: _offers, ...t }) => t);
    const fake = open('/nas/title/tmdb%3Amv3?audio=jpn', bare);
    await screen.findByTestId('series-screen');
    expect(fake.title).toHaveBeenCalledWith('tmdb:mv3', {});
    expect(fake.title).not.toHaveBeenCalledWith('tmdb:mv3', { audio: 'jpn' });
    expect(screen.queryByTestId('filter-line')).toBeNull();
  });

  it('carries the filters into a title opened from the list, and Show all drops them', async () => {
    const fake = open('/nas?country=US');
    await screen.findByTestId('filter-bar');
    fireEvent.click(screen.getAllByTestId('title-row').find((r) => r.getAttribute('data-name') === 'Paper Kite')!);
    expect(where()).toBe('/nas/title/tmdb%3Amv3?country=US');
    await screen.findByTestId('filter-line');
    expect(fake.title).toHaveBeenLastCalledWith('tmdb:mv3', { country: 'US' });
    expect(screen.getAllByTestId('edition-option').map((o) => o.getAttribute('data-match'))).toEqual([null, 'true']);
    fireEvent.click(screen.getByTestId('filter-line-clear'));
    expect(where()).toBe('/nas/title/tmdb%3Amv3');
    await waitFor(() => expect(fake.title).toHaveBeenLastCalledWith('tmdb:mv3', {}));
    await waitFor(() => expect(screen.queryByTestId('filter-line')).toBeNull());
    expect(screen.queryAllByTestId('edition-match')).toHaveLength(0);
  });

  it('carries {} into a title opened with no filter set', async () => {
    const fake = open('/nas');
    await screen.findByTestId('filter-bar');
    fireEvent.click(screen.getAllByTestId('title-row')[0]!);
    expect(where()).toBe('/nas/title/anilist%3A2');
    await screen.findByTestId('series-screen');
    expect(fake.title).toHaveBeenLastCalledWith('anilist:2', {});
  });

  it('keeps the title\'s filters on its seasons and back', async () => {
    open('/nas/title/anilist%3A1?audio=jpn');
    fireEvent.click(await screen.findByTestId('season-row'));
    expect(where()).toBe('/nas/title/anilist%3A1/season/season?audio=jpn');
  });

  it('a hand pick saves the edition and drops the filters from the address', async () => {
    const fake = open('/nas/title/tmdb%3Amv3?country=US');
    await screen.findByTestId('filter-line');
    fireEvent.click(screen.getAllByTestId('edition-option').find((o) => o.getAttribute('data-key') === 'set:us')!);
    await waitFor(() => expect(fake.setEditionPick).toHaveBeenCalledWith('tmdb:mv3', 'set:us'));
    await waitFor(() => expect(where()).toBe('/nas/title/tmdb%3Amv3'));
    await waitFor(() => expect(screen.queryByTestId('filter-line')).toBeNull());
    expect(fake.title).toHaveBeenLastCalledWith('tmdb:mv3', {});
  });

  it('says how many titles match, and when none does, in a live region', async () => {
    const fake = open('/nas?audio=jpn');
    await screen.findByTestId('filter-bar');
    expect(screen.getByTestId('filter-status').textContent).toBe('2 titles match these filters.');
    fake.history.push({ kind: 'library', shelf: null, q: '', filters: { audio: 'jpn', country: 'US' } });
    await waitFor(() => expect(screen.getByTestId('filter-status').textContent).toBe('No titles match these filters.'));
  });

  it('puts the filters below the pinned header, above the list', async () => {
    open('/nas?audio=jpn');
    const bar = await screen.findByTestId('filter-bar');
    expect(screen.getByTestId('titles-sticky').contains(bar)).toBe(false);
    expect(bar.compareDocumentPosition(screen.getByText(/^Series and movies/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('treats the filters as not set on the Music shelf, and keeps them for the shelves Music goes back to', async () => {
    open('/nas?audio=eng');
    await screen.findByTestId('filter-bar');
    const chip = (id: string) => screen.getAllByTestId('title-shelf').find((b) => b.getAttribute('data-shelf') === id)!;
    // English audio: Lantern Road (series) and Paper Kite (movie)
    expect(chip('series').textContent).toBe('Series1');
    fireEvent.click(chip('music'));
    expect(where()).toBe('/nas?shelf=music&audio=eng');
    await waitFor(() => expect(chip('series').textContent).toBe('Series2'));
    expect(screen.queryByTestId('filter-bar')).toBeNull();
    fireEvent.click(chip('music'));
    expect(where()).toBe('/nas?audio=eng');
    await waitFor(() => expect(chip('series').textContent).toBe('Series1'));
  });

  it('opens a related title the filters do not match without them', async () => {
    open('/nas/title/anilist%3A1?audio=jpn');
    fireEvent.click(await screen.findByTestId('related-row'));
    expect(where()).toBe('/nas/title/anilist%3A2');
  });

  it('opens a related title that matches with the filters', async () => {
    open('/nas/title/anilist%3A1?subs=eng', [STARFALL, { ...LANTERN, offers: [offer(['eng'], ['eng'], 'US')] }, KITE]);
    fireEvent.click(await screen.findByTestId('related-row'));
    expect(where()).toBe('/nas/title/anilist%3A2?subs=eng');
  });

  it('says no edition matches, never "Showing", on an address whose filters the title does not meet', async () => {
    open('/nas/title/anilist%3A2?audio=jpn');
    const line = await screen.findByTestId('filter-line');
    expect(line.textContent).toContain('No edition of this title matches these filters.');
    expect(line.textContent).not.toContain('Showing');
    fireEvent.click(within(line).getByRole('button', { name: 'Show all' }));
    expect(where()).toBe('/nas/title/anilist%3A2');
  });

  it('on a NAS with offers, a filtered title address never asks for the title without them first', async () => {
    const fake = open('/nas/title/tmdb%3Amv3?country=US');
    await screen.findByTestId('filter-line');
    expect(fake.title).toHaveBeenCalledWith('tmdb:mv3', { country: 'US' });
    expect(fake.title).not.toHaveBeenCalledWith('tmdb:mv3', {});
  });

  it('opens a title when the title list fails to load', async () => {
    window.history.replaceState(null, '', '/nas/title/tmdb%3Amv3?country=US');
    const history = new NasHistory(window);
    const fake = { ...fakeNas(LIBRARY_TITLES), titles: vi.fn(async () => Promise.reject(new Error('offline'))) };
    const noop = (): void => {};
    render(
      <TitleLibrary nas={fake as unknown as NasClient} controller={{} as PlayerController} history={history} playingRoute={{} as PlayingRoute} places={{} as PlaceSaver}
        onLaunch={noop} owner={false} onGateClosed={noop} onTitleMissing={noop} onClose={noop} />,
    );
    await screen.findByTestId('series-screen');
    expect(fake.title).toHaveBeenCalledWith('tmdb:mv3', {});
  });

  it('Back from a title returns to the filtered list with the pickers set', async () => {
    open('/nas?audio=jpn');
    await screen.findByTestId('filter-bar');
    fireEvent.click(screen.getAllByTestId('title-row').find((r) => r.getAttribute('data-name') === 'Starfall Wanderer')!);
    await screen.findByTestId('series-screen');
    await goBack();
    await screen.findByTestId('filter-bar');
    expect(where()).toBe('/nas?audio=jpn');
    expect((screen.getByTestId('filter-audio') as HTMLSelectElement).value).toBe('jpn');
    expect(rowNames()).toEqual(['Paper Kite', 'Starfall Wanderer']);
  });

  it('keeps the focus on the title when Show all replaces the route', async () => {
    open('/nas/title/tmdb%3Amv3?country=US');
    await screen.findByTestId('filter-line');
    fireEvent.click(screen.getByTestId('filter-line-clear'));
    await waitFor(() => expect(screen.queryByTestId('filter-line')).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId('series-name'));
  });

  it('keeps the line, and its marks, with the detail they were loaded with until the next arrives, and shows a failed reload', async () => {
    const fake = open('/nas/title/tmdb%3Amv3?country=US');
    await screen.findByTestId('filter-line');
    const next = deferred<TitleDetail>();
    fake.title.mockImplementationOnce(() => next.promise);
    fireEvent.click(screen.getByTestId('filter-line-clear'));
    expect(where()).toBe('/nas/title/tmdb%3Amv3');
    // the detail shown is still the filtered one: its line and marks stay with it
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions from the US.');
    expect(screen.getAllByTestId('edition-match')).toHaveLength(1);
    next.reject(new Error('NAS unreachable'));
    expect((await screen.findByTestId('nas-error')).textContent).toContain('NAS unreachable');
  });

  it('the season and extras screens carry the line and Show all', async () => {
    open('/nas/title/anilist%3A9/season/season?country=US', [...LIBRARY_TITLES, MOSS]);
    const line = await screen.findByTestId('filter-line');
    expect(within(screen.getByTestId('season-screen')).getByTestId('filter-line')).toBe(line);
    expect(line.textContent).toContain('Showing editions from the US.');
    fireEvent.click(within(line).getByRole('button', { name: 'Show all' }));
    expect(where()).toBe('/nas/title/anilist%3A9/season/season');
    cleanup();
    open('/nas/title/anilist%3A9/extras?country=US', [...LIBRARY_TITLES, MOSS]);
    expect((await screen.findByTestId('filter-line')).textContent).toContain('Showing editions from the US.');
  });

  it('keeps the filters on the extras route and when the season closes', async () => {
    open('/nas/title/anilist%3A9?country=US', [...LIBRARY_TITLES, MOSS]);
    fireEvent.click(await screen.findByTestId('extras-row'));
    expect(where()).toBe('/nas/title/anilist%3A9/extras?country=US');
    cleanup();
    // a season opened by its address, with no entry behind it: its Back goes to the title, filters kept
    open('/nas/title/anilist%3A9/season/season?country=US', [...LIBRARY_TITLES, MOSS]);
    await screen.findByTestId('season-screen');
    fireEvent.click(screen.getByRole('button', { name: 'Back to Moss Harbour' }));
    expect(where()).toBe('/nas/title/anilist%3A9?country=US');
  });

  it('after a hand pick on a season, Back shows the title without the filters', async () => {
    const fake = open('/nas/title/anilist%3A9?country=US', [...LIBRARY_TITLES, MOSS]);
    fireEvent.click(await screen.findByTestId('season-row'));
    expect(where()).toBe('/nas/title/anilist%3A9/season/season?country=US');
    await screen.findByTestId('season-screen');
    fireEvent.click(screen.getAllByTestId('edition-option').find((o) => o.getAttribute('data-key') === 'set:us')!);
    await waitFor(() => expect(fake.setEditionPick).toHaveBeenCalledWith('anilist:9', 'set:us'));
    await waitFor(() => expect(where()).toBe('/nas/title/anilist%3A9/season/season'));
    await goBack();
    await waitFor(() => expect(where()).toBe('/nas/title/anilist%3A9'));
    await screen.findByTestId('series-screen');
    expect(screen.queryByTestId('filter-line')).toBeNull();
    expect(fake.title).toHaveBeenLastCalledWith('anilist:9', {});
    // the title opened again from a filtered list carries them again
    fake.history.push({ kind: 'library', shelf: null, q: '', filters: { country: 'US' } });
    fireEvent.click((await screen.findAllByTestId('title-row')).find((r) => r.getAttribute('data-name') === 'Moss Harbour')!);
    expect(where()).toBe('/nas/title/anilist%3A9?country=US');
  });

  it('a pick that saves after the person moved to another title leaves that title\'s filters', async () => {
    const fake = open('/nas/title/tmdb%3Amv3?country=US');
    await screen.findByTestId('filter-line');
    const saved = deferred<void>();
    fake.setEditionPick.mockImplementationOnce(() => saved.promise);
    fireEvent.click(screen.getAllByTestId('edition-option').find((o) => o.getAttribute('data-key') === 'set:us')!);
    fake.history.push({ kind: 'title', titleId: 'anilist:1', filters: { audio: 'jpn' } });
    await screen.findByTestId('series-screen');
    saved.resolve();
    await waitFor(() => expect(fake.title).toHaveBeenCalledWith('tmdb:mv3', {}));
    await new Promise((r) => setTimeout(r, 0));
    expect(where()).toBe('/nas/title/anilist%3A1?audio=jpn');
  });
});
