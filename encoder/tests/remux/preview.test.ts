// SPDX-License-Identifier: LGPL-3.0-or-later
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discKeyOfFolder } from '../../src/disc/disc-key';
import { encodeEpisodes } from '../../src/encode';
import { EpisodeInfoStore, type EpisodeInfo } from '../../src/plan/episode-info';
import { previewRemux } from '../../src/remux/preview';
import { fx } from '../paths';

/** The HD remux disc: HEVC HDR10 with a Dolby Vision enhancement layer, TrueHD 5.1, DTS-HD MA 5.1 and DTS 5.1. */
const HD = fx('../fixtures/synthetic/disc-remux-hd');
const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
const BASE = 'Lantern.Road.S01';
const RELEASE = 'Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp';
const OWN = { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 } as const;

/** Episode info numbering the groups that start at playlist chapters 1 and 3 as episodes 1 and 2. */
const NUMBERED: Omit<EpisodeInfo, 'savedAt'> = {
  chapterNames: {},
  titles: { '1': { title: OWN, episode: 1, name: null }, '3': { title: OWN, episode: 2, name: null } },
};

/** A copy of disc-remux-hd and a data folder holding `info` for its playlist 00000. */
async function setUp(info: Omit<EpisodeInfo, 'savedAt'> = NUMBERED): Promise<{ discDir: string; dataDir: string; outDir: string }> {
  const discDir = join(mkdtempSync(join(tmpdir(), 'preview-disc-')), 'disc');
  cpSync(HD, discDir, { recursive: true, dereference: true });
  return withInfo(discDir, info);
}

/** A data and an output folder for `discDir`, with `info` saved for its playlist 00000. */
async function withInfo(discDir: string, info: Omit<EpisodeInfo, 'savedAt'>): Promise<{ discDir: string; dataDir: string; outDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'preview-data-'));
  const outDir = mkdtempSync(join(tmpdir(), 'preview-out-'));
  await new EpisodeInfoStore(dataDir).save((await discKeyOfFolder(discDir)).key, '00000', info);
  return { discDir, dataDir, outDir };
}

/**
 * A NAS mirror of disc-remux-hd: the copy with a `fetch.json` saying each clip holds `held(size)` of its bytes. The
 * clips' bytes stay on disk whole, so a read past what the record says it holds would still find them.
 */
async function mirror(held: (size: number, name: string) => [number, number][]): Promise<{ discDir: string; dataDir: string; outDir: string; state: string }> {
  const discDir = join(mkdtempSync(join(tmpdir(), 'preview-mirror-')), 'disc');
  cpSync(HD, discDir, { recursive: true, dereference: true });
  const files: Record<string, number> = {};
  const ranges: Record<string, [number, number][]> = {};
  for (const name of readdirSync(join(discDir, 'BDMV/STREAM'))) {
    const size = statSync(join(discDir, 'BDMV/STREAM', name)).size;
    const path = `BDMV/STREAM/${name.toUpperCase()}`;
    files[path] = size;
    ranges[path] = held(size, name);
  }
  const state = JSON.stringify({ discId: 'd1', discIds: ['d1'], metadataFrom: 'd1', discKey: 'k', label: 'disc', files, ranges, heads: [] });
  writeFileSync(join(discDir, 'fetch.json'), state);
  return { ...(await withInfo(discDir, NUMBERED)), state };
}

const options = (s: { discDir: string; dataDir: string; outDir: string }, headsOnly = false) => ({
  ...s,
  playlistId: '00000',
  episodes: '1-2,3-4',
  base: BASE,
  tail: TAIL,
  headsOnly,
});

describe('previewRemux', () => {
  it('names the files the run writes', async () => {
    const s = await setUp();
    const preview = await previewRemux(options(s));
    expect(preview.folder).toBe(join(s.outDir, RELEASE));
    expect(preview.folderExists).toBe(false);
    expect(preview.unfilled).toEqual([]);
    expect(preview.files).toEqual([
      { episode: 1, path: join(s.outDir, RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'), extra: null, exists: false },
      { episode: 2, path: join(s.outDir, RELEASE, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'), extra: null, exists: false },
    ]);
    // The run itself writes exactly those files (the disc has no LPCM, so no tool is needed).
    const written = await encodeEpisodes(
      {
        discDir: s.discDir,
        playlistId: '00000',
        episodes: '1-2,3-4',
        outDir: s.outDir,
        namePattern: 'ignored-{n}',
        crf: 0,
        preset: 0,
        filmGrain: 0,
        extraSvtArgs: [],
        cacheDir: join(s.dataDir, 'cache'),
        tools: { vspipe: '/nonexistent/vspipe', flac: '/nonexistent/flac' },
        dataDir: s.dataDir,
        noSubtitles: false,
        noPgs: false,
        remux: { base: BASE, tail: TAIL, extras: {} },
      },
      () => {},
    );
    expect(written).toEqual(preview.files.map((f) => f.path));
  }, 120_000);

  it('lists an extra under Extras/', async () => {
    const s = await setUp({ ...NUMBERED, titles: { '1': NUMBERED.titles['1']! }, extras: { '3': 'NCOP1' } });
    const preview = await previewRemux(options(s));
    expect(preview.files[1]).toEqual({
      episode: 2,
      path: join(s.outDir, RELEASE, 'Extras', 'Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
      extra: 'NCOP1',
      exists: false,
    });
  });

  it('says when the folder exists', async () => {
    const s = await setUp();
    mkdirSync(join(s.outDir, RELEASE));
    const preview = await previewRemux(options(s));
    expect(preview.folderExists).toBe(true);
    expect(preview.folder).toBe(join(s.outDir, RELEASE));
  });

  it('marks a file the lister names as one the run replaces', async () => {
    const s = await setUp();
    const file = 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv';
    const listing = [{ name: RELEASE, files: [file] }];
    const folders = { list: async () => listing, exists: async (p: string) => p === RELEASE || p === `${RELEASE}/${file}` };
    const preview = await previewRemux({ ...options(s), folders });
    expect(preview.folderExists).toBe(true);
    expect(preview.files.map((f) => f.exists)).toEqual([false, true]);
  });

  it('marks a symlinked file and a differently-cased file as replaced', async () => {
    const s = await setUp();
    const dir = join(s.outDir, RELEASE);
    mkdirSync(dir);
    const target = join(s.outDir, 'elsewhere.mkv');
    writeFileSync(target, 'x');
    symlinkSync(target, join(dir, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'));
    const upper = join(dir, 'LANTERN.ROAD.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv');
    writeFileSync(upper, 'x');
    const insensitive = existsSync(join(dir, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'));
    const preview = await previewRemux(options(s));
    expect(preview.files[0]!.exists).toBe(true);
    if (insensitive) expect(preview.files[1]!.exists).toBe(true);
  });

  it('says which files are there already', async () => {
    const s = await setUp();
    mkdirSync(join(s.outDir, RELEASE));
    writeFileSync(join(s.outDir, RELEASE, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'), 'old');
    const preview = await previewRemux(options(s));
    expect(preview.files.map((f) => f.exists)).toEqual([false, true]);
  });

  it('counts a name with a token still to fill as not there, even when a file of that name is', async () => {
    const s = await mirror(() => []);
    const folder = join(s.outDir, 'Lantern.Road.S01.1080p.BluRay.Remux.{audio}.{video}-grp');
    mkdirSync(folder);
    writeFileSync(join(folder, 'Lantern.Road.S01E01.1080p.BluRay.Remux.{audio}.{video}-grp.mkv'), 'old');
    const preview = await previewRemux(options(s, true));
    expect(preview.files.map((f) => f.exists)).toEqual([false, false]);
  });

  it('fills from clip heads only', async () => {
    const s = await mirror((size) => [[0, Math.min(size, 4 * 1024 * 1024)]]);
    const preview = await previewRemux(options(s, true));
    expect(preview.unfilled).toEqual([]);
    expect(preview.folder).toBe(join(s.outDir, RELEASE));
    expect(preview.files.map((f) => relative(s.outDir, f.path))).toEqual([
      join(RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
      join(RELEASE, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
    ]);
    // Nothing was fetched: the mirror's record is as it was.
    expect(readFileSync(join(s.discDir, 'fetch.json'), 'utf8')).toBe(s.state);
  });

  it("leaves a token it can't read", async () => {
    const s = await mirror(() => []);
    const preview = await previewRemux(options(s, true));
    expect(preview.unfilled).toEqual(['{audio}', '{video}']);
    expect(preview.folder).toBe(join(s.outDir, 'Lantern.Road.S01.1080p.BluRay.Remux.{audio}.{video}-grp'));
    expect(preview.files.map((f) => relative(s.outDir, f.path))).toEqual([
      join('Lantern.Road.S01.1080p.BluRay.Remux.{audio}.{video}-grp', 'Lantern.Road.S01E01.1080p.BluRay.Remux.{audio}.{video}-grp.mkv'),
      join('Lantern.Road.S01.1080p.BluRay.Remux.{audio}.{video}-grp', 'Lantern.Road.S01E02.1080p.BluRay.Remux.{audio}.{video}-grp.mkv'),
    ]);
    expect(readFileSync(join(s.discDir, 'fetch.json'), 'utf8')).toBe(s.state);
  });

  it('reads only the bytes a mirror holds, even when the clip on disk is whole', async () => {
    // Held: only the first 1 KiB, far short of a PES; the clips on disk are whole.
    const s = await mirror(() => [[0, 1024]]);
    const preview = await previewRemux(options(s, true));
    expect(preview.unfilled).toEqual(['{audio}', '{video}']);
  });

  it('leaves only the tokens of the episode it has no bytes for', async () => {
    // The mirror holds clip 00001 (episode 1) whole and nothing of clip 00002 (episode 2).
    const s = await mirror((size, name) => (name === '00001.m2ts' ? [[0, size]] : []));
    const preview = await previewRemux(options(s, true));
    expect(preview.unfilled).toEqual(['{audio}', '{video}']);
    expect(preview.files.map((f) => relative(s.outDir, f.path))).toEqual([
      join(RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
      join(RELEASE, 'Lantern.Road.S01E02.1080p.BluRay.Remux.{audio}.{video}-grp.mkv'),
    ]);
  });

  it('reads an episode that starts inside a play item from its own start', async () => {
    // Episode 2 starts at chapter 2, 1 s into clip 00001 (on its CRA), well past a 256 KiB window at the clip's start.
    const s = await setUp({ chapterNames: {}, titles: { '1': { title: OWN, episode: 1, name: null }, '2': { title: OWN, episode: 2, name: null } } });
    const preview = await previewRemux({ ...options(s), episodes: '1,2-4', windowBytes: 256 * 1024 });
    expect(preview.unfilled).toEqual([]);
    expect(preview.files.map((f) => relative(s.outDir, f.path))).toEqual([
      join(RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
      join(RELEASE, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
    ]);
  });
});
