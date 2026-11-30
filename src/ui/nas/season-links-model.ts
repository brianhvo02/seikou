// SPDX-License-Identifier: LGPL-3.0-or-later
import type { SeasonLinkItem } from '@seikou/nas/nas-api';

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
