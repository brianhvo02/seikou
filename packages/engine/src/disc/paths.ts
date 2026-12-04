import { DiscError } from '@seikou/bdmv/byte-source';

/** The folders where picked paths begin a disc's root ('' at the selection's top) for one marker folder. */
function rootsOf(entries: ReadonlyArray<readonly [string, unknown]>, marker: string): Set<string> {
  const roots = new Set<string>();
  for (const [path] of entries) {
    const segments = path.split('/').filter(Boolean);
    const markerAt = segments.findIndex((s) => s.toUpperCase() === marker);
    if (markerAt >= 0) roots.add(segments.slice(0, markerAt).join('/'));
  }
  return roots;
}

/**
 * Maps picked files (relative paths as reported by the picker) to disc-relative upper-case paths,
 * rooted at the folder that contains BDMV (a Blu-ray), VIDEO_TS (a DVD) or HVDVD_TS (an HD DVD). Accepts the disc root,
 * one of those folders itself, or a parent folder containing exactly one disc; a selection with none throws `not-bdmv`.
 * BDMV folders decide alone when there are any, so a Blu-ray opens as before with a DVD (an extras disc) beside it;
 * VIDEO_TS folders count only when the selection has no BDMV, and HVDVD_TS folders only when it has neither. `T` is
 * what each path carries: a Blob for picked files, a manifest entry for a disc served over HTTP.
 */
export function normalizeDiscPaths<T = Blob>(entries: ReadonlyArray<readonly [string, T]>): Map<string, T> {
  const bdmvRoots = rootsOf(entries, 'BDMV');
  const dvdRoots = bdmvRoots.size > 0 ? bdmvRoots : rootsOf(entries, 'VIDEO_TS');
  const roots = dvdRoots.size > 0 ? dvdRoots : rootsOf(entries, 'HVDVD_TS');
  if (roots.size === 0) {
    throw new DiscError('not-bdmv', 'No BDMV folder (a Blu-ray), VIDEO_TS folder (a DVD) or HVDVD_TS folder (an HD DVD) was found in the selected folder.');
  }
  if (roots.size > 1) {
    throw new DiscError('multiple-discs', 'The selected folder contains more than one disc. Pick a single disc folder.', [...roots].sort());
  }
  const [root] = [...roots];
  const prefix = root === '' ? '' : `${root}/`;
  const files = new Map<string, T>();
  const originals = new Map<string, string>();
  const collisions = new Set<string>();
  for (const [path, blob] of entries) {
    const relative = path.split('/').filter(Boolean).join('/');
    if (prefix !== '' && !relative.startsWith(prefix)) continue;
    const key = relative.slice(prefix.length).toUpperCase();
    const seen = originals.get(key);
    if (seen !== undefined && seen !== relative) collisions.add(seen).add(relative);
    originals.set(key, relative);
    files.set(key, blob);
  }
  // Disc names are case-insensitive, so two picked files differing only in case would silently shadow each other.
  if (collisions.size > 0) {
    throw new DiscError('case-collision', 'The disc folder has files whose names differ only in upper/lower case. Keep one of each and reopen it.', [...collisions].sort());
  }
  return files;
}
