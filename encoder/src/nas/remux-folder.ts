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

/**
 * A remux to the NAS refused before anything is remuxed: its remux folder is not set up or away, or a file is there
 * already (`existing`, its `<folder>/<file>`; null for the other refusals).
 */
export class RemuxFolderRefusal extends Error {
  override name = 'RemuxFolderRefusal';
  constructor(
    message: string,
    readonly existing: string | null = null,
  ) {
    super(message);
  }
}

/** Throws `RemuxFolderRefusal` unless the NAS has a remux folder and it is there now (`remuxFolderStatus`). */
export async function checkRemuxFolder(client: NasClient, signal?: AbortSignal): Promise<void> {
  const status = await remuxFolderStatus(client, signal);
  if (!status.configured) throw new RemuxFolderRefusal('The NAS has no remux folder; set REMUX_MOUNT on it first.');
  if (!status.available) throw new RemuxFolderRefusal("The NAS's remux folder is not there now (is its drive mounted?).");
}

/**
 * Throws `RemuxFolderRefusal` naming the first of `paths` (`<folder>/<file>`, below the remux folder) that `exists`
 * finds on the NAS.
 */
export async function checkNoRemuxReplaced(paths: Iterable<string>, exists: (path: string) => Promise<boolean>): Promise<void> {
  for (const path of paths) {
    if (await exists(path)) throw new RemuxFolderRefusal(`The NAS's remux folder already has ${path}.`, path);
  }
}

/**
 * Why a remux can't go to the NAS now, in a sentence for the owner, or null when it can: the app is not paired
 * (`client` null), the NAS has no remux folder or the folder is away (`checkRemuxFolder`), or the NAS can't be asked.
 */
export async function remuxToNasRefusal(client: NasClient | null, signal?: AbortSignal): Promise<string | null> {
  if (client === null) return 'This app is not paired with a NAS, so the remux has nowhere to go there. Pair it in Settings first.';
  try {
    await checkRemuxFolder(client, signal);
    return null;
  } catch (e) {
    if (e instanceof RemuxFolderRefusal) return e.message;
    if (e instanceof NasError) return `The NAS can't be asked about its remux folder now: ${e.message}`;
    throw e;
  }
}
