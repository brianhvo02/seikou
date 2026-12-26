// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { INITIAL_SNAPSHOT, type PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { MASKED_TEXT } from '../../src/ui/transport-model';
import { playerBar, type TransportView } from './player-bar';

const CHAPTERS = [0, 240e6, 492e6, 725e6, 1000e6].map((startUs, index) => ({ index, startUs }));
const VIEW: TransportView = { bar: true, panel: null, ask: false, markUs: null, aimUs: null, pressed: false };

const bar = (s: Partial<PlayerSnapshot> = {}, view: Partial<TransportView> = {}, paused = false) =>
  playerBar({
    s: { ...INITIAL_SNAPSHOT, engineState: 'playing', currentPlaylistId: '00001', durationUs: 1443.5e6, ...s },
    view: { ...VIEW, ...view },
    paused,
    title: { title: 'Starfall Wanderer', line: 'Episode 5: The Long Tunnel' },
  });
const labels = (b: ReturnType<typeof bar>) => b.buttons.map((x) => x.label);
const button = (b: ReturnType<typeof bar>, key: string) => b.buttons.find((x) => x.key === key);
const MIDDLE = ['Chapters', 'Sound', 'Subtitles', 'Quality'];

describe("the player's bar", () => {
  it('says what plays, and where the film is in whole seconds', () => {
    expect(bar({ timeUs: 61.9e6, chapters: CHAPTERS })).toMatchObject({
      title: 'Starfall Wanderer',
      line: 'Episode 5: The Long Tunnel',
      timeUs: 61e6,
      time: '1:01',
      durationUs: 1443.5e6,
      length: '24:03',
      chapterStarts: [0, 240e6, 492e6, 725e6, 1000e6],
      scrub: null,
      scan: null,
    });
  });

  it('stands where a seek on its way goes, its chapter too', () => {
    expect(bar({ timeUs: 61.9e6 }, { aimUs: 90e6 })).toMatchObject({ timeUs: 90e6, time: '1:30' });
    expect(bar({ timeUs: 61.9e6, chapters: CHAPTERS }, { aimUs: 500e6 }).chapter?.name).toBe('Chapter 3');
  });

  describe('buttons', () => {
    it('open the tabs, by the names of the tabs', () => {
      const b = bar();
      expect(labels(b)).toEqual(MIDDLE);
      expect(b.buttons.map((x) => [x.key, x.available, x.action])).toEqual(
        ['chapters', 'sound', 'subtitles', 'quality'].map((tab) => [tab, true, { do: 'panel', tab }]),
      );
    });

    it('have the pop-up menu first where the disc has one, and under BD-J always', () => {
      const popup = { key: 'popup', label: 'Pop-up menu', available: true, action: { do: 'popup' } };
      for (const s of [{ popupAvailable: true }, { bdjActive: true }, { bdjActive: true, popupAvailable: true }]) {
        const b = bar(s);
        expect(labels(b)).toEqual(['Pop-up menu', ...MIDDLE]);
        expect(b.buttons[0]).toEqual(popup);
      }
    });

    it('have the top menu last where the disc has one', () => {
      const b = bar({ popupAvailable: true, indexTitles: { titles: [], hasTopMenu: true } });
      expect(labels(b)).toEqual(['Pop-up menu', ...MIDDLE, 'Top menu']);
      expect(b.buttons.at(-1)).toEqual({ key: 'topMenu', label: 'Top menu', available: true, action: { do: 'topMenu' } });
      expect(labels(bar({ indexTitles: { titles: [], hasTopMenu: false } }))).toEqual(MIDDLE);
    });

    it('cannot call a menu the disc masks', () => {
      const s = { popupAvailable: true, indexTitles: { titles: [], hasTopMenu: true } };
      const popup = bar({ ...s, uoMask: ['popupOn'] });
      expect([button(popup, 'popup')?.available, button(popup, 'topMenu')?.available]).toEqual([false, true]);
      // with a pop-up up the button closes it, which is another operation
      const up = { ...s, menuActive: true };
      expect(button(bar({ ...up, uoMask: ['popupOn'] }), 'popup')?.available).toBe(true);
      expect(button(bar({ ...up, uoMask: ['popupOff'] }), 'popup')?.available).toBe(false);
      const top = bar({ ...s, uoMask: ['menuCall'] });
      expect([button(top, 'popup')?.available, button(top, 'topMenu')?.available]).toEqual([true, false]);
    });
  });

  it('carries the words for what the disc masks', () => {
    expect(bar().masked).toBe(MASKED_TEXT);
  });

  it('cannot seek where the disc masks a time search', () => {
    expect(bar().canSeek).toBe(true);
    expect(bar({ uoMask: ['timeSearch'] }).canSeek).toBe(false);
  });

  it('skips chapters where the disc allows it, and not past the last', () => {
    expect(bar().chapter).toBeNull();
    const s = { chapters: CHAPTERS, timeUs: 761e6 };
    expect(bar(s).chapter).toEqual({ name: 'Chapter 4', back: true, forward: true });
    expect(bar({ ...s, uoMask: ['skipBackToPreviousPoint'] }).chapter).toEqual({ name: 'Chapter 4', back: false, forward: true });
    expect(bar({ ...s, uoMask: ['skipToNextPoint'] }).chapter).toEqual({ name: 'Chapter 4', back: true, forward: false });
    expect(bar({ ...s, timeUs: 1200e6 }).chapter).toEqual({ name: 'Chapter 5', back: true, forward: false });
  });

  it('names the first chapter before its mark, so that it can be skipped to', () => {
    const chapters = CHAPTERS.slice(1);
    expect(bar({ chapters, timeUs: 5e6 }).chapter).toEqual({ name: 'Chapter 2', back: true, forward: true });
    expect(bar({ chapters: chapters.slice(0, 1), timeUs: 5e6 }).chapter?.forward).toBe(true);
    expect(bar({ chapters }, { markUs: 5e6 }).scrub?.chapter).toBe('Chapter 2');
  });

  it('says where the marker under the thumb stands, the film staying where it is', () => {
    const b = bar({ chapters: CHAPTERS, timeUs: 61e6 }, { markUs: 725e6 });
    expect(b.scrub).toEqual({ timeUs: 725e6, time: '12:05', chapter: 'Chapter 4' });
    expect([b.timeUs, b.chapter?.name]).toEqual([61e6, 'Chapter 1']);
    expect(bar({}, { markUs: 725e6 }).scrub).toEqual({ timeUs: 725e6, time: '12:05', chapter: null });
  });

  it('says which way a scan goes, and how fast', () => {
    expect(bar({ scanRate: -8 }).scan).toEqual({ forward: false, rate: '×8' });
    expect(bar({ scanRate: 2 }).scan).toEqual({ forward: true, rate: '×2' });
  });

  it('may hide only while the film plays and nothing else is going on', () => {
    expect(bar().mayHide).toBe(true);
    expect(bar({}, {}, true).mayHide).toBe(false);
    for (const engineState of ['paused', 'buffering', 'loading'] as const) expect(bar({ engineState }).mayHide).toBe(false);
    expect(bar({ scanRate: 2 }).mayHide).toBe(false);
    const inTheWay: readonly Partial<TransportView>[] = [{ markUs: 0 }, { panel: { tab: 'sound', inList: true } }, { ask: true }, { pressed: true }];
    for (const view of inTheWay) expect(bar({}, view).mayHide).toBe(false);
  });
});
