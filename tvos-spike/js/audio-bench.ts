// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway measurement: the sound decoders in the app's JavaScript context, the app's own (FFmpeg compiled into it;
// tvos/js/native-audio.ts) beside audio.wasm, where WebAssembly is interpreted. For each case: seconds of sound decoded
// per second by each. Beside the committed tones, every *.thd, *.dts and *.dtshd in the bundle's local/ folder
// (README.md), at six and at eight channels out.
import { AudioFramer, type FramerKind } from '../../packages/bdmv/src/codecs/audio-frames';
import { WasmCodec, WasmFrameDecoder, loadAudioWasm, type AudioWasm, type WasmCodecId } from '../../packages/engine/src/decode/wasm-audio';
import { nativeAudio, type AudioNatives } from '../../tvos/js/native-audio';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
/** The file names in the bundle's local/ folder. */
declare const LOCAL_SAMPLES: readonly string[];

type Case = [file: string, framer: FramerKind, codec: WasmCodecId, out: number, label: string];
const CASES: Case[] = [
  ['tone-ac3-51.ac3', 'ac3', WasmCodec.AC3, 2, 'Dolby Digital 5.1 to stereo'],
  ['tone-ac3-51.ac3', 'ac3', WasmCodec.AC3, 6, 'Dolby Digital 5.1'],
  ['tone-eac3-51.eac3', 'eac3', WasmCodec.AC3, 6, 'Dolby Digital Plus 5.1'],
  ['tone-dts-51.dts', 'dts', WasmCodec.DTS, 6, 'DTS 5.1 (core)'],
  ['truehd-51.thd', 'truehd', WasmCodec.TRUEHD, 6, 'TrueHD 5.1 48 kHz'],
  ['truehd-51-96k.thd', 'truehd', WasmCodec.TRUEHD, 6, 'TrueHD 5.1 96 kHz'],
];
/** FFmpeg's test streams (scripts/fetch-dts-samples.sh), the only files of local/ the log names. */
const FETCHED = /^xll_[0-9a-z_]+\.dts$/;
LOCAL_SAMPLES.filter((name) => /\.(thd|dts|dtshd)$/i.test(name)).sort().forEach((name, i) => {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const label = FETCHED.test(name) ? name : `local sample ${i + 1} (.${extension})`;
  for (const out of [6, 8]) {
    CASES.push(extension === 'thd' ? [`local/${name}`, 'truehd', WasmCodec.TRUEHD, out, `${label}, out ${out}`] : [`local/${name}`, 'dtshd', WasmCodec.DTS_FULL, out, `${label}, out ${out}`]);
  }
});

/** How much of a file is read: enough for many seconds of the densest stream. */
const MOST_BYTES = 8 << 20;
/** How long each decoder has for each case, in milliseconds. */
const WINDOW_MS = 3000;

/** Decodes the frames over and over for the window: the speed, and what the last frame that gave sound was. */
function time(module: AudioWasm, frames: readonly { data: Uint8Array }[], codec: WasmCodecId, out: number): { speed: number; last: string; refused: number } {
  const decoder = new WasmFrameDecoder(module, codec, out);
  let seconds = 0; let wall = 0; let last = 'no sound'; let refused = 0;
  const start = now();
  do {
    const a = now();
    for (let i = 0; i < frames.length; i++) {
      try {
        const d = decoder.decode(frames[i]!.data);
        if (d.samples.length) {
          seconds += d.samples.length / d.channels.length / d.sampleRate;
          // the profile is a DTS stream's part (60 to 62: lossless); the others say none
          last = `${d.channels.length} channels at ${d.sampleRate / 1000} kHz${(d.profile ?? -1) >= 0 ? `, profile ${d.profile}` : ''}`;
        }
      } catch { refused++; } // a frame the decoder refuses
      // a long sample stops inside its pass
      if ((i & 63) === 63 && now() - start >= WINDOW_MS) break;
    }
    wall += now() - a;
  } while (now() - start < WINDOW_MS);
  decoder.close();
  return { speed: seconds / (wall / 1000), last, refused };
}

(async () => {
  const native = nativeAudio(globalThis as unknown as AudioNatives);
  if (!native) say('built without the app’s decoders (sh tvos/build-audio.sh): audio.wasm only');
  const t0 = now();
  const wasm = await loadAudioWasm(readBin('audio.wasm'));
  say(`audio.wasm ready in ${((now() - t0) / 1000).toFixed(2)} s`);
  for (const [file, kind, codec, out, label] of CASES) {
    try {
      const frames = new AudioFramer(kind).push(readBin(file).subarray(0, MOST_BYTES), 0);
      const own = native && time(native, frames, codec, out);
      const module = time(wasm, frames, codec, out);
      const speed = (r: { speed: number; refused: number }) => `${r.speed.toFixed(1)}x${r.refused ? ` (${r.refused} frames refused)` : ''}`;
      say(`${label}: native ${own ? speed(own) : '-'}, audio.wasm ${speed(module)} real time (${frames.length} frames, ${(own ?? module).last})`);
    } catch (e: any) { say(`${label}: FAILED ${e?.message ?? e}`); }
  }
  say('done');
})().catch((e) => say('FAILED ' + (e?.stack ?? e)));
