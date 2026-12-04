// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  SACD_SECTOR,
  buildArea,
  buildImage,
  buildMaster,
  buildText,
  type AreaSpec,
} from '../../../tests/helpers/sacd-builders';
import { openTables, parseArea } from './area';
import { SacdParseError } from './error';
import type { SacdRead } from './image';

const spec: AreaSpec = {
  kind: 'stereo',
  frameFormat: 2,
  channels: 2,
  frames: 75 * 125 + 3,
  soundStart: 552,
  soundEnd: 9000,
  tracks: [
    { startFrame: 150, frames: 3000, startSector: 700, title: 'Lantern Road', otherItems: [{ type: 2, text: 'Someone' }] },
    { startFrame: 3300, frames: 5000, startSector: 3000, title: 'Starfall Wanderer' },
  ],
};

describe('parseArea', () => {
  it('round-trips the measured offsets', () => {
    const bytes = buildArea(spec);
    expect([...bytes.subarray(64, 67)]).toEqual([2, 5, 3]);
    expect(bytes[20]).toBe(4);
    expect(bytes[21]).toBe(2);
    expect(bytes[32]).toBe(2);
    expect(bytes[69]).toBe(2);
    expect(parseArea(bytes, 'stereo')).toEqual({
      kind: 'stereo',
      frameFormat: 2,
      channels: 2,
      sampleRateCode: 4,
      frames: 75 * 125 + 3,
      soundStart: 552,
      soundEnd: 9000,
      tracks: [
        { startFrame: 150, frames: 3000, startSector: 700, title: 'Lantern Road' },
        { startFrame: 3300, frames: 5000, startSector: 3000, title: 'Starfall Wanderer' },
      ],
      accessList: null,
    });
  });

  it('takes a track\'s length from its own duration, not the distance to the next track', () => {
    const area = parseArea(buildArea(spec), 'stereo');
    expect(area.tracks[0].frames).toBe(3000);
    expect(area.tracks[1].startFrame - area.tracks[0].startFrame).toBe(3150);
  });

  it('reads a multichannel area of DST', () => {
    const bytes = buildArea({ ...spec, kind: 'multichannel', frameFormat: 0, channels: 6 });
    const area = parseArea(bytes, 'multichannel');
    expect(area.kind).toBe('multichannel');
    expect(area.frameFormat).toBe(0);
    expect(area.channels).toBe(6);
  });

  it('gives title null for a track whose text offset is 0', () => {
    const area = parseArea(buildArea({ ...spec, tracks: [{ ...spec.tracks[0], title: null }, spec.tracks[1]] }), 'stereo');
    expect(area.tracks[0].title).toBeNull();
    expect(area.tracks[1].title).toBe('Starfall Wanderer');
  });

  it('returns the tracks with null titles when the track text index is missing', () => {
    const noIndex = (patch: (b: Uint8Array) => void): void => {
      const bytes = buildArea(spec);
      patch(bytes);
      const tracks = parseArea(bytes, 'stereo').tracks;
      expect(tracks.map((t) => t.title)).toEqual([null, null]);
      expect(tracks.map((t) => t.startSector)).toEqual([700, 3000]);
    };
    noIndex((b) => { b[128] = 0; b[129] = 0; });
    noIndex((b) => { b[128] = 0; b[129] = 200; });
    noIndex((b) => { b[5 * SACD_SECTOR] = 0x58; });
  });

  it('treats a track text offset inside the offset index as no title', () => {
    const bytes = buildArea(spec);
    bytes[5 * SACD_SECTOR + 8] = 0;
    bytes[5 * SACD_SECTOR + 9] = 10;
    const tracks = parseArea(bytes, 'stereo').tracks;
    expect(tracks[0].title).toBeNull();
    expect(tracks[1].title).toBe('Starfall Wanderer');
  });

  it('finds a title that is not the first item', () => {
    const items = [{ type: 4, text: 'Mid' }, { type: 2, text: 'Abcd' }];
    const area = parseArea(buildArea({ ...spec, tracks: [{ ...spec.tracks[0], itemsBefore: items }, spec.tracks[1]] }), 'stereo');
    expect(area.tracks.map((t) => t.title)).toEqual(['Lantern Road', 'Starfall Wanderer']);
  });

  it('refuses a declared table length over 255 sectors', () => {
    const bytes = buildArea(spec);
    bytes[10] = 1;
    bytes[11] = 0;
    expect(() => parseArea(bytes, 'stereo')).toThrow(SacdParseError);
  });

  it('gives title null for every track in a character set it does not know', () => {
    const area = parseArea(buildArea({ ...spec, charset: 2 }), 'stereo');
    expect(area.tracks.map((t) => t.title)).toEqual([null, null]);
    expect(area.tracks).toHaveLength(2);
  });

  it('reads the sampling rate code from byte 20', () => {
    expect(parseArea(buildArea({ ...spec, sampleRateCode: 5 }), 'stereo').sampleRateCode).toBe(5);
  });

  it('reads the access list a DST area names: bytes 2 to 4 of each five-byte entry', () => {
    const bytes = buildArea({ ...spec, frameFormat: 0, sectors: 12 });
    const at = 9 * SACD_SECTOR;
    bytes[132] = 0;
    bytes[133] = 9;
    bytes.set([0x53, 0x41, 0x43, 0x44, 0x5f, 0x41, 0x43, 0x43], at);
    bytes[at + 9] = 3;
    bytes[at + 10] = 60;
    bytes.set([0x80, 1, 0x01, 0x02, 0x03, 0, 0, 0x00, 0x10, 0x00, 0, 0, 0x12, 0x34, 0x56], at + 16);
    expect([...parseArea(bytes, 'stereo').accessList!]).toEqual([0x010203, 0x001000, 0x123456]);
    // more entries than the table holds: no list, and the area still opens
    bytes[at + 8] = 0xff;
    expect(parseArea(bytes, 'stereo').accessList).toBeNull();
    // another interval, or no signature, is no list
    bytes[at + 8] = 0;
    bytes[at + 10] = 30;
    expect(parseArea(bytes, 'stereo').accessList).toBeNull();
  });

  it('reads an area with no tracks', () => {
    expect(parseArea(buildArea({ ...spec, tracks: [] }), 'stereo').tracks).toEqual([]);
  });

  it('throws SacdParseError for a wrong signature, a wrong kind or an unknown frame format', () => {
    expect(() => parseArea(buildArea({ ...spec, signature: 'TWOCHXXX' }), 'stereo')).toThrow(SacdParseError);
    expect(() => parseArea(buildArea(spec), 'multichannel')).toThrow(SacdParseError);
    expect(() => parseArea(buildArea({ ...spec, frameFormat: 1 }), 'stereo')).toThrow(SacdParseError);
  });

  it('throws when the sound range ends before it starts', () => {
    expect(() => parseArea(buildArea({ ...spec, soundStart: 9000, soundEnd: 8999 }), 'stereo')).toThrow(SacdParseError);
  });

  it('throws when the table is shorter than its declared length', () => {
    const bytes = buildArea(spec);
    expect(() => parseArea(bytes.subarray(0, bytes.length - SACD_SECTOR), 'stereo')).toThrow(SacdParseError);
    expect(() => parseArea(bytes.subarray(0, 40), 'stereo')).toThrow(SacdParseError);
  });

  it('throws when a track list has no signature or a time is not a time', () => {
    expect(() => parseArea(buildArea({ ...spec, trackListSignature: 'SACDXXXX' }), 'stereo')).toThrow(SacdParseError);
    const bytes = buildArea(spec);
    bytes[2 * SACD_SECTOR + 8 + 1] = 60;
    expect(() => parseArea(bytes, 'stereo')).toThrow(SacdParseError);
  });

  it('gives title null for a track whose text runs past the table, and keeps the others', () => {
    const bytes = buildArea(spec);
    const ttxt = 5 * SACD_SECTOR;
    bytes[ttxt + 8] = 0xff;
    bytes[ttxt + 9] = 0xf0;
    expect(parseArea(bytes, 'stereo').tracks.map((t) => t.title)).toEqual([null, 'Starfall Wanderer']);
    // a text with no end inside the table
    const open = buildArea(spec);
    open.fill(0x41, ttxt + 0x1000 + 5, open.length);
    expect(parseArea(open, 'stereo').tracks.map((t) => t.title)).toEqual([null, null]);
  });

  it('refuses track starts out of order, or outside the area', () => {
    const swapped = { ...spec, tracks: [spec.tracks[1], spec.tracks[0]] };
    expect(() => parseArea(buildArea(swapped), 'stereo')).toThrow(SacdParseError);
    const same = { ...spec, tracks: [spec.tracks[0], { ...spec.tracks[1], startFrame: spec.tracks[0].startFrame }] };
    expect(() => parseArea(buildArea(same), 'stereo')).toThrow(SacdParseError);
    const past = { ...spec, tracks: [spec.tracks[0], { ...spec.tracks[1], startFrame: spec.frames }] };
    expect(() => parseArea(buildArea(past), 'stereo')).toThrow(SacdParseError);
    const last = { ...spec, tracks: [spec.tracks[0], { ...spec.tracks[1], startFrame: spec.frames - 1 }] };
    expect(parseArea(buildArea(last), 'stereo').tracks[1].startFrame).toBe(spec.frames - 1);
    try {
      parseArea(buildArea(swapped), 'stereo');
    } catch (err) {
      expect((err as SacdParseError).code).toBe('unreadable');
    }
  });
});

const area = buildArea(spec);
const text = buildText({ albumTitle: 'Lantern Road' });
const master = buildMaster({ stereo: { table: 544, copy: 9001, sectors: 8 } });

function imageWith(parts: Map<number, Uint8Array>, sectors = 9100): { read: SacdRead; size: number } {
  const bytes = buildImage(sectors, parts);
  return { size: bytes.length, read: async (o, l) => bytes.subarray(o, Math.min(bytes.length, o + l)) };
}

describe('openTables', () => {
  const good = (): Map<number, Uint8Array> =>
    new Map([
      [510, master],
      [511, text],
      [544, area],
      [9001, area],
    ]);

  it('reads the master table, the album title and the stereo area', async () => {
    const { read, size } = imageWith(good());
    const tables = await openTables(read, size);
    expect(tables.master.stereo).toEqual({ table: 544, copy: 9001, sectors: 8 });
    expect(tables.stereo?.tracks).toHaveLength(2);
    expect(tables.multichannel).toBeNull();
    expect(tables.albumTitle).toBe('Lantern Road');
  });

  it('falls back to the master copies at 520 then 530', async () => {
    const bad = buildMaster({ signature: 'SACDXXXX' });
    for (const copy of [520, 530]) {
      const parts = good();
      parts.set(510, bad);
      if (copy === 530) parts.set(520, bad);
      parts.set(copy, master);
      const { read, size } = imageWith(parts);
      expect((await openTables(read, size)).master.stereo?.table).toBe(544);
    }
  });

  it('throws when no master table has its signature', async () => {
    const parts = good();
    parts.set(510, new Uint8Array(SACD_SECTOR));
    const { read, size } = imageWith(parts);
    await expect(openTables(read, size)).rejects.toThrow(SacdParseError);
  });

  it('falls back to an area table\'s copy', async () => {
    const parts = good();
    parts.set(544, buildArea({ ...spec, signature: 'TWOCHXXX' }));
    const { read, size } = imageWith(parts);
    expect((await openTables(read, size)).stereo?.soundEnd).toBe(9000);
  });

  it('throws when both an area table and its copy are bad', async () => {
    const parts = good();
    parts.set(544, buildArea({ ...spec, signature: 'TWOCHXXX' }));
    parts.set(9001, buildArea({ ...spec, signature: 'TWOCHXXX' }));
    const { read, size } = imageWith(parts);
    await expect(openTables(read, size)).rejects.toThrow(SacdParseError);
  });

  it('reads the multichannel area too', async () => {
    const parts = good();
    parts.set(510, buildMaster({ stereo: { table: 544, copy: 9001, sectors: 8 }, multichannel: { table: 560, copy: 9010, sectors: 8 } }));
    parts.set(560, buildArea({ ...spec, kind: 'multichannel', channels: 6, frameFormat: 0 }));
    const { read, size } = imageWith(parts);
    const tables = await openTables(read, size);
    expect(tables.multichannel?.channels).toBe(6);
  });

  it('says the image is cut short when an area table lies past its size', async () => {
    const parts = new Map([
      [510, buildMaster({ stereo: { table: 544, copy: 9001, sectors: 8 } })],
    ]);
    const { read, size } = imageWith(parts, 548);
    await expect(openTables(read, size)).rejects.toMatchObject({ name: 'SacdParseError', code: 'cut-short' });
  });

  it('gives no album title when the text sector is unusable', async () => {
    const parts = good();
    parts.delete(511);
    const { read, size } = imageWith(parts);
    expect((await openTables(read, size)).albumTitle).toBeNull();
  });
});
