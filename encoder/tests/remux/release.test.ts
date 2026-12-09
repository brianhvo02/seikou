// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EpisodePlan } from '../../src/plan/episodes';
import type { DtsHdLayout } from '../../src/remux/audio-layout';
import type { NasClient } from '../../src/nas/client';
import { checkReleasePart, fillTail, RemuxNameError, localReleaseFolders, nasReleaseFolders, releasePaths, releaseTokens, type FirstAudio, type ReleaseFolders, type ReleaseTokens, type VideoPicture } from '../../src/remux/release';

const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
const tokens: ReleaseTokens = { e: 1, res: '1080p', video: 'H.264', audio: 'FLAC2.0' };
/** An H.264 picture, which names a release the same whatever it is. */
const H264: VideoPicture = { codingType: 0x1b, hdr: 'sdr' };

let outDir: string;
beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), 'release-'));
});
afterEach(() => rmSync(outDir, { recursive: true, force: true }));

function plan(height: number, interlaced: boolean): EpisodePlan {
  return { video: { height, interlaced } } as unknown as EpisodePlan;
}
function audio(codingType: number, channels: number, lfe = 0): FirstAudio {
  return { codingType, layout: { channels, lfe } };
}
function dtsHd(codingType: number, layout: DtsHdLayout): FirstAudio {
  return { codingType, layout };
}

describe('release names', () => {
  it('names an episode, an extra and the folder', async () => {
    const folder = 'Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp';
    const ep = await releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: null, folderTokens: tokens });
    expect(ep).toEqual({
      folder,
      file: join(folder, 'Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv'),
    });
    const ex = await releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: 'NCOP1', folderTokens: tokens });
    expect(ex.file).toBe(join(folder, 'Extras', 'Lantern.Road.S02.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv'));
  });

  it('adds extras to the existing release folder', async () => {
    const folder = 'Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp';
    mkdirSync(join(outDir, folder));
    const episode = join(outDir, folder, 'Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv');
    writeFileSync(episode, 'x');
    const own = { ...tokens, audio: 'DD2.0' };
    const ex = await releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens: own, extra: 'NCED1', folderTokens: own });
    expect(ex.folder).toBe(folder);
    expect(ex.file).toBe(join(folder, 'Extras', 'Lantern.Road.S02.NCED1.1080p.BluRay.Remux.DD2.0.H.264-grp.mkv'));
    expect(readdirSync(join(outDir, folder))).toEqual(['Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv']);
  });

  it('refuses an unknown tail token', () => {
    expect(() => checkReleasePart('{res}.{n}-grp', 'tail')).toThrow(RemuxNameError);
    expect(() => checkReleasePart(TAIL, 'tail')).not.toThrow();
  });

  it('refuses a slash in the release base', () => {
    for (const bad of ['a/b', 'a\\b', 'a..b', '', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b']) {
      expect(() => checkReleasePart(bad, 'release')).toThrow(/release/);
    }
    expect(() => checkReleasePart('Lantern.Road.S02', 'release')).not.toThrow();
  });

  it('names 1080i and 5.1', () => {
    expect(releaseTokens(plan(1080, true), audio(0x81, 6, 1), 3, H264)).toEqual({ e: 3, res: '1080i', video: 'H.264', audio: 'DD5.1' });
    expect(releaseTokens(plan(720, false), audio(0x84, 8, 1), null, H264)).toMatchObject({ res: '720p', audio: 'DDP7.1' });
    expect(releaseTokens(plan(2160, false), audio(0x80, 2), 1, H264)).toMatchObject({ res: '2160p', audio: 'FLAC2.0' });
    expect(releaseTokens(plan(576, false), audio(0x82, 1), 1, H264)).toMatchObject({ res: '576p', audio: 'DTS1.0' });
    expect(releaseTokens(plan(480, true), audio(0x82, 6, 1), 1, H264)).toMatchObject({ res: '480i' });
    expect(releaseTokens(plan(1080, false), audio(0x80, 3), 1, H264)).toMatchObject({ audio: 'FLAC3.0' });
    expect(releaseTokens(plan(1080, false), audio(0x80, 8, 1), 1, H264)).toMatchObject({ audio: 'FLAC7.1' });
    expect(fillTail(TAIL, { e: 1, res: '1080i', video: 'H.264', audio: 'DD5.1' })).toBe('1080i.BluRay.Remux.DD5.1.H.264-grp');
  });

  it('names TrueHD7.1.Atmos and TrueHD5.1', () => {
    expect(releaseTokens(plan(2160, false), { codingType: 0x83, layout: { channels: 8, lfe: 1, atmos: true } }, 1, H264).audio).toBe('TrueHD7.1.Atmos');
    expect(releaseTokens(plan(1080, false), { codingType: 0x83, layout: { channels: 6, lfe: 1, atmos: false } }, 1, H264).audio).toBe('TrueHD5.1');
    expect(releaseTokens(plan(1080, false), audio(0x83, 8, 1), 1, H264).audio).toBe('TrueHD7.1');
    expect(fillTail(TAIL, { e: 1, res: '2160p', video: 'HEVC', audio: 'TrueHD7.1.Atmos' })).toBe('2160p.BluRay.Remux.TrueHD7.1.Atmos.HEVC-grp');
  });

  it('names HEVC, HDR10 and Dolby Vision', () => {
    const video = (picture: VideoPicture): string => releaseTokens(plan(1080, false), audio(0x83, 6, 1), 1, picture).video;
    // H.264 is H.264 whatever its picture.
    expect(video(H264)).toBe('H.264');
    expect(video({ codingType: 0x1b, hdr: 'sdr', transfer: 1 })).toBe('H.264');
    // HEVC by its transfer (H.273: 1 BT.709, 16 PQ, 18 HLG) and whether it carries Dolby Vision.
    expect(video({ codingType: 0x24, hdr: 'sdr', transfer: 1 })).toBe('HEVC');
    expect(video({ codingType: 0x24, hdr: 'sdr' })).toBe('HEVC');
    expect(video({ codingType: 0x24, hdr: 'hdr10', transfer: 16 })).toBe('HDR10.HEVC');
    expect(video({ codingType: 0x24, hdr: 'sdr', transfer: 18 })).toBe('HLG.HEVC');
    expect(video({ codingType: 0x24, hdr: 'dv', transfer: 16 })).toBe('DV.HDR10.HEVC');
    // Profile 8 on an SDR or an HLG base layer.
    expect(video({ codingType: 0x24, hdr: 'dv', transfer: 1 })).toBe('DV.HEVC');
    expect(video({ codingType: 0x24, hdr: 'dv' })).toBe('DV.HEVC');
    expect(video({ codingType: 0x24, hdr: 'dv', transfer: 18 })).toBe('DV.HLG.HEVC');
    const tokens = releaseTokens(plan(2160, false), { codingType: 0x83, layout: { channels: 8, lfe: 1, atmos: true } }, 1, { codingType: 0x24, hdr: 'dv', transfer: 16 });
    expect(fillTail(TAIL, tokens)).toBe('2160p.BluRay.Remux.TrueHD7.1.Atmos.DV.HDR10.HEVC-grp');
  });

  it('writes audio tags in the owner\'s style', () => {
    const tag = (first: FirstAudio): string => releaseTokens(plan(1080, false), first, 1, H264).audio;
    expect(tag(audio(0x80, 2))).toBe('FLAC2.0');
    expect(tag(audio(0x81, 2))).toBe('DD2.0');
    expect(tag(audio(0x81, 6, 1))).toBe('DD5.1');
    expect(tag(audio(0x82, 6, 1))).toBe('DTS5.1');
    expect(tag(audio(0x84, 6, 1))).toBe('DDP5.1');
    expect(tag({ codingType: 0x83, layout: { channels: 6, lfe: 1, atmos: false } })).toBe('TrueHD5.1');
    expect(tag({ codingType: 0x83, layout: { channels: 8, lfe: 1, atmos: false } })).toBe('TrueHD7.1');
    expect(tag({ codingType: 0x83, layout: { channels: 8, lfe: 1, atmos: true } })).toBe('TrueHD7.1.Atmos');
    expect(tag(dtsHd(0x86, { channels: 6, lfe: 1, kind: 'ma', dtsx: false }))).toBe('DTS-HD.MA5.1');
    expect(tag(dtsHd(0x86, { channels: 6, lfe: 1, kind: 'hra', dtsx: false }))).toBe('DTS-HD.HRA5.1');
    expect(tag(dtsHd(0x85, { channels: 6, lfe: 1, kind: 'hra', dtsx: false }))).toBe('DTS-HD.HRA5.1');
    expect(tag(dtsHd(0x86, { channels: 8, lfe: 1, kind: 'ma', dtsx: true }))).toBe('DTS-X7.1');
  });

  it('does not reuse a folder when two start with the base', async () => {
    mkdirSync(join(outDir, 'Lantern.Road.S02.720p.WEB-grp'));
    mkdirSync(join(outDir, 'Lantern.Road.S02.480p.DVD-grp'));
    const ex = await releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: null, folderTokens: tokens });
    expect(ex.folder).toBe('Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp');
  });

  it('refuses a label of one dot and a coding type it has no name for', () => {
    expect(() => checkReleasePart('.', 'label')).toThrow(RemuxNameError);
    expect(() => releaseTokens(plan(1080, false), audio(0xa2, 6, 1), 1, H264)).toThrow(RemuxNameError);
    expect(() => releaseTokens(plan(1080, false), audio(0xa2, 6, 1), 1, H264)).toThrow(/0xa2/);
    expect(() => releaseTokens(plan(1080, false), undefined, 1, H264)).toThrow(RemuxNameError);
  });

  it('adds to an existing folder only when it differs in {audio} alone', async () => {
    const other = join(outDir, 'Lantern.Road.S02.1080p.BluRay.Remux.DD2.0.H.264-grp');
    mkdirSync(other);
    const reused = await releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: null, folderTokens: tokens });
    expect(reused.folder).toBe('Lantern.Road.S02.1080p.BluRay.Remux.DD2.0.H.264-grp');
    rmSync(other, { recursive: true });
    mkdirSync(join(outDir, 'Lantern.Road.S02.720p.BluRay.Remux.FLAC2.0.H.264-grp'));
    mkdirSync(join(outDir, 'Lantern.Road.S02.1080i.BluRay.Remux.FLAC2.0.H.264-grp'));
    mkdirSync(join(outDir, 'Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.HEVC-grp'));
    const fresh = await releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: null, folderTokens: tokens });
    expect(fresh.folder).toBe('Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp');
  });

  it('refuses an episode without a number', async () => {
    await expect(
      releasePaths({ folders: localReleaseFolders(outDir), base: 'Lantern.Road.S02', tail: TAIL, tokens: { ...tokens, e: null }, extra: null, folderTokens: tokens }),
    ).rejects.toThrow('has no episode number on the Episodes page');
  });
});

describe('release folders from a lister', () => {
  const NAME = 'Lantern.Road.S02.1080p.BluRay.Remux.DD2.0.H.264-grp';
  const lister = (folders: { name: string; files: string[] }[]): ReleaseFolders => ({ list: async () => folders, exists: async () => false });

  it('joins a folder that differs only in {audio}', async () => {
    const ep = await releasePaths({ folders: lister([{ name: NAME, files: [] }]), base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: null, folderTokens: tokens });
    expect(ep.folder).toBe(NAME);
    expect(ep.file).toBe(`${NAME}/Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv`);
  });

  it('asks the NAS once for every name', async () => {
    let calls = 0;
    const client = { json: async () => (calls++, { folders: [{ name: NAME, files: ['a.mkv'] }] }) } as unknown as NasClient;
    const folders = nasReleaseFolders(client);
    await releasePaths({ folders, base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: null, folderTokens: tokens });
    await releasePaths({ folders, base: 'Lantern.Road.S02', tail: TAIL, tokens, extra: 'NCOP1', folderTokens: tokens });
    expect(calls).toBe(1);
    expect(await folders.list()).toEqual([{ name: NAME, files: ['a.mkv'] }]);
  });
});

describe('releaseTokens with a second disc', () => {
  it('puts Dual-Audio before the first audio', () => {
    expect(releaseTokens(plan(1080, false), audio(0x80, 2), 1, H264, { dualAudio: true }).audio).toBe('Dual-Audio.FLAC2.0');
    expect(releaseTokens(plan(1080, false), audio(0x80, 2), 1, H264).audio).toBe('FLAC2.0');
  });
});
