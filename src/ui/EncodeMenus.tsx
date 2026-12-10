// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The control bar's menus for an encoded episode: Chapters (the MKV's named chapters, a click seeks) and Settings (the
 * person's Next episode countdown). They open as the Audio and Quality menus do: above the bar, arrows move, Escape
 * or a click outside closes.
 */
import type { ReactElement, ReactNode } from 'react';
import type { Chapter } from '@seikou/engine/nav/timeline';
import { chapterLabel } from './chapter-actions';
import { useMenu, type Menu } from './use-menu';

/** The button and popup list the encode's menus share: a `label` button that opens `popup`'s list, with the list's `children` inside. */
function MenuShell({ popup, label, testId, className, children }: { popup: Menu; label: string; testId: string; className?: string; children: ReactNode }): ReactElement {
  return (
    <div className="audio-menu" ref={popup.rootRef}>
      <button ref={popup.buttonRef} type="button" aria-haspopup="menu" aria-expanded={popup.open} data-testid={testId} onClick={popup.toggle}>
        {label}
      </button>
      {popup.open && (
        <ul ref={popup.listRef} role="menu" aria-label={label} className={`audio-menu-list${className ? ` ${className}` : ''}`} onKeyDown={popup.moveFocus}>
          {children}
        </ul>
      )}
    </div>
  );
}

/** The chapter playing at `timeUs`: the last one starting at or before it; -1 before the first. */
export function chapterAt(chapters: readonly Chapter[], timeUs: number): number {
  let at = -1;
  for (let i = 0; i < chapters.length; i++) if (chapters[i]!.startUs <= timeUs) at = i;
  return at;
}

interface ChapterMenuProps {
  readonly chapters: readonly Chapter[];
  readonly timeUs: number;
  onSeek(startUs: number): void;
  onOpenChange(open: boolean): void;
}

/** Chapters: each as "name · m:ss" ("Chapter N" without a name), the one playing checked; a click seeks to its start. */
export function ChapterMenu({ chapters, timeUs, onSeek, onOpenChange }: ChapterMenuProps): ReactElement | null {
  const popup = useMenu({ onOpenChange });
  if (chapters.length === 0) return null;
  const at = chapterAt(chapters, timeUs);
  return (
    <MenuShell popup={popup} label="Chapters" testId="chapter-menu" className="chapter-menu">
      {chapters.map((c, i) => (
        <li key={c.index} role="none">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={i === at}
            data-chapter={c.index}
            onClick={() => {
              popup.close(true);
              onSeek(c.startUs);
            }}
          >
            {chapterLabel(c)}
          </button>
        </li>
      ))}
    </MenuShell>
  );
}

interface EncodeSettingsMenuProps {
  /**
   * The person's Next episode countdown on an encode; null until the NAS has said (the item is disabled meanwhile);
   * absent on a disc, which has no countdown.
   */
  readonly countdown?: boolean | null;
  /** Night mode (louder speech, quieter effects) as it is, and the pick of the other state; absent where another menu has it. */
  readonly night?: { readonly on: boolean; onPick(on: boolean): void };
  onCountdown?(on: boolean): void;
  /** Opens Disc preferences. */
  onPreferences(): void;
  onOpenChange(open: boolean): void;
}

/**
 * Settings, on discs and encodes: Disc preferences (opens their dialog), and on an encode the person's Next episode
 * countdown, on or off (both follow the person across devices), and with `night` the device's Night mode switch (on
 * an encode, which has no Video output menu to hold it).
 */
export function EncodeSettingsMenu({ countdown, night, onCountdown, onPreferences, onOpenChange }: EncodeSettingsMenuProps): ReactElement {
  const popup = useMenu({ onOpenChange });
  return (
    <MenuShell popup={popup} label="Settings" testId="player-settings-menu">
      <li role="none">
        <button
          type="button"
          role="menuitem"
          data-testid="disc-preferences-item"
          onClick={() => {
            popup.close(true);
            onPreferences();
          }}
        >
          Disc preferences…
        </button>
      </li>
      {countdown !== undefined && <li role="none">
        <button
          type="button"
          role="menuitemcheckbox"
          className="menu-switch"
          aria-checked={countdown === true}
          disabled={countdown === null}
          data-testid="countdown-setting"
          onClick={() => {
            if (countdown !== null) onCountdown?.(!countdown);
          }}
        >
          <span>Next episode countdown</span>
          <span className="menu-switch-state">{countdown ? 'On' : 'Off'}</span>
        </button>
      </li>}
      {night && <li role="none">
        <button type="button" role="menuitemcheckbox" className="menu-switch" aria-checked={night.on} data-testid="night-mode" title="Louder speech, quieter effects, for low volume" onClick={() => night.onPick(!night.on)}>
          <span>Night mode</span>
          <span className="menu-switch-state">{night.on ? 'On' : 'Off'}</span>
        </button>
      </li>}
    </MenuShell>
  );
}
