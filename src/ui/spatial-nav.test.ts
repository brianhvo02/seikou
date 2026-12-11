// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installSpatialNav, nextBox, type Box } from './spatial-nav';

const box = (left: number, top: number, w = 100, h = 40): Box => ({ left, top, right: left + w, bottom: top + h });

describe('nextBox', () => {
  // a 3 by 2 grid of cards, and a wide button under it
  const grid = [box(0, 0), box(120, 0), box(240, 0), box(0, 60), box(120, 60), box(240, 60), box(0, 140, 340)];

  it('moves along a row and down a column', () => {
    expect(nextBox(grid[0]!, grid, 'right')).toBe(1);
    expect(nextBox(grid[1]!, grid, 'right')).toBe(2);
    expect(nextBox(grid[2]!, grid, 'left')).toBe(1);
    expect(nextBox(grid[1]!, grid, 'down')).toBe(4);
    expect(nextBox(grid[4]!, grid, 'up')).toBe(1);
  });

  it('prefers what is straight ahead over something nearer but off to the side', () => {
    expect(nextBox(grid[5]!, grid, 'down')).toBe(6);
    expect(nextBox(grid[6]!, grid, 'up')).toBe(4);
    // a short row above: up from the third column lands on the nearest of it
    expect(nextBox(box(240, 60), [box(0, 0), box(120, 0)], 'up')).toBe(1);
  });

  it('gives nothing at an edge, and never the box itself', () => {
    expect(nextBox(grid[0]!, grid, 'left')).toBe(-1);
    expect(nextBox(grid[0]!, grid, 'up')).toBe(-1);
    expect(nextBox(grid[6]!, grid, 'down')).toBe(-1);
    expect(nextBox(grid[2]!, grid, 'right')).toBe(-1);
  });
});

describe('installSpatialNav', () => {
  let stop: () => void = () => {};
  afterEach(() => {
    stop();
    document.body.innerHTML = '';
  });

  /** Lays the page out: jsdom has no layout, so each element answers the box its `data-box` names. */
  function page(html: string, enabled = true) {
    document.body.innerHTML = html;
    for (const el of document.querySelectorAll<HTMLElement>('[data-box]')) {
      const [l, t, w, h] = el.dataset.box!.split(',').map(Number);
      el.getBoundingClientRect = () => ({ left: l!, top: t!, right: l! + w!, bottom: t! + h!, width: w!, height: h!, x: l!, y: t!, toJSON: () => ({}) });
      el.scrollIntoView = () => {};
    }
    const onBack = vi.fn();
    stop = installSpatialNav(window, { enabled: () => enabled, onBack });
    const press = (key: string, more: KeyboardEventInit = {}): KeyboardEvent => {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more });
      (document.activeElement ?? document.body).dispatchEvent(e);
      return e;
    };
    const id = (): string | null => (document.activeElement as HTMLElement | null)?.id ?? null;
    return { press, id, onBack };
  }

  const CARDS = '<button id="a" data-box="0,0,100,40"></button><button id="b" data-box="120,0,100,40"></button><a href="/x" id="c" data-box="0,60,100,40"></a><button id="off" disabled data-box="120,60,100,40"></button><button id="gone" data-box="0,0,0,0"></button>';

  it('starts at the first control, then follows the arrows, skipping what is disabled or not shown', () => {
    const t = page(CARDS);
    expect(t.press('ArrowDown').defaultPrevented).toBe(true);
    expect(t.id()).toBe('a');
    t.press('ArrowRight');
    expect(t.id()).toBe('b');
    t.press('ArrowDown');
    expect(t.id()).toBe('c');
    // nothing further down: the key is left for the page to scroll
    expect(t.press('ArrowDown').defaultPrevented).toBe(false);
    expect(t.id()).toBe('c');
  });

  it('leaves the caret keys to a text box, a slider and a menu to themselves, and modified keys alone', () => {
    const t = page('<input id="q" type="search" data-box="0,0,200,30"><button id="b" data-box="220,0,80,30"></button><button id="under" data-box="0,50,200,30"></button><input id="r" type="range" data-box="0,100,200,30"><ul role="menu"><li><button id="m" data-box="0,150,200,30"></button></li></ul>');
    document.getElementById('q')!.focus();
    expect(t.press('ArrowRight').defaultPrevented).toBe(false);
    expect(t.id()).toBe('q');
    t.press('ArrowDown');
    expect(t.id()).toBe('under');
    expect(t.press('ArrowDown', { shiftKey: true }).defaultPrevented).toBe(false);
    document.getElementById('r')!.focus();
    expect(t.press('ArrowUp').defaultPrevented).toBe(false);
    document.getElementById('m')!.focus();
    expect(t.press('ArrowUp').defaultPrevented).toBe(false);
    expect(t.id()).toBe('m');
  });

  it('stays inside an open dialog', () => {
    const t = page('<button id="behind" data-box="0,0,100,40"></button><div role="dialog"><button id="one" data-box="0,100,100,40"></button><button id="two" data-box="120,100,100,40"></button></div>');
    document.getElementById('two')!.focus();
    t.press('ArrowLeft');
    expect(t.id()).toBe('one');
    expect(t.press('ArrowUp').defaultPrevented).toBe(false);
    expect(t.id()).toBe('one');
  });

  it("takes the remote's Back key, and does nothing while it is off or another handler took the key", () => {
    const t = page(CARDS);
    expect(t.press('BrowserBack').defaultPrevented).toBe(true);
    t.press('GoBack');
    expect(t.onBack).toHaveBeenCalledTimes(2);
    const taken = (e: Event): void => e.preventDefault();
    document.body.addEventListener('keydown', taken);
    t.press('ArrowDown');
    expect(t.id()).not.toBe('a');
    document.body.removeEventListener('keydown', taken);
    stop();
    const off = page(CARDS, false);
    expect(off.press('ArrowDown').defaultPrevented).toBe(false);
    off.press('BrowserBack');
    expect(off.onBack).not.toHaveBeenCalled();
  });
});
