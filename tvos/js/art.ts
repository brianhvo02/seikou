// SPDX-License-Identifier: LGPL-3.0-or-later
import type { NasClient } from '../../src/ui/nas/nas-client';

/**
 * Where the picture `id` is fetched from: what Swift calls when a picture comes on screen. A view state names pictures
 * by id only, as the address carries the session token. This is the NAS client's own `artUrl`, which caches what it has
 * to and uses the token current now.
 */
export function artAddress(nas: NasClient, id: string, size: 'small' | 'large'): Promise<string> {
  return nas.artUrl(id, size);
}
