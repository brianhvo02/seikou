// SPDX-License-Identifier: LGPL-3.0-or-later
// The collector's stress run: the conformance programs and the synthetic BD-J discs' replays with a collection at
// every slice boundary, freed memory poisoned and every object access checked (store.setStress), in a heap that starts
// at 1 MB. An object some holder keeps that the collector does not see is freed while still in use and its next access
// throws, naming its offset. The heap is the process's, sized by the first JVM: this file runs in a process of its own,
// and every JVM in it names the same sizes. The conformance programs and disc-bdj run every time; the other discs' replays
// (minutes more) only with BDJ_GC_STRESS=1 in the environment, as the whole-suite stress runs set it.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { forceMidWorkCollections } from '@seikou/bdj/jvm/native/tables';
import { STRESS as stressOn, heapStats, setStress } from '@seikou/bdj/jvm/store';
import type { JvmOptions } from '@seikou/bdj/jvm/jvm';
import { MemoryBdjStore } from '@seikou/bdj/store/bdj-store';
import { compareBdjTraces } from './compare';
import { defineConformance } from './conformance-cases';
import { parseBdjTrace } from './format';
import { replayPlayerBdj } from './replay-player';
import { replaySettled } from './settled';

const MB = 1 << 20;
const STRESS: Pick<JvmOptions, 'heapBytes' | 'collectEvery'> = { heapBytes: { initial: 1 * MB, max: 256 * MB }, collectEvery: 1 };

setStress(true);

/** The longer replays run only in the whole-suite stress runs. */
const LONG = process.env['BDJ_GC_STRESS'] === '1';
const LONG_ONLY = '(only with BDJ_GC_STRESS=1)';

// whatever cases ran (`-t` may pick one), they ran in stress mode, and collected
afterAll(() => {
  expect(stressOn).toBe(true);
  console.log(`collector stress: ${heapStats().collections} collections in ${heapStats().collectMs.toFixed(0)} ms`);
  expect(heapStats().collections).toBeGreaterThan(0);
});

describe('under a collection at every slice boundary', () => {
  defineConformance(STRESS);

  const golden = (name: string): URL => new URL(`./golden/${name}`, import.meta.url);
  const synthetic = (name: string): URL => new URL(`../../fixtures/synthetic/${name}`, import.meta.url);
  const script = (name: string): URL => new URL(`./scripts/${name}`, import.meta.url);

  it('disc-bdj makes the control calls libbluray makes, through its second playlist', async () => {
    const { trace } = await replayPlayerBdj(synthetic('disc-bdj'), { until: 'selectPlaylistN', occurrence: 2, jvm: STRESS, timeoutMs: 600_000 });
    compareBdjTraces(parseBdjTrace(readFileSync(golden('disc-bdj.jsonl'), 'utf8')), trace);
  }, 620_000);

  it.skipIf(!LONG)(`disc-bdj-mixed hands over to HDMV and back with the calls libbluray makes ${LONG_ONLY}`, async () => {
    const { trace } = await replayPlayerBdj(synthetic('disc-bdj-mixed'), { until: 'selectPlaylistN', jvm: STRESS, timeoutMs: 600_000 });
    compareBdjTraces(parseBdjTrace(readFileSync(golden('disc-bdj-mixed.jsonl'), 'utf8')), trace);
  }, 620_000);

  it.skipIf(!LONG).each(['arrows', 'mouse'])(`disc-bdj-menu %s settles on the planes libbluray draws ${LONG_ONLY}`, async (name) => {
    // its script's steps wait on the wall clock (a minute each), which a collection at every class's link outruns:
    // the collections at slice boundaries only, here
    forceMidWorkCollections(false);
    onTestFinished(() => forceMidWorkCollections(true));
    await replaySettled(synthetic('disc-bdj-menu'), golden(`disc-bdj-menu.${name}.jsonl`), script(`disc-bdj-menu.${name}.keys`), { jvm: STRESS, timeoutMs: 600_000 });
  }, 620_000);

  it.skipIf(!LONG)(`disc-bdj-store draws counts 0, 1 and 2 over three openings ${LONG_ONLY}`, async () => {
    const store = new MemoryBdjStore();
    for (const n of [1, 2, 3]) {
      await replaySettled(synthetic('disc-bdj-store'), golden(`disc-bdj-store.open.${n}.jsonl`), script('disc-bdj-store.open.keys'), { store, jvm: STRESS, timeoutMs: 600_000 });
    }
  }, 1_900_000);

  it.skipIf(!LONG)(`disc-bdj-background plays its playlist over its still ${LONG_ONLY}`, async () => {
    let frames = 0;
    const run = await replayPlayerBdj(synthetic('disc-bdj-background'), {
      until: '-',
      timeoutMs: 600_000,
      jvm: STRESS,
      compositor: { resize: () => undefined, drawVideo: (f) => void (f && frames++), setBackground: () => undefined, drawBdj: () => undefined, clearBdj: () => undefined },
      decodeImage: async () => ({ width: 64, height: 36, close: () => undefined }) as unknown as ImageBitmap,
      untilPlane: () => frames >= 3,
    });
    expect(run.trace.filter((e) => e.call === 'selectPlaylistN').map((e) => e.args[0])).toEqual([0]);
    expect(run.events.some((e) => e.type === 'notice' && e.code === 'bdj-failed')).toBe(false);
  }, 620_000);

  for (const disc of ['BDJ_DISC_A', 'BDJ_DISC_B']) {
    const dir = fileURLToPath(new URL(`../../fixtures/local/${disc}`, import.meta.url));
    it.skipIf(!LONG || !existsSync(dir))(`${disc} (fixtures/local) starts up to its first playlist ${LONG_ONLY}`, async () => {
      const run = await replayPlayerBdj(dir, { until: 'selectPlaylistN', jvm: STRESS, timeoutMs: 1_500_000 });
      expect(run.trace.some((e) => e.call === 'selectPlaylistN')).toBe(true);
      expect(run.events.some((e) => e.type === 'notice' && e.code === 'bdj-failed')).toBe(false);
    }, 1_600_000);
  }
});
