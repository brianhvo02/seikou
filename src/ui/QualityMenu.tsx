import { type ReactElement } from 'react';
import type { LevelId } from '@seikou/nas/nas-api';
import { levelMenuItems, levelsToChoose } from './nas/level-model';
import type { LevelState } from './nas/level-session';
import { useMenu } from './use-menu';

interface QualityMenuProps {
  readonly state: LevelState;
  onPick(level: LevelId): void;
  /** While open, the player keeps its controls up. */
  onOpenChange(open: boolean): void;
}

/**
 * The control bar's Quality button and its radio list of the NAS's quality levels for the open disc (`state`), with the
 * playing one checked and unavailable ones disabled with their reason. It renders nothing unless two or more levels are
 * available. `onPick` switches level; `onOpenChange` tells the player to keep its controls up while the list is open.
 */
export function QualityMenu({ state, onPick, onOpenChange }: QualityMenuProps): ReactElement | null {
  const shown = levelsToChoose(state);

  const { open, rootRef, buttonRef, listRef, toggle, close, moveFocus } = useMenu({ onOpenChange, available: shown });

  if (!shown) return null;
  return (
    <div className="audio-menu" ref={rootRef}>
      <button ref={buttonRef} type="button" aria-haspopup="menu" aria-expanded={open} data-testid="quality-menu" onClick={toggle}>
        Quality
      </button>
      {open && (
        <ul ref={listRef} role="menu" className="audio-menu-list" onKeyDown={moveFocus}>
          {levelMenuItems(state).map((l) => (
            <li key={l.level} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={l.checked}
                disabled={l.disabled}
                title={l.title}
                data-level={l.level}
                onClick={() => {
                  close(true);
                  if (!l.checked) onPick(l.level);
                }}
              >
                {l.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
