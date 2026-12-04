import { describe, expect, it } from 'vitest';
import { DiscError } from '@seikou/bdmv/byte-source';
import { normalizeDiscPaths } from './paths';

const blob = new Blob(['x']);
const keys = (paths: string[]): string[] => [...normalizeDiscPaths(paths.map((p) => [p, blob] as const)).keys()].sort();

describe('normalizeDiscPaths', () => {
  it('accepts the disc root folder and keeps siblings of BDMV', () => {
    expect(keys(['MyMovie/BDMV/index.bdmv', 'MyMovie/BDMV/PLAYLIST/00000.mpls', 'MyMovie/AACS/Unit_Key_RO.inf'])).toEqual([
      'AACS/UNIT_KEY_RO.INF',
      'BDMV/INDEX.BDMV',
      'BDMV/PLAYLIST/00000.MPLS',
    ]);
  });

  it('accepts the BDMV folder itself', () => {
    expect(keys(['BDMV/index.bdmv', 'BDMV/STREAM/00000.m2ts'])).toEqual(['BDMV/INDEX.BDMV', 'BDMV/STREAM/00000.M2TS']);
  });

  it('accepts a parent folder containing exactly one disc and ignores unrelated files', () => {
    expect(keys(['Discs/MyMovie/BDMV/index.bdmv', 'Discs/notes.txt'])).toEqual(['BDMV/INDEX.BDMV']);
  });

  it('accepts a lower-case bdmv folder', () => {
    expect(keys(['disc/bdmv/index.bdmv'])).toEqual(['BDMV/INDEX.BDMV']);
  });

  it('rejects a folder containing two discs', () => {
    try {
      keys(['Discs/A/BDMV/index.bdmv', 'Discs/B/BDMV/index.bdmv']);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DiscError);
      expect((err as DiscError).code).toBe('multiple-discs');
      expect((err as DiscError).paths).toEqual(['Discs/A', 'Discs/B']);
    }
  });

  it('rejects files whose names differ only in case instead of keeping one', () => {
    try {
      keys(['Disc/BDMV/index.bdmv', 'Disc/BDMV/STREAM/00001.m2ts', 'Disc/BDMV/STREAM/00001.M2TS']);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DiscError);
      expect((err as DiscError).code).toBe('case-collision');
      expect((err as DiscError).paths).toEqual(['Disc/BDMV/STREAM/00001.M2TS', 'Disc/BDMV/STREAM/00001.m2ts']);
    }
  });

  it('accepts the same path listed twice', () => {
    expect(keys(['BDMV/index.bdmv', 'BDMV/index.bdmv'])).toEqual(['BDMV/INDEX.BDMV']);
  });

  it('rejects a selection without a BDMV or VIDEO_TS folder', () => {
    expect(() => keys(['Photos/a.jpg'])).toThrow(DiscError);
    expect(() => keys(['Photos/a.jpg'])).toThrow(/No BDMV folder \(a Blu-ray\), VIDEO_TS folder \(a DVD\) or HVDVD_TS folder \(an HD DVD\)/);
  });

  it('accepts a DVD folder, its VIDEO_TS folder itself, and a lower-case video_ts', () => {
    expect(keys(['MyDvd/VIDEO_TS/VIDEO_TS.IFO', 'MyDvd/VIDEO_TS/VTS_01_1.VOB', 'MyDvd/AUDIO_TS/x'])).toEqual([
      'AUDIO_TS/X',
      'VIDEO_TS/VIDEO_TS.IFO',
      'VIDEO_TS/VTS_01_1.VOB',
    ]);
    expect(keys(['VIDEO_TS/VIDEO_TS.IFO'])).toEqual(['VIDEO_TS/VIDEO_TS.IFO']);
    expect(keys(['Discs/dvd/video_ts/video_ts.ifo', 'Discs/notes.txt'])).toEqual(['VIDEO_TS/VIDEO_TS.IFO']);
  });

  it('accepts an HD DVD folder (HVDVD_TS with ADV_OBJ beside it), and prefers BDMV, then VIDEO_TS', () => {
    expect(keys(['MyHd/HVDVD_TS/FEATURE_1.EVO', 'MyHd/ADV_OBJ/VPLST000.XPL', 'MyHd/ADV_OBJ/menus.aca'])).toEqual([
      'ADV_OBJ/MENUS.ACA',
      'ADV_OBJ/VPLST000.XPL',
      'HVDVD_TS/FEATURE_1.EVO',
    ]);
    expect(keys(['a/hvdvd_ts/x.evo', 'b/VIDEO_TS/VIDEO_TS.IFO'])).toEqual(['VIDEO_TS/VIDEO_TS.IFO']);
  });

  it('roots a disc holding both BDMV and VIDEO_TS at their shared folder', () => {
    expect(keys(['Hybrid/BDMV/index.bdmv', 'Hybrid/VIDEO_TS/VIDEO_TS.IFO'])).toEqual(['BDMV/INDEX.BDMV', 'VIDEO_TS/VIDEO_TS.IFO']);
  });

  it('opens the Blu-ray of a selection that also holds a DVD folder, in either order', () => {
    expect(keys(['Box/Disc1/BDMV/index.bdmv', 'Box/Bonus/VIDEO_TS/VIDEO_TS.IFO'])).toEqual(['BDMV/INDEX.BDMV']);
    expect(keys(['Box/Bonus/VIDEO_TS/VIDEO_TS.IFO', 'Box/Disc1/BDMV/index.bdmv'])).toEqual(['BDMV/INDEX.BDMV']);
    expect(keys(['Movie/Extras/VIDEO_TS/VIDEO_TS.IFO', 'Movie/BDMV/index.bdmv'])).toEqual(['BDMV/INDEX.BDMV', 'EXTRAS/VIDEO_TS/VIDEO_TS.IFO']);
  });

  it('still counts two DVDs as two discs', () => {
    expect(() => keys(['Box/A/VIDEO_TS/VIDEO_TS.IFO', 'Box/B/VIDEO_TS/VIDEO_TS.IFO'])).toThrow(expect.objectContaining({ code: 'multiple-discs' }));
  });
});
