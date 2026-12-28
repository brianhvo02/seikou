// SPDX-License-Identifier: LGPL-3.0-or-later
// The app's own sound decoders (Sources/Player/AudioDecoders.swift) in the shape of audio.wasm, so that the engine's
// decoders run unchanged on native code. The app keeps one block of memory, the arena, that both sides see; a pointer
// is a byte offset into it, and the room in it is handed out here.
import type { AudioWasm } from '@seikou/engine/decode/wasm-audio';

/** The app's sound decoders: packages/engine/wasm/audio/shim.c's functions, over offsets into one arena. */
export interface AudioNatives {
  /** The memory the decoders read and write, the same at every call; null when the app was built without them. */
  audioArena(): ArrayBuffer | null;
  /** `AudioWasm.audio_open`. A handle is a small positive integer; 0 when the decoder cannot be opened. */
  audioOpen(codec: number, outChannels: number): number;
  /** `AudioWasm.audio_open_raw`. */
  audioOpenRaw(codec: number, channels: number, sampleRate: number): number;
  /** `AudioWasm.audio_decode`, `input` and `output` being offsets into the arena. */
  audioDecode(handle: number, input: number, length: number, output: number, maxFrames: number): number;
  /** `AudioWasm.audio_channels`. */
  audioChannels(handle: number): number;
  /** `AudioWasm.audio_channel`. */
  audioChannel(handle: number, index: number): number;
  /** `AudioWasm.audio_sample_rate`. */
  audioSampleRate(handle: number): number;
  /** `AudioWasm.audio_profile`. */
  audioProfile(handle: number): number;
  /** `AudioWasm.audio_reset`. */
  audioReset(handle: number): void;
  /** `AudioWasm.audio_close`. */
  audioClose(handle: number): void;
}

/** What every block starts on a multiple of: enough for the floats a decoder writes. */
const ALIGN = 8;

/** A first-fit allocator over `bytes` bytes. Offset 0 is never given out, as it says that nothing fits. */
function arenaRoom(bytes: number): Pick<AudioWasm, 'malloc' | 'free'> {
  /** The free stretches, by offset; no two touch. */
  const free: { at: number; size: number }[] = [{ at: ALIGN, size: Math.max(0, bytes - (bytes % ALIGN) - ALIGN) }];
  /** The size of each block given out, by offset. */
  const used = new Map<number, number>();
  return {
    malloc(size) {
      const need = Math.ceil(Math.max(size, 1) / ALIGN) * ALIGN;
      const i = free.findIndex((stretch) => stretch.size >= need);
      const stretch = free[i];
      if (!stretch) return 0;
      const { at } = stretch;
      if (stretch.size === need) free.splice(i, 1);
      else free[i] = { at: at + need, size: stretch.size - need };
      used.set(at, need);
      return at;
    },
    free(at) {
      let size = used.get(at);
      if (size === undefined) return;
      used.delete(at);
      let i = free.findIndex((stretch) => stretch.at > at);
      if (i < 0) i = free.length;
      const after = free[i];
      if (after && at + size === after.at) {
        size += after.size;
        free.splice(i, 1);
      }
      const before = free[i - 1];
      if (before && before.at + before.size === at) before.size += size;
      else free.splice(i, 0, { at, size });
    },
  };
}

/**
 * The app's decoders as the module the engine reads; null when the app was built without them. Call it once a script:
 * each module hands out the arena's room on its own, so two would give the same bytes twice.
 */
export function nativeAudio(native: AudioNatives): AudioWasm | null {
  const arena = native.audioArena();
  if (!arena) return null;
  return {
    // the engine reads nothing of a Memory but its buffer, and this one never grows
    memory: { buffer: arena } as WebAssembly.Memory,
    ...arenaRoom(arena.byteLength),
    audio_open: (codec, outChannels) => native.audioOpen(codec, outChannels),
    audio_open_raw: (codec, channels, sampleRate) => native.audioOpenRaw(codec, channels, sampleRate),
    audio_decode: (handle, input, length, output, maxFrames) => native.audioDecode(handle, input, length, output, maxFrames),
    audio_channels: (handle) => native.audioChannels(handle),
    audio_channel: (handle, index) => native.audioChannel(handle, index),
    audio_sample_rate: (handle) => native.audioSampleRate(handle),
    audio_profile: (handle) => native.audioProfile(handle),
    audio_reset: (handle) => native.audioReset(handle),
    audio_close: (handle) => native.audioClose(handle),
  };
}
