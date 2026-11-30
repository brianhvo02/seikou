import { expect, it } from 'vitest';
import type { RereadingItem, SeasonLinkItem, SeriesJoinItem, SeriesLinkItem } from '@seikou/nas/nas-api';
import { joinSignalsText, joinStateText, joinTitle, linkSignals, linkTitle, moveChoice, partButtonLabel, rereadPlaceLine, rereadPlaceText, seriesSignalsText, seriesStateText } from './season-links-model';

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

const join: SeriesJoinItem = {
  key: 'anilist:700~>anilist:702',
  earlier: { id: 'anilist:700', name: 'Willow Gate', titleName: 'Willow Gate' },
  later: { id: 'anilist:702', name: 'Willow Gate Season 2', titleName: 'Willow Gate Season 2' },
  via: ['Willow Gate: The Movie'], namesRelated: true, tmdbSame: true, datesInOrder: true, joined: true, owner: null,
};

it('reads a join link as <A> + <B> with what stands between and its signals', () => {
  expect(joinTitle(join)).toBe('Willow Gate + Willow Gate Season 2');
  expect(joinSignalsText(join)).toBe('Through Willow Gate: The Movie · Names related · TMDB: same show · Aired in order');
  expect(joinSignalsText({ ...join, via: [], namesRelated: null, tmdbSame: null, datesInOrder: false })).toBe('The later one aired first');
  expect(joinStateText(join)).toBe('Joined now');
  expect(joinStateText({ ...join, joined: false })).toBe('Kept as two shows');
});

it('names a re-reading place by label, and Move it saves the raw series and place', () => {
  const target = { seriesId: 'anilist:702', place: 4, titleId: 'anilist:700', titleName: 'Willow Gate', label: { season: 3, part: 2 } };
  expect(rereadPlaceText(target)).toBe('Willow Gate · Season 3 · Part 2');
  expect(rereadPlaceText({ ...target, label: null, place: 5 })).toBe('Willow Gate · Season 5');
  const item: RereadingItem = { discId: 'd', folder: 'f', filed: { ...target, place: 3 }, disc: 2, target, reason: 'parts-changed', reasonText: 'r', automatic: false, suggestedSeason: null };
  // the disc keeps the number the owner gave it
  expect(moveChoice(item)).toEqual({ kind: 'title', titleId: 'anilist:702', season: 4, disc: 2 });
  expect(moveChoice({ ...item, disc: null })).toEqual({ kind: 'title', titleId: 'anilist:702', season: 4, disc: null });
  expect(moveChoice({ ...item, target: null })).toBeNull();
});

it('says where a re-read disc is shown or suggested, and the season a suggestion with no one place means', () => {
  const at = { seriesId: 'anilist:702', place: 2, titleId: 'anilist:702', titleName: 'Willow Gate', label: { season: 1, part: 2 } };
  const item: RereadingItem = { discId: 'd', folder: 'f', filed: at, disc: 1, target: { ...at, place: 1, label: { season: 1, part: 1 } }, reason: 'parts-changed', reasonText: 'r', automatic: true, suggestedSeason: null };
  expect(rereadPlaceLine(item)).toBe('Shown in Willow Gate · Season 1 · Part 1');
  expect(rereadPlaceLine({ ...item, automatic: false })).toBe('Suggested: Willow Gate · Season 1 · Part 1');
  expect(rereadPlaceLine({ ...item, automatic: false, target: null })).toBe('Filed in Willow Gate · Season 1 · Part 2');
  expect(rereadPlaceLine({ ...item, automatic: false, target: null, suggestedSeason: 2 })).toBe('Filed in Willow Gate · Season 1 · Part 2 · Suggested: Season 2');
});
