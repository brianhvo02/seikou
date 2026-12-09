// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DiscLabelStore } from '../../src/plan/disc-label';
import { EpisodeInfoStore, type EpisodeTitle } from '../../src/plan/episode-info';
import { findEpisodeLocations } from '../../src/second/episode-index';

const JP = `f.${'AB'.repeat(16)}`;
const US = `f.${'CD'.repeat(16)}`;
const title = (episode: number, anilistId = 990001): EpisodeTitle => ({ title: { source: 'anilist', anilistId }, episode, name: null });

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'episode-index-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('findEpisodeLocations', () => {
  it('finds the episode on the other disc only and reports titled episodes per playlist', async () => {
    const store = new EpisodeInfoStore(dataDir);
    await new DiscLabelStore(dataDir).save(US, 'USBD');
    await store.save(JP, '00001', { chapterNames: {}, titles: { '1': title(5) }, groups: '1-3' });
    // A play-all playlist (no saved groups: inferred) and a single-episode one.
    await store.save(US, '00001', { chapterNames: {}, titles: { '1': title(4), '4': title(5), '7': title(6) } });
    await store.save(US, '00002', { chapterNames: {}, titles: { '1': title(5) }, groups: '1-3' });
    const asked: string[] = [];
    const found = await findEpisodeLocations({
      dataDir,
      anilistId: 990001,
      episode: 5,
      excludeDiscKey: JP,
      chapterCount: async (disc, playlist) => {
        asked.push(`${disc}/${playlist}`);
        return 9;
      },
    });
    expect(found).toEqual([
      { discKey: US, playlistId: '00001', spec: { from: 4, to: 6 }, titledEpisodes: 3 },
      { discKey: US, playlistId: '00002', spec: { from: 1, to: 3 }, titledEpisodes: 1 },
    ]);
    expect(asked).toEqual([`${US}/00001`]);
  });

  it('skips an extra with that title, other shows and other numbers', async () => {
    const store = new EpisodeInfoStore(dataDir);
    await store.save(US, '00001', {
      chapterNames: {},
      titles: { '1': title(5), '3': title(5, 990002), '5': title(6) },
      extras: { '1': 'NCOP1' },
      groups: '1-2,3-4,5-6',
    });
    const found = await findEpisodeLocations({ dataDir, anilistId: 990001, episode: 5, excludeDiscKey: JP, chapterCount: async () => 6 });
    expect(found).toEqual([]);
  });

  it('skips a file whose chapter count is unknown, and passes over disc.json and other names', async () => {
    const store = new EpisodeInfoStore(dataDir);
    await new DiscLabelStore(dataDir).save(US, 'USBD');
    await store.save(US, '00001', { chapterNames: {}, titles: { '1': title(5) } });
    expect(await findEpisodeLocations({ dataDir, anilistId: 990001, episode: 5, excludeDiscKey: JP, chapterCount: async () => null })).toEqual([]);
    expect(await findEpisodeLocations({ dataDir: join(dataDir, 'none'), anilistId: 990001, episode: 5, excludeDiscKey: JP, chapterCount: async () => 3 })).toEqual([]);
  });
});
