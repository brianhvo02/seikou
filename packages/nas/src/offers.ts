// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The library's filters by audio language, subtitle language and release country: an edition's facts as the NAS
 * sends them (`TitleSummary.offers`), the test of those facts against the filters, and the filters' query parameters.
 * Filters set together are true of one edition.
 */

/**
 * One edition's facts for the library's filters: its audio and subtitle language codes (ISO 639-2) and its country.
 * @internal
 */
export interface TitleOffer {
  readonly audio: readonly string[];
  readonly subtitles: readonly string[];
  /** A country code (`JP`, `US`), else null. */
  readonly country: string | null;
}

/**
 * The library's filters; a key is absent when that filter is not set.
 * @internal
 */
export interface OfferFilters {
  /** An audio language code, three lower-case letters. */
  readonly audio?: string;
  /** A subtitle language code, three lower-case letters. */
  readonly subtitles?: string;
  /** A country code, two upper-case letters. */
  readonly country?: string;
}

const LANGUAGE = /^[a-z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;
/** ASCII letters only, tested before a case change: `ı` upper-cases to `I` and `K` (Kelvin) lower-cases to `k`. */
const ASCII_LETTERS = /^[A-Za-z]+$/;
/** Codes that name no language: undetermined, no linguistic content, uncoded, multiple. */
const NOT_LANGUAGES: ReadonlySet<string> = new Set(['und', 'zxx', 'mis', 'mul']);

/**
 * ISO 639-2's twenty bibliographic codes and the terminology code each stands for. DVDs name languages by the
 * bibliographic form (`fre`), Blu-rays by whatever the disc says, so one language reaches the library in two spellings.
 */
const TERMINOLOGY: ReadonlyMap<string, string> = new Map([
  ['alb', 'sqi'], ['arm', 'hye'], ['baq', 'eus'], ['bur', 'mya'], ['chi', 'zho'], ['cze', 'ces'], ['dut', 'nld'],
  ['fre', 'fra'], ['geo', 'kat'], ['ger', 'deu'], ['gre', 'ell'], ['ice', 'isl'], ['mac', 'mkd'], ['mao', 'mri'],
  ['may', 'msa'], ['per', 'fas'], ['rum', 'ron'], ['slo', 'slk'], ['tib', 'bod'], ['wel', 'cym'],
]);

/**
 * A language code in the one form the filters use: a bibliographic code (`fre`, `ger`, `chi`) becomes its terminology
 * code (`fra`, `deu`, `zho`); every other code is returned as given. An edition's offer and an address's filter both
 * pass through here, so "French" is one filter value whichever form a disc used.
 * @internal
 */
export function languageCode(code: string): string {
  return TERMINOLOGY.get(code) ?? code;
}

/** The codes that name a language, each in the filters' form, once each, in their first order. */
function filterCodes(codes: readonly string[]): string[] {
  return [...new Set(codes.filter(namesLanguage).map(languageCode))];
}

/**
 * Whether `offer` has every filter that is set: the audio code among its audio, the subtitle code among its
 * subtitles, the country equal to its own. Codes compare as given. With no filter set every offer matches.
 * @internal
 */
export function offerMatches(offer: TitleOffer, filters: OfferFilters): boolean {
  if (filters.audio !== undefined && !offer.audio.includes(filters.audio)) return false;
  if (filters.subtitles !== undefined && !offer.subtitles.includes(filters.subtitles)) return false;
  if (filters.country !== undefined && offer.country !== filters.country) return false;
  return true;
}

/**
 * An edition's facts for the filters: its audio and subtitle codes, those that name no language left out and each
 * folded by `languageCode` (a code that folds onto one already there is kept once), and its region as the country. Takes the catalogue's edition or the `EditionSummary` built from it, which carry the same
 * facts, so a title's offers and a detail's `matches` read an edition one way.
 * @internal
 */
export function editionOffer(edition: {
  readonly region: string | null;
  readonly languages: { readonly audio: readonly string[]; readonly subtitles: readonly string[] };
}): TitleOffer {
  return { audio: filterCodes(edition.languages.audio), subtitles: filterCodes(edition.languages.subtitles), country: edition.region };
}

/**
 * An edition's facts for the filters, one offer per country it has: `editionOffer`'s facts with its region, then with
 * each other country in `countries` (one edition tag sorted in two places of a season whose countries differ), so a
 * country filter finds the edition by any of them. One offer for an edition of one country or none.
 * @internal
 */
export function editionOffers(edition: {
  readonly region: string | null;
  readonly countries?: readonly string[];
  readonly languages: { readonly audio: readonly string[]; readonly subtitles: readonly string[] };
}): TitleOffer[] {
  const offer = editionOffer(edition);
  const others = (edition.countries ?? []).filter((c) => c !== edition.region);
  return [offer, ...[...new Set(others)].map((country) => ({ ...offer, country }))];
}

/**
 * Whether one of an edition's offers (`editionOffers`) has every filter that is set.
 * @internal
 */
export function editionMatches(
  edition: Parameters<typeof editionOffers>[0], filters: OfferFilters,
): boolean {
  return editionOffers(edition).some((offer) => offerMatches(offer, filters));
}

/**
 * Whether any of the filters is set.
 * @internal
 */
export function anyFilter(filters: OfferFilters): boolean {
  return filters.audio !== undefined || filters.subtitles !== undefined || filters.country !== undefined;
}

/**
 * Reads `audio`, `subs`, `country`; drops a malformed value. A value of ASCII letters only is lower-cased (a language)
 * or upper-cased (a country) before its shape is tested. A language code that names no language (`namesLanguage`) is
 * dropped too, since no picker ever offers one, and a bibliographic code is read as its terminology code
 * (`languageCode`): `audio=fre` means `fra`.
 * @internal
 */
export function readOfferFilters(params: URLSearchParams): OfferFilters {
  const ascii = (key: string): string | undefined => {
    const value = params.get(key);
    return value !== null && ASCII_LETTERS.test(value) ? value : undefined;
  };
  const lower = (key: string): string | undefined => {
    const value = ascii(key)?.toLowerCase();
    return value === undefined ? undefined : languageCode(value);
  };
  const audio = lower('audio');
  const subtitles = lower('subs');
  const country = ascii('country')?.toUpperCase();
  return {
    ...(audio !== undefined && LANGUAGE.test(audio) && namesLanguage(audio) ? { audio } : {}),
    ...(subtitles !== undefined && LANGUAGE.test(subtitles) && namesLanguage(subtitles) ? { subtitles } : {}),
    ...(country !== undefined && COUNTRY.test(country) ? { country } : {}),
  };
}

/**
 * Sets or deletes the three parameters on `params`, leaving the others as they are.
 * @internal
 */
export function writeOfferFilters(params: URLSearchParams, filters: OfferFilters): void {
  const put = (key: string, value: string | undefined): void => {
    if (value === undefined) params.delete(key);
    else params.set(key, value);
  };
  put('audio', filters.audio);
  put('subs', filters.subtitles);
  put('country', filters.country);
}

/**
 * Whether `code` names a language a filter can offer (not und, zxx, mis, mul).
 * @internal
 */
export function namesLanguage(code: string): boolean {
  return !NOT_LANGUAGES.has(code);
}

/** Short English names of the countries editions most often come from, as an edition's built label shows them. */
const REGION_NAMES: Readonly<Record<string, string>> = {
  JP: 'Japan', US: 'US', GB: 'UK', CA: 'Canada', AU: 'Australia', NZ: 'New Zealand', FR: 'France', DE: 'Germany',
  IT: 'Italy', ES: 'Spain', KR: 'Korea', TW: 'Taiwan', HK: 'Hong Kong', CN: 'China',
};

/**
 * A country's short name as an edition's label shows it ("Japan", "US", "Hong Kong"), else null: the country filter
 * names a country the same way, falling back to the browser's name for one this list lacks.
 * @internal
 */
export function regionName(code: string): string | null {
  return Object.hasOwn(REGION_NAMES, code) ? REGION_NAMES[code]! : null;
}
