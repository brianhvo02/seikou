// SPDX-License-Identifier: LGPL-3.0-or-later
import { isAnswered, placeKey, refusedOnce, replaces, type OutboxEntry, type PlaceStore } from '../../src/ui/place-store';
import type { Host } from './host';

const KEY = 'place-outbox';

const isEntry = (value: unknown): value is OutboxEntry => {
  const entry = value as Partial<OutboxEntry> | null;
  return typeof entry?.place?.updatedAt === 'number' && typeof entry.pairing === 'string' && typeof entry.attempts === 'number';
};

/**
 * The places the NAS has not taken yet, as JSON under `keep`'s 'place-outbox', each under its disc and playlist. The
 * app plays only the NAS's discs, whose places are the NAS's: it holds none of its own, and no subtitle files. A
 * damaged record reads as empty.
 */
export function keepPlaceStore(host: Pick<Host, 'keep'>): PlaceStore {
  const read = (): Map<string, OutboxEntry> => {
    const text = host.keep.get(KEY);
    if (text === null) return new Map();
    try {
      return new Map(Object.entries(JSON.parse(text) as Record<string, unknown>).filter((e): e is [string, OutboxEntry] => isEntry(e[1])));
    } catch {
      return new Map();
    }
  };
  const write = (entries: Map<string, OutboxEntry>): void => host.keep.set(KEY, entries.size === 0 ? null : JSON.stringify(Object.fromEntries(entries)));
  /** Puts `change`'s answer in the place of the entry `key`, when the NAS's answer at `updatedAt` is about it. */
  const answer = (key: string, updatedAt: number, change: (entry: OutboxEntry) => OutboxEntry | null): void => {
    const entries = read();
    const entry = entries.get(key);
    if (!entry || !isAnswered(entry, updatedAt)) return;
    const next = change(entry);
    if (next) entries.set(key, next);
    else entries.delete(key);
    write(entries);
  };
  return {
    async put() {},
    async get() {
      return { defaults: null, places: {} };
    },
    async outbox() {
      return [...read().values()];
    },
    async queue(place, pairing) {
      const entries = read();
      if (!replaces(entries.get(placeKey(place))?.place, place)) return;
      write(entries.set(placeKey(place), { place, pairing, attempts: 0 }));
    },
    async sent(key, updatedAt) {
      answer(key, updatedAt, () => null);
    },
    async failed(key, updatedAt) {
      answer(key, updatedAt, refusedOnce);
    },
    async clearOutbox() {
      host.keep.set(KEY, null);
    },
    async forget(key) {
      const entries = read();
      if (entries.delete(key)) write(entries);
    },
    async putTextFiles() {},
    async textFiles() {
      return [];
    },
  };
}
