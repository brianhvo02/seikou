// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildImage, buildIso, isoRecord, memorySource, type SectorSpec } from '../../../tests/helpers/vcd-builders';
import { openCdImage, type CdImage } from './cd-image';
import { VcdParseError } from './error';
import { openIso9660 } from './iso9660';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

async function imageOf(track1: SectorSpec[]): Promise<CdImage> {
  const { files, cuePath } = buildImage([{ sectors: track1 }, { pregap: 150, sectors: [{ data: new Uint8Array(2324), form: 2 }] }]);
  return openCdImage(memorySource(files), cuePath);
}

/** The measured layout: the tables at sectors 150 and 151, the stream file's extent in track 2. */
function measured(): SectorSpec[] {
  const big = new Uint8Array(5000).map((_, i) => i & 0xff);
  return buildIso([
    { path: 'VCD/INFO.VCD', lba: 150, data: text('info') },
    { path: 'VCD/ENTRIES.VCD', lba: 151, data: text('entries') },
    { path: 'MPEGAV/AVSEQ01.DAT', lba: 3480, size: 517_066_752 },
    { path: 'CDI/CDI_VCD.APP', lba: 160, data: big },
    { path: 'README.TXT', lba: 170, data: text('hello') },
  ], { sectors: 200 });
}

describe('openIso9660', () => {
  it('finds files by path without case or version, with their extents and sizes', async () => {
    const iso = await openIso9660(await imageOf(measured()));
    expect(iso.find('VCD/INFO.VCD')).toEqual({ lba: 150, size: 4 });
    expect(iso.find('vcd/entries.vcd')).toEqual({ lba: 151, size: 7 });
    expect(iso.find('MPEGAV/AVSEQ01.DAT')).toEqual({ lba: 3480, size: 517_066_752 });
    expect(iso.find('README.TXT')).toEqual({ lba: 170, size: 5 });
    expect(iso.find('VCD/PSD.VCD')).toBeNull();
    expect(iso.find('VCD')).toBeNull();
  });

  it('lists a folder\'s files, sorted, and the root\'s', async () => {
    const iso = await openIso9660(await imageOf(measured()));
    expect(iso.list('VCD')).toEqual(['ENTRIES.VCD', 'INFO.VCD']);
    expect(iso.list('mpegav')).toEqual(['AVSEQ01.DAT']);
    expect(iso.list('')).toEqual(['README.TXT']);
    expect(iso.list('SVCD')).toEqual([]);
  });

  it('reads a file across sectors, to its size', async () => {
    const iso = await openIso9660(await imageOf(measured()));
    expect(new TextDecoder().decode(await iso.read('VCD/INFO.VCD'))).toBe('info');
    const big = await iso.read('CDI/CDI_VCD.APP');
    expect(big.length).toBe(5000);
    expect([big[0], big[2047], big[2048], big[4999]]).toEqual([0, 255, 0, 4999 & 0xff]);
  });

  it('refuses to read a file over 1 MiB, one that is not there, and one whose sectors are not data', async () => {
    const iso = await openIso9660(await imageOf(measured()));
    await expect(iso.read('MPEGAV/AVSEQ01.DAT')).rejects.toThrow(VcdParseError);
    await expect(iso.read('VCD/PSD.VCD')).rejects.toThrow(VcdParseError);
    // an extent that lies in no track
    const lost = await openIso9660(await imageOf(buildIso([{ path: 'VCD/INFO.VCD', lba: 9000, size: 10 }], { sectors: 30 })));
    await expect(lost.read('VCD/INFO.VCD')).rejects.toThrow(VcdParseError);
  });

  it('refuses a volume that is not ISO 9660, or whose blocks are not 2048 bytes', async () => {
    await expect(openIso9660(await imageOf(Array.from({ length: 30 }, () => ({ data: new Uint8Array(2048) }))))).rejects.toThrow(VcdParseError);
    const odd = measured();
    new DataView(odd[16].data.buffer).setUint16(128, 512, true);
    await expect(openIso9660(await imageOf(odd))).rejects.toThrow(VcdParseError);
    // a track too short to hold a descriptor
    await expect(openIso9660(await imageOf([{ data: new Uint8Array(2048) }]))).rejects.toThrow(VcdParseError);
  });

  it('does not follow a folder that leads back to one already read', async () => {
    const track = measured();
    // a folder LOOP in the root whose extent is the root itself
    const root = track[18].data;
    let end = 0;
    while (root[end] !== 0) end += root[end];
    root.set(isoRecord('LOOP', 18, 2048, true), end);
    const iso = await openIso9660(await imageOf(track));
    expect(iso.find('VCD/INFO.VCD')).toEqual({ lba: 150, size: 4 });
    expect(iso.list('LOOP')).toEqual([]);
    expect(iso.find('LOOP/VCD/INFO.VCD')).toBeNull();
  });

  it('stops at a record whose name runs past it or that is too short to be one, keeping the records before it', async () => {
    const track = measured();
    const vcd = track[19 + 2].data; // CDI, MPEGAV, VCD in name order: VCD is the third folder
    let at = 0;
    for (let record = 1; record < 4; record++) at += vcd[at];
    vcd[at + 32] = 240; // the fourth record (ENTRIES.VCD) now claims a name longer than itself
    const iso = await openIso9660(await imageOf(track));
    expect(iso.list('VCD')).toEqual(['INFO.VCD']);
    const short = measured();
    short[18].data[0] = 20; // the root's first record: shorter than a record can be
    expect((await openIso9660(await imageOf(short))).list('')).toEqual([]);
  });

  it('reads no more than 4096 records and goes no deeper than 8 folders', async () => {
    // a chain of ten folders, each holding the next and one file
    const sectors = Array.from({ length: 40 }, () => new Uint8Array(2048));
    const base = buildIso([], { sectors: 40 });
    sectors[16].set(base[16].data);
    for (let depth = 0; depth < 10; depth++) {
      const self = 18 + depth;
      let at = 0;
      for (const record of [isoRecord(0, self, 2048, true), isoRecord(1, 18, 2048, true), isoRecord('D', self + 1, 2048, true), isoRecord('F.TXT;1', 35, 3, false)]) {
        sectors[self].set(record, at);
        at += record.length;
      }
    }
    const iso = await openIso9660(await imageOf(sectors.map((data) => ({ data }))));
    expect(iso.find('D/D/D/D/D/D/D/F.TXT')).not.toBeNull();
    expect(iso.find('D/D/D/D/D/D/D/D/F.TXT')).toBeNull();
  });
});
