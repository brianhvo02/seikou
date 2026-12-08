// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { parseWavHeader } from '../audio/wav';

// flac writes to a pipe, so it can't seek back to fill in STREAMINFO's total samples and MD5 (FLAC format §8.2:
// "the MD5 signature of the unencoded audio data", over the samples interleaved by channel, each signed and
// little-endian in the fewest whole bytes that hold the bits per sample). vspipe's WAV holds integer samples in exactly
// that form when its container bits per sample are the FLAC stream's, so hashing the WAV's sample bytes on their way
// into flac gives the MD5 flac would have written. 8-bit WAV samples are unsigned, so their bytes would hash wrong,
// but `parseWavHeader` refuses them (it takes 16, 24 and 32 bits only).

/** What the sample bytes of a WAV stream add up to. */
export interface PcmDigest {
  /** Sample frames (one sample of every channel): the FLAC stream's total samples. */
  frames: number;
  /** The MD5 of every sample byte after the `data` chunk's header, to the end of the stream. */
  md5: Uint8Array;
  /** Container bits per sample of the WAV. */
  bitsPerSample: number;
  /** True for IEEE float samples. */
  float: boolean;
}

/**
 * A pass-through for a WAV stream that counts and hashes its samples on the way: the bytes come out unchanged, and
 * `digest` resolves when the stream ends. Its sample bytes run from the `data` chunk's header to the end of the
 * stream, whatever the chunk's size says (as `flac --ignore-chunk-sizes` reads them). `digest` rejects, and the
 * stream errors, when the header can't be read or the stream ends inside its header or inside a sample frame; an
 * error on `stream` is passed on and rejects `digest` too.
 */
export function digestWav(stream: Readable): { stream: Readable; digest: Promise<PcmDigest> } {
  let resolveDigest!: (d: PcmDigest) => void;
  let rejectDigest!: (e: Error) => void;
  const digest = new Promise<PcmDigest>((res, rej) => {
    resolveDigest = res;
    rejectDigest = rej;
  });
  // Handled here so a failing chain that nobody asks for the digest of raises no unhandled rejection.
  digest.catch(() => undefined);
  const md5 = createHash('md5');
  let head: Buffer = Buffer.alloc(0);
  let header: ReturnType<typeof parseWavHeader> = null;
  let bytes = 0;
  const fail = (e: Error, done: TransformCallback): void => {
    rejectDigest(e);
    done(e);
  };
  const pass = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
      if (header === null) {
        head = Buffer.concat([head, chunk]);
        try {
          header = parseWavHeader(head);
        } catch (e) {
          return fail(e as Error, done);
        }
        if (header === null) return done();
        const samples = head.subarray(header.dataOffset);
        md5.update(samples);
        bytes += samples.length;
        const all = head;
        head = Buffer.alloc(0);
        return done(null, all);
      }
      md5.update(chunk);
      bytes += chunk.length;
      done(null, chunk);
    },
    flush(done: TransformCallback): void {
      if (header === null) return fail(new Error('The WAV stream ended inside its header'), done);
      if (bytes % header.blockAlign !== 0) return fail(new Error(`The WAV stream ended inside a sample frame (${bytes} bytes of ${header.blockAlign}-byte frames)`), done);
      resolveDigest({ frames: bytes / header.blockAlign, md5: new Uint8Array(md5.digest()), bitsPerSample: header.format.bitsPerSample, float: header.format.float });
      done();
    },
  });
  stream.once('error', (e: Error) => {
    rejectDigest(e);
    pass.destroy(e);
  });
  return { stream: stream.pipe(pass), digest };
}
