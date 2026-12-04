// SPDX-License-Identifier: LGPL-3.0-or-later
// Opening an HD DVD: the playlist in use, and for each clip it names the time map and the first start time of its
// EVO. Original code.
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { detectHdDvd } from './detect';
import { HdDvdParseError } from './error';
import { EVO_PACK, EvoReader } from './evo';
import { parsePlaylist, type HdDvdPlaylist } from './playlist';
import { parseTimeMap, type TimeMap } from './tmap';

/**
 * A disc with `HVDVD_TS` and no playlist: standard content (DVD-style navigation), which this package does not read.
 * @internal
 */
export class HdDvdStandardContentError extends Error {
  constructor() {
    super('This HD DVD is a standard content disc (no ADV_OBJ playlist).');
    this.name = 'HdDvdStandardContentError';
  }
}

/**
 * One clip that can be played: its files, its time map and where its time stamps start.
 * @internal
 */
export interface HdDvdClipInfo {
  /** The clip's id: the base name of its files, upper-case (`FEATURE_1`). */
  readonly id: string;
  /** The disc paths of its time map and its streams. */
  readonly map: string;
  readonly evo: string;
  readonly timeMap: TimeMap;
  /** The start time of the clip's first unit, in 90 kHz ticks: time in the clip is a time stamp minus this. */
  readonly startPts: number;
}

/**
 * An opened HD DVD.
 * @internal
 */
export interface HdDvd {
  /** The playlist read, as the disc spells it. */
  readonly playlistPath: string;
  readonly playlist: HdDvdPlaylist;
  /** The clips the playlist names that are on the disc and readable, by id. */
  readonly clips: ReadonlyMap<string, HdDvdClipInfo>;
  /** One line per clip left out, saying why. */
  readonly warnings: readonly string[];
}

/** The clip id of a time map path: `HVDVD_TS/FEATURE_1.MAP` gives `FEATURE_1`. @internal */
export function clipIdOf(map: string): string {
  return map.slice(map.lastIndexOf('/') + 1).replace(/\.MAP$/i, '');
}

/** The EVO beside a time map. @internal */
export function evoPathOf(map: string): string {
  return map.replace(/\.MAP$/i, '.EVO');
}

async function readWhole(source: ByteSource, path: string): Promise<Uint8Array> {
  return source.read(path, 0, source.size(path));
}

/**
 * Opens the HD DVD behind `source`: reads the highest-numbered playlist, then every clip's time map and first pack
 * together. A clip that is missing, whose time map does not parse, whose EVO is not the length the time map says,
 * or whose EVO does not start with a navigation pack (damaged or encrypted) is left out with a warning; the titles
 * that need it are for the caller to mark unplayable. Throws `HdDvdStandardContentError` for a disc with no
 * playlist, `HdDvdParseError` for a source that is not an HD DVD or a playlist that does not parse, and passes on a
 * failed read.
 * @internal
 */
export async function openHdDvd(source: ByteSource): Promise<HdDvd> {
  const kind = detectHdDvd((dir) => source.list(dir));
  if (!kind) throw new HdDvdParseError('not an HD DVD: no HVDVD_TS folder');
  if (kind.kind === 'standard') throw new HdDvdStandardContentError();
  const playlist = parsePlaylist(await readWhole(source, kind.playlist));

  const maps = new Set<string>();
  for (const title of [...playlist.titles, ...(playlist.firstPlay ? [playlist.firstPlay] : [])]) {
    for (const clip of title.clips) maps.add(clip.map);
  }
  const clips = new Map<string, HdDvdClipInfo>();
  const warnings: string[] = playlist.unreadTitles.map((number) => `Title ${number} of the playlist could not be read.`);
  const opened = await Promise.all(
    [...maps].sort().map(async (map): Promise<HdDvdClipInfo | string> => {
      const id = clipIdOf(map);
      const evo = evoPathOf(map);
      if (!source.exists(map) || !source.exists(evo)) return `Clip ${id} is not on the disc.`;
      let timeMap: TimeMap;
      try {
        timeMap = parseTimeMap(await readWhole(source, map));
      } catch (error) {
        if (error instanceof HdDvdParseError) return `Clip ${id} was skipped: ${error.message}.`;
        throw error;
      }
      if (timeMap.units.length === 0) return `Clip ${id} was skipped: its time map is empty.`;
      // a longer file is read only as far as the map goes
      if (source.size(evo) < timeMap.packs * EVO_PACK) return `Clip ${id} was skipped: its stream file is shorter than its time map gives (an incomplete copy).`;
      const first = await (source.peek ?? source.read).call(source, evo, 0, EVO_PACK);
      const nav = new EvoReader().push(first, 0).find((packet) => packet.kind === 'nav');
      if (!nav || nav.kind !== 'nav') return `Clip ${id} was skipped: its stream file does not start with a navigation pack (damaged or encrypted).`;
      return { id, map, evo, timeMap, startPts: nav.startPts };
    }),
  );
  for (const clip of opened) {
    if (typeof clip === 'string') warnings.push(clip);
    else clips.set(clip.id, clip);
  }
  return { playlistPath: kind.playlist, playlist, clips, warnings };
}
