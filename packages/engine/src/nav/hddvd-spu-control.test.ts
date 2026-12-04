// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { CODING_HDDVD_SUBPICTURE, hddvdPlaylists } from '@seikou/hddvd/model';
import { openHdDvd } from '@seikou/hddvd/open-hddvd';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { encodeSubpicture } from '../../../../tests/helpers/hddvd-builders';
import { syntheticSource } from '../../../../tests/helpers/synthetic-disc';
import { PSR, RegisterFile } from '../hdmv/registers';
import { HdDvdSpuControl } from './hddvd-spu-control';
import { PgStreamControl } from './subtitles';

/** A 40×20 box at (100, 50): colour 1 inside a two-pixel edge of colour 2, colour 1 half transparent. */
function box(opts: { start?: number; stop?: number; forced?: boolean; x?: number } = {}): Uint8Array {
  const [width, height] = [40, 20];
  const pixels = new Uint8Array(width * height).fill(1);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (x < 2 || y < 2 || x >= width - 2 || y >= height - 2) pixels[y * width + x] = 2;
  const palette = new Uint8Array(768).fill(128);
  palette.set([235, 128, 128], 3);
  palette.set([16, 128, 128], 6);
  const alpha = new Uint8Array(256);
  alpha[1] = 128;
  alpha[2] = 255;
  return encodeSubpicture({ x: opts.x ?? 100, y: 50, width, height, pixels, palette, alpha, start: opts.start ?? 0, ...(opts.stop !== undefined ? { stop: opts.stop } : {}), ...(opts.forced ? { forced: true } : {}) });
}

/** Two seconds in a unit's own date units of 1024/90000 s, and what that is in microseconds. */
const TWO_SECONDS = 176;
const TWO_SECONDS_US = Math.round((176 * 1024 * 1e6) / 90000);

function setup(display = true) {
  let flag = display;
  const spu = new HdDvdSpuControl({ displayFlag: () => flag });
  spu.setStream(0x20);
  return { spu, setFlag: (v: boolean) => (flag = v) };
}

const pixel = (spu: HdDvdSpuControl, x: number, y: number): number[] => [...spu.plane.rgba({ x, y, w: 1, h: 1 })];

describe('HdDvdSpuControl', () => {
  it('draws into a 1920×1080 BT.709 plane fitted to the video, or one of the size given', () => {
    const { spu } = setup();
    expect([spu.plane.width, spu.plane.height, spu.plane.matrix, spu.plane.fitVideo]).toEqual([1920, 1080, 'bt709', true]);
    expect(spu.codingType).toBe(CODING_HDDVD_SUBPICTURE);
    const small = new HdDvdSpuControl({ displayFlag: () => true }, { width: 640, height: 360 });
    expect([small.plane.width, small.plane.height]).toEqual([640, 360]);
    small.resize(1920, 1080);
    expect(small.plane.width).toBe(1920);
  });

  it('shows a subtitle from its start to its stop, with its colours and opacities', () => {
    const { spu } = setup();
    spu.push({ data: box({ stop: TWO_SECONDS }), ptsUs: 1_000_000 });
    expect(spu.decoded).toBe(1);
    spu.tick(999_999);
    expect(spu.showing).toBe(false);
    expect(spu.plane.hasContent).toBe(false);
    spu.tick(1_000_000);
    expect(spu.showing).toBe(true);
    expect(pixel(spu, 120, 60)).toEqual([255, 255, 255, 128]);
    expect(pixel(spu, 100, 50)).toEqual([0, 0, 0, 255]);
    expect(pixel(spu, 139, 69)[3]).toBe(255);
    expect(pixel(spu, 140, 60)[3]).toBe(0);
    expect(pixel(spu, 99, 60)[3]).toBe(0);
    spu.tick(1_000_000 + TWO_SECONDS_US - 1);
    expect(spu.showing).toBe(true);
    spu.tick(1_000_000 + TWO_SECONDS_US);
    expect(spu.showing).toBe(false);
    expect(spu.plane.hasContent).toBe(false);
  });

  it('shows one with no stop until the next one starts, and counts its start delay', () => {
    const { spu } = setup();
    spu.push({ data: box({ start: 88 }), ptsUs: 1_000_000 });
    spu.push({ data: box({ x: 400 }), ptsUs: 5_000_000 });
    spu.tick(1_500_000);
    expect(spu.showing).toBe(false);
    spu.tick(1_000_000 + TWO_SECONDS_US / 2 + 1);
    expect(pixel(spu, 120, 60)[3]).toBe(128);
    spu.tick(4_999_999);
    expect(pixel(spu, 120, 60)[3]).toBe(128);
    spu.tick(5_000_000);
    expect(pixel(spu, 120, 60)[3]).toBe(0);
    expect(pixel(spu, 420, 60)[3]).toBe(128);
  });

  it('shows only forced subtitles while subtitles are off', () => {
    const { spu, setFlag } = setup(false);
    spu.push({ data: box({ stop: TWO_SECONDS }), ptsUs: 1_000_000 });
    spu.push({ data: box({ stop: TWO_SECONDS, forced: true }), ptsUs: 5_000_000 });
    spu.tick(1_500_000);
    expect(spu.showing).toBe(false);
    setFlag(true);
    spu.tick(1_500_001);
    expect(spu.showing).toBe(true);
    setFlag(false);
    spu.tick(5_500_000);
    expect(spu.showing).toBe(true);
  });

  it('keeps what it decoded over a seek, counts a unit read again once, and counts what does not decode', () => {
    const { spu } = setup();
    spu.push({ data: box({ stop: TWO_SECONDS }), ptsUs: 1_000_000 });
    spu.tick(1_500_000);
    spu.seek();
    spu.push({ data: box({ stop: TWO_SECONDS }), ptsUs: 1_000_000 });
    spu.tick(1_600_000);
    expect(spu.showing).toBe(true);
    expect(spu.decoded).toBe(1);
    spu.push({ data: new Uint8Array([0, 0, 0, 0, 0, 9, 1, 2, 3]), ptsUs: 7_000_000 });
    expect(spu.errors).toBe(1);
  });

  it('ignores units while no stream is followed, and forgets everything when the stream changes', () => {
    const spu = new HdDvdSpuControl({ displayFlag: () => true });
    spu.push({ data: box(), ptsUs: 0 });
    expect(spu.decoded).toBe(0);
    spu.setStream(0x20);
    spu.push({ data: box(), ptsUs: 0 });
    spu.tick(100);
    expect(spu.plane.hasContent).toBe(true);
    spu.setStream(0x21);
    expect(spu.plane.hasContent).toBe(false);
    expect(spu.decoded).toBe(0);
    expect(spu.stream).toBe(0x21);
  });
});

describe('PgStreamControl with an HD DVD subtitle stream', () => {
  it('lists the streams and draws the one PSR2 selects through the HD DVD control', async () => {
    const disc = await openHdDvd(syntheticSource(fixtureDiscFiles('disc-hddvd')));
    const item = hddvdPlaylists(disc).playlists.get('T01')!.playItems[0]!;
    expect(item.stn.pg[0]!.codingType).toBe(CODING_HDDVD_SUBPICTURE);
    const regs = new RegisterFile();
    const spu = new HdDvdSpuControl({ displayFlag: () => (regs.psrRead(PSR.PG_STREAM) >>> 31) === 1 }, { width: 640, height: 360 });
    const pg = new PgStreamControl({ regs, isMasked: () => false, pidChanged: () => {}, dvdSpu: spu });
    pg.playItemStarted(item, true);
    expect(pg.tracks()).toEqual([{ index: 1, language: 'eng' }]);
    expect(pg.pid).toBe(0x20);
    expect(pg.select({ pg: 1 })).toBe(true);
    pg.push({ data: box({ stop: TWO_SECONDS }), ptsUs: 1_000_000 });
    pg.tick(1_500_000);
    expect(pg.plane).toBe(spu.plane);
    expect(pg.plane.hasContent).toBe(true);
    expect(pg.dvdSubpicture).toEqual({ substream: 0x20, decoded: 1, shown: true });
    expect(pg.select('off')).toBe(true);
    pg.tick(1_600_000);
    expect(pg.plane.hasContent).toBe(false);
  });
});
