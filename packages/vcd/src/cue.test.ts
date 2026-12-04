// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildCue } from '../../../tests/helpers/vcd-builders';
import { parseCue } from './cue';
import { VcdParseError } from './error';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('parseCue', () => {
  it('reads one file per track, with the pregap of later tracks in their files', () => {
    const cue = parseCue(encode(buildCue([{ file: 'Lantern Road (Track 1).bin', index1: 0 }, { file: 'Lantern Road (Track 2).bin', index0: 0, index1: 150 }])));
    expect(cue.tracks).toEqual([
      { number: 1, file: 'Lantern Road (Track 1).bin', mode: 'MODE2/2352', index0: null, index1: 0, pregap: 0 },
      { number: 2, file: 'Lantern Road (Track 2).bin', mode: 'MODE2/2352', index0: 0, index1: 150, pregap: 0 },
    ]);
  });

  it('reads one file for every track, and a PREGAP that is not in the file', () => {
    const cue = parseCue(encode(buildCue([{ file: 'disc.bin', index1: 0 }, { file: 'disc.bin', index0: 3300, index1: 3450 }, { file: 'disc.bin', pregap: 150, index1: 9000, mode: 'MODE2/2336' }])));
    expect(cue.tracks.map((t) => [t.number, t.file, t.mode, t.index0, t.index1, t.pregap])).toEqual([
      [1, 'disc.bin', 'MODE2/2352', null, 0, 0],
      [2, 'disc.bin', 'MODE2/2352', 3300, 3450, 0],
      [3, 'disc.bin', 'MODE2/2336', null, 9000, 150],
    ]);
  });

  it('passes over CATALOG and the indexes after 1, and takes CRLF lines', () => {
    const text = buildCue([{ file: 'a.bin', index1: 0 }, { file: 'b.bin', index0: 0, index1: 150, more: [48022, 97639] }], { newline: '\r\n', catalog: true });
    expect(parseCue(encode(text)).tracks.map((t) => [t.file, t.index1])).toEqual([['a.bin', 0], ['b.bin', 150]]);
  });

  it('keeps only the base name of a path, with either slash, and takes a name without quotes', () => {
    const text = 'FILE "C:\\Rips\\Starfall Wanderer\\disc one.bin" BINARY\n TRACK 01 MODE2/2352\n INDEX 01 00:00:00\nFILE /mnt/rips/two.bin BINARY\n TRACK 02 MODE2/2352\n INDEX 01 00:02:00\n';
    expect(parseCue(encode(text)).tracks.map((t) => t.file)).toEqual(['disc one.bin', 'two.bin']);
  });

  it('reads UTF-16 by its byte order mark, either way round, and UTF-8 with one', () => {
    const text = buildCue([{ file: 'ランタン.bin', index1: 0 }]);
    const le = new Uint8Array(2 + text.length * 2);
    const be = new Uint8Array(2 + text.length * 2);
    le.set([0xff, 0xfe]);
    be.set([0xfe, 0xff]);
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      le.set([c & 0xff, c >> 8], 2 + i * 2);
      be.set([c >> 8, c & 0xff], 2 + i * 2);
    }
    for (const bytes of [le, be, new Uint8Array([0xef, 0xbb, 0xbf, ...encode(text)])]) {
      expect(parseCue(bytes).tracks).toMatchObject([{ file: 'ランタン.bin', index1: 0 }]);
    }
  });

  it('parses a music cue with a title in another encoding without throwing', () => {
    // Shift-JIS bytes in TITLE and PERFORMER are no valid UTF-8; only the keywords matter
    const head = new Uint8Array([...encode('TITLE "'), 0x83, 0x89, 0x83, 0x93, 0x83, 0x5e, 0x83, 0x93, ...encode('"\nFILE "album.wav" WAVE\n  TRACK 01 AUDIO\n    TITLE "'), 0x93, 0xb9, ...encode('"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 00 03:10:20\n    INDEX 01 03:12:20\n')]);
    const cue = parseCue(head);
    expect(cue.tracks.map((t) => [t.mode, t.index1])).toEqual([['AUDIO', 0], ['AUDIO', 14420]]);
  });

  it('refuses what is no cue sheet', () => {
    expect(() => parseCue(encode('hello\n'))).toThrow(VcdParseError);
    expect(() => parseCue(new Uint8Array(0))).toThrow(VcdParseError);
    // a track before any file, a track with no index 1, a time that is no time
    expect(() => parseCue(encode('TRACK 01 MODE2/2352\nINDEX 01 00:00:00\n'))).toThrow(VcdParseError);
    expect(() => parseCue(encode('FILE "a.bin" BINARY\nTRACK 01 MODE2/2352\nINDEX 00 00:00:00\n'))).toThrow(VcdParseError);
    expect(() => parseCue(encode('FILE "a.bin" BINARY\nTRACK 01 MODE2/2352\nINDEX 01 00:99:00\n'))).toThrow(VcdParseError);
  });

  it('refuses a cue sheet too large to be one', () => {
    expect(() => parseCue(new Uint8Array(2 * 1024 * 1024))).toThrow(VcdParseError);
  });
});
