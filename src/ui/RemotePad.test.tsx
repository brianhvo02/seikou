// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RemotePad } from './RemotePad';

afterEach(cleanup);

describe('RemotePad', () => {
  it('shows the four colour keys only when asked, and sends each as its menu key', () => {
    const onKey = vi.fn();
    const { rerender } = render(<RemotePad onKey={onKey} />);
    expect(screen.queryByTestId('remote-red')).toBeNull();
    rerender(<RemotePad onKey={onKey} colours />);
    for (const key of ['red', 'green', 'yellow', 'blue']) fireEvent.click(screen.getByTestId(`remote-${key}`));
    expect(onKey.mock.calls.map((c) => c[0])).toEqual(['red', 'green', 'yellow', 'blue']);
    expect(screen.getByRole('button', { name: 'Red' })).toBeTruthy();
  });

  it('sends the arrows, OK and the menu keys', () => {
    const onKey = vi.fn();
    render(<RemotePad onKey={onKey} />);
    for (const key of ['up', 'ok', 'topMenu', 'popup']) fireEvent.click(screen.getByTestId(`remote-${key}`));
    expect(onKey.mock.calls.map((c) => c[0])).toEqual(['up', 'ok', 'topMenu', 'popup']);
  });
});
