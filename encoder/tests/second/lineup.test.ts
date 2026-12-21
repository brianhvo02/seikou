// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FINGERPRINT_SCALE } from '@seikou/lineup/fingerprint';
import { normaliseFingerprint, type Fingerprints } from '@seikou/lineup';
import { LineUpCache, lineUpKey } from '../../src/second/lineup-cache';
import { checkLineUpLength, EXCUSED_EDGE_MS, LINE_UP_VERSION, lineUp, LineUpError, type LineUpResult } from '@seikou/lineup';

// Synthetic episodes: still scenes of 12 to 72 frames, each a random picture with a little noise from frame to frame,
// as decoded stills look. Fingerprints are 64 values long here; lineUp takes any length, as long as both agree.

const FPS_NUM = 24000;
const FPS_DEN = 1001;
const LENGTH = 64;
const FRAMES = 14_400; // about 10 minutes

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Raw (not yet normalised) pictures: values on a 0 to 255 scale. */
function rawEpisode(seed: number, frames = FRAMES): Float32Array[] {
  const r = rng(seed);
  const out: Float32Array[] = [];
  while (out.length < frames) {
    const scene = Float32Array.from({ length: LENGTH }, () => 16 + r() * 220);
    const len = 12 + Math.floor(r() * 61);
    for (let i = 0; i < len && out.length < frames; i++) out.push(scene.map((v) => v + (r() - 0.5) * 2));
  }
  return out;
}

function fingerprints(raw: Float32Array[], fpsDen = FPS_DEN): Fingerprints {
  return { fpsNum: FPS_NUM, fpsDen, frames: raw.map((f) => normaliseFingerprint(f)) };
}

/** A logo card: one picture, held. */
function logo(count: number): Float32Array[] {
  const card = Float32Array.from({ length: LENGTH }, (_, i) => (i % 8 < 4 ? 40 : 200));
  return Array.from({ length: count }, () => card.slice());
}

const LABELS = { first: 'JPBD', second: 'USBD' };
const NONE = { excused: [], labels: LABELS };

const first = rawEpisode(1);
const firstPrints = fingerprints(first);

function allAgree(l: LineUpResult): void {
  expect(l.windows.length).toBeGreaterThan(0);
  expect(l.windows.filter((w) => !w.agrees)).toEqual([]);
}

async function errorOf(fn: () => Promise<unknown>): Promise<LineUpError> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LineUpError);
    return e as LineUpError;
  }
  throw new Error('expected a LineUpError');
}

describe('lineUp', () => {
  it('finds 72 logo frames before the second episode', async () => {
    const l = await lineUp(firstPrints, fingerprints([...logo(72), ...first]), NONE);
    expect(l.offsetFrames).toBe(72);
    allAgree(l);
  });

  it('gives a negative offset when the second episode starts 12 frames later', async () => {
    const l = await lineUp(firstPrints, fingerprints(first.slice(12)), NONE);
    expect(l.offsetFrames).toBe(-12);
    allAgree(l);
  });

  it('lines up a darker, noisier picture', async () => {
    const r = rng(7);
    const second = first.map((f) => f.map((v) => v * 0.8 + (r() - 0.5) * 16));
    const l = await lineUp(firstPrints, fingerprints([...logo(72), ...second]), NONE);
    expect(l.offsetFrames).toBe(72);
    allAgree(l);
  });

  it('lines up an opening with text over it, on scene timing', async () => {
    const second = first.map((f, i) => {
      if (i > 720) return f;
      const g = f.slice();
      for (let k = 40; k < 56; k++) g[k] = k % 2 === 0 ? 235 : 20;
      return g;
    });
    const l = await lineUp(firstPrints, fingerprints(second), NONE);
    expect(l.offsetFrames).toBe(0);
    allAgree(l);
    // Closeness is recorded and shows the text: the opening's windows are less close than the rest.
    expect(l.windows[0]!.closeness).toBeGreaterThan(l.windows[l.windows.length - 1]!.closeness);
  });

  it('refuses a second episode with 96 frames cut out of the middle, naming the time', async () => {
    const cutAt = FRAMES / 2;
    const second = [...first.slice(0, cutAt), ...first.slice(cutAt + 96)];
    const e = await errorOf(() => lineUp(firstPrints, fingerprints(second), NONE));
    expect(e.code).toBe('differs');
    const cutMs = (cutAt * 1000 * FPS_DEN) / FPS_NUM;
    expect(e.atMs).toBeDefined();
    expect(Math.abs(e.atMs! - cutMs)).toBeLessThanOrEqual(60_000);
    const s = Math.floor(e.atMs! / 1000);
    expect(e.message).toBe(`The USBD episode differs from the JPBD one around ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}.`);
  });

  for (const share of [0.3, 0.7]) {
    it(`names where the pictures part for a cut ${share * 100}% into the episode`, async () => {
      const cutAt = Math.round(FRAMES * share);
      const second = [...first.slice(0, cutAt), ...first.slice(cutAt + 96)];
      const e = await errorOf(() => lineUp(firstPrints, fingerprints(second), NONE));
      expect(e.code).toBe('differs');
      expect(Math.abs(e.atMs! - (cutAt * 1000 * FPS_DEN) / FPS_NUM)).toBeLessThanOrEqual(60_000);
    });
  }

  it('excuses a cut inside an excused range', async () => {
    const cutAt = FRAMES / 2;
    const second = [...first.slice(0, cutAt), ...first.slice(cutAt + 96)];
    const l = await lineUp(firstPrints, fingerprints(second), { excused: [{ fromFrame: cutAt - 60, toFrame: FRAMES }], labels: LABELS });
    expect(l.offsetFrames).toBe(0);
    expect(l.windows.some((w) => !w.agrees)).toBe(true);
  });

  it('excuses the first and last two minutes', async () => {
    expect(EXCUSED_EDGE_MS).toBe(120_000);
    // A different picture over the last 100 s only: those windows disagree, nothing is refused.
    const tail = Math.round((100_000 * FPS_NUM) / FPS_DEN / 1000);
    const second = [...first.slice(0, FRAMES - tail), ...rawEpisode(99, tail)];
    const l = await lineUp(firstPrints, fingerprints(second), NONE);
    expect(l.offsetFrames).toBe(0);
    expect(l.windows[l.windows.length - 1]!.agrees).toBe(false);
  });

  it('windows cover the whole first episode in order', async () => {
    const l = await lineUp(firstPrints, fingerprints(first), NONE);
    expect(l.windows[0]!.fromFrame).toBe(0);
    expect(l.windows[l.windows.length - 1]!.toFrame).toBe(FRAMES);
    for (let i = 1; i < l.windows.length; i++) expect(l.windows[i]!.fromFrame).toBe(l.windows[i - 1]!.toFrame);
  });

  it('refuses another frame rate', async () => {
    const e = await errorOf(() => lineUp(firstPrints, fingerprints(first, 1000), NONE));
    expect(e.code).toBe('frame-rate');
    expect(e.message).toContain('USBD');
  });

  it('refuses an unrelated picture', async () => {
    const e = await errorOf(() => lineUp(firstPrints, fingerprints(rawEpisode(2)), NONE));
    expect(e.code).toBe('no-match');
    expect(e.message).toContain('USBD');
    expect(e.message).toContain('JPBD');
  });
});

describe('checkLineUpLength', () => {
  const video = { fpsNum: FPS_NUM, fpsDen: FPS_DEN };
  const threeHours = Math.floor((3 * 3600 * FPS_NUM) / FPS_DEN);

  it('passes an episode of up to three hours', () => {
    expect(() => checkLineUpLength({ frameCount: threeHours, video })).not.toThrow();
  });

  it('refuses a longer one before anything is decoded', () => {
    let error: unknown;
    try {
      checkLineUpLength({ frameCount: threeHours + 1, video });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(LineUpError);
    expect((error as LineUpError).code).toBe('too-long');
    expect((error as LineUpError).message).toBe('The episode is too long to line up (over 3 hours).');
  });
});

describe('normaliseFingerprint', () => {
  it('subtracts the mean and divides by the spread', () => {
    const f = [...normaliseFingerprint(Uint8Array.from([10, 20, 30, 40]))].map((v) => v / FINGERPRINT_SCALE);
    const mean = f.reduce((a, b) => a + b, 0) / f.length;
    const variance = f.reduce((a, b) => a + b * b, 0) / f.length;
    expect(mean).toBeCloseTo(0, 6);
    expect(variance).toBeCloseTo(1, 2);
  });

  it('keeps a signed byte a value, clamping past about four standard deviations', () => {
    const values = new Uint8Array(400).fill(100);
    values[0] = 255;
    const f = normaliseFingerprint(values);
    expect(f).toBeInstanceOf(Int8Array);
    expect(f[0]).toBe(127);
    expect(f[1]).toBe(Math.round(((100 - 100.3875) / Math.sqrt(((255 - 100.3875) ** 2 + 399 * 0.3875 ** 2) / 400)) * FINGERPRINT_SCALE));
  });

  it('leaves a flat frame all zeros', () => {
    expect([...normaliseFingerprint(new Uint8Array(16).fill(16))]).toEqual(new Array(16).fill(0));
  });
});

describe('LineUpCache', () => {
  const a = { discKey: 'disc-a', playlistId: '00000', spec: { from: 1, to: 2 } };
  const b = { discKey: 'disc-b', playlistId: '00001', spec: { from: 3, to: null } };

  it('keys a pair of episodes by a sha1 that changes with either side', () => {
    expect(lineUpKey(a, b, [])).toMatch(/^[0-9a-f]{40}$/);
    expect(lineUpKey(a, b, [])).toBe(lineUpKey({ ...a }, { ...b }, []));
    expect(lineUpKey(a, b, [])).not.toBe(lineUpKey(b, a, []));
    expect(lineUpKey(a, b, [])).not.toBe(lineUpKey(a, { ...b, spec: { from: 3, to: 4 } }, []));
  });

  it('changes the key with the excused ranges and the line-up version', () => {
    const opening = [{ fromFrame: 0, toFrame: 2158 }];
    expect(lineUpKey(a, b, opening)).not.toBe(lineUpKey(a, b, []));
    expect(lineUpKey(a, b, opening)).not.toBe(lineUpKey(a, b, [{ fromFrame: 0, toFrame: 2159 }]));
    expect(LINE_UP_VERSION).toBeGreaterThanOrEqual(2);
    const sides = (s: { discKey: string; playlistId: string; spec: { from: number; to: number | null } }): unknown[] => [s.discKey, s.playlistId, s.spec.from, s.spec.to];
    const unversioned = createHash('sha1').update(JSON.stringify([sides(a), sides(b)])).digest('hex');
    expect(lineUpKey(a, b, [])).not.toBe(unversioned);
  });

  it('keeps a line-up under <data>/lineups/<key>.json', async () => {
    const data = await mkdtemp(join(tmpdir(), 'lineup-cache-'));
    try {
      const cache = new LineUpCache(data);
      const key = lineUpKey(a, b, []);
      expect(await cache.get(key)).toBeNull();
      const l: LineUpResult = { offsetFrames: -12, windows: [{ fromFrame: 0, toFrame: 1439, agrees: true, closeness: 0.25 }] };
      await cache.put(key, l);
      expect(await cache.get(key)).toEqual(l);
      expect(JSON.parse(await readFile(join(data, 'lineups', `${key}.json`), 'utf8'))).toEqual(l);
    } finally {
      await rm(data, { recursive: true, force: true });
    }
  });

  it('reads an unreadable file as no line-up', async () => {
    const data = await mkdtemp(join(tmpdir(), 'lineup-cache-'));
    try {
      const key = lineUpKey(a, b, []);
      await mkdir(join(data, 'lineups'));
      await writeFile(join(data, 'lineups', `${key}.json`), '{"offsetFrames":');
      expect(await new LineUpCache(data).get(key)).toBeNull();
    } finally {
      await rm(data, { recursive: true, force: true });
    }
  });
});
