// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import type { ContinueItem, EncodeShow, EncodeShowSummary } from '@seikou/nas/nas-api';
import {
  continueRoute, encodesEmptyState, episodeCountLabel, episodeMark, findEncodeShow, indexingRetryMs, nextEpisode, ownerNotices, searchShows, showContaining, showGroups, untilIndexed,
} from './encodes-model';
import { NasHttpError } from './nas-client';

const al = (anilistId: number) => ({ source: 'anilist' as const, anilistId });

const SHOW: EncodeShow = {
  id: '100', name: 'Starfall Wanderer', poster: null,
  seasons: [
    { title: { source: 'anilist' as const, anilistId: 100 }, anilistId: 100, name: 'Starfall Wanderer', kind: 'season', number: 1, label: null, episodes: [{ episode: 1, id: '100-1', title: 'The Long Night', durationMs: 1_440_000 }, { episode: 2, id: '100-2', title: null, durationMs: 1_420_000 }] },
    { title: { source: 'anilist' as const, anilistId: 103 }, anilistId: 103, name: 'Starfall Wanderer: Ember Road', kind: 'film', number: null, label: null, episodes: [{ episode: 1, id: '103-1', title: null, durationMs: 6_000_000 }] },
    { title: { source: 'anilist' as const, anilistId: 104 }, anilistId: 104, name: 'Starfall Wanderer Picture Drama', kind: 'other', number: null, label: null, episodes: [{ episode: 1, id: '104-1', title: null, durationMs: 300_000 }] },
    { title: { source: 'anilist' as const, anilistId: 101 }, anilistId: 101, name: 'Starfall Wanderer Season 2', kind: 'season', number: 2, label: null, episodes: [{ episode: 1, id: '101-1', title: null, durationMs: 1_440_000 }] },
  ],
};

/** A made-up TMDB series with two seasons, and a film beside it. */
const TV: EncodeShow = {
  id: 'tv990101', name: 'Harbor Lights', poster: null,
  seasons: [
    { title: { source: 'tmdb-tv' as const, tmdbId: 990101, season: 1 }, anilistId: null, name: 'Harbor Lights', kind: 'season', number: 1, label: null, episodes: [{ episode: 1, id: 'tv990101s1-1', title: null, durationMs: 1 }, { episode: 2, id: 'tv990101s1-2', title: null, durationMs: 1 }] },
    { title: { source: 'tmdb-tv' as const, tmdbId: 990101, season: 2 }, anilistId: null, name: 'Harbor Lights', kind: 'season', number: 2, label: null, episodes: [{ episode: 1, id: 'tv990101s2-1', title: null, durationMs: 1 }] },
  ],
};

describe('the encodes empty states', () => {
  it('asks an owner without ENCODES_DIR to set ENCODES_MOUNT, with the help link', () => {
    const e = encodesEmptyState({ configured: false, count: 0 }, true, 0);
    expect(e).toMatchObject({ kind: 'unconfigured', help: '/help/nas#encodes' });
    expect(e?.text).toBe('Set ENCODES_MOUNT on the NAS to hold encodes');
  });

  it('tells an owner with the folder and nothing in it to encode an episode', () => {
    expect(encodesEmptyState({ configured: true, count: 0 }, true, 0)).toMatchObject({ kind: 'owner-none', text: 'Encode an episode in Seikou encoder to add it here.' });
  });

  it('tells everyone else the library is empty, configured or not', () => {
    for (const configured of [true, false]) {
      expect(encodesEmptyState({ configured, count: 0 }, false, 0)).toEqual({
        kind: 'guest', title: 'The library is currently empty.', text: 'Encoded episodes appear here once the owner adds them.',
      });
    }
  });

  it('has no empty state once a show is listed', () => {
    expect(encodesEmptyState({ configured: true, count: 3 }, true, 1)).toBeNull();
    expect(encodesEmptyState({ configured: true, count: 3 }, false, 1)).toBeNull();
  });
});

describe('the owner notices', () => {
  it('names a missing or empty folder and a scan error, for owners only', () => {
    const status = { configured: true, count: 2, rootMissing: true, scanError: 'EACCES: permission denied' };
    expect(ownerNotices(status, true)).toEqual(["The encodes folder isn't there. Check that the drive is mounted.", 'EACCES: permission denied']);
    expect(ownerNotices({ configured: true, count: 2, rootEmpty: true }, true)).toEqual(['The encodes folder is empty, but the library still lists earlier episodes.']);
    expect(ownerNotices(status, false)).toEqual([]);
    expect(ownerNotices(null, true)).toEqual([]);
  });
});

describe('indexing', () => {
  it('retries a 503 indexing after its Retry-After, and nothing else', () => {
    expect(indexingRetryMs(new NasHttpError(503, 'indexing', { retryAfter: 3 }))).toBe(3000);
    expect(indexingRetryMs(new NasHttpError(503, 'indexing'))).toBe(5000);
    expect(indexingRetryMs(new NasHttpError(503, 'busy', { retryAfter: 3 }))).toBeNull();
    expect(indexingRetryMs(new NasHttpError(404, null))).toBeNull();
    expect(indexingRetryMs(new Error('x'))).toBeNull();
  });

  it('waits at most 60 s, whatever Retry-After says', () => {
    expect(indexingRetryMs(new NasHttpError(503, 'indexing', { retryAfter: 3600 }))).toBe(60_000);
  });

  it('waits at least 1 s, even for a Retry-After of 0', () => {
    expect(indexingRetryMs(new NasHttpError(503, 'indexing', { retryAfter: 0 }))).toBe(1000);
  });

  it('untilIndexed asks again after each indexing answer, and stops when cancelled', async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const ask = vi.fn(async () => {
        n++;
        if (n < 3) throw new NasHttpError(503, 'indexing', { retryAfter: 2 });
        return 'done';
      });
      const waiting = vi.fn();
      const run = untilIndexed(ask, waiting);
      await vi.advanceTimersByTimeAsync(0);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(waiting).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(ask).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2000);
      await expect(run.result).resolves.toBe('done');
      // another error ends it at once
      const failing = untilIndexed(async () => {
        throw new NasHttpError(404, null);
      });
      await expect(failing.result).rejects.toThrow('404');
      // cancelled while waiting: nothing more is asked
      const again = vi.fn(async () => {
        throw new NasHttpError(503, 'indexing', { retryAfter: 1 });
      });
      const stopped = untilIndexed(again);
      await vi.advanceTimersByTimeAsync(0);
      stopped.cancel();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(again).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the show grid', () => {
  const shows: EncodeShowSummary[] = [
    { id: '100', name: 'Starfall Wanderer', poster: null, episodeCount: 12, anilistIds: [100], titles: ['100'] },
    { id: '200', name: 'Lantern Tide', poster: 'p', episodeCount: 1, anilistIds: [200], titles: ['200'] },
  ];
  it('counts episodes', () => {
    expect(episodeCountLabel(1)).toBe('1 episode');
    expect(episodeCountLabel(12)).toBe('12 episodes');
  });
  it('filters by name, keeping the order', () => {
    expect(searchShows(shows, '').map((s) => s.id)).toEqual(['100', '200']);
    expect(searchShows(shows, '  lantern ').map((s) => s.id)).toEqual(['200']);
    expect(searchShows(shows, 'zzz')).toEqual([]);
  });
});

describe('continue watching cards', () => {
  const card = (over: Partial<ContinueItem>): ContinueItem => ({
    kind: 'resume', discKey: '', discId: '', playlistId: 'mkv', encodeId: '100-2', timeUs: 754_900_000, durationUs: 1_420_000_000,
    titleId: '100', titleName: 'Starfall Wanderer', poster: null, seasonId: null, seasonNumber: 1, seasonPart: null, episode: 2, kindOfTitle: 'series',
    updatedAt: 1, deviceName: 'Mac', settings: null, ...over,
  });
  it('resumes a place and starts an Up next episode from its beginning', () => {
    expect(continueRoute(card({}))).toEqual({ kind: 'encodePlay', encodeId: '100-2', timeS: 754, resume: true });
    expect(continueRoute(card({ kind: 'up-next', encodeId: '100-3', timeUs: 0 }))).toEqual({ kind: 'encodePlay', encodeId: '100-3', timeS: null, resume: false });
  });
  it('opens nothing for a card without an encode', () => {
    expect(continueRoute(card({ encodeId: undefined }))).toBeNull();
  });
});

describe('the show screen', () => {
  it('lists seasons in the order given, then films, then the others', () => {
    const groups = showGroups(SHOW);
    expect(groups.map((g) => g.heading)).toEqual(['Season 1', 'Season 2', 'Starfall Wanderer: Ember Road', 'Starfall Wanderer Picture Drama']);
    expect(groups.map((g) => g.kind)).toEqual(['season', 'season', 'film', 'other']);
    // a season's own name shows under its heading when it isn't the show's
    expect(groups[0]!.sub).toBeNull();
    expect(groups[1]!.sub).toBe('Starfall Wanderer Season 2');
    expect(groups[2]!.sub).toBe('Film');
  });

  it('heads a season by the label the disc library shows, not its place', () => {
    const [one, two] = SHOW.seasons.filter((s) => s.kind === 'season');
    const shifted: EncodeShow = {
      ...SHOW, seasons: [{ ...one!, label: { season: 2, part: 1 } }, { ...two!, label: { season: 2, part: 2 } }, ...SHOW.seasons.filter((s) => s.kind !== 'season')],
    };
    expect(showGroups(shifted).slice(0, 2).map((g) => [g.season.number, g.heading])).toEqual([[1, 'Season 2 · Part 1'], [2, 'Season 2 · Part 2']]);
    // with no label, the place
    expect(showGroups({ ...SHOW, seasons: SHOW.seasons.map((s) => ({ ...s, label: null })) }).slice(0, 2).map((g) => g.heading)).toEqual(['Season 1', 'Season 2']);
  });

  it("keys a show's groups by their title, so rows of titles without an AniList id stay apart", () => {
    expect(showGroups(SHOW).map((g) => g.key)).toEqual(['100', '101', '103', '104']);
    const groups = showGroups(TV);
    expect(groups.map((g) => g.key)).toEqual(['tv990101s1', 'tv990101s2']);
    expect(groups.map((g) => g.heading)).toEqual(['Season 1', 'Season 2']);
    // a NAS from before the row titles: the AniList id
    const old = { ...SHOW, seasons: SHOW.seasons.map(({ title: _t, ...s }) => s) } as unknown as EncodeShow;
    expect(showGroups(old).map((g) => g.key)).toEqual(['100', '101', '103', '104']);
  });

  it('does not repeat a season named "Season N" under its heading', () => {
    const show: EncodeShow = { ...SHOW, seasons: [{ ...SHOW.seasons[3]!, name: 'Season 2' }] };
    expect(showGroups(show)[0]).toMatchObject({ heading: 'Season 2', sub: null });
  });

  it('names a season without a number by its entry', () => {
    const show: EncodeShow = { ...SHOW, seasons: [{ ...SHOW.seasons[0]!, number: null, name: 'Starfall Wanderer Zero' }] };
    expect(showGroups(show)[0]).toMatchObject({ heading: 'Starfall Wanderer Zero', sub: null });
  });

  it('marks progress: a bar and a resume time while unfinished, watched once finished', () => {
    const progress = {
      '100-1': { mkv: { timeUs: 720_000_000, durationUs: 1_440_000_000, finished: false } },
      '100-2': { mkv: { timeUs: 1_420_000_000, durationUs: 1_420_000_000, finished: true } },
      '101-1': { mkv: { timeUs: 10_000_000, durationUs: 1_440_000_000, finished: false } },
    };
    expect(episodeMark(progress, '100-1')).toEqual({ percent: 50, finished: false, resumeUs: 720_000_000 });
    expect(episodeMark(progress, '100-2')).toEqual({ percent: null, finished: true, resumeUs: null });
    // a place near the start shows its bar but offers no resume (isShortPlace)
    expect(episodeMark(progress, '101-1')).toEqual({ percent: 1, finished: false, resumeUs: null });
    expect(episodeMark(progress, '103-1')).toBeNull();
    expect(episodeMark(null, '100-1')).toBeNull();
  });
});

describe('a show whose id changed', () => {
  const other: EncodeShow = { id: '300', name: 'Lantern Tide', poster: null, seasons: [{ title: { source: 'anilist' as const, anilistId: 300 }, anilistId: 300, name: 'Lantern Tide', kind: 'season', number: 1, label: null, episodes: [{ episode: 1, id: '300-1', title: null, durationMs: 1 }] }] };
  it('is found again by an AniList id among its seasons', () => {
    expect(showContaining([other, SHOW], { anilistId: 101 })).toBe('100');
  });
  it('is found again by an episode', () => {
    expect(showContaining([other, SHOW], { encodeId: '103-1' })).toBe('100');
  });
  it('is found again by a title of any source', () => {
    expect(showContaining([SHOW, TV], { title: { source: 'tmdb-tv', tmdbId: 990101, season: 2 } })).toBe('tv990101');
    expect(showContaining([SHOW, TV], { title: { source: 'anilist', anilistId: 101 } })).toBe('100');
    expect(showContaining([SHOW, TV], { title: { source: 'tmdb-tv', tmdbId: 990101, season: 3 } })).toBeNull();
  });

  it('is not found when no show holds it', () => {
    expect(showContaining([other, SHOW], { anilistId: 999 })).toBeNull();
    expect(showContaining([], { anilistId: 100 })).toBeNull();
  });
});

describe('the next episode', () => {
  it('is the next number in the season, then the first episode of the next season, never a film', () => {
    expect(nextEpisode(SHOW, '100-1')?.id).toBe('100-2');
    expect(nextEpisode(SHOW, '100-2')?.id).toBe('101-1');
  });

  it("is none at the show's last episode, after a film or an other entry's last", () => {
    expect(nextEpisode(SHOW, '101-1')).toBeNull();
    expect(nextEpisode(SHOW, '103-1')).toBeNull();
    expect(nextEpisode(SHOW, '104-1')).toBeNull();
    expect(nextEpisode(SHOW, '999-1')).toBeNull();
  });

  it('goes on within an other row, as the NAS\'s Up next does', () => {
    const ova = { title: { source: 'anilist' as const, anilistId: 105 }, anilistId: 105, name: 'Starfall Wanderer OVA', kind: 'other' as const, number: null, label: null, episodes: [{ episode: 1, id: '105-1', title: null, durationMs: 1 }, { episode: 2, id: '105-2', title: null, durationMs: 1 }] };
    const show: EncodeShow = { ...SHOW, seasons: [...SHOW.seasons, ova] };
    expect(nextEpisode(show, '105-1')?.id).toBe('105-2');
    expect(nextEpisode(show, '105-2')).toBeNull();
  });

  it('goes by episode number, past a missing one', () => {
    const s1 = SHOW.seasons[0]!;
    const show: EncodeShow = { ...SHOW, seasons: [{ ...s1, episodes: [s1.episodes[1]!, { episode: 4, id: '100-4', title: null, durationMs: 1 }, s1.episodes[0]!] }] };
    expect(nextEpisode(show, '100-1')?.id).toBe('100-2');
    expect(nextEpisode(show, '100-2')?.id).toBe('100-4');
    expect(nextEpisode(show, '100-4')).toBeNull();
  });

  it('goes on from a TMDB season to the next season', () => {
    expect(nextEpisode(TV, 'tv990101s1-1')?.id).toBe('tv990101s1-2');
    expect(nextEpisode(TV, 'tv990101s1-2')?.id).toBe('tv990101s2-1');
    expect(nextEpisode(TV, 'tv990101s2-1')).toBeNull();
  });

  it("finds the show holding an encode of any title from the list's title parts, fetching only that show", async () => {
    const asked: string[] = [];
    const nas = {
      encodeShow: async (id: string) => {
        asked.push(id);
        return id === '100' ? SHOW : id === 'tv990101' ? TV : null;
      },
      encodeShows: async () => ({
        shows: [
          { id: 'tv990101', name: 'Harbor Lights', poster: null, episodeCount: 3, anilistIds: [], titles: ['tv990101s1', 'tv990101s2'] },
          { id: '100', name: 'Starfall Wanderer', poster: null, episodeCount: 5, anilistIds: [100, 103, 104, 101], titles: ['100', '103', '104', '101'] },
        ],
      }),
    };
    expect((await findEncodeShow(nas, { source: 'tmdb-tv', tmdbId: 990101, season: 2 }))?.id).toBe('tv990101');
    expect(asked).toEqual(['tv990101']);
    asked.length = 0;
    expect((await findEncodeShow(nas, { source: 'anilist', anilistId: 101 }))?.id).toBe('100');
    expect(asked).toEqual(['100']);
    asked.length = 0;
    expect(await findEncodeShow(nas, { source: 'tmdb-movie', tmdbId: 990102 })).toBeNull();
    expect(asked).toEqual([]);
  });

  it("finds the show holding an episode from the list's AniList ids, fetching only that show", async () => {
    const other: EncodeShow = { id: '300', name: 'Lantern Tide', poster: null, seasons: [] };
    const asked: string[] = [];
    let listed = [
      { id: '300', name: 'Lantern Tide', poster: null, episodeCount: 1, anilistIds: [300], titles: ['300'] },
      { id: '100', name: 'Starfall Wanderer', poster: null, episodeCount: 5, anilistIds: [100, 103, 104, 101], titles: ['100', '103', '104', '101'] },
    ];
    const nas = {
      encodeShow: async (id: string) => {
        asked.push(id);
        return id === '100' ? SHOW : id === '300' ? other : null;
      },
      encodeShows: async () => ({ shows: listed }),
    };
    expect((await findEncodeShow(nas, al(101)))?.id).toBe('100');
    expect(asked).toEqual(['100']);
    asked.length = 0;
    expect((await findEncodeShow(nas, al(100)))?.id).toBe('100');
    expect(asked).toEqual(['100']);
    asked.length = 0;
    expect(await findEncodeShow(nas, al(999))).toBeNull();
    expect(asked).toEqual([]);

    // a NAS from before the title parts: AniList ids alone
    listed = listed.map(({ titles: _titles, ...s }) => s) as typeof listed;
    asked.length = 0;
    expect((await findEncodeShow(nas, al(101)))?.id).toBe('100');
    expect(asked).toEqual(['100']);

    // a NAS from before the ids: the show rooted at the entry, else each show in turn
    listed = listed.map(({ anilistIds: _ids, ...s }) => s) as typeof listed;
    asked.length = 0;
    expect((await findEncodeShow(nas, al(100)))?.id).toBe('100');
    expect(asked).toEqual(['100']);
    asked.length = 0;
    expect((await findEncodeShow(nas, al(101)))?.id).toBe('100');
    expect(asked).toEqual(['101', '300', '100']);
    asked.length = 0;
    expect(await findEncodeShow(nas, al(999))).toBeNull();
    expect(asked).toEqual(['999', '300', '100']);
  });
});
