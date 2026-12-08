// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { digestWav } from '../../src/pipeline/pcm-digest';
import { collect } from '../helpers/streams';

/** A 24-bit stereo WAVE_FORMAT_EXTENSIBLE header, as vspipe writes it, with a `data` size of `dataSize`. */
function header24(dataSize: number): Buffer {
  const fmt = Buffer.alloc(40);
  fmt.writeUInt16LE(0xfffe, 0);
  fmt.writeUInt16LE(2, 2);
  fmt.writeUInt32LE(48000, 4);
  fmt.writeUInt32LE(48000 * 6, 8);
  fmt.writeUInt16LE(6, 12);
  fmt.writeUInt16LE(24, 14);
  fmt.writeUInt16LE(22, 16);
  fmt.writeUInt16LE(24, 18);
  fmt.writeUInt32LE(3, 20);
  fmt.set([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 24);
  const head = Buffer.alloc(12 + 8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(0xffffffff, 4);
  head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1');
  head.writeUInt32LE(fmt.length, 16);
  const data = Buffer.alloc(8);
  data.write('data', 0, 'latin1');
  data.writeUInt32LE(dataSize, 4);
  return Buffer.concat([head, fmt, data]);
}

/** `bytes` as a stream of chunks of `size` bytes, so the header arrives split. */
function chunked(bytes: Buffer, size: number): Readable {
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size));
  return Readable.from(parts);
}

describe('digestWav', () => {
  // 1000 frames of 24-bit stereo samples, signed little-endian in 3 bytes: the bytes FLAC's MD5 is taken over.
  const samples = Buffer.alloc(1000 * 6);
  for (let i = 0; i < 2000; i++) samples.writeIntLE(((i * 7919) % 0x800000) * (i % 2 === 0 ? 1 : -1), i * 3, 3);
  const wav = Buffer.concat([header24(samples.length), samples]);

  it('passes the bytes through and counts and hashes the samples', async () => {
    const { stream, digest } = digestWav(chunked(wav, 7));
    expect(Buffer.concat(await collect(stream)).equals(wav)).toBe(true);
    const d = await digest;
    expect(d.frames).toBe(1000);
    expect(d.bitsPerSample).toBe(24);
    expect(d.float).toBe(false);
    expect(Buffer.from(d.md5).toString('hex')).toBe(createHash('md5').update(samples).digest('hex'));
  });

  it('reads to the end of the stream whatever the data size says', async () => {
    const { stream, digest } = digestWav(chunked(Buffer.concat([header24(6), samples]), 4096));
    await collect(stream);
    expect((await digest).frames).toBe(1000);
  });

  it('refuses a stream that ends inside a sample frame or its header', async () => {
    const cut = digestWav(Readable.from([wav.subarray(0, wav.length - 2)]));
    await expect(collect(cut.stream)).rejects.toThrow(/inside a sample frame/);
    await expect(cut.digest).rejects.toThrow(/inside a sample frame/);
    const short = digestWav(Readable.from([wav.subarray(0, 30)]));
    await expect(collect(short.stream)).rejects.toThrow(/inside its header/);
  });
});
