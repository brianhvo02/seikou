// SPDX-License-Identifier: LGPL-3.0-or-later
import type { PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import { chapterAt, chapterName } from '../../src/ui/chapter-actions';
import { formatTime } from '../../src/ui/format';
import type { PlayerTitle } from '../../src/ui/player-title';
import { controlsMayIdle } from '../../src/ui/touch';
import { MASKED_TEXT, popupOperation, speed } from '../../src/ui/transport-model';
import type { PanelTab, PlayerBar } from './view-state';

/** What the viewer has up, and what the player was told and has not done yet. */
export interface TransportView {
  readonly bar: boolean;
  readonly panel: { readonly tab: PanelTab; readonly inList: boolean } | null;
  readonly ask: boolean;
  /** Where the marker under the thumb stands; null with no scrub. */
  readonly markUs: number | null;
  /** Where a seek on its way goes; the bar shows it until the player is there. */
  readonly aimUs: number | null;
  /**
   * A key that acts on the film is held: true from its `held` to its `up`. Its `down` alone does not count, as a press
   * cancelled before the hold may have no `up`, and the bar would then never hide.
   */
  readonly pressed: boolean;
}

type Button = PlayerBar['buttons'][number];

const panelButton = (tab: PanelTab, label: string): Button => ({ key: tab, label, available: true, action: { do: 'panel', tab } });

/** The name of the chapter at a time, which before the first one's start is the first; null only without chapters. */
function nameAt(chapters: PlayerSnapshot['chapters'], timeUs: number): string | null {
  const chapter = chapters[Math.max(0, chapterAt(chapters, timeUs))];
  return chapter ? chapterName(chapter) : null;
}

/** Whether the bar may hide by itself: only while the film plays, and nothing of the viewer's is under way. */
export function barMayHide(s: PlayerSnapshot, view: TransportView, paused: boolean): boolean {
  return controlsMayIdle({
    // a scan and a scrub are the viewer's, and a film that waits for data has not gone on yet
    playing: s.engineState === 'playing' && !paused && s.scanRate === 0 && view.markUs === null,
    pressed: view.pressed,
    menuOpen: view.panel !== null || view.ask,
    remoteOpen: false,
    inMenu: false,
  });
}

/** The bar over what plays: where the film is or is going, what of it the disc lets the viewer move, and its buttons. */
export function playerBar({ s, view, paused, title }: { readonly s: PlayerSnapshot; readonly view: TransportView; readonly paused: boolean; readonly title: PlayerTitle }): PlayerBar {
  const allowed = (op: UoOp): boolean => !s.uoMask.includes(op);
  const atUs = view.aimUs ?? s.timeUs;
  // whole seconds, so that a state crosses to the app about once a second
  const timeUs = Math.floor(atUs / 1e6) * 1e6;
  const chapter = nameAt(s.chapters, atUs);
  const rate = speed(s.scanRate);
  const buttons: Button[] = [
    panelButton('chapters', 'Chapters'),
    panelButton('sound', 'Sound'),
    panelButton('subtitles', 'Subtitles'),
    panelButton('quality', 'Quality'),
  ];
  // the engine cannot tell whether a disc's program has a pop-up menu: the program decides what the key does
  if (s.popupAvailable || s.bdjActive) buttons.unshift({ key: 'popup', label: 'Pop-up menu', available: allowed(popupOperation(s)), action: { do: 'popup' } });
  if (s.indexTitles?.hasTopMenu) buttons.push({ key: 'topMenu', label: 'Top menu', available: allowed('menuCall'), action: { do: 'topMenu' } });
  return {
    title: title.title,
    line: title.line,
    timeUs,
    time: formatTime(timeUs),
    durationUs: s.durationUs,
    length: formatTime(s.durationUs),
    chapterStarts: s.chapters.map((c) => c.startUs),
    canSeek: allowed('timeSearch'),
    chapter:
      chapter === null
        ? null
        : { name: chapter, back: allowed('skipBackToPreviousPoint'), forward: allowed('skipToNextPoint') && chapterAt(s.chapters, atUs) < s.chapters.length - 1 },
    scrub: view.markUs === null ? null : { timeUs: view.markUs, time: formatTime(view.markUs), chapter: nameAt(s.chapters, view.markUs) },
    scan: rate === null ? null : { forward: rate.forward, rate: rate.rate },
    buttons,
    masked: MASKED_TEXT,
    mayHide: barMayHide(s, view, paused),
  };
}
