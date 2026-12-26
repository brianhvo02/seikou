// SPDX-License-Identifier: LGPL-3.0-or-later
import type { TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import { writeOfferFilters, type OfferFilters } from '@seikou/nas/offers';
import type { NasClient } from './nas-client';

/** The filters as their query string, `''` with none set: what a title's detail is cached and compared by. */
export function filterQuery(filters: OfferFilters): string {
  const params = new URLSearchParams();
  writeOfferFilters(params, filters);
  return params.toString();
}

/** A cached request, forgotten if it fails so the next visit asks again. */
function cached<T>(get: () => Promise<T> | undefined, set: (p: Promise<T> | undefined) => void, load: () => Promise<T>): Promise<T> {
  const hit = get();
  if (hit) return hit;
  const p = load();
  set(p);
  p.catch(() => {
    if (get() === p) set(undefined);
  });
  return p;
}

/**
 * What the library fetched this session (the title list and each title's detail), so leaving and coming back, or going
 * back from a title, doesn't fetch again.
 */
export class TitleCache {
  private readonly nas: Pick<NasClient, 'titles' | 'title'>;
  private list: Promise<TitleSummary[]> | undefined;
  private readonly details = new Map<string, Promise<TitleDetail>>();

  /** An empty cache over `nas`. */
  constructor(nas: Pick<NasClient, 'titles' | 'title'>) {
    this.nas = nas;
  }

  /** The library's titles. */
  titles(): Promise<TitleSummary[]> {
    return cached(() => this.list, (p) => (this.list = p), () => this.nas.titles());
  }

  /** A title's detail, asked for with `filters` (each set of filters its own entry). */
  title(id: string, filters: OfferFilters = {}): Promise<TitleDetail> {
    const { details } = this;
    const key = `${id}?${filterQuery(filters)}`;
    return cached(() => details.get(key), (p) => (p ? details.set(key, p) : details.delete(key)), () => this.nas.title(id, filters));
  }

  /** After a change to one title: its details, with any filters, are fetched again. */
  forgetTitle(id: string): void {
    const { details } = this;
    for (const key of [...details.keys()]) if (key.startsWith(`${id}?`)) details.delete(key);
  }

  /** After an owner change: the titles and their details are fetched again. */
  forgetTitles(): void {
    this.list = undefined;
    this.details.clear();
  }
}

const sessionCaches = new WeakMap<NasClient, TitleCache>();

/** The session's cache of `nas`'s titles, one per client. */
export function titleCacheOf(nas: NasClient): TitleCache {
  let cache = sessionCaches.get(nas);
  if (!cache) sessionCaches.set(nas, (cache = new TitleCache(nas)));
  return cache;
}
