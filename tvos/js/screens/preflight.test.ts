// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import { DISC_CHANGED_MESSAGE, NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import type { DiscManifest, DiscPlaces, LevelInfo, PlaceSettings, PlaybackPlace } from '@seikou/nas/nas-api';
import { buildMpls } from '../../../tests/helpers/bdmv-builders';
import { BUSY_COPY, BUSY_TRY_LATER_COPY } from '../../../src/ui/nas/level-model';
import { NasBusyError, NasClient, NAS_MESSAGES } from '../../../src/ui/nas/nas-client';
import type { Launch } from '../../../src/ui/nas/preflight-model';
import { LEVELS_TIMEOUT_MS, type PreflightRun } from '../../../src/ui/nas/preflight-run';
import { DISC_CHANGED_COPY } from '../../../src/ui/nas/resume-model';
import type { VideoCaps } from '../../../src/ui/video-caps';
import { AppModel } from '../app-model';
import type { PlayTarget, Screen, ScreenFactories } from '../app-model';
import { fakeHost } from '../fake-host';
import { makeNasClient } from '../nas-host';
import { NOT_PLAYABLE_TEXT } from '../playable';
import type { Action, ViewState } from '../view-state';
import { PreflightScreen } from './preflight';

const BASE = 'https://nas.invalid/bluray/api/';
const NOW = 1_800_000_000_000;
const S = 45_000;
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 8; i++) await turn();
};

type SheetState = Extract<ViewState, { screen: 'preflight' }>;

/** Lantern Road: '00001' is a 48 minute main title (10 GB, about 28 Mb/s), '00002' a 24 minute special. */
function manifest(codingType: number = CodingType.AVC): DiscManifest {
  const video = [{ pid: 0x1011, codingType, format: 6, rate: 1 }];
  const audio = [{ pid: 0x1100, codingType: CodingType.LPCM, format: 3, rate: 1, lang: 'eng' }];
  const files: { path: string; size: number }[] = [];
  const inline: Record<string, string> = {};
  for (const [id, seconds, size] of [['00001', 2880, 10_000_000_000], ['00002', 1440, 5_000_000_000]] as const) {
    const bytes = buildMpls({ playItems: [{ clipId: id, inTime: 0, outTime: seconds * S, video, audio }] });
    files.push({ path: `BDMV/PLAYLIST/${id}.MPLS`, size: bytes.length }, { path: `BDMV/STREAM/${id}.M2TS`, size }, { path: `BDMV/CLIPINF/${id}.CLPI`, size: 1 });
    inline[`BDMV/PLAYLIST/${id}.MPLS`] = btoa(String.fromCharCode(...bytes));
  }
  return { discId: 'd1', name: 'Lantern Road', files, inline };
}

const settings: PlaceSettings = {
  audioLanguage: 'eng', pgLanguage: null, textFiles: [], psr1: 1, psr2: 0, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false,
};

/** A place 13:04 into '00002', saved the day before on the Living room iPad. */
function place(over: Partial<PlaybackPlace> = {}): PlaybackPlace {
  return {
    discKey: 'f.x', discId: 'd1', playlistId: '00002', timeUs: 784e6, durationUs: 1440e6, finished: false,
    mode: 'none', title: null, psrs: [], gprs: null, settings, updatedAt: NOW - 26 * 3_600_000, deviceName: 'Living room iPad', ...over,
  };
}

const places = (p: PlaybackPlace): DiscPlaces => ({ defaults: null, places: { [p.playlistId]: p } });

const ORIGINAL: LevelInfo = { level: 'original', label: 'Original', budgetMbps: 0, available: true };
const FULL: LevelInfo = { level: 'h264-1080', label: '1080p', budgetMbps: 10, available: true };
const PHONE: LevelInfo = { level: 'phone-720', label: '720p', budgetMbps: 4, available: true };

const CAPS: VideoCaps = { hevc: true, hevc10: true, hdrDisplay: false, phone: false };

const TARGET: PlayTarget = {
  discId: 'd1',
  playlistId: '00002',
  disc: { id: 'd1', name: 'Lantern Road', kind: 'folder', sizeBytes: null },
  heading: 'Signal 2',
  sub: 'Lantern Road, episode 2',
  returnFocus: 'e2',
};

/** What the fake NAS answers; a test changes it between requests. */
interface Nas {
  manifest: DiscManifest | 'gone' | 'lost';
  /** `null`: the NAS has no levels. */
  levels: readonly LevelInfo[] | null | 'failing';
  places: DiscPlaces | null;
  /** How long the probe's 1 MB takes: 1 ms is a fast connection. */
  probeMs: number;
  /** The requests of these names are answered when `release` is called. */
  held: Set<'manifest' | 'places' | 'levels'>;
  /** The next manifest request is refused with 401. */
  expired: boolean;
}

interface Launched {
  readonly launch: Launch;
  readonly level: LevelInfo;
  readonly run: PreflightRun;
  readonly signal: AbortSignal;
  done(): void;
  fail(err: unknown): void;
}

const under: ViewState = { screen: 'pair', busy: false, error: 'under' };

const stub = (state: () => ViewState): Screen => ({ state, act: () => {} });

/** The app on the real NAS client, already paired, with the sheet over a screen. */
async function setUp(over: Partial<Nas> = {}, target: Partial<PlayTarget> = {}) {
  const served: Nas = { manifest: manifest(), levels: null, places: null, probeMs: 1, held: new Set(), expired: false, ...over };
  const asked: string[] = [];
  const waiting: { name: string; go: () => void }[] = [];
  let sessions = 0;
  const body = new Uint8Array(1_000_000);
  const gate = async (name: 'manifest' | 'places' | 'levels'): Promise<void> => {
    if (served.held.has(name)) await new Promise<void>((go) => waiting.push({ name, go }));
  };
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = url.slice(BASE.length).split('?')[0]!;
    asked.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === 'session/challenge') return Response.json({ challenge: 'c' });
    if (path === 'session') return Response.json({ token: `token-${++sessions}`, expiresAt: NOW + 3_600_000 });
    if (path === 'discs/d1/manifest') {
      await gate('manifest');
      if (served.expired) {
        served.expired = false;
        return new Response(null, { status: 401 });
      }
      if (served.manifest === 'lost') throw new TypeError('no route to host');
      return served.manifest === 'gone' ? Response.json({ error: 'disc-changed' }, { status: 404 }) : Response.json(served.manifest);
    }
    if (path === 'discs/d1/probe') {
      fh.advance(served.probeMs);
      return new Response(body);
    }
    if (path === 'discs/d1/levels') {
      await gate('levels');
      if (served.levels === 'failing') return new Response(null, { status: 503 });
      return served.levels ? Response.json({ levels: served.levels }) : new Response(null, { status: 404 });
    }
    if (path === 'me/playback') return Response.json([]);
    if (path.startsWith('me/playback/')) {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      await gate('places');
      return served.places ? Response.json(served.places) : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  const fh = fakeHost({ fetch });
  const { handle } = fh.host.keys.make();
  fh.kept.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Attic TV', personName: 'Robin', owner: false, key: { handle } }));
  const nas: NasClient = makeNasClient(fh.host, undefined);
  const launches: Launched[] = [];
  const forgotten: string[] = [];
  const screens: PreflightScreen[] = [];
  const make: ScreenFactories = {
    pair: (_, error) => stub(() => ({ screen: 'pair', busy: false, error: error ?? null })),
    library: () => stub(() => under),
    title: () => stub(() => under),
    continue: () => stub(() => under),
    preflight: (app, playTarget, below) => {
      const screen = new PreflightScreen(
        fh.host, nas, app, make, playTarget, below,
        {
          launch: (launch, level, run, signal) => new Promise<void>((done, fail) => void launches.push({ launch, level, run, signal, done: () => done(), fail })),
          forget: async (place) => void forgotten.push(place.playlistId),
        },
        () => Promise.resolve(CAPS),
      );
      screens.push(screen);
      return screen;
    },
  };
  const app = new AppModel(fh.host, nas, make);
  await app.start();
  app.push(make.preflight(app, { ...TARGET, ...target }, () => under));
  await settle();
  const last = () => fh.shown[fh.shown.length - 1]!;
  return {
    app,
    fh,
    nas,
    served,
    asked,
    launches,
    forgotten,
    screen: screens[0]!,
    last,
    /** The sheet as last shown. */
    sheet(): SheetState {
      const state = last();
      if (state.screen !== 'preflight') throw new Error(`the sheet is not shown: ${state.screen}`);
      return state;
    },
    /** Whether the sheet was ever drawn. */
    drawn: () => fh.shown.some((s) => s.screen === 'preflight'),
    async act(a: Action) {
      app.act(a);
      await settle();
    },
    async release(name: 'manifest' | 'places' | 'levels') {
      served.held.delete(name);
      for (const held of waiting.filter((w) => w.name === name)) held.go();
      await settle();
    },
    async advance(ms: number) {
      fh.advance(ms);
      await settle();
    },
  };
}

const labels = (state: SheetState): string[] => state.choices.map((c) => c.label);

describe('when there is nothing to ask', () => {
  it('never shows the sheet and launches once, then leaves the stack', async () => {
    const { drawn, launches, last, screen } = await setUp();
    expect(drawn()).toBe(false);
    expect(last()).toEqual(under);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.level).toEqual(ORIGINAL);
    expect(launches[0]!.launch).toEqual({ start: { playlistId: '00002', timeUs: 0, hdmv: null, playback: null }, settings: undefined });
    expect(launches[0]!.run.view().levelAudio).toBe(1);
    launches[0]!.done();
    await settle();
    expect(last()).toEqual(under);
    expect(launches).toHaveLength(1);
    expect(screen.state()).toEqual(under);
  });

  it('begins a part of a playlist at the part’s start', async () => {
    const { launches } = await setUp({}, { part: { startS: 720, endS: 1440 } });
    expect(launches[0]!.launch.start).toMatchObject({ playlistId: '00002', timeUs: 720e6 });
  });

  it('plays the only level there is when it is a re-encoded one', async () => {
    const { launches, drawn } = await setUp({ manifest: manifest(CodingType.MPEG2_VIDEO), levels: [{ ...ORIGINAL, available: false, reason: 'unplayable' }, FULL] });
    expect(drawn()).toBe(false);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.level).toEqual(FULL);
  });

  it('shows nothing while it is still asking', async () => {
    const t = await setUp({ held: new Set(['places']) });
    expect(t.drawn()).toBe(false);
    expect(t.launches).toHaveLength(0);
    // Select on what is still shown does nothing more
    await t.act({ do: 'play' });
    await t.act({ do: 'episode', key: 'e2' });
    expect(t.launches).toHaveLength(0);
    await t.release('places');
    expect(t.launches).toHaveLength(1);
  });

  it('goes on without places that never come', async () => {
    const t = await setUp({ held: new Set(['places']) });
    await t.advance(3_000);
    expect(t.launches).toHaveLength(1);
  });

  it('does not launch after Back', async () => {
    const t = await setUp({ held: new Set(['places']) });
    await t.act({ do: 'back' });
    await t.release('places');
    expect(t.launches).toHaveLength(0);
    expect(t.drawn()).toBe(false);
  });

  it('shows the sheet with the failure when the launch is refused', async () => {
    const t = await setUp();
    t.launches[0]!.fail(new Error('The disc could not be opened.'));
    await settle();
    expect(t.sheet()).toMatchObject({ under, heading: 'Signal 2', sub: 'Lantern Road, episode 2', status: 'ready', message: 'The disc could not be opened.' });
    expect(labels(t.sheet())).toEqual(['Play']);
    await t.act({ do: 'play' });
    expect(t.launches).toHaveLength(2);
    expect(t.sheet()).toMatchObject({ status: 'opening', busy: 'Opening…', message: null });
  });
});

describe('a stored place', () => {
  it('asks where to start, in the site’s words', async () => {
    const t = await setUp({ places: places(place()) });
    expect(t.launches).toHaveLength(0);
    expect(t.sheet()).toEqual({
      screen: 'preflight',
      under,
      heading: 'Signal 2',
      sub: 'Lantern Road, episode 2',
      choices: [
        { key: 'resume', label: 'Resume at 13:04', detail: 'Stopped at 13:04 of 24:00 on Living room iPad, yesterday.', action: { do: 'resume' } },
        { key: 'startOver', label: 'Start from beginning', detail: null, action: { do: 'startOver' } },
      ],
      focus: 'resume',
      quality: [{ level: 'original', label: 'Original', detail: 'plays now', shown: true, available: true }],
      status: 'ready',
      busy: null,
      message: null,
    });
    expect(JSON.stringify(t.sheet())).not.toContain('token-');
  });

  it('says it is checking once the place is known and the levels are still out', async () => {
    const t = await setUp({ places: places(place()), held: new Set(['levels']) });
    expect(t.sheet()).toMatchObject({ status: 'checking', busy: 'Checking the disc…', choices: [], focus: null, quality: [], message: null });
    await t.release('levels');
    expect(t.sheet()).toMatchObject({ status: 'ready', busy: null });
    expect(t.sheet().choices).toHaveLength(2);
  });

  it('resumes at the place, once for two Selects, and stays up until the launch settles', async () => {
    const t = await setUp({ places: places(place()) });
    await t.act({ do: 'resume' });
    await t.act({ do: 'resume' });
    await t.act({ do: 'startOver' });
    expect(t.launches).toHaveLength(1);
    expect(t.launches[0]!.launch).toMatchObject({ start: { playlistId: '00002', timeUs: 784e6 }, settings: { settings, byLanguage: false } });
    expect(t.sheet().status).toBe('opening');
    t.launches[0]!.done();
    await settle();
    expect(t.last()).toEqual(under);
    expect(t.forgotten).toEqual([]);
  });

  it('starts an episode over from its beginning', async () => {
    const t = await setUp({ places: places(place()) });
    await t.act({ do: 'startOver' });
    expect(t.launches[0]!.launch.start).toMatchObject({ playlistId: '00002', timeUs: 0 });
  });

  it('forgets the place when a whole disc starts over', async () => {
    const t = await setUp({ places: places(place()) }, { playlistId: undefined });
    await t.act({ do: 'startOver' });
    expect(t.launches[0]!.launch).toMatchObject({ start: undefined, settings: undefined });
    expect(t.forgotten).toEqual(['00002']);
  });

  it('says a disc has changed since, and offers only the beginning', async () => {
    const t = await setUp({ places: places(place({ timeUs: 2000e6 })) });
    expect(t.sheet().message).toBe(DISC_CHANGED_COPY);
    expect(t.sheet().choices).toEqual([{ key: 'startOver', label: 'Start from beginning', detail: null, action: { do: 'startOver' } }]);
    expect(t.sheet().focus).toBe('startOver');
    await t.act({ do: 'resume' });
    expect(t.launches).toHaveLength(0);
  });

  it('keeps Resume first on a connection too slow for the level, with the next level down after and in focus', async () => {
    const t = await setUp({ places: places(place()), probeMs: 400, levels: [ORIGINAL, FULL, PHONE] });
    expect([t.sheet().choices.map((c) => c.key), t.sheet().focus]).toEqual([['resume', 'startOver'], 'resume']);
    await t.act({ do: 'level', level: 'original' });
    expect([t.sheet().choices.map((c) => c.key), t.sheet().focus]).toEqual([['resume', 'startOver', 'level'], 'level']);
    await t.act({ do: 'resume' });
    expect(t.launches[0]!.level).toEqual(ORIGINAL);
  });
});

describe('quality', () => {
  it('lists the levels and marks the one picked', async () => {
    const t = await setUp({ levels: [ORIGINAL, FULL, PHONE] });
    expect(labels(t.sheet())).toEqual(['Play']);
    expect(t.sheet().quality.map((q) => [q.level, q.shown, q.detail])).toEqual([
      ['original', true, 'plays now'],
      ['h264-1080', false, 'plays now'],
      ['phone-720', false, 'plays now'],
    ]);
    await t.act({ do: 'level', level: 'phone-720' });
    expect(t.sheet().quality.map((q) => q.shown)).toEqual([false, false, true]);
    await t.act({ do: 'play' });
    expect(t.launches[0]!.level).toEqual(PHONE);
  });

  it('ignores a level that cannot be picked', async () => {
    const t = await setUp({ levels: [ORIGINAL, { ...FULL, available: false, reason: 'busy' }] });
    await t.act({ do: 'level', level: 'h264-1080' });
    await t.act({ do: 'level', level: 'h264-4' });
    expect(t.sheet().quality.map((q) => q.shown)).toEqual([true, false]);
    expect(t.sheet().message).toBe(BUSY_COPY);
  });

  it('says a slow connection is too slow and suggests the next level down', async () => {
    // 1 MB in 400 ms is 20 Mb/s; the special needs about 31
    const t = await setUp({ probeMs: 400, levels: [ORIGINAL, FULL, PHONE] });
    // the automatic choice is one that fits
    expect(t.sheet().message).toBeNull();
    await t.act({ do: 'level', level: 'original' });
    expect(t.sheet().message).toBe('This connection is too slow for Original.');
    expect(t.sheet().choices).toEqual([
      { key: 'play', label: 'Play now with pauses', detail: null, action: { do: 'play' } },
      { key: 'level', label: '1080p', detail: 'plays now', action: { do: 'level', level: 'h264-1080' } },
    ]);
    expect(t.sheet().focus).toBe('level');
    expect(t.sheet().quality[0]!.detail).toBe('plays with pauses');
    await t.act(t.sheet().choices[1]!.action);
    expect(t.sheet().message).toBeNull();
    expect(t.sheet().focus).toBe('play');
    expect(labels(t.sheet())).toEqual(['Play']);
  });

  it('shows the sheet for a slow connection with nothing lower, and can still play', async () => {
    const t = await setUp({ probeMs: 1000 });
    expect(t.launches).toHaveLength(0);
    expect(t.sheet().message).toBe('This connection is too slow for Original.');
    expect(labels(t.sheet())).toEqual(['Play now with pauses']);
    expect(t.sheet().focus).toBe('play');
    await t.act({ do: 'play' });
    expect(t.launches[0]!.level).toEqual(ORIGINAL);
  });

  it('asks the levels again after the NAS refuses a launch as busy', async () => {
    const t = await setUp({ levels: [ORIGINAL, FULL] });
    await t.act({ do: 'play' });
    const before = t.asked.filter((a) => a.endsWith('levels')).length;
    t.launches[0]!.fail(new NasBusyError('The NAS is busy re-encoding.'));
    await settle();
    expect(t.sheet()).toMatchObject({ status: 'ready', message: 'The NAS is busy re-encoding.' });
    expect(t.asked.filter((a) => a.endsWith('levels')).length).toBe(before + 1);
  });

  it('says to try later when no level can play', async () => {
    const t = await setUp({
      manifest: manifest(CodingType.MPEG2_VIDEO),
      levels: [{ ...ORIGINAL, available: false, reason: 'unplayable' }, { ...FULL, available: false, reason: 'busy' }],
    });
    expect(t.launches).toHaveLength(0);
    expect(t.sheet()).toMatchObject({ status: 'ready', choices: [], message: BUSY_TRY_LATER_COPY });
    expect(t.sheet().quality.map((q) => [q.detail, q.shown])).toEqual([[NOT_PLAYABLE_TEXT, false], ['the NAS is busy', false]]);
  });

  it('does not offer an MPEG-2 disc at Original, which the television cannot decode', async () => {
    const t = await setUp({ manifest: manifest(CodingType.MPEG2_VIDEO) });
    expect(t.launches).toHaveLength(0);
    expect(t.sheet()).toMatchObject({ status: 'ready', choices: [], focus: null, message: NOT_PLAYABLE_TEXT });
    expect(t.sheet().quality).toEqual([{ level: 'original', label: 'Original', detail: NOT_PLAYABLE_TEXT, shown: false, available: false }]);
    await t.act({ do: 'level', level: 'original' });
    expect(t.sheet().quality[0]!.shown).toBe(false);
  });

  it('says why the levels of an MPEG-2 disc did not come, and plays one once a retry brings them', async () => {
    const t = await setUp({ manifest: manifest(CodingType.MPEG2_VIDEO), levels: 'failing' });
    const failed = { status: 'ready', message: 'The NAS answered 503.', quality: [], focus: 'retry', choices: [{ key: 'retry', label: 'Try again', detail: null, action: { do: 'retry' } }] };
    expect(t.sheet()).toMatchObject(failed);
    t.served.held.add('levels');
    await t.act(t.sheet().choices[0]!.action);
    expect(t.sheet()).toMatchObject({ status: 'checking', message: null, choices: [] });
    await t.release('levels');
    expect(t.sheet()).toMatchObject(failed);
    t.served.levels = [{ ...ORIGINAL, available: false, reason: 'unplayable' }, FULL];
    await t.act({ do: 'retry' });
    expect(labels(t.sheet())).toEqual(['Play']);
    await t.act({ do: 'play' });
    expect(t.launches[0]!.level).toEqual(FULL);
  });

  it('says the NAS is lost when the levels of an MPEG-2 disc never come', async () => {
    const t = await setUp({ manifest: manifest(CodingType.MPEG2_VIDEO), held: new Set(['levels']) });
    expect(t.drawn()).toBe(false);
    await t.advance(LEVELS_TIMEOUT_MS);
    expect(t.sheet()).toMatchObject({ status: 'ready', message: NAS_LOST_MESSAGE, focus: 'retry' });
  });

  it('plays a disc at Original all the same when its levels do not come', async () => {
    const t = await setUp({ levels: 'failing' });
    expect(t.drawn()).toBe(false);
    expect(t.launches[0]!.level).toEqual(ORIGINAL);
  });
});

describe('failures and leaving', () => {
  it('says a disc has changed in the site’s words, and goes back', async () => {
    const t = await setUp({ manifest: 'gone' });
    expect(t.sheet()).toMatchObject({ status: 'ready', choices: [], quality: [], message: DISC_CHANGED_MESSAGE });
    await t.act({ do: 'back' });
    expect(t.last()).toEqual(under);
  });

  it('says the NAS is lost, and asks again on retry', async () => {
    const t = await setUp({ manifest: 'lost' });
    expect(t.sheet().message).toBe(NAS_LOST_MESSAGE);
    t.served.manifest = manifest();
    await t.act({ do: 'retry' });
    expect(t.sheet()).toMatchObject({ status: 'ready', message: null });
    expect(labels(t.sheet())).toEqual(['Play']);
  });

  it('completes when the token lapses mid-way', async () => {
    const t = await setUp({ places: places(place()), expired: true });
    expect(t.sheet()).toMatchObject({ status: 'ready', message: null });
    expect(t.sheet().choices).toHaveLength(2);
    expect(t.asked.filter((a) => a === 'GET discs/d1/manifest')).toHaveLength(2);
  });

  it('gives way to pairing when the NAS forgets the device at a launch', async () => {
    const t = await setUp();
    t.launches[0]!.fail(new Error(NAS_MESSAGES.unpaired));
    await settle();
    expect(t.last()).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.unpaired });
  });

  it('ends its run on Back, and a late launch answer does nothing', async () => {
    const t = await setUp({ places: places(place()) });
    await t.act({ do: 'resume' });
    const { run, fail } = t.launches[0]!;
    await t.act({ do: 'back' });
    const shown = t.fh.shown.length;
    run.pick('phone-720');
    expect(run.inputs().picked).toBeNull();
    fail(new Error('too late'));
    await settle();
    await t.act({ do: 'resume' });
    expect(t.fh.shown).toHaveLength(shown);
    expect(t.launches).toHaveLength(1);
  });

  it('ends its run when it leaves after a launch', async () => {
    const t = await setUp();
    const { run, done } = t.launches[0]!;
    done();
    await settle();
    run.pick('phone-720');
    expect(run.inputs().picked).toBeNull();
  });
});

describe('the launch it started', () => {
  it('is told to stop when the viewer goes back while it opens', async () => {
    const t = await setUp({ places: places(place()) });
    await t.act({ do: 'resume' });
    expect(t.launches[0]!.signal.aborted).toBe(false);
    await t.act({ do: 'back' });
    expect(t.launches[0]!.signal.aborted).toBe(true);
  });

  it('is told to stop when the device is unpaired', async () => {
    const t = await setUp();
    await t.act({ do: 'unpair' });
    expect(t.launches[0]!.signal.aborted).toBe(true);
  });

  it('goes on when the player takes the place of the sheet, which leaves nothing more to pop', async () => {
    const t = await setUp();
    const player: ViewState = { screen: 'playing', paused: false, menuUp: false, busy: null, message: null, bar: null, panel: null, ask: null };
    t.app.replaceTop(stub(() => player));
    t.launches[0]!.done();
    await settle();
    expect(t.last()).toEqual(player);
    expect(t.launches[0]!.signal.aborted).toBe(false);
  });

  it('is not told to stop by the sheet leaving after it succeeded with nothing to show', async () => {
    const t = await setUp();
    t.launches[0]!.done();
    await settle();
    expect(t.last()).toEqual(under);
    expect(t.launches[0]!.signal.aborted).toBe(false);
  });
});
