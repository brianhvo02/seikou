// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway measurement: the engine's WASM audio decoder (FFmpeg) in the app's JavaScript context, where
// WebAssembly is interpreted. For each sample: seconds of sound decoded per second.
import { AudioFramer } from '../../packages/bdmv/src/codecs/audio-frames';
import { WasmCodec, WasmFrameDecoder, loadAudioWasm } from '../../packages/engine/src/decode/wasm-audio';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
const CASES: Array<[file: string, framer: string, codec: number, out: number, label: string]> = [
  ['tone-ac3-51.ac3', 'ac3', WasmCodec.AC3, 2, 'Dolby Digital 5.1 to stereo'],
  ['tone-ac3-51.ac3', 'ac3', WasmCodec.AC3, 6, 'Dolby Digital 5.1'],
  ['tone-eac3-51.eac3', 'eac3', WasmCodec.AC3, 6, 'Dolby Digital Plus 5.1'],
  ['tone-dts-51.dts', 'dts', WasmCodec.DTS, 6, 'DTS 5.1 (core)'],
  ['truehd-51.thd', 'truehd', WasmCodec.TRUEHD, 6, 'TrueHD 5.1 48 kHz'],
  ['truehd-51-96k.thd', 'truehd', WasmCodec.TRUEHD, 6, 'TrueHD 5.1 96 kHz'],
];
(async () => {
  const t0 = now();
  const wasm = await loadAudioWasm(readBin('audio.wasm'));
  say(`audio.wasm ready in ${((now() - t0) / 1000).toFixed(2)} s`);
  for (const [file, kind, codec, out, label] of CASES) {
    try {
      const frames = new AudioFramer(kind as any).push(readBin(file), 0);
      const decoder = new WasmFrameDecoder(wasm, codec as any, out);
      let seconds = 0; let wall = 0; let rounds = 0;
      const start = now();
      while (now() - start < 3000) {
        const a = now();
        for (const f of frames) { try { const d = decoder.decode(f.data); if (d.samples.length) seconds += d.samples.length / d.channels.length / d.sampleRate; } catch { /* a frame the decoder refuses */ } } // not a Java object
        wall += now() - a; rounds++;
      }
      say(`${label}: ${(seconds / (wall / 1000)).toFixed(1)}x real time (${frames.length} frames, ${rounds} rounds)`);
    } catch (e: any) { say(`${label}: FAILED ${e?.message ?? e}`); }
  }
  say('done');
})().catch((e) => say('FAILED ' + (e?.stack ?? e)));
