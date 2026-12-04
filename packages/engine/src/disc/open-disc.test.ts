import { describe, expect, it } from 'vitest';
import { buildClpi, buildIndex, buildMpls, buildSoundBdmv } from '../../../../tests/helpers/bdmv-builders';
import { asm, buildMovieObjects } from '../../../../tests/helpers/hdmv-builders';
import { clipFiles } from '../../../../tests/helpers/hddvd-builders';
import { stillTrackPacks } from '../../../../tests/helpers/mpeg1-muxer';
import { buildDat, buildVcd, memorySource } from '../../../../tests/helpers/vcd-builders';
import { openVcd } from '@seikou/vcd/open-vcd';
import { VCD_TABLE_PATH, vcdTable } from '@seikou/vcd/table';
import { CodingType } from '@seikou/bdmv/stream-types';
import { DiscError } from '@seikou/bdmv/byte-source';
import { FileSource } from './file-source';
import { checkStreamReadable, loadClips, openDisc, peekIndex, readBdid } from './open-disc';
import { normalizeDiscPaths } from './paths';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const VIDEO = [{ pid: 0x1011, codingType: CodingType.AVC }];

function m2ts(packets: number, syncedPackets = packets): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(packets * 192);
  for (let k = 0; k < syncedPackets; k++) bytes[k * 192 + 4] = 0x47;
  return bytes;
}

function clpi(): Uint8Array<ArrayBuffer> {
  return buildClpi({ numSourcePackets: 64, streams: VIDEO, presentationStart: 0, presentationEnd: 45_000, epMaps: [{ pid: 0x1011, entries: [{ pts: 0, spn: 0 }] }] });
}

function disc(files: Record<string, Uint8Array<ArrayBuffer>>): FileSource {
  return new FileSource(normalizeDiscPaths(Object.entries(files).map(([p, b]) => [p, new Blob([b])] as const)));
}

function baseFiles(): Record<string, Uint8Array<ArrayBuffer>> {
  return {
    'Movie/BDMV/index.bdmv': buildIndex({ firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 1 }, titles: [] }),
    'Movie/BDMV/PLAYLIST/00000.mpls': buildMpls({
      playItems: [
        { clipId: '00001', inTime: 0, outTime: 450_000, video: VIDEO },
        { clipId: '00002', inTime: 0, outTime: 225_000, video: VIDEO },
      ],
      marks: [
        { playItemRef: 0, time: 0 },
        { playItemRef: 1, time: 0 },
        { playItemRef: 1, time: 100, type: 2 },
      ],
    }),
    'Movie/BDMV/PLAYLIST/00001.mpls': buildMpls({ playItems: [{ clipId: '00002', inTime: 0, outTime: 45_000, video: VIDEO }] }),
    'Movie/BDMV/CLIPINF/00001.clpi': clpi(),
    'Movie/BDMV/CLIPINF/00002.clpi': clpi(),
    'Movie/BDMV/STREAM/00001.m2ts': m2ts(64),
    'Movie/BDMV/STREAM/00002.m2ts': m2ts(64),
  };
}

describe('openDisc', () => {
  it('summarizes playlists longest first', async () => {
    const model = await openDisc(disc(baseFiles()));
    expect(model.usesBdj).toBe(false);
    expect(model.summaries.map((s) => [s.id, s.durationUs, s.chapterCount, s.playable])).toEqual([
      ['00000', 15_000_000, 2, true],
      ['00001', 1_000_000, 0, true],
    ]);
    expect(model.summaries[0].clipIds).toEqual(['00001', '00002']);
    expect(model.playlists.get('00000')?.playItems).toHaveLength(2);
  });

  it('lists the main feature first and a longer loop playlist last, still listed', async () => {
    const files = baseFiles();
    const segment = { clipId: '00002', inTime: 0, outTime: 45_000, video: VIDEO };
    files['Movie/BDMV/PLAYLIST/00149.mpls'] = buildMpls({ playItems: Array.from({ length: 30 }, () => segment) }); // 30 s, longer than 00000
    const model = await openDisc(disc(files));
    expect(model.summaries.map((s) => [s.id, s.looped])).toEqual([
      ['00000', false],
      ['00001', false],
      ['00149', true],
    ]);
  });

  it('marks playlists with missing clip files as not playable', async () => {
    const files = baseFiles();
    delete files['Movie/BDMV/STREAM/00002.m2ts'];
    const model = await openDisc(disc(files));
    expect(model.summaries.every((s) => !s.playable)).toBe(true);
    expect(model.summaries[0].missingPaths).toEqual(['BDMV/STREAM/00002.M2TS']);
  });

  it('rejects a folder without index.bdmv', async () => {
    const files = baseFiles();
    delete files['Movie/BDMV/index.bdmv'];
    await expect(openDisc(disc(files))).rejects.toMatchObject({ code: 'not-bdmv', paths: ['BDMV/INDEX.BDMV'] });
  });

  it('skips damaged playlists with a warning', async () => {
    const files = baseFiles();
    files['Movie/BDMV/PLAYLIST/00001.mpls'] = new Uint8Array([0x4d, 0x50]);
    const model = await openDisc(disc(files));
    expect(model.summaries.map((s) => s.id)).toEqual(['00000']);
    expect(model.warnings[0]).toContain('00001');
  });

  it('reports an encrypted disc when AACS is present and the stream does not parse', async () => {
    const files = baseFiles();
    files['Movie/BDMV/STREAM/00001.m2ts'] = m2ts(64, 1);
    files['Movie/AACS/Unit_Key_RO.inf'] = new Uint8Array(16);
    await expect(openDisc(disc(files))).rejects.toMatchObject({ code: 'encrypted' });
  });

  it('reports an unreadable stream when it does not parse and there is no AACS folder', async () => {
    const files = baseFiles();
    files['Movie/BDMV/STREAM/00001.m2ts'] = m2ts(64, 1);
    await expect(checkStreamReadable(disc(files), '00001')).rejects.toBeInstanceOf(DiscError);
    await expect(checkStreamReadable(disc(files), '00001')).rejects.toMatchObject({ code: 'unreadable-stream' });
  });

  it('checks the stream with a peek when the source has one, so the check starts no read-ahead', async () => {
    const files = baseFiles();
    const source = disc(files);
    const peeks: [string, number, number][] = [];
    const reads: string[] = [];
    const peeking = Object.assign(Object.create(source) as FileSource, {
      read: (path: string, offset: number, length: number, signal?: AbortSignal) => {
        reads.push(path);
        return source.read(path, offset, length, signal);
      },
      peek: (path: string, offset: number, length: number, signal?: AbortSignal) => {
        peeks.push([path, offset, length]);
        return source.read(path, offset, length, signal);
      },
    });
    await checkStreamReadable(peeking, '00001');
    expect(peeks).toEqual([['BDMV/STREAM/00001.M2TS', 0, 6144]]);
    expect(reads).toEqual([]);
  });

  it('loads clip info for a list of clips', async () => {
    const clips = await loadClips(disc(baseFiles()), ['00001', '00002']);
    expect([...clips.keys()]).toEqual(['00001', '00002']);
    expect(clips.get('00001')?.epMaps[0].entries).toEqual([{ pts: 0, spn: 0 }]);
  });

  /** A source whose reads of `failing` reject: the first-by-name late, the others at once. */
  function failingReads(source: FileSource, failing: readonly string[]): FileSource {
    const read = source.read.bind(source);
    source.read = (path, offset, length, signal) => {
      const i = failing.indexOf(path);
      if (i < 0) return read(path, offset, length, signal);
      return new Promise((_, reject) => setTimeout(() => reject(new Error(`unreadable ${path}`)), i === 0 ? 20 : 0));
    };
    return source;
  }

  it('reports the first unreadable playlist by name, though its read fails last', async () => {
    const source = failingReads(disc(baseFiles()), ['BDMV/PLAYLIST/00000.MPLS', 'BDMV/PLAYLIST/00001.MPLS']);
    await expect(openDisc(source)).rejects.toThrow('unreadable BDMV/PLAYLIST/00000.MPLS');
  });

  it('reports the first unreadable clip info by name, though its read fails last', async () => {
    const failing = ['BDMV/CLIPINF/00001.CLPI', 'BDMV/CLIPINF/00002.CLPI'];
    await expect(loadClips(failingReads(disc(baseFiles()), failing), ['00001', '00002'])).rejects.toThrow('unreadable BDMV/CLIPINF/00001.CLPI');
    const files = { ...baseFiles(), 'Movie/BDMV/MovieObject.bdmv': buildMovieObjects([{ cmds: [asm.nop()] }]) };
    await expect(openDisc(failingReads(disc(files), failing))).rejects.toThrow('unreadable BDMV/CLIPINF/00001.CLPI');
  });

  describe('BDMV/BACKUP', () => {
    const DAMAGED = new Uint8Array([0x4d, 0x50]);
    /** The base disc with a MovieObject.bdmv and a full BACKUP folder. */
    function withBackup(): Record<string, Uint8Array<ArrayBuffer>> {
      const files: Record<string, Uint8Array<ArrayBuffer>> = { ...baseFiles(), 'Movie/BDMV/MovieObject.bdmv': buildMovieObjects([{ cmds: [asm.nop()] }]) };
      for (const [path, bytes] of Object.entries(files)) {
        if (!path.includes('/STREAM/')) files[path.replace('Movie/BDMV/', 'Movie/BDMV/BACKUP/')] = bytes;
      }
      return files;
    }

    it('reads nothing from the backup when the files are good', async () => {
      const source = disc(withBackup());
      const read: string[] = [];
      const inner = source.read.bind(source);
      source.read = (path, offset, length, signal) => {
        read.push(path);
        return inner(path, offset, length, signal);
      };
      const model = await openDisc(source);
      expect(read.filter((p) => p.includes('/BACKUP/'))).toEqual([]);
      expect(model.warnings).toEqual([]);
      expect(model.summaries.map((s) => s.id)).toEqual(['00000', '00001']); // the backup's playlists are not listed twice
    });

    it('opens from the backup copies of a damaged index, MovieObject, playlist and clip info, with a warning each', async () => {
      const files = withBackup();
      for (const name of ['index.bdmv', 'MovieObject.bdmv', 'PLAYLIST/00001.mpls', 'CLIPINF/00002.clpi']) files[`Movie/BDMV/${name}`] = DAMAGED;
      const model = await openDisc(disc(files));
      expect(model.index.firstPlay).toMatchObject({ kind: 'hdmv', movieObjectId: 0 });
      expect(model.movieObjects?.objects).toHaveLength(1);
      expect(model.summaries.map((s) => [s.id, s.playable])).toEqual([['00000', true], ['00001', true]]);
      expect([...model.clips.keys()]).toEqual(['00001', '00002']);
      expect(model.warnings).toEqual([
        'index.bdmv was read from BDMV/BACKUP.',
        'Playlist 00001 was read from BDMV/BACKUP.',
        'MovieObject.bdmv was read from BDMV/BACKUP.',
        'Clip info 00002 was read from BDMV/BACKUP.',
      ]);
    });

    it('opens from the backup copies of files that are missing', async () => {
      const files = withBackup();
      for (const name of ['index.bdmv', 'MovieObject.bdmv', 'PLAYLIST/00001.mpls', 'CLIPINF/00002.clpi']) delete files[`Movie/BDMV/${name}`];
      const model = await openDisc(disc(files));
      expect(model.movieObjects).not.toBeNull();
      expect(model.summaries.map((s) => [s.id, s.playable, s.missingPaths])).toEqual([['00000', true, []], ['00001', true, []]]);
      expect([...model.clips.keys()]).toEqual(['00001', '00002']);
    });

    it('falls back when a read rejects, and reports the first failure when the backup fails too', async () => {
      const source = failingReads(disc(withBackup()), ['BDMV/PLAYLIST/00000.MPLS']);
      const model = await openDisc(source);
      expect(model.summaries.map((s) => s.id)).toEqual(['00000', '00001']);
      const both = failingReads(disc(withBackup()), ['BDMV/PLAYLIST/00000.MPLS', 'BDMV/BACKUP/PLAYLIST/00000.MPLS']);
      await expect(openDisc(both)).rejects.toThrow('unreadable BDMV/PLAYLIST/00000.MPLS');
    });

    it('reports the damage of the file itself when its backup is damaged too', async () => {
      const files = withBackup();
      files['Movie/BDMV/index.bdmv'] = DAMAGED;
      files['Movie/BDMV/BACKUP/index.bdmv'] = DAMAGED;
      await expect(openDisc(disc(files))).rejects.toMatchObject({ code: 'not-bdmv', paths: ['BDMV/INDEX.BDMV'] });
      files['Movie/BDMV/index.bdmv'] = baseFiles()['Movie/BDMV/index.bdmv']!;
      files['Movie/BDMV/PLAYLIST/00001.mpls'] = DAMAGED;
      files['Movie/BDMV/BACKUP/PLAYLIST/00001.mpls'] = DAMAGED;
      const model = await openDisc(disc(files));
      expect(model.summaries.map((s) => s.id)).toEqual(['00000']);
      expect(model.warnings).toEqual([expect.stringMatching(/^Skipped playlist 00001/)]);
    });

    it('loadClips and peekIndex take the backup copy too', async () => {
      const files = withBackup();
      files['Movie/BDMV/CLIPINF/00001.clpi'] = DAMAGED;
      delete files['Movie/BDMV/CLIPINF/00002.clpi'];
      files['Movie/BDMV/index.bdmv'] = DAMAGED;
      const clips = await loadClips(disc(files), ['00001', '00002']);
      expect([...clips.keys()]).toEqual(['00001', '00002']);
      expect((await peekIndex(disc(files)))?.topMenu).toMatchObject({ kind: 'hdmv', movieObjectId: 1 });
    });
  });

  it('loads movie objects and sounds', async () => {
    const files = baseFiles();
    files['Movie/BDMV/MovieObject.bdmv'] = buildMovieObjects([{ cmds: [asm.nop()] }]);
    files['Movie/BDMV/AUXDATA/sound.bdmv'] = buildSoundBdmv([{ channels: 1, samples: Int16Array.of(5) }]);
    const model = await openDisc(disc(files));
    expect(model.movieObjects?.objects.length).toBeGreaterThan(0);
    expect([...(model.sounds?.clips[0].samples ?? [])]).toEqual([5]);
    expect(model.warnings).toEqual([]);
  });

  it('ignores a damaged MovieObject.bdmv with a warning', async () => {
    const files = baseFiles();
    files['Movie/BDMV/MovieObject.bdmv'] = new Uint8Array([0x4d, 0x4f]);
    const model = await openDisc(disc(files));
    expect(model.movieObjects).toBeNull();
    expect(model.warnings[0]).toMatch(/^MovieObject\.bdmv/);
  });

  it('opens a BD-J disc without reading id.bdmv, even when it cannot be read', async () => {
    const files = baseFiles();
    files['Movie/BDMV/index.bdmv'] = buildIndex({ firstPlay: { kind: 'bdj', name: '00000' }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [] });
    files['Movie/CERTIFICATE/id.bdmv'] = new Uint8Array(104);
    const source = disc(files);
    const read = source.read.bind(source);
    source.read = (path, offset, length, signal) =>
      path === 'CERTIFICATE/ID.BDMV' ? Promise.reject(new Error('unreadable')) : read(path, offset, length, signal);
    const model = await openDisc(source);
    expect(model.usesBdj).toBe(true);
    expect('bdid' in model).toBe(false);
  });

  it('has no sounds and no warning when AUXDATA is absent', async () => {
    const model = await openDisc(disc(baseFiles()));
    expect(model.sounds).toBeNull();
    expect(model.movieObjects).toBeNull();
    expect(model.warnings).toEqual([]);
  });
});

describe('readBdid', () => {
  const id = (last: number): Uint8Array<ArrayBuffer> => {
    const b = new Uint8Array(104);
    b.set([...'BDID0200'].map((c) => c.charCodeAt(0)));
    b.set([0x7f, 0xff, 0x55, 0x53], 40);
    b[59] = last;
    return b;
  };

  it('reads id.bdmv first, then the backup copy when it does not parse, as bdid_get does', async () => {
    const files = { ...baseFiles(), 'Movie/CERTIFICATE/id.bdmv': id(1), 'Movie/CERTIFICATE/BACKUP/id.bdmv': id(2) };
    expect(await readBdid(disc(files))).toEqual({ orgId: '7fff5553', discId: '00000000000000000000000000000001' });
    files['Movie/CERTIFICATE/id.bdmv'] = new Uint8Array([0x42]);
    expect((await readBdid(disc(files)))?.discId).toBe('00000000000000000000000000000002');
  });

  it('falls back to the backup when reading id.bdmv rejects, and is null when neither file reads', async () => {
    const source = disc({ ...baseFiles(), 'Movie/CERTIFICATE/id.bdmv': id(1), 'Movie/CERTIFICATE/BACKUP/id.bdmv': id(2) });
    const read = source.read.bind(source);
    const failing = new Set(['CERTIFICATE/ID.BDMV']);
    source.read = (path, offset, length, signal) =>
      failing.has(path) ? Promise.reject(new Error('unreadable')) : read(path, offset, length, signal);
    expect((await readBdid(source))?.discId).toBe('00000000000000000000000000000002');
    failing.add('CERTIFICATE/BACKUP/ID.BDMV');
    expect(await readBdid(source)).toBeNull();
    expect(await readBdid(disc(baseFiles()))).toBeNull();
  });
});

describe('openDisc on a DVD', () => {
  const DVD = 'fixtures/synthetic/disc-dvd/VIDEO_TS';
  /** The synthetic DVD's IFO and BUP files (its VOBs left out: opening reads none), under `Name/VIDEO_TS/`. */
  const dvdFiles = (): Record<string, Uint8Array<ArrayBuffer>> =>
    Object.fromEntries(readdirSync(DVD).filter((n) => /\.(IFO|BUP)$/.test(n)).map((n) => [`My Dvd/VIDEO_TS/${n}`, new Uint8Array(readFileSync(join(DVD, n)))]));

  it('opens VIDEO_TS as a DVD model: the titles and menus as playlists, no index titles, clips or movie objects', async () => {
    const model = await openDisc(disc(dvdFiles()));
    expect(model.format).toBe('dvd');
    expect(model.dvd?.vmg.titles).toHaveLength(2);
    expect(model.summaries.map((s) => [s.id, s.chapterCount, s.playable])).toEqual([
      ['T01', 3, true],
      ['T02', 1, true],
    ]);
    // the VMG menu's PGC plays as a playlist too, for the menus; the picker lists titles only
    expect([...model.playlists.keys()]).toEqual(['T01', 'T02', 'Men-1']);
    expect(model.index.titles).toEqual([]);
    expect(model.usesBdj).toBe(false);
    expect(model.clips.size).toBe(0);
    expect(model.movieObjects).toBeNull();
    expect(model.sounds).toBeNull();
  });

  it('opens from the .BUP files when the IFOs are damaged', async () => {
    const files = dvdFiles();
    files['My Dvd/VIDEO_TS/VIDEO_TS.IFO'] = new Uint8Array(100);
    const model = await openDisc(disc(files));
    expect(model.summaries).toHaveLength(2);
  });

  it('fails with not-bdmv naming the IFO when neither copy parses', async () => {
    const files = dvdFiles();
    files['My Dvd/VIDEO_TS/VIDEO_TS.IFO'] = new Uint8Array(100);
    files['My Dvd/VIDEO_TS/VIDEO_TS.BUP'] = new Uint8Array(100);
    await expect(openDisc(disc(files))).rejects.toMatchObject({ code: 'not-bdmv', paths: ['VIDEO_TS/VIDEO_TS.IFO'] });
  });

  it('opens the titles of the title sets that parse, with a warning for one whose IFO and BUP are both damaged', async () => {
    const files = dvdFiles();
    files['My Dvd/VIDEO_TS/VTS_02_0.IFO'] = new Uint8Array(100);
    files['My Dvd/VIDEO_TS/VTS_02_0.BUP'] = new Uint8Array(100);
    const model = await openDisc(disc(files));
    expect(model.summaries.map((s) => s.id)).toEqual(['T01']);
    expect(model.warnings).toEqual([expect.stringContaining('Title set 2 is damaged')]);
  });

  it('passes a read failure on, not as damaged IFO files', async () => {
    const source = disc(dvdFiles());
    const read = source.read.bind(source);
    source.read = (path, ...rest) => (/VIDEO_TS\.(IFO|BUP)$/.test(path) ? Promise.reject(new Error('the NAS did not answer')) : read(path, ...rest));
    const opening = openDisc(source);
    await expect(opening).rejects.toThrow('the NAS did not answer');
    await expect(opening).rejects.not.toMatchObject({ code: 'not-bdmv' });
  });

  it('opens a disc holding VIDEO_TS but no BDMV/INDEX.BDMV as a DVD, even beside other BDMV files', async () => {
    const bdmvLeftovers = Object.fromEntries(Object.entries(baseFiles()).filter(([p]) => !p.endsWith('index.bdmv')).map(([p, b]) => [p.replace('Movie/', 'My Dvd/'), b]));
    const model = await openDisc(disc({ ...dvdFiles(), ...bdmvLeftovers }));
    expect(model.format).toBe('dvd');
    expect(model.summaries.map((s) => s.id)).toEqual(['T01', 'T02']);
  });

  it('keeps a Blu-ray a Blu-ray when the disc also holds VIDEO_TS', async () => {
    const model = await openDisc(disc({ ...baseFiles(), ...Object.fromEntries(Object.entries(dvdFiles()).map(([p, b]) => [p.replace('My Dvd/', 'Movie/'), b])) }));
    expect(model.format).toBe('bdmv');
    expect(model.dvd).toBeUndefined();
    expect(model.summaries[0]?.id).toBe('00000');
  });
});


describe('openDisc on a Video CD', () => {
  const image = (spec: Parameters<typeof buildVcd>[0] = { tracks: [{ packs: stillTrackPacks({ packs: 150 }) }, { packs: stillTrackPacks({ packs: 600 }), entries: [300] }] }): FileSource =>
    new FileSource(normalizeDiscPaths([...buildVcd(spec).files].map(([path, bytes]) => [`Lantern Road/${path}`, new Blob([bytes as BlobPart])] as const)));

  it('opens a cue sheet\'s image as a Video CD model: a playlist per track in disc order, named by track', async () => {
    const model = await openDisc(image());
    expect(model.format).toBe('vcd');
    expect(model.vcd?.tracks).toHaveLength(2);
    expect(model.summaries.map((s) => [s.id, s.name, s.durationUs, s.chapterCount, s.playable])).toEqual([
      ['T02', 'Track 1', 2_000_000, 1, true],
      ['T03', 'Track 2', 8_000_000, 2, true],
    ]);
    expect([...model.playlists.keys()]).toEqual(['T02', 'T03']);
    expect(model.index.titles).toEqual([]);
    expect(model.movieObjects).toBeNull();
    expect(model.usesBdj).toBe(false);
  });

  it('opens an image from its cue sheet and a track table beside it, reading nothing of the tracks (a NAS disc)', async () => {
    const files = buildVcd({ tracks: [{ packs: stillTrackPacks({ packs: 150 }) }, { packs: stillTrackPacks({ packs: 600 }), entries: [300] }] }).files;
    const full = await openVcd(memorySource(files));
    const source = memorySource(new Map([...files, [VCD_TABLE_PATH, vcdTable(full)]]));
    const model = await openDisc(source);
    expect(source.reads).toBe(2); // the table and the cue sheet
    expect(model.format).toBe('vcd');
    expect(model.vcd?.tracks).toEqual(full.tracks);
    expect(model.summaries.map((s) => s.name)).toEqual(['Track 1', 'Track 2']);
  });

  it('opens a Super Video CD image as format svcd, with the warning that its chapters are not read', async () => {
    const model = await openDisc(image({ kind: 'svcd', tracks: [{ packs: stillTrackPacks({ packs: 150 }) }] }));
    expect(model.format).toBe('svcd');
    expect(model.warnings.join(' ')).toMatch(/chapters/);
  });

  it('refuses an image that is no Video CD, and names a first track that is missing', async () => {
    await expect(openDisc(image({ noInfo: true, tracks: [{ packs: stillTrackPacks({ packs: 50 }) }] }))).rejects.toMatchObject({ code: 'not-bdmv', message: expect.stringMatching(/not a Video CD/) });
    const files = buildVcd({ tracks: [{ packs: stillTrackPacks({ packs: 50 }) }] }).files;
    files.delete('Disc (Track 1).bin');
    const source = new FileSource(new Map([...files].map(([path, bytes]) => [path.toUpperCase(), new Blob([bytes as BlobPart])])));
    await expect(openDisc(source)).rejects.toMatchObject({ code: 'missing-file', paths: ['Disc (Track 1).bin'] });
  });

  it('opens a copied MPEGAV folder', async () => {
    const source = new FileSource(new Map([['MPEGAV/AVSEQ01.DAT', new Blob([buildDat(stillTrackPacks({ packs: 150 })) as BlobPart])]]));
    const model = await openDisc(source);
    expect(model.format).toBe('vcd');
    expect(model.summaries.map((s) => s.id)).toEqual(['T02']);
  });

  it('asks a Blu-ray for no Video CD file, even with a cue sheet beside it', async () => {
    const asked: string[] = [];
    const source = disc({ ...baseFiles(), 'Movie/soundtrack.cue': new Uint8Array([0x46]) });
    const list = source.list.bind(source);
    source.list = (dir) => (asked.push(dir), list(dir));
    expect((await openDisc(source)).format).toBe('bdmv');
    expect(asked.filter((dir) => dir === '' || dir === 'MPEGAV' || dir === 'MPEG2')).toEqual([]);
  });
});

describe('openDisc on an HD DVD', () => {
  const playlist = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<Playlist xmlns="http://www.dvdforum.org/2005/HDDVDVideo/Playlist">
  <MediaAttributeList><VideoAttributeItem index="1" codec="MPEG-2"/><AudioAttributeItem index="1" codec="DD+"/></MediaAttributeList>
  <TitleSet timeBase="60fps">
    <Title titleNumber="1" titleDuration="00:00:01:00" displayName="Lantern Road">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:01:00" src="file:///dvddisc/HVDVD_TS/SHORT.MAP"><Video track="1" mediaAttr="1"/></PrimaryAudioVideoClip>
    </Title>
    <Title titleNumber="2" titleDuration="00:00:02:00" displayName="Starfall Wanderer">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:02:00" src="file:///dvddisc/HVDVD_TS/MAIN.MAP">
        <Video track="1" mediaAttr="1"/><Audio track="1" streamNumber="1" mediaAttr="1"/>
      </PrimaryAudioVideoClip>
    </Title>
    <Title titleNumber="3" titleDuration="00:00:09:00">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:09:00" src="file:///dvddisc/HVDVD_TS/GONE.MAP"><Video track="1" mediaAttr="1"/></PrimaryAudioVideoClip>
    </Title>
  </TitleSet>
</Playlist>`);
  const unit = { packs: 4, fields: 30 };
  const hdFiles = (): Record<string, Uint8Array<ArrayBuffer>> => ({
    'My HD DVD/ADV_OBJ/VPLST000.XPL': playlist,
    ...(Object.fromEntries(
      Object.entries(clipFiles([{ name: 'SHORT', units: [unit, unit] }, { name: 'MAIN', units: [unit, unit, unit, unit] }])).map(([p, b]) => [`My HD DVD/${p}`, b]),
    ) as Record<string, Uint8Array<ArrayBuffer>>),
  });

  it('opens HVDVD_TS as an HD DVD model: the titles as playlists, the longest first, no index titles or movie objects', async () => {
    const model = await openDisc(disc(hdFiles()));
    expect(model.format).toBe('hddvd');
    expect(model.hddvd?.playlist.titles).toHaveLength(3);
    expect(model.summaries.map((s) => [s.id, s.playable])).toEqual([['T02', true], ['T01', true], ['T03', false]]);
    expect(model.playlists.get('T02')?.playItems[0]?.clipId).toBe('MAIN');
    expect([model.index.titles.length, model.usesBdj, model.movieObjects, model.clips.size]).toEqual([0, false, null, 0]);
    expect(model.warnings).toEqual(['Clip GONE is not on the disc.']);
  });

  it('refuses a standard content disc and a damaged playlist with their own messages', async () => {
    const standard = hdFiles();
    delete standard['My HD DVD/ADV_OBJ/VPLST000.XPL'];
    await expect(openDisc(disc(standard))).rejects.toMatchObject({ code: 'hddvd-standard' });
    const damaged = { ...hdFiles(), 'My HD DVD/ADV_OBJ/VPLST000.XPL': new Uint8Array([0x3c, 0x61]) };
    await expect(openDisc(disc(damaged))).rejects.toMatchObject({ code: 'not-bdmv' });
  });

  it('opens a disc that also has a Blu-ray index or a DVD as that, and asks them for no HD DVD folder', async () => {
    const asked: string[] = [];
    const watch = (source: FileSource): FileSource => {
      const list = source.list.bind(source);
      source.list = (dir) => (asked.push(dir), list(dir));
      return source;
    };
    expect((await openDisc(watch(disc(baseFiles())))).format).toBe('bdmv');
    const dvdDir = 'fixtures/synthetic/disc-dvd/VIDEO_TS';
    const dvd = Object.fromEntries(readdirSync(dvdDir).filter((n) => /\.(IFO|BUP)$/.test(n)).map((n) => [`D/VIDEO_TS/${n}`, new Uint8Array(readFileSync(join(dvdDir, n)))]));
    expect((await openDisc(watch(disc(dvd)))).format).toBe('dvd');
    expect(asked.filter((dir) => dir === 'HVDVD_TS' || dir === 'ADV_OBJ')).toEqual([]);
  });
});
