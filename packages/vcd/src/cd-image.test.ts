// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildCue, buildImage, memorySource, rawSector, type SectorSpec } from '../../../tests/helpers/vcd-builders';
import { openCdImage } from './cd-image';
import { VcdMissingFileError, VcdParseError } from './error';

const filled = (n: number, value: number): Uint8Array => new Uint8Array(n).fill(value);
const data = (value: number): SectorSpec => ({ data: filled(2048, value) });
const pack = (value: number): SectorSpec => ({ data: filled(2324, value), form: 2 });

/** A disc as measured: track 1 of 3300 sectors is not needed, 20 do; later tracks have 150 sectors of pregap. */
function disc(): ReturnType<typeof buildImage> {
  return buildImage([
    { sectors: Array.from({ length: 20 }, (_, i) => data(i)) },
    { pregap: 150, sectors: [pack(0xa0), pack(0xa1), data(0xa2), pack(0xa3)] },
    { pregap: 150, sectors: [pack(0xb0), pack(0xb1)] },
  ]);
}

describe('openCdImage', () => {
  it('lays the tracks out one after another, index 1 at its disc address', async () => {
    const { files, cuePath } = disc();
    const image = await openCdImage(memorySource(files), cuePath);
    expect(image.tracks.map((t) => [t.number, t.mode, t.sectors, t.index1, t.startLba])).toEqual([
      [1, 'MODE2/2352', 20, 0, 0],
      [2, 'MODE2/2352', 154, 150, 170],
      [3, 'MODE2/2352', 152, 150, 324],
    ]);
    expect(image.tracks[1].path).toBe('Disc (Track 2).bin');
  });

  it('gives 2048 bytes for a form 1 sector and 2324 for a form 2 one, by the subheader', async () => {
    const { files, cuePath } = disc();
    const image = await openCdImage(memorySource(files), cuePath);
    const sectors = await image.readData(2, 150, 4);
    expect(sectors.map((s) => [s.form, s.submode, s.data.length, s.data[0], s.data[s.data.length - 1]])).toEqual([
      [2, 0x62, 2324, 0xa0, 0xa0],
      [2, 0x62, 2324, 0xa1, 0xa1],
      [1, 0x08, 2048, 0xa2, 0xa2],
      [2, 0x62, 2324, 0xa3, 0xa3],
    ]);
    expect((await image.readData(1, 3, 2)).map((s) => s.data[0])).toEqual([3, 4]);
  });

  it('gives the sectors there are when a read runs past the track, and none beyond it', async () => {
    const { files, cuePath } = disc();
    const image = await openCdImage(memorySource(files), cuePath);
    expect((await image.readData(3, 151, 10)).map((s) => s.data[0])).toEqual([0xb1]);
    expect(await image.readData(3, 152, 10)).toEqual([]);
    expect(await image.readData(3, 5000, 1)).toEqual([]);
    await expect(image.readData(9, 0, 1)).rejects.toThrow(RangeError);
  });

  it('maps a disc address to its track and the sector in it', async () => {
    const { files, cuePath, startLba } = disc();
    const image = await openCdImage(memorySource(files), cuePath);
    expect(startLba).toEqual([0, 170, 324]);
    expect(image.discSector(0)).toEqual({ track: 1, sector: 0 });
    expect(image.discSector(19)).toEqual({ track: 1, sector: 19 });
    // a track's index 1 is its sector 150; its pregap belongs to it too
    expect(image.discSector(170)).toEqual({ track: 2, sector: 150 });
    expect(image.discSector(20)).toEqual({ track: 2, sector: 0 });
    expect(image.discSector(325)).toEqual({ track: 3, sector: 151 });
    expect(image.discSector(326)).toBeNull();
    expect(image.discSector(-1)).toBeNull();
  });

  it('reads one file holding every track, and sectors of 2336 bytes', async () => {
    // 2336-byte sectors start at the subheader
    const cooked = (lba: number, spec: SectorSpec): Uint8Array => rawSector(lba, spec).subarray(16);
    const bytes = new Uint8Array(6 * 2336);
    [data(1), data(2), pack(3), pack(4), pack(5), pack(6)].forEach((spec, i) => bytes.set(cooked(i, spec), i * 2336));
    const files = new Map([
      ['all.bin', bytes],
      ['all.cue', new TextEncoder().encode(buildCue([{ file: 'all.bin', mode: 'MODE2/2336', index1: 0 }, { file: 'all.bin', mode: 'MODE2/2336', index0: 2, index1: 3 }]))],
    ]);
    const image = await openCdImage(memorySource(files), 'all.cue');
    expect(image.tracks.map((t) => [t.sectors, t.index1, t.startLba])).toEqual([[2, 0, 0], [4, 1, 3]]);
    expect((await image.readData(2, 0, 9)).map((s) => [s.form, s.data.length, s.data[0]])).toEqual([[2, 2324, 3], [2, 2324, 4], [2, 2324, 5], [2, 2324, 6]]);
    expect(image.discSector(3)).toEqual({ track: 2, sector: 1 });
  });

  it('counts a PREGAP that is not in the file into the disc addresses', async () => {
    const one = new Uint8Array(4 * 2352);
    const two = new Uint8Array(3 * 2352);
    for (let i = 0; i < 4; i++) one.set(rawSector(i, data(i)), i * 2352);
    for (let i = 0; i < 3; i++) two.set(rawSector(154 + i, pack(i)), i * 2352);
    const files = new Map([['1.bin', one], ['2.bin', two], ['d.cue', new TextEncoder().encode(buildCue([{ file: '1.bin', index1: 0 }, { file: '2.bin', pregap: 150, index1: 0 }]))]]);
    const image = await openCdImage(memorySource(files), 'd.cue');
    expect(image.tracks.map((t) => [t.sectors, t.startLba])).toEqual([[4, 0], [3, 154]]);
    expect(image.discSector(100)).toBeNull();
    expect(image.discSector(155)).toEqual({ track: 2, sector: 1 });
  });

  it('finds a cue in a folder, and its files beside it whatever the case or the path the cue wrote', async () => {
    const { files } = buildImage([{ sectors: [data(7)] }, { pregap: 150, sectors: [pack(8)] }], 'Lantern Road');
    const moved = new Map<string, Uint8Array>();
    for (const [path, bytes] of files) if (!path.endsWith('.cue')) moved.set(`Films/${path.toUpperCase()}`, bytes);
    moved.set('Films/lantern.cue', new TextEncoder().encode('FILE "D:\\rips\\lantern road (track 1).BIN" BINARY\n TRACK 01 MODE2/2352\n INDEX 01 00:00:00\nFILE "D:\\rips\\Lantern Road (Track 2).bin" BINARY\n TRACK 02 MODE2/2352\n INDEX 00 00:00:00\n INDEX 01 00:02:00\n'));
    const image = await openCdImage(memorySource(moved), 'Films/lantern.cue');
    expect(image.tracks.map((t) => t.sectors)).toEqual([1, 151]);
    expect((await image.readData(2, 150, 1))[0].data[0]).toBe(8);
  });

  it('takes the folder\'s only .bin when the cue names one file that is not there', async () => {
    const bytes = new Uint8Array(2 * 2352);
    bytes.set(rawSector(0, data(1)));
    bytes.set(rawSector(1, data(2)), 2352);
    const cue = new TextEncoder().encode(buildCue([{ file: 'old name.bin', index1: 0 }]));
    const image = await openCdImage(memorySource(new Map([['renamed.bin', bytes], ['renamed.cue', cue]])), 'renamed.cue');
    expect(image.tracks[0]).toMatchObject({ path: 'RENAMED.BIN', sectors: 2 });
    // two files to choose from, or two names to find: no guess
    await expect(openCdImage(memorySource(new Map([['x.bin', bytes], ['y.bin', bytes], ['d.cue', cue]])), 'd.cue')).rejects.toThrow(VcdMissingFileError);
    const two = new TextEncoder().encode(buildCue([{ file: 'a.bin', index1: 0 }, { file: 'b.bin', index0: 0, index1: 150 }]));
    await expect(openCdImage(memorySource(new Map([['x.bin', bytes], ['d.cue', two]])), 'd.cue')).rejects.toThrow(VcdMissingFileError);
  });

  it('names the file a cue asks for that is not there', async () => {
    const cue = new TextEncoder().encode(buildCue([{ file: 'Starfall Wanderer (Track 1).bin', index1: 0 }]));
    const error = await openCdImage(memorySource(new Map([['d.cue', cue]])), 'd.cue').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VcdMissingFileError);
    expect((error as VcdMissingFileError).file).toBe('Starfall Wanderer (Track 1).bin');
    expect((error as Error).message).toContain('Starfall Wanderer (Track 1).bin');
  });

  it('reads the file system track of a disc with audio tracks, and refuses to read those as data', async () => {
    const one = new Uint8Array(2352);
    one.set(rawSector(0, data(5)));
    const files = new Map([['d.bin', one], ['a.bin', new Uint8Array(2352 * 3)], ['d.cue', new TextEncoder().encode(buildCue([{ file: 'd.bin', index1: 0 }, { file: 'a.bin', mode: 'AUDIO', index1: 0 }]))]]);
    const image = await openCdImage(memorySource(files), 'd.cue');
    expect((await image.readData(1, 0, 1))[0].data[0]).toBe(5);
    await expect(image.readData(2, 0, 1)).rejects.toThrow(VcdParseError);
  });

  it('reads MODE1 sectors, raw and cooked', async () => {
    const raw = new Uint8Array(2352);
    raw.fill(0x44, 16, 16 + 2048);
    const files = new Map([['r.bin', raw], ['c.bin', filled(2048 * 2, 0x33)], ['d.cue', new TextEncoder().encode(buildCue([{ file: 'r.bin', mode: 'MODE1/2352', index1: 0 }, { file: 'c.bin', mode: 'MODE1/2048', index1: 0 }]))]]);
    const image = await openCdImage(memorySource(files), 'd.cue');
    expect((await image.readData(1, 0, 1)).map((s) => [s.form, s.data.length, s.data[0], s.data[2047]])).toEqual([[1, 2048, 0x44, 0x44]]);
    expect((await image.readData(2, 0, 5)).map((s) => [s.form, s.data.length, s.data[0]])).toEqual([[1, 2048, 0x33], [1, 2048, 0x33]]);
  });

  it('reads many sectors in one read of the source', async () => {
    const { files, cuePath } = disc();
    const source = memorySource(files);
    const image = await openCdImage(source, cuePath);
    const before = source.reads;
    await image.readData(1, 0, 20);
    expect(source.reads - before).toBe(1);
  });
});
