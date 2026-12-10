// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { SecondChoice } from '../api-types';
import {
  copyTracksToAll,
  defaultMetadata,
  defaultTrackName,
  episodeChapterNames,
  firstChapters,
  languageName,
  mergeDefaults,
  move,
  withChapterNames,
  withUserEdit,
  type MetadataDraft,
} from './metadata-model';

describe('defaultMetadata', () => {
  it('defaultMetadata follows the spec', () => {
    const draft = defaultMetadata({
      show: 'Lantern Harbor',
      episodes: [
        { index: 1, title: 'Arrival', chapterCount: 3 },
        { index: 2, title: null, chapterCount: 2 },
      ],
      audio: [
        { pid: 0x1100, language: 'jpn' },
        { pid: 0x1101, language: '' },
      ],
      tracks: {
        1: [
          { name: 'English', kind: 'full', language: 'eng', group: 'GroupA', key: 'releases/tosho-1/10-t1.ass' },
          { name: 'Signs & Songs', kind: 'signs', language: 'eng', group: 'GroupA', key: 'releases/tosho-1/10-t2.ass' },
        ],
      },
    });
    const one = draft.episodes[1]!;
    expect(one.title).toBe('Lantern Harbor - 01 - Arrival');
    expect(one.episodeTitle).toBe('Arrival');
    expect(one.video).toEqual({ name: '', language: 'und' });
    expect(one.audio).toEqual([
      { pid: 0x1100, name: 'Japanese', language: 'jpn', included: true },
      { pid: 0x1101, name: '', language: 'und', included: true },
    ]);
    expect(one.chapters).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3']);
    expect(one.tracks.map((t) => [t.key, t.name, t.language, t.kind, t.included])).toEqual([
      ['releases/tosho-1/10-t1.ass', 'GroupA full', 'eng', 'full', true],
      ['releases/tosho-1/10-t2.ass', 'GroupA signs', 'eng', 'signs', true],
    ]);
    expect(draft.episodes[2]!.title).toBe('Lantern Harbor - 02');
    expect(draft.episodes[2]!.tracks).toEqual([]);
    expect(draft.edited.size).toBe(0);
  });

  it('drops a missing show and keeps the number', () => {
    const draft = defaultMetadata({ show: null, episodes: [{ index: 3, title: 'Fog', chapterCount: 1 }], audio: [], tracks: {} });
    expect(draft.episodes[3]!.title).toBe('03 - Fog');
  });

  it("subtitle default names follow each episode's release group", () => {
    const draft = defaultMetadata({
      show: null,
      episodes: [
        { index: 1, title: null, chapterCount: 1 },
        { index: 2, title: null, chapterCount: 1 },
      ],
      audio: [],
      tracks: {
        1: [{ name: 'English', kind: 'full', language: 'eng', group: 'GroupA', key: 'releases/tosho-1/10-t1.ass' }],
        2: [
          { name: 'English', kind: 'full', language: 'eng', group: 'GroupB', key: 'releases/tosho-2/10-t1.ass' },
          { name: 'Signs', kind: 'signs', language: 'eng', group: 'GroupB', key: 'releases/tosho-2/10-t2.ass' },
        ],
      },
    });
    expect(draft.episodes[1]!.tracks.map((t) => t.name)).toEqual(['GroupA full']);
    expect(draft.episodes[2]!.tracks.map((t) => t.name)).toEqual(['GroupB full', 'GroupB signs']);
  });

  it('names tracks of a release without a group by kind alone', () => {
    expect(defaultTrackName('', 'full')).toBe('full');
    expect(defaultTrackName('GroupB', 'signs')).toBe('GroupB signs');
  });

  it('reads language names in English and leaves unknown codes unnamed', () => {
    expect(languageName('jpn')).toBe('Japanese');
    expect(languageName('eng')).toBe('English');
    expect(languageName('und')).toBe('');
  });

  it('turns a language that is not three letters into und', () => {
    const draft = defaultMetadata({
      show: null,
      episodes: [{ index: 1, title: null, chapterCount: 0 }],
      audio: [{ pid: 1, language: 'JPN' }],
      tracks: { 1: [{ name: 'x', kind: 'full', language: 'en-US', group: 'GroupA' }] },
    });
    expect(draft.episodes[1]!.audio[0]!.language).toBe('jpn');
    expect(draft.episodes[1]!.tracks[0]!.language).toBe('und');
  });
});

describe('move', () => {
  it('moves an item forward and back', () => {
    expect(move(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(move(['a', 'b', 'c', 'd'], 3, 1)).toEqual(['a', 'd', 'b', 'c']);
  });

  it('answers a copy when nothing moves', () => {
    const list = ['a', 'b'];
    const same = move(list, 1, 1);
    expect(same).toEqual(list);
    expect(same).not.toBe(list);
  });

  it('keeps the target inside the list and ignores a source outside it', () => {
    expect(move(['a', 'b', 'c'], 0, 9)).toEqual(['b', 'c', 'a']);
    expect(move(['a', 'b', 'c'], 2, -1)).toEqual(['c', 'a', 'b']);
    expect(move(['a', 'b', 'c'], 5, 0)).toEqual(['a', 'b', 'c']);
  });
});

describe('chapter names from the episode info', () => {
  it('defaultMetadata names chapters by playlist chapter from the first chapter of each episode', () => {
    const draft = defaultMetadata({
      show: null,
      episodes: [
        { index: 1, title: null, chapterCount: 3, firstChapter: 1 },
        { index: 2, title: null, chapterCount: 3, firstChapter: 4 },
        { index: 3, title: null, chapterCount: 1 },
      ],
      audio: [],
      tracks: {},
      chapterNames: { '2': 'Opening', '4': 'Avant', '6': 'Preview', '7': 'Ending' },
    });
    expect(draft.episodes[1]!.chapters).toEqual(['Chapter 1', 'Opening', 'Chapter 3']);
    expect(draft.episodes[2]!.chapters).toEqual(['Avant', 'Chapter 2', 'Preview']);
    // without its first chapter an episode keeps the encoder's names
    expect(draft.episodes[3]!.chapters).toEqual(['Chapter 1']);
  });

  it('firstChapters reads each range of an episode list', () => {
    expect(firstChapters('1-3,4-6')).toEqual([1, 4]);
    expect(firstChapters('2, 5-')).toEqual([2, 5]);
    expect(firstChapters('7')).toEqual([7]);
  });

  it('episodeChapterNames and withChapterNames map fields onto playlist chapters', () => {
    expect(episodeChapterNames({ '5': 'Ending' }, 4, 3)).toEqual(['Chapter 1', 'Ending', 'Chapter 3']);
    const saved = { '1': 'Opening', '4': 'Avant', '5': 'Ending' };
    // field 0 is chapter 4: emptied, it loses its name; field 1 at the default does too; field 2 is trimmed
    expect(withChapterNames(saved, 4, ['', 'Chapter 2', ' Preview '])).toEqual({ '1': 'Opening', '6': 'Preview' });
    expect(saved).toEqual({ '1': 'Opening', '4': 'Avant', '5': 'Ending' });
  });
});

describe('withUserEdit and mergeDefaults', () => {
  const input = (show: string | null, title: string | null) => ({
    show,
    episodes: [{ index: 1, title, chapterCount: 2 }],
    audio: [
      { pid: 0x1100, language: 'jpn' },
      { pid: 0x1101, language: 'eng' },
    ],
    tracks: { 1: [{ name: 'x', kind: 'full' as const, language: 'eng', group: 'GroupA', key: 'k1' }] },
  });

  it('a user edit survives mergeDefaults', () => {
    const start = defaultMetadata(input(null, null));
    const edited = withUserEdit(start, 'episodes.1.video.name', 'Main');
    expect(edited.episodes[1]!.video.name).toBe('Main');
    expect(edited.edited.has('episodes.1.video')).toBe(true);
    expect(start.episodes[1]!.video.name).toBe('');

    const merged = mergeDefaults(edited, defaultMetadata(input('Lantern Harbor', 'Arrival')));
    expect(merged.episodes[1]!.video.name).toBe('Main');
    // an untouched field takes the new default
    expect(merged.episodes[1]!.title).toBe('Lantern Harbor - 01 - Arrival');
    expect(merged.episodes[1]!.episodeTitle).toBe('Arrival');
  });

  it('chapters are not a draft edit: their names always follow the episode info', () => {
    expect(() => withUserEdit(defaultMetadata(input(null, null)), 'episodes.1.chapters.1', 'Ending')).toThrow();
    const named = defaultMetadata({ ...input(null, null), episodes: [{ index: 1, title: null, chapterCount: 2, firstChapter: 4 }], chapterNames: { '5': 'Ending' } });
    const merged = mergeDefaults(defaultMetadata(input(null, null)), named);
    expect(merged.episodes[1]!.chapters).toEqual(['Chapter 1', 'Ending']);
  });

  it('a typed title is kept when the show arrives', () => {
    const typed = withUserEdit(defaultMetadata(input(null, null)), 'episodes.1.title', 'My cut');
    const merged = mergeDefaults(typed, defaultMetadata(input('Lantern Harbor', 'Arrival')));
    expect(merged.episodes[1]!.title).toBe('My cut');
    expect(merged.edited).toEqual(new Set(['episodes.1.title']));
  });

  it('reordered audio keeps its order and follows the disc streams', () => {
    const start = defaultMetadata(input(null, null));
    const reordered = withUserEdit(start, 'episodes.1.audio', move(start.episodes[1]!.audio, 1, 0));
    const merged = mergeDefaults(reordered, defaultMetadata(input('Lantern Harbor', null)));
    expect(merged.episodes[1]!.audio.map((a) => a.pid)).toEqual([0x1101, 0x1100]);
  });

  it('edited tracks keep their order and names, drop tracks no longer chosen and add new ones', () => {
    const start = defaultMetadata({
      ...input(null, null),
      tracks: {
        1: [
          { name: 'x', kind: 'full', language: 'eng', group: 'GroupA', key: 'k1' },
          { name: 'y', kind: 'signs', language: 'eng', group: 'GroupA', key: 'k2' },
        ],
      },
    });
    const tracks = start.episodes[1]!.tracks;
    const edited = withUserEdit(start, 'episodes.1.tracks', [{ ...tracks[1]!, name: 'Songs' }, tracks[0]!]);
    const next = defaultMetadata({
      ...input(null, null),
      tracks: {
        1: [
          { name: 'y', kind: 'signs', language: 'eng', group: 'GroupA', key: 'k2' },
          { name: 'z', kind: 'full', language: 'spa', group: 'GroupA', key: 'k3' },
        ],
      },
    });
    const merged = mergeDefaults(edited, next);
    expect(merged.episodes[1]!.tracks.map((t) => [t.key, t.name])).toEqual([
      ['k2', 'Songs'],
      ['k3', 'GroupA full'],
    ]);
  });

  it('unedited tracks follow the defaults', () => {
    const merged = mergeDefaults(defaultMetadata(input(null, null)), defaultMetadata({ ...input(null, null), tracks: {} }));
    expect(merged.episodes[1]!.tracks).toEqual([]);
  });

  it('answers the same draft when the defaults change nothing', () => {
    const draft: MetadataDraft = defaultMetadata(input('Lantern Harbor', 'Arrival'));
    expect(mergeDefaults(draft, defaultMetadata(input('Lantern Harbor', 'Arrival')))).toBe(draft);
  });
});

describe('copyTracksToAll', () => {
  const names: Record<string, string> = { a1: 'Full', a2: 'Signs', b1: 'Signs', b2: 'Full', b3: 'Extra' };
  const originalName = (key: string) => names[key];
  const base = defaultMetadata({
    show: 'Lantern Harbor',
    episodes: [
      { index: 1, title: 'Arrival', chapterCount: 2 },
      { index: 2, title: 'Departure', chapterCount: 3 },
    ],
    audio: [
      { pid: 0x1100, language: 'jpn' },
      { pid: 0x1101, language: 'eng' },
    ],
    tracks: {
      1: [
        { name: 'Full', kind: 'full', language: 'eng', group: 'GroupA', key: 'a1' },
        { name: 'Signs', kind: 'signs', language: 'eng', group: 'GroupA', key: 'a2' },
      ],
      2: [
        { name: 'Signs', kind: 'signs', language: 'eng', group: 'GroupB', key: 'b1' },
        { name: 'Full', kind: 'full', language: 'eng', group: 'GroupB', key: 'b2' },
        { name: 'Extra', kind: 'full', language: 'eng', group: 'GroupB', key: 'b3' },
      ],
    },
  });
  const edited1 = (): MetadataDraft => {
    const one = base.episodes[1]!;
    return {
      ...base,
      episodes: {
        ...base.episodes,
        1: {
          ...one,
          video: { name: 'Main', language: 'jpn' },
          audio: [{ pid: 0x1101, name: 'English Dub', language: 'eng', included: false }, { pid: 0x1100, name: 'Original', language: 'jpn', included: true }, { pid: 0x1199, name: 'Only here', language: 'fra', included: true }],
          pgs: [{ pid: 0x1200, name: 'PGS one', language: 'eng', included: false }],
          tracks: [{ ...one.tracks[1]!, name: 'Signs and songs', included: false }, { ...one.tracks[0]!, name: 'Dialogue', language: 'jpn' }],
        },
      },
    };
  };

  it('copies video, audio by PID and keeps the target order, rows and titles', () => {
    const out = copyTracksToAll(edited1(), 1, originalName);
    const two = out.episodes[2]!;
    expect(two.video).toEqual({ name: 'Main', language: 'jpn' });
    expect(two.audio).toEqual([
      { pid: 0x1100, name: 'Original', language: 'jpn', included: true },
      { pid: 0x1101, name: 'English Dub', language: 'eng', included: false },
    ]);
    expect(two.title).toBe(base.episodes[2]!.title);
    expect(two.episodeTitle).toBe('Departure');
    expect(two.chapters).toEqual(base.episodes[2]!.chapters);
    expect(out.episodes[1]).toEqual(edited1().episodes[1]);
  });

  it('skips a PGS PID the target lacks and copies one it has', () => {
    const d = edited1();
    const two = d.episodes[2]!;
    const withPgs: MetadataDraft = { ...d, episodes: { ...d.episodes, 2: { ...two, pgs: [{ pid: 0x1200, name: 'old', language: 'eng', included: true }, { pid: 0x1201, name: 'mine', language: 'fra', included: true }] } } };
    expect(copyTracksToAll(withPgs, 1).episodes[2]!.pgs).toEqual([
      { pid: 0x1200, name: 'PGS one', language: 'eng', included: false },
      { pid: 0x1201, name: 'mine', language: 'fra', included: true },
    ]);
  });

  it('copies the second disc rows by language and place', () => {
    const row = (language: string, nth: number, name: string, included: boolean): SecondChoice => ({ language, nth, name, included });
    const second = (audio: SecondChoice[], pgs: SecondChoice[]) => ({ label: 'USBD', audio, pgs });
    const d = edited1();
    const withSecond: MetadataDraft = {
      ...d,
      episodes: {
        ...d.episodes,
        1: { ...d.episodes[1]!, second: second([row('eng', 1, 'Dub', true), row('eng', 2, 'Cast', false)], [{ ...row('eng', 1, 'Subs', true), forced: true }]) },
        2: { ...d.episodes[2]!, second: second([row('eng', 2, '', true), row('jpn', 1, 'Mine', true)], [row('eng', 1, '', false)]) },
      },
    };
    expect(copyTracksToAll(withSecond, 1).episodes[2]!.second).toEqual(
      second([row('eng', 2, 'Cast', false), row('jpn', 1, 'Mine', true)], [{ ...row('eng', 1, 'Subs', true), forced: true }]),
    );
  });

  it('matches subtitle tracks by original name, follows the source order, keeps extras after', () => {
    const out = copyTracksToAll(edited1(), 1, originalName);
    expect(out.episodes[2]!.tracks).toEqual([
      { key: 'b1', kind: 'signs', name: 'Signs and songs', language: 'eng', included: false },
      { key: 'b2', kind: 'full', name: 'Dialogue', language: 'jpn', included: true },
      { key: 'b3', kind: 'full', name: 'GroupB full', language: 'eng', included: true },
    ]);
  });

  it('falls back to the place within the kind when no original name matches', () => {
    const out = copyTracksToAll(edited1(), 1, () => undefined);
    const tracks = out.episodes[2]!.tracks;
    expect(tracks.map((t) => [t.key, t.name])).toEqual([
      ['b1', 'Signs and songs'],
      ['b2', 'Dialogue'],
      ['b3', 'GroupB full'],
    ]);
  });

  it('marks every copied field edited', () => {
    const out = copyTracksToAll(edited1(), 1, originalName);
    expect([...out.edited].sort()).toEqual(['episodes.2.audio', 'episodes.2.tracks', 'episodes.2.video']);
  });
});
