// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frameTimes } from '@seikou/sacd/sound';
import { DSD_SILENCE, modulate } from '../tests/helpers/dsd-modulator';
import {
  SACD_SECTOR,
  buildArea,
  buildImage,
  buildMaster,
  buildSoundSectors,
  buildText,
  dstPlainFrame,
  interleaveDsd,
  type AreaSpec,
} from '../tests/helpers/sacd-builders';
import { fixtureDir, writeFixture } from './fixture-dir';

// A synthetic Super Audio CD image of made-up content, laid out as packages/sacd/FORMAT.md describes:
//  - a stereo area of plain DSD (frame format 2) and a 5.1 area of DST frames (frame format 0) in DST's not-coded
//    form, with an access list;
//  - both areas the same 261 frames (1/75 s each): 16 frames of lead-in silence that belong to no track, track 1 of
//    90 frames, track 2 of 90 frames straight after it, 5 frames of pause, track 3 of 60 frames of silence.
// Usage: npx tsx scripts/make-sacd-disc.ts <fixtures root> [--check]. `--check` also wraps each area as a DSDIFF
// file in a temporary folder and has ffmpeg decode it, checking every frame decodes and the tones are where they
// should be; nothing it writes is kept.

const args = process.argv.slice(2);
const check = args.includes('--check');
const outRoot = args.find((a) => !a.startsWith('--'));
if (!outRoot) {
  console.error('usage: tsx scripts/make-sacd-disc.ts <fixtures root> [--check]  (fixtures/synthetic: writes disc-sacd)');
  process.exit(1);
}

const PCM_RATE = 44_100;
const FRAME_SAMPLES = PCM_RATE / 75; // 588
const CHANNEL_FRAME_BYTES = FRAME_SAMPLES * 8; // 4704: 64 DSD samples to a PCM sample, 8 to a byte
const TRACKS = [
  { start: 16, frames: 90, title: 'Lantern Road I' },
  { start: 106, frames: 90, title: 'Lantern Road II' },
  { start: 201, frames: 60, title: 'Lantern Road III' },
] as const;
const FRAMES = 261;
const FADE_SAMPLES = Math.round(0.005 * PCM_RATE);
const ALBUM = 'Starfall Wanderer';
const STEREO_TONES = [{ hz: 440, db: -12 }, { hz: 1760, db: -24 }];
const SURROUND_HZ = [220, 330, 440, 55, 660, 880]; // L, R, C, LFE, Ls, Rs
const SURROUND_DB = -12;

/** A sine from frame `from` for `frames` frames, faded in and out over 5 ms, laid into `pcm`. */
function addTone(pcm: Float64Array, from: number, frames: number, hz: number, db: number): void {
  const a = 10 ** (db / 20);
  const start = from * FRAME_SAMPLES;
  const length = frames * FRAME_SAMPLES;
  for (let n = 0; n < length; n++) {
    const fade = Math.min(1, n / FADE_SAMPLES, (length - 1 - n) / FADE_SAMPLES);
    pcm[start + n] += a * fade * Math.sin((2 * Math.PI * hz * n) / PCM_RATE);
  }
}

/** Whether frame `f` is digital silence: the lead-in, the pause, and track 3. */
const silent = (f: number): boolean => f < TRACKS[0].start || f >= TRACKS[1].start + TRACKS[1].frames;

/** One channel's DSD for the whole area: the modulated tones, with every silent frame replaced by the idle byte. */
function channel(pcm: Float64Array): Uint8Array {
  const dsd = modulate(pcm, 64);
  for (let f = 0; f < FRAMES; f++) if (silent(f)) dsd.fill(DSD_SILENCE, f * CHANNEL_FRAME_BYTES, (f + 1) * CHANNEL_FRAME_BYTES);
  return dsd;
}

const blank = (): Float64Array => new Float64Array(FRAMES * FRAME_SAMPLES);

const stereoPcm = blank();
addTone(stereoPcm, TRACKS[0].start, TRACKS[0].frames, STEREO_TONES[0].hz, STEREO_TONES[0].db);
addTone(stereoPcm, TRACKS[1].start, TRACKS[1].frames, STEREO_TONES[1].hz, STEREO_TONES[1].db);
const stereoDsd = channel(stereoPcm);
const stereoChannels = [stereoDsd, stereoDsd];
const surroundChannels = SURROUND_HZ.map((hz) => {
  const pcm = blank();
  // one tone through tracks 1 and 2, so its phase runs on across the boundary
  addTone(pcm, TRACKS[0].start, TRACKS[0].frames + TRACKS[1].frames, hz, SURROUND_DB);
  return channel(pcm);
});

const frameOf = (channels: readonly Uint8Array[], f: number): Uint8Array =>
  interleaveDsd(channels.map((c) => c.subarray(f * CHANNEL_FRAME_BYTES, (f + 1) * CHANNEL_FRAME_BYTES)));
const stereoFrames = Array.from({ length: FRAMES }, (_, f) => frameOf(stereoChannels, f));
const surroundFrames = Array.from({ length: FRAMES }, (_, f) => dstPlainFrame(frameOf(surroundChannels, f)));

const stereoSound = buildSoundSectors(stereoFrames, { dst: false, firstFrame: 0 });
const surroundSound = buildSoundSectors(surroundFrames, { dst: true, firstFrame: 0 });

/** For each frame, the index (from the area's first sound sector) of the sector holding its first byte. */
function frameSectors(sound: Uint8Array, dst: boolean): number[] {
  const out: number[] = [];
  for (let s = 0; s * SACD_SECTOR < sound.length; s++) {
    for (const t of frameTimes(sound.subarray(s * SACD_SECTOR, (s + 1) * SACD_SECTOR), dst)) out[t] = s;
  }
  if (out.length !== FRAMES || out.some((s) => s === undefined)) throw new Error('a frame start is missing from the sound sectors');
  return out;
}

function areaSpec(kind: AreaSpec['kind'], sound: Uint8Array, soundStart: number, dst: boolean): AreaSpec {
  const starts = frameSectors(sound, dst).map((s) => soundStart + s);
  return {
    kind,
    frameFormat: dst ? 0 : 2,
    channels: dst ? 6 : 2,
    frames: FRAMES,
    soundStart,
    soundEnd: soundStart + sound.length / SACD_SECTOR - 1,
    tracks: TRACKS.map((t) => ({ startFrame: t.start, frames: t.frames, startSector: starts[t.start], title: t.title })),
    ...(dst ? { accessList: Array.from({ length: Math.ceil(FRAMES / 60) }, (_, i) => starts[i * 60]) } : {}),
  };
}

const tableSectors = (spec: AreaSpec): number => buildArea(spec).length / SACD_SECTOR;

const STEREO_TABLE = 544;
const stereoLength = tableSectors(areaSpec('stereo', stereoSound, 0, false));
const stereoSpec = areaSpec('stereo', stereoSound, STEREO_TABLE + stereoLength, false);
const stereoCopy = stereoSpec.soundEnd + 1;
const surroundTable = stereoCopy + stereoLength;
const surroundLength = tableSectors(areaSpec('multichannel', surroundSound, 0, true));
const surroundSpec = areaSpec('multichannel', surroundSound, surroundTable + surroundLength, true);
const surroundCopy = surroundSpec.soundEnd + 1;
const imageSectors = surroundCopy + surroundLength;

const stereoTable = buildArea(stereoSpec);
const surroundTableBytes = buildArea(surroundSpec);
const master = buildMaster({
  stereo: { table: STEREO_TABLE, copy: stereoCopy, sectors: stereoLength },
  multichannel: { table: surroundTable, copy: surroundCopy, sectors: surroundLength },
});
const signatureSector = (signature: string): Uint8Array => Uint8Array.from({ length: SACD_SECTOR }, (_, i) => (i < 8 ? signature.charCodeAt(i) : 0));
const parts = new Map<number, Uint8Array>();
for (const base of [510, 520, 530]) {
  parts.set(base, master);
  parts.set(base + 1, buildText({ albumTitle: ALBUM, discTitle: ALBUM }));
  for (let s = base + 2; s <= base + 8; s++) parts.set(s, buildText({}));
  parts.set(base + 9, signatureSector('SACD_Man'));
}
parts.set(STEREO_TABLE, stereoTable);
parts.set(stereoSpec.soundStart, stereoSound);
parts.set(stereoCopy, stereoTable);
parts.set(surroundTable, surroundTableBytes);
parts.set(surroundSpec.soundStart, surroundSound);
parts.set(surroundCopy, surroundTableBytes);
const image = buildImage(imageSectors, parts);

const layout = [
  `- Sectors 510 to 519: the master table, the master text (511; 512 to 518 hold only their signature) and \`SACD_Man\`;`,
  `  520 to 529 and 530 to 539 repeat them. Every other sector before 544 is zero.`,
  `- Stereo area: table at ${STEREO_TABLE} (${stereoLength} sectors), sound ${stereoSpec.soundStart} to ${stereoSpec.soundEnd}, the table's copy at ${stereoCopy}.`,
  `  Track starts at sectors ${stereoSpec.tracks.map((t) => t.startSector).join(', ')}.`,
  `- 5.1 area: table at ${surroundTable} (${surroundLength} sectors, the access list \`SACD_ACC\` at +5 and the track texts' index at +7),`,
  `  sound ${surroundSpec.soundStart} to ${surroundSpec.soundEnd}, the table's copy at ${surroundCopy}. Track starts at sectors`,
  `  ${surroundSpec.tracks.map((t) => t.startSector).join(', ')}; access list (frames 0, 60, 120, 180, 240) ${surroundSpec.accessList!.join(', ')}.`,
  `- ${imageSectors} sectors in all (${imageSectors * SACD_SECTOR} bytes).`,
].join('\n');

const readme = `# disc-sacd

A synthetic Super Audio CD image of made-up content, built by \`scripts/make-sacd-disc.ts\` with the DSD modulator in
\`tests/helpers/dsd-modulator.ts\` and the builders in \`tests/helpers/sacd-builders.ts\`. Rebuild it with
\`npx tsx scripts/make-sacd-disc.ts fixtures/synthetic\` (part of \`npm run fixture:synthetic\`), which rewrites this folder,
this file included; add \`--check\` to have ffmpeg decode both areas as well.

Album \`${ALBUM}\` (master text offsets 16 and 32), character set code 1, no catalogue number. Two areas of the same
${FRAMES} frames (1/75 s each), so they line up:

| Frames | What | Stereo (plain DSD, frame format 2) | 5.1 (DST, frame format 0) |
|---|---|---|---|
| 0 to 15 | lead-in, no track | silence | silence |
| 16 to 105 | \`Lantern Road I\` | 440 Hz at -12 dB in both channels | a tone a channel at -12 dB: L 220, R 330, C 440, LFE 55, Ls 660, Rs 880 Hz |
| 106 to 195 | \`Lantern Road II\` | 1760 Hz at -24 dB | the same tones, their phase running on |
| 196 to 200 | pause, no track | silence | silence |
| 201 to 260 | \`Lantern Road III\` | silence | silence |

Tones start and stop with 5 ms fades (track 1 and 2 of the stereo area each fade on their own). Levels are against
full scale, a DSD stream of all ones. Silence is the byte 0x69 repeated (as many ones as zeros), the idle pattern
FFmpeg's DSD decoders start from; nothing measured on a disc says what a real disc's silence is.

The 5.1 area's frames are DST frames in DST's not-coded form: a zero byte, then the six channels' DSD bytes
interleaved (L, R, C, LFE, Ls, Rs), 28,225 bytes a frame, in sound packets that run across sectors. Its table holds
an access list of five entries (one every 60 frames). The stereo area's frames are plain DSD, 9,408 bytes, three to
every fourteen sectors, behind a padding packet in each sector.

\`--check\` found that ffmpeg (9.0.2) reads all ${FRAMES} not-coded DST frames without an error but decodes them wrongly:
its not-coded path copies the frame's bytes as they are, then converts them as if spread four bytes apart, as its
DST-coded path leaves them. The same DSD bytes wrapped as plain DSD decode to the tones above, so the frames are as
written; a player must not hand not-coded frames to that decoder as they are.

${layout}

Modelled on the images measured for \`packages/sacd/FORMAT.md\`. Our own: the lead-in is 16 frames (real discs have two
seconds), a DST area that is never DST-coded, the 5.1 area's tables of 10 sectors (A's are 40), no \`SACD_IGL\` codes,
the area tables' unread fields left zero, and nothing after the 5.1 area's table copy.
`;

writeFixture(fixtureDir(join(outRoot, 'disc-sacd')), new Map([
  ['disc-sacd.iso', image],
  ['README.md', new TextEncoder().encode(readme)],
]));
console.log(layout);

// ---- the ffmpeg check ----

function chunk(id: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length + (body.length & 1));
  out.set([...id].map((c) => c.charCodeAt(0)), 0);
  new DataView(out.buffer).setBigUint64(4, BigInt(body.length));
  out.set(body, 12);
  return out;
}

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const ascii = (s: string): Uint8Array => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const be = (bytes: number, v: number): Uint8Array => {
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) out[bytes - 1 - i] = (v / 256 ** i) & 0xff;
  return out;
};

/** A DSDIFF file: plain DSD (`frames` laid end to end in a `DSD ` chunk) or DST (one `DSTF` chunk a frame). */
function dsdiff(frames: readonly Uint8Array[], channelIds: readonly string[], dst: boolean): Uint8Array {
  const name = dst ? 'DST Encoded' : 'not compressed';
  const cmpr = concat([ascii(dst ? 'DST ' : 'DSD '), Uint8Array.of(name.length), ascii(name)]);
  const prop = chunk('PROP', concat([
    ascii('SND '),
    chunk('FS  ', be(4, PCM_RATE * 64)),
    chunk('CHNL', concat([be(2, channelIds.length), ...channelIds.map(ascii)])),
    chunk('CMPR', cmpr),
  ]));
  const body = dst
    ? chunk('DST ', concat([chunk('FRTE', concat([be(4, frames.length), be(2, 75)])), ...frames.map((f) => chunk('DSTF', f))]))
    : chunk('DSD ', concat(frames));
  const form = concat([ascii('DSD '), chunk('FVER', be(4, 0x01050000)), prop, body]);
  const out = new Uint8Array(12 + form.length);
  out.set(ascii('FRM8'), 0);
  new DataView(out.buffer).setBigUint64(4, BigInt(form.length));
  out.set(form, 12);
  return out;
}

/** The amplitude of `hz` in `x` (44.1 kHz), by correlation with a sine and a cosine over whole samples. */
function amplitudeAt(x: Float32Array, hz: number): number {
  let s = 0;
  let c = 0;
  for (let n = 0; n < x.length; n++) {
    const w = (2 * Math.PI * hz * n) / PCM_RATE;
    s += x[n] * Math.sin(w);
    c += x[n] * Math.cos(w);
  }
  return (2 * Math.hypot(s, c)) / x.length;
}

const rms = (x: Float32Array): number => Math.sqrt(x.reduce((n, v) => n + v * v, 0) / Math.max(1, x.length));
const db = (v: number): string => `${(20 * Math.log10(Math.max(v, 1e-12))).toFixed(2)} dB`;

/** Decodes `file` with ffmpeg to 44.1 kHz float, one array a channel. */
function decode(file: string, channels: number): Float32Array[] {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ar', String(PCM_RATE), '-'], { maxBuffer: 1 << 28 });
  const all = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  return Array.from({ length: channels }, (_, c) => Float32Array.from({ length: all.length / channels }, (_, i) => all[i * channels + c]));
}

/** The decoded frames ffprobe counts. */
function countFrames(file: string): string {
  return execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,channels,nb_read_frames', '-of', 'csv=p=0', file]).toString().trim();
}

/**
 * Measures each channel's tone in the middle of tracks 1 and 2 (0.1 s in from either end) against what was written,
 * and the level in the middle of track 3 and the pause; returns the lines to print and whether all were right.
 */
function measure(label: string, pcm: Float32Array[], tones: (channel: number, track: number) => { hz: number; db: number }): boolean {
  let ok = true;
  const slice = (x: Float32Array, from: number, frames: number): Float32Array =>
    x.subarray(from * FRAME_SAMPLES + 4_410, (from + frames) * FRAME_SAMPLES - 4_410);
  pcm.forEach((x, c) => {
    const parts: string[] = [];
    for (const track of [0, 1]) {
      const t = tones(c, track);
      const part = slice(x, TRACKS[track].start, TRACKS[track].frames);
      const got = amplitudeAt(part, t.hz);
      const want = 10 ** (t.db / 20);
      // the tone is the part's sound: its amplitude as written within 0.5 dB, and nearly all of its power
      const purity = (got * got) / 2 / rms(part) ** 2;
      const good = Math.abs(20 * Math.log10(got / want)) < 0.5 && purity > 0.99;
      ok &&= good;
      parts.push(`track ${track + 1} ${t.hz} Hz ${db(got)} (want ${t.db} dB, ${(purity * 100).toFixed(2)}% of the power)${good ? '' : ' WRONG'}`);
    }
    const quiet = rms(slice(x, TRACKS[2].start, TRACKS[2].frames));
    const good = quiet < 10 ** (-80 / 20);
    ok &&= good;
    parts.push(`track 3 ${db(quiet)} rms${good ? '' : ' WRONG'}`);
    console.log(`${label} channel ${c}: ${parts.join('; ')}`);
  });
  return ok;
}

function runCheck(): void {
  const dir = mkdtempSync(join(tmpdir(), 'seikou-sacd-'));
  try {
    const surroundIds = ['MLFT', 'MRGT', 'C   ', 'LFE ', 'LS  ', 'RS  '];
    const files = {
      stereo: join(dir, 'stereo.dff'),
      dst: join(dir, 'surround-dst.dff'),
      surround: join(dir, 'surround-dsd.dff'),
    };
    writeFileSync(files.stereo, dsdiff(stereoFrames, ['SLFT', 'SRGT'], false));
    writeFileSync(files.dst, dsdiff(surroundFrames, surroundIds, true));
    writeFileSync(files.surround, dsdiff(surroundFrames.map((f) => f.subarray(1)), surroundIds, false));
    let ok = true;
    console.log(`stereo (DSD): ${countFrames(files.stereo)}`);
    ok &&= measure('stereo', decode(files.stereo, 2), (_c, t) => STEREO_TONES[t]);
    const dstFrames = countFrames(files.dst);
    console.log(`5.1 (DST, ${FRAMES} DSTF chunks): ${dstFrames}`);
    ok &&= dstFrames.endsWith(`,${FRAMES}`);
    const dstOk = measure('5.1 via ffmpeg\'s DST decoder', decode(files.dst, 6), (c) => ({ hz: SURROUND_HZ[c], db: SURROUND_DB }));
    console.log(`5.1 via ffmpeg's DST decoder: tones ${dstOk ? 'right' : 'WRONG'}`);
    ok &&= measure('5.1 (the DST frames\' DSD bytes as plain DSD)', decode(files.surround, 6), (c) => ({ hz: SURROUND_HZ[c], db: SURROUND_DB }));
    console.log(ok ? 'check passed' : 'check FAILED');
    if (!ok) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (check) runCheck();
