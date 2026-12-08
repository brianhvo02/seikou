// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loadPlaylist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip } from '../../src/disc/probe';
import { flacFrameSamples, readOggFlac } from '../../src/mux/ogg-flac';
import { flacChain } from '../../src/pipeline/chain';
import type { PcmDigest } from '../../src/pipeline/pcm-digest';
import { buildAudioScript } from '../../src/pipeline/vpy';
import { parseEpisodeSpec, planEpisodes } from '../../src/plan/episodes';
import { collect } from '../helpers/streams';
import { haveRemuxTools, remuxToolPaths } from '../helpers/tools';
import { fx } from '../paths';

const AUDIO_PID = 0x1100;

/** The bits per sample in the first LPCM header of `pid` in an M2TS clip (Blu-ray LPCM: 1 is 16, 2 is 20, 3 is 24). */
function lpcmBitDepth(m2tsPath: string, pid: number): number {
  const buf = fs.readFileSync(m2tsPath);
  for (let off = 0; off + 192 <= buf.length; off += 192) {
    const ts = off + 4;
    if ((((buf[ts + 1]! & 0x1f) << 8) | buf[ts + 2]!) !== pid || (buf[ts + 1]! & 0x40) === 0) continue;
    const afc = (buf[ts + 3]! >> 4) & 3;
    let p = ts + 4;
    if (afc === 3) p += 1 + buf[p]!;
    const payload = p + 9 + buf[p + 8]!;
    return ({ 1: 16, 2: 20, 3: 24 } as Record<number, number>)[buf[payload + 3]! >> 6]!;
  }
  throw new Error(`no LPCM PES on PID ${pid} in ${m2tsPath}`);
}

/** The bytes of a WAV file's `data` chunk (RIFF chunks walked from the header; the last chunk may run to the end). */
function wavData(wav: Buffer): Buffer {
  let at = 12;
  while (at + 8 <= wav.length) {
    const id = wav.toString('latin1', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === 'data') return wav.subarray(at + 8, Math.min(wav.length, at + 8 + size));
    at += 8 + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

interface FlacRun {
  bitDepth: number;
  samples: number;
  planned: number;
  lpcmBits: number;
  /** flac's decoding of the chain's output, as little-endian signed samples. */
  decoded: Buffer;
  /** vspipe's WAV samples of the same script. */
  source: Buffer;
  /** The chain's own count and MD5 of the samples it gave flac. */
  pcm: PcmDigest;
}

async function firstEpisodeThroughFlac(disc: string, episodes: string): Promise<FlacRun> {
  const playlist = await loadPlaylist(fx(disc), '00000');
  const probes = new Map(await Promise.all(playlist.items.map(async (item) => [item.clipId, await probeClip(item)] as const)));
  const [plan] = planEpisodes(playlist, probes, parseEpisodeSpec(episodes, playlist.chapters.length), [{ pid: AUDIO_PID, sampleRate: 48000 }], await readPlaylistPmts(playlist));
  const cacheDir = path.resolve('.cache/bestsource');
  fs.mkdirSync(cacheDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flac-chain-'));
  try {
    const script = path.join(dir, 'audio.vpy');
    fs.writeFileSync(script, buildAudioScript(plan!, { cacheDir }, 0));
    const tools = remuxToolPaths()!;
    const chain = flacChain(tools, script, { pid: AUDIO_PID, channels: 2, sampleRate: 48000 });
    const ogg = Buffer.concat(await collect(chain.stream));
    await chain.done;
    const flac = await readOggFlac(Readable.from([ogg]));
    let samples = 0;
    for await (const p of flac.packets) samples += flacFrameSamples(p.data);
    const decoded = execFileSync(tools.flac, ['-d', '--ogg', '--force-raw-format', '--endian=little', '--sign=signed', '--silent', '-o', '-', '-'], { input: ogg, maxBuffer: 1 << 28 });
    const source = wavData(execFileSync(tools.vspipe, [script, '-', '-c', 'wav'], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }));
    const planned = plan!.segments.reduce((sum, s) => sum + s.audioTracks[0]!.samples[1] - s.audioTracks[0]!.samples[0], 0);
    return { bitDepth: flac.bitDepth, samples, planned, lpcmBits: lpcmBitDepth(plan!.segments[0]!.item.m2tsPath, AUDIO_PID), decoded, source, pcm: await chain.pcm };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!haveRemuxTools)('flacChain with vspipe, BestSource and flac', () => {
  it('keeps 24-bit depth', async () => {
    const r = await firstEpisodeThroughFlac('fixtures/disc-lpcm24', '1-2');
    expect(r.lpcmBits).toBe(24);
    expect(r.bitDepth).toBe(r.lpcmBits);
    expect(r.samples).toBe(r.planned);
    // Three bytes per sample, two channels, and every byte back: a lost or zeroed low byte fails here.
    expect(r.source.length).toBe(r.planned * 2 * 3);
    expect(r.source.some((b, i) => i % 3 === 0 && b !== 0)).toBe(true);
    expect(r.decoded.equals(r.source)).toBe(true);
    // STREAMINFO's MD5 is over the decoded samples, signed little-endian in 3 bytes: what flac -d gives back.
    expect(r.pcm.frames).toBe(r.planned);
    expect(Buffer.from(r.pcm.md5).toString('hex')).toBe(createHash('md5').update(r.decoded).digest('hex'));
  }, 60000);

  it('keeps 16-bit depth', async () => {
    const r = await firstEpisodeThroughFlac('fixtures/disc1', '1-2,3-4');
    expect(r.lpcmBits).toBe(16);
    expect(r.bitDepth).toBe(r.lpcmBits);
    expect(r.samples).toBe(r.planned);
    expect(r.decoded.equals(r.source)).toBe(true);
  }, 60000);
});
