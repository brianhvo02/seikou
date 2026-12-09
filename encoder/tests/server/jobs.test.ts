// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { episodeName, type EncodeEvent, type EncodeOptions } from '../../src/encode';
import { DEFAULT_SETTINGS, type EncodeSettings } from '../../src/server/profiles';
import { JobError, JobRunner, jobCli, startJobRunner, type Job, type JobProgress, type JobRunnerDeps, type RemuxJobRunOptions } from '../../src/server/jobs';
import { safePathSegment } from '../../src/server/job-routes';
import type { TestOutcome } from '../../src/server/test-encode';
import { sessionsOf } from '../../src/server/sessions';
import { libraryOf } from '../../src/server/library';
import { NasClient } from '../../src/nas/client';
import { nasLibraryOf } from '../../src/nas/nas-library';
import { pairWithNas } from '../../src/nas/pairing';
import { startNasTestServer } from '../nas/nas-test-server';
import { appSettings } from '../../src/subs/app-settings';
import { RecordStore, type SubtitleRecord } from '../../src/subs/record';
import { DiscLabelStore } from '../../src/plan/disc-label';
import { EpisodeInfoStore, type EpisodeInfo } from '../../src/plan/episode-info';
import { releasesOf } from '../../src/server/releases';
import { remuxSourcesOf, sourcesAnswer } from '../../src/server/second-discs';
import { previewRemux } from '../../src/remux/preview';
import { haveTools, toolPaths } from '../helpers/tools';
import { fx as fixturePath } from '../paths';
import { jsonOf, startRouteFixture, type RouteFixture } from './route-fixture';

/** Tool paths the fake encoder never runs; the runner only needs to know some are there. */
const DUMMY_TOOLS = { vspipe: '/nonexistent/vspipe', svt: '/nonexistent/SvtAv1EncApp', opusenc: '/nonexistent/opusenc' };
/** Remux tool paths the fake never runs. */
const DUMMY_REMUX_TOOLS = { vspipe: '/nonexistent/vspipe', flac: '/nonexistent/flac' };

/** Waits until `cond` holds, polling; fails after five seconds. */
async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** One call of the fake encoder: one episode, since the runner encodes one episode per call. */
interface Call {
  readonly options: EncodeOptions;
  readonly onEvent: (e: EncodeEvent) => void;
  readonly episode: number;
  readonly resolve: (paths: string[]) => void;
  readonly reject: (e: unknown) => void;
}

const nameOf = (o: EncodeOptions, n: number): string => join(o.outDir, `${episodeName(o.namePattern, n)}.mkv`);

/** A stand-in for `encodeEpisodes` that the test drives by hand. */
class FakeEncoder {
  readonly calls: Call[] = [];
  private taken = 0;

  readonly encode = (given: EncodeOptions | RemuxJobRunOptions, onEvent: (e: EncodeEvent) => void): Promise<string[]> =>
    new Promise((resolve, reject) => {
      // A remux's options carry no encode settings; the tests read them through the one type.
      const options = given as EncodeOptions;
      const episode = options.onlyEpisodes?.[0] ?? 0;
      mkdirSync(options.outDir, { recursive: true });
      if (options.remux === undefined) writeFileSync(`${nameOf(options, episode)}.partial`, 'partial');
      this.calls.push({ options, onEvent, episode, resolve, reject });
      options.signal?.addEventListener('abort', () => reject(new DOMException('The encode was aborted', 'AbortError')), { once: true });
    });

  /** The next call not yet taken. */
  async next(): Promise<Call> {
    await until(() => this.calls.length > this.taken, 'an encode call');
    return this.calls[this.taken++]!;
  }

  /** Whether a call is waiting that was not taken yet. */
  get pending(): boolean {
    return this.calls.length > this.taken;
  }

  /** Completes `call` as the encoder does: rename, the closing 100% progress, then episode-done. */
  static complete(call: Call, frames = 100): void {
    const path = nameOf(call.options, call.episode);
    call.onEvent({ kind: 'episode-start', episode: call.episode, message: `Encoding episode ${call.episode}`, path });
    renameSync(`${path}.partial`, path);
    call.onEvent({ kind: 'progress', episode: call.episode, message: '', framesDone: frames, frames });
    call.onEvent({ kind: 'episode-done', episode: call.episode, message: '', path });
    call.resolve([path]);
  }
}

const settings = (over: Partial<EncodeSettings> = {}): EncodeSettings => ({ ...DEFAULT_SETTINGS, namePattern: 'ep-{n}', ...over });

let fx: RouteFixture;
let fake: FakeEncoder;
let tests: { job: Job; signal: AbortSignal; onEvent: (e: EncodeEvent) => void; resolve: (outcome?: TestOutcome) => void; reject: (e: unknown) => void }[];
let packaged: [string, string][];
let clock: number;
let outRoot: string;

function deps(over: Partial<JobRunnerDeps> = {}): Partial<JobRunnerDeps> {
  return {
    encode: fake.encode,
    runTest: (job, signal, onEvent) =>
      new Promise<TestOutcome>((resolve, reject) => {
        tests.push({ job, signal, onEvent, resolve: (outcome) => resolve(outcome ?? { audioStreams: 1, results: [] }), reject });
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
    packageEpisode: async (mkv, out) => {
      packaged.push([mkv, out]);
    },
    now: () => clock,
    ...over,
  };
}

beforeEach(async () => {
  fx = await startRouteFixture({}, DUMMY_TOOLS);
  fake = new FakeEncoder();
  tests = [];
  packaged = [];
  clock = 0;
  outRoot = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-out-')));
});
afterEach(async () => {
  for (const c of fake.calls) c.reject(new Error('test over'));
  for (const t of tests) t.reject(new Error('test over'));
  await fx.stop();
  rmSync(outRoot, { recursive: true, force: true });
});

const input = (over: Partial<Parameters<JobRunner['add']>[0]> = {}): Parameters<JobRunner['add']>[0] => ({
  kind: 'encode',
  discKey: fx.discKey,
  playlistId: '00000',
  episodeSpec: '1-3,4-5',
  settings: settings(),
  outDir: join(outRoot, 'a'),
  noSubtitles: true,
  ...over,
});

const post = (body: unknown) => fx.send('/api/jobs', { method: 'POST', body: JSON.stringify(body) });

/** A valid record for the speech disc with an entry (and a ticked audio stream) for each of `episodes` episodes. */
function record(episodeSpec: string, episodes: number, savedAt: string): SubtitleRecord {
  return {
    disc: { key: fx.discKey, label: 'Lantern Harbor' },
    playlist: '00000',
    episodeSpec,
    anilist: null,
    releases: [],
    fonts: [],
    episodes: Array.from({ length: episodes }, (_, i) => ({
      index: i + 1,
      title: `Part ${i + 1}`,
      tracks: [],
      metadata: { title: `Part ${i + 1}`, video: { name: '', language: 'jpn' }, audio: [{ pid: 0x1100, name: 'Main', language: 'jpn', included: true }], chapters: [] },
    })),
    savedAt,
  };
}

describe('the job runner', () => {
  it('jobs run one at a time in order', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const a = await runner.add(input());
    const b = await runner.add(input({ outDir: join(outRoot, 'b'), episodeSpec: '1-5' }));
    const first = await fake.next();
    expect([first.options.outDir, first.episode]).toEqual([join(outRoot, 'a'), 1]);
    expect(runner.get(a.id)!.state).toBe('running');
    expect(runner.get(b.id)!.state).toBe('queued');
    FakeEncoder.complete(first);
    const second = await fake.next();
    expect([second.options.outDir, second.episode]).toEqual([join(outRoot, 'a'), 2]);
    expect(fake.pending).toBe(false);
    FakeEncoder.complete(second);
    const third = await fake.next();
    expect([third.options.outDir, third.episode]).toEqual([join(outRoot, 'b'), 1]);
    await until(() => runner.get(a.id)!.state === 'done', 'a done');
    expect(runner.get(a.id)!.episodes.map((e) => [e.index, e.state, e.path])).toEqual([
      [1, 'done', join(outRoot, 'a', 'ep-01.mkv')],
      [2, 'done', join(outRoot, 'a', 'ep-02.mkv')],
    ]);
    FakeEncoder.complete(third);
    await until(() => runner.get(b.id)!.state === 'done', 'b done');
    // The settings map onto the encode's options one to one.
    expect(first.options).toMatchObject({ discDir: realpathSync(fixturePath('fixtures/disc-speech')), playlistId: '00000', episodes: '1-3,4-5', namePattern: 'ep-{n}', crf: 25, preset: 4, filmGrain: 4, noPgs: false, noSubtitles: true, record: null, onlyEpisodes: [1] });
    expect(first.options.webDir).toBeUndefined();
    expect(first.options.opusBitrate).toBeUndefined();
    // The jobs survive in jobs.json.
    const stored = JSON.parse(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')) as { jobs: Job[] };
    expect(stored.jobs.map((j) => [j.id, j.state])).toEqual([[a.id, 'done'], [b.id, 'done']]);
  });

  it('cancel stops the running job, removes the partial and starts the next', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const a = await runner.add(input());
    const b = await runner.add(input({ outDir: join(outRoot, 'b') }));
    const first = await fake.next();
    expect(existsSync(join(outRoot, 'a', 'ep-01.mkv.partial'))).toBe(true);
    const cancelled = await runner.cancel(a.id);
    expect(cancelled.state).toBe('cancelled');
    expect(first.options.signal!.aborted).toBe(true);
    expect(existsSync(join(outRoot, 'a', 'ep-01.mkv.partial'))).toBe(false);
    expect(cancelled.episodes.map((e) => e.state)).toEqual(['queued', 'queued']);
    const next = await fake.next();
    expect(next.options.outDir).toBe(join(outRoot, 'b'));
    expect(runner.get(b.id)!.state).toBe('running');
    // A queued job is cancelled without running; a finished one cannot be cancelled again.
    const c = await runner.add(input({ outDir: join(outRoot, 'c') }));
    expect((await runner.cancel(c.id)).state).toBe('cancelled');
    await expect(runner.cancel(c.id)).rejects.toMatchObject({ status: 409, code: 'not-cancellable' });
  });

  it('restart marks running jobs interrupted and removes their partial files', async () => {
    const before = startJobRunner(fx.app, deps());
    await before.ready;
    const a = await before.add(input({ settings: settings({ namePattern: 'show-{n}' }) }));
    const queued = await before.add(input({ outDir: join(outRoot, 'b') }));
    await fake.next();
    // The process dies here: jobs.json says running, the partial file stays.
    writeFileSync(join(outRoot, 'a', 'show-02.mkv.partial'), 'old partial');
    writeFileSync(join(outRoot, 'a', 'unrelated.mkv.partial'), 'not this job');
    writeFileSync(join(outRoot, 'a', 'show-01.mkv'), 'a finished file the job never saw');
    // The dead process's lock names a pid that no longer exists.
    writeFileSync(join(fx.dataDir, 'jobs.lock'), `${spawnSync(process.execPath, ['-e', '']).pid}\n`);
    const after = new JobRunner(fx.app, deps());
    await after.start();
    const job = after.get(a.id)!;
    expect(job.state).toBe('interrupted');
    expect(job.episodes.map((e) => e.state)).toEqual(['queued', 'queued']);
    expect(readdirSync(join(outRoot, 'a')).sort()).toEqual(['show-01.mkv', 'unrelated.mkv.partial']);
    // Queued jobs stay queued and run.
    await until(() => after.get(queued.id)!.state === 'running', 'the queued job to start');
    await after.shutdown();
  });

  it('retry encodes only unfinished episodes', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input({ episodeSpec: '1-2,3-4,5' }));
    FakeEncoder.complete(await fake.next());
    (await fake.next()).reject(new Error('SvtAv1EncApp failed'));
    await until(() => runner.get(job.id)!.state === 'failed', 'failure');
    expect(runner.get(job.id)!.episodes.map((e) => e.state)).toEqual(['done', 'failed', 'queued']);
    expect(runner.get(job.id)!.error).toMatch(/SvtAv1EncApp failed/);
    await expect(runner.retry(job.id)).resolves.toMatchObject({ state: expect.stringMatching(/queued|running/) });
    const again = await fake.next();
    expect(again.episode).toBe(2);
    FakeEncoder.complete(again);
    const last = await fake.next();
    expect(last.episode).toBe(3);
    FakeEncoder.complete(last);
    await until(() => runner.get(job.id)!.state === 'done', 'done');
    expect(fake.calls.map((c) => c.episode)).toEqual([1, 2, 2, 3]);
    // Only failed, interrupted or cancelled jobs are retried.
    await expect(runner.retry(job.id)).rejects.toMatchObject({ status: 409, code: 'not-retryable' });
  });

  it('retry finds a disc that moved, and says so plainly when it is gone', async () => {
    const shelf = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-moved-')));
    try {
      const first = join(shelf, 'A', 'Lantern Harbor');
      cpSync(fixturePath('fixtures/disc-speech'), first, { recursive: true });
      const session = await sessionsOf(fx.app).create({ discDir: first, playlistId: '00000', episodeSpec: '1-3,4-5' });
      const runner = startJobRunner(fx.app, deps());
      await runner.ready;
      const job = await runner.add(input({ discKey: session.discKey }));
      expect(job.disc.dir).toBe(first);
      (await fake.next()).reject(new Error('vspipe failed'));
      await until(() => runner.get(job.id)!.state === 'failed', 'failure');
      // The disc moves; a helper opened on its new folder makes the key known there.
      const second = join(shelf, 'B', 'Lantern Harbor');
      mkdirSync(join(shelf, 'B'));
      renameSync(first, second);
      await sessionsOf(fx.app).create({ discDir: second, playlistId: '00000', episodeSpec: '1-3,4-5' });
      const retried = await runner.retry(job.id);
      expect(retried.disc.dir).toBe(second);
      expect(retried.cli).toContain(`'${second}'`);
      expect((await fake.next()).options.discDir).toBe(second);
      expect(readFileSync(join(fx.dataDir, 'jobs', `${job.id}.log`), 'utf8')).toContain(`The disc is now at ${second}`);
      await runner.cancel(job.id);
      // Gone from everywhere the app knows: the retry is refused with a plain message.
      renameSync(second, join(shelf, 'elsewhere'));
      await expect(runner.retry(job.id)).rejects.toMatchObject({
        status: 409,
        code: 'disc-missing',
        message: `The disc for this job isn't at ${second} any more and isn't in the library; rescan or queue it again.`,
      });
      expect(runner.get(job.id)!.state).toBe('cancelled');
    } finally {
      rmSync(shelf, { recursive: true, force: true });
    }
  });

  it('retry asks the NAS nothing when a local folder holds the disc, even one the NAS has too', async () => {
    const nas = await startNasTestServer({ encodes: false, prepare: (dir) => cpSync(fixturePath('fixtures/disc-speech'), join(dir, 'speech'), { recursive: true }) });
    const shelf = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-nas-')));
    try {
      await pairWithNas(fx.dataDir, { code: await nas.ownerCode(), base: nas.base }, 'Seikou encoder on test');
      let nasRequests = 0;
      fx.app.nas.client = await NasClient.load(fx.dataDir, (input, init) => {
        nasRequests++;
        return fetch(input, init);
      });
      const first = join(shelf, 'queued', 'Lantern Harbor');
      cpSync(fixturePath('fixtures/disc-speech'), first, { recursive: true });
      const session = await sessionsOf(fx.app).create({ discDir: first, playlistId: '00000', episodeSpec: '1-3,4-5' });
      const runner = startJobRunner(fx.app, deps());
      await runner.ready;
      const job = await runner.add(input({ discKey: session.discKey }));
      (await fake.next()).reject(new Error('vspipe failed'));
      await until(() => runner.get(job.id)!.state === 'failed', 'failure');
      // The library (scanned now, the NAS's listing with it) knows the key at home; the NAS lists it too.
      await appSettings(fx.dataDir).write({ roots: [join(shelf, 'library')] });
      const library = libraryOf(fx.app);
      await library.scan();
      expect(nasLibraryOf(fx.app).byKey(session.discKey)).not.toBeNull();

      // The folder still holds the disc: nothing is asked.
      nasRequests = 0;
      await runner.retry(job.id);
      (await fake.next()).reject(new Error('vspipe failed'));
      await until(() => runner.get(job.id)!.state === 'failed', 'failure');
      expect(nasRequests).toBe(0);

      // The disc moved into the library: found there, and the NAS is still not asked.
      const home = join(shelf, 'library', 'Lantern Harbor');
      mkdirSync(join(shelf, 'library'));
      renameSync(first, home);
      await library.scan();
      nasRequests = 0;
      expect((await runner.retry(job.id)).disc.dir).toBe(home);
      expect(nasRequests).toBe(0);
      expect(existsSync(join(fx.dataDir, 'fetch'))).toBe(false);
      await runner.cancel(job.id);
    } finally {
      await nas.close();
      rmSync(shelf, { recursive: true, force: true });
    }
  });

  it('a packaging failure is retried by packaging only', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input({ settings: settings({ web: true }) }));
    const first = await fake.next();
    expect(first.options.webDir).toBe(join(outRoot, 'a', 'web'));
    const path = nameOf(first.options, 1);
    renameSync(`${path}.partial`, path);
    first.onEvent({ kind: 'progress', episode: 1, message: '', framesDone: 100, frames: 100 });
    // Encoded but not packaged yet: the episode is not done.
    expect(runner.get(job.id)!.episodes[0]!.state).toBe('running');
    first.onEvent({ kind: 'package-failed', episode: 1, message: 'no AV1 track', path: join(outRoot, 'a', 'web', 'ep-01') });
    first.reject(new Error('no AV1 track'));
    await until(() => runner.get(job.id)!.state === 'failed', 'failure');
    expect(runner.get(job.id)!.episodes.map((e) => e.state)).toEqual(['packaging-failed', 'queued']);
    await runner.retry(job.id);
    const second = await fake.next();
    expect(packaged).toEqual([[path, join(outRoot, 'a', 'web', 'ep-01')]]);
    expect(second.episode).toBe(2);
    expect(fake.calls.map((c) => c.episode)).toEqual([1, 2]);
    second.onEvent({ kind: 'packaged', episode: 2, message: '', path: join(outRoot, 'a', 'web', 'ep-02') });
    FakeEncoder.complete(second);
    await until(() => runner.get(job.id)!.state === 'done', 'done');
    expect(runner.get(job.id)!.episodes.map((e) => e.state)).toEqual(['done', 'done']);
  });

  it('an abort just after the rename keeps the episode done', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    const first = await fake.next();
    const path = nameOf(first.options, 1);
    renameSync(`${path}.partial`, path);
    first.onEvent({ kind: 'progress', episode: 1, message: '', framesDone: 100, frames: 100 });
    // The abort lands before episode-done: the closing progress event already said the file is complete.
    await runner.cancel(job.id);
    expect(runner.get(job.id)!.episodes.map((e) => e.state)).toEqual(['done', 'queued']);
    expect(existsSync(path)).toBe(true);
  });

  it('retry after the record changed encodes every episode', async () => {
    const store = new RecordStore(fx.dataDir);
    await store.write(record('1-3,4-5', 2, '2026-11-08T10:00:00.000Z'));
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input({ noSubtitles: false }));
    const first = await fake.next();
    expect(first.options.record?.savedAt).toBe('2026-11-08T10:00:00.000Z');
    expect(runner.get(job.id)!.recordSavedAt).toBe('2026-11-08T10:00:00.000Z');
    FakeEncoder.complete(first);
    (await fake.next()).reject(new Error('opusenc failed'));
    await until(() => runner.get(job.id)!.state === 'failed', 'failure');
    await store.write(record('1-3,4-5', 2, '2026-11-08T11:00:00.000Z'));
    await runner.retry(job.id);
    const again = await fake.next();
    expect(again.episode).toBe(1);
    expect(again.options.record?.savedAt).toBe('2026-11-08T11:00:00.000Z');
    FakeEncoder.complete(again);
    FakeEncoder.complete(await fake.next());
    await until(() => runner.get(job.id)!.state === 'done', 'done');
    expect(fake.calls.map((c) => c.episode)).toEqual([1, 2, 1, 2]);
    expect(runner.get(job.id)!.recordSavedAt).toBe('2026-11-08T11:00:00.000Z');
  });

  it('a test job runs at the next episode boundary and the job resumes', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    const first = await fake.next();
    const test = await runner.add(input({ kind: 'test', profiles: [{ id: 'default', name: 'Default', settings: settings() }] }));
    expect(test.outDir).toBe(join(fx.dataDir, 'tests', test.id));
    expect(tests).toHaveLength(0);
    FakeEncoder.complete(first);
    await until(() => tests.length === 1, 'the test to start');
    expect(tests[0]!.job.id).toBe(test.id);
    expect(runner.get(job.id)).toMatchObject({ state: 'queued', paused: true });
    expect(runner.get(job.id)!.episodes.map((e) => e.state)).toEqual(['done', 'queued']);
    expect(fake.pending).toBe(false);
    tests[0]!.resolve();
    const second = await fake.next();
    expect(second.episode).toBe(2);
    expect(runner.get(test.id)!.state).toBe('done');
    expect(runner.get(job.id)).toMatchObject({ state: 'running', paused: false });
    FakeEncoder.complete(second);
    await until(() => runner.get(job.id)!.state === 'done', 'done');
    expect(fake.calls.map((c) => c.episode)).toEqual([1, 2]);
    // With nothing running, a test starts at once.
    await runner.add(input({ kind: 'test', profiles: [{ id: 'default', name: 'Default', settings: settings() }] }));
    await until(() => tests.length === 2, 'the second test to start');
  });

  it('progress events are at most once a second', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    const seen: [number, JobProgress][] = [];
    runner.events.on('progress', (p: JobProgress) => seen.push([clock, p]));
    const call = await fake.next();
    call.onEvent({ kind: 'episode-start', episode: 1, message: '' });
    for (let i = 1; i < 40; i++) {
      clock += 300;
      call.onEvent({ kind: 'progress', episode: 1, message: '', framesDone: i * 20, frames: 1000 });
    }
    expect(seen.length).toBeGreaterThan(5);
    for (let i = 1; i < seen.length; i++) expect(seen[i]![0] - seen[i - 1]![0]).toBeGreaterThanOrEqual(1000);
    const [at, last] = seen.at(-1)!;
    // 20 frames every 300 ms since the episode started at 0: about 66.7 frames a second.
    expect(last).toMatchObject({ jobId: job.id, episode: 1, frames: 1000 });
    expect(last.fps).toBeCloseTo(last.framesDone / (at / 1000), 5);
    expect(last.etaSeconds).toBe(Math.round((1000 - last.framesDone) / last.fps!));
    expect(runner.get(job.id)!.episodes[0]).toMatchObject({ framesDone: 780, frames: 1000 });
  });

  it('logs every event and state change, and the route answers the tail', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    const call = await fake.next();
    call.onEvent({ kind: 'log', episode: 1, message: 'Leaving out audio stream 0x1101' });
    FakeEncoder.complete(call);
    FakeEncoder.complete(await fake.next());
    await until(() => runner.get(job.id)!.state === 'done', 'done');
    const log = readFileSync(join(fx.dataDir, 'jobs', `${job.id}.log`), 'utf8');
    expect(log).toMatch(/Leaving out audio stream 0x1101/);
    expect(log).toMatch(/running/);
    expect(log.trim().split('\n').at(-1)).toMatch(/done/);
    const tail = await fx.send(`/api/jobs/${job.id}/log?tail=2`);
    expect(tail.status).toBe(200);
    expect(tail.headers['content-type']).toMatch(/^text\/plain/);
    expect(tail.body.toString('utf8').trim().split('\n')).toEqual(log.trim().split('\n').slice(-2));
    expect((await fx.send('/api/jobs/0123456789abcdef/log')).status).toBe(404);
    expect((await fx.send(`/api/jobs/${job.id}/log?tail=nope`)).status).toBe(400);
  });

  it('shutdown cancels the running job and saves it as interrupted', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    const call = await fake.next();
    await runner.shutdown();
    expect(call.options.signal!.aborted).toBe(true);
    const stored = JSON.parse(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')) as { jobs: Job[] };
    expect(stored.jobs.find((j) => j.id === job.id)!.state).toBe('interrupted');
    expect(existsSync(join(outRoot, 'a', 'ep-01.mkv.partial'))).toBe(false);
  });

  it('says what a stop waits for: the tool chain, or packaging an episode', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    expect(runner.waitingFor()).toBeNull();
    await runner.add(input({ settings: settings({ web: true }) }));
    const call = await fake.next();
    expect(runner.waitingFor()).toBe('the tool chain');
    const path = nameOf(call.options, 1);
    renameSync(`${path}.partial`, path);
    call.onEvent({ kind: 'progress', episode: 1, message: '', framesDone: 100, frames: 100 });
    expect(runner.waitingFor()).toBe('packaging episode 1');
    await runner.shutdown();
    expect(runner.waitingFor()).toBeNull();
  });

  it('a damaged jobs.json is never overwritten', async () => {
    writeFileSync(join(fx.dataDir, 'jobs.json'), '{ "jobs": [ broken');
    const logged: string[] = [];
    const runner = new JobRunner(fx.app, { ...deps(), log: (m) => logged.push(m) });
    await runner.start();
    expect(runner.list()).toEqual([]);
    expect(logged.join('\n')).toMatch(/jobs\.json/);
    await expect(runner.add(input())).rejects.toMatchObject({ status: 500, code: 'jobs-unreadable' });
    expect(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')).toBe('{ "jobs": [ broken');
  });

  it('a damaged jobs.json is an error, not an empty queue, for the list and the stream', async () => {
    writeFileSync(join(fx.dataDir, 'jobs.json'), '{ "jobs": [ broken');
    await startJobRunner(fx.app, { ...deps(), log: () => {} }).ready;
    for (const path of ['/api/jobs', '/api/jobs/events']) {
      const res = await fx.send(path);
      expect([path, res.status]).toEqual([path, 500]);
      expect(jsonOf<{ error: string; message: string }>(res)).toMatchObject({ error: 'jobs-unreadable', message: expect.stringMatching(/jobs\.json/) });
    }
  });

  it("an episode's first report and its closing 100% are never held back", async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await runner.add(input());
    const seen: JobProgress[] = [];
    runner.events.on('progress', (p: JobProgress) => seen.push(p));
    const first = await fake.next();
    clock = 10_000;
    first.onEvent({ kind: 'progress', episode: 1, message: '', framesDone: 10, frames: 100 });
    clock += 200;
    first.onEvent({ kind: 'progress', episode: 1, message: '', framesDone: 20, frames: 100 });
    clock += 200;
    // A throttled report, then the closing one at once: the closing one is sent.
    FakeEncoder.complete(first);
    expect(seen.map((p) => [p.episode, p.framesDone])).toEqual([[1, 10], [1, 100]]);
    const second = await fake.next();
    // The next episode's first report comes within the same second, and is sent.
    clock += 100;
    second.onEvent({ kind: 'progress', episode: 2, message: '', framesDone: 5, frames: 100 });
    expect(seen.map((p) => [p.episode, p.framesDone])).toEqual([[1, 10], [1, 100], [2, 5]]);
  });

  it('a tool that fails while the runner stops leaves the job interrupted', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    const call = await fake.next();
    // Ctrl-C reached the encoder first: the encode fails with the tool's error before shutdown aborts it.
    call.reject(new Error('SvtAv1EncApp exited with signal SIGINT'));
    await runner.shutdown();
    const stopped = runner.get(job.id)!;
    expect(stopped.state).toBe('interrupted');
    expect(stopped.error).toBeUndefined();
    expect(stopped.episodes.map((e) => e.state)).toEqual(['queued', 'queued']);
  });

  it('the command line is the equivalent encode command, quoted to paste', () => {
    const cli = jobCli({
      discDir: '/discs/Starfall Wanderer/DISC 1',
      playlistId: '00001',
      episodeSpec: '1-3,4-6',
      outDir: "/out/it's here",
      noSubtitles: true,
      settings: settings({ extraSvtArgs: ['--lp', '4'], opusBitrate: 128, pgs: false, web: true, namePattern: 'Starfall {n}' }),
    });
    expect(cli).toBe(
      "seikou-encode encode '/discs/Starfall Wanderer/DISC 1' --playlist 00001 --episodes 1-3,4-6 --out '/out/it'\\''s here' --name 'Starfall {n}' --crf 25 --preset 4 --film-grain 4 --svt-args '--lp 4' --opus-bitrate 128 --no-subtitles --no-pgs --web '/out/it'\\''s here/web'",
    );
    expect(jobCli({ discDir: '/d', playlistId: '00000', episodeSpec: '1-', outDir: '/o', noSubtitles: false, settings: DEFAULT_SETTINGS })).toBe(
      "seikou-encode encode /d --playlist 00000 --episodes 1- --out /o --name 'episode-{n}' --crf 25 --preset 4 --film-grain 4",
    );
  });
});

describe('the job routes', () => {
  beforeEach(async () => {
    await startJobRunner(fx.app, deps()).ready;
  });

  it('a record mismatch is refused with 409', async () => {
    await new RecordStore(fx.dataDir).write(record('1-2,3-5', 2, '2026-11-08T10:00:00.000Z'));
    const body = { discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings(), outDir: join(outRoot, 'a') };
    const refused = await post(body);
    expect(refused.status).toBe(409);
    expect(jsonOf(refused)).toMatchObject({ error: 'record-mismatch', recordEpisodeSpec: '1-2,3-5', episodeSpec: '1-3,4-5' });
    expect(jsonOf<{ jobs: Job[] }>(await fx.send('/api/jobs')).jobs).toEqual([]);
    // The same list written another way is no mismatch.
    const same = await post({ ...body, episodeSpec: '1-2, 3-' });
    expect(same.status).toBe(201);
    const ok = await post({ ...body, noSubtitles: true, outDir: join(outRoot, 'b') });
    expect(ok.status).toBe(201);
    expect(jsonOf<Job>(ok)).toMatchObject({ kind: 'encode', state: expect.stringMatching(/queued|running/), noSubtitles: true, recordSavedAt: null });
  });

  it('a relative output folder is refused', async () => {
    const body = { discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings(), noSubtitles: true };
    const relative = await post({ ...body, outDir: 'out/here' });
    expect(relative.status).toBe(400);
    expect(jsonOf<{ error: string }>(relative).error).toBe('output-not-absolute');
    // Not inside the data directory's own files, the library or the disc.
    const library = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-library-')));
    await appSettings(fx.dataDir).write({ roots: [library] });
    for (const dir of [join(fx.dataDir, 'jobs'), fx.dataDir, join(library, 'Show', 'out'), join(fixturePath('fixtures/disc-speech'), 'out')]) {
      const res = await post({ ...body, outDir: dir });
      expect([dir, res.status, jsonOf<{ error: string }>(res).error]).toEqual([dir, 400, 'output-not-allowed']);
    }
    expect(existsSync(join(library, 'Show'))).toBe(false);
    rmSync(library, { recursive: true, force: true });
    // A folder under <data>/output, or anywhere else, is created.
    const made = await post({ ...body, outDir: join(fx.dataDir, 'output', 'Lantern Harbor', '00000') });
    expect(made.status).toBe(201);
    expect(existsSync(join(fx.dataDir, 'output', 'Lantern Harbor', '00000'))).toBe(true);
    const bad = await post({ ...body, outDir: join(outRoot, 'x'), settings: { ...settings(), crf: 99 } });
    expect(jsonOf(bad)).toMatchObject({ error: 'bad-setting', field: 'crf' });
    const remux = await post({ ...body, outDir: join(outRoot, 'x'), settings: { kind: 'remux', pgs: true } });
    expect(jsonOf(remux)).toMatchObject({ error: 'bad-release', field: 'release' });
    const missing = await post({ ...body, outDir: join(outRoot, 'x'), discKey: 'f.0000000000000000000000000000000000000000000000000000000000000000' });
    expect(missing.status).toBe(404);
    const spec = await post({ ...body, outDir: join(outRoot, 'x'), episodeSpec: '1-9' });
    expect(jsonOf<{ error: string }>(spec).error).toBe('bad-episode-spec');
  });

  it('a second job whose files would land on another job\'s is refused with 409 output-in-use', async () => {
    const body = { discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings(), noSubtitles: true, outDir: join(outRoot, 'a') };
    const first = jsonOf<Job>(await post(body));
    // Another episode list into the same folder, reached through a link: the same names, so refused.
    symlinkSync(join(outRoot, 'a'), join(outRoot, 'link'));
    const refused = await post({ ...body, episodeSpec: '1-5', outDir: join(outRoot, 'link') });
    expect(refused.status).toBe(409);
    const answer = jsonOf<{ error: string; message: string; suggestedOutDir: string }>(refused);
    expect(answer.error).toBe('output-in-use');
    expect(answer.message).toMatch(/disc-speech/);
    expect(answer.message).toMatch(/running|queued/);
    expect(answer.suggestedOutDir).toBe(join(outRoot, 'link-2'));
    expect(answer.message).toContain(answer.suggestedOutDir);
    // Names that differ only in case are the same file on a case-insensitive disk.
    expect((await post({ ...body, episodeSpec: '1-5', settings: settings({ namePattern: 'EP-{n}' }) })).status).toBe(409);
    // A pattern that never makes the same names for episodes 1 to 99 is fine.
    expect((await post({ ...body, episodeSpec: '1-5', settings: settings({ namePattern: 'part {n}' }) })).status).toBe(201);
    // Once the first job is removed, its folder is free.
    await fx.send(`/api/jobs/${first.id}/cancel`, { method: 'POST' });
    expect((await fx.send(`/api/jobs/${first.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await post({ ...body, episodeSpec: '1-5' })).status).toBe(201);
  });

  it('a re-encode of the same episodes into the same folder is queued with a warning', async () => {
    const body = { discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings(), noSubtitles: true, outDir: join(outRoot, 'a') };
    expect((await post(body)).status).toBe(201);
    const again = await post({ ...body, episodeSpec: '1-3,4-', settings: settings({ crf: 30 }) });
    expect(again.status).toBe(200);
    expect(jsonOf<Job & { warning?: string }>(again)).toMatchObject({ kind: 'encode', warning: 'replaces-files' });
    // The stored job carries no warning.
    expect(jsonOf<{ jobs: (Job & { warning?: string })[] }>(await fx.send('/api/jobs')).jobs.every((j) => j.warning === undefined)).toBe(true);
  });

  it("outputs serve only the job's own files: the episodes' MKVs and their finished web packages", async () => {
    const job = jsonOf<Job>(await post({ discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings({ web: true }), noSubtitles: true, outDir: join(outRoot, 'a') }));
    const call = await fake.next();
    mkdirSync(join(outRoot, 'a', 'web', 'ep-01'), { recursive: true });
    writeFileSync(join(outRoot, 'a', 'web', 'ep-01', 'episode.json'), '{"ok":true}');
    call.onEvent({ kind: 'packaged', episode: 1, message: '', path: join(outRoot, 'a', 'web', 'ep-01') });
    FakeEncoder.complete(call);
    await fake.next();
    // Episode 2 is running: its partial file and an earlier package of it are not the job's files yet.
    mkdirSync(join(outRoot, 'a', 'web', 'ep-02'), { recursive: true });
    writeFileSync(join(outRoot, 'a', 'web', 'ep-02', 'episode.json'), '{"old":true}');
    writeFileSync(join(outRoot, 'a', 'notes.txt'), 'not written by the job');
    writeFileSync(join(outRoot, 'secret.txt'), 'not yours');
    symlinkSync(join(outRoot, 'secret.txt'), join(outRoot, 'a', 'link.txt'));
    symlinkSync(join(outRoot, 'secret.txt'), join(outRoot, 'a', 'web', 'ep-01', 'link.json'));
    const ok = await fx.send(`/api/outputs/${job.id}/web/ep-01/episode.json`);
    expect(ok.status).toBe(200);
    expect(ok.body.toString()).toBe('{"ok":true}');
    expect((await fx.send(`/api/outputs/${job.id}/ep-01.mkv`)).status).toBe(200);
    for (const path of ['ep-02.mkv.partial', 'web/ep-02/episode.json', 'notes.txt', 'link.txt', 'web/ep-01/link.json', 'web', 'web/ep-01']) {
      expect([path, (await fx.send(`/api/outputs/${job.id}/${path}`)).status]).toEqual([path, 404]);
    }
    for (const path of [
      `/api/outputs/${job.id}/../secret.txt`,
      `/api/outputs/${job.id}/%2e%2e/secret.txt`,
      `/api/outputs/${job.id}/%2F${encodeURIComponent(outRoot.slice(1))}%2Fsecret.txt`,
      `/api/outputs/${job.id}//etc/hosts`,
    ]) {
      expect([path, (await rawGet(path)).status]).toEqual([path, 400]);
    }
    expect((await fx.send('/api/outputs/0123456789abcdef/web/ep-01/episode.json')).status).toBe(404);
  });

  it('refuses an output folder that is or holds a library root, the data folder or the home folder, naming which', async () => {
    const body = { discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings(), noSubtitles: true };
    const shelf = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-shelf-')));
    try {
      await appSettings(fx.dataDir).write({ roots: [join(shelf, 'library')] });
      mkdirSync(join(shelf, 'library'));
      const cases: [string, RegExp][] = [
        [join(shelf, 'library'), /library/],
        [shelf, /library/],
        [fx.dataDir, /data folder/],
        [dirname(fx.dataDir), /data folder/],
        [homedir(), /home folder/],
        [dirname(homedir()), /home folder/],
      ];
      for (const [dir, named] of cases) {
        const res = await post({ ...body, outDir: dir });
        expect([dir, res.status, jsonOf<{ error: string }>(res).error]).toEqual([dir, 400, 'output-not-allowed']);
        expect(jsonOf<{ message: string }>(res).message).toMatch(named);
      }
      // A folder inside the home folder is fine.
      expect((await post({ ...body, outDir: join(outRoot, 'fine') })).status).toBe(201);
    } finally {
      rmSync(shelf, { recursive: true, force: true });
    }
  });

  it('cancel, retry and delete answer through the routes, and the stream sends the jobs', async () => {
    const job = jsonOf<Job>(await post({ discKey: fx.discKey, playlistId: '00000', episodeSpec: '1-3,4-5', settings: settings(), noSubtitles: true, outDir: join(outRoot, 'a') }));
    await fake.next();
    expect((await fx.send(`/api/jobs/${job.id}`, { method: 'DELETE' })).status).toBe(409);
    const stream = await firstEvent('/api/jobs/events');
    expect(stream.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(stream.text).toMatch(/^event: jobs\ndata: /);
    const sent = JSON.parse(stream.text.split('\n')[1]!.slice('data: '.length)) as { jobs: Job[] };
    expect(sent.jobs.map((j) => j.id)).toEqual([job.id]);
    expect(jsonOf<Job>(await fx.send(`/api/jobs/${job.id}/cancel`, { method: 'POST' })).state).toBe('cancelled');
    expect(jsonOf<Job>(await fx.send(`/api/jobs/${job.id}/retry`, { method: 'POST' })).state).toMatch(/queued|running/);
    await fake.next();
    await fx.send(`/api/jobs/${job.id}/cancel`, { method: 'POST' });
    expect((await fx.send(`/api/jobs/${job.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(jsonOf<{ jobs: Job[] }>(await fx.send('/api/jobs')).jobs).toEqual([]);
    expect(existsSync(join(fx.dataDir, 'jobs', `${job.id}.log`))).toBe(false);
    expect((await fx.send('/api/jobs/0123456789abcdef/retry', { method: 'POST' })).status).toBe(404);
  });
});

/** A GET sent exactly as written (no client normalisation), with the token. */
function rawGet(path: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: fx.server.port, path, headers: { authorization: 'Bearer route-test-token' } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Opens the event stream and resolves with its headers and the first event's text, then closes it. */
function firstEvent(path: string): Promise<{ headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: fx.server.port, path, headers: { authorization: 'Bearer route-test-token' } }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => {
        text += c.toString('utf8');
        const end = text.indexOf('\n\n');
        if (end >= 0) {
          resolve({ headers: res.headers, text: text.slice(0, end) });
          req.destroy();
        }
      });
    });
    req.on('error', (e) => (e.message.includes('socket hang up') ? undefined : reject(e)));
    req.end();
  });
}

describe.skipIf(!haveTools)('the job runner with the real tools', () => {
  it('encodes disc1 through a queued job', async () => {
    const tools = toolPaths()!;
    const real = await startRouteFixture({}, tools);
    try {
      const session = await sessionsOf(real.app).create({ discDir: fixturePath('fixtures/disc1'), playlistId: '00000', episodeSpec: '1-2,3-4' });
      const runner = startJobRunner(real.app);
      await runner.ready;
      const out = join(outRoot, 'real');
      const job = await runner.add({ kind: 'encode', discKey: session.discKey, playlistId: '00000', episodeSpec: '1-2,3-4', settings: settings({ crf: 40, preset: 8 }), outDir: out, noSubtitles: true });
      const deadline = Date.now() + 540_000;
      while (!['done', 'failed'].includes(runner.get(job.id)!.state) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      const done = runner.get(job.id)!;
      expect(done.error).toBeUndefined();
      expect(done.state).toBe('done');
      expect(done.episodes.map((e) => [e.state, e.framesDone, e.frames])).toEqual([['done', 96, 96], ['done', 96, 96]]);
      expect(readdirSync(out).sort()).toEqual(['ep-01.mkv', 'ep-02.mkv']);
      await runner.shutdown();
    } finally {
      await real.stop();
    }
  }, 600_000);
});

describe('GET /api/jobs/defaults', () => {
  it('answers <data>/output/<disc label>-<8 hex of the key>/<playlist>', async () => {
    const reply = await fx.send(`/api/jobs/defaults?disc=${encodeURIComponent(fx.discKey)}&playlist=00000`);
    expect(reply.status).toBe(200);
    const hex = fx.discKey.slice(2, 10).toLowerCase();
    expect(hex).toMatch(/^[0-9a-f]{8}$/);
    expect(jsonOf<{ outDir: string }>(reply).outDir).toBe(join(fx.dataDir, 'output', `disc-speech-${hex}`, '00000'));
  });

  it('differs for two discs whose folders have the same name', async () => {
    const shelf = mkdtempSync(join(tmpdir(), 'jobs-shelf-'));
    try {
      const folders: string[] = [];
      for (const [show, disc] of [['Starfall Wanderer', 'disc1'], ['Lantern Harbor', 'disc-speech']] as const) {
        const dir = join(shelf, show, 'Disc 1');
        cpSync(fixturePath(`fixtures/${disc}`), dir, { recursive: true });
        const session = await sessionsOf(fx.app).create({ discDir: dir, playlistId: '00000', episodeSpec: '1-' });
        const reply = await fx.send(`/api/jobs/defaults?disc=${encodeURIComponent(session.discKey)}&playlist=00000`);
        folders.push(jsonOf<{ outDir: string }>(reply).outDir);
      }
      expect(folders[0]).not.toBe(folders[1]);
      for (const f of folders) expect(f).toMatch(/[/\\]output[/\\]Disc 1-[0-9a-f]{8}[/\\]00000$/);
    } finally {
      rmSync(shelf, { recursive: true, force: true });
    }
  });

  it('refuses an unknown disc and a bad playlist', async () => {
    expect((await fx.send(`/api/jobs/defaults?disc=${encodeURIComponent('f.' + '0'.repeat(32))}&playlist=00000`)).status).toBe(404);
    expect((await fx.send(`/api/jobs/defaults?disc=${encodeURIComponent(fx.discKey)}&playlist=..%2Fx`)).status).toBe(400);
    expect((await fx.send('/api/jobs/defaults')).status).toBe(400);
  });

  it('makes a disc label one safe path segment', () => {
    expect(safePathSegment('A/B\\C:D')).toBe('A_B_C_D');
    expect(safePathSegment('..')).toBe('disc');
    expect(safePathSegment('  .hidden. ')).toBe('hidden');
    expect(safePathSegment('')).toBe('disc');
    expect(safePathSegment('x'.repeat(300)).length).toBe(100);
  });
});

describe('a job for only some of the episodes', () => {
  const THREE = '1-2,3-4,5';

  it('keeps the saved record of the whole list, encodes only the wanted episodes and shows the rest as skipped', async () => {
    await new RecordStore(fx.dataDir).write(record(THREE, 3, '2026-11-08T10:00:00.000Z'));
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input({ episodeSpec: THREE, noSubtitles: false, only: [3, 2] }));
    expect(job.only).toEqual([2, 3]);
    expect(job.episodes.map((e) => [e.index, e.state, e.skipped])).toEqual([[1, 'done', true], [2, 'queued', undefined], [3, 'queued', undefined]]);
    expect(job.cli).toMatch(/--episodes 1-2,3-4,5 .*--only 2,3$/);
    const first = await fake.next();
    // the episode keeps its number in the whole list, and the record is the whole list's
    expect([first.episode, first.options.episodes, first.options.onlyEpisodes]).toEqual([2, THREE, [2]]);
    expect(first.options.record?.episodeSpec).toBe(THREE);
    expect(first.options.record?.episodes.map((e) => e.index)).toEqual([1, 2, 3]);
    FakeEncoder.complete(first);
    const second = await fake.next();
    expect(second.episode).toBe(3);
    FakeEncoder.complete(second);
    await until(() => runner.get(job.id)!.state === 'done', 'job done');
    expect(fake.calls.map((c) => c.episode)).toEqual([2, 3]);
    const stored = JSON.parse(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')) as { jobs: Job[] };
    expect(stored.jobs[0]!.only).toEqual([2, 3]);
    expect(stored.jobs[0]!.episodes[0]).toMatchObject({ index: 1, state: 'done', skipped: true });
  });

  it('survives a restart and is not encoded again by a retry', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input({ only: [2] }));
    const call = await fake.next();
    call.reject(new Error('encoder crashed'));
    await until(() => runner.get(job.id)!.state === 'failed', 'failed');
    expect(JSON.parse(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')).jobs[0].only).toEqual([2]);
    await runner.retry(job.id);
    const again = await fake.next();
    expect(again.episode).toBe(2);
    expect(runner.get(job.id)!.episodes[0]).toMatchObject({ state: 'done', skipped: true });
  });

  it('refuses an empty list, a repeated number, one outside the list, and a non-list with 400 bad-request', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    for (const only of [[], [1, 1], [0], [4], [1.5], ['1'], 2]) {
      const err = (await runner.add(input({ episodeSpec: THREE, only })).catch((e: unknown) => e)) as JobError;
      expect([JSON.stringify(only), err.status, err.code]).toEqual([JSON.stringify(only), 400, 'bad-request']);
    }
    expect(runner.list()).toEqual([]);
    const refused = await post({ discKey: fx.discKey, playlistId: '00000', episodeSpec: THREE, only: [9], settings: settings(), outDir: join(outRoot, 'x'), noSubtitles: true });
    expect(refused.status).toBe(400);
  });

  it('all episodes listed is the same as no list', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input({ episodeSpec: THREE, only: [1, 2, 3] }));
    expect(job.only).toBeUndefined();
    expect(job.episodes.every((e) => e.skipped === undefined)).toBe(true);
  });

  it('episodes it skips do not count toward output-in-use', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const a = await runner.add(input({ episodeSpec: THREE, only: [1] }));
    // another episode of the same list into the same folder makes other file names
    const b = await runner.add(input({ episodeSpec: THREE, only: [2, 3] }));
    expect(b.warning).toBeUndefined();
    // the same episode again is a re-encode
    const c = await runner.add(input({ episodeSpec: THREE, only: [1] }));
    expect(c.warning).toBe('replaces-files');
    // another disc's episodes with the same names are refused
    await expect(runner.add(input({ episodeSpec: '1-2,3-5', only: [1] }))).rejects.toMatchObject({ code: 'output-in-use' });
    expect(a.id).not.toBe(b.id);
  });
});

describe('remux jobs', () => {
  const HD = fixturePath('../fixtures/synthetic/disc-remux-hd');
  const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
  const RELEASE = 'Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp';
  const SHOW = { source: 'anilist', anilistId: 4242 } as const;
  const remux = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'remux', tail: TAIL, pgs: true, ...over });

  /** A session on disc-remux-hd's `playlistId`, its groups numbered or labelled by `info`; resolves to the disc's key. */
  async function hdDisc(playlistId: string, episodeSpec: string, info: { titles?: Record<string, unknown>; extras?: Record<string, string> }): Promise<string> {
    const session = await fx.server.sessions.create({ discDir: HD, playlistId, episodeSpec });
    await new EpisodeInfoStore(fx.dataDir).save(session.discKey, playlistId, { chapterNames: {}, titles: (info.titles ?? {}) as EpisodeInfo['titles'], ...(info.extras ? { extras: info.extras } : {}) });
    return session.discKey;
  }

  /** A remux job's input for disc-remux-hd's playlist 00000, episodes 1-2 (chapters 1 and 2) numbered as episode 1. */
  async function hdInput(over: Partial<Parameters<JobRunner['add']>[0]> = {}): Promise<Parameters<JobRunner['add']>[0]> {
    const discKey = await hdDisc('00000', '1-2', { titles: { '1': { title: SHOW, episode: 1, name: null } } });
    return { kind: 'encode', discKey, playlistId: '00000', episodeSpec: '1-2', settings: remux(), outDir: join(outRoot, 'r'), release: 'Lantern.Road.S01', ...over };
  }

  beforeEach(() => {
    Object.assign(fx.app, { remuxTools: DUMMY_REMUX_TOOLS });
  });

  it('queues a remux job and runs it with remux options', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(await hdInput());
    expect(job.settings).toEqual({ kind: 'remux', tail: TAIL, pgs: true, second: true, destination: 'folder' });
    expect(job.remux).toEqual({ base: 'Lantern.Road.S01', tail: TAIL });
    expect(job.cli).toBe(`seikou-encode encode ${realpathSync(HD)} --playlist 00000 --episodes 1-2 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out ${join(outRoot, 'r')}`);
    const call = await fake.next();
    expect(call.options.remux).toEqual({ base: 'Lantern.Road.S01', tail: TAIL, extras: {} });
    expect(call.options.tools).toBe(DUMMY_REMUX_TOOLS);
    expect(call.options).toMatchObject({ outDir: join(outRoot, 'r'), noPgs: false, onlyEpisodes: [1] });
    expect('crf' in call.options).toBe(false);
    expect(call.options.webDir).toBeUndefined();
  });

  it('refuses a remux job without a release', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await expect(runner.add(await hdInput({ release: undefined }))).rejects.toMatchObject({ status: 400, code: 'bad-release', extra: { field: 'release' } });
    await expect(runner.add(await hdInput({ release: 'Lantern/Road' }))).rejects.toMatchObject({ status: 400, code: 'bad-release', extra: { field: 'release' } });
    expect(runner.list()).toEqual([]);
  });

  it('refuses a remux job to the NAS of an app not paired', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await expect(runner.add(await hdInput({ settings: remux({ destination: 'nas' }) }))).rejects.toMatchObject({ status: 409, code: 'nas-remux-off' });
    await expect(runner.add(await hdInput({ settings: remux({ destination: 'cloud' }) }))).rejects.toMatchObject({ status: 400, code: 'bad-setting', extra: { field: 'destination' } });
  });

  it("refuses a remux job the disc can't give", async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const session = await fx.server.sessions.create({ discDir: fixturePath('../fixtures/synthetic/disc-mpeg2'), playlistId: '00000', episodeSpec: '1-' });
    const refused = runner.add({ kind: 'encode', discKey: session.discKey, playlistId: '00000', episodeSpec: '1-', settings: remux(), outDir: join(outRoot, 'm'), release: 'Lantern.Road.S01' });
    await expect(refused).rejects.toMatchObject({ status: 400, code: 'remux-unsupported' });
    expect(runner.list()).toEqual([]);
  });

  it('a second remux job into the same release folder is accepted when its files differ', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await runner.add(await hdInput());
    const extrasKey = await hdDisc('00001', '1-2', { extras: { '1': 'NCOP1' } });
    const extras = await runner.add({ kind: 'encode', discKey: extrasKey, playlistId: '00001', episodeSpec: '1-2', settings: remux(), outDir: join(outRoot, 'r'), release: 'Lantern.Road.S01' });
    expect(extras.state).toBe('queued');
    // the two write into one release folder, the extra under its Extras folder
    const named = (playlistId: string) =>
      previewRemux({ discDir: realpathSync(HD), playlistId, episodes: '1-2', outDir: join(outRoot, 'r'), base: 'Lantern.Road.S01', tail: TAIL, dataDir: fx.dataDir, headsOnly: false });
    const [episodes, extra] = [await named('00000'), await named('00001')];
    expect(episodes.folder).toBe(join(outRoot, 'r', RELEASE));
    expect(extra.folder).toBe(episodes.folder);
    expect(episodes.files.map((f) => f.path)).toEqual([join(episodes.folder!, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv')]);
    expect(extra.files.map((f) => f.path)).toEqual([join(episodes.folder!, 'Extras', 'Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv')]);
  });

  it("compares a running episode's file at the path its run named", async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const first = await runner.add(await hdInput());
    const call = await fake.next();
    // the run named its file as a Lantern.Road.S03 release would be named
    const s03 = RELEASE.replace('S01', 'S03');
    const path = join(outRoot, 'r', s03, 'Lantern.Road.S03E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv');
    call.onEvent({ kind: 'episode-start', episode: 1, message: 'Remuxing episode 1', path });
    await expect(runner.add(await hdInput({ release: 'Lantern.Road.S03' }))).rejects.toMatchObject({ status: 409, code: 'output-in-use', extra: { jobId: first.id } });
  });

  it('a remux job survives a restart', async () => {
    const before = startJobRunner(fx.app, deps());
    await before.ready;
    const job = await before.add(await hdInput());
    await before.cancel(job.id);
    await before.shutdown();
    const after = new JobRunner(fx.app, deps());
    await after.start();
    const loaded = after.get(job.id)!;
    expect(loaded.settings).toEqual({ kind: 'remux', tail: TAIL, pgs: true, second: true, destination: 'folder' });
    expect(loaded.remux).toEqual({ base: 'Lantern.Road.S01', tail: TAIL });
    expect(loaded.cli).toBe(job.cli);
    await after.shutdown();
  });

  it("saves a remux episode's path at its start, so a start after a hard kill removes its partial file", async () => {
    const before = startJobRunner(fx.app, deps());
    await before.ready;
    const job = await before.add(await hdInput());
    const call = await fake.next();
    const path = join(outRoot, 'r', RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv');
    call.onEvent({ kind: 'episode-start', episode: 1, message: 'Remuxing episode 1', path });
    const stored = JSON.parse(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')) as { jobs: Job[] };
    expect(stored.jobs[0]!.episodes[0]!.path).toBe(path);
    // The process dies here: jobs.json says running, the partial file stays.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.partial`, 'partial');
    writeFileSync(join(fx.dataDir, 'jobs.lock'), `${spawnSync(process.execPath, ['-e', '']).pid}\n`);
    const after = new JobRunner(fx.app, deps());
    await after.start();
    expect(after.get(job.id)!.state).toBe('interrupted');
    expect(existsSync(`${path}.partial`)).toBe(false);
    await after.shutdown();
  });

  it('refuses a second remux job that would write the same file', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const first = await runner.add(await hdInput());
    await expect(runner.add(await hdInput())).rejects.toMatchObject({ status: 409, code: 'output-in-use', extra: { jobId: first.id } });
    // another release base writes other files
    expect((await runner.add(await hdInput({ release: 'Lantern.Road.S02' }))).state).toBe('queued');
  });

  it("logs another remux job's unexpected naming failure and compares the paths it recorded", async () => {
    const logged: string[] = [];
    const runner = startJobRunner(fx.app, deps({ log: (m) => logged.push(m) }));
    await runner.ready;
    const first = await runner.add(await hdInput());
    // the first job's episode info turns unreadable: not a refusal its run would make, and no missing disc
    writeFileSync(join(fx.dataDir, 'chapters', first.disc.key, '00000.json'), '{ not json');
    const extrasKey = await hdDisc('00001', '1-2', { extras: { '1': 'NCOP1' } });
    const extras = await runner.add({ kind: 'encode', discKey: extrasKey, playlistId: '00001', episodeSpec: '1-2', settings: remux(), outDir: join(outRoot, 'r'), release: 'Lantern.Road.S01' });
    expect(extras.state).toBe('queued');
    expect(logged.join('\n')).toMatch(new RegExp(`The files of remux job ${first.id} could not be named`));
  });

  it('queues a remux whose file is there already, with a warning', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const path = join(outRoot, 'r', RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'an earlier remux');
    const job = await runner.add(await hdInput());
    expect(job.warning).toBe('replaces-files');
    // a remux into a fresh folder says nothing
    expect((await runner.add(await hdInput({ release: 'Lantern.Road.S02' }))).warning).toBeUndefined();
  });

  it('remembers the release base for the show', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(await hdInput());
    expect(await releasesOf(fx.app).baseFor('anilist:4242')).toBe('Lantern.Road.S01');
    // and for the disc, which its extras playlist finds
    expect(await releasesOf(fx.app).baseFor(`disc:${job.disc.key}`)).toBe('Lantern.Road.S01');
  });

  it('loads a stored job with no remux part', async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(input());
    await runner.cancel(job.id);
    await runner.shutdown();
    // a job written before remuxes: settings with no kind
    const stored = JSON.parse(readFileSync(join(fx.dataDir, 'jobs.json'), 'utf8')) as { jobs: Record<string, unknown>[] };
    const { kind: _, ...old } = stored.jobs[0]!.settings as Record<string, unknown>;
    stored.jobs[0]!.settings = old;
    writeFileSync(join(fx.dataDir, 'jobs.json'), JSON.stringify(stored));
    const again = new JobRunner(fx.app, deps());
    await again.start();
    const loaded = again.get(job.id)!;
    expect(loaded.settings.kind).toBe('encode');
    expect(loaded.remux).toBeUndefined();
    await again.shutdown();
  });

  it("stores the remux file path from the run's events", async () => {
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(await hdInput());
    const call = await fake.next();
    const path = join(outRoot, 'r', RELEASE, `Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv`);
    call.onEvent({ kind: 'episode-start', episode: 1, message: 'Remuxing episode 1', path });
    expect(runner.get(job.id)!.episodes[0]!.path).toBe(path);
    call.onEvent({ kind: 'episode-done', episode: 1, message: '', path });
    call.resolve([path]);
    await until(() => runner.get(job.id)!.state === 'done', 'remux done');
    expect(runner.get(job.id)!.episodes[0]).toMatchObject({ state: 'done', path });
  });

  it('fails a remux job when vspipe or flac is missing', async () => {
    Object.assign(fx.app, { remuxTools: null });
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(await hdInput());
    await until(() => runner.get(job.id)!.state === 'failed', 'remux failed');
    expect(runner.get(job.id)!.error).toMatch(/^A remux needs vspipe and flac/);
    expect(fake.calls).toEqual([]);
  });

  it('the route passes the release through', async () => {
    await startJobRunner(fx.app, deps()).ready;
    const res = await post(await hdInput());
    expect(res.status).toBe(201);
    expect(jsonOf<Job>(res).remux).toEqual({ base: 'Lantern.Road.S01', tail: TAIL });
  });

  it('the command line is the remux command, quoted to paste', () => {
    expect(
      jobCli({ discDir: '/d', nasKey: 'k1', playlistId: '00001', episodeSpec: '1-2,3-4', outDir: '/o', noSubtitles: true, settings: { kind: 'remux', tail: TAIL, pgs: false, second: true, destination: 'folder' }, only: [2], release: 'Lantern.Road.S01' }),
    ).toBe(`seikou-encode encode nas:k1 --playlist 00001 --episodes 1-2,3-4 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out /o --only 2 --no-pgs`);
  });
});

describe('remux jobs with a second disc', () => {
  const JP = fixturePath('../fixtures/synthetic/disc-pair-jp');
  const US = fixturePath('../fixtures/synthetic/disc-pair-us');
  const CUT = fixturePath('../fixtures/synthetic/disc-pair-us-cut');
  const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
  const title = (episode: number) => ({ title: { source: 'anilist', anilistId: 990_126 }, episode, name: null }) as const;
  const remux = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'remux', tail: TAIL, pgs: true, ...over });

  /** A session on `dir`'s playlist 00000, labelled `label`, its two episodes titled as `titled` says; resolves to its key. */
  async function disc(dir: string, label: string, titled: Record<string, ReturnType<typeof title>> = { '1': title(1), '3': title(2) }): Promise<string> {
    const session = await fx.server.sessions.create({ discDir: dir, playlistId: '00000', episodeSpec: '1-2,3-4' });
    await new EpisodeInfoStore(fx.dataDir).save(session.discKey, '00000', { chapterNames: {}, titles: titled as EpisodeInfo['titles'], groups: '1-2,3-4' });
    await new DiscLabelStore(fx.dataDir).save(session.discKey, label);
    return session.discKey;
  }

  const pairInput = (discKey: string, over: Partial<Parameters<JobRunner['add']>[0]> = {}): Parameters<JobRunner['add']>[0] => ({
    kind: 'encode',
    discKey,
    playlistId: '00000',
    episodeSpec: '1-2,3-4',
    settings: remux(),
    outDir: join(outRoot, 'r'),
    release: 'Lantern.Road.S01',
    ...over,
  });

  beforeEach(() => {
    Object.assign(fx.app, { remuxTools: DUMMY_REMUX_TOOLS });
  });

  it('pairs each episode with the US disc when it is queued, prints it on the command line and runs with it', async () => {
    const jpKey = await disc(JP, 'JPBD');
    const usKey = await disc(US, 'USBD');
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(pairInput(jpKey));
    const second = {
      '1': { discKey: usKey, playlistId: '00000', episodeSpec: '1-2', label: 'USBD' },
      '2': { discKey: usKey, playlistId: '00000', episodeSpec: '3-4', label: 'USBD' },
    };
    expect(job.remux).toEqual({ base: 'Lantern.Road.S01', tail: TAIL, second });
    expect(job.cli).toBe(
      `seikou-encode encode ${realpathSync(JP)} --playlist 00000 --episodes 1-2,3-4 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out ${join(outRoot, 'r')} --second ${realpathSync(US)} --second-playlist 00000`,
    );
    const call = await fake.next();
    const given = (call.options as RemuxJobRunOptions).second;
    expect(given?.fixed).toEqual(second);
    expect(await given?.folderOf?.(usKey)).toBe(realpathSync(US));
    // the line-up is kept with its episode
    call.onEvent({ kind: 'second-lined-up', episode: 1, message: 'Episode 1: lined up', offsetMs: 3003, trimmedStartMs: 3003, leadMs: 0 });
    expect(runner.get(job.id)!.episodes[0]!.lineUp).toEqual({ offsetMs: 3003, trimmedStartMs: 3003, leadMs: 0 });
    expect((await runner.logTail(job.id, 50)).join('\n')).toContain('Episode 1: lined up');
  });

  it("pairs nothing when the profile doesn't add a second release's tracks", async () => {
    const jpKey = await disc(JP, 'JPBD');
    await disc(US, 'USBD');
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const job = await runner.add(pairInput(jpKey, { settings: remux({ second: false }) }));
    expect(job.remux).toEqual({ base: 'Lantern.Road.S01', tail: TAIL });
    expect(job.cli).toMatch(/ --no-second$/);
    const call = await fake.next();
    expect((call.options as RemuxJobRunOptions).second).toBeNull();
  });

  it('refuses a job some of whose episodes have a second disc and some not, naming those without', async () => {
    const jpKey = await disc(JP, 'JPBD');
    await disc(US, 'USBD', { '1': title(1) });
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await expect(runner.add(pairInput(jpKey))).rejects.toMatchObject({ status: 409, code: 'second-mixed', extra: { episodes: [2] } });
    // the route says it the same way
    const res = await post(pairInput(jpKey));
    expect([res.status, jsonOf(res)]).toMatchObject([409, { error: 'second-mixed', episodes: [2] }]);
    expect(runner.list()).toEqual([]);
  });

  it('asks which disc when an episode is on two, and prints one command per disc', async () => {
    const jpKey = await disc(JP, 'JPBD');
    const usKey = await disc(US, 'USBD');
    const cutKey = await disc(CUT, 'USBD2');
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    await expect(runner.add(pairInput(jpKey))).rejects.toMatchObject({ status: 400, code: 'second-choice', extra: { field: 'second' } });
    await expect(runner.add(pairInput(jpKey, { second: { '1': { discKey: jpKey, playlistId: '00000' }, '2': null } }))).rejects.toMatchObject({ status: 400, code: 'second-choice' });
    const job = await runner.add(pairInput(jpKey, { second: { '1': { discKey: usKey, playlistId: '00000' }, '2': { discKey: cutKey, playlistId: '00000' } } }));
    expect(job.remux?.second).toEqual({
      '1': { discKey: usKey, playlistId: '00000', episodeSpec: '1-2', label: 'USBD' },
      '2': { discKey: cutKey, playlistId: '00000', episodeSpec: '3-4', label: 'USBD2' },
    });
    const head = `seikou-encode encode ${realpathSync(JP)} --playlist 00000 --episodes 1-2,3-4 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out ${join(outRoot, 'r')}`;
    expect(job.cli.split('\n')).toEqual([
      `${head} --only 1 --second ${realpathSync(US)} --second-playlist 00000`,
      `${head} --only 2 --second ${realpathSync(CUT)} --second-playlist 00000`,
    ]);
  });

  it('keeps the disc picked for an episode on two with the first disc, offers it next time, and drops a stale one', async () => {
    const jpKey = await disc(JP, 'JPBD');
    const usKey = await disc(US, 'USBD');
    const cutKey = await disc(CUT, 'USBD2');
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    const offered = async () =>
      (await sourcesAnswer(fx.app, await remuxSourcesOf(fx.app, { discDir: JP, playlistId: '00000', episodeSpec: '1-2,3-4', enabled: true }))).map((e) => [e.episode, e.chosen === null ? null : e.candidates[e.chosen]!.discKey]);
    expect(await offered()).toEqual([[1, null], [2, null]]);
    await runner.add(pairInput(jpKey, { second: { '1': { discKey: cutKey, playlistId: '00000' }, '2': { discKey: usKey, playlistId: '00000' } } }));
    const infos = new EpisodeInfoStore(fx.dataDir);
    expect((await infos.read(jpKey, '00000'))?.secondChoices).toEqual({ '1': { discKey: cutKey, playlistId: '00000' }, '3': { discKey: usKey, playlistId: '00000' } });
    expect(await offered()).toEqual([[1, cutKey], [2, usKey]]);
    // the Episodes page's saves keep it
    const saved = (await infos.read(jpKey, '00000'))!;
    const put = await fx.send(`/api/discs/${encodeURIComponent(jpKey)}/playlists/00000/info`, { method: 'PUT', body: JSON.stringify({ chapterNames: { '1': 'Opening' }, titles: saved.titles }) });
    expect(put.status).toBe(200);
    expect((await infos.read(jpKey, '00000'))?.secondChoices?.['1']).toEqual({ discKey: cutKey, playlistId: '00000' });
    // a pick that is no longer a candidate (a disc gone from the data folder, say) is not offered
    const { savedAt: _at, ...rest } = saved;
    await infos.save(jpKey, '00000', { ...rest, secondChoices: { '1': { discKey: `f.${'9'.repeat(32)}`, playlistId: '00000' }, '3': { discKey: usKey, playlistId: '00000' } } });
    expect(await offered()).toEqual([[1, null], [2, usKey]]);
    // an episode queued with none drops its pick
    await runner.add(pairInput(jpKey, { second: { '1': null, '2': null }, outDir: join(outRoot, 'r2') }));
    expect((await infos.read(jpKey, '00000'))?.secondChoices).toBeUndefined();
  });

  it("fails an episode whose second disc can't be opened when it runs, and never remuxes it without the dub", async () => {
    const jpKey = await disc(JP, 'JPBD');
    const copy = join(mkdtempSync(join(tmpdir(), 'jobs-us-')), 'disc-pair-us');
    cpSync(US, copy, { recursive: true });
    await disc(copy, 'USBD');
    const runner = startJobRunner(fx.app, deps());
    await runner.ready;
    // an encode runs first, so the remux waits in the queue while its US disc goes away
    const first = await runner.add(input());
    const job = await runner.add(pairInput(jpKey));
    rmSync(copy, { recursive: true, force: true });
    FakeEncoder.complete(await fake.next());
    FakeEncoder.complete(await fake.next());
    await until(() => runner.get(first.id)!.state === 'done', 'the encode done');
    await until(() => runner.get(job.id)!.state === 'failed', 'the remux failed');
    const failed = runner.get(job.id)!;
    expect(failed.episodes[0]).toMatchObject({ state: 'failed', error: `The USBD disc can't be opened. Put it back, or turn off "Add a second release's tracks" in the profile.` });
    expect(failed.error).toMatch(/^The USBD disc can't be opened/);
    expect(fake.calls.map((c) => c.options.discDir)).not.toContain(failed.disc.dir);
    expect(fake.calls).toHaveLength(2);
  });

  it('keeps the pairing through a restart', async () => {
    const jpKey = await disc(JP, 'JPBD');
    await disc(US, 'USBD');
    const before = startJobRunner(fx.app, deps());
    await before.ready;
    const job = await before.add(pairInput(jpKey));
    await before.cancel(job.id);
    await before.shutdown();
    const after = new JobRunner(fx.app, deps());
    await after.start();
    expect(after.get(job.id)!.remux).toEqual(job.remux);
    await after.shutdown();
  });

  it('the command line of a paired job names the second disc, a NAS one by its key', () => {
    const settings = { kind: 'remux', tail: TAIL, pgs: true, second: true, destination: 'folder' } as const;
    const base = { discDir: '/jp', playlistId: '00000', episodeSpec: '1-2,3-4,5-6', outDir: '/o', noSubtitles: false, settings, release: 'Lantern.Road.S01' };
    expect(jobCli({ ...base, second: [{ disc: 'nas:k2', playlistId: '00001', episodes: [1, 2] }] })).toBe(
      `seikou-encode encode /jp --playlist 00000 --episodes 1-2,3-4,5-6 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out /o --second nas:k2 --second-playlist 00001`,
    );
    // two discs: one command per disc, an episode without one (an extra) going with the first
    expect(jobCli({ ...base, second: [{ disc: '/us2', playlistId: '00000', episodes: [2] }, { disc: '/us1', playlistId: '00000', episodes: [1] }] }).split('\n')).toEqual([
      `seikou-encode encode /jp --playlist 00000 --episodes 1-2,3-4,5-6 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out /o --only 1,3 --second /us1 --second-playlist 00000`,
      `seikou-encode encode /jp --playlist 00000 --episodes 1-2,3-4,5-6 --remux --release Lantern.Road.S01 --tail '${TAIL}' --out /o --only 2 --second /us2 --second-playlist 00000`,
    ]);
    expect(jobCli({ ...base, settings: { ...settings, second: false } })).toMatch(/ --no-second$/);
  });
});
