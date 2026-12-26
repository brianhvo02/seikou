// SPDX-License-Identifier: LGPL-3.0-or-later
// A DVD's menus and navigation: the DVD virtual machine run over the disc's program chains, driving the player through
// the navigator port, with menu buttons from the NAV packs' highlight information. Original code from the public
// description of DVD-Video navigation (domains, program chains, cells, pre, post, cell and button commands, resume).
import type { DvdMenuUnit, Pgc } from '@seikou/dvd/ifo/pgc';
import type { DvdTitle } from '@seikou/dvd/ifo/tables';
import type { Vts } from '@seikou/dvd/ifo/vts';
import { dvdMenuId, dvdTitleCells, dvdTitleId, DVD_FIRST_PLAY_ID, type Dvd, type DvdStreamEntry, type DvdTitleCells } from '@seikou/dvd/model';
import type { DvdButton, DvdHighlight, Pci } from '@seikou/dvd/ps/nav';
import { GPRM_COUNT, SPRM_COUNT, type DvdPlayerSettings, type DvdRegisterSnapshot } from '@seikou/dvd/vm/registers';
import { DvdVm, type DvdDomain, type DvdLocation, type JumpTarget, type LinkTarget, type VmResult } from '@seikou/dvd/vm/vm';
import type { OverlayPlane, Rect } from '@seikou/pg';
import type { DiscModel } from '../disc/open-disc';
import { BdVk } from '../graphics/graphics-controller';
import { PSR, type RegisterFile } from '../hdmv/registers';
import { EMPTY_UO_MASK, type UoMask, type UoOp } from '../hdmv/uo-mask';
import type { DiscNavigator, IgUnit, NavigatorEvent, PlayAt, PlaybackPort } from './navigator';

/** What draws a DVD menu's button highlight: the subpicture control of the menu's subpicture. */
export interface DvdHighlighter {
  /** Recolours the shown subpicture inside `rect` (plane pixels) with `colors` (CLUT entries) and `contrast` (0-15); null takes it away. */
  highlight(rect: Rect | null, colors?: readonly number[], contrast?: readonly number[]): void;
}

/** What a `DvdNavigator` tells the player: the HDMV navigator's events, and a menu that can't run. */
export type DvdNavigatorEvent =
  | NavigatorEvent
  /** The disc's menus can't run (a command the VM refuses, or no menu soon after opening): the picker takes over. */
  | { readonly type: 'fallback'; readonly message: string };

/** What a `DvdNavigator` is built from. */
export interface DvdNavigatorDeps {
  /** The opened DVD: its IFO files (`dvd`) and its synthetic playlists. */
  readonly disc: DiscModel;
  /** The registers the player plays by: PSR1 (audio) and PSR2 (subpicture and its display flag). */
  readonly regs: RegisterFile;
  /** How the navigator drives playback. */
  readonly port: PlaybackPort;
  /** Receives every event. */
  emit(event: DvdNavigatorEvent): void;
  /** A monotonic clock in milliseconds: still times, the counters, the navigation timer and the menu deadline. */
  nowMs(): number;
  /** The subpicture control that draws the highlight, or null while there is none. */
  spu(): DvdHighlighter | null;
  /** The player settings the VM's system registers start from. */
  readonly settings?: DvdPlayerSettings;
  /** Whether the page is hidden: hidden time doesn't count toward the start-up deadline. */
  hidden?(): boolean;
  /**
   * Whether the player is opening a playlist or waiting for its bytes (loading, buffering, a NAS drive waking): that
   * time doesn't count toward the start-up deadline either; the hop limit still stops a program that loops.
   */
  waiting?(): boolean;
  /**
   * How long, in wall time while the page is visible, the disc may go from `start` with nothing played (the clock never
   * moved and no still held) before the picker takes over; 10 s. Once anything plays the deadline is met.
   */
  readonly menuTimeoutMs?: number;
}

/** A place's DVD program state: the title (SPRM 4) while in a title, else null, and the VM's registers. */
export interface DvdPlaceState {
  /** The disc's title number while a title plays, else null. */
  readonly title: number | null;
  /** The registers as `dvdRegistersToRecord` writes them. */
  readonly registers: Record<number, number>;
}

/** The PGC playing and where it lies in its playlist. */
interface Playing {
  readonly domain: DvdDomain;
  /** The title set (0 for the first-play PGC and the VMG menus). */
  readonly vts: number;
  /** The PGC number within its domain (0 for the first-play PGC). */
  readonly pgcn: number;
  readonly pgc: Pgc;
  /** The disc's title number and its number in the title set (a title's; kept from SPRM 4 and 5 in a menu). */
  readonly title: number;
  readonly vtsTitle: number;
  /** The playlist the PGC's cells play in and its cells, or null for a PGC without cells. */
  readonly playlistId: string | null;
  readonly cells: DvdTitleCells | null;
  /** The play items of this PGC within the playlist (a title playlist may hold several PGCs). */
  readonly firstItem: number;
  readonly lastItem: number;
  /** The play item presented now. */
  item: number;
  /** Play items whose cell ends were dealt with (their still, their cell command). */
  readonly cellsDone: Set<number>;
  /** The PGC's cells ran out: its post commands ran or are about to. */
  ended: boolean;
}

/** The menu buttons the last NAV pack with highlight information gave. */
interface Menu {
  readonly highlight: DvdHighlight;
  readonly buttons: readonly DvdButton[];
}

/** The DVD user operations (bit n of a PGC's or a VOBU's prohibition mask) and the player operations each forbids. */
const DVD_UOPS: ReadonlyArray<readonly [number, readonly UoOp[]]> = [
  [0, ['timeSearch']],
  [1, ['chapterSearch']],
  [2, ['titleSearch']],
  [3, ['stop']],
  [5, ['timeSearch', 'chapterSearch']],
  [6, ['skipBackToPreviousPoint']],
  [7, ['skipToNextPoint']],
  [8, ['forwardPlay']],
  [9, ['backwardPlay']],
  [10, ['menuCall']],
  [11, ['popupOn', 'popupOff']],
  [16, ['resume']],
  [17, ['moveUp', 'moveDown', 'moveLeft', 'moveRight', 'select', 'activate', 'selectAndActivate']],
  [18, ['stillOff']],
  [19, ['pauseOn']],
  [20, ['primaryAudioChange']],
  [21, ['pgChange', 'pgEnableDisable']],
  [22, ['angleChange']],
];

/** The menu space the page maps pointers into. */
const MENU_WIDTH = 1920;
const MENU_HEIGHT = 1080;
/** A still time that holds until the user acts. */
const STILL_FOREVER = 255;
/** CallSS commands the Menu and Title keys run: the title set's root menu and the VMG title menu, resuming at the call. */
const CALL_ROOT_MENU = Uint8Array.of(0x30, 0x08, 0, 0, 0, 0x83, 0, 0);
const CALL_TITLE_MENU = Uint8Array.of(0x30, 0x08, 0, 0, 0, 0x42, 0, 0);
/** The PGC starts allowed with nothing played in between before the program counts as looping. */
const HOP_LIMIT = 64;
/** The most wall time one tick may count toward the start-up deadline (a late tick, a machine that slept). */
const MAX_TICK_MS = 1000;
/** Visible time spent waiting for the disc's bytes before anything played, past which the program gives up. */
const WAIT_CEILING_MS = 60_000;
/** PSR2's display flag. */
const PG_DISPLAY = 0x80000000;

/**
 * The VM's registers as a place stores them: GPRM n at key n (0-15), counter mode at 16 + n (1 when a counter), SPRM n
 * at 32 + n; zeros are left out.
 * @internal
 */
export function dvdRegistersToRecord(snap: DvdRegisterSnapshot): Record<number, number> {
  const out: Record<number, number> = {};
  const put = (key: number, value: number): void => {
    if (value !== 0) out[key] = value;
  };
  snap.gprm.forEach((v, i) => put(i, v));
  snap.counter.forEach((c, i) => put(16 + i, c ? 1 : 0));
  snap.sprm.forEach((v, i) => put(32 + i, v));
  return out;
}

/** The registers a place stored with `dvdRegistersToRecord`. @internal */
export function dvdRegistersFromRecord(record: Readonly<Record<number, number>>): DvdRegisterSnapshot {
  const at = (key: number): number => record[key] ?? 0;
  return {
    gprm: Array.from({ length: GPRM_COUNT }, (_, i) => at(i)),
    counter: Array.from({ length: GPRM_COUNT }, (_, i) => at(16 + i) !== 0),
    sprm: Array.from({ length: SPRM_COUNT }, (_, i) => at(32 + i)),
  };
}

/**
 * Whether a DVD has a menu the Menu or Title key can call: a VMG title menu or a title set's root menu.
 * @internal
 */
export function dvdHasMenu(dvd: Dvd): boolean {
  const has = (units: readonly DvdMenuUnit[], type: string): boolean => units.some((u) => u.pgcs.some((p) => p.entry && p.menuType === type));
  return has(dvd.vmg.menuUnits, 'title') || dvd.titleSets.some((vts) => vts !== undefined && has(vts.menuUnits, 'root'));
}

/**
 * A DVD's navigator: owns the DVD virtual machine and plays the disc as its program chains say. It starts at the
 * first-play PGC; for each PGC it runs the pre commands, plays the PGC's cells (a title's cells in its `T<nn>` playlist,
 * a menu's in `M<lang>-<n>` or `V<vts>M<lang>-<n>`), runs each cell's command at its end and holds its still (for its
 * seconds, or until the user acts), then the post commands, and follows every link, jump and call through the player's
 * playback port. The NAV packs' PCI (`pushNav`, applied when the clock reaches it) give the menu buttons: the selected
 * one is highlighted through the menu's subpicture, the arrow keys, OK, a pointer and a tap move and activate them, and
 * an auto-action button fires on selection. The Menu key calls the title set's root menu (else the VMG title menu) and
 * the Title key the title menu, keeping where the title was for a resume. A command the VM refuses, a program that
 * goes through 64 program chains without playing anything, anything an entry point throws, or nothing played in 10 s
 * of visible wall time from the start sends `fallback`. Runs on the engine worker.
 */
export class DvdNavigator implements DiscNavigator {
  private readonly vm: DvdVm;
  private readonly dvd: Dvd;
  private cur: Playing | null = null;
  /** Bumped by every PGC start and by stop, so a playlist open that answers late is ignored. */
  private generation = 0;
  private menu: Menu | null = null;
  private selected = 0;
  /** The button the last pointer move was over. */
  private pointerButton: number | null = null;
  private menuShown = false;
  private navQueue: Array<{ readonly pci: Pci; readonly atUs: number }> = [];
  private still: { readonly until: number | null; readonly then: () => void } | null = null;
  private held = false;
  private maskValue: UoMask = EMPTY_UO_MASK;
  private pciOps = 0;
  private startedAt: number | null = null;
  /** Visible wall time since the start with nothing played yet, toward the start-up deadline. */
  private waitedMs = 0;
  /** Visible wall time the player spent waiting for the disc (loading, buffering) with nothing played yet. */
  private loadingMs = 0;
  private lastClockUs: number | null = null;
  /** Something has played (the clock moved or a still was held) since the start: the start-up deadline is met. */
  private played = false;
  /** PGC starts since playback last moved: a program going round chains that play nothing is stopped at HOP_LIMIT. */
  private hops = 0;
  private dead = false;
  private lastTickMs: number | null = null;
  /** The title's audio and subpicture choice (PSR1, PSR2), kept while a menu plays. */
  private titleStreams: { readonly psr1: number; readonly psr2: number };
  /** SPRM 1 and 2 when a title was last left (or at the start): a menu that changes them chose the title's streams. */
  private titleSprms: { readonly a: number; readonly s: number };
  /** Where a title was when a call left it, for a resume to the same time. */
  private resumeAt: { readonly playlistId: string; readonly at: PlayAt } | null = null;

  constructor(private readonly deps: DvdNavigatorDeps) {
    const dvd = deps.disc.dvd;
    if (!dvd) throw new Error('DvdNavigator needs a DVD');
    this.dvd = dvd;
    this.vm = new DvdVm(deps.settings ?? {});
    this.titleStreams = { psr1: deps.regs.psrRead(PSR.PRIMARY_AUDIO_ID), psr2: deps.regs.psrRead(PSR.PG_STREAM) };
    this.titleSprms = { a: this.vm.sprm(1), s: this.vm.sprm(2) };
  }

  /** Runs an entry point; anything it throws stops the program with a fallback to the picker, never an internal error. */
  private guard<T>(otherwise: T, fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      this.fail(`it failed: ${e instanceof Error ? e.message : String(e)}`);
      return otherwise;
    }
  }

  /** A DVD's highlight draws through its subpicture: no plane of its own. */
  get igPlane(): OverlayPlane | null {
    return null;
  }

  /** Always 0: a DVD has no IG stream. */
  get igErrors(): number {
    return 0;
  }

  /** The operations the PGC and the VOBU playing forbid. */
  get uoMask(): UoMask {
    return this.maskValue;
  }

  /** Always 0. */
  takeDrawCount(): number {
    return 0;
  }

  /** A DVD has no IG stream: ignored. */
  pushIg(_unit: IgUnit): void {}

  /** A seek: NAV packs queued from the old read position are dropped; the buttons stay until new ones arrive. */
  seekGraphics(): void {
    this.navQueue = [];
  }

  /** Starts the disc at its first-play PGC (or title 1 when the disc has none, or it falls through). */
  start(): void {
    this.guard(undefined, () => {
      this.startedAt = this.deps.nowMs();
      this.lastTickMs = this.startedAt;
      this.emitPopup();
      const fp = this.dvd.vmg.firstPlayPgc;
      if (!fp) {
        this.jump({ kind: 'title', title: 1 });
        return;
      }
      this.startPgc('fp', 0, 0, fp, {});
    });
  }

  /** Title `title` from its first chapter (JumpTT); 0 is the Menu key. False when the disc has no such title. */
  playTitle(title: number): boolean {
    return this.guard(false, () => {
      if (this.dead) return false;
      if (title === 0) return this.menuCall();
      if (!this.dvd.vmg.titles[title - 1]) return false;
      this.jump({ kind: 'title', title });
      return !this.dead;
    });
  }

  /**
   * The Menu key: a call of the title set's root menu from a title (resuming there later), or the VMG title menu when
   * the title set has none. False when neither exists.
   */
  menuCall(): boolean {
    return this.guard(false, () => {
      const vts = this.cur?.vts || this.vm.location.vts;
      if (vts > 0 && this.findMenu(vts, 'root') !== null) return this.runCall(CALL_ROOT_MENU);
      if (this.findMenu(0, 'title') !== null) return this.runCall(CALL_TITLE_MENU);
      return false;
    });
  }

  /** The Title key: a call of the VMG title menu, or the title set's root menu when the disc has no title menu. */
  titleMenu(): boolean {
    return this.guard(false, () => {
      if (this.findMenu(0, 'title') !== null) return this.runCall(CALL_TITLE_MENU);
      return this.menuCall();
    });
  }

  /** A remote key: the arrows move the selection, OK and the mouse activate, digits pick a button, Menu and Pop-up call menus. */
  userInput(key: number): number {
    return this.guard(-1, () => {
      if (this.dead) return -1;
      if (key === BdVk.ROOT_MENU) return this.titleMenu() ? 0 : -1;
      if (key === BdVk.POPUP) return this.menuCall() ? 0 : -1;
      const menu = this.menu;
      if (!menu) return -1;
      const button = menu.buttons[this.selected - 1];
      switch (key) {
        case BdVk.UP:
        case BdVk.DOWN:
        case BdVk.LEFT:
        case BdVk.RIGHT: {
          if (!button) return 0;
          const to = key === BdVk.UP ? button.up : key === BdVk.DOWN ? button.down : key === BdVk.LEFT ? button.left : button.right;
          if (to < 1 || to > menu.buttons.length || to === this.selected) return 0;
          this.select(to);
          if (menu.buttons[to - 1]!.autoAction) this.activate(to);
          return 1;
        }
        case BdVk.ENTER:
          if (!button) return 0;
          this.activate(this.selected);
          return 1;
        case BdVk.MOUSE_ACTIVATE:
          if (this.pointerButton === null) return 0;
          this.activate(this.pointerButton);
          return 1;
        default:
          if (key >= BdVk.D1 && key <= BdVk.D9 && key <= menu.buttons.length) {
            this.activate(key);
            return 1;
          }
          return 0;
      }
    });
  }

  /** Selects the button under (x, y) of the 1920×1080 menu space: -1 without a menu, 0 outside every button, 1 inside one. */
  mouseSelect(x: number, y: number): number {
    return this.guard(-1, () => {
      if (!this.menu || this.dead) return -1;
      const hit = this.hitTest(x, y);
      this.pointerButton = hit;
      if (hit === null) return 0;
      if (hit !== this.selected) this.select(hit);
      return 1;
    });
  }

  /** The button under (x, y) of the 1920×1080 menu space, or null. */
  hitTest(x: number, y: number): number | null {
    return this.guard(null, () => {
      const menu = this.menu;
      if (!menu) return null;
      const p = this.toPicture(x, y);
      if (!p) return null;
      const i = menu.buttons.findIndex((b) => p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1);
      return i >= 0 ? i + 1 : null;
    });
  }

  /** A NAV pack's PCI, read at playlist time `atUs`; it applies when the clock reaches it. */
  pushNav(pci: Pci, atUs: number): void {
    this.guard(undefined, () => {
      if (!this.cur || this.dead) return;
      this.navQueue.push({ pci, atUs });
    });
  }

  /**
   * Applies the NAV packs the clock reached, ends a timed still, counts time for the VM and watches the start-up
   * deadline: 10 s of visible wall time from the start with nothing played falls back to the picker.
   */
  tick(clockUs: number): void {
    this.guard(undefined, () => {
      if (this.dead) return;
      while (this.navQueue.length > 0 && this.navQueue[0]!.atUs <= clockUs) this.applyPci(this.navQueue.shift()!.pci);
      const now = this.deps.nowMs();
      const still = this.still;
      if (still && still.until !== null && now >= still.until) this.endStill();
      // playback moved: the deadline is met, and the program's hops start counting afresh
      if (this.held || (this.lastClockUs !== null && clockUs !== this.lastClockUs)) {
        this.played = true;
        this.hops = 0;
      }
      this.lastClockUs = clockUs;
      if (this.lastTickMs !== null && now > this.lastTickMs) {
        if (!this.played && !this.deps.hidden?.()) {
          const step = Math.min(MAX_TICK_MS, now - this.lastTickMs);
          // waiting for bytes doesn't use up the start-up deadline, but a wait that never ends has a ceiling of its own
          if (this.deps.waiting?.()) this.loadingMs += step;
          else this.waitedMs += step;
        }
        const result = this.vm.tick((now - this.lastTickMs) / 1000);
        this.lastTickMs = now;
        if (result) this.act(result);
      } else this.lastTickMs = now;
      const timeout = this.deps.menuTimeoutMs ?? 10_000;
      if (!this.dead && !this.played && this.startedAt !== null && this.waitedMs >= timeout) {
        this.fail(`nothing played within ${Math.round(timeout / 1000)} seconds`);
      } else if (!this.dead && !this.played && this.startedAt !== null && this.loadingMs >= WAIT_CEILING_MS) {
        this.fail(`the disc's files didn't arrive within ${WAIT_CEILING_MS / 1000} seconds`);
      }
    });
  }

  /**
   * The program waits on something of its own: a still it holds, or in a title the navigation timer (SPRM 9), which
   * sends it to another PGC when it runs out.
   */
  get waiting(): boolean {
    if (this.dead) return false;
    return this.still !== null || (this.cur?.domain === 'tt' && this.vm.location.domain === 'tt' && this.vm.sprm(9) > 0);
  }

  /** The player opened the playlist of the PGC starting: the play item it starts at is presented. */
  playlistStarted(playlistId: string, item: number): void {
    this.guard(undefined, () => {
      const cur = this.cur;
      if (!cur || cur.playlistId !== playlistId) return;
      cur.item = item;
      this.locate(item);
    });
  }

  /**
   * Presentation moved to play item `item`. Moving on from the item before runs that cell's command (once); moving past
   * the PGC's last cell into the next PGC of a title playlist ends the PGC.
   */
  playItemChanged(item: number): void {
    this.guard(undefined, () => {
      const cur = this.cur;
      if (!cur || cur.ended || this.dead) return;
      const prev = cur.item;
      cur.item = item;
      if (item === prev) return;
      if (item === prev + 1 && this.cellEnded(prev) === 'moved') return;
      if (item > cur.lastItem) {
        this.pgcCellsEnded();
        return;
      }
      this.locate(item);
    });
  }

  /** Presentation passed a mark: the chapter registers follow the play item. */
  markReached(item: number, _clipPkt: number): void {
    this.guard(undefined, () => {
      if (this.cur && !this.cur.ended) this.locate(item);
    });
  }

  /** A user seek landed in play item `item`. */
  seeked(item: number, _clipTime45: number): void {
    this.guard(undefined, () => {
      const cur = this.cur;
      if (!cur || cur.ended) return;
      cur.item = item;
      this.locate(item);
    });
  }

  /** The playlist ended: the last cell's command, the PGC's still and its post commands. */
  playlistEnded(): void {
    this.guard(undefined, () => {
      const cur = this.cur;
      if (!cur || cur.ended || this.dead) return;
      if (this.cellEnded(cur.item) === 'moved') return;
      if (this.cur === cur && !cur.ended && !this.still) this.pgcCellsEnded();
    });
  }

  /** A still cell reached its end: held for its still time (forever for 255), then its cell command runs. */
  playItemEnded(item: number): void {
    this.guard(undefined, () => {
      const cur = this.cur;
      if (!cur || cur.ended || this.dead || cur.cellsDone.has(item) || this.still) return;
      const cell = cur.cells?.cells[item]?.cell;
      if (!cell || cell.stillTime === 0) return;
      this.holdStill(cell.stillTime, () => {
        if (this.cur === cur) this.cellEnded(item);
      });
    });
  }

  /** Whether the disc forbids `op` now. */
  isMasked(op: UoOp): boolean {
    return this.maskValue.has(op);
  }

  /**
   * The disc closed or a title was picked from the picker: the program stops and its highlight goes. Stopped outside
   * a title (a menu showing), the title's audio and subpicture choice comes back, so what plays next doesn't take the
   * menu's subpicture stream.
   */
  stop(): void {
    if (this.cur && this.cur.domain !== 'tt') {
      this.deps.regs.psrWrite(PSR.PRIMARY_AUDIO_ID, this.titleStreams.psr1);
      this.deps.regs.psrWrite(PSR.PG_STREAM, this.titleStreams.psr2);
    }
    this.generation++;
    this.dead = true;
    this.still = null;
    this.held = false;
    this.navQueue = [];
    this.cur = null;
    this.clearMenu();
  }

  /** A DVD has no quality levels: nothing changes. */
  replaceDisc(_disc: DiscModel): void {}

  /** What a place stores: the title while one plays, and the VM's registers. */
  placeState(): DvdPlaceState {
    this.syncVmFromStreams();
    const inTitle = this.cur?.domain === 'tt';
    return { title: inTitle ? this.vm.sprm(4) : null, registers: dvdRegistersToRecord(this.vm.snapshot().registers) };
  }

  /**
   * Resumes title `title` at `at` of its playlist with a place's registers: the PGC playing there starts without its
   * pre commands, and at its end the program goes on. False, changing nothing, when the title or the item doesn't resolve.
   */
  resumeTitle(title: number, at: PlayAt, registers: Readonly<Record<number, number>>): boolean {
    return this.guard(false, () => {
      const t = this.dvd.vmg.titles[title - 1];
      const playlistId = dvdTitleId(title);
      const cells = dvdTitleCells(this.dvd, playlistId);
      const vts = t ? this.dvd.titleSets[t.vtsNumber - 1] : undefined;
      const cell = cells?.cells[at.item ?? 0];
      if (!t || !vts || !cells || !cell) return false;
      const pgc = vts.pgcs[cell.pgcn - 1]?.pgc;
      if (!pgc) return false;
      const snap = this.vm.snapshot();
      this.vm.load({ ...snap, registers: dvdRegistersFromRecord(registers) });
      // the place's tracks (PSR1, PSR2) win over the SPRM 1 and 2 it saved: they are the same choice, or older
      this.titleSprms = { a: this.vm.sprm(1), s: this.vm.sprm(2) };
      this.startedAt = this.deps.nowMs();
      this.lastTickMs = this.startedAt;
      this.emitPopup();
      this.startPgc('tt', t.vtsNumber, cell.pgcn, pgc, { title, vtsTitle: t.vtsTitleNumber, at, runPre: false });
      return true;
    });
  }

  // ---- program chains ----

  /**
   * Starts PGC `pgcn` of a domain: the location for the VM, the streams for the domain, the pre commands (unless
   * `runPre` is false), then its cells from `cell` (1-based) or `at`, or its post commands when it has none.
   */
  private startPgc(
    domain: DvdDomain,
    vts: number,
    pgcn: number,
    pgc: Pgc,
    opts: { readonly cell?: number; readonly at?: PlayAt; readonly runPre?: boolean; readonly title?: number; readonly vtsTitle?: number; readonly language?: string },
  ): void {
    if (this.dead) return;
    if (++this.hops > HOP_LIMIT) {
      this.fail(`it went through ${HOP_LIMIT} program chains without playing anything`);
      return;
    }
    const gen = ++this.generation;
    const prevDomain = this.cur?.domain ?? null;
    // the title's own choice into SPRM 1 and 2 before another chain (a menu) can read or change them
    this.syncVmFromStreams();
    this.releaseStill();
    this.navQueue = [];
    this.clearMenu();
    const title = opts.title ?? this.vm.sprm(4);
    const vtsTitle = opts.vtsTitle ?? this.vm.sprm(5);
    const { playlistId, cells } = this.playlistOf(domain, vts, pgcn, title, opts.language);
    let firstItem = 0;
    let lastItem = -1;
    if (cells) {
      const own = cells.cells.map((c, i) => ({ c, i })).filter(({ c }) => c.pgcn === pgcn);
      firstItem = own[0]?.i ?? 0;
      lastItem = own.at(-1)?.i ?? -1;
    }
    const cur: Playing = { domain, vts, pgcn, pgc, title, vtsTitle, playlistId: lastItem >= 0 ? playlistId : null, cells: lastItem >= 0 ? cells : null, firstItem, lastItem, item: firstItem, cellsDone: new Set(), ended: false };
    this.cur = cur;
    this.pciOps = 0;
    this.updateMask();
    let item = firstItem;
    if (opts.cell !== undefined && cur.cells) {
      const found = cur.cells.cells.findIndex((c) => c.pgcn === pgcn && c.cellIndex >= opts.cell! - 1);
      item = found >= 0 ? found : firstItem;
    }
    cur.item = opts.at?.item ?? item;
    this.locate(cur.item);
    this.streamsFor(prevDomain, cur);
    if (opts.runPre !== false) {
      const result = this.runCommands(pgc.preCommands, 0);
      if (this.cur !== cur || this.dead) return;
      if (result.kind !== 'next') {
        this.act(result);
        return;
      }
    }
    if (!cur.playlistId) {
      this.pgcCellsEnded();
      return;
    }
    const at: PlayAt = opts.at ?? { item };
    this.deps.port.playPlaylist(cur.playlistId, at).then(
      (ok) => {
        if (!ok && gen === this.generation) this.fail(`its playlist ${cur.playlistId} could not play`);
      },
      () => undefined,
    );
  }

  /** The playlist a PGC's cells play in. */
  private playlistOf(domain: DvdDomain, vts: number, pgcn: number, title: number, language: string | undefined): { playlistId: string; cells: DvdTitleCells | null } {
    let playlistId: string;
    if (domain === 'fp') playlistId = DVD_FIRST_PLAY_ID;
    else if (domain === 'tt') playlistId = dvdTitleId(title);
    else playlistId = dvdMenuId(domain === 'vmgm' ? 0 : vts, language ?? this.menuUnit(domain === 'vmgm' ? 0 : vts)?.language ?? '', pgcn);
    return { playlistId, cells: this.deps.disc.playlists.has(playlistId) ? dvdTitleCells(this.dvd, playlistId) : null };
  }

  /**
   * The streams the player plays by for the domain: a menu shows its subpicture stream 1 (its buttons). Leaving a title
   * keeps the title's audio and subpicture choice (PSR1, PSR2) and the VM's SPRM 1 and 2; coming back to a title
   * restores the choice, then takes the VM's where a command changed SPRM 1 or 2 meanwhile (a disc's audio or
   * subtitle setup menu).
   */
  private streamsFor(prev: DvdDomain | null, cur: Playing): void {
    const regs = this.deps.regs;
    if (prev === 'tt' && cur.domain !== 'tt') {
      this.titleStreams = { psr1: regs.psrRead(PSR.PRIMARY_AUDIO_ID), psr2: regs.psrRead(PSR.PG_STREAM) };
      this.titleSprms = { a: this.vm.sprm(1), s: this.vm.sprm(2) };
    }
    if (cur.domain === 'tt') {
      if (prev !== 'tt') {
        regs.psrWrite(PSR.PRIMARY_AUDIO_ID, this.titleStreams.psr1);
        regs.psrWrite(PSR.PG_STREAM, this.titleStreams.psr2);
        this.syncStreamsFromVm(this.titleSprms);
      }
      return;
    }
    const pg = cur.cells?.cells.length ? this.deps.disc.playlists.get(cur.playlistId!)?.playItems[0]?.stn.pg : undefined;
    if (pg && pg.length > 0) regs.psrWrite(PSR.PG_STREAM, (PG_DISPLAY | 1) >>> 0);
  }

  /** The VM's SPRM 1 and 2 as PSR1 and PSR2, by the stream table's DVD stream numbers, after a command changed them. */
  private syncStreamsFromVm(before: { readonly a: number; readonly s: number }): void {
    const cur = this.cur;
    if (!cur || cur.domain !== 'tt' || !cur.playlistId) return;
    const stn = this.deps.disc.playlists.get(cur.playlistId)?.playItems[cur.item]?.stn;
    if (!stn) return;
    const a = this.vm.sprm(1);
    if (a !== before.a) {
      const i = stn.audio.findIndex((e) => (e as DvdStreamEntry).dvdStream === a);
      if (i >= 0) this.deps.regs.psrWrite(PSR.PRIMARY_AUDIO_ID, i + 1);
    }
    const s = this.vm.sprm(2);
    if (s !== before.s) {
      const i = stn.pg.findIndex((e) => (e as DvdStreamEntry).dvdStream === (s & 0x3f));
      const display = (s & 0x40) !== 0 ? PG_DISPLAY : 0;
      if (i >= 0) this.deps.regs.psrWrite(PSR.PG_STREAM, (display | (i + 1)) >>> 0);
      else this.deps.regs.psrWriteBits(PSR.PG_STREAM, display, PG_DISPLAY);
    }
  }

  /**
   * The viewer's audio and subpicture choice (PSR1, PSR2) into the VM's SPRM 1 and 2, by the stream table's DVD stream
   * numbers, while a title plays: before commands run (a disc's setup menu reads them) and before a place is read. A
   * choice the table doesn't hold leaves the register as it was; the subpicture's display flag is SPRM 2's bit 6.
   */
  private syncVmFromStreams(): void {
    const cur = this.cur;
    if (!cur || cur.domain !== 'tt' || !cur.playlistId) return;
    const stn = this.deps.disc.playlists.get(cur.playlistId)?.playItems[cur.item]?.stn;
    if (!stn) return;
    const regs = this.deps.regs;
    const audio = stn.audio[regs.psrRead(PSR.PRIMARY_AUDIO_ID) - 1] as DvdStreamEntry | undefined;
    if (audio?.dvdStream !== undefined) this.vm.setSprm(1, audio.dvdStream);
    const psr2 = regs.psrRead(PSR.PG_STREAM);
    const shown = (psr2 & PG_DISPLAY) !== 0 ? 0x40 : 0;
    const pg = stn.pg[(psr2 & 0xfff) - 1] as DvdStreamEntry | undefined;
    const stream = pg?.dvdStream !== undefined ? pg.dvdStream : this.vm.sprm(2) & 0x3f;
    this.vm.setSprm(2, stream | shown);
  }

  /** Tells the VM where play item `item` of the PGC playing is. */
  private locate(item: number): void {
    const cur = this.cur;
    if (!cur) return;
    const c = cur.cells?.cells[item];
    const cell = c && c.pgcn === cur.pgcn ? c.cellIndex + 1 : 1;
    let program = 1;
    cur.pgc.programs.forEach((entry, i) => {
      if (entry <= cell) program = i + 1;
    });
    let chapter = program;
    if (cur.domain === 'tt') {
      const ptts = this.dvd.titleSets[cur.vts - 1]?.titles[cur.vtsTitle - 1] ?? [];
      const k = ptts.findIndex((p) => p.pgcn === cur.pgcn && p.pgn === program);
      if (k >= 0) chapter = k + 1;
    }
    const location: DvdLocation = {
      domain: cur.domain,
      vts: cur.vts,
      title: cur.title,
      vtsTitle: cur.vtsTitle,
      pgc: cur.pgcn,
      program,
      cell,
      chapter,
      nextPgc: cur.pgc.nextPgc,
      prevPgc: cur.pgc.prevPgc,
      goUpPgc: cur.pgc.goUpPgc,
    };
    this.vm.setLocation(location);
  }

  /** Item `item`'s cell ended: its command runs once. 'moved' when the command took the program elsewhere. */
  private cellEnded(item: number): 'moved' | 'on' {
    const cur = this.cur;
    if (!cur || cur.cellsDone.has(item)) return 'on';
    cur.cellsDone.add(item);
    const c = cur.cells?.cells[item];
    if (!c || c.pgcn !== cur.pgcn || c.cell.cellCommand === 0) return 'on';
    const result = this.runCommands(cur.pgc.cellCommands, c.cell.cellCommand - 1, 1);
    if (result.kind === 'next') return 'on';
    this.act(result);
    return 'moved';
  }

  /** The PGC's cells ran out: its still, then its post commands, then its next PGC, else playback stops. */
  private pgcCellsEnded(): void {
    const cur = this.cur;
    if (!cur || cur.ended || this.dead) return;
    cur.ended = true;
    const post = (): void => {
      if (this.cur !== cur || this.dead) return;
      const result = this.runCommands(cur.pgc.postCommands, 0);
      if (this.cur !== cur || this.dead) return;
      if (result.kind !== 'next') {
        this.act(result);
        return;
      }
      if (cur.pgc.nextPgc > 0) this.link({ kind: 'pgc', pgc: cur.pgc.nextPgc });
      else if (cur.domain === 'fp') this.jump({ kind: 'title', title: 1 });
      else this.exit();
    };
    if (cur.pgc.stillTime > 0) this.holdStill(cur.pgc.stillTime, post);
    else post();
  }

  /** Runs `count` commands of `list` from `start` (all to the end when absent), keeping the streams in step. */
  private runCommands(list: readonly Uint8Array[], start: number, count?: number): VmResult {
    this.syncVmFromStreams();
    const before = { a: this.vm.sprm(1), s: this.vm.sprm(2) };
    const result = this.vm.run(count === undefined ? list : list.slice(start, start + count), count === undefined ? start : 0);
    this.syncStreamsFromVm(before);
    return result;
  }

  /** Acts on where a command list sent the program. */
  private act(result: VmResult): void {
    if (this.dead) return;
    switch (result.kind) {
      case 'next':
        return;
      case 'error':
        this.fail(`its program stopped: ${result.message}`);
        return;
      case 'exit':
        this.exit();
        return;
      case 'link':
        this.link(result.target);
        return;
      default:
        this.jump(result.target);
    }
  }

  /** A link within the domain playing. */
  private link(target: LinkTarget): void {
    const cur = this.cur;
    if (!cur) return;
    switch (target.kind) {
      case 'cell':
      case 'program': {
        const cell = target.kind === 'cell' ? target.cell : cur.pgc.programs[target.program - 1];
        if (cell === undefined || cell < 1 || cell > cur.pgc.cells.length) {
          // past the PGC's last cell or program: its post commands
          cur.ended = false;
          this.pgcCellsEnded();
          return;
        }
        this.startPgc(cur.domain, cur.vts, cur.pgcn, cur.pgc, { cell, runPre: false, title: cur.title, vtsTitle: cur.vtsTitle });
        return;
      }
      case 'pgc':
        this.playPgcInDomain(cur.domain, cur.vts, target.pgc);
        return;
      case 'ptt': {
        if (cur.domain !== 'tt') return;
        this.playPtt(cur.vts, cur.vtsTitle, target.ptt);
        return;
      }
      case 'tail':
        cur.ended = false;
        this.releaseStill();
        this.pgcCellsEnded();
        return;
      case 'resume':
        this.resume();
        return;
    }
  }

  /** PGC `pgcn` of the domain playing, from its pre commands. */
  private playPgcInDomain(domain: DvdDomain, vts: number, pgcn: number): void {
    if (domain === 'tt') {
      const set = this.dvd.titleSets[vts - 1];
      const entry = set?.pgcs[pgcn - 1];
      if (!set || !entry) return this.fail(`it links to title PGC ${pgcn}, which title set ${vts} lacks`);
      const vtsTitle = entry.titleNumber || this.cur?.vtsTitle || 1;
      const title = this.titleNumberOf(vts, vtsTitle) ?? this.vm.sprm(4);
      this.startPgc('tt', vts, pgcn, entry.pgc, { title, vtsTitle });
      return;
    }
    if (domain === 'fp') {
      const fp = this.dvd.vmg.firstPlayPgc;
      if (fp) this.startPgc('fp', 0, 0, fp, {});
      return;
    }
    const unit = this.menuUnit(domain === 'vmgm' ? 0 : vts);
    const pgc = unit?.pgcs[pgcn - 1]?.pgc;
    if (!unit || !pgc) return this.fail(`it links to menu PGC ${pgcn}, which the disc lacks`);
    this.startPgc(domain, domain === 'vmgm' ? 0 : vts, pgcn, pgc, { language: unit.language });
  }

  /** Chapter `ptt` of VTS title `vtsTitle` in title set `vts`. */
  private playPtt(vts: number, vtsTitle: number, ptt: number): void {
    const set = this.dvd.titleSets[vts - 1];
    const p = set?.titles[vtsTitle - 1]?.[ptt - 1];
    const pgc = p ? set?.pgcs[p.pgcn - 1]?.pgc : undefined;
    if (!set || !p || !pgc) return this.fail(`it plays chapter ${ptt} of a title the disc lacks`);
    const title = this.titleNumberOf(vts, vtsTitle) ?? this.vm.sprm(4);
    const runPre = this.cur?.domain !== 'tt' || this.cur.pgcn !== p.pgcn;
    this.startPgc('tt', vts, p.pgcn, pgc, { title, vtsTitle, cell: pgc.programs[p.pgn - 1] ?? 1, runPre });
  }

  /** The disc's title number of VTS title `vtsTitle` in title set `vts`. */
  private titleNumberOf(vts: number, vtsTitle: number): number | null {
    const i = this.dvd.vmg.titles.findIndex((t: DvdTitle) => t.vtsNumber === vts && t.vtsTitleNumber === vtsTitle);
    return i >= 0 ? i + 1 : null;
  }

  /** A jump or call to another domain. */
  private jump(target: JumpTarget): void {
    switch (target.kind) {
      case 'title': {
        const t = this.dvd.vmg.titles[target.title - 1];
        if (!t) return this.fail(`it jumps to title ${target.title}, which the disc lacks`);
        this.playPtt(t.vtsNumber, t.vtsTitleNumber, 1);
        return;
      }
      case 'vtsTitle':
        this.playPtt(this.vm.location.vts || this.cur?.vts || 1, target.vtsTitle, 1);
        return;
      case 'vtsPtt':
        this.playPtt(this.vm.location.vts || this.cur?.vts || 1, target.vtsTitle, target.ptt);
        return;
      case 'call': {
        const cur = this.cur;
        // a call from a title keeps where it was, for a resume at the same time
        if (cur?.domain === 'tt' && cur.playlistId) {
          const t45 = this.deps.port.currentClipTime45();
          this.resumeAt = { playlistId: cur.playlistId, at: t45 === undefined ? { item: cur.item } : { item: cur.item, clipTime45: t45 } };
        }
        this.jump(target.to);
        return;
      }
      case 'firstPlay': {
        const fp = this.dvd.vmg.firstPlayPgc;
        if (!fp) return this.jump({ kind: 'title', title: 1 });
        this.startPgc('fp', 0, 0, fp, {});
        return;
      }
      case 'vmgPgc':
        this.playPgcInDomain('vmgm', 0, target.pgc);
        return;
      case 'vmgMenu': {
        const n = this.findMenu(0, target.menu);
        if (n === null) return this.fail(`it calls the ${target.menu} menu, which the disc lacks`);
        this.playPgcInDomain('vmgm', 0, n);
        return;
      }
      case 'vtsMenu': {
        const vts = target.vts || this.vm.location.vts || this.cur?.vts || 1;
        const n = this.findMenu(vts, target.menu);
        if (n === null) return this.fail(`it calls the ${target.menu} menu of title set ${vts}, which the disc lacks`);
        this.playPgcInDomain('vtsm', vts, n);
        return;
      }
    }
  }

  /** RSM: back to the title the VM restored, at the cell it names or where the call left it. */
  private resume(): void {
    const r = this.vm.resume;
    if (!r) return;
    const loc = r.location;
    const set = this.dvd.titleSets[loc.vts - 1];
    const pgc = set?.pgcs[loc.pgc - 1]?.pgc;
    if (!set || !pgc) return this.fail('it resumes a title the disc lacks');
    const title = loc.title || (this.titleNumberOf(loc.vts, loc.vtsTitle) ?? 1);
    const saved = this.resumeAt;
    if (r.resumeCell === 0 && saved && saved.playlistId === dvdTitleId(title)) {
      this.startPgc('tt', loc.vts, loc.pgc, pgc, { title, vtsTitle: loc.vtsTitle, at: saved.at, runPre: false });
      return;
    }
    this.startPgc('tt', loc.vts, loc.pgc, pgc, { title, vtsTitle: loc.vtsTitle, cell: r.resumeCell || loc.cell || 1, runPre: false });
  }

  /** Runs one of the CallSS commands the Menu and Title keys stand for. */
  private runCall(command: Uint8Array): boolean {
    if (this.dead) return false;
    const result = this.vm.run([command], 0);
    if (result.kind !== 'jump') return false;
    this.act(result);
    return !this.dead;
  }

  /** The PGC number of the entry PGC of menu type `menu` in a domain's menu language unit (`vts` 0 for the VMG), or null. */
  private findMenu(vts: number, menu: string): number | null {
    const unit = this.menuUnit(vts);
    const i = unit?.pgcs.findIndex((p) => p.entry && p.menuType === menu) ?? -1;
    return i >= 0 ? i + 1 : null;
  }

  /** A domain's menu language unit for the menu language (SPRM 0), else its first. */
  private menuUnit(vts: number): DvdMenuUnit | null {
    const domain: { readonly menuUnits: readonly DvdMenuUnit[] } | undefined = vts === 0 ? this.dvd.vmg : (this.dvd.titleSets[vts - 1] as Vts | undefined);
    const units = domain?.menuUnits ?? [];
    const code = this.vm.sprm(0);
    const language = String.fromCharCode(code >> 8, code & 0xff).toLowerCase();
    return units.find((u) => u.language === language) ?? units[0] ?? null;
  }

  /** Exit, or a PGC that ends with nowhere to go: playback stops. */
  private exit(): void {
    this.generation++;
    this.releaseStill();
    this.clearMenu();
    this.cur = null;
    this.deps.port.stopPlaylist();
  }

  /** The menus can't go on: nothing more runs, and the player is told to fall back to the picker. */
  private fail(why: string): void {
    if (this.dead) return;
    try {
      this.stop();
    } catch {
      // what failed may fail again as the highlight goes: the program is stopped all the same
    }
    this.deps.emit({ type: 'fallback', message: `This DVD's menus couldn't run (${why}). Choose a title to play.` });
  }

  // ---- stills ----

  /** Holds the picture for `seconds` (255: until the user acts), then runs `then`. */
  private holdStill(seconds: number, then: () => void): void {
    this.still = { until: seconds === STILL_FOREVER ? null : this.deps.nowMs() + seconds * 1000, then };
    this.setHold(true);
  }

  /** A timed still ran out: playback goes on. */
  private endStill(): void {
    const still = this.still;
    if (!still) return;
    this.still = null;
    this.setHold(false);
    still.then();
  }

  /** Lets go of a still without running what was to follow it (the program moved on). */
  private releaseStill(): void {
    this.still = null;
    this.setHold(false);
  }

  private setHold(on: boolean): void {
    if (on === this.held) return;
    this.held = on;
    this.deps.port.hold(on);
  }

  // ---- buttons ----

  /** A NAV pack's highlight information: new buttons, the same ones, or none. */
  private applyPci(pci: Pci): void {
    this.pciOps = pci.prohibitedOps;
    this.updateMask();
    const hl = pci.highlight;
    if (hl.status === 'none' || hl.buttons.length === 0) {
      if (this.menu) this.clearMenu();
      return;
    }
    if (hl.status === 'same' && this.menu) return;
    const menu: Menu = { highlight: hl, buttons: hl.buttons };
    this.menu = menu;
    let selected = this.vm.sprm(8) >> 10;
    if (hl.forcedSelect >= 1 && hl.forcedSelect <= menu.buttons.length) selected = hl.forcedSelect;
    if (selected < 1 || selected > menu.buttons.length) selected = 1;
    if (!this.menuShown) {
      this.menuShown = true;
      this.deps.emit({ type: 'menu', active: true });
    }
    this.select(selected);
    if (hl.forcedAction >= 1 && hl.forcedAction <= menu.buttons.length) this.activate(hl.forcedAction);
  }

  /** Selects button `n` (SPRM 8) and draws its highlight. */
  private select(n: number): void {
    this.selected = n;
    this.vm.setSprm(8, n << 10);
    this.drawHighlight('select');
  }

  /** Activates button `n`: its highlight in the action colours, then its command. */
  private activate(n: number): void {
    const menu = this.menu;
    const button = menu?.buttons[n - 1];
    if (!menu || !button) return;
    this.select(n);
    this.drawHighlight('action');
    const result = this.runCommands([button.command], 0);
    if (!this.dead && result.kind !== 'next') this.act(result);
  }

  private drawHighlight(state: 'select' | 'action'): void {
    const menu = this.menu;
    const button = menu?.buttons[this.selected - 1];
    const spu = this.deps.spu();
    if (!menu || !button || !spu) return;
    const group = menu.highlight.colours[Math.max(0, button.colourGroup - 1)];
    const colours = group ? group[state] : null;
    const rect: Rect = { x: button.x0, y: button.y0, w: button.x1 - button.x0 + 1, h: button.y1 - button.y0 + 1 };
    spu.highlight(rect, colours?.colours ?? [], colours?.contrasts ?? []);
  }

  /** The buttons go: the highlight is taken away and the menu reported closed. */
  private clearMenu(): void {
    this.menu = null;
    this.pointerButton = null;
    this.deps.spu()?.highlight(null);
    if (this.menuShown) {
      this.menuShown = false;
      this.deps.emit({ type: 'menu', active: false });
    }
  }

  /** A point of the 1920×1080 menu space on the picture (720 wide), as the compositor fits the picture's display rectangle. */
  private toPicture(x: number, y: number): { x: number; y: number } | null {
    const video = this.cur?.cells?.attributes.video;
    const height = video?.system === 'pal' ? 576 : 480;
    // a 4:3 picture shows pillarboxed in the 16:9 menu space
    const width = video?.aspect === '4:3' ? (MENU_HEIGHT * 4) / 3 : MENU_WIDTH;
    const left = (MENU_WIDTH - width) / 2;
    if (x < left || x >= left + width || y < 0 || y >= MENU_HEIGHT) return null;
    return { x: Math.floor(((x - left) * 720) / width), y: Math.floor((y * height) / MENU_HEIGHT) };
  }

  // ---- user operations ----

  private updateMask(): void {
    const bits = ((this.cur?.pgc.prohibitedOps ?? 0) | this.pciOps) >>> 0;
    const ops = new Set<UoOp>();
    for (const [bit, names] of DVD_UOPS) if (bits & (1 << bit)) for (const op of names) ops.add(op);
    if (ops.size === this.maskValue.size && [...ops].every((op) => this.maskValue.has(op))) return;
    this.maskValue = ops;
    this.deps.emit({ type: 'uoMask', mask: ops });
  }

  /** Tells the player whether the Pop-up key has a menu to call. */
  private emitPopup(): void {
    this.deps.emit({ type: 'popup', available: dvdHasMenu(this.dvd) });
  }
}
