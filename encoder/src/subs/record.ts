// SPDX-License-Identifier: LGPL-3.0-or-later
/** The saved subtitle record: what the user chose for one disc playlist, kept for the encode to read. */
import { access, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseDiscKey } from '@seikou/nas/disc-key';
import { replaceAtomically } from '@seikou/titles';
import { readCachedRelease } from './release-cache';
import type { TrackKind } from './release-match';

/** One subtitle track of an episode. Array order in `RecordEpisode.tracks` is the MKV track order. */
export interface RecordTrack {
  /** Path of the track's ASS file, relative to the data directory. */
  file: string;
  /** The id of the track's release in `SubtitleRecord.releases`. */
  release: string;
  /** Whether the track holds all dialogue or only signs and songs. */
  kind: TrackKind;
  /** ISO 639-2 three-letter language code. */
  language: string;
  /** Track name shown in players. */
  name: string;
  /** Shift found by alignment, in milliseconds. */
  shiftMs: number;
  /** The user's extra adjustment on top of `shiftMs`, in milliseconds. */
  nudgeMs: number;
  /** Per-segment offsets for a track that needs a split: from `fromMs` on, use `offsetMs`. Null when none. */
  split: { fromMs: number; offsetMs: number }[] | null;
  /** The metadata panel's tick: false when the user unticked the track. */
  included: boolean;
}

/** A release the record's tracks came from, as picked in the helper. */
export interface RecordRelease {
  /** Where the release came from. */
  source: 'seadex' | 'tosho' | 'local';
  /** The release's cache key, such as `tosho-7001`; a track's `release` names it. */
  id: string;
  /** The release group; empty when none. */
  group: string;
  /** A name to show. */
  label: string;
}

/** A choice about one stream of the second disc, found by its language and its place among that language's streams. */
export interface SecondChoice {
  /** ISO 639-2 code of the stream. */
  language: string;
  /** 1-based position among the second disc's streams of that language, in STN order. */
  nth: number;
  /** Track name for players. */
  name: string;
  /** The metadata panel's tick. */
  included: boolean;
  /** Set on a subtitle stream the player shows only for foreign speech. */
  forced?: boolean;
}

/** The container-level metadata the user edited for one episode. */
export interface RecordMetadata {
  /** Title of the MKV. */
  title: string;
  /** Name and language of the video track. */
  video: { name: string; language: string };
  /** Audio streams in MKV order, keyed by the playlist's PID. */
  audio: { pid: number; name: string; language: string; included: boolean }[];
  /** The first disc's PGS streams in stream order, keyed by PID; absent means every one kept under its default name. */
  pgs?: { pid: number; name: string; language: string; included: boolean }[];
  /** The second disc's audio and PGS choices; absent means the English dub and its full subtitles, default names. */
  second?: { audio: SecondChoice[]; pgs: SecondChoice[] };
  /**
   * Chapter names, in chapter order, as older encoders wrote them. The backend now saves `[]` here (`withoutChapterNames`);
   * the names live in the episode info file (`plan/episode-info.ts`), and an older record's are moved there when it is
   * loaded.
   */
  chapters: string[];
}

/** One episode cut from the playlist. */
export interface RecordEpisode {
  /** 1-based position among the episodes of the playlist; unique within the record. */
  index: number;
  /** Episode title. */
  title: string;
  /** Subtitle tracks in MKV order; the first of each kind is the default. */
  tracks: RecordTrack[];
  /** The metadata panel's values. */
  metadata: RecordMetadata;
}

/** Everything saved for one disc and playlist. All paths are relative to the data directory. */
export interface SubtitleRecord {
  /** The disc's key and a human label. */
  disc: { key: string; label: string };
  /** The playlist's id, such as `00000`. */
  playlist: string;
  /** The episode spec the encode was planned with, such as `1-4,5-8`. */
  episodeSpec: string;
  /** The show picked on AniList, and how many episodes the release numbers ahead of the disc. */
  anilist: { id: number; title: string; episodeOffset: number } | null;
  /** Every release the tracks came from, in the order they were added; empty when no track is saved. Ids are unique. */
  releases: RecordRelease[];
  /** Font files used by the tracks: the union of the fonts of every release in `releases`. */
  fonts: string[];
  /** The episodes, in `index` order of the user's choosing. */
  episodes: RecordEpisode[];
  /** When the record was saved, as an ISO 8601 UTC string, set by the caller. */
  savedAt: string;
}

/** A record failed validation or could not be parsed; the message starts with the JSON path of the first bad field. */
export class RecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordError';
  }
}

function bad(path: string, why: string): never {
  throw new RecordError(`${path}: ${why}`);
}

function obj(v: unknown, path: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad(path, 'expected an object');
  return v as Record<string, unknown>;
}
function str(v: unknown, path: string): string {
  return typeof v === 'string' ? v : bad(path, 'expected a string');
}
function arr(v: unknown, path: string): unknown[] {
  return Array.isArray(v) ? v : bad(path, 'expected an array');
}
function num(v: unknown, path: string): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : bad(path, 'expected a finite number');
}
function bool(v: unknown, path: string): boolean {
  return typeof v === 'boolean' ? v : bad(path, 'expected true or false');
}
function lang(v: unknown, path: string): string {
  const s = str(v, path);
  return /^[a-z]{3}$/.test(s) ? s : bad(path, 'expected an ISO 639-2 three-letter code');
}
function checkedDiscKey(v: unknown, path: string): string {
  const s = str(v, path);
  return parseDiscKey(s) ? s : bad(path, 'expected a disc key (f.<32 hex> or d.<16 hex>)');
}
function playlistId(v: unknown, path: string): string {
  const s = str(v, path);
  return /^\d{5}$/.test(s) ? s : bad(path, 'expected a five-digit playlist id');
}
function relPath(v: unknown, path: string): string {
  const s = str(v, path);
  if (s === '' || s.startsWith('/') || s.startsWith('\\') || /^[a-zA-Z]:/.test(s)) {
    return bad(path, 'expected a path relative to the data directory');
  }
  if (s.split(/[\\/]/).includes('..')) return bad(path, 'the path must not contain ..');
  return s;
}

function parseRelease(v: unknown, path: string): RecordRelease {
  const r = obj(v, path);
  const source = r.source;
  if (source !== 'seadex' && source !== 'tosho' && source !== 'local') {
    bad(`${path}.source`, 'expected "seadex", "tosho" or "local"');
  }
  return {
    source: source as RecordRelease['source'],
    id: str(r.id, `${path}.id`),
    group: str(r.group, `${path}.group`),
    label: str(r.label, `${path}.label`),
  };
}

function parseTrack(v: unknown, path: string, release: string | undefined): RecordTrack {
  const o = obj(v, path);
  const kind = o.kind;
  if (kind !== 'full' && kind !== 'signs') bad(`${path}.kind`, 'expected "full" or "signs"');
  let split: RecordTrack['split'] = null;
  if (o.split !== null) {
    split = arr(o.split, `${path}.split`).map((s, i) => {
      const so = obj(s, `${path}.split[${i}]`);
      return {
        fromMs: num(so.fromMs, `${path}.split[${i}].fromMs`),
        offsetMs: num(so.offsetMs, `${path}.split[${i}].offsetMs`),
      };
    });
  }
  return {
    release: release ?? str(o.release, `${path}.release`),
    file: relPath(o.file, `${path}.file`),
    kind: kind as TrackKind,
    language: lang(o.language, `${path}.language`),
    name: str(o.name, `${path}.name`),
    shiftMs: num(o.shiftMs, `${path}.shiftMs`),
    nudgeMs: num(o.nudgeMs, `${path}.nudgeMs`),
    split,
    included: bool(o.included, `${path}.included`),
  };
}

function parseSecondChoice(v: unknown, path: string): SecondChoice {
  const o = obj(v, path);
  const nth = num(o.nth, `${path}.nth`);
  if (!Number.isInteger(nth) || nth < 1) bad(`${path}.nth`, 'expected a 1-based integer');
  const choice: SecondChoice = {
    language: lang(o.language, `${path}.language`),
    nth,
    name: str(o.name, `${path}.name`),
    included: bool(o.included, `${path}.included`),
  };
  if (o.forced !== undefined) choice.forced = bool(o.forced, `${path}.forced`);
  return choice;
}

function parseMetadata(v: unknown, path: string): RecordMetadata {
  const o = obj(v, path);
  const video = obj(o.video, `${path}.video`);
  const metadata: RecordMetadata = {
    title: str(o.title, `${path}.title`),
    video: { name: str(video.name, `${path}.video.name`), language: lang(video.language, `${path}.video.language`) },
    audio: arr(o.audio, `${path}.audio`).map((a, i) => {
      const p = `${path}.audio[${i}]`;
      const ao = obj(a, p);
      return {
        pid: num(ao.pid, `${p}.pid`),
        name: str(ao.name, `${p}.name`),
        language: lang(ao.language, `${p}.language`),
        included: bool(ao.included, `${p}.included`),
      };
    }),
    chapters: arr(o.chapters, `${path}.chapters`).map((c, i) => str(c, `${path}.chapters[${i}]`)),
  };
  if (o.pgs !== undefined) {
    metadata.pgs = arr(o.pgs, `${path}.pgs`).map((a, i) => {
      const p = `${path}.pgs[${i}]`;
      const ao = obj(a, p);
      return {
        pid: num(ao.pid, `${p}.pid`),
        name: str(ao.name, `${p}.name`),
        language: lang(ao.language, `${p}.language`),
        included: bool(ao.included, `${p}.included`),
      };
    });
  }
  if (o.second !== undefined) {
    const so = obj(o.second, `${path}.second`);
    metadata.second = {
      audio: arr(so.audio, `${path}.second.audio`).map((c, i) => parseSecondChoice(c, `${path}.second.audio[${i}]`)),
      pgs: arr(so.pgs, `${path}.second.pgs`).map((c, i) => parseSecondChoice(c, `${path}.second.pgs[${i}]`)),
    };
  }
  return metadata;
}

/**
 * Validates parsed JSON as a record and returns it as a clean copy, always in the current form: a record with the older
 * single `release` field reads as a one-item `releases` (none for null) with that id on each track. Throws
 * `RecordError` naming the JSON path of the first bad field. Checks that languages are three lowercase letters, shifts
 * are finite, episode indexes are positive integers and unique, release ids are unique, every track names a release of
 * the record, and every path is relative to the data directory without `..`.
 */
export function parseRecord(json: unknown): SubtitleRecord {
  const o = obj(json, '$');
  const disc = obj(o.disc, 'disc');
  let anilist: SubtitleRecord['anilist'] = null;
  if (o.anilist !== null) {
    const a = obj(o.anilist, 'anilist');
    anilist = {
      id: num(a.id, 'anilist.id'),
      title: str(a.title, 'anilist.title'),
      episodeOffset: num(a.episodeOffset, 'anilist.episodeOffset'),
    };
  }
  // A record from before the pool has one `release` (or null) and tracks that name none.
  const legacy = o.releases === undefined && o.release !== undefined;
  const releases: RecordRelease[] = legacy
    ? o.release === null ? [] : [parseRelease(o.release, 'release')]
    : arr(o.releases, 'releases').map((r, i) => parseRelease(r, `releases[${i}]`));
  const ids = new Set<string>();
  releases.forEach((r, i) => {
    if (ids.has(r.id)) bad(`releases[${i}].id`, `release ${r.id} appears twice`);
    ids.add(r.id);
  });
  const seen = new Set<number>();
  const episodes = arr(o.episodes, 'episodes').map((e, i): RecordEpisode => {
    const p = `episodes[${i}]`;
    const eo = obj(e, p);
    const index = num(eo.index, `${p}.index`);
    if (!Number.isInteger(index) || index < 1) bad(`${p}.index`, 'expected a 1-based integer');
    if (seen.has(index)) bad(`${p}.index`, `episode ${index} appears twice`);
    seen.add(index);
    return {
      index,
      title: str(eo.title, `${p}.title`),
      tracks: arr(eo.tracks, `${p}.tracks`).map((t, j) => {
        const tp = `${p}.tracks[${j}]`;
        const track = parseTrack(t, tp, legacy ? releases[0]?.id ?? '' : undefined);
        if (!ids.has(track.release)) bad(`${tp}.release`, 'expected the id of a release in releases');
        return track;
      }),
      metadata: parseMetadata(eo.metadata, `${p}.metadata`),
    };
  });
  return {
    disc: { key: checkedDiscKey(disc.key, 'disc.key'), label: str(disc.label, 'disc.label') },
    playlist: playlistId(o.playlist, 'playlist'),
    episodeSpec: str(o.episodeSpec, 'episodeSpec'),
    anilist,
    releases,
    fonts: arr(o.fonts, 'fonts').map((f, i) => relPath(f, `fonts[${i}]`)),
    episodes,
    savedAt: str(o.savedAt, 'savedAt'),
  };
}

/** The record with every episode's `metadata.chapters` emptied, as the backend saves it. */
export function withoutChapterNames(record: SubtitleRecord): SubtitleRecord {
  return { ...record, episodes: record.episodes.map((e) => ({ ...e, metadata: { ...e.metadata, chapters: [] } })) };
}

/** Group name `missingFiles` uses for fonts of a record that names no release. */
export const OWN_FILES_LABEL = 'your own files';

/** The cached files of one release a record names that are gone. */
export interface MissingGroup {
  /** The release's id in the record, or null for the group of a record that names no release. */
  id: string | null;
  /** The release's label for display, or `OWN_FILES_LABEL` for the null-id group. */
  release: string;
  /** The missing paths, relative to the data directory. */
  files: string[];
}

/** Reads and writes records under `<dataDir>/subtitles/<discKey>/<playlist>.json`. */
export class RecordStore {
  /** @param dataDir the app data directory; record paths are relative to it. */
  constructor(private readonly dataDir: string) {}

  /** The file a disc's playlist record lives in. Throws `RecordError` unless the key is a disc key and the playlist a five-digit id, so no segment can leave `subtitles/`. */
  path(discKey: string, playlist: string): string {
    checkedDiscKey(discKey, 'discKey');
    playlistId(playlist, 'playlist');
    return join(this.dataDir, 'subtitles', discKey, `${playlist}.json`);
  }

  /** Returns the saved record, or null when none was saved. A file that is not valid JSON or fails validation throws `RecordError`. */
  async read(discKey: string, playlist: string): Promise<SubtitleRecord | null> {
    let text: string;
    try {
      text = await readFile(this.path(discKey, playlist), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RecordError('$: the saved record is not valid JSON');
    }
    return parseRecord(json);
  }

  /** Validates and saves the record, replacing any earlier file atomically. The caller sets `savedAt`. */
  async write(record: SubtitleRecord): Promise<void> {
    const valid = parseRecord(record);
    const file = this.path(valid.disc.key, valid.playlist);
    await mkdir(dirname(file), { recursive: true });
    replaceAtomically(file, `${JSON.stringify(valid, null, 2)}\n`);
  }

  /**
   * Lists the record's fonts and track files that are no longer under the data directory, one entry per release (`id`
   * and its label as `release`, in the record's order; labels need not be unique, ids are) that has some. A missing
   * track file is listed under its track's release. A missing font is listed under every release whose cached
   * `release.json` lists it, or under all of the record's releases when none does. A record with no releases groups its
   * files under "your own files". Empty when nothing is missing.
   */
  async missingFiles(record: SubtitleRecord): Promise<MissingGroup[]> {
    const isMissing = async (file: string): Promise<boolean> => {
      try {
        await access(join(this.dataDir, file));
        return false;
      } catch {
        return true;
      }
    };
    const groups = new Map<string, Set<string>>();
    const add = (release: string, file: string): void => {
      const set = groups.get(release) ?? new Set<string>();
      set.add(file);
      groups.set(release, set);
    };
    const missingFonts = [];
    for (const font of new Set(record.fonts)) if (await isMissing(font)) missingFonts.push(font);
    if (missingFonts.length > 0) {
      const listed = new Map<string, Set<string>>();
      for (const r of record.releases) {
        const cached = await readCachedRelease(this.dataDir, r.id);
        listed.set(r.id, new Set(cached?.fonts.map((f) => f.path)));
      }
      for (const font of missingFonts) {
        const owners = record.releases.filter((r) => listed.get(r.id)?.has(font));
        for (const r of owners.length > 0 ? owners : record.releases) add(r.id, font);
        if (record.releases.length === 0) add('', font);
      }
    }
    const checked = new Map<string, boolean>();
    for (const e of record.episodes) {
      for (const t of e.tracks) {
        if (!checked.has(t.file)) checked.set(t.file, await isMissing(t.file));
        if (checked.get(t.file)) add(t.release, t.file);
      }
    }
    const out: MissingGroup[] = [];
    for (const r of record.releases) {
      const files = groups.get(r.id);
      if (files) out.push({ id: r.id, release: r.label, files: [...files] });
    }
    const own = groups.get('');
    if (own) out.push({ id: null, release: OWN_FILES_LABEL, files: [...own] });
    return out;
  }
}
