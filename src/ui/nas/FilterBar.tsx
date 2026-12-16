// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ReactElement, Ref } from 'react';
import type { TitleSummary } from '@seikou/nas/nas-api';
import { anyFilter, type OfferFilters } from '@seikou/nas/offers';
import { filterOptions, filtersAvailable, type FilterOption } from './filter-model';

interface FilterBarProps {
  /** The titles of the shelf shown, whose offers the pickers list and count; the search text never narrows them. */
  readonly titles: readonly TitleSummary[];
  /** The filters set, as the address has them. */
  readonly filters: OfferFilters;
  /** The filters as the person changed them: the caller pushes a new entry, so Back undoes a change. */
  readonly onChange: (next: OfferFilters) => void;
  /** The row's element, for the pinned header's marker to watch. */
  readonly barRef?: Ref<HTMLDivElement>;
}

type Which = 'audio' | 'subtitles' | 'country';

const PICKERS: readonly { readonly which: Which; readonly label: string }[] = [
  { which: 'audio', label: 'Audio' },
  { which: 'subtitles', label: 'Subtitles' },
  { which: 'country', label: 'Country' },
];

/** `filters` with `which` set to `value`, or with it gone for the empty value (Any). */
function withValue(filters: OfferFilters, which: Which, value: string): OfferFilters {
  const { [which]: _dropped, ...rest } = filters;
  return value === '' ? rest : { ...rest, [which]: value };
}

/**
 * One picker: a pill reading its name and value, under a native select stretched over the whole pill (transparent), so
 * a click or tap anywhere opens the list and the arrow keys measure the pill: the next picker is then the nearest
 * control to the side, not the search field above.
 */
function Picker({ titles, filters, which, label, onChange }: FilterBarProps & { readonly which: Which; readonly label: string }): ReactElement {
  const value = filters[which] ?? '';
  const options = filterOptions(titles, filters, which);
  const text = (o: FilterOption): string => `${o.label} (${o.count})`;
  const set = options.find((o) => o.value === value);
  return (
    <div className={value === '' ? 'title-filter' : 'title-filter set'}>
      <span className="title-filter-name" aria-hidden="true">
        {label}
      </span>
      <span className="title-filter-value" aria-hidden="true">
        {set ? set.label : 'Any'}
      </span>
      <select aria-label={label} data-testid={`filter-${which}`} value={value} onChange={(e) => onChange(withValue(filters, which, e.target.value))}>
        <option value="">Any</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {text(o)}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * The library's filters: Audio, Subtitles and Country as native selects (the arrow keys and a remote move over a closed
 * one and Enter opens it), and Clear filters while any is set. Nothing over titles with no offers and no filter set.
 */
export function FilterBar({ titles, filters, onChange, barRef }: FilterBarProps): ReactElement | null {
  if (!filtersAvailable(titles) && !anyFilter(filters)) return null;
  return (
    <div className="title-filters" role="group" aria-label="Filters" data-testid="filter-bar" ref={barRef}>
      {PICKERS.map((p) => (
        <Picker key={p.which} titles={titles} filters={filters} which={p.which} label={p.label} onChange={onChange} />
      ))}
      {anyFilter(filters) && (
        <button type="button" className="title-link title-filters-clear" data-testid="filter-clear" onClick={() => onChange({})}>
          Clear filters
        </button>
      )}
    </div>
  );
}
