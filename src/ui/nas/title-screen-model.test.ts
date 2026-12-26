// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import { NasHttpError } from './nas-client';
import { episodePreflightDisc, extrasSeason, isGateClosed, preflightDisc, seasonIdsOf, seasonTabs } from './title-screen-model';

const season = (over: Partial<SeasonDetail>): SeasonDetail => ({ id: 's1', label: 'Season 1', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: 'starfall', discs: [], episodes: null, extras: [], editions: [], ...over });

const detail = {
  title: { id: 'starfall', name: 'Starfall Wanderer' },
  seriesId: 'starfall-series',
  seasons: [season({ id: 's1' }), season({ id: 's2' })],
  extras: [{ label: 'Disc 1', playlistId: '00001', copies: [] }],
} as unknown as TitleDetail;

describe('seasonTabs', () => {
  it('gives only the discs when the episodes are not known', () => {
    expect(seasonTabs(season({ episodes: null }))).toEqual(['discs']);
  });
  it('gives episodes first when they are known', () => {
    expect(seasonTabs(season({ episodes: [] }))).toEqual(['episodes', 'discs']);
  });
});

describe('extrasSeason', () => {
  it('holds the title\'s own extras under its own id', () => {
    const s = extrasSeason(detail);
    expect(s.id).toBe(`${detail.title.id}#extras`);
    expect(s.label).toBe('Extras');
    expect(s.discs).toBe(detail.extras);
    expect(s.seriesId).toBe('starfall-series');
    expect(s.episodes).toBeNull();
  });
});

describe('seasonIdsOf', () => {
  it('lists the seasons\' ids, the same array for the same detail', () => {
    expect(seasonIdsOf(detail)).toEqual(['s1', 's2']);
    expect(seasonIdsOf(detail)).toBe(seasonIdsOf(detail));
  });
});

describe('isGateClosed', () => {
  it('is true for a 404 from the NAS only', () => {
    expect(isGateClosed(new NasHttpError(404, 'gone'))).toBe(true);
    expect(isGateClosed(new NasHttpError(500, 'broke'))).toBe(false);
    expect(isGateClosed(new Error('404'))).toBe(false);
  });
});

describe('preflightDisc', () => {
  const ref = { discId: 'a1', root: 'media', folder: 'Starfall Wanderer/Vol 1.ISO', displayName: null };

  it('is named by the owner’s name, else the folder’s last part, and knows an image by its ending', () => {
    expect(preflightDisc(ref)).toEqual({ id: 'a1', name: 'Vol 1.ISO', kind: 'iso', sizeBytes: null });
    expect(preflightDisc({ ...ref, folder: 'Vol 2', displayName: 'Second' })).toMatchObject({ name: 'Second', kind: 'folder' });
  });

  it('is named after the episode for an episode, also when the season lists no copy of its disc', () => {
    const e = { number: 3, name: null, runtimeMin: null, discId: 'a1', playlistId: '00001' };
    const held = season({ discs: [{ number: 1, label: 'Disc 1', copies: [ref], rereadReason: null, episodes: null }] });
    expect(episodePreflightDisc(held, e).name).toBe('Episode 3 · Vol 1.ISO');
    expect(episodePreflightDisc(season({}), e)).toEqual({ id: 'a1', name: 'Episode 3', kind: 'folder', sizeBytes: null });
  });
});
