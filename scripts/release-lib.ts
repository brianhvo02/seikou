// SPDX-License-Identifier: LGPL-3.0-or-later
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/*
 * The release command's pure parts (scripts/release.ts runs git and gh around them): versions, and CHANGELOG.md, whose
 * shape is a preamble, then `## Unreleased`, then one `## <x.y.z> — <date>` section per release, newest first, each
 * holding `### Added`, `### Changed`, `### Fixed`, `### Removed` or `### For self-hosters` groups of `- ` items.
 */

/** A release refused, with the reason the command prints. */
export class ReleaseError extends Error {}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** `a` against `b` (both `x.y.z`): negative, zero or positive. Anything else is a ReleaseError. */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (!pa || !pb) throw new ReleaseError(`not a version (x.y.z): ${pa ? b : a}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  return 0;
}

/** The newest of `tags` that are `v<x.y.z>`, without its `v`; null when there is none. */
export function newestVersion(tags: readonly string[]): string | null {
  let best: string | null = null;
  for (const tag of tags) {
    const v = tag.startsWith('v') ? tag.slice(1) : '';
    if (VERSION.test(v) && (best === null || compareVersions(v, best) > 0)) best = v;
  }
  return best;
}

interface Section {
  readonly heading: string;
  readonly body: string;
}

/** The changelog's preamble (verbatim) and its `## ` sections, each body trimmed. */
function parse(changelog: string): { preamble: string; sections: Section[] } {
  const lines = changelog.split('\n');
  const first = lines.findIndex((l) => l.startsWith('## '));
  if (first < 0) return { preamble: changelog, sections: [] };
  const sections: Section[] = [];
  let at = first;
  while (at < lines.length && lines[at]!.startsWith('## ')) {
    let end = at + 1;
    while (end < lines.length && !lines[end]!.startsWith('## ')) end++;
    sections.push({ heading: lines[at]!, body: lines.slice(at + 1, end).join('\n').trim() });
    at = end;
  }
  return { preamble: lines.slice(0, first).join('\n') + '\n', sections };
}

function render(preamble: string, sections: readonly Section[]): string {
  return preamble + sections.map((s) => (s.body ? `${s.heading}\n\n${s.body}\n` : `${s.heading}\n`)).join('\n');
}

const UNRELEASED = '## Unreleased';

function unreleasedIndex(sections: readonly Section[]): number {
  const i = sections.findIndex((s) => s.heading.trim() === UNRELEASED);
  if (i < 0) throw new ReleaseError('no Unreleased section');
  return i;
}

const versionOf = (heading: string): string | null => /^## (\d+\.\d+\.\d+)\b/.exec(heading)?.[1] ?? null;

/** The notes under `## Unreleased`, trimmed (empty when there are none). */
export function unreleasedNotes(changelog: string): string {
  const { sections } = parse(changelog);
  return sections[unreleasedIndex(sections)]!.body;
}

/** The changelog with Unreleased's notes moved under `## <version> — <date>`, below a new empty Unreleased. */
export function cutChangelog(changelog: string, version: string, date: string): string {
  const { preamble, sections } = parse(changelog);
  const u = unreleasedIndex(sections);
  if (sections.some((s) => versionOf(s.heading) === version)) throw new ReleaseError(`${version} is already in the changelog`);
  const notes = sections[u]!.body;
  if (!notes) throw new ReleaseError('Unreleased is empty');
  const out = [...sections];
  out.splice(u, 1, { heading: UNRELEASED, body: '' }, { heading: `## ${version} — ${date}`, body: notes });
  return render(preamble, out);
}

/** The notes of `version`'s section, without its heading (what a GitHub Release and the tag carry). */
export function sectionOf(changelog: string, version: string): string {
  const found = parse(changelog).sections.find((s) => versionOf(s.heading) === version);
  if (!found) throw new ReleaseError(`${version} is not in the changelog`);
  return found.body;
}

/** A body's `### ` groups, each its heading (null before the first) and its items (a `- ` line and the lines under it). */
function groups(body: string): { heading: string | null; items: string[] }[] {
  const out: { heading: string | null; items: string[] }[] = [];
  let current: { heading: string | null; items: string[] } = { heading: null, items: [] };
  for (const line of body.split('\n')) {
    if (line.startsWith('### ')) {
      if (current.heading !== null || current.items.length) out.push(current);
      current = { heading: line, items: [] };
    } else if (line.startsWith('- ') || current.items.length === 0) {
      if (line.trim()) current.items.push(line);
    } else if (line.trim()) {
      current.items[current.items.length - 1] += '\n' + line;
    }
  }
  if (current.heading !== null || current.items.length) out.push(current);
  return out;
}

/**
 * `main`'s changelog after a patch release made on a release branch: the patch's section (`## x.y.z — date` and its
 * notes) goes right below Unreleased, and the items it holds leave Unreleased, along with any group left empty.
 */
export function backMergeChangelog(mainChangelog: string, patchSection: string): string {
  const patch = parse(patchSection).sections[0];
  if (!patch) throw new ReleaseError('the patch section has no heading');
  const { preamble, sections } = parse(mainChangelog);
  const u = unreleasedIndex(sections);
  const released = new Set(groups(patch.body).flatMap((g) => g.items));
  const kept = groups(sections[u]!.body)
    .map((g) => ({ ...g, items: g.items.filter((item) => !released.has(item)) }))
    .filter((g) => g.items.length > 0)
    .map((g) => (g.heading === null ? g.items.join('\n') : `${g.heading}\n\n${g.items.join('\n')}`))
    .join('\n\n');
  const out = [...sections];
  out.splice(u, 1, { heading: UNRELEASED, body: kept }, patch);
  return render(preamble, out);
}

/** `json` (a package.json's text) with its `"version"` set to `version`, the rest of the text as it was. */
export function setVersion(json: string, version: string): string {
  const re = /^(\s*"version":\s*")[^"]*(")/m;
  if (!re.test(json)) throw new ReleaseError('package.json has no version field');
  return json.replace(re, `$1${version}$2`);
}

/** The package.json files that carry the version: the root's and each package's. */
export function versionFiles(root: string): string[] {
  const packages = join(root, 'packages');
  return [
    join(root, 'package.json'),
    ...readdirSync(packages)
      .map((name) => join(packages, name, 'package.json'))
      .filter((p) => existsSync(p))
      .sort(),
  ];
}

/**
 * Whether a tree can finish releasing `version` (`npm run release -- <version> --finish`): its changelog already has the
 * version's section and its `package.json` the version. True of the release commit and of any commit after it on the
 * same line (a fix for a failed CI run, other pushes that cancelled it), so any of them can be tagged once its CI passes.
 */
export function checkFinishable(changelog: string, packageVersion: string, version: string): void {
  sectionOf(changelog, version);
  if (packageVersion !== version) throw new ReleaseError(`package.json's version is ${packageVersion}, not ${version}`);
}

/**
 * The server image's Dockerfile with its package refresh date set to `date` (`YYYY-MM-DD`), so that the release's
 * image installs Debian's packages (ffmpeg, the media driver) fresh instead of taking them from CI's layer cache.
 */
export function refreshPackages(dockerfile: string, date: string): string {
  const line = /^ARG PACKAGES_REFRESHED=.*$/gm;
  if ((dockerfile.match(line) ?? []).length !== 1) throw new ReleaseError("the server's Dockerfile must have exactly one ARG PACKAGES_REFRESHED line");
  return dockerfile.replace(line, `ARG PACKAGES_REFRESHED=${date}`);
}
