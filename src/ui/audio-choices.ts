// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The rows of the sound menu, pure: a disc's own tracks, or at a re-encoded level the original's. Each row says what it
 * is called, whether it is the one playing, whether it can be played and how the playing one is decoded.
 */
import type { AudioTrack } from '@seikou/engine/protocol';
import { trackLabel } from '@seikou/engine/controller/language';
import type { PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import type { OriginalAudioTrack } from './nas/level-session';

/** One sound track that can be listed. */
export interface AudioChoice {
  /** The disc's stream number, or at a level the original's: what a pick is made with. */
  readonly track: number;
  readonly label: string;
  readonly checked: boolean;
  readonly playable: boolean;
  /** Why it can't be played; undefined when it can. */
  readonly why: string | undefined;
  /** How the playing track is decoded, where that is worth a mark. */
  readonly mark: 'lossless' | 'core' | null;
}

/** The disc's own tracks, the one numbered `selected` checked and marked from `decoding`. */
export function audioChoices(tracks: readonly AudioTrack[], selected: number | null, decoding: PlayerSnapshot['audioDecoding']): readonly AudioChoice[] {
  return tracks.map((t) => ({
    track: t.index,
    label: trackLabel(t),
    checked: t.index === selected,
    playable: t.playable,
    why: t.playable ? undefined : `${t.codec} isn't supported`,
    mark: t.index === selected ? decodingMark(decoding) : null,
  }));
}

/** The original version's tracks at a re-encoded level, `current` checked. */
export function levelAudioChoices(tracks: readonly OriginalAudioTrack[], current: number): readonly AudioChoice[] {
  return tracks.map((t) => ({ track: t.number, label: t.label, checked: t.number === current, playable: true, why: undefined, mark: null }));
}

/** "lossless" when TrueHD or DTS-HD is decoded whole (High Resolution isn't lossless: no mark), "core" for a core. */
function decodingMark(decoding: PlayerSnapshot['audioDecoding']): AudioChoice['mark'] {
  if (!decoding) return null;
  if (decoding.part === 'core') return 'core';
  if (decoding.part === 'full' && decoding.description.includes('lossless')) return 'lossless';
  return null;
}
