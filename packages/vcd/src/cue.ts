// SPDX-License-Identifier: LGPL-3.0-or-later
// The cue sheet of a CD image. Original code, written from the measured discs (FORMAT.md) and the format's common usage.
import { VcdParseError } from './error';

/** One track of a cue sheet. */
export interface CueTrack {
  /** The track number as written, 1 to 99. */
  readonly number: number;
  /** The file the track is in: the name as written, without the folders before it. */
  readonly file: string;
  /**
   * The track's mode as written, in upper case: `MODE2/2352` on every Video CD measured; `MODE2/2336`, `MODE1/2352`,
   * `MODE1/2048` and `AUDIO` are read too.
   */
  readonly mode: string;
  /** Where the track's pregap starts in its file, in sectors from the file's start (`INDEX 00`); null without one. */
  readonly index0: number | null;
  /** Where the track proper starts in its file, in sectors from the file's start (`INDEX 01`). */
  readonly index1: number;
  /** Sectors of pregap that are on the disc but not in the file (`PREGAP`); 0 without one. */
  readonly pregap: number;
}

/** A cue sheet: the tracks of a disc image in order. */
export interface CueSheet {
  readonly tracks: readonly CueTrack[];
}

/** A cue sheet is a few hundred bytes; one this large is another kind of file. */
const MAX_BYTES = 1024 * 1024;

function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // another encoding (a music cue's titles): every byte a character, which keeps the keywords and ASCII names
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return text;
  }
}

/** `MM:SS:FF` as sectors (75 frames a second); the minutes may pass 99. */
function time(text: string | undefined): number {
  const m = /^(\d+):(\d\d):(\d\d)$/.exec(text ?? '');
  if (!m || Number(m[2]) > 59 || Number(m[3]) > 74) throw new VcdParseError(`The cue sheet has a time that is not MM:SS:FF: "${(text ?? '').slice(0, 20)}".`);
  return (Number(m[1]) * 60 + Number(m[2])) * 75 + Number(m[3]);
}

/**
 * Parses a cue sheet's bytes: UTF-8, UTF-16 by its byte order mark, or any other encoding (only the keywords and the
 * file names matter). `FILE`, `TRACK`, `INDEX 00`, `INDEX 01` and `PREGAP` are read; every other line (`CATALOG`,
 * `TITLE`, `REM`, later indexes) is passed over. A file name keeps only its base name, so a cue sheet written with
 * the path of the machine that made it still finds the files beside it. Throws `VcdParseError` for bytes that are no
 * cue sheet.
 * @example ../examples/parse-cue.ts#parse
 */
export function parseCue(bytes: Uint8Array): CueSheet {
  if (bytes.length > MAX_BYTES) throw new VcdParseError('The file is too large to be a cue sheet.');
  const tracks: CueTrack[] = [];
  let file: string | null = null;
  let open: { number: number; file: string; mode: string; index0: number | null; index1: number | null; pregap: number } | null = null;
  const close = (): void => {
    if (!open) return;
    if (open.index1 === null) throw new VcdParseError(`Track ${open.number} of the cue sheet has no INDEX 01.`);
    tracks.push({ ...open, index1: open.index1 });
    open = null;
  };
  for (const raw of decode(bytes).split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const keyword = /^(\S+)\s*(.*)$/.exec(line);
    if (!keyword) continue;
    const rest = keyword[2];
    switch (keyword[1].toUpperCase()) {
      case 'FILE': {
        close();
        // a quoted name, or everything before the last word (the file's type)
        const quoted = /^"([^"]*)"/.exec(rest);
        const name = quoted ? quoted[1] : rest.replace(/\s+\S+$/, '');
        file = name.split(/[\\/]/).pop() ?? '';
        if (file === '') throw new VcdParseError('The cue sheet has a FILE line with no name.');
        break;
      }
      case 'TRACK': {
        close();
        const m = /^(\d+)\s+(\S+)/.exec(rest);
        if (!m) throw new VcdParseError('The cue sheet has a TRACK line with no number or mode.');
        if (file === null) throw new VcdParseError('The cue sheet has a track before any FILE line.');
        open = { number: Number(m[1]), file, mode: m[2].toUpperCase(), index0: null, index1: null, pregap: 0 };
        break;
      }
      case 'INDEX': {
        const m = /^(\d+)\s+(\S+)/.exec(rest);
        if (!m || !open) break;
        if (Number(m[1]) === 0) open.index0 = time(m[2]);
        else if (Number(m[1]) === 1) open.index1 = time(m[2]);
        break;
      }
      case 'PREGAP':
        if (open) open.pregap = time(rest.split(/\s+/)[0]);
        break;
      default:
        break;
    }
  }
  close();
  if (tracks.length === 0) throw new VcdParseError('The file is not a cue sheet: it lists no track.');
  return { tracks };
}
