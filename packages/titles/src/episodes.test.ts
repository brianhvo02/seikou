import { describe, expect, it } from 'vitest';
import type { DiscEvidence } from './disc-evidence';
import { foundEpisodeCount, guessEpisodes } from './episodes';

type Playlist = DiscEvidence['playlists'][number];

const pl = (id: string, minutes: number, clips: readonly string[]): Playlist => ({ id, durationS: minutes * 60, chapters: 6, clips });

/** Three 24-minute episodes, a 72-minute play-all over them and a 1.5-minute preview. */
const disc = (discId: string): { discId: string; playlists: Playlist[] } => ({
  discId,
  playlists: [
    pl('00001', 24, ['00001']),
    pl('00002', 24.3, ['00002']),
    pl('00003', 23.8, ['00003']),
    pl('00004', 72.1, ['00001', '00002', '00003']),
    pl('00005', 1.5, ['00010']),
  ],
});

const SEASON = { episodes: 12, runtimeMin: 24 };
const fourDiscs = ['d1', 'd2', 'd3', 'd4'].map(disc);

describe('guessEpisodes', () => {
  it('numbers the episode-length playlists of a disc, leaving out the play-all and the preview', () => {
    const eps = guessEpisodes(SEASON, fourDiscs, 1)!;
    expect(eps.filter((e) => e.discId === 'd1')).toEqual([
      { number: 1, name: null, runtimeMin: 24, discId: 'd1', playlistId: '00001' },
      { number: 2, name: null, runtimeMin: 24, discId: 'd1', playlistId: '00002' },
      { number: 3, name: null, runtimeMin: 24, discId: 'd1', playlistId: '00003' },
    ]);
  });

  it('continues the numbering on the next disc', () => {
    const eps = guessEpisodes(SEASON, fourDiscs, 1)!;
    expect(eps.filter((e) => e.discId === 'd2').map((e) => [e.number, e.playlistId])).toEqual([[4, '00001'], [5, '00002'], [6, '00003']]);
    expect(eps.map((e) => e.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('starts from firstNumber', () => {
    expect(guessEpisodes({ episodes: 3, runtimeMin: 24 }, [disc('d1')], 13)!.map((e) => e.number)).toEqual([13, 14, 15]);
  });

  it('is null when the total is not the season\'s episode count', () => {
    expect(guessEpisodes(SEASON, fourDiscs.slice(0, 3), 1)).toBeNull();
    expect(guessEpisodes({ episodes: 9, runtimeMin: 24 }, fourDiscs, 1)).toBeNull();
  });

  it('is null without a runtime or an episode count', () => {
    expect(guessEpisodes({ episodes: 12, runtimeMin: null }, fourDiscs, 1)).toBeNull();
    expect(guessEpisodes({ episodes: null, runtimeMin: 24 }, fourDiscs, 1)).toBeNull();
  });

  it('counts playlists with the same clip list once', () => {
    const withDupes = fourDiscs.map((d) => ({ ...d, playlists: [...d.playlists, pl('00006', 24.3, ['00002']), pl('00007', 24, ['00003'])] }));
    const eps = guessEpisodes(SEASON, withDupes, 1)!;
    expect(eps.filter((e) => e.discId === 'd1').map((e) => e.playlistId)).toEqual(['00001', '00002', '00003']);
  });

  it('counts runtimes within 25% of the season runtime as episodes', () => {
    const d = { discId: 'd1', playlists: [pl('00001', 18.5, ['00001']), pl('00002', 29.5, ['00002']), pl('00003', 14, ['00003']), pl('00004', 39, ['00004'])] };
    expect(guessEpisodes({ episodes: 2, runtimeMin: 24 }, [d], 1)!.map((e) => e.playlistId)).toEqual(['00001', '00002']);
  });

  it('orders episodes that share an opening and an ending clip by their own clips', () => {
    const d = { discId: 'd1', playlists: [pl('00001', 24, ['00090', '00001', '00091']), pl('00002', 24, ['00090', '00002', '00091'])] };
    expect(guessEpisodes({ episodes: 2, runtimeMin: 24 }, [d], 1)!.map((e) => e.playlistId)).toEqual(['00001', '00002']);
  });

  it('is null when overlapping clip lists cannot be ordered', () => {
    // 00003 holds only clips the others hold too
    const overlap = { discId: 'd1', playlists: [pl('00001', 24, ['00001', '00002']), pl('00002', 24, ['00003', '00004']), pl('00003', 24, ['00002', '00003'])] };
    expect(guessEpisodes({ episodes: 3, runtimeMin: 24 }, [overlap], 1)).toBeNull();
    // the playlists' own clips run against their playlist order
    const crossed = { discId: 'd1', playlists: [pl('00001', 24, ['00002']), pl('00002', 24, ['00001'])] };
    expect(guessEpisodes({ episodes: 2, runtimeMin: 24 }, [crossed], 1)).toBeNull();
  });
});

describe('guessEpisodes uncertain runtimes (ruling T7g)', () => {
  it('is null when a playlist is neither clearly an episode nor clearly not one', () => {
    const special = { discId: 'd1', playlists: [...disc('d1').playlists, pl('00006', 23, ['00011'])] };
    const finale = { discId: 'd4', playlists: [pl('00001', 24, ['00001']), pl('00002', 24, ['00002']), pl('00003', 32, ['00003'])] };
    expect(guessEpisodes(SEASON, [special, disc('d2'), disc('d3'), finale], 1)).toBeNull();
    const longish = { discId: 'd1', playlists: [pl('00001', 24, ['00001']), pl('00002', 15, ['00002'])] };
    expect(guessEpisodes({ episodes: 1, runtimeMin: 24 }, [longish], 1)).toBeNull();
  });

  it('lets a play-all in the uncertain band pass', () => {
    const d = { discId: 'd1', playlists: [pl('00001', 18.5, ['00001']), pl('00002', 19, ['00002']), pl('00003', 37.5, ['00001', '00002'])] };
    expect(guessEpisodes({ episodes: 2, runtimeMin: 24 }, [d], 1)!.map((e) => e.playlistId)).toEqual(['00001', '00002']);
  });
});

describe('guessEpisodes in a play-all', () => {
  /** A playlist with its play items' lengths in minutes and its chapters' starts in minutes. */
  const parts = (id: string, items: readonly number[], marks: readonly number[] = []): Playlist => ({
    id, durationS: items.reduce((a, n) => a + n, 0) * 60, chapters: marks.length, clips: items.map((_, i) => `${id}-${i}`),
    items: items.map((n) => n * 60), marks: marks.map((n) => n * 60),
  });

  it('lists each episode-length play item of a play-all as an episode, with its place in the playlist', () => {
    const d = { discId: 'd1', playlists: [parts('00003', [24, 24.5, 23.5, 24])] };
    const got = guessEpisodes({ episodes: 4, runtimeMin: 24 }, [d], 1);
    expect(got?.map((e) => [e.number, e.playlistId, e.startS, e.endS, e.runtimeMin])).toEqual([
      [1, '00003', 0, 1440, 24], [2, '00003', 1440, 2910, 25], [3, '00003', 2910, 4320, 24], [4, '00003', 4320, 5760, 24],
    ]);
  });

  it('gives a short item between two episodes to the episode before it', () => {
    const d = { discId: 'd1', playlists: [parts('00001', [0.5, 24, 0.1, 24, 0.1])] };
    const got = guessEpisodes({ episodes: 2, runtimeMin: 24 }, [d], 1);
    expect(got?.map((e) => [e.startS, e.endS])).toEqual([[30, 1476], [1476, 2922]]);
  });

  it('continues across discs, some with a playlist per episode and some with a play-all only', () => {
    const got = guessEpisodes({ episodes: 5, runtimeMin: 24 }, [disc('d1'), { discId: 'd2', playlists: [parts('00001', [24, 24])] }], 1);
    expect(got?.map((e) => `${e.discId}/${e.playlistId}/${e.startS ?? '-'}`)).toEqual(['d1/00001/-', 'd1/00002/-', 'd1/00003/-', 'd2/00001/0', 'd2/00001/1440']);
  });

  it('takes the play-all over a lone episode-length playlist when only that fits the count', () => {
    const d = { discId: 'd1', playlists: [pl('00001', 24, ['x']), parts('00002', [24, 24, 24])] };
    expect(guessEpisodes({ episodes: 3, runtimeMin: 24 }, [d], 1)?.map((e) => e.playlistId)).toEqual(['00002', '00002', '00002']);
  });

  it('keeps a season that adds up by its episode playlists as it was, whatever play-all another disc holds', () => {
    const bonus = { discId: 'd2', playlists: [parts('00001', [24, 24])] };
    const got = guessEpisodes({ episodes: 3, runtimeMin: 24 }, [disc('d1'), bonus], 1);
    expect(got?.map((e) => `${e.discId}/${e.playlistId}`)).toEqual(['d1/00001', 'd1/00002', 'd1/00003']);
  });

  it('leaves a looping menu alone', () => {
    const menu: Playlist = { id: '00000', durationS: 5400, chapters: 1, clips: Array.from({ length: 50 }, () => '00001'), items: Array.from({ length: 50 }, () => 108), marks: [0] };
    expect(guessEpisodes({ episodes: 4, runtimeMin: 24 }, [{ discId: 'd1', playlists: [menu] }], 1)).toBeNull();
  });

  it('is null for a play-all with an item longer than an episode and no chapters to cut it', () => {
    expect(guessEpisodes({ episodes: 4, runtimeMin: 24 }, [{ discId: 'd1', playlists: [parts('00001', [24, 24, 48])] }], 1)).toBeNull();
  });

  it('cuts a single-file play-all at the chapters nearest an even split', () => {
    const marks = [0, 1.5, 12, 22.5, 24.2, 25.7, 36, 46.5, 47.9, 49.4, 60, 70.5];
    const got = guessEpisodes({ episodes: 3, runtimeMin: 24 }, [{ discId: 'd1', playlists: [parts('00001', [72], marks)] }], 1);
    expect(got?.map((e) => [Math.round(e.startS!), Math.round(e.endS!)])).toEqual([[0, 1452], [1452, 2874], [2874, 4320]]);
  });

  it('is null when no chapter lies near an even split', () => {
    const got = guessEpisodes({ episodes: 3, runtimeMin: 24 }, [{ discId: 'd1', playlists: [parts('00001', [72], [0, 10, 30, 40, 60])] }], 1);
    expect(got).toBeNull();
  });

  it('is null for evidence without the parts (cached before they were recorded)', () => {
    expect(guessEpisodes({ episodes: 4, runtimeMin: 24 }, [{ discId: 'd1', playlists: [pl('00003', 96, ['a', 'b', 'c', 'd'])] }], 1)).toBeNull();
  });
});

describe('guessEpisodes with shares', () => {
  const parts = (id: string, items: readonly number[]): Playlist => ({
    id, durationS: items.reduce((a, n) => a + n, 0) * 60, chapters: 0, clips: items.map((_, i) => `${id}-${i}`), items: items.map((n) => n * 60), marks: [],
  });
  const playAll = (discId: string, n: number, share?: { from: number; to: number }): { discId: string; playlists: Playlist[]; share?: { from: number; to: number } } => ({
    discId, playlists: [parts('00001', Array.from({ length: n }, () => 24))], ...(share ? { share } : {}),
  });
  const season = (episodes: number): { episodes: number; runtimeMin: number } => ({ episodes, runtimeMin: 24 });

  it('takes the first part of a shared disc last', () => {
    const got = guessEpisodes(season(12), [playAll('a', 2), playAll('b', 3), playAll('c', 3), playAll('d', 3), playAll('e', 3, { from: 1, to: 1 })], 1);
    expect(got).toHaveLength(12);
    expect(got![11]).toMatchObject({ discId: 'e', startS: 0 });
  });

  it('takes the last parts of a shared disc first', () => {
    const got = guessEpisodes(season(14), [playAll('a', 3, { from: 2, to: 3 }), playAll('b', 3), playAll('c', 3), playAll('d', 3), playAll('e', 3)], 1);
    expect(got).toHaveLength(14);
    expect(got!.slice(0, 2).map((e) => [e.discId, e.startS])).toEqual([['a', 1440], ['a', 2880]]);
  });

  it('is null for a share past the disc\'s episodes', () => {
    expect(guessEpisodes(season(2), [playAll('a', 3, { from: 3, to: 4 })], 1)).toBeNull();
  });

  it('takes one playlist of a disc with a playlist per episode', () => {
    const d = { discId: 'a', share: { from: 2, to: 2 }, playlists: [pl('00001', 24, ['x1']), pl('00002', 24, ['x2']), pl('00003', 24, ['x3'])] };
    expect(guessEpisodes(season(1), [d], 1)?.map((e) => e.playlistId)).toEqual(['00002']);
  });

  it('counts the episodes a disc holds', () => {
    expect(foundEpisodeCount([parts('00001', [24, 24, 24])], 24)).toBe(3);
    expect(foundEpisodeCount([pl('00001', 24, ['x1']), pl('00002', 24, ['x2']), pl('00003', 24, ['x3'])], 24)).toBe(3);
    expect(foundEpisodeCount([pl('00001', 1.5, ['x1'])], 24)).toBeNull();
    // one episode alone beside a play-all of two: the guess may read either, so the larger count stands
    expect(foundEpisodeCount([{ ...pl('00000', 48, ['x1', 'x2']), items: [24 * 60, 24 * 60] }, pl('00001', 24, ['x2'])], 24)).toBe(2);
    // three episodes on their own playlists beside a play-all of two parts: the separate playlists outnumber the parts
    expect(foundEpisodeCount([{ ...pl('00000', 48, ['y1', 'y2']), items: [24 * 60, 24 * 60] }, pl('00001', 24, ['x1']), pl('00002', 24, ['x2']), pl('00003', 24, ['x3'])], 24)).toBe(3);
  });
});
