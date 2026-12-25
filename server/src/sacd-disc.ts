// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A Super Audio CD image the library holds as an `.iso` file: the check the scan makes, the image opened, its
 * manifest (the tables pack inline and the image by range), and the one file the files route may serve for it.
 */
import { access, constants, open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import type { DiscManifest } from '@seikou/nas/nas-api';
import { SacdParseError } from '@seikou/sacd/error';
import { isSacdImage, SECTOR, type SacdRead } from '@seikou/sacd/image';
import { openSacd, type SacdDisc } from '@seikou/sacd/model';
import { SACD_TABLES_PATH, packTables } from '@seikou/sacd/tables-pack';

/** The image at `abs` as its manifest lists it: its own name, upper-cased, at the disc's root. */
export function sacdImagePath(abs: string): string {
  return basename(abs).toUpperCase();
}

/** Runs `fn` with a reader over the file at `abs`, open for that long, and its size; a read past the end comes back short. */
async function withFile<T>(abs: string, fn: (read: SacdRead, size: number) => Promise<T>): Promise<T> {
  const handle = await open(abs, 'r');
  try {
    const { size } = await handle.stat();
    return await fn(async (offset, requested) => {
      const length = Math.max(0, Math.min(requested, size - offset));
      const out = new Uint8Array(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await handle.read(out, got, length - got, offset + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return got === length ? out : out.subarray(0, got);
    }, size);
  } finally {
    await handle.close();
  }
}

/** Whether the file at `abs` is a Super Audio CD image (`isSacdImage`: one read of a few bytes at sector 510). Read errors propagate. */
export function isSacdFile(abs: string): Promise<boolean> {
  return withFile(abs, (read, size) => isSacdImage(read, size));
}

/** An image opened: the album, and the file it was opened from with its size and modification time. */
export interface OpenedSacd {
  readonly disc: SacdDisc;
  /** The image's path in its manifest (`sacdImagePath`). */
  readonly path: string;
  readonly abs: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** A `ByteSource` over one image file, under `path` at its root. */
function fileSource(path: string, read: SacdRead, size: number): ByteSource {
  return {
    exists: (p) => p.toUpperCase() === path,
    size: (p) => {
      if (p.toUpperCase() !== path) throw new Error(`no file ${p}`);
      return size;
    },
    list: (dir) => (dir === '' ? [path] : []),
    async read(p, offset, length, signal) {
      signal?.throwIfAborted();
      if (p.toUpperCase() !== path) throw new Error(`no file ${p}`);
      return read(offset, length);
    },
  };
}

/**
 * Opens the image at `abs` as a Super Audio CD: its tables, areas and tracks (`openSacd`), and, when `pack` is asked
 * for, the tables pack a client opens it from (`packTables`). Throws `SacdParseError` when it is none, or cut short.
 */
export async function openSacdFile(abs: string, pack = false): Promise<OpenedSacd & { readonly pack?: Uint8Array }> {
  const { mtimeMs } = await stat(abs);
  const path = sacdImagePath(abs);
  return withFile(abs, async (read, size) => {
    const disc = await openSacd(fileSource(path, read, size), path);
    const opened = { disc, path, abs, size, mtimeMs };
    return pack ? { ...opened, pack: await packTables(read, size) } : opened;
  });
}

/** The errors of a file that vanished or became unreadable between the scan and a request. */
const GONE: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR']);

interface Kept {
  readonly opened: OpenedSacd;
  readonly pack: Uint8Array;
}

/**
 * The SACD images lately served, each opened and packed once: a manifest opens the image again only when its size or
 * modification time changed, and a file read never does.
 */
export class SacdDiscs {
  private readonly kept = new Map<string, Kept>();

  constructor(private readonly max = 32) {}

  /** The image of disc `id` at `abs`; `fresh` checks the file against the one it was opened from. Null when it is no SACD image any more, is gone or can't be read. */
  private async get(id: string, abs: string, fresh: boolean): Promise<Kept | null> {
    const known = this.kept.get(id);
    if (known && !fresh) return known;
    try {
      if (known) {
        const st = await stat(abs);
        if (st.size === known.opened.size && st.mtimeMs === known.opened.mtimeMs) return known;
      }
      const { pack, ...opened } = await openSacdFile(abs, true);
      const made: Kept = { opened, pack: pack! };
      this.kept.delete(id);
      this.kept.set(id, made);
      while (this.kept.size > this.max) this.kept.delete(this.kept.keys().next().value!);
      return made;
    } catch (err) {
      // no image any more, or one this server may no longer read: the disc changed since the scan, as for an ISO
      if (err instanceof SacdParseError || GONE.has((err as NodeJS.ErrnoException).code ?? '')) return null;
      throw err;
    }
  }

  /**
   * The manifest of the image: the image at the root under its own name (`sacdImagePath`), read by range, and the
   * tables pack (`SACD_TABLES_PATH`) inline, so a client opens the album without reading the image's tables. Null when
   * the image can't be opened.
   */
  async manifest(abs: string, disc: { id: string; name: string }): Promise<DiscManifest | null> {
    const kept = await this.get(disc.id, abs, true);
    if (!kept) return null;
    const files = [
      { path: kept.opened.path, size: kept.opened.size },
      { path: SACD_TABLES_PATH, size: kept.pack.length },
    ].sort((a, b) => (a.path < b.path ? -1 : 1));
    return { discId: disc.id, name: disc.name, files, inline: { [SACD_TABLES_PATH]: Buffer.from(kept.pack).toString('base64') } };
  }

  /**
   * The bytes a read-speed probe takes: up to `max` from the start of the first area's sound, not the lead-in before
   * it. Null when the image is gone, can no longer be read, or is no SACD image any more.
   */
  async probe(id: string, abs: string, max: number): Promise<{ abs: string; start: number; end: number } | null> {
    const kept = await this.get(id, abs, true);
    if (!kept) return null;
    try {
      await access(abs, constants.R_OK); // a file kept from before whose mode changed since
    } catch {
      return null;
    }
    const first = kept.opened.disc.areas[0];
    const start = Math.min(kept.opened.size, (first?.soundStart ?? 0) * SECTOR);
    return { abs: kept.opened.abs, start, end: Math.min(kept.opened.size, start + max) - 1 };
  }

  /** The image itself when a manifest path names it, in any case; nothing else of its folder (the pack is only inline). */
  async file(id: string, abs: string, path: string): Promise<{ abs: string; size: number } | null> {
    const kept = await this.get(id, abs, false);
    return kept && path.toUpperCase() === kept.opened.path ? { abs: kept.opened.abs, size: kept.opened.size } : null;
  }
}
