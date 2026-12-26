// SPDX-License-Identifier: LGPL-3.0-or-later
import type { PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import { audioChoices, levelAudioChoices } from '../../src/ui/audio-choices';
import { chapterAt, chapterName } from '../../src/ui/chapter-actions';
import { formatTime } from '../../src/ui/format';
import { levelMenuItems } from '../../src/ui/nas/level-model';
import type { LevelState, OriginalAudioTrack } from '../../src/ui/nas/level-session';
import type { PreflightView } from '../../src/ui/nas/preflight-model';
import { UNPLAYABLE_SUBTITLE, subtitleChoices } from '../../src/ui/subtitle-choices';
import { MASKED_TEXT } from '../../src/ui/transport-model';
import { NOT_PLAYABLE_TEXT, pictureless } from './playable';
import type { PanelRow, PanelTab, PlayerPanel } from './view-state';

/** What the panel is built from. */
export interface PanelInputs {
  readonly s: PlayerSnapshot;
  readonly view: { readonly tab: PanelTab; readonly inList: boolean };
  /** Null while no disc's levels are known. */
  readonly levels: LevelState | null;
  /** The original disc's tracks of this playlist, at a level. */
  readonly originalAudio: readonly OriginalAudioTrack[];
  readonly wasmCoding: PreflightView['wasmCoding'];
}

type Masked = (op: UoOp) => boolean;

function chapterRows({ s }: PanelInputs, masked: Masked): readonly PanelRow[] {
  const at = chapterAt(s.chapters, s.timeUs);
  const closed = masked('timeSearch');
  return s.chapters.map((c, i) => ({
    key: `chapter:${c.index}`,
    label: chapterName(c),
    detail: closed ? MASKED_TEXT : formatTime(c.startUs),
    shown: i === at,
    available: !closed,
    action: { do: 'chapter', index: c.index },
  }));
}

function soundRows({ s, levels, originalAudio }: PanelInputs, masked: Masked): readonly PanelRow[] {
  const closed = masked('primaryAudioChange');
  // a level carries one track, and a pick there switches the level's sound to another of the original's
  const atLevel = levels !== null && levels.at.level !== 'original';
  const choices = atLevel ? levelAudioChoices(originalAudio, levels.at.audio) : audioChoices(s.audioTracks, s.selectedAudio, s.audioDecoding);
  return choices.map((c) => ({
    key: `sound:${c.track}`,
    label: c.label,
    detail: closed ? MASKED_TEXT : (c.why ?? c.mark),
    shown: c.checked,
    available: !closed && c.playable,
    action: { do: 'sound', track: c.track },
  }));
}

function subtitleRows({ s }: PanelInputs, masked: Masked): readonly PanelRow[] {
  // the snapshot keeps the last playlist's tracks once none plays
  return subtitleChoices(s.currentPlaylistId === null ? null : s.subtitles, masked).map((c) => ({
    key: `subtitle:${c.track ?? 'off'}`,
    label: c.label,
    detail: c.masked ? MASKED_TEXT : c.playable ? null : UNPLAYABLE_SUBTITLE,
    shown: c.checked,
    available: !c.masked && c.playable,
    action: { do: 'subtitle', track: c.track },
  }));
}

function qualityRows({ levels, wasmCoding }: PanelInputs): readonly PanelRow[] {
  if (levels === null) return [];
  return levelMenuItems(levels).map((item, i) => {
    const blank = pictureless(wasmCoding, item.level);
    return {
      key: `level:${item.level}`,
      label: item.label,
      // the site's words for this one speak of a browser
      detail: blank || levels.levels[i]!.reason === 'unplayable' ? NOT_PLAYABLE_TEXT : (item.title ?? null),
      shown: item.checked,
      available: !blank && !item.disabled,
      action: { do: 'level', level: item.level },
    };
  });
}

/** One tab: its rows in a single group, or `empty` where there are none; a tab that always has a row needs no words. */
function tabOf(tab: PanelTab, label: string, rows: readonly PanelRow[], empty: string | null = null): PlayerPanel['tabs'][number] {
  return rows.length === 0 ? { tab, label, empty, groups: [] } : { tab, label, empty: null, groups: [{ heading: null, rows }] };
}

/** The panel of lists over what plays: every tab with its rows, each saying whether it can be chosen here and why not. */
export function playerPanel(i: PanelInputs): PlayerPanel {
  const masked: Masked = (op) => i.s.uoMask.includes(op);
  return {
    tab: i.view.tab,
    inList: i.view.inList,
    tabs: [
      tabOf('chapters', 'Chapters', chapterRows(i, masked), 'No chapters here.'),
      tabOf('sound', 'Sound', soundRows(i, masked), 'No sound tracks here.'),
      tabOf('subtitles', 'Subtitles', subtitleRows(i, masked)),
      tabOf('quality', 'Quality', qualityRows(i), 'No quality levels here.'),
    ],
  };
}
