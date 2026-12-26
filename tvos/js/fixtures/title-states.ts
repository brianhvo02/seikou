// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, EpisodeRef, PlaylistProgress, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import { titleCacheOf } from '../../../src/ui/nas/title-cache';
import { fakeHost } from '../fake-host';
import { makeNasClient } from '../nas-host';
import { TitleScreen } from '../screens/title';
import type { Action, ViewState } from '../view-state';
import { artId, continueItem, discRef, discSlot, editionSummary, episodeRef, namedTitle, seasonDetail, titleDetail, titleSummary } from './titles';

const BASE = 'https://nas.invalid/bluray/api/';

/** What a made-up NAS knows of one title and of the viewer's place in it. */
interface Served {
  readonly detail: TitleDetail;
  readonly continuing?: readonly ContinueItem[];
  readonly progress?: Readonly<Record<string, Readonly<Record<string, PlaylistProgress>>>>;
  /** `start`: the NAS cannot be reached at all; `later`: only once the title has come. */
  readonly lost?: 'start' | 'later';
}

/** What the real screen of one title shows of `served` once it has loaded and the viewer has done `actions`. */
export async function titleState(served: Served, actions: readonly Action[] = []): Promise<ViewState> {
  let lost = served.lost === 'start';
  const { title } = served.detail;
  const answers: Readonly<Record<string, unknown>> = {
    'session/challenge': { challenge: 'c' },
    session: { token: 'token-1', expiresAt: 1_800_000_000_000 + 3_600_000 },
    [`titles/${encodeURIComponent(title.id)}`]: served.detail,
    'me/playback': served.continuing ?? [],
    [`me/playback/title/${encodeURIComponent(title.id)}`]: served.progress ?? {},
  };
  const fetch = async (url: string): Promise<Response> => {
    if (lost) throw new TypeError('no route to host');
    const answer = answers[url.slice(BASE.length).split('?')[0]!];
    return answer === undefined ? new Response(null, { status: 404 }) : Response.json(answer);
  };
  const { host } = fakeHost({ fetch: fetch as typeof globalThis.fetch });
  const { handle } = host.keys.make();
  host.keep.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Bedroom TV', personName: 'Mika', owner: false, key: { handle } }));
  const nas = makeNasClient(host, undefined);
  const stop = (): never => {
    throw new Error('the title went to another screen');
  };
  let screen!: TitleScreen;
  await new Promise<void>((resolve, reject) => {
    screen = new TitleScreen(
      host,
      nas,
      titleCacheOf(nas),
      // a related title opens over this one, whose state is the one asked for
      { push: actions.some((a) => a.do === 'openTitle') ? () => {} : stop, pop: stop, replaceTop: stop, replaceAll: () => reject(new Error('the title went to pairing')), refresh: resolve },
      { pair: stop, title: () => screen, preflight: stop },
      title.id,
    );
  });
  lost = served.lost !== undefined;
  for (const action of actions) await screen.act(action);
  return screen.state();
}

const S1 = 'anilist:1#one';
const S2 = 'anilist:1#two';
const DISC = 'starfall-2-';

const NAMES = [
  'Low Tide Post', 'A Stamp from Nowhere', 'The Weather Clerk', 'Island with No Name', 'The Long Tunnel', 'Forty Years of Mail',
  'The Lighthouse Ledger', 'Return to Sender',
];

/** The first `n` episodes of the second season, four to a disc, some of them with a name of their own. */
const episodes = (n: number): EpisodeRef[] =>
  Array.from({ length: n }, (_, i) =>
    episodeRef(i + 1, `${DISC}${Math.floor(i / 4) + 1}`, String(i + 1).padStart(5, '0'), { name: NAMES[i] ?? (i % 5 === 0 ? null : `Letter ${i + 1}`), runtimeMin: i % 7 === 6 ? 25 : 24 }),
  );

/** The second season with `n` episodes on its discs, and a disc of extras. */
const second = (n: number, over: Partial<SeasonDetail> = {}): SeasonDetail =>
  seasonDetail(S2, 2, {
    discs: Array.from({ length: Math.ceil(n / 4) }, (_, i) => discSlot(i + 1, `${DISC}${i + 1}`)),
    episodes: episodes(n),
    extras: [discSlot(3, 'starfall-2-x', { label: 'Bonus disc' })],
    ...over,
  });

const starfall = titleSummary({ dynamicRange: 'hdr10', languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] } });

const series = (season: SeasonDetail, over: Partial<TitleDetail> = {}): TitleDetail =>
  titleDetail({
    title: starfall,
    seasons: [seasonDetail(S1, 1, { discs: [discSlot(1, 'starfall-1-1')], episodes: [1, 2, 3, 4].map((k) => episodeRef(k, 'starfall-1-1', `0000${k}`)) }), season],
    extras: [discSlot(1, 'starfall-x', { number: null, label: 'Interviews' })],
    ...over,
  });

/** A viewer 13 minutes into episode `at` of the second season, with those before it watched. */
function watching(at: number): Pick<Served, 'continuing' | 'progress'> {
  const durationUs = 1_440_000_000;
  const all = episodes(at);
  const progress: Record<string, Record<string, PlaylistProgress>> = {};
  for (const e of all) (progress[e.discId] ??= {})[e.playlistId] = { timeUs: e.number === at ? 780_000_000 : durationUs, durationUs, finished: e.number !== at };
  const { discId, playlistId } = all[at - 1]!;
  return { progress, continuing: [continueItem({ discKey: `f.${discId}`, discId, playlistId, seasonId: S2, episode: at, durationUs })] };
}

const film = namedTitle('tmdb:7', 'The Glass Orchard', null, { kind: 'movie', seasons: 0, year: 2019, poster: artId(2), discs: 3 });
const orchard = (over: Partial<TitleDetail> = {}): TitleDetail =>
  titleDetail({ title: film, seasons: [seasonDetail('tmdb:7#film', 1, { label: '', number: null, seasonNumber: null, discs: [discSlot(1, 'orchard-1')] })], ...over });

const onlyJapanese = namedTitle('anilist:9', 'x', '星降る旅人', { names: { english: null, romaji: null, native: '星降る旅人', synonyms: [], display: null }, poster: artId(3), seasons: 1 });

/** The states the app's tests draw and move about in, by name. */
export const TITLE_CASES = {
  /** Episode 5 of 8 in progress. */
  episodes: () => titleState({ detail: series(second(8)), ...watching(5) }),
  /** The same season's discs, one of them an HD DVD. */
  discs: () =>
    titleState({ detail: series(second(8, { extras: [discSlot(3, 'starfall-2-x', { label: 'Bonus disc' }), discSlot(4, 'starfall-2-h', { label: 'Making of', copies: [discRef('starfall-2-h', { format: 'hddvd' })] })] })), ...watching(5) }, [
      { do: 'tab', tab: 'discs' },
    ]),
  /** The first season, chosen by the viewer: nothing in it has been started. */
  firstSeason: () => titleState({ detail: series(second(8)), ...watching(5) }, [{ do: 'season', id: S1 }]),
  /** A film of two discs and one of extras, with titles that belong with it. */
  film: () =>
    titleState({
      detail: orchard({
        seasons: [seasonDetail('tmdb:7#film', 1, { label: '', number: null, seasonNumber: null, discs: [discSlot(1, 'orchard-1'), discSlot(2, 'orchard-2')] })],
        extras: [discSlot(3, 'orchard-x', { number: null, label: 'Bonus disc' })],
        related: RELATED,
      }),
    }),
  /** A series back from a title that belongs with it, which the script still names. */
  related: () => titleState({ detail: series(second(8), { related: RELATED }), ...watching(5) }, [{ do: 'openTitle', id: 'tmdb:8' }]),
  /** The same once the viewer has gone on to the discs. */
  relatedDiscs: () =>
    titleState({ detail: series(second(8), { related: RELATED }), ...watching(5) }, [{ do: 'openTitle', id: 'tmdb:8' }, { do: 'tab', tab: 'discs' }]),
  /** A film of one disc. */
  oneDisc: () => titleState({ detail: orchard() }),
  /** A series with nothing the television plays. */
  notPlayable: () =>
    titleState({
      detail: titleDetail({
        title: namedTitle('anilist:4', 'Signal Fires', null, { poster: artId(4), seasons: 1, year: 2023 }),
        seasons: [seasonDetail('anilist:4#one', 1, { discs: [discSlot(1, 'signal-1', { copies: [discRef('signal-1', { format: 'hddvd' })] })], episodes: [1, 2, 3].map((n) => episodeRef(n, 'signal-1', `0000${n}`)) })],
      }),
    }),
  /** Two releases of the season. */
  editions: () => titleState({ detail: series(second(8, { editions: EDITIONS })), ...watching(5) }),
  /** The same after a pick the NAS was not there to take. */
  lost: () => titleState({ detail: series(second(8, { editions: EDITIONS })), ...watching(5), lost: 'later' }, [{ do: 'edition', key: 'bd' }]),
  /** A long season, left at episode 22. */
  long: () => titleState({ detail: series(second(26)), ...watching(22) }),
  /** A title with only a Japanese name. */
  japanese: () => titleState({ detail: titleDetail({ title: onlyJapanese, seasons: [seasonDetail('anilist:9#one', 1, { discs: [discSlot(1, 'tabi-1')], episodes: [episodeRef(1, 'tabi-1', '00001', { name: '長いトンネル' }), episodeRef(2, 'tabi-1', '00002', { name: '直角の骨' })] })] }) }),
  /** A NAS that was never there. */
  closed: () => titleState({ detail: series(second(8)), lost: 'start' }),
} as const satisfies Readonly<Record<string, () => Promise<ViewState>>>;

const RELATED = [
  namedTitle('tmdb:8', 'Salt Road', null, { kind: 'movie', year: 2021 }),
  namedTitle('anilist:5', 'Lantern Road', '灯籠の道', { year: null }),
  namedTitle('anilist:6', 'Signal Fires', null, { year: 2023 }),
];

const EDITIONS = [
  editionSummary('uhd', { label: 'UHD, 2023', languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] }, preferred: true, shown: true }),
  editionSummary('bd', { label: 'Blu-ray, 2021' }),
];

/** Every one of `TITLE_CASES`, as the app's tests read them. */
export async function recordedTitles(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  for (const [name, state] of Object.entries(TITLE_CASES)) states[name] = await state();
  return states;
}
