// SPDX-License-Identifier: LGPL-3.0-or-later
// The 3D speed probe's clip (packages/engine/wasm/mvc/bench/h264-1080p.264): 30 pictures of 1080p H.264 High at a
// 3D Blu-ray's base view bit rate (about 26 Mbit/s: a test pattern under noise, so the entropy decoder works as it
// does on film), an access unit delimiter before every picture, an IDR picture first. It is plain H.264, not MVC:
// no free encoder writes a 1080p MVC pair, and the pair's cost is measured against the base view's (1.34 times, see
// the design). The probe decodes it with the MVC decoder.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const out = new URL('../packages/engine/wasm/mvc/bench/h264-1080p.264', import.meta.url).pathname;
const h264 = execFileSync('ffmpeg', [
  '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=24000/1001,noise=alls=12:allf=t', '-frames:v', '30',
  '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-threads', '1',
  '-b:v', '26M', '-maxrate', '40M', '-bufsize', '30M',
  '-x264-params', 'bluray-compat=1:keyint=24:slices=4:ref=4:bframes=3:aud=1:repeat-headers=1',
  '-bsf:v', 'h264_mp4toannexb', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-f', 'h264', '-',
], { maxBuffer: 1 << 28 });
writeFileSync(out, h264);
console.log(`wrote ${out}: ${h264.length} bytes`);
