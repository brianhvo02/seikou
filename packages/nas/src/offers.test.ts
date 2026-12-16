// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { anyFilter, editionMatches, editionOffer, editionOffers, languageCode, namesLanguage, regionName, offerMatches, readOfferFilters, writeOfferFilters, type TitleOffer } from './offers';

const JP: TitleOffer = { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' };
const US: TitleOffer = { audio: ['jpn', 'eng'], subtitles: ['eng'], country: 'US' };
const NONE: TitleOffer = { audio: ['jpn'], subtitles: [], country: null };

describe('offerMatches', () => {
  it('matches every offer when no filter is set', () => {
    expect(offerMatches(JP, {})).toBe(true);
    expect(offerMatches(NONE, {})).toBe(true);
  });

  it('matches an audio language alone', () => {
    expect(offerMatches(US, { audio: 'eng' })).toBe(true);
    expect(offerMatches(JP, { audio: 'eng' })).toBe(false);
  });

  it('matches a subtitle language alone', () => {
    expect(offerMatches(JP, { subtitles: 'jpn' })).toBe(true);
    expect(offerMatches(US, { subtitles: 'jpn' })).toBe(false);
  });

  it('matches a country alone, and never an offer with no country', () => {
    expect(offerMatches(US, { country: 'US' })).toBe(true);
    expect(offerMatches(JP, { country: 'US' })).toBe(false);
    expect(offerMatches(NONE, { country: 'JP' })).toBe(false);
  });

  it('needs every set filter true of the one offer', () => {
    expect(offerMatches(US, { audio: 'eng', subtitles: 'eng', country: 'US' })).toBe(true);
    expect(offerMatches(US, { audio: 'eng', subtitles: 'jpn', country: 'US' })).toBe(false);
    expect(offerMatches(JP, { audio: 'jpn', subtitles: 'jpn', country: 'US' })).toBe(false);
  });

  it('compares codes as given', () => {
    expect(offerMatches(JP, { audio: 'JPN' })).toBe(false);
    expect(offerMatches(JP, { country: 'jp' })).toBe(false);
  });
});

describe('editionOffers and editionMatches', () => {
  const languages = { audio: ['jpn', 'eng'], subtitles: ['fre'] };

  it('gives one offer for an edition of one country or none', () => {
    expect(editionOffers({ region: 'JP', languages })).toEqual([{ audio: ['jpn', 'eng'], subtitles: ['fra'], country: 'JP' }]);
    expect(editionOffers({ region: null, languages })).toEqual([{ audio: ['jpn', 'eng'], subtitles: ['fra'], country: null }]);
  });

  it('gives one offer per country, the region first, for an edition of two places that disagree', () => {
    expect(editionOffers({ region: 'JP', countries: ['JP', 'US'], languages }).map((o) => o.country)).toEqual(['JP', 'US']);
    expect(editionMatches({ region: 'JP', countries: ['JP', 'US'], languages }, { country: 'US', audio: 'jpn' })).toBe(true);
    expect(editionMatches({ region: 'JP', countries: ['JP', 'US'], languages }, { country: 'GB' })).toBe(false);
    expect(editionMatches({ region: 'JP', languages }, { country: 'US' })).toBe(false);
  });
});

describe('anyFilter', () => {
  it('is true when one filter is set', () => {
    expect(anyFilter({})).toBe(false);
    expect(anyFilter({ audio: 'jpn' })).toBe(true);
    expect(anyFilter({ subtitles: 'eng' })).toBe(true);
    expect(anyFilter({ country: 'JP' })).toBe(true);
  });
});

describe('readOfferFilters', () => {
  it('reads the three parameters', () => {
    expect(readOfferFilters(new URLSearchParams('audio=jpn&subs=eng&country=JP'))).toEqual({ audio: 'jpn', subtitles: 'eng', country: 'JP' });
    expect(readOfferFilters(new URLSearchParams(''))).toEqual({});
  });

  it('lower-cases a language and upper-cases a country before testing the shape', () => {
    expect(readOfferFilters(new URLSearchParams('audio=JPN&country=jp'))).toEqual({ audio: 'jpn', country: 'JP' });
  });

  it('drops a malformed value', () => {
    expect(readOfferFilters(new URLSearchParams('audio=ja'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('audio=japan'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('subs=e1g'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('country=JPN'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('country=1X'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('audio=ja&subs=eng&country=JPN'))).toEqual({ subtitles: 'eng' });
  });

  it('drops letters outside ASCII that change case into ASCII ones', () => {
    // a dotless i upper-cases to I, a long s to S, the Kelvin sign lower-cases to k
    expect(readOfferFilters(new URLSearchParams('country=\u0131t'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('country=u\u017F'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('audio=\u212Aor'))).toEqual({});
    expect(readOfferFilters(new URLSearchParams('subs=\u212Aor&country=it'))).toEqual({ country: 'IT' });
  });
});

describe('readOfferFilters and codes that name no language', () => {
  it('drops und, zxx, mis and mul, so an address can never set one', () => {
    for (const code of ['und', 'zxx', 'mis', 'mul', 'UND']) {
      expect(readOfferFilters(new URLSearchParams(`audio=${code}`))).toEqual({});
      expect(readOfferFilters(new URLSearchParams(`subs=${code}&country=JP`))).toEqual({ country: 'JP' });
    }
  });
});

describe('writeOfferFilters', () => {
  it('round-trips through readOfferFilters', () => {
    const params = new URLSearchParams('q=kite');
    const filters = { audio: 'jpn', subtitles: 'eng', country: 'JP' };
    writeOfferFilters(params, filters);
    expect(params.get('q')).toBe('kite');
    expect(readOfferFilters(params)).toEqual(filters);
  });

  it('deletes the keys that are not set', () => {
    const params = new URLSearchParams('audio=jpn&subs=eng&country=JP&q=kite');
    writeOfferFilters(params, { subtitles: 'fra' });
    expect(params.has('audio')).toBe(false);
    expect(params.has('country')).toBe(false);
    expect(params.get('subs')).toBe('fra');
    expect(params.get('q')).toBe('kite');
  });
});

describe('namesLanguage', () => {
  it('is false for the codes that name no language', () => {
    for (const code of ['und', 'zxx', 'mis', 'mul']) expect(namesLanguage(code)).toBe(false);
    expect(namesLanguage('jpn')).toBe(true);
    expect(namesLanguage('eng')).toBe(true);
  });
});

describe('languageCode', () => {
  it('folds each of the twenty bibliographic forms to its terminology form', () => {
    const pairs: [string, string][] = [
      ['alb', 'sqi'], ['arm', 'hye'], ['baq', 'eus'], ['bur', 'mya'], ['chi', 'zho'], ['cze', 'ces'], ['dut', 'nld'],
      ['fre', 'fra'], ['geo', 'kat'], ['ger', 'deu'], ['gre', 'ell'], ['ice', 'isl'], ['mac', 'mkd'], ['mao', 'mri'],
      ['may', 'msa'], ['per', 'fas'], ['rum', 'ron'], ['slo', 'slk'], ['tib', 'bod'], ['wel', 'cym'],
    ];
    expect(pairs).toHaveLength(20);
    for (const [b, t] of pairs) {
      expect(languageCode(b)).toBe(t);
      expect(languageCode(t)).toBe(t);
    }
    expect(languageCode('jpn')).toBe('jpn');
  });
});

describe('B and T forms of one language', () => {
  it('editionOffer folds them and keeps one of each', () => {
    const offer = editionOffer({ region: 'FR', languages: { audio: ['fre', 'fra', 'eng'], subtitles: ['ger', 'deu', 'und'] } });
    expect(offer).toEqual({ audio: ['fra', 'eng'], subtitles: ['deu'], country: 'FR' });
  });

  it('readOfferFilters reads a B form as the T form', () => {
    expect(readOfferFilters(new URLSearchParams('audio=fre&subs=CHI'))).toEqual({ audio: 'fra', subtitles: 'zho' });
  });

  it('a DVD and a Blu-ray of one language match the same filter', () => {
    const dvd = editionOffer({ region: null, languages: { audio: ['fre'], subtitles: [] } });
    const bd = editionOffer({ region: null, languages: { audio: ['fra'], subtitles: [] } });
    const filters = readOfferFilters(new URLSearchParams('audio=fre'));
    expect(offerMatches(dvd, filters)).toBe(true);
    expect(offerMatches(bd, filters)).toBe(true);
  });
});

describe('regionName', () => {
  it("names a country as an edition's label does, else null", () => {
    expect(regionName('HK')).toBe('Hong Kong');
    expect(regionName('US')).toBe('US');
    expect(regionName('BR')).toBeNull();
    expect(regionName('constructor')).toBeNull();
  });
});
