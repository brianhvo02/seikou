// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BdjWorkerOptions } from '@seikou/bdj/bdj-worker';

const { made } = vi.hoisted(() => ({ made: [] as unknown[] }));
// the JVM stays out of this: only what java.ts gives it is looked at
vi.mock('@seikou/bdj/bdj-worker', () => ({
  runBdjWorker: (_port: unknown, options: unknown) => {
    made.push(options);
    return { runtime: null };
  },
}));

/** What java.ts puts in place of the context's own. */
const REPLACED = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'fetch', 'turn', 'waitMs'] as const;
const g = globalThis as unknown as Record<string, unknown>;

/** Runs java.ts as the app does, with `more` among the app's functions, and gives what its first BD-J worker is given. */
async function workerOptions(more: Record<string, unknown>): Promise<BdjWorkerOptions> {
  const before = REPLACED.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const mail: unknown[] = [[JSON.stringify({ w: 1, m: { type: 'any' } }), []]];
  const app = { say: () => {}, now: () => 0, napUs: () => {}, netStart: () => {}, netCancel: () => {}, netTake: () => [], mailSend: () => {}, mailTake: () => mail.splice(0), ...more };
  for (const [name, value] of Object.entries(app)) vi.stubGlobal(name, value);
  vi.resetModules();
  made.length = 0;
  try {
    await import('./java');
    (g.turn as () => void)();
  } finally {
    for (const [name, was] of before) {
      if (was) Object.defineProperty(globalThis, name, was);
      else delete g[name];
    }
  }
  expect(made).toHaveLength(1);
  return made[0] as BdjWorkerOptions;
}

describe('the JPEG files a disc’s Java loads', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('are decoded by the app', async () => {
    const rgba = Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 255);
    const jpegDecode = vi.fn(() => [2, 1, rgba]);
    const { decodeJpeg } = await workerOptions({ jpegDecode });
    const file = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
    const picture = await decodeJpeg!(file);
    expect(jpegDecode.mock.calls).toEqual([[file]]);
    expect(picture).toEqual({ width: 2, height: 1, rgba });
    expect(picture.rgba).toBe(rgba);
  });

  it('fail to load when the app cannot decode them', async () => {
    const { decodeJpeg } = await workerOptions({ jpegDecode: () => null });
    await expect(decodeJpeg!(Uint8Array.of(1, 2, 3))).rejects.toThrow('JPEG');
  });

  it('have no decoder where the app gives none', async () => {
    expect(await workerOptions({})).not.toHaveProperty('decodeJpeg');
  });
});
