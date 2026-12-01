// SPDX-License-Identifier: LGPL-3.0-or-later
import type { OwnerChoice, RereadingItem, RereadingPlace, SeasonLinkItem, SeriesJoinItem, SeriesLinkItem } from '@seikou/nas/nas-api';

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

/** A join link as the owner reads it: the two titles the series show as on their own, `<A title> + <B title>`. */
export function joinTitle(item: SeriesJoinItem): string {
  return `${item.earlier.titleName} + ${item.later.titleName}`;
}

/** What stands between the two and the signals that say they are one show, joined with ` · `. */
export function joinSignalsText(item: SeriesJoinItem): string {
  const parts: string[] = [];
  if (item.via.length > 0) parts.push(`Through ${item.via.join(', ')}`);
  if (item.namesRelated === true) parts.push('Names related');
  if (item.tmdbSame === true) parts.push('TMDB: same show');
  else if (item.tmdbSame === false) parts.push('TMDB: different shows');
  if (item.datesInOrder === true) parts.push('Aired in order');
  else if (item.datesInOrder === false) parts.push('The later one aired first');
  return parts.join(' · ');
}

/** Whether a suggested join is one title in the library now, in the owner's words. */
export function joinStateText(item: SeriesJoinItem): string {
  return item.joined ? 'Joined now' : 'Kept as two shows';
}

/** The message for a joined shows setting that couldn't be saved. */
export function seriesJoinError(err: unknown): string {
  return `Couldn't save the joined shows setting: ${err instanceof Error ? err.message : String(err)}`;
}

/** A re-reading's place as the owner reads it: the title, then the season and part it shows as, else the bare number. */
export function rereadPlaceText(place: RereadingPlace): string {
  const season = place.label === null ? `Season ${place.place}` : `Season ${place.label.season}${place.label.part !== null ? ` · Part ${place.label.part}` : ''}`;
  return `${place.titleName} · ${season}`;
}

/**
 * A Re-filed discs row's place line: where the disc is shown, the one place suggested, or, for a suggestion with no
 * one place, where it was filed and the season it is suggested for when the rule named one.
 */
export function rereadPlaceLine(item: RereadingItem): string {
  if (item.target !== null) return `${item.automatic ? 'Shown in' : 'Suggested:'} ${rereadPlaceText(item.target)}`;
  const filed = `Filed in ${rereadPlaceText(item.filed)}`;
  return item.suggestedSeason !== null ? `${filed} · Suggested: Season ${item.suggestedSeason}` : filed;
}

/**
 * The owner choice "Move it" saves for a suggestion: the target's raw series and raw place, never a joined number, with
 * the disc number the owner's choice gave; null when the suggestion has no one place to move to.
 */
export function moveChoice(item: RereadingItem): OwnerChoice | null {
  return item.target === null ? null : { kind: 'title', titleId: item.target.seriesId, season: item.target.place, disc: item.disc };
}

/** The message for a re-filed disc whose setting couldn't be saved. */
export function rereadError(err: unknown): string {
  return `Couldn't save the re-filed disc: ${err instanceof Error ? err.message : String(err)}`;
}
