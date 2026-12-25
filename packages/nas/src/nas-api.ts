/** Types shared by the NAS server and the app. No runtime code. */
import type { DynamicRange } from './dynamic-range';
import type { EncodeTitle } from './encode-title';
import type { TitleOffer } from './offers';

/**
 * One disc of the NAS library, as `GET discs` lists it (server to app).
 * @internal
 */
export interface DiscEntry {
  /** The disc's id on this NAS, derived from its path, size and modification time, so a changed disc gets a new id. */
  readonly id: string;
  /** The folder's or ISO file's name. */
  readonly name: string;
  /** Root-relative, e.g. 'media5/[250226] Starfall Wanderer'. This is the key: names can repeat across roots. */
  readonly path: string;
  /**
   * A disc folder, a `.iso` file read through the UDF reader, or a cue sheet with the track files it names (a Video
   * CD image: its `path` and `name` are its folder's when it is alone there, else the cue sheet's, the name without
   * `.cue`).
   */
  readonly kind: 'folder' | 'iso' | 'cue';
  /** For a folder, the sum of its stream files' sizes (a DVD's VOBs, an HD DVD's EVOs); for an ISO, the file's size; for a cue sheet, its track files' sizes. In bytes. */
  readonly sizeBytes: number;
  /**
   * `dvd` for a DVD-Video disc (a `VIDEO_TS` folder or a DVD image), `hddvd` for an HD DVD (an `HVDVD_TS` folder or
   * image), `vcd` for a Video CD, `svcd` for a Super Video CD and `sacd` for a Super Audio CD image (these four sent
   * only to a client that announces the format); absent (from servers before DVDs too) for a Blu-ray.
   */
  readonly format?: 'bdmv' | 'dvd' | 'hddvd' | 'vcd' | 'svcd' | 'sacd';
}

/**
 * A folder of the library listing, which holds discs or other folders (server to app).
 * @internal
 */
export interface FolderEntry {
  /** The folder's own name. */
  readonly name: string;
  /** Root-relative, like `DiscEntry.path`. */
  readonly path: string;
  /** Discs below it. */
  readonly discs: number;
}

/**
 * A library root, as `GET admin/drives` lists it: its discs now, and whether the last scan found it missing or empty.
 * @internal
 */
export interface NasDrive {
  /** The root's name, the first segment of its discs' paths. */
  readonly name: string;
  /** How many discs the root holds now, kept from the last scan that found it when it is missing. */
  readonly discs: number;
  /** True when the last scan found the root's folder missing or empty. */
  readonly missing: boolean;
}

/**
 * The answer to `GET library`: one folder's subfolders and discs (server to app).
 * @internal
 */
export interface LibraryListing {
  /** The subfolders. */
  readonly folders: FolderEntry[];
  /** The discs directly in the folder. */
  readonly discs: DiscEntry[];
  /** True while a scan runs, so the listing may still grow. */
  readonly scanning: boolean;
}

/**
 * The routes a pairing code leads to: the NAS's HTTPS API base and its WebRTC signalling id.
 * @internal
 */
export interface CodeRoutes {
  /** The NAS's HTTPS API base URL; absent when the NAS has no public HTTPS address. */
  readonly https?: string;
  /** The NAS's signalling id on the rendezvous Worker (`/signal/device?nasId=`); the Worker adds it to every lookup. */
  readonly webrtc?: { readonly nasId: string };
}

/**
 * The rendezvous service's answer to `POST /codes/lookup { code }`.
 * @internal
 */
export interface CodeLookup {
  /** The NAS's id: the thumbprint of its registered key. */
  readonly nasId: string;
  /** Where the app can reach that NAS. */
  readonly routes: CodeRoutes;
}

/**
 * `POST /nas`: a NAS registers its P-256 ECDSA public key once and gets its id.
 * @internal
 */
export interface NasRegistration {
  /** The key the NAS signs its code registrations with. */
  readonly publicKeyJwk: EcPublicJwk;
}

/**
 * A P-256 public key as a JWK.
 * @internal
 */
export interface EcPublicJwk {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  /** The point's x coordinate, base64url. */
  readonly x: string;
  /** The point's y coordinate, base64url. */
  readonly y: string;
}

/**
 * `POST /codes`: a NAS registers a code by its hash. `signature` is the NAS key's ECDSA P-256 / SHA-256
 * signature (IEEE P1363, base64url) over the canonical JSON of the other fields.
 * @internal
 */
export interface CodeRegistration {
  /** The registering NAS's id. */
  readonly nasId: string;
  /** Hex SHA-256 of the normalized code. */
  readonly codeHash: string;
  /** Where the code leads; the WebRTC route is added by the Worker from `nasId`. */
  readonly routes: { readonly https?: string };
  /** Epoch ms; the Worker refuses one in the past or more than 3 days and an hour ahead (`MAX_CODE_AHEAD_MS` in `rendezvous/src/protocol.ts`: invites live 3 days). */
  readonly expiresAt: number;
  /** Base64url signature, as described above. */
  readonly signature: string;
}

/**
 * One viewing the NAS GPU is encoding, from `GET admin/encoding` (owners only).
 * @internal
 */
export interface EncodingNow {
  /** The person watching. */
  readonly personName: string;
  /** The device the viewing belongs to. */
  readonly deviceName: string;
  /** The disc's name. */
  readonly discName: string;
  readonly level: LevelId;
  /** The level's display label. */
  readonly label: string;
  /** The share of the GPU's capacity this viewing's lease holds, in percent. */
  readonly gpuPercent: number;
}

/** `GET /api/discs/<id>/manifest`: a folder disc's files, with the small ones the engine reads whole inlined. */
export interface DiscManifest {
  readonly discId: string;
  /** The disc's display name. */
  readonly name: string;
  /** Paths upper-case and relative to the disc folder, like `normalizeDiscPaths`: 'BDMV/STREAM/00001.M2TS'. */
  readonly files: readonly { readonly path: string; readonly size: number }[];
  /** The small files (metadata, not streams), by the same paths, each as the base64 of the whole file. */
  readonly inline: Readonly<Record<string, string>>;
}

/** Why the NAS's title matcher left a disc in Unsorted, shown to the owner. */
export type UnsortedReason = 'no-title' | 'several-fit' | 'no-season' | 'episode-past-season' | 'no-disc-number' | 'sources-disagree' | 'source-unreachable';

/** What a title in the library is: a series, a movie or a music release. */
export type TitleKind = 'series' | 'movie' | 'music';
/** A title's names in each form the sources give; any may be absent. */
export interface TitleNames {
  readonly english: string | null;
  /** The Japanese name in Latin letters. */
  readonly romaji: string | null;
  /** The name in the title's own language and script. */
  readonly native: string | null;
  /** Other names the title is known by; the library search matches them too. */
  readonly synonyms: readonly string[];
  /** A name the owner set for a music title, shown before the others. */
  readonly display: string | null;
}
/** What a music release is. */
export type MusicKind = 'concert' | 'album' | 'single' | 'other';
/** What the Music shelf knows about a release: its artist (grouping id, headline and native name), kind and names. */
export interface TitleMusic {
  /** The artist: `id` groups releases on one tile, `name` is the headline and `otherName` the same name in the other script, if known. */
  readonly artist: { readonly id: string; readonly name: string; readonly otherName: string | null };
  readonly kind: MusicKind;
  /** The release date as the lookup or the folder name gave it, else null. */
  readonly date: string | null;
  /** A concert's own name, else null. */
  readonly concertName: string | null;
  /** The release's title. */
  readonly title: string;
  /** True when a MusicBrainz or Discogs release backs the info. */
  readonly matched: boolean;
  /** True when the owner rejected the lookup's match, so the info comes from the folder name alone. */
  readonly rejected: boolean;
}
/** A title as a card of the library: no seasons or discs, only counts (server to app). */
export interface TitleSummary {
  /** The catalogue's id for the title; stable between runs except as `docs/known-issues.md` describes for an AniList series. */
  readonly id: string;
  readonly kind: TitleKind;
  readonly names: TitleNames;
  /** An art id for `GET art/<id>`, never a URL; null when there is no poster. */
  readonly poster: string | null;
  /** The year the title started, else null. */
  readonly year: number | null;
  /** How many seasons a series has, parts of one season counting once; 0 for a movie or music title. */
  readonly seasons: number;
  /** How many disc slots (discs and extras) the title holds; copies of a disc count once. */
  readonly discs: number;
  /** Epoch ms when the NAS first saw the newest of the title's discs. */
  readonly addedAt: number;
  /** True for a title the owner added by hand. */
  readonly own: boolean;
  /** Present on a music title only. */
  readonly music?: TitleMusic;
  /** The best HDR format among the title's discs (Dolby Vision over HDR10+ over HDR10), null when none; absent from a NAS older than it. */
  readonly dynamicRange?: DynamicRange | null;
  /** Every audio and subtitle language over the title's season discs (extras left out); absent when none is known, and from a NAS older than it. */
  readonly languages?: DiscLanguages | null;
  /** True when one of the title's discs holds a 3D picture; absent otherwise, and from a NAS older than it. */
  readonly threeD?: boolean;
  /** True when one of the title's season discs is a DVD (extras left out, unless the title has nothing else); absent otherwise, and from a NAS older than it. */
  readonly dvd?: boolean;
  /**
   * The distinct facts (languages and country) of the title's editions, season by season, for the library's filters;
   * absent when there are none, and from a NAS older than it.
   */
  readonly offers?: readonly TitleOffer[];
}
/** One copy of a disc in a title (server to app). */
export interface DiscRef {
  readonly discId: string;
  /** The library root the disc is under: the first segment of its path. */
  readonly root: string;
  /** The rest of the path below that root; empty when the disc is the root's own folder. */
  readonly folder: string;
  /** A name the owner gave the disc, else null. */
  readonly displayName: string | null;
  /** The disc's main title's HDR format from its CLPI, null for SDR; absent from a NAS older than it. */
  readonly dynamicRange?: DynamicRange | null;
  /** The audio and subtitle languages of the disc's main title; absent when unknown, and from a NAS older than it. */
  readonly languages?: DiscLanguages | null;
  /** `dvd` for a DVD, `hddvd` for an HD DVD, `vcd`, `svcd` and `sacd` for those; absent for a Blu-ray, and from a NAS older than DVD support. */
  readonly format?: 'dvd' | 'hddvd' | 'vcd' | 'svcd' | 'sacd';
  /** True when the disc holds a 3D picture; absent otherwise, and from a NAS older than it. */
  readonly threeD?: boolean;
}
/**
 * A disc's (or a title's) audio and subtitle language codes as the discs give them (ISO 639-2), in the discs' order.
 * @internal
 */
export interface DiscLanguages {
  readonly audio: readonly string[];
  readonly subtitles: readonly string[];
}
/** One disc of a season: the copies of it the library holds. */
export interface DiscSlot {
  /** The disc's number in the season, null when it has none. */
  readonly number: number | null;
  /** Shown for the slot: `Disc N`, or for a disc with no number the first copy's display name, else the last segment of its folder. */
  readonly label: string;
  /** Every copy of the disc, the preferred one first. */
  readonly copies: readonly DiscRef[];
  /**
   * When the disc is shown somewhere other than where the owner filed it (a re-reading), the reason for owners, such
   * as "Filed as Season 2 before seasons had parts"; else null. An older NAS doesn't send it; the app reads that as null.
   */
  readonly rereadReason: string | null;
  /**
   * The first and last episode numbers the disc holds, from the season's episode list; null when the list is unknown
   * or holds none of the disc's playlists, and for extras. An older NAS doesn't send it; the app reads that as null.
   */
  readonly episodes: { readonly first: number; readonly last: number } | null;
  /**
   * On a disc holding more than one film (the owner's `DiscFilm`s) where the owner named the playlist that is this
   * title's film: the slot plays it, not the disc from its start. Absent on every other disc, and from a NAS before
   * films on a disc.
   */
  readonly playlistId?: string;
  /** A second listing of a disc filed elsewhere (`DiscListing`); absent on its own filing and from older NAS servers. */
  readonly also?: true;
}
/** One episode of a season and where it plays (server to app). */
export interface EpisodeRef {
  readonly number: number;
  /** The episode's name from the metadata, else null. */
  readonly name: string | null;
  /** The runtime in minutes, else null. */
  readonly runtimeMin: number | null;
  /** The disc holding the episode (its first copy), and the playlist on that disc that plays it. */
  readonly discId: string;
  readonly playlistId: string;
  /**
   * For an episode that is one part of a playlist holding several (a play-all): where it starts and ends on the
   * playlist's time, in seconds. Absent when the playlist is the episode, and from a NAS before episodes in a play-all.
   */
  readonly startS?: number;
  readonly endS?: number;
}
/** A movie's or music title's discs are one season with `number: null` and label ''. */
export interface SeasonDetail {
  /** The season's id within the title, used in routes and subtitle attachments. */
  readonly id: string;
  readonly label: string;
  /** The season's number, null for a movie or music title's single season. */
  readonly number: number | null;
  /** The season number the library shows: parts of one season share it, while `number` stays the chain place. Null for a single season. */
  readonly seasonNumber: number | null;
  /** Which part of a split season this is (1-based), else null. */
  readonly part: number | null;
  /**
   * For an AniList season an owner can link to the season before it: the label season it would join as a part (its
   * single TV prequel's), else null (no single prequel, or a chain the library labels by place, where links do
   * nothing). An older NAS doesn't send it; the app reads that as null.
   */
  readonly joins: { readonly season: number } | null;
  /**
   * For an AniList season with exactly one TV prequel in its title, that prequel's entry id, so a client can name the
   * link between them (`<prequelId>><entry id>`) to split it off; else null, as across a link already split.
   */
  readonly prequelId: string | null;
  /**
   * The raw series id whose numbers `number` counts in, which a client writes back with `number` to file a disc in this
   * season: for a title joined from two AniList series, the series that holds this season; else the title's `seriesId`.
   */
  readonly seriesId: string;
  /** The season's discs, in disc order. */
  readonly discs: readonly DiscSlot[];
  /** The episode list, or null when the NAS can't tell which playlists are episodes (no Episodes tab then). */
  readonly episodes: readonly EpisodeRef[] | null;
  /** Discs filed as extras of this season. */
  readonly extras: readonly DiscSlot[];
  /**
   * The season's editions when it holds two or more (empty for one): `discs`, `episodes` and `extras` are the shown
   * edition's, which is the preferred one unless the viewer picked another. An older NAS doesn't send it; the app
   * reads that as empty.
   */
  readonly editions: readonly EditionSummary[];
}
/**
 * One edition of a season as the app lists it: its key, the name it shows under, its details, how many disc slots it
 * has in the season, and whether it is the preferred one and the one shown.
 * @internal
 */
export interface EditionSummary {
  readonly key: string;
  readonly label: string;
  /** A country code (`JP`, `US`), else null. */
  readonly region: string | null;
  /**
   * Every country the edition's discs give, `region` first, present only when they are more than one: one edition
   * tag sorted in two places of a season whose countries differ. The filters find the edition by any of them.
   */
  readonly countries?: readonly string[];
  readonly publisher: string | null;
  readonly catalogueNumbers: readonly string[];
  /** Audio and subtitle language codes over its discs' main playlists. */
  readonly languages: { readonly audio: readonly string[]; readonly subtitles: readonly string[] };
  readonly discCount: number;
  readonly preferred: boolean;
  readonly shown: boolean;
  /** Whether the edition has every filter the detail was asked for with; present only on a detail asked for with filters. */
  readonly matches?: boolean;
}
/**
 * `GET admin/editions/<titleId>`: a title's editions season by season, each season's as `SeasonDetail.editions` lists
 * them (empty for a season of one).
 * @internal
 */
export interface TitleEditions {
  readonly seasons: readonly {
    readonly seasonId: string;
    readonly editions: readonly EditionSummary[];
    /** How many of the season's episode pairs across editions are lined up, waiting, and can't be; absent for a season with none, and from a NAS that lines nothing up. */
    readonly lineUps?: { readonly ready: number; readonly pending: number; readonly refused: number };
  }[];
}
/** `poster` and `banner` are art ids for `GET art/<id>`, never source URLs. */
export interface TitleDetail {
  readonly title: TitleSummary;
  /** An art id, else null. */
  readonly banner: string | null;
  readonly seasons: readonly SeasonDetail[];
  /** Other titles of the same story (sequels, films) the library holds. */
  readonly related: readonly TitleSummary[];
  /** Discs filed as extras of the title as a whole. */
  readonly extras: readonly DiscSlot[];
  /**
   * The id a client sends back wherever it writes a title id (owner choices, subtitle attachments): the AniList
   * series' raw id, shared by every title split from it, else the title's own id.
   */
  readonly seriesId: string;
  /**
   * For a title split off an AniList series (one that doesn't keep the series id): the title on the other side of its
   * split link, by id and shown name, and the link's key (`<prequel id>><entry id>`). `titleId` is null when the library
   * holds no title there (no disc of that side is filed), so there is nothing to open. Null for any other title.
   */
  readonly splitFrom: { readonly titleId: string | null; readonly titleName: string; readonly key: string } | null;
  /**
   * For a title joined from two AniList series across a film or special: the name the later series had as a title of
   * its own, and the join's key (`<earlier id>~><later id>`). Null for any other title.
   */
  readonly joinedWith: { readonly titleName: string; readonly key: string } | null;
}

/**
 * The edition a title choice names: discs whose choices carry the same key are one set. A key is 1 to 128 printable
 * ASCII characters, a region two uppercase letters, a label at most 200 characters.
 * @internal
 */
export interface EditionTag {
  readonly key: string;
  readonly region?: string;
  readonly label?: string;
}

/** What the owner decided for one disc. */
export type OwnerChoice =
  /**
   * File the disc under a title, in a season (null when the title has none) and as a disc number (null to leave it to
   * the matcher), optionally in a named edition. With `volume` (1 to 1000; absent before volumes, and refused by a NAS
   * from before them), `disc` is the disc within that volume (null for a volume of one disc) and the NAS numbers the
   * season's discs by volume and disc.
   */
  | { readonly kind: 'title'; readonly titleId: string; readonly season: number | null; readonly disc: number | null; readonly volume?: number; readonly edition?: EditionTag }
  /** File the disc as music; `name` is a display name, `artist` the artist's name, `rejectMatch` drops the lookup's release. */
  | { readonly kind: 'music'; readonly name: string | null; readonly artist?: string | null; readonly rejectMatch?: boolean }
  /** File the disc as an extra of a title, or of one season of it. */
  | { readonly kind: 'extras'; readonly titleId: string; readonly season: number | null }
  /** Keep the disc out of the library listings. */
  | { readonly kind: 'hidden' };
/**
 * One film of a disc that holds more than one: the film's title, and the playlist on the disc that is the film, or
 * null for the whole disc (the film's page then opens the disc as any other, from its menu).
 * @internal
 */
export interface DiscFilm {
  readonly titleId: string;
  readonly playlistId: string | null;
}
/**
 * A disc's films as the owner set them (`GET admin/discs/<id>/films`), each with its title's name where the library
 * knows it, and the disc's playlists of five minutes or more to choose from, longest first.
 * @internal
 */
export interface DiscFilms {
  readonly films: readonly (DiscFilm & { readonly titleName: string | null })[];
  readonly playlists: readonly { readonly id: string; readonly durationS: number; readonly chapters: number }[];
}
/**
 * One place a disc is listed by the owner: a title and, for a series, a season, with the playlist that is the film or
 * the share of the disc's episodes it holds. A film has a null season and null episodes, and may name a playlist.
 * @internal
 */
export interface DiscListing {
  readonly titleId: string;
  readonly season: number | null;
  readonly playlistId: string | null;
  /** The disc's episodes, 1-based and inclusive, that this listing holds; null for all of them. Never set with a `playlistId`. */
  readonly episodes: { readonly from: number; readonly to: number } | null;
}
/**
 * A disc's listings as the owner set them, each with its title's name and how many of the disc's episodes the listing
 * finds, beside the disc's own filing and its playlists to choose from.
 * @internal
 */
export interface DiscListings {
  /** Where the disc is filed itself (its own choice or the match), null when it is filed nowhere. */
  readonly own: {
    readonly titleId: string;
    readonly season: number | null;
    readonly label: string | null;
    readonly titleName: string | null;
    readonly fromMatch: boolean;
    /**
     * How many episodes the disc holds in its own filing's season, by that season's runtime; null when the season has
     * no runtime or none is found, and from older NAS servers (absent).
     */
    readonly found?: number | null;
  } | null;
  /**
   * Each listing with its title's name and how many of the disc's episodes its season finds: null when it finds none
   * or the season has no runtime, and absent while the NAS doesn't hold the title yet (a matching run is looking it up).
   */
  readonly listings: readonly (DiscListing & { readonly titleName: string | null; readonly found?: number | null })[];
  readonly playlists: DiscFilms['playlists'];
}
/**
 * A season as the library shows it: its number and, for a split season, which part this is.
 * @internal
 */
export interface SeasonPartLabel {
  readonly season: number;
  /** 1-based within a split season, null for a season that isn't split. */
  readonly part: number | null;
}
/**
 * `GET admin/anilist-place/<anilistId>`: where an owner's choice files a disc under that AniList entry, whether or not
 * the NAS holds a disc of it. A TV entry in a chain is its series (`titleId`, as the catalogue keys it) and its season
 * number in the chain; a film, OVA or other non-TV entry is a title of its own (`anilist:<id>`) with no season. `name`
 * is what that season or title shows.
 * @internal
 */
export interface AnilistPlace {
  readonly titleId: string;
  /** The entry's place in its chain, which a choice names; null for a non-TV entry. */
  readonly season: number | null;
  readonly name: string;
  /**
   * The season and part the library shows for that place, counted within the title the library shows it under (its
   * display title, which may be a spin-off split from the series, or a title joined from two series across a film,
   * numbered through); null for a non-TV entry.
   */
  readonly label: SeasonPartLabel | null;
  /**
   * The id of the title the library shows the season under: `titleId` itself, `<member id>~split` when the series
   * is split and the entry is in a spin-off, or the earlier series' title id when the series is joined to it. Only for
   * display; a choice still names `titleId` and `season`. Null for a non-TV entry.
   */
  readonly displayTitleId: string | null;
}
/**
 * `GET admin/anilist-seasons/<anilistId>`: every member of a TV entry's chain, in place order, whether or not the NAS
 * holds a disc of it, for the owner's season picker. A choice saves the `place`.
 * @internal
 */
export interface AnilistSeasons {
  /** The series, as the catalogue keys it. */
  readonly titleId: string;
  readonly seasons: readonly {
    /** The member's place in the chain. */
    readonly place: number;
    /** The season and part the library shows for it. */
    readonly label: SeasonPartLabel;
    /** The member's name. */
    readonly name: string;
    /** The member's AniList entry id (`anilist:<n>`). */
    readonly entryId: string;
    /** The name of the title the library shows the member under (a spin-off's own name when the series is split). */
    readonly titleName: string;
  }[];
}
/**
 * One AniList entry of a season link, with the label the library shows for it.
 * @internal
 */
export interface SeasonLinkEntry {
  /** `anilist:<n>`. */
  readonly id: string;
  readonly name: string;
  readonly label: SeasonPartLabel;
}
/**
 * Where the mapping list puts an AniList entry on TMDB.
 * @internal
 */
export interface SeasonLinkTmdb {
  /** The TMDB TV series id. */
  readonly tv: number;
  /** The TMDB season number. */
  readonly season: number;
}
/**
 * A link between an AniList entry and its single TV prequel, as `GET admin/season-links` lists it: the signals that
 * decide whether the entry is the next part of its prequel's season, and the owner's setting.
 * @internal
 */
export interface SeasonLinkItem {
  /** The title the series shows as, as the catalogue keys it (a spin-off's `<member id>~split` when it is split). */
  readonly titleId: string;
  /** That title's name. */
  readonly titleName: string;
  readonly prequel: SeasonLinkEntry;
  readonly entry: SeasonLinkEntry;
  /** The mapping list's rows for the two entries, null where it has none. */
  readonly tmdb: { readonly prequel: SeasonLinkTmdb | null; readonly entry: SeasonLinkTmdb | null };
  /** Whether the mapping list puts both on the same TMDB season (1 or more); `unknown` when it can't say. */
  readonly mapping: 'same' | 'different' | 'unknown';
  /** The part marker found in the entry's names, or null. */
  readonly marker: string | null;
  /** The owner's setting for the link, or null. */
  readonly owner: 'part' | 'season' | null;
}
/**
 * `GET admin/season-links`: of the series with a filed disc, the links whose signals disagree and the owner hasn't
 * decided, and every link the owner has.
 * @internal
 */
export interface SeasonLinks {
  readonly conflicts: readonly SeasonLinkItem[];
  readonly decided: readonly SeasonLinkItem[];
}
/**
 * One end of a series link, as `GET admin/series-links` lists it.
 * @internal
 */
export interface SeriesLinkEnd {
  /** The AniList entry, `anilist:<n>`. */
  readonly id: string;
  /** The entry's name. */
  readonly name: string;
  /** The title the library shows the entry under: the series' id, or a spin-off's `<member id>~split`. */
  readonly titleId: string;
  /** That title's name. */
  readonly titleName: string;
}
/**
 * A PREQUEL/SEQUEL link of an AniList series, as `GET admin/series-links` lists it: the signals that it joins two
 * different shows, whether it is split now, and the owner's setting. A signal is null when the entries can't say.
 * @internal
 */
export interface SeriesLinkItem {
  /** The link's key, `anilist:<prequel>>anilist:<entry>`, which `PUT admin/series-links/<key>` takes. */
  readonly key: string;
  readonly prequel: SeriesLinkEnd;
  readonly entry: SeriesLinkEnd;
  /** No name of one entry contains, or shares a 6-character prefix with, a name of the other. */
  readonly namesUnrelated: boolean | null;
  /** The mapping list puts the two on different TMDB series. */
  readonly tmdbDifferent: boolean | null;
  /** The prequel started airing after the entry. */
  readonly reversedDates: boolean | null;
  /** The years between the two starts, either way round: a hint, never a signal. */
  readonly gapYears: number | null;
  /** Whether the library shows the entry as a title of its own now. */
  readonly split: boolean;
  /** The owner's setting for the link, or null. */
  readonly owner: 'spin-off' | 'same-show' | null;
}
/**
 * `GET admin/series-links`: of the series with a filed disc, the links with a signal and no owner setting, and every
 * link the owner has set.
 * @internal
 */
export interface SeriesLinks {
  readonly suggested: readonly SeriesLinkItem[];
  readonly decided: readonly SeriesLinkItem[];
}
/**
 * One end of a join link, as `GET admin/series-joins` lists it.
 * @internal
 */
export interface SeriesJoinEnd {
  /** The AniList TV entry, `anilist:<n>`. */
  readonly id: string;
  /** The entry's name. */
  readonly name: string;
  /** The name of the title the entry's own series shows as on its own (before any join). */
  readonly titleName: string;
}
/**
 * A join link between two AniList series that a film, special or other non-TV entry stands between, as
 * `GET admin/series-joins` lists it: the signals that the two are one show, whether they are joined now, and the
 * owner's setting. A signal is null when the entries can't say.
 * @internal
 */
export interface SeriesJoinItem {
  /** The link's key, `anilist:<earlier>~>anilist:<later>`, which `PUT admin/series-joins/<key>` takes. */
  readonly key: string;
  /** The earlier TV entry. */
  readonly earlier: SeriesJoinEnd;
  /** The later TV entry, the first season of its own series. */
  readonly later: SeriesJoinEnd;
  /** The names of the non-TV entries between the two, earlier first. */
  readonly via: readonly string[];
  /** A name of one contains, or shares a 6-character prefix with, a name of the other. */
  readonly namesRelated: boolean | null;
  /** The mapping list puts both on the same TMDB series. */
  readonly tmdbSame: boolean | null;
  /** The earlier entry started airing before the later one. */
  readonly datesInOrder: boolean | null;
  /** Whether the library shows the two as one title now. */
  readonly joined: boolean;
  /** The owner's setting for the link, or null; `manual` is a join the owner made by hand, with nothing between the two and no signals. */
  readonly owner: 'same-show' | 'separate' | 'manual' | null;
}
/**
 * `GET admin/series-joins`: of the series with a filed disc, the join links the rule joins or would list with no owner
 * setting, and every link the owner has set.
 * @internal
 */
export interface SeriesJoins {
  readonly suggested: readonly SeriesJoinItem[];
  readonly decided: readonly SeriesJoinItem[];
}
/**
 * A place of a re-reading: a raw series and its own chain place (what a choice stores), with the title and the label
 * the library shows for it; `label` is null when no season of the library has that place (a plain season number).
 * @internal
 */
export interface RereadingPlace {
  readonly seriesId: string;
  readonly place: number;
  /**
   * The title that shows the place, else the title the raw series shows as; null when the library builds no title for
   * it (no disc of the series is filed), so a client never links to a title that isn't there.
   */
  readonly titleId: string | null;
  readonly titleName: string;
  readonly label: SeasonPartLabel | null;
}
/**
 * One owner choice re-read from current metadata, as `GET admin/rereadings` lists it. "Move it" saves a choice of
 * `target.seriesId`, `target.place` and `disc`; a suggestion whose `target` is null offers only "Keep as filed".
 * @internal
 */
export interface RereadingItem {
  readonly discId: string;
  /** The disc's folder, under its library root. */
  readonly folder: string;
  /** Where the owner's choice filed it. */
  readonly filed: RereadingPlace;
  /** The disc number the owner's choice gave it, else null; "Move it" saves it again with the target. */
  readonly disc: number | null;
  /** Where it is shown (automatic) or suggested; null for a suggestion with no one place to suggest. */
  readonly target: RereadingPlace | null;
  readonly reason: 'plain-season' | 'parts-changed' | 'box-spans-parts';
  /** The reason in words, as the disc's mark shows it to owners. */
  readonly reasonText: string;
  /** True when the disc is shown at `target`; false for a suggestion, which moves nothing. */
  readonly automatic: boolean;
  /**
   * For a suggestion with no target, the season it means as the library numbers that title's seasons (every part of
   * it could hold the disc); null otherwise.
   */
  readonly suggestedSeason: number | null;
}
/**
 * `GET admin/rereadings`: the discs shown elsewhere than filed, and the suggestions.
 * @internal
 */
export interface Rereadings {
  readonly automatic: readonly RereadingItem[];
  readonly suggested: readonly RereadingItem[];
}
/** A title the owner added by hand, for discs the sources don't know. */
export interface OwnTitle {
  /** `own:<uuid>`. */
  readonly id: string;
  readonly kind: TitleKind;
  readonly name: string;
  /** How many seasons a series has; null for a movie or when not set. */
  readonly seasons: number | null;
}
/**
 * A title suggested for an Unsorted disc, with the season the owner's Season field starts at: the matcher's
 * season for it, else the season the disc's names give, else the entry's place in its chain; null when none is known
 * or the title has no seasons.
 */
export interface UnsortedSuggestion extends TitleSummary { readonly seasonHint: number | null }
/** A disc in Unsorted with what the owner needs to file it (server to app, owners only). */
export interface UnsortedItem {
  readonly discId: string;
  /** Root-relative path of the disc. */
  readonly path: string;
  /** The disc's own titles from `bdmt` metadata, by language code. */
  readonly discTitles: readonly { readonly lang: string; readonly name: string }[];
  readonly reason: UnsortedReason;
  readonly suggestions: readonly UnsortedSuggestion[];
  /** The first catalogue-number-like token in the disc's names, else null. */
  readonly catalogueNumber: string | null;
  /** The disc's parent folder (its path without the last segment); discs of one folder are filed together with "apply to the group". */
  readonly group: string;
  /** How many discs the group holds. */
  readonly groupSize: number;
}

/** A text subtitle file of a place: identified by name and size (its bytes stay on the device). */
export interface PlaceTextFile {
  /** The file's name and size in bytes. */
  readonly name: string; readonly size: number;
  /** Where in the playlist the file starts, in microseconds of playlist time; null for the whole playlist. */
  readonly startUs: number | null;
  /** The viewer's timing offset, in milliseconds. */
  readonly offsetMs: number;
  /** A subtitle stored on the NAS (piece 3): its id, fetched again on a resume, and its language, which Up next carries. */
  readonly subtitleId?: string; readonly language?: string;
  /** A viewer's own Anime Tosho pick: picked again from the NAS on a resume (its release listed first), carried by track name to Up next. */
  readonly fansub?: PlaceFansub;
  /**
   * On an encoded episode: the source disc and playlist the NAS subtitle belongs to (a stored subtitle's attachment, or
   * where an Anime Tosho pick was lined up), since the encode's own key is not one the subtitle store knows.
   */
  readonly source?: PlaceSubtitleSource;
}
/** The disc and playlist a NAS subtitle shown on an encoded episode was made for. */
export interface PlaceSubtitleSource {
  /** The source disc's key. */
  readonly discKey: string;
  /** The playlist on that disc. */
  readonly playlistId: string;
}
/** The Anime Tosho release, file and track of a viewer's own pick. */
export interface PlaceFansub {
  /** Anime Tosho's release id and file id. */
  readonly releaseId: number; readonly fileId: number;
  /** The subtitle track's number in that file, and its name. */
  readonly track: number; readonly trackName: string;
  /** The stretch of the playlist the pick was lined up with (`FansubPickRequest.part`), on a playlist of several episodes; picked again with it on a resume. */
  readonly part?: { readonly fromMs: number; readonly toMs: number };
}
/** The player settings a place carries, so resuming on another device sounds and looks the same (app to server and back). */
export interface PlaceSettings {
  /** The language of the chosen audio and PG tracks as the disc's stream attributes give it, which Up next picks again in the next episode; null when unknown. */
  readonly audioLanguage: string | null; readonly pgLanguage: string | null;
  readonly textFiles: readonly PlaceTextFile[];
  /** Player status registers 1 to 3: the audio stream number, the PG/text subtitle stream number with its display flag, and the angle. Used on resume. */
  readonly psr1: number; readonly psr2: number; readonly psr3: number;
  /** Whether text subtitles are on, and their scale (1 is normal). */
  readonly textOn: boolean; readonly textScale: number;
  /** The shader set's name; the resume ignores it on another device, where shaders start off. */
  readonly shaderSet: string | null;
  /** Volume from 0 to 1, and whether the player was muted. */
  readonly volume: number; readonly muted: boolean;
}
/**
 * Where an HDMV program was parked while its playlist played: what a place needs, beside the registers, to put the
 * program back exactly. The player's engine reads and restores it; the NAS only keeps it. Objects are indexes into the
 * disc's movie objects, a pc a command's index in its object.
 */
export interface ProgramPosition {
  /** The object and command that started the playlist; its end continues after it. */
  readonly playing: { readonly object: number; readonly pc: number };
  /** The object and command a RESUME goes back to, or null. */
  readonly suspended: { readonly object: number; readonly pc: number } | null;
  /** The state of the program's random numbers, a 64-bit number in decimal. */
  readonly rand: string;
  /** The navigation timer: its movie object and the seconds left (0 to 300) at the save, or null when unset. */
  readonly nvTimer: { readonly object: number; readonly remainingS: number } | null;
  /**
   * True when the playlist was opened directly and the program was parked behind it: its end is the player's
   * (`ended`), not the program's. Left out otherwise.
   */
  readonly launched?: boolean;
}

/** Where one person stopped in one playlist of a disc (see `docs/superpowers/specs/2026-10-20-permalinks-resume-design.md`). `finished` places stay for Up next, and go first when the store is full. */
export interface PlaybackPlace {
  /** The disc's key (`disc-key.ts`), and the id of the copy the place was saved on. */
  readonly discKey: string; readonly discId: string;
  /** The playlist's id, such as `00800`. */
  readonly playlistId: string;
  /** Position and playlist length, in microseconds of playlist time. */
  readonly timeUs: number; readonly durationUs: number;
  /** True once the playlist counts as watched; a finished place resumes nothing. */
  readonly finished: boolean;
  /**
   * The program running: an HDMV one, a BD-J one, a DVD's (`dvd`: a DVD title, resumed at its playlist and time, with
   * the private PG registers as `none` has), or none (a playlist picked directly).
   */
  readonly mode: 'hdmv' | 'bdj' | 'dvd' | 'none';
  /** The title number the program was in (PSR4); null when none. */
  readonly title: number | null;
  /** All 128 player status registers, in order. */
  readonly psrs: readonly number[];
  /** The general purpose registers that are not zero, by number; null when none was saved. */
  readonly gprs: Readonly<Record<number, number>> | null;
  /**
   * Where an HDMV title's program was parked while the playlist played, so a resume continues it exactly; absent or
   * null when none was saved (another mode, no program running, or a place from before positions were saved).
   */
  readonly program?: ProgramPosition | null;
  readonly settings: PlaceSettings;
  /** Epoch ms of the save; the server clamps one more than five minutes ahead of its clock. */
  readonly updatedAt: number;
  /** The name of the device that saved it. */
  readonly deviceName: string;
}
/**
 * One person's places in one disc: by playlist id, with the settings of the latest put as `defaults`.
 * @internal
 */
export interface DiscPlaces {
  /** The settings of the latest put on this disc, for a playlist that has no place of its own; null when none. */
  readonly defaults: PlaceSettings | null;
  /** The places by playlist id. */
  readonly places: Readonly<Record<string, PlaybackPlace>>;
}

/**
 * One card of the Continue watching row. `up-next` is the episode after a finished one, to start from the beginning.
 * A card of the encodes list carries `encodeId`, with `discKey` and `discId` empty and `playlistId` `mkv`; there the
 * title is the encodes show, the season its AniList entry.
 */
export interface ContinueItem {
  readonly kind: 'resume' | 'up-next';
  /** The disc's key, the disc's id and the playlist to open; as in `PlaybackPlace`. */
  readonly discKey: string; readonly discId: string; readonly playlistId: string;
  /** The encoded episode, `<titlePart>-<episode>`; only on a card of the encodes list. */
  readonly encodeId?: string;
  /** Where to resume and the playlist's length, in microseconds. */
  readonly timeUs: number; readonly durationUs: number;
  /** The catalogue title the place belongs to and its display name and poster art id; null when the disc isn't in the catalogue (or a guest may not see it). */
  readonly titleId: string | null; readonly titleName: string | null; readonly poster: string | null;
  /** The season and episode it is, when it is an episode; null otherwise. */
  readonly seasonId: string | null; readonly seasonNumber: number | null; readonly episode: number | null;
  /** Which part of the season the episode is in, when the season is split; null otherwise. */
  readonly seasonPart: number | null;
  readonly kindOfTitle: TitleKind | null;
  /** Epoch ms of the save the card comes from, and the device that made it. */
  readonly updatedAt: number; readonly deviceName: string;
  /** An Up next card's: the finished episode's settings, which carry on to the next (picked again by language); null on a resume card. */
  readonly settings: PlaceSettings | null;
}

/** How far one person is in a playlist, for the progress mark on an episode. */
export interface PlaylistProgress {
  /** Position and playlist length in microseconds. */
  readonly timeUs: number; readonly durationUs: number;
  readonly finished: boolean;
}

/**
 * What a stored subtitle is for: one episode's playlist, or the start of a chapter of a disc's playlist. `startMs`:
 * for an episode that is one part of its playlist (a play-all), where that part starts on the playlist's time, which
 * is where the subtitle is placed; absent when the playlist is the episode.
 */
export type SubtitleAttachment =
  | { readonly kind: 'episode'; readonly discKey: string; readonly playlistId: string; readonly titleId: string; readonly seasonId: string; readonly episode: number; readonly startMs?: number }
  /** `titleId`: the title it was uploaded from, so its owners still find it there when the disc is gone (listing only). */
  | { readonly kind: 'chapter'; readonly discKey: string; readonly playlistId: string; readonly chapter: number; readonly titleId?: string };
/**
 * What a subtitle is for when it is registered or moved: an episode of a title's season, or a chapter of a disc's
 * playlist (with the title it is uploaded from, which the app always sends).
 * @internal
 */
export type SubtitleFor =
  | {
    readonly kind: 'episode'; readonly titleId: string; readonly seasonId: string; readonly episode: number;
    /**
     * The key of the edition the app shows for the season, so the upload lands on that edition's disc. Left out, or a
     * key the season doesn't hold, it lands on the edition the NAS shows (the preferred one).
     */
    readonly edition?: string;
  }
  | { readonly kind: 'chapter'; readonly discId: string; readonly playlistId: string; readonly chapter: number; readonly titleId?: string };
/**
 * The body of `POST /api/subtitles`.
 * @internal
 */
export interface SubtitleCreate {
  /** The file's name, as the viewer sees it. */
  readonly name: string;
  readonly language: string;
  /** The default timing offset in milliseconds; 0 when absent. */
  readonly offsetMs?: number;
  /** What the subtitle is for. */
  readonly for: SubtitleFor;
  /** Set for a track pulled from a release's MKV: what the file says about it. */
  readonly release?: Omit<ReleaseSource, 'kind' | 'alignment' | 'linedUpOn'>;
  /** The fonts the upload will bring, by name, SHA-256 and size, so the NAS can say which its pool lacks. */
  readonly fonts?: readonly { readonly name: string; readonly sha256: string; readonly size: number }[];
  /** With `release`: the client left out some of the file's fonts (names the store can't take), so the upload is marked missing fonts. */
  readonly fontsMissing?: true;
}
/**
 * The answer to `POST /api/subtitles` for a release upload: the fonts of the request the NAS's pool doesn't hold.
 * @internal
 */
export interface SubtitleCreateRelease {
  readonly needFonts: readonly string[];
}
/**
 * The body of `PATCH /api/subtitles/<id>`: any of these.
 * @internal
 */
export type SubtitlePatch = Partial<SubtitleCreate>;
/** A subtitle file (SRT or ASS) an owner uploaded to the NAS, with its fonts. */
export interface StoredSubtitle {
  readonly id: string;
  /** The name shown in menus. */
  readonly name: string; readonly language: string;
  /** The default timing offset, in milliseconds, applied when the subtitle is picked. */
  readonly offsetMs: number;
  /** The stored file's name and size in bytes. */
  readonly fileName: string; readonly fileSize: number;
  /** The fonts uploaded with the file, by name and size in bytes. */
  readonly fonts: readonly { readonly name: string; readonly size: number; /** sha256 hex of a pooled font (fansubs); owner uploads have none. */ readonly hash?: string }[];
  readonly attachment: SubtitleAttachment;
  /** Epoch ms of the upload. */
  readonly uploadedAt: number;
  /** Who uploaded it; in answers to owners only. */
  readonly uploaderPersonId?: string;
  /** Set by the route: false when the attachment's disc or playlist no longer resolves (owners only see these). */
  readonly attached?: boolean;
  /** Set by the route for owners: a fansub lined up on a disc or playlist the episode no longer resolves to. */
  readonly stale?: boolean;
  /**
   * Set by the route in the list of every upload (`?all=1`), for an episode upload whose season a title shows: that
   * title's id, a spin-off's display id where the season is split off the series the attachment names.
   */
  readonly displayTitleId?: string;
  /** Where a fansub or a release track came from; absent for a plain owner upload. */
  readonly source?: FansubSource | ReleaseSource;
  /** A fansub whose script names fonts its archive didn't carry. */
  readonly fontsMissing?: boolean;
  /** Set only by the picks route: a viewer's own Anime Tosho pick, served from `fansubs/picks/<id>/`, not the store. */
  readonly pick?: true;
}

/** How SeaDex rates a release: its best pick, a web release, or any other. */
export type SeaDexRank = 'best' | 'web' | 'other';

/**
 * One line of a season's summary: the group that fits best and the groups whose tracks were used.
 * @internal
 */
export interface FansubSeasonLine {
  /** The release group SeaDex ranks best for the season, else null. */
  readonly bestGroup: string | null;
  /** The groups the attached tracks came from, with SeaDex's rank for each. */
  readonly usedGroups: readonly { readonly group: string; readonly rank: SeaDexRank }[];
}

/**
 * What the fansub run found for one episode.
 * @internal
 */
export interface FansubEpisodeMark {
  readonly status: 'attached' | 'not-found';
  /** Why nothing was attached, when `status` is `not-found`. */
  readonly reason?: 'no-release' | 'no-tracks' | 'service-unavailable' | 'too-large';
}

/**
 * The fansub run's state for one title; `seasons` is keyed by season id, `episodes` by `"<seasonId>#<episode>"`.
 * @internal
 */
export interface FansubTitleState {
  readonly titleId: string;
  /** Epoch ms when the last run finished; null when none has. */
  readonly lastRunAt: number | null;
  /** True while a run is in progress. */
  readonly running: boolean;
  /** True when the last run attached no track to any episode (no release found, or none gave a usable track). */
  readonly nothingFound: boolean;
  readonly seasons: Readonly<Record<string, FansubSeasonLine>>;
  readonly episodes: Readonly<Record<string, FansubEpisodeMark>>;
  /** True from a NAS that takes a release the owner chose (`FansubChosenRequest`), for a title it can take one for. */
  readonly takesChosen?: true;
}

/**
 * One file of a release the owner chose, and the episode its ticked tracks go to. A movie's file names the movie's
 * season id and episode 1.
 * @internal
 */
export interface FansubChosenItem {
  readonly fileId: number;
  readonly tracks: readonly number[];
  readonly seasonId: string;
  readonly episode: number;
}

/**
 * `POST fansubs/titles/<id>/chosen`: an Anime Tosho release's files, each sent to the episode the owner gave it, all
 * timed one way.
 * @internal
 */
export interface FansubChosenRequest {
  readonly releaseId: number;
  readonly timing: FansubPickTiming;
  readonly items: readonly FansubChosenItem[];
}

/** Why a chosen file's tracks were not attached. `release-upload`: the episode holds a release upload, which nothing replaces. */
export type FansubChosenReason = 'release-upload' | 'no-tracks' | 'too-large' | 'service-unavailable' | 'no-disc' | 'failed';

/**
 * How far a chosen release has got, file by file (`GET fansubs/titles/<id>/chosen`).
 * @internal
 */
export interface FansubChosenRun {
  readonly id: string;
  readonly state: 'running' | 'done';
  readonly items: readonly {
    readonly fileId: number;
    readonly seasonId: string;
    readonly episode: number;
    readonly state: 'waiting' | 'working' | 'attached' | 'failed';
    readonly reason?: FansubChosenReason;
  }[];
}

/** The most files one chosen release may send. @internal */
export const MAX_CHOSEN_ITEMS = 200;

/**
 * A chosen-release request from untrusted JSON, or null when it is none: exact keys, at least one file and one track
 * a file, no episode given twice.
 * @internal
 */
export function parseChosenRequest(v: unknown): FansubChosenRequest | null {
  if (typeof v !== 'object' || v === null || Object.keys(v).sort().join() !== 'items,releaseId,timing') return null;
  const { releaseId, timing: rawTiming, items } = v as Record<string, unknown>;
  const index = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max;
  const timing = parsePickTiming(rawTiming);
  if (!index(releaseId, 0xffff_ffff) || timing === null || !Array.isArray(items) || items.length < 1 || items.length > MAX_CHOSEN_ITEMS) return null;
  const out: FansubChosenItem[] = [];
  const seen = new Set<string>();
  for (const item of items as unknown[]) {
    if (typeof item !== 'object' || item === null || Object.keys(item).sort().join() !== 'episode,fileId,seasonId,tracks') return null;
    const { fileId, tracks, seasonId, episode } = item as Record<string, unknown>;
    if (!index(fileId, 0xffff_ffff) || !index(episode, 100_000) || episode < 1 || typeof seasonId !== 'string' || seasonId === '' || seasonId.length > 200) return null;
    if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 64 || !tracks.every((t) => index(t, 10_000)) || new Set(tracks).size !== tracks.length) return null;
    const key = `${seasonId}#${episode}`;
    if (seen.has(key)) return null;
    seen.add(key);
    out.push({ fileId, tracks: tracks as number[], seasonId, episode });
  }
  return { releaseId, timing, items: out };
}

/**
 * A release in `GET fansubs/search`; `seadex` is its rank in the SeaDex entry of the title the search named, else null.
 * @internal
 */
export interface ToshoSearchResult {
  /** Anime Tosho's release id. */
  readonly id: number;
  readonly title: string;
  /** Seconds since the epoch when the release was posted, as the Anime Tosho feed gives it. */
  readonly date: number;
  readonly seadex: SeaDexRank | null;
}

/**
 * `GET fansubs/releases/<id>`: its files with their ASS/SSA tracks, and the file of the episode the disc and playlist are.
 * @internal
 */
export interface ToshoReleaseFiles {
  readonly release: ToshoSearchResult;
  readonly files: readonly {
    /** Anime Tosho's file id, the file's name, and the episode its name gives (null when it names none). */
    readonly id: number; readonly name: string; readonly episode: number | null;
    /** The file's ASS/SSA subtitle tracks: the track's number in the file, its language and its name. */
    readonly tracks: readonly { readonly track: number; readonly language: string; readonly name: string }[];
  }[];
  /** The file for the episode the request's disc and playlist are, else null. */
  readonly matchedFileId: number | null;
  /** True from a NAS that takes a pick's `timing` (`FansubPickRequest.timing`); an older one doesn't send it. */
  readonly timings?: true;
}

/**
 * How a picked track is timed: lined up with the disc's audio, or left on the release's own timing, moved by
 * `offsetMs` (whole milliseconds, at most `MAX_PICK_OFFSET_MS` either way).
 * @internal
 */
export type FansubPickTiming = { readonly kind: 'line-up' } | { readonly kind: 'own'; readonly offsetMs: number };

/**
 * The furthest a pick on its own timing may be moved, in milliseconds: ten minutes.
 * @internal
 */
export const MAX_PICK_OFFSET_MS = 600_000;

/**
 * `v` as a pick's timing, or null when it is not one.
 * @internal
 */
export function parsePickTiming(v: unknown): FansubPickTiming | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { kind?: unknown; offsetMs?: unknown };
  const keys = Object.keys(o).sort().join();
  if (o.kind === 'line-up' && keys === 'kind') return { kind: 'line-up' };
  if (o.kind === 'own' && keys === 'kind,offsetMs' && Number.isInteger(o.offsetMs) && Math.abs(o.offsetMs as number) <= MAX_PICK_OFFSET_MS) {
    return { kind: 'own', offsetMs: o.offsetMs as number };
  }
  return null;
}

/**
 * The body of `POST fansubs/picks`: a track of an Anime Tosho file, lined up on this disc's playlist.
 * @internal
 */
export interface FansubPickRequest {
  /** Anime Tosho's file id and the track's number in it. */
  readonly fileId: number; readonly track: number;
  /** The disc and playlist the track is lined up on. */
  readonly discKey: string; readonly playlistId: string;
  /**
   * The stretch of the playlist the track's episode takes, in playlist milliseconds, for a playlist of several episodes:
   * the track is lined up with that stretch alone and timed from its start. Absent for a playlist of one episode.
   */
  readonly part?: { readonly fromMs: number; readonly toMs: number };
  /**
   * How the viewer wants the track timed. With it, a pick the NAS keeps timed another way is made again; without it
   * (Up next, a resume, an older app) the kept pick is used as it is, and a new one is lined up.
   */
  readonly timing?: FansubPickTiming;
}

/** The body of `POST fansubs/batches` (and the query of its preview): a release's track, for every other episode of the season of the one playing. */
export interface FansubBatchRequest {
  /** Anime Tosho's id of the release. */
  readonly releaseId: number;
  /** The track's listed name, matched in each episode's file as Up next matches it. */
  readonly trackName: string;
  /** The disc and playlist of the episode playing. */
  readonly discKey: string; readonly playlistId: string;
  /** How every pick of the batch is timed, as `FansubPickRequest.timing`; lined up without it. */
  readonly timing?: FansubPickTiming;
}

/** One episode of a batch: a pick of the batch's track on the disc and playlist Up next would play. */
export interface FansubBatchItem {
  /** The episode's number in its season. */
  readonly episode: number;
  /** The disc and playlist the pick is lined up on. */
  readonly discKey: string; readonly playlistId: string;
  /** Where its pick is: waiting its turn, being fetched, being lined up, kept, or given up on. */
  readonly status: 'queued' | 'downloading' | 'lining-up' | 'ready' | 'failed';
  /** The pick's id, once ready. */
  readonly pickId?: string;
  /** Why it failed: the batch was stopped, Anime Tosho couldn't be reached, the file or track isn't there, or the track is empty. */
  readonly reason?: 'stopped' | 'unavailable' | 'not-found' | 'empty';
}

/** `GET fansubs/batches/<id>`: a batch of picks and how far it has got. */
export interface FansubBatch {
  readonly id: string;
  /** Running until every item is ready or failed (`done`), or until the viewer stops it (`stopped`). */
  readonly state: 'running' | 'done' | 'stopped';
  /** Later episodes first, then earlier ones. */
  readonly items: readonly FansubBatchItem[];
}

/** `GET fansubs/picks/status?fileId&track&discKey&playlistId`: how far a pick has got; `none` when it is neither kept nor being made. */
export interface FansubPickStatus {
  readonly stage: 'downloading' | 'lining-up' | 'ready' | 'none';
}

/** A viewer's pick: shaped as a stored subtitle, its files under `fansubs/picks/<id>/`. */
export type FansubPick = StoredSubtitle & { readonly pick: true; readonly source: FansubSource };

/** How a fansub's timing was lined up with the disc's audio. */
export type FansubAlignment =
  /** One offset for the whole track, in milliseconds, with the aligner's confidence. */
  | { readonly kind: 'offset'; readonly offsetMs: number; readonly confidence: number }
  /** A different offset from each `fromMs` (milliseconds in the subtitle track's own time, before any offset) on, for a stretch where the disc and the release differ. */
  | { readonly kind: 'split'; readonly parts: readonly { readonly fromMs: number; readonly offsetMs: number }[]; readonly confidence: number }
  /** No line-up found; the track keeps its own timing. */
  | { readonly kind: 'none'; readonly reason: 'no-speech' | 'low-confidence' }
  /** The owner chose the release's own timing. */
  | { readonly kind: 'original' };

/** A subtitle track fetched from Anime Tosho, and the disc and playlist it was lined up on. */
export interface FansubSource {
  readonly kind: 'fansub';
  /** The release group. */
  readonly group: string;
  /** The tracker the release came from, as SeaDex names it. */
  readonly tracker: string;
  readonly rank: SeaDexRank;
  /** Anime Tosho's file id, the track's number in it and its name. */
  readonly toshoFileId: number;
  readonly track: number;
  readonly trackName: string;
  readonly alignment: FansubAlignment;
  /** The disc and playlist the timing was worked out against, and where on the playlist the track starts when it was lined up with one part of it (`FansubPickRequest.part`). */
  readonly linedUpOn: { readonly discKey: string; readonly playlistId: string; readonly fromMs?: number };
  /** True when the owner chose the release and the episode themselves: the nightly pass leaves that episode alone. */
  readonly chosen?: true;
}

/** A subtitle track an owner pulled from a release's MKV, and the disc and playlist it was lined up on. */
export interface ReleaseSource {
  readonly kind: 'release';
  /** The release group, when the file name gives one. */
  readonly group: string | null;
  /** The MKV's name and size in bytes, and the track's number and name in it. */
  readonly fileName: string;
  readonly fileSize: number;
  readonly track: number;
  readonly trackName: string;
  /** How the timing was lined up; null while the upload waits to be. */
  readonly alignment: FansubAlignment | null;
  /** The disc and playlist the timing was worked out against; null while waiting. */
  readonly linedUpOn: { readonly discKey: string; readonly playlistId: string; readonly fromMs?: number } | null;
}

/** True for a stored subtitle that came from a release's MKV. */
export function isRelease(s: StoredSubtitle): s is StoredSubtitle & { source: ReleaseSource } {
  return s.source?.kind === 'release';
}

/** True for a stored subtitle that came from Anime Tosho. */
export function isFansub(s: StoredSubtitle): s is StoredSubtitle & { source: FansubSource } {
  return s.source?.kind === 'fansub';
}

/**
 * The quality levels a disc can be served at; `original` is the disc's own bytes.
 * @internal
 */
export type LevelId = 'original' | 'h264-1080' | 'phone-720' | 'hevc-1080' | 'hevc-1080-hdr' | 'h264-1080-sdr';

/**
 * Why a level isn't available: `no-encoder` when the NAS's encoder for its codec failed its self-test (or has none).
 * @internal
 */
export type LevelReason = 'unplayable' | 'no-encoder' | 'no-hevc' | 'no-hevc10' | 'no-hdr-display' | 'busy';

/**
 * One entry of `GET discs/<id>/levels`.
 * @internal
 */
export interface LevelInfo {
  readonly level: LevelId;
  readonly label: string;
  /** The rate the level travels at (its byte budget over the main clip's film, padding included), Mbps to 0.1. */
  readonly budgetMbps: number;
  readonly available: boolean;
  readonly reason?: LevelReason;
}

/**
 * A version of a disc: a level with the audio stream it keeps (`audio` is 1-based, as PSR1).
 * @internal
 */
export interface LevelAt {
  /** The level; `original` is the disc's own bytes. */
  readonly level: LevelId;
  readonly audio: number;
}

/* The encodes library (`/api/encodes/…`): the NAS's encoded episodes, grouped by show (AniList, TMDB or the owner's own titles). */

/** One episode of a season. */
export interface EncodeEpisode {
  readonly episode: number;
  /** The encode's id, `<titlePart>-<episode>` (`990001-3`, `tv990101s1-2`, …). */
  readonly id: string;
  /** The episode's title from its tags, else null. */
  readonly title: string | null;
  /** The episode's length in milliseconds. */
  readonly durationMs: number;
}

/**
 * One row of a show with encodes: an AniList entry (a TV season, a film, or another row such as an OVA), a TMDB
 * series' season, a TMDB film, or an own title (by season, or one row). Only rows with encodes exist.
 */
export interface EncodeSeason {
  /** The title the row's encodes are tagged with. */
  readonly title: EncodeTitle;
  /** The AniList entry's id, else null. */
  readonly anilistId: number | null;
  /** The row's display name. */
  readonly name: string;
  readonly kind: 'season' | 'film' | 'other';
  /** The season's number (its place in an AniList series' chain, a TMDB or own title's season number), else null. */
  readonly number: number | null;
  /** The season and part the library shows, when a label was given for the row; null otherwise. */
  readonly label: { readonly season: number; readonly part: number | null } | null;
  /** The row's episodes, by number. */
  readonly episodes: readonly EncodeEpisode[];
}

/** A show: a series' seasons then its films and others, or one film. `poster` is an art id, never a URL. */
export interface EncodeShow {
  /**
   * An AniList show's root entry id, as a string, or `<n>~split` for a show split off its AniList series (its own
   * root entry's number); `tv<tmdbId>` for a TMDB series, `mv<tmdbId>` for a TMDB film, `own<32 hex>` for an own title.
   */
  readonly id: string;
  readonly name: string;
  /** An art id for `GET art/<id>`; null when there is none. */
  readonly poster: string | null;
  readonly seasons: readonly EncodeSeason[];
}

/**
 * `GET encodes/status`. `scanning` while the first scan runs; `rootMissing`, `rootEmpty` and `scanError` are the index's state.
 * @internal
 */
export interface EncodesStatus {
  /** False when the NAS has no encodes folder (`ENCODES_DIR`); `count` is then 0 and the other fields are absent. */
  readonly configured: boolean;
  /** How many encodes the index lists. */
  readonly count?: number;
  readonly scanning?: boolean;
  readonly rootMissing?: boolean;
  readonly rootEmpty?: boolean;
  readonly scanError?: string;
}

/* The remux folder (`/api/remuxes/…`): the owner's finished remuxes, uploaded into release folders. Owner devices only. */

/**
 * `GET remuxes/status`. `available` is false while the remux folder (`REMUX_DIR`) is missing, and `freeBytes` then null.
 * @internal
 */
export interface RemuxesStatus {
  readonly configured: true;
  readonly available: boolean;
  /** Free bytes on the folder's disk, or null when they can't be read. */
  readonly freeBytes: number | null;
}

/**
 * A release folder of `GET remuxes/folders`: its name and its `.mkv` files, relative to it (`Extras/<name>.mkv` included).
 * @internal
 */
export interface RemuxFolder {
  readonly name: string;
  readonly files: readonly string[];
}

/**
 * `GET remuxes/folders`: the release folders at the top of the remux folder, by name.
 * @internal
 */
export interface RemuxFolderList {
  readonly folders: readonly RemuxFolder[];
}

/**
 * `POST remuxes/uploads`: a remux's size and SHA-256 (hex), its release folder (one path segment) and its file
 * (`<name>.mkv` or `Extras/<name>.mkv`); `replace` lets it replace a file already there.
 * @internal
 */
export interface RemuxUploadOpen {
  readonly size: number;
  readonly sha256: string;
  readonly folder: string;
  readonly file: string;
  readonly replace?: boolean;
}

/**
 * The answer to `POST remuxes/uploads`: the upload's id and the byte ranges it already holds (inclusive).
 * @internal
 */
export interface RemuxUploadOpened {
  readonly id: string;
  readonly ranges: readonly (readonly [number, number])[];
}

/**
 * The answer to `POST remuxes/uploads/<id>/complete`: where the remux was filed, `<folder>/<file>`.
 * @internal
 */
export interface RemuxUploadFiled {
  readonly path: string;
}

/**
 * A show of `GET encodes/shows`.
 * @internal
 */
export interface EncodeShowSummary {
  readonly id: string;
  readonly name: string;
  readonly poster: string | null;
  /** How many episodes the show has in all. */
  readonly episodeCount: number;
  /** The AniList ids of the show's seasons, films and other entries: where an episode's show is found in one request. */
  readonly anilistIds: readonly number[];
  /** The title parts (`titlePart`) of the show's rows, AniList's included. */
  readonly titles: readonly string[];
}

/**
 * `GET encodes/shows`: the shows by name, and for owners the files the index could not file (paths under the encodes folder).
 * @internal
 */
export interface EncodeShowList {
  readonly shows: readonly EncodeShowSummary[];
  readonly unfiled?: readonly { readonly path: string; readonly size: number }[];
}

/**
 * An encoded episode's track, as `GET encodes/<id>` lists it (`codec` is the Matroska codec id, such as `V_AV1`).
 * @internal
 */
export interface EncodeTrackInfo {
  readonly kind: 'video' | 'audio' | 'subtitle';
  readonly codec: string;
  /** The track's language as the file gives it (ISO 639-2). */
  readonly language: string;
  readonly name: string;
  /** The file's default and forced flags for the track. */
  readonly isDefault: boolean;
  readonly isForced: boolean;
}

/**
 * `GET encodes/<id>`: an encoded episode as the NAS indexed it. Times are in milliseconds.
 * @internal
 */
export interface EncodeDetail {
  /** `<titlePart>-<episode>` (`encode-id.ts`): `990001-3` for an AniList entry, `tv990101s1-2`, `mv990102-1`, `own<hex>-4`. */
  readonly id: string;
  /** The title the episode's tags name; absent from a NAS from before titles beyond AniList (an AniList title then). */
  readonly title?: EncodeTitle;
  /** The `TITLE_NAME` tag, the title's name when the NAS has no metadata for it; absent from an older NAS. */
  readonly titleName?: string | null;
  /** The title's AniList id, else null; kept for clients from before titles beyond AniList. */
  readonly anilistId: number | null;
  readonly episode: number;
  readonly episodeTitle: string | null;
  /** The source disc's key and playlist, from the `SEIKOU_DISC_KEY` and `SEIKOU_PLAYLIST` tags; null when the file has none. */
  readonly discKey: string | null;
  readonly playlistId: string | null;
  /** Where the episode starts in that playlist, in milliseconds (`SEIKOU_EPISODE_START_MS`); null when not tagged. */
  readonly episodeStartMs: number | null;
  /** The file's size in bytes and its modification time in epoch ms. */
  readonly size: number;
  readonly mtimeMs: number;
  readonly durationMs: number;
  /** The chapters by start and end in milliseconds (end null when the file gives none), and their names. */
  readonly chapters: readonly { readonly startMs: number; readonly endMs: number | null; readonly name: string | null }[];
  readonly tracks: readonly EncodeTrackInfo[];
}

/**
 * A language preference: `auto` (the disc decides, or the browser's language for menus) or ISO 639-2/B letters (`jpn`).
 * @internal
 */
export type LanguagePref = 'auto' | string;

/**
 * A country preference: `auto` (the browser's region) or ISO 3166-1 alpha-2 letters in lower case (`us`).
 * @internal
 */
export type CountryPref = 'auto' | string;

/**
 * A Blu-ray region preference: `auto` (from the country) or a region letter.
 * @internal
 */
export type RegionPref = 'auto' | 'A' | 'B' | 'C';

/**
 * What a person wants discs to start with: written to the player's registers (PSR16-20) as a disc opens.
 * @internal
 */
export interface DiscPreferences {
  /** Preferred audio language (PSR16). */
  readonly audioLanguage: LanguagePref;
  /** Preferred subtitle language (PSR17). */
  readonly subtitleLanguage: LanguagePref;
  /** Preferred menu language (PSR18). */
  readonly menuLanguage: LanguagePref;
  /** Country (PSR19). */
  readonly country: CountryPref;
  /** Blu-ray region (PSR20). */
  readonly region: RegionPref;
  /**
   * When a playlist's subtitles are shown if the disc did not choose: absent is Auto (in the preferred subtitle
   * language, unless the sound is in it), `disc` leaves it to the disc and the viewer. Only ever stored as `disc`, so
   * that a server from before the setting, which refuses a field it does not know, still takes every other save.
   */
  readonly subtitleDisplay?: 'disc';
}

/**
 * Every disc preference left to Auto.
 * @internal
 */
export const AUTO_DISC_PREFERENCES: DiscPreferences = { audioLanguage: 'auto', subtitleLanguage: 'auto', menuLanguage: 'auto', country: 'auto', region: 'auto' };

const DISC_PREFERENCE_KEYS = ['audioLanguage', 'subtitleLanguage', 'menuLanguage', 'country', 'region'] as const;

const isLanguagePref = (v: unknown): v is LanguagePref => v === 'auto' || (typeof v === 'string' && /^[a-z]{3}$/.test(v));
const isCountryPref = (v: unknown): v is CountryPref => v === 'auto' || (typeof v === 'string' && /^[a-z]{2}$/.test(v));
const isRegionPref = (v: unknown): v is RegionPref => v === 'auto' || v === 'A' || v === 'B' || v === 'C';

/**
 * Reads stored or received disc preferences: null unless `v` is an object; each field that is missing or not valid is
 * Auto, and unknown fields are dropped.
 * @internal
 */
export function parseDiscPreferences(v: unknown): DiscPreferences | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return {
    audioLanguage: isLanguagePref(o.audioLanguage) ? o.audioLanguage : 'auto',
    subtitleLanguage: isLanguagePref(o.subtitleLanguage) ? o.subtitleLanguage : 'auto',
    menuLanguage: isLanguagePref(o.menuLanguage) ? o.menuLanguage : 'auto',
    country: isCountryPref(o.country) ? o.country : 'auto',
    region: isRegionPref(o.region) ? o.region : 'auto',
    ...(o.subtitleDisplay === 'disc' ? { subtitleDisplay: 'disc' as const } : {}),
  };
}

/**
 * Whether `v` is exactly a `DiscPreferences`: every field present and valid (`subtitleDisplay` may be absent), and
 * no other field.
 * @internal
 */
export function isDiscPreferences(v: unknown): v is DiscPreferences {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    Object.keys(o).length === DISC_PREFERENCE_KEYS.length + ('subtitleDisplay' in o ? 1 : 0) &&
    (!('subtitleDisplay' in o) || o.subtitleDisplay === 'disc') &&
    isLanguagePref(o.audioLanguage) && isLanguagePref(o.subtitleLanguage) && isLanguagePref(o.menuLanguage) &&
    isCountryPref(o.country) && isRegionPref(o.region)
  );
}

/**
 * `GET`/`PUT me/player-settings`: one person's player settings, the same on each of their devices. A server from
 * before disc preferences answers without `discPreferences`, and one from before editions without `editions`.
 * @internal
 */
export interface PlayerSettings {
  /** The next episode starts by itself after a 10 s countdown. */
  readonly nextEpisodeCountdown: boolean;
  /** The person's disc preferences; null while they have never saved any. */
  readonly discPreferences: DiscPreferences | null;
  /**
   * The edition the person picked per title, by title id to edition key: a season holding it shows it in place of the
   * preferred one. A server from before editions answers without it; the app reads that as none.
   */
  readonly editions?: Readonly<Record<string, string>>;
}

/**
 * The body of `PUT me/player-settings`: one setting or more; one left out keeps its stored value, so the countdown,
 * the disc preferences and the edition picks are saved each on its own.
 * @internal
 */
export interface PlayerSettingsBody {
  /** The next episode starts by itself after a 10 s countdown. */
  readonly nextEpisodeCountdown?: boolean;
  /** The person's disc preferences. */
  readonly discPreferences?: DiscPreferences;
  /**
   * Edition picks to change, by title id: a key picks that edition, null clears the pick. Titles left out keep theirs.
   */
  readonly editions?: Readonly<Record<string, string | null>>;
}

/**
 * An episode as one release holds it: a playlist of a disc, or the stretch of a play-all playlist between `startS`
 * and `endS` (seconds of playlist time).
 * @internal
 */
export interface ReleaseSide {
  readonly discId: string;
  /** The playlist's five digits, such as `00001`. */
  readonly playlistId: string;
  /** Where the episode starts in a play-all; absent when the playlist is the episode. */
  readonly startS?: number;
  /** Where it ends (exclusive); absent with `startS`. */
  readonly endS?: number;
}

/**
 * Episode `number` of a season as two editions hold it: the one playing (`own`) and the one whose tracks it can
 * borrow (`other`).
 * @internal
 */
export interface ReleasePair {
  readonly titleId: string;
  readonly seasonId: string;
  readonly number: number;
  readonly own: ReleaseSide;
  readonly other: ReleaseSide;
  /** The edition keys of the two sides. */
  readonly ownEdition: string;
  readonly otherEdition: string;
  /** What the other edition's tracks are named by: its country and medium, such as `USBD`. */
  readonly otherLabel: string;
}

/**
 * Whether a pair of episodes is lined up: `ready` with the other side's frame that shows this side's frame 0 (negative
 * when the other starts later) and the frame rate both run at; `pending` while the NAS has not got to it; `refused`
 * when it can't be: the rates differ (`frame-rate`), the pictures match nowhere (`no-match`) or part ways at `atMs` of
 * this side (`differs`), an episode is over three hours (`too-long`), or the decode failed (`failed`, tried again on
 * a later night).
 * @internal
 */
export type OtherReleaseLineUp =
  | { readonly state: 'ready'; readonly offsetFrames: number; readonly fpsNum: number; readonly fpsDen: number }
  | { readonly state: 'pending' }
  | { readonly state: 'refused'; readonly code: 'frame-rate' | 'no-match' | 'differs' | 'too-long' | 'failed'; readonly atMs?: number };

/**
 * One episode of a playing playlist and the other release it can borrow tracks from, in the answer of
 * `GET discs/<id>/other-release?playlist=<id>`.
 * @internal
 */
export interface OtherReleaseEpisode {
  readonly number: number;
  /** Where the episode sits in a play-all, in seconds of playlist time; absent when the playlist is the episode. */
  readonly startS?: number;
  readonly endS?: number;
  /** The other release's disc (its link key and id), playlist and stretch, and the label its tracks go by (`USBD`). */
  readonly other: { readonly discKey: string; readonly discId: string; readonly playlistId: string; readonly startS?: number; readonly endS?: number; readonly label: string };
  readonly lineUp: OtherReleaseLineUp;
}

/**
 * `GET discs/<id>/other-release?playlist=<id>`: the episodes of that playlist that another release of the season also
 * holds; empty for a playlist with none. A NAS without the route answers 404.
 * @internal
 */
export interface OtherReleaseAnswer {
  readonly episodes: readonly OtherReleaseEpisode[];
}
