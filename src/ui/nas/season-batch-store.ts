// SPDX-License-Identifier: LGPL-3.0-or-later
import type { NasClient } from './nas-client';

/**
 * The viewer's season batch of Anime Tosho picks, held for the page's life per NAS client, so its row in the Subtitles
 * menu outlives the disc it was started from: the player screen closes and opens again with each disc, and the batch
 * runs on the NAS regardless. A change of pairing forgets it (the NAS answers 404 to anyone but its maker anyway).
 */

const held = new WeakMap<object, string>();
const watched = new WeakSet<object>();

/** The batch held for this NAS client, or null. */
export function heldSeasonBatch(nas: object): string | null {
  return held.get(nas) ?? null;
}

/** Holds a batch's id for this NAS client (null lets it go); forgotten when the client's pairing changes. */
export function holdSeasonBatch(nas: object & Partial<Pick<NasClient, 'onPairingChange'>>, id: string | null): void {
  if (id === null) {
    held.delete(nas);
    return;
  }
  held.set(nas, id);
  if (!watched.has(nas) && typeof nas.onPairingChange === 'function') {
    watched.add(nas);
    nas.onPairingChange(() => held.delete(nas));
  }
}
