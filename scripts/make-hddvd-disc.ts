// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLIP_START_PTS } from '../tests/helpers/synthetic-disc';
import { buildTimeMap, encodeSubpicture } from '../tests/helpers/hddvd-builders';
import { muxEvo, type EvoClipSpec, type EvoStreamUnit, type EvoVideoUnit, type MuxedEvo } from '../tests/helpers/ps-muxer';
import { encodeAudio, framed } from './audio-units';
import { fixtureDir, writeFixture } from './fixture-dir';
import { splitPictures } from './mpeg2-video';
import { encodeTestVideo } from './x264';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-hddvd-disc.ts <outDir>  (fixtures/synthetic/disc-hddvd)');
  process.exit(1);
}

// An HD DVD with advanced content and no menus (all made-up content), written as packages/hddvd/FORMAT.md describes:
//  - title 1, "Starfall Wanderer": two AVC clips of 4 s joined seamlessly (the second's time stamps carry on from the
//    first's), AC-3 stereo as audio 1 and AC-3 5.1 as audio 2, one subtitle stream with a caption at 1-3 s and one
//    at 5-7 s, chapters at 0, 2.5 and 6 s;
//  - title 2, "Lantern Road": one MPEG-2 clip of 3 s with AC-3 stereo.
// The picture is 640x360 at 29.97 fps, a key picture every 15 frames, so a unit is 30 fields.

const SIZE = '640x360';
const RATE = '30000/1001';
const GOP = 15;
const FRAME = 3003; // 90 kHz ticks per frame
const START_PTS = 45_045;
const CLIP_FRAMES = 120;
const SHORT_FRAMES = 90;

/** Frames in display order (no B pictures) as video units from `startPts`. */
function videoUnits(frames: readonly Uint8Array[], startPts: number): EvoVideoUnit[] {
  return frames.map((data, i) => ({ data, pts: startPts + i * FRAME, dts: startPts + i * FRAME, key: i % GOP === 0 }));
}

/** AC-3 frames of a tone lasting `frames` video frames, timed from `startPts`. */
function ac3(layout: 'stereo' | '5.1', frames: number, startPts: number): EvoStreamUnit[] {
  const bytes = encodeAudio(['-c:a', 'ac3', '-b:a', layout === 'stereo' ? '96k' : '192k', '-f', 'ac3'], layout, (frames * 1001) / 30000);
  return framed(bytes, 'ac3').map((unit) => ({ pts: unit.pts - CLIP_START_PTS + startPts, payload: unit.payload }));
}

/** A caption standing in for text: a white box with a black edge, `width` pixels wide, shown for two seconds. */
function caption(width: number): Uint8Array {
  const height = 24;
  const pixels = new Uint8Array(width * height).fill(1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x < 2 || y < 2 || x >= width - 2 || y >= height - 2) pixels[y * width + x] = 2;
    }
  }
  const palette = new Uint8Array(768).fill(128);
  palette.set([16, 128, 128], 0);
  palette.set([235, 128, 128], 3);
  palette.set([16, 128, 128], 6);
  const alpha = new Uint8Array(256);
  alpha[1] = 255;
  alpha[2] = 255;
  // Two seconds in the unit's own date units of 1024/90000 s.
  return encodeSubpicture({ x: (640 - width) >> 1, y: 300, width, height, pixels, palette, alpha, start: 0, stop: Math.round((2 * 90000) / 1024) });
}

/** The units of `all` whose time is in [from, to). */
const within = (all: readonly EvoStreamUnit[], from: number, to: number): EvoStreamUnit[] => all.filter((unit) => unit.pts >= from && unit.pts < to);

// Title 1: one encode of 8 s cut in two at a key picture, so the picture's clock runs on over the join.
const feature = encodeTestVideo(CLIP_FRAMES * 2, SIZE, ['-x264-params', `keyint=${GOP}:min-keyint=${GOP}`, '-b:v', '350k'], RATE);
const joinPts = START_PTS + CLIP_FRAMES * FRAME;
const endPts = joinPts + CLIP_FRAMES * FRAME;
const stereo = ac3('stereo', CLIP_FRAMES * 2, START_PTS);
const surround = ac3('5.1', CLIP_FRAMES * 2, START_PTS);
const captions: EvoStreamUnit[] = [
  { pts: START_PTS + 90_000, payload: caption(200) },
  { pts: START_PTS + 5 * 90_000, payload: caption(120) },
];
const featureClip = (frames: readonly Uint8Array[], from: number, to: number): EvoClipSpec => ({
  video: { streamId: 0xe2, fieldsPerFrame: 2, units: videoUnits(frames, from) },
  audio: [
    { subId: 0xc0, frames: within(stereo, from, to) },
    { subId: 0xc1, frames: within(surround, from, to) },
  ],
  subtitles: [{ subId: 0x20, units: within(captions, from, to) }],
});

// Title 2: MPEG-2 with no B pictures and a sequence header at each key picture.
const short = splitPictures(new Uint8Array(execFileSync('ffmpeg', [
  '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${SIZE}:rate=${RATE}`, '-frames:v', String(SHORT_FRAMES),
  '-c:v', 'mpeg2video', '-pix_fmt', 'yuv420p', '-g', String(GOP), '-bf', '0', '-b:v', '500k', '-f', 'mpeg2video', '-',
], { maxBuffer: 1 << 30 })));
if (short.length !== SHORT_FRAMES) throw new Error(`expected ${SHORT_FRAMES} pictures, got ${short.length}`);

const clips: Record<string, MuxedEvo> = {
  FEATURE_1: muxEvo(featureClip(feature.slice(0, CLIP_FRAMES), START_PTS, joinPts)),
  FEATURE_2: muxEvo(featureClip(feature.slice(CLIP_FRAMES), joinPts, endPts)),
  EXTRA: muxEvo({
    video: { streamId: 0xe0, fieldsPerFrame: 2, units: videoUnits(short, START_PTS) },
    audio: [{ subId: 0xc0, frames: ac3('stereo', SHORT_FRAMES, START_PTS) }],
    subtitles: [],
  }),
};

/** A title time: fields at 60 to the "second". */
function time(fields: number): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(Math.floor(fields / 216_000))}:${two(Math.floor(fields / 3600) % 60)}:${two(Math.floor(fields / 60) % 60)}:${two(fields % 60)}`;
}
const half = CLIP_FRAMES * 2;
const src = (name: string): string => `file:///dvddisc/HVDVD_TS/${name}.MAP`;
const playlist = `<?xml version="1.0" encoding="UTF-8"?>
<Playlist majorVersion="1" minorVersion="0" xmlns="http://www.dvdforum.org/2005/HDDVDVideo/Playlist">
  <Configuration>
    <StreamingBuffer size="0"/>
    <Aperture size="${SIZE}"/>
    <MainVideoDefaultColor color="107F7F"/>
  </Configuration>
  <MediaAttributeList>
    <VideoAttributeItem index="1" codec="AVC"/>
    <VideoAttributeItem index="2" codec="MPEG-2"/>
    <AudioAttributeItem index="1" codec="DD+"/>
    <SubpictureAttributeItem index="1" codec="8bitRLC"/>
  </MediaAttributeList>
  <TitleSet timeBase="60fps" tickBase="24fps" defaultLanguage="en">
    <Title titleNumber="1" titleDuration="${time(half * 2)}" id="Feature" displayName="Starfall Wanderer" onEnd="Extra">
      <PrimaryAudioVideoClip titleTimeBegin="${time(0)}" titleTimeEnd="${time(half)}" src="${src('FEATURE_1')}" dataSource="Disc">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="Stereo"/>
        <Audio track="2" streamNumber="2" mediaAttr="1" description="Surround"/>
        <Subtitle track="1" streamNumber="1" mediaAttr="1" description="Captions"/>
      </PrimaryAudioVideoClip>
      <PrimaryAudioVideoClip titleTimeBegin="${time(half)}" titleTimeEnd="${time(half * 2)}" src="${src('FEATURE_2')}" dataSource="Disc" seamless="true">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="Stereo"/>
        <Audio track="2" streamNumber="2" mediaAttr="1" description="Surround"/>
        <Subtitle track="1" streamNumber="1" mediaAttr="1" description="Captions"/>
      </PrimaryAudioVideoClip>
      <ChapterList>
        <Chapter displayName="Departure" titleTimeBegin="${time(0)}"/>
        <Chapter displayName="The Long Dark" titleTimeBegin="${time(150)}"/>
        <Chapter displayName="Landfall" titleTimeBegin="${time(360)}"/>
      </ChapterList>
      <TrackNavigationList>
        <AudioTrack track="1" langcode="en:01" selectable="true"/>
        <AudioTrack track="2" langcode="ja:01" selectable="true"/>
        <SubtitleTrack track="1" langcode="en:01" selectable="true"/>
      </TrackNavigationList>
    </Title>
    <Title titleNumber="2" titleDuration="${time(SHORT_FRAMES * 2)}" id="Extra" displayName="Lantern Road" onEnd="Feature">
      <PrimaryAudioVideoClip titleTimeBegin="${time(0)}" titleTimeEnd="${time(SHORT_FRAMES * 2)}" src="${src('EXTRA')}" dataSource="Disc">
        <Video track="1" mediaAttr="2"/>
        <Audio track="1" streamNumber="1" mediaAttr="1"/>
      </PrimaryAudioVideoClip>
      <TrackNavigationList>
        <AudioTrack track="1" langcode="en:01" selectable="true"/>
      </TrackNavigationList>
    </Title>
  </TitleSet>
</Playlist>
`;

const files = new Map<string, Uint8Array>([['ADV_OBJ/VPLST000.XPL', new TextEncoder().encode(playlist)]]);
Object.entries(clips).forEach(([name, clip], i) => {
  files.set(`HVDVD_TS/${name}.EVO`, clip.evo);
  files.set(`HVDVD_TS/${name}.MAP`, buildTimeMap(clip.units, 'HVA00001.VTI', i + 1));
});
writeFixture(outDir, files);
writeFileSync(join(fixtureDir(outDir), 'README.md'), `# disc-hddvd

A synthetic HD DVD with advanced content and no menus (made-up content), built by \`scripts/make-hddvd-disc.ts\` with ffmpeg and
the program stream muxer in \`tests/helpers/ps-muxer.ts\`. Rebuild it with
\`npx tsx scripts/make-hddvd-disc.ts fixtures/synthetic/disc-hddvd\` (part of \`npm run fixture:synthetic\`), which rewrites the
whole folder, this file included.

The picture is ffmpeg's \`testsrc2\` at 640x360 and 29.97 fps, a key picture every 15 frames, no B pictures. Every clip's first
time stamp is ${START_PTS} (90 kHz).

## Titles (\`ADV_OBJ/VPLST000.XPL\`)

- Title 1, "Starfall Wanderer", 8.008 s (\`${time(half * 2)}\`): \`FEATURE_1\` then \`FEATURE_2\`, 120 frames each, the second
  \`seamless\` (its time stamps carry on from the first's, and the picture's clock and the tones run on). AVC in stream 0xE2 with
  access unit delimiters. Audio 1 (\`en\`, "Stereo") is AC-3 stereo in sub-stream 0xC0, audio 2 (\`ja\`, "Surround") AC-3 5.1 in
  0xC1. Subtitle 1 (\`en\`, "Captions", sub-stream 0x20) has two captions, white boxes with a black edge at y 300 to 323: 200
  pixels wide from 1 s to 3 s, 120 wide from 5 s to 7 s. Chapters "Departure" at 0 s, "The Long Dark" at 2.5025 s and
  "Landfall" at 6.006 s.
- Title 2, "Lantern Road", 3.003 s: \`EXTRA\`, 90 frames of MPEG-2 in stream 0xE0 with AC-3 stereo in 0xC0.

## What follows real discs and what is our own

Modelled on the discs measured for \`packages/hddvd/FORMAT.md\`: the playlist's elements and attributes, the time base, the
time map (header fields at 0x00, 0x72, 0x180 to 0x187, and the entries), the 2048-byte packs, the navigation pack's three
packets with their sizes and the fields FORMAT.md lists, the stream ids and sub-stream ids, the audio and subtitle payload
headers, and the subtitle unit's layout.

Our own minimum: everything else. The time map's bytes 0x0C to 0x47 and every navigation pack byte FORMAT.md doesn't list
are zero; a unit holds its pictures, then its audio, then its subtitles, not interleaved by time; the pack clock is not
paced to a multiplex rate; there is no \`.VTI\`, no \`ADV_OBJ\` application and no 0xBF/0x80 packets; the aperture is the
picture's size, not 1920x1080; the audio is Dolby Digital under the playlist's \`DD+\` name.
`);

const packs = Object.entries(clips).map(([name, clip]) => `${name} ${clip.evo.length / 2048} packs in ${clip.units.length} units`);
console.log(`wrote ${outDir}: ${packs.join(', ')}`);
try {
  for (const name of Object.keys(clips)) {
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type', '-of', 'csv=p=0', join(fixtureDir(outDir), 'HVDVD_TS', `${name}.EVO`)]);
    console.log(`ffprobe ${name}: ${streams.toString().trim().replaceAll('\n', ' | ')}`);
  }
} catch {
  console.log('ffprobe not run');
}
