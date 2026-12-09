// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A disc's release label (`JPBD`, `USBD`): the short name the owner gives a disc once, which names its tracks in a
 * remux and says which disc is which. One file per disc, `<data>/chapters/<disc key>/disc.json`, beside the disc's
 * episode info.
 */
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseDiscKey } from '@seikou/nas/disc-key';
import { replaceAtomically } from '@seikou/titles';
import { EpisodeInfoError } from './episode-info';

/** What a release label may be: 1 to 8 letters or digits. */
export const RELEASE_LABEL = /^[A-Za-z0-9]{1,8}$/;

/** Reads and saves the release labels under `<dataDir>/chapters/<discKey>/disc.json`. */
export class DiscLabelStore {
  constructor(private readonly dataDir: string) {}

  /** The label file of a disc; throws `bad-info` unless the key is a disc key, so no segment can leave `chapters/`. */
  private path(discKey: string): string {
    if (!parseDiscKey(discKey)) throw new EpisodeInfoError('bad-info', 'expected a disc key');
    return join(this.dataDir, 'chapters', discKey, 'disc.json');
  }

  /** The disc's label, or null when it has none; a file that is not valid rejects with `info-unreadable`. */
  async read(discKey: string): Promise<string | null> {
    let text: string;
    try {
      text = await readFile(this.path(discKey), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    const label = (() => {
      try {
        return (JSON.parse(text) as { label?: unknown }).label;
      } catch {
        return undefined;
      }
    })();
    if (typeof label !== 'string' || !RELEASE_LABEL.test(label)) throw new EpisodeInfoError('info-unreadable', 'The saved release label could not be read.');
    return label;
  }

  /** Saves `label` for the disc, or removes it when null; a label that fails `RELEASE_LABEL` throws `bad-info`. */
  async save(discKey: string, label: string | null): Promise<void> {
    const file = this.path(discKey);
    if (label === null) {
      await rm(file, { force: true });
      return;
    }
    if (!RELEASE_LABEL.test(label)) throw new EpisodeInfoError('bad-info', 'A release label is 1 to 8 letters or digits.');
    await mkdir(dirname(file), { recursive: true });
    replaceAtomically(file, `${JSON.stringify({ label })}\n`);
  }
}
