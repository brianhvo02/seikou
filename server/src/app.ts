import type { BuildInfo } from '@seikou/nas/build-info';
import { SERVER_BUILD } from './build';
import type { Auth } from './auth';
import type { BdjStore } from './bdj-store';
import type { PlaybackStore } from './playback-store';
import { playbackRoutes } from './routes/playback';
import type { PlayerSettingsStore } from './player-settings-store';
import { playerSettingsRoutes } from './routes/player-settings';
import { fansubRoutes } from './routes/fansubs';
import type { FansubRouteOptions } from './routes/fansubs';
import type { OtherReleaseService } from './lineups/service';
import { otherReleaseRoutes, type OtherReleaseRouteOptions } from './routes/other-release';
import { subtitleRoutes } from './routes/subtitles';
import type { SubtitleStore } from './subtitle-store';
import type { CodeRegistrar } from './codes';
import { json } from './http';
import type { Handler } from './http';
import type { IsoTrees } from './iso';
import type { LevelService } from './levels/level-service';
import type { Library } from './library';
import { adminRoutes, bearerToken } from './routes/admin';
import { bdjStoreRoutes } from './routes/bdj-store';
import type { DiscActivity } from './disc-activity';
import { discRoutes } from './routes/discs';
import { encodeRoutes } from './routes/encodes';
import { remuxRoutes } from './routes/remuxes';
import type { RemuxStore } from './remuxes/store';
import type { EncodeIndex } from './encodes/index-store';
import type { UploadStore } from './encodes/uploads';
import { hideUnannounced } from './hidden-formats';
import { libraryRoute } from './routes/library';
import { pairRoutes } from './routes/pair';
import type { RelayState } from './rtc/relay';
import { titleRoutes } from './routes/titles';
import type { TitleLibrary } from './routes/titles';

/** What `appHandlers` needs to build the server's routes; each optional piece left out makes its routes answer 404 (or, for the encodes, say so). */
export interface AppOptions {
  /** People, devices and pairing codes; every route but health and pairing needs one of its tokens. */
  auth: Auth;
  /** The scanned disc roots, served by the library and disc routes. */
  library: Library;
  /** Each person's BD-J saved data. */
  bdjStore: BdjStore;
  /** Absent in tests that never touch places. */
  playbackStore?: PlaybackStore;
  /** Each person's player settings; absent in tests that never touch them. */
  playerSettingsStore?: PlayerSettingsStore;
  /** Owner-uploaded subtitles; without it, their routes answer 404. */
  subtitleStore?: SubtitleStore;
  /** This server's API as devices reach it (`PUBLIC_BASE`), registered with each pairing code. */
  publicBase: string;
  /** See `AdminOptions`. */
  appUrl?: string;
  /** The rendezvous Worker's base URL; pairing links name it when set. */
  rendezvousUrl?: string;
  /** Registers and unregisters pairing codes with the rendezvous Worker; absent when there is none. */
  registrar?: CodeRegistrar;
  /** How long a request waits for a code's registration before answering without it (see `AdminOptions`). */
  registrarDeadlineMs?: number;
  /** The clock in milliseconds since the epoch; tests inject one. Default `Date.now`. */
  now?: () => number;
  /** Whether a peer is the reverse proxy, whose `X-Forwarded-For` names the client (see `trustedProxy`). Default: no peer. */
  trustProxy?: (address: string) => boolean;
  /** The title library: without it, its routes answer 404. */
  titles?: TitleLibrary;
  /** The Cloudflare relay's settings and usage (admin, and `me`). */
  relay?: RelayState;
  /** This NAS's rendezvous id, given in `me`; null (the default) without a rendezvous. */
  nasId?: string | null;
  /** Issues a paired device's signalling ticket, given out by `me` and `pair/redeem`; absent (no ticket, `null`) without a rendezvous. */
  issueTicket?: (deviceId: string) => Promise<string | null>;
  /** This server's build, which `GET me` tells paired devices; `SERVER_BUILD` by default. */
  build?: BuildInfo;
  /** How long an owner's lookup may take. Default 10 s. */
  lookupTimeoutMs?: number;
  /** The quality levels; without them (`LEVELS_BACKEND=off` or a failed GPU self-test) only the original is served. */
  levels?: LevelService;
  /** The encodes folder's index (`ENCODES_DIR`); without it the encodes routes say it is not configured. */
  encodes?: EncodeIndex;
  /** How long an encodes request waits for the first scan before 503 (default 30 s; tests shorten it). */
  encodesWaitMs?: number;
  /** The owner's resumable uploads into the encodes folder. */
  encodeUploads?: UploadStore;
  /** The owner's resumable uploads into the remux folder (`REMUX_DIR`); without it the remux routes say it is not configured. */
  remuxes?: RemuxStore;
  /** The parsed ISO trees, shared with the quality levels' disc sources. */
  isoTrees?: IsoTrees;
  /** Told of every disc file read, so background work can wait while someone watches. */
  activity?: DiscActivity;
  /** The line-ups of episodes two editions both hold; without them (`LINEUPS=off`) the route answers 404 and the editions carry no counts. */
  otherRelease?: { service: OtherReleaseRouteOptions['service'] & Pick<OtherReleaseService, 'counts'>; discKey: OtherReleaseRouteOptions['discKey'] };
  /** Fansubs from SeaDex and Anime Tosho; without them, their routes answer 404. */
  fansubs?: FansubRouteOptions;
}

/** Answers 401 to any request without a valid token (`t=` query or `Authorization: Bearer`); lets the rest through. */
export function requireToken(auth: Auth): Handler {
  return async (req, url) => {
    const token = bearerToken(req.headers.authorization) ?? url.searchParams.get('t');
    return token !== null && auth.verify(token) ? null : json(401, { error: 'unauthorized' });
  };
}

/** Every route after health: pairing and sessions open, everything else behind a token. */
export function appHandlers(opts: AppOptions): Handler[] {
  const { auth } = opts;
  // a release upload's landed file is lined up with the disc by the fansub service's queue
  const fansubService = opts.fansubs?.service;
  // each person's edition picks, from their player settings
  const settings = opts.playerSettingsStore;
  const pickedEditions = settings ? (personId: string) => settings.get(personId).editions ?? {} : undefined;
  return [
    pairRoutes(auth, { now: opts.now ?? Date.now, trustProxy: opts.trustProxy ?? (() => false), registrar: opts.registrar, issueTicket: opts.issueTicket }),
    requireToken(auth),
    bdjStoreRoutes(auth, opts.bdjStore),
    ...(opts.playerSettingsStore ? [playerSettingsRoutes(auth, opts.playerSettingsStore)] : []),
    ...(opts.fansubs ? [fansubRoutes(auth, opts.fansubs, opts.titles)] : []),
    remuxRoutes(auth, opts.remuxes),
    ...(opts.subtitleStore ? [subtitleRoutes(auth, opts.subtitleStore, { titles: opts.titles, library: opts.library, fansubs: fansubService, ...(fansubService ? { onReleaseFile: (id: string) => fansubService.lineUpRelease(id, { urgent: true }) } : {}) })] : []),
    // every answer that names discs passes through the filter for clients that don't open HD DVDs
    hideUnannounced(opts.library, [
      ...(opts.playbackStore ? [playbackRoutes(auth, opts.playbackStore, { titles: opts.titles, library: opts.library, encodes: opts.encodes, encodesWaitMs: opts.encodesWaitMs })] : []),
      adminRoutes(auth, {
        library: opts.library, bdjStore: opts.bdjStore, publicBase: opts.publicBase, appUrl: opts.appUrl, rendezvousUrl: opts.rendezvousUrl, registrar: opts.registrar, registrarDeadlineMs: opts.registrarDeadlineMs,
        titles: opts.titles, relay: opts.relay, levels: opts.levels, now: opts.now, lookupTimeoutMs: opts.lookupTimeoutMs, lineUps: opts.otherRelease?.service,
      }),
      libraryRoute(opts.library),
      ...(opts.titles ? [titleRoutes(auth, opts.titles, opts.relay, opts.nasId ?? null, opts.levels !== undefined, opts.issueTicket, pickedEditions, opts.build ?? SERVER_BUILD)] : []),
      encodeRoutes(opts.auth, opts.encodes, opts.titles, opts.encodesWaitMs, opts.encodeUploads),
      // before the disc routes, which answer every other path under a disc
      ...(opts.otherRelease ? [otherReleaseRoutes(opts.otherRelease)] : []),
      discRoutes(opts.library, opts.levels && { service: opts.levels, auth }, opts.isoTrees, opts.activity),
    ]),
  ];
}
