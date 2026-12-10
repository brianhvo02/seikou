import { type ReactElement } from 'react';
import type { AudioTrack } from '@seikou/engine/protocol';
import { trackLabel } from '@seikou/engine/controller/language';
import type { OriginalAudioTrack } from './nas/level-session';
import { useMenu } from './use-menu';

/** At a re-encoded level the menu lists the original disc's tracks, and a pick switches the level's audio. */
export interface LevelAudio {
  readonly tracks: readonly OriginalAudioTrack[];
  readonly current: number;
  onPick(n: number): void;
}

interface AudioMenuProps {
  readonly levelAudio?: LevelAudio | null;
  readonly tracks: readonly AudioTrack[];
  readonly selected: number | null;
  /** Set when the disc does not allow changing the audio here: the button is disabled with this tooltip. */
  readonly disabledReason?: string;
  /** How the playing track is decoded (the snapshot's `audioDecoding`): its checked item is marked lossless or core. */
  readonly decoding?: { readonly part: 'full' | 'core' | 'plain'; readonly description: string } | null;
  onSelect(index: number): void;
  /** While open, the player keeps its controls up. */
  onOpenChange(open: boolean): void;
}

/**
 * The control bar's Audio button and its list of tracks. It renders nothing unless there is more than one track to pick
 * (`tracks`, or `levelAudio.tracks` at a re-encoded level, where a pick switches the level's audio instead of calling
 * `onSelect`). `selected` is the checked track's index; `disabledReason` greys the button with a tooltip when the disc's
 * UO mask forbids the change, at a level as at the original. The checked track of a disc carries a mark from
 * `decoding`: "lossless" for TrueHD or DTS-HD Master Audio decoded whole, "core" for their cores. `onOpenChange` tells the player to keep its controls up while the list is open.
 */
export function AudioMenu({ tracks, selected, disabledReason, levelAudio = null, decoding = null, onSelect, onOpenChange }: AudioMenuProps): ReactElement | null {
  const shown = (levelAudio ? levelAudio.tracks.length : tracks.length) > 1;

  const { open, rootRef, buttonRef, listRef, toggle, close, moveFocus } = useMenu({ onOpenChange, available: shown && !disabledReason });

  if (!shown) return null;
  return (
    <div className="audio-menu" ref={rootRef}>
      <button ref={buttonRef} type="button" aria-haspopup="menu" aria-expanded={open} data-testid="audio-menu" disabled={disabledReason !== undefined} title={disabledReason} onClick={toggle}>
        Audio
      </button>
      {open && (
        <ul ref={listRef} role="menu" className="audio-menu-list" onKeyDown={moveFocus}>
          {levelAudio?.tracks.map((t) => (
            <li key={t.number} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={t.number === levelAudio.current}
                data-testid={`audio-track-${t.number}`}
                onClick={() => {
                  close(true);
                  if (t.number !== levelAudio.current) levelAudio.onPick(t.number);
                }}
              >
                {t.label}
              </button>
            </li>
          ))}
          {!levelAudio && tracks.map((t) => (
            <li key={t.index} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={t.index === selected}
                disabled={!t.playable}
                title={t.playable ? undefined : `${t.codec} isn't supported`}
                data-testid={`audio-track-${t.index}`}
                data-codec={t.codec}
                onClick={() => {
                  close(true);
                  onSelect(t.index);
                }}
              >
                {trackLabel(t)}
                {t.index === selected && decodingMark(decoding) && (
                  <span className="audio-decoding" data-testid="audio-decoding" title={decoding?.description}>
                    {decodingMark(decoding)}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The mark on the playing track: "lossless" when TrueHD or DTS-HD is decoded whole (High Resolution isn't lossless: no mark), "core" for a core. */
function decodingMark(decoding: AudioMenuProps['decoding']): string | null {
  if (!decoding) return null;
  if (decoding.part === 'core') return 'core';
  if (decoding.part === 'full' && decoding.description.includes('lossless')) return 'lossless';
  return null;
}
