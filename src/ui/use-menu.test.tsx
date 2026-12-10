// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { useMenu, type MenuOptions } from './use-menu';

afterEach(cleanup);

/** A menu of three rows, the second checked and the third disabled, with a search box when `rows` asks for one. */
function Probe(options: MenuOptions): ReactElement {
  const menu = useMenu(options);
  return (
    <div>
      <div ref={menu.rootRef}>
        <button ref={menu.buttonRef} type="button" data-testid="button" onClick={menu.toggle}>
          Menu
        </button>
        {menu.open && (
          <ul ref={menu.listRef} role="menu" onKeyDown={menu.moveFocus}>
            {options.rows && <li><input type="search" data-testid="search" /></li>}
            <li><button type="button" role="menuitemradio" aria-checked={false} data-testid="one">One</button></li>
            <li><button type="button" role="menuitemradio" aria-checked data-testid="two" onClick={() => menu.close(true)}>Two</button></li>
            <li><button type="button" role="menuitemradio" aria-checked={false} disabled data-testid="three">Three</button></li>
          </ul>
        )}
      </div>
      <button type="button" data-testid="elsewhere">Elsewhere</button>
    </div>
  );
}

const open = (): void => void fireEvent.click(screen.getByTestId('button'));
const key = (name: string): void => void fireEvent.keyDown(document.activeElement!, { key: name });

describe('useMenu', () => {
  it('opens on the button, focuses the checked row, and tells onOpenChange', () => {
    const onOpenChange = vi.fn();
    render(<Probe onOpenChange={onOpenChange} />);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    open();
    expect(document.activeElement).toBe(screen.getByTestId('two'));
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    open();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('focuses the first row when none is checked', () => {
    function Plain(): ReactElement {
      const menu = useMenu();
      return (
        <div ref={menu.rootRef}>
          <button ref={menu.buttonRef} type="button" data-testid="button" onClick={menu.toggle}>Menu</button>
          {menu.open && <ul ref={menu.listRef}><li><button type="button" data-testid="a">A</button></li><li><button type="button">B</button></li></ul>}
        </div>
      );
    }
    render(<Plain />);
    open();
    expect(document.activeElement).toBe(screen.getByTestId('a'));
  });

  it('moves over the enabled rows with the arrows, Home and End, wrapping at the ends', () => {
    render(<Probe />);
    open();
    key('ArrowDown');
    expect(document.activeElement).toBe(screen.getByTestId('one')); // past the disabled third row, around to the first
    key('ArrowUp');
    expect(document.activeElement).toBe(screen.getByTestId('two'));
    key('Home');
    expect(document.activeElement).toBe(screen.getByTestId('one'));
    key('End');
    expect(document.activeElement).toBe(screen.getByTestId('two'));
  });

  it('closes on Escape with the focus back on the button, and on a press outside without moving it', () => {
    render(<Probe />);
    open();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('button'));
    open();
    fireEvent.pointerDown(screen.getByTestId('one'));
    expect(screen.queryByRole('menu')).not.toBeNull();
    fireEvent.pointerDown(screen.getByTestId('elsewhere'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('close(true) puts the focus back on the button', () => {
    render(<Probe />);
    open();
    fireEvent.click(screen.getByTestId('two'));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('button'));
  });

  it('closes when the menu stops being available', () => {
    const { rerender } = render(<Probe available />);
    open();
    expect(screen.queryByRole('menu')).not.toBeNull();
    rerender(<Probe available={false} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('counts the rows `rows` names, and leaves Home and End to a text box', () => {
    render(<Probe rows={'button:not(:disabled), input[type="search"]'} />);
    open();
    key('ArrowUp');
    expect(document.activeElement).toBe(screen.getByTestId('one'));
    key('ArrowUp');
    expect(document.activeElement).toBe(screen.getByTestId('search'));
    key('End');
    expect(document.activeElement).toBe(screen.getByTestId('search'));
    key('ArrowDown');
    expect(document.activeElement).toBe(screen.getByTestId('one'));
  });
});
