// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planeHash } from '@seikou/bdj/graphics-plane';
import type { PlayerController } from '@seikou/engine/controller/player-controller';
import { fakeNas } from '../../tests/helpers/fake-nas';
import { fixtureDiscFiles } from '../../tests/helpers/fixture-disc';
import { createNativeEngine, makeController } from './engine-host';
import { fakeNatives, type FakeNatives } from './fake-natives';
import { javaInProcess } from './java-harness';

const nextTurn = globalThis.setImmediate;
/** Java's layer on the app's screen. */
const JAVA = 2;

/** What libbluray draws on this disc once each step of its key script has settled (tests/bdj/golden). */
const golden = readFileSync(new URL('../../tests/bdj/golden/disc-bdj-menu.arrows.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter((line) => line.includes('"script":"step"'))
  .map((line) => (JSON.parse(line) as { hash?: string }).hash);
const [PLAY_FOCUSED, , CHAPTERS_FOCUSED] = golden;

/** The still BackgroundXlet shows (tests/bdj/xlets/src/bdjweb/background). */
const STILL = new Uint8Array(readFileSync(new URL('../../tests/bdj/xlets/src/bdjweb/background/bg.png', import.meta.url)));

/** The app playing on `fake`, and what runs its frames, the engine and Java until `done`. */
function playing(fake: FakeNatives, java: ReturnType<typeof javaInProcess>, nas: ReturnType<typeof fakeNas>, about: () => object = () => ({})): {
  readonly controller: PlayerController;
  readonly until: (done: () => boolean, what: string) => Promise<void>;
} {
  const engine = createNativeEngine(fake.natives);
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => engine.timers.set(fn, ms));
  vi.stubGlobal('clearTimeout', (id: number) => engine.timers.clear(id));
  const controller = makeController(engine, engine.audio, 'constrained');
  let at = performance.now();
  const until = async (done: () => boolean, what: string): Promise<void> => {
    const end = at + 60_000;
    while (!done()) {
      const s = controller.getSnapshot();
      if (at > end) throw new Error(`${what} never came: ${JSON.stringify({ state: s.engineState, error: s.error, notices: s.notices, ...about(), log: fake.logged })}`);
      const next = performance.now();
      fake.advance(next - at);
      at = next;
      java.turn(nas.fetch);
      engine.idle();
      engine.frame();
      await new Promise<void>((resolve) => nextTurn(resolve));
    }
  };
  return { controller, until };
}

describe('a disc with Java menus', () => {
  let close = (): void => {};
  // Java shares plain memory with the engine where it has no thread of its own
  beforeEach(() => void vi.stubGlobal('SharedArrayBuffer', ArrayBuffer));
  afterEach(() => {
    close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('draws its menu on the app’s layer, and moves its focus with the remote', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc-bdj-menu'));
    const java = javaInProcess();
    close = java.close;
    const fake = fakeNatives(nas.fetch, java.natives);
    /** The plane each time the app was given part of it to draw. */
    const drawn: string[] = [];
    vi.spyOn(fake.natives, 'overlayArgb').mockImplementation((which, plane) => {
      expect(which).toBe(JAVA);
      expect(plane).toBe(java.planes.at(-1));
      drawn.push(planeHash(plane));
    });
    const { controller, until } = playing(fake, java, nas, () => ({ drawn }));

    controller.openRemote(nas.spec);
    await until(() => drawn.at(-1) === PLAY_FOCUSED, 'the menu');
    expect(controller.getSnapshot()).toMatchObject({ bdjActive: true, bdjMenuVisible: true, error: null });
    controller.menuKey('down');
    await until(() => drawn.at(-1) === CHAPTERS_FOCUSED, 'the next button');
    controller.menuKey('up');
    await until(() => drawn.at(-1) === PLAY_FOCUSED, 'the first button again');
    controller.menuKey('ok');
    await until(() => controller.getSnapshot().currentPlaylistId === '00000' && !controller.getSnapshot().bdjMenuVisible, 'what Play plays');
    // libbluray's Java logs errors of its own on every disc; the app's side has none
    expect(fake.logged.filter((line) => !line.startsWith('BD-J: '))).toEqual(['sound decoders: audio.wasm (cores)', 'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms', 'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms']);
  }, 180_000);

  it('asks nothing for stills or the video’s place where Java plays a film and sets neither', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc-bdj'));
    const java = javaInProcess();
    close = java.close;
    const fake = fakeNatives(nas.fetch, java.natives);
    const { controller, until } = playing(fake, java, nas);
    controller.openRemote(nas.spec);
    await until(() => controller.getSnapshot().bdjActive && fake.deinterlace.decoded.length > 10, 'the film Java plays');
    expect(fake.calls.filter((c) => /^(still|video|vtClear)/.test(c))).toEqual([]);
    expect(fake.stills.files).toEqual([]);
  }, 180_000);

  it('shows the still Java puts behind its film, and takes it away with the disc', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc-bdj-background'));
    const java = javaInProcess();
    close = java.close;
    const fake = fakeNatives(nas.fetch, java.natives);
    const { controller, until } = playing(fake, java, nas);
    controller.openRemote(nas.spec);
    await until(() => fake.stills.shown !== null, 'the still');
    expect(fake.stills.files).toEqual([STILL]);
    expect(fake.stills.shown).toEqual({ id: 1, x: 0, y: 0, width: 0.5, height: 1 });
    expect([...fake.stills.kept]).toEqual([[1, { width: 64, height: 36 }]]);
    await until(() => controller.getSnapshot().currentPlaylistId === '00000' && fake.deinterlace.decoded.length > 3, 'the film over it');
    expect(fake.stills.shown).not.toBeNull();
    expect(fake.calls).not.toContain('vtClear');
    fake.calls.length = 0;
    controller.closeDisc();
    await until(() => fake.stills.kept.size === 0 && fake.calls.includes('hide 0'), 'the close');
    expect(fake.calls.filter((c) => /^(still|video)/.test(c))).toEqual(['stillHide', 'stillFree 1']);
    expect(fake.stills.shown).toBeNull();
    expect(fake.stills.kept.size).toBe(0);
    expect(fake.logged.filter((line) => !line.startsWith('BD-J: '))).toEqual(['sound decoders: audio.wasm (cores)', 'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms', 'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms']);
  }, 180_000);

  it('says in the log that the app refused a still', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc-bdj-background'));
    const java = javaInProcess();
    close = java.close;
    const fake = fakeNatives(nas.fetch, java.natives);
    fake.stills.sizeOf = () => null;
    const { controller, until } = playing(fake, java, nas);
    controller.openRemote(nas.spec);
    await until(() => controller.getSnapshot().currentPlaylistId === '00000' && fake.deinterlace.decoded.length > 3, 'the film');
    expect(fake.stills.files).toEqual([STILL]);
    expect(fake.stills.shown).toBeNull();
    expect(fake.logged).toContain('BD-J: a background image could not be decoded: the app could not decode it');
    expect(fake.logged.filter((line) => !line.startsWith('BD-J: '))).toEqual(['sound decoders: audio.wasm (cores)', 'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms', 'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms']);
  }, 180_000);
});
