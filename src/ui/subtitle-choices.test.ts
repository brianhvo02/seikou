// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { SubtitlesState } from '@seikou/engine/controller/player-controller';
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import { offMasked, subtitleChoices } from './subtitle-choices';

const PG = [{ index: 1, language: 'eng' }, { index: 2, language: 'fra' }];
const state = (selected: SubtitlesState['selected']): SubtitlesState => ({ pg: PG, text: null, selected, scale: 1 });
const masks = (...ops: UoOp[]) => (op: UoOp): boolean => ops.includes(op);
const maskedRows = (s: SubtitlesState, ...ops: UoOp[]) => subtitleChoices(s, masks(...ops)).map((c) => [c.track, c.masked]);

describe('subtitleChoices', () => {
  it('is Off alone, checked, before there are subtitles', () => {
    expect(subtitleChoices(null, masks('pgChange', 'pgEnableDisable'))).toEqual([{ track: null, label: 'Off', checked: true, masked: false, playable: true }]);
    expect(offMasked(null, masks('pgEnableDisable'))).toBe(false);
  });

  it("is Off, then the disc's tracks by their labels, the one on checked", () => {
    expect(subtitleChoices(state({ pg: 2 }), masks())).toEqual([
      { track: null, label: 'Off', checked: false, masked: false, playable: true },
      { track: 1, label: 'English', checked: false, masked: false, playable: true },
      { track: 2, label: 'French', checked: true, masked: false, playable: true },
    ]);
  });

  it('masks the other tracks where the disc forbids a change of track', () => {
    expect(maskedRows(state({ pg: 1 }), 'pgChange')).toEqual([[null, false], [1, false], [2, true]]);
  });

  it('masks Off only while a track is on', () => {
    expect(maskedRows(state({ pg: 1 }), 'pgEnableDisable')).toEqual([[null, true], [1, false], [2, false]]);
    expect(offMasked(state({ pg: 1 }), masks('pgEnableDisable'))).toBe(true);
    expect(maskedRows(state('off'), 'pgEnableDisable')).toEqual([[null, false], [1, false], [2, false]]);
    expect(offMasked(state('off'), masks('pgEnableDisable'))).toBe(false);
  });

  it('says which tracks cannot be drawn', () => {
    const rows = subtitleChoices({ ...state('off'), pg: [...PG, { index: 3, language: 'eng', playable: false, codec: 'Lumen' }] }, masks());
    expect(rows.map((c) => c.playable)).toEqual([true, true, true, false]);
  });

  it('checks no row while the added text is on', () => {
    expect(subtitleChoices(state('text'), masks()).some((c) => c.checked)).toBe(false);
  });
});
