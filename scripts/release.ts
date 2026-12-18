// SPDX-License-Identifier: LGPL-3.0-or-later
/*
 * Cuts a release (docs/superpowers/specs/2026-12-02-versioning-and-beta-design.md):
 *
 *   npm run release -- <x.y.z> [--dry-run] [--yes]   cut it: notes, versions, commit, push, wait for CI, tag
 *   npm run release -- <x.y.z> --finish [--yes]      finish one that stopped after its release commit was pushed: CI
 *                                                    failed (flaky: re-runs the failed jobs; real: after the fix is
 *                                                    pushed), was cancelled by a later push, or a patch's way back to
 *                                                    main failed. Tags the branch's tip once its CI passes.
 *
 * From `main`, or from `release/<x.y>` for a patch to the newest release (which is then brought back to `main`).
 * The tag is pushed only once the release commit's own CI run has passed; release.yml deploys stable from it.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { backMergeChangelog, checkFinishable, compareVersions, cutChangelog, newestVersion, refreshPackages, ReleaseError, sectionOf, setVersion, unreleasedNotes, versionFiles } from './release-lib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHANGELOG = join(ROOT, 'CHANGELOG.md');
const DOCKERFILE = join(ROOT, 'server/Dockerfile');

const args = process.argv.slice(2);
const version = args.find((a) => !a.startsWith('--')) ?? '';
const dryRun = args.includes('--dry-run');
const finish = args.includes('--finish');
const yes = args.includes('--yes');

/** Runs a command that only reads, and returns its output. */
function read(cmd: string, cmdArgs: readonly string[]): string {
  return execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Runs a command that changes something; with --dry-run, only says it would. */
function act(cmd: string, cmdArgs: readonly string[]): void {
  const line = [cmd, ...cmdArgs.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a))].join(' ');
  if (dryRun) {
    console.log(`would run: ${line}`);
    return;
  }
  console.log(`$ ${line}`);
  execFileSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
}

function write(path: string, text: string): void {
  if (dryRun) console.log(`would write ${relative(ROOT, path)}`);
  else writeFileSync(path, text);
}

async function confirm(question: string): Promise<boolean> {
  if (yes || dryRun) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

const today = (): string => new Date().toISOString().slice(0, 10);

interface CiRun {
  readonly databaseId: number;
  readonly status: string;
  readonly conclusion: string;
}

function ciRuns(sha: string): CiRun[] {
  return JSON.parse(read('gh', ['run', 'list', '--commit', sha, '--workflow', 'ci.yml', '--json', 'databaseId,status,conclusion'])) as CiRun[];
}

/** The CI run of `sha` (waiting up to 2 minutes for GitHub to start one after a push). */
async function ciRunOf(sha: string): Promise<CiRun> {
  for (let i = 0; i < 24; i++) {
    const runs = ciRuns(sha);
    if (runs.length > 0) return runs[0]!;
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new ReleaseError(`no CI run started for ${sha} within 2 minutes`);
}

/** Waits for the run to finish; true when it passed. */
function watch(run: CiRun): boolean {
  if (run.status === 'completed') return run.conclusion === 'success';
  try {
    execFileSync('gh', ['run', 'watch', String(run.databaseId), '--exit-status', '--interval', '30'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
    return true;
  } catch {
    return false;
  }
}

function checkBranch(): string {
  const branch = read('git', ['branch', '--show-current']);
  const line = /^release\/(\d+\.\d+)$/.exec(branch)?.[1];
  if (branch !== 'main' && !line) throw new ReleaseError(`release from main or release/<x.y>, not ${branch || 'a detached HEAD'}`);
  if (line && !version.startsWith(`${line}.`)) throw new ReleaseError(`${branch} releases ${line}.z versions, not ${version}`);
  return branch;
}

function newest(): string | null {
  return newestVersion(read('git', ['tag', '--list', 'v*']).split('\n').filter(Boolean));
}

function setVersions(to: string): void {
  for (const file of versionFiles(ROOT)) write(file, setVersion(readFileSync(file, 'utf8'), to));
  act('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']);
}

const VERSION_PATHS = ['CHANGELOG.md', 'server/Dockerfile', 'package.json', 'package-lock.json', 'packages/*/package.json'];

/** Tags the release commit (HEAD) with its notes and pushes the tag. */
function tag(changelog: string): void {
  act('git', ['tag', '-a', `v${version}`, '-m', `${version}\n\n${sectionOf(changelog, version)}`]);
  act('git', ['push', 'origin', `v${version}`]);
}

/** After a patch on release/<x.y>: its section and version onto main, which then holds the tag in its history. */
function backToMain(branch: string, releaseChangelog: string): void {
  if (branch === 'main') return;
  const heading = releaseChangelog.split('\n').find((l) => l.startsWith(`## ${version} `))!;
  const section = `${heading}\n\n${sectionOf(releaseChangelog, version)}\n`;
  act('git', ['checkout', 'main']);
  act('git', ['pull', '--ff-only', 'origin', 'main']);
  if (!dryRun && heading && readFileSync(CHANGELOG, 'utf8').split('\n').includes(heading)) {
    console.log(`main already has ${version}'s section.`);
    return;
  }
  if (!dryRun) {
    write(CHANGELOG, backMergeChangelog(readFileSync(CHANGELOG, 'utf8'), section));
    setVersions(version);
  } else console.log('would put the patch section on main, take its items out of Unreleased and set the versions');
  act('git', ['add', ...VERSION_PATHS]);
  act('git', ['commit', '-m', `release: ${version} back to main`]);
  act('git', ['merge', '-s', 'ours', '--no-edit', `v${version}`]);
  act('git', ['push', 'origin', 'main']);
}

async function cut(): Promise<void> {
  const branch = checkBranch();
  if (read('git', ['status', '--porcelain'])) throw new ReleaseError('the working tree has uncommitted changes');
  act('git', ['fetch', 'origin', '--tags']);
  if (read('git', ['rev-parse', 'HEAD']) !== read('git', ['rev-parse', `origin/${branch}`])) throw new ReleaseError(`HEAD is not origin/${branch}: push or pull first`);
  const last = newest();
  if (last !== null && compareVersions(version, last) <= 0) throw new ReleaseError(`${version} is not newer than ${last}`);
  if (branch !== 'main' && last !== null && !version.startsWith(last.split('.').slice(0, 2).join('.') + '.')) {
    throw new ReleaseError(`only the newest release line (${last}) gets patches`);
  }
  const sha = read('git', ['rev-parse', 'HEAD']);
  if (!ciRuns(sha).some((r) => r.conclusion === 'success')) throw new ReleaseError(`CI has not passed on ${sha.slice(0, 7)}`);
  const changelog = readFileSync(CHANGELOG, 'utf8');
  const notes = unreleasedNotes(changelog);
  console.log(`\nRelease ${version} from ${branch} (last release: ${last ?? 'none'}). Notes:\n\n${notes || '(none)'}\n`);
  const released = cutChangelog(changelog, version, today());
  if (!(await confirm(`Release ${version}?`))) throw new ReleaseError('not released');

  write(CHANGELOG, released);
  // a release's image takes Debian's packages fresh; between releases CI's cache keeps the layer as it is
  write(DOCKERFILE, refreshPackages(readFileSync(DOCKERFILE, 'utf8'), today()));
  setVersions(version);
  act('git', ['add', ...VERSION_PATHS]);
  act('git', ['commit', '-m', `release: ${version}`]);
  act('git', ['push', 'origin', branch]);
  if (dryRun) {
    console.log("would wait for the release commit's CI run, then tag v" + version + ' and push the tag');
    if (branch !== 'main') backToMain(branch, released);
    return;
  }
  console.log("\nWaiting for the release commit's CI run…");
  const run = await ciRunOf(read('git', ['rev-parse', 'HEAD']));
  if (!watch(run)) {
    throw new ReleaseError(
      `CI failed on the release commit (run ${run.databaseId}). If it was a flaky test, run\n  npm run release -- ${version} --finish\nwhich re-runs the failed jobs and tags once they pass. If it needs a fix, push the fix to ${branch} and run the same.`,
    );
  }
  tag(released);
  backToMain(branch, released);
  console.log(`\nReleased ${version}: release.yml deploys stable from v${version}.`);
}

async function finishRelease(): Promise<void> {
  const branch = checkBranch();
  if (read('git', ['status', '--porcelain'])) throw new ReleaseError('the working tree has uncommitted changes');
  act('git', ['fetch', 'origin', '--tags']);
  const changelog = readFileSync(CHANGELOG, 'utf8');
  if (read('git', ['tag', '--list', `v${version}`])) {
    // tagged already: only a patch's way back to main can be left to do
    if (branch === 'main') throw new ReleaseError(`v${version} is already released`);
    backToMain(branch, changelog);
    return;
  }
  const sha = read('git', ['rev-parse', 'HEAD']);
  if (sha !== read('git', ['rev-parse', `origin/${branch}`])) throw new ReleaseError(`HEAD is not origin/${branch}: pull (or push the fix) first`);
  checkFinishable(changelog, (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version, version);
  const last = newest();
  if (last !== null && compareVersions(version, last) <= 0) throw new ReleaseError(`${version} is not newer than ${last}`);
  let run = await ciRunOf(sha);
  if (run.status === 'completed' && run.conclusion !== 'success') {
    if (!(await confirm(`CI run ${run.databaseId} on ${sha.slice(0, 7)} ${run.conclusion}. Re-run its failed jobs?`))) throw new ReleaseError('not finished');
    act('gh', ['run', 'rerun', String(run.databaseId), '--failed']);
    if (dryRun) return;
    await new Promise((r) => setTimeout(r, 10_000));
    run = { ...run, status: 'in_progress' };
  }
  if (!dryRun && !watch(run)) throw new ReleaseError(`CI failed on ${sha.slice(0, 7)} (run ${run.databaseId}); push a fix to ${branch} and run --finish again`);
  tag(changelog);
  backToMain(branch, changelog);
  console.log(`\nReleased ${version}: release.yml deploys stable from v${version}.`);
}

try {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new ReleaseError('usage: npm run release -- <x.y.z> [--dry-run] [--finish] [--yes]');
  await (finish ? finishRelease() : cut());
} catch (err) {
  if (!(err instanceof ReleaseError)) throw err;
  console.error(`release: ${err.message}`);
  process.exitCode = 1;
}
