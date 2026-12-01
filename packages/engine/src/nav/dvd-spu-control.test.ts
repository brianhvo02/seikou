// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODING_DVD_SUBPICTURE, dvdPlaylists } from '@seikou/dvd/model';
import { openDvd } from '@seikou/dvd/open-dvd';
import { parsePci } from '@seikou/dvd/ps/nav';
import { PsReader } from '@seikou/dvd/ps/ps-reader';
import { ycrcbToRgba } from '@seikou/pg/palette';
import { PSR, RegisterFile } from '../hdmv/registers';
import { DvdSpuControl } from './dvd-spu-control';
import { PgStreamControl } from './subtitles';

const root = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd');
const file = (path: string): Uint8Array => new Uint8Array(readFileSync(resolve(root, path)));
const vob = file('VIDEO_TS/VTS_01_1.VOB');

/**
 * Title 1's subpicture units on the playlist's time line: each cell's times counted from its first VOBU's start time,
 * as the DVD pipeline puts them (cells 1-2 are the first VOB's time stamps, 3-4 the second's, from 4 s).
 */
async function fixtureUnits(): Promise<Array<{ data: Uint8Array; ptsUs: number }>> {
  const reader = new PsReader(async (_p, offset, length) => vob.slice(offset, offset + length), [{ path: 'v', size: vob.length }]);
  const out: Array<{ data: Uint8Array; ptsUs: number }> = [];
  let base: number | null = null;
  let prev: number | null = null;
  let cellStartUs = 0;
  for await (const u of reader.units(0, vob.length / 2048 - 1)) {
    if (u.kind === 'nav' && u.substream === 0) {
      const ptm = parsePci(u.data).vobuStartPtm;
      if (base === null) base = ptm;
      else if (prev !== null && ptm < prev) {
        // the second VOB's time stamps restart: its cells count from 4 s
        base = ptm;
        cellStartUs = 4_000_000;
      }
      prev = ptm;
    }
    if (u.kind === 'subpicture' && u.substream === 0x20 && base !== null) out.push({ data: u.data, ptsUs: cellStartUs + Math.round(((u.pts! - base) * 1000) / 90) });
  }
  return out;
}

async function clut() {
  const dvd = await openDvd(async (p) => file(p));
  return dvd.titleSets[0]!.pgcs[0]!.pgc.clut;
}

function setup(display = true, palette?: Awaited<ReturnType<typeof clut>>) {
  let flag = display;
  const spu = new DvdSpuControl({ displayFlag: () => flag, clutAt: () => palette ?? null }, { width: 720, height: 480 });
  return { spu, setFlag: (v: boolean) => (flag = v) };
}

/** The plane's T (alpha) byte at (x, y). */
function alpha(spu: DvdSpuControl, x: number, y: number): number {
  return spu.plane.rgba({ x, y, w: 1, h: 1 })[3]!;
}

describe('DvdSpuControl', () => {
  it('draws the fixture subtitles at their times into a 720×480 BT.601 plane fitted to the video', async () => {
    const { spu } = setup(true, await clut());
    expect(spu.plane.width).toBe(720);
    expect(spu.plane.height).toBe(480);
    expect(spu.plane.matrix).toBe('bt601');
    expect(spu.plane.fitVideo).toBe(true);
    spu.setStream(0x20);
    for (const u of await fixtureUnits()) spu.push(u);
    expect(spu.decoded).toBe(2);
    spu.tick(500_000);
    expect(spu.plane.hasContent).toBe(false);
    spu.tick(1_500_000);
    expect(spu.plane.hasContent).toBe(true);
    expect(alpha(spu, 360, 400)).toBeGreaterThan(0);
    expect(alpha(spu, 360, 345)).toBe(0);
    spu.tick(3_500_000);
    expect(spu.plane.hasContent).toBe(false);
    spu.tick(6_000_000);
    expect(alpha(spu, 360, 400)).toBeGreaterThan(0);
    expect(alpha(spu, 260, 345)).toBeGreaterThan(0);
    spu.tick(7_500_000);
    expect(spu.plane.hasContent).toBe(false);
  });

  it('follows the display flag, and shows a forced subpicture with it off', async () => {
    const { spu, setFlag } = setup(false, await clut());
    spu.setStream(0x20);
    const units = await fixtureUnits();
    spu.push(units[0]!);
    spu.tick(1_500_000);
    expect(spu.plane.hasContent).toBe(false);
    setFlag(true);
    spu.tick(1_600_000);
    expect(spu.plane.hasContent).toBe(true);
    setFlag(false);
    spu.tick(1_700_000);
    expect(spu.plane.hasContent).toBe(false);
    // the same unit with its start command made a forced start (FSTA_DSP)
    const forced = units[0]!.data.slice();
    const cmdPos = (forced[2]! << 8) | forced[3]!;
    expect(forced[cmdPos + 4]).toBe(0x01);
    forced[cmdPos + 4] = 0x00;
    spu.push({ data: forced, ptsUs: units[0]!.ptsUs });
    spu.tick(1_800_000);
    expect(spu.plane.hasContent).toBe(true);
  });

  it('shows the subtitle a seek lands in from what it decoded before, as the read after a seek begins past its unit', async () => {
    const { spu } = setup(true, await clut());
    spu.setStream(0x20);
    const units = await fixtureUnits();
    spu.push(units[0]!);
    spu.tick(1_200_000);
    spu.tick(4_000_000);
    expect(spu.plane.hasContent).toBe(false);
    spu.seek();
    spu.tick(2_000_000);
    expect(spu.plane.hasContent).toBe(true);
    // the same unit read again is not counted twice
    spu.push(units[0]!);
    expect(spu.decoded).toBe(1);
  });

  it('forgets everything when the stream changes', async () => {
    const { spu } = setup(true, await clut());
    spu.setStream(0x20);
    spu.push((await fixtureUnits())[0]!);
    spu.tick(1_500_000);
    spu.setStream(0x21);
    expect(spu.plane.hasContent).toBe(false);
    spu.tick(1_600_000);
    expect(spu.plane.hasContent).toBe(false);
    expect(spu.stream).toBe(0x21);
  });

  it('recolours the pixels inside a highlight rectangle with its colours and contrast', async () => {
    const palette = await clut();
    const { spu } = setup(true, palette);
    spu.setStream(0x20);
    spu.push((await fixtureUnits())[0]!);
    spu.tick(1_500_000);
    const before = spu.plane.rgba({ x: 300, y: 400, w: 1, h: 1 });
    expect(before[3]).toBeGreaterThan(0);
    // every colour index to CLUT entry 5, fully opaque
    spu.highlight({ x: 340, y: 390, w: 40, h: 20 }, [5, 5, 5, 5], [15, 15, 15, 15]);
    const inside = spu.plane.rgba({ x: 360, y: 400, w: 1, h: 1 });
    const outside = spu.plane.rgba({ x: 300, y: 400, w: 1, h: 1 });
    expect([...outside]).toEqual([...before]);
    const e = palette[5]!;
    const expected = new OverlayProbe(e).rgba();
    expect([...inside]).toEqual(expected);
    // a transparent pixel of the display inside the rectangle (outside its box) takes the highlight too
    spu.highlight(null);
    expect([...spu.plane.rgba({ x: 360, y: 400, w: 1, h: 1 })]).toEqual([...before]);
  });
});

describe('DvdSpuControl highlight on run boundaries', () => {
  // a 20×2 unit at (0, 0): each line 10 pixels of index 1 then 10 of index 2, all four indices opaque, colours 0-3
  const image = [0x29, 0x2a, 0x29, 0x2a];
  const cmdPos = 4 + image.length;
  const seq = [0, 0, cmdPos >> 8, cmdPos & 0xff, 0x01, 0x03, 0x32, 0x10, 0x04, 0xff, 0xff,
    0x05, 0x00, 0x00, 0x13, 0x00, 0x00, 0x01, 0x06, 0x00, 0x04, 0x00, 0x06, 0xff];
  const size = cmdPos + seq.length;
  const unit = new Uint8Array([size >> 8, size & 0xff, cmdPos >> 8, cmdPos & 0xff, ...image, ...seq]);
  // greys a step apart, so every CLUT entry has its own colour
  const greys = Array.from({ length: 16 }, (_, i) => ({ y: 16 + i * 12, cr: 128, cb: 128 }));
  const grey = (i: number): number => ycrcbToRgba({ ...greys[i]!, t: 255 }, 'bt601');

  function shown(): DvdSpuControl {
    const spu = new DvdSpuControl({ displayFlag: () => true, clutAt: () => greys }, { width: 720, height: 480 });
    spu.setStream(0x20);
    spu.push({ data: unit, ptsUs: 0 });
    spu.tick(10_000);
    return spu;
  }
  const row = (spu: DvdSpuControl, y: number): number[] => [...new Uint32Array(spu.plane.rgba({ x: 0, y, w: 20, h: 1 }).buffer)];

  it('draws the unit as decoded', () => {
    const spu = shown();
    for (const y of [0, 1]) expect(row(spu, y)).toEqual([...Array(10).fill(grey(1)), ...Array(10).fill(grey(2))]);
  });

  it('recolours a rectangle whose left edge is a run boundary, on every line', () => {
    const spu = shown();
    spu.highlight({ x: 10, y: 0, w: 10, h: 2 }, [5, 6, 7, 8], [15, 15, 15, 15]);
    for (const y of [0, 1]) expect(row(spu, y)).toEqual([...Array(10).fill(grey(1)), ...Array(10).fill(grey(7))]);
  });

  it('recolours a rectangle whose right edge is a run boundary, on every line', () => {
    const spu = shown();
    spu.highlight({ x: 0, y: 0, w: 10, h: 2 }, [5, 6, 7, 8], [15, 15, 15, 15]);
    for (const y of [0, 1]) expect(row(spu, y)).toEqual([...Array(10).fill(grey(6)), ...Array(10).fill(grey(2))]);
  });

  it('recolours a rectangle across the boundary, on the second line only', () => {
    const spu = shown();
    spu.highlight({ x: 5, y: 1, w: 10, h: 1 }, [5, 6, 7, 8], [15, 15, 15, 15]);
    expect(row(spu, 0)).toEqual([...Array(10).fill(grey(1)), ...Array(10).fill(grey(2))]);
    expect(row(spu, 1)).toEqual([...Array(5).fill(grey(1)), ...Array(5).fill(grey(6)), ...Array(5).fill(grey(7)), ...Array(5).fill(grey(2))]);
  });
});

/** One BT.601 pixel of a CLUT entry at full contrast, as the plane converts it. */
class OverlayProbe {
  constructor(private readonly e: { y: number; cr: number; cb: number }) {}
  rgba(): number[] {
    const p = new DvdSpuControl({ displayFlag: () => true, clutAt: () => null }, { width: 1, height: 1 }).plane;
    p.apply({ cmd: 'draw', pts: -1, x: 0, y: 0, w: 1, h: 1, palette: [{ ...this.e, t: 255 }], img: [{ len: 1, color: 0 }] });
    return [...p.rgba({ x: 0, y: 0, w: 1, h: 1 })];
  }
}

describe('PgStreamControl with a DVD subpicture stream', () => {
  it('lists DVD streams, demuxes their substream and draws them through the DVD control by PSR2', async () => {
    const dvd = await openDvd(async (p) => file(p));
    const item = dvdPlaylists(dvd).playlists.get('T01')!.playItems[0]!;
    expect(item.stn.pg[0]!.codingType).toBe(CODING_DVD_SUBPICTURE);
    const regs = new RegisterFile();
    const palette = await clut();
    const dvdSpu = new DvdSpuControl({ displayFlag: () => (regs.psrRead(PSR.PG_STREAM) >>> 31) === 1, clutAt: () => palette }, { width: 720, height: 480 });
    const pg = new PgStreamControl({ regs, isMasked: () => false, pidChanged: () => {}, dvdSpu });
    pg.playItemStarted(item, true);
    expect(pg.tracks()).toEqual([{ index: 1, language: 'eng' }]);
    expect(pg.pid).toBe(0x20);
    expect(pg.dvdSubpicture).toEqual({ substream: 0x20, decoded: 0, shown: false });
    expect(pg.select({ pg: 1 })).toBe(true);
    for (const u of await fixtureUnits()) pg.push(u);
    pg.tick(1_500_000);
    expect(pg.plane).toBe(dvdSpu.plane);
    expect(pg.plane.hasContent).toBe(true);
    expect(pg.dvdSubpicture).toEqual({ substream: 0x20, decoded: 2, shown: true });
    expect(pg.select('off')).toBe(true);
    pg.tick(1_600_000);
    expect(pg.plane.hasContent).toBe(false);
  });
});
