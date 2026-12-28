// SPDX-License-Identifier: LGPL-3.0-or-later
import { WasmCodec, WasmFrameDecoder, type AudioWasm } from '@seikou/engine/decode/wasm-audio';
import { describe, expect, it } from 'vitest';
import { nativeAudio, type AudioNatives } from './native-audio';

/** The app's decoders in memory over an arena of `bytes`, which notes every call. */
function fake(bytes = 64 * 1024, over: Partial<AudioNatives> = {}) {
  const arena = new ArrayBuffer(bytes);
  const calls: string[] = [];
  const answer = (value: number, name: string, ...args: number[]): number => {
    calls.push([name, ...args].join(' '));
    return value;
  };
  const native: AudioNatives = {
    audioArena: () => arena,
    audioOpen: (...a) => answer(11, 'audioOpen', ...a),
    audioOpenRaw: (...a) => answer(12, 'audioOpenRaw', ...a),
    audioDecode: (...a) => answer(13, 'audioDecode', ...a),
    audioChannels: (...a) => answer(14, 'audioChannels', ...a),
    audioChannel: (...a) => answer(15, 'audioChannel', ...a),
    audioSampleRate: (...a) => answer(16, 'audioSampleRate', ...a),
    audioProfile: (...a) => answer(17, 'audioProfile', ...a),
    audioReset: (...a) => void answer(0, 'audioReset', ...a),
    audioClose: (...a) => void answer(0, 'audioClose', ...a),
    ...over,
  };
  return { native, arena, calls };
}

function module(native: AudioNatives): AudioWasm {
  const made = nativeAudio(native);
  if (!made) throw new Error('no module');
  return made;
}

describe('nativeAudio', () => {
  it('gives no module when the app has no arena', () => {
    expect(nativeAudio(fake(0, { audioArena: () => null }).native)).toBeNull();
  });

  it('hands out room in the arena, never offset 0, and 0 when nothing fits', () => {
    const { native, arena } = fake();
    const wasm = module(native);
    expect(wasm.memory.buffer).toBe(arena);
    const at = [wasm.malloc(1000), wasm.malloc(1000), wasm.malloc(1000)];
    for (const p of at) {
      expect(p).toBeGreaterThan(0);
      expect(p % 8).toBe(0);
    }
    const sorted = [...at].sort((a, b) => a - b);
    expect(sorted[1]! - sorted[0]!).toBeGreaterThanOrEqual(1000);
    expect(sorted[2]! - sorted[1]!).toBeGreaterThanOrEqual(1000);
    expect(wasm.malloc(70_000)).toBe(0);
  });

  it('joins freed neighbours', () => {
    const wasm = module(fake().native);
    const blocks = Array.from({ length: 8 }, () => wasm.malloc(8184));
    expect(blocks).not.toContain(0);
    expect(wasm.malloc(16_368)).toBe(0);
    // the later one first, so that each way of joining is taken across the two cases below
    wasm.free(blocks[3]!);
    wasm.free(blocks[2]!);
    expect(wasm.malloc(16_368)).toBe(blocks[2]);
    wasm.free(blocks[5]!);
    wasm.free(blocks[6]!);
    expect(wasm.malloc(16_368)).toBe(blocks[5]);
  });

  it('passes each call through', () => {
    const { native, calls } = fake();
    const wasm = module(native);
    expect(wasm.audio_open(3, 6)).toBe(11);
    expect(wasm.audio_open_raw(5, 6, 352_800)).toBe(12);
    expect(wasm.audio_decode(1, 8, 4, 16, 32)).toBe(13);
    expect(wasm.audio_channels(1)).toBe(14);
    expect(wasm.audio_channel(1, 2)).toBe(15);
    expect(wasm.audio_sample_rate(1)).toBe(16);
    expect(wasm.audio_profile(1)).toBe(17);
    wasm.audio_reset(1);
    wasm.audio_close(1);
    expect(calls).toEqual([
      'audioOpen 3 6', 'audioOpenRaw 5 6 352800', 'audioDecode 1 8 4 16 32', 'audioChannels 1', 'audioChannel 1 2',
      'audioSampleRate 1', 'audioProfile 1', 'audioReset 1', 'audioClose 1',
    ]);
  });

  it('a WasmFrameDecoder decodes through it', () => {
    let seen: number[] = [];
    const arena = new ArrayBuffer(1024 * 1024);
    const { native } = fake(0, {
      audioArena: () => arena,
      audioDecode: (_, input, length, output) => {
        seen = [...new Uint8Array(arena, input, length)];
        new Float32Array(arena, output, 2).set([0.25, -0.25]);
        return 1;
      },
      audioChannels: () => 2,
      audioChannel: (_, index) => index,
      audioSampleRate: () => 48_000,
    });
    const decoded = new WasmFrameDecoder(module(native), WasmCodec.AC3, 2).decode(new Uint8Array([1, 2, 3, 4]));
    expect(decoded).toMatchObject({ sampleRate: 48_000, channels: ['FL', 'FR'] });
    expect([...decoded.samples]).toEqual([0.25, -0.25]);
    expect(seen).toEqual([1, 2, 3, 4]);
  });

  it("out of room, the decoder's own error", () => {
    const { native, calls } = fake();
    expect(() => new WasmFrameDecoder(module(native), WasmCodec.AC3, 2)).toThrow('audio decoder is out of memory');
    expect(calls).toContain('audioClose 11');
  });
});
