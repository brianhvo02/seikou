// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DvdParseError, IfoBytes } from './reader';
import { parsePttSearch } from './tables';
import { bcdTimeUs } from './time';
import { parseVmg } from './vmg';
import { parseVts } from './vts';
import { openDvd } from '../open-dvd';
import { dvdPlaylists } from '../model';

const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');
const file = (name: string): Uint8Array => new Uint8Array(readFileSync(resolve(dir, name)));

/** One frame at 29.97 fps, in microseconds. */
const FRAME_NTSC = 1_001_000 / 30;

describe('BCD playback time', () => {
  it('reads hours, minutes, seconds and frames at 29.97 and 25 fps', () => {
    // 00:00:07:29 at 29.97 (rate bits 11): 7 * 30 + 29 = 239 frames of non-drop timecode.
    expect(bcdTimeUs(new Uint8Array([0x00, 0x00, 0x07, 0xc0 | 0x29]))).toBeCloseTo(239 * FRAME_NTSC, 0);
    // An illegal rate (bits 00) reads whole seconds.
    expect(bcdTimeUs(new Uint8Array([0x00, 0x00, 0x05, 0x10]))).toBe(5_000_000);
    // 01:02:03, 12 frames at 25 (rate bits 01).
    expect(bcdTimeUs(new Uint8Array([0x01, 0x02, 0x03, 0x40 | 0x12]))).toBe((3600 + 120 + 3) * 1_000_000 + 12 * 40_000);
    expect(bcdTimeUs(new Uint8Array([0, 0, 0, 0]))).toBe(0);
  });
});

describe('the synthetic DVD', () => {
  const vmg = parseVmg(file('VIDEO_TS.IFO'));
  const vts1 = parseVts(file('VTS_01_0.IFO'));
  const vts2 = parseVts(file('VTS_02_0.IFO'));

  it('lists two titles in two title sets', () => {
    expect(vmg.titleSetCount).toBe(2);
    expect(vmg.titles).toHaveLength(2);
    expect(vmg.titles.map((t) => [t.vtsNumber, t.vtsTitleNumber, t.chapterCount, t.angleCount])).toEqual([
      [1, 1, 3, 1],
      [2, 1, 1, 1],
    ]);
  });

  it('has a first-play PGC that jumps to the VMG menu', () => {
    const fp = vmg.firstPlayPgc;
    expect(fp).not.toBeNull();
    expect(fp?.cells).toHaveLength(0);
    expect(fp?.preCommands).toHaveLength(1);
    expect([...(fp?.preCommands[0] ?? [])]).toEqual([0x30, 0x06, 0x00, 0x01, 0x00, 0xc0, 0x00, 0x00]);
  });

  it('has one VMG menu language unit with a still title-menu PGC', () => {
    expect(vmg.menuUnits).toHaveLength(1);
    const unit = vmg.menuUnits[0];
    expect(unit?.pgcs.length).toBeGreaterThanOrEqual(1);
    const menu = unit?.pgcs.find((p) => p.entry && p.menuType === 'title');
    expect(menu).toBeDefined();
    expect(menu?.pgc.cells.length).toBeGreaterThanOrEqual(1);
    expect(menu?.pgc.cells[0]?.stillTime).toBe(255);
    expect(menu?.pgc.clut).toHaveLength(16);
    expect(vmg.menuAttributes.video.aspect).toBe('16:9');
    expect(vmg.menuAttributes.subpictureCount).toBe(1);
  });

  it('reads title 1: 3 chapters, 4 cells, AC-3 then LPCM, an en subpicture', () => {
    expect(vts1.titles).toHaveLength(1);
    expect(vts1.titles[0]).toEqual([
      { pgcn: 1, pgn: 1 },
      { pgcn: 1, pgn: 2 },
      { pgcn: 1, pgn: 3 },
    ]);
    expect(vts1.pgcs).toHaveLength(1);
    const entry = vts1.pgcs[0];
    expect(entry?.entry).toBe(true);
    expect(entry?.titleNumber).toBe(1);
    const pgc = entry!.pgc;
    expect(pgc.programs).toEqual([1, 2, 4]);
    expect(pgc.playbackTimeUs).toBeCloseTo(239 * FRAME_NTSC, 0);
    expect(pgc.cells.map((c) => [c.firstSector, c.lastSector])).toEqual([
      [0, 440],
      [441, 676],
      [677, 983],
      [984, 1379],
    ]);
    // Cell ends: the 4 s file boundary and the 8 s end within a frame; dvdauthor moves the chapter cuts at about 3 s
    // and 6 s to the GOP start before them, so those are within three frames.
    let at = 0;
    const ends = pgc.cells.map((c) => (at += c.playbackTimeUs));
    const near = (us: number, s: number, frames: number): void => expect(Math.abs(us - s * 1_000_000)).toBeLessThanOrEqual(frames * FRAME_NTSC + 1);
    near(ends[0]!, 3, 3);
    near(ends[1]!, 4, 1);
    near(ends[2]!, 6, 3);
    near(ends[3]!, 8, 1);
    expect(Math.abs(ends[3]! - pgc.playbackTimeUs)).toBeLessThanOrEqual(1);
    expect(pgc.postCommands).toHaveLength(1);
    expect(pgc.cellPositions.map((p) => p.cellId)).toHaveLength(4);

    expect(vts1.attributes.video).toMatchObject({ coding: 'mpeg2', system: 'ntsc', aspect: '16:9', width: 720, height: 480 });
    expect(vts1.attributes.audio.map((a) => [a.coding, a.language, a.channels, a.sampleRate])).toEqual([
      ['ac3', 'en', 2, 48000],
      ['lpcm', 'en', 2, 48000],
    ]);
    expect(vts1.attributes.audio[1]?.bitsPerSample).toBe(16);
    expect(vts1.attributes.subpictures.map((s) => s.language)).toEqual(['en']);
    expect(pgc.audioControl[0]).toEqual({ available: true, stream: 0 });
    // The decoding stream number counts within a coding: AC-3 0x80 and LPCM 0xA0 are both stream 0.
    expect(pgc.audioControl[1]).toEqual({ available: true, stream: 0 });
    expect(pgc.audioControl[2]?.available).toBe(false);
    expect(pgc.subpictureControl[0]?.available).toBe(true);
    expect(pgc.subpictureControl).toHaveLength(32);
  });

  it('reads the address tables of title 1', () => {
    expect(vts1.cellAddresses.length).toBeGreaterThanOrEqual(4);
    expect(vts1.cellAddresses[0]?.startSector).toBe(0);
    expect(vts1.cellAddresses.at(-1)?.lastSector).toBe(1379);
    expect(vts1.vobuAddresses.length).toBeGreaterThan(4);
    expect(vts1.vobuAddresses[0]).toBe(0);
    expect([...vts1.vobuAddresses].every((s, i, a) => i === 0 || s > a[i - 1]!)).toBe(true);
    expect(vts1.timeMaps).toHaveLength(1);
  });

  it('reads title 2: an LPCM and an MPEG audio stream, no subpictures', () => {
    expect(vts2.titles[0]).toHaveLength(1);
    expect(vts2.pgcs[0]?.pgc.cells).toHaveLength(1);
    expect(vts2.attributes.audio.map((a) => a.coding)).toEqual(['lpcm', 'mpeg1']);
    expect(vts2.attributes.subpictures).toHaveLength(0);
  });

  it('opens the disc through a read function', async () => {
    const reads: string[] = [];
    const dvd = await openDvd(async (path) => {
      reads.push(path);
      return file(path.replace(/^VIDEO_TS\//, ''));
    });
    expect(dvd.vmg.titles).toHaveLength(2);
    expect(dvd.titleSets).toHaveLength(2);
    expect(dvd.titleSets[1]?.attributes.audio[0]?.coding).toBe('lpcm');
    expect(reads).toEqual(['VIDEO_TS/VIDEO_TS.IFO', 'VIDEO_TS/VTS_01_0.IFO', 'VIDEO_TS/VTS_02_0.IFO']);
  });
});

describe('robustness', () => {
  it('throws DvdParseError for a truncated or foreign IFO', () => {
    const vmg = file('VIDEO_TS.IFO');
    const vts = file('VTS_01_0.IFO');
    for (const n of [0, 12, 0x100, 0x400, 0x900, 2048 * 3]) {
      expect(() => parseVmg(vmg.subarray(0, n)), `VMG cut at ${n}`).toThrow(DvdParseError);
      expect(() => parseVts(vts.subarray(0, n)), `VTS cut at ${n}`).toThrow(DvdParseError);
    }
    expect(() => parseVts(vmg)).toThrow(DvdParseError);
    expect(() => parseVmg(new Uint8Array(4096))).toThrow(DvdParseError);
  });

  it('reads the .BUP when the .IFO cannot be read or parsed', async () => {
    const reads: string[] = [];
    const dvd = await openDvd(async (path) => {
      reads.push(path);
      if (path === 'VIDEO_TS/VIDEO_TS.IFO') throw new Error('unreadable');
      if (path === 'VIDEO_TS/VTS_02_0.IFO') return new Uint8Array(100);
      return file(path.replace(/^VIDEO_TS\//, ''));
    });
    expect(dvd.titleSets).toHaveLength(2);
    expect(reads).toContain('VIDEO_TS/VIDEO_TS.BUP');
    expect(reads).toContain('VIDEO_TS/VTS_02_0.BUP');
    expect(reads).not.toContain('VIDEO_TS/VTS_01_0.BUP');
  });

  it('fails with DvdParseError when both copies fail', async () => {
    await expect(openDvd(async () => new Uint8Array(10))).rejects.toThrow(DvdParseError);
  });

  it('rejects with the read error itself when neither copy could be read (the source failed, not the disc)', async () => {
    const failure = new Error('the NAS did not answer');
    const opening = openDvd(async () => {
      throw failure;
    });
    await expect(opening).rejects.toBe(failure);
    const vtsUnread = openDvd(async (path) => {
      if (path.startsWith('VIDEO_TS/VTS_02_0.')) throw failure;
      return file(path.replace(/^VIDEO_TS\//, ''));
    });
    await expect(vtsUnread).rejects.toBe(failure);
  });

  it('leaves out a title set whose two copies are damaged, with a warning, and keeps the rest', async () => {
    const dvd = await openDvd(async (path) => (path.startsWith('VIDEO_TS/VTS_02_0.') ? new Uint8Array(100) : file(path.replace(/^VIDEO_TS\//, ''))));
    expect(dvd.titleSets).toHaveLength(2);
    expect(dvd.titleSets[0]).toBeDefined();
    expect(dvd.titleSets[1]).toBeUndefined();
    expect(dvd.warnings).toEqual([expect.stringContaining('Title set 2 is damaged')]);
    const { playlists, summaries } = dvdPlaylists(dvd);
    expect(summaries.map((s) => s.id)).toEqual(['T01']);
    expect(playlists.has('T02')).toBe(false);
  });

  it('refuses a VMG that counts no title sets, or more than 99, and reads the .BUP instead', async () => {
    for (const count of [0, 100]) {
      const bad = file('VIDEO_TS.IFO').slice();
      bad[0x3e] = count >> 8;
      bad[0x3f] = count & 0xff;
      expect(() => parseVmg(bad), `${count} title sets`).toThrow(DvdParseError);
      const reads: string[] = [];
      const dvd = await openDvd(async (path) => {
        reads.push(path);
        return path === 'VIDEO_TS/VIDEO_TS.IFO' ? bad : file(path.replace(/^VIDEO_TS\//, ''));
      });
      expect(dvd.titleSets).toHaveLength(2);
      expect(reads).toContain('VIDEO_TS/VIDEO_TS.BUP');
    }
  });
});

describe('menu language units', () => {
  it('gives a unit whose language code is not two letters the code xx, so its menu playlist ids are printable', () => {
    const bytes = file('VIDEO_TS.IFO').slice();
    const unitTable = new DataView(bytes.buffer).getUint32(0xc8) * 2048;
    bytes[unitTable + 8] = 0;
    bytes[unitTable + 9] = 0;
    const vmg = parseVmg(bytes);
    expect(vmg.menuUnits[0]!.language).toBe('xx');
    const ids = [...dvdPlaylists({ vmg, titleSets: [] }).playlists.keys()].filter((id) => id.startsWith('M'));
    expect(ids).toEqual(['Mxx-1']);
  });
});

describe('chapters that point outside their title set', () => {
  /** A copy of VTS_01_0.IFO and the byte offset of its PTT search table. */
  const vtsWithPtt = (): { bytes: Uint8Array; ptt: number } => {
    const bytes = file('VTS_01_0.IFO').slice();
    const view = new DataView(bytes.buffer);
    return { bytes, ptt: view.getUint32(0xc8) * 2048 };
  };

  it('truncates a title at the first chapter whose program does not exist', () => {
    const { bytes, ptt } = vtsWithPtt();
    const view = new DataView(bytes.buffer);
    const entries = ptt + view.getUint32(ptt + 8);
    view.setUint16(entries + 4 + 2, 9); // the second chapter enters program 9 of 3
    expect(parseVts(bytes).titles[0]).toEqual([{ pgcn: 1, pgn: 1 }]);
    view.setUint16(entries + 2, 9); // now the first one does too
    expect(parseVts(bytes).titles[0]).toEqual([]);
  });

  it('truncates a title at the first chapter whose PGC does not exist', () => {
    const { bytes, ptt } = vtsWithPtt();
    const view = new DataView(bytes.buffer);
    const entries = ptt + view.getUint32(ptt + 8);
    view.setUint16(entries + 8, 5); // the third chapter names PGC 5 of 1
    expect(parseVts(bytes).titles[0]).toEqual([
      { pgcn: 1, pgn: 1 },
      { pgcn: 1, pgn: 2 },
    ]);
  });

  it('keeps a title whose chapter list lies outside the table, with no chapters, instead of failing the IFO', () => {
    const { bytes, ptt } = vtsWithPtt();
    new DataView(bytes.buffer).setUint32(ptt + 8, 0xfff0);
    const vts = parseVts(bytes);
    expect(vts.titles).toEqual([[]]);
    expect(vts.pgcs).toHaveLength(1);
  });

  /** A PTT search table: the title offsets given, then the five chapters (PGC 1, programs 1 to 5) from byte 20. */
  const pttTable = (offsets: number[]): IfoBytes => {
    const bytes = new Uint8Array(40);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, offsets.length);
    view.setUint32(4, 39);
    offsets.forEach((o, i) => view.setUint32(8 + i * 4, o));
    for (let p = 0; p < 5; p++) {
      view.setUint16(20 + p * 4, 1);
      view.setUint16(22 + p * 4, p + 1);
    }
    return new IfoBytes(bytes);
  };
  const programs = (ptts: { pgn: number }[]): number[] => ptts.map((p) => p.pgn);

  it('bounds each title at the next higher offset when the offsets are out of order', () => {
    // title 1's chapters start at 28 (programs 3), title 2's at 20 (programs 1 and 2), title 3's at 32 (programs 4, 5)
    expect(parsePttSearch(pttTable([28, 20, 32]), 0).map(programs)).toEqual([[3], [1, 2], [4, 5]]);
  });

  it('gives no chapters to a title whose range is invalid, keeping the others', () => {
    // 4 lies inside the header; 38 leaves room for no whole chapter before the table's end
    expect(parsePttSearch(pttTable([20, 4, 38]), 0).map(programs)).toEqual([[1, 2, 3, 4], [], []]);
  });
});

