// SPDX-License-Identifier: LGPL-3.0-or-later
import { CodingType } from '@seikou/bdmv/stream-types';
import { asm, buildMovieObjects, imm } from '../tests/helpers/hdmv-builders';
import { CLIP_START_PTS, buildSyntheticDisc, type SyntheticClipSpec } from '../tests/helpers/synthetic-disc';
import { writeFixture } from './fixture-dir';
import { encodeTestVideo } from './x264';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-angle-disc.ts <outDir>  (fixtures/synthetic/disc-angle)');
  process.exit(1);
}

// An HDMV disc with a multi-angle part. Playlist 00000 (title 1, and First Play) has three play items:
//   0  clip 00001, 2 s, one angle
//   1  clips 00002 (angle 1) and 00003 (angle 2), 6 s, a seamless angle change with an angle change point every second
//   2  clip 00004, 2 s, one angle
// Angle 2 is angle 1's picture without its colour, so a capture tells them apart; every clip is 640x360 H.264 at 24 fps with
// the same LPCM audio. Playlist 00001 is the same with the angle change not seamless (is_seamless_angle clear).

const HEAD = 2;
const ANGLES = 6;
const frames = (seconds: number): number => seconds * 24;
const keys = (seconds: number): number[] => Array.from({ length: seconds }, (_, i) => i * 24);

const plain = encodeTestVideo(frames(HEAD + ANGLES + HEAD));
const grey = encodeTestVideo(frames(HEAD + ANGLES + HEAD), '640x360', ['-vf', 'hue=s=0']);

const clip = (clipId: string, source: Uint8Array[], fromSeconds: number, seconds: number, angleChangePoints = false): SyntheticClipSpec => ({
  clipId,
  videoAus: source.slice(frames(fromSeconds), frames(fromSeconds + seconds)),
  keyIndices: keys(seconds),
  angleChangePoints,
  startPts: CLIP_START_PTS,
  audio: CodingType.LPCM,
});

const INTERACTIVE = 1;
const files = buildSyntheticDisc({
  clips: [
    clip('00001', plain, 0, HEAD),
    clip('00002', plain, HEAD, ANGLES, true),
    clip('00003', grey, HEAD, ANGLES, true),
    clip('00004', plain, HEAD + ANGLES, HEAD),
  ],
  playlists: [
    { id: '00000', clipIds: ['00001', '00002', '00004'], angles: { 1: { clipIds: ['00003'], seamless: true } } },
    { id: '00001', clipIds: ['00001', '00002', '00004'], angles: { 1: { clipIds: ['00003'], seamless: false } } },
  ],
  movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [asm.playPl(imm(1))] }]),
  index: {
    firstPlay: { kind: 'hdmv', movieObjectId: 0, playbackType: INTERACTIVE },
    topMenu: { kind: 'hdmv', movieObjectId: 0, playbackType: INTERACTIVE },
    titles: [
      { kind: 'hdmv', movieObjectId: 0, playbackType: 0 },
      { kind: 'hdmv', movieObjectId: 1, playbackType: 0 },
    ],
  },
});

writeFixture(outDir, files);
console.log(`wrote ${files.size} files to ${outDir}`);
