// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { recordedPlayers } from './fixtures/player-states';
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

  it('records the player with each of its controls up, the same every time', async () => {
    const { player } = await recordedPlayers();
    expect(Object.keys(player).sort()).toEqual([
      'ask', 'bar', 'barMasked', 'barPaused', 'barPlain', 'barScanning', 'barScrubbing', 'menu', 'message', 'opening', 'panelChapters', 'panelEmpty', 'panelMasked',
      'panelQuality', 'panelSound', 'panelSubtitles', 'panelUnplayable', 'paused', 'pausedMenu', 'playing', 'switching',
    ]);
    expect(player['paused']).toMatchObject({ paused: true, bar: null });
    expect(player['barPaused']).toMatchObject({ paused: true, bar: { scrub: null, scan: null } });
    expect(player['barPlain']).toMatchObject({ bar: { chapter: null, chapterStarts: [], buttons: expect.arrayContaining([expect.objectContaining({ key: 'topMenu', available: false })]) } });
    expect(player['panelEmpty']).toMatchObject({ panel: { tab: 'chapters', tabs: expect.arrayContaining([{ tab: 'chapters', label: 'Chapters', empty: 'No chapters here.', groups: [] }]) } });
    // the long reasons, which the panel has to have room for
    expect(JSON.stringify(player['panelUnplayable'])).toContain('Not playable on Apple TV yet');
    expect(JSON.stringify(player['panelUnplayable'])).toContain("Seikō can't show this kind of subtitle yet");
    expect(JSON.stringify((await recordedPlayers()).player)).toBe(JSON.stringify(player));
  });

  it.each([...Object.values(sampleStates), ...Object.values(bareStates)])('carries the $screen screen through JSON unchanged', (state) => {
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  it.each(Object.values(sampleActions))('carries the action $do through JSON unchanged', (action) => {
    expect(JSON.parse(JSON.stringify(action))).toEqual(action);
  });
});
