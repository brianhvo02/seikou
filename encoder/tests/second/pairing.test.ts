// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DiscLabelStore } from '../../src/plan/disc-label';
import { EpisodeInfoStore, type EpisodeTitle } from '../../src/plan/episode-info';
import { findSecondSources } from '../../src/second/pairing';

const JP = `f.${'AB'.repeat(16)}`;
const US = `f.${'CD'.repeat(16)}`;
const US2 = `f.${'EF'.repeat(16)}`;
const title = (episode: number): EpisodeTitle => ({ title: { source: 'anilist', anilistId: 990001 }, episode, name: null });
const episodes = [{ index: 1, anilistId: 990001, episode: 5, extra: false }];

let dataDir: string;
let labels: DiscLabelStore;
let store: EpisodeInfoStore;
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'pairing-'));
  labels = new DiscLabelStore(dataDir);
  store = new EpisodeInfoStore(dataDir);
  await labels.save(JP, 'JPBD');
  await labels.save(US, 'USBD');
  await store.save(US, '00001', { chapterNames: {}, titles: { '1': title(5) }, groups: '1-3' });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const find = (over: Partial<Parameters<typeof findSecondSources>[0]> = {}) =>
  findSecondSources({ dataDir, discKey: JP, episodes, firstHasEnglish: false, hasEnglishAudio: async () => true, chapterCount: async () => 4, ...over });

describe('findSecondSources', () => {
  it('pairs the discs with different labels', async () => {
    expect(await find()).toEqual(new Map([[1, [{ discKey: US, playlistId: '00001', episodeSpec: '1-3', label: 'USBD' }]]]));
  });

  it('closes an open range with the chapter count', async () => {
    await store.save(US, '00001', { chapterNames: {}, titles: { '1': title(5) }, groups: '1-' });
    expect((await find({ chapterCount: async () => 6 })).get(1)).toEqual([{ discKey: US, playlistId: '00001', episodeSpec: '1-6', label: 'USBD' }]);
  });

  it('finds nothing for the same label, an unlabelled first disc or an unlabelled other disc', async () => {
    await labels.save(US, 'JPBD');
    expect((await find()).get(1)).toEqual([]);
    await labels.save(US, null);
    expect((await find()).get(1)).toEqual([]);
    await labels.save(US, 'USBD');
    await labels.save(JP, null);
    expect((await find()).size).toBe(0);
  });

  it('finds nothing when the first disc has English', async () => {
    expect((await find({ firstHasEnglish: true })).size).toBe(0);
  });

  it('skips a candidate without English audio', async () => {
    expect((await find({ hasEnglishAudio: async () => false })).get(1)).toEqual([]);
  });

  it('skips an extra and an episode with no number', async () => {
    const got = await find({
      episodes: [
        { index: 1, anilistId: 990001, episode: 5, extra: true },
        { index: 2, anilistId: 990001, episode: null, extra: false },
      ],
    });
    expect(got).toEqual(new Map([[1, []], [2, []]]));
  });

  it('one per disc', async () => {
    await store.save(US, '00002', { chapterNames: {}, titles: { '1': title(4), '2': title(5), '3': title(6) }, groups: '1-1,2-2,3-3' });
    const got = (await find()).get(1)!;
    expect(got).toEqual([{ discKey: US, playlistId: '00002', episodeSpec: '2-2', label: 'USBD' }]);
  });

  it('gives a source for each other disc', async () => {
    await labels.save(US2, 'EUBD');
    await store.save(US2, '00000', { chapterNames: {}, titles: { '1': title(5) }, groups: '1-2' });
    expect((await find()).get(1)!.map((s) => [s.discKey, s.label])).toEqual([[US, 'USBD'], [US2, 'EUBD']]);
  });
});
