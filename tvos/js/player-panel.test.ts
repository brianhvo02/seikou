// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { trackLabel } from '@seikou/engine/controller/language';
import { INITIAL_SNAPSHOT, type PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import type { AudioTrack } from '@seikou/engine/protocol';
import type { LevelInfo } from '@seikou/nas/nas-api';
import type { LevelState } from '../../src/ui/nas/level-session';
import { REASON_COPY } from '../../src/ui/nas/level-model';
import { UNPLAYABLE_SUBTITLE } from '../../src/ui/subtitle-choices';
import { MASKED_TEXT } from '../../src/ui/transport-model';
import { NOT_PLAYABLE_TEXT } from './playable';
import { playerPanel, type PanelInputs } from './player-panel';
import type { PanelTab } from './view-state';

const CHAPTERS = [
  { index: 0, startUs: 0 },
  { index: 1, startUs: 492e6 },
  { index: 2, startUs: 1000e6 },
];
const SOUND: readonly AudioTrack[] = [
  { index: 1, codec: 'Dolby TrueHD', language: 'jpn', channels: 'multichannel', playable: true },
  { index: 2, codec: 'Lumen', language: 'eng', channels: 'stereo', playable: false },
];
const LEVELS: readonly LevelInfo[] = [
  { level: 'original', label: 'Original', budgetMbps: 0, available: true },
  { level: 'hevc-1080', label: '1080p HEVC', budgetMbps: 25, available: false, reason: 'unplayable' },
  { level: 'h264-1080', label: '1080p', budgetMbps: 10, available: true },
  { level: 'phone-720', label: 'Phone', budgetMbps: 3, available: false, reason: 'busy' },
];
const levelsAt = (level: LevelState['at']['level'], audio = 1): LevelState => ({ discId: 'd1', levels: LEVELS, at: { level, audio }, notice: null });

const panel = (s: Partial<PlayerSnapshot> = {}, i: Partial<Omit<PanelInputs, 's'>> = {}) =>
  playerPanel({
    s: { ...INITIAL_SNAPSHOT, currentPlaylistId: '00001', ...s },
    view: { tab: 'chapters', inList: false },
    levels: levelsAt('original'),
    originalAudio: [],
    wasmCoding: null,
    ...i,
  });
const tabOf = (p: ReturnType<typeof panel>, tab: PanelTab) => p.tabs.find((t) => t.tab === tab)!;
const rowsOf = (p: ReturnType<typeof panel>, tab: PanelTab) => tabOf(p, tab).groups.flatMap((g) => g.rows);

describe("the player's panel", () => {
  it('has its four tabs in order, and opens where it was asked to', () => {
    const p = panel({ chapters: CHAPTERS, audioTracks: SOUND }, { view: { tab: 'sound', inList: true } });
    expect([p.tab, p.inList]).toEqual(['sound', true]);
    expect(p.tabs.map((t) => [t.tab, t.label])).toEqual([['chapters', 'Chapters'], ['sound', 'Sound'], ['subtitles', 'Subtitles'], ['quality', 'Quality']]);
    for (const t of p.tabs) expect([t.empty, t.groups.map((g) => g.heading)]).toEqual([null, [null]]);
  });

  it('says so where there is nothing to list', () => {
    const p = panel({}, { levels: null });
    expect(p.tabs.map((t) => [t.empty, t.groups.length])).toEqual([
      ['No chapters here.', 0],
      ['No sound tracks here.', 0],
      [null, 1],
      ['No quality levels here.', 0],
    ]);
  });

  describe('chapters', () => {
    it('are listed with their times, the one playing marked', () => {
      expect(rowsOf(panel({ chapters: CHAPTERS, timeUs: 761e6 }), 'chapters')).toEqual([
        { key: 'chapter:0', label: 'Chapter 1', detail: '0:00', shown: false, available: true, action: { do: 'chapter', index: 0 } },
        { key: 'chapter:1', label: 'Chapter 2', detail: '8:12', shown: true, available: true, action: { do: 'chapter', index: 1 } },
        { key: 'chapter:2', label: 'Chapter 3', detail: '16:40', shown: false, available: true, action: { do: 'chapter', index: 2 } },
      ]);
    });

    it('cannot be chosen where the disc masks a time search', () => {
      const rows = rowsOf(panel({ chapters: CHAPTERS, timeUs: 761e6, uoMask: ['timeSearch'] }), 'chapters');
      expect(rows.map((r) => [r.available, r.detail, r.shown])).toEqual([[false, MASKED_TEXT, false], [false, MASKED_TEXT, true], [false, MASKED_TEXT, false]]);
    });
  });

  describe('sound', () => {
    it('lists a single track, with how it is decoded', () => {
      const p = panel({ audioTracks: SOUND.slice(0, 1), selectedAudio: 1, audioDecoding: { part: 'core', description: 'Dolby Digital core' } });
      expect(rowsOf(p, 'sound')).toEqual([{ key: 'sound:1', label: trackLabel(SOUND[0]!), detail: 'core', shown: true, available: true, action: { do: 'sound', track: 1 } }]);
    });

    it('marks the playing track lossless or core as the engine reports it', () => {
      const detail = (part: 'full' | 'core', description: string) =>
        rowsOf(panel({ audioTracks: SOUND, selectedAudio: 1, audioDecoding: { part, description } }), 'sound')[0]!.detail;
      expect(detail('full', 'TrueHD, lossless, 5.1')).toBe('lossless');
      expect(detail('core', 'TrueHD, Dolby Digital core, 5.1')).toBe('core');
    });

    it('says why a track cannot be played', () => {
      expect(rowsOf(panel({ audioTracks: SOUND, selectedAudio: 1 }), 'sound').map((r) => [r.available, r.detail])).toEqual([[true, null], [false, "Lumen isn't supported"]]);
    });

    it('cannot be changed where the disc masks it, whatever else is to say', () => {
      const p = panel({ audioTracks: SOUND, selectedAudio: 1, audioDecoding: { part: 'core', description: '' }, uoMask: ['primaryAudioChange'] });
      expect(rowsOf(p, 'sound').map((r) => [r.available, r.detail])).toEqual([[false, MASKED_TEXT], [false, MASKED_TEXT]]);
    });

    it("is the original's at a level, the level's own marked", () => {
      const originalAudio = [{ number: 1, language: 'jpn', label: '1. Japanese' }, { number: 3, language: 'eng', label: '3. English' }];
      const s = { audioTracks: SOUND.slice(0, 1), selectedAudio: 1 };
      expect(rowsOf(panel(s, { levels: levelsAt('h264-1080', 3), originalAudio }), 'sound')).toEqual([
        { key: 'sound:1', label: '1. Japanese', detail: null, shown: false, available: true, action: { do: 'sound', track: 1 } },
        { key: 'sound:3', label: '3. English', detail: null, shown: true, available: true, action: { do: 'sound', track: 3 } },
      ]);
      expect(rowsOf(panel(s, { originalAudio }), 'sound').map((r) => r.label)).toEqual([trackLabel(SOUND[0]!)]);
      const masked = rowsOf(panel({ ...s, uoMask: ['primaryAudioChange'] }, { levels: levelsAt('h264-1080', 3), originalAudio }), 'sound');
      expect(masked.map((r) => [r.available, r.detail])).toEqual([[false, MASKED_TEXT], [false, MASKED_TEXT]]);
    });
  });

  describe('subtitles', () => {
    const subtitles = (selected: 'off' | { readonly pg: number }): PlayerSnapshot['subtitles'] => ({
      pg: [{ index: 1, language: 'eng' }, { index: 2, language: 'fra' }, { index: 3, language: 'deu', playable: false }],
      text: null,
      selected,
      scale: 1,
    });

    it('are Off alone without any, and once no playlist plays', () => {
      const off = [{ key: 'subtitle:off', label: 'Off', detail: null, shown: true, available: true, action: { do: 'subtitle', track: null } }];
      expect(rowsOf(panel({ subtitles: null }), 'subtitles')).toEqual(off);
      expect(rowsOf(panel({ subtitles: subtitles({ pg: 1 }), currentPlaylistId: null }), 'subtitles')).toEqual(off);
    });

    it('are Off and the tracks, one of a kind that cannot be drawn saying so', () => {
      expect(rowsOf(panel({ subtitles: subtitles({ pg: 2 }) }), 'subtitles')).toEqual([
        { key: 'subtitle:off', label: 'Off', detail: null, shown: false, available: true, action: { do: 'subtitle', track: null } },
        { key: 'subtitle:1', label: 'English', detail: null, shown: false, available: true, action: { do: 'subtitle', track: 1 } },
        { key: 'subtitle:2', label: 'French', detail: null, shown: true, available: true, action: { do: 'subtitle', track: 2 } },
        { key: 'subtitle:3', label: 'German', detail: UNPLAYABLE_SUBTITLE, shown: false, available: false, action: { do: 'subtitle', track: 3 } },
      ]);
    });

    it('keep Off where the disc masks another track', () => {
      const rows = rowsOf(panel({ subtitles: subtitles({ pg: 2 }), uoMask: ['pgChange'] }), 'subtitles');
      expect(rows.map((r) => [r.available, r.detail])).toEqual([[true, null], [false, MASKED_TEXT], [true, null], [false, MASKED_TEXT]]);
    });
  });

  describe('quality', () => {
    it('lists every level, with why one cannot be had', () => {
      expect(rowsOf(panel({}, { levels: levelsAt('h264-1080') }), 'quality')).toEqual([
        { key: 'level:original', label: 'Original', detail: null, shown: false, available: true, action: { do: 'level', level: 'original' } },
        { key: 'level:hevc-1080', label: '1080p HEVC · 25 Mbps', detail: NOT_PLAYABLE_TEXT, shown: false, available: false, action: { do: 'level', level: 'hevc-1080' } },
        { key: 'level:h264-1080', label: '1080p · 10 Mbps', detail: null, shown: true, available: true, action: { do: 'level', level: 'h264-1080' } },
        { key: 'level:phone-720', label: 'Phone · 3 Mbps', detail: REASON_COPY.busy, shown: false, available: false, action: { do: 'level', level: 'phone-720' } },
      ]);
    });

    it('does not offer Original where it would have no picture', () => {
      const rows = rowsOf(panel({}, { levels: levelsAt('h264-1080'), wasmCoding: 'mpeg2' }), 'quality');
      expect(rows.map((r) => [r.available, r.detail])).toEqual([[false, NOT_PLAYABLE_TEXT], [false, NOT_PLAYABLE_TEXT], [true, null], [false, REASON_COPY.busy]]);
    });
  });
});
