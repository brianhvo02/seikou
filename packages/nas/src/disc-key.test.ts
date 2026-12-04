import { describe, expect, it } from 'vitest';
import { contentHash } from './content-hash';
import { discKeyOf, dvdContentHash, hddvdContentHash, parseDiscKey, streamsOf } from './disc-key';

const ID = '0123456789abcdef';

describe('disc key', () => {
  it('keys a disc by the content fingerprint of its streams only', () => {
    const files = [
      { path: 'BDMV/STREAM/00001.M2TS', size: 1000 },
      { path: 'BDMV/STREAM/00002.M2TS', size: 2000 },
      { path: 'BDMV/PLAYLIST/00000.MPLS', size: 50 },
      { path: 'BDMV/STREAM/SSIF/00001.SSIF', size: 70 },
      { path: 'BDMV/STREAM/SSIF/00003.M2TS', size: 80 },
    ];
    expect(streamsOf(files)).toEqual([
      { name: '00001.M2TS', size: 1000 },
      { name: '00002.M2TS', size: 2000 },
    ]);
    const hash = contentHash([{ name: '00001.M2TS', size: 1000 }, { name: '00002.M2TS', size: 2000 }]);
    expect(hash).not.toBeNull();
    expect(discKeyOf(ID, files)).toBe(`f.${hash}`);
  });

  it('falls back to the disc id without streams', () => {
    expect(discKeyOf(ID, [{ path: 'BDMV/PLAYLIST/00000.MPLS', size: 5 }])).toBe(`d.${ID}`);
  });

  it("keys a DVD by its VIDEO_TS VOB and IFO files' names and sizes", () => {
    const dvd = [
      { path: 'VIDEO_TS/VIDEO_TS.IFO', size: 12_288 },
      { path: 'VIDEO_TS/VIDEO_TS.BUP', size: 12_288 },
      { path: 'VIDEO_TS/VTS_01_0.IFO', size: 20_480 },
      { path: 'VIDEO_TS/VTS_01_1.VOB', size: 2_826_240 },
    ];
    const key = discKeyOf(ID, dvd);
    expect(key).toMatch(/^f\.[0-9A-F]{32}$/);
    expect(key).toBe(`f.${dvdContentHash(dvd)}`);
    // the order the files come in and the case of their names don't matter; the BUP backups don't count
    expect(discKeyOf(ID, [...dvd].reverse().map((f) => ({ ...f, path: f.path.toLowerCase() })))).toBe(key);
    expect(discKeyOf(ID, dvd.filter((f) => !f.path.endsWith('.BUP')))).toBe(key);
    // another size is another disc
    expect(discKeyOf(ID, dvd.map((f) => (f.path.endsWith('.VOB') ? { ...f, size: f.size + 2048 } : f)))).not.toBe(key);
    // a Blu-ray beside it keys by its streams, as before
    const bd = [{ path: 'BDMV/STREAM/00001.M2TS', size: 1000 }];
    expect(discKeyOf(ID, [...bd, ...dvd])).toBe(discKeyOf(ID, bd));
    expect(dvdContentHash([{ path: 'VIDEO_TS/VIDEO_TS.BUP', size: 5 }])).toBeNull();
  });

  it('parses both forms and rejects the rest', () => {
    const fp = 'A'.repeat(32);
    expect(parseDiscKey(`f.${fp}`)).toEqual({ kind: 'fingerprint', fingerprint: fp });
    expect(parseDiscKey(`d.${ID}`)).toEqual({ kind: 'disc', discId: ID });
    for (const bad of ['', 'x.abc', 'f.xyz', 'd.ABC', 'f.']) expect(parseDiscKey(bad)).toBeNull();
  });
});

describe('an HD DVD\u2019s key', () => {
  const hd = [
    { path: 'HVDVD_TS/FEATURE_1.EVO', size: 5_000_000_000 },
    { path: 'HVDVD_TS/FEATURE_1.MAP', size: 4096 },
    { path: 'HVDVD_TS/HVA00001.VTI', size: 2048 },
    { path: 'ADV_OBJ/VPLST000.XPL', size: 900 },
  ];

  it('is a fingerprint of its stream files and time maps, by name and size', () => {
    const hash = hddvdContentHash(hd);
    expect(hash).toMatch(/^[0-9A-F]{32}$/);
    expect(discKeyOf('0123456789abcdef', hd)).toBe(`f.${hash}`);
    // order and case don't matter; a file that is neither does not count
    expect(hddvdContentHash([...hd].reverse().map((f) => ({ ...f, path: f.path.toLowerCase() })))).toBe(hash);
    expect(hddvdContentHash(hd.filter((f) => !f.path.endsWith('.VTI') && !f.path.endsWith('.XPL')))).toBe(hash);
    expect(hddvdContentHash(hd.map((f) => (f.path.endsWith('.EVO') ? { ...f, size: f.size + 2048 } : f)))).not.toBe(hash);
  });

  it('never equals a DVD\u2019s of the same names and sizes, and a folder with neither has none', () => {
    const asDvd = [{ path: 'VIDEO_TS/FEATURE_1.VOB', size: 5 }];
    expect(hddvdContentHash([{ path: 'HVDVD_TS/FEATURE_1.EVO', size: 5 }])).not.toBe(dvdContentHash(asDvd));
    expect(hddvdContentHash(asDvd)).toBeNull();
    expect(discKeyOf('0123456789abcdef', [{ path: 'ADV_OBJ/VPLST000.XPL', size: 9 }])).toBe('d.0123456789abcdef');
  });
});
