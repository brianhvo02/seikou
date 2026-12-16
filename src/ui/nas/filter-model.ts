// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The library's filters by audio language, subtitle language and release country, for the screens: which titles
 * match, what each picker lists with how many titles each entry would leave, and a country's name. A title matches
 * when one of its editions' facts (`TitleSummary.offers`) has every set value. Original code.
 */
import type { TitleSummary } from '@seikou/nas/nas-api';
import { anyFilter, namesLanguage, offerMatches, type OfferFilters, type TitleOffer } from '@seikou/nas/offers';
import { languageName } from './edition-model';

/** Whether any title carries offers: the pickers are shown only then. */
export function filtersAvailable(titles: readonly TitleSummary[]): boolean {
  return titles.some((t) => t.offers !== undefined && t.offers.length > 0);
}

/** Whether one of the title's offers meets every set filter; true for every title with none set. */
function titleMatches(title: TitleSummary, filters: OfferFilters): boolean {
  if (!anyFilter(filters)) return true;
  return (title.offers ?? []).some((offer) => offerMatches(offer, filters));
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

/** An offer's values for one filter, those that name no language left out. */
function offerValues(offer: TitleOffer, which: 'audio' | 'subtitles' | 'country'): readonly string[] {
  if (which === 'country') return offer.country === null ? [] : [offer.country];
  return offer[which].filter(namesLanguage);
}

/** The entries of `which` over `titles` with the other two filters applied, by label; a value with no title is left out unless it is the one set. */
export function filterOptions(titles: readonly TitleSummary[], filters: OfferFilters, which: 'audio' | 'subtitles' | 'country'): FilterOption[] {
  const values = new Set<string>();
  for (const title of titles) for (const offer of title.offers ?? []) for (const value of offerValues(offer, which)) values.add(value);
  const set = filters[which];
  if (set !== undefined) values.add(set);
  const name = which === 'country' ? countryName : languageName;
  const options: FilterOption[] = [];
  for (const value of values) {
    const narrowed: OfferFilters = { ...filters, [which]: value };
    const count = titles.reduce((n, t) => (titleMatches(t, narrowed) ? n + 1 : n), 0);
    if (count > 0 || value === set) options.push({ value, label: name(value), count });
  }
  return options.sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}

/** The country namer, made once; null where the runtime can't name regions. */
let regionNames: Intl.DisplayNames | null | undefined;

/** A country's name in English, as the language names are, the code where there is none. */
export function countryName(code: string): string {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' });
    } catch {
      regionNames = null;
    }
  }
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Countries whose English name takes "the" in running text, by code: names of a union, kingdom or republic in full
 * (the United States, the Dominican Republic) and plurals (the Netherlands, the Philippines). A name ending in
 * "Islands" takes it too, whatever its code.
 */
const WITH_ARTICLE = new Set(['AE', 'BS', 'CF', 'DO', 'GB', 'GM', 'KM', 'MV', 'NL', 'PH', 'SC', 'US']);

/**
 * A country's name as running text puts it, with "the" where English uses one ("from the United States", "from
 * Japan"); the picker's entries keep the bare name from `countryName`.
 */
export function countryInText(code: string): string {
  const name = countryName(code);
  if (name === code) return name;
  return WITH_ARTICLE.has(code) || / Islands$/.test(name) ? `the ${name}` : name;
}
