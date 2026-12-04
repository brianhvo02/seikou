// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A disc image the library holds as a cue sheet with the track files beside it (a Video CD or Super Video CD): what
 * the scan reads to know it is one, its manifest, and the files the files route may serve for it.
 */
import { open, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import type { DiscManifest } from '@seikou/nas/nas-api';
import { parseCue } from '@seikou/vcd/cue';
import { VcdParseError } from '@seikou/vcd/error';
import { openVcd, type VcdDisc } from '@seikou/vcd/open-vcd';
import { VCD_TABLE_PATH, vcdTable } from '@seikou/vcd/table';
import { listDir, type ListDir } from './manifest';

/** The longest cue sheet read (a disc of 99 tracks with every index is a few kilobytes). */
export const MAX_CUE_BYTES = 256 * 1024;

/** One file of an image: its name in upper case (its path in the disc's manifest), where it is, and what its stat said. */
export interface CueFile {
  readonly path: string;
  readonly abs: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** A cue sheet that can be a Video CD's, with the files beside it that could be its tracks. */
export interface CueFolder {
  readonly cue: CueFile;
  /** The cue sheet's own bytes. */
  readonly bytes: Uint8Array;
  /** The files the cue sheet names and every `.bin` beside it, by upper-case name. */
  readonly files: ReadonlyMap<string, CueFile>;
  /** The first track's file is not there (and no lone `.bin` stands in for it): the image can't be opened yet. A later track's missing file leaves that track unplayable and the image listed. */
  readonly missing: boolean;
  /** The newest change among the cue sheet and those files, in ms. */
  readonly newestMs: number;
}

/** An image opened as a Video CD: the disc, and the files a client reads it from (the cue sheet and its tracks' files). */
export interface OpenedCue {
  readonly disc: VcdDisc;
  readonly cue: CueFile;
  readonly bytes: Uint8Array;
  /** By upper-case name, the cue sheet among them. */
  readonly files: ReadonlyMap<string, CueFile>;
}

async function statFile(abs: string, path: string): Promise<CueFile | null> {
  try {
    const st = await stat(abs);
    return st.isFile() ? { path, abs, size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

/**
 * The cue sheet at `cueAbs` with the files beside it, when it can be a Video CD's: a first track of mode 2 data with
 * at least one track after it. Null for any other cue sheet (a music rip's, a damaged one, one too long), which
 * costs the read of the cue sheet alone. `list` reads the folder.
 */
export async function readCueFolder(cueAbs: string, list: ListDir = listDir): Promise<CueFolder | null> {
  const dir = dirname(cueAbs);
  const cueName = cueAbs.slice(dir.length + 1);
  const cue = await statFile(cueAbs, cueName.toUpperCase());
  if (!cue || cue.size > MAX_CUE_BYTES) return null;
  const bytes = new Uint8Array(await readFile(cueAbs));
  let names: string[];
  try {
    const sheet = parseCue(bytes);
    if (sheet.tracks.length < 2 || !sheet.tracks[0]!.mode.startsWith('MODE2')) return null;
    names = [...new Set(sheet.tracks.map((t) => t.file.toUpperCase()))];
  } catch (err) {
    if (err instanceof VcdParseError) return null;
    throw err;
  }
  const files = new Map<string, CueFile>();
  const beside = [...((await list(dir)) ?? [])].filter((e) => e.isFile).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of beside) {
    const upper = e.name.toUpperCase();
    if (files.has(upper) || upper === cue.path || !(names.includes(upper) || upper.endsWith('.BIN'))) continue;
    const file = await statFile(join(dir, e.name), upper);
    if (file) files.set(upper, file);
  }
  const lone = names.length === 1 && [...files.keys()].filter((n) => n.endsWith('.BIN')).length === 1;
  const missing = !lone && !files.has(names[0]!);
  const newestMs = Math.max(cue.mtimeMs, ...[...files.values()].map((f) => f.mtimeMs));
  return { cue, bytes, files, missing, newestMs };
}

/**
 * The cue sheet of the disc the library has at `abs`: the folder's only cue sheet when the disc is a folder (an
 * image alone in its folder is listed as that folder, as a disc folder is), else `abs` itself. Null when it is gone,
 * or the folder now holds none or several.
 */
export async function locateCue(abs: string, list: ListDir = listDir): Promise<string | null> {
  try {
    if (!(await stat(abs)).isDirectory()) return abs;
  } catch {
    return null;
  }
  const cues = ((await list(abs)) ?? []).filter((e) => e.isFile && e.name.toLowerCase().endsWith('.cue'));
  return cues.length === 1 ? join(abs, cues[0]!.name) : null;
}

/** A `ByteSource` over a cue sheet and the files beside it, each read from disk as asked. */
function folderSource(folder: CueFolder): ByteSource {
  const get = (path: string): CueFile => {
    const upper = path.toUpperCase();
    const file = upper === folder.cue.path ? folder.cue : folder.files.get(upper);
    if (!file) throw new Error(`no file ${path}`);
    return file;
  };
  return {
    exists: (path) => path.toUpperCase() === folder.cue.path || folder.files.has(path.toUpperCase()),
    size: (path) => get(path).size,
    list: (dir) => (dir === '' ? [folder.cue.path, ...folder.files.keys()].sort() : []),
    async read(path, offset, length, signal) {
      signal?.throwIfAborted();
      const file = get(path);
      if (file === folder.cue) return folder.bytes.subarray(offset, offset + length);
      const n = Math.max(0, Math.min(length, file.size - offset));
      const out = new Uint8Array(n);
      if (n === 0) return out;
      const handle = await open(file.abs, 'r');
      try {
        const { bytesRead } = await handle.read(out, 0, n, offset);
        return bytesRead === n ? out : out.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

/**
 * Opens a cue folder's image as a Video CD. Throws `VcdParseError` when it is none (an image of another kind of
 * disc), `VcdMissingFileError` when its first track's file is not there.
 */
export async function openCueFolder(folder: CueFolder): Promise<OpenedCue> {
  const disc = await openVcd(folderSource(folder));
  const files = new Map<string, CueFile>([[folder.cue.path, folder.cue]]);
  for (const track of disc.image?.tracks ?? []) {
    const file = track.missing ? undefined : folder.files.get(track.path.toUpperCase());
    if (file) files.set(file.path, file);
  }
  return { disc, cue: folder.cue, bytes: folder.bytes, files };
}

/** The sizes of an opened image's files as a manifest lists them, for its fingerprint. */
export function cueManifestFiles(opened: OpenedCue): { path: string; size: number }[] {
  return [...opened.files.values()].map(({ path, size }) => ({ path, size })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The bytes of an image's track files, without its cue sheet. */
export function cueTrackBytes(opened: OpenedCue): number {
  let sum = 0;
  for (const file of opened.files.values()) if (file !== opened.cue) sum += file.size;
  return sum;
}

interface Kept {
  readonly opened: OpenedCue;
  readonly table: Uint8Array;
}

const stamp = (files: Iterable<CueFile>): string => [...files].map((f) => `${f.path}:${f.size}:${f.mtimeMs}`).join('|');

/**
 * The cue sheet images lately served, opened once each: a manifest opens the image again only when one of its files
 * changed, and a file read never does.
 */
export class CueDiscs {
  private readonly kept = new Map<string, Kept>();

  constructor(private readonly max = 32) {}

  /** The image of disc `id` at `cueAbs`; `fresh` checks its files against the ones it was opened from. Null when it is no Video CD any more. */
  private async get(id: string, cueAbs: string, fresh: boolean): Promise<Kept | null> {
    const known = this.kept.get(id);
    if (known && !fresh) return known;
    let folder: CueFolder | null;
    try {
      folder = await readCueFolder(cueAbs);
      if (!folder) return null;
      if (known) {
        const now = [...known.opened.files.keys()].map((path) => (path === folder!.cue.path ? folder!.cue : folder!.files.get(path))).filter((f) => f !== undefined);
        if (stamp(now) === stamp(known.opened.files.values())) return known;
      }
      const opened = await openCueFolder(folder);
      const made: Kept = { opened, table: vcdTable(opened.disc) };
      this.kept.delete(id);
      this.kept.set(id, made);
      while (this.kept.size > this.max) this.kept.delete(this.kept.keys().next().value!);
      return made;
    } catch (err) {
      if (err instanceof VcdParseError) return null;
      throw err;
    }
  }

  /**
   * The manifest of the image: the cue sheet and its track files at the root, by upper-case name, and the track
   * table (`VCD_TABLE_PATH`), with the cue sheet and the table inline. Null when the image can't be opened.
   */
  async manifest(cueAbs: string, disc: { id: string; name: string }): Promise<DiscManifest | null> {
    const kept = await this.get(disc.id, cueAbs, true);
    if (!kept) return null;
    const files = [...cueManifestFiles(kept.opened), { path: VCD_TABLE_PATH, size: kept.table.length }].sort((a, b) => (a.path < b.path ? -1 : 1));
    const inline = { [kept.opened.cue.path]: Buffer.from(kept.opened.bytes).toString('base64'), [VCD_TABLE_PATH]: Buffer.from(kept.table).toString('base64') };
    return { discId: disc.id, name: disc.name, files, inline };
  }

  /** The file of the image a manifest path names, in any case: the cue sheet or one of its track files, nothing else. */
  async file(id: string, cueAbs: string, path: string): Promise<CueFile | null> {
    return (await this.get(id, cueAbs, false))?.opened.files.get(path.toUpperCase()) ?? null;
  }

  /** The image's largest track file. */
  async largest(id: string, cueAbs: string): Promise<CueFile | null> {
    const kept = await this.get(id, cueAbs, false);
    let best: CueFile | null = null;
    for (const file of kept?.opened.files.values() ?? []) if (file !== kept!.opened.cue && (!best || file.size > best.size)) best = file;
    return best;
  }
}
