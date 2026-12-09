// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UploadError } from '../uploads/resumable';
import { RemuxStore } from './store';

let tmp: string;
let dir: string;
let store: RemuxStore;
let free: number;

const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const mkv = (text: string): Buffer => Buffer.concat([EBML, Buffer.from(text)]);
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const body = (b: Buffer) => async function* (): AsyncIterable<Buffer> {
  yield b;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'remuxes-'));
  dir = join(tmp, 'remux');
  mkdirSync(dir);
  free = 1e15;
  store = new RemuxStore({ dir, dataDir: join(tmp, 'data'), log: () => {}, freeBytes: async () => free });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Opens, sends and completes `bytes` as `folder/file`. */
async function send(bytes: Buffer, folder: string, file: string, replace?: boolean): Promise<{ path: string }> {
  const id = await store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder, file, ...(replace === undefined ? {} : { replace }) });
  await store.put(id, 0, bytes.length - 1, bytes.length, body(bytes));
  return store.complete(id);
}

async function refusal(p: Promise<unknown>): Promise<{ status: number; message: string }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof UploadError) return { status: err.status, message: err.message };
    throw err;
  }
  throw new Error('not refused');
}

describe('RemuxStore', () => {
  it('files a completed upload at <dir>/<folder>/<file> and removes the partial', async () => {
    const bytes = mkv('episode one');
    expect(await send(bytes, 'Lantern Road S01 [grp]', 'Lantern Road - S01E01 [grp].mkv')).toEqual({ path: 'Lantern Road S01 [grp]/Lantern Road - S01E01 [grp].mkv' });
    expect(readFileSync(join(dir, 'Lantern Road S01 [grp]', 'Lantern Road - S01E01 [grp].mkv'))).toEqual(bytes);
    expect(readdirSync(join(dir, '.uploads'))).toEqual([]);
  });

  it('files an extra under Extras/', async () => {
    const bytes = mkv('creditless opening');
    expect(await send(bytes, 'Lantern Road S01 [grp]', 'Extras/Lantern Road - NCOP [grp].mkv')).toEqual({ path: 'Lantern Road S01 [grp]/Extras/Lantern Road - NCOP [grp].mkv' });
    expect(readFileSync(join(dir, 'Lantern Road S01 [grp]', 'Extras', 'Lantern Road - NCOP [grp].mkv'))).toEqual(bytes);
  });

  it.each([
    ['', 'a.mkv'], ['.', 'a.mkv'], ['..', 'a.mkv'], ['.hidden', 'a.mkv'], ['a/b', 'a.mkv'], ['a\\b', 'a.mkv'], ['a\0b', 'a.mkv'], ['a\nb', 'a.mkv'],
    ['x'.repeat(241), 'a.mkv'], ['/abs', 'a.mkv'], ['ok', ''], ['ok', 'a.mp4'], ['ok', '.mkv'], ['ok', '../a.mkv'], ['ok', '/a.mkv'], ['ok', 'Other/a.mkv'],
    ['ok', 'Extras/../a.mkv'], ['ok', 'Extras/Deeper/a.mkv'], ['ok', 'a\\b.mkv'], ['ok', `${'x'.repeat(237)}.mkv`], ['ok', 'a\u0007.mkv'], [3, 'a.mkv'], ['ok', null], ['灯'.repeat(81), 'a.mkv'], ['ok', `${'灯'.repeat(79)}.mkv`],
  ])('refuses the folder %j with the file %j as bad-path', async (folder, file) => {
    const bytes = mkv('x');
    expect(await refusal(store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder, file }))).toEqual({ status: 400, message: 'bad-path' });
  });

  it('takes a name of exactly 240 characters', async () => {
    const file = `${'x'.repeat(236)}.mkv`;
    const bytes = mkv('x');
    expect((await send(bytes, 'f'.repeat(240), file)).path).toBe(`${'f'.repeat(240)}/${file}`);
  });

  it('refuses a release folder or Extras that is a symlink out of the folder, writing nothing there', async () => {
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(dir, 'Linked'));
    const bytes = mkv('x');
    expect(await refusal(send(bytes, 'Linked', 'a.mkv'))).toEqual({ status: 400, message: 'bad-path' });
    mkdirSync(join(dir, 'Real'));
    symlinkSync(outside, join(dir, 'Real', 'Extras'));
    expect(await refusal(send(bytes, 'Real', 'Extras/a.mkv'))).toEqual({ status: 400, message: 'bad-path' });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a symlinked Extras made after the upload opened', async () => {
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    mkdirSync(join(dir, 'Real'));
    const bytes = mkv('x');
    const id = await store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Real', file: 'Extras/a.mkv' });
    await store.put(id, 0, bytes.length - 1, bytes.length, body(bytes));
    symlinkSync(outside, join(dir, 'Real', 'Extras'));
    expect(await refusal(store.complete(id))).toEqual({ status: 400, message: 'bad-path' });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a file that is there (409 exists) unless opened with replace, which swaps it in', async () => {
    mkdirSync(join(dir, 'Rel'));
    writeFileSync(join(dir, 'Rel', 'a.mkv'), mkv('old'));
    const bytes = mkv('new');
    expect(await refusal(send(bytes, 'Rel', 'a.mkv'))).toEqual({ status: 409, message: 'exists' });
    expect(await send(bytes, 'Rel', 'a.mkv', true)).toEqual({ path: 'Rel/a.mkv' });
    expect(readFileSync(join(dir, 'Rel', 'a.mkv'))).toEqual(bytes);
  });

  it('refuses at completion a file that appeared after the upload opened, keeping the upload', async () => {
    const bytes = mkv('new');
    const id = await store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv' });
    await store.put(id, 0, bytes.length - 1, bytes.length, body(bytes));
    mkdirSync(join(dir, 'Rel'));
    writeFileSync(join(dir, 'Rel', 'a.mkv'), mkv('old'));
    expect(await refusal(store.complete(id))).toEqual({ status: 409, message: 'exists' });
    expect(readFileSync(join(dir, 'Rel', 'a.mkv'))).toEqual(mkv('old'));
    expect((await store.status(id)).ranges).toEqual([[0, bytes.length - 1]]);
  });

  it('refuses a file that is not Matroska as bad-file (422)', async () => {
    const bytes = Buffer.from('not a matroska file');
    expect(await refusal(send(bytes, 'Rel', 'a.mkv'))).toEqual({ status: 422, message: 'bad-file' });
    expect(existsSync(join(dir, 'Rel', 'a.mkv'))).toBe(false);
  });

  it('refuses with folder-unavailable (503) while the remux folder is missing', async () => {
    rmSync(dir, { recursive: true });
    const bytes = mkv('x');
    expect(await refusal(store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv' }))).toEqual({ status: 503, message: 'folder-unavailable' });
    expect(existsSync(dir)).toBe(false);
    await expect(store.state()).resolves.toEqual({ available: false, freeBytes: null });
    expect(await refusal(store.folders())).toEqual({ status: 503, message: 'folder-unavailable' });
  });

  it('refuses at completion when the folder went missing, and resumes once it is back', async () => {
    const bytes = mkv('x');
    const id = await store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv' });
    await store.put(id, 0, bytes.length - 1, bytes.length, body(bytes));
    const aside = join(tmp, 'aside');
    // the drive unmounted: the folder (and the partial with it) is gone from its path
    renameSync(dir, aside);
    expect(await refusal(store.complete(id))).toEqual({ status: 503, message: 'folder-unavailable' });
    expect(await refusal(store.status(id))).toEqual({ status: 503, message: 'folder-unavailable' });
    expect(existsSync(dir)).toBe(false);
    renameSync(aside, dir);
    expect(await store.complete(id)).toEqual({ path: 'Rel/a.mkv' });
  });

  it('after a first upload, refuses an emptied folder (an unmounted mountpoint) everywhere, and resumes once its contents are back', async () => {
    await send(mkv('first'), 'Rel', 'a.mkv');
    expect(existsSync(join(dir, '.seikou-remux'))).toBe(true);
    const bytes = mkv('second');
    const id = await store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'b.mkv' });
    await store.put(id, 0, 3, bytes.length, body(bytes.subarray(0, 4)));
    // the drive unmounted: its contents gone, an empty mountpoint left behind
    const aside = join(tmp, 'drive');
    renameSync(dir, aside);
    mkdirSync(dir);
    const unavailable = { status: 503, message: 'folder-unavailable' };
    expect(await refusal(store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'c.mkv' }))).toEqual(unavailable);
    expect(await refusal(store.put(id, 4, bytes.length - 1, bytes.length, body(bytes.subarray(4))))).toEqual(unavailable);
    expect(await refusal(store.status(id))).toEqual(unavailable);
    expect(await refusal(store.complete(id))).toEqual(unavailable);
    expect(await refusal(store.folders())).toEqual(unavailable);
    await expect(store.state()).resolves.toEqual({ available: false, freeBytes: null });
    expect(readdirSync(dir)).toEqual([]);
    // a restarted server remembers too
    const fresh = new RemuxStore({ dir, dataDir: join(tmp, 'data'), log: () => {}, freeBytes: async () => free });
    expect(await refusal(fresh.status(id))).toEqual(unavailable);
    // mounted again
    rmSync(dir, { recursive: true });
    renameSync(aside, dir);
    expect((await store.status(id)).ranges).toEqual([[0, 3]]);
    await store.put(id, 4, bytes.length - 1, bytes.length, body(bytes.subarray(4)));
    expect(await store.complete(id)).toEqual({ path: 'Rel/b.mkv' });
  });

  it('takes an empty folder that has never held an upload', async () => {
    await expect(store.state()).resolves.toMatchObject({ available: true });
    expect((await send(mkv('x'), 'Rel', 'a.mkv')).path).toBe('Rel/a.mkv');
  });

  it('refuses when there is no room (507)', async () => {
    free = 10;
    const bytes = mkv('x');
    expect(await refusal(store.create('dev1', { size: bytes.length, sha256: sha(bytes), folder: 'Rel', file: 'a.mkv' }))).toEqual({ status: 507, message: 'no-room' });
  });

  it('answers its state', async () => {
    free = 12345;
    await expect(store.state()).resolves.toEqual({ available: true, freeBytes: 12345 });
  });

  it('lists the release folders and their .mkv files, Extras included, skipping dot-entries and uploads', async () => {
    const bytes = mkv('x');
    await send(bytes, 'Lantern Road S01 [grp]', 'Lantern Road - S01E02 [grp].mkv');
    await send(bytes, 'Lantern Road S01 [grp]', 'Lantern Road - S01E01 [grp].mkv');
    await send(bytes, 'Lantern Road S01 [grp]', 'Extras/NCOP.mkv');
    writeFileSync(join(dir, 'Lantern Road S01 [grp]', '.DS_Store'), 'x');
    writeFileSync(join(dir, 'Lantern Road S01 [grp]', 'notes.txt'), 'x');
    mkdirSync(join(dir, '.hidden'));
    mkdirSync(join(dir, 'Starfall Wanderer [grp]'));
    writeFileSync(join(dir, 'loose.mkv'), 'x');
    const open = mkv('y');
    await store.create('dev1', { size: open.length, sha256: sha(open), folder: 'Other', file: 'a.mkv' });
    expect(await store.folders()).toEqual([
      { name: 'Lantern Road S01 [grp]', files: ['Extras/NCOP.mkv', 'Lantern Road - S01E01 [grp].mkv', 'Lantern Road - S01E02 [grp].mkv'] },
      { name: 'Starfall Wanderer [grp]', files: [] },
    ]);
  });
});
