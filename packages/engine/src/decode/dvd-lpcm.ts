/*
 * Ported from FFmpeg's libavcodec/pcm-dvd.c (LPCM codecs for PCM formats found in Video DVD streams), FFmpeg n9.0.2,
 * with the default channel layouts of libavutil/channel_layout.c (av_channel_layout_default).
 * Copyright (c) 2013 Christian Schmidt (libavcodec/pcm-dvd.c)
 * Copyright (c) 2006 Michael Niedermayer <michaelni@gmx.at> (libavutil/channel_layout.c)
 *
 * Ported to TypeScript and modified for Seikou, 2026: the packet header comes parsed from the program stream reader,
 * samples come out as float, and the PTS is moved back to the first byte decoded.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { CODING_DVD_LPCM } from '@seikou/dvd/model';
import type { DvdLpcmHeader } from '@seikou/dvd/ps/ps-reader';
import type { ChannelLayout } from '../audio/channel-map';
import type { AudioDecodeResult, AudioDecoder, AudioUnit } from './audio-decoder';
import { UnsupportedCodecError } from './decoder';
import type { PcmChunk } from './lpcm';

/** FFmpeg's default layout per channel count (mono, stereo, 2.1, 4.0, 5.0, 5.1, 6.1, 7.1), in coded order. */
const LAYOUTS: readonly ChannelLayout[] = [
  ['FC'],
  ['FL', 'FR'],
  ['FL', 'FR', 'LFE'],
  ['FL', 'FR', 'FC', 'BC'],
  ['FL', 'FR', 'FC', 'BL', 'BR'],
  ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
  ['FL', 'FR', 'FC', 'LFE', 'BC', 'SL', 'SR'],
  ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],
];

/**
 * The speakers of DVD LPCM with `channels` channels (1 to 8), as FFmpeg's pcm_dvd gives them.
 * @internal
 */
export function dvdLpcmLayout(channels: number): ChannelLayout {
  const layout = LAYOUTS[channels - 1];
  if (!layout) throw new UnsupportedCodecError(CODING_DVD_LPCM, `DVD LPCM with ${channels} channels is not supported.`);
  return layout;
}

/** How a stream's samples are laid out, from its packet header. */
interface Format {
  readonly bits: 16 | 20 | 24;
  readonly sampleRate: number;
  readonly channels: number;
  readonly layout: ChannelLayout;
  /** Bytes of one block, the smallest whole set of samples for every channel. */
  readonly blockSize: number;
  /** Sample frames in a block. */
  readonly framesPerBlock: number;
  /** 4-sample groups in a block (20 and 24 bits). */
  readonly groupsPerBlock: number;
}

function formatOf(h: DvdLpcmHeader): Format {
  const bits = h.quantization;
  if (bits === null) throw new UnsupportedCodecError(CODING_DVD_LPCM, 'DVD LPCM with a reserved sample size is not supported.');
  if (h.sampleRate !== 48_000 && h.sampleRate !== 96_000) {
    throw new UnsupportedCodecError(CODING_DVD_LPCM, `DVD LPCM at ${h.sampleRate} Hz is not supported (only 48, 96 kHz).`);
  }
  const channels = h.channels;
  const layout = dvdLpcmLayout(channels);
  if (bits === 16) return { bits, sampleRate: h.sampleRate, channels, layout, blockSize: channels * 2, framesPerBlock: 1, groupsPerBlock: 0 };
  // 4 samples form a group in 20 and 24-bit DVD LPCM; a block is the groups that complete a set of samples for each channel
  if (channels === 1 || channels === 2 || channels === 4) {
    return { bits, sampleRate: h.sampleRate, channels, layout, blockSize: (4 * bits) / 8, framesPerBlock: 4 / channels, groupsPerBlock: 1 };
  }
  if (channels === 8) return { bits, sampleRate: h.sampleRate, channels, layout, blockSize: (8 * bits) / 8, framesPerBlock: 1, groupsPerBlock: 2 };
  return { bits, sampleRate: h.sampleRate, channels, layout, blockSize: (4 * channels * bits) / 8, framesPerBlock: 4, groupsPerBlock: channels };
}

const sameFormat = (a: Format, b: Format): boolean => a.bits === b.bits && a.sampleRate === b.sampleRate && a.channels === b.channels;

const be16 = (src: Uint8Array, at: number): number => ((src[at]! << 24) >> 16) | src[at + 1]!; // signed

/** Decodes `blocks` whole blocks of `src` from `at` into `dst` from `out` (float samples); returns the next `out`. */
function decodeBlocks(f: Format, src: Uint8Array, at: number, blocks: number, dst: Float32Array, out: number): number {
  if (f.bits === 16) {
    const n = blocks * f.channels;
    for (let i = 0; i < n; i++, at += 2) dst[out++] = be16(src, at) / 32768;
    return out;
  }
  // the top 16 bits of each sample are a big-endian word; the low 4 (20-bit) or 8 (24-bit) bits follow the words
  const scale = f.bits === 20 ? 1 / 0x80000 : 1 / 0x800000;
  const lowBits = f.bits - 16;
  const low = (word: number, part: number): number => ((word << lowBits) | part) * scale;
  if (f.channels === 1) {
    // mono: pairs of two words then their low parts, twice per block
    for (let b = 0; b < blocks; b++) {
      for (let pair = 0; pair < 2; pair++) {
        const w0 = be16(src, at);
        const w1 = be16(src, at + 2);
        if (f.bits === 20) {
          const t = src[at + 4]!;
          dst[out++] = low(w0, t >> 4);
          dst[out++] = low(w1, t & 0x0f);
          at += 5;
        } else {
          dst[out++] = low(w0, src[at + 4]!);
          dst[out++] = low(w1, src[at + 5]!);
          at += 6;
        }
      }
    }
    return out;
  }
  const groups = blocks * f.groupsPerBlock;
  for (let g = 0; g < groups; g++) {
    const w0 = be16(src, at);
    const w1 = be16(src, at + 2);
    const w2 = be16(src, at + 4);
    const w3 = be16(src, at + 6);
    if (f.bits === 20) {
      const t0 = src[at + 8]!;
      const t1 = src[at + 9]!;
      dst[out++] = low(w0, t0 >> 4);
      dst[out++] = low(w1, t0 & 0x0f);
      dst[out++] = low(w2, t1 >> 4);
      dst[out++] = low(w3, t1 & 0x0f);
      at += 10;
    } else {
      dst[out++] = low(w0, src[at + 8]!);
      dst[out++] = low(w1, src[at + 9]!);
      dst[out++] = low(w2, src[at + 10]!);
      dst[out++] = low(w3, src[at + 11]!);
      at += 12;
    }
  }
  return out;
}

/**
 * Decodes DVD LPCM (16, 20 and 24-bit, 48 or 96 kHz, 1 to 8 channels, with 20 and 24-bit samples in their groups)
 * from the units of one stream, each with its packet header (`AudioUnit.dvdLpcm`). Bytes of a block cut by a packet's
 * end are kept for the next unit, as FFmpeg's pcm_dvd does; after a reset the first unit is read from the first frame
 * its header points at. Each chunk's time is the unit's PTS moved back by the bytes that come before that frame. A
 * reserved sample size, a rate other than 48 or 96 kHz or a channel count outside 1 to 8 throws UnsupportedCodecError;
 * a unit without its header counts as failed.
 * @internal
 */
export function dvdLpcmDecoder(): AudioDecoder {
  let format: Format | null = null;
  let carry = new Uint8Array(0);
  let synced = false;

  const reset = (): void => {
    carry = new Uint8Array(0);
    synced = false;
  };

  return {
    decode(unit: AudioUnit): AudioDecodeResult {
      const h = unit.dvdLpcm;
      if (!h) return { chunks: [], failedFrames: 1 };
      const f = formatOf(h);
      if (format && !sameFormat(format, f)) reset();
      format = f;
      let data = unit.data;
      // where the first frame starting in this unit lies (0 when none does)
      const frameAt = h.firstAccessUnit >= 4 && h.firstAccessUnit - 4 < data.length ? h.firstAccessUnit - 4 : -1;
      if (!synced) {
        if (frameAt < 0) return { chunks: [], failedFrames: 0 };
        data = data.subarray(frameAt);
        synced = true;
      }
      const bytesPerSecond = (f.blockSize * f.sampleRate) / f.framesPerBlock;
      const lead = carry.length + (data === unit.data && frameAt > 0 ? frameAt : 0);
      const ptsUs = Math.round(unit.ptsUs - (lead * 1e6) / bytesPerSecond);

      const blocks = Math.floor((carry.length + data.length) / f.blockSize);
      const samples = new Float32Array(blocks * f.framesPerBlock * f.channels);
      let out = 0;
      let at = 0;
      let left = blocks;
      if (carry.length > 0 && blocks > 0) {
        const missing = f.blockSize - carry.length;
        const block = new Uint8Array(f.blockSize);
        block.set(carry);
        block.set(data.subarray(0, missing), carry.length);
        out = decodeBlocks(f, block, 0, 1, samples, out);
        at = missing;
        left--;
        carry = new Uint8Array(0);
      }
      if (left > 0) decodeBlocks(f, data, at, left, samples, out);
      at += left * f.blockSize;
      if (at < data.length) {
        const rest = data.subarray(at);
        const next = new Uint8Array(carry.length + rest.length);
        next.set(carry);
        next.set(rest, carry.length);
        carry = next;
      }
      if (blocks === 0) return { chunks: [], failedFrames: 0 };
      const chunk: PcmChunk = { ptsUs, sampleRate: f.sampleRate, frames: blocks * f.framesPerBlock, channels: f.layout, samples };
      return { chunks: [chunk], failedFrames: 0 };
    },
    reset,
    close: () => undefined,
    decoding: () => (format ? { part: 'plain', channels: format.layout } : null),
  };
}
