// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync, spawn } from 'node:child_process';
import { CodingType } from '@seikou/bdmv/stream-types';
import { clearSegments, subtitleSegments } from '../tests/helpers/pg-builders';
import { CLIP_START_PTS, buildSyntheticDisc, type SyntheticAudioStream, type SyntheticPgStream } from '../tests/helpers/synthetic-disc';
import { framed } from './audio-units';
import { writeFixture } from './fixture-dir';
import { splitAccessUnits } from './x264';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-remux-pair-discs.ts <dir>  (fixtures/synthetic: writes disc-pair-jp, disc-pair-us and disc-pair-us-cut)');
  process.exit(1);
}

// Three discs of the same two made-up episodes ("Lantern Road", 300 s each), for the remux's second disc: a Japanese
// disc, the US disc of the same footage, and a US disc with a piece cut out. Each is one clip of H.264 1080p 23.976
// (block scenes of 0.5 to 3 s, seeded, drawn at 480x270 and scaled up; an IDR at every scene change, at every chapter
// start and at least every 2 s), AC-3 2.0 audio at 32 kbit/s (a tone per stream; one
// transport packet per frame, and the size budget leaves no room for LPCM), and PG, with a PAT and a PMT. The footage of an episode is the same on every disc; only what is added or removed differs.
//
// disc-pair-jp, playlist 00000 (600 s): chapters 1 and 2 are episode 1 (at 0 s and 30 s), 3 and 4 episode 2 (at 300 s
//   and 330 s); chapters 1 and 3 are each episode's 30 s "opening". Audio 0x1100 AC-3 jpn (main), 0x1101 AC-3 jpn
//   (commentary); PG 0x1200 jpn, one display set every 4 s.
// disc-pair-us, playlist 00000 (602.5 s, both episodes) and 00001 (episode 2 alone, the same clip, from 303 s): the same
//   footage at about a third of the bitrate, with
//   - a 72-frame (3 s) logo card before episode 1, so episode 1's picture is 72 frames later than the JP disc's;
//   - episode 2 missing the JP episode's first 12 frames (0.5 s): US frame 0 of episode 2 is JP frame 12;
//   - text (a caption plate) drawn over each opening, the first 30 s of each episode.
//   Chapters at 0, 33, 303 and 333 s (playlist 00001: 303 and 333 s). Audio 0x1100 AC-3 eng, 0x1101 AC-3 jpn; PG 0x1200
//   eng "full" (one display set, then a clear, every 4 s) and 0x1201 eng "signs" (3 display sets in each episode).
// disc-pair-us-cut, playlist 00000: as disc-pair-us's, with 96 frames (4 s) removed from episode 2 at US frame 3600
//   (150 s into the episode, so the picture after the cut is 96 frames earlier than on disc-pair-us).

const W = 480;
const H = 270;
const FPS = 24;
const EPISODE_FRAMES = 300 * FPS;
const OPENING_FRAMES = 30 * FPS;
const LOGO_FRAMES = 72;
const US_EP2_SKIP = 12;
const CUT_AT = 150 * FPS;
const CUT_FRAMES = 96;
const AUDIO_KBPS = '32k';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PLANE = W * H;
const FRAME_BYTES = PLANE * 3 / 2;

function fillRect(buf: Uint8Array, x: number, y: number, w: number, h: number, yy: number, u: number, v: number): void {
  for (let j = y; j < Math.min(H, y + h); j++) buf.fill(yy, j * W + x, j * W + Math.min(W, x + w));
  for (let j = y >> 1; j < Math.min(H, y + h) >> 1; j++) {
    buf.fill(u, PLANE + j * (W / 2) + (x >> 1), PLANE + j * (W / 2) + (Math.min(W, x + w) >> 1));
    buf.fill(v, PLANE + PLANE / 4 + j * (W / 2) + (x >> 1), PLANE + PLANE / 4 + j * (W / 2) + (Math.min(W, x + w) >> 1));
  }
}

/** An episode's scenes: each a still of random blocks on a random ground, 12 to 72 frames long, one per frame in `sceneOf`. */
function episodeScenes(seed: number): { frames: Uint8Array[]; sceneOf: Uint16Array; starts: Set<number> } {
  const r = rng(seed);
  const frames: Uint8Array[] = [];
  const sceneOf = new Uint16Array(EPISODE_FRAMES);
  const starts = new Set<number>();
  for (let at = 0; at < EPISODE_FRAMES; ) {
    const buf = new Uint8Array(FRAME_BYTES);
    const rint = (lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo));
    fillRect(buf, 0, 0, W, H, rint(30, 220), rint(40, 216), rint(40, 216));
    for (let n = 0; n < 9; n++) fillRect(buf, rint(0, W - 40) & ~1, rint(0, H - 30) & ~1, rint(20, 200) & ~1, rint(14, 120) & ~1, rint(16, 236), rint(16, 240), rint(16, 240));
    starts.add(at);
    const len = Math.min(rint(12, 73), EPISODE_FRAMES - at);
    for (let i = 0; i < len; i++) sceneOf[at + i] = frames.length;
    frames.push(buf);
    at += len;
  }
  return { frames, sceneOf, starts };
}

const scenes = [episodeScenes(1001), episodeScenes(1002)];

function logoCard(): Uint8Array {
  const buf = new Uint8Array(FRAME_BYTES);
  fillRect(buf, 0, 0, W, H, 40, 160, 190);
  for (let n = 0; n < 6; n++) fillRect(buf, 40 + n * 30, 30 + n * 20, W - 80 - n * 60, H - 60 - n * 40, n % 2 ? 220 : 90, n % 2 ? 128 : 90, n % 2 ? 128 : 220);
  return buf;
}

/** The caption plate drawn over an opening: a light bar with dark glyph-like blocks. */
function withCaption(src: Uint8Array): Uint8Array {
  const buf = src.slice();
  fillRect(buf, 100, 222, 280, 34, 235, 128, 128);
  for (let n = 0; n < 14; n++) fillRect(buf, 108 + n * 19, 228 + (n % 3) * 4, 12, 16 - (n % 3) * 4, 20, 128, 128);
  return buf;
}

interface Pic { ep: 0 | 1 | -1; src: number; caption: boolean }

/** The pictures of a disc in order: -1 is the logo card. */
function pictures(disc: 'jp' | 'us' | 'cut'): Pic[] {
  const out: Pic[] = [];
  if (disc === 'jp') {
    for (const ep of [0, 1] as const) for (let i = 0; i < EPISODE_FRAMES; i++) out.push({ ep, src: i, caption: false });
    return out;
  }
  for (let i = 0; i < LOGO_FRAMES; i++) out.push({ ep: -1, src: 0, caption: false });
  for (let i = 0; i < EPISODE_FRAMES; i++) out.push({ ep: 0, src: i, caption: i < OPENING_FRAMES });
  for (let i = 0; i < EPISODE_FRAMES - US_EP2_SKIP; i++) {
    if (disc === 'cut' && i >= CUT_AT && i < CUT_AT + CUT_FRAMES) continue;
    out.push({ ep: 1, src: i + US_EP2_SKIP, caption: i < OPENING_FRAMES });
  }
  return out;
}

function frameOf(pic: Pic, logo: Uint8Array): Uint8Array {
  if (pic.ep < 0) return logo;
  const base = scenes[pic.ep]!.frames[scenes[pic.ep]!.sceneOf[pic.src]!]!;
  return pic.caption ? withCaption(base) : base;
}

/** Frames where an IDR is wanted: scene changes, chapter starts and the start of every play-item-in point. */
function keyFrames(pics: Pic[], chapterFrames: number[]): number[] {
  const keys = new Set<number>(chapterFrames);
  pics.forEach((p, i) => {
    if (i === 0 || p.ep !== pics[i - 1]!.ep || p.src !== pics[i - 1]!.src + 1 || (p.ep >= 0 && scenes[p.ep]!.starts.has(p.src))) keys.add(i);
  });
  return [...keys].sort((a, b) => a - b);
}

async function encode(pics: Pic[], chapterFrames: number[], crf: number): Promise<{ aus: Uint8Array[]; keyIndices: number[] }> {
  const keys = keyFrames(pics, chapterFrames);
  const logo = logoCard();
  const ff = spawn('ffmpeg', [
    '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-r', '24000/1001', '-i', '-',
    '-vf', 'scale=1920:1080:flags=neighbor',
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-crf', String(crf),
    '-x264-params', 'keyint=48:min-keyint=1:scenecut=0:bframes=0:aud=1:repeat-headers=1:forced-idr=1',
    '-force_key_frames', keys.map((k) => ((k * 1001) / 24000 - 0.00001).toFixed(6)).join(','), '-f', 'h264', '-',
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks: Buffer[] = [];
  ff.stdout.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  for (const pic of pics) {
    if (!ff.stdin.write(frameOf(pic, logo))) await new Promise<void>((resolve) => ff.stdin.once('drain', resolve));
  }
  ff.stdin.end();
  await done;
  const aus = splitAccessUnits(new Uint8Array(Buffer.concat(chunks)));
  if (aus.length !== pics.length) throw new Error(`expected ${pics.length} access units, got ${aus.length}`);
  const keyIndices = aus.flatMap((au, i) => (hasIdr(au) ? [i] : []));
  for (const k of chapterFrames) if (!keyIndices.includes(k)) throw new Error(`no IDR at chapter frame ${k}`);
  return { aus, keyIndices };
}

function hasIdr(au: Uint8Array): boolean {
  for (let i = 0; i + 4 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1 && (au[i + 3]! & 0x1f) === 5) return true;
  return false;
}

function ac3(pid: number, hz: number, seconds: number, lang: string): SyntheticAudioStream {
  const bytes = new Uint8Array(execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`,
    '-ac', '2', '-c:a', 'ac3', '-b:a', AUDIO_KBPS, '-f', 'ac3', '-',
  ], { maxBuffer: 1 << 28 }));
  return { pid, codingType: CodingType.AC3, lang, format: 3, units: framed(bytes, 'ac3') };
}

const at = (seconds: number, segments: Uint8Array[]) => segments.map((payload) => ({ pts: CLIP_START_PTS + Math.round(seconds * 90_000), payload }));

/** A subtitle from `from` to `to` seconds: a display set, then a clear set. Sizes and places vary with `n`. */
function line(from: number, to: number, n: number) {
  return [
    ...at(from, subtitleSegments({ objectId: n % 8, x: 400 + (n % 7) * 40, y: 880 + (n % 3) * 20, w: 96 + (n % 5) * 16, h: 32 + (n % 4) * 8, compositionNumber: n * 2 })),
    ...at(to, clearSegments(n * 2 + 1)),
  ];
}

function fullPg(pid: number, lang: string, seconds: number): SyntheticPgStream {
  const units = [];
  for (let n = 0, t = 1; t + 2 < seconds; n++, t += 4) units.push(...line(t, t + 2, n));
  return { pid, lang, units };
}

/** Three signs in each episode, at 40, 120 and 220 s into it (start offsets in seconds on the disc). */
function signsPg(pid: number, lang: string, episodeStarts: number[]): SyntheticPgStream {
  const units = [];
  let n = 0;
  for (const base of episodeStarts) for (const t of [40, 120, 220]) units.push(...line(base + t, base + t + 3, n++));
  return { pid, lang, units };
}

const START = CLIP_START_PTS;
const chapterMarks = (secs: number[]) => secs.map((s) => ({ playItemRef: 0, time: START / 2 + s * 45_000 }));

async function build(name: string, disc: 'jp' | 'us' | 'cut'): Promise<void> {
  const jp = disc === 'jp';
  const pics = pictures(disc);
  const seconds = pics.length / FPS;
  // Chapter starts in seconds on the disc.
  const chapters = jp ? [0, 30, 300, 330] : [0, 33, 303, 333];
  const chapterFrames = chapters.map((s) => s * FPS);
  const { aus, keyIndices } = await encode(pics, chapterFrames, jp ? 29 : 35);
  const audioStreams = jp
    ? [ac3(0x1100, 440, seconds, 'jpn'), ac3(0x1101, 330, seconds, 'jpn')]
    : [ac3(0x1100, 523, seconds, 'eng'), ac3(0x1101, 440, seconds, 'jpn')];
  const pgStreams = jp
    ? [fullPg(0x1200, 'jpn', seconds)]
    : [fullPg(0x1200, 'eng', seconds), signsPg(0x1201, 'eng', [3, 303])];
  const playlists = jp
    ? [{ id: '00000', clipIds: ['00001'], marks: chapterMarks(chapters) }]
    : [
        { id: '00000', clipIds: ['00001'], marks: chapterMarks(chapters) },
        ...(disc === 'us' ? [{ id: '00001', clipIds: ['00001'], marks: chapterMarks(chapters.slice(2)), inSeconds: { 0: 303 } }] : []),
      ];
  const files = buildSyntheticDisc({
    clips: [{ clipId: '00001', videoAus: aus, keyIndices, startPts: CLIP_START_PTS, audioStreams, pgStreams }],
    playlists,
    psi: true,
  });
  writeFixture(`${outDir}/${name}`, files);
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0);
  console.log(`${name}: ${files.size} files, ${(bytes / 1e6).toFixed(2)} MB, ${pics.length} frames (${seconds.toFixed(3)} s), ${keyIndices.length} IDRs`);
}

await build('disc-pair-jp', 'jp');
await build('disc-pair-us', 'us');
await build('disc-pair-us-cut', 'cut');
