// SPDX-License-Identifier: LGPL-3.0-or-later
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadPlaylist } from '../../src/disc/playlist';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { buildFingerprintScript, fingerprintEpisode, FINGERPRINT_HEIGHT, FINGERPRINT_WIDTH, type Fingerprints } from '../../src/second/fingerprint';
import { lineUp, LineUpError } from '../../src/second/lineup';
import { haveRemuxTools, remuxToolPaths } from '../helpers/tools';
import { fx } from '../paths';

// disc-pair-jp holds two 300 s episodes (chapters 1-2 and 3-4); disc-pair-us the same footage with a 72-frame logo
// before episode 1 and episode 2 missing the JP episode's first 12 frames; disc-pair-us-cut as disc-pair-us with 96
// frames cut from episode 2 at about 2:30 (scripts/make-remux-pair-discs.ts).

const CACHE = fx('../.cache/bestsource');
const LABELS = { first: 'JPBD', second: 'USBD' };

async function plans(disc: string): Promise<EpisodePlan[]> {
  const playlist = await loadPlaylist(fx(`../fixtures/synthetic/${disc}`), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  return planEpisodes(playlist, probes, parseEpisodeSpec('1-2,3-4', playlist.chapters.length), [], new Map());
}

describe('buildFingerprintScript', () => {
  it('slices as the video script does and resizes to 64x36 GRAY8', async () => {
    const [plan] = await plans('disc-pair-jp');
    const script = buildFingerprintScript(plan!, { cacheDir: '/c' });
    expect(script).toContain('core.bs.VideoSource(');
    expect(script).toContain(`parts.append(c[0:${plan!.frameCount}])`);
    expect(script).toContain(`width=${FINGERPRINT_WIDTH}, height=${FINGERPRINT_HEIGHT}, format=vs.GRAY8`);
  });
});

describe('fingerprintEpisode and its signal', () => {
  it('stops vspipe at once when aborted while the script is being written', async () => {
    const [plan] = await plans('disc-pair-jp');
    const dir = await mkdtemp(join(tmpdir(), 'fingerprint-abort-'));
    try {
      const vspipe = join(dir, 'vspipe');
      await writeFile(vspipe, '#!/bin/sh\nexec sleep 30\n');
      await chmod(vspipe, 0o755);
      const controller = new AbortController();
      const started = Date.now();
      const run = fingerprintEpisode(plan!, { vspipe }, join(dir, 'cache'), controller.signal);
      controller.abort(new Error('stopped'));
      await expect(run).rejects.toThrow('stopped');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe.skipIf(!haveRemuxTools)('fingerprints of the pair discs', () => {
  const vspipe = { vspipe: remuxToolPaths()?.vspipe ?? 'vspipe' };
  let jp: EpisodePlan[];
  const prints = new Map<string, Fingerprints>();
  const of = async (key: string, plan: EpisodePlan): Promise<Fingerprints> => {
    let f = prints.get(key);
    if (f === undefined) {
      f = await fingerprintEpisode(plan, vspipe, CACHE);
      prints.set(key, f);
    }
    return f;
  };

  beforeAll(async () => {
    jp = await plans('disc-pair-jp');
  });

  it('has one fingerprint per planned frame, each 64x36', async () => {
    const f = await of('jp1', jp[0]!);
    expect(f.frames.length).toBe(jp[0]!.frameCount);
    expect(f.frames[100]!.length).toBe(FINGERPRINT_WIDTH * FINGERPRINT_HEIGHT);
    expect(f.fpsNum / f.fpsDen).toBe(jp[0]!.video.fpsNum / jp[0]!.video.fpsDen);
  }, 120_000);

  it('lines US episode 1 up 72 frames later, after its logo', async () => {
    const [us1] = await plans('disc-pair-us');
    const l = await lineUp(await of('jp1', jp[0]!), await of('us1', us1!), { excused: [], labels: LABELS });
    expect(Math.abs(l.offsetFrames - 72)).toBeLessThanOrEqual(1);
  }, 240_000);

  it('lines US episode 2 up 12 frames earlier', async () => {
    const [, us2] = await plans('disc-pair-us');
    const l = await lineUp(await of('jp2', jp[1]!), await of('us2', us2!), { excused: [], labels: LABELS });
    expect(Math.abs(l.offsetFrames + 12)).toBeLessThanOrEqual(1);
  }, 240_000);

  it('refuses the cut US episode 2', async () => {
    const [, cut2] = await plans('disc-pair-us-cut');
    let error: unknown;
    try {
      await lineUp(await of('jp2', jp[1]!), await of('cut2', cut2!), { excused: [], labels: LABELS });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(LineUpError);
    expect((error as LineUpError).code).toBe('differs');
    // The cut is at JP frame 3612 (about 2:31), inside the one window between the excused edges.
    expect(Math.abs((error as LineUpError).atMs! - (3612 * 1001) / 24)).toBeLessThanOrEqual(60_000);
    expect((error as LineUpError).message).toMatch(/^The USBD episode differs from the JPBD one around \d:\d\d\.$/);
  }, 240_000);

  it('rejects a decode shorter than the plan, naming both counts', async () => {
    const long: EpisodePlan = { ...jp[0]!, frameCount: jp[0]!.frameCount + 5 };
    await expect(fingerprintEpisode(long, vspipe, CACHE)).rejects.toThrow(new RegExp(`${jp[0]!.frameCount}.*${jp[0]!.frameCount + 5}|${jp[0]!.frameCount + 5}.*${jp[0]!.frameCount}`));
  }, 120_000);
});
