// SPDX-License-Identifier: LGPL-3.0-or-later
import type { RemuxFolderList } from '@seikou/nas/nas-api';
import { NasError, type NasClient } from './client';

/** What the NAS says of its remux folder: whether it is set up, whether it is there now, and its free bytes. */
export interface RemuxFolderStatus {
  /** False when the NAS has no remux folder (`REMUX_DIR` unset). */
  configured: boolean;
  /** False while the folder is missing (a drive not mounted). */
  available: boolean;
  /** Free bytes on the folder's disk; null when unknown or not configured. */
  freeBytes: number | null;
}

/**
 * `GET remuxes/status`. A NAS without a remux folder (404 `not-configured`) is `configured: false`; a folder that is
 * away (503 `folder-unavailable`) is configured and not `available`. Anything else throws `NasError`.
 */
export async function remuxFolderStatus(client: NasClient, signal?: AbortSignal): Promise<RemuxFolderStatus> {
  try {
    const body = await client.json<{ available?: unknown; freeBytes?: unknown }>('remuxes/status', signal ? { signal } : {});
    return { configured: true, available: body.available === true, freeBytes: typeof body.freeBytes === 'number' ? body.freeBytes : null };
  } catch (e) {
    if (e instanceof NasError && e.code === 'http') {
      if (e.status === 404 && e.error === 'not-configured') return { configured: false, available: false, freeBytes: null };
      if (e.status === 503 && e.error === 'folder-unavailable') return { configured: true, available: false, freeBytes: null };
    }
    throw e;
  }
}

/** `GET remuxes/folders`: the release folders on the NAS and the `.mkv` files each holds, relative to it. */
export async function remuxFolders(client: NasClient, signal?: AbortSignal): Promise<{ name: string; files: string[] }[]> {
  const body = await client.json<RemuxFolderList>('remuxes/folders', signal ? { signal } : {});
  return body.folders.map((f) => ({ name: f.name, files: [...f.files] }));
}
