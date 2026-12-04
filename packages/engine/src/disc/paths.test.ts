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
    expect(() => keys(['Photos/a.jpg'])).toThrow(/No Blu-ray \(BDMV\), DVD \(VIDEO_TS\), HD DVD \(HVDVD_TS\), Video CD \(a cue sheet, or an MPEGAV folder\) or Super Audio CD \(an \.iso image\) was found/);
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

  it('roots a disc image at its cue sheet\'s folder', () => {
    expect(keys(['Films/Lantern Road/disc.cue', 'Films/Lantern Road/disc (Track 1).bin', 'Films/Lantern Road/disc (Track 2).bin', 'Films/notes.txt'])).toEqual([
      'DISC (TRACK 1).BIN',
      'DISC (TRACK 2).BIN',
      'DISC.CUE',
    ]);
    expect(keys(['disc.cue', 'disc.bin'])).toEqual(['DISC.BIN', 'DISC.CUE']);
  });

  it('counts two cue sheets as two discs, in one folder or in two', () => {
    expect(() => keys(['Set/one.cue', 'Set/one.bin', 'Set/two.cue', 'Set/two.bin'])).toThrow(expect.objectContaining({ code: 'multiple-discs' }));
    expect(() => keys(['Set/1/d.cue', 'Set/2/d.cue'])).toThrow(expect.objectContaining({ code: 'multiple-discs' }));
  });

  it('roots a copied Video CD folder above its MPEGAV or MPEG2 folder', () => {
    expect(keys(['Copy/MPEGAV/AVSEQ01.DAT', 'Copy/VCD/INFO.VCD'])).toEqual(['MPEGAV/AVSEQ01.DAT', 'VCD/INFO.VCD']);
    expect(keys(['Copy/mpeg2/avseq01.mpg'])).toEqual(['MPEG2/AVSEQ01.MPG']);
  });

  it('prefers a Blu-ray, a DVD or an HD DVD to a cue sheet beside it, and a cue sheet to a copied folder', () => {
    expect(keys(['Box/BDMV/index.bdmv', 'Box/soundtrack.cue'])).toEqual(['BDMV/INDEX.BDMV', 'SOUNDTRACK.CUE']);
    expect(keys(['Box/Film/VIDEO_TS/VIDEO_TS.IFO', 'Box/Cd/album.cue'])).toEqual(['VIDEO_TS/VIDEO_TS.IFO']);
    expect(keys(['Box/disc.cue', 'Box/disc.bin', 'Box/MPEGAV/AVSEQ01.DAT'])).toEqual(['DISC.BIN', 'DISC.CUE', 'MPEGAV/AVSEQ01.DAT']);
  });

  it('says a .bin needs its cue sheet', () => {
    expect(() => keys(['disc.bin'])).toThrow(/needs its cue sheet/);
    expect(() => keys(['disc.bin'])).toThrow(expect.objectContaining({ code: 'not-bdmv' }));
  });

  it('still counts two DVDs as two discs', () => {
    expect(() => keys(['Box/A/VIDEO_TS/VIDEO_TS.IFO', 'Box/B/VIDEO_TS/VIDEO_TS.IFO'])).toThrow(expect.objectContaining({ code: 'multiple-discs' }));
  });

  it('roots a Super Audio CD image at its folder when nothing else is a disc, and counts two images as two discs', () => {
    expect(keys(['Album/Starfall Wanderer.iso'])).toEqual(['STARFALL WANDERER.ISO']);
    expect(keys(['Album/disc.iso', 'Album/notes.txt'])).toEqual(['DISC.ISO', 'NOTES.TXT']);
    expect(() => keys(['Set/one.iso', 'Set/two.iso'])).toThrow(expect.objectContaining({ code: 'multiple-discs' }));
    expect(keys(['Box/disc.cue', 'Box/disc.bin', 'Box/other.iso'])).toEqual(['DISC.BIN', 'DISC.CUE', 'OTHER.ISO']);
  });

  it('asks for one image through Open disc image when a folder holds several images and no disc folder', () => {
    expect(() => keys(['Set/one.iso', 'Set/two.iso'])).toThrow(
      expect.objectContaining({ code: 'multiple-discs', message: 'The selected folder holds more than one disc image. Pick one image with Open disc image.' }),
    );
    expect(() => keys(['Set/A/one.iso', 'Set/B/two.iso'])).toThrow(expect.objectContaining({ message: 'The selected folder holds more than one disc image. Pick one image with Open disc image.' }));
    // disc folders keep their own words
    expect(() => keys(['Box/A/VIDEO_TS/VIDEO_TS.IFO', 'Box/B/VIDEO_TS/VIDEO_TS.IFO'])).toThrow(expect.objectContaining({ message: 'The selected folder contains more than one disc. Pick a single disc folder.' }));
  });
});
