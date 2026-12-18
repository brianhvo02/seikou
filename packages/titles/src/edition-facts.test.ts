// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { DiscEvidence } from './disc-evidence';
import { languagesOf, publisherOf, regionOf, setOf } from './edition-facts';

const ev = (path: string, more: Partial<DiscEvidence> = {}): DiscEvidence => ({
  discId: path,
  path,
  fingerprint: null,
  discTitles: [],
  segments: path.split('/').slice(1),
  catalogueNumbers: [],
  playlists: [],
  dynamicRange: null,
  languages: null,
  ...more,
});

describe('setOf', () => {
  const cases: [string, string, string][] = [
    ['a volume inside a volume range folder', 'media1/Paper Kite/Paper Kite Vol.1-6/Paper Kite Vol.3', 'Paper Kite/Paper Kite Vol.1-6'],
    ['a numbered disc under a season folder', 'media1/Paper Kite S2/Disc 3', 'Paper Kite S2'],
    ['a flat volume', 'media1/Paper Kite Vol.4', 'Paper Kite Vol.4'],
    ['a box of boxes', 'media1/KILN BOX/KILN BOX 2/KILN_LABEL_1', 'KILN BOX'],
    ['a volume folder under the show', 'media1/Paper Kite/Paper Kite Vol.2', 'Paper Kite'],
    ['a volume label folder under the show', 'media1/Paper Kite/PAPER_KITE_VOL_2', 'Paper Kite'],
    ['a disc folder under the show', 'media1/Paper Kite/Disc 2', 'Paper Kite'],
    ['a sub-folder under a volume', 'media1/Paper Kite/Vol.2/Main Disc', 'Paper Kite'],
    ['a BDROM under a volume in a range folder', 'media1/Paper Kite Vol.1-6/Paper Kite Vol.2/BDROM', 'Paper Kite Vol.1-6'],
    ['a volume in a range folder', 'media1/Paper Kite Vol.1-6/Paper Kite Vol.2', 'Paper Kite Vol.1-6'],
    ['a catalogue-named disc in a range folder', 'media1/Paper Kite Vol.1-6/ABCD-1234', 'Paper Kite Vol.1-6'],
    ['a box folder with labelled discs', 'media1/KILN BOX 1/KILN_LABEL_2', 'KILN BOX 1'],
    ['a box folder with labelled discs under the show', 'media1/Paper Kite/KILN BOX 1/KILN_LABEL_2', 'Paper Kite'],
    ['a disc folder under a volume folder', 'media1/Vol.2/Disc 1', 'Vol.2'],
    ['a flat disc with no number', 'media1/Lantern Road/BDROM', 'Lantern Road/BDROM'],
    ['an ISO under the show', 'media1/Paper Kite/Paper Kite Vol.3.iso', 'Paper Kite'],
    ['an ISO at the top', 'media1/Paper Kite Vol.3.iso', 'Paper Kite Vol.3.iso'],
  ];
  for (const [name, path, expected] of cases) it(`${name}: ${path}`, () => expect(setOf(ev(path))).toBe(expected));

  it('puts two releases side by side under one show folder in one set (the editions sorter splits them by disc collision or episode overlap)', () => {
    expect(setOf(ev('m/Paper Kite/Paper Kite US Disc 1'))).toBe(setOf(ev('m/Paper Kite/Paper Kite JP Vol.1')));
  });

  it('gives sibling volumes one set and top-level volumes one each', () => {
    expect(setOf(ev('m/Paper Kite/Paper Kite Vol.1'))).toBe(setOf(ev('m/Paper Kite/Paper Kite Vol.2')));
    expect(setOf(ev('m/Paper Kite Vol.1'))).not.toBe(setOf(ev('m/Paper Kite Vol.2')));
  });
});

describe('regionOf', () => {
  it('is Japan for a known Japanese prefix', () => {
    expect(regionOf([ev('m/a', { catalogueNumbers: ['TCBD-0567'], discTitles: [{ lang: 'eng', name: 'x' }] })])).toBe('JP');
  });
  it('is Japan when the only title language is jpn', () => {
    expect(regionOf([ev('m/a', { discTitles: [{ lang: 'jpn', name: 'x' }] })])).toBe('JP');
  });
  it('is US for eng-only titles with no Japanese prefix', () => {
    expect(regionOf([ev('m/a', { discTitles: [{ lang: 'eng', name: 'x' }] }), ev('m/b', { discTitles: [{ lang: 'eng', name: 'y' }] })])).toBe('US');
  });
  it('is null for mixed languages, an unknown prefix or no evidence', () => {
    expect(regionOf([ev('m/a', { discTitles: [{ lang: 'eng', name: 'x' }, { lang: 'jpn', name: 'y' }] })])).toBeNull();
    expect(regionOf([ev('m/a', { catalogueNumbers: ['ZZZZ-1234'], discTitles: [{ lang: 'eng', name: 'x' }, { lang: 'fra', name: 'y' }] })])).toBeNull();
    expect(regionOf([])).toBeNull();
    expect(regionOf([ev('m/a')])).toBeNull();
  });
});

describe('regionOf with a country tag in a folder name', () => {
  const eng = { discTitles: [{ lang: 'eng', name: 'x' }] };
  it('reads a bracketed or dotted tag before the title languages', () => {
    expect(regionOf([ev('m/[BDMV] Lantern Road [JP]', eng)])).toBe('JP');
    expect(regionOf([ev('m/Lantern Road (JPN)/DISC1', eng)])).toBe('JP');
    expect(regionOf([ev('m/Lantern.Road.1998.JPN.1080p.Blu-ray', eng)])).toBe('JP');
    expect(regionOf([ev('m/Lantern.Road.1998.USA.Blu-ray', { discTitles: [{ lang: 'jpn', name: 'x' }] })])).toBe('US');
    expect(regionOf([ev('m/Lantern Road [UK]')])).toBe('GB');
    expect(regionOf([ev('m/Lantern_Road_GER_BD')])).toBe('DE');
  });
  it('reads no tag from a word of the title, a tag among others in a group, or lower case', () => {
    expect(regionOf([ev('m/JUST THE TWO OF US', eng)])).toBe('US');
    expect(regionOf([ev('m/Postcards from JP', { discTitles: [{ lang: 'fra', name: 'x' }] })])).toBeNull();
    expect(regionOf([ev('m/Lantern Road [jp]', { discTitles: [{ lang: 'fra', name: 'x' }] })])).toBeNull();
  });
  it('gives way when the folders name two countries, and to a Japanese catalogue number', () => {
    expect(regionOf([ev('m/Lantern Road [JP+US]', eng)])).toBe('US');
    expect(regionOf([ev('m/Lantern Road [JP]/a', eng), ev('m/Lantern Road [US]/b', eng)])).toBe('US');
    expect(regionOf([ev('m/Lantern Road [US]', { catalogueNumbers: ['TCBD-0567'] })])).toBe('JP');
  });
});

describe('regionOf with the main title\'s languages', () => {
  const eng = { discTitles: [{ lang: 'eng', name: 'x' }] };
  const langs = (audio: string[], subtitles: string[]) => ({ languages: { audio, subtitles } });
  it('is Japan for Japanese subtitles on discs of Japanese and English alone', () => {
    expect(regionOf([ev('m/a', { ...eng, ...langs(['eng', 'jpn'], ['jpn', 'eng']) })])).toBe('JP');
    expect(regionOf([ev('m/a', langs(['jpn'], ['jpn']))])).toBe('JP');
    expect(regionOf([ev('m/a', { ...eng, ...langs(['eng'], []) }), ev('m/b', { ...eng, ...langs(['eng'], ['jpn']) })])).toBe('JP');
  });
  it('is US for English with French or Spanish and nothing else', () => {
    expect(regionOf([ev('m/a', langs(['eng', 'eng', 'fra', 'spa'], ['eng', 'fra', 'spa']))])).toBe('US');
    expect(regionOf([ev('m/a', langs(['eng'], ['eng', 'spa']))])).toBe('US');
  });
  it('reads no country from Japanese audio alone, English alone or a wider set', () => {
    expect(regionOf([ev('m/a', langs(['jpn', 'eng'], ['eng']))])).toBeNull();
    expect(regionOf([ev('m/a', langs(['eng'], ['eng']))])).toBeNull();
    expect(regionOf([ev('m/a', langs(['eng', 'fra', 'deu', 'ita', 'spa'], ['eng', 'fra', 'deu']))])).toBeNull();
    // a disc made for many countries carries Japanese among the rest
    expect(regionOf([ev('m/a', langs(['eng', 'fra', 'spa', 'jpn'], ['eng', 'fra', 'spa', 'jpn']))])).toBeNull();
    expect(regionOf([ev('m/a', langs(['eng', 'deu', 'fra', 'jpn'], ['eng', 'deu', 'fra', 'jpn']))])).toBeNull();
    expect(regionOf([ev('m/a', { ...eng, ...langs(['jpn', 'eng'], ['eng']) })])).toBe('US');
  });
  it('gives way to a folder tag and a Japanese catalogue number', () => {
    expect(regionOf([ev('m/Lantern Road [UK]', langs(['eng'], ['jpn']))])).toBe('GB');
    expect(regionOf([ev('m/a', { catalogueNumbers: ['TCBD-0567'], ...langs(['eng', 'fra'], ['eng', 'fra']) })])).toBe('JP');
  });
});

describe('publisherOf', () => {
  it('names the publisher of the first known prefix', () => {
    expect(publisherOf(['ZZZZ-1', 'KAXA-1', 'PCXE-1234'])).toBe('Pony Canyon');
    expect(publisherOf(['TBR-12345'])).toBe('Toho');
  });
  it('is null for a known prefix with no verified publisher, and region is still Japan', () => {
    expect(publisherOf(['KAXA-1234'])).toBeNull();
    expect(regionOf([ev('m/a', { catalogueNumbers: ['KAXA-1234'] })])).toBe('JP');
  });
  it('is null for none or unknown ones', () => {
    expect(publisherOf([])).toBeNull();
    expect(publisherOf(['ZZZZ-1234', 'toString-1', 'ZZZ'])).toBeNull();
  });
});

describe('languagesOf', () => {
  it('is the union in first-seen order, skipping discs with none read', () => {
    const a = ev('m/a', { languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] } });
    const b = ev('m/b', { languages: { audio: ['eng', 'fra'], subtitles: ['jpn', 'eng'] } });
    expect(languagesOf([a, ev('m/c'), b])).toEqual({ audio: ['jpn', 'eng', 'fra'], subtitles: ['eng', 'jpn'] });
  });
  it('counts the two ISO 639-2 forms of a language as one, in the terminology form', () => {
    const a = ev('m/a', { languages: { audio: ['jpn', 'fre'], subtitles: ['GER'] } });
    const b = ev('m/b', { languages: { audio: ['fra'], subtitles: ['deu', 'tib'] } });
    expect(languagesOf([a, b])).toEqual({ audio: ['jpn', 'fra'], subtitles: ['deu', 'bod'] });
  });
});
