// SPDX-License-Identifier: LGPL-3.0-or-later
import { lstat, mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isCode, replaceAtomically } from '@seikou/titles/atomic-json';
import { ResumableUploads, UploadError } from '../uploads/resumable';
import type { ByteRange } from '../uploads/resumable';

/** What `RemuxStore` needs: the remux folder and test hooks. */
export interface RemuxStoreOptions {
  /** The remux folder (`REMUX_DIR`); never made here. */
  dir: string;
  /** The server's data folder, where `remux-folder.json` records that the remux folder has been used. */
  dataDir: string;
  /** Receives one line for each event worth keeping (a stale upload removed). */
  log: (message: string) => void;
  /** The clock in milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** Free bytes on the folder's disk; default `statfs`. */
  freeBytes?: (dir: string) => Promise<number>;
}

/** A release folder at the top of the remux folder and its `.mkv` files (`Extras/<name>.mkv` included), sorted. */
export interface RemuxFolderListing {
  name: string;
  files: string[];
}

/** Why an upload is refused while the remux folder is missing (the drive not mounted, say). */
export const REMUX_FOLDER_UNAVAILABLE_MESSAGE = "The remux folder isn't available. Check that the drive is mounted, then try again.";

/** The longest folder or file name taken. */
const NAME_MAX = 240;
const EXTRAS = 'Extras';
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
/** The file the store leaves in the remux folder on its first upload, so an emptied mountpoint is told from the drive. */
export const REMUX_SENTINEL = '.seikou-remux';
/** The record in the data folder that the sentinel was written, so its absence later means the drive is gone. */
const MARKER = 'remux-folder.json';

interface RemuxTarget {
  folder: string;
  file: string;
  replace: boolean;
}

/** One path segment: 1–240 characters, no separator, NUL or control character, not starting with `.` (so never `.` or `..`). */
function segment(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= NAME_MAX && !value.startsWith('.') && !/[/\\\u0000-\u001f\u007f]/.test(value);
}

const badPath = (): UploadError => new UploadError(400, 'bad-path');

/**
 * The path parts of `folder` and `file` under the remux folder, or a 400 `bad-path` refusal: `folder` one segment,
 * `file` `<name>.mkv` or `Extras/<name>.mkv` with `<name>.mkv` one segment.
 */
export function remuxPath(folder: unknown, file: unknown): string[] {
  if (!segment(folder) || typeof file !== 'string') throw badPath();
  const parts = file.startsWith(`${EXTRAS}/`) ? [EXTRAS, file.slice(EXTRAS.length + 1)] : [file];
  const name = parts[parts.length - 1]!;
  if (!segment(name) || !name.endsWith('.mkv')) throw badPath();
  return [folder, ...parts];
}

/**
 * The owner's finished remuxes, uploaded resumably into `<dir>/.uploads/` and filed at `<dir>/<folder>/<file>` by one
 * rename. A file already at the path is refused with 409 `exists` unless the upload was opened with `replace: true`.
 * The release folder and `Extras` are made when missing and refused (400 `bad-path`) when they are anything but real
 * directories, so a symlink can't carry a file out of the folder. Every call refuses with 503 `folder-unavailable`
 * while the remux folder is missing, or, once an upload has been opened, while it lacks the `.seikou-remux` sentinel
 * that first upload left there (`<dataDir>/remux-folder.json` records it): when `REMUX_MOUNT` is the drive's own
 * mountpoint, an unmounted drive leaves an empty folder on the system disk, and nothing must be written there.
 */
export class RemuxStore {
  private readonly core: ResumableUploads<RemuxTarget, { path: string }>;

  constructor(private readonly opts: RemuxStoreOptions) {
    this.core = new ResumableUploads<RemuxTarget, { path: string }>({
      dir: opts.dir,
      label: 'remuxes',
      log: opts.log,
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.freeBytes ? { freeBytes: opts.freeBytes } : {}),
      validate: async (input) => {
        const parts = remuxPath(input.folder, input.file);
        if (input.replace !== undefined && typeof input.replace !== 'boolean') throw new UploadError(400, 'bad replace');
        const target = { folder: parts[0]!, file: parts.slice(1).join('/'), replace: input.replace === true };
        // before the core's own check: placeFor's lstat answers mean nothing on an absent drive, so 503 wins over exists
        await this.checkFolder();
        await this.markUsed();
        await this.placeFor(target);
        return { name: `${target.folder}/${target.file}`, extra: target };
      },
      checkFolder: () => this.checkFolder(),
      finish: (_id, partial, meta, forget) => this.file(partial, meta, forget),
    });
  }

  private async checkFolder(): Promise<void> {
    const refuse = (): UploadError => new UploadError(503, 'folder-unavailable', { message: REMUX_FOLDER_UNAVAILABLE_MESSAGE });
    try {
      if (!(await stat(this.opts.dir)).isDirectory()) throw refuse();
    } catch (err) {
      if (err instanceof UploadError) throw err;
      if (isCode(err, 'ENOENT') || isCode(err, 'ENOTDIR')) throw refuse();
      throw err;
    }
    if (!(await this.used())) return;
    try {
      await stat(join(this.opts.dir, REMUX_SENTINEL));
    } catch (err) {
      if (isCode(err, 'ENOENT') || isCode(err, 'ENOTDIR')) throw refuse();
      throw err;
    }
  }

  private seen = false;

  /** Whether the folder has held an upload before (and so must hold the sentinel). */
  private async used(): Promise<boolean> {
    if (this.seen) return true;
    try {
      this.seen = (JSON.parse(await readFile(join(this.opts.dataDir, MARKER), 'utf8')) as { seen?: unknown }).seen === true;
    } catch (err) {
      if (!isCode(err, 'ENOENT') && !(err instanceof SyntaxError)) throw err;
    }
    return this.seen;
  }

  /** Writes the sentinel into the folder, then the record that it is there; once only. */
  private async markUsed(): Promise<void> {
    if (await this.used()) return;
    await writeFile(join(this.opts.dir, REMUX_SENTINEL), 'Seikou files remux uploads here. Keep this file: without it the server takes the folder for an unmounted drive.\n');
    await mkdir(this.opts.dataDir, { recursive: true });
    replaceAtomically(join(this.opts.dataDir, MARKER), JSON.stringify({ seen: true }));
    this.seen = true;
  }

  /**
   * The file's absolute path, after checking it lies under the folder, that the folders on the way are real directories
   * or missing, and that nothing is there unless `replace`.
   */
  private async placeFor(target: RemuxTarget): Promise<string> {
    const parts = remuxPath(target.folder, target.file);
    const root = resolve(this.opts.dir);
    const final = resolve(root, ...parts);
    const rel = relative(root, final);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw badPath();
    for (let n = 1; n < parts.length; n++) {
      try {
        if (!(await lstat(join(root, ...parts.slice(0, n)))).isDirectory()) throw badPath();
      } catch (err) {
        if (err instanceof UploadError) throw err;
        if (isCode(err, 'ENOENT')) break;
        throw err;
      }
    }
    try {
      const there = await lstat(final);
      if (there.isDirectory()) throw badPath();
      if (!target.replace) throw new UploadError(409, 'exists');
    } catch (err) {
      if (err instanceof UploadError) throw err;
      if (!isCode(err, 'ENOENT')) throw err;
    }
    return final;
  }

  /** Checks the EBML header and renames the checked file into place. */
  private async file(partial: string, meta: RemuxTarget, forget: () => Promise<void>): Promise<{ path: string }> {
    const head = Buffer.alloc(EBML_MAGIC.length);
    const handle = await open(partial, 'r');
    try {
      await handle.read(head, 0, head.length, 0);
    } finally {
      await handle.close();
    }
    // kept, so the owner can abort it
    if (!head.equals(EBML_MAGIC)) throw new UploadError(422, 'bad-file');
    await this.checkFolder();
    const parts = remuxPath(meta.folder, meta.file);
    await this.placeFor(meta);
    for (let n = 1; n < parts.length; n++) {
      try {
        await mkdir(join(this.opts.dir, ...parts.slice(0, n)));
      } catch (err) {
        if (!isCode(err, 'EEXIST')) throw err;
      }
    }
    // the folders now exist: check again that none of them is a link out
    const final = await this.placeFor(meta);
    // a link swapped in between this check and the rename would be followed; accepted: only the server and the
    // owner write in the folder, and the owner could place any file there anyway
    await rename(partial, final);
    await forget();
    return { path: `${meta.folder}/${meta.file}` };
  }

  /**
   * Opens an upload of `{ size, sha256, folder, file, replace? }` and answers its id; the path rules and `exists` are
   * checked here and again at completion. The same device opening the same path with the same size and hash gets its
   * open upload back.
   */
  create(deviceId: string, input: Record<string, unknown>): Promise<string> {
    return this.core.create(deviceId, input);
  }

  /** The upload's size and the byte ranges stored so far. Throws `UploadError` 404 for an unknown upload. */
  async status(id: string): Promise<{ size: number; ranges: ByteRange[] }> {
    await this.checkFolder();
    return this.core.status(id);
  }

  /** Writes the body (exactly `b - a + 1` bytes) at offset `a`; `size` is what the request named. */
  async put(id: string, a: number, b: number, size: number, body: () => AsyncIterable<Buffer>): Promise<void> {
    await this.checkFolder();
    return this.core.put(id, a, b, size, body);
  }

  /** Checks and files the upload; answers its path under the remux folder, `<folder>/<file>`. */
  async complete(id: string): Promise<{ path: string }> {
    await this.checkFolder();
    return this.core.complete(id);
  }

  /** Discards an open upload and its bytes. Throws `UploadError` 404 for an unknown upload. */
  async abort(id: string): Promise<void> {
    await this.checkFolder();
    return this.core.abort(id);
  }

  /** Removes uploads untouched for 24 h (and partial files left without a record). */
  sweep(): Promise<number> {
    return this.core.sweep();
  }

  /** Whether the remux folder is there, and the free bytes on its disk (null when it isn't or they can't be read). */
  async state(): Promise<{ available: boolean; freeBytes: number | null }> {
    try {
      await this.checkFolder();
    } catch (err) {
      if (err instanceof UploadError) return { available: false, freeBytes: null };
      throw err;
    }
    let freeBytes: number | null;
    try {
      freeBytes = await this.core.free();
    } catch {
      freeBytes = null;
    }
    return { available: true, freeBytes };
  }

  /** The release folders and their `.mkv` files; dot-entries, links and `.uploads` are left out. */
  async folders(): Promise<RemuxFolderListing[]> {
    await this.checkFolder();
    const out: RemuxFolderListing[] = [];
    for (const entry of await readdir(this.opts.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const files: string[] = [];
      const add = async (sub: string[], prefix: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(join(this.opts.dir, entry.name, ...sub), { withFileTypes: true });
        } catch (err) {
          if (isCode(err, 'ENOENT') || isCode(err, 'ENOTDIR')) return;
          throw err;
        }
        for (const f of entries) {
          if (f.name.startsWith('.')) continue;
          if (f.isFile() && f.name.endsWith('.mkv')) files.push(prefix + f.name);
          else if (sub.length === 0 && f.isDirectory() && f.name === EXTRAS) await add([EXTRAS], `${EXTRAS}/`);
        }
      };
      await add([], '');
      out.push({ name: entry.name, files: files.sort() });
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}
