// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NAS_MESSAGES } from '../../src/ui/nas/nas-client';
import { fakeHost } from './fake-host';
import { KeyUnreadableError, type Host } from './host';
import { forgetKeysOfNoPairing, forgetSpareKeys, hostNasStore, hostSubtle, KEYCHAIN_MESSAGE, makeNasClient } from './nas-host';

const BASE = 'https://nas.invalid/bluray/api/';
const CODE = 'K7QM-4XP2-R9TD';
const NAS_ID = 'n'.repeat(43);
const RENDEZVOUS = 'https://rendezvous.invalid';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A NAS (and a rendezvous lookup naming it) that pairs one device and checks its signed challenge. */
function fakeNas() {
  let publicKeyJwk: JsonWebKey | undefined;
  const verified: boolean[] = [];
  const fetch = (async (input: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    if (input === `${RENDEZVOUS}/codes/lookup`) return Response.json({ nasId: 'nas1', routes: { https: BASE, webrtc: { nasId: NAS_ID } } });
    if (input === `${BASE}health`) return Response.json({ ok: true });
    if (input === `${BASE}pair/redeem`) {
      publicKeyJwk = (JSON.parse(String(init!.body)) as { publicKeyJwk: JsonWebKey }).publicKeyJwk;
      return Response.json({ deviceId: 'device-1', owner: true, personName: 'Robin' });
    }
    if (input === `${BASE}session/challenge`) return Response.json({ challenge: 'challenge-1' });
    if (input === `${BASE}session`) {
      const key = await crypto.subtle.importKey('jwk', publicKeyJwk!, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      const signature = Buffer.from(body.signature, 'base64url');
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, new TextEncoder().encode(body.challenge));
      verified.push(ok);
      return ok ? Response.json({ token: 'token-1', expiresAt: 1_800_003_600_000 }) : new Response(null, { status: 401 });
    }
    // the client asks `me` for a signalling ticket once a session starts
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, verified };
}

/** What a bare JavaScript context leaves out: no `CryptoKey`, and no digest of its own. */
function bare(): void {
  vi.stubGlobal('CryptoKey', undefined);
  vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValue(new Error('no subtle here'));
}

describe('the NAS client on the app', () => {
  it('pairs, keeps the pairing with its key as a handle, and a second client signs in with it', async () => {
    bare();
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const nas = fakeNas();
    const app = fakeHost({ fetch: nas.fetch });
    await makeNasClient(app.host, RENDEZVOUS).pair(CODE, app.host.deviceName);
    expect(digest).not.toHaveBeenCalled();
    digest.mockRestore();

    const [handle] = app.keyHandles();
    expect(JSON.parse(app.kept.get('pairing')!)).toEqual({
      base: BASE,
      nasId: NAS_ID,
      deviceId: 'device-1',
      deviceName: 'Bedroom TV',
      personName: 'Robin',
      owner: true,
      key: { handle },
    });

    const second = makeNasClient(app.host, RENDEZVOUS);
    expect(await second.pairing()).toMatchObject({ deviceId: 'device-1', deviceName: 'Bedroom TV' });
    expect((await second.session()).token).toBe('token-1');
    expect(nas.verified).toEqual([true]);
  });

  it('forgets the key with the pairing', async () => {
    const app = fakeHost({ fetch: fakeNas().fetch });
    const client = makeNasClient(app.host, undefined);
    await client.pair(CODE, app.host.deviceName, { nas: BASE });
    await client.forget();
    expect(app.kept.size).toBe(0);
    expect(app.keyHandles()).toEqual([]);
  });

  it('forgets the key a new pairing replaces, and keeps the one an update keeps', async () => {
    const app = fakeHost({ fetch: fakeNas().fetch });
    const client = makeNasClient(app.host, undefined);
    await client.pair(CODE, app.host.deviceName, { nas: BASE });
    const store = hostNasStore(app.host);
    const first = (await store.get())!;
    await store.put({ ...first, personName: 'Sam' });
    const kept = app.keyHandles();
    expect(kept).toHaveLength(1);
    await client.pair(CODE, app.host.deviceName, { nas: BASE });
    expect(app.keyHandles()).toHaveLength(1);
    expect(app.keyHandles()).not.toEqual(kept);
  });

  /** A paired client on a new start of the app, whose keychain answers a request to sign with `refusal` while it is set. */
  async function paired() {
    const nas = fakeNas();
    const app = fakeHost({ fetch: nas.fetch });
    await makeNasClient(app.host, undefined).pair(CODE, app.host.deviceName, { nas: BASE });
    const state: { refusal: Error | null } = { refusal: null };
    const keys: Host['keys'] = {
      ...app.host.keys,
      sign(handle, data) {
        if (state.refusal) throw state.refusal;
        return app.host.keys.sign(handle, data);
      },
    };
    const client = makeNasClient({ ...app.host, keys }, undefined);
    const events: string[] = [];
    client.onUnpaired(() => events.push('unpaired'));
    client.onPairingChange(() => events.push('changed'));
    return { nas, app, client, state, events };
  }

  it('keeps the pairing when the keychain cannot be read, sends nothing signed, and signs in once it can', async () => {
    const { nas, app, client, state, events } = await paired();
    const [handle] = app.keyHandles();
    state.refusal = new KeyUnreadableError();
    await expect(client.session()).rejects.toThrow(KEYCHAIN_MESSAGE);
    await expect(client.session()).rejects.toThrow(KEYCHAIN_MESSAGE);
    expect(nas.verified).toEqual([]);
    expect(events).toEqual([]);
    expect(JSON.parse(app.kept.get('pairing')!)).toMatchObject({ key: { handle } });
    expect(app.keyHandles()).toEqual([handle]);
    state.refusal = null;
    expect((await client.session()).token).toBe('token-1');
    expect(nas.verified).toEqual([true]);
  });

  it('forgets a pairing whose key is gone from the keychain', async () => {
    const { app, client, state, events } = await paired();
    state.refusal = new Error('no such key');
    await expect(client.session()).rejects.toThrow(NAS_MESSAGES.unpaired);
    expect(events).toContain('unpaired');
    expect(app.kept.has('pairing')).toBe(false);
  });

  it('says there is no route where only WebRTC would do, with no digest to hash the code', async () => {
    bare();
    vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new TypeError('no subtle here'));
    const app = fakeHost({
      fetch: (async (input: string) =>
        input === `${RENDEZVOUS}/codes/lookup`
          ? Response.json({ nasId: 'nas1', routes: { webrtc: { nasId: NAS_ID } } })
          : new Response(null, { status: 404 })) as typeof globalThis.fetch,
    });
    await expect(makeNasClient(app.host, RENDEZVOUS).pair(CODE, app.host.deviceName)).rejects.toThrow(NAS_MESSAGES.noRoute);
    expect(app.kept.size).toBe(0);
  });

  it.each(['{', 'null'])('reads the damaged record %s as not paired, and pairs again over it', async (text) => {
    const app = fakeHost({ fetch: fakeNas().fetch });
    app.kept.set('pairing', text);
    const client = makeNasClient(app.host, undefined);
    expect(await client.pairing()).toBeNull();
    await client.forget();
    expect(app.kept.size).toBe(0);
    app.kept.set('pairing', text);
    const again = makeNasClient(app.host, undefined);
    await again.pair(CODE, app.host.deviceName, { nas: BASE });
    expect(await makeNasClient(app.host, undefined).pairing()).toMatchObject({ deviceId: 'device-1' });
  });

  it('keeps the old key when the new record cannot be written', async () => {
    let full = false;
    const records = fakeHost().host.keep;
    const app = fakeHost({
      fetch: fakeNas().fetch,
      keep: {
        get: records.get,
        set: (key, value) => {
          if (full) throw new Error('disk full');
          records.set(key, value);
        },
      },
    });
    await makeNasClient(app.host, undefined).pair(CODE, app.host.deviceName, { nas: BASE });
    const [old] = app.keyHandles();
    full = true;
    await expect(makeNasClient(app.host, undefined).pair(CODE, app.host.deviceName, { nas: BASE })).rejects.toThrow('disk full');
    expect(app.keyHandles()).toContain(old);
    expect(JSON.parse(records.get('pairing')!)).toMatchObject({ key: { handle: old } });
  });

  it('clears a kept record that has no key handle', async () => {
    const app = fakeHost();
    app.kept.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Bedroom TV', owner: true }));
    expect(await makeNasClient(app.host, undefined).pairing()).toBeNull();
    expect(app.kept.size).toBe(0);
  });
});

describe('forgetSpareKeys', () => {
  it('forgets the key of a pairing that could not be written, and keeps the kept one', async () => {
    let full = false;
    const records = fakeHost().host.keep;
    const app = fakeHost({
      fetch: fakeNas().fetch,
      keep: {
        get: records.get,
        set: (key, value) => {
          if (full) throw new Error('disk full');
          records.set(key, value);
        },
      },
    });
    const client = makeNasClient(app.host, undefined);
    await client.pair(CODE, app.host.deviceName, { nas: BASE });
    const old = app.keyHandles();
    forgetSpareKeys(app.host);
    expect(app.keyHandles()).toEqual(old);
    full = true;
    await expect(client.pair(CODE, app.host.deviceName, { nas: BASE })).rejects.toThrow('disk full');
    expect(app.keyHandles()).toHaveLength(2);
    forgetSpareKeys(app.host);
    expect(app.keyHandles()).toEqual(old);
  });
});

describe('forgetKeysOfNoPairing', () => {
  it('keeps only the key the kept pairing names', () => {
    const { host, keyHandles } = fakeHost();
    const [one, two] = [host.keys.make().handle, host.keys.make().handle];
    host.keep.set('pairing', JSON.stringify({ key: { handle: two } }));
    forgetKeysOfNoPairing(host, [one, two]);
    expect(keyHandles()).toEqual([two]);
    host.keep.set('pairing', null);
    forgetKeysOfNoPairing(host, [two]);
    expect(keyHandles()).toEqual([]);
  });
});

describe('hostSubtle', () => {
  it('does only what the NAS client asks of it, and names what it does not', () => {
    const subtle = hostSubtle(fakeHost().host);
    for (const method of ['digest', 'encrypt', 'decrypt', 'verify', 'deriveKey', 'deriveBits', 'importKey', 'wrapKey', 'unwrapKey'] as const) {
      expect(() => (subtle[method] as () => unknown)()).toThrow(method);
    }
  });
});
