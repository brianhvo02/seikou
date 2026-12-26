// SPDX-License-Identifier: LGPL-3.0-or-later
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { SEEK_SETTLE_MS, popupOperation, seekSettled } from '../../src/ui/transport-model';
import type { NativeEngine } from './engine-host';
import type { Host } from './host';
import type { KeyPhase } from './playback';
import { barMayHide, type TransportView } from './player-bar';
import type { Action } from './view-state';

/** A button of the remote that has a press and a release of its own; Back is only ever pressed. */
export type ActionKey = Extract<Action, { do: 'key' }>['key'];

/** What the controls over the film ask for, apart from the keys and the choices of a track or a level. */
export type TransportAction = Extract<
  Action,
  { do: 'scrub' | 'seek' | 'endScrub' | 'skipChapter' | 'chapter' | 'panel' | 'popup' | 'topMenu' | 'hideControls' | 'stop' | 'keepPlaying' }
>;

/** What the transport works on, and whom it tells. */
export interface TransportDeps {
  readonly controller: Pick<
    PlayerController,
    'getSnapshot' | 'play' | 'pause' | 'seek' | 'fastForward' | 'rewind' | 'nextChapter' | 'prevChapter' | 'menuKey' | 'menuCall' | 'isMasked' | 'allow'
  >;
  readonly engine: Pick<NativeEngine, 'held' | 'hold' | 'release' | 'drawHeld'>;
  readonly host: Pick<Host, 'now' | 'setTimer' | 'clearTimer'>;
  /** Resolves once every command sent so far was carried out. */
  readonly settled: () => Promise<void>;
  /** Something played or a menu was up since the disc opened. */
  readonly begun: () => boolean;
  /** Something the view shows has changed. */
  readonly changed: () => void;
  readonly say: (message: string) => void;
  /** Takes away what was said: a refused pause is a pause here. */
  readonly hush: () => void;
  readonly stop: () => void;
}

/** What is said when Select is held on a disc that has no pop-up menu at that moment. */
export const NO_POPUP_MESSAGE = 'There is no pop-up menu here.';

/** How far a tap of Left or Right goes (µs). */
export const SKIP_US = 10_000_000;
/** A marker nobody moves is given up after this long (ms). */
export const MARK_MS = 5000;
/** While Left or Right is held, the scan goes to its next speed this often (ms); the speeds are the engine's. */
export const SCAN_STEP_MS = 2000;

/** A scan that was asked for, from the hold of its key until the engine has ended it. */
interface Scan {
  readonly key: 'left' | 'right';
  /** Whether the film plays on afterwards. */
  playing: boolean;
  /** Its key was let go, or something came up: it ends as soon as the engine has carried out what was sent. */
  over: boolean;
  /** The quality began to change before the player told of the scan, which the change ends with the film paused. */
  cut: boolean;
  /** The timer of its next speed. */
  timer: unknown;
}

/** A seek that was sent. It is over once the player has started its read and buffers no more, or has buffered too long. */
interface Seek {
  readonly targetUs: number;
  /** When the player had carried it out; null until then. */
  answeredMs: number | null;
}

/** Whether a menu of the disc is up: one of its own, or what its Java program draws. */
export const menuUp = (s: Pick<PlayerSnapshot, 'menuActive' | 'bdjMenuVisible'>): boolean => s.menuActive || s.bdjMenuVisible;

/** Whose a key is: the topmost of what is up. While the disc is still `opening` it is nobody's. */
type Place = 'opening' | 'ask' | 'menu' | 'panel' | 'bar' | 'film';

/**
 * What is up over a disc that plays, and what the remote's keys mean then. A menu of the disc has the arrows and Select
 * to itself, as they go down. Over the film, Select, Left and Right have two meanings, a tap and a hold, so a tap acts as
 * the key comes up. A key belongs to what its press began: whatever comes up over the film takes the presses under way
 * with it, so that no release reaches a menu, the panel or the question.
 */
export class Transport {
  private bar = false;
  private panel: TransportView['panel'] = null;
  private ask = false;
  /** The keys that went down over the film and have not come up, and whether each has become a hold. */
  private readonly presses = new Map<ActionKey, { held: boolean }>();
  /** The viewer opened the pop-up menu, so Back closes it. */
  private popupAsked = false;
  /** Where the marker under the thumb stands, and the timer that gives it up. */
  private markUs: number | null = null;
  private markTimer: unknown;
  /** The seek last sent, until the film is where it goes, and the timer that no longer waits for that. */
  private sent: Seek | null = null;
  private sentTimer: unknown;
  /** Where to go once that seek is over: each reads the disc, so there is one at a time. */
  private nextUs: number | null = null;
  /** The scan under way. Nothing else moves the film until it has ended. */
  private scan: Scan | null = null;
  /** The last snapshot with no switch of the quality under way: what the viewer sees until it is over. */
  private before: PlayerSnapshot | null = null;
  /** What Play/Pause asked for during such a switch, until the player has done it: it comes to that after the switch. */
  private wish: { readonly paused: boolean } | null = null;
  /** What the last snapshot was read for, so that a menu's end and another playlist are noticed. */
  private seen = { menuUp: false, playlist: null as string | null };
  /** The view as last told of. */
  private told: string;
  private disposed = false;

  constructor(private readonly deps: TransportDeps) {
    this.told = JSON.stringify(this.view);
  }

  /** What the bar and the panel are built from. */
  get view(): TransportView {
    return {
      bar: this.bar,
      panel: this.panel,
      ask: this.ask,
      markUs: this.markUs,
      aimUs: this.nextUs ?? this.sent?.targetUs ?? null,
      pressed: [...this.presses.values()].some((p) => p.held),
    };
  }

  /**
   * What the viewer sees of the player while the quality changes: the last snapshot from before, without a scan the
   * change ended. Null until there is one.
   */
  get lastSettled(): PlayerSnapshot | null {
    return this.before;
  }

  /** Whether Play/Pause asked for a pause (true) or for the film to go on while the quality changes; null once that is so. */
  get pauseAsked(): boolean | null {
    return this.wish?.paused ?? null;
  }

  /** Takes a button of the remote: it goes down, has been held for a while, or comes up. */
  key(key: ActionKey, phase: KeyPhase): void {
    if (this.disposed) return;
    if (phase === 'down') this.down(key);
    else {
      const press = this.presses.get(key);
      if (!press) return;
      if (phase === 'up') {
        this.presses.delete(key);
        if (this.scan?.key === key) this.endScan();
      }
      const place = this.place();
      // what came up since the press may not have been seen in a snapshot yet
      const film = place === 'film' || place === 'bar';
      if (phase === 'up') {
        if (film && !press.held) this.tapped(key);
      } else if (film && !press.held) {
        press.held = true;
        this.heldDown(key);
      }
    }
    this.tell();
  }

  /** Back takes away one thing at a time; with nothing of the viewer's up it asks before stopping. */
  back(): void {
    if (this.disposed) return;
    const { controller, engine } = this.deps;
    const place = this.place();
    if (place === 'opening') return this.deps.stop();
    this.endScan();
    if (place === 'ask') this.ask = false;
    else if (place === 'panel') this.panel = null;
    else if (this.markUs !== null) this.dropMark();
    else if (place === 'bar') this.bar = false;
    else if (place === 'menu' && this.popupAsked) {
      // once: a menu that stays up all the same doesn't keep the viewer here
      this.popupAsked = false;
      controller.menuKey('popup');
      if (engine.held) engine.drawHeld();
    } else {
      this.ask = true;
      this.dropPresses();
    }
    this.tell();
  }

  /**
   * Does what a control over the film asks for, unless a menu of the disc or the question is up. A press that comes as
   * the bar hides still counts.
   */
  act(a: TransportAction): void {
    if (this.disposed) return;
    const place = this.place();
    if (place === 'ask') {
      // the question stays up until the stop has taken the player away
      if (a.do === 'stop') this.deps.stop();
      else if (a.do === 'keepPlaying') this.ask = false;
    } else if (place !== 'opening' && place !== 'menu') {
      if (a.do === 'panel') this.openPanel({ tab: a.tab, inList: true });
      else if (a.do === 'popup') this.openPopup();
      else if (a.do === 'topMenu') this.callTopMenu();
      else if (a.do === 'skipChapter') this.skipChapter(a.forward);
      else if (a.do === 'chapter') this.toChapter(a.index);
      else if (a.do === 'endScrub') this.dropMark();
      else if (a.do === 'scrub') {
        if (place !== 'panel') this.scrub(a.timeUs);
      } else if (a.do === 'seek') {
        // without a marker it was committed before, given up, or never allowed
        if (this.markUs !== null) this.commit(a.timeUs);
      } else if (a.do === 'hideControls' && barMayHide(this.deps.controller.getSnapshot(), this.view, this.paused())) this.bar = false;
    }
    this.tell();
  }

  /**
   * Runs a command that moves the film or reads it again, which needs time to run: the app's hold ends first. The disc is
   * asked for a pause of its own before that, so that the film stays paused where the disc allows it.
   */
  withTime(command: () => void): void {
    if (this.disposed) return;
    const { controller, engine } = this.deps;
    if (engine.held) {
      // the engine would only say that a masked pause is not allowed
      if (controller.getSnapshot().engineState !== 'paused' && !controller.isMasked('pauseOn')) controller.pause(true);
      engine.release();
      this.deps.changed();
    }
    command();
  }

  /** Each snapshot of the player: a menu that comes up closes the bar and the panel, and the question stays over it. */
  observe(s: PlayerSnapshot): void {
    if (this.disposed) return;
    if (s.levelSwitch === 'switching') this.cutScan(s);
    else {
      this.before = s;
      this.playAfterCut(s);
    }
    const { seen } = this;
    this.seen = { menuUp: menuUp(s), playlist: s.currentPlaylistId };
    if ((seen.menuUp && !this.seen.menuUp) || seen.playlist !== this.seen.playlist) this.popupAsked = false;
    if (seen.playlist !== this.seen.playlist) {
      this.dropMark();
      this.dropSeek();
    }
    if (this.seen.menuUp) this.clear();
    this.follow();
    this.tell();
  }

  /** The app has left the screen: a key that is down is let go here, as its release may never come. */
  away(): void {
    if (this.disposed) return;
    this.dropPresses(true);
    // the app holds the engine next, which a seek sent later would end
    this.hurry();
    this.tell();
  }

  /** Ends it: a scan stops on its picture, and from here on nothing is sent or said. */
  dispose(): void {
    if (this.disposed) return;
    this.dropPresses(true);
    this.disposed = true;
    // nothing waits for the engine any more
    if (this.scan && this.deps.controller.getSnapshot().scanRate !== 0) this.deps.controller.pause(true);
    this.scan = null;
    this.dropMark();
    this.dropSeek();
  }

  private place(): Place {
    if (!this.deps.begun()) return 'opening';
    if (this.ask) return 'ask';
    if (menuUp(this.deps.controller.getSnapshot())) return 'menu';
    if (this.panel) return 'panel';
    return this.bar ? 'bar' : 'film';
  }

  private down(key: ActionKey): void {
    // a press whose release never came is over
    this.presses.delete(key);
    // Play/Pause has a say in how a scan ends
    if (key !== 'playPause') this.endScan();
    const place = this.place();
    if (place === 'opening') {
      // left while it was opening, the disc is held, and nothing begins until the viewer ends that
      if (key === 'playPause' && this.deps.engine.held) {
        this.deps.engine.release();
        this.deps.changed();
      }
      return;
    }
    // no menu is up, so a pop-up asked for before never came; only a disc's Java may still be drawing it
    if ((place === 'film' || place === 'bar') && !this.deps.controller.getSnapshot().bdjActive) this.popupAsked = false;
    if (key === 'playPause') {
      if (place === 'film') this.bar = true;
      if (this.markUs === null) this.playPause();
      else this.commitAndPlay(this.markUs);
    } else if (place === 'menu') {
      // held, the disc's menus stand still too
      if (!this.deps.engine.held) this.deps.controller.menuKey(key === 'select' ? 'ok' : key);
      return;
    } else if (place === 'film') {
      if (key === 'up') this.bar = true;
      else if (key === 'down') this.openPanel({ tab: 'chapters', inList: false });
    }
    const after = this.place();
    if (after === 'film' || after === 'bar') this.presses.set(key, { held: false });
  }

  /** A key came up over the film before it was a hold. */
  private tapped(key: ActionKey): void {
    if (key === 'left' || key === 'right') return this.skip(key === 'right');
    if (key !== 'select') return;
    if (this.markUs !== null) return this.commit(this.markUs);
    // the bar opens with its timeline in focus, where Select plays or pauses
    if (this.bar) this.playPause();
    else this.bar = true;
  }

  /** A key has been held over the film for a while. */
  private heldDown(key: ActionKey): void {
    if (key === 'select') this.openPopup();
    else if (key === 'left' || key === 'right') {
      // a marker moves on by the step of a tap
      if (this.markUs !== null) this.skip(key === 'right');
      else this.beginScan(key);
    }
  }

  /** Lets every key that is down go: what it began is over, and its release does nothing. */
  private dropPresses(paused = false): void {
    this.presses.clear();
    this.endScan(paused);
  }

  private beginScan(key: Scan['key']): void {
    const { controller, engine } = this.deps;
    this.bar = true;
    const s = controller.getSnapshot();
    if (!this.placed() || s.stillHeld || !controller.allow(key === 'right' ? 'forwardPlay' : 'backwardPlay')) return;
    // the engine calls a film that scans paused; and under a hold the pause is only about to be asked for
    const playing = this.scan?.playing ?? (s.engineState !== 'paused' && (!engine.held || controller.isMasked('pauseOn')));
    // the scan starts from where the skips lead, and is the last word on where the film goes
    this.hurry();
    this.dropSeek();
    const scan: Scan = { key, playing, over: false, cut: false, timer: null };
    this.scan = scan;
    this.withTime(() => this.scanOn(scan));
  }

  /** Starts a scan, or has it go to its next speed, for as long as the engine scans. */
  private scanOn(scan: Scan): void {
    const { controller, host, settled } = this.deps;
    const sentMs = host.now();
    if (scan.key === 'right') controller.fastForward();
    else controller.rewind();
    /** Whether it goes faster; one a disc's program took may still begin, so its key's release looks again. */
    const goesOn = (): boolean => this.scan === scan && !scan.over && controller.getSnapshot().scanRate !== 0;
    void settled().then(() => {
      if (!goesOn()) return;
      scan.timer = host.setTimer(() => {
        if (goesOn() && !controller.isMasked(scan.key === 'right' ? 'forwardPlay' : 'backwardPlay')) this.scanOn(scan);
      }, Math.max(0, SCAN_STEP_MS - (host.now() - sentMs)));
    });
  }

  /**
   * Ends the scan under way, the film playing on if it was playing before and `paused` is not asked for. Only once the
   * engine has carried out the scan does it tell whether there is one: a disc's program would hear Play as its key.
   */
  private endScan(paused = false): void {
    const { scan } = this;
    if (!scan) return;
    const { controller, host, settled } = this.deps;
    if (paused) scan.playing = false;
    if (scan.over) return;
    scan.over = true;
    host.clearTimer(scan.timer);
    void settled().then(async () => {
      if (this.scan !== scan) return;
      const { scanRate } = controller.getSnapshot();
      // what the change of the quality left of the film is known once that is over
      if (scan.cut && scanRate === 0) return;
      if (scanRate !== 0) {
        if (scan.playing) controller.play();
        else controller.pause(true);
        await settled();
        if (this.scan !== scan) return;
      }
      this.scan = null;
      this.follow();
      this.tell();
    });
  }

  /**
   * The quality begins to change, for which the player ends a scan and opens the film again paused, as a scan has it.
   * So the scan is ended first, with the film playing on if it was playing.
   */
  private cutScan(s: PlayerSnapshot): void {
    const { scan } = this;
    if (!scan || scan.cut) return;
    const { controller, host } = this.deps;
    if (this.before) this.before = { ...this.before, scanRate: 0, engineState: scan.playing ? 'playing' : 'paused' };
    if (scan.over || s.scanRate === 0) {
      scan.cut = true;
      return this.endScan();
    }
    host.clearTimer(scan.timer);
    this.scan = null;
    if (scan.playing) controller.play();
    else controller.pause(true);
  }

  /** The quality has changed: a film left paused by a scan nobody could end before goes on if it was playing. */
  private playAfterCut(s: PlayerSnapshot): void {
    const { scan } = this;
    if (!scan?.cut) return;
    this.scan = null;
    if (scan.playing && this.wish === null && s.engineState === 'paused' && s.scanRate === 0) this.deps.controller.play();
  }

  /** Ten seconds on or back: the marker where one is up, else the film, from where it is going. */
  private skip(forward: boolean): void {
    this.bar = true;
    const by = forward ? SKIP_US : -SKIP_US;
    if (this.markUs !== null) this.mark(this.markUs + by);
    else this.goTo((this.view.aimUs ?? this.deps.controller.getSnapshot().timeUs) + by);
  }

  /** The thumb moves the marker, which comes up where the disc allows a time search. */
  private scrub(timeUs: number): void {
    this.bar = true;
    if (!this.placed()) return;
    if (this.markUs !== null || this.deps.controller.allow('timeSearch')) this.mark(timeUs);
  }

  private mark(timeUs: number): void {
    const { host } = this.deps;
    this.markUs = this.within(timeUs);
    host.clearTimer(this.markTimer);
    this.markTimer = host.setTimer(() => {
      this.dropMark();
      this.tell();
    }, MARK_MS);
  }

  private dropMark(): void {
    this.markUs = null;
    this.deps.host.clearTimer(this.markTimer);
  }

  private commit(timeUs: number): void {
    this.dropMark();
    this.goTo(timeUs);
  }

  /** Play/Pause with a marker up: a film that plays is not paused, and one that is paused plays from there. */
  private commitAndPlay(timeUs: number): void {
    const { controller, engine } = this.deps;
    const { engineState } = controller.getSnapshot();
    if (engine.held) {
      engine.release();
      this.deps.changed();
    }
    this.commit(timeUs);
    if (engineState === 'paused') controller.play();
  }

  /**
   * Whether the film has a place to move from. It has none between two playlists, nor while the quality changes: the
   * player opens the playlist again then, and tells its time last. What needs a place does nothing meanwhile.
   */
  private placed(): boolean {
    const s = this.deps.controller.getSnapshot();
    return s.currentPlaylistId !== null && s.durationUs > 0 && s.levelSwitch !== 'switching';
  }

  /** A time of the film, held between its start and its end. */
  private within(timeUs: number): number {
    return Math.min(Math.max(0, timeUs), this.deps.controller.getSnapshot().durationUs);
  }

  /** Has the film go to a time, now or once the seek on its way is over; false where the disc masks it, or the film has no place. */
  private goTo(timeUs: number): boolean {
    if (!this.placed() || !this.deps.controller.allow('timeSearch')) return false;
    this.nextUs = this.within(timeUs);
    // under a hold what is on its way may need the time this one starts again
    if (this.deps.engine.held) this.hurry();
    else this.follow();
    return true;
  }

  /** Sends the target that waits once the seek before it is over, and forgets a seek whose place the film has reached. */
  private follow(): void {
    // it would end the scan with the film paused
    if (this.scan) return;
    const { controller, host } = this.deps;
    const { sent } = this;
    if (sent) {
      if (sent.answeredMs === null) return;
      const { engineState, timeUs } = controller.getSnapshot();
      const sinceMs = host.now() - sent.answeredMs;
      if (engineState === 'buffering' && sinceMs < SEEK_SETTLE_MS) return;
      if (this.nextUs === null) {
        if (seekSettled(sent.targetUs, timeUs, sinceMs)) this.dropSeek();
        return;
      }
    }
    const targetUs = this.nextUs;
    this.dropSeek();
    // the disc may have masked it since the key was pressed
    if (targetUs !== null && controller.allow('timeSearch')) this.send(targetUs);
  }

  private send(targetUs: number): void {
    const { controller, host, settled } = this.deps;
    const seek: Seek = { targetUs, answeredMs: null };
    this.sent = seek;
    this.withTime(() => controller.seek(targetUs));
    void settled().then(() => {
      if (this.sent !== seek) return;
      seek.answeredMs = host.now();
      this.sentTimer = host.setTimer(() => {
        this.follow();
        this.tell();
      }, SEEK_SETTLE_MS);
      this.follow();
      this.tell();
    });
  }

  /** Forgets where the film is going, and what waits; a seek already sent is carried out. */
  private dropSeek(): void {
    this.sent = null;
    this.nextUs = null;
    this.deps.host.clearTimer(this.sentTimer);
  }

  /** Sends the target that waits at once, whatever is on its way: what comes next has to come after it. */
  private hurry(): void {
    const targetUs = this.nextUs;
    if (targetUs === null) return;
    this.dropSeek();
    if (this.deps.controller.allow('timeSearch')) this.send(targetUs);
  }

  private skipChapter(forward: boolean): void {
    const { controller } = this.deps;
    if (!this.placed() || !controller.allow(forward ? 'skipToNextPoint' : 'skipBackToPreviousPoint')) return;
    this.dropMark();
    // the chapter counts from where the skips lead, and is the last word on where the film goes
    this.hurry();
    this.dropSeek();
    this.withTime(() => (forward ? controller.nextChapter() : controller.prevChapter()));
  }

  private toChapter(index: number): void {
    const chapter = this.deps.controller.getSnapshot().chapters.find((c) => c.index === index);
    if (this.panel && chapter && this.goTo(chapter.startUs)) this.clear();
  }

  private openPanel(panel: NonNullable<TransportView['panel']>): void {
    this.panel = panel;
    this.dropMark();
    this.dropPresses();
  }

  /** Takes away what is up over the film, and the presses that began over it. */
  private clear(): void {
    this.bar = false;
    this.panel = null;
    this.dropMark();
    this.dropPresses();
  }

  private openPopup(): void {
    const { controller, say } = this.deps;
    const s = controller.getSnapshot();
    // whether a disc's program has a pop-up menu only the program knows
    if (!s.popupAvailable && !s.bdjActive) return say(NO_POPUP_MESSAGE);
    if (!controller.allow(popupOperation(s))) return;
    this.popupAsked = true;
    this.clear();
    this.withTime(() => controller.menuKey('popup'));
  }

  private callTopMenu(): void {
    const { controller } = this.deps;
    if (!controller.allow('menuCall')) return;
    this.clear();
    // it would be carried out in the menu
    this.dropSeek();
    this.withTime(() => controller.menuCall());
  }

  private paused(): boolean {
    return this.deps.engine.held || this.deps.controller.getSnapshot().engineState === 'paused';
  }

  /**
   * Pauses the film, or has it go on. While the quality changes that goes by what the viewer sees, the film as it was
   * before and what was asked for since: the player carries the command out once it has the other version.
   */
  private playPause(): void {
    const { controller, engine } = this.deps;
    const live = controller.getSnapshot();
    if (this.scan) {
      // also of one that is ending: its end comes after what is sent here
      this.scan.playing = true;
      if (!this.scan.over && live.scanRate !== 0) return this.endScan();
    }
    const switching = live.levelSwitch === 'switching';
    const s = switching && this.before ? this.before : live;
    const still = s.stillHeld && !menuUp(s) && this.wish === null;
    const paused = this.wish?.paused ?? s.engineState === 'paused';
    if (engine.held || paused || still) {
      if (engine.held) {
        engine.release();
        this.deps.changed();
      }
      if (!paused && !still) return;
      const wish = this.wishFor(switching, false);
      controller.play();
      if (wish) void this.deps.settled().then(() => this.granted(wish));
      return;
    }
    // sent later, it would end the hold a refused pause becomes
    this.hurry();
    const wish = this.wishFor(switching, true);
    controller.pause();
    void this.deps.settled().then(() => {
      // one asked for later has the last word
      if (wish && this.wish !== wish) return;
      this.granted(wish);
      if (this.disposed || engine.held) return;
      const { engineState } = controller.getSnapshot();
      if (engineState !== 'playing' && engineState !== 'buffering') return;
      // the disc refused the pause, or took the button for itself
      engine.hold();
      this.deps.hush();
      this.deps.changed();
    });
  }

  /** Keeps what Play/Pause asks for while the quality changes, or until the player has done what was asked for then. */
  private wishFor(switching: boolean, paused: boolean): Transport['wish'] {
    if (!switching && this.wish === null) return null;
    this.wish = { paused };
    this.deps.changed();
    return this.wish;
  }

  /** The player has done what `wish` asked for, unless something else was asked for since. */
  private granted(wish: Transport['wish']): void {
    if (this.disposed || wish === null || this.wish !== wish) return;
    this.wish = null;
    this.deps.changed();
  }

  /** Tells of the view when it is another than before. */
  private tell(): void {
    const view = JSON.stringify(this.view);
    if (this.disposed || view === this.told) return;
    this.told = view;
    this.deps.changed();
  }
}
