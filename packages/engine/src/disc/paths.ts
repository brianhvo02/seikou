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

/** The folders that hold a cue sheet, one entry per cue sheet (a folder with two is there twice). */
function cueFolders(entries: ReadonlyArray<readonly [string, unknown]>): string[] {
  const folders: string[] = [];
  for (const [path] of entries) {
    const segments = path.split('/').filter(Boolean);
    if (/\.cue$/i.test(segments[segments.length - 1] ?? '')) folders.push(segments.slice(0, -1).join('/'));
  }
  return folders;
}

/** The folders that hold a disc image (`.iso`), one entry per image (a folder with two is there twice). */
function imageFolders(entries: ReadonlyArray<readonly [string, unknown]>): string[] {
  const folders: string[] = [];
  for (const [path] of entries) {
    const segments = path.split('/').filter(Boolean);
    if (/\.iso$/i.test(segments[segments.length - 1] ?? '')) folders.push(segments.slice(0, -1).join('/'));
  }
  return folders;
}

/**
 * What a picked folder holding two or more disc images, and no disc folder, is told.
 * @internal
 */
export const MULTIPLE_IMAGES = 'The selected folder holds more than one disc image. Pick one image with Open disc image.';

/**
 * Maps picked files (relative paths as reported by the picker) to disc-relative upper-case paths,
 * rooted at the folder that contains BDMV (a Blu-ray), VIDEO_TS (a DVD) or HVDVD_TS (an HD DVD). Accepts the disc root,
 * one of those folders itself, or a parent folder containing exactly one disc; a selection with none throws `not-bdmv`.
 * BDMV folders decide alone when there are any, so a Blu-ray opens as before with a DVD (an extras disc) beside it;
 * VIDEO_TS folders count only when the selection has no BDMV, and HVDVD_TS folders only when it has neither. With
 * none of the three, a cue sheet is a disc (a Video CD image; every cue sheet is one disc, so two are
 * `multiple-discs`), rooted at its folder; with no cue sheet either, an MPEGAV or MPEG2 folder (a copied Video CD); with
 * none of those, a disc image (`.iso`, which `openDisc` reads as a Super Audio CD; two are `multiple-discs`, with
 * `MULTIPLE_IMAGES`). `T` is
 * what each path carries: a Blob for picked files, a manifest entry for a disc served over HTTP.
 */
export function normalizeDiscPaths<T = Blob>(entries: ReadonlyArray<readonly [string, T]>): Map<string, T> {
  const bdmvRoots = rootsOf(entries, 'BDMV');
  const dvdRoots = bdmvRoots.size > 0 ? bdmvRoots : rootsOf(entries, 'VIDEO_TS');
  let roots = dvdRoots.size > 0 ? dvdRoots : rootsOf(entries, 'HVDVD_TS');
  let discs = roots.size;
  if (roots.size === 0) {
    const cues = cueFolders(entries);
    roots = new Set(cues);
    discs = cues.length;
  }
  if (roots.size === 0) {
    const copied = new Set([...rootsOf(entries, 'MPEGAV'), ...rootsOf(entries, 'MPEG2')]);
    roots = copied;
    discs = copied.size;
  }
  let byImages = false;
  if (roots.size === 0) {
    const images = imageFolders(entries);
    roots = new Set(images);
    discs = images.length;
    byImages = true;
  }
  if (roots.size === 0) {
    if (entries.some(([path]) => /\.bin$/i.test(path))) {
      throw new DiscError('not-bdmv', 'A disc image in .bin form needs its cue sheet (.cue): pick both files, or the folder that holds them.');
    }
    throw new DiscError('not-bdmv', 'No Blu-ray (BDMV), DVD (VIDEO_TS), HD DVD (HVDVD_TS), Video CD (a cue sheet, or an MPEGAV folder) or Super Audio CD (an .iso image) was found in the selected folder.');
  }
  if (discs > 1) {
    // images are opened one at a time, through the image button, not as discs of a folder
    if (byImages) throw new DiscError('multiple-discs', MULTIPLE_IMAGES, [...roots].sort());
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
