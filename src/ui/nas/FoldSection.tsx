// SPDX-License-Identifier: LGPL-3.0-or-later
import { useId, useState, type ReactElement, type ReactNode } from 'react';

/** `localStorage` key (a kept `bluray-web` name) of the library sections this device has folded away: their ids, comma-separated. */
export const FOLDED_KEY = 'bluray-web:library-folded';

function folded(): Set<string> {
  try {
    return new Set((localStorage.getItem(FOLDED_KEY) ?? '').split(',').filter((id) => id !== ''));
  } catch {
    // storage can throw in some privacy modes: nothing is folded then, and a fold holds for this page only
    return new Set();
  }
}

/**
 * A section of the library that can be folded away to its heading (Continue watching, Recently added). The heading is
 * a button; the choice is this device's and is kept, so a folded section stays folded on the next visit.
 */
export function FoldSection({ id, title, children }: { readonly id: string; readonly title: string; readonly children: ReactNode }): ReactElement {
  const [open, setOpen] = useState(() => !folded().has(id));
  const body = useId();
  const toggle = (): void => {
    const next = !open;
    setOpen(next);
    try {
      const ids = folded();
      if (next) ids.delete(id);
      else ids.add(id);
      if (ids.size > 0) localStorage.setItem(FOLDED_KEY, [...ids].join(','));
      else localStorage.removeItem(FOLDED_KEY);
    } catch {
      // not saved: it holds for this page
    }
  };
  return (
    <>
      <h3 className="title-section fold-head">
        <button type="button" aria-expanded={open} aria-controls={body} data-testid={`fold-${id}`} onClick={toggle}>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {title}
        </button>
      </h3>
      <div id={body} className="fold-body" hidden={!open}>
        {open && children}
      </div>
    </>
  );
}
