// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { EditionSummary } from '@seikou/nas/nas-api';
import { EditionReloadError, editionError, editionLanguages, editionPickFailure, hasEditions, languageName, originalLanguage, pickKey } from './edition-model';
import { NasHttpError } from './nas-client';

describe('editionLanguages', () => {
  it('reads the codes as plain words, whatever order the discs list them in', () => {
    // an AniList title's original is Japanese
    const anime = originalLanguage('anilist:900', []);
    expect(anime).toBe('jpn');
    expect(editionLanguages({ audio: ['eng', 'jpn'], subtitles: ['eng'] }, anime)).toBe('English dub, English subs');
    expect(editionLanguages({ audio: ['jpn', 'eng'], subtitles: ['eng'] }, anime)).toBe('English dub, English subs');
    expect(editionLanguages({ audio: ['jpn'], subtitles: [] }, anime)).toBe('Japanese only');
    expect(editionLanguages({ audio: ['jpn'], subtitles: ['jpn'] }, anime)).toBe('Japanese only');
    expect(editionLanguages({ audio: ['jpn', 'eng', 'fra'], subtitles: ['eng', 'fra'] }, anime)).toBe('English and French dubs, English and French subs');
    expect(editionLanguages({ audio: ['jpn'], subtitles: ['eng', 'und'] }, anime)).toBe('Japanese audio, English subs');
    expect(editionLanguages({ audio: ['eng'], subtitles: ['eng'] }, anime)).toBe('English only');
    expect(editionLanguages({ audio: ['eng', 'fra'], subtitles: [] }, anime)).toBe('English and French audio');
    expect(editionLanguages({ audio: [], subtitles: [] }, anime)).toBe('');
    expect(editionLanguages({ audio: ['und'], subtitles: ['eng'] }, anime)).toBe('English subs');
  });

  it("takes another title's original from the preferred edition's first audio", () => {
    const ed = (audio: string[], preferred: boolean): EditionSummary => ({
      key: audio.join(), label: '', region: null, publisher: null, catalogueNumbers: [], languages: { audio, subtitles: [] }, discCount: 1, preferred, shown: false,
    });
    const original = originalLanguage('tmdb-tv:5', [ed(['fra', 'eng'], false), ed(['und', 'eng', 'fra'], true)]);
    expect(original).toBe('eng');
    expect(editionLanguages({ audio: ['fra', 'eng'], subtitles: ['fra'] }, original)).toBe('French dub, French subs');
    expect(originalLanguage('own:x', [])).toBeNull();
    // unknown original: the edition's first audio
    expect(editionLanguages({ audio: ['jpn', 'xho'], subtitles: [] }, null)).toBe('xho dub');
  });

  it('reads the two ISO 639-2 forms of a language as one', () => {
    expect(editionLanguages({ audio: ['jpn', 'fre', 'fra'], subtitles: ['FRE', 'fra', 'ger', 'deu'] }, 'jpn')).toBe('French dub, French and German subs');
    expect(editionLanguages({ audio: ['ger', 'deu'], subtitles: ['deu'] }, null)).toBe('German only');
    // an original read from one edition's form matches another's
    const ed = (audio: string[], preferred: boolean): EditionSummary => ({
      key: audio.join(), label: '', region: null, publisher: null, catalogueNumbers: [], languages: { audio, subtitles: [] }, discCount: 1, preferred, shown: false,
    });
    const original = originalLanguage('tmdb-movie:7', [ed(['fre'], true)]);
    expect(editionLanguages({ audio: ['fra', 'eng'], subtitles: ['eng'] }, original)).toBe('English dub, English subs');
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

describe('hasEditions and EditionReloadError', () => {
  it('counts two or more editions', () => {
    const season = (n: number) => ({ editions: Array.from({ length: n }, () => ({})) }) as never;
    expect([0, 1, 2, 3].map((n) => hasEditions(season(n)))).toEqual([false, false, true, true]);
  });
  it('says the title did not reload', () => {
    expect(new EditionReloadError(new Error('offline')).message).toBe('Your edition is saved, but the title couldn’t reload. offline');
  });
});

describe('editionPickFailure', () => {
  it('says a saved pick did not reload, and else that the edition could not be changed', () => {
    expect(editionPickFailure(new EditionReloadError(new Error('Lost.')))).toBe('Your edition is saved, but the title couldn’t reload. Lost.');
    expect(editionPickFailure(new Error('No.'))).toBe('The edition couldn’t be changed. No.');
  });
});
