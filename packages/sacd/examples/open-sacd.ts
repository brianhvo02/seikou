// SPDX-License-Identifier: LGPL-3.0-or-later
// Open a Super Audio CD image and list its album as a playlist.
import { openSacd, sacdPlaylists } from '@seikou/sacd';

/** A tiny image written byte by byte: the master table, a stereo area table with one track, and eight sound sectors. */
function tinyImage(): Uint8Array {
  const sector = 2048;
  const bytes = new Uint8Array(560 * sector);
  const text = new TextEncoder();
  const u32 = (at: number, v: number): void => new DataView(bytes.buffer).setUint32(at, v);
  const u16 = (at: number, v: number): void => new DataView(bytes.buffer).setUint16(at, v);

  // the master table at sector 510: where the stereo area's table is (544) and how long it is (8 sectors)
  bytes.set(text.encode('SACDMTOC'), 510 * sector);
  u32(510 * sector + 64, 544);
  u16(510 * sector + 84, 8);
  bytes[510 * sector + 138] = 1; // the text's character set
  // the master text at sector 511: the album title, at offset 64
  bytes.set(text.encode('SACDText'), 511 * sector);
  u16(511 * sector + 16, 64);
  bytes.set(text.encode('Lantern Road'), 511 * sector + 64);

  // the stereo area table at sector 544
  const area = 544 * sector;
  bytes.set(text.encode('TWOCHTOC'), area);
  u16(area + 10, 8);
  bytes[area + 20] = 4; // 2.8224 MHz
  bytes[area + 21] = 2; // plain DSD
  bytes[area + 32] = 2; // channels
  bytes.set([0, 12, 0], area + 64); // the area plays 12 seconds
  bytes[area + 69] = 1; // one track
  u32(area + 72, 552);
  u32(area + 76, 559);
  bytes[area + 90] = 1;
  bytes.set(text.encode('SACDTRL1'), area + sector);
  u32(area + sector + 8, 700);
  bytes.set(text.encode('SACDTRL2'), area + 2 * sector);
  bytes.set([0, 2, 0], area + 2 * sector + 8); // the track starts at 00:02:00
  bytes.set([0, 10, 0], area + 2 * sector + 1028); // and lasts 10 seconds
  return bytes;
}

export default async function example(): Promise<void> {
  const bytes = tinyImage();
  const source = {
    exists: (path: string) => path === 'album.iso',
    size: () => bytes.length,
    list: () => ['album.iso'],
    read: async (_path: string, offset: number, length: number) => bytes.subarray(offset, offset + length),
  };

  // #region open
  const disc = await openSacd(source, 'album.iso');
  console.log(disc.albumTitle, disc.areas.length, disc.aligned); // Lantern Road 1 false
  // #endregion open

  // #region playlists
  const { summaries } = sacdPlaylists(disc);
  for (const s of summaries) console.log(s.id, s.name, s.durationUs / 1e6, s.chapterNames, s.audioNames);
  // #endregion playlists
}
