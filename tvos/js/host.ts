// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ViewState } from './view-state';

/** The keychain could not be read just now. The key may well be there: it is worth asking again. */
export class KeyUnreadableError extends Error {
  override readonly name = 'KeyUnreadableError';
}

/** Everything the app hands the script that a browser would otherwise supply. */
export interface Host {
  readonly fetch: typeof fetch;
  /** The time in milliseconds since the Unix epoch. */
  readonly now: () => number;
  /** Calls `fn` once after `ms` milliseconds; the answer is what `clearTimer` takes. */
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (h: unknown) => void;
  /**
   * Short strings kept in the app's preferences, the only storage of its own that tvOS never empties (the caches it
   * may); setting null removes one.
   */
  readonly keep: { get(key: string): string | null; set(key: string, value: string | null): void };
  /** This device's signing keys, held in the keychain: the script only ever has a key's handle. */
  readonly keys: {
    /** A new ECDSA P-256 key pair: its handle and its public key. */
    make(): { readonly handle: string; readonly jwk: { kty: string; crv: string; x: string; y: string } };
    /**
     * The ECDSA P-256 SHA-256 signature of `data`, as raw r||s. It throws `KeyUnreadableError` when the keychain could
     * not be read, and any other error when there is no such key.
     */
    sign(handle: string, data: Uint8Array): Uint8Array;
    /** Deletes the key; an unknown handle is ignored. */
    forget(handle: string): void;
  };
  readonly language: string;
  readonly deviceName: string;
  /** Draws a screen. */
  readonly show: (state: ViewState) => void;
  readonly log: (line: string) => void;
}
