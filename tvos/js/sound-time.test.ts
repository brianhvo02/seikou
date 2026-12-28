// SPDX-License-Identifier: LGPL-3.0-or-later
import type { AudioDecoder } from '@seikou/engine/decode/audio-decoder';
import { describe, expect, it, vi } from 'vitest';
import { SoundTime, timedDecoders } from './sound-time';

function timed() {
  let clock = 0;
  const lines: string[] = [];
  const sound = new SoundTime(() => clock, (line) => lines.push(line), () => 8);
  const take = (part: 'decode' | 'mix' | 'write' | 'push', ms: number): void => sound.time(part, () => void (clock += ms));
  return { sound, lines, take, advance: (ms: number) => void (clock += ms) };
}

describe('what the sound costs', () => {
  it('is said once 10 s into a disc\'s sound, and again for the rest when the disc stops', () => {
    const { sound, lines, take, advance } = timed();
    take('decode', 100);
    take('mix', 25);
    advance(1000); // time outside the sound's calls is not the sound's
    take('write', 12);
    take('push', 3);
    sound.played(479_999);
    expect(lines).toEqual([]);
    sound.played(1);
    expect(lines).toEqual(['sound time: 14.0 ms of script per second played (decode 10.0, mix 2.5, write 1.2, push 0.3), 8 channels']);
    take('mix', 40);
    sound.played(960_000);
    expect(lines).toHaveLength(1);
    sound.stop();
    expect(lines[1]).toBe('sound time: 2.0 ms of script per second played (decode 0.0, mix 2.0, write 0.0, push 0.0), 8 channels');
  });

  it('is said for a disc that stops before that, and not for one that made no sound', () => {
    const { sound, lines, take } = timed();
    take('decode', 5);
    sound.stop();
    expect(lines).toEqual([]);
    take('decode', 6);
    sound.played(96_000);
    sound.stop();
    expect(lines).toEqual(['sound time: 3.0 ms of script per second played (decode 3.0, mix 0.0, write 0.0, push 0.0), 8 channels']);
  });

  it('is not said for less than a second of sound since the last line, whose time is not the next disc\'s', () => {
    const { sound, lines, take } = timed();
    sound.played(480_000);
    expect(lines).toHaveLength(1);
    take('push', 50);
    sound.played(47_999);
    sound.stop();
    expect(lines).toHaveLength(1);
    sound.played(48_000);
    sound.stop();
    expect(lines.slice(1)).toEqual(['sound time: 0.0 ms of script per second played (decode 0.0, mix 0.0, write 0.0, push 0.0), 8 channels']);
  });

  it('counts the time of the decoders\' calls, and of a call that throws', async () => {
    const { sound, lines, advance } = timed();
    const decoder: AudioDecoder = {
      decode: () => (advance(10), { chunks: [], failedFrames: 0 }),
      end: () => {
        advance(20);
        throw new Error('no more');
      },
      reset: vi.fn(),
      close: vi.fn(),
    };
    const made = await timedDecoders(async () => decoder, sound.time)(0x83);
    made.decode({ data: new Uint8Array(), ptsUs: 0 });
    expect(() => made.end!()).toThrow('no more');
    made.reset();
    made.close();
    expect(decoder.reset).toHaveBeenCalledOnce();
    expect(decoder.close).toHaveBeenCalledOnce();
    expect(made.takeOutput ?? made.flush ?? made.pendingFromUs ?? made.decoding).toBeUndefined();
    sound.played(48_000);
    sound.stop();
    expect(lines).toEqual(['sound time: 30.0 ms of script per second played (decode 30.0, mix 0.0, write 0.0, push 0.0), 8 channels']);
  });
});
