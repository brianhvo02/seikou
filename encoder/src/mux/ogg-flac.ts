// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Readable } from 'node:stream';
import type { MkvAudioPacket } from '@seikou/matroska';
import { ChunkReader } from './chunk-reader';
import { readOggPackets } from './ogg';

// FLAC in Ogg, as `flac --ogg` writes it (the Ogg FLAC mapping, https://xiph.org/flac/ogg_mapping.html). The first
// packet is 0x7F, "FLAC", the mapping's major and minor version (1, 0), the number of header packets that follow (2
// bytes, big-endian; 0 means unknown), "fLaC" and the STREAMINFO metadata block (a 4-byte block header and 34 bytes,
// FLAC format §8.2). Each header packet after it is one more metadata block; then each packet is one FLAC frame.
//
// STREAMINFO's body: minimum and maximum block size (2 bytes each), minimum and maximum frame size (3 each), then 20
// bits of sample rate, 3 of channels minus 1, 5 of bits per sample minus 1, 36 of total samples, and a 16-byte MD5.
// flac writing to a pipe can't seek back, so it leaves total samples and the MD5 at 0 (unknown); `withStreamInfoTotals`
// sets them.
//
// A frame header (FLAC format §9.1): a 15-bit sync code 0b111111111111100 and the blocking-strategy bit (so the
// first two bytes are 0xFF 0xF8 or 0xF9), the block-size code (4 bits) and sample-rate code (4), channels (4), bit
// depth (3) and a reserved bit, then the frame or sample number coded the way UTF-8 codes a character (1 to 7 bytes), then the 8- or
// 16-bit block size minus one when the block-size code is 6 or 7.

/** An Ogg FLAC stream: what the Matroska `A_FLAC` track needs, and its frames as packets. */
export interface OggFlacStream {
  /** `fLaC` and the STREAMINFO block with its last-metadata-block bit set: the `A_FLAC` CodecPrivate. */
  codecPrivate: Uint8Array;
  sampleRate: number;
  channels: number;
  /** Bits per sample of the encoded audio. */
  bitDepth: number;
  /** One FLAC frame per packet, stamped from the samples before it. Single-use; reading it drives the stream. */
  packets: AsyncIterable<MkvAudioPacket>;
  /** Resolves once `packets` has given its last frame, with the samples (per channel) of every frame; never before. */
  totalSamples: Promise<number>;
}

const STREAMINFO_TYPE = 0;
const STREAMINFO_SIZE = 34;
/** Bytes before STREAMINFO's block header in the first packet: 0x7F "FLAC", version (2), header count (2), "fLaC". */
const FIRST_PACKET_PREFIX = 13;

function isFrame(packet: Uint8Array): boolean {
  return packet.length >= 2 && packet[0] === 0xff && (packet[1]! & 0xfe) === 0xf8;
}

/** Length in bytes of a frame header's coded frame or sample number, from its first byte. */
function codedNumberLength(first: number): number {
  if (first < 0x80) return 1;
  for (let n = 2; n <= 7; n++) {
    // n bytes: n leading ones then a zero (0xC0 for 2, 0xE0 for 3, ... 0xFE for 7).
    const mask = (0xff << (7 - n)) & 0xff;
    const lead = (0xff << (8 - n)) & 0xff;
    if ((first & mask) === lead) return n;
  }
  throw new Error(`FLAC: bad coded number byte 0x${first.toString(16)}`);
}

/**
 * The number of samples (per channel) in a FLAC frame, from its header's block-size code (FLAC format §9.1.6): 1 is
 * 192, 2 to 5 are 576 × 2^(code − 2), 8 to 15 are 256 × 2^(code − 8), and 6 and 7 read the 8- or 16-bit block size
 * minus one that follows the coded number at the header's end. Throws when the packet does not start with a frame
 * sync code, the code is the reserved 0, or the header is cut short.
 */
export function flacFrameSamples(frame: Uint8Array): number {
  if (!isFrame(frame) || frame.length < 5) throw new Error('FLAC: packet does not start with a frame sync code');
  const code = frame[2]! >> 4;
  if (code === 0) throw new Error('FLAC: reserved block-size code 0');
  if (code === 1) return 192;
  if (code <= 5) return 576 << (code - 2);
  if (code >= 8) return 256 << (code - 8);
  const at = 4 + codedNumberLength(frame[4]!);
  if (code === 6) {
    if (frame.length <= at) throw new Error('FLAC: frame header cut short');
    return frame[at]! + 1;
  }
  if (frame.length <= at + 1) throw new Error('FLAC: frame header cut short');
  return ((frame[at]! << 8) | frame[at + 1]!) + 1;
}

/**
 * Reads the Ogg FLAC stream `flac --ogg` writes: the first packet's STREAMINFO, the metadata packets after it, then
 * one FLAC frame per packet. Each packet is stamped `timeMs` = round(samples before it × 1000 / rate) and lasts
 * `durationNs`, the difference of its end and start on a nanosecond axis (floor of samples × 10⁹ / rate), so the
 * durations add up to the whole stream's length exactly. Only the first logical stream is read. Rejects when the
 * first packet is not the Ogg FLAC mapping's (version 1), lacks the `fLaC` signature, or holds no 34-byte STREAMINFO, and when the stream ends before a
 * frame; `packets` fails on a malformed page or frame header.
 */
export async function readOggFlac(stream: Readable): Promise<OggFlacStream> {
  const source = readOggPackets(new ChunkReader(stream, 'Ogg'));
  const first = await source.next();
  if (first.done === true) throw new Error('Ogg: empty stream');
  const head = first.value.data;
  const magic = [0x7f, 0x46, 0x4c, 0x41, 0x43]; // 0x7F "FLAC"
  if (head.length < FIRST_PACKET_PREFIX + 4 + STREAMINFO_SIZE || magic.some((b, i) => head[i] !== b)) {
    throw new Error('Ogg: first packet is not an Ogg FLAC header');
  }
  if (head[5] !== 1) throw new Error(`Ogg FLAC: unsupported mapping version ${head[5]}.${head[6]}`);
  const fLaC = [0x66, 0x4c, 0x61, 0x43];
  if (fLaC.some((b, i) => head[FIRST_PACKET_PREFIX - 4 + i] !== b)) throw new Error('Ogg FLAC: the first packet has no fLaC signature after its header count');
  const blockHeader = head[FIRST_PACKET_PREFIX]!;
  if ((blockHeader & 0x7f) !== STREAMINFO_TYPE) throw new Error('Ogg FLAC: first metadata block is not STREAMINFO');
  const blockLength = (head[FIRST_PACKET_PREFIX + 1]! << 16) | (head[FIRST_PACKET_PREFIX + 2]! << 8) | head[FIRST_PACKET_PREFIX + 3]!;
  if (blockLength !== STREAMINFO_SIZE) throw new Error(`Ogg FLAC: STREAMINFO is ${blockLength} bytes long, not ${STREAMINFO_SIZE}`);
  const info = head.subarray(FIRST_PACKET_PREFIX + 4, FIRST_PACKET_PREFIX + 4 + STREAMINFO_SIZE);
  const sampleRate = (info[10]! << 12) | (info[11]! << 4) | (info[12]! >> 4);
  const channels = ((info[12]! >> 1) & 0x07) + 1;
  const bitDepth = (((info[12]! & 0x01) << 4) | (info[13]! >> 4)) + 1;
  if (sampleRate === 0) throw new Error('Ogg FLAC: STREAMINFO gives a sample rate of 0');

  const codecPrivate = new Uint8Array(4 + 4 + STREAMINFO_SIZE);
  codecPrivate.set(head.subarray(FIRST_PACKET_PREFIX - 4, FIRST_PACKET_PREFIX + 4 + STREAMINFO_SIZE));
  codecPrivate[4] = 0x80 | STREAMINFO_TYPE;

  // Skip the other metadata blocks: a metadata block's first byte is never 0xFF (block type 127 is invalid).
  let next = await source.next();
  while (next.done !== true && !isFrame(next.value.data)) next = await source.next();
  if (next.done === true) throw new Error('Ogg FLAC: stream ended before the first frame');
  const firstFrame = next.value.data;

  const rate = BigInt(sampleRate);
  const nsAt = (samples: bigint): bigint => (samples * 1_000_000_000n) / rate;

  let resolveTotal!: (samples: number) => void;
  const totalSamples = new Promise<number>((res) => {
    resolveTotal = res;
  });

  async function* packets(): AsyncGenerator<MkvAudioPacket> {
    let samplesBefore = 0n;
    let frame: Uint8Array | null = firstFrame;
    while (frame !== null) {
      const samples = BigInt(flacFrameSamples(frame));
      const timeMs = Math.round(Number(samplesBefore * 1000n) / sampleRate);
      const durationNs = nsAt(samplesBefore + samples) - nsAt(samplesBefore);
      yield { data: frame, timeMs, durationNs };
      samplesBefore += samples;
      const more = await source.next();
      frame = more.done === true ? null : more.value.data;
    }
    resolveTotal(Number(samplesBefore));
  }

  return { codecPrivate, sampleRate, channels, bitDepth, packets: packets(), totalSamples };
}

/** STREAMINFO's total samples field holds 36 bits. */
const MAX_TOTAL_SAMPLES = 2 ** 36 - 1;

/**
 * A copy of `codecPrivate` (`fLaC` and STREAMINFO, as `readOggFlac` gives it) with STREAMINFO's total samples (36
 * bits) and MD5 of the unencoded samples (16 bytes) set, which flac leaves at 0 when it writes to a pipe. Throws when
 * `codecPrivate` is no `fLaC` and STREAMINFO, `totalSamples` does not fit 36 bits or `md5` is not 16 bytes.
 */
export function withStreamInfoTotals(codecPrivate: Uint8Array, totalSamples: number, md5: Uint8Array): Uint8Array {
  const body = 8; // `fLaC` and the 4-byte block header
  if (codecPrivate.length < body + STREAMINFO_SIZE || codecPrivate[0] !== 0x66 || codecPrivate[1] !== 0x4c || codecPrivate[2] !== 0x61 || codecPrivate[3] !== 0x43 || (codecPrivate[4]! & 0x7f) !== STREAMINFO_TYPE) {
    throw new Error('FLAC: the CodecPrivate does not start with fLaC and STREAMINFO');
  }
  if (!Number.isInteger(totalSamples) || totalSamples < 0 || totalSamples > MAX_TOTAL_SAMPLES) throw new Error(`FLAC: ${totalSamples} samples do not fit STREAMINFO`);
  if (md5.length !== 16) throw new Error(`FLAC: an MD5 is 16 bytes, not ${md5.length}`);
  const out = codecPrivate.slice();
  // Bits 108 to 143 of the body: the low four bits of byte 13, then bytes 14 to 17.
  const high = Math.floor(totalSamples / 2 ** 32);
  out[body + 13] = (out[body + 13]! & 0xf0) | high;
  new DataView(out.buffer, out.byteOffset).setUint32(body + 14, totalSamples >>> 0, false);
  out.set(md5, body + 18);
  return out;
}
