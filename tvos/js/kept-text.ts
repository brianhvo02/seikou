// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DiscPlaces, PlaybackPlace } from '@seikou/nas/nas-api';
import { PLACE_TIMEOUT_MS, type NasClient } from '../../src/ui/nas/nas-client';
import type { KeptText } from '../../src/ui/place-model';

/** The text subtitles of a disc's places that have any, by playlist. */
export const textOf = (stored: DiscPlaces | null): Readonly<Record<string, KeptText>> =>
  Object.fromEntries(Object.values(stored?.places ?? {}).filter((p) => p.settings.textFiles.length > 0).map((p) => [p.playlistId, p.settings]));

/**
 * Sends places to the NAS without taking away text subtitles chosen elsewhere. Nothing draws text here, so a place
 * saved here names none, and the NAS keeps a place whole: what it had would be gone. A place without any is therefore
 * sent only once the NAS has said what the disc's places have, which is asked once for each time the disc is opened.
 * While that has no answer the send fails as an unanswered one does, and the place waits in the outbox.
 */
export class KeptTexts {
  private readonly known = new Map<string, Readonly<Record<string, KeptText>>>();
  /** Counts the changes of pairing. */
  private pairings = 0;

  constructor(private readonly nas: Pick<NasClient, 'putPlace' | 'playbackPlaces'>) {}

  /** A disc opens: `stored` is what the NAS said of its places, null when it did not answer or has none. */
  opened(discKey: string, stored: DiscPlaces | null): void {
    if (stored) this.known.set(discKey, textOf(stored));
    else this.known.delete(discKey);
  }

  /** Another person's places may be the NAS's now. */
  clear(): void {
    this.pairings++;
    this.known.clear();
  }

  /** `NasClient.putPlace`, with the text subtitles the NAS's place for that playlist has. */
  putPlace: NasClient['putPlace'] = async (place, opts) => this.nas.putPlace(place.settings.textFiles.length > 0 ? place : await this.kept(place), opts);

  private async kept(place: PlaybackPlace): Promise<PlaybackPlace> {
    let texts = this.known.get(place.discKey);
    if (!texts) {
      const { pairings } = this;
      texts = textOf(await this.nas.playbackPlaces(place.discKey, { timeoutMs: PLACE_TIMEOUT_MS }));
      // the place is of the person the device was paired to when the send began
      if (pairings !== this.pairings) throw new Error('The device was paired again.');
      this.known.set(place.discKey, texts);
    }
    const kept = texts[place.playlistId];
    if (!kept) return place;
    const { textFiles, textOn, textScale } = kept;
    return { ...place, settings: { ...place.settings, textFiles, textOn, textScale } };
  }
}
