// SPDX-License-Identifier: LGPL-3.0-or-later
import { lstat, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { openMatroska } from '@seikou/matroska';
import { encodeId } from '@seikou/nas/encode-id';
import { titleFromTags, titlePart } from '@seikou/nas/encode-title';
import type { EncodeTitle } from '@seikou/nas/encode-title';
import { isCode } from '@seikou/titles/atomic-json';
import { ResumableUploads, UploadError } from '../uploads/resumable';
import type { ByteRange } from '../uploads/resumable';
import type { EncodeEntry, EncodeIndex } from './index-store';
import { withFileReader } from './node-reader';

export { MAX_CHUNK_BYTES, MAX_OPEN_PER_DEVICE, ROOM_MARGIN_BYTES, STALE_UPLOAD_MS, UPLOAD_ID, UploadError, mergeRange, missingRanges } from '../uploads/resumable';
export type { ByteRange } from '../uploads/resumable';

/** What `UploadStore` needs: the encodes folder, the index it lists new files in, and test hooks. */
export interface UploadStoreOptions {
  /** The encodes folder. */
  dir: string;
  /** The index a finished upload is listed in. */
  index: EncodeIndex;
  /** Receives one line for each event worth keeping (a stale upload removed). */
  log: (message: string) => void;
  /** The clock in milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** Free bytes on the folder's disk; default `statfs`. */
  freeBytes?: (dir: string) => Promise<number>;
}

/** Why an upload is refused while the encodes folder can't be trusted (the drive not mounted, say). */
export const FOLDER_UNAVAILABLE_MESSAGE = "The encodes folder isn't available. Check that the drive is mounted, then try again.";

const whole = (text: string | undefined): number | null => (text !== undefined && /^[1-9]\d{0,14}$/.test(text.trim()) ? Number(text.trim()) : null);

/**
 * Resumable uploads of encoded episodes into `<dir>/.uploads/<id>.partial`, with `<id>.json` (size, hash, name,
 * the device, the stored ranges). Chunks land anywhere in the preallocated file, in any order and more than once.
 * `complete` checks every byte, the SHA-256 and the tags, then renames the file to `<titlePart>/<episode>.mkv` and
 * lists it; an existing file there is replaced only by that rename.
 */
export class UploadStore {
  private readonly core: ResumableUploads<object, { entry: EncodeEntry | null; filed: string }>;

  constructor(private readonly opts: UploadStoreOptions) {
    this.core = new ResumableUploads({
      dir: opts.dir,
      label: 'encodes',
      log: opts.log,
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.freeBytes ? { freeBytes: opts.freeBytes } : {}),
      validate: (input) => {
        const { name } = input;
        if (typeof name !== 'string' || name === '' || name.length > 255) throw new UploadError(400, 'bad name');
        return { name, extra: {} };
      },
      checkFolder: () => this.checkFolder(),
      finish: (id, partial, _meta, forget) => this.file(id, partial, forget),
    });
  }

  /**
   * Refuses (503 `encodes-folder-unavailable`) when the encodes folder is missing or not a directory, or the index
   * reports it missing or empty while it still lists episodes: an upload must never land on the empty mountpoint of an
   * unmounted drive. The folder itself is never made here.
   */
  private async checkFolder(): Promise<void> {
    const refuse = (): UploadError => new UploadError(503, 'encodes-folder-unavailable', { message: FOLDER_UNAVAILABLE_MESSAGE });
    try {
      if (!(await stat(this.opts.dir)).isDirectory()) throw refuse();
    } catch (err) {
      if (err instanceof UploadError) throw err;
      if (isCode(err, 'ENOENT') || isCode(err, 'ENOTDIR')) throw refuse();
      throw err;
    }
    const state = this.opts.index.state();
    if (state.rootMissing || state.rootEmpty) throw refuse();
  }

  /**
   * Opens an upload and answers its id; one creation at a time, so the same-name and room checks can't both pass for
   * two POSTs. An open upload of the same name is 409 `in-progress` when another device made it; when this device did,
   * its id is answered again if size and hash match (a POST whose answer was lost is resumed, not locked out), and it
   * is dropped for the new upload if they don't (a re-encode whose old upload id was lost).
   */
  create(deviceId: string, input: Record<string, unknown>): Promise<string> {
    return this.core.create(deviceId, input);
  }

  /** The upload's size and the byte ranges stored so far. Throws `UploadError` 404 for an unknown upload. */
  status(id: string): Promise<{ size: number; ranges: ByteRange[] }> {
    return this.core.status(id);
  }

  /** Writes the body (exactly `b - a + 1` bytes) at offset `a`; `size` is what the request named. */
  put(id: string, a: number, b: number, size: number, body: () => AsyncIterable<Buffer>): Promise<void> {
    return this.core.put(id, a, b, size, body);
  }

  /** `entry` is null when the file was filed but the index could not list it yet (`filed` is its id; the next scan lists it). */
  complete(id: string): Promise<{ entry: EncodeEntry | null; filed: string }> {
    return this.core.complete(id);
  }

  /** Reads the tags, renames the checked file to `<titlePart>/<episode>.mkv` and lists it. */
  private async file(id: string, partial: string, forget: () => Promise<void>): Promise<{ entry: EncodeEntry | null; filed: string }> {
    let title: EncodeTitle | null = null;
    let episode: number | null = null;
    try {
      const mkv = await withFileReader(partial, (reader) => openMatroska(reader));
      title = titleFromTags(mkv.tags);
      episode = whole(mkv.tags.EPISODE);
    } catch (err) {
      this.opts.log(`encodes: upload ${id} is not a readable Matroska file: ${err instanceof Error ? err.message : String(err)}`);
    }
    // kept, so the owner can abort it
    if (title === null || episode === null) throw new UploadError(422, 'bad-tags');
    const folder = join(this.opts.dir, titlePart(title));
    const finalPath = join(folder, `${episode}.mkv`);
    try {
      if (!(await lstat(folder)).isDirectory()) throw new UploadError(409, 'bad-folder');
    } catch (err) {
      if (err instanceof UploadError) throw err;
      if (!isCode(err, 'ENOENT')) throw err;
    }
    await this.checkFolder();
    try {
      await mkdir(folder);
    } catch (err) {
      if (!isCode(err, 'EEXIST')) throw err;
    }
    // one rename over any old file: the old one plays until it lands
    await rename(partial, finalPath);
    await forget();
    const filed = encodeId(title, episode);
    try {
      return { entry: await this.opts.index.add(finalPath), filed };
    } catch (err) {
      // the file is in place; an error now must not send the client back to a gone upload
      this.opts.log(`encodes: upload ${id} was filed as ${filed} but not listed: ${err instanceof Error ? err.message : String(err)}`);
      return { entry: null, filed };
    }
  }

  /** Discards an open upload and its bytes. Throws `UploadError` 404 for an unknown upload. */
  abort(id: string): Promise<void> {
    return this.core.abort(id);
  }

  /** Removes uploads untouched for 24 h (and partial files left without a record). */
  sweep(): Promise<number> {
    return this.core.sweep();
  }
}
