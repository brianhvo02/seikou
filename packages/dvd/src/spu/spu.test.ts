// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseVts } from '../ifo/vts';
import { parsePci } from '../ps/nav';
import { PsReader, type PsUnit } from '../ps/ps-reader';
import { decodeSpu, type SpuDisplay } from './spu-decoder';

const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');
const vob = new Uint8Array(readFileSync(resolve(dir, 'VTS_01_1.VOB')));
const vts = parseVts(new Uint8Array(readFileSync(resolve(dir, 'VTS_01_0.IFO'))));
const clut = vts.pgcs[0]!.pgc.clut;

async function units(): Promise<PsUnit[]> {
  const reader = new PsReader(async (_p, offset, length) => vob.slice(offset, offset + length), [{ path: 'VTS_01_1.VOB', size: statSync(resolve(dir, 'VTS_01_1.VOB')).size }]);
  const out: PsUnit[] = [];
  for await (const u of reader.units(0, vob.length / 2048 - 1)) out.push(u);
  return out;
}

/** The display's colour indices (0 to 3) as rows of plane pixels. */
function pixels(d: SpuDisplay): number[][] {
  const rows: number[][] = [];
  let row: number[] = [];
  for (const e of d.img) {
    if (e.len === 0) {
      rows.push(row);
      row = [];
      continue;
    }
    for (let i = 0; i < e.len; i++) row.push(e.color);
  }
  return rows;
}

/** The palette entry shown at plane pixel (x, y), or null outside the display. */
function at(d: SpuDisplay, x: number, y: number): { y: number; t: number } | null {
  const c = pixels(d)[y - d.y]?.[x - d.x];
  return c === undefined ? null : d.palette[c]!;
}

describe('decodeSpu on the fixture', () => {
  it('decodes both subtitles of title 1: their rectangles, pixels and times', async () => {
    const all = await units();
    const subs = all.filter((u) => u.kind === 'subpicture' && u.substream === 0x20);
    expect(subs).toHaveLength(2);
    const navs = all.filter((u) => u.kind === 'nav' && u.substream === 0);

    const first = decodeSpu(subs[0]!.data, clut)!;
    expect(first).not.toBeNull();
    expect(first.forced).toBe(false);
    // a 320×40 box at (200, 380)
    expect(first.x).toBeLessThanOrEqual(200);
    expect(first.y).toBeLessThanOrEqual(380);
    expect(first.x + first.width).toBeGreaterThanOrEqual(520);
    expect(first.y + first.height).toBeGreaterThanOrEqual(420);
    const rows = pixels(first);
    expect(rows).toHaveLength(first.height);
    for (const r of rows) expect(r).toHaveLength(first.width);
    expect(at(first, 360, 400)!.t).toBeGreaterThan(0);
    expect(at(first, 360, 400)!.y).toBeGreaterThan(180); // white
    expect(at(first, 201, 381)!.t).toBeGreaterThan(0); // both fields: an odd and an even line
    expect(at(first, 201, 382)!.t).toBeGreaterThan(0);
    if (first.y < 370) expect(at(first, 360, first.y)!.t).toBe(0);
    // shown from about 1 s to about 3 s of the cell, which starts at the first VOBU's start time
    const base = parsePci(navs[0]!.data).vobuStartPtm;
    const startMs = (subs[0]!.pts! - base) / 90 + first.startUs / 1000;
    expect(startMs).toBeGreaterThan(900);
    expect(startMs).toBeLessThan(1100);
    expect(first.stopUs).not.toBeNull();
    expect((first.stopUs! - first.startUs) / 1000).toBeGreaterThan(1900);
    expect((first.stopUs! - first.startUs) / 1000).toBeLessThan(2100);

    // a 400×40 box at (160, 380) under a 200×30 box at (160, 330), for about 2 s
    const second = decodeSpu(subs[1]!.data, clut)!;
    expect(at(second, 360, 400)!.t).toBeGreaterThan(0);
    expect(at(second, 260, 345)!.t).toBeGreaterThan(0);
    const right = at(second, 500, 345);
    expect(right === null || right.t === 0).toBe(true);
    expect((second.stopUs! - second.startUs) / 1000).toBeGreaterThan(1900);
    expect((second.stopUs! - second.startUs) / 1000).toBeLessThan(2100);
  });

  it('gives the palette from the CLUT entries the colour command names, with the contrast as alpha', async () => {
    const sub = (await units()).find((u) => u.kind === 'subpicture')!;
    const d = decodeSpu(sub.data, clut)!;
    d.colors.forEach((c, i) => {
      const e = clut[c]!;
      expect(d.palette[i]).toEqual({ y: e.y, cr: e.cr, cb: e.cb, t: d.contrast[i]! * 17 });
    });
  });
});

/** A unit with one control sequence (`commands`), the image's two fields at the given offsets. */
function unit(image: number[], commands: number[]): Uint8Array {
  const cmdPos = 4 + image.length;
  const seq = [0, 0, cmdPos >> 8, cmdPos & 0xff, ...commands, 0xff];
  const size = cmdPos + seq.length;
  return new Uint8Array([size >> 8, size & 0xff, cmdPos >> 8, cmdPos & 0xff, ...image, ...seq]);
}
// a 4×2 image (x 10..13, y 20..21): the top line 1,1,2,2, the bottom line 3 to the end of the line
const image = [0x9a, 0x00, 0x03];
const area = [0x05, 0x00, 0xa0, 0x0d, 0x01, 0x40, 0x15];
const fields = [0x06, 0x00, 0x04, 0x00, 0x05];

describe('decodeSpu', () => {
  it('decodes the run lengths of both fields and interleaves them', () => {
    const d = decodeSpu(unit(image, [0x01, 0x03, 0x32, 0x10, 0x04, 0xff, 0xf0, ...area, ...fields]), clut)!;
    expect(d).toMatchObject({ x: 10, y: 20, width: 4, height: 2, startUs: 0, stopUs: null, forced: false });
    expect(d.colors).toEqual([0, 1, 2, 3]);
    expect(d.contrast).toEqual([0, 15, 15, 15]);
    expect(pixels(d)).toEqual([[1, 1, 2, 2], [3, 3, 3, 3]]);
  });

  it('reads a forced start, as FSTA_DSP', () => {
    expect(decodeSpu(unit(image, [0x00, ...area, ...fields]), clut)!.forced).toBe(true);
  });

  it('gives the start and stop delays of later control sequences', () => {
    // sequence 1 at date 0 starts; sequence 2 at date 0x0100 (256 · 1024 / 90 ms) stops
    const cmd1 = 4 + image.length;
    const cmd2 = cmd1 + 4 + 1 + area.length + fields.length + 1;
    const seq1 = [0, 0, cmd2 >> 8, cmd2 & 0xff, 0x01, ...area, ...fields, 0xff];
    const seq2 = [0x01, 0x00, cmd2 >> 8, cmd2 & 0xff, 0x02, 0xff];
    const size = cmd2 + seq2.length;
    const d = decodeSpu(new Uint8Array([size >> 8, size & 0xff, cmd1 >> 8, cmd1 & 0xff, ...image, ...seq1, ...seq2]), clut)!;
    expect(d.startUs).toBe(0);
    expect(d.stopUs).toBe(Math.round((256 * 1024 * 1000) / 90));
  });

  it('answers null for a unit too short, cut short, or without an image', () => {
    expect(decodeSpu(new Uint8Array(4), clut)).toBeNull();
    const whole = unit(image, [0x01, ...area, ...fields]);
    expect(decodeSpu(whole.subarray(0, whole.length - 6), clut)).toBeNull();
    expect(decodeSpu(unit(image, [0x01]), clut)).toBeNull();
    // a run longer than the line
    expect(decodeSpu(unit([0xf1, 0x00, 0x00, 0x03], [0x01, ...area, ...fields]), clut)).toBeNull();
  });
});
