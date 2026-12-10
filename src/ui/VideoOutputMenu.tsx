import { type ReactElement } from 'react';
import type { DeinterlaceMode, VideoPath } from '@seikou/engine/protocol';
import { DEINTERLACE_OPTIONS, VIDEO_OUTPUT_OPTIONS } from './video-output';
import { AUDIO_CHANNELS_OPTIONS, type AudioChannelsSettingValue } from './audio-channels';
import { useMenu } from './use-menu';

interface VideoOutputMenuProps {
  /** The choice in force. */
  readonly value: VideoPath;
  onPick(path: VideoPath): void;
  /** The deinterlacing choice in force. */
  readonly deinterlace: DeinterlaceMode;
  onDeinterlace(mode: DeinterlaceMode): void;
  /** The Sound choice in force, and what the output plays now (2, 6 or 8 channels; null before it started). */
  readonly sound?: { readonly value: AudioChannelsSettingValue; readonly playing: number | null; onPick(value: AudioChannelsSettingValue): void };
  /** Night mode (louder speech, quieter effects) as it is, and the pick of the other state. */
  readonly night?: { readonly on: boolean; onPick(on: boolean): void };
  /** While open, the player keeps its controls up. */
  onOpenChange(open: boolean): void;
}

/**
 * The control bar's Video output button and its radio list: Auto (HDR through the browser's video player), Always the
 * video player, Always the canvas, with `value` checked, then a Deinterlacing group (Auto, Off, `deinterlace` checked,
 * applied at once through `onDeinterlace`), then, with `sound`, a Sound group (Surround where the device has it, Always
 * stereo; it applies after a reload, and a line says what the output plays now); with `night`, a Night mode switch
 * that applies at once sits before the Sound group. A line under the list says a Video
 * output pick applies from the next playlist. `onPick` takes the choice; `onOpenChange` tells the player to keep its controls up while the list is open.
 */
export function VideoOutputMenu({ value, onPick, deinterlace, onDeinterlace, sound, night, onOpenChange }: VideoOutputMenuProps): ReactElement {

  const { open, rootRef, buttonRef, listRef, toggle, close, moveFocus } = useMenu({ onOpenChange });

  return (
    <div className="audio-menu" ref={rootRef}>
      <button ref={buttonRef} type="button" aria-haspopup="menu" aria-expanded={open} data-testid="video-output-menu" onClick={toggle}>
        Video output
      </button>
      {open && (
        <ul ref={listRef} role="menu" className="audio-menu-list" onKeyDown={moveFocus}>
          {VIDEO_OUTPUT_OPTIONS.map((o) => (
            <li key={o.path} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={o.path === value}
                data-path={o.path}
                onClick={() => {
                  close(true);
                  if (o.path !== value) onPick(o.path);
                }}
              >
                {o.label}
              </button>
            </li>
          ))}
          <li role="none" className="audio-menu-hint">
            A Video output change applies from the next playlist.
          </li>
          <li role="presentation" className="audio-menu-hint" id="deinterlace-label">
            Deinterlacing
          </li>
          {DEINTERLACE_OPTIONS.map((o) => (
            <li key={o.mode} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={o.mode === deinterlace}
                data-deinterlace={o.mode}
                data-testid={`deinterlace-${o.mode}`}
                onClick={() => {
                  close(true);
                  if (o.mode !== deinterlace) onDeinterlace(o.mode);
                }}
              >
                {o.label}
              </button>
            </li>
          ))}
          {night && (
            <>
              <li role="presentation" className="audio-menu-hint">
                Night mode
              </li>
              <li role="none">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  className="menu-switch"
                  aria-checked={night.on}
                  data-testid="night-mode"
                  onClick={() => {
                    close(true);
                    night.onPick(!night.on);
                  }}
                >
                  <span>Night mode</span>
                  <span className="menu-switch-state">{night.on ? 'On' : 'Off'}</span>
                </button>
              </li>
              <li role="none" className="audio-menu-hint">
                Louder speech, quieter effects, for low volume
              </li>
            </>
          )}
          {sound && (
            <>
              <li role="presentation" className="audio-menu-hint">
                Sound
              </li>
              {AUDIO_CHANNELS_OPTIONS.map((o) => (
                <li key={o.value} role="none">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={o.value === sound.value}
                    data-testid={`sound-${o.value}`}
                    onClick={() => {
                      close(true);
                      if (o.value !== sound.value) sound.onPick(o.value);
                    }}
                  >
                    {o.label}
                  </button>
                </li>
              ))}
              <li role="none" className="audio-menu-hint" data-testid="sound-now">
                {soundLine(sound.playing)}
              </li>
            </>
          )}
        </ul>
      )}
    </div>
  );
}

/** What the output plays now, and that a Sound change applies after a reload. */
function soundLine(channels: number | null): string {
  const now = channels === 8 ? '7.1' : channels === 6 ? '5.1' : channels === 2 ? 'stereo' : null;
  return now ? `Playing ${now}. A Sound change applies after a reload.` : 'A Sound change applies after a reload.';
}
