// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Which build of Seikou is running: the site, the NAS server and the encoder each carry one, read from git when they
 * are built (`scripts/build-info.ts`), and the server sends its own to paired devices. See
 * `docs/superpowers/specs/2026-12-02-versioning-and-beta-design.md`. Original code.
 */

/**
 * The channel a build was made for: `stable` from a release tag, `beta` from `main`, `dev` for anything built by hand.
 * @internal
 */
export type BuildChannel = 'stable' | 'beta' | 'dev';

/**
 * A build: the last release's version (`0.0.0` before the first), its channel, its commit (short hash, `-dirty` when
 * built from uncommitted changes) and how many commits it is past that release.
 * @internal
 */
export interface BuildInfo {
  readonly version: string;
  readonly channel: BuildChannel;
  readonly commit: string;
  readonly commitsSince: number;
}

/**
 * How a build is shown: `1.0.0` for stable, `1.0.0 beta · 12 since · 62b33ff` for beta, `1.0.0 dev · 62b33ff` for dev.
 * @internal
 */
export function formatBuild(b: BuildInfo): string {
  if (b.channel === 'stable') return b.version;
  if (b.channel === 'beta') return `${b.version} beta · ${b.commitsSince} since · ${b.commit}`;
  return `${b.version} dev · ${b.commit}`;
}

const DESCRIBE = /^v(\d+\.\d+\.\d+)-(\d+)-g([0-9a-f]+)(-dirty)?$/;

/**
 * The version, commit and commits since from `git describe --tags --long --match 'v*' --dirty` (`v1.0.0-12-g62b33ff`,
 * `-dirty` at the end for uncommitted changes); null or an unreadable answer (no tag yet) is `0.0.0` at `shortSha`.
 * @internal
 */
export function parseDescribe(describe: string | null, shortSha: string): { version: string; commit: string; commitsSince: number } {
  const m = describe === null ? null : DESCRIBE.exec(describe.trim());
  if (!m) return { version: '0.0.0', commit: shortSha, commitsSince: 0 };
  return { version: m[1]!, commit: m[3]! + (m[4] ?? ''), commitsSince: Number(m[2]) };
}

/**
 * Whether `x` is a `BuildInfo`, for one read off the wire.
 * @internal
 */
export function isBuildInfo(x: unknown): x is BuildInfo {
  if (typeof x !== 'object' || x === null) return false;
  const b = x as Record<string, unknown>;
  return (
    typeof b.version === 'string' &&
    (b.channel === 'stable' || b.channel === 'beta' || b.channel === 'dev') &&
    typeof b.commit === 'string' &&
    typeof b.commitsSince === 'number'
  );
}
