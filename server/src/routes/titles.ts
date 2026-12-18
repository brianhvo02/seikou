import type { BuildInfo } from '@seikou/nas/build-info';
import { SERVER_BUILD } from '../build';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Auth, Device } from '../auth';
import { HttpError, json } from '../http';
import type { Handler, Response } from '../http';
import type { RelayState } from '../rtc/relay';
import { signalTicketFor } from '../rtc/signal-proof';
import type { DiscSlot, TitleDetail } from '@seikou/nas/nas-api';
import { readOfferFilters } from '@seikou/nas/offers';
import type { OwnerStore } from '@seikou/titles/owner-store';
import type { TitleService } from '../titles/service';
import { bearerToken } from './admin';

/** What the title and owner routes work on. */
export interface TitleLibrary {
  readonly service: TitleService;
  readonly owner: OwnerStore;
}

/** A title as a non-owner sees it: the re-filed mark on its disc slots is the owners' alone. */
function withoutRereadReasons(detail: TitleDetail): TitleDetail {
  const slots = (list: readonly DiscSlot[]): DiscSlot[] => list.map((d) => (d.rereadReason === null ? d : { ...d, rereadReason: null }));
  return { ...detail, extras: slots(detail.extras), seasons: detail.seasons.map((x) => ({ ...x, discs: slots(x.discs), extras: slots(x.extras) })) };
}

/** The catalogue's art ids (`artIdOf`); anything else is unknown. */
const ART_ID = /^[0-9a-f]{32}$/;
const ART_CACHE = 'private, max-age=2592000, immutable';

const notFound = (): Response => json(404, { error: 'not found' });

/** The request's device, from `Authorization: Bearer` or `t=`; `requireToken` has already let only valid ones through. */
export function requestDevice(auth: Auth, authorization: string | undefined, url: URL): Device | null {
  const token = bearerToken(authorization) ?? url.searchParams.get('t');
  return token === null ? null : auth.verify(token);
}

/** `decodeURIComponent` of one path segment; throws `HttpError(400, 'bad request')` on a malformed escape. */
export function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'bad request');
  }
}

/**
 * `GET /api/me`, `GET /api/titles`, `GET /api/titles/<id>` and `GET /api/art/<artId>?size=small|large`, behind the
 * token guard (401 `unauthorized` otherwise; 404 `not found` for an unknown title, art id, or a bad `size`). While the gate is `owners`, a guest gets 404 from every title route, so the library's existence isn't
 * revealed; `me` answers every paired device, with the relay's usage while the relay is on (else null)
 * and the NAS's rendezvous id (`nasId`, null without a rendezvous), so a pairing made before the WebRTC route learns it,
 * whether the NAS offers quality levels (`levels`: false when `LEVELS_BACKEND` is off or the GPU self-test failed),
 * the device's signalling ticket from `issueTicket` (`signalTicket`, null without a rendezvous or an issuer), and the
 * server's build (`server`; only to paired devices, never in the open health check).
 * `GET titles/<id>` shows the requesting person's edition picks (`editionPicks`, from their player settings; none
 * without it), so each person sees the edition they picked and no one else's. It takes the library's filters
 * (`audio`, `subs`, `country`, read by `readOfferFilters`, a malformed value dropped): each season then shows a matching
 * edition and marks which match, for that answer only; a pick is never saved.
 */
export function titleRoutes(
  auth: Auth,
  library: TitleLibrary,
  relay?: RelayState,
  nasId: string | null = null,
  levels = false,
  issueTicket?: (deviceId: string) => Promise<string | null>,
  editionPicks?: (personId: string) => Readonly<Record<string, string>>,
  build: BuildInfo = SERVER_BUILD,
): Handler {
  const { service } = library;
  return async (req, url) => {
    if (req.method !== 'GET') return null;
    const path = url.pathname;
    const isMe = path === '/api/me';
    const isTitles = path === '/api/titles' || path.startsWith('/api/titles/');
    const isArt = path.startsWith('/api/art/');
    if (!isMe && !isTitles && !isArt) return null;
    const device = requestDevice(auth, req.headers.authorization, url);
    if (!device) return json(401, { error: 'unauthorized' });
    const open = device.owner || service.gate() === 'everyone';
    if (isMe) {
      const usage = relay?.settings().enabled ? relay.usage() : null;
      const signalTicket = await signalTicketFor(issueTicket, device.id);
      return json(200, { owner: device.owner, titleLibrary: open, personId: device.personId, personName: device.personName, relay: usage, nasId, levels, signalTicket, server: build });
    }
    if (!open) return notFound();

    const segments = path.split('/').slice(3);
    if (segments.length > 1) return notFound();
    const catalogue = service.catalogue();
    if (isTitles) {
      if (segments.length === 0) return json(200, { titles: catalogue.titles });
      // a joined-in title's id (`aliasOf`) answers the joined title
      const detail = service.titleDetail(decodeSegment(segments[0]!), editionPicks?.(device.personId) ?? {}, readOfferFilters(url.searchParams));
      return detail ? json(200, device.owner ? detail : withoutRereadReasons(detail)) : notFound();
    }

    const artId = segments[0]!;
    const size = url.searchParams.get('size') ?? 'small';
    if (!ART_ID.test(artId) || (size !== 'small' && size !== 'large')) return notFound();
    // lookup results' posters only for owners, who alone can look up
    const source = catalogue.art(artId) ?? service.encodeArtUrls(artId) ?? (device.owner ? service.lookupArtUrls(artId) : null);
    if (!source) return notFound();
    // a folder cover's file comes only from the catalogue, which found it itself; never from the request
    const cached = await service.art.get(artId, size, 'file' in source ? { file: source.file } : source[size]);
    if (!cached) return notFound();
    let length: number;
    try {
      length = (await stat(cached.path)).size;
    } catch {
      return notFound();
    }
    return {
      status: 200,
      headers: {
        'Content-Type': cached.type,
        'Content-Length': String(length),
        'Cache-Control': ART_CACHE,
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
      body: createReadStream(cached.path),
    };
  };
}
