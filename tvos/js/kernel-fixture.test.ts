// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { KernelFixtureCall } from '../tools/make-kernel-fixture';

const root = fileURLToPath(new URL('../../', import.meta.url));

describe('the kernel calls the app is tested on', () => {
  it('are what the tool writes now', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tvos/tools/make-kernel-fixture.ts', '--check'], { cwd: root, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('reach every kernel', () => {
    const { calls } = JSON.parse(readFileSync(`${root}tvos/app/Tests/kernel-fixture.json`, 'utf8')) as { calls: KernelFixtureCall[] };
    expect(new Set(calls.map((c) => c.kernel))).toEqual(new Set(['mix', 'filter', 'interleave', 'deinterleave', 'add']));
  });
});
