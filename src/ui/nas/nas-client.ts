import { withFormats } from '@seikou/nas/disc-formats';
import { writeOfferFilters, type OfferFilters } from '@seikou/nas/offers';
import { isBuildInfo, type BuildInfo } from '@seikou/nas/build-info';
import type { AnilistSeasons, CodeLookup, ContinueItem, DiscEntry, DiscListing, DiscListings, DiscManifest, DiscPlaces, DiscRef, EncodeDetail, EncodeShow, EncodeShowList, OtherReleaseAnswer, EncodesStatus, EncodingNow, FansubChosenRequest, FansubChosenRun, FansubBatch, FansubBatchRequest, FansubPick, FansubPickRequest, FansubPickStatus, FansubTitleState, FolderEntry, LevelAt, LevelInfo, NasDrive, OwnerChoice, OwnTitle, PlaybackPlace, PlayerSettings, PlayerSettingsBody, PlaylistProgress, Rereadings, SeasonLinks, SeriesJoins, SeriesLinks, StoredSubtitle, SubtitleCreate, SubtitleCreateRelease, SubtitlePatch, TitleDetail, TitleEditions, TitleKind, TitleSummary, ToshoReleaseFiles, ToshoSearchResult, UnsortedItem } from '@seikou/nas/nas-api';
import { continueItemFromWire, encodeShowFromWire, rereadingsFromWire, titleDetailFromWire } from './wire-compat';
import { PAIRING_CODE_LENGTH, formatCode, normalizeCode } from '@seikou/nas/pairing-code';
import { pairingKey } from './nas-store';
import type { NasPairing, NasStore } from './nas-store';
import { SIGNAL_TICKET_MAX_AHEAD_MS, SIGNAL_TICKET_RENEW_MS, codeHashOf, decodeTicket, isNasId, offerProofMessage, turnProofMessage } from '../../../rendezvous/src/protocol';
import type { OfferProof } from '../../../rendezvous/src/protocol';
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import { RTC_BASE, RTC_UNREACHABLE, RtcConnection } from './rtc/rtc-connection';
import type { DeviceProof, RtcLink, RtcOpenOptions } from './rtc/rtc-connection';
import { chooseRoute, chooseWebRtc, routeKey } from './route-choice';
import { countingBody, type SendWithProgress, xhrSend } from './upload-progress';
import { workerBase } from './pair-link';
import type { Route, RouteDeps } from './route-choice';

/** The words shown for each way pairing with, or reaching, the NAS can fail or wait. */
export const NAS_MESSAGES = {
  invalidCode: "That code didn't work. Codes last 10 minutes; ask for a new one.",
  tooMany: 'Too many tries. Wait a minute and try again.',
  noRoute: "This NAS isn't reachable from here yet.",
  noRendezvous: "Pairing by code isn't available right now.",
  badRendezvous: 'That rendezvous address must be an https:// address.',
  badLink: "This pairing link names an address this app can't use (it must be https://). Ask for a new link.",
  unpaired: 'This device is no longer paired with the NAS.',
  /** Shown while the first request to the NAS is pending: browsers hold it until local network access is answered. */
  allowLocalNetwork: 'Allow local network access if your browser asks.',
  unreachable: "Couldn't reach the NAS. If your browser asked about local network access, allow it, and check that this device is on your tailnet.",
} as const;

/** The WebRTC connection to the NAS closed while the request was in flight; the next request connects again. */
export class NasLostError extends Error {
  readonly reason = 'nas-lost';
  constructor() {
    super(NAS_LOST_MESSAGE);
  }
}

/** The NAS answered with an error status other than the ones the client handles itself. */
export class NasHttpError extends Error {
  constructor(
    readonly status: number,
    /** The `error` field of the JSON body, e.g. 'disc-changed'. */
    readonly code: string | null,
    /** `Retry-After` in seconds on a 429, the body's `source` (a disc id) on 409 copy-follows-source, and its `id` (the running batch's) on 409 batch-running. */
    readonly detail: { readonly retryAfter?: number; readonly source?: string; readonly id?: string } = {},
  ) {
    super(`The NAS answered ${status}${code ? ` (${code})` : ''}.`);
  }
}

/** The NAS has no GPU room for a level's viewing; `message` is its own words for the person. */
export class NasBusyError extends Error {
  override readonly name = 'NasBusyError';
}

/** A device session with the NAS: the bearer `token` and `expiresAt`, in milliseconds on this device's clock (`deps.now`). */
export interface NasSession {
  readonly token: string;
  readonly expiresAt: number;
}

/** One of a person's paired devices, as `GET admin/people` lists it. */
export interface NasPersonDevice {
  readonly id: string;
  readonly name: string;
  readonly pairedAt: number;
  readonly lastSeen: number;
  /** How the device last reached the NAS; absent before it first connects. */
  readonly lastRoute?: NasRoute;
}

/** How a device reaches the NAS: HTTPS (home or Tailscale), WebRTC, or WebRTC through the relay. */
export type NasRoute = 'https' | 'webrtc' | 'relay';

/** The relay's usage this month, as `GET admin/relay` and `GET me` give it. */
export interface NasRelayUsage {
  readonly usedBytes: number;
  readonly freeBytes: number;
  /** `YYYY-MM-DD` (UTC): when the month's allowance resets. */
  readonly resetsOn: string;
}

/** `GET admin/relay`. */
export interface NasRelaySettings {
  readonly enabled: boolean;
  readonly allowPaid: boolean;
  readonly usage: NasRelayUsage;
}

/** A person on the NAS: their devices, and the size of their BD-J saved data. */
export interface NasPerson {
  readonly id: string;
  readonly name: string;
  readonly owner: boolean;
  readonly createdAt: number;
  readonly savedBytes: number;
  readonly devices: readonly NasPersonDevice[];
}

/** Who a new pairing code is for: someone on the NAS, or a person made with the code. */
export type NasCodeTarget = { readonly personId: string } | { readonly newPerson: { readonly name: string; readonly owner: boolean } };

/** `POST admin/codes`: the code, its link, and the person a device pairing with it becomes. */
export interface NasMintedCode {
  readonly code: string;
  readonly link: string;
  readonly expiresAt: number;
  readonly rendezvous: boolean;
  readonly personId: string;
  readonly personName: string;
  readonly invite: boolean;
}

/** `GET me`: whether this device is an owner, whether the title library is open to it, and whose device it is. */
export interface NasMe {
  readonly owner: boolean;
  readonly titleLibrary: boolean;
  readonly personId: string;
  readonly personName: string;
  /** The relay's usage while the relay is on, else null. */
  readonly relay?: NasRelayUsage | null;
  /** The NAS's rendezvous id, null when it has no rendezvous (older servers leave it out). */
  readonly nasId?: string | null;
  /** This device's signalling ticket, null when the NAS gives none (no rendezvous); older servers leave it out. */
  readonly signalTicket?: string | null;
  /** The NAS's build; older servers leave it out, and one that isn't a build is dropped. */
  readonly server?: BuildInfo;
}

/** `GET admin/metadata/status`: the title matcher's progress and counts. */
export interface NasTitleStatus {
  readonly running: boolean;
  readonly groupsDone: number;
  readonly groupsTotal: number;
  readonly filed: number;
  readonly unsorted: number;
  readonly music: number;
  readonly lastRunAt: number | null;
  readonly tmdb: boolean;
  /** The release gate in effect: the owner's setting, else the server's `TITLE_LIBRARY`. */
  readonly gate: 'owners' | 'everyone';
}

/** A pairing code the owner minted, as `GET admin/codes` lists it: its id, the person it pairs as, whether it is a 3-day invite, and `expiresAt`. */
export interface NasCode {
  readonly id: string;
  readonly personId: string;
  readonly personName: string;
  readonly invite: boolean;
  readonly expiresAt: number;
}

/** The browser APIs and settings `NasClient` works through, so tests can substitute them. */
export interface NasClientDeps {
  readonly fetch: typeof fetch;
  readonly subtle: SubtleCrypto;
  readonly store: NasStore;
  readonly now: () => number;
  /** The rendezvous service; unset or empty means pairing by code is unavailable. */
  readonly rendezvousUrl: string | undefined;
  /** Opens a WebRTC connection to the NAS; `RtcConnection.open` by default. */
  readonly openRtc?: (opts: RtcOpenOptions) => Promise<RtcLink>;
  /** Object URLs for art fetched over WebRTC; `URL.createObjectURL`/`revokeObjectURL` by default. */
  readonly objectUrls?: { create(blob: Blob): string; revoke(url: string): void };
  /**
   * Sends an HTTPS upload that reports its progress; XMLHttpRequest by default. Without it (no XMLHttpRequest) an
   * upload goes through `fetch` and reports its size once it has gone.
   */
  readonly sendWithProgress?: SendWithProgress;
  /**
   * Whether a stored pairing's key is one `subtle` can sign with; by default, whether it is a `CryptoKey`. A pairing
   * whose keys fail this is cleared.
   */
  readonly isKey?: (value: unknown) => boolean;
}

/** `rtc://<nasId>/…`: a URL that goes through the WebRTC connection to that NAS. */
const RTC_URL = /^rtc:\/\/([^/]+)\//;
/** Art fetched over WebRTC is kept as this many object URLs; older ones are revoked. */
const ART_URLS = 64;
/** `authed` gives up (as nas-lost) after this many tries when the connection keeps changing under it. */
const AUTHED_TRIES = 4;

const MINUTE = 60_000;
/** Sessions last an hour; a token is replaced once it has less than this left. */
const REFRESH_MARGIN_MS = 5 * MINUTE;
/** Browsers hold the first request to the NAS until local network access is answered (Chrome >70 s, Firefox up to 300 s). */
const FIRST_REQUEST_TIMEOUT_MS = 20_000;
const ECDSA_KEY = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A disc's routes, relative to the NAS base. */
const discPath = (discId: string): string => `discs/${encodeURIComponent(discId)}/`;

/** A disc's places (and, with a playlist, one place) of the token's person. */
const placePath = (discKey: string, playlistId?: string): string =>
  `me/playback/${encodeURIComponent(discKey)}${playlistId === undefined ? '' : `/${encodeURIComponent(playlistId)}`}`;
/** Browsers refuse a keepalive request whose body passes 64 KiB; a larger place goes as an ordinary request. */
const KEEPALIVE_MAX_BYTES = 60_000;
/** A place's PUT gives up (as the NAS being unreachable) after this long, so a stalled request can't hold the outbox. */
export const PLACE_TIMEOUT_MS = 15_000;
/** A pre-flight waits this long for the places before it offers Play without them. */
export const PLACES_READ_TIMEOUT_MS = 3_000;

const jsonBody = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const jsonPost = (body: unknown): RequestInit => jsonBody('POST', body);

async function errorCode(res: Response): Promise<string | null> {
  return (await httpError(res)).code;
}

/** The error a refused request throws, with its `error` code, `Retry-After` and `source` when present. */
async function httpError(res: Response): Promise<NasHttpError> {
  let body: { error?: unknown; source?: unknown; id?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // no JSON body
  }
  const retry = Number(res.headers.get('Retry-After') ?? NaN);
  return new NasHttpError(res.status, typeof body.error === 'string' ? body.error : null, {
    ...(Number.isFinite(retry) && retry >= 0 ? { retryAfter: retry } : {}),
    ...(typeof body.source === 'string' ? { source: body.source } : {}),
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
  });
}

/** A disc's owner-choice route. */
const choicePath = (discId: string): string => `admin/discs/${encodeURIComponent(discId)}/choice`;

/** Why "apply to the group" left a disc as it was: it has a choice of its own (`direct`) or is a copy following its source (`copy`), or a disc number could not be given (`no-number`, `conflict`, below). */
export interface SkippedDisc {
  readonly discId: string;
  /**
   * `no-number`: other discs of the folder have a number in their names and this one hasn't. `conflict`: the disc
   * filed has no number in its name, and this one's own number is the one given to it.
   */
  readonly reason: 'direct' | 'copy' | 'no-number' | 'conflict';
}

/** The `exp` of a signalling ticket, or null when there is none or it doesn't decode (which counts as none). */
function ticketExp(ticket: unknown): number | null {
  return typeof ticket === 'string' ? (decodeTicket(ticket)?.exp ?? null) : null;
}

/**
 * The ticket to keep: `offered` when it decodes, names the pairing's NAS id `nasId`, ends no further ahead of `now`
 * than the Worker accepts (`SIGNAL_TICKET_MAX_AHEAD_MS`) and ends later than `stored` (or `stored` names another NAS
 * id); else `stored`. A pairing with no NAS id keeps none it is offered.
 */
function laterTicket(stored: string | undefined, offered: unknown, nasId: string | undefined, now: number): string | undefined {
  const ticket = typeof offered === 'string' ? decodeTicket(offered) : null;
  if (ticket === null || nasId === undefined || ticket.nasId !== nasId || ticket.exp > now + SIGNAL_TICKET_MAX_AHEAD_MS) return stored;
  // a stored ticket for another NAS id (the pairing's changed) counts as none
  const kept = stored === undefined ? null : decodeTicket(stored);
  return kept === null || kept.nasId !== nasId || ticket.exp > kept.exp ? (offered as string) : stored;
}

/** The default `isKey`. `CryptoKey` is read only when a key is checked, as not every host has that global. */
const isCryptoKey = (value: unknown): boolean => value instanceof CryptoKey;

/**
 * A stored record usable as a pairing: a missing or damaged key pair (say, after storage was tampered with) is not.
 * A pairing stored before people has no `personName`, and stays usable.
 */
function isPairing(value: unknown, isKey: (value: unknown) => boolean): value is NasPairing {
  if (typeof value !== 'object' || value === null) return false;
  const { base, nasId, rendezvousUrl, direct, deviceId, deviceName, personName, owner, key } = value as Partial<Record<keyof NasPairing, unknown>>;
  const k = key as Partial<CryptoKeyPair> | null | undefined;
  return (
    typeof base === 'string' &&
    (nasId === undefined || typeof nasId === 'string') &&
    (base !== '' || typeof nasId === 'string') &&
    (rendezvousUrl === undefined || typeof rendezvousUrl === 'string') &&
    (direct === undefined || direct === true) &&
    typeof deviceId === 'string' &&
    typeof deviceName === 'string' &&
    (personName === undefined || typeof personName === 'string') &&
    typeof owner === 'boolean' &&
    isKey(k?.privateKey) &&
    isKey(k?.publicKey)
  );
}

/** The routes whose answers list discs or open one: the library, the titles, a disc's own, Continue watching and the owner's screens. */
const LISTS_DISCS = /^(library|titles|discs\/|me\/playback|admin\/)/;

/** Pairing with the NAS, its sessions and its API. Every browser API comes in through `deps`. */
export class NasClient {
  private cached: NasSession | null = null;
  private pending: Promise<NasSession> | null = null;
  /** The pairing once loaded from the store (null: not paired); undefined until then. */
  private current: NasPairing | null | undefined = undefined;
  private loading: Promise<NasPairing | null> | null = null;
  /** Bumped whenever the pairing changes, so work begun for an older pairing can't touch the new one. */
  private generation = 0;
  private readonly unpairedListeners = new Set<() => void>();
  private readonly sessionListeners = new Set<() => void>();
  private readonly pairingListeners = new Set<() => void>();
  /** The route chosen per NAS (`chooseRoute`), for the page's life. */
  private readonly routes = new Map<string, Promise<Route>>();
  /** Open WebRTC connections by NAS id; `rtc://<nasId>/` URLs go through them. */
  private readonly links = new Map<string, RtcLink>();
  /** The connection each session was started on: the NAS lets a channel's requests through only after a session on it. */
  private readonly sessionLinks = new WeakMap<NasSession, RtcLink>();
  /** Object URLs of art fetched over WebRTC, least recently used first. */
  private readonly artUrls = new Map<string, string>();
  /** Pairings (by `pairingKey`) whose ticket this client has asked `me` about, so a failing `me` isn't asked again. */
  private readonly ticketsAsked = new Set<string>();
  /** A failed ticket check has been logged; later ones aren't. */
  private ticketFailureLogged = false;

  readonly admin = {
    people: async (): Promise<NasPerson[]> => ((await this.json('admin/people')) as { people: NasPerson[] }).people,
    createPerson: async (name: string, owner: boolean): Promise<NasPerson> => (await this.json('admin/people', jsonPost({ name, owner }))) as NasPerson,
    /** Renames a person or makes them an owner or not; leaving no owner device is refused with 409 `last-owner`. */
    updatePerson: async (id: string, change: { readonly name?: string; readonly owner?: boolean }): Promise<NasPerson> =>
      (await this.json(`admin/people/${encodeURIComponent(id)}`, jsonBody('PATCH', change))) as NasPerson,
    /** Removes a person, unpairing their devices and deleting their saved data. */
    removePerson: async (id: string): Promise<void> => {
      await this.ok(`admin/people/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    clearSavedData: async (id: string): Promise<void> => {
      await this.ok(`admin/people/${encodeURIComponent(id)}/saved-data`, { method: 'DELETE' });
    },
    moveDevice: async (id: string, personId: string): Promise<void> => {
      await this.ok(`admin/devices/${encodeURIComponent(id)}`, jsonBody('PATCH', { personId }));
    },
    relay: async (): Promise<NasRelaySettings> => (await this.json('admin/relay')) as NasRelaySettings,
    setRelay: async (change: { readonly enabled?: boolean; readonly allowPaid?: boolean }): Promise<NasRelaySettings> =>
      (await this.json('admin/relay', jsonBody('PUT', change))) as NasRelaySettings,
    /** What the NAS is re-encoding and for whom; null when the NAS has no quality levels (404). */
    encodingNow: async (): Promise<EncodingNow[] | null> => {
      try {
        return ((await this.json('admin/encoding')) as { encoding: EncodingNow[] }).encoding;
      } catch (err) {
        if (err instanceof NasHttpError && err.status === 404) return null;
        throw err;
      }
    },
    codes: async (): Promise<NasCode[]> => ((await this.json('admin/codes')) as { codes: NasCode[] }).codes,
    /** A pairing code for a person, or for a new one; an invite lasts 3 days, a plain code 10 minutes. */
    createCode: async (target: NasCodeTarget, invite: boolean): Promise<NasMintedCode> =>
      (await this.json('admin/codes', jsonPost({ ...target, invite }))) as NasMintedCode,
    revokeDevice: async (id: string): Promise<void> => {
      await this.ok(`admin/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    deleteCode: async (id: string): Promise<void> => {
      await this.ok(`admin/codes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    rescan: async (): Promise<void> => {
      await this.ok('admin/rescan', { method: 'POST' });
    },
    drives: async (): Promise<NasDrive[]> => ((await this.json('admin/drives')) as { drives: NasDrive[] }).drives,
    /** Drops the discs kept for a drive the last scan didn't find; 409 `drive-present` or `scanning` otherwise. */
    forgetDrive: async (name: string): Promise<NasDrive[]> =>
      ((await this.json(`admin/drives/${encodeURIComponent(name)}/forget`, { method: 'POST' })) as { drives: NasDrive[] }).drives,
    titleStatus: async (): Promise<NasTitleStatus> => (await this.json('admin/metadata/status')) as NasTitleStatus,
    unsorted: async (offset: number, limit: number): Promise<{ items: UnsortedItem[]; total: number }> =>
      (await this.json(`admin/unsorted?offset=${offset}&limit=${limit}`)) as { items: UnsortedItem[]; total: number },
    hidden: async (): Promise<DiscRef[]> => ((await this.json('admin/hidden')) as { discs: DiscRef[] }).discs,
    /** AniList, TMDB or own titles through the NAS; refusals come as NasHttpError 429 (with `retryAfter`) or 503. */
    lookup: async (q: string, source: 'anilist' | 'tmdb' | 'own'): Promise<TitleSummary[]> =>
      ((await this.json(`admin/lookup?q=${encodeURIComponent(q)}&source=${source}`)) as { titles: TitleSummary[] }).titles,
    /** Files a disc; with `applyToGroup`, the other discs of its folder too, resolving to those left as they were. */
    setChoice: async (discId: string, choice: OwnerChoice, applyToGroup = false): Promise<SkippedDisc[]> => {
      const res = await this.ok(choicePath(discId), jsonBody('PUT', applyToGroup ? { choice, applyToGroup } : { choice }));
      return applyToGroup ? ((await res.json()) as { skipped: SkippedDisc[] }).skipped : [];
    },
    /** Where a disc is filed and the other places the owner listed it in, and its playlists to choose from. */
    discListings: async (discId: string): Promise<DiscListings> => (await this.json(`admin/discs/${encodeURIComponent(discId)}/listings`)) as DiscListings,
    /** Says which places a disc is listed in besides its own filing; none clears them. Resolves to what the NAS then holds. */
    setDiscListings: async (discId: string, listings: readonly DiscListing[]): Promise<DiscListings> =>
      (await (await this.ok(`admin/discs/${encodeURIComponent(discId)}/listings`, jsonBody('PUT', { listings }))).json()) as DiscListings,
    /** Clears a disc's choice; a copy following its source is refused with 409 `copy-follows-source`. */
    clearChoice: async (discId: string): Promise<void> => {
      await this.ok(choicePath(discId), { method: 'DELETE' });
    },
    /** A music title's or disc's display name; null brings the folder name back. */
    setName: async (id: string, name: string | null): Promise<void> => {
      await this.ok(`admin/names/${encodeURIComponent(id)}`, jsonBody('PUT', { name }));
    },
    /** A music release's artist (null clears it) or whether its lookup match is rejected. */
    setMusic: async (titleId: string, change: { readonly artist?: string | null; readonly rejectMatch?: boolean }): Promise<void> => {
      await this.ok(`admin/music/${encodeURIComponent(titleId)}`, jsonBody('PUT', change));
    },
    /** The season links that conflict and the ones the owner has decided. */
    seasonLinks: async (): Promise<SeasonLinks> => (await this.json('admin/season-links')) as SeasonLinks,
    /** Reads an AniList entry (`anilist:<n>`) as a part of the season before it, as its own season, or as the mapping has it (null). */
    setSeasonLink: async (entryId: string, as: 'part' | 'season' | null): Promise<void> => {
      await this.ok(`admin/season-links/${encodeURIComponent(entryId)}`, jsonBody('PUT', { as }));
    },
    /** The links between a series' seasons that look like separate shows, and the ones the owner has decided. */
    seriesLinks: async (): Promise<SeriesLinks> => (await this.json('admin/series-links')) as SeriesLinks,
    /** Splits an AniList entry off its prequel as its own title (`spin-off`), keeps them one show (`same-show`), or leaves it to the NAS (null); `key` is `<prequel id>><entry id>`. */
    setSeriesLink: async (key: string, as: 'spin-off' | 'same-show' | null): Promise<void> => {
      await this.ok(`admin/series-links/${encodeURIComponent(key)}`, jsonBody('PUT', { as }));
    },
    /** The join links between two AniList series that a film or special stands between, and the ones the owner has decided. */
    seriesJoins: async (): Promise<SeriesJoins> => (await this.json('admin/series-joins')) as SeriesJoins,
    /** Shows two series joined across a film as one title (`same-show`), keeps them apart (`separate`), or leaves it to the NAS (null); `key` is `<earlier id>~><later id>`. */
    setSeriesJoin: async (key: string, as: 'same-show' | 'separate' | null): Promise<void> => {
      await this.ok(`admin/series-joins/${encodeURIComponent(key)}`, jsonBody('PUT', { as }));
    },
    /**
     * Joins two series titles by hand, `secondId` after `firstId`, so they show as one title; the join's key. 409
     * `cannot-join` (with the NAS's words) when they can't be, 404 from a NAS without the route.
     */
    joinTitles: async (firstId: string, secondId: string): Promise<string> => {
      const res = await this.authed('admin/series-joins', jsonBody('POST', { first: firstId, second: secondId }));
      if (res.status === 409) throw new Error(((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "These two titles can't be joined.");
      if (res.status === 404 || res.status === 405) throw new Error('This NAS server is too old to join titles by hand. Update it first.');
      if (!res.ok) throw await httpError(res);
      return ((await res.json()) as { key: string }).key;
    },
    /** A title's editions season by season (a season of one edition lists none); 404 from a NAS without editions. */
    editions: async (titleId: string): Promise<TitleEditions> => (await this.json(`admin/editions/${encodeURIComponent(titleId)}`)) as TitleEditions,
    /**
     * Names an edition, sets its region, or merges it into another (`mergeInto`); a field left out keeps its value and
     * null clears it. A merge that would go in a circle is refused with 409 `merge-cycle`.
     */
    renameEdition: async (key: string, change: { readonly label?: string | null; readonly region?: string | null; readonly mergeInto?: string | null }): Promise<void> => {
      await this.ok(`admin/editions/${encodeURIComponent(key)}`, jsonBody('PUT', change));
    },
    /** Moves a disc (and its copies) to the edition with this key, or back where the NAS sorts it (null). */
    moveDiscEdition: async (discId: string, key: string | null): Promise<void> => {
      await this.ok(`admin/editions/discs/${encodeURIComponent(discId)}`, jsonBody('PUT', { key }));
    },
    /** The edition a title shows everyone who hasn't picked another, or the NAS's own rule (null). */
    setPreferredEdition: async (titleId: string, key: string | null): Promise<void> => {
      await this.ok(`admin/editions/preferred/${encodeURIComponent(titleId)}`, jsonBody('PUT', { key }));
    },
    /** The discs shown elsewhere than the owner filed them, and the re-readings only suggested. */
    rereadings: async (): Promise<Rereadings> => rereadingsFromWire((await this.json('admin/rereadings')) as Rereadings),
    /** Keeps a disc where the owner filed it, whatever a re-reading finds (true), or lets re-readings apply again (false). */
    setKeepAsFiled: async (discId: string, keep: boolean): Promise<void> => {
      await this.ok(`admin/rereadings/${encodeURIComponent(discId)}`, jsonBody('PUT', { keepAsFiled: keep }));
    },
    /**
     * The seasons of an AniList TV entry's chain, by label; 'no-season' when the chain can't be numbered (a fork, an
     * incomplete chain or a non-TV entry) and 'not-found' for an entry the NAS doesn't know. Other refusals (429, 503)
     * come as NasHttpError.
     */
    anilistSeasons: async (id: number): Promise<AnilistSeasons | 'no-season' | 'not-found'> => {
      try {
        return (await this.json(`admin/anilist-seasons/${id}`)) as AnilistSeasons;
      } catch (err) {
        if (err instanceof NasHttpError && err.status === 409 && err.code === 'no-season') return 'no-season';
        if (err instanceof NasHttpError && err.status === 404) return 'not-found';
        throw err;
      }
    },
    createTitle: async (kind: TitleKind, name: string, seasons: number | null): Promise<OwnTitle> =>
      (await this.json('admin/titles', jsonBody('POST', kind === 'series' ? { kind, name, seasons } : { kind, name }))) as OwnTitle,
    /** Renames an own title, or changes an own series' number of seasons. */
    updateTitle: async (id: string, change: { readonly name?: string; readonly seasons?: number }): Promise<OwnTitle> =>
      (await this.json(`admin/titles/${encodeURIComponent(id)}`, jsonBody('PATCH', change))) as OwnTitle,
    deleteTitle: async (id: string): Promise<void> => {
      await this.ok(`admin/titles/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    /** The release gate: who may browse by title. */
    setTitleLibrary: async (gate: 'owners' | 'everyone'): Promise<void> => {
      await this.ok('admin/settings/title-library', jsonBody('PUT', { gate }));
    },
  };

  constructor(private readonly deps: NasClientDeps) {}

  /** Whether a rendezvous service is configured, without which codes can't be looked up. */
  get canPairByCode(): boolean {
    return Boolean(this.deps.rendezvousUrl?.trim());
  }

  /** The app's built-in rendezvous Worker, if it has one. */
  get builtInRendezvousUrl(): string | undefined {
    return this.deps.rendezvousUrl?.trim() || undefined;
  }

  /** The pairing, or null when this device isn't paired. Read from the store once; a damaged record is cleared. */
  pairing(): Promise<NasPairing | null> {
    if (this.current !== undefined) return Promise.resolve(this.current);
    this.loading ??= this.loadPairing().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Calls `listener` whenever the NAS turns out to have forgotten this device. Returns the unsubscribe function. */
  onUnpaired(listener: () => void): () => void {
    this.unpairedListeners.add(listener);
    return () => {
      this.unpairedListeners.delete(listener);
    };
  }

  /**
   * Calls `listener` whenever a session starts: the NAS answered again (at first use, after a reconnect, or an hourly
   * renewal). Returns the unsubscribe function.
   */
  onSession(listener: () => void): () => void {
    this.sessionListeners.add(listener);
    return () => {
      this.sessionListeners.delete(listener);
    };
  }

  /** Calls `listener` whenever the pairing changes: a new one, forgotten, or found unpaired. Returns the unsubscribe function. */
  onPairingChange(listener: () => void): () => void {
    this.pairingListeners.add(listener);
    return () => {
      this.pairingListeners.delete(listener);
    };
  }

  /** Forgets the pairing on this device (the NAS keeps it until an owner removes it). */
  async forget(): Promise<void> {
    this.reset(null);
    await this.deps.store.clear();
  }

  /** Where a code leads, from the rendezvous service (`rv`, else the built-in one); the code is normalized first. */
  async lookup(code: string, rv?: string): Promise<CodeLookup> {
    const normalized = normalizeCode(code);
    if (normalized === null) throw new Error(NAS_MESSAGES.invalidCode);
    const service = workerBase(rv ?? this.deps.rendezvousUrl ?? '');
    if (!service) throw new Error(NAS_MESSAGES.noRendezvous);
    const { fetch: doFetch } = this.deps;
    let res: Response;
    try {
      res = await doFetch(`${service}/codes/lookup`, jsonPost({ code: normalized }));
    } catch {
      throw new Error(NAS_MESSAGES.noRendezvous);
    }
    if (res.status === 404) throw new Error(NAS_MESSAGES.invalidCode);
    if (res.status === 429) throw new Error(NAS_MESSAGES.tooMany);
    if (!res.ok) throw new Error(NAS_MESSAGES.noRendezvous);
    return (await res.json()) as CodeLookup;
  }

  /**
   * Looks the code up, makes this device's non-extractable P-256 key pair and redeems the code with the NAS: over HTTPS
   * when it answers its check, else over a WebRTC connection opened with the code's hash (so an invite may use the
   * relay), which is closed once the code is redeemed. `via` is what a pairing link named (checked by the caller,
   * `parsePairLink`): with `nas` the code is redeemed at that base without a lookup; with `rv` it is looked up and
   * signalled through that Worker, which the pairing keeps for its signalling when it isn't the built-in one (also
   * with `nas`, for when the NAS later names its WebRTC id).
   */
  async pair(code: string, deviceName: string, via: { readonly nas?: string; readonly rv?: string } = {}): Promise<void> {
    const builtIn = this.builtInRendezvousUrl === undefined ? undefined : workerBase(this.builtInRendezvousUrl);
    const rv = via.rv === undefined ? undefined : workerBase(via.rv);
    let https: string | undefined;
    let nasId: string | undefined;
    if (via.nas !== undefined) {
      if (normalizeCode(code) === null) throw new Error(NAS_MESSAGES.invalidCode);
      https = via.nas;
    } else {
      const found = await this.lookup(code, rv);
      https = found.routes.https;
      nasId = found.routes.webrtc?.nasId;
    }
    if (!https && nasId === undefined) throw new Error(NAS_MESSAGES.noRoute);
    const base = !https ? '' : https.endsWith('/') ? https : `${https}/`;
    const ownWorker = rv !== undefined && rv !== builtIn ? rv : undefined;
    const target = {
      base,
      ...(nasId === undefined ? {} : { nasId }),
      ...(ownWorker === undefined ? {} : { rendezvousUrl: ownWorker }),
      ...(via.nas !== undefined && rv === undefined ? { direct: true as const } : {}),
    };
    const route = await chooseRoute(target, {
      fetch: this.deps.fetch,
      // hashed only for a WebRTC connection: pairing over HTTPS needs no digest, and a host without one sends no hash
      connect: async (id) => this.connect(id, { inviteHash: (await codeHashOf(code).catch(() => null)) ?? undefined }, rv),
    });
    let pairing: NasPairing;
    try {
      const apiBase = route.kind === 'https' ? route.base : RTC_BASE(nasId!);
      const key = await this.deps.subtle.generateKey(ECDSA_KEY, false, ['sign', 'verify']);
      const { kty, crv, x, y } = await this.deps.subtle.exportKey('jwk', key.publicKey);
      const name = deviceName.trim();
      const res = await this.request(
        `${apiBase}pair/redeem`,
        jsonPost({ code: normalizeCode(code), deviceName: name, publicKeyJwk: { kty, crv, x, y } }),
        FIRST_REQUEST_TIMEOUT_MS,
      ).catch((err: unknown) => {
        // a server named by a link that doesn't answer: there is no other route to try
        throw via.nas !== undefined && err instanceof Error && err.message === NAS_MESSAGES.unreachable ? new Error(NAS_MESSAGES.noRoute) : err;
      });
      if (res.status === 401) throw new Error(NAS_MESSAGES.invalidCode);
      if (res.status === 429) throw new Error(NAS_MESSAGES.tooMany);
      if (!res.ok) throw new NasHttpError(res.status, await errorCode(res));
      // An older NAS answers without a person or a ticket.
      const { deviceId, owner, personName, signalTicket } = (await res.json()) as { deviceId: string; owner: boolean; personName?: string; signalTicket?: unknown };
      const ticket = laterTicket(undefined, signalTicket, target.nasId, this.deps.now());
      pairing = {
        ...target,
        deviceId,
        deviceName: name,
        ...(typeof personName === 'string' ? { personName } : {}),
        owner,
        key,
        ...(ticket === undefined ? {} : { signalTicket: ticket }),
      };
    } finally {
      if (route.kind === 'webrtc') route.connection.close();
    }
    await this.deps.store.put(pairing);
    this.reset(pairing);
  }

  /** A session token, reused until 5 minutes before it expires; concurrent callers share one refresh. */
  session(): Promise<NasSession> {
    if (this.cached && this.deps.now() < this.cached.expiresAt - REFRESH_MARGIN_MS) return Promise.resolve(this.cached);
    if (!this.pending) {
      const pending = this.startSession().finally(() => {
        if (this.pending === pending) this.pending = null;
      });
      this.pending = pending;
    }
    return this.pending;
  }

  /**
   * A session for the engine after the NAS refused `staleToken`: never that token again, even while it looks fresh to
   * a device clock running slow against the NAS's.
   */
  freshSession(staleToken: string): Promise<NasSession> {
    if (this.cached?.token === staleToken) this.cached = null;
    return this.session();
  }

  async library(path: string): Promise<{ folders: FolderEntry[]; discs: DiscEntry[]; scanning: boolean }> {
    return (await this.json(`library?path=${encodeURIComponent(path)}`)) as { folders: FolderEntry[]; discs: DiscEntry[]; scanning: boolean };
  }

  /**
   * Whether this device is an owner, whether it may browse by title (the release gate), and whose device it is. When
   * the owner status or person name differs from the stored pairing's (changed by an owner, or a pairing stored before
   * people), the stored pairing takes the NAS's, so `pairing()` gives it from then on; so does the NAS's rendezvous id
   * when the pairing lacks it (made before the WebRTC route) or holds another, and the NAS's signalling ticket when it
   * ends later than the stored one.
   */
  async me(): Promise<NasMe> {
    const generation = this.generation;
    const asking = await this.pairing();
    // this answer carries the ticket, so the session it may start doesn't ask again
    if (asking) this.ticketsAsked.add(pairingKey(asking));
    const answer = (await this.json('me')) as NasMe;
    const { server, ...rest } = answer;
    const me: NasMe = isBuildInfo(server) ? answer : rest;
    const pairing = this.current;
    if (!pairing || generation !== this.generation) return me;
    const personName = typeof me.personName === 'string' ? me.personName : pairing.personName;
    const owner = typeof me.owner === 'boolean' ? me.owner : pairing.owner;
    // a pairing made before the WebRTC route has no NAS id, so route choice could only ever pick HTTPS; one made
    // straight at the server (`direct`) keeps none, so it never signals through a Worker nobody chose for it
    const nasId = isNasId(me.nasId) && pairing.direct !== true ? me.nasId : pairing.nasId;
    const signalTicket = laterTicket(pairing.signalTicket, me.signalTicket, nasId, this.deps.now());
    if (personName !== pairing.personName || owner !== pairing.owner || nasId !== pairing.nasId || signalTicket !== pairing.signalTicket) {
      const updated: NasPairing = {
        ...pairing,
        owner,
        ...(personName === undefined ? {} : { personName }),
        ...(nasId === undefined ? {} : { nasId }),
        ...(signalTicket === undefined ? {} : { signalTicket }),
      };
      this.current = updated;
      await this.deps.store.put(updated);
    }
    return me;
  }

  /** Every title, with its names in all languages (searched locally). */
  async titles(): Promise<TitleSummary[]> {
    return ((await this.json('titles')) as { titles: TitleSummary[] }).titles;
  }

  /**
   * A title's seasons, movies and extras. With filters set, each season of several editions shows a matching one and
   * every edition says whether it matches (`EditionSummary.matches`); nothing is saved.
   */
  async title(id: string, filters: OfferFilters = {}): Promise<TitleDetail> {
    const query = new URLSearchParams();
    writeOfferFilters(query, filters);
    const search = query.toString();
    return titleDetailFromWire((await this.json(`titles/${encodeURIComponent(id)}${search ? `?${search}` : ''}`)) as TitleDetail);
  }

  /**
   * An `<img src>` for a poster or banner. Over HTTPS the session token goes in `t=`, as images can't send headers;
   * over WebRTC the art is fetched through the connection and given as an object URL (the last 64 are kept).
   */
  async artUrl(artId: string, size: 'small' | 'large'): Promise<string> {
    const pairing = await this.pairing();
    if (!pairing) throw new Error(NAS_MESSAGES.unpaired);
    const base = await this.apiBase(pairing);
    const path = `art/${encodeURIComponent(artId)}?size=${size}`;
    if (!RTC_URL.test(base)) return `${base}${path}&t=${encodeURIComponent((await this.session()).token)}`;
    const hit = this.artUrls.get(path);
    if (hit !== undefined) {
      this.artUrls.delete(path);
      this.artUrls.set(path, hit);
      return hit;
    }
    const generation = this.generation;
    const blob = await (await this.ok(path)).blob();
    const urls = this.objectUrls;
    const raced = this.artUrls.get(path);
    if (raced !== undefined) return raced; // another call fetched it meanwhile
    const url = urls.create(blob);
    if (generation !== this.generation) {
      urls.revoke(url);
      throw new Error(NAS_MESSAGES.unpaired);
    }
    this.artUrls.set(path, url);
    for (const [key, old] of this.artUrls) {
      if (this.artUrls.size <= ART_URLS) break;
      this.artUrls.delete(key);
      urls.revoke(old);
    }
    return url;
  }

  /**
   * `failedUrl` (an artUrl) again: with a fresh token, as the one it carried may have lapsed since it was made, or,
   * for an object URL, fetched again.
   */
  async freshArtUrl(artId: string, size: 'small' | 'large', failedUrl: string): Promise<string> {
    if (failedUrl.startsWith('blob:')) {
      for (const [key, url] of this.artUrls) {
        if (url !== failedUrl) continue;
        this.artUrls.delete(key);
        this.objectUrls.revoke(url);
      }
      return this.artUrl(artId, size);
    }
    const stale = new URL(failedUrl).searchParams.get('t');
    if (stale !== null) await this.freshSession(stale);
    return this.artUrl(artId, size);
  }

  /** How this device reaches the NAS now: over a live WebRTC connection (relayed or not), else HTTPS; null when unpaired. */
  currentRoute(): NasRoute | null {
    const pairing = this.current;
    if (!pairing) return null;
    const link = pairing.nasId === undefined ? undefined : this.links.get(pairing.nasId);
    if (link && !link.closed) return link.relayed ? 'relay' : 'webrtc';
    return pairing.base !== '' ? 'https' : null;
  }

  /** The disc's API base for the engine (`RemoteDiscSpec.base`): `<NAS base>discs/<id>/`. */
  async discBase(discId: string): Promise<string> {
    const pairing = await this.pairing();
    if (!pairing) throw new Error(NAS_MESSAGES.unpaired);
    return `${await this.apiBase(pairing)}${discPath(discId)}`;
  }

  /**
   * The engine's fetch for disc reads: plain fetch on HTTPS, and for `rtc://` URLs the NAS's current connection,
   * looked up on every call. When there is none it connects again over WebRTC, never HTTPS (whose base the open disc
   * doesn't use), and makes that the NAS's route, so the next session starts on it; while it can't connect, and when
   * the connection closes under a request, it fails as nas-lost.
   */
  readonly discFetch: typeof fetch = async (input, init) => {
    const url = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input);
    const rtc = RTC_URL.exec(url);
    if (!rtc) return this.deps.fetch(input, init);
    const nasId = rtc[1];
    let link = this.links.get(nasId);
    if (!link) {
      const pairing = await this.pairing();
      if (pairing?.nasId === nasId) {
        try {
          await chooseWebRtc(pairing, this.routeDeps(pairing));
        } catch {
          throw new NasLostError();
        }
        link = this.links.get(nasId);
      }
    }
    if (!link) throw new NasLostError();
    try {
      return await link.fetch(input, init);
    } catch (err) {
      throw link.closed ? new NasLostError() : err;
    }
  };

  /** The disc a link's key names, or null when the NAS has none. */
  async resolveDisc(key: string): Promise<DiscEntry | null> {
    const res = await this.authed(`discs/resolve/${encodeURIComponent(key)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return ((await res.json()) as { disc: DiscEntry }).disc;
  }

  /** The disc's manifest, at a level when `at` names one besides Original; a busy GPU throws NasBusyError. */
  async manifest(discId: string, at?: LevelAt): Promise<DiscManifest> {
    const query = at && at.level !== 'original' ? `?level=${at.level}&audio=${at.audio}` : '';
    const res = await this.authed(`${discPath(discId)}manifest${query}`);
    if (res.status === 503) {
      const body = (await res.clone().json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
      if (body?.error === 'busy') throw new NasBusyError(typeof body.message === 'string' ? body.message : 'The NAS is busy.');
    }
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as DiscManifest;
  }

  /**
   * The levels this disc is offered at for this device (`audio` is 1-based); null when the NAS has no encoder or doesn't
   * know. `mpeg2` and `vc1` (sent only when true) say the app's own decoder plays MPEG-1 and MPEG-2, and VC-1, here, so
   * the NAS offers such a disc's Original.
   */
  async levels(discId: string, q: { hevc: boolean; hevc10: boolean; hdr: boolean; mpeg2?: boolean; vc1?: boolean; audio: number }): Promise<LevelInfo[] | null> {
    const flag = (b: boolean): string => (b ? '1' : '0');
    const wasm = `${q.mpeg2 ? '&mpeg2=1' : ''}${q.vc1 ? '&vc1=1' : ''}`;
    const res = await this.authed(`${discPath(discId)}levels?hevc=${flag(q.hevc)}&hevc10=${flag(q.hevc10)}&hdr=${flag(q.hdr)}${wasm}&audio=${q.audio}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return ((await res.json()) as { levels: LevelInfo[] }).levels;
  }

  /** Gives the viewing's GPU lease back; the lease also lapses by itself, so a failure is only logged. */
  async releaseViewing(discId: string, at: LevelAt): Promise<void> {
    try {
      const res = await this.authed(`${discPath(discId)}viewing?level=${at.level}&audio=${at.audio}`, { method: 'DELETE' });
      if (!res.ok) console.warn(`The NAS refused to release the viewing (${res.status}).`);
    } catch (err) {
      console.warn('Could not release the viewing.', err);
    }
  }

  /** Throughput of reading the probe (the first 4 MiB of the disc's largest clip), in megabits per second. */
  async probe(discId: string): Promise<{ mbps: number }> {
    const started = this.deps.now();
    const res = await this.authed(`${discPath(discId)}probe`, {}, true);
    if (!res.ok) throw new NasHttpError(res.status, await errorCode(res));
    const bytes = (await res.arrayBuffer()).byteLength;
    const seconds = Math.max(this.deps.now() - started, 1) / 1000;
    return { mbps: (bytes * 8) / 1e6 / seconds };
  }

  /** This person's places in a disc, or null when there are none. */
  async playbackPlaces(discKey: string, opts: { readonly timeoutMs?: number } = {}): Promise<DiscPlaces | null> {
    const res = await this.authed(placePath(discKey), {}, false, opts.timeoutMs);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as DiscPlaces;
  }

  /**
   * Stores a place; 'stale' when the NAS holds a newer one. `keepalive` (for a page being hidden or closed) applies
   * over HTTPS only, and only to a body small enough for it: a WebRTC connection closes with the page.
   */
  async putPlace(place: PlaybackPlace, opts: { readonly keepalive?: boolean } = {}): Promise<'stored' | 'stale'> {
    const init = jsonBody('PUT', place);
    const keepalive = opts.keepalive === true && (init.body as string).length <= KEEPALIVE_MAX_BYTES;
    const res = await this.authed(placePath(place.discKey, place.playlistId), keepalive ? { ...init, keepalive } : init, false, PLACE_TIMEOUT_MS);
    if (res.status === 409 && (await errorCode(res)) === 'stale') return 'stale';
    if (!res.ok) throw await httpError(res);
    return 'stored';
  }

  /** Deletes a disc's places, or one playlist's. */
  async deletePlace(discKey: string, playlistId?: string): Promise<void> {
    await this.ok(placePath(discKey, playlistId), { method: 'DELETE' });
  }

  /**
   * The Continue watching row: unfinished places and Up next cards, newest first; with `library: 'encodes'` the encodes'
   * row (its cards carry `encodeId`), which answers 503 `indexing` during the first scan.
   */
  async continueWatching(opts: { readonly timeoutMs?: number; readonly library?: 'encodes' } = {}): Promise<ContinueItem[]> {
    const res = await this.authed(opts.library ? `me/playback?library=${opts.library}` : 'me/playback', {}, false, opts.timeoutMs);
    if (!res.ok) throw await httpError(res);
    return ((await res.json()) as ContinueItem[]).map(continueItemFromWire);
  }

  /**
   * A title's progress by disc id and playlist id; null when the title isn't open to this device (or unknown). With
   * `library: 'encodes'` an encodes show's, by encode id (its one playlist `mkv`).
   */
  async titleProgress(titleId: string, opts: { readonly library?: 'encodes' } = {}): Promise<Record<string, Record<string, PlaylistProgress>> | null> {
    const res = await this.authed(`me/playback/title/${encodeURIComponent(titleId)}${opts.library ? `?library=${opts.library}` : ''}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as Record<string, Record<string, PlaylistProgress>>;
  }

  /** The encodes folder's state; `configured: false` when the NAS has none. */
  async encodesStatus(): Promise<EncodesStatus> {
    return (await this.json('encodes/status')) as EncodesStatus;
  }

  /** The encodes shows (and for owners the files left unfiled); 503 `indexing` (NasHttpError) during the first scan. */
  async encodeShows(): Promise<EncodeShowList> {
    return (await this.json('encodes/shows')) as EncodeShowList;
  }

  /** An encodes show; null when the NAS has no show by that id (its id may have changed: docs/known-issues.md). */
  async encodeShow(id: string): Promise<EncodeShow | null> {
    const res = await this.authed(`encodes/shows/${encodeURIComponent(id)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return encodeShowFromWire((await res.json()) as EncodeShow);
  }

  /** An encoded episode as the NAS indexed it (chapters, tracks); null when the NAS has none by that id. */
  async encode(id: string, opts: { readonly timeoutMs?: number } = {}): Promise<EncodeDetail | null> {
    const res = await this.authed(`encodes/${encodeURIComponent(id)}`, {}, false, opts.timeoutMs);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as EncodeDetail;
  }

  /** An encoded episode's manifest for the engine: its one file, `EPISODE.MKV`, with its size now. */
  async encodeManifest(id: string): Promise<DiscManifest> {
    return (await this.json(`encodes/${encodeURIComponent(id)}/manifest`)) as DiscManifest;
  }

  /** The encode's API base for the engine (`EncodeSpec.base`): `<NAS base>encodes/<id>/`, on the NAS's current route. */
  async encodeBase(id: string): Promise<string> {
    const pairing = await this.pairing();
    if (!pairing) throw new Error(NAS_MESSAGES.unpaired);
    return `${await this.apiBase(pairing)}encodes/${encodeURIComponent(id)}/`;
  }

  /**
   * This person's player settings, the same on each of their devices. A NAS from before disc preferences answers
   * without `discPreferences` (undefined, not null).
   */
  async playerSettings(): Promise<PlayerSettings> {
    return (await this.json('me/player-settings')) as PlayerSettings;
  }

  /** Stores this person's player settings (without disc preferences the NAS keeps its own); answers what it stored. */
  async putPlayerSettings(settings: PlayerSettingsBody): Promise<PlayerSettings> {
    return (await this.json('me/player-settings', jsonBody('PUT', settings))) as PlayerSettings;
  }

  /**
   * This person's edition of a title (`TitleDetail.title.id`): a key shows that edition wherever a season holds it, null
   * goes back to the preferred one. Their other picks and settings stay.
   */
  async setEditionPick(titleId: string, key: string | null): Promise<void> {
    await this.putPlayerSettings({ editions: { [titleId]: key } });
  }

  /** The subtitles stored for a disc (owners also see those no longer attached). */
  async subtitlesForDisc(discKey: string, opts: { readonly timeoutMs?: number } = {}): Promise<StoredSubtitle[]> {
    return this.subtitleList(`subtitles?discKey=${encodeURIComponent(discKey)}`, opts.timeoutMs);
  }

  /** The subtitles stored for a title's episodes. */
  async subtitlesForTitle(titleId: string): Promise<StoredSubtitle[]> {
    return this.subtitleList(`subtitles?titleId=${encodeURIComponent(titleId)}`);
  }

  /** Every upload on the NAS, attached or not (owners only). */
  async allSubtitles(): Promise<StoredSubtitle[]> {
    return this.subtitleList('subtitles?all=1');
  }

  private async subtitleList(path: string, timeoutMs?: number): Promise<StoredSubtitle[]> {
    const res = await this.authed(path, {}, false, timeoutMs);
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as StoredSubtitle[];
  }

  /** A stored subtitle's file, then its fonts, as `File`s named as stored; `signal` stops the downloads. */
  async subtitleFiles(s: StoredSubtitle, signal?: AbortSignal): Promise<File[]> {
    const id = encodeURIComponent(s.id);
    const base = s.pick === true ? `fansubs/picks/${id}` : `subtitles/${id}`;
    const get = async (path: string, name: string): Promise<File> => new File([await (await this.ok(path, signal ? { signal } : undefined)).arrayBuffer()], name);
    return [await get(`${base}/file`, s.fileName), ...(await Promise.all(s.fonts.map((f) => get(`${base}/fonts/${encodeURIComponent(f.name)}`, f.name))))];
  }

  /** Owners: registers a subtitle (its file and fonts go up next). A release upload's answer also names the fonts the NAS lacks (`needFonts`). */
  async createSubtitle(body: SubtitleCreate): Promise<StoredSubtitle & Partial<SubtitleCreateRelease>> {
    return (await this.json('subtitles', jsonPost(body))) as StoredSubtitle & Partial<SubtitleCreateRelease>;
  }

  /** Owners: sends the subtitle file. `onProgress` is told the bytes sent once they have all gone. */
  async uploadSubtitleFile(id: string, file: File, onProgress?: (sent: number) => void): Promise<StoredSubtitle> {
    return this.upload(`subtitles/${encodeURIComponent(id)}/file/${encodeURIComponent(file.name)}`, file, onProgress);
  }

  /** Owners: sends one font of a subtitle; `onProgress` as for the file. */
  async uploadSubtitleFont(id: string, file: File, onProgress?: (sent: number) => void): Promise<StoredSubtitle> {
    return this.upload(`subtitles/${encodeURIComponent(id)}/fonts/${encodeURIComponent(file.name)}`, file, onProgress);
  }

  /** Owners: changes a subtitle's name, language, default offset or attachment. */
  async updateSubtitle(id: string, patch: SubtitlePatch): Promise<StoredSubtitle> {
    return (await this.json(`subtitles/${encodeURIComponent(id)}`, jsonBody('PATCH', patch))) as StoredSubtitle;
  }

  /** Owners: what the fansub run found for a title. */
  async fansubTitle(titleId: string): Promise<FansubTitleState> {
    return (await this.json(`fansubs/titles/${encodeURIComponent(titleId)}`)) as FansubTitleState;
  }

  /** Owners: starts a fansub run for a title now (409 `running` when one is going). */
  async runFansubs(titleId: string): Promise<FansubTitleState> {
    return (await this.json(`fansubs/titles/${encodeURIComponent(titleId)}/run`, { method: 'POST' })) as FansubTitleState;
  }

  /** Owners: brings back the fansubs of a title that were deleted. */
  async undeleteFansubs(titleId: string): Promise<void> {
    await this.ok(`fansubs/titles/${encodeURIComponent(titleId)}/undelete`, { method: 'POST' });
  }

  /** Owners: lines a fansub up again on its episode's disc. */
  async realignFansub(id: string): Promise<StoredSubtitle> {
    return (await this.json(`fansubs/subtitles/${encodeURIComponent(id)}/realign`, { method: 'POST' })) as StoredSubtitle;
  }

  /** Owners: drops a fansub's alignment, back to the release's own timing. */
  async originalFansubTiming(id: string): Promise<StoredSubtitle> {
    return (await this.json(`fansubs/subtitles/${encodeURIComponent(id)}/original`, { method: 'POST' })) as StoredSubtitle;
  }

  /** Owners: the languages fansub runs keep. */
  async fansubLanguages(): Promise<string[]> {
    return ((await this.json('fansubs/languages')) as { languages: string[] }).languages;
  }

  async setFansubLanguages(codes: readonly string[]): Promise<string[]> {
    return ((await this.json('fansubs/languages', jsonBody('PUT', { languages: codes }))) as { languages: string[] }).languages;
  }

  /** Searches Anime Tosho; `titleId` ranks the results by that title's SeaDex entry. */
  async searchTosho(q: string, titleId?: string): Promise<ToshoSearchResult[]> {
    const query = new URLSearchParams({ q });
    if (titleId !== undefined) query.set('titleId', titleId);
    return (await this.json(`fansubs/search?${query}`)) as ToshoSearchResult[];
  }

  /** Owners: a release's files and tracks, for sending them to a title's episodes (no file is matched to a disc). */
  async toshoFiles(id: number): Promise<ToshoReleaseFiles> {
    return (await this.json(`fansubs/releases/${id}`)) as ToshoReleaseFiles;
  }

  /** Owners: sends a chosen release's files to the title's episodes; answers the run as it starts (409 `chosen-refused`). */
  async chooseRelease(titleId: string, body: FansubChosenRequest): Promise<FansubChosenRun> {
    return (await this.json(`fansubs/titles/${encodeURIComponent(titleId)}/chosen`, jsonBody('POST', body))) as FansubChosenRun;
  }

  /** Owners: how far the title's latest chosen release has got; null when none ran since the NAS started. */
  async chosenRun(titleId: string): Promise<FansubChosenRun | null> {
    const res = await this.authed(`fansubs/titles/${encodeURIComponent(titleId)}/chosen`);
    if (res.status === 404) return null;
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as FansubChosenRun;
  }

  /**
   * The episodes of a disc's playlist that another release of the season also holds, and whether each pair is lined
   * up; asking starts a pending pair's line-up. No episodes from a NAS that doesn't line releases up.
   */
  async otherRelease(discId: string, playlistId: string): Promise<OtherReleaseAnswer> {
    const res = await this.authed(`discs/${encodeURIComponent(discId)}/other-release?playlist=${encodeURIComponent(playlistId)}`);
    if (res.status === 404) return { episodes: [] };
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as OtherReleaseAnswer;
  }

  /** A release's files and tracks, with the file that is the episode the disc's playlist holds. */
  async toshoRelease(id: number, discKey: string, playlistId: string, parts?: number): Promise<ToshoReleaseFiles> {
    const query = new URLSearchParams({ discKey, playlistId, ...(parts !== undefined ? { parts: String(parts) } : {}) });
    return (await this.json(`fansubs/releases/${id}?${query}`)) as ToshoReleaseFiles;
  }

  /** Lines a track of an Anime Tosho file up on this disc's playlist, as this person's own pick. */
  async pickFansub(body: FansubPickRequest): Promise<FansubPick> {
    return (await this.json('fansubs/picks', jsonPost(body))) as FansubPick;
  }

  /**
   * How far the pick of `req` has got: being fetched, being lined up, kept (`ready`), or neither (`none`). `none` from a
   * NAS without the route (404).
   */
  async pickStatus(req: FansubPickRequest): Promise<FansubPickStatus['stage']> {
    const query = new URLSearchParams({ fileId: String(req.fileId), track: String(req.track), discKey: req.discKey, playlistId: req.playlistId });
    if (req.part) {
      query.set('fromMs', String(req.part.fromMs));
      query.set('toMs', String(req.part.toMs));
    }
    const res = await this.authed(`fansubs/picks/status?${query}`);
    if (res.status === 404) return 'none';
    if (!res.ok) throw await httpError(res);
    return ((await res.json()) as FansubPickStatus).stage;
  }

  /**
   * How many other episodes of the playing episode's season a batch of this release's track would get. 0 when there are
   * none, while this person's batch runs, behind a closed title gate, and from a NAS without batches (404, or 403 to a
   * guest, whose older NAS takes the route for an owner's).
   */
  async batchPreview(req: FansubBatchRequest): Promise<number> {
    const query = new URLSearchParams({ releaseId: String(req.releaseId), trackName: req.trackName, discKey: req.discKey, playlistId: req.playlistId });
    const res = await this.authed(`fansubs/batches/preview?${query}`);
    if (res.status === 404 || res.status === 403) return 0;
    if (!res.ok) throw await httpError(res);
    return ((await res.json()) as { count: number }).count;
  }

  /** Starts a batch for the other episodes of the playing episode's season; 409 `nothing-to-get` or `batch-running` and 429 `too-many` come as NasHttpError. */
  async startBatch(req: FansubBatchRequest): Promise<FansubBatch> {
    return (await this.json('fansubs/batches', jsonPost(req))) as FansubBatch;
  }

  /** A batch this person started, with each episode's progress; 404 (NasHttpError) once the NAS has forgotten it. */
  async batch(id: string): Promise<FansubBatch> {
    return (await this.json(`fansubs/batches/${encodeURIComponent(id)}`)) as FansubBatch;
  }

  /** Stops a batch: what isn't ready fails as stopped, what is stays. */
  async stopBatch(id: string): Promise<FansubBatch> {
    return (await this.json(`fansubs/batches/${encodeURIComponent(id)}`, { method: 'DELETE' })) as FansubBatch;
  }

  /** Owners: removes a subtitle with its fonts. */
  async deleteSubtitle(id: string): Promise<void> {
    await this.ok(`subtitles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /**
   * PUTs `file` as the raw body. A refusal aborts the request, so what is left of a large body stops crossing the link
   * (over WebRTC the upload otherwise runs on to its end; it stops only through its signal).
   */
  private async upload(path: string, file: File, onProgress?: (sent: number) => void): Promise<StoredSubtitle> {
    const controller = new AbortController();
    const res = await this.authed(path, { method: 'PUT', body: file, signal: controller.signal }, false, undefined, onProgress);
    if (!res.ok) {
      const error = await httpError(res);
      controller.abort();
      throw error;
    }
    return (await res.json()) as StoredSubtitle;
  }

  private async loadPairing(): Promise<NasPairing | null> {
    const generation = this.generation;
    const stored = await this.deps.store.get();
    if (generation !== this.generation) return this.current ?? null;
    const pairing = isPairing(stored, this.deps.isKey ?? isCryptoKey) ? stored : null;
    if (stored && !pairing) await this.deps.store.clear();
    if (generation !== this.generation) return this.current ?? null;
    this.current = pairing;
    return pairing;
  }

  private reset(pairing: NasPairing | null): void {
    this.generation++;
    this.current = pairing;
    this.cached = null;
    this.pending = null;
    this.routes.clear();
    for (const link of [...this.links.values()]) link.close();
    this.links.clear();
    for (const url of this.artUrls.values()) this.objectUrls.revoke(url);
    this.artUrls.clear();
    // last, so a listener's `pairing()` already gives the new pairing
    for (const listener of this.pairingListeners) listener();
  }

  private get objectUrls(): { create(blob: Blob): string; revoke(url: string): void } {
    return this.deps.objectUrls ?? { create: (blob) => URL.createObjectURL(blob), revoke: (url) => URL.revokeObjectURL(url) };
  }

  /** The connection `base` goes through now, if it is an `rtc://` base. */
  private linkFor(base: string): RtcLink | undefined {
    const rtc = RTC_URL.exec(base);
    return rtc ? this.links.get(rtc[1]) : undefined;
  }

  /** The API base to use for `pairing` now: its HTTPS base, or `rtc://<nasId>/api/` over a WebRTC connection. */
  private async apiBase(pairing: NasPairing): Promise<string> {
    const route = await chooseRoute(pairing, this.routeDeps(pairing));
    return route.kind === 'https' ? route.base : RTC_BASE(pairing.nasId!);
  }

  /** The route choice's dependencies for a paired device: its proofs for offers and TURN, its ticket, and this client's cache. */
  private routeDeps(pairing: NasPairing): RouteDeps {
    const ticket = ticketExp(pairing.signalTicket) === null ? {} : { ticket: pairing.signalTicket };
    return {
      fetch: this.deps.fetch,
      connect: (nasId) =>
        this.connect(
          nasId,
          { deviceProof: (sid) => this.deviceProof(pairing, sid), offerProof: (sid) => this.offerProof(pairing, sid), ...ticket },
          pairing.rendezvousUrl,
        ),
      cache: this.routes,
    };
  }

  /**
   * Opens a WebRTC connection to `nasId`, signalled through `worker` (a pairing's own Worker) or else the built-in one,
   * and routes its `rtc://` URLs through it until it closes. The session is dropped, as the NAS lets a new channel's
   * requests through only after a session on it.
   */
  private async connect(nasId: string, auth: Pick<RtcOpenOptions, 'deviceProof' | 'offerProof' | 'ticket' | 'inviteHash'>, worker?: string): Promise<RtcLink> {
    const service = (worker ?? this.deps.rendezvousUrl)?.trim();
    if (!service) throw new Error(NAS_MESSAGES.noRoute);
    const generation = this.generation;
    const open = this.deps.openRtc ?? ((opts: RtcOpenOptions) => RtcConnection.open(opts));
    const link = await open({ nasId, signallingUrl: service, ...auth });
    if (generation !== this.generation) {
      link.close(); // the pairing changed while it opened
      throw new NasLostError();
    }
    const replaced = this.links.get(nasId);
    if (replaced && replaced !== link) replaced.close();
    this.links.set(nasId, link);
    this.cached = null;
    link.onClose(() => {
      if (this.links.get(nasId) === link) this.links.delete(nasId);
    });
    return link;
  }

  /** A paired device's proof for a TURN request on the signalling socket `sid`. */
  private async deviceProof(pairing: NasPairing, sid: string): Promise<DeviceProof> {
    const ts = this.deps.now();
    const signature = await this.deps.subtle.sign(ECDSA_SIGN, pairing.key.privateKey, turnProofMessage({ sid, ts }));
    return { deviceId: pairing.deviceId, ts, signature: base64url(new Uint8Array(signature)) };
  }

  /** A paired device's proof for an offer on the signalling socket `sid`. */
  private async offerProof(pairing: NasPairing, sid: string): Promise<OfferProof> {
    const signature = await this.deps.subtle.sign(ECDSA_SIGN, pairing.key.privateKey, offerProofMessage({ sid }));
    return { deviceId: pairing.deviceId, signature: base64url(new Uint8Array(signature)) };
  }

  /**
   * Once per pairing in this client's life, after a session starts: when the pairing's signalling ticket is missing
   * (or doesn't decode) or has under 60 days left, asks `me`, which keeps a later one. A pairing with no NAS id, or one
   * made straight at the server, never signals, so it is never asked for. It never holds up or fails the session; a
   * failure is logged once.
   */
  private checkTicket(pairing: NasPairing): void {
    if (pairing.nasId === undefined || pairing.direct === true) return;
    const key = pairingKey(pairing);
    if (this.ticketsAsked.has(key)) return;
    const exp = ticketExp(pairing.signalTicket);
    if (exp !== null && exp - this.deps.now() >= SIGNAL_TICKET_RENEW_MS) return;
    this.ticketsAsked.add(key);
    this.me().catch((err: unknown) => {
      if (this.ticketFailureLogged) return;
      this.ticketFailureLogged = true;
      console.warn('Could not renew the signalling ticket:', err);
    });
  }

  private async startSession(): Promise<NasSession> {
    const generation = this.generation;
    const pairing = await this.pairing();
    if (!pairing) throw new Error(NAS_MESSAGES.unpaired);
    const base = await this.apiBase(pairing);
    const challengeRes = await this.request(`${base}session/challenge`, jsonPost({ deviceId: pairing.deviceId }));
    if (challengeRes.status === 401) return this.unpaired(generation);
    if (!challengeRes.ok) throw new NasHttpError(challengeRes.status, await errorCode(challengeRes));
    const { challenge } = (await challengeRes.json()) as { challenge: string };
    let signature: ArrayBuffer;
    try {
      signature = await this.deps.subtle.sign(ECDSA_SIGN, pairing.key.privateKey, new TextEncoder().encode(challenge));
    } catch {
      // The stored key can't sign (damaged storage): the pairing is unusable.
      return this.unpaired(generation);
    }
    const link = this.linkFor(base);
    const res = await this.request(
      `${base}session`,
      jsonPost({ deviceId: pairing.deviceId, challenge, signature: base64url(new Uint8Array(signature)) }),
    );
    if (res.status === 401) return this.unpaired(generation);
    if (!res.ok) throw new NasHttpError(res.status, await errorCode(res));
    const session = (await res.json()) as NasSession;
    if (link) this.sessionLinks.set(session, link);
    if (generation === this.generation) {
      this.cached = session;
      for (const listener of this.sessionListeners) listener();
      this.checkTicket(this.current ?? pairing);
    }
    return session;
  }

  /** Forgets a pairing the NAS no longer knows (or that can't sign), unless it was replaced meanwhile, and tells the listeners. */
  private async unpaired(generation: number): Promise<never> {
    if (generation === this.generation) {
      this.reset(null);
      await this.deps.store.clear();
      for (const listener of this.unpairedListeners) listener();
    }
    throw new Error(NAS_MESSAGES.unpaired);
  }

  /**
   * `path` under the NAS base with the session token (as `Authorization: Bearer`, or `t=` for disc reads).
   * A 401 gets one retry with a fresh session (the token may have lapsed); a second 401 means the device was revoked.
   * Over WebRTC the session must have been started on the connection in use: when the connection changes under a
   * request (a drop and a reconnect), it starts again, and a 401 from the new connection isn't counted.
   */
  private async authed(path: string, init: RequestInit = {}, viaQuery = false, timeoutMs?: number, onSent?: (bytes: number) => void): Promise<Response> {
    let refused = 0;
    for (let attempt = 0; attempt < AUTHED_TRIES; attempt++) {
      const generation = this.generation;
      const pairing = await this.pairing();
      if (!pairing) throw new Error(NAS_MESSAGES.unpaired);
      const base = await this.apiBase(pairing);
      const session = await this.session();
      const link = this.linkFor(base);
      if (this.sessionLinks.get(session) !== link) {
        // started on another connection (or over HTTPS): this one hasn't seen it
        if (this.cached === session) this.cached = null;
        continue;
      }
      const { token } = session;
      // a read says which newer disc formats this build opens, so the NAS lists those discs to it
      const asked = (init.method ?? 'GET') === 'GET' && LISTS_DISCS.test(path) ? withFormats(path) : path;
      const url = viaQuery ? `${base}${asked}${asked.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}` : `${base}${asked}`;
      const headers = new Headers(init.headers);
      if (!viaQuery) headers.set('Authorization', `Bearer ${token}`);
      const res = await this.request(url, { ...init, headers }, timeoutMs, onSent);
      if (res.status !== 401) return res;
      if (this.cached?.token === token) this.cached = null;
      if (this.linkFor(base) !== link || link?.closed) continue; // the connection changed: not a revocation
      if (++refused > 1) return this.unpaired(generation);
    }
    throw new NasLostError();
  }

  private async ok(path: string, init?: RequestInit): Promise<Response> {
    const res = await this.authed(path, init);
    if (!res.ok) throw await httpError(res);
    return res;
  }

  private async json(path: string, init?: RequestInit): Promise<unknown> {
    const res = await this.ok(path, init);
    try {
      return await res.json();
    } catch (err) {
      // the connection closed while the body was coming
      throw (err as { reason?: unknown } | null)?.reason === 'nas-lost' ? new NasLostError() : err;
    }
  }

  /**
   * fetch, with a network failure (or the timeout, when given) reported as the NAS being unreachable. `rtc://` URLs go
   * through their NAS's WebRTC connection, and fail as NasLostError when it has closed. A failed HTTPS request makes
   * the next one choose its route again. `onSent` is told the bytes of a Blob body sent so far (at least once, when the
   * whole body has gone, even where nothing can say more).
   */
  private async request(url: string, init: RequestInit, timeoutMs?: number, onSent?: (bytes: number) => void): Promise<Response> {
    const rtc = /^rtc:\/\/([^/]+)\//.exec(url);
    const link = rtc ? this.links.get(rtc[1]) : undefined;
    if (rtc && !link) throw new NasLostError();
    const controller = new AbortController();
    const caller = init.signal;
    if (caller?.aborted) controller.abort();
    else caller?.addEventListener('abort', () => controller.abort(), { once: true });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs);
    try {
      const counted = onSent && init.body instanceof Blob ? { blob: init.body, onSent } : null;
      if (link) {
        const { keepalive: _https, ...rest } = init; // the connection closes with the page: keepalive means nothing there
        const body = counted ? { body: countingBody(counted.blob, counted.onSent) } : {};
        return await link.fetch(url, { ...rest, ...body, signal: controller.signal });
      }
      const send = this.deps.sendWithProgress ?? (typeof XMLHttpRequest === 'undefined' ? null : xhrSend(XMLHttpRequest));
      if (counted && send) return await send(url, { ...init, signal: controller.signal }, counted.onSent);
      const res = await this.deps.fetch(url, { ...init, signal: controller.signal });
      counted?.onSent(counted.blob.size);
      return res;
    } catch (err) {
      // stopped by the caller: the NAS may be fine, so the route stays
      if (caller?.aborted) throw err;
      if (link) throw link.closed ? new NasLostError() : new Error(RTC_UNREACHABLE);
      if (err instanceof TypeError || controller.signal.aborted) {
        if (this.current) this.routes.delete(routeKey(this.current));
        throw new Error(NAS_MESSAGES.unreachable);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What the code field shows for `raw`: upper case, dashes and spaces dropped, at most 12 characters, grouped by four. */
export function groupCodeInput(raw: string): string {
  return formatCode(raw.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, PAIRING_CODE_LENGTH));
}

/** A short label for this device, the default device name: 'iPad', 'iPhone', 'Mac Safari', 'Firefox', … */
export function defaultDeviceName(userAgent: string, maxTouchPoints: number): string {
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'iPad';
  if (/iPhone|iPod/.test(userAgent)) return 'iPhone';
  if (/Android/.test(userAgent)) return 'Android';
  if (/Firefox\//.test(userAgent)) return 'Firefox';
  const os = /Macintosh/.test(userAgent) ? 'Mac' : /Windows/.test(userAgent) ? 'Windows' : /CrOS/.test(userAgent) ? 'Chromebook' : /Linux/.test(userAgent) ? 'Linux' : '';
  const browser = /Edg\//.test(userAgent) ? 'Edge' : /Chrome\//.test(userAgent) ? 'Chrome' : /Safari\//.test(userAgent) ? 'Safari' : 'Browser';
  return os ? `${os} ${browser}` : browser;
}
