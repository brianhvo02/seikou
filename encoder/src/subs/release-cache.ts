// SPDX-License-Identifier: LGPL-3.0-or-later
/** Keeps a fansub release's subtitle tracks and fonts, or the user's own files, on disk under the data directory. */
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { TooLargeArchive, fontsIn7z } from '@seikou/fansubs/archive';
import { dialogueIntervals } from '@seikou/fansubs/dialogue';
import type { FetchCache } from '@seikou/fansubs/fetch-cache';
import { NotFoundOnTosho, PACK_DOWNLOAD_BYTES } from '@seikou/fansubs/tosho';
import { Semaphore } from '@seikou/fansubs/semaphore';
import type { Tosho, ToshoFile, ToshoRelease } from '@seikou/fansubs/tosho';
import { fetchTrack } from '@seikou/fansubs/tracks';
import { trackKind } from './release-match';
import type { ReleaseFileInfo, TrackKind } from './release-match';
import { decodeSubtitleText, srtToAss } from './srt-to-ass';

/** One cached subtitle track: the file's track info plus where its ASS text lives. */
export type CachedTrack = ReleaseFileInfo['tracks'][number] & {
  /** The ASS file, relative to the data directory. */
  readonly path: string;
  /** Whether the track holds the whole dialogue or only signs and songs. */
  readonly kind: TrackKind;
  /** The number of Dialogue events in the script (`dialogueIntervals(text).length`, so comment lines are not counted). */
  readonly dialogueLines: number;
};

/** A release file with its tracks as cached. */
export interface CachedReleaseFile extends ReleaseFileInfo {
  readonly tracks: readonly CachedTrack[];
}

/** A track that was not kept, and why. */
export interface SkippedTrack {
  /** The release file the track belongs to. */
  readonly fileId: string;
  readonly name: string;
  /** The track's format as the source names it. */
  readonly format: string;
  /** A short reason: an unsupported format or a track over the size cap. */
  readonly reason: string;
}

/** A release as stored in `releases/<key>/release.json`. Every path is relative to the data directory. */
export interface CachedRelease {
  /** `tosho-<id>`, or `local-` and 16 hex digits of a hash of the uploaded names and bytes. */
  readonly key: string;
  readonly source: 'tosho' | 'local';
  /** A name to show: the Anime Tosho title, or the uploaded file name(s). */
  readonly label: string;
  /** The release group (the `[Group]` at the start of the title); empty when none, and for local files. */
  readonly group: string;
  readonly files: readonly CachedReleaseFile[];
  /** Fonts with their original file names; the files are pooled by content under `fonts/`. */
  readonly fonts: readonly { readonly name: string; readonly path: string }[];
  /** Tracks left out; absent when none were. */
  readonly skipped?: readonly SkippedTrack[];
}

/** What `ReleaseCache.fetchTosho` reports while it downloads, and the order it asks for. */
export interface ToshoFetchHooks {
  /** The order to download the listing's files in, as indices into `files`; asked again before each file starts. */
  readonly order?: (files: readonly ToshoFile[]) => readonly number[];
  /** A file has started downloading. */
  readonly onFileStart?: (fileId: string) => void;
  /** A file is done: `partial` is the release with every file done so far, `fileId` the one just done. */
  readonly onFile?: (partial: CachedRelease, fileId: string) => void;
  /** One more of a file's tracks is done (stored, or skipped). */
  readonly onTrack?: (fileId: string) => void;
}

/** A local upload the cache refused. */
export class UploadRejected extends Error {
  override name = 'UploadRejected';
  /** The file that was refused, so the page can name it. */
  readonly fileName: string;
  constructor(fileName: string, reason: string) {
    super(`${fileName}: ${reason}`);
    this.fileName = fileName;
  }
}

const MAX_SUBTITLE_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_FONT_UPLOAD_BYTES = 50 * 1024 * 1024;
const SUBTITLE_EXTENSIONS = new Set(['.ass', '.ssa', '.srt']);
const FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2']);
const KEY_PATTERN = /^(tosho-\d+|local-[0-9a-f]{16})$/;

/** Writes through a temp name and a rename, so an interrupted write leaves no half file. */
async function writeAtomically(file: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, data);
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
}

/**
 * Reads the release stored under `key` in the data directory `dataDir` without a `ReleaseCache` (which needs the
 * download clients), for readers such as the encode. Null when none is stored, when its `release.json` cannot be
 * read, or when the key is not one the cache makes (so no key can leave `releases/`). A record's release id is
 * such a key.
 */
export async function readCachedRelease(dataDir: string, key: string): Promise<CachedRelease | null> {
  if (!KEY_PATTERN.test(key)) return null;
  try {
    return JSON.parse(await readFile(join(resolve(dataDir), 'releases', key, 'release.json'), 'utf8')) as CachedRelease;
  } catch {
    return null;
  }
}

/**
 * Stores releases under `<data>/releases/<key>/` and fonts under `<data>/fonts/<sha256>.<ext>`. A release's
 * `release.json` is written last, so a release is either complete or absent. Fonts are shared between releases.
 */
export class ReleaseCache {
  private readonly root: string;
  /** Anime Tosho listings read or being read for releases not yet stored complete, by Tosho id. */
  private readonly listings = new Map<number, Promise<ToshoRelease>>();
  /** The listings of `listings` that have arrived. */
  private readonly listed = new Map<number, ToshoRelease>();

  /** `dataDir` is the app data directory (created as needed); `deps.fetchCache` keeps the raw downloads. */
  constructor(
    dataDir: string,
    private readonly deps: { tosho: Tosho; fetchCache: FetchCache },
  ) {
    this.root = resolve(dataDir);
  }

  /**
   * Downloads release `toshoId`'s ASS, SSA and SRT tracks (SRT becomes ASS) and its font packs once, or returns the
   * stored release without any request when every track and font file it names is still there; a stored release
   * with a file gone (part of the cache removed) is fetched again and stored over the old one. Other formats are
   * listed as skipped. A font pack Anime Tosho lacks is no error. Throws `NotFoundOnTosho` when the release is
   * unknown, and the client's errors on a failed download (the first one, once the files under way have stopped).
   *
   * After the listing (one request), files download each in turn, its tracks then its font pack, up to three files
   * at once (every request still goes through the client's pacer). Each file to start is the first of
   * `hooks.order(files)` (indices into the listing) not yet started, else the first of the listing; the order is
   * asked again at every start, so it may change while the release downloads. Tracks and fonts are written as they
   * arrive, `release.json` last, so the release stays absent until it is complete; `hooks.onFile` hears of each file
   * done with the release as far as it goes (its files in listing order).
   */
  async fetchTosho(toshoId: number, signal?: AbortSignal, hooks: ToshoFetchHooks = {}): Promise<CachedRelease> {
    const key = `tosho-${toshoId}`;
    const stored = await this.getComplete(key);
    if (stored) return stored;
    const release = await (this.listings.get(toshoId) ?? this.readListing(toshoId, { signal }));
    const listing = release.files;
    const group = /^\[([^\]]+)\]/.exec(release.title)?.[1] ?? '';
    const done: ({ file: CachedReleaseFile; skipped: SkippedTrack[]; fonts: Map<string, { name: string; path: string }> } | undefined)[] =
      listing.map(() => undefined);
    const assemble = (): CachedRelease => {
      const fonts = new Map<string, { name: string; path: string }>();
      const skipped: SkippedTrack[] = [];
      for (const d of done) {
        if (!d) continue;
        skipped.push(...d.skipped);
        for (const [id, font] of d.fonts) if (!fonts.has(id)) fonts.set(id, font);
      }
      return {
        key,
        source: 'tosho',
        label: release.title,
        group,
        files: done.flatMap((d) => (d ? [d.file] : [])),
        fonts: [...fonts.values()],
        ...(skipped.length > 0 ? { skipped } : {}),
      };
    };
    const started = new Set<number>();
    const next = (): number | undefined => {
      for (const i of hooks.order?.(listing) ?? []) if (i >= 0 && i < listing.length && !started.has(i)) return i;
      return listing.findIndex((_, i) => !started.has(i));
    };
    // The first failure stops the files under way; the caller's abort stops them all.
    const stop = new AbortController();
    const onAbort = (): void => stop.abort(signal!.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const slots = new Semaphore(3);
    let failure: { error: unknown } | null = null;
    const fail = (e: unknown): void => {
      failure ??= { error: e };
      stop.abort(e);
    };
    try {
      await Promise.all(
        listing.map(() =>
          slots
            .run(async () => {
              if (stop.signal.aborted) return;
              const i = next();
              if (i === undefined || i < 0) return;
              started.add(i);
              const file = listing[i]!;
              hooks.onFileStart?.(String(file.id));
              try {
                done[i] = await this.fetchToshoFile(key, file, stop.signal, hooks);
              } catch (e) {
                // Stop before this slot is handed on, so no file starts after a failure.
                fail(e);
                return;
              }
              hooks.onFile?.(assemble(), String(file.id));
            }, stop.signal)
            .catch(fail),
        ),
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (failure) throw (failure as { error: unknown }).error;
    const complete = await this.commit(assemble());
    this.listings.delete(toshoId);
    this.listed.delete(toshoId);
    return complete;
  }

  /**
   * Release `toshoId`'s listing on Anime Tosho (its title and files, one urgent request), read once and kept until the
   * release is stored complete, so `fetchTosho` reads no listing again. Throws `NotFoundOnTosho` when the release is
   * unknown and the client's error on a failed read; a failed read is not kept.
   */
  toshoListing(toshoId: number): Promise<ToshoRelease> {
    return this.listings.get(toshoId) ?? this.readListing(toshoId, { urgent: true });
  }

  /** The listing of `toshoId` when one has arrived and the release is not yet stored complete, else null. */
  knownListing(toshoId: number): ToshoRelease | null {
    return this.listed.get(toshoId) ?? null;
  }

  /** Forgets the kept listing of `toshoId` (its download was let go), so a later `toshoListing` reads it again. */
  forgetListing(toshoId: number): void {
    this.listings.delete(toshoId);
    this.listed.delete(toshoId);
  }

  /** Reads and keeps a listing (see `toshoListing`). */
  private readListing(toshoId: number, opts: { urgent?: boolean; signal?: AbortSignal }): Promise<ToshoRelease> {
    const reading = this.deps.tosho.byId(toshoId, opts).then((release) => {
      if (!release) throw new NotFoundOnTosho(`release ${toshoId}`);
      if (this.listings.get(toshoId) === reading) this.listed.set(toshoId, release);
      return release;
    });
    this.listings.set(toshoId, reading);
    reading.catch(() => {
      if (this.listings.get(toshoId) === reading) this.listings.delete(toshoId);
    });
    return reading;
  }

  /** One file of a Tosho release: its tracks one by one, then (when any track was kept) its font pack. */
  private async fetchToshoFile(
    key: string,
    file: ToshoFile,
    signal: AbortSignal,
    hooks: ToshoFetchHooks,
  ): Promise<{ file: CachedReleaseFile; skipped: SkippedTrack[]; fonts: Map<string, { name: string; path: string }> }> {
    const fileId = String(file.id);
    const tracks: CachedTrack[] = [];
    const skipped: SkippedTrack[] = [];
    const fonts = new Map<string, { name: string; path: string }>();
    for (const t of file.tracks) {
      signal.throwIfAborted();
      const format = t.format.toUpperCase();
      const isSrt = format === 'SRT' || format === 'SUBRIP';
      if (!isSrt && format !== 'ASS' && format !== 'SSA') {
        skipped.push({ fileId, name: t.name, format: t.format, reason: 'format not supported' });
        hooks.onTrack?.(fileId);
        continue;
      }
      let text: string;
      try {
        text = await fetchTrack(this.deps.fetchCache, this.deps.tosho, t, { signal });
      } catch (e) {
        if (!(e instanceof TooLargeArchive)) throw e;
        skipped.push({ fileId, name: t.name, format: t.format, reason: 'track too large' });
        hooks.onTrack?.(fileId);
        continue;
      }
      signal.throwIfAborted();
      const ass = isSrt ? srtToAss(text.replace(/^\uFEFF/, '')) : text;
      tracks.push(await this.storeTrack(key, fileId, `t${t.track}`, t.name, t.language, ass));
      hooks.onTrack?.(fileId);
    }
    if (tracks.length > 0) await this.fetchFonts(file.id, fonts, signal);
    return { file: { id: fileId, name: file.name, tracks }, skipped, fonts };
  }

  /**
   * Stores the user's own files: `.ass`, `.ssa` and `.srt` subtitles (at most 5 MB each; SRT becomes ASS) and fonts
   * (at most 50 MB together). Each subtitle file becomes one release file with one track named after it. The key
   * depends on the names and bytes, so the same upload is stored once; a stored upload with a track or font file gone
   * is stored again over the old one. Throws `UploadRejected` naming the file for a
   * wrong extension or size or when no subtitle file is present, and `SubtitleEncodingError` for text that is not
   * UTF-8 or UTF-16 with a BOM.
   */
  async addLocal(files: readonly { name: string; bytes: Uint8Array }[]): Promise<CachedRelease> {
    const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subs: { name: string; bytes: Uint8Array }[] = [];
    const fontFiles: { name: string; bytes: Uint8Array }[] = [];
    let fontBytes = 0;
    for (const f of sorted) {
      const ext = extname(f.name).toLowerCase();
      if (SUBTITLE_EXTENSIONS.has(ext)) {
        if (f.bytes.length > MAX_SUBTITLE_UPLOAD_BYTES) throw new UploadRejected(f.name, 'a subtitle file may be at most 5 MB');
        subs.push(f);
      } else if (FONT_EXTENSIONS.has(ext)) {
        fontBytes += f.bytes.length;
        if (fontBytes > MAX_FONT_UPLOAD_BYTES) throw new UploadRejected(f.name, 'fonts may be at most 50 MB together');
        fontFiles.push(f);
      } else {
        throw new UploadRejected(f.name, 'not a subtitle (.ass, .ssa, .srt) or font (.ttf, .otf, .ttc, .woff, .woff2) file');
      }
    }
    if (subs.length === 0) throw new UploadRejected('(no files)', 'no subtitle file among the uploads');
    const hash = createHash('sha256');
    for (const f of sorted) hash.update(f.name).update('\0').update(String(f.bytes.length)).update('\0').update(f.bytes);
    const key = `local-${hash.digest('hex').slice(0, 16)}`;
    const stored = await this.get(key);
    if (stored && (await this.complete(stored))) return stored;
    const releaseFiles: CachedReleaseFile[] = [];
    for (const [i, f] of subs.entries()) {
      const text = decodeSubtitleText(f.bytes);
      const ass = extname(f.name).toLowerCase() === '.srt' ? srtToAss(text) : text;
      const fileId = `f${i}`;
      const track = await this.storeTrack(key, fileId, 't0', f.name, 'und', ass);
      releaseFiles.push({ id: fileId, name: f.name, tracks: [track] });
    }
    const fonts: { name: string; path: string }[] = [];
    for (const f of fontFiles) fonts.push({ name: f.name, path: await this.storeFont(f.name, f.bytes) });
    const label = subs.length === 1 ? subs[0]!.name : `${subs.length} files`;
    return this.commit({ key, source: 'local', label, group: '', files: releaseFiles, fonts });
  }

  /** The stored release for `key`, or null when none is stored (or the key is not one the cache makes). */
  async get(key: string): Promise<CachedRelease | null> {
    return readCachedRelease(this.root, key);
  }

  /** The stored release for `key` when every track and font file it names is still there, else null. */
  async getComplete(key: string): Promise<CachedRelease | null> {
    const stored = await this.get(key);
    return stored && (await this.complete(stored)) ? stored : null;
  }

  /** The bytes of a cached file by its path relative to the data directory; throws for a path outside it. */
  async read(relPath: string): Promise<Uint8Array> {
    const full = resolve(this.root, relPath);
    const rel = relative(this.root, full);
    if (isAbsolute(relPath) || rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`path outside the data directory: ${relPath}`);
    }
    return readFile(full);
  }

  /** Whether every track and font file `release` names is present in the data directory. */
  private async complete(release: CachedRelease): Promise<boolean> {
    const paths = [...release.files.flatMap((f) => f.tracks.map((t) => t.path)), ...release.fonts.map((f) => f.path)];
    try {
      await Promise.all(paths.map((p) => access(join(this.root, p))));
      return true;
    } catch {
      return false;
    }
  }

  private async storeTrack(
    key: string,
    fileId: string,
    trackId: string,
    name: string,
    language: string,
    ass: string,
  ): Promise<CachedTrack> {
    const path = `releases/${key}/${fileId}-${trackId}.ass`;
    await writeAtomically(join(this.root, path), ass);
    return { id: trackId, name, language, path, kind: trackKind(name), dialogueLines: dialogueIntervals(ass).length };
  }

  /** Writes a font once under its content hash and returns its relative path. */
  private async storeFont(name: string, bytes: Uint8Array): Promise<string> {
    const path = `fonts/${createHash('sha256').update(bytes).digest('hex')}${extname(name).toLowerCase()}`;
    const present = await readFile(join(this.root, path)).then(
      (b) => b.length === bytes.length,
      () => false,
    );
    if (!present) await writeAtomically(join(this.root, path), bytes);
    return path;
  }

  private async fetchFonts(fileId: number, into: Map<string, { name: string; path: string }>, signal?: AbortSignal): Promise<void> {
    const url = this.deps.tosho.fontPackUrl(fileId);
    let pack: Buffer;
    try {
      pack = await this.deps.fetchCache.get(url, () => this.deps.tosho.download(url, { signal }, PACK_DOWNLOAD_BYTES));
    } catch (e) {
      if (e instanceof NotFoundOnTosho) return;
      throw e;
    }
    for (const font of await fontsIn7z(pack)) {
      const path = await this.storeFont(font.name, font.data);
      const id = `${font.name}\0${path}`;
      if (!into.has(id)) into.set(id, { name: font.name, path });
    }
  }

  /** Writes `release.json` (the last file of a release) and returns the release as a later `get` would. */
  private async commit(release: CachedRelease): Promise<CachedRelease> {
    await writeAtomically(join(this.root, 'releases', release.key, 'release.json'), JSON.stringify(release, null, 2));
    return release;
  }
}
