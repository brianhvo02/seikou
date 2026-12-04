import { parseClpi } from '@seikou/bdmv/clpi-parser';
import { dynamicRangeOf } from '@seikou/bdmv/dynamic-range';
import { parseMpls, type Mpls } from '@seikou/bdmv/mpls-parser';
import { CodingType, isVideoCoding } from '@seikou/bdmv/stream-types';
import type { DynamicRange } from '@seikou/nas';
import type { DiscEntry, DiscManifest, FolderEntry } from '@seikou/nas/nas-api';
import type { MainTitleCandidate } from '@seikou/engine/disc/main-title';
import { playableMainTitle } from '@seikou/engine/disc/playable-main-title';
import { clipInfoPath } from '@seikou/engine/disc/open-disc';
import { dvdPlaylists } from '@seikou/dvd/model';
import { hddvdPlaylists } from '@seikou/hddvd/model';
import { parsePlaylist } from '@seikou/hddvd/playlist';
import { parseVmg } from '@seikou/dvd/ifo/vmg';
import { parseVts, type Vts } from '@seikou/dvd/ifo/vts';
import { vcdPlaylists } from '@seikou/vcd/model';
import { VCD_TABLE_PATH, parseVcdTable } from '@seikou/vcd/table';

/**
 * The folder browser and the pre-flight's disc facts, pure: breadcrumbs and row order from a folder listing, and from
 * a disc's manifest (its inlined playlist and clip info files) the main playlist, its peak rate and whether it is
 * UHD, with the pre-flight's lines about them.
 */

/** One step of the folder breadcrumbs. */
export interface Crumb {
  readonly label: string;
  /** Root-relative folder path; '' is the top of the NAS. */
  readonly path: string;
}

/** 'media5/[250226] Starfall Wanderer' → NAS › media5 › [250226] Starfall Wanderer, each with the folder it opens. */
export function breadcrumbs(path: string): Crumb[] {
  const crumbs: Crumb[] = [{ label: 'NAS', path: '' }];
  const parts = path.split('/').filter((p) => p !== '');
  parts.forEach((part, i) => crumbs.push({ label: part, path: parts.slice(0, i + 1).join('/') }));
  return crumbs;
}

/** A row of a folder listing: a folder or a disc. */
export type LibraryRow = { readonly kind: 'folder'; readonly folder: FolderEntry } | { readonly kind: 'disc'; readonly disc: DiscEntry };

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name, 'ja');

/**
 * How many discs a library holds, from its top folder's listing: the discs below each folder plus those at the top.
 * Each disc counts once, however many titles list it.
 */
export function discTotal(listing: { readonly folders: readonly FolderEntry[]; readonly discs: readonly DiscEntry[] }): number {
  let n = listing.discs.length;
  for (const f of listing.folders) n += f.discs;
  return n;
}

/** A number of discs in words: `1 disc`, `1,234 discs`. */
export function discCountText(n: number): string {
  return n === 1 ? '1 disc' : `${n.toLocaleString('en-US')} discs`;
}

/** Folders first, then discs, each in Japanese collation order. */
export function sortRows(listing: { readonly folders: readonly FolderEntry[]; readonly discs: readonly DiscEntry[] }): LibraryRow[] {
  return [
    ...[...listing.folders].sort(byName).map((folder): LibraryRow => ({ kind: 'folder', folder })),
    ...[...listing.discs].sort(byName).map((disc): LibraryRow => ({ kind: 'disc', disc })),
  ];
}

/**
 * `ISO` for disc images, `DVD` for a DVD, `HD DVD` for one, `Video CD`, `Super VCD` and `SACD` for those; `UHD` and its HDR badge once the disc's manifest has shown an HEVC 2160p or
 * HDR main title (undefined: not known yet).
 */
export function discBadges(disc: Pick<DiscEntry, 'kind' | 'format'>, facts: Pick<DiscFacts, 'uhd' | 'dynamicRange'> | undefined): string[] {
  const badges: string[] = [];
  if (disc.kind === 'iso') badges.push('ISO');
  if (disc.format === 'dvd') badges.push('DVD');
  if (disc.format === 'hddvd') badges.push('HD DVD');
  if (disc.format === 'vcd') badges.push('Video CD');
  if (disc.format === 'svcd') badges.push('Super VCD');
  if (disc.format === 'sacd') badges.push('SACD');
  if (facts?.uhd) badges.push('UHD');
  const range = dynamicRangeBadge(facts?.dynamicRange);
  if (range) badges.push(range);
  return badges;
}

const RANGE_BADGES: Readonly<Record<DynamicRange, string>> = { dv: 'DV', hdr10plus: 'HDR10+', hdr10: 'HDR10' };

/** What a disc copy or a title says about its format, as the NAS sends it. */
export interface FormatFacts {
  readonly range?: DynamicRange | null | undefined;
  readonly threeD?: boolean | undefined;
  /** A copy's own format. */
  readonly format?: 'bdmv' | 'dvd' | 'hddvd' | 'vcd' | 'svcd' | 'sacd' | undefined;
  /** A title with a DVD among its discs. */
  readonly dvd?: boolean | undefined;
}

/** The short labels of a disc copy or a title, in the order shown: the format when no Blu-ray, `3D`, the HDR format. */
export function formatLabels(facts: FormatFacts): { id: string; text: string; title?: string }[] {
  const out: { id: string; text: string; title?: string }[] = [];
  if (facts.format === 'dvd' || facts.dvd === true) out.push({ id: 'dvd', text: 'DVD' });
  if (facts.format === 'hddvd') out.push({ id: 'hddvd', text: 'HD DVD' });
  if (facts.format === 'vcd') out.push({ id: 'vcd', text: 'VCD', title: 'Video CD' });
  if (facts.format === 'svcd') out.push({ id: 'vcd', text: 'SVCD', title: 'Super Video CD' });
  if (facts.format === 'sacd') out.push({ id: 'sacd', text: 'SACD', title: 'Super Audio CD' });
  if (facts.threeD === true) out.push({ id: 'threed', text: '3D' });
  const range = dynamicRangeBadge(facts.range);
  if (range) out.push({ id: 'dynamic-range', text: range });
  return out;
}

/** A disc's or title's HDR badge (`DV`, `HDR10+`, `HDR10`); null for SDR, and for a NAS that sends no dynamic range. */
export function dynamicRangeBadge(range: DynamicRange | null | undefined): string | null {
  return range ? RANGE_BADGES[range] : null;
}

/** Decimal units, one decimal place above bytes: '46.1 GB'. */
export function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/** What a disc's manifest says about its main title. */
export interface DiscFacts {
  /** The main title's peak rate (the highest TS_recording_rate of its clips) in megabits per second; null when unknown. */
  readonly peakMbps: number | null;
  /** The main title is HEVC 2160p. */
  readonly uhd: boolean;
  /** The main title's HDR format from its clips' CLPI, null for SDR or when unknown. */
  readonly dynamicRange: DynamicRange | null;
}

/** BD video_format code of 2160p. */
const VIDEO_FORMAT_2160P = 8;

function inlined(manifest: DiscManifest, path: string): Uint8Array | null {
  const base64 = manifest.inline[path];
  if (base64 === undefined) return null;
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * The main title's playlist, from the manifest's inlined playlists, by the engine's (libbluray's) choice of main title
 * among the playlists with video whose clips are all on the disc; null when there is none or it can't be read.
 */
export function mainPlaylist(manifest: DiscManifest): Mpls | null {
  return mainTitle(manifest)?.mpls ?? null;
}

/** The main title's playlist id (as `mainPlaylist` chooses it), e.g. '00001'. */
export function mainPlaylistId(manifest: DiscManifest): string | null {
  return mainTitle(manifest)?.id ?? null;
}

/** A DVD or HD DVD title's synthetic playlist id (`T01` on); a Video CD's tracks have the same form (`T02` on). */
const DVD_TITLE = /^T\d{2,}$/;
/** Each DVD or HD DVD manifest's titles, parsed once. */
const dvdTitlesOf = new WeakMap<DiscManifest, ReadonlyMap<string, Mpls> | null>();

/**
 * An HD DVD's titles (`T01` on) as playlists, from the playlist in use among those its manifest inlines (the
 * highest-numbered); empty when it isn't there or can't be read.
 */
function hddvdTitles(manifest: DiscManifest): Map<string, Mpls> {
  const path = Object.keys(manifest.inline).filter((p) => /^ADV_OBJ\/VPLST\d{3}\.XPL$/.test(p)).sort().at(-1);
  const bytes = path === undefined ? null : inlined(manifest, path);
  if (!bytes) return new Map();
  try {
    const { playlists } = hddvdPlaylists({ playlistPath: path!, playlist: parsePlaylist(bytes), clips: new Map(), warnings: [] });
    return new Map([...playlists].filter(([id]) => DVD_TITLE.test(id)));
  } catch {
    return new Map();
  }
}

/**
 * A Video CD's or Super Video CD's tracks (`T02` on) as playlists, from the track table its manifest inlines; empty
 * when the table can't be read.
 */
function vcdTitles(manifest: DiscManifest): Map<string, Mpls> {
  const bytes = inlined(manifest, VCD_TABLE_PATH);
  const table = bytes && parseVcdTable(bytes);
  return table ? new Map([...vcdPlaylists(table).playlists].filter(([id]) => DVD_TITLE.test(id))) : new Map();
}

/**
 * A DVD's titles (`T01` on) as playlists, from the IFOs its manifest inlines (each read from its `.BUP` when the
 * `.IFO` is missing or damaged), an HD DVD's, from its playlist (`hddvdTitles`), or a Video CD's tracks, from its
 * track table (`vcdTitles`); null for a Blu-ray's manifest, or
 * a DVD whose IFOs can't be read.
 */
function dvdTitles(manifest: DiscManifest): ReadonlyMap<string, Mpls> | null {
  if (dvdTitlesOf.has(manifest)) return dvdTitlesOf.get(manifest)!;
  let titles: Map<string, Mpls> | null = null;
  const has = (folder: string): boolean => manifest.files.some((f) => f.path.startsWith(folder));
  if (!has('BDMV/') && !has('VIDEO_TS/') && has('HVDVD_TS/')) {
    titles = hddvdTitles(manifest);
  } else if (!has('BDMV/') && !has('VIDEO_TS/') && manifest.files.some((f) => f.path === VCD_TABLE_PATH)) {
    titles = vcdTitles(manifest);
  } else if (!manifest.files.some((f) => f.path.startsWith('BDMV/')) && manifest.files.some((f) => f.path.startsWith('VIDEO_TS/'))) {
    const ifo = <T>(name: string, parse: (bytes: Uint8Array) => T): T => {
      for (const ext of ['IFO', 'BUP']) {
        const bytes = inlined(manifest, `VIDEO_TS/${name}.${ext}`);
        if (!bytes) continue;
        try {
          return parse(bytes);
        } catch {
          // the backup next
        }
      }
      throw new Error(`${name} can't be read`);
    };
    try {
      const vmg = ifo('VIDEO_TS', parseVmg);
      const titleSets: Vts[] = [];
      for (let n = 1; n <= vmg.titleSetCount; n++) titleSets.push(ifo(`VTS_${String(n).padStart(2, '0')}_0`, parseVts));
      titles = new Map([...dvdPlaylists({ vmg, titleSets }).playlists].filter(([id]) => DVD_TITLE.test(id)));
    } catch {
      titles = null;
    }
  }
  dvdTitlesOf.set(manifest, titles);
  return titles;
}

/** The ids of a disc's playlists: a Blu-ray's five-digit MPLS names in file order, or a DVD's titles in number order. */
export function manifestPlaylistIds(manifest: DiscManifest): string[] {
  const dvd = dvdTitles(manifest);
  if (dvd) return [...dvd.keys()].sort();
  return manifest.files.flatMap(({ path }) => {
    const m = /^BDMV\/PLAYLIST\/(\d{5})\.MPLS$/.exec(path);
    return m ? [m[1]!] : [];
  });
}

/** The playlist's length in 45 kHz ticks: its play items'. */
const ticksOf = (mpls: Mpls): number => mpls.playItems.reduce((sum, p) => sum + Math.max(0, p.outTime - p.inTime), 0);

function mainTitle(manifest: DiscManifest): MainTitleCandidate | null {
  const dvd = dvdTitles(manifest);
  if (dvd) {
    // a DVD's main title is its longest title (the lowest number of those as long)
    let best: MainTitleCandidate | null = null;
    for (const [id, mpls] of [...dvd].sort(([a], [b]) => a.localeCompare(b))) if (!best || ticksOf(mpls) > ticksOf(best.mpls)) best = { id, mpls };
    return best;
  }
  try {
    const files = new Set(manifest.files.map((f) => f.path));
    const playlists: MainTitleCandidate[] = [];
    for (const path of Object.keys(manifest.inline).sort()) {
      const m = /^BDMV\/PLAYLIST\/([^/]+)\.MPLS$/.exec(path);
      const bytes = m && inlined(manifest, path);
      if (!m || !bytes) continue;
      try {
        playlists.push({ id: m[1]!, mpls: parseMpls(bytes) });
      } catch {
        // not a playlist this parser reads
      }
    }
    return playableMainTitle(playlists, (p) => files.has(p));
  } catch {
    return null;
  }
}

/** Playlist `id` (an episode's), from the manifest's inlined playlists (a DVD's titles); null when it isn't there or can't be read. */
export function playlistOf(manifest: DiscManifest, id: string): Mpls | null {
  const dvd = dvdTitles(manifest);
  if (dvd) return dvd.get(id) ?? null;
  const bytes = inlined(manifest, `BDMV/PLAYLIST/${id}.MPLS`);
  if (!bytes) return null;
  try {
    return parseMpls(bytes);
  } catch {
    return null;
  }
}

/**
 * The main title's video coding when the app's own decoder plays it (and the NAS offers its Original only to a device
 * that says so): `mpeg2` for MPEG-1 and MPEG-2, `vc1` for VC-1; null for any other video, or when there is no main title.
 */
export function wasmVideoCoding(manifest: DiscManifest): 'mpeg2' | 'vc1' | null {
  const coding = mainPlaylist(manifest)?.playItems[0]?.stn.video[0]?.codingType;
  if (coding === CodingType.MPEG1_VIDEO || coding === CodingType.MPEG2_VIDEO) return 'mpeg2';
  return coding === CodingType.VC1 ? 'vc1' : null;
}

/** What the manifest's inlined playlists and clip info say about the main title (mainPlaylist). */
export function discFacts(manifest: DiscManifest): DiscFacts {
  const unknown: DiscFacts = { peakMbps: null, uhd: false, dynamicRange: null };
  try {
    const clipIds = [...new Set(mainPlaylist(manifest)?.playItems.map((p) => p.clipId) ?? [])];
    const clips = clipIds.flatMap((id) => {
      const bytes = inlined(manifest, clipInfoPath(id));
      return bytes ? [parseClpi(bytes)] : [];
    });
    const first = clips[0];
    if (!first) return unknown;
    const video = first.programs.flatMap((p) => p.streams).find((s) => isVideoCoding(s.codingType));
    // TS_recording_rate is in bytes per second; the title's peak is its fastest clip's.
    const peak = Math.max(...clips.map((c) => c.recordingRate));
    return {
      peakMbps: peak > 0 ? (peak * 8) / 1e6 : null,
      uhd: video?.codingType === CodingType.HEVC && video.format === VIDEO_FORMAT_2160P,
      dynamicRange: dynamicRangeOf(clips),
    };
  } catch {
    return unknown;
  }
}

/**
 * `This connection: N Mbps`, and a warning when what plays needs more: the disc's peak rate, or the selected level's
 * rate (named by `levelLabel`); nothing without a measurement.
 */
export function preflightLines(connectionMbps: number | null, peakMbps: number | null, levelLabel?: string): string[] {
  if (connectionMbps === null) return [];
  const lines = [`This connection: ${Math.round(connectionMbps)} Mbps`];
  if (peakMbps !== null && peakMbps > connectionMbps) lines.push(`${levelLabel ?? 'This disc'} needs about ${Math.round(peakMbps)} Mbps; expect pauses.`);
  return lines;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const FOLDER_KEY = 'bluray-web:nas-folder';

/** The folder the library was last showing, kept in `storage` (localStorage) when it works; '' (the top) otherwise. */
export function folderMemory(storage: StorageLike | undefined): { get(): string; set(path: string): void } {
  return {
    get: () => {
      try {
        return storage?.getItem(FOLDER_KEY) ?? '';
      } catch {
        return '';
      }
    },
    set: (path) => {
      try {
        storage?.setItem(FOLDER_KEY, path);
      } catch {
        // Remembering the folder is a convenience.
      }
    },
  };
}

/** Whether the engine reported the disc it was opening as failed (the controller resets both when an open starts). */
export function openFailed(snapshot: { readonly engineState: string; readonly error: unknown }): boolean {
  return snapshot.error !== null || snapshot.engineState === 'error';
}
