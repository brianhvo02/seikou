import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DiscEntry } from '@seikou/nas/nas-api';
import { CodingType } from '@seikou/bdmv/stream-types';
import { buildClpi, buildIndex, buildMpls } from '../../../tests/helpers/bdmv-builders';
import { IsoTrees } from '../iso';
import { catalogueNumbers, readFolderEvidence, readIsoEvidence } from './evidence';

const FIXTURES = join(import.meta.dirname, '../../../fixtures/synthetic');
let tmp: string;

const put = (path: string, bytes: Uint8Array | string): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
};
const bdmt = (lang: string, name: string): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n<disclib xmlns="urn:BDA:bdmv;disclib" xmlns:di="urn:BDA:bdmv;discinfo">\n` +
  `<di:discinfo><di:title><di:name>${name}</di:name><di:alternative>x</di:alternative></di:title>` +
  `<di:language>${lang}</di:language></di:discinfo></disclib>\n`;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'evidence-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('readFolderEvidence', () => {
  const rel = 'media0-dl/[BDMV][Foo][Vol.1-6 Fin]/Vol.3/BD';
  const entry: DiscEntry = { id: 'disc-3', name: 'BD', path: rel, kind: 'folder', sizeBytes: 0 };

  beforeEach(() => {
    const bdmv = join(tmp, 'BD/BDMV');
    put(join(bdmv, 'index.bdmv'), buildIndex({ firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [] }));
    // 00001: two play items of 600 s and 30 s, three entry marks and one link mark.
    put(
      join(bdmv, 'PLAYLIST/00001.mpls'),
      buildMpls({
        playItems: [
          { clipId: '00001', inTime: 45_000, outTime: 45_000 + 600 * 45_000 },
          { clipId: '00002', inTime: 0, outTime: 30 * 45_000 },
        ],
        marks: [
          { playItemRef: 0, time: 45_000 },
          { playItemRef: 0, time: 45_000 * 300 },
          { playItemRef: 1, time: 0 },
          { playItemRef: 1, time: 45_000, type: 2 },
        ],
      }),
    );
    put(join(bdmv, 'PLAYLIST/00002.MPLS'), buildMpls({ playItems: [{ clipId: '00002', inTime: 0, outTime: 22_500 }] }));
    put(join(bdmv, 'PLAYLIST/00003.mpls'), 'not a playlist');
    put(join(bdmv, 'STREAM/00002.m2ts'), new Uint8Array(3));
    put(join(bdmv, 'STREAM/00001.m2ts'), new Uint8Array(5));
    put(join(bdmv, 'META/DL/bdmt_jpn.xml'), bdmt('jpn', 'フー &amp; バー 第3巻'));
    put(join(bdmv, 'META/DL/BDMT_ENG.XML'), bdmt('eng', ' Foo &amp; Bar Vol.3 [EFGH-1234] '));
    put(join(bdmv, 'META/DL/thumb.jpg'), 'jpeg');
  });

  it('records titles, segments, playlists, the fingerprint and catalogue numbers', async () => {
    const ev = await readFolderEvidence(entry, join(tmp, 'BD'));
    expect(ev.discId).toBe('disc-3');
    expect(ev.path).toBe(rel);
    expect(ev.discTitles).toEqual([
      { lang: 'eng', name: 'Foo & Bar Vol.3 [EFGH-1234]' },
      { lang: 'jpn', name: 'フー & バー 第3巻' },
    ]);
    expect(ev.segments).toEqual(['[BDMV][Foo][Vol.1-6 Fin]', 'Vol.3', 'BD']);
    expect(ev.playlists).toEqual([
      { id: '00001', durationS: 630, chapters: 3, clips: ['00001', '00002'], items: [600, 30], marks: [0, 299, 600] },
      { id: '00002', durationS: 0.5, chapters: 0, clips: ['00002'], items: [0.5], marks: [] },
    ]);
    // 00001.m2ts (5 bytes) then 00002.m2ts (3 bytes).
    expect(ev.fingerprint).toBe('656406AF0870C6AEF535497CA7F1C439');
    expect(ev.catalogueNumbers).toEqual(['EFGH-1234']);
  });

  it('skips a numeric entity that is not a code point', async () => {
    // the same name as the fixture's file, so it replaces it on case-sensitive file systems too
    put(join(tmp, 'BD/BDMV/META/DL/BDMT_ENG.XML'), bdmt('eng', 'Foo&#x110000; &#99999999; Bar&#33;'));
    const ev = await readFolderEvidence(entry, join(tmp, 'BD'));
    expect(ev.discTitles.find((t) => t.lang === 'eng')?.name).toBe('Foo Bar!');
  });

  it('reads directories through the given lister', async () => {
    const listed: string[] = [];
    const ev = await readFolderEvidence(entry, join(tmp, 'BD'), async (abs) => {
      listed.push(abs);
      return readdirSync(abs, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory(), isFile: e.isFile() }));
    });
    expect(ev.playlists).toHaveLength(2);
    expect(listed).toContain(join(tmp, 'BD/BDMV/META/DL'));
  });

  it("leaves out the folder named BDMV of a disc packed one level down", async () => {
    put(join(tmp, 'Vol 2/BDMV/BDMV/index.bdmv'), 'x');
    const ev = await readFolderEvidence({ ...entry, path: 'media0/Show/Vol 2/BDMV' }, join(tmp, 'Vol 2/BDMV'));
    expect(ev.segments).toEqual(['Show', 'Vol 2']);
    expect(ev.path).toBe('media0/Show/Vol 2/BDMV');
  });

  it('copes with a disc that has no playlists, streams or metadata', async () => {
    put(join(tmp, 'Bare/BDMV/index.bdmv'), 'x');
    const ev = await readFolderEvidence({ ...entry, path: 'media0/Bare' }, join(tmp, 'Bare'));
    expect(ev).toEqual({ discId: 'disc-3', path: 'media0/Bare', fingerprint: null, discTitles: [], segments: ['Bare'], catalogueNumbers: [], playlists: [], dynamicRange: null, languages: null, languagesFrom: 'main-title', threeD: false });
  });
});

describe('the dynamic range of the main title', () => {
  const entry: DiscEntry = { id: 'uhd-1', name: 'UHD', path: 'media0/UHD', kind: 'folder', sizeBytes: 0 };
  const hevcVideo = [{ pid: 0x1011, codingType: CodingType.HEVC, format: 8 }];
  const clpi = (dynamicRange: number): Uint8Array =>
    buildClpi({
      numSourcePackets: 10,
      streams: [{ pid: 0x1011, codingType: CodingType.HEVC, format: 8, dynamicRange, colorSpace: 2 }],
      presentationStart: 0,
      presentationEnd: 45_000 * 60,
      epMaps: [{ pid: 0x1011, entries: [{ pts: 0, spn: 0 }] }],
    });

  beforeEach(() => {
    const bdmv = join(tmp, 'UHD/BDMV');
    put(join(bdmv, 'index.bdmv'), buildIndex({ firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [] }));
    // 00001 is the feature (two clips, the second the longer), 00002 a short SDR trailer
    put(
      join(bdmv, 'PLAYLIST/00001.mpls'),
      buildMpls({
        playItems: [
          { clipId: '00001', inTime: 0, outTime: 45_000 * 600, video: hevcVideo },
          { clipId: '00002', inTime: 0, outTime: 45_000 * 1200, video: hevcVideo },
        ],
      }),
    );
    put(join(bdmv, 'PLAYLIST/00002.mpls'), buildMpls({ playItems: [{ clipId: '00003', inTime: 0, outTime: 45_000 * 60, video: hevcVideo }] }));
    for (const id of ['00001', '00002', '00003']) put(join(bdmv, `STREAM/${id}.m2ts`), new Uint8Array(4));
    put(join(bdmv, 'CLIPINF/00001.clpi'), clpi(1));
    put(join(bdmv, 'CLIPINF/00002.clpi'), clpi(1));
    put(join(bdmv, 'CLIPINF/00003.clpi'), clpi(0));
  });

  it("is the main title's, from its clips' CLPI", async () => {
    expect((await readFolderEvidence(entry, join(tmp, 'UHD'))).dynamicRange).toBe('hdr10');
  });

  it('says a disc with stereoscopic streams holds a 3D picture, and no other', async () => {
    expect((await readFolderEvidence(entry, join(tmp, 'UHD'))).threeD).toBe(false);
    put(join(tmp, 'UHD/BDMV/STREAM/SSIF/00001.ssif'), new Uint8Array(4));
    expect((await readFolderEvidence(entry, join(tmp, 'UHD'))).threeD).toBe(true);
  });

  it("reads a damaged or missing CLPI from the disc's BACKUP folder", async () => {
    put(join(tmp, 'UHD/BDMV/CLIPINF/00001.clpi'), 'not a clip');
    rmSync(join(tmp, 'UHD/BDMV/CLIPINF/00002.clpi'));
    put(join(tmp, 'UHD/BDMV/BACKUP/CLIPINF/00001.clpi'), clpi(1));
    put(join(tmp, 'UHD/BDMV/BACKUP/CLIPINF/00002.clpi'), clpi(1));
    expect((await readFolderEvidence(entry, join(tmp, 'UHD'))).dynamicRange).toBe('hdr10');
  });

  it("reads a damaged or missing playlist from the disc's BACKUP folder, and no other backup", async () => {
    const before = await readFolderEvidence(entry, join(tmp, 'UHD'));
    const good = buildMpls({ playItems: [{ clipId: '00003', inTime: 0, outTime: 45_000 * 60, video: hevcVideo }] });
    put(join(tmp, 'UHD/BDMV/PLAYLIST/00002.mpls'), 'not a playlist');
    put(join(tmp, 'UHD/BDMV/BACKUP/PLAYLIST/00002.mpls'), good);
    // a backup of a playlist that reads is not a second playlist, even when it differs
    put(join(tmp, 'UHD/BDMV/BACKUP/PLAYLIST/00001.mpls'), good);
    expect(await readFolderEvidence(entry, join(tmp, 'UHD'))).toEqual(before);
    rmSync(join(tmp, 'UHD/BDMV/PLAYLIST/00002.mpls'));
    expect(await readFolderEvidence(entry, join(tmp, 'UHD'))).toEqual(before);
  });

  it("is null when the main title's CLPI can't be read, and the rest of the evidence is unchanged", async () => {
    const before = await readFolderEvidence(entry, join(tmp, 'UHD'));
    put(join(tmp, 'UHD/BDMV/CLIPINF/00001.clpi'), 'not a clip');
    put(join(tmp, 'UHD/BDMV/CLIPINF/00002.clpi'), 'not a clip');
    const after = await readFolderEvidence(entry, join(tmp, 'UHD'));
    expect(after.dynamicRange).toBeNull();
    expect({ ...after, dynamicRange: before.dynamicRange }).toEqual(before);
  });

  it('chooses the main title as the app does, among playlists whose clips are on the disc', async () => {
    // a longer SDR playlist whose clips were left out of a main-movie-only copy
    put(join(tmp, 'UHD/BDMV/PLAYLIST/00003.mpls'), buildMpls({ playItems: [{ clipId: '00009', inTime: 0, outTime: 45_000 * 3600, video: hevcVideo }] }));
    expect((await readFolderEvidence(entry, join(tmp, 'UHD'))).dynamicRange).toBe('hdr10');
  });

  it('is null for an H.264 disc', async () => {
    expect((await readFolderEvidence(entry, join(FIXTURES, 'disc1'))).dynamicRange).toBeNull();
  });
});

describe('stream languages', () => {
  it('reads the audio of disc1', async () => {
    const ev = await readFolderEvidence({ id: 'd', name: 'disc1', path: 'media0/disc1', kind: 'folder', sizeBytes: 0 }, join(FIXTURES, 'disc1'));
    expect(ev.languages?.audio).toEqual(['eng']);
  });

  it('reads the PG languages of disc-subs', async () => {
    const ev = await readFolderEvidence({ id: 'd', name: 'disc-subs', path: 'media0/disc-subs', kind: 'folder', sizeBytes: 0 }, join(FIXTURES, 'disc-subs'));
    expect(ev.languages?.audio.length).toBeGreaterThan(0);
    expect(ev.languages?.subtitles.length).toBeGreaterThan(0);
  });

  it("takes the longest playlist's streams, in stream order, once each", async () => {
    const bdmv = join(tmp, 'L/BDMV');
    const item = (clipId: string, outTime: number, audio: string[], pg: string[]) => ({
      clipId, inTime: 0, outTime,
      audio: audio.map((lang) => ({ pid: 0x1100, codingType: CodingType.AC3, lang })),
      pg: pg.map((lang) => ({ pid: 0x1200, codingType: CodingType.PG, lang })),
    });
    put(join(bdmv, 'PLAYLIST/00001.mpls'), buildMpls({ playItems: [item('00001', 45_000 * 10, ['eng'], ['eng'])] }));
    put(join(bdmv, 'PLAYLIST/00002.mpls'), buildMpls({ playItems: [item('00002', 45_000 * 600, ['jpn', 'eng', 'jpn'], ['eng', 'fra'])] }));
    const ev = await readFolderEvidence({ id: 'd', name: 'L', path: 'media0/L', kind: 'folder', sizeBytes: 0 }, join(tmp, 'L'));
    expect(ev.languages).toEqual({ audio: ['jpn', 'eng'], subtitles: ['eng', 'fra'] });
  });

  it("takes the main title's streams, not those of a longer reel that repeats its clips", async () => {
    const bdmv = join(tmp, 'M/BDMV');
    const item = (clipId: string, outTime: number, audio: string[], pg: string[]) => ({
      clipId, inTime: 0, outTime,
      video: [{ pid: 0x1011, codingType: CodingType.H264 }],
      audio: audio.map((lang) => ({ pid: 0x1100, codingType: CodingType.AC3, lang })),
      pg: pg.map((lang) => ({ pid: 0x1200, codingType: CodingType.PG, lang })),
    });
    // a reel of one short clip played over and over runs longer than the film
    put(join(bdmv, 'PLAYLIST/00020.mpls'), buildMpls({ playItems: Array.from({ length: 12 }, () => item('00020', 45_000 * 900, ['eng'], [])) }));
    put(join(bdmv, 'PLAYLIST/00800.mpls'), buildMpls({ playItems: [item('00800', 45_000 * 5400, ['eng', 'jpn'], ['jpn', 'eng'])] }));
    for (const clip of ['00020', '00800']) {
      put(join(bdmv, `CLIPINF/${clip}.clpi`), new Uint8Array(4));
      put(join(bdmv, `STREAM/${clip}.m2ts`), new Uint8Array(4));
    }
    const ev = await readFolderEvidence({ id: 'd', name: 'M', path: 'media0/M', kind: 'folder', sizeBytes: 0 }, join(tmp, 'M'));
    expect(ev.languages).toEqual({ audio: ['eng', 'jpn'], subtitles: ['jpn', 'eng'] });
    expect(ev.languagesFrom).toBe('main-title');
  });
});

describe('readIsoEvidence', () => {
  it('reads an ISO disc like its folder', async () => {
    const abs = join(FIXTURES, 'disc1.iso');
    const entry: DiscEntry = { id: 'iso-1', name: 'disc1.iso', path: 'media0/Foo/disc1.iso', kind: 'iso', sizeBytes: 0 };
    const iso = await readIsoEvidence(entry, abs, await new IsoTrees().get('iso-1', abs));
    const folder = await readFolderEvidence({ ...entry, kind: 'folder' }, join(FIXTURES, 'disc1'));
    expect(iso.segments).toEqual(['Foo', 'disc1.iso']);
    expect(iso.fingerprint).toMatch(/^[0-9A-F]{32}$/);
    expect(iso.playlists.length).toBeGreaterThan(0);
    expect(iso).toEqual(folder);
  });

  it('leaves out just a file the image is too short for', async () => {
    const abs = join(FIXTURES, 'disc1.iso');
    const entry: DiscEntry = { id: 'iso-1', name: 'disc1.iso', path: 'media0/disc1.iso', kind: 'iso', sizeBytes: 0 };
    const tree = new Map(await new IsoTrees().get('iso-1', abs));
    const whole = await readIsoEvidence(entry, abs, tree);
    const past = statSync(abs).size + 2048;
    tree.set('BDMV/PLAYLIST/09999.MPLS', { path: 'BDMV/PLAYLIST/09999.MPLS', size: 100, extents: [{ offset: past, length: 100 }] });
    expect(await readIsoEvidence(entry, abs, tree)).toEqual(whole);
  });
});

describe('catalogueNumbers', () => {
  it('finds catalogue numbers in names', () => {
    expect(catalogueNumbers('[BDMV][240315][EFGH-6789][白い鳥の約束]')).toEqual(['EFGH-6789']);
    expect(catalogueNumbers('ABCD-12345')).toEqual(['ABCD-12345']);
    expect(catalogueNumbers('MNOP 1357')).toEqual(['MNOP-1357']);
    expect(catalogueNumbers('XXCL-1234~5')).toEqual(['XXCL-1234']);
    expect(catalogueNumbers('ＡＢＣＤ－１２３４５ / ABCD-12345')).toEqual(['ABCD-12345']);
  });

  it('ignores dates, volumes and technical tags', () => {
    expect(catalogueNumbers('[BDMV][Foo][Vol.1-6 Fin] Disc 2 1080p')).toEqual([]);
    expect(catalogueNumbers('[BDMV 2024] HEVC 2160 FLAC 2496 BD-1080 S01E02')).toEqual([]);
  });

  it('ignores a word followed by a year or a resolution', () => {
    for (const text of ['GIRLS BAND CRY 2024', 'MOVIE 2024', 'PART 2024', 'OST 2024', 'WEB 1080', 'REMUX 1080', 'DV 2160', 'JPN 1080', 'ITA 720', 'ENG 480', 'USA 576', 'ABCD 1999', 'ABCD 2099']) {
      expect(catalogueNumbers(text), text).toEqual([]);
    }
    expect(catalogueNumbers('ABCD-1899 ABCD-2100')).toEqual(['ABCD-1899', 'ABCD-2100']);
  });
});
