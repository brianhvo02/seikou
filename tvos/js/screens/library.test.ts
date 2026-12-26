// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import type { ContinueItem, TitleSummary } from '@seikou/nas/nas-api';
import { NAS_MESSAGES } from '../../../src/ui/nas/nas-client';
import { titleCacheOf } from '../../../src/ui/nas/title-cache';
import { englishKey, firstOfEach } from '../../../src/ui/nas/title-index';
import { emptyLibraryText, watchable } from '../../../src/ui/nas/title-model';
import { AppModel } from '../app-model';
import type { Screen, ScreenFactories } from '../app-model';
import { fakeHost } from '../fake-host';
import { artId, continueItem, manyTitles, namedTitle, titleSummary } from '../fixtures/titles';
import { makeNasClient } from '../nas-host';
import type { ViewState } from '../view-state';
import { LibraryScreen, leadOf } from './library';

const BASE = 'https://nas.invalid/bluray/api/';

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type LibraryState = Extract<ViewState, { screen: 'library' }>;

/** What the fake NAS answers; a test changes it between requests. */
interface Nas {
  titles: readonly TitleSummary[] | number | 'lost';
  continuing: readonly ContinueItem[];
  revoked: boolean;
  owner: boolean;
  token: string;
  /** What the list of titles waits for before it is answered. */
  hold?: Promise<void>;
}

const art = (id: string) => ({ id, url: `url:${id}` });

const pushed = (name: string): Screen => ({ state: () => ({ screen: 'pair', busy: false, error: name }), act: () => {} });

/** The app on the real NAS client, already paired, with the library on it. */
async function setUp(over: Partial<Nas> = {}) {
  const served: Nas = { titles: [titleSummary()], continuing: [], revoked: false, owner: false, token: 'token-1', ...over };
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    const path = url.slice(BASE.length).split('?')[0]!;
    asked.push(path);
    if (path === 'session/challenge') return served.revoked ? new Response(null, { status: 401 }) : Response.json({ challenge: 'c' });
    if (path === 'session') return Response.json({ token: served.token, expiresAt: 1_800_000_000_000 + 3_600_000 });
    if (path === 'titles') await served.hold;
    if (served.titles === 'lost') throw new TypeError('no route to host');
    if (served.revoked) return new Response(null, { status: 401 });
    if (path === 'titles') return typeof served.titles === 'number' ? new Response(null, { status: served.titles }) : Response.json({ titles: served.titles });
    if (path === 'me/playback') return Response.json(served.continuing);
    if (path === 'discs/resolve/f.nameless') return Response.json({ disc: { name: 'SALT_ROAD' } });
    if (path === 'admin/metadata/status') return Response.json({ running: true, groupsDone: 2, groupsTotal: 9 });
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  const fh = fakeHost({ fetch });
  const { handle } = fh.host.keys.make();
  fh.kept.set(
    'pairing',
    JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Bedroom TV', personName: 'Robin', owner: served.owner, key: { handle } }),
  );
  const nas = makeNasClient(fh.host, undefined);
  const cache = titleCacheOf(nas);
  const titlesOpened: string[] = [];
  const continued: ContinueItem[] = [];
  const libraries: LibraryScreen[] = [];
  const make: ScreenFactories = {
    pair: (_, error) => pushed(error ?? 'pair'),
    library: (nav) => {
      const screen = new LibraryScreen(fh.host, nas, cache, nav, make, () => 0.5);
      libraries.push(screen);
      return screen;
    },
    title: (_, id) => {
      titlesOpened.push(id);
      return pushed(`title ${id}`);
    },
    continue: (_, item) => {
      continued.push(item);
      return pushed('continue');
    },
  };
  const app: AppModel = new AppModel(fh.host, nas, make);
  await app.start();
  const settle = async () => {
    for (let i = 0; i < 5; i++) await turn();
  };
  await settle();
  const last = () => fh.shown[fh.shown.length - 1] as LibraryState;
  return { app, fh, nas, cache, served, asked, titlesOpened, continued, libraries, last, settle };
}

describe('a title’s lead', () => {
  it('gives the year, how much there is, the languages and the HDR badge', () => {
    const lead = leadOf(titleSummary({ dynamicRange: 'hdr10' }), null, art);
    expect(lead).toEqual({
      titleId: 'anilist:1',
      name: 'Starfall Wanderer',
      nameJa: '星降る旅人',
      facts: ['2021', '2 seasons', 'Japanese, English'],
      badges: ['HDR10'],
      left: null,
      art: art(artId(1)),
    });
  });

  it('says Film for a movie, and counts discs where there are no seasons', () => {
    expect(leadOf(titleSummary({ kind: 'movie', seasons: 0 }), null, art).facts[1]).toBe('Film');
    expect(leadOf(titleSummary({ seasons: 0, discs: 3 }), null, art).facts[1]).toBe('3 discs');
    expect(leadOf(titleSummary({ seasons: 1 }), null, art).facts[1]).toBe('1 season');
  });

  it('leaves out what is not known', () => {
    const lead = leadOf(titleSummary({ year: null, languages: null, poster: null, dynamicRange: undefined }), null, art);
    expect(lead.facts).toEqual(['2 seasons']);
    expect(lead.badges).toEqual([]);
    expect(lead.art).toBeNull();
  });

  it('says where a started title was left, as Continue watching does', () => {
    expect(leadOf(titleSummary(), continueItem(), art).left).toEqual({ line: 'S2 · Episode 5 · 11 min left', percent: 54 });
    expect(leadOf(titleSummary(), continueItem({ kind: 'up-next' }), art).left).toEqual({ line: 'Up next · S2 · Episode 5', percent: 0 });
  });
});

describe('the library screen', () => {
  it('orders and letters a mixed list as the site does', async () => {
    const titles = [
      namedTitle('t1', 'Signal Fires'),
      namedTitle('t2', '灯の道'),
      namedTitle('t3', 'Lantern Road'),
      namedTitle('t4', '9 Salt Roads'),
      namedTitle('t5', 'The Glass Orchard', '星降る旅人'),
      namedTitle('t6', 'Salt Road'),
      namedTitle('m1', 'Starfall Wanderer Live', null, {
        kind: 'music',
        music: { artist: { id: 'a', name: 'Salt Road', otherName: null }, kind: 'concert', date: null, concertName: null, title: 'Live', matched: false, rejected: false },
      }),
    ];
    const { last } = await setUp({ titles });
    const expected = watchable(titles);
    const state = last();
    expect(state.titles.map((c) => c.id)).toEqual(expected.map((t) => t.id));
    expect(state.titles.map((c) => c.id)).not.toContain('m1');
    const firsts = firstOfEach(expected, englishKey);
    expect(state.letters).toEqual([...firsts].map(([letter, id]) => ({ letter, index: expected.findIndex((t) => t.id === id) })).sort((a, b) => a.index - b.index));
    expect(state.letters.map((l) => l.letter)).toEqual(['#', 'L', 'S', 'T']);
  });

  it('is who is paired, with the rows, their leads and the idle order', async () => {
    const titles = [titleSummary(), namedTitle('t2', 'Lantern Road', null, { poster: artId(2) })];
    const { last } = await setUp({ titles, continuing: [continueItem()] });
    const state = last();
    expect(state.who).toBe('Robin');
    expect(state.message).toBeNull();
    expect(state.focus).toBeNull();
    expect(state.titles[1]).toEqual({
      id: 'anilist:1',
      name: 'Starfall Wanderer',
      nameJa: '星降る旅人',
      poster: { id: artId(1), url: `${BASE}art/${artId(1)}?size=large&t=token-1` },
      action: { do: 'openTitle', id: 'anilist:1' },
    });
    expect(state.continuing).toEqual([
      {
        id: 'f.lantern/00001',
        name: 'Starfall Wanderer',
        nameJa: '星降る旅人',
        poster: state.titles[1]!.poster,
        action: { do: 'continue', discKey: 'f.lantern', playlistId: '00001' },
      },
    ]);
    expect(state.leads['f.lantern/00001']!.left?.line).toBe('S2 · Episode 5 · 11 min left');
    expect(state.leads['anilist:1']!.left?.line).toBe('S2 · Episode 5 · 11 min left');
    expect(state.leads['t2']!.left).toBeNull();
    expect(state.idle).toEqual(['t2']);
  });

  it('names a card the NAS does not title after its disc, and opens an Up next card by disc id', async () => {
    const item = continueItem({ kind: 'up-next', discKey: 'f.nameless', titleId: null, titleName: null, poster: null, seasonNumber: null, episode: null });
    const { app, last, continued, settle } = await setUp({ continuing: [item] });
    const card = last().continuing[0]!;
    expect(card).toEqual({ id: 'd.disc-1/00001', name: 'SALT_ROAD', nameJa: null, poster: null, action: { do: 'continue', discKey: 'd.disc-1', playlistId: '00001' } });
    expect(last().leads[card.id]).toEqual({ titleId: '', name: 'SALT_ROAD', nameJa: null, facts: [], badges: [], left: { line: 'Up next', percent: 0 }, art: null });
    app.act(card.action);
    await settle();
    expect(continued).toEqual([item]);
  });

  it('opens a title and a Continue card, and keeps the focus for the way back', async () => {
    const { app, last, titlesOpened, continued, libraries, settle } = await setUp({ continuing: [continueItem()] });
    const before = last();
    app.act(before.titles[0]!.action);
    await settle();
    expect(titlesOpened).toEqual(['anilist:1']);
    app.act({ do: 'back' });
    await settle();
    expect(last()).toEqual({ ...before, focus: 'anilist:1' });
    expect(last().titles).toBe(before.titles);

    app.act(before.continuing[0]!.action);
    await settle();
    expect(continued).toHaveLength(1);
    app.act({ do: 'back' });
    await settle();
    expect(last().focus).toBe('f.lantern/00001');
    expect(libraries).toHaveLength(1);
  });

  it('says the library is being prepared when its gate is closed, with no titles', async () => {
    const { last } = await setUp({ titles: 404 });
    expect(last().message).toBe(emptyLibraryText(false, null));
    expect(last().titles).toEqual([]);
    expect(last().letters).toEqual([]);
    expect(last().idle).toEqual([]);
  });

  it('says an empty library is empty, to an owner with how far the matching is', async () => {
    const guest = await setUp({ titles: [] });
    expect(guest.last().message).toBe(emptyLibraryText(false, null));
    expect(guest.last().titles).toEqual([]);
    expect(guest.last().continuing).toEqual([]);
    const owner = await setUp({ titles: [], owner: true });
    expect(owner.last().message).toBe(emptyLibraryText(true, { running: true, groupsDone: 2, groupsTotal: 9 }));
  });

  it('keeps 1,500 titles under a megabyte, each with a lead', async () => {
    const titles = manyTitles(1500);
    const { last } = await setUp({ titles });
    const state = last();
    expect(state.titles).toHaveLength(1500);
    expect(titles.every((t) => state.leads[t.id] !== undefined)).toBe(true);
    expect(JSON.stringify(state).length).toBeLessThan(1_000_000);
  });

  // a session token is 92 characters, and each poster's URL carries it twice: in the card and in the lead
  it.fails('keeps 1,500 titles under a megabyte with a token as long as the NAS’s', async () => {
    const { last } = await setUp({ titles: manyTitles(1500), token: 'x'.repeat(92) });
    expect(last().titles).toHaveLength(1500);
    expect(JSON.stringify(last()).length).toBeLessThan(1_000_000);
  });

  it('has no picture for a title with no poster', async () => {
    const { last } = await setUp({ titles: [titleSummary({ poster: null })] });
    expect(last().titles[0]!.poster).toBeNull();
    expect(last().leads['anilist:1']!.art).toBeNull();
  });

  it('says the NAS is lost, and loads at the next action once it is back', async () => {
    const { app, served, last, settle } = await setUp({ titles: 'lost' });
    expect(last().message).toBe(NAS_LOST_MESSAGE);
    expect(last().titles).toEqual([]);
    served.titles = [titleSummary()];
    app.act({ do: 'key', key: 'select' });
    await settle();
    expect(last().message).toBeNull();
    expect(last().titles).toHaveLength(1);
  });

  it('keeps what it shows when a reload fails', async () => {
    const { served, libraries, cache, last, settle } = await setUp({ continuing: [continueItem()] });
    const before = last();
    cache.forgetTitles();
    served.titles = 'lost';
    await libraries[0]!.load();
    await settle();
    expect(last()).toEqual({ ...before, message: NAS_LOST_MESSAGE });
  });

  it('loads once however many actions arrive while it is loading', async () => {
    const { served, asked, libraries, settle } = await setUp({ titles: 'lost' });
    served.titles = [titleSummary()];
    asked.length = 0;
    void libraries[0]!.load();
    void libraries[0]!.load();
    await settle();
    expect(asked.filter((p) => p === 'me/playback')).toHaveLength(1);
  });

  it('gives way to the pair screen, saying why, when the NAS has forgotten the device', async () => {
    const { fh, libraries } = await setUp({ revoked: true });
    expect(fh.shown[fh.shown.length - 1]).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.unpaired });
    expect(libraries).toHaveLength(1);
  });

  it('gives way to the pair screen when the pairing is gone from this device', async () => {
    const { fh, nas, cache, libraries, settle } = await setUp();
    await nas.forget();
    cache.forgetTitles();
    await libraries[0]!.load();
    await settle();
    expect(fh.shown[fh.shown.length - 1]).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.unpaired });
  });

  it('does nothing with an answer that arrives after it has left', async () => {
    let release = () => {};
    const late = await setUp({ hold: new Promise<void>((resolve) => (release = resolve)) });
    const screen = late.libraries[0]!;
    const before = screen.state();
    screen.dispose();
    const shown = late.fh.shown.length;
    release();
    await late.settle();
    expect(late.fh.shown).toHaveLength(shown);
    expect(screen.state()).toEqual(before);
    expect(late.fh.logged).toEqual([]);
  });

  it('forgets the cached titles when it leaves, so the next person asks anew', async () => {
    const { app, cache, settle } = await setUp();
    await expect(cache.titles()).resolves.toHaveLength(1);
    app.act({ do: 'unpair' });
    await settle();
    await expect(cache.titles()).rejects.toThrow(NAS_MESSAGES.unpaired);
  });
});
