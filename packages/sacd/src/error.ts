// SPDX-License-Identifier: LGPL-3.0-or-later
// The errors this package throws. Original code.

/**
 * What kind of trouble a `SacdParseError` reports: `cut-short` when the image ends before something it declares,
 * `unreadable` for anything else that does not parse (a table without its signature, values that cannot be, sound
 * sectors that do not parse, as an image that was never decrypted reads).
 * @example ../examples/is-sacd-image.ts#error
 */
export type SacdErrorCode = 'cut-short' | 'unreadable';

/**
 * A Super Audio CD image that cannot be read: a table without its signature, a read past the end of the image, or
 * sound sectors that do not parse (as an image that was never decrypted reads). `code` says which kind; the message
 * is for logs, not for people.
 * @example ../examples/is-sacd-image.ts#error
 */
export class SacdParseError extends Error {
  /** What kind of trouble it is. */
  readonly code: SacdErrorCode;

  constructor(message: string, code: SacdErrorCode = 'unreadable') {
    super(message);
    this.name = 'SacdParseError';
    this.code = code;
  }
}
