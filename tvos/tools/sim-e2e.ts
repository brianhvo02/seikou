// SPDX-License-Identifier: LGPL-3.0-or-later
// Runs the app in the tvOS simulator from pairing to a disc that goes on where it stopped, on the made-up NAS of
// standin.ts: builds everything, removes the app from the simulator with what it kept, then has the remote's keys
// pressed (app/RemoteTests/EndToEndRemoteTests.swift). The first run types a pairing code and plays; the second starts
// the app again and resumes. After each it checks the screens the app logged and the places the NAS holds. Then the
// remote's other tests that need a NAS run (NAS_TESTS), the player's controls on films among them. It needs
// Xcode with the simulator SIMULATOR, xcodegen and ffmpeg, and the stand-in's ports (4191, 4192, UDP 47990) free.
//
//   npx tsx tvos/tools/sim-e2e.ts [folder for the screenshots and logs]
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatTime } from '../../src/ui/format';
import { NasClient } from '../../src/ui/nas/nas-client';
import type { NasPairing } from '../../src/ui/nas/nas-store';
import { RENDEZVOUS_URL } from '../../tests/e2e/nas-server';
import { newCode, STANDIN_BASE, startStandin, type Standin } from './standin';

const SIMULATOR = 'Apple TV 4K (4th generation) (at 1080p)';
const BUNDLE = 'dev.seikou.tv';
const root = fileURLToPath(new URL('../..', import.meta.url));
const app = join(root, 'tvos/app');
const out = process.argv[2] === undefined ? mkdtempSync(join(tmpdir(), 'seikou-tv-e2e-')) : resolve(process.argv[2]);

const say = (line: string): void => console.log(line);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
  say(`  ok: ${what}`);
}

/** The command `run` waits for, for a stop to end it. */
let running: ChildProcess | undefined;

/** Runs a command with its output in `<out>/<log>`; its environment may hold a pairing code, which is never printed. */
async function run(what: string, log: string, command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = root): Promise<void> {
  say(what);
  const file = openSync(join(out, log), 'w');
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', file, file] });
  running = child;
  const status = await new Promise<number | null>((done) => {
    child.on('exit', done);
    child.on('error', () => done(null));
  });
  running = undefined;
  closeSync(file);
  if (status === 0) return;
  const errors = readFileSync(join(out, log), 'utf8').split('\n').filter((line) => /\berror: /.test(line) && !line.includes('XPC error'));
  throw new Error([`${what}: failed, see ${join(out, log)}`, ...errors.slice(0, 5)].join('\n'));
}

const simctl = (...args: string[]): string => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The simulator's id, and whether it already ran. */
function simulator(): { readonly id: string; readonly booted: boolean } {
  const { devices } = JSON.parse(simctl('list', 'devices', 'available', '--json')) as { devices: Record<string, { name: string; udid: string; state: string }[]> };
  const found = Object.entries(devices).filter(([runtime]) => runtime.includes('tvOS')).flatMap(([, list]) => list).find((d) => d.name === SIMULATOR);
  if (!found) throw new Error(`there is no simulator "${SIMULATOR}": add it in Xcode`);
  return { id: found.udid, booted: found.state === 'Booted' };
}

/**
 * The app's own lines during a run of tests, in order, from the run's results. A line that shows a token, or one of
 * the app's own that shows the code, fails the run: the test's runtime writes what the code's field holds in there too,
 * in lines that start with the date or a space.
 */
function ownLines(results: string, code: string): string[] {
  const folder = join(out, 'diagnostics');
  rmSync(folder, { recursive: true, force: true });
  execFileSync('xcrun', ['xcresulttool', 'export', 'diagnostics', '--path', results, '--output-path', folder], { stdio: 'ignore' });
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith(`StandardOutputAndStandardError-${BUNDLE}.txt`));
  if (files.length === 0) throw new Error("the test's results hold no log of the app");
  const log = files.map((name) => readFileSync(join(folder, name), 'utf8')).join('\n');
  // the runtime's line may come before the end of the app's, and then stands behind it
  const own = log.split('\n').filter((line) => !/^(\s|\d{4}-\d\d-\d\d )/.test(line)).map((line) => line.replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\..*$/, ''));
  // a token is two runs of base64url, the second a SHA-256 (server/src/auth.ts)
  check(!/[\w-]{16,}\.[\w-]{43}(?![\w-])|[?&]t=(?!<)|bearer (?!<)/i.test(log), "the app's log shows no token");
  check(!own.some((line) => line.replaceAll('-', '').includes(code.replaceAll('-', ''))), "the app's own lines show no code");
  return own;
}

/** The screens the app logged during a run of tests, in order. */
const screensOf = (results: string, code: string): string[] => ownLines(results, code).flatMap((line) => /^screen (\w+)$/.exec(line)?.[1] ?? []);

/** A second device of the person the app is paired as, to ask the NAS what it holds. */
async function checker(): Promise<NasClient> {
  let kept: NasPairing | null = null;
  const nas = new NasClient({
    fetch: (...args) => fetch(...args),
    subtle: crypto.subtle,
    store: {
      get: () => Promise.resolve(kept),
      put: async (pairing) => void (kept = pairing),
      clear: async () => void (kept = null),
    },
    now: Date.now,
    rendezvousUrl: undefined,
  });
  await nas.pair(newCode(), 'End-to-end check', { nas: STANDIN_BASE });
  return nas;
}

/** The one place the NAS holds for the title's disc `label`, in seconds. */
async function placeOn(nas: NasClient, label: string): Promise<number> {
  const title = (await nas.titles()).find((t) => t.names.english === TITLE);
  if (!title) throw new Error(`the NAS does not list ${TITLE}`);
  const discs = (await nas.title(title.id)).seasons.flatMap((s) => s.discs).filter((d) => d.label === label).flatMap((d) => d.copies.map((c) => c.discId));
  const progress = (await nas.titleProgress(title.id)) ?? {};
  const places = discs.flatMap((id) => Object.values(progress[id] ?? {}));
  if (places.length !== 1) throw new Error(`the NAS holds ${places.length} places for ${label}, not one`);
  return places[0]!.timeUs / 1e6;
}

/** Runs tests of the scheme SeikouRemoteTests, each as `Class` or `Class/test`, and gives the path of their results, named `name`. */
async function remote(id: string, name: string, tests: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  const results = join(out, `${name}.xcresult`);
  rmSync(results, { recursive: true, force: true });
  await run(`pressing the remote's keys: ${name}`, `${name}.log`, 'xcodebuild', [
    'test-without-building', '-project', 'Seikou.xcodeproj', '-scheme', 'SeikouRemoteTests', '-destination', `platform=tvOS Simulator,id=${id}`,
    '-derivedDataPath', 'build/dd', '-parallel-testing-enabled', 'NO', '-resultBundlePath', results, ...tests.map((test) => `-only-testing:SeikouRemoteTests/${test}`),
  ], { TEST_RUNNER_SHOTS: out, ...env }, app);
  return results;
}

/** Runs one test of EndToEndRemoteTests. */
const endToEnd = (id: string, test: string, env: NodeJS.ProcessEnv): Promise<string> => remote(id, test, [`EndToEndRemoteTests/${test}`], env);

/** The remote's other tests that need the NAS and skip without it: all of ControlsRemoteTests and DeinterlaceRemoteTests, and three by name. */
const NAS_TESTS = [
  'ControlsRemoteTests',
  'DeinterlaceRemoteTests',
  'PlayerRemoteTests/testPlaysAnEpisodeAndGoesOnWhereItStopped',
  'PlayerRemoteTests/testADiscsMenuAndLeavingTheApp',
  'TitleRemoteTests/testOpensATitleOfTheLibraryAndComesBackToIt',
];

/** How many tests those are: one that was renamed would not run, and nothing else would tell. */
const NAS_TEST_COUNT = 10;

/** Whether the simulator's own decoder takes interlaced H.264. A Mac whose simulator does not can prove nothing of the deinterlacer here. */
const SIMULATOR_DECODES_INTERLACED: boolean = true;

/** What the script logged of the interlaced discs that were played (DeinterlaceRemoteTests). */
function checkDeinterlacing(lines: readonly string[]): void {
  if (!SIMULATOR_DECODES_INTERLACED) return say('  skipped: the simulator does not decode interlaced video; the television is the proof');
  const told = lines.filter((line) => line.startsWith('deinterlace: '));
  const modes = told.filter((line) => /^deinterlace: (video|film|progressive), /.test(line));
  check(modes.length > 0, 'the interlaced discs went through the deinterlacer');
  check(modes.includes('deinterlace: video, top field first'), `live video was taken for video: ${[...new Set(modes)].join('; ')}`);
  check(modes.includes('deinterlace: film, top field first'), 'film in 3:2 pulldown was taken for film');
  // the app's own lines of that name tell of a shader that is missing or does not work
  check(told.length === modes.length, `no trouble with a shader${told.filter((line) => !modes.includes(line)).map((line) => `: ${line}`).join('')}`);
  const stopped = lines.find((line) => line.startsWith('Deinterlacing off'));
  check(stopped === undefined, `the deinterlacer did not stop${stopped === undefined ? '' : `: ${stopped}`}`);
}

/** How many tests of a run ended with each result. */
function results(path: string): { readonly passedTests: number; readonly failedTests: number; readonly skippedTests: number } {
  return JSON.parse(execFileSync('xcrun', ['xcresulttool', 'get', 'test-results', 'summary', '--path', path], { encoding: 'utf8' })) as ReturnType<typeof results>;
}

/** The title played: its first episode, on Vol.1, lasts four seconds, and the film on Vol.2 twelve. */
const TITLE = 'Starfall Wanderer';

/** The pictures the runs take. */
const SHOTS = ['e2e-refused', 'e2e-library', 'e2e-playing', 'e2e-disc-playing', 'e2e-bar', 'e2e-panel', 'e2e-ask', 'e2e-title', 'e2e-sheet', 'e2e-sheet-disc', 'e2e-resumed', 'e2e-title-again', 'e2e-interlaced', 'e2e-interlaced-skipped', 'e2e-interlaced-back', 'e2e-interlaced-film', 'e2e-progressive-after'].map((name) => join(out, `${name}.png`));

const same = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify(a) === JSON.stringify(b);

mkdirSync(out, { recursive: true });
// an earlier run's, where its folder is used again; the last two are only taken when the picture is wrong
for (const shot of [...SHOTS, join(out, 'no-picture.png'), join(out, 'teeth.png')]) rmSync(shot, { force: true });
let standin: Standin | undefined;
let sim: ReturnType<typeof simulator> | undefined;
let bundled = false;
let cleaned = false;

/** Stops what was started, and leaves the scripts as a build for a television needs them. */
function clean(): void {
  if (cleaned) return;
  cleaned = true;
  running?.kill();
  standin?.stop();
  if (sim && !sim.booted) spawnSync('xcrun', ['simctl', 'shutdown', sim.id], { stdio: 'ignore' });
  if (bundled && spawnSync('sh', ['tvos/build-js.sh'], { cwd: root, stdio: 'ignore' }).status !== 0) {
    console.error("WARNING: the app's scripts could not be built again and still look codes up at the stand-in's address. Run sh tvos/build-js.sh before any other build of the app.");
    process.exitCode = 1;
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    clean();
    process.exit(130);
  });
}

try {
  say(`screenshots and logs: ${out}`);
  sim = simulator();
  await run('building the NAS server', 'server-build.log', 'npm', ['run', 'server:build']);
  // before the scripts are built with its address: it refuses when its ports are taken
  standin = await startStandin();
  bundled = true;
  await run("bundling the app's scripts", 'bundle.log', 'sh', ['tvos/build-js.sh'], { VITE_RENDEZVOUS_URL: RENDEZVOUS_URL });
  await run('generating the Xcode project', 'generate.log', 'xcodegen', ['generate'], {}, app);
  if (!sim.booted) simctl('boot', sim.id);
  simctl('bootstatus', sim.id);
  await run('building the app', 'build.log', 'xcodebuild', [
    'build-for-testing', '-project', 'Seikou.xcodeproj', '-scheme', 'SeikouRemoteTests', '-destination', `platform=tvOS Simulator,id=${sim.id}`, '-derivedDataPath', 'build/dd',
    // the build bundles the scripts again
  ], { VITE_RENDEZVOUS_URL: RENDEZVOUS_URL }, app);
  simctl('uninstall', sim.id, BUNDLE);

  const nas = await checker();
  for (const deadline = Date.now() + 60_000; (await nas.titles()).length < 8; await pause(500)) {
    if (Date.now() > deadline) throw new Error('the stand-in did not list its titles within a minute');
  }
  check((await nas.continueWatching()).length === 0, 'the NAS holds no place yet');

  const code = newCode();
  const first = await endToEnd(sim.id, 'testPairsByTypingACodeAndPlays', { TEST_RUNNER_TYPED_CODE: code });
  const played = ['preflight', 'playing', 'title'];
  let screens = screensOf(first, code);
  check(same(screens, ['pair', 'library', 'title', ...played, ...played]), `the first run's screens: ${screens.join(', ')}`);
  const episode = await placeOn(nas, 'Vol.1');
  check(episode > 0.5 && episode < 4, `the NAS holds the episode's place (${episode.toFixed(1)} s)`);
  const at = await placeOn(nas, 'Vol.2');
  // it was stopped in the chapter chosen last, which begins at four seconds
  check(at > 3.5 && at < 5, `the NAS holds the disc's place (${at.toFixed(1)} s)`);

  screens = screensOf(await endToEnd(sim.id, 'testGoesOnFromTheSavedPlace', { TEST_RUNNER_RESUME_AT: formatTime(at * 1e6) }), code);
  check(same(screens, ['library', 'title', 'preflight', 'title', ...played]), `the second run's screens: ${screens.join(', ')}`);
  // it plays for three seconds or a little more: from the beginning it would be back at about where it was
  const then = await placeOn(nas, 'Vol.2');
  check(then > at + 2 && then < 12, `the disc went on from there (to ${then.toFixed(1)} s)`);

  // the app stays paired, so the code is only what the tests ask for
  const invite = newCode();
  const nasTests = await remote(sim.id, 'nas-tests', NAS_TESTS, { TEST_RUNNER_NAS: STANDIN_BASE, TEST_RUNNER_CODE: invite });
  const more = results(nasTests);
  check(more.passedTests === NAS_TEST_COUNT && more.failedTests === 0 && more.skippedTests === 0, `the other tests on the NAS: ${more.passedTests} of ${NAS_TEST_COUNT} passed, ${more.failedTests} failed, ${more.skippedTests} skipped`);
  checkDeinterlacing(ownLines(nasTests, invite));

  check(SHOTS.every((shot) => existsSync(shot)), 'every screenshot was taken');
  say('passed');
} catch (err) {
  console.error(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  clean();
}
process.exit();
