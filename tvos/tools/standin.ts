// SPDX-License-Identifier: LGPL-3.0-or-later
// A NAS for the app to talk to on this Mac: starts the browser tests' stand-in (tests/e2e/nas-server.ts, made-up titles
// over the synthetic discs, with drawn posters) and prints its address with a new owner code, as the launch arguments
// the app takes. It runs until it is stopped. The stand-in's ports are one set for every checkout of the repository, so
// it refuses to start while something else has them.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAS_ENV, NAS_PORT, RENDEZVOUS_PORT, SERVER } from '../../tests/e2e/nas-server';

const root = fileURLToPath(new URL('../..', import.meta.url));
const base = `http://127.0.0.1:${NAS_PORT}/api/`;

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

function quit(why: string): never {
  console.error(why);
  process.exit(1);
}

if (!existsSync(SERVER)) quit('server/dist/server.mjs is missing: run npm run server:build');
for (const port of [NAS_PORT, RENDEZVOUS_PORT]) if (await taken(port)) quit(`port ${port} is in use, perhaps by another checkout's tests: try again when they are done`);

const posters = `--import=${new URL('standin-posters.ts', import.meta.url).href}`;
const folder = mkdtempSync(join(tmpdir(), 'seikou-standin-'));
const server = spawn(process.execPath, ['--import', 'tsx', 'tests/e2e/nas-server.ts'], {
  cwd: root,
  env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${posters}`.trim(), STANDIN_POSTERS: folder },
  stdio: ['ignore', 'ignore', 'inherit'],
});
server.on('exit', (code) => process.exit(code ?? 1));
process.on('exit', () => {
  server.kill();
  rmSync(folder, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.kill(signal));

const deadline = Date.now() + 60_000;
while (!(await fetch(`${base}health`).then((res) => res.ok, () => false))) {
  if (Date.now() > deadline) quit('the stand-in did not answer within a minute');
  await new Promise((resolve) => setTimeout(resolve, 200));
}
// a new key makes the code a new one, as the browser tests ask for theirs
rmSync(join(NAS_ENV.DATA_DIR!, 'rendezvous-key.json'), { force: true });
const out = execFileSync(process.execPath, [SERVER, 'owner-code', '--person', 'Apple TV tests'], { cwd: root, env: { ...process.env, ...NAS_ENV }, encoding: 'utf8' });
const code = /Owner pairing code: ([0-9A-Z-]+)/.exec(out)?.[1];
if (code === undefined) quit('the stand-in gave no pairing code');
console.log(`--nas ${base} --code ${code}`);
