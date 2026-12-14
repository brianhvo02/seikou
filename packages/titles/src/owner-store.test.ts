import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnerChoice } from '@seikou/nas/nas-api';
import { MergeCycleError, OwnerStore, parseDiscListings } from './owner-store';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-store-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const title = (titleId: string): OwnerChoice => ({ kind: 'title', titleId, season: 1, disc: 2 });

describe('OwnerStore', () => {
  it('keeps a choice across a new store on the same dir', () => {
    new OwnerStore(dir).setChoice('A', 'F', title('anilist:1'));
    expect(new OwnerStore(dir).snapshot().choices.get('A')).toEqual(title('anilist:1'));
  });

  it('tells a direct choice from a copy that follows its source', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('anilist:1'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    expect(s.choiceOrigin('A')).toEqual({ kind: 'direct' });
    expect(s.choiceOrigin('B')).toEqual({ kind: 'copy', source: 'A' });
    expect(s.choiceOrigin('C')).toBeNull();
  });

  it('marks a choice applied to a group, which copies follow like a direct one (ruling T9f)', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('anilist:1'), 'group');
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    expect(s.choiceOrigin('A')).toEqual({ kind: 'group' });
    expect(s.choiceOrigin('B')).toEqual({ kind: 'copy', source: 'A' });
    expect(new OwnerStore(dir).snapshot().choices.get('B')).toEqual(title('anilist:1'));
    s.setChoice('A', 'F', title('anilist:2'));
    expect(s.choiceOrigin('A')).toEqual({ kind: 'direct' });
  });

  it('names no source for a copy whose source is gone', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('anilist:1'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    s.clearChoice('A');
    expect(s.choiceOrigin('B')).toEqual({ kind: 'copy', source: null });
  });

  it('gives a choice to every present disc with the fingerprint and no choice, keeping the original', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('anilist:1'));
    s.reattach([{ id: 'B', fingerprint: 'F' }, { id: 'C', fingerprint: 'F' }, { id: 'D', fingerprint: 'G' }]);
    const { choices } = s.snapshot();
    expect(choices.get('A')).toEqual(title('anilist:1'));
    expect(choices.get('B')).toEqual(title('anilist:1'));
    expect(choices.get('C')).toEqual(title('anilist:1'));
    expect(choices.has('D')).toBe(false);
  });

  it('gives a present copy its present twin\'s choice, and never overwrites a disc\'s own choice', () => {
    const s = new OwnerStore(dir);
    // distinct times: two choices in the same millisecond would tie for "most recent"
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1000);
    s.setChoice('A', 'F', title('t1'));
    now.mockReturnValue(2000);
    s.setChoice('B', 'F', { kind: 'hidden' });
    now.mockRestore();
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }, { id: 'C', fingerprint: 'F' }]);
    const { choices } = s.snapshot();
    expect(choices.get('A')).toEqual(title('t1'));
    expect(choices.get('B')).toEqual({ kind: 'hidden' });
    expect(choices.get('C')).toEqual({ kind: 'hidden' });
  });

  it('propagates the most recently set choice when absent copies disagree', () => {
    const s = new OwnerStore(dir);
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1000);
    s.setChoice('A', 'F', title('old'));
    now.mockReturnValue(2000);
    s.setChoice('B', 'F', title('new'));
    now.mockRestore();
    s.reattach([{ id: 'C', fingerprint: 'F' }]);
    expect(s.snapshot().choices.get('C')).toEqual(title('new'));
    expect(s.snapshot().choices.get('A')).toEqual(title('old'));
  });

  it('updates a propagated copy when the source is re-filed', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('t1'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    s.setChoice('A', 'F', title('t2'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    expect(s.snapshot().choices.get('B')).toEqual(title('t2'));
  });

  it('keeps the choice of a copy filed directly', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('t1'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    s.setChoice('B', 'F', title('mine'));
    s.setChoice('A', 'F', title('t3'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    expect(s.snapshot().choices.get('B')).toEqual(title('mine'));
  });

  it('clears the propagated copies when the source choice is cleared', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('t1'));
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    s.clearChoice('A');
    s.reattach([{ id: 'A', fingerprint: 'F' }, { id: 'B', fingerprint: 'F' }]);
    expect(s.snapshot().choices.size).toBe(0);
  });

  it('stores a fingerprint that became known or changed on a present disc', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', null, title('t'));
    s.reattach([{ id: 'A', fingerprint: 'F' }]);
    s.reattach([{ id: 'B', fingerprint: 'F' }]);
    expect(s.snapshot().choices.get('B')).toEqual(title('t'));
    s.reattach([{ id: 'A', fingerprint: 'G' }]);
    s.reattach([{ id: 'E', fingerprint: 'G' }]);
    expect(s.snapshot().choices.get('E')).toEqual(title('t'));
  });

  it('writes owner.json only when reattach changed something', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('t'));
    const file = join(dir, 'owner.json');
    const old = new Date(2000, 0, 1);
    utimesSync(file, old, old);
    s.reattach([{ id: 'A', fingerprint: 'F' }]);
    expect(statSync(file).mtimeMs).toBe(old.getTime());
    s.reattach([{ id: 'B', fingerprint: 'F' }]);
    expect(statSync(file).mtimeMs).not.toBe(old.getTime());
  });

  it('loses no update when two stores on one dir change it in turn', () => {
    const a = new OwnerStore(dir);
    const b = new OwnerStore(dir);
    for (let i = 0; i < 20; i++) {
      a.setChoice(`a${i}`, null, { kind: 'hidden' });
      b.setChoice(`b${i}`, null, { kind: 'hidden' });
    }
    expect(a.snapshot().choices.size).toBe(40);
  });

  it('keeps a choice when no present disc carries its fingerprint', () => {
    const s = new OwnerStore(dir);
    s.setChoice('A', 'F', title('t'));
    s.reattach([{ id: 'B', fingerprint: 'G' }]);
    expect(s.snapshot().choices.has('A')).toBe(true);
  });

  it('deleteTitle removes the title and the choices naming it', () => {
    const s = new OwnerStore(dir);
    const own = s.createTitle('series', 'Made Up', 2);
    expect(own.id).toMatch(/^own:/);
    s.setChoice('A', null, title(own.id));
    s.setChoice('B', null, { kind: 'extras', titleId: own.id, season: null });
    s.setChoice('C', null, title('anilist:1'));
    s.deleteTitle(own.id);
    const snap = s.snapshot();
    expect([...snap.choices.keys()]).toEqual(['C']);
    expect(snap.ownTitles).toEqual([]);
  });

  it('updates an own title and rejects an unknown one', () => {
    const s = new OwnerStore(dir);
    const own = s.createTitle('movie', 'Made Up', null);
    expect(s.updateTitle(own.id, { name: 'Renamed', seasons: 3 })).toEqual({ ...own, name: 'Renamed', seasons: 3 });
    expect(() => s.updateTitle('own:nope', { name: 'x' })).toThrow(/own:nope/);
  });

  it('sets and clears display names', () => {
    const s = new OwnerStore(dir);
    s.setDisplayName('A', 'Disc one');
    expect(s.snapshot().displayNames.get('A')).toBe('Disc one');
    s.setDisplayName('A', null);
    expect(s.snapshot().displayNames.size).toBe(0);
  });

  it('persists the gate, null until set', () => {
    const s = new OwnerStore(dir);
    expect(s.snapshot().gate).toBeNull();
    s.setGate('everyone');
    expect(new OwnerStore(dir).snapshot().gate).toBe('everyone');
  });

  it('throws an error naming owner.json when it is corrupt', () => {
    writeFileSync(join(dir, 'owner.json'), '{nope');
    expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
    for (const body of [
      '{"choices":[],"ownTitles":[],"displayNames":{},"gate":null}',
      '{"choices":{"A":5},"ownTitles":[],"displayNames":{},"gate":null}',
      '{"choices":{"A":{"choice":{"kind":"title"},"fingerprint":null,"setAt":1,"propagated":false}},"ownTitles":[],"displayNames":{},"gate":null}',
      '{"choices":{},"ownTitles":[{"id":"own:1","kind":"show","name":"x","seasons":null}],"displayNames":{},"gate":null}',
      '{"choices":{},"ownTitles":[],"displayNames":{"A":3},"gate":null}',
      '{"choices":{"A":{"choice":{"kind":"hidden"},"fingerprint":null,"setAt":1}},"ownTitles":[],"displayNames":{},"gate":null}',
      '{"choices":{"A":{"choice":{"kind":"hidden"},"fingerprint":null,"setAt":1,"propagated":false}},"ownTitles":[],"displayNames":{},"gate":null}',
      '{"choices":{"A":{"choice":{"kind":"hidden"},"fingerprint":null,"setAt":1,"propagated":false,"origin":"owner"}},"ownTitles":[],"displayNames":{},"gate":null}',
    ]) {
      writeFileSync(join(dir, 'owner.json'), body);
      expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
    }
  });

  it('keeps a music choice\'s artist and rejected match, and refuses malformed ones', () => {
    const music: OwnerChoice = { kind: 'music', name: null, artist: 'Neon Harbor', rejectMatch: true };
    new OwnerStore(dir).setChoice('A', 'F', music);
    expect(new OwnerStore(dir).snapshot().choices.get('A')).toEqual(music);
    for (const choice of ['{"kind":"music","name":null,"artist":42}', '{"kind":"music","name":null,"rejectMatch":"yes"}']) {
      writeFileSync(join(dir, 'owner.json'), `{"choices":{"A":{"choice":${choice},"fingerprint":null,"setAt":1,"propagated":false,"origin":"direct"}},"ownTitles":[],"displayNames":{},"gate":null}`);
      expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
    }
  });

  it('M10: reads the gate again only when owner.json changes', () => {
    const s = new OwnerStore(dir);
    expect(s.gate()).toBeNull();
    s.setGate('everyone');
    expect(s.gate()).toBe('everyone');
    // whole seconds, which file times keep exactly
    const file = join(dir, 'owner.json');
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(s.gate()).toBe('everyone');
    // the same size and times, but unreadable: the cached gate answers without reading the file
    writeFileSync(file, '#'.repeat(statSync(file).size));
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(s.gate()).toBe('everyone');
    utimesSync(file, 1_700_000_000, 1_700_000_005);
    expect(() => s.gate()).toThrow(/corrupt/);
  });

  describe('season links', () => {
    it('loads a file without seasonLinks', () => {
      writeFileSync(join(dir, 'owner.json'), '{"choices":{},"ownTitles":[],"displayNames":{},"gate":null}');
      expect(new OwnerStore(dir).snapshot().seasonLinks.size).toBe(0);
    });

    it('sets and clears a link, through the file', () => {
      const s = new OwnerStore(dir);
      s.setSeasonLink('anilist:2', 'part');
      s.setSeasonLink('anilist:3', 'season');
      expect(new OwnerStore(dir).snapshot().seasonLinks).toEqual(new Map([['anilist:2', 'part'], ['anilist:3', 'season']]));
      s.setSeasonLink('anilist:2', null);
      s.setSeasonLink('anilist:3', null);
      expect(new OwnerStore(dir).snapshot().seasonLinks.size).toBe(0);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).not.toContain('seasonLinks');
    });

    it('keeps the bytes of a file that never used links', () => {
      const s = new OwnerStore(dir);
      s.setGate('everyone');
      const before = readFileSync(join(dir, 'owner.json'), 'utf8');
      s.setSeasonLink('anilist:5', null);
      s.setDisplayName('x', 'y');
      s.setDisplayName('x', null);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).toBe(before);
    });

    it('rejects a malformed seasonLinks', () => {
      for (const links of ['{"anilist:1":{"as":"maybe","setAt":1}}', '{"anilist:1":{"as":"part"}}', '{"anilist:1":5}', '[]', '{"anilist:x":{"as":"part","setAt":1}}', '{"anilist:0":{"as":"part","setAt":1}}', '{"tmdb:1":{"as":"part","setAt":1}}']) {
        writeFileSync(join(dir, 'owner.json'), `{"choices":{},"ownTitles":[],"displayNames":{},"gate":null,"seasonLinks":${links}}`);
        expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
      }
    });

    it('refuses to set a link for an id that is not an AniList entry', () => {
      expect(() => new OwnerStore(dir).setSeasonLink('tmdb:1', 'part')).toThrow();
    });
  });

  describe('series links', () => {
    it('loads a file without seriesLinks', () => {
      writeFileSync(join(dir, 'owner.json'), '{"choices":{},"ownTitles":[],"displayNames":{},"gate":null}');
      expect(new OwnerStore(dir).snapshot().seriesLinks.size).toBe(0);
    });

    it('sets and clears a link, through the file', () => {
      const s = new OwnerStore(dir);
      s.setSeriesLink('anilist:1>anilist:2', 'spin-off');
      s.setSeriesLink('anilist:2>anilist:3', 'same-show');
      expect(new OwnerStore(dir).snapshot().seriesLinks).toEqual(new Map([['anilist:1>anilist:2', 'spin-off'], ['anilist:2>anilist:3', 'same-show']]));
      s.setSeriesLink('anilist:1>anilist:2', null);
      s.setSeriesLink('anilist:2>anilist:3', null);
      expect(new OwnerStore(dir).snapshot().seriesLinks.size).toBe(0);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).not.toContain('seriesLinks');
    });

    it('keeps the bytes of a file that never used series links', () => {
      const s = new OwnerStore(dir);
      s.setGate('everyone');
      const before = readFileSync(join(dir, 'owner.json'), 'utf8');
      s.setSeriesLink('anilist:1>anilist:5', null);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).toBe(before);
    });

    it('rejects a malformed seriesLinks', () => {
      const ok = '"anilist:1>anilist:2"';
      for (const links of [`{${ok}:{"as":"maybe","setAt":1}}`, `{${ok}:{"as":"spin-off"}}`, `{${ok}:5}`, '[]', '{"anilist:1":{"as":"spin-off","setAt":1}}', '{"anilist:1>tmdb-tv:2":{"as":"spin-off","setAt":1}}', '{"anilist:0>anilist:2":{"as":"spin-off","setAt":1}}']) {
        writeFileSync(join(dir, 'owner.json'), `{"choices":{},"ownTitles":[],"displayNames":{},"gate":null,"seriesLinks":${links}}`);
        expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
      }
    });

    it('refuses to set a link for a bad key', () => {
      expect(() => new OwnerStore(dir).setSeriesLink('anilist:1', 'spin-off')).toThrow();
    });
  });
  describe('editions', () => {
    const EMPTY = '{"choices":{},"ownTitles":[],"displayNames":{},"gate":null';
    const tag = { key: 'abc123', region: 'US', label: 'Paper Kite box' };
    const titleChoice = (edition: unknown) => ({ kind: 'title', titleId: 'anilist:1', season: 1, disc: 2, edition }) as never;
    const BAD = [{ key: '' }, { key: 'has space' }, { key: 'k'.repeat(129) }, { key: 'k', region: 'us' }, { key: 'k', region: 'USA' }, { key: 'k', label: 'x'.repeat(201) }, { key: 'k', extra: 1 }];

    it('round-trips a choice with an edition', () => {
      new OwnerStore(dir).setChoice('d1', 'FP', titleChoice(tag));
      expect(new OwnerStore(dir).snapshot().choices.get('d1')).toEqual(titleChoice(tag));
    });

    it('rejects a malformed edition through setChoice and on load', () => {
      for (const edition of BAD) {
        expect(() => new OwnerStore(dir).setChoice('d1', null, titleChoice(edition))).toThrow(/Bad edition/);
        const c = JSON.stringify({ d1: { choice: titleChoice(edition), fingerprint: null, setAt: 1, propagated: false, origin: 'direct' } });
        writeFileSync(join(dir, 'owner.json'), `{"choices":${c},"ownTitles":[],"displayNames":{},"gate":null}`);
        expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
      }
    });

    it('loads a file without editions', () => {
      writeFileSync(join(dir, 'owner.json'), `${EMPTY}}`);
      const e = new OwnerStore(dir).snapshot().editions;
      expect([e.moves.size, e.names.size, e.merged.size, e.preferred.size]).toEqual([0, 0, 0, 0]);
    });

    it('sets and clears each setting, through the file', () => {
      const s = new OwnerStore(dir);
      s.setEditionMove('d1', 'key1', 'FP1');
      s.setEditionName('key1', { label: 'Kiln Road US', region: 'US' });
      s.setEditionMerge('key2', 'key1');
      s.setPreferredEdition('anilist:1', 'key1');
      const e = new OwnerStore(dir).snapshot().editions;
      expect(e.moves).toEqual(new Map([['d1', 'key1']]));
      expect(e.names).toEqual(new Map([['key1', { label: 'Kiln Road US', region: 'US' }]]));
      expect(e.merged).toEqual(new Map([['key2', 'key1']]));
      expect(e.preferred).toEqual(new Map([['anilist:1', 'key1']]));
      s.setEditionMove('d1', null, 'FP1');
      s.setEditionName('key1', null);
      s.setEditionMerge('key2', null);
      s.setPreferredEdition('anilist:1', null);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).not.toContain('editions');
    });

    it('rejects bad keys, regions and labels in the setters', () => {
      const s = new OwnerStore(dir);
      expect(() => s.setEditionMove('d1', 'bad key', null)).toThrow();
      expect(() => s.setEditionName('k', { label: null, region: 'usa' })).toThrow();
      expect(() => s.setEditionName('k', { label: 'x'.repeat(201), region: null })).toThrow();
      expect(() => s.setPreferredEdition('t', '')).toThrow();
    });

    it('a move follows a copy by fingerprint, and clearing it clears the copy', () => {
      const s = new OwnerStore(dir);
      s.setEditionMove('d1', 'key1', 'FP1');
      s.reattach([{ id: 'd1', fingerprint: 'FP1' }, { id: 'd1-copy', fingerprint: 'FP1' }]);
      expect(s.snapshot().editions.moves).toEqual(new Map([['d1', 'key1'], ['d1-copy', 'key1']]));
      s.setEditionMove('d1', null, 'FP1');
      expect(s.snapshot().editions.moves.size).toBe(0);
    });

    it('refuses a merge cycle', () => {
      const s = new OwnerStore(dir);
      s.setEditionMerge('a', 'b');
      s.setEditionMerge('b', 'c');
      const thrown = (f: () => void): unknown => {
        try {
          f();
        } catch (err) {
          return err;
        }
        return null;
      };
      // a typed error, so a caller tells a cycle from a failed write
      expect(thrown(() => s.setEditionMerge('c', 'a'))).toBeInstanceOf(MergeCycleError);
      expect(thrown(() => s.setEditionMerge('a', 'a'))).toBeInstanceOf(MergeCycleError);
      expect(new OwnerStore(dir).snapshot().editions.merged.size).toBe(2);
    });

    it('keeps the bytes of a file that never used them', () => {
      const s = new OwnerStore(dir);
      s.setGate('everyone');
      const before = readFileSync(join(dir, 'owner.json'), 'utf8');
      s.setEditionMove('d1', null, null);
      s.setEditionMerge('a', null);
      s.reattach([{ id: 'd1', fingerprint: 'FP1' }]);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).toBe(before);
    });
  });
  describe('series joins and keep as filed', () => {
    const EMPTY = '{"choices":{},"ownTitles":[],"displayNames":{},"gate":null';
    const choice = { kind: 'hidden' } as const;

    it('loads a file without seriesJoins or keepAsFiled', () => {
      writeFileSync(join(dir, 'owner.json'), `${EMPTY}}`);
      const snap = new OwnerStore(dir).snapshot();
      expect(snap.seriesJoins.size).toBe(0);
      expect(snap.keepAsFiled.size).toBe(0);
    });

    it('sets and clears a join, through the file', () => {
      const s = new OwnerStore(dir);
      s.setSeriesJoin('anilist:1~>anilist:3', 'same-show');
      s.setSeriesJoin('anilist:3~>anilist:4', 'separate');
      expect(new OwnerStore(dir).snapshot().seriesJoins).toEqual(new Map([['anilist:1~>anilist:3', 'same-show'], ['anilist:3~>anilist:4', 'separate']]));
      s.setSeriesJoin('anilist:1~>anilist:3', null);
      s.setSeriesJoin('anilist:3~>anilist:4', null);
      expect(new OwnerStore(dir).snapshot().seriesJoins.size).toBe(0);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).not.toContain('seriesJoins');
    });

    it('sets and clears keepAsFiled, through the file', () => {
      const s = new OwnerStore(dir);
      s.setKeepAsFiled('d1', true, 'FP1');
      s.setKeepAsFiled('d2', true, null);
      expect(new OwnerStore(dir).snapshot().keepAsFiled).toEqual(new Set(['d1', 'd2']));
      s.setKeepAsFiled('d1', false, 'FP1');
      s.setKeepAsFiled('d2', false, null);
      expect(new OwnerStore(dir).snapshot().keepAsFiled.size).toBe(0);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).not.toContain('keepAsFiled');
    });

    it('keeps the bytes of a file that never used them', () => {
      const s = new OwnerStore(dir);
      s.setGate('everyone');
      const before = readFileSync(join(dir, 'owner.json'), 'utf8');
      s.setSeriesJoin('anilist:1~>anilist:5', null);
      s.setKeepAsFiled('d1', false, null);
      expect(readFileSync(join(dir, 'owner.json'), 'utf8')).toBe(before);
    });

    it('rejects a malformed seriesJoins', () => {
      const ok = '"anilist:1~>anilist:2"';
      for (const v of [`{${ok}:{"as":"spin-off","setAt":1}}`, `{${ok}:{"as":"same-show"}}`, `{${ok}:5}`, '[]', '{"anilist:1>anilist:2":{"as":"same-show","setAt":1}}', '{"anilist:1~>tmdb-tv:2":{"as":"same-show","setAt":1}}', '{"anilist:0~>anilist:2":{"as":"same-show","setAt":1}}']) {
        writeFileSync(join(dir, 'owner.json'), `${EMPTY},"seriesJoins":${v}}`);
        expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
      }
    });

    it('rejects a malformed keepAsFiled', () => {
      for (const v of ['{"d1":{"fingerprint":1,"setAt":1}}', '{"d1":{"fingerprint":null}}', '{"d1":5}', '[]']) {
        writeFileSync(join(dir, 'owner.json'), `${EMPTY},"keepAsFiled":${v}}`);
        expect(() => new OwnerStore(dir).snapshot()).toThrow(/owner\.json is corrupt/);
      }
    });

    it('refuses to set a join for a bad key', () => {
      expect(() => new OwnerStore(dir).setSeriesJoin('anilist:1>anilist:2', 'same-show')).toThrow();
      expect(() => new OwnerStore(dir).setSeriesJoin('anilist:1', 'same-show')).toThrow();
    });

    it('keepAsFiled follows a copy by fingerprint', () => {
      const s = new OwnerStore(dir);
      s.setKeepAsFiled('a', true, 'FP');
      s.reattach([{ id: 'a', fingerprint: 'FP' }, { id: 'b', fingerprint: 'FP' }, { id: 'c', fingerprint: 'OTHER' }]);
      expect(s.snapshot().keepAsFiled).toEqual(new Set(['a', 'b']));
      s.setKeepAsFiled('b', false, 'FP'); // clearing one clears the copies
      expect(s.snapshot().keepAsFiled.size).toBe(0);
    });

    it('a new choice clears keepAsFiled for that disc', () => {
      const s = new OwnerStore(dir);
      s.setKeepAsFiled('a', true, 'FP');
      s.setKeepAsFiled('z', true, 'FPZ');
      s.setChoice('a', 'FP', choice);
      expect(s.snapshot().keepAsFiled).toEqual(new Set(['z']));
    });
  });
});

describe('OwnerStore films on a disc', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'owner-films-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("sets and clears a disc's films through the file, and gives them to copies of the disc", () => {
    const s = new OwnerStore(dir);
    const films = [{ titleId: 'anilist:7001', playlistId: null }, { titleId: 'tmdb-movie:12', playlistId: '00002' }];
    s.setDiscFilms('d1', films, 'FP1');
    expect(new OwnerStore(dir).snapshot().discFilms).toEqual(new Map([['d1', films]]));
    s.reattach([{ id: 'd1', fingerprint: 'FP1' }, { id: 'd1-copy', fingerprint: 'FP1' }, { id: 'other', fingerprint: 'FP2' }]);
    expect([...new OwnerStore(dir).snapshot().discFilms!.keys()].sort()).toEqual(['d1', 'd1-copy']);
    s.setDiscFilms('d1', [], 'FP1');
    expect(new OwnerStore(dir).snapshot().discFilms!.size).toBe(0);
    expect(readFileSync(join(dir, 'owner.json'), 'utf8')).not.toContain('discFilms');
  });

  it('refuses films that are not a list of titles named once with a playlist id or none', () => {
    const s = new OwnerStore(dir);
    const bad: unknown[] = [
      [{ titleId: 'a', playlistId: 'abc' }], [{ titleId: 'a', playlistId: null }, { titleId: 'a', playlistId: '00001' }], [{ titleId: '', playlistId: null }],
      [{ titleId: 'a', playlistId: null, more: 1 }], Array.from({ length: 9 }, (_, i) => ({ titleId: `t${i}`, playlistId: null })),
    ];
    for (const films of bad) expect(() => s.setDiscFilms('d1', films as never, null)).toThrow('bad disc films');
    expect(s.snapshot().discFilms!.size).toBe(0);
  });
});

describe('disc listings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'owner-listings-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (): Record<string, Record<string, unknown>> => JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8'));
  const seasons = [
    { titleId: 'anilist:990', season: 6, playlistId: null, episodes: { from: 1, to: 1 } },
    { titleId: 'anilist:990', season: 7, playlistId: null, episodes: { from: 2, to: 3 } },
  ];
  const films = [
    { titleId: 'tmdb-movie:5', season: null, playlistId: '00001', episodes: null },
    { titleId: 'tmdb-movie:6', season: null, playlistId: null, episodes: null },
  ];

  it('parses a list of listings and refuses the malformed', () => {
    expect(parseDiscListings(seasons)).toEqual(seasons);
    const l = (o: Record<string, unknown>): unknown => ({ titleId: 'a', season: 1, playlistId: null, episodes: null, ...o });
    const bad: unknown[] = [
      Array.from({ length: 9 }, (_, i) => l({ titleId: `t${i}` })),
      [l({}), l({})],
      [l({ episodes: { from: 0, to: 1 } })],
      [l({ episodes: { from: 3, to: 2 } })],
      [l({ playlistId: '00001', episodes: { from: 1, to: 1 } })],
      [l({ extra: 1 })],
      [l({ season: 1.5 })],
      [l({ season: 0 })],
    ];
    for (const b of bad) expect(parseDiscListings(b)).toBeNull();
  });

  it('keeps season listings in discListings and film-shaped ones in discFilms', () => {
    const s = new OwnerStore(dir);
    s.setDiscListings('d1', seasons, 'FP');
    expect(file().discListings!.d1).toMatchObject({ listings: seasons, fingerprint: 'FP' });
    expect(file().discFilms).toBeUndefined();
    s.setDiscListings('d2', films, 'FP2');
    expect(file().discFilms!.d2).toMatchObject({ films: [{ titleId: 'tmdb-movie:5', playlistId: '00001' }, { titleId: 'tmdb-movie:6', playlistId: null }], fingerprint: 'FP2' });
    expect(file().discListings!.d2).toBeUndefined();
    expect(s.snapshot().discListings!.get('d2')).toEqual(films);
    expect(s.snapshot().discListings!.get('d1')).toEqual(seasons);
  });

  it('moves a disc between the records as its shape changes, and clears copies', () => {
    const s = new OwnerStore(dir);
    s.setDiscListings('d2', films, 'FP2');
    s.setDiscListings('d2', [...films, seasons[0]!], 'FP2');
    expect(file().discFilms).toBeUndefined();
    expect(file().discListings!.d2).toBeDefined();
    s.setDiscListings('d2', films, 'FP2');
    expect(file().discListings).toBeUndefined();
    expect(file().discFilms!.d2).toBeDefined();
    s.reattach([{ id: 'd2', fingerprint: 'FP2' }, { id: 'd2-copy', fingerprint: 'FP2' }]);
    expect(s.snapshot().discListings!.has('d2-copy')).toBe(true);
    s.setDiscListings('d2', null, 'FP2');
    expect(s.snapshot().discListings!.size).toBe(0);
    expect(file().discFilms).toBeUndefined();
  });

  it('refuses a bad list', () => {
    const s = new OwnerStore(dir);
    expect(() => s.setDiscListings('d1', [seasons[0]!, seasons[0]!], null)).toThrow('bad disc listings');
  });

  it('setDiscFilms replaces only the film-shaped listings', () => {
    const s = new OwnerStore(dir);
    s.setDiscListings('d1', seasons, 'FP');
    s.setDiscFilms('d1', [{ titleId: 'tmdb-movie:5', playlistId: null }], 'FP');
    expect(s.snapshot().discListings!.get('d1')).toEqual([...seasons, { titleId: 'tmdb-movie:5', season: null, playlistId: null, episodes: null }]);
    s.setDiscFilms('d1', null, 'FP');
    expect(s.snapshot().discListings!.get('d1')).toEqual(seasons);
  });

  it('setDiscFilms refuses a film that would repeat a kept listing or pass eight, and writes nothing', () => {
    const s = new OwnerStore(dir);
    const share = { titleId: 'anilist:5', season: null, playlistId: null, episodes: { from: 1, to: 2 } };
    s.setDiscListings('d1', [share], 'FP');
    expect(() => s.setDiscFilms('d1', [{ titleId: 'anilist:5', playlistId: null }], 'FP')).toThrow('bad disc films');
    expect(s.snapshot().discListings!.get('d1')).toEqual([share]);
    expect(file().discListings!.d1).toBeDefined();
    const six = Array.from({ length: 6 }, (_, i) => ({ titleId: `anilist:${i + 10}`, season: 1, playlistId: null, episodes: null }));
    s.setDiscListings('d2', six, 'FP2');
    expect(() => s.setDiscFilms('d2', [1, 2, 3].map((n) => ({ titleId: `tmdb-movie:${n}`, playlistId: null })), 'FP2')).toThrow('bad disc films');
    expect(s.snapshot().discListings!.get('d2')).toEqual(six);
  });

  it('reattach gives a copy the newest listings for its fingerprint', () => {
    const s = new OwnerStore(dir);
    s.setDiscListings('d1', seasons, 'FP');
    s.reattach([{ id: 'd1', fingerprint: 'FP' }, { id: 'copy', fingerprint: 'FP' }]);
    expect(s.snapshot().discListings!.get('copy')).toEqual(seasons);
    expect(file().discListings!.copy).toBeDefined();
  });

  it('refuses a file whose listing has an unknown key', () => {
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ choices: {}, ownTitles: [], displayNames: {}, gate: null, discListings: { d1: { listings: [{ ...seasons[0], extra: 1 }], fingerprint: null, setAt: 1 } } }));
    expect(() => new OwnerStore(dir).snapshot()).toThrow();
  });

  it('setDiscFilms refuses films that would take a disc past eight listings, leaving the file as it was', () => {
    const s = new OwnerStore(dir);
    const seven = Array.from({ length: 7 }, (_, i) => ({ titleId: 'anilist:990', season: i + 1, playlistId: null, episodes: { from: i + 1, to: i + 1 } }));
    s.setDiscListings('d1', seven, 'FP');
    const before = readFileSync(join(dir, 'owner.json'), 'utf8');
    expect(() => s.setDiscFilms('d1', [{ titleId: 'tmdb-movie:5', playlistId: null }, { titleId: 'tmdb-movie:6', playlistId: null }], 'FP')).toThrow('bad disc films');
    expect(readFileSync(join(dir, 'owner.json'), 'utf8')).toBe(before);
  });

  it('reattach moves a copy from discListings to discFilms when the newest entry is film-shaped', () => {
    const s = new OwnerStore(dir);
    s.setDiscListings('copy', seasons, 'FP');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    s.setDiscListings('d1', films, 'FP');
    vi.restoreAllMocks();
    s.reattach([{ id: 'd1', fingerprint: 'FP' }, { id: 'copy', fingerprint: 'FP' }]);
    expect(file().discListings).toBeUndefined();
    expect(file().discFilms!.copy).toBeDefined();
    expect(s.snapshot().discListings!.get('copy')).toEqual(films);
  });

  it('reattach keeps the listings record of a disc an older server left in both records, as the snapshot reads it', () => {
    const asFilms = films.map((f) => ({ titleId: f.titleId, playlistId: f.playlistId }));
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({
      choices: {}, ownTitles: [], displayNames: {}, gate: null,
      // the films record is the newer: an older server wrote it without seeing the listings
      discFilms: { d1: { films: asFilms, fingerprint: 'OLD', setAt: 20 } },
      discListings: { d1: { listings: seasons, fingerprint: 'OLD', setAt: 10 } },
    }));
    const s = new OwnerStore(dir);
    expect(s.snapshot().discListings!.get('d1')).toEqual(seasons);
    s.reattach([{ id: 'd1', fingerprint: 'FP' }, { id: 'copy', fingerprint: 'FP' }]);
    expect(s.snapshot().discListings!.get('d1')).toEqual(seasons);
    expect(s.snapshot().discListings!.get('copy')).toEqual(seasons);
    expect(file().discFilms).toBeUndefined();
    expect(file().discListings!.d1).toMatchObject({ fingerprint: 'FP' });
  });
});
