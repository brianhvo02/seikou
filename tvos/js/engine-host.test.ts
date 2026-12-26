// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Player } from '@seikou/engine/player';
import type { EngineCommand } from '@seikou/engine/protocol';
import { fixtureDiscFiles } from '../../tests/helpers/fixture-disc';
import { fakeNas } from '../../tests/helpers/fake-nas';
import { createNativeEngine, makeController, settled, type NativeEngine } from './engine-host';
import { fakeNatives, type FakeNatives } from './fake-natives';

const nextTurn = globalThis.setImmediate;

async function setUp(disc = 'disc1') {
  const nas = fakeNas(await fixtureDiscFiles(disc));
  const fake = fakeNatives(nas.fetch);
  const engine = createNativeEngine(fake.natives);
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => engine.timers.set(fn, ms));
  vi.stubGlobal('clearTimeout', (id: number) => engine.timers.clear(id));
  const handled: EngineCommand[] = [];
  const handle = Player.prototype.handle;
  vi.spyOn(Player.prototype, 'handle').mockImplementation(function (this: Player, command) {
    handled.push(command);
    return handle.call(this, command);
  });
  const controller = makeController(engine, engine.audio, 'constrained');
  return { nas, fake, engine, controller, handled };
}

/** `ms` of the app's frame loop. */
async function run(fake: FakeNatives, engine: NativeEngine, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 16) {
    fake.advance(16);
    engine.idle();
    engine.frame();
    await new Promise<void>((resolve) => nextTurn(resolve));
  }
}

describe('makeController', () => {
  beforeEach(() => void vi.useRealTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('plays a disc from where it is told to, with the sound’s clock and the picture’s together', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 3e6, hdmv: null, playback: null });
    await run(fake, engine, 1000);
    const { engineState, currentPlaylistId, timeUs } = controller.getSnapshot();
    expect([engineState, currentPlaylistId]).toEqual(['playing', '00000']);
    expect(timeUs).toBeGreaterThan(3e6);
    expect(timeUs).toBeLessThan(4e6);
    expect(fake.clock.playing).toBe(true);
    expect(Math.abs(fake.clock.us - timeUs)).toBeLessThan(700_000);
    expect(fake.heard()).toBeGreaterThan(10_000);
  });

  it('stands still while held, whatever the disc allows, and goes on from there', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 1e6, hdmv: null, playback: null });
    await run(fake, engine, 1000);
    engine.hold();
    expect(engine.held).toBe(true);
    expect(fake.clock.playing).toBe(false);
    const at = controller.getSnapshot().timeUs;
    await run(fake, engine, 3000);
    expect(controller.getSnapshot().timeUs).toBe(at);
    engine.release();
    await run(fake, engine, 500);
    expect(controller.getSnapshot().timeUs).toBeGreaterThan(at);
    expect(controller.getSnapshot().timeUs).toBeLessThan(at + 1e6);
  });

  it('takes a finished request between frames, also while it is held', async () => {
    const fake = fakeNatives((async () => new Response('here')) as typeof fetch);
    const engine = createNativeEngine(fake.natives);
    const texts: string[] = [];
    const ask = async (): Promise<void> => {
      void engine.fetch('https://nas.example/x').then(async (res) => texts.push(await res.text()));
      // the network answers, and no frame comes
      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => nextTurn(resolve));
      engine.idle();
      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => nextTurn(resolve));
    };
    await ask();
    expect(texts).toEqual(['here']);
    engine.hold();
    await ask();
    expect(texts).toEqual(['here', 'here']);
  });

  it('says when the commands given so far have been carried out', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 1e6, hdmv: null, playback: null });
    await run(fake, engine, 500);
    controller.pause();
    await settled(controller);
    expect(controller.getSnapshot().engineState).toBe('paused');
  });

  it('tells the disc before each open whether the display shows HDR then', async () => {
    const { nas, fake, engine, controller, handled } = await setUp();
    const open = () => controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    const told = () => handled.filter((c) => c.type === 'setDisplayHdr' || c.type === 'open').map((c) => (c.type === 'setDisplayHdr' ? c.displayHdr : c.type));
    fake.display.hdr = true;
    open();
    await run(fake, engine, 100);
    expect(told()).toEqual([true, 'open']);
    fake.display.hdr = false;
    open();
    await run(fake, engine, 100);
    expect(told()).toEqual([true, 'open', false, 'open']);
  });

  it('ends in the player’s own error when drawing a frame fails', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 500);
    expect(controller.getSnapshot().engineState).toBe('playing');
    const tick = vi.spyOn(Player.prototype, 'tick').mockImplementation(() => {
      throw new Error('no picture');
    });
    await run(fake, engine, 100);
    tick.mockRestore();
    expect(controller.getSnapshot()).toMatchObject({ engineState: 'error', error: { code: 'internal', message: 'no picture' } });
  });

  it('logs what a listener of the player’s throws, with no token in it', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    controller.subscribe(() => {
      throw new Error('bad address https://nas.example/x?t=tok-7&a=1');
    });
    await run(fake, engine, 100);
    expect(fake.logged).toContain('player event failed: bad address https://nas.example/x?t=…&a=1');
    expect(fake.logged.join()).not.toContain('tok-7');
  });

  it('clears the screen once a disc has closed, and does not play on', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 500);
    fake.calls.length = 0;
    controller.closeDisc();
    await settled(controller);
    expect(fake.calls).toEqual(['vtClear', 'hide 0', 'hide 1', 'hide 2']);
    const heard = fake.heard();
    await run(fake, engine, 500);
    expect(fake.heard()).toBe(heard);
  });
});
