// SPDX-License-Identifier: LGPL-3.0-or-later
// A Video CD's track table: what an open learns from the image, as a small file a server can hand a client beside
// the cue sheet, so that listing a disc's tracks reads nothing of the image. Original code.
import type { VcdInfo } from './info';
import type { VcdAudio, VcdDisc, VcdTrackEntry, VcdTrackInfo, VcdVideo } from './open-vcd';

/**
 * The path a track table is given at among a disc's files. No Video CD has a file of this name.
 * @internal
 */
export const VCD_TABLE_PATH = 'VCD/TRACKS.JSON';

/**
 * What a track table holds: an open disc without its image.
 * @internal
 */
export type VcdTable = Pick<VcdDisc, 'kind' | 'version' | 'playbackControl' | 'info' | 'tracks' | 'warnings'>;

/**
 * The track table of an open disc, as the bytes of its file.
 * @internal
 */
export function vcdTable(disc: VcdTable): Uint8Array {
  const { kind, version, playbackControl, info, tracks, warnings } = disc;
  return new TextEncoder().encode(JSON.stringify({ kind, version, playbackControl, info, tracks, warnings }));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const kindOf = (v: unknown): 'vcd' | 'svcd' | null => (v === 'vcd' || v === 'svcd' ? v : null);

function infoOf(v: unknown): VcdInfo | null {
  if (!isRecord(v)) return null;
  const kind = kindOf(v.kind);
  if (!kind || typeof v.version !== 'string' || !whole(v.volume) || !whole(v.volumes)) return null;
  return { kind, version: v.version, volume: v.volume, volumes: v.volumes };
}

function videoOf(v: unknown): VcdVideo | null {
  if (!isRecord(v) || !whole(v.codingType) || !whole(v.width) || !whole(v.height) || typeof v.rate !== 'number' || !(v.rate > 0) || typeof v.interlaced !== 'boolean') return null;
  return { codingType: v.codingType, width: v.width, height: v.height, rate: v.rate, interlaced: v.interlaced };
}

function audioOf(v: unknown): VcdAudio | null {
  if (!isRecord(v) || !whole(v.streamId) || !whole(v.codingType) || !whole(v.channels) || !whole(v.sampleRate)) return null;
  return { streamId: v.streamId, codingType: v.codingType, channels: v.channels, sampleRate: v.sampleRate };
}

function entryOf(v: unknown): VcdTrackEntry | null {
  return isRecord(v) && whole(v.sector) && whole(v.timeUs) ? { sector: v.sector, timeUs: v.timeUs } : null;
}

/** `items` each through `one`; null when it is no list or any item is refused. */
function listOf<T>(items: unknown, one: (v: unknown) => T | null): T[] | null {
  if (!Array.isArray(items)) return null;
  const out: T[] = [];
  for (const item of items) {
    const got = one(item);
    if (got === null) return null;
    out.push(got);
  }
  return out;
}

function trackOf(v: unknown): VcdTrackInfo | null {
  if (!isRecord(v)) return null;
  const audio = listOf(v.audio, audioOf);
  const entries = listOf(v.entries, entryOf);
  const video = v.video === null ? null : videoOf(v.video);
  if (!audio || !entries || entries.length === 0 || (v.video !== null && !video)) return null;
  if (!whole(v.number) || typeof v.playable !== 'boolean' || typeof v.path !== 'string') return null;
  if (!whole(v.firstSector) || !whole(v.sectors) || !whole(v.durationUs) || typeof v.constantRate !== 'boolean' || !whole(v.firstScr)) return null;
  if (v.firstPts !== null && !whole(v.firstPts)) return null;
  const first = v.firstSector;
  const last = first + Math.max(0, v.sectors - 1);
  if (entries.some((e, i) => e.sector < first || e.sector > last || (i > 0 && e.sector <= entries[i - 1]!.sector))) return null;
  return {
    number: v.number,
    playable: v.playable,
    path: v.path,
    firstSector: v.firstSector,
    sectors: v.sectors,
    durationUs: v.durationUs,
    constantRate: v.constantRate,
    firstScr: v.firstScr,
    firstPts: v.firstPts,
    video,
    audio,
    entries,
  };
}

/**
 * Reads a track table; null for bytes that are none, down to each field's kind. Whether it is a given image's table
 * is the caller's to check (`openVcd` does).
 * @internal
 */
export function parseVcdTable(bytes: Uint8Array): VcdTable | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const kind = kindOf(value.kind);
  const tracks = listOf(value.tracks, trackOf);
  const info = value.info === null ? null : infoOf(value.info);
  if (!kind || !tracks || tracks.length === 0 || (value.info !== null && !info)) return null;
  if (typeof value.version !== 'string' || typeof value.playbackControl !== 'boolean') return null;
  if (!Array.isArray(value.warnings) || !value.warnings.every((w) => typeof w === 'string')) return null;
  return { kind, version: value.version, playbackControl: value.playbackControl, info, tracks, warnings: value.warnings as string[] };
}
