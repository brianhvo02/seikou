// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What every menu button in the app shares: a button that opens a list, the focus going to the checked row (or the
 * first), the arrows, Home and End moving over the rows, and Escape or a press outside closing it. A menu puts the
 * three refs on its wrapper, its button and its list, `toggle` on the button and `moveFocus` on the list's keydown.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';

/** How a menu differs from the plain one. */
export interface MenuOptions {
  /** Told that the list opened or closed (the player keeps its controls up while one is open). */
  readonly onOpenChange?: (open: boolean) => void;
  /** False closes the list: the menu has nothing to show, or its button is disabled. Default true. */
  readonly available?: boolean;
  /** The selector of the rows the focus moves over, inside the list. Default: the buttons that aren't disabled. */
  readonly rows?: string;
}

/** A menu's state and the handles its markup needs. */
export interface Menu {
  readonly open: boolean;
  /** The element holding the button and the list: a press outside it closes the list. */
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly listRef: RefObject<HTMLUListElement | null>;
  /** The button's click. */
  toggle(): void;
  /** Closes the list; `refocus` puts the focus back on the button (not wanted when a dialog or file picker opens next). */
  close(refocus: boolean): void;
  /** The list's keydown: ArrowDown, ArrowUp, Home and End move over the rows, wrapping at the ends. */
  moveFocus(e: ReactKeyboardEvent): void;
}

const BUTTONS = 'button:not(:disabled)';

/** A menu button's open state, focus and dismissal. */
export function useMenu({ onOpenChange, available = true, rows = BUTTONS }: MenuOptions = {}): Menu {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const items = (): HTMLElement[] => [...(listRef.current?.querySelectorAll<HTMLElement>(rows) ?? [])];
  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!available) setOpen(false);
  }, [available]);

  useEffect(() => onOpenChange?.(open), [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const all = items();
    (all.find((row) => row.getAttribute('aria-checked') === 'true') ?? all[0])?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close(true);
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open]);

  const moveFocus = (e: ReactKeyboardEvent): void => {
    const all = items();
    if (all.length === 0) return;
    // a text box among the rows keeps Home and End for its own text
    if ((e.key === 'Home' || e.key === 'End') && e.target instanceof HTMLInputElement) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    all[(next + all.length) % all.length]!.focus();
  };

  return { open, rootRef, buttonRef, listRef, toggle: () => setOpen((o) => !o), close, moveFocus };
}
