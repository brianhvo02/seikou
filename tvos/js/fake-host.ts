// SPDX-License-Identifier: LGPL-3.0-or-later
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Host } from './host';
import type { ViewState } from './view-state';

/** A `Host` for tests, with what a test looks at. */
export interface FakeHost {
  readonly host: Host;
  /** Every state given to `show`, oldest first. */
  readonly shown: ViewState[];
  /** What `keep` holds. */
  readonly kept: Map<string, string>;
  /** The handles of the keys made and not forgotten. */
  readonly keyHandles: () => string[];
  /** Every line given to `log`. */
  readonly logged: string[];
  /** Moves the clock `ms` on, running the timers that fall due, in the order they do. */
  readonly advance: (ms: number) => void;
}

interface Timer {
  readonly at: number;
  readonly fn: () => void;
}

/**
 * A host in memory: real P-256 keys (Node's, as `Host.keys` answers at once), a clock and timers that move only with
 * `advance`, and a `fetch` that reaches nothing. `overrides` replaces any part of it; the parts not replaced still
 * record into the answer.
 */
export function fakeHost(overrides: Partial<Host> = {}): FakeHost {
  const shown: ViewState[] = [];
  const logged: string[] = [];
  const kept = new Map<string, string>();
  const keys = new Map<string, KeyObject>();
  const timers = new Map<number, Timer>();
  let clock = 1_800_000_000_000;
  let nextTimer = 0;

  const host: Host = {
    fetch: () => Promise.reject(new TypeError('no network')),
    now: () => clock,
    setTimer: (fn, ms) => {
      timers.set(++nextTimer, { at: clock + ms, fn });
      return nextTimer;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
    keep: {
      get: (key) => kept.get(key) ?? null,
      set: (key, value) => {
        if (value === null) kept.delete(key);
        else kept.set(key, value);
      },
    },
    keys: {
      make() {
        const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const handle = randomUUID();
        keys.set(handle, privateKey);
        const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
        return { handle, jwk: { kty: kty!, crv: crv!, x: x!, y: y! } };
      },
      sign(handle, data) {
        const key = keys.get(handle);
        if (!key) throw new Error('no such key');
        return new Uint8Array(sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }));
      },
      forget(handle) {
        keys.delete(handle);
      },
    },
    language: 'en-US',
    deviceName: 'Bedroom TV',
    show: (state) => {
      shown.push(state);
    },
    log: (line) => {
      logged.push(line);
    },
    ...overrides,
  };

  const advance = (ms: number): void => {
    const end = clock + ms;
    for (;;) {
      let next: [number, Timer] | undefined;
      for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      timers.delete(next[0]);
      clock = Math.max(clock, next[1].at);
      next[1].fn();
    }
    clock = end;
  };

  return { host, shown, kept, keyHandles: () => [...keys.keys()], logged, advance };
}
