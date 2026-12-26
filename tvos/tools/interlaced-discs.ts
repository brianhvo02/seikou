// SPDX-License-Identifier: LGPL-3.0-or-later
// Interlaced discs that play by themselves, for the stand-in (standin.ts). `fixtures/synthetic/disc-interlaced` has no
// program, which the app cannot open: it lists no playlists, and its playlists last four seconds. Each disc made here
// has one of its clips a few times over, and a program that plays that.
import { copyFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { buildIndex, buildMpls } from '../../tests/helpers/bdmv-builders';
import { asm, buildMovieObjects, imm } from '../../tests/helpers/hdmv-builders';
import { AUDIO_PID, VIDEO_PID } from '../../tests/helpers/synthetic-disc';

const FIXTURES = fileURLToPath(new URL('../../fixtures/synthetic', import.meta.url));
/** Forty seconds: long enough to skip ten twice and play on. */
const TIMES = 10;
/** The library leaves out what was written moments ago. */
const WRITTEN = new Date('2024-01-01T00:00:00Z');
/** The discs' folders in the library, and the playlist of the fixture each repeats: live video, and film in 3:2. */
const DISCS = { 'Willow Gate Dawn Vol.1': '00000', 'Willow Gate Dawn Vol.2': '00002' };

/** Makes the discs in `folder`; gives their folders in the library with where they are, as `STANDIN_DISCS` takes them. */
export function interlacedDiscs(folder: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(DISCS).map(([name, playlist]) => {
      const disc = join(folder, name);
      make(disc, playlist);
      return [`Anime/Willow Gate Dawn/${name}`, relative(FIXTURES, disc)];
    }),
  );
}

function make(disc: string, playlist: string): void {
  const from = join(FIXTURES, 'disc-interlaced/BDMV');
  const { clipId, inTime, outTime } = parseMpls(readFileSync(join(from, `PLAYLIST/${playlist}.mpls`))).playItems[0]!;
  const item = {
    clipId, inTime, outTime,
    video: [{ pid: VIDEO_PID, codingType: CodingType.AVC, format: 4, rate: 4 }],
    audio: [{ pid: AUDIO_PID, codingType: CodingType.LPCM }],
  };
  const program = { kind: 'hdmv', movieObjectId: 0, playbackType: 1 } as const;
  const written: Record<string, Uint8Array> = {
    'index.bdmv': buildIndex({ firstPlay: program, topMenu: program, titles: [{ ...program, playbackType: 0 }] }),
    'MovieObject.bdmv': buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }]),
    'PLAYLIST/00000.mpls': buildMpls({
      playItems: Array.from({ length: TIMES }, (_, i) => ({ ...item, connectionCondition: i === 0 ? 1 : 5 })),
      marks: Array.from({ length: TIMES }, (_, i) => ({ playItemRef: i, time: inTime })),
    }),
  };
  const copied = [`STREAM/${clipId}.m2ts`, `CLIPINF/${clipId}.clpi`];
  const bdmv = join(disc, 'BDMV');
  const folders = ['PLAYLIST', 'STREAM', 'CLIPINF'];
  for (const name of folders) mkdirSync(join(bdmv, name), { recursive: true });
  for (const [name, bytes] of Object.entries(written)) writeFileSync(join(bdmv, name), bytes);
  for (const name of copied) copyFileSync(join(from, name), join(bdmv, name));
  for (const name of [...Object.keys(written), ...copied, ...folders, '']) utimesSync(join(bdmv, name), WRITTEN, WRITTEN);
  utimesSync(disc, WRITTEN, WRITTEN);
}
