import { describe, expect, it } from 'vitest';
import { languageName, subtitleLabel, trackLabel } from './language';

describe('languageName', () => {
  it('names ISO 639-2 codes, including bibliographic variants', () => {
    expect(['jpn', 'eng', 'fre', 'fra', 'ger', 'chi'].map(languageName)).toEqual(['Japanese', 'English', 'French', 'French', 'German', 'Chinese']);
  });

  it('returns empty for missing or undetermined, and the raw code when unknown', () => {
    expect([languageName(''), languageName('und'), languageName('qqq'), languageName('1x!')]).toEqual(['', '', 'qqq', '1x!']);
  });
});

describe('trackLabel', () => {
  it('reads number, language, codec and channels', () => {
    expect(trackLabel({ index: 2, codec: 'DTS-HD Master Audio', language: 'eng', channels: 'multichannel', playable: true })).toBe('2. English · DTS-HD Master Audio (multichannel)');
    expect(trackLabel({ index: 1, codec: 'LPCM', language: '', channels: '', playable: true })).toBe('1. Unknown language · LPCM');
  });
});

describe('names a disc or an encode gives its tracks', () => {
  it('puts an audio track\u2019s name before its language', () => {
    expect(trackLabel({ index: 2, codec: 'Dolby Digital', language: 'jpn', channels: '', playable: true, name: 'Surround' })).toBe('2. Surround · Japanese · Dolby Digital');
    expect(trackLabel({ index: 1, codec: 'Opus', language: '', channels: 'stereo', playable: true, name: 'Commentary' })).toBe('1. Commentary · Opus (stereo)');
  });

  it('labels a subtitle track by its name and language, its language, or its number', () => {
    expect(subtitleLabel({ index: 1, language: 'eng', name: 'Captions' })).toBe('Captions · English');
    expect(subtitleLabel({ index: 1, language: '', name: 'Captions' })).toBe('Captions');
    expect(subtitleLabel({ index: 2, language: 'jpn' })).toBe('Japanese');
    expect(subtitleLabel({ index: 3, language: '' })).toBe('Subtitles 3');
  });
});
