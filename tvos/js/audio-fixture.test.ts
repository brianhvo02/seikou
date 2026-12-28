// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AudioFixture } from '../tools/make-audio-fixture';

const root = fileURLToPath(new URL('../../', import.meta.url));

describe('the decoded sound the app is tested on', () => {
  it('is what the tool writes now', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tvos/tools/make-audio-fixture.ts', '--check'], { cwd: root, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('has sound in every case', () => {
    const fixture = JSON.parse(readFileSync(`${root}tvos/app/Tests/audio-fixture.json`, 'utf8')) as AudioFixture;
    expect(fixture.cases).toHaveLength(9);
    for (const { frames } of fixture.cases) {
      expect(frames.length).toBeLessThanOrEqual(40);
      expect(frames.filter((f) => f.samples > 0 && f.channels.length > 0).length).toBeGreaterThan(30);
    }
  });
});
