// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Action, Lead, ViewState } from './view-state';

const root = fileURLToPath(new URL('../..', import.meta.url));

const lead: Lead = {
  titleId: 't1',
  name: 'Starfall Wanderer',
  nameJa: '星降る旅人',
  facts: ['2021', '2 seasons'],
  badges: ['HDR10'],
  left: { line: 'Up next', percent: null },
  art: { id: 'a1' },
};
const open: Action = { do: 'openTitle', id: 't1' };

/** One state of each screen; the type makes a screen without one an error. */
const states: { readonly [S in ViewState['screen']]: Extract<ViewState, { screen: S }> } = {
  starting: { screen: 'starting' },
  pair: { screen: 'pair', busy: false, error: null },
  library: {
    screen: 'library',
    who: 'Living room',
    message: null,
    continuing: [],
    titles: [{ id: 't1', name: 'Starfall Wanderer', nameJa: null, poster: null, action: open }],
    letters: [{ letter: 'S', index: 0 }],
    leads: { t1: lead },
    idle: ['t1'],
    focus: 't1',
  },
  title: {
    screen: 'title',
    lead,
    main: { label: 'Resume', action: { do: 'continue', discKey: 'd1', playlistId: '00001' } },
    second: null,
    notPlayable: null,
    seasons: [{ id: 's1', label: 'Season 1', shown: true }],
    related: [{ id: 't2', name: 'Lantern Road', what: 'Movie · 2023', action: { do: 'openTitle', id: 't2' } }],
    tabs: ['episodes', 'discs'],
    tab: 'episodes',
    episodes: [{ key: 'e1', number: '1', name: 'The Long Tunnel', length: '24 min', percent: null, seen: true, note: null, action: { do: 'episode', key: 'e1' } }],
    discs: [{ key: 'd1', label: 'Disc 1', holds: null, action: null, note: 'Not playable on Apple TV yet' }],
    editions: [{ key: 'x', label: 'Remaster', shown: false }],
    focus: null,
    message: null,
  },
  preflight: {
    screen: 'preflight',
    under: { screen: 'starting' },
    heading: 'Lantern Road',
    sub: 'Episode 1',
    choices: [{ key: 'play', label: 'Play', detail: null, action: { do: 'play' } }],
    focus: 'play',
    quality: [{ level: 'original', label: 'Original', detail: '38 Mbps', shown: true, available: true }],
    status: 'ready',
    message: null,
  },
  playing: { screen: 'playing', paused: false, menuUp: true, message: null },
};

describe('the screen contract', () => {
  it('has a Swift twin that matches it', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tvos/tools/gen-swift-states.ts', '--check'], { cwd: root, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it.each(Object.values(states))('carries the $screen screen through JSON unchanged', (state) => {
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });
});
