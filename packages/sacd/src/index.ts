// SPDX-License-Identifier: LGPL-3.0-or-later
// @seikou/sacd: the Super Audio CD image format read without a player. Everything else is internal, reached
// through ./*.

// Whether a file is an image.
export { isSacdImage, type SacdRead } from './image';
// An image opened, and its album as playlists.
export { openSacd, sacdPlaylists, type SacdDisc, type SacdPlaylistSummary } from './model';
// The areas and tracks an opened image holds, and the master table's places.
export type { SacdArea, SacdTrack } from './area';
export type { AreaRef, SacdMaster } from './master';
// The errors the package throws.
export { SacdParseError, type SacdErrorCode } from './error';
