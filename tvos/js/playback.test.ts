// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiscPlaces, LevelId, LevelInfo, PlaceSettings, PlaybackPlace, TitleDetail } from '@seikou/nas/nas-api';
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import type { PlayerDeps } from '@seikou/engine/player';
import type { EngineEvent, NoticeCode, StartPoint } from '@seikou/engine/protocol';
import { dvdTitleId } from '@seikou/dvd/model';
import { buildIndex } from '../../tests/helpers/bdmv-builders';
import { asm, buildMovieObjects, imm } from '../../tests/helpers/hdmv-builders';
import { rewriteMpls } from '../../server/src/levels/mpls-writer';
import { PlaceSaver } from '../../src/ui/place-saver';
import { levelSessionOf } from '../../src/ui/nas/level-session';
import type { Launch, PreflightView } from '../../src/ui/nas/preflight-model';
import type { PreflightRun } from '../../src/ui/nas/preflight-run';
import { AppModel, type Result, type Screen, type ScreenFactories } from './app-model';
import { createGraphicsPlane } from '@seikou/bdj/graphics-plane';
import { makeController, type JavaNatives, type NativeEngine } from './engine-host';
import { episodeRef, seasonDetail, titleDetail } from './fixtures/titles';
import { playHarness } from './play-harness';
import { javaInProcess, type JavaInProcess } from './java-harness';
import { EPISODE_MISSING } from '../../src/ui/nas/missing-start-notice';
import { BUSY_MS, ENDED_SETTLE_MS, LOADING_TEXT, MENU_MESSAGE, NOTHING_MESSAGE, OPENING_TEXT, Playback, type KeyPhase, type PlaybackOpen, type RemoteKey } from './playback';
import { SCAN_STEP_MS } from './transport';
import { JAVA_START_MS } from './engine-parts';
import type { PanelTab, ViewState } from './view-state';

const ORIGINAL: LevelInfo = { level: 'original', label: 'Original', budgetMbps: 0, available: true };
const FULL: LevelInfo = { level: 'h264-1080', label: '1080p', budgetMbps: 10, available: true };
const SMALL: LevelInfo = { level: 'phone-720', label: '720p', budgetMbps: 4, available: true };
/** So little read ahead that playing on needs the NAS every second. */
const SHORT = { chunkBytes: 65_536, readAheadBytes: 131_072 };
/** The clip of disc-menu's title 1. */
const MENU_DISC_FEATURE = '00001';
const WANTED = { stream: 2, seq: 1 };
const VIEWING = 'DELETE discs/d1/viewing?level=h264-1080&audio=1';

type Playing = Extract<ViewState, { screen: 'playing' }>;

const under: ViewState = { screen: 'pair', busy: false, error: 'title' };
let restore = (): void => {};

/** Has disc-textst's playlist forbid a pause, in the mask its file carries. It counts only where the disc's own program plays it. */
const noPause = (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
  files.get('BDMV/PLAYLIST/00000.mpls')![49]! |= 0x80;
};

/** The player over a stand-in for a title's screen, itself over another, with the sheet that launches on top. */
async function setUp(
  disc = 'disc-textst', remoteLimits: PlayerDeps['remoteLimits'] = undefined, stored: DiscPlaces | null = null, change?: Parameters<typeof playHarness>[1], java: JavaNatives | JavaInProcess | null = null,
) {
  const h = playHarness(disc, change, java);
  restore = h.installTimers();
  const engine = remoteLimits ? (Object.create(h.engine, { deps: { value: { ...h.engine.deps, remoteLimits } } }) as NativeEngine) : h.engine;
  const attach = vi.spyOn(h.engine, 'attach');
  const controller = makeController(engine, h.engine.audio, 'constrained');
  const player = attach.mock.calls[0]![0] as unknown as { deps: PlayerDeps };
  attach.mockRestore();
  const results: Result[] = [];
  const app = new AppModel(h.fh.host, h.nas, {} as ScreenFactories);
  const screen = (state: ViewState, more: Partial<Screen> = {}): Screen => ({ state: () => state, act: () => {}, ...more });
  /** What the catalogue says of a title: nothing, until a test answers. */
  const titles = { title: vi.fn((_: string): Promise<TitleDetail> => Promise.reject(new Error('no such title'))) };
  const playback = new Playback(h.fh.host, h.nas, controller, h.engine, app, titles);
  app.replaceAll(screen({ screen: 'pair', busy: false, error: 'library' }));
  app.push(screen(under, { resume: (r) => void results.push(r) }));
  app.push(screen({ screen: 'pair', busy: false, error: 'sheet' }));
  /** What the sheet knew of the disc's qualities. */
  const sheet: { levelList: readonly LevelInfo[]; wasmCoding: PreflightView['wasmCoding'] } = { levelList: [ORIGINAL, FULL], wasmCoding: null };
  const run = {
    inputs: () => ({ manifest: h.manifest, stored, mbps: 100, caps: { hevc: true, hevc10: true, hdrDisplay: false, phone: false } }),
    view: () => ({ discKey: 'f.lantern', levelAudio: 1, originalMbps: 20, ...sheet }),
  } as unknown as PreflightRun;
  const stop = new AbortController();
  const open = (at: { start?: Partial<StartPoint> | null; level?: LevelInfo; launch?: Partial<Launch>; title?: PlaybackOpen['title']; name?: string } = {}): Promise<void> =>
    playback.open({
      disc: { id: 'd1', name: at.name ?? 'Lantern Road', kind: 'folder', sizeBytes: null },
      title: at.title ?? null,
      launch: { settings: undefined, ...at.launch, start: at.start === null ? undefined : { playlistId: '00000', timeUs: 0, hdmv: null, playback: null, ...at.start } },
      level: at.level ?? ORIGINAL,
      run,
      signal: stop.signal,
    });
  const last = () => h.fh.shown[h.fh.shown.length - 1]!;
  const playing = () => last() as Playing;
  const snapshot = () => controller.getSnapshot();
  /** Opens, and runs until it plays. */
  const start = async (at: Parameters<typeof open>[0] = {}) => {
    const opening = open(at);
    await h.until(() => snapshot().engineState === 'playing' && last().screen === 'playing');
    await opening;
  };
  const press = (key: RemoteKey, phase: KeyPhase): void => app.act({ do: 'key', key, phase });
  const tap = (key: RemoteKey): void => (['down', 'up'] as const).forEach((phase) => press(key, phase));
  const hold = (key: RemoteKey): void => (['down', 'held', 'up'] as const).forEach((phase) => press(key, phase));
  /** Leaves the film with nothing up: Back, and Stop as the answer to the question. */
  const leave = (): void => {
    app.act({ do: 'back' });
    app.act({ do: 'stop' });
  };
  return { ...h, sheet, player, controller, app, playback, titles, results, stop, open, start, last, playing, snapshot, press, tap, hold, leave };
}

afterEach(() => {
  restore();
  vi.restoreAllMocks();
});

describe('opening and stopping', () => {
  it('begins where it is told to, and saves the place it stops at before it gives the viewing back', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 20e6 }, level: FULL });
    expect(t.last()).toEqual({ screen: 'playing', paused: false, menuUp: false, busy: null, message: null, bar: null, panel: null, ask: null });
    expect(Math.abs(t.snapshot().timeUs - 20e6)).toBeLessThan(1e6);
    await t.run(1500);
    const at = t.snapshot().timeUs;
    expect(at).toBeGreaterThan(20.5e6);
    const stopped = t.playback.stop();
    await t.until(() => t.results.length > 0);
    await stopped;
    const place = t.saved.at(-1)!;
    expect(place).toMatchObject({ discKey: 'f.lantern', discId: 'd1', playlistId: '00000', finished: false, deviceName: 'Attic TV' });
    expect(Math.abs(place.timeUs - at)).toBeLessThan(200_000);
    const put = t.asked.findLastIndex((a) => a.startsWith('PUT me/playback/'));
    expect(t.asked.indexOf(VIEWING)).toBeGreaterThan(put);
    expect(t.asked.filter((a) => a === VIEWING)).toHaveLength(1);
    expect(t.last()).toEqual(under);
    expect(t.results).toEqual([{}]);
    expect(t.snapshot().currentPlaylistId).toBeNull();
    expect(t.fh.kept.has('place-outbox')).toBe(false);
  });

  it('lists the text subtitles, which nothing draws here, as not playable', async () => {
    const t = await setUp();
    await t.start();
    const split = t.snapshot().subtitles!.pg.map((track) => [track.index, 'playable' in track ? track.playable : 'no key']);
    expect(split).toEqual([[1, 'no key'], [2, 'no key'], [3, false], [4, false], [5, false], [6, false]]);
  });

  it('shows the subtitles that are on after a pick of ones it cannot draw', async () => {
    const t = await setUp();
    await t.start();
    t.controller.selectSubtitle({ kind: 'pg', stream: 2 });
    await t.run(100);
    expect(t.snapshot().subtitles!.selected).toEqual({ pg: 2 });
    t.controller.selectSubtitle({ kind: 'pg', stream: 3 });
    await t.run(100);
    expect(t.snapshot().subtitles!.selected).toEqual({ pg: 2 });
  });

  it('stops once however often it is asked, and does nothing with nothing playing', async () => {
    const t = await setUp();
    await t.playback.stop();
    expect(t.results).toEqual([]);
    await t.start({ level: FULL });
    const first = t.playback.stop();
    const second = t.playback.stop();
    await t.until(() => t.results.length > 0);
    await Promise.all([first, second]);
    await t.run(200);
    expect(t.results).toHaveLength(1);
    expect(t.asked.filter((a) => a === VIEWING)).toHaveLength(1);
    expect(t.last()).toEqual(under);
  });

  it('leaves the player and gives the viewing back when closing fails, and plays and stops again after', async () => {
    const t = await setUp();
    await t.start({ level: FULL });
    vi.spyOn(PlaceSaver.prototype, 'flushNow').mockRejectedValueOnce(new Error('the outbox is broken'));
    t.leave();
    await t.until(() => t.results.length > 0);
    expect(t.last()).toEqual(under);
    expect(t.fh.logged).toContain('closing the disc failed: the outbox is broken');
    expect(t.asked.filter((a) => a === VIEWING)).toHaveLength(1);
    expect(t.snapshot().currentPlaylistId).toBeNull();
    t.app.push({ state: () => ({ screen: 'pair', busy: false, error: 'sheet' }), act: () => {} });
    await t.start();
    t.leave();
    await t.until(() => t.results.length > 1);
    expect(t.last()).toEqual(under);
  });

  it('plays another disc after one was stopped', async () => {
    const t = await setUp();
    await t.start();
    void t.playback.stop();
    await t.until(() => t.results.length > 0);
    t.app.push({ state: () => ({ screen: 'pair', busy: false, error: 'sheet' }), act: () => {} });
    await t.start({ start: { timeUs: 10e6 } });
    await t.run(500);
    expect(t.snapshot().timeUs).toBeGreaterThan(10e6);
    expect(t.playing().screen).toBe('playing');
  });
});

describe('a launch given up', () => {
  it('gives back the viewing it was granted meanwhile, and never shows the player', async () => {
    const t = await setUp();
    t.served.held.add('GET discs/d1/manifest');
    let settled = false;
    const opening = t.open({ level: FULL }).then(() => (settled = true));
    await t.until(() => t.asked.some((a) => a.startsWith('GET discs/d1/manifest?')));
    t.stop.abort();
    t.served.held.clear();
    await t.until(() => settled && t.asked.includes(VIEWING));
    await opening;
    await t.run(300);
    expect(t.fh.shown.some((s) => s.screen === 'playing')).toBe(false);
    expect(t.snapshot().engineState).toBe('idle');
  });

  it('takes no viewing when it is given up before one is asked for', async () => {
    const t = await setUp();
    t.served.held.add('POST session');
    const opening = t.open({ level: FULL });
    await t.until(() => t.asked.includes('POST session'));
    t.stop.abort();
    t.served.held.clear();
    await t.run(300);
    await opening;
    expect(t.asked.filter((a) => a.includes('d1'))).toEqual([]);
    expect(t.fh.shown.some((s) => s.screen === 'playing')).toBe(false);
  });

  it('is given up by a stop too, and says nothing of a failure after that', async () => {
    const t = await setUp();
    t.served.held.add('GET discs/d1/manifest');
    const opening = t.open({ level: FULL });
    await t.until(() => t.asked.some((a) => a.startsWith('GET discs/d1/manifest?')));
    await t.playback.stop();
    t.served.lost = true;
    t.served.held.clear();
    await t.run(300);
    await opening;
    expect(t.fh.shown.some((s) => s.screen === 'playing')).toBe(false);
  });

  it('gives the viewing back when the player refuses the disc', async () => {
    const t = await setUp();
    vi.spyOn(t.controller, 'openRemote').mockImplementation(() => {
      throw new Error('refused');
    });
    const failed = expect(t.open({ level: FULL })).rejects.toThrow('refused');
    await t.until(() => t.asked.includes(VIEWING));
    await failed;
    expect(t.fh.shown.some((s) => s.screen === 'playing')).toBe(false);
  });

  it('tells the sheet when the disc cannot be opened', async () => {
    const t = await setUp();
    t.served.lost = true;
    const failed = expect(t.open()).rejects.toThrow();
    await t.run(500);
    await failed;
    expect(t.fh.shown.some((s) => s.screen === 'playing')).toBe(false);
  });
});

describe('the remote', () => {
  it('opens the pop-up on a hold of Select, closes it on Back without stopping, and asks on the next Back', async () => {
    const t = await setUp('disc-menu');
    await t.start();
    const keys = vi.spyOn(t.controller, 'menuKey');
    t.hold('select');
    await t.until(() => t.playing().menuUp);
    t.app.act({ do: 'back' });
    await t.until(() => !t.playing().menuUp);
    expect(keys.mock.calls).toEqual([['popup'], ['popup']]);
    expect(t.snapshot().engineState).toBe('playing');
    expect(t.playing()).toMatchObject({ bar: null, ask: null });
    t.app.act({ do: 'back' });
    await t.until(() => t.playing().ask !== null);
    expect(t.results).toEqual([]);
    t.app.act({ do: 'stop' });
    await t.until(() => t.results.length > 0);
    expect(t.last()).toEqual(under);
  });

  it('shows the bar on a tap of Select, as it comes up, and does nothing with a release whose press it never had', async () => {
    const t = await setUp('disc-menu');
    await t.start();
    const keys = vi.spyOn(t.controller, 'menuKey');
    t.press('select', 'held');
    t.press('select', 'up');
    t.press('playPause', 'up');
    await t.run(200);
    expect(t.playing()).toMatchObject({ paused: false, menuUp: false, bar: null });
    t.press('select', 'down');
    await t.run(100);
    expect(t.playing().bar).toBeNull();
    t.press('select', 'up');
    await t.until(() => t.playing().bar !== null);
    expect(keys.mock.calls).toEqual([]);
    expect(t.playing()).toMatchObject({ paused: false, menuUp: false });
  });

  it('closes the pop-up on Back while held too, and takes it off the screen', async () => {
    const t = await setUp('disc-menu');
    await t.start();
    t.hold('select');
    await t.until(() => t.playing().menuUp);
    await t.run(200);
    t.playback.setActive(false);
    t.playback.setActive(true);
    const at = t.snapshot().timeUs;
    const drawn = t.fake.overlays.length;
    t.app.act({ do: 'back' });
    await t.until(() => !t.playing().menuUp);
    await t.run(200);
    expect(t.fake.overlays.slice(drawn)).toContain(1);
    expect(t.engine.held).toBe(true);
    expect(t.playing().paused).toBe(true);
    expect(t.snapshot().timeUs).toBe(at);
    expect(t.results).toEqual([]);
    t.app.act({ do: 'back' });
    await t.until(() => t.playing().ask !== null);
    t.app.act({ do: 'stop' });
    await t.until(() => t.results.length > 0);
  });

  it('gives a menu the arrows and Select as they go down', async () => {
    const t = await setUp('disc-menu');
    await t.start();
    const keys = vi.spyOn(t.controller, 'menuKey');
    t.hold('select');
    await t.until(() => t.playing().menuUp);
    t.press('right', 'down');
    t.press('select', 'down');
    expect(keys.mock.calls).toEqual([['popup'], ['right'], ['ok']]);
  });

  it('pauses and plays, and shows the bar', async () => {
    const t = await setUp();
    await t.start();
    t.tap('playPause');
    await t.until(() => t.playing().paused);
    expect(t.snapshot().engineState).toBe('paused');
    expect(t.playing().bar).toMatchObject({ mayHide: false });
    const at = t.snapshot().timeUs;
    await t.run(500);
    expect(t.snapshot().timeUs).toBe(at);
    t.tap('playPause');
    await t.until(() => !t.playing().paused && t.snapshot().timeUs > at);
    expect(t.playing().bar).toMatchObject({ mayHide: true });
  });

  it('holds a disc that refuses to pause', async () => {
    const t = await setUp('disc-textst', undefined, null, noPause);
    await t.start({ start: null });
    expect(t.snapshot().uoMask).toEqual(['pauseOn']);
    t.tap('playPause');
    await t.until(() => t.playing().paused);
    expect(t.engine.held).toBe(true);
    // for the viewer it is a pause like any other
    expect(t.playing()).toMatchObject({ message: null, bar: { mayHide: false } });
    const at = t.snapshot().timeUs;
    await t.run(500);
    expect(t.snapshot().timeUs).toBe(at);
    t.tap('playPause');
    await t.until(() => !t.playing().paused && t.snapshot().timeUs > at);
    expect(t.engine.held).toBe(false);
  });
});

describe('the controls over the film', () => {
  let java: JavaInProcess | null = null;
  afterEach(() => {
    java?.close();
    java = null;
    vi.unstubAllGlobals();
  });
  const near = (t: { snapshot(): { timeUs: number } }, us: number): boolean => Math.abs(t.snapshot().timeUs - us) < 1e6;

  it('skips ten seconds, and the bar and the player agree on where', async () => {
    const t = await setUp();
    await t.start();
    t.tap('right');
    await t.run(16);
    expect(t.playing().bar).toMatchObject({ time: '0:10', title: 'Lantern Road', line: null });
    await t.until(() => near(t, 10e6) && t.snapshot().engineState === 'playing');
    expect(t.playing().bar!.time).toBe('0:10');
  });

  it('adds quick skips up into one more seek', async () => {
    const t = await setUp();
    await t.start();
    const seeks = vi.spyOn(t.controller, 'seek');
    for (const key of ['right', 'right', 'right', 'left'] as const) t.tap(key);
    await t.run(16);
    expect(t.playing().bar!.time).toBe('0:20');
    await t.until(() => near(t, 20e6) && t.snapshot().engineState === 'playing');
    await t.run(4000);
    expect(seeks).toHaveBeenCalledTimes(2);
    expect(Math.abs(seeks.mock.calls[1]![0] - 20e6)).toBeLessThan(1e6);
    expect(t.snapshot().timeUs).toBeGreaterThan(23e6);
  });

  it('goes to a chapter and closes what was up', async () => {
    const t = await setUp();
    await t.start();
    t.tap('select');
    t.app.act({ do: 'panel', tab: 'chapters' });
    await t.until(() => t.playing().panel !== null);
    const { bar, panel } = t.playing();
    expect(bar).not.toBeNull();
    expect(panel).toMatchObject({ tab: 'chapters', inList: true });
    expect(panel!.tabs.map((tab) => tab.tab)).toEqual(['chapters', 'sound', 'subtitles', 'quality']);
    const row = panel!.tabs[0]!.groups[0]!.rows[1]!;
    expect(row).toMatchObject({ label: 'Chapter 2', detail: '0:10', available: true, action: { do: 'chapter', index: 1 } });
    t.app.act(row.action);
    await t.until(() => near(t, 10e6));
    expect(t.playing()).toMatchObject({ bar: null, panel: null });
  });

  it('stays paused through a skip', async () => {
    const t = await setUp();
    await t.start();
    t.tap('playPause');
    await t.until(() => t.playing().paused);
    t.tap('right');
    await t.until(() => near(t, 10e6));
    await t.run(4000);
    expect(near(t, 10e6)).toBe(true);
    expect(t.snapshot().engineState).toBe('paused');
    expect(t.playing()).toMatchObject({ paused: true, bar: { time: '0:10' } });
  });

  it('scans, says so, is not paused meanwhile, and plays on at the release', async () => {
    const t = await setUp();
    await t.start();
    t.press('right', 'down');
    t.press('right', 'held');
    await t.until(() => t.playing().bar?.scan != null);
    expect(t.playing()).toMatchObject({ paused: false, bar: { scan: { forward: true, rate: '×2' }, mayHide: false } });
    await t.run(SCAN_STEP_MS + 200);
    expect(t.playing()).toMatchObject({ paused: false, bar: { scan: { forward: true, rate: '×4' } } });
    t.press('right', 'up');
    await t.until(() => t.playing().bar!.scan === null && t.snapshot().engineState === 'playing');
    const at = t.snapshot().timeUs;
    expect(at).toBeGreaterThan(4e6);
    await t.run(SCAN_STEP_MS + 1000);
    expect(t.snapshot()).toMatchObject({ engineState: 'playing', scanRate: 0 });
    expect(t.snapshot().timeUs - at).toBeLessThan(4e6);
  });

  it('stays paused after a scan of a paused film, and ends a scan let go at once', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 20e6 } });
    t.tap('playPause');
    await t.until(() => t.playing().paused);
    t.press('left', 'down');
    t.press('left', 'held');
    await t.until(() => t.playing().bar?.scan != null);
    expect(t.playing()).toMatchObject({ paused: false, bar: { scan: { forward: false, rate: '×2' } } });
    await t.run(1000);
    t.press('left', 'up');
    await t.until(() => t.playing().paused);
    expect(t.snapshot().timeUs).toBeLessThan(20e6);
    t.hold('right');
    await t.run(500);
    expect(t.snapshot()).toMatchObject({ engineState: 'paused', scanRate: 0 });
  });

  it('ends a scan paused as the app leaves the screen', async () => {
    const t = await setUp();
    await t.start();
    t.press('right', 'down');
    t.press('right', 'held');
    await t.until(() => t.snapshot().scanRate !== 0);
    t.playback.setActive(false);
    await t.run(200);
    t.playback.setActive(true);
    await t.run(1000);
    expect(t.snapshot().scanRate).toBe(0);
    expect(t.playing()).toMatchObject({ paused: true, bar: { scan: null } });
    const at = t.snapshot().timeUs;
    t.tap('playPause');
    await t.until(() => t.snapshot().timeUs > at + 500_000);
  });

  it('says what the disc forbids and leaves the time alone', async () => {
    const t = await setUp('disc-menu');
    // the disc's masks count once its own program plays the film: its menu's first button
    await t.start({ start: null });
    await t.until(() => t.playing().menuUp);
    t.tap('select');
    await t.until(() => t.snapshot().currentPlaylistId === '00000' && t.snapshot().engineState === 'playing' && !t.playing().menuUp);
    const seeks = vi.spyOn(t.controller, 'seek');
    t.tap('right');
    await t.until(() => t.playing().message !== null);
    expect(t.playing()).toMatchObject({ message: "The disc doesn't allow this here.", bar: { canSeek: false, time: '0:00' } });
    await t.run(500);
    expect(seeks).not.toHaveBeenCalled();
    expect(t.snapshot().timeUs).toBeLessThan(2e6);
  });

  it('opens the pop-up from its button, and the top menu from the last one', async () => {
    const t = await setUp('disc-menu');
    await t.start();
    t.tap('select');
    await t.until(() => t.playing().bar !== null);
    const { buttons } = t.playing().bar!;
    expect(buttons.map((b) => b.key)).toEqual(['popup', 'chapters', 'sound', 'subtitles', 'quality', 'topMenu']);
    t.app.act(buttons[0]!.action);
    await t.until(() => t.playing().menuUp);
    expect(t.playing().bar).toBeNull();
    t.app.act({ do: 'back' });
    await t.until(() => !t.playing().menuUp);
    t.tap('select');
    t.app.act(buttons.at(-1)!.action);
    await t.until(() => t.playing().menuUp && t.snapshot().currentPlaylistId === '00001');
    expect(t.playing().bar).toBeNull();
  });

  it('says why the pop-up will not open while paused', async () => {
    const t = await setUp('disc-menu');
    await t.start();
    t.tap('playPause');
    await t.until(() => t.playing().paused);
    t.hold('select');
    await t.until(() => t.playing().message !== null);
    expect(t.playing()).toMatchObject({ paused: true, menuUp: false, message: "Disc menus don't respond while paused. Press Play first." });
  });

  it('says that there is no pop-up menu on a disc without one', async () => {
    const t = await setUp();
    await t.start();
    t.hold('select');
    await t.until(() => t.playing().message !== null);
    expect(t.playing()).toMatchObject({ menuUp: false, message: 'There is no pop-up menu here.' });
  });

  it('skips under a hold: paused where the disc lets it, playing on where not', async () => {
    for (const [change, paused] of [[undefined, true], [noPause, false]] as const) {
      const t = await setUp('disc-textst', undefined, null, change);
      await t.start({ start: null });
      t.playback.setActive(false);
      t.playback.setActive(true);
      expect(t.engine.held).toBe(true);
      t.tap('right');
      await t.until(() => near(t, 10e6));
      await t.run(3000);
      expect(t.engine.held).toBe(false);
      expect(t.playing()).toMatchObject({ paused, message: null });
      expect(near(t, 10e6)).toBe(paused);
      restore();
    }
  });

  it('skips after the app was left with a seek on its way', async () => {
    const t = await setUp();
    await t.start();
    // with sound to throw away, a seek waits for the engine's time
    await t.until(() => t.fake.heard() > 0);
    t.tap('right');
    t.tap('right');
    t.playback.setActive(false);
    expect(t.engine.held).toBe(true);
    await t.run(1000);
    t.playback.setActive(true);
    t.tap('left');
    await t.until(() => near(t, 10e6) && t.snapshot().engineState === 'paused' && !t.engine.held);
    await t.run(4000);
    expect(near(t, 10e6)).toBe(true);
    expect(t.playing()).toMatchObject({ paused: true, bar: { time: '0:10' } });
  });

  it('names the episode, and the disc while its title is not known', async () => {
    const t = await setUp();
    let answer = (_: TitleDetail): void => {};
    t.titles.title.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await t.start({ title: { id: 'anilist:1', name: 'Starfall Wanderer' } });
    expect(t.titles.title.mock.calls).toEqual([['anilist:1']]);
    t.tap('select');
    await t.until(() => t.playing().bar !== null);
    expect(t.playing().bar).toMatchObject({ title: 'Starfall Wanderer', line: 'Lantern Road' });
    answer(titleDetail({ seasons: [seasonDetail('one', 1), seasonDetail('two', 2, { episodes: [episodeRef(5, 'd1', '00000')] })] }));
    await t.until(() => t.playing().bar!.line !== 'Lantern Road');
    expect(t.playing().bar!.line).toBe('Season 2, Episode 5: Signal 5');
    t.app.act({ do: 'back' });
    t.app.act({ do: 'back' });
    await t.until(() => t.playing().ask !== null);
    expect(t.playing().ask).toEqual({
      heading: 'Stop playing?', line: 'Starfall Wanderer',
      choices: [{ key: 'stop', label: 'Stop', action: { do: 'stop' } }, { key: 'keepPlaying', label: 'Keep playing', action: { do: 'keepPlaying' } }],
    });
  });

  it('names the disc when its title’s details do not come, and only logs that', async () => {
    const t = await setUp();
    await t.start({ title: { id: 'anilist:1', name: 'Starfall Wanderer' } });
    t.tap('select');
    await t.until(() => t.playing().bar !== null);
    expect(t.playing()).toMatchObject({ message: null, bar: { title: 'Starfall Wanderer', line: 'Lantern Road' } });
    expect(t.fh.logged).toContain('the title of what plays did not come: no such title');
  });

  it('calls a disc with neither a title nor a name untitled', async () => {
    const t = await setUp();
    await t.start({ name: '' });
    t.tap('select');
    await t.until(() => t.playing().bar !== null);
    expect(t.playing().bar).toMatchObject({ title: 'Untitled disc', line: null });
  });

  it('keeps the bar away from a Java menu', async () => {
    vi.stubGlobal('SharedArrayBuffer', ArrayBuffer);
    java = javaInProcess();
    const t = await setUp('disc-bdj-menu', undefined, null, undefined, java);
    const keys = vi.spyOn(t.controller, 'menuKey');
    void t.open({ start: null });
    await t.until(() => t.snapshot().bdjMenuVisible, 120_000);
    for (const key of ['down', 'up'] as const) t.tap(key);
    await t.run(200);
    expect(keys.mock.calls).toEqual([['down'], ['up']]);
    expect(t.playing()).toMatchObject({ menuUp: true, bar: null, panel: null });
    // its Play button; from there on the film is the viewer's
    t.tap('select');
    await t.until(() => t.snapshot().currentPlaylistId === '00000' && !t.snapshot().bdjMenuVisible, 120_000);
    keys.mockClear();
    t.tap('up');
    await t.until(() => t.playing().bar !== null);
    expect(keys).not.toHaveBeenCalled();
  }, 180_000);

  it('sends no state for the time with nothing up', async () => {
    const t = await setUp();
    await t.start();
    await t.run(200);
    const shown = t.fh.shown.length;
    const at = t.snapshot().timeUs;
    await t.run(3000);
    expect(t.snapshot().timeUs).toBeGreaterThan(at + 2.5e6);
    expect(t.fh.shown).toHaveLength(shown);
  });
});

describe('the question before stopping', () => {
  it('is asked every time once something has played, and the film plays on meanwhile', async () => {
    const t = await setUp();
    await t.start();
    for (const answer of ['back', 'keepPlaying'] as const) {
      t.app.act({ do: 'back' });
      await t.until(() => t.playing().ask !== null);
      const at = t.snapshot().timeUs;
      await t.run(500);
      expect(t.snapshot().timeUs).toBeGreaterThan(at);
      t.app.act({ do: answer });
      await t.until(() => t.playing().ask === null);
    }
    expect(t.results).toEqual([]);
  });

  it('is asked between two playlists too', async () => {
    const t = await setUp();
    await t.start();
    // the player stays out of the events below
    t.controller.pause();
    await t.run(100);
    for (const e of [{ type: 'bdjActive', active: true }, { type: 'playlistCleared' }, { type: 'state', state: 'idle' }] satisfies EngineEvent[]) t.player.deps.emit(e);
    await t.run(100);
    expect(t.snapshot()).toMatchObject({ engineState: 'idle', currentPlaylistId: null });
    t.app.act({ do: 'back' });
    await t.until(() => t.playing().ask !== null);
    await t.run(1000);
    expect(t.results).toEqual([]);
    t.app.act({ do: 'stop' });
    await t.until(() => t.results.length > 0);
    expect(t.last()).toEqual(under);
  });

  it('is not asked while the disc is still opening: Back leaves at once', async () => {
    const t = await setUp();
    t.served.held.add('GET discs/d1/files/BDMV/STREAM/00000.M2TS');
    void t.open({ level: FULL });
    await t.until(() => t.last().screen === 'playing');
    t.app.act({ do: 'back' });
    await t.until(() => t.results.length > 0);
    expect(t.last()).toEqual(under);
    expect(t.asked).toContain(VIEWING);
    expect(t.fh.shown.some((s) => s.screen === 'playing' && s.ask !== null)).toBe(false);
  });

  it('goes with the film once that has ended or failed', async () => {
    for (const failed of [false, true]) {
      const t = await setUp();
      await t.start({ start: { timeUs: 28e6 } });
      t.tap('select');
      t.app.act({ do: 'panel', tab: 'sound' });
      await t.until(() => t.playing().panel !== null);
      t.app.act({ do: 'back' });
      t.app.act({ do: 'back' });
      t.app.act({ do: 'back' });
      await t.until(() => t.playing().ask !== null);
      // the place is slow to be saved, and the player's screen stays up for that long
      t.served.held.add('PUT me/playback/f.lantern/00000');
      if (failed) for (const e of [{ type: 'error', code: 'corrupt-disc', message: 'The disc data is damaged.', paths: [] }, { type: 'state', state: 'error' }] satisfies EngineEvent[]) t.player.deps.emit(e);
      await t.until(() => t.playing().ask === null, 10_000);
      expect(t.results).toEqual([]);
      expect(t.playing()).toMatchObject({ screen: 'playing', bar: null, panel: null, ask: null });
      t.served.held.clear();
      await t.until(() => t.results.length > 0, 10_000);
      expect(t.results).toEqual([failed ? { message: 'The disc data is damaged.' } : { ended: true }]);
      expect(t.last()).toEqual(failed ? { ...under, error: 'The disc data is damaged.' } : under);
      restore();
    }
  });
});

describe('the controls at the end', () => {
  it('takes the bar and the panel away as soon as the film has ended, though its place is still to be saved', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 28e6 } });
    t.tap('select');
    t.app.act({ do: 'panel', tab: 'sound' });
    await t.until(() => t.playing().panel !== null);
    t.served.held.add('PUT me/playback/f.lantern/00000');
    await t.until(() => t.playing().bar === null, 10_000);
    expect(t.results).toEqual([]);
    expect(t.playing()).toMatchObject({ screen: 'playing', bar: null, panel: null, ask: null });
    t.served.held.clear();
    await t.until(() => t.results.length > 0);
  });

  it('keeps the question up until its Stop has taken the player away', async () => {
    const t = await setUp();
    await t.start();
    t.app.act({ do: 'back' });
    t.served.held.add('PUT me/playback/f.lantern/00000');
    t.app.act({ do: 'stop' });
    await t.until(() => t.asked.some((a) => a.startsWith('PUT me/playback/')));
    expect(t.playing().ask).not.toBeNull();
    t.served.held.clear();
    await t.until(() => t.results.length > 0);
    expect(t.last()).toEqual(under);
  });
});

describe('leaving the app', () => {
  it('holds playback and saves the place, and stays held on return until the viewer plays', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 10e6 } });
    await t.run(500);
    t.playback.setActive(false);
    await t.until(() => t.saved.length > 0);
    expect(t.playing().paused).toBe(true);
    const at = t.snapshot().timeUs;
    t.playback.setActive(true);
    expect(t.fake.calls).toContain('vtResume');
    await t.run(1000);
    expect(t.playing().paused).toBe(true);
    expect(t.snapshot().timeUs).toBe(at);
    expect(t.playing().bar).toBeNull();
    t.tap('playPause');
    await t.until(() => t.snapshot().timeUs > at);
    expect(t.playing().paused).toBe(false);
    expect(t.playing().bar).not.toBeNull();
  });

  it('leaves once, however often it is told that the app is off the screen', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 10e6 } });
    await t.run(500);
    const before = t.saved.length;
    const holds = vi.spyOn(t.engine, 'hold');
    t.playback.setActive(false);
    t.playback.setActive(false);
    await t.run(500);
    expect(t.saved.length).toBe(before + 1);
    expect(holds).toHaveBeenCalledTimes(1);
    // on the way back the app says it once more before it is on the screen
    t.playback.setActive(false);
    t.playback.setActive(true);
    await t.run(500);
    expect(t.saved.length).toBe(before + 1);
    expect(t.playing().paused).toBe(true);
  });

  it('plays on when Play comes just before the app is said to be off the screen again', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 10e6 } });
    await t.run(500);
    t.playback.setActive(false);
    await t.run(200);
    const at = t.snapshot().timeUs;
    t.tap('playPause');
    t.playback.setActive(false);
    t.playback.setActive(true);
    await t.until(() => t.snapshot().timeUs > at + 500_000);
    expect(t.playing().paused).toBe(false);
  });

  it('opens held when the app was left while the disc was opening', async () => {
    const t = await setUp();
    const opening = t.open();
    t.playback.setActive(false);
    await t.until(() => t.last().screen === 'playing');
    await opening;
    t.playback.setActive(true);
    await t.run(1000);
    expect(t.playing().paused).toBe(true);
    expect(t.fake.heard()).toBe(0);
    t.tap('playPause');
    await t.until(() => t.snapshot().engineState === 'playing' && t.fake.heard() > 0);
    expect(t.playing().paused).toBe(false);
  });
});

describe('the end', () => {
  it('stops by itself when the playlist ends, its place saved as finished', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 28e6 } });
    await t.until(() => t.results.length > 0, 10_000);
    expect(t.results).toEqual([{ ended: true }]);
    expect(t.saved.at(-1)).toMatchObject({ playlistId: '00000', finished: true });
    expect(t.last()).toEqual(under);
  });
});

describe('a playlist’s end with more to come', () => {
  let java: JavaInProcess | null = null;
  afterEach(() => {
    java?.close();
    java = null;
    vi.unstubAllGlobals();
  });
  /** disc-bdj-mixed with its First Play an HDMV program, `first`. Its title 2 is a BD-J one that plays playlist 00001. */
  const hdmvFirst = (first: Uint8Array[]) => (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
    const program = { kind: 'hdmv', movieObjectId: 0 } as const;
    files.set('BDMV/index.bdmv', buildIndex({ firstPlay: program, topMenu: program, titles: [program, { kind: 'bdj', name: '00001', playbackType: 3 }] }));
    files.set('BDMV/MovieObject.bdmv', new Uint8Array(buildMovieObjects([{ cmds: first }])));
  };
  /** Follows what the player says of itself: each playlist at its beginning and its end. */
  const story = (t: Awaited<ReturnType<typeof setUp>>): string[] => {
    const told: string[] = [];
    t.controller.subscribe(() => {
      const s = t.snapshot();
      const now = s.currentPlaylistId !== null && (s.engineState === 'playing' || s.engineState === 'ended') ? `${s.engineState} ${s.currentPlaylistId}` : null;
      if (now && now !== told.at(-1)) told.push(now);
    });
    return told;
  };

  it('goes on into a BD-J title the disc’s program jumps to', async () => {
    vi.stubGlobal('SharedArrayBuffer', ArrayBuffer);
    java = javaInProcess();
    const t = await setUp('disc-bdj-mixed', undefined, null, hdmvFirst([asm.playPl(imm(0)), asm.jumpTitle(imm(2))]), java);
    const told = story(t);
    void t.open({ start: null });
    await t.until(() => told.includes('ended 00000'));
    await t.until(() => told.includes('playing 00001'), 120_000);
    expect(t.snapshot().bdjActive).toBe(true);
    expect(t.results).toEqual([]);
    expect(t.last().screen).toBe('playing');
  }, 180_000);

  it('goes on past a playlist the disc’s program tries and has not, and comes back once the program has ended', async () => {
    const t = await setUp('disc-bdj-mixed', undefined, null, hdmvFirst([asm.playPl(imm(0)), asm.playPl(imm(99)), asm.playPl(imm(1))]));
    const told = story(t);
    void t.open({ start: null });
    await t.until(() => told.includes('playing 00001'));
    expect(t.results).toEqual([]);
    await t.until(() => told.includes('ended 00001'));
    await t.until(() => t.results.length > 0, ENDED_SETTLE_MS + 200);
    expect(told).toEqual(['playing 00000', 'ended 00000', 'playing 00001', 'ended 00001']);
    expect(t.results).toEqual([{ ended: true }]);
  });

  it('waits for no longer than a moment at an ordinary end, in the engine’s time', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 28e6 } });
    await t.until(() => t.snapshot().engineState === 'ended', 10_000);
    t.engine.hold();
    await t.run(ENDED_SETTLE_MS * 3);
    expect(t.results).toEqual([]);
    t.engine.release();
    await t.until(() => t.results.length > 0, ENDED_SETTLE_MS + 200);
    expect(t.results).toEqual([{ ended: true }]);
  });

  it('waits on while Java runs or a menu is coming up', async () => {
    const t = await setUp();
    await t.start({ start: { timeUs: 28e6 } });
    await t.until(() => t.snapshot().engineState === 'ended', 10_000);
    t.player.deps.emit({ type: 'bdjActive', active: true });
    await t.run(10_000);
    expect(t.results).toEqual([]);
    t.player.deps.emit({ type: 'bdjMenu', visible: true });
    t.player.deps.emit({ type: 'bdjActive', active: false });
    await t.run(1000);
    t.player.deps.emit({ type: 'bdjMenu', visible: false });
    await t.until(() => t.results.length > 0, 3000);
    expect(t.results).toEqual([{ ended: true }]);
  });
});

/** A place in '00000' whose text subtitle was chosen on the site, saved finished or not. */
function placeWithText(finished: boolean): PlaybackPlace {
  const settings: PlaceSettings = {
    audioLanguage: null, pgLanguage: null, psr1: 1, psr2: 0, psr3: 1, shaderSet: null, volume: 1, muted: false,
    textFiles: [{ name: 'signal.ass', size: 9, startUs: 0, offsetMs: 200, subtitleId: 'sub-1', language: 'en' }], textOn: true, textScale: 1.25,
  };
  return {
    discKey: 'f.lantern', discId: 'd1', playlistId: '00000', timeUs: 10e6, durationUs: 30e6, finished, mode: 'none', title: null, psrs: [], gprs: null,
    settings, updatedAt: 1, deviceName: 'Living room iPad',
  };
}

describe('text subtitles chosen elsewhere', () => {
  it.each([
    ['resumed', false],
    ['finished, and played anew', true],
  ])('stay in a place that is %s here', async (_, finished) => {
    const place = placeWithText(finished);
    const t = await setUp('disc-textst', undefined, { defaults: place.settings, places: { '00000': place } });
    await t.start({ launch: { settings: { settings: place.settings, byLanguage: finished } }, start: { timeUs: finished ? 0 : place.timeUs } });
    await t.run(500);
    void t.playback.stop();
    await t.until(() => t.results.length > 0);
    const { textFiles, textOn, textScale } = place.settings;
    expect(t.saved.at(-1)!.settings).toMatchObject({ textFiles, textOn, textScale });
  });

  it('stay when the sheet had no answer about the disc’s places: they are asked for before the first save is sent', async () => {
    const place = placeWithText(false);
    const t = await setUp();
    t.served.places = { defaults: place.settings, places: { '00000': place } };
    const read = 'GET me/playback/f.lantern';
    t.served.held.add(read);
    await t.start();
    await t.run(12_000);
    const reads = () => t.asked.filter((a) => a.startsWith(`${read}?`));
    expect(reads()).toHaveLength(1);
    expect(t.saved).toEqual([]);
    expect(t.fh.kept.has('place-outbox')).toBe(true);
    t.served.held.clear();
    await t.until(() => t.saved.length > 0);
    const { textFiles, textOn, textScale } = place.settings;
    expect(t.saved[0]!.settings).toMatchObject({ textFiles, textOn, textScale });
    await t.run(12_000);
    expect(t.saved.length).toBeGreaterThan(1);
    expect(reads()).toHaveLength(1);
  });

  it('are left alone while the NAS does not say what they are: the place waits', async () => {
    const t = await setUp();
    t.served.other = (path) => (path.startsWith('me/playback/f.lantern?') ? new Response(null, { status: 503 }) : undefined);
    await t.start();
    await t.run(12_000);
    expect(t.saved).toEqual([]);
    expect(t.fh.kept.has('place-outbox')).toBe(true);
    t.served.other = () => undefined;
    void t.playback.stop();
    await t.until(() => t.saved.length > 0);
    expect(t.saved[0]!.settings).toMatchObject({ textFiles: [], textOn: false });
  });
});

describe('trouble on the way', () => {
  /** Takes the disc's stream files away, whose clips then cannot be read; `program`, when given, is title 1's. */
  const unreadable = (clips: readonly string[], program?: Parameters<typeof buildMovieObjects>[0][number]) => (files: Map<string, Uint8Array<ArrayBuffer>>) => {
    for (const clip of clips) files.delete(`BDMV/STREAM/${clip}.m2ts`);
    if (program) files.set('BDMV/MovieObject.bdmv', new Uint8Array(buildMovieObjects([{ cmds: [asm.playPl(imm(1)), asm.goto(0)] }, program])));
  };

  it('comes back with the reason when the clip cannot be read and the disc’s program ends after it', async () => {
    const t = await setUp('disc-textst', undefined, null, unreadable(['00000']));
    void t.open({ level: FULL });
    await t.until(() => t.results.length > 0);
    expect(t.results[0]!.message).toMatch(/00000/);
    expect(t.last()).toEqual({ ...under, error: t.results[0]!.message });
    expect(t.asked).toContain(VIEWING);
  });

  it('comes back when the NAS is lost while the clip opens', async () => {
    const t = await setUp('disc-textst', SHORT);
    const opening = t.open({ level: FULL });
    await t.until(() => t.last().screen === 'playing');
    t.served.lost = true;
    await opening;
    await t.until(() => t.results.length > 0, 120_000);
    expect(t.results[0]!.message).toBe(NAS_LOST_MESSAGE);
  });

  it('says it and stays when the program goes on to something that plays', async () => {
    const t = await setUp('disc-menu', undefined, null, unreadable([MENU_DISC_FEATURE], { cmds: [asm.playPl(imm(0)), asm.jumpObject(imm(0))] }));
    void t.open();
    await t.until(() => t.snapshot().currentPlaylistId === '00001' && t.snapshot().engineState === 'playing');
    expect(t.playing().message).toMatch(new RegExp(MENU_DISC_FEATURE));
    await t.run(15_000);
    expect(t.results).toEqual([]);
    expect(t.last().screen).toBe('playing');
  });

  it('comes back when the program keeps asking for what cannot be read', async () => {
    const t = await setUp('disc-menu', undefined, null, unreadable(['00001', '00002']));
    void t.open();
    await t.until(() => t.results.length > 0);
    expect(t.results[0]!.message).toMatch(/0000[12]/);
  });

  it('comes back when a title of a DVD cannot be read', async () => {
    const t = await setUp('disc-dvd', undefined, null, (files) => void files.delete('VIDEO_TS/VTS_01_1.VOB'));
    void t.open({ start: { playlistId: dvdTitleId(1) } });
    await t.until(() => t.results.length > 0);
    expect(t.results[0]!.message).toMatch(/T01/);
  });

  it('gives a disc’s Java longer to go on, and then comes back', async () => {
    const t = await setUp();
    await t.start();
    // the player stays out of the events below
    t.controller.pause();
    await t.run(100);
    const message = 'The disc data is damaged.';
    for (const e of [{ type: 'bdjActive', active: true }, { type: 'playlistCleared' }, { type: 'error', code: 'corrupt-disc', message, paths: [] }, { type: 'state', state: 'idle' }] satisfies EngineEvent[]) t.player.deps.emit(e);
    // nothing shown yet: Java may still be starting
    await t.run(JAVA_START_MS - 1000);
    expect(t.results).toEqual([]);
    expect(t.playing().message).toBe(message);
    await t.until(() => t.results.length > 0, 2000);
    expect(t.results).toEqual([{ message }]);
  });

  it('gives a disc’s Java its start-up time when the program hands over to it after an error', async () => {
    const t = await setUp();
    await t.start();
    // the player stays out of the events below
    t.controller.pause();
    await t.run(100);
    const message = 'The disc data is damaged.';
    for (const e of [{ type: 'error', code: 'corrupt-disc', message, paths: [] }, { type: 'state', state: 'idle' }] satisfies EngineEvent[]) t.player.deps.emit(e);
    await t.run(1000);
    t.player.deps.emit({ type: 'bdjActive', active: true });
    await t.run(20_000);
    expect(t.results).toEqual([]);
    // a menu came up and went: from here on Java is running
    t.player.deps.emit({ type: 'bdjMenu', visible: true });
    await t.run(1000);
    t.player.deps.emit({ type: 'bdjMenu', visible: false });
    await t.run(9000);
    expect(t.results).toEqual([]);
    await t.until(() => t.results.length > 0, 2000);
  });

  it('counts only the time the program could go on in', async () => {
    const t = await setUp();
    await t.start();
    for (const e of [{ type: 'error', code: 'corrupt-disc', message: 'x', paths: [] }, { type: 'state', state: 'idle' }] satisfies EngineEvent[]) t.player.deps.emit(e);
    await t.run(500);
    t.engine.hold();
    // the hold ends before a clock that ran through it would be due, 2 s after the error
    await t.run(1000);
    t.engine.release();
    await t.run(1000);
    expect(t.results).toEqual([]);
    await t.until(() => t.results.length > 0, 1000);
  });

  /** The first command of the DVD's first-play program becomes a jump to title 99, which the disc does not have. */
  const jumpToNoTitle = (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
    const ifo = files.get('VIDEO_TS/VIDEO_TS.IFO')!;
    const view = new DataView(ifo.buffer, ifo.byteOffset);
    const pgc = view.getUint32(0x84);
    const commands = pgc + view.getUint16(pgc + 0xe4);
    expect(view.getUint16(commands)).toBeGreaterThan(0);
    ifo.set([0x30, 0x02, 0, 0, 0, 99, 0, 0], commands + 8);
  };

  it('comes back when a DVD’s own program cannot go on', async () => {
    const t = await setUp('disc-dvd', undefined, null, jumpToNoTitle);
    void t.open({ start: null, level: FULL });
    await t.until(() => t.snapshot().notices.some((n) => n.code === 'dvd-menu'));
    await t.until(() => t.results.length > 0, 5000);
    expect(t.results).toEqual([{ message: MENU_MESSAGE }]);
    expect(t.last()).toEqual({ ...under, error: MENU_MESSAGE });
    expect(t.asked).toContain(VIEWING);
  });

  it('gives the error as the reason when a notice about the menu follows it', async () => {
    const t = await setUp();
    await t.start();
    t.controller.pause();
    await t.run(100);
    for (const e of [
      { type: 'error', code: 'corrupt-disc', message: 'The disc data is damaged.', paths: [] },
      { type: 'state', state: 'idle' },
      { type: 'notice', code: 'bdj-failed', message: 'Choose a playlist to play.' },
    ] satisfies EngineEvent[]) t.player.deps.emit(e);
    await t.until(() => t.results.length > 0, 5000);
    expect(t.results).toEqual([{ message: 'The disc data is damaged.' }]);
  });

  it('gives a missing file as the reason when that is why a DVD’s program stopped', async () => {
    const t = await setUp('disc-dvd', undefined, null, (files) => void files.delete('VIDEO_TS/VIDEO_TS.VOB'));
    void t.open({ start: null });
    await t.until(() => t.results.length > 0);
    expect(t.results[0]!.message).toMatch(/VOB files/);
  });

  it('comes back from an HD DVD, whose menu cannot run and whose titles nothing lists', async () => {
    const t = await setUp('disc-hddvd');
    void t.open({ start: null, level: FULL });
    await t.until(() => t.results.length > 0);
    expect(t.results).toEqual([{ message: MENU_MESSAGE }]);
    expect(t.asked).toContain(VIEWING);
  });

  it.each(['disc-vcd', 'disc-svcd'])('says that nothing could be played of %s, which has no menu at all and whose tracks nothing lists', async (disc) => {
    const t = await setUp(disc);
    void t.open({ start: null, level: FULL });
    await t.until(() => t.results.length > 0);
    expect(t.snapshot().notices).toEqual([]);
    expect(t.results).toEqual([{ message: NOTHING_MESSAGE }]);
    expect(t.asked).toContain(VIEWING);
  });

  it('never gives a notice that explains no stop as the reason, whichever came last', async () => {
    const passing = [
      'uo-masked', 'nas-waiting', 'element-failed', 'no-picture', 'bdj-tap-ignored', 'bdj-storage', 'bdj-verify', 'audio-disabled', 'decoder-recovered',
      'subtitle-file', 'subtitle-fonts', 'subtitle-memory', 'stereo-failed', 'stereo-slow', 'stereo-restart',
    ] as const satisfies readonly NoticeCode[];
    for (const code of passing) {
      const t = await setUp('disc-vcd');
      void t.open({ start: null });
      await t.until(() => t.snapshot().playlists.length > 0);
      t.player.deps.emit({ type: 'notice', code, message: `about ${code}` });
      if (code === 'nas-waiting') t.player.deps.emit({ type: 'noticeCleared', code });
      await t.until(() => t.results.length > 0);
      expect(t.results).toEqual([{ message: NOTHING_MESSAGE }]);
      restore();
    }
  });

  it('gives too little memory for the menus as the reason, though something else was said after it', async () => {
    const t = await setUp('disc-vcd');
    void t.open({ start: null });
    await t.until(() => t.snapshot().playlists.length > 0);
    t.player.deps.emit({ type: 'notice', code: 'menu-memory', message: 'The menus need more memory.' });
    t.player.deps.emit({ type: 'notice', code: 'uo-masked', message: 'The disc does not allow that.' });
    await t.until(() => t.results.length > 0);
    expect(t.results).toEqual([{ message: 'The menus need more memory.' }]);
  });

  it('gives the missing playlist as the reason when a disc with no menu has not the one asked for', async () => {
    const t = await setUp('disc-vcd');
    void t.open({ start: { playlistId: '99999' } });
    await t.until(() => t.results.length > 0);
    expect(EPISODE_MISSING).toBe("This episode isn't on this disc");
    expect(t.fh.shown).toContainEqual(expect.objectContaining({ screen: 'playing', message: `${EPISODE_MISSING}.` }));
    expect(t.results).toEqual([{ message: `${EPISODE_MISSING}.` }]);
  });

  it('comes back when Java cannot boot, or is not there at all', async () => {
    const java: JavaNatives = {
      mailSend: () => {}, mailTake: () => [], napUs: () => {}, newPlane: createGraphicsPlane,
      classLibrary: () => Promise.reject(new Error('rt-bdj.jar cannot be read')),
    };
    for (const [natives, code] of [[java, 'bdj-failed'], [null, 'bdj']] as const) {
      const t = await setUp('disc-bdj-menu', undefined, null, undefined, natives);
      void t.open({ start: null, level: FULL });
      await t.until(() => t.snapshot().notices.some((n) => n.code === code));
      await t.until(() => t.results.length > 0, 5000);
      expect(t.results).toEqual([{ message: MENU_MESSAGE }]);
      expect(t.asked).toContain(VIEWING);
      restore();
    }
  });

  it('comes back with the reason when the NAS is lost, keeping the place for when it is there again', async () => {
    const t = await setUp('disc-textst', SHORT);
    await t.start({ start: { timeUs: 4e6 }, level: FULL });
    await t.run(500);
    const at = t.snapshot().timeUs;
    t.served.lost = true;
    await t.until(() => t.results.length > 0, 120_000);
    expect(t.results[0]!.message).toBe(NAS_LOST_MESSAGE);
    expect(t.asked).toContain(VIEWING);
    expect(t.last()).toEqual({ ...under, error: t.results[0]!.message });
    const { place } = Object.values(JSON.parse(t.fh.kept.get('place-outbox')!) as Record<string, { place: { playlistId: string; timeUs: number } }>)[0]!;
    expect(place.playlistId).toBe('00000');
    expect(place.timeUs).toBeGreaterThanOrEqual(at - 200_000);
    // the next session with the NAS sends it
    t.served.lost = false;
    t.saved.length = 0;
    const session = t.nas.freshSession(t.served.token);
    await t.until(() => t.saved.length > 0);
    await session;
    await t.until(() => !t.fh.kept.has('place-outbox'));
  });

  it('plays on when its session runs out: the client signs in again', async () => {
    const t = await setUp('disc-textst', SHORT);
    await t.start();
    const refreshed = vi.spyOn(t.nas, 'freshSession');
    t.served.token = 'expired';
    const at = t.snapshot().timeUs;
    // the engine's own reads ask for it, by the token they were refused with
    await t.until(() => refreshed.mock.calls.length > 0, 60_000);
    await t.run(10_000);
    expect(t.snapshot().engineState).toBe('playing');
    expect(t.snapshot().timeUs).toBeGreaterThan(at + 9e6);
    expect(t.results).toEqual([]);
  });

  it('closes without a word when the device is unpaired', async () => {
    const t = await setUp();
    await t.start({ level: FULL });
    t.app.replaceAll({ state: () => ({ screen: 'pair', busy: false, error: null }), act: () => {} });
    await t.until(() => t.asked.includes(VIEWING));
    expect(t.results).toEqual([]);
    expect(t.last()).toEqual({ screen: 'pair', busy: false, error: null });
    expect(t.snapshot().currentPlaylistId).toBeNull();
  });

  it('never puts a token or a code in a state, the log or what it keeps', async () => {
    const t = await setUp();
    await t.start({ level: FULL });
    t.tap('select');
    t.app.act({ do: 'panel', tab: 'quality' });
    await t.until(() => t.playing().panel !== null);
    expect(t.playing().bar).not.toBeNull();
    for (let i = 0; i < 3; i++) t.app.act({ do: 'back' });
    await t.until(() => t.playing().ask !== null);
    t.app.act({ do: 'stop' });
    await t.until(() => t.results.length > 0);
    const said = JSON.stringify([t.fh.shown, t.fh.logged, t.fh.kept.get('place-outbox') ?? '']);
    expect(said).not.toMatch(/tok-/);
    expect(JSON.stringify(t.fh.shown)).not.toContain('nas.example');
  });
});

describe('a program that waits', () => {
  /** The wall clock the disc's navigation timer reads goes by the engine's time, as the harness steps it. */
  const engineWallClock = (t: Awaited<ReturnType<typeof setUp>>): void => {
    vi.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000 + t.engine.deps.nowMs());
  };
  /** The disc's program: First Play is `first`, and movie object 1 plays playlist 00000. */
  const program = (first: Uint8Array[]) => (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
    files.set('BDMV/MovieObject.bdmv', new Uint8Array(buildMovieObjects([{ cmds: first }, { cmds: [asm.playPl(imm(0))] }])));
  };
  /** The PGC at `pgc` of an IFO file holds its last picture for `seconds` once its cells ran out. */
  const stillAfter = (view: DataView, pgc: number, seconds: number): void => view.setUint8(pgc + 0xa2, seconds);
  /** The DVD's first-play program, at its first command. */
  const firstPlay = (files: Map<string, Uint8Array<ArrayBuffer>>): { view: DataView; ifo: Uint8Array; pgc: number; command: number } => {
    const ifo = files.get('VIDEO_TS/VIDEO_TS.IFO')!;
    const view = new DataView(ifo.buffer, ifo.byteOffset);
    const pgc = view.getUint32(0x84);
    const commands = pgc + view.getUint16(pgc + 0xe4);
    expect([view.getUint8(pgc + 3), view.getUint16(commands)]).toEqual([0, 1]); // no cells, one command before them
    return { view, ifo, pgc, command: commands + 8 };
  };

  it('waits for a navigation timer the program set before it ended, and plays what the timer starts', async () => {
    const t = await setUp('disc-textst', undefined, null, program([asm.setNvTimer(imm(1), imm(6))]));
    engineWallClock(t);
    void t.open({ start: null, level: FULL });
    await t.until(() => t.snapshot().programWaiting);
    await t.run(4500);
    expect(t.snapshot()).toMatchObject({ engineState: 'idle', currentPlaylistId: null, menuActive: false });
    expect(t.results).toEqual([]);
    expect(t.last().screen).toBe('playing');
    await t.until(() => t.snapshot().engineState === 'playing', 4000);
    expect(t.snapshot()).toMatchObject({ currentPlaylistId: '00000', programWaiting: false });
    await t.run(3000);
    expect(t.results).toEqual([]);
  });

  it('comes back when the timer has run out and its program plays nothing either', async () => {
    const t = await setUp('disc-textst', undefined, null, (files) => {
      files.set('BDMV/MovieObject.bdmv', new Uint8Array(buildMovieObjects([{ cmds: [asm.setNvTimer(imm(1), imm(4))] }, { cmds: [] }])));
    });
    engineWallClock(t);
    void t.open({ start: null, level: FULL });
    await t.until(() => t.snapshot().programWaiting);
    await t.run(3000);
    expect(t.results).toEqual([]);
    await t.until(() => t.results.length > 0, 6000);
    expect(t.results).toEqual([{ message: NOTHING_MESSAGE }]);
    expect(t.asked).toContain(VIEWING);
  });

  it('waits at a playlist’s end while a navigation timer runs, and goes on with what it starts', async () => {
    const t = await setUp('disc-textst', undefined, null, program([asm.setNvTimer(imm(1), imm(14)), asm.playPlPm(imm(0), imm(2))]));
    // the playlist's last mark is 10 s before its end: the timer has 4 s left then
    engineWallClock(t);
    void t.open({ start: null });
    await t.until(() => t.snapshot().engineState === 'ended');
    expect(t.snapshot()).toMatchObject({ programWaiting: true, menuActive: false });
    await t.run(2500);
    expect(t.results).toEqual([]);
    await t.until(() => t.snapshot().engineState === 'playing', 4000);
    expect(t.results).toEqual([]);
    expect(t.last().screen).toBe('playing');
  });

  it('waits through a still a DVD’s first-play program holds with nothing to play, and plays what follows', async () => {
    const t = await setUp('disc-dvd', undefined, null, (files) => {
      const { view, ifo, pgc, command } = firstPlay(files);
      ifo.fill(0, command, command + 8); // no jump: the program's cells, of which it has none, run out
      stillAfter(view, pgc, 5);
    });
    void t.open({ start: null, level: FULL });
    await t.until(() => t.snapshot().stillHeld);
    expect(t.snapshot()).toMatchObject({ programWaiting: true, engineState: 'idle', menuActive: false });
    await t.run(4000);
    expect(t.results).toEqual([]);
    expect(t.last().screen).toBe('playing');
    // after the first-play program a player goes to title 1
    await t.until(() => t.snapshot().engineState === 'playing', 4000);
    expect(t.snapshot()).toMatchObject({ currentPlaylistId: dvdTitleId(1), programWaiting: false });
    expect(t.results).toEqual([]);
  });

  it('waits through a still a DVD holds after a title’s last cell, and goes on to the menu that follows', async () => {
    const t = await setUp('disc-dvd', undefined, null, (files) => {
      const { ifo, command } = firstPlay(files);
      ifo.set([0x30, 0x02, 0, 0, 0, 2, 0, 0], command); // straight to title 2, the short one
      const vts = files.get('VIDEO_TS/VTS_02_0.IFO')!;
      const view = new DataView(vts.buffer, vts.byteOffset);
      const table = view.getUint32(0xcc) * 2048;
      stillAfter(view, table + view.getUint32(table + 12), 4);
    });
    void t.open({ start: null });
    await t.until(() => t.snapshot().engineState === 'ended');
    expect(t.snapshot()).toMatchObject({ stillHeld: true, programWaiting: true, menuActive: false });
    await t.run(3000);
    expect(t.results).toEqual([]);
    // the title's post command calls the menu
    await t.until(() => t.snapshot().menuActive, 4000);
    expect(t.results).toEqual([]);
    expect(t.last().screen).toBe('playing');
  });
});

describe('a level', () => {
  it('follows an audio stream the disc chose, saying so when it cannot', async () => {
    const t = await setUp();
    await t.start({ level: FULL });
    const levels = levelSessionOf(t.nas);
    vi.spyOn(levels, 'audioSwitch').mockImplementation((stream) => ({ level: 'h264-1080', audio: stream }));
    const switched = vi.spyOn(levels, 'switchTo').mockRejectedValue(new Error('The NAS answered 500.'));
    const real = t.controller.getSnapshot();
    vi.spyOn(t.controller, 'getSnapshot').mockImplementation(() => ({ ...real, levelAudioWanted: WANTED }));
    t.controller.setVolume(0.5);
    await t.until(() => t.playing().message !== null);
    expect(switched.mock.calls.map(([at]) => at)).toEqual([{ level: 'h264-1080', audio: 2 }]);
    expect(t.playing().message).toBe("Couldn't switch quality: The NAS answered 500.");
  });
});

describe('choosing in the panel', () => {
  type Player = Awaited<ReturnType<typeof setUp>>;
  const levelAsked = (level: LevelId, audio = 1): string => `GET discs/d1/manifest?level=${level}&audio=${audio}`;
  /** The versions asked for, without the formats every request names. */
  const manifests = (t: Player): string[] => t.asked.filter((a) => a.startsWith('GET discs/d1/manifest?')).map((a) => a.replace(/&formats=.*/, ''));
  const deleted = (t: Player): string[] => t.asked.filter((a) => a.startsWith('DELETE discs/d1/viewing'));
  const levelAt = (t: Player) => levelSessionOf(t.nas).get()?.at;
  const openPanel = async (t: Player, tab: PanelTab): Promise<void> => {
    if (!t.playing().bar) t.tap('select');
    t.app.act({ do: 'panel', tab });
    await t.until(() => t.playing().panel !== null);
  };
  const rows = (t: Player, tab: PanelTab) => t.playing().panel!.tabs.find((x) => x.tab === tab)!.groups.flatMap((g) => g.rows);
  const inUse = (t: Player, tab: PanelTab): string[] => rows(t, tab).filter((r) => r.shown).map((r) => r.key);
  /** Runs until the disc is at `level` with no switch under way. */
  const switchedTo = (t: Player, level: LevelId, audio = 1): Promise<void> =>
    t.until(() => levelAt(t)?.level === level && levelAt(t)?.audio === audio && t.snapshot().levelSwitch === 'idle');
  /** Has the app hold what plays, as after it was left. */
  const holdIt = (t: Player): void => {
    t.playback.setActive(false);
    t.playback.setActive(true);
  };

  /** Has the NAS answer a level as it really is: with the one sound stream that was asked for. */
  const oneSound = (t: Player): void => {
    const name = Object.keys(t.manifest.inline).find((path) => path.toUpperCase() === 'BDMV/PLAYLIST/00000.MPLS')!;
    t.served.level = (path) => {
      const audio = Number(new URLSearchParams(path.split('?')[1]).get('audio'));
      const bytes = rewriteMpls(new Uint8Array(Buffer.from(t.manifest.inline[name]!, 'base64')), { audioStreamNumber: audio }, { newCoding: 0x1b, newFormat: 6, newRate: 1 });
      return Response.json({
        ...t.manifest,
        files: t.manifest.files.map((f) => (f.path.toUpperCase() === name.toUpperCase() ? { ...f, size: bytes.length } : f)),
        inline: { ...t.manifest.inline, [name]: Buffer.from(bytes).toString('base64') },
      });
    };
  };
  /** Picks a quality and runs until the player has let go of the playlist for it, where it stays until `served.held` is cleared. */
  const midSwitch = async (t: Player, level: LevelId): Promise<void> => {
    for (const f of t.manifest.files) if (/\.m2ts$/i.test(f.path)) t.served.held.add(`GET discs/d1/files/${f.path.toUpperCase()}`);
    t.app.act({ do: 'level', level });
    await t.until(() => t.snapshot().levelSwitch === 'switching' && t.snapshot().currentPlaylistId === null);
  };

  it('changes the sound and keeps the panel, saying nothing', async () => {
    const t = await setUp('disc-levels');
    await t.start();
    await openPanel(t, 'sound');
    expect(inUse(t, 'sound')).toEqual(['sound:1']);
    t.app.act({ do: 'sound', track: 2 });
    await t.until(() => inUse(t, 'sound')[0] === 'sound:2');
    await t.run(500);
    expect(t.snapshot().selectedAudio).toBe(2);
    expect(inUse(t, 'sound')).toEqual(['sound:2']);
    expect(t.playing().panel).toMatchObject({ tab: 'sound' });
    expect(t.fh.shown.some((s) => s.screen === 'playing' && s.message !== null)).toBe(false);
  });

  it('changes the sound under a hold, which becomes a pause of the disc', async () => {
    const t = await setUp('disc-levels');
    await t.start();
    holdIt(t);
    await openPanel(t, 'sound');
    t.app.act({ do: 'sound', track: 2 });
    await t.until(() => !t.engine.held && t.snapshot().engineState === 'paused');
    await t.run(500);
    expect(t.snapshot()).toMatchObject({ selectedAudio: 2, engineState: 'paused' });
  });

  it('turns the subtitles off and on', async () => {
    const t = await setUp('disc-subs');
    await t.start({ start: null });
    await openPanel(t, 'subtitles');
    expect(inUse(t, 'subtitles')).toEqual(['subtitle:1']);
    t.app.act({ do: 'subtitle', track: null });
    await t.run(200);
    expect(t.snapshot().subtitles!.selected).toBe('off');
    expect(inUse(t, 'subtitles')).toEqual(['subtitle:off']);
    t.app.act({ do: 'subtitle', track: 2 });
    await t.run(200);
    expect(t.snapshot().subtitles!.selected).toEqual({ pg: 2 });
    expect(inUse(t, 'subtitles')).toEqual(['subtitle:2']);
    expect(t.playing()).toMatchObject({ message: null, panel: { tab: 'subtitles' } });
  });

  it('takes subtitles that were turned off away under a hold too', async () => {
    const t = await setUp('disc-subs');
    await t.start({ start: null });
    await t.until(() => t.snapshot().timeUs > 1.5e6);
    holdIt(t);
    await openPanel(t, 'subtitles');
    const drawn = t.fake.overlays.length;
    t.app.act({ do: 'subtitle', track: null });
    await t.run(200);
    expect(t.engine.held).toBe(true);
    expect(t.fake.overlays.slice(drawn)).toContain(0);
  });

  it('does not change what the disc forbids', async () => {
    // the disc's own program plays the playlist that masks it, with subtitles on
    const t = await setUp('disc-subs', undefined, null, (files) => {
      const firstPlay = { cmds: [asm.setStream(imm(0xc001), imm(0)), asm.playPl(imm(1))] };
      files.set('BDMV/MovieObject.bdmv', new Uint8Array(buildMovieObjects([firstPlay, { cmds: [] }, { cmds: [] }, { cmds: [] }])));
    });
    await t.start({ start: null });
    expect(t.snapshot()).toMatchObject({ currentPlaylistId: '00001', uoMask: ['pgChange'], subtitles: { selected: { pg: 1 } } });
    await openPanel(t, 'subtitles');
    expect(rows(t, 'subtitles').find((r) => r.key === 'subtitle:2')).toMatchObject({ available: false, detail: "The disc doesn't allow this here" });
    t.app.act({ do: 'subtitle', track: 2 });
    await t.run(200);
    expect(t.snapshot().subtitles!.selected).toEqual({ pg: 1 });
    expect(t.playing().message).toBe("The disc doesn't allow this here.");
  });

  it('does nothing for a row that is gone, cannot be had or is in use, nor with the panel closed', async () => {
    const t = await setUp('disc-levels');
    t.sheet.levelList = [ORIGINAL, FULL, { ...SMALL, available: false, reason: 'busy' }];
    await t.start();
    const commands = (['selectAudio', 'selectSubtitle', 'setLevel'] as const).map((name) => vi.spyOn(t.controller, name));
    t.app.act({ do: 'sound', track: 2 });
    t.app.act({ do: 'level', level: 'h264-1080' });
    await openPanel(t, 'quality');
    t.app.act({ do: 'sound', track: 7 });
    t.app.act({ do: 'sound', track: 1 });
    t.app.act({ do: 'subtitle', track: 9 });
    t.app.act({ do: 'subtitle', track: null });
    t.app.act({ do: 'level', level: 'hevc-1080' });
    t.app.act({ do: 'level', level: 'phone-720' });
    t.app.act({ do: 'level', level: 'original' });
    await t.run(500);
    for (const command of commands) expect(command).not.toHaveBeenCalled();
    expect(manifests(t)).toEqual([]);
  });

  it('changes the quality in place', async () => {
    for (const paused of [false, true]) {
      const t = await setUp('disc-levels');
      t.sheet.levelList = [ORIGINAL, FULL, SMALL];
      await t.start({ start: { timeUs: 3e6 }, level: FULL });
      if (paused) {
        t.tap('playPause');
        await t.until(() => t.playing().paused);
      }
      await openPanel(t, 'quality');
      const { title } = t.playing().bar!;
      const at = t.snapshot().timeUs;
      const before = t.fh.shown.length;
      t.app.act({ do: 'level', level: 'phone-720' });
      await t.until(() => t.snapshot().levelSwitch === 'switching');
      expect(t.playing().busy).toBe('Switching quality…');
      await switchedTo(t, 'phone-720');
      await t.until(() => t.playing().busy === null && t.snapshot().engineState === (paused ? 'paused' : 'playing'));
      expect(Math.abs(t.snapshot().timeUs - at)).toBeLessThan(1e6);
      expect(t.playing()).toMatchObject({ paused, message: null, bar: { title }, panel: { tab: 'quality' } });
      expect(inUse(t, 'quality')).toEqual(['level:phone-720']);
      // the player empties what it knows of the playlist meanwhile, and nothing of that is seen
      for (const s of t.fh.shown.slice(before) as Playing[]) {
        expect(s).toMatchObject({ paused, bar: { title, time: '0:03', length: '0:10', chapter: { name: 'Chapter 1' }, mayHide: false } });
        expect(s.panel!.tabs.map((tab) => tab.groups.length)).toEqual([1, 1, 1, 1]);
      }
      await t.run(300);
      expect(t.snapshot().engineState).toBe(paused ? 'paused' : 'playing');
      expect(deleted(t)).toEqual([VIEWING]);
      restore();
    }
  });

  it('goes on where it was after skips pressed while the quality changes', async () => {
    const t = await setUp('disc-levels');
    await t.start({ start: { timeUs: 3e6 } });
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'h264-1080' });
    t.app.act({ do: 'back' });
    await t.until(() => t.snapshot().levelSwitch === 'switching' && t.snapshot().currentPlaylistId === null);
    const seeks = vi.spyOn(t.controller, 'seek');
    t.tap('left');
    t.tap('right');
    await switchedTo(t, 'h264-1080');
    await t.until(() => t.snapshot().engineState === 'playing');
    expect(Math.abs(t.snapshot().timeUs - 3e6)).toBeLessThan(1e6);
    await t.run(1000);
    expect(t.snapshot().timeUs).toBeGreaterThan(3.5e6);
    expect(seeks).not.toHaveBeenCalled();
    expect(t.playing().message).toBeNull();
    // the film has a place again
    t.tap('left');
    await t.until(() => seeks.mock.calls.length > 0);
  });

  it('gives no viewing back when it was the original that played, which holds none', async () => {
    const t = await setUp('disc-levels');
    await t.start();
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'h264-1080' });
    await switchedTo(t, 'h264-1080');
    await t.run(300);
    expect(manifests(t)).toEqual([levelAsked('h264-1080')]);
    expect(deleted(t)).toEqual([]);
    expect(inUse(t, 'quality')).toEqual(['level:h264-1080']);
  });

  it('asks for one quality after the other', async () => {
    const t = await setUp('disc-levels');
    t.sheet.levelList = [ORIGINAL, FULL, SMALL];
    await t.start();
    await openPanel(t, 'quality');
    t.served.held.add('GET discs/d1/manifest');
    // pressed twice, it is asked for once
    for (const level of ['h264-1080', 'h264-1080', 'phone-720'] as const) t.app.act({ do: 'level', level });
    await t.until(() => manifests(t).length > 0);
    // the NAS has not answered, and it is said already
    expect(t.playing().busy).toBe('Switching quality…');
    await t.run(300);
    expect(manifests(t)).toEqual([levelAsked('h264-1080')]);
    t.served.held.clear();
    await switchedTo(t, 'phone-720');
    await t.run(300);
    expect(manifests(t)).toEqual([levelAsked('h264-1080'), levelAsked('phone-720')]);
    expect(deleted(t)).toEqual([VIEWING]);
  });

  it('keeps what a pick still on its way asked for', async () => {
    const t = await setUp('disc-levels');
    t.sheet.levelList = [ORIGINAL, FULL, SMALL];
    await t.start();
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'h264-1080' });
    t.app.act({ do: 'sound', track: 2 });
    t.app.act({ do: 'level', level: 'phone-720' });
    await switchedTo(t, 'phone-720', 2);
    expect(manifests(t)).toEqual([levelAsked('h264-1080'), levelAsked('h264-1080', 2), levelAsked('phone-720', 2)]);
  });

  it('keeps the sound chosen at a level through Original and on to another level', async () => {
    for (const later of [false, true]) {
      const t = await setUp('disc-levels');
      t.sheet.levelList = [ORIGINAL, FULL, SMALL];
      oneSound(t);
      await t.start({ level: FULL });
      await openPanel(t, 'quality');
      const pickSound = async (): Promise<void> => t.app.act({ do: 'sound', track: 2 });
      if (!later) {
        await pickSound();
        await switchedTo(t, 'h264-1080', 2);
        // the level's one stream is its first, whichever of the original's it is
        await t.until(() => t.snapshot().selectedAudio === 1 && t.playing().busy === null);
      }
      t.app.act({ do: 'level', level: 'original' });
      if (later) await pickSound();
      t.app.act({ do: 'level', level: 'phone-720' });
      await switchedTo(t, 'phone-720', 2);
      expect(manifests(t).at(-1)).toBe(levelAsked('phone-720', 2));
      expect(manifests(t)).not.toContain(levelAsked('phone-720'));
      await t.until(() => t.playing().busy === null);
      expect(inUse(t, 'sound')).toEqual(['sound:2']);
      restore();
    }
  });

  it('takes a pick of a quality or a sound back before the NAS has answered', async () => {
    for (const from of [ORIGINAL, FULL]) {
      const t = await setUp('disc-levels');
      t.sheet.levelList = [ORIGINAL, FULL, SMALL];
      oneSound(t);
      await t.start({ level: from });
      await openPanel(t, 'quality');
      t.served.held.add('GET discs/d1/manifest');
      t.app.act({ do: 'level', level: 'phone-720' });
      await t.run(100);
      t.app.act({ do: 'sound', track: 2 });
      t.app.act({ do: 'sound', track: 1 });
      t.app.act({ do: 'level', level: from.level });
      t.served.held.clear();
      await t.until(() => t.playing().busy === null);
      await t.run(300);
      expect(levelAt(t)).toEqual({ level: from.level, audio: 1 });
      expect(inUse(t, 'quality')).toEqual([`level:${from.level}`]);
      expect(inUse(t, 'sound')).toEqual(['sound:1']);
      restore();
    }
  });

  it('changes the sound of the original when the quality it was picked with is refused', async () => {
    const t = await setUp('disc-levels');
    t.served.level = () => Response.json({ error: 'busy', message: 'The NAS is busy.' }, { status: 503 });
    await t.start();
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'h264-1080' });
    t.app.act({ do: 'sound', track: 2 });
    // with the panel closed a change of the sound is said, but not in place of the refusal
    t.app.act({ do: 'back' });
    await t.until(() => t.snapshot().selectedAudio === 2);
    await t.run(500);
    expect(t.snapshot()).toMatchObject({ selectedAudio: 2, engineState: 'playing' });
    expect(t.playing()).toMatchObject({ busy: null, message: 'The NAS is busy.' });
    expect(manifests(t)).toEqual([levelAsked('h264-1080'), levelAsked('h264-1080', 2)]);
    await openPanel(t, 'sound');
    expect(inUse(t, 'sound')).toEqual(['sound:2']);
  });

  it('leaves the sound alone when a quality is refused and none was picked with it', async () => {
    const t = await setUp('disc-levels');
    t.served.level = () => new Response(null, { status: 500 });
    await t.start();
    await openPanel(t, 'quality');
    const select = vi.spyOn(t.controller, 'selectAudio');
    t.app.act({ do: 'level', level: 'h264-1080' });
    await t.until(() => t.playing().message !== null && t.playing().busy === null);
    expect(select).not.toHaveBeenCalled();
  });

  it('keeps the subtitles that were chosen through a change of the quality', async () => {
    for (const track of [2, null]) {
      const t = await setUp('disc-levels');
      oneSound(t);
      await t.start();
      await openPanel(t, 'subtitles');
      // on first, so that Off is a pick too
      for (const pick of track === null ? [1, null] : [track]) {
        t.app.act({ do: 'subtitle', track: pick });
        await t.run(200);
      }
      const key = `subtitle:${track ?? 'off'}`;
      expect(inUse(t, 'subtitles')).toEqual([key]);
      t.app.act({ do: 'level', level: 'h264-1080' });
      await switchedTo(t, 'h264-1080');
      await t.run(500);
      expect(t.snapshot().subtitles!.selected).toEqual(track === null ? 'off' : { pg: track });
      expect(inUse(t, 'subtitles')).toEqual([key]);
      restore();
    }
  });

  it('goes by the subtitles last picked while the quality changes', async () => {
    for (const picks of [[null], [null, 1], [2], [2, null, 1]]) {
      const t = await setUp('disc-levels');
      await t.start();
      await openPanel(t, 'subtitles');
      t.app.act({ do: 'subtitle', track: 1 });
      await t.run(200);
      await midSwitch(t, 'h264-1080');
      for (const track of picks) {
        t.app.act({ do: 'subtitle', track });
        await t.run(32);
        expect(inUse(t, 'subtitles')).toEqual([`subtitle:${track ?? 'off'}`]);
      }
      expect(t.snapshot().levelSwitch).toBe('switching');
      t.served.held.clear();
      await switchedTo(t, 'h264-1080');
      await t.run(500);
      const last = picks.at(-1) ?? null;
      expect(t.snapshot().subtitles!.selected).toEqual(last === null ? 'off' : { pg: last });
      expect(inUse(t, 'subtitles')).toEqual([`subtitle:${last ?? 'off'}`]);
      restore();
    }
  });

  it('plays or pauses what the viewer sees once the quality has changed', async () => {
    for (const { paused, presses } of [{ paused: true, presses: 1 }, { paused: false, presses: 1 }, { paused: true, presses: 2 }, { paused: false, presses: 2 }]) {
      const t = await setUp('disc-levels');
      await t.start({ start: { timeUs: 3e6 } });
      if (paused) {
        t.tap('playPause');
        await t.until(() => t.playing().paused);
      }
      await openPanel(t, 'quality');
      await midSwitch(t, 'h264-1080');
      let seen = paused;
      for (let i = 0; i < presses; i++) {
        t.tap('playPause');
        seen = !seen;
        await t.run(32);
        expect(t.playing().paused).toBe(seen);
      }
      const after = t.fh.shown.length;
      expect(t.snapshot().levelSwitch).toBe('switching');
      t.served.held.clear();
      await switchedTo(t, 'h264-1080');
      await t.until(() => t.playing().busy === null && t.snapshot().engineState === (seen ? 'paused' : 'playing'));
      const at = t.snapshot().timeUs;
      await t.run(1000);
      expect(t.snapshot().engineState).toBe(seen ? 'paused' : 'playing');
      if (seen) expect(t.snapshot().timeUs).toBe(at);
      else expect(t.snapshot().timeUs).toBeGreaterThan(at + 500_000);
      expect(t.engine.held).toBe(false);
      // it never looks otherwise on the way
      expect((t.fh.shown.slice(after) as Playing[]).every((s) => s.paused === seen)).toBe(true);
      restore();
    }
  });

  it('goes on as before a scan that was running when the quality changed', async () => {
    for (const { paused, late } of [{ paused: false, late: false }, { paused: true, late: false }, { paused: false, late: true }, { paused: true, late: true }]) {
      const t = await setUp('disc-levels');
      await t.start({ start: { timeUs: 3e6 } });
      if (paused) {
        t.tap('playPause');
        await t.until(() => t.playing().paused);
      }
      await openPanel(t, 'quality');
      t.served.held.add('GET discs/d1/manifest');
      t.app.act({ do: 'level', level: 'h264-1080' });
      t.app.act({ do: 'back' });
      await t.run(100);
      t.press('right', 'down');
      t.press('right', 'held');
      await t.until(() => t.snapshot().scanRate !== 0);
      const at = t.fh.shown.length;
      t.served.held.clear();
      if (!late) {
        await t.until(() => t.snapshot().levelSwitch === 'switching');
        t.press('right', 'up');
      }
      await switchedTo(t, 'h264-1080');
      if (late) await t.run(200);
      t.press('right', 'up');
      await t.run(1500);
      expect(t.snapshot()).toMatchObject({ engineState: paused ? 'paused' : 'playing', scanRate: 0 });
      expect(t.playing()).toMatchObject({ paused, busy: null, bar: { scan: null } });
      expect((t.fh.shown.slice(at) as Playing[]).every((s) => s.bar?.scan != null || s.paused === paused)).toBe(true);
      restore();
    }
  });

  it('leaves a paused film paused when Left or Right is held while the quality changes', async () => {
    const t = await setUp('disc-levels');
    await t.start({ start: { timeUs: 3e6 } });
    t.tap('playPause');
    await t.until(() => t.playing().paused);
    await openPanel(t, 'quality');
    await midSwitch(t, 'h264-1080');
    t.app.act({ do: 'back' });
    const at = t.fh.shown.length;
    for (const key of ['left', 'right'] as const) {
      t.press(key, 'down');
      t.press(key, 'held');
      await t.run(32);
      t.press(key, 'up');
    }
    expect(t.snapshot().levelSwitch).toBe('switching');
    t.served.held.clear();
    await switchedTo(t, 'h264-1080');
    await t.run(1000);
    expect(t.snapshot()).toMatchObject({ engineState: 'paused', scanRate: 0 });
    expect(Math.abs(t.snapshot().timeUs - 3e6)).toBeLessThan(1e6);
    expect((t.fh.shown.slice(at) as Playing[]).every((s) => s.paused)).toBe(true);
  });

  it('follows the disc’s sound at the quality a pick is changing to', async () => {
    const t = await setUp('disc-levels');
    t.sheet.levelList = [ORIGINAL, FULL, SMALL];
    await t.start({ level: FULL });
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'phone-720' });
    t.player.deps.emit({ type: 'levelAudioWanted', stream: 2 });
    await switchedTo(t, 'phone-720', 2);
    expect(manifests(t)).toEqual([levelAsked('h264-1080'), levelAsked('phone-720'), levelAsked('phone-720', 2)]);
  });

  it('switches the level for another sound at a level', async () => {
    const t = await setUp('disc-levels');
    await t.start({ level: FULL });
    await openPanel(t, 'sound');
    const select = vi.spyOn(t.controller, 'selectAudio');
    t.app.act({ do: 'sound', track: 2 });
    await switchedTo(t, 'h264-1080', 2);
    await t.run(300);
    expect(select).not.toHaveBeenCalled();
    expect(manifests(t).at(-1)).toBe(levelAsked('h264-1080', 2));
    expect(inUse(t, 'sound')).toEqual(['sound:2']);
    expect(inUse(t, 'quality')).toEqual(['level:h264-1080']);
    expect(deleted(t)).toEqual([VIEWING]);
  });

  it('leaves the quality alone when the NAS is busy, and says so', async () => {
    const t = await setUp('disc-levels');
    t.served.level = () => Response.json({ error: 'busy', message: 'The NAS is busy.' }, { status: 503 });
    await t.start();
    await openPanel(t, 'quality');
    // refused again in the same words, it is said again
    for (const time of ['first', 'second']) {
      t.app.act({ do: 'level', level: 'h264-1080' });
      await t.until(() => t.playing().message === 'The NAS is busy.');
      await t.until(() => t.playing().busy === null, 200);
      expect(t.playing().message, time).toBe('The NAS is busy.');
      expect(inUse(t, 'quality'), time).toEqual(['level:original']);
      expect(t.snapshot(), time).toMatchObject({ engineState: 'playing', levelSwitch: 'idle' });
      if (time === 'first') await t.until(() => t.playing().message === null, 10_000);
    }
    expect(deleted(t)).toEqual([]);
  });

  it('says when a quality could not be had, and goes on playing', async () => {
    const t = await setUp('disc-levels');
    t.served.level = () => new Response(null, { status: 500 });
    await t.start();
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'h264-1080' });
    await t.until(() => t.playing().message !== null);
    expect(t.playing().message).toMatch(/^Couldn't switch quality: ./);
    expect(t.playing().busy).toBeNull();
    const at = t.snapshot().timeUs;
    await t.run(1000);
    expect(t.snapshot().timeUs).toBeGreaterThan(at + 500_000);
    expect(inUse(t, 'quality')).toEqual(['level:original']);
    // the same pick again is a new one
    t.served.level = () => undefined;
    t.app.act({ do: 'level', level: 'h264-1080' });
    await switchedTo(t, 'h264-1080');
  });

  it('comes back with the reason when the switch closes the disc', async () => {
    const t = await setUp('disc-levels');
    t.sheet.levelList = [ORIGINAL, FULL, SMALL];
    t.served.level = (path) => (path.includes('phone-720') ? Response.json({ ...t.manifest, files: [], inline: {} }) : undefined);
    await t.start({ level: FULL });
    await openPanel(t, 'quality');
    t.app.act({ do: 'level', level: 'phone-720' });
    await t.until(() => t.results.length > 0);
    await t.run(300);
    expect(t.results).toEqual([{ message: t.snapshot().error?.message ?? expect.stringMatching(/./) }]);
    expect(t.last()).toEqual({ ...under, error: t.results[0]!.message });
    // the viewing it had and the one it was granted both go back, once each
    expect(deleted(t).sort()).toEqual([VIEWING, 'DELETE discs/d1/viewing?level=phone-720&audio=1']);
  });

  it('cannot choose Original without a decoder for it', async () => {
    const t = await setUp('disc-levels');
    t.sheet.wasmCoding = 'mpeg2';
    await t.start({ level: FULL });
    await openPanel(t, 'quality');
    expect(rows(t, 'quality')[0]).toMatchObject({ key: 'level:original', available: false, detail: 'Not playable on Apple TV yet' });
    const set = vi.spyOn(t.controller, 'setLevel');
    t.app.act({ do: 'level', level: 'original' });
    await t.run(500);
    expect(set).not.toHaveBeenCalled();
    expect(levelAt(t)).toEqual({ level: 'h264-1080', audio: 1 });
  });
});

describe('a slow start', () => {
  it('says what it waits for until the first picture is there', async () => {
    const t = await setUp();
    t.served.held.add('GET discs/d1/files/BDMV/STREAM/00000.M2TS');
    void t.open();
    await t.until(() => t.last().screen === 'playing');
    await t.run(BUSY_MS + 1000);
    expect(t.playing()).toMatchObject({ paused: false, busy: OPENING_TEXT, message: null });
    t.served.held.clear();
    await t.until(() => t.snapshot().engineState === 'playing');
    expect(t.playing().busy).toBeNull();
  });

  it('says that it is loading while the player waits for the disc, and nothing between two playlists', async () => {
    const t = await setUp();
    await t.start();
    // the player stays out of the events below
    t.controller.pause();
    await t.run(100);
    const emit = (e: EngineEvent): void => t.player.deps.emit(e);
    emit({ type: 'state', state: 'buffering' });
    await t.run(BUSY_MS - 100);
    expect(t.playing().busy).toBeNull();
    emit({ type: 'state', state: 'playing' });
    await t.run(200);
    emit({ type: 'state', state: 'buffering' });
    await t.run(BUSY_MS - 100);
    expect(t.playing().busy).toBeNull();
    await t.run(200);
    expect(t.playing().busy).toBe(LOADING_TEXT);
    emit({ type: 'state', state: 'loading' });
    await t.run(16);
    expect(t.playing().busy).toBe(OPENING_TEXT);
    emit({ type: 'state', state: 'playing' });
    await t.run(16);
    expect(t.playing().busy).toBeNull();
    await t.run(1000);
    expect(t.playing().busy).toBeNull();
  });

  it('says that it is loading while a disc’s Java shows nothing, not under its menu or in a pause', async () => {
    const t = await setUp();
    await t.start();
    t.controller.pause();
    await t.run(100);
    const emit = (e: EngineEvent): void => t.player.deps.emit(e);
    for (const e of [{ type: 'bdjActive', active: true }, { type: 'playlistCleared' }, { type: 'state', state: 'idle' }] satisfies EngineEvent[]) emit(e);
    await t.run(BUSY_MS + 100);
    expect(t.playing().busy).toBe(LOADING_TEXT);
    emit({ type: 'bdjMenu', visible: true });
    await t.run(16);
    expect(t.playing().busy).toBeNull();
    emit({ type: 'bdjMenu', visible: false });
    await t.run(BUSY_MS + 100);
    expect(t.playing().busy).toBe(LOADING_TEXT);
    t.playback.setActive(false);
    await t.run(16);
    expect(t.playing()).toMatchObject({ paused: true, busy: null });
  });
});

describe('what is said over the picture', () => {
  it('says a notice for a while', async () => {
    const t = await setUp();
    await t.start();
    t.controller.showNotice('level', 'The quality stays as it is.');
    await t.until(() => t.playing().message === 'The quality stays as it is.');
    await t.until(() => t.playing().message === null, 10_000);
    expect(t.snapshot().engineState).toBe('playing');
  });
});
