/**
 * The title service: matches new and changed discs after every library scan, keeps the last catalogue (and what built
 * it) in `<dataDir>/metadata.json` so a restart serves it with no network access, and refreshes on a schedule: Unsorted
 * is retried weekly, entries older than 30 days are fetched again monthly. After matching it looks music releases up by
 * catalogue number (MusicBrainz, then Discogs) and finds their folder covers, on the same schedule. Original code.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AnilistPlace, AnilistSeasons, RereadingItem, RereadingPlace, Rereadings, SeasonLinkItem, SeasonLinks, SeriesJoinItem, SeriesJoins, SeriesLinkItem, SeriesLinks,
  TitleDetail, TitleSummary,
} from '@seikou/nas/nas-api';
import { nasTitleId } from '@seikou/nas/encode-title';
import type { EncodeTitle } from '@seikou/nas/encode-title';
import type { EncodeNames } from '@seikou/titles/encode-catalogue';
import { normalizeTitle } from '@seikou/nas/title-text';
import { anyFilter, type OfferFilters } from '@seikou/nas/offers';
import { isCode, replaceAtomically } from '@seikou/titles/atomic-json';
import type { LibraryRoot } from '../config';
import type { Library } from '../library';
import type { ArtCache } from '@seikou/titles/art';
import { anilistSeries, artIdOf, buildCatalogue, byDiscPath, isAnilistTv, musicGroupOf } from '@seikou/titles/catalogue';
import type { Catalogue, CatalogueInput, FolderCover, Series } from '@seikou/titles/catalogue';
import { completeChain, hasPlainSeasons, labelledChain, seasonLabels, seriesLinks, shiftable } from '@seikou/titles/season-labels';
import type { SeasonLabel, TmdbSeasonIndex } from '@seikou/titles/season-labels';
import { displayTitles, linkKey, linkSignals, splitLinks } from '@seikou/titles/series-split';
import type { DisplayTitle, SplitSignals } from '@seikou/titles/series-split';
import { autoJoin, joinDisplayTitles, joinedLinks, joinKey, joinLinks, listedJoin, manualJoins, separateShows } from '@seikou/titles/series-join';
import type { JoinedTitle } from '@seikou/titles/series-join';
import { loadDiscDb } from '@seikou/titles/discdb';
import type { DiscDbHit } from '@seikou/titles/discdb';
import type { DiscEvidence } from './evidence';
import { CIRCUIT_BREAKER, fileSetDvds, groupKey, MATCH_RULES_VERSION, matchDiscs } from '@seikou/titles/match';
import type { DiscMatch, MatchResult } from '@seikou/titles/match';
import type { MusicRelease, MusicSource } from '@seikou/titles/music-sources';
import type { OwnerStore } from '@seikou/titles/owner-store';
import { parseName } from '@seikou/titles/parse-name';
import { SourceUnavailable, withSeriesFormats, withSharperPoster } from '@seikou/titles/sources';
import type { Entry, MetadataSource } from '@seikou/titles/sources';

/** The ending of a spin-off's display id, `<root member id>~split`. */
const SPLIT_SUFFIX = '~split';

/**
 * What decides whether a title's season numbers follow the show's: the links split (`linkKey`s) and the later ends
 * of the join links that stay apart (`separateShows`).
 */
interface LabelShift {
  readonly split: ReadonlySet<string>;
  readonly separate: ReadonlySet<string>;
}

const DAY_MS = 86_400_000;
const RETRY_UNSORTED_MS = 7 * DAY_MS;
const REFRESH_MS = 30 * DAY_MS;
/** Search results older than this are dropped from the cache (and so from metadata.json). */
const SEARCH_CACHE_MS = 30 * DAY_MS;
/** How often the timer checks whether a retry or refresh is due. */
const TICK_MS = DAY_MS;
/** The most title details built with a viewer's edition pick or filters kept between rebuilds (`TitleService.titleDetail`). */
const MAX_PICK_BUILDS = 16;
/** Entries loaded per PREQUEL/SEQUEL chain, at most, so a long franchise can't make one disc fetch without end; it is also the place a TMDB entry takes in the encodes' walk order (the last). */
const MAX_CHAIN_ENTRIES = 30;
const TV_FORMATS = new Set(['TV', 'TV_SHORT']);
/** An entry's English name, else its romaji one, or null. */
const entryName = (en: Entry): string | null => en.names.english ?? en.names.romaji;
/** The matcher's cache keys for entries looked up by id (`anilist-entry:anilist:1`, `tmdb-entry:tmdb-tv:2`). */
const ENTRY_KEY = /^(?:anilist|tmdb)-entry:(.+)$/;
/** An AniList entry the encodes catalogue asked for and the source didn't give isn't asked for again this soon. */
const ENCODE_RETRY_MS = 10 * 60_000;
/** The ids a loaded entry leads to: its TV prequels and sequels, and, for a film or OVA, the TV entries its story links name. */
function chainIds(en: Entry): string[] {
  const tv = TV_FORMATS.has(en.format ?? '');
  const links = tv ? ['PREQUEL', 'SEQUEL'] : ['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY', 'SUMMARY'];
  return en.relations.filter((r) => links.includes(r.type) && TV_FORMATS.has(r.format ?? '')).map((r) => r.id);
}
/** The most non-TV entries a join link may pass through, so the most the server holds between two seasons. */
const MAX_BETWEEN_HOPS = 3;
/**
 * The non-TV entries between seasons, from every raw series root (a TV entry with no TV PREQUEL) in `roots`: each one
 * its PREQUEL relations name, and theirs, at most `MAX_BETWEEN_HOPS` deep, ending at a TV entry. `get` says what is
 * held; `held` are the ones reached that are, `missing` the ones named and not held (their own PREQUELs unknown yet).
 */
function betweenEntries(roots: Iterable<Entry>, get: (id: string) => Entry | undefined): { held: Set<string>; missing: Set<string> } {
  const held = new Set<string>();
  const missing = new Set<string>();
  for (const root of roots) {
    if (root.source !== 'anilist' || !isAnilistTv(root) || root.relations.some((r) => r.type === 'PREQUEL' && TV_FORMATS.has(r.format ?? ''))) continue;
    const seen = new Set<string>([root.id]);
    let frontier: Entry[] = [root];
    for (let hop = 1; hop <= MAX_BETWEEN_HOPS && frontier.length > 0; hop++) {
      const next: Entry[] = [];
      for (const cur of frontier) {
        for (const r of cur.relations) {
          if (r.type !== 'PREQUEL' || TV_FORMATS.has(r.format ?? '') || seen.has(r.id)) continue;
          seen.add(r.id);
          const en = get(r.id);
          if (!en) missing.add(r.id);
          else if (!isAnilistTv(en)) {
            held.add(r.id);
            next.push(en);
          }
        }
      }
      frontier = next;
    }
  }
  return { held, missing };
}
/**
 * The entries after a series' last season, for a series an owner filed a disc under a season number none of its
 * members has: from each of `lasts` (a series' last TV member), its SEQUEL relations through at most
 * `MAX_BETWEEN_HOPS` non-TV entries, and the first TV entry they reach. When they reach more than one TV entry, which no
 * join links, nothing further is asked for. `held` and `missing` as `betweenEntries` answers them.
 */
function forwardEntries(lasts: Iterable<Entry>, get: (id: string) => Entry | undefined): { held: Set<string>; missing: Set<string> } {
  const held = new Set<string>();
  const missing = new Set<string>();
  for (const last of lasts) {
    const seen = new Set<string>([last.id]);
    const mine = { held: new Set<string>(), missing: new Set<string>() };
    const tv = new Set<string>();
    let frontier: Entry[] = [last];
    // one more read than there are hops: the last non-TV entry's relations name the TV entry after it
    for (let hop = 1; hop <= MAX_BETWEEN_HOPS + 1 && frontier.length > 0; hop++) {
      const next: Entry[] = [];
      for (const cur of frontier) {
        for (const r of cur.relations) {
          if (r.type !== 'SEQUEL' || seen.has(r.id)) continue;
          if (TV_FORMATS.has(r.format ?? '')) {
            // the last member's own TV sequel is on its chain, not after it
            if (cur !== last) tv.add(r.id);
            continue;
          }
          if (hop > MAX_BETWEEN_HOPS) continue;
          seen.add(r.id);
          const en = get(r.id);
          if (!en) mine.missing.add(r.id);
          else if (isAnilistTv(en)) tv.add(r.id);
          else {
            mine.held.add(r.id);
            next.push(en);
          }
        }
      }
      frontier = next;
    }
    for (const id of mine.held) held.add(id);
    if (tv.size > 1) continue;
    for (const id of mine.missing) missing.add(id);
    for (const id of tv) (get(id) ? held : missing).add(id);
  }
  return { held, missing };
}
/** The display title holding a member; the one that keeps the series id for any other id. */
const partHolding = <T extends Pick<DisplayTitle, 'series'>>(parts: readonly T[], memberId: string): T =>
  parts.find((p) => p.series.members.some((m) => m.id === memberId)) ?? parts[0]!;
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isNullableNumber = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A stored encode entry with the fields the encodes catalogue reads, all of the right shape. */
function isStoredEntry(id: string, en: unknown): en is Entry {
  if (!/^(?:anilist|tmdb-tv|tmdb-movie):\d+$/.test(id) || !isRecord(en) || en.id !== id || !isNullableString(en.format) || !isNullableNumber(en.year)) return false;
  if (en.startDate !== undefined && !isNullableNumber(en.startDate)) return false;
  const names = en.names;
  if (!isRecord(names) || !isNullableString(names.english) || !isNullableString(names.romaji) || !isNullableString(names.native)) return false;
  if (en.poster !== null && !(isRecord(en.poster) && typeof en.poster.small === 'string' && typeof en.poster.large === 'string')) return false;
  return Array.isArray(en.relations) && en.relations.every((r) =>
    isRecord(r) && typeof r.type === 'string' && typeof r.id === 'string' && isNullableString(r.format) && isNullableNumber(r.startDate));
}
/**
 * A turn of the event loop. A run whose lookups all come from the cache (a re-match after the rules changed) never
 * waits on the network, so without these it would hold the server from answering anyone until it ended.
 */
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Posters of lookup results kept for `GET art/<id>`, at most, so the art route can serve results the catalogue doesn't hold; the least recently used go first; the same cap holds the encodes catalogue's posters. */
const MAX_LOOKUP_ART = 500;
/** A run saves and publishes its progress after this many groups, or this long, whichever comes first, so a restart resumes where it stopped and the library fills in while a first run goes. */
const CHECKPOINT_GROUPS = 25;
const CHECKPOINT_MS = 3 * 60_000;

/** What the title service is doing and holds, for the owner's admin screen. */
export interface TitleStatus {
  /** A matching run is going. */
  readonly running: boolean;
  /** Groups (sibling folders matched together) the current or last run has matched, and how many it set out to match. */
  readonly groupsDone: number;
  readonly groupsTotal: number;
  /** Discs filed under a title, and entries in Unsorted. */
  readonly filed: number;
  readonly unsorted: number;
  /** Discs filed as Music. */
  readonly music: number;
  /** When the last completed run ended, in milliseconds since the epoch, or null before the first. */
  readonly lastRunAt: number | null;
  /** Whether a TMDB key is configured. */
  readonly tmdb: boolean;
  /** Who may open the title library now: the owner's setting, else the config's. */
  readonly gate: 'owners' | 'everyone';
}

/** What a `TitleService` is built from. The sources, the clock and the timer are injected so tests run with no network and no waiting. */
export interface TitleServiceOptions {
  /** The library's evidence of each present disc (see `evidence.ts`). */
  readonly library: Pick<Library, 'evidence'>;
  /** The owner's choices, own titles and gate. */
  readonly owner: OwnerStore;
  /** Where `metadata.json` and `encode-entries.json` live; created when missing. */
  readonly dataDir: string;
  /** AniList, paced. */
  readonly anilist: MetadataSource;
  /** TMDB, paced; null without `TMDB_API_KEY`. */
  readonly tmdb: MetadataSource | null;
  /** The bundled TheDiscDB index, by content fingerprint. */
  readonly discdb: { lookup(fp: string): DiscDbHit | null };
  /** The poster cache the service shares with the art route. */
  readonly art: ArtCache;
  /** Music lookups by catalogue number; null for none. */
  readonly musicbrainz: MusicSource | null;
  /** Asked when MusicBrainz misses or has no cover (only its cover is used then); null without a token. */
  readonly discogs: MusicSource | null;
  /** The image in a release folder (absolute path), with its size and modification time, or null. */
  readonly folderCover: (releaseDir: string) => Promise<FolderCover | null>;
  /** A music release folder's absolute path: the disc's location less its folders below the release group. */
  readonly locateRelease: (discId: string, group: string) => string | null;
  /** Roots in the Downloads group (see `downloadRootNames`). */
  readonly downloadRoots?: ReadonlySet<string>;
  /** `TITLE_LIBRARY`, used while the owner hasn't set the gate. Default 'owners'. */
  readonly titleLibrary?: 'owners' | 'everyone';
  /** The clock, milliseconds since the epoch. Default `Date.now`. */
  readonly now?: () => number;
  /** Schedules `fn` once after `ms` and returns the function that cancels it. Default: an unref'd `setTimeout`. */
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  /** The mapping list's AniList-to-TMDB season index as it is now, asked at each build; null while there is none. */
  readonly tmdbSeasons: () => TmdbSeasonIndex | null;
}

interface Dated<T> {
  readonly at: number;
  readonly value: T;
}

/** What `<dataDir>/metadata.json` holds. */
interface MetadataFile {
  readonly version: 2;
  readonly matches: readonly DiscMatch[];
  readonly entries: Record<string, Dated<Entry>>;
  /**
   * The matcher's cache: search results and entries looked up by id, with when they were fetched, as entry ids over
   * `pool`, so an entry several searches found is kept once.
   */
  readonly cache: Record<string, Dated<string[]>>;
  /** Every entry the cache names, once; an entry looked up by id wins over a search's copy, which may lack seasons. */
  readonly pool: Record<string, Entry>;
  /** Each present disc's evidence key and group. */
  readonly discs: Record<string, { readonly key: string; readonly group: string }>;
  /** Each disc id's first-seen time. */
  readonly firstSeen: Record<string, number>;
  /**
   * Each content fingerprint's first-seen time, so a disc moved to another folder (a new disc id) keeps its time.
   * Optional: a file from before it is filled from `firstSeen` at the next run.
   */
  readonly fingerprintSeen?: Record<string, number>;
  readonly lastRunAt: number | null;
  readonly lastRetryAt: number | null;
  readonly lastRefreshAt: number | null;
  /**
   * The `MATCH_RULES_VERSION` the matches were made under; missing in files from before it, which then re-match too.
   * Optional, so such a file still loads.
   */
  readonly rulesVersion?: number;
  /** Music lookups by catalogue number (null: a miss), with when they were made. Optional: older files lack it. */
  readonly music?: Record<string, Dated<MusicRelease | null>>;
  /** Each music release group's folder cover, with the key of its discs' evidence it was found for. Optional too. */
  readonly folderCovers?: Record<string, MusicCoverRecord>;
}

interface MusicCoverRecord {
  readonly key: string;
  readonly cover: FolderCover | null;
}

/**
 * A disc's evidence key: a hash of what matching reads. The dynamic range and the languages are left out, so a disc
 * scanned before they were recorded keeps its key and is not matched again.
 */
export function evidenceKey(e: DiscEvidence): string {
  const { dynamicRange: _, languages: __, ...matched } = e;
  return createHash('sha256').update(JSON.stringify(matched)).digest('hex').slice(0, 32);
}
const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const lastSegment = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
/** A box folder's box family, the folder its box folders share, or null when the group isn't a box folder. */
const boxFamily = (group: string): string | null => (parseName(lastSegment(group)).box !== null ? parentOf(group) : null);
const sourceOf = (id: string): 'anilist' | 'tmdb' | null => (id.startsWith('anilist:') ? 'anilist' : id.startsWith('tmdb-') ? 'tmdb' : null);

function defaultTimer(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
}

/**
 * A music release folder's absolute path from its disc's (`discAbs`, the disc folder or ISO file): the disc's folder
 * names below the release group (`segments` start below the root) are taken off. Null when the group isn't above it.
 */
export function releaseFolderOf(discAbs: string, segments: readonly string[], group: string): string | null {
  const names = group.split('/');
  if (names.length > segments.length || names.some((n, i) => n !== segments[i])) return null;
  let dir = discAbs;
  for (let i = names.length; i < segments.length; i++) dir = dirname(dir);
  return dir;
}

/** The names of the roots whose group is "Downloads": their copies are listed after the others. */
export function downloadRootNames(roots: readonly LibraryRoot[]): Set<string> {
  return new Set(roots.filter((r) => r.group === 'Downloads').map((r) => r.name));
}

/** The TheDiscDB index at `file`, or an index with no entries when the file is missing or unreadable, so the server still starts and matches without it; logged once. */
export function loadDiscDbOrNone(file: string, log: (message: string) => void = console.log): { lookup(fp: string): DiscDbHit | null } {
  try {
    return loadDiscDb(file);
  } catch (err) {
    log(`TheDiscDB index ${file} not loaded (${err instanceof Error ? err.message : String(err)}): matching without TheDiscDB`);
    return { lookup: () => null };
  }
}

/**
 * Test-only sources (`METADATA_FIXTURE`): recorded search results keyed by query stand in for AniList and
 * TMDB. A query matches under `normalizeTitle`; each source answers its own entries, and entries by id from all of them.
 */
export function fixtureSources(recorded: Readonly<Record<string, readonly Entry[]>>): { anilist: MetadataSource; tmdb: MetadataSource } {
  const byQuery = new Map(Object.entries(recorded).map(([q, es]) => [normalizeTitle(q), es]));
  const byId = new Map(Object.values(recorded).flat().map((en) => [en.id, en]));
  const source = (name: 'anilist' | 'tmdb'): MetadataSource => ({
    search: async (query) => (byQuery.get(normalizeTitle(query)) ?? []).filter((en) => en.source === name),
    entry: async (id) => (sourceOf(id) === name ? (byId.get(id) ?? null) : null),
  });
  return { anilist: source('anilist'), tmdb: source('tmdb') };
}

/**
 * Matches the library's discs to titles and builds the catalogue the title routes serve. One instance per server. A
 * matching run (`runNow`) never fails for an unreachable source: an unmatched disc goes to Unsorted with the reason
 * `source-unreachable` (unless it was filed before, when it stays filed), and the next run tries again; the owner's `lookup` and `anilistPlace` instead throw
 * `SourceUnavailable`, so the owner is told.
 */
export class TitleService {
  private readonly file: string;
  private readonly now: () => number;
  readonly art: ArtCache;
  private matches = new Map<string, DiscMatch>();
  private entries = new Map<string, Dated<Entry>>();
  private cache = new Map<string, Dated<Entry[]>>();
  private discs = new Map<string, { key: string; group: string }>();
  private readonly firstSeen = new Map<string, number>();
  private readonly fingerprintSeen = new Map<string, number>();
  /** What the last build read, without a viewer's pick, for the builds `titleDetail` makes with one. */
  private input: CatalogueInput | null = null;
  /** Title details built with one viewer's edition pick, by `<title id>\n<key>`, oldest first; emptied at each rebuild. */
  private readonly pickBuilds = new Map<string, TitleDetail | null>();
  private lastRunAt: number | null = null;
  private lastRetryAt: number | null = null;
  private lastRefreshAt: number | null = null;
  /** Music lookups by catalogue number. */
  private music = new Map<string, Dated<MusicRelease | null>>();
  /** Folder covers by music release group. */
  private folderCovers = new Map<string, MusicCoverRecord>();
  /** The matching rules the matches were made under (null: unknown, from a file before the field). */
  private rulesVersion: number | null = null;
  private built!: Catalogue;
  /** The split links the last build used; see `splitLinksNow`. */
  private split: ReadonlySet<string> = new Set();
  /** The join links the last build used; see `joinLinksNow`. */
  private joins: ReadonlySet<string> = new Set();
  /** The later ends of join links that stay apart (`separateShows`), decided with `joins`. */
  private separate: ReadonlySet<string> = new Set();
  private running: Promise<void> | null = null;
  private again = false;
  private groupsDone = 0;
  private groupsTotal = 0;
  private cancelTimer: () => void = () => {};
  /** Lookup results' poster URLs by art id, least recently used first. */
  private readonly lookupArt = new Map<string, { small: string; large: string }>();
  /** Posters of the encodes catalogue's shows, by art id. */
  private readonly encodeArt = new Map<string, { small: string; large: string }>();
  /** AniList and TMDB entries loaded for the encodes catalogue, by entry id (`anilist:1`, `tmdb-tv:2`), kept in memory. */
  private readonly encodeEntries = new Map<string, Entry>();
  /** Ids to fetch for the encodes, each with its place in the walk that wanted it (1 for a start id). */
  private readonly encodeWanted = new Map<string, number>();
  private readonly encodeFailedAt = new Map<string, number>();
  private encodeFetching: Promise<void> | null = null;
  /** Set by `close`: no background fetch starts or goes on after it. */
  private closed = false;
  private encodeEntriesDirty = false;
  private readonly encodeFile: string;
  /** A hash of what metadata.json holds, besides `lastRunAt`, so a run that changed nothing doesn't rewrite the file. */
  private savedHash: string | null = null;

  constructor(private readonly opts: TitleServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.art = opts.art;
    mkdirSync(opts.dataDir, { recursive: true });
    this.file = join(opts.dataDir, 'metadata.json');
    this.encodeFile = join(opts.dataDir, 'encode-entries.json');
    this.loadEncodeEntries();
    this.load();
    this.rebuild();
    this.arm();
  }

  /** The last built catalogue; served while a run is going. */
  catalogue(): Catalogue {
    return this.built;
  }

  /**
   * The id a choice stores for title id `titleId`: a spin-off's display id (`anilist:<n>~split`) as the raw series id
   * it was split from (the catalogue's `seriesId`, else the series of its root member among the filed entries, else
   * that member's id, which names the same series), any other id as it is. A stored choice never names a display id.
   */
  rawTitleId(titleId: string): string {
    if (!titleId.endsWith(SPLIT_SUFFIX)) return titleId;
    const root = titleId.slice(0, -SPLIT_SUFFIX.length);
    return this.built.detail(titleId)?.seriesId ?? anilistSeries(this.filedEntries()).get(root)?.id ?? root;
  }

  /** The matcher's answer for disc `discId` as the last run left it, or undefined when it has none yet. */
  matchOf(discId: string): DiscMatch | undefined {
    return this.matches.get(discId);
  }

  /** The service's progress and counts, from the last built catalogue. */
  status(): TitleStatus {
    let filed = 0;
    let music = 0;
    for (const t of this.built.titles) {
      if (t.kind === 'music') music += t.discs;
      else filed += t.discs;
    }
    return {
      running: this.running !== null, groupsDone: this.groupsDone, groupsTotal: this.groupsTotal, filed, unsorted: this.built.unsorted.length, music,
      lastRunAt: this.lastRunAt, tmdb: this.opts.tmdb !== null, gate: this.gate(),
    };
  }

  /** The owner's setting, else the config's. */
  gate(): 'owners' | 'everyone' {
    return this.opts.owner.gate() ?? this.opts.titleLibrary ?? 'owners';
  }

  /**
   * Matches new and changed discs (and their groups), plus Unsorted when the weekly retry is due, then rebuilds and
   * saves. A call during a run returns that run, which goes round once more so it sees the latest scan.
   */
  runNow(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          try {
            await this.run();
          } catch (err) {
            console.error('title matching failed', err);
          }
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /**
   * The owner's search when filing a disc differently: AniList or TMDB through their paced sources, ahead of background
   * matching, or the own titles by name. An AniList hit comes back as the library title that holds its entry (a split-off part's own, or the joined title), under the hit's `anilist:<n>` id; an own title or a TMDB title the catalogue lists as listed. Other results' posters are
   * registered for `lookupArtUrls`, so the art route can serve them. No TMDB key: no results. A source that is down throws `SourceUnavailable`; aborting
   * `signal` rejects with its reason.
   */
  async lookup(query: string, source: 'anilist' | 'tmdb' | 'own', signal?: AbortSignal): Promise<TitleSummary[]> {
    const listed = new Map(this.built.titles.map((t) => [t.id, t]));
    if (source === 'own') {
      const q = normalizeTitle(query);
      if (q === '') return [];
      return this.opts.owner.snapshot().ownTitles
        .filter((t) => normalizeTitle(t.name).includes(q))
        .map((t) => listed.get(t.id) ?? {
          id: t.id, kind: t.kind, names: { english: null, romaji: null, native: null, synonyms: [], display: t.name }, poster: null, year: null,
          seasons: t.kind === 'series' ? (t.seasons ?? 0) : 0, discs: 0, addedAt: 0, own: true,
        });
    }
    const src = source === 'anilist' ? this.opts.anilist : this.opts.tmdb;
    if (!src) return [];
    const found = await src.search(query, { urgent: true, signal });
    return found.map((en) => {
      // the library title that shows the entry stands in for it, with the hit's own id (clients take the AniList id from
      // it; a split-off part's `~split` id is the library's, not AniList's)
      const shown = source === 'anilist' ? this.titleHoldingEntry(en.id) : null;
      const known = shown === null ? undefined : listed.get(shown);
      if (known) return { ...known, id: en.id };
      // a film or other non-TV entry is a title of its own (no series holds it), and a TMDB hit is the title with its id
      const same = source === 'anilist' && en.kind === 'series' ? undefined : listed.get(en.id);
      if (same) return same;
      return {
        id: en.id, kind: en.kind, names: { ...en.names, display: null }, poster: en.poster === null ? null : this.registerArt(en.poster),
        year: en.year, seasons: en.seasons.length, discs: 0, addedAt: 0, own: false,
      };
    });
  }

  /**
   * The id of the library's display title that holds AniList entry `entryId`: its series' display titles over the entries
   * held (split by `splitLinksNow`, named over the filed entries as the catalogue names them), then the joined title
   * (`aliasOf`). Null for an entry no held series holds. Uses only what is held: no network access.
   */
  private titleHoldingEntry(entryId: string): string | null {
    const raw = anilistSeries(this.heldAnilistEntries()).get(entryId);
    if (!raw) return null;
    const names = this.filedEntries();
    for (const m of raw.members) if (!names.has(m.id)) names.set(m.id, m);
    const part = partHolding(displayTitles(raw, this.split, names), entryId);
    // only the member the display title is (its first), and not a title joined into another: any other keeps its own name
    if (part.series.members[0]!.id !== entryId || this.built.aliasOf(part.id) !== null) return null;
    return part.id;
  }

  /**
   * Where an owner's choice files a disc under AniList entry `anilistId` (`GET admin/anilist-place`), whether or not a
   * disc of it is filed: a TV entry is its series, by the id the catalogue keys the series by, and its place in the chain
   * (the same numbering the catalogue gives it, falling back to the matcher's season as the catalogue does), with the
   * season and part the library shows for it; any other entry is a title of its own with no season and no label. The
   * chain comes from `chainSeries`. `not-found` when AniList doesn't know the entry; `no-season` when its chain gives it
   * no season number (a prequel AniList didn't give, or a branch) and no match filed it with one, or another member of
   * the series has the same number. `titleId` and `season` stay the raw series and place, which a choice stores; the
   * label and `displayTitleId` are the display title's, where a spin-off split from the series shows the entry (split by
   * `walkedParts`), or the joined title's when that display title is joined to another series across a film or special
   * (`joinedOver`): the title a disc filed there shows under once it is filed. A source that is down throws
   * `SourceUnavailable`.
   */
  async anilistPlace(anilistId: number, signal?: AbortSignal): Promise<AnilistPlace | 'not-found' | 'no-season'> {
    const walked = await this.chainSeries(anilistId, signal);
    if (walked === 'not-found') return 'not-found';
    const { start, series, entries, filed } = walked;
    if (series === null) return { titleId: start.id, season: null, name: entryName(start) ?? start.names.native ?? start.id, label: null, displayTitleId: null };
    // the catalogue's numbering: the chain's count, else the matcher's season, so the season a choice names is the one the catalogue shows
    const matcherSeason = this.matcherSeasons();
    const seasonOf = (id: string): number | null => series.number.get(id) ?? matcherSeason.get(id) ?? null;
    const season = seasonOf(start.id);
    if (season === null) return 'no-season';
    // a choice names the season by number, which files into the first member with it: another with the same number
    // (a fork in the chain) would take the disc
    if (series.members.some((m) => m.id !== start.id && seasonOf(m.id) === season)) return 'no-season';
    // the label and title the library shows: within the display title holding the entry, split as the entries walked say
    const part = partHolding(this.walkedParts(series, entries, filed), start.id);
    const shown = this.joinedOver(entries, filed).get(part.id) ?? part;
    const label = this.seasonLabelsOf(shown.series, this.walkShift(entries)).get(start.id) ?? { season: shown.series.number.get(start.id) ?? season, part: null };
    return { titleId: series.id, season, name: entryName(start) ?? `Season ${season}`, label, displayTitleId: shown.id };
  }

  /**
   * Every member of AniList entry `anilistId`'s chain (`GET admin/anilist-seasons`), in place order, with the season
   * and part the library shows for each, whether or not a disc of it is filed, for the owner's season picker. The chain
   * comes from `chainSeries`, so a choice made from the answer files the disc at once. `not-found` when AniList doesn't
   * know the entry; `no-season` for an entry that isn't TV, or a chain that can't be numbered whole (a fork, a prequel
   * AniList didn't give). Each member keeps its raw place, with the label and the name of the display title that shows
   * it (split by `walkedParts`), or of the joined title that display title is part of (`joinedOver`). A source that is
   * down throws `SourceUnavailable`.
   */
  async anilistSeasons(anilistId: number, signal?: AbortSignal): Promise<AnilistSeasons | 'not-found' | 'no-season'> {
    const walked = await this.chainSeries(anilistId, signal);
    if (walked === 'not-found') return 'not-found';
    const { series, entries, filed } = walked;
    if (series === null || !completeChain(series)) return 'no-season';
    const joined = this.joinedOver(entries, filed);
    const parts = this.walkedParts(series, entries, filed).map((p) => joined.get(p.id) ?? p);
    const shift = this.walkShift(entries);
    const labels = new Map(parts.map((p) => [p.id, this.seasonLabelsOf(p.series, shift)]));
    const seasons = series.members
      .map((m) => ({ m, place: series.number.get(m.id)! }))
      .sort((a, b) => a.place - b.place)
      .map(({ m, place }) => {
        const part = partHolding(parts, m.id);
        return {
          place, label: labels.get(part.id)!.get(m.id) ?? { season: part.series.number.get(m.id) ?? place, part: null }, name: entryName(m) ?? `Season ${place}`,
          entryId: m.id, titleName: this.displayTitleName(part),
        };
      });
    return { titleId: series.id, seasons };
  }

  /**
   * The season links of every AniList series with a filed disc (`GET admin/season-links`): `conflicts` are the links the
   * owner hasn't decided whose signals disagree (the mapping puts the two on one TMDB season but the entry's names carry
   * no part marker, or they carry one but the mapping says otherwise or nothing), `decided` every link the owner has set.
   * A series the library labels by place (an incomplete chain, or one holding a plain `#s<n>` season) is left out,
   * since its links do nothing. Series are taken by display title (`splitLinksNow`), so `titleId` may be a spin-off's
   * `<member id>~split`. Labels are the catalogue's, by the same rules. Uses only what is held: no network access.
   */
  seasonLinks(): SeasonLinks {
    const mapping = this.opts.tmdbSeasons();
    const set = this.opts.owner.snapshot().seasonLinks;
    const filed = new Map(this.built.titles.filter((t) => t.kind === 'series' && t.discs > 0).map((t) => [t.id, t]));
    const matcherSeason = this.matcherSeasons();
    const conflicts: SeasonLinkItem[] = [];
    const decided: SeasonLinkItem[] = [];
    const seen = new Set<string>();
    const entries = this.filedEntries();
    // by display title, as the catalogue labels them: a split link joins nothing, so it is never a season link
    const shown = [...anilistSeries(entries).values()].flatMap((raw) => {
      if (seen.has(raw.id)) return [];
      seen.add(raw.id);
      return displayTitles(raw, this.split, entries).map((p) => p.series);
    });
    // a title the series leads by join links shifts only when every part joined after it may, as the catalogue decides
    const held = this.heldAnilistEntries();
    const heldSeries = anilistSeries(held);
    const groupShifts = (series: Series, seen: Set<string>): boolean => {
      if (!shiftable(series, this.split, this.separate)) return false;
      for (const key of this.joins) {
        const at = key.indexOf('~>');
        const later = key.slice(at + 2);
        if (!series.members.some((m) => m.id === key.slice(0, at)) || seen.has(later)) continue;
        seen.add(later);
        const raw = heldSeries.get(later);
        if (raw && !groupShifts(partHolding(displayTitles(raw, this.split, held), later).series, seen)) return false;
      }
      return true;
    };
    for (const series of shown) {
      const title = filed.get(series.id);
      if (!title) continue;
      const plain = this.plainSeries(series.id);
      if (!labelledChain(series, plain)) continue;
      // the later end of a join is numbered on in its joined title, never shifted on its own
      const laterEnd = [...this.joins].some((key) => key.endsWith(`~>${series.id}`));
      const labels = seasonLabels(series, mapping, set, plain, !laterEnd && groupShifts(series, new Set()));
      const byId = new Map(series.members.map((m) => [m.id, m]));
      const side = (id: string): SeasonLinkItem['entry'] | null => {
        const en = byId.get(id)!;
        const place = series.number.get(id) ?? matcherSeason.get(id);
        const label = labels.get(id) ?? (place === undefined ? undefined : { season: place, part: null });
        return label === undefined ? null : { id, name: entryName(en) ?? en.names.native ?? id, label };
      };
      for (const link of seriesLinks(series, mapping)) {
        const prequel = side(link.prequelId);
        const entry = side(link.entryId);
        if (prequel === null || entry === null) continue;
        const owner = set.get(link.entryId) ?? null;
        const item: SeasonLinkItem = {
          titleId: series.id, titleName: title.names.display ?? title.names.english ?? title.names.romaji ?? title.names.native ?? series.id,
          prequel, entry, tmdb: { prequel: mapping?.get(link.prequelId) ?? null, entry: mapping?.get(link.entryId) ?? null },
          mapping: link.mapping, marker: link.marker, owner,
        };
        if (owner !== null) decided.push(item);
        // signals disagree; this includes a marker with `unknown` mapping (no rows to confirm it)
        else if ((link.mapping === 'same') !== (link.marker !== null)) conflicts.push(item);
      }
    }
    return { conflicts, decided };
  }

  /**
   * AniList entry `anilistId` and, for a TV entry, its series as the catalogue will build it: over the filed entries
   * with its TV PREQUEL/SEQUEL chain among them (at most 30, as a run walks it). The entries come from what is held,
   * else from AniList, urgent and abortable like the owner's lookups; the ones used are kept with the filed entries
   * (`keepUsed`), so a choice made from the answer files the disc there at once. `series` is null for an entry that
   * isn't TV. A source that is down throws `SourceUnavailable`.
   */
  private async chainSeries(anilistId: number, signal?: AbortSignal): Promise<{ start: Entry; series: Series | null; entries: ReadonlyMap<string, Entry>; filed: ReadonlyMap<string, Entry> } | 'not-found'> {
    const src = this.opts.anilist;
    const now = this.now();
    const fetched = new Map<string, Entry>();
    const get = async (id: string): Promise<Entry | null> => {
      const known = this.knownEntry(id) ?? fetched.get(id);
      if (known) return known;
      const en = await src.entry(id, { urgent: true, signal });
      if (en) fetched.set(id, en);
      return en;
    };
    const start = await get(`anilist:${anilistId}`);
    if (!start) return 'not-found';
    if (!isAnilistTv(start)) {
      this.keepUsed([start], fetched, now);
      return { start, series: null, entries: new Map([[start.id, start]]), filed: new Map([[start.id, start]]) };
    }
    const chain = new Map<string, Entry>();
    const queue = [start.id];
    while (queue.length > 0 && chain.size < MAX_CHAIN_ENTRIES) {
      const id = queue.shift()!;
      if (chain.has(id)) continue;
      const en = await get(id);
      if (!en) continue;
      chain.set(id, en);
      for (const r of en.relations) {
        if ((r.type === 'PREQUEL' || r.type === 'SEQUEL') && TV_FORMATS.has(r.format ?? '') && !chain.has(r.id)) queue.push(r.id);
      }
    }
    // the films and specials before the chain's first season, so a join across them is seen before any disc is filed
    const between = await this.betweenOf([...chain.values()], get);
    this.keepUsed([...chain.values()], fetched, now);
    this.holdBetween(between);
    // every entry held, as the build decides its split over them; the disc catalogue names its display titles over the
    // filed ones alone, so the walk keeps those apart
    const entries = this.heldAnilistEntries();
    const filed = this.filedEntries();
    for (const [id, en] of chain) {
      if (!entries.has(id)) entries.set(id, en);
      if (!filed.has(id)) filed.set(id, en);
    }
    return { start, series: anilistSeries(entries).get(start.id)!, entries, filed };
  }

  /**
   * A walked chain's display titles: its links split where the last build split them (`splitLinksNow`), so the answer
   * agrees with the library, and where the signals over the entries walked (with the filed ones) and the owner's
   * settings split them, for links the build had no entries for. A link whose signal needs an entry that wasn't walked
   * is unknown there, so the walk alone keeps it joined. `entries` (everything held, with the walk) decide the split;
   * `filed` (the filed entries, with the walk) name the display titles, as the disc catalogue does.
   */
  private walkedParts(series: Series, entries: ReadonlyMap<string, Entry>, filed: ReadonlyMap<string, Entry>): readonly DisplayTitle[] {
    const walked = splitLinks(linkSignals(series, entries, this.opts.tmdbSeasons()), this.opts.owner.snapshot().seriesLinks);
    return displayTitles(series, new Set([...this.split, ...walked]), filed);
  }

  /**
   * The non-TV entries within `MAX_BETWEEN_HOPS` PREQUEL hops of the raw series roots among `chain`, through `get`
   * (held, else fetched). Only the non-TV ones are given; the walk ends at a TV entry or an entry no source has.
   */
  private async betweenOf(chain: readonly Entry[], get: (id: string) => Promise<Entry | null>): Promise<Entry[]> {
    const out: Entry[] = [];
    for (const root of chain) {
      if (root.relations.some((r) => r.type === 'PREQUEL' && TV_FORMATS.has(r.format ?? ''))) continue;
      const seen = new Set<string>([root.id]);
      let frontier: Entry[] = [root];
      for (let hop = 1; hop <= MAX_BETWEEN_HOPS && frontier.length > 0; hop++) {
        const next: Entry[] = [];
        for (const cur of frontier) {
          for (const r of cur.relations) {
            if (r.type !== 'PREQUEL' || TV_FORMATS.has(r.format ?? '') || seen.has(r.id)) continue;
            seen.add(r.id);
            const en = await get(r.id);
            if (en && !isAnilistTv(en)) {
              out.push(en);
              next.push(en);
            }
          }
        }
        frontier = next;
      }
    }
    return out;
  }

  /** Holds in-between entries with the encodes' entries (none the filed entries have); decides the links again if any is new. */
  private holdBetween(between: readonly Entry[]): void {
    let added = false;
    for (const en of between) {
      if (this.entries.has(en.id) || this.encodeEntries.has(en.id)) continue;
      this.encodeEntries.set(en.id, en);
      this.encodeEntriesDirty = true;
      added = true;
    }
    if (!added) return;
    if (!this.encodeFetching) this.saveEncodeEntries();
    this.refreshSplit();
  }

  /**
   * The joined titles over a walk's entries, by the display id of each display title in one: the join links over
   * `entries` (every entry held, with the walk) and the owner's settings, after the splits there, with the display
   * titles named by `walkedParts`, as the library joins them.
   */
  private joinedOver(entries: ReadonlyMap<string, Entry>, filed: ReadonlyMap<string, Entry>): ReadonlyMap<string, JoinedTitle> {
    const snap = this.opts.owner.snapshot();
    const split = this.walkSplit(entries);
    const seriesOf = anilistSeries(entries);
    const joins = joinedLinks(joinLinks(seriesOf, entries, this.opts.tmdbSeasons(), split), snap.seriesJoins);
    const parts = new Map<string, readonly DisplayTitle[]>();
    const partsOf = (raw: Series): readonly DisplayTitle[] => {
      let found = parts.get(raw.id);
      if (!found) parts.set(raw.id, (found = this.walkedParts(raw, entries, filed)));
      return found;
    };
    return joinDisplayTitles(seriesOf, partsOf, joins, entries, manualJoins(snap.seriesJoins));
  }

  /**
   * The links split over a walk's entries: the last build's (`splitLinksNow`) and those the signals over `entries` and
   * the owner's settings split, which `walkedParts` and `joinedOver` split by.
   */
  private walkSplit(entries: ReadonlyMap<string, Entry>): ReadonlySet<string> {
    return new Set([...this.split, ...splitLinks(this.signalsOf(entries), this.opts.owner.snapshot().seriesLinks)]);
  }

  /** What a walk's labels shift by: its split links (`walkSplit`) and the later ends of its links that stay apart. */
  private walkShift(entries: ReadonlyMap<string, Entry>): LabelShift {
    const split = this.walkSplit(entries);
    const owner = this.opts.owner.snapshot().seriesJoins;
    const signals = joinLinks(anilistSeries(entries), entries, this.opts.tmdbSeasons(), split);
    return { split, separate: new Set([...this.separate, ...separateShows(signals, joinedLinks(signals, owner), owner)]) };
  }

  /** A display title's name: the catalogue's (with the owner's display name) when it lists it, else its first member's. */
  private displayTitleName(part: Pick<DisplayTitle, 'id' | 'series'>): string {
    const names = this.built.detail(part.id)?.title.names;
    const head = part.series.members[0]!;
    return names?.display ?? names?.english ?? names?.romaji ?? names?.native ?? entryName(head) ?? head.names.native ?? part.id;
  }

  /** The filed entries, by id: what the catalogue is built from. */
  private filedEntries(): Map<string, Entry> {
    return new Map([...this.entries].map(([id, d]) => [id, d.value]));
  }

  /**
   * The links split now, as `linkKey`s: decided once per build, over every AniList entry held (the filed entries and
   * the encodes' chain entries) with the mapping list and the owner's series links, and handed to the disc catalogue,
   * the Encodes library and the admin routes, so a link is never split in one and joined in another. Decided again
   * when the encodes' entries change; a change rebuilds the catalogue.
   */
  splitLinksNow(): ReadonlySet<string> {
    return this.split;
  }

  /**
   * The join links joined now, as `joinKey`s: decided once per build, after the splits (`splitLinksNow`), over every
   * AniList entry held (the filed entries, the encodes' chain entries and the films and specials between seasons) with
   * the mapping list and the owner's series joins, and handed to the disc catalogue, the Encodes library and the admin
   * routes, so two series are never one show in one view and two in another. Decided again with the splits.
   */
  joinLinksNow(): ReadonlySet<string> {
    return this.joins;
  }

  /** The joins the owner made by hand, as `joinKey`s (among `joinLinksNow`). */
  manualJoinsNow(): ReadonlySet<string> {
    return manualJoins(this.opts.owner.snapshot().seriesJoins);
  }

  /**
   * The join links over every entry held after `split`, as `joinLinksNow` describes, and the later ends of the links
   * that stay apart (`separateShows`); every map is made fresh.
   */
  private decideJoinsAndSeparate(split: ReadonlySet<string>): { joins: ReadonlySet<string>; separate: ReadonlySet<string> } {
    const held = this.heldAnilistEntries();
    const owner = this.opts.owner.snapshot().seriesJoins;
    const signals = joinLinks(anilistSeries(held), held, this.opts.tmdbSeasons(), split);
    const joins = joinedLinks(signals, owner);
    return { joins, separate: separateShows(signals, joins, owner) };
  }

  /**
   * The held entries between seasons (`heldBetween`: the films and specials before a series root, and those after a
   * plain season's series with the season they reach), by AniList number, for the Encodes catalogue to see the joins
   * across them.
   */
  betweenEntriesHeld(): ReadonlyMap<number, Entry> {
    const held = this.heldAnilistEntries();
    const out = new Map<number, Entry>();
    for (const id of this.heldBetween(held)) out.set(Number(id.slice('anilist:'.length)), held.get(id)!);
    return out;
  }

  /**
   * The entries the disc catalogue is built from: the filed ones, with the held films and specials between seasons and
   * every held member of the series at either end of a joined link (`joinLinksNow`), so a series held only for the
   * Encodes library joins in the disc catalogue as everywhere else and the joined title is built.
   */
  private catalogueEntries(): Map<string, Entry> {
    const out = this.filedEntries();
    const held = this.heldAnilistEntries();
    for (const id of this.heldBetween(held)) if (!out.has(id)) out.set(id, held.get(id)!);
    for (const m of this.joinPartners(held, () => true)) if (!out.has(m.id)) out.set(m.id, m);
    return out;
  }

  /**
   * The held members of the AniList series at both ends of each joined link (`joinLinksNow`) one of whose ends `touches`
   * names a member of: what a catalogue built over some entries adds so it joins as every view does.
   */
  private joinPartners(held: ReadonlyMap<string, Entry>, touches: (id: string) => boolean): Entry[] {
    if (this.joins.size === 0) return [];
    const seriesOf = anilistSeries(held);
    const out = new Map<string, Entry>();
    for (const key of this.joins) {
      const ends = key.split('~>').map((end) => seriesOf.get(end)?.members ?? []);
      if (!ends.some((members) => members.some((m) => touches(m.id)))) continue;
      for (const members of ends) for (const m of members) out.set(m.id, m);
    }
    return [...out.values()];
  }

  /**
   * The held members of both series of each joined link (`joinLinksNow`) with a member in `entries` (by AniList number),
   * by AniList number: what the Encodes catalogue adds, as the disc catalogue adds them, so a show encoded on one side
   * of a join is the joined title there too.
   */
  joinPartnersHeld(entries: ReadonlyMap<number, Entry>): ReadonlyMap<number, Entry> {
    const out = new Map<number, Entry>();
    for (const m of this.joinPartners(this.heldAnilistEntries(), (id) => entries.has(Number(id.slice('anilist:'.length))))) {
      out.set(Number(m.id.slice('anilist:'.length)), m);
    }
    return out;
  }

  /**
   * The last TV member of each held AniList series the owner filed a disc under by a season number none of its members
   * has (a plain season), where `forwardEntries` starts.
   */
  private plainLasts(held: ReadonlyMap<string, Entry>): Entry[] {
    const seriesOf = anilistSeries(held);
    const out = new Map<string, Entry>();
    for (const c of this.opts.owner.snapshot().choices.values()) {
      if (c.kind !== 'title' || c.season === null) continue;
      const series = seriesOf.get(c.titleId);
      if (!series || out.has(series.id) || [...series.number.values()].includes(c.season)) continue;
      const last = series.members.at(-1);
      if (last) out.set(series.id, last);
    }
    return [...out.values()];
  }

  /** The held entries between seasons: before a series root (`betweenEntries`) and after a plain season's series (`forwardEntries`). */
  private heldBetween(held: ReadonlyMap<string, Entry>): Set<string> {
    const get = (n: string): Entry | undefined => held.get(n);
    return new Set([...betweenEntries(held.values(), get).held, ...forwardEntries(this.plainLasts(held), get).held]);
  }

  /** The entries between seasons named and not held, as `heldBetween` reads them. */
  private missingBetween(held: ReadonlyMap<string, Entry>): Set<string> {
    const get = (n: string): Entry | undefined => held.get(n);
    return new Set([...betweenEntries(held.values(), get).missing, ...forwardEntries(this.plainLasts(held), get).missing]);
  }

  /** Every AniList entry held, by id: the filed entries and the encodes' chain entries. */
  private heldAnilistEntries(): Map<string, Entry> {
    const out = this.filedEntries();
    for (const [id, en] of this.encodeEntries) if (en.source === 'anilist' && !out.has(id)) out.set(id, en);
    return out;
  }

  /** The signals of every link of every series over `entries`. */
  private signalsOf(entries: ReadonlyMap<string, Entry>): SplitSignals[] {
    const mapping = this.opts.tmdbSeasons();
    const seen = new Set<string>();
    const out: SplitSignals[] = [];
    for (const series of anilistSeries(entries).values()) {
      // a series of one member has no link
      if (seen.has(series.id) || series.members.length < 2) continue;
      seen.add(series.id);
      out.push(...linkSignals(series, entries, mapping));
    }
    return out;
  }

  /** The split links over every entry held, as `splitLinksNow` describes. */
  private decideSplit(): ReadonlySet<string> {
    const held = this.heldAnilistEntries();
    return splitLinks(this.signalsOf(held), this.opts.owner.snapshot().seriesLinks);
  }

  /**
   * Decides the split and join links again after the held entries changed, and rebuilds the catalogue when they moved.
   * A join needs the film or special between its seasons, so one arriving changes the joins and is listed then.
   */
  private refreshSplit(): void {
    const next = this.decideSplit();
    const { joins, separate } = this.decideJoinsAndSeparate(next);
    const differ = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size !== b.size || [...a].some((k) => !b.has(k));
    if (differ(next, this.split) || differ(joins, this.joins) || differ(separate, this.separate)) this.rebuild();
  }

  /**
   * The spin-off links of every AniList series with a filed disc (`GET admin/series-links`): `suggested` are the links
   * with a signal and no owner setting, `decided` every link the owner has set. Each end names the display title the
   * library shows it under, by the split `splitLinksNow` gives. Uses only what is held: no network access.
   */
  seriesLinks(): SeriesLinks {
    const filed = new Set(this.built.titles.filter((t) => t.kind === 'series' && t.discs > 0).map((t) => t.id));
    const set = this.opts.owner.snapshot().seriesLinks;
    const held = this.heldAnilistEntries();
    const filedEntries = this.filedEntries();
    const suggested: SeriesLinkItem[] = [];
    const decided: SeriesLinkItem[] = [];
    const seen = new Set<string>();
    // the series as the disc catalogue builds them, so their display titles have the catalogue's ids
    for (const series of anilistSeries(filedEntries).values()) {
      if (seen.has(series.id)) continue;
      seen.add(series.id);
      const parts = displayTitles(series, this.split, filedEntries);
      if (!parts.some((p) => filed.has(p.id))) continue;
      const end = (id: string): SeriesLinkItem['entry'] => {
        const en = held.get(id)!;
        const part = partHolding(parts, id);
        return { id, name: entryName(en) ?? en.names.native ?? id, titleId: part.id, titleName: this.displayTitleName(part) };
      };
      for (const signal of linkSignals(series, held, this.opts.tmdbSeasons())) {
        const key = linkKey(signal.prequelId, signal.entryId);
        const owner = set.get(key) ?? null;
        const { namesUnrelated, tmdbDifferent, reversedDates, gapYears } = signal;
        const item: SeriesLinkItem = {
          key, prequel: end(signal.prequelId), entry: end(signal.entryId), namesUnrelated, tmdbDifferent, reversedDates, gapYears,
          split: this.split.has(key), owner,
        };
        if (owner !== null) decided.push(item);
        else if (namesUnrelated === true || tmdbDifferent === true || reversedDates === true) suggested.push(item);
      }
    }
    return { suggested, decided };
  }

  /**
   * The join links of every AniList series with a filed disc (`GET admin/series-joins`): `suggested` are the links the
   * rule joins or would list (names related, nothing known against it) with no owner setting, `decided` every link the
   * owner has set. Each end names the title its own series shows as before any join. Links are found over every entry
   * held, after the splits `splitLinksNow` gives, so a link the spin-off rule splits is never listed. Uses only what is
   * held: no network access.
   */
  seriesJoins(): SeriesJoins {
    const set = this.opts.owner.snapshot().seriesJoins;
    const held = this.heldAnilistEntries();
    const filedEntries = this.filedEntries();
    const seriesOf = anilistSeries(held);
    const filed = new Set(this.built.titles.filter((t) => t.kind === 'series' && t.discs > 0).map((t) => t.id));
    const suggested: SeriesJoinItem[] = [];
    const decided: SeriesJoinItem[] = [];
    const end = (id: string): { item: SeriesJoinItem['earlier']; shownId: string } => {
      const en = held.get(id)!;
      const raw = seriesOf.get(id)!;
      // named over the filed entries as the disc catalogue names them, with the series' own members it lacks
      const names = new Map(filedEntries);
      for (const m of raw.members) if (!names.has(m.id)) names.set(m.id, m);
      const part = partHolding(displayTitles(raw, this.split, names), id);
      const joinedInto = this.built.aliasOf(part.id);
      const head = part.series.members[0]!;
      const titleName = joinedInto === null ? this.displayTitleName(part) : entryName(head) ?? head.names.native ?? part.id;
      return { item: { id, name: entryName(en) ?? en.names.native ?? id, titleName }, shownId: joinedInto ?? part.id };
    };
    for (const signal of joinLinks(seriesOf, held, this.opts.tmdbSeasons(), this.split)) {
      const key = joinKey(signal.earlierId, signal.laterId);
      const earlier = end(signal.earlierId);
      const later = end(signal.laterId);
      if (!filed.has(earlier.shownId) && !filed.has(later.shownId)) continue;
      const owner = set.get(key) ?? null;
      const { namesRelated, tmdbSame, datesInOrder } = signal;
      const item: SeriesJoinItem = {
        key, earlier: earlier.item, later: later.item, via: signal.via.map((id) => { const en = held.get(id)!; return entryName(en) ?? en.names.native ?? id; }),
        namesRelated, tmdbSame, datesInOrder, joined: this.joins.has(key), owner,
      };
      if (owner !== null) decided.push(item);
      else if (autoJoin(signal) || listedJoin(signal)) suggested.push(item);
    }
    // the joins made by hand, which no link names; one whose entries are no longer held is left out
    for (const key of manualJoins(set)) {
      if (decided.some((d) => d.key === key)) continue;
      const [earlierId, laterId] = key.split('~>') as [string, string];
      if (!held.has(earlierId) || !held.has(laterId) || !seriesOf.has(earlierId) || !seriesOf.has(laterId)) continue;
      decided.push({
        key, earlier: end(earlierId).item, later: end(laterId).item, via: [], namesRelated: null, tmdbSame: null, datesInOrder: null,
        joined: this.built.aliasOf(end(laterId).shownId) !== null || end(earlierId).shownId === end(laterId).shownId, owner: 'manual',
      });
    }
    return { suggested, decided };
  }

  /**
   * The key that joins the series title `secondId` after the series title `firstId` by hand: the raw series root of
   * the first title's last part (a title already joined ends with its last join, so the second follows all of it) and
   * the second's. Null when either is not an AniList series title of the library (a spin-off title's id is refused:
   * its raw series is its main title's), they are one raw series, or the second already follows another title in a join.
   */
  manualJoinKey(firstId: string, secondId: string): string | null {
    const first = this.built.detail(firstId);
    const second = this.built.detail(secondId);
    if (!first || !second || first.title.kind !== 'series' || second.title.kind !== 'series') return null;
    const ANILIST = /^anilist:[1-9]\d{0,9}$/;
    if (!ANILIST.test(firstId) || !ANILIST.test(secondId)) return null;
    if (!ANILIST.test(first.seriesId) || !ANILIST.test(second.seriesId) || first.seriesId === second.seriesId) return null;
    // the second title is itself a joined title's later part, or the two are already one title
    if (first.title.id === second.title.id || second.title.id !== secondId || [...this.joins].some((k) => k.endsWith(`~>${second.seriesId}`))) return null;
    const held = this.heldAnilistEntries();
    const seriesOf = anilistSeries(held);
    if (seriesOf.get(second.seriesId)?.id !== second.seriesId || !seriesOf.has(first.seriesId)) return null;
    // the first title's last part, as the catalogue orders the parts: each part's later ends by start date, depth first
    const startOf = (id: string): number => held.get(id)?.startDate ?? Number.MAX_SAFE_INTEGER;
    let last = first.seriesId;
    for (let hops = 0; hops < 64; hops++) {
      const later = [...this.joins].filter((k) => k.startsWith(`${last}~>`)).map((k) => k.slice(last.length + 2));
      if (later.length === 0) break;
      later.sort((x, y) => startOf(x) - startOf(y) || x.localeCompare(y, undefined, { numeric: true }));
      last = later[later.length - 1]!;
    }
    if (last === second.seriesId) return null;
    return joinKey(last, second.seriesId);
  }

  /**
   * The owner choices the catalogue re-reads (`GET admin/rereadings`): `automatic` the discs shown elsewhere than
   * filed, `suggested` the ones only suggested, each place with the title and label the library shows for it.
   */
  rereadings(): Rereadings {
    const catalogue = this.catalogue();
    const held = this.heldAnilistEntries();
    const folders = new Map(this.opts.library.evidence().map((e) => [e.discId, e.path]));
    // every season the library shows, by its raw series and place
    const shownAt = new Map<string, { titleId: string; titleName: string; label: RereadingPlace['label'] }>();
    for (const t of catalogue.titles) {
      if (t.kind !== 'series') continue;
      const d = catalogue.detail(t.id);
      if (!d) continue;
      const titleName = t.names.display ?? t.names.english ?? t.names.romaji ?? t.names.native ?? t.id;
      for (const x of d.seasons) {
        if (x.number === null || !x.id.endsWith('#season')) continue;
        const key = `${x.seriesId}#${x.number}`;
        if (!shownAt.has(key)) shownAt.set(key, { titleId: t.id, titleName, label: x.seasonNumber === null ? null : { season: x.seasonNumber, part: x.part } });
      }
    }
    const nameOf = (seriesId: string): string => {
      const en = held.get(seriesId);
      return en ? entryName(en) ?? en.names.native ?? seriesId : seriesId;
    };
    const place = (p: { readonly seriesId: string; readonly place: number }): RereadingPlace => {
      const at = shownAt.get(`${p.seriesId}#${p.place}`);
      if (at) return { seriesId: p.seriesId, place: p.place, ...at };
      // the title the raw series shows as, when the library built one; never a title it didn't build
      const d = catalogue.detail(catalogue.aliasOf(p.seriesId) ?? p.seriesId);
      const names = d?.title.names;
      return {
        seriesId: p.seriesId, place: p.place, titleId: d?.title.id ?? null,
        titleName: names?.display ?? names?.english ?? names?.romaji ?? names?.native ?? nameOf(p.seriesId), label: null,
      };
    };
    const { choices } = this.opts.owner.snapshot();
    // the disc number the owner gave, which "Move it" keeps
    const discOf = (discId: string): number | null => {
      const c = choices.get(discId);
      return c?.kind === 'title' ? c.disc : null;
    };
    const items = catalogue.rereadings.map((r): RereadingItem => ({
      discId: r.discId, folder: folders.get(r.discId) ?? r.discId, filed: place(r.filed), disc: discOf(r.discId), target: r.target === null ? null : place(r.target),
      reason: r.reason, reasonText: r.reasonText, automatic: r.automatic, suggestedSeason: r.suggestedSeason,
    }));
    return { automatic: items.filter((i) => i.automatic), suggested: items.filter((i) => !i.automatic) };
  }

  /** The season each filed match gives its entry, the first per entry, as the catalogue falls back to it. */
  private matcherSeasons(): Map<string, number> {
    const out = new Map<string, number>();
    for (const m of this.matches.values()) if (m.status === 'filed' && m.season !== null && !out.has(m.entryId)) out.set(m.entryId, m.season);
    return out;
  }

  /**
   * A display title's season labels by the catalogue's rules, with the mapping list and the owner's settings as they
   * are now, by member id: by place, with no parts, for a series whose chain is incomplete or that the catalogue holds
   * a plain `#s<n>` season of. `series` is a display title's series (`displayTitles` under `splitLinksNow`, its `id` the
   * display title's; the raw series itself when none of its links is split), so a spin-off is labelled from its own
   * places. The Encodes library and the admin routes label seasons through it. A title that `shiftable` allows under
   * `shift` (the links split now and the shows kept apart now, unless a walk found more) is numbered as the show
   * numbers it.
   */
  seasonLabelsOf(series: Series, shift: LabelShift = { split: this.split, separate: this.separate }): ReadonlyMap<string, SeasonLabel> {
    return seasonLabels(series, this.opts.tmdbSeasons(), this.opts.owner.snapshot().seasonLinks, this.plainSeries(series.id), shiftable(series, shift.split, shift.separate));
  }

  /** Whether the built catalogue holds a plain `#s<n>` season (from an owner's choice) in series `seriesId`. */
  private plainSeries(seriesId: string): boolean {
    return hasPlainSeasons((this.built.detail(seriesId)?.seasons ?? []).map((s) => s.id));
  }

  /**
   * Keeps the entries `anilistPlace` answered from (`used`, wherever they were held: fetched, the matcher's cache or the
   * encodes' entries) with the filed entries, which alone build the catalogue, so a choice made from the answer files
   * the disc there at once; and those it fetched (`fetched`) in the matcher's cache, so the next run needs no lookup.
   * A run already under way replaces the filed entries with its own copy when it ends; the choice's own run (`no-title`
   * then) loads them again.
   */
  private keepUsed(used: readonly Entry[], fetched: ReadonlyMap<string, Entry>, now: number): void {
    let changed = false;
    for (const en of used) {
      if (this.entries.has(en.id)) continue;
      this.entries.set(en.id, { at: now, value: en });
      changed = true;
    }
    for (const [id, en] of fetched) {
      this.cache.set(`anilist-entry:${id}`, { at: now, value: [en] });
      changed = true;
    }
    if (changed) this.save();
  }

  /** The source URLs of a lookup result's poster, by art id, or null; a hit counts as a use. */
  lookupArtUrls(artId: string): { small: string; large: string } | null {
    const urls = this.lookupArt.get(artId);
    if (!urls) return null;
    this.lookupArt.delete(artId);
    this.lookupArt.set(artId, urls);
    return urls;
  }

  /**
   * Registers a poster from a source's answer under its art id, dropping the least recently used beyond 500. An id the
   * catalogue holds for other URLs isn't taken over, and the result gets no poster.
   */
  private registerArt(poster: { readonly small: string; readonly large: string }): string | null {
    const id = artIdOf(poster);
    const held = this.built.art(id);
    if (held) return 'small' in held && held.small === poster.small && held.large === poster.large ? id : null;
    this.lookupArt.delete(id);
    this.lookupArt.set(id, { small: poster.small, large: poster.large });
    while (this.lookupArt.size > MAX_LOOKUP_ART) this.lookupArt.delete(this.lookupArt.keys().next().value!);
    return id;
  }

  /**
   * The AniList entries of `ids` and of the TV PREQUEL/SEQUEL chains they sit on (a film's story links to TV entries
   * too), from what is known (filed entries, the matcher's cache, earlier loads), by AniList number. Never waits for the
   * network: entries not known yet are fetched in the background through the paced source, so a later call has them.
   * A lookup that found nothing is not repeated for ten minutes. Held entries off every chain of `ids` are dropped.
   */
  entriesFor(ids: readonly number[]): ReadonlyMap<number, Entry> {
    const out = new Map<number, Entry>();
    const missing = new Map<string, number>();
    const walked = new Set<string>();
    for (const start of ids) {
      const queue = [`anilist:${start}`];
      let count = 0;
      while (queue.length > 0 && count < MAX_CHAIN_ENTRIES) {
        const id = queue.shift()!;
        if (walked.has(id)) continue;
        walked.add(id);
        count++;
        const en = this.knownEntry(id);
        if (!en) {
          if (!missing.has(id)) missing.set(id, count);
          continue;
        }
        out.set(Number(id.slice('anilist:'.length)), en);
        for (const next of chainIds(en)) if (!walked.has(next)) queue.push(next);
      }
    }
    if (ids.length > 0) {
      const chains = this.chainsOf(ids);
      // the in-between entries of the roots that survive: filed entries and the encode entries on a chain
      const alive = new Map<string, Entry>(this.filedEntries());
      for (const [id, en] of this.encodeEntries) if (en.source === 'anilist' && (!TV_FORMATS.has(en.format ?? '') || chains.has(id))) alive.set(id, en);
      const between = betweenEntries([...alive.values()], (id) => alive.get(id)).held;
      // and those after a plain season's series, read over everything held so a next season held for it counts
      const all = this.heldAnilistEntries();
      for (const id of forwardEntries(this.plainLasts(alive), (n) => all.get(n)).held) between.add(id);
      this.pruneEncodeEntries((id) => sourceOf(id) !== 'anilist' || chains.has(id) || between.has(id));
    }
    this.fetchMissing(missing);
    this.fetchBetween();
    return out;
  }

  /**
   * Names for the encodes of TMDB and own titles in `titles` (AniList's come from `entriesFor`), for
   * `buildEncodeCatalogue`. A TMDB title is named by its entry (filed, from the matcher's cache, or loaded for the
   * encodes), its poster registered for the art route; a missing entry is fetched in the background through the paced
   * TMDB source (never without `TMDB_API_KEY`) and kept in `encode-entries.json`, so a later call has it. An own title
   * is named from the owner's own titles, and a deleted one gets null. Never waits for the network. Held TMDB entries
   * no title in `titles` names are dropped.
   */
  encodeNames(titles: readonly EncodeTitle[]): EncodeNames {
    const own = new Map(this.opts.owner.snapshot().ownTitles.map((t) => [t.id, t]));
    const tmdbIds = new Set(titles.filter((t) => t.source === 'tmdb-tv' || t.source === 'tmdb-movie').map(nasTitleId));
    if (tmdbIds.size > 0) this.pruneEncodeEntries((id) => sourceOf(id) !== 'tmdb' || tmdbIds.has(id));
    if (this.opts.tmdb) {
      // a TMDB entry has no chain to follow: each is wanted at the walk's end
      this.fetchMissing(new Map([...tmdbIds].filter((id) => !this.knownEntry(id)).map((id) => [id, MAX_CHAIN_ENTRIES])));
    }
    return (t) => {
      if (t.source === 'anilist') return null;
      if (t.source === 'own') {
        const title = own.get(nasTitleId(t));
        return title ? { name: title.name, poster: null, film: title.kind === 'movie' } : null;
      }
      const en = this.knownEntry(nasTitleId(t));
      const name = en ? (en.names.english ?? en.names.romaji ?? en.names.native) : null;
      if (!en || name === null) return null;
      let poster: string | null = null;
      if (en.poster) {
        poster = artIdOf(en.poster);
        this.addEncodeArt(new Map([[poster, en.poster]]));
      }
      return { name, poster, film: t.source === 'tmdb-movie' };
    };
  }

  /** An entry already held: filed, from the matcher's cache, or loaded for the encodes. */
  private knownEntry(id: string): Entry | undefined {
    return this.entries.get(id)?.value ?? this.cache.get(`${sourceOf(id) ?? 'anilist'}-entry:${id}`)?.value[0] ?? this.encodeEntries.get(id);
  }

  /**
   * Every id on the chains of `ids` as the held entries' own relations draw them, with no limit and no network: from a
   * start id along `chainIds`, and back to any held TV entry whose prequel or sequel is on the chain (so an entry past
   * an id that isn't held stays on it). Entries outside it are the ones no encode reaches.
   */
  private chainsOf(ids: readonly number[]): Set<string> {
    const keep = new Set<string>();
    const expand = (start: string): void => {
      const queue = [start];
      while (queue.length > 0) {
        const id = queue.shift()!;
        if (keep.has(id)) continue;
        keep.add(id);
        const en = this.knownEntry(id);
        if (en) for (const next of chainIds(en)) if (!keep.has(next)) queue.push(next);
      }
    };
    for (const n of ids) expand(`anilist:${n}`);
    for (let grew = true; grew;) {
      grew = false;
      for (const [id, en] of this.encodeEntries) {
        if (keep.has(id) || !TV_FORMATS.has(en.format ?? '') || !chainIds(en).some((next) => keep.has(next))) continue;
        expand(id);
        grew = true;
      }
    }
    return keep;
  }

  /**
   * Starts the background fetch of `ids` (one at a time, so the source's pacing holds); a second call adds to it. Each id
   * carries its place in the walk, and a loaded entry's chain is followed only as far as the walk reads a chain.
   */
  private fetchMissing(ids: ReadonlyMap<string, number>): void {
    if (this.closed) return;
    this.wantEncodeEntries(ids);
    this.startEncodeFetch();
  }

  /** Adds `ids` (with their places) to the background fetch's list, leaving out ones that missed lately. */
  private wantEncodeEntries(ids: ReadonlyMap<string, number>): void {
    const now = this.now();
    for (const [id, place] of ids) {
      const failed = this.encodeFailedAt.get(id);
      if (failed !== undefined && now - failed < ENCODE_RETRY_MS) continue;
      this.encodeWanted.set(id, Math.min(place, this.encodeWanted.get(id) ?? place));
    }
  }

  /**
   * Holds the entries between seasons, over every AniList entry held (the filed ones and the encodes'): the non-TV
   * entries within `MAX_BETWEEN_HOPS` PREQUEL hops of a raw series root, and, after a series the owner filed a plain
   * season of, the non-TV entries within as many SEQUEL hops of its last season and the TV entry they reach
   * (`forwardEntries`). One the matcher's cache already has is kept at once; the rest are fetched in the background
   * through the same paced list, at the last place so no chain is followed from them (the chain limit stays per raw
   * series). Call after the held entries or the owner's choices changed.
   */
  private fetchBetween(): void {
    if (this.closed) return;
    this.wantEncodeEntries(this.settleBetween());
    this.startEncodeFetch();
    if (!this.encodeFetching && this.encodeEntriesDirty) this.saveEncodeEntries();
  }

  /**
   * Holds the entries between seasons that what is held now names (`fetchBetween`), in the background: after an owner
   * choice, so a plain season filed past a series' last season fetches the film and the next season it may join.
   */
  fetchBetweenNow(): void {
    this.fetchBetween();
  }

  /** Moves in-between entries the matcher's cache holds into the held ones, and answers the ones nothing holds (place and all). */
  private settleBetween(): Map<string, number> {
    for (let moved = true; moved;) {
      moved = false;
      const held = this.heldAnilistEntries();
      for (const id of this.missingBetween(held)) {
        const cached = this.cache.get(`anilist-entry:${id}`)?.value[0];
        if (!cached) continue;
        this.encodeEntries.set(id, cached);
        this.encodeEntriesDirty = true;
        moved = true;
      }
    }
    return new Map([...this.missingBetween(this.heldAnilistEntries())].map((id) => [id, MAX_CHAIN_ENTRIES]));
  }

  /** Runs the background fetch over the wanted ids unless one runs; it asks again for in-between entries as entries arrive. */
  private startEncodeFetch(): void {
    if (this.encodeFetching || this.encodeWanted.size === 0) return;
    this.encodeFetching = (async () => {
      let added = false;
      try {
        for (;;) {
          await this.drainEncodeWanted(() => { added = true; });
          if (this.closed) break;
          // an arrived film or special may name another one before the season
          this.wantEncodeEntries(this.settleBetween());
          if (this.encodeWanted.size === 0) break;
        }
      } finally {
        this.encodeWanted.clear();
        this.encodeFetching = null;
        // the encodes catalogue is built per request; the disc catalogue changes only when these split a link anew
        if (this.encodeEntriesDirty) this.saveEncodeEntries();
        if (added && !this.closed) this.refreshSplit();
      }
    })();
  }

  /** Fetches every wanted id one at a time, following chains as `fetchMissing` says; `onAdded` runs when an entry was kept. */
  private async drainEncodeWanted(onAdded: () => void): Promise<void> {
    while (!this.closed && this.encodeWanted.size > 0) {
      const [id, place] = this.encodeWanted.entries().next().value!;
      this.encodeWanted.delete(id);
      if (this.knownEntry(id)) continue;
      const src = this.sourceFor(id);
      try {
        const en = src ? await src.entry(id) : null;
        if (!en) {
          this.encodeFailedAt.set(id, this.now());
          continue;
        }
        this.encodeEntries.set(id, en);
        this.encodeEntriesDirty = true;
        onAdded();
        if (place >= MAX_CHAIN_ENTRIES) continue;
        for (const next of chainIds(en)) {
          if (!this.knownEntry(next) && !this.encodeWanted.has(next)) this.encodeWanted.set(next, place + 1);
        }
      } catch (err) {
        // an unexpected error is backed off like a miss, so a request doesn't retry it every time
        if (!(err instanceof SourceUnavailable)) console.error('loading an entry for the encodes failed', err);
        this.encodeFailedAt.set(id, this.now());
      }
    }
  }

  /** Drops loaded encode entries `keep` refuses (off the chains of the encode index's ids, or named by no encode) and saves if any went. */
  private pruneEncodeEntries(keep: (id: string) => boolean): void {
    let dropped = false;
    for (const id of [...this.encodeEntries.keys()]) {
      if (keep(id)) continue;
      this.encodeEntries.delete(id);
      this.encodeEntriesDirty = true;
      dropped = true;
    }
    if (this.encodeEntriesDirty && !this.encodeFetching) this.saveEncodeEntries();
    if (dropped) this.refreshSplit();
  }

  /** Writes `encode-entries.json` (its own file: matching runs rebuild and prune metadata.json); a failure is logged. */
  private saveEncodeEntries(): void {
    try {
      replaceAtomically(this.encodeFile, JSON.stringify({ version: 1, entries: Object.fromEntries(this.encodeEntries) }));
      this.encodeEntriesDirty = false;
    } catch (err) {
      console.error('saving encode-entries.json failed', err);
    }
  }

  /** Reads `encode-entries.json`; a missing or malformed file leaves the entries to be fetched again. */
  private loadEncodeEntries(): void {
    try {
      const data = JSON.parse(readFileSync(this.encodeFile, 'utf8')) as { version?: unknown; entries?: unknown };
      if (data.version !== 1 || typeof data.entries !== 'object' || data.entries === null) return;
      const stored = new Map<string, Entry>();
      for (const [id, en] of Object.entries(data.entries)) {
        if (isStoredEntry(id, en)) stored.set(id, en);
      }
      // a season AniList files as ONA, saved before it counted as TV, counts as TV here too
      for (const [id, en] of withSeriesFormats(stored, (e) => e, (_, e) => e, [...this.entries.values()].map((d) => d.value))) this.encodeEntries.set(id, en);
    } catch {
      // absent or unreadable: fetched again
    }
  }

  /** Registers the posters an encodes catalogue names (art id to source URLs), for `encodeArtUrls`; the newest 500 stay. */
  addEncodeArt(art: ReadonlyMap<string, { readonly small: string; readonly large: string }>): void {
    for (const [id, urls] of art) {
      this.encodeArt.delete(id);
      this.encodeArt.set(id, { small: urls.small, large: urls.large });
    }
    while (this.encodeArt.size > MAX_LOOKUP_ART) this.encodeArt.delete(this.encodeArt.keys().next().value!);
  }

  /** The source URLs of an encode poster by art id, or null. */
  encodeArtUrls(artId: string): { small: string; large: string } | null {
    return this.encodeArt.get(artId) ?? null;
  }

  /** Resolves when the background fetch for `entriesFor` and `encodeNames` is idle (tests). */
  async encodeEntriesIdle(): Promise<void> {
    while (this.encodeFetching) await this.encodeFetching;
  }

  /**
   * A title's detail as one viewer sees it: with `picks` (title id to edition key, the person's player settings) naming
   * an edition one of its seasons holds and doesn't already show, the seasons holding it show it; else the shared
   * detail. With `filters` set (`anyFilter`), every edition of a season that lists editions says whether it matches
   * them, and a season whose shown edition does not match shows its first matching one; nothing is saved. Such a
   * detail comes from a build with that one pick and those filters, made on first use and kept until the next rebuild
   * (at most `MAX_PICK_BUILDS`), so the shared catalogue, other viewers and the fansub units never see a pick or a filter.
   */
  titleDetail(titleId: string, picks: Readonly<Record<string, string>>, filters?: OfferFilters): TitleDetail | null {
    const shared = this.built.detail(titleId);
    if (!shared || !this.input) return shared;
    const id = shared.title.id;
    // a pick by any key of an edition (an edition tag that joined it) names it, read in each season on its own: one
    // tag can join an edition in one season and be an edition of its own in another
    const pick = Object.hasOwn(picks, id) ? picks[id]! : null;
    const built = this.built;
    const picked = pick !== null && shared.seasons.some((s) => s.editions.some((e) => e.key === built.editionKey(id, s.id, pick) && !e.shown));
    // filters mark editions, so they need a build only where a season lists them
    const filtered = filters !== undefined && anyFilter(filters) && shared.seasons.some((s) => s.editions.length > 0) ? filters : null;
    if (!picked && filtered === null) return shared;
    const cacheKey = [id, picked ? pick : '', filtered?.audio ?? '', filtered?.subtitles ?? '', filtered?.country ?? ''].join('\n');
    if (this.pickBuilds.has(cacheKey)) return this.pickBuilds.get(cacheKey)!;
    const detail = buildCatalogue({
      ...this.input,
      ...(picked ? { editionPick: (t: string) => (t === id ? pick : null) } : {}),
      ...(filtered !== null ? { editionFilters: (t: string) => (t === id ? filtered : null) } : {}),
    }).detail(id);
    this.pickBuilds.set(cacheKey, detail);
    while (this.pickBuilds.size > MAX_PICK_BUILDS) this.pickBuilds.delete(this.pickBuilds.keys().next().value!);
    return detail;
  }

  /** Builds the catalogue again from what is known, with no network access: after an owner change. */
  rebuild(): void {
    this.split = this.decideSplit();
    ({ joins: this.joins, separate: this.separate } = this.decideJoinsAndSeparate(this.split));
    const evidence = this.opts.library.evidence();
    const fingerprints = new Map(evidence.map((e) => [e.discId, e.fingerprint]));
    // a disc no run has seen yet counts as the newest; one moved since keeps its fingerprint's time
    const firstSeen = (discId: string): number => {
      const fp = fingerprints.get(discId);
      return this.firstSeen.get(discId) ?? (fp != null ? this.fingerprintSeen.get(fp) : undefined) ?? Number.MAX_SAFE_INTEGER;
    };
    this.pickBuilds.clear();
    this.input = {
      matches: [...this.matches.values()],
      entries: this.catalogueEntries(),
      evidence,
      owner: this.opts.owner.snapshot(),
      discdb: this.opts.discdb,
      addedAt: this.firstSeen,
      firstSeen,
      downloadRoots: this.opts.downloadRoots ?? new Set(),
      music: new Map([...this.music].map(([k, d]) => [k, d.value])),
      folderCovers: new Map([...this.folderCovers].map(([g, r]) => [g, r.cover])),
      tmdbSeasons: this.opts.tmdbSeasons(),
      splitLinks: this.split,
      joinLinks: this.joins,
      manualJoins: this.manualJoinsNow(),
      separateShows: this.separate,
    };
    this.built = buildCatalogue(this.input);
  }

  /** Stops the schedule and the background fetch of encode entries (a lookup under way finishes; nothing follows it). */
  close(): void {
    this.closed = true;
    this.encodeWanted.clear();
    this.cancelTimer();
  }

  private arm(): void {
    this.cancelTimer = (this.opts.setTimer ?? defaultTimer)(() => {
      if (this.due(this.lastRetryAt, RETRY_UNSORTED_MS) || this.due(this.lastRefreshAt, REFRESH_MS)) void this.runNow();
      this.arm();
    }, TICK_MS);
  }

  private due(last: number | null, every: number): boolean {
    return last !== null && this.now() - last >= every;
  }

  private async run(): Promise<void> {
    const { owner } = this.opts;
    const now = this.now();
    const evidence = this.opts.library.evidence();
    owner.reattach(evidence.map((e) => ({ id: e.discId, fingerprint: e.fingerprint })));
    // a new disc id takes its fingerprint's time (a disc moved to another folder), else this run's; a fingerprint keeps
    // the earliest time of its discs, so a file from before fingerprints were dated fills them from the disc ids
    for (const e of evidence) {
      const known = e.fingerprint !== null ? this.fingerprintSeen.get(e.fingerprint) : undefined;
      if (!this.firstSeen.has(e.discId)) this.firstSeen.set(e.discId, known ?? now);
      const at = this.firstSeen.get(e.discId)!;
      if (e.fingerprint !== null && (known === undefined || at < known)) this.fingerprintSeen.set(e.fingerprint, at);
    }
    const retryDue = this.due(this.lastRetryAt, RETRY_UNSORTED_MS);

    // groups to match: those with a new or changed disc, a disc that left, a source failure, or Unsorted on retry day;
    // every group when the matching rules changed since the matches were made (the cache still saves the lookups)
    const keys = new Map(evidence.map((e) => [e.discId, { key: evidenceKey(e), group: groupKey(e) }]));
    const rulesChanged = this.rulesVersion !== MATCH_RULES_VERSION;
    const dirty = new Set<string>();
    // an unchanged DVD that is only due another try is looked up alone: the Blu-rays of its folder keep their matches
    const dvdRetry = new Set<string>();
    const isDvd = new Set(evidence.flatMap((e) => (e.format === 'dvd' ? [e.discId] : [])));
    for (const [id, d] of keys) {
      const before = this.discs.get(id);
      const m = this.matches.get(id);
      if (rulesChanged || !before || before.key !== d.key || !m) dirty.add(d.group);
      else if (m.status === 'unsorted' && (m.reason === 'source-unreachable' || retryDue)) {
        if (isDvd.has(id)) dvdRetry.add(id);
        else dirty.add(d.group);
      }
    }
    for (const [id, d] of this.discs) if (!keys.has(id)) dirty.add(d.group);
    // a box family is matched whole, so the discs of a box set are numbered across all its boxes, not per box folder
    const families = new Set([...dirty].map(boxFamily).filter((f): f is string => f !== null));
    if (families.size > 0) for (const d of keys.values()) if (families.has(boxFamily(d.group) ?? '\0')) dirty.add(d.group);
    const dvdOnly = new Set([...dvdRetry].filter((id) => !dirty.has(keys.get(id)!.group)));
    const toMatch = evidence.filter((e) => dirty.has(groupKey(e)) || dvdOnly.has(e.discId));

    // the rules may read entries' start dates, which entries cached before entries carried one lack: those the discs name
    // are fetched again first, so the re-match from the cache sees them
    if (rulesChanged) await this.refreshStartDates(now);

    // the matcher's cache; on retry day, search results and entry lookups that found nothing, older than a week, are
    // looked up again, so a title a source lacked earlier gets another chance
    const cache = new Map<string, Entry[]>();
    for (const [k, d] of this.cache) {
      if (retryDue && (!ENTRY_KEY.test(k) || d.value.length === 0) && now - d.at >= RETRY_UNSORTED_MS) continue;
      cache.set(k, d.value);
    }
    this.groupsDone = 0;
    this.groupsTotal = new Set(toMatch.map(groupKey)).size;

    // every CHECKPOINT_GROUPS groups or CHECKPOINT_MS, whichever comes first, the progress is saved and published, so a
    // restart resumes from the cache and the library fills in as the first run goes
    let sinceCheckpoint = 0;
    let checkpointAt = this.now();
    const onGroupDone = async (progress: () => { matches: DiscMatch[]; entries: Map<string, Entry> }): Promise<void> => {
      this.groupsDone++;
      await breathe();
      sinceCheckpoint++;
      if (sinceCheckpoint < CHECKPOINT_GROUPS && this.now() - checkpointAt < CHECKPOINT_MS) return;
      sinceCheckpoint = 0;
      checkpointAt = this.now();
      const p = progress();
      await this.checkpoint(p.matches, p.entries, keys, cache, now);
    };
    // what the library already holds, for the matcher's anime-library rule: the owner's choices, and the filed
    // matches of the discs this run leaves alone
    const filed = { anilist: 0, other: 0 };
    const rematched = new Set(toMatch.map((e) => e.discId));
    const choices = this.opts.owner.snapshot().choices;
    for (const id of keys.keys()) {
      const c = choices.get(id);
      const m = this.matches.get(id);
      const entryId = c ? (c.kind === 'title' ? c.titleId : null) : !rematched.has(id) && m?.status === 'filed' ? m.entryId : null;
      if (entryId === null) continue;
      if (entryId.startsWith('anilist:')) filed.anilist++;
      else filed.other++;
    }
    const result: MatchResult = toMatch.length === 0
      ? { matches: [], entries: new Map<string, Entry>(), aborted: false }
      : await matchDiscs(toMatch, { anilist: this.opts.anilist, tmdb: this.opts.tmdb, discdb: this.opts.discdb, cache, filed, onGroupDone });

    if (result.aborted) {
      // the sources are down: what was matched before the failures is kept, the rest waits for the next run
      console.error(`title matching stopped: AniList or TMDB was unreachable for ${CIRCUIT_BREAKER} folders in a row; the rest are matched on the next run`);
      const reached = result.matches.filter((m) => !(m.status === 'unsorted' && m.reason === 'source-unreachable'));
      await this.checkpoint(reached, result.entries, keys, cache, now);
      await this.lookUpMusic(evidence, keys, now, retryDue);
      return;
    }

    const discs = new Map(keys);
    const matches = new Map<string, DiscMatch>();
    for (const e of evidence) {
      const m = this.matches.get(e.discId);
      if (m) matches.set(e.discId, m);
    }
    let failed = this.merge(result.matches, matches, discs, null);
    // a DVD matched without its folder's Blu-rays is filed as their set's extras from their stored matches
    if (dvdOnly.size > 0) fileSetDvds(evidence, matches);

    const entries = new Map(this.entries);
    this.addEntries(entries, result.entries, now);
    const loaded = await this.loadEntries(entries, matches, cache, now);
    failed ||= loaded.failed;
    // unreferenced entries go, unless a lookup failed and the walk is incomplete (an entry only the missing part reaches must stay)
    if (!failed) for (const id of entries.keys()) if (!loaded.keep.has(id)) entries.delete(id);

    // monthly: entries older than 30 days are fetched again
    let refreshed = true;
    if (this.due(this.lastRefreshAt, REFRESH_MS)) {
      try {
        for (const [id, d] of entries) {
          if (now - d.at < REFRESH_MS) continue;
          const src = this.sourceFor(id);
          const en = src ? await src.entry(id) : null;
          if (!en) continue;
          entries.set(id, { at: now, value: en });
          cache.set(`${sourceOf(id)}-entry:${id}`, [en]);
        }
      } catch (err) {
        if (!(err instanceof SourceUnavailable)) throw err;
        refreshed = false;
      }
    }

    const nextCache = this.datedCache(cache, now);
    for (const [k, d] of nextCache) {
      // search results and lookups that found nothing go after 30 days; other entry lookups stay while their entry does
      const id = ENTRY_KEY.exec(k)?.[1];
      if (id === undefined || d.value.length === 0 ? now - d.at >= SEARCH_CACHE_MS : !failed && !entries.has(id)) nextCache.delete(k);
    }

    this.matches = matches;
    this.entries = entries;
    this.cache = nextCache;
    this.discs = discs;
    this.lastRunAt = now;
    // only a run that got through sets the version: a stopped one (the sources were down) leaves the rest to re-match next time
    this.rulesVersion = MATCH_RULES_VERSION;
    if (this.lastRetryAt === null || retryDue) this.lastRetryAt = now;
    if (this.lastRefreshAt === null || (refreshed && this.due(this.lastRefreshAt, REFRESH_MS))) this.lastRefreshAt = now;
    this.rebuild();
    this.save();
    this.fetchBetween();
    await this.lookUpMusic(evidence, keys, now, retryDue);
  }

  /**
   * After matching: finds each music release's folder cover when its discs' evidence
   * changed or on retry day, then looks its catalogue numbers up, discs in path order, until one hits. A cached hit is
   * looked up again after 30 days and a miss after 7; a source that is down keeps what was cached, and CIRCUIT_BREAKER
   * failures in a row end the lookups until the next run. A release whose match the owner rejected isn't looked up.
   * Progress is published and saved as matching's is, so the catalogue never waits for it.
   */
  private async lookUpMusic(evidence: readonly DiscEvidence[], keys: ReadonlyMap<string, { key: string; group: string }>, now: number, retryDue: boolean): Promise<void> {
    const { choices } = this.opts.owner.snapshot();
    const releases = new Map<string, DiscEvidence[]>();
    for (const e of evidence) {
      const group = musicGroupOf(e, this.matches.get(e.discId), choices.get(e.discId));
      if (group !== null) releases.set(group, [...(releases.get(group) ?? []), e]);
    }
    for (const discs of releases.values()) discs.sort(byDiscPath);

    const covers = new Map<string, MusicCoverRecord>();
    for (const [group, discs] of releases) {
      const key = createHash('sha256').update(discs.map((e) => keys.get(e.discId)?.key ?? evidenceKey(e)).join('\n')).digest('hex').slice(0, 32);
      const before = this.folderCovers.get(group);
      if (before && before.key === key && !retryDue) {
        covers.set(group, before);
        continue;
      }
      const dir = this.opts.locateRelease(discs[0]!.discId, group);
      let cover: FolderCover | null = null;
      if (dir !== null) {
        try {
          cover = await this.opts.folderCover(dir);
        } catch (err) {
          console.error('music folder cover lookup failed', err);
          cover = before?.cover ?? null;
        }
      }
      covers.set(group, { key, cover });
    }
    this.folderCovers = covers;

    const referenced = new Set([...releases.values()].flat().flatMap((e) => e.catalogueNumbers));
    for (const c of this.music.keys()) if (!referenced.has(c)) this.music.delete(c);
    if (this.opts.musicbrainz || this.opts.discogs) {
      let failures = 0;
      let since = 0;
      let checkpointAt = this.now();
      const rejected = (e: DiscEvidence): boolean => {
        const c = choices.get(e.discId);
        return c?.kind === 'music' && c.rejectMatch === true;
      };
      lookups: for (const discs of releases.values()) {
        if (discs.some(rejected)) continue;
        for (const e of discs) {
          for (const c of e.catalogueNumbers) {
            const cached = this.music.get(c);
            if (cached && now - cached.at < (cached.value ? REFRESH_MS : RETRY_UNSORTED_MS)) {
              if (cached.value) continue lookups;
              continue;
            }
            try {
              const { found, coverLater } = await this.musicRelease(c);
              // a hit whose cover Discogs couldn't be asked for is due again in a week, not a month
              this.music.set(c, { at: coverLater ? now - (REFRESH_MS - RETRY_UNSORTED_MS) : now, value: found });
              failures = 0;
              if (found) continue lookups;
            } catch (err) {
              if (!(err instanceof SourceUnavailable)) throw err;
              if (++failures >= CIRCUIT_BREAKER) {
                console.error(`music lookups stopped: MusicBrainz or Discogs was unreachable for ${CIRCUIT_BREAKER} catalogue numbers in a row`);
                break lookups;
              }
              if (cached?.value) continue lookups;
            } finally {
              if (++since >= CHECKPOINT_GROUPS || this.now() - checkpointAt >= CHECKPOINT_MS) {
                since = 0;
                checkpointAt = this.now();
                this.rebuild();
                this.save();
              }
            }
          }
        }
      }
    }
    this.rebuild();
    this.save();
  }

  /**
   * MusicBrainz's release for a catalogue number, else Discogs'; MusicBrainz's with Discogs' cover when it has none.
   * Throws `SourceUnavailable` only when MusicBrainz is down, or it missed and Discogs is down: a MusicBrainz hit is
   * kept when Discogs is down, with `coverLater` set so the cover is asked for again sooner.
   */
  private async musicRelease(catalogueNumber: string): Promise<{ found: MusicRelease | null; coverLater: boolean }> {
    const { musicbrainz, discogs } = this.opts;
    const mb = musicbrainz ? await musicbrainz.byCatalogue(catalogueNumber) : null;
    if (!discogs || mb?.cover) return { found: mb, coverLater: false };
    let dg: MusicRelease | null;
    try {
      dg = await discogs.byCatalogue(catalogueNumber);
    } catch (err) {
      if (mb && err instanceof SourceUnavailable) return { found: mb, coverLater: true };
      throw err;
    }
    if (!mb) return { found: dg, coverLater: false };
    return { found: dg?.cover ? { ...mb, cover: dg.cover } : mb, coverLater: false };
  }

  /**
   * Saves a run's progress and publishes it: the matches so far over the previous ones, their discs'
   * evidence keys (discs not reached yet keep their old keys, so a restart matches them again), the entries they name
   * with their chains, and the cache, so a restart repeats no lookup. Nothing is pruned until the run ends.
   */
  private async checkpoint(reached: readonly DiscMatch[], found: ReadonlyMap<string, Entry>, keys: ReadonlyMap<string, { key: string; group: string }>, cache: Map<string, Entry[]>, now: number): Promise<void> {
    const matches = new Map(this.matches);
    const discs = new Map(this.discs);
    this.merge(reached, matches, discs, keys);
    const entries = new Map(this.entries);
    this.addEntries(entries, found, now);
    await this.loadEntries(entries, matches, cache, now);
    this.matches = matches;
    this.discs = discs;
    this.entries = entries;
    this.cache = this.datedCache(cache, now);
    this.rebuild();
    this.save();
  }

  /**
   * Puts a run's matches into `matches` and their evidence keys into `discs` (from `keys`; null when `discs` already
   * holds the new keys). A disc filed before stays filed when a source was unreachable, so an outage doesn't move it to
   * Unsorted, and keeps its old key, so it is matched again. Answers whether a source was unreachable.
   */
  private merge(results: readonly DiscMatch[], matches: Map<string, DiscMatch>, discs: Map<string, { key: string; group: string }>, keys: ReadonlyMap<string, { key: string; group: string }> | null): boolean {
    let failed = false;
    for (const m of results) {
      const before = this.matches.get(m.discId);
      if (m.status === 'unsorted' && m.reason === 'source-unreachable') {
        failed = true;
        if (before && before.status !== 'unsorted') {
          const old = this.discs.get(m.discId);
          if (old) discs.set(m.discId, old);
          continue;
        }
      }
      matches.set(m.discId, m);
      const key = keys?.get(m.discId);
      if (key) discs.set(m.discId, key);
    }
    return failed;
  }

  /** Adds the entries a run found; a TMDB series found by search, without seasons, gives way to one with them. */
  private addEntries(entries: Map<string, Dated<Entry>>, found: ReadonlyMap<string, Entry>, now: number): void {
    for (const [id, en] of found) {
      const known = entries.get(id);
      if (!known || (known.value.seasons.length === 0 && en.seasons.length > 0)) entries.set(id, { at: now, value: en });
    }
  }

  /**
   * Loads the entries owner choices and a disc's listings name (a choice or listing must show its title), every entry on
   * the TV PREQUEL/SEQUEL chain of a filed or listed AniList season (so its series has its root), and each TMDB series' full entry with its seasons where only a
   * search's copy is known. Answers the ids to keep, and whether a lookup failed.
   */
  private async loadEntries(entries: Map<string, Dated<Entry>>, matches: ReadonlyMap<string, DiscMatch>, cache: Map<string, Entry[]>, now: number): Promise<{ keep: Set<string>; failed: boolean }> {
    const byId = async (id: string): Promise<Entry | null> => {
      const src = this.sourceFor(id);
      if (!src) return null;
      const key = `${sourceOf(id)}-entry:${id}`;
      let hit = cache.get(key);
      if (!hit) {
        const en = await src.entry(id);
        hit = en ? [en] : [];
        cache.set(key, hit);
      }
      return hit[0] ?? null;
    };
    const load = async (id: string): Promise<Entry | null> => {
      const known = entries.get(id);
      if (known) return known.value;
      const en = await byId(id);
      if (en) entries.set(id, { at: now, value: en });
      return en;
    };
    const keep = new Set<string>();
    try {
      const anilistStarts: string[] = [];
      for (const c of this.opts.owner.snapshot().choices.values()) {
        if (c.kind !== 'title' && c.kind !== 'extras') continue;
        if (sourceOf(c.titleId) === null) continue;
        keep.add(c.titleId);
        if ((await load(c.titleId)) && sourceOf(c.titleId) === 'anilist') anilistStarts.push(c.titleId);
      }
      // every listing of a disc in more than one place (films and seasons): each must show its title too, and a
      // season's AniList entry has its chain walked as a filed one's is
      for (const listings of this.opts.owner.snapshot().discListings?.values() ?? []) {
        for (const listing of listings) {
          if (sourceOf(listing.titleId) === null) continue;
          keep.add(listing.titleId);
          if ((await load(listing.titleId)) && listing.season !== null && sourceOf(listing.titleId) === 'anilist') anilistStarts.push(listing.titleId);
        }
      }
      for (const m of matches.values()) {
        if (m.status === 'filed') keep.add(m.entryId);
        if (m.status === 'unsorted') for (const id of m.suggestions) keep.add(id);
        if (m.status === 'filed' && sourceOf(m.entryId) === 'anilist') anilistStarts.push(m.entryId);
      }
      const walked = new Set<string>();
      for (const start of anilistStarts) {
        const queue = [start];
        let count = 0;
        while (queue.length > 0 && count < MAX_CHAIN_ENTRIES) {
          const id = queue.shift()!;
          if (walked.has(id)) continue;
          walked.add(id);
          keep.add(id);
          count++;
          const en = await load(id);
          if (!en) continue;
          for (const r of en.relations) {
            if ((r.type === 'PREQUEL' || r.type === 'SEQUEL') && TV_FORMATS.has(r.format ?? '') && !walked.has(r.id)) queue.push(r.id);
          }
        }
      }
      for (const id of keep) {
        const known = entries.get(id)?.value;
        if (!known || known.source !== 'tmdb' || known.kind !== 'series' || known.seasons.length > 0) continue;
        const full = await byId(id);
        if (full && full.seasons.length > 0) entries.set(id, { at: now, value: full });
      }
    } catch (err) {
      if (!(err instanceof SourceUnavailable)) throw err;
      return { keep, failed: true };
    }
    return { keep, failed: false };
  }

  /**
   * Fetches again, by id and paced like any lookup, each cached entry that a disc's match names (filed or suggested)
   * and that has no `startDate` field, from before entries carried one. The fresh entry replaces every cached
   * copy. One that fails is kept as it is, and CIRCUIT_BREAKER failures in a row end the batch; progress is saved
   * every CHECKPOINT_GROUPS entries or CHECKPOINT_MS, as a matching run is.
   */
  private async refreshStartDates(now: number): Promise<void> {
    const named = new Set<string>();
    for (const m of this.matches.values()) {
      if (m.status === 'filed') named.add(m.entryId);
      else if (m.status === 'unsorted') for (const id of m.suggestions) named.add(id);
    }
    const lacking = new Set<string>();
    const consider = (en: Entry): void => { if (named.has(en.id) && !('startDate' in en)) lacking.add(en.id); };
    for (const d of this.entries.values()) consider(d.value);
    for (const d of this.cache.values()) for (const en of d.value) consider(en);
    let failures = 0;
    let since = 0;
    let checkpointAt = this.now();
    for (const id of [...lacking].sort()) {
      const src = this.sourceFor(id);
      if (!src) continue;
      let en: Entry | null;
      try {
        en = await src.entry(id);
        failures = 0;
      } catch (err) {
        if (!(err instanceof SourceUnavailable)) throw err;
        if (++failures >= CIRCUIT_BREAKER) break;
        continue;
      }
      if (!en) continue;
      const fresh = en;
      const entry = this.entries.get(id);
      if (entry) this.entries.set(id, { at: now, value: fresh });
      for (const [k, d] of this.cache) if (d.value.some((x) => x.id === id)) this.cache.set(k, { at: d.at, value: d.value.map((x) => (x.id === id ? fresh : x)) });
      this.cache.set(`${sourceOf(id)}-entry:${id}`, { at: now, value: [fresh] });
      if (++since >= CHECKPOINT_GROUPS || this.now() - checkpointAt >= CHECKPOINT_MS) {
        since = 0;
        checkpointAt = this.now();
        this.save();
      }
    }
    this.save();
  }

  private sourceFor(id: string): MetadataSource | null {
    return sourceOf(id) === 'anilist' ? this.opts.anilist : sourceOf(id) === 'tmdb' ? this.opts.tmdb : null;
  }

  /** The run's cache with fetch times: an unchanged result keeps its time; keys the run didn't see are kept. */
  private datedCache(cache: ReadonlyMap<string, Entry[]>, now: number): Map<string, Dated<Entry[]>> {
    const next = new Map<string, Dated<Entry[]>>();
    for (const [k, v] of cache) {
      const before = this.cache.get(k);
      next.set(k, before && before.value === v ? before : { at: now, value: v });
    }
    for (const [k, d] of this.cache) if (!next.has(k)) next.set(k, d);
    return next;
  }

  /** Reads metadata.json; a malformed one is set aside as `metadata.json.corrupt-<time>` and matching starts afresh. */
  private load(): void {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (isCode(err, 'ENOENT')) return;
      data = undefined;
    }
    if (!validMetadata(data)) {
      const aside = `${this.file}.corrupt-${this.now()}`;
      try {
        renameSync(this.file, aside);
        console.error(`${this.file} is malformed; moved to ${aside}, matching starts afresh`);
      } catch (err) {
        console.error(`${this.file} is malformed and could not be moved; matching starts afresh`, err);
      }
      return;
    }
    this.matches = new Map(data.matches.map((m) => [m.discId, m]));
    // posters stored before the sizes went up are asked for at the new sizes, with no lookup
    // and a season AniList files as ONA, saved before it counted as TV, counts as TV
    // (the filed entries and the lookup pool are read together: an entry of one may be the other's relation)
    const filed = Object.values(data.entries).map((d) => d.value);
    this.entries = withSeriesFormats(
      new Map(Object.entries(data.entries).map(([k, d]) => [k, { at: d.at, value: withSharperPoster(d.value) }])),
      (d) => d.value, (d, value) => ({ at: d.at, value }), Object.values(data.pool),
    );
    const pool = withSeriesFormats(new Map(Object.entries(data.pool)), (en) => en, (_, en) => en, filed);
    this.cache = new Map(Object.entries(data.cache).map(([k, d]) => [k, { at: d.at, value: d.value.map((id) => withSharperPoster(pool.get(id)!)) }]));
    this.discs = new Map(Object.entries(data.discs));
    for (const [id, at] of Object.entries(data.firstSeen)) this.firstSeen.set(id, at);
    for (const [fp, at] of Object.entries(data.fingerprintSeen ?? {})) this.fingerprintSeen.set(fp, at);
    this.lastRunAt = data.lastRunAt;
    this.lastRetryAt = data.lastRetryAt;
    this.lastRefreshAt = data.lastRefreshAt;
    this.rulesVersion = data.rulesVersion ?? null;
    this.music = new Map(Object.entries(data.music ?? {}));
    this.folderCovers = new Map(Object.entries(data.folderCovers ?? {}));
    this.savedHash = this.contentHash(this.serialize());
  }

  /** Writes metadata.json, unless nothing but `lastRunAt` changed since it was last written or read, so an idle run doesn't rewrite a large file. */
  private save(): void {
    const data = this.serialize();
    const hash = this.contentHash(data);
    if (hash === this.savedHash) return;
    replaceAtomically(this.file, JSON.stringify(data));
    this.savedHash = hash;
  }

  private contentHash(data: MetadataFile): string {
    return createHash('sha256').update(JSON.stringify({ ...data, lastRunAt: null })).digest('hex');
  }

  private serialize(): MetadataFile {
    const pool: Record<string, Entry> = {};
    const cache: Record<string, Dated<string[]>> = {};
    for (const [k, d] of this.cache) {
      cache[k] = { at: d.at, value: d.value.map((en) => en.id) };
      for (const en of d.value) if (!(en.id in pool)) pool[en.id] = en;
    }
    // an entry looked up by id is the full one
    for (const [k, d] of this.cache) if (ENTRY_KEY.test(k)) for (const en of d.value) pool[en.id] = en;
    return {
      version: 2,
      matches: [...this.matches.values()],
      entries: Object.fromEntries(this.entries),
      cache,
      pool,
      discs: Object.fromEntries(this.discs),
      firstSeen: Object.fromEntries(this.firstSeen),
      ...(this.fingerprintSeen.size > 0 ? { fingerprintSeen: Object.fromEntries(this.fingerprintSeen) } : {}),
      lastRunAt: this.lastRunAt,
      lastRetryAt: this.lastRetryAt,
      lastRefreshAt: this.lastRefreshAt,
      ...(this.rulesVersion !== null ? { rulesVersion: this.rulesVersion } : {}),
      music: Object.fromEntries(this.music),
      folderCovers: Object.fromEntries(this.folderCovers),
    };
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isTime = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
const isEntry = (v: unknown): boolean =>
  isObject(v) && isString(v.id) && (v.source === 'anilist' || v.source === 'tmdb') && isObject(v.names) && Array.isArray(v.relations) && Array.isArray(v.seasons);
const isDated = (v: unknown, value: (x: unknown) => boolean): boolean => isObject(v) && isTime(v.at) && value(v.value);
const isMatch = (v: unknown): boolean => {
  if (!isObject(v) || !isString(v.discId)) return false;
  if (v.status === 'filed') return isString(v.entryId) && Array.isArray(v.via);
  if (v.status === 'music') return isString(v.group) && isString(v.name);
  return v.status === 'unsorted' && isString(v.reason) && Array.isArray(v.suggestions) && v.suggestions.every(isString) &&
    (v.seasons === undefined || values(v.seasons, (n) => Number.isSafeInteger(n)));
};
const values = (v: unknown, each: (x: unknown) => boolean): boolean => isObject(v) && Object.values(v).every(each);
const isStringOrNull = (v: unknown): boolean => v === null || isString(v);
const isMusicArtist = (v: unknown): boolean =>
  isObject(v) && isString(v.id) && isString(v.name) && isStringOrNull(v.sortName) && Array.isArray(v.aliases) &&
  v.aliases.every((a) => isObject(a) && isString(a.name) && isStringOrNull(a.locale) && typeof a.primary === 'boolean');
const isMusicRelease = (v: unknown): boolean =>
  v === null || (isObject(v) && (v.source === 'musicbrainz' || v.source === 'discogs') && isString(v.id) && isString(v.title) && isStringOrNull(v.date) &&
    Array.isArray(v.artists) && v.artists.every(isMusicArtist) && isStringOrNull(v.primaryType) && Array.isArray(v.secondaryTypes) &&
    v.secondaryTypes.every(isString) && typeof v.live === 'boolean' && (v.cover === null || (isObject(v.cover) && isString(v.cover.small) && isString(v.cover.large))));
const isCoverRecord = (v: unknown): boolean =>
  isObject(v) && isString(v.key) && (v.cover === null || (isObject(v.cover) && isString(v.cover.path) && isTime(v.cover.size) && isTime(v.cover.mtimeMs)));

/** Whether a parsed metadata.json has the shape `MetadataFile` describes, down to its elements. */
function validMetadata(data: unknown): data is MetadataFile {
  return isObject(data) && data.version === 2 &&
    Array.isArray(data.matches) && data.matches.every(isMatch) &&
    values(data.entries, (d) => isDated(d, isEntry)) &&
    values(data.pool, isEntry) &&
    values(data.cache, (d) => isDated(d, (x) => Array.isArray(x) && x.every((id) => isString(id) && Object.hasOwn(data.pool as object, id)))) &&
    values(data.discs, (d) => isObject(d) && isString(d.key) && isString(d.group)) &&
    values(data.firstSeen, isTime) &&
    (data.fingerprintSeen === undefined || values(data.fingerprintSeen, isTime)) &&
    [data.lastRunAt, data.lastRetryAt, data.lastRefreshAt].every((t) => t === null || isTime(t)) &&
    (data.rulesVersion === undefined || Number.isSafeInteger(data.rulesVersion)) &&
    (data.music === undefined || values(data.music, (d) => isDated(d, isMusicRelease))) &&
    (data.folderCovers === undefined || values(data.folderCovers, isCoverRecord));
}
