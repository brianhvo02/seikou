import { describe, expect, it } from 'vitest';
import type { EditionSummary, OwnerChoice, OwnTitle, SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { OfferFilters } from '@seikou/nas/offers';
import { anilistSeries, artIdOf, withEditionFilters } from './catalogue';
import type { Catalogue, FolderCover } from './catalogue';
import { build, entry, ev, id, LR1, LR2, LR_ONE, LR_PARTS, LR_SPLIT, LR_TWO, lrByVolume, lrListed, lrVols, owner, pl } from './catalogue-fixtures';
import type { Playlist } from './catalogue-fixtures';
import type { DiscDbHit } from './discdb';
import type { DiscEvidence } from './disc-evidence';
import type { DiscMatch } from './match';
import type { MusicArtist, MusicRelease } from './music-sources';
import type { OwnerSnapshot } from './owner-store';
import type { TmdbSeasonIndex } from './season-labels';
import { joinKey, joinLinks, joinedLinks } from './series-join';
import { linkKey, linkSignals, splitLinks } from './series-split';
import type { Entry } from './sources';

// Every title and path here is made up (ruling R4).


/** Three 24-minute episodes and a play-all. */
const THREE_EPISODES = [pl('00001', 24, ['00001']), pl('00002', 24, ['00002']), pl('00003', 24, ['00003']), pl('00004', 72, ['00001', '00002', '00003'])];



const filed = (path: string, entryId: string, season: number | null, disc: number | null, bonus = false): DiscMatch =>
  ({ discId: id(path), status: 'filed', entryId, season, disc, bonus, via: ['folder'] });



// An AniList chain whose ids don't follow its start dates: 300 (2019) → 120 (2021) → 450 (2023), and a film after 120.
const S1 = entry('anilist:300', { english: 'Ember Blade', native: '火斬りの剣' }, {
  year: 2019, episodes: 3, runtimeMin: 24, poster: { small: 'https://img.example/s/300.jpg', large: 'https://img.example/l/300.jpg' }, banner: 'https://img.example/b/300.jpg',
  relations: [{ type: 'SEQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }],
});
const S2 = entry('anilist:120', { english: 'Ember Blade Season 2', romaji: 'Hinokiri no Ken 2' }, {
  year: 2021,
  relations: [
    { type: 'PREQUEL', id: 'anilist:300', format: 'TV', startDate: 20190405 },
    { type: 'SEQUEL', id: 'anilist:450', format: 'TV', startDate: 20230701 },
    { type: 'SEQUEL', id: 'anilist:500', format: 'MOVIE', startDate: 20220101 },
  ],
});
const S3 = entry('anilist:450', { romaji: 'Hinokiri no Ken: Kanketsu-hen' }, { year: 2023, relations: [{ type: 'PREQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }] });
const FILM = entry('anilist:500', { english: 'Ember Blade: Ashfall' }, { kind: 'movie', format: 'MOVIE', year: 2022, relations: [{ type: 'PREQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }] });
const HARBOR = entry('tmdb-tv:7', { english: 'Harbor Line' }, { seasons: [1, 2, 3, 4, 5].map((n) => ({ number: n, episodes: 3, runtimeMin: 24 })) });

describe('buildCatalogue', () => {
  const chain = () => build({
    entries: [S3, FILM, S1, S2],
    evidence: [ev('media5/Ember Blade/S1D1'), ev('media5/Ember Blade/S2D1'), ev('media5/Ember Blade/S3D1'), ev('media5/Ember Blade/Ashfall')],
    matches: [
      filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1),
      filed('media5/Ember Blade/S2D1', 'anilist:120', 2, 1),
      filed('media5/Ember Blade/S3D1', 'anilist:450', 3, 1),
      filed('media5/Ember Blade/Ashfall', 'anilist:500', null, null),
    ],
  });

  it('makes one series of an AniList SEQUEL chain, seasons ordered by start date and labelled by their names', () => {
    const cat = chain();
    const series = cat.titles.filter((t) => t.kind === 'series');
    expect(series.map((t) => t.id)).toEqual(['anilist:300']);
    expect(series[0]).toMatchObject({ seasons: 3, discs: 3, own: false, year: 2019, names: { english: 'Ember Blade', native: '火斬りの剣', display: null } });
    const detail = cat.detail('anilist:300')!;
    expect(detail.seasons.map((s) => [s.number, s.label, s.discs[0]!.copies[0]!.discId])).toEqual([
      [1, 'Ember Blade', id('media5/Ember Blade/S1D1')],
      [2, 'Ember Blade Season 2', id('media5/Ember Blade/S2D1')],
      [3, 'Hinokiri no Ken: Kanketsu-hen', id('media5/Ember Blade/S3D1')],
    ]);
    expect(detail.seasons[0]!.discs[0]).toEqual({
      number: 1, label: 'Disc 1', copies: [{ discId: id('media5/Ember Blade/S1D1'), root: 'media5', folder: 'Ember Blade/S1D1', displayName: null, dynamicRange: null }],
      rereadReason: null, episodes: null,
    });
  });

  it('gives each disc its dynamic range and a title the best of its discs', () => {
    const cat = build({
      entries: [S3, FILM, S1, S2],
      evidence: [
        // copies of one disc share its content fingerprint
        ev('media5/Ember Blade/S1D1 UHD', { fingerprint: 'FPE1', dynamicRange: 'hdr10' }),
        ev('media5/Ember Blade/S1D1 BD', { fingerprint: 'FPE1' }),
        ev('media5/Ember Blade/S2D1', { dynamicRange: 'hdr10plus' }),
        ev('media5/Ember Blade/S3 Extras', { dynamicRange: 'dv' }),
        ev('media5/Ashfall/BD'),
      ],
      matches: [
        filed('media5/Ember Blade/S1D1 UHD', 'anilist:300', 1, 1),
        filed('media5/Ember Blade/S1D1 BD', 'anilist:300', 1, 1),
        filed('media5/Ember Blade/S2D1', 'anilist:120', 2, 1),
        filed('media5/Ember Blade/S3 Extras', 'anilist:450', 3, null, true),
        filed('media5/Ashfall/BD', 'anilist:500', null, null),
      ],
    });
    const copies = cat.detail('anilist:300')!.seasons[0]!.discs[0]!.copies;
    expect(Object.fromEntries(copies.map((c) => [c.folder, c.dynamicRange]))).toEqual({ 'Ember Blade/S1D1 UHD': 'hdr10', 'Ember Blade/S1D1 BD': null });
    // an extra counts toward the title
    expect(cat.titles.find((t) => t.id === 'anilist:300')?.dynamicRange).toBe('dv');
    expect(cat.titles.find((t) => t.id === 'anilist:500')?.dynamicRange).toBeNull();
    // a related title the library holds through its own discs, and an entry's summary with none
    expect(cat.detail('anilist:300')!.related.find((t) => t.id === 'anilist:500')?.dynamicRange ?? null).toBeNull();
  });

  describe('languages', () => {
    const v = 'media5/Ember Blade';
    const languagesCat = (extra: Partial<DiscEvidence>) =>
      build({
        entries: [S3, FILM, S1, S2],
        evidence: [
          ev(`${v}/S1D1`, { languages: { audio: ['jpn'], subtitles: ['jpn'] } }),
          ev(`${v}/S1D2`, { languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] } }),
          ev(`${v}/S1 Extras`, extra),
        ],
        matches: [filed(`${v}/S1D1`, 'anilist:300', 1, 1), filed(`${v}/S1D2`, 'anilist:300', 1, 2), filed(`${v}/S1 Extras`, 'anilist:300', 1, null, true)],
      });

    it('gives each disc its languages and a title their union', () => {
      const cat = languagesCat({});
      const discs = cat.detail('anilist:300')!.seasons[0]!.discs;
      expect(discs.map((d) => d.copies[0]!.languages)).toEqual([
        { audio: ['jpn'], subtitles: ['jpn'] },
        { audio: ['jpn', 'eng'], subtitles: ['eng'] },
      ]);
      expect(cat.titles.find((t) => t.id === 'anilist:300')?.languages).toEqual({ audio: ['jpn', 'eng'], subtitles: ['jpn', 'eng'] });
    });

    it("gives a title each language once, whichever ISO 639-2 form its discs use", () => {
      const cat = build({
        entries: [S3, FILM, S1, S2],
        evidence: [
          ev(`${v}/S1D1`, { languages: { audio: ['jpn', 'fre'], subtitles: ['ger', 'chi'] } }),
          ev(`${v}/S1D2`, { languages: { audio: ['jpn', 'fra'], subtitles: ['deu', 'ZHO'] } }),
        ],
        matches: [filed(`${v}/S1D1`, 'anilist:300', 1, 1), filed(`${v}/S1D2`, 'anilist:300', 1, 2)],
      });
      expect(cat.titles.find((t) => t.id === 'anilist:300')?.languages).toEqual({ audio: ['jpn', 'fra'], subtitles: ['deu', 'zho'] });
      // a disc keeps its own codes: the app folds what it shows of them
      expect(cat.detail('anilist:300')!.seasons[0]!.discs[0]!.copies[0]!.languages).toEqual({ audio: ['jpn', 'fre'], subtitles: ['ger', 'chi'] });
    });

    it("leaves extras out of a title's languages", () => {
      const cat = languagesCat({ languages: { audio: ['fra'], subtitles: ['fra'] } });
      expect(cat.titles.find((t) => t.id === 'anilist:300')?.languages).toEqual({ audio: ['jpn', 'eng'], subtitles: ['jpn', 'eng'] });
    });

    it('gives a title no languages when none of its discs is known', () => {
      const cat = build({ entries: [S3, FILM, S1, S2], evidence: [ev('media5/Ashfall/BD')], matches: [filed('media5/Ashfall/BD', 'anilist:500', null, null)] });
      expect(cat.titles.find((t) => t.id === 'anilist:500')?.languages).toBeUndefined();
      expect(cat.detail('anilist:500')!.seasons[0]!.discs[0]!.copies[0]!.languages).toBeUndefined();
    });
  });

  describe('volume labels', () => {
    const slotsOf = (cat: ReturnType<typeof build>) => cat.detail('anilist:300')!.seasons[0]!.discs.map((d) => [d.number, d.label]);

    it('labels discs the matcher filed by the volume and disc their names give, numbers unchanged', () => {
      const v = 'media5/Ember Blade';
      const cat = build({
        entries: [S3, FILM, S1, S2],
        evidence: [ev(`${v}/Volume 1/Disc 1`), ev(`${v}/Volume 1/Disc 2`), ev(`${v}/Ember Blade Vol.2`)],
        matches: [filed(`${v}/Volume 1/Disc 1`, 'anilist:300', 1, 1), filed(`${v}/Volume 1/Disc 2`, 'anilist:300', 1, 2), filed(`${v}/Ember Blade Vol.2`, 'anilist:300', 1, 3)],
      });
      expect(slotsOf(cat)).toEqual([[1, 'Vol.1 · Disc 1'], [2, 'Vol.1 · Disc 2'], [3, 'Vol.2']]);
    });

    it("numbers the owner's volume choices by volume and disc, and labels them as typed", () => {
      const v = 'media5/Ember Blade';
      const paths = [`${v}/A`, `${v}/B`, `${v}/C`, `${v}/D`];
      const choice = (volume: number, disc: number | null): OwnerChoice => ({ kind: 'title', titleId: 'anilist:300', season: 1, disc, volume });
      const cat = build({
        entries: [S3, FILM, S1, S2],
        evidence: paths.map((p) => ev(p)),
        matches: [],
        owner: owner({ [id(paths[0]!)]: choice(2, 1), [id(paths[1]!)]: choice(1, 2), [id(paths[2]!)]: choice(1, 1), [id(paths[3]!)]: choice(3, null) }),
      });
      expect(slotsOf(cat)).toEqual([[1, 'Vol.1 · Disc 1'], [2, 'Vol.1 · Disc 2'], [3, 'Vol.2 · Disc 1'], [4, 'Vol.3']]);
    });

    it("keeps an owner's plain disc number and its label, whatever the names say", () => {
      const p = 'media5/Ember Blade/Ember Blade Vol.2 Disc 1';
      const cat = build({
        entries: [S3, FILM, S1, S2],
        evidence: [ev(p)],
        matches: [],
        owner: owner({ [id(p)]: { kind: 'title', titleId: 'anilist:300', season: 1, disc: 5 } }),
      });
      expect(slotsOf(cat)).toEqual([[5, 'Disc 5']]);
    });
  });

  it('marks a DVD copy with its format, and leaves a Blu-ray copy without one', () => {
    const cat = build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/S1D1', { fingerprint: 'FPD1', format: 'dvd' }), ev('media5/Ember Blade/S1D1 BD', { fingerprint: 'FPD1' })],
      matches: [filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1), filed('media5/Ember Blade/S1D1 BD', 'anilist:300', 1, 1)],
    });
    const copies = cat.detail('anilist:300')!.seasons[0]!.discs[0]!.copies;
    expect(Object.fromEntries(copies.map((c) => [c.folder, c.format ?? null]))).toEqual({ 'Ember Blade/S1D1': 'dvd', 'Ember Blade/S1D1 BD': null });
    expect(copies.find((c) => c.folder === 'Ember Blade/S1D1 BD')).not.toHaveProperty('format');
  });

  it('marks a title as a DVD for a DVD among its season discs, and not for a bonus DVD beside Blu-rays', () => {
    const main = build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/S1D1', { format: 'dvd' }), ev('media5/Ember Blade/S1 Bonus')],
      matches: [filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1), filed('media5/Ember Blade/S1 Bonus', 'anilist:300', 1, null, true)],
    });
    expect(main.detail('anilist:300')!.title.dvd).toBe(true);
    const bonus = build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/S1D1'), ev('media5/Ember Blade/S1 Bonus', { format: 'dvd' }), ev('media5/Ember Blade/Box Bonus', { format: 'dvd' })],
      matches: [filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1), filed('media5/Ember Blade/S1 Bonus', 'anilist:300', 1, null, true)],
      owner: owner({ [id('media5/Ember Blade/Box Bonus')]: { kind: 'extras', titleId: 'anilist:300', season: null } }),
    });
    expect(bonus.detail('anilist:300')!.title).not.toHaveProperty('dvd');
    expect(bonus.detail('anilist:300')!.seasons[0]!.extras[0]!.copies[0]!.format).toBe('dvd');
  });

  it('marks a title whose only discs are bonus DVDs as a DVD', () => {
    const cat = build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/Box Bonus', { format: 'dvd' })],
      matches: [],
      owner: owner({ [id('media5/Ember Blade/Box Bonus')]: { kind: 'extras', titleId: 'anilist:300', season: null } }),
    });
    expect(cat.detail('anilist:300')!.title.dvd).toBe(true);
  });

  it('marks an HD DVD copy with its format', () => {
    const cat = build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/S1D1 HD DVD', { fingerprint: 'FPH1', format: 'hddvd' })],
      matches: [filed('media5/Ember Blade/S1D1 HD DVD', 'anilist:300', 1, 1)],
    });
    expect(cat.detail('anilist:300')!.seasons[0]!.discs[0]!.copies.map((c) => c.format)).toEqual(['hddvd']);
  });

  it('marks a Video CD copy and a Super Video CD copy with their formats', () => {
    for (const format of ['vcd', 'svcd'] as const) {
      const cat = build({
        entries: [S3, FILM, S1, S2],
        evidence: [ev('media5/Ember Blade/S1D1 VCD', { fingerprint: 'FPV1', format })],
        matches: [filed('media5/Ember Blade/S1D1 VCD', 'anilist:300', 1, 1)],
      });
      expect(cat.detail('anilist:300')!.seasons[0]!.discs[0]!.copies.map((c) => c.format)).toEqual([format]);
    }
  });

  it('says a title has a 3D disc or a DVD among its discs, and each copy which it is', () => {
    const cat = build({
      evidence: [ev('media5/Loose/UHD', { threeD: true }), ev('media5/Loose/SD', { format: 'dvd' })],
      matches: [],
      owner: owner({ [id('media5/Loose/UHD')]: { kind: 'hidden' }, [id('media5/Loose/SD')]: { kind: 'hidden' } }),
    });
    expect(cat.hidden.map((d) => [d.folder, d.threeD, d.format]).sort()).toEqual([['Loose/SD', undefined, 'dvd'], ['Loose/UHD', true, undefined]]);
  });

  it('carries the dynamic range on a hidden disc', () => {
    const cat = build({
      evidence: [ev('media5/Loose/UHD', { dynamicRange: 'dv' })],
      matches: [{ discId: id('media5/Loose/UHD'), status: 'unsorted', reason: 'no-title', suggestions: [] }],
      owner: owner({ [id('media5/Loose/UHD')]: { kind: 'hidden' } }),
    });
    expect(cat.hidden[0]?.dynamicRange).toBe('dv');
  });

  it('lists a related film under the series and on its own (ruling T7e)', () => {
    const cat = chain();
    expect(cat.titles.find((t) => t.id === 'anilist:500')).toMatchObject({ kind: 'movie', names: { english: 'Ember Blade: Ashfall' } });
    const detail = cat.detail('anilist:300')!;
    expect(detail.related.map((t) => [t.id, t.kind])).toEqual([['anilist:500', 'movie']]);
    const film = cat.detail('anilist:500')!;
    expect(film.seasons).toEqual([{ id: expect.any(String), label: '', number: null, seasonNumber: null, part: null, joins: null, prequelId: null, seriesId: 'anilist:500', discs: [expect.objectContaining({ copies: [expect.objectContaining({ discId: id('media5/Ember Blade/Ashfall') })] })], episodes: null, extras: [], editions: [] }]);
  });

  it('lists a film with no series as a movie title', () => {
    const cat = build({ entries: [FILM], evidence: [ev('media5/Ashfall/BD')], matches: [filed('media5/Ashfall/BD', 'anilist:500', null, null)] });
    expect(cat.titles.map((t) => [t.id, t.kind])).toEqual([['anilist:500', 'movie']]);
  });

  it('lists Unsorted by folder and disc name, whichever drive holds them, numbers counting as numbers', () => {
    const paths = ['media5/Lantern Road/Disc 10', 'media2/Starfall Wanderer/Disc 1', 'media5/Lantern Road/Disc 2', 'media1/Lantern Road/Disc 1', 'media5/Amber Coast'];
    const cat = build({
      entries: [],
      evidence: paths.map((p) => ev(p)),
      matches: paths.map((p) => ({ discId: id(p), status: 'unsorted' as const, reason: 'no-title' as const, suggestions: [] })),
    });
    expect(cat.unsorted.map((u) => u.path)).toEqual([
      'media5/Amber Coast', 'media1/Lantern Road/Disc 1', 'media5/Lantern Road/Disc 2', 'media5/Lantern Road/Disc 10', 'media2/Starfall Wanderer/Disc 1',
    ]);
  });

  it('names a series after its root even when the root is not loaded (ruling T7f)', () => {
    const later = build({
      entries: [S3, S2],
      evidence: [ev('media5/Ember Blade/S2D1'), ev('media5/Ember Blade/S3D1')],
      matches: [filed('media5/Ember Blade/S2D1', 'anilist:120', 2, 1), filed('media5/Ember Blade/S3D1', 'anilist:450', 3, 1)],
    });
    expect(later.titles.map((t) => t.id)).toEqual(['anilist:300']);
    expect(later.provisional).toEqual(['anilist:300']);
    expect(later.detail('anilist:300')!.seasons.map((s) => [s.number, s.label])).toEqual([[2, 'Ember Blade Season 2'], [3, 'Hinokiri no Ken: Kanketsu-hen']]);
    expect(chain().titles.filter((t) => t.kind === 'series').map((t) => t.id)).toEqual(['anilist:300']);
  });

  it('joins a chain across a season that is not loaded, and files an owner\'s season in it', () => {
    const cat = build({
      entries: [S1, S3],
      evidence: [ev('media5/Ember Blade/S1D1'), ev('media5/Ember Blade/S3D1'), ev('media5/Ember Blade/S3D2'), ev('media5/Ember Blade/S2D1')],
      matches: [
        filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1),
        filed('media5/Ember Blade/S3D1', 'anilist:450', 3, 1),
        { discId: id('media5/Ember Blade/S3D2'), status: 'unsorted', reason: 'no-disc-number', suggestions: [] },
        { discId: id('media5/Ember Blade/S2D1'), status: 'unsorted', reason: 'no-disc-number', suggestions: [] },
      ],
      owner: owner({
        [id('media5/Ember Blade/S3D2')]: { kind: 'title', titleId: 'anilist:300', season: 3, disc: 2 },
        [id('media5/Ember Blade/S2D1')]: { kind: 'title', titleId: 'anilist:300', season: 2, disc: 1 },
      }),
    });
    expect(cat.titles.map((t) => t.id)).toEqual(['anilist:300']);
    // the owner's season wins (ruling T7h): season 2 is the owner's, not invented by the catalogue
    expect(cat.detail('anilist:300')!.seasons.map((s) => [s.number, s.label, s.discs.map((d) => d.number)])).toEqual([
      [1, 'Ember Blade', [1]],
      [2, 'Season 2', [1]],
      [3, 'Hinokiri no Ken: Kanketsu-hen', [1, 2]],
    ]);
    expect(cat.unsorted).toEqual([]);
    expect(cat.provisional).toEqual([]);
  });

  it('numbers a season by the matcher when its chain is not loaded back to the root (ruling T7h)', () => {
    const cat = build({ entries: [S3], evidence: [ev('media5/E/S3D1'), ev('media5/E/S3D2'), ev('media5/E/S3D3')], matches: [
      filed('media5/E/S3D1', 'anilist:450', 3, 1),
      { discId: id('media5/E/S3D2'), status: 'unsorted', reason: 'no-disc-number', suggestions: [] },
      { discId: id('media5/E/S3D3'), status: 'unsorted', reason: 'no-disc-number', suggestions: [] },
    ], owner: owner({
      // the series by a chain id that isn't loaded, and by the root id it will have
      [id('media5/E/S3D2')]: { kind: 'title', titleId: 'anilist:120', season: 3, disc: 2 },
      [id('media5/E/S3D3')]: { kind: 'title', titleId: 'anilist:450', season: 3, disc: 3 },
    }) });
    const [title] = cat.titles;
    expect(cat.provisional).toEqual([title!.id]);
    expect(cat.detail(title!.id)!.seasons.map((s) => [s.number, s.label, s.discs.map((d) => d.number)])).toEqual([[3, 'Hinokiri no Ken: Kanketsu-hen', [1, 2, 3]]]);
  });

  it('reads an owner choice by any chain id as the whole series, keeping its meaning as the chain loads (ruling T7i)', () => {
    const evidence = [ev('media5/E/S3D1'), ev('media5/E/Box Extras'), ev('media5/E/Loose')];
    const input = {
      evidence,
      matches: [
        filed('media5/E/S3D1', 'anilist:450', 3, 1),
        { discId: id('media5/E/Box Extras'), status: 'unsorted', reason: 'no-season', suggestions: [] } as DiscMatch,
        { discId: id('media5/E/Loose'), status: 'unsorted', reason: 'no-season', suggestions: [] } as DiscMatch,
      ],
      owner: owner({
        // saved while only S3 was loaded, when the series' provisional id was anilist:120
        [id('media5/E/Box Extras')]: { kind: 'extras', titleId: 'anilist:120', season: null },
        [id('media5/E/Loose')]: { kind: 'title', titleId: 'anilist:120', season: null, disc: 1 },
      }),
    };
    for (const entries of [[S3], [S1, S2, S3]]) {
      const cat = build({ ...input, entries });
      const detail = cat.detail(cat.titles[0]!.id)!;
      expect(detail.extras.map((d) => d.copies[0]!.discId)).toEqual([id('media5/E/Box Extras')]);
      expect(detail.seasons.map((s) => [s.number, s.extras.length])).toEqual([[3, 0]]);
      expect(cat.unsorted.map((u) => [u.discId, u.reason])).toEqual([[id('media5/E/Loose'), 'no-season']]);
    }
  });

  it('does not depend on the order of the evidence', () => {
    const evidence = [ev('media5/E/S1D1'), ev('media5/E/Y'), ev('media5/E/S3 Bonus'), ev('media5/E/Z')];
    const matches: DiscMatch[] = [
      filed('media5/E/S1D1', 'anilist:300', 1, 1),
      { discId: id('media5/E/Y'), status: 'unsorted', reason: 'no-season', suggestions: [] },
      filed('media5/E/S3 Bonus', 'anilist:450', null, null, true),
      { discId: id('media5/E/Z'), status: 'unsorted', reason: 'no-season', suggestions: [] },
    ];
    const choices = owner({
      [id('media5/E/Y')]: { kind: 'title', titleId: 'anilist:450', season: 5, disc: 1 },
      [id('media5/E/Z')]: { kind: 'title', titleId: 'anilist:450', season: null, disc: 2 },
    });
    const view = (cat: Catalogue): unknown => [cat.titles, cat.detail('anilist:300'), [...cat.unsorted].sort((a, b) => a.discId.localeCompare(b.discId))];
    const forward = build({ entries: [S1, S3], evidence, matches, owner: choices });
    const backward = build({ entries: [S1, S3], evidence: [...evidence].reverse(), matches, owner: choices });
    expect(view(backward)).toEqual(view(forward));
    expect(forward.detail('anilist:300')!.seasons.map((s) => [s.number, s.label])).toEqual([[1, 'Ember Blade'], [5, 'Season 5']]);
  });

  it('counts a chain through a SEQUEL link whose PREQUEL back-link is missing', () => {
    const lone2 = entry('anilist:120', { english: 'Ember Blade Season 2' }, { year: 2021 });
    const cat = build({
      entries: [S1, lone2],
      evidence: [ev('media5/E/S1D1'), ev('media5/E/S2D1')],
      matches: [filed('media5/E/S1D1', 'anilist:300', 1, 1), filed('media5/E/S2D1', 'anilist:120', 2, 1)],
    });
    expect(cat.titles.map((t) => t.id)).toEqual(['anilist:300']);
    expect(cat.detail('anilist:300')!.seasons.map((s) => s.number)).toEqual([1, 2]);
    expect(cat.unsorted).toEqual([]);
    expect(cat.provisional).toEqual([]);
  });

  it('sends a disc whose matcher season disagrees with a whole loaded chain to Unsorted', () => {
    const cat = build({
      entries: [S1, S2, S3],
      evidence: [ev('media5/E/S1D1'), ev('media5/E/S2D1')],
      matches: [filed('media5/E/S1D1', 'anilist:300', 1, 1), filed('media5/E/S2D1', 'anilist:120', 3, 1)],
    });
    expect(cat.detail('anilist:300')!.seasons.map((s) => s.number)).toEqual([1]);
    expect(cat.unsorted.map((u) => [u.discId, u.reason])).toEqual([[id('media5/E/S2D1'), 'no-season']]);
    expect(cat.provisional).toEqual([]);
  });

  it('keeps season ids apart from title ids', () => {
    const detail = chain().detail('anilist:300')!;
    expect(detail.seasons.map((s) => s.id)).not.toContain('anilist:300');
    expect(new Set(detail.seasons.map((s) => s.id)).size).toBe(3);
  });

  it('files an AniList bonus disc without a season in its entry\'s season extras', () => {
    const cat = build({
      entries: [S1, S2],
      evidence: [ev('media5/E/S2D1'), ev('media5/E/S2 Bonus')],
      matches: [filed('media5/E/S2D1', 'anilist:120', 2, 1), filed('media5/E/S2 Bonus', 'anilist:120', null, null, true)],
    });
    const detail = cat.detail('anilist:300')!;
    expect(detail.seasons.map((s) => [s.number, s.extras.map((d) => d.copies[0]!.discId)])).toEqual([[2, [id('media5/E/S2 Bonus')]]]);
    expect(detail.extras).toEqual([]);
  });

  it('ties a film to a series only through story relations', () => {
    const crossover = entry('anilist:600', { english: 'Crossover Night' }, { kind: 'movie', format: 'MOVIE', relations: [{ type: 'CHARACTER', id: 'anilist:300', format: 'TV', startDate: null }] });
    const ova = entry('anilist:601', { english: 'Ember Blade: Hot Springs' }, { format: 'OVA', relations: [{ type: 'SIDE_STORY', id: 'anilist:300', format: 'TV', startDate: null }] });
    const cat = build({
      entries: [S1, crossover, ova],
      evidence: [ev('media5/E/S1D1'), ev('media5/X/Crossover'), ev('media5/E/OVA')],
      matches: [filed('media5/E/S1D1', 'anilist:300', 1, 1), filed('media5/X/Crossover', 'anilist:600', null, null), filed('media5/E/OVA', 'anilist:601', null, null)],
    });
    expect(cat.detail('anilist:300')!.related.map((t) => [t.id, t.kind])).toEqual([['anilist:601', 'movie']]);
    expect(cat.titles.map((t) => t.id)).toEqual(['anilist:300', 'anilist:600', 'anilist:601']);
  });

  it('gives a TMDB TV entry one series with its seasons', () => {
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media2/Harbor Line S2/D1'), ev('media2/Harbor Line S1/D1'), ev('media2/Harbor Line S1/D2')],
      matches: [filed('media2/Harbor Line S2/D1', 'tmdb-tv:7', 2, 1), filed('media2/Harbor Line S1/D1', 'tmdb-tv:7', 1, 1), filed('media2/Harbor Line S1/D2', 'tmdb-tv:7', 1, 2)],
    });
    expect(cat.titles.map((t) => [t.id, t.kind, t.seasons, t.discs])).toEqual([['tmdb-tv:7', 'series', 2, 3]]);
    expect(cat.detail('tmdb-tv:7')!.seasons.map((s) => [s.number, s.label, s.discs.map((d) => d.number)])).toEqual([[1, 'Season 1', [1, 2]], [2, 'Season 2', [1]]]);
  });

  it('lists two discs filed as the same season and disc as copies of one disc, BDMVs before Downloads', () => {
    const cat = build({
      downloadRoots: ['media1-dl'],
      entries: [HARBOR],
      evidence: [ev('media1-dl/Harbor.Line.S05.BluRay/DISC1', { fingerprint: 'FPH5' }), ev('media7/Harbor Line/Season 5/Disc 1', { fingerprint: 'FPH5' })],
      matches: [filed('media1-dl/Harbor.Line.S05.BluRay/DISC1', 'tmdb-tv:7', 5, 1), filed('media7/Harbor Line/Season 5/Disc 1', 'tmdb-tv:7', 5, 1)],
    });
    const season = cat.detail('tmdb-tv:7')!.seasons[0]!;
    expect(season.discs).toHaveLength(1);
    expect(season.discs[0]!.copies.map((c) => [c.root, c.folder])).toEqual([['media7', 'Harbor Line/Season 5/Disc 1'], ['media1-dl', 'Harbor.Line.S05.BluRay/DISC1']]);
    expect(cat.titles[0]!.discs).toBe(1);
  });

  it('guesses episodes from playlists, and a TheDiscDB hit\'s episodes win over the guess', () => {
    const one = entry('tmdb-tv:8', { english: 'Quiet Orchard' }, { seasons: [{ number: 1, episodes: 3, runtimeMin: 24 }] });
    const disc = ev('media3/Quiet Orchard/D1', { fingerprint: 'FP1', playlists: THREE_EPISODES });
    const input = { entries: [one], evidence: [disc], matches: [filed(disc.path, 'tmdb-tv:8', 1, 1)] };
    const guessed = build(input).detail('tmdb-tv:8')!.seasons[0]!.episodes!;
    expect(guessed.map((e) => [e.number, e.name, e.playlistId])).toEqual([[1, null, '00001'], [2, null, '00002'], [3, null, '00003']]);
    const hit: DiscDbHit = {
      title: 'Quiet Orchard', year: null, kind: 'series', tmdbId: '8', season: 1,
      episodes: [
        { playlist: '00003', season: 1, episode: 1, name: 'Seedlings' },
        { playlist: '00001', season: 1, episode: 2, name: 'Rain' },
        { playlist: '00002', season: 1, episode: 3, name: null },
      ],
    };
    const fromHit = build({ ...input, discdb: { FP1: hit } }).detail('tmdb-tv:8')!.seasons[0]!.episodes!;
    expect(fromHit).toEqual([
      { number: 1, name: 'Seedlings', runtimeMin: 24, discId: disc.discId, playlistId: '00003' },
      { number: 2, name: 'Rain', runtimeMin: 24, discId: disc.discId, playlistId: '00001' },
      { number: 3, name: null, runtimeMin: 24, discId: disc.discId, playlistId: '00002' },
    ]);
  });

  it('hides the Episodes tab when the guess does not add up', () => {
    const cat = build({ entries: [HARBOR], evidence: [ev('media2/H/D1', { playlists: THREE_EPISODES.slice(0, 2) })], matches: [filed('media2/H/D1', 'tmdb-tv:7', 1, 1)] });
    expect(cat.detail('tmdb-tv:7')!.seasons[0]!.episodes).toBeNull();
  });

  it('puts a bonus disc with a known season in that season\'s extras, and one without in the title\'s', () => {
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media2/Harbor Line S2/D1'), ev('media2/Harbor Line S2/Bonus'), ev('media2/Harbor Line/Extras')],
      matches: [filed('media2/Harbor Line S2/D1', 'tmdb-tv:7', 2, 1), filed('media2/Harbor Line S2/Bonus', 'tmdb-tv:7', 2, null, true), filed('media2/Harbor Line/Extras', 'tmdb-tv:7', null, null, true)],
    });
    const detail = cat.detail('tmdb-tv:7')!;
    expect(detail.seasons).toHaveLength(1);
    expect(detail.seasons[0]!.discs.map((d) => d.copies[0]!.discId)).toEqual([id('media2/Harbor Line S2/D1')]);
    expect(detail.seasons[0]!.extras.map((d) => d.copies[0]!.discId)).toEqual([id('media2/Harbor Line S2/Bonus')]);
    expect(detail.extras.map((d) => d.copies[0]!.discId)).toEqual([id('media2/Harbor Line/Extras')]);
  });

  it('makes music titles of music matches, grouped by release folder', () => {
    const live = 'Music/[2024.05.01] Fictive Band - Night Tour [CD+BD]';
    const cat = build({
      evidence: [ev(`media1-dl/${live}/BD1`), ev(`media1-dl/${live}/BD2`), ev('media1-dl/Music/Other Group - Spring/BDMV')],
      matches: [
        { discId: id(`media1-dl/${live}/BD1`), status: 'music', group: live, name: '[2024.05.01] Fictive Band - Night Tour [CD+BD]' },
        { discId: id(`media1-dl/${live}/BD2`), status: 'music', group: live, name: '[2024.05.01] Fictive Band - Night Tour [CD+BD]' },
        { discId: id('media1-dl/Music/Other Group - Spring/BDMV'), status: 'music', group: 'Music/Other Group - Spring', name: 'Other Group - Spring' },
      ],
      owner: owner({}, [], {}),
    });
    const music = cat.titles.filter((t) => t.kind === 'music');
    expect(music).toHaveLength(2);
    expect(music.every((t) => /^music:[0-9a-f]+$/.test(t.id) && t.poster === null)).toBe(true);
    const tour = music.find((t) => t.names.english === '[2024.05.01] Fictive Band - Night Tour [CD+BD]')!;
    expect(tour.discs).toBe(2);
    const detail = cat.detail(tour.id)!;
    expect(detail.seasons.map((s) => [s.number, s.label, s.discs.length, s.episodes])).toEqual([[null, '', 2, null]]);
  });

  it('shows a music title\'s display name', () => {
    const group = 'Music/Other Group - Spring';
    const disc = ev(`media1-dl/${group}/BDMV`);
    const input = { evidence: [disc], matches: [{ discId: disc.discId, status: 'music', group, name: 'Other Group - Spring' } as DiscMatch] };
    const musicId = build(input).titles[0]!.id;
    expect(build({ ...input, owner: owner({}, [], { [musicId]: 'Spring Live' }) }).titles[0]!.names.display).toBe('Spring Live');
  });

  it('lets an owner choice override a match', () => {
    const cat = build({
      entries: [S1, HARBOR],
      evidence: [ev('media5/Mixed/D3')],
      matches: [filed('media5/Mixed/D3', 'anilist:300', 1, 1)],
      owner: owner({ [id('media5/Mixed/D3')]: { kind: 'title', titleId: 'tmdb-tv:7', season: 2, disc: 3 } }),
    });
    expect(cat.titles.map((t) => t.id)).toEqual(['tmdb-tv:7']);
    expect(cat.detail('tmdb-tv:7')!.seasons.map((s) => [s.number, s.discs.map((d) => [d.number, d.label])])).toEqual([[2, [[3, 'Disc 3']]]]);
    expect(cat.detail('anilist:300')).toBeNull();
  });

  it('files an owner choice by season number within an AniList series', () => {
    const cat = build({
      entries: [S1, S2, S3],
      evidence: [ev('media5/E/A'), ev('media5/E/B')],
      matches: [filed('media5/E/A', 'anilist:300', 1, 1), { discId: id('media5/E/B'), status: 'unsorted', reason: 'no-season', suggestions: ['anilist:300'] }],
      owner: owner({ [id('media5/E/B')]: { kind: 'title', titleId: 'anilist:300', season: 3, disc: 2 } }),
    });
    expect(cat.detail('anilist:300')!.seasons.map((s) => [s.number, s.discs.map((d) => d.number)])).toEqual([[1, [1]], [3, [2]]]);
  });

  it('removes a hidden disc from every title and lists it in hidden', () => {
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media2/Harbor Line S1/D1'), ev('media2/Harbor Line S1/D2')],
      matches: [filed('media2/Harbor Line S1/D1', 'tmdb-tv:7', 1, 1), filed('media2/Harbor Line S1/D2', 'tmdb-tv:7', 1, 2)],
      owner: owner({ [id('media2/Harbor Line S1/D2')]: { kind: 'hidden' } }, [], { [id('media2/Harbor Line S1/D2')]: 'Sample disc' }),
    });
    expect(cat.detail('tmdb-tv:7')!.seasons[0]!.discs.map((d) => d.number)).toEqual([1]);
    expect(cat.hidden).toEqual([{ discId: id('media2/Harbor Line S1/D2'), root: 'media2', folder: 'Harbor Line S1/D2', displayName: 'Sample disc', dynamicRange: null }]);
    expect(cat.unsorted).toEqual([]);
  });

  it('lists an own title with own: true and no poster', () => {
    const tapes: OwnTitle = { id: 'own:5f0c', kind: 'movie', name: 'Garden Tapes', seasons: null };
    const cat = build({
      evidence: [ev('media0/Home/Garden')],
      matches: [{ discId: id('media0/Home/Garden'), status: 'unsorted', reason: 'no-title', suggestions: [] }],
      owner: owner({ [id('media0/Home/Garden')]: { kind: 'title', titleId: 'own:5f0c', season: null, disc: null } }, [tapes]),
    });
    expect(cat.titles).toEqual([{
      id: 'own:5f0c', kind: 'movie', names: { english: null, romaji: null, native: null, synonyms: [], display: 'Garden Tapes' },
      poster: null, year: null, seasons: 0, discs: 1, addedAt: 0, own: true, dynamicRange: null,
    }]);
    expect(cat.detail('own:5f0c')!.seasons[0]!.discs[0]!.copies[0]!.discId).toBe(id('media0/Home/Garden'));
    expect(cat.unsorted).toEqual([]);
  });

  it('keeps a disc filed under an entry that is not loaded yet in Unsorted', () => {
    const cat = build({
      evidence: [ev('media5/Later/D1')],
      matches: [{ discId: id('media5/Later/D1'), status: 'unsorted', reason: 'several-fit', suggestions: [] }],
      owner: owner({ [id('media5/Later/D1')]: { kind: 'title', titleId: 'anilist:999', season: null, disc: 1 } }),
    });
    expect(cat.titles).toEqual([]);
    expect(cat.unsorted.map((u) => [u.discId, u.reason])).toEqual([[id('media5/Later/D1'), 'no-title']]);
  });

  it('lists Unsorted discs with their reason, suggestions, folder group and catalogue number', () => {
    const cat = build({
      entries: [S2, HARBOR],
      evidence: [
        ev('media5/Mystery Box/D1', { discTitles: [{ lang: 'jpn', name: '謎の箱' }], catalogueNumbers: ['ABCD-1234'] }),
        ev('media5/Mystery Box/D2'),
      ],
      matches: [
        { discId: id('media5/Mystery Box/D1'), status: 'unsorted', reason: 'several-fit', suggestions: ['anilist:120', 'tmdb-tv:7', 'anilist:404'] },
        filed('media5/Mystery Box/D2', 'tmdb-tv:7', 1, 2),
      ],
    });
    expect(cat.unsorted).toEqual([{
      discId: id('media5/Mystery Box/D1'), path: 'media5/Mystery Box/D1', discTitles: [{ lang: 'jpn', name: '謎の箱' }], reason: 'several-fit',
      suggestions: [expect.objectContaining({ id: 'anilist:120', names: expect.objectContaining({ english: 'Ember Blade Season 2' }) }), expect.objectContaining({ id: 'tmdb-tv:7' })],
      catalogueNumber: 'ABCD-1234', group: 'media5/Mystery Box', groupSize: 2,
    }]);
  });

  it('gives titles art ids, never source URLs, and maps them back', () => {
    const cat = chain();
    const json = JSON.stringify([cat.titles, cat.detail('anilist:300')]);
    expect(json).not.toContain('img.example');
    const title = cat.titles.find((t) => t.id === 'anilist:300')!;
    expect(cat.art(title.poster!)).toEqual({ small: 'https://img.example/s/300.jpg', large: 'https://img.example/l/300.jpg' });
    expect(cat.art(cat.detail('anilist:300')!.banner!)).toEqual({ small: 'https://img.example/b/300.jpg', large: 'https://img.example/b/300.jpg' });
    expect(cat.art('nope')).toBeNull();
  });

  it('dates a title by its newest disc', () => {
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media2/H/D1'), ev('media2/H/D2')],
      matches: [filed('media2/H/D1', 'tmdb-tv:7', 1, 1), filed('media2/H/D2', 'tmdb-tv:7', 1, 2)],
      addedAt: { [id('media2/H/D1')]: 1000, [id('media2/H/D2')]: 5000 },
    });
    expect(cat.titles[0]!.addedAt).toBe(5000);
  });

  it('orders copies on Downloads roots last by the roots given, not by their names', () => {
    const cat = build({
      downloadRoots: ['media1'],
      entries: [HARBOR],
      evidence: [ev('media1/Harbor/S1D1'), ev('media7/Harbor/S1D1')],
      matches: [filed('media1/Harbor/S1D1', 'tmdb-tv:7', 1, 1), filed('media7/Harbor/S1D1', 'tmdb-tv:7', 1, 1)],
    });
    expect(cat.detail('tmdb-tv:7')!.seasons[0]!.discs[0]!.copies.map((c) => c.root)).toEqual(['media7', 'media1']);
  });

  it('takes a TheDiscDB episode from a copy that has its playlist, and drops one no copy has', () => {
    const one = entry('tmdb-tv:8', { english: 'Quiet Orchard' }, { seasons: [{ number: 1, episodes: 3, runtimeMin: 24 }] });
    const main = ev('media3/Quiet Orchard/D1', { fingerprint: 'FP1', playlists: [pl('00001', 24, ['00001'])] });
    const copy = ev('media3-dl/Quiet.Orchard/D1', { fingerprint: 'FP1', playlists: [pl('00001', 24, ['00001']), pl('00009', 25, ['00009'])] });
    const hit: DiscDbHit = {
      title: 'Quiet Orchard', year: null, kind: 'series', tmdbId: '8', season: 1,
      episodes: [{ playlist: '00001', season: 1, episode: 1, name: null }, { playlist: '00009', season: 1, episode: 2, name: null }, { playlist: '00042', season: 1, episode: 3, name: null }],
    };
    const cat = build({
      downloadRoots: ['media3-dl'], entries: [one], evidence: [copy, main], discdb: { FP1: hit },
      matches: [filed(main.path, 'tmdb-tv:8', 1, 1), filed(copy.path, 'tmdb-tv:8', 1, 1)],
    });
    expect(cat.detail('tmdb-tv:8')!.seasons[0]!.episodes!.map((e) => [e.number, e.discId, e.playlistId, e.runtimeMin])).toEqual([
      [1, main.discId, '00001', 24],
      [2, copy.discId, '00009', 25],
    ]);
  });

  it('guesses the whole season when only some discs have a TheDiscDB hit', () => {
    const two = entry('tmdb-tv:9', { english: 'Paper Lanterns' }, { seasons: [{ number: 1, episodes: 6, runtimeMin: 24 }] });
    const d1 = ev('media3/Paper Lanterns/D1', { fingerprint: 'FPA', playlists: THREE_EPISODES });
    const d2 = ev('media3/Paper Lanterns/D2', { fingerprint: 'FPB', playlists: THREE_EPISODES });
    const hit: DiscDbHit = { title: 'Paper Lanterns', year: null, kind: 'series', tmdbId: '9', season: 1, episodes: [{ playlist: '00003', season: 1, episode: 1, name: 'Wick' }] };
    const cat = build({ entries: [two], evidence: [d1, d2], discdb: { FPA: hit }, matches: [filed(d1.path, 'tmdb-tv:9', 1, 1), filed(d2.path, 'tmdb-tv:9', 1, 2)] });
    expect(cat.detail('tmdb-tv:9')!.seasons[0]!.episodes!.map((e) => [e.number, e.name, e.discId, e.playlistId])).toEqual([
      [1, null, d1.discId, '00001'], [2, null, d1.discId, '00002'], [3, null, d1.discId, '00003'],
      [4, null, d2.discId, '00001'], [5, null, d2.discId, '00002'], [6, null, d2.discId, '00003'],
    ]);
  });

  it('sends a season past a TMDB entry\'s or an own series\' seasons to Unsorted', () => {
    const saga: OwnTitle = { id: 'own:7a', kind: 'series', name: 'Home Saga', seasons: 2 };
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media2/Harbor/S6D1'), ev('media0/Saga/S3')],
      matches: [filed('media2/Harbor/S6D1', 'tmdb-tv:7', 6, 1), { discId: id('media0/Saga/S3'), status: 'unsorted', reason: 'no-title', suggestions: [] }],
      owner: owner({ [id('media0/Saga/S3')]: { kind: 'title', titleId: 'own:7a', season: 3, disc: 1 } }, [saga]),
    });
    expect(cat.unsorted.map((u) => [u.discId, u.reason])).toEqual([[id('media2/Harbor/S6D1'), 'no-season'], [id('media0/Saga/S3'), 'no-season']]);
    expect(cat.detail('own:7a')!.seasons.map((s) => [s.number, s.discs.length])).toEqual([[1, 0], [2, 0]]);
  });

  it('files an "extras of" choice in the season or title it names', () => {
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media2/Harbor/S2D1'), ev('media2/Harbor/Making Of'), ev('media2/Harbor/Interviews')],
      matches: [
        filed('media2/Harbor/S2D1', 'tmdb-tv:7', 2, 1),
        { discId: id('media2/Harbor/Making Of'), status: 'unsorted', reason: 'no-season', suggestions: [] },
        { discId: id('media2/Harbor/Interviews'), status: 'unsorted', reason: 'no-season', suggestions: [] },
      ],
      owner: owner({
        [id('media2/Harbor/Making Of')]: { kind: 'extras', titleId: 'tmdb-tv:7', season: 2 },
        [id('media2/Harbor/Interviews')]: { kind: 'extras', titleId: 'tmdb-tv:7', season: null },
      }),
    });
    const detail = cat.detail('tmdb-tv:7')!;
    expect(detail.seasons[0]!.extras.map((d) => d.copies[0]!.discId)).toEqual([id('media2/Harbor/Making Of')]);
    expect(detail.extras.map((d) => d.copies[0]!.discId)).toEqual([id('media2/Harbor/Interviews')]);
    expect(cat.unsorted).toEqual([]);
  });

  it('returns the discs of a deleted own title to Unsorted', () => {
    const cat = build({
      evidence: [ev('media0/Home/Garden')],
      matches: [{ discId: id('media0/Home/Garden'), status: 'unsorted', reason: 'no-title', suggestions: [] }],
      owner: owner({ [id('media0/Home/Garden')]: { kind: 'title', titleId: 'own:deleted', season: null, disc: null } }),
    });
    expect(cat.titles).toEqual([]);
    expect(cat.unsorted.map((u) => [u.discId, u.reason])).toEqual([[id('media0/Home/Garden'), 'no-title']]);
  });

  it('groups discs the owner marks as Music by their release folder', () => {
    const release = 'Fictive Band - Night Tour [CD][FLAC+BDMV]';
    const discs = [ev('media4-dl/Live/Concert A'), ev('media4-dl/Live/Concert B'), ev(`media4-dl/Live/${release}/BD1`), ev(`media4-dl/Live/${release}/BD2`)];
    const cat = build({
      evidence: discs,
      matches: discs.map((e) => ({ discId: e.discId, status: 'unsorted', reason: 'no-title', suggestions: [] }) as DiscMatch),
      owner: owner(Object.fromEntries(discs.map((e) => [e.discId, { kind: 'music', name: null } as OwnerChoice]))),
    });
    expect(cat.titles.map((t) => [t.names.english, t.discs]).sort()).toEqual([['Concert A', 1], ['Concert B', 1], [release, 2]]);
  });

  it('takes a music title\'s name from a choice on any of its discs first, which follows the disc (M8), else the title\'s display name', () => {
    const group = 'Music/Other Group - Spring';
    const bd1 = ev(`media1-dl/${group}/BD1`);
    const bd2 = ev(`media1-dl/${group}/BD2`);
    const matches: DiscMatch[] = [bd1, bd2].map((e) => ({ discId: e.discId, status: 'music', group, name: 'Other Group - Spring' }));
    const choices = { [bd2.discId]: { kind: 'music', name: 'Renamed' } as OwnerChoice };
    const cat = build({ evidence: [bd1, bd2], matches, owner: owner(choices) });
    expect(cat.titles.map((t) => [t.names.display, t.discs])).toEqual([['Renamed', 2]]);
    const named = build({ evidence: [bd1, bd2], matches, owner: owner(choices, [], { [cat.titles[0]!.id]: 'Spring Live' }) });
    expect(named.titles[0]!.names.display).toBe('Renamed');
    const titleOnly = build({ evidence: [bd1, bd2], matches, owner: owner({}, [], { [cat.titles[0]!.id]: 'Spring Live' }) });
    expect(titleOnly.titles[0]!.names.display).toBe('Spring Live');
  });

  describe('final review', () => {
    it("I2: each suggestion carries a season hint: the matcher's, else the evidence's, else the entry's chain place", () => {
      const solo = entry('anilist:900', { english: 'Starfall Wanderer' }, { kind: 'movie', format: 'MOVIE' });
      const cat = build({
        entries: [S1, S2, S3, HARBOR, solo],
        evidence: [ev('media5/Box/D1'), ev('media5/Harbor Line Season 3/D1'), ev('media5/Mixed/D1')],
        matches: [
          { discId: id('media5/Box/D1'), status: 'unsorted', reason: 'no-disc-number', suggestions: ['anilist:120'], seasons: { 'anilist:120': 2 } },
          { discId: id('media5/Harbor Line Season 3/D1'), status: 'unsorted', reason: 'several-fit', suggestions: ['tmdb-tv:7', 'anilist:900'] },
          { discId: id('media5/Mixed/D1'), status: 'unsorted', reason: 'sources-disagree', suggestions: ['anilist:450', 'tmdb-tv:7'] },
        ],
      });
      const hints = (path: string): [string, number | null][] => cat.unsorted.find((u) => u.path === path)!.suggestions.map((t) => [t.id, t.seasonHint]);
      expect(hints('media5/Box/D1')).toEqual([['anilist:120', 2]]);
      expect(hints('media5/Harbor Line Season 3/D1')).toEqual([['tmdb-tv:7', 3], ['anilist:900', null]]);
      expect(hints('media5/Mixed/D1')).toEqual([['anilist:450', 3], ['tmdb-tv:7', null]]);
    });

    it('M7: a series is found by any season\'s names', () => {
      const series = chain().titles.find((t) => t.id === 'anilist:300')!;
      expect(series.names.english).toBe('Ember Blade');
      expect(series.names.synonyms).toEqual(expect.arrayContaining(['Ember Blade Season 2', 'Hinokiri no Ken 2', 'Hinokiri no Ken: Kanketsu-hen']));
      expect(series.names.synonyms).not.toContain('Ember Blade');
    });

    it('M9: works out chain places with a precomputed prequel map, not a scan of every entry per link', () => {
      // counted, not timed: reads of an entry's relations. A scan per chain link reads every TV entry's relations at each
      // step (about entries × chain length × entries / 2, millions here); the precomputed map reads each a few times.
      const chains = 50;
      const length = 20;
      const entries: Entry[] = [];
      const evidence: DiscEvidence[] = [];
      const matches: DiscMatch[] = [];
      let reads = 0;
      for (let c = 0; c < chains; c++) {
        for (let k = 0; k < length; k++) {
          const n = 10_000 + c * 100 + k;
          const en = entry(`anilist:${n}`, { english: `Saga ${c} Part ${k + 1}` }, { year: 2000 + k });
          const relations: Entry['relations'] = [
            ...(k > 0 ? [{ type: 'PREQUEL', id: `anilist:${n - 1}`, format: 'TV', startDate: null }] : []),
            ...(k < length - 1 ? [{ type: 'SEQUEL', id: `anilist:${n + 1}`, format: 'TV', startDate: null }] : []),
          ];
          Object.defineProperty(en, 'relations', { enumerable: true, get: () => (reads++, relations) });
          entries.push(en);
          const path = `media1/Saga ${c}/P${k + 1}`;
          evidence.push(ev(path));
          matches.push(filed(path, `anilist:${n}`, k + 1, 1));
        }
      }
      const cat = build({ entries, evidence, matches });
      expect(cat.titles).toHaveLength(chains);
      expect(cat.detail('anilist:10000')!.seasons).toHaveLength(length);
      expect(reads).toBeLessThan(20 * entries.length);
    });

    it('M11: TheDiscDB episodes past the season\'s episode count are not used under it', () => {
      const one = entry('anilist:77', { english: 'Quiet Orchard' }, { episodes: 3, runtimeMin: 24 });
      const disc = ev('media3/Quiet Orchard/D1', { fingerprint: 'FP1', playlists: THREE_EPISODES });
      const hit: DiscDbHit = {
        title: 'Quiet Orchard', year: null, kind: 'series', tmdbId: '8', season: 1,
        episodes: [
          { playlist: '00001', season: 1, episode: 13, name: 'Later' },
          { playlist: '00002', season: 1, episode: 14, name: 'Later still' },
          { playlist: '00003', season: 1, episode: 15, name: null },
        ],
      };
      const cat = build({ entries: [one], evidence: [disc], matches: [filed(disc.path, 'anilist:77', 1, 1)], discdb: { FP1: hit } });
      expect(cat.detail('anilist:77')!.seasons[0]!.episodes!.map((e) => [e.number, e.name])).toEqual([[1, null], [2, null], [3, null]]);
    });
  });
});

describe('buildCatalogue: music releases', () => {
  const GROUP = 'Music/[2024.05.01] Lantern Parade - Night Lights [CD]';
  const lantern = (more: Partial<MusicArtist> = {}): MusicArtist => ({ id: 'mb-lantern', name: 'Lantern Parade', sortName: 'Lantern Parade', aliases: [], ...more });
  const release = (more: Partial<MusicRelease> = {}): MusicRelease => ({
    source: 'musicbrainz', id: 'rel-1', title: 'Night Lights (Tour Edition)', date: '2024-05-01', artists: [lantern()], primaryType: 'Album',
    secondaryTypes: ['Live'], live: true, cover: { small: 'https://coverartarchive.org/release/rel-1/front-250', large: 'https://coverartarchive.org/release/rel-1/front-500' }, ...more,
  });
  const COVER: FolderCover = { path: '/mnt/music/Lantern/cover.jpg', size: 1234, mtimeMs: 1_700_000_000_000 };
  const disc = (name: string, catalogueNumbers: string[], group = GROUP): DiscEvidence => ev(`media1/${group}/${name}`, { catalogueNumbers });
  const musicMatch = (e: DiscEvidence, group = GROUP): DiscMatch => ({ discId: e.discId, status: 'music', group, name: group.slice(group.lastIndexOf('/') + 1) });
  const one = (more: { music?: Record<string, MusicRelease | null>; folderCovers?: Record<string, FolderCover | null>; choice?: OwnerChoice } = {}) => {
    const bd = disc('BD', ['ZQCL-2468']);
    const cat = build({ evidence: [bd], matches: [musicMatch(bd)], owner: owner(more.choice ? { [bd.discId]: more.choice } : {}), music: more.music, folderCovers: more.folderCovers });
    return { cat, title: cat.titles[0]! };
  };

  it('gives a music title its music info from the lookup and the lookup cover as its poster', () => {
    const { cat, title } = one({ music: { 'ZQCL-2468': release() } });
    expect(title.music).toEqual({
      artist: { id: 'mb-lantern', name: 'Lantern Parade', otherName: null }, kind: 'concert', date: '2024-05-01', concertName: null,
      title: 'Night Lights (Tour Edition)', matched: true, rejected: false,
    });
    expect(title.poster).toBe(artIdOf(release().cover!));
    expect(cat.art(title.poster!)).toEqual(release().cover);
  });

  it('takes the folder cover first, served by its file, and its art id changes with the file', () => {
    const { cat, title } = one({ music: { 'ZQCL-2468': release() }, folderCovers: { [GROUP]: COVER } });
    expect(title.poster).toBe(artIdOf({ small: `file:${COVER.path}#${COVER.size}:${COVER.mtimeMs}`, large: `file:${COVER.path}#${COVER.size}:${COVER.mtimeMs}` }));
    expect(cat.art(title.poster!)).toEqual({ file: COVER.path });
    expect(one({ folderCovers: { [GROUP]: { ...COVER, mtimeMs: COVER.mtimeMs + 1 } } }).title.poster).not.toBe(title.poster);
    expect(one({ folderCovers: { [GROUP]: { ...COVER, size: 99 } } }).title.poster).not.toBe(title.poster);
  });

  it('has no poster without a folder cover or a lookup cover, and parses the folder without a lookup', () => {
    const { title } = one({ music: { 'ZQCL-2468': null } });
    expect(title.poster).toBeNull();
    expect(title.music).toMatchObject({ artist: { id: 'name:lantern parade', name: 'Lantern Parade', otherName: null }, title: 'Night Lights', date: '2024-05-01', matched: false });
  });

  it('drops the lookup and its cover when the owner rejected the match', () => {
    const choice: OwnerChoice = { kind: 'music', name: null, rejectMatch: true };
    const { cat, title } = one({ music: { 'ZQCL-2468': release() }, choice });
    expect(title.music).toMatchObject({ title: 'Night Lights', matched: false, rejected: true, artist: { id: 'name:lantern parade' } });
    expect(title.poster).toBeNull();
    expect(cat.art(artIdOf(release().cover!))).toBeNull();
    expect(one({ music: { 'ZQCL-2468': release() }, folderCovers: { [GROUP]: COVER }, choice }).cat.art(one({ folderCovers: { [GROUP]: COVER } }).title.poster!)).toEqual({ file: COVER.path });
  });

  it('lets the owner\'s artist win over the lookup', () => {
    const { title } = one({ music: { 'ZQCL-2468': release() }, choice: { kind: 'music', name: null, artist: 'Neon Harbor' } });
    expect(title.music!.artist).toEqual({ id: 'name:neon harbor', name: 'Neon Harbor', otherName: null });
    expect(title.music!.matched).toBe(true);
  });

  it('speaks for a release with the first disc, in path order, whose lookup hit', () => {
    const bd1 = disc('BD1', ['ZQCL-1111']);
    const bd2 = disc('BD2', ['ZQCL-2222']);
    const bd10 = disc('BD10', ['ZQCL-1010']);
    const music = { 'ZQCL-1111': null, 'ZQCL-2222': release({ title: 'Second' }), 'ZQCL-1010': release({ title: 'Tenth' }) };
    const cat = build({ evidence: [bd10, bd2, bd1], matches: [bd10, bd2, bd1].map((e) => musicMatch(e)), music });
    expect(cat.titles[0]!.music!.title).toBe('Second');
  });

  it('R4: joins a name-only artist to a looked-up artist whose name or alias is the same name', () => {
    const hoshino = lantern({ id: 'mb-hoshino', name: '星野あおい', sortName: 'Hoshino, Aoi', aliases: [{ name: 'Aoi Hoshino', locale: 'ja-Latn', primary: true }] });
    const looked = disc('BD', ['ZQCL-3001'], 'Music/星野あおい - Blue Hour');
    const byAlias = disc('BD', [], 'Music/Aoi Hoshino - Paper Moon');
    const byName = disc('BD', [], 'Music/星野あおい - Harbor Lights');
    const other = disc('BD', [], 'Music/Neon Harbor - Tide');
    const cat = build({
      evidence: [looked, byAlias, byName, other],
      matches: [musicMatch(looked, 'Music/星野あおい - Blue Hour'), musicMatch(byAlias, 'Music/Aoi Hoshino - Paper Moon'), musicMatch(byName, 'Music/星野あおい - Harbor Lights'), musicMatch(other, 'Music/Neon Harbor - Tide')],
      music: { 'ZQCL-3001': release({ title: 'Blue Hour', artists: [hoshino] }) },
    });
    const artistOf = (t: string) => cat.titles.find((x) => x.music!.title === t)!.music!.artist;
    const joined = { id: 'mb-hoshino', name: 'Aoi Hoshino', otherName: '星野あおい' };
    expect(artistOf('Blue Hour')).toEqual(joined);
    expect(artistOf('Paper Moon')).toEqual(joined);
    expect(artistOf('Harbor Lights')).toEqual(joined);
    expect(artistOf('Tide')).toEqual({ id: 'name:neon harbor', name: 'Neon Harbor', otherName: null });
  });
});

describe('season labels', () => {
  // Ember Blade with a split third season: 450 and 451 are two cours of TMDB season 3, then a Final Arc.
  const P1 = entry('anilist:450', { english: 'Ember Blade Season 3' }, {
    year: 2023, relations: [{ type: 'PREQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }, { type: 'SEQUEL', id: 'anilist:451', format: 'TV', startDate: 20231001 }],
  });
  const P2 = entry('anilist:451', { english: 'Ember Blade Season 3 Part 2' }, {
    year: 2023, relations: [{ type: 'PREQUEL', id: 'anilist:450', format: 'TV', startDate: 20230701 }, { type: 'SEQUEL', id: 'anilist:452', format: 'TV', startDate: 20240701 }],
  });
  const FINAL = entry('anilist:452', { english: 'Ember Blade: Final Arc' }, { year: 2024, relations: [{ type: 'PREQUEL', id: 'anilist:451', format: 'TV', startDate: 20231001 }] });
  const S2b = entry('anilist:120', { english: 'Ember Blade Season 2' }, {
    year: 2021, relations: [{ type: 'PREQUEL', id: 'anilist:300', format: 'TV', startDate: 20190405 }, { type: 'SEQUEL', id: 'anilist:450', format: 'TV', startDate: 20230701 }],
  });
  const index: TmdbSeasonIndex = {
    get: (id) => ({ 'anilist:300': { tv: 1, season: 1 }, 'anilist:120': { tv: 1, season: 2 }, 'anilist:450': { tv: 1, season: 3 }, 'anilist:451': { tv: 1, season: 3 }, 'anilist:452': { tv: 1, season: 4 } } as Record<string, { tv: number; season: number }>)[id] ?? null,
  };
  const paths = ['S1', 'S2', 'S3A', 'S3B', 'S4'].map((n) => `media5/Ember Blade/${n}`);
  const ids = ['anilist:300', 'anilist:120', 'anilist:450', 'anilist:451', 'anilist:452'];
  const split = (extra: Partial<Parameters<typeof build>[0]> = {}) => build({
    entries: [S1, S2b, P1, P2, FINAL],
    evidence: paths.map((p) => ev(p)),
    matches: paths.map((p, i) => filed(p, ids[i]!, i + 1, 1)),
    tmdbSeasons: index,
    ...extra,
  });

  it('parts share a season number and keep their ids', () => {
    const cat = split();
    const detail = cat.detail('anilist:300')!;
    expect(detail.seasons.map((x) => [x.id, x.number, x.seasonNumber, x.part])).toEqual([
      ['anilist:300#season', 1, 1, null],
      ['anilist:120#season', 2, 2, null],
      ['anilist:450#season', 3, 3, 1],
      ['anilist:451#season', 4, 3, 2],
      ['anilist:452#season', 5, 4, null],
    ]);
    expect(detail.title.seasons).toBe(4);
  });

  it('an owner choice by place still files into the right part', () => {
    const cat = split({
      matches: [], evidence: [ev('media5/Misc/Disc')],
      owner: owner({ [id('media5/Misc/Disc')]: { titleId: 'anilist:300', season: 4, disc: 1 } as OwnerChoice }),
    });
    const detail = cat.detail('anilist:300')!;
    expect(detail.seasons.map((x) => [x.id, x.seasonNumber, x.part])).toEqual([['anilist:451#season', 3, 2]]);
  });

  it('incomplete chain keeps place labels', () => {
    // 450 is missing, so the chain isn't whole: every loaded season is labelled by its place
    const cat = split({ entries: [S1, S2b, P2, FINAL] });
    const detail = cat.detail('anilist:300')!;
    for (const x of detail.seasons) expect([x.seasonNumber, x.part]).toEqual([x.number, null]);
  });

  it('TMDB and own titles are unchanged', () => {
    const cat = build({
      entries: [HARBOR],
      evidence: [ev('media5/Harbor Line/S2')],
      matches: [filed('media5/Harbor Line/S2', 'tmdb-tv:7', 2, 1)],
      tmdbSeasons: index,
    });
    const detail = cat.detail('tmdb-tv:7')!;
    expect(detail.seasons.map((x) => [x.number, x.seasonNumber, x.part])).toEqual([[2, 2, null]]);
  });

  it('no index, no grouping', () => {
    const detail = split({ tmdbSeasons: null }).detail('anilist:300')!;
    for (const x of detail.seasons) expect([x.seasonNumber, x.part]).toEqual([x.number, null]);
    expect(detail.title.seasons).toBe(5);
  });

  it('each season names the season a link would join it to', () => {
    const detail = split().detail('anilist:300')!;
    expect(detail.seasons.map((x) => [x.id, x.joins])).toEqual([
      ['anilist:300#season', null],
      ['anilist:120#season', { season: 1 }],
      ['anilist:450#season', { season: 2 }],
      ['anilist:451#season', { season: 3 }],
      ['anilist:452#season', { season: 3 }],
    ]);
  });

  it('a season whose prequel has no disc still names the prequel\'s season', () => {
    // Season 2 (place 2) holds no disc, so the row above Season 3 is Season 1; the link would join Season 2
    const kept = [0, 2, 3, 4];
    const detail = split({ evidence: kept.map((i) => ev(paths[i]!)), matches: kept.map((i) => filed(paths[i]!, ids[i]!, i + 1, 1)) }).detail('anilist:300')!;
    expect(detail.seasons.map((x) => [x.id, x.joins])).toEqual([
      ['anilist:300#season', null],
      ['anilist:450#season', { season: 2 }],
      ['anilist:451#season', { season: 3 }],
      ['anilist:452#season', { season: 3 }],
    ]);
  });

  it('an incomplete chain offers no links', () => {
    const detail = split({ entries: [S1, S2b, P2, FINAL] }).detail('anilist:300')!;
    for (const x of detail.seasons) expect(x.joins).toBeNull();
  });

  it('a plain season from an owner choice labels the whole series by place', () => {
    // a choice of season 9, which no member has, makes the plain season anilist:300#s9
    const extra = ev('media5/Misc/Disc');
    const cat = split({
      evidence: [...paths.map((p) => ev(p)), extra],
      owner: owner({ [extra.discId]: { titleId: 'anilist:300', season: 9, disc: 1 } as OwnerChoice }),
    });
    const detail = cat.detail('anilist:300')!;
    expect(detail.seasons.map((x) => x.id)).toContain('anilist:300#s9');
    for (const x of detail.seasons) expect([x.seasonNumber, x.part, x.joins]).toEqual([x.number, null, null]);
    expect(detail.title.seasons).toBe(6);
  });
});

describe('spin-off titles', () => {
  // Kiln Road (two seasons) with Tide Bell Academy attached as its sequel.
  const K1 = entry('anilist:500', { english: 'Kiln Road', romaji: 'Kiln Road' }, {
    year: 1998, startDate: 19980410, relations: [{ type: 'SEQUEL', id: 'anilist:501', format: 'TV', startDate: 20140405 }],
  });
  const K2 = entry('anilist:501', { english: 'Kiln Road Final', romaji: 'Kiln Road Final' }, {
    year: 2014, relations: [{ type: 'PREQUEL', id: 'anilist:500', format: 'TV', startDate: 19980410 }, { type: 'SEQUEL', id: 'anilist:600', format: 'TV', startDate: 20230701 }],
  });
  const T1 = entry('anilist:600', { english: 'Tide Bell Academy', romaji: 'Tide Bell Gakuen' }, {
    year: 2023, relations: [{ type: 'PREQUEL', id: 'anilist:501', format: 'TV', startDate: 20140405 }, { type: 'SEQUEL', id: 'anilist:601', format: 'TV', startDate: 20240702 }],
  });
  const T2 = entry('anilist:601', { english: 'Tide Bell Academy Season 2', romaji: 'Tide Bell Gakuen 2' }, {
    year: 2024, relations: [{ type: 'PREQUEL', id: 'anilist:600', format: 'TV', startDate: 20230701 }],
  });
  const kilnIndex: TmdbSeasonIndex = {
    get: (id) => ({ 'anilist:500': { tv: 10, season: 1 }, 'anilist:501': { tv: 10, season: 2 }, 'anilist:600': { tv: 20, season: 1 }, 'anilist:601': { tv: 20, season: 2 } } as Record<string, { tv: number; season: number }>)[id] ?? null,
  };
  const SPLIT = linkKey('anilist:501', 'anilist:600');
  const kilnPaths = ['K1', 'K2', 'T1', 'T2'].map((n) => `media5/Kiln/${n}`);
  const kilnIds = ['anilist:500', 'anilist:501', 'anilist:600', 'anilist:601'];
  const kiln = (extra: Partial<Parameters<typeof build>[0]> = {}) => build({
    entries: [K1, K2, T1, T2],
    evidence: kilnPaths.map((p) => ev(p)),
    matches: kilnPaths.map((p, i) => filed(p, kilnIds[i]!, i + 1, 1)),
    tmdbSeasons: kilnIndex,
    splitLinks: [SPLIT],
    ...extra,
  });
  const everything = (cat: Catalogue) => ({ titles: cat.titles, details: cat.titles.map((t) => cat.detail(t.id)), unsorted: cat.unsorted, provisional: cat.provisional });
  const lone = (choice: OwnerChoice) => ({
    matches: [], evidence: [ev('media5/Misc/Disc')], owner: owner({ [id('media5/Misc/Disc')]: choice }),
  });

  it('a split makes two titles linked under Related', () => {
    const cat = kiln();
    expect(cat.titles.map((t) => [t.id, t.names.english, t.seasons])).toEqual([
      ['anilist:500', 'Kiln Road', 2],
      ['anilist:600~split', 'Tide Bell Academy', 2],
    ]);
    const kilnRoad = cat.detail('anilist:500')!;
    const tideBell = cat.detail('anilist:600~split')!;
    expect(kilnRoad.related).toContainEqual(tideBell.title);
    expect(tideBell.related).toContainEqual(kilnRoad.title);
    expect(kilnRoad.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:500#season', 1, 1], ['anilist:501#season', 2, 2]]);
    expect(tideBell.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:600#season', 3, 1], ['anilist:601#season', 4, 2]]);
    expect(kilnRoad.seriesId).toBe('anilist:500');
    expect(tideBell.seriesId).toBe('anilist:500');
    expect(kilnRoad.splitFrom).toBeNull();
    expect(tideBell.splitFrom).toEqual({ titleId: 'anilist:500', titleName: 'Kiln Road', key: 'anilist:501>anilist:600' });
  });

  it('a season names its one TV prequel in its display title', () => {
    const cat = kiln();
    const prequel = (titleId: string, seasonId: string) => cat.detail(titleId)!.seasons.find((s) => s.id === seasonId)!.prequelId;
    expect(prequel('anilist:500', 'anilist:500#season')).toBeNull();
    expect(prequel('anilist:500', 'anilist:501#season')).toBe('anilist:500');
    expect(prequel('anilist:600~split', 'anilist:600#season')).toBeNull();
    expect(prequel('anilist:600~split', 'anilist:601#season')).toBe('anilist:600');
  });

  it('a raw choice lands in the split-off title', () => {
    const cat = kiln(lone({ kind: 'title', titleId: 'anilist:500', season: 3, disc: 1 }));
    expect(cat.titles.map((t) => t.id)).toEqual(['anilist:600~split']);
    expect(cat.detail('anilist:600~split')!.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:600#season', 3, 1]]);
    // Kiln Road has no disc, so no title: the link names it with no id to open
    expect(cat.detail('anilist:600~split')!.splitFrom).toEqual({ titleId: null, titleName: 'Kiln Road', key: SPLIT });
  });

  it('a choice naming a display id resolves', () => {
    const raw = kiln(lone({ kind: 'title', titleId: 'anilist:500', season: 3, disc: 1 }));
    const display = kiln(lone({ kind: 'title', titleId: 'anilist:600~split', season: 3, disc: 1 }));
    expect(everything(display)).toEqual(everything(raw));
    // and with the split undone, it files where a raw choice does
    expect(everything(kiln({ ...lone({ kind: 'title', titleId: 'anilist:600~split', season: 3, disc: 1 }), splitLinks: [] })))
      .toEqual(everything(kiln({ ...lone({ kind: 'title', titleId: 'anilist:500', season: 3, disc: 1 }), splitLinks: [] })));
  });

  it('same-show restores today\'s catalogue exactly', () => {
    const entries = new Map([K1, K2, T1, T2].map((en) => [en.id, en]));
    const signals = linkSignals(anilistSeries(entries).get('anilist:500')!, entries, kilnIndex);
    const disc = ev('media5/Misc/Disc');
    // Disc 2, beside the Disc 1 of the same set the matcher filed there
    const choice: OwnerChoice = { kind: 'title', titleId: 'anilist:500', season: 3, disc: 2 };
    // the split as the server decides it: the rule, then the owner's setting
    const built = (o: OwnerSnapshot, splits: readonly string[]) => kiln({ evidence: [...kilnPaths.map((p) => ev(p)), disc], owner: o, splitLinks: splits });
    const decided = (o: OwnerSnapshot) => built(o, [...splitLinks(signals, o.seriesLinks)]);
    const withChoice = owner({ [disc.discId]: choice });
    const sameShow: OwnerSnapshot = { ...withChoice, seriesLinks: new Map([[SPLIT, 'same-show' as const]]) };
    const holder = (cat: Catalogue) => cat.titles.flatMap((t) => cat.detail(t.id)!.seasons
      .filter((s) => s.discs.some((d) => d.copies.some((c) => c.discId === disc.discId))).map((s) => [t.id, s.id]));

    const split = decided(withChoice);
    expect(holder(split)).toEqual([['anilist:600~split', 'anilist:600#season']]);
    const undone = decided(sameShow);
    expect(holder(undone)).toEqual([['anilist:500', 'anilist:600#season']]);
    const today = built(withChoice, []);
    expect(everything(undone)).toEqual(everything(today));
    expect(today.titles.map((t) => [t.id, t.seasons])).toEqual([['anilist:500', 4]]);
    expect(today.detail('anilist:500')!.seasons.map((s) => [s.id, s.number])).toEqual(kilnIds.map((x, i) => [`${x}#season`, i + 1]));
    expect(today.detail('anilist:500')!.splitFrom).toBeNull();
  });

  it('a series with no split is unchanged', () => {
    const ember = (splits: string[]) => build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/S1D1'), ev('media5/Ember Blade/S2D1'), ev('media5/Ember Blade/S3D1'), ev('media5/Ember Blade/Ashfall')],
      matches: [
        filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1),
        filed('media5/Ember Blade/S2D1', 'anilist:120', 2, 1),
        filed('media5/Ember Blade/S3D1', 'anilist:450', 3, 1),
        filed('media5/Ember Blade/Ashfall', 'anilist:500', null, null),
      ],
      splitLinks: splits,
    });
    expect(everything(ember([SPLIT, linkKey('anilist:1', 'anilist:2')]))).toEqual(everything(ember([])));
    // keys that name real members but no real link: one prequel that isn't in the chain, one link reversed
    expect(everything(ember([linkKey('anilist:999', 'anilist:120'), linkKey('anilist:120', 'anilist:300')]))).toEqual(everything(ember([])));
    expect(ember([]).detail('anilist:300')!.seriesId).toBe('anilist:300');
  });

  it('a prequel that aired later keeps the original on the old id', () => {
    const original = entry('anilist:700', { english: 'Lumen Harbor' }, { year: 2014, relations: [{ type: 'PREQUEL', id: 'anilist:701', format: 'TV', startDate: 20160705 }] });
    const spinOff = entry('anilist:701', { english: 'Copper Wren Chronicle' }, { year: 2016, relations: [{ type: 'SEQUEL', id: 'anilist:700', format: 'TV', startDate: 20140702 }] });
    const cat = build({
      entries: [original, spinOff],
      evidence: [ev('media5/Lumen/D1'), ev('media5/Wren/D1')],
      matches: [filed('media5/Lumen/D1', 'anilist:700', 2, 1), filed('media5/Wren/D1', 'anilist:701', 1, 1)],
      splitLinks: [linkKey('anilist:701', 'anilist:700')],
    });
    expect(cat.titles.map((t) => [t.id, t.names.english])).toEqual([['anilist:701', 'Lumen Harbor'], ['anilist:701~split', 'Copper Wren Chronicle']]);
    const kept = cat.detail('anilist:701')!;
    const split = cat.detail('anilist:701~split')!;
    expect(kept.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:700#season', 2, 1]]);
    expect(split.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:701#season', 1, 1]]);
    expect(kept.related).toContainEqual(split.title);
    expect(split.related).toContainEqual(kept.title);
    expect(split.splitFrom).toEqual({ titleId: 'anilist:701', titleName: 'Lumen Harbor', key: 'anilist:701>anilist:700' });
    expect(kept.seriesId).toBe('anilist:701');
    expect(split.seriesId).toBe('anilist:701');
  });

  it('plain seasons go to the part that keeps the id', () => {
    const extra = ev('media5/Misc/Disc');
    const cat = kiln({
      evidence: [...kilnPaths.map((p) => ev(p)), extra],
      owner: owner({ [extra.discId]: { kind: 'title', titleId: 'anilist:500', season: 9, disc: 1 } }),
    });
    const kilnRoad = cat.detail('anilist:500')!;
    expect(kilnRoad.seasons.map((s) => s.id)).toContain('anilist:500#s9');
    for (const s of kilnRoad.seasons) expect([s.seasonNumber, s.part, s.joins]).toEqual([s.number, null, null]);
    expect(cat.detail('anilist:600~split')!.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.joins])).toEqual([
      ['anilist:600#season', 3, 1, null],
      ['anilist:601#season', 4, 2, { season: 1 }],
    ]);
  });

  it('joins is null across a split', () => {
    const cat = kiln();
    expect(cat.detail('anilist:600~split')!.seasons.find((s) => s.id === 'anilist:600#season')!.joins).toBeNull();
    expect(cat.detail('anilist:500')!.seasons.find((s) => s.id === 'anilist:501#season')!.joins).toEqual({ season: 1 });
  });

  it('an extras choice naming a display id stays in that title', () => {
    const cat = kiln(lone({ kind: 'extras', titleId: 'anilist:600~split', season: null }));
    expect(cat.titles.map((t) => t.id)).toEqual(['anilist:600~split']);
    expect(cat.detail('anilist:600~split')!.extras).toHaveLength(1);
  });

  it('TMDB and own titles carry their own id as seriesId', () => {
    const cat = build({ entries: [HARBOR], evidence: [ev('media5/Harbor Line/S2')], matches: [filed('media5/Harbor Line/S2', 'tmdb-tv:7', 2, 1)] });
    const detail = cat.detail('tmdb-tv:7')!;
    expect(detail.seriesId).toBe('tmdb-tv:7');
    expect(detail.splitFrom).toBeNull();
    expect(detail.seasons[0]!.prequelId).toBeNull();
  });
});

describe('series joins', () => {
  // Willow Gate (2016), its film (2018), then Willow Gate Season 2 (2020) in two cours: the film breaks the TV chain.
  const A = 'anilist:800';
  const MOVIE = 'anilist:801';
  const B = 'anilist:802';
  const B2 = 'anilist:803';
  const WA = entry(A, { english: 'Willow Gate', romaji: 'Willow Gate' }, {
    year: 2016, startDate: 20160401, episodes: 3, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: MOVIE, format: 'MOVIE', startDate: 20180301 }],
  });
  const WM = entry(MOVIE, { english: 'Willow Gate: The Movie', romaji: 'Willow Gate: The Movie' }, {
    kind: 'movie', format: 'MOVIE', year: 2018, startDate: 20180301,
    relations: [{ type: 'PREQUEL', id: A, format: 'TV', startDate: 20160401 }, { type: 'SEQUEL', id: B, format: 'TV', startDate: 20200401 }],
  });
  const WB = entry(B, { english: 'Willow Gate Season 2', romaji: 'Willow Gate Season 2' }, {
    year: 2020, startDate: 20200401, episodes: 3, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: MOVIE, format: 'MOVIE', startDate: 20180301 }],
  });
  const WB2 = entry(B2, { english: 'Willow Gate Season 2 Part 2', romaji: 'Willow Gate Season 2 Part 2' }, {
    year: 2020, startDate: 20201001, relations: [{ type: 'PREQUEL', id: B, format: 'TV', startDate: 20200401 }],
  });
  const WB_COURS = { ...WB, relations: [...WB.relations, { type: 'SEQUEL', id: B2, format: 'TV', startDate: 20201001 }] };
  const willowIndex: TmdbSeasonIndex = {
    get: (id) => ({ [A]: { tv: 40, season: 1 }, [B]: { tv: 40, season: 2 }, [B2]: { tv: 40, season: 2 } } as Record<string, { tv: number; season: number }>)[id] ?? null,
  };
  const JOIN = joinKey(A, B);
  const willow = (extra: Partial<Parameters<typeof build>[0]> = {}) => build({
    entries: [WA, WM, WB],
    evidence: [ev('media5/Willow/S1'), ev('media5/Willow/S2')],
    matches: [filed('media5/Willow/S1', A, 1, 1), filed('media5/Willow/S2', B, 1, 1)],
    tmdbSeasons: willowIndex,
    joinLinks: [JOIN],
    ...extra,
  });
  const everything = (cat: Catalogue, ids: readonly string[] = []) => ({
    titles: cat.titles,
    details: cat.titles.map((t) => cat.detail(t.id)),
    unsorted: cat.unsorted,
    hidden: cat.hidden,
    provisional: cat.provisional,
    aliases: ids.map((x) => [x, cat.aliasOf(x), cat.detail(x)]),
  });

  it('a join makes one title numbered through', () => {
    const cat = willow();
    expect(cat.titles.map((t) => [t.id, t.names.english, t.seasons])).toEqual([[A, 'Willow Gate', 2]]);
    const detail = cat.detail(A)!;
    expect(detail.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.part, s.seriesId])).toEqual([
      [`${A}#season`, 1, 1, null, A],
      [`${B}#season`, 1, 2, null, B],
    ]);
    expect(detail.related.map((t) => t.id)).toEqual([MOVIE]);
    expect(detail.joinedWith).toEqual({ titleName: 'Willow Gate Season 2', key: JOIN });
    expect(detail.seriesId).toBe(A);
    expect(detail.splitFrom).toBeNull();
    // across a join there is no single TV prequel to name, and no link to join as a part
    expect(detail.seasons.map((s) => [s.prequelId, s.joins])).toEqual([[null, null], [null, null]]);
  });

  it('a title that is not joined says so', () => {
    const cat = willow({ joinLinks: [] });
    expect(cat.titles.map((t) => t.id)).toEqual([A, B]);
    expect(cat.detail(A)!.joinedWith).toBeNull();
    expect(cat.detail(B)!.joinedWith).toBeNull();
    // on its own, B is numbered as the show numbers it: TMDB puts its first season on Season 2
    expect(cat.detail(B)!.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.seriesId])).toEqual([[`${B}#season`, 1, 2, B]]);
  });

  it('a split cour in B keeps its parts across the join', () => {
    const cat = willow({
      entries: [WA, WM, WB_COURS, WB2],
      evidence: [ev('media5/Willow/S1'), ev('media5/Willow/S2A'), ev('media5/Willow/S2B')],
      matches: [filed('media5/Willow/S1', A, 1, 1), filed('media5/Willow/S2A', B, 1, 1), filed('media5/Willow/S2B', B2, 2, 1)],
    });
    const detail = cat.detail(A)!;
    expect(detail.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.part, s.seriesId])).toEqual([
      [`${A}#season`, 1, 1, null, A],
      [`${B}#season`, 1, 2, 1, B],
      [`${B2}#season`, 2, 2, 2, B],
    ]);
    expect(detail.title.seasons).toBe(2);
    // the cour's own link still offers to join Season 2
    expect(detail.seasons[2]!.joins).toEqual({ season: 2 });
    expect(detail.seasons[2]!.prequelId).toBe(B);
  });

  it('stored choices land in the same member', () => {
    const lone = ev('media5/Misc/Disc');
    const choice = (titleId: string, season: number) => willow({
      evidence: [ev('media5/Willow/S1'), lone], matches: [filed('media5/Willow/S1', A, 1, 1)],
      owner: owner({ [lone.discId]: { kind: 'title', titleId, season, disc: 2 } }),
    });
    const holder = (cat: Catalogue) => cat.titles.flatMap((t) => cat.detail(t.id)!.seasons
      .filter((s) => s.discs.some((d) => d.copies.some((c) => c.discId === lone.discId))).map((s) => [t.id, s.id, s.number, s.seasonNumber]));
    expect(holder(choice(B, 1))).toEqual([[A, `${B}#season`, 1, 2]]);
    // the same choice before the join names the same member
    expect(holder(build({ entries: [WA, WM, WB], evidence: [ev('media5/Willow/S1'), lone], matches: [filed('media5/Willow/S1', A, 1, 1)],
      owner: owner({ [lone.discId]: { kind: 'title', titleId: B, season: 1, disc: 2 } }), tmdbSeasons: willowIndex }))).toEqual([[B, `${B}#season`, 1, 2]]);
    // A's own place 1 stays A's season
    expect(holder(choice(A, 1))).toEqual([[A, `${A}#season`, 1, 1]]);
    // a plain season of B is read as the joined Season 2, B's own season
    expect(holder(choice(B, 2))).toEqual([[A, `${B}#season`, 1, 2]]);
    // kept as filed, it keeps B's raw id in its season id
    const kept = willow({
      evidence: [ev('media5/Willow/S1'), lone], matches: [filed('media5/Willow/S1', A, 1, 1)],
      owner: { ...owner({ [lone.discId]: { kind: 'title', titleId: B, season: 2, disc: 2 } }), keepAsFiled: new Set([lone.discId]) },
    });
    expect(holder(kept)).toEqual([[A, `${B}#s2`, 2, 2]]);
    expect(kept.detail(A)!.seasons.find((s) => s.id === `${B}#s2`)!.seriesId).toBe(B);
  });

  it('a plain season read into a split cour leaves the joined labels in parts', () => {
    // Willow Gate's Season 2 aired in two cours of three; a box filed as plain Season 2 of Willow Gate covers both
    const cours = [WA, WM, WB_COURS, { ...WB2, episodes: 3, runtimeMin: 24 }];
    const box = [1, 2].map((n) => ev(`media5/Willow/S2 Vol ${n}`, { playlists: THREE_EPISODES }));
    const cat = willow({
      entries: cours, evidence: [ev('media5/Willow/S1'), ...box], matches: [filed('media5/Willow/S1', A, 1, 1)],
      owner: owner(Object.fromEntries(box.map((d, i) => [d.discId, { kind: 'title', titleId: A, season: 2, disc: i + 1 }]))),
    });
    expect(cat.rereadings.map((r) => [r.discId, r.target, r.reason, r.automatic])).toEqual([
      [box[0]!.discId, { seriesId: B, place: 1 }, 'plain-season', true],
      [box[1]!.discId, { seriesId: B, place: 2 }, 'plain-season', true],
    ]);
    expect(cat.detail(A)!.seasons.map((s) => [s.id, s.seasonNumber, s.part, s.discs.map((d) => [d.number, d.rereadReason])])).toEqual([
      [`${A}#season`, 1, null, [[1, null]]],
      [`${B}#season`, 2, 1, [[1, 'Filed as Season 2 of Willow Gate']]],
      [`${B2}#season`, 2, 2, [[2, 'Filed as Season 2 of Willow Gate']]],
    ]);
  });

  it('B\'s id is an alias', () => {
    const cat = willow();
    expect(cat.aliasOf(B)).toBe(A);
    expect(cat.aliasOf(A)).toBeNull();
    expect(cat.aliasOf(MOVIE)).toBeNull();
    expect(cat.aliasOf('anilist:999')).toBeNull();
    expect(cat.detail(B)).toEqual(cat.detail(A));
    expect(willow({ joinLinks: [] }).aliasOf(B)).toBeNull();
  });

  it('the film keeps its own title and is listed under Related', () => {
    const cat = willow({
      evidence: [ev('media5/Willow/S1'), ev('media5/Willow/S2'), ev('media5/Willow/Movie')],
      matches: [filed('media5/Willow/S1', A, 1, 1), filed('media5/Willow/S2', B, 1, 1), filed('media5/Willow/Movie', MOVIE, null, null)],
    });
    expect(cat.titles.map((t) => t.id)).toEqual([A, MOVIE]);
    expect(cat.detail(A)!.related).toEqual([cat.titles.find((t) => t.id === MOVIE)]);
  });

  it('no join, no change', () => {
    const ids = [A, MOVIE, B, 'anilist:300', 'anilist:120'];
    const none = everything(willow({ joinLinks: [] }), ids);
    // keys that name no join link: reversed, between members of one series, to an entry that is not a root, unknown ids
    const bogus = [joinKey(B, A), joinKey(A, MOVIE), joinKey(MOVIE, B), joinKey('anilist:1', 'anilist:2'), `${A}>${B}`, 'nonsense'];
    expect(everything(willow({ joinLinks: bogus }), ids)).toEqual(none);
    // a library with no join link at all is the same with or without join keys
    const ember = (joins: string[]) => build({
      entries: [S3, FILM, S1, S2],
      evidence: [ev('media5/Ember Blade/S1D1'), ev('media5/Ember Blade/S2D1'), ev('media5/Ember Blade/Ashfall')],
      matches: [filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1), filed('media5/Ember Blade/S2D1', 'anilist:120', 2, 1), filed('media5/Ember Blade/Ashfall', 'anilist:500', null, null)],
      joinLinks: joins,
    });
    expect(everything(ember([JOIN, joinKey('anilist:300', 'anilist:450')]), ids)).toEqual(everything(ember([]), ids));
  });

  it('separate restores today\'s catalogue exactly', () => {
    const entries = new Map([WA, WM, WB].map((en) => [en.id, en]));
    const signals = joinLinks(anilistSeries(entries), entries, willowIndex, new Set());
    const lone = ev('media5/Misc/Disc');
    const withChoice = owner({ [lone.discId]: { kind: 'title', titleId: B, season: 1, disc: 2 } });
    const separate: OwnerSnapshot = { ...withChoice, seriesJoins: new Map([[JOIN, 'separate' as const]]) };
    const built = (o: OwnerSnapshot, joins: readonly string[]) => willow({
      evidence: [ev('media5/Willow/S1'), ev('media5/Willow/S2'), lone], owner: o, joinLinks: joins,
    });
    const decided = (o: OwnerSnapshot) => built(o, [...joinedLinks(signals, o.seriesJoins)]);
    const ids = [A, B, MOVIE];

    const joined = decided(withChoice);
    expect(joined.titles.map((t) => t.id)).toEqual([A]);
    const undone = decided(separate);
    const today = built(withChoice, []);
    expect(everything(undone, ids)).toEqual(everything(today, ids));
    expect(today.titles.map((t) => [t.id, t.seasons])).toEqual([[A, 1], [B, 1]]);
    expect(today.detail(B)!.seasons.map((s) => [s.id, s.number, s.seasonNumber, s.discs.length])).toEqual([[`${B}#season`, 1, 2, 2]]);
  });

  it('a join never stitches a spin-off back into the series it was split from', () => {
    // Kiln Road's sequel Tide Bell is split off; a key naming Kiln Road's last season and Tide Bell joins nothing
    const K1 = entry('anilist:900', { english: 'Kiln Road' }, { year: 2010, startDate: 20100401, relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: 20200401 }] });
    const T1 = entry('anilist:901', { english: 'Tide Bell Academy' }, { year: 2020, startDate: 20200401, relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: 20100401 }] });
    const make = (joins: string[]) => build({
      entries: [K1, T1], evidence: [ev('media5/Kiln/K1'), ev('media5/Kiln/T1')],
      matches: [filed('media5/Kiln/K1', 'anilist:900', 1, 1), filed('media5/Kiln/T1', 'anilist:901', 2, 1)],
      splitLinks: [linkKey('anilist:900', 'anilist:901')], joinLinks: joins,
    });
    expect(everything(make([joinKey('anilist:900', 'anilist:901'), joinKey('anilist:900', 'anilist:901~split')]), ['anilist:901~split']))
      .toEqual(everything(make([]), ['anilist:901~split']));
    expect(make([]).titles.map((t) => t.id)).toEqual(['anilist:900', 'anilist:901~split']);
  });
});

describe('editions', () => {
  // Paper Kite: one AniList season of 12 episodes, kept as a US 2-disc set the owner filed and a Japanese 6-volume set
  // the matcher filed.
  const KITE = entry('anilist:990', { english: 'Paper Kite' }, { year: 2020, episodes: 12, runtimeMin: 24 });
  /** `n` 24-minute episodes, numbered from `from` in their playlist ids. */
  const eps = (n: number, from = 1): Playlist[] => Array.from({ length: n }, (_, i) => pl(String(from + i).padStart(5, '0'), 24, [String(from + i).padStart(5, '0')]));
  const us = [1, 2].map((n) => ev(`media1/Paper Kite US/Disc ${n}`, {
    playlists: eps(6), discTitles: [{ lang: 'eng', name: 'Paper Kite' }], languages: { audio: ['eng', 'jpn'], subtitles: ['eng'] },
  }));
  const jp = [1, 2, 3, 4, 5, 6].map((n) => ev(`media2/Paper Kite Vol.1-6/Vol.${n}`, {
    playlists: eps(2), discTitles: [{ lang: 'jpn', name: 'ペーパーカイト' }], languages: { audio: ['jpn'], subtitles: ['jpn'] },
  }));
  const usKey = `set:${us[0]!.discId}`;
  const jpKey = `set:${jp[0]!.discId}`;
  const usChoices = Object.fromEntries(us.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1 } as OwnerChoice]));
  const firstSeen = Object.fromEntries([...us.map((d) => [d.discId, 1000]), ...jp.map((d) => [d.discId, 2000])]);
  const kite = (extra: Partial<Parameters<typeof build>[0]> = {}) => build({
    entries: [KITE], evidence: [...us, ...jp], matches: jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)),
    owner: owner(usChoices), firstSeen, ...extra,
  });
  const ranges = (s: { discs: readonly { label: string; episodes: { first: number; last: number } | null }[] }) =>
    s.discs.map((d) => [d.label, d.episodes?.first ?? null, d.episodes?.last ?? null]);
  const shownOf = (s: { editions: readonly { key: string; preferred: boolean; shown: boolean; discCount: number }[] }) =>
    s.editions.map((e) => [e.key, e.discCount, e.preferred, e.shown]);

  /** Paper Kite Vol.1-3 in folders of their own, and its 特典 disc in its own folder, filed by the matcher as disc 1. */
  const flatVolumes = (): Parameters<typeof build>[0] => {
    const vols = [1, 2, 3].map((n) => ev(`media3/Paper Kite Vol.${n}/BD`, { fingerprint: `FV${n}`, playlists: eps(2, 2 * n - 1) }));
    const bonus = ev('media3/Paper Kite 特典/BD', { fingerprint: 'FVB', playlists: [pl('00001', 24, ['00001'])] });
    return {
      entries: [{ ...KITE, episodes: 6 }], evidence: [...vols, bonus],
      matches: [...vols.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), filed(bonus.path, 'anilist:990', 1, 1)],
      firstSeen: Object.fromEntries([...vols.map((d, i) => [d.discId, i]), [bonus.discId, 9]]),
    };
  };
  /** Lantern Night: an unnumbered feature disc and a Special Features disc beside it, both matched as discs. */
  const filmWithSpecials = (): Parameters<typeof build>[0] => {
    const feature = ev('media4/Lantern Night/Feature', { fingerprint: 'FLF', playlists: [pl('00001', 110, ['00001'])] });
    const specials = ev('media4/Lantern Night/Special Features', { fingerprint: 'FLS', playlists: [pl('00001', 12, ['00001']), pl('00002', 9, ['00002'])] });
    return {
      entries: [entry('tmdb-movie:77', { english: 'Lantern Night' })], evidence: [feature, specials],
      matches: [filed(feature.path, 'tmdb-movie:77', null, null), filed(specials.path, 'tmdb-movie:77', null, null)],
      firstSeen: { [feature.discId]: 1, [specials.discId]: 2 },
    };
  };

  /** The whole catalogue a client can read: every title, detail, Unsorted, Hidden, provisional series and re-readings. */
  const whole = (cat: Catalogue) => ({
    titles: cat.titles, details: cat.titles.map((t) => cat.detail(t.id)), unsorted: cat.unsorted, hidden: cat.hidden,
    provisional: cat.provisional, rereadings: cat.rereadings,
  });

  it('one set, no change', () => {
    const kilnSeasons: TmdbSeasonIndex = {
      get: (x) => ({ 'anilist:900': { tv: 50, season: 1 }, 'anilist:901': { tv: 50, season: 1 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
    };
    const r1 = entry('anilist:900', { english: 'Kiln Road' }, { year: 2010, episodes: 6, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: null }] });
    const r2 = entry('anilist:901', { english: 'Kiln Road Part 2' }, { year: 2011, episodes: 8, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: null }] });
    const box = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, { playlists: eps(2) }));
    const quiet = entry('tmdb-tv:8', { english: 'Quiet Orchard' }, { seasons: [{ number: 1, episodes: 6, runtimeMin: 24 }] });
    const hit: DiscDbHit = { title: 'Quiet Orchard', year: null, kind: 'series', tmdbId: '8', season: 1, episodes: [1, 2, 3].map((n) => ({ playlist: `0000${n}`, season: 1, episode: n, name: null })) };
    const saga: OwnTitle = { id: 'own:7a', kind: 'series', name: 'Home Saga', seasons: 2 };
    const inputs: Parameters<typeof build>[0][] = [
      // a chain with a film, Ember Blade, with copies on two drives, a bonus disc and Unsorted, Hidden and Music discs
      {
        entries: [S3, FILM, S1, S2],
        evidence: [
          ev('media5/Ember Blade/S1D1', { fingerprint: 'FPE1', playlists: THREE_EPISODES }),
          ev('media6-dl/Ember.Blade/S1D1', { fingerprint: 'FPE1', playlists: THREE_EPISODES }),
          ev('media5/Ember Blade/S2D1'), ev('media5/Ember Blade/S3D1'), ev('media5/Ember Blade/S3 Bonus'), ev('media5/Ember Blade/Ashfall'),
          ev('media5/Loose/A'), ev('media5/Loose/B'), ev('Music/[2024.05.01] Fictive Band - Night Tour [CD+BD]/BD'),
        ],
        matches: [
          filed('media5/Ember Blade/S1D1', 'anilist:300', 1, 1), filed('media6-dl/Ember.Blade/S1D1', 'anilist:300', 1, 1),
          filed('media5/Ember Blade/S2D1', 'anilist:120', 2, 1), filed('media5/Ember Blade/S3D1', 'anilist:450', 3, 1),
          filed('media5/Ember Blade/S3 Bonus', 'anilist:450', 3, null, true), filed('media5/Ember Blade/Ashfall', 'anilist:500', null, null),
          { discId: id('media5/Loose/A'), status: 'unsorted', reason: 'no-title', suggestions: ['anilist:300'] },
          { discId: id('Music/[2024.05.01] Fictive Band - Night Tour [CD+BD]/BD'), status: 'music', group: 'Music/[2024.05.01] Fictive Band - Night Tour [CD+BD]', name: 'Night Tour' },
        ],
        owner: owner({ [id('media5/Loose/B')]: { kind: 'hidden' } }),
        downloadRoots: ['media6-dl'],
      },
      // a box re-read across two parts
      { entries: [r1, r2], evidence: box, matches: [], owner: owner(Object.fromEntries(box.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:900', season: 1, disc: i + 1 } as OwnerChoice]))), tmdbSeasons: kilnSeasons },
      // TheDiscDB for one disc, the guess for the other; an own series; a TMDB film
      {
        entries: [quiet, entry('tmdb-movie:44', { english: 'Lantern Night' })],
        evidence: [
          ev('media3/Quiet Orchard/D1', { fingerprint: 'FQ1', playlists: THREE_EPISODES }), ev('media3/Quiet Orchard/D2', { fingerprint: 'FQ2', playlists: THREE_EPISODES }),
          ev('media3/Home Saga/S2 D1'), ev('media4/Lantern Night/BD'),
        ],
        matches: [filed('media3/Quiet Orchard/D1', 'tmdb-tv:8', 1, 1), filed('media3/Quiet Orchard/D2', 'tmdb-tv:8', 1, 2), filed('media4/Lantern Night/BD', 'tmdb-movie:44', null, null)],
        owner: owner({ [id('media3/Home Saga/S2 D1')]: { kind: 'title', titleId: saga.id, season: 2, disc: 1 } }, [saga]),
        discdb: { FQ1: hit },
      },
      // the Japanese set of Paper Kite alone, volumes arriving one by one
      { entries: [KITE], evidence: jp, matches: jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), firstSeen: Object.fromEntries(jp.map((d, i) => [d.discId, i])) },
      // flat volumes, one per top-level folder, and a bonus disc in its own folder the matcher numbered as Vol.1
      flatVolumes(),
      // an unnumbered film with a Special Features folder beside its feature
      filmWithSpecials(),
    ];
    // apart from each title's offers, which only editions give: a lone edition's facts, checked below
    const noOffers = (t: TitleSummary): TitleSummary => {
      const { offers: _offers, ...rest } = t;
      return rest;
    };
    const wholeWithoutOffers = (cat: Catalogue) => {
      const w = whole(cat);
      return { ...w, titles: w.titles.map(noOffers), details: w.details.map((d) => d && { ...d, title: noOffers(d.title), related: d.related.map(noOffers) }) };
    };
    for (const input of inputs) {
      const on = build(input);
      const off = build({ ...input, editions: false });
      expect(wholeWithoutOffers(on)).toStrictEqual(wholeWithoutOffers(off));
      expect(whole(off).titles.filter((t) => t.offers !== undefined)).toEqual([]);
      for (const t of on.titles) for (const s of on.detail(t.id)!.seasons) expect(s.editions).toEqual([]);
    }
    expect(inputs.map((input) => build(input).titles.filter((t) => t.offers !== undefined).map((t) => [t.id, t.offers]))).toEqual([
      [], [], [], [['anilist:990', [{ audio: ['jpn'], subtitles: ['jpn'], country: 'JP' }]]], [], [],
    ]);
    // the one visible change: each disc row's episode range
    const quietOn = build(inputs[2]!);
    expect(ranges(quietOn.detail('tmdb-tv:8')!.seasons[0]!)).toEqual([['Disc 1', 1, 3], ['Disc 2', 4, 6]]);
    const boxOn = build(inputs[1]!);
    expect(boxOn.detail('anilist:900')!.seasons.map(ranges)).toEqual([
      [['Disc 1', 1, 2], ['Disc 2', 3, 4], ['Disc 3', 5, 6]],
      [['Disc 4', 1, 2], ['Disc 5', 3, 4], ['Disc 6', 5, 6], ['Disc 7', 7, 8]],
    ]);
  });

  it('a second release of an anime season', () => {
    const season = kite().detail('anilist:990')!.seasons[0]!;
    expect(shownOf(season)).toEqual([[jpKey, 6, true, true], [usKey, 2, false, false]]);
    expect(season.editions.map((e) => [e.region, e.languages, e.label])).toEqual([
      ['JP', { audio: ['jpn'], subtitles: ['jpn'] }, 'Japan · 6 discs'],
      ['US', { audio: ['eng', 'jpn'], subtitles: ['eng'] }, 'US · 2 discs'],
    ]);
    // the Japanese set's discs are named by volume, so their rows read like the box
    expect(ranges(season)).toEqual([1, 2, 3, 4, 5, 6].map((n) => [`Vol.${n}`, 2 * n - 1, 2 * n]));
    expect(season.discs.flatMap((d) => d.copies.map((c) => c.discId))).toEqual(jp.map((d) => d.discId));
    expect(season.episodes!.map((e) => [e.number, e.discId])).toEqual(jp.flatMap((d) => [1, 2].map(() => d.discId)).map((discId, i) => [i + 1, discId]));
    const cat = kite();
    expect(us.map((d) => cat.editionOf(d.discId))).toEqual([usKey, usKey]);
    expect(jp.map((d) => cat.editionOf(d.discId))).toEqual(jp.map(() => jpKey));
    // the title counts every edition's discs
    expect(cat.titles[0]!.discs).toBe(8);
    // with editions off, the two sets collide as they did before: Vol.1 and Disc 1 are copies of one slot
    const off = kite({ editions: false }).detail('anilist:990')!.seasons[0]!;
    expect(off.editions).toEqual([]);
    expect(off.discs.map((d) => d.copies.length)).toEqual([2, 2, 1, 1, 1, 1]);
  });

  describe('offers', () => {
    const offersOf = (cat: Catalogue, titleId: string) => cat.titles.find((t) => t.id === titleId)?.offers;

    it('sends each edition of a season with its own languages and country', () => {
      expect(offersOf(kite(), 'anilist:990')).toEqual([
        { audio: ['eng', 'jpn'], subtitles: ['eng'], country: 'US' },
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
      ]);
    });

    it("sends each season's lone edition, with its country", () => {
      const lantern = entry('tmdb-tv:31', { english: 'Lantern Road' }, { seasons: [1, 2].map((n) => ({ number: n, episodes: 3, runtimeMin: 24 })) });
      const s1 = ev('media3/Lantern Road S1/Disc 1', { playlists: THREE_EPISODES, discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } });
      const s2 = ev('media3/Lantern Road S2/Disc 1', { playlists: THREE_EPISODES, discTitles: [{ lang: 'eng', name: 'x' }], languages: { audio: ['eng'], subtitles: ['eng', 'spa'] } });
      const cat = build({ entries: [lantern], evidence: [s1, s2], matches: [filed(s1.path, 'tmdb-tv:31', 1, 1), filed(s2.path, 'tmdb-tv:31', 2, 1)] });
      expect(cat.detail('tmdb-tv:31')!.seasons.map((s) => s.editions)).toEqual([[], []]);
      expect(offersOf(cat, 'tmdb-tv:31')).toEqual([
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
        { audio: ['eng'], subtitles: ['eng', 'spa'], country: 'US' },
      ]);
    });

    it('sends two editions with the same facts once', () => {
      const reissue = [1, 2].map((n) => ev(`media3/Paper Kite US Reissue/Disc ${n}`, {
        playlists: eps(6), discTitles: [{ lang: 'eng', name: 'Paper Kite' }], languages: { audio: ['eng', 'jpn'], subtitles: ['eng'] },
      }));
      const cat = kite({
        evidence: [...us, ...jp, ...reissue],
        matches: [...jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), ...reissue.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1))],
        firstSeen: { ...firstSeen, ...Object.fromEntries(reissue.map((d) => [d.discId, 3000])) },
      });
      expect(cat.detail('anilist:990')!.seasons[0]!.editions).toHaveLength(3);
      expect(offersOf(cat, 'anilist:990')).toEqual([
        { audio: ['eng', 'jpn'], subtitles: ['eng'], country: 'US' },
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
      ]);
    });

    it("takes a season's extras disc into its edition and leaves the title's own extras out", () => {
      const v = 'media5/Ember Blade';
      const cat = build({
        entries: [S3, FILM, S1, S2],
        evidence: [
          ev(`${v}/S1D1`, { discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } }),
          ev(`${v}/S1 Extras`, { languages: { audio: ['jpn'], subtitles: ['eng'] } }),
          ev(`${v}/Series Extras`, { languages: { audio: ['fra'], subtitles: ['fra'] } }),
        ],
        matches: [filed(`${v}/S1D1`, 'anilist:300', 1, 1), filed(`${v}/S1 Extras`, 'anilist:300', 1, null, true)],
        owner: owner({ [id(`${v}/Series Extras`)]: { kind: 'extras', titleId: 'anilist:300', season: null } }),
      });
      expect(cat.detail('anilist:300')!.extras).toHaveLength(1);
      expect(offersOf(cat, 'anilist:300')).toEqual([{ audio: ['jpn'], subtitles: ['jpn', 'eng'], country: 'JP' }]);
    });

    it('sends none for a music title', () => {
      const group = 'Music/[2024.05.01] Fictive Band - Night Tour [CD+BD]';
      const cat = build({
        entries: [], evidence: [ev(`${group}/BD`, { discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: [] } })],
        matches: [{ discId: id(`${group}/BD`), status: 'music', group, name: 'Night Tour' }],
      });
      const music = cat.titles.find((t) => t.kind === 'music')!;
      expect(music).toBeDefined();
      expect(music.offers).toBeUndefined();
    });

    it('never sends a code that names no language; keeps an offer with only a country, drops one with neither', () => {
      const show = (n: number) => entry(`tmdb-tv:4${n}`, { english: `Moss Harbour ${n}` }, { seasons: [{ number: 1, episodes: 3, runtimeMin: 24 }] });
      const discs = [
        ev('media6/Moss Harbour 1/BD', { playlists: THREE_EPISODES, languages: { audio: ['und', 'jpn', 'zxx'], subtitles: ['mis', 'mul', 'eng'] } }),
        ev('media6/Moss Harbour 2/BD', { playlists: THREE_EPISODES, discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['und'], subtitles: ['zxx'] } }),
        ev('media6/Moss Harbour 3/BD', { playlists: THREE_EPISODES, languages: { audio: ['und', 'mul'], subtitles: ['mis'] } }),
      ];
      const cat = build({ entries: [1, 2, 3].map(show), evidence: discs, matches: discs.map((d, i) => filed(d.path, `tmdb-tv:4${i + 1}`, 1, 1)) });
      expect(offersOf(cat, 'tmdb-tv:41')).toEqual([{ audio: ['jpn'], subtitles: ['eng'], country: null }]);
      expect(offersOf(cat, 'tmdb-tv:42')).toEqual([{ audio: [], subtitles: [], country: 'JP' }]);
      expect(offersOf(cat, 'tmdb-tv:43')).toBeUndefined();
    });

    it('sends two editions with the same languages in another order once, in the first one\'s order', () => {
      const flipped = us.map((_d, i) => ev(`media3/Paper Kite US Reissue/Disc ${i + 1}`, { playlists: eps(6), discTitles: [{ lang: 'eng', name: 'Paper Kite' }], languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] } }));
      const cat = kite({
        evidence: [...us, ...jp, ...flipped],
        matches: [...jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), ...flipped.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1))],
        firstSeen: { ...firstSeen, ...Object.fromEntries(flipped.map((d) => [d.discId, 3000])) },
      });
      expect(cat.detail('anilist:990')!.seasons[0]!.editions).toHaveLength(3);
      expect(offersOf(cat, 'anilist:990')).toEqual([
        { audio: ['eng', 'jpn'], subtitles: ['eng'], country: 'US' },
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
      ]);
    });

    it("reads one edition tag in two seasons as each season's own edition", () => {
      const show = entry('tmdb-tv:31', { english: 'Lantern Road' }, { seasons: [1, 2].map((n) => ({ number: n, episodes: 3, runtimeMin: 24 })) });
      const box1 = ev('media3/Lantern Road Box/S1', { playlists: THREE_EPISODES, discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } });
      const box2 = ev('media3/Lantern Road Box/S2', { playlists: THREE_EPISODES, languages: { audio: ['eng'], subtitles: ['fra'] } });
      const other1 = ev('media4/Lantern Road/S1', { playlists: THREE_EPISODES, languages: { audio: ['spa'], subtitles: ['spa'] } });
      const other2 = ev('media4/Lantern Road/S2', { playlists: THREE_EPISODES, languages: { audio: ['ita'], subtitles: ['ita'] } });
      const at = (season: number, key?: string): OwnerChoice => ({ kind: 'title', titleId: 'tmdb-tv:31', season, disc: 1, ...(key !== undefined ? { edition: { key } } : {}) });
      const cat = build({
        entries: [show], evidence: [box1, box2, other1, other2], matches: [],
        owner: owner({ [box1.discId]: at(1, 'BOX'), [box2.discId]: at(2, 'BOX'), [other1.discId]: at(1), [other2.discId]: at(2) }),
        firstSeen: { [other1.discId]: 5, [other2.discId]: 5 },
      });
      const boxIn = cat.detail('tmdb-tv:31')!.seasons.map((s) => s.editions.find((e) => e.key === 'BOX')!);
      expect(boxIn.map((e) => [e.languages, e.region])).toEqual([[{ audio: ['jpn'], subtitles: ['jpn'] }, 'JP'], [{ audio: ['eng'], subtitles: ['fra'] }, 'US']]);
      expect(offersOf(cat, 'tmdb-tv:31')).toEqual([
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
        { audio: ['spa'], subtitles: ['spa'], country: null },
        { audio: ['eng'], subtitles: ['fra'], country: 'US' },
        { audio: ['ita'], subtitles: ['ita'], country: null },
      ]);
      // a filter on the second season's facts marks its own box
      const filteredDetail = build({
        entries: [show], evidence: [box1, box2, other1, other2], matches: [],
        owner: owner({ [box1.discId]: at(1, 'BOX'), [box2.discId]: at(2, 'BOX'), [other1.discId]: at(1), [other2.discId]: at(2) }),
        firstSeen: { [other1.discId]: 5, [other2.discId]: 5 }, editionFilters: () => ({ audio: 'eng' }),
      }).detail('tmdb-tv:31')!;
      expect(filteredDetail.seasons.map((s) => s.editions.map((e) => [e.key, e.matches]))).toEqual([
        [['BOX', false], [`set:${other1.discId}`, false]],
        [['BOX', true], [`set:${other2.discId}`, false]],
      ]);
    });

    it('prefers and orders a key used in two seasons by each season\'s own discs', () => {
      // the box's Season 1 disc came first and its Season 2 disc last; neither season has a US set, so each season
      // prefers its first-seen edition and lists the rest as they came
      const show = entry('tmdb-tv:31', { english: 'Lantern Road' }, { seasons: [1, 2].map((n) => ({ number: n, episodes: 3, runtimeMin: 24 })) });
      const box1 = ev('media3/Lantern Road Box/S1', { playlists: THREE_EPISODES, languages: { audio: ['spa'], subtitles: [] } });
      const box2 = ev('media3/Lantern Road Box/S2', { playlists: THREE_EPISODES, languages: { audio: ['spa'], subtitles: [] } });
      const other1 = ev('media4/Lantern Road/S1', { playlists: THREE_EPISODES, languages: { audio: ['ita'], subtitles: [] } });
      const other2 = ev('media4/Lantern Road/S2', { playlists: THREE_EPISODES, languages: { audio: ['ita'], subtitles: [] } });
      const at = (season: number, key?: string): OwnerChoice => ({ kind: 'title', titleId: 'tmdb-tv:31', season, disc: 1, ...(key !== undefined ? { edition: { key } } : {}) });
      const cat = build({
        entries: [show], evidence: [box1, box2, other1, other2], matches: [],
        owner: owner({ [box1.discId]: at(1, 'BOX'), [box2.discId]: at(2, 'BOX'), [other1.discId]: at(1), [other2.discId]: at(2) }),
        firstSeen: { [box1.discId]: 1, [other1.discId]: 5, [other2.discId]: 5, [box2.discId]: 9 },
      });
      expect(cat.detail('tmdb-tv:31')!.seasons.map((s) => s.editions.map((e) => [e.key, e.preferred, e.shown]))).toEqual([
        [['BOX', true, true], [`set:${other1.discId}`, false, false]],
        [[`set:${other2.discId}`, true, true], ['BOX', false, false]],
      ]);
    });

    it('reads a disc filed in two titles by each title\'s own edition', () => {
      // Lantern Road Vol.5 is listed in Season 2 and again in another title; Vol.6, in Season 2 only, is in English
      const vols = lrVols().map((d, i) => ({ ...d, languages: { audio: [i === 5 ? 'eng' : 'jpn'], subtitles: [] } }));
      const tide = entry('tmdb-tv:77', { english: 'Tide Pool Diaries' }, { seasons: [{ number: 1, episodes: 3, runtimeMin: 24 }] });
      const listings = [{ titleId: LR_ONE, season: 2, playlistId: null, episodes: { from: 1, to: 3 } }, { titleId: 'tmdb-tv:77', season: 1, playlistId: null, episodes: { from: 1, to: 3 } }];
      const cat = build({ matches: [], entries: [LR1, LR2, tide], evidence: vols, owner: { ...owner(lrByVolume(vols)), discListings: new Map([[vols[4]!.discId, listings]]) } });
      expect(cat.detail('tmdb-tv:77')!.seasons[0]!.discs.map((d) => d.copies[0]!.discId)).toEqual([vols[4]!.discId]);
      expect(offersOf(cat, 'tmdb-tv:77')).toEqual([{ audio: ['jpn'], subtitles: [], country: null }]);
      expect(offersOf(cat, LR_ONE)).toEqual([{ audio: ['jpn'], subtitles: [], country: null }, { audio: ['jpn', 'eng'], subtitles: [], country: null }]);
    });

    it('sends none for an edition with no known languages and no country', () => {
      const cat = build({ entries: [S3, FILM, S1, S2], evidence: [ev('media5/Ashfall/BD')], matches: [filed('media5/Ashfall/BD', 'anilist:500', null, null)] });
      expect(cat.titles.find((t) => t.id === 'anilist:500')).toBeDefined();
      expect(offersOf(cat, 'anilist:500')).toBeUndefined();
    });
  });

  describe('a detail asked for with filters', () => {
    const matchesOf = (s: { editions: readonly { key: string; shown: boolean; matches?: boolean }[] }) =>
      s.editions.map((e) => [e.key, e.shown, e.matches]);
    const filtered = (filters: OfferFilters, extra: Partial<Parameters<typeof build>[0]> = {}) =>
      kite({ editionFilters: (t) => (t === 'anilist:990' ? filters : null), ...extra }).detail('anilist:990')!.seasons[0]!;

    it('keeps the preferred edition when it matches, and marks every edition', () => {
      expect(matchesOf(filtered({ country: 'JP' }))).toEqual([[jpKey, true, true], [usKey, false, false]]);
    });

    it('shows the first matching edition when the preferred one does not match', () => {
      const season = filtered({ audio: 'eng' });
      expect(matchesOf(season)).toEqual([[jpKey, false, false], [usKey, true, true]]);
      expect(season.discs.flatMap((d) => d.copies.map((c) => c.discId))).toEqual(us.map((d) => d.discId));
      // the preferred edition stays the preferred one
      expect(season.editions.map((e) => e.preferred)).toEqual([true, false]);
    });

    it('shows the preferred edition when none matches', () => {
      expect(matchesOf(filtered({ country: 'FR' }))).toEqual([[jpKey, true, false], [usKey, false, false]]);
    });

    it('needs one edition to meet every filter: two filters met by different editions match none', () => {
      // Japanese subtitles are on the Japanese set, the US country on the other
      expect(matchesOf(filtered({ subtitles: 'jpn', country: 'US' }))).toEqual([[jpKey, true, false], [usKey, false, false]]);
    });

    it("overrides a person's pick that does not match, for this detail only", () => {
      expect(matchesOf(filtered({ country: 'JP' }, { editionPick: () => usKey }))).toEqual([[jpKey, true, true], [usKey, false, false]]);
      // a pick that matches stays shown
      expect(matchesOf(filtered({ audio: 'jpn' }, { editionPick: () => usKey }))).toEqual([[jpKey, false, true], [usKey, true, true]]);
      // without filters the pick is shown as before
      expect(matchesOf(kite({ editionPick: () => usKey }).detail('anilist:990')!.seasons[0]!)).toEqual([[jpKey, false, undefined], [usKey, true, undefined]]);
    });

    it('sets no matches field without filters, nor for another title', () => {
      for (const season of [kite().detail('anilist:990')!.seasons[0]!, kite({ editionFilters: () => null }).detail('anilist:990')!.seasons[0]!]) {
        expect(season.editions.every((e) => !('matches' in e))).toBe(true);
      }
    });

    describe('made from the built catalogue (withEditionFilters)', () => {
      type Input = Parameters<typeof build>[0];
      /** The made detail equals the whole build's, and the detail it was made from is left as it was. */
      const same = (input: Input, titleId: string, filters: OfferFilters, pick?: string): TitleDetail => {
        const shared = build(input);
        const base = pick !== undefined ? build({ ...input, editionPick: () => pick }).detail(titleId)! : shared.detail(titleId)!;
        const before = structuredClone(base);
        const made = withEditionFilters(base, filters, (seasonId, key) => shared.seasonEdition(titleId, seasonId, key));
        const whole = build({ ...input, editionFilters: () => filters, ...(pick !== undefined ? { editionPick: () => pick } : {}) }).detail(titleId)!;
        expect(made).toEqual(whole);
        expect(base).toEqual(before);
        return made;
      };
      const kiteInput = (): Input => ({ entries: [KITE], evidence: [...us, ...jp], matches: jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), owner: owner(usChoices), firstSeen });
      const shownKey = (d: TitleDetail, i = 0): string => d.seasons[i]!.editions.find((e) => e.shown)!.key;

      it('matches the whole build for one season: preferred matches, second matches, none, two filters apart', () => {
        expect(shownKey(same(kiteInput(), 'anilist:990', { country: 'JP' }))).toBe(jpKey);
        expect(shownKey(same(kiteInput(), 'anilist:990', { audio: 'eng' }))).toBe(usKey);
        expect(shownKey(same(kiteInput(), 'anilist:990', { country: 'FR' }))).toBe(jpKey);
        expect(shownKey(same(kiteInput(), 'anilist:990', { subtitles: 'jpn', country: 'US' }))).toBe(jpKey);
      });

      it("matches the whole build over a person's pick, kept or overridden", () => {
        expect(shownKey(same(kiteInput(), 'anilist:990', { country: 'JP' }, usKey))).toBe(jpKey);
        expect(shownKey(same(kiteInput(), 'anilist:990', { audio: 'jpn' }, usKey))).toBe(usKey);
        expect(shownKey(same(kiteInput(), 'anilist:990', { audio: 'eng' }, 'set:nowhere'))).toBe(usKey);
      });

      it('matches the whole build for a series of two seasons whose editions hold different extras', () => {
        const k1 = entry('anilist:990', { english: 'Paper Kite' }, { year: 2020, episodes: 12, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:991', format: 'TV', startDate: 20220101 }] });
        const k2 = entry('anilist:991', { english: 'Paper Kite 2' }, { year: 2022, episodes: 12, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:990', format: 'TV', startDate: 20200101 }] });
        const jpBonus = ev('media2/Paper Kite Vol.1-6/Bonus', { playlists: [pl('00001', 10, ['b1'])], languages: { audio: ['jpn'], subtitles: ['jpn'] } });
        const us2 = [1, 2].map((n) => ev(`media1/Paper Kite 2 US/Disc ${n}`, { playlists: eps(6), discTitles: [{ lang: 'eng', name: 'Paper Kite 2' }], languages: { audio: ['eng', 'jpn'], subtitles: ['eng'] } }));
        const usBonus2 = ev('media1/Paper Kite 2 US/Extras', { playlists: [pl('00001', 10, ['u1'])], discTitles: [{ lang: 'eng', name: 'Paper Kite 2' }], languages: { audio: ['eng'], subtitles: ['eng'] } });
        const jp2 = [1, 2].map((n) => ev(`media2/Paper Kite 2 JP/Vol.${n}`, { playlists: eps(6), discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } }));
        const input: Input = {
          entries: [k1, k2], evidence: [...us, ...jp, jpBonus, ...us2, usBonus2, ...jp2],
          matches: [
            ...jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), filed(jpBonus.path, 'anilist:990', 1, null, true),
            ...us2.map((d, i) => filed(d.path, 'anilist:991', null, i + 1)), filed(usBonus2.path, 'anilist:991', null, null, true),
            ...jp2.map((d, i) => filed(d.path, 'anilist:991', null, i + 1)),
          ],
          owner: owner(usChoices),
          firstSeen: { ...firstSeen, ...Object.fromEntries([...us2, usBonus2].map((d) => [d.discId, 1000])), ...Object.fromEntries([jpBonus, ...jp2].map((d) => [d.discId, 2000])) },
        };
        const plain = build(input).detail('anilist:990')!;
        // the case is what it says: two seasons of two editions, whose editions' extras differ
        expect(plain.seasons.map((s) => s.editions.length)).toEqual([2, 2]);
        expect(plain.seasons[0]!.extras).toHaveLength(1);
        expect(plain.seasons[1]!.extras).toHaveLength(0);
        for (const filters of [{ audio: 'eng' }, { country: 'US' }, { country: 'JP' }, { subtitles: 'jpn' }, { audio: 'kor' }]) {
          const made = same(input, 'anilist:990', filters);
          if (filters.audio === 'eng') {
            expect(made.seasons.map((s) => s.extras.length)).toEqual([0, 1]);
            expect(made.title).toEqual(plain.title);
          }
        }
        same(input, 'anilist:990', { country: 'JP' }, `set:${us2[0]!.discId}`);
      });

      it('matches the whole build for a re-read box, an owner-preferred edition, a pick by an alias, an own title and a film', () => {
        const filterSets: OfferFilters[] = [{ audio: 'eng' }, { audio: 'jpn' }, { country: 'JP' }, { country: 'US' }, { subtitles: 'fra' }];
        // a box re-read across two parts beside a Japanese Part 1 set
        const r1 = entry('anilist:900', { english: 'Kiln Road' }, { year: 2010, episodes: 6, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: null }] });
        const r2 = entry('anilist:901', { english: 'Kiln Road Part 2' }, { year: 2011, episodes: 8, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: null }] });
        const box = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, { playlists: eps(2), languages: { audio: ['eng'], subtitles: ['fra'] } }));
        const part1 = [1, 2].map((n) => ev(`media6/Kiln Road JP/Vol.${n}`, { playlists: eps(3), discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } }));
        const reread: Input = {
          entries: [r1, r2], evidence: [...box, ...part1], matches: part1.map((d, i) => filed(d.path, 'anilist:900', 1, i + 1)),
          tmdbSeasons: { get: (x) => (x === 'anilist:900' || x === 'anilist:901' ? { tv: 50, season: 1 } : null) },
          owner: owner(Object.fromEntries(box.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:900', season: 1, disc: i + 1 } as OwnerChoice]))),
          firstSeen: Object.fromEntries([...box.map((d) => [d.discId, 1]), ...part1.map((d) => [d.discId, 2])]),
        };
        expect(build(reread).rereadings).not.toEqual([]);
        for (const filters of filterSets) same(reread, 'anilist:900', filters);
        // the owner's preferred edition, the US set
        const o = owner(usChoices);
        const preferred: Input = { ...kiteInput(), owner: { ...o, editions: { ...o.editions, preferred: new Map([['anilist:990', usKey]]) } } };
        for (const filters of filterSets) same(preferred, 'anilist:990', filters);
        // the Japanese volumes each tagged with a key of their own, joined as one edition, picked by a later volume's key
        const grabs = Object.fromEntries(jp.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key: `g${i + 1}`, region: 'JP' } } as OwnerChoice]));
        const aliased: Input = { ...kiteInput(), matches: [], owner: owner({ ...usChoices, ...grabs }) };
        const prefersUs: Input = { ...aliased, owner: { ...aliased.owner!, editions: { ...aliased.owner!.editions, preferred: new Map([['anilist:990', usKey]]) } } };
        for (const filters of filterSets) {
          same(aliased, 'anilist:990', filters, 'g5');
          same(prefersUs, 'anilist:990', filters, 'g5');
        }
        // an own series of two sets in one season
        const saga: OwnTitle = { id: 'own:7a', kind: 'series', name: 'Home Saga', seasons: 1 };
        const sagaUs = [1, 2].map((n) => ev(`media3/Home Saga US/Disc ${n}`, { playlists: eps(3), languages: { audio: ['eng'], subtitles: ['fra'] } }));
        const sagaJp = [1, 2].map((n) => ev(`media3/Home Saga JP/Disc ${n}`, { playlists: eps(3), discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } }));
        const own: Input = {
          entries: [], evidence: [...sagaUs, ...sagaJp], matches: [],
          owner: owner(Object.fromEntries([...sagaUs, ...sagaJp].map((d, i) => [d.discId, { kind: 'title', titleId: saga.id, season: 1, disc: (i % 2) + 1 } as OwnerChoice])), [saga]),
          firstSeen: Object.fromEntries([...sagaUs.map((d) => [d.discId, 1]), ...sagaJp.map((d) => [d.discId, 2])]),
        };
        expect(build(own).detail(saga.id)!.seasons[0]!.editions).toHaveLength(2);
        for (const filters of filterSets) same(own, saga.id, filters);
        // a film with a second release
        const film = entry('tmdb-movie:77', { english: 'Lantern Night' });
        const first = ev('media4/Lantern Night (2012)/BD', { fingerprint: 'FL1', languages: { audio: ['eng'], subtitles: ['fra'] } });
        const remaster = ev('media4/Lantern Night Remaster/BD', { fingerprint: 'FL2', discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] } });
        const films: Input = {
          entries: [film], evidence: [first, remaster], matches: [first, remaster].map((d) => filed(d.path, 'tmdb-movie:77', null, null)),
          firstSeen: { [first.discId]: 1, [remaster.discId]: 3 },
        };
        expect(build(films).detail('tmdb-movie:77')!.seasons[0]!.editions).toHaveLength(2);
        for (const filters of filterSets) same(films, 'tmdb-movie:77', filters);
      });

      it('gives the detail back as it is with no filter set', () => {
        const base = build(kiteInput()).detail('anilist:990')!;
        expect(withEditionFilters(base, {}, () => null)).toBe(base);
      });
    });

    it('leaves a season of one edition as it is', () => {
      const season = kite({ evidence: jp, editionFilters: () => ({ country: 'US' }) }).detail('anilist:990')!.seasons[0]!;
      expect(season.editions).toEqual([]);
      expect(season.discs.flatMap((d) => d.copies.map((c) => c.discId))).toEqual(jp.map((d) => d.discId));
    });
  });

  it('the switch lists the preferred edition first, then by first seen, whichever is shown', () => {
    // three releases: US (first seen), Japan (preferred), and a later French set
    const fr = [1, 2].map((n) => ev(`media3/Paper Kite FR/Disc ${n}`, { playlists: eps(6), languages: { audio: ['fra', 'jpn'], subtitles: ['fra'] } }));
    const frKey = `set:${fr[0]!.discId}`;
    const three = (extra: Partial<Parameters<typeof build>[0]> = {}) => kite({
      evidence: [...us, ...jp, ...fr], matches: [...jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), ...fr.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1))],
      firstSeen: { ...firstSeen, ...Object.fromEntries(fr.map((d) => [d.discId, 3000])) }, ...extra,
    });
    expect(three().detail('anilist:990')!.seasons[0]!.editions.map((e) => e.key)).toEqual([jpKey, usKey, frKey]);
    expect(three({ editionPick: () => frKey }).detail('anilist:990')!.seasons[0]!.editions.map((e) => [e.key, e.shown])).toEqual([[jpKey, false], [usKey, false], [frKey, true]]);
  });

  it('an edition answers to every key that joined it', () => {
    // Shūkō filed each Japanese volume as a grab of its own, each with its own key: one edition, keyed by the first
    const grabs = Object.fromEntries(jp.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key: `g${i + 1}`, region: 'JP' } } as OwnerChoice]));
    const o = owner({ ...usChoices, ...grabs });
    const cat = kite({ owner: o, matches: [] });
    const season = cat.detail('anilist:990')!.seasons[0]!;
    expect(shownOf(season)).toEqual([['g1', 6, true, true], [usKey, 2, false, false]]);
    expect(jp.map((d) => cat.editionOf(d.discId))).toEqual(jp.map(() => 'g1'));
    expect(cat.editionKey('anilist:990', season.id, 'g4')).toBe('g1');
    expect(cat.editionKey('anilist:990', season.id, usKey)).toBe(usKey);
    expect(cat.editionKey('anilist:990', season.id, 'set:nowhere')).toBe('set:nowhere');
    expect(cat.seasonEdition('anilist:990', season.id, 'g4')).toBe(cat.seasonEdition('anilist:990', season.id, 'g1'));
    // a viewer's pick and the owner's preferred pick by an alias
    expect(shownOf(kite({ owner: o, matches: [], editionPick: () => 'g5' }).detail('anilist:990')!.seasons[0]!)).toEqual([['g1', 6, true, true], [usKey, 2, false, false]]);
    const prefUs: OwnerSnapshot = { ...o, editions: { ...o.editions, preferred: new Map([['anilist:990', usKey]]) } };
    expect(shownOf(kite({ owner: prefUs, matches: [], editionPick: () => 'g5' }).detail('anilist:990')!.seasons[0]!)).toEqual([[usKey, 2, true, false], ['g1', 6, false, true]]);
    const prefAlias: OwnerSnapshot = { ...o, editions: { ...o.editions, preferred: new Map([['anilist:990', 'g2']]) } };
    expect(shownOf(kite({ owner: prefAlias, matches: [], editionPick: () => usKey }).detail('anilist:990')!.seasons[0]!)).toEqual([['g1', 6, true, false], [usKey, 2, false, true]]);
  });

  it('a Western title prefers the US release', () => {
    const show = entry('tmdb-tv:990', { english: 'Paper Kite' }, { seasons: [{ number: 1, episodes: 12, runtimeMin: 24 }] });
    // the Japanese set was here first
    const cat = kite({
      entries: [show], matches: [...jp.map((d, i) => filed(d.path, 'tmdb-tv:990', 1, i + 1)), ...us.map((d, i) => filed(d.path, 'tmdb-tv:990', 1, i + 1))],
      owner: owner(), firstSeen: Object.fromEntries([...jp.map((d) => [d.discId, 1000]), ...us.map((d) => [d.discId, 2000])]),
    });
    const season = cat.detail('tmdb-tv:990')!.seasons[0]!;
    expect(shownOf(season)).toEqual([[usKey, 2, true, true], [jpKey, 6, false, false]]);
    expect(ranges(season)).toEqual([['Disc 1', 1, 6], ['Disc 2', 7, 12]]);
  });

  it('no matching region keeps the first edition', () => {
    const plain = (d: DiscEvidence): DiscEvidence => ({ ...d, discTitles: [], languages: null });
    const cat = kite({ evidence: [...us, ...jp].map(plain) });
    expect(shownOf(cat.detail('anilist:990')!.seasons[0]!)).toEqual([[usKey, 2, true, true], [jpKey, 6, false, false]]);
    // an unknown region with Japanese audio only counts as Japan for an AniList title
    const audio = (d: DiscEvidence, langs: string[]): DiscEvidence => ({ ...plain(d), languages: { audio: langs, subtitles: [] } });
    const byAudio = kite({ evidence: [...us.map((d) => audio(d, ['eng', 'jpn'])), ...jp.map((d) => audio(d, ['jpn']))] });
    expect(shownOf(byAudio.detail('anilist:990')!.seasons[0]!)).toEqual([[jpKey, 6, true, true], [usKey, 2, false, false]]);
  });

  it('the owner\'s preferred pick wins', () => {
    const o = owner(usChoices);
    const picked: OwnerSnapshot = { ...o, editions: { ...o.editions, preferred: new Map([['anilist:990', usKey]]) } };
    const season = kite({ owner: picked }).detail('anilist:990')!.seasons[0]!;
    expect(shownOf(season)).toEqual([[usKey, 2, true, true], [jpKey, 6, false, false]]);
    expect(ranges(season)).toEqual([['Disc 1', 1, 6], ['Disc 2', 7, 12]]);
    expect(season.episodes!.map((e) => e.discId)).toEqual([...Array<string>(6).fill(us[0]!.discId), ...Array<string>(6).fill(us[1]!.discId)]);
    // a pick the season doesn't hold leaves the rule
    const elsewhere: OwnerSnapshot = { ...o, editions: { ...o.editions, preferred: new Map([['anilist:990', 'set:nowhere']]) } };
    expect(shownOf(kite({ owner: elsewhere }).detail('anilist:990')!.seasons[0]!)).toEqual([[jpKey, 6, true, true], [usKey, 2, false, false]]);
  });

  it('the viewer\'s pick shows another edition', () => {
    const season = kite({ editionPick: (titleId) => (titleId === 'anilist:990' ? usKey : null) }).detail('anilist:990')!.seasons[0]!;
    expect(shownOf(season)).toEqual([[jpKey, 6, true, false], [usKey, 2, false, true]]);
    expect(season.discs.flatMap((d) => d.copies.map((c) => c.discId))).toEqual(us.map((d) => d.discId));
    expect(season.episodes).toHaveLength(12);
    // a pick this season doesn't hold shows the preferred one
    expect(shownOf(kite({ editionPick: () => 'set:nowhere' }).detail('anilist:990')!.seasons[0]!)).toEqual([[jpKey, 6, true, true], [usKey, 2, false, false]]);
  });

  it("any edition's part of a season, whichever is shown", () => {
    const cat = kite();
    const season = cat.detail('anilist:990')!.seasons[0]!;
    const usPart = cat.seasonEdition('anilist:990', season.id, usKey)!;
    expect(usPart.discs.flatMap((d) => d.copies.map((c) => c.discId))).toEqual(us.map((d) => d.discId));
    expect(usPart.episodes!.map((e) => e.discId)).toEqual([...Array<string>(6).fill(us[0]!.discId), ...Array<string>(6).fill(us[1]!.discId)]);
    expect(ranges(usPart as Parameters<typeof ranges>[0])).toEqual([['Disc 1', 1, 6], ['Disc 2', 7, 12]]);
    // the shown edition's part is what the season shows; the same answer twice
    expect(cat.seasonEdition('anilist:990', season.id, jpKey)!.episodes).toEqual(season.episodes);
    expect(cat.seasonEdition('anilist:990', season.id, usKey)).toBe(usPart);
    // the viewer's pick shows the US part as it is asked for here
    const picked = kite({ editionPick: () => usKey }).detail('anilist:990')!.seasons[0]!;
    expect(picked.episodes).toEqual(usPart.episodes);
    expect(cat.seasonEdition('anilist:990', season.id, 'set:nowhere')).toBeNull();
    expect(cat.seasonEdition('anilist:nowhere', season.id, usKey)).toBeNull();
  });

  it('a box re-read across parts stays one edition', () => {
    const r1 = entry('anilist:900', { english: 'Kiln Road' }, { year: 2010, episodes: 6, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: null }] });
    const r2 = entry('anilist:901', { english: 'Kiln Road Part 2' }, { year: 2011, episodes: 8, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: null }] });
    const index: TmdbSeasonIndex = {
      get: (x) => ({ 'anilist:900': { tv: 50, season: 1 }, 'anilist:901': { tv: 50, season: 1 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
    };
    // the owner's box of seven volumes, filed under Part 1, and a Japanese Part 1 set of two the matcher filed there;
    // read together, the Japanese volumes would stand in for the box's first two and no split would add up
    const box = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, { playlists: eps(2) }));
    const part1 = [1, 2].map((n) => ev(`media6/Kiln Road JP/Vol.${n}`, { playlists: eps(3) }));
    const cat = build({
      entries: [r1, r2], evidence: [...box, ...part1], tmdbSeasons: index,
      matches: part1.map((d, i) => filed(d.path, 'anilist:900', 1, i + 1)),
      owner: owner(Object.fromEntries(box.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:900', season: 1, disc: i + 1 } as OwnerChoice]))),
      firstSeen: Object.fromEntries([...box.map((d) => [d.discId, 1]), ...part1.map((d) => [d.discId, 2])]),
    });
    const boxKey = `set:${box[0]!.discId}`;
    // re-reading splits the box alone, as if the other set weren't there
    expect(cat.rereadings.map((r) => [r.discId, r.target, r.reason])).toEqual(box.slice(3).map((d) => [d.discId, { seriesId: 'anilist:900', place: 2 }, 'box-spans-parts']));
    expect(box.map((d) => cat.editionOf(d.discId))).toEqual(box.map(() => boxKey));
    const [first, second] = cat.detail('anilist:900')!.seasons;
    expect(shownOf(first!)).toEqual([[boxKey, 3, true, true], [`set:${part1[0]!.discId}`, 2, false, false]]);
    expect(first!.discs.map((d) => d.label)).toEqual(['Disc 1', 'Disc 2', 'Disc 3']);
    // Part 2 holds only the box's discs: one edition, so no switch
    expect(second!.editions).toEqual([]);
    expect(second!.discs.map((d) => d.copies[0]!.discId)).toEqual(box.slice(3).map((d) => d.discId));
  });

  describe('one key sorted in two places in a season', () => {
    // the owner's Kiln Road box of seven volumes tagged BOX, filed under Part 1 and re-read across both parts, and a
    // two-disc set filed under Part 2 with the same tag
    const r1 = entry('anilist:900', { english: 'Kiln Road' }, { year: 2010, episodes: 6, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: null }] });
    const r2 = entry('anilist:901', { english: 'Kiln Road Part 2' }, { year: 2011, episodes: 8, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: null }] });
    const index: TmdbSeasonIndex = {
      get: (x) => ({ 'anilist:900': { tv: 50, season: 1 }, 'anilist:901': { tv: 50, season: 1 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
    };
    const box = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, {
      playlists: eps(2), discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] },
    }));
    const kilnInput = (later: { region: 'JP' | 'US' }): Parameters<typeof build>[0] => {
      const set = [1, 2].map((n) => ev(`media6/Kiln Road Part 2 Set/Disc ${n}`, {
        playlists: eps(4), languages: { audio: ['eng'], subtitles: ['fra'] },
      }));
      const tagged = (titleId: string, season: number, disc: number, region?: string): OwnerChoice => ({
        kind: 'title', titleId, season, disc, edition: { key: 'BOX', ...(region !== undefined ? { region } : {}) },
      });
      return {
        entries: [r1, r2], evidence: [...box, ...set], tmdbSeasons: index, matches: [],
        owner: owner(Object.fromEntries([
          ...box.map((d, i) => [d.discId, tagged('anilist:900', 1, i + 1)]),
          ...set.map((d, i) => [d.discId, tagged('anilist:900', 2, i + 1, later.region)]),
        ])),
        firstSeen: Object.fromEntries([...box.map((d) => [d.discId, 1]), ...set.map((d) => [d.discId, 2])]),
      };
    };

    it('reads the edition with both sets\' languages, and offers each country when they differ', () => {
      const apart = build(kilnInput({ region: 'US' }));
      const offersApart = apart.titles.find((t) => t.id === 'anilist:900')!.offers;
      // Part 2 holds box volumes and the other set under one key: its edition has both sets' languages, and is found
      // by either set's country
      expect(offersApart).toEqual([
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
        { audio: ['jpn', 'eng'], subtitles: ['jpn', 'fra'], country: 'JP' },
        { audio: ['jpn', 'eng'], subtitles: ['jpn', 'fra'], country: 'US' },
      ]);
      const together = build(kilnInput({ region: 'JP' }));
      expect(together.titles.find((t) => t.id === 'anilist:900')!.offers).toEqual([
        { audio: ['jpn'], subtitles: ['jpn'], country: 'JP' },
        { audio: ['jpn', 'eng'], subtitles: ['jpn', 'fra'], country: 'JP' },
      ]);
    });

    describe('beside another edition of the season', () => {
      // a Japanese two-disc set filed under Part 2 too, untagged, so Part 2 has two editions: BOX and this one
      const jpSet = [1, 2].map((n) => ev(`media7/Kiln Road Part 2 JP/Disc ${n}`, {
        playlists: eps(4), discTitles: [{ lang: 'jpn', name: 'x' }], languages: { audio: ['jpn'], subtitles: ['jpn'] },
      }));
      const withJp = (): Parameters<typeof build>[0] => {
        const base = kilnInput({ region: 'US' });
        return {
          ...base, evidence: [...base.evidence, ...jpSet],
          owner: owner({
            ...Object.fromEntries([...base.owner!.choices]),
            ...Object.fromEntries(jpSet.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:900', season: 2, disc: i + 1 } as OwnerChoice])),
          }),
          firstSeen: { ...base.firstSeen!, ...Object.fromEntries(jpSet.map((d) => [d.discId, 3])) },
        };
      };
      const part2 = (d: TitleDetail): SeasonDetail => d.seasons[1]!;
      const box = (s: SeasonDetail): EditionSummary => s.editions.find((e) => e.key === 'BOX')!;

      it('labels the edition and prefers it by the country of the place that leads', () => {
        const s = part2(build(withJp()).detail('anilist:900')!);
        expect(s.editions.map((e) => e.key)).toHaveLength(2);
        // the box's place came first and is Japanese: the edition is Japan's, and an AniList title prefers it
        expect(box(s).region).toBe('JP');
        expect(box(s).label).toMatch(/^Japan · /);
        expect(box(s).preferred).toBe(true);
        expect(box(s).shown).toBe(true);
      });

      it('is found and shown by either place\'s country', () => {
        const input = withJp();
        const shared = build(input);
        const base = shared.detail('anilist:900')!;
        for (const country of ['US', 'JP']) {
          const filters: OfferFilters = { country };
          const made = withEditionFilters(base, filters, (seasonId, key) => shared.seasonEdition('anilist:900', seasonId, key));
          expect(made).toEqual(build({ ...input, editionFilters: () => filters }).detail('anilist:900')!);
          expect(box(part2(made)).matches).toBe(true);
          expect(box(part2(made)).shown).toBe(true);
        }
        // the other set is Japan's only
        const us = withEditionFilters(base, { country: 'US' }, (seasonId, key) => shared.seasonEdition('anilist:900', seasonId, key));
        expect(part2(us).editions.filter((e) => e.key !== 'BOX').map((e) => e.matches)).toEqual([false]);
      });
    });
  });

  it('extras follow their set', () => {
    const jpBonus = ev('media2/Paper Kite Vol.1-6/Bonus');
    const usBonus = ev('media1/Paper Kite US/Extras');
    const input = {
      evidence: [...us, ...jp, jpBonus, usBonus],
      matches: [...jp.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), filed(jpBonus.path, 'anilist:990', 1, null, true)],
      owner: owner({ ...usChoices, [usBonus.discId]: { kind: 'extras', titleId: 'anilist:990', season: 1 } as OwnerChoice }),
      firstSeen: { ...firstSeen, [jpBonus.discId]: 3000, [usBonus.discId]: 3000 },
    };
    const cat = kite(input);
    expect(cat.editionOf(jpBonus.discId)).toBe(jpKey);
    expect(cat.editionOf(usBonus.discId)).toBe(usKey);
    expect(cat.detail('anilist:990')!.seasons[0]!.extras.map((d) => d.copies[0]!.discId)).toEqual([jpBonus.discId]);
    const picked = kite({ ...input, editionPick: () => usKey }).detail('anilist:990')!.seasons[0]!;
    expect(picked.extras.map((d) => d.copies[0]!.discId)).toEqual([usBonus.discId]);
    expect(picked.extras[0]!.episodes).toBeNull();
  });

  it('TheDiscDB hits from two seasons of one AniList entry never split its release', () => {
    // a 24-episode AniList entry TheDiscDB lists as two seasons of 12: Part 1 and Part 2 in two top-level folders
    const kiln = entry('anilist:991', { english: 'Kiln Road' }, { year: 2015, episodes: 24, runtimeMin: 24 });
    const discs = [1, 2, 3, 4, 5, 6].map((n) => ev(`media1/Kiln Road Part ${n <= 3 ? 1 : 2}/Disc ${n <= 3 ? n : n - 3}`, { fingerprint: `FKR${n}`, playlists: eps(4) }));
    const hit = (n: number): DiscDbHit => {
      const season = n <= 3 ? 1 : 2;
      const from = ((n - 1) % 3) * 4;
      return { title: 'Kiln Road', year: null, kind: 'series', tmdbId: '91', season, episodes: [1, 2, 3, 4].map((k) => ({ playlist: `0000${k}`, season, episode: from + k, name: null })) };
    };
    const cat = build({
      entries: [kiln], evidence: discs, matches: discs.map((d, i) => filed(d.path, 'anilist:991', 1, i + 1)),
      discdb: Object.fromEntries(discs.map((d, i) => [d.fingerprint!, hit(i + 1)])),
      firstSeen: Object.fromEntries(discs.map((d, i) => [d.discId, i])),
    });
    expect(cat.detail('anilist:991')!.seasons[0]!.editions).toEqual([]);
    expect(new Set(discs.map((d) => cat.editionOf(d.discId))).size).toBe(1);
  });

  it('a second release of a film is its own edition, a copy of its disc is not', () => {
    const film = entry('tmdb-movie:77', { english: 'Lantern Night' });
    const first = ev('media4/Lantern Night (2012)/BD', { fingerprint: 'FL1' });
    const copy = ev('media8/Lantern Night copy/BD', { fingerprint: 'FL1' });
    const remaster = ev('media4/Lantern Night Remaster/BD', { fingerprint: 'FL2' });
    const all = [first, copy, remaster];
    const cat = build({
      entries: [film], evidence: all, matches: all.map((d) => filed(d.path, 'tmdb-movie:77', null, null)),
      firstSeen: { [first.discId]: 1, [copy.discId]: 2, [remaster.discId]: 3 },
    });
    expect(all.map((d) => cat.editionOf(d.discId))).toEqual(['set:FL1', 'set:FL1', 'set:FL2']);
    const season = cat.detail('tmdb-movie:77')!.seasons[0]!;
    expect(shownOf(season)).toEqual([['set:FL1', 1, true, true], ['set:FL2', 1, false, false]]);
    expect(season.discs[0]!.copies.map((c) => c.discId)).toEqual([first.discId, copy.discId]);
    // a feature on two discs in two folders is one release
    const d1 = ev('media4/Lantern Night [Disc 1]/BD', { fingerprint: 'FD1' });
    const d2 = ev('media4/Lantern Night [Disc 2]/BD', { fingerprint: 'FD2' });
    const two = build({ entries: [film], evidence: [d1, d2], matches: [filed(d1.path, 'tmdb-movie:77', null, 1), filed(d2.path, 'tmdb-movie:77', null, 2)] });
    expect(two.detail('tmdb-movie:77')!.seasons[0]!.editions).toEqual([]);
  });

  it('a tag that is an alias in one season and its own edition in another names each where it is', () => {
    // Kiln Road, two seasons: in season 1 the grab T fits the US set and joins it; in season 2 it clashes with the US
    // set and founds its own edition
    const show = entry('tmdb-tv:991', { english: 'Kiln Road' }, { seasons: [{ number: 1, episodes: 12, runtimeMin: 24 }, { number: 2, episodes: 12, runtimeMin: 24 }] });
    const eng = { audio: ['eng'], subtitles: ['eng'] };
    const jpn = { audio: ['jpn'], subtitles: ['jpn'] };
    const a = [1, 2].map((n) => ev(`media1/Kiln Road US S1/Disc ${n}`, { playlists: eps(6), languages: eng }));
    const c = [1, 2].map((n) => ev(`media2/Kiln Road JP S1/Vol.${n}`, { playlists: eps(6), languages: jpn }));
    const t1 = ev('media1/Kiln Road US S1/Bonus', { languages: jpn });
    const b = [1, 2].map((n) => ev(`media1/Kiln Road US S2/Disc ${n}`, { playlists: eps(6), languages: eng }));
    const t2 = [1, 2].map((n) => ev(`media3/Kiln Road Grab S2/Disc ${n}`, { playlists: eps(6), languages: jpn }));
    const choice = (season: number, disc: number | null, tag?: string): OwnerChoice =>
      ({ kind: 'title', titleId: 'tmdb-tv:991', season, disc, ...(tag !== undefined ? { edition: { key: tag } } : {}) } as OwnerChoice);
    const o = owner({
      ...Object.fromEntries(a.map((d, i) => [d.discId, choice(1, i + 1)])),
      ...Object.fromEntries(c.map((d, i) => [d.discId, choice(1, i + 1)])),
      [t1.discId]: choice(1, null, 'T'),
      ...Object.fromEntries(b.map((d, i) => [d.discId, choice(2, i + 1)])),
      ...Object.fromEntries(t2.map((d, i) => [d.discId, choice(2, i + 1, 'T')])),
    });
    const aKey = `set:${a[0]!.discId}`;
    const bKey = `set:${b[0]!.discId}`;
    const cKey = `set:${c[0]!.discId}`;
    // the owner prefers the Japanese set, which only season 1 holds
    const preferC: OwnerSnapshot = { ...o, editions: { ...o.editions, preferred: new Map([['tmdb-tv:991', cKey]]) } };
    const kiln = (extra: Partial<Parameters<typeof build>[0]> = {}) => build({
      entries: [show], evidence: [...a, ...c, t1, ...b, ...t2], matches: [], owner: preferC,
      firstSeen: Object.fromEntries([...[...a, ...b].map((d) => [d.discId, 1]), ...c.map((d) => [d.discId, 2]), ...[t1, ...t2].map((d) => [d.discId, 3])]), ...extra,
    });
    const cat = kiln();
    expect(cat.editionOf(t1.discId)).toBe(aKey);
    expect(t2.map((d) => cat.editionOf(d.discId))).toEqual(['T', 'T']);
    const [s1, s2] = cat.detail('tmdb-tv:991')!.seasons;
    expect(cat.editionKey('tmdb-tv:991', s1!.id, 'T')).toBe(aKey);
    expect(cat.editionKey('tmdb-tv:991', s2!.id, 'T')).toBe('T');
    expect(cat.editionKey('tmdb-tv:991', s2!.id, 'set:nowhere')).toBe('set:nowhere');
    expect(shownOf(s2!)).toEqual([[bKey, 2, true, true], ['T', 2, false, false]]);
    // season 2's part of T is its own discs
    const part = cat.seasonEdition('tmdb-tv:991', s2!.id, 'T')!;
    expect(part.discs.flatMap((d) => d.copies.map((x) => x.discId))).toEqual(t2.map((d) => d.discId));
    expect(part.episodes!.map((e) => e.discId)).toEqual([...Array<string>(6).fill(t2[0]!.discId), ...Array<string>(6).fill(t2[1]!.discId)]);
    // in season 1, T is the US set's
    expect(cat.seasonEdition('tmdb-tv:991', s1!.id, 'T')).toBe(cat.seasonEdition('tmdb-tv:991', s1!.id, aKey));
    // a viewer's pick of T shows T in season 2 and, where T is an alias, the US set in season 1
    const [p1, p2] = kiln({ editionPick: () => 'T' }).detail('tmdb-tv:991')!.seasons;
    expect(shownOf(p2!)).toEqual([[bKey, 2, true, false], ['T', 2, false, true]]);
    expect(shownOf(p1!)).toEqual([[cKey, 2, true, false], [aKey, 3, false, true]]);
    // the owner's preferred pick by T, too
    const preferT: OwnerSnapshot = { ...o, editions: { ...o.editions, preferred: new Map([['tmdb-tv:991', 'T']]) } };
    const [q1, q2] = kiln({ owner: preferT }).detail('tmdb-tv:991')!.seasons;
    expect(shownOf(q2!)).toEqual([['T', 2, true, true], [bKey, 2, false, false]]);
    expect(shownOf(q1!)).toEqual([[aKey, 3, true, true], [cKey, 2, false, false]]);
  });

  it('a tagged second release of a film is its own edition', () => {
    const film = entry('tmdb-movie:77', { english: 'Lantern Night' });
    const first = ev('media4/Lantern Night (2012)/BD', { fingerprint: 'FT1', playlists: [pl('00001', 110, ['00001'])] });
    const deluxe = ev('media4/Lantern Night Deluxe/BD', { fingerprint: 'FT2', playlists: [pl('00001', 112, ['00001'])] });
    const bonus = ev('media4/Lantern Night Deluxe/Bonus', { fingerprint: 'FT3', playlists: [pl('00001', 20, ['00001'])] });
    const grab = (key: string) => ({ kind: 'title', titleId: 'tmdb-movie:77', season: null, disc: null, edition: { key, label: 'Lantern Night Deluxe' } } as OwnerChoice);
    const one = build({
      entries: [film], evidence: [first, deluxe], matches: [filed(first.path, 'tmdb-movie:77', null, null)],
      owner: owner({ [deluxe.discId]: grab('hashA') }), firstSeen: { [first.discId]: 1, [deluxe.discId]: 2 },
    });
    expect([first, deluxe].map((d) => one.editionOf(d.discId))).toEqual(['set:FT1', 'hashA']);
    expect(one.detail('tmdb-movie:77')!.seasons[0]!.editions.map((e) => [e.key, e.discCount])).toEqual([['set:FT1', 1], ['hashA', 1]]);
    // two discs with the same tag stay one edition
    const two = build({
      entries: [film], evidence: [first, deluxe, bonus], matches: [filed(first.path, 'tmdb-movie:77', null, null)],
      owner: owner({ [deluxe.discId]: grab('hashA'), [bonus.discId]: grab('hashA') }), firstSeen: { [first.discId]: 1, [deluxe.discId]: 2, [bonus.discId]: 3 },
    });
    expect([first, deluxe, bonus].map((d) => two.editionOf(d.discId))).toEqual(['set:FT1', 'hashA', 'hashA']);
  });
});

describe('editions: one set beside its bonus discs', () => {
  const KITE = entry('anilist:990', { english: 'Paper Kite' }, { year: 2020, episodes: 6, runtimeMin: 24 });
  const eps = (n: number, from: number): Playlist[] => Array.from({ length: n }, (_, i) => pl(String(from + i).padStart(5, '0'), 24, [String(from + i).padStart(5, '0')]));

  it('a bonus disc at a volume\'s number stays a copy in that slot', () => {
    const vols = [1, 2, 3].map((n) => ev(`media3/Paper Kite Vol.${n}/BD`, { fingerprint: `FV${n}`, playlists: eps(2, 2 * n - 1) }));
    const bonus = ev('media3/Paper Kite 特典/BD', { fingerprint: 'FVB', playlists: [pl('00001', 24, ['00001'])] });
    const cat = build({
      entries: [KITE], evidence: [...vols, bonus],
      matches: [...vols.map((d, i) => filed(d.path, 'anilist:990', 1, i + 1)), filed(bonus.path, 'anilist:990', 1, 1)],
      firstSeen: Object.fromEntries([...vols.map((d, i) => [d.discId, i]), [bonus.discId, 9]]),
    });
    const season = cat.detail('anilist:990')!.seasons[0]!;
    expect(season.editions).toEqual([]);
    expect(season.discs.map((d) => [d.label, d.copies.map((c) => c.discId)])).toEqual([
      ['Vol.1', [vols[0]!.discId, bonus.discId]], ['Vol.2', [vols[1]!.discId]], ['Vol.3', [vols[2]!.discId]],
    ]);
    expect(new Set([...vols, bonus].map((d) => cat.editionOf(d.discId))).size).toBe(1);
  });

  it('a film\'s Special Features folder is no second release, a remaster in its own folder is', () => {
    const film = entry('tmdb-movie:77', { english: 'Lantern Night' });
    const feature = ev('media4/Lantern Night/Feature', { fingerprint: 'FLF', playlists: [pl('00001', 110, ['00001'])] });
    const specials = ev('media4/Lantern Night/Special Features', { fingerprint: 'FLS', playlists: [pl('00001', 12, ['00001']), pl('00002', 9, ['00002'])] });
    const remaster = ev('media4/Lantern Night Remaster/BD', { fingerprint: 'FLR', playlists: [pl('00001', 110, ['00001'])] });
    const all = [feature, specials, remaster];
    const cat = build({
      entries: [film], evidence: all, matches: all.map((d) => filed(d.path, 'tmdb-movie:77', null, null)),
      firstSeen: { [feature.discId]: 1, [specials.discId]: 2, [remaster.discId]: 3 },
    });
    expect(all.map((d) => cat.editionOf(d.discId))).toEqual(['set:FLF', 'set:FLF', 'set:FLR']);
    const season = cat.detail('tmdb-movie:77')!.seasons[0]!;
    expect(season.editions.map((e) => [e.key, e.discCount, e.shown])).toEqual([['set:FLF', 2, true], ['set:FLR', 1, false]]);
    expect(season.discs.map((d) => d.copies[0]!.discId)).toEqual([feature.discId, specials.discId]);
  });

  it('two feature releases side by side in one folder are two editions', () => {
    const film = entry('tmdb-movie:77', { english: 'Lantern Night' });
    const first = ev('media4/Movies/Lantern Night.iso', { fingerprint: 'FMA', playlists: [pl('00001', 110, ['00001'])] });
    const remaster = ev('media4/Movies/Lantern Night Remaster.iso', { fingerprint: 'FMB', playlists: [pl('00001', 112, ['00001'])] });
    const cat = build({
      entries: [film], evidence: [first, remaster], matches: [first, remaster].map((d) => filed(d.path, 'tmdb-movie:77', null, null)),
      firstSeen: { [first.discId]: 1, [remaster.discId]: 2 },
    });
    expect([first, remaster].map((d) => cat.editionOf(d.discId))).toEqual(['set:FMA', 'set:FMB']);
    expect(cat.detail('tmdb-movie:77')!.seasons[0]!.editions.map((e) => [e.key, e.discCount, e.shown])).toEqual([['set:FMA', 1, true], ['set:FMB', 1, false]]);
  });

  it('a feature release whose folder holds a bonus word is still its own edition', () => {
    const film = entry('tmdb-movie:77', { english: 'Lantern Night' }, { runtimeMin: 110 });
    const feature = (path: string, fp: string) => ev(path, { fingerprint: fp, playlists: [pl('00001', 110, ['00001'])] });
    for (const second of [feature('media4/Lantern Night (Special Edition)/BD', 'FSE'), feature('media4/Lantern Night Remaster + Bonus/BD', 'FSE')]) {
      const first = feature('media4/Lantern Night (2012)/BD', 'F12');
      const cat = build({
        entries: [film], evidence: [first, second], matches: [first, second].map((d) => filed(d.path, 'tmdb-movie:77', null, null)),
        firstSeen: { [first.discId]: 1, [second.discId]: 2 },
      });
      expect([first, second].map((d) => cat.editionOf(d.discId))).toEqual(['set:F12', 'set:FSE']);
    }
    // with no runtime known, an hour counts as a feature
    const unknown = entry('tmdb-movie:78', { english: 'Lantern Night' });
    const first = ev('media4/Lantern Night (2012)/BD', { fingerprint: 'F12', playlists: [pl('00001', 61, ['00001'])] });
    const second = ev('media4/Lantern Night (Special Edition)/BD', { fingerprint: 'FSE', playlists: [pl('00001', 61, ['00001'])] });
    const cat = build({ entries: [unknown], evidence: [first, second], matches: [first, second].map((d) => filed(d.path, 'tmdb-movie:78', null, null)), firstSeen: { [first.discId]: 1, [second.discId]: 2 } });
    expect([first, second].map((d) => cat.editionOf(d.discId))).toEqual(['set:F12', 'set:FSE']);
  });

  it('a film\'s bonus folder joins the release in the same folder', () => {
    const film = entry('tmdb-movie:77', { english: 'Lantern Night' }, { runtimeMin: 110 });
    const original = ev('media4/Lantern Night/Feature', { fingerprint: 'FLF', playlists: [pl('00001', 110, ['00001'])] });
    const remaster = ev('media4/Lantern Night Remaster/Feature', { fingerprint: 'FLR', playlists: [pl('00001', 110, ['00001'])] });
    const bonus = ev('media4/Lantern Night Remaster/Bonus', { fingerprint: 'FLB', playlists: [pl('00001', 20, ['00001'])] });
    const all = [original, remaster, bonus];
    const cat = build({
      entries: [film], evidence: all, matches: all.map((d) => filed(d.path, 'tmdb-movie:77', null, null)),
      firstSeen: { [original.discId]: 1, [remaster.discId]: 2, [bonus.discId]: 3 },
    });
    expect(all.map((d) => cat.editionOf(d.discId))).toEqual(['set:FLF', 'set:FLR', 'set:FLR']);
  });

  it('an edition\'s built label counts the discs of the season shown', () => {
    const r1 = entry('anilist:900', { english: 'Kiln Road' }, { year: 2010, episodes: 6, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: null }] });
    const r2 = entry('anilist:901', { english: 'Kiln Road Part 2' }, { year: 2011, episodes: 8, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: null }] });
    const index: TmdbSeasonIndex = {
      get: (x) => ({ 'anilist:900': { tv: 50, season: 1 }, 'anilist:901': { tv: 50, season: 1 } } as Record<string, { tv: number; season: number }>)[x] ?? null,
    };
    const box = [1, 2, 3, 4, 5, 6, 7].map((n) => ev(`media5/Kiln/S1 Vol ${n}`, { playlists: eps(2, 1) }));
    const part1 = [1, 2].map((n) => ev(`media6/Kiln Road JP/Vol.${n}`, { playlists: eps(3, 1) }));
    const cat = build({
      entries: [r1, r2], evidence: [...box, ...part1], tmdbSeasons: index,
      matches: part1.map((d, i) => filed(d.path, 'anilist:900', 1, i + 1)),
      owner: owner(Object.fromEntries(box.map((d, i) => [d.discId, { kind: 'title', titleId: 'anilist:900', season: 1, disc: i + 1 } as OwnerChoice]))),
      firstSeen: Object.fromEntries([...box.map((d) => [d.discId, 1]), ...part1.map((d) => [d.discId, 2])]),
    });
    const first = cat.detail('anilist:900')!.seasons[0]!;
    expect(first.editions.map((e) => [e.discCount, e.label])).toEqual([[3, '3 discs'], [2, '2 discs']]);
  });
});

describe('a disc of more than one film', () => {
  const BOND = entry('anilist:7001', { english: 'Paper Kite: The Vow' }, { kind: 'movie', format: 'MOVIE', year: 2019, runtimeMin: 95 });
  const PROMISE = entry('anilist:7002', { english: 'Paper Kite: The Oath' }, { kind: 'movie', format: 'MOVIE', year: 2020, runtimeMin: 99 });
  const SHOW = entry('anilist:7003', { english: 'Paper Kite' }, { episodes: 3, runtimeMin: 24 });
  const BOTH = 'media9/Paper Kite Films';
  const both = ev(BOTH, { fingerprint: 'FP-BOTH', playlists: [pl('00000', 194, ['00001', '00002']), pl('00001', 95, ['00001']), pl('00002', 99, ['00002'])] });
  const films = (list: Record<string, { titleId: string; playlistId: string | null }[]>): OwnerSnapshot => ({ ...owner(), discFilms: new Map(Object.entries(list)) });
  const slotsOf = (cat: Catalogue, titleId: string) => cat.detail(titleId)!.seasons.flatMap((s) => s.discs);

  it('lists the disc under each film at that film\'s playlist, and leaves a disc without films as it was', () => {
    const plain = build({ matches: [filed(BOTH, BOND.id, null, null)], entries: [BOND, PROMISE], evidence: [both] });
    expect(slotsOf(plain, BOND.id)[0]).not.toHaveProperty('playlistId');
    expect(plain.detail(PROMISE.id)).toBeNull();

    const cat = build({
      matches: [filed(BOTH, BOND.id, null, null)], entries: [BOND, PROMISE], evidence: [both],
      owner: films({ [id(BOTH)]: [{ titleId: BOND.id, playlistId: '00001' }, { titleId: PROMISE.id, playlistId: '00002' }] }),
    });
    expect(slotsOf(cat, BOND.id).map((d) => [d.copies[0]!.discId, d.playlistId])).toEqual([[id(BOTH), '00001']]);
    expect(slotsOf(cat, PROMISE.id).map((d) => [d.copies[0]!.discId, d.playlistId])).toEqual([[id(BOTH), '00002']]);
    expect(cat.titles.map((t) => [t.id, t.discs])).toEqual([[BOND.id, 1], [PROMISE.id, 1]]);
    expect(cat.unsorted).toEqual([]);
  });

  it('lists the whole disc under a film named with no playlist', () => {
    const cat = build({
      matches: [filed(BOTH, BOND.id, null, null)], entries: [BOND, PROMISE], evidence: [both],
      owner: films({ [id(BOTH)]: [{ titleId: BOND.id, playlistId: null }, { titleId: PROMISE.id, playlistId: null }] }),
    });
    for (const t of [BOND.id, PROMISE.id]) {
      expect(slotsOf(cat, t).map((d) => d.copies[0]!.discId)).toEqual([id(BOTH)]);
      expect(slotsOf(cat, t)[0]).not.toHaveProperty('playlistId');
    }
  });

  it('is a second release of a film that has a disc of its own, and keeps the disc\'s own edition', () => {
    const alone = ev('media9/The Oath', { fingerprint: 'FP-OATH', playlists: [pl('00000', 99, ['00001'])] });
    const cat = build({
      matches: [filed(BOTH, BOND.id, null, null), filed(alone.path, PROMISE.id, null, null)], entries: [BOND, PROMISE], evidence: [both, alone],
      owner: films({ [id(BOTH)]: [{ titleId: PROMISE.id, playlistId: '00002' }] }),
      firstSeen: { [alone.discId]: 1, [both.discId]: 2 },
    });
    const season = cat.detail(PROMISE.id)!.seasons[0]!;
    expect(season.editions.map((e) => [e.discCount, e.shown])).toEqual([[1, true], [1, false]]);
    expect(season.discs.map((d) => d.copies[0]!.discId)).toEqual([alone.discId]);
    const other = cat.seasonEdition(PROMISE.id, season.id, season.editions[1]!.key)!;
    expect(other.discs.map((d) => [d.copies[0]!.discId, d.playlistId])).toEqual([[both.discId, '00002']]);
    // the disc's own place is the first film: no playlist was named for it there
    expect(slotsOf(cat, BOND.id).map((d) => [d.copies[0]!.discId, d.playlistId])).toEqual([[both.discId, undefined]]);
    expect(cat.editionOf(both.discId)).toBe(cat.detail(BOND.id)!.seasons[0]!.editions[0]?.key ?? cat.editionOf(both.discId));
  });

  it('takes copies of the disc as one slot, and an unsorted or music disc too', () => {
    const copy = ev('media8/Copies/Paper Kite Films', { fingerprint: 'FP-BOTH', playlists: both.playlists });
    const list = [{ titleId: BOND.id, playlistId: '00001' }, { titleId: PROMISE.id, playlistId: '00002' }];
    const cat = build({
      matches: [
        { discId: both.discId, status: 'unsorted', reason: 'no-title', suggestions: [] },
        { discId: copy.discId, status: 'unsorted', reason: 'no-title', suggestions: [] },
      ],
      entries: [BOND, PROMISE], evidence: [both, copy], owner: films({ [both.discId]: list, [copy.discId]: list }),
    });
    expect(slotsOf(cat, PROMISE.id).map((d) => [d.copies.map((c) => c.discId).sort(), d.playlistId])).toEqual([[[both.discId, copy.discId].sort(), '00002']]);
    expect(slotsOf(cat, BOND.id)).toHaveLength(1);
    // the discs are still Unsorted on their own account
    expect(cat.unsorted.map((u) => u.discId).sort()).toEqual([both.discId, copy.discId].sort());
  });

  it('ignores a film that is a series, unknown, a playlist the disc lacks, or on a hidden disc', () => {
    const base = { matches: [filed(BOTH, BOND.id, null, null)], entries: [BOND, PROMISE, SHOW], evidence: [both] };
    const bad = build({ ...base, owner: films({ [both.discId]: [{ titleId: SHOW.id, playlistId: '00002' }, { titleId: 'anilist:9999', playlistId: '00002' }, { titleId: PROMISE.id, playlistId: '00077' }] }) });
    expect(bad.titles.map((t) => t.id)).toEqual([BOND.id]);
    expect(slotsOf(bad, BOND.id)[0]).not.toHaveProperty('playlistId');
    const hidden = build({ ...base, owner: { ...films({ [both.discId]: [{ titleId: PROMISE.id, playlistId: '00002' }] }), choices: new Map([[both.discId, { kind: 'hidden' }]]) } });
    expect(hidden.titles).toEqual([]);
  });

  it('gives an OVA row one episode, the film\'s playlist, from such a disc', () => {
    const ova = entry('anilist:7004', { english: 'Paper Kite: Side Story' }, { kind: 'movie', format: 'OVA', episodes: 2, runtimeMin: 95 });
    const cat = build({
      matches: [filed(BOTH, BOND.id, null, null)], entries: [BOND, ova], evidence: [both],
      owner: films({ [both.discId]: [{ titleId: ova.id, playlistId: '00002' }] }),
    });
    const season = cat.detail(ova.id)!.seasons[0]!;
    expect(season.discs[0]!.playlistId).toBe('00002');
    expect((season.episodes ?? []).every((e) => e.playlistId === '00002')).toBe(true);
  });
});

describe('a disc in more than one place', () => {
  const ONE = LR_ONE;
  const TWO = LR_TWO;
  const PARTS = LR_PARTS;
  const SPLIT = LR_SPLIT;
  const vols = lrVols();
  const v = (n: number): DiscEvidence => vols[n - 1]!;
  const byVolume = (): Record<string, OwnerChoice> => lrByVolume(vols);
  const byNumber = (): Record<string, OwnerChoice> => Object.fromEntries(vols.map((d, i) => [d.discId, { kind: 'title', titleId: ONE, season: i < 4 ? 1 : 2, disc: i < 4 ? i + 1 : i === 4 ? 5 : i - 4 } as OwnerChoice]));
  const listed = (choices: Record<string, OwnerChoice>, listings = SPLIT): OwnerSnapshot => lrListed(vols, choices, listings);
  const run = (o: OwnerSnapshot, discdb?: Record<string, DiscDbHit>) => {
    const cat = build({ matches: [], entries: [LR1, LR2], evidence: vols, owner: o, ...(discdb ? { discdb } : {}) });
    const seasons = cat.detail(ONE)!.seasons;
    return { cat, one: seasons.find((s) => s.id === `${ONE}#season`)!, two: seasons.find((s) => s.id === `${TWO}#season`)! };
  };

  it('lists Vol.5 last in Season 1 with its first episode, and first in Season 2 with the other two', () => {
    const { one, two } = run(listed(byVolume()));
    expect(one.discs.map((d) => d.copies[0]!.discId)).toEqual([1, 2, 3, 4, 5].map((n) => v(n).discId));
    expect(one.discs[4]).toMatchObject({ also: true, label: 'Vol.5', episodes: { first: 12, last: 12 } });
    expect(one.discs.slice(0, 4).every((d) => d.also === undefined)).toBe(true);
    expect(one.episodes).toHaveLength(12);
    expect(two.discs.map((d) => d.copies[0]!.discId)).toEqual([5, 6, 7, 8, 9].map((n) => v(n).discId));
    expect(two.discs[0]).not.toHaveProperty('also');
    expect(two.discs[0]!.episodes).toEqual({ first: 1, last: 2 });
    expect(two.episodes).toHaveLength(14);
    expect(two.episodes!.slice(0, 2).map((e) => [e.discId, e.startS])).toEqual([[v(5).discId, 24 * 60], [v(5).discId, 48 * 60]]);
  });

  it('orders Vol.5 the same way when the seasons number their discs by position', () => {
    const { one, two } = run(listed(byNumber()));
    expect(one.discs.map((d) => d.copies[0]!.discId)).toEqual([1, 2, 3, 4, 5].map((n) => v(n).discId));
    expect(one.discs[4]).toMatchObject({ also: true, label: 'Vol.5' });
    expect(one.episodes).toHaveLength(12);
    expect(two.discs).toHaveLength(5);
    expect(two.discs.map((d) => d.copies.map((c) => c.discId))).toEqual([5, 6, 7, 8, 9].map((n) => [v(n).discId]));
    expect(two.discs.map((d) => d.number)).toEqual([1, 2, 3, 4, 5]);
    expect(two.episodes).toHaveLength(14);
  });

  it('passes over a share past the episodes the disc has', () => {
    const { one, two } = run(listed(byVolume(), [{ titleId: ONE, season: 1, playlistId: null, episodes: { from: 3, to: 4 } }, SPLIT[1]!]));
    expect(one.discs.map((d) => d.copies[0]!.discId)).toEqual([1, 2, 3, 4].map((n) => v(n).discId));
    expect(one.episodes).toBeNull();
    expect(two.discs[0]!.copies[0]!.discId).toBe(v(5).discId);
    expect(two.episodes).toHaveLength(14);
  });

  it('leaves a narrowing share past the episodes found whole', () => {
    const { two } = run(listed(byVolume(), [{ titleId: ONE, season: 2, playlistId: null, episodes: { from: 3, to: 4 } }]));
    // the whole disc: 3 + 12 = 15 episodes, not the season's 14
    expect(two.discs[0]!.copies[0]!.discId).toBe(v(5).discId);
    expect(two.episodes).toBeNull();
    // the own filing is as an unlisted disc's, and the disc is listed nowhere else
    const plain = run(owner(byVolume()));
    expect(two.discs).toEqual(plain.two.discs);
    expect(run(listed(byVolume(), [{ titleId: ONE, season: 2, playlistId: null, episodes: { from: 3, to: 4 } }])).cat.detail(ONE)!.seasons
      .flatMap((x) => x.discs).filter((d) => d.also !== undefined)).toEqual([]);
  });

  it('renumbers only the listed disc\'s own release in its season', () => {
    // a second release of Season 2 on four discs of 4, 4, 3 and 3 episodes, numbered 1 to 4 by the owner
    const other = [4, 4, 3, 3].map((n, i) => ev(`media8/Lantern Road Season 2 BD/Disc ${i + 1}`, {
      fingerprint: `FP-LRB${i + 1}`, playlists: Array.from({ length: n }, (_, k) => pl(`0000${k + 1}`, 24, [`b${i}${k}`])),
    }));
    const choices = { ...byNumber(), ...Object.fromEntries(other.map((d, i) => [d.discId, { kind: 'title', titleId: ONE, season: 2, disc: i + 1 } as OwnerChoice])) };
    const firstSeen = Object.fromEntries([...vols.map((d) => [d.discId, 1]), ...other.map((d) => [d.discId, 2])]);
    const cat = build({ matches: [], entries: [LR1, LR2], evidence: [...vols, ...other], owner: listed(choices), firstSeen });
    const two = cat.detail(ONE)!.seasons.find((x) => x.id === `${TWO}#season`)!;
    const editions = [two, ...two.editions.filter((ed) => !ed.shown).map((ed) => cat.seasonEdition(ONE, two.id, ed.key)!)];
    const theirs = editions.find((ed) => ed.discs.some((d) => d.copies.some((c) => c.discId === other[0]!.discId)))!;
    expect(theirs.discs.map((d) => [d.number, d.label, d.copies.map((c) => c.discId)])).toEqual(other.map((d, i) => [i + 1, `Disc ${i + 1}`, [d.discId]]));
    expect(theirs.episodes).toHaveLength(14);
    const ours = editions.find((ed) => ed.discs.some((d) => d.copies.some((c) => c.discId === v(5).discId)))!;
    expect(ours.discs.map((d) => d.copies[0]!.discId)).toEqual([5, 6, 7, 8, 9].map((n) => v(n).discId));
    expect(two.editions).toHaveLength(2);
  });

  it('counts a listed disc\'s share, not its TheDiscDB hit, when sorting releases', () => {
    // volumes with a playlist per episode, Vol.5 bought apart; its hit names episodes 1 to 3, which Vol.1 and Vol.2
    // hold in Season 1, so read whole it would split Season 1 into two releases
    const each = PARTS.map((n, i) => ev(i === 4 ? 'media8/Lantern Road Single/Lantern Road Vol.5' : `media7/Lantern Road/Lantern Road Vol.${i + 1}`, {
      fingerprint: `FP-LR${i + 1}`, playlists: Array.from({ length: n }, (_, k) => pl(`0000${k + 1}`, 24, [`${i + 1}0${k}`])),
    }));
    const hit: DiscDbHit = { title: 'Lantern Road', year: null, kind: 'series', tmdbId: null, season: 2, episodes: [1, 2, 3].map((n) => ({ playlist: `0000${n}`, season: 2, episode: n, name: null })) };
    const choices = Object.fromEntries(each.map((d, i) => [d.discId, { kind: 'title', titleId: ONE, season: i < 4 ? 1 : 2, disc: null, volume: i + 1 } as OwnerChoice]));
    const o: OwnerSnapshot = { ...owner(choices), discListings: new Map([[each[4]!.discId, SPLIT]]) };
    const firstSeen = Object.fromEntries(each.map((d, i) => [d.discId, i === 4 ? 2 : 1]));
    const cat = build({ matches: [], entries: [LR1, LR2], evidence: each, owner: o, discdb: { 'FP-LR5': hit }, firstSeen });
    const one = cat.detail(ONE)!.seasons.find((x) => x.id === `${ONE}#season`)!;
    expect(one.editions).toEqual([]);
    expect(one.discs.map((d) => d.copies[0]!.discId)).toEqual([1, 2, 3, 4, 5].map((n) => each[n - 1]!.discId));
    expect(one.discs[4]!.episodes).toEqual({ first: 12, last: 12 });
  });

  it('skips TheDiscDB in a season where a disc holds a share', () => {
    const hit = (n: number): DiscDbHit => ({ title: 'Lantern Road', year: null, kind: 'series', tmdbId: null, season: 2, episodes: [{ playlist: '00001', season: 2, episode: n, name: `Hit ${n}` }] });
    const { two } = run(listed(byVolume()), Object.fromEntries([5, 6, 7, 8, 9].map((n) => [`FP-LR${n}`, hit(n)])));
    expect(two.episodes).toHaveLength(14);
    expect(two.episodes!.every((e) => e.name === null)).toBe(true);
  });
});

describe('releases in a season with no listings', () => {
  it('counts a disc that is only a play-all as holding no episodes, as it always has', () => {
    // one release of a disc of three episode playlists and a disc that is only a play-all; a second release's lone
    // disc 2, whose episodes are unknown, joins it, since the play-all disc counts as holding none
    const show = entry('anilist:990720', { english: 'Tidewater' }, { episodes: 6, runtimeMin: 24 });
    const d1 = ev('media7/Tidewater/Tidewater Disc 1', { fingerprint: 'FP-TW1', playlists: [pl('00001', 24, ['a1']), pl('00002', 24, ['a2']), pl('00003', 24, ['a3'])] });
    const d2 = ev('media7/Tidewater/Tidewater Disc 2', {
      fingerprint: 'FP-TW2', playlists: [{ id: '00001', durationS: 72 * 60, chapters: 3, clips: ['b1', 'b2', 'b3'], items: [1440, 1440, 1440] }],
    });
    const lone = ev('media8/Tidewater Single/Tidewater Disc 2', { fingerprint: 'FP-TW3', playlists: [pl('00001', 16, ['c1'])] });
    const cat = build({
      matches: [], entries: [show], evidence: [d1, d2, lone], firstSeen: { [d1.discId]: 1, [d2.discId]: 1, [lone.discId]: 2 },
      owner: owner(Object.fromEntries([[d1.discId, 1], [d2.discId, 2], [lone.discId, 2]].map(([discId, n]) => [discId, { kind: 'title', titleId: show.id, season: 1, disc: n } as OwnerChoice]))),
    });
    const season = cat.detail(show.id)!.seasons[0]!;
    expect(season.editions).toEqual([]);
    expect(season.discs.map((d) => d.copies.map((c) => c.discId).sort())).toEqual([[d1.discId], [d2.discId, lone.discId].sort()]);
  });
});
