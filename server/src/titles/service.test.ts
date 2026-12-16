import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeStrict, normalizeTitle } from '@seikou/nas/title-text';
import { ArtCache } from '@seikou/titles/art';
import type { DiscEvidence } from './evidence';
import { OwnerStore } from '@seikou/titles/owner-store';
import { MATCH_RULES_VERSION } from '@seikou/titles/match';
import type { FolderCover } from '@seikou/titles/catalogue';
import type { MusicRelease, MusicSource } from '@seikou/titles/music-sources';
import { downloadRootNames, evidenceKey, fixtureSources, loadDiscDbOrNone, releaseFolderOf, TitleService } from './service';
import { SourceUnavailable } from '@seikou/titles/sources';
import type { Entry, EntryNames, MetadataSource } from '@seikou/titles/sources';
import type { EncodeTitle } from '@seikou/nas/encode-title';
import type { AnilistPlace, AnilistSeasons, TitleDetail } from '@seikou/nas/nas-api';
import type { TmdbSeason, TmdbSeasonIndex } from '@seikou/titles/season-labels';
import { buildEncodeCatalogue } from '@seikou/titles/encode-catalogue';
import { anilistSeries, buildCatalogue } from '@seikou/titles/catalogue';
import { encodeCatalogueOf } from '../routes/encodes';
import type { EncodeIndex } from '../encodes/index-store';
import { displayTitles } from '@seikou/titles/series-split';

// every catalogue build the service makes, counted
vi.mock('@seikou/titles/catalogue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@seikou/titles/catalogue')>();
  return { ...actual, buildCatalogue: vi.fn(actual.buildCatalogue) };
});
const buildCatalogueSpy = vi.mocked(buildCatalogue);

// Every title and path here is made up (ruling R4).

const DAY = 86_400_000;

function entry(id: string, names: Partial<EntryNames>, more: Partial<Entry> = {}): Entry {
  const source = id.startsWith('anilist:') ? 'anilist' : 'tmdb';
  return {
    source,
    id,
    kind: id.startsWith('tmdb-movie:') ? 'movie' : 'series',
    format: source === 'anilist' ? 'TV' : null,
    names: { english: null, romaji: null, native: null, synonyms: [], ...names },
    animation: source === 'anilist' ? true : null,
    year: null,
    episodes: null,
    runtimeMin: null,
    seasons: [],
    relations: [],
    poster: null,
    banner: null,
    ...more,
  };
}

/** TMDB's search answers carry no seasons; only the entry by id has them. */
const searchShape = (en: Entry): Entry => (en.source === 'tmdb' && en.kind === 'series' ? { ...en, seasons: [] } : en);

/**
 * A source answering fixed entries per normalised query (TMDB series as search shows them) and by id, counting calls;
 * `down` makes every call throw.
 */
function fake(results: Record<string, Entry[]>, more: readonly Entry[] = []): MetadataSource & { calls: string[]; down: boolean; failIds: Set<string>; byId: Map<string, Entry> } {
  const byKey = new Map(Object.entries(results).map(([q, es]) => [normalizeTitle(q), es]));
  const byId = new Map([...Object.values(results).flat(), ...more].map((en) => [en.id, en]));
  const src = {
    calls: [] as string[],
    down: false,
    failIds: new Set<string>(),
    byId,
    async search(query: string): Promise<Entry[]> {
      src.calls.push(`search:${normalizeTitle(query)}`);
      if (src.down) throw new SourceUnavailable('down');
      return (byKey.get(normalizeTitle(query)) ?? []).map(searchShape);
    },
    async entry(id: string): Promise<Entry | null> {
      src.calls.push(`entry:${id}`);
      if (src.down || src.failIds.has(id)) throw new SourceUnavailable('down');
      return byId.get(id) ?? null;
    },
  };
  return src;
}

function ev(path: string, titles: Record<string, string> = {}, fingerprint: string | null = null): DiscEvidence {
  return {
    discId: `id:${path}`,
    path,
    fingerprint,
    discTitles: Object.entries(titles).map(([lang, name]) => ({ lang, name })),
    segments: path.split('/').slice(1),
    catalogueNumbers: [],
    playlists: [],
    dynamicRange: null, languages: null,
  };
}

const EMBER = entry('anilist:100', { english: 'Ember Blade', romaji: 'Hinokiri no Ken', native: '火斬りの剣' }, { episodes: 12 });
const STARFALL = entry('anilist:400', { english: 'Starfall Traveler' }, { episodes: 12 });
const A = ev('media1/Anime/火斬りの剣/[BDMV][220629][火斬りの剣][Vol.1]', { jpn: '火斬りの剣' });
const A2 = ev('media1/Anime/火斬りの剣/[BDMV][220629][火斬りの剣][Vol.2]', { eng: 'Hinokiri no Ken' });
const B = ev('media1/Anime/Starfall Traveler/[BDMV] Starfall Traveler Vol.1', { eng: 'Starfall Traveler' });
const UNKNOWN = ev('media1/Misc/[BDMV] Nothing Like It', { eng: 'Nothing Like It' });

let dir: string;
let clock: number;
let timers: { fn: () => void; ms: number }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'title-service-'));
  clock = 1_000;
  timers = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function service(opts: {
  evidence: () => readonly DiscEvidence[]; anilist: MetadataSource; tmdb?: MetadataSource | null; owner?: OwnerStore; downloadRoots?: string[];
  musicbrainz?: MusicSource | null; discogs?: MusicSource | null; folderCover?: (dir: string) => Promise<FolderCover | null>; locateRelease?: (discId: string, group: string) => string | null;
  tmdbSeasons?: () => TmdbSeasonIndex | null;
}): TitleService {
  return new TitleService({
    tmdbSeasons: opts.tmdbSeasons ?? (() => null),
    musicbrainz: opts.musicbrainz ?? null,
    discogs: opts.discogs ?? null,
    folderCover: opts.folderCover ?? (async () => null),
    locateRelease: opts.locateRelease ?? (() => null),
    library: { evidence: opts.evidence },
    owner: opts.owner ?? new OwnerStore(dir),
    dataDir: dir,
    anilist: opts.anilist,
    tmdb: opts.tmdb ?? null,
    discdb: { lookup: () => null },
    art: new ArtCache(join(dir, 'art'), vi.fn()),
    downloadRoots: new Set(opts.downloadRoots ?? []),
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return () => timers.splice(timers.indexOf(t), 1);
    },
  });
}

interface File { cache: Record<string, { at: number; value: unknown[] }>; pool: Record<string, Entry>; entries: Record<string, { at: number; value: Entry }>; lastRunAt: number | null }
const metadata = (): File => JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')) as File;
const discsOf = (s: TitleService, id: string): number | undefined => s.catalogue().titles.find((t) => t.id === id)?.discs;
const reasonOf = (s: TitleService, d: DiscEvidence): string | undefined => s.catalogue().unsorted.find((u) => u.discId === d.discId)?.reason;

describe('TitleService', () => {
  it('builds the catalogue after a run and keeps it in metadata.json', async () => {
    const s = service({ evidence: () => [A], anilist: fake({ 火斬りの剣: [EMBER] }) });
    expect(s.catalogue().titles).toEqual([]);
    await s.runNow();
    expect(s.catalogue().titles.map((t) => t.id)).toEqual(['anilist:100']);
    expect(discsOf(s, 'anilist:100')).toBe(1);
    expect(existsSync(join(dir, 'metadata.json'))).toBe(true);
  });

  it('serves the last catalogue after a restart, before any run and with no source calls', async () => {
    await service({ evidence: () => [A], anilist: fake({ 火斬りの剣: [EMBER] }) }).runNow();
    const anilist = fake({ 火斬りの剣: [EMBER] });
    const s = service({ evidence: () => [A], anilist });
    expect(s.catalogue().titles.map((t) => t.id)).toEqual(['anilist:100']);
    await s.runNow();
    expect(anilist.calls).toEqual([]);
  });

  it('asks for posters stored before the sizes went up at the new sizes after a restart, with no source calls', async () => {
    const cover = 'https://s4.anilist.co/file/anilistcdn/media/anime/cover';
    const old = { small: `${cover}/small/bx100-Ab.jpg`, large: `${cover}/medium/bx100-Ab.jpg` };
    await service({ evidence: () => [A], anilist: fake({ 火斬りの剣: [{ ...EMBER, poster: old }] }) }).runNow();
    const anilist = fake({ 火斬りの剣: [EMBER] });
    const s = service({ evidence: () => [A], anilist });
    const poster = s.catalogue().titles[0]!.poster!;
    expect(s.catalogue().art(poster)).toEqual({ small: `${cover}/medium/bx100-Ab.jpg`, large: `${cover}/large/bx100-Ab.jpg` });
    expect(anilist.calls).toEqual([]);
  });

  it('makes no source calls when a run finds the evidence unchanged', async () => {
    const anilist = fake({ 火斬りの剣: [EMBER] });
    const s = service({ evidence: () => [A], anilist });
    await s.runNow();
    expect(anilist.calls.length).toBeGreaterThan(0);
    anilist.calls.length = 0;
    clock += DAY;
    await s.runNow();
    expect(anilist.calls).toEqual([]);
  });

  describe('matching rules version', () => {
    // entries as the sources give them now, with a start date field (null: unknown), so a rules bump has nothing to refresh
    const dated = { ...EMBER, startDate: null };
    const sources = () => fake({ 火斬りの剣: [dated], 'Hinokiri no Ken': [dated], 'Starfall Traveler': [{ ...STARFALL, startDate: null }] });
    const rewrite = (change: (data: Record<string, unknown>) => void): void => {
      const data = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')) as Record<string, unknown>;
      change(data);
      writeFileSync(join(dir, 'metadata.json'), JSON.stringify(data));
    };
    const evidence = () => [A, A2, B];

    it('on a rules bump, re-fetches once each cached entry a disc names that lacks a start date, before matching', async () => {
      // the first run's entries come from before start dates: EMBER has no field; STARFALL has one
      const old = fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER], 'Starfall Traveler': [{ ...STARFALL, startDate: 20190405 }] });
      await service({ evidence, anilist: old }).runNow();
      rewrite((d) => { d.rulesVersion = MATCH_RULES_VERSION - 1; });
      const fresh = { ...EMBER, startDate: 20220110 };
      const anilist = fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER], 'Starfall Traveler': [STARFALL] }, [fresh]);
      anilist.byId.set('anilist:100', fresh);
      const s = service({ evidence, anilist });
      clock += DAY;
      await s.runNow();
      expect(anilist.calls.filter((c) => c === 'entry:anilist:100')).toHaveLength(1);
      expect(anilist.calls.filter((c) => c === 'entry:anilist:400')).toHaveLength(0);
      expect(anilist.calls.filter((c) => c.startsWith('search:'))).toEqual([]);
      expect(metadata().pool['anilist:100']!.startDate).toBe(20220110);
      // the search results the matcher reads carry the refreshed entry too
      expect(Object.values(metadata().cache).some((d) => d.value.includes('anilist:100'))).toBe(true);
      // the next run refreshes nothing
      anilist.calls.length = 0;
      clock += DAY;
      await s.runNow();
      expect(anilist.calls).toEqual([]);
    });

    it('keeps an entry whose re-fetch fails, and still matches', async () => {
      await service({ evidence, anilist: fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER], 'Starfall Traveler': [STARFALL] }) }).runNow();
      rewrite((d) => { d.rulesVersion = MATCH_RULES_VERSION - 1; });
      const anilist = fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER], 'Starfall Traveler': [STARFALL] });
      anilist.failIds.add('anilist:100');
      const s = service({ evidence, anilist });
      clock += DAY;
      await s.runNow();
      expect(anilist.calls.filter((c) => c === 'entry:anilist:100').length).toBeGreaterThan(0);
      expect(metadata().pool['anilist:100']).toBeDefined();
      expect(s.catalogue().titles.map((t) => t.id).sort()).toEqual(['anilist:100', 'anilist:400']);
    });

    it('stores the rules version, and an unchanged one re-matches nothing', async () => {
      expect(Number.isSafeInteger(MATCH_RULES_VERSION)).toBe(true);
      await service({ evidence, anilist: sources() }).runNow();
      expect((metadata() as unknown as { rulesVersion: unknown }).rulesVersion).toBe(MATCH_RULES_VERSION);
      expect((metadata() as unknown as { version: unknown }).version).toBe(2);
      const anilist = sources();
      const s = service({ evidence, anilist });
      clock += DAY;
      await s.runNow();
      expect(s.status().groupsTotal).toBe(0);
      expect(anilist.calls).toEqual([]);
    });

    it('re-matches every disc when the stored version differs or is missing, from the cache, with no new source calls', async () => {
      for (const change of [(d: Record<string, unknown>) => { d.rulesVersion = MATCH_RULES_VERSION - 1; }, (d: Record<string, unknown>) => { delete d.rulesVersion; }]) {
        await service({ evidence, anilist: sources() }).runNow();
        rewrite(change);
        const anilist = sources();
        const s = service({ evidence, anilist });
        // the older file loads, it isn't set aside
        expect(readdirSync(dir).filter((f) => f.includes('corrupt'))).toEqual([]);
        expect(s.catalogue().titles.map((t) => t.id).sort()).toEqual(['anilist:100', 'anilist:400']);
        clock += DAY;
        await s.runNow();
        expect(s.status().groupsTotal).toBe(2);
        expect(s.status().groupsDone).toBe(2);
        expect(anilist.calls).toEqual([]);
        expect((metadata() as unknown as { rulesVersion: unknown }).rulesVersion).toBe(MATCH_RULES_VERSION);
        // and the next run is back to nothing
        await s.runNow();
        expect(s.status().groupsTotal).toBe(0);
        rmSync(join(dir, 'metadata.json'));
      }
    });
  });

  it('keeps filed discs filed when the source is unreachable, marks the new groups and retries them next run (Review Focus 2)', async () => {
    const anilist = fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER], 'Starfall Traveler': [STARFALL] });
    let evidence: DiscEvidence[] = [A];
    const s = service({ evidence: () => evidence, anilist });
    await s.runNow();
    expect(discsOf(s, 'anilist:100')).toBe(1);

    // A2 joins A's group (so the group is matched again), B is a new group, and the source is down
    evidence = [A, A2, B];
    anilist.down = true;
    clock += 60_000;
    await s.runNow();
    expect(discsOf(s, 'anilist:100')).toBe(1);
    expect(reasonOf(s, A)).toBeUndefined();
    expect(reasonOf(s, A2)).toBe('source-unreachable');
    expect(reasonOf(s, B)).toBe('source-unreachable');

    anilist.down = false;
    anilist.calls.length = 0;
    clock += 60_000;
    await s.runNow();
    expect(anilist.calls).toContain(`search:${normalizeTitle('Hinokiri no Ken')}`);
    expect(anilist.calls).toContain(`search:${normalizeTitle('Starfall Traveler')}`);
    expect(discsOf(s, 'anilist:100')).toBe(2);
    expect(discsOf(s, 'anilist:400')).toBe(1);
    expect(s.catalogue().unsorted).toEqual([]);
  });

  it('counts groups in its status during a run', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inner = fake({ 火斬りの剣: [EMBER], 'Starfall Traveler': [STARFALL] });
    const anilist: MetadataSource = {
      search: async (q, o) => {
        await gate;
        return inner.search(q, o);
      },
      entry: (id) => inner.entry(id),
    };
    const s = service({ evidence: () => [A, B], anilist });
    expect(s.status()).toEqual({ running: false, groupsDone: 0, groupsTotal: 0, filed: 0, unsorted: 0, music: 0, lastRunAt: null, tmdb: false, gate: 'owners' });
    const run = s.runNow();
    await Promise.resolve();
    expect(s.status()).toMatchObject({ running: true, groupsDone: 0, groupsTotal: 2 });
    release();
    await run;
    expect(s.status()).toEqual({ running: false, groupsDone: 2, groupsTotal: 2, filed: 2, unsorted: 0, music: 0, lastRunAt: clock, tmdb: false, gate: 'owners' });
  });

  it('lets other work through between the folders of a run, so requests are answered while it matches', async () => {
    const discs = Array.from({ length: 30 }, (_, i) => ev(`media1/Shelf ${i}/Quiet Harbor ${i}`));
    const s = service({ evidence: () => discs, anilist: fake({}) });
    let turns = 0;
    let done = false;
    const count = (): void => {
      turns++;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    await s.runNow();
    done = true;
    expect(turns).toBeGreaterThanOrEqual(30);
  });

  it("dates a disc's addedAt at its first sighting, unchanged by later runs", async () => {
    let evidence: DiscEvidence[] = [A];
    const anilist = fake({ 火斬りの剣: [EMBER], 'Starfall Traveler': [STARFALL] });
    const s = service({ evidence: () => evidence, anilist });
    clock = 5_000;
    await s.runNow();
    evidence = [{ ...A, catalogueNumbers: ['ABCD-12345'] }, B]; // A changed, so it is matched again
    clock = 9_000;
    await s.runNow();
    const added = (id: string): number | undefined => s.catalogue().titles.find((t) => t.id === id)?.addedAt;
    expect(added('anilist:100')).toBe(5_000);
    expect(added('anilist:400')).toBe(9_000);
    expect(service({ evidence: () => evidence, anilist }).catalogue().titles.find((t) => t.id === 'anilist:100')?.addedAt).toBe(5_000);
  });

  it('orders copies on the Downloads roots it is given last (C1)', async () => {
    const dl = ev('media0-dl/Anime/火斬りの剣/[BDMV][220629][火斬りの剣][Vol.1]', { jpn: '火斬りの剣' });
    const s = service({ evidence: () => [dl, A], anilist: fake({ 火斬りの剣: [EMBER] }), downloadRoots: ['media0-dl'] });
    await s.runNow();
    const copies = s.catalogue().detail('anilist:100')!.seasons[0]!.discs[0]!.copies;
    expect(copies.map((c) => c.root)).toEqual(['media1', 'media0-dl']);
  });

  it('names the roots in the Downloads group', () => {
    expect([...downloadRootNames([{ name: 'media1', dir: '/a' }, { name: 'media1-dl', dir: '/b', group: 'Downloads' }, { name: 'x', dir: '/c', group: 'Other' }])]).toEqual(['media1-dl']);
  });

  it('loads the whole PREQUEL/SEQUEL chain of a filed entry, so its series is not provisional (C2)', async () => {
    const s1 = entry('anilist:300', { english: 'Ember Blade' }, { year: 2019, relations: [{ type: 'SEQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }] });
    const s2 = entry('anilist:120', { english: 'Ember Blade Season 2' }, {
      year: 2021, episodes: 12,
      relations: [
        { type: 'PREQUEL', id: 'anilist:300', format: 'TV', startDate: 20190405 },
        { type: 'SEQUEL', id: 'anilist:450', format: 'TV', startDate: 20230701 },
      ],
    });
    const s3 = entry('anilist:450', { english: 'Ember Blade Season 3' }, { year: 2023, relations: [{ type: 'PREQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }] });
    const disc = ev('media1/Anime/[BDMV] Ember Blade Season 2 Vol.1', { eng: 'Ember Blade Season 2' });
    const anilist = fake({ 'Ember Blade': [s2] }, [s1, s3]);
    const s = service({ evidence: () => [disc], anilist });
    await s.runNow();
    expect(s.catalogue().titles.map((t) => t.id)).toEqual(['anilist:300']);
    expect(s.catalogue().provisional).toEqual([]);
    expect(Object.keys(metadata().entries).sort()).toEqual(['anilist:120', 'anilist:300', 'anilist:450']);
  });

  describe('the entries between two seasons', () => {
    const rel = (type: string, id: string, format: string) => ({ type, id, format, startDate: null });
    const heldFile = (): string[] => {
      const f = JSON.parse(readFileSync(join(dir, 'encode-entries.json'), 'utf8')) as { entries: Record<string, Entry> };
      return Object.keys(f.entries).sort();
    };
    /** Willow Gate (TV) then `between` non-TV entries, then Willow Gate Dusk (TV), each linked to its neighbours. */
    function willow(between: number): { entries: Entry[]; disc1: DiscEvidence; disc2: DiscEvidence } {
      const first = entry('anilist:600', { english: 'Willow Gate' }, { year: 2018, episodes: 12, relations: [rel('SEQUEL', 'anilist:601', 'MOVIE')] });
      const mids = Array.from({ length: between }, (_, i) => entry(`anilist:${601 + i}`, { english: `Willow Gate Special ${i + 1}` }, {
        format: i === 0 ? 'MOVIE' : 'SPECIAL', year: 2019,
        relations: [
          rel('PREQUEL', i === 0 ? 'anilist:600' : `anilist:${600 + i}`, i === 0 ? 'TV' : 'SPECIAL'),
          rel('SEQUEL', i === between - 1 ? 'anilist:700' : `anilist:${602 + i}`, i === between - 1 ? 'TV' : 'SPECIAL'),
        ],
      }));
      const last = entry('anilist:700', { english: 'Willow Gate Dusk' }, { year: 2020, episodes: 12, relations: [rel('PREQUEL', `anilist:${600 + between}`, between === 0 ? 'TV' : 'SPECIAL')] });
      return {
        entries: [first, ...mids, last],
        disc1: ev('media1/Anime/Willow Gate/[BDMV] Willow Gate Vol.1', { eng: 'Willow Gate' }),
        disc2: ev('media1/Anime/Willow Gate Dusk/[BDMV] Willow Gate Dusk Vol.1', { eng: 'Willow Gate Dusk' }),
      };
    }
    const sourceFor = (w: ReturnType<typeof willow>): ReturnType<typeof fake> =>
      fake({ 'Willow Gate': [w.entries[0]!], 'Willow Gate Dusk': [w.entries.at(-1)!] }, w.entries);

    it('fetches the film between two seasons', async () => {
      const w = willow(1);
      const anilist = sourceFor(w);
      const s = service({ evidence: () => [w.disc1, w.disc2], anilist });
      await s.runNow();
      await s.encodeEntriesIdle();
      expect(discsOf(s, 'anilist:600')).toBeGreaterThan(0);
      expect(anilist.calls).toContain('entry:anilist:601');
      expect(heldFile()).toEqual(['anilist:601']);
    });

    it('stops at 3 hops', async () => {
      const w = willow(5);
      const anilist = sourceFor(w);
      const s = service({ evidence: () => [w.disc1, w.disc2], anilist });
      await s.runNow();
      await s.encodeEntriesIdle();
      expect(heldFile()).toEqual(['anilist:603', 'anilist:604', 'anilist:605']);
      expect(anilist.calls).not.toContain('entry:anilist:602');
      expect(anilist.calls).not.toContain('entry:anilist:601');
    });

    it('fetches one entry at a time through the source, never a TV entry beside them', async () => {
      const w = willow(3);
      const anilist = sourceFor(w);
      const s = service({ evidence: () => [w.disc1, w.disc2], anilist });
      await s.runNow();
      await s.encodeEntriesIdle();
      const between = anilist.calls.filter((c) => /^entry:anilist:60[1-3]$/.test(c));
      expect(between).toEqual(['entry:anilist:603', 'entry:anilist:602', 'entry:anilist:601']);
      expect(anilist.calls.filter((c) => c === 'entry:anilist:600').length).toBeLessThanOrEqual(1);
    });

    it('prunes in-between entries no root needs', async () => {
      const w = willow(1);
      const anilist = sourceFor(w);
      let evidence = [w.disc1, w.disc2];
      const s = service({ evidence: () => evidence, anilist });
      await s.runNow();
      await s.encodeEntriesIdle();
      expect(heldFile()).toEqual(['anilist:601']);
      // while a root stands the film stays
      s.entriesFor([999]);
      await s.encodeEntriesIdle();
      expect(heldFile()).toEqual(['anilist:601']);
      evidence = [];
      clock += 8 * DAY;
      await s.runNow();
      s.entriesFor([999]);
      await s.encodeEntriesIdle();
      expect(heldFile().includes('anilist:601')).toBe(false);
    });
  });

  it('loads at most 30 entries of one chain', async () => {
    const chain = Array.from({ length: 40 }, (_, i) => entry(`anilist:${1000 + i}`, { english: i === 0 ? 'Long Saga' : `Long Saga Part ${i + 1}` }, {
      year: 2000 + i, episodes: 12,
      relations: i < 39 ? [{ type: 'SEQUEL', id: `anilist:${1001 + i}`, format: 'TV', startDate: (2001 + i) * 10000 + 101 }] : [],
    }));
    const disc = ev('media1/Anime/[BDMV] Long Saga Vol.1', { eng: 'Long Saga' });
    const anilist = fake({ 'Long Saga': [chain[0]!] }, chain);
    const s = service({ evidence: () => [disc], anilist });
    await s.runNow();
    expect(discsOf(s, 'anilist:1000')).toBe(1);
    expect(Object.keys(metadata().entries).length).toBe(30);
  });

  it('keeps a filed disc when loading its chain fails, and loads the rest next run (C2, C5)', async () => {
    const s1 = entry('anilist:300', { english: 'Ember Blade' }, { year: 2019, episodes: 12, relations: [{ type: 'SEQUEL', id: 'anilist:120', format: 'TV', startDate: 20210407 }] });
    const s2 = entry('anilist:120', { english: 'Ember Blade Season 2' }, { year: 2021, relations: [{ type: 'PREQUEL', id: 'anilist:300', format: 'TV', startDate: 20190405 }] });
    const disc = ev('media1/Anime/[BDMV] Ember Blade Vol.1', { eng: 'Ember Blade' });
    const anilist = fake({ 'Ember Blade': [s1] }, [s2]);
    anilist.failIds.add('anilist:120');
    const s = service({ evidence: () => [disc], anilist });
    await s.runNow();
    expect(discsOf(s, 'anilist:300')).toBe(1);
    expect(Object.keys(metadata().entries)).toEqual(['anilist:300']);

    anilist.failIds.clear();
    clock += 60_000;
    await s.runNow();
    expect(discsOf(s, 'anilist:300')).toBe(1);
    expect(Object.keys(metadata().entries).sort()).toEqual(['anilist:120', 'anilist:300']);
  });

  it('loads the entries owner choices name, so those discs leave Unsorted (C3)', async () => {
    const owner = new OwnerStore(dir);
    owner.setChoice(UNKNOWN.discId, null, { kind: 'title', titleId: 'tmdb-movie:77', season: null, disc: null });
    const tmdb = fake({}, [entry('tmdb-movie:77', { english: 'Nothing Like It' }, { year: 2020 })]);
    const s = service({ evidence: () => [UNKNOWN], anilist: fake({}), tmdb, owner });
    await s.runNow();
    expect(tmdb.calls).toContain('entry:tmdb-movie:77');
    expect(discsOf(s, 'tmdb-movie:77')).toBe(1);
    expect(s.catalogue().unsorted).toEqual([]);
  });

  it('reattaches owner choices to the present discs before building (C4)', async () => {
    const owner = new OwnerStore(dir);
    owner.setChoice('id:old-place', 'FP1', { kind: 'hidden' });
    const moved = ev('media1/Misc/[BDMV] Nothing Like It', {}, 'FP1');
    const reattach = vi.spyOn(owner, 'reattach');
    const s = service({ evidence: () => [moved], anilist: fake({}), owner });
    await s.runNow();
    expect(reattach).toHaveBeenCalledWith([{ id: moved.discId, fingerprint: 'FP1' }]);
    expect(s.catalogue().hidden.map((d) => d.discId)).toEqual([moved.discId]);
  });

  it('rebuilds the catalogue after a choice change with no source calls (C6)', async () => {
    const owner = new OwnerStore(dir);
    const anilist = fake({ 火斬りの剣: [EMBER] });
    const s = service({ evidence: () => [A], anilist, owner });
    await s.runNow();
    anilist.calls.length = 0;
    owner.setChoice(A.discId, null, { kind: 'hidden' });
    s.rebuild();
    expect(s.catalogue().titles).toEqual([]);
    expect(s.catalogue().hidden.map((d) => d.discId)).toEqual([A.discId]);
    expect(anilist.calls).toEqual([]);
  });

  it('retries Unsorted weekly', async () => {
    const anilist = fake({});
    const s = service({ evidence: () => [UNKNOWN], anilist });
    await s.runNow();
    expect(reasonOf(s, UNKNOWN)).toBe('no-title');
    anilist.calls.length = 0;
    clock += 6 * DAY;
    await s.runNow();
    expect(anilist.calls).toEqual([]);
    clock += 2 * DAY;
    await s.runNow();
    expect(anilist.calls).toContain(`search:${normalizeTitle('Nothing Like It')}`);
  });

  it('retries an Unsorted DVD weekly without matching the Blu-rays of its folder again', async () => {
    const bluray = ev('media1/Anime/[BDMV] Starfall Traveler Vol.1', { eng: 'Starfall Traveler', jpn: '星降りの旅人' });
    const dvd: DiscEvidence = { ...ev('media1/Anime/[DVD] Nothing Like It', { eng: 'Nothing Like It' }), format: 'dvd', playlists: [{ id: 'T01', durationS: 1500, chapters: 6, clips: ['V010001'] }] };
    const anilist = fake({ 'Starfall Traveler': [STARFALL] });
    const s = service({ evidence: () => [bluray, dvd], anilist });
    await s.runNow();
    expect(discsOf(s, 'anilist:400')).toBe(1);
    expect(reasonOf(s, dvd)).toBe('no-title');
    const blurayQueries = anilist.calls.filter((c) => !c.includes(normalizeTitle('Nothing Like It')));
    expect(blurayQueries.length).toBeGreaterThan(0);
    anilist.calls.length = 0;
    clock += 8 * DAY;
    await s.runNow();
    expect(anilist.calls).toContain(`search:${normalizeTitle('Nothing Like It')}`);
    // the Blu-ray's lookups that found nothing would be asked again if its folder were matched again
    expect(anilist.calls.filter((c) => !c.includes(normalizeTitle('Nothing Like It')))).toEqual([]);
    expect(discsOf(s, 'anilist:400')).toBe(1);
    expect(reasonOf(s, dvd)).toBe('no-title');
  });

  it('runs on its timer when the weekly retry is due', async () => {
    const anilist = fake({});
    const s = service({ evidence: () => [UNKNOWN], anilist });
    await s.runNow();
    anilist.calls.length = 0;
    expect(timers.length).toBe(1);
    expect(timers[0]!.ms).toBeLessThanOrEqual(DAY);
    clock += DAY;
    timers[0]!.fn();
    await Promise.resolve();
    expect(anilist.calls).toEqual([]);
    clock += 7 * DAY;
    timers[timers.length - 1]!.fn();
    await vi.waitFor(() => expect(anilist.calls.length).toBeGreaterThan(0));
    s.close();
  });

  it('refreshes entries older than 30 days monthly, and drops search results older than 30 days from metadata.json', async () => {
    const anilist = fake({ 火斬りの剣: [EMBER] });
    const s = service({ evidence: () => [A], anilist });
    await s.runNow();
    expect(Object.keys(metadata().cache)).toContain(`anilist:${normalizeStrict('火斬りの剣')}`);
    anilist.byId.set('anilist:100', { ...EMBER, names: { ...EMBER.names, english: 'Ember Blade (renamed)' } });
    anilist.calls.length = 0;
    clock += 31 * DAY;
    await s.runNow();
    expect(anilist.calls).toEqual(['entry:anilist:100']);
    expect(s.catalogue().titles[0]!.names.english).toBe('Ember Blade (renamed)');
    expect(Object.keys(metadata().cache).filter((k) => !k.includes('-entry:'))).toEqual([]);
    anilist.calls.length = 0;
    clock += DAY;
    await s.runNow();
    expect(anilist.calls).toEqual([]);
  });

  it('matches a box family together, so an added Box 2 is numbered after an unchanged Box 1 (T8b)', async () => {
    const tmdb = fake({ Brasswick: [entry('tmdb-tv:7', { english: 'Brasswick' }, { seasons: [{ number: 1, episodes: 12, runtimeMin: 24 }] })] });
    const box1 = [ev('media1/TV/Brasswick/Brasswick BOX 1/DISC1'), ev('media1/TV/Brasswick/Brasswick BOX 1/DISC2')];
    const box2 = ev('media1/TV/Brasswick/Brasswick BOX 2/DISC1');
    let evidence = [...box1];
    const s = service({ evidence: () => evidence, anilist: fake({}), tmdb });
    await s.runNow();
    expect(discsOf(s, 'tmdb-tv:7')).toBe(2);
    evidence = [...box1, box2];
    clock += 60_000;
    await s.runNow();
    expect(s.catalogue().unsorted).toEqual([]);
    const slots = s.catalogue().detail('tmdb-tv:7')!.seasons[0]!.discs;
    expect(slots.map((d) => [d.number, d.copies[0]!.discId])).toEqual([[1, box1[0]!.discId], [2, box1[1]!.discId], [3, box2.discId]]);
  });

  it('caches an entry lookup that found nothing, and asks again only on the weekly retry (T8c)', async () => {
    const s1 = entry('anilist:300', { english: 'Ember Blade' }, { year: 2019, episodes: 12, relations: [{ type: 'SEQUEL', id: 'anilist:999', format: 'TV', startDate: 20210407 }] });
    const disc = ev('media1/Anime/[BDMV] Ember Blade Vol.1', { eng: 'Ember Blade' });
    const anilist = fake({ 'Ember Blade': [s1] });
    const s = service({ evidence: () => [disc], anilist });
    await s.runNow();
    expect(anilist.calls).toContain('entry:anilist:999');
    anilist.calls.length = 0;
    clock += DAY;
    await s.runNow();
    expect(anilist.calls).toEqual([]);
    expect(service({ evidence: () => [disc], anilist }).catalogue().titles.map((t) => t.id)).toEqual(['anilist:300']);
    clock += 7 * DAY;
    await s.runNow();
    expect(anilist.calls).toEqual(['entry:anilist:999']);
  });

  it('keeps a filed disc whose evidence changed during an outage filed until a re-match succeeds (T8d)', async () => {
    const anilist = fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER] });
    let evidence: DiscEvidence[] = [A];
    const s = service({ evidence: () => evidence, anilist });
    await s.runNow();
    const changed = { ...A, discTitles: [...A.discTitles, { lang: 'eng', name: 'Hinokiri no Ken' }] };
    evidence = [changed];
    anilist.down = true;
    clock += 60_000;
    await s.runNow();
    expect(discsOf(s, 'anilist:100')).toBe(1);
    expect(s.catalogue().unsorted).toEqual([]);
    anilist.down = false;
    anilist.calls.length = 0;
    clock += 60_000;
    await s.runNow();
    expect(anilist.calls).toContain(`search:${normalizeTitle('Hinokiri no Ken')}`);
    expect(discsOf(s, 'anilist:100')).toBe(1);
    anilist.calls.length = 0;
    clock += 60_000;
    await s.runNow();
    expect(anilist.calls).toEqual([]);
  });

  it('logs a failed run and still makes the run queued during it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inner = fake({ 火斬りの剣: [EMBER] });
    let first = true;
    const anilist: MetadataSource = {
      search: async (q, o) => {
        if (first) {
          first = false;
          await gate;
          throw new Error('boom');
        }
        return inner.search(q, o);
      },
      entry: (id) => inner.entry(id),
    };
    const s = service({ evidence: () => [A], anilist });
    const run = s.runNow();
    void s.runNow(); // a scan finishing during the run
    release();
    await run;
    expect(error).toHaveBeenCalledWith('title matching failed', expect.any(Error));
    expect(discsOf(s, 'anilist:100')).toBe(1);
    error.mockRestore();
  });

  it.each([
    ['not JSON', '{'],
    ['the wrong shape', JSON.stringify({ version: 1, matches: 'x' })],
    ['a bad entry', JSON.stringify({ version: 2, matches: [], entries: { a: { at: 1 } }, cache: {}, pool: {}, discs: {}, firstSeen: {}, lastRunAt: null, lastRetryAt: null, lastRefreshAt: null })],
    ['a cache naming an entry the pool lacks', JSON.stringify({ version: 2, matches: [], entries: {}, cache: { 'anilist:x': { at: 1, value: ['anilist:1'] } }, pool: {}, discs: {}, firstSeen: {}, lastRunAt: null, lastRetryAt: null, lastRefreshAt: null })],
  ])('sets a metadata.json that is %s aside and starts afresh (T8e)', async (_, text) => {
    writeFileSync(join(dir, 'metadata.json'), text);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const anilist = fake({ 火斬りの剣: [EMBER] });
    const s = service({ evidence: () => [A], anilist });
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    expect(s.catalogue().titles).toEqual([]);
    expect(readdirSync(dir)).toContain(`metadata.json.corrupt-${clock}`);
    expect(existsSync(join(dir, 'metadata.json'))).toBe(false);
    await s.runNow();
    expect(discsOf(s, 'anilist:100')).toBe(1);
  });

  it('entriesFor answers from what is cached, fetches the chain in the background and never waits for it', async () => {
    const rel = (type: string, id: string, format: string) => ({ type, id, format, startDate: null });
    const a = entry('anilist:900', { english: 'Comet One' }, { relations: [rel('SEQUEL', 'anilist:901', 'TV')] });
    const b = entry('anilist:901', { english: 'Comet Two' }, { relations: [rel('PREQUEL', 'anilist:900', 'TV')] });
    const anilist = fake({}, [a, b]);
    const s = service({ evidence: () => [], anilist });
    // nothing is known yet: an empty answer at once, with lookups started behind it
    expect(s.entriesFor([901]).size).toBe(0);
    await s.encodeEntriesIdle();
    expect(anilist.calls).toEqual(['entry:anilist:901', 'entry:anilist:900']);
    const known = s.entriesFor([901]);
    expect([...known.keys()].sort()).toEqual([900, 901]);
    expect(known.get(900)?.names.english).toBe('Comet One');
    const before = anilist.calls.length;
    s.entriesFor([901]);
    await s.encodeEntriesIdle();
    expect(anilist.calls.length).toBe(before);
  });

  it('close stops the background fetch for entriesFor: nothing more is asked after it', async () => {
    const rel = (type: string, id: string, format: string) => ({ type, id, format, startDate: null });
    const a = entry('anilist:900', { english: 'Comet One' }, { relations: [rel('SEQUEL', 'anilist:901', 'TV')] });
    const b = entry('anilist:901', { english: 'Comet Two' }, { relations: [rel('PREQUEL', 'anilist:900', 'TV')] });
    const anilist = fake({}, [a, b]);
    const s = service({ evidence: () => [], anilist });
    s.entriesFor([901]);
    s.close();
    await s.encodeEntriesIdle();
    // the lookup already under way finishes; its chain (anilist:900) is not followed
    expect(anilist.calls).toEqual(['entry:anilist:901']);
    s.entriesFor([5]);
    await s.encodeEntriesIdle();
    expect(anilist.calls).toEqual(['entry:anilist:901']);
  });

  it('entriesFor does not ask again for an entry the source lacks until ten minutes pass', async () => {
    const anilist = fake({});
    const s = service({ evidence: () => [], anilist });
    s.entriesFor([5]);
    await s.encodeEntriesIdle();
    s.entriesFor([5]);
    await s.encodeEntriesIdle();
    expect(anilist.calls).toEqual(['entry:anilist:5']);
    clock += 11 * 60_000;
    s.entriesFor([5]);
    await s.encodeEntriesIdle();
    expect(anilist.calls).toEqual(['entry:anilist:5', 'entry:anilist:5']);
  });

  it('loaded encode entries survive a restart with no source, and pruning drops an entry no encode references', async () => {
    const rel = (type: string, id: string) => ({ type, id, format: 'TV', startDate: null });
    const a = entry('anilist:900', { english: 'Comet One' }, { relations: [rel('SEQUEL', 'anilist:901')] });
    const b = entry('anilist:901', { english: 'Comet Two' }, { relations: [rel('PREQUEL', 'anilist:900')] });
    const c = entry('anilist:950', { english: 'Other' });
    const anilist = fake({}, [a, b, c]);
    const s = service({ evidence: () => [], anilist });
    s.entriesFor([901, 950]);
    await s.encodeEntriesIdle();
    s.close();
    const offline = fake({});
    offline.down = true;
    const again = service({ evidence: () => [], anilist: offline });
    expect([...again.entriesFor([901, 950]).keys()].sort()).toEqual([900, 901, 950]);
    await again.encodeEntriesIdle();
    expect(offline.calls).toEqual([]);
    // 950 is no longer referenced: gone from memory and from the file
    expect([...again.entriesFor([901]).keys()].sort()).toEqual([900, 901]);
    const third = service({ evidence: () => [], anilist: offline });
    expect([...third.entriesFor([950]).keys()]).toEqual([]);
  });

  describe('stored encode entries', () => {
    const tvRel = (type: string, n: number) => ({ type, id: `anilist:${n}`, format: 'TV', startDate: null });
    /** A TV chain of `n` entries from anilist:1000, each linked to its neighbours. */
    const chain = (n: number): Entry[] => Array.from({ length: n }, (_, i) => entry(`anilist:${1000 + i}`, { english: `Comet ${i + 1}` }, {
      relations: [...(i > 0 ? [tvRel('PREQUEL', 1000 + i - 1)] : []), ...(i < n - 1 ? [tvRel('SEQUEL', 1000 + i + 1)] : [])],
    }));
    const store = (es: readonly Entry[]): void => {
      writeFileSync(join(dir, 'encode-entries.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(es.map((en) => [en.id, en])) }));
    };
    const storedIds = (): string[] =>
      Object.keys((JSON.parse(readFileSync(join(dir, 'encode-entries.json'), 'utf8')) as { entries: Record<string, unknown> }).entries).sort();

    it('pruning keeps the entries beyond an intermediate the walk could not reach', async () => {
      const [a, , c] = chain(3); // 1001 is neither stored nor fetchable
      store([a!, c!]);
      const anilist = fake({});
      anilist.failIds.add('anilist:1001');
      const s = service({ evidence: () => [], anilist });
      s.entriesFor([1000]);
      await s.encodeEntriesIdle();
      expect(anilist.calls).toEqual(['entry:anilist:1001']);
      s.entriesFor([1000]); // 1001 in backoff now
      await s.encodeEntriesIdle();
      s.close();
      expect(storedIds()).toEqual(['anilist:1000', 'anilist:1002']);
    });

    it('pruning keeps every stored member of a chain longer than the walk goes', async () => {
      const long = chain(35);
      store(long);
      const offline = fake({});
      offline.down = true;
      const s = service({ evidence: () => [], anilist: offline });
      expect(s.entriesFor([1000]).size).toBe(30);
      await s.encodeEntriesIdle();
      s.close();
      expect(storedIds()).toHaveLength(35);
      const again = service({ evidence: () => [], anilist: offline });
      expect(again.entriesFor([1034]).has(1000)).toBe(false); // the walk's limit from the other end
      expect(again.entriesFor([1034]).has(1005)).toBe(true);
    });

    it('pruning drops a stored entry no encode reaches', async () => {
      const [a, b] = chain(2);
      const lone = entry('anilist:2000', { english: 'Elsewhere' });
      store([a!, b!, lone]);
      const s = service({ evidence: () => [], anilist: fake({}) });
      s.entriesFor([1001]);
      await s.encodeEntriesIdle();
      s.close();
      expect(storedIds()).toEqual(['anilist:1000', 'anilist:1001']);
    });

    it('the background fetch follows a chain no further than the walk reads it', async () => {
      const anilist = fake({}, chain(40));
      const s = service({ evidence: () => [], anilist });
      s.entriesFor([1000]);
      await s.encodeEntriesIdle();
      expect(anilist.calls).toHaveLength(30);
      expect(s.entriesFor([1000]).size).toBe(30);
      await s.encodeEntriesIdle();
      expect(anilist.calls).toHaveLength(30);
    });

    it.each([
      ['no names', { names: null }],
      ['a name that is not text', { names: { english: 5, romaji: null, native: null, synonyms: [] } }],
      ['a bad format', { format: 7 }],
      ['a bad year', { year: 'soon' }],
      ['a bad start date', { startDate: 'soon' }],
      ['a bad relation', { relations: [{ type: 'SEQUEL', id: 3 }] }],
      ['a bad poster', { poster: { small: 'x' } }],
    ])('skips a stored entry with %s and keeps the rest', (_, bad) => {
      const good = entry('anilist:3000', { english: 'Good' });
      const broken = { ...entry('anilist:3001', { english: 'Broken' }), ...bad };
      writeFileSync(join(dir, 'encode-entries.json'), JSON.stringify({ version: 1, entries: { [good.id]: good, [broken.id]: broken } }));
      const offline = fake({});
      offline.down = true;
      const s = service({ evidence: () => [], anilist: offline });
      expect([...s.entriesFor([3000, 3001]).keys()]).toEqual([3000]);
    });
  });

  describe('encodeNames', () => {
    const TV: EncodeTitle = { source: 'tmdb-tv', tmdbId: 990101, season: 1 };
    const FILM: EncodeTitle = { source: 'tmdb-movie', tmdbId: 990102 };

    it('asks TMDB for nothing without the key, and asks it with the key', async () => {
      // without the key there is no TMDB source; the other source and the network must not stand in for it, even
      // when they could answer the TMDB ids
      const tvEntry = entry('tmdb-tv:990101', { english: 'Brasswick Lane' });
      const filmEntry = entry('tmdb-movie:990102', { english: 'Ember Road' });
      const anilist = fake({}, [tvEntry, filmEntry]);
      const network = vi.spyOn(globalThis, 'fetch');
      try {
        const s = service({ evidence: () => [], anilist, tmdb: null });
        expect(s.encodeNames([TV, FILM])(TV)).toBeNull();
        await s.encodeEntriesIdle();
        expect(s.encodeNames([TV, FILM])(TV)).toBeNull();
        expect(anilist.calls).toEqual([]);
        expect(network).not.toHaveBeenCalled();
        s.close();
      } finally {
        network.mockRestore();
      }
      // the same titles with a TMDB source: it is asked
      const tmdb = fake({}, [tvEntry, filmEntry]);
      const keyed = service({ evidence: () => [], anilist: fake({}), tmdb });
      keyed.encodeNames([TV, FILM]);
      await keyed.encodeEntriesIdle();
      expect(tmdb.calls.length).toBeGreaterThan(0);
      expect(keyed.encodeNames([TV, FILM])(TV)?.name).toBe('Brasswick Lane');
    });

    it('fetches missing TMDB entries in the background, names them with posters, and keeps them across a restart', async () => {
      const poster = { small: 'https://img.example/tv-s.jpg', large: 'https://img.example/tv-l.jpg' };
      const tmdb = fake({}, [entry('tmdb-tv:990101', { english: 'Brasswick Lane' }, { poster }), entry('tmdb-movie:990102', { english: 'Ember Road' })]);
      const s = service({ evidence: () => [], anilist: fake({}), tmdb });
      expect(s.encodeNames([TV, FILM])(TV)).toBeNull();
      await s.encodeEntriesIdle();
      expect(tmdb.calls.sort()).toEqual(['entry:tmdb-movie:990102', 'entry:tmdb-tv:990101']);
      const names = s.encodeNames([TV, FILM]);
      const tv = names(TV)!;
      expect(tv.name).toBe('Brasswick Lane');
      expect(s.encodeArtUrls(tv.poster!)).toEqual(poster);
      expect(names(FILM)).toEqual({ name: 'Ember Road', poster: null, film: true });
      // a season of the same series is named by the same entry
      expect(names({ ...TV, season: 2 })?.name).toBe('Brasswick Lane');
      s.close();
      const offline = fake({});
      offline.down = true;
      const again = service({ evidence: () => [], anilist: fake({}), tmdb: offline });
      expect(again.encodeNames([TV])(TV)?.name).toBe('Brasswick Lane');
      // AniList's walk keeps the TMDB entries, and TMDB's keeps the AniList ones
      again.entriesFor([5]);
      expect(again.encodeNames([TV])(TV)?.name).toBe('Brasswick Lane');
    });

    it('names own titles from the owner store, and a deleted one not at all', () => {
      const owner = new OwnerStore(dir);
      const own = owner.createTitle('movie', 'Quiet Harbour', null);
      const s = service({ evidence: () => [], anilist: fake({}), owner });
      const title: EncodeTitle = { source: 'own', ownId: own.id.slice('own:'.length), season: null };
      expect(s.encodeNames([title])(title)).toEqual({ name: 'Quiet Harbour', poster: null, film: true });
      owner.deleteTitle(own.id);
      expect(s.encodeNames([title])(title)).toBeNull();
    });

    it('loads an older encode-entries.json that holds only AniList entries', () => {
      writeFileSync(join(dir, 'encode-entries.json'), JSON.stringify({ version: 1, entries: { 'anilist:3000': entry('anilist:3000', { english: 'Good' }) } }));
      const offline = fake({});
      offline.down = true;
      const s = service({ evidence: () => [], anilist: offline });
      expect([...s.entriesFor([3000]).keys()]).toEqual([3000]);
    });
  });

  it('entriesFor backs off an id whose lookup throws something unexpected', async () => {
    const anilist = fake({});
    anilist.entry = async (id: string) => { anilist.calls.push(`entry:${id}`); throw new Error('boom'); };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = service({ evidence: () => [], anilist });
    s.entriesFor([7]);
    await s.encodeEntriesIdle();
    s.entriesFor([7]);
    await s.encodeEntriesIdle();
    error.mockRestore();
    expect(anilist.calls).toEqual(['entry:anilist:7']);
  });

  it('takes the gate from the owner, else the config', () => {
    const owner = new OwnerStore(dir);
    const s = new TitleService({
      library: { evidence: () => [] }, owner, dataDir: dir, anilist: fake({}), tmdb: null, discdb: { lookup: () => null },
      musicbrainz: null, discogs: null, folderCover: async () => null, locateRelease: () => null, tmdbSeasons: () => null,
      art: new ArtCache(join(dir, 'art'), vi.fn()), titleLibrary: 'everyone', setTimer: () => () => {},
    });
    expect(s.gate()).toBe('everyone');
    owner.setGate('owners');
    expect(s.gate()).toBe('owners');
  });
});

describe('TitleService final review', () => {
  /** Made-up titles, one group each. */
  const reels = (n: number): { entries: Entry[]; discs: DiscEvidence[]; names: string[] } => {
    const names = Array.from({ length: n }, (_, i) => `Reel ${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`);
    return {
      names,
      entries: names.map((name, i) => entry(`anilist:${5000 + i}`, { english: name }, { episodes: 12 })),
      discs: names.map((name) => ev(`media1/Anime/${name}/[BDMV] ${name} Vol.1`, { eng: name })),
    };
  };
  const results = (es: Entry[]): Record<string, Entry[]> => Object.fromEntries(es.map((en) => [en.names.english!, [en]]));

  it('I1: keeps the full TMDB entry, with its seasons, for a suggestion the matcher did not fetch', async () => {
    const tmdb = fake({
      Brasswick: [entry('tmdb-tv:7', { english: 'Brasswick' }, { seasons: [1, 2, 3].map((number) => ({ number, episodes: 12, runtimeMin: 24 })), year: 2019 })],
      'Lantern Coast': [entry('tmdb-tv:8', { english: 'Lantern Coast' }, { seasons: [{ number: 1, episodes: 10, runtimeMin: 45 }], year: 2005 })],
    });
    const disc = ev('media1/TV/Brasswick (2019) S02/DISC2', { eng: 'Lantern Coast' });
    const s = service({ evidence: () => [disc], anilist: fake({}), tmdb });
    await s.runNow();
    expect(reasonOf(s, disc)).toBe('sources-disagree');
    expect(s.catalogue().unsorted[0]!.suggestions.map((t) => t.id)).toContain('tmdb-tv:8');
    expect(metadata().entries['tmdb-tv:8']!.value.seasons).toHaveLength(1);
    expect(s.catalogue().unsorted[0]!.suggestions.find((t) => t.id === 'tmdb-tv:8')!.seasons).toBe(1);
  });

  it('I5: saves progress every 25 groups, publishes it, and a restarted run resumes without repeating lookups', async () => {
    const { entries, discs, names } = reels(30);
    const anilist = fake(results(entries));
    const crashAt = normalizeTitle(names[27]!);
    const crashing: MetadataSource = {
      search: async (q, o) => {
        if (normalizeTitle(q) === crashAt) throw new Error('process killed');
        return anilist.search(q, o);
      },
      entry: (id) => anilist.entry(id),
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = service({ evidence: () => discs, anilist: crashing });
    await s.runNow();
    expect(error).toHaveBeenCalledWith('title matching failed', expect.any(Error));
    error.mockRestore();
    expect(s.catalogue().titles).toHaveLength(25);

    const restarted = service({ evidence: () => discs, anilist });
    expect(restarted.catalogue().titles).toHaveLength(25);
    anilist.calls.length = 0;
    await restarted.runNow();
    expect(restarted.catalogue().titles).toHaveLength(30);
    for (const name of names.slice(0, 25)) expect(anilist.calls).not.toContain(`search:${normalizeTitle(name)}`);
    expect(anilist.calls).toContain(`search:${normalizeTitle(names[29]!)}`);
  });

  it('I5: saves progress every 3 minutes when groups are slow', async () => {
    const { entries, discs, names } = reels(4);
    const anilist = fake(results(entries));
    const crashAt = normalizeTitle(names[2]!);
    const slow: MetadataSource = {
      search: async (q, o) => {
        clock += 200_000;
        if (normalizeTitle(q) === crashAt) throw new Error('process killed');
        return anilist.search(q, o);
      },
      entry: (id) => anilist.entry(id),
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await service({ evidence: () => discs, anilist: slow }).runNow();
    error.mockRestore();
    expect(service({ evidence: () => discs, anilist }).catalogue().titles.map((t) => t.names.english)).toEqual(names.slice(0, 2));
  });

  it('M1: keeps search results as entry ids over one pool, and leaves metadata.json alone when a run changes nothing', async () => {
    const anilist = fake({ 火斬りの剣: [EMBER], 'Hinokiri no Ken': [EMBER] });
    const s = service({ evidence: () => [A, A2], anilist });
    await s.runNow();
    const file = metadata();
    expect(Object.keys(file.cache).length).toBeGreaterThan(1);
    for (const d of Object.values(file.cache)) for (const x of d.value) expect(typeof x).toBe('string');
    expect(Object.keys(file.pool)).toEqual(['anilist:100']);
    const firstRun = file.lastRunAt;
    clock += DAY;
    await s.runNow();
    expect(metadata().lastRunAt).toBe(firstRun);
    // and a restart reads the ids back
    expect(service({ evidence: () => [A, A2], anilist }).catalogue().titles.map((t) => t.id)).toEqual(['anilist:100']);
  });

  it('M3: stops after five groups fail in a row, keeps the catalogue as it was, logs once, and tries again next run', async () => {
    const { entries, discs } = reels(7);
    const anilist = fake({ ...results(entries), 火斬りの剣: [EMBER] });
    let evidence: DiscEvidence[] = [A];
    const s = service({ evidence: () => evidence, anilist });
    await s.runNow();
    evidence = [A, ...discs];
    anilist.down = true;
    anilist.calls.length = 0;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    clock += 60_000;
    await s.runNow();
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
    expect(new Set(anilist.calls).size).toBe(5);
    expect(s.catalogue().titles.map((t) => t.id)).toEqual(['anilist:100']);
    expect(s.catalogue().unsorted).toEqual([]);
    anilist.down = false;
    clock += 60_000;
    await s.runNow();
    expect(s.catalogue().titles).toHaveLength(8);
  });
});

describe('evidenceKey', () => {
  it('leaves the dynamic range out, so adding it re-matches nothing', () => {
    const ev: DiscEvidence = { discId: 'd1', path: 'm/A', fingerprint: null, discTitles: [], segments: ['A'], catalogueNumbers: [], playlists: [], dynamicRange: 'dv', languages: null };
    const { dynamicRange: _, ...before } = ev;
    expect(evidenceKey(ev)).toBe(evidenceKey(before as DiscEvidence));
    expect(evidenceKey(ev)).not.toBe(evidenceKey({ ...ev, segments: ['B'] }));
  });
});

describe('loadDiscDbOrNone', () => {
  it('means no TheDiscDB when the index is missing, logged once', () => {
    const log = vi.fn();
    const db = loadDiscDbOrNone(join(dir, 'missing.json'), log);
    expect(db.lookup('ABC')).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('loads an index', () => {
    const file = join(dir, 'index.json');
    writeFileSync(file, JSON.stringify({ discs: { ABC: { title: 'Ember Blade', kind: 'series', year: 2019, season: 1, disc: 1, episodes: [] } } }));
    expect(loadDiscDbOrNone(file, vi.fn()).lookup('abc')).toMatchObject({ title: 'Ember Blade' });
  });
});

describe('fixtureSources', () => {
  it('answers recorded searches by query and source, and entries by id', async () => {
    const tv = entry('tmdb-tv:5', { english: 'Starfall Traveler' });
    const { anilist, tmdb } = fixtureSources({ 'Starfall Traveler': [STARFALL, tv] });
    expect(await anilist.search('starfall traveler')).toEqual([STARFALL]);
    expect(await tmdb.search('Starfall Traveler')).toEqual([tv]);
    expect(await anilist.search('Other')).toEqual([]);
    expect(await tmdb.entry('tmdb-tv:5')).toEqual(tv);
    expect(await anilist.entry('anilist:1')).toBeNull();
  });
});

describe('TitleService music lookups', () => {
  const GROUP = 'Music/[2024.05.01] Lantern Parade - Night Lights [CD]';
  const cover = (n: string) => ({ small: `https://coverartarchive.org/release/${n}/front-250`, large: `https://coverartarchive.org/release/${n}/front-500` });
  const release = (more: Partial<MusicRelease> = {}): MusicRelease => ({
    source: 'musicbrainz', id: 'rel-1', title: 'Night Lights (Tour Edition)', date: '2024-05-01',
    artists: [{ id: 'mb-lantern', name: 'Lantern Parade', sortName: null, aliases: [] }], primaryType: 'Album', secondaryTypes: [], live: false, cover: cover('rel-1'), ...more,
  });
  const musicDisc = (name: string, catalogueNumbers: string[]): DiscEvidence => ({ ...ev(`media1/${GROUP}/${name}`), catalogueNumbers });
  const BD = musicDisc('BD', ['ZQCL-2468']);

  /** A music source answering a table, counting calls; `down` makes every call throw. */
  function musicSource(table: Record<string, MusicRelease | null>): MusicSource & { calls: string[]; down: boolean } {
    const src = {
      calls: [] as string[],
      down: false,
      async byCatalogue(catno: string): Promise<MusicRelease | null> {
        src.calls.push(catno);
        if (src.down) throw new SourceUnavailable('down');
        return table[catno] ?? null;
      },
    };
    return src;
  }
  const musicOf = (s: TitleService) => s.catalogue().titles.find((t) => t.kind === 'music')!;

  it('looks a music disc up once by its catalogue number, keeps it in metadata.json, and serves it after a restart with no network', async () => {
    const mb = musicSource({ 'ZQCL-2468': release() });
    const s = service({ evidence: () => [BD], anilist: fake({}), musicbrainz: mb });
    await s.runNow();
    expect(mb.calls).toEqual(['ZQCL-2468']);
    expect(musicOf(s).music).toMatchObject({ title: 'Night Lights (Tour Edition)', matched: true, artist: { id: 'mb-lantern' } });
    await s.runNow();
    expect(mb.calls).toEqual(['ZQCL-2468']);
    expect((JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')) as { music: Record<string, { value: MusicRelease }> }).music['ZQCL-2468']!.value.title).toBe('Night Lights (Tour Edition)');
    const down = musicSource({});
    down.down = true;
    const again = service({ evidence: () => [BD], anilist: fake({}), musicbrainz: down });
    expect(musicOf(again).music!.title).toBe('Night Lights (Tour Edition)');
    expect(down.calls).toEqual([]);
  });

  it('asks Discogs on a MusicBrainz miss, and for the cover alone when MusicBrainz has none', async () => {
    const mb = musicSource({ 'ZQCL-2468': release({ cover: null }) });
    const discogs = musicSource({ 'ZQCL-2468': release({ source: 'discogs', id: 'dg-1', title: 'Discogs Title', cover: cover('dg-1') }), 'ZQCL-1357': release({ source: 'discogs', id: 'dg-2', title: 'Only On Discogs' }) });
    const other = { ...ev('media1/Music/Neon Harbor - Tide/BD'), catalogueNumbers: ['ZQCL-1357'] };
    const s = service({ evidence: () => [BD, other], anilist: fake({}), musicbrainz: mb, discogs });
    await s.runNow();
    expect(mb.calls.sort()).toEqual(['ZQCL-1357', 'ZQCL-2468']);
    expect(discogs.calls.sort()).toEqual(['ZQCL-1357', 'ZQCL-2468']);
    const titles = s.catalogue().titles.filter((t) => t.kind === 'music');
    const lantern = titles.find((t) => t.music!.title === 'Night Lights (Tour Edition)')!;
    expect(s.catalogue().art(lantern.poster!)).toEqual(cover('dg-1'));
    expect(titles.map((t) => t.music!.title).sort()).toEqual(['Night Lights (Tour Edition)', 'Only On Discogs']);
  });

  it('does not ask Discogs when MusicBrainz has the release with a cover', async () => {
    const discogs = musicSource({});
    const s = service({ evidence: () => [BD], anilist: fake({}), musicbrainz: musicSource({ 'ZQCL-2468': release() }), discogs });
    await s.runNow();
    expect(discogs.calls).toEqual([]);
  });

  it('keeps a coverless MusicBrainz hit when Discogs is down, counts no failure, and asks for the cover again within a week', async () => {
    const discogs = musicSource({ 'ZQCL-2468': release({ source: 'discogs', id: 'dg-1', cover: cover('dg-1') }) });
    discogs.down = true;
    // more catalogue numbers than CIRCUIT_BREAKER, each a coverless MusicBrainz hit: none may stop the lookups
    const many = Array.from({ length: 12 }, (_, i) => ({ ...ev(`media1/Music/Neon Harbor - Tide ${i}/BD`), catalogueNumbers: [`ZQCL-${5000 + i}`] }));
    const table = Object.fromEntries(many.map((e) => [e.catalogueNumbers[0]!, release({ cover: null, title: `Tide ${e.catalogueNumbers[0]}` })]));
    const mbAll = musicSource({ 'ZQCL-2468': release({ cover: null }), ...table });
    const s = service({ evidence: () => [BD, ...many], anilist: fake({}), musicbrainz: mbAll, discogs });
    await s.runNow();
    expect(mbAll.calls).toHaveLength(13);
    expect(s.catalogue().titles.filter((t) => t.kind === 'music').every((t) => t.music!.matched)).toBe(true);
    expect(musicOf(service({ evidence: () => [BD], anilist: fake({}) })).music!.title).toBe('Night Lights (Tour Edition)');
    discogs.down = false;
    discogs.calls.length = 0;
    clock += 6 * DAY;
    await s.runNow();
    expect(discogs.calls).toEqual([]);
    clock += 1 * DAY;
    await s.runNow();
    expect(discogs.calls).toContain('ZQCL-2468');
    const lantern = s.catalogue().titles.find((t) => t.music?.title === 'Night Lights (Tour Edition)')!;
    expect(s.catalogue().art(lantern.poster!)).toEqual(cover('dg-1'));
  });

  it('loads a metadata.json from before music lookups and folder covers', async () => {
    const mb = musicSource({ 'ZQCL-2468': release() });
    await service({ evidence: () => [BD], anilist: fake({}), musicbrainz: mb }).runNow();
    const data = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')) as Record<string, unknown>;
    delete data.music;
    delete data.folderCovers;
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify(data));
    const s = service({ evidence: () => [BD], anilist: fake({}), musicbrainz: mb });
    expect(readdirSync(dir).filter((f) => f.includes('corrupt'))).toEqual([]);
    expect(musicOf(s).music!.matched).toBe(false);
    await s.runNow();
    expect(mb.calls).toEqual(['ZQCL-2468', 'ZQCL-2468']);
    expect(musicOf(s).music!.matched).toBe(true);
  });

  it('a failed lookup keeps the cached release', async () => {
    const mb = musicSource({ 'ZQCL-2468': release() });
    const s = service({ evidence: () => [BD], anilist: fake({}), musicbrainz: mb });
    await s.runNow();
    clock += 31 * DAY;
    mb.down = true;
    await s.runNow();
    expect(mb.calls).toEqual(['ZQCL-2468', 'ZQCL-2468']);
    expect(musicOf(s).music!.title).toBe('Night Lights (Tour Edition)');
    expect(musicOf(service({ evidence: () => [BD], anilist: fake({}) })).music!.title).toBe('Night Lights (Tour Edition)');
  });

  it('looks hits up again after 30 days and misses after 7', async () => {
    const miss = { ...ev('media1/Music/Neon Harbor - Tide/BD'), catalogueNumbers: ['ZQCL-1357'] };
    const mb = musicSource({ 'ZQCL-2468': release() });
    const s = service({ evidence: () => [BD, miss], anilist: fake({}), musicbrainz: mb });
    await s.runNow();
    mb.calls.length = 0;
    clock += 6 * DAY;
    await s.runNow();
    expect(mb.calls).toEqual([]);
    clock += 1 * DAY;
    await s.runNow();
    expect(mb.calls).toEqual(['ZQCL-1357']);
    mb.calls.length = 0;
    clock += 22 * DAY; // 29 days after the hit
    await s.runNow();
    expect(mb.calls).not.toContain('ZQCL-2468');
    clock += 1 * DAY;
    await s.runNow();
    expect(mb.calls).toContain('ZQCL-2468');
  });

  it('uses the first disc of a release, in path order, whose lookup hit', async () => {
    const bd1 = musicDisc('BD1', ['ZQCL-1111']);
    const bd2 = musicDisc('BD2', ['ZQCL-2222']);
    const bd3 = musicDisc('BD3', ['ZQCL-3333']);
    const mb = musicSource({ 'ZQCL-2222': release({ title: 'Second' }), 'ZQCL-3333': release({ title: 'Third' }) });
    const s = service({ evidence: () => [bd3, bd2, bd1], anilist: fake({}), musicbrainz: mb });
    await s.runNow();
    expect(mb.calls).toEqual(['ZQCL-1111', 'ZQCL-2222']);
    expect(musicOf(s).music!.title).toBe('Second');
  });

  it('skips lookups for a release whose match the owner rejected', async () => {
    const owner = new OwnerStore(dir);
    owner.setChoice(BD.discId, null, { kind: 'music', name: null, rejectMatch: true });
    const mb = musicSource({ 'ZQCL-2468': release() });
    const s = service({ evidence: () => [BD], anilist: fake({}), musicbrainz: mb, owner });
    await s.runNow();
    expect(mb.calls).toEqual([]);
    expect(musicOf(s).music).toMatchObject({ title: 'Night Lights', rejected: true });
  });

  it('finds a release\'s folder cover once, and again when its discs change or on retry day', async () => {
    const asked: string[] = [];
    const located: [string, string][] = [];
    let mtimeMs = 1;
    let discs = [BD];
    const s = service({
      evidence: () => discs, anilist: fake({}),
      locateRelease: (discId, group) => { located.push([discId, group]); return '/mnt/media1/' + group; },
      folderCover: async (d) => { asked.push(d); return { path: `${d}/cover.jpg`, size: 10, mtimeMs }; },
    });
    await s.runNow();
    expect(located).toEqual([[BD.discId, GROUP]]);
    expect(asked).toEqual([`/mnt/media1/${GROUP}`]);
    const first = musicOf(s).poster!;
    expect(s.catalogue().art(first)).toEqual({ file: `/mnt/media1/${GROUP}/cover.jpg` });
    await s.runNow();
    expect(asked).toHaveLength(1);
    discs = [{ ...BD, playlists: [{ id: '00001', durationS: 60, chapters: 1, clips: ['00001'] }] }];
    await s.runNow();
    expect(asked).toHaveLength(2);
    mtimeMs = 2;
    clock += 7 * DAY;
    await s.runNow();
    expect(asked).toHaveLength(3);
    expect(musicOf(s).poster).not.toBe(first);
    expect(musicOf(service({ evidence: () => discs, anilist: fake({}) })).poster).toBe(musicOf(s).poster);
  });
});

describe('releaseFolderOf', () => {
  it('takes the disc\'s folders below the release off its location', () => {
    expect(releaseFolderOf('/mnt/a/Music/Rel/Disc 1', ['Music', 'Rel', 'Disc 1'], 'Music/Rel')).toBe('/mnt/a/Music/Rel');
    expect(releaseFolderOf('/mnt/a/Music/Rel.iso', ['Music', 'Rel.iso'], 'Music/Rel.iso')).toBe('/mnt/a/Music/Rel.iso');
    expect(releaseFolderOf('/mnt/a/Music/Rel/BD', ['Music', 'Rel', 'BD'], 'Music/Other')).toBeNull();
  });
});

describe('TitleService season parts', () => {
  const rel = (type: string, id: string, startDate: number) => ({ type, id, format: 'TV', startDate });
  // Kiln Road: four TV entries in one chain, the last two one TMDB season split in two parts
  const KILN = [
    entry('anilist:990320', { english: 'Kiln Road' }, { relations: [rel('SEQUEL', 'anilist:990321', 20210101)] }),
    entry('anilist:990321', { english: 'Kiln Road Season 2' }, { relations: [rel('PREQUEL', 'anilist:990320', 20200101), rel('SEQUEL', 'anilist:990322', 20220101)] }),
    entry('anilist:990322', { english: 'Kiln Road Season 3' }, { relations: [rel('PREQUEL', 'anilist:990321', 20210101), rel('SEQUEL', 'anilist:990323', 20230101)] }),
    entry('anilist:990323', { english: 'Kiln Road Season 3 Part 2' }, { relations: [rel('PREQUEL', 'anilist:990322', 20220101)] }),
  ];
  const rows: Record<string, TmdbSeason> = {
    'anilist:990320': { tv: 9903, season: 1 }, 'anilist:990321': { tv: 9903, season: 2 },
    'anilist:990322': { tv: 9903, season: 3 }, 'anilist:990323': { tv: 9903, season: 3 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => rows[id] ?? null };

  it('builds the catalogue with the mapping tmdbSeasons gives at each build', async () => {
    const owner = new OwnerStore(dir);
    let mapping: TmdbSeasonIndex | null = null;
    const s = service({ evidence: () => [A], anilist: fake({}, KILN), owner, tmdbSeasons: () => mapping });
    expect(await s.anilistPlace(990323)).toMatchObject({ titleId: 'anilist:990320', season: 4 });
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:990320', season: 4, disc: null });
    s.rebuild();
    const shown = () => s.catalogue().detail('anilist:990320')!.seasons.map((x) => [x.number, x.seasonNumber, x.part]);
    expect(shown()).toEqual([[4, 4, null]]);
    mapping = MAPPING;
    s.rebuild();
    expect(shown()).toEqual([[4, 3, 2]]);
  });

  it('lists every season of the chain with its label, and no-season for a fork', async () => {
    const fork = [
      entry('anilist:990330', { english: 'Split Pass' }, { relations: [rel('SEQUEL', 'anilist:990331', 20210101), rel('SEQUEL', 'anilist:990332', 20210601)] }),
      entry('anilist:990331', { english: 'Split Pass East' }, { relations: [rel('PREQUEL', 'anilist:990330', 20200101)] }),
      entry('anilist:990332', { english: 'Split Pass West' }, { relations: [rel('PREQUEL', 'anilist:990330', 20200101)] }),
    ];
    const s = service({ evidence: () => [], anilist: fake({}, [...KILN, ...fork]), tmdbSeasons: () => MAPPING });
    expect(await s.anilistSeasons(990321)).toEqual({
      titleId: 'anilist:990320',
      seasons: [
        { place: 1, label: { season: 1, part: null }, name: 'Kiln Road', entryId: 'anilist:990320', titleName: 'Kiln Road' },
        { place: 2, label: { season: 2, part: null }, name: 'Kiln Road Season 2', entryId: 'anilist:990321', titleName: 'Kiln Road' },
        { place: 3, label: { season: 3, part: 1 }, name: 'Kiln Road Season 3', entryId: 'anilist:990322', titleName: 'Kiln Road' },
        { place: 4, label: { season: 3, part: 2 }, name: 'Kiln Road Season 3 Part 2', entryId: 'anilist:990323', titleName: 'Kiln Road' },
      ],
    });
    expect(await s.anilistSeasons(990330)).toBe('no-season');
    expect(await s.anilistSeasons(990399)).toBe('not-found');
  });

  it('a plain season from an owner choice labels the series by place everywhere, and its links are not listed', async () => {
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [A, B], anilist: fake({}, KILN), owner, tmdbSeasons: () => MAPPING });
    expect(await s.anilistPlace(990323)).toMatchObject({ season: 4, label: { season: 3, part: 2 } });
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:990320', season: 4, disc: null });
    owner.setSeasonLink('anilist:990322', 'season');
    s.rebuild();
    expect(s.seasonLinks().decided.map((l) => l.entry.id)).toEqual(['anilist:990322']);
    // a choice of season 9, which no member has, makes the plain season anilist:990320#s9
    owner.setChoice(B.discId, null, { kind: 'title', titleId: 'anilist:990320', season: 9, disc: null });
    s.rebuild();
    expect(s.catalogue().detail('anilist:990320')!.seasons.map((x) => [x.id, x.seasonNumber, x.part])).toEqual([['anilist:990323#season', 4, null], ['anilist:990320#s9', 9, null]]);
    expect(await s.anilistPlace(990323)).toMatchObject({ season: 4, label: { season: 4, part: null } });
    expect(((await s.anilistSeasons(990321)) as AnilistSeasons).seasons.map((x) => [x.place, x.label])).toEqual([
      [1, { season: 1, part: null }], [2, { season: 2, part: null }], [3, { season: 3, part: null }], [4, { season: 4, part: null }],
    ]);
    expect(s.seasonLinks()).toEqual({ conflicts: [], decided: [] });
  });

  it('lists no links of a series whose chain is incomplete', async () => {
    // Split Pass forks after its first season (two sequels in place 2), so its chain can't be grouped and links do nothing
    const fork = [
      entry('anilist:990330', { english: 'Split Pass' }, { relations: [rel('SEQUEL', 'anilist:990331', 20210101), rel('SEQUEL', 'anilist:990332', 20210601)] }),
      entry('anilist:990331', { english: 'Split Pass Part 2' }, { relations: [rel('PREQUEL', 'anilist:990330', 20200101)] }),
      entry('anilist:990332', { english: 'Split Pass West' }, { relations: [rel('PREQUEL', 'anilist:990330', 20200101)] }),
    ];
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [A], anilist: fake({}, fork), owner, tmdbSeasons: () => MAPPING });
    expect(await s.anilistPlace(990330)).toMatchObject({ titleId: 'anilist:990330', season: 1 });
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:990330', season: 1, disc: null });
    owner.setSeasonLink('anilist:990331', 'part');
    s.rebuild();
    expect(s.catalogue().detail('anilist:990330')!.seasons.map((x) => [x.id, x.joins])).toEqual([['anilist:990330#season', null]]);
    expect(s.seasonLinks()).toEqual({ conflicts: [], decided: [] });
  });
});


describe('TitleService spin-offs', () => {
  const rel = (type: string, id: string, startDate: number) => ({ type, id, format: 'TV', startDate });
  // Kiln Road's final season is followed on AniList by Tide Bell Academy, another show on TMDB; the encodes alone hold
  // Glass Harbor, followed by Lantern Academy, another show that aired before it
  const SPIN = [
    entry('anilist:500', { english: 'Kiln Road' }, { year: 2018, relations: [rel('SEQUEL', 'anilist:501', 20190401)] }),
    entry('anilist:501', { english: 'Kiln Road Final' }, { year: 2019, relations: [rel('PREQUEL', 'anilist:500', 20180401), rel('SEQUEL', 'anilist:600', 20200401)] }),
    entry('anilist:600', { english: 'Tide Bell Academy' }, { year: 2020, relations: [rel('PREQUEL', 'anilist:501', 20190401), rel('SEQUEL', 'anilist:601', 20210401)] }),
    entry('anilist:601', { english: 'Tide Bell Academy 2nd Season' }, { year: 2021, relations: [rel('PREQUEL', 'anilist:600', 20200401)] }),
  ];
  const ENCODED = [
    entry('anilist:700', { english: 'Glass Harbor' }, { year: 2016, relations: [rel('SEQUEL', 'anilist:800', 20120401)] }),
    entry('anilist:800', { english: 'Lantern Academy' }, { year: 2012, relations: [rel('PREQUEL', 'anilist:700', 20160401)] }),
  ];
  const rows: Record<string, TmdbSeason> = {
    'anilist:500': { tv: 5000, season: 1 }, 'anilist:501': { tv: 5000, season: 2 },
    'anilist:600': { tv: 6000, season: 1 }, 'anilist:601': { tv: 6000, season: 2 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => rows[id] ?? null };
  const enc = (n: number) => ({ id: `${n}-1`, title: { source: 'anilist', anilistId: n } as EncodeTitle, titleName: null, episode: 1, episodeTitle: null, durationMs: 1000 });
  const SPLIT = 'anilist:501>anilist:600';

  async function filed(owner: OwnerStore): Promise<TitleService> {
    const s = service({ evidence: () => [A], anilist: fake({}, [...SPIN, ...ENCODED]), owner, tmdbSeasons: () => MAPPING });
    expect(await s.anilistPlace(600)).toMatchObject({ titleId: 'anilist:500', season: 3, displayTitleId: 'anilist:600~split' });
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:500', season: 3, disc: null });
    s.rebuild();
    return s;
  }
  const encodes = (s: TitleService, ids: number[]) =>
    buildEncodeCatalogue(ids.map(enc), s.entriesFor(ids), () => null, (series) => s.seasonLabelsOf(series), s.splitLinksNow());

  it('splits once for every view', async () => {
    const s = await filed(new OwnerStore(dir));
    expect([...s.splitLinksNow()]).toEqual([SPLIT]);
    // the disc catalogue
    expect(s.catalogue().titles.map((t) => t.id)).toEqual(['anilist:600~split']);
    expect(s.catalogue().detail('anilist:600~split')!.seasons.map((x) => [x.number, x.seasonNumber, x.part])).toEqual([[3, 1, null]]);
    // the server's labels, by display title
    const raw = anilistSeries(new Map(SPIN.map((en) => [en.id, en]))).get('anilist:500')!;
    const parts = displayTitles(raw, s.splitLinksNow(), new Map(SPIN.map((en) => [en.id, en])));
    expect(parts.map((p) => p.id)).toEqual(['anilist:500', 'anilist:600~split']);
    expect(s.seasonLabelsOf(parts[1]!.series).get('anilist:600')).toEqual({ season: 1, part: null });
    // the Encodes catalogue
    const cat = encodes(s, [501, 600]);
    expect(cat.shows.map((x) => [x.id, x.name])).toEqual([['500', 'Kiln Road'], ['600~split', 'Tide Bell Academy']]);
    expect(cat.show('600~split')!.seasons.map((x) => [x.anilistId, x.name, x.number, x.label])).toEqual([[600, 'Season 1', 3, { season: 1, part: null }]]);
    // a link only the encodes' entries hold is decided by the same set, once they arrive
    s.entriesFor([800]);
    await s.encodeEntriesIdle();
    expect(new Set(s.splitLinksNow())).toEqual(new Set([SPLIT, 'anilist:700>anilist:800']));
    // Lantern Academy aired first, so it keeps the series' id
    expect(encodes(s, [700, 800]).shows.map((x) => [x.id, x.name])).toEqual([['700~split', 'Glass Harbor'], ['700', 'Lantern Academy']]);
  });

  it('a lookup hit is the library title only when that title shows the entry', async () => {
    // Lantern Academy aired before Glass Harbor, so its title keeps the series' id (Glass Harbor's); a search for Glass
    // Harbor must not come back as Lantern Academy's title
    const owner = new OwnerStore(dir);
    const src = fake({ 'Glass Harbor': [ENCODED[0]!], 'Lantern Academy': [ENCODED[1]!] }, [...SPIN, ...ENCODED]);
    const s = service({ evidence: () => [A, B], anilist: src, owner, tmdbSeasons: () => MAPPING });
    expect(await s.anilistPlace(800)).toMatchObject({ titleId: 'anilist:700', season: 2, displayTitleId: 'anilist:700' });
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:700', season: 2, disc: null });
    owner.setChoice(B.discId, null, { kind: 'title', titleId: 'anilist:700', season: 1, disc: null });
    s.rebuild();
    expect(s.catalogue().titles.map((t) => [t.id, t.names.english]).sort()).toEqual([['anilist:700', 'Lantern Academy'], ['anilist:700~split', 'Glass Harbor']]);
    const glass = await s.lookup('Glass Harbor', 'anilist');
    // the split-off part's own title, under the hit's AniList id (the library's `~split` id is no AniList id)
    expect(glass.map((t) => [t.id, t.names.english, t.discs])).toEqual([['anilist:700', 'Glass Harbor', 1]]);
    const lantern = await s.lookup('Lantern Academy', 'anilist');
    expect(lantern.map((t) => [t.id, t.names.english, t.discs])).toEqual([['anilist:800', 'Lantern Academy', 1]]);
  });

  it('a lookup hit of a title with only title-level extras is that title, not another show\'s', async () => {
    const owner = new OwnerStore(dir);
    const src = fake({ 'Glass Harbor': [ENCODED[0]!], 'Lantern Academy': [ENCODED[1]!] }, [...SPIN, ...ENCODED]);
    const s = service({ evidence: () => [A, B], anilist: src, owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(800);
    // Lantern Academy keeps the id `anilist:700` and holds a season; Glass Harbor (split off) holds only extras
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:700', season: 2, disc: null });
    owner.setChoice(B.discId, null, { kind: 'extras', titleId: 'anilist:700~split', season: null });
    s.rebuild();
    const glass = await s.lookup('Glass Harbor', 'anilist');
    expect(glass.map((t) => [t.id, t.names.english])).toEqual([['anilist:700', 'Glass Harbor']]);
    expect(glass[0]!.names.english).not.toBe('Lantern Academy');
  });

  it('a lookup hit of a later season of an unsplit series keeps its own name', async () => {
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [A], anilist: fake({ 'Kiln Road': [SPIN[0]!, SPIN[1]!] }, [...SPIN, ...ENCODED]), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(500);
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:500', season: 1, disc: null });
    s.rebuild();
    expect((await s.lookup('Kiln Road', 'anilist')).map((t) => [t.id, t.names.english, t.discs])).toEqual([['anilist:500', 'Kiln Road', 1], ['anilist:501', 'Kiln Road Final', 0]]);
  });

  it('a lookup hit of a plain season filed on a title that keeps the id is not that other show\'s', async () => {
    const owner = new OwnerStore(dir);
    const src = fake({ 'Glass Harbor': [ENCODED[0]!], 'Lantern Academy': [ENCODED[1]!] }, [...SPIN, ...ENCODED]);
    const s = service({ evidence: () => [A, B], anilist: src, owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(800);
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:700', season: 5, disc: null });
    owner.setChoice(B.discId, null, { kind: 'title', titleId: 'anilist:700', season: 1, disc: null });
    s.rebuild();
    expect((await s.lookup('Glass Harbor', 'anilist')).map((t) => [t.id, t.names.english])).toEqual([['anilist:700', 'Glass Harbor']]);
    expect((await s.lookup('Lantern Academy', 'anilist')).map((t) => [t.id, t.names.english])).toEqual([['anilist:800', 'Lantern Academy']]);
  });

  it('a lookup hit that is a film filed on its own carries its disc', async () => {
    const owner = new OwnerStore(dir);
    const film = entry('anilist:950', { english: 'Ember Tide: The Film' }, { format: 'MOVIE', kind: 'movie', year: 2020 });
    const s = service({ evidence: () => [A], anilist: fake({ 'Ember Tide': [film] }, [film]), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(950);
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:950', season: null, disc: null });
    s.rebuild();
    expect((await s.lookup('Ember Tide', 'anilist')).map((t) => [t.id, t.kind, t.discs])).toEqual([['anilist:950', 'movie', 1]]);
  });

  it('a lookup hit that is a library title of its own still answers that title', async () => {
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [A], anilist: fake({ 'Kiln Road': [SPIN[0]!] }, [...SPIN, ...ENCODED]), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(500);
    owner.setChoice(A.discId, null, { kind: 'title', titleId: 'anilist:500', season: 1, disc: null });
    s.rebuild();
    expect((await s.lookup('Kiln Road', 'anilist')).map((t) => [t.id, t.discs])).toEqual([['anilist:500', 1]]);
  });

  it('anilist-place and anilist-seasons split as the library does', async () => {
    // Moss Garden and Paper Lantern carry no dates of their own; only the encoded film Paper Lantern Recital names
    // their start dates (Paper Lantern aired first), so a walk of their chain alone can't tell the split
    const FILM = entry('anilist:910', { english: 'Paper Lantern Recital' }, {
      format: 'MOVIE', relations: [{ type: 'SIDE_STORY', id: 'anilist:900', format: 'TV', startDate: 20160401 }, { type: 'SIDE_STORY', id: 'anilist:901', format: 'TV', startDate: 20120401 }],
    });
    const MOSS = [
      entry('anilist:900', { english: 'Moss Garden' }, { relations: [{ type: 'SEQUEL', id: 'anilist:901', format: 'TV', startDate: null }] }),
      entry('anilist:901', { english: 'Paper Lantern' }, { relations: [{ type: 'PREQUEL', id: 'anilist:900', format: 'TV', startDate: null }] }),
    ];
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [A], anilist: fake({}, [...MOSS, FILM]), owner, tmdbSeasons: () => MAPPING });
    expect(await s.anilistPlace(901)).toMatchObject({ titleId: 'anilist:900', season: 2, displayTitleId: 'anilist:900' });
    s.entriesFor([910]);
    await s.encodeEntriesIdle();
    expect([...s.splitLinksNow()]).toContain('anilist:900>anilist:901');
    // split as the build decided, over every entry held (the film's dates included); the id is one the library uses
    const p901 = (await s.anilistPlace(901)) as AnilistPlace;
    const p900 = (await s.anilistPlace(900)) as AnilistPlace;
    // the library names its parts over the filed entries, which carry no dates: the root keeps the series' id
    expect([p901.displayTitleId, p900.displayTitleId]).toEqual(['anilist:901~split', 'anilist:900']);
    // and each names a title the catalogue builds once a disc is filed in it
    for (const [place, id] of [[p901, 'anilist:901~split'], [p900, 'anilist:900']] as const) {
      owner.setChoice(A.discId, null, { kind: 'title', titleId: place.titleId, season: place.season!, disc: null });
      s.rebuild();
      expect(s.catalogue().titles.map((t) => t.id), id).toContain(id);
    }
    expect(p901).toMatchObject({ titleId: 'anilist:900', season: 2, label: { season: 1, part: null } });
    expect(p900).toMatchObject({ titleId: 'anilist:900', season: 1, label: { season: 1, part: null } });
    expect(((await s.anilistSeasons(900)) as AnilistSeasons).seasons.map((x) => [x.place, x.label, x.titleName])).toEqual([
      [1, { season: 1, part: null }, 'Moss Garden'], [2, { season: 1, part: null }, 'Paper Lantern'],
    ]);
  });

  it('owner same-show undoes a split after rebuild', async () => {
    const owner = new OwnerStore(dir);
    const s = await filed(owner);
    owner.setSeriesLink(SPLIT, 'same-show');
    s.rebuild();
    expect(s.splitLinksNow().size).toBe(0);
    expect(s.catalogue().titles.map((t) => t.id)).toEqual(['anilist:500']);
    expect(s.catalogue().detail('anilist:500')!.seasons.map((x) => [x.id, x.number, x.seasonNumber])).toEqual([['anilist:600#season', 3, 3]]);
    expect(encodes(s, [501, 600]).shows.map((x) => x.id)).toEqual(['500']);
    expect(await s.anilistPlace(600)).toEqual({ titleId: 'anilist:500', season: 3, name: 'Tide Bell Academy', label: { season: 3, part: null }, displayTitleId: 'anilist:500' });
  });
});

describe('TitleService series joins', () => {
  const rel = (type: string, id: string, format: string, startDate: number) => ({ type, id, format, startDate });
  // Willow Gate, its film, then Willow Gate Season 2: one show on TMDB, the film breaking AniList's TV chain
  const WILLOW = [
    entry('anilist:820', { english: 'Willow Gate' }, { year: 2016, episodes: 12, relations: [rel('SEQUEL', 'anilist:821', 'MOVIE', 20180301)] }),
    entry('anilist:821', { english: 'Willow Gate: The Movie' }, {
      format: 'MOVIE', kind: 'movie', year: 2018, relations: [rel('PREQUEL', 'anilist:820', 'TV', 20160401), rel('SEQUEL', 'anilist:822', 'TV', 20200401)],
    }),
    entry('anilist:822', { english: 'Willow Gate Season 2' }, { year: 2020, episodes: 12, relations: [rel('PREQUEL', 'anilist:821', 'MOVIE', 20180301)] }),
  ];
  const rows: Record<string, TmdbSeason> = { 'anilist:820': { tv: 8200, season: 1 }, 'anilist:822': { tv: 8200, season: 2 } };
  const MAPPING: TmdbSeasonIndex = { get: (id) => rows[id] ?? null };
  const KEY = 'anilist:820~>anilist:822';
  const D1 = ev('media1/Anime/Willow Gate/[BDMV] Willow Gate Vol.1', { eng: 'Willow Gate' });
  const D2 = ev('media1/Anime/Willow Gate Season 2/[BDMV] Willow Gate Season 2 Vol.1', { eng: 'Willow Gate Season 2' });

  async function joined(owner: OwnerStore): Promise<TitleService> {
    const s = service({ evidence: () => [D1, D2], anilist: fake({}, WILLOW), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(820);
    await s.anilistPlace(822);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:820', season: 1, disc: null });
    owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:822', season: 1, disc: null });
    s.rebuild();
    return s;
  }

  it('joins once for every view', async () => {
    const owner = new OwnerStore(dir);
    const s = await joined(owner);
    expect([...s.joinLinksNow()]).toEqual([KEY]);
    // the disc catalogue: one title numbered through, the film under Related
    expect(s.catalogue().titles.filter((t) => t.kind === 'series').map((t) => t.id)).toEqual(['anilist:820']);
    const detail = s.catalogue().detail('anilist:820')!;
    expect(detail.seasons.map((x) => [x.id, x.number, x.seasonNumber, x.seriesId])).toEqual([
      ['anilist:820#season', 1, 1, 'anilist:820'], ['anilist:822#season', 1, 2, 'anilist:822'],
    ]);
    expect(detail.related.map((t) => t.id)).toContain('anilist:821');
    expect(s.catalogue().aliasOf('anilist:822')).toBe('anilist:820');
    // the Encodes catalogue, through the same set
    const enc = (n: number) => ({ id: `${n}-1`, path: '/x', title: { source: 'anilist', anilistId: n } as EncodeTitle, titleName: null, anilistId: n, episode: 1, episodeTitle: null, durationMs: 1000 });
    const shows = encodeCatalogueOf({ list: () => [enc(820), enc(822)] } as unknown as EncodeIndex, { service: s, owner });
    expect(shows.shows.map((x) => x.id)).toEqual(['820']);
    expect(shows.show('820')!.seasons.map((x) => [x.anilistId, x.number, x.label])).toEqual([
      [820, 1, { season: 1, part: null }], [822, 1, { season: 2, part: null }],
    ]);
    // the owner's list
    expect(s.seriesJoins()).toEqual({
      suggested: [{
        key: KEY,
        earlier: { id: 'anilist:820', name: 'Willow Gate', titleName: 'Willow Gate' },
        later: { id: 'anilist:822', name: 'Willow Gate Season 2', titleName: 'Willow Gate Season 2' },
        via: ['Willow Gate: The Movie'], namesRelated: true, tmdbSame: true, datesInOrder: true, joined: true, owner: null,
      }],
      decided: [],
    });
  });

  it('a lookup hit of a joined title: the earlier end carries the title, the later end keeps its own name', async () => {
    const owner = new OwnerStore(dir);
    const hit = WILLOW[2]!;
    const src = fake({ 'Willow Gate Season 2': [hit], 'Willow Gate': [WILLOW[0]!] }, WILLOW);
    const s = service({ evidence: () => [D1, D2], anilist: src, owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(820);
    await s.anilistPlace(822);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:820', season: 1, disc: null });
    owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:822', season: 1, disc: null });
    s.rebuild();
    const found = await s.lookup('Willow Gate Season 2', 'anilist');
    expect(found.map((t) => [t.id, t.names.english, t.discs])).toEqual([['anilist:822', 'Willow Gate Season 2', 0]]);
    const earlier = await s.lookup('Willow Gate', 'anilist');
    expect(earlier.map((t) => [t.id, t.names.english, t.discs, t.seasons])).toEqual([['anilist:820', 'Willow Gate', 2, 2]]);
  });

  it('anilist-place keeps raw on a joined title', async () => {
    const s = await joined(new OwnerStore(dir));
    expect(await s.anilistPlace(822)).toEqual({ titleId: 'anilist:822', season: 1, name: 'Willow Gate Season 2', label: { season: 2, part: null }, displayTitleId: 'anilist:820' });
    expect(await s.anilistPlace(820)).toEqual({ titleId: 'anilist:820', season: 1, name: 'Willow Gate', label: { season: 1, part: null }, displayTitleId: 'anilist:820' });
    expect(((await s.anilistSeasons(822)) as AnilistSeasons)).toEqual({
      titleId: 'anilist:822', seasons: [{ place: 1, label: { season: 2, part: null }, name: 'Willow Gate Season 2', entryId: 'anilist:822', titleName: 'Willow Gate' }],
    });
  });

  it('anilist-place fetches the film between the seasons for a season not filed yet', async () => {
    const owner = new OwnerStore(dir);
    const anilist = fake({}, WILLOW);
    const s = service({ evidence: () => [D1, D2], anilist, owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(820);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:820', season: 1, disc: null });
    s.rebuild();
    expect(await s.anilistPlace(822)).toMatchObject({ titleId: 'anilist:822', season: 1, label: { season: 2, part: null }, displayTitleId: 'anilist:820' });
    expect(anilist.calls).toContain('entry:anilist:821');
  });

  it('a join whose earlier series is held only for the encodes is the same in every view', async () => {
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [D2], anilist: fake({}, WILLOW), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(822);
    owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:822', season: 1, disc: null });
    s.rebuild();
    // Willow Gate itself is held only because an encode of it is in the Encodes library
    s.entriesFor([820]);
    await s.encodeEntriesIdle();
    expect([...s.joinLinksNow()]).toEqual([KEY]);
    expect(s.catalogue().aliasOf('anilist:822')).toBe('anilist:820');
    const place = (await s.anilistPlace(822)) as AnilistPlace;
    expect(place.displayTitleId).toBe('anilist:820');
    expect(s.catalogue().detail(place.displayTitleId!)).not.toBeNull();
    expect(s.catalogue().detail('anilist:820')!.seasons.map((x) => [x.id, x.seasonNumber])).toEqual([['anilist:822#season', 2]]);
    expect(s.seriesJoins().suggested).toEqual([expect.objectContaining({ key: KEY, joined: true })]);
  });

  const enc = (n: number) => ({ id: `${n}-1`, path: '/x', title: { source: 'anilist', anilistId: n } as EncodeTitle, titleName: null, anilistId: n, episode: 1, episodeTitle: null, durationMs: 1000 });
  /** Where a disc is shown in the catalogue: title, season, disc number and re-reading text. */
  const shownAt = (s: TitleService, discId: string) => s.catalogue().titles.flatMap((t) => (s.catalogue().detail(t.id)?.seasons ?? []).flatMap((x) => x.discs
    .filter((d) => d.copies.some((c) => c.discId === discId)).map((d) => [t.id, x.id, d.rereadReason])));

  it('the Encodes library joins when only the later series is encoded', async () => {
    const owner = new OwnerStore(dir);
    const s = service({ evidence: () => [D1], anilist: fake({}, WILLOW), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(820);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:820', season: 1, disc: null });
    s.rebuild();
    // only Willow Gate Season 2 is encoded
    s.entriesFor([822]);
    await s.encodeEntriesIdle();
    expect([...s.joinLinksNow()]).toEqual([KEY]);
    expect(s.catalogue().aliasOf('anilist:822')).toBe('anilist:820');
    const shows = encodeCatalogueOf({ list: () => [enc(822)] } as unknown as EncodeIndex, { service: s, owner });
    // the same title the disc library shows, with the encoded season as its Season 2
    expect(shows.shows.map((x) => [x.id, x.name])).toEqual([['820', 'Willow Gate']]);
    expect(shows.show('820')!.seasons.map((x) => [x.anilistId, x.number, x.label])).toEqual([[822, 1, { season: 2, part: null }]]);
  });

  it('a hand-filed plain season fetches the film and the next season, and is shown there once joined', async () => {
    const owner = new OwnerStore(dir);
    const anilist = fake({}, WILLOW);
    const s = service({ evidence: () => [D1, D2], anilist, owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(820);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:820', season: 1, disc: null });
    // Season 2 of Willow Gate: a place no member of its AniList series has
    owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:820', season: 2, disc: null });
    s.rebuild();
    expect(anilist.calls).not.toContain('entry:anilist:822');
    s.fetchBetweenNow();
    await s.encodeEntriesIdle();
    expect(anilist.calls).toEqual(expect.arrayContaining(['entry:anilist:821', 'entry:anilist:822']));
    expect([...s.joinLinksNow()]).toEqual([KEY]);
    expect(s.seriesJoins().suggested).toEqual([expect.objectContaining({ key: KEY, joined: true })]);
    expect(shownAt(s, D2.discId)).toEqual([['anilist:820', 'anilist:822#season', 'Filed as Season 2 of Willow Gate']]);
    // the list and the disc's mark name it the same way
    const item = s.rereadings().automatic.find((r) => r.discId === D2.discId)!;
    expect(item.reasonText).toBe(shownAt(s, D2.discId)[0]![2]);
  });

  it('the walk after a plain season stops after three entries, and at a fork', async () => {
    const special = (n: number, prev: string, next: string, nextFormat: string) => entry(`anilist:${n}`, { english: `Rowan Hollow Special ${n}` }, {
      format: 'SPECIAL', relations: [rel('PREQUEL', prev, n === 851 ? 'TV' : 'SPECIAL', 20170101), rel('SEQUEL', next, nextFormat, 20180101)],
    });
    const ROWAN = [
      entry('anilist:850', { english: 'Rowan Hollow' }, { year: 2016, relations: [rel('SEQUEL', 'anilist:851', 'SPECIAL', 20170101)] }),
      special(851, 'anilist:850', 'anilist:852', 'SPECIAL'), special(852, 'anilist:851', 'anilist:853', 'SPECIAL'),
      special(853, 'anilist:852', 'anilist:854', 'SPECIAL'), special(854, 'anilist:853', 'anilist:855', 'TV'),
      entry('anilist:855', { english: 'Rowan Hollow Season 2' }, { year: 2020, relations: [rel('PREQUEL', 'anilist:854', 'SPECIAL', 20180101)] }),
    ];
    const FORK = [
      entry('anilist:860', { english: 'Ash Meadow' }, { year: 2016, relations: [rel('SEQUEL', 'anilist:861', 'MOVIE', 20170101)] }),
      entry('anilist:861', { english: 'Ash Meadow: The Movie' }, {
        format: 'MOVIE', relations: [rel('PREQUEL', 'anilist:860', 'TV', 20160101), rel('SEQUEL', 'anilist:862', 'TV', 20180101), rel('SEQUEL', 'anilist:863', 'TV', 20180101)],
      }),
      entry('anilist:862', { english: 'Ash Meadow Season 2' }, { relations: [rel('PREQUEL', 'anilist:861', 'MOVIE', 20170101)] }),
      entry('anilist:863', { english: 'Ash Meadow Side' }, { relations: [rel('PREQUEL', 'anilist:861', 'MOVIE', 20170101)] }),
    ];
    const owner = new OwnerStore(dir);
    const anilist = fake({}, [...ROWAN, ...FORK]);
    const s = service({ evidence: () => [D1, D2], anilist, owner });
    await s.anilistPlace(850);
    await s.anilistPlace(860);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:850', season: 2, disc: null });
    owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:860', season: 2, disc: null });
    s.rebuild();
    s.fetchBetweenNow();
    await s.encodeEntriesIdle();
    const fetched = anilist.calls.filter((c) => /^entry:anilist:8(5[1-5]|6[1-3])$/.test(c)).sort();
    expect(fetched).toEqual(['entry:anilist:851', 'entry:anilist:852', 'entry:anilist:853', 'entry:anilist:861']);
  });

  it('a film between two seasons whose link does not join changes nothing, and the later show (names unrelated) starts at Season 1 though TMDB files it as Season 2', async () => {
    // Copper Bell, its film, then Night Orchard: names unrelated, so the two stay apart and the film is no one's
    const COPPER = [
      entry('anilist:870', { english: 'Copper Bell' }, { year: 2016, episodes: 12, relations: [rel('SEQUEL', 'anilist:871', 'MOVIE', 20180301)] }),
      entry('anilist:871', { english: 'Copper Bell: The Movie' }, {
        format: 'MOVIE', kind: 'movie', year: 2018, relations: [rel('PREQUEL', 'anilist:870', 'TV', 20160401), rel('SEQUEL', 'anilist:872', 'TV', 20200401)],
      }),
      entry('anilist:872', { english: 'Night Orchard' }, { year: 2020, episodes: 12, relations: [rel('PREQUEL', 'anilist:871', 'MOVIE', 20180301)] }),
    ];
    const rows2: Record<string, TmdbSeason> = { 'anilist:870': { tv: 8700, season: 1 }, 'anilist:872': { tv: 8700, season: 2 } };
    const owner = new OwnerStore(dir);
    const C1 = ev('media1/Anime/Copper Bell/[BDMV] Copper Bell Vol.1', { eng: 'Copper Bell' });
    const C2 = ev('media1/Anime/Night Orchard/[BDMV] Night Orchard Vol.1', { eng: 'Night Orchard' });
    const s = service({ evidence: () => [C1, C2], anilist: fake({}, COPPER), owner, tmdbSeasons: () => ({ get: (id) => rows2[id] ?? null }) });
    await s.anilistPlace(870);
    await s.anilistPlace(872);
    owner.setChoice(C1.discId, null, { kind: 'title', titleId: 'anilist:870', season: 1, disc: null });
    owner.setChoice(C2.discId, null, { kind: 'title', titleId: 'anilist:872', season: 1, disc: null });
    s.rebuild();
    await s.encodeEntriesIdle();
    expect(s.joinLinksNow().size).toBe(0);
    expect(s.seriesJoins()).toEqual({ suggested: [], decided: [] });
    expect(s.catalogue().titles.map((t) => [t.id, t.kind, t.names.english, t.discs])).toEqual([
      ['anilist:870', 'series', 'Copper Bell', 1], ['anilist:872', 'series', 'Night Orchard', 1],
    ]);
    for (const [id, season] of [['anilist:870', 'anilist:870#season'], ['anilist:872', 'anilist:872#season']] as const) {
      const d = s.catalogue().detail(id)!;
      expect(d.seasons.map((x) => [x.id, x.number, x.seasonNumber, x.seriesId])).toEqual([[season, 1, 1, id]]);
      expect(d.related).toEqual([]);
      expect(d.joinedWith).toBeNull();
    }
    expect(s.catalogue().detail('anilist:871')).toBeNull();
    expect(s.catalogue().aliasOf('anilist:872')).toBeNull();
  });

  it('owner separate keeps the two shows, the later one starting at Season 1 though TMDB files it as Season 2, and undoing it joins them again', async () => {
    const owner = new OwnerStore(dir);
    const s = await joined(owner);
    owner.setSeriesJoin(KEY, 'separate');
    s.rebuild();
    expect(s.joinLinksNow().size).toBe(0);
    expect(s.catalogue().titles.filter((t) => t.kind === 'series').map((t) => t.id).sort()).toEqual(['anilist:820', 'anilist:822']);
    expect(await s.anilistPlace(822)).toMatchObject({ label: { season: 1, part: null }, displayTitleId: 'anilist:822' });
    expect(s.seriesJoins().decided).toEqual([expect.objectContaining({ key: KEY, joined: false, owner: 'separate' })]);
    owner.setSeriesJoin(KEY, null);
    s.rebuild();
    expect([...s.joinLinksNow()]).toEqual([KEY]);
  });
});

describe('TitleService season numbers as the show numbers them', () => {
  const rel = (type: string, id: string, format: string, startDate: number) => ({ type, id, format, startDate });
  // Ember Fall, a side story, their film, then Ember Fall Season 2 in two cours and Season 3. The film follows both TV
  // entries, so Season 2's root reaches two and has no join link: its series starts a title of its own, which TMDB
  // files from Season 2
  const EMBER = [
    entry('anilist:940', { english: 'Ember Fall' }, { year: 2015, episodes: 12, relations: [rel('SEQUEL', 'anilist:941', 'MOVIE', 20170101)] }),
    entry('anilist:945', { english: 'Ember Fall Side Tales' }, { year: 2016, episodes: 6, relations: [rel('SEQUEL', 'anilist:941', 'MOVIE', 20170101)] }),
    entry('anilist:941', { english: 'Ember Fall: The Movie' }, {
      format: 'MOVIE', kind: 'movie', year: 2017,
      relations: [rel('PREQUEL', 'anilist:940', 'TV', 20150101), rel('PREQUEL', 'anilist:945', 'TV', 20160101), rel('SEQUEL', 'anilist:942', 'TV', 20190101)],
    }),
    entry('anilist:942', { english: 'Ember Fall Season 2' }, {
      year: 2019, episodes: 12, relations: [rel('PREQUEL', 'anilist:941', 'MOVIE', 20170101), rel('SEQUEL', 'anilist:943', 'TV', 20190701)],
    }),
    entry('anilist:943', { english: 'Ember Fall Season 2 Part 2' }, {
      year: 2019, episodes: 12, relations: [rel('PREQUEL', 'anilist:942', 'TV', 20190101), rel('SEQUEL', 'anilist:944', 'TV', 20210101)],
    }),
    entry('anilist:944', { english: 'Ember Fall Season 3' }, { year: 2021, episodes: 12, relations: [rel('PREQUEL', 'anilist:943', 'TV', 20190701)] }),
  ];
  const rows: Record<string, TmdbSeason> = {
    'anilist:940': { tv: 9400, season: 1 }, 'anilist:942': { tv: 9400, season: 2 }, 'anilist:943': { tv: 9400, season: 2 }, 'anilist:944': { tv: 9400, season: 3 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => rows[id] ?? null };
  const discs = [1, 2, 3].map((n) => ev(`media1/Anime/Ember Fall Season 2/[BDMV] Ember Fall Vol.${n}`, { eng: 'Ember Fall Season 2' }));

  async function filed(owner: OwnerStore): Promise<TitleService> {
    const s = service({ evidence: () => discs, anilist: fake({}, EMBER), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(942);
    discs.forEach((d, i) => owner.setChoice(d.discId, null, { kind: 'title', titleId: 'anilist:942', season: i + 1, disc: null }));
    s.rebuild();
    return s;
  }

  it('the title, anilist-place, anilist-seasons and the Encodes rows show Season 2 Part 1/2 and Season 3; stored places stay', async () => {
    const owner = new OwnerStore(dir);
    const s = await filed(owner);
    expect(s.joinLinksNow().size).toBe(0);
    expect(s.catalogue().detail('anilist:942')!.seasons.map((x) => [x.id, x.number, x.seasonNumber, x.part])).toEqual([
      ['anilist:942#season', 1, 2, 1], ['anilist:943#season', 2, 2, 2], ['anilist:944#season', 3, 3, null],
    ]);
    expect(await s.anilistPlace(942)).toEqual({ titleId: 'anilist:942', season: 1, name: 'Ember Fall Season 2', label: { season: 2, part: 1 }, displayTitleId: 'anilist:942' });
    expect((await s.anilistSeasons(943) as AnilistSeasons).seasons.map((x) => [x.place, x.label])).toEqual([
      [1, { season: 2, part: 1 }], [2, { season: 2, part: 2 }], [3, { season: 3, part: null }],
    ]);
    const enc = (n: number) => ({ id: `${n}-1`, path: '/x', title: { source: 'anilist', anilistId: n } as EncodeTitle, titleName: null, anilistId: n, episode: 1, episodeTitle: null, durationMs: 1000 });
    const shows = encodeCatalogueOf({ list: () => [enc(942), enc(943), enc(944)] } as unknown as EncodeIndex, { service: s, owner });
    expect(shows.show('942')!.seasons.map((x) => [x.anilistId, x.number, x.label])).toEqual([
      [942, 1, { season: 2, part: 1 }], [943, 2, { season: 2, part: 2 }], [944, 3, { season: 3, part: null }],
    ]);
    // the owner's choices are kept as raw places
    expect(discs.map((d) => owner.snapshot().choices.get(d.discId))).toEqual([1, 2, 3].map((n) => ({ kind: 'title', titleId: 'anilist:942', season: n, disc: null })));
  });

  it('the Season parts list labels a decided link in the show\'s numbers', async () => {
    const owner = new OwnerStore(dir);
    const s = await filed(owner);
    owner.setSeasonLink('anilist:943', 'part');
    s.rebuild();
    expect(s.seasonLinks().decided.map((x) => [x.prequel.label, x.entry.label])).toEqual([[{ season: 2, part: 1 }, { season: 2, part: 2 }]]);
  });
});

describe('TitleService Season parts list and a joined title', () => {
  const rel = (type: string, id: string, format: string, startDate: number) => ({ type, id, format, startDate });
  // Moss Lantern Season 2 in two cours (TMDB Season 2), its film, Moss Lantern Season 3 (TMDB Season 3), joined across
  // the film; Season 3 is followed by Copper Kettle Club, a spin-off TMDB lists as another show, split off
  const MOSS = [
    entry('anilist:950', { english: 'Moss Lantern Season 2' }, { year: 2015, episodes: 12, relations: [rel('SEQUEL', 'anilist:951', 'TV', 20150701)] }),
    entry('anilist:951', { english: 'Moss Lantern Season 2 Part 2' }, {
      year: 2015, episodes: 12, relations: [rel('PREQUEL', 'anilist:950', 'TV', 20150101), rel('SEQUEL', 'anilist:952', 'MOVIE', 20170101)],
    }),
    entry('anilist:952', { english: 'Moss Lantern: The Movie' }, {
      format: 'MOVIE', kind: 'movie', year: 2017, relations: [rel('PREQUEL', 'anilist:951', 'TV', 20150701), rel('SEQUEL', 'anilist:953', 'TV', 20190101)],
    }),
    entry('anilist:953', { english: 'Moss Lantern Season 3' }, {
      year: 2019, episodes: 12, relations: [rel('PREQUEL', 'anilist:952', 'MOVIE', 20170101), rel('SEQUEL', 'anilist:954', 'TV', 20210101)],
    }),
    entry('anilist:954', { english: 'Copper Kettle Club' }, { year: 2021, episodes: 12, relations: [rel('PREQUEL', 'anilist:953', 'TV', 20190101)] }),
  ];
  const rows: Record<string, TmdbSeason> = {
    'anilist:950': { tv: 9500, season: 2 }, 'anilist:951': { tv: 9500, season: 2 }, 'anilist:953': { tv: 9500, season: 3 }, 'anilist:954': { tv: 9540, season: 1 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => rows[id] ?? null };

  it('labels a joined title\'s first series unshifted, as the title does, when a later part has a spin-off split off', async () => {
    const owner = new OwnerStore(dir);
    const discs = [ev('media1/Anime/Moss Lantern/[BDMV] Moss Lantern S2 Vol.1', { eng: 'Moss Lantern' }), ev('media1/Anime/Moss Lantern/[BDMV] Moss Lantern S3 Vol.1', { eng: 'Moss Lantern' })];
    const s = service({ evidence: () => discs, anilist: fake({}, MOSS), owner, tmdbSeasons: () => MAPPING });
    await s.anilistPlace(950);
    await s.anilistPlace(953);
    owner.setChoice(discs[0]!.discId, null, { kind: 'title', titleId: 'anilist:950', season: 1, disc: null });
    owner.setChoice(discs[1]!.discId, null, { kind: 'title', titleId: 'anilist:953', season: 1, disc: null });
    owner.setSeasonLink('anilist:951', 'part');
    s.rebuild();
    expect([...s.joinLinksNow()]).toEqual(['anilist:951~>anilist:953']);
    expect([...s.splitLinksNow()]).toEqual(['anilist:953>anilist:954']);
    expect(s.catalogue().detail('anilist:950')!.seasons.map((x) => [x.id, x.seasonNumber, x.part])).toEqual([
      ['anilist:950#season', 1, 1], ['anilist:953#season', 2, null],
    ]);
    expect(s.seasonLinks().decided.map((x) => [x.prequel.label, x.entry.label])).toEqual([[{ season: 1, part: 1 }, { season: 1, part: 2 }]]);
  });
});

describe('TitleService editions', () => {
  // Paper Kite: one AniList season of 12 episodes on two sets the owner tagged, with no region and no languages, so the
  // set seen first is the preferred one
  const KITE = entry('anilist:990', { english: 'Paper Kite' }, { year: 2020, episodes: 12, runtimeMin: 24 });
  const eps = (n: number): DiscEvidence['playlists'] =>
    Array.from({ length: n }, (_, i) => ({ id: String(i + 1).padStart(5, '0'), durationS: 24 * 60, chapters: 6, clips: [String(i + 1).padStart(5, '0')] }));
  const disc = (path: string, n: number, fp: string): DiscEvidence => ({ ...ev(path, {}, fp), playlists: eps(n) });
  const SET_A = [1, 2].map((n) => disc(`media1/Anime/PaperKiteA/Disc${n}`, 6, `FA${n}`));
  const SET_B = [1, 2, 3].map((n) => disc(`media2/Anime/PaperKiteB/Vol${n}`, 4, `FB${n}`));
  const file = (owner: OwnerStore, discs: readonly DiscEvidence[], key: string): void =>
    discs.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key } }));
  const editionsOf = (s: TitleService): [string, number, boolean, boolean][] =>
    s.catalogue().detail('anilist:990')!.seasons[0]!.editions.map((e) => [e.key, e.discCount, e.preferred, e.shown]);

  it('firstSeen survives a restart, so the set seen first stays preferred', async () => {
    const owner = new OwnerStore(dir);
    file(owner, SET_A, 'kite-a');
    file(owner, SET_B, 'kite-b');
    let evidence: DiscEvidence[] = [...SET_B];
    const anilist = fake({}, [KITE]);
    clock = 5_000;
    const s = service({ evidence: () => evidence, anilist, owner });
    await s.runNow();
    evidence = [...SET_A, ...SET_B];
    clock = 9_000;
    await s.runNow();
    // kite-b was seen first, though kite-a sorts first by key
    expect(editionsOf(s)).toEqual([['kite-b', 3, true, true], ['kite-a', 2, false, false]]);
    s.close();
    const again = service({ evidence: () => evidence, anilist, owner });
    expect(editionsOf(again)).toEqual([['kite-b', 3, true, true], ['kite-a', 2, false, false]]);
    again.close();
  });

  it('sets seen in one scan break the tie by key, the same way after a restart', async () => {
    const owner = new OwnerStore(dir);
    file(owner, SET_A, 'kite-z');
    file(owner, SET_B, 'kite-y');
    const evidence = [...SET_A, ...SET_B];
    const anilist = fake({}, [KITE]);
    const s = service({ evidence: () => evidence, anilist, owner });
    await s.runNow();
    expect(editionsOf(s)).toEqual([['kite-y', 3, true, true], ['kite-z', 2, false, false]]);
    s.close();
    clock = 99_000;
    const again = service({ evidence: () => evidence, anilist, owner });
    expect(editionsOf(again)).toEqual([['kite-y', 3, true, true], ['kite-z', 2, false, false]]);
    await again.runNow();
    expect(editionsOf(again)).toEqual([['kite-y', 3, true, true], ['kite-z', 2, false, false]]);
    again.close();
  });

  it('a disc moved to another folder keeps its first-seen time through its fingerprint', async () => {
    const owner = new OwnerStore(dir);
    file(owner, SET_A, 'kite-a');
    file(owner, SET_B, 'kite-b');
    let evidence: DiscEvidence[] = [...SET_B];
    const anilist = fake({}, [KITE]);
    clock = 5_000;
    const s = service({ evidence: () => evidence, anilist, owner });
    await s.runNow();
    evidence = [...SET_A, ...SET_B];
    clock = 9_000;
    await s.runNow();
    // kite-b moves to another drive: new disc ids, the same fingerprints
    evidence = [...SET_A, ...SET_B.map((d) => disc(d.path.replace('media2', 'media3'), 4, d.fingerprint!))];
    clock = 13_000;
    await s.runNow();
    expect(editionsOf(s)).toEqual([['kite-b', 3, true, true], ['kite-a', 2, false, false]]);
    s.close();
  });

  it('titleDetail takes a pick by any key of an edition', async () => {
    const owner = new OwnerStore(dir);
    file(owner, SET_A, 'kite-a');
    // the second set's Vol.2 came as a grab of its own: its key joins the set's edition
    SET_B.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key: i === 1 ? 'kite-b2' : 'kite-b' } }));
    const s = service({ evidence: () => [...SET_A, ...SET_B], anilist: fake({}, [KITE]), owner });
    await s.runNow();
    expect(s.catalogue().editionKey('anilist:990', s.catalogue().detail('anilist:990')!.seasons[0]!.id, 'kite-b2')).toBe('kite-b');
    const picked = s.titleDetail('anilist:990', { 'anilist:990': 'kite-b2' })!;
    expect(picked.seasons[0]!.editions.map((e) => [e.key, e.discCount, e.shown])).toEqual([['kite-a', 2, false], ['kite-b', 3, true]]);
    expect(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })).toEqual(picked);
    s.close();
  });

  it('titleDetail reads a pick in each season: an edition of its own in one, an alias in another', async () => {
    const kite1 = entry('anilist:990', { english: 'Paper Kite' }, { year: 2020, episodes: 12, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: 'anilist:991', format: 'TV', startDate: 20220101 }] });
    const kite2 = entry('anilist:991', { english: 'Paper Kite 2' }, { year: 2022, episodes: 12, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: 'anilist:990', format: 'TV', startDate: 20200101 }] });
    const owner = new OwnerStore(dir);
    file(owner, SET_A, 'kite-a');
    // season 1: the grab tag-t is the second set's Vol.2 and joins its edition
    SET_B.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key: i === 1 ? 'tag-t' : 'kite-b' } }));
    // season 2: tag-t clashes with the set there and is an edition of its own
    const s2c = [1, 2].map((n) => disc(`media1/Anime/PaperKite2C/Disc${n}`, 6, `FC${n}`));
    const s2t = [1, 2].map((n) => disc(`media2/Anime/PaperKite2T/Disc${n}`, 6, `FT${n}`));
    const place = (discs: readonly DiscEvidence[], key: string): void =>
      discs.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 2, disc: i + 1, edition: { key } }));
    place(s2c, 'kite-c');
    place(s2t, 'tag-t');
    const s = service({ evidence: () => [...SET_A, ...SET_B, ...s2c, ...s2t], anilist: fake({}, [kite1, kite2]), owner });
    await s.runNow();
    const shown = (d: TitleDetail): [string, boolean][][] => d.seasons.map((x) => x.editions.map((e) => [e.key, e.shown]));
    expect(shown(s.catalogue().detail('anilist:990')!)).toEqual([[['kite-a', true], ['kite-b', false]], [['kite-c', true], ['tag-t', false]]]);
    expect(shown(s.titleDetail('anilist:990', { 'anilist:990': 'tag-t' })!)).toEqual([[['kite-a', false], ['kite-b', true]], [['kite-c', false], ['tag-t', true]]]);
    s.close();
  });

  it("titleDetail shows a viewer's picked edition, leaves the shared catalogue alone, and is built once per pick", async () => {
    const owner = new OwnerStore(dir);
    file(owner, SET_A, 'kite-a');
    file(owner, SET_B, 'kite-b');
    const evidence = [...SET_A, ...SET_B];
    const s = service({ evidence: () => evidence, anilist: fake({}, [KITE]), owner });
    await s.runNow();
    const preferred = s.catalogue().detail('anilist:990')!;
    expect(preferred.seasons[0]!.discs).toHaveLength(2);
    const picked = s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })!;
    const season = picked.seasons[0]!;
    expect(season.discs).toHaveLength(3);
    expect(season.editions.map((e) => [e.key, e.preferred, e.shown])).toEqual([['kite-a', true, false], ['kite-b', false, true]]);
    expect(new Set(season.episodes!.map((e) => e.discId))).toEqual(new Set(SET_B.map((d) => d.discId)));
    // the shared catalogue still shows the preferred edition, and the same pick is answered from the cache
    expect(s.catalogue().detail('anilist:990')).toEqual(preferred);
    expect(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })).toBe(picked);
    // no pick, a pick of the preferred edition and a key the title doesn't hold answer the shared detail
    expect(s.titleDetail('anilist:990', {})).toEqual(preferred);
    expect(s.titleDetail('anilist:990', { 'anilist:990': 'kite-a' })).toEqual(preferred);
    expect(s.titleDetail('anilist:990', { 'anilist:990': 'nowhere' })).toEqual(preferred);
    expect(s.titleDetail('anilist:404', { 'anilist:990': 'kite-b' })).toBeNull();
    // a rebuild drops the cached builds
    s.rebuild();
    expect(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })).not.toBe(picked);
    expect(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })).toEqual(picked);
    s.close();
  });

  describe('titleDetail with filters', () => {
    // the first set is Japanese (preferred for an AniList title), the second American
    const regional = async (): Promise<TitleService> => {
      const owner = new OwnerStore(dir);
      const place = (discs: readonly DiscEvidence[], key: string, region: string): void =>
        discs.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key, region } }));
      place(SET_A, 'kite-a', 'JP');
      place(SET_B, 'kite-b', 'US');
      const s = service({ evidence: () => [...SET_A, ...SET_B], anilist: fake({}, [KITE]), owner });
      await s.runNow();
      return s;
    };
    const marks = (d: TitleDetail): [string, boolean, boolean | undefined][] => d.seasons[0]!.editions.map((e) => [e.key, e.shown, e.matches]);

    it('shows and marks the matching edition, and leaves the unfiltered detail as it was', async () => {
      const s = await regional();
      const shared = s.titleDetail('anilist:990', {})!;
      expect(marks(shared)).toEqual([['kite-a', true, undefined], ['kite-b', false, undefined]]);
      const filtered = s.titleDetail('anilist:990', {}, { country: 'US' })!;
      expect(marks(filtered)).toEqual([['kite-a', false, false], ['kite-b', true, true]]);
      expect(filtered.seasons[0]!.discs).toHaveLength(3);
      expect(s.titleDetail('anilist:990', {}, { country: 'US' })).toEqual(filtered);
      // the next unfiltered call, and one with no filter set, answer exactly as before
      expect(s.titleDetail('anilist:990', {})).toEqual(shared);
      expect(s.titleDetail('anilist:990', {}, {})).toEqual(shared);
      expect(s.catalogue().detail('anilist:990')).toEqual(shared);
      // a person's pick that does not match gives way; the same filters with another pick are built apart
      expect(marks(s.titleDetail('anilist:990', { 'anilist:990': 'kite-a' }, { country: 'US' })!)).toEqual([['kite-a', false, false], ['kite-b', true, true]]);
      expect(marks(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' }, { country: 'JP' })!)).toEqual([['kite-a', true, true], ['kite-b', false, false]]);
      expect(marks(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })!)).toEqual([['kite-a', false, undefined], ['kite-b', true, undefined]]);
      s.close();
    });

    it('builds no catalogue and keeps no detail of its own', async () => {
      const s = await regional();
      const before = buildCatalogueSpy.mock.calls.length;
      const picked = s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })!;
      const builds = buildCatalogueSpy.mock.calls.length;
      // the pick is built, so the count sees builds
      expect(builds).toBe(before + 1);
      const countries = Array.from({ length: 26 }, (_, i) => `X${String.fromCharCode(65 + i)}`);
      for (const country of [...countries, 'US', 'JP']) s.titleDetail('anilist:990', {}, { country });
      expect(marks(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' }, { country: 'JP' })!)).toEqual([['kite-a', true, true], ['kite-b', false, false]]);
      expect(buildCatalogueSpy.mock.calls.length).toBe(builds);
      // the picked detail is still the cached one: filtered requests never push it out
      expect(s.titleDetail('anilist:990', { 'anilist:990': 'kite-b' })).toBe(picked);
      s.close();
    });
  });
});

describe('TitleService places on a disc', () => {
  // Lantern Road (a film with no disc of its own) and Tide Pool Diaries (a series with no disc in the library, followed
  // by its second season) are listed beside Ember Blade's disc in one record of film and season listings
  const LANTERN = entry('anilist:960', { english: 'Lantern Road' }, { format: 'MOVIE', kind: 'movie', year: 2021 });
  const TIDE2 = entry('anilist:971', { english: 'Tide Pool Diaries Season 2' }, { episodes: 12, runtimeMin: 24 });
  const TIDE = entry('anilist:970', { english: 'Tide Pool Diaries' }, {
    episodes: 12,
    runtimeMin: 24,
    relations: [{ type: 'SEQUEL', id: 'anilist:971', format: 'TV', startDate: 20220101 }],
  });

  it('loads and keeps the titles of a record with a film and a season listing, walking the season\'s chain', async () => {
    const owner = new OwnerStore(dir);
    owner.setDiscListings(A.discId, [
      { titleId: 'anilist:960', season: null, playlistId: null, episodes: null },
      { titleId: 'anilist:970', season: 1, playlistId: null, episodes: { from: 1, to: 1 } },
    ], null);
    const anilist = fake({ 火斬りの剣: [EMBER] }, [LANTERN, TIDE, TIDE2]);
    const s = service({ evidence: () => [A], anilist, owner });
    await s.runNow();
    expect(anilist.calls).toEqual(expect.arrayContaining(['entry:anilist:960', 'entry:anilist:970', 'entry:anilist:971']));
    const ids = (): string[] => s.catalogue().titles.map((t) => t.id);
    expect(ids()).toEqual(expect.arrayContaining(['anilist:100', 'anilist:960', 'anilist:970']));
    // the next matching run keeps them
    clock += 8 * DAY;
    await s.runNow();
    expect(ids()).toEqual(expect.arrayContaining(['anilist:100', 'anilist:960', 'anilist:970']));
    s.close();
  });
});
