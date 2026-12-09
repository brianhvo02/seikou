// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { loadPlaylist } from '../../src/disc/playlist';
import { selectAudio } from '../../src/plan/audio-streams';
import {
  defaultFirstAudioNames,
  isOldDefaultName,
  labelFirstDisc,
  labelledName,
  relabelSecondPgsName,
  secondAudioName,
  signsStreamIndex,
  unlabelFirstDisc,
} from '../../src/remux/track-names';
import { fx } from '../paths';

describe('track names', () => {
  it('labels a name', () => {
    expect(labelledName('USBD', 'English Dub')).toBe('[USBD] English Dub');
    expect(labelledName('USBD', 'Signs & Songs')).toBe('[USBD] Signs & Songs');
  });
  it('names further streams in the first stream language as commentaries', () => {
    const jpn = { language: 'jpn' };
    expect(defaultFirstAudioNames('JPBD', [jpn, jpn, jpn, jpn])).toEqual([
      '[JPBD] Original Audio',
      '[JPBD] Cast Commentary',
      '[JPBD] Staff Commentary',
      '[JPBD] Commentary 3',
    ]);
  });
  it('names a stream in another language by its language, not as a commentary', () => {
    const [jpn, eng, fra] = [{ language: 'jpn' }, { language: 'eng' }, { language: 'fra' }];
    expect(defaultFirstAudioNames('JPBD', [jpn, eng, jpn, eng, fra, jpn])).toEqual([
      '[JPBD] Original Audio',
      '[JPBD] English Audio',
      '[JPBD] Cast Commentary',
      '[JPBD] English Audio 2',
      '[JPBD] French Audio',
      '[JPBD] Staff Commentary',
    ]);
    expect(defaultFirstAudioNames('JPBD', [jpn, { language: 'und' }])).toEqual(['[JPBD] Original Audio', '[JPBD] Unknown Audio']);
  });
  it('names the audio of a labelled disc whose first stream is English and second Japanese by language', async () => {
    const playlist = await loadPlaylist(fx('../fixtures/synthetic/disc-pair-us'), '00000');
    const audio = selectAudio(playlist, null, 1);
    expect(audio.map((a) => a.language)).toEqual(['eng', 'jpn']);
    const named = labelFirstDisc('USBD', { videoName: null, videoLanguage: 'und', audio, pgs: [] });
    expect(named.audio.map((a) => a.name)).toEqual(['[USBD] Original Audio', '[USBD] Japanese Audio']);
    expect(named.videoName).toBe('[USBD] Video');
  });
  it('knows an untyped name', () => {
    expect(isOldDefaultName('Japanese', 'jpn', 'audio')).toBe(true);
    expect(isOldDefaultName('', 'und', 'audio')).toBe(true);
    expect(isOldDefaultName('Main', 'jpn', 'audio')).toBe(false);
    expect(isOldDefaultName('Japanese (disc)', 'jpn', 'pgs')).toBe(true);
    expect(isOldDefaultName('Unknown (disc)', 'und', 'pgs')).toBe(true);
    expect(isOldDefaultName('Japanese', 'jpn', 'pgs')).toBe(false);
    expect(isOldDefaultName('Video', 'jpn', 'video')).toBe(true);
    expect(isOldDefaultName('Main', 'jpn', 'video')).toBe(false);
  });
  it("relabels the first disc's defaults saved under another label, keeping typed names", () => {
    const audio = [
      { name: '[OLD] Original Audio', language: 'jpn' },
      { name: '[OLD] Cast Commentary', language: 'jpn' },
      { name: '[OLD] Director', language: 'jpn' },
    ];
    const pgs = [
      { name: '[OLD] Subtitles', language: 'jpn' },
      { name: 'Japanese (disc)', language: 'jpn' },
      { name: '[OLD] Subtitles', language: 'eng' },
    ];
    const named = labelFirstDisc('JPBD', { videoName: '[OLD] Video', videoLanguage: 'jpn', audio, pgs });
    expect(named.videoName).toBe('[JPBD] Video');
    expect(named.audio.map((a) => a.name)).toEqual(['[JPBD] Original Audio', '[JPBD] Cast Commentary', '[OLD] Director']);
    expect(named.pgs.map((t) => t.name)).toEqual(['[JPBD] Subtitles', '[JPBD] Subtitles 2', '[JPBD] Subtitles']);
    // A default of another place is a name the user chose: the second stream saved as the first's default is kept.
    expect(labelFirstDisc('JPBD', { videoName: null, videoLanguage: 'und', audio: [audio[0]!, { name: '[OLD] Original Audio', language: 'jpn' }], pgs: [] }).audio[1]!.name).toBe('[OLD] Original Audio');
  });
  it("names a second disc's audio: the default for an empty name or the default under another label", () => {
    expect(secondAudioName('USBD', '', 'eng', 1)).toBe('[USBD] English Dub');
    expect(secondAudioName('USBD', '', 'eng', 2)).toBe('[USBD] English Audio 2');
    expect(secondAudioName('USBD', '', 'und', 1)).toBe('[USBD] Unknown Audio');
    expect(secondAudioName('USBD', '[OLD] English Dub', 'eng', 1)).toBe('[USBD] English Dub');
    expect(secondAudioName('USBD', '[OLD] English Dub', 'eng', 2)).toBe('[OLD] English Dub');
    expect(secondAudioName('USBD', 'Dub', 'eng', 1)).toBe('Dub');
  });
  it("relabels a second disc's PGS default saved under another label", () => {
    expect(relabelSecondPgsName('USBD', '[OLD] Signs & Songs')).toBe('[USBD] Signs & Songs');
    expect(relabelSecondPgsName('USBD', '[OLD] Full Subtitles')).toBe('[USBD] Full Subtitles');
    expect(relabelSecondPgsName('USBD', '[OLD] Subtitles 2')).toBe('[USBD] Subtitles 2');
    expect(relabelSecondPgsName('USBD', '[OLD] Karaoke')).toBe('[OLD] Karaoke');
    expect(relabelSecondPgsName('USBD', 'Signs & Songs')).toBe('Signs & Songs');
  });
  it('finds the signs stream', () => {
    expect(signsStreamIndex([22, 3])).toBe(1);
    expect(signsStreamIndex([3, 22])).toBe(0);
    expect(signsStreamIndex([10, 8])).toBeNull();
    expect(signsStreamIndex([10])).toBeNull();
  });
});

describe('unlabelFirstDisc', () => {
  it("reads a labelled default as the unlabelled disc's default and keeps every other name", () => {
    const out = unlabelFirstDisc({
      videoName: '[JPBD] Video',
      audio: [
        { name: '[JPBD] Original Audio', language: 'jpn' },
        { name: '[JPBD] Commentary 3', language: 'jpn' },
        { name: '[JPBD] English Audio 2', language: 'eng' },
        { name: '[JPBD] Original Audio', language: 'und' },
        { name: '[JPBD] Starfall', language: 'eng' },
        { name: 'Japanese', language: 'jpn' },
      ],
      pgs: [
        { name: '[JPBD] Subtitles 2', language: 'jpn' },
        { name: '[JPBD] Signs', language: 'eng' },
      ],
    });
    expect(out.videoName).toBe('');
    expect(out.audio.map((a) => a.name)).toEqual(['Japanese', 'Japanese', 'English', '', '[JPBD] Starfall', 'Japanese']);
    expect(out.pgs.map((g) => g.name)).toEqual(['Japanese (disc)', '[JPBD] Signs']);
    expect(unlabelFirstDisc({ videoName: null, audio: [], pgs: [] }).videoName).toBeNull();
    expect(unlabelFirstDisc({ videoName: 'Video', audio: [], pgs: [] }).videoName).toBe('Video');
  });
});
