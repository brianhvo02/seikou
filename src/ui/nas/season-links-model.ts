// SPDX-License-Identifier: LGPL-3.0-or-later
import type { SeasonLinkItem, SeriesLinkItem } from '@seikou/nas/nas-api';

/** One link as the owner reads it: the prequel's name, an arrow, the entry's name. */
export function linkTitle(item: SeasonLinkItem): string {
  return `${item.prequel.name} → ${item.entry.name}`;
}

/** The label of the button that joins the entry to its prequel's season. */
export function partButtonLabel(item: SeasonLinkItem): string {
  return `Part of Season ${item.prequel.label.season}`;
}

/** The signals that disagree on a link: what the TMDB mapping says and whether the entry's name carries a part marker. */
export function linkSignals(item: SeasonLinkItem): string {
  const tmdb = item.mapping === 'same' ? 'same season' : item.mapping === 'different' ? 'different seasons' : 'no data';
  const name = item.marker === null ? 'no part marker' : `“${item.marker}”`;
  return `TMDB: ${tmdb} · Name: ${name}`;
}

/** The message for a season link that couldn't be saved. */
export function seasonLinkError(err: unknown): string {
  return `Couldn't save the season link: ${err instanceof Error ? err.message : String(err)}`;
}

/** A spin-off link as the owner reads it: the prequel's name, an arrow, the entry's name. */
export function seriesLinkTitle(item: SeriesLinkItem): string {
  return `${item.prequel.name} → ${item.entry.name}`;
}

/** The signals that make an entry look like a show of its own, joined with ` · `; empty when none fires. */
export function seriesSignalsText(item: SeriesLinkItem): string {
  const parts: string[] = [];
  if (item.namesUnrelated === true) parts.push('Names unrelated');
  if (item.tmdbDifferent === true) parts.push('TMDB: different shows');
  const years = item.gapYears ?? 0;
  if (item.reversedDates === true) {
    parts.push(years >= 1 ? `Aired ${years} ${years === 1 ? 'year' : 'years'} before its prequel` : 'Aired before its prequel');
  } else if (years >= 3) {
    parts.push(`${years} years apart`);
  }
  return parts.join(' · ');
}

/** Whether a suggested link is split in the library now, by the rule, in the owner's words. */
export function seriesStateText(item: SeriesLinkItem): string {
  return item.split ? 'Split now' : 'Kept as one show';
}

/** The message for a spin-off setting that couldn't be saved. */
export function seriesLinkError(err: unknown): string {
  return `Couldn't save the spin-off setting: ${err instanceof Error ? err.message : String(err)}`;
}
