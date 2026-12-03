// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPlayerSettingsBody, PlayerSettingsStore } from './player-settings-store';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'player-settings-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('PlayerSettingsStore', () => {
  it('player settings default to countdown off and are per person', () => {
    const store = new PlayerSettingsStore(tmp);
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: false, discPreferences: null, editions: {} });
    store.put('mika', { nextEpisodeCountdown: true });
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: true, discPreferences: null, editions: {} });
    expect(store.get('sora')).toEqual({ nextEpisodeCountdown: false, discPreferences: null, editions: {} });
    expect(JSON.parse(readFileSync(join(tmp, 'users', 'mika', 'player-settings.json'), 'utf8'))).toEqual({ nextEpisodeCountdown: true });
    expect(() => store.get('../x')).toThrow();
  });

  it('ignores unknown fields and falls back to the default for a broken file', () => {
    const store = new PlayerSettingsStore(tmp);
    mkdirSync(join(tmp, 'users', 'mika'), { recursive: true });
    writeFileSync(join(tmp, 'users', 'mika', 'player-settings.json'), JSON.stringify({ nextEpisodeCountdown: true, later: 3 }));
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: true, discPreferences: null, editions: {} });
    writeFileSync(join(tmp, 'users', 'mika', 'player-settings.json'), '{not json');
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: false, discPreferences: null, editions: {} });
    writeFileSync(join(tmp, 'users', 'mika', 'player-settings.json'), JSON.stringify({ nextEpisodeCountdown: 'yes' }));
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: false, discPreferences: null, editions: {} });
  });

  const pinned = { audioLanguage: 'jpn', subtitleLanguage: 'eng', menuLanguage: 'auto', country: 'us', region: 'A' } as const;
  const auto = { audioLanguage: 'auto', subtitleLanguage: 'auto', menuLanguage: 'auto', country: 'auto', region: 'auto' } as const;

  it('keeps a subtitle display left to the disc, and takes no other value for it', () => {
    const store = new PlayerSettingsStore(tmp);
    const left = { ...pinned, subtitleDisplay: 'disc' } as const;
    expect(isPlayerSettingsBody({ discPreferences: left })).toBe(true);
    expect(isPlayerSettingsBody({ discPreferences: { ...pinned, subtitleDisplay: 'auto' } })).toBe(false);
    expect(isPlayerSettingsBody({ discPreferences: { ...pinned, later: 1 } })).toBe(false);
    store.put('mika', { discPreferences: left });
    expect(store.get('mika').discPreferences).toEqual(left);
    store.put('mika', { discPreferences: pinned });
    expect(store.get('mika').discPreferences).toEqual(pinned);
  });

  it('keeps disc preferences, and a body with only the countdown keeps the stored ones', () => {
    const store = new PlayerSettingsStore(tmp);
    store.put('mika', { nextEpisodeCountdown: true, discPreferences: pinned, editions: {} });
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: true, discPreferences: pinned, editions: {} });
    store.put('mika', { nextEpisodeCountdown: false });
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: false, discPreferences: pinned, editions: {} });
  });

  it('a body with only disc preferences keeps the stored countdown', () => {
    const store = new PlayerSettingsStore(tmp);
    store.put('mika', { nextEpisodeCountdown: true });
    store.put('mika', { discPreferences: pinned, editions: {} });
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: true, discPreferences: pinned, editions: {} });
    expect(isPlayerSettingsBody({ discPreferences: pinned, editions: {} })).toBe(true);
  });

  it('reads a stored preference of the wrong kind as auto', () => {
    const store = new PlayerSettingsStore(tmp);
    mkdirSync(join(tmp, 'users', 'mika'), { recursive: true });
    writeFileSync(join(tmp, 'users', 'mika', 'player-settings.json'), JSON.stringify({ nextEpisodeCountdown: true, discPreferences: { audioLanguage: 7, region: 'Z', country: 'USA' } }));
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: true, discPreferences: auto, editions: {} });
  });

  it('isPlayerSettingsBody takes the countdown alone or with valid disc preferences', () => {
    expect(isPlayerSettingsBody({ nextEpisodeCountdown: false })).toBe(true);
    expect(isPlayerSettingsBody({ nextEpisodeCountdown: false, discPreferences: pinned, editions: {} })).toBe(true);
    expect(isPlayerSettingsBody({ nextEpisodeCountdown: false, discPreferences: auto, editions: {} })).toBe(true);
    for (const bad of [
      null, [], {}, 'x', { nextEpisodeCountdown: 1 }, { nextEpisodeCountdown: true, other: 1 },
      { nextEpisodeCountdown: true, discPreferences: null, editions: {} },
      { nextEpisodeCountdown: true, discPreferences: { ...pinned, audioLanguage: 'english' } },
      { nextEpisodeCountdown: true, discPreferences: { ...pinned, country: 'USA' } },
      { nextEpisodeCountdown: true, discPreferences: { ...pinned, region: 'D' } },
      { nextEpisodeCountdown: true, discPreferences: { ...pinned, extra: 1 } },
    ]) expect(isPlayerSettingsBody(bad)).toBe(false);
  });
  it('keeps edition picks per title, sets and clears them one by one, and leaves the other settings alone', () => {
    const store = new PlayerSettingsStore(tmp);
    store.put('mika', { nextEpisodeCountdown: true });
    store.put('mika', { editions: { 'anilist:990': 'set:id:media1/PaperKiteUS/Disc1', 'own:0f0e0d0c-0000-4000-8000-000000000001': 'abc' } });
    expect(store.get('mika')).toEqual({ nextEpisodeCountdown: true, discPreferences: null, editions: { 'anilist:990': 'set:id:media1/PaperKiteUS/Disc1', 'own:0f0e0d0c-0000-4000-8000-000000000001': 'abc' } });
    store.put('mika', { editions: { 'own:0f0e0d0c-0000-4000-8000-000000000001': null, 'tmdb-tv:5': 'k' } });
    expect(store.get('mika').editions).toEqual({ 'anilist:990': 'set:id:media1/PaperKiteUS/Disc1', 'tmdb-tv:5': 'k' });
    store.put('mika', { nextEpisodeCountdown: false });
    expect(store.get('mika').editions).toEqual({ 'anilist:990': 'set:id:media1/PaperKiteUS/Disc1', 'tmdb-tv:5': 'k' });
    expect(store.get('sora').editions).toEqual({});
  });

  it('keeps the newest 200 picks, and drops stored picks that are not edition keys', () => {
    const store = new PlayerSettingsStore(tmp);
    mkdirSync(join(tmp, 'users', 'mika'), { recursive: true });
    const stored = Object.fromEntries(Array.from({ length: 204 }, (_, i) => [`anilist:${i + 1}`, 'k']));
    writeFileSync(join(tmp, 'users', 'mika', 'player-settings.json'), JSON.stringify({ nextEpisodeCountdown: false, editions: stored }));
    store.put('mika', { editions: { 'anilist:205': 'k' } });
    const kept = Object.keys(store.get('mika').editions!);
    expect(kept).toHaveLength(200);
    expect(kept[0]).toBe('anilist:6');
    // a pick set again moves to the newest end
    store.put('mika', { editions: { 'anilist:6': 'k2' } });
    store.put('mika', { editions: { 'anilist:999': 'k' } });
    expect(Object.keys(store.get('mika').editions!)).toContain('anilist:6');
    mkdirSync(join(tmp, 'users', 'sora'), { recursive: true });
    writeFileSync(join(tmp, 'users', 'sora', 'player-settings.json'), JSON.stringify({ nextEpisodeCountdown: true, editions: { 'anilist:1': 'a b', 'anilist:2': 3, 'anilist:3': 'ok', '17': 'k' } }));
    expect(store.get('sora').editions).toEqual({ 'anilist:3': 'ok' });
  });

  it('isPlayerSettingsBody takes edition picks of valid keys, and null to clear', () => {
    expect(isPlayerSettingsBody({ editions: { 'anilist:990': 'set:abc', 'tmdb-tv:5': null } })).toBe(true);
    for (const bad of [
      { editions: null }, { editions: [] }, { editions: { 'anilist:990': '' } }, { editions: { 'anilist:990': 'a b' } },
      { editions: { 'anilist:990': 'k'.repeat(129) } }, { editions: { 'anilist:990': 4 } }, { editions: { '': 'k' } }, { editions: { 'a b': 'k' } },
      // a title id names its source; a bare number would sort ahead of the others and break the newest-first cap
      { editions: { '990': 'k' } }, { editions: { anilist: 'k' } }, { editions: { ':990': 'k' } },
    ]) expect(isPlayerSettingsBody(bad), JSON.stringify(bad)).toBe(false);
  });
});
