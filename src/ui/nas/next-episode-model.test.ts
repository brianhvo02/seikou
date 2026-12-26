// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { ContinueItem, DiscSlot, EpisodeRef, PlaylistProgress, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import { mainAction, playDiscLabel } from './next-episode-model';

const episode = (number: number, over: Partial<EpisodeRef> = {}): EpisodeRef => ({ number, name: null, runtimeMin: 24, discId: 'd1', playlistId: `0000${number}`, ...over });
const disc = (number: number | null, label = `Disc ${number}`): DiscSlot => ({ number, label, copies: [], rereadReason: null, episodes: null });
const season = (over: Partial<SeasonDetail> = {}): SeasonDetail => ({ id: 's1', label: 'Season 1', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: 'starfall', discs: [disc(1)], episodes: [episode(1), episode(2), episode(3)], extras: [], editions: [], ...over });
const second = season({ id: 's2', label: 'Season 2', number: 2, seasonNumber: 2, episodes: [episode(13, { discId: 'd2' }), episode(14, { discId: 'd2' })] });
const detail = (seasons: readonly SeasonDetail[] = [season(), second], kind: 'series' | 'movie' = 'series'): TitleDetail =>
  ({ title: { id: 'starfall', kind, names: { display: 'Starfall Wanderer' } }, seriesId: 'starfall', seasons, related: [], extras: [] }) as unknown as TitleDetail;
const item = (over: Partial<ContinueItem> = {}): ContinueItem =>
  ({ kind: 'resume', titleId: 'starfall', seasonId: 's2', episode: 14, ...over }) as ContinueItem;
const at = (finished: boolean, timeUs = 600_000_000): PlaylistProgress => ({ timeUs, durationUs: 1_440_000_000, finished });
const action = (over: Partial<Parameters<typeof mainAction>[0]> = {}) => mainAction({ detail: detail(), seasonId: 's1', continueItems: null, progress: null, ...over });

describe('playDiscLabel', () => {
  it('names a disc by its number, or as the site names it without one', () => {
    expect(playDiscLabel(disc(2))).toBe('Play disc 2');
    expect(playDiscLabel(disc(null, 'Bonus'))).toBe('Play Bonus');
  });
});

describe('mainAction', () => {
  it('resumes the title\'s Continue episode, even in another season', () => {
    expect(action({ continueItems: [item()] })).toEqual({ kind: 'resume', seasonId: 's2', episode: 14, label: 'Resume episode 14' });
  });

  it('plays the title\'s Up next episode', () => {
    expect(action({ continueItems: [item({ kind: 'up-next' })] })).toEqual({ kind: 'play', seasonId: 's2', episode: 14, label: 'Play episode 14' });
  });

  it('ignores another title\'s Continue item', () => {
    expect(action({ continueItems: [item({ titleId: 'lantern-road' })] })).toEqual({ kind: 'play', seasonId: 's1', episode: 1, label: 'Play episode 1' });
  });

  it('passes over a Continue item with no episode', () => {
    expect(action({ continueItems: [item({ episode: null, seasonId: null })] })).toEqual({ kind: 'play', seasonId: 's1', episode: 1, label: 'Play episode 1' });
  });

  it('finds the title\'s episode behind a newer Continue item with no episode', () => {
    const extra = item({ episode: null, seasonId: null });
    expect(action({ continueItems: [extra, item()] })).toEqual({ kind: 'resume', seasonId: 's2', episode: 14, label: 'Resume episode 14' });
  });

  it('passes over a Continue item from a season the title no longer has', () => {
    expect(action({ continueItems: [item({ seasonId: 'gone' })] })).toEqual({ kind: 'play', seasonId: 's1', episode: 1, label: 'Play episode 1' });
    expect(action({ continueItems: [item({ seasonId: 'gone' }), item()] })).toMatchObject({ kind: 'resume', seasonId: 's2' });
  });

  it('gives null for a series with no seasons', () => {
    expect(action({ detail: detail([]), continueItems: [item()] })).toBeNull();
  });

  it('gives the first disc for a season with an empty episode list', () => {
    expect(action({ detail: detail([season({ episodes: [] })]) })).toEqual({ kind: 'disc', seasonId: 's1', disc: 1, label: 'Play disc 1' });
  });

  it('plays the first episode of the season shown that is not finished', () => {
    const progress = { d1: { '00001': at(true), '00002': at(false) }, d2: { '000013': at(true) } };
    expect(action({ progress })).toEqual({ kind: 'play', seasonId: 's1', episode: 2, label: 'Play episode 2' });
    expect(action({ seasonId: 's2', progress })).toEqual({ kind: 'play', seasonId: 's2', episode: 14, label: 'Play episode 14' });
  });

  it('plays the first episode again once all are finished', () => {
    const progress = { d1: { '00001': at(true), '00002': at(true), '00003': at(true) } };
    expect(action({ progress })).toEqual({ kind: 'play', seasonId: 's1', episode: 1, label: 'Play episode 1' });
  });

  it('counts an episode inside a play-all finished once the place reaches its end, or the playlist is finished', () => {
    const part = (n: number) => episode(n, { playlistId: '00000', startS: (n - 1) * 1440, endS: n * 1440 });
    const playAll = season({ episodes: [part(1), part(2), episode(3)] });
    const shown = (p: PlaylistProgress) => action({ detail: detail([playAll]), progress: { d1: { '00000': p } } });
    expect(shown({ timeUs: 1_439_000_000, durationUs: 2_880_000_000, finished: false })).toMatchObject({ episode: 1 });
    expect(shown({ timeUs: 1_440_000_000, durationUs: 2_880_000_000, finished: false })).toMatchObject({ episode: 2 });
    expect(shown({ timeUs: 600_000_000, durationUs: 2_880_000_000, finished: true })).toMatchObject({ episode: 3 });
  });

  it('plays the first disc of a season whose episodes are not known', () => {
    const unknown = season({ episodes: null, discs: [disc(3), disc(4)] });
    expect(action({ detail: detail([unknown]) })).toEqual({ kind: 'disc', seasonId: 's1', disc: 3, label: 'Play disc 3' });
  });

  it('names a disc with no number by its label', () => {
    const unknown = season({ episodes: null, discs: [disc(null, 'THE_GLASS_ORCHARD'), disc(null, 'LANTERN_ROAD')] });
    expect(action({ detail: detail([unknown]) })).toEqual({ kind: 'disc', seasonId: 's1', disc: 1, label: 'Play THE_GLASS_ORCHARD' });
  });

  it('plays or resumes a film', () => {
    const film = detail([season({ episodes: null })], 'movie');
    expect(action({ detail: film })).toEqual({ kind: 'film', label: 'Play' });
    expect(action({ detail: film, continueItems: [item({ seasonId: null, episode: null })] })).toEqual({ kind: 'film', label: 'Resume' });
    expect(action({ detail: film, continueItems: [item({ kind: 'up-next' })] })).toEqual({ kind: 'film', label: 'Play' });
  });

  it('gives nothing when there is nothing to play', () => {
    expect(action({ seasonId: 'gone' })).toBeNull();
    expect(action({ detail: detail([season({ episodes: null, discs: [] })]) })).toBeNull();
    expect(action({ detail: detail([], 'movie') })).toBeNull();
  });
});
