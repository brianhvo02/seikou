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

/**
 * The key a disc's link carries: `f.<content fingerprint>` (a Blu-ray's streams, else a DVD's `dvdContentHash`, else an
 * HD DVD's `hddvdContentHash`), or `d.<disc id>` when it has nothing to hash.
 * @example ../examples/disc-key-of.ts
 */
export function discKeyOf(discId: string, files: readonly { path: string; size: number }[]): string {
  const hash = contentHash(streamsOf(files)) ?? dvdContentHash(files) ?? hddvdContentHash(files);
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
