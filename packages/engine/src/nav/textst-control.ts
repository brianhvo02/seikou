/*
 * Ported from libbluray src/libbluray/bluray.c (_preload_textst_subpath, _init_textst_timer, _update_textst_timer and
 * the TextST part of the PSR2 branch of _process_psr_change_event)
 * Copyright (C) 2009-2010  Obliter0n
 * Copyright (C) 2009-2010  John Stebbins
 * Copyright (C) 2010-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { PesAssembler, type PesPacket } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import type { OverlayOp } from '@seikou/pg';
import type { TextStDialog, TextStDialogStyle, TextStUserStyle } from '@seikou/pg/textst';
import { TextStDecoder } from '@seikou/pg/textst-decoder';
import type { TextStGlyphs } from '@seikou/pg/textst-render';
import { TextStRenderer } from '@seikou/pg/textst-renderer';

/** The PID of a TextST stream in its sub-path clip (libbluray reads no other). */
export const TEXTST_PID = 0x1800;
const SOURCE_PACKET = 192;

/**
 * Where the clock is in the play item presented now: its index, the clip time (the main clip's STC, 90 kHz) and the
 * item's IN and OUT in that time.
 */
export interface TextStClipPosition {
  readonly index: number;
  readonly clip90: number;
  readonly in90: number;
  readonly out90: number;
}

/** What TextST needs from the player: the playlist's sub-paths, reads of the disc, FreeType and the clock's place. */
export interface TextStHost {
  /** Seikou's additions to libbluray's TextST drawing (outline, italic, encodings, forced and continuous dialogs, palette updates, user styles); false in libbluray comparisons. */
  readonly additions: boolean;
  /** The clip of a sub-path's sub-play item in the playlist playing, or null when there is none. */
  subPathClip(subPathId: number, subClipId: number): string | null;
  /**
   * Where a sub-path stream plays at a playlist time (microseconds), by the SubPlayItem's sync fields and clip
   * entries (`subPathPlace`): the clip and the 90 kHz time in it, with the sub-play item's OUT time. Null (or no such
   * method) leaves `subPathClip`'s clip on the main clip's own times.
   */
  subPathAt?(subPathId: number, subClipId: number, playlistUs: number): { readonly clipId: string; readonly clip90: number; readonly out90: number } | null;
  /** Reads a sub-path clip's `.m2ts` whole, handing over each chunk in order; rejects on a failed read or abort. */
  readSubPathClip(clipId: string, signal: AbortSignal, onChunk: (bytes: Uint8Array) => void): Promise<void>;
  /** The font file ids (`BDMV/AUXDATA/<id>.otf`) the clip's CLPI names (nav_clip_textst_font). */
  clipFontFiles(clipId: string, signal: AbortSignal): Promise<readonly string[]>;
  /** A font file from `BDMV/AUXDATA/<fileId>.otf`, or null when it is missing. */
  readAuxFont(fileId: string, signal: AbortSignal): Promise<Uint8Array | null>;
  /** False when there is no FreeType to load, so that no text can be drawn: the streams are then listed as not playable. */
  readonly drawsText?: boolean;
  /** A new, empty glyph set (FreeType, loaded on first use). */
  textStGlyphs(): Promise<TextStGlyphs>;
  /** The presented play item and clip time at a playlist time (microseconds), or null when no playlist plays. */
  locate(playlistUs: number): TextStClipPosition | null;
  /**
   * libbluray's wakeup test in _update_textst_timer, used only with the additions off: whether the reader has reached
   * the access point of the presented clip at or before the 90 kHz clip time `wakeup90` (nav_clip_time_search; never
   * when that is the clip's first packet, whose SPN 0 sets no wakeup). Without it the clock decides (`clip90` ≥
   * `wakeup90`).
   */
  wakeupReached?(wakeup90: number): boolean;
  /** A load finished or failed: the track list and style labels may have changed. */
  changed?(): void;
}

/** The TextST stream PSR2 selects (_find_pg_stream for a text subtitle entry). */
export interface TextStSelection {
  readonly subPathId: number;
  readonly subClipId: number;
  readonly pid: number;
  readonly charCode: number;
}

/** TextST in telemetry: the clip, its dialogs and fonts, dialogs shown, errors, user styles and the one chosen. */
export interface TextStTelemetry {
  readonly clip: string;
  readonly dialogs: number;
  readonly fonts: number;
  readonly shown: number;
  readonly errors: number;
  readonly userStyles: number;
  readonly userStyle: number | null;
}

/**
 * The PES packets of one PID in a clip read in chunks of any size (source packets may straddle them): TextST's 0x1800,
 * or a sub-path PG stream's PID.
 * @internal
 */
export class SubPathDemux {
  private carry = new Uint8Array(0);
  private readonly pes: PesAssembler;

  constructor(private readonly pid: number, onPes: (pes: PesPacket) => void) {
    this.pes = new PesAssembler((p) => {
      if (p.pid === pid) onPes(p);
    });
  }

  /** Demuxes the next chunk of the clip; a source packet cut at its end waits for the next chunk. */
  push(chunk: Uint8Array): void {
    let bytes = chunk;
    if (this.carry.length) {
      bytes = new Uint8Array(this.carry.length + chunk.length);
      bytes.set(this.carry);
      bytes.set(chunk, this.carry.length);
    }
    let o = 0;
    for (; o + SOURCE_PACKET <= bytes.length; o += SOURCE_PACKET) {
      const packet = parseSourcePacket(bytes, o);
      if (packet && packet.pid === this.pid) this.pes.push(packet);
    }
    this.carry = bytes.slice(o);
  }

  /** The clip ended: hands over the last PES. */
  flush(): void {
    this.pes.flush();
  }
}

/** A label for each user style, from its deltas: font size gives "Larger text" or "Smaller text", region y "Higher" or "Lower". */
export function userStyleLabels(styles: readonly TextStUserStyle[]): string[] {
  return styles.map((us, i) => {
    const parts: string[] = [];
    if (us.fontSizeDelta > 0) parts.push('Larger text');
    else if (us.fontSizeDelta < 0) parts.push('Smaller text');
    if (us.regionVposDelta < 0) parts.push('Higher');
    else if (us.regionVposDelta > 0) parts.push('Lower');
    return parts.length ? parts.join(', ') : `Style ${i + 1}`;
  });
}

interface Loaded {
  readonly clipId: string;
  readonly charCode: number;
  readonly style: TextStDialogStyle | null;
  readonly dialogs: readonly TextStDialog[];
  readonly glyphs: TextStGlyphs | null;
  readonly fonts: number;
  /** Read, decode and font errors of the load. */
  readonly errors: number;
  readonly renderer: TextStRenderer | null;
}

/**
 * TextST on the PG plane: loads the selected stream's sub-path clip whole (_preload_textst_subpath), then draws its
 * dialogs as the clock reaches them in the presented play item's clip time (_init_textst_timer and
 * _update_textst_timer, driven by the clock instead of a wakeup position). It draws only while active, which PSR2
 * decides; `apply` is the PG plane's overlay.
 */
export class TextStControl {
  private loaded: Loaded | null = null;
  private loading: { readonly clipId: string; readonly charCode: number; readonly abort: AbortController } | null = null;
  private active: { readonly clipId: string; readonly charCode: number } | null = null;
  private display = false;
  private queue: OverlayOp[] = [];
  /** The next update draws the dialog on screen at once (after a seek, a stream change or a load). */
  private catchUp = true;
  private lastIndex: number | null = null;
  private userStyle: number | null = null;
  private shownCount = 0;
  private drawnSinceFlush = false;
  private selectErrors = 0;
  /**
   * With the additions off, libbluray's presentation timer (gc_wakeup_time and gc_wakeup_pos): the 90 kHz clip time the
   * next _render_textst runs at, and when it runs: at the next tick, once the reader reaches it, or never.
   */
  private timer: { time90: number; due: 'now' | 'reached' | 'never' } = { time90: 0, due: 'never' };
  /** _init_textst_timer is owed at the next tick (after a load or a seek), with the additions off. */
  private timerInit = false;

  constructor(private readonly host: TextStHost, private readonly apply: (op: OverlayOp) => void) {}

  /**
   * PSR2 selected `sel` (or no TextST) with the display flag `display`. A TextST stream not loaded yet is loaded (a
   * newer pick aborts an older load); a change of display flag or a stream picked again draws again from the clock.
   */
  select(sel: TextStSelection | null, display: boolean): void {
    if (!sel) {
      this.deactivate();
      return;
    }
    // _preload_textst_subpath: "ignoring pid"
    const clipId = sel.pid === TEXTST_PID ? this.host.subPathClip(sel.subPathId, sel.subClipId) : null;
    if (clipId === null) {
      if (this.active) this.deactivate();
      this.selectErrors++;
      return;
    }
    const same = this.active?.clipId === clipId && this.active.charCode === sel.charCode;
    if (same && display === this.display) return;
    this.active = { clipId, charCode: sel.charCode };
    this.display = display;
    if (this.loaded?.clipId === clipId && this.loaded.charCode === sel.charCode) {
      this.loading?.abort.abort();
      this.loading = null;
      this.restart();
      return;
    }
    this.clearPlane();
    if (this.loading?.clipId === clipId && this.loading.charCode === sel.charCode) return;
    void this.load(clipId, sel.charCode);
  }

  /** Draws what is due at playlist time `clockUs` and applies the overlay operations whose time has come. */
  tick(clockUs: number): void {
    const loaded = this.loaded;
    const renderer = loaded?.renderer;
    if (!this.active || !renderer || loaded.clipId !== this.active.clipId) return;
    const pos = this.host.locate(clockUs);
    if (!pos) return;
    if (this.lastIndex !== null && pos.index !== this.lastIndex && !this.catchUp) {
      // a play item change opens its clip: _init_pg_stream's GC_CTRL_PG_RESET (the plane closes and the dialogs start
      // again from the first, as in libbluray), then _init_textst_timer from the new clip's time; the queued operations
      // of the last item go, since their times are in that item's clip time
      this.queue = [];
      renderer.reset();
      this.drain(pos.clip90);
    }
    const itemChanged = this.lastIndex !== null && pos.index !== this.lastIndex;
    this.lastIndex = pos.index;
    if (this.host.additions) {
      // drawn from the clock: the dialogs due in the play item's window, and after a seek, a stream change or a load
      // the one on screen even if it started long ago (additions)
      renderer.update(pos.clip90, { from: pos.in90, to: pos.out90, late: this.catchUp });
    } else {
      this.runTimer(renderer, pos, itemChanged);
    }
    this.catchUp = false;
    this.drain(pos.clip90);
  }

  /**
   * With the additions off, libbluray's timer: _init_textst_timer at a clip open (a play item change), after a load and
   * after a seek (the clip time at the clock, and _render_textst at once), then _update_textst_timer: _render_textst
   * at the wakeup time once the reader reaches it, and the next wakeup from the first dialog left for later, while it
   * lies in the play item's IN to OUT.
   */
  private runTimer(renderer: TextStRenderer, pos: TextStClipPosition, itemChanged: boolean): void {
    if (itemChanged || this.timerInit) this.timer = { time90: pos.clip90, due: 'now' };
    this.timerInit = false;
    const t = this.timer;
    if (t.due === 'never') return;
    if (t.due === 'reached' && !(this.host.wakeupReached ? this.host.wakeupReached(t.time90) : pos.clip90 >= t.time90)) return;
    // gc_run's time is 45 kHz (cmds.wakeup_time is start_pts / 2), so its low bit is lost
    const { wakeupPts } = renderer.update(Math.floor(t.time90 / 2) * 2);
    if (wakeupPts !== null && wakeupPts >= pos.in90 && wakeupPts < pos.out90) this.timer = { time90: wakeupPts, due: 'reached' };
    else this.timer = { time90: 0, due: 'never' };
  }

  /** A seek (GC_CTRL_PG_RESET): the plane clears and the dialog on screen at the next tick is found from the clock. */
  seek(): void {
    this.restart();
    this.timerInit = true;
  }

  /** GC_CTRL_STYLE_SELECT: the user style (an index into the dialog style's), or null for the disc's own; used from the next dialog drawn. */
  selectUserStyle(index: number | null): void {
    this.userStyle = index;
    this.loaded?.renderer?.selectUserStyle(index);
  }

  /** The user style chosen, or null. */
  get userStyleIndex(): number | null {
    return this.userStyle;
  }

  /** One label per user style of the active stream's dialog style; empty when it has none or no TextST is active. */
  get styleLabels(): string[] {
    const loaded = this.loaded;
    if (!this.active || !loaded?.style || loaded.clipId !== this.active.clipId) return [];
    return userStyleLabels(loaded.style.userStyles);
  }

  /** The active stream in telemetry, or null when no TextST stream is selected. */
  get telemetry(): TextStTelemetry | null {
    const active = this.active;
    if (!active) return null;
    const loaded = this.loaded?.clipId === active.clipId ? this.loaded : null;
    return {
      clip: active.clipId,
      dialogs: loaded?.dialogs.length ?? 0,
      fonts: loaded?.fonts ?? 0,
      shown: this.shownCount,
      errors: this.selectErrors + (loaded?.errors ?? 0) + (loaded?.renderer?.errors ?? 0),
      userStyles: loaded?.style?.userStyles.length ?? 0,
      userStyle: this.userStyle,
    };
  }

  /** A TextST clip is loaded or loading (libbluray's st_textst.clip is set). */
  get holdsClip(): boolean {
    return this.loaded !== null || this.loading !== null;
  }

  /** The playlist closed or the disc did: any load stops, the dialogs and fonts are freed and the plane clears. */
  stop(): void {
    this.loading?.abort.abort();
    this.loading = null;
    this.deactivate();
    this.loaded?.glyphs?.reset();
    this.loaded = null;
  }

  private deactivate(): void {
    if (!this.active) return;
    this.active = null;
    this.clearPlane();
  }

  /** Clears the plane and has the next tick draw from the clock. */
  private restart(): void {
    this.clearPlane();
    this.loaded?.renderer?.setDialogs(this.loaded.style!, this.visibleDialogs(this.loaded.dialogs), this.loaded.charCode);
  }

  private clearPlane(): void {
    this.queue = [];
    this.loaded?.renderer?.reset();
    this.drain(-1);
    this.catchUp = true;
    this.lastIndex = null;
  }

  /**
   * The dialogs to draw: all with the display flag on; with it off only those with a forced region (an addition:
   * libbluray's _render_textst never reads the display flag, so with the additions off all are drawn).
   */
  private visibleDialogs(dialogs: readonly TextStDialog[]): readonly TextStDialog[] {
    if (this.display || !this.host.additions) return dialogs;
    return dialogs.filter((d) => d.regions.some((r) => r.forcedOn));
  }

  /** _preload_textst_subpath: the clip read and decoded, the CLPI's fonts added, the character code set. */
  private async load(clipId: string, charCode: number): Promise<void> {
    this.loading?.abort.abort();
    const abort = new AbortController();
    const signal = abort.signal;
    this.loading = { clipId, charCode, abort };
    // a new clip replaces the one loaded before
    this.loaded?.renderer?.reset();
    this.loaded?.glyphs?.reset();
    this.loaded = null;

    const decoder = new TextStDecoder();
    let errors = 0;
    let glyphs: TextStGlyphs | null = null;
    let fonts = 0;
    try {
      const demux = new SubPathDemux(TEXTST_PID, (p) => decoder.push(p.payload));
      await this.host.readSubPathClip(clipId, signal, (bytes) => demux.push(bytes));
      demux.flush();
      const fontFiles = await this.host.clipFontFiles(clipId, signal);
      glyphs = await this.host.textStGlyphs();
      if (fontFiles.length === 0) errors++; // "no TextST renderer (missing fonts ?)"
      for (const fileId of fontFiles) {
        const bytes = await this.host.readAuxFont(fileId, signal);
        if (bytes && bytes.length > 0 && glyphs.addFont(bytes)) fonts++;
        else errors++;
      }
    } catch {
      errors++; // a failed read: nothing is drawn (an aborted load is dropped below)
    }
    if (signal.aborted) {
      glyphs?.reset();
      return;
    }
    this.loading = null;
    errors += decoder.errors;
    const style = decoder.style;
    // a style picked for another stream may not exist in this one: back to the stream's own
    if (this.userStyle !== null && this.userStyle >= (style?.userStyles.length ?? 0)) this.userStyle = null;
    let renderer: TextStRenderer | null = null;
    if (glyphs && style) {
      renderer = new TextStRenderer({ displayFlag: () => this.display, onOverlay: (op) => this.queue.push(op), glyphs, additions: this.host.additions });
      renderer.setDialogs(style, this.visibleDialogs(decoder.dialogs), charCode);
      renderer.selectUserStyle(this.userStyle);
    }
    this.loaded = { clipId, charCode, style, dialogs: decoder.dialogs, glyphs, fonts, errors, renderer };
    this.catchUp = true;
    this.timerInit = true;
    this.lastIndex = null;
    this.host.changed?.();
  }

  /** Applies queued overlay operations in order while their time (90 kHz clip time; negative: at once) has come. */
  private drain(now90: number): void {
    const q = this.queue;
    while (q.length > 0 && (q[0]!.pts < 0 || q[0]!.pts <= now90)) {
      const op = q.shift()!;
      if (op.cmd === 'draw') this.drawnSinceFlush = true;
      else if (op.cmd === 'flush' && this.drawnSinceFlush) {
        this.drawnSinceFlush = false;
        this.shownCount++;
      } else if (op.cmd === 'close') this.drawnSinceFlush = false;
      this.apply(op);
    }
  }
}
