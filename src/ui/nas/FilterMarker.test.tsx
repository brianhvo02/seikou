// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FilterMarker, filterCountLabel } from './FilterMarker';
import type { WatchScrolledPast } from './scrolled-past';

afterEach(cleanup);

/** A watcher the test drives: `set(true)` says the row has scrolled up past the inset. */
function fakeWatch() {
  let report: ((past: boolean) => void) | null = null;
  const watched: { el: Element; topInset: number }[] = [];
  const stop = vi.fn();
  const watch: WatchScrolledPast = (el, topInset, onChange) => {
    watched.push({ el, topInset });
    report = onChange;
    return stop;
  };
  return { watch, watched, stop, set: (past: boolean) => act(() => report?.(past)) };
}

describe('filterCountLabel', () => {
  it('counts the filters in words', () => {
    expect(filterCountLabel(1)).toBe('1 filter');
    expect(filterCountLabel(2)).toBe('2 filters');
    expect(filterCountLabel(3)).toBe('3 filters');
  });
});

describe('FilterMarker', () => {
  const row = document.createElement('div');

  it('shows nothing while the filter row is in view, and shows once it has scrolled off', () => {
    const w = fakeWatch();
    render(<FilterMarker count={2} row={row} topInset={120} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    expect(w.watched).toEqual([{ el: row, topInset: 120 }]);
    expect(screen.queryByTestId('filter-marker')).toBeNull();
    w.set(true);
    expect(screen.getByTestId('filter-marker-show').textContent).toBe('2 filters');
    w.set(false);
    expect(screen.queryByTestId('filter-marker')).toBeNull();
  });

  it('shows nothing with no filter set, whatever the row does', () => {
    const w = fakeWatch();
    render(<FilterMarker count={0} row={row} topInset={0} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    w.set(true);
    expect(screen.queryByTestId('filter-marker')).toBeNull();
  });

  it('shows nothing with no row, and stops watching a row that goes', () => {
    const w = fakeWatch();
    const { rerender } = render(<FilterMarker count={1} row={row} topInset={0} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    w.set(true);
    expect(screen.getByTestId('filter-marker')).toBeTruthy();
    rerender(<FilterMarker count={1} row={null} topInset={0} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    expect(w.stop).toHaveBeenCalled();
    expect(screen.queryByTestId('filter-marker')).toBeNull();
  });

  it('names its buttons for a screen reader, the visible words in the name', () => {
    const w = fakeWatch();
    render(<FilterMarker count={1} row={row} topInset={0} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    w.set(true);
    expect(screen.getByRole('button', { name: '1 filter: show the filters' })).toBe(screen.getByTestId('filter-marker-show'));
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBe(screen.getByTestId('filter-marker-clear'));
  });

  it('calls onShow and onClear', () => {
    const w = fakeWatch();
    const onShow = vi.fn();
    const onClear = vi.fn();
    render(<FilterMarker count={2} row={row} topInset={0} watch={w.watch} onShow={onShow} onClear={onClear} />);
    w.set(true);
    fireEvent.click(screen.getByTestId('filter-marker-show'));
    expect(onShow).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('filter-marker-clear'));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('says politely, once, that filters are set when it appears', () => {
    const w = fakeWatch();
    const { rerender } = render(<FilterMarker count={2} row={row} topInset={0} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    // the live region is there before anything is said in it, so the words are announced
    const status = screen.getByTestId('filter-marker-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent).toBe('');
    w.set(true);
    expect(status.textContent).toBe('2 filters set.');
    // a change of count while shown is not said again
    rerender(<FilterMarker count={3} row={row} topInset={0} watch={w.watch} onShow={() => {}} onClear={() => {}} />);
    expect(screen.getByTestId('filter-marker-show').textContent).toBe('3 filters');
    expect(status.textContent).toBe('2 filters set.');
    w.set(false);
    expect(status.textContent).toBe('');
  });
});
