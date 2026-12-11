// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Moving the focus with the arrow keys, for a TV remote's D-pad and a keyboard: an arrow moves to the nearest control
 * in that direction that is on screen, OK or Enter presses it, and the remote's Back key goes back. The pages
 * themselves need nothing: every focusable control takes part. A remote has no Tab and no Escape, so no control may
 * hold the arrows for good: a radio, a list of choices and a closed `select` are moved over like any button (Enter or
 * OK picks or opens), and a text box lets go at its ends.
 */

/** An arrow's direction. */
export type Direction = 'up' | 'down' | 'left' | 'right';

/** A box on the page, as `getBoundingClientRect` gives it. */
export interface Box {
  readonly left: number; readonly top: number; readonly right: number; readonly bottom: number;
}

/** How much a step sideways of the arrow's line costs against a step along it. */
const SIDE_COST = 3;

/**
 * The index of the box to move to from `from` in direction `dir`, or -1 when none lies that way. A box counts when
 * its centre is past `from`'s centre along the arrow and it reaches beyond `from`'s far edge. The nearest wins: the gap
 * along the arrow, plus the gap across it (none when the two overlap across it) weighted so a control straight ahead
 * beats a nearer one off to the side.
 */
export function nextBox(from: Box, boxes: readonly Box[], dir: Direction): number {
  const horizontal = dir === 'left' || dir === 'right';
  const forward = dir === 'right' || dir === 'down' ? 1 : -1;
  // along the arrow: [near, far]; across it: [lo, hi]
  const along = (b: Box): [number, number] => (horizontal ? [b.left, b.right] : [b.top, b.bottom]);
  const across = (b: Box): [number, number] => (horizontal ? [b.top, b.bottom] : [b.left, b.right]);
  const [fa0, fa1] = along(from);
  const [fc0, fc1] = across(from);
  const fromMid = (fa0 + fa1) / 2;
  let best = -1;
  let bestScore = Infinity;
  for (const [i, b] of boxes.entries()) {
    const [a0, a1] = along(b);
    const mid = (a0 + a1) / 2;
    if ((mid - fromMid) * forward <= 0.5) continue;
    if (forward > 0 ? a1 <= fa1 + 0.5 : a0 >= fa0 - 0.5) continue;
    const gap = Math.max(0, forward > 0 ? a0 - fa1 : fa0 - a1);
    const [c0, c1] = across(b);
    const side = c1 < fc0 ? fc0 - c1 : c0 > fc1 ? c0 - fc1 : 0;
    // among boxes straight ahead, the one whose centre lines up best
    const drift = side === 0 ? Math.abs((c0 + c1) / 2 - (fc0 + fc1) / 2) / 1000 : 0;
    const score = gap + side * SIDE_COST + drift;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';
/** Where a control handles every arrow key itself: an open menu, a slider. A widget that handles some (tabs) takes them before this runs. */
const OWN_ARROWS = '[role="menu"], [role="slider"], [data-arrows="own"]';
/** What holds the focus inside itself while it is open. */
const MODAL = 'dialog[open], [role="dialog"], [aria-modal="true"], .picker-backdrop';

const ARROWS: Readonly<Record<string, Direction>> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** A remote's Back key, as browsers and TVs name it. */
const BACK_KEYS = new Set(['BrowserBack', 'GoBack', 'XF86Back']);
/** Input types whose arrows this takes like a button's. */
const BUTTON_LIKE = new Set(['radio', 'checkbox', 'button', 'submit', 'reset', 'file', 'image', 'color']);

/** Whether an arrow in `dir` belongs to the element itself: typing, a slider, a menu's own keys. */
function keepsArrow(el: Element, dir: Direction): boolean {
  if (el.closest(OWN_ARROWS)) return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  const back = dir === 'left' || dir === 'up';
  if (el instanceof HTMLTextAreaElement) {
    // the caret's keys, until it is at the text's start (going back) or end (going on)
    return back ? el.selectionStart !== 0 || el.selectionEnd !== 0 : el.selectionStart !== el.value.length;
  }
  if (el instanceof HTMLInputElement) {
    if (BUTTON_LIKE.has(el.type)) return false;
    if (el.type === 'range') return true;
    const vertical = dir === 'up' || dir === 'down';
    // up and down step a number, a date and a list of suggestions; they leave any other text box
    if (vertical) return el.type === 'number' || el.type === 'date' || el.type === 'time' || el.hasAttribute('list');
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = el.selectionStart;
      end = el.selectionEnd;
    } catch {
      // a type with no caret to read (number, email in some browsers)
    }
    if (start === null || end === null) return false;
    return back ? start !== 0 || end !== 0 : end !== el.value.length;
  }
  return false;
}

function shown(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true' || el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function canFocus(el: HTMLElement): boolean {
  // `:disabled` also covers a control inside a disabled fieldset
  return el.tabIndex >= 0 && !el.matches(':disabled') && shown(el);
}

/** What `installSpatialNav` needs from its host. */
export interface SpatialNavOptions {
  /** Whether the arrows move the focus now: false while something else owns them (the player and its disc menus). */
  enabled(): boolean;
  /** The remote's Back key, when no dialog is open to close. It runs whether or not the arrows are enabled. */
  onBack(): void;
}

/**
 * Listens on `win` for arrow keys, Enter and the Back key; the returned function stops it. A key another handler
 * already took (`defaultPrevented`), one with a modifier, one typed while composing text, and an arrow the focused
 * control uses itself are left alone.
 *
 * An arrow moves only to a control on screen: when the nearest one that way is out of view, or there is none, the
 * key is left to scroll the page, so reading a long page with the arrows still works. It measures from whatever has
 * the focus (a heading focused by the page counts); with nothing focused it starts at the first control on screen
 * (the last, going up). Enter picks a radio or ticks a box, and opens a `select`. Back closes an open dialog, else
 * goes back.
 */
export function installSpatialNav(win: Window, opts: SpatialNavOptions): () => void {
  const doc = win.document;
  const onScreen = (r: Box): boolean => r.bottom > 0 && r.top < win.innerHeight && r.right > 0 && r.left < win.innerWidth;
  const onKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const active = doc.activeElement instanceof HTMLElement && doc.activeElement !== doc.body ? doc.activeElement : null;
    const modals = doc.querySelectorAll<HTMLElement>(MODAL);
    const modal = modals.length > 0 ? modals[modals.length - 1]! : null;
    if (BACK_KEYS.has(e.key)) {
      e.preventDefault();
      // a dialog closes on Escape: Back is the remote's Escape
      if (modal) (active && modal.contains(active) ? active : modal).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      else opts.onBack();
      return;
    }
    if (!opts.enabled()) return;
    if (e.key === 'Enter' && active) {
      if (active instanceof HTMLInputElement && (active.type === 'radio' || active.type === 'checkbox')) {
        e.preventDefault();
        active.click();
      } else if (active instanceof HTMLSelectElement && typeof active.showPicker === 'function') {
        e.preventDefault();
        try {
          active.showPicker();
        } catch {
          // not allowed here: the browser's own keys still open it
        }
      }
      return;
    }
    const dir = ARROWS[e.key];
    if (!dir) return;
    if (active && keepsArrow(active, dir)) return;
    const scope: ParentNode = modal ?? doc;
    const all = [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el !== active && canFocus(el));
    const boxes = all.map((el) => el.getBoundingClientRect());
    let at = -1;
    if (active && shown(active)) {
      at = nextBox(active.getBoundingClientRect(), boxes, dir);
    } else {
      // nothing to measure from: the first control on screen, or the last when going up
      const visible = boxes.map((b, i) => (onScreen(b) ? i : -1)).filter((i) => i >= 0);
      if (visible.length > 0) at = dir === 'up' ? visible[visible.length - 1]! : visible[0]!;
    }
    const target = at < 0 ? undefined : all[at];
    // nothing that way, or it is out of view: the page scrolls as it always did, and the next press finds it
    if (!target || !onScreen(boxes[at]!)) {
      // a radio or a select would otherwise change its value with the arrow
      if (active instanceof HTMLSelectElement || (active instanceof HTMLInputElement && active.type === 'radio')) e.preventDefault();
      return;
    }
    target.focus({ preventScroll: true });
    if (doc.activeElement !== target) return;
    e.preventDefault();
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  win.addEventListener('keydown', onKey);
  return () => win.removeEventListener('keydown', onKey);
}
