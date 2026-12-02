// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readBuildInfo } from '../scripts/build-info';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A temporary repository with `commits` commits, the first tagged `tag` when given. */
function repo(commits: number, tag?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'build-info-'));
  dirs.push(dir);
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
  };
  git('init', '-q');
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(dir, 'f.txt'), String(i));
    git('add', 'f.txt');
    git('commit', '-q', '-m', `c${i}`);
    if (i === 0 && tag) git('tag', '-a', tag, '-m', tag);
  }
  return dir;
}

describe('readBuildInfo', () => {
  it('reads version, commits since and channel from git', () => {
    const info = readBuildInfo({ cwd: repo(3, 'v1.0.0'), env: { SEIKOU_CHANNEL: 'beta' } });
    expect(info).toMatchObject({ version: '1.0.0', channel: 'beta', commitsSince: 2 });
    expect(info.commit).toMatch(/^[0-9a-f]{7}$/);
  });

  it('is 0.0.0 with no tag, as in a shallow or fresh checkout', () => {
    const info = readBuildInfo({ cwd: repo(1), env: { SEIKOU_CHANNEL: 'stable' } });
    expect(info).toMatchObject({ version: '0.0.0', channel: 'stable', commitsSince: 0 });
    expect(info.commit).toMatch(/^[0-9a-f]{7}$/);
  });

  it('marks a dirty tree', () => {
    const dir = repo(1, 'v2.0.0');
    writeFileSync(join(dir, 'f.txt'), 'changed');
    expect(readBuildInfo({ cwd: dir, env: {} }).commit).toMatch(/^[0-9a-f]{7}-dirty$/);
  });

  it('is dev for an unknown channel, and survives a folder that is not a repository', () => {
    const empty = mkdtempSync(join(tmpdir(), 'build-info-'));
    dirs.push(empty);
    expect(readBuildInfo({ cwd: empty, env: { SEIKOU_CHANNEL: 'nightly' } })).toEqual({ version: '0.0.0', channel: 'dev', commit: 'unknown', commitsSince: 0 });
  });
});
