// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  const controller = makeController(engine, engine.audio, 'constrained');
  return { nas, fake, engine, controller };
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
  afterEach(() => void vi.unstubAllGlobals());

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

  it('says when the commands given so far have been carried out', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 1e6, hdmv: null, playback: null });
    await run(fake, engine, 500);
    controller.pause();
    await settled(controller);
    expect(controller.getSnapshot().engineState).toBe('paused');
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
