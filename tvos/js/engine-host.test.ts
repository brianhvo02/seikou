// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundStill } from '@seikou/bdj/background';
import { CodingType } from '@seikou/bdmv/stream-types';
import { mixMatrix, outputLayout } from '@seikou/engine/audio/channel-map';
import { ringViews } from '@seikou/engine/audio/ring';
import { WasmCodec } from '@seikou/engine/decode/wasm-audio';
import { Player } from '@seikou/engine/player';
import type { EngineCommand } from '@seikou/engine/protocol';
import { simMetrics, telecine, videoFrames, type SimFrame } from '@seikou/engine/deinterlace/metric-sequences';
import { fixtureDiscFiles } from '../../tests/helpers/fixture-disc';
import { fakeNas } from '../../tests/helpers/fake-nas';
import { interlacedDiscs } from '../tools/interlaced-discs';
import { InterlacedFeed, REORDER } from './deinterlace';
import { createNativeEngine, makeController, settled, type JavaNatives, type NativeEngine } from './engine-host';
import type { MeasureAnswer } from './engine-parts';
import { countsFor, fakeNatives, FAKE_PIXELS, type FakeNatives } from './fake-natives';
import { javaInProcess } from './java-harness';

const nextTurn = globalThis.setImmediate;
/** A made-up still, 64 by 36 (tests/bdj/xlets/src/bdjweb/background). */
const STILL = new Uint8Array(readFileSync(new URL('../../tests/bdj/xlets/src/bdjweb/background/bg.png', import.meta.url)));
const start = { playlistId: '00000', timeUs: 0, hdmv: null, playback: null };

async function setUp(disc = 'disc1', java: JavaNatives | null = null) {
  const nas = fakeNas(await fixtureDiscFiles(disc));
  const fake = fakeNatives(nas.fetch, java);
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

/** The app measures `frames` in the interlaced streams it is given. */
function measures(fake: FakeNatives, frames: readonly SimFrame[]): void {
  const counts = simMetrics(frames).map((m) => countsFor(m, FAKE_PIXELS));
  const d = fake.deinterlace;
  d.counts = (_, cur) => counts[d.indexOf(cur)]!;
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

  it('asks nothing of the app for stills or the video’s place on a disc with no Java', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, start);
    await run(fake, engine, 1000);
    controller.playPlaylist('00001');
    await run(fake, engine, 500);
    const ours = (): string[] => fake.calls.filter((c) => /^(still|video|vtClear)/.test(c));
    expect(ours()).toEqual([]);
    controller.closeDisc();
    await settled(controller);
    // the close's own clear, and no other
    expect(ours()).toEqual(['vtClear']);
    expect(fake.stills.files).toEqual([]);
  });

  it('logs what fails in a disc’s Java and each still refused, and nothing else Java says', async () => {
    const { fake, engine } = await setUp();
    const { bdjLog } = engine.deps;
    const header = STILL.slice();
    new DataView(header.buffer).setUint32(16, 3840);
    new DataView(header.buffer).setUint32(20, 2160);
    const refused = async (file: Uint8Array): Promise<void> => {
      const still = new BackgroundStill({
        decode: () => Promise.reject(new Error('the app could not decode it')),
        onChange: () => undefined,
        onError: (message) => bdjLog?.(message, true),
        maxDecodedBytes: () => 16 * 1024 * 1024,
      });
      still.show(file, { x: 0, y: 0, width: 1, height: 1 });
      await new Promise<void>((resolve) => nextTurn(resolve));
    };
    await refused(STILL);
    await refused(header);
    bdjLog?.('java.io.IOException: gone', true);
    bdjLog?.('BDJO: no such entry', true);
    bdjLog?.('drawing the background image', false);
    expect(fake.logged).toEqual([
      'sound decoders: audio.wasm (cores)',
      'sound route: Speaker, up to 2, given 2, layout 0 [], playing 2, engine 2 tag none bitmap 0 [], waited 0 ms',
      'BD-J: a background image could not be decoded: the app could not decode it',
      'BD-J: a 3840x2160 background image (31.6 MB decoded) is over the memory budget of 16.0 MB',
      'BD-J: java.io.IOException: gone',
    ]);
  });

  it('puts the video where the compositor is told', async () => {
    const { fake, engine } = await setUp();
    const compositor = engine.deps.createCompositor({} as OffscreenCanvas);
    compositor.setVideoArea?.({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: { x: 0, y: 0, width: 1, height: 1 } });
    compositor.setVideoArea?.(null);
    expect(fake.calls).toEqual(['videoPlace 0.25 0.5 0.5 0.5', 'videoWhole']);
  });

  it('takes the ended playlist’s picture away under a still, once, and never the next one’s', async () => {
    const java = javaInProcess();
    const { nas, fake, engine, controller } = await setUp('disc1', java.natives);
    try {
      controller.openRemote(nas.spec, undefined, undefined, undefined, start);
      await run(fake, engine, 500);
      const image = await engine.deps.bdj!.decodeImage!(STILL);
      engine.deps.createCompositor({} as OffscreenCanvas).setBackground?.({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
      expect(fake.calls).toEqual(['stillShow 1 0 0 1 1']);
      const { decoded } = fake.deinterlace;
      /** How many units the app had been given at each clear, and each time a stream was begun. */
      const at: { readonly call: string; readonly units: number }[] = [];
      for (const call of ['vtClear', 'vtFlush'] as const) {
        const native = fake.natives[call];
        fake.natives[call] = () => {
          at.push({ call, units: decoded.length });
          native();
        };
      }
      controller.playPlaylist('00001');
      await run(fake, engine, 1000);
      expect(at.filter(({ call }) => call === 'vtClear')).toHaveLength(1);
      // the clear comes first, and no unit between it and the next stream's beginning
      expect(at[0]!.call).toBe('vtClear');
      expect(at[1]).toEqual({ call: 'vtFlush', units: at[0]!.units });
      // each playlist's first unit is of its time 0: the next one's came after the clear, and all of it was left alone
      expect(decoded.lastIndexOf(0)).toBe(at[0]!.units);
      expect(decoded.length).toBeGreaterThan(at[0]!.units + 10);
      controller.closeDisc();
      await settled(controller);
      expect(fake.stills.kept.size).toBe(0);
      expect(fake.stills.shown).toBeNull();
    } finally {
      java.close();
    }
  });

  it('leaves interlaced video alone under a still too, and takes its last picture away once it has ended', async () => {
    const java = javaInProcess();
    const { nas, fake, engine, controller } = await setUp('disc-interlaced', java.natives);
    try {
      measures(fake, videoFrames(0, 200));
      controller.openRemote(nas.spec, undefined, undefined, undefined, start);
      await run(fake, engine, 500);
      expect(fake.deinterlace.kept.length).toBeGreaterThan(3);
      const image = await engine.deps.bdj!.decodeImage!(STILL);
      engine.deps.createCompositor({} as OffscreenCanvas).setBackground?.({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
      await run(fake, engine, 200);
      expect(fake.calls).toEqual(['stillShow 1 0 0 1 1']);
      controller.playPlaylist('00002');
      await run(fake, engine, 500);
      expect(fake.calls).toEqual(['stillShow 1 0 0 1 1', 'vtClear']);
    } finally {
      java.close();
    }
  });

  it('asks nothing of the deinterlacer for a progressive disc', async () => {
    const { nas, fake, engine, controller } = await setUp();
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 1000);
    expect(fake.deinterlace.decoded.length).toBeGreaterThan(10);
    expect(fake.deinterlace.calls).toEqual([]);
  });

  it('plays an interlaced disc with a picture a field', async () => {
    const { nas, fake, engine, controller } = await setUp('disc-interlaced');
    measures(fake, videoFrames(0, 200));
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    /** How far ahead of the picture clock each picture was shown. */
    const ahead: number[] = [];
    const shown = fake.deinterlace.shown;
    for (let t = 0; t < 2500; t += 16) {
      const before = shown.length;
      await run(fake, engine, 16);
      for (const p of shown.slice(before)) ahead.push(p.us - fake.clock.us);
    }
    expect(controller.getSnapshot().engineState).toBe('playing');
    const at = shown.map((p) => p.us);
    expect(at.length).toBeGreaterThan(100);
    expect(at.every((us, i) => i === 0 || us > at[i - 1]!)).toBe(true);
    expect(ahead.every((us) => Math.abs(us) < 1.5e6)).toBe(true);
    expect(fake.deinterlace.rates).toEqual([expect.closeTo(59.94, 2)]);
    expect(fake.logged.join()).not.toContain('Deinterlacing off');
    expect(fake.deinterlace.decoded).toEqual([]);
  });

  it('is given no more units than it can hold while the app measures nothing, and goes on when it does', async () => {
    const { nas, fake, engine, controller } = await setUp('disc-interlaced');
    const d = fake.deinterlace;
    measures(fake, videoFrames(0, 200));
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 1000);
    const bound = (): number => d.calls.filter((c) => c.startsWith('vtBind')).length;
    d.answering = false;
    let most = 0;
    for (let t = 0; t < 3000; t += 16) {
      await run(fake, engine, 16);
      most = Math.max(most, d.kept.length - bound());
    }
    // eight wait for a slot, six for a unit that may still pass them
    expect(most).toBe(8 + REORDER);
    const shown = d.shown.length;
    d.answering = true;
    await run(fake, engine, 500);
    expect(d.shown.length).toBeGreaterThan(shown + 20);
    expect(fake.logged.join()).not.toContain('Deinterlacing off');
  });

  it.each([2, 6])('goes on with the pictures as decoded, and its sound with them, where the app draws %i times too slowly', async (slower) => {
    const folder = mkdtempSync(join(tmpdir(), 'interlaced-'));
    try {
      const { nas, fake, engine, controller } = await setUp(Object.values(interlacedDiscs(folder))[0]!);
      const d = fake.deinterlace;
      measures(fake, videoFrames(0, 1300));
      const { vtShow, vtDeinterlaceTake, now } = fake.natives;
      // the app answers one measurement at a time, and says how late the pictures are
      const answers: MeasureAnswer[] = [];
      let next = 0;
      fake.natives.vtDeinterlaceTake = () => {
        const [measured, failure, shown, lateUs] = vtDeinterlaceTake();
        answers.push(...measured);
        const due = answers.length > 0 && now() >= next;
        if (due) next = now() + (slower * 1001) / 30;
        return [due ? answers.splice(0, 1) : [], failure, shown, lateUs];
      };
      fake.natives.vtShow = (us, durationUs) => {
        d.lateUs = fake.clock.playing ? Math.max(0, fake.clock.us - us) : 0;
        vtShow(us, durationUs);
      };
      controller.openRemote(nas.spec, undefined, undefined, undefined, start);
      await run(fake, engine, 5000);
      expect(fake.logged.filter((l) => l.startsWith('Deinterlacing off'))).toEqual(['Deinterlacing off for this stream: the pictures are too late, and do not catch up']);
      expect(d.shown.length).toBeGreaterThan(10);
      for (let s = 0; s < 6; s++) {
        const heard = fake.heard();
        await run(fake, engine, 1000);
        expect(fake.heard() - heard).toBeGreaterThan(47_000);
        expect(d.decoded.at(-1)).toBeGreaterThan(fake.clock.us);
      }
      expect(controller.getSnapshot().engineState).toBe('playing');
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it('plays its film at 24', async () => {
    const { nas, fake, engine, controller } = await setUp('disc-interlaced');
    measures(fake, telecine(0, 160));
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00002', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 3000);
    expect(fake.logged).toContain('deinterlace: film, top field first');
    expect(fake.deinterlace.rates).toEqual([expect.closeTo(23.976, 2)]);
  });

  it('stays paused on a picture after a seek', async () => {
    const { nas, fake, engine, controller } = await setUp('disc-interlaced');
    measures(fake, videoFrames(0, 200));
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 500);
    controller.pause();
    await run(fake, engine, 100);
    const before = fake.deinterlace.shown.length;
    controller.seek(2e6);
    await run(fake, engine, 1000);
    expect(controller.getSnapshot().engineState).toBe('paused');
    const after = fake.deinterlace.shown.slice(before).map((p) => p.us);
    // the picture of 2 s is among them, and none is from before the key unit it is decoded from
    expect(after.some((us) => us <= 2e6 && us > 2e6 - 16_700)).toBe(true);
    expect(after.some((us) => us >= 2e6)).toBe(true);
    expect(after[0]).toBe(1_601_600);
    expect(after.every((us, i) => i === 0 || us > after[i - 1]!)).toBe(true);
  });

  it('tells the deinterlacer of the viewer’s seeks and chapter skips, and of nothing else', async () => {
    const seeks = vi.spyOn(InterlacedFeed.prototype, 'userSeek');
    const ticks = vi.spyOn(InterlacedFeed.prototype, 'tick');
    const { nas, fake, engine, controller } = await setUp('disc-interlaced');
    measures(fake, videoFrames(0, 200));
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId: '00000', timeUs: 0, hdmv: null, playback: null });
    await run(fake, engine, 500);
    expect(ticks).toHaveBeenLastCalledWith(true);
    expect(seeks).not.toHaveBeenCalled();
    controller.pause();
    await run(fake, engine, 100);
    expect(ticks).toHaveBeenLastCalledWith(false);
    expect(seeks).not.toHaveBeenCalled();
    controller.seek(2e6);
    await run(fake, engine, 100);
    expect(seeks).toHaveBeenCalledTimes(1);
    controller.prevChapter();
    await run(fake, engine, 100);
    controller.nextChapter();
    await run(fake, engine, 100);
    expect(seeks).toHaveBeenCalledTimes(3);
    controller.play();
    await run(fake, engine, 100);
    expect(ticks).toHaveBeenLastCalledWith(true);
    // time stands still while held, so the pacing would not see the gap by itself
    engine.hold();
    expect(ticks).toHaveBeenLastCalledWith(false);
    ticks.mockClear();
    await run(fake, engine, 100);
    expect(ticks).not.toHaveBeenCalled();
  });
});

/** Natives of an app built with its own sound decoders, over an arena of its own. */
function withDecoders(fake: FakeNatives) {
  const arena = new ArrayBuffer(4 * 1024 * 1024);
  const audioOpen = vi.fn((_codec: number, _outChannels: number) => 1);
  const readBin = vi.spyOn(fake.natives, 'readBin');
  Object.assign(fake.natives, { audioArena: () => arena, audioOpen });
  return { audioOpen, readBin };
}

describe('the sound route', () => {
  const fake = () => fakeNatives((async () => new Response('')) as typeof fetch);
  const route = {
    channels: 6, maximum: 8, given: 6, tag: 7929862, labels: [1, 2, 3, 4, 5, 6], port: 'HDMI', note: '',
    engineChannels: 8, engineTag: 0, described: [1, 2, 3, 4, 5, 6, 33, 34], bitmap: 0, waited: 150,
  } as const;
  const line = 'sound route: HDMI, up to 8, given 6, layout 7929862 [1, 2, 3, 4, 5, 6], playing 6, '
    + 'engine 8 tag 0 bitmap 0 [1, 2, 3, 4, 5, 6, 33, 34], waited 150 ms';

  it('logs the route once at start', async () => {
    const app = fake();
    const audioRoute = vi.spyOn(app.natives, 'audioRoute').mockReturnValue(route);
    const engine = createNativeEngine(app.natives);
    await engine.deps.createAudioDecoder(CodingType.AC3);
    expect(audioRoute).toHaveBeenCalledOnce();
    expect(app.logged.filter((l) => l.startsWith('sound route:'))).toEqual([line]);
  });

  it('says why the route was not asked for its channels', () => {
    const app = fake();
    vi.spyOn(app.natives, 'audioRoute').mockReturnValue({ ...route, note: 'not asked: the sound is playing' });
    createNativeEngine(app.natives);
    expect(app.logged).toContain(`${line} (not asked: the sound is playing)`);
  });
});

describe('the ring and the sound route', () => {
  beforeEach(() => void vi.useRealTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** A disc's controller on a route of `channels`, and `change`, which moves the route to another count. */
  async function onRoute(channels: 2 | 6 | 8) {
    const nas = fakeNas(await fixtureDiscFiles('disc1'));
    const fake = fakeNatives(nas.fetch);
    const stereo = fake.natives.audioRoute();
    const audioRoute = vi.spyOn(fake.natives, 'audioRoute').mockReturnValue({ ...stereo, channels });
    const configure = vi.spyOn(fake.natives, 'audioOutputConfigure');
    const engine = createNativeEngine(fake.natives);
    vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => engine.timers.set(fn, ms));
    vi.stubGlobal('clearTimeout', (id: number) => engine.timers.clear(id));
    /** The channels of each ring the player was given. */
    const given: number[] = [];
    const handle = Player.prototype.handle;
    vi.spyOn(Player.prototype, 'handle').mockImplementation(function (this: Player, command) {
      if (command.type === 'attachAudio') given.push(ringViews(command.ring).channels);
      return handle.call(this, command);
    });
    const controller = makeController(engine, engine.audio, 'constrained');
    const change = (to: 2 | 6 | 8): void => {
      audioRoute.mockReturnValue({ ...stereo, channels: to });
      engine.routeChanged();
    };
    /** Opens the disc as the app does: the sound first. */
    const open = async (): Promise<void> => {
      await controller.startAudio();
      controller.openRemote(nas.spec, undefined, undefined, undefined, start);
      await run(fake, engine, 500);
      expect(controller.getSnapshot().engineState).toBe('playing');
    };
    const close = async (): Promise<void> => {
      controller.closeDisc();
      await settled(controller);
    };
    /** The route has `to` channels from now on, and nothing says so. */
    const route = Object.assign((to: 2 | 6 | 8): void => void audioRoute.mockReturnValue({ ...stereo, channels: to }), { spy: audioRoute });
    return { fake, engine, controller, configure, given, change, open, close, nas, route };
  }

  it('makes the ring with the route’s channels when a disc opens', async () => {
    const { configure, given, open, controller } = await onRoute(6);
    await open();
    expect(given).toEqual([6]);
    expect(controller.audioOutputChannels).toBe(6);
    // at the start, and as the disc opens
    expect(configure.mock.calls).toEqual([[6, null], [6, null]]);
  });

  it('keeps the ring while the route keeps its count', async () => {
    const { configure, given, open, close, change, engine } = await onRoute(6);
    const ring = await engine.audio.ensureStarted();
    await open();
    await close();
    change(6);
    await open();
    expect(await engine.audio.ensureStarted()).toBe(ring);
    expect(given).toEqual([6]);
    // at the start, at each disc's opening and at the change said
    expect(configure.mock.calls).toEqual([[6, null], [6, null], [6, null], [6, null]]);
  });

  it('folds the ring down on a route with fewer channels mid-disc, and gives the next disc a ring of the new count', async () => {
    const { fake, engine, configure, given, open, close, change, controller } = await onRoute(8);
    await open();
    const heard = fake.heard();
    change(2);
    expect(configure.mock.calls.at(-1)).toEqual([8, mixMatrix(outputLayout(8), outputLayout(2))]);
    expect(fake.logged.filter((l) => l.startsWith('sound route:')).at(-1)).toContain('playing 2,');
    await run(fake, engine, 500);
    expect(given).toEqual([8]);
    expect(fake.heard()).toBeGreaterThan(heard);
    await close();
    await open();
    expect(given).toEqual([8, 2]);
    expect(controller.audioOutputChannels).toBe(2);
    expect(configure.mock.calls.at(-1)).toEqual([2, null]);
  });

  it('plays on when the route gets more channels mid-disc, and gives the next disc the wider ring', async () => {
    const { fake, engine, configure, given, open, close, change, controller } = await onRoute(2);
    await open();
    change(6);
    controller.play();
    await run(fake, engine, 500);
    expect(given).toEqual([2]);
    expect(configure.mock.calls.at(-1)).toEqual([2, null]);
    await close();
    await open();
    expect(given).toEqual([2, 6]);
  });

  it('places a 5.1 ring’s surrounds on the sides of a route that became 7.1', async () => {
    const { configure, open, change } = await onRoute(6);
    await open();
    change(8);
    expect(configure.mock.calls.at(-1)).toEqual([6, mixMatrix(outputLayout(6), outputLayout(8))]);
  });

  it('reads the route again as each disc opens, with the output put away first', async () => {
    // another app's sound was playing when the route was first read, and nothing says when it stops
    const { fake, given, open, close, route } = await onRoute(2);
    const release = vi.spyOn(fake.natives, 'audioOutputRelease');
    route(6);
    await open();
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.invocationCallOrder[0]!).toBeLessThan(route.spy.mock.invocationCallOrder.at(-1)!);
    expect(given.at(-1)).toBe(6);
    await close();
    route(2);
    await open();
    expect(release).toHaveBeenCalledTimes(2);
    expect(given.at(-1)).toBe(2);
    expect(fake.logged.filter((l) => l.startsWith('sound route:'))).toHaveLength(3);
  });

  it('logs a route read again with nothing new once, but at each disc’s opening', async () => {
    const { fake, open, change } = await onRoute(2);
    const lines = (): number => fake.logged.filter((l) => l.startsWith('sound route:')).length;
    await open();
    expect(lines()).toBe(2);
    for (let i = 0; i < 5; i++) change(2);
    expect(lines()).toBe(2);
    change(6);
    change(6);
    expect(lines()).toBe(3);
  });

  it('gives a disc opened without the sound asked first the route’s ring', async () => {
    const { fake, engine, controller, given, change, nas } = await onRoute(2);
    await settled(controller);
    await run(fake, engine, 50);
    change(6);
    controller.openRemote(nas.spec, undefined, undefined, undefined, start);
    await run(fake, engine, 500);
    expect(given).toEqual([2, 6]);
    expect(controller.audioOutputChannels).toBe(6);
  });
});

describe('the sound decoders', () => {
  const fake = () => fakeNatives((async () => new Response('')) as typeof fetch);

  it('decodes with the app’s own decoders when it has them', async () => {
    const app = fake();
    const { audioOpen, readBin } = withDecoders(app);
    const engine = createNativeEngine(app.natives);
    expect(engine.nativeSound).toBe(true);
    (await engine.deps.createAudioDecoder(CodingType.AC3)).close();
    expect(audioOpen).toHaveBeenCalledWith(WasmCodec.AC3, 2);
    expect(readBin).not.toHaveBeenCalled();
  });

  it('falls back to audio.wasm without them, read on first use', async () => {
    const app = fake();
    const readBin = vi.spyOn(app.natives, 'readBin');
    const engine = createNativeEngine(app.natives);
    expect(engine.nativeSound).toBe(false);
    expect(readBin).not.toHaveBeenCalled();
    (await engine.deps.createAudioDecoder(CodingType.AC3)).close();
    expect(readBin).toHaveBeenCalledExactlyOnceWith('audio.wasm');
  });

  it.each([
    [true, 'sound decoders: native'],
    [false, 'sound decoders: audio.wasm (cores)'],
  ])('says once which decoders it has (its own: %s)', async (own, line) => {
    const app = fake();
    if (own) withDecoders(app);
    const engine = createNativeEngine(app.natives);
    await engine.deps.createAudioDecoder(CodingType.AC3);
    expect(app.logged.filter((l) => !l.startsWith('sound route:'))).toEqual([line]);
  });
});
