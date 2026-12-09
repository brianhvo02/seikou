// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { bestsourceCacheDir, main, nasRunFailure, printEncodeEvent, StoppedError, stoppingLine } from '../src/cli';
import { discKeyOfFolder } from '../src/disc/disc-key';
import { listPlaylists } from '../src/disc/playlist';
import { NasClient } from '../src/nas/client';
import { mirrorDirOf } from '../src/nas/mirror';
import { NasUploadFailed } from '../src/nas/nas-episodes';
import { NasLibrary } from '../src/nas/nas-library';
import { UploadError } from '../src/nas/upload';
import { DiscLabelStore } from '../src/plan/disc-label';
import { EpisodeInfoStore } from '../src/plan/episode-info';
import { readMkv } from '../src/mux/mkv-file';
import { jobCli } from '../src/server/jobs';
import { takeJobsLock } from '../src/server/jobs-lock';
import { DEFAULT_SETTINGS } from '../src/server/profiles';
import { haveRemuxTools, haveTools, remuxToolPaths } from './helpers/tools';
import { encodeEpisodes } from '../src/encode';
import { startNasTestServer, type NasTestServer } from './nas/nas-test-server';
import { RecordStore } from '../src/subs/record';
import { writeEpisodeMkv } from './package/episode-mkv';
import { fx } from './paths';

it('--version prints the build and exits 0', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await main(['--version'])).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^seikou-encode \d+\.\d+\.\d+/));
  } finally {
    log.mockRestore();
  }
});

it('plan prints the chapter table of disc1', () => {
  const text = execFileSync('npx', ['tsx', fx('src/cli.ts'), 'plan', fx('fixtures/disc1'), '--playlist', '00000']).toString();
  expect(text).toContain('1  00:00.000  00001');
  expect(text).toContain('4  00:06.000  00002');
}, 60_000);

const noSvt = { ...process.env, ENCODING_TOOLS_SVT: '/nonexistent/SvtAv1EncApp' };
const encodeArgs = (episodes: string): string[] => ['tsx', fx('src/cli.ts'), 'encode', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', episodes, '--out', '/tmp/et-cli-never-created'];

it('exits 2 for a bad spec even when a tool is missing', () => {
  expect(() => execFileSync('npx', encodeArgs('3-2'), { stdio: 'pipe', env: noSvt })).toThrowError(expect.objectContaining({ status: 2 }));
}, 60_000);

it('exits 3 for a valid spec when a tool is missing', () => {
  expect(() => execFileSync('npx', encodeArgs('1-2'), { stdio: 'pipe', env: noSvt })).toThrowError(expect.objectContaining({ status: 3 }));
}, 60_000);

it('rejects a bad episode spec with exit code 2', () => {
  expect(() => execFileSync('npx', ['tsx', fx('src/cli.ts'), 'encode', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', '3-2', '--out', '/tmp/x'], { stdio: 'pipe' })).toThrowError(expect.objectContaining({ status: 2 }));
}, 60_000);

describe('--only', () => {
  it.each(['0', '3', '1,1', '2-1', 'x', ''])('refuses %j for a two-episode list with exit 2, even with a tool missing', (only) => {
    const args = [...encodeArgs('1-2,3-4'), '--only', only];
    expect(() => execFileSync('npx', args, { stdio: 'pipe', env: noSvt })).toThrowError(expect.objectContaining({ status: 2 }));
  }, 60_000);

  it('a valid list gets past the check (exit 3 without the tools) and the job command carries it', () => {
    expect(() => execFileSync('npx', [...encodeArgs('1-2,3-4'), '--only', '2'], { stdio: 'pipe', env: noSvt })).toThrowError(expect.objectContaining({ status: 3 }));
    const line = jobCli({ discDir: '/d', playlistId: '00000', episodeSpec: '1-2,3-4,5', outDir: '/o', noSubtitles: false, settings: DEFAULT_SETTINGS, only: [2, 3] });
    expect(line).toMatch(/--episodes 1-2,3-4,5 --out \/o .* --only 2,3$/);
  }, 60_000);
});

describe('--remux', () => {
  const base = ['tsx', fx('src/cli.ts'), 'encode', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', '1-2,3-4', '--remux'];
  const out = join(tmpdir(), 'et-cli-remux-never-created');
  /** Runs the command with every tool missing, so only the checks of the arguments can answer. */
  const run = (...args: string[]): { status: number; stderr: string } => {
    const r = spawnSync('npx', [...base, ...args], { env: { ...process.env, ENCODING_TOOLS_VSPIPE: '/nonexistent/vspipe', ENCODING_TOOLS_SVT: '/nonexistent/svt', ENCODING_TOOLS_FLAC: '/nonexistent/flac' } });
    return { status: r.status ?? -1, stderr: r.stderr.toString() };
  };

  it('needs --release', () => {
    expect(run('--out', out)).toMatchObject({ status: 2, stderr: expect.stringContaining('--remux needs --release') });
  }, 60_000);

  it('needs --out or --nas, and not both', () => {
    expect(run('--release', 'Lantern.Road.S01')).toMatchObject({ status: 2, stderr: expect.stringContaining('--remux needs --out or --nas') });
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--nas')).toMatchObject({ status: 2, stderr: expect.stringContaining('--remux takes --out or --nas, not both') });
  }, 60_000);

  it('takes --replace only beside --remux --nas', () => {
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--replace')).toMatchObject({ status: 2, stderr: expect.stringContaining('--replace goes with --remux --nas') });
    const plain = spawnSync('npx', ['tsx', fx('src/cli.ts'), 'encode', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', '1-2,3-4', '--out', out, '--replace']);
    expect(plain.status).toBe(2);
    expect(plain.stderr.toString()).toContain('--replace goes with --remux --nas');
  }, 60_000);

  it.each([['--crf', '30'], ['--preset', '6'], ['--film-grain', '4'], ['--svt-args', 'x'], ['--opus-bitrate', '128'], ['--name', 'x'], ['--web', 'w']])('refuses %s', (option, value) => {
    expect(run('--release', 'Lantern.Road.S01', '--out', out, option!, value!)).toMatchObject({ status: 2, stderr: expect.stringContaining(`--remux refuses ${option}`) });
  }, 60_000);

  it('refuses --release without --remux', () => {
    const r = spawnSync('npx', [...base.slice(0, -1), '--release', 'x', '--out', out]);
    expect(r.status).toBe(2);
    expect(r.stderr.toString()).toContain('--release goes with --remux');
  }, 60_000);

  it('refuses a release with a slash and a tail with an unknown token, without the usage text', () => {
    const release = run('--release', 'Lantern/Road', '--out', out);
    expect(release.status).toBe(2);
    expect(release.stderr).toContain('release name');
    expect(release.stderr).not.toContain('Usage:');
    const tail = run('--release', 'Lantern.Road.S01', '--tail', '{fps}.x', '--out', out);
    expect(tail.status).toBe(2);
    expect(tail.stderr).toContain('{fps}');
  }, 60_000);

  it('refuses extras with an episode not in the list, a label with a dot, and text that is no pair', () => {
    const outside = run('--release', 'Lantern.Road.S01', '--out', out, '--extras', '3=NCOP1');
    expect(outside.status).toBe(2);
    expect(outside.stderr).toContain('episode 3');
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--extras', '1=NC.OP').status).toBe(2);
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--extras', 'NCOP1').status).toBe(2);
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--extras', 'a=NCOP1').status).toBe(2);
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--extras', '1=NCOP1,1=NCED1').status).toBe(2);
  }, 120_000);

  it('looks for flac, not SvtAv1EncApp: with vspipe and flac found the tools are not missing (exit 3), without flac they are', () => {
    const present = { ...process.env, ENCODING_TOOLS_VSPIPE: '/bin/sh', ENCODING_TOOLS_FLAC: '/bin/sh', ENCODING_TOOLS_SVT: '/nonexistent/svt', ENCODING_TOOLS_OPUSENC: '/nonexistent/opusenc' };
    const dir = mkdtempSync(join(tmpdir(), 'et-cli-remux-tools-'));
    try {
      const args = [...base, '--release', 'Lantern.Road.S01', '--out', join(dir, 'out'), '--cache', join(dir, 'bs')];
      const env = { ...present, SEIKOU_ENCODE_DATA: join(dir, 'data') };
      const r = spawnSync('npx', args, { env });
      expect(r.status).not.toBe(3);
      const missing = spawnSync('npx', args, { env: { ...env, ENCODING_TOOLS_FLAC: '/nonexistent/flac' } });
      expect(missing.status).toBe(3);
      expect(missing.stderr.toString()).toContain('flac');
      expect(missing.stderr.toString()).not.toContain('SvtAv1EncApp');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('still refuses MPEG-2 and VC-1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'et-cli-remux-mpeg2-'));
    try {
      // Tools that are found, so the refusal, not a missing tool, answers.
      const env = { ...process.env, ENCODING_TOOLS_VSPIPE: '/bin/sh', ENCODING_TOOLS_FLAC: '/bin/sh', SEIKOU_ENCODE_DATA: join(dir, 'data') };
      const args = ['tsx', fx('src/cli.ts'), 'encode', fx('../fixtures/synthetic/disc-mpeg2'), '--playlist', '00000', '--episodes', '1-', '--remux', '--release', 'Lantern.Road.S01', '--out', join(dir, 'out'), '--cache', join(dir, 'bs')];
      const r = spawnSync('npx', args, { env });
      expect(r.status).toBe(2);
      expect(r.stderr.toString()).toContain("Remux doesn't support MPEG-2 video yet.");
      expect(existsSync(join(dir, 'out'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!haveRemuxTools)('remuxes disc1 into a release folder and prints each path it wrote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'et-cli-remux-'));
    try {
      const { key } = await discKeyOfFolder(fx('fixtures/disc1'));
      await new EpisodeInfoStore(join(dir, 'data')).save(key, '00000', {
        chapterNames: {},
        titles: { '1': { title: { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 }, episode: 1, name: null } },
      });
      const r = spawnSync('npx', [...base, '--release', 'Lantern.Road.S01', '--tail', '{res}.BluRay.Remux.{audio}.{video}-grp', '--extras', '2=NCOP1', '--out', dir, '--cache', join(dir, 'bs')], { env: { ...process.env, SEIKOU_ENCODE_DATA: join(dir, 'data') } });
      expect(r.status, r.stderr.toString()).toBe(0);
      const lines = r.stdout.toString().split('\n').filter((l) => /^Episode \d+ done: /.test(l));
      expect(lines).toHaveLength(2);
      for (const l of lines) expect(existsSync(l.replace(/^Episode \d+ done: /, ''))).toBe(true);
      expect(lines[0]).toMatch(/Lantern\.Road\.S01E01\..*-grp\.mkv$/);
      expect(lines[1]).toContain(join('Extras', 'Lantern.Road.S01.NCOP1.'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
  it('refuses --second and --second-playlist without --remux, --second-playlist without --second, and --second beside --no-second', () => {
    const plain = spawnSync('npx', [...base.slice(0, -1), '--second', 'x', '--out', out]);
    expect(plain.status).toBe(2);
    expect(plain.stderr.toString()).toContain('--second goes with --remux');
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--second-playlist', '00000')).toMatchObject({ status: 2, stderr: expect.stringContaining('--second-playlist goes with --second') });
    expect(run('--release', 'Lantern.Road.S01', '--out', out, '--second', 'x', '--no-second')).toMatchObject({ status: 2, stderr: expect.stringContaining('--no-second refuses --second') });
  }, 120_000);
});

// disc-pair-jp and disc-pair-us hold the same two episodes; with both labelled and titled alike, the US disc is the JP
// disc's second disc (scripts/make-remux-pair-discs.ts).
describe.skipIf(!haveRemuxTools)('--remux with a second disc', () => {
  const JP = fx('../fixtures/synthetic/disc-pair-jp');
  const US = fx('../fixtures/synthetic/disc-pair-us');
  let dir: string;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'et-cli-remux-second-'));
    const data = join(dir, 'data');
    const title = (episode: number) => ({ title: { source: 'anilist' as const, anilistId: 990_124 }, episode, name: null });
    for (const [disc, label] of [[JP, 'JPBD'], [US, 'USBD']] as const) {
      const { key } = await discKeyOfFolder(disc);
      await new DiscLabelStore(data).save(key, label);
      await new EpisodeInfoStore(data).save(key, '00000', { chapterNames: {}, titles: { '1': title(1), '3': title(2) }, groups: '1-2,3-4' });
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const remux = (...args: string[]) =>
    spawnSync('npx', ['tsx', fx('src/cli.ts'), 'encode', JP, '--playlist', '00000', '--episodes', '1-2,3-4', '--only', '1', '--remux', '--release', 'Lantern.Road.S01', '--out', join(dir, 'out'), '--cache', fx('../.cache/bestsource'), ...args], {
      env: { ...process.env, SEIKOU_ENCODE_DATA: join(dir, 'data') },
    });
  const written = async (stdout: string): Promise<string[]> => {
    const line = stdout.split('\n').find((l) => /^Episode 1 done: /.test(l))!;
    return (await readMkv(line.replace(/^Episode 1 done: /, ''))).tracks.map((t) => t.name);
  };

  it('--no-second writes the first disc alone', async () => {
    const r = remux('--no-second');
    expect(r.status, r.stderr.toString()).toBe(0);
    expect(await written(r.stdout.toString())).toEqual(['[JPBD] Video', '[JPBD] Original Audio', '[JPBD] Cast Commentary', '[JPBD] Subtitles']);
  }, 600_000);

  it('--second takes the dub and PGS from the disc it names', async () => {
    const r = remux('--second', US, '--second-playlist', '00000');
    expect(r.status, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain('Episode 1: lined up with the USBD disc');
    expect(await written(r.stdout.toString())).toEqual([
      '[JPBD] Video',
      '[JPBD] Original Audio',
      '[USBD] English Dub',
      '[JPBD] Cast Commentary',
      '[USBD] Full Subtitles',
      '[USBD] Signs & Songs',
      '[JPBD] Subtitles',
    ]);
  }, 600_000);

  it('without either, refuses a local second disc it was not given, naming --second', () => {
    const r = remux();
    expect(r.status).toBe(2);
    expect(r.stderr.toString()).toContain('--second');
    expect(existsSync(join(dir, 'out'))).toBe(false);
  }, 120_000);
});

describe('encode with a saved record', () => {
  it('encode with a mismatched record exits 2, even with a tool missing', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'et-rec-'));
    const { key, label } = await discKeyOfFolder(fx('fixtures/disc1'));
    await new RecordStore(dataDir).write({
      disc: { key, label },
      playlist: '00000',
      episodeSpec: '1-3,4-5',
      anilist: null,
      releases: [],
      fonts: [],
      episodes: [],
      savedAt: '2026-11-07T10:00:00Z',
    });
    const env = { ...noSvt, SEIKOU_ENCODE_DATA: dataDir };
    let err: { status?: number; stderr?: Buffer } = {};
    try {
      execFileSync('npx', encodeArgs('1-2'), { stdio: 'pipe', env });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.status).toBe(2);
    expect(String(err.stderr)).toContain('--no-subtitles');
    // --no-subtitles skips the record, so the missing tool is what stops the encode.
    expect(() => execFileSync('npx', [...encodeArgs('1-2'), '--no-subtitles'], { stdio: 'pipe', env })).toThrowError(expect.objectContaining({ status: 3 }));
  }, 60_000);

  it('encode with a record that lacks an episode exits 2 naming it, even with a tool missing', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'et-rec-'));
    const { key, label } = await discKeyOfFolder(fx('fixtures/disc1'));
    await new RecordStore(dataDir).write({
      disc: { key, label },
      playlist: '00000',
      episodeSpec: '1-2,3-4',
      anilist: null,
      releases: [],
      fonts: [],
      episodes: [{ index: 1, title: 'Starfall Wanderer 1', tracks: [], metadata: { title: 'Starfall Wanderer 1', video: { name: '', language: 'und' }, audio: [{ pid: 0x1100, name: '', language: 'eng', included: true }], chapters: [] } }],
      savedAt: '2026-11-07T10:00:00Z',
    });
    let err: { status?: number; stderr?: Buffer } = {};
    try {
      execFileSync('npx', encodeArgs('1-2,3-4'), { stdio: 'pipe', env: { ...noSvt, SEIKOU_ENCODE_DATA: dataDir } });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.status).toBe(2);
    expect(String(err.stderr)).toContain('no entry for episode 2');
  }, 60_000);

  it('encode with an episode that has no audio ticked exits 2 naming it, even with a tool missing', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'et-rec-'));
    const { key, label } = await discKeyOfFolder(fx('fixtures/disc1'));
    const episode = (index: number, included: boolean) => ({
      index,
      title: `Starfall Wanderer ${index}`,
      tracks: [],
      metadata: { title: `Starfall Wanderer ${index}`, video: { name: '', language: 'und' }, audio: [{ pid: 0x1100, name: '', language: 'eng', included }], chapters: [] },
    });
    await new RecordStore(dataDir).write({
      disc: { key, label },
      playlist: '00000',
      episodeSpec: '1-2,3-4',
      anilist: null,
      releases: [],
      fonts: [],
      episodes: [episode(1, true), episode(2, false)],
      savedAt: '2026-11-07T10:00:00Z',
    });
    let err: { status?: number; stderr?: Buffer } = {};
    try {
      execFileSync('npx', encodeArgs('1-2,3-4'), { stdio: 'pipe', env: { ...noSvt, SEIKOU_ENCODE_DATA: dataDir } });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.status).toBe(2);
    expect(String(err.stderr)).toContain('Episode 2 has no audio stream ticked in the saved choices; tick one in the helper or pass --no-subtitles');
  }, 60_000);
});

describe('serve', () => {
  const emptyWeb = mkdtempSync(join(tmpdir(), 'et-web-'));
  const serveArgs = (episodes: string): string[] => ['tsx', fx('src/cli.ts'), 'serve', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', episodes, '--no-open'];
  const env = { ...process.env, SEIKOU_ENCODE_WEB_DIR: emptyWeb, SEIKOU_ENCODE_DATA: emptyWeb };

  it('rejects a bad episode spec with exit 2', () => {
    expect(() => execFileSync('npx', serveArgs('3-2'), { stdio: 'pipe', env })).toThrowError(expect.objectContaining({ status: 2 }));
  }, 60_000);

  it('without a built page exits 3 naming the build command', () => {
    let err: { status?: number; stderr?: Buffer } = {};
    try {
      execFileSync('npx', serveArgs('1-2'), { stdio: 'pipe', env });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.status).toBe(3);
    expect(String(err.stderr)).toContain('npm run encoder:web:build');
  }, 60_000);

  it('starts, answers with the page and the token, and stops on SIGINT with exit 0', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'et-web-ok-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>helper</title>');
    const child = spawn(process.execPath, ['--import', 'tsx', ...serveArgs('1-2').slice(1), '--port', '0'], {
      env: { ...process.env, SEIKOU_ENCODE_WEB_DIR: webDir, SEIKOU_ENCODE_DATA: webDir, SEIKOU_ENCODE_FIXTURE: fx('tests/fixtures/fansubs') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let out = '';
      const url = await new Promise<string>((resolveUrl, reject) => {
        child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${out}`)));
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          const m = /Helper: (http:\/\/127\.0\.0\.1:\d+\/helper\/[0-9a-f]{16}\?t=[0-9a-f]{64})/.exec(out);
          if (m) resolveUrl(m[1]!);
        });
      });
      child.removeAllListeners('exit');
      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<title>helper</title>');
      const sessionPlaylists = `/api/sessions/${new URL(url).pathname.split('/')[2]}/playlists`;
      expect((await fetch(new URL(sessionPlaylists, url))).status).toBe(401);
      expect((await fetch(new URL(`${sessionPlaylists}${new URL(url).search}`, url))).status).toBe(200);
      const code = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
      child.kill('SIGINT');
      expect(await code).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);
});

describe('app', () => {
  it('starts without a disc argument, lists the library of its roots, and stops on SIGINT', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'et-app-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>app</title>');
    const child = spawn(process.execPath, ['--import', 'tsx', fx('src/cli.ts'), 'app', '--root', fx('fixtures'), '--no-open', '--port', '0'], {
      env: { ...process.env, SEIKOU_ENCODE_WEB_DIR: webDir, SEIKOU_ENCODE_DATA: webDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let out = '';
      const url = await new Promise<string>((resolveUrl, reject) => {
        child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${out}`)));
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          const m = /App: (http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{64})/.exec(out);
          if (m) resolveUrl(m[1]!);
        });
      });
      child.removeAllListeners('exit');
      expect((await fetch(url)).status).toBe(200);
      const api = new URL(`/api/library${new URL(url).search}`, url);
      let body: { discs: { label: string }[] } = { discs: [] };
      for (let i = 0; i < 100 && body.discs.length === 0; i++) {
        body = (await (await fetch(api)).json()) as typeof body;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(body.discs.map((d) => d.label)).toContain('disc1');
      const code = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
      child.kill('SIGINT');
      expect(await code).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('with no library folders says so on one line', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'et-app-noroots-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>app</title>');
    const child = spawn(process.execPath, ['--import', 'tsx', fx('src/cli.ts'), 'app', '--no-open', '--port', '0'], {
      env: { ...process.env, SEIKOU_ENCODE_WEB_DIR: webDir, SEIKOU_ENCODE_DATA: webDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let out = '';
      await new Promise<void>((resolveOut, reject) => {
        child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${out}`)));
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          if (/App: http/.test(out)) resolveOut();
        });
      });
      expect(out.split('\n').filter((l) => /No library folders are set/.test(l))).toHaveLength(1);
      child.removeAllListeners('exit');
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('a second app on the same data folder refuses to start, naming the first one', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'et-app-twice-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>app</title>');
    const env = { ...process.env, SEIKOU_ENCODE_WEB_DIR: webDir, SEIKOU_ENCODE_DATA: webDir };
    const args = ['--import', 'tsx', fx('src/cli.ts'), 'app', '--no-open', '--port', '0'];
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let out = '';
      await new Promise<void>((resolveOut, reject) => {
        child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${out}`)));
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          if (/App: http/.test(out)) resolveOut();
        });
      });
      child.removeAllListeners('exit');
      const second = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
      expect(second.status).toBe(1);
      const lines = second.stderr.trim().split('\n');
      expect(lines).toEqual([`Another seikou-encode app (pid ${String(child.pid)}) is using the data folder ${webDir}.`]);
      // The first one still runs, and stops cleanly, taking its lock with it.
      const code = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
      child.kill('SIGINT');
      expect(await code).toBe(0);
      expect(existsSync(join(webDir, 'jobs.lock'))).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('without a built page exits 3', () => {
    const empty = mkdtempSync(join(tmpdir(), 'et-app-empty-'));
    let err: { status?: number } = {};
    try {
      execFileSync('npx', ['tsx', fx('src/cli.ts'), 'app', '--no-open'], { stdio: 'pipe', env: { ...process.env, SEIKOU_ENCODE_WEB_DIR: empty, SEIKOU_ENCODE_DATA: empty } });
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.status).toBe(3);
  }, 60_000);
});

describe('nasRunFailure', () => {
  const kept = 'The MKV of episode 2 is kept at /data/nas-out/cli-0a1b2c3d/ep-02.mkv.';
  const upload = (cause: unknown): NasUploadFailed => new NasUploadFailed(2, '/data/nas-out/cli-0a1b2c3d/ep-02.mkv', cause);

  it('says where the MKV of a failed upload is kept, once', () => {
    expect(nasRunFailure(upload(new UploadError('no-room', 'The NAS has no room.')))).toBe(`The NAS has no room.\n${kept}`);
    expect(nasRunFailure(upload(new UploadError('unreachable', 'nas.example is not answering.')))).toBe(`The NAS can't be reached.\n${kept}`);
    expect(upload(new Error('refused')).message).toBe(`refused\n${kept}`);
  });

  it('a stop with Ctrl-C during an upload says where the MKV is kept', () => {
    expect(nasRunFailure(new StoppedError(upload(new DOMException('Stopped', 'AbortError'))))).toBe(`Stopped.\n${kept}`);
    expect(nasRunFailure(new StoppedError())).toBe('Stopped.');
  });
});

describe('stoppingLine', () => {
  it('says what the first Ctrl-C waits for, and nothing when no job runs', () => {
    expect(stoppingLine('the tool chain')).toBe('Stopping: waiting for the tool chain to finish; press Ctrl-C again to quit now.');
    expect(stoppingLine('packaging episode 3')).toBe('Stopping: waiting for packaging episode 3 to finish; press Ctrl-C again to quit now.');
    expect(stoppingLine(null)).toBeNull();
  });
});

describe('bestsourceCacheDir', () => {
  it('defaults to the data directory and honours --cache', () => {
    expect(bestsourceCacheDir(undefined, { SEIKOU_ENCODE_DATA: '/data/x' })).toBe('/data/x/bestsource');
    expect(bestsourceCacheDir('rel', {})).toBe(resolve('rel'));
  });
});

describe('package', () => {
  it('packages an episode MKV into the --out directory and exits 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'et-pkg-'));
    const mkv = join(dir, 'ep-01.mkv');
    await writeEpisodeMkv(mkv);
    const text = execFileSync('npx', ['tsx', fx('src/cli.ts'), 'package', mkv, '--out', join(dir, 'web')]).toString();
    expect(text).toContain(join(dir, 'web'));
    expect(readdirSync(join(dir, 'web')).sort()).toEqual(['chapters.vtt', 'episode.json', 'fonts', 'pgs', 'subs', 'video.webm']);
  }, 60_000);

  it('exits 1 on a file that is not Matroska and leaves no directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'et-pkg-'));
    const bad = join(dir, 'bad.mkv');
    writeFileSync(bad, 'not a Matroska file');
    expect(() => execFileSync('npx', ['tsx', fx('src/cli.ts'), 'package', bad, '--out', join(dir, 'web')], { stdio: 'pipe' })).toThrowError(
      expect.objectContaining({ status: 1 }),
    );
    expect(existsSync(join(dir, 'web'))).toBe(false);
  }, 60_000);

  it('exits 1 for an --out directory holding something else, and leaves it; packaging again over a package works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'et-pkg-'));
    const mkv = join(dir, 'ep-01.mkv');
    await writeEpisodeMkv(mkv);
    const other = join(dir, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'notes.txt'), 'keep me');
    let stderr = '';
    try {
      execFileSync('npx', ['tsx', fx('src/cli.ts'), 'package', mkv, '--out', other], { stdio: 'pipe' });
      expect.unreachable('package should refuse');
    } catch (err) {
      expect(err).toMatchObject({ status: 1 });
      stderr = String((err as { stderr: Buffer }).stderr);
    }
    expect(stderr).toContain(other);
    expect(readFileSync(join(other, 'notes.txt'), 'utf8')).toBe('keep me');
    const web = join(dir, 'web');
    execFileSync('npx', ['tsx', fx('src/cli.ts'), 'package', mkv, '--out', web]);
    execFileSync('npx', ['tsx', fx('src/cli.ts'), 'package', mkv, '--out', web]);
    expect(readdirSync(web).sort()).toEqual(['chapters.vtt', 'episode.json', 'fonts', 'pgs', 'subs', 'video.webm']);
  }, 120_000);

  it('exits 2 without --out', () => {
    expect(() => execFileSync('npx', ['tsx', fx('src/cli.ts'), 'package', '/tmp/x.mkv'], { stdio: 'pipe' })).toThrowError(expect.objectContaining({ status: 2 }));
  }, 60_000);
});

it('the encode event printer stays quiet for progress and packaging events', () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const kind of ['progress', 'packaged', 'package-failed'] as const) printEncodeEvent({ kind, episode: 1, message: 'x', framesDone: 1, frames: 2 });
    expect(out).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    printEncodeEvent({ kind: 'log', episode: 1, message: 'note' });
    printEncodeEvent({ kind: 'episode-start', episode: 1, message: 'Encoding episode 1' });
    expect(err).toHaveBeenCalledWith('note');
    expect(out).toHaveBeenCalledWith('Encoding episode 1');
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
});


describe('the NAS on the command line', () => {
  /** The made-up show the CLI's uploads are filed under. */
  const SHOW = 990003;
  let nas: NasTestServer;
  let dataDir: string;
  /** The key of the encoder's disc1 on the stand-in. */
  let disc1Key: string;
  let out: string[];
  let err: string[];

  /** Runs the command line in this process with the data folder of the test; resolves with the exit code. */
  const cli = (...argv: string[]): Promise<number> => main(argv);

  beforeAll(async () => {
    // the encoder's disc1 in place of the library's (which has no PAT, and shares its key as its clips have the same sizes)
    nas = await startNasTestServer({
      remuxes: true,
      prepare: (dir) => {
        rmSync(join(dir, 'disc1'), { recursive: true });
        rmSync(join(dir, 'disc1.iso'));
        cpSync(fx('fixtures/disc1'), join(dir, 'disc1'), { recursive: true });
      },
    });
    const probe = mkdtempSync(join(tmpdir(), 'et-cli-nas-probe-'));
    vi.stubEnv('SEIKOU_ENCODE_DATA', probe);
    const silent = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main(['nas', 'pair', '--code', await nas.ownerCode(), '--base', nas.base])).toBe(0);
    } finally {
      silent.mockRestore();
      vi.unstubAllEnvs();
    }
    const library = new NasLibrary({ dataDir: probe, nas: { client: await NasClient.load(probe) } });
    await library.scan();
    disc1Key = library.discs().find((d) => d.label === 'disc1')!.key;
  });
  afterAll(async () => {
    await nas.close();
  });
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'et-cli-nas-'));
    vi.stubEnv('SEIKOU_ENCODE_DATA', dataDir);
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const pair = async (): Promise<void> => {
    expect(await cli('nas', 'pair', '--code', await nas.ownerCode('Encoder Owner'), '--base', nas.base)).toBe(0);
  };

  it('nas pair writes nas.json and says with whom; nas status says the same; nas unpair forgets it', async () => {
    expect(await cli('nas', 'status')).toBe(0);
    expect(out).toEqual(['Not paired']);
    await pair();
    expect(existsSync(join(dataDir, 'nas.json'))).toBe(true);
    expect(out.at(-1)).toBe('Paired with 127.0.0.1 as Encoder Owner');
    expect(await cli('nas', 'status')).toBe(0);
    expect(out.at(-1)).toBe('Paired with 127.0.0.1 as Encoder Owner');
    expect(await cli('nas', 'unpair')).toBe(0);
    expect(existsSync(join(dataDir, 'nas.json'))).toBe(false);
    expect(await cli('nas', 'status')).toBe(0);
    expect(out.at(-1)).toBe('Not paired');
  });

  it('nas pair with a link pairs too; a guest code exits 2 and saves nothing', async () => {
    expect(await cli('nas', 'pair', '--link', `https://seikou.example/?pair=${await nas.ownerCode('Link Owner')}&nas=${encodeURIComponent(nas.base)}`)).toBe(0);
    expect(out.at(-1)).toBe('Paired with 127.0.0.1 as Link Owner');
    const other = mkdtempSync(join(tmpdir(), 'et-cli-nas-guest-'));
    vi.stubEnv('SEIKOU_ENCODE_DATA', other);
    expect(await cli('nas', 'pair', '--code', await nas.guestCode(), '--base', nas.base)).toBe(2);
    expect(err.join('\n')).toContain('not an owner');
    expect(existsSync(join(other, 'nas.json'))).toBe(false);
    expect(await cli('nas', 'pair', '--base', nas.base)).toBe(2);
  });

  it('plan nas:<key> prints the playlists of the NAS disc, and its chapters with --playlist', async () => {
    await pair();
    out.length = 0;
    expect(await cli('plan', `nas:${disc1Key}`)).toBe(0);
    const here = await listPlaylists(fx('fixtures/disc1'));
    expect(out.map((l) => l.split('  ')[0])).toEqual(here.map((p) => p.id));
    out.length = 0;
    expect(await cli('plan', `nas:${disc1Key}`, '--playlist', '00000')).toBe(0);
    expect(out).toContain(' 1  00:00.000  00001');
    expect(out).toContain(' 4  00:06.000  00002');
  });

  it('a NAS disc or the NAS destination needs a pairing, and an unknown key or --web with --nas exits 2', async () => {
    expect(await cli('plan', `nas:${disc1Key}`)).toBe(2);
    expect(err.join('\n')).toContain('seikou-encode nas pair');
    expect(await cli('encode', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', '1-2,3-4', '--nas')).toBe(2);
    await pair();
    err.length = 0;
    const unknown = `f.${'0'.repeat(64)}`;
    expect(await cli('plan', `nas:${unknown}`)).toBe(2);
    expect(err).toEqual([`The NAS has no disc with key ${unknown}.`]);
    expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--nas', '--web', '/tmp/x')).toBe(2);
    expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4')).toBe(2);
  });

  it('takes the command a queued NAS job prints', async () => {
    await pair();
    const cliLine = jobCli({ discDir: '/unused', nasKey: disc1Key, playlistId: '00000', episodeSpec: '1-2,3-4', outDir: '/unused', noSubtitles: true, settings: { ...DEFAULT_SETTINGS, destination: 'nas', opusBitrate: 128 } });
    // the words as a POSIX shell splits the line
    const words = execFileSync('sh', ['-c', `printf '%s\\0' ${cliLine}`]).toString().split('\0').slice(0, -1);
    expect(words.slice(0, 3)).toEqual(['seikou-encode', 'encode', `nas:${disc1Key}`]);
    // it gets as far as the AniList check, which this disc's playlist has no choices for
    expect(await cli(...words.slice(1))).toBe(2);
    expect(err).toEqual(['Episodes 1, 2 need a title and number before they can go to the NAS. Set them on the Episodes page.']);
  });

  it('encode nas:<key> … --nas without episode titles exits 2 naming the episodes, even with a tool missing', async () => {
    await pair();
    vi.stubEnv('ENCODING_TOOLS_SVT', '/nonexistent/SvtAv1EncApp');
    await new EpisodeInfoStore(dataDir).save(disc1Key, '00000', { chapterNames: {}, titles: { '1': { title: { source: 'anilist', anilistId: SHOW }, episode: 1, name: null } } });
    expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--nas', '--no-subtitles')).toBe(2);
    expect(err).toEqual(['Episode 2 needs a title and number before they can go to the NAS. Set them on the Episodes page.']);
    await new EpisodeInfoStore(dataDir).save(disc1Key, '00000', { chapterNames: {}, titles: {} });
    err.length = 0;
    expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--nas', '--no-subtitles')).toBe(2);
    expect(err[0]).toContain('Episodes 1, 2 need a title and number');
    // with the choices made, the missing tool is what stops it, and the clips it fetched are let go of
    await new EpisodeInfoStore(dataDir).save(disc1Key, '00000', {
      chapterNames: {},
      titles: { '1': { title: { source: 'anilist', anilistId: SHOW }, episode: 1, name: null }, '3': { title: { source: 'anilist', anilistId: SHOW }, episode: 2, name: null } },
    });
    expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--nas', '--no-subtitles')).toBe(3);
  });

  it('encode of a NAS disc refuses while another process runs the queue of the data folder', async () => {
    await pair();
    const held = takeJobsLock(dataDir);
    if (!('lock' in held)) throw new Error('the lock is taken');
    try {
      err.length = 0;
      expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--out', join(dataDir, 'out'), '--no-subtitles')).toBe(1);
      expect(err).toEqual([`Another seikou-encode app (pid ${process.pid}) is using the data folder ${dataDir}; queue this encode there, or stop it first.`]);
      // nothing of the disc was mirrored
      expect(existsSync(mirrorDirOf(dataDir, disc1Key))).toBe(false);
    } finally {
      held.lock.release();
    }
  });

  it('a NAS that does not answer exits 1 with one line', async () => {
    await pair();
    await nas.pause();
    try {
      err.length = 0;
      expect(await cli('plan', `nas:${disc1Key}`)).toBe(1);
      expect(err).toEqual(["The NAS can't be reached."]);
    } finally {
      await nas.resume();
    }
  });

  it('encode nas:<key> … --remux with an episode the Episodes page gives no number exits 2 before fetching any clip, even with a tool missing', async () => {
    await pair();
    // The episode at chapter 1 has its number; the one at chapter 3 has none.
    await new EpisodeInfoStore(dataDir).save(disc1Key, '00000', {
      chapterNames: {},
      titles: { '1': { title: { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 }, episode: 1, name: null } },
    });
    const dest = mkdtempSync(join(tmpdir(), 'et-cli-nas-remux-'));
    try {
      err.length = 0;
      out.length = 0;
      expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--no-subtitles', '--remux', '--release', 'Lantern.Road.S01', '--out', dest)).toBe(2);
      expect(err).toEqual(['Episode 2 has no episode number on the Episodes page.']);
      expect(out.filter((l) => l.includes('fetching'))).toEqual([]);
      const state = JSON.parse(readFileSync(join(mirrorDirOf(dataDir, disc1Key), 'fetch.json'), 'utf8')) as { ranges: Record<string, [number, number][]> };
      const clipBytes = Object.entries(state.ranges).filter(([path]) => path.endsWith('.m2ts')).reduce((n, [, ranges]) => n + ranges.reduce((m, [a, b]) => m + b - a, 0), 0);
      expect(clipBytes).toBe(0);
      expect(readdirSync(dest)).toEqual([]);
      // A missing tool does not hide the refusal.
      vi.stubEnv('ENCODING_TOOLS_FLAC', '/nonexistent/flac');
      err.length = 0;
      expect(await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--no-subtitles', '--remux', '--release', 'Lantern.Road.S01', '--out', dest)).toBe(2);
      expect(err).toEqual(['Episode 2 has no episode number on the Episodes page.']);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });

  it.skipIf(!haveRemuxTools)('encode nas:<key> … --remux reads the NAS disc and writes one release folder here, the extra in Extras', async () => {
    await pair();
    await new EpisodeInfoStore(dataDir).save(disc1Key, '00000', {
      chapterNames: {},
      titles: { '1': { title: { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 }, episode: 1, name: null } },
    });
    const dest = mkdtempSync(join(tmpdir(), 'et-cli-nas-remux-'));
    try {
      const code = await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--no-subtitles', '--remux', '--release', 'Lantern.Road.S01', '--extras', '2=NCOP1', '--out', dest);
      expect([code, code === 0 ? '' : err.join('\n')]).toEqual([0, '']);
      const folders = readdirSync(dest);
      expect(folders).toHaveLength(1);
      expect(folders[0]).toMatch(/^Lantern\.Road\.S01\./);
      expect(readdirSync(join(dest, folders[0]!)).sort()).toEqual(['Extras', expect.stringMatching(/^Lantern\.Road\.S01E01\..*\.mkv$/)]);
      expect(readdirSync(join(dest, folders[0]!, 'Extras'))).toEqual([expect.stringMatching(/^Lantern\.Road\.S01\.NCOP1\..*\.mkv$/)]);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  }, 300_000);

  /** Episode 1 numbered on the Episodes page of `key`; the episode at chapter 3 goes as the extra NCOP1. */
  const numberEpisodeOne = async (key: string): Promise<unknown> =>
    new EpisodeInfoStore(dataDir).save(key, '00000', {
      chapterNames: {},
      titles: { '1': { title: { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 }, episode: 1, name: null } },
    });
  /** The remux of disc1 (here, or `disc`) to the NAS's remux folder, with `more` options after. */
  const remuxToNas = (disc: string, ...more: string[]): Promise<number> =>
    cli('encode', disc, '--playlist', '00000', '--episodes', '1-2,3-4', '--no-subtitles', '--remux', '--release', 'Lantern.Road.S01', '--extras', '2=NCOP1', '--nas', '--cache', fx('../.cache/bestsource'), ...more);
  /** Every file under `dir`, relative to it, sorted, but the NAS's own (`.seikou-remux/…`). */
  const filesUnder = (dir: string): string[] =>
    (readdirSync(dir, { recursive: true, withFileTypes: true }) as Dirent[])
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
      .filter((f) => !f.startsWith('.'))
      .sort();

  it('encode … --remux --nas refuses a NAS whose remux folder is away or not set up, before anything is remuxed, even with a tool missing', async () => {
    await pair();
    await numberEpisodeOne((await discKeyOfFolder(fx('fixtures/disc1'))).key);
    vi.stubEnv('ENCODING_TOOLS_FLAC', '/nonexistent/flac');
    const away = `${nas.remuxDir!}-away`;
    renameSync(nas.remuxDir!, away);
    try {
      expect(await remuxToNas(fx('fixtures/disc1'))).toBe(2);
      expect(err).toEqual(["The NAS's remux folder is not there now (is its drive mounted?)."]);
    } finally {
      renameSync(away, nas.remuxDir!);
    }
    expect(existsSync(join(dataDir, 'remux-staging')) ? readdirSync(join(dataDir, 'remux-staging')) : []).toEqual([]);

    const bare = await startNasTestServer({ discs: false, encodes: false });
    try {
      const other = mkdtempSync(join(tmpdir(), 'et-cli-nas-bare-'));
      vi.stubEnv('SEIKOU_ENCODE_DATA', other);
      expect(await cli('nas', 'pair', '--code', await bare.ownerCode(), '--base', bare.base)).toBe(0);
      err.length = 0;
      expect(await remuxToNas(fx('fixtures/disc1'))).toBe(2);
      expect(err).toEqual(['The NAS has no remux folder; set REMUX_MOUNT on it first.']);
    } finally {
      await bare.close();
    }
  });

  it('encode … --remux --nas refuses a release name the NAS would refuse, before anything is remuxed, even with a tool missing', async () => {
    await pair();
    await numberEpisodeOne((await discKeyOfFolder(fx('fixtures/disc1'))).key);
    vi.stubEnv('ENCODING_TOOLS_FLAC', '/nonexistent/flac');
    const withRelease = (release: string): Promise<number> =>
      cli('encode', fx('fixtures/disc1'), '--playlist', '00000', '--episodes', '1-2,3-4', '--no-subtitles', '--remux', '--release', release, '--nas', '--cache', fx('../.cache/bestsource'));
    expect(await withRelease('.Lantern.Road.S01')).toBe(2);
    expect(err.join('\n')).toMatch(/".Lantern.Road.S01" can't be a folder on the NAS: it starts with a dot/);
    err.length = 0;
    expect(await withRelease('灯'.repeat(81))).toBe(2);
    expect(err.join('\n')).toMatch(/243 bytes/);
    expect(existsSync(join(dataDir, 'remux-staging')) ? readdirSync(join(dataDir, 'remux-staging')) : []).toEqual([]);
  });

  it.skipIf(!haveRemuxTools)('encode … --remux --nas files each episode and the extra on the NAS, resuming a dropped piece, and keeps nothing here; a rerun refuses what is there unless --replace', async () => {
    await pair();
    const { key } = await discKeyOfFolder(fx('fixtures/disc1'));
    await numberEpisodeOne(key);
    await numberEpisodeOne(disc1Key);
    const real = globalThis.fetch;
    const requests: string[] = [];
    let dropped = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      if (url.includes('/remuxes/')) requests.push(`${method} ${new URL(url).pathname.replace(/^\/api\//, '')}`);
      // the first piece of the first file is lost on the way, as a dropped connection loses it
      if (method === 'PUT' && url.includes('/remuxes/uploads/') && dropped === 0) {
        dropped++;
        throw new TypeError('fetch failed');
      }
      return real(input, init);
    });
    try {
      const code = await remuxToNas(fx('fixtures/disc1'));
      expect([code, code === 0 ? '' : err.join('\n')]).toEqual([0, '']);
      const filed = filesUnder(nas.remuxDir!);
      expect(filed).toEqual([
        expect.stringMatching(/^Lantern\.Road\.S01\.[^/]+\/Extras\/Lantern\.Road\.S01\.NCOP1\..*\.mkv$/),
        expect.stringMatching(/^Lantern\.Road\.S01\.[^/]+\/Lantern\.Road\.S01E01\..*\.mkv$/),
      ]);
      // one upload opened per file; the dropped piece was sent again to the same upload
      expect(requests.filter((r) => r === 'POST remuxes/uploads')).toHaveLength(2);
      const puts = requests.filter((r) => r.startsWith('PUT '));
      expect(puts[0]).toBe(puts[1]);
      expect(requests.filter((r) => r.endsWith('/complete'))).toHaveLength(2);
      expect(out.filter((l) => l.includes('on the NAS as'))).toEqual(filed.slice().reverse().map((f) => expect.stringContaining(f)));
      // the staged files left this computer with their folders
      expect(readdirSync(join(dataDir, 'remux-staging'))).toEqual([]);

      // A rerun refuses the files the NAS has before anything is remuxed, naming one.
      const before = readFileSync(join(nas.remuxDir!, filed[1]!));
      writeFileSync(join(nas.remuxDir!, filed[1]!), 'an older remux');
      err.length = 0;
      out.length = 0;
      expect(await remuxToNas(fx('fixtures/disc1'))).toBe(2);
      expect(err).toEqual([`The NAS's remux folder already has ${filed[1]!}; --replace replaces it, and --only LIST remuxes just the episodes it does not have yet.`]);
      expect(out.filter((l) => l.startsWith('Remuxing'))).toEqual([]);
      expect(readdirSync(join(dataDir, 'remux-staging'))).toEqual([]);

      // With --replace it is replaced, here from the NAS's copy of the disc.
      err.length = 0;
      const again = await remuxToNas(`nas:${disc1Key}`, '--replace');
      expect([again, again === 0 ? '' : err.join('\n')]).toEqual([0, '']);
      expect(filesUnder(nas.remuxDir!)).toEqual(filed);
      expect(readFileSync(join(nas.remuxDir!, filed[1]!)).length).toBe(before.length);
      expect(readdirSync(join(dataDir, 'remux-staging'))).toEqual([]);
    } finally {
      for (const f of readdirSync(nas.remuxDir!)) if (!f.startsWith('.')) rmSync(join(nas.remuxDir!, f), { recursive: true, force: true });
    }
  }, 600_000);

  it.skipIf(!haveRemuxTools)('encode … --remux --nas whose upload fails exits 1 and keeps the staged file, saying where', async () => {
    await pair();
    await numberEpisodeOne((await discKeyOfFolder(fx('fixtures/disc1'))).key);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if ((init?.method ?? 'GET') === 'POST' && url.endsWith('/remuxes/uploads')) return Response.json({ error: 'no-room' }, { status: 507 });
      return real(input, init);
    });
    expect(await remuxToNas(fx('fixtures/disc1'), '--only', '1')).toBe(1);
    const kept = /The MKV of episode 1 is kept at (.*)\.$/.exec(err.at(-1) ?? '');
    expect(kept, err.join('\n')).not.toBeNull();
    expect(kept![1]!.startsWith(join(dataDir, 'remux-staging'))).toBe(true);
    expect(existsSync(kept![1]!)).toBe(true);
    expect(filesUnder(nas.remuxDir!)).toEqual([]);
  }, 300_000);

  it.skipIf(!haveRemuxTools)('encode … --remux --nas whose upload fails drops its open upload on the NAS and keeps the staged file', async () => {
    await pair();
    await numberEpisodeOne((await discKeyOfFolder(fx('fixtures/disc1'))).key);
    const real = globalThis.fetch;
    const deleted: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      if (method === 'PUT' && url.includes('/remuxes/uploads/')) return Response.json({ error: 'no-room' }, { status: 507 });
      if (method === 'DELETE' && url.includes('/remuxes/uploads/')) deleted.push(url);
      return real(input, init);
    });
    expect(await remuxToNas(fx('fixtures/disc1'), '--only', '1')).toBe(1);
    expect(deleted).toHaveLength(1);
    const kept = /The MKV of episode 1 is kept at (.*)\.$/.exec(err.at(-1) ?? '');
    expect(kept, err.join('\n')).not.toBeNull();
    expect(existsSync(kept![1]!)).toBe(true);
  }, 300_000);

  it.skipIf(!haveRemuxTools)('a remux to the NAS stopped during an upload deletes the staged file and drops the NAS upload', async () => {
    await pair();
    const staging = join(dataDir, 'remux-staging', 'stopped');
    const controller = new AbortController();
    const real = globalThis.fetch;
    const requests: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      if (url.includes('/remuxes/')) requests.push(`${method} ${new URL(url).pathname.replace(/^\/api\//, '')}`);
      if (method === 'PUT') controller.abort();
      return real(input, init);
    });
    // loaded after the spy, which it then sends through
    const client = (await NasClient.load(dataDir))!;
    try {
      await expect(
        encodeEpisodes(
          {
            discDir: fx('fixtures/disc1'),
            playlistId: '00000',
            episodes: '1-2,3-4',
            onlyEpisodes: [1],
            outDir: staging,
            namePattern: 'ignored-{n}',
            crf: 0,
            preset: 0,
            filmGrain: 0,
            extraSvtArgs: [],
            cacheDir: fx('../.cache/bestsource'),
            tools: remuxToolPaths()!,
            dataDir,
            noSubtitles: true,
            noPgs: false,
            record: null,
            episodeInfo: { chapterNames: {}, titles: { '1': { title: { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 }, episode: 1, name: null } }, savedAt: '2026-12-09T00:00:00Z' },
            remux: { base: 'Lantern.Road.S01', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', extras: {}, nas: { client, replace: false } },
            signal: controller.signal,
          },
          () => {},
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      const id = requests.find((r) => r.startsWith('PUT '))!.split('/')[2];
      expect(requests).toContain(`DELETE remuxes/uploads/${id}`);
      expect((await client.request(`remuxes/uploads/${id}`)).status).toBe(404);
      expect(existsSync(staging) ? filesUnder(staging) : []).toEqual([]);
      expect(filesUnder(nas.remuxDir!)).toEqual([]);
    } finally {
      client.close();
    }
  }, 300_000);

  it.skipIf(!haveTools)('encode nas:<key> … --nas fetches, encodes and uploads each episode, and leaves nothing behind', async () => {
    await pair();
    await new EpisodeInfoStore(dataDir).save(disc1Key, '00000', {
      chapterNames: {},
      titles: { '1': { title: { source: 'anilist', anilistId: SHOW }, episode: 1, name: null }, '3': { title: { source: 'anilist', anilistId: SHOW }, episode: 2, name: null } },
    });
    try {
      const code = await cli('encode', `nas:${disc1Key}`, '--playlist', '00000', '--episodes', '1-2,3-4', '--nas', '--no-subtitles', '--crf', '50', '--preset', '12');
      expect([code, code === 0 ? '' : err.join('\n')]).toEqual([0, '']);
      expect(out.filter((l) => l.includes(': on the NAS as ')).map((l) => l.split(';')[0])).toEqual([`Episode 1: on the NAS as ${SHOW}-1`, `Episode 2: on the NAS as ${SHOW}-2`]);
      expect(readdirSync(join(nas.encodesDir!, String(SHOW))).sort()).toEqual(['1.mkv', '2.mkv']);
      // the MKVs left this computer with their folder, and the clips are back to their heads
      expect(readdirSync(join(dataDir, 'nas-out'))).toEqual([]);
      const state = JSON.parse(readFileSync(join(mirrorDirOf(dataDir, disc1Key), 'fetch.json'), 'utf8')) as { files: Record<string, number>; ranges: Record<string, [number, number][]> };
      for (const [path, ranges] of Object.entries(state.ranges)) expect([path, ranges.reduce((n, [a, b]) => n + b - a, 0)]).toEqual([path, Math.min(state.files[path]!, 4 * 1024 * 1024)]);
    } finally {
      rmSync(join(nas.encodesDir!, String(SHOW)), { recursive: true, force: true });
    }
  }, 300_000);
});
