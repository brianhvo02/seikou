// SPDX-License-Identifier: LGPL-3.0-or-later
// A DVD playlist's reads: its cells' sectors of the domain's VOBs, demultiplexed and put on the playlist's time line.
// Original code.
import { DiscError, type ByteSource } from '@seikou/bdmv/byte-source';
import type { DemuxStats } from '@seikou/bdmv/demux/m2ts-reader';
import type { Mpls } from '@seikou/bdmv/mpls-parser';
import { dvdTitleCells, type Dvd, type DvdTitleCell, type DvdTitleCells } from '@seikou/dvd/model';
import { DvdParseError } from '@seikou/dvd/ifo/reader';
import { parseDsi, parsePci, type Dsi, type Pci } from '@seikou/dvd/ps/nav';
import { PsReader, PsShortReadError, type DvdLpcmHeader, type PsUnit } from '@seikou/dvd/ps/ps-reader';
import { vobFileOf, type VobFile } from '@seikou/dvd/ps/vob-files';
import type { Timeline } from '../nav/timeline';
import type { PipelineSinks, SessionPipeline } from './pipeline';
import { audioEntryFor } from './stream-selection';

/** What a `DvdPipeline` reads and how it maps it. */
export interface DvdPipelineConfig {
  /** The disc's parsed IFO files. */
  readonly dvd: Dvd;
  /** The playlist's synthetic id: a title's (`T01`), a menu PGC's (`Men-1`, `V01Men-1`) or the first-play PGC's (`FP`). */
  readonly playlistId: string;
  /** The title's synthetic playlist: a play item per cell, each with its stream table. */
  readonly playlist: Mpls;
  /** The playlist's play items on one continuous time line. */
  readonly timeline: Timeline;
  /** The disc's files. */
  readonly source: ByteSource;
  /** 1-based audio stream number in the play items' stream tables, or null for no audio. */
  readonly audioStream: number | null;
  /** False when nothing decodes the video: its units are not delivered. */
  readonly readVideo?: boolean;
  /** Sectors per read (default the reader's, 1 MiB). */
  readonly chunkSectors?: number;
}

const NO_STATS: DemuxStats = { corruptPackets: 0, continuityErrors: 0 };
const PTS_WRAP = 2 ** 33;
const SECTOR = 2048;

/**
 * 90 kHz ticks from `base` to `pts` across the 33-bit wrap: negative when `pts` lies up to half the range before it.
 * @internal
 */
export function ptsDelta(pts: number, base: number): number {
  const d = (((pts - base) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  return d >= PTS_WRAP / 2 ? d - PTS_WRAP : d;
}

const ticksToUs = (ticks: number): number => Math.round((ticks * 1000) / 90);

/** An audio unit being joined: a PES with a time stamp, and the PES without one that follow it. */
interface PendingAudio {
  readonly ptsUs: number;
  readonly inRange: boolean;
  readonly parts: Uint8Array[];
  readonly lpcm?: DvdLpcmHeader;
}

/**
 * Reads a DVD playlist's cells (a title's, or a menu PGC's in the menu VOBs) in order from a start time and feeds the
 * sinks the M2TS pipeline feeds: video PES payloads (joined PTS to PTS, for a decoder that finds the pictures itself),
 * the chosen audio stream's units with the stream table's coding type (PES without a time stamp joined to the one
 * before, so a unit's time is its first frame's), the chosen subpicture stream's units to `pg`, and each NAV pack's PCI
 * and DSI to `nav`. Each cell's times are put on the
 * playlist's time line from the start time of its first VOBU (`cell start + (PTS - first VOBU start PTM)`, across the
 * 33-bit wrap), so a cell whose time stamps restart (a new VOB) carries on where the last one ended; only the cell's own
 * sectors are read. A start inside a cell begins at the VOBU at or before it: the title set's time map narrows the
 * sectors, the VOBU address map lists the VOBUs there, and their NAV packs' start times pick one. Reading pauses while
 * the sinks are full, and a new start() or a stop() cancels the read in flight. Runs on the engine worker.
 */
export class DvdPipeline implements SessionPipeline {
  private generation = 0;
  private controller: AbortController | null = null;
  private audioStream: number | null;
  private pgPid: number | null = null;
  private reached: number | null = null;
  private done: number | null = null;
  private current: { readonly path: string; readonly recordingRate: number } | null = null;
  private readonly title: DvdTitleCells | null;
  private readonly files: VobFile[];
  private readonly reader: PsReader;
  /** Each play item's first VOBU start PTM, once found. */
  private readonly bases = new Map<number, number>();

  constructor(
    private readonly config: DvdPipelineConfig,
    private readonly sinks: PipelineSinks,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.audioStream = config.audioStream;
    this.title = dvdTitleCells(config.dvd, config.playlistId);
    this.files = [];
    for (const path of this.title ? vobPaths(this.title) : []) {
      if (!config.source.exists(path)) break;
      this.files.push({ path, size: config.source.size(path) });
    }
    const { source } = config;
    this.reader = new PsReader((path, offset, length, signal) => source.read(path, offset, length, signal), this.files, config.chunkSectors ? { chunkSectors: config.chunkSectors } : {});
  }

  /** The subpicture substream (0x20 + n) delivered to `pg`, from the next play item read (or start()); null for none. */
  setPgStream(pid: number | null): void {
    this.pgPid = pid;
  }

  /** Takes effect on the next start(). */
  setAudioStream(stream: number | null): void {
    this.audioStream = stream;
  }

  /** A DVD title has no IG stream; the setting is ignored. */
  setIgStream(_stream: number | null): void {}

  /** The VOB file being read and the cell's average rate in bytes per second; null between reads. */
  get reading(): { readonly path: string; readonly recordingRate: number } | null {
    return this.current;
  }

  /** The start time of the last VOBU whose NAV pack was delivered since the last start(): everything before it was delivered. */
  get readUs(): number | null {
    return this.reached;
  }

  /** After ended(): the end of the last cell read whole, or as far as known when a VOB ended early. */
  get doneUs(): number | null {
    return this.done;
  }

  /** The program stream reader counts no packet errors; always zero. */
  get stats(): DemuxStats {
    return NO_STATS;
  }

  /** Starts reading at `fromUs` (playlist time), cancelling any read under way; failures reach `sinks.failed`, the end `sinks.ended`. */
  start(fromUs: number): void {
    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.reached = null;
    this.done = null;
    this.run(gen, fromUs, controller.signal).catch((err: unknown) => {
      if (gen !== this.generation) return;
      this.current = null;
      this.sinks.failed(err);
    });
  }

  /** Stops reading and aborts the byte source's read in flight; a later `start` begins afresh. */
  stop(): void {
    this.generation++;
    this.current = null;
    this.controller?.abort(new DOMException('the read was stopped', 'AbortError'));
    this.controller = null;
  }

  private async run(gen: number, fromUs: number, signal: AbortSignal): Promise<void> {
    const { timeline, playlist } = this.config;
    const title = this.title;
    if (!title || this.files.length === 0) {
      const what = title && title.domain !== 'title' ? 'menu' : 'title';
      throw new DiscError('missing-file', `The VOB files of DVD ${what} ${this.config.playlistId} are missing.`, [title ? vobPaths(title)[0]! : 'VIDEO_TS/VTS_01_1.VOB']);
    }
    const readVideo = this.config.readVideo ?? true;
    const audioStream = this.audioStream;
    const startPos = timeline.locate(fromUs);
    for (let i = startPos.item.index; i < timeline.items.length; i++) {
      const item = timeline.items[i]!;
      const tc = title.cells[i];
      if (!tc || item.outTime <= item.inTime) continue;
      const itemStartUs = timeline.itemStartUs(i);
      const itemEndUs = itemStartUs + Math.round(((item.outTime - item.inTime) * 1000) / 45);
      const startUs = i === startPos.item.index ? fromUs : itemStartUs;
      this.sinks.itemStarted?.(i, startUs);
      if (gen !== this.generation) return;
      const pgPid = this.sinks.pg ? this.pgPid : null;
      const audioEntry = audioEntryFor(playlist.playItems[i]!, audioStream);
      const { cell } = tc;
      let base = await this.baseOf(i, cell.firstSector, signal);
      if (gen !== this.generation) return;
      let first = cell.firstSector;
      if (base !== null && startUs > itemStartUs) {
        first = await this.vobuAt(tc, startUs - itemStartUs, base, signal);
        if (gen !== this.generation) return;
      }
      const seconds = cell.playbackTimeUs / 1e6;
      const recordingRate = seconds > 0 ? ((cell.lastSector - cell.firstSector + 1) * SECTOR) / seconds : 0;
      this.current = { path: vobFileOf(this.files, first)?.path ?? this.files[0]!.path, recordingRate };

      const at = (pts: number): { us: number; inRange: boolean } => {
        base ??= pts; // a cell that starts with no NAV pack counts from its first time stamp
        const us = itemStartUs + ticksToUs(ptsDelta(pts, base));
        return { us, inRange: us >= itemStartUs && us < itemEndUs };
      };
      let pci: { sector: number; data: Uint8Array } | null = null;
      let audio: PendingAudio | null = null;
      const flushAudio = (): void => {
        if (!audio || !audioEntry) return;
        const parts = audio.parts;
        const data = parts.length === 1 ? parts[0]! : concat(parts);
        this.sinks.audio({ data, ptsUs: audio.ptsUs, inRange: audio.inRange, codingType: audioEntry.codingType, ...(audio.lpcm ? { dvdLpcm: audio.lpcm } : {}) });
        audio = null;
      };
      const isAudio = (u: PsUnit): boolean =>
        audioEntry !== null && (audioEntry.pid >= 0xc0 ? u.streamId === audioEntry.pid && u.substream === undefined : u.streamId === 0xbd && u.substream === audioEntry.pid);

      let short = false;
      try {
        for await (const u of this.reader.units(first, cell.lastSector, signal)) {
          if (gen !== this.generation) return;
          if (u.kind === 'nav') {
            if (u.substream === 0) pci = { sector: u.sector, data: u.data };
            else if (u.substream === 1 && pci?.sector === u.sector) {
              const nav = this.readNav(pci.data, u.data);
              pci = null;
              if (!nav) continue;
              const atUs = at(nav.pci.vobuStartPtm).us;
              this.current = { path: vobFileOf(this.files, u.sector)?.path ?? this.current.path, recordingRate };
              // the navigator needs the PCI (buttons, UOP masks) even when the pack's DSI doesn't parse
              this.sinks.nav?.(nav.pci, nav.dsi, atUs);
              const surely = Math.min(atUs, itemEndUs);
              if (this.reached === null || surely > this.reached) this.reached = surely;
            }
            continue;
          }
          const wanted =
            (u.kind === 'video' && readVideo) || (u.kind === 'audio' && isAudio(u)) || (u.kind === 'subpicture' && pgPid !== null && u.substream === pgPid);
          if (!wanted) continue;
          if (u.kind === 'audio' && u.pts === undefined) {
            // no frame starts in it (or none whose time it gives): it carries on the unit before
            audio?.parts.push(u.data);
            continue;
          }
          while (this.sinks.isFull()) {
            await this.wait(5);
            if (gen !== this.generation) return;
          }
          if (u.pts === undefined) continue; // a video unit cut by the start of the read
          const { us, inRange } = at(u.pts);
          if (u.kind === 'video') {
            this.sinks.video({ data: u.data, ptsUs: us, ...(u.dts !== undefined ? { dtsUs: at(u.dts).us } : {}), inRange });
          } else if (u.kind === 'audio') {
            flushAudio();
            audio = { ptsUs: us, inRange, parts: [u.data], ...(u.lpcm ? { lpcm: u.lpcm } : {}) };
          } else {
            this.sinks.pg?.({ data: u.data, ptsUs: us, inRange });
          }
        }
      } catch (err) {
        if (!(err instanceof PsShortReadError) || gen !== this.generation) throw err;
        short = true; // the VOB ends early: what it held was delivered
      }
      if (gen !== this.generation) return;
      flushAudio();
      if (short) {
        this.done = this.reached ?? this.done;
        break;
      }
      this.done = itemEndUs;
    }
    if (gen !== this.generation) return;
    this.current = null;
    this.sinks.ended();
  }

  /** A NAV pack's PCI and (when a sink takes it) DSI, or null when the PCI doesn't parse. */
  private readNav(pciBytes: Uint8Array, dsiBytes: Uint8Array): { pci: Pci; dsi: Dsi | null } | null {
    let pci: Pci;
    try {
      pci = parsePci(pciBytes);
    } catch {
      return null;
    }
    let dsi: Dsi | null = null;
    if (this.sinks.nav) {
      try {
        dsi = parseDsi(dsiBytes);
      } catch {
        dsi = null;
      }
    }
    return { pci, dsi };
  }

  /**
   * The VOBU start PTM of the NAV pack at `sector`, or null when the sector holds none: no pack there, a PCI that
   * doesn't parse, or a VOB that ends before it. A failed read (the source's error) is thrown, as any read's is.
   */
  private async vobuStartPtm(sector: number, signal: AbortSignal): Promise<number | null> {
    try {
      for await (const u of this.reader.units(sector, sector, signal)) {
        if (u.kind === 'nav' && u.substream === 0) return parsePci(u.data).vobuStartPtm;
      }
    } catch (err) {
      if (!(err instanceof PsShortReadError || err instanceof DvdParseError) || signal.aborted) throw err;
    }
    return null;
  }

  /** Play item `index`'s first VOBU start PTM from the NAV pack at the cell's first sector, kept once found. */
  private async baseOf(index: number, firstSector: number, signal: AbortSignal): Promise<number | null> {
    const known = this.bases.get(index);
    if (known !== undefined) return known;
    const base = await this.vobuStartPtm(firstSector, signal);
    // only a time found is kept: a cell whose first sector gave none is read again at the next start
    if (base !== null) this.bases.set(index, base);
    return base;
  }

  /**
   * The first sector of the cell's VOBU at or before `offsetUs` into the cell: the time map gives the sectors between
   * the entries around the time, the VOBU address map the VOBUs there, and a binary search over their NAV packs' start
   * times the one. The cell's first sector when nothing narrows it.
   */
  private async vobuAt(tc: DvdTitleCell, offsetUs: number, base: number, signal: AbortSignal): Promise<number> {
    const { cell } = tc;
    const title = this.title!;
    const { dvd } = this.config;
    const domain = title.vtsNumber === 0 ? dvd.vmg : dvd.titleSets[title.vtsNumber - 1];
    if (!domain) return cell.firstSector;
    const target = Math.round((offsetUs * 90) / 1000);
    let lo = cell.firstSector;
    let hi = cell.lastSector;
    // only a title's PGCs have time maps; a menu's VOBUs are searched by their address map alone
    const map = title.domain === 'title' ? dvd.titleSets[title.vtsNumber - 1]?.timeMaps[tc.pgcn - 1] : undefined;
    if (map && map.timeUnitSeconds > 0) {
      // entry k is the VOBU at (k + 1) time units into the PGC
      const k = Math.floor((tc.pgcStartUs + offsetUs) / 1e6 / map.timeUnitSeconds);
      const before = map.sectors[k - 1];
      const after = map.sectors[k];
      if (before !== undefined && before > lo && before <= hi) lo = before;
      if (after !== undefined && after >= lo && after < hi) hi = after;
    }
    const addresses = title.domain === 'title' && 'vobuAddresses' in domain ? domain.vobuAddresses : domain.menuVobuAddresses;
    const inRange = (from: number, to: number): number[] => {
      const out = Array.from(addresses.subarray(lowerBound(addresses, from), lowerBound(addresses, to + 1)));
      if (from === cell.firstSector && out[0] !== from) out.unshift(from);
      return out;
    };
    const search = async (candidates: readonly number[]): Promise<number | null> => {
      let a = 0;
      let b = candidates.length - 1;
      let found: number | null = null;
      while (a <= b) {
        const mid = (a + b) >> 1;
        const ptm = await this.vobuStartPtm(candidates[mid]!, signal);
        if (ptm === null) return null;
        if (ptsDelta(ptm, base) <= target) {
          found = candidates[mid]!;
          a = mid + 1;
        } else b = mid - 1;
      }
      return found;
    };
    const narrowed = await search(inRange(lo, hi));
    if (narrowed !== null) return narrowed;
    // the time map was off (or a NAV pack missing): search the whole cell
    if (lo > cell.firstSector) return (await search(inRange(cell.firstSector, lo))) ?? cell.firstSector;
    return cell.firstSector;
  }
}

/** The VOB files a playlist's cells lie in, in order: a title set's title VOBs, `VIDEO_TS.VOB`, or `VTS_nn_0.VOB`. */
function vobPaths(cells: DvdTitleCells): string[] {
  const vts = String(cells.vtsNumber).padStart(2, '0');
  if (cells.domain === 'vmgm' || cells.domain === 'fp') return ['VIDEO_TS/VIDEO_TS.VOB'];
  if (cells.domain === 'vtsm') return [`VIDEO_TS/VTS_${vts}_0.VOB`];
  return Array.from({ length: 9 }, (_, k) => `VIDEO_TS/VTS_${vts}_${k + 1}.VOB`);
}

/** The index of the first entry of the ascending `values` at or above `v`. */
function lowerBound(values: Uint32Array, v: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
