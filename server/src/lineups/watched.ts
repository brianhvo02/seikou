// SPDX-License-Identifier: LGPL-3.0-or-later
/** When each disc was last watched by anybody, from the places people's devices save. */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseDiscKey } from '@seikou/nas/disc-key';

/**
 * Each disc's latest saved place (the file's modification time, ms) over every person under `<dataDir>/users`. A
 * place kept by fingerprint counts for every copy of the disc `library` lists. Reads names and times only.
 */
export function watchedDiscs(dataDir: string, library: { evidence(): readonly { readonly discId: string; readonly fingerprint: string | null }[] }): Map<string, number> {
  const out = new Map<string, number>();
  const note = (discId: string, at: number): void => {
    if (at > (out.get(discId) ?? 0)) out.set(discId, at);
  };
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  let byFingerprint: Map<string, string[]> | null = null;
  for (const person of names(join(dataDir, 'users'))) {
    const folder = join(dataDir, 'users', person, 'playback');
    for (const name of names(folder)) {
      const key = name.endsWith('.json') ? parseDiscKey(name.slice(0, -5)) : null;
      if (!key) continue;
      let at: number;
      try {
        at = statSync(join(folder, name)).mtimeMs;
      } catch {
        continue;
      }
      if (key.kind === 'disc') note(key.discId, at);
      else {
        if (!byFingerprint) {
          byFingerprint = new Map();
          for (const ev of library.evidence()) if (ev.fingerprint) byFingerprint.set(ev.fingerprint, [...(byFingerprint.get(ev.fingerprint) ?? []), ev.discId]);
        }
        for (const discId of byFingerprint.get(key.fingerprint) ?? []) note(discId, at);
      }
    }
  }
  return out;
}
