// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HistoryArrows } from './HistoryArrows';
import { NasHistory } from './nas/nas-history';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

const settle = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 20)));

describe('HistoryArrows', () => {
  it('shows nothing until there is somewhere to go, then Back, then Forward after going back', async () => {
    const history = new NasHistory(window);
    render(<HistoryArrows history={history} />);
    expect(screen.queryByTestId('history-arrows')).toBeNull();
    act(() => history.pushPath('/help'));
    const back = screen.getByTestId('history-back') as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    expect(back.getAttribute('aria-label')).toBe('Go back');
    expect((screen.getByTestId('history-forward') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(back);
    await settle();
    expect(window.location.pathname).toBe('/');
    expect((screen.getByTestId('history-back') as HTMLButtonElement).disabled).toBe(true);
    const forward = screen.getByTestId('history-forward') as HTMLButtonElement;
    expect(forward.disabled).toBe(false);
    fireEvent.click(forward);
    await settle();
    expect(window.location.pathname).toBe('/help');
  });
});
