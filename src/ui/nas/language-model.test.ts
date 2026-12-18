// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { discLanguageMarks, languageChips } from './language-model';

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
    expect(m.shown.map((l) => l.code)).toEqual(['jpn', 'eng', 'deu', 'fra']);
    expect(m.more).toBe(7);
  });

  it('shows a language listed twice once', () => {
    expect(discLanguageMarks({ audio: [], subtitles: ['eng', 'ENG'] }).shown).toEqual([{ code: 'eng', name: 'English', audio: false, subtitles: true }]);
  });

  it('counts the two three-letter forms of a language as one', () => {
    expect(discLanguageMarks({ audio: ['fra'], subtitles: ['FRE'] }).shown).toEqual([{ code: 'fra', name: 'French', audio: true, subtitles: true }]);
  });

  it('folds every bibliographic code the filters fold, Tibetan and Maori too', () => {
    expect(discLanguageMarks({ audio: ['tib', 'mao'], subtitles: ['bod', 'MRI'] }).shown.map((l) => [l.code, l.audio, l.subtitles])).toEqual([
      ['bod', true, true],
      ['mri', true, true],
    ]);
  });

  it('shows nothing for codes that name no language, or no languages', () => {
    for (const l of [{ audio: ['und'], subtitles: [] }, null, undefined]) expect(discLanguageMarks(l)).toEqual({ shown: [], more: 0 });
  });
});

describe('languageChips', () => {
  const brief = (l: Parameters<typeof languageChips>[0]) => languageChips(l).map((c) => `${c.code} ${c.kind}`);

  it('gives audio chips, then subtitle chips, as two-letter codes with full labels', () => {
    const chips = languageChips({ audio: ['jpn', 'eng'], subtitles: ['eng', 'ger', 'fra'] });
    expect(chips.map((c) => `${c.code} ${c.kind}`)).toEqual(['JA audio', 'EN audio', 'EN subtitles', 'DE subtitles', 'FR subtitles']);
    expect(chips[0]!.label).toBe('Japanese: audio');
    expect(chips[4]!.label).toBe('French: subtitles');
  });

  it('counts the two three-letter forms of a language as one', () => {
    expect(brief({ audio: ['fre'], subtitles: ['fra', 'FRE'] })).toEqual(['FR audio', 'FR subtitles']);
  });

  it('shows one chip per language for each pair of forms, as the filter picker lists one value', () => {
    expect(brief({ audio: ['ger', 'deu', 'chi', 'zho'], subtitles: ['tib', 'bod', 'mao', 'mri', 'cze', 'ces'] }))
      .toEqual(['DE audio', 'ZH audio', 'BOD subtitles', 'MRI subtitles', 'CS subtitles']);
  });

  it('keeps the three-letter code of a language with no two-letter one', () => {
    expect(brief({ audio: ['tlh'], subtitles: [] })).toEqual(['TLH audio']);
  });

  it('gives no chips for codes that name no language, or no languages', () => {
    for (const l of [null, undefined, { audio: ['und'], subtitles: ['zxx'] }]) expect(languageChips(l)).toEqual([]);
  });

  it('marks every language when there is no limit', () => {
    const m = discLanguageMarks({ audio: ['jpn', 'eng', 'ger', 'fre'], subtitles: ['eng', 'ger', 'fre', 'ita', 'spa', 'dut', 'swe', 'nor', 'dan', 'fin'] }, Infinity);
    expect(m.shown).toHaveLength(11);
    expect(m.more).toBe(0);
  });
});
