// SPDX-License-Identifier: LGPL-3.0-or-later
import { CodingType } from '@seikou/bdmv/stream-types';
import type { PlayerController } from '@seikou/engine/controller/player-controller';
import type { DiscManifest, DiscPlaces, LevelInfo, PlaceSettings, TitleDetail } from '@seikou/nas/nas-api';
import { buildMpls } from '../../../tests/helpers/bdmv-builders';
import type { PreflightView } from '../../../src/ui/nas/preflight-model';
import type { PreflightRun } from '../../../src/ui/nas/preflight-run';
import { AppModel, type PlayTarget, type Screen, type ScreenFactories } from '../app-model';
import { makeController } from '../engine-host';
import { fakeHost } from '../fake-host';
import { makeNasClient } from '../nas-host';
import { playHarness, type PlayHarness } from '../play-harness';
import { BUSY_MS, Playback, SWITCHING_TEXT, type KeyPhase, type RemoteKey } from '../playback';
import { PreflightScreen } from '../screens/preflight';
import type { Action, ViewState } from '../view-state';
import { recordedLibraries } from './library-states';
import { TITLE_CASES } from './title-states';
import { episodeRef, seasonDetail, titleDetail } from './titles';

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

type Playing = Extract<ViewState, { screen: 'playing' }>;

/** The qualities of the disc that plays: one can't be had. */
const DISC_LEVELS: readonly LevelInfo[] = [...LEVELS, { level: 'hevc-1080', label: '1080p HEVC', budgetMbps: 8, available: false, reason: 'busy' }];

/** The real player over the committed disc `disc`, and what a viewer does with it. */
interface Stage {
  readonly h: PlayHarness;
  readonly controller: PlayerController;
  readonly playback: Playback;
  /** What the app shows now, while that is the player. */
  playing(): Playing | null;
  /** The same; it fails on another screen. */
  shown(): Playing;
  /** Runs the player until what it shows is so. */
  until(is: (s: Playing) => boolean, ms?: number): Promise<void>;
  act(...actions: readonly Action[]): void;
  key(key: RemoteKey, ...phases: readonly KeyPhase[]): void;
  /** Starts the disc at `timeUs` of its first playlist, or with its own program where that is null. */
  open(timeUs: number | null): Promise<void>;
}

/**
 * Has `record` use the player on `disc`, its files changed by `change` first, which plays an episode of `detail` where
 * that is given, and stops it. `wasmCoding` is what the sheet knew of the video: MPEG-2 or VC-1.
 */
async function onStage(
  disc: string, detail: TitleDetail | null, record: (stage: Stage) => Promise<void>, change?: Parameters<typeof playHarness>[1], wasmCoding: PreflightView['wasmCoding'] = null,
): Promise<void> {
  const h = playHarness(disc, change);
  const restore = h.installTimers();
  try {
    const controller = makeController(h.engine, h.engine.audio, 'constrained');
    const app = new AppModel(h.fh.host, h.nas, {} as ScreenFactories);
    const below: Screen = { state: () => ({ screen: 'starting', message: null }), act: () => undefined };
    const title = (): Promise<TitleDetail> => (detail ? Promise.resolve(detail) : Promise.reject(new Error('no title is asked for')));
    const playback = new Playback(h.fh.host, h.nas, controller, h.engine, app, { title });
    app.replaceAll(below);
    app.push(below);
    const run = {
      inputs: () => ({ manifest: h.manifest, stored: null, mbps: 100, caps: { hevc: true, hevc10: true, hdrDisplay: false, phone: false } }),
      view: () => ({ discKey: 'f.lantern', levelList: detail ? DISC_LEVELS : [ORIGINAL], levelAudio: 1, originalMbps: 20, wasmCoding }),
    } as unknown as PreflightRun;
    const playing = (): Playing | null => {
      const state = h.fh.shown.at(-1);
      return state?.screen === 'playing' ? state : null;
    };
    await record({
      h, controller, playback, playing,
      shown() {
        const state = playing();
        if (!state) throw new Error('the player is not on the screen');
        return state;
      },
      until: (is, ms) =>
        h.until(() => {
          const state = playing();
          return state !== null && is(state);
        }, ms),
      act: (...actions) => actions.forEach((a) => app.act(a)),
      key: (key, ...phases) => phases.forEach((phase) => playback.key(key, phase)),
      open: (timeUs) =>
        playback.open({
          disc: { id: 'd1', name: 'Lantern Road', kind: 'folder', sizeBytes: null },
          title: detail && { id: detail.title.id, name: 'Starfall Wanderer' },
          launch: { settings: undefined, start: timeUs === null ? undefined : { playlistId: '00000', timeUs, hdmv: null, playback: null } },
          level: ORIGINAL, run, signal: new AbortController().signal,
        }),
    });
    const stopped = playback.stop();
    await h.until(() => playing() === null);
    await stopped;
  } finally {
    restore();
  }
}

/** What the player shows from a disc's slow opening on, with none of its controls up. */
async function plainStates(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  await onStage('disc-menu', null, async ({ h, controller, playback, playing, shown, until, act, key, open }) => {
    // the disc's files are slow to come
    const clips = h.manifest.files.map((f) => `GET discs/d1/files/${f.path.toUpperCase()}`).filter((name) => name.endsWith('.M2TS'));
    for (const clip of clips) h.served.held.add(clip);
    const opening = open(0);
    await until((s) => s.busy !== null, BUSY_MS + 5000);
    states['opening'] = shown();
    h.served.held.clear();
    await opening;
    await h.until(() => controller.getSnapshot().engineState === 'playing' && playing()?.busy === null);
    states['playing'] = shown();
    controller.showNotice('level', 'The quality stays as it is.');
    await until((s) => s.message !== null);
    states['message'] = shown();
    await until((s) => s.message === null);
    // Play/Pause shows the bar, which Back closes
    key('playPause', 'down');
    act({ do: 'back' });
    await until((s) => s.paused && s.bar === null);
    states['paused'] = shown();
    key('playPause', 'down');
    act({ do: 'back' });
    await until((s) => !s.paused && s.bar === null);
    key('select', 'down', 'held', 'up');
    await until((s) => s.menuUp);
    states['menu'] = shown();
    playback.setActive(false);
    await until((s) => s.paused);
    states['pausedMenu'] = shown();
  });
  return states;
}

/** The bar, the panel at each of its tabs and the question, over an episode with two sound tracks and qualities to choose from. */
async function controlStates(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  const detail = titleDetail({ seasons: [seasonDetail('one', 1), seasonDetail('two', 2, { episodes: [episodeRef(5, 'd1', '00000', { name: 'The Long Tunnel' })] })] });
  await onStage('disc-levels', detail, async ({ h, controller, shown, until, act, key, open }) => {
    const state = (): string => controller.getSnapshot().engineState;
    // well inside a second and a chapter, so that how long the start takes changes nothing
    const opening = open(6.2e6);
    await h.until(() => state() === 'playing');
    await opening;
    key('select', 'down', 'up');
    await until((s) => s.bar?.line != null && s.bar.mayHide);
    states['bar'] = shown();
    act({ do: 'scrub', timeUs: 3.5e6 });
    await until((s) => s.bar?.scrub != null);
    states['barScrubbing'] = shown();
    act({ do: 'endScrub' });
    for (const [name, tab] of [['panelChapters', 'chapters'], ['panelSound', 'sound'], ['panelSubtitles', 'subtitles'], ['panelQuality', 'quality']] as const) {
      act({ do: 'panel', tab });
      await until((s) => s.panel?.tab === tab);
      states[name] = shown();
    }
    act({ do: 'level', level: 'h264-1080' });
    await until((s) => s.busy === SWITCHING_TEXT);
    states['switching'] = shown();
    await until((s) => s.busy === null && state() === 'playing');
    // the panel, the bar, and then there is only the film to leave
    act({ do: 'back' }, { do: 'back' }, { do: 'back' });
    await until((s) => s.ask !== null);
    states['ask'] = shown();
    act({ do: 'keepPlaying' });
    key('playPause', 'down', 'up');
    await until((s) => s.paused && s.bar !== null);
    states['barPaused'] = shown();
    key('right', 'down', 'held');
    await until((s) => s.bar?.scan != null);
    states['barScanning'] = shown();
  });
  return states;
}

/** The bar and the panel where the disc masks the time search, which counts only once its own program plays the film. */
async function maskedStates(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  await onStage('disc-menu', null, async ({ h, controller, shown, until, act, key, open }) => {
    const opening = open(null);
    await until((s) => s.menuUp);
    await opening;
    // the menu's first button plays the film
    key('select', 'down', 'up');
    await h.until(() => controller.getSnapshot().currentPlaylistId === '00000' && controller.getSnapshot().engineState === 'playing');
    await until((s) => !s.menuUp);
    key('select', 'down', 'up');
    await until((s) => s.bar?.mayHide === true);
    states['barMasked'] = shown();
    act({ do: 'panel', tab: 'chapters' });
    await until((s) => s.panel !== null);
    states['panelMasked'] = shown();
  });
  return states;
}

/** Has disc-angle's first playlist forbid the call of the top menu, in the mask its file carries. */
const noTopMenu = (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
  files.get('BDMV/PLAYLIST/00000.mpls')![48]! |= 0x80;
};

/** The bar and the panel over a playlist without chapters, whose top menu the disc masks while its own program plays it. */
async function chapterlessStates(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  await onStage('disc-angle', null, async ({ h, controller, shown, until, act, key, open }) => {
    const opening = open(null);
    await h.until(() => controller.getSnapshot().engineState === 'playing');
    await opening;
    key('select', 'down', 'up');
    await until((s) => s.bar?.mayHide === true && s.bar.time === '0:03');
    states['barPlain'] = shown();
    act({ do: 'panel', tab: 'chapters' });
    await until((s) => s.panel !== null);
    states['panelEmpty'] = shown();
  }, noTopMenu);
  return states;
}

/** The panel of a disc whose video at Original and whose subtitles the television can't show, though it would play the rest. */
async function unplayableStates(): Promise<Readonly<Record<string, ViewState>>> {
  const states: Record<string, ViewState> = {};
  await onStage('disc-textst', titleDetail(), async ({ h, controller, shown, until, act, key, open }) => {
    const opening = open(0);
    await h.until(() => controller.getSnapshot().engineState === 'playing');
    await opening;
    key('select', 'down', 'up');
    await until((s) => s.bar?.mayHide === true);
    act({ do: 'panel', tab: 'quality' });
    await until((s) => s.panel !== null && s.bar?.time === '0:03');
    states['panelUnplayable'] = shown();
  }, undefined, 'mpeg2');
  return states;
}

/**
 * Every one of `SHEET_CASES`, and the player's screen while a disc opens, plays, is paused and has its menu up, and with
 * each of the player's controls up.
 */
export async function recordedPlayers(): Promise<Readonly<Record<'sheet' | 'player', Readonly<Record<string, ViewState>>>>> {
  const sheet: Record<string, ViewState> = {};
  for (const [name, state] of Object.entries(SHEET_CASES)) sheet[name] = await state();
  return { sheet, player: { ...(await plainStates()), ...(await controlStates()), ...(await maskedStates()), ...(await chapterlessStates()), ...(await unplayableStates()) } };
}
