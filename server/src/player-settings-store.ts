// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCode, replaceAtomically } from '@seikou/titles/atomic-json';
import { parseEditionTag } from '@seikou/titles/owner-store';
import { PERSON_RE } from './bdj-store';
import { isDiscPreferences, parseDiscPreferences, type PlayerSettings as WirePlayerSettings, type PlayerSettingsBody } from '@seikou/nas/nas-api';

export type { PlayerSettingsBody };

/** One person's player settings, the same on each of their devices (the wire type of `GET me/player-settings`). */
export type PlayerSettings = WirePlayerSettings;

/** What a person has before they change anything: the countdown off, no disc preferences saved and no edition picked. */
export const DEFAULT_PLAYER_SETTINGS: PlayerSettings = { nextEpisodeCountdown: false, discPreferences: null, editions: {} };

/** The most edition picks a person keeps; past it the oldest set goes. */
export const MAX_EDITION_PICKS = 200;

/** The largest body a `PUT` of the settings is accepted in. */
export const PLAYER_SETTINGS_LIMIT_BYTES = 4096;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * A title id as a pick names it: a source, a colon and the rest (`anilist:990`, `own:<uuid>`), up to 100 printable
 * ASCII characters. Never a bare number, which JavaScript would order ahead of the other keys, out of the order picks
 * were set in.
 */
const PICK_TITLE = /^[a-z][a-z-]*:[\x21-\x7e]{1,90}$/;
/** An edition key by the owner store's rule. */
const isEditionKey = (v: unknown): v is string => typeof v === 'string' && parseEditionTag({ key: v }) !== null;

/**
 * Whether `v` is a `PUT` body: any of `nextEpisodeCountdown`, valid and complete `discPreferences`, and `editions` (title
 * id to an edition key, or null to clear); no other field. A field left out keeps its stored value (an app from before
 * disc preferences sends the countdown alone).
 */
export function isPlayerSettingsBody(v: unknown): v is PlayerSettingsBody {
  if (!isObject(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 0 || keys.some((k) => k !== 'nextEpisodeCountdown' && k !== 'discPreferences' && k !== 'editions')) return false;
  if ('nextEpisodeCountdown' in v && typeof v.nextEpisodeCountdown !== 'boolean') return false;
  if ('editions' in v && !(isObject(v.editions) && Object.entries(v.editions).every(([t, k]) => PICK_TITLE.test(t) && (k === null || isEditionKey(k))))) return false;
  return !('discPreferences' in v) || isDiscPreferences(v.discPreferences);
}

/** The stored picks that are well formed, in the order they were set. */
function parsePicks(v: unknown): Record<string, string> {
  if (!isObject(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => PICK_TITLE.test(e[0]) && isEditionKey(e[1])));
}

/**
 * Each person's player settings in `users/<personId>/player-settings.json`, replaced atomically. A missing or broken
 * file reads as the defaults, a field that is missing or of the wrong type as its default (a disc preference as Auto,
 * an edition pick that is not a key as none), and a field this server doesn't know is ignored. Edition picks are kept
 * in the order they were set, the newest `MAX_EDITION_PICKS`.
 */
export class PlayerSettingsStore {
  constructor(private readonly dataDir: string) {}

  private file(personId: string): string {
    if (!PERSON_RE.test(personId)) throw new Error('bad person id');
    return join(this.dataDir, 'users', personId, 'player-settings.json');
  }

  /** The person's settings, the defaults for any not stored. */
  get(personId: string): PlayerSettings {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file(personId), 'utf8'));
    } catch (err) {
      if (isCode(err, 'ENOENT') || err instanceof SyntaxError) return DEFAULT_PLAYER_SETTINGS;
      throw err;
    }
    if (!isObject(parsed)) return DEFAULT_PLAYER_SETTINGS;
    return {
      nextEpisodeCountdown: typeof parsed.nextEpisodeCountdown === 'boolean' ? parsed.nextEpisodeCountdown : DEFAULT_PLAYER_SETTINGS.nextEpisodeCountdown,
      discPreferences: parseDiscPreferences(parsed.discPreferences),
      editions: parsePicks(parsed.editions),
    };
  }

  /** Stores the settings the body carries; one it leaves out keeps its stored value, and so does a title's pick. */
  put(personId: string, body: PlayerSettingsBody): void {
    const file = this.file(personId);
    const stored = this.get(personId);
    const nextEpisodeCountdown = body.nextEpisodeCountdown ?? stored.nextEpisodeCountdown;
    const discPreferences = body.discPreferences ?? stored.discPreferences;
    const editions = { ...stored.editions };
    for (const [titleId, key] of Object.entries(body.editions ?? {})) {
      // a pick set again moves to the newest end
      delete editions[titleId];
      if (key !== null) editions[titleId] = key;
    }
    const kept = Object.entries(editions).slice(-MAX_EDITION_PICKS);
    mkdirSync(join(this.dataDir, 'users', personId), { recursive: true });
    replaceAtomically(file, JSON.stringify({ nextEpisodeCountdown, ...(discPreferences ? { discPreferences } : {}), ...(kept.length > 0 ? { editions: Object.fromEntries(kept) } : {}) }));
  }
}
