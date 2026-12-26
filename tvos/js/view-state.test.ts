// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bareStates, sampleActions, sampleStates } from './fixtures/view-states';

const root = fileURLToPath(new URL('../..', import.meta.url));

describe('the screen contract', () => {
  it('has a Swift twin that matches it, and gives the Swift tests these samples', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tvos/tools/gen-swift-states.ts', '--check'], { cwd: root, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('leaves nothing null or empty in the full samples, where the Swift tests would not miss it', () => {
    expect(JSON.stringify(sampleStates)).not.toMatch(/null|\[\]|\{\}|""/);
  });

  it.each([...Object.values(sampleStates), ...Object.values(bareStates)])('carries the $screen screen through JSON unchanged', (state) => {
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  it.each(Object.values(sampleActions))('carries the action $do through JSON unchanged', (action) => {
    expect(JSON.parse(JSON.stringify(action))).toEqual(action);
  });
});
