import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import type { NasClient } from './nas-client';

interface SeasonLinkMenuProps {
  readonly nas: NasClient;
  /** The AniList entry the row stands for, `anilist:<n>`. */
  readonly entryId: string;
  /** The row's label, for the button's name. */
  readonly label: string;
  /** The season the entry would join as a part (its prequel's, as the NAS sends it), offered as "Part of Season N". */
  readonly joinsSeason: number | null;
  /** The entry's one TV prequel inside the title (`TitleDetail` season `prequelId`), which makes "Split off as its own title" possible. */
  readonly prequelId?: string | null;
  /** The setting was saved: the title is fetched again. */
  readonly onChanged: () => void;
  readonly onError: (message: string) => void;
}

/** An owner's "⋯" menu on a season row of an AniList series: read the entry as a part of its prequel's season, as its own season, or split off as its own title. */
export function SeasonLinkMenu({ nas, entryId, label, joinsSeason, prequelId = null, onChanged, onError }: SeasonLinkMenuProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const items = (): HTMLButtonElement[] => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (open) items()[0]?.focus();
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
    const list = items();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    list[(next + list.length) % list.length]!.focus();
  };

  const set = (as: 'part' | 'season'): void => {
    setBusy(true);
    nas.admin.setSeasonLink(entryId, as).then(
      () => {
        setBusy(false);
        close(false);
        onChanged();
      },
      (err: unknown) => {
        setBusy(false);
        close(true);
        onError(err instanceof Error ? err.message : String(err));
      },
    );
  };

  const splitOff = (): void => {
    setBusy(true);
    nas.admin.setSeriesLink(`${prequelId}>${entryId}`, 'spin-off').then(
      () => {
        setBusy(false);
        close(false);
        onChanged();
      },
      (err: unknown) => {
        setBusy(false);
        close(true);
        onError(err instanceof Error ? err.message : String(err));
      },
    );
  };

  return (
    <div className="music-menu season-link-menu" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="title-icon-button music-menu-button"
        data-testid="season-link-menu"
        data-menu-id={entryId}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Change ${label}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <ul ref={listRef} role="menu" className="music-menu-list" aria-label={`Change ${label}`} onKeyDown={moveFocus}>
          {joinsSeason !== null && (
            <>
              <li role="none">
                <button type="button" role="menuitem" data-testid="season-link-part" disabled={busy} onClick={() => set('part')}>
                  {`Part of Season ${joinsSeason}`}
                </button>
              </li>
              <li role="none">
                <button type="button" role="menuitem" data-testid="season-link-season" disabled={busy} onClick={() => set('season')}>
                  Its own season
                </button>
              </li>
            </>
          )}
          {prequelId !== null && (
            <li role="none">
              <button type="button" role="menuitem" data-testid="season-link-split" disabled={busy} onClick={splitOff}>
                Split off as its own title
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
