import { readFileSync } from 'node:fs';
import { opendir, rename, stat, writeFile } from 'node:fs/promises';
import type { Dir } from 'node:fs';
import { join } from 'node:path';
import type { DiscEntry, FolderEntry } from '@seikou/nas/nas-api';
import { VcdMissingFileError, VcdParseError } from '@seikou/vcd/error';
import { cueManifestFiles, cueTrackBytes, openCueFolder, readCueFolder, type OpenedCue } from './cue-disc';
import { discId } from './disc-id';
import { isoDiscTree, readIsoTree } from './iso';
import { dvdIdFile, hddvdIdFile } from './manifest';
import { SacdParseError } from '@seikou/sacd/error';
import { isSacdFile, openSacdFile } from './sacd-disc';
import { readFolderEvidence, readIsoEvidence, sacdEvidenceOf, vcdEvidenceOf } from './titles/evidence';
import type { DiscEvidence } from './titles/evidence';

const MAX_DEPTH = 6;
/** A disc whose files changed within this long is still downloading and is left out of the library. */
export const SETTLE_MS = 3_600_000;
const SKIPPED = new Set(['bk', 'lost+found']);

/** Test hooks and the scan's pace. */
export interface LibraryOptions {
  /** Injected for tests. */
  opendir?: (path: string) => Promise<Dir>;
  /** Pause between directory reads, which keeps a scan gentle on disks that ignore ionice. Default 10. */
  scanPauseMs?: number;
  /** Injected for tests: the current time in ms. Default `Date.now`. */
  now?: () => number;
  /** For tests: told of every cue sheet the scan reads (one it knows already, as a disc or as none, is not read). */
  onCueRead?: (abs: string) => void;
  /** For tests: told of every `.iso` the scan opens to learn what it holds (one it knows already, as a disc or as none, is not opened). */
  onImageRead?: (abs: string) => void;
}

interface Node {
  folders: Map<string, FolderEntry>;
  discs: DiscEntry[];
}

interface LibraryRoot {
  name: string;
  dir: string;
  group?: string;
}

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name, 'ja');
const inRoot = (d: DiscEntry, root: string): boolean => d.path === root || d.path.startsWith(`${root}/`);

/** The next `at` (default 04:00) strictly after `now`, in server local time. */
export function nextNightly(now: Date, at: { hour: number; minute: number } = { hour: 4, minute: 0 }): Date {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), at.hour, at.minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

/**
 * The disc library: scans the configured roots (folders with BDMV, VIDEO_TS or HVDVD_TS, `.iso` files read through the UDF reader or
 * holding a Super Audio CD, and cue sheets whose image is a Video CD or Super Video CD), keeps the
 * discs and their evidence in a cache file, and answers listings from the last completed scan while the next one runs.
 * A disc still changing (see `SETTLE_MS`) is left out, and a root that is missing or empty keeps its earlier discs.
 */
export class Library {
  private tree = buildTree([]);
  private byId = new Map<string, DiscEntry>();
  /** Evidence of the installed discs, by id. */
  private evidenceById = new Map<string, DiscEvidence>();
  /**
   * Discs whose evidence was cached before dynamic ranges were recorded: served as SDR meanwhile, read again at the next
   * scan that reaches them, and saved without the field until then, so a restart doesn't take the stand-in as read.
   */
  private unreadRange = new Set<string>();
  /**
   * Blu-rays whose cached evidence is from before 3D or the parts of each playlist were recorded, or whose languages
   * are not yet the main title's: the next scan reads them again.
   */
  private unread3d = new Set<string>();
  private evidenceList: { readonly from: ReadonlyMap<string, DiscEvidence>; readonly list: readonly DiscEvidence[] } | null = null;
  /** During a scan: the evidence it started with, and what it has gathered so far. */
  private previousEvidence = new Map<string, DiscEvidence>();
  private nextEvidence = new Map<string, DiscEvidence>();
  private readonly scannedListeners: (() => void)[] = [];
  private running: Promise<void> | null = null;
  private readonly open: (path: string) => Promise<Dir>;
  private readonly pauseMs: number;
  private readonly now: () => number;
  private reads = 0;
  /** Roots the last completed scan found unreadable or empty (kept with their earlier discs); `missingNext` during a scan. */
  private missing = new Set<string>();
  private missingNext = new Set<string>();
  /**
   * Ids of `.iso` files that hold no Blu-ray, DVD, HD DVD or Super Audio CD, and of cue sheets that are no
   * Video CD's (a music rip's, another kind of disc's), so a rescan doesn't read them again. Kept in memory: a
   * restart reads each once more.
   */
  private readonly notDiscs = new Set<string>();
  /**
   * Ids of Super Audio CD images whose tables don't open (damaged, or cut short): listed, but their evidence isn't read
   * again (nor logged again) until the image changes. Kept in memory, as `notDiscs` is.
   */
  private readonly unreadableSacds = new Set<string>();
  private readonly onCueRead: ((abs: string) => void) | undefined;
  private readonly onImageRead: ((abs: string) => void) | undefined;

  constructor(
    private readonly roots: readonly { name: string; dir: string; group?: string }[],
    private readonly cacheFile: string,
    options: LibraryOptions = {},
  ) {
    this.open = options.opendir ?? opendir;
    this.pauseMs = options.scanPauseMs ?? 10;
    this.now = options.now ?? Date.now;
    this.onCueRead = options.onCueRead;
    this.onImageRead = options.onImageRead;
    try {
      const cached: unknown = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (Array.isArray(cached)) {
        const discs: DiscEntry[] = [];
        const evidence = new Map<string, DiscEvidence>();
        for (const e of cached) {
          if (!this.valid(e)) continue;
          // Each cached disc carries its evidence; an older cache has none, and the next scan reads it.
          const { evidence: ev, ...disc } = e as DiscEntry & { evidence?: unknown };
          discs.push(disc);
          if (validEvidence(ev, disc)) {
            evidence.set(disc.id, ev);
            if (ev.format === undefined && (ev.threeD === undefined || ev.languagesFrom === undefined || ev.playlists.some((p) => p.items === undefined))) this.unread3d.add(disc.id);
          }
          else if (isRecord(ev) && !('dynamicRange' in ev && 'languages' in ev) && validEvidence({ dynamicRange: null, languages: null, ...ev }, disc)) {
            evidence.set(disc.id, { dynamicRange: null, languages: null, ...(ev as Partial<DiscEvidence>) } as DiscEvidence);
            this.unreadRange.add(disc.id);
          }
        }
        this.install(discs, evidence);
      }
    } catch {
      // No usable cache: the first scan fills it.
    }
  }

  /** Whether a scan is running now. */
  get scanning(): boolean {
    return this.running !== null;
  }

  /** The folders and discs directly under `path` (empty for the top level; else a root's or group's name, then subfolders); null when there is no such folder. */
  list(path: string): { folders: FolderEntry[]; discs: DiscEntry[] } | null {
    const key = path.replace(/\/+$/, '');
    // A group's folders are listed under the group's name, and merge those of its roots, plus a real top-level folder
    // of the same name in an ungrouped root.
    const slash = key.indexOf('/');
    const head = slash < 0 ? key : key.slice(0, slash);
    if (key !== '' && this.roots.some((r) => r.group === head)) {
      const rest = slash < 0 ? '' : key.slice(slash);
      const members = this.groupBases(head).flatMap((base) => {
        const node = this.tree.get(`${base}${rest}`);
        return node ? [{ base, node }] : [];
      });
      if (members.length === 0) return null;
      return {
        folders: mergeFolders(members.flatMap((m) => [...m.node.folders.values()].map((f) => ({ ...f, path: `${head}${f.path.slice(m.base.length)}` })))),
        discs: members.flatMap((m) => m.node.discs).sort(byName),
      };
    }
    // The top level shows the children of every ungrouped root, merged, and one folder per group.
    const nodes = key === '' ? this.roots.filter((r) => r.group === undefined).map((r) => this.tree.get(r.name)) : [this.tree.get(key)];
    if (key !== '' && !nodes[0]) return null;
    const present = nodes.filter((n): n is Node => n !== undefined);
    let folders = present.flatMap((n) => [...n.folders.values()]);
    if (key === '') {
      for (const group of new Set(this.roots.flatMap((r) => (r.group === undefined ? [] : [r.group])))) {
        const inGroup = this.groupBases(group).map((base) => this.tree.get(base)).filter((n): n is Node => n !== undefined);
        const discs = inGroup.reduce((sum, n) => sum + n.discs.length + [...n.folders.values()].reduce((s, f) => s + f.discs, 0), 0);
        // A real folder with the group's name is part of the group folder, not a second one.
        folders = folders.filter((f) => f.name !== group);
        if (discs > 0) folders.push({ name: group, path: group, discs });
      }
    }
    return { folders: folders.sort(byName), discs: present.flatMap((n) => n.discs).sort(byName) };
  }

  /** Tree keys whose children make up a group's folder: its roots, and a same-named top-level folder of an ungrouped root. */
  private groupBases(group: string): string[] {
    return this.roots.map((r) => (r.group === group ? r.name : r.group === undefined ? `${r.name}/${group}` : null)).filter((b): b is string => b !== null);
  }

  /** The evidence of every listed disc whose evidence has been read: the same list until a scan installs new evidence. */
  evidence(): readonly DiscEvidence[] {
    if (this.evidenceList?.from !== this.evidenceById) this.evidenceList = { from: this.evidenceById, list: [...this.evidenceById.values()] };
    return this.evidenceList.list;
  }

  /** Calls `listener` after every completed scan. */
  onScanned(listener: () => void): void {
    this.scannedListeners.push(listener);
  }

  /** The listed disc with this id, or null. */
  disc(id: string): DiscEntry | null {
    return this.byId.get(id) ?? null;
  }

  /** Where a disc's folder (or ISO file) is on this machine, or null if its root is no longer configured. */
  locate(disc: DiscEntry): string | null {
    const root = this.roots.find((r) => disc.path.startsWith(`${r.name}/`));
    return root ? join(root.dir, disc.path.slice(root.name.length + 1)) : null;
  }

  /** Each configured root with how many discs it holds now and whether the last completed scan found it missing or empty. */
  drives(): { name: string; discs: number; missing: boolean }[] {
    return this.roots.map((r) => ({
      name: r.name,
      discs: [...this.byId.values()].filter((d) => inRoot(d, r.name)).length,
      missing: this.missing.has(r.name),
    }));
  }

  /**
   * Drops the discs kept for a root the last scan found missing (a drive gone for good), saves the library and tells the
   * scan listeners. If the drive comes back, the next scan lists its discs again. Refused while a scan runs, since it
   * would put back what it kept.
   */
  async forget(name: string): Promise<'forgotten' | 'present' | 'unknown' | 'scanning'> {
    if (!this.roots.some((r) => r.name === name)) return 'unknown';
    if (this.running) return 'scanning';
    if (!this.missing.has(name)) return 'present';
    const discs = [...this.byId.values()].filter((d) => !inRoot(d, name));
    this.install(discs, this.evidenceById);
    this.tellScanned();
    await this.save(discs, this.evidenceById);
    return 'forgotten';
  }

  /** Rescans every root; list() keeps answering from the previous tree meanwhile. A scan already running is joined. */
  scan(): Promise<void> {
    this.running ??= this.doScan().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private valid(e: unknown): e is DiscEntry {
    if (typeof e !== 'object' || e === null) return false;
    const d = e as Record<string, unknown>;
    return (
      typeof d.id === 'string' &&
      typeof d.name === 'string' &&
      typeof d.path === 'string' &&
      // a cue sheet's image is a Video CD or a Super Video CD, and only it is one
      (d.kind === 'cue' ? d.format === 'vcd' || d.format === 'svcd' : (d.kind === 'folder' || d.kind === 'iso') && (d.format === undefined || d.format === 'bdmv' || d.format === 'dvd' || d.format === 'hddvd' || (d.kind === 'iso' && d.format === 'sacd'))) &&
      typeof d.sizeBytes === 'number' &&
      this.roots.some((r) => d.path === r.name || (d.path as string).startsWith(`${r.name}/`))
    );
  }

  private install(discs: DiscEntry[], evidence: ReadonlyMap<string, DiscEvidence>): void {
    this.tree = buildTree(discs);
    this.byId = new Map(discs.map((d) => [d.id, d]));
    this.evidenceById = new Map(discs.flatMap((d) => (evidence.has(d.id) ? [[d.id, evidence.get(d.id)!] as const] : [])));
  }

  /** Writes library.json: the discs with their evidence. */
  private async save(discs: readonly DiscEntry[], evidence: ReadonlyMap<string, DiscEvidence>): Promise<void> {
    try {
      const tmp = `${this.cacheFile}.tmp`;
      await writeFile(tmp, JSON.stringify(discs.map((d) => ({ ...d, evidence: savedEvidence(evidence.get(d.id), this.unreadRange.has(d.id)) }))));
      await rename(tmp, this.cacheFile);
    } catch (err) {
      console.error('could not write the library cache', err);
    }
  }

  private tellScanned(): void {
    for (const listener of this.scannedListeners) {
      try {
        listener();
      } catch (err) {
        console.error('a scan listener failed', err);
      }
    }
  }

  private async doScan(): Promise<void> {
    const found: DiscEntry[] = [];
    const previous = this.byId;
    const progressive = previous.size === 0;
    this.reads = 0;
    this.previousEvidence = this.evidenceById;
    this.nextEvidence = new Map();
    this.missingNext = new Set();
    for (const root of this.roots) {
      await this.scanRoot(root, found, previous);
      if (progressive) this.install([...found], this.nextEvidence);
    }
    this.install(found, this.nextEvidence);
    this.missing = this.missingNext;
    await this.save(found, this.nextEvidence);
    this.tellScanned();
  }

  /**
   * Carries a disc's evidence over from the previous scan, if it had any; true if it did and it needs no new read (one
   * cached before dynamic ranges is carried too, so it is kept if the read fails, but answers false).
   */
  private carryEvidence(id: string): boolean {
    const ev = this.previousEvidence.get(id);
    if (ev) this.nextEvidence.set(id, ev);
    return ev !== undefined && !this.unreadRange.has(id) && !this.unread3d.has(id);
  }

  /** Reads a disc's evidence, at the scan's pace; a failed read leaves it out, to be read again by the next scan. */
  private async readEvidence(disc: DiscEntry, read: () => Promise<DiscEvidence>): Promise<void> {
    await this.pace();
    try {
      this.nextEvidence.set(disc.id, await read());
      this.unreadRange.delete(disc.id);
      this.unread3d.delete(disc.id);
    } catch (err) {
      console.error(`could not read the evidence of ${disc.path}`, err);
    }
  }

  private async scanRoot(root: LibraryRoot, out: DiscEntry[], previous: Map<string, DiscEntry>): Promise<void> {
    let queue: { rel: string; abs: string; depth: number }[] = [{ rel: root.name, abs: root.dir, depth: 0 }];
    while (queue.length > 0) {
      const next: typeof queue = [];
      for (const dir of queue) {
        const entries = await this.readDir(dir.abs);
        if (!entries || (dir.depth === 0 && entries.length === 0)) {
          // An unreadable or empty root (a drive that isn't mounted) keeps what it had rather than losing its discs.
          if (dir.depth === 0) {
            this.missingNext.add(root.name);
            for (const d of previous.values()) {
              if (d.path !== root.name && !d.path.startsWith(`${root.name}/`)) continue;
              out.push(d);
              this.carryEvidence(d.id);
            }
          }
          continue;
        }
        const bdmv = entries.find((e) => e.isDir && e.name.toLowerCase() === 'bdmv');
        if (bdmv) {
          const disc =
            (await this.folderDisc(dir.rel, join(dir.abs, bdmv.name), previous)) ?? (await this.wrappedDisc(dir.rel, join(dir.abs, bdmv.name), previous));
          if (disc) {
            out.push(disc);
            continue;
          }
        }
        // A VIDEO_TS beside a BDMV is ignored (the Blu-ray is the disc, as in the app), even while that Blu-ray isn't
        // listed. A DVD folder's other subfolders and images are still walked, so a Blu-ray or an image beside a bonus
        // DVD is listed as it was before DVDs were.
        const videoTs = bdmv ? undefined : entries.find((e) => e.isDir && e.name.toLowerCase() === 'video_ts');
        if (videoTs) {
          const disc = await this.dvdDisc(dir.rel, join(dir.abs, videoTs.name), previous);
          if (disc) out.push(disc);
        }
        // An HVDVD_TS counts only where there is neither, with its ADV_OBJ beside it; without a playlist there
        // (a standard content disc, which the player doesn't open) the folder is walked like any other.
        const hvdvdTs = bdmv || videoTs ? undefined : entries.find((e) => e.isDir && e.name.toLowerCase() === 'hvdvd_ts');
        const advObj = hvdvdTs && entries.find((e) => e.isDir && e.name.toLowerCase() === 'adv_obj');
        const hddvd = hvdvdTs && advObj ? await this.hddvdDisc(dir.rel, join(dir.abs, hvdvdTs.name), join(dir.abs, advObj.name), previous) : null;
        if (hddvd) out.push(hddvd);
        for (const e of entries) {
          if (e.name.startsWith('.') || SKIPPED.has(e.name.toLowerCase()) || e === bdmv || e === videoTs || (hddvd && (e === hvdvdTs || e === advObj))) continue;
          const rel = `${dir.rel}/${e.name}`;
          if (e.isDir) {
            if (dir.depth < MAX_DEPTH) next.push({ rel, abs: join(dir.abs, e.name), depth: dir.depth + 1 });
          } else if (e.isFile && e.name.toLowerCase().endsWith('.iso')) {
            const disc = await this.isoDisc(rel, join(dir.abs, e.name), e.name, previous);
            if (disc) out.push(disc);
          } else if (e.isFile && e.name.toLowerCase().endsWith('.cue')) {
            // an image alone in its folder is that folder's disc, as a disc folder is: listed beside it under its
            // name; where a folder holds several (or the image lies in the root itself), each is listed in the
            // folder under its cue sheet's name
            const alone = dir.depth > 0 && entries.filter((o) => o.isFile && o.name.toLowerCase().endsWith('.cue')).length === 1;
            const name = alone ? dir.rel.slice(dir.rel.lastIndexOf('/') + 1) : e.name.slice(0, -4);
            const disc = await this.cueDisc(alone ? dir.rel : rel, join(dir.abs, e.name), name, previous);
            if (disc) out.push(disc);
          }
        }
      }
      queue = next;
    }
  }

  /** Waits `scanPauseMs` before every read of a scan but the first. */
  private async pace(): Promise<void> {
    if (this.reads++ > 0 && this.pauseMs > 0) await new Promise((r) => setTimeout(r, this.pauseMs));
  }

  private async readDir(abs: string): Promise<{ name: string; isDir: boolean; isFile: boolean }[] | null> {
    await this.pace();
    let dir: Dir;
    try {
      dir = await this.open(abs);
    } catch {
      return null;
    }
    const entries: { name: string; isDir: boolean; isFile: boolean }[] = [];
    try {
      for await (const e of dir) entries.push({ name: e.name, isDir: e.isDirectory(), isFile: e.isFile() });
    } catch {
      return null;
    }
    return entries;
  }

  /**
   * An ISO disc if the image's UDF tree has BDMV/INDEX.BDMV, or VIDEO_TS/VIDEO_TS.IFO (a DVD), or an HD DVD's playlist;
   * else if it is a Super Audio CD image (`isSacdFile`). Its id is made from the path, image size and mtime; an image
   * whose id is already known either way (a disc in `previous`, or not a disc) isn't read again.
   */
  private async isoDisc(rel: string, abs: string, name: string, previous: Map<string, DiscEntry>): Promise<DiscEntry | null> {
    let st;
    try {
      st = await stat(abs);
    } catch {
      return null; // Vanished mid-scan.
    }
    const id = discId(rel, st.size, st.mtimeMs);
    const known = previous.get(id);
    if (known?.kind === 'iso') {
      const disc: DiscEntry = { id, name, path: rel, kind: 'iso', sizeBytes: st.size, ...(known.format === 'dvd' || known.format === 'hddvd' || known.format === 'sacd' ? { format: known.format } : {}) };
      if (!this.carryEvidence(id) && (await this.isSettled(abs, this.now()))) {
        if (disc.format === 'sacd') await this.readSacdEvidence(disc, abs);
        else await this.readEvidence(disc, async () => readIsoEvidence(disc, abs, await readIsoTree(abs)));
      }
      return disc;
    }
    if (!(await this.isSettled(abs, this.now()))) return this.keepPrevious(rel, previous);
    if (this.notDiscs.has(id)) return null;
    try {
      this.onImageRead?.(abs);
      // A disc's tree is parsed once, for both the probe and the evidence.
      const found = await isoDiscTree(abs);
      if (found) {
        const disc: DiscEntry = { id, name, path: rel, kind: 'iso', sizeBytes: st.size, ...(found.format === 'bdmv' ? {} : { format: found.format }) };
        await this.readEvidence(disc, () => readIsoEvidence(disc, abs, found.tree));
        return disc;
      }
      // an image no UDF reader opens as a disc may be a Super Audio CD's: one read at sector 510 tells
      if (await isSacdFile(abs)) {
        const disc: DiscEntry = { id, name, path: rel, kind: 'iso', sizeBytes: st.size, format: 'sacd' };
        await this.readSacdEvidence(disc, abs);
        return disc;
      }
      this.notDiscs.add(id);
    } catch (err) {
      // A read error: left out of this scan, and tried again on the next.
      console.error(`could not read ${abs}`, err);
    }
    return null;
  }

  /** Reads a Super Audio CD image's evidence, unless its tables already failed to open; a failure to open them is remembered. */
  private async readSacdEvidence(disc: DiscEntry, abs: string): Promise<void> {
    if (this.unreadableSacds.has(disc.id)) return;
    await this.readEvidence(disc, async () => {
      try {
        return await sacdEvidence(disc, abs);
      } catch (err) {
        if (err instanceof SacdParseError) this.unreadableSacds.add(disc.id);
        throw err;
      }
    });
  }

  /**
   * A cue sheet's disc when its image is a Video CD or Super Video CD: its id is made from its path in the library
   * (`rel`: its folder's, or the cue sheet's own) and the cue sheet's size and mtime, its size is its track files'. A cue sheet whose id is known either way (a disc in `previous`, or none)
   * isn't read again; one whose files are not all there yet, or changed lately, is left for a later scan.
   */
  private async cueDisc(rel: string, abs: string, name: string, previous: Map<string, DiscEntry>): Promise<DiscEntry | null> {
    let st;
    try {
      st = await stat(abs);
    } catch {
      return null; // Vanished mid-scan.
    }
    const id = discId(rel, st.size, st.mtimeMs);
    const evidence = (disc: DiscEntry, opened: OpenedCue): DiscEvidence => vcdEvidenceOf(disc, opened.disc, cueManifestFiles(opened));
    const known = previous.get(id);
    if (known?.kind === 'cue') {
      const disc: DiscEntry = { ...known, name, path: rel };
      if (!this.carryEvidence(id)) {
        await this.readEvidence(disc, async () => {
          const folder = await readCueFolder(abs, (dir) => this.readDir(dir));
          if (!folder) throw new Error('the cue sheet is no longer a Video CD\'s');
          return evidence(disc, await openCueFolder(folder));
        });
      }
      return disc;
    }
    if (this.notDiscs.has(id)) return null;
    if (!(await this.isSettled(abs, this.now()))) return this.keepPrevious(rel, previous);
    try {
      this.onCueRead?.(abs);
      const folder = await readCueFolder(abs, (dir) => this.readDir(dir));
      if (!folder) {
        this.notDiscs.add(id);
        return null;
      }
      if (folder.missing || this.now() - folder.newestMs < SETTLE_MS) return this.keepPrevious(rel, previous);
      await this.pace();
      const opened = await openCueFolder(folder);
      const disc: DiscEntry = { id, name, path: rel, kind: 'cue', sizeBytes: cueTrackBytes(opened), format: opened.disc.kind };
      this.nextEvidence.set(id, evidence(disc, opened));
      this.unreadRange.delete(id);
      this.unread3d.delete(id);
      return disc;
    } catch (err) {
      if (err instanceof VcdParseError || err instanceof VcdMissingFileError) this.notDiscs.add(id);
      // Any other failure is a read error: left out of this scan, and tried again on the next.
      else console.error(`could not read ${abs}`, err);
      return null;
    }
  }

  /**
   * Whether nothing of a disc changed in the last `SETTLE_MS`. `abs` is an ISO file, a BDMV directory, a VIDEO_TS
   * directory or an HVDVD_TS directory; for a BDMV directory the newest mtime of index.bdmv and the files of PLAYLIST,
   * CLIPINF and STREAM counts, for VIDEO_TS that of its IFO, BUP and VOB files, for HVDVD_TS that of every file in it.
   */
  async isSettled(abs: string, nowMs: number): Promise<boolean> {
    let newest = 0;
    try {
      const st = await stat(abs);
      newest = st.mtimeMs;
      if (st.isDirectory()) {
        const entries = (await this.readDir(abs)) ?? [];
        const files: string[] = [];
        const folder = abs.slice(abs.lastIndexOf('/') + 1).toLowerCase();
        const dvd = folder === 'video_ts';
        for (const e of entries) {
          const lower = e.name.toLowerCase();
          if (folder === 'hvdvd_ts') {
            if (e.isFile) files.push(join(abs, e.name));
          } else if (dvd) {
            if (e.isFile && /\.(ifo|bup|vob)$/.test(lower)) files.push(join(abs, e.name));
          } else if (e.isFile && lower === 'index.bdmv') files.push(join(abs, e.name));
          else if (e.isDir && (lower === 'playlist' || lower === 'clipinf' || lower === 'stream')) {
            for (const f of (await this.readDir(join(abs, e.name))) ?? []) if (f.isFile) files.push(join(abs, e.name, f.name));
          }
        }
        newest = 0;
        for (const f of files) {
          try {
            newest = Math.max(newest, (await stat(f)).mtimeMs);
          } catch {
            // Vanished mid-scan.
          }
        }
      }
    } catch {
      return false;
    }
    return nowMs - newest >= SETTLE_MS;
  }

  private previousPaths: { source: Map<string, DiscEntry>; byPath: Map<string, DiscEntry> } | null = null;

  /** The previous scan's discs by path, built once per scan. */
  private previousByPath(previous: Map<string, DiscEntry>): Map<string, DiscEntry> {
    if (this.previousPaths?.source !== previous) this.previousPaths = { source: previous, byPath: new Map([...previous.values()].map((d) => [d.path, d])) };
    return this.previousPaths.byPath;
  }

  /** An unsettled disc keeps its entry from the previous scan, if it had one. */
  private keepPrevious(rel: string, previous: Map<string, DiscEntry>): DiscEntry | null {
    const kept = this.previousByPath(previous).get(rel) ?? null;
    if (kept) this.carryEvidence(kept.id);
    return kept;
  }

  /**
   * A disc packed one level down, as some releases are (`<volume>/BDMV/BDMV/index.bdmv` beside `<volume>/BDMV/CERTIFICATE`):
   * the outer BDMV folder is the disc's own folder, listed under the volume's name. Null when `outerDir` holds no BDMV
   * folder with index.bdmv.
   */
  private async wrappedDisc(rel: string, outerDir: string, previous: Map<string, DiscEntry>): Promise<DiscEntry | null> {
    const inner = (await this.readDir(outerDir))?.find((e) => e.isDir && e.name.toLowerCase() === 'bdmv');
    if (!inner) return null;
    const outer = outerDir.slice(outerDir.lastIndexOf('/') + 1);
    return this.folderDisc(`${rel}/${outer}`, join(outerDir, inner.name), previous, rel.slice(rel.lastIndexOf('/') + 1));
  }

  /**
   * A folder disc if `bdmvDir` holds index.bdmv; its size is that of the clips in STREAM, carried over from `previous`
   * when the id is unchanged. It is named `name`, or by the last segment of `rel`.
   */
  private async folderDisc(rel: string, bdmvDir: string, previous: Map<string, DiscEntry>, name?: string): Promise<DiscEntry | null> {
    const entries = await this.readDir(bdmvDir);
    const index = entries?.find((e) => e.isFile && e.name.toLowerCase() === 'index.bdmv');
    if (!entries || !index) return null;
    const stream = entries.find((e) => e.isDir && e.name.toLowerCase() === 'stream');
    const sizeOf = (): Promise<number> => (stream ? this.sizeOfFiles(join(bdmvDir, stream.name)) : Promise.resolve(0));
    return this.folderEntry(rel, previous, { idFile: join(bdmvDir, index.name), mediaDir: bdmvDir, sizeOf, name });
  }

  /**
   * A folder DVD if `videoTsDir` holds VIDEO_TS.IFO (or its backup), whose identity makes the id; its size is that of
   * its VOBs, carried over from `previous` when the id is unchanged.
   */
  private async dvdDisc(rel: string, videoTsDir: string, previous: Map<string, DiscEntry>): Promise<DiscEntry | null> {
    await this.pace();
    const idFile = await dvdIdFile(videoTsDir);
    const sizeOf = (): Promise<number> => this.sizeOfFiles(videoTsDir, '.VOB');
    return idFile ? this.folderEntry(rel, previous, { idFile, mediaDir: videoTsDir, sizeOf, format: 'dvd' }) : null;
  }

  /**
   * A folder HD DVD if `advObjDir` holds a playlist, whose identity makes the id; its size is that of the EVOs in
   * `hvdvdTsDir`, carried over from `previous` when the id is unchanged.
   */
  private async hddvdDisc(rel: string, hvdvdTsDir: string, advObjDir: string, previous: Map<string, DiscEntry>): Promise<DiscEntry | null> {
    await this.pace();
    const idFile = await hddvdIdFile(advObjDir);
    const sizeOf = (): Promise<number> => this.sizeOfFiles(hvdvdTsDir, '.EVO');
    return idFile ? this.folderEntry(rel, previous, { idFile, mediaDir: hvdvdTsDir, sizeOf, format: 'hddvd' }) : null;
  }

  /**
   * What the three kinds of folder disc share. The size and mtime of `idFile` make the id with `rel`; null when it
   * can't be read. A disc whose id `previous` has is unchanged, so its size is carried over and its files aren't read
   * again. A new or changed one is listed once `mediaDir` (the folder of its streams) has settled, sized by `sizeOf`;
   * until then the entry `previous` has at this path stays. The evidence is read from the disc's own folder, the one
   * above `mediaDir`.
   */
  private async folderEntry(
    rel: string,
    previous: Map<string, DiscEntry>,
    o: { readonly idFile: string; readonly mediaDir: string; readonly sizeOf: () => Promise<number>; readonly format?: 'dvd' | 'hddvd'; readonly name?: string | undefined },
  ): Promise<DiscEntry | null> {
    let st;
    try {
      st = await stat(o.idFile);
    } catch {
      return null;
    }
    const id = discId(rel, st.size, st.mtimeMs);
    const known = previous.get(id);
    const unchanged = known !== undefined && known.kind === 'folder' && (o.format === undefined || known.format === o.format);
    const settled = (): Promise<boolean> => this.isSettled(o.mediaDir, this.now());
    if (!unchanged && !(await settled())) return this.keepPrevious(rel, previous);
    const disc: DiscEntry = {
      id,
      name: o.name ?? rel.slice(rel.lastIndexOf('/') + 1),
      path: rel,
      kind: 'folder',
      sizeBytes: unchanged ? known.sizeBytes : await o.sizeOf(),
      ...(o.format ? { format: o.format } : {}),
    };
    // an unchanged disc keeps the evidence it has; one that has none yet is read once it has settled
    if (!unchanged || (!this.carryEvidence(id) && (await settled()))) {
      await this.readEvidence(disc, () => readFolderEvidence(disc, join(o.mediaDir, '..'), (dir) => this.readDir(dir)));
    }
    return disc;
  }

  /** The sizes of the files in `dir` added up, only those ending in `extension` (any case) when given; a file that vanished mid-scan counts nothing. */
  private async sizeOfFiles(dir: string, extension?: string): Promise<number> {
    let total = 0;
    for (const f of (await this.readDir(dir)) ?? []) {
      if (!f.isFile || (extension !== undefined && !f.name.toUpperCase().endsWith(extension))) continue;
      try {
        total += (await stat(join(dir, f.name))).size;
      } catch {
        // Vanished mid-scan.
      }
    }
    return total;
  }
}

/** The evidence of the Super Audio CD image `disc` at `abs`, read from its tables. */
async function sacdEvidence(disc: DiscEntry, abs: string): Promise<DiscEvidence> {
  const opened = await openSacdFile(abs);
  return sacdEvidenceOf(disc, opened.disc, { path: opened.path, size: opened.size });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** Whether a playlist's optional list of times is absent or all finite numbers. */
const isSeconds = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((n) => Number.isFinite(n)));

/** A disc's evidence as library.json keeps it: without the dynamic range and languages while those are only stand-ins. */
function savedEvidence(ev: DiscEvidence | undefined, unread: boolean): unknown {
  if (!ev || !unread) return ev;
  const { dynamicRange: _, languages: __, ...rest } = ev;
  return rest;
}

/** Whether a cached `evidence` field has the shape of a disc's evidence (for that disc), down to its elements. */
function validEvidence(ev: unknown, disc: DiscEntry): ev is DiscEvidence {
  if (!isRecord(ev)) return false;
  return (
    ev.discId === disc.id &&
    ev.path === disc.path &&
    (ev.fingerprint === null || typeof ev.fingerprint === 'string') &&
    Array.isArray(ev.discTitles) &&
    ev.discTitles.every((t) => isRecord(t) && typeof t.lang === 'string' && typeof t.name === 'string') &&
    isStrings(ev.segments) &&
    isStrings(ev.catalogueNumbers) &&
    Array.isArray(ev.playlists) &&
    ev.playlists.every(
      (p) => isRecord(p) && typeof p.id === 'string' && Number.isFinite(p.durationS) && Number.isInteger(p.chapters) && isStrings(p.clips) && isSeconds(p.items) && isSeconds(p.marks),
    ) &&
    // evidence cached before dynamic ranges were recorded lacks the field, and is read again
    (ev.dynamicRange === null || ev.dynamicRange === 'dv' || ev.dynamicRange === 'hdr10plus' || ev.dynamicRange === 'hdr10') &&
    // evidence cached before languages were recorded lacks the field, and is read again
    (ev.languages === null || (isRecord(ev.languages) && isStrings(ev.languages.audio) && isStrings(ev.languages.subtitles))) &&
    // evidence cached before 3D was recorded lacks the field, and is read again
    (ev.threeD === undefined || typeof ev.threeD === 'boolean') &&
    // evidence cached before a Blu-ray's languages were its main title's lacks the mark, and is read again
    (ev.languagesFrom === undefined || ev.languagesFrom === 'main-title') &&
    // a disc that is no Blu-ray says so in its evidence, and only such a disc
    ev.format === (disc.format === 'bdmv' ? undefined : disc.format)
  );
}

function mergeFolders(folders: FolderEntry[]): FolderEntry[] {
  const merged = new Map<string, FolderEntry>();
  for (const f of folders) {
    const prev = merged.get(f.path);
    merged.set(f.path, prev ? { ...prev, discs: prev.discs + f.discs } : f);
  }
  return [...merged.values()].sort(byName);
}

function buildTree(discs: readonly DiscEntry[]): Map<string, Node> {
  const tree = new Map<string, Node>([['', { folders: new Map(), discs: [] }]]);
  const node = (path: string): Node => {
    let n = tree.get(path);
    if (!n) tree.set(path, (n = { folders: new Map(), discs: [] }));
    return n;
  };
  for (const disc of discs) {
    const parts = disc.path.split('/');
    let parent = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parent === '' ? parts[i]! : `${parent}/${parts[i]}`;
      const holder = node(parent);
      const prev = holder.folders.get(path);
      holder.folders.set(path, { name: parts[i]!, path, discs: (prev?.discs ?? 0) + 1 });
      node(path);
      parent = path;
    }
    node(parent).discs.push(disc);
  }
  return tree;
}
