import { readFile, readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import type { DiscEntry, DiscManifest } from '@seikou/nas/nas-api';
import type { UdfFile } from '@seikou/bdmv/udf';
import { discId } from './disc-id';
import { readIsoFiles } from './iso';

/** A disc's format: a Blu-ray (`bdmv`), a DVD-Video disc (`dvd`) or an HD DVD (`hddvd`). */
export type DiscFormat = 'bdmv' | 'dvd' | 'hddvd';
/** The format of a folder's or an ISO's disc as the library lists it (a cue sheet's image is neither, and is served apart). */
export const treeFormat = (format: DiscEntry['format']): DiscFormat => (format === 'dvd' || format === 'hddvd' ? format : 'bdmv');
/** The top-level folders of a disc that the manifest lists and the files route serves, by the disc's format. */
const DISC_FOLDERS: Readonly<Record<DiscFormat, ReadonlySet<string>>> = {
  bdmv: new Set(['BDMV', 'CERTIFICATE']),
  dvd: new Set(['VIDEO_TS']),
  hddvd: new Set(['HVDVD_TS', 'ADV_OBJ']),
};
/**
 * What the engine reads whole while opening a disc (`readWhole`): a Blu-ray's metadata, a DVD's IFOs and their
 * backups, an HD DVD's playlists and time maps.
 */
const INLINED = /^(BDMV\/(INDEX\.BDMV|MOVIEOBJECT\.BDMV|PLAYLIST\/[^/]+\.MPLS|CLIPINF\/[^/]+\.CLPI|AUXDATA\/SOUND\.BDMV|BDJO\/[^/]+\.BDJO)|CERTIFICATE\/ID\.BDMV|VIDEO_TS\/[^/]+\.(IFO|BUP)|ADV_OBJ\/VPLST\d{3}\.XPL|HVDVD_TS\/[^/]+\.MAP)$/;
/** An HD DVD's playlist file by name, in any case. */
export const HDDVD_PLAYLIST = /^VPLST\d{3}\.XPL$/i;
const MAX_INLINE_BYTES = 1024 * 1024;
/** All a manifest inlines; files past it are listed without bytes, and the client reads them through the files route. */
const INLINE_BUDGET_BYTES = 8 * 1024 * 1024;
/** Stats and reads of a folder disc's manifest in flight at once. */
const MANIFEST_CONCURRENCY = 8;

/** `fn` over `items` with at most `limit` calls in flight, results in item order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The inline candidates among `files` (in order) that fit the manifest's inline budget together. */
function inlineCandidates<T extends { path: string; size: number }>(files: readonly T[]): T[] {
  let left = INLINE_BUDGET_BYTES;
  return files.filter((f) => {
    if (!INLINED.test(f.path) || f.size > MAX_INLINE_BYTES || f.size > left) return false;
    left -= f.size;
    return true;
  });
}

async function entries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The entry of `dir` named `name` in any case, if it is a real directory or file (symlinks are never followed). */
async function child(dir: string, name: string, want: 'dir' | 'file'): Promise<string | null> {
  const upper = name.toUpperCase();
  const found = (await entries(dir))
    .filter((e) => e.name.toUpperCase() === upper && (want === 'dir' ? e.isDirectory() : e.isFile()))
    .sort((a, b) => (a.name < b.name ? -1 : 1))[0];
  return found ? join(dir, found.name) : null;
}

/**
 * The file a folder DVD's id is made from, under its `VIDEO_TS` folder: `VIDEO_TS.IFO`, or its backup when the IFO is
 * missing. Null when neither is there.
 */
export async function dvdIdFile(videoTs: string): Promise<string | null> {
  return (await child(videoTs, 'VIDEO_TS.IFO', 'file')) ?? (await child(videoTs, 'VIDEO_TS.BUP', 'file'));
}

/**
 * The file a folder HD DVD's id is made from, under its `ADV_OBJ` folder: the playlist in use, which is the
 * highest-numbered `VPLST<nnn>.XPL`. Null when there is none (a standard content disc, which is not listed).
 */
export async function hddvdIdFile(advObj: string): Promise<string | null> {
  const playlists = (await entries(advObj)).filter((e) => e.isFile() && HDDVD_PLAYLIST.test(e.name)).map((e) => e.name);
  const newest = playlists.sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? 1 : -1))[0];
  return newest ? join(advObj, newest) : null;
}

/**
 * Whether the folder disc `entry` at `dir` is still the one the library scanned: its index.bdmv (a DVD's
 * `VIDEO_TS.IFO`, as `dvdIdFile` finds it; an HD DVD's playlist, as `hddvdIdFile` does) exists and has the size and
 * mtime its id was made from.
 */
export async function discUnchanged(entry: DiscEntry, dir: string): Promise<boolean> {
  let file: string | null;
  if (entry.format === 'hddvd') {
    const advObj = await child(dir, 'ADV_OBJ', 'dir');
    file = advObj && (await hddvdIdFile(advObj));
  } else if (entry.format === 'dvd') {
    const videoTs = await child(dir, 'VIDEO_TS', 'dir');
    file = videoTs && (await dvdIdFile(videoTs));
  } else {
    const bdmv = await child(dir, 'BDMV', 'dir');
    file = bdmv && (await child(bdmv, 'INDEX.BDMV', 'file'));
  }
  if (!file) return false;
  try {
    const st = await stat(file);
    return discId(entry.path, st.size, st.mtimeMs) === entry.id;
  } catch {
    return false;
  }
}

/** The segments of a disc-relative path under the format's folders (BDMV or CERTIFICATE, VIDEO_TS, or HVDVD_TS and ADV_OBJ), or null for any other or an odd path. */
function discSegments(path: string, format: DiscFormat): string[] | null {
  const segments = path.split('/');
  if (!DISC_FOLDERS[format].has(segments[0]!.toUpperCase())) return null;
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))) return null;
  return segments;
}

/** The file of an ISO disc's tree for a disc-relative path in any case, under BDMV or CERTIFICATE only (VIDEO_TS only for a DVD). */
export function resolveIsoFile(tree: ReadonlyMap<string, UdfFile>, path: string, format: DiscFormat = 'bdmv'): UdfFile | null {
  const segments = discSegments(path, format);
  return segments ? (tree.get(segments.join('/').toUpperCase()) ?? null) : null;
}

/**
 * The real file under the disc folder `dir` for a disc-relative path in any case ('BDMV/STREAM/00001.M2TS'), found by
 * listing each directory, so the path never reaches the filesystem as given. Null unless it names a regular file
 * under BDMV or CERTIFICATE (under VIDEO_TS for a DVD).
 */
export async function resolveDiscFile(dir: string, path: string, format: DiscFormat = 'bdmv'): Promise<string | null> {
  const segments = discSegments(path, format);
  if (!segments) return null;
  let current: string | null = dir;
  for (const [i, segment] of segments.entries()) {
    current = await child(current, segment, i === segments.length - 1 ? 'file' : 'dir');
    if (!current) return null;
  }
  return current;
}

/** A directory's entries: real directories and files only count (symlinks are neither). */
export type ListDir = (abs: string) => Promise<readonly { name: string; isDir: boolean; isFile: boolean }[] | null>;

/** Reads a directory's entries from disk. */
export const listDir: ListDir = async (abs) => (await entries(abs)).map((e) => ({ name: e.name, isDir: e.isDirectory(), isFile: e.isFile() }));

/**
 * Every regular file under the disc folder's BDMV and CERTIFICATE (a DVD's VIDEO_TS), upper-cased; on a case clash the
 * first name wins. `list` reads each directory (a caller can pace the reads through it).
 */
export async function listFiles(dir: string, list: ListDir = listDir, format: DiscFormat = 'bdmv'): Promise<{ path: string; abs: string }[]> {
  const out = new Map<string, string>();
  const walk = async (abs: string, rel: string): Promise<void> => {
    const sorted = [...((await list(abs)) ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of sorted) {
      if (e.name.startsWith('.')) continue;
      const path = rel === '' ? e.name.toUpperCase() : `${rel}/${e.name.toUpperCase()}`;
      if (rel === '' && !DISC_FOLDERS[format].has(path)) continue;
      if (e.isDir) await walk(join(abs, e.name), path);
      else if (e.isFile && rel !== '' && !out.has(path)) out.set(path, join(abs, e.name));
    }
  };
  await walk(dir, '');
  return [...out].map(([path, abs]) => ({ path, abs })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The manifest of the folder disc at `dir` (a Blu-ray, or a DVD when `disc.format` says so). */
export async function buildManifest(dir: string, disc: { id: string; name: string; format?: DiscEntry['format'] }): Promise<DiscManifest> {
  const stated = await mapLimit(await listFiles(dir, listDir, treeFormat(disc.format)), MANIFEST_CONCURRENCY, async ({ path, abs }) => {
    try {
      return { path, abs, size: (await stat(abs)).size };
    } catch {
      return null; // Vanished meanwhile.
    }
  });
  const present = stated.filter((f): f is { path: string; abs: string; size: number } => f !== null);
  const read = await mapLimit(inlineCandidates(present), MANIFEST_CONCURRENCY, async ({ path, abs }) => {
    try {
      return [path, (await readFile(abs)).toString('base64')] as const;
    } catch {
      return null; // Listed without its bytes: the client reads it through the files route.
    }
  });
  const inline: Record<string, string> = Object.fromEntries(read.filter((e) => e !== null));
  return { discId: disc.id, name: disc.name, files: present.map(({ path, size }) => ({ path, size })), inline };
}

/** The manifest of the ISO disc at `abs` whose UDF tree is `tree`: the same shape as a folder disc's. */
export async function buildIsoManifest(abs: string, tree: ReadonlyMap<string, UdfFile>, disc: { id: string; name: string; format?: DiscEntry['format'] }): Promise<DiscManifest> {
  // As for a folder disc: files under BDMV and CERTIFICATE (a DVD's VIDEO_TS), none hidden.
  const listed = [...tree.values()]
    .filter((f) => resolveIsoFile(tree, f.path, treeFormat(disc.format)) === f && !f.path.split('/').some((s) => s.startsWith('.')))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const bytes = await readIsoFiles(abs, inlineCandidates(listed));
  const inline: Record<string, string> = {};
  for (const [path, buf] of bytes) inline[path] = buf.toString('base64');
  return { discId: disc.id, name: disc.name, files: listed.map(({ path, size }) => ({ path, size })), inline };
}

/** The largest `.M2TS` in an ISO disc's BDMV/STREAM (a DVD's largest `.VOB`, an HD DVD's largest `.EVO`). */
export function largestIsoClip(tree: ReadonlyMap<string, UdfFile>, format: DiscFormat = 'bdmv'): UdfFile | null {
  const clip = format === 'hddvd' ? /^HVDVD_TS\/[^/]+\.EVO$/ : format === 'dvd' ? /^VIDEO_TS\/[^/]+\.VOB$/ : /^BDMV\/STREAM\/[^/]+\.M2TS$/;
  let best: UdfFile | null = null;
  for (const f of tree.values()) if (clip.test(f.path) && (!best || f.size > best.size)) best = f;
  return best;
}

/** The largest `.M2TS` under the disc folder's BDMV/STREAM (a DVD's largest `.VOB` in VIDEO_TS, an HD DVD's largest `.EVO` in HVDVD_TS), with its size. */
export async function largestClip(dir: string, format: DiscFormat = 'bdmv'): Promise<{ abs: string; size: number } | null> {
  const bdmv = format === 'bdmv' ? await child(dir, 'BDMV', 'dir') : null;
  const stream = format === 'hddvd' ? await child(dir, 'HVDVD_TS', 'dir') : format === 'dvd' ? await child(dir, 'VIDEO_TS', 'dir') : bdmv && (await child(bdmv, 'STREAM', 'dir'));
  if (!stream) return null;
  const ext = format === 'hddvd' ? '.EVO' : format === 'dvd' ? '.VOB' : '.M2TS';
  let best: { abs: string; size: number } | null = null;
  for (const e of await entries(stream)) {
    if (!e.isFile() || !e.name.toUpperCase().endsWith(ext)) continue;
    try {
      const abs = join(stream, e.name);
      const { size } = await stat(abs);
      if (!best || size > best.size) best = { abs, size };
    } catch {
      // Vanished meanwhile.
    }
  }
  return best;
}
