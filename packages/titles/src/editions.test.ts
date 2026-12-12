// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { EditionTag } from '@seikou/nas/nas-api';
import type { DiscEvidence } from './disc-evidence';
import { setOf } from './edition-facts';
import { sortEditions, type EditionDisc } from './editions';
import type { OwnerEditions } from './owner-store';

interface Opts {
  readonly id?: string;
  readonly fp?: string | null;
  readonly disc?: number | null;
  readonly eps?: readonly number[] | null;
  readonly tag?: EditionTag | null;
  readonly audio?: readonly string[];
  readonly subtitles?: readonly string[];
  readonly titleLang?: string;
  readonly catalogue?: readonly string[];
  readonly playlists?: DiscEvidence['playlists'];
}

const d = (path: string, o: Opts = {}): EditionDisc => {
  const e: DiscEvidence = {
    discId: o.id ?? path,
    path,
    fingerprint: o.fp === undefined ? `fp:${path}` : o.fp,
    discTitles: o.titleLang ? [{ lang: o.titleLang, name: 'Paper Kite' }] : [],
    segments: path.split('/').slice(1),
    catalogueNumbers: o.catalogue ?? [],
    playlists: o.playlists ?? [{ id: '00001', durationS: 24 * 60, chapters: 6, clips: ['00001'] }],
    dynamicRange: null,
    languages: o.audio || o.subtitles ? { audio: o.audio ?? [], subtitles: o.subtitles ?? [] } : null,
  };
  return { e, disc: o.disc ?? null, tag: o.tag ?? null, episodes: o.eps ?? null };
};

const owner = (o: Partial<OwnerEditions> = {}): OwnerEditions => ({
  moves: o.moves ?? new Map(),
  names: o.names ?? new Map(),
  merged: o.merged ?? new Map(),
  preferred: o.preferred ?? new Map(),
});

/** First seen in the order given. */
const inOrder = (discs: readonly EditionDisc[]) => {
  const seen = new Map(discs.map((x, i) => [x.e.discId, i]));
  return (e: DiscEvidence): number => seen.get(e.discId) ?? 1e9;
};
const sort = (discs: readonly EditionDisc[], o: OwnerEditions = owner()) => sortEditions(discs, o, inOrder(discs));
const ids = (discs: readonly EditionDisc[]): string[] => discs.map((x) => x.e.discId);

const eps = (n: number): number[] => [2 * n - 1, 2 * n];
const jpVolumes = (dir: string, from = 1, to = 6): EditionDisc[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i).map((n) =>
    d(`${dir}/Paper Kite Vol.${n}`, { fp: `jp${n}`, disc: n, eps: eps(n), audio: ['jpn'], subtitles: ['jpn'], titleLang: 'jpn', catalogue: [`TCBD-99${n.toString().padStart(2, '0')}`] }));
const usDiscs = (dir: string, epsOf: (n: number) => number[] | null = () => null): EditionDisc[] =>
  [1, 2].map((n) => d(`${dir}/Disc ${n}`, { fp: `us${n}`, disc: n, eps: epsOf(n), audio: ['eng', 'jpn'], subtitles: ['eng'], titleLang: 'eng' }));

describe('sortEditions', () => {
  it('one set is one edition', () => {
    const discs = jpVolumes('m/Paper Kite Vol.1-6');
    const out = sort(discs);
    expect(out).toHaveLength(1);
    const [ed] = out;
    expect(ed!.key).toBe('set:jp1');
    expect(ids(ed!.discs)).toEqual(ids(discs));
    expect(ed!.region).toBe('JP');
    expect(ed!.publisher).toBe('TC Entertainment');
    expect(ed!.catalogueNumbers).toEqual(['TCBD-9901', 'TCBD-9902', 'TCBD-9903', 'TCBD-9904', 'TCBD-9905', 'TCBD-9906']);
    expect(ed!.languages).toEqual({ audio: ['jpn'], subtitles: ['jpn'] });
    expect(ed!.label).toBe('Japan · 6 discs');
    expect(ed!.firstSeen).toBe(0);
  });

  it('the same disc twice is one disc', () => {
    const discs = [...jpVolumes('m/Paper Kite Vol.1-6'), d('n/Spare/Paper Kite Vol.1', { id: 'copy', fp: 'jp1', disc: 1, eps: eps(1), audio: ['jpn'], titleLang: 'jpn' })];
    const out = sort(discs);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(7);
    expect(out[0]!.label).toBe('Japan · 6 discs');
  });

  it('a copy seen first does not split its set', () => {
    const copy = d('n/Paper Kite Vol.2', { id: 'copy', fp: 'jp2', disc: 2, eps: eps(2) });
    const discs = [copy, ...jpVolumes('m/Paper Kite Vol.1-6')];
    const out = sort(discs);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(7);
    expect(out[0]!.key).toBe('set:jp1');
  });

  it('removing a spare copy keeps the key', () => {
    const set = jpVolumes('m/Paper Kite Vol.1-6');
    const spare = d('n/Spare/Paper Kite Vol.3', { id: 'spare', fp: 'jp3', disc: 3, eps: eps(3) });
    const withSpare = sort([spare, ...set]);
    const without = sort(set);
    expect(withSpare.map((x) => x.key)).toEqual(['set:jp1']);
    expect(without.map((x) => x.key)).toEqual(withSpare.map((x) => x.key));
  });

  it('single volumes arriving one per folder join', () => {
    const discs = [...jpVolumes('m', 1, 3), ...jpVolumes('m', 4, 6)];
    expect(new Set(discs.map((x) => setOf(x.e))).size).toBe(6);
    const out = sort(discs);
    expect(out).toHaveLength(1);
    expect(out[0]!.key).toBe('set:jp1');
    expect(out[0]!.discs).toHaveLength(6);
  });

  it('single volumes join without known episodes', () => {
    const discs = [1, 2, 3].map((n) => d(`m/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n }));
    expect(sort(discs)).toHaveLength(1);
  });

  it('a colliding second set splits', () => {
    const us = usDiscs('m/Paper Kite US');
    const jp = jpVolumes('m/Paper Kite Vol.1-6');
    const out = sort([...us, ...jp]);
    expect(out.map((x) => x.key)).toEqual(['set:us1', 'set:jp1']);
    expect(ids(out[0]!.discs)).toEqual(ids(us));
    expect(ids(out[1]!.discs)).toEqual(ids(jp));
    expect(out[0]!.label).toBe('US · 2 discs');
    expect(out[0]!.region).toBe('US');
  });

  it('a second set covering the same episodes splits', () => {
    const us = usDiscs('m/Paper Kite US', (n) => Array.from({ length: 6 }, (_, i) => (n - 1) * 6 + i + 1));
    const jp = jpVolumes('m/Paper Kite Vol.3-6', 3, 6);
    const out = sort([...us, ...jp]);
    expect(out).toHaveLength(2);
    expect(ids(out[1]!.discs)).toEqual(ids(jp));
    expect(out[1]!.key).toBe('set:jp3');
  });

  it('two releases side by side under one show folder split', () => {
    const us = [1, 2].map((n) => d(`m/Paper Kite/Paper Kite US Disc ${n}`, { fp: `us${n}`, disc: n }));
    const jp = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Paper Kite/Paper Kite JP Vol.${n}`, { fp: `jp${n}`, disc: n }));
    expect(new Set([...us, ...jp].map((x) => setOf(x.e))).size).toBe(1);
    const out = sort([...us, ...jp]);
    expect(out.map((x) => ids(x.discs))).toEqual([ids(us), ids(jp)]);
    expect(out.map((x) => x.key)).toEqual(['set:us1', 'set:jp1']);
  });

  it('two releases side by side split by episodes alone', () => {
    const us = [1].map((n) => d(`m/Paper Kite/Paper Kite US Disc ${n}`, { fp: `us${n}`, disc: n, eps: [1, 2, 3, 4, 5, 6] }));
    const jp = [2, 3].map((n) => d(`m/Paper Kite/Paper Kite JP Vol.${n}`, { fp: `jp${n}`, disc: n, eps: eps(n) }));
    expect(sort([...us, ...jp])).toHaveLength(2);
  });

  it('a bonus disc sharing a number with a volume stays in its set', () => {
    const discs = [...jpVolumes('m/Paper Kite Vol.1-6'), d('m/Paper Kite Vol.1-6/Bonus', { fp: 'bonus', disc: 1, eps: [] })];
    const out = sort(discs);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(7);
  });

  it('a colliding second set splits with episodes unknown', () => {
    const us = usDiscs('m/Kiln Road US');
    const jp = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Kiln Road Vol.1-6/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n }));
    const out = sort([...us, ...jp]);
    expect(out.map((x) => ids(x.discs))).toEqual([ids(us), ids(jp)]);
  });

  it('a bonus disc of unknown episodes in its set folder stays', () => {
    const vols = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Kiln Road Vol.1-6/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n, eps: eps(n) }));
    const bonus = d('m/Kiln Road Vol.1-6/Kiln Road Bonus Disc', { fp: 'kb', disc: 1, eps: null });
    const out = sort([...vols, bonus]);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(7);
    expect(out[0]!.key).toBe('set:k1');
  });

  it('a bonus disc of unknown episodes beside flat volumes stays', () => {
    const vols = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n, eps: eps(n) }));
    const bonus = d('m/Kiln Road Bonus Disc', { fp: 'kb', disc: 1, eps: null });
    const out = sort([...vols, bonus]);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(7);
  });

  it('boxes numbered per box with disjoint known episodes join', () => {
    const box = (b: number): EditionDisc[] =>
      [1, 2, 3].map((n) => d(`m/Kiln Road BOX ${b}/Disc ${n}`, { fp: `b${b}d${n}`, disc: n, eps: eps((b - 1) * 3 + n) }));
    const out = sort([...box(1), ...box(2)]);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(6);
  });

  it('a merge cycle keeps both editions and their keys', () => {
    const us = usDiscs('m/Paper Kite US');
    const jp = jpVolumes('m/Paper Kite Vol.1-6');
    const out = sort([...us, ...jp], owner({ merged: new Map([['set:us1', 'set:jp1'], ['set:jp1', 'set:us1']]) }));
    expect(out.map((x) => [x.key, ids(x.discs)])).toEqual([['set:us1', ids(us)], ['set:jp1', ids(jp)]]);
  });

  it('flat volumes of unknown episodes after a colliding set split', () => {
    const us = usDiscs('m/Paper Kite US');
    const jp = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Paper Kite Vol.${n}`, { fp: `jp${n}`, disc: n }));
    const out = sort([...us, ...jp]);
    expect(out.map((x) => ids(x.discs))).toEqual([ids(us), ids(jp)]);
  });

  it('flat volumes of unknown episodes before a colliding set split', () => {
    const jp = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Paper Kite Vol.${n}`, { fp: `jp${n}`, disc: n }));
    const us = usDiscs('m/Paper Kite US');
    const out = sort([...jp, ...us]);
    expect(out.map((x) => ids(x.discs))).toEqual([ids(jp), ids(us)]);
  });

  it('a plainly named bonus disc of short playlists stays', () => {
    const short = [{ id: '00002', durationS: 600, chapters: 2, clips: ['00002'] }];
    const inSet = [1, 2, 3].map((n) => d(`m/Kiln Road Vol.1-3/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n }));
    const plainInSet = d('m/Kiln Road Vol.1-3/ZZZZ-0007', { fp: 'kb', disc: 1, playlists: short });
    expect(sort([...inSet, plainInSet])).toHaveLength(1);
    const flat = [1, 2, 3].map((n) => d(`m/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n }));
    const plainFlat = d('m/ZZZZ-0007', { fp: 'kb', disc: 1, playlists: short });
    expect(sort([...flat, plainFlat])).toHaveLength(1);
    expect(sort([plainFlat, ...flat])).toHaveLength(1);
  });

  it('a second disc in a volume folder counts as a bonus disc', () => {
    const discs = [
      d('m/Kiln Road Vol.1/Disc_1', { fp: 'k1', disc: 1 }),
      d('m/Kiln Road Vol.2/Disc_1', { fp: 'k2', disc: 2 }),
      d('m/Kiln Road Vol.2/Disc_2', { fp: 'k2b', disc: 1 }),
    ];
    expect(sort(discs)).toHaveLength(1);
  });

  it('a plain single volume clashing with a disc splits', () => {
    const set = [1, 2, 3].map((n) => d(`m/Kiln Road/Disc ${n}`, { fp: `d${n}`, disc: n }));
    const single = d('m/Kiln Road Vol.3', { fp: 'v3', disc: 3 });
    const out = sort([...set, single]);
    expect(out.map((x) => ids(x.discs))).toEqual([ids(set), [single.e.discId]]);
  });

  it('a marker in the show name marks no volume', () => {
    const us = [1, 2].map((n) => d(`m/Special Kiln US/Disc ${n}`, { fp: `us${n}`, disc: n }));
    const jp = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Special Kiln Vol.${n}`, { fp: `jp${n}`, disc: n }));
    expect(sort([...us, ...jp]).map((x) => ids(x.discs))).toEqual([ids(us), ids(jp)]);
    expect(sort([...jp, ...us]).map((x) => ids(x.discs))).toEqual([ids(jp), ids(us)]);
  });

  it('a marker beyond the show name still marks a bonus disc', () => {
    const jp = [1, 2, 3].map((n) => d(`m/Special Kiln Vol.${n}`, { fp: `jp${n}`, disc: n }));
    const bonus = d('m/Special Kiln 特典', { fp: 'jpb', disc: 1 });
    expect(sort([...jp, bonus])).toHaveLength(1);
    expect(sort([bonus, ...jp])).toHaveLength(1);
  });

  it('a single disc of another name in a set folder stays', () => {
    const vols = [1, 2, 3, 4, 5, 6].map((n) => d(`m/Kiln Road Vol.1-6/Kiln Road Vol.${n}`, { fp: `k${n}`, disc: n }));
    const sp = d('m/Kiln Road Vol.1-6/KILN_SP', { fp: 'ksp', disc: 1, playlists: [{ id: '00009', durationS: 40 * 60, chapters: 4, clips: ['00009'] }] });
    const out = sort([...vols, sp]);
    expect(out).toHaveLength(1);
    expect(out[0]!.discs).toHaveLength(7);
    expect(sort([sp, ...vols])).toHaveLength(1);
  });

  it('a tag groups discs across folders', () => {
    const tag = { key: 'a1b2c3', region: 'JP', label: 'Paper Kite JP BD' };
    const discs = [d('m/Paper Kite/Disc 1', { fp: 'a', disc: 1, tag }), d('n/Elsewhere/Disc 2', { fp: 'b', disc: 2, tag: { key: 'a1b2c3' } })];
    const out = sort(discs);
    expect(out).toHaveLength(1);
    expect(out[0]!.key).toBe('a1b2c3');
    expect(out[0]!.label).toBe('Paper Kite JP BD');
    expect(out[0]!.region).toBe('JP');
  });

  it('a new tag that fits joins the edition there, its key an alias', () => {
    const discs = [...jpVolumes('m/Paper Kite Vol.1-6'), d('n/Paper Kite Vol.7', { fp: 'jp7', disc: 7, eps: eps(7), tag: { key: 'ffee01' } })];
    const out = sort(discs);
    expect(out.map((x) => x.keys)).toEqual([['set:jp1', 'ffee01']]);
    expect(out[0]!.key).toBe('set:jp1');
    expect(out[0]!.label).toBe('Japan · 7 discs');
  });

  it('a new tag that clashes makes a new edition', () => {
    const discs = [...jpVolumes('m/Paper Kite Vol.1-6'), d('n/Paper Kite US Disc 1', { fp: 'us1', disc: 1, eps: [1, 2, 3, 4, 5, 6], tag: { key: 'ffee01', label: 'Paper Kite US' } })];
    const out = sort(discs);
    expect(out.map((x) => x.keys)).toEqual([['set:jp1'], ['ffee01']]);
    expect(out[1]!.label).toBe('Paper Kite US');
  });

  it('single-volume grabs, each with its own key, are one edition', () => {
    const grab = (n: number, key: string, fp = `g${n}`): EditionDisc => d(`m/Paper Kite Vol.${n}`, { fp, disc: n, tag: { key, region: 'JP', label: `Paper Kite Vol.${n}` } });
    const grabs = [grab(1, 'aa01'), grab(2, 'aa02'), grab(3, 'aa03')];
    const out = sort(grabs);
    expect(out.map((x) => [x.key, x.keys, ids(x.discs)])).toEqual([['aa01', ['aa01', 'aa02', 'aa03'], ids(grabs)]]);
    expect(out[0]!.region).toBe('JP');
    // one release's name stands for no edition of several grabs
    expect(out[0]!.label).toBe('Japan · 3 discs');
    // a later disc with one of the aliases lands there too
    const later = d('n/Elsewhere/Paper Kite Vol.4', { fp: 'g4', disc: 4, tag: { key: 'aa02' } });
    expect(sort([...grabs, later]).map((x) => ids(x.discs))).toEqual([[...ids(grabs), later.e.discId]]);
    // the owner's name, given under an alias, names the edition
    const named = sort(grabs, owner({ names: new Map([['aa03', { label: 'Paper Kite JP', region: null }]]) }));
    expect(named[0]!.label).toBe('Paper Kite JP');
    // a second release's grab that clashes is its own edition
    const us = d('n/Paper Kite US', { fp: 'u1', disc: 1, tag: { key: 'bb01', region: 'US' } });
    expect(sort([...grabs, us]).map((x) => [x.key, ids(x.discs)])).toEqual([['aa01', ids(grabs)], ['bb01', [us.e.discId]]]);
    // the owner's merge and move by an alias apply to the edition
    expect(sort([...grabs, us], owner({ merged: new Map([['bb01', 'aa03']]) })).map((x) => [x.key, x.discs.length])).toEqual([['aa01', 4]]);
    expect(sort([...grabs, us], owner({ moves: new Map([[us.e.discId, 'aa02']]) })).map((x) => [x.key, x.discs.length])).toEqual([['aa01', 4]]);
  });

  it('copies stay copies across a tagged and an untagged placement, in either order', () => {
    const tag = { key: 'cc01' };
    const us = usDiscs('m/Kiln Road US');
    // the grab holds a copy of the US Disc 1 and a different Disc 2, so it clashes with the US set
    const grab = [d('n/Grab/Disc 1', { id: 'copy1', fp: 'us1', disc: 1, tag }), d('n/Grab/Disc 2', { fp: 'z2', disc: 2, tag })];
    const want = [['cc01', ['m/Kiln Road US/Disc 1', 'copy1', 'n/Grab/Disc 2'].sort()], ['set:us1', ['m/Kiln Road US/Disc 2']]];
    const shape = (out: ReturnType<typeof sort>) => out.map((x) => [x.key, ids(x.discs).sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(shape(sort([...us, ...grab]))).toEqual(want);
    expect(shape(sort([...grab, ...us]))).toEqual(want);
  });

  it('owner move, name and merge win', () => {
    const us = usDiscs('m/Paper Kite US');
    const jp = jpVolumes('m/Paper Kite Vol.1-6');
    const moved = sort([...us, ...jp], owner({
      moves: new Map([[jp[5]!.e.discId, 'set:us1']]),
      names: new Map([['set:us1', { label: 'Kiln Road US', region: 'CA' }]]),
    }));
    expect(moved.map((x) => x.key)).toEqual(['set:us1', 'set:jp1']);
    expect(ids(moved[0]!.discs)).toEqual([...ids(us), jp[5]!.e.discId]);
    expect(moved[0]!.label).toBe('Kiln Road US');
    expect(moved[0]!.region).toBe('CA');
    expect(moved[1]!.discs).toHaveLength(5);

    const toNew = sort([...us, ...jp], owner({ moves: new Map([[us[1]!.e.discId, 'owner-made']]) }));
    expect(toNew.map((x) => x.key)).toEqual(['set:us1', 'owner-made', 'set:jp1']);

    const merged = sort([...us, ...jp], owner({ merged: new Map([['set:jp1', 'set:us1']]) }));
    expect(merged).toHaveLength(1);
    expect(merged[0]!.key).toBe('set:us1');
    expect(merged[0]!.discs).toHaveLength(8);

    const unknownTarget = sort([...us, ...jp], owner({ merged: new Map([['set:jp1', 'gone']]) }));
    expect(unknownTarget).toHaveLength(2);
  });

  it('a move wins over a tag', () => {
    const tag = { key: 'a1b2c3' };
    const discs = [d('m/A/Disc 1', { fp: 'a', disc: 1, tag }), d('m/A/Disc 2', { fp: 'b', disc: 2, tag })];
    const out = sort(discs, owner({ moves: new Map([['m/A/Disc 2', 'other']]) }));
    expect(out.map((x) => [x.key, ids(x.discs)])).toEqual([['a1b2c3', ['m/A/Disc 1']], ['other', ['m/A/Disc 2']]]);
  });

  it('the key survives a folder move', () => {
    const before = sort(jpVolumes('m/Paper Kite Vol.1-6'));
    const after = sort(jpVolumes('n/Archive/Paper Kite BOX').map((x) => ({ ...x, e: { ...x.e, discId: `new:${x.e.discId}` } })));
    expect(after.map((x) => x.key)).toEqual(before.map((x) => x.key));
  });

  it('moving the lowest disc out keeps the edition key', () => {
    const jp = jpVolumes('m/Paper Kite Vol.1-6');
    const out = sort(jp, owner({ moves: new Map([[jp[0]!.e.discId, 'elsewhere']]) }));
    expect(out.map((x) => x.key)).toEqual(['elsewhere', 'set:jp1']);
    expect(out[1]!.discs).toHaveLength(5);
  });

  it('labels are built from the facts', () => {
    const fr = [1, 2].map((n) => d(`m/Kiln Road FR/Disc ${n}`, { fp: `fr${n}`, disc: n, audio: ['fra', 'jpn'], subtitles: ['fra', 'eng'] }));
    expect(sort(fr)[0]!.label).toBe('2 discs');
    expect(sort([d('m/Kiln Road', { fp: 'x' })])[0]!.label).toBe('1 disc');
  });

  describe('an episode repeated where one disc ends and the next begins', () => {
    // a season whose disc 3 opens with the long cut of the episode disc 2 closes on
    const season = (codecOf2: string, ranges: readonly [number, number][]): EditionDisc[] =>
      ranges.map(([a, b], i) => {
        const codec = i === 1 ? codecOf2 : 'AVC';
        const e = (n: number): string => `E${n.toString().padStart(2, '0')}`;
        return d(`m/Harbor.Line.2019.1080p-grp/Harbor.Line.S02.1080p-grp/Harbor.Line.S02${e(a)}-${e(b)}.1080p.${codec}-grp`,
          { fp: `hl${i + 1}`, disc: i + 1, eps: Array.from({ length: b - a + 1 }, (_, k) => a + k) });
      });
    const overlapping: [number, number][] = [[1, 5], [6, 10], [10, 13], [14, 17], [18, 20]];

    it('is one edition, whatever the discs\' folders are called', () => {
      for (const codec of ['AVC', 'VC-1']) {
        const out = sort(season(codec, overlapping));
        expect(out.map((ed) => ed.discs.length)).toEqual([5]);
      }
    });

    it('still splits discs that share more than that episode, or that are not neighbours', () => {
      expect(sort(season('VC-1', [[1, 5], [6, 10], [9, 13]])).length).toBe(2);
      expect(sort(season('VC-1', [[1, 5], [6, 10], [11, 13], [10, 12]])).length).toBe(2);
    });
  });
});
