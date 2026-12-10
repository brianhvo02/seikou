import { useState, type ReactElement } from 'react';
import type { NasClient } from './nas-client';
import { useMenu } from '../use-menu';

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
  /** On the first row of the later series of a joined title, the join's key, which makes "Not the same show as the season before" possible. */
  readonly separateKey?: string | null;
  /** The setting was saved: the title is fetched again. */
  readonly onChanged: () => void;
  readonly onError: (message: string) => void;
}

/**
 * An owner's "⋯" menu on a season row of an AniList series: read the entry as a part of its prequel's season, as its own
 * season, split off as its own title, or, where a joined title's later series starts, keep the two shows apart.
 */
export function SeasonLinkMenu({ nas, entryId, label, joinsSeason, prequelId = null, separateKey = null, onChanged, onError }: SeasonLinkMenuProps): ReactElement {
  const [busy, setBusy] = useState(false);

  const { open, rootRef, buttonRef, listRef, toggle, close, moveFocus } = useMenu();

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

  /** Saves a setting, then closes the menu and fetches the title again; an error closes it and is reported. */
  const save = (write: Promise<void>): void => {
    setBusy(true);
    write.then(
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

  const separate = (): void => {
    if (separateKey !== null) save(nas.admin.setSeriesJoin(separateKey, 'separate'));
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
        onClick={toggle}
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
          {separateKey !== null && (
            <li role="none">
              <button type="button" role="menuitem" data-testid="season-link-separate" disabled={busy} onClick={separate}>
                Not the same show as the season before
              </button>
            </li>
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
