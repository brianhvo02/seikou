// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Keeps discs of a format a client hasn't said it opens out of every answer to that client, and episode lists made of
 * the parts of a play-all from a client that doesn't play those. The site deploys apart from the NAS, so a NAS that
 * lists HD DVDs, Video CDs and Super Audio CDs is asked by sites that would misread one as a Blu-ray.
 */
import { announcesEpisodeParts, announcesEveryFormat, unannouncedFormat } from '@seikou/nas/disc-formats';
import type { Handler } from './http';

/** The part of the library the filter asks: a disc by its id. */
interface Discs {
  disc(id: string): { readonly format?: string } | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `value` without the discs `hidden` names: an entry of a list is left out when it names one by `discId`, is one
 * (its `id`), or lists `copies` that are all hidden. Anything else is passed on as it came.
 */
function without(value: unknown, hidden: (id: unknown) => boolean): unknown {
  if (Array.isArray(value)) {
    const kept: unknown[] = [];
    for (const item of value) {
      if (isRecord(item)) {
        if (hidden(item.discId) || hidden(item.id)) continue;
        const filtered = without(item, hidden) as Record<string, unknown>;
        if (Array.isArray(item.copies) && item.copies.length > 0 && (filtered.copies as unknown[]).length === 0) continue;
        kept.push(filtered);
      } else {
        kept.push(without(item, hidden));
      }
    }
    return kept;
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, without(v, hidden)]));
}

/**
 * `value` with every episode list that holds an episode inside a play-all (`startS`) made null, as a season whose
 * episodes aren't known: for a client that would start each of them at the playlist's beginning. `found` is called
 * when there was one.
 */
function withoutPartLists(value: unknown, found: () => void): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutPartLists(item, found));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => {
    if (key === 'episodes' && Array.isArray(v) && v.some((e) => isRecord(e) && typeof e.startS === 'number')) {
      found();
      return [key, null];
    }
    return [key, withoutPartLists(v, found)];
  }));
}

/**
 * `handlers` as one handler whose JSON answers leave out every disc of a format the request's client hasn't said it
 * opens (`unannouncedFormat`: an HD DVD, a Video CD, a Super Video CD, a Super Audio CD), and every episode list made of the parts of a
 * play-all unless the client says it plays those (`announcesEpisodeParts`). The first handler to answer answers, as in
 * a list of handlers.
 */
export function hideUnannounced(library: Discs, handlers: readonly Handler[]): Handler {
  return async (req, url) => {
    for (const handler of handlers) {
      const response = await handler(req, url);
      if (!response) continue;
      const formats = announcesEveryFormat(url);
      const parts = announcesEpisodeParts(url);
      if ((formats && parts) || typeof response.body !== 'string') return response;
      if (!/^application\/json/.test(response.headers?.['Content-Type'] ?? '')) return response;
      let any = false;
      const hidden = (id: unknown): boolean => {
        const is = typeof id === 'string' && id !== '' && unannouncedFormat(library.disc(id)?.format, url);
        any ||= is;
        return is;
      };
      let filtered = formats ? JSON.parse(response.body) as unknown : without(JSON.parse(response.body), hidden);
      if (!parts) filtered = withoutPartLists(filtered, () => { any = true; });
      return any ? { ...response, body: JSON.stringify(filtered) } : response;
    }
    return null;
  };
}
