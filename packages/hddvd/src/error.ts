// SPDX-License-Identifier: LGPL-3.0-or-later
// The error every parser of this package throws. Original code.

/**
 * An HD DVD file that cannot be read. A playlist: not XML, not a `Playlist`, no title, a time that is not
 * `HH:MM:SS:FF`, or a time base other than the one measured (`60fps`). A time map: a wrong identifier, or entries
 * that run past the end of the file.
 * @example ../examples/parse-playlist.ts#error
 */
export class HdDvdParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HdDvdParseError';
  }
}
