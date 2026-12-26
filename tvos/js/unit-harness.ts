// SPDX-License-Identifier: LGPL-3.0-or-later
import { fakeNas } from '../../tests/helpers/fake-nas';
import { fixtureDiscFiles } from '../../tests/helpers/fixture-disc';
import { createNativeEngine, makeController, settled } from './engine-host';
import { fakeNatives } from './fake-natives';

/** One access unit as the app's decoder is given it. */
export interface RecordedUnit {
  readonly data: Uint8Array;
  readonly us: number;
  readonly key: boolean;
  readonly hevc: boolean;
}

/** How long (ms) the units are waited for: the machine's own time, as the sound's decoder is compiled in it. */
const WAIT_MS = 20_000;

/**
 * The first `count` units the engine gives the decoder for playlist `playlistId` of `fixtures/synthetic/<disc>`,
 * played from its start through the real engine on natives in memory, in the order given.
 */
export async function recordedUnits(disc: string, playlistId: string, count: number): Promise<RecordedUnit[]> {
  const units: RecordedUnit[] = [];
  const nas = fakeNas(fixtureDiscFiles(disc));
  const fake = fakeNatives(nas.fetch);
  const { vtKeep } = fake.natives;
  fake.natives.vtDecode = (data, us, key, hevc) => void units.push({ data: data.slice(), us, key, hevc });
  fake.natives.vtKeep = (data, us, key) => {
    units.push({ data: data.slice(), us, key, hevc: false });
    vtKeep(data, us, key);
  };
  const engine = createNativeEngine(fake.natives);
  const own = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  Object.assign(globalThis, {
    setTimeout: (fn: () => void, ms?: number) => engine.timers.set(fn, ms),
    clearTimeout: (id: number) => engine.timers.clear(id),
  });
  const step = async (): Promise<void> => {
    fake.advance(16);
    engine.idle();
    engine.frame();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  try {
    const controller = makeController(engine, engine.audio, 'constrained');
    controller.openRemote(nas.spec, undefined, undefined, undefined, { playlistId, timeUs: 0, hdmv: null, playback: null });
    const until = Date.now() + WAIT_MS;
    while (units.length < count) {
      if (Date.now() > until) throw new Error(`${disc} ${playlistId} gave the decoder ${units.length} units, not ${count}`);
      await step();
    }
    controller.closeDisc();
    let closed = false;
    void settled(controller).then(() => void (closed = true));
    while (!closed && Date.now() <= until) await step();
  } finally {
    Object.assign(globalThis, own);
  }
  return units.slice(0, count);
}
