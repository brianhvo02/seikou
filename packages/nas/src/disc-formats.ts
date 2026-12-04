// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * How a client tells the NAS which disc formats it can open beyond Blu-ray and DVD. A NAS lists a disc of a newer
 * format only to a client that names it, so a site on an older build is never handed a disc it would misread.
 */

/**
 * A disc format a client has to announce before the NAS lists it.
 * @internal
 */
export type AnnouncedFormat = 'hddvd' | 'vcd' | 'svcd' | 'sacd';

/** The query parameter that carries the formats, comma-separated. */
const PARAM = 'formats';
/** What this build of the client can open. */
const CLIENT_FORMATS: readonly AnnouncedFormat[] = ['hddvd', 'vcd', 'svcd', 'sacd'];
const ANNOUNCED: ReadonlySet<string> = new Set<AnnouncedFormat>(['hddvd', 'vcd', 'svcd', 'sacd']);

/**
 * Named beside the formats by a client that plays an episode from its part of a play-all (`EpisodeRef.startS`): a
 * NAS gives such episode lists only to a client that names it, since an older site would start every one of a
 * disc's episodes at the disc's first.
 */
const EPISODE_PARTS = 'parts';

/**
 * Whether the request at `url` comes from a client that plays an episode from its part of a play-all.
 * @internal
 */
export function announcesEpisodeParts(url: URL): boolean {
  return (url.searchParams.get(PARAM) ?? '').split(',').includes(EPISODE_PARTS);
}

/**
 * An API path with the formats this client opens (and that it plays episodes inside a play-all) added to its query.
 * @internal
 */
export function withFormats(path: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${PARAM}=${[...CLIENT_FORMATS, EPISODE_PARTS].join(',')}`;
}

/**
 * Whether the request at `url` comes from a client that opens `format`.
 * @internal
 */
export function announcesFormat(url: URL, format: AnnouncedFormat): boolean {
  return (url.searchParams.get(PARAM) ?? '').split(',').includes(format);
}

/**
 * Whether a disc of `format` is kept from the request at `url`: the format is one a client has to announce (an HD
 * DVD, a Video CD, a Super Video CD, a Super Audio CD) and this one has not. A Blu-ray or a DVD (or no format) is kept from nobody.
 * @internal
 */
export function unannouncedFormat(format: string | undefined, url: URL): boolean {
  return format !== undefined && ANNOUNCED.has(format) && !announcesFormat(url, format as AnnouncedFormat);
}

/**
 * Whether the request at `url` comes from a client that opens every format a client has to announce: nothing is
 * kept from it.
 * @internal
 */
export function announcesEveryFormat(url: URL): boolean {
  const named = (url.searchParams.get(PARAM) ?? '').split(',');
  return [...ANNOUNCED].every((format) => named.includes(format));
}
