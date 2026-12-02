// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AnilistSeasons, TitleSummary, UnsortedSuggestion } from '@seikou/nas/nas-api';
import { DiscCard, type FilingDisc } from './UnsortedScreen';
import type { NasClient } from './nas-client';

afterEach(cleanup);

const summary = (id: string, over: Partial<TitleSummary> = {}): TitleSummary =>
  ({ id, kind: 'series', names: { primary: 'Starfall Wanderer', english: null, native: null }, poster: null, year: 2020, seasons: 0, discs: 0, addedAt: 0, own: false, ...over }) as TitleSummary;

const chain: AnilistSeasons = {
  titleId: 'anilist:10',
  seasons: [
    { place: 1, label: { season: 1, part: null }, name: 'Starfall Wanderer', entryId: 'anilist:10', titleName: 'Starfall Wanderer' },
    { place: 3, label: { season: 2, part: 1 }, name: 'Starfall Wanderer 2', entryId: 'anilist:11', titleName: 'Starfall Wanderer' },
    { place: 4, label: { season: 2, part: 2 }, name: 'Starfall Wanderer 2 Part 2', entryId: 'anilist:12', titleName: 'Starfall Wanderer' },
  ],
};

function disc(suggestions: UnsortedSuggestion[], path = 'shelf/Starfall Wanderer D1'): FilingDisc {
  return { discId: 'd1', path, discTitles: [], reason: 'no-season', suggestions, catalogueNumber: null, groupSize: 1 };
}

function setup(seasons: NasClient['admin']['anilistSeasons'], suggestions: UnsortedSuggestion[], path?: string) {
  const setChoice = vi.fn(async () => []);
  const nas = { admin: { anilistSeasons: seasons, setChoice, lookup: vi.fn(async () => []) } } as unknown as NasClient;
  render(<DiscCard nas={nas} disc={disc(suggestions, path)} tmdb={false} onFiled={() => {}} onCreated={() => {}} />);
  return { setChoice };
}

it('prefills Volume and Disc from a volume name and sends them as typed', async () => {
  const { setChoice } = setup(async () => chain, [{ ...summary('anilist:10'), seasonHint: 1 }], 'shelf/Starfall Wanderer Vol.2 Disc 1');
  expect((screen.getByTestId('unsorted-volume') as HTMLInputElement).value).toBe('2');
  expect((screen.getByTestId('unsorted-disc') as HTMLInputElement).value).toBe('1');
  fireEvent.click(screen.getByTestId('title-option'));
  await screen.findByRole('combobox');
  fireEvent.click(screen.getByTestId('unsorted-file'));
  await waitFor(() => expect(setChoice).toHaveBeenCalled());
  expect(setChoice).toHaveBeenCalledWith('d1', { kind: 'title', titleId: 'anilist:10', season: 1, disc: 1, volume: 2 });
});

it('takes a volume with a blank disc (a volume of one disc), and refuses a volume out of range', async () => {
  const { setChoice } = setup(async () => chain, [{ ...summary('anilist:10'), seasonHint: 1 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  await screen.findByRole('combobox');
  fireEvent.change(screen.getByTestId('unsorted-volume'), { target: { value: '0' } });
  fireEvent.click(screen.getByTestId('unsorted-file'));
  expect((await screen.findByTestId('unsorted-error')).textContent).toBe('Volume is a number from 1 to 1000, or blank.');
  fireEvent.change(screen.getByTestId('unsorted-volume'), { target: { value: '3' } });
  fireEvent.click(screen.getByTestId('unsorted-file'));
  await waitFor(() => expect(setChoice).toHaveBeenCalled());
  expect(setChoice).toHaveBeenCalledWith('d1', { kind: 'title', titleId: 'anilist:10', season: 1, disc: null, volume: 3 });
});

it('AniList pick shows a picker preselected from seasonHint', async () => {
  setup(async () => chain, [{ ...summary('anilist:10'), seasonHint: 4 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  expect(select.tagName).toBe('SELECT');
  expect(select.value).toBe('4');
  expect(select.selectedOptions[0]!.textContent).toBe('Season 2 · Part 2 — Starfall Wanderer 2 Part 2');
});

it('saving sends the place', async () => {
  const { setChoice } = setup(async () => chain, [{ ...summary('anilist:10'), seasonHint: 4 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  await screen.findByRole('combobox');
  fireEvent.click(screen.getByTestId('unsorted-file'));
  await waitFor(() => expect(setChoice).toHaveBeenCalled());
  expect(setChoice).toHaveBeenCalledWith('d1', { kind: 'title', titleId: 'anilist:10', season: 4, disc: null });
});

it("saving through the picker names the option's raw series, not the picked entry", async () => {
  const later: AnilistSeasons = {
    titleId: 'anilist:702',
    seasons: [
      { place: 1, label: { season: 2, part: null }, name: 'Willow Gate Season 2', entryId: 'anilist:702', titleName: 'Willow Gate' },
      { place: 2, label: { season: 3, part: null }, name: 'Willow Gate Season 3', entryId: 'anilist:703', titleName: 'Willow Gate' },
    ],
  };
  const { setChoice } = setup(async () => later, [{ ...summary('anilist:703'), seasonHint: 2 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  await screen.findByRole('combobox');
  fireEvent.click(screen.getByTestId('unsorted-file'));
  await waitFor(() => expect(setChoice).toHaveBeenCalledWith('d1', { kind: 'title', titleId: 'anilist:702', season: 2, disc: null }));
});

it('fork falls back to the position box', async () => {
  setup(async () => 'no-season', [{ ...summary('anilist:10'), seasonHint: 2 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  await screen.findByText('Position in the AniList chain');
  const box = screen.getByTestId('unsorted-season') as HTMLInputElement;
  expect(box.tagName).toBe('INPUT');
  expect(box.value).toBe('2');
  expect(box.disabled).toBe(false);
});

it('keeps the number box disabled while the chain loads', async () => {
  let done: (a: AnilistSeasons) => void = () => {};
  setup(() => new Promise((r) => { done = r; }), [{ ...summary('anilist:10'), seasonHint: 4 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  expect((screen.getByTestId('unsorted-season') as HTMLInputElement).disabled).toBe(true);
  done(chain);
  expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe('4');
});

it('TMDB pick keeps the number box labelled Season', () => {
  const anilistSeasons = vi.fn(async () => chain);
  setup(anilistSeasons, [{ ...summary('tmdb-tv:5'), seasonHint: 2 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  expect(screen.getByText('Season')).toBeTruthy();
  expect((screen.getByTestId('unsorted-season') as HTMLInputElement).value).toBe('2');
  expect(anilistSeasons).not.toHaveBeenCalled();
});

it('drops a hint that is no place of the chain, so nothing hidden is saved', async () => {
  const { setChoice } = setup(async () => chain, [{ ...summary('anilist:10'), seasonHint: 9 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  await waitFor(() => expect(select.value).toBe(''));
  fireEvent.click(screen.getByTestId('unsorted-file'));
  expect(setChoice).not.toHaveBeenCalled();
  expect(screen.getByTestId('unsorted-error')).toBeTruthy();
});

it('offers a blank season again after one is chosen, and retries after a failed lookup', async () => {
  const seasons = vi.fn<() => Promise<AnilistSeasons>>().mockRejectedValueOnce(new Error('down')).mockResolvedValue(chain);
  setup(seasons, [{ ...summary('anilist:10'), seasonHint: 4 }, { ...summary('anilist:20'), seasonHint: null }]);
  fireEvent.click(screen.getAllByTestId('title-option')[0]!);
  await screen.findByText('Position in the AniList chain');
  await waitFor(() => expect((screen.getByTestId('unsorted-season') as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(screen.getAllByTestId('title-option')[1]!);
  fireEvent.click(screen.getAllByTestId('title-option')[0]!);
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  expect(seasons).toHaveBeenCalledTimes(3);
  fireEvent.change(select, { target: { value: '3' } });
  expect(select.value).toBe('3');
  fireEvent.change(select, { target: { value: '' } });
  expect(select.value).toBe('');
});

it('labels the field Season while the picker shows, and the place only on the fallback box', async () => {
  setup(async () => chain, [{ ...summary('anilist:10'), seasonHint: 4 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  expect(await screen.findByRole('combobox', { name: 'Season' })).toBeTruthy();
  expect(screen.queryByText('Position in the AniList chain')).toBeNull();
});

it('saving a split-off season sends the raw place', async () => {
  const split: AnilistSeasons = {
    titleId: 'anilist:500',
    seasons: [
      { place: 1, label: { season: 1, part: null }, name: 'Kiln Road', entryId: 'anilist:500', titleName: 'Kiln Road' },
      { place: 3, label: { season: 1, part: null }, name: 'Tide Bell Academy', entryId: 'anilist:600', titleName: 'Tide Bell Academy' },
    ],
  };
  const { setChoice } = setup(async () => split, [{ ...summary('anilist:500'), seasonHint: 3 }]);
  fireEvent.click(screen.getByTestId('title-option'));
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  expect(select.selectedOptions[0]!.textContent).toBe('Tide Bell Academy · Season 1 — Tide Bell Academy');
  fireEvent.click(screen.getByTestId('unsorted-file'));
  await waitFor(() => expect(setChoice).toHaveBeenCalled());
  expect(setChoice).toHaveBeenCalledWith('d1', { kind: 'title', titleId: 'anilist:500', season: 3, disc: null });
});
