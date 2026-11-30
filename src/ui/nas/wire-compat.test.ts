// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { TitleDetail } from '@seikou/nas/nas-api';
import { titleDetailFromWire } from './wire-compat';

describe('titleDetailFromWire', () => {
  it('wire-compat fills seasonDetail.seriesId, joinedWith and rereadReason for an old NAS', () => {
    const slot = { number: 1, label: 'Disc 1', copies: [] };
    const old = {
      title: { id: 'anilist:700', kind: 'series' },
      banner: null,
      related: [],
      extras: [slot],
      seriesId: 'anilist:700',
      splitFrom: null,
      seasons: [{ id: 'anilist:700#season', label: 'Willow Gate', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, discs: [slot], episodes: null, extras: [slot] }],
    } as unknown as TitleDetail;
    const filled = titleDetailFromWire(old);
    expect(filled.joinedWith).toBeNull();
    expect(filled.seasons[0]!.seriesId).toBe('anilist:700');
    expect(filled.seasons[0]!.discs[0]!.rereadReason).toBeNull();
    expect(filled.seasons[0]!.extras[0]!.rereadReason).toBeNull();
    expect(filled.extras[0]!.rereadReason).toBeNull();
  });

  it('keeps what a new NAS sends', () => {
    const slot = { number: 1, label: 'Disc 1', copies: [], rereadReason: 'Box spans both parts' };
    const sent = {
      title: { id: 'anilist:700', kind: 'series' },
      banner: null,
      related: [],
      extras: [],
      seriesId: 'anilist:700',
      splitFrom: null,
      joinedWith: { titleName: 'Willow Gate Season 2', key: 'anilist:700~>anilist:702' },
      seasons: [{ id: 'anilist:702#season', label: 'Willow Gate Season 2', number: 1, seasonNumber: 2, part: null, joins: null, prequelId: null, seriesId: 'anilist:702', discs: [slot], episodes: null, extras: [] }],
    } as unknown as TitleDetail;
    const filled = titleDetailFromWire(sent);
    expect(filled.joinedWith).toEqual({ titleName: 'Willow Gate Season 2', key: 'anilist:700~>anilist:702' });
    expect(filled.seasons[0]!.seriesId).toBe('anilist:702');
    expect(filled.seasons[0]!.discs[0]!.rereadReason).toBe('Box spans both parts');
  });
});
