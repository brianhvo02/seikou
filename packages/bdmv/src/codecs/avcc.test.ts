// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { PesAssembler } from '../demux/pes-assembler';
import { parseSourcePacket } from '../demux/ts-packet';
import { avcDecoderConfig, avcSample } from './avcc';
import { analyzeAvc } from './h264';
import { readAvcSps } from './param-sets';

/** The video access units of the committed disc's first clip. */
function firstClipUnits(): Uint8Array[] {
  const file = fixtureDiscFiles('disc1').get('BDMV/STREAM/00001.m2ts') as Uint8Array;
  const aus: Uint8Array[] = [];
  const assembler = new PesAssembler((pes) => {
    if (pes.streamId === 0xe0) aus.push(pes.payload);
  });
  for (let o = 0; o + 192 <= file.length; o += 192) {
    const packet = parseSourcePacket(file, o);
    if (packet) assembler.push(packet);
  }
  assembler.flush();
  return aus;
}

const MAIN_SPS = Uint8Array.from([0x67, 0x4d, 0x40, 0x1f, 0xf4, 0x03, 0xc0, 0x11, 0x32]);
const PPS = Uint8Array.from([0x68, 0xeb, 0xe3, 0xcb]);

describe('avcDecoderConfig', () => {
  it('builds the record of a High profile SPS', () => {
    const idr = firstClipUnits().map(analyzeAvc).find((info) => info.idr && info.sps);
    const sps = idr?.sps as Uint8Array;
    const pps = idr?.pps as readonly Uint8Array[];
    const info = readAvcSps(sps);
    expect(info.profileIdc).toBe(0x64);
    expect(pps.length).toBeGreaterThan(0);
    const expected = [1, 0x64, info.constraintFlags, info.levelIdc, 0xff, 0xe1, 0, sps.length, ...sps, pps.length];
    for (const p of pps) expected.push(0, p.length, ...p);
    expected.push(0xfd, 0xf8, 0xf8, 0);
    expect(Array.from(avcDecoderConfig(sps, pps))).toEqual(expected);
  });

  it('builds the record of a Main profile SPS', () => {
    expect(readAvcSps(MAIN_SPS).profileIdc).toBe(77);
    expect(Array.from(avcDecoderConfig(MAIN_SPS, [PPS]))).toEqual([
      1, 0x4d, 0x40, 0x1f, 0xff, 0xe1, 0, MAIN_SPS.length, ...MAIN_SPS, 1, 0, PPS.length, ...PPS,
    ]);
  });
});

describe('avcSample', () => {
  it('writes lengths and drops delimiters and filler', () => {
    const aud = [0x09, 0xf0];
    const slice = [0x65, 0x88, 0x84, 0x00, 0x10];
    const filler = [0x0c, 0xff, 0xff];
    const au = Uint8Array.from([
      0, 0, 0, 1, ...aud, 0, 0, 0, 1, ...MAIN_SPS, 0, 0, 1, ...PPS, 0, 0, 0, 1, ...slice, 0, 0, 0, 1, ...filler,
    ]);
    const length = (n: number): number[] => [0, 0, 0, n];
    expect(Array.from(avcSample(au))).toEqual([
      ...length(MAIN_SPS.length), ...MAIN_SPS, ...length(PPS.length), ...PPS, ...length(slice.length), ...slice,
    ]);
  });

  it('drops MVC units', () => {
    const au = Uint8Array.from([0, 0, 0, 1, 0x6e, 1, 0, 0, 0, 1, 0x41, 2, 0, 0, 0, 1, 0x14, 3]);
    expect(Array.from(avcSample(au))).toEqual([0, 0, 0, 2, 0x41, 2]);
  });
});
