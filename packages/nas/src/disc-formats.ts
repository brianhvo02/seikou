// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * How a client tells the NAS which disc formats it can open beyond Blu-ray and DVD. A NAS lists a disc of a newer
 * format only to a client that names it, so a site on an older build is never handed a disc it would misread.
 */

/**
 * A disc format a client has to announce before the NAS lists it.
 * @internal
 */
export type AnnouncedFormat = 'hddvd';

/** The query parameter that carries the formats, comma-separated. */
const PARAM = 'formats';
/** What this build of the client can open. */
const CLIENT_FORMATS: readonly AnnouncedFormat[] = ['hddvd'];

/**
 * An API path with the formats this client opens added to its query.
 * @internal
 */
export function withFormats(path: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${PARAM}=${CLIENT_FORMATS.join(',')}`;
}

/**
 * Whether the request at `url` comes from a client that opens `format`.
 * @internal
 */
export function announcesFormat(url: URL, format: AnnouncedFormat): boolean {
  return (url.searchParams.get(PARAM) ?? '').split(',').includes(format);
}
