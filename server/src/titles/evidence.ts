import { readFile, stat } from 'node:fs/promises';
import { parseClpi, type Clpi } from '@seikou/bdmv/clpi-parser';
import { dynamicRangeOf } from '@seikou/bdmv/dynamic-range';
import { MarkType, parseMpls, type Mpls } from '@seikou/bdmv/mpls-parser';
import type { MainTitleCandidate } from '@seikou/engine/disc/main-title';
import { playableMainTitle } from '@seikou/engine/disc/playable-main-title';
import { openDvd } from '@seikou/dvd/open-dvd';
import { dvdPlaylists } from '@seikou/dvd/model';
import { contentHash } from '@seikou/nas/content-hash';
import { streamLanguage } from '@seikou/dvd/language';
import { hddvdTitleId } from '@seikou/hddvd/model';
import { clipIdOf } from '@seikou/hddvd/open-hddvd';
import { parsePlaylist, type HdDvdTitle } from '@seikou/hddvd/playlist';
import { dvdContentHash, hddvdContentHash, sacdContentHash, streamsOf, vcdContentHash } from '@seikou/nas/disc-key';
import { sacdPlaylists, type SacdDisc } from '@seikou/sacd/model';
import { vcdPlaylists } from '@seikou/vcd/model';
import type { VcdDisc } from '@seikou/vcd/open-vcd';
import type { DiscEntry } from '@seikou/nas/nas-api';
import type { UdfFile } from '@seikou/bdmv/udf';
import type { DiscEvidence } from '@seikou/titles/disc-evidence';
import { readIsoFiles } from '../iso';
import { listFiles, treeFormat } from '../manifest';
import type { ListDir } from '../manifest';

export type { DiscEvidence };

const STREAM = /^BDMV\/STREAM\/([^/]+\.M2TS)$/;
const PLAYLIST = /^BDMV\/PLAYLIST\/([^/]+)\.MPLS$/;
const BDMT = /^BDMV\/META\/DL\/BDMT_([A-Z]{3})\.XML$/;
/** A 3D Blu-ray's stereoscopic stream files: only a disc with a 3D picture has them. */
const STEREO = /^BDMV\/STREAM\/SSIF\/[^/]+\.SSIF$/;
const CLIPINF = /^BDMV\/CLIPINF\/([^/]+)\.CLPI$/;
/** The spare copies a Blu-ray keeps of its playlists and clip information, read where the file itself can't be. */
const PLAYLIST_BACKUP = /^BDMV\/BACKUP\/PLAYLIST\/([^/]+)\.MPLS$/;
const CLIPINF_BACKUP = /^BDMV\/BACKUP\/CLIPINF\/([^/]+)\.CLPI$/;
/** Larger metadata or playlist files than this are not read. */
const MAX_READ_BYTES = 1024 * 1024;
/** A DVD's IFO and BUP files: its navigation data, which says what its titles are. */
const DVD_IFO = /^VIDEO_TS\/[^/]+\.(?:IFO|BUP)$/;
/** An HD DVD's playlist file. */
const HDDVD_PLAYLIST_PATH = /^ADV_OBJ\/VPLST\d{3}\.XPL$/;
/** A DVD title's synthetic playlist id. */
const DVD_TITLE = /^T\d{2,}$/;
/** Larger IFO files than this are not read (a title set's IFO rarely passes a megabyte). */
const MAX_IFO_BYTES = 16 * 1024 * 1024;

/** Letter groups that look like a catalogue number's prefix but name a format, a language, a volume or a word of a title. */
const NOT_CATALOGUE = new Set([
  'AAC', 'AC', 'AVC', 'BD', 'BDMV', 'BDRIP', 'BOX', 'CD', 'CHN', 'CRY', 'DISC', 'DTS', 'DV', 'DVD', 'ENG', 'EP', 'FHD', 'FIN', 'FLAC', 'FRA',
  'GER', 'HD', 'HDR', 'HEVC', 'ISO', 'ITA', 'JPN', 'KOR', 'LIVE', 'LPCM', 'MKV', 'MOVIE', 'OST', 'OVA', 'PART', 'PCM', 'REMUX', 'SDR', 'SP',
  'SPA', 'TV', 'UHD', 'UK', 'US', 'USA', 'VOL', 'WEB', 'YEAR',
]);
/** Numbers that are a video resolution, not a catalogue number. */
const RESOLUTIONS = new Set(['480', '576', '720', '1080', '2160']);
const CATALOGUE = /(?<![A-Za-z0-9])([A-Z]{2,5})[- ](\d{3,5})(?![0-9A-Za-z])/g;

/** The catalogue numbers in `text`, normalized to `PREFIX-NUMBER` ('MNOP 1357' → 'MNOP-1357', 'XXCL-1234~5' → 'XXCL-1234'). */
export function catalogueNumbers(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.normalize('NFKC').matchAll(CATALOGUE)) {
    const [, prefix, number] = m as unknown as [string, string, string];
    // A resolution or a year (1900–2099) after a word is more likely than a catalogue number.
    if (NOT_CATALOGUE.has(prefix) || RESOLUTIONS.has(number) || /^(19|20)\d\d$/.test(number)) continue;
    found.add(`${prefix}-${number}`);
  }
  return [...found];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The text of the first `<di:name>` in a bdmt file, entities decoded and whitespace trimmed. */
function bdmtName(xml: string): string | null {
  const m = /<di:name(?:\s[^>]*)?>([\s\S]*?)<\/di:name>/.exec(xml);
  if (!m) return null;
  const name = m[1]!
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, e: string) => {
      if (!e.startsWith('#')) return ENTITIES[e] ?? whole;
      const cp = e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // A code point that doesn't exist is skipped.
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return name === '' ? null : name;
}

/**
 * A playlist's duration (sum of its play items) in seconds, to the millisecond, its entry marks and its clips; with
 * `parts`, also each play item's length and each entry mark's time on the playlist.
 */
function playlistOf(id: string, mpls: Mpls, parts = false): DiscEvidence['playlists'][number] {
  const lengths = mpls.playItems.map((item) => Math.max(0, item.outTime - item.inTime));
  const ticks = lengths.reduce((sum, n) => sum + n, 0);
  const entries = mpls.marks.filter((m) => m.type === MarkType.ENTRY);
  const seconds = (t: number): number => Math.round(t / 45) / 1000;
  const base: DiscEvidence['playlists'][number] = { id, durationS: seconds(ticks), chapters: entries.length, clips: mpls.playItems.map((item) => item.clipId) };
  if (!parts) return base;
  const starts: number[] = [];
  let at = 0;
  for (const n of lengths) {
    starts.push(at);
    at += n;
  }
  const marks = entries
    .filter((m) => mpls.playItems[m.playItemRef] !== undefined)
    .map((m) => seconds(starts[m.playItemRef]! + Math.min(lengths[m.playItemRef]!, Math.max(0, m.time - mpls.playItems[m.playItemRef]!.inTime))))
    .sort((a, b) => a - b);
  return { ...base, items: lengths.map(seconds), marks };
}

/** A playlist file's parse, or null when this parser can't read it (it is then left out). */
function parsedPlaylist(bytes: Uint8Array): Mpls | null {
  try {
    return parseMpls(bytes);
  } catch {
    return null;
  }
}

/**
 * The evidence of a disc whose files (upper-cased disc-relative paths with sizes) are `files`; `read` returns the
 * bytes of those asked for, leaving out any it couldn't read.
 */
async function evidenceOf<F extends { path: string; size: number }>(
  entry: DiscEntry,
  files: readonly F[],
  read: (files: F[]) => Promise<Map<string, Uint8Array>>,
): Promise<DiscEvidence> {
  const wanted = files.filter((f) => f.size <= MAX_READ_BYTES && (PLAYLIST.test(f.path) || BDMT.test(f.path)));
  const bytes = await read(wanted);
  const discTitles: { lang: string; name: string }[] = [];
  const playlists: DiscEvidence['playlists'][number][] = [];
  const parsed: MainTitleCandidate[] = [];
  const add = (id: string, mpls: Mpls): void => {
    playlists.push(playlistOf(id, mpls, true));
    parsed.push({ id, mpls });
  };
  for (const f of wanted) {
    const b = bytes.get(f.path);
    if (!b) continue;
    const bdmt = BDMT.exec(f.path);
    const pl = PLAYLIST.exec(f.path);
    if (bdmt) {
      const name = bdmtName(new TextDecoder().decode(b));
      if (name) discTitles.push({ lang: bdmt[1]!.toLowerCase(), name });
    } else if (pl) {
      const mpls = parsedPlaylist(b);
      if (mpls) add(pl[1]!, mpls);
    }
  }
  // a playlist that is missing, unreadable or damaged is read from the disc's BACKUP folder, as the player reads it
  const have = new Set(parsed.map((p) => p.id));
  const spares = files.filter((f) => f.size <= MAX_READ_BYTES && PLAYLIST_BACKUP.test(f.path) && !have.has(PLAYLIST_BACKUP.exec(f.path)![1]!));
  const spareBytes = spares.length > 0 ? await read(spares) : new Map<string, Uint8Array>();
  for (const f of spares) {
    const b = spareBytes.get(f.path);
    const mpls = b ? parsedPlaylist(b) : null;
    if (mpls) add(PLAYLIST_BACKUP.exec(f.path)![1]!, mpls);
  }
  discTitles.sort((a, b) => (a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : 0));
  playlists.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const { segments, catalogueNumbers: catalogue } = pathFacts(entry, discTitles.map((t) => t.name));
  const dynamicRange = await mainTitleDynamicRange(parsed, files, read);
  const languages = mainTitleLanguages(playlists, parsed, files);
  return { discId: entry.id, path: entry.path, fingerprint: contentHash(streamsOf(files)), discTitles, segments, catalogueNumbers: catalogue, playlists, dynamicRange, languages, languagesFrom: 'main-title', threeD: files.some((f) => STEREO.test(f.path)) };
}

/** The distinct language codes of `streams`, in stream order, with the unnamed ones left out. */
function codesOf(streams: readonly { readonly lang: string }[]): string[] {
  return [...new Set(streams.map((s) => s.lang.toLowerCase()).filter((l) => l !== ''))];
}

/**
 * The audio and subtitle language codes of the longest playlist's first play item (the shortest id when two tie), or
 * null when no playlist was read.
 */
function longestPlaylistLanguages(playlists: readonly DiscEvidence['playlists'][number][], parsed: readonly MainTitleCandidate[]): DiscEvidence['languages'] {
  let best: DiscEvidence['playlists'][number] | null = null;
  for (const p of playlists) if (best === null || p.durationS > best.durationS) best = p;
  const stn = parsed.find((c) => c.id === best?.id)?.mpls.playItems[0]?.stn;
  return stn ? { audio: codesOf(stn.audio), subtitles: codesOf(stn.pg) } : null;
}

/**
 * The audio and subtitle language codes of a Blu-ray's main title (the one the dynamic range is read from), from its
 * first play item: the longest playlist is often a reel of menu or bonus clips, which names few of the film's
 * languages. A disc with no playlist that could play answers for its longest one.
 */
function mainTitleLanguages(
  playlists: readonly DiscEvidence['playlists'][number][],
  parsed: readonly MainTitleCandidate[],
  files: readonly { readonly path: string }[],
): DiscEvidence['languages'] {
  const paths = new Set(files.map((f) => f.path));
  const main = playableMainTitle(parsed, (path) => paths.has(path) || paths.has(`BDMV/BACKUP/${path.slice('BDMV/'.length)}`));
  const stn = main?.mpls.playItems[0]?.stn;
  return stn ? { audio: codesOf(stn.audio), subtitles: codesOf(stn.pg) } : longestPlaylistLanguages(playlists, parsed);
}

/**
 * The HDR format of the main title among `playlists`, from the CLPI of each of its clips; a clip whose CLPI is missing,
 * too large or unreadable is skipped, so a disc that can't be read is SDR (null), never a failed scan.
 */
async function mainTitleDynamicRange<F extends { path: string; size: number }>(
  playlists: readonly MainTitleCandidate[],
  files: readonly F[],
  read: (files: F[]) => Promise<Map<string, Uint8Array>>,
): Promise<DiscEvidence['dynamicRange']> {
  const paths = new Set(files.map((f) => f.path));
  // a clip's information may be only in BACKUP, where the player reads it too
  const main = playableMainTitle(playlists, (path) => paths.has(path) || paths.has(`BDMV/BACKUP/${path.slice('BDMV/'.length)}`));
  if (!main) return null;
  const clips = new Set(main.mpls.playItems.map((item) => item.clipId));
  const wanted = files.filter((f) => f.size <= MAX_READ_BYTES && clips.has(CLIPINF.exec(f.path)?.[1] ?? ''));
  const bytes = await read(wanted);
  const parsed: Clpi[] = [];
  const have = new Set<string>();
  for (const [path, b] of bytes) {
    try {
      parsed.push(parseClpi(b));
      have.add(CLIPINF.exec(path)?.[1] ?? '');
    } catch {
      // Not a clip this parser reads: its backup is tried below.
    }
  }
  const spares = files.filter((f) => {
    const id = CLIPINF_BACKUP.exec(f.path)?.[1];
    return id !== undefined && f.size <= MAX_READ_BYTES && clips.has(id) && !have.has(id);
  });
  for (const b of (spares.length > 0 ? await read(spares) : new Map<string, Uint8Array>()).values()) {
    try {
      parsed.push(parseClpi(b));
    } catch {
      // Neither copy reads: skipped.
    }
  }
  return dynamicRangeOf(parsed);
}

/** The segments and catalogue numbers of a disc's path and names, as every disc's evidence carries them. */
function pathFacts(entry: DiscEntry, names: readonly string[]): Pick<DiscEvidence, 'segments' | 'catalogueNumbers'> {
  const segments = entry.path.split('/').slice(1);
  // a disc packed one level down is listed at its outer BDMV folder, which names nothing
  if (segments.length > 1 && segments.at(-1)!.toLowerCase() === 'bdmv') segments.pop();
  return { segments, catalogueNumbers: [...new Set([...segments, ...names].flatMap(catalogueNumbers))] };
}

/**
 * The evidence of the DVD `entry`, whose `VIDEO_TS` files (upper-cased disc-relative paths with sizes) are `files`:
 * its titles (`T01` on) with their lengths and chapters from the IFOs (a damaged IFO read from its backup), the
 * longest title's languages and the DVD fingerprint. A disc whose IFOs can't be read has no titles.
 */
async function dvdEvidenceOf<F extends { path: string; size: number }>(
  entry: DiscEntry,
  files: readonly F[],
  read: (files: F[]) => Promise<Map<string, Uint8Array>>,
): Promise<DiscEvidence> {
  const bytes = await read(files.filter((f) => f.size <= MAX_IFO_BYTES && DVD_IFO.test(f.path)));
  const playlists: DiscEvidence['playlists'][number][] = [];
  const parsed: MainTitleCandidate[] = [];
  try {
    const dvd = await openDvd(async (path) => {
      const b = bytes.get(path);
      if (!b) throw new Error(`${path} is missing`);
      return b;
    });
    for (const [id, mpls] of dvdPlaylists(dvd).playlists) {
      if (!DVD_TITLE.test(id)) continue; // menus are no evidence of what the disc holds
      playlists.push(playlistOf(id, mpls));
      parsed.push({ id, mpls });
    }
  } catch {
    // Unreadable navigation data: the disc is matched by its path alone.
  }
  playlists.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    discId: entry.id,
    path: entry.path,
    fingerprint: dvdContentHash(files),
    discTitles: [],
    ...pathFacts(entry, []),
    playlists,
    dynamicRange: null,
    languages: longestPlaylistLanguages(playlists, parsed),
    format: 'dvd',
  };
}

/** The ISO 639-2 codes of a title's tracks, in track order, without the ones the disc gives no language. */
const trackLanguages = (tracks: HdDvdTitle['audio']): string[] => tracks.map((t) => streamLanguage(t.language)).filter((code) => code !== '');

/**
 * The evidence of the HD DVD `entry`, whose `HVDVD_TS` and `ADV_OBJ` files (upper-cased disc-relative paths with
 * sizes) are `files`: its titles (`T01` on) with their lengths, chapters and clips from the playlist in use, the
 * longest title's track languages and the HD DVD fingerprint. A disc whose playlist can't be read has no titles.
 */
async function hddvdEvidenceOf<F extends { path: string; size: number }>(
  entry: DiscEntry,
  files: readonly F[],
  read: (files: F[]) => Promise<Map<string, Uint8Array>>,
): Promise<DiscEvidence> {
  const newest = files.filter((f) => HDDVD_PLAYLIST_PATH.test(f.path) && f.size <= MAX_READ_BYTES).sort((a, b) => (a.path < b.path ? 1 : -1))[0];
  const playlists: DiscEvidence['playlists'][number][] = [];
  let languages: DiscEvidence['languages'] = null;
  try {
    const bytes = newest && (await read([newest])).get(newest.path);
    if (bytes) {
      let longest: HdDvdTitle | null = null;
      for (const title of parsePlaylist(bytes).titles) {
        playlists.push({
          id: hddvdTitleId(title.number),
          durationS: Math.round(title.durationUs / 1000) / 1000,
          chapters: title.chapters.length,
          clips: title.clips.map((clip) => clipIdOf(clip.map)),
        });
        if (longest === null || title.durationUs > longest.durationUs) longest = title;
      }
      if (longest) languages = { audio: trackLanguages(longest.audio), subtitles: trackLanguages(longest.subtitles) };
    }
  } catch {
    // An unreadable playlist: the disc is matched by its path alone.
  }
  playlists.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    discId: entry.id,
    path: entry.path,
    fingerprint: hddvdContentHash(files),
    discTitles: [],
    ...pathFacts(entry, []),
    playlists,
    dynamicRange: null,
    languages,
    format: 'hddvd',
  };
}

/**
 * The evidence of the Video CD or Super Video CD `entry`, opened as `disc` from an image whose files (upper-cased
 * names with sizes, as its manifest lists them) are `files`: its tracks (`T02` on) with their lengths and entry
 * points, and the image's fingerprint. A Video CD names no language, so it has none; its last segment is its folder
 * (the cue sheet's name, without `.cue`, where the folder holds several images).
 */
export function vcdEvidenceOf(entry: DiscEntry, disc: Pick<VcdDisc, 'kind' | 'tracks'>, files: readonly { path: string; size: number }[]): DiscEvidence {
  const segments = entry.path.split('/').slice(1).map((segment, i, all) => (i === all.length - 1 ? segment.replace(/\.cue$/i, '') : segment));
  return {
    discId: entry.id,
    path: entry.path,
    fingerprint: vcdContentHash(files),
    discTitles: [],
    segments,
    catalogueNumbers: [...new Set(segments.flatMap(catalogueNumbers))],
    playlists: vcdPlaylists(disc).summaries.map((s) => ({ id: s.id, durationS: Math.round(s.durationUs / 1000) / 1000, chapters: s.chapterCount, clips: [...s.clipIds] })),
    dynamicRange: null,
    languages: { audio: [], subtitles: [] },
    format: disc.kind,
  };
}

/**
 * The evidence of the Super Audio CD image `entry`, opened as `disc`, whose manifest lists the image as `image` (its
 * upper-cased name and size): its album as playlists (`A01` on) with their lengths and tracks, the master table's
 * catalogue number with the path's, and the image's fingerprint. The disc's own text (album and track titles) stays out
 * of it, so it never reaches a lookup; an album names no language.
 */
export function sacdEvidenceOf(entry: DiscEntry, disc: Pick<SacdDisc, 'areas' | 'aligned' | 'master'>, image: { path: string; size: number }): DiscEvidence {
  const segments = entry.path.split('/').slice(1);
  return {
    discId: entry.id,
    path: entry.path,
    fingerprint: sacdContentHash([image]),
    discTitles: [],
    segments,
    catalogueNumbers: [...new Set([...segments, disc.master.catalogueNumber ?? ''].flatMap(catalogueNumbers))],
    playlists: sacdPlaylists({ areas: disc.areas, aligned: disc.aligned, albumTitle: null }).summaries.map((s) => ({
      id: s.id,
      durationS: Math.round(s.durationUs / 1000) / 1000,
      chapters: s.chapterCount,
      clips: [...s.clipIds],
    })),
    dynamicRange: null,
    languages: { audio: [], subtitles: [] },
    format: 'sacd',
  };
}

/** The reader of a disc's evidence, by its format. */
const evidenceReader = (entry: DiscEntry): typeof evidenceOf => (entry.format === 'hddvd' ? hddvdEvidenceOf : entry.format === 'dvd' ? dvdEvidenceOf : evidenceOf);

/**
 * The evidence of the folder disc `entry` at `dir`. Directories are read through `list` (the library passes its own
 * paced reader), and files are stated one at a time.
 */
export async function readFolderEvidence(entry: DiscEntry, dir: string, list?: ListDir): Promise<DiscEvidence> {
  const bluray = entry.format !== 'dvd' && entry.format !== 'hddvd';
  const files: { path: string; abs: string; size: number }[] = [];
  for (const f of await listFiles(dir, list, treeFormat(entry.format))) {
    if (bluray && ![STREAM, STEREO, PLAYLIST, BDMT, CLIPINF, PLAYLIST_BACKUP, CLIPINF_BACKUP].some((kind) => kind.test(f.path))) continue;
    try {
      files.push({ ...f, size: (await stat(f.abs)).size });
    } catch {
      // Vanished meanwhile.
    }
  }
  return evidenceReader(entry)(entry, files, async (wanted) => {
    const out = new Map<string, Uint8Array>();
    for (const f of wanted) {
      try {
        out.set(f.path, await readFile(f.abs));
      } catch {
        // Left out.
      }
    }
    return out;
  });
}

/** The evidence of the ISO disc `entry` at `abs`, whose UDF tree is `tree`. A file the image is too short for is left out. */
export async function readIsoEvidence(entry: DiscEntry, abs: string, tree: ReadonlyMap<string, UdfFile>): Promise<DiscEvidence> {
  if (entry.format === 'dvd') return dvdEvidenceOf(entry, [...tree.values()].filter((f) => f.path.startsWith('VIDEO_TS/')), (wanted) => readIsoFiles(abs, wanted, true));
  if (entry.format === 'hddvd') {
    return hddvdEvidenceOf(entry, [...tree.values()].filter((f) => f.path.startsWith('HVDVD_TS/') || f.path.startsWith('ADV_OBJ/')), (wanted) => readIsoFiles(abs, wanted, true));
  }
  return evidenceOf(entry, [...tree.values()], (wanted) => readIsoFiles(abs, wanted, true));
}
