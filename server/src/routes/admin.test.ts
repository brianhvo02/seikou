import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { appHandlers } from '../app';
import { Auth, INVITE_TTL_MS } from '../auth';
import type { PersonRef } from '../auth';
import { BdjStore } from '../bdj-store';
import { codeHash } from '../codes';
import type { CodeRegistrar } from '../codes';
import { createServer } from '../http';
import { Library } from '../library';
import { RelayState } from '../rtc/relay';
import { Store } from '../store';
import { writeTar } from '../tar';
import { ArtCache } from '@seikou/titles/art';
import { OwnerStore } from '@seikou/titles/owner-store';
import type { TmdbSeason, TmdbSeasonIndex } from '@seikou/titles/season-labels';
import type { Entry, MetadataSource } from '@seikou/titles/sources';
import type { DiscFilms, DiscListings, TitleDetail } from '@seikou/nas/nas-api';
import type { DiscEvidence } from '../titles/evidence';
import { TitleService } from '../titles/service';
import type { EncodeIndex } from '../encodes/index-store';
import { FansubState } from '../fansubs/state';
import { PlaybackStore } from '../playback-store';
import type { FansubRouteOptions } from './fansubs';

// Every name here is made up.

const MINUTE = 60_000;
const SCOPE = 'persistent/0a1b2c3d';

let tmp: string;
let clock: number;
let base = '';
let close: (() => void) | undefined;
let auth: Auth;
let store: BdjStore;
let relay: RelayState;
let registrar: { registerCode: Mock<CodeRegistrar['registerCode']>; unregisterCode: Mock<CodeRegistrar['unregisterCode']> };

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'admin-routes-'));
  clock = 1_800_000_000_000;
  const data = join(tmp, 'data');
  auth = new Auth(new Store(data), () => clock);
  store = new BdjStore(data);
  relay = new RelayState(data, () => clock);
  registrar = { registerCode: vi.fn(async () => {}), unregisterCode: vi.fn(async () => {}) };
  const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
  const server = createServer(appHandlers({ auth, library, bdjStore: store, registrar, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/' }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    server.close();
    server.closeAllConnections();
  };
});
afterEach(() => {
  close?.();
  rmSync(tmp, { recursive: true, force: true });
});

async function deviceKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const sign = async (text: string): Promise<string> =>
    Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(text))).toString('base64url');
  return { jwk, sign };
}

const send = (method: string, path: string, token: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const post = (path: string, body: unknown): Promise<Response> =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Redeems `code` over HTTP and starts a session: the redeem answer and a token. */
async function redeem(code: string, deviceName: string): Promise<{ redeemed: Record<string, unknown>; token: string }> {
  const { jwk, sign } = await deviceKey();
  const res = await post('/api/pair/redeem', { code, deviceName, publicKeyJwk: jwk });
  expect(res.status).toBe(200);
  const redeemed = (await res.json()) as Record<string, unknown>;
  const deviceId = redeemed.deviceId as string;
  const { challenge } = (await (await post('/api/session/challenge', { deviceId })).json()) as { challenge: string };
  const { token } = (await (await post('/api/session', { deviceId, challenge, signature: await sign(challenge) })).json()) as { token: string };
  return { redeemed, token };
}

async function paired(ref: PersonRef, deviceName: string): Promise<string> {
  return (await redeem(auth.createCode(ref).code, deviceName)).token;
}

const ownerToken = (): Promise<string> => paired({ personId: auth.firstOwnerPerson().id }, 'Mac');

interface PersonView {
  id: string;
  name: string;
  owner: boolean;
  createdAt: number;
  savedBytes: number;
  devices: { id: string; name: string; pairedAt: number; lastSeen: number; lastRoute?: string }[];
}

describe('admin people', () => {
  it('creates, lists, renames, makes owner and removes people', async () => {
    const owner = await ownerToken();
    const created = await send('POST', '/api/admin/people', owner, { name: ' Mika ' });
    expect(created.status).toBe(201);
    const mika = (await created.json()) as PersonView;
    expect(mika).toEqual({ id: expect.any(String), name: 'Mika', owner: false, createdAt: clock, savedBytes: 0, devices: [] });

    const list = (await (await send('GET', '/api/admin/people', owner)).json()) as { people: PersonView[] };
    expect(list.people.map((p) => [p.name, p.owner, p.devices.map((d) => d.name)])).toEqual([
      ['Owner', true, ['Mac']],
      ['Mika', false, []],
    ]);
    expect(Object.keys(list.people[0]!.devices[0]!).sort()).toEqual(['id', 'lastRoute', 'lastSeen', 'name', 'pairedAt']);

    const renamed = await send('PATCH', `/api/admin/people/${mika.id}`, owner, { name: 'Mika R', owner: true });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ id: mika.id, name: 'Mika R', owner: true });

    expect((await send('DELETE', `/api/admin/people/${mika.id}`, owner)).status).toBe(204);
    expect((await send('DELETE', `/api/admin/people/${mika.id}`, owner)).status).toBe(404);
    expect((await send('PATCH', `/api/admin/people/${mika.id}`, owner, { name: 'x' })).status).toBe(404);
  });

  it('refuses bad bodies with 400', async () => {
    const owner = await ownerToken();
    const [person] = auth.people();
    for (const body of [{}, { name: '' }, { name: 'x'.repeat(101) }, { name: 'Mika', owner: 'yes' }, { name: 'Mika', extra: 1 }]) {
      expect((await send('POST', '/api/admin/people', owner, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [{}, { name: '  ' }, { owner: 1 }, { colour: 'red' }]) {
      expect((await send('PATCH', `/api/admin/people/${person!.id}`, owner, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('answers 409 last-owner to unmaking, removing, moving off or revoking the last owner', async () => {
    const owner = await ownerToken();
    const ownerPerson = auth.firstOwnerPerson();
    const mika = auth.createPerson('Mika', false);
    const [mac] = auth.devices();
    const conflicts = [
      await send('PATCH', `/api/admin/people/${ownerPerson.id}`, owner, { owner: false }),
      await send('DELETE', `/api/admin/people/${ownerPerson.id}`, owner),
      await send('PATCH', `/api/admin/devices/${mac!.id}`, owner, { personId: mika.id }),
      await send('DELETE', `/api/admin/devices/${mac!.id}`, owner),
    ];
    for (const res of conflicts) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'last-owner' });
    }
  });

  it('moves a device to another person', async () => {
    const owner = await ownerToken();
    const phone = await paired({ newPerson: { name: 'Den TV', owner: false } }, 'Phone');
    const mika = auth.createPerson('Mika', false);
    const device = auth.devices().find((d) => d.name === 'Phone')!;
    expect((await send('PATCH', `/api/admin/devices/${device.id}`, owner, { personId: mika.id })).status).toBe(204);
    expect(auth.devices().find((d) => d.id === device.id)?.personName).toBe('Mika');
    expect((await send('GET', '/api/library', phone)).status).toBe(200);
    expect((await send('PATCH', `/api/admin/devices/nope`, owner, { personId: mika.id })).status).toBe(404);
    expect((await send('PATCH', `/api/admin/devices/${device.id}`, owner, { personId: 'nope' })).status).toBe(404);
    expect((await send('PATCH', `/api/admin/devices/${device.id}`, owner, { person: mika.id })).status).toBe(400);
  });

  it('lists devices with their person', async () => {
    const owner = await ownerToken();
    const { devices } = (await (await send('GET', '/api/admin/devices', owner)).json()) as { devices: Record<string, unknown>[] };
    expect(devices).toEqual([
      { id: expect.any(String), name: 'Mac', owner: true, personId: auth.firstOwnerPerson().id, personName: 'Owner', pairedAt: clock, lastSeen: clock },
    ]);
  });

  it('answers 403 to a guest on every people route', async () => {
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    const calls: [string, string, unknown?][] = [
      ['GET', '/api/admin/people'],
      ['POST', '/api/admin/people', { name: 'x' }],
      ['PATCH', '/api/admin/people/x', { name: 'x' }],
      ['DELETE', '/api/admin/people/x'],
      ['DELETE', '/api/admin/people/x/saved-data'],
      ['PATCH', '/api/admin/devices/x', { personId: 'x' }],
    ];
    for (const [method, path, body] of calls) expect((await send(method, path, guest, body)).status, `${method} ${path}`).toBe(403);
  });

  it('shows and clears saved data, and removing a person clears it', async () => {
    const owner = await ownerToken();
    const mikaToken = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    const mika = auth.people().find((p) => p.name === 'Mika')!;
    const tar = writeTar([{ path: 'save', data: Buffer.from('level 3'), mtime: 1 }]);
    const put = await fetch(`${base}/api/bdj-store/${SCOPE}`, { method: 'PUT', headers: { Authorization: `Bearer ${mikaToken}`, 'If-None-Match': '*' }, body: tar });
    expect(put.status).toBe(200);

    const savedBytes = async (): Promise<number> =>
      ((await (await send('GET', '/api/admin/people', owner)).json()) as { people: PersonView[] }).people.find((p) => p.id === mika.id)!.savedBytes;
    expect(await savedBytes()).toBe(tar.length);
    expect((await send('DELETE', `/api/admin/people/${mika.id}/saved-data`, owner)).status).toBe(204);
    expect(await savedBytes()).toBe(0);
    expect((await send('DELETE', '/api/admin/people/nope/saved-data', owner)).status).toBe(404);

    await fetch(`${base}/api/bdj-store/${SCOPE}`, { method: 'PUT', headers: { Authorization: `Bearer ${mikaToken}`, 'If-None-Match': '*' }, body: tar });
    expect(store.usage(mika.id)).toBe(tar.length);
    expect((await send('DELETE', `/api/admin/people/${mika.id}`, owner)).status).toBe(204);
    expect(store.usage(mika.id)).toBe(0);
  });

  it("locks a removed person's devices out of bdj-store and the library", async () => {
    const owner = await ownerToken();
    const mikaToken = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    const mika = auth.people().find((p) => p.name === 'Mika')!;
    expect((await send('GET', `/api/bdj-store/${SCOPE}`, mikaToken)).status).toBe(200);
    expect((await send('GET', '/api/library', mikaToken)).status).toBe(200);
    expect((await send('DELETE', `/api/admin/people/${mika.id}`, owner)).status).toBe(204);
    expect((await send('GET', `/api/bdj-store/${SCOPE}`, mikaToken)).status).toBe(401);
    expect((await send('GET', '/api/library', mikaToken)).status).toBe(401);
    expect((await fetch(`${base}/api/library?t=${encodeURIComponent(mikaToken)}`)).status).toBe(401);
  });
});

describe('admin codes', () => {
  it('mints a code for an existing person, and one that makes a new person', async () => {
    const owner = await ownerToken();
    const ownerPerson = auth.firstOwnerPerson();
    const res = await send('POST', '/api/admin/codes', owner, { personId: ownerPerson.id });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      code: expect.stringMatching(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/), link: expect.any(String), expiresAt: clock + 10 * MINUTE,
      rendezvous: true, personId: ownerPerson.id, personName: 'Owner', invite: false,
    });
    expect(registrar.registerCode).toHaveBeenLastCalledWith(expect.any(String), { https: 'https://nas.example/bluray/api/' }, clock + 10 * MINUTE);

    const invite = (await (await send('POST', '/api/admin/codes', owner, { newPerson: { name: 'Mika', owner: false }, invite: true })).json()) as Record<string, unknown>;
    expect(invite).toMatchObject({ personName: 'Mika', invite: true, expiresAt: clock + INVITE_TTL_MS });
    expect(invite.expiresAt).toBe(clock + 3 * 24 * 60 * MINUTE);
    expect(registrar.registerCode).toHaveBeenLastCalledWith(expect.any(String), expect.anything(), clock + INVITE_TTL_MS);
    const mika = auth.people().find((p) => p.name === 'Mika')!;
    expect(invite.personId).toBe(mika.id);

    const { codes } = (await (await send('GET', '/api/admin/codes', owner)).json()) as { codes: Record<string, unknown>[] };
    expect(codes).toEqual([
      { id: expect.any(String), personId: ownerPerson.id, personName: 'Owner', invite: false, expiresAt: clock + 10 * MINUTE },
      { id: expect.any(String), personId: mika.id, personName: 'Mika', invite: true, expiresAt: clock + INVITE_TTL_MS },
    ]);
  });

  it('unregisters a code from the rendezvous when it is spent, deleted, or goes with its person', async () => {
    const owner = await ownerToken();
    // the owner's own pairing spent a code
    expect(registrar.unregisterCode).toHaveBeenCalledTimes(1);

    const mint = async (body: unknown): Promise<{ code: string }> => (await (await send('POST', '/api/admin/codes', owner, body)).json()) as { code: string };
    const spent = await mint({ newPerson: { name: 'Mika', owner: false } });
    await redeem(spent.code, 'Phone');
    expect(registrar.unregisterCode).toHaveBeenLastCalledWith(codeHash(spent.code));

    const withdrawn = await mint({ newPerson: { name: 'Den', owner: false }, invite: true });
    const { codes } = (await (await send('GET', '/api/admin/codes', owner)).json()) as { codes: { id: string }[] };
    expect((await send('DELETE', `/api/admin/codes/${codes[0]!.id}`, owner)).status).toBe(204);
    expect(registrar.unregisterCode).toHaveBeenLastCalledWith(codeHash(withdrawn.code));

    const sora = await mint({ newPerson: { name: 'Sora', owner: false }, invite: true });
    const soraId = auth.people().find((p) => p.name === 'Sora')!.id;
    expect((await send('DELETE', `/api/admin/people/${soraId}`, owner)).status).toBe(204);
    expect(registrar.unregisterCode).toHaveBeenLastCalledWith(codeHash(sora.code));
    expect(registrar.unregisterCode).toHaveBeenCalledTimes(4);
  });

  it('logs a failed unregistration and still answers', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    registrar.unregisterCode.mockRejectedValue(new Error('down'));
    const owner = await ownerToken();
    const { code } = (await (await send('POST', '/api/admin/codes', owner, { newPerson: { name: 'Mika', owner: false } })).json()) as { code: string };
    await redeem(code, 'Phone');
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith('rendezvous unregistration failed', expect.objectContaining({ message: 'down' })));
    errors.mockRestore();
  });

  it('refuses a bad body or an unknown person', async () => {
    const owner = await ownerToken();
    expect((await send('POST', '/api/admin/codes', owner, { personId: 'nope' })).status).toBe(404);
    for (const body of [
      {},
      { owner: true },
      { personId: 1 },
      { personId: 'x', newPerson: { name: 'Mika', owner: false } },
      { newPerson: { name: 'Mika' } },
      { newPerson: { name: '', owner: false } },
      { personId: auth.firstOwnerPerson().id, invite: 'yes' },
    ]) {
      expect((await send('POST', '/api/admin/codes', owner, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("pairs a device to the code's person, and redeem names it", async () => {
    const owner = await ownerToken();
    const { code } = (await (await send('POST', '/api/admin/codes', owner, { newPerson: { name: 'Mika', owner: false } })).json()) as { code: string };
    const { redeemed } = await redeem(code, 'Phone');
    const mika = auth.people().find((p) => p.name === 'Mika')!;
    expect(redeemed).toEqual({ deviceId: expect.any(String), owner: false, personId: mika.id, personName: 'Mika', signalTicket: null });
  });

  it('prunes people made for codes that were never used, once the codes are gone', async () => {
    const owner = await ownerToken();
    await send('POST', '/api/admin/codes', owner, { newPerson: { name: 'Mika', owner: false } });
    await send('POST', '/api/admin/codes', owner, { newPerson: { name: 'Den', owner: false }, invite: true });
    const kept = auth.createPerson('Sora', false);
    const names = async (): Promise<string[]> =>
      ((await (await send('GET', '/api/admin/people', owner)).json()) as { people: PersonView[] }).people.map((p) => p.name);
    expect(await names()).toEqual(['Owner', 'Mika', 'Den', 'Sora']);
    clock += 10 * MINUTE;
    expect(await names()).toEqual(['Owner', 'Den', 'Sora']);
    clock += INVITE_TTL_MS;
    // the session has expired too: pair the owner again
    const later = await ownerToken();
    const { codes } = (await (await send('GET', '/api/admin/codes', later)).json()) as { codes: unknown[] };
    expect(codes).toEqual([]);
    expect(auth.people().map((p) => p.name)).toEqual(['Owner', 'Sora']);
    expect(kept.id).toBe(auth.people()[1]!.id);
  });
});

describe('admin relay', () => {
  it('shows the switch, paid use and usage, and changes them', async () => {
    const owner = await ownerToken();
    const shown = await send('GET', '/api/admin/relay', owner);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({ enabled: false, allowPaid: false, usage: { usedBytes: 0, freeBytes: 1e12, resetsOn: '2027-02-01' } });

    const on = await send('PUT', '/api/admin/relay', owner, { enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ enabled: true, allowPaid: false });
    relay.addBytes(1234);
    const paid = await send('PUT', '/api/admin/relay', owner, { allowPaid: true });
    expect(await paid.json()).toEqual({ enabled: true, allowPaid: true, usage: { usedBytes: 1234, freeBytes: 1e12, resetsOn: '2027-02-01' } });
    expect(relay.settings()).toEqual({ enabled: true, allowPaid: true });
  });

  it('refuses bad bodies with 400', async () => {
    const owner = await ownerToken();
    for (const body of [{}, { enabled: 'yes' }, { allowPaid: 1 }, { enabled: true, extra: 1 }, []]) {
      expect((await send('PUT', '/api/admin/relay', owner, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(relay.settings()).toEqual({ enabled: false, allowPaid: false });
  });

  it('answers 403 to a guest', async () => {
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    expect((await send('GET', '/api/admin/relay', guest)).status).toBe(403);
    expect((await send('PUT', '/api/admin/relay', guest, { enabled: true })).status).toBe(403);
    expect(relay.settings().enabled).toBe(false);
  });
});

describe('admin encoding', () => {
  it('GET admin/encoding names the person, device, disc and level of each viewing, owners only', async () => {
    const data = join(tmp, 'data2');
    const root = join(tmp, 'root');
    cpSync(join(import.meta.dirname, '../../../fixtures/synthetic/disc-levels'), join(root, 'Starfall Wanderer Vol 1'), { recursive: true });
    const lib = new Library([{ name: 'mediaA', dir: root }], join(data, 'library.json'), { scanPauseMs: 0, now: () => Date.now() + 3_600_001 });
    await lib.scan();
    const discId = lib.list('mediaA')!.discs[0]!.id;
    const owner = await ownerToken();
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    const ownerDevice = auth.verify(owner)!;
    const levels = { encodingNow: () => [{ deviceId: ownerDevice.id, discId, level: 'h264-1080', audio: 1, codec: 'h264', gpuShare: 0.164 }] };
    const server = createServer(appHandlers({ auth, library: lib, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', levels: levels as never }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/encoding`;
    try {
      expect((await fetch(url, { headers: { Authorization: `Bearer ${guest}` } })).status).toBe(403);
      const res = await fetch(url, { headers: { Authorization: `Bearer ${owner}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        encoding: [{ personName: 'Owner', deviceName: 'Mac', discName: 'Starfall Wanderer Vol 1', level: 'h264-1080', label: '1080p', gpuPercent: 16 }],
      });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it('GET admin/encoding is 404 without a levels backend', async () => {
    const owner = await ownerToken();
    expect((await send('GET', '/api/admin/encoding', owner)).status).toBe(404);
  });
});

describe('admin drives', () => {
  it('lists the drives, forgets a missing one\'s discs and refuses one that is there, owners only', async () => {
    const data = join(tmp, 'data2');
    const a = join(tmp, 'drive-a');
    const b = join(tmp, 'drive-b');
    cpSync(join(import.meta.dirname, '../../../fixtures/synthetic/disc1'), join(a, 'Starfall Wanderer Vol 1'), { recursive: true });
    cpSync(join(import.meta.dirname, '../../../fixtures/synthetic/disc1'), join(b, 'Lantern Road Vol 1'), { recursive: true });
    const lib = new Library([{ name: 'mediaA', dir: a }, { name: 'media B', dir: b }], join(data, 'library.json'), { scanPauseMs: 0, now: () => Date.now() + 3_600_001 });
    await lib.scan();
    const owner = await ownerToken();
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    const server = createServer(appHandlers({ auth, library: lib, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/' }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/drives`;
    const call = (method: string, path: string, token: string) => fetch(`${at}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
    try {
      expect((await call('GET', '', guest)).status).toBe(403);
      expect((await call('POST', '/media%20B/forget', guest)).status).toBe(403);
      const listed = await call('GET', '', owner);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({
        drives: [
          { name: 'mediaA', discs: 1, missing: false },
          { name: 'media B', discs: 1, missing: false },
        ],
      });
      const present = await call('POST', '/media%20B/forget', owner);
      expect(present.status).toBe(409);
      expect(await present.json()).toMatchObject({ error: 'drive-present' });
      const unknown = await call('POST', '/mediaZ/forget', owner);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ error: 'unknown-drive' });

      rmSync(b, { recursive: true });
      await lib.scan();
      const forgot = await call('POST', '/media%20B/forget', owner);
      expect(forgot.status).toBe(200);
      expect(await forgot.json()).toEqual({
        drives: [
          { name: 'mediaA', discs: 1, missing: false },
          { name: 'media B', discs: 0, missing: true },
        ],
      });
      expect(lib.list('media B')).toBeNull();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe('admin season links', () => {
  const tv = (id: string, english: string, relations: [string, string, number][]): Entry => ({
    source: 'anilist', id, kind: 'series', format: 'TV', names: { english, romaji: null, native: null, synonyms: [] }, animation: true,
    year: 2022, episodes: 12, runtimeMin: null, seasons: [], poster: null, banner: null,
    relations: relations.map(([type, to, startDate]) => ({ type, id: to, format: 'TV', startDate })),
  });
  // Kiln Road has a disc filed: its second entry is mapped onto the first's TMDB season with no part marker (a
  // conflict), its last two agree on a split season. Tide Bell has no disc: its marker-only link isn't listed.
  const ENTRIES = [
    tv('anilist:990320', 'Kiln Road', [['SEQUEL', 'anilist:990321', 20210101]]),
    tv('anilist:990321', 'Kiln Road Season 2', [['PREQUEL', 'anilist:990320', 20200101], ['SEQUEL', 'anilist:990322', 20220101]]),
    tv('anilist:990322', 'Kiln Road Season 3', [['PREQUEL', 'anilist:990321', 20210101], ['SEQUEL', 'anilist:990323', 20230101]]),
    tv('anilist:990323', 'Kiln Road Season 3 Part 2', [['PREQUEL', 'anilist:990322', 20220101]]),
    tv('anilist:990301', 'Tide Bell', [['SEQUEL', 'anilist:990302', 20230101]]),
    tv('anilist:990302', 'Tide Bell Part 2', [['PREQUEL', 'anilist:990301', 20220101]]),
  ];
  const ROWS: Record<string, TmdbSeason> = {
    'anilist:990320': { tv: 9903, season: 1 }, 'anilist:990321': { tv: 9903, season: 1 },
    'anilist:990322': { tv: 9903, season: 2 }, 'anilist:990323': { tv: 9903, season: 2 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => ROWS[id] ?? null };
  const DISC: DiscEvidence = {
    discId: 'id:media1/Anime/Kiln Road/Vol.2', path: 'media1/Anime/Kiln Road/Vol.2', fingerprint: null, discTitles: [],
    segments: ['Anime', 'Kiln Road', 'Vol.2'], catalogueNumbers: [], playlists: [], dynamicRange: null, languages: null,
  };

  let service: TitleService;
  let owner: OwnerStore;
  let discs: DiscEvidence[] = [];
  let at = '';
  let stop: () => void = () => {};
  beforeEach(async () => {
    discs = [DISC];
    const data = join(tmp, 'data');
    const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
    vi.spyOn(library, 'evidence').mockImplementation(() => discs);
    const byId = new Map(ENTRIES.map((en) => [en.id, en]));
    const anilist: MetadataSource = { search: async () => [], entry: async (id) => byId.get(id) ?? null };
    owner = new OwnerStore(data);
    service = new TitleService({
      library, owner, dataDir: data, anilist, tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null,
      folderCover: async () => null, locateRelease: () => null, art: new ArtCache(join(data, 'art'), vi.fn()),
      now: () => clock, setTimer: () => () => {}, tmdbSeasons: () => MAPPING,
    });
    // both chains are held; only Kiln Road has a disc, filed as its second season
    await service.anilistPlace(990321);
    await service.anilistPlace(990302);
    owner.setChoice(DISC.discId, null, { kind: 'title', titleId: 'anilist:990320', season: 2, disc: null });
    service.rebuild();
    const server = createServer(appHandlers({ auth, library, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', titles: { service, owner } }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    stop = () => {
      server.close();
      server.closeAllConnections();
      service.close();
    };
  });
  afterEach(() => stop());

  const call = (method: string, path: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${at}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  const links = async (token: string): Promise<{ conflicts: unknown[]; decided: unknown[] }> => {
    const res = await call('GET', '/admin/season-links', token);
    expect(res.status).toBe(200);
    return res.json() as Promise<{ conflicts: unknown[]; decided: unknown[] }>;
  };
  const shown = async (token: string): Promise<unknown[]> =>
    ((await (await call('GET', '/titles/anilist%3A990320', token)).json()) as TitleDetail).seasons.map((s) => [s.number, s.seasonNumber, s.part]);
  const item = (prequel: [number, number | null], entry: [number, number | null], setting: 'part' | 'season' | null) => ({
    titleId: 'anilist:990320', titleName: 'Kiln Road',
    prequel: { id: 'anilist:990320', name: 'Kiln Road', label: { season: prequel[0], part: prequel[1] } },
    entry: { id: 'anilist:990321', name: 'Kiln Road Season 2', label: { season: entry[0], part: entry[1] } },
    tmdb: { prequel: { tv: 9903, season: 1 }, entry: { tv: 9903, season: 1 } },
    mapping: 'same', marker: null, owner: setting,
  });

  it('season-links lists only conflicts of series with filed discs', async () => {
    const t = await ownerToken();
    expect(await links(t)).toEqual({ conflicts: [item([1, null], [2, null], null)], decided: [] });
  });

  it('PUT season-links sets, clears and rebuilds', async () => {
    const t = await ownerToken();
    expect(await shown(t)).toEqual([[2, 2, null]]);
    expect((await call('PUT', '/admin/season-links/anilist:990321', t, { as: 'part' })).status).toBe(204);
    expect(owner.snapshot().seasonLinks.get('anilist:990321')).toBe('part');
    expect(await shown(t)).toEqual([[2, 1, 2]]);
    expect(await links(t)).toEqual({ conflicts: [], decided: [item([1, 1], [1, 2], 'part')] });
    expect((await call('PUT', '/admin/season-links/anilist%3A990321', t, { as: 'season' })).status).toBe(204);
    expect(await links(t)).toEqual({ conflicts: [], decided: [item([1, null], [2, null], 'season')] });
    expect((await call('PUT', '/admin/season-links/anilist:990321', t, { as: null })).status).toBe(204);
    expect(owner.snapshot().seasonLinks.has('anilist:990321')).toBe(false);
    expect(await shown(t)).toEqual([[2, 2, null]]);
    expect(await links(t)).toEqual({ conflicts: [item([1, null], [2, null], null)], decided: [] });
  });

  it('PUT rejects a bad body with 400', async () => {
    const t = await ownerToken();
    for (const body of [{ as: 'parts' }, {}, { as: 'part', more: 1 }, 'not json', ['part']]) {
      expect((await call('PUT', '/admin/season-links/anilist:990321', t, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const id of ['tmdb-tv:5', 'anilist:abc', 'anilist:0', '990321']) {
      expect((await call('PUT', `/admin/season-links/${encodeURIComponent(id)}`, t, { as: 'part' })).status, id).toBe(400);
    }
    expect(owner.snapshot().seasonLinks.size).toBe(0);
  });

  it('non-owner gets 403', async () => {
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    expect((await call('GET', '/admin/season-links', guest)).status).toBe(403);
    expect((await call('PUT', '/admin/season-links/anilist:990321', guest, { as: 'part' })).status).toBe(403);
    expect(owner.snapshot().seasonLinks.size).toBe(0);
  });
});

describe('admin series links', () => {
  const tv = (id: string, english: string, year: number, relations: [string, string, number][]): Entry => ({
    source: 'anilist', id, kind: 'series', format: 'TV', names: { english, romaji: null, native: null, synonyms: [] }, animation: true,
    year, episodes: 12, runtimeMin: null, seasons: [], poster: null, banner: null,
    relations: relations.map(([type, to, startDate]) => ({ type, id: to, format: 'TV', startDate })),
  });
  // Kiln Road's final season is followed on AniList by Tide Bell Academy, another show on TMDB (split by the rule);
  // Ash Gate's sequel is on another TMDB show under a related name (a signal, no split) but has no disc, so isn't listed
  const ENTRIES = [
    tv('anilist:500', 'Kiln Road', 2018, [['SEQUEL', 'anilist:501', 20190401]]),
    tv('anilist:501', 'Kiln Road Final', 2019, [['PREQUEL', 'anilist:500', 20180401], ['SEQUEL', 'anilist:600', 20200401]]),
    tv('anilist:600', 'Tide Bell Academy', 2020, [['PREQUEL', 'anilist:501', 20190401], ['SEQUEL', 'anilist:601', 20210401]]),
    tv('anilist:601', 'Tide Bell Academy 2nd Season', 2021, [['PREQUEL', 'anilist:600', 20200401]]),
    tv('anilist:700', 'Ash Gate', 2015, [['SEQUEL', 'anilist:701', 20160401]]),
    tv('anilist:701', 'Ash Gate Returns', 2016, [['PREQUEL', 'anilist:700', 20150401]]),
  ];
  const ROWS: Record<string, TmdbSeason> = {
    'anilist:500': { tv: 5000, season: 1 }, 'anilist:501': { tv: 5000, season: 2 },
    'anilist:600': { tv: 6000, season: 1 }, 'anilist:601': { tv: 6000, season: 2 },
    'anilist:700': { tv: 7000, season: 1 }, 'anilist:701': { tv: 7001, season: 1 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => ROWS[id] ?? null };
  const DISC: DiscEvidence = {
    discId: 'id:media1/Anime/Tide Bell Academy/Vol.1', path: 'media1/Anime/Tide Bell Academy/Vol.1', fingerprint: null, discTitles: [],
    segments: ['Anime', 'Tide Bell Academy', 'Vol.1'], catalogueNumbers: [], playlists: [], dynamicRange: null, languages: null,
  };
  const KEY = 'anilist:501>anilist:600';

  let service: TitleService;
  let owner: OwnerStore;
  let discs: DiscEvidence[] = [];
  let at = '';
  let stop: () => void = () => {};
  beforeEach(async () => {
    discs = [DISC];
    const data = join(tmp, 'data');
    const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
    vi.spyOn(library, 'evidence').mockImplementation(() => discs);
    const byId = new Map(ENTRIES.map((en) => [en.id, en]));
    const anilist: MetadataSource = { search: async () => [], entry: async (id) => byId.get(id) ?? null };
    owner = new OwnerStore(data);
    service = new TitleService({
      library, owner, dataDir: data, anilist, tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null,
      folderCover: async () => null, locateRelease: () => null, art: new ArtCache(join(data, 'art'), vi.fn()),
      now: () => clock, setTimer: () => () => {}, tmdbSeasons: () => MAPPING,
    });
    // both chains are held; the disc is filed at Tide Bell Academy's raw place, 3 in Kiln Road's chain
    await service.anilistPlace(600);
    await service.anilistPlace(701);
    owner.setChoice(DISC.discId, null, { kind: 'title', titleId: 'anilist:500', season: 3, disc: null });
    service.rebuild();
    const server = createServer(appHandlers({ auth, library, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', titles: { service, owner } }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    stop = () => {
      server.close();
      server.closeAllConnections();
      service.close();
    };
  });
  afterEach(() => stop());

  const call = (method: string, path: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${at}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  const links = async (token: string): Promise<{ suggested: unknown[]; decided: unknown[] }> => {
    const res = await call('GET', '/admin/series-links', token);
    expect(res.status).toBe(200);
    return res.json() as Promise<{ suggested: unknown[]; decided: unknown[] }>;
  };
  const titleIds = async (token: string): Promise<string[]> =>
    ((await (await call('GET', '/titles', token)).json()) as { titles: { id: string }[] }).titles.map((t) => t.id).sort();
  const item = (split: boolean, setting: 'spin-off' | 'same-show' | null) => ({
    key: KEY,
    prequel: { id: 'anilist:501', name: 'Kiln Road Final', titleId: 'anilist:500', titleName: 'Kiln Road' },
    entry: { id: 'anilist:600', name: 'Tide Bell Academy', titleId: split ? 'anilist:600~split' : 'anilist:500', titleName: split ? 'Tide Bell Academy' : 'Kiln Road' },
    namesUnrelated: true, tmdbDifferent: true, reversedDates: false, gapYears: 1, split, owner: setting,
  });

  it('series-links lists suggestions with their signals', async () => {
    const t = await ownerToken();
    expect(await links(t)).toEqual({ suggested: [item(true, null)], decided: [] });
  });

  it('PUT sets, clears and rebuilds', async () => {
    const t = await ownerToken();
    expect(await titleIds(t)).toEqual(['anilist:600~split']);
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, { as: 'same-show' })).status).toBe(204);
    expect(owner.snapshot().seriesLinks.get(KEY)).toBe('same-show');
    expect(await titleIds(t)).toEqual(['anilist:500']);
    const joined = (await (await call('GET', '/titles/anilist%3A500', t)).json()) as TitleDetail;
    expect(joined.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:600#season', 3, 3]]);
    expect(await links(t)).toEqual({ suggested: [], decided: [item(false, 'same-show')] });
    expect((await call('PUT', `/admin/series-links/${KEY}`, t, { as: 'spin-off' })).status).toBe(204);
    expect(await links(t)).toEqual({ suggested: [], decided: [item(true, 'spin-off')] });
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, { as: null })).status).toBe(204);
    expect(owner.snapshot().seriesLinks.has(KEY)).toBe(false);
    expect(await titleIds(t)).toEqual(['anilist:600~split']);
    expect(await links(t)).toEqual({ suggested: [item(true, null)], decided: [] });
  });

  it('a choice naming the display id files the disc at its raw place', async () => {
    const t = await ownerToken();
    const res = await call('PUT', `/admin/discs/${encodeURIComponent(DISC.discId)}/choice`, t, { choice: { kind: 'title', titleId: 'anilist:600~split', season: 3, disc: null } });
    expect(res.status).toBe(204);
    const shown = (await (await call('GET', '/titles/anilist%3A600~split', t)).json()) as TitleDetail;
    expect(shown.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:600#season', 3, 1]]);
    // the display id is stored as the raw series; undone through same-show, it files the disc back in the series
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ titleId: 'anilist:500', season: 3 });
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, { as: 'same-show' })).status).toBe(204);
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ titleId: 'anilist:500', season: 3 });
    expect(await titleIds(t)).toEqual(['anilist:500']);
    const joined = (await (await call('GET', '/titles/anilist%3A500', t)).json()) as TitleDetail;
    expect(joined.seasons.map((s) => [s.id, s.number, s.seasonNumber])).toEqual([['anilist:600#season', 3, 3]]);
    expect(service.catalogue().unsorted.map((u) => u.discId)).not.toContain(DISC.discId);
  });

  it('a season listing naming the display id is stored as the raw series, as a choice is', async () => {
    const t = await ownerToken();
    const res = await call('PUT', `/admin/discs/${encodeURIComponent(DISC.discId)}/listings`, t, {
      listings: [{ titleId: 'anilist:600~split', season: 3, playlistId: null, episodes: null }, { titleId: 'anilist:600~split', season: null, playlistId: null, episodes: null }],
    });
    expect(res.status).toBe(200);
    // with no season the id itself says which part holds the disc, so it is kept as sent
    expect(owner.snapshot().discListings!.get(DISC.discId)!.map((l) => [l.titleId, l.season])).toEqual([['anilist:500', 3], ['anilist:600~split', null]]);
  });

  it('a title choice may carry an edition, and a malformed one is refused', async () => {
    const t = await ownerToken();
    const put = (edition: unknown) => call('PUT', `/admin/discs/${encodeURIComponent(DISC.discId)}/choice`, t, { choice: { kind: 'title', titleId: 'anilist:601', season: 1, disc: 1, edition } });
    const tag = { key: 'abc123def', region: 'JP', label: 'Paper Kite box' };
    expect((await put(tag)).status).toBe(204);
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ kind: 'title', edition: tag });
    for (const bad of [{ key: '' }, { key: 'a b' }, { key: 'k', region: 'jp' }, { key: 'k', label: 'x'.repeat(201) }, { key: 'k', other: 1 }, 'k', null]) {
      expect((await put(bad)).status).toBe(400);
    }
  });

  it('applying a choice to the group copies its edition to the other discs', async () => {
    const t = await ownerToken();
    const other: DiscEvidence = { ...DISC, discId: DISC.discId.replace('Vol.1', 'Vol.2'), path: DISC.path.replace('Vol.1', 'Vol.2'), segments: DISC.segments.map((x) => x.replace('Vol.1', 'Vol.2')) };
    discs = [DISC, other];
    const tag = { key: 'paper-kite-box', region: 'US' };
    const res = await call('PUT', `/admin/discs/${encodeURIComponent(DISC.discId)}/choice`, t, { choice: { kind: 'title', titleId: 'anilist:990320', season: 1, disc: 1, edition: tag }, applyToGroup: true });
    expect(await res.json()).toEqual({ skipped: [] });
    expect(owner.snapshot().choices.get(other.discId)).toMatchObject({ kind: 'title', disc: 2, edition: tag });
  });

  it('a display id is stored as the raw series, even with no title behind it', async () => {
    const t = await ownerToken();
    // joined, so anilist:600~split names no title; its root member's series is still Kiln Road
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, { as: 'same-show' })).status).toBe(204);
    expect(service.catalogue().detail('anilist:600~split')).toBeNull();
    const put = (choice: unknown) => call('PUT', `/admin/discs/${encodeURIComponent(DISC.discId)}/choice`, t, { choice });
    expect((await put({ kind: 'title', titleId: 'anilist:600~split', season: 4, disc: null })).status).toBe(204);
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ kind: 'title', titleId: 'anilist:500', season: 4 });
    // with no season the id itself says which part holds the disc, so it is kept as sent
    expect((await put({ kind: 'extras', titleId: 'anilist:600~split', season: null })).status).toBe(204);
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ kind: 'extras', titleId: 'anilist:600~split' });
    // other ids are stored as they are
    expect((await put({ kind: 'title', titleId: 'anilist:601', season: 4, disc: null })).status).toBe(204);
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ titleId: 'anilist:601' });
  });

  it('extras of a spin-off stay in the spin-off, and resolve to the kept title once the split is undone', async () => {
    const t = await ownerToken();
    const put = (choice: unknown) => call('PUT', `/admin/discs/${encodeURIComponent(DISC.discId)}/choice`, t, { choice });
    expect((await put({ kind: 'extras', titleId: 'anilist:600~split', season: null })).status).toBe(204);
    expect(owner.snapshot().choices.get(DISC.discId)).toMatchObject({ kind: 'extras', titleId: 'anilist:600~split', season: null });
    const extrasOf = (id: string): string[] => service.catalogue().detail(id)?.extras.flatMap((e) => e.copies.map((c) => c.discId)) ?? [];
    expect(extrasOf('anilist:600~split')).toContain(DISC.discId);
    expect(service.catalogue().detail('anilist:500')).toBeNull();
    expect(service.catalogue().unsorted.map((u) => u.discId)).not.toContain(DISC.discId);
    // undone, the stored ~split choice still files the disc, in the title that kept the id
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, { as: 'same-show' })).status).toBe(204);
    expect(service.catalogue().detail('anilist:600~split')).toBeNull();
    expect(extrasOf('anilist:500')).toContain(DISC.discId);
    expect(service.catalogue().unsorted.map((u) => u.discId)).not.toContain(DISC.discId);
  });

  it('PUT rejects a bad key with 400', async () => {
    const t = await ownerToken();
    for (const body of [{ as: 'spinoff' }, {}, { as: 'spin-off', more: 1 }, 'not json', ['spin-off']]) {
      expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const key of ['anilist:600', 'anilist:501>tmdb-tv:5', 'anilist:0>anilist:600', '501>600', 'anilist:501>anilist:600>anilist:601', 'anilist:501>anilist:abc']) {
      expect((await call('PUT', `/admin/series-links/${encodeURIComponent(key)}`, t, { as: 'spin-off' })).status, key).toBe(400);
    }
    expect(owner.snapshot().seriesLinks.size).toBe(0);
  });

  it('non-owner gets 403', async () => {
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    expect((await call('GET', '/admin/series-links', guest)).status).toBe(403);
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, guest, { as: 'same-show' })).status).toBe(403);
    expect(owner.snapshot().seriesLinks.size).toBe(0);
    // the same routes answer an owner
    const t = await ownerToken();
    expect((await call('GET', '/admin/series-links', t)).status).toBe(200);
    expect((await call('PUT', `/admin/series-links/${encodeURIComponent(KEY)}`, t, { as: 'same-show' })).status).toBe(204);
  });
});

describe('admin series joins', () => {
  const tv = (id: string, english: string, year: number, relations: [string, string, string, number][], format = 'TV'): Entry => ({
    source: 'anilist', id, kind: format === 'TV' ? 'series' : 'movie', format, names: { english, romaji: null, native: null, synonyms: [] }, animation: true,
    year, episodes: 12, runtimeMin: null, seasons: [], poster: null, banner: null,
    relations: relations.map(([type, to, toFormat, startDate]) => ({ type, id: to, format: toFormat, startDate })),
  });
  // Willow Gate, its film, then Willow Gate Season 2 (one show on TMDB); Season 2 is followed on AniList by Tide Bell
  // Academy, another show on TMDB, which the spin-off rule splits off
  const ENTRIES = [
    tv('anilist:820', 'Willow Gate', 2016, [['SEQUEL', 'anilist:821', 'MOVIE', 20180301]]),
    tv('anilist:821', 'Willow Gate: The Movie', 2018, [['PREQUEL', 'anilist:820', 'TV', 20160401], ['SEQUEL', 'anilist:822', 'TV', 20200401]], 'MOVIE'),
    tv('anilist:822', 'Willow Gate Season 2', 2020, [['PREQUEL', 'anilist:821', 'MOVIE', 20180301], ['SEQUEL', 'anilist:830', 'TV', 20220401]]),
    tv('anilist:830', 'Tide Bell Academy', 2022, [['PREQUEL', 'anilist:822', 'TV', 20200401]]),
  ];
  const ROWS: Record<string, TmdbSeason> = {
    'anilist:820': { tv: 8200, season: 1 }, 'anilist:822': { tv: 8200, season: 2 }, 'anilist:830': { tv: 8300, season: 1 },
  };
  const MAPPING: TmdbSeasonIndex = { get: (id) => ROWS[id] ?? null };
  const disc = (name: string): DiscEvidence => ({
    discId: `id:media1/Anime/${name}`, path: `media1/Anime/${name}`, fingerprint: null, discTitles: [],
    segments: ['Anime', ...name.split('/')], catalogueNumbers: [], playlists: [], dynamicRange: null, languages: null,
  });
  const D1 = disc('Willow Gate/Vol.1');
  const D2 = disc('Willow Gate Season 2/Vol.1');
  const D3 = disc('Tide Bell Academy/Vol.1');
  const KEY = 'anilist:820~>anilist:822';

  let service: TitleService;
  let owner: OwnerStore;
  let fansubState: FansubState;
  let at = '';
  let stop: () => void = () => {};
  beforeEach(async () => {
    const data = join(tmp, 'data');
    const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
    vi.spyOn(library, 'evidence').mockImplementation(() => [D1, D2, D3]);
    const byId = new Map(ENTRIES.map((en) => [en.id, en]));
    const anilist: MetadataSource = { search: async () => [], entry: async (id) => byId.get(id) ?? null };
    owner = new OwnerStore(data);
    service = new TitleService({
      library, owner, dataDir: data, anilist, tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null,
      folderCover: async () => null, locateRelease: () => null, art: new ArtCache(join(data, 'art'), vi.fn()),
      now: () => clock, setTimer: () => () => {}, tmdbSeasons: () => MAPPING,
    });
    await service.anilistPlace(820);
    await service.anilistPlace(822);
    owner.setChoice(D1.discId, null, { kind: 'title', titleId: 'anilist:820', season: 1, disc: null });
    owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:822', season: 1, disc: null });
    owner.setChoice(D3.discId, null, { kind: 'title', titleId: 'anilist:822', season: 2, disc: null });
    service.rebuild();
    fansubState = new FansubState(data);
    const enc = (n: number) => ({ id: `${n}-1`, path: '/x', title: { source: 'anilist' as const, anilistId: n }, titleName: null, anilistId: n, episode: 1, episodeTitle: null, durationMs: 1000 });
    const encodes = { ready: async () => true, list: () => [enc(820), enc(822)], unfiled: () => [] } as unknown as EncodeIndex;
    const fansubs = { service: { takesChosen: () => false }, state: fansubState, seadex: {}, tosho: {}, picks: {}, lookup: {} } as unknown as FansubRouteOptions;
    const server = createServer(appHandlers({
      auth, library, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', titles: { service, owner },
      playbackStore: new PlaybackStore(data), encodes, fansubs,
    }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    stop = () => {
      server.close();
      server.closeAllConnections();
      service.close();
    };
  });
  afterEach(() => stop());

  const call = (method: string, path: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${at}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  const joins = async (token: string): Promise<{ suggested: unknown[]; decided: unknown[] }> => {
    const res = await call('GET', '/admin/series-joins', token);
    expect(res.status).toBe(200);
    return res.json() as Promise<{ suggested: unknown[]; decided: unknown[] }>;
  };
  const titleIds = async (token: string): Promise<string[]> =>
    ((await (await call('GET', '/titles', token)).json()) as { titles: { id: string; kind: string }[] }).titles.filter((t) => t.kind === 'series').map((t) => t.id).sort();
  const item = (joined: boolean, setting: 'same-show' | 'separate' | null) => ({
    key: KEY,
    earlier: { id: 'anilist:820', name: 'Willow Gate', titleName: 'Willow Gate' },
    later: { id: 'anilist:822', name: 'Willow Gate Season 2', titleName: 'Willow Gate Season 2' },
    via: ['Willow Gate: The Movie'], namesRelated: true, tmdbSame: true, datesInOrder: true, joined, owner: setting,
  });

  it('series-joins lists the link with its signals', async () => {
    const t = await ownerToken();
    expect(await joins(t)).toEqual({ suggested: [item(true, null)], decided: [] });
  });

  it('PUT sets, clears and rebuilds', async () => {
    const t = await ownerToken();
    expect(await titleIds(t)).toEqual(['anilist:820', 'anilist:830~split']);
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, t, { as: 'separate' })).status).toBe(204);
    expect(owner.snapshot().seriesJoins.get(KEY)).toBe('separate');
    expect(await titleIds(t)).toEqual(['anilist:820', 'anilist:822', 'anilist:830~split']);
    expect(await joins(t)).toEqual({ suggested: [], decided: [item(false, 'separate')] });
    expect((await call('PUT', `/admin/series-joins/${KEY}`, t, { as: 'same-show' })).status).toBe(204);
    expect(await joins(t)).toEqual({ suggested: [], decided: [item(true, 'same-show')] });
    expect(await titleIds(t)).toEqual(['anilist:820', 'anilist:830~split']);
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, t, { as: null })).status).toBe(204);
    expect(owner.snapshot().seriesJoins.has(KEY)).toBe(false);
    expect(await joins(t)).toEqual({ suggested: [item(true, null)], decided: [] });
  });

  it('POST joins two titles by hand, lists the join as made by hand, and null undoes it', async () => {
    const t = await ownerToken();
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, t, { as: 'separate' })).status).toBe(204);
    expect(await titleIds(t)).toEqual(['anilist:820', 'anilist:822', 'anilist:830~split']);
    const res = await call('POST', '/admin/series-joins', t, { first: 'anilist:820', second: 'anilist:822' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ key: KEY });
    expect(owner.snapshot().seriesJoins.get(KEY)).toBe('manual');
    expect(await titleIds(t)).toEqual(['anilist:820', 'anilist:830~split']);
    expect((await joins(t)).decided).toEqual([{ ...item(true, null), owner: 'manual' }]);
    // the two are one title now, a title can't follow itself, and the body must name two titles
    expect((await call('POST', '/admin/series-joins', t, { first: 'anilist:820', second: 'anilist:822' })).status).toBe(409);
    expect((await call('POST', '/admin/series-joins', t, { first: 'anilist:820', second: 'anilist:820' })).status).toBe(409);
    expect((await call('POST', '/admin/series-joins', t, { first: 'anilist:820', second: 'anilist:999' })).status).toBe(409);
    expect((await call('POST', '/admin/series-joins', t, { first: 'anilist:820' })).status).toBe(400);
    // a spin-off title's id is not a series of its own to join by
    expect((await call('POST', '/admin/series-joins', t, { first: 'anilist:830~split', second: 'anilist:820' })).status).toBe(409);
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, t, { as: null })).status).toBe(204);
    expect(owner.snapshot().seriesJoins.has(KEY)).toBe(false);
  });

  it('a join never crosses a spin-off split', async () => {
    const t = await ownerToken();
    // the split-off part keeps its own title beside the joined one
    const joined = (await (await call('GET', '/titles/anilist%3A820', t)).json()) as TitleDetail;
    expect(joined.seasons.map((s) => [s.id, s.seriesId, s.seasonNumber])).toEqual([['anilist:820#season', 'anilist:820', 1], ['anilist:822#season', 'anilist:822', 2]]);
    expect(((await (await call('GET', '/titles/anilist%3A830~split', t)).json()) as TitleDetail).seasons.map((s) => s.id)).toEqual(['anilist:830#season']);
    // the owner can't stitch the spin-off on as a join: the key names no join link
    const across = 'anilist:822~>anilist:830';
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(across)}`, t, { as: 'same-show' })).status).toBe(204);
    expect([...service.joinLinksNow()]).toEqual([KEY]);
    expect(await titleIds(t)).toEqual(['anilist:820', 'anilist:830~split']);
  });

  it("B's id answers the joined title", async () => {
    const t = await ownerToken();
    const a = (await (await call('GET', '/titles/anilist%3A820', t)).json()) as TitleDetail;
    const b = await call('GET', '/titles/anilist%3A822', t);
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual(a);
    expect(a.joinedWith).toEqual({ titleName: 'Willow Gate Season 2', key: KEY });
    // per-title progress
    const progress = async (id: string, query = ''): Promise<[number, unknown]> => {
      const res = await call('GET', `/me/playback/title/${encodeURIComponent(id)}${query}`, t);
      return [res.status, await res.json()];
    };
    expect(await progress('anilist:822')).toEqual(await progress('anilist:820'));
    expect((await progress('anilist:822'))[0]).toBe(200);
    // the Encodes show and its progress
    const show = await call('GET', '/encodes/shows/822', t);
    expect(show.status).toBe(200);
    expect(((await show.json()) as { id: string }).id).toBe('820');
    expect(await progress('822', '?library=encodes')).toEqual(await progress('820', '?library=encodes'));
    expect((await progress('822', '?library=encodes'))[0]).toBe(200);
    // fansub state kept under B is read for B's seasons inside the joined title
    fansubState.put({
      titleId: 'anilist:822', lastRunAt: 5, running: false, nothingFound: false, seasons: {},
      episodes: { 'anilist:822#season#1': { status: 'attached' } as never },
    });
    const state = async (id: string): Promise<{ titleId: string; episodes: Record<string, unknown> }> =>
      (await (await call('GET', `/fansubs/titles/${encodeURIComponent(id)}`, t)).json()) as { titleId: string; episodes: Record<string, unknown> };
    expect(await state('anilist:822')).toEqual(await state('anilist:820'));
    expect(await state('anilist:820')).toMatchObject({ titleId: 'anilist:820', episodes: { 'anilist:822#season#1': { status: 'attached' } } });
    // once separate, B's id is its own title again
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, t, { as: 'separate' })).status).toBe(204);
    expect(((await (await call('GET', '/titles/anilist%3A822', t)).json()) as TitleDetail).title.id).toBe('anilist:822');
    expect(((await (await call('GET', '/encodes/shows/822', t)).json()) as { id: string }).id).toBe('822');
    expect((await state('anilist:822')).titleId).toBe('anilist:822');
  });

  it('PUT rejects a bad key or body with 400', async () => {
    const t = await ownerToken();
    for (const body of [{ as: 'spin-off' }, {}, { as: 'same-show', more: 1 }, 'not json', ['same-show']]) {
      expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, t, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const key of ['anilist:820', 'anilist:820>anilist:822', 'anilist:0~>anilist:822', '820~>822', 'anilist:820~>tmdb-tv:5', 'anilist:820~>anilist:822~>anilist:830']) {
      expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(key)}`, t, { as: 'same-show' })).status, key).toBe(400);
    }
    expect(owner.snapshot().seriesJoins.size).toBe(0);
  });

  it('non-owner gets 403', async () => {
    const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
    expect((await call('GET', '/admin/series-joins', guest)).status).toBe(403);
    expect((await call('PUT', `/admin/series-joins/${encodeURIComponent(KEY)}`, guest, { as: 'separate' })).status).toBe(403);
    expect((await call('GET', '/admin/rereadings', guest)).status).toBe(403);
    expect((await call('PUT', `/admin/rereadings/${encodeURIComponent(D2.discId)}`, guest, { keepAsFiled: true })).status).toBe(403);
    expect(owner.snapshot().seriesJoins.size).toBe(0);
    expect(owner.snapshot().keepAsFiled.size).toBe(0);
  });

  describe('re-readings', () => {
    // Willow Gate Season 2's disc filed as a plain Season 2 of Willow Gate: shown in the joined title's Season 2
    beforeEach(() => {
      owner.setChoice(D2.discId, null, { kind: 'title', titleId: 'anilist:820', season: 2, disc: 3 });
      service.rebuild();
    });
    const moved = {
      discId: D2.discId, folder: D2.path, disc: 3,
      filed: { seriesId: 'anilist:820', place: 2, titleId: 'anilist:820', titleName: 'Willow Gate', label: null },
      target: { seriesId: 'anilist:822', place: 1, titleId: 'anilist:820', titleName: 'Willow Gate', label: { season: 2, part: null } },
      reason: 'plain-season', reasonText: 'Filed as Season 2 of Willow Gate', automatic: true, suggestedSeason: null,
    };

    it('lists, keeps as filed and clears', async () => {
      const t = await ownerToken();
      const list = async (): Promise<unknown> => (await (await call('GET', '/admin/rereadings', t)).json()) as unknown;
      expect(await list()).toEqual({ automatic: [moved], suggested: [] });
      expect((await call('PUT', `/admin/rereadings/${encodeURIComponent(D2.discId)}`, t, { keepAsFiled: true })).status).toBe(204);
      expect(owner.snapshot().keepAsFiled.has(D2.discId)).toBe(true);
      expect(await list()).toEqual({ automatic: [], suggested: [] });
      expect((await call('PUT', `/admin/rereadings/${encodeURIComponent(D2.discId)}`, t, { keepAsFiled: false })).status).toBe(204);
      expect(owner.snapshot().keepAsFiled.size).toBe(0);
      expect(await list()).toEqual({ automatic: [moved], suggested: [] });
    });

    it('a suggestion with nothing to move to keeps its null target and names its season', async () => {
      const t = await ownerToken();
      const real = service.catalogue();
      vi.spyOn(service, 'catalogue').mockReturnValue({
        ...real, aliasOf: real.aliasOf, detail: real.detail, art: real.art,
        rereadings: [{ discId: D3.discId, filed: { seriesId: 'anilist:822', place: 2 }, target: null, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false, suggestedSeason: 2 }],
      });
      expect(await (await call('GET', '/admin/rereadings', t)).json()).toEqual({
        automatic: [],
        suggested: [{
          discId: D3.discId, folder: D3.path, disc: null, target: null, reason: 'parts-changed', reasonText: 'Filed as Season 2 before seasons had parts', automatic: false,
          suggestedSeason: 2, filed: { seriesId: 'anilist:822', place: 2, titleId: 'anilist:830~split', titleName: 'Tide Bell Academy', label: { season: 1, part: null } },
        }],
      });
    });

    it('a place no built title shows names no title', async () => {
      const t = await ownerToken();
      const real = service.catalogue();
      vi.spyOn(service, 'catalogue').mockReturnValue({
        ...real, aliasOf: real.aliasOf, detail: real.detail, art: real.art,
        rereadings: [{ discId: D3.discId, filed: { seriesId: 'anilist:821', place: 3 }, target: null, reason: 'plain-season', reasonText: 'Filed as Season 3 of Willow Gate: The Movie', automatic: false, suggestedSeason: null }],
      });
      const body = (await (await call('GET', '/admin/rereadings', t)).json()) as { suggested: { filed: unknown }[] };
      expect(body.suggested.map((x) => x.filed)).toEqual([{ seriesId: 'anilist:821', place: 3, titleId: null, titleName: 'Willow Gate: The Movie', label: null }]);
      expect(service.catalogue().detail('anilist:821')).toBeNull();
    });

    it('the re-filed mark is for owners only', async () => {
      const t = await ownerToken();
      const guest = await paired({ newPerson: { name: 'Mika', owner: false } }, 'Phone');
      owner.setGate('everyone');
      const reasons = async (token: string): Promise<(string | null)[]> =>
        ((await (await call('GET', '/titles/anilist%3A820', token)).json()) as TitleDetail).seasons.flatMap((s) => s.discs.map((d) => d.rereadReason));
      expect(await reasons(t)).toEqual([null, 'Filed as Season 2 of Willow Gate']);
      expect(await reasons(guest)).toEqual([null, null]);
    });

    it('PUT rejects a bad body with 400 and an unknown disc with 404', async () => {
      const t = await ownerToken();
      for (const body of [{}, { keepAsFiled: 'yes' }, { keepAsFiled: true, more: 1 }, 'not json', [true]]) {
        expect((await call('PUT', `/admin/rereadings/${encodeURIComponent(D2.discId)}`, t, body)).status, JSON.stringify(body)).toBe(400);
      }
      expect((await call('PUT', '/admin/rereadings/id%3Anowhere', t, { keepAsFiled: true })).status).toBe(404);
      expect(owner.snapshot().keepAsFiled.size).toBe(0);
    });
  });
});

describe('admin editions', () => {
  // Paper Kite: one AniList season of 12 episodes; a set the matcher-style choices file with no tag, and a set tagged by
  // its grab's key
  const KITE: Entry = {
    source: 'anilist', id: 'anilist:990', kind: 'series', format: 'TV', names: { english: 'Paper Kite', romaji: null, native: null, synonyms: [] }, animation: true,
    year: 2020, episodes: 12, runtimeMin: 24, seasons: [], poster: null, banner: null, relations: [],
  };
  const eps = (n: number): DiscEvidence['playlists'] =>
    Array.from({ length: n }, (_, i) => ({ id: String(i + 1).padStart(5, '0'), durationS: 24 * 60, chapters: 6, clips: [String(i + 1).padStart(5, '0')] }));
  const disc = (path: string, n: number, fp: string): DiscEvidence => ({
    discId: `id:${path}`, path, fingerprint: fp, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [], playlists: eps(n), dynamicRange: null, languages: null,
  });
  const SET_A = [1, 2].map((n) => disc(`media1/Anime/PaperKiteA/Disc${n}`, 6, `FA${n}`));
  // a grab of three volumes, each in a folder of its own on another drive
  const GRAB = [1, 2, 3].map((n) => disc(`media${n + 1}/Downloads/PaperKiteVol${n}`, 4, `FG${n}`));
  // the sort's key for the untagged set: `set:` and its first disc's fingerprint
  const AUTO = 'set:FA1';
  const HASH = '0123456789abcdef0123456789abcdef01234567';

  let service: TitleService;
  let owner: OwnerStore;
  let at = '';
  let stop: () => void = () => {};
  beforeEach(async () => {
    const data = join(tmp, 'data');
    const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
    vi.spyOn(library, 'evidence').mockImplementation(() => [...SET_A, ...GRAB]);
    const anilist: MetadataSource = { search: async () => [], entry: async (id) => (id === KITE.id ? KITE : null) };
    owner = new OwnerStore(data);
    service = new TitleService({
      library, owner, dataDir: data, anilist, tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null,
      folderCover: async () => null, locateRelease: () => null, art: new ArtCache(join(data, 'art'), vi.fn()),
      now: () => clock, setTimer: () => () => {}, tmdbSeasons: () => null,
    });
    SET_A.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1 }));
    await service.runNow();
    const server = createServer(appHandlers({ auth, library, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', titles: { service, owner },
      otherRelease: { service: { counts: async (titleId: string, seasonId: string) => lineUpCounts[`${titleId} ${seasonId}`] ?? { ready: 0, pending: 0, refused: 0 }, pairsFor: () => [], state: async () => ({ state: 'pending' as const }), ask: () => {} }, discKey: () => null },
    }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    stop = () => {
      server.close();
      server.closeAllConnections();
      service.close();
    };
  });
  afterEach(() => stop());
  let lineUpCounts: Record<string, { ready: number; pending: number; refused: number }> = {};
  beforeEach(() => {
    lineUpCounts = {};
  });

  const call = (method: string, path: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${at}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  const fileGrab = async (t: string): Promise<void> => {
    for (const [i, d] of GRAB.entries()) {
      const res = await call('PUT', `/admin/discs/${encodeURIComponent(d.discId)}/choice`, t, {
        choice: { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key: HASH, region: 'JP', label: 'Paper Kite JP' } },
      });
      expect(res.status).toBe(204);
    }
  };
  type Listed = { seasons: { seasonId: string; editions: { key: string; label: string; region: string | null; discCount: number; preferred: boolean; shown: boolean }[] }[] };
  const listed = async (t: string): Promise<Listed> => {
    const res = await call('GET', '/admin/editions/anilist%3A990', t);
    expect(res.status).toBe(200);
    return res.json() as Promise<Listed>;
  };
  const summary = async (t: string): Promise<[string, number, boolean][]> =>
    (await listed(t)).seasons[0]!.editions.map((e) => [e.key, e.discCount, e.preferred]);

  it("a choice's edition groups a grab: three discs with one key form one edition", async () => {
    const t = await ownerToken();
    expect(await listed(t)).toEqual({ seasons: [{ seasonId: 'anilist:990#season', editions: [] }] });
    await fileGrab(t);
    const { seasons } = await listed(t);
    expect(seasons[0]!.editions.map((e) => [e.key, e.label, e.region, e.discCount, e.preferred])).toEqual([
      [HASH, 'Paper Kite JP', 'JP', 3, true],
      [AUTO, '2 discs', null, 2, false],
    ]);
  });

  it("a season's line-up counts ride with its editions, left out when it has no pair", async () => {
    const t = await ownerToken();
    lineUpCounts['anilist:990 anilist:990#season'] = { ready: 9, pending: 2, refused: 1 };
    // a season of one edition has nothing to pair
    expect((await listed(t)).seasons[0]).not.toHaveProperty('lineUps');
    await fileGrab(t);
    expect((await listed(t)).seasons[0]).toMatchObject({ lineUps: { ready: 9, pending: 2, refused: 1 } });
    lineUpCounts = {};
    expect((await listed(t)).seasons[0]).not.toHaveProperty('lineUps');
    lineUpCounts['anilist:990 anilist:990#season'] = { ready: 9, pending: 2, refused: 1 };
    expect((await listed(t)).seasons[0]).toMatchObject({ lineUps: { ready: 9, pending: 2, refused: 1 } });
  });

  it('lists a title, 404 for an unknown one', async () => {
    const t = await ownerToken();
    expect((await call('GET', '/admin/editions/anilist%3A404', t)).status).toBe(404);
  });

  it('PUT editions/<key> names an edition, sets its region, merges and clears, with a key holding :', async () => {
    const t = await ownerToken();
    await fileGrab(t);
    const key = `/admin/editions/${encodeURIComponent(AUTO)}`;
    expect((await call('PUT', key, t, { label: 'US set', region: 'JP' })).status).toBe(204);
    expect(owner.snapshot().editions.names.get(AUTO)).toEqual({ label: 'US set', region: 'JP' });
    let eds = (await listed(t)).seasons[0]!.editions;
    expect(eds.find((e) => e.key === AUTO)).toMatchObject({ label: 'US set', region: 'JP' });
    // a field left out keeps its value; null clears it
    expect((await call('PUT', key, t, { region: null })).status).toBe(204);
    expect(owner.snapshot().editions.names.get(AUTO)).toEqual({ label: 'US set', region: null });
    expect((await call('PUT', key, t, { label: null })).status).toBe(204);
    expect(owner.snapshot().editions.names.has(AUTO)).toBe(false);
    // merging the grab into the set makes one edition again
    expect((await call('PUT', `/admin/editions/${HASH}`, t, { mergeInto: AUTO })).status).toBe(204);
    eds = (await listed(t)).seasons[0]!.editions;
    expect(eds).toEqual([]);
    expect((await call('PUT', key, t, { mergeInto: HASH })).status).toBe(409);
    expect((await call('PUT', `/admin/editions/${HASH}`, t, { mergeInto: null })).status).toBe(204);
    expect(await summary(t)).toEqual([[HASH, 3, true], [AUTO, 2, false]]);
  });

  it('PUT editions/discs/<id> moves a disc to another edition and back', async () => {
    const t = await ownerToken();
    await fileGrab(t);
    const path = `/admin/editions/discs/${encodeURIComponent(GRAB[2]!.discId)}`;
    expect((await call('PUT', path, t, { key: AUTO })).status).toBe(204);
    expect(owner.snapshot().editions.moves.get(GRAB[2]!.discId)).toBe(AUTO);
    expect(await summary(t)).toEqual([[HASH, 2, true], [AUTO, 3, false]]);
    expect((await call('PUT', path, t, { key: null })).status).toBe(204);
    expect(await summary(t)).toEqual([[HASH, 3, true], [AUTO, 2, false]]);
    expect((await call('PUT', '/admin/editions/discs/id%3Anowhere', t, { key: AUTO })).status).toBe(404);
  });

  it("PUT editions/preferred/<titleId> sets the title's preferred edition and clears it", async () => {
    const t = await ownerToken();
    await fileGrab(t);
    const path = '/admin/editions/preferred/anilist%3A990';
    expect((await call('PUT', path, t, { key: AUTO })).status).toBe(204);
    expect(owner.snapshot().editions.preferred.get('anilist:990')).toBe(AUTO);
    // the preferred edition leads the list
    expect(await summary(t)).toEqual([[AUTO, 2, true], [HASH, 3, false]]);
    expect((await call('PUT', path, t, { key: null })).status).toBe(204);
    expect(await summary(t)).toEqual([[HASH, 3, true], [AUTO, 2, false]]);
    expect((await call('PUT', '/admin/editions/preferred/anilist%3A404', t, { key: AUTO })).status).toBe(404);
  });

  it('answers 400 to a bad body or key', async () => {
    const t = await ownerToken();
    await fileGrab(t);
    const named = `/admin/editions/${HASH}`;
    for (const body of ['{', {}, [], null, { label: '' }, { label: 'x'.repeat(201) }, { label: 3 }, { region: 'jp' }, { region: 'JPN' }, { mergeInto: 'a b' }, { mergeInto: 4 }, { other: 1 }]) {
      expect((await call('PUT', named, t, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('PUT', '/admin/editions/a%20b', t, { label: 'x' })).status).toBe(400);
    expect((await call('PUT', `/admin/editions/${'k'.repeat(129)}`, t, { label: 'x' })).status).toBe(400);
    expect((await call('PUT', '/admin/editions/%E0%A4%A', t, { label: 'x' })).status).toBe(400);
    const moved = `/admin/editions/discs/${encodeURIComponent(GRAB[0]!.discId)}`;
    for (const body of [{}, { key: '' }, { key: 'a b' }, { key: 3 }, { key: 'k', more: 1 }]) expect((await call('PUT', moved, t, body)).status, JSON.stringify(body)).toBe(400);
    const preferred = '/admin/editions/preferred/anilist%3A990';
    for (const body of [{}, { key: '' }, { key: 'a b' }, { key: null, more: 1 }]) expect((await call('PUT', preferred, t, body)).status, JSON.stringify(body)).toBe(400);
    expect(owner.snapshot().editions).toEqual({ moves: new Map(), names: new Map(), merged: new Map(), preferred: new Map() });
  });

  it('answers 403 to a guest on every edition route', async () => {
    const guest = await paired({ newPerson: { name: 'Guest', owner: false } }, 'Phone');
    for (const [method, path, body] of [
      ['GET', '/admin/editions/anilist%3A990', undefined],
      ['PUT', `/admin/editions/${HASH}`, { label: 'x' }],
      ['PUT', `/admin/editions/discs/${encodeURIComponent(GRAB[0]!.discId)}`, { key: HASH }],
      ['PUT', '/admin/editions/preferred/anilist%3A990', { key: HASH }],
    ] as const) expect((await call(method, path, guest, body)).status, path).toBe(403);
    expect(owner.snapshot().editions).toEqual({ moves: new Map(), names: new Map(), merged: new Map(), preferred: new Map() });
  });
  it('a failed write of the merge is a server error, not a merge cycle', async () => {
    const t = await ownerToken();
    await fileGrab(t);
    const failing = vi.spyOn(owner, 'setEditionMerge').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied, open owner.json'), { code: 'EACCES' });
    });
    const res = await call('PUT', `/admin/editions/${HASH}`, t, { mergeInto: AUTO });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('merge-cycle');
    failing.mockRestore();
  });
});

describe('admin disc films', () => {
  const film = (id: string, english: string, year: number): Entry => ({
    source: 'anilist', id, kind: 'movie', format: 'MOVIE', names: { english, romaji: null, native: null, synonyms: [] }, animation: true,
    year, episodes: 1, runtimeMin: 95, seasons: [], poster: null, banner: null, relations: [],
  });
  const VOW = film('anilist:7001', 'Paper Kite: The Vow', 2019);
  const OATH = film('anilist:7002', 'Paper Kite: The Oath', 2020);
  const pl = (id: string, minutes: number) => ({ id, durationS: minutes * 60, chapters: 12, clips: [id] });
  const DISC: DiscEvidence = {
    discId: 'id:media1/Films/Paper Kite Films', path: 'media1/Films/Paper Kite Films', fingerprint: 'FP-BOTH', discTitles: [],
    segments: ['Films', 'Paper Kite Films'], catalogueNumbers: [], playlists: [pl('00001', 95), pl('00002', 99), pl('00000', 194), pl('00009', 2)], dynamicRange: null, languages: null,
  };
  let service: TitleService;
  let owner: OwnerStore;
  let at = '';
  let stop: () => void = () => {};
  beforeEach(async () => {
    const data = join(tmp, 'data');
    const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
    vi.spyOn(library, 'evidence').mockImplementation(() => [DISC]);
    const byId = new Map([VOW, OATH].map((en) => [en.id, en]));
    const anilist: MetadataSource = { search: async () => [], entry: async (id) => byId.get(id) ?? null };
    owner = new OwnerStore(data);
    service = new TitleService({
      library, owner, dataDir: data, anilist, tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null,
      folderCover: async () => null, locateRelease: () => null, art: new ArtCache(join(data, 'art'), vi.fn()),
      now: () => clock, setTimer: () => () => {}, tmdbSeasons: () => null,
    });
    owner.setChoice(DISC.discId, DISC.fingerprint, { kind: 'title', titleId: VOW.id, season: null, disc: null });
    await service.runNow();
    const server = createServer(appHandlers({ auth, library, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', titles: { service, owner } }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    stop = () => {
      server.close();
      server.closeAllConnections();
      service.close();
    };
  });
  afterEach(() => stop());
  const path = `/admin/discs/${encodeURIComponent(DISC.discId)}/films`;
  const call = (method: string, to: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${at}${to}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const discsOf = async (token: string, titleId: string): Promise<(string | undefined)[][]> => {
    const res = await call('GET', `/titles/${encodeURIComponent(titleId)}`, token);
    if (res.status !== 200) return [];
    return ((await res.json()) as TitleDetail).seasons.flatMap((s) => s.discs.map((d) => [d.copies[0]!.discId, d.playlistId]));
  };

  it('lists the playlists to choose from, sets the films, shows the disc under each, and clears them', async () => {
    const t = await ownerToken();
    const before = (await (await call('GET', path, t)).json()) as DiscFilms;
    expect(before).toEqual({ films: [], playlists: [{ id: '00000', durationS: 11640, chapters: 12 }, { id: '00002', durationS: 5940, chapters: 12 }, { id: '00001', durationS: 5700, chapters: 12 }] });
    expect(await discsOf(t, OATH.id)).toEqual([]);

    const put = await call('PUT', path, t, { films: [{ titleId: VOW.id, playlistId: null }, { titleId: OATH.id, playlistId: '00002' }] });
    expect(put.status).toBe(200);
    await service.runNow(); // the second film's entry is looked up
    expect(await discsOf(t, VOW.id)).toEqual([[DISC.discId, undefined]]);
    expect(await discsOf(t, OATH.id)).toEqual([[DISC.discId, '00002']]);
    const held = (await (await call('GET', path, t)).json()) as DiscFilms;
    expect(held.films).toEqual([{ titleId: VOW.id, playlistId: null, titleName: 'Paper Kite: The Vow' }, { titleId: OATH.id, playlistId: '00002', titleName: 'Paper Kite: The Oath' }]);

    expect((await call('PUT', path, t, { films: [] })).status).toBe(200);
    expect(owner.snapshot().discFilms!.size).toBe(0);
    expect(await discsOf(t, VOW.id)).toEqual([[DISC.discId, undefined]]);
    expect(await discsOf(t, OATH.id)).toEqual([]);
  });

  it('refuses a bad body, a playlist the disc lacks, an unknown disc and a guest', async () => {
    const t = await ownerToken();
    for (const body of [{}, { films: 'x' }, { films: [{ titleId: 'nonsense', playlistId: null }] }, { films: [{ titleId: VOW.id, playlistId: '1x' }] }, { films: [{ titleId: 'own:00000000-0000-4000-8000-000000000000', playlistId: null }] }]) {
      expect((await call('PUT', path, t, body)).status).toBe(400);
    }
    const lacks = await call('PUT', path, t, { films: [{ titleId: OATH.id, playlistId: '00077' }] });
    expect([lacks.status, ((await lacks.json()) as { error: string }).error]).toEqual([400, 'unknown playlist']);
    expect((await call('GET', '/admin/discs/nope/films', t)).status).toBe(404);
    const guest = await paired({ newPerson: { name: 'Guest', owner: false } }, 'Phone');
    expect((await call('GET', path, guest)).status).toBe(403);
    expect(owner.snapshot().discFilms!.size).toBe(0);
  });
});

describe('admin disc listings', () => {
  const tv = (id: string, english: string, year: number, relations: Entry['relations'], runtimeMin: number | null = 24): Entry => ({
    source: 'anilist', id, kind: 'series', format: 'TV', names: { english, romaji: null, native: null, synonyms: [] }, animation: true,
    year, episodes: 12, runtimeMin, seasons: [], poster: null, banner: null, relations,
  });
  const KITE = tv('anilist:990', 'Paper Kite', 2020, [{ type: 'SEQUEL', id: 'anilist:991', format: 'TV', startDate: 20210101 }]);
  const KITE2 = tv('anilist:991', 'Paper Kite Season 2', 2021, [{ type: 'PREQUEL', id: 'anilist:990', format: 'TV', startDate: 20200101 }]);
  const FILM: Entry = { ...tv('anilist:992', 'Paper Kite: The Vow', 2022, []), kind: 'movie', format: 'MOVIE', episodes: 1, runtimeMin: 95 };
  const pl = (id: string, minutes: number, clips = [id]) => ({ id, durationS: minutes * 60, chapters: 12, clips });
  // a three-episode play-all: one playlist of the three episode clips' length
  const disc = (path: string, fp: string, playlists: DiscEvidence['playlists']): DiscEvidence => ({
    discId: `id:${path}`, path, fingerprint: fp, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [], playlists, dynamicRange: null, languages: null,
  });
  const PLAYALL = [pl('00001', 72, ['10001', '10002', '10003']), pl('00002', 24, ['10001']), pl('00003', 24, ['10002']), pl('00004', 24, ['10003'])];
  // filed by the matcher from its folder name
  const MATCHED = disc('media1/Anime/Paper Kite/Vol.2', 'FP-M', PLAYALL);
  // filed by the owner's choice
  const CHOSEN = disc('media1/Anime/Paper Kite Extra/Vol.3', 'FP-C', PLAYALL);
  // the matcher finds nothing for it
  const LOST = disc('media1/Misc/Zzz Qqq', 'FP-L', [pl('00001', 60)]);
  const ALL = [MATCHED, CHOSEN, LOST];
  let service: TitleService;
  let owner: OwnerStore;
  let at = '';
  let stop: () => void = () => {};
  beforeEach(async () => {
    const data = join(tmp, 'data');
    const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
    vi.spyOn(library, 'evidence').mockImplementation(() => ALL);
    const byId = new Map([KITE, KITE2, FILM].map((en) => [en.id, en]));
    const anilist: MetadataSource = {
      search: async (q) => (/paper kite/i.test(q) ? [KITE] : []),
      entry: async (id) => byId.get(id) ?? null,
    };
    owner = new OwnerStore(data);
    service = new TitleService({
      library, owner, dataDir: data, anilist, tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null,
      folderCover: async () => null, locateRelease: () => null, art: new ArtCache(join(data, 'art'), vi.fn()),
      now: () => clock, setTimer: () => () => {}, tmdbSeasons: () => null,
    });
    owner.setChoice(CHOSEN.discId, CHOSEN.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: null, volume: 3 });
    await service.runNow();
    const server = createServer(appHandlers({ auth, library, bdjStore: store, relay, now: () => clock, publicBase: 'https://nas.example/bluray/api/', titles: { service, owner } }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    stop = () => {
      server.close();
      server.closeAllConnections();
      service.close();
    };
  });
  afterEach(() => stop());
  const pathOf = (d: DiscEvidence, kind = 'listings'): string => `/admin/discs/${encodeURIComponent(d.discId)}/${kind}`;
  const call = (method: string, to: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${at}${to}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const season = (titleId: string, n: number, extra: Record<string, unknown> = {}) => ({ titleId, season: n, playlistId: null, episodes: null, ...extra });

  it('answers the own filing from the match, null for an unsorted disc, and the playlists', async () => {
    const t = await ownerToken();
    const matched = (await (await call('GET', pathOf(MATCHED), t)).json()) as DiscListings;
    expect(matched.own).toEqual({ titleId: 'anilist:990', season: 1, label: 'Season 1', titleName: 'Paper Kite', fromMatch: true, found: 3 });
    expect(matched.listings).toEqual([]);
    expect(matched.playlists.map((p) => p.id)).toEqual(['00001', '00002', '00003', '00004']);
    const lost = (await (await call('GET', pathOf(LOST), t)).json()) as DiscListings;
    expect(lost.own).toBeNull();
    const chosen = (await (await call('GET', pathOf(CHOSEN), t)).json()) as DiscListings;
    expect(chosen.own).toMatchObject({ titleId: 'anilist:990', season: 1, fromMatch: false, found: 3 });
  });

  it('answers found null for an own filing in a season with no runtime', async () => {
    const t = await ownerToken();
    const series = owner.createTitle('series', 'Lantern Road', 2);
    owner.setChoice(CHOSEN.discId, CHOSEN.fingerprint, { kind: 'title', titleId: series.id, season: 1, disc: null });
    await service.runNow();
    const own = ((await (await call('GET', pathOf(CHOSEN), t)).json()) as DiscListings).own;
    expect(own).toMatchObject({ titleId: series.id, season: 1, fromMatch: false, found: null });
  });

  it('sets season listings with names and found, and clears them', async () => {
    const t = await ownerToken();
    const put = await call('PUT', pathOf(CHOSEN), t, { listings: [season('anilist:990', 1, { episodes: { from: 1, to: 2 } }), season('anilist:991', 2, { episodes: { from: 1, to: 1 } })] });
    expect(put.status).toBe(200);
    const body = (await put.json()) as DiscListings;
    expect(body.listings).toEqual([
      { titleId: 'anilist:990', season: 1, playlistId: null, episodes: { from: 1, to: 2 }, titleName: 'Paper Kite', found: 3 },
      { titleId: 'anilist:991', season: 2, playlistId: null, episodes: { from: 1, to: 1 }, titleName: 'Paper Kite', found: 3 },
    ]);
    expect((await (await call('GET', pathOf(CHOSEN), t)).json() as DiscListings).listings).toHaveLength(2);
    expect((await call('PUT', pathOf(CHOSEN), t, { listings: [] })).status).toBe(200);
    expect(owner.snapshot().discListings?.has(CHOSEN.discId) ?? false).toBe(false);
  });

  it('leaves found out for a listing whose title the catalogue doesn\'t hold yet', async () => {
    const t = await ownerToken();
    const body = (await (await call('PUT', pathOf(CHOSEN), t, { listings: [season('anilist:5000', 1, { episodes: { from: 1, to: 1 } })] })).json()) as DiscListings;
    expect(body.listings[0]).toMatchObject({ titleId: 'anilist:5000', season: 1 });
    expect('found' in body.listings[0]!).toBe(false);
  });

  it('gives found null for a season with no runtime', async () => {
    const t = await ownerToken();
    const series = owner.createTitle('series', 'Lantern Road', 2);
    const body = (await (await call('PUT', pathOf(CHOSEN), t, { listings: [season(series.id, 1)] })).json()) as DiscListings;
    expect(body.listings[0]).toMatchObject({ titleId: series.id, found: null });
  });

  it('saves the match as the owner choice when listings are set, and keeps an existing choice as it is', async () => {
    const t = await ownerToken();
    expect(owner.snapshot().choices.has(MATCHED.discId)).toBe(false);
    expect((await call('PUT', pathOf(MATCHED), t, { listings: [] })).status).toBe(200);
    expect(owner.snapshot().choices.has(MATCHED.discId)).toBe(false);
    expect((await call('PUT', pathOf(MATCHED), t, { listings: [season('anilist:991', 2)] })).status).toBe(200);
    expect(owner.snapshot().choices.get(MATCHED.discId)).toEqual({ kind: 'title', titleId: 'anilist:990', season: 1, disc: null, volume: 2 });
    expect(((await (await call('GET', pathOf(MATCHED), t)).json()) as DiscListings).own?.fromMatch).toBe(false);
    const before = owner.snapshot().choices.get(CHOSEN.discId);
    expect((await call('PUT', pathOf(CHOSEN), t, { listings: [season('anilist:991', 2)] })).status).toBe(200);
    expect(owner.snapshot().choices.get(CHOSEN.discId)).toEqual(before);
  });

  it('refuses malformed lists, duplicates, an own movie with a season, unknown playlists and discs, and a guest', async () => {
    const t = await ownerToken();
    const bad = [
      {}, { listings: 'x' }, { listings: [{}] }, { listings: [season('nonsense', 1)] }, { listings: [season('anilist:991', 0)] },
      { listings: [season('anilist:991', 1, { episodes: { from: 3, to: 2 } })] }, { listings: [season('anilist:991', 1, { episodes: { from: 0, to: 2 } })] },
      { listings: [season('anilist:991', 1, { episodes: { from: 1, to: 2 }, playlistId: '00001' })] },
      { listings: [season('anilist:991', 2), season('anilist:991', 2)] },
      { listings: Array.from({ length: 9 }, (_, i) => season('anilist:991', i + 1)) },
    ];
    for (const body of bad) {
      const res = await call('PUT', pathOf(CHOSEN), t, body);
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad listings']);
    }
    const lacks = await call('PUT', pathOf(CHOSEN), t, { listings: [season('anilist:991', 2, { playlistId: '00077' })] });
    expect([lacks.status, ((await lacks.json()) as { error: string }).error]).toEqual([400, 'unknown playlist']);
    const noOwn = await call('PUT', pathOf(CHOSEN), t, { listings: [season('own:00000000-0000-4000-8000-000000000000', 1)] });
    expect([noOwn.status, ((await noOwn.json()) as { error: string }).error]).toEqual([400, 'unknown title']);
    expect((await call('GET', '/admin/discs/nope/listings', t)).status).toBe(404);
    const guest = await paired({ newPerson: { name: 'Guest', owner: false } }, 'Phone');
    expect((await call('GET', pathOf(CHOSEN), guest)).status).toBe(403);
    expect(owner.snapshot().discListings?.size ?? 0).toBe(0);
  });

  it('refuses an own movie with a season and an own series past its seasons', async () => {
    const t = await ownerToken();
    const series = owner.createTitle('series', 'Lantern Road', 2);
    const movie = owner.createTitle('movie', 'Lantern Film', null);
    for (const l of [season(movie.id, 1), season(series.id, 3), { titleId: series.id, season: null, playlistId: null, episodes: null }]) {
      const res = await call('PUT', pathOf(CHOSEN), t, { listings: [l] });
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'unknown title']);
    }
    expect((await call('PUT', pathOf(CHOSEN), t, { listings: [season(series.id, 2)] })).status).toBe(200);
  });

  it('answers only film listings on films, and a films PUT keeps the season listings', async () => {
    const t = await ownerToken();
    const film = { titleId: FILM.id, season: null, playlistId: '00001', episodes: null };
    expect((await call('PUT', pathOf(CHOSEN), t, { listings: [season('anilist:991', 2), film] })).status).toBe(200);
    const films = (await (await call('GET', pathOf(CHOSEN, 'films'), t)).json()) as DiscFilms;
    expect(films.films.map((f) => [f.titleId, f.playlistId])).toEqual([[FILM.id, '00001']]);
    expect((await call('PUT', pathOf(CHOSEN, 'films'), t, { films: [] })).status).toBe(200);
    const left = (await (await call('GET', pathOf(CHOSEN), t)).json()) as DiscListings;
    expect(left.listings.map((l) => [l.titleId, l.season])).toEqual([['anilist:991', 2]]);
  });
  it('refuses a film that repeats a season-null listing with episodes, keeping the file loadable, and answers it as no film', async () => {
    const t = await ownerToken();
    const share = { titleId: FILM.id, season: null, playlistId: null, episodes: { from: 1, to: 2 } };
    expect((await call('PUT', pathOf(CHOSEN), t, { listings: [share] })).status).toBe(200);
    const films = (await (await call('GET', pathOf(CHOSEN, 'films'), t)).json()) as DiscFilms;
    expect(films.films).toEqual([]);
    const res = await call('PUT', pathOf(CHOSEN, 'films'), t, { films: [{ titleId: FILM.id, playlistId: null }] });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad films']);
    expect(owner.snapshot().discListings!.get(CHOSEN.discId)).toEqual([share]);
  });

  it('answers a failed write of the films as a server error, not as bad films', async () => {
    const t = await ownerToken();
    vi.spyOn(owner, 'setDiscFilms').mockImplementation(() => {
      throw new Error('disk full');
    });
    const res = await call('PUT', pathOf(CHOSEN, 'films'), t, { films: [{ titleId: FILM.id, playlistId: null }] });
    expect(res.status).toBe(500);
  });

  it('refuses films that would take the kept listings past eight', async () => {
    const t = await ownerToken();
    const six = Array.from({ length: 6 }, (_, i) => season(`anilist:${1000 + i}`, 1));
    expect((await call('PUT', pathOf(CHOSEN), t, { listings: six })).status).toBe(200);
    const res = await call('PUT', pathOf(CHOSEN, 'films'), t, { films: [1, 2, 3].map((n) => ({ titleId: `tmdb-movie:${n}`, playlistId: null })) });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad films']);
    expect(owner.snapshot().discListings!.get(CHOSEN.discId)).toHaveLength(6);
  });

  it('labels an owner choice by the season it names, not the first season showing the disc', async () => {
    const t = await ownerToken();
    owner.setChoice(CHOSEN.discId, CHOSEN.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 2, disc: null, volume: 3 });
    await service.runNow();
    const own = ((await (await call('GET', pathOf(CHOSEN), t)).json()) as DiscListings).own;
    expect(own).toMatchObject({ titleId: 'anilist:990', season: 2, fromMatch: false });
    expect(own?.label).toBe('Season 2');
  });
});
