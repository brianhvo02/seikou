// SPDX-License-Identifier: LGPL-3.0-or-later
import type { RemuxesStatus, RemuxFolderList, RemuxUploadFiled, RemuxUploadOpened } from '@seikou/nas/nas-api';
import type { Auth } from '../auth';
import { BodyTooLargeError, bodyStream, HttpError, json, readJson, viaChannel } from '../http';
import type { Handler, Response } from '../http';
import type { RemuxStore } from '../remuxes/store';
import { MAX_CHUNK_BYTES, UPLOAD_ID, UploadError } from '../uploads/resumable';
import { requestDevice } from './titles';

const ROUTE = /^\/api\/remuxes\/(?:(status)|(folders)|uploads(?:\/([^/]+)(\/complete)?)?)$/;
const CONTENT_RANGE = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/;

/**
 * The remux folder (`REMUX_DIR`), for owner devices over HTTPS only (401 without a token, 403 `forbidden` to others,
 * 403 `https-only` on a data channel, 404 `not-configured` without a remux folder):
 * `GET /api/remuxes/status` (`{ configured: true, available, freeBytes }`), `GET /api/remuxes/folders` (the release
 * folders and their `.mkv` files), and the resumable upload as the encodes take it: `POST /api/remuxes/uploads
 * { size, sha256, folder, file, replace? }` answers `{ id, ranges }`; `PUT uploads/<id>` takes one range
 * (`Content-Range: bytes a-b/size`, `Content-Length` equal to the range, at most `MAX_CHUNK_BYTES`; 400 or 413 closes the
 * connection); `GET uploads/<id>` the stored ranges; `POST uploads/<id>/complete` checks and files the remux (`{ path }`);
 * `DELETE uploads/<id>` aborts. The store's refusals (400 `bad-path`, 409 `exists`, 422 `bad-file`, 429, 503
 * `folder-unavailable`, 507 `no-room`) come from `RemuxStore`.
 */
export function remuxRoutes(auth: Auth, remuxes: RemuxStore | undefined): Handler {
  const answer = (err: unknown, close: boolean): Response => {
    if (err instanceof UploadError) return json(err.status, { error: err.message, ...err.extra }, { ...err.headers, ...(close ? { Connection: 'close' } : {}) });
    if (err instanceof HttpError) return json(err.status, { error: err.message }, { ...err.headers, ...(close ? { Connection: 'close' } : {}) });
    throw err;
  };

  return async (req, url) => {
    const match = ROUTE.exec(url.pathname);
    if (!match) return null;
    const method = req.method ?? 'GET';
    const [, status, folders, id, complete] = match;
    const allowed = status || folders ? ['GET'] : !id ? ['POST'] : complete ? ['POST'] : ['PUT', 'GET', 'DELETE'];
    if (!allowed.includes(method)) return json(405, { error: 'method not allowed' }, { Allow: allowed.join(', ') });
    const device = requestDevice(auth, req.headers.authorization, url);
    // a refused PUT leaves its body unread, so the connection can't carry another request
    const close = method === 'PUT';
    const shut: Record<string, string> = close ? { Connection: 'close' } : {};
    if (!device) return json(401, { error: 'unauthorized' }, shut);
    if (!device.owner) return json(403, { error: 'forbidden' }, shut);
    if (viaChannel(req)) return json(403, { error: 'https-only' }, shut);
    if (!remuxes) return json(404, { error: 'not-configured' }, shut);
    try {
      if (status) {
        const body: RemuxesStatus = { configured: true, ...(await remuxes.state()) };
        return json(200, body);
      }
      if (folders) {
        const body: RemuxFolderList = { folders: await remuxes.folders() };
        return json(200, body);
      }
      if (!id) {
        const input = (await readJson(req)) as Record<string, unknown> | null;
        if (!input || typeof input !== 'object') return json(400, { error: 'bad request' });
        const opened = await remuxes.create(device.id, input);
        const body: RemuxUploadOpened = { id: opened, ranges: (await remuxes.status(opened)).ranges };
        return json(200, body);
      }
      if (!UPLOAD_ID.test(id)) return json(404, { error: 'not found' }, shut);
      if (complete) {
        const body: RemuxUploadFiled = await remuxes.complete(id);
        return json(200, body);
      }
      if (method === 'GET') return json(200, await remuxes.status(id));
      if (method === 'DELETE') {
        await remuxes.abort(id);
        return { status: 204 };
      }
      const held = await remuxes.status(id);
      const m = CONTENT_RANGE.exec(String(req.headers['content-range'] ?? ''));
      if (!m) return json(400, { error: 'bad Content-Range' }, { Connection: 'close' });
      const [a, b, size] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (size !== held.size || a > b || b >= size) return json(400, { error: 'range outside the upload' }, { Connection: 'close' });
      const length = b - a + 1;
      if (length > MAX_CHUNK_BYTES) return json(413, { error: 'chunk too large' }, { Connection: 'close' });
      if (Number(req.headers['content-length'] ?? NaN) !== length) return json(400, { error: 'body length does not match the range' }, { Connection: 'close' });
      try {
        await remuxes.put(id, a, b, size, () => bodyStream(req, length));
      } catch (err) {
        if (err instanceof BodyTooLargeError) return json(400, { error: 'body longer than its range' }, { Connection: 'close' });
        throw err;
      }
      return { status: 204 };
    } catch (err) {
      return answer(err, close);
    }
  };
}
