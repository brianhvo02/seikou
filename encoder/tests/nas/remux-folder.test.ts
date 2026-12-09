// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NasClient } from '../../src/nas/client';
import { pairWithNas } from '../../src/nas/pairing';
import { remuxFolders, remuxFolderStatus } from '../../src/nas/remux-folder';
import { startNasTestServer, type NasTestServer } from './nas-test-server';

describe('remux folder', () => {
  let nas: NasTestServer;
  let dataDir: string;

  const clientOf = async (server: NasTestServer): Promise<NasClient> => {
    await pairWithNas(dataDir, { code: await server.ownerCode(), base: server.base }, 'Seikou encoder on test');
    return (await NasClient.load(dataDir))!;
  };

  beforeAll(async () => {
    nas = await startNasTestServer({ discs: false, encodes: false, remuxes: true });
  });
  afterAll(async () => {
    await nas.close();
  });
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'encoder-remux-folder-'));
    return () => rmSync(dataDir, { recursive: true, force: true });
  });

  it('says a folder that is there is available, with its free bytes', async () => {
    const status = await remuxFolderStatus(await clientOf(nas));
    expect(status.configured).toBe(true);
    expect(status.available).toBe(true);
    expect(status.freeBytes).toBeGreaterThan(0);
  });

  it('lists the release folders and their files', async () => {
    mkdirSync(join(nas.remuxDir!, 'Lantern Road grp/Extras'), { recursive: true });
    writeFileSync(join(nas.remuxDir!, 'Lantern Road grp/Lantern Road - 01.mkv'), 'x');
    writeFileSync(join(nas.remuxDir!, 'Lantern Road grp/Extras/Creditless OP.mkv'), 'x');
    expect(await remuxFolders(await clientOf(nas))).toEqual([{ name: 'Lantern Road grp', files: ['Extras/Creditless OP.mkv', 'Lantern Road - 01.mkv'] }]);
  });

  it('says not configured for a NAS with no remux folder', async () => {
    const bare = await startNasTestServer({ discs: false, encodes: false });
    try {
      expect(await remuxFolderStatus(await clientOf(bare))).toEqual({ configured: false, available: false, freeBytes: null });
    } finally {
      await bare.close();
    }
  });

  it('says a folder that is away is configured and not available', async () => {
    const client = await clientOf(nas);
    const aside = `${nas.remuxDir!}-away`;
    renameSync(nas.remuxDir!, aside);
    try {
      expect(await remuxFolderStatus(client)).toEqual({ configured: true, available: false, freeBytes: null });
    } finally {
      renameSync(aside, nas.remuxDir!);
    }
  });
});
