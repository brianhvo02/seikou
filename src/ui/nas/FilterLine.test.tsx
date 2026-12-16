// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { OfferFilters } from '@seikou/nas/offers';
import { FilterLine } from './FilterLine';

afterEach(cleanup);

function showWith(filters: OfferFilters, matched = true, onShowAll = vi.fn()): typeof onShowAll {
  render(
    <section>
      <h2 tabIndex={-1} data-focus-heading="">
        Paper Kite
      </h2>
      <FilterLine filters={filters} matched={matched} onShowAll={onShowAll} />
    </section>,
  );
  return onShowAll;
}

describe('the filter line', () => {
  it('says which editions it shows, only the parts set, in order', () => {
    showWith({ audio: 'jpn', subtitles: 'eng', country: 'JP' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions with Japanese audio, English subtitles, from Japan.');
    cleanup();
    showWith({ subtitles: 'eng' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions with English subtitles.');
    cleanup();
    showWith({ country: 'US' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions from the US.');
    cleanup();
    showWith({ audio: 'gle', country: 'BR' });
    expect(screen.getByTestId('filter-line').textContent).toContain('Showing editions with Irish audio, from Brazil.');
  });

  it('says no edition matches, never "Showing", when the title has nothing the filters match', () => {
    showWith({ country: 'US' }, false);
    const line = screen.getByTestId('filter-line');
    expect(line.textContent).toContain('No edition of this title matches these filters.');
    expect(line.textContent).not.toContain('Showing');
    expect(screen.getByTestId('filter-line-clear').textContent).toBe('Show all');
  });

  it('shows nothing without filters', () => {
    showWith({});
    expect(screen.queryByTestId('filter-line')).toBeNull();
  });

  it('Show all asks for the title without them, and the focus goes to the heading', () => {
    const onShowAll = showWith({ audio: 'jpn' });
    const clear = screen.getByTestId('filter-line-clear');
    clear.focus();
    fireEvent.click(clear);
    expect(onShowAll).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.tagName).toBe('H2');
  });
});
