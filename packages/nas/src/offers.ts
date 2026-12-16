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
 * An edition's facts for the filters: its audio and subtitle codes, those that name no language left out, and its
 * region as the country. Takes the catalogue's edition or the `EditionSummary` built from it, which carry the same
 * facts, so a title's offers and a detail's `matches` read an edition one way.
 * @internal
 */
export function editionOffer(edition: {
  readonly region: string | null;
  readonly languages: { readonly audio: readonly string[]; readonly subtitles: readonly string[] };
}): TitleOffer {
  return { audio: edition.languages.audio.filter(namesLanguage), subtitles: edition.languages.subtitles.filter(namesLanguage), country: edition.region };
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
 * dropped too, since no picker ever offers one.
 * @internal
 */
export function readOfferFilters(params: URLSearchParams): OfferFilters {
  const ascii = (key: string): string | undefined => {
    const value = params.get(key);
    return value !== null && ASCII_LETTERS.test(value) ? value : undefined;
  };
  const audio = ascii('audio')?.toLowerCase();
  const subtitles = ascii('subs')?.toLowerCase();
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
