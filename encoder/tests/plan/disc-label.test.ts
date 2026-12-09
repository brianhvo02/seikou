// SPDX-License-Identifier: LGPL-3.0-or-later
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DiscLabelStore } from '../../src/plan/disc-label';
import { EpisodeInfoError } from '../../src/plan/episode-info';

const KEY = `f.${'AB'.repeat(16)}`;
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'disc-label-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('DiscLabelStore', () => {
  it('round-trips a label and removes it with null', async () => {
    const store = new DiscLabelStore(dataDir);
    expect(await store.read(KEY)).toBeNull();
    await store.save(KEY, 'USBD');
    expect(await store.read(KEY)).toBe('USBD');
    await store.save(KEY, null);
    expect(await store.read(KEY)).toBeNull();
    expect(existsSync(join(dataDir, 'chapters', KEY, 'disc.json'))).toBe(false);
    await store.save(KEY, null);
  });

  it('refuses a label with a space or over eight characters', async () => {
    const store = new DiscLabelStore(dataDir);
    await expect(store.save(KEY, 'US BD')).rejects.toThrow(EpisodeInfoError);
    await expect(store.save(KEY, 'ABCDEFGHI')).rejects.toMatchObject({ code: 'bad-info' });
    expect(await store.read(KEY)).toBeNull();
  });

  it('refuses a path that is not a disc key', async () => {
    const store = new DiscLabelStore(dataDir);
    await expect(store.save('../x', 'USBD')).rejects.toThrow(EpisodeInfoError);
    await expect(store.read('../x')).rejects.toThrow(EpisodeInfoError);
  });
});
