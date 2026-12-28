// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { AudioFramer } from '@seikou/bdmv/codecs/audio-frames';
import { dtsHdPart } from '@seikou/engine/decode/audio-decoder';
import { loadAudioWasm, WasmCodec, WasmFrameDecoder, type AudioWasm } from '@seikou/engine/decode/wasm-audio';
import { CodingType } from '@seikou/bdmv/stream-types';
import { SAMPLES, SAMPLES_DIR, samplesFetched } from '../tools/audio-samples';

const present = samplesFetched();
const missing = `no DTS-HD streams in ${SAMPLES_DIR}, so their decoding is not tested: run bash scripts/fetch-dts-samples.sh`;
// written to the stream itself: a file whose tests are all skipped shows nothing of its console
if (!present) process.stderr.write(`${missing}\n`);

describe.skipIf(!present)('real DTS-HD Master Audio through audio.wasm', () => {
  let wasm: AudioWasm;
  beforeAll(async () => {
    wasm = await loadAudioWasm(readFileSync(new URL('../../packages/engine/wasm/audio/audio.wasm', import.meta.url)));
  });

  it.each(SAMPLES)('decodes the lossless part of $file', ({ file, channels, rate }) => {
    const frames = new AudioFramer('dtshd').push(readFileSync(join(SAMPLES_DIR, file)), 0);
    expect(frames.length).toBeGreaterThan(0);
    const decoder = new WasmFrameDecoder(wasm, WasmCodec.DTS_FULL, 8);
    let sounded = 0;
    for (const { data } of frames) {
      const out = decoder.decode(data);
      // 60 to 62 are FFmpeg's profiles for a decoded lossless part
      expect([out.profile, dtsHdPart(CodingType.DTSHD_MASTER)(out.profile), out.channels.length, out.sampleRate]).toEqual([60, 'full', channels, rate]);
      expect(out.samples.length).toBeGreaterThan(0);
      if (out.samples.some((value) => value !== 0)) sounded++;
    }
    expect(sounded).toBeGreaterThan(0);
    decoder.close();
  });
});
