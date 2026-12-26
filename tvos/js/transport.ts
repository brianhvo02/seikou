// SPDX-License-Identifier: LGPL-3.0-or-later
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { popupOperation } from '../../src/ui/transport-model';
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

/** Whether a menu of the disc is up: one of its own, or what its Java program draws. */
const menuUp = (s: PlayerSnapshot): boolean => s.menuActive || s.bdjMenuVisible;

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
      markUs: null,
      aimUs: null,
      pressed: [...this.presses.values()].some((p) => p.held),
    };
  }

  /** Takes a button of the remote: it goes down, has been held for a while, or comes up. */
  key(key: ActionKey, phase: KeyPhase): void {
    if (this.disposed) return;
    if (phase === 'down') this.down(key);
    else {
      const press = this.presses.get(key);
      if (!press) return;
      if (phase === 'up') this.presses.delete(key);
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
    if (place === 'ask') this.ask = false;
    else if (place === 'panel') this.panel = null;
    else if (place === 'bar') this.bar = false;
    else if (place === 'menu' && this.popupAsked) {
      // once: a menu that stays up all the same doesn't keep the viewer here
      this.popupAsked = false;
      controller.menuKey('popup');
      if (engine.held) engine.drawHeld();
    } else {
      this.ask = true;
      this.presses.clear();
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
      else if (a.do === 'hideControls' && barMayHide(this.deps.controller.getSnapshot(), this.view, this.paused())) this.bar = false;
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
    const { seen } = this;
    this.seen = { menuUp: menuUp(s), playlist: s.currentPlaylistId };
    if ((seen.menuUp && !this.seen.menuUp) || seen.playlist !== this.seen.playlist) this.popupAsked = false;
    if (this.seen.menuUp) this.clear();
    this.tell();
  }

  /** The app has left the screen: a key that is down is let go here, as its release may never come. */
  away(): void {
    if (this.disposed) return;
    this.presses.clear();
    this.tell();
  }

  /** Ends it: from here on nothing is sent or said. */
  dispose(): void {
    this.disposed = true;
    this.presses.clear();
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
    const place = this.place();
    if (place === 'opening') {
      // left while it was opening, the disc is held, and nothing begins until the viewer ends that
      if (key === 'playPause' && this.deps.engine.held) {
        this.deps.engine.release();
        this.deps.changed();
      }
      return;
    }
    // no menu is up, so a pop-up asked for before never came
    if (place === 'film' || place === 'bar') this.popupAsked = false;
    if (key === 'playPause') {
      if (place === 'film') this.bar = true;
      this.playPause();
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
    if (key !== 'select') return;
    // the bar opens with its timeline in focus, where Select plays or pauses
    if (this.bar) this.playPause();
    else this.bar = true;
  }

  /** A key has been held over the film for a while. */
  private heldDown(key: ActionKey): void {
    if (key === 'select') this.openPopup();
  }

  private openPanel(panel: NonNullable<TransportView['panel']>): void {
    this.panel = panel;
    this.presses.clear();
  }

  /** Takes away what is up over the film, and the presses that began over it. */
  private clear(): void {
    this.bar = false;
    this.panel = null;
    this.presses.clear();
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
    this.withTime(() => controller.menuCall());
  }

  private paused(): boolean {
    return this.deps.engine.held || this.deps.controller.getSnapshot().engineState === 'paused';
  }

  private playPause(): void {
    const { controller, engine } = this.deps;
    const s = controller.getSnapshot();
    const still = s.stillHeld && !menuUp(s);
    if (this.paused() || still) {
      if (engine.held) {
        engine.release();
        this.deps.changed();
      }
      if (s.engineState === 'paused' || still) controller.play();
      return;
    }
    controller.pause();
    void this.deps.settled().then(() => {
      if (this.disposed || engine.held) return;
      const { engineState } = controller.getSnapshot();
      if (engineState !== 'playing' && engineState !== 'buffering') return;
      // the disc refused the pause, or took the button for itself
      engine.hold();
      this.deps.hush();
      this.deps.changed();
    });
  }

  /** Tells of the view when it is another than before. */
  private tell(): void {
    const view = JSON.stringify(this.view);
    if (this.disposed || view === this.told) return;
    this.told = view;
    this.deps.changed();
  }
}
