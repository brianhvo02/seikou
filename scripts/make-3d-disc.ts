// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { CodingType } from '@seikou/bdmv/stream-types';
import { asm, buildMovieObjects, imm } from '../tests/helpers/hdmv-builders';
import { CLIP_START_PTS, buildSyntheticDisc } from '../tests/helpers/synthetic-disc';
import { writeFixture } from './fixture-dir';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-3d-disc.ts <outDir>  (fixtures/synthetic/disc-3d)');
  process.exit(1);
}

// A 3D Blu-ray as a disc lays one out: playlist 00000 (4 s, 320x176 at 24 fps) plays clip 00001, the base view
// (H.264 on PID 0x1011, with LPCM audio), and names clip 00002 as its dependent view (MVC on PID 0x1012, coding
// type 0x20) through the two 3D extension tables: STN_table_SS and a sub-path of type 8. The streams are
// fixtures/synthetic/mvc-es (scripts/make-mvc-es.sh): the left view is a test pattern, the right view the same
// shifted 8 pixels right with a white square at (40, 40, 16, 16) that only the right view has. A key picture every
// second in both clips. Playlist 00001 plays the base clip alone, with no 3D tables.

const ES = 'fixtures/synthetic/mvc-es';
const reference = JSON.parse(readFileSync(`${ES}/reference.json`, 'utf8')) as { pictures: number; keyEvery: number };

/** The access units of an Annex B stream, each starting at a NAL unit of type `delimiter`. */
function accessUnits(bytes: Uint8Array, delimiter: number): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1 && (bytes[i + 4]! & 31) === delimiter) starts.push(i);
  }
  return starts.map((at, k) => bytes.subarray(at, starts[k + 1] ?? bytes.length));
}

const base = accessUnits(new Uint8Array(readFileSync(`${ES}/base.264`)), 9);
const dependent = accessUnits(new Uint8Array(readFileSync(`${ES}/dependent.264`)), 24);
if (base.length !== reference.pictures || dependent.length !== reference.pictures) throw new Error(`expected ${reference.pictures} access units a view, got ${base.length} and ${dependent.length}`);
const keyIndices = Array.from({ length: reference.pictures / reference.keyEvery }, (_, i) => i * reference.keyEvery);

const INTERACTIVE = 1;
const files = buildSyntheticDisc({
  clips: [
    { clipId: '00001', videoAus: base, keyIndices, startPts: CLIP_START_PTS, audio: CodingType.LPCM },
    { clipId: '00002', videoAus: dependent, keyIndices, startPts: CLIP_START_PTS, videoPid: 0x1012, videoCodingType: CodingType.MVC },
  ],
  playlists: [
    { id: '00000', clipIds: ['00001'], dependentClipIds: ['00002'] },
    { id: '00001', clipIds: ['00001'] },
  ],
  movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [asm.playPl(imm(1))] }]),
  index: {
    // a 3D disc says so in AppInfoBDMV, and asks for 3D output first, as the disc measured does
    appInfo: { contentExistFlag: true, initialOutputModePreference: 1 },
    firstPlay: { kind: 'hdmv', movieObjectId: 0, playbackType: INTERACTIVE },
    topMenu: { kind: 'hdmv', movieObjectId: 0, playbackType: INTERACTIVE },
    titles: [
      { kind: 'hdmv', movieObjectId: 0, playbackType: INTERACTIVE },
      { kind: 'hdmv', movieObjectId: 1, playbackType: INTERACTIVE },
    ],
  },
});

writeFixture(outDir, files);
console.log(`wrote ${files.size} files to ${outDir}`);
