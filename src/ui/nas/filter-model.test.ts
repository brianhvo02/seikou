import { describe, expect, it, vi } from 'vitest';
import type { TitleSummary } from '@seikou/nas/nas-api';
import type { TitleOffer } from '@seikou/nas/offers';
import type { TitleDetail } from '@seikou/nas/nas-api';
import { countryInText, countryName, detailMatches, filterLanguageName, filterOptions, filterTitles, filtersAvailable } from './filter-model';

const title = (id: string, offers?: readonly TitleOffer[]): TitleSummary => ({
  id,
  kind: 'series',
  names: { english: id, romaji: null, native: null, synonyms: [], display: null },
  poster: null,
  year: null,
  seasons: 1,
  discs: 1,
  addedAt: 0,
  own: false,
  ...(offers === undefined ? {} : { offers }),
});

const offer = (audio: readonly string[], subtitles: readonly string[], country: string | null): TitleOffer => ({ audio, subtitles, country });

const ids = (titles: readonly TitleSummary[]): string[] => titles.map((t) => t.id);

// Starfall Wanderer: a Japanese edition (Japanese audio, no subtitles) and a US one (English audio, English subtitles)
const STARFALL = title('starfall', [offer(['jpn'], [], 'JP'), offer(['eng'], ['eng'], 'US')]);
// Lantern Road: one edition with both audio tracks and English subtitles, from the US
const LANTERN = title('lantern', [offer(['jpn', 'eng'], ['eng'], 'US')]);
// Paper Kite: a season with a single edition and a known country, which its detail lists no editions for
const KITE = title('kite', [offer([], [], 'GB')]);
const PLAIN = title('plain');

describe('filterTitles', () => {
  it('gives every title when no filter is set', () => {
    expect(ids(filterTitles([STARFALL, LANTERN, KITE, PLAIN], {}))).toEqual(['starfall', 'lantern', 'kite', 'plain']);
  });

  it('keeps a title only when one edition meets every set filter', () => {
    // Japanese audio is on Starfall's Japanese edition, English subtitles on its US one, but no edition has both
    expect(ids(filterTitles([STARFALL, LANTERN, KITE, PLAIN], { audio: 'jpn', subtitles: 'eng' }))).toEqual(['lantern']);
    expect(ids(filterTitles([STARFALL, LANTERN, KITE, PLAIN], { audio: 'jpn' }))).toEqual(['starfall', 'lantern']);
    expect(ids(filterTitles([STARFALL, LANTERN], { audio: 'jpn', country: 'US' }))).toEqual(['lantern']);
  });

  it('finds a lone edition by its country', () => {
    expect(ids(filterTitles([STARFALL, LANTERN, KITE, PLAIN], { country: 'GB' }))).toEqual(['kite']);
  });

  it('leaves out titles with no offers once a filter is set', () => {
    expect(ids(filterTitles([PLAIN], { audio: 'jpn' }))).toEqual([]);
  });
});

describe('offers from a NAS that sends both forms of a language', () => {
  // an older NAS sent each disc's own codes: a DVD's French as fre, a Blu-ray's as fra
  const DVD = title('dvd', [offer(['fre'], ['ger'], 'FR')]);
  const BD = title('bd', [offer(['fra', 'fre'], ['deu'], 'FR')]);

  it('lists each language once and counts both', () => {
    expect(filterOptions([DVD, BD], {}, 'audio')).toEqual([{ value: 'fra', label: 'French', count: 2 }]);
    expect(filterOptions([DVD, BD], {}, 'subtitles')).toEqual([{ value: 'deu', label: 'German', count: 2 }]);
  });

  it('matches either form', () => {
    expect(ids(filterTitles([DVD, BD], { audio: 'fra', subtitles: 'deu' }))).toEqual(['dvd', 'bd']);
  });
});

describe('filtersAvailable', () => {
  it('is true only when a title carries offers', () => {
    expect(filtersAvailable([STARFALL, PLAIN])).toBe(true);
    expect(filtersAvailable([PLAIN, title('other')])).toBe(false);
    expect(filtersAvailable([])).toBe(false);
  });
});

describe('filterOptions', () => {
  const ALL = [STARFALL, LANTERN, KITE, PLAIN];

  it('lists each value with the titles it would match, sorted by label', () => {
    expect(filterOptions(ALL, {}, 'audio')).toEqual([
      { value: 'eng', label: 'English', count: 2 },
      { value: 'jpn', label: 'Japanese', count: 2 },
    ]);
    expect(filterOptions(ALL, {}, 'subtitles')).toEqual([{ value: 'eng', label: 'English', count: 2 }]);
    // Japan, UK, US: by name, where code order (GB, JP, US) would differ
    expect(filterOptions(ALL, {}, 'country')).toEqual([
      { value: 'JP', label: 'Japan', count: 1 },
      { value: 'GB', label: 'UK', count: 1 },
      { value: 'US', label: 'US', count: 2 },
    ]);
  });

  it('sorts by name, not by code', () => {
    // German (deu) and Korean (kor) sort the same either way, so Dutch (nld) joins them: deu, kor, nld by code,
    // Dutch, German, Korean by name
    const korean = title('korean', [offer(['kor'], [], 'GB')]);
    const german = title('german', [offer(['deu'], [], 'DE')]);
    const dutch = title('dutch', [offer(['nld'], [], 'NL')]);
    expect(filterOptions([korean, german, dutch], {}, 'audio').map((o) => o.label)).toEqual(['Dutch', 'German', 'Korean']);
    // DE, GB, NL by code; Germany, Netherlands, UK by name
    expect(filterOptions([korean, german, dutch], {}, 'country').map((o) => o.label)).toEqual(['Germany', 'Netherlands', 'UK']);
  });

  it('counts with the other filters as they are', () => {
    // with English subtitles set, Japanese audio is only on Lantern Road's edition
    expect(filterOptions(ALL, { subtitles: 'eng' }, 'audio')).toEqual([
      { value: 'eng', label: 'English', count: 2 },
      { value: 'jpn', label: 'Japanese', count: 1 },
    ]);
    // the filter's own value doesn't narrow its list
    expect(filterOptions(ALL, { audio: 'eng' }, 'audio')).toEqual([
      { value: 'eng', label: 'English', count: 2 },
      { value: 'jpn', label: 'Japanese', count: 2 },
    ]);
  });

  it('leaves out a value no title would match, except the one set', () => {
    expect(filterOptions(ALL, { country: 'GB' }, 'audio')).toEqual([]);
    expect(filterOptions(ALL, { country: 'GB', audio: 'jpn' }, 'audio')).toEqual([{ value: 'jpn', label: 'Japanese', count: 0 }]);
    // a value the library doesn't have at all, from an old bookmark
    expect(filterOptions(ALL, { audio: 'kor' }, 'audio')).toEqual([
      { value: 'eng', label: 'English', count: 2 },
      { value: 'jpn', label: 'Japanese', count: 2 },
      { value: 'kor', label: 'Korean', count: 0 },
    ]);
    expect(filterOptions(ALL, { country: 'FR' }, 'country').find((o) => o.value === 'FR')).toEqual({ value: 'FR', label: countryName('FR'), count: 0 });
  });

  it('never lists codes that name no language', () => {
    const odd = title('odd', [offer(['und', 'zxx', 'mis', 'mul', 'jpn'], ['und'], null)]);
    expect(filterOptions([odd], {}, 'audio')).toEqual([{ value: 'jpn', label: 'Japanese', count: 1 }]);
    expect(filterOptions([odd], {}, 'subtitles')).toEqual([]);
    expect(filterOptions([odd], {}, 'country')).toEqual([]);
  });

  it('names a language it has no name for by its code', () => {
    expect(filterOptions([title('x', [offer(['qaa'], [], null)])], {}, 'audio')).toEqual([{ value: 'qaa', label: 'qaa', count: 1 }]);
  });

  it("names a language the app's table lacks by its English name", () => {
    expect(filterOptions([title('x', [offer(['gle'], [], null)])], {}, 'audio')).toEqual([{ value: 'gle', label: 'Irish', count: 1 }]);
  });

  it('names a country as the edition labels do', () => {
    expect(filterOptions([title('x', [offer([], [], 'HK')])], {}, 'country')).toEqual([{ value: 'HK', label: 'Hong Kong', count: 1 }]);
  });
});

describe('filterLanguageName', () => {
  it("takes the app's name, else the English name, else the code", () => {
    expect(filterLanguageName('jpn')).toBe('Japanese');
    expect(filterLanguageName('gle')).toBe('Irish');
    expect(filterLanguageName('qaa')).toBe('qaa');
  });
});

describe('detailMatches', () => {
  const detail = (t: TitleSummary, matches?: boolean): TitleDetail => ({
    title: t, banner: null, related: [], extras: [], seriesId: t.id, splitFrom: null, joinedWith: null,
    seasons: [{
      id: `${t.id}#s`, label: 'Season 1', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: t.id, discs: [], episodes: null, extras: [],
      editions: matches === undefined ? [] : [{ key: 'a', label: 'A', region: null, publisher: null, catalogueNumbers: [], languages: { audio: [], subtitles: [] }, discCount: 1, preferred: true, shown: true, matches }],
    }],
  });

  it("is true when the title's offers match, or one edition says it matches", () => {
    expect(detailMatches(detail(STARFALL), { country: 'JP' })).toBe(true);
    expect(detailMatches(detail(PLAIN, true), { country: 'JP' })).toBe(true);
  });

  it('is false when neither the offers nor any edition match', () => {
    expect(detailMatches(detail(STARFALL), { country: 'FR' })).toBe(false);
    expect(detailMatches(detail(PLAIN, false), { country: 'JP' })).toBe(false);
  });

  it('is true with no filter set', () => {
    expect(detailMatches(detail(PLAIN), {})).toBe(true);
  });
});

describe('countryName', () => {
  it('names a country in English, like the language names, whatever the browser language', async () => {
    vi.stubGlobal('navigator', { language: 'ja-JP', languages: ['ja-JP'] });
    vi.resetModules();
    try {
      const fresh = await import('./filter-model');
      expect(fresh.countryName('FR')).toBe('France');
      expect(fresh.countryName('BR')).toBe('Brazil');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('names a country, the code where there is no name', () => {
    expect(countryName('JP')).toBe('Japan');
    expect(countryName('BR')).toBe('Brazil');
    expect(countryName('Q1')).toBe('Q1');
  });

  it("uses the edition labels' name where they have one", () => {
    expect(countryName('HK')).toBe('Hong Kong');
    expect(countryName('US')).toBe('US');
    expect(countryName('GB')).toBe('UK');
    expect(countryName('KR')).toBe('Korea');
  });
});

describe('countryInText', () => {
  it('puts "the" before the names English gives one', () => {
    expect(countryInText('US')).toBe('the US');
    expect(countryInText('GB')).toBe('the UK');
    expect(countryInText('NL')).toBe('the Netherlands');
    expect(countryInText('PH')).toBe('the Philippines');
    expect(countryInText('KY')).toBe('the Cayman Islands');
  });

  it('leaves other names bare, and a code with no name as it is', () => {
    expect(countryInText('JP')).toBe('Japan');
    expect(countryInText('KR')).toBe('Korea');
    expect(countryInText('BR')).toBe('Brazil');
    expect(countryInText('Q1')).toBe('Q1');
  });
});
