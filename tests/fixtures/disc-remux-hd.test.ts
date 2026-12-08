// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseClpi } from '@seikou/bdmv/clpi-parser';
import { AudioFramer } from '@seikou/bdmv/codecs/audio-frames';
import { hevcUnitInfo } from '@seikou/bdmv/codecs/hevc';
import { PesAssembler, type PesPacket } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import { parseMpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { DTSX_MARKER, EXSS_SYNC, dtsHdUnits } from '../helpers/dts-hd-units';
import { fixtureDiscFiles } from '../helpers/fixture-disc';
import { EL_PID, VIDEO_PID } from '../helpers/synthetic-disc';

const files = fixtureDiscFiles('disc-remux-hd');
const DTS_SYNC = 0x7ffe8001;

/** The PES packets of one PID in a clip, in stream order. */
function pesOf(clip: string, pid: number): PesPacket[] {
  const m2ts = files.get(`BDMV/STREAM/${clip}.m2ts`)!;
  const out: PesPacket[] = [];
  const asm = new PesAssembler((pes) => {
    if (pes.pid === pid) out.push(pes);
  });
  for (let o = 0; o + 192 <= m2ts.length; o += 192) {
    const pkt = parseSourcePacket(m2ts, o);
    if (pkt) asm.push(pkt);
  }
  asm.flush();
  return out;
}

const u32 = (b: Uint8Array, at: number): number => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

/** NAL unit types of an Annex B access unit, in order. */
function nalTypes(au: Uint8Array): number[] {
  const types: number[] = [];
  for (let i = 0; i + 3 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) types.push((au[i + 3] >> 1) & 0x3f);
  return types;
}

/** The core frames of the committed 5.1 DTS tone. */
function coreFrames(): Uint8Array[] {
  const bytes = new Uint8Array(readFileSync(new URL('../../fixtures/synthetic/audio/tone-dts-51.dts', import.meta.url)));
  return new AudioFramer('dts').push(bytes, 0).map((f) => f.data);
}

/** Frames `units` with the bdmv `dtshd` framer, one unit per push, as PES payloads arrive. */
function frameAll(units: readonly Uint8Array[]): Uint8Array[] {
  const framer = new AudioFramer('dtshd');
  const frames = units.flatMap((u, i) => framer.push(u, i * 10_667));
  return [...frames, ...framer.flush()].map((f) => f.data);
}

describe('dtsHdUnits', () => {
  for (const o of [
    { lossless: true, channels: 6, lfe: true },
    { lossless: false, channels: 6, lfe: true },
    { lossless: true, channels: 8, lfe: true, dtsx: true },
  ]) {
    it(`frames whole with the dtshd framer (${JSON.stringify(o)})`, () => {
      const cores = coreFrames().slice(0, 8);
      const units = dtsHdUnits(cores, o);
      expect(units.every((u, i) => u.length > cores[i].length && u32(u, cores[i].length) === EXSS_SYNC)).toBe(true);
      expect(frameAll(units)).toEqual(units);
    });
  }

  it('describes the asset: no asset type, channel count and speaker mask; DTS:X as a word inside the XLL extension', () => {
    const [core] = coreFrames();
    const bit = (b: Uint8Array, at: number, n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 2 + ((b[(at + i) >> 3] >> (7 - ((at + i) & 7))) & 1);
      return v;
    };
    /** The asset descriptor's fields after nuAssetDescriptFsize and nuAssetIndex, from the descriptor's first bit. */
    const assetOf = (u: Uint8Array): { typed: number; channels: number; mask: number } => {
      // sync 32, UserDefinedBits 8, nExtSSIndex 2, bHeaderSizeType 1, sizes 8 + 16, static fields 1+2+3+1+3+3+1+8+1, nuAssetFsize 16
      let at = core.length * 8 + 106 + 12;
      const typed = bit(u, at++, 1);
      at += 1 + 1 + 5 + 4; // language, info text, bit resolution, sample rate
      const channels = bit(u, at, 8) + 1;
      at += 8 + 1 + (channels > 2 ? 1 : 0) + (channels > 6 ? 1 : 0) + 1 + 2;
      return { typed, channels, mask: bit(u, at, 16) };
    };
    /** Where the word `w` is in `u` after the core, or -1. */
    const find = (u: Uint8Array, w: number): number => {
      for (let i = core.length; i + 4 <= u.length; i++) if (u32(u, i) === w) return i;
      return -1;
    };
    const ma = dtsHdUnits([core], { lossless: true, channels: 6, lfe: true })[0];
    const x = dtsHdUnits([core], { lossless: true, channels: 8, lfe: true, dtsx: true })[0];
    expect(assetOf(ma)).toEqual({ typed: 0, channels: 6, mask: 0x000f });
    expect(assetOf(x)).toEqual({ typed: 0, channels: 8, mask: 0x004f });
    expect(find(ma, DTSX_MARKER)).toBe(-1);
    // The XLL extension fills the asset, which starts at the header's end (nuExtSSHeaderSize, byte 5 after the sync).
    const xll = core.length + bit(x, core.length * 8 + 43, 8) + 1;
    expect(u32(x, xll)).toBe(0x41a29547);
    expect(find(x, DTSX_MARKER)).toBeGreaterThan(xll);
    expect(() => dtsHdUnits([core], { lossless: false, channels: 8, lfe: true, dtsx: true })).toThrow(/lossless/);
  });
});

describe('disc-remux-hd', () => {
  it('plays clips 00001 and 00002 in 00000 and names the enhancement-layer clip 00004 by a type 10 sub-path in 00001', () => {
    const main = parseMpls(files.get('BDMV/PLAYLIST/00000.mpls')!);
    expect(main.playItems.map((p) => p.clipId)).toEqual(['00001', '00002']);
    expect(main.marks).toHaveLength(4);
    expect(main.playItems[0].stn.audio.map((a) => [a.pid, a.codingType])).toEqual([
      [0x1100, CodingType.TRUEHD],
      [0x1101, CodingType.DTSHD_MASTER],
      [0x1102, CodingType.DTS],
    ]);
    const sub = parseMpls(files.get('BDMV/PLAYLIST/00001.mpls')!);
    expect(sub.playItems.map((p) => p.clipId)).toEqual(['00003']);
    expect(sub.subPaths.map((s) => [s.type, s.items.map((i) => i.clipId)])).toEqual([[10, ['00004']]]);
  });

  it('lists the enhancement layer as Dolby Vision HEVC on 0x1015 in the clips that hold it', () => {
    for (const clip of ['00001', '00002', '00004']) {
      const el = parseClpi(files.get(`BDMV/CLIPINF/${clip}.clpi`)!).programs[0].streams.find((s) => s.pid === EL_PID);
      expect(el?.codingType).toBe(CodingType.HEVC);
      expect(el?.dynamicRange).toBe(2);
    }
    expect(parseClpi(files.get('BDMV/CLIPINF/00003.clpi')!).programs[0].streams.some((s) => s.pid === EL_PID)).toBe(false);
  });

  it('has an open-GOP base layer with B-frames and an enhancement unit with an RPU for every base unit', () => {
    for (const [baseClip, elClip] of [['00001', '00001'], ['00002', '00002'], ['00003', '00004']]) {
      const base = pesOf(baseClip, VIDEO_PID);
      const el = pesOf(elClip, EL_PID);
      expect(base).toHaveLength(48);
      expect(base.some((p) => hevcUnitInfo(p.payload).leading === 'rasl')).toBe(true);
      expect(base.some((p) => p.dts !== undefined && p.dts !== p.pts)).toBe(true);
      expect(el.map((p) => [p.pts, p.dts ?? p.pts])).toEqual(base.map((p) => [p.pts, p.dts ?? p.pts]));
      for (const p of el) {
        const types = nalTypes(p.payload);
        expect(types.filter((t) => t === 62)).toHaveLength(1);
        expect(types.some((t) => t < 32)).toBe(true);
      }
    }
  });

  it('carries DTS-HD MA frames the dtshd framer cuts whole on 0x1101, and a core-only DTS stream on 0x1102', () => {
    const hd = pesOf('00001', 0x1101).map((p) => p.payload);
    const frames = frameAll(hd);
    expect(frames).toEqual(hd);
    for (const f of frames) {
      expect(u32(f, 0)).toBe(DTS_SYNC);
      const coreSize = ((((f[5] & 0x03) << 12) | (f[6] << 4) | (f[7] >> 4)) + 1);
      expect(u32(f, coreSize)).toBe(EXSS_SYNC);
    }
    const core = pesOf('00001', 0x1102).map((p) => p.payload);
    expect(core.every((c) => u32(c, 0) === DTS_SYNC && c.length === ((((c[5] & 0x03) << 12) | (c[6] << 4) | (c[7] >> 4)) + 1))).toBe(true);
  });
});
