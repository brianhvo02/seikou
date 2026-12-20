// SPDX-License-Identifier: LGPL-3.0-or-later
// Two releases of the same episodes, lined up by the service through real ffmpeg. disc-pair-jp holds two 300 s
// episodes in one play-all; disc-pair-us the same footage with a 72-frame logo before episode 1 and episode 2 (its own
// playlist) missing the first 12 frames; disc-pair-us-cut as disc-pair-us with frames cut from the middle of episode 2.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OtherReleaseLineUp, ReleasePair, ReleaseSide } from '@seikou/nas/nas-api';
import type { Catalogue } from '@seikou/titles/catalogue';
import type { DiscEntry } from '@seikou/nas/nas-api';
import { folderDiscSource } from '../levels/level-discs';
import { loadDisc } from '../levels/level-version';
import { OtherReleaseService, discSides } from './service';
import { LineUpStore } from './store';

const SYNTHETIC = join(import.meta.dirname, '../../../fixtures/synthetic');
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('two releases lined up through ffmpeg', () => {
  let dir: string;
  let svc: OtherReleaseService;
  let decodes = 0;
  const loads: string[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lineup-e2e-'));
    const real = discSides({
      disc: async (id) => {
        loads.push(id);
        return loadDisc(id, folderDiscSource(join(SYNTHETIC, id), { id, name: id } as DiscEntry));
      },
      ffmpegPath: 'ffmpeg',
      decode: 'software',
    });
    svc = new OtherReleaseService({
      store: new LineUpStore(dir, 1024 ** 3),
      sides: {
        plan: (side) => real.plan(side),
        fingerprint: (side, signal) => {
          decodes++;
          return real.fingerprint(side, signal);
        },
      },
      titles: { catalogue: () => ({ titles: [] }) as unknown as Catalogue },
      watched: () => new Map(),
      activity: { busy: () => false },
      busy: () => false,
    });
  });
  afterAll(() => {
    svc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pair = (number: number, own: ReleaseSide, other: ReleaseSide): ReleasePair => ({ titleId: 't', seasonId: 's', number, own, other, ownEdition: 'jp', otherEdition: 'us', otherLabel: 'USBD' });
  const lined = async (p: ReleasePair): Promise<OtherReleaseLineUp> => {
    svc.ask(p);
    await svc.idle();
    return svc.state(p);
  };
  const JP1: ReleaseSide = { discId: 'disc-pair-jp', playlistId: '00000', startS: 0, endS: 300 };
  const JP2: ReleaseSide = { discId: 'disc-pair-jp', playlistId: '00000', startS: 300, endS: 600 };

  it('finds the US episode 72 frames later, after its logo, from a stretch of each play-all', async () => {
    const answer = await lined(pair(1, JP1, { discId: 'disc-pair-us', playlistId: '00000', startS: 0, endS: 303 }));
    expect(answer).toMatchObject({ state: 'ready', fpsNum: 24000, fpsDen: 1001 });
    expect((answer as { offsetFrames: number }).offsetFrames).toBe(72);
    // a pair's whole job reads each disc's navigation files once
    expect(loads.sort()).toEqual(['disc-pair-jp', 'disc-pair-us']);
  }, 240_000);

  it('finds the US episode that is a playlist of its own 12 frames earlier', async () => {
    const answer = await lined(pair(2, JP2, { discId: 'disc-pair-us', playlistId: '00001' }));
    expect(answer.state).toBe('ready');
    expect((answer as { offsetFrames: number }).offsetFrames).toBe(-12);
  }, 240_000);

  it('refuses the release with a cut in the middle, saying where, and decodes the side it already has no more', async () => {
    const before = decodes;
    const answer = await lined(pair(2, JP2, { discId: 'disc-pair-us-cut', playlistId: '00000', startS: 303, endS: 598.5 }));
    expect(answer).toMatchObject({ state: 'refused', code: 'differs' });
    expect((answer as { atMs?: number }).atMs).toBeGreaterThan(0);
    expect(decodes - before).toBe(1);
  }, 240_000);
});
