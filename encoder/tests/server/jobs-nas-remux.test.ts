// SPDX-License-Identifier: LGPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { episodeName, type EncodeEvent, type EncodeOptions } from '../../src/encode';
import { NasClient } from '../../src/nas/client';
import { pairWithNas } from '../../src/nas/pairing';
import { EpisodeInfoStore, type EpisodeInfo } from '../../src/plan/episode-info';
import { JobRunner, startJobRunner, remuxStagingDirOf, type JobRunnerDeps, type RemuxJobRunOptions } from '../../src/server/jobs';
import { DEFAULT_SETTINGS } from '../../src/server/profiles';
import { RecordStore } from '../../src/subs/record';
import { startNasTestServer, type NasTestServer } from '../nas/nas-test-server';
import { retagged } from '../nas/retag';
import { fx as fixturePath } from '../paths';
import { startRouteFixture, type RouteFixture } from './route-fixture';

/** Tool paths the fake never runs. */
const DUMMY_TOOLS = { vspipe: '/nonexistent/vspipe', svt: '/nonexistent/SvtAv1EncApp', opusenc: '/nonexistent/opusenc' };
const DUMMY_REMUX_TOOLS = { vspipe: '/nonexistent/vspipe', flac: '/nonexistent/flac' };
const HD = fixturePath('../fixtures/synthetic/disc-remux-hd');
const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
/** The release folder disc-remux-hd's episodes are named into. */
const RELEASE = 'Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp';
/** The made-up show the episodes are numbered under. */
const SHOW = 990002;
const fileOf = (n: number): string => `Lantern.Road.S01E0${n}.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv`;

async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A Matroska-looking file: the EBML magic, then `size` random bytes. */
const mkvBytes = (size = 600_000): Buffer => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(size)]);

let nas: NasTestServer;
let fx: RouteFixture;
/** The remux runs the runner asked for, by episode. */
let remuxed: number[];
/** What each remux run was given. */
let runs: RemuxJobRunOptions[];
/** Requests the NAS was sent, as `<method> <path>`. */
let requests: string[];
/** The `Content-Range` of every PUT the NAS answered. */
let putsAnswered: string[];
/** Runs before each request goes out; may return a promise the request waits for. */
let beforeRequest: (method: string, path: string, signal: AbortSignal | null) => Promise<void> | void;
/** Answers a request in the NAS's place when it returns a response. */
let answerInstead: (method: string, path: string) => Response | null;

/** A stand-in for `encodeEpisodes`: a remux writes its episode into the staging folder, as the run names it; an encode its episode for the encodes library. */
const encode = async (given: EncodeOptions | RemuxJobRunOptions, onEvent: (e: EncodeEvent) => void): Promise<string[]> => {
  const episode = given.onlyEpisodes![0]!;
  given.signal?.throwIfAborted();
  let path: string;
  if ('remux' in given && given.remux !== undefined) {
    remuxed.push(episode);
    runs.push(given as RemuxJobRunOptions);
    path = join(given.outDir, RELEASE, fileOf(episode));
    mkdirSync(join(given.outDir, RELEASE), { recursive: true });
    onEvent({ kind: 'episode-start', episode, message: `Remuxing episode ${episode}`, path });
    writeFileSync(`${path}.partial`, mkvBytes());
  } else {
    path = join(given.outDir, `${episodeName((given as EncodeOptions).namePattern, episode)}.mkv`);
    onEvent({ kind: 'episode-start', episode, message: `Encoding episode ${episode}`, path });
    writeFileSync(`${path}.partial`, retagged(SHOW, episode));
  }
  renameSync(`${path}.partial`, path);
  onEvent({ kind: 'progress', episode, message: '', framesDone: 100, frames: 100 });
  onEvent({ kind: 'episode-done', episode, message: '', path });
  return [path];
};

const deps = (over: Partial<JobRunnerDeps> = {}): Partial<JobRunnerDeps> => ({ encode, nasRetryMs: 10, nasSleep: () => Promise.resolve(), ...over });
const remux = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'remux', tail: TAIL, pgs: true, second: false, destination: 'nas', ...over });

/** A session on disc-remux-hd's playlist 00000 with chapters 1 and 2 as episodes 1 and 2 of the show; its key. */
async function hdDisc(): Promise<string> {
  const session = await fx.server.sessions.create({ discDir: HD, playlistId: '00000', episodeSpec: '1,2' });
  const titles = { '1': { title: { source: 'anilist', anilistId: SHOW }, episode: 1, name: null }, '2': { title: { source: 'anilist', anilistId: SHOW }, episode: 2, name: null } };
  await new EpisodeInfoStore(fx.dataDir).save(session.discKey, '00000', { chapterNames: {}, titles: titles as EpisodeInfo['titles'] });
  return session.discKey;
}

async function input(over: Partial<Parameters<JobRunner['add']>[0]> = {}): Promise<Parameters<JobRunner['add']>[0]> {
  return { kind: 'encode', discKey: await hdDisc(), playlistId: '00000', episodeSpec: '1,2', settings: remux(), outDir: '', release: 'Lantern.Road.S01', ...over };
}

const ended = (runner: JobRunner, id: string) => () => ['done', 'failed', 'cancelled'].includes(runner.get(id)!.state);

beforeAll(async () => {
  nas = await startNasTestServer({ discs: false, remuxes: true });
});
afterAll(async () => {
  await nas.close();
});
beforeEach(async () => {
  fx = await startRouteFixture({}, DUMMY_TOOLS);
  Object.assign(fx.app, { remuxTools: DUMMY_REMUX_TOOLS });
  remuxed = [];
  runs = [];
  requests = [];
  putsAnswered = [];
  beforeRequest = () => {};
  answerInstead = () => null;
  await pairWithNas(fx.dataDir, { code: await nas.ownerCode(), base: nas.base }, 'Seikou encoder on test');
  fx.app.nas.client = await NasClient.load(fx.dataDir, async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(url)).pathname.replace(/^\/api\//, '');
    requests.push(`${method} ${path}`);
    await beforeRequest(method, path, init?.signal ?? null);
    const instead = answerInstead(method, path);
    if (instead !== null) return instead;
    const res = await fetch(url, init);
    if (method === 'PUT' && res.ok) putsAnswered.push(new Headers(init?.headers).get('content-range') ?? '');
    return res;
  });
});
afterEach(async () => {
  await fx.stop();
  rmSync(join(nas.remuxDir!, RELEASE), { recursive: true, force: true });
  rmSync(join(nas.encodesDir!, String(SHOW)), { recursive: true, force: true });
});

describe('a remux job to the NAS', () => {
  it('stages each episode, uploads it to the remux folder, deletes it, and only then remuxes the next', async () => {
    let filedBeforeSecond = false;
    const order = encode;
    const runner = startJobRunner(
      fx.app,
      deps({
        encode: async (o, onEvent) => {
          if (o.onlyEpisodes![0] === 2) filedBeforeSecond = existsSync(join(nas.remuxDir!, RELEASE, fileOf(1))) && !existsSync(join(o.outDir, RELEASE, fileOf(1)));
          return order(o, onEvent);
        },
      }),
    );
    await runner.ready;
    const job = await runner.add(await input());
    expect(job.outDir).toBe(remuxStagingDirOf(fx.dataDir, job.id));
    expect(job.settings).toMatchObject({ kind: 'remux', destination: 'nas' });
    expect(job.cli).toContain('--nas');
    expect(job.cli).not.toContain('--out');
    await until(ended(runner, job.id), 'the job to end');
    const done = runner.get(job.id)!;
    expect([done.state, done.error]).toEqual(['done', undefined]);
    expect(done.episodes.map((e) => [e.state, e.nasFile, e.step])).toEqual([
      ['done', `${RELEASE}/${fileOf(1)}`, null],
      ['done', `${RELEASE}/${fileOf(2)}`, null],
    ]);
    expect(remuxed).toEqual([1, 2]);
    expect(filedBeforeSecond).toBe(true);
    // the run was staged and named against the NAS's folders
    expect(runs[0]!.outDir).toBe(job.outDir);
    expect(runs[0]!.remux.folders).toBeDefined();
    expect(runs[0]!.remux.nas).toBeUndefined();
    expect(existsSync(join(nas.remuxDir!, RELEASE, fileOf(2)))).toBe(true);
    expect(existsSync(job.outDir)).toBe(false);
    expect(requests.filter((r) => r === 'POST remuxes/uploads')).toHaveLength(2);
    expect(requests.some((r) => r.startsWith('POST encodes/'))).toBe(false);
  });

  it('keeps the staged file when its upload fails, and a retry resumes it without remuxing again', async () => {
    let failing = true;
    answerInstead = (method) => (method === 'PUT' && failing && putsAnswered.length === 1 ? Response.json({ error: 'no-room', message: 'The NAS is full.' }, { status: 507 }) : null);
    const runner = startJobRunner(fx.app, deps({ uploadChunkBytes: 250_000 }));
    await runner.ready;
    const job = await runner.add(await input());
    await until(ended(runner, job.id), 'the job to fail');
    const failed = runner.get(job.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.episodes.map((e) => e.state)).toEqual(['upload-failed', 'queued']);
    const staged = failed.episodes[0]!.path!;
    expect(staged).toBe(join(job.outDir, RELEASE, fileOf(1)));
    expect(existsSync(staged)).toBe(true);
    const uploadId = failed.episodes[0]!.upload!.id;
    expect(uploadId).toMatch(/^[0-9a-f]{16}$/);
    expect(remuxed).toEqual([1]);

    failing = false;
    requests = [];
    await runner.retry(job.id);
    await until(ended(runner, job.id), 'the retry to end');
    const done = runner.get(job.id)!;
    expect([done.state, done.error]).toEqual(['done', undefined]);
    expect(remuxed).toEqual([1, 2]);
    expect(requests).toContain(`GET remuxes/uploads/${uploadId}`);
    // only the second episode's upload was opened anew
    expect(requests.filter((r) => r === 'POST remuxes/uploads')).toHaveLength(1);
    expect(readFileSync(join(nas.remuxDir!, RELEASE, fileOf(1))).length).toBe(600_004);
    expect(existsSync(job.outDir)).toBe(false);
  });

  it('a remux folder away mid-season fails the episode, keeping its staged file', async () => {
    answerInstead = (method, path) => (method === 'POST' && path === 'remuxes/uploads' ? Response.json({ error: 'folder-unavailable', message: 'The remux folder is not there.' }, { status: 503 }) : null);
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(await input());
    await until(ended(runner, job.id), 'the job to fail');
    const failed = runner.get(job.id)!;
    expect([failed.state, failed.episodes[0]!.state]).toEqual(['failed', 'upload-failed']);
    expect(existsSync(failed.episodes[0]!.path!)).toBe(true);
    answerInstead = () => null;
    await runner.retry(job.id);
    await until(ended(runner, job.id), 'the retry to end');
    expect(runner.get(job.id)!.state).toBe('done');
    expect(remuxed).toEqual([1, 2]);
  });

  it('a cancel during the upload drops the NAS upload and the staged files', async () => {
    let holding = true;
    let held = false;
    beforeRequest = (method, _path, signal) => {
      if (method !== 'PUT' || !holding) return;
      held = true;
      return new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(await input());
    await until(() => held, 'the upload to start');
    const uploadId = runner.get(job.id)!.episodes[0]!.upload!.id;
    holding = false;
    const cancelled = await runner.cancel(job.id);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.episodes.map((e) => e.state)).toEqual(['queued', 'queued']);
    expect(cancelled.episodes[0]!.upload).toBeUndefined();
    expect(existsSync(job.outDir)).toBe(false);
    await until(() => requests.includes(`DELETE remuxes/uploads/${uploadId}`), 'the upload to be dropped');
  });

  it('removing a failed job drops its staged files and its NAS upload', async () => {
    answerInstead = (method) => (method === 'PUT' && putsAnswered.length === 1 ? Response.json({ error: 'no-room', message: 'The NAS is full.' }, { status: 507 }) : null);
    const runner = startJobRunner(fx.app, deps({ uploadChunkBytes: 250_000 }));
    await runner.ready;
    const job = await runner.add(await input());
    await until(ended(runner, job.id), 'the job to fail');
    const uploadId = runner.get(job.id)!.episodes[0]!.upload!.id;
    await runner.remove(job.id);
    expect(existsSync(job.outDir)).toBe(false);
    expect(requests).toContain(`DELETE remuxes/uploads/${uploadId}`);
  });

  it('refuses at queue time with nas-remux-off when the NAS cannot take it', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    answerInstead = (_m, path) => (path === 'remuxes/status' ? Response.json({ error: 'not-configured' }, { status: 404 }) : null);
    await expect(runner.add(await input())).rejects.toMatchObject({ status: 409, code: 'nas-remux-off', message: expect.stringContaining('REMUX_MOUNT') });
    answerInstead = (_m, path) => (path === 'remuxes/status' ? Response.json({ error: 'folder-unavailable' }, { status: 503 }) : null);
    await expect(runner.add(await input())).rejects.toMatchObject({ status: 409, code: 'nas-remux-off', message: expect.stringContaining('mounted') });
    answerInstead = () => null;
    const client = fx.app.nas.client;
    fx.app.nas.client = null;
    try {
      await expect(runner.add(await input())).rejects.toMatchObject({ status: 409, code: 'nas-remux-off', message: expect.stringContaining('not paired') });
    } finally {
      fx.app.nas.client = client;
    }
    expect(runner.list()).toEqual([]);
  });

  it.each([
    ['a release base that starts with a dot', '.Lantern.Road.S01', /starts with a dot/],
    ['a release base over 240 bytes in Japanese characters', '灯'.repeat(81), /243 bytes/],
  ])('refuses %s at queue time with nas-remux-name, before the disc is read', async (_what, release, message) => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await expect(runner.add({ ...(await input()), release })).rejects.toMatchObject({ status: 409, code: 'nas-remux-name', message: expect.stringMatching(message) });
    expect(runner.list()).toEqual([]);
  });

  it('a file already on the NAS needs Replace, which the job then sends', async () => {
    mkdirSync(join(nas.remuxDir!, RELEASE), { recursive: true });
    writeFileSync(join(nas.remuxDir!, RELEASE, fileOf(1)), mkvBytes(10));
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await expect(runner.add(await input())).rejects.toMatchObject({ status: 409, code: 'nas-remux-exists', extra: { files: [`${RELEASE}/${fileOf(1)}`] } });
    const job = await runner.add(await input({ replace: true }));
    expect(job.warning).toBe('replaces-files');
    expect(job.remux?.replace).toBe(true);
    expect(job.cli).toContain('--replace');
    await until(ended(runner, job.id), 'the job to end');
    expect(runner.get(job.id)!.state).toBe('done');
    expect(readFileSync(join(nas.remuxDir!, RELEASE, fileOf(1))).length).toBe(600_004);
  });

  it('an encode job and a remux job to the NAS in one queue each use their own route', async () => {
    await new EpisodeInfoStore(fx.dataDir).save(fx.discKey, '00000', {
      chapterNames: {},
      titles: { '1': { title: { source: 'anilist', anilistId: SHOW }, episode: 1, name: null } } as EpisodeInfo['titles'],
    });
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const encodeJob = await runner.add({ kind: 'encode', discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-5', settings: { ...DEFAULT_SETTINGS, namePattern: 'ep-{n}', destination: 'nas' }, noSubtitles: true });
    const remuxJob = await runner.add(await input());
    await until(ended(runner, remuxJob.id), 'the remux job to end');
    await until(ended(runner, encodeJob.id), 'the encode job to end');
    expect(runner.get(encodeJob.id)!.state).toBe('done');
    expect(runner.get(remuxJob.id)!.state).toBe('done');
    expect(runner.get(encodeJob.id)!.episodes[0]!.encodeId).toBe(`${SHOW}-1`);
    expect(requests.filter((r) => r === 'POST encodes/uploads')).toHaveLength(1);
    expect(requests.filter((r) => r === 'POST remuxes/uploads')).toHaveLength(2);
    expect(existsSync(join(realpathSync(nas.encodesDir!), String(SHOW), '1.mkv'))).toBe(true);
    expect(existsSync(join(nas.remuxDir!, RELEASE, fileOf(2)))).toBe(true);
  });

  it("replaces its own file when the record changed since, without the job's Replace", async () => {
    let failSecond = true;
    const runner = startJobRunner(
      fx.app,
      deps({
        encode: async (o, onEvent) => {
          if (o.onlyEpisodes![0] === 2 && failSecond) {
            failSecond = false;
            throw new Error('vspipe failed');
          }
          return encode(o, onEvent);
        },
      }),
    );
    await runner.ready;
    const job = await runner.add(await input());
    expect(job.remux?.replace).toBeUndefined();
    await until(ended(runner, job.id), 'the job to fail');
    const failed = runner.get(job.id)!;
    expect(failed.episodes.map((e) => [e.state, e.nasFile])).toEqual([
      ['done', `${RELEASE}/${fileOf(1)}`],
      ['failed', undefined],
    ]);
    // the subtitle choices saved since: every episode is made again
    await new RecordStore(fx.dataDir).write({
      disc: { key: job.disc.key, label: job.disc.label },
      playlist: '00000',
      episodeSpec: '1,2',
      anilist: null,
      releases: [],
      fonts: [],
      episodes: [1, 2].map((index) => ({
        index,
        title: `Part ${index}`,
        tracks: [],
        metadata: { title: `Part ${index}`, video: { name: '', language: 'jpn' }, audio: [{ pid: 0x1100, name: 'Main', language: 'jpn', included: true }], chapters: [] },
      })),
      savedAt: '2026-12-09T10:00:00.000Z',
    });
    await runner.retry(job.id);
    await until(ended(runner, job.id), 'the retry to end');
    const done = runner.get(job.id)!;
    expect([done.state, done.error]).toEqual(['done', undefined]);
    expect(remuxed).toEqual([1, 1, 2]);
    expect(done.episodes.map((e) => e.nasFile)).toEqual([`${RELEASE}/${fileOf(1)}`, `${RELEASE}/${fileOf(2)}`]);
  });

  it('refuses a file that appeared on the NAS before remuxing that episode', async () => {
    const runner = startJobRunner(
      fx.app,
      deps({
        encode: async (o, onEvent) => {
          if (o.onlyEpisodes![0] === 1) {
            mkdirSync(join(nas.remuxDir!, RELEASE), { recursive: true });
            writeFileSync(join(nas.remuxDir!, RELEASE, fileOf(2)), mkvBytes(10));
          }
          return encode(o, onEvent);
        },
      }),
    );
    await runner.ready;
    const job = await runner.add(await input());
    await until(ended(runner, job.id), 'the job to fail');
    const failed = runner.get(job.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.episodes.map((e) => e.state)).toEqual(['done', 'failed']);
    expect(failed.episodes[1]!.error).toContain(`already has ${RELEASE}/${fileOf(2)}`);
    expect(remuxed).toEqual([1]);
  });
});
