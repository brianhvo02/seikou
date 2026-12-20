// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { chooseItems, chooseProblem, chooseRows, chosenLine, moveMs } from './tosho-choose-model';
import type { ToshoFile } from './tosho-search-model';

const file = (id: number, name: string, episode: number | null, languages = ['eng', 'spa']): ToshoFile => ({
  id, name, episode, tracks: languages.map((language, track) => ({ track, language, name: track === 0 ? 'Full' : 'Other' })),
});

describe('chooseRows', () => {
  it("sends each file to the episode its name gives, mapped onto the season, with English and the NAS's languages ticked", () => {
    const rows = chooseRows([file(1, 'Lantern Road - 13.mkv', 13), file(2, 'Lantern Road - 14.mkv', 14), file(3, 'Lantern Road - NCOP.mkv', null)], { count: 12, before: 12 }, []);
    expect(rows.map((r) => r.episode)).toEqual([1, 2, null]);
    expect(rows.map((r) => [...r.ticked])).toEqual([[0], [0], [0]]);
    expect([...chooseRows([file(1, 'a - 01.mkv', 1)], { count: 12, before: 0 }, ['spa'])[0]!.ticked]).toEqual([0, 1]);
  });

  it('gives an episode to the first file that names it, and skips a file outside the season', () => {
    const rows = chooseRows([file(1, 'a - 01.mkv', 1), file(2, 'a - 01v2.mkv', 1), file(3, 'a - 40.mkv', 40)], { count: 12, before: 0 }, []);
    expect(rows.map((r) => r.episode)).toEqual([1, null, null]);
  });

  it("takes a film's first file as the film", () => {
    expect(chooseRows([file(1, 'Film.mkv', null), file(2, 'Extra.mkv', null)], null, []).map((r) => r.episode)).toEqual([1, null]);
  });
});

describe('chooseProblem and chooseItems', () => {
  const rows = chooseRows([file(1, 'a - 01.mkv', 1), file(2, 'a - 02.mkv', 2)], { count: 12, before: 0 }, []);

  it('sends the rows with an episode and a track, tracks in order', () => {
    expect(chooseProblem(rows)).toBeNull();
    expect(chooseItems([{ ...rows[0]!, ticked: new Set([1, 0]) }, { ...rows[1]!, ticked: new Set() }], 's')).toEqual([{ fileId: 1, tracks: [0, 1], seasonId: 's', episode: 1 }]);
  });

  it('stops two files on one episode, and nothing to send', () => {
    expect(chooseProblem([rows[0]!, { ...rows[1]!, episode: 1 }])).toContain('episode 1');
    expect(chooseProblem(rows.map((r) => ({ ...r, episode: null })))).toBe('Give a file an episode and tick a track.');
  });
});

describe('moveMs and chosenLine', () => {
  it('reads seconds as milliseconds within ten minutes', () => {
    expect([moveMs('-1.5'), moveMs(''), moveMs('x'), moveMs('9999')]).toEqual([-1500, 0, 0, 600_000]);
  });

  it('says how a file went', () => {
    const item = { fileId: 1, seasonId: 's', episode: 1 };
    expect(chosenLine({ ...item, state: 'attached' })).toBe('Added');
    expect(chosenLine({ ...item, state: 'failed', reason: 'release-upload' })).toContain('uploaded from a release');
    expect(chosenLine({ ...item, state: 'failed' })).toBe("Couldn't get this file's subtitles.");
  });
});
