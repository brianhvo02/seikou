// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FOLDED_KEY, FoldSection } from './FoldSection';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('FoldSection', () => {
  it('folds to its heading and opens again, keeping the choice on this device', () => {
    const view = render(<FoldSection id="recent" title="Recently added"><p>cards</p></FoldSection>);
    const head = screen.getByRole('button', { name: 'Recently added' });
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('cards')).toBeTruthy();
    fireEvent.click(head);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('cards')).toBeNull();
    expect(localStorage.getItem(FOLDED_KEY)).toBe('recent');
    // the next visit starts folded
    view.unmount();
    render(<FoldSection id="recent" title="Recently added"><p>cards</p></FoldSection>);
    expect(screen.queryByText('cards')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Recently added' }));
    expect(screen.getByText('cards')).toBeTruthy();
    expect(localStorage.getItem(FOLDED_KEY)).toBeNull();
  });

  it('keeps each section by its own id', () => {
    localStorage.setItem(FOLDED_KEY, 'continue');
    render(<><FoldSection id="continue" title="Continue watching"><p>places</p></FoldSection><FoldSection id="recent" title="Recently added"><p>cards</p></FoldSection></>);
    expect(screen.queryByText('places')).toBeNull();
    expect(screen.getByText('cards')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Recently added' }));
    expect(localStorage.getItem(FOLDED_KEY)).toBe('continue,recent');
  });
});
