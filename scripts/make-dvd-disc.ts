// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureDir } from './fixture-dir';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-dvd-disc.ts <outDir>  (fixtures/synthetic/disc-dvd)');
  process.exit(1);
}
const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';

// A 720x480 NTSC 16:9 DVD-Video disc built with ffmpeg, spumux and dvdauthor (all made-up content):
//  - a VMG menu (still, two buttons: jump title 1, jump title 2) reached from the first-play PGC;
//  - title 1: 8 s of 480i MPEG-2 with a running timestamp, two cells (0-4 s, 4-8 s), chapters at 0, 3 and 6 s,
//    AC-3 stereo (440 Hz) as audio 0, LPCM 48 kHz 16-bit stereo (1 kHz) as audio 1, one `en` subpicture stream with two
//    timed subtitles (1-3 s and 5-7 s); the post command is `call vmgm menu 1`;
//  - title 2: 3 s of the same picture style in its own titleset, LPCM (1 kHz) as audio 0 and MPEG-1 Layer II (MP2, 660 Hz) as audio 1, post command `call vmgm menu 1`.

/** Runs a tool, failing loudly with its output. */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string): void {
  try {
    execFileSync(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, input });
  } catch (e) {
    const err = e as { stderr?: Buffer; stdout?: Buffer };
    throw new Error(`${cmd} failed:\n${err.stderr?.toString() ?? ''}${err.stdout?.toString() ?? ''}`);
  }
}

const work = mkdtempSync(join(tmpdir(), 'seikou-dvd-'));
const w = (name: string): string => join(work, name);

/** The picture: an interlaced, top-field-first MPEG-2 test pattern whose clock changes every frame. */
const videoInput = (seconds: number, from: number): string[] => [
  '-ss', String(from), '-f', 'lavfi', '-i', `testsrc2=size=720x480:rate=60000/1001:duration=${seconds}`,
];
const videoOut = [
  '-vf', 'tinterlace=mode=interleave_top,setsar=32/27,format=yuv420p', '-c:v', 'mpeg2video', '-b:v', '600k', '-maxrate', '900k', '-bufsize', '1835008',
  '-g', '15', '-bf', '2', '-flags', '+ilme+ildct', '-aspect', '16:9',
];
const tone = (hz: number, seconds: number, from: number): string[] => [
  '-ss', String(from), '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`, '-ac', '2',
];

/** Makes a program stream: the picture with the given audio streams (`ac3` and/or `lpcm`, each its own tone). */
function makeVob(out: string, seconds: number, audio: Array<'ac3' | 'lpcm' | 'mp2'>, from = 0): void {
  const inputs = [...videoInput(seconds + from, from)];
  const maps = ['-map', '0:v'];
  const codecs: string[] = [];
  audio.forEach((kind, i) => {
    inputs.push(...tone(kind === 'ac3' ? 440 : kind === 'mp2' ? 660 : 1000, seconds + from, from));
    maps.push('-map', `${i + 1}:a`);
    codecs.push(...(kind === 'ac3' ? [`-c:a:${i}`, 'ac3', `-b:a:${i}`, '96k'] : kind === 'mp2' ? [`-c:a:${i}`, 'mp2', `-b:a:${i}`, '128k'] : [`-c:a:${i}`, 'pcm_dvd', `-ar:${i + 1}`, '48000']));
  });
  run(FFMPEG, ['-y', '-v', 'error', ...inputs, ...maps, ...videoOut, ...codecs, '-f', 'dvd', '-muxrate', '10080000', '-packetsize', '2048', out]);
}

/** A 720x480 transparent PNG with white boxes drawn on it. */
function makePng(out: string, boxes: Array<[number, number, number, number]>, color: string): void {
  const draw = boxes.map(([x, y, bw, bh]) => `drawbox=x=${x}:y=${y}:w=${bw}:h=${bh}:color=${color}:t=fill:replace=1`).join(',');
  run(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black@0.0:s=720x480:d=1,format=rgba', '-vf', draw, '-frames:v', '1', out]);
}

try {
  // Title 1 (AC-3 then LPCM) and title 2 (LPCM then MP2).
  // Title 1 is two program streams of 4 s, one cell each, the second picking the clock up where the first stops.
  makeVob(w('t1a.mpg'), 4, ['ac3', 'lpcm']);
  makeVob(w('t1b.mpg'), 4, ['ac3', 'lpcm'], 4);
  makeVob(w('t2.mpg'), 3, ['lpcm', 'mp2']);

  // The menu: a still picture, no audio.
  run(FFMPEG, [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'smptebars=size=720x480:rate=60000/1001:duration=2', ...videoOut.map((a) => (a === '600k' ? '300k' : a)),
    '-f', 'dvd', '-muxrate', '10080000', '-packetsize', '2048', w('menu-raw.mpg'),
  ]);

  // Subtitles for title 1: two boxes standing in for text, at 1-3 s and 5-7 s.
  // spumux reads a program stream on stdin; the second half's subtitle times are its own (1-3 s there is 5-7 s in the title).
  makePng(w('sub1.png'), [[200, 380, 320, 40]], 'white');
  makePng(w('sub2.png'), [[160, 380, 400, 40], [160, 330, 200, 30]], 'white');
  const subXml = (name: string, png: string): void =>
    writeFileSync(w(name), `<subpictures><stream>
  <spu start="00:00:01.00" end="00:00:03.00" image="${w(png)}"/>
</stream></subpictures>\n`);
  subXml('sub-a.xml', 'sub1.png');
  subXml('sub-b.xml', 'sub2.png');
  for (const part of ['a', 'b']) {
    execFileSync('sh', ['-c', `spumux -m dvd -s 0 '${w(`sub-${part}.xml`)}' < '${w(`t1${part}.mpg`)}' > '${w(`t1${part}s.mpg`)}'`], { stdio: 'pipe' });
  }

  // Menu buttons: two boxes, a highlight (blue) and a select (red) image.
  const b1: [number, number, number, number] = [160, 140, 400, 70];
  const b2: [number, number, number, number] = [160, 260, 400, 70];
  makePng(w('menu-norm.png'), [b1, b2], 'white');
  makePng(w('menu-hl.png'), [b1, b2], 'blue');
  makePng(w('menu-sel.png'), [b1, b2], 'red');
  const btn = (name: string, [x, y, bw, bh]: [number, number, number, number]): string =>
    `<button name="${name}" x0="${x}" y0="${y}" x1="${x + bw - 1}" y1="${y + bh - 1}"/>`;
  writeFileSync(w('menu.xml'), `<subpictures><stream>
  <spu start="00:00:00.00" image="${w('menu-norm.png')}" highlight="${w('menu-hl.png')}" select="${w('menu-sel.png')}">
    ${btn('b1', b1)}
    ${btn('b2', b2)}
  </spu>
</stream></subpictures>\n`);
  execFileSync('sh', ['-c', `spumux -m dvd -s 0 '${w('menu.xml')}' < '${w('menu-raw.mpg')}' > '${w('menu.mpg')}'`], { stdio: 'pipe' });

  writeFileSync(w('dvd.xml'), `<dvdauthor dest="${w('out')}">
  <vmgm>
    <fpc>jump vmgm menu 1;</fpc>
    <menus>
      <video format="ntsc" aspect="16:9"/>
      <pgc entry="title">
        <vob file="${w('menu.mpg')}" pause="inf"/>
        <button name="b1">jump title 1;</button>
        <button name="b2">jump title 2;</button>
      </pgc>
    </menus>
  </vmgm>
  <titleset>
    <titles>
      <video format="ntsc" aspect="16:9"/>
      <audio format="ac3" lang="en" channels="2"/>
      <audio format="pcm" lang="en" channels="2" samplerate="48khz" quant="16bps"/>
      <subpicture lang="en"/>
      <pgc>
        <vob file="${w('t1as.mpg')}" chapters="0,3"/>
        <vob file="${w('t1bs.mpg')}" chapters="2"/>
        <post>call vmgm menu 1;</post>
      </pgc>
    </titles>
  </titleset>
  <titleset>
    <titles>
      <video format="ntsc" aspect="16:9"/>
      <audio format="pcm" lang="en" channels="2" samplerate="48khz" quant="16bps"/>
      <audio format="mp2" lang="en" channels="2"/>
      <pgc>
        <vob file="${w('t2.mpg')}" chapters="0"/>
        <post>call vmgm menu 1;</post>
      </pgc>
    </titles>
  </titleset>
</dvdauthor>\n`);
  run('dvdauthor', ['-x', w('dvd.xml')], { VIDEO_FORMAT: 'NTSC' });

  const dest = fixtureDir(outDir);
  // Only VIDEO_TS is replaced; the README beside it is kept.
  rmSync(join(dest, 'VIDEO_TS'), { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(join(work, 'out', 'VIDEO_TS'), join(dest, 'VIDEO_TS'), { recursive: true });
  // dvdauthor makes an empty AUDIO_TS beside VIDEO_TS; only VIDEO_TS is kept.
  let total = 0;
  for (const f of readdirSync(join(dest, 'VIDEO_TS'))) total += statSync(join(dest, 'VIDEO_TS', f)).size;
  console.log(`wrote VIDEO_TS (${readdirSync(join(dest, 'VIDEO_TS')).length} files, ${total} bytes) to ${dest}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
