// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layer2Units, muxSystemStream, pictureUnits, type MuxedTrack, type MuxUnit } from '../tests/helpers/mpeg1-muxer';
import { buildVcd } from '../tests/helpers/vcd-builders';
import { fixtureDir, writeFixture } from './fixture-dir';

const outRoot = process.argv[2];
if (!outRoot) {
  console.error('usage: tsx scripts/make-vcd-disc.ts <fixtures root>  (fixtures/synthetic: writes disc-vcd and disc-svcd)');
  process.exit(1);
}

// Two disc images of made-up content, laid out as packages/vcd/FORMAT.md describes:
//  - disc-vcd, a Video CD 1.1 without playback control: track 2 of 4 s, track 3 of 6 s with entry points near 2 s
//    and 4 s and a second audio stream (0xC1);
//  - disc-svcd, a Super Video CD: one track of 3 s, MPEG-2 480x480 interlaced.
// The picture is ffmpeg's testsrc2 (a moving pattern with a frame counter) at 29.97 fps.

const RATE = '30000/1001';
const FRAME = 3003; // 90 kHz ticks per frame
const TRACK1_SECTORS = 160;

const ffmpeg = (args: string[]): Uint8Array => new Uint8Array(execFileSync('ffmpeg', ['-v', 'error', ...args, '-'], { maxBuffer: 1 << 28 }));

/** MPEG-1 video as a Video CD holds it: 352x240, at `kbit` (1150 on the measured discs) within the format's 40 KiB buffer. */
function vcdVideo(frames: number, kbit = 1150): MuxUnit[] {
  const es = ffmpeg([
    '-f', 'lavfi', '-i', `testsrc2=size=352x240:rate=${RATE}`, '-frames:v', String(frames), '-c:v', 'mpeg1video', '-pix_fmt', 'yuv420p',
    '-b:v', `${kbit}k`, '-minrate', `${kbit}k`, '-maxrate', `${kbit}k`, '-bufsize', '327680', '-g', '15', '-bf', '2', '-f', 'mpeg1video',
  ]);
  const units = pictureUnits(es, FRAME);
  if (units.length !== frames) throw new Error(`expected ${frames} pictures, got ${units.length}`);
  return units;
}

/** MPEG-2 video as a Super Video CD holds it: 480x480, interlaced top field first (two moments woven into each frame). */
function svcdVideo(frames: number): MuxUnit[] {
  const es = ffmpeg([
    '-f', 'lavfi', '-i', `testsrc2=size=480x480:rate=60000/1001`, '-vf', 'interlace=scan=tff:lowpass=off,setfield=tff', '-frames:v', String(frames),
    '-flags', '+ilme+ildct', '-c:v', 'mpeg2video', '-pix_fmt', 'yuv420p', '-aspect', '4:3',
    '-b:v', '1000k', '-maxrate', '2000k', '-bufsize', '917504', '-g', '15', '-bf', '2', '-f', 'mpeg2video',
  ]);
  const units = pictureUnits(es, FRAME);
  if (units.length !== frames) throw new Error(`expected ${frames} pictures, got ${units.length}`);
  return units;
}

/** Layer II sound as both formats hold it: 44.1 kHz stereo at 224 kbit/s, a tone with a short higher beep each second. */
function sound(hz: number, seconds: number): MuxUnit[] {
  return layer2Units(ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${hz}:beep_factor=4:sample_rate=44100:duration=${seconds}`, '-ac', '2', '-c:a', 'mp2', '-b:a', '224k', '-f', 'mp2']));
}

/** The key pack nearest `sector`. */
function keyNear(track: MuxedTrack, sector: number): number {
  return track.keys.reduce((best, k) => (Math.abs(k - sector) < Math.abs(best - sector) ? k : best));
}

/** What ffprobe makes of a track's packs. */
function probe(packs: readonly Uint8Array[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'seikou-vcd-'));
  try {
    const file = join(dir, 'track.mpg');
    writeFileSync(file, Buffer.concat(packs));
    return execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height,sample_rate', '-of', 'csv=p=0', file]).toString().trim().split('\n').join(' | ');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const second = muxSystemStream([{ id: 0xe0, units: vcdVideo(114) }, { id: 0xc0, units: sound(1000, 3.8) }], { sectors: 300 });
const third = muxSystemStream([{ id: 0xe0, units: vcdVideo(174, 900) }, { id: 0xc0, units: sound(1000, 5.8) }, { id: 0xc1, units: sound(440, 5.8) }], { sectors: 450 });
const entries = [keyNear(third, 150), keyNear(third, 300)];
const svcdTrack = muxSystemStream([{ id: 0xe0, units: svcdVideo(90) }, { id: 0xc0, units: sound(660, 3) }], { mpeg2: true, scrStep: 600, fill: false, muxRate: 6972 });

const vcd = buildVcd({ name: 'Starfall Wanderer', tracks: [{ packs: second.packs }, { packs: third.packs, entries }], track1Sectors: TRACK1_SECTORS, tailSectors: 0 });
const svcd = buildVcd({ name: 'Lantern Road', kind: 'svcd', tracks: [{ packs: svcdTrack.packs }], track1Sectors: TRACK1_SECTORS, tailSectors: 0 });

const seconds = (sector: number): string => (sector / 75).toFixed(3);
vcd.files.set('README.md', new TextEncoder().encode(`# disc-vcd

A synthetic Video CD 1.1 image without playback control (made-up content), built by \`scripts/make-vcd-disc.ts\` with ffmpeg
and the system stream muxer in \`tests/helpers/mpeg1-muxer.ts\`. Rebuild it with
\`npx tsx scripts/make-vcd-disc.ts fixtures/synthetic\` (part of \`npm run fixture:synthetic\`), which rewrites this folder and
\`disc-svcd\`, this file included.

- Track 1 (${TRACK1_SECTORS} sectors): the file system, with \`VCD/INFO.VCD\` (volume 1 of 1), \`VCD/ENTRIES.VCD\` and
  \`MPEGAV/AVSEQ01.DAT\`, \`AVSEQ02.DAT\`.
- Track 2, 4 s (300 packs): MPEG-1 352x240 at 29.97 fps (\`testsrc2\`, 120 pictures, B pictures), Layer II 44.1 kHz stereo
  at 224 kbit/s in stream 0xC0 (1 kHz, a 4 kHz beep at each second).
- Track 3, 6 s (450 packs): the same picture at 900 kbit/s (two audio streams leave no room for 1150), 174 pictures; audio 0xC0 as track 2's and a second stream 0xC1 at
  440 Hz. Entry points at its start and at packs ${entries.join(' and ')} (${entries.map(seconds).join(' s and ')} s), each the pack in which a picture
  with a sequence header starts.

Modelled on the discs measured for \`packages/vcd/FORMAT.md\`: the cue sheet, one file per track with 150 sectors of
pregap in every track after the first, 30 empty sectors before a track's first pack, the tables at sectors 150 and 151,
one pack per sector with the clock at 36,000 and 1/75 s per sector, the mux rate, the stream ids. Our own: track 1 is
${TRACK1_SECTORS} sectors with no CD-i application, no empty sectors follow a track's last pack, the raw sectors carry no error
correction bytes, and a second audio stream has not been seen on a real disc.
`));
svcd.files.set('README.md', new TextEncoder().encode(`# disc-svcd

A synthetic Super Video CD image (made-up content), built by \`scripts/make-vcd-disc.ts\`; see \`disc-vcd/README.md\` for
how to rebuild it.

- Track 1 (${TRACK1_SECTORS} sectors): the file system, with \`SVCD/INFO.SVD\` and \`MPEG2/AVSEQ01.MPG\`.
- Track 2, 3 s (${svcdTrack.packs.length} packs): MPEG-2 480x480 at 29.97 fps, interlaced, top field first (\`testsrc2\` at 59.94 fields a
  second woven into 90 frames, so anything that moves combs until it is deinterlaced), Layer II 44.1 kHz stereo at
  224 kbit/s in stream 0xC0 (660 Hz). MPEG-2 packs, no filler packs: the pack clock runs at 150 sectors a second and
  jumps where nothing was due, so the track is not constant rate.

No Super Video CD has been measured (\`packages/vcd/FORMAT.md\`): this image holds only what the reader shares with a
Video CD, and no entry table, search index, track table or subtitle stream.
`));

writeFixture(fixtureDir(join(outRoot, 'disc-vcd')), vcd.files);
writeFixture(fixtureDir(join(outRoot, 'disc-svcd')), svcd.files);
console.log(`disc-vcd track 2: ${probe(second.packs)}`);
console.log(`disc-vcd track 3: ${probe(third.packs)}; entries at packs ${entries.join(', ')}`);
console.log(`disc-svcd track 2: ${probe(svcdTrack.packs)}; ${svcdTrack.packs.length} packs`);
