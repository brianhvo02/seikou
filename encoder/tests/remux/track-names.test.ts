// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { defaultFirstAudioNames, isOldDefaultName, labelledName, signsStreamIndex } from '../../src/remux/track-names';

describe('track names', () => {
  it('labels a name', () => {
    expect(labelledName('USBD', 'English Dub')).toBe('[USBD] English Dub');
    expect(labelledName('USBD', 'Signs & Songs')).toBe('[USBD] Signs & Songs');
  });
  it('names the first disc audio by its place', () => {
    const jpn = { language: 'jpn' };
    expect(defaultFirstAudioNames('JPBD', [jpn, jpn, jpn, jpn])).toEqual([
      '[JPBD] Original Audio',
      '[JPBD] Cast Commentary',
      '[JPBD] Staff Commentary',
      '[JPBD] Commentary 3',
    ]);
  });
  it('knows an untyped name', () => {
    expect(isOldDefaultName('Japanese', 'jpn', 'audio')).toBe(true);
    expect(isOldDefaultName('Main', 'jpn', 'audio')).toBe(false);
    expect(isOldDefaultName('Japanese (disc)', 'jpn', 'pgs')).toBe(true);
    expect(isOldDefaultName('Japanese', 'jpn', 'pgs')).toBe(false);
    expect(isOldDefaultName('Video', 'jpn', 'video')).toBe(true);
    expect(isOldDefaultName('Main', 'jpn', 'video')).toBe(false);
  });
  it('finds the signs stream', () => {
    expect(signsStreamIndex([22, 3])).toBe(1);
    expect(signsStreamIndex([3, 22])).toBe(0);
    expect(signsStreamIndex([10, 8])).toBeNull();
    expect(signsStreamIndex([10])).toBeNull();
  });
});
