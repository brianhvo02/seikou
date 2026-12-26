import { describe, expect, it, vi } from 'vitest';
import type { ContinueItem, DiscPlaces, PlaceSettings, PlaybackPlace } from '@seikou/nas/nas-api';
import { carriedSettings, continueCard, continueTarget, needsDiscName, episodePlace, episodeProgress, resumeOffer, startFromBeginning, startOver, UNTITLED_DISC, within } from './resume-model';

const settings: PlaceSettings = {
  audioLanguage: 'jpn', pgLanguage: 'eng', textFiles: [], psr1: 2, psr2: 0x80000001, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 0.8, muted: false,
};
const place = (playlistId: string, over: Partial<PlaybackPlace> = {}): PlaybackPlace => ({
  discKey: 'f.AB', discId: 'd1', playlistId, timeUs: 60_000_000, durationUs: 1_440_000_000, finished: false, mode: 'none', title: null,
  psrs: [], gprs: null, settings, updatedAt: 1000, deviceName: 'iPad', ...over,
});
const disc = (...places: PlaybackPlace[]): DiscPlaces => ({ defaults: places[0]?.settings ?? null, places: Object.fromEntries(places.map((p) => [p.playlistId, p])) });
const PLAYLISTS = [{ id: '00001', durationUs: 1_440_000_000 }, { id: '00002', durationUs: 1_440_000_000 }];

describe('resumeOffer', () => {
  it("offers the requested playlist's own place", () => {
    const offer = resumeOffer(disc(place('00001'), place('00002', { updatedAt: 2000 })), '00001', PLAYLISTS);
    expect(offer).toMatchObject({ kind: 'ask', place: { playlistId: '00001' }, start: { playlistId: '00001', timeUs: 60_000_000 } });
  });

  it("offers the disc's newest unfinished place when no playlist is requested", () => {
    const offer = resumeOffer(disc(place('00001'), place('00002', { updatedAt: 3000, finished: true }), place('00003', { updatedAt: 2000 })), null, null);
    expect(offer).toMatchObject({ kind: 'ask', place: { playlistId: '00003' } });
  });

  it('offers nothing for a finished place, no place or no places at all', () => {
    expect(resumeOffer(disc(place('00001', { finished: true })), '00001', PLAYLISTS)).toEqual({ kind: 'none' });
    expect(resumeOffer(disc(place('00002')), '00001', PLAYLISTS)).toEqual({ kind: 'none' });
    expect(resumeOffer(null, null, PLAYLISTS)).toEqual({ kind: 'none' });
  });

  it('asks nothing for a place before min(30 s, 5% of the playlist): Play starts it over with its settings', () => {
    // 24 min playlist: 30 s is the edge
    expect(resumeOffer(disc(place('00001', { timeUs: 29_999_999 })), '00001', PLAYLISTS)).toEqual({
      kind: 'short', place: expect.objectContaining({ playlistId: '00001' }), start: { playlistId: '00001', timeUs: 0, hdmv: null, playback: { psr1: 2, psr2: 0x80000001, psr3: 1 } },
    });
    expect(resumeOffer(disc(place('00001', { timeUs: 30_000_000 })), '00001', PLAYLISTS)).toMatchObject({ kind: 'ask' });
    // 4 min playlist (by the disc's own length, not the place's): 5% is 12 s
    const short = [{ id: '00001', durationUs: 240_000_000 }];
    expect(resumeOffer(disc(place('00001', { timeUs: 11_999_999 })), '00001', short)).toMatchObject({ kind: 'short' });
    expect(resumeOffer(disc(place('00001', { timeUs: 12_000_000 })), '00001', short)).toMatchObject({ kind: 'ask' });
    // gone from the disc: Play opens the disc as it starts
    expect(resumeOffer(disc(place('00042', { timeUs: 1_000_000 })), '00042', PLAYLISTS)).toMatchObject({ kind: 'short', start: null });
    // no playlist requested: the disc opens as it starts, its menus and all
    expect(resumeOffer(disc(place('00001', { timeUs: 1_000_000 })), null, PLAYLISTS)).toEqual({ kind: 'none' });
    expect(resumeOffer(disc(place('00001'), place('00002', { timeUs: 1_000_000, updatedAt: 2000 })), null, PLAYLISTS)).toMatchObject({ kind: 'ask', place: { playlistId: '00001' } });
  });

  it('says the disc changed when the playlist is gone or the time is past its end', () => {
    expect(resumeOffer(disc(place('00042')), null, PLAYLISTS)).toMatchObject({ kind: 'changed' });
    expect(resumeOffer(disc(place('00001', { timeUs: 2_000_000_000 })), '00001', PLAYLISTS)).toMatchObject({ kind: 'changed' });
  });
});

it("starts over at the place's playlist with its audio, subtitle and angle", () => {
  expect(startOver(place('00002'))).toEqual({ playlistId: '00002', timeUs: 0, hdmv: null, playback: { psr1: 2, psr2: 0x80000001, psr3: 1 } });
});

describe('startFromBeginning', () => {
  it('starts a requested playlist over from 0', () => {
    expect(startFromBeginning(place('00002'), '00002')).toEqual(startOver(place('00002')));
  });

  it('opens the disc as it starts when no playlist was requested', () => {
    expect(startFromBeginning(place('00002'), null)).toBeNull();
  });
});

const item = (over: Partial<ContinueItem> = {}): ContinueItem => ({
  kind: 'resume', discKey: 'f.AB', discId: 'd1', playlistId: '00001', timeUs: 15 * 60_000_000, durationUs: 24 * 60_000_000,
  titleId: 't', titleName: 'Starfall Wanderer', poster: null, seasonId: 's1', seasonNumber: 1, seasonPart: null, episode: 3, kindOfTitle: 'series',
  updatedAt: 1, deviceName: 'iPad', settings: null, ...over,
});

describe('continueCard', () => {
  it('reads "S1 · Episode 3 · 9 min left" with a bar for a series episode', () => {
    expect(continueCard(item(), null)).toEqual({ title: 'Starfall Wanderer', line: 'S1 · Episode 3 · 9 min left', percent: 63 });
  });

  it('shows S3 · Part 2 for a season with parts', () => {
    expect(continueCard(item({ seasonNumber: 3, seasonPart: 2 }), null).line).toBe('S3 · Part 2 · Episode 3 · 9 min left');
  });

  it('reads "Movie · 1 h 31 min left" for a movie', () => {
    const movie = item({ kindOfTitle: 'movie', seasonNumber: null, seasonPart: null, episode: null, timeUs: 29 * 60_000_000, durationUs: 120 * 60_000_000 });
    expect(continueCard(movie, null).line).toBe('Movie · 1 h 31 min left');
    expect(continueCard({ ...movie, durationUs: 125 * 60_000_000, timeUs: 60 * 60_000_000 }, null).line).toBe('Movie · 1 h 05 min left');
  });

  it('reads "Up next · S1 · Episode 4" with no bar', () => {
    expect(continueCard(item({ kind: 'up-next', episode: 4, timeUs: 0 }), null)).toEqual({ title: 'Starfall Wanderer', line: 'Up next · S1 · Episode 4', percent: null });
  });

  it("names a card with no title by its disc, else as an untitled disc", () => {
    const unknown = item({ titleName: null, titleId: null, seasonNumber: null, seasonPart: null, episode: null, kindOfTitle: null });
    expect(continueCard(unknown, 'Vol.1')).toMatchObject({ title: 'Vol.1', line: '9 min left' });
    expect(continueCard(unknown, null).title).toBe(UNTITLED_DISC);
  });
});

describe('carriedSettings', () => {
  const upNext = item({ kind: 'up-next', discId: 'd2', playlistId: '00004', settings: { ...settings, shaderSet: 'Mode A' } });
  it("takes an Up next card's settings for its episode, else the disc's defaults", () => {
    expect(carriedSettings([upNext], 'd2', '00004', null)?.shaderSet).toBe('Mode A');
    expect(carriedSettings([upNext], 'd2', '00005', disc(place('00001')))).toBe(settings);
    expect(carriedSettings(null, 'd2', '00004', null)).toBeNull();
  });
});

it('shows episode progress only for an unfinished place', () => {
  const progress = { d1: { '00001': { timeUs: 6e8, durationUs: 1.2e9, finished: false }, '00002': { timeUs: 1.2e9, durationUs: 1.2e9, finished: true } } };
  expect(episodeProgress(progress, 'd1', '00001')).toBe(50);
  expect(episodeProgress(progress, 'd1', '00002')).toBeNull();
  expect(episodeProgress(progress, 'd2', '00001')).toBeNull();
  expect(episodeProgress(null, 'd1', '00001')).toBeNull();
});

describe('within', () => {
  it('answers the fallback for a request that hangs past the time, or fails', async () => {
    vi.useFakeTimers();
    try {
      const hanging = within(new Promise<string>(() => {}), 3000, 'none');
      await vi.advanceTimersByTimeAsync(2999);
      let settled = false;
      void hanging.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await hanging).toBe('none');
      expect(await within(Promise.reject(new Error('x')), 3000, 'none')).toBe('none');
      expect(await within(Promise.resolve('places'), 3000, 'none')).toBe('places');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an episode that is one part of a play-all', () => {
  // the playlist holds four 24-minute episodes; the second runs from 24:00 to 48:00
  const LONG = [{ id: '00003', durationUs: 5_760_000_000 }];
  const part = { startS: 1440, endS: 2880 };
  const at = (minutes: number, over: Partial<PlaybackPlace> = {}): PlaybackPlace => place('00003', { timeUs: minutes * 60e6, durationUs: 5_760_000_000, ...over });

  it('offers to resume a place inside the part', () => {
    const offer = resumeOffer(disc(at(30)), '00003', LONG, part);
    expect(offer.kind).toBe('ask');
    expect(offer.kind === 'ask' && offer.start.timeUs).toBe(30 * 60e6);
  });

  it('plays from the part\'s start, with the place\'s settings, when the place is before it, past it or only just into it', () => {
    for (const minutes of [10, 60, 24.2]) {
      const offer = resumeOffer(disc(at(minutes)), '00003', LONG, part);
      expect(offer.kind).toBe('short');
      expect(offer.kind === 'short' && offer.start).toMatchObject({ playlistId: '00003', timeUs: 1440e6, playback: { psr1: 2 } });
    }
  });

  it('starts over at the part\'s start', () => {
    expect(startFromBeginning(at(30), '00003', part)).toMatchObject({ playlistId: '00003', timeUs: 1440e6 });
    expect(startOver(at(30))).toMatchObject({ timeUs: 0 });
  });

  it('shows progress through the part alone', () => {
    const progress = (minutes: number, finished = false) => ({ d1: { '00003': { timeUs: minutes * 60e6, durationUs: 5_760_000_000, finished } } });
    expect(episodeProgress(progress(36), 'd1', '00003', part)).toBe(50);
    expect(episodeProgress(progress(10), 'd1', '00003', part)).toBeNull();
    expect(episodeProgress(progress(60), 'd1', '00003', part)).toBeNull();
    expect(episodeProgress(progress(36, true), 'd1', '00003', part)).toBeNull();
    // the same place on a playlist that is one episode counts the whole playlist
    expect(episodeProgress(progress(36), 'd1', '00003')).toBe(38);
  });
});

describe('episodePlace', () => {
  it('gives the disc\'s place for the playlist as the NAS sent it, finished or not, else null', () => {
    const at = { timeUs: 10, durationUs: 20, finished: true };
    const progress = { d1: { '00001': at } };
    expect(episodePlace(progress, 'd1', '00001')).toBe(at);
    expect(episodePlace(progress, 'd1', '00002')).toBeNull();
    expect(episodePlace(progress, 'd2', '00001')).toBeNull();
    expect(episodePlace(null, 'd1', '00001')).toBeNull();
  });
});

describe('a Continue watching card', () => {
  const item: ContinueItem = {
    kind: 'resume', discKey: 'f.AB', discId: 'd1', playlistId: '00001', timeUs: 90_500_000, durationUs: 1_440_000_000,
    titleId: 't1', titleName: 'Lantern Road', poster: null, seasonId: null, seasonNumber: null, seasonPart: null, episode: null,
    kindOfTitle: 'series', updatedAt: 1000, deviceName: 'iPad', settings: null,
  };

  it('resumes a place by its disc key, and starts an Up next episode from its beginning by the disc id', () => {
    expect(continueTarget(item)).toEqual({ discKey: 'f.AB', playlistId: '00001', timeS: 90, resume: true });
    expect(continueTarget({ ...item, kind: 'up-next' })).toEqual({ discKey: 'd.d1', playlistId: '00001', timeS: null, resume: false });
  });

  it('is named after its disc only when the NAS names no title and it is no encode', () => {
    expect(needsDiscName(item)).toBe(false);
    expect(needsDiscName({ ...item, titleName: null })).toBe(true);
    expect(needsDiscName({ ...item, titleName: null, encodeId: 't1-1' })).toBe(false);
  });
});
