// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, TitleSummary } from '@seikou/nas/nas-api';
import { titleCacheOf } from '../../../src/ui/nas/title-cache';
import { fakeHost } from '../fake-host';
import { makeNasClient } from '../nas-host';
import { LibraryScreen } from '../screens/library';
import type { ViewState } from '../view-state';
import { artId, continueItem, manyTitles, namedTitle } from './titles';

const BASE = 'https://nas.invalid/bluray/api/';

/**
 * What the real library screen shows of a made-up NAS that has `titles` (null: its gate is closed to this person) and
 * `continuing`. The same input always gives the same state.
 */
export async function libraryState(titles: readonly TitleSummary[] | null, continuing: readonly ContinueItem[] = []): Promise<ViewState> {
  const answers: Readonly<Record<string, unknown>> = {
    'session/challenge': { challenge: 'c' },
    session: { token: 'token-1', expiresAt: 1_800_000_000_000 + 3_600_000 },
    ...(titles && { titles: { titles } }),
    'me/playback': continuing,
  };
  const fetch = async (url: string): Promise<Response> => {
    const answer = answers[url.slice(BASE.length).split('?')[0]!];
    return answer === undefined ? new Response(null, { status: 404 }) : Response.json(answer);
  };
  const { host } = fakeHost({ fetch: fetch as typeof globalThis.fetch });
  const { handle } = host.keys.make();
  host.keep.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Bedroom TV', personName: 'Mika', owner: false, key: { handle } }));
  const nas = makeNasClient(host, undefined);
  return new Promise((resolve, reject) => {
    const stop = (): never => {
      throw new Error('the library went to another screen');
    };
    const screen: LibraryScreen = new LibraryScreen(
      host,
      nas,
      titleCacheOf(nas),
      { push: stop, pop: stop, replaceTop: stop, replaceAll: () => reject(new Error('the library went to pairing')), refresh: () => resolve(screen.state()) },
      { pair: stop, title: stop, continue: stop },
      () => 0.5,
    );
  });
}

/** Places in the first `n` of `titles`, each a different way through an episode. */
export function continuingIn(titles: readonly TitleSummary[], n: number): ContinueItem[] {
  return titles.slice(0, n).map((t, i) =>
    continueItem({
      discKey: `f.disc${i}`,
      titleId: t.id,
      titleName: t.names.english,
      poster: t.poster,
      episode: (i % 12) + 1,
      timeUs: (((i * 7) % 20) + 2) * 60_000_000,
    }),
  );
}

/** The library as its screen states it in the cases the app's tests draw. */
export async function recordedLibraries(): Promise<Readonly<Record<'full' | 'empty' | 'closed' | 'closedContinuing', ViewState>>> {
  const named = [
    namedTitle('t1', 'Starfall Wanderer', '星降る旅人', { poster: artId(1), dynamicRange: 'hdr10', languages: { audio: ['jpn', 'eng'], subtitles: [] } }),
    namedTitle('t2', 'The Glass Orchard', null, { poster: artId(2), kind: 'movie', seasons: 0, year: 2019 }),
    namedTitle('t3', 'Signal Fires', null, { poster: artId(3), seasons: 1, year: 2023 }),
    namedTitle('t4', 'Salt Road', null, { poster: artId(4), seasons: 1, year: 2017 }),
    namedTitle('t5', 'Lantern Road', '灯籠の道', { poster: null, year: null }),
  ];
  const [starfall, orchard, signal, salt, lantern] = continuingIn(named, 5);
  const continuing: ContinueItem[] = [
    { ...starfall!, seasonNumber: 2, episode: 5, timeUs: 780_000_000, durationUs: 1_440_000_000 },
    { ...orchard!, kindOfTitle: 'movie', seasonId: null, seasonNumber: null, episode: null, timeUs: 4_680_000_000, durationUs: 7_560_000_000 },
    { ...signal!, kind: 'up-next', discId: 'disc-3', seasonNumber: 1, episode: 2, timeUs: 0 },
    salt!,
    lantern!,
  ];
  return {
    full: await libraryState([...named, ...manyTitles(40)], continuing),
    empty: await libraryState([]),
    closed: await libraryState(null),
    closedContinuing: await libraryState(null, continuing),
  };
}
