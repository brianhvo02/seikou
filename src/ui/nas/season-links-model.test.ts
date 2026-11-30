import { expect, it } from 'vitest';
import type { SeasonLinkItem, SeriesLinkItem } from '@seikou/nas/nas-api';
import { linkSignals, linkTitle, partButtonLabel, seriesSignalsText, seriesStateText } from './season-links-model';

const item = (over: Partial<SeasonLinkItem> = {}): SeasonLinkItem => ({
  titleId: 'anilist:1',
  titleName: 'Ember Blade',
  prequel: { id: 'anilist:1', name: 'Ember Blade Season 3', label: { season: 3, part: null } },
  entry: { id: 'anilist:2', name: 'Ember Blade Season 3 Part 2', label: { season: 4, part: 2 } },
  tmdb: { prequel: { tv: 77, season: 3 }, entry: { tv: 77, season: 3 } },
  mapping: 'same',
  marker: 'Part 2',
  owner: null,
  ...over,
});

it('describes the signals', () => {
  expect(linkSignals(item())).toBe('TMDB: same season · Name: “Part 2”');
  expect(linkSignals(item({ mapping: 'different', marker: null }))).toBe('TMDB: different seasons · Name: no part marker');
  expect(linkSignals(item({ mapping: 'unknown', marker: null }))).toBe('TMDB: no data · Name: no part marker');
});

it('names the link and the part button', () => {
  expect(linkTitle(item())).toBe('Ember Blade Season 3 → Ember Blade Season 3 Part 2');
  expect(partButtonLabel(item())).toBe('Part of Season 3');
});

const series = (over: Partial<SeriesLinkItem> = {}): SeriesLinkItem => ({
  key: 'anilist:501>anilist:600',
  prequel: { id: 'anilist:501', name: 'Kiln Road Final', titleId: 'anilist:500', titleName: 'Kiln Road' },
  entry: { id: 'anilist:600', name: 'Tide Bell Academy', titleId: 'anilist:500', titleName: 'Kiln Road' },
  namesUnrelated: false,
  tmdbDifferent: false,
  reversedDates: false,
  gapYears: null,
  split: false,
  owner: null,
  ...over,
});

it('describes spin-off signals', () => {
  expect(seriesSignalsText(series({ namesUnrelated: true, tmdbDifferent: true, reversedDates: true, gapYears: 2 }))).toBe(
    'Names unrelated · TMDB: different shows · Aired 2 years before its prequel',
  );
  expect(seriesSignalsText(series({ reversedDates: true, gapYears: 0 }))).toBe('Aired before its prequel');
  expect(seriesSignalsText(series({ namesUnrelated: null, tmdbDifferent: true }))).toBe('TMDB: different shows');
  expect(seriesSignalsText(series({ namesUnrelated: true, gapYears: 5 }))).toBe('Names unrelated · 5 years apart');
  expect(seriesSignalsText(series({ namesUnrelated: true, gapYears: 2 }))).toBe('Names unrelated');
  expect(seriesSignalsText(series())).toBe('');
});

it('seriesStateText says whether the link is split now', () => {
  expect(seriesStateText(series({ split: true }))).toBe('Split now');
  expect(seriesStateText(series({ split: false }))).toBe('Kept as one show');
});
