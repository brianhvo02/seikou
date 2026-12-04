// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Keeps discs of a format a client hasn't said it opens out of every answer to that client. The site deploys apart
 * from the NAS, so a NAS that lists HD DVDs and Video CDs is asked by sites that would misread one as a Blu-ray.
 */
import { announcesEveryFormat, unannouncedFormat } from '@seikou/nas/disc-formats';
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
 * `handlers` as one handler whose JSON answers leave out every disc of a format the request's client hasn't said it
 * opens (`unannouncedFormat`: an HD DVD, a Video CD, a Super Video CD). The first handler to answer answers, as in a
 * list of handlers.
 */
export function hideUnannounced(library: Discs, handlers: readonly Handler[]): Handler {
  return async (req, url) => {
    for (const handler of handlers) {
      const response = await handler(req, url);
      if (!response) continue;
      if (announcesEveryFormat(url) || typeof response.body !== 'string') return response;
      if (!/^application\/json/.test(response.headers?.['Content-Type'] ?? '')) return response;
      let any = false;
      const hidden = (id: unknown): boolean => {
        const is = typeof id === 'string' && id !== '' && unannouncedFormat(library.disc(id)?.format, url);
        any ||= is;
        return is;
      };
      const filtered = without(JSON.parse(response.body), hidden);
      return any ? { ...response, body: JSON.stringify(filtered) } : response;
    }
    return null;
  };
}
