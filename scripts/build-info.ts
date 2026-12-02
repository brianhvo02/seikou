// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { parseDescribe, type BuildChannel, type BuildInfo } from '@seikou/nas/build-info';

/** `git <args>` in `cwd`, trimmed, or null when git fails (no repository, no tag, no git). */
function git(cwd: string | undefined, args: readonly string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * This checkout's build: the version and commits since from the newest `v*` tag (`0.0.0` before the first, as in a
 * shallow checkout without tags), the short commit (`-dirty` with uncommitted changes, `unknown` outside a repository)
 * and the channel from `SEIKOU_CHANNEL` (`stable` or `beta`; anything else is `dev`). Read by the site's and the
 * server's builds and by the encoder at start.
 */
export function readBuildInfo(opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {}): BuildInfo {
  const env = opts.env ?? process.env;
  const channel: BuildChannel = env.SEIKOU_CHANNEL === 'stable' || env.SEIKOU_CHANNEL === 'beta' ? env.SEIKOU_CHANNEL : 'dev';
  const sha = git(opts.cwd, ['rev-parse', '--short=7', 'HEAD']);
  if (sha === null) return { version: '0.0.0', channel, commit: 'unknown', commitsSince: 0 };
  const describe = git(opts.cwd, ['describe', '--tags', '--long', '--match', 'v*', '--dirty', '--abbrev=7']);
  const dirty = describe === null && git(opts.cwd, ['status', '--porcelain']) ? '-dirty' : '';
  return { channel, ...parseDescribe(describe, sha + dirty) };
}
