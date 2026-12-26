// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { AudioTrack } from '@seikou/engine/protocol';
import { trackLabel } from '@seikou/engine/controller/language';
import { audioChoices, levelAudioChoices } from './audio-choices';

const TRACKS: readonly AudioTrack[] = [
  { index: 1, codec: 'Dolby TrueHD', language: 'eng', channels: 'multichannel', playable: true },
  { index: 2, codec: 'Lumen', language: 'jpn', channels: 'stereo', playable: false },
];

describe('audioChoices', () => {
  it('gives each track its label, and why one cannot be played', () => {
    expect(audioChoices(TRACKS, 1, null)).toEqual([
      { track: 1, label: trackLabel(TRACKS[0]!), checked: true, playable: true, why: undefined, mark: null },
      { track: 2, label: trackLabel(TRACKS[1]!), checked: false, playable: false, why: "Lumen isn't supported", mark: null },
    ]);
  });

  it('marks only the playing track, by how it is decoded', () => {
    const marks = (part: 'full' | 'core' | 'plain', description: string) => audioChoices(TRACKS, 1, { part, description }).map((c) => c.mark);
    expect(marks('core', 'Dolby TrueHD, Dolby Digital core, 5.1')).toEqual(['core', null]);
    expect(marks('full', 'Dolby TrueHD, lossless, 7.1')).toEqual(['lossless', null]);
    expect(marks('full', 'DTS-HD High Resolution, 7.1')).toEqual([null, null]);
    expect(marks('plain', 'Dolby Digital (AC-3), 5.1')).toEqual([null, null]);
    expect(audioChoices(TRACKS, null, { part: 'core', description: '' }).map((c) => c.mark)).toEqual([null, null]);
  });
});

describe('levelAudioChoices', () => {
  it("gives the original's tracks by their own labels, the current one checked, all playable and unmarked", () => {
    const tracks = [
      { number: 1, language: 'jpn', label: 'Japanese' },
      { number: 2, language: 'eng', label: 'English' },
    ];
    expect(levelAudioChoices(tracks, 2)).toEqual([
      { track: 1, label: 'Japanese', checked: false, playable: true, why: undefined, mark: null },
      { track: 2, label: 'English', checked: true, playable: true, why: undefined, mark: null },
    ]);
  });
});
