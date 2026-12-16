// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The library's filters by audio language, subtitle language and release country, for the screens: which titles
 * match, what each picker lists with how many titles each entry would leave, and a country's name. A title matches
 * when one of its editions' facts (`TitleSummary.offers`) has every set value. Original code.
 */
import type { TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import { anyFilter, editionOffer, offerMatches, regionName, type OfferFilters, type TitleOffer } from '@seikou/nas/offers';
import { languageName } from './edition-model';

/** Whether any title carries offers: the pickers are shown only then. */
export function filtersAvailable(titles: readonly TitleSummary[]): boolean {
  return titles.some((t) => t.offers !== undefined && t.offers.length > 0);
}

/**
 * A title's offers with their codes folded as the NAS folds them now (`editionOffer`): a NAS from before the fold
 * sent each disc's own form, `fre` beside `fra`, which would split one language in the pickers and miss in a match.
 */
function offersOf(title: TitleSummary): readonly TitleOffer[] {
  return (title.offers ?? []).map((o) => editionOffer({ region: o.country, languages: o }));
}

/** Whether one of the title's offers meets every set filter; true for every title with none set. */
function titleMatches(title: TitleSummary, filters: OfferFilters): boolean {
  if (!anyFilter(filters)) return true;
  return offersOf(title).some((offer) => offerMatches(offer, filters));
}

/**
 * Whether a title's detail has something the filters match: one of the title's offers, or an edition the NAS marked as
 * matching (`EditionSummary.matches`); true with no filter set. False is what an address with filters the title
 * doesn't meet (a related title, a stale or hand-typed address) gives.
 */
export function detailMatches(detail: TitleDetail, filters: OfferFilters): boolean {
  return titleMatches(detail.title, filters) || detail.seasons.some((s) => s.editions.some((e) => e.matches === true));
}

/** The titles one of whose offers meets every set filter; all of them with none set. */
export function filterTitles(titles: readonly TitleSummary[], filters: OfferFilters): TitleSummary[] {
  return titles.filter((t) => titleMatches(t, filters));
}

/** One picker's entries. */
export interface FilterOption {
  /** The code the filter is set to: a language (`jpn`) or a country (`JP`). */
  readonly value: string;
  /** The value's name as the picker shows it. */
  readonly label: string;
  /** How many titles would match with this value set and the other filters as they are. */
  readonly count: number;
}

/** A folded offer's values for one filter (codes that name no language are already left out). */
function offerValues(offer: TitleOffer, which: 'audio' | 'subtitles' | 'country'): readonly string[] {
  if (which === 'country') return offer.country === null ? [] : [offer.country];
  return offer[which];
}

/** The entries of `which` over `titles` with the other two filters applied, by label; a value with no title is left out unless it is the one set. */
export function filterOptions(titles: readonly TitleSummary[], filters: OfferFilters, which: 'audio' | 'subtitles' | 'country'): FilterOption[] {
  const values = new Set<string>();
  for (const title of titles) for (const offer of offersOf(title)) for (const value of offerValues(offer, which)) values.add(value);
  const set = filters[which];
  if (set !== undefined) values.add(set);
  const name = which === 'country' ? countryName : filterLanguageName;
  const options: FilterOption[] = [];
  for (const value of values) {
    const narrowed: OfferFilters = { ...filters, [which]: value };
    const count = titles.reduce((n, t) => (titleMatches(t, narrowed) ? n + 1 : n), 0);
    if (count > 0 || value === set) options.push({ value, label: name(value), count });
  }
  return options.sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}

/** The language and country namers, made once; null where the runtime can't name them. */
let languageNames: Intl.DisplayNames | null | undefined;
let regionNames: Intl.DisplayNames | null | undefined;

/** `code` named in English by `Intl.DisplayNames`, else null (no namer, no name, or a code it refuses). */
function intlName(namer: Intl.DisplayNames | null, code: string): string | null {
  try {
    const name = namer?.of(code);
    return name !== undefined && name !== code ? name : null;
  } catch {
    return null;
  }
}

/** A namer in English of `type`, or null where the runtime has none. */
function englishNamer(type: 'language' | 'region'): Intl.DisplayNames | null {
  try {
    return new Intl.DisplayNames(['en'], { type, fallback: 'code' });
  } catch {
    return null;
  }
}

/**
 * A language's name as the pickers and the filter line give it: the app's own name (`languageName`), else its English
 * name from the browser, else the code.
 */
export function filterLanguageName(code: string): string {
  const own = languageName(code);
  if (own !== code) return own;
  if (languageNames === undefined) languageNames = englishNamer('language');
  return intlName(languageNames, code) ?? code;
}

/**
 * A country's name in English, as the language names are: the short name an edition's label uses ("US", "Hong Kong"),
 * else the browser's English name, else the code.
 */
export function countryName(code: string): string {
  const short = regionName(code);
  if (short !== null) return short;
  if (regionNames === undefined) regionNames = englishNamer('region');
  return intlName(regionNames, code) ?? code;
}

/**
 * Countries whose English name takes "the" in running text, by code: names of a union, kingdom or republic, short or
 * in full (the US, the UK, the Dominican Republic) and plurals (the Netherlands, the Philippines). A name ending in
 * "Islands" takes it too, whatever its code.
 */
const WITH_ARTICLE = new Set(['AE', 'BS', 'CF', 'DO', 'GB', 'GM', 'KM', 'MV', 'NL', 'PH', 'SC', 'US']);

/**
 * A country's name as running text puts it, with "the" where English uses one ("from the US", "from the
 * Netherlands", "from Japan"); the picker's entries keep the bare name from `countryName`.
 */
export function countryInText(code: string): string {
  const name = countryName(code);
  // a code with no name stays bare; "US" is a name that is also its code
  if (name === code && regionName(code) === null) return name;
  return WITH_ARTICLE.has(code) || / Islands$/.test(name) ? `the ${name}` : name;
}
