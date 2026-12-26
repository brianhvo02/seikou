// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import type { PlayerNatives } from './engine-host';
import type { NetAnswer } from './engine-parts';

/** What stands in for the app's native side of the player in tests, with what a test looks at. */
export interface FakeNatives {
  readonly natives: PlayerNatives;
  /** The calls that change what is on the screen, by name, oldest first. */
  readonly calls: string[];
  /** The last picture clock the app was given. */
  readonly clock: { us: number; playing: boolean };
  /** Frames of sound handed to the output that were not silence. */
  readonly heard: () => number;
  /** Moves the clock on. The output plays what it was given. */
  readonly advance: (ms: number) => void;
}

/** Natives in memory: no picture and no sound comes out, `fetch` answers the network, and time moves with `advance`. */
export function fakeNatives(fetch: typeof globalThis.fetch): FakeNatives {
  const calls: string[] = [];
  const clock = { us: 0, playing: false };
  const answers: NetAnswer[] = [];
  const running = new Map<number, AbortController>();
  let now = 0;
  let pushed = 0;
  let played = 0;
  let heard = 0;
  const call = (name: string) => () => void calls.push(name);
  const natives: PlayerNatives = {
    now: () => now,
    log: () => {},
    readBin: (name) => new Uint8Array(readFileSync(new URL(`../../packages/engine/wasm/audio/${name}`, import.meta.url))),
    netStart(id, url, range, authorization, body, method, contentType) {
      const stop = new AbortController();
      running.set(id, stop);
      const headers = Object.entries({ Range: range, Authorization: authorization, 'Content-Type': contentType }).filter(([, value]) => value !== '');
      const lost = (): void => void (running.delete(id) && answers.push([id, 0, new Uint8Array(0), '']));
      fetch(url, { method, headers: Object.fromEntries(headers), signal: stop.signal, ...(body === '' ? {} : { body }) }).then(async (res) => {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (running.delete(id)) answers.push([id, res.status, bytes, res.headers.get('Retry-After') ?? '']);
      }).catch(lost);
    },
    netCancel(id) {
      running.get(id)?.abort();
      running.delete(id);
    },
    netTake: () => answers.splice(0),
    vtDecode: () => {},
    vtFlush: () => {},
    vtDrain: () => {},
    vtClear: call('vtClear'),
    vtResume: call('vtResume'),
    vtClock(us, playing) {
      clock.us = us;
      clock.playing = playing;
    },
    overlayRect: () => {},
    overlayArgb: () => {},
    overlayHide: (which) => void calls.push(`hide ${which}`),
    audioPushRing(_ring, _at, available, _capacity, frames) {
      pushed += frames;
      heard += available;
      return 0;
    },
    audioPlayed: () => played,
    audioLatency: () => 0,
    java: null,
  };
  return {
    natives,
    calls,
    clock,
    heard: () => heard,
    advance(ms) {
      now += ms;
      played = Math.min(pushed, played + ms * 48);
    },
  };
}
