// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlayerController } from '@seikou/engine/controller/player-controller';
import type { ContinueItem } from '@seikou/nas/nas-api';
import { makeApp } from './app';
import { continueItem, discRef, discSlot, episodeRef, seasonDetail, titleDetail, titleSummary } from './fixtures/titles';
import { playHarness } from './play-harness';

const SEASON = 'anilist:1#two';
let restore = (): void => {};
afterEach(() => restore());

/** The whole app over a NAS with one series, whose second season's two episodes are on the disc `d1`. */
async function setUp() {
  const h = playHarness('disc-textst');
  restore = h.installTimers();
  const continuing: ContinueItem[] = [];
  const detail = titleDetail({
    seasons: [
      seasonDetail(SEASON, 2, {
        discs: [discSlot(1, 'd1', { copies: [discRef('d1')] })],
        episodes: [episodeRef(1, 'd1', '00000'), episodeRef(2, 'd1', '00001')],
      }),
    ],
  });
  h.served.other = (path) => {
    const name = decodeURIComponent(path.split('?')[0]!);
    if (name === 'titles') return Response.json({ titles: [titleSummary()] });
    if (name === 'titles/anilist:1') return Response.json(detail);
    if (name === 'me/playback') return Response.json(continuing);
    if (name === 'discs/d1/probe') return new Response(new Uint8Array(1_000_000));
    return undefined;
  };
  const app = makeApp(h.fh.host, h.engine, {
    videoCaps: async () => ({ hevc: true, hevc10: true, phone: false }),
  });
  const last = () => h.fh.shown[h.fh.shown.length - 1]!;
  void app.start();
  await h.until(() => {
    const s = last();
    return s?.screen === 'library' && s.titles.length > 0;
  });
  const shows = (screen: string) => h.until(() => last().screen === screen);
  /** Leaves the film: Back, and Stop as the answer to the question. */
  const leave = (): void => {
    app.act({ do: 'back' });
    app.act({ do: 'stop' });
  };
  return { ...h, app, continuing, last, shows, leave };
}

describe('makeApp', () => {
  it.each([
    ['asks for lossless sound with the app’s own decoders', true, 'constrained-lossless'],
    ['asks for the cores without them', false, 'constrained'],
  ])('%s', async (_, own, profile) => {
    const given = vi.spyOn(PlayerController.prototype, 'setMemoryProfile');
    onTestFinished(() => given.mockRestore());
    const h = playHarness('disc-textst');
    restore = h.installTimers();
    makeApp(h.fh.host, { ...h.engine, nativeSound: own }, { videoCaps: async () => ({ hevc: true, hevc10: true, phone: false }) });
    expect(given).toHaveBeenCalledExactlyOnceWith(profile);
  });

  it('goes from the library to a title, its episode, the player, and back', async () => {
    const t = await setUp();
    t.app.act({ do: 'openTitle', id: 'anilist:1' });
    await t.until(() => {
      const s = t.last();
      return s.screen === 'title' && s.main !== null;
    });
    t.app.act({ do: 'episode', key: `${SEASON}#1` });
    await t.shows('playing');
    await t.until(() => t.fake.heard() > 0);
    t.app.act({ do: 'key', key: 'up', phase: 'down' });
    // the app's own cache knows the episode
    await t.until(() => (t.last() as { bar?: { line: string } | null }).bar?.line === 'Episode 1: Signal 1');
    t.app.act({ do: 'back' });
    t.leave();
    await t.shows('title');
    expect(t.last()).toMatchObject({ focus: `${SEASON}#1`, message: null });
    expect(t.fh.shown.some((s) => s.screen === 'preflight')).toBe(false);
    t.app.act({ do: 'back' });
    await t.shows('library');
  });

  it('has the next episode in focus when one has ended', async () => {
    const t = await setUp();
    t.app.act({ do: 'openTitle', id: 'anilist:1' });
    await t.until(() => {
      const s = t.last();
      return s.screen === 'title' && s.main !== null;
    });
    t.app.act({ do: 'episode', key: `${SEASON}#1` });
    await t.shows('playing');
    t.continuing.push(continueItem({ kind: 'up-next', discKey: 'f.x', discId: 'd1', playlistId: '00001', timeUs: 0, seasonId: SEASON, seasonNumber: 2, episode: 2 }));
    await t.until(() => t.last().screen === 'title', 60_000);
    await t.until(() => (t.last() as { focus: string | null }).focus === `${SEASON}#2`);
    expect(t.saved.at(-1)).toMatchObject({ playlistId: '00000', finished: true });
  });

  it('plays a Continue watching card over the library, and comes back to it', async () => {
    const t = await setUp();
    t.continuing.push(continueItem({ kind: 'up-next', discKey: 'f.x', discId: 'd1', playlistId: '00000', timeUs: 0, seasonId: SEASON, seasonNumber: 2, episode: 1 }));
    t.app.act({ do: 'retry' });
    await t.until(() => (t.last() as { continuing?: unknown[] }).continuing?.length === 1);
    t.app.act({ do: 'continue', discKey: 'd.d1', playlistId: '00000' });
    await t.shows('playing');
    t.app.act({ do: 'back' });
    await t.shows('library');
  });

  it('holds what plays while the app is away', async () => {
    const t = await setUp();
    t.app.act({ do: 'openTitle', id: 'anilist:1' });
    await t.until(() => (t.last() as { main?: unknown }).main != null);
    t.app.act({ do: 'episode', key: `${SEASON}#1` });
    await t.shows('playing');
    t.app.setActive(false);
    await t.until(() => (t.last() as { paused?: boolean }).paused === true);
    t.app.setActive(true);
    t.app.act({ do: 'key', key: 'playPause', phase: 'down' });
    await t.until(() => (t.last() as { paused?: boolean }).paused === false);
  });
});
