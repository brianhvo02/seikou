// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { anilistSeries } from './catalogue';
import type { TmdbSeason, TmdbSeasonIndex } from './season-labels';
import { autoSplit, displayTitles, entriesIndexBuilds, linkKey, linkSignals, splitLinks } from './series-split';
import type { DisplayTitle, SeriesLinkAs, SplitSignals } from './series-split';
import type { Entry, EntryNames } from './sources';

// Every title here is made up.

type Rel = { readonly type: 'PREQUEL' | 'SEQUEL'; readonly id: string; readonly startDate?: number | null; readonly format?: string };

function entry(id: string, names: Partial<EntryNames>, rels: readonly Rel[], more: Partial<Entry> = {}): Entry {
  return {
    source: 'anilist', id, kind: 'series', format: 'TV',
    names: { english: null, romaji: null, native: null, synonyms: [], ...names },
    animation: true, year: null, episodes: null, runtimeMin: null, seasons: [],
    relations: rels.map((r) => ({ type: r.type, id: r.id, format: r.format ?? 'TV', startDate: r.startDate ?? null })),
    poster: null, banner: null, ...more,
  };
}

const mapOf = (list: readonly Entry[]): Map<string, Entry> => new Map(list.map((e) => [e.id, e]));
const index = (rows: Record<string, TmdbSeason>): TmdbSeasonIndex => ({ get: (id) => rows[id] ?? null });
const none = new Map<string, SeriesLinkAs>();
const seriesOf = (entries: ReadonlyMap<string, Entry>, id: string) => anilistSeries(entries).get(id)!;
const signal = (all: readonly SplitSignals[], prequel: string, entryId: string): SplitSignals =>
  all.find((s) => s.prequelId === prequel && s.entryId === entryId)!;
const shape = (parts: readonly DisplayTitle[]) => parts.map((p) => ({
  id: p.id, keepsSeriesId: p.keepsSeriesId, seriesId: p.series.id,
  places: Object.fromEntries(p.series.members.map((m) => [m.id, p.series.number.get(m.id) ?? null])),
}));

/** Kiln Road (two seasons) with Tide Bell Academy attached as its sequel. */
const kiln = mapOf([
  entry('anilist:500', { english: 'Kiln Road', romaji: 'Kiln Road' }, [{ type: 'SEQUEL', id: 'anilist:501', startDate: 20140405 }], { year: 1998, startDate: 19980410 }),
  entry('anilist:501', { english: 'Kiln Road Final', romaji: 'Kiln Road Final' },
    [{ type: 'PREQUEL', id: 'anilist:500', startDate: 19980410 }, { type: 'SEQUEL', id: 'anilist:600', startDate: 20230701 }], { year: 2014 }),
  entry('anilist:600', { english: 'Tide Bell Academy', romaji: 'Tide Bell Gakuen' },
    [{ type: 'PREQUEL', id: 'anilist:501', startDate: 20140405 }, { type: 'SEQUEL', id: 'anilist:601', startDate: 20240702 }], { year: 2023 }),
  entry('anilist:601', { english: 'Tide Bell Academy Season 2', romaji: 'Tide Bell Gakuen 2' },
    [{ type: 'PREQUEL', id: 'anilist:600', startDate: 20230701 }], { year: 2024 }),
]);
const kilnMap = index({
  'anilist:500': { tv: 10, season: 1 }, 'anilist:501': { tv: 10, season: 2 },
  'anilist:600': { tv: 20, season: 1 }, 'anilist:601': { tv: 20, season: 2 },
});

/** Two unrelated names on one plain link, with the given extras on each side. */
function pair(a: Partial<EntryNames>, b: Partial<EntryNames>, aMore: Partial<Entry> = {}, bMore: Partial<Entry> = {}): Map<string, Entry> {
  return mapOf([
    entry('anilist:900', a, [{ type: 'SEQUEL', id: 'anilist:901' }], aMore),
    entry('anilist:901', b, [{ type: 'PREQUEL', id: 'anilist:900' }], bMore),
  ]);
}
const pairSignal = (entries: ReadonlyMap<string, Entry>, mapping: TmdbSeasonIndex | null = null): SplitSignals =>
  signal(linkSignals(seriesOf(entries, 'anilist:900'), entries, mapping), 'anilist:900', 'anilist:901');

describe('linkSignals and autoSplit', () => {
  it('a new franchise attached as a sequel splits', () => {
    const raw = seriesOf(kiln, 'anilist:500');
    const all = linkSignals(raw, kiln, kilnMap);
    expect(all).toHaveLength(3);
    const s = signal(all, 'anilist:501', 'anilist:600');
    expect(s).toEqual({ prequelId: 'anilist:501', entryId: 'anilist:600', namesUnrelated: true, tmdbDifferent: true, reversedDates: false, gapYears: 9 });
    expect(autoSplit(s)).toBe(true);
    expect(autoSplit(signal(all, 'anilist:500', 'anilist:501'))).toBe(false);
    expect(autoSplit(signal(all, 'anilist:600', 'anilist:601'))).toBe(false);

    const split = splitLinks(all, none);
    expect([...split]).toEqual([linkKey('anilist:501', 'anilist:600')]);
    expect(shape(displayTitles(raw, split, kiln))).toEqual([
      { id: 'anilist:500', keepsSeriesId: true, seriesId: 'anilist:500', places: { 'anilist:500': 1, 'anilist:501': 2 } },
      { id: 'anilist:600~split', keepsSeriesId: false, seriesId: 'anilist:600~split', places: { 'anilist:600': 1, 'anilist:601': 2 } },
    ]);
    expect(kiln.get('anilist:500')!.names.english).toBe('Kiln Road');
  });

  it('a prequel that aired later splits on dates', () => {
    const entries = mapOf([
      entry('anilist:700', { english: 'Lumen Harbor' }, [{ type: 'PREQUEL', id: 'anilist:701', startDate: 20160705 }], { year: 2014 }),
      entry('anilist:701', { english: 'Copper Wren Chronicle' }, [{ type: 'SEQUEL', id: 'anilist:700', startDate: 20140702 }], { year: 2016 }),
    ]);
    const raw = seriesOf(entries, 'anilist:700');
    expect(raw.id).toBe('anilist:701');
    const all = linkSignals(raw, entries, null);
    expect(all).toHaveLength(1);
    const s = signal(all, 'anilist:701', 'anilist:700');
    expect(s.reversedDates).toBe(true);
    expect(s.tmdbDifferent).toBeNull();
    expect(s.namesUnrelated).toBe(true);
    expect(s.gapYears).toBe(2);
    expect(autoSplit(s)).toBe(true);
    expect(shape(displayTitles(raw, splitLinks(all, none), entries))).toEqual([
      { id: 'anilist:701', keepsSeriesId: true, seriesId: 'anilist:701', places: { 'anilist:700': 1 } },
      { id: 'anilist:701~split', keepsSeriesId: false, seriesId: 'anilist:701~split', places: { 'anilist:701': 1 } },
    ]);
  });

  it('a sequel with a subtitle never splits', () => {
    const entries = pair({ english: 'Ember Blade' }, { english: 'Ember Blade: Ashes' });
    const s = pairSignal(entries, index({ 'anilist:900': { tv: 1, season: 1 }, 'anilist:901': { tv: 2, season: 1 } }));
    expect(s.namesUnrelated).toBe(false);
    expect(s.tmdbDifferent).toBe(true);
    expect(autoSplit(s)).toBe(false);
  });

  it('a shared prefix of six characters makes names related', () => {
    expect(pairSignal(pair({ english: 'Starfall Wanderer' }, { english: 'Starfallen Odyssey' })).namesUnrelated).toBe(false);
    expect(pairSignal(pair({ english: 'Starfield Wanderer' }, { english: 'Starfall Odyssey' })).namesUnrelated).toBe(true);
  });

  it('one signal lists but doesn\'t split', () => {
    const same = index({ 'anilist:900': { tv: 5, season: 1 }, 'anilist:901': { tv: 5, season: 2 } });
    const a = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }, { year: 2010 }, { year: 2012 }), same);
    expect(a).toMatchObject({ namesUnrelated: true, tmdbDifferent: false, reversedDates: false });
    expect(autoSplit(a)).toBe(false);

    const diff = index({ 'anilist:900': { tv: 5, season: 1 }, 'anilist:901': { tv: 6, season: 1 } });
    const b = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Quiet Lantern Returns' }, { year: 2010 }, { year: 2012 }), diff);
    expect(b).toMatchObject({ namesUnrelated: false, tmdbDifferent: true, reversedDates: false });
    expect(autoSplit(b)).toBe(false);
  });

  it('unknown signals never split', () => {
    const s = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }));
    expect(s).toEqual({ prequelId: 'anilist:900', entryId: 'anilist:901', namesUnrelated: true, tmdbDifferent: null, reversedDates: null, gapYears: null });
    expect(autoSplit(s)).toBe(false);
    // only one side mapped, or a side with no usable name
    const half = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }), index({ 'anilist:900': { tv: 1, season: 1 } }));
    expect(half.tmdbDifferent).toBeNull();
    expect(pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'QL' })).namesUnrelated).toBeNull();
  });

  it('reads dates from the entry when no relation carries one', () => {
    const s = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }, { startDate: 20200300 }, { startDate: 20190100 }));
    expect(s.reversedDates).toBe(true);
    expect(s.gapYears).toBe(1);
  });

  it('dates at different precision compare by year', () => {
    const sameYear = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }, { startDate: 20140701 }, { startDate: 20140000 }));
    expect(sameYear.reversedDates).toBe(false);
    expect(autoSplit(sameYear)).toBe(false);
    const dayUnknown = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }, { startDate: 20140712 }, { startDate: 20140700 }));
    expect(dayUnknown.reversedDates).toBe(false);
    const laterYear = pairSignal(pair({ english: 'Quiet Lantern' }, { english: 'Marble Comet' }, { startDate: 20160000 }, { startDate: 20140702 }));
    expect(laterYear.reversedDates).toBe(true);
  });

  it('short and CJK names are ignored', () => {
    const short = pairSignal(pair({ english: 'Quiet Lantern', synonyms: ['QLX'] }, { english: 'Marble Comet', synonyms: ['QLX'] }));
    expect(short.namesUnrelated).toBe(true);
    const oneKanji = pairSignal(pair({ english: 'Quiet Lantern', native: '灯' }, { english: 'Marble Comet', native: '灯' }));
    expect(oneKanji.namesUnrelated).toBe(true);
    const twoKanji = pairSignal(pair({ english: 'Quiet Lantern', native: '静灯' }, { english: 'Marble Comet', native: '静灯物語' }));
    expect(twoKanji.namesUnrelated).toBe(false);
  });
});

describe('splitLinks', () => {
  it('owner beats the rule', () => {
    const raw = seriesOf(kiln, 'anilist:500');
    const all = linkSignals(raw, kiln, kilnMap);
    const auto = linkKey('anilist:501', 'anilist:600');
    const joined = linkKey('anilist:500', 'anilist:501');
    expect(auto).toBe('anilist:501>anilist:600');
    expect(splitLinks(all, new Map([[auto, 'same-show']])).has(auto)).toBe(false);
    const forced = splitLinks(all, new Map([[joined, 'spin-off']]));
    expect(forced.has(joined)).toBe(true);
    expect(forced.has(auto)).toBe(true);
  });
});

describe('displayTitles', () => {
  it('a split fork branch gets display places', () => {
    const entries = mapOf([
      entry('anilist:800', { english: 'Velvet Orbit' }, [{ type: 'SEQUEL', id: 'anilist:801' }, { type: 'SEQUEL', id: 'anilist:802' }], { year: 2001 }),
      entry('anilist:801', { english: 'Velvet Orbit II' }, [{ type: 'PREQUEL', id: 'anilist:800' }], { year: 2003 }),
      entry('anilist:802', { english: 'Granite Choir' }, [{ type: 'PREQUEL', id: 'anilist:800' }], { year: 2005 }),
    ]);
    const raw = seriesOf(entries, 'anilist:800');
    expect(raw.number.get('anilist:801')).toBe(2);
    expect(raw.number.get('anilist:802')).toBe(2);
    expect(shape(displayTitles(raw, new Set([linkKey('anilist:800', 'anilist:802')]), entries))).toEqual([
      { id: 'anilist:800', keepsSeriesId: true, seriesId: 'anilist:800', places: { 'anilist:800': 1, 'anilist:801': 2 } },
      { id: 'anilist:802~split', keepsSeriesId: false, seriesId: 'anilist:802~split', places: { 'anilist:802': 1 } },
    ]);
  });

  it('an unloaded MOVIE two members name as SEQUEL doesn\'t join them', () => {
    const fork = (format: string) => mapOf([
      entry('anilist:810', { english: 'Velvet Orbit' }, [{ type: 'SEQUEL', id: 'anilist:811' }, { type: 'SEQUEL', id: 'anilist:999', format }], { year: 2001 }),
      entry('anilist:811', { english: 'Granite Choir' }, [{ type: 'PREQUEL', id: 'anilist:810' }, { type: 'SEQUEL', id: 'anilist:999', format }], { year: 2005 }),
    ]);
    const split = new Set([linkKey('anilist:810', 'anilist:811')]);
    const movie = fork('MOVIE');
    expect(displayTitles(seriesOf(movie, 'anilist:810'), split, movie).map((p) => p.id)).toEqual(['anilist:810', 'anilist:811~split']);
    // an unloaded TV sequel both name does join them, as it does in the raw series
    const tv = fork('TV');
    expect(displayTitles(seriesOf(tv, 'anilist:810'), split, tv).map((p) => p.id)).toEqual(['anilist:810']);
  });

  it('no split returns the raw series', () => {
    const raw = seriesOf(kiln, 'anilist:500');
    const parts = displayTitles(raw, new Set(), kiln);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.series).toBe(raw);
    expect(parts[0]!.keepsSeriesId).toBe(true);
    expect(parts[0]!.id).toBe('anilist:500');
    // a split of some other series changes nothing here
    expect(displayTitles(raw, new Set([linkKey('anilist:1', 'anilist:2')]), kiln)[0]!.series).toBe(raw);
  });

  it('keeps the raw provisional flag only on the part that keeps the id', () => {
    const raw = seriesOf(kiln, 'anilist:500');
    const parts = displayTitles({ ...raw, provisional: true }, new Set([linkKey('anilist:501', 'anilist:600')]), kiln);
    expect(parts.map((p) => p.series.provisional)).toEqual([true, false]);
  });
});

describe('a large library', () => {
  // 600 made-up series of four TV seasons each, the second link of each split
  const all: Entry[] = [];
  for (let n = 0; n < 600; n++) {
    const ids = [0, 1, 2, 3].map((k) => `anilist:${10000 + n * 4 + k}`);
    ids.forEach((id, k) => {
      const rels: Rel[] = [];
      if (k > 0) rels.push({ type: 'PREQUEL', id: ids[k - 1]!, startDate: 20000101 + (k - 1) * 10000 });
      if (k < 3) rels.push({ type: 'SEQUEL', id: ids[k + 1]!, startDate: 20000101 + (k + 1) * 10000 });
      all.push(entry(id, { english: k < 2 ? `Glassway ${n} Part ${k}` : `Orchid Lantern ${n} Part ${k}` }, rels, { year: 2000 + k }));
    });
  }
  const entries = mapOf(all);

  it('indexes the entries once for every series, however many there are', () => {
    const before = entriesIndexBuilds();
    const series = [...new Set(anilistSeries(entries).values())];
    expect(series).toHaveLength(600);
    const signals = series.flatMap((s) => linkSignals(s, entries, null));
    expect(signals).toHaveLength(1800);
    const split = new Set(series.map((s) => linkKey(s.members[1]!.id, s.members[2]!.id)));
    const parts = series.flatMap((s) => displayTitles(s, split, entries));
    expect(parts).toHaveLength(1200);
    expect(entriesIndexBuilds() - before).toBe(1);
  });

  it('a series no split key names is answered without indexing', () => {
    const fresh = mapOf(all);
    const before = entriesIndexBuilds();
    const raw = anilistSeries(fresh).get('anilist:10000')!;
    expect(displayTitles(raw, new Set([linkKey('anilist:10005', 'anilist:10006')]), fresh)).toEqual([{ id: raw.id, keepsSeriesId: true, series: raw }]);
    expect(entriesIndexBuilds()).toBe(before);
  });

  it('a map that grew is indexed again', () => {
    const grown = mapOf(all.slice(0, 8));
    const before = entriesIndexBuilds();
    linkSignals(anilistSeries(grown).get('anilist:10000')!, grown, null);
    grown.set(all[8]!.id, all[8]!);
    linkSignals(anilistSeries(grown).get('anilist:10000')!, grown, null);
    expect(entriesIndexBuilds() - before).toBe(2);
  });
});
