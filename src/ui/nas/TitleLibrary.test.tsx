// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { EditionSummary, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { OfferFilters, TitleOffer } from '@seikou/nas/offers';
import type { PlayerController } from '@seikou/engine/controller/player-controller';
import type { PlaceSaver } from '../place-saver';
import type { NasClient } from './nas-client';
import { NasHistory } from './nas-history';
import type { PlayingRoute } from './playing-route';
import { displayName } from './title-model';
import { TitleCard, TitleLibrary, TitleRow } from './TitleLibrary';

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

  const edition = (key: string, label: string, over: Partial<EditionSummary> = {}): EditionSummary => ({
    key, label, region: null, publisher: null, catalogueNumbers: [], languages: { audio: ['jpn'], subtitles: [] }, discCount: 1, preferred: false, shown: false, ...over,
  });
  const detailOf = (t: TitleSummary, filters: OfferFilters): TitleDetail => {
    const asked = Object.keys(filters).length > 0;
    const editions = t.kind === 'movie'
      ? [edition('set:jp', 'Japan', { region: 'JP', shown: true, preferred: true, ...(asked ? { matches: false } : {}) }), edition('set:us', 'US', { region: 'US', languages: { audio: ['eng'], subtitles: ['eng'] }, ...(asked ? { matches: true } : {}) })]
      : [];
    return {
      title: t, banner: null, related: [], extras: [], seriesId: t.id, splitFrom: null, joinedWith: null,
      seasons: [{ id: `${t.id}#season`, label: displayName(t), number: 1, seasonNumber: t.kind === 'series' ? 1 : null, part: null, joins: null, prequelId: null, seriesId: t.id, discs: [], episodes: null, extras: [], editions }],
    };
  };
  function fakeNas(titles: TitleSummary[]) {
    return {
      art: vi.fn(),
      titles: vi.fn(async () => titles),
      title: vi.fn(async (id: string, filters: OfferFilters = {}) => detailOf(titles.find((t) => t.id === id)!, filters)),
      continueWatching: vi.fn(async () => []),
      setEditionPick: vi.fn(async () => {}),
      pairing: vi.fn(async () => null),
      currentRoute: () => null,
    };
  }
  function open(path: string, titles: TitleSummary[] = LIBRARY_TITLES) {
    window.history.replaceState(null, '', path);
    const history = new NasHistory(window);
    const fake = fakeNas(titles);
    const noop = (): void => {};
    render(
      <TitleLibrary nas={fake as unknown as NasClient} controller={{} as PlayerController} history={history} playingRoute={{} as PlayingRoute} places={{} as PlaceSaver}
        onLaunch={noop} owner={false} onGateClosed={noop} onTitleMissing={noop} onClose={noop} />,
    );
    return fake;
  }
  const rowNames = (): string[] => screen.queryAllByTestId('title-row').map((r) => r.getAttribute('data-name')!);
  const where = (): string => window.location.pathname + window.location.search;

  afterEach(() => window.history.replaceState(null, '', '/'));

  it('lists only the titles one of whose editions has every filter, with the count, and hides the rows above', async () => {
    open('/nas?audio=jpn');
    await screen.findByTestId('filter-bar');
    expect(rowNames()).toEqual(['Paper Kite', 'Starfall Wanderer']);
    expect(screen.getByText(/^Series and movies/).textContent).toContain('Series and movies · 2');
    expect(screen.queryByText('Recently added')).toBeNull();
    expect(screen.queryByTestId('continue-row')).toBeNull();
    expect((screen.getByTestId('filter-audio') as HTMLSelectElement).value).toBe('jpn');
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
    expect(screen.getByText(/^Series and movies/).textContent).not.toContain('·');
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
});
