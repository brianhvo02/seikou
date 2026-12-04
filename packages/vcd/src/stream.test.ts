// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { mpeg1Pack, mpeg1Packet } from '../../../tests/helpers/mpeg1-muxer';
import type { CdSector } from './cd-image';
import { VcdStreamReader, packClock } from './stream';

const bytes = (n: number, value: number): Uint8Array => new Uint8Array(n).fill(value);
const form2 = (data: Uint8Array, submode = 0x62): CdSector => ({ form: 2, submode, data });

/** An MPEG-2 pack of 2324 bytes holding one PES packet. */
function mpeg2Pack(scr: number, id: number, pts: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(2324);
  const hi = Math.floor(scr / 2 ** 30) & 7;
  const lo = scr % 2 ** 30;
  out.set([0, 0, 1, 0xba, 0x44 | (hi << 3) | ((lo >> 28) & 3), (lo >> 20) & 0xff, (((lo >> 15) & 0x1f) << 3) | 0x04 | ((lo >> 13) & 3), (lo >> 5) & 0xff, ((lo & 0x1f) << 3) | 0x04, 0x01, 0x00, 0x00, 0x03, 0xf8]);
  const ptsHigh = Math.floor(pts / 2 ** 30) & 7;
  const ptsLow = pts % 2 ** 30;
  const length = 3 + 5 + data.length;
  out.set([0, 0, 1, id, length >> 8, length & 0xff, 0x80, 0x80, 5, 0x21 | (ptsHigh << 1), (ptsLow >> 22) & 0xff, (((ptsLow >> 15) & 0x7f) << 1) | 1, (ptsLow >> 7) & 0xff, ((ptsLow & 0x7f) << 1) | 1], 14);
  out.set(data, 14 + 14);
  return out;
}

describe('packClock', () => {
  it('reads the clock of an MPEG-1 pack and of an MPEG-2 pack, past 32 bits too', () => {
    expect(packClock(mpeg1Pack(36_000, []))).toBe(36_000);
    expect(packClock(mpeg1Pack(2 ** 32 + 12_345, []))).toBe(2 ** 32 + 12_345);
    expect(packClock(mpeg2Pack(36_000, 0xe0, 0, bytes(4, 1)))).toBe(36_000);
    expect(packClock(mpeg2Pack(2 ** 32 + 54_321, 0xe0, 0, bytes(4, 1)))).toBe(2 ** 32 + 54_321);
  });

  it('answers null for what is no pack', () => {
    expect(packClock(new Uint8Array(2324))).toBeNull();
    expect(packClock(new Uint8Array([0, 0, 1, 0xba]))).toBeNull();
    expect(packClock(new Uint8Array([0, 0, 1, 0xba, 0xff, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
  });
});

describe('VcdStreamReader', () => {
  it('gives the video and audio packets of MPEG-1 packs with the bytes and times written', () => {
    const reader = new VcdStreamReader();
    const sectors = [
      form2(mpeg1Pack(36_000, [{ id: 0xbb, data: bytes(12, 0x80) }, { id: 0xe0, pts: 63_000, dts: 60_000, data: bytes(2000, 0x11) }])),
      form2(mpeg1Pack(37_200, [{ id: 0xc0, pts: 63_500, data: bytes(2279, 0x22) }]), 0x64),
      form2(mpeg1Pack(38_400, [{ id: 0xe0, data: bytes(900, 0x33) }, { id: 0xe0, pts: 66_600, data: bytes(900, 0x44) }])),
    ];
    const packets = reader.push(sectors, 180);
    expect(packets.map((p) => [p.kind, p.streamId, p.pts, p.dts, p.data.length, p.data[0], p.sector, p.scr])).toEqual([
      ['video', 0xe0, 63_000, 60_000, 2000, 0x11, 180, 36_000],
      ['audio', 0xc0, 63_500, null, 2279, 0x22, 181, 37_200],
      ['video', 0xe0, null, null, 900, 0x33, 182, 38_400],
      ['video', 0xe0, 66_600, null, 900, 0x44, 182, 38_400],
    ]);
    expect(packets[0].data.every((b) => b === 0x11)).toBe(true);
    expect(reader.skipped).toBe(0);
  });

  it('parses a packet header with 16 stuffing bytes and a buffer field', () => {
    const packets = new VcdStreamReader().push([form2(mpeg1Pack(1000, [{ id: 0xe0, stuffing: 16, std: true, pts: 5000, dts: 2000, data: bytes(100, 0x55) }]))], 0);
    expect(packets.map((p) => [p.pts, p.dts, p.data.length, p.data[0]])).toEqual([[5000, 2000, 100, 0x55]]);
  });

  it('skips empty sectors, form 1 sectors and what is no pack, without throwing', () => {
    const bad = mpeg1Pack(1000, [{ id: 0xe0, data: bytes(10, 1) }]);
    bad[2] = 7;
    const reader = new VcdStreamReader();
    const packets = reader.push([
      form2(new Uint8Array(2324), 0x60),
      { form: 1, submode: 0x08, data: mpeg1Pack(1000, [{ id: 0xe0, data: bytes(10, 1) }]).subarray(0, 2048) },
      form2(bad),
      form2(new Uint8Array(5)),
      form2(mpeg1Pack(2000, [{ id: 0xc0, pts: 1, data: bytes(10, 9) }])),
    ], 50);
    expect(packets.map((p) => [p.kind, p.sector])).toEqual([['audio', 54]]);
  });

  it('ends a sector at a packet whose length runs past it, at a bad start code and at a header that is none', () => {
    const reader = new VcdStreamReader();
    const long = mpeg1Pack(1000, [{ id: 0xe0, pts: 1, data: bytes(100, 1) }, { id: 0xc0, pts: 2, data: bytes(100, 2) }]);
    const second = 12 + mpeg1Packet({ id: 0xe0, pts: 1, data: bytes(100, 1) }).length;
    long.set([0xff, 0xff], second + 4); // the audio packet now claims 65535 bytes
    const noStart = mpeg1Pack(1000, [{ id: 0xe0, pts: 1, data: bytes(100, 1) }, { id: 0xc0, pts: 2, data: bytes(100, 2) }]);
    noStart[second + 2] = 9;
    const noHeader = mpeg1Pack(1000, [{ id: 0xe0, pts: 1, data: bytes(100, 1) }]);
    noHeader[12 + 6] = 0x80; // neither stuffing, a buffer field, times nor 0F
    expect(reader.push([form2(long), form2(noStart), form2(noHeader)], 0).map((p) => [p.kind, p.sector])).toEqual([['video', 0], ['video', 1]]);
  });

  it('drops other streams: counted, but for padding, system headers and private streams', () => {
    const reader = new VcdStreamReader();
    const packets = reader.push([
      form2(mpeg1Pack(1000, [{ id: 0xe1, pts: 1, data: bytes(50, 1) }, { id: 0xc2, pts: 1, data: bytes(50, 2) }, { id: 0xc1, pts: 1, data: bytes(50, 3) }])),
      form2(mpeg1Pack(1000, [{ id: 0xbd, data: bytes(50, 4) }, { id: 0xbf, data: bytes(50, 5) }, { id: 0xbe, data: bytes(50, 6) }])),
    ], 0);
    expect(packets.map((p) => [p.kind, p.streamId])).toEqual([['audio', 0xc1]]);
    expect(reader.skipped).toBe(2);
  });

  it('reads an MPEG-2 pack the same way', () => {
    const reader = new VcdStreamReader();
    const packets = reader.push([form2(mpeg2Pack(90_000, 0xe0, 99_000, bytes(1500, 0x66))), form2(mpeg2Pack(91_200, 0xc0, 99_500, bytes(700, 0x77))), form2(mpeg2Pack(92_400, 0xbd, 99_500, bytes(700, 0x88)))], 300);
    expect(packets.map((p) => [p.kind, p.streamId, p.pts, p.dts, p.data[0], p.sector, p.scr])).toEqual([
      ['video', 0xe0, 99_000, null, 0x66, 300, 90_000],
      ['audio', 0xc0, 99_500, null, 0x77, 301, 91_200],
    ]);
    // the packet's bytes run to the end of the pack's packet, padding included: what the builder wrote
    expect(packets[0].data.subarray(0, 1500).every((b) => b === 0x66)).toBe(true);
    expect(reader.skipped).toBe(0);
  });
});
