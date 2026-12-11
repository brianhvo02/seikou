import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { encodeId } from '@seikou/nas/encode-id';
import { ENCODE_PLAYLIST, parsePlaceKey } from '@seikou/nas/place-key';
import type { DiscPlaces, PlaceSettings, PlaybackPlace } from '@seikou/nas/nas-api';
import { isCode, lockFile, replaceAtomically } from '@seikou/titles/atomic-json';
import { PERSON_RE } from './bdj-store';

/** The most places one person keeps; saving past it removes the oldest finished places first, then the oldest. */
export const MAX_PLACES = 500;
/** The largest body a place is accepted in. */
export const PLACE_LIMIT_BYTES = 256 * 1024;

/** How far ahead of the server's clock a device's `updatedAt` is believed (a fast clock must not pin a place as newest). */
const MAX_AHEAD_MS = 5 * 60_000;
const PLAYLIST_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `id` is a playlist id as a place's route accepts it: 1 to 64 letters, digits, `_` and `-`. */
export const isPlaylistId = (id: string): boolean => PLAYLIST_RE.test(id);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

const optionalString = (v: unknown, max: number): boolean => v === undefined || (typeof v === 'string' && v.length >= 1 && v.length <= max);

const index = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A viewer's Anime Tosho pick in a place: its release, file and track, the track's name (at most 256 chars), and the part of the playlist it is for when it has one. */
const optionalFansub = (v: unknown): boolean => v === undefined
  || (isObject(v) && index(v.releaseId) && index(v.fileId) && index(v.track) && typeof v.trackName === 'string' && v.trackName.length <= 256
    && (v.part === undefined || (isObject(v.part) && index(v.part.fromMs) && index(v.part.toMs) && (v.part.toMs as number) > (v.part.fromMs as number))));

/** An encoded episode's NAS subtitle's source in a place: a disc key (1–64 chars) and a playlist id. */
const optionalSource = (v: unknown): boolean => v === undefined
  || (isObject(v) && optionalString(v.discKey, 64) && typeof v.discKey === 'string' && typeof v.playlistId === 'string' && isPlaylistId(v.playlistId));

/**
 * A text file of a place; a stored subtitle's also carries its id (1–64 chars) and language (a BCP 47 tag, 1–35), and a
 * viewer's Anime Tosho pick its language and `fansub`; either, on an encoded episode, its `source`.
 */
const isTextFile = (f: unknown): boolean => isObject(f) && typeof f.name === 'string' && f.name.length <= 512 && num(f.size) && (f.startUs === null || num(f.startUs)) && num(f.offsetMs)
  && optionalString(f.subtitleId, 64) && optionalString(f.language, 35) && optionalFansub(f.fansub) && optionalSource(f.source);

function isSettings(v: unknown): v is PlaceSettings {
  return isObject(v) && strOrNull(v.audioLanguage) && strOrNull(v.pgLanguage) && Array.isArray(v.textFiles) && v.textFiles.length <= 64 && v.textFiles.every(isTextFile) && num(v.psr1) && num(v.psr2) && num(v.psr3) && typeof v.textOn === 'boolean'
    && num(v.textScale) && strOrNull(v.shaderSet) && num(v.volume) && typeof v.muted === 'boolean';
}

/** A count or an index: an integer from 0 to `max`. */
const count = (v: unknown, max = Number.MAX_SAFE_INTEGER): boolean => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
/** A movie object and a command in it. */
const isProgramSpot = (v: unknown): boolean => isObject(v) && count(v.object) && count(v.pc);

/**
 * Whether `v` has the shape of a place's `ProgramPosition`: only the shape, since the NAS never reads it (the player
 * checks it against the disc before using it).
 */
const isProgramPosition = (v: unknown): boolean => isObject(v) && isProgramSpot(v.playing) && (v.suspended === null || isProgramSpot(v.suspended))
  && typeof v.rand === 'string' && /^\d{1,20}$/.test(v.rand)
  && (v.nvTimer === null || (isObject(v.nvTimer) && count(v.nvTimer.object) && count(v.nvTimer.remainingS, 300)))
  && (v.launched === undefined || typeof v.launched === 'boolean');

/** Whether `v` has the shape of a `PlaybackPlace`; the keys are checked by the caller against the path. */
export function isPlaybackPlace(v: unknown): v is PlaybackPlace {
  if (!isObject(v)) return false;
  if (typeof v.discKey !== 'string' || typeof v.discId !== 'string' || typeof v.playlistId !== 'string') return false;
  if (!num(v.timeUs) || !num(v.durationUs) || typeof v.finished !== 'boolean' || !num(v.updatedAt) || typeof v.deviceName !== 'string') return false;
  if (v.mode !== 'hdmv' && v.mode !== 'bdj' && v.mode !== 'dvd' && v.mode !== 'none') return false;
  if (v.title !== null && !num(v.title)) return false;
  if (!Array.isArray(v.psrs) || !v.psrs.every(num)) return false;
  if (v.gprs !== null && !(isObject(v.gprs) && Object.values(v.gprs).every(num))) return false;
  if (v.program !== undefined && v.program !== null && !isProgramPosition(v.program)) return false;
  return isSettings(v.settings);
}

/**
 * Whether a place fits the library its key names: any shape for a disc key; for an encode key, that encode's id as
 * `discId`, the playlist `mkv` and no program state (`mode: 'none'`, no PSRs, GPRs or title). False for a bad key.
 */
export function fitsKey(place: PlaybackPlace): boolean {
  const parsed = parsePlaceKey(place.discKey);
  if (parsed === null) return false;
  if (parsed.kind === 'disc') return true;
  return place.discId === encodeId(parsed.title, parsed.episode) && place.playlistId === ENCODE_PLAYLIST
    && place.mode === 'none' && place.psrs.length === 0 && place.gprs === null && place.title === null;
}

/** Which library a place belongs to, by its key. */
export type PlaceLibrary = 'disc' | 'encode';

/**
 * Each person's places, one file per place key under `users/<personId>/playback/<key>.json`: a disc's (`f.`/`d.`) or
 * an encoded episode's (`e.`). One cap counts both.
 */
export class PlaybackStore {
  private readonly maxPlaces: number;
  private readonly now: () => number;

  constructor(private readonly dataDir: string, opts: { maxPlaces?: number; now?: () => number } = {}) {
    this.maxPlaces = opts.maxPlaces ?? MAX_PLACES;
    this.now = opts.now ?? Date.now;
  }

  private dir(personId: string): string {
    if (!PERSON_RE.test(personId)) throw new Error('bad person id');
    return join(this.dataDir, 'users', personId, 'playback');
  }

  private file(personId: string, discKey: string): string {
    if (parsePlaceKey(discKey) === null) throw new Error('bad place key');
    return join(this.dir(personId), `${discKey}.json`);
  }

  private read(file: string): DiscPlaces | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isObject(parsed) || !isObject(parsed.places)) return null;
      return parsed as unknown as DiscPlaces;
    } catch (err) {
      if (isCode(err, 'ENOENT') || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  private write(file: string, value: DiscPlaces): void {
    if (Object.keys(value.places).length === 0) rmSync(file, { force: true });
    else replaceAtomically(file, JSON.stringify(value));
  }

  /** Runs `fn` on a disc's file under its lock, writing what it returns (null leaves the file alone). */
  private edit<T>(personId: string, discKey: string, fn: (cur: DiscPlaces | null) => { next: DiscPlaces | null; result: T }): T {
    const file = this.file(personId, discKey);
    mkdirSync(this.dir(personId), { recursive: true });
    const unlock = lockFile(file);
    try {
      const { next, result } = fn(this.read(file));
      if (next) this.write(file, next);
      return result;
    } finally {
      unlock();
    }
  }

  /** The person's places of one disc or encode, or null when they have none. */
  get(personId: string, discKey: string): DiscPlaces | null {
    return this.read(this.file(personId, discKey));
  }

  /**
   * Stores a place, its `updatedAt` held to at most five minutes ahead of the clock. Answers `'stale'` and stores nothing
   * when the person already has a newer place for the playlist. A stored place's settings become the disc's defaults.
   */
  put(personId: string, sent: PlaybackPlace): 'stored' | 'stale' {
    const place = { ...sent, updatedAt: Math.min(sent.updatedAt, this.now() + MAX_AHEAD_MS) };
    const result = this.edit(personId, place.discKey, (cur) => {
      if ((cur?.places[place.playlistId]?.updatedAt ?? -Infinity) > place.updatedAt) return { next: null, result: 'stale' as const };
      return { next: { defaults: place.settings, places: { ...cur?.places, [place.playlistId]: place } }, result: 'stored' as const };
    });
    if (result === 'stored') this.prune(personId);
    return result;
  }

  /** Removes one playlist's place, or every place of the disc when `playlistId` is omitted. */
  delete(personId: string, discKey: string, playlistId?: string): void {
    this.edit(personId, discKey, (cur) => {
      if (!cur) return { next: null, result: undefined };
      if (playlistId === undefined) return { next: { defaults: null, places: {} }, result: undefined };
      const { [playlistId]: _gone, ...rest } = cur.places;
      return { next: { defaults: cur.defaults, places: rest }, result: undefined };
    });
  }

  /** Every place of the person, or only those of one library. */
  all(personId: string, library?: PlaceLibrary): PlaybackPlace[] {
    let names: string[];
    try {
      names = readdirSync(this.dir(personId));
    } catch (err) {
      if (isCode(err, 'ENOENT')) return [];
      throw err;
    }
    const out: PlaybackPlace[] = [];
    for (const name of names) {
      const kind = name.endsWith('.json') ? parsePlaceKey(name.slice(0, -5))?.kind : undefined;
      if (kind === undefined || (library !== undefined && kind !== library)) continue;
      const disc = this.read(join(this.dir(personId), name));
      if (disc) out.push(...Object.values(disc.places));
    }
    return out;
  }

  /** Over the cap, the oldest finished places go first, then the oldest. */
  private prune(personId: string): void {
    const places = this.all(personId);
    const excess = places.length - this.maxPlaces;
    if (excess <= 0) return;
    places.sort((a, b) => Number(b.finished) - Number(a.finished) || a.updatedAt - b.updatedAt);
    for (const p of places.slice(0, excess)) this.delete(personId, p.discKey, p.playlistId);
  }
}
