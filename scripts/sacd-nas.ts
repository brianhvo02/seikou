// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Reads a Super Audio CD image where it lies on the NAS, without copying it: image `n` of `/tmp/sacd-hits.json` (a
 * JSON array of `{ f, size }`) inside the NAS's server container, over ssh, at `nice -n 19`, read-only. Each call is
 * one round trip. Nothing here prints or returns a file's path or name.
 *
 * Settings, from the environment or from `.env.local` at this checkout's root (plain `KEY=value`
 * lines), as `server/deploy/deploy.sh` reads them. None has a default host:
 *   BLURAY_NAS_HOST          the NAS's ssh destination (required)
 *   BLURAY_NAS_SSH_OPTS      extra ssh options, split on spaces (for a LAN route: `-o HostName=<address> -o HostKeyAlias=<alias>`)
 *   BLURAY_SERVER_CONTAINER  the server's container (default `bluray-server`, the name `server/deploy/compose.yaml` gives it)
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The server container's name when `BLURAY_SERVER_CONTAINER` is not set: the one the published compose file uses. */
const DEFAULT_CONTAINER = 'bluray-server'

/** Reads `key` from `.env.local` text: the last plain `KEY=value` (or `export KEY=value`) line, quotes removed. */
export function envLocalValue(text: string, key: string): string | undefined {
  let value: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!m || m[1] !== key) continue
    let v = m[2]!.trim()
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1)
    value = v
  }
  return value
}

/** The `.env.local` a setting may come from: the one at this checkout's root, as `server/deploy/deploy.sh` reads it. */
const ENV_LOCAL = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), '.env.local')

/** A setting from the environment, else from `.env.local`, else undefined. */
function setting(key: string): string | undefined {
  const fromEnv = process.env[key]
  if (fromEnv) return fromEnv
  if (!existsSync(ENV_LOCAL)) return undefined
  return envLocalValue(readFileSync(ENV_LOCAL, 'utf8'), key) || undefined
}

/** How the NAS is reached: the ssh arguments (options and destination) and the server's container. */
export interface NasRoute {
  /** The ssh arguments that reach the NAS, destination last. */
  readonly ssh: readonly string[]
  /** The server's container name. */
  readonly container: string
}

/**
 * The route to the NAS from the given settings, or null without a host. A host or option starting with `-` other
 * than the options themselves is refused (null), so a setting cannot smuggle an ssh option in as the destination.
 */
export function nasRouteFrom(get: (key: string) => string | undefined): NasRoute | null {
  const host = get('BLURAY_NAS_HOST')
  if (!host || host.startsWith('-')) return null
  const opts = (get('BLURAY_NAS_SSH_OPTS') ?? '').split(' ').filter((x) => x.length > 0)
  const container = get('BLURAY_SERVER_CONTAINER') || DEFAULT_CONTAINER
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) return null
  return { ssh: ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', ...opts, host], container }
}

/** The route to the NAS from the environment and `.env.local`, or null when `BLURAY_NAS_HOST` is not set. */
export function nasRoute(): NasRoute | null {
  return nasRouteFrom((key) => setting(key))
}

/** A read the NAS did not answer: `NAS read timed out`, or `NAS not reachable` when ssh or the container failed. */
export class NasReadError extends Error {
  override readonly name = 'NasReadError'
}

/** How long one round trip may take by default before it fails, in milliseconds. */
const READ_TIMEOUT_MS = 30_000

/** One image on the NAS. */
export interface NasSacdImage {
  /** The image's size in bytes. */
  readonly size: number
  /** Reads several ranges, `[offset, length]`, in one round trip; a range past the end comes back short. */
  read(ranges: readonly (readonly [number, number])[]): Uint8Array[]
  /** Runs a Node script in the container with `fs` and `hit` (the image's `{ f, size }`) defined, and returns its output. */
  run(script: string): string
}

/**
 * Runs `script` with Node inside the NAS's container, at the lowest priority, and returns what it printed. A run
 * longer than `timeoutMs` is stopped and fails as `NAS read timed out`; any other failure as `NAS not reachable`
 * (neither says more: ssh's own words could name a file).
 */
function nasNode(route: NasRoute, script: string, timeoutMs: number): string {
  try {
    return execFileSync('ssh', [...route.ssh, `docker exec -i ${route.container} nice -n 19 node -`], {
      input: script,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    }).toString()
  } catch (err) {
    const e = err as { code?: string; signal?: string | null }
    throw new NasReadError(e.code === 'ETIMEDOUT' || e.signal === 'SIGKILL' ? 'NAS read timed out' : 'NAS not reachable')
  }
}

/**
 * Image `n` (from 0) of the NAS's list; each round trip fails with `NasReadError` after `timeoutMs` (30 s by default).
 * Throws `NasReadError` when no NAS host is set or the NAS cannot be reached, and an `Error` when the list has no
 * such image.
 */
export function nasSacdImage(n: number, timeoutMs = READ_TIMEOUT_MS): NasSacdImage {
  const route = nasRoute()
  if (!route) throw new NasReadError('NAS not reachable')
  const prelude = `const fs = require('fs'); const hit = JSON.parse(fs.readFileSync('/tmp/sacd-hits.json', 'utf8'))[${n}];`
  const run = (script: string): string => nasNode(route, `${prelude} ${script}`, timeoutMs)
  const size = Number(run(`process.stdout.write(String(hit.size));`))
  if (!Number.isFinite(size) || size <= 0) throw new Error(`no image ${n} on the NAS`)
  return {
    size,
    run,
    read: (ranges) => {
      const out = run(
        `const fd = fs.openSync(hit.f, 'r'); for (const [o, l] of ${JSON.stringify(ranges)}) {` +
          ` const b = Buffer.alloc(l); const got = fs.readSync(fd, b, 0, l, o); process.stdout.write(b.subarray(0, got).toString('base64') + '\\n'); }`,
      )
      return out
        .split('\n')
        .slice(0, ranges.length)
        .map((line) => new Uint8Array(Buffer.from(line, 'base64')))
    },
  }
}
