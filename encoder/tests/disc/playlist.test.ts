// SPDX-License-Identifier: LGPL-3.0-or-later
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { PlayListMark } from '@seikou/bdmv/mpls-parser';
import { bdmvRoot, chaptersFromMarks, listPlaylists, loadPlaylist, type PlaylistItem } from '../../src/disc/playlist';
import { fx } from '../paths';

const disc = fx('fixtures/disc1');

it('loads playlist 00000 with two items and four chapters', async () => {
  const p = await loadPlaylist(disc, '00000');
  expect(p.items.map((i) => [i.clipId, i.inTime45, i.outTime45, i.videoPid, i.audioPids])).toEqual([
    ['00001', 450000, 630000, 4113, [4352]],
    ['00002', 450000, 630000, 4113, [4352]],
  ]);
  expect(p.duration45).toBe(360000);
  expect(p.chapters.map((c) => [c.index, c.itemIndex, c.time45, c.start45])).toEqual([
    [1, 0, 450000, 0],
    [2, 0, 540000, 90000],
    [3, 1, 450000, 180000],
    [4, 1, 540000, 270000],
  ]);
  expect(p.items[0].m2tsPath).toMatch(/BDMV\/STREAM\/00001\.m2ts$/);
});

it('accepts the BDMV folder itself and lists playlists', async () => {
  expect(bdmvRoot(fx('fixtures/disc1/BDMV'))).toBe(bdmvRoot(fx('fixtures/disc1')));
  const list = await listPlaylists(disc);
  expect(list.map((l) => [l.id, l.duration45, l.clipIds])).toEqual([
    ['00000', 360000, ['00001', '00002']],
    ['00001', 180000, ['00002']],
  ]);
});

it('ignores link marks and marks outside the item', () => {
  const items = [{ index: 0, inTime45: 1000, outTime45: 5000 }] as PlaylistItem[];
  const marks = [
    { type: 2, playItemRef: 0, time: 2000 },
    { type: 1, playItemRef: 0, time: 9000 },
    { type: 1, playItemRef: 0, time: 3000 },
    { type: 1, playItemRef: 0, time: 3000 },
  ];
  expect(chaptersFromMarks(marks as PlayListMark[], items).map((c) => [c.time45, c.start45])).toEqual([
    [1000, 0],
    [3000, 2000],
  ]);
});

/** A copy of disc1's playlists and clip information in a temp folder, its BDMV path returned. */
function copyOfDisc1(): string {
  const dir = mkdtempSync(join(tmpdir(), 'seikou-backup-'));
  for (const folder of ['PLAYLIST', 'CLIPINF']) cpSync(join(disc, 'BDMV', folder), join(dir, 'BDMV', folder), { recursive: true });
  return dir;
}

it('reads a missing or damaged playlist or clip information file from BACKUP', async () => {
  const dir = copyOfDisc1();
  try {
    const bdmv = join(dir, 'BDMV');
    const whole = await loadPlaylist(disc, '00000');
    const listed = await listPlaylists(disc);
    mkdirSync(join(bdmv, 'BACKUP'));
    renameSync(join(bdmv, 'PLAYLIST'), join(bdmv, 'BACKUP', 'PLAYLIST'));
    mkdirSync(join(bdmv, 'BACKUP', 'CLIPINF'));
    renameSync(join(bdmv, 'CLIPINF', '00001.clpi'), join(bdmv, 'BACKUP', 'CLIPINF', '00001.clpi'));
    cpSync(join(bdmv, 'CLIPINF', '00002.clpi'), join(bdmv, 'BACKUP', 'CLIPINF', '00002.clpi'));
    writeFileSync(join(bdmv, 'CLIPINF', '00002.clpi'), 'not a clip');
    // no PLAYLIST folder at all: every playlist comes from BACKUP
    expect(await listPlaylists(dir)).toEqual(listed);
    const strip = (p: Awaited<ReturnType<typeof loadPlaylist>>): unknown => ({ ...p, discDir: '', items: p.items.map((i) => ({ ...i, m2tsPath: '' })) });
    expect(strip(await loadPlaylist(dir, '00000'))).toEqual(strip(whole));
    // a damaged playlist beside a good backup, and a backup of a playlist that reads
    mkdirSync(join(bdmv, 'PLAYLIST'));
    writeFileSync(join(bdmv, 'PLAYLIST', '00000.mpls'), 'not a playlist');
    cpSync(join(disc, 'BDMV', 'PLAYLIST', '00001.mpls'), join(bdmv, 'PLAYLIST', '00001.mpls'));
    writeFileSync(join(bdmv, 'BACKUP', 'PLAYLIST', '00001.mpls'), 'not a playlist');
    expect(await listPlaylists(dir)).toEqual(listed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("fails with the file's own error when its backup doesn't read either", async () => {
  const dir = copyOfDisc1();
  try {
    writeFileSync(join(dir, 'BDMV', 'PLAYLIST', '00000.mpls'), 'not a playlist');
    const own = await loadPlaylist(dir, '00000').catch((e: unknown) => String(e));
    mkdirSync(join(dir, 'BDMV', 'BACKUP', 'PLAYLIST'), { recursive: true });
    writeFileSync(join(dir, 'BDMV', 'BACKUP', 'PLAYLIST', '00000.mpls'), 'nor this');
    expect(await loadPlaylist(dir, '00000').catch((e: unknown) => String(e))).toBe(own);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
