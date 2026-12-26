// SPDX-License-Identifier: LGPL-3.0-or-later
import { CodingType } from '@seikou/bdmv/stream-types';
import type { DiscManifest, DiscPlaces, LevelInfo, PlaceSettings } from '@seikou/nas/nas-api';
import { buildMpls } from '../../../tests/helpers/bdmv-builders';
import type { PreflightRun } from '../../../src/ui/nas/preflight-run';
import { AppModel, type PlayTarget, type Screen, type ScreenFactories } from '../app-model';
import { makeController } from '../engine-host';
import { fakeHost } from '../fake-host';
import { makeNasClient } from '../nas-host';
import { playHarness } from '../play-harness';
import { BUSY_MS, Playback } from '../playback';
import { PreflightScreen } from '../screens/preflight';
import type { Action, ViewState } from '../view-state';
import { recordedLibraries } from './library-states';
import { TITLE_CASES } from './title-states';

const BASE = 'https://nas.invalid/bluray/api/';
const NOW = 1_800_000_000_000;

const ORIGINAL: LevelInfo = { level: 'original', label: 'Original', budgetMbps: 0, available: true };
const LEVELS: readonly LevelInfo[] = [
  ORIGINAL,
  { level: 'h264-1080', label: '1080p', budgetMbps: 10, available: true },
  { level: 'phone-720', label: '720p', budgetMbps: 4, available: true },
];

const TARGET: PlayTarget = {
  discId: 'starfall-2-2',
  playlistId: '00005',
  disc: { id: 'starfall-2-2', name: 'Starfall Wanderer', kind: 'folder', sizeBytes: null },
  heading: 'The Long Tunnel',
  sub: 'Starfall Wanderer, season 2, episode 5',
  returnFocus: 'anilist:1#two#5',
};

const settings: PlaceSettings = {
  audioLanguage: 'jpn', pgLanguage: null, textFiles: [], psr1: 1, psr2: 0, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false,
};

/** Thirteen minutes into the episode, saved on another device. */
const PLACES: DiscPlaces = {
  defaults: null,
  places: {
    '00005': {
      discKey: 'f.x', discId: 'starfall-2-2', playlistId: '00005', timeUs: 780e6, durationUs: 1440e6, finished: false,
      mode: 'none', title: null, psrs: [], gprs: null, settings, updatedAt: NOW - 3 * 3_600_000, deviceName: 'Living room iPad',
    },
  },
};

/** A disc with the one episode, 24 minutes long (5 GB, about 28 Mb/s) and coded as `codingType`. */
function manifest(codingType: number): DiscManifest {
  const bytes = buildMpls({
    playItems: [{
      clipId: '00005', inTime: 0, outTime: 1440 * 45_000,
      video: [{ pid: 0x1011, codingType, format: 6, rate: 1 }],
      audio: [{ pid: 0x1100, codingType: CodingType.LPCM, format: 3, rate: 1, lang: 'jpn' }],
    }],
  });
  return {
    discId: 'starfall-2-2',
    name: 'Starfall Wanderer',
    files: [{ path: 'BDMV/PLAYLIST/00005.MPLS', size: bytes.length }, { path: 'BDMV/STREAM/00005.M2TS', size: 5_000_000_000 }, { path: 'BDMV/CLIPINF/00005.CLPI', size: 1 }],
    inline: { 'BDMV/PLAYLIST/00005.MPLS': btoa(String.fromCharCode(...bytes)) },
  };
}

/** What the made-up NAS says of the disc. */
interface Served {
  readonly codingType?: number;
  readonly places?: DiscPlaces;
  /** `wait`: they never come; without them the NAS has none. */
  readonly levels?: readonly LevelInfo[] | 'wait';
  /** How long 1 MB takes: 1 ms is a fast connection. */
  readonly probeMs?: number;
}

/** What the real sheet shows of `served` over `below` (a title's screen without it), once the viewer has done `actions`; a launch never ends. */
async function sheetState(served: Served, actions: readonly Action[] = [], below?: ViewState): Promise<ViewState> {
  const under = below ?? (await TITLE_CASES.episodes());
  const answer = (path: string): unknown => {
    if (path === 'session/challenge') return { challenge: 'c' };
    if (path === 'session') return { token: 'token-1', expiresAt: NOW + 3_600_000 };
    if (path.endsWith('/manifest')) return manifest(served.codingType ?? CodingType.AVC);
    if (path.endsWith('/levels')) return served.levels && { levels: served.levels };
    if (path === 'me/playback') return [];
    return path.startsWith('me/playback/') ? served.places : undefined;
  };
  const fetch = async (url: string): Promise<Response> => {
    const path = url.slice(BASE.length).split('?')[0]!;
    if (path.endsWith('/probe')) {
      fh.advance(served.probeMs ?? 1);
      return new Response(new Uint8Array(1_000_000));
    }
    if (path.endsWith('/levels') && served.levels === 'wait') return new Promise(() => undefined);
    const body = answer(path);
    return body === undefined ? new Response(null, { status: 404 }) : Response.json(body);
  };
  const fh = fakeHost({ fetch: fetch as typeof globalThis.fetch });
  const { handle } = fh.host.keys.make();
  fh.kept.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Attic TV', personName: 'Mika', owner: false, key: { handle } }));
  const nas = makeNasClient(fh.host, undefined);
  const stop = (): never => {
    throw new Error('the sheet went to another screen');
  };
  const screen = new PreflightScreen(
    fh.host, nas, { push: stop, pop: stop, replaceTop: stop, replaceAll: stop, refresh: () => undefined }, { pair: stop }, TARGET, () => under,
    { launch: () => new Promise(() => undefined), forget: async () => undefined },
    () => Promise.resolve({ hevc: true, hevc10: true, hdrDisplay: false, phone: false }),
  );
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => globalThis.setImmediate(resolve));
  };
  await settle();
  for (const action of actions) {
    screen.act(action);
    await settle();
  }
  const state = screen.state();
  screen.dispose();
  if (state.screen !== 'preflight') throw new Error('there was nothing to ask, so the sheet was never drawn');
  return state;
}

async function libraryFarDown(): Promise<ViewState> {
  const { full } = await recordedLibraries();
  if (full.screen !== 'library') throw new Error('the library was never drawn');
  return { ...full, focus: full.titles[8]!.id };
}

/** The states of the sheet that the app's tests draw, by name. */
export const SHEET_CASES = {
  /** Stopped part of the way through, with every quality to be had. */
  resume: () => sheetState({ places: PLACES, levels: LEVELS }),
  /** Original picked on a connection too slow for it. */
  tooSlow: () => sheetState({ places: PLACES, levels: LEVELS, probeMs: 400 }, [{ do: 'level', level: 'original' }]),
  /** The place is known and the levels are still to come. */
  checking: () => sheetState({ places: PLACES, levels: 'wait' }),
  /** Resume has been chosen. */
  opening: () => sheetState({ places: PLACES, levels: LEVELS }, [{ do: 'resume' }]),
  /** Nothing the television can play. */
  unplayable: () => sheetState({ codingType: CodingType.MPEG2_VIDEO }),
  /** Opened from the library, at a card from which Menu would go to the first one. */
  overLibrary: async () => sheetState({ places: PLACES, levels: LEVELS }, [], await libraryFarDown()),
} as const satisfies Readonly<Record<string, () => Promise<ViewState>>>;

/** What the real player shows of a committed disc from its slow opening on, by name. */
async function playerStates(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  const h = playHarness('disc-menu');
  const restore = h.installTimers();
  try {
    const controller = makeController(h.engine, h.engine.audio, 'constrained');
    const app = new AppModel(h.fh.host, h.nas, {} as ScreenFactories);
    const below: Screen = { state: () => ({ screen: 'starting', message: null }), act: () => undefined };
    const playback = new Playback(h.fh.host, h.nas, controller, h.engine, app, { title: () => Promise.reject(new Error('no title is asked for')) });
    app.replaceAll(below);
    app.push(below);
    const run = {
      inputs: () => ({ manifest: h.manifest, stored: null, mbps: 100, caps: { hevc: true, hevc10: true, hdrDisplay: false, phone: false } }),
      view: () => ({ discKey: 'f.lantern', levelList: [ORIGINAL], levelAudio: 1, originalMbps: 20, wasmCoding: null }),
    } as unknown as PreflightRun;
    const shown = (): ViewState => h.fh.shown.at(-1)!;
    const playing = (): Extract<ViewState, { screen: 'playing' }> | null => {
      const state = h.fh.shown.at(-1);
      return state?.screen === 'playing' ? state : null;
    };

    // the disc's files are slow to come
    const clips = h.manifest.files.map((f) => `GET discs/d1/files/${f.path.toUpperCase()}`).filter((name) => name.endsWith('.M2TS'));
    for (const clip of clips) h.served.held.add(clip);
    const opening = playback.open({
      disc: { id: 'd1', name: 'Lantern Road', kind: 'folder', sizeBytes: null },
      title: null,
      launch: { settings: undefined, start: { playlistId: '00000', timeUs: 0, hdmv: null, playback: null } },
      level: ORIGINAL, run, signal: new AbortController().signal,
    });
    await h.until(() => playing()?.busy != null, BUSY_MS + 5000);
    states['opening'] = shown();
    h.served.held.clear();
    await opening;
    await h.until(() => controller.getSnapshot().engineState === 'playing' && playing()?.busy === null);
    states['playing'] = shown();
    controller.showNotice('level', 'The quality stays as it is.');
    await h.until(() => playing()?.message != null);
    states['message'] = shown();
    await h.until(() => playing()?.message === null);
    // Play/Pause shows the bar, which Back closes
    playback.key('playPause');
    app.act({ do: 'back' });
    await h.until(() => playing()?.paused === true && playing()?.bar === null);
    states['paused'] = shown();
    playback.key('playPause');
    app.act({ do: 'back' });
    await h.until(() => playing()?.paused === false && playing()?.bar === null);
    for (const phase of ['down', 'held', 'up'] as const) playback.key('select', phase);
    await h.until(() => playing()?.menuUp === true);
    states['menu'] = shown();
    playback.setActive(false);
    await h.until(() => playing()?.paused === true);
    states['pausedMenu'] = shown();
    const stopped = playback.stop();
    await h.until(() => playing() === null);
    await stopped;
  } finally {
    restore();
  }
  return states;
}

/** Every one of `SHEET_CASES`, and the player's screen while a disc opens, plays, is paused and has its menu up. */
export async function recordedPlayers(): Promise<Readonly<Record<'sheet' | 'player', Readonly<Record<string, ViewState>>>>> {
  const sheet: Record<string, ViewState> = {};
  for (const [name, state] of Object.entries(SHEET_CASES)) sheet[name] = await state();
  return { sheet, player: await playerStates() };
}
