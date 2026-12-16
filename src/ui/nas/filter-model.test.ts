import { describe, expect, it, vi } from 'vitest';
import type { TitleSummary } from '@seikou/nas/nas-api';
import type { TitleOffer } from '@seikou/nas/offers';
import { countryInText, countryName, filterOptions, filterTitles, filtersAvailable } from './filter-model';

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
    // Japan, United Kingdom, United States: by name, where code order (GB, JP, US) would differ
    expect(filterOptions(ALL, {}, 'country')).toEqual([
      { value: 'JP', label: 'Japan', count: 1 },
      { value: 'GB', label: 'United Kingdom', count: 1 },
      { value: 'US', label: 'United States', count: 2 },
    ]);
  });

  it('sorts by name, not by code', () => {
    // German (deu) and Korean (kor) sort the same either way, so Dutch (nld) joins them: deu, kor, nld by code,
    // Dutch, German, Korean by name
    const korean = title('korean', [offer(['kor'], [], 'KR')]);
    const german = title('german', [offer(['deu'], [], 'DE')]);
    const dutch = title('dutch', [offer(['nld'], [], 'NL')]);
    expect(filterOptions([korean, german, dutch], {}, 'audio').map((o) => o.label)).toEqual(['Dutch', 'German', 'Korean']);
    // DE, KR, NL by code; Germany, Netherlands, South Korea by name
    expect(filterOptions([korean, german, dutch], {}, 'country').map((o) => o.label)).toEqual(['Germany', 'Netherlands', 'South Korea']);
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
});

describe('countryName', () => {
  it('names a country in English, like the language names, whatever the browser language', async () => {
    vi.stubGlobal('navigator', { language: 'ja-JP', languages: ['ja-JP'] });
    vi.resetModules();
    try {
      const fresh = await import('./filter-model');
      expect(fresh.countryName('US')).toBe('United States');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('names a country, the code where there is no name', () => {
    expect(countryName('JP')).toBe('Japan');
    expect(countryName('Q1')).toBe('Q1');
  });
});

describe('countryInText', () => {
  it('puts "the" before the names English gives one', () => {
    expect(countryInText('US')).toBe('the United States');
    expect(countryInText('GB')).toBe('the United Kingdom');
    expect(countryInText('NL')).toBe('the Netherlands');
    expect(countryInText('PH')).toBe('the Philippines');
    expect(countryInText('KY')).toBe('the Cayman Islands');
  });

  it('leaves other names bare, and a code with no name as it is', () => {
    expect(countryInText('JP')).toBe('Japan');
    expect(countryInText('KR')).toBe('South Korea');
    expect(countryInText('Q1')).toBe('Q1');
  });
});
