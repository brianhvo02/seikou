// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Line-ups kept in the data directory per pair of episodes, so a retry or another profile of the same job doesn't
 * fingerprint both episodes again.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EpisodeSpec } from '../plan/episodes';
import { LINE_UP_VERSION, type FrameRange, type LineUpResult } from '@seikou/lineup';

/** One side of a pair: the disc, its playlist and the episode's chapters on it. */
export interface LineUpSide {
  discKey: string;
  playlistId: string;
  spec: EpisodeSpec;
}

/**
 * The cache key of a line-up of `second`'s episode against `first`'s with the first's `excused` ranges: the sha1, in
 * hex, of `LINE_UP_VERSION`, both sides in order and the excused ranges, so new thresholds or renamed opening and
 * ending chapters line the pair up again.
 */
export function lineUpKey(first: LineUpSide, second: LineUpSide, excused: readonly FrameRange[]): string {
  const side = (s: LineUpSide): unknown[] => [s.discKey, s.playlistId, s.spec.from, s.spec.to];
  const ranges = excused.map((r) => [r.fromFrame, r.toFrame]);
  return createHash('sha1').update(JSON.stringify([LINE_UP_VERSION, side(first), side(second), ranges])).digest('hex');
}

function isLineUp(v: unknown): v is LineUpResult {
  if (typeof v !== 'object' || v === null) return false;
  const l = v as Partial<LineUpResult>;
  return (
    Number.isInteger(l.offsetFrames) &&
    Array.isArray(l.windows) &&
    l.windows.every(
      (w: unknown) =>
        typeof w === 'object' &&
        w !== null &&
        Number.isInteger((w as LineUpResult['windows'][number]).fromFrame) &&
        Number.isInteger((w as LineUpResult['windows'][number]).toFrame) &&
        typeof (w as LineUpResult['windows'][number]).agrees === 'boolean' &&
        typeof (w as LineUpResult['windows'][number]).closeness === 'number',
    )
  );
}

/** Line-ups under `<data>/lineups/<key>.json`, keyed by `lineUpKey`. */
export class LineUpCache {
  private readonly dir: string;

  /** A cache in `dataDir`'s `lineups` folder, made on the first `put`. */
  constructor(dataDir: string) {
    this.dir = join(dataDir, 'lineups');
  }

  /** The line-up kept under `key`, or null when there is none or its file can't be read as one. */
  async get(key: string): Promise<LineUpResult | null> {
    let text: string;
    try {
      text = await readFile(this.file(key), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      const v: unknown = JSON.parse(text);
      return isLineUp(v) ? v : null;
    } catch {
      return null;
    }
  }

  /** Keeps `l` under `key`, replacing what was there; the file is written whole or not at all. */
  async put(key: string, l: LineUpResult): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.file(key)}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(l));
    await rename(tmp, this.file(key));
  }

  private file(key: string): string {
    if (!/^[0-9a-f]{40}$/.test(key)) throw new Error(`Not a line-up key: ${key}`);
    return join(this.dir, `${key}.json`);
  }
}
