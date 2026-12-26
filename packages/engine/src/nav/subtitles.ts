/*
 * Ported from libbluray src/libbluray/bluray.c (_find_pg_stream, _init_pg_stream, _select_pg_textst_stream,
 * _preload_textst_subpath's stream lookup,
 * the PSR2 branch of _process_psr_change_event and the PG part of _update_clip_psrs); PG on a sub-path and DVD
 * subpicture streams are additions
 * Copyright (C) 2009-2010  Obliter0n
 * Copyright (C) 2009-2010  John Stebbins
 * Copyright (C) 2010-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { PlayItem, StreamEntry } from '@seikou/bdmv/mpls-parser';
import { OverlayPlane, PgRenderer, PgSegmentDecoder, type OverlayOp, type PgDisplaySet } from '@seikou/pg';
import { CodingType } from '@seikou/bdmv/stream-types';
import { PSR, type PsrEvent, type RegisterFile } from '../hdmv/registers';
import type { UoOp } from '../hdmv/uo-mask';
import { selectAudioStream, selectSubtitleStream, type StreamRules } from './stream-procedures';
import { langToUint32, updateStreamPsrByLang } from './stream-psrs';
import { TextStControl, type TextStHost, type TextStSelection, type TextStTelemetry } from './textst-control';
import { pts90ToUs } from '../util/time';
import { SubPathPgIndex, SubPathTooLargeError } from './subpath-pg';
import { PgBacklog } from './pg-backlog';
import { planeShape } from './plane-shape';

export type { TextStClipPosition, TextStHost, TextStTelemetry } from './textst-control';

/** A PG PES payload (one segment) in playlist time: its bytes, presentation time and, when the PES had one, decode time (microseconds). */
export interface PgUnit { readonly data: Uint8Array; readonly ptsUs: number; readonly dtsUs?: number }

/**
 * A disc format's own bitmap subtitles (a DVD's subpictures, an HD DVD's `8bitRLC`), as `PgStreamControl` drives
 * them: it follows the sub-stream PSR2 selects, takes that stream's units, and draws into its own plane.
 */
export interface SubpictureControl {
  /** The stream table coding type of the streams it shows. */
  readonly codingType: number;
  /** The plane its subtitles are drawn into. */
  readonly plane: OverlayPlane;
  /** The sub-stream followed, or null for none. */
  readonly stream: number | null;
  /** Units decoded since the stream was chosen. */
  readonly decoded: number;
  /** A subtitle is drawn on the plane now. */
  readonly showing: boolean;
  /** Follows another sub-stream, or none. */
  setStream(substream: number | null): void;
  /** Takes one unit of the stream followed, with its time on the playlist. */
  push(unit: { readonly data: Uint8Array; readonly ptsUs: number }): void;
  /** Draws what shows at `clockUs`. */
  tick(clockUs: number): void;
  /** A seek: what shows is worked out afresh at the next tick. */
  seek(): void;
}

/** What `PgStreamControl` needs from its host. */
export interface PgStreamControlDeps {
  /** The register file: PSR2 holds the PG stream number and display flag. */
  readonly regs: RegisterFile;
  /** The UO mask in force (the navigator's), or none. */
  isMasked(op: UoOp): boolean;
  /** PSR2 now asks for another PID (or none), or turned the display on: the player restarts the pipeline at the current time. */
  pidChanged(pid: number | null): void;
  /** TextST (text subtitle streams on sub-paths); without it they are not listed and draw nothing. */
  readonly textSt?: TextStHost;
  /**
   * Sets the stream registers of a disc without a program by a player's procedures, and refuses a viewer's pick of
   * a stream the player can't show; absent, libbluray's language match.
   */
  readonly rules?: StreamRules;
  /**
   * A DVD's subpictures or an HD DVD's subtitles: while PSR2 selects a stream of the control's coding type its units
   * go here instead of the PG decoder, and its plane is the one that shows. Absent on a Blu-ray.
   */
  readonly dvdSpu?: SubpictureControl;
  /**
   * Decode PG as libbluray does where a Blu-ray player differs (`PgSegmentDecoderOptions.libbluray`); set only by the
   * comparisons with libbluray's output.
   */
  readonly pgAsLibbluray?: boolean;
}

const MAX_QUEUED_SETS = 64;
/** How far ahead of the clock a sub-path PG stream's display sets are decoded, as main-path ones arrive from the pipeline. */
const SUB_PATH_LOOKAHEAD_US = 3_000_000;

/** A sub-path PG stream's read: reading, read whole, refused as over the preload limit, or failed (nothing shows). */
export type SubPathPgStatus = 'reading' | 'ready' | 'too-large' | 'failed';

interface SubPathPgLoad {
  readonly clipId: string | null;
  readonly pid: number;
  readonly index: SubPathPgIndex;
  status: SubPathPgStatus;
  readonly abort: AbortController;
}
const DISPLAY_FLAG = 0x80000000;

/**
 * Whether the player shows a PG or text subtitle stream of a play item: one in the item's own clip, and, with a host
 * to read sub-paths (`subPaths`), a text subtitle stream or PG on a sub-path.
 */
export function subtitlePlayable(entry: StreamEntry, subPaths: boolean): boolean {
  return entry.streamType !== 2 || (subPaths && (entry.codingType === CodingType.TEXT_SUBTITLE || entry.codingType === CodingType.PG));
}

/**
 * PG stream selection and presentation (the engine worker's side of subtitles on a disc). libbluray decodes PG as it reads (stc -1, no DTS gating) and the
 * overlay consumer presents each flush at its PTS; here completed display sets are decoded on arrival,
 * queued, and rendered into the buffered plane when the clock reaches their PCS PTS.
 */
export class PgStreamControl {
  private planeValue = new OverlayPlane(1920, 1080, { buffered: true });
  private readonly decoder: PgSegmentDecoder;
  private readonly renderer: PgRenderer;
  private readonly unsubscribe: () => void;
  private item: PlayItem | null = null;
  private pidValue: number | null = null;
  private sets: PgDisplaySet[] = [];
  private shownValue: { readonly objectsShown: number; readonly forced: number } | null = null;
  /** A PSR2 change not yet acted on (handled at the next tick, select or play item start). */
  private psrChanged = false;
  /** Playlist times of play item changes still ahead of presentation, ascending: PG resets as the clock gets to each. */
  private resetsAtUs: number[] = [];
  /**
   * The playlist time of a seamless play item change whose reset waits for the next clip's first display set: an
   * Epoch Continue set there goes on with the subtitle on screen, anything else resets as at any item change.
   */
  private joinAtUs: number | null = null;
  /** TextST: drives the same plane as PG, only while PSR2 selects a TextST stream (when PG's PID is null). */
  private readonly textst: TextStControl | null;
  /**
   * PG on a sub-path (an addition: libbluray shows nothing): the selected stream's clip, read whole in the background
   * and kept compressed; it feeds this PG decoder from the clock while `subActive`.
   */
  private sub: SubPathPgLoad | null = null;
  private subActive = false;
  /** The next feed starts from the epoch start before the clock (after a seek, a reset or a play item change). */
  private subNeedStart = true;
  /** Clip time (µs) from which the next feed takes display sets. */
  private subNextUs = 0;
  /** The play item the last feed was in. */
  private subItem: number | null = null;
  /** The playlist time the sub-path stream was last resolved at (its SubPlayItem and clip depend on it); null before the first tick. */
  private subClockUs: number | null = null;
  /** Every in-mux stream's segments since the last set a decoder can start at (pushStream), for a switch without a re-read. */
  private readonly backlog = new PgBacklog();
  /** The host feeds every stream by PID (pushStream): a switch decodes the new stream from the backlog, with no restart. */
  private fedByPid = false;
  /** Playlist times where the reader opened play items since the last seek, ascending, and whether each join was seamless. */
  private itemStarts: Array<{ readonly us: number; readonly seamless: boolean }> = [];
  /** The clock at the backlog's last prune. */
  private prunedAtUs = -Infinity;

  constructor(private readonly deps: PgStreamControlDeps) {
    this.decoder = new PgSegmentDecoder({ libbluray: deps.pgAsLibbluray ?? false });
    this.renderer = new PgRenderer({ displayFlag: () => (deps.regs.psrRead(PSR.PG_STREAM) >>> 31) === 1, onOverlay: (op) => this.applyOverlay(op) });
    this.textst = deps.textSt ? new TextStControl(deps.textSt, (op) => this.applyOverlay(op)) : null;
    this.unsubscribe = deps.regs.onPsrEvent((e) => this.onPsrEvent(e));
  }

  /**
   * Buffered; replaced by one of the composition's size when the PG overlay opens at another size. While a DVD
   * subpicture stream is selected, the DVD control's plane.
   */
  get plane(): OverlayPlane {
    const dvd = this.deps.dvdSpu;
    return dvd && dvd.stream !== null ? dvd.plane : this.planeValue;
  }

  /**
   * The DVD subpicture stream PSR2 selects (its substream id), the units decoded of it and whether one is drawn now;
   * null when none is selected.
   */
  get dvdSubpicture(): { readonly substream: number; readonly decoded: number; readonly shown: boolean } | null {
    const dvd = this.deps.dvdSpu;
    return dvd && dvd.stream !== null ? { substream: dvd.stream, decoded: dvd.decoded, shown: dvd.showing } : null;
  }

  /**
   * _init_pg_stream after the reader opens a play item; with `ownPsrs`, first the PG part of _update_clip_psrs.
   * `startUs` is where reading starts in playlist time: display sets of the previous item still queued before it are
   * shown first, and the reset of the plane waits until presentation reaches it (also with nothing queued while a
   * subtitle is on screen: its clear set may lie past OUT or in the next clip). After a seek the overlay is closed and
   * nothing is queued, so the reset is immediate.
   *
   * As on a player (and unlike libbluray, which resets at every item), a seamless change to an item with the same
   * stream leaves the decoder as it is: when the next clip's first display set is an Epoch Continue with the
   * composition number of the last one, the epoch and the subtitle on screen go on over the change. Any other set
   * resets at the change, and so does presentation reaching the change before a set has been read.
   */
  playItemStarted(item: PlayItem, ownPsrs: boolean, startUs?: number, playlistStart = false): void {
    this.item = item;
    if (startUs !== undefined) {
      this.itemStarts.push({ us: startUs, seamless: item.connectionCondition === 5 || item.connectionCondition === 6 });
      if (this.itemStarts.length > 16) this.itemStarts.shift();
    }
    if (ownPsrs) this.updateClipPsrs(item, playlistStart);
    this.psrChanged = false;
    if (startUs !== undefined && this.subActive && this.sameSubPath()) {
      // sub-path PG resets itself when presentation reaches the new item (feedSubPath)
    } else if (startUs !== undefined && (this.sets.length > 0 || this.renderer.open)) {
      const pid = this.findPgStream();
      const undecided = this.joinAtUs;
      this.joinAtUs = null;
      this.resetsAtUs = this.resetsAtUs.filter((t) => t < startUs);
      if (undecided !== null && undecided < startUs) this.resetsAtUs.push(undecided); // an item with no display set at all
      const seamless = item.connectionCondition === 5 || item.connectionCondition === 6;
      if (seamless && undecided === null && pid !== null && pid === this.pidValue && !this.deps.pgAsLibbluray) {
        this.decoder.seamlessBoundary();
        this.joinAtUs = startUs;
        this.settleJoin();
      } else {
        this.decoder.reset();
        this.resetsAtUs.push(startUs);
      }
      this.pidValue = pid;
    } else {
      this.initPgStream();
    }
    this.updateSubPath(false);
    this.updateTextSt(false);
    this.updateDvd();
  }

  /** The PID to demux now, or null. */
  get pid(): number | null {
    return this.pidValue;
  }

  /**
   * Takes one segment of the in-mux PG stream `pid`, whichever stream is selected: the selected stream's is decoded,
   * and every stream's is kept back to the last display set a decoder can start at, so a later switch (or turning
   * the display on) shows the subtitle on screen at once without the player re-reading the playlist. A host that
   * feeds this way gets no `pidChanged` for an in-mux stream.
   */
  pushStream(pid: number, unit: PgUnit): void {
    this.fedByPid = true;
    this.backlog.add(pid, unit);
    if (pid === this.pidValue) this.push(unit);
  }

  /** Decodes one PG segment; a completed display set joins the queue (the oldest is dropped past 64). Ignored while no PG stream is selected. */
  push(unit: PgUnit): void {
    if (this.pidValue === null) return;
    const dvd = this.deps.dvdSpu;
    if (dvd && dvd.stream !== null) {
      if (dvd.stream === this.pidValue) dvd.push(unit);
      return;
    }
    const ds = this.decoder.push(unit.data, unit.ptsUs, unit.dtsUs ?? null);
    this.settleJoin();
    if (!ds) return;
    this.sets.push(ds);
    if (this.sets.length > MAX_QUEUED_SETS) this.sets.shift();
  }

  /** Once the decoder knows what a seamless item change was: an epoch that ended there resets the plane at the change. */
  private settleJoin(): void {
    if (this.joinAtUs === null) return;
    const outcome = this.decoder.boundaryOutcome;
    if (outcome === 'pending') return;
    if (outcome !== 'continued') this.resetsAtUs.push(this.joinAtUs);
    this.joinAtUs = null;
  }

  /** Completed display sets waiting for their PTS. */
  get queued(): number {
    return this.sets.length;
  }

  /** Acts on a PSR2 change, then renders the display sets whose PTS ≤ clock, in order. */
  tick(clockUs: number): void {
    this.applyPsrChange();
    if (Math.abs(clockUs - this.prunedAtUs) >= 1_000_000) {
      this.prunedAtUs = clockUs;
      this.backlog.prune(clockUs);
    }
    this.feedSubPath(clockUs);
    this.renderDue(clockUs);
    this.textst?.tick(clockUs);
    this.deps.dvdSpu?.tick(clockUs);
  }

  /** Renders the queued display sets whose PTS ≤ clock, in order, and the play item resets presentation has reached. */
  private renderDue(clockUs: number): void {
    while (this.sets.length > 0 && this.sets[0]!.pts <= clockUs) {
      while (this.resetsAtUs.length > 0 && this.sets[0]!.pts >= this.resetsAtUs[0]!) this.itemReset();
      const ds = this.sets.shift()!;
      const drawn = this.renderer.render(ds); // GC_CTRL_PG_UPDATE
      this.shownValue = { objectsShown: drawn, forced: this.renderer.lastForced };
    }
    while (this.resetsAtUs.length > 0 && clockUs >= this.resetsAtUs[0]!) this.itemReset();
    if (this.joinAtUs !== null && clockUs >= this.joinAtUs) {
      // nothing of the next clip has been read yet: the subtitle ends with its item, and a set that goes on with the
      // epoch draws it again when it comes
      this.joinAtUs = null;
      this.resetRenderer();
    }
  }

  /**
   * A seek: drop queued display sets and reset PG (GC_CTRL_PG_RESET in _seek_internal), then _init_textst_timer; the
   * plane clears.
   */
  seek(): void {
    this.resetPg();
    this.backlog.clear();
    this.itemStarts = [];
    this.prunedAtUs = -Infinity;
    this.textst?.seek();
    this.deps.dvdSpu?.seek();
  }

  /**
   * GC_CTRL_STYLE_SELECT: a TextST user style by its index in the dialog style (as `textStStyleLabels` lists them), or
   * null for the disc's own; drawn with from the next dialog (with Seikou's additions on), and kept for the open disc.
   */
  selectTextStStyle(index: number | null): void {
    if (index !== null && !(Number.isInteger(index) && index >= 0)) return;
    this.textst?.selectUserStyle(index);
  }

  /** The TextST user style chosen, or null for the disc's own. */
  get textStStyle(): number | null {
    return this.textst?.userStyleIndex ?? null;
  }

  /** A label for each user style of the selected TextST stream ("Larger text", "Higher", …); empty without one. */
  get textStStyleLabels(): string[] {
    return this.textst?.styleLabels ?? [];
  }

  /** The read of the sub-path PG stream PSR2 selects, or null when it selects none. */
  get subPathPg(): SubPathPgStatus | null {
    return this.subActive ? this.sub?.status ?? null : null;
  }

  /** The selected TextST stream for telemetry, or null when PSR2 selects none. */
  get textSt(): TextStTelemetry | null {
    return this.textst?.telemetry ?? null;
  }

  /** _select_pg_textst_stream with the UO mask checked: 'off' clears the display flag, {pg: n} sets stream n and the flag. */
  select(choice: { readonly pg: number } | 'off'): boolean {
    const initial = this.deps.regs.psrRead(PSR.PG_STREAM);
    const streamId = choice === 'off' ? initial & 0xfff : choice.pg;
    const enable = choice !== 'off';
    if (choice !== 'off' && !(choice.pg >= 1 && choice.pg <= (this.item?.stn.pg.length ?? 0))) return false;
    // as on a player, a request for a stream it can't show is ignored and the register keeps its value
    if (choice !== 'off' && this.deps.rules && !this.deps.rules.playableSubtitle(this.item!.stn.pg[choice.pg - 1]!)) return false;

    // Unlike libbluray, which applies the unmasked half, a user's pick is refused whole when any part of it is masked
    let value = 0;
    let mask = 0;
    if (enable !== ((initial & DISPLAY_FLAG) !== 0)) {
      if (this.deps.isMasked('pgEnableDisable')) return false;
      value |= enable ? DISPLAY_FLAG : 0;
      mask |= DISPLAY_FLAG;
    }
    if (streamId !== (initial & 0xfff)) {
      if (this.deps.isMasked('pgChange')) return false;
      value |= streamId & 0xfff;
      mask |= 0xfff;
    }
    if (mask) this.deps.regs.psrWriteBits(PSR.PG_STREAM, value >>> 0, mask >>> 0);
    this.applyPsrChange();
    return true;
  }

  /**
   * Subtitle tracks of the current play item (index = PSR2 stream number): main-path PG and, with a host to read
   * sub-paths, text subtitle streams and PG on sub-paths. A text subtitle stream is not playable where the host cannot
   * draw text.
   */
  tracks(): Array<{ readonly index: number; readonly language: string; readonly playable?: false }> {
    const pg = this.item?.stn.pg ?? [];
    const drawsText = this.deps.textSt?.drawsText !== false;
    return pg.flatMap((s, i) => {
      if (!subtitlePlayable(s, this.textst !== null)) return [];
      const track = { index: i + 1, language: s.lang };
      return [s.codingType === CodingType.TEXT_SUBTITLE && !drawsText ? { ...track, playable: false as const } : track];
    });
  }

  /** PSR2 stream (1-based, 0 none) and display flag. */
  get selection(): { readonly stream: number; readonly display: boolean } {
    const v = this.deps.regs.psrRead(PSR.PG_STREAM);
    const stream = v & 0xfff;
    return { stream: stream === 0xfff ? 0 : stream, display: (v & DISPLAY_FLAG) !== 0 };
  }

  /** Corrupt PG segments dropped so far. */
  get errors(): number {
    return this.decoder.errors;
  }

  /** The last render: objects drawn and how many were forced; null before any (and after a reset). */
  get shown(): { readonly objectsShown: number; readonly forced: number } | null {
    return this.shownValue;
  }

  /** Closes the plane and forgets the stream (disc closed). */
  stop(): void {
    this.unsubscribe();
    this.textst?.stop();
    this.sub?.abort.abort();
    this.sub = null;
    this.subActive = false;
    this.resetPg();
    this.backlog.clear();
    this.itemStarts = [];
    this.fedByPid = false;
    this.item = null;
    this.pidValue = null;
    this.psrChanged = false;
    this.deps.dvdSpu?.setStream(null);
  }

  private onPsrEvent(e: PsrEvent): void {
    if (e.type === 'change' && e.psr === PSR.PG_STREAM && this.item) this.psrChanged = true;
  }

  /**
   * The PSR2 branch of _process_psr_change_event: _init_pg_stream, then a pipeline restart when it shows more. With the
   * same PID only the plane is reset (libbluray resets the decoder too): queued display sets are decoded snapshots and the
   * display flag is read when each is rendered, so they stay, and a forced caption already read ahead still shows.
   */
  private applyPsrChange(): void {
    if (!this.psrChanged) return;
    this.psrChanged = false;
    const oldPid = this.pidValue;
    const pid = this.findPgStream();
    if (pid === oldPid) this.resetRenderer();
    else this.initPgStream();
    this.updateSubPath(true);
    this.updateTextSt(true);
    this.updateDvd();
    // the reset dropped the subtitle on screen; re-reading from now brings back the current one
    if (pid !== oldPid || (pid !== null && this.selection.display)) {
      if (this.switchesInPlace()) this.decodeAgain(pid);
      else this.deps.pidChanged(pid);
    }
  }

  /**
   * Whether a change of PSR2 needs no re-read: the host feeds every in-mux stream by PID, and the stream now selected
   * is not one on a sub-path (TextST, PG on a sub-path), which has its own reader.
   */
  private switchesInPlace(): boolean {
    if (!this.fedByPid || this.deps.dvdSpu) return false;
    const stream = this.deps.regs.psrRead(PSR.PG_STREAM) & 0xfff;
    const entry = stream > 0 ? this.item?.stn.pg[stream - 1] : undefined;
    return entry?.streamType !== 2;
  }

  /**
   * Decodes stream `pid` afresh from what the backlog holds of it: the subtitle on screen now comes back, and what was
   * read ahead of the playhead is queued, as after a seek's lead read. A play item change inside it that was not
   * seamless resets as it did when it was read; a seamless one is passed through (the epoch may go on over it).
   */
  private decodeAgain(pid: number | null): void {
    this.resetPg();
    if (pid === null) return;
    const starts = this.itemStarts.filter((t) => !t.seamless).map((t) => t.us);
    let first: number | null = null;
    for (const unit of this.backlog.units(pid)) {
      while (starts.length > 0 && unit.ptsUs >= starts[0]!) {
        const at = starts.shift()!;
        if (first !== null && at > first) {
          this.decoder.reset();
          this.resetsAtUs.push(at);
        }
      }
      first ??= unit.ptsUs;
      this.push(unit);
    }
    if (first !== null) for (const at of starts) if (at > first) this.resetsAtUs.push(at);
  }

  /**
   * The TextST half of the PSR2 change (and of a play item start): the stream _find_pg_stream gives for a text
   * subtitle entry on a sub-path, loaded by _preload_textst_subpath. libbluray loads TextST only at playlist open and,
   * on a PSR2 change (`psrChange`), only when a TextST clip is already loaded; with the additions on, any selection of
   * a TextST stream loads it.
   */
  private updateTextSt(psrChange: boolean): void {
    const textst = this.textst;
    if (!textst) return;
    if (psrChange && !this.deps.textSt!.additions && !textst.holdsClip) return;
    textst.select(this.findTextSt(), this.selection.display);
  }

  /**
   * The sub-path PG stream PSR2 selects (a stream type 2 entry of PG): its clip (null when the sub-path has none) and
   * PID. PG on a sub-path is an addition (libbluray shows nothing), so with the additions off there is none.
   */
  private findSubPath(): { readonly clipId: string | null; readonly pid: number; readonly at: { readonly clip90: number; readonly out90: number } | null } | null {
    const stn = this.item?.stn;
    const host = this.deps.textSt;
    if (!stn || !host || !host.additions) return null;
    const stream = this.deps.regs.psrRead(PSR.PG_STREAM) & 0xfff;
    if (!(stream > 0 && stream <= stn.pg.length)) return null;
    const entry = stn.pg[stream - 1]!;
    if (entry.codingType !== CodingType.PG || entry.streamType !== 2) return null;
    const at = this.subClockUs === null ? null : (host.subPathAt?.(entry.subPathId, entry.subClipId, this.subClockUs) ?? null);
    return { clipId: at ? at.clipId : host.subPathClip(entry.subPathId, entry.subClipId), pid: entry.pid, at };
  }

  /** PSR2 still selects the sub-path PG stream being fed. */
  private sameSubPath(): boolean {
    const sel = this.findSubPath();
    return sel !== null && this.sub !== null && sel.clipId === this.sub.clipId && sel.pid === this.sub.pid;
  }

  /**
   * The sub-path PG half of a PSR2 change (with `restart`) or a play item start: a newly selected stream starts its
   * read (cancelling another's), and selecting, leaving or (on a PSR2 change) touching it resets PG, so one stream
   * at a time drives the plane and the next feed starts from the epoch before the clock.
   */
  private updateSubPath(restart: boolean): void {
    const sel = this.findSubPath();
    if (!sel) {
      if (this.subActive) {
        this.subActive = false;
        this.resetPg();
      }
      return;
    }
    const same = this.sub !== null && this.sub.clipId === sel.clipId && this.sub.pid === sel.pid;
    if (!same) {
      this.sub?.abort.abort();
      this.sub = this.loadSubPath(sel.clipId, sel.pid);
    }
    if (!this.subActive || !same || restart) {
      this.subActive = true;
      this.resetPg();
    }
  }

  /** Reads a sub-path PG clip whole in the background into an index of its PES units. */
  private loadSubPath(clipId: string | null, pid: number): SubPathPgLoad {
    const load: SubPathPgLoad = { clipId, pid, index: new SubPathPgIndex(pid), status: 'reading', abort: new AbortController() };
    const host = this.deps.textSt;
    if (clipId === null || !host) {
      load.status = 'failed';
      return load;
    }
    const signal = load.abort.signal;
    host.readSubPathClip(clipId, signal, (bytes) => load.index.add(bytes)).then(() => {
      if (signal.aborted) return;
      load.index.finish();
      load.status = 'ready';
      host.changed?.();
    }, (err: unknown) => {
      if (signal.aborted) return;
      load.status = err instanceof SubPathTooLargeError ? 'too-large' : 'failed';
      // nothing of a failed read shows, not even what it read
      if (this.sub === load && this.subActive) this.resetPg();
      host.changed?.();
    });
    return load;
  }

  /**
   * Feeds the decoder from the sub-path index as the clock advances: the display sets up to a few seconds ahead
   * within the presented play item, their clip times turned into playlist time at the clock's place. After a reset
   * it starts from the epoch start at or before the clock, once the read has got that far; sets read late are fed
   * (and shown at once, if their time has passed) when they arrive.
   */
  private feedSubPath(clockUs: number): void {
    const load = this.sub;
    const host = this.deps.textSt;
    if (!this.subActive || !load || !host || load.status === 'too-large' || load.status === 'failed') return;
    const pos = host.locate(clockUs);
    if (!pos) return;
    // the SubPlayItem playing now may name another clip than the one being read (a sub-path of several items)
    this.subClockUs = clockUs;
    const sel = this.findSubPath();
    if (sel && (sel.clipId !== load.clipId || sel.pid !== load.pid)) {
      this.updateSubPath(false);
      return; // the new clip's read has just begun
    }
    if (this.subItem !== null && pos.index !== this.subItem) this.resetPg(); // a play item change: as _init_pg_stream's reset
    this.subItem = pos.index;
    const index = load.index;
    // the time in the sub-path's clip: by the SubPlayItem's sync fields where they place it, else the main clip's own
    const nowUs = pts90ToUs(sel?.at ? sel.at.clip90 : pos.clip90);
    const itemLeftUs = pts90ToUs(pos.out90 - pos.clip90);
    const untilUs = Math.min(nowUs + SUB_PATH_LOOKAHEAD_US, nowUs + itemLeftUs - 1, sel?.at ? pts90ToUs(sel.at.out90) - 1 : Infinity);
    if (this.subNeedStart) {
      if (!index.complete && index.readUntilUs < nowUs) return; // the epoch start may not be read yet
      this.subNeedStart = false;
      this.subNextUs = index.epochStartAt(nowUs) ?? nowUs;
    }
    const covered = index.complete ? untilUs : Math.min(untilUs, index.readUntilUs);
    if (covered < this.subNextUs) return;
    const toPlaylist = (us: number): number => clockUs + (us - nowUs);
    for (const unit of index.unitsFrom(this.subNextUs, covered)) {
      const ds = this.decoder.push(unit.data, toPlaylist(unit.ptsUs), unit.dtsUs === undefined ? null : toPlaylist(unit.dtsUs));
      if (!ds) continue;
      this.sets.push(ds);
      if (this.sets.length >= MAX_QUEUED_SETS) this.renderDue(clockUs); // catching up from an epoch start long ago
      if (this.sets.length > MAX_QUEUED_SETS) this.sets.shift();
    }
    this.subNextUs = covered + 1;
  }

  /** _find_pg_stream for a text subtitle entry: its sub-path, sub-clip, PID and char_code; null for any other stream. */
  private findTextSt(): TextStSelection | null {
    const stn = this.item?.stn;
    if (!stn) return null;
    const stream = this.deps.regs.psrRead(PSR.PG_STREAM) & 0xfff;
    if (!(stream > 0 && stream <= stn.pg.length)) return null;
    const entry = stn.pg[stream - 1]!;
    if (entry.codingType !== CodingType.TEXT_SUBTITLE || entry.streamType !== 2) return null;
    return { subPathId: entry.subPathId, subClipId: entry.subClipId, pid: entry.pid, charCode: entry.charCode };
  }

  /** The DVD half of a PSR2 change or a play item start: the DVD control follows the selected subpicture stream, if any. */
  private updateDvd(): void {
    const dvd = this.deps.dvdSpu;
    if (!dvd) return;
    const stn = this.item?.stn;
    const stream = this.deps.regs.psrRead(PSR.PG_STREAM) & 0xfff;
    const entry = stn && stream > 0 && stream <= stn.pg.length ? stn.pg[stream - 1]! : null;
    dvd.setStream(entry?.codingType === dvd.codingType ? entry.pid : null);
  }

  /** _init_pg_stream */
  private initPgStream(): void {
    this.pidValue = null;
    this.resetPg();
    this.pidValue = this.findPgStream();
  }

  /** _find_pg_stream, main path only (a stream_type 2 entry is a sub-path stream: no PID). */
  private findPgStream(): number | null {
    const stn = this.item?.stn;
    if (!stn) return null;
    const stream = this.deps.regs.psrRead(PSR.PG_STREAM) & 0xfff;
    if (stream > 0 && stream <= stn.pg.length) {
      const entry = stn.pg[stream - 1]!;
      if (entry.streamType === 2) return null;
      return entry.pid || null;
    }
    return null;
  }

  /** GC_CTRL_PG_RESET: _reset_pg frees the decoder and display set and closes the overlay. */
  private resetPg(): void {
    this.subNeedStart = true;
    this.subItem = null;
    this.sets = [];
    this.decoder.reset();
    this.resetRenderer();
    this.resetsAtUs = [];
    this.joinAtUs = null;
  }

  private resetRenderer(): void {
    this.renderer.reset();
    this.shownValue = null;
  }

  /** The deferred _init_pg_stream reset of the next play item change, now that presentation has reached it. */
  private itemReset(): void {
    this.resetsAtUs.shift();
    this.resetRenderer();
  }

  /** The audio and PG parts of _update_clip_psrs, for discs without a navigator. */
  private updateClipPsrs(item: PlayItem, playlistStart: boolean): void {
    const regs = this.deps.regs;
    const stn = item.stn;
    let audioLang = 0;
    if (this.deps.rules) {
      selectAudioStream(regs, stn.audio, this.deps.rules);
      selectSubtitleStream(regs, stn.pg, stn.audio, this.deps.rules, playlistStart);
      return;
    }
    if (stn.audio.length > 0) {
      const v = regs.psrRead(PSR.PRIMARY_AUDIO_ID);
      if (v === 0 || v > stn.audio.length) {
        audioLang = updateStreamPsrByLang(regs, PSR.AUDIO_LANG, PSR.PRIMARY_AUDIO_ID, 0, stn.audio, 0);
      } else {
        audioLang = langToUint32(stn.audio[v - 1]!.lang);
      }
    }
    if (stn.pg.length > 0) {
      const v = regs.psrRead(PSR.PG_STREAM) & 0xfff;
      if (v === 0 || v > stn.pg.length) {
        updateStreamPsrByLang(regs, PSR.PG_AND_SUB_LANG, PSR.PG_STREAM, DISPLAY_FLAG, stn.pg, audioLang);
      }
    }
  }

  private applyOverlay(op: OverlayOp): void {
    if (op.cmd === 'init' && op.w > 0 && op.h > 0 && (op.w !== this.planeValue.width || op.h !== this.planeValue.height)) {
      this.planeValue = new OverlayPlane(op.w, op.h, { buffered: true, ...planeShape(op.h) });
    }
    this.planeValue.apply(op);
  }
}
