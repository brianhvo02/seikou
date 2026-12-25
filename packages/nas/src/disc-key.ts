import { contentHash, md5Hex } from './content-hash';

const STREAM = /^BDMV\/STREAM\/([^/]+\.M2TS)$/;

/** What a disc key names: a content fingerprint (any copy of the disc) or one disc's id on one NAS. */
export type ParsedDiscKey = { kind: 'fingerprint'; fingerprint: string } | { kind: 'disc'; discId: string };

/**
 * The `BDMV/STREAM/*.M2TS` files among `files` (paths as the manifest gives them, upper-case), named by file name.
 * @internal
 */
export function streamsOf(files: readonly { path: string; size: number }[]): { name: string; size: number }[] {
  return files.flatMap((f) => {
    const m = STREAM.exec(f.path);
    return m ? [{ name: m[1]!, size: f.size }] : [];
  });
}

const DVD_FILE = /^VIDEO_TS\/([^/]+\.(?:VOB|IFO))$/;
/** Marks a DVD fingerprint's bytes, so one never equals a Blu-ray's ContentHash of the same sizes. */
const DVD_MARK = 'DVD-Video\0';

/** Marks an HD DVD fingerprint's bytes, so one never equals a DVD's or a Blu-ray's of the same sizes. */
const HDDVD_MARK = 'HD DVD-Video\0';
const HDDVD_FILE = /^HVDVD_TS\/([^/]+\.(?:EVO|MAP))$/;

/** The MD5, as uppercase hex, of `mark` and each file's name (ASCII, NUL-terminated) and size (int64 little-endian), in name order. */
function namedSizesHash(mark: string, files: { name: string; size: number }[]): string {
  files.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  const bytes: number[] = [...mark].map((c) => c.charCodeAt(0));
  for (const { name, size } of files) {
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError(`bad size ${size} for ${name}`);
    for (const c of name) bytes.push(c.charCodeAt(0) & 0x7f);
    bytes.push(0);
    const low = size % 2 ** 32;
    const high = Math.floor(size / 2 ** 32);
    for (let i = 0; i < 4; i++) bytes.push((low >>> (8 * i)) & 0xff);
    for (let i = 0; i < 4; i++) bytes.push((high >>> (8 * i)) & 0xff);
  }
  return md5Hex(Uint8Array.from(bytes));
}

/** The files among `files` whose upper-cased path `pattern` matches, by the name it captures. */
function matching(files: readonly { path: string; size: number }[], pattern: RegExp): { name: string; size: number }[] {
  return files.flatMap((f) => {
    const m = pattern.exec(f.path.toUpperCase());
    return m ? [{ name: m[1]!, size: f.size }] : [];
  });
}

/**
 * A DVD's content fingerprint: the MD5, as uppercase hex, of a marker and each `VIDEO_TS/*.VOB` and `*.IFO` file's
 * upper-cased name (ASCII, NUL-terminated) and size (int64 little-endian), in name order; the `.BUP` backups don't
 * count. Null when there are no such files. Throws a RangeError for a size that isn't a safe non-negative integer.
 * @internal
 */
export function dvdContentHash(files: readonly { path: string; size: number }[]): string | null {
  const dvd = matching(files, DVD_FILE);
  return dvd.length === 0 ? null : namedSizesHash(DVD_MARK, dvd);
}

/**
 * An HD DVD's content fingerprint, made as a DVD's is from its own marker and each `HVDVD_TS/*.EVO` and `*.MAP`
 * file's name and size. Null when there are no such files; throws a RangeError as `dvdContentHash` does.
 * @internal
 */
export function hddvdContentHash(files: readonly { path: string; size: number }[]): string | null {
  const hd = matching(files, HDDVD_FILE);
  return hd.length === 0 ? null : namedSizesHash(HDDVD_MARK, hd);
}

/** Marks a Video CD fingerprint's bytes. */
const VCD_MARK = 'Video CD\0';
const VCD_STREAM = /^(MPEGAV\/[^/]+\.DAT|MPEG2\/[^/]+\.MPG)$/;
const ROOT_BIN = /^[^/]+\.BIN$/;
const ROOT_CUE = /^[^/]+\.CUE$/;

/**
 * A Video CD's or Super Video CD's content fingerprint, made as a DVD's is from its own marker. For an image (a cue
 * sheet with `.bin` files at the root): the track files' sizes in rising order, each under its place in that order,
 * so a copy whose files were renamed, or whose cue sheet is written another way, has the same key. For a copied
 * disc folder: each `MPEGAV/*.DAT` and `MPEG2/*.MPG` file's path and size. Null when there is neither (`.bin`
 * files with no cue sheet are no disc image); throws a RangeError as `dvdContentHash` does.
 * @internal
 */
export function vcdContentHash(files: readonly { path: string; size: number }[]): string | null {
  const upper = files.map((f) => ({ path: f.path.toUpperCase(), size: f.size }));
  if (upper.some((f) => ROOT_CUE.test(f.path))) {
    const sizes = upper.filter((f) => ROOT_BIN.test(f.path)).map((f) => f.size).sort((a, b) => a - b);
    if (sizes.length > 0) return namedSizesHash(`${VCD_MARK}image\0`, sizes.map((size, i) => ({ name: String(i).padStart(4, '0'), size })));
  }
  const streams = upper.filter((f) => VCD_STREAM.test(f.path)).map((f) => ({ name: f.path, size: f.size }));
  return streams.length === 0 ? null : namedSizesHash(VCD_MARK, streams);
}

/** Marks a Super Audio CD fingerprint's bytes. */
const SACD_MARK = 'Super Audio CD\0';
const SACD_IMAGE = /^([^/]+\.ISO)$/;

/**
 * A Super Audio CD image's content fingerprint, made as a DVD's is from its own marker: the one `.iso` file at the
 * root, by its upper-cased name and size (the image is not read, so its name stands for what the files of a disc
 * would). Null unless there is exactly one such file; throws a RangeError as `dvdContentHash` does. A Blu-ray, DVD,
 * HD DVD or Video CD fingerprint comes first in `discKeyOf`, so a stray image beside one of those changes nothing.
 * @internal
 */
export function sacdContentHash(files: readonly { path: string; size: number }[]): string | null {
  const images = matching(files, SACD_IMAGE);
  return images.length === 1 ? namedSizesHash(SACD_MARK, images) : null;
}

/**
 * The key a disc's link carries: `f.<content fingerprint>` (a Blu-ray's streams, else a DVD's `dvdContentHash`, else an
 * HD DVD's `hddvdContentHash`, else a Video CD's `vcdContentHash`, else a Super Audio CD image's `sacdContentHash`), or `d.<disc id>` when it has nothing to hash.
 * @example ../examples/disc-key-of.ts
 */
export function discKeyOf(discId: string, files: readonly { path: string; size: number }[]): string {
  const hash = contentHash(streamsOf(files)) ?? dvdContentHash(files) ?? hddvdContentHash(files) ?? vcdContentHash(files) ?? sacdContentHash(files);
  return hash === null ? `d.${discId}` : `f.${hash}`;
}

/**
 * The parts of a disc key (`f.` and 32 upper-case hex digits, or `d.` and 16 lower-case hex digits); null for anything else.
 * @example ../examples/parse-disc-key.ts
 */
export function parseDiscKey(key: string): ParsedDiscKey | null {
  const f = /^f\.([0-9A-F]{32})$/.exec(key);
  if (f) return { kind: 'fingerprint', fingerprint: f[1]! };
  const d = /^d\.([0-9a-f]{16})$/.exec(key);
  if (d) return { kind: 'disc', discId: d[1]! };
  return null;
}
