// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import { FINGERPRINT_SIZE } from '@seikou/lineup';
import { folderDiscSource } from '../levels/level-discs';
import { loadDisc } from '../levels/level-version';
import { fingerprintArgs, fingerprintSide, sideStamp } from './ffmpeg-fingerprint';
import { stretchPieces, type StretchPiece } from './stretch';

const ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
const haveFfmpeg = spawnSync(ffmpegPath, ['-version']).status === 0;
const disc = async (name: string) => loadDisc(name, folderDiscSource(`fixtures/synthetic/${name}`, { id: name, name }));

const piece: StretchPiece = { clipPath: 'BDMV/STREAM/00001.M2TS', fromByte: 1920, toByte: 19200, inPts90: 900_000, outPts90: 990_000, videoPid: 0x1011, codingType: CodingType.AVC };

describe('fingerprintArgs', () => {
  it('reads a folder clip by its byte range and keeps the pictures from half a frame before in to half a frame before out', () => {
    const args = fingerprintArgs(piece, { fpsNum: 24000, fpsDen: 1001 }, 'software', { path: '/discs/a/00001.m2ts' });
    expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2)).toEqual(['-i', 'subfile,,start,1920,end,19200,,:/discs/a/00001.m2ts']);
    expect(args[args.indexOf('-vf') + 1]).toBe("select='gte(pts,898123)*lt(pts,988123)',scale=64:36:flags=bilinear,format=gray,showinfo=checksum=0");
    expect(args).toContain('-copyts');
    expect(args.slice(-3)).toEqual(['-f', 'rawvideo', 'pipe:1']);
    expect(args).not.toContain('-hwaccel');
  });

  it('reads a clip inside an image from its input, and to the clip end when no end is known', () => {
    const read = (() => null) as never;
    expect(fingerprintArgs(piece, { fpsNum: 24, fpsDen: 1 }, 'software', { read })).toContain('pipe:0');
    const args = fingerprintArgs({ ...piece, toByte: null }, { fpsNum: 24, fpsDen: 1 }, 'software', { path: '/x.m2ts' });
    expect(args[args.indexOf('-i') + 1]).toBe('subfile,,start,1920,end,0,,:/x.m2ts');
  });

  it('decodes on the GPU when asked, but never VC-1', () => {
    const qsv = fingerprintArgs(piece, { fpsNum: 24, fpsDen: 1 }, 'qsv', { path: '/x.m2ts' });
    expect(qsv.slice(qsv.indexOf('-hwaccel'), qsv.indexOf('-hwaccel') + 6)).toEqual(['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-c:v', 'h264_qsv']);
    expect(qsv[qsv.indexOf('-vf') + 1]).toContain(',hwdownload,format=nv12,scale=64:36');
    const vc1 = fingerprintArgs({ ...piece, codingType: CodingType.VC1 }, { fpsNum: 24, fpsDen: 1 }, 'qsv', { path: '/x.m2ts' });
    expect(vc1).not.toContain('-hwaccel');
  });
});

describe.skipIf(!haveFfmpeg)('fingerprintSide', () => {
  it('has one fingerprint per frame of a two-item playlist', async () => {
    const info = await disc('disc1');
    const f = await fingerprintSide({ disc: info, side: { discId: 'disc1', playlistId: '00000' }, ffmpegPath, decode: 'software', signal: new AbortController().signal });
    expect([f.fpsNum, f.fpsDen]).toEqual([24000, 1001]);
    expect(f.frames).toHaveLength(192);
    expect(f.frames.every((frame) => frame.length === FINGERPRINT_SIZE)).toBe(true);
    expect(f.frames.some((frame) => frame.some((v) => v !== 0))).toBe(true);
  });

  it('has exactly the frames of a one-second stretch, the same ones the whole playlist has there', async () => {
    const info = await disc('disc1');
    const signal = new AbortController().signal;
    const whole = await fingerprintSide({ disc: info, side: { discId: 'disc1', playlistId: '00000' }, ffmpegPath, decode: 'software', signal });
    const part = await fingerprintSide({ disc: info, side: { discId: 'disc1', playlistId: '00000', startS: 5, endS: 6 }, ffmpegPath, decode: 'software', signal });
    expect(part.frames).toHaveLength(24);
    const at = whole.frames.findIndex((frame) => frame.every((v, i) => v === part.frames[0]![i]));
    expect(at).toBe(120);
    expect(part.frames.every((frame, k) => frame.every((v, i) => v === whole.frames[at + k]![i]))).toBe(true);
  });

  it('stamps a side by its clips, the same until one changes', async () => {
    const info = await disc('disc1');
    const whole = stretchPieces(info, { discId: 'disc1', playlistId: '00000' });
    const a = await sideStamp(info, whole);
    expect(a).toMatch(/^[0-9a-f]{40}$/);
    expect(await sideStamp(info, whole)).toBe(a);
    expect(await sideStamp(info, stretchPieces(info, { discId: 'disc1', playlistId: '00001' }))).not.toBe(a);
  });

  it('rejects when aborted and leaves no ffmpeg running', async () => {
    const info = await disc('disc-pair-jp');
    const abort = new AbortController();
    const children: ChildProcess[] = [];
    const spawning: typeof spawn = ((...a: Parameters<typeof spawn>) => {
      const child = spawn(...a);
      children.push(child);
      setTimeout(() => abort.abort(new Error('stopped')), 50);
      return child;
    }) as typeof spawn;
    await expect(fingerprintSide({ disc: info, side: { discId: 'disc-pair-jp', playlistId: '00000' }, ffmpegPath, decode: 'software', signal: abort.signal, spawn: spawning })).rejects.toThrow('stopped');
    expect(children).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
  });

  it('rejects with what ffmpeg said when it fails', async () => {
    const info = await disc('disc1');
    await expect(fingerprintSide({ disc: info, side: { discId: 'disc1', playlistId: '00000' }, ffmpegPath: 'false', decode: 'software', signal: new AbortController().signal })).rejects.toThrow(/line-up: ffmpeg/);
  });

  it('rejects a piece whose first picture is not the one at its in time', async () => {
    const info = await disc('disc1');
    const dir = mkdtempSync(join(tmpdir(), 'lineup-late-'));
    try {
      // stands in for an ffmpeg that dropped the first pictures: one frame out, stamped five seconds after the in time
      const late = stretchPieces(info, { discId: 'disc1', playlistId: '00000' }).pieces[0]!.inPts90 + 450_000;
      const fake = join(dir, 'ffmpeg');
      writeFileSync(fake, `#!/bin/sh\nprintf '[Parsed_showinfo_3 @ 0x1] n:   0 pts: ${late} pts_time:1 duration: 3754\\n' >&2\nhead -c ${FINGERPRINT_SIZE} /dev/zero\n`, { mode: 0o755 });
      await expect(fingerprintSide({ disc: info, side: { discId: 'disc1', playlistId: '00000' }, ffmpegPath: fake, decode: 'software', signal: new AbortController().signal })).rejects.toThrow(/line-up: .* starts 5000 ms after/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
