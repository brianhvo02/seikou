// SPDX-License-Identifier: LGPL-3.0-or-later
import { useSyncExternalStore, type ReactElement } from 'react';
import type { NasHistory } from './nas/nas-history';

/**
 * Back and Forward on every page, for where the browser shows none (the installed app, a TV): a small pair at the
 * bottom left that steps through the pages visited, as the browser's own buttons do. Nothing shows until there is
 * somewhere to go.
 */
export function HistoryArrows({ history }: { readonly history: NasHistory }): ReactElement | null {
  useSyncExternalStore(history.subscribe, history.getSnapshot);
  const back = history.canBack();
  const forward = history.canForward();
  if (!back && !forward) return null;
  return (
    <nav className="history-arrows" aria-label="Pages visited" data-testid="history-arrows">
      <button type="button" aria-label="Go back" title="Back" data-testid="history-back" disabled={!back} onClick={() => history.back(null)}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <button type="button" aria-label="Go forward" title="Forward" data-testid="history-forward" disabled={!forward} onClick={() => history.forward()}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </nav>
  );
}
