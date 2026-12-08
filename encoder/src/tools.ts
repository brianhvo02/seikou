// SPDX-License-Identifier: LGPL-3.0-or-later
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import type { RemuxToolPaths, ToolPaths } from './pipeline/chain';

/** The Homebrew formulae that install each program. */
const BREW: Readonly<Record<string, string>> = {
  vspipe: 'vapoursynth vapoursynth-bestsource',
  SvtAv1EncApp: 'svt-av1',
  opusenc: 'opus-tools',
  flac: 'flac',
};

/** Thrown by `findTools` when one or more of the required programs cannot be found. */
export class ToolsError extends Error {
  /** Names of the missing programs (`vspipe`, `SvtAv1EncApp`, `opusenc`, `flac`). */
  constructor(public missing: string[]) {
    super(`Missing required tools: ${missing.join(', ')}\nbrew install ${missing.map((m) => BREW[m] ?? m).join(' ')}`);
    this.name = 'ToolsError';
  }
}

function findOnPath(name: string, override: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const candidates =
    override !== undefined && override !== ''
      ? [override]
      : (env.PATH ?? '')
          .split(path.delimiter)
          .filter((d) => d !== '')
          .map((d) => path.join(d, name));
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch {
      // not here, keep looking
    }
  }
  return null;
}

/** What `findTools` is looking for: the tools of an encode (the default) or of a remux. */
export interface FindToolsOptions {
  /** Look for a remux's tools (`vspipe` and `flac`) instead of an encode's. */
  remux?: boolean;
}

/**
 * Locates the programs an encode runs (`vspipe`, `SvtAv1EncApp`, `opusenc`) or, with `{ remux: true }`, those a
 * remux runs (`vspipe`, `flac`). Each is looked up on PATH, unless its override variable (`ENCODING_TOOLS_VSPIPE`,
 * `ENCODING_TOOLS_SVT`, `ENCODING_TOOLS_OPUSENC`, `ENCODING_TOOLS_FLAC`) names a path, which is then the only
 * candidate. Throws `ToolsError` listing every missing tool and the `brew install` line for them.
 */
export function findTools(env?: NodeJS.ProcessEnv, opts?: { remux?: false }): ToolPaths;
/** With `{ remux: true }`: locates `vspipe` and `flac`, as the overload above describes; `env` undefined means `process.env`. */
export function findTools(env: NodeJS.ProcessEnv | undefined, opts: { remux: true }): RemuxToolPaths;
/** Both overloads above: the encode's tools by default, the remux's with `{ remux: true }`. */
export function findTools(env: NodeJS.ProcessEnv | undefined = process.env, opts: FindToolsOptions = {}): ToolPaths | RemuxToolPaths {
  const vspipe = findOnPath('vspipe', env.ENCODING_TOOLS_VSPIPE, env);
  if (opts.remux === true) {
    const flac = findOnPath('flac', env.ENCODING_TOOLS_FLAC, env);
    const missing: string[] = [];
    if (vspipe === null) missing.push('vspipe');
    if (flac === null) missing.push('flac');
    if (vspipe === null || flac === null) throw new ToolsError(missing);
    return { vspipe, flac };
  }
  const svt = findOnPath('SvtAv1EncApp', env.ENCODING_TOOLS_SVT, env);
  const opusenc = findOnPath('opusenc', env.ENCODING_TOOLS_OPUSENC, env);
  const missing: string[] = [];
  if (vspipe === null) missing.push('vspipe');
  if (svt === null) missing.push('SvtAv1EncApp');
  if (opusenc === null) missing.push('opusenc');
  if (vspipe === null || svt === null || opusenc === null) throw new ToolsError(missing);
  return { vspipe, svt, opusenc };
}
