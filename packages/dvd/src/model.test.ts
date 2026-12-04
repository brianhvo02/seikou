// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pgc } from './ifo/pgc';
import type { Vmg } from './ifo/vmg';
import type { Vts } from './ifo/vts';
import { CODING_DVD_LPCM, CODING_DVD_SUBPICTURE, dvdMenuId, dvdPlaylists, dvdPlaylistTarget, dvdTitleCells, type Dvd, type DvdStreamEntry } from './model';
import { openDvd } from './open-dvd';

const dir = resolve(__dirname, '../../../fixtures/synthetic/disc-dvd');
const read = async (path: string): Promise<Uint8Array> => new Uint8Array(readFileSync(resolve(dir, path)));

describe('dvdPlaylists on the synthetic DVD', async () => {
  const dvd = await openDvd(read);
  const { playlists, summaries } = dvdPlaylists(dvd);

  it('makes one playlist per title, T01 and T02, and one per menu PGC with cells', () => {
    expect([...playlists.keys()]).toEqual(['T01', 'T02', 'Men-1']);
  });

  it('makes the VMG menu PGC a playlist of its one still cell, its subpicture in the stream table', () => {
    const menu = playlists.get('Men-1')!;
    expect(menu.playItems.map((p) => [p.clipId, p.stillMode])).toEqual([['M000001', 2]]);
    expect(menu.marks).toHaveLength(1);
    expect(menu.playItems[0]!.stn.pg.map((p) => p.pid)).toEqual([0x20]);
    const cells = dvdTitleCells(dvd, 'Men-1')!;
    expect(cells.domain).toBe('vmgm');
    expect(cells.vtsNumber).toBe(0);
    expect(cells.cells.map((c) => [c.pgcn, c.cellIndex, c.cell.stillTime])).toEqual([[1, 0, 255]]);
    expect(cells.cells[0]!.pgc).toBe(dvd.vmg.menuUnits[0]!.pgcs[0]!.pgc);
    // the first-play PGC has no cells: it only jumps to the menu
    expect(dvdTitleCells(dvd, 'FP')).toBeNull();
    expect(dvdTitleCells(dvd, 'Mfr-1')).toBeNull();
  });

  it('names menu playlists by domain, language and PGC', () => {
    expect(dvdMenuId(0, 'en', 1)).toBe('Men-1');
    expect(dvdMenuId(3, 'ja', 12)).toBe('V03Mja-12');
    expect(dvdPlaylistTarget('V03Mja-12')).toEqual({ kind: 'vtsm', vts: 3, language: 'ja', pgcn: 12 });
    expect(dvdPlaylistTarget('Men-1')).toEqual({ kind: 'vmgm', language: 'en', pgcn: 1 });
    expect(dvdPlaylistTarget('FP')).toEqual({ kind: 'fp' });
    expect(dvdPlaylistTarget('T07')).toEqual({ kind: 'title', title: 7 });
    expect(dvdPlaylistTarget('00001')).toBeNull();
  });

  it('gives title 1 a play item per cell, with seamless cells joined by condition 5', () => {
    const t1 = playlists.get('T01')!;
    expect(t1.playItems.map((p) => p.clipId)).toEqual(['V010001', 'V010002', 'V010003', 'V010004']);
    expect(t1.playItems.map((p) => p.connectionCondition)).toEqual([1, 5, 1, 5]);
    expect(t1.playItems.every((p) => p.inTime === 0 && p.stillMode === 0 && p.angleCount === 1)).toBe(true);
    const cells = dvd.titleSets[0]!.pgcs[0]!.pgc.cells;
    expect(t1.playItems.map((p) => p.outTime)).toEqual(cells.map((c) => Math.round((c.playbackTimeUs * 9) / 200)));
  });

  it("gives each title's cells in play item order, with their place in the PGC", () => {
    const t1 = dvdTitleCells(dvd, 'T01')!;
    const cells = dvd.titleSets[0]!.pgcs[0]!.pgc.cells;
    expect(t1.vtsNumber).toBe(1);
    expect(t1.cells.map((c) => [c.pgcn, c.cellIndex])).toEqual([[1, 0], [1, 1], [1, 2], [1, 3]]);
    expect(t1.cells.map((c) => c.cell.firstSector)).toEqual([0, 441, 677, 984]);
    expect(t1.cells[2]!.pgcStartUs).toBe(cells[0]!.playbackTimeUs + cells[1]!.playbackTimeUs);
    expect(dvdTitleCells(dvd, 'T02')!.vtsNumber).toBe(2);
    expect(dvdTitleCells(dvd, 'T03')).toBeNull();
    expect(dvdTitleCells(dvd, '00001')).toBeNull();
  });

  it('marks one chapter per PTT at its program entry cell', () => {
    const t1 = playlists.get('T01')!;
    expect(t1.marks.map((m) => [m.type, m.playItemRef, m.time])).toEqual([
      [1, 0, 0],
      [1, 1, 0],
      [1, 3, 0],
    ]);
    expect(playlists.get('T02')!.marks).toHaveLength(1);
  });

  it('fills the stream table: MPEG-2 480i at 29.97, AC-3 then DVD LPCM, a DVD subpicture', () => {
    const stn = playlists.get('T01')!.playItems[0]!.stn;
    expect(stn.video.map((v) => [v.codingType, v.format, v.rate, v.pid])).toEqual([[0x02, 1, 4, 0xe0]]);
    expect(stn.audio.map((a) => [a.codingType, a.pid, a.lang, (a as DvdStreamEntry).dvdStream])).toEqual([
      [0x81, 0x80, 'eng', 0],
      [CODING_DVD_LPCM, 0xa0, 'eng', 1],
    ]);
    expect(stn.pg.map((p) => [p.codingType, p.pid, p.lang, (p as DvdStreamEntry).dvdStream])).toEqual([[CODING_DVD_SUBPICTURE, 0x20, 'eng', 0]]);
    expect(CODING_DVD_LPCM).toBe(0x1_0010);
    expect(CODING_DVD_SUBPICTURE).toBe(0x1_0011);
    const t2 = playlists.get('T02')!.playItems[0]!.stn;
    // title 2's second track is MPEG audio, a stream of its own (0xC0), not a substream of private stream 1
    expect(t2.audio.map((a) => [a.codingType, a.pid])).toEqual([[CODING_DVD_LPCM, 0xa0], [0x03, 0xc0]]);
    expect(t2.pg).toEqual([]);
  });

  it('summarises the titles, the longest first', () => {
    expect(summaries.map((s) => [s.id, s.chapterCount, s.playable, s.looped])).toEqual([
      ['T01', 3, true, false],
      ['T02', 1, true, false],
    ]);
    expect(summaries[0]!.durationUs).toBeGreaterThan(7_900_000);
    expect(summaries[0]!.durationUs).toBeLessThan(8_000_000);
    expect(summaries[0]!.clipIds).toEqual(['V010001', 'V010002', 'V010003', 'V010004']);
    expect(summaries[0]!.missingPaths).toEqual([]);
  });
});

describe('titles that do not resolve', async () => {
  const dvd = await openDvd(read);

  it('drops a title whose chapters are gone and keeps the rest', () => {
    const vts1 = dvd.titleSets[0]!;
    const broken: Dvd = { ...dvd, titleSets: [{ ...vts1, titles: [[]] }, dvd.titleSets[1]!] };
    expect([...dvdPlaylists(broken).playlists.keys()].filter((k) => k.startsWith('T'))).toEqual(['T02']);
  });

  it('drops a title naming a title set the disc lacks', () => {
    const vmg: Vmg = { ...dvd.vmg, titles: [dvd.vmg.titles[0]!, { ...dvd.vmg.titles[1]!, vtsNumber: 7 }] };
    expect([...dvdPlaylists({ ...dvd, vmg }).playlists.keys()].filter((k) => k.startsWith('T'))).toEqual(['T01']);
  });
});

describe('many titles', () => {
  it('lists twenty titles of one title set, ids T01 to T20', async () => {
    const dvd = await openDvd(read);
    const vts2 = dvd.titleSets[1]!;
    const pgc: Pgc = vts2.pgcs[0]!.pgc;
    const titleSet: Vts = {
      ...vts2,
      titles: Array.from({ length: 20 }, (_, i) => [{ pgcn: i + 1, pgn: 1 }]),
      pgcs: Array.from({ length: 20 }, (_, i) => ({ entry: true, titleNumber: i + 1, parentalMask: 0, pgc })),
    };
    const vmg: Vmg = {
      ...dvd.vmg,
      titleSetCount: 1,
      titles: Array.from({ length: 20 }, (_, i) => ({ ...dvd.vmg.titles[1]!, vtsNumber: 1, vtsTitleNumber: i + 1 })),
    };
    const { playlists: all, summaries } = dvdPlaylists({ vmg, titleSets: [titleSet] });
    const playlists = new Map([...all].filter(([k]) => k.startsWith('T')));
    expect(playlists.size).toBe(20);
    expect([...playlists.keys()][19]).toBe('T20');
    expect(summaries).toHaveLength(20);
    expect(summaries.every((s) => s.playable && s.chapterCount === 1)).toBe(true);
    expect(summaries.map((s) => s.id)).toEqual([...playlists.keys()]);
  });
});
