// SPDX-License-Identifier: LGPL-3.0-or-later
// Writes encoder/fixtures/disc-lpcm24: one 4 s H.264 clip (640x360, 24 fps, a key frame every second) with 24-bit
// stereo 48 kHz LPCM on PID 0x1100 (a 440 Hz tone with a low-level 24-bit ramp under it, so the low byte of every
// sample is in use), one playlist 00000 with chapters every 2 s. Built with the repo's synthetic disc builder, so
// it has no PAT or PMT yet: run encoder/scripts/patch-fixture-pmt.ts on it after.
// Run: npx tsx encoder/scripts/make-lpcm24-disc.ts && npx tsx encoder/scripts/patch-fixture-pmt.ts encoder/fixtures/disc-lpcm24
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodingType } from '@seikou/bdmv/stream-types';
import { AUDIO_FRAMES_PER_PES, AUDIO_PID, CLIP_START_PTS, buildSyntheticDisc, type SyntheticAudioStream } from '../../tests/helpers/synthetic-disc';
import { encodeTestVideo } from '../../scripts/x264';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/disc-lpcm24');
const SECONDS = 4;
const PES_TICKS = 450;

/** One Blu-ray LPCM payload: the 4-byte header (stereo, 48 kHz, 24-bit) and big-endian 24-bit samples, L then R. */
function lpcm24Payload(frames: number, startFrame: number): Uint8Array {
  const out = new Uint8Array(4 + frames * 6);
  const size = frames * 6;
  out[0] = size >> 8;
  out[1] = size & 0xff;
  out[2] = 0x31; // stereo, 48 kHz
  out[3] = 0xc0; // 24-bit
  for (let i = 0; i < frames; i++) {
    const n = startFrame + i;
    const tone = Math.round(Math.sin((2 * Math.PI * 440 * n) / 48_000) * 2_097_152);
    for (let ch = 0; ch < 2; ch++) {
      const v = (tone + ((n * 7 + ch * 3) % 251)) & 0xffffff;
      const o = 4 + i * 6 + ch * 3;
      out[o] = v >> 16;
      out[o + 1] = (v >> 8) & 0xff;
      out[o + 2] = v & 0xff;
    }
  }
  return out;
}

function audio(count: number): SyntheticAudioStream {
  return {
    pid: AUDIO_PID,
    codingType: CodingType.LPCM,
    lang: 'jpn',
    format: 3,
    units: Array.from({ length: count }, (_, j) => ({ pts: CLIP_START_PTS + j * PES_TICKS, payload: lpcm24Payload(AUDIO_FRAMES_PER_PES, j * AUDIO_FRAMES_PER_PES) })),
  };
}

/** True when the clip's last two source packets are null packets, which the PMT patch needs. */
function endsInTwoNulls(m2ts: Uint8Array): boolean {
  const pid = (packet: number): number => ((m2ts[packet * 192 + 5]! & 0x1f) << 8) | m2ts[packet * 192 + 6]!;
  const n = m2ts.length / 192;
  return pid(n - 1) === 0x1fff && pid(n - 2) === 0x1fff;
}

const frames = SECONDS * 24;
const video = encodeTestVideo(frames);
const minimum = Math.ceil((SECONDS * 90_000) / PES_TICKS);
let files: Map<string, Uint8Array<ArrayBuffer>> | undefined;
// The muxer pads a clip to whole aligned units with null packets; add 5 ms audio units past the video's end until
// that padding leaves the two the patch needs (BestSource trims audio that runs past the video).
for (let extra = 0; extra < 32 && files === undefined; extra++) {
  const built = buildSyntheticDisc({
    clips: [{ clipId: '00001', videoAus: video, keyIndices: Array.from({ length: SECONDS }, (_, i) => i * 24), startPts: CLIP_START_PTS, audioStreams: [audio(minimum + extra)] }],
    playlists: [{ id: '00000', clipIds: ['00001'], chapterEverySeconds: 2 }],
  });
  if (endsInTwoNulls(built.get('BDMV/STREAM/00001.m2ts')!)) files = built;
}
if (files === undefined) throw new Error('no audio length left two null packets at the end of the clip');
rmSync(OUT, { recursive: true, force: true });
for (const [file, bytes] of files) {
  const target = path.join(OUT, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}
console.log(`wrote ${files.size} files to ${OUT}`);
