// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { editionError, editionLanguages, languageName, pickKey } from './edition-model';
import { NasHttpError } from './nas-client';

describe('editionLanguages', () => {
  it('reads the codes as plain words', () => {
    expect(editionLanguages({ audio: ['jpn'], subtitles: [] })).toBe('Japanese only');
    expect(editionLanguages({ audio: ['jpn'], subtitles: ['jpn'] })).toBe('Japanese only');
    expect(editionLanguages({ audio: ['jpn', 'eng'], subtitles: ['eng'] })).toBe('English dub, English subs');
    expect(editionLanguages({ audio: ['jpn', 'eng', 'fra'], subtitles: ['eng', 'fra'] })).toBe('English and French dubs, English and French subs');
    expect(editionLanguages({ audio: ['jpn'], subtitles: ['eng', 'und'] })).toBe('Japanese audio, English subs');
    expect(editionLanguages({ audio: ['jpn', 'xho'], subtitles: [] })).toBe('xho dub');
    expect(editionLanguages({ audio: [], subtitles: [] })).toBe('');
    expect(editionLanguages({ audio: ['und'], subtitles: ['eng'] })).toBe('English subs');
  });

  it('names common codes and keeps the rest', () => {
    expect(languageName('ger')).toBe('German');
    expect(languageName('qaa')).toBe('qaa');
  });
});

describe('pickKey and editionError', () => {
  const ed = { key: 'set:us', label: 'US', region: 'US', publisher: null, catalogueNumbers: [], languages: { audio: [], subtitles: [] }, discCount: 2, preferred: false, shown: false };
  it('sends null for the preferred edition', () => {
    expect(pickKey(ed)).toBe('set:us');
    expect(pickKey({ ...ed, preferred: true })).toBeNull();
  });
  it('says a merge cycle plainly', () => {
    expect(editionError(new NasHttpError(409, 'merge-cycle'), { from: 'US', into: 'Japan' })).toBe('That merge would go in a circle: Japan is already merged into US. Undo that merge first.');
    expect(editionError(new Error('offline'))).toBe('offline');
  });
});
