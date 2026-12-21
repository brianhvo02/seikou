// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { EditionSummary, EpisodeRef, ReleaseSide, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import type { Catalogue, SeasonEdition } from './catalogue';
import { releaseLabel, releasePairs } from './release-pairs';

// "Starfall Wanderer", season 1: a Japanese edition and a US one.

const edition = (key: string, region: string | null, audio: string[], subtitles: string[], preferred = false): EditionSummary => ({
  key, label: key, region, publisher: null, catalogueNumbers: [], languages: { audio, subtitles }, discCount: 1, preferred, shown: preferred,
});
const episodes = (discId: string, count: number, playAll = false): EpisodeRef[] =>
  Array.from({ length: count }, (_, i) => ({
    number: i + 1, name: null, runtimeMin: 24, discId, playlistId: playAll ? '00000' : String(i + 1).padStart(5, '0'),
    ...(playAll ? { startS: i * 1440, endS: (i + 1) * 1440 } : {}),
  }));
const part = (eps: EpisodeRef[] | null, format?: 'dvd'): SeasonEdition => ({
  discs: [...new Set((eps ?? []).map((e) => e.discId))].map((discId) => ({ copies: [{ discId, ...(format ? { format } : {}) }] })) as never,
  episodes: eps,
  extras: [],
});

function catalogue(editions: EditionSummary[], parts: Record<string, SeasonEdition | null>): Pick<Catalogue, 'detail' | 'seasonEdition'> {
  const season = { id: 's1', editions } as unknown as SeasonDetail;
  return {
    detail: (id) => (id === 't1' ? ({ seasons: [season] } as unknown as TitleDetail) : null),
    seasonEdition: (titleId, seasonId, key) => (titleId === 't1' && seasonId === 's1' ? (parts[key] ?? null) : null),
  };
}
const everyLength = (): number => 1440;
const JP = edition('jp', 'JP', ['jpn'], ['jpn'], true);
const US = edition('us', 'US', ['eng', 'jpn'], ['eng']);

describe('releasePairs', () => {
  it('pairs each episode with the same episode of the edition that adds a language, and not the other way when nothing is added', () => {
    const { pairs, refused } = releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', 3)), us: part(episodes('d-us', 3)) }), 't1', everyLength);
    expect(refused).toEqual([]);
    expect(pairs.map((p) => [p.ownEdition, p.otherEdition, p.number, p.own.discId, p.own.playlistId, p.other.discId, p.other.playlistId, p.otherLabel])).toEqual([
      ['jp', 'us', 1, 'd-jp', '00001', 'd-us', '00001', 'USBD'],
      ['jp', 'us', 2, 'd-jp', '00002', 'd-us', '00002', 'USBD'],
      ['jp', 'us', 3, 'd-jp', '00003', 'd-us', '00003', 'USBD'],
      // the US edition lacks Japanese subtitles, which the Japanese one has
      ['us', 'jp', 1, 'd-us', '00001', 'd-jp', '00001', 'JPBD'],
      ['us', 'jp', 2, 'd-us', '00002', 'd-jp', '00002', 'JPBD'],
      ['us', 'jp', 3, 'd-us', '00003', 'd-jp', '00003', 'JPBD'],
    ]);
    expect(pairs[0]).toMatchObject({ titleId: 't1', seasonId: 's1' });
    const plain = edition('us', 'US', ['eng', 'jpn'], ['eng', 'jpn']);
    const one = releasePairs(catalogue([JP, plain], { jp: part(episodes('d-jp', 3)), us: part(episodes('d-us', 3)) }), 't1', everyLength);
    expect(one.pairs.map((p) => p.ownEdition)).toEqual(['jp', 'jp', 'jp']);
  });

  it('keeps the stretch of a play-all on either side', () => {
    const { pairs } = releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', 2, true)), us: part(episodes('d-us', 2)) }), 't1', everyLength);
    expect(pairs[1]!.own).toEqual({ discId: 'd-jp', playlistId: '00000', startS: 1440, endS: 2880 });
    expect(pairs[1]!.other).toEqual({ discId: 'd-us', playlistId: '00002' });
  });

  it('refuses every pair of two editions that list different numbers of episodes', () => {
    const { pairs, refused } = releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', 3)), us: part(episodes('d-us', 2)) }), 't1', everyLength);
    expect(pairs).toEqual([]);
    expect(refused.filter((p) => p.ownEdition === 'jp').map((p) => [p.number, p.code])).toEqual([[1, 'no-match'], [2, 'no-match']]);
  });

  it('refuses the one pair whose lengths are more than five minutes apart, and pairs a length nobody knows', () => {
    const lengths = (side: ReleaseSide): number | null => (side.discId === 'd-us' && side.playlistId === '00002' ? 1440 + 301 : side.playlistId === '00003' ? null : 1440);
    const { pairs, refused } = releasePairs(catalogue([JP, edition('us', 'US', ['eng', 'jpn'], ['eng', 'jpn'])], { jp: part(episodes('d-jp', 3)), us: part(episodes('d-us', 3)) }), 't1', lengths);
    expect(pairs.map((p) => p.number)).toEqual([1, 3]);
    expect(refused.map((p) => [p.number, p.code])).toEqual([[2, 'no-match']]);
    const close = releasePairs(catalogue([JP, edition('us', 'US', ['eng', 'jpn'], ['eng', 'jpn'])], { jp: part(episodes('d-jp', 3)), us: part(episodes('d-us', 3)) }), 't1', (s) => (s.discId === 'd-us' ? 1740 : 1440));
    expect(close.refused).toEqual([]);
  });

  it('pairs nothing for an edition whose episodes cannot be told, a season of one edition, or an unknown title', () => {
    expect(releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', 3)), us: part(null) }), 't1', everyLength)).toEqual({ pairs: [], refused: [] });
    expect(releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', 3)), us: null }), 't1', everyLength)).toEqual({ pairs: [], refused: [] });
    expect(releasePairs(catalogue([], { jp: part(episodes('d-jp', 3)) }), 't1', everyLength)).toEqual({ pairs: [], refused: [] });
    expect(releasePairs(catalogue([JP, US], {}), 'nope', everyLength)).toEqual({ pairs: [], refused: [] });
  });

  it('borrows from the preferred edition when two add a language, else from the lower key', () => {
    const fr = edition('fr', 'FR', ['fra', 'jpn'], ['fra']);
    const parts = { jp: part(episodes('d-jp', 1)), us: part(episodes('d-us', 1)), fr: part(episodes('d-fr', 1)) };
    const plainJp = edition('jp', 'JP', ['jpn'], ['jpn']);
    expect(releasePairs(catalogue([plainJp, { ...US, preferred: true }, fr], parts), 't1', everyLength).pairs.find((p) => p.ownEdition === 'jp')!.otherEdition).toBe('us');
    expect(releasePairs(catalogue([plainJp, US, { ...fr, preferred: true }], parts), 't1', everyLength).pairs.find((p) => p.ownEdition === 'jp')!.otherEdition).toBe('fr');
    expect(releasePairs(catalogue([plainJp, US, fr], parts), 't1', everyLength).pairs.find((p) => p.ownEdition === 'jp')!.otherEdition).toBe('fr');
  });
});

describe('releaseLabel', () => {
  it('is the country and the medium, or the edition label squeezed when there is no country', () => {
    expect(releaseLabel({ region: 'US', label: 'us' }, 'bd')).toBe('USBD');
    expect(releaseLabel({ region: 'JP', label: 'jp' }, 'dvd')).toBe('JPDVD');
    expect(releaseLabel({ region: 'US', label: 'us' }, 'uhd')).toBe('USUHD');
    expect(releaseLabel({ region: null, label: 'Collector box' }, 'bd')).toBe('COLLECTORBOX');
  });

  it('names an edition whose every disc has an HDR picture a UHD', () => {
    const hdr = (p: SeasonEdition, dynamicRange: string | null): SeasonEdition => ({ ...p, discs: p.discs.map((d) => ({ ...d, copies: d.copies.map((c) => ({ ...c, dynamicRange })) })) as never });
    const labels = (us: SeasonEdition): string[] => [...new Set(releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', us.episodes!.length)), us }), 't1', everyLength).pairs.filter((p) => p.ownEdition === 'jp').map((p) => p.otherLabel))];
    expect(labels(hdr(part(episodes('d-us', 1)), 'hdr10'))).toEqual(['USUHD']);
    expect(labels(hdr(part(episodes('d-us', 1)), null))).toEqual(['USBD']);
    const mixed = hdr(part([...episodes('d-us', 1), { ...episodes('d-us2', 1)[0]!, number: 2 }]), 'hdr10');
    expect(labels({ ...mixed, discs: [mixed.discs[0]!, { ...mixed.discs[1]!, copies: mixed.discs[1]!.copies.map((c) => ({ ...c, dynamicRange: null })) }] })).toEqual(['USBD']);
  });

  it('pairs nothing with an edition that holds a disc that is not a Blu-ray', () => {
    const found = releasePairs(catalogue([JP, US], { jp: part(episodes('d-jp', 1)), us: part(episodes('d-us', 1), 'dvd') }), 't1', everyLength);
    expect(found).toEqual({ pairs: [], refused: [] });
  });
});
