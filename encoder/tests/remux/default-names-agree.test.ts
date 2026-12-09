// SPDX-License-Identifier: LGPL-3.0-or-later
// The app's Details page shows the remux's default names without importing the backend (it needs Node): its copies
// of the naming rules must give the same strings.
import { describe, expect, it } from 'vitest';
import { languageName } from '../../src/plan/language-name';
import { firstAudioParts, firstPgsParts, labelFirstDisc, labelledName, secondAudioPart, unlabelFirstDisc } from '../../src/remux/track-names';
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

  it("agree on the remux's names of the first disc's tracks and on which names are labelled defaults", () => {
    const names = ['', 'Video', 'Japanese', 'English', 'Unknown', 'Japanese (disc)', 'Unknown (disc)', '[JPBD] Video', '[OLD] Original Audio', '[OLD] Cast Commentary', '[OLD] Commentary 4', '[OLD] English Audio 2', '[OLD] Subtitles 2', '[OLD] Typed', 'Typed'];
    const languages = ['jpn', 'jpn', 'eng', 'und'];
    for (const name of names) {
      const audio = languages.map((language, i) => ({ pid: 0x1100 + i, name, language, included: true }));
      const pgs = languages.map((language, i) => ({ pid: 0x1200 + i, name, language, included: true }));
      const draft = { video: { name, language: 'und' }, audio, pgs };
      const backend = labelFirstDisc('JPBD', { videoName: name, videoLanguage: 'und', audio, pgs });
      const shown = page.remuxFirstDiscNames('JPBD', draft);
      expect(shown.video ?? name, name).toBe(backend.videoName);
      expect(audio.map((a) => shown.audio.get(a.pid) ?? a.name), name).toEqual(backend.audio.map((a) => a.name));
      expect(pgs.map((g) => shown.pgs.get(g.pid) ?? g.name), name).toEqual(backend.pgs.map((g) => g.name));
      const plain = unlabelFirstDisc({ videoName: name, audio, pgs });
      expect(page.isLabelledFirstDiscDefault(name, 'video'), name).toBe(plain.videoName !== name);
      expect(page.isLabelledFirstDiscDefault(name, 'audio'), name).toBe(plain.audio[0]!.name !== name);
      expect(page.isLabelledFirstDiscDefault(name, 'pgs'), name).toBe(plain.pgs[0]!.name !== name);
    }
  });
});
