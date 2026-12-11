// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Moving the focus with the arrow keys, for a TV remote's D-pad and a keyboard: an arrow moves to the nearest control
 * in that direction, OK or Enter presses it as the browser does, and the remote's Back key goes back. The pages
 * themselves need nothing: every focusable control takes part.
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
/** Where a control handles the arrow keys itself: menus, lists, tabs and sliders. */
const OWN_ARROWS = '[role="menu"], [role="listbox"], [role="tablist"], [role="radiogroup"], [role="slider"], [data-arrows="own"]';
/** What holds the focus inside itself while it is open. */
const MODAL = 'dialog[open], [role="dialog"], [aria-modal="true"], .picker-backdrop';

const ARROWS: Readonly<Record<string, Direction>> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** A remote's Back key, as browsers and TVs name it. */
const BACK_KEYS = new Set(['BrowserBack', 'GoBack', 'XF86Back']);

/** Whether an arrow in `dir` belongs to the element itself (typing, a slider, a list of choices). */
function keepsArrow(el: Element, dir: Direction): boolean {
  if (el.closest(OWN_ARROWS)) return true;
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return true;
  if (el instanceof HTMLSelectElement) return dir === 'up' || dir === 'down';
  if (el instanceof HTMLInputElement) {
    if (el.type === 'range') return true;
    if (el.type === 'radio') return true;
    if (el.type === 'checkbox' || el.type === 'button' || el.type === 'submit' || el.type === 'file') return false;
    // a text box keeps left and right for the caret; up and down leave it
    return dir === 'left' || dir === 'right' || el.type === 'number';
  }
  return false;
}

function canFocus(el: HTMLElement): boolean {
  if (el.tabIndex < 0 || el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
  if (el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** What `installSpatialNav` needs from its host. */
export interface SpatialNavOptions {
  /** Whether the arrows move the focus now: false while something else owns them (the player and its disc menus). */
  enabled(): boolean;
  /** The remote's Back key. */
  onBack(): void;
}

/**
 * Listens on `win` for arrow keys and the Back key; the returned function stops it. A key another handler already
 * took (`defaultPrevented`), one with a modifier, and an arrow the focused control uses itself are left alone. With
 * nothing focused, the first arrow goes to the page's first control.
 */
export function installSpatialNav(win: Window, opts: SpatialNavOptions): () => void {
  const doc = win.document;
  const onKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !opts.enabled()) return;
    if (BACK_KEYS.has(e.key)) {
      e.preventDefault();
      opts.onBack();
      return;
    }
    const dir = ARROWS[e.key];
    if (!dir) return;
    const active = doc.activeElement instanceof HTMLElement && doc.activeElement !== doc.body ? doc.activeElement : null;
    if (active && keepsArrow(active, dir)) return;
    const modals = doc.querySelectorAll<HTMLElement>(MODAL);
    const scope: ParentNode = modals.length > 0 ? modals[modals.length - 1]! : doc;
    const all = [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el !== active && canFocus(el));
    if (all.length === 0) return;
    let target: HTMLElement | undefined;
    if (!active || !canFocus(active)) {
      target = all[0];
    } else {
      const at = nextBox(active.getBoundingClientRect(), all.map((el) => el.getBoundingClientRect()), dir);
      target = at < 0 ? undefined : all[at];
    }
    // nothing that way: the page scrolls as it always did
    if (!target) return;
    e.preventDefault();
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  win.addEventListener('keydown', onKey);
  return () => win.removeEventListener('keydown', onKey);
}
