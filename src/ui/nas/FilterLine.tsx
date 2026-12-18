// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ReactElement } from 'react';
import { anyFilter, type OfferFilters } from '@seikou/nas/offers';
import { countryInText, filterLanguageName } from './filter-model';

interface FilterLineProps {
  /** The library's filters the title was asked for with. */
  readonly filters: OfferFilters;
  /** Whether the title has something they match (`detailMatches`): else the line says no edition does. */
  readonly matched: boolean;
  /** Shows the screen as the person normally sees it, without the filters. */
  readonly onShowAll: () => void;
}

/** "Showing editions with Japanese audio, English subtitles, from Japan.": the filters set, in that order. */
function showingText(filters: OfferFilters): string {
  const parts = [
    ...(filters.audio !== undefined ? [`${filterLanguageName(filters.audio)} audio`] : []),
    ...(filters.subtitles !== undefined ? [`${filterLanguageName(filters.subtitles)} subtitles`] : []),
  ];
  const withParts = parts.length > 0 ? ` with ${parts.join(', ')}` : '';
  const from = filters.country !== undefined ? `${parts.length > 0 ? ',' : ''} from ${countryInText(filters.country)}` : '';
  return `Showing editions${withParts}${from}.`;
}

/**
 * The line a title, season or extras screen shows while the library's filters are carried: which editions it shows,
 * or that none of the title's matches, with Show all. Nothing with no filter set.
 */
export function FilterLine({ filters, matched, onShowAll }: FilterLineProps): ReactElement | null {
  if (!anyFilter(filters)) return null;
  return (
    <div className="split-line filter-line" data-testid="filter-line" data-match={matched ? 'true' : 'false'}>
      <span>{matched ? showingText(filters) : 'No edition of this title matches these filters.'}</span>
      <button
        type="button"
        className="subtitle-add"
        data-testid="filter-line-clear"
        onClick={(e) => {
          // the button goes with the line: the focus goes to the screen's heading, which stays
          e.currentTarget.closest('section')?.querySelector<HTMLElement>('[data-focus-heading]')?.focus();
          onShowAll();
        }}
      >
        Show all
      </button>
    </div>
  );
}
