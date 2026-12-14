// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NasClient, NasError } from '../../src/nas/client';
import type { TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import { anilistPlace, DETAIL_TTL_MS, NasTitles, seasonTitle } from '../../src/nas/nas-titles';
import { pairWithNas } from '../../src/nas/pairing';
import type { AppContext } from '../../src/server/http';
import { startNasTestServer, type NasTestServer } from './nas-test-server';

const UUID = '3f2a9c1e-7b4d-4e58-9a61-0c5d8e2f7b13';

describe('seasonTitle', () => {
  it('names the title of every season id the catalogue makes', () => {
    expect(seasonTitle('anilist:990001#season')).toEqual({ source: 'anilist', anilistId: 990001 });
    expect(seasonTitle('anilist:990001#discs')).toEqual({ source: 'anilist', anilistId: 990001 });
    expect(seasonTitle('tmdb-tv:990101#s2')).toEqual({ source: 'tmdb-tv', tmdbId: 990101, season: 2 });
    expect(seasonTitle('tmdb-movie:990103#discs')).toEqual({ source: 'tmdb-movie', tmdbId: 990103 });
    expect(seasonTitle(`own:${UUID}#s3`)).toEqual({ source: 'own', ownId: UUID, season: 3 });
    expect(seasonTitle(`own:${UUID}#discs`)).toEqual({ source: 'own', ownId: UUID, season: null });
  });

  it('answers null for a season the NAS has no title for yet, and for anything else', () => {
    expect(seasonTitle('anilist:990001#s2')).toBeNull();
    expect(seasonTitle('tmdb-tv:990101#discs')).toBeNull();
    expect(seasonTitle('tmdb-tv:990101#s0')).toBeNull();
    expect(seasonTitle('tmdb-movie:990103#s1')).toBeNull();
    expect(seasonTitle(`own:${UUID.toUpperCase()}#s1`)).toBeNull();
    expect(seasonTitle('music:x#discs')).toBeNull();
    expect(seasonTitle('')).toBeNull();
  });
});

describe('anilistPlace', () => {
  it('a spin-off answers its raw series id', () => {
    const spin = summary('anilist:990502~split', 'series');
    const d = { ...detail(spin, [['anilist:990502#season', 3]]), seriesId: 'anilist:990500' };
    expect(anilistPlace([spin], { [spin.id]: d }, 990502)).toEqual({ titleId: 'anilist:990500', season: 3 });
    // an older NAS sends no seriesId
    const { seriesId: _seriesId, ...old } = d;
    expect(anilistPlace([spin], { [spin.id]: old as TitleDetail }, 990502)).toEqual({ titleId: 'anilist:990502~split', season: 3 });
  });
  const summary = (id: string, kind: 'series' | 'movie'): TitleSummary =>
    ({ id, kind, names: { english: id, romaji: null, native: null, synonyms: [], display: null }, poster: null, year: null, seasons: 0, discs: 0, addedAt: 0, own: false }) as TitleSummary;
  const detail = (t: TitleSummary, seasons: [string, number | null][]): TitleDetail => ({
    title: t,
    banner: null,
    related: [],
    seriesId: t.id,
    splitFrom: null,
    joinedWith: null,
    extras: [],
    seasons: seasons.map(([id, number]) => ({ id, label: id, number, seasonNumber: number, part: null, joins: null, prequelId: null, seriesId: t.id, discs: [], episodes: null, extras: [], editions: [] })),
  });
  const series = summary('anilist:990201', 'series');
  const film = summary('anilist:990301', 'movie');
  const ova = summary('anilist:990401', 'series');
  const titles = [series, film, ova];
  const details = {
    [series.id]: detail(series, [
      ['anilist:990201#season', 1],
      ['anilist:990202#season', 2],
      ['anilist:990201#s3', 3],
    ]),
    [film.id]: detail(film, [['anilist:990301#discs', null]]),
    [ova.id]: detail(ova, [['anilist:990401#discs', null]]),
  };

  it("gives a series member its series and its season's number", () => {
    expect(anilistPlace(titles, details, 990201)).toEqual({ titleId: 'anilist:990201', season: 1 });
    expect(anilistPlace(titles, details, 990202)).toEqual({ titleId: 'anilist:990201', season: 2 });
  });

  it('gives an entry of its own (a film, a non-TV entry) its title and no season', () => {
    expect(anilistPlace(titles, details, 990301)).toEqual({ titleId: 'anilist:990301', season: null });
    expect(anilistPlace(titles, details, 990401)).toEqual({ titleId: 'anilist:990401', season: null });
    expect(anilistPlace([film], {}, 990301)).toEqual({ titleId: 'anilist:990301', season: null });
  });

  it('answers null for an entry the catalogue does not hold', () => {
    expect(anilistPlace(titles, details, 990999)).toBeNull();
    expect(anilistPlace(titles, details, 990203)).toBeNull();
  });
});

describe('NasTitles reading the NAS', () => {
  let nas: NasTestServer;
  let dir: string;
  let app: AppContext;
  let titles: NasTitles;
  let clock = 0;
  /** The NAS requests of the title routes, `titles`, `titles/<id>` and `encodes/ids`. */
  let requests: string[];

  beforeAll(async () => {
    nas = await startNasTestServer({
      titles: true,
      titleDiscs: { 'Anime/Lantern Road/Lantern Road Vol.1': 'disc1', 'Anime/Paper Boats/Paper Boats Vol.1': 'disc-vm' },
    });
  });
  afterAll(() => nas.close());
  beforeEach(async () => {
    requests = [];
    clock = 1_000_000;
    dir = mkdtempSync(join(tmpdir(), 'nas-titles-unit-'));
    await pairWithNas(dir, { code: await nas.ownerCode(), base: nas.base }, 'Seikou encoder on test');
    const client = (await NasClient.load(dir, (input, init) => {
      const path = new URL(String(input)).pathname.replace(/^\/api\//, '');
      if (path === 'titles' || path.startsWith('titles/') || path === 'encodes/ids') requests.push(decodeURIComponent(path));
      return fetch(input, init);
    }))!;
    app = { dataDir: dir, token: 't', webDir: null, tools: null, remuxTools: null, sources: {} as AppContext['sources'], roots: [], nas: { client } };
    titles = new NasTitles(app, () => clock);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const details = (): string[] => requests.filter((r) => r.startsWith('titles/'));
  const file = (): string => join(dir, 'nas-titles.json');

  it('reads the list and the encoded ids every time, and each title detail once within ten minutes', async () => {
    await titles.shows(app.nas.client!);
    expect(requests.filter((r) => r === 'titles')).toHaveLength(1);
    expect(details().sort()).toEqual(['titles/anilist:990001', 'titles/tmdb-tv:990111']);
    requests = [];
    clock += DETAIL_TTL_MS - 1;
    await titles.shows(app.nas.client!);
    expect(requests.sort()).toEqual(['encodes/ids', 'titles']);
  });

  it('reads the details again after ten minutes, and on refresh', async () => {
    await titles.shows(app.nas.client!);
    requests = [];
    clock += DETAIL_TTL_MS;
    await titles.shows(app.nas.client!);
    expect(details()).toHaveLength(2);
    requests = [];
    await titles.shows(app.nas.client!);
    expect(details()).toHaveLength(0);
    await titles.shows(app.nas.client!, { refresh: true });
    expect(details()).toHaveLength(2);
  });

  it('always reads the one show asked for, and keeps the other shows\' details', async () => {
    await titles.shows(app.nas.client!);
    requests = [];
    await titles.show(app.nas.client!, 'anilist:990001');
    expect(details()).toEqual(['titles/anilist:990001']);
    expect(Object.keys(JSON.parse(readFileSync(file(), 'utf8')).details).sort()).toEqual(['anilist:990001', 'tmdb-tv:990111']);
    requests = [];
    await titles.shows(app.nas.client!);
    expect(details()).toHaveLength(0);
  });

  it('writes nas-titles.json only when its content changed', async () => {
    await titles.shows(app.nas.client!);
    const first = statSync(file()).ino;
    await titles.shows(app.nas.client!);
    expect(statSync(file()).ino).toBe(first);
    clock += DETAIL_TTL_MS;
    await titles.shows(app.nas.client!);
    expect(statSync(file()).ino).not.toBe(first);
  });
});

describe('NasTitles with a disc listed in a second season', () => {
  const copy = (discId: string) => ({ discId, label: discId, relPath: discId, sizeBytes: 1, preferred: true });
  const slot = (discId: string, also?: true) => ({ number: null, label: discId, copies: [copy(discId)], rereadReason: null, episodes: null, ...(also ? { also } : {}) });
  const ep = (number: number, discId: string) => ({ number, name: null, runtimeMin: null, discId, playlistId: '00001' });
  const season = (id: string, number: number, discs: unknown[], episodes: unknown[]) => ({ id, label: `Season ${number}`, number, discs, episodes });
  const detail = {
    title: { id: 'tmdb-tv:990501', kind: 'series', names: { english: 'Starfall Wanderer', romaji: null, native: null, synonyms: [] }, poster: null },
    seasons: [
      season('tmdb-tv:990501#s1', 1, [slot('disc-a'), slot('disc-b')], [ep(1, 'disc-a'), ep(2, 'disc-b')]),
      // disc-b's own filing is season 1: season 2 lists it for its share (episode 3) only, and season 3 lists disc-a for episode 5
      season('tmdb-tv:990501#s2', 2, [slot('disc-b', true), slot('disc-c')], [ep(3, 'disc-b'), ep(4, 'disc-c')]),
      season('tmdb-tv:990501#s3', 3, [slot('disc-a', true)], [ep(5, 'disc-a')]),
    ],
    extras: [],
  };
  let dir: string;
  let titles: NasTitles;
  let client: NasClient;
  let answers: Record<string, unknown>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nas-titles-also-'));
    answers = {
      titles: { titles: [detail.title] },
      'titles/tmdb-tv%3A990501': detail,
      'admin/unsorted?offset=0&limit=200': { items: [], total: 0 },
    };
    client = {
      base: 'http://127.0.0.1:1/api/',
      json: async (path: string) => {
        if (path in answers) return answers[path];
        throw new NasError('unreachable', null, 'not stubbed');
      },
      request: async () => new Response(JSON.stringify({ ids: [] }), { headers: { 'content-type': 'application/json' } }),
    } as unknown as NasClient;
    const app = { dataDir: dir, token: 't', webDir: null, tools: null, remuxTools: null, sources: {} as AppContext['sources'], roots: [], nas: { client } };
    titles = new NasTitles(app as AppContext);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lists a season without the slots marked also, and counts only the episodes its own discs hold', async () => {
    const shown = await titles.show(client, 'tmdb-tv:990501');
    expect(shown!.seasons.map((s) => [s.id, s.discs.map((d) => d.label)])).toEqual([
      ['tmdb-tv:990501#s1', ['disc-a', 'disc-b']],
      ['tmdb-tv:990501#s2', ['disc-c']],
    ]);
    const all = await titles.shows(client);
    // season 1: two episodes; season 2: episode 4 only (episode 3 is disc-b's share, encoded from season 1's filing); season 3 has no slot left
    expect(all.shows[0]).toMatchObject({ discs: 3, seasons: 2, toEncode: 3 });
  });

  it('matches a disc to its own filing when a season listing it for a share comes first', async () => {
    // disc-d's own filing is season 2 (episodes 2 and 3); season 1, read first, lists it for episode 1 only
    const tide = {
      title: { ...detail.title, id: 'tmdb-tv:990601', names: { ...detail.title.names, english: 'Tide Pool Diaries' } },
      seasons: [
        season('tmdb-tv:990601#s1', 1, [slot('disc-d', true)], [ep(1, 'disc-d')]),
        season('tmdb-tv:990601#s2', 2, [slot('disc-d')], [ep(2, 'disc-d'), ep(3, 'disc-d')]),
      ],
      extras: [],
    };
    answers.titles = { titles: [tide.title] };
    answers['titles/tmdb-tv%3A990601'] = tide;
    writeFileSync(
      join(dir, 'nas-library.json'),
      JSON.stringify({ base: client.base, discs: [{ discId: 'disc-d', key: 'f.disc-d', label: 'disc-d', relPath: 'disc-d', playlistCount: 1, sizeBytes: 1 }], dvds: [] }),
    );
    const found = await titles.discMatch(client, 'f.disc-d');
    expect(found).toMatchObject({ titleId: 'tmdb-tv:990601', title: { source: 'tmdb-tv', tmdbId: 990601, season: 2 } });
    expect(found!.episodes.map((e) => e.number)).toEqual([2, 3]);
  });

  it('leaves out a film listed only on another movie\'s disc', async () => {
    const lantern = {
      title: { id: 'tmdb-movie:990701', kind: 'movie', names: { english: 'Lantern Road', romaji: null, native: null, synonyms: [] }, poster: null },
      seasons: [{ id: 'tmdb-movie:990701#discs', label: 'Discs', number: null, discs: [slot('disc-e', true)], episodes: null }],
      extras: [],
    };
    answers.titles = { titles: [lantern.title] };
    answers['titles/tmdb-movie%3A990701'] = lantern;
    const shown = await titles.show(client, 'tmdb-movie:990701');
    expect(shown!.seasons).toEqual([]);
    const all = await titles.shows(client);
    expect(all.shows[0]).toMatchObject({ titleId: 'tmdb-movie:990701', discs: 0, films: 0 });
  });
});
