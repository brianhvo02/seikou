/**
 * The catalogue: disc matches, metadata entries and the owner's choices made into titles (series, movies,
 * music), each with its seasons, disc slots with copies, episodes and extras, plus the Unsorted and Hidden lists.
 * Built afresh after every matching run or owner change, with no network access. Original code.
 */
import { createHash } from 'node:crypto';
import type {
  DiscFilm, DiscLanguages, DiscListing, DiscRef, DiscSlot, EditionSummary, EpisodeRef, OwnerChoice, OwnTitle, SeasonDetail, TitleDetail, TitleKind, TitleMusic, TitleNames, TitleSummary, UnsortedItem, UnsortedReason,
  UnsortedSuggestion,
} from '@seikou/nas/nas-api';
import { bestDynamicRange } from '@seikou/nas/dynamic-range';
import { anyFilter, editionMatches, editionOffers, type OfferFilters, type TitleOffer } from '@seikou/nas/offers';
import type { DiscDbHit } from './discdb';
import { discEpisodeCount, foundEpisodeCount, guessEpisodes } from './episodes';
import type { EpisodeShare } from './episodes';
import type { DiscEvidence } from './disc-evidence';
import { libraryLanguage, setOf } from './edition-facts';
import { discVolume, releaseVolume, type DiscVolume } from './volume';
import { bonusDiscIds, builtLabel, sortEditions } from './editions';
import type { Edition, EditionDisc } from './editions';
import { groupKey, musicRelease } from './match';
import type { DiscMatch } from './match';
import { artistKey, musicInfo, VARIOUS_ID } from './music-info';
import type { MusicRelease } from './music-sources';
import type { OwnerSnapshot } from './owner-store';
import { rereadDiscs } from './rereading';
import type { RawPlace, ReadDisc, ReadSeason, Rereading, RereadModel, RereadReason } from './rereading';
import { hasPlainSeasons, seasonJoins, seasonLabels, shiftable } from './season-labels';
import type { TmdbSeasonIndex } from './season-labels';
import { parseName } from './parse-name';
import { joinDisplayTitles } from './series-join';
import type { JoinedTitle } from './series-join';
import { displayTitles, linkKey } from './series-split';
import type { DisplayTitle } from './series-split';
import type { Entry } from './sources';

/** The library as the app shows it, built by `buildCatalogue` from matches, metadata and the owner's choices. */
export interface Catalogue {
  /** Every title, in natural order of id. */
  readonly titles: readonly TitleSummary[];
  /** One title with its seasons, discs and episodes; null for an unknown id. A joined-in title's id (`aliasOf`) answers the joined title. */
  detail(id: string): TitleDetail | null;
  /** The joined title a display title's id was joined into (the later end of a join, such as B's raw id), else null. */
  aliasOf(titleId: string): string | null;
  /** Discs no title could be found for, each with why. */
  readonly unsorted: readonly UnsortedItem[];
  /** Discs the owner hid. */
  readonly hidden: readonly DiscRef[];
  /** A source's URLs, or a folder cover's file (only covers this catalogue found itself); null for an unknown id. */
  art(id: string): { small: string; large: string } | { file: string } | null;
  /** AniList series whose chain isn't loaded back to its root: their id may change once it is. */
  readonly provisional: readonly string[];
  /**
   * The owner choices re-read from current metadata, in evidence order: those shown elsewhere than filed
   * (`automatic`) and those only suggested. Choices are never rewritten.
   */
  readonly rereadings: readonly CatalogueRereading[];
  /** The key of the edition a disc filed in a season belongs to; null for a disc in no season (music, extras of a whole title, Unsorted, Hidden). */
  editionOf(discId: string): string | null;
  /**
   * The key an edition of a title's season goes by (the one `editionOf` and the season's editions give) for any of its
   * keys in that season: an edition tag that joined an edition there names it too, though the same tag may be an
   * edition of its own in another season. Any other key, or an unknown title or season, is given back as it is.
   */
  editionKey(titleId: string, seasonId: string, key: string): string;
  /**
   * A season's discs, extras and episodes as it shows them with edition `key` shown, whichever edition is shown: so a
   * place or an attachment on another edition's disc finds its episode. Null for an unknown title or season, or a
   * season holding no disc of that edition. Built on first ask and kept with the catalogue.
   */
  seasonEdition(titleId: string, seasonId: string, key: string): SeasonEdition | null;
  /**
   * The runtime in minutes of the season an owner's listing names (a raw title id and season number), as the build
   * resolved it for a disc's listing; null for a listing the build didn't see, a film, or a season with no runtime.
   */
  listingRuntime(titleId: string, season: number): number | null;
  /**
   * The runtime in minutes of the season disc `discId` is filed in itself (an owner's choice or the match, not a
   * listing); null for a disc filed in no season, or a season with no runtime.
   */
  ownRuntime(discId: string): number | null;
}

/**
 * One edition's part of a season (`Catalogue.seasonEdition`): its discs with their episode ranges, its extras and its episodes.
 * @internal
 */
export interface SeasonEdition {
  readonly discs: readonly DiscSlot[];
  readonly episodes: readonly EpisodeRef[] | null;
  readonly extras: readonly DiscSlot[];
}

/**
 * A re-read choice with its reason in words, the one text both the disc's Re-filed mark (`DiscSlot.rereadReason`) and
 * the owner's Re-filed discs list show.
 * @internal
 */
export interface CatalogueRereading extends Rereading {
  readonly reasonText: string;
}

/** Everything `buildCatalogue` reads. It is all in memory: the catalogue is built without network or disk access. */
export interface CatalogueInput {
  /** The matcher's result for each disc. */
  readonly matches: readonly DiscMatch[];
  /** The metadata entries the matches and the AniList chains name, by entry id. */
  readonly entries: ReadonlyMap<string, Entry>;
  /** What each disc's files and path say. */
  readonly evidence: readonly DiscEvidence[];
  /** The owner's choices, own titles, display names and gate. */
  readonly owner: OwnerSnapshot;
  /** TheDiscDB's index. */
  readonly discdb: { lookup(fp: string): DiscDbHit | null };
  /** Each disc id's first-seen time, in epoch ms. */
  readonly addedAt: ReadonlyMap<string, number>;
  /** Roots in the Downloads group: their copies come after the others. */
  readonly downloadRoots: ReadonlySet<string>;
  /** Music lookups by catalogue number: a release, or null for a miss. */
  readonly music: ReadonlyMap<string, MusicRelease | null>;
  /** The image in each music release folder, by release group, or null for none. */
  readonly folderCovers: ReadonlyMap<string, FolderCover | null>;
  /** Where the mapping list puts each AniList entry on TMDB, or null when there is no index (every season is then labelled by its place). */
  readonly tmdbSeasons: TmdbSeasonIndex | null;
  /**
   * The keys (`<prequel id>><entry id>`) of the AniList links that are split, so the later side shows as its own
   * title. Worked out by the caller (the server decides once for every view); an empty set joins every series.
   */
  readonly splitLinks: ReadonlySet<string>;
  /**
   * The keys (`<earlier id>~><later id>`, from `joinedLinks`) of the join links that are joined, so the two raw series
   * show as one title. Applied after the split links; an empty set joins nothing.
   */
  readonly joinLinks: ReadonlySet<string>;
  /** The keys among `joinLinks` the owner joined by hand (`manualJoins`), which join with no link between the two series. */
  readonly manualJoins?: ReadonlySet<string>;
  /** The later ends of join links that stay apart (`separateShows`): those series start at Season 1. */
  readonly separateShows?: ReadonlySet<string>;
  /** Each disc's first-seen time, in epoch ms: editions form, and the first one counts, in this order. */
  readonly firstSeen: (discId: string) => number;
  /** The edition key the viewer picked for a title, else null: a season holding it shows it instead of the preferred one. */
  readonly editionPick?: (titleId: string) => string | null;
  /**
   * Filters a title's detail was asked with: each of its seasons shows its first matching edition when the one it
   * would show does not match, and every edition says whether it matches. A whole build for them, to compare
   * `withEditionFilters` with: the server makes a filtered detail from the built catalogue instead.
   * @internal
   */
  readonly editionFilters?: (titleId: string) => OfferFilters | null;
  /**
   * False builds every season as one set, as before editions were sorted: for comparing the two. Default true.
   * @internal
   */
  readonly editions?: boolean;
}

/** An image in a music release folder (from `findFolderCover`), with the size and time that tell a changed file. */
export interface FolderCover {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

type MusicChoice = Extract<OwnerChoice, { kind: 'music' }>;
type TitleChoice = Extract<OwnerChoice, { kind: 'title' }>;

/**
 * The music release group of a disc, or null when it isn't music: its music match's release folder, else, for a disc
 * the owner marked as Music, the release folder the matcher would find (`evidence` is every disc's, as the matcher
 * had it), else the disc folder itself.
 * @internal
 */
export function musicGroupOf(e: DiscEvidence, match: DiscMatch | undefined, choice: OwnerChoice | undefined, evidence: readonly DiscEvidence[] = []): string | null {
  if (choice && choice.kind !== 'music') return null;
  if (match?.status === 'music') return match.group;
  if (choice) return musicRelease(e, evidence) ?? e.segments.join('/');
  return null;
}

/**
 * A release's discs in path order (`Disc 2` before `Disc 10`): the first whose lookup hit speaks for the release.
 * @internal
 */
export const byDiscPath = (a: DiscEvidence, b: DiscEvidence): number => naturalOrder(a.path, b.path);

/**
 * The lookup that speaks for a release: the first hit of its discs' catalogue numbers, discs in path order.
 * @internal
 */
export function releaseLookup(discs: readonly DiscEvidence[], music: ReadonlyMap<string, MusicRelease | null>): MusicRelease | null {
  for (const e of [...discs].sort(byDiscPath)) {
    for (const c of e.catalogueNumbers) {
      const hit = music.get(c);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * The art id of a folder cover: from its path, size and modification time, so a replaced file gets a new id.
 * @internal
 */
export function folderCoverArtId(cover: FolderCover): string {
  const source = `file:${cover.path}#${cover.size}:${cover.mtimeMs}`;
  return artIdOf({ small: source, large: source });
}

const TV_FORMATS = new Set(['TV', 'TV_SHORT']);
/** Relations that tie a film or OVA to a series; CHARACTER, OTHER and the like don't. */
const STORY_LINKS = new Set(['SEQUEL', 'PREQUEL', 'PARENT', 'SIDE_STORY', 'SUMMARY']);

/** What a split-off display title's id ends with, after its root member's id. */
const SPLIT_SUFFIX = '~split';
/** The span of season orders a part of a joined title takes, so a later part's seasons follow the earlier part's. */
const PART_ORDER_SPAN = 1_000_000;
const naturalOrder = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
const lastSegment = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const hash = (text: string, length: number): string => createHash('sha256').update(text).digest('hex').slice(0, length);
/** An AniList entry whose format is TV or TV_SHORT. */
export const isAnilistTv = (en: Entry): boolean => en.source === 'anilist' && TV_FORMATS.has(en.format ?? '');

/** An AniList series: a chain of TV entries in start-date order, and each one's season number. */
export interface Series {
  /** The series' id: its root entry's id. */
  readonly id: string;
  /** The root isn't loaded, so the id is the root reached so far. */
  readonly provisional: boolean;
  /** The TV entries of the series, in start-date order. */
  readonly members: readonly Entry[];
  /** A member's place in its chain, for members whose whole PREQUEL chain back to a loaded root is loaded. */
  readonly number: ReadonlyMap<string, number>;
}

/**
 * A disc placed in a title, with its disc number, when it is shown by a re-reading the reason's text, and the key of
 * the edition it belongs to (none while editions are off, and for a title's own extras).
 */
interface Placed {
  readonly e: DiscEvidence;
  readonly disc: number | null;
  /** The volume and disc the slot is labelled with, when known (see `filedDiscs`). */
  readonly vol?: DiscVolume | null;
  readonly reread?: string;
  readonly edition?: string;
  /** Where its edition was sorted (`<title id>\n<season id>`): the edition's facts are read there (`editionIn`). */
  readonly sortedAt?: string;
  /** On a disc of more than one film, the playlist that is this title's (`DiscFilm`). */
  readonly playlist?: string;
  /** The disc's episodes this place holds, by their order on the disc (`DiscListing.episodes`). */
  readonly share?: EpisodeShare;
  /** Listed here beside the disc's own filing: a slot of its own, never a copy in another disc's. */
  readonly also?: true;
  /** A listed disc's own label (its volume, else its own disc number), kept whatever number it takes here. */
  readonly label?: string;
}

interface SeasonBuild {
  readonly id: string;
  readonly label: string;
  readonly number: number | null;
  readonly order: number;
  readonly discs: Placed[];
  readonly extras: Placed[];
  /** What the episode guess needs, or null for no Episodes tab. */
  readonly info: { readonly episodes: number | null; readonly runtimeMin: number | null } | null;
  /** TheDiscDB episodes are kept when their season is this one; null keeps all. */
  readonly discDbSeason: number | null;
  /** Listed even without discs (an own series' declared seasons). */
  readonly fixed: boolean;
  /** The AniList member this season is (`anilist:<n>`), whose label it shows; null for any other season. */
  readonly member: string | null;
  /** The raw AniList series whose numbers the season's `number` counts in; null for the title's own id. */
  readonly seriesId: string | null;
}

interface TitleBuild {
  readonly id: string;
  readonly kind: TitleKind;
  readonly names: TitleNames;
  readonly poster: string | null;
  readonly banner: string | null;
  readonly year: number | null;
  readonly own: boolean;
  /** Movies, music and AniList rows (films, OVAs) keep their discs in one season with no number. */
  readonly single: boolean;
  /** The AniList row entry this title is, to tie it to a series. */
  readonly row: Entry | null;
  /** The series this title shows: a display title's part of an AniList series, with display places. */
  readonly series: Series | null;
  /** The raw AniList series the title is part of, whose places stored numbers name. */
  readonly rawSeries: Series | null;
  /** The display title this title is, for an AniList series: the first part of a joined title. */
  readonly part: DisplayTitle | null;
  /** The join group this title shows, or null when it is not joined. */
  readonly joined: JoinedTitle | null;
  readonly seasons: Map<string, SeasonBuild>;
  readonly extras: Placed[];
}

type Target = { readonly title: TitleBuild; readonly season: SeasonBuild | null };

/**
 * AniList series. TV/TV_SHORT entries and the TV ids their SEQUEL/PREQUEL relations name, loaded or
 * not, form a graph; a connected part of it is one series. Its root is the node with no prequel (the earliest by start
 * date if several), so the series id is the first season's even when that entry isn't loaded; while the root isn't
 * loaded the series is provisional. Seasons that aren't loaded are absent, never invented.
 */
export function anilistSeries(entries: ReadonlyMap<string, Entry>): Map<string, Series> {
  const prequels = tvPrequels(entries);
  const isTvNode = (id: string): boolean => {
    const en = entries.get(id);
    return en === undefined || isAnilistTv(en);
  };
  const next = new Map<string, Set<string>>();
  const prev = new Map<string, Set<string>>();
  const node = (id: string): void => {
    if (!next.has(id)) { next.set(id, new Set()); prev.set(id, new Set()); }
  };
  const link = (from: string, to: string): void => {
    node(from);
    node(to);
    next.get(from)!.add(to);
    prev.get(to)!.add(from);
  };
  for (const en of entries.values()) {
    if (!isAnilistTv(en)) continue;
    node(en.id);
    for (const r of en.relations) {
      if (r.id === en.id || !TV_FORMATS.has(r.format ?? '') || !isTvNode(r.id)) continue;
      if (r.type === 'PREQUEL') link(r.id, en.id);
      else if (r.type === 'SEQUEL') link(en.id, r.id);
    }
  }
  // an entry's start date is on the relations pointing at it
  const start = new Map<string, number>();
  for (const en of entries.values()) for (const r of en.relations) if (r.startDate !== null && !start.has(r.id)) start.set(r.id, r.startDate);
  const when = (id: string): number => {
    const year = entries.get(id)?.year ?? null;
    return start.get(id) ?? (year !== null ? year * 10000 : Number.MAX_SAFE_INTEGER);
  };
  const byDate = (a: string, b: string): number => when(a) - when(b) || naturalOrder(a, b);

  const out = new Map<string, Series>();
  for (const first of next.keys()) {
    if (out.has(first) || !entries.has(first)) continue;
    const ids = new Set([first]);
    const queue = [first];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const n of [...next.get(id)!, ...prev.get(id)!]) if (!ids.has(n)) { ids.add(n); queue.push(n); }
    }
    const roots = [...ids].filter((id) => prev.get(id)!.size === 0).sort(byDate);
    if (roots.length === 0) roots.push([...ids].sort(byDate)[0]!); // a cycle
    // longest path from a root, bounded so that a cycle ends
    const depth = new Map(roots.map((id) => [id, 0]));
    const walk = [...roots];
    while (walk.length > 0) {
      const id = walk.shift()!;
      const d = depth.get(id)! + 1;
      for (const n of next.get(id)!) {
        if (d < ids.size && d > (depth.get(n) ?? -1)) { depth.set(n, d); walk.push(n); }
      }
    }
    const members = [...ids].filter((id) => entries.has(id))
      .sort((a, b) => (depth.get(a) ?? 0) - (depth.get(b) ?? 0) || byDate(a, b))
      .map((id) => entries.get(id)!);
    const number = new Map<string, number>();
    for (const en of members) {
      const place = chainPlace(en, entries, prequels);
      if (place !== null) number.set(en.id, place);
    }
    const series: Series = { id: roots[0]!, provisional: number.get(roots[0]!) !== 1, members, number };
    for (const id of ids) out.set(id, series);
  }
  return out;
}

/**
 * The series a film or OVA row hangs under: the first of the row's story relations that names a member of a
 * series with a build in `builds` (by series id), else a build whose series has a member with a story relation to the
 * row. `seriesBuilds` are the builds that have a series.
 */
export function storyParent<T extends { readonly series: Series | null }>(
  row: Entry, seriesOf: ReadonlyMap<string, Series>, builds: ReadonlyMap<string, T>, seriesBuilds: readonly T[],
): T | undefined {
  return row.relations.filter((r) => STORY_LINKS.has(r.type)).map((r) => seriesOf.get(r.id)).map((s) => (s ? builds.get(s.id) : undefined)).find((s) => s !== undefined) ??
    seriesBuilds.find((s) => s.series!.members.some((m) => m.relations.some((r) => r.id === row.id && STORY_LINKS.has(r.type))));
}

/**
 * Each loaded AniList TV entry's TV prequels, worked out once per build: those its own PREQUEL relations name, and
 * the loaded TV entries whose SEQUEL relation names it.
 * @internal
 */
export function tvPrequels(entries: ReadonlyMap<string, Entry>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (id: string, prequel: string): void => {
    let set = out.get(id);
    if (!set) out.set(id, (set = new Set()));
    set.add(prequel);
  };
  for (const en of entries.values()) {
    if (!isAnilistTv(en)) continue;
    for (const r of en.relations) {
      if (r.type === 'PREQUEL' && TV_FORMATS.has(r.format ?? '')) add(en.id, r.id);
      else if (r.type === 'SEQUEL') add(r.id, en.id);
    }
  }
  return out;
}

/**
 * An AniList TV entry's place in its chain, counted along single TV prequel links back to a loaded root (a loaded TV
 * entry with no TV prequel), or null when a link leads to an entry that isn't loaded, or branches. A prequel is named
 * by the entry's own PREQUEL relation or by a loaded TV entry's SEQUEL relation to it (`prequels`, from `tvPrequels`).
 * @internal
 */
export function chainPlace(en: Entry, entries: ReadonlyMap<string, Entry>, prequels: ReadonlyMap<string, ReadonlySet<string>>): number | null {
  let cur = en;
  for (let place = 1; place <= entries.size; place++) {
    const before = prequels.get(cur.id);
    if (!before || before.size === 0) return place;
    const next = before.size === 1 ? entries.get([...before][0]!) : undefined;
    if (!next || !isAnilistTv(next)) return null;
    cur = next;
  }
  return null; // a cycle
}

/**
 * Makes titles, seasons, disc slots, episodes, extras, Music, Unsorted and Hidden from the matches, the metadata and
 * the owner's choices. An owner's choice for a disc wins over its match. It is deterministic for one input and does
 * no I/O.
 * @example ../examples/build-catalogue.ts
 */
export function buildCatalogue(input: CatalogueInput): Catalogue {
  const { entries, owner } = input;
  const evidenceById = new Map(input.evidence.map((e) => [e.discId, e]));
  const matchById = new Map(input.matches.map((m) => [m.discId, m]));
  const groupSizes = new Map<string, number>();
  for (const e of input.evidence) groupSizes.set(groupKey(e), (groupSizes.get(groupKey(e)) ?? 0) + 1);
  const seriesOf = anilistSeries(entries);
  // AniList season numbers: the chain's count when the whole chain is loaded, else the matcher's (which
  // walked the real chain)
  const matcherSeason = new Map<string, number>();
  for (const m of input.matches) if (m.status === 'filed' && m.season !== null && !matcherSeason.has(m.entryId)) matcherSeason.set(m.entryId, m.season);
  const seasonOf = (series: Series, entryId: string): number | null => series.number.get(entryId) ?? matcherSeason.get(entryId) ?? null;

  const artById = new Map<string, { small: string; large: string }>();
  const artId = (art: { small: string; large: string } | null): string | null => {
    if (art === null) return null;
    const id = artIdOf(art);
    artById.set(id, art);
    return id;
  };

  const builds = new Map<string, TitleBuild>();
  const newTitle = (
    t: Omit<TitleBuild, 'seasons' | 'extras' | 'row' | 'series' | 'rawSeries' | 'part' | 'joined'> & {
      row?: Entry; series?: Series; rawSeries?: Series; part?: DisplayTitle; joined?: JoinedTitle;
    },
  ): TitleBuild => {
    const b: TitleBuild = {
      ...t, row: t.row ?? null, series: t.series ?? null, rawSeries: t.rawSeries ?? null, part: t.part ?? null, joined: t.joined ?? null,
      seasons: new Map(), extras: [],
    };
    builds.set(b.id, b);
    return b;
  };
  const season = (
    b: TitleBuild, s: Omit<SeasonBuild, 'discs' | 'extras' | 'fixed' | 'member' | 'seriesId'> & { readonly member?: string; readonly seriesId?: string },
    fixed = false,
  ): SeasonBuild => {
    let found = b.seasons.get(s.id);
    if (!found) {
      found = { ...s, discs: [], extras: [], fixed, member: s.member ?? null, seriesId: s.seriesId ?? null };
      b.seasons.set(s.id, found);
    }
    return found;
  };
  const entryNames = (en: Entry): TitleNames => ({ ...en.names, display: null });

  // display titles: a raw series' parts once its split links are cut; a series with no split member is its one part
  const prequels = tvPrequels(entries);
  const splitEntries = new Set([...input.splitLinks].map((key) => key.slice(key.indexOf('>') + 1)));
  const partsCache = new Map<string, readonly DisplayTitle[]>();
  const partsOf = (raw: Series): readonly DisplayTitle[] => {
    let parts = partsCache.get(raw.id);
    if (!parts) {
      parts = raw.members.some((m) => splitEntries.has(m.id))
        ? displayTitles(raw, input.splitLinks, entries)
        : [{ id: raw.id, keepsSeriesId: true, series: raw }];
      partsCache.set(raw.id, parts);
    }
    return parts;
  };
  /** The part holding a member; the part that keeps the series id for any other chain id. */
  const partHolding = (raw: Series, memberId: string): DisplayTitle =>
    partsOf(raw).find((p) => p.series.members.some((m) => m.id === memberId)) ?? partsOf(raw)[0]!;
  /** The part a title id names: the display title with that id, else the part holding it. */
  const partNamed = (raw: Series, titleId: string): DisplayTitle => partsOf(raw).find((p) => p.id === titleId) ?? partHolding(raw, titleId);
  /** The raw series a title id names: any chain id, or a split-off display title's id through its root member. */
  const rawSeriesOf = (titleId: string): Series | undefined =>
    seriesOf.get(titleId) ?? (titleId.endsWith(SPLIT_SUFFIX) ? seriesOf.get(titleId.slice(0, -SPLIT_SUFFIX.length)) : undefined);

  /** The later ends of join links that stay apart, whose series start at Season 1. */
  const separate = input.separateShows ?? new Set<string>();
  // joined titles: display titles of different raw series joined across a film or special, after the splits
  const joined = joinDisplayTitles(seriesOf, partsOf, input.joinLinks, entries, input.manualJoins);
  /** The title id a display title shows under: its joined title's, else its own. */
  const shownId = (partId: string): string => joined.get(partId)?.id ?? partId;
  /** Where a display title's seasons start in its title's season order: after the parts joined before it. */
  const orderBase = (part: DisplayTitle): number => {
    const at = joined.get(part.id)?.parts.findIndex((p) => p.part.id === part.id) ?? 0;
    return Math.max(at, 0) * PART_ORDER_SPAN;
  };

  const seriesTitle = (shown: DisplayTitle, shownRaw: Series): TitleBuild => {
    const join = joined.get(shown.id);
    const part = join ? join.parts[0]!.part : shown;
    const raw = join ? join.parts[0]!.raw : shownRaw;
    const series = join ? join.series : part.series;
    const head = series.members[0]!;
    const known = builds.get(series.id);
    if (known) return known;
    // the other seasons' names are synonyms, so the series is found by any of them
    const headNames = new Set([head.names.english, head.names.romaji, head.names.native, ...head.names.synonyms].filter((n): n is string => n !== null));
    const synonyms = [...new Set([...head.names.synonyms, ...series.members.slice(1).flatMap((m) =>
      [m.names.english, m.names.romaji, m.names.native, ...m.names.synonyms].filter((n): n is string => n !== null && n.trim() !== '' && !headNames.has(n)))])];
    return newTitle({
      id: series.id, kind: 'series', names: { ...entryNames(head), synonyms }, year: head.year, own: false, single: false, series, rawSeries: raw, part,
      joined: join,
      poster: artId(series.members.find((en) => en.poster !== null)?.poster ?? null),
      banner: artId(bannerArt(series.members.find((en) => en.banner !== null)?.banner ?? null)),
    });
  };
  const entryTitle = (en: Entry): TitleBuild => builds.get(en.id) ?? newTitle({
    id: en.id, kind: en.source === 'anilist' ? 'movie' : en.kind, names: entryNames(en), year: en.year, own: false,
    single: en.source === 'anilist' || en.kind === 'movie', row: en.source === 'anilist' ? en : undefined,
    poster: artId(en.poster), banner: artId(bannerArt(en.banner)),
  });
  const singleSeason = (b: TitleBuild, info: SeasonBuild['info']): SeasonBuild =>
    season(b, { id: `${b.id}#discs`, label: '', number: null, order: 0, info, discDbSeason: null });
  /** A plain season `n`; `of` is the id it is numbered under and `base` its place in the title's order, for a joined part. */
  const numbered = (
    b: TitleBuild, n: number, info: SeasonBuild['info'], discDbSeason: number | null, fixed = false, of?: { readonly id: string; readonly seriesId: string; readonly base: number },
  ): SeasonBuild =>
    season(b, {
      id: `${of?.id ?? b.id}#s${n}`, label: `Season ${n}`, number: n, order: (of?.base ?? 0) + n, info, discDbSeason, ...(of ? { seriesId: of.seriesId } : {}),
    }, fixed);

  const ownTitle = (t: OwnTitle): TitleBuild => {
    const existing = builds.get(t.id);
    if (existing) return existing;
    const b = newTitle({
      id: t.id, kind: t.kind, names: { english: null, romaji: null, native: null, synonyms: [], display: t.name },
      poster: null, banner: null, year: null, own: true, single: t.kind !== 'series',
    });
    if (t.kind === 'series') for (let n = 1; n <= (t.seasons ?? 0); n++) numbered(b, n, null, null, true);
    return b;
  };
  for (const t of owner.ownTitles) ownTitle(t);

  /**
   * Where a disc filed under `titleId` goes. A match names an AniList season by its entry (`season` null: that entry's
   * season, even for a bonus disc); an owner's choice names the series by any chain id and the season by number.
   * Otherwise `season` null means the only season of a one-season series, or the title's extras for an extras disc.
   * A season the entry or own title doesn't have goes to Unsorted.
   */
  const resolve = (titleId: string, seasonNo: number | null, extras: boolean, byOwner: boolean): Target | UnsortedReason => {
    if (titleId.startsWith('own:')) {
      const t = owner.ownTitles.find((o) => o.id === titleId);
      if (!t) return 'no-title';
      const b = ownTitle(t);
      if (b.single || (seasonNo === null && extras)) return { title: b, season: null };
      const n = seasonNo ?? (t.seasons === 1 ? 1 : null);
      if (n === null || n < 1 || (t.seasons !== null && n > t.seasons)) return 'no-season';
      return { title: b, season: numbered(b, n, null, null) };
    }
    const en = entries.get(titleId);
    // an AniList series, by the id of any entry in its chain, loaded or not, or by a split-off title's id; numbers are
    // raw chain places, and a member then lands in the display title that holds it
    const series = rawSeriesOf(titleId);
    if (series) {
      const home = (): TitleBuild => seriesTitle(byOwner ? partNamed(series, titleId) : partHolding(series, titleId), series);
      const memberSeason = (m: Entry, n: number): Target => {
        const part = partHolding(series, m.id);
        const b = seriesTitle(part, series);
        return {
          title: b,
          season: season(b, {
            id: `${m.id}#season`, label: m.names.english ?? m.names.romaji ?? `Season ${b.series!.number.get(m.id) ?? n}`, number: n, order: orderBase(part) + n,
            info: { episodes: m.episodes, runtimeMin: m.runtimeMin }, discDbSeason: null,
            member: m.id, seriesId: series.id,
          }),
        };
      };
      if (byOwner) {
        // any chain id names the whole series, and only the choice's season picks a season: the loaded
        // entry with that number, else a plain season of that number in the part that keeps the series id; with no
        // season, the named title's extras or Unsorted
        if (seasonNo === null) {
          const b = home();
          return extras ? { title: b, season: null } : 'no-season';
        }
        const m = series.members.find((x) => seasonOf(series, x.id) === seasonNo);
        if (m) return memberSeason(m, seasonNo);
        const keeps = partsOf(series)[0]!;
        const kept = seriesTitle(keeps, series);
        return { title: kept, season: numbered(kept, seasonNo, null, null, false, { id: keeps.id, seriesId: series.id, base: orderBase(keeps) }) };
      }
      if (!en) {
        home();
        return 'no-title';
      }
      const counted = series.number.get(en.id);
      if (seasonNo !== null && counted !== undefined && counted !== seasonNo) {
        home();
        return 'no-season';
      }
      const n = seasonNo ?? seasonOf(series, en.id);
      if (n === null) {
        const b = home();
        return extras ? { title: b, season: null } : 'no-season';
      }
      return memberSeason(en, n);
    }
    // filed under an entry that isn't loaded yet
    if (!en) return 'no-title';
    const b = entryTitle(en);
    if (b.single) return { title: b, season: null };
    const n = seasonNo ?? (extras ? null : en.seasons.length === 1 ? en.seasons[0]!.number : undefined);
    if (n === undefined) return 'no-season';
    if (n === null) return { title: b, season: null };
    const s = en.seasons.find((x) => x.number === n);
    if (!s && en.seasons.length > 0) return 'no-season';
    return { title: b, season: numbered(b, n, s ? { episodes: s.episodes, runtimeMin: s.runtimeMin } : null, n) };
  };

  /** The season a listing names, resolved as an owner's choice's season is; null when it doesn't resolve to a season. */
  const listingSeason = (titleId: string, seasonNo: number): Target | null => {
    const t = resolve(titleId, seasonNo, false, true);
    return typeof t === 'string' || t.season === null ? null : t;
  };
  /**
   * A listing's share of the disc's episodes in `target`, with how many episodes the disc has there (found with the
   * season's runtime); null when that runtime is unknown or the share runs past them.
   */
  const shareIn = (e: DiscEvidence, target: Target, share: EpisodeShare): { share: EpisodeShare; found: number } | null => {
    const row = target.title.row;
    const runtime = target.season !== null ? target.season.info?.runtimeMin ?? null : row !== null && row.format !== 'MOVIE' ? row.runtimeMin : null;
    const found = runtime !== null ? foundEpisodeCount(e.playlists, runtime) : null;
    return found === null || found < share.to ? null : { share, found };
  };

  const put = (target: Target, p: Placed, extras: boolean): void => {
    const { title: b, season: s } = target;
    if (s !== null) (extras ? s.extras : s.discs).push(p);
    else if (extras) b.extras.push(p);
    else {
      const row = b.row;
      const info = row !== null && row.format !== 'MOVIE' ? { episodes: row.episodes, runtimeMin: row.runtimeMin } : null;
      singleSeason(b, info).discs.push(p);
    }
  };

  /** The name in an owner's music choice on any disc of a music title, by title id. */
  const musicChoiceNames = new Map<string, string>();
  /** Each music title's release group. */
  const musicGroups = new Map<string, string>();
  const music = (e: DiscEvidence, group: string, name: string, choiceName: string | null): void => {
    const id = `music:${hash(group, 16)}`;
    musicGroups.set(id, group);
    const b = builds.get(id) ?? newTitle({
      id, kind: 'music', names: { english: name, romaji: null, native: null, synonyms: [], display: null },
      poster: null, banner: null, year: null, own: false, single: true,
    });
    if (choiceName !== null && !musicChoiceNames.has(id)) musicChoiceNames.set(id, choiceName);
    singleSeason(b, null).discs.push({ e, disc: null });
  };

  /**
   * A title's languages: the union over its season discs in first-seen order, each code folded by `libraryLanguage`
   * so a language a DVD and a Blu-ray spell two ways is listed once, or nothing when none is known.
   */
  const titleLanguages = (all: readonly DiscEvidence['languages'][]): { languages?: DiscLanguages } => {
    const known = all.filter((l) => l !== null);
    if (known.length === 0) return {};
    const union = (of: (l: DiscLanguages) => readonly string[]): string[] => [...new Set(known.flatMap(of).map(libraryLanguage))];
    return { languages: { audio: union((l) => l.audio), subtitles: union((l) => l.subtitles) } };
  };

  const discRef = (e: DiscEvidence): DiscRef => {
    const cut = e.path.indexOf('/');
    return {
      discId: e.discId,
      root: cut < 0 ? e.path : e.path.slice(0, cut),
      folder: cut < 0 ? '' : e.path.slice(cut + 1),
      displayName: owner.displayNames.get(e.discId) ?? null,
      dynamicRange: e.dynamicRange,
      ...(e.languages !== null ? { languages: e.languages } : {}),
      ...(e.format !== undefined ? { format: e.format } : {}),
      ...(e.threeD === true ? { threeD: true } : {}),
    };
  };

  const hidden: DiscRef[] = [];
  /**
   * Where a disc listed in a season sits among that season's discs: its own number and volume (its own choice's
   * volume, else what its names give), and the label they make.
   */
  const ownPlace = (e: DiscEvidence, own: { disc: number | null; vol: DiscVolume | null } | undefined): { disc: number | null; vol: DiscVolume | null; label?: string } => {
    const disc = own?.disc ?? null;
    const vol = own?.vol ?? discVolume(e.path);
    const label = vol !== null ? volumeLabel(vol) : disc !== null ? `Disc ${disc}` : null;
    return { disc, vol, ...(label !== null ? { label } : {}) };
  };
  /**
   * Discs with a place in a title, before re-reading, with the owner's `title` choice that put them there, and `vol`, the
   * volume and disc the disc is labelled with: its choice's volume, else (for a disc the matcher filed) what its names
   * give; never for a choice without a volume, whose number is the owner's own.
   */
  const filedDiscs: {
    e: DiscEvidence; target: Target; disc: number | null; extras: boolean; choice: TitleChoice | null; vol: DiscVolume | null;
    /** The playlist that is the title's film, on a disc of more than one (`DiscFilm`). */
    playlist?: string;
    /** Filed here by a listing beside the disc's own place: it is in no re-reading, and `editionOf` answers for the own place. */
    also?: boolean;
    /** The disc's episodes this place holds, and how many the disc has in this place's season (`found`). */
    share?: EpisodeShare;
    found?: number;
    /** A second filing in a season: the disc's own label (see `Placed.label`). */
    label?: string;
  }[] = [];
  /** `seasons`: the matcher's season for a suggestion, by entry id, where it worked one out. */
  const unsortedDiscs: { e: DiscEvidence; reason: UnsortedReason; suggestions: readonly string[]; seasons: Readonly<Record<string, number>> }[] = [];
  for (const e of input.evidence) {
    const choice = owner.choices.get(e.discId);
    const match = matchById.get(e.discId);
    let target: Target | UnsortedReason;
    let disc: number | null = null;
    let extras = false;
    if (choice) {
      if (choice.kind === 'hidden') {
        hidden.push(discRef(e));
        continue;
      }
      if (choice.kind === 'music') {
        const group = musicGroupOf(e, match, choice, input.evidence)!;
        music(e, group, match?.status === 'music' ? match.name : lastSegment(group).replace(/\.iso$/i, ''), choice.name);
        continue;
      }
      extras = choice.kind === 'extras';
      disc = choice.kind === 'title' ? choice.disc : null;
      target = resolve(choice.titleId, choice.season, extras, true);
      if (typeof target === 'string') {
        const suggestions = match?.status === 'unsorted' ? match.suggestions : match?.status === 'filed' && entries.has(match.entryId) ? [match.entryId] : [];
        unsortedDiscs.push({ e, reason: target, suggestions, seasons: matchSeasons(match) });
        continue;
      }
      const vol = choice.kind === 'title' && choice.volume !== undefined ? { volume: choice.volume, disc: choice.disc } : null;
      filedDiscs.push({ e, target, disc, extras, choice: choice.kind === 'title' ? choice : null, vol });
      continue;
    } else if (!match) {
      continue; // not matched yet
    } else if (match.status === 'music') {
      music(e, match.group, match.name, null);
      continue;
    } else if (match.status === 'unsorted') {
      unsortedDiscs.push({ e, reason: match.reason, suggestions: match.suggestions, seasons: matchSeasons(match) });
      continue;
    } else {
      extras = match.bonus;
      disc = match.disc;
      target = resolve(match.entryId, match.season, extras, false);
      if (typeof target === 'string') {
        unsortedDiscs.push({ e, reason: target, suggestions: entries.has(match.entryId) ? [match.entryId] : [], seasons: matchSeasons(match) });
        continue;
      }
    }
    // a release folder's volume is the disc's only when the matcher numbered the disc by it
    const release = releaseVolume(e.path);
    filedDiscs.push({ e, target, disc, extras, choice: null, vol: extras ? null : discVolume(e.path) ?? (release !== null && release.volume === disc ? release : null) });
  }
  // a disc listed in more than one place: a film's title lists the disc as films on a disc do (at the film's playlist
  // where the owner named one), a season of a series takes it holding the share of its episodes the listing names. A
  // listing at the disc's own title and season narrows the own filing instead of adding one.
  const listings = discListingsOf(owner);
  /** The runtime of each season a listing names, by `<title id>\n<season>`. */
  const listedRuntime = new Map<string, number>();
  if (listings.size > 0) {
    // only a title that is one film or one entry takes a disc without a season (a movie, an AniList film or OVA row, an
    // own movie), and only at a playlist the disc has
    const filmTitle = (titleId: string): Target | null => {
      if (titleId.startsWith('own:')) {
        if (owner.ownTitles.find((o) => o.id === titleId)?.kind !== 'movie') return null;
      } else {
        const en = entries.get(titleId);
        if (!en || rawSeriesOf(titleId) || !(en.source === 'anilist' || en.kind === 'movie')) return null;
      }
      const t = resolve(titleId, null, false, true);
      return typeof t !== 'string' && t.season === null && t.title.single && t.title.kind === 'movie' ? t : null;
    };
    for (const e of input.evidence) {
      const list = listings.get(e.discId);
      if (!list || owner.choices.get(e.discId)?.kind === 'hidden') continue;
      const own = filedDiscs.find((f) => f.e === e);
      for (const l of list) {
        const playlist = l.playlistId;
        if (playlist !== null && !e.playlists.some((p) => p.id === playlist)) continue;
        const target = l.season === null ? filmTitle(l.titleId) : listingSeason(l.titleId, l.season);
        if (!target) continue;
        const runtime = target.season?.info?.runtimeMin;
        if (l.season !== null && runtime != null) listedRuntime.set(`${l.titleId}\n${l.season}`, runtime);
        const shared = l.episodes !== null ? shareIn(e, target, l.episodes) : {};
        if (shared === null) continue;
        const at = { ...(playlist !== null ? { playlist } : {}), ...shared };
        if (own && own.target.title === target.title && own.target.season === target.season) Object.assign(own, own.extras ? {} : at);
        else if (l.season === null) filedDiscs.push({ e, target, disc: null, extras: false, choice: null, vol: null, ...at, also: true });
        else filedDiscs.push({ e, target, extras: false, choice: null, ...ownPlace(e, own), ...at, also: true });
      }
    }
  }
  numberByVolume(filedDiscs);
  orderByShares(filedDiscs);
  /** The runtime of the season each disc is filed in itself, by disc id. */
  const ownRuntimes = new Map<string, number | null>();
  for (const f of filedDiscs) {
    if (f.also === true || f.extras || ownRuntimes.has(f.e.discId)) continue;
    ownRuntimes.set(f.e.discId, f.target.season?.info?.runtimeMin ?? null);
  }

  // editions: each season's discs sorted into the releases they come from, before re-reading, which then reads each
  // edition's discs on their own; a disc keeps its edition wherever a re-reading shows it
  type Filed = (typeof filedDiscs)[number];
  const editionOfDisc = new Map<string, string>();
  /** The edition each filing is in: a disc of more than one film is filed once in each film's title. */
  const editionOfFiled = new Map<Filed, string>();
  /** Where each filing's edition was sorted (`<title id>\n<season id>`). */
  const sortedAtOfFiled = new Map<Filed, string>();
  /**
   * Every edition by where it was sorted and its key (`<title id>\n<season id>\n<key>`): one tag, or a disc filed in
   * two titles, gives an edition in each place, each with its own discs' facts.
   */
  const editionsAt = new Map<string, Edition>();
  /**
   * An edition tag key that joined an edition, to the key the edition goes by, keyed by the title and season the sort
   * ran in (`<title id>\n<season id>\n<key>`): one tag can join an edition in one season and found its own in another.
   */
  const editionAlias = new Map<string, string>();
  /** The title and season (`<title id>\n<season id>`) each disc's edition was sorted in. */
  const sortedIn = new Map<string, string>();
  if (input.editions !== false) {
    const groups = new Map<string, { title: TitleBuild; season: SeasonBuild | null; discs: Filed[] }>();
    for (const f of filedDiscs) {
      const { title: b, season: s } = f.target;
      // a title's own extras are in no season
      if (s === null && f.extras) continue;
      const key = `${b.id}\n${s?.id ?? '#discs'}`;
      const group = groups.get(key) ?? { title: b, season: s, discs: [] };
      group.discs.push(f);
      groups.set(key, group);
    }
    for (const { title: b, season: s, discs } of groups.values()) {
      const info = s !== null ? s.info : b.row !== null && b.row.format !== 'MOVIE' ? { episodes: b.row.episodes, runtimeMin: b.row.runtimeMin } : null;
      const plain: EditionDisc[] = discs.map((f) => ({ e: f.e, disc: f.disc, tag: f.choice?.edition ?? null, episodes: f.extras ? [] : null }));
      // a disc the sort takes for a bonus disc keeps unknown episodes, so its own excuse for a shared number stands
      const bonus = bonusDiscIds(plain);
      const known = knownEpisodes(discs.filter((f) => !f.extras && !bonus.has(f.e.discId)), info, s?.discDbSeason ?? null);
      let sorted: EditionDisc[] = plain.map((x) => (x.episodes === null ? { ...x, episodes: known.get(x.e.discId) ?? null } : x));
      // a film's releases are decided by its own rule, given as tags that never join another edition; a disc's own tag
      // names a release too, since a second release of a film is always its own edition
      const fixed = new Set<string>();
      if (isFilm(b)) {
        sorted = filmSets(sorted, input.firstSeen, bonus, entries.get(b.id)?.runtimeMin ?? b.row?.runtimeMin ?? null);
        for (const x of sorted) fixed.add(x.tag!.key);
      }
      const where = `${b.id}\n${s?.id ?? '#discs'}`;
      for (const ed of sortEditions(sorted, owner.editions, (e) => input.firstSeen(e.discId), fixed)) {
        for (const x of ed.discs) {
          const filed = discs.find((f) => f.e.discId === x.e.discId);
          if (filed) {
            editionOfFiled.set(filed, ed.key);
            sortedAtOfFiled.set(filed, where);
          }
          if (filed?.also) continue;
          editionOfDisc.set(x.e.discId, ed.key);
          sortedIn.set(x.e.discId, where);
        }
        for (const alias of ed.keys.slice(1)) editionAlias.set(`${where}\n${alias}`, ed.key);
        editionsAt.set(`${where}\n${ed.key}`, ed);
      }
    }
  }

  /**
   * The episode numbers each disc holds where that is known before editions are: its TheDiscDB hit's, when every one
   * is in the season, else from the playlists, for a set (the discs of one release folder, or of one edition tag) of
   * two or more discs numbered 1 to n whose every disc's episode count is known, numbered on through the set from 1
   * and at most the season's count. A disc on its own is never guessed (a lone volume or bonus disc can't say where it
   * starts). A disc the guess can't reach is left out (unknown). In a season with no TheDiscDB season (an AniList
   * entry) whose discs' hits name more than one TheDiscDB season, every disc is left out.
   */
  function knownEpisodes(discs: readonly Filed[], info: SeasonBuild['info'], discDbSeason: number | null): Map<string, readonly number[]> {
    const out = new Map<string, readonly number[]>();
    if (info === null) return out;
    const count = info.episodes;
    // a season TheDiscDB doesn't number (an AniList entry) whose hits name two TheDiscDB seasons: their episode numbers
    // restart, so they would clash across one release
    // a disc holding a share of its episodes here is counted by the share, never by its hit's numbers
    const hitOf = (f: Filed): DiscDbHit | null => (f.share === undefined && f.e.fingerprint !== null ? input.discdb.lookup(f.e.fingerprint) : null);
    if (discDbSeason === null) {
      const seasons = new Set(discs.flatMap((f) => hitOf(f)?.episodes.map((ep) => ep.season) ?? []));
      if (seasons.size > 1) return out;
    }
    for (const f of discs) {
      const hit = hitOf(f);
      const kept = hit?.episodes.filter((ep) => discDbSeason === null || ep.season === discDbSeason) ?? [];
      if (kept.length > 0 && kept.every((ep) => ep.episode >= 1 && (count === null || ep.episode <= count))) out.set(f.e.discId, kept.map((ep) => ep.episode));
    }
    const runtime = info.runtimeMin;
    if (runtime === null) return out;
    const sets = new Map<string, Filed[]>();
    for (const f of discs) {
      const key = f.choice?.edition ? `tag:${f.choice.edition.key}` : `set:${setOf(f.e)}`;
      sets.set(key, [...(sets.get(key) ?? []), f]);
    }
    for (const set of sets.values()) {
      // copies count once
      const byDisc = new Map<string, { disc: number | null; playlists: DiscEvidence['playlists']; share: EpisodeShare | undefined; ids: string[] }>();
      let mixed = false;
      for (const f of set) {
        const same = f.e.fingerprint ?? `id:${f.e.discId}`;
        const known = byDisc.get(same);
        if (known) {
          mixed ||= known.disc !== f.disc;
          known.ids.push(f.e.discId);
        } else byDisc.set(same, { disc: f.disc, playlists: f.e.playlists, share: f.share, ids: [f.e.discId] });
      }
      const ordered = [...byDisc.values()].sort((a, b) => (a.disc ?? Infinity) - (b.disc ?? Infinity));
      if (mixed || ordered.length < 2 || ordered.some((d, i) => d.disc !== i + 1)) continue;
      const counts = ordered.map((d) => episodeCount(d.playlists, runtime, d.share));
      if (counts.some((n) => n === null)) continue;
      const total = counts.reduce<number>((a, n) => a + n!, 0);
      if (total === 0 || (count !== null && total > count)) continue;
      let next = 1;
      ordered.forEach((d, i) => {
        const numbers = Array.from({ length: counts[i]! }, (_, k) => next + k);
        next += counts[i]!;
        for (const discId of d.ids) if (!out.has(discId)) out.set(discId, numbers);
      });
    }
    return out;
  }

  // re-reading: each AniList season as the rules read it, in a title's numbering or a raw series' own
  /**
   * Whether a raw series' own numbering shifts to the show's, as its title's does: not split, and not the later end
   * of a join (whose seasons its joined title numbers on from the earlier end's).
   */
  const rawShift = (raw: Series): boolean => shiftable(raw, input.splitLinks, separate) && !laterEnd(raw);
  /** Whether an unsplit raw series is the later end of a join: its title numbers it on from the earlier end's. */
  const laterEnd = (raw: Series): boolean => {
    const parts = partsOf(raw);
    if (parts.length !== 1) return false;
    const join = joined.get(parts[0]!.id);
    return join !== undefined && join.parts.find((x) => x.part.id === parts[0]!.id)?.key !== null;
  };
  const readCache = new Map<string, readonly ReadSeason[]>();
  const titleSeries = new Map<string, Series>();
  /** The title showing a display title, remembering its series for `titleSeasons`. */
  const showing = (part: DisplayTitle): { title: string; joined: boolean } => {
    const join = joined.get(part.id);
    const title = shownId(part.id);
    titleSeries.set(title, join?.series ?? part.series);
    return { title, joined: join !== undefined };
  };
  const readSeasons = (key: string, series: Series, plain: boolean, shift: boolean): readonly ReadSeason[] => {
    const cached = readCache.get(`${key}:${plain}:${shift}`);
    if (cached) return cached;
    const labels = seasonLabels(series, input.tmdbSeasons, owner.seasonLinks, plain, shift);
    const out = series.members.flatMap((m): ReadSeason[] => {
      const raw = seriesOf.get(m.id);
      const label = labels.get(m.id);
      const place = raw ? seasonOf(raw, m.id) : null;
      if (!raw || !label || place === null) return [];
      return [{ seriesId: raw.id, place, ...showing(partHolding(raw, m.id)), label, episodes: m.episodes, runtimeMin: m.runtimeMin }];
    });
    readCache.set(`${key}:${plain}:${shift}`, out);
    return out;
  };
  const rereadModel: RereadModel = {
    titleSeasons: (title, plain, shifted) => {
      const series = titleSeries.get(title);
      return series ? readSeasons(`title:${title}`, series, plain, shifted && shiftable(series, input.splitLinks, separate)) : [];
    },
    seriesSeasons: (seriesId, plain) => {
      const raw = seriesOf.get(seriesId);
      if (!raw) return [];
      // a join's later end is read in the numbering its joined title shows, as a shifted series is in the show's
      if (laterEnd(raw)) return rereadModel.titleSeasons(showing(partsOf(raw)[0]!).title, plain, true).filter((s) => s.seriesId === raw.id);
      return readSeasons(`raw:${raw.id}`, raw, plain, rawShift(raw));
    },
    plainTitle: (seriesId) => {
      const raw = seriesOf.get(seriesId);
      return raw ? showing(partsOf(raw)[0]!) : null;
    },
  };
  const readDisc = (f: (typeof filedDiscs)[number]): ReadDisc => {
    const { e, target: { season: s }, disc } = f;
    const raw: RawPlace | null = s !== null && s.seriesId !== null && s.number !== null ? { seriesId: s.seriesId, place: s.number } : null;
    const edition = editionOfFiled.get(f);
    return {
      ...(edition !== undefined ? { edition } : {}),
      discId: e.discId,
      slot: disc !== null ? `n${disc}` : e.fingerprint !== null ? `f${e.fingerprint}` : `d${e.discId}`,
      disc, folder: discRef(e).folder, playlists: e.playlists,
      choice: !f.extras && f.choice !== null && f.choice.season !== null && raw !== null ? { seriesId: raw.seriesId, place: f.choice.season } : null,
      keep: owner.keepAsFiled.has(e.discId),
      ...(listings.has(e.discId) ? { shared: true as const } : {}),
      shownAt: !f.extras && raw !== null && s!.member !== null ? raw : null,
      plainAt: raw !== null && s!.member === null ? raw : null,
    };
  };
  const rereadings = rereadDiscs(filedDiscs.filter((f) => !f.also).map(readDisc), rereadModel);
  /** The name a raw series' plain seasons were shown under before any join: its first display title's first member's. */
  const oldName = (seriesId: string): string => {
    const raw = seriesOf.get(seriesId);
    const names = raw ? partsOf(raw)[0]!.series.members[0]?.names : undefined;
    return names?.english ?? names?.romaji ?? names?.native ?? seriesId;
  };
  const reasonText = (r: Rereading): string => {
    const texts: Record<RereadReason, () => string> = {
      'plain-season': () => `Filed as Season ${r.filed.place} of ${oldName(r.filed.seriesId)}`,
      'parts-changed': () => `Filed as Season ${r.filed.place} before seasons had parts`,
      'box-spans-parts': () => 'Box spans both parts',
    };
    return texts[r.reason]();
  };
  const reread: CatalogueRereading[] = rereadings.map((r) => ({ ...r, reasonText: reasonText(r) }));
  const moved = new Map(reread.flatMap((r) => (r.automatic && r.target !== null ? [[r.discId, { ...r, target: r.target }] as const] : [])));
  for (const f of filedDiscs) {
    const r = f.also ? undefined : moved.get(f.e.discId);
    const shown = r ? resolve(r.target.seriesId, r.target.place, false, true) : null;
    const edition = editionOfFiled.get(f);
    const sortedAt = sortedAtOfFiled.get(f);
    const placed: Placed = {
      e: f.e, disc: f.disc, vol: f.vol, ...(edition !== undefined ? { edition } : {}), ...(sortedAt !== undefined ? { sortedAt } : {}), ...(f.playlist !== undefined ? { playlist: f.playlist } : {}),
      ...(f.share !== undefined ? { share: f.share } : {}), ...(f.also ? { also: true as const } : {}), ...(f.label !== undefined ? { label: f.label } : {}),
    };
    if (r && shown !== null && typeof shown !== 'string') put(shown, { ...placed, reread: r.reasonText }, false);
    else put(f.target, placed, f.extras);
  }

  // AniList rows (films, OVAs) tied to a series in the catalogue by a story relation are also listed under it, under
  // the display title holding the member they name
  const relatedOf = new Map<string, TitleBuild[]>();
  const seriesBuilds = [...builds.values()].filter((s) => s.series !== null);
  const shownSeriesOf = new Map<string, Series>();
  for (const [id, raw] of seriesOf) {
    if (!partsCache.has(raw.id)) continue;
    const part = partHolding(raw, id);
    shownSeriesOf.set(id, joined.get(part.id)?.series ?? part.series);
  }
  for (const b of builds.values()) {
    const row = b.row;
    if (row === null) continue;
    const parent = storyParent(row, shownSeriesOf, builds, seriesBuilds);
    if (!parent) continue;
    relatedOf.set(parent.id, [...(relatedOf.get(parent.id) ?? []), b]);
  }

  const download = (root: string): number => Number(input.downloadRoots.has(root));
  const copyOrder = (a: DiscRef, b: DiscRef): number =>
    download(a.root) - download(b.root) || naturalOrder(a.root, b.root) || naturalOrder(a.folder, b.folder);
  /** A slot's share of its disc's episodes, and the copy that holds it, for the slots `slots` makes. */
  const slotShares = new WeakMap<DiscSlot, { share: EpisodeShare; discId: string }>();
  const slots = (placed: readonly Placed[]): DiscSlot[] => {
    const byKey = new Map<string, Placed[]>();
    for (const p of placed) {
      // the same disc number, or the same content without one, is one disc with several copies; a disc listed here
      // beside its own filing is a slot of its own, with its copies
      const content = p.e.fingerprint !== null ? `f${p.e.fingerprint}` : `d${p.e.discId}`;
      const key = p.also ? `a${content}` : p.disc !== null ? `n${p.disc}` : content;
      byKey.set(key, [...(byKey.get(key) ?? []), p]);
    }
    return [...byKey.values()]
      .map((ps) => {
        const copies = ps.map((p) => discRef(p.e)).sort(copyOrder);
        const number = ps[0]!.disc;
        const vol = ps.find((p) => p.vol)?.vol ?? null;
        const own = ps.find((p) => p.label !== undefined)?.label;
        const label = own ?? (vol ? volumeLabel(vol) : number !== null ? `Disc ${number}` : (copies[0]!.displayName ?? lastSegment(copies[0]!.folder)));
        const playlist = ps.find((p) => p.playlist !== undefined)?.playlist;
        const shared = ps.find((p) => p.share !== undefined);
        const slot: DiscSlot = {
          number, label, copies,
          rereadReason: ps.find((p) => p.reread !== undefined)?.reread ?? null, episodes: null,
          ...(playlist !== undefined ? { playlistId: playlist } : {}),
          ...(ps[0]!.also ? { also: true as const } : {}),
        };
        if (shared) slotShares.set(slot, { share: shared.share!, discId: shared.e.discId });
        return slot;
      })
      .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || naturalOrder(a.copies[0]!.folder, b.copies[0]!.folder));
  };

  /**
   * TheDiscDB's episodes when every disc's first copy has a hit and no slot holds a share of its disc's episodes, else
   * the guess. Episodes play from the first copy, or from the copy holding the slot's share; a TheDiscDB episode whose
   * playlist that copy lacks plays from a copy that has it, or is left out.
   */
  const episodes = (s: SeasonBuild, discs: readonly DiscSlot[]): EpisodeRef[] | null => {
    if (s.info === null || discs.length === 0) return null;
    const shares = discs.map((d) => slotShares.get(d));
    // a slot that is one film of its disc holds that playlist alone; a slot's share is guessed from its own copy
    const copies = discs.map((d, i) => {
      const cs = d.copies.map((c): DiscEvidence => {
        const e = evidenceById.get(c.discId)!;
        return d.playlistId === undefined ? e : { ...e, playlists: e.playlists.filter((p) => p.id === d.playlistId) };
      });
      const holder = shares[i]?.discId;
      return holder === undefined ? cs : [...cs.filter((e) => e.discId === holder), ...cs.filter((e) => e.discId !== holder)];
    });
    const firsts = copies.map((cs) => cs[0]!);
    const hits = firsts.map((e) => (e.fingerprint !== null ? input.discdb.lookup(e.fingerprint) : null));
    // TheDiscDB numbers a disc's episodes, which a share by their order on the disc can't slice
    if (shares.every((x) => x === undefined) && hits.every((h) => h !== null && h.episodes.length > 0)) {
      const kept = hits.map((h) => h!.episodes.filter((ep) => s.discDbSeason === null || ep.season === s.discDbSeason));
      // TheDiscDB numbers by TMDB's seasons: numbers past this season's episode count belong to another numbering
      const count = s.info.episodes;
      const fits = count === null || kept.every((eps) => eps.every((ep) => ep.episode >= 1 && ep.episode <= count));
      const out = !fits ? [] : copies.flatMap((cs, i) => kept[i]!
        .flatMap((ep): EpisodeRef[] => {
          for (const e of cs) {
            const playlist = e.playlists.find((p) => p.id === ep.playlist);
            if (playlist) return [{ number: ep.episode, name: ep.name, runtimeMin: Math.round(playlist.durationS / 60), discId: e.discId, playlistId: ep.playlist }];
          }
          return [];
        }));
      if (out.length > 0) return out.sort((a, b) => a.number - b.number);
    }
    return guessEpisodes(s.info, firsts.map((e, i) => ({ discId: e.discId, playlists: e.playlists, ...(shares[i] ? { share: shares[i].share } : {}) })), 1);
  };

  /** Each slot with the first and last episode it holds in `list`, else as it is. */
  const withRanges = (discs: readonly DiscSlot[], list: readonly EpisodeRef[] | null): DiscSlot[] => discs.map((d) => {
    const ids = new Set(d.copies.map((c) => c.discId));
    const numbers = (list ?? []).filter((ep) => ids.has(ep.discId)).map((ep) => ep.number);
    return numbers.length === 0 ? d : { ...d, episodes: { first: Math.min(...numbers), last: Math.max(...numbers) } };
  });

  const of = (list: readonly Placed[], key: string): Placed[] => list.filter((p) => p.edition === key);
  /**
   * The key the edition named by `key` (any of its keys) goes by in season `s`: an edition tag that joined an edition
   * of the season, where its discs were sorted, names that edition. Any other key is given back as it is.
   */
  const keyIn = (s: SeasonBuild, key: string): string => {
    for (const p of [...s.discs, ...s.extras]) {
      if (p.edition === undefined) continue;
      if (p.edition === key) return key;
      const where = sortedIn.get(p.e.discId);
      if (where !== undefined && editionAlias.get(`${where}\n${key}`) === p.edition) return p.edition;
    }
    return key;
  };
  /**
   * A season's editions in the order they formed, each read where it was sorted, so a key used in two seasons or two
   * titles gives each its own facts. One key sorted in two places within a season (a box re-read into a later part,
   * beside a set filed there under the same tag) is one edition of both: `mergeEditions`.
   */
  const editionsIn = (s: SeasonBuild): Edition[] => {
    const byKey = new Map<string, Edition[]>();
    for (const p of [...s.discs, ...s.extras]) {
      if (p.edition === undefined || p.sortedAt === undefined) continue;
      const ed = editionsAt.get(`${p.sortedAt}\n${p.edition}`);
      if (!ed) continue;
      const seen = byKey.get(p.edition);
      if (!seen) byKey.set(p.edition, [ed]);
      else if (!seen.includes(ed)) seen.push(ed);
    }
    return [...byKey.values()].map(mergeEditions).sort(byFirstSeen);
  };
  /**
   * What a season shows: with two or more editions, the shown edition's discs and extras (the viewer's pick where the
   * season holds it, else the preferred edition) and every edition summed up, the preferred one first and the others
   * in the order they formed; else all of them and no editions. With filters for the title (`editionFilters`), every
   * edition says whether it matches them, and a shown edition that does not gives way to the first that does.
   * `slotCount` counts the disc and extras slots of every edition.
   */
  const showEditions = (b: TitleBuild, s: SeasonBuild): { discs: Placed[]; extras: Placed[]; editions: EditionSummary[]; slotCount: number } => {
    const byTime = editionsIn(s);
    const keys = byTime.map((ed) => ed.key);
    if (keys.length < 2) return { discs: s.discs, extras: s.extras, editions: [], slotCount: slots(s.discs).length + slots(s.extras).length };
    const ownerPick = owner.editions.preferred.get(b.id);
    const preferred = preferredEdition(sourceOf(b), byTime, ownerPick !== undefined ? keyIn(s, ownerPick) : null);
    // the switch's order: the preferred edition, then the others as they formed (never the shown one first)
    const eds = [...byTime.filter((ed) => ed.key === preferred), ...byTime.filter((ed) => ed.key !== preferred)];
    const asked = input.editionPick?.(b.id) ?? null;
    const pick = asked !== null ? keyIn(s, asked) : null;
    const filters = input.editionFilters?.(b.id) ?? null;
    // with filters, each edition is tested by the facts its offer is made of
    const matching = filters !== null && anyFilter(filters)
      ? new Set(eds.filter((ed) => editionMatches(ed, filters)).map((ed) => ed.key))
      : null;
    const unfiltered = pick !== null && keys.includes(pick) ? pick : preferred;
    const shown = matching === null || matching.has(unfiltered) ? unfiltered : (eds.find((ed) => matching.has(ed.key))?.key ?? unfiltered);
    let slotCount = 0;
    const editions = eds.map((ed): EditionSummary => {
      const discCount = slots(of(s.discs, ed.key)).length;
      slotCount += discCount + slots(of(s.extras, ed.key)).length;
      // a built label counts the discs of this season, as discCount does; a name the owner or a tag gave stays
      const built = ed.label === builtLabel(ed.region, new Set(ed.discs.map(discIdentity)).size);
      return {
        key: ed.key, label: built ? builtLabel(ed.region, discCount) : ed.label, region: ed.region, ...(ed.countries !== undefined ? { countries: ed.countries } : {}),
        publisher: ed.publisher, catalogueNumbers: ed.catalogueNumbers, languages: ed.languages,
        discCount, preferred: ed.key === preferred, shown: ed.key === shown, ...(matching !== null ? { matches: matching.has(ed.key) } : {}),
      };
    });
    return { discs: of(s.discs, shown), extras: of(s.extras, shown), editions, slotCount };
  };

  /**
   * A title's offers for the library's filters: each season's editions (a lone one too) as their facts, in the order
   * they formed, codes that name no language left out; an edition with none of them and a repeat of facts already
   * sent are dropped. A title's own extras are in no edition, so they add nothing.
   */
  const titleOffers = (seasons: readonly SeasonBuild[]): { offers?: TitleOffer[] } => {
    const offers: TitleOffer[] = [];
    const seen = new Set<string>();
    for (const s of seasons) {
      for (const ed of editionsIn(s)) {
        for (const offer of editionOffers(ed)) {
          if (offer.audio.length === 0 && offer.subtitles.length === 0 && offer.country === null) continue;
          // the same languages in another order are the same facts
          const key = JSON.stringify({ ...offer, audio: [...offer.audio].sort(), subtitles: [...offer.subtitles].sort() });
          if (seen.has(key)) continue;
          seen.add(key);
          offers.push(offer);
        }
      }
    }
    return offers.length > 0 ? { offers } : {};
  };

  const fileArt = new Map<string, string>();
  const releases = musicReleaseInfo(musicGroups, builds, input, artId, (cover) => {
    const id = folderCoverArtId(cover);
    fileArt.set(id, cover.path);
    return id;
  });

  /** A member's one TV prequel among its display title's members, else null (none, several, or only across a split). */
  const onlyPrequel = (shown: Series, memberId: string): string | null => {
    const before = [...(prequels.get(memberId) ?? [])].filter((id) => shown.members.some((m) => m.id === id));
    return before.length === 1 ? before[0]! : null;
  };
  /**
   * The display title across a split-off part's split link, and the link's key: a link into the part (its prequel
   * outside) first, else a link out of it, in member order. Its id is null when the library has no title there.
   */
  const splitFrom = (part: DisplayTitle, raw: Series): TitleDetail['splitFrom'] => {
    const inPart = new Set(part.series.members.map((m) => m.id));
    const across = (prequelId: string, entryId: string): boolean => input.splitLinks.has(linkKey(prequelId, entryId)) &&
      raw.members.some((m) => m.id === (inPart.has(entryId) ? prequelId : entryId));
    const found = (otherId: string, key: string): TitleDetail['splitFrom'] => {
      const other = partHolding(raw, otherId);
      const names = other.series.members[0]!.names;
      // the other part is a title only while a disc or choice builds it
      const titleId = shownId(other.id);
      return { titleId: builds.has(titleId) ? titleId : null, titleName: names.english ?? names.romaji ?? names.native ?? other.id, key };
    };
    for (const m of part.series.members) {
      for (const p of prequels.get(m.id) ?? []) if (!inPart.has(p) && across(p, m.id)) return found(p, linkKey(p, m.id));
    }
    for (const m of part.series.members) {
      for (const x of raw.members) if (!inPart.has(x.id) && prequels.get(x.id)?.has(m.id) && across(m.id, x.id)) return found(x.id, linkKey(m.id, x.id));
    }
    return null;
  };

  /** The first title joined into a joined title: its name (its first member's) and the join's key. */
  const joinedWith = (join: JoinedTitle | null): TitleDetail['joinedWith'] => {
    const later = join?.parts[1];
    if (!later || later.key === null) return null;
    const names = later.part.series.members[0]!.names;
    return { titleName: names.english ?? names.romaji ?? names.native ?? later.part.id, key: later.key };
  };

  const details = new Map<string, Omit<TitleDetail, 'related'>>();
  const summaries = new Map<string, TitleSummary>();
  for (const b of builds.values()) {
    const shownSeasons = [...b.seasons.values()]
      .filter((s) => s.fixed || s.discs.length > 0 || s.extras.length > 0)
      .sort((x, y) => x.order - y.order);
    // an AniList series' labels; one holding a plain `#s<n>` season is labelled by place, as the admin routes label it
    const plain = hasPlainSeasons(shownSeasons.map((s) => s.id));
    const labels = b.series ? seasonLabels(b.series, input.tmdbSeasons, owner.seasonLinks, plain, shiftable(b.series, input.splitLinks, separate)) : null;
    const joins = b.series && labels ? seasonJoins(b.series, labels, plain) : null;
    let slotCount = 0;
    const seasons: SeasonDetail[] = shownSeasons.map((s) => {
      const shown = showEditions(b, s);
      slotCount += shown.slotCount;
      const discs = slots(shown.discs);
      const list = b.own ? null : episodes(s, discs);
      const label = s.member !== null ? labels?.get(s.member) : undefined;
      const join = s.member !== null ? joins?.get(s.member) : undefined;
      return {
        id: s.id, label: s.label, number: s.number, seasonNumber: label?.season ?? s.number, part: label?.part ?? null,
        joins: join !== undefined ? { season: join } : null, prequelId: s.member !== null && b.series ? onlyPrequel(b.series, s.member) : null,
        seriesId: s.seriesId ?? b.rawSeries?.id ?? b.id,
        discs: withRanges(discs, list), episodes: list, extras: slots(shown.extras), editions: shown.editions,
      };
    });
    const extras = slots(b.extras);
    const main = [...b.seasons.values()].flatMap((s) => s.discs);
    const placed = [...[...b.seasons.values()].flatMap((s) => [...s.discs, ...s.extras]), ...b.extras];
    const release = releases.get(b.id);
    const summary: TitleSummary = {
      id: b.id, kind: b.kind, poster: release ? release.poster : b.poster, year: b.year,
      // a name in a disc's music choice follows the disc when its folder moves, so it comes first
      names: b.kind === 'music' && !b.own ? { ...b.names, display: musicChoiceNames.get(b.id) ?? owner.displayNames.get(b.id) ?? null } : b.names,
      seasons: b.single ? 0 : new Set(seasons.map((x) => x.seasonNumber).filter((n) => n !== null)).size,
      // every edition's discs count
      discs: slotCount + extras.length,
      addedAt: placed.reduce((max, p) => Math.max(max, input.addedAt.get(p.e.discId) ?? 0), 0),
      own: b.own,
      dynamicRange: bestDynamicRange(placed.map((p) => p.e.dynamicRange)),
      ...(placed.some((p) => p.e.threeD === true) ? { threeD: true } : {}),
      // a bonus DVD beside Blu-rays does not make the title a DVD; a title of nothing but extras is what its extras are
      ...((main.length > 0 ? main : placed).some((p) => p.e.format === 'dvd') ? { dvd: true } : {}),
      ...titleLanguages([...b.seasons.values()].flatMap((s) => s.discs.map((p) => p.e.languages))),
      ...(b.kind !== 'music' ? titleOffers(shownSeasons) : {}),
      ...(release ? { music: release.music } : {}),
    };
    summaries.set(b.id, summary);
    details.set(b.id, {
      title: summary, banner: b.banner, seasons, extras, seriesId: b.rawSeries?.id ?? b.id,
      splitFrom: b.part && b.rawSeries && !b.part.keepsSeriesId ? splitFrom(b.part, b.rawSeries) : null,
      joinedWith: joinedWith(b.joined),
    });
  }

  const entrySummary = (id: string): TitleSummary | null => {
    const known = summaries.get(id);
    if (known) return known;
    const en = entries.get(id);
    if (!en) return null;
    return { id, kind: en.kind, names: entryNames(en), poster: artId(en.poster), year: en.year, seasons: en.seasons.length, discs: 0, addedAt: 0, own: false };
  };
  /** Whether a suggestion has seasons: an own or listed series, a TMDB series or an AniList TV entry. */
  const hasSeasons = (t: TitleSummary): boolean => {
    const en = entries.get(t.id);
    return en ? (en.source === 'tmdb' ? en.kind === 'series' : isAnilistTv(en)) : t.kind === 'series';
  };
  /** The season the owner's Season field starts at for a suggestion, see `UnsortedSuggestion`. */
  const seasonHint = (t: TitleSummary, e: DiscEvidence, seasons: Readonly<Record<string, number>>): number | null => {
    if (!hasSeasons(t)) return null;
    const series = seriesOf.get(t.id);
    return seasons[t.id] ?? evidenceSeason(e) ?? (series ? seasonOf(series, t.id) : null);
  };
  // by folder and disc name, whichever drive they are on, numbers counting as numbers: one show's discs sit together, in order
  const afterRoot = (path: string): string => path.slice(path.indexOf('/') + 1);
  unsortedDiscs.sort((a, b) => naturalOrder(afterRoot(a.e.path), afterRoot(b.e.path)) || naturalOrder(a.e.path, b.e.path));
  const unsorted: UnsortedItem[] = unsortedDiscs.map(({ e, reason, suggestions, seasons }) => ({
    discId: e.discId,
    path: e.path,
    discTitles: e.discTitles,
    reason,
    suggestions: suggestions
      .map(entrySummary)
      .filter((s): s is TitleSummary => s !== null)
      .map((s): UnsortedSuggestion => ({ ...s, seasonHint: seasonHint(s, e, seasons) })),
    catalogueNumber: e.catalogueNumbers[0] ?? null,
    group: groupKey(e),
    groupSize: groupSizes.get(groupKey(e)) ?? 1,
  }));

  const byYear = (a: TitleSummary, b: TitleSummary): number => (a.year ?? Infinity) - (b.year ?? Infinity) || naturalOrder(a.id, b.id);
  const titles = [...summaries.values()].sort((a, b) => naturalOrder(a.id, b.id));
  /** The other display titles of a title's raw series (each raw series of a joined title) that the catalogue lists. */
  const siblings = (id: string): TitleSummary[] => {
    const b = builds.get(id);
    if (!b?.rawSeries) return [];
    const raws = b.joined ? [...new Set(b.joined.parts.map((p) => p.raw))] : [b.rawSeries];
    const out: TitleSummary[] = [];
    for (const raw of raws) {
      for (const p of partsOf(raw)) {
        const shown = shownId(p.id);
        const t = summaries.get(shown);
        if (shown !== id && t !== undefined && !out.includes(t)) out.push(t);
      }
    }
    return out;
  };
  /** The non-TV entries a joined title's links pass through that no other list names, as summaries. */
  const passedThrough = (id: string, listed: readonly TitleSummary[]): TitleSummary[] => {
    const join = builds.get(id)?.joined;
    if (!join) return [];
    const out: TitleSummary[] = [];
    for (const v of join.parts.flatMap((p) => p.via)) {
      const t = entrySummary(v);
      if (t !== null && !listed.some((x) => x.id === t.id) && !out.some((x) => x.id === t.id)) out.push(t);
    }
    return out;
  };
  const aliases = new Map<string, string>();
  for (const join of new Set(joined.values())) for (const p of join.parts.slice(1)) aliases.set(p.part.id, join.id);
  const editionParts = new Map<string, SeasonEdition>();
  /** A title's season build by the title's id or an id joined into it. */
  const seasonBuild = (titleId: string, seasonId: string): { b: TitleBuild; s: SeasonBuild } | null => {
    const b = builds.get(builds.has(titleId) ? titleId : aliases.get(titleId) ?? titleId);
    const s = b?.seasons.get(seasonId);
    return b && s ? { b, s } : null;
  };
  const editionKey = (titleId: string, seasonId: string, key: string): string => {
    const found = seasonBuild(titleId, seasonId);
    return found ? keyIn(found.s, key) : key;
  };
  /**
   * One edition's discs, extras and episodes in a season, as the season would show them with it shown. Kept only for
   * an edition the season holds, so keys a client sends never grow the memo.
   */
  const seasonEdition = (titleId: string, seasonId: string, asked: string): SeasonEdition | null => {
    const found = seasonBuild(titleId, seasonId);
    if (!found) return null;
    const { b, s } = found;
    const id = b.id;
    const key = keyIn(s, asked);
    const memo = `${id}\n${seasonId}\n${key}`;
    const known = editionParts.get(memo);
    if (known) return known;
    const placed = of(s.discs, key);
    const extras = of(s.extras, key);
    if (placed.length === 0 && extras.length === 0) return null;
    const discs = slots(placed);
    const list = b.own ? null : episodes(s, discs);
    const part: SeasonEdition = { discs: withRanges(discs, list), episodes: list, extras: slots(extras) };
    // kept and handed out by reference to every caller (and into filtered details): no caller changes it
    editionParts.set(memo, part);
    return part;
  };
  return {
    titles,
    detail(asked) {
      const id = details.has(asked) ? asked : aliases.get(asked) ?? asked;
      const d = details.get(id);
      if (!d) return null;
      const stories = (relatedOf.get(id) ?? []).map((b) => summaries.get(b.id)!);
      return { ...d, related: [...stories, ...passedThrough(id, stories), ...siblings(id)].sort(byYear) };
    },
    aliasOf: (titleId) => aliases.get(titleId) ?? null,
    unsorted,
    hidden,
    art: (id) => {
      const file = fileArt.get(id);
      return artById.get(id) ?? (file !== undefined ? { file } : null);
    },
    provisional: [...new Set([...seriesOf.values()].filter((x) => x.provisional && builds.has(x.id)).map((x) => x.id))],
    rereadings: reread,
    editionOf: (discId) => editionOfDisc.get(discId) ?? null,
    editionKey,
    seasonEdition,
    listingRuntime: (titleId, season) => listedRuntime.get(`${titleId}\n${season}`) ?? null,
    ownRuntime: (discId) => ownRuntimes.get(discId) ?? null,
  };
}

/**
 * A title's detail as asked for with `filters`, made from the detail the person gets without them (the shared one, or
 * the one built with their pick) and the season parts of the catalogue it came from (`part`, `Catalogue.seasonEdition`
 * for the title): in each season that lists editions, every edition says whether it matches (by `editionMatches`, as a
 * title's offers are made), and when the shown edition does not match the first matching one in the list is shown,
 * with its discs, episodes and extras. Equal to the detail a build with `editionFilters` gives, with no build. With no
 * filter set the detail comes back as it is; it is never changed in place.
 */
export function withEditionFilters(
  detail: TitleDetail, filters: OfferFilters, part: (seasonId: string, key: string) => SeasonEdition | null,
): TitleDetail {
  if (!anyFilter(filters)) return detail;
  const seasons = detail.seasons.map((s): SeasonDetail => {
    if (s.editions.length === 0) return s;
    const matching = new Set(s.editions.filter((ed) => editionMatches(ed, filters)).map((ed) => ed.key));
    const current = s.editions.find((ed) => ed.shown)?.key;
    const wanted = current !== undefined && matching.has(current) ? current : (s.editions.find((ed) => matching.has(ed.key))?.key ?? current);
    const swapped = wanted !== current && wanted !== undefined ? part(s.id, wanted) : null;
    const shown = swapped !== null ? wanted : current;
    const editions = s.editions.map((ed): EditionSummary => ({ ...ed, shown: ed.key === shown, matches: matching.has(ed.key) }));
    // the part's arrays are the catalogue's memo, shared by every detail made from it: never changed in place
    return swapped !== null ? { ...s, discs: swapped.discs, episodes: swapped.episodes, extras: swapped.extras, editions } : { ...s, editions };
  });
  return { ...detail, seasons };
}

/**
 * One edition made of the editions one key formed in two places within a season, oldest first: their discs together,
 * every language any of them has (the oldest's first), the publisher they share (else none), every catalogue number,
 * and the earliest first sighting. One key is one release, so it has the country of the place that leads: the oldest
 * place's, else the first later one's that knows one. That country builds the label and counts for the preferred
 * edition; when the places name more than one, all of them go in `countries`, so a country filter finds the edition
 * by either. A built label is built again from the whole; a name the owner gave is the oldest's. One edition comes
 * back as it is.
 */
function mergeEditions(found: readonly Edition[]): Edition {
  if (found.length === 1) return found[0]!;
  const eds = [...found].sort(byFirstSeen);
  const first = eds[0]!;
  const common = <T,>(of: (ed: Edition) => T | null): T | null => {
    const value = of(first);
    return eds.every((ed) => of(ed) === value) ? value : null;
  };
  const union = (of: (ed: Edition) => readonly string[]): string[] => [...new Set(eds.flatMap(of))];
  const discs = eds.flatMap((ed) => ed.discs);
  const known = [...new Set(eds.map((ed) => ed.region).filter((r) => r !== null))];
  const region = known[0] ?? null;
  const builtBefore = eds.every((ed) => ed.label === builtLabel(ed.region, new Set(ed.discs.map(discIdentity)).size));
  return {
    key: first.key, keys: union((ed) => ed.keys), discs, region, ...(known.length > 1 ? { countries: known } : {}), publisher: common((ed) => ed.publisher),
    catalogueNumbers: union((ed) => ed.catalogueNumbers),
    languages: { audio: union((ed) => ed.languages.audio), subtitles: union((ed) => ed.languages.subtitles) },
    label: builtBefore ? builtLabel(region, new Set(discs.map(discIdentity)).size) : first.label,
    firstSeen: first.firstSeen,
  };
}

/** A disc's identity for counting an edition's discs: its fingerprint, else its id, so copies count once. */
const discIdentity = (x: Edition['discs'][number]): string => x.e.fingerprint ?? `id:${x.e.discId}`;

/** Editions in the order they formed: first seen, then key. */
const byFirstSeen = (a: Edition, b: Edition): number => a.firstSeen - b.firstSeen || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** Codes that name no language. */
const NO_LANGUAGE = new Set(['und', 'zxx', 'mis', 'mul']);

/** An edition's region for the preferred-edition rule: its own, else Japan for Japanese audio only, US for English audio. */
function preferenceRegion(ed: Edition): string | null {
  if (ed.region !== null) return ed.region;
  const audio = ed.languages.audio.filter((l) => !NO_LANGUAGE.has(l));
  if (audio.length > 0 && audio.every((l) => l === 'jpn')) return 'JP';
  return audio.includes('eng') ? 'US' : null;
}

/**
 * The key of a season's preferred edition among `editions` (at least one): the owner's pick for the title when the
 * season holds it; else, for an AniList title, the first edition from Japan, and for a TMDB or own title the first
 * from the US; else the edition that was there first. An edition with no known region counts as Japan when its audio
 * is Japanese only and as the US when it has English audio, for this rule only.
 * @internal
 */
export function preferredEdition(source: 'anilist' | 'tmdb' | 'own', editions: readonly Edition[], ownerPick: string | null): string {
  if (ownerPick !== null && editions.some((ed) => ed.key === ownerPick)) return ownerPick;
  const ordered = [...editions].sort(byFirstSeen);
  const want = source === 'anilist' ? 'JP' : 'US';
  return (ordered.find((ed) => preferenceRegion(ed) === want) ?? ordered[0]!).key;
}

/** Where a title comes from, for the preferred-edition rule. */
function sourceOf(b: TitleBuild): 'anilist' | 'tmdb' | 'own' {
  if (b.own) return 'own';
  return b.series !== null || b.row !== null || b.id.startsWith('anilist:') ? 'anilist' : 'tmdb';
}

/** A film title: a movie's single season (a TMDB or own movie, or an AniList film), not an OVA or a special. */
function isFilm(b: TitleBuild): boolean {
  return b.single && b.kind === 'movie' && (b.row === null || b.row.format === 'MOVIE');
}

/**
 * A film's discs with an edition tag for each release: every set (release folder) is its own edition, since a second
 * release of a film is one whatever its numbers, unless it holds a disc an earlier set holds (a copy), its discs and
 * those of an earlier set are all numbered with no number shared (the rest of one release in another folder), or every
 * disc of it looks like a bonus disc (`bonus`, by disc id: a `Special Features` folder) and none holds a feature-length
 * playlist (half the film's `runtimeMin`, else an hour), which joins the release whose set shares its parent folder,
 * else the first. A feature release is never folded for a bonus word in its name (`Special Edition`), and sharing a
 * folder alone joins nothing: two feature releases side by side are two editions. A disc the owner tagged keeps its
 * tag. A release's key is the one the sort would give the set that founded it: `set:` and its lowest-numbered disc.
 */
function filmSets(discs: readonly EditionDisc[], firstSeen: (discId: string) => number, bonus: ReadonlySet<string>, runtimeMin: number | null): EditionDisc[] {
  const same = (x: EditionDisc): string => x.e.fingerprint ?? `id:${x.e.discId}`;
  const sets = new Map<string, EditionDisc[]>();
  for (const x of discs) if (x.tag === null) sets.set(setOf(x.e), [...(sets.get(setOf(x.e)) ?? []), x]);
  const ordered = [...sets.values()].sort((a, b) => Math.min(...a.map((x) => firstSeen(x.e.discId))) - Math.min(...b.map((x) => firstSeen(x.e.discId))) ||
    (setOf(a[0]!.e) < setOf(b[0]!.e) ? -1 : 1));
  const releases: EditionDisc[][] = [];
  /** How many of a release's first discs are the set that founded it. */
  const founders = new Map<EditionDisc[], number>();
  const numbered = (xs: readonly EditionDisc[]): boolean => xs.every((x) => x.disc !== null);
  const featureS = runtimeMin !== null && runtimeMin > 0 ? (runtimeMin * 60) / 2 : 3600;
  const hasFeature = (x: EditionDisc): boolean => x.e.playlists.some((p) => p.durationS >= featureS);
  /** The folder holding a disc's set, or '' at the top of a root. */
  const parentOf = (x: EditionDisc): string => {
    const set = setOf(x.e);
    return set.includes('/') ? set.slice(0, set.lastIndexOf('/')) : '';
  };
  for (const set of ordered) {
    const ids = new Set(set.map(same));
    const numbers = new Set(set.map((x) => x.disc));
    const extrasOnly = set.every((x) => bonus.has(x.e.discId) && !hasFeature(x));
    const parent = parentOf(set[0]!);
    const into = releases.find((r) => r.some((x) => ids.has(same(x)))) ??
      releases.find((r) => numbered(r) && numbered(set) && r.every((x) => !numbers.has(x.disc))) ??
      (extrasOnly ? (parent !== '' ? releases.find((r) => r.some((x) => parentOf(x) === parent)) : undefined) ?? releases[0] : undefined);
    if (into) into.push(...set);
    else {
      releases.push([...set]);
      founders.set(releases[releases.length - 1]!, set.length);
    }
  }
  const key = new Map<EditionDisc, string>();
  for (const r of releases) {
    // the set that founded the release names it, so a bonus folder joining it never renames it
    const low = r.slice(0, founders.get(r)).sort((a, b) => (a.disc ?? Infinity) - (b.disc ?? Infinity) || (same(a) < same(b) ? -1 : same(a) > same(b) ? 1 : 0))[0]!;
    for (const x of r) key.set(x, `set:${low.e.fingerprint ?? low.e.discId}`);
  }
  return discs.map((x) => (x.tag === null ? { ...x, tag: { key: key.get(x)! } } : x));
}

/**
 * Each music title's music info and poster: the lookup that speaks for the release unless the owner rejected
 * it, the owner's artist, and the folder cover before the lookup's. Then a name-only artist whose name normalizes the
 * same as a looked-up artist's name or alias anywhere in the catalogue takes that artist, so it is one tile.
 */
function musicReleaseInfo(
  groups: ReadonlyMap<string, string>, builds: ReadonlyMap<string, TitleBuild>, input: CatalogueInput,
  artId: (art: { small: string; large: string } | null) => string | null, fileArtId: (cover: FolderCover) => string,
): Map<string, { music: TitleMusic; poster: string | null }> {
  const out = new Map<string, { music: TitleMusic; poster: string | null }>();
  const known = new Map<string, TitleMusic['artist']>();
  for (const [id, group] of [...groups].sort((a, b) => naturalOrder(a[0], b[0]))) {
    const discs = [...builds.get(id)!.seasons.values()].flatMap((s) => s.discs.map((p) => p.e)).sort(byDiscPath);
    const choices = discs.map((e) => input.owner.choices.get(e.discId)).filter((c): c is MusicChoice => c?.kind === 'music');
    const rejectMatch = choices.some((c) => c.rejectMatch === true);
    const ownerArtist = choices.find((c) => typeof c.artist === 'string')?.artist ?? null;
    const lookup = rejectMatch ? null : releaseLookup(discs, input.music);
    const segments = group.split('/');
    const info = musicInfo({
      releaseFolder: segments[segments.length - 1]!, parentFolder: segments.length > 1 ? segments[segments.length - 2]! : null,
      evidence: discs, lookup, ownerArtist, rejectMatch,
    });
    const folder = input.folderCovers.get(group) ?? null;
    out.set(id, { music: info, poster: folder !== null ? fileArtId(folder) : artId(lookup?.cover ?? null) });
    const credited = lookup?.artists[0];
    if (credited && info.artist.id !== VARIOUS_ID && !info.artist.id.startsWith('name:')) {
      for (const name of [credited.name, ...credited.aliases.map((a) => a.name), info.artist.name, info.artist.otherName]) {
        if (name === null || name.trim() === '') continue;
        const key = artistKey(name);
        if (!known.has(key)) known.set(key, info.artist);
      }
    }
  }
  for (const [id, r] of out) {
    if (!r.music.artist.id.startsWith('name:')) continue;
    const joined = known.get(r.music.artist.id.slice('name:'.length));
    if (joined) out.set(id, { ...r, music: { ...r.music, artist: joined } });
  }
  return out;
}

/** The matcher's seasons for an Unsorted match's suggestions, or for a filed match's entry. */
function matchSeasons(m: DiscMatch | undefined): Readonly<Record<string, number>> {
  if (m?.status === 'unsorted') return m.seasons ?? {};
  if (m?.status === 'filed' && m.season !== null) return { [m.entryId]: m.season };
  return {};
}

/** The one season a disc's titles, own folder and the two folders above it name, or null for none or several. */
function evidenceSeason(e: DiscEvidence): number | null {
  const seen = new Set([...e.discTitles.map((t) => t.name), ...e.segments.slice(-3)].map((t) => parseName(t).season).filter((n): n is number => n !== null));
  return seen.size === 1 ? [...seen][0]! : null;
}

/**
 * The art id of a poster or banner's source URLs: 32 lower-case hex digits.
 * @internal
 */
export function artIdOf(art: { readonly small: string; readonly large: string }): string {
  return hash(`${art.small}\n${art.large}`, 32);
}

/** A banner has one size. */
function bannerArt(url: string | null): { small: string; large: string } | null {
  return url === null ? null : { small: url, large: url };
}

/** A slot's label from its volume: `Vol.2 · Disc 1`, or `Vol.3` for a volume of one disc. */
function volumeLabel(vol: DiscVolume): string {
  return vol.disc !== null ? `Vol.${vol.volume} · Disc ${vol.disc}` : `Vol.${vol.volume}`;
}

/**
 * In each season where an owner's choice names a volume, the discs with a known volume take running numbers by their
 * (volume, disc) pairs in order from 1, equal pairs sharing one (copies, or two editions' discs that editions tells
 * apart); discs without one keep theirs. A season with no volume choice is left as it is.
 */
function numberByVolume(filed: { target: Target; disc: number | null; extras: boolean; choice: TitleChoice | null; vol: DiscVolume | null }[]): void {
  const seasons = new Map<string, typeof filed>();
  for (const f of filed) {
    if (f.extras) continue;
    const key = `${f.target.title.id}\u0000${f.target.season?.id ?? ''}`;
    seasons.set(key, [...(seasons.get(key) ?? []), f]);
  }
  for (const discs of seasons.values()) {
    if (!discs.some((f) => f.choice?.volume !== undefined)) continue;
    const pair = (v: DiscVolume): string => `${v.volume}:${v.disc ?? 1}`;
    const order = [...new Set(discs.flatMap((f) => (f.vol ? [pair(f.vol)] : [])))].sort((a, b) => {
      const [av, ad] = a.split(':').map(Number) as [number, number];
      const [bv, bd] = b.split(':').map(Number) as [number, number];
      return av - bv || ad - bd;
    });
    for (const f of discs) if (f.vol) f.disc = order.indexOf(pair(f.vol)) + 1;
  }
}

/** Every disc's listings: the snapshot's, else its film records read as listings with no season and no episodes. */
function discListingsOf(owner: OwnerSnapshot): ReadonlyMap<string, readonly DiscListing[]> {
  if (owner.discListings) return owner.discListings;
  const films: ReadonlyMap<string, readonly DiscFilm[]> = owner.discFilms ?? new Map();
  return new Map([...films].map(([discId, list]) => [discId, list.map((f) => ({ titleId: f.titleId, season: null, playlistId: f.playlistId, episodes: null }))]));
}

/**
 * Which end of a disc's episodes a share holds: `first` for one that holds the last but not the first (the disc began
 * in another season), `last` for one that holds the first but not the last (it runs on into another); else null.
 */
function shareEdge(f: { share?: EpisodeShare; found?: number }): 'first' | 'last' | null {
  if (f.share === undefined || f.found === undefined) return null;
  if (f.share.from === 1 && f.share.to < f.found) return 'last';
  if (f.share.from > 1 && f.share.to === f.found) return 'first';
  return null;
}

/**
 * In each release of a season (the discs of one edition tag, or of one release folder) holding a disc that runs on into
 * another season or began in one, that disc sorts last or first, and the release's numbered discs take running numbers
 * in that order from the lowest number among them (copies keep sharing theirs). A disc with no number keeps none. Any
 * other release, in that season or another, is left as it is.
 */
function orderByShares(filed: { e: DiscEvidence; target: Target; disc: number | null; extras: boolean; choice: TitleChoice | null; share?: EpisodeShare; found?: number }[]): void {
  const releases = new Map<string, typeof filed>();
  for (const f of filed) {
    if (f.extras) continue;
    const set = f.choice?.edition ? `tag:${f.choice.edition.key}` : `set:${setOf(f.e)}`;
    const key = `${f.target.title.id}\u0000${f.target.season?.id ?? ''}\u0000${set}`;
    releases.set(key, [...(releases.get(key) ?? []), f]);
  }
  for (const discs of releases.values()) {
    if (!discs.some((f) => shareEdge(f) !== null)) continue;
    const rank = (f: (typeof filed)[number]): number => {
      const edge = shareEdge(f);
      return edge === 'first' ? 0 : edge === 'last' ? 2 : 1;
    };
    const unit = (f: (typeof filed)[number]): string | null => (shareEdge(f) !== null ? `x${f.e.fingerprint ?? f.e.discId}` : f.disc !== null ? `n${f.disc}` : null);
    const ordered = discs.filter((f) => unit(f) !== null)
      .sort((a, b) => rank(a) - rank(b) || (a.disc ?? Infinity) - (b.disc ?? Infinity) || a.e.path.localeCompare(b.e.path, undefined, { numeric: true }));
    const units = [...new Set(ordered.map(unit))];
    const numbers = discs.flatMap((f) => (f.disc !== null ? [f.disc] : []));
    const base = numbers.length > 0 ? Math.min(...numbers) : 1;
    for (const f of discs) {
      const u = unit(f);
      if (u !== null) f.disc = base + units.indexOf(u);
    }
  }
}

/**
 * How many episodes a disc holds for the edition sort: its episode playlists (`discEpisodeCount`), or for a disc
 * holding a share of its episodes, that share of the ones the guess finds (its play-all's parts where it has no
 * episode playlists); null when unknown or the share runs past them.
 */
function episodeCount(playlists: DiscEvidence['playlists'], runtimeMin: number, share: EpisodeShare | undefined): number | null {
  if (share === undefined) return discEpisodeCount(playlists, runtimeMin);
  const n = foundEpisodeCount(playlists, runtimeMin);
  return n === null || n < share.to ? null : share.to - share.from + 1;
}
