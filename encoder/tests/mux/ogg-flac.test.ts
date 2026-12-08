// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { MkvAudioPacket } from '@seikou/matroska';
import { flacFrameSamples, readOggFlac } from '../../src/mux/ogg-flac';
import { flacPath } from '../helpers/tools';
import { wavBytes } from '../helpers/wav';


/** Runs `flac --ogg` on `wav` and returns its stdout as a stream. */
function flacOgg(flac: string, wav: Buffer): Readable {
  const p = spawn(flac, ['--ogg', '--best', '--ignore-chunk-sizes', '--silent', '-o', '-', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
  p.stdin.end(wav);
  const out = new PassThrough();
  p.stdout.pipe(out);
  return out;
}

type TimedPacket = Extract<MkvAudioPacket, { timeMs: number }>;

describe('flacFrameSamples', () => {
  const header = (code: number, tail: number[] = []): Uint8Array => new Uint8Array([0xff, 0xf8, (code << 4) | 0x09, 0x18, 0x00, ...tail, 0x00]);
  it('reads the block-size codes of FLAC format §9.1.6', () => {
    expect(flacFrameSamples(header(1))).toBe(192);
    expect(flacFrameSamples(header(2))).toBe(576);
    expect(flacFrameSamples(header(5))).toBe(4608);
    expect(flacFrameSamples(header(8))).toBe(256);
    expect(flacFrameSamples(header(12))).toBe(4096);
    expect(flacFrameSamples(header(15))).toBe(32768);
  });
  it('reads the 8- and 16-bit block sizes at the end of the header, after the coded number', () => {
    expect(flacFrameSamples(header(6, [99]))).toBe(100);
    expect(flacFrameSamples(header(7, [0x0b, 0xb7]))).toBe(3000);
    // A two-byte coded frame number (0xC2 0x80, frame 128) before the 8-bit size.
    expect(flacFrameSamples(new Uint8Array([0xff, 0xf8, 0x69, 0x18, 0xc2, 0x80, 15, 0x00]))).toBe(16);
  });
  it('refuses a packet that is not a frame', () => {
    expect(() => flacFrameSamples(new Uint8Array([0x00, 0x00, 0x00, 0x00]))).toThrow(/sync/);
    expect(() => flacFrameSamples(header(0))).toThrow(/reserved/);
  });
});

describe('readOggFlac', () => {
  it('refuses a stream that is not Ogg FLAC', async () => {
    const page = Buffer.alloc(27 + 1 + 8);
    page.write('OggS', 0, 'latin1');
    page[5] = 2;
    page[26] = 1;
    page[27] = 8;
    page.write('OpusHead', 28, 'latin1');
    await expect(readOggFlac(Readable.from([page]))).rejects.toThrow(/Ogg FLAC/);
  });

  /** One Ogg page holding the Ogg FLAC first packet, with `edit` applied to the packet. */
  function firstPage(edit: (packet: Buffer) => void): Buffer {
    const packet = Buffer.alloc(13 + 4 + 34);
    packet.set([0x7f, 0x46, 0x4c, 0x41, 0x43, 1, 0, 0, 0, 0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 34], 0);
    edit(packet);
    const page = Buffer.alloc(27 + 1);
    page.write('OggS', 0, 'latin1');
    page[5] = 2;
    page[26] = 1;
    page[27] = packet.length;
    return Buffer.concat([page, packet]);
  }

  it('refuses a first packet without the fLaC signature', async () => {
    await expect(readOggFlac(Readable.from([firstPage((p) => p.write('fLaX', 9, 'latin1'))]))).rejects.toThrow(/fLaC/);
  });

  it('refuses a STREAMINFO block that is not 34 bytes long', async () => {
    await expect(readOggFlac(Readable.from([firstPage((p) => (p[16] = 33))]))).rejects.toThrow(/STREAMINFO is 33 bytes/);
  });

  it.skipIf(flacPath === null)("reads STREAMINFO and frames from flac's Ogg output", async () => {
    const flac = await readOggFlac(flacOgg(flacPath!, wavBytes(2, 48000, 48000)));
    expect(flac.sampleRate).toBe(48000);
    expect(flac.channels).toBe(2);
    expect(flac.bitDepth).toBe(16);
    expect([...flac.codecPrivate.subarray(0, 4)]).toEqual([0x66, 0x4c, 0x61, 0x43]);
    expect(flac.codecPrivate.length).toBe(4 + 4 + 34);
    expect(flac.codecPrivate[4]).toBe(0x80); // STREAMINFO, the last metadata block
    const packets: TimedPacket[] = [];
    for await (const p of flac.packets) packets.push(p as TimedPacket);
    expect(packets.length).toBeGreaterThan(1);
    expect(packets[0]!.timeMs).toBe(0);
    for (let i = 1; i < packets.length; i++) expect(packets[i]!.timeMs).toBeGreaterThan(packets[i - 1]!.timeMs);
    expect(packets.reduce((sum, p) => sum + p.durationNs, 0n)).toBe(1_000_000_000n);
    for (const p of packets) expect(p.data[0]).toBe(0xff);
  });
});
