// SPDX-License-Identifier: LGPL-3.0-or-later
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadPlaylist, type Playlist } from '../../src/disc/playlist';
import { selectAudio, selectSecondAudio } from '../../src/plan/audio-streams';
import type { RecordMetadata, SubtitleRecord } from '../../src/subs/record';
import { fx } from '../paths';

let playlist: Playlist;

beforeAll(async () => {
  playlist = await loadPlaylist(fx('fixtures/disc3'), '00000');
});

function recordWith(audio: RecordMetadata['audio'], index = 2): SubtitleRecord {
  const episode = (i: number, a: RecordMetadata['audio']) => ({
    index: i,
    title: `Episode ${i}`,
    tracks: [],
    metadata: { title: `Starfall Wanderer ${i}`, video: { name: '', language: 'jpn' }, audio: a, chapters: [] },
  });
  return {
    disc: { key: 'f.0', label: 'STARFALL_WANDERER' },
    playlist: '00000',
    episodeSpec: '1,2',
    anilist: null,
    releases: [],
    fonts: [],
    episodes: [episode(1, []), episode(index, audio)],
    savedAt: '2026-11-07T00:00:00Z',
  };
}

describe('selectAudio', () => {
  it('selectAudio without a record takes every stream, first default', () => {
    expect(selectAudio(playlist, null, 1)).toEqual([
      { pid: 0x1100, name: 'Japanese', language: 'jpn', isDefault: true, codingType: 0x80, channels: 2, sampleRate: 48000 },
      { pid: 0x1101, name: 'English', language: 'eng', isDefault: false, codingType: 0x81, channels: 6, sampleRate: 48000 },
      { pid: 0x1102, name: 'English', language: 'eng', isDefault: false, codingType: 0x83, channels: 2, sampleRate: 48000 },
      { pid: 0x1103, name: 'French', language: 'fra', isDefault: false, codingType: 0x82, channels: 6, sampleRate: 48000 },
    ]);
  });

  it("selectAudio follows the record's order and ticks", () => {
    const record = recordWith([
      { pid: 0x1103, name: 'Starfall dub', language: 'fra', included: true },
      { pid: 0x1100, name: 'Original', language: 'jpn', included: true },
      { pid: 0x1101, name: 'Commentary', language: 'eng', included: false },
      { pid: 0x1102, name: '', language: '', included: true },
    ]);
    const warn = vi.fn();
    expect(selectAudio(playlist, record, 2, warn).map((a) => [a.pid, a.name, a.language, a.isDefault, a.codingType])).toEqual([
      [0x1103, 'Starfall dub', 'fra', true, 0x82],
      [0x1100, 'Original', 'jpn', false, 0x80],
      [0x1102, 'Unknown', 'und', false, 0x83],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a stream missing from the record is left out with a warning', () => {
    const record = recordWith([
      { pid: 0x1100, name: 'Japanese', language: 'jpn', included: true },
      { pid: 0x1101, name: 'English', language: 'eng', included: true },
      { pid: 0x1103, name: 'French', language: 'fra', included: true },
      { pid: 0x1104, name: 'Gone', language: 'deu', included: true },
    ]);
    const warn = vi.fn();
    expect(selectAudio(playlist, record, 2, warn).map((a) => a.pid)).toEqual([0x1100, 0x1101, 0x1103]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^Episode 2: .*0x1104.*not in playlist 00000/),
      expect.stringMatching(/^Episode 2: .*0x1102.*not in the saved record.*left out/),
    ]);
  });

  it('fails when the record has no such episode', () => {
    expect(() => selectAudio(playlist, recordWith([]), 3)).toThrow(/episode 3/);
  });

  it('a playlist with no audio selects nothing', () => {
    const silent = { ...playlist, items: playlist.items.map((i) => ({ ...i, audioPids: [], audioLanguages: [] })) };
    expect(selectAudio(silent, null, 1)).toEqual([]);
  });
});

describe('selectSecondAudio', () => {
  it('takes the first English stream, named for its disc and never default', async () => {
    const us = await loadPlaylist(fx('../fixtures/synthetic/disc-pair-us'), '00000');
    const got = selectSecondAudio(us, undefined, 'USBD');
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ pid: 0x1100, name: '[USBD] English Dub', language: 'eng', isDefault: false, codingType: 0x81 });
  });
  it('follows a choice by language and place', async () => {
    const us = await loadPlaylist(fx('../fixtures/synthetic/disc-pair-us'), '00000');
    const got = selectSecondAudio(us, [{ language: 'jpn', nth: 1, name: 'Kept', included: true }, { language: 'eng', nth: 1, name: 'Off', included: false }], 'USBD');
    expect(got.map((a) => [a.pid, a.name, a.isDefault])).toEqual([[0x1101, 'Kept', false]]);
  });
  it('names a stream whose choice has an empty name by the default', async () => {
    const us = await loadPlaylist(fx('../fixtures/synthetic/disc-pair-us'), '00000');
    const got = selectSecondAudio(us, [{ language: 'eng', nth: 1, name: '', included: true }, { language: 'jpn', nth: 1, name: '', included: true }], 'USBD');
    expect(got.map((a) => a.name)).toEqual(['[USBD] English Dub', '[USBD] Japanese Audio']);
  });
  it('names a stream saved with the default under an old label by the default under the new one', async () => {
    const us = await loadPlaylist(fx('../fixtures/synthetic/disc-pair-us'), '00000');
    const got = selectSecondAudio(us, [{ language: 'eng', nth: 1, name: '[OLD] English Dub', included: true }, { language: 'jpn', nth: 1, name: '[OLD] Typed', included: true }], 'USBD');
    expect(got.map((a) => a.name)).toEqual(['[USBD] English Dub', '[OLD] Typed']);
  });
  it('refuses, naming the disc, when the stream is missing', async () => {
    const us = await loadPlaylist(fx('../fixtures/synthetic/disc-pair-us'), '00000');
    expect(() => selectSecondAudio(us, [{ language: 'fra', nth: 1, name: 'x', included: true }], 'USBD')).toThrow(/USBD/);
    expect(() => selectSecondAudio(us, [], 'USBD')).toThrow(/USBD/);
  });
});
