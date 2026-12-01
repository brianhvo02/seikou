// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { Rereadings, TitleDetail } from '@seikou/nas/nas-api';
import { rereadingsFromWire, titleDetailFromWire } from './wire-compat';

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

  it('wire-compat fills editions and episode ranges', () => {
    const slot = { number: 1, label: 'Disc 1', copies: [], rereadReason: null };
    const old = {
      title: { id: 'anilist:700', kind: 'series' }, banner: null, related: [], extras: [slot], seriesId: 'anilist:700', splitFrom: null, joinedWith: null,
      seasons: [{ id: 'anilist:700#season', label: 'Paper Kite', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: 'anilist:700', discs: [slot], episodes: null, extras: [slot] }],
    } as unknown as TitleDetail;
    const filled = titleDetailFromWire(old);
    expect(filled.seasons[0]!.editions).toEqual([]);
    expect(filled.seasons[0]!.discs[0]!.episodes).toBeNull();
    expect(filled.seasons[0]!.extras[0]!.episodes).toBeNull();
    expect(filled.extras[0]!.episodes).toBeNull();
    // what a new NAS sends stays
    const edition = { key: 'set:A', label: 'Japan · 6 discs', region: 'JP', publisher: null, catalogueNumbers: [], languages: { audio: ['jpn'], subtitles: [] }, discCount: 6, preferred: true, shown: true };
    const sent = { ...old, seasons: [{ ...old.seasons[0]!, discs: [{ ...slot, episodes: { first: 7, last: 12 } }], editions: [edition, { ...edition, key: 'set:B', preferred: false, shown: false }] }] } as unknown as TitleDetail;
    const kept = titleDetailFromWire(sent);
    expect(kept.seasons[0]!.discs[0]!.episodes).toEqual({ first: 7, last: 12 });
    expect(kept.seasons[0]!.editions.map((e) => e.key)).toEqual(['set:A', 'set:B']);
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

describe('rereadingsFromWire', () => {
  it('reads a re-reading without a disc number or suggested season as null, and keeps one that has them', () => {
    const at = { seriesId: 'anilist:702', place: 1, titleId: 'anilist:700', titleName: 'Willow Gate', label: null };
    const base = { folder: 'f', filed: at, target: at, reason: 'plain-season', reasonText: 'r' };
    const raw = {
      automatic: [{ ...base, discId: 'a', automatic: true }],
      suggested: [{ ...base, discId: 'b', automatic: false, disc: 3, target: null, suggestedSeason: 2 }],
    } as unknown as Rereadings;
    const filled = rereadingsFromWire(raw);
    expect(filled.automatic[0]!.disc).toBeNull();
    expect(filled.suggested[0]!.disc).toBe(3);
    expect(filled.automatic[0]!.suggestedSeason).toBeNull();
    expect(filled.suggested[0]!.suggestedSeason).toBe(2);
  });
});
