// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The marker in the library's pinned header that says filters are set once the filter row has scrolled off: the count
 * of filters as a button that brings the row back, and a button that clears them. Original code.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { watchScrolledPast, type WatchScrolledPast } from './scrolled-past';

/** "1 filter", "2 filters". */
export function filterCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'filter' : 'filters'}`;
}

interface FilterMarkerProps {
  /** How many filters are set; the marker shows only with one or more. */
  readonly count: number;
  /** The filter row, watched for scrolling off; null while there is none. */
  readonly row: HTMLElement | null;
  /** The pinned header's height: the row counts as scrolled off once it is wholly behind it. */
  readonly topInset: number;
  /** How the row is watched; the browser's `IntersectionObserver` unless a test passes a fake. */
  readonly watch?: WatchScrolledPast;
  /** Brings the filter row back into view and focuses its first picker. */
  readonly onShow: () => void;
  /** Clears every filter. */
  readonly onClear: () => void;
}

/**
 * The marker, shown while `count` filters are set and `row` has scrolled off under the pinned header. A polite live
 * region, there all along, says "2 filters set." once each time the marker appears.
 */
export function FilterMarker({ count, row, topInset, watch = watchScrolledPast, onShow, onClear }: FilterMarkerProps): ReactElement {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (row === null) {
      setPast(false);
      return;
    }
    return watch(row, topInset, setPast);
  }, [row, topInset, watch]);
  const shown = count > 0 && past;
  const label = filterCountLabel(count);
  /** What the live region says: set when the marker appears, kept while it stays, so a change of count isn't said again. */
  const [said, setSaid] = useState('');
  const wasShown = useRef(false);
  useEffect(() => {
    if (shown && !wasShown.current) setSaid(`${label} set.`);
    if (!shown) setSaid('');
    wasShown.current = shown;
  }, [shown, label]);
  return (
    <>
      <span className="visually-hidden" role="status" data-testid="filter-marker-status">
        {said}
      </span>
      {shown && (
        <div className="filter-marker" role="group" aria-label="Filters" data-testid="filter-marker">
          <button type="button" className="filter-marker-show" data-testid="filter-marker-show" aria-label={`${label}: show the filters`} title="Show the filters" onClick={onShow}>
            {label}
          </button>
          <button type="button" className="filter-marker-clear" data-testid="filter-marker-clear" aria-label="Clear filters" title="Clear filters" onClick={onClear}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
      )}
    </>
  );
}
