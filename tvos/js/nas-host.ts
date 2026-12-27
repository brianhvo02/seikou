// SPDX-License-Identifier: LGPL-3.0-or-later
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import { NAS_MESSAGES, NasClient } from '../../src/ui/nas/nas-client';
import type { NasPairing, NasStore } from '../../src/ui/nas/nas-store';
import { KeyUnreadableError, type Host } from './host';

const KEY = 'pairing';

/** What is said when the keychain could not be read for a sign-in. */
export const KEYCHAIN_MESSAGE = "This Apple TV couldn't read its key for the NAS. Try again.";

/** One half of a device key as the script has it: the keychain's name for it, and the public key while it is new. */
interface HostKey {
  readonly handle: string;
  readonly jwk?: JsonWebKey;
}

const isHostKey = (value: unknown): boolean => typeof (value as Partial<HostKey> | null | undefined)?.handle === 'string';

/** A key pair standing for the key `handle`: `NasClient` only passes its halves back to `subtle`. */
const keyPair = (handle: string, jwk?: JsonWebKey): CryptoKeyPair =>
  ({ privateKey: { handle }, publicKey: { handle, ...(jwk ? { jwk } : {}) } }) as unknown as CryptoKeyPair;

/** The handle of a key pair made by `keyPair`. */
const handleOf = (pair: CryptoKeyPair): string => (pair.privateKey as unknown as HostKey).handle;

/** The object the JSON `text` holds, or null when it is damaged or holds no object. */
function parseRecord(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The pairing as JSON under `keep`'s 'pairing', its key only as `{ handle }`. A key leaves the keychain with its
 * pairing: when the pairing is cleared, or replaced by one with another key. A damaged record reads as not paired.
 */
export function hostNasStore(host: Host): NasStore {
  const read = (): NasPairing | null => {
    const text = host.keep.get(KEY);
    const record = text === null ? null : parseRecord(text);
    if (record === null) return null;
    const { key, ...rest } = record as Omit<NasPairing, 'key'> & { key?: HostKey };
    return { ...rest, key: (isHostKey(key) ? keyPair(key!.handle) : undefined) as CryptoKeyPair };
  };
  /** The handle of the kept pairing's key, if there is one. */
  const keptHandle = (): string | undefined => {
    const key = read()?.key;
    return key && handleOf(key);
  };
  return {
    async get() {
      return read();
    },
    async put(pairing) {
      const handle = handleOf(pairing.key);
      const old = keptHandle();
      // the record first: a failed write must leave the key the kept record names
      host.keep.set(KEY, JSON.stringify({ ...pairing, key: { handle } }));
      if (old !== undefined && old !== handle) host.keys.forget(old);
    },
    async clear() {
      const old = keptHandle();
      if (old !== undefined) host.keys.forget(old);
      host.keep.set(KEY, null);
    },
  };
}

/** The handles of the keys `hostSubtle` has made on each host since `forgetSpareKeys` last looked. */
const madeKeys = new WeakMap<Host, Set<string>>();

/**
 * Deletes every key `hostSubtle` made that the kept pairing does not name: what a pairing that failed leaves behind.
 * Not to be called while a pairing is under way, as its key is not yet named.
 */
export function forgetSpareKeys(host: Host): void {
  const made = madeKeys.get(host);
  if (!made) return;
  madeKeys.delete(host);
  const text = host.keep.get(KEY);
  const kept = (text === null ? null : parseRecord(text)) as { key?: HostKey } | null;
  for (const handle of made) if (handle !== kept?.key?.handle) host.keys.forget(handle);
}

/**
 * Deletes those of the keys `handles` that the kept pairing does not name: what a run of the app that ended while it
 * was pairing left in the keychain. For the app's start, when no pairing is under way.
 */
export function forgetKeysOfNoPairing(host: Host, handles: readonly string[]): void {
  madeKeys.set(host, new Set(handles));
  forgetSpareKeys(host);
}

/** The parts of `SubtleCrypto` that `NasClient` never calls. */
const UNSUPPORTED = ['decrypt', 'deriveBits', 'deriveKey', 'digest', 'encrypt', 'importKey', 'unwrapKey', 'verify', 'wrapKey'] as const;

/**
 * `SubtleCrypto` over `Host.keys`, as far as `NasClient` uses it: `generateKey` (a P-256 pair held by the app),
 * `exportKey` of a new public key as a JWK, and `sign` (ECDSA SHA-256, raw r||s as WebCrypto gives it). Every other
 * method throws. `NasClient` forgets the pairing when `sign` throws, so a keychain that cannot be read just now gives an
 * empty signature, which `signedFetch` does not send.
 */
export function hostSubtle(host: Host): SubtleCrypto {
  const others = Object.fromEntries(
    UNSUPPORTED.map((method) => [
      method,
      () => {
        throw new Error(`SubtleCrypto.${method} is not supported here.`);
      },
    ]),
  );
  return {
    ...others,
    async generateKey() {
      const { handle, jwk } = host.keys.make();
      madeKeys.set(host, (madeKeys.get(host) ?? new Set()).add(handle));
      return keyPair(handle, jwk);
    },
    async exportKey(format: string, key: CryptoKey) {
      const { jwk } = key as unknown as HostKey;
      if (format !== 'jwk' || !jwk) throw new Error('SubtleCrypto.exportKey gives only a new public key, as a JWK.');
      return jwk;
    },
    async sign(_algorithm: unknown, key: CryptoKey, data: BufferSource) {
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      try {
        return new Uint8Array(host.keys.sign((key as unknown as HostKey).handle, bytes)).buffer;
      } catch (err) {
        if (err instanceof KeyUnreadableError) return new ArrayBuffer(0);
        throw err;
      }
    },
  } as unknown as SubtleCrypto;
}

/** `host.fetch`, which fails a sign-in that `hostSubtle` had no signature for in place of sending it. */
function signedFetch(host: Host): typeof fetch {
  return async (input, init) => {
    const { body } = init ?? {};
    if (String(input).endsWith('/session') && typeof body === 'string' && (JSON.parse(body) as { signature?: unknown }).signature === '') {
      // no TypeError, which would say that the NAS is out of reach
      throw new Error(KEYCHAIN_MESSAGE);
    }
    if (!String(input).split('?')[0]!.endsWith('/probe')) return host.fetch(input, init);
    // the speed check's own timing, for a television that reads a fast link as slow: figures only, never the address
    const started = Date.now();
    const res = await host.fetch(input, init);
    const answered = Date.now() - started;
    const read = res.arrayBuffer.bind(res);
    res.arrayBuffer = async () => {
      const bytes = await read();
      host.log(`speed check: answered after ${answered} ms, ${bytes.byteLength} bytes after ${Date.now() - started} ms`);
      return bytes;
    };
    return res;
  };
}

/** What a screen says of a failed request: the error's own words, but for a NAS that does not answer, whose site words speak of a browser. */
export function nasErrorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message === NAS_MESSAGES.unreachable ? NAS_LOST_MESSAGE : message;
}

/**
 * The site's NAS client on the app's network, keys and storage. There is no WebRTC here, so a NAS that only that would
 * reach is one with no route.
 */
export function makeNasClient(host: Host, rendezvousUrl: string | undefined): NasClient {
  return new NasClient({
    fetch: signedFetch(host),
    subtle: hostSubtle(host),
    store: hostNasStore(host),
    now: host.now,
    rendezvousUrl,
    isKey: isHostKey,
    openRtc: () => Promise.reject(new Error(NAS_MESSAGES.noRoute)),
  });
}
