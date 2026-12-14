import { describe, expect, it } from 'vitest';
import type { DiscSlot, EpisodeRef, PlaybackPlace, SeasonDetail, TitleDetail, TitleKind, TitleSummary } from '@seikou/nas/nas-api';
import { buildCatalogue } from './catalogue';
import type { Catalogue } from './catalogue';
import { build, LR1, LR2, LR_ONE, lrByVolume, lrListed, lrVols } from './catalogue-fixtures';
import type { DiscEvidence } from './disc-evidence';
import type { DiscMatch } from './match';
import type { Entry } from './sources';
import type { EncodeCatalogue, EncodeEpisode, EncodeShow } from './encode-catalogue';
import { continueWatching, continueWatchingEncodes, encodeShowProgress, titleProgress } from './up-next';

// Every name here is made up.

const summary = (id: string, kind: TitleKind, display: string): TitleSummary => ({
  id, kind, names: { english: null, romaji: null, native: null, synonyms: [], display }, poster: `art-${id}`, year: null, seasons: 1, discs: 1, addedAt: 0, own: false,
});
const ep = (number: number, discId: string, playlistId: string): EpisodeRef => ({ number, name: null, runtimeMin: 24, discId, playlistId });
const slot = (discId: string, ...copies: string[]): DiscSlot => ({ number: 1, label: 'Disc 1', copies: [discId, ...copies].map((d) => ({ discId: d, root: 'r', folder: d, displayName: null })), rereadReason: null, episodes: null });
const season = (id: string, number: number | null, discs: DiscSlot[], episodes: EpisodeRef[] | null): SeasonDetail => ({ id, label: '', number, seasonNumber: number, part: null, joins: null, prequelId: null, seriesId: id, discs, episodes, extras: [], editions: [] });

const star = summary('star', 'series', 'Starfall Wanderer');
const starDetail: TitleDetail = {
  title: star, banner: null, related: [], extras: [], seriesId: star.id, splitFrom: null, joinedWith: null,
  seasons: [
    season('s1', 1, [slot('dA', 'dA2'), slot('dB')], [ep(1, 'dA', '00001'), ep(2, 'dA', '00002'), ep(3, 'dB', '00001')]),
    season('s2', 2, [slot('dC')], [ep(1, 'dC', '00001')]),
  ],
};
const unknown = summary('unk', 'series', 'Moon Harbor');
const unknownDetail: TitleDetail = {
  title: unknown, banner: null, related: [], extras: [], seriesId: unknown.id, splitFrom: null, joinedWith: null,
  seasons: [season('u1', 1, [slot('dU')], [ep(1, 'dU', '00001')]), season('u2', 2, [slot('dV')], null)],
};
const film = summary('film', 'movie', 'Lantern Road');
const filmDetail: TitleDetail = { title: film, banner: null, related: [], extras: [], seriesId: film.id, splitFrom: null, joinedWith: null, seasons: [season('m', null, [slot('dM')], [ep(1, 'dM', '00001')])] };

const catalogue: Catalogue = {
  titles: [star, unknown, film],
  detail: (id) => ({ star: starDetail, unk: unknownDetail, film: filmDetail })[id] ?? null,
  unsorted: [], hidden: [], art: () => null, provisional: [], aliasOf: () => null, rereadings: [], editionOf: () => null, editionKey: (_t: string, _s: string, k: string) => k, seasonEdition: () => null, listingRuntime: () => null, ownRuntime: () => null,
};

const settings = { pgLanguage: null, textFiles: [], audioLanguage: null, psr1: 1, psr2: 2, psr3: 3, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false };
const place = (discId: string, playlistId: string, over: Partial<PlaybackPlace> = {}): PlaybackPlace => ({
  discKey: `d.${discId.padEnd(16, '0')}`, discId, playlistId, timeUs: 5_000_000, durationUs: 60_000_000, finished: false, mode: 'none', title: null,
  psrs: [], gprs: null, settings, updatedAt: 1000, deviceName: 'Phone', ...over,
});
const discsOf = (key: string): string[] => (key.startsWith('d.') ? [key.slice(2, 2 + key.slice(2).replace(/0+$/, '').length)] : key === 'f.COPY' ? ['dA', 'dA2'] : []);
const run = (places: PlaybackPlace[]) => continueWatching(places, catalogue, discsOf, (id) => `d.${id}`);

describe('continueWatching', () => {
  it('shows an unfinished place as a resume card with its catalogue fields', () => {
    const [item] = run([place('dA', '00002')]);
    expect(item).toMatchObject({
      kind: 'resume', discId: 'dA', playlistId: '00002', timeUs: 5_000_000, titleId: 'star', titleName: 'Starfall Wanderer', poster: 'art-star',
      seasonId: 's1', seasonNumber: 1, episode: 2, kindOfTitle: 'series',
    });
  });

  it('keeps null catalogue fields for a place the catalogue does not know', () => {
    const [item] = run([place('dZ', '00009')]);
    expect(item).toMatchObject({ kind: 'resume', titleId: null, titleName: null, poster: null, seasonId: null, seasonNumber: null, episode: null, kindOfTitle: null });
  });

  it('offers the next episode of the season after a finished one', () => {
    const items = run([place('dA', '00001', { finished: true, updatedAt: 2000 })]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'up-next', discId: 'dA', playlistId: '00002', discKey: 'd.dA', timeUs: 0, durationUs: 24 * 60_000_000, episode: 2, seasonNumber: 1, updatedAt: 2000, deviceName: 'Phone' });
  });

  it('moves on to the next season\'s first episode, on another disc', () => {
    const [item] = run([place('dB', '00001', { finished: true })]);
    expect(item).toMatchObject({ kind: 'up-next', discId: 'dC', playlistId: '00001', seasonId: 's2', seasonNumber: 2, episode: 1 });
  });

  it('leaves out a place near its start, which then holds back no Up next card', () => {
    expect(run([place('dA', '00002', { timeUs: 2_999_999 })])).toEqual([]); // under 5% of 60 s
    expect(run([place('dA', '00002', { timeUs: 3_000_000 })])).toHaveLength(1);
    const items = run([place('dA', '00001', { finished: true, updatedAt: 2000 }), place('dA', '00002', { timeUs: 1_000_000, updatedAt: 3000 })]);
    expect(items.map((i) => [i.kind, i.playlistId])).toEqual([['up-next', '00002']]);
  });

  it("carries the finished episode's settings on an Up next card, and none on a resume card", () => {
    const chosen = { ...settings, audioLanguage: 'jpn', shaderSet: 'Mode A', volume: 0.5 };
    const items = run([place('dB', '00001', { finished: true, settings: chosen, updatedAt: 2000 }), place('dZ', '00009')]);
    expect(items.map((i) => [i.kind, i.settings])).toEqual([['up-next', chosen], ['resume', null]]);
  });

  it('drops a series whose last episode is finished', () => {
    expect(run([place('dC', '00001', { finished: true })])).toEqual([]);
  });

  it('drops a series whose next episode is unknown', () => {
    expect(run([place('dU', '00001', { finished: true })])).toEqual([]);
  });

  it('drops a finished movie', () => {
    expect(run([place('dM', '00001', { finished: true })])).toEqual([]);
  });

  it('is suppressed by a newer place of the series, or a place of the next episode', () => {
    const finished = place('dA', '00001', { finished: true, updatedAt: 2000 });
    expect(run([finished, place('dB', '00001', { updatedAt: 3000 })]).map((i) => i.kind)).toEqual(['resume']);
    expect(run([finished, place('dA', '00002', { updatedAt: 1500 })]).map((i) => i.kind)).toEqual(['resume']);
  });

  it('leads on only from the series\' newest finished episode', () => {
    const items = run([place('dA', '00001', { finished: true, updatedAt: 1000 }), place('dA', '00002', { finished: true, updatedAt: 2000 })]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'up-next', discId: 'dB', episode: 3 });
  });

  it('finds an episode through a place on another copy with the same fingerprint', () => {
    const copy = place('dA2', '00001', { discKey: 'f.COPY', finished: true });
    expect(run([copy])[0]).toMatchObject({ kind: 'up-next', discId: 'dA', episode: 2 });
    expect(run([place('dA2', '00001', { discKey: 'f.COPY' })])[0]).toMatchObject({ kind: 'resume', episode: 1, titleId: 'star' });
  });

  it('lists 50 cards at most, newest first', () => {
    const places = Array.from({ length: 51 }, (_, i) => place('dZ', String(i).padStart(5, '0'), { updatedAt: 1000 + i }));
    const items = run(places);
    expect(items).toHaveLength(50);
    expect(items[0]!.updatedAt).toBe(1050);
    expect(items[49]!.updatedAt).toBe(1001);
  });
});

describe('titleProgress', () => {
  it('maps each copy of a title\'s discs and playlists to the place', () => {
    const progress = titleProgress(
      [place('dA2', '00001', { discKey: 'f.COPY', timeUs: 7, durationUs: 9 }), place('dB', '00001', { finished: true }), place('dZ', '00001')],
      starDetail, discsOf,
    );
    expect(progress).toEqual({
      dA: { '00001': { timeUs: 7, durationUs: 9, finished: false } },
      dA2: { '00001': { timeUs: 7, durationUs: 9, finished: false } },
      dB: { '00001': { timeUs: 5_000_000, durationUs: 60_000_000, finished: true } },
    });
  });
});

describe('editions', () => {
  // Paper Kite, a made-up TMDB series: season 1 as a US 2-disc set and a Japanese 6-volume set, season 2 as a Japanese
  // 2-volume set only. The owner prefers the Japanese release.
  const show: Entry = {
    source: 'tmdb', id: 'tmdb-tv:991', kind: 'series', format: null, names: { english: 'Paper Kite', romaji: null, native: null, synonyms: [] },
    animation: true, year: 2020, episodes: null, runtimeMin: null, seasons: [{ number: 1, episodes: 12, runtimeMin: 24 }, { number: 2, episodes: 4, runtimeMin: 24 }],
    relations: [], poster: null, banner: null,
  };
  const pl = (n: number): DiscEvidence['playlists'][number] => ({ id: String(n).padStart(5, '0'), durationS: 24 * 60, chapters: 6, clips: [String(n).padStart(5, '0')] });
  const disc = (path: string, episodes: number, audio: string[]): DiscEvidence => ({
    discId: `id:${path}`, path, fingerprint: null, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [],
    playlists: Array.from({ length: episodes }, (_, i) => pl(i + 1)), dynamicRange: null, languages: { audio, subtitles: [] },
  });
  const us = [1, 2].map((n) => disc(`media1/Paper Kite US/Disc ${n}`, 6, ['eng', 'jpn']));
  const jp = [1, 2, 3, 4, 5, 6].map((n) => disc(`media2/Paper Kite Vol.1-6/Vol.${n}`, 2, ['jpn']));
  const jp2 = [1, 2].map((n) => disc(`media2/Paper Kite S2 Vol.1-2/Vol.${n}`, 2, ['jpn']));
  const filed = (d: DiscEvidence, season: number, n: number): DiscMatch => ({ discId: d.discId, status: 'filed', entryId: show.id, season, disc: n, bonus: false, via: ['folder'] });
  const jpKey = `set:${jp[0]!.discId}`;
  const usKey = `set:${us[0]!.discId}`;
  const firstSeen = new Map([...us.map((d) => [d.discId, 1000] as const), ...jp.map((d) => [d.discId, 2000] as const), ...jp2.map((d) => [d.discId, 3000] as const)]);
  const kite = buildCatalogue({
    matches: [...us.map((d, i) => filed(d, 1, i + 1)), ...jp.map((d, i) => filed(d, 1, i + 1)), ...jp2.map((d, i) => filed(d, 2, i + 1))],
    entries: new Map([[show.id, show]]), evidence: [...us, ...jp, ...jp2],
    owner: {
      choices: new Map(), ownTitles: [], displayNames: new Map(), gate: null, seasonLinks: new Map(), seriesLinks: new Map(), seriesJoins: new Map(), keepAsFiled: new Set(),
      editions: { moves: new Map(), names: new Map(), merged: new Map(), preferred: new Map([[show.id, jpKey]]) },
    },
    discdb: { lookup: () => null }, addedAt: new Map(), firstSeen: (id) => firstSeen.get(id) ?? 0, downloadRoots: new Set(), music: new Map(), folderCovers: new Map(),
    tmdbSeasons: null, splitLinks: new Set(), joinLinks: new Set(),
  });
  const kitePlace = (d: DiscEvidence, playlist: number, over: Partial<PlaybackPlace> = {}): PlaybackPlace =>
    place(d.discId, String(playlist).padStart(5, '0'), { discKey: `d.${d.discId}`, ...over });
  const watch = (places: PlaybackPlace[]) => continueWatching(places, kite, () => [], (id) => `d.${id}`);

  it('the catalogue shows the Japanese edition, and the US one is there to ask for', () => {
    const s1 = kite.detail(show.id)!.seasons[0]!;
    expect(s1.editions.map((e) => [e.key, e.shown])).toEqual([[jpKey, true], [usKey, false]]);
    expect(s1.episodes!.every((e) => jp.some((d) => d.discId === e.discId))).toBe(true);
    const part = kite.seasonEdition(show.id, s1.id, usKey)!;
    expect(part.episodes!.map((e) => [e.number, e.discId, e.playlistId])).toEqual(
      [...[1, 2, 3, 4, 5, 6].map((n) => [n, us[0]!.discId, pl(n).id]), ...[1, 2, 3, 4, 5, 6].map((n) => [n + 6, us[1]!.discId, pl(n).id])],
    );
    expect(part.discs.map((d) => [d.label, d.episodes])).toEqual([['Disc 1', { first: 1, last: 6 }], ['Disc 2', { first: 7, last: 12 }]]);
    expect(kite.seasonEdition(show.id, s1.id, 'set:nowhere')).toBeNull();
    expect(kite.seasonEdition(show.id, 'nowhere', usKey)).toBeNull();
  });

  it('places and subtitles on the other edition', () => {
    const s1 = kite.detail(show.id)!.seasons[0]!;
    const [item] = watch([kitePlace(us[1]!, 2)]);
    expect(item).toMatchObject({ kind: 'resume', discId: us[1]!.discId, titleId: show.id, titleName: 'Paper Kite', seasonId: s1.id, seasonNumber: 1, episode: 8 });
    const progress = titleProgress([kitePlace(us[1]!, 2), kitePlace(jp[0]!, 1, { finished: true })], kite.detail(show.id)!, () => [], kite);
    expect(progress[us[1]!.discId]).toEqual({ '00002': { timeUs: 5_000_000, durationUs: 60_000_000, finished: false } });
    expect(progress[jp[0]!.discId]).toEqual({ '00001': { timeUs: 5_000_000, durationUs: 60_000_000, finished: true } });
    // without the catalogue only the shown edition's discs count, as before editions
    expect(titleProgress([kitePlace(us[1]!, 2)], kite.detail(show.id)!, () => [])).toEqual({});
  });

  it('up next stays in the edition being watched', () => {
    const [next] = watch([kitePlace(us[0]!, 3, { finished: true })]);
    expect(next).toMatchObject({ kind: 'up-next', discId: us[0]!.discId, playlistId: '00004', discKey: `d.${us[0]!.discId}`, seasonNumber: 1, episode: 4 });
    // across the set's discs
    const [later] = watch([kitePlace(us[0]!, 6, { finished: true })]);
    expect(later).toMatchObject({ kind: 'up-next', discId: us[1]!.discId, playlistId: '00001', episode: 7 });
    // the Japanese edition's next episode leads on in the Japanese edition
    const [jpNext] = watch([kitePlace(jp[1]!, 2, { finished: true })]);
    expect(jpNext).toMatchObject({ kind: 'up-next', discId: jp[2]!.discId, playlistId: '00001', episode: 5 });
    // a place of its own on the next US episode holds the card back, and it resumes there instead
    const items = watch([kitePlace(us[0]!, 3, { finished: true, updatedAt: 1000 }), kitePlace(us[0]!, 4, { updatedAt: 500 })]);
    expect(items.map((i) => [i.kind, i.discId, i.episode])).toEqual([['resume', us[0]!.discId, 4]]);
  });

  it('up next falls back to the preferred edition in the next season', () => {
    const s2 = kite.detail(show.id)!.seasons[1]!;
    expect(s2.editions).toEqual([]);
    const [next] = watch([kitePlace(us[1]!, 6, { finished: true })]);
    expect(next).toMatchObject({ kind: 'up-next', discId: jp2[0]!.discId, playlistId: '00001', seasonId: s2.id, seasonNumber: 2, episode: 1 });
  });
});

describe('encodes', () => {
  const episode = (anilistId: number, n: number): EncodeEpisode => ({ episode: n, id: `${anilistId}-${n}`, title: `Ep ${n}`, durationMs: 1_440_000 });
  const show: EncodeShow = {
    id: '990001', name: 'Lantern Road', poster: 'art-lr',
    seasons: [
      { title: { source: 'anilist', anilistId: 990001 }, anilistId: 990001, name: 'Season 1', kind: 'season', number: 1, label: null, episodes: [episode(990001, 1), episode(990001, 2)] },
      { title: { source: 'anilist', anilistId: 990002 }, anilistId: 990002, name: 'Season 2', kind: 'season', number: 2, label: null, episodes: [episode(990002, 1)] },
      { title: { source: 'anilist', anilistId: 990003 }, anilistId: 990003, name: 'Lantern Road: The Film', kind: 'film', number: null, label: null, episodes: [episode(990003, 1)] },
    ],
  };
  const lone: EncodeShow = { id: '990009', name: 'Quiet Film', poster: null, seasons: [{ title: { source: 'anilist', anilistId: 990009 }, anilistId: 990009, name: 'Quiet Film', kind: 'film', number: null, label: null, episodes: [episode(990009, 1)] }] };
  const encodes: EncodeCatalogue = { shows: [show, lone], show: (id) => [show, lone].find((s) => s.id === id) ?? null, art: new Map() };
  const at = (anilistId: number, n: number, over: Partial<PlaybackPlace> = {}): PlaybackPlace =>
    place(`${anilistId}-${n}`, 'mkv', { discKey: `e.${anilistId}.${n}`, ...over });

  it('continue watching lists encodes only in the encodes list', () => {
    const disc = place('dA', '00001');
    const enc = at(990001, 1);
    expect(run([disc, enc]).map((i) => i.discId)).toEqual(['dA']);
    const items = continueWatchingEncodes([disc, enc], encodes);
    expect(items).toEqual([{
      kind: 'resume', encodeId: '990001-1', discKey: '', discId: '', playlistId: 'mkv', timeUs: 5_000_000, durationUs: 60_000_000,
      titleId: '990001', titleName: 'Lantern Road', poster: 'art-lr', seasonId: '990001', seasonNumber: 1, seasonPart: null, episode: 1, kindOfTitle: 'series',
      updatedAt: 1000, deviceName: 'Phone', settings: null,
    }]);
  });

  it('continue item carries season and part labels', () => {
    const labelled: EncodeShow = { ...show, seasons: [{ ...show.seasons[1]!, number: 4, label: { season: 3, part: 2 } }] };
    const cat2: EncodeCatalogue = { shows: [labelled], show: () => labelled, art: new Map() };
    const [card] = continueWatchingEncodes([at(990002, 1)], cat2);
    expect(card).toMatchObject({ seasonNumber: 3, seasonPart: 2 });
    const parted: TitleDetail = { ...starDetail, seasons: [{ ...starDetail.seasons[0]!, seasonNumber: 3, part: 2 }] };
    const cat: Catalogue = { ...catalogue, detail: (id) => (id === 'star' ? parted : null) };
    expect(continueWatching([place('dA', '00001')], cat, discsOf, (id) => `d.${id}`)[0]).toMatchObject({ seasonNumber: 3, seasonPart: 2 });
  });

  it('up next after a finished encode episode is the next encode episode', () => {
    const finishedSettings = { ...settings, audioLanguage: 'jpn', textOn: true };
    const [card] = continueWatchingEncodes([at(990001, 1, { finished: true, settings: finishedSettings, updatedAt: 2000 })], encodes);
    expect(card).toMatchObject({ kind: 'up-next', encodeId: '990001-2', episode: 2, seasonNumber: 1, timeUs: 0, durationUs: 1_440_000_000, settings: finishedSettings, updatedAt: 2000 });
    expect(continueWatchingEncodes([at(990001, 2, { finished: true })], encodes)[0]).toMatchObject({ kind: 'up-next', encodeId: '990002-1', seasonNumber: 2 });
    // none follows the last season or a film
    expect(continueWatchingEncodes([at(990002, 1, { finished: true })], encodes)).toEqual([]);
    expect(continueWatchingEncodes([at(990009, 1, { finished: true })], encodes)).toEqual([]);
    // the next episode's own place wins, and a newer place in the show holds Up next back
    expect(continueWatchingEncodes([at(990001, 1, { finished: true, updatedAt: 2000 }), at(990001, 2, { updatedAt: 1500 })], encodes).map((i) => [i.kind, i.encodeId])).toEqual([['resume', '990001-2']]);
    expect(continueWatchingEncodes([at(990001, 1, { finished: true, updatedAt: 2000 }), at(990003, 1, { updatedAt: 3000 })], encodes).map((i) => [i.kind, i.encodeId])).toEqual([['resume', '990003-1']]);
  });

  it('a short place makes no card, and an encode gone from the catalogue keeps a bare resume card', () => {
    expect(continueWatchingEncodes([at(990001, 1, { timeUs: 1_000_000 })], encodes)).toEqual([]);
    expect(continueWatchingEncodes([at(990005, 1)], encodes)[0]).toMatchObject({ kind: 'resume', encodeId: '990005-1', titleId: null, titleName: null, episode: null });
    expect(continueWatchingEncodes([at(990005, 1, { finished: true })], encodes)).toEqual([]);
    expect(continueWatchingEncodes([at(990009, 1)], encodes)[0]).toMatchObject({ kindOfTitle: 'movie', titleName: 'Quiet Film' });
  });

  it('a TMDB episode makes a resume card and leads on to the next season', () => {
    const tvEp = (season: number, n: number): EncodeEpisode => ({ episode: n, id: `tv990101s${season}-${n}`, title: null, durationMs: 1_440_000 });
    const tv: EncodeShow = {
      id: 'tv990101', name: 'Brasswick Lane', poster: null,
      seasons: [
        { title: { source: 'tmdb-tv', tmdbId: 990101, season: 1 }, anilistId: null, name: 'Season 1', kind: 'season', number: 1, label: null, episodes: [tvEp(1, 1)] },
        { title: { source: 'tmdb-tv', tmdbId: 990101, season: 2 }, anilistId: null, name: 'Season 2', kind: 'season', number: 2, label: null, episodes: [tvEp(2, 1)] },
      ],
    };
    const cat: EncodeCatalogue = { shows: [tv], show: (id) => (id === tv.id ? tv : null), art: new Map() };
    const tvAt = (season: number, n: number, over: Partial<PlaybackPlace> = {}): PlaybackPlace =>
      place(`tv990101s${season}-${n}`, 'mkv', { discKey: `e.tv990101s${season}.${n}`, ...over });
    expect(continueWatchingEncodes([tvAt(1, 1)], cat)).toEqual([expect.objectContaining({
      kind: 'resume', encodeId: 'tv990101s1-1', titleId: 'tv990101', titleName: 'Brasswick Lane', seasonId: 'tv990101s1', seasonNumber: 1, seasonPart: null, kindOfTitle: 'series',
    })]);
    expect(continueWatchingEncodes([tvAt(1, 1, { finished: true })], cat)[0]).toMatchObject({ kind: 'up-next', encodeId: 'tv990101s2-1', seasonId: 'tv990101s2' });
  });

  it("a show's progress is keyed by encode id", () => {
    const progress = encodeShowProgress([at(990001, 1, { finished: true }), at(990002, 1, { timeUs: 7 }), at(990009, 1), place('dA', '00001')], show);
    expect(progress).toEqual({
      '990001-1': { mkv: { timeUs: 5_000_000, durationUs: 60_000_000, finished: true } },
      '990002-1': { mkv: { timeUs: 7, durationUs: 60_000_000, finished: false } },
    });
  });
});

describe('episodes inside a play-all', () => {
  const part = (number: number, discId: string, startS: number): EpisodeRef => ({ number, name: null, runtimeMin: 24, discId, playlistId: '00009', startS, endS: startS + 1440 });
  const wide = summary('wide', 'series', 'Paper Lanterns');
  const wideDetail: TitleDetail = {
    title: wide, banner: null, related: [], extras: [], seriesId: wide.id, splitFrom: null, joinedWith: null,
    seasons: [season('w1', 1, [slot('dW'), slot('dX')], [part(1, 'dW', 0), part(2, 'dW', 1440), part(3, 'dX', 0), part(4, 'dX', 1440)])],
  };
  const cat: Catalogue = { ...catalogue, titles: [wide], detail: (id) => (id === 'wide' ? wideDetail : null) };
  const go = (places: PlaybackPlace[]) => continueWatching(places, cat, discsOf, (id) => `d.${id}`);

  it('names the episode the place is in', () => {
    const [card] = go([place('dW', '00009', { timeUs: 1800e6, durationUs: 2880e6 })]);
    expect(card).toMatchObject({ kind: 'resume', titleId: 'wide', episode: 2, timeUs: 1800e6 });
    expect(go([place('dW', '00009', { timeUs: 600e6, durationUs: 2880e6 })])[0]).toMatchObject({ episode: 1 });
  });

  it('leads on from a finished play-all to the episode after its last', () => {
    const [card] = go([place('dW', '00009', { timeUs: 2870e6, durationUs: 2880e6, finished: true })]);
    expect(card).toMatchObject({ kind: 'up-next', discId: 'dX', playlistId: '00009', episode: 3 });
  });
});

describe('a play-all listed in two seasons', () => {
  const vols = lrVols();
  const cat = build({ matches: [], entries: [LR1, LR2], evidence: vols, owner: lrListed(vols, lrByVolume(vols)) });
  const v5 = vols[4]!;
  const at = (minutes: number, over: Partial<PlaybackPlace> = {}): PlaybackPlace =>
    place(v5.discId, '00001', { discKey: `d.${v5.discId}`, timeUs: minutes * 60_000_000, durationUs: 72 * 60_000_000, ...over });
  const go = (p: PlaybackPlace) => continueWatching([p], cat, () => [], (d) => `d.${d}`);
  const seasonOf = (n: number): string => `anilist:99071${n - 1}#season`;

  it('names Season 1 episode 12 in the first part', () => {
    expect(go(at(12))).toEqual([expect.objectContaining({ kind: 'resume', titleId: LR_ONE, seasonId: seasonOf(1), seasonNumber: 1, episode: 12 })]);
  });

  it('names Season 2 episode 1 in the second part', () => {
    expect(go(at(36))).toEqual([expect.objectContaining({ kind: 'resume', seasonId: seasonOf(2), seasonNumber: 2, episode: 1 })]);
  });

  it('names Season 2 episode 2 in the third part', () => {
    expect(go(at(60))).toEqual([expect.objectContaining({ kind: 'resume', seasonNumber: 2, episode: 2 })]);
  });

  it('leads on to Season 2 episode 3 on Vol.6 once the play-all is finished', () => {
    expect(go(at(72, { finished: true }))).toEqual([
      expect.objectContaining({ kind: 'up-next', discId: vols[5]!.discId, playlistId: '00001', seasonId: seasonOf(2), seasonNumber: 2, episode: 3 }),
    ]);
  });
});
