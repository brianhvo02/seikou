// SPDX-License-Identifier: LGPL-3.0-or-later
// The errors this package throws. Original code.

/**
 * A file of a Video CD image that cannot be read: a cue sheet that is none (no `FILE`, a track with no `INDEX 01`,
 * a time that is not `MM:SS:FF`), a file system that is not ISO 9660, an info or entry table with the wrong
 * identifier, or a read of an audio track as data.
 * @example ../examples/parse-cue.ts#error
 */
export class VcdParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VcdParseError';
  }
}

/**
 * A file a cue sheet names is not beside it. `file` is the name as the cue sheet wrote it, without its folders.
 * @example ../examples/parse-cue.ts#missing
 */
export class VcdMissingFileError extends Error {
  constructor(readonly file: string) {
    super(`The cue sheet names "${file}", which is not beside it.`);
    this.name = 'VcdMissingFileError';
  }
}
