// SPDX-License-Identifier: LGPL-3.0-or-later
// @seikou/vcd: the Video CD and Super Video CD formats read without a player. Everything else is internal, reached
// through ./*.

// The cue sheet of a disc image.
export { parseCue, type CueSheet, type CueTrack } from './cue';
// The errors the package throws.
export { VcdParseError, VcdMissingFileError } from './error';
