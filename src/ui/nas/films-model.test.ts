// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { TitleSummary } from '@seikou/nas/nas-api';
import { filmCandidates, playlistLabel, startRows } from './films-model';

// Every title here is made up.
const title = (id: string, english: string, kind: TitleSummary['kind'] = 'movie'): TitleSummary =>
  ({ id, kind, names: { display: null, english, romaji: null, native: null, synonyms: [] }, poster: null, year: null, discs: 1 }) as unknown as TitleSummary;

describe('films on a disc', () => {
  it('names a playlist by its id, length and chapters', () => {
    expect(playlistLabel({ id: '00001', durationS: 5700, chapters: 17 })).toBe('00001 · 1 h 35 min · 17 chapters');
    expect(playlistLabel({ id: '00009', durationS: 1080, chapters: 1 })).toBe('00009 · 18 min · 1 chapter');
  });

  it('opens with the films the NAS holds, else with the title on screen as the whole disc', () => {
    const playlists = [{ id: '00001', durationS: 5700, chapters: 17 }];
    expect(startRows({ films: [], playlists }, { id: 'anilist:1', name: 'The Vow' })).toEqual([{ titleId: 'anilist:1', name: 'The Vow', playlistId: null }]);
    expect(startRows({ films: [{ titleId: 'anilist:2', titleName: null, playlistId: '00001' }], playlists }, { id: 'anilist:1', name: 'The Vow' }))
      .toEqual([{ titleId: 'anilist:2', name: 'anilist:2', playlistId: '00001' }]);
  });

  it('offers movies not already rows that hold every word, once each, by name', () => {
    const titles = [title('a', 'Paper Kite: The Vow'), title('b', 'Paper Kite: The Oath'), title('b', 'Paper Kite: The Oath'), title('c', 'Paper Kite', 'series'), title('d', 'Lantern Road')];
    expect(filmCandidates(titles, [{ titleId: 'a', name: 'x', playlistId: null }], 'kite paper').map((t) => t.id)).toEqual(['b']);
    expect(filmCandidates(titles, [], '').map((t) => t.id)).toEqual(['d', 'b', 'a']);
  });
});
