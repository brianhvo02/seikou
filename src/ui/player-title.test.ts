// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { EncodeShow, EpisodeRef, TitleDetail } from '@seikou/nas/nas-api';
import { discTitle, encodeTitle, localDiscName } from './player-title';

const ep = (number: number, name: string | null, playlistId: string, over: Partial<EpisodeRef> = {}): EpisodeRef => ({ number, name, runtimeMin: 24, discId: 'd1', playlistId, ...over });

/** Only what the title line reads of a title's answer. */
const detail = (seasons: readonly { label: string; number: number | null; episodes: readonly EpisodeRef[] | null }[]): TitleDetail => ({ seasons }) as unknown as TitleDetail;

const ONE = detail([{ label: 'Season 1', number: 1, episodes: [ep(1, 'The Long Dark', '00001'), ep(2, null, '00002'), ep(3, 'Elsewhere', '00003', { discId: 'd2' })] }]);
const TWO = detail([
  { label: 'Season 1', number: 1, episodes: [ep(1, 'The Long Dark', '00001')] },
  { label: 'Season 2', number: 2, episodes: [ep(1, 'Ember Road', '00001', { discId: 'd9' })] },
]);
const PLAY_ALL = detail([{ label: 'Season 1', number: 1, episodes: [
  ep(1, 'One', '00010', { startS: 0, endS: 1400 }), ep(2, 'Two', '00010', { startS: 1400, endS: 2800 }), ep(3, null, '00010', { startS: 2800, endS: 4200 }),
] }]);

const about = (over: object = {}) => ({ discName: 'STARFALL_D1', discId: 'd1', title: { id: 't1', name: 'Starfall Wanderer' }, ...over });

describe('the title over a disc', () => {
  it('is nothing when nothing is known of the disc', () => {
    expect(discTitle(null, null, { playlistId: '00001', timeS: 0 })).toBeNull();
    expect(discTitle({ discName: '', title: null }, null, { playlistId: null, timeS: 0 })).toBeNull();
  });

  it('is the disc name for a disc opened from a folder or a link', () => {
    expect(discTitle({ discName: 'STARFALL_D1', title: null }, null, { playlistId: '00001', timeS: 0 })).toEqual({ title: 'STARFALL_D1', line: null });
  });

  it('is the series with the disc name under it until the episodes are known, and on a playlist that is no episode', () => {
    expect(discTitle(about(), null, { playlistId: '00001', timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'STARFALL_D1' });
    expect(discTitle(about(), ONE, { playlistId: '00099', timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'STARFALL_D1' });
    expect(discTitle(about(), ONE, { playlistId: null, timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'STARFALL_D1' });
  });

  it('leaves out a disc name that only repeats the series', () => {
    expect(discTitle(about({ discName: 'Starfall Wanderer' }), null, { playlistId: null, timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: null });
  });

  it('names the episode the playlist is, with its name when it has one', () => {
    expect(discTitle(about(), ONE, { playlistId: '00001', timeS: 30 })).toEqual({ title: 'Starfall Wanderer', line: 'Episode 1: The Long Dark' });
    expect(discTitle(about(), ONE, { playlistId: '00002', timeS: 30 })).toEqual({ title: 'Starfall Wanderer', line: 'Episode 2' });
  });

  it("never names another disc's episode of the same playlist id", () => {
    expect(discTitle(about(), ONE, { playlistId: '00003', timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'STARFALL_D1' });
    expect(discTitle(about({ discId: undefined }), ONE, { playlistId: '00001', timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'STARFALL_D1' });
  });

  it('says the season when the series has more than one', () => {
    expect(discTitle(about(), TWO, { playlistId: '00001', timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'Season 1, Episode 1: The Long Dark' });
    expect(discTitle(about({ discId: 'd9' }), TWO, { playlistId: '00001', timeS: 0 })).toEqual({ title: 'Starfall Wanderer', line: 'Season 2, Episode 1: Ember Road' });
  });

  it('follows the time through a playlist of several episodes', () => {
    const at = (timeS: number) => discTitle(about(), PLAY_ALL, { playlistId: '00010', timeS })?.line;
    expect(at(0)).toBe('Episode 1: One');
    expect(at(1399)).toBe('Episode 1: One');
    expect(at(1400)).toBe('Episode 2: Two');
    expect(at(4000)).toBe('Episode 3');
    // past the last one's end (credits, a preview): still the last
    expect(at(5000)).toBe('Episode 3');
  });
});

const SHOW: EncodeShow = {
  id: '100', name: 'Starfall Wanderer', poster: null,
  seasons: [
    { title: { source: 'anilist', anilistId: 100 }, anilistId: 100, name: 'Starfall Wanderer', kind: 'season', number: 1, label: null, episodes: [{ episode: 1, id: '100-1', title: 'The Long Dark', durationMs: 1 }, { episode: 2, id: '100-2', title: null, durationMs: 1 }] },
    { title: { source: 'anilist', anilistId: 103 }, anilistId: 103, name: 'Starfall Wanderer: Ember Road', kind: 'film', number: null, label: null, episodes: [{ episode: 1, id: '103-1', title: null, durationMs: 1 }] },
    { title: { source: 'anilist', anilistId: 101 }, anilistId: 101, name: 'Starfall Wanderer Season 2', kind: 'season', number: 2, label: null, episodes: [{ episode: 1, id: '101-1', title: 'Homecoming', durationMs: 1 }] },
  ],
};

describe('the title over an encoded episode', () => {
  it('is nothing until the show is known', () => {
    expect(encodeTitle(null, '100-1')).toBeNull();
    expect(encodeTitle(SHOW, '999-1')).toBeNull();
  });

  it('names the show, then the season of a show with several, the episode and its name', () => {
    expect(encodeTitle(SHOW, '100-1')).toEqual({ title: 'Starfall Wanderer', line: 'Season 1, Episode 1: The Long Dark' });
    expect(encodeTitle(SHOW, '100-2')).toEqual({ title: 'Starfall Wanderer', line: 'Season 1, Episode 2' });
    expect(encodeTitle(SHOW, '101-1')).toEqual({ title: 'Starfall Wanderer', line: 'Season 2, Episode 1: Homecoming' });
  });

  it("names a film by its own name, under the show's when they differ", () => {
    expect(encodeTitle(SHOW, '103-1')).toEqual({ title: 'Starfall Wanderer', line: 'Starfall Wanderer: Ember Road' });
    const film: EncodeShow = { id: 'mv1', name: 'Lantern Road', poster: null, seasons: [{ ...SHOW.seasons[1]!, name: 'Lantern Road' }] };
    expect(encodeTitle(film, '103-1')).toEqual({ title: 'Lantern Road', line: null });
  });

  it('leaves the season out of a show with one', () => {
    const one: EncodeShow = { ...SHOW, seasons: [SHOW.seasons[0]!] };
    expect(encodeTitle(one, '100-1')).toEqual({ title: 'Starfall Wanderer', line: 'Episode 1: The Long Dark' });
  });
});

describe("a local disc's name", () => {
  it('is the folder its files came in', () => {
    expect(localDiscName([['STARFALL_D1/BDMV/index.bdmv', {}], ['STARFALL_D1/BDMV/MovieObject.bdmv', {}]])).toBe('STARFALL_D1');
  });

  it('is nothing for files with no folder, and for none', () => {
    expect(localDiscName([['BDMV/index.bdmv', {}]])).toBeNull();
    expect(localDiscName([['index.bdmv', {}]])).toBeNull();
    expect(localDiscName([])).toBeNull();
  });
});
