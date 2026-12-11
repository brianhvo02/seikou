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

  it('leaves the caret keys to a text box until its ends, a slider and a menu to themselves, and modified keys alone', () => {
    const t = page('<input id="q" type="search" value="ab" data-box="0,0,200,30"><button id="b" data-box="220,0,80,30"></button><button id="under" data-box="0,50,200,30"></button><input id="r" type="range" data-box="0,100,200,30"><ul role="menu"><li><button id="m" data-box="0,150,200,30"></button></li></ul>');
    const q = document.getElementById('q') as HTMLInputElement;
    q.focus();
    q.setSelectionRange(1, 1);
    expect(t.press('ArrowRight').defaultPrevented).toBe(false);
    expect(t.press('ArrowLeft').defaultPrevented).toBe(false);
    expect(t.id()).toBe('q');
    // at the end of the text, Right leaves the box
    q.setSelectionRange(2, 2);
    t.press('ArrowRight');
    expect(t.id()).toBe('b');
    q.focus();
    t.press('ArrowDown');
    expect(t.id()).toBe('under');
    expect(t.press('ArrowDown', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(t.press('ArrowDown', { isComposing: true }).defaultPrevented).toBe(false);
    document.getElementById('r')!.focus();
    expect(t.press('ArrowUp').defaultPrevented).toBe(false);
    document.getElementById('m')!.focus();
    expect(t.press('ArrowUp').defaultPrevented).toBe(false);
    expect(t.id()).toBe('m');
  });

  it('moves over radios and a select like buttons, and Enter picks a radio and ticks a box', () => {
    const t = page('<input type="radio" name="g" id="r1" checked data-box="0,0,40,30"><input type="radio" name="g" id="r2" data-box="50,0,40,30"><select id="s" data-box="0,50,80,30"><option>a</option><option>b</option></select><input type="checkbox" id="c" data-box="0,100,40,30"><button id="done" data-box="0,150,90,30"></button>');
    document.getElementById('r1')!.focus();
    expect(t.press('ArrowRight').defaultPrevented).toBe(true);
    expect(t.id()).toBe('r2');
    // moving there did not pick it: Enter does
    expect((document.getElementById('r2') as HTMLInputElement).checked).toBe(false);
    t.press('Enter');
    expect((document.getElementById('r2') as HTMLInputElement).checked).toBe(true);
    // nothing to the right: the key is taken all the same, so the browser doesn't cycle the group
    expect(t.press('ArrowRight').defaultPrevented).toBe(true);
    expect(t.id()).toBe('r2');
    t.press('ArrowDown');
    expect(t.id()).toBe('s');
    t.press('ArrowDown');
    expect(t.id()).toBe('c');
    expect((document.getElementById('s') as HTMLSelectElement).selectedIndex).toBe(0);
    t.press('Enter');
    expect((document.getElementById('c') as HTMLInputElement).checked).toBe(true);
    t.press('ArrowDown');
    expect(t.id()).toBe('done');
  });

  it('moves only to what is on screen, and measures from a focused heading', () => {
    // jsdom's window is 768 high: the far button is out of view
    const t = page('<h3 id="h" tabindex="-1" data-box="0,300,200,30"></h3><button id="top" data-box="0,0,100,30"></button><button id="near" data-box="0,350,100,30"></button><button id="far" data-box="0,2000,100,30"></button>');
    // nothing focused: the first control on screen, not one out of view
    t.press('ArrowDown');
    expect(t.id()).toBe('top');
    // a heading the page focused is where the next arrow starts from
    document.getElementById('h')!.focus();
    t.press('ArrowDown');
    expect(t.id()).toBe('near');
    // the next one is out of view: the key is left to scroll the page
    expect(t.press('ArrowDown').defaultPrevented).toBe(false);
    expect(t.id()).toBe('near');
  });

  it('skips a control inside a disabled fieldset', () => {
    const t = page('<button id="a" data-box="0,0,100,30"></button><fieldset disabled><button id="off" data-box="0,50,100,30"></button></fieldset><button id="b" data-box="0,100,100,30"></button>');
    document.getElementById('a')!.focus();
    t.press('ArrowDown');
    expect(t.id()).toBe('b');
  });

  it('stays inside an open dialog', () => {
    const t = page('<button id="behind" data-box="0,0,100,40"></button><div role="dialog"><button id="one" data-box="0,100,100,40"></button><button id="two" data-box="120,100,100,40"></button></div>');
    document.getElementById('two')!.focus();
    t.press('ArrowLeft');
    expect(t.id()).toBe('one');
    expect(t.press('ArrowUp').defaultPrevented).toBe(false);
    expect(t.id()).toBe('one');
  });

  it("takes the remote's Back key even while the arrows are off, closes an open dialog with it, and leaves a key another handler took", () => {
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
    // in the player the arrows are the player's, but Back still goes back
    const off = page(CARDS, false);
    expect(off.press('ArrowDown').defaultPrevented).toBe(false);
    off.press('BrowserBack');
    expect(off.onBack).toHaveBeenCalledTimes(1);
    stop();
    // a dialog closes on Escape: Back sends it one, and goes nowhere
    const dialog = page('<div role="dialog"><button id="one" data-box="0,100,100,40"></button></div>');
    const keys: string[] = [];
    document.querySelector('[role="dialog"]')!.addEventListener('keydown', (e) => keys.push((e as KeyboardEvent).key));
    document.getElementById('one')!.focus();
    dialog.press('BrowserBack');
    expect(keys).toContain('Escape');
    expect(dialog.onBack).not.toHaveBeenCalled();
  });
});
