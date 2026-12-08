import { describe, expect, it } from 'vitest';
import { ParseError } from '../byte-reader';
import { PesAssembler } from '../demux/pes-assembler';
import { parseSourcePacket } from '../demux/ts-packet';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { VIDEO_PID } from '../../../../tests/helpers/synthetic-disc';
import { analyzeHevc, hevcCodecString, hevcCodecStrings, hevcUnitInfo } from './hevc';

// Escaped SPS prefixes (emulation-prevention bytes included, as on disc).
const MAIN_SPS = new Uint8Array([0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x5d]);
const MAIN10_SPS = new Uint8Array([0x42, 0x01, 0x01, 0x02, 0x20, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x78]);

function au(...nals: number[][]): Uint8Array {
  return new Uint8Array(nals.flatMap((n) => [0, 0, 0, 1, ...n]));
}

describe('HEVC analysis', () => {
  it('rejects a truncated SPS instead of producing a bogus codec string', () => {
    expect(() => hevcCodecString(MAIN_SPS.subarray(0, 10))).toThrow(ParseError);
  });

  it('derives codec strings from escaped SPS bytes', () => {
    expect(hevcCodecString(MAIN_SPS)).toBe('hev1.1.6.L93.90');
    expect(hevcCodecString(MAIN10_SPS)).toBe('hev1.2.4.L120.90');
  });

  it('offers the hvc1 form before the hev1 form', () => {
    const expected = 'hev1.1.6.L93.90';
    expect(hevcCodecStrings(MAIN_SPS)).toEqual([expected.replace(/^hev1/, 'hvc1'), expected]);
  });

  it('classifies IRAP pictures', () => {
    const idr = analyzeHevc(au([0x46, 0x01, 0x10], Array.from(MAIN_SPS), [0x26, 0x01, 0xaf]));
    expect(idr).toMatchObject({ key: true, idr: true });
    expect(idr.sps?.[0]).toBe(0x42);
    expect(analyzeHevc(au([0x2a, 0x01, 0xaf]))).toMatchObject({ key: true, idr: false });
    expect(analyzeHevc(au([0x02, 0x01, 0xd0]))).toMatchObject({ key: false, idr: false, sps: null });
  });
});

function hdrUnits(count: number): Uint8Array[] {
  const m2ts = fixtureDiscFiles('disc-hdr').get('BDMV/STREAM/00001.m2ts')!;
  const out: Uint8Array[] = [];
  const asm = new PesAssembler((pes) => {
    if (pes.pid === VIDEO_PID && out.length < count) out.push(pes.payload);
  });
  for (let o = 0; o + 192 <= m2ts.length && out.length < count; o += 192) {
    const pkt = parseSourcePacket(m2ts, o);
    if (pkt && pkt.pid === VIDEO_PID) asm.push(pkt);
  }
  asm.flush();
  return out.slice(0, count);
}

describe('HEVC unit info', () => {
  it('marks IRAP units as keys', () => {
    const units = hdrUnits(12).map((unit) => hevcUnitInfo(unit));
    expect(units[0]).toMatchObject({ key: true, leading: null, reference: true });
    expect(units[0].vps).not.toBeNull();
    expect(units[0].sps).not.toBeNull();
    expect(units[0].pps.length).toBeGreaterThan(0);
    expect(units[0].prefixSei.length).toBeGreaterThan(0);
    expect(units.slice(1).some((u) => !u.key)).toBe(true);
    expect(hevcUnitInfo(au([0x2a, 0x01, 0xaf])).key).toBe(true);
    expect(hevcUnitInfo(au([0x02, 0x01, 0xd0])).key).toBe(false);
  });

  it('marks leading pictures', () => {
    expect(hevcUnitInfo(au([0x2a, 0x01, 0xaf])).leading).toBeNull();
    expect(hevcUnitInfo(au([0x10, 0x01, 0xaf])).leading).toBe('rasl');
    expect(hevcUnitInfo(au([0x0c, 0x01, 0xaf])).leading).toBe('radl');
    for (const u of hdrUnits(48).map((unit) => hevcUnitInfo(unit))) expect(u.leading).toBeNull();
  });

  it('treats only sub-layer non-reference pictures at the top layer as non-references', () => {
    expect(hevcUnitInfo(au([0x00, 0x01, 0xd0]), 0).reference).toBe(false); // TRAIL_N, temporal id 0, top layer 0
    expect(hevcUnitInfo(au([0x00, 0x01, 0xd0])).reference).toBe(true); // TRAIL_N, temporal id 0, top layer unknown
    expect(hevcUnitInfo(au([0x00, 0x03, 0xd0])).reference).toBe(true); // TRAIL_N, temporal id 2, top layer unknown
    expect(hevcUnitInfo(au([0x00, 0x03, 0xd0]), 2).reference).toBe(false);
    expect(hevcUnitInfo(au([0x00, 0x03, 0xd0]), 3).reference).toBe(true);
    expect(hevcUnitInfo(au([0x02, 0x01, 0xd0])).reference).toBe(true); // TRAIL_R
    expect(hevcUnitInfo(au([0x26, 0x01, 0xaf])).reference).toBe(true);
  });
});
