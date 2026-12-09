// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The app's side of a remux's second disc: opening another disc by its key (a local folder or a NAS disc's mirror),
 * each episode's candidates as the queue dialog shows them, and the pairing a job keeps, settled when it is queued.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { remuxSecondCandidates, type RemuxSecondCandidates } from '../encode';
import type { SecondSource } from '../second/pairing';
import type { AppContext } from './http';
import { discOf, sessionsOf } from './sessions';

/** Whether `dir` holds a disc: a `BDMV/index.bdmv` file. */
async function holdsDisc(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, 'BDMV', 'index.bdmv'))).isFile();
  } catch {
    return false;
  }
}

/**
 * Opens a disc by its key as the disc routes do (`discDirOf`: a helper session's or the library's folder, else the NAS
 * disc's mirror), answering null when no folder holding the disc is found or the NAS can't be asked.
 */
export function secondFolderOf(app: AppContext): (discKey: string) => Promise<string | null> {
  return async (discKey) => {
    const dir = await sessionsOf(app)
      .discDirOf(discKey)
      .catch(() => null);
    return dir !== null && (await holdsDisc(dir)) ? dir : null;
  };
}

/**
 * Each wanted episode of a remux with its second-disc candidates (`remuxSecondCandidates`, the discs opened through
 * `secondFolderOf`); with `enabled` false (a profile without "Add a second release's tracks") every episode has none.
 */
export async function remuxSourcesOf(
  app: AppContext,
  o: { discDir: string; playlistId: string; episodeSpec: string; only?: readonly number[] | undefined; enabled: boolean },
): Promise<RemuxSecondCandidates[]> {
  const found = await remuxSecondCandidates({
    discDir: o.discDir,
    playlistId: o.playlistId,
    episodes: o.episodeSpec,
    dataDir: app.dataDir,
    noSubtitles: false,
    ...(o.only === undefined ? {} : { onlyEpisodes: o.only }),
    second: { folderOf: secondFolderOf(app) },
  });
  return o.enabled ? found : found.map((e) => ({ ...e, candidates: [] }));
}

/** One disc an episode's English tracks could come from, as the remux preview lists it. */
export interface SecondCandidate {
  readonly discKey: string;
  readonly playlistId: string;
  /** The disc's release label. */
  readonly label: string;
  /** The library's name for the disc; its key when it can't be opened now. */
  readonly discLabel: string;
  /** The episode's chapters on that disc, `a-b`. */
  readonly episodeSpec: string;
}

/** Where one episode's English tracks come from: its candidates, and the one the job takes unasked (null for none or a choice to make). */
export interface EpisodeSources {
  /** The episode's number in the list. */
  readonly episode: number;
  readonly candidates: readonly SecondCandidate[];
  /** The index in `candidates` of the one used without asking: 0 when there is exactly one, else null. */
  readonly chosen: number | null;
}

/** `found` as the remux preview's `sources`: each candidate with the library's name for its disc. */
export async function sourcesAnswer(app: AppContext, found: readonly RemuxSecondCandidates[]): Promise<EpisodeSources[]> {
  const folderOf = secondFolderOf(app);
  const names = new Map<string, string>();
  const nameOf = async (key: string): Promise<string> => {
    let name = names.get(key);
    if (name === undefined) {
      const dir = await folderOf(key);
      name = dir === null ? key : await discOf(app, dir).then((d) => d.label, () => key);
      names.set(key, name);
    }
    return name;
  };
  const out: EpisodeSources[] = [];
  for (const e of found) {
    const candidates: SecondCandidate[] = [];
    for (const c of e.candidates) candidates.push({ discKey: c.discKey, playlistId: c.playlistId, label: c.label, discLabel: await nameOf(c.discKey), episodeSpec: c.episodeSpec });
    out.push({ episode: e.index, candidates, chosen: candidates.length === 1 ? 0 : null });
  }
  return out;
}

/** A pairing the queue refuses: 400 `second-choice` (with `field: 'second'`) or 409 `second-mixed` (with `episodes`). */
export class PairingError extends Error {
  override name = 'PairingError';
  constructor(
    readonly status: 400 | 409,
    readonly code: 'second-choice' | 'second-mixed',
    message: string,
    readonly extra: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

/**
 * The pairing a remux job keeps, by episode number (as text), from each episode's candidates and the queue's `second`
 * choices (`{ "<episode>": { discKey, playlistId } | null }`): an episode with one candidate takes it unless the
 * choice says null or names it; one with several takes the candidate its choice names, or none for null; one with
 * none, and every extra, has none. Throws `PairingError` 400 `second-choice` when `second` is not an object of such
 * entries, when an episode with several candidates has no choice, or when a choice names a disc and playlist that is
 * not one of its candidates; and 409 `second-mixed`, naming the episodes without one, when some episodes that are not
 * extras have a second disc and others don't, since one release folder can't hold two names.
 */
export function settlePairing(found: readonly RemuxSecondCandidates[], second: unknown): Record<string, SecondSource> {
  const choiceError = (message: string): PairingError => new PairingError(400, 'second-choice', message, { field: 'second' });
  if (second !== undefined && (typeof second !== 'object' || second === null || Array.isArray(second))) {
    throw choiceError('second must give each episode a disc and playlist, or null.');
  }
  const choices = (second ?? {}) as Record<string, unknown>;
  const out: Record<string, SecondSource> = {};
  for (const e of found) {
    if (e.extra || e.candidates.length === 0) continue;
    const key = String(e.index);
    const choice = choices[key];
    if (choice === null) continue;
    if (choice === undefined) {
      if (e.candidates.length > 1) {
        throw choiceError(`Episode ${e.index}'s English tracks are on more than one disc (${e.candidates.map((c) => c.label).join(', ')}); choose one.`);
      }
      out[key] = e.candidates[0]!;
      continue;
    }
    const c = choice as { discKey?: unknown; playlistId?: unknown };
    const picked = typeof choice === 'object' ? e.candidates.find((x) => x.discKey === c.discKey && x.playlistId === c.playlistId) : undefined;
    if (picked === undefined) throw choiceError(`The disc chosen for episode ${e.index}'s English tracks doesn't hold it.`);
    out[key] = picked;
  }
  const episodes = found.filter((e) => !e.extra);
  const without = episodes.filter((e) => out[String(e.index)] === undefined).map((e) => e.index);
  if (without.length > 0 && without.length < episodes.length) {
    const list = without.length === 1 ? `Episode ${without[0]} has` : `Episodes ${without.slice(0, -1).join(', ')} and ${without[without.length - 1]} have`;
    throw new PairingError(409, 'second-mixed', `${list} no second disc, while the others of this job do; queue them in a job of their own, or turn off "Add a second release's tracks" in the profile.`, {
      episodes: without,
    });
  }
  return out;
}
