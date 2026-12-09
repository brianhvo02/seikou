// SPDX-License-Identifier: LGPL-3.0-or-later
// The app's Details page shows the remux's default names without importing the backend (it needs Node): its copies
// of the naming rules must give the same strings.
import { describe, expect, it } from 'vitest';
import { languageName } from '../../src/plan/language-name';
import { firstAudioParts, firstPgsParts, labelledName, secondAudioPart } from '../../src/remux/track-names';
import * as page from '../../web/src/metadata/metadata-model';

const CODES = ['jpn', 'eng', 'fra', 'und', 'mul', 'zxx', 'qaa', 'xx1'];

describe('default names, page and backend', () => {
  it('name languages alike', () => {
    for (const code of CODES) expect(page.trackLanguageName(code), code).toBe(languageName(code));
    expect(page.defaultPgsName('und')).toBe(`${languageName('und')} (disc)`);
    expect(page.defaultPgsName('und')).toBe('Unknown (disc)');
  });

  it("name the first disc's audio and PG streams alike", () => {
    const lists = [
      ['jpn'],
      ['jpn', 'jpn', 'jpn', 'jpn', 'jpn'],
      ['eng', 'jpn'],
      ['jpn', 'eng', 'jpn', 'eng', 'und', 'jpn'],
      ['und', 'und', 'fra'],
    ].map((l) => l.map((language) => ({ language })));
    for (const list of lists) {
      expect(page.firstAudioParts(list)).toEqual(firstAudioParts(list));
      expect(page.firstPgsParts(list)).toEqual(firstPgsParts(list));
    }
  });

  it("name the second disc's audio alike", () => {
    for (const code of CODES) for (const nth of [1, 2, 3]) {
      expect(page.secondAudioPart(code, nth)).toBe(secondAudioPart(code, nth));
      expect(page.defaultSecondAudioName('USBD', code, nth)).toBe(labelledName('USBD', secondAudioPart(code, nth)));
    }
    expect(page.labelledName('JPBD', 'Video')).toBe(labelledName('JPBD', 'Video'));
  });
});
