// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { evoPack, joinPacks, navPack, packetise, PACK } from '../../../tests/helpers/hddvd-builders';
import { EvoReader, type EvoPacket } from './evo';

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);
const filled = (length: number, start: number): Uint8Array => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);
const VC1_SEQUENCE = bytes(0, 0, 1, 0x0f, 0xdb, 0xfe);
const MPEG2_SEQUENCE = bytes(0, 0, 1, 0xb3, 0x2d, 0x01);
const AVC_DELIMITER = bytes(0, 0, 0, 1, 0x09, 0x10, 0, 0, 0, 1, 0x27, 0x64);

const read = (packs: Uint8Array[], firstPack = 0, reader = new EvoReader()): EvoPacket[] => reader.push(joinPacks(packs), firstPack);

describe('EvoReader', () => {
  it('reads VC-1 from the extended stream id 0xFD with extension 0x55', () => {
    const [video] = read([evoPack([{ id: 0xfd, extension: 0x55, pts: 3470, dts: 467, payload: VC1_SEQUENCE }])]);
    expect(video).toEqual({ kind: 'video', codec: 'vc1', pts: 3470, dts: 467, pack: 0, data: VC1_SEQUENCE });
  });

  it('tells MPEG-2 from AVC in 0xE0 to 0xEF by the first start codes, and remembers it for the stream', () => {
    const packets = read([
      evoPack([{ id: 0xe0, pts: 9000, payload: MPEG2_SEQUENCE }]),
      evoPack([{ id: 0xe0, payload: bytes(1, 2, 3) }]),
    ]);
    expect(packets.map((p) => p.kind === 'video' && p.codec)).toEqual(['mpeg2', 'mpeg2']);
    const [avc] = read([evoPack([{ id: 0xe2, pts: 12246, payload: AVC_DELIMITER }])]);
    expect(avc).toMatchObject({ kind: 'video', codec: 'avc', pts: 12246 });
    expect(avc && 'dts' in avc && avc.dts).toBeNull();
  });

  it('gives a null codec to video it has not seen the start of', () => {
    const [video] = read([evoPack([{ id: 0xe0, payload: bytes(9, 9, 9, 9, 9) }])]);
    expect(video).toMatchObject({ kind: 'video', codec: null });
  });

  it('reads Dolby audio from private stream 1 sub-ids 0xC0 and 0xC1 without their 4-byte header', () => {
    const packets = read([
      evoPack([{ id: 0xbd, pts: 3470, payload: bytes(0xc0, 2, 0, 1, 0x0b, 0x77, 1) }]),
      evoPack([{ id: 0xbd, pts: 3480, payload: bytes(0xc1, 2, 0, 1, 0x0b, 0x77, 2) }]),
    ]);
    expect(packets).toEqual([
      { kind: 'audio', subId: 0xc0, codec: 'ddplus', pts: 3470, pack: 0, data: bytes(0x0b, 0x77, 1) },
      { kind: 'audio', subId: 0xc1, codec: 'ddplus', pts: 3480, pack: 1, data: bytes(0x0b, 0x77, 2) },
    ]);
  });

  it('reads TrueHD (5-byte header) and DTS (4-byte header) by the sub-ids FFmpeg documents', () => {
    const packets = read([
      evoPack([{ id: 0xbd, payload: bytes(0xb0, 1, 0, 1, 0, 0xf8, 0x72) }]),
      evoPack([{ id: 0xbd, payload: bytes(0x88, 1, 0, 1, 0x7f, 0xfe) }]),
      evoPack([{ id: 0xbd, payload: bytes(0x98, 1, 0, 1, 0x7f, 0xfe) }]),
    ]);
    expect(packets.map((p) => p.kind === 'audio' && [p.codec, [...p.data]])).toEqual([
      ['truehd', [0xf8, 0x72]],
      ['dts', [0x7f, 0xfe]],
      ['dts', [0x7f, 0xfe]],
    ]);
  });

  it('reads a subtitle packet without its sub-id byte', () => {
    const [sub] = read([evoPack([{ id: 0xbd, pts: 441835, payload: bytes(0x21, 0, 0, 0, 0, 0x2e, 0x7c) }])]);
    expect(sub).toEqual({ kind: 'subpicture', subId: 0x21, pts: 441835, pack: 0, data: bytes(0, 0, 0, 0, 0x2e, 0x7c) });
  });

  it('reads a navigation pack: the unit start time, its size and the clip times', () => {
    const [nav, ...rest] = read([navPack({ pack: 84, startPts: 51518, packs: 95, clipStartPts: 3470, clipEndPts: 460891898 })], 84);
    expect(nav).toEqual({ kind: 'nav', pack: 84, startPts: 51518, packs: 95, clipStartPts: 3470, clipEndPts: 460891898 });
    expect(rest).toEqual([]);
  });

  it('numbers packs from firstPack and keeps a payload split across packs in order', () => {
    const payload = filled(5000, 7);
    const packs = packetise({ id: 0xfd, extension: 0x55, pts: 100, payload: new Uint8Array([...VC1_SEQUENCE, ...payload]) });
    expect(packs.length).toBeGreaterThan(2);
    const packets = read(packs, 500);
    expect(packets.map((p) => p.kind === 'video' && [p.pack, p.pts])).toEqual(packs.map((_, i) => [500 + i, i === 0 ? 100 : null]));
    const joined = packets.flatMap((p) => (p.kind === 'video' ? [...p.data] : []));
    expect(joined).toEqual([...VC1_SEQUENCE, ...payload]);
  });

  it('reports what it does not know and throws for nothing', () => {
    const packets = read([
      evoPack([{ id: 0xfd, extension: 0x56, pts: 1, payload: VC1_SEQUENCE }]),
      evoPack([{ id: 0xbd, payload: bytes(0xa0, 1, 2, 3, 4) }]),
      evoPack([{ id: 0xbf, payload: bytes(0x80, 1, 2) }]),
      evoPack([{ id: 0xc0, pts: 5, payload: bytes(0xff, 0xfd) }]),
      new Uint8Array(PACK),
      new Uint8Array(PACK).fill(0xff),
    ]);
    expect(packets).toEqual([
      { kind: 'unknown', id: 0xfd, subId: 0x56, pack: 0 },
      { kind: 'unknown', id: 0xbd, subId: 0xa0, pack: 1 },
      { kind: 'unknown', id: 0xbf, subId: 0x80, pack: 2 },
      { kind: 'unknown', id: 0xc0, subId: null, pack: 3 },
    ]);
  });

  it('ignores a trailing partial pack and private stream 1 packets too short for their header', () => {
    const data = joinPacks([evoPack([{ id: 0xbd, payload: bytes(0xc0, 2, 0) }]), evoPack([{ id: 0xe0, payload: MPEG2_SEQUENCE }])]);
    const packets = new EvoReader().push(data.subarray(0, PACK + 100), 0);
    expect(packets).toEqual([]);
  });
});
