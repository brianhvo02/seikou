// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { discLanguageMarks } from './language-model';

describe('discLanguageMarks', () => {
  it('lists audio languages, then subtitle-only ones, each once and marked', () => {
    expect(discLanguageMarks({ audio: ['jpn', 'eng'], subtitles: ['eng'] })).toEqual({
      shown: [
        { code: 'jpn', name: 'Japanese', audio: true, subtitles: false },
        { code: 'eng', name: 'English', audio: true, subtitles: true },
      ],
      more: 0,
    });
  });

  it('shows four and counts the rest', () => {
    const m = discLanguageMarks({ audio: ['jpn', 'eng', 'ger', 'fre'], subtitles: ['eng', 'ger', 'fre', 'ita', 'spa', 'dut', 'swe', 'nor', 'dan', 'fin'] });
    expect(m.shown.map((l) => l.code)).toEqual(['jpn', 'eng', 'ger', 'fre']);
    expect(m.more).toBe(7);
  });

  it('shows a language listed twice once', () => {
    expect(discLanguageMarks({ audio: [], subtitles: ['eng', 'ENG'] }).shown).toEqual([{ code: 'eng', name: 'English', audio: false, subtitles: true }]);
  });

  it('counts the two three-letter forms of a language as one', () => {
    expect(discLanguageMarks({ audio: ['fra'], subtitles: ['FRE'] }).shown).toEqual([{ code: 'fre', name: 'French', audio: true, subtitles: true }]);
  });

  it('shows nothing for codes that name no language, or no languages', () => {
    for (const l of [{ audio: ['und'], subtitles: [] }, null, undefined]) expect(discLanguageMarks(l)).toEqual({ shown: [], more: 0 });
  });
});
