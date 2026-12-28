// SPDX-License-Identifier: LGPL-3.0-or-later
// Writes what audio.wasm decodes from the synthetic streams, frame by frame, into
// tvos/app/Tests/audio-fixture.{json,bin}, for the app's own decoders to be held to (AudioFixtureTests.swift):
// npm run tvos:audio-fixture. With `--check` it fails when they differ from what it would write. Where the DTS-HD Master
// Audio streams of scripts/fetch-dts-samples.sh are in their cache, it also writes the same of them there, as
// samples-fixture.{json,bin}, which is not committed and not checked.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AudioFramer, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { loadAudioWasm, WasmCodec, WasmFrameDecoder, type AudioWasm, type WasmCodecId } from '@seikou/engine/decode/wasm-audio';
import { SAMPLES, SAMPLES_DIR, samplesFetched } from './audio-samples';

/** One frame of a case: where its bytes lie in the case's file, and what audio.wasm made of them. */
export interface AudioFixtureFrame {
  readonly at: number;
  readonly length: number;
  /** Sample frames that came out. */
  readonly samples: number;
  readonly rate: number;
  /** FFmpeg's AVChannel ids, in the order the samples are interleaved. */
  readonly channels: readonly number[];
  /** FFmpeg's profile after the frame: what of a DTS stream was decoded. */
  readonly profile: number;
  /** Where its float32 samples start in the .bin, in bytes. */
  readonly offset: number;
}

/** What `audio-fixture.json` holds. */
export interface AudioFixture {
  readonly cases: readonly {
    /** A file of fixtures/synthetic/audio, or of the samples' cache in the fixture written there. */
    readonly file: string;
    readonly codec: WasmCodecId;
    readonly outChannels: number;
    readonly frames: readonly AudioFixtureFrame[];
  }[];
}

/** The most frames taken from the start of a stream; the second of sound in some holds fewer. */
const FRAMES = 40;
/** Fewer where a lossy codec puts out six channels: its frames are long, and the file of samples is committed. */
const LONG_FRAMES = 12;

type Case = readonly [file: string, framer: FramerKind, codec: WasmCodecId, outChannels: number, frames?: number];

/** Each stream with the framer and the decoder the engine gives it, and the channels asked for. */
const CASES: readonly Case[] = [
  ['tone-ac3-51.ac3', 'ac3', WasmCodec.AC3, 6, LONG_FRAMES],
  ['tone-ac3-51.ac3', 'ac3', WasmCodec.AC3, 2],
  ['tone-eac3-51.eac3', 'eac3', WasmCodec.AC3, 6, LONG_FRAMES],
  ['tone-dts-51.dts', 'dts', WasmCodec.DTS, 6, LONG_FRAMES],
  ['tone-dts-51.dts', 'dtshd', WasmCodec.DTS_FULL, 6, LONG_FRAMES],
  ['truehd-51.thd', 'truehd', WasmCodec.TRUEHD, 6],
  ['truehd-51-96k.thd', 'truehd', WasmCodec.TRUEHD, 6],
  ['truehd-stereo.thd', 'truehd', WasmCodec.TRUEHD, 2],
  ['tone-mp2-48.mp2', 'mpa', WasmCodec.MP2, 2],
];

const wasm = await loadAudioWasm(readFileSync(new URL('../../packages/engine/wasm/audio/audio.wasm', import.meta.url)));
// the decoder names speakers; the ids it asks the module for are kept as they go by
let ids: number[] = [];
const watched: AudioWasm = { ...wasm, audio_channel: (handle, index) => (ids[index] = wasm.audio_channel(handle, index)) };

/** What audio.wasm makes of the cases' streams, read from `folder`: the fixture and its samples. */
function record(cases: readonly Case[], folder: string): { readonly fixture: AudioFixture; readonly samples: Buffer } {
  const blocks: Uint8Array[] = [];
  let offset = 0;
  const recorded = cases.map(([file, kind, codec, outChannels, most = FRAMES]) => {
    const bytes = readFileSync(join(folder, file));
    const framed = new AudioFramer(kind).push(bytes, 0).slice(0, most);
    const decoder = new WasmFrameDecoder(watched, codec, outChannels);
    let end = 0;
    const frames = framed.map(({ data }): AudioFixtureFrame => {
      const at = bytes.indexOf(data, end);
      if (at < 0) throw new Error(`a frame of ${file} is not a run of its bytes`);
      end = at + data.length;
      ids = [];
      const out = decoder.decode(data);
      const frame = { at, length: data.length, samples: out.channels.length === 0 ? 0 : out.samples.length / out.channels.length, rate: out.sampleRate, channels: ids, profile: out.profile ?? 0, offset };
      const samples = Buffer.alloc(out.samples.length * 4);
      out.samples.forEach((value, i) => samples.writeFloatLE(value, i * 4));
      blocks.push(samples);
      offset += samples.length;
      return frame;
    });
    decoder.close();
    return { file, codec, outChannels, frames };
  });
  return { fixture: { cases: recorded }, samples: Buffer.concat(blocks) };
}

const json = (fixture: AudioFixture): Buffer => Buffer.from(`${JSON.stringify(fixture)}\n`);
const committed = record(CASES, fileURLToPath(new URL('../../fixtures/synthetic/audio/', import.meta.url)));

const files: readonly (readonly [name: string, bytes: Uint8Array])[] = [
  ['audio-fixture.json', json(committed.fixture)],
  ['audio-fixture.bin', committed.samples],
];
const check = process.argv.includes('--check');
for (const [name, bytes] of files) {
  const path = new URL(`../app/Tests/${name}`, import.meta.url);
  if (!check) {
    writeFileSync(path, bytes);
  } else if (!readFileSync(path).equals(bytes)) {
    console.error(`${name} is stale: run npm run tvos:audio-fixture`);
    process.exitCode = 1;
  }
}
if (!check) {
  if (samplesFetched()) {
    const cases = SAMPLES.flatMap(({ file }): readonly Case[] => [
      [file, 'dtshd', WasmCodec.DTS_FULL, 6],
      [file, 'dtshd', WasmCodec.DTS_FULL, 8],
    ]);
    const local = record(cases, SAMPLES_DIR);
    writeFileSync(join(SAMPLES_DIR, 'samples-fixture.json'), json(local.fixture));
    writeFileSync(join(SAMPLES_DIR, 'samples-fixture.bin'), local.samples);
    console.log(`wrote samples-fixture.{json,bin} in ${SAMPLES_DIR}`);
  } else {
    console.log('no DTS-HD streams (bash scripts/fetch-dts-samples.sh): no samples-fixture written');
  }
}
