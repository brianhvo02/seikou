// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import type { ContinueItem, DiscRef, PlaylistProgress, TitleDetail } from '@seikou/nas/nas-api';
import { NAS_MESSAGES } from '../../../src/ui/nas/nas-client';
import { titleCacheOf } from '../../../src/ui/nas/title-cache';
import { AppModel } from '../app-model';
import type { PlayTarget, Screen, ScreenFactories } from '../app-model';
import { fakeHost } from '../fake-host';
import { continueItem, discRef, discSlot, editionSummary, episodeRef, namedTitle, seasonDetail, titleDetail, titleSummary } from '../fixtures/titles';
import { makeNasClient } from '../nas-host';
import { NOT_PLAYABLE_TEXT } from '../playable';
import type { Action, ViewState } from '../view-state';
import { continuePlayTarget, TitleScreen } from './title';

const BASE = 'https://nas.invalid/bluray/api/';
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type TitleState = Extract<ViewState, { screen: 'title' }>;
type Progress = Record<string, Record<string, PlaylistProgress>>;

const S1 = 'anilist:1#one';
const S2 = 'anilist:1#two';

/** Two seasons of four episodes a disc, the second with two discs and an extras disc, and an extras disc of the title. */
function series(over: Partial<TitleDetail> = {}): TitleDetail {
  return titleDetail({
    seasons: [
      seasonDetail(S1, 1, {
        discs: [discSlot(1, 'one-1')],
        episodes: [1, 2, 3, 4].map((n) => episodeRef(n, 'one-1', `0000${n}`)),
      }),
      seasonDetail(S2, 2, {
        discs: [discSlot(1, 'two-1'), discSlot(2, 'two-2', { episodes: { first: 5, last: 8 } })],
        episodes: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => episodeRef(n, n < 5 ? 'two-1' : 'two-2', `0000${n}`)),
        extras: [discSlot(3, 'two-x', { label: 'Disc 3' })],
      }),
    ],
    extras: [discSlot(1, 'bonus', { number: null, label: 'Bonus' })],
    ...over,
  });
}

/** A film with the discs named, each one copy. */
function film(...discs: DiscRef[]): TitleDetail {
  const title = titleSummary({ kind: 'movie', seasons: 0 });
  return titleDetail({
    title,
    seasons: [seasonDetail('anilist:1#film', 1, { label: '', number: null, seasonNumber: null, discs: discs.map((c, i) => discSlot(i + 1, c.discId, { copies: [c] })) })],
  });
}

const resumeAt = (over: Partial<ContinueItem> = {}) =>
  continueItem({ seasonId: S2, seasonNumber: 2, episode: 5, discId: 'two-2', playlistId: '00005', discKey: 'f.two', ...over });

/** What the fake NAS answers; a test changes it between requests. */
interface Nas {
  detail: TitleDetail | 'lost' | number;
  continuing: readonly ContinueItem[];
  progress: Progress;
  revoked: boolean;
  hold?: Promise<void>;
}

const stub = (name: string): Screen => ({ state: () => ({ screen: 'pair', busy: false, error: name }), act: () => {} });

/** The app on the real NAS client, already paired, with the title's screen on it. */
async function setUp(over: Partial<Nas> = {}) {
  const served: Nas = { detail: series(), continuing: [], progress: {}, revoked: false, ...over };
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    const path = url.slice(BASE.length).split('?')[0]!;
    asked.push(path);
    if (path === 'session/challenge') return served.revoked ? new Response(null, { status: 401 }) : Response.json({ challenge: 'c' });
    if (path === 'session') return Response.json({ token: 'token-1', expiresAt: 1_800_000_000_000 + 3_600_000 });
    if (path.startsWith('titles/')) await served.hold;
    if (served.detail === 'lost') throw new TypeError('no route to host');
    if (served.revoked) return new Response(null, { status: 401 });
    if (path.startsWith('titles/')) return typeof served.detail === 'number' ? new Response(null, { status: served.detail }) : Response.json(served.detail);
    if (path === 'me/playback') return Response.json(served.continuing);
    if (path.startsWith('me/playback/title/')) return Response.json(served.progress);
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  const fh = fakeHost({ fetch });
  const { handle } = fh.host.keys.make();
  fh.kept.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Bedroom TV', personName: 'Robin', owner: false, key: { handle } }));
  const nas = makeNasClient(fh.host, undefined);
  const cache = titleCacheOf(nas);
  const picks = vi.spyOn(nas, 'setEditionPick').mockResolvedValue(undefined);
  const forgotten = vi.spyOn(cache, 'forgetTitle');
  const played: { target: PlayTarget; under: () => ViewState }[] = [];
  const titlesOpened: string[] = [];
  const screens: TitleScreen[] = [];
  const make: ScreenFactories = {
    pair: (_, error) => stub(error ?? 'pair'),
    library: () => stub('library'),
    title: (nav, id) => {
      titlesOpened.push(id);
      if (screens.length > 0) return stub(`title ${id}`);
      const screen = new TitleScreen(fh.host, nas, cache, nav, make, id);
      screens.push(screen);
      return screen;
    },
    continue: () => stub('continue'),
    preflight: (_, target, under) => {
      played.push({ target, under });
      return stub('preflight');
    },
  };
  const app: AppModel = new AppModel(fh.host, nas, make);
  await app.start();
  app.push(make.title(app, 'anilist:1'));
  const settle = async () => {
    for (let i = 0; i < 5; i++) await turn();
  };
  await settle();
  const last = () => fh.shown[fh.shown.length - 1] as TitleState;
  const act = async (a: Action) => {
    app.act(a);
    await settle();
  };
  /** The target the last Select opened. */
  const opened = () => played[played.length - 1]!.target;
  return { app, fh, nas, cache, served, asked, picks, forgotten, played, opened, titlesOpened, screens, last, act, settle };
}

describe('a series', () => {
  it('opens on the season of its Continue item with that episode in focus', async () => {
    const { last } = await setUp({ continuing: [resumeAt()] });
    const state = last();
    expect(state.seasons).toEqual([
      { id: S1, label: 'Season 1', shown: false },
      { id: S2, label: 'Season 2', shown: true },
      { id: 'anilist:1#extras', label: 'Extras', shown: false },
    ]);
    expect(state.focus).toBe(`${S2}#5`);
    expect(state.tabs).toEqual(['episodes', 'discs']);
    expect(state.tab).toBe('episodes');
    expect(state.main).toEqual({ label: 'Resume episode 5', action: { do: 'continue', discKey: 'f.two', playlistId: '00005' } });
    expect(state.second).toEqual({ label: 'Play from episode 1', action: { do: 'startOver' } });
    expect(state.lead.name).toBe('Starfall Wanderer');
    expect(state.lead.left?.line).toBe('S2 · Episode 5 · 11 min left');
    expect(state.notPlayable).toBeNull();
    expect(state.message).toBeNull();
    expect(JSON.stringify(state)).not.toContain('token-1');
  });

  it('lists the episodes with their length, progress and what is seen', async () => {
    const progress = { 'one-1': { '00001': { timeUs: 1, durationUs: 100, finished: true }, '00002': { timeUs: 25, durationUs: 100, finished: false } } };
    const { last } = await setUp({ progress });
    expect(last().episodes.slice(0, 3)).toEqual([
      { key: `${S1}#1`, number: '1', name: 'Signal 1', length: '24 min', percent: null, seen: true, note: null, action: { do: 'episode', key: `${S1}#1` } },
      { key: `${S1}#2`, number: '2', name: 'Signal 2', length: '24 min', percent: 25, seen: false, note: null, action: { do: 'episode', key: `${S1}#2` } },
      { key: `${S1}#3`, number: '3', name: 'Signal 3', length: '24 min', percent: null, seen: false, note: null, action: { do: 'episode', key: `${S1}#3` } },
    ]);
    expect(last().main).toEqual({ label: 'Play episode 2', action: { do: 'episode', key: `${S1}#2` } });
    expect(last().second?.label).toBe('Play from episode 1');
    expect(last().focus).toBe(`${S1}#2`);
  });

  it('has no second button when nothing is started', async () => {
    const { last } = await setUp();
    expect(last().main?.label).toBe('Play episode 1');
    expect(last().second).toBeNull();
  });

  it('shows what each disc holds, with the season’s extras last', async () => {
    const { last, act } = await setUp({ continuing: [resumeAt()] });
    await act({ do: 'tab', tab: 'discs' });
    expect(last().tab).toBe('discs');
    expect(last().discs).toEqual([
      { key: 'two-1', label: 'Disc 1', holds: 'Episodes 1 to 4', action: { do: 'disc', key: 'two-1' }, note: null },
      { key: 'two-2', label: 'Disc 2', holds: 'Episodes 5 to 8', action: { do: 'disc', key: 'two-2' }, note: null },
      { key: 'two-x', label: 'Disc 3', holds: 'Extras', action: { do: 'disc', key: 'two-x' }, note: null },
    ]);
  });

  it('switches season, to its first tab, and shows the title’s extras as a season of discs', async () => {
    const { last, act } = await setUp({ continuing: [resumeAt()] });
    await act({ do: 'tab', tab: 'discs' });
    await act({ do: 'season', id: S1 });
    expect(last().tab).toBe('episodes');
    expect(last().episodes).toHaveLength(4);
    await act({ do: 'season', id: 'anilist:1#extras' });
    expect(last().tabs).toEqual(['discs']);
    expect(last().tab).toBe('discs');
    expect(last().episodes).toEqual([]);
    expect(last().discs.map((d) => d.label)).toEqual(['Bonus']);
  });

  it('plays the first disc of a season whose episodes are not known', async () => {
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'one-1'), discSlot(2, 'one-2')] })] });
    const { last, act, opened } = await setUp({ detail });
    expect(last().tabs).toEqual(['discs']);
    expect(last().main).toEqual({ label: 'Play disc 1', action: { do: 'disc', key: 'one-1' } });
    expect(last().second).toBeNull();
    await act(last().main!.action);
    expect(opened()).toMatchObject({ discId: 'one-1' });
    expect(opened().playlistId).toBeUndefined();
  });

  it('opens a related film as its own title', async () => {
    const related = [namedTitle('t9', 'Salt Road', null, { kind: 'movie' }), namedTitle('t10', 'Signal Fires', null, { discs: 0 })];
    const { last, act, titlesOpened } = await setUp({ detail: series({ related }) });
    expect(last().seasons.map((s) => s.label)).toEqual(['Season 1', 'Season 2', 'Extras']);
    expect(last().related).toEqual([{ id: 't9', name: 'Salt Road', what: 'Movie · 2021', action: { do: 'openTitle', id: 't9' } }]);
    await act({ do: 'openTitle', id: 't10' });
    await act({ do: 'openTitle', id: 'elsewhere' });
    expect(titlesOpened).toEqual(['anilist:1']);
    await act(last().related[0]!.action);
    expect(titlesOpened).toEqual(['anilist:1', 't9']);
    await act({ do: 'back' });
    expect(last().focus).toBe('t9');
  });
});

describe('what a Select opens', () => {
  it('is the episode’s disc and playlist, with words for the sheet', async () => {
    const { act, opened, played, last } = await setUp();
    await act({ do: 'episode', key: `${S1}#2` });
    expect(opened()).toEqual({
      discId: 'one-1',
      playlistId: '00002',
      disc: { id: 'one-1', name: 'Episode 2 · one-1', kind: 'folder', sizeBytes: null },
      heading: 'Signal 2',
      sub: 'Starfall Wanderer, season 1, episode 2',
      title: { id: 'anilist:1', name: 'Starfall Wanderer' },
      returnFocus: `${S1}#2`,
    });
    expect((played[0]!.under() as TitleState).focus).toBe(`${S1}#2`);
    expect(last()).toBeDefined();
  });

  it('carries the part of a play-all', async () => {
    const episodes = [1, 2].map((n) => episodeRef(n, 'one-1', '00000', { startS: (n - 1) * 1440, endS: n * 1440 }));
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'one-1')], episodes })] });
    const { act, opened } = await setUp({ detail });
    await act({ do: 'episode', key: `${S1}#2` });
    expect(opened()).toMatchObject({ playlistId: '00000', part: { startS: 1440, endS: 2880 } });
  });

  it('is the Continue item’s own place for Resume, with the episode’s part', async () => {
    const episodes = [1, 2].map((n) => episodeRef(n, 'one-1', '00000', { startS: (n - 1) * 1440, endS: n * 1440 }));
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'one-1')], episodes })] });
    const item = continueItem({ seasonId: S1, episode: 2, discId: 'one-1', playlistId: '00000', timeUs: 2_000_000_000 });
    const { last, act, opened } = await setUp({ detail, continuing: [item] });
    await act(last().main!.action);
    expect(opened()).toMatchObject({ discId: 'one-1', playlistId: '00000', startTimeS: 2000, resume: true, part: { startS: 1440, endS: 2880 } });
  });

  it('plays the season’s first episode from its beginning for Play from episode 1', async () => {
    const { act, opened } = await setUp({ continuing: [resumeAt()] });
    await act({ do: 'startOver' });
    expect(opened()).toMatchObject({ discId: 'two-1', playlistId: '00001', startTimeS: 0, returnFocus: `${S2}#1` });
    expect(opened().resume).toBeUndefined();
  });

  it('is the disc as it starts, taking the first copy of a disc held twice', async () => {
    const copies = [discRef('copy-a'), discRef('copy-b', { root: 'other' })];
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'copy-a', { copies })] })] });
    const { last, act, opened } = await setUp({ detail });
    expect(last().discs).toHaveLength(1);
    expect(last().discs[0]!.action).toEqual({ do: 'disc', key: 'copy-a' });
    await act(last().discs[0]!.action!);
    expect(opened().disc).toEqual({ id: 'copy-a', name: 'copy-a', kind: 'folder', sizeBytes: null });
    expect(opened().playlistId).toBeUndefined();
  });

  it('opens nothing for a key it does not have', async () => {
    const { act, played } = await setUp();
    await act({ do: 'episode', key: `${S1}#99` });
    await act({ do: 'disc', key: 'nothing' });
    await act({ do: 'continue', discKey: 'f.none', playlistId: '00001' });
    expect(played).toEqual([]);
  });
});

describe('a film', () => {
  it('has no tabs and one Play, and lists no single disc', async () => {
    const { last, act, opened } = await setUp({ detail: film(discRef('film-1')) });
    expect(last().tabs).toEqual([]);
    expect(last().seasons).toEqual([]);
    expect(last().discs).toEqual([]);
    expect(last().episodes).toEqual([]);
    expect(last().main).toEqual({ label: 'Play', action: { do: 'play' } });
    expect(last().second).toBeNull();
    await act({ do: 'play' });
    expect(opened()).toMatchObject({ discId: 'film-1', heading: 'Starfall Wanderer', returnFocus: 'film-1' });
  });

  it('lists its related titles, as a series does', async () => {
    const detail = { ...film(discRef('film-1')), related: [namedTitle('t9', 'Lantern Road', null, { year: null })] };
    const { last, act, titlesOpened } = await setUp({ detail });
    expect(last().seasons).toEqual([]);
    expect(last().related).toEqual([{ id: 't9', name: 'Lantern Road', what: 'Series', action: { do: 'openTitle', id: 't9' } }]);
    await act(last().related[0]!.action);
    expect(titlesOpened).toEqual(['anilist:1', 't9']);
  });

  it('lists its discs when there is more than one', async () => {
    const { last } = await setUp({ detail: film(discRef('film-1'), discRef('film-2')) });
    expect(last().discs.map((d) => d.key)).toEqual(['film-1', 'film-2']);
  });

  it('resumes the place its Resume was for, also on a disc that is not the first', async () => {
    const item = continueItem({ seasonId: null, episode: null, discId: 'film-2', playlistId: '00009', discKey: 'f.extra', timeUs: 90_000_000, kindOfTitle: 'movie' });
    const { last, act, opened } = await setUp({ detail: film(discRef('film-1'), discRef('film-2')), continuing: [item] });
    expect(last().main).toEqual({ label: 'Resume', action: { do: 'continue', discKey: 'f.extra', playlistId: '00009' } });
    await act(last().main!.action);
    expect(opened()).toMatchObject({ discId: 'film-2', playlistId: '00009', startTimeS: 90, resume: true, returnFocus: 'film-2' });
  });

  it('plays the first disc the television can play', async () => {
    const { act, opened } = await setUp({ detail: film(discRef('film-dvd', { format: 'dvd' }), discRef('film-2')) });
    await act({ do: 'play' });
    expect(opened().discId).toBe('film-2');
  });
});

describe('discs the television cannot play', () => {
  it('leaves a title of nothing else with no buttons, saying so', async () => {
    const { last } = await setUp({ detail: film(discRef('a', { format: 'dvd' }), discRef('b', { format: 'sacd' })) });
    expect(last().notPlayable).toBe(NOT_PLAYABLE_TEXT);
    expect(last().main).toBeNull();
    expect(last().second).toBeNull();
    expect(NOT_PLAYABLE_TEXT).toBe('Not playable on Apple TV yet');
  });

  it('notes one such disc among others, and does not open it or its episodes', async () => {
    const detail = titleDetail({
      seasons: [
        seasonDetail(S1, 1, {
          discs: [discSlot(1, 'one-1', { copies: [discRef('one-1', { format: 'dvd' })] }), discSlot(2, 'one-2')],
          episodes: [episodeRef(1, 'one-1', '00001'), episodeRef(2, 'one-2', '00001')],
        }),
      ],
    });
    const { last, act, played } = await setUp({ detail });
    expect(last().notPlayable).toBeNull();
    expect(last().discs[0]).toMatchObject({ action: null, note: NOT_PLAYABLE_TEXT });
    expect(last().discs[1]).toMatchObject({ action: { do: 'disc', key: 'one-2' }, note: null });
    expect(last().episodes[0]!.note).toBe(NOT_PLAYABLE_TEXT);
    // the next episode can't be played: the first disc that can be is offered
    expect(last().main).toEqual({ label: 'Play disc 2', action: { do: 'disc', key: 'one-2' } });
    expect(last().second).toBeNull();
    await act({ do: 'episode', key: `${S1}#1` });
    await act({ do: 'disc', key: 'one-1' });
    expect(played).toEqual([]);
  });
});

describe('a view whose main button would play nothing', () => {
  const dvd = (n: number, id: string) => discSlot(n, id, { copies: [discRef(id, { format: 'dvd' })] });

  it('still plays from episode 1 when only the next episode is on a disc the television cannot play', async () => {
    const detail = titleDetail({
      seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'one-1'), dvd(2, 'one-2')], episodes: [episodeRef(1, 'one-1', '00001'), episodeRef(2, 'one-2', '00001')] })],
    });
    const { last, act, opened } = await setUp({ detail, progress: { 'one-1': { '00001': { timeUs: 1, durationUs: 100, finished: true } } } });
    expect(last().main).toBeNull();
    expect(last().second).toEqual({ label: 'Play from episode 1', action: { do: 'startOver' } });
    await act({ do: 'startOver' });
    expect(opened()).toMatchObject({ discId: 'one-1', playlistId: '00001', startTimeS: 0 });
  });

  it('offers the first episode when what comes next is an episode or a kind of place it does not know', async () => {
    const { last } = await setUp({ continuing: [resumeAt({ kind: 'later' as ContinueItem['kind'], episode: 99 })] });
    expect(last().screen).toBe('title');
    expect(last().main).toBeNull();
    expect(last().second).toEqual({ label: 'Play from episode 1', action: { do: 'startOver' } });
  });

  it('plays the first extras disc with the extras in view, and Continue watching’s episode when there is one', async () => {
    const { last, act, opened } = await setUp();
    await act({ do: 'season', id: 'anilist:1#extras' });
    expect(last().main).toEqual({ label: 'Play Bonus', action: { do: 'disc', key: 'bonus' } });
    expect(last().second).toBeNull();
    await act(last().main!.action);
    expect(opened()).toMatchObject({ discId: 'bonus' });

    const started = await setUp({ continuing: [resumeAt()] });
    await started.act({ do: 'season', id: 'anilist:1#extras' });
    expect(started.last().main?.label).toBe('Resume episode 5');
  });

  it('plays the first disc it can of a title with only extras', async () => {
    const extras = [dvd(1, 'extra-dvd'), discSlot(2, 'extra-2', { number: null, label: 'Signal Fires Live' })];
    for (const kind of ['series', 'movie'] as const) {
      const { last } = await setUp({ detail: titleDetail({ title: titleSummary({ kind, seasons: 0 }), extras }) });
      expect(last().main).toEqual({ label: 'Play Signal Fires Live', action: { do: 'disc', key: 'extra-2' } });
      expect(last().second).toBeNull();
    }
  });

  it('plays a season that holds only extras', async () => {
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { extras: [discSlot(4, 'one-x')] })] });
    const { last } = await setUp({ detail });
    expect(last().main).toEqual({ label: 'Play disc 4', action: { do: 'disc', key: 'one-x' } });
  });

  it('has no button where nothing in view can be played, though something else can', async () => {
    const { last, act } = await setUp({ detail: series({ extras: [dvd(1, 'bonus')] }) });
    await act({ do: 'season', id: 'anilist:1#extras' });
    expect([last().main, last().second, last().notPlayable]).toEqual([null, null, null]);
  });
});

/** A season of two editions, the first shown. */
function editions(shown: 'a' | 'b'): TitleDetail {
  return titleDetail({
    seasons: [
      seasonDetail(S1, 1, {
        discs: [discSlot(1, `disc-${shown}`)],
        editions: [
          editionSummary('a', { label: 'UHD', preferred: true, shown: shown === 'a' }),
          editionSummary('b', { label: 'Blu-ray', shown: shown === 'b' }),
        ],
      }),
    ],
  });
}

describe('editions', () => {
  it('saves the pick and shows the title again with it', async () => {
    const { last, act, served, picks, forgotten, asked } = await setUp({ detail: editions('a') });
    expect(last().editions).toEqual([
      { key: 'a', label: 'UHD · Japanese audio, English subs', shown: true },
      { key: 'b', label: 'Blu-ray · Japanese audio, English subs', shown: false },
    ]);
    served.detail = editions('b');
    await act({ do: 'edition', key: 'b' });
    expect(picks).toHaveBeenCalledExactlyOnceWith('anilist:1', 'b');
    expect(forgotten).toHaveBeenCalledWith('anilist:1');
    expect(asked.filter((p) => p.startsWith('titles/'))).toHaveLength(2);
    expect(last().discs[0]!.key).toBe('disc-b');
    expect(last().editions[1]!.shown).toBe(true);
  });

  it('moves the focus off a disc of the edition it left, and keeps it on what both have', async () => {
    const t = await setUp({ detail: editions('a') });
    await t.act({ do: 'disc', key: 'disc-a' });
    await t.act({ do: 'back' });
    expect(t.last().focus).toBe('disc-a');
    t.served.detail = editions('b');
    await t.act({ do: 'edition', key: 'b' });
    expect(t.last().focus).toBe('disc-b');
  });

  it('moves the focus off an episode the new edition does not have, to the one the main button plays', async () => {
    const withEpisodes = (shown: 'a' | 'b', numbers: readonly number[]): TitleDetail => {
      const [season] = editions(shown).seasons;
      return titleDetail({ seasons: [{ ...season!, episodes: numbers.map((n) => episodeRef(n, `disc-${shown}`, `0000${n}`)) }] });
    };
    const t = await setUp({ detail: withEpisodes('a', [1, 2, 3]), progress: { 'disc-b': { '00001': { timeUs: 1, durationUs: 100, finished: true } } } });
    await t.act({ do: 'episode', key: `${S1}#2` });
    await t.act({ do: 'back' });
    t.served.detail = withEpisodes('b', [1, 2]);
    await t.act({ do: 'edition', key: 'b' });
    expect(t.last().focus).toBe(`${S1}#2`);

    t.served.detail = withEpisodes('a', [1, 2, 3]);
    await t.act({ do: 'edition', key: 'a' });
    await t.act({ do: 'episode', key: `${S1}#3` });
    await t.act({ do: 'back' });
    t.served.detail = withEpisodes('b', [1, 2]);
    await t.act({ do: 'edition', key: 'b' });
    expect(t.last().focus).toBe(`${S1}#2`);
  });

  it('gives way to pairing when the pairing has gone from this device, before the pick or while the title reloads', async () => {
    const refused = await setUp({ detail: editions('a') });
    refused.picks.mockRejectedValue(new Error(NAS_MESSAGES.unpaired));
    await refused.act({ do: 'edition', key: 'b' });
    expect(refused.last()).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.unpaired });

    const later = await setUp({ detail: editions('a') });
    later.picks.mockImplementation(() => later.nas.forget());
    await later.act({ do: 'edition', key: 'b' });
    expect(later.last()).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.unpaired });
  });

  it('runs a pick once however often Select comes while it is saved', async () => {
    const { app, picks, settle } = await setUp({ detail: editions('a') });
    let done!: () => void;
    picks.mockReturnValue(new Promise((resolve) => (done = resolve)));
    app.act({ do: 'edition', key: 'b' });
    app.act({ do: 'edition', key: 'b' });
    app.act({ do: 'disc', key: 'disc-a' });
    done();
    await settle();
    expect(picks).toHaveBeenCalledOnce();
  });

  it('says a refused pick in the site’s words', async () => {
    const { last, act, picks } = await setUp({ detail: editions('a') });
    picks.mockRejectedValue(new Error('No.'));
    await act({ do: 'edition', key: 'b' });
    expect(last().message).toBe('The edition couldn’t be changed. No.');
  });

  it('says of a pick the NAS was not there to take what every screen says of a lost NAS', async () => {
    const { last, act, picks } = await setUp({ detail: editions('a') });
    picks.mockRejectedValue(new Error(NAS_MESSAGES.unreachable));
    await act({ do: 'edition', key: 'b' });
    expect(last().message).toBe(`The edition couldn’t be changed. ${NAS_LOST_MESSAGE}`);
    expect(last().discs[0]!.key).toBe('disc-a');
  });

  it('keeps what is shown when the title does not reload, and retries', async () => {
    const { last, act, served } = await setUp({ detail: editions('a') });
    served.detail = 'lost';
    await act({ do: 'edition', key: 'b' });
    expect(last().discs[0]!.key).toBe('disc-a');
    expect(last().message).toBe(`Your edition is saved, but the title couldn’t reload. ${NAS_LOST_MESSAGE}`);
    served.detail = editions('b');
    await act({ do: 'retry' });
    expect(last().discs[0]!.key).toBe('disc-b');
    expect(last().message).toBeNull();
  });
});

describe('a load that fails', () => {
  it('says why, and retry loads it', async () => {
    const { last, act, served } = await setUp({ detail: 'lost' });
    expect(last().message).toBe(NAS_LOST_MESSAGE);
    expect(last().main).toBeNull();
    served.detail = series();
    await act({ do: 'retry' });
    expect(last().message).toBeNull();
    expect(last().main?.label).toBe('Play episode 1');
  });

  it('gives way to pairing when the NAS has forgotten this device', async () => {
    const { fh } = await setUp({ revoked: true });
    expect(fh.shown[fh.shown.length - 1]).toMatchObject({ screen: 'pair' });
  });
});

describe('a title screen over its life', () => {
  it('reads the place and the progress again when uncovered, keeping tab and focus', async () => {
    const { last, act, served } = await setUp();
    await act({ do: 'episode', key: `${S1}#2` });
    served.continuing = [resumeAt({ seasonId: S1, seasonNumber: 1, episode: 2, discId: 'one-1', playlistId: '00002' })];
    served.progress = { 'one-1': { '00001': { timeUs: 1, durationUs: 100, finished: true } } };
    await act({ do: 'back' });
    expect(last().main?.label).toBe('Resume episode 2');
    expect(last().episodes[0]!.seen).toBe(true);
    expect(last().tab).toBe('episodes');
    expect(last().focus).toBe(`${S1}#2`);
  });

  it('keeps the tab the viewer chose when uncovered', async () => {
    const { last, act } = await setUp();
    await act({ do: 'tab', tab: 'discs' });
    await act({ do: 'disc', key: 'one-1' });
    await act({ do: 'back' });
    expect(last().tab).toBe('discs');
    expect(last().focus).toBe('one-1');
  });

  it('does not act on an answer that comes after it has gone', async () => {
    let done!: () => void;
    const hold = new Promise<void>((resolve) => (done = resolve));
    const { fh, app, settle } = await setUp({ hold });
    app.act({ do: 'back' });
    await settle();
    const count = fh.shown.length;
    done();
    await settle();
    expect(fh.shown).toHaveLength(count);
  });
});

describe('a Continue item’s target', () => {
  it('starts an Up next episode at its part, on the disc by its id', () => {
    const episodes = [1, 2].map((n) => episodeRef(n, 'one-1', '00000', { startS: (n - 1) * 1440, endS: n * 1440 }));
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'one-1')], episodes })] });
    const item = continueItem({ kind: 'up-next', seasonId: S1, episode: 2, discId: 'one-1', playlistId: '00000' });
    const target = continuePlayTarget(item, detail);
    expect(target).toMatchObject({ discId: 'one-1', playlistId: '00000', part: { startS: 1440, endS: 2880 } });
    expect(target.startTimeS).toBeUndefined();
    expect(target.resume).toBeUndefined();
  });

  it('finds the episode when the place is on another copy of its disc, and plays that copy', () => {
    const copies = [discRef('copy-a'), discRef('copy-b', { root: 'other' })];
    const episodes = [1, 2].map((n) => episodeRef(n, 'copy-a', '00000', { startS: (n - 1) * 1440, endS: n * 1440 }));
    const detail = titleDetail({ seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'copy-a', { copies })], episodes })] });
    const item = continueItem({ seasonId: S1, episode: 2, discId: 'copy-b', playlistId: '00000', timeUs: 2_000_000_000 });
    expect(continuePlayTarget(item, detail)).toMatchObject({
      discId: 'copy-b', disc: { id: 'copy-b', name: 'Episode 2 · copy-b' }, playlistId: '00000', part: { startS: 1440, endS: 2880 },
      heading: 'Signal 2', startTimeS: 2000, resume: true, returnFocus: `${S1}#2`,
    });
  });

  it('plays a disc the library does not title', () => {
    const item = continueItem({ titleId: null, titleName: null, seasonId: null, episode: null });
    expect(continuePlayTarget(item, null)).toMatchObject({ discId: 'disc-1', playlistId: '00001', startTimeS: 780, resume: true });
  });
});

describe('coming back from something that played to its end', () => {
  const progress = (n: number): Progress => ({ 'two-1': Object.fromEntries(Array.from({ length: n }, (_, i) => [`0000${i + 1}`, { timeUs: 1_440e6, durationUs: 1_440e6, finished: true }])) });

  it('has the next episode in focus', async () => {
    const t = await setUp({ continuing: [resumeAt({ episode: 2, discId: 'two-1', playlistId: '00002' })] });
    await t.act({ do: 'episode', key: `${S2}#2` });
    t.served.continuing = [resumeAt({ kind: 'up-next', episode: 3, discId: 'two-1', playlistId: '00003' })];
    t.served.progress = progress(2);
    t.app.pop({ ended: true });
    await t.settle();
    expect(t.last().focus).toBe(`${S2}#3`);
  });

  it('shows the next season when the episode was the last of its own', async () => {
    const t = await setUp({ continuing: [resumeAt({ seasonId: S1, seasonNumber: 1, episode: 4, discId: 'one-1', playlistId: '00004' })] });
    await t.act({ do: 'episode', key: `${S1}#4` });
    t.served.continuing = [resumeAt({ kind: 'up-next', episode: 1, discId: 'two-1', playlistId: '00001' })];
    t.app.pop({ ended: true });
    await t.settle();
    expect(t.last().seasons.find((s) => s.shown)?.id).toBe(S2);
    expect(t.last().focus).toBe(`${S2}#1`);
  });

  it('keeps what was playing in focus when it was left before its end', async () => {
    const t = await setUp({ continuing: [resumeAt({ episode: 2, discId: 'two-1', playlistId: '00002' })] });
    await t.act({ do: 'episode', key: `${S2}#2` });
    t.served.continuing = [resumeAt({ kind: 'up-next', episode: 3, discId: 'two-1', playlistId: '00003' })];
    t.app.pop();
    await t.settle();
    expect(t.last().focus).toBe(`${S2}#2`);
  });

  it('keeps the focus when the NAS cannot say what is next', async () => {
    const t = await setUp({ continuing: [resumeAt({ episode: 2, discId: 'two-1', playlistId: '00002' })] });
    await t.act({ do: 'episode', key: `${S2}#2` });
    t.served.detail = 'lost';
    t.app.pop({ ended: true });
    await t.settle();
    expect(t.last().focus).toBe(`${S2}#2`);
  });
});
