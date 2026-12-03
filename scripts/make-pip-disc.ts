// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { CodingType } from '@seikou/bdmv/stream-types';
import { asm, buildMovieObjects, imm } from '../tests/helpers/hdmv-builders';
import { CLIP_START_PTS, buildSyntheticDisc } from '../tests/helpers/synthetic-disc';
import { framed } from './audio-units';
import { writeFixture } from './fixture-dir';
import { encodeTestVideo } from './x264';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-pip-disc.ts <outDir>  (fixtures/synthetic/disc-pip)');
  process.exit(1);
}

// An HDMV disc with picture-in-picture. Its one clip (8 s, 640x360 H.264 at 24 fps, LPCM audio) carries a secondary
// video on PID 0x1B00: 160x90, in colour where the main video has none, with its left half at luma 0. Playlist 00000
// opens a window for it from 2 s to 6 s at (440, 240), unscaled, with a luma key of 8, so the left half of the window
// shows the main video through it. First Play and title 1 play the playlist with the window off (PSR14 as a player
// starts); title 2 turns it on first (SET_SEC_STREAM: secondary video stream 1, display on). The clip also carries a
// secondary audio stream on PID 0x1A00 (Dolby Digital Plus stereo, an 880 Hz tone where the LPCM is 440 Hz; nothing
// free encodes DTS Express), off in both titles.

const SECONDS = 8;
const frames = SECONDS * 24;
const main = encodeTestVideo(frames, '640x360', ['-vf', 'hue=s=0']);
const secondary = encodeTestVideo(frames, '160x90', ['-vf', "drawbox=x=0:y=0:w=80:h=90:color=black:t=fill,lutyuv=y='if(lt(val,24),0,val)'", '-qp', '14']);

const tone = new Uint8Array(execFileSync('ffmpeg', [
  '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=880:sample_rate=48000:duration=${SECONDS}`,
  '-af', 'volume=0.5,pan=stereo|FL=c0|FR=c0', '-c:a', 'eac3', '-b:a', '96k', '-bitexact', '-f', 'eac3', '-',
], { maxBuffer: 1 << 26 }));

const INTERACTIVE = 1;
const files = buildSyntheticDisc({
  clips: [{
    clipId: '00001',
    videoAus: main,
    keyIndices: Array.from({ length: SECONDS }, (_, i) => i * 24),
    startPts: CLIP_START_PTS,
    audio: CodingType.LPCM,
    secondaryVideo: [{ pid: 0x1b00, videoAus: secondary }],
    secondaryAudio: [{ pid: 0x1a00, codingType: CodingType.EAC3_SECONDARY, lang: 'eng', units: framed(tone, 'ac3') }],
  }],
  playlists: [{ id: '00000', clipIds: ['00001'], pip: { 0: { x: 440, y: 240, lumaKey: 8, fromSeconds: 2, seconds: 4 } } }],
  movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [asm.setSecStream(imm(0xc0000001), imm(0)), asm.playPl(imm(0))] }]),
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
