// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { anilistSeries } from './catalogue';
import type { Series } from './catalogue';
import { partMarker, seasonLabels, seriesLinks, shiftable } from './season-labels';
import type { SeasonLinkAs, TmdbSeason, TmdbSeasonIndex } from './season-labels';
import type { Entry, EntryNames } from './sources';

// Every title here is made up.

function entry(id: string, english: string, prequel: string | null, sequel: string | null, more: Partial<Entry> = {}, names: Partial<EntryNames> = {}): Entry {
  const relations = [
    ...(prequel ? [{ type: 'PREQUEL', id: prequel, format: 'TV', startDate: null }] : []),
    ...(sequel ? [{ type: 'SEQUEL', id: sequel, format: 'TV', startDate: null }] : []),
  ];
  return {
    source: 'anilist', id, kind: 'series', format: 'TV',
    names: { english, romaji: null, native: null, synonyms: [], ...names },
    animation: true, year: null, episodes: null, runtimeMin: null, seasons: [], relations, poster: null, banner: null, ...more,
  };
}

function chain(overrides: Record<string, string> = {}, drop: string[] = []): Series {
  const all = [
    entry('anilist:300', 'Ember Blade', null, 'anilist:120'),
    entry('anilist:120', 'Ember Blade Season 2', 'anilist:300', 'anilist:450'),
    entry('anilist:450', 'Ember Blade Season 3', 'anilist:120', 'anilist:451'),
    entry('anilist:451', 'Ember Blade Season 3 Part 2', 'anilist:450', 'anilist:452'),
    entry('anilist:452', 'Ember Blade Final Arc', 'anilist:451', null),
  ].map((e) => (overrides[e.id] ? { ...e, names: { ...e.names, english: overrides[e.id]! } } : e))
    .filter((e) => !drop.includes(e.id));
  const series = anilistSeries(new Map(all.map((e) => [e.id, e])));
  return series.get(all[0]!.id)!;
}

const index = (rows: Record<string, TmdbSeason>): TmdbSeasonIndex => ({ get: (id) => rows[id] ?? null });
const none = new Map<string, SeasonLinkAs>();
const agree = index({ 'anilist:450': { tv: 77, season: 3 }, 'anilist:451': { tv: 77, season: 3 }, 'anilist:452': { tv: 77, season: 4 } });
const labelsOf = (m: ReadonlyMap<string, { season: number; part: number | null }>): Record<string, [number, number | null]> =>
  Object.fromEntries([...m].map(([k, v]) => [k.replace('anilist:', ''), [v.season, v.part]]));

describe('seasonLabels', () => {
  it('groups a split season when both signals agree', () => {
    expect(labelsOf(seasonLabels(chain(), agree, none))).toEqual({ 300: [1, null], 120: [2, null], 450: [3, 1], 451: [3, 2], 452: [4, null] });
  });

  it('mapping alone does not group', () => {
    const l = seasonLabels(chain({ 'anilist:451': 'Ember Blade Season 4' }), agree, none);
    expect(l.get('anilist:451')).toEqual({ season: 4, part: null });
  });

  it('marker alone does not group', () => {
    const m = index({ 'anilist:450': { tv: 77, season: 3 }, 'anilist:451': { tv: 77, season: 4 } });
    expect(seasonLabels(chain(), m, none).get('anilist:451')).toEqual({ season: 4, part: null });
  });

  it('season 0 and missing mapping never group', () => {
    const zero = index({ 'anilist:450': { tv: 77, season: 0 }, 'anilist:451': { tv: 77, season: 0 } });
    expect(seasonLabels(chain(), zero, none).get('anilist:451')).toEqual({ season: 4, part: null });
    const l = seasonLabels(chain(), null, none);
    expect(labelsOf(l)).toEqual({ 300: [1, null], 120: [2, null], 450: [3, null], 451: [4, null], 452: [5, null] });
  });

  it('owner part beats the rule', () => {
    expect(seasonLabels(chain(), null, new Map([['anilist:451', 'part' as const]])).get('anilist:451')).toEqual({ season: 3, part: 2 });
  });

  it('owner season beats the rule', () => {
    expect(seasonLabels(chain(), agree, new Map([['anilist:451', 'season' as const]])).get('anilist:451')).toEqual({ season: 4, part: null });
  });

  it('a Part 1 start opens a new season', () => {
    const m = index({ 'anilist:120': { tv: 77, season: 2 }, 'anilist:450': { tv: 77, season: 3 }, 'anilist:451': { tv: 77, season: 3 } });
    const l = seasonLabels(chain({ 'anilist:450': 'Ember Blade Season 3 Part 1' }), m, none);
    expect(l.get('anilist:450')).toEqual({ season: 3, part: 1 });
    expect(l.get('anilist:451')).toEqual({ season: 3, part: 2 });
  });

  it('incomplete chain labels by place', () => {
    const l = seasonLabels(chain({}, ['anilist:120']), agree, new Map([['anilist:451', 'part' as const]]));
    const s = chain({}, ['anilist:120']);
    for (const [id, place] of s.number) expect(l.get(id)).toEqual({ season: place, part: null });
    expect(l.has('anilist:451')).toBe(s.number.has('anilist:451'));
  });

  it('part override on a branch is ignored', () => {
    const all = [
      entry('anilist:300', 'Ember Blade', null, 'anilist:450'),
      entry('anilist:450', 'Ember Blade Season 2', 'anilist:300', 'anilist:451'),
      entry('anilist:460', 'Ember Blade Side Tale', 'anilist:300', 'anilist:451'),
      entry('anilist:451', 'Ember Blade Season 2 Part 2', 'anilist:450', null, {}, {}),
    ];
    const withBranch = all.map((e) => (e.id === 'anilist:451' ? { ...e, relations: [...e.relations, { type: 'PREQUEL', id: 'anilist:460', format: 'TV', startDate: null }] } : e));
    const series = anilistSeries(new Map(withBranch.map((e) => [e.id, e]))).get('anilist:300')!;
    const l = seasonLabels(series, index({ 'anilist:450': { tv: 77, season: 2 }, 'anilist:451': { tv: 77, season: 2 } }), new Map([['anilist:451', 'part' as const]]));
    expect([...l.values()].every((v) => v.part === null)).toBe(true);
  });
});

describe('the show\'s numbers', () => {
  /** Every case a typical library holds, with the shift asked for: first season on TMDB season 1, or no mapping. */
  const typical: [string, Series, TmdbSeasonIndex | null, ReadonlyMap<string, SeasonLinkAs>, boolean][] = [
    ['split season, first on TMDB 1', chain(), index({ 'anilist:300': { tv: 77, season: 1 }, 'anilist:450': { tv: 77, season: 3 }, 'anilist:451': { tv: 77, season: 3 } }), none, false],
    ['no mapping', chain(), null, none, false],
    ['mapping without the first season', chain(), agree, none, false],
    ['owner part', chain({ 'anilist:451': 'Ember Blade Season 4' }), agree, new Map([['anilist:451', 'part']]), false],
    ['plain season held', chain(), index({ 'anilist:300': { tv: 77, season: 2 } }), none, true],
    ['incomplete chain', chain({}, ['anilist:300']), index({ 'anilist:120': { tv: 77, season: 2 } }), none, false],
  ];

  it('a series whose first season maps to TMDB season 1, or has no mapping, is labelled exactly as without the shift', () => {
    for (const [, series, mapping, links, plain] of typical) {
      expect(seasonLabels(series, mapping, links, plain, true)).toEqual(seasonLabels(series, mapping, links, plain, false));
    }
  });

  it('a series whose first season TMDB files as Season 2 counts from 2, grouped the same', () => {
    const later = index({ 'anilist:300': { tv: 77, season: 2 }, 'anilist:450': { tv: 77, season: 4 }, 'anilist:451': { tv: 77, season: 4 } });
    expect(labelsOf(seasonLabels(chain(), later, none, false, true))).toEqual({ 300: [2, null], 120: [3, null], 450: [4, 1], 451: [4, 2], 452: [5, null] });
    // without the shift, the same grouping from 1
    expect(labelsOf(seasonLabels(chain(), later, none))).toEqual({ 300: [1, null], 120: [2, null], 450: [3, 1], 451: [3, 2], 452: [4, null] });
  });

  it('a series split or kept apart as a separate show is not shiftable', () => {
    expect(shiftable(chain(), new Set())).toBe(true);
    expect(shiftable(chain(), new Set(['anilist:451>anilist:452']))).toBe(false);
    expect(shiftable(chain(), new Set(['anilist:9>anilist:10']))).toBe(true);
    expect(shiftable(chain(), new Set(), new Set(['anilist:300']))).toBe(false);
  });
});

describe('a fork', () => {
  it('is labelled by place, with no parts', () => {
    const all = [
      entry('anilist:300', 'Ember Blade', null, null, { relations: [{ type: 'SEQUEL', id: 'anilist:450', format: 'TV', startDate: null }, { type: 'SEQUEL', id: 'anilist:460', format: 'TV', startDate: null }] }),
      entry('anilist:450', 'Ember Blade Side A', 'anilist:300', null),
      entry('anilist:460', 'Ember Blade Side B Part 2', 'anilist:300', 'anilist:461'),
      entry('anilist:461', 'Ember Blade Later', 'anilist:460', null),
    ];
    const series = anilistSeries(new Map(all.map((e) => [e.id, e]))).get('anilist:300')!;
    const m = index({ 'anilist:450': { tv: 77, season: 2 }, 'anilist:460': { tv: 77, season: 2 }, 'anilist:461': { tv: 77, season: 3 } });
    const l = seasonLabels(series, m, new Map([['anilist:460', 'part' as const]]));
    for (const [id, place] of series.number) expect(l.get(id)).toEqual({ season: place, part: null });
    expect(l.size).toBe(series.number.size);
  });
});

describe('partMarker', () => {
  const m = (english: string, more: Partial<EntryNames> = {}): string | null => partMarker(entry('anilist:1', english, null, null, {}, more));
  it('reads the part wordings', () => {
    expect(m('X Part 2')).toBe('Part 2');
    expect(m('X 2nd Cour')).toBe('2nd Cour');
    expect(m('X Cour 2')).toBe('Cour 2');
    expect(m('X 第2クール')).toBe('第2クール');
    expect(m('X 後編')).toBe('後編');
    expect(m('X Season 2')).toBeNull();
  });

  it('reads the rest of the list, in any name and any case', () => {
    expect(m('X Part I')).toBe('Part I');
    expect(m('X Part II')).toBe('Part II');
    expect(m('X part iii')).toBe('part iii');
    expect(m('X Second Cour')).toBe('Second Cour');
    expect(m('X 第 2 クール')).toBe('第 2 クール');
    expect(m('X 分割2クール')).toBe('分割');
    expect(m('X 後半')).toBe('後半');
    expect(m('X Kouhen')).toBe('Kouhen');
    expect(m('X', { synonyms: ['Ｘ　Ｐａｒｔ　２'] })).toBe('Part 2');
    expect(m('X', { native: 'エックス 後編' })).toBe('後編');
  });
});

describe('seriesLinks', () => {
  it('reports the signals', () => {
    const links = seriesLinks(chain(), agree);
    const by = new Map(links.map((l) => [l.entryId, l]));
    expect(by.get('anilist:451')).toEqual({ prequelId: 'anilist:450', entryId: 'anilist:451', mapping: 'same', marker: 'Part 2' });
    expect(by.get('anilist:120')).toMatchObject({ mapping: 'unknown', marker: null });
    expect(by.has('anilist:300')).toBe(false);
  });
});
