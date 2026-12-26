// SPDX-License-Identifier: LGPL-3.0-or-later
// A NAS for the app to talk to on this Mac: starts the browser tests' stand-in (tests/e2e/nas-server.ts, made-up titles
// over the synthetic discs, with drawn posters) and prints its address with a new owner code, as the launch arguments
// the app takes. It runs until it is stopped. The stand-in's ports are one set for every checkout of the repository, so
// it refuses to start while something else has them. sim-e2e.ts starts it the same way.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NAS_ENV, NAS_PORT, RENDEZVOUS_PORT, SERVER } from '../../tests/e2e/nas-server';
import { interlacedDiscs } from './interlaced-discs';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** The stand-in's API address. */
export const STANDIN_BASE = `http://127.0.0.1:${NAS_PORT}/api/`;

/**
 * What the app's tests need besides the browser tests' titles: an episode with two sound tracks, two subtitles and
 * levels the stand-in makes. Its title is in the browser tests' recorded metadata (tests/e2e/fixtures/nas-metadata.json).
 * Beside it, interlaced discs that play by themselves (interlaced-discs.ts), the first in place of the browser tests' one.
 */
const DISCS: Readonly<Record<string, string>> = { 'Anime/Amber Signal/Amber Signal Vol.1': 'disc-levels' };

/** Whether something listens on `port`. */
const taken = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });

/** A stand-in that is running. */
export interface Standin {
  /** Its exit code, once it has stopped. */
  readonly stopped: Promise<number>;
  stop(): void;
}

/** Starts the stand-in and waits until it answers; it throws when it cannot. It ends with this process. */
export async function startStandin(): Promise<Standin> {
  if (!existsSync(SERVER)) throw new Error('server/dist/server.mjs is missing: run npm run server:build');
  for (const port of [NAS_PORT, RENDEZVOUS_PORT]) {
    if (await taken(port)) throw new Error(`port ${port} is in use, perhaps by another checkout's tests: try again when they are done`);
  }
  const posters = `--import=${new URL('standin-posters.ts', import.meta.url).href}`;
  const folder = mkdtempSync(join(tmpdir(), 'seikou-standin-'));
  const server = spawn(process.execPath, ['--import', 'tsx', 'tests/e2e/nas-server.ts'], {
    cwd: root,
    env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${posters}`.trim(), STANDIN_POSTERS: folder, STANDIN_DISCS: JSON.stringify({ ...DISCS, ...interlacedDiscs(folder) }) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let gone = false;
  const stopped = new Promise<number>((resolve) => {
    server.on('exit', (code) => {
      gone = true;
      resolve(code ?? 1);
    });
  });
  const stop = (): void => void server.kill();
  process.on('exit', () => {
    stop();
    rmSync(folder, { recursive: true, force: true });
  });
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${STANDIN_BASE}health`).then((res) => res.ok, () => false))) {
    if (gone || Date.now() > deadline) {
      stop();
      throw new Error(gone ? 'the stand-in stopped as it started' : 'the stand-in did not answer within a minute');
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { stopped, stop };
}

/** A new owner code of the stand-in, good for one pairing. Every code pairs a device of the same person. */
export function newCode(): string {
  // a new key makes the code a new one, as the browser tests ask for theirs
  rmSync(join(NAS_ENV.DATA_DIR!, 'rendezvous-key.json'), { force: true });
  const out = execFileSync(process.execPath, [SERVER, 'owner-code', '--person', 'Apple TV tests'], { cwd: root, env: { ...process.env, ...NAS_ENV }, encoding: 'utf8' });
  const code = /Owner pairing code: ([0-9A-Z-]+)/.exec(out)?.[1];
  if (code === undefined) throw new Error('the stand-in gave no pairing code');
  return code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let standin: Standin | undefined;
  // set before the start, which can take a while: leaving stops the server and removes its folder
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => (standin ? standin.stop() : process.exit(130)));
  try {
    standin = await startStandin();
    console.log(`--nas ${STANDIN_BASE} --code ${newCode()}`);
    process.exit(await standin.stopped);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
