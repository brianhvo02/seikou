import { expect, it } from 'vitest';
import type { SeasonLinkItem } from '@seikou/nas/nas-api';
import { linkSignals, linkTitle, partButtonLabel } from './season-links-model';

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
