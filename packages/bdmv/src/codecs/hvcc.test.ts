// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { VIDEO_PID } from '../../../../tests/helpers/synthetic-disc';
import { PesAssembler } from '../demux/pes-assembler';
import { parseSourcePacket } from '../demux/ts-packet';
import { hevcDecoderConfig, hevcSample } from './hvcc';
import { findParameterSets, readHevcSps } from './param-sets';

function firstAccessUnit(): Uint8Array {
  const m2ts = fixtureDiscFiles('disc-hdr').get('BDMV/STREAM/00001.m2ts')!;
  let first: Uint8Array | null = null;
  const asm = new PesAssembler((pes) => {
    if (pes.pid === VIDEO_PID) first ??= pes.payload;
  });
  for (let o = 0; o + 192 <= m2ts.length && !first; o += 192) {
    const pkt = parseSourcePacket(m2ts, o);
    if (pkt && pkt.pid === VIDEO_PID) asm.push(pkt);
  }
  if (!first) asm.flush();
  return first!;
}

const u16 = (v: number): number[] => [(v >>> 8) & 0xff, v & 0xff];

/** The body of the `hvcC` box as the element path's writer built it before the builder moved here. */
function formerBody(vps: readonly Uint8Array[], sps: readonly Uint8Array[], pps: readonly Uint8Array[]): number[] {
  const info = readHevcSps(sps[0]);
  const layers = ((sps[0][2] >> 1) & 7) + 1;
  const nested = sps[0][2] & 1;
  const groups: [number, readonly Uint8Array[]][] = [[32, vps], [33, sps], [34, pps]];
  const arrays = groups
    .filter(([, units]) => units.length > 0)
    .flatMap(([type, units]) => [0x80 | type, ...u16(units.length), ...units.flatMap((n) => [...u16(n.length), ...n])]);
  const compat = info.compatFlags >>> 0;
  return [
    1, (info.profileSpace << 6) | (info.tierFlag << 5) | info.profileIdc,
    compat >>> 24, (compat >>> 16) & 0xff, (compat >>> 8) & 0xff, compat & 0xff, ...info.constraintFlags, info.levelIdc,
    0xf0, 0x00, 0xfc, 0xfc | info.chromaFormatIdc, 0xf8 | (info.bitDepthLuma - 8), 0xf8 | (info.bitDepthChroma - 8),
    0, 0, (layers << 3) | (nested << 2) | 3, groups.filter(([, u]) => u.length > 0).length,
    ...arrays,
  ];
}

describe('hevcDecoderConfig', () => {
  it('builds the same hvcC the element path built', () => {
    const sets = findParameterSets(firstAccessUnit(), 'hevc');
    expect(sets.vps.length).toBeGreaterThan(0);
    expect(Array.from(hevcDecoderConfig(sets.vps, sets.sps, sets.pps))).toEqual(formerBody(sets.vps, sets.sps, sets.pps));
  });

  it('writes every array the element path wrote, for any mix of parameter sets', () => {
    const sets = findParameterSets(firstAccessUnit(), 'hevc');
    const other = Uint8Array.from(sets.sps[0]);
    other[other.length - 1] ^= 0x01;
    const cases = [
      { vps: sets.vps, sps: [sets.sps[0], other], pps: sets.pps },
      { vps: [], sps: sets.sps, pps: sets.pps },
      { vps: sets.vps, sps: sets.sps, pps: [] },
      { vps: sets.vps, sps: sets.sps, pps: [...sets.pps, sets.pps[0]] },
    ];
    for (const { vps, sps, pps } of cases) {
      expect(Array.from(hevcDecoderConfig(vps, sps, pps))).toEqual(formerBody(vps, sps, pps));
      const withSei = hevcDecoderConfig(vps, sps, pps, [Uint8Array.from([0x4e, 0x01, 0x05])]);
      expect(Array.from(withSei.subarray(0, 22))).toEqual(Array.from(hevcDecoderConfig(vps, sps, pps).subarray(0, 22)));
    }
  });

  it('appends prefix SEI units as a fourth array', () => {
    const sets = findParameterSets(firstAccessUnit(), 'hevc');
    const sei = Uint8Array.from([0x4e, 0x01, 0x05, 0x00]);
    const plain = hevcDecoderConfig(sets.vps, sets.sps, sets.pps);
    const withSei = hevcDecoderConfig(sets.vps, sets.sps, sets.pps, [sei]);
    expect(withSei[22]).toBe(4);
    expect(Array.from(withSei.subarray(plain.length))).toEqual([39, 0, 1, 0, sei.length, ...sei]);
  });
});

describe('hevcSample', () => {
  it('length-prefixes every NAL unit and drops access unit delimiters', () => {
    const aud = [0x46, 0x01, 0x50];
    const vps = [0x40, 0x01, 0x0c];
    const slice = [0x26, 0x01, 0xaf, 0x08];
    const au = Uint8Array.from([0, 0, 0, 1, ...aud, 0, 0, 0, 1, ...vps, 0, 0, 1, ...slice]);
    expect(Array.from(hevcSample(au))).toEqual([0, 0, 0, vps.length, ...vps, 0, 0, 0, slice.length, ...slice]);
  });
});
