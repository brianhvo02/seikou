// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The rows of the subtitle menu for the disc's own tracks, pure: Off and each track, what each is called, which is on,
 * which the disc masks and which the player can't draw.
 */
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import { subtitleLabel } from '@seikou/engine/controller/language';
import type { PlayerSnapshot } from '@seikou/engine/controller/player-controller';

/** Off, or one of the disc's subtitle tracks. */
export interface SubtitleChoiceRow {
  /** Null for Off. */
  readonly track: number | null;
  readonly label: string;
  readonly checked: boolean;
  /** The disc masks this change here. */
  readonly masked: boolean;
  /** False for a track of a kind the player can't draw. */
  readonly playable: boolean;
}

/** Why a track of a kind the player can't draw is greyed. */
export const UNPLAYABLE_SUBTITLE = "Seikō can't show this kind of subtitle yet";

/** The disc's track that is on, or null with Off or added text. */
function currentPg(subtitles: PlayerSnapshot['subtitles']): number | null {
  return subtitles && typeof subtitles.selected === 'object' ? subtitles.selected.pg : null;
}

/** Whether the disc masks turning its subtitles off; it also covers a change to added text. */
export function offMasked(subtitles: PlayerSnapshot['subtitles'], isMasked: (op: UoOp) => boolean): boolean {
  // leaving a shown PG stream turns PG's display off; with none shown there is nothing to turn off
  return currentPg(subtitles) !== null && isMasked('pgEnableDisable');
}

/** Off, then each of the disc's own tracks. */
export function subtitleChoices(subtitles: PlayerSnapshot['subtitles'], isMasked: (op: UoOp) => boolean): readonly SubtitleChoiceRow[] {
  const on = currentPg(subtitles);
  const off: SubtitleChoiceRow = { track: null, label: 'Off', checked: !subtitles || subtitles.selected === 'off', masked: offMasked(subtitles, isMasked), playable: true };
  const tracks = (subtitles?.pg ?? []).map((t) => ({
    track: t.index,
    label: subtitleLabel(t),
    checked: t.index === on,
    // moving to another PG stream is pgChange
    masked: on !== null && t.index !== on && isMasked('pgChange'),
    playable: t.playable !== false,
  }));
  return [off, ...tracks];
}
