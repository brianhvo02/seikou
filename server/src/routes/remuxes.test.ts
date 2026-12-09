// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appHandlers } from '../app';
import { Auth } from '../auth';
import { BdjStore } from '../bdj-store';
import { createServer, handle, markChannelRequest } from '../http';
import { Library } from '../library';
import { RemuxStore } from '../remuxes/store';
import { Store } from '../store';

let tmp: string;
let dir: string;
let base = '';
let close: (() => void) | undefined;
let auth: Auth;
let free: number;
let handlers: ReturnType<typeof appHandlers>;

async function start(configured = true): Promise<void> {
  const data = join(tmp, 'data');
  dir = join(tmp, 'remux');
  mkdirSync(dir, { recursive: true });
  auth = new Auth(new Store(data), Date.now);
  const library = new Library([], join(data, 'library.json'), { scanPauseMs: 0 });
  const remuxes = new RemuxStore({ dir, dataDir: data, log: () => {}, freeBytes: async () => free });
  handlers = appHandlers({ auth, library, bdjStore: new BdjStore(data), publicBase: 'https://nas.example/bluray/api/', ...(configured ? { remuxes } : {}) });
  const server = createServer(handlers);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    server.close();
    server.closeAllConnections();
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'remux-routes-'));
  free = 1e15;
});
afterEach(() => {
  close?.();
  rmSync(tmp, { recursive: true, force: true });
});

async function token(name: string, owner: boolean): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const { code } = auth.createCode({ newPerson: { name, owner } });
  const device = auth.redeem(code, `${name}'s phone`, jwk)!;
  const challenge = auth.challenge(device.id)!;
  const signature = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(challenge))).toString('base64url');
  return auth.startSession(device.id, challenge, signature)!.token;
}

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const mkv = (text: string): Buffer => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(text)]);
const call = (method: string, path: string, t: string, init: { body?: Buffer | string; headers?: Record<string, string> } = {}): Promise<Response> =>
  fetch(`${base}/api/remuxes/${path}`, { method, headers: { Authorization: `Bearer ${t}`, ...init.headers }, ...(init.body !== undefined ? { body: init.body } : {}) });
const create = (t: string, body: unknown): Promise<Response> => call('POST', 'uploads', t, { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const put = (t: string, id: string, bytes: Buffer, a: number, b: number): Promise<Response> =>
  call('PUT', `uploads/${id}`, t, { body: bytes.subarray(a, b + 1), headers: { 'Content-Range': `bytes ${a}-${b}/${bytes.length}` } });

describe('remux routes', () => {
  it('uploads in two chunks, resumes the open upload, and files the remux at its path', async () => {
    await start();
    const t = await token('Owner', true);
    const bytes = mkv('Lantern Road episode one '.repeat(40));
    const open = { size: bytes.length, sha256: sha(bytes), folder: 'Lantern Road S01 [grp]', file: 'Lantern Road - S01E01 [grp].mkv' };
    const r = await create(t, open);
    expect(r.status).toBe(200);
    const { id, ranges } = (await r.json()) as { id: string; ranges: unknown };
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(ranges).toEqual([]);
    expect((await put(t, id, bytes, 0, 99)).status).toBe(204);
    // the POST answered again (its answer lost): the same upload, with what it holds
    expect(await (await create(t, open)).json()).toEqual({ id, ranges: [[0, 99]] });
    expect(await (await call('GET', `uploads/${id}`, t)).json()).toEqual({ size: bytes.length, ranges: [[0, 99]] });
    const early = await call('POST', `uploads/${id}/complete`, t);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'incomplete', missing: [[100, bytes.length - 1]] });
    expect((await put(t, id, bytes, 100, bytes.length - 1)).status).toBe(204);
    const done = await call('POST', `uploads/${id}/complete`, t);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ path: 'Lantern Road S01 [grp]/Lantern Road - S01E01 [grp].mkv' });
    expect(readFileSync(join(dir, open.folder, open.file)).equals(bytes)).toBe(true);
    // the upload is gone once filed
    expect((await call('GET', `uploads/${id}`, t)).status).toBe(404);
    expect(await (await call('GET', 'folders', t)).json()).toEqual({ folders: [{ name: 'Lantern Road S01 [grp]', files: ['Lantern Road - S01E01 [grp].mkv'] }] });
  });

  it('answers the status', async () => {
    await start();
    free = 5e12;
    const t = await token('Owner', true);
    const r = await call('GET', 'status', t);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ configured: true, available: true, freeBytes: 5e12 });
    renameSync(dir, `${dir}-away`);
    expect(await (await call('GET', 'status', t)).json()).toEqual({ configured: true, available: false, freeBytes: null });
    const folders = await call('GET', 'folders', t);
    expect(folders.status).toBe(503);
    expect(await folders.json()).toMatchObject({ error: 'folder-unavailable' });
  });

  it('refuses a path out of the folder (400 bad-path) and writes nothing', async () => {
    await start();
    const t = await token('Owner', true);
    const bytes = mkv('x');
    for (const [folder, file] of [['..', 'a.mkv'], ['ok', '../../a.mkv'], ['/etc', 'a.mkv'], ['ok', 'Extras/../../a.mkv']]) {
      const r = await create(t, { size: bytes.length, sha256: sha(bytes), folder, file });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: 'bad-path' });
    }
    expect(existsSync(join(tmp, 'a.mkv'))).toBe(false);
  });

  it('refuses a file that is there (409 exists) unless replace is asked', async () => {
    await start();
    const t = await token('Owner', true);
    mkdirSync(join(dir, 'Rel'));
    writeFileSync(join(dir, 'Rel', 'a.mkv'), mkv('old'));
    const bytes = mkv('new');
    const r = await create(t, { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv' });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'exists' });
    const { id } = (await (await create(t, { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv', replace: true })).json()) as { id: string };
    await put(t, id, bytes, 0, bytes.length - 1);
    expect(await (await call('POST', `uploads/${id}/complete`, t)).json()).toEqual({ path: 'Rel/a.mkv' });
    expect(readFileSync(join(dir, 'Rel', 'a.mkv')).equals(bytes)).toBe(true);
  });

  it('refuses a file that is not Matroska (422 bad-file) and aborts on DELETE', async () => {
    await start();
    const t = await token('Owner', true);
    const bytes = Buffer.from('plain text');
    const { id } = (await (await create(t, { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv' })).json()) as { id: string };
    await put(t, id, bytes, 0, bytes.length - 1);
    const r = await call('POST', `uploads/${id}/complete`, t);
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ error: 'bad-file' });
    expect((await call('DELETE', `uploads/${id}`, t)).status).toBe(204);
    expect((await call('GET', `uploads/${id}`, t)).status).toBe(404);
  });

  it('answers no-room (507) and too many open uploads (429)', async () => {
    await start();
    const t = await token('Owner', true);
    const bytes = mkv('x');
    for (let n = 0; n < 8; n++) expect((await create(t, { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: `${n}.mkv` })).status).toBe(200);
    const many = await create(t, { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: '9.mkv' });
    expect(many.status).toBe(429);
    expect(await many.json()).toEqual({ error: 'too-many-uploads' });
    free = 10;
    const g = await token('Second owner', true);
    const room = await create(g, { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'x.mkv' });
    expect(room.status).toBe(507);
    expect(await room.json()).toEqual({ error: 'no-room' });
  });

  it('a guest device gets 403 forbidden on every route', async () => {
    await start();
    const g = await token('Guest', false);
    for (const [method, path] of [['GET', 'status'], ['GET', 'folders'], ['POST', 'uploads'], ['GET', 'uploads/0123456789abcdef'], ['POST', 'uploads/0123456789abcdef/complete']]) {
      const r = await call(method!, path!, g, method === 'POST' ? { body: '{}', headers: { 'Content-Type': 'application/json' } } : {});
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: 'forbidden' });
    }
  });

  it('without a remux folder every route answers 404 not-configured', async () => {
    await start(false);
    const t = await token('Owner', true);
    for (const [method, path] of [['GET', 'status'], ['GET', 'folders'], ['POST', 'uploads'], ['GET', 'uploads/0123456789abcdef']]) {
      const r = await call(method!, path!, t, method === 'POST' ? { body: '{}', headers: { 'Content-Type': 'application/json' } } : {});
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'not-configured' });
    }
  });

  it('a request without a token gets 401', async () => {
    await start();
    expect((await fetch(`${base}/api/remuxes/status`)).status).toBe(401);
  });

  it('a WebRTC request gets 403 https-only', async () => {
    await start();
    const t = await token('Owner', true);
    const req = Object.assign(Readable.from([]), { method: 'POST', url: '/api/remuxes/uploads', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' } }) as unknown as IncomingMessage;
    markChannelRequest(req);
    const res = await handle(handlers, req);
    expect(res.status).toBe(403);
    expect(JSON.parse(String(res.body))).toEqual({ error: 'https-only' });
  });

  it('a wrong method gets 405', async () => {
    await start();
    const t = await token('Owner', true);
    expect((await call('DELETE', 'status', t)).status).toBe(405);
    expect((await call('PUT', 'uploads', t)).status).toBe(405);
  });
});
