// SPDX-License-Identifier: LGPL-3.0-or-later
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import type { NoticeCode } from '@seikou/engine/protocol';
import type { LevelAt, LevelInfo, TitleDetail } from '@seikou/nas/nas-api';
import { LaunchSettingsApplier } from '../../src/ui/place-apply';
import { LOCAL_DEVICE_NAME, PlaceSaver } from '../../src/ui/place-saver';
import { nasDiscSpec } from '../../src/ui/nas/disc-spec';
import { launchManifest, levelSessionOf, type LevelSession, type OriginalAudioTrack } from '../../src/ui/nas/level-session';
import { mainPlaylistId } from '../../src/ui/nas/library-model';
import { EPISODE_MISSING, noticeMissingStart } from '../../src/ui/nas/missing-start-notice';
import type { NasClient } from '../../src/ui/nas/nas-client';
import { pairingKey } from '../../src/ui/nas/nas-store';
import type { Launch, PreflightView } from '../../src/ui/nas/preflight-model';
import type { PreflightRun } from '../../src/ui/nas/preflight-run';
import type { TitleCache } from '../../src/ui/nas/title-cache';
import { pickAt } from '../../src/ui/nas/level-model';
import { UNTITLED_DISC } from '../../src/ui/nas/resume-model';
import type { PreflightDisc } from '../../src/ui/nas/title-screen-model';
import { discTitle, type PlayerTitle } from '../../src/ui/player-title';
import { MASKED_TEXT } from '../../src/ui/transport-model';
import { JAVA_START_MS } from './engine-parts';
import type { Navigator, Result, Screen } from './app-model';
import { settled, type NativeEngine } from './engine-host';
import type { Host } from './host';
import { keepPlaceStore } from './keep-place-store';
import { KeptTexts, textOf } from './kept-text';
import { nasErrorText } from './nas-host';
import { playerBar, type TransportView } from './player-bar';
import { playerPanel } from './player-panel';
import { Transport, menuUp } from './transport';
import type { Action, PlayerAsk, PlayerPanel, ViewState } from './view-state';

type PlayingState = Extract<ViewState, { screen: 'playing' }>;

/** A button of the remote while something plays, apart from Back. */
export type RemoteKey = Extract<Action, { do: 'key' }>['key'];
/** What a button of the remote does: it goes down, has been held for a while, or comes up. */
export type KeyPhase = Extract<Action, { do: 'key' }>['phase'];

/** What to play, as the sheet decided it. */
export interface PlaybackOpen {
  readonly disc: PreflightDisc;
  /** The catalogue title it was opened from; null when the library names none. */
  readonly title: { readonly id: string; readonly name: string } | null;
  readonly launch: Launch;
  readonly level: LevelInfo;
  /** What the sheet knows of the disc: its manifest, its levels and the audio a level is asked with. */
  readonly run: Pick<PreflightRun, 'inputs' | 'view'>;
  /** Aborts when the viewer gives the launch up. */
  readonly signal: AbortSignal;
}

/** A notice is said over the picture for this long (ms). */
const NOTICE_MS = 6000;
/** What is said of a disc whose menu cannot run: the player's own words send the viewer to a list there is none of here. */
export const MENU_MESSAGE = 'This disc\'s menu can\'t run on Apple TV yet.';
/** What is said of a disc that ended with nothing played, no menu shown and no reason given. */
export const NOTHING_MESSAGE = 'Nothing on this disc could be played.';
/** The player's notices that say so, or that the disc has no menu it can run: with nothing playing, only a list would go on. */
const MENU_NOTICES: ReadonlySet<string> = new Set<NoticeCode>(['bdj', 'bdj-failed', 'dvd-menu', 'hddvd-menu', 'vcd-menu']);
/** The notices that explain why nothing plays, but do not say so by themselves: the disc may go on all the same. */
const REASON_NOTICES: ReadonlySet<string> = new Set<NoticeCode | 'episode-missing'>(['menu-memory', 'episode-missing']);
/** What is said here of a notice of the player or the site: some of their words speak of what there is none of here. */
const words = (n: { readonly code: string; readonly message: string }): string =>
  MENU_NOTICES.has(n.code) ? MENU_MESSAGE : n.code === 'episode-missing' ? `${EPISODE_MISSING}.` : n.message;
/**
 * A playlist's end is the disc's once this long (ms) has brought nothing more: a program that goes on asks for its next
 * playlist, or hands over to Java, within a few of the engine's turns.
 */
export const ENDED_SETTLE_MS = 500;
/** A disc that stands idle for this long (ms) with no menu up, its program waiting for nothing, has nothing more to show. */
const SETTLE_MS = 2000;
/** The same for a disc's Java once it has shown something: it takes its time over what comes next. Before that it is JAVA_START_MS. */
const JAVA_SETTLE_MS = 10_000;
/** What is said while the disc opens, and while the player reads or the disc's program gets ready. */
export const OPENING_TEXT = 'Opening…';
export const LOADING_TEXT = 'Loading…';
/** What is said while the disc goes on at another quality. */
export const SWITCHING_TEXT = 'Switching quality…';
/** A wait is said once it has lasted this long (ms): the moment between two playlists says nothing. */
export const BUSY_MS = 500;
/** Coming back waits this long (ms) for the NAS to take the place, so that the screen behind shows it. */
const PLACE_WAIT_MS = 1500;

/** A row of the panel that changes what is heard, read or seen. */
type Choice = Extract<Action, { do: 'sound' | 'subtitle' | 'level' }>;

/** The question before what plays is stopped, over the bar's `title`. */
const askFor = (title: string): PlayerAsk => ({
  heading: 'Stop playing?',
  line: title || null,
  choices: [
    { key: 'stop', label: 'Stop', action: { do: 'stop' } },
    { key: 'keepPlaying', label: 'Keep playing', action: { do: 'keepPlaying' } },
  ],
});

/** The disc that is playing: what is remembered of it from its opening to its stop. */
interface Session {
  readonly screen: Screen;
  /** Stops following the controller. */
  readonly leave: () => void;
  /** What is up over the film, and what the remote's keys mean. */
  readonly transport: Transport;
  /** What was launched. */
  readonly opened: Pick<PlaybackOpen, 'disc' | 'title'> & Pick<PreflightView, 'wasmCoding'>;
  /** What the catalogue says of its title; null until that is known. */
  detail: TitleDetail | null;
  /** The original disc's sound tracks of the playlist last asked about. */
  originalAudio: { readonly playlistId: string; readonly tracks: readonly OriginalAudioTrack[] } | null;
  /** The version of the disc last asked for, until the player has it or it is refused: the next pick is a change to it. */
  asked: LevelAt | null;
  /** The sound the viewer picked with that; null when none was. */
  askedSound: number | null;
  /** The subtitles picked while the player opens the other version, null for Off: it is given them after that. */
  askedSubtitle: { readonly track: number | null } | null;
  /** What the last playlist that could not be played failed with, until one plays; the timer waits for that. */
  trouble: string | null;
  troubleTimer: number | null;
  /** What `troubleTimer` was set to wait (ms). */
  troubleWaitMs: number;
  /** The disc's Java has shown a menu or played something since it began. */
  javaShown: boolean;
  /** Something has played or a menu has been up since the disc opened: from then on Back asks before it stops. */
  anyShown: boolean;
  /** The last of `REASON_NOTICES` since the disc opened, in the words said here. */
  reason: string | null;
  /** A playlist played to its end with no menu up, and nothing has played since. */
  playedOut: boolean;
  /** What the last snapshot was read for, so that only a change is acted on. */
  seen: Pick<PlayerSnapshot, 'engineState' | 'notices' | 'error' | 'levelAudioWanted'>;
  /** What is said over the picture, and the timer that takes it away. */
  notice: string | null;
  noticeTimer: unknown;
  /** Whether that notice's time is up; it is then said only while there is nothing else to see. */
  noticeOver: boolean;
  /** The timer that says what is waited for, set when the wait began; null when nothing is. */
  busyTimer: { readonly handle: unknown } | null;
  /** Whether the wait has lasted long enough to be said. */
  busyShown: boolean;
  /** It ended without the viewer's Stop: what was up over the film goes with it, while its place is still being saved. */
  over: boolean;
  /** The playing state as last shown. */
  shown: string;
}

/**
 * Plays a NAS disc over the app's screens: the site's controller, places and quality levels, and the remote. The disc
 * opens in the place of the sheet that launched it. It stops by itself at the end of what was launched and when
 * reading fails, and what is left on the screen is the one the sheet was opened over.
 */
export class Playback {
  private readonly levels: LevelSession;
  private readonly places: PlaceSaver;
  private readonly texts: KeptTexts;
  private readonly applier: LaunchSettingsApplier;
  private readonly log: (message: string, err: unknown) => void;
  private session: Session | null = null;
  /** The stop under way. */
  private stopping: Promise<void> | null = null;
  /** Counts the opens and stops, so that a launch overtaken by one is given up. */
  private attempts = 0;
  /** The app is on the screen. */
  private active = true;

  constructor(
    private readonly host: Host,
    private readonly nas: NasClient,
    private readonly controller: PlayerController,
    private readonly engine: NativeEngine,
    private readonly app: Navigator,
    private readonly cache: Pick<TitleCache, 'title'>,
  ) {
    this.levels = levelSessionOf(nas);
    const log = (this.log = (message: string, err: unknown): void => host.log(`${message}: ${nasErrorText(err)}`));
    this.texts = new KeptTexts(nas);
    this.places = new PlaceSaver({
      store: keepPlaceStore(host),
      nas: { putPlace: this.texts.putPlace, deletePlace: (key, id) => nas.deletePlace(key, id), pairing: () => nas.pairing() },
      readPlace: () => controller.readPlace(),
      discOpens: () => controller.discOpens,
      nowMs: host.now,
      setTimer: host.setTimer,
      clearTimer: host.clearTimer,
      log,
      levelAudio: () => {
        const at = this.levels.get()?.at;
        return at && at.level !== 'original' ? at.audio : null;
      },
    });
    // no `nas`: a resumed place's text subtitles are left out, as nothing draws text here
    this.applier = new LaunchSettingsApplier({ controller, places: this.places, nowMs: host.now, log });
    nas.onSession(() => void this.places.drainOutbox());
    nas.onPairingChange(() => {
      this.texts.clear();
      void this.places.pairingChanged();
    });
  }

  /**
   * Opens the disc and puts the player in the place of the top screen. It rejects when the disc cannot be opened. A
   * launch given up meanwhile, by its signal, a stop or another open, gives back the viewing it was granted and
   * resolves with nothing shown.
   */
  async open(o: PlaybackOpen): Promise<void> {
    const attempt = ++this.attempts;
    const current = (): boolean => attempt === this.attempts && !o.signal.aborted;
    try {
      await this.launch(o, current);
    } catch (err) {
      if (current()) throw err;
    }
  }

  /** Forgets a place, on the NAS and here; it never rejects. */
  forget: PlaceSaver['forget'] = (place) => this.places.forget(place);

  /** Takes a button of the remote: it goes down, has been held for a while, or comes up. It does nothing with nothing playing. */
  key(k: RemoteKey, phase: KeyPhase = 'down'): void {
    this.transport()?.key(k, phase);
  }

  /** An action of the player's screen. */
  act(a: Action): void {
    switch (a.do) {
      case 'key':
        return this.key(a.key, a.phase);
      case 'scrub':
      case 'seek':
      case 'endScrub':
      case 'skipChapter':
      case 'chapter':
      case 'panel':
      case 'popup':
      case 'topMenu':
      case 'hideControls':
      case 'stop':
      case 'keepPlaying':
        this.transport()?.act(a);
        return;
      case 'sound':
      case 'subtitle':
      case 'level':
        this.choose(a);
    }
  }

  /**
   * The app has left the screen (false) or is back on it (true). What plays is held and its place saved; back on the
   * screen it stays held until the viewer plays it. The app says false for each step of leaving and once more on the way
   * back; only the first counts.
   */
  setActive(on: boolean): void {
    if (!on && !this.active) return;
    this.active = on;
    if (!this.session || this.stopping) return;
    if (on) return this.engine.shown();
    // what it still sends has to run before time stands still
    this.session.transport.away();
    this.engine.hold();
    void this.places.flushNow({ keepalive: true });
    this.controller.flushSaves();
    this.changed();
  }

  /**
   * Stops what plays, or gives up what is opening: the place is saved, then the viewing given back, and the screen
   * below comes back with `result`. One stop at a time: a second is the first. `answered`: it is the viewer's answer to
   * the question, which stays up until the player leaves; any other stop takes what is up over the film away at once.
   */
  stop(result: Result = {}, answered = false): Promise<void> {
    if (this.stopping) return this.stopping;
    this.attempts++;
    const { session } = this;
    if (!session) return Promise.resolve();
    if (!answered) {
      session.over = true;
      this.changed();
    }
    this.stopping = this.close(session).then(() => {
      this.stopping = null;
      // unpairing may have taken every screen away meanwhile
      if (this.session !== session) return;
      this.session = null;
      this.app.pop(result);
    });
    return this.stopping;
  }

  /**
   * Changes the sound, the subtitles or the quality to a row of the panel, which stays up. A row that is gone, cannot be
   * had or is in use does nothing, and one the disc masks says so. While another version of the disc is on its way the
   * marks are still those of the last, so a pick of the sound or the quality goes by the version asked for.
   */
  private choose(a: Choice): void {
    const { session, controller, engine } = this;
    const panel = this.transport()?.view.panel;
    if (!session || !panel) return;
    const s = this.drawn(session);
    const key = a.do === 'level' ? `level:${a.level}` : `${a.do}:${a.track ?? 'off'}`;
    const row = this.panel(session, s, panel).tabs.flatMap((tab) => tab.groups).flatMap((group) => group.rows).find((r) => r.key === key);
    if (!row) return;
    if (row.detail === MASKED_TEXT) return void controller.allow(a.do !== 'subtitle' ? 'primaryAudioChange' : a.track === null ? 'pgEnableDisable' : 'pgChange');
    const moving = session.asked !== null && a.do !== 'subtitle';
    if ((row.shown && !moving) || !row.available) return;
    const levels = this.levels.get();
    const at = session.asked ?? levels?.at;
    if (a.do === 'subtitle') {
      if (s.levelSwitch === 'switching') {
        // the player tells of its old choice again meanwhile, and a pick that is the same as that would be lost
        session.askedSubtitle = { track: a.track };
        return this.changed();
      }
      this.selectSubtitle(a.track);
      // held, the picture stands still, and what is drawn over it would too
      if (engine.held) engine.drawHeld();
    } else if (a.do === 'level') {
      const level = levels?.levels.find((l) => l.level === a.level);
      if (at && level) this.pickVersion(session, pickAt(at, level.level, session.asked ? at.audio : s.selectedAudio));
    } else if (at && (session.asked !== null || at.level !== 'original')) {
      if (session.asked) session.askedSound = a.track;
      this.pickVersion(session, { level: at.level, audio: a.track });
    } else session.transport.withTime(() => controller.selectAudio(a.track));
  }

  private selectSubtitle(track: number | null): void {
    this.controller.selectSubtitle(track === null ? { kind: 'off' } : { kind: 'pg', stream: track });
  }

  /** The viewer's pick of a version of the disc, unless it is on its way already. */
  private pickVersion(session: Session, at: LevelAt): void {
    const { asked } = session;
    if (asked?.level === at.level && asked.audio === at.audio) return;
    session.transport.withTime(() => this.switchLevel(at));
  }

  /** The controls of what plays; null with nothing playing, and while it stops. */
  private transport(): Transport | null {
    return this.stopping ? null : (this.session?.transport ?? null);
  }

  private async launch({ disc, title, launch, level, run }: PlaybackOpen, current: () => boolean): Promise<void> {
    const { nas, controller, levels } = this;
    const { manifest, stored, mbps, caps } = run.inputs();
    const { discKey, levelList, levelAudio, originalMbps, wasmCoding } = run.view();
    if (manifest === null || discKey === null) throw new Error('This disc has not been read yet.');
    const [base, session, pairing] = await Promise.all([nas.discBase(disc.id), nas.session(), nas.pairing(), controller.startAudio()]);
    if (!current()) return;
    levels.end();
    const at: LevelAt = { level: level.level, audio: levelAudio };
    const opened = await launchManifest(nas, disc.id, at, manifest, current);
    if (opened === null) return;
    // the level session gives the viewing back from here on, however this ends
    levels.begin({
      discId: disc.id, levels: levelList, at, original: manifest,
      choice: { connectionMbps: mbps ?? Infinity, phone: caps?.phone ?? false, originalMbps }, wasmVideo: wasmCoding !== null,
    });
    if (!current()) return levels.end();
    try {
      // nothing here waits, so nothing can overtake it
      const { start, settings } = launch;
      // the engine asks again only after the NAS refused the token it has, so that one is never handed back
      let { token } = session;
      const { spec, release } = nasDiscSpec(base, token, opened, nas.discFetch, at.level === 'original' ? undefined : { at, original: manifest });
      const refresh = async (): Promise<string> => (token = (await nas.freshSession(token)).token);
      controller.openRemote(spec, refresh, release, undefined, start);
      this.texts.opened(discKey, stored ?? null);
      this.places.begin(
        {
          discKey, discId: disc.id, remote: true, chosen: start?.playlistId ?? null, mainPlaylistId: mainPlaylistId(manifest),
          deviceName: pairing?.deviceName ?? LOCAL_DEVICE_NAME, pairing: pairing ? pairingKey(pairing) : null,
          // nothing draws text here, so a place saved from here keeps the text subtitles chosen elsewhere
          keptText: textOf(stored ?? null),
        },
        settings,
      );
      this.show({ disc, title, wasmCoding }, start ? noticeMissingStart(controller) : () => undefined);
    } catch (err) {
      this.places.end();
      controller.closeDisc();
      levels.end();
      throw err;
    }
  }

  /** Puts the player's screen up over the disc just opened. */
  private show(opened: Session['opened'], letGo: () => void): void {
    const { controller, engine, host } = this;
    const unsubscribe = controller.subscribe(() => this.observe());
    const levelsLeft = this.levels.subscribe(() => this.levelChanged(session));
    const session: Session = {
      screen: {
        state: () => this.state(session),
        act: (a) => this.act(a),
        back: () => {
          this.transport()?.back();
          return true;
        },
        dispose: () => this.taken(session),
      },
      leave: () => {
        unsubscribe();
        levelsLeft();
        letGo();
        session.transport.dispose();
        host.clearTimer(session.noticeTimer);
        host.clearTimer(session.busyTimer?.handle);
        this.stopWaiting(session);
      },
      transport: new Transport({
        controller, engine, host,
        settled: () => settled(controller),
        begun: () => session.anyShown,
        changed: () => this.changed(),
        say: (message) => {
          this.notice(session, message);
          this.changed();
        },
        hush: () => (session.noticeOver = true),
        stop: () => void this.stop({}, true),
      }),
      opened,
      detail: null,
      originalAudio: null,
      asked: null,
      askedSound: null,
      askedSubtitle: null,
      trouble: null,
      troubleTimer: null,
      troubleWaitMs: 0,
      javaShown: false,
      anyShown: false,
      reason: null,
      playedOut: false,
      seen: { engineState: 'idle', notices: [], error: null, levelAudioWanted: null },
      notice: null,
      noticeTimer: null,
      noticeOver: true,
      busyTimer: null,
      busyShown: false,
      over: false,
      shown: '',
    };
    this.session = session;
    if (!this.active) engine.hold();
    this.timeBusy(session);
    this.app.replaceTop(session.screen);
    if (opened.title) void this.nameEpisodes(session, opened.title.id);
  }

  /** Has the bar name the episode once the title's details are here. Nothing waits for them, and without them it names the disc. */
  private async nameEpisodes(session: Session, titleId: string): Promise<void> {
    try {
      session.detail = await this.cache.title(titleId);
      if (this.session === session && !this.stopping) this.changed();
    } catch (err) {
      this.log('the title of what plays did not come', err);
    }
  }

  /** The player's screen has left the stack: after a stop there is nothing more to do, else the disc closes. */
  private taken(session: Session): void {
    if (this.session !== session) return;
    this.session = null;
    this.attempts++;
    if (!this.stopping) void this.close(session);
  }

  /**
   * Closes the disc: its place is saved first, and the viewing goes back once the NAS has had a moment to take that. It
   * never rejects: what fails is logged, as the viewer leaves the player all the same.
   */
  private async close(session: Session): Promise<void> {
    const { places, engine, controller } = this;
    try {
      session.leave();
      // a disc's shutdown needs its timers
      engine.release();
      const saved = places.flushNow({ keepalive: false });
      places.end();
      controller.closeDisc();
      await saved;
      await this.within(places.drainOutbox(), PLACE_WAIT_MS);
    } catch (err) {
      this.log('closing the disc failed', err);
    }
    // the place carries the level's audio, so the level ends after it
    this.levels.end();
  }

  /** `p`, for `ms` at the most. */
  private within(p: Promise<void>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.host.setTimer(resolve, ms);
      void p.finally(() => {
        this.host.clearTimer(timer);
        resolve();
      });
    });
  }

  /**
   * What the viewer is shown of the player. While it changes the quality it lets go of the playlist and opens it again
   * where it was, so what was shown before stays, with the subtitles picked since.
   */
  private drawn({ transport, askedSubtitle: asked }: Session): PlayerSnapshot {
    const s = this.controller.getSnapshot();
    const before = transport.lastSettled;
    if (s.levelSwitch !== 'switching' || !before) return s;
    const subtitles = asked && before.subtitles ? { ...before.subtitles, selected: asked.track === null ? ('off' as const) : { pg: asked.track } } : before.subtitles;
    return { ...before, subtitles, levelSwitch: s.levelSwitch };
  }

  private state(session: Session): PlayingState {
    const { notice, noticeOver, busyShown } = session;
    const s = this.drawn(session);
    const switching = s.levelSwitch === 'switching';
    const view = session.over ? null : session.transport.view;
    const nothing = s.currentPlaylistId === null && !menuUp(s);
    // the engine calls a film that scans paused
    const paused = this.engine.held || (session.transport.pauseAsked ?? (s.engineState === 'paused' && s.scanRate === 0));
    return {
      screen: 'playing',
      paused,
      menuUp: menuUp(s),
      // the NAS is asked for the other version first, which the player knows nothing of
      busy: switching || session.asked !== null ? SWITCHING_TEXT : busyShown ? this.waitedFor(session, s) : null,
      message: noticeOver && !nothing ? null : notice,
      bar: view?.bar ? playerBar({ s: switching ? { ...s, engineState: 'buffering' } : s, view, paused, title: this.title(session, s) }) : null,
      panel: view?.panel ? this.panel(session, s, view.panel) : null,
      ask: view?.ask ? askFor(this.title(session, s).title) : null,
    };
  }

  /** What the bar says plays: the title and its episode, or the disc's name where it has one. */
  private title({ opened: { disc, title }, detail }: Session, s: PlayerSnapshot): PlayerTitle {
    const at = { playlistId: s.currentPlaylistId, timeS: s.timeUs / 1e6 };
    return discTitle({ discName: disc.name, discId: disc.id, title }, detail, at) ?? { title: UNTITLED_DISC, line: null };
  }

  private panel(session: Session, s: PlayerSnapshot, view: NonNullable<TransportView['panel']>): PlayerPanel {
    const levels = this.levels.get();
    const id = s.currentPlaylistId;
    // read from the disc's files, and the panel is made anew with every snapshot
    if (id !== null && session.originalAudio?.playlistId !== id) session.originalAudio = { playlistId: id, tracks: this.levels.originalAudio(id) };
    return playerPanel({ s, view, levels, originalAudio: id === null ? [] : session.originalAudio!.tracks, wasmCoding: session.opened.wasmCoding });
  }

  /**
   * What the viewer waits for with nothing moving on the screen; null when that is a menu, a still the disc holds, a
   * failure already said or the viewer's own pause.
   */
  private waitedFor({ trouble }: Session, s: PlayerSnapshot): string | null {
    if (this.engine.held) return null;
    if (s.engineState === 'loading') return OPENING_TEXT;
    if (menuUp(s)) return null;
    if (s.engineState === 'buffering') return LOADING_TEXT;
    const between = s.engineState === 'idle' || (s.engineState === 'ended' && s.bdjActive);
    if (!between || s.programWaiting || trouble !== null) return null;
    return s.playlists.length > 0 ? LOADING_TEXT : OPENING_TEXT;
  }

  /** Has the wait said once it has lasted, and no longer once it is over. */
  private timeBusy(session: Session): void {
    if (this.waitedFor(session, this.controller.getSnapshot()) === null) {
      this.host.clearTimer(session.busyTimer?.handle);
      session.busyTimer = null;
      session.busyShown = false;
    } else {
      session.busyTimer ??= {
        handle: this.host.setTimer(() => {
          session.busyShown = true;
          this.changed();
        }, BUSY_MS),
      };
    }
  }

  /** Each snapshot of the player. */
  private observe(): void {
    const { session, controller, levels } = this;
    if (!session || this.stopping) return;
    const s = controller.getSnapshot();
    this.places.observe(s, null);
    this.applier.observe(s);
    const { seen } = session;
    session.seen = { engineState: s.engineState, notices: s.notices, error: s.error, levelAudioWanted: s.levelAudioWanted };
    // the panel's mark shows which sound plays, and one picked with a refused quality comes after the refusal
    const quiet = session.transport.view.panel !== null || session.asked !== null;
    const fresh = seen.notices === s.notices ? [] : s.notices.filter((n) => !seen.notices.includes(n) && !(quiet && n.code === 'audio-track'));
    const notice = fresh.at(-1);
    const said = notice && words(notice);
    this.notice(session, said);
    const reason = fresh.findLast((n) => REASON_NOTICES.has(n.code));
    if (reason) session.reason = words(reason);

    // the engine closed the disc after a failed switch: the level's viewing goes with it
    if (typeof s.levelSwitch === 'object') levels.end();
    const error = s.error === seen.error ? undefined : s.error?.message;
    this.notice(session, error);
    // a notice that follows an error is what came of it: the error is the reason
    const trouble = error ?? (notice && (MENU_NOTICES.has(notice.code) || notice.code.startsWith('unsupported')) ? (session.trouble ?? said) : undefined);
    this.settle(session, s, trouble, seen.engineState !== s.engineState);
    if (s.engineState === 'error') return void this.stop({ message: s.error?.message ?? 'This disc cannot be played.' });
    if (s.engineState === 'playing') session.playedOut = false;
    else if (s.engineState === 'ended' && !menuUp(s)) session.playedOut = true;
    session.transport.observe(s);
    if (s.levelAudioWanted && s.levelAudioWanted !== seen.levelAudioWanted) this.followAudio(s.levelAudioWanted.stream, s.currentPlaylistId);
    if (s.levelSwitch === 'idle' && session.askedSubtitle) {
      const { track } = session.askedSubtitle;
      session.askedSubtitle = null;
      this.selectSubtitle(track);
    }
    this.changed();
  }

  /**
   * A disc is over once the player has stood idle, or at a playlist's end, for a while with no menu up and its program
   * waits for nothing: the program ended, or cannot run, and the player does not tell which. After a playlist's end the
   * while is a moment, unless the disc's Java runs or something failed since. A program that holds a still or has set a
   * navigation timer (`programWaiting`) is waited for however long that takes; the viewer leaves with Back. A program
   * goes on after a playlist it could not play (`trouble`, when that or another failure has just happened), and Java
   * may be busy however long it shows nothing, so Java is waited for only after trouble. The time is the engine's,
   * which stands still while the app is held.
   *
   * The reason given is the trouble. Without any, a disc that showed something just ended; one that showed nothing
   * gives the notice that explains it, if there was one, or that nothing could be played.
   */
  private settle(session: Session, s: PlayerSnapshot, trouble: string | undefined, stateChanged: boolean): void {
    const ended = s.engineState === 'ended';
    if (trouble !== undefined) session.trouble = trouble;
    // what failed before something played, or on the way through it, is past
    else if (stateChanged && (ended || s.engineState === 'playing')) session.trouble = null;
    const shown = s.engineState === 'playing' || menuUp(s);
    session.anyShown ||= shown;
    session.javaShown = s.bdjActive && (session.javaShown || shown);
    const opened = s.playlists.length > 0;
    const over = (ended || s.engineState === 'idle') && !menuUp(s) && !s.programWaiting && (session.trouble !== null || (opened && !s.bdjActive));
    const waitMs = !s.bdjActive ? (ended && session.trouble === null ? ENDED_SETTLE_MS : SETTLE_MS) : session.javaShown ? JAVA_SETTLE_MS : JAVA_START_MS;
    if (over && trouble === undefined && session.troubleTimer !== null && waitMs === session.troubleWaitMs) return;
    this.stopWaiting(session);
    if (!over) return;
    session.troubleWaitMs = waitMs;
    session.troubleTimer = this.engine.timers.set(() => {
      const message = session.trouble ?? (session.anyShown ? undefined : (session.reason ?? NOTHING_MESSAGE));
      void this.stop(message !== undefined ? { message } : session.playedOut ? { ended: true } : {});
    }, waitMs);
  }

  private stopWaiting(session: Session): void {
    if (session.troubleTimer !== null) this.engine.timers.clear(session.troubleTimer);
    session.troubleTimer = null;
  }

  /** Shows the player's screen again when it says something else than before. */
  private changed(): void {
    const { session } = this;
    if (!session) return;
    this.timeBusy(session);
    const shown = JSON.stringify(this.state(session));
    if (shown === session.shown) return;
    session.shown = shown;
    this.app.refresh();
  }

  /** Says `message` over the picture for a while. */
  private notice(session: Session, message: string | undefined): void {
    if (message === undefined) return;
    this.host.clearTimer(session.noticeTimer);
    session.notice = message;
    session.noticeOver = false;
    session.noticeTimer = this.host.setTimer(() => {
      session.noticeOver = true;
      this.changed();
    }, NOTICE_MS);
  }

  /** The disc chose an audio stream the level doesn't carry: the level is asked for again with it. */
  private followAudio(stream: number, playlistId: string | null): void {
    const at = this.levels.audioSwitch(stream, playlistId);
    // a pick on its way has the last word on the quality
    if (at) this.switchLevel({ level: (this.session?.asked ?? at).level, audio: at.audio });
  }

  /** Has the disc go on at another version, after any switch under way; one that cannot be had is said, and what plays goes on. */
  private switchLevel(at: LevelAt): void {
    const { session, nas, controller, levels } = this;
    const discId = levels.get()?.discId;
    if (!session || discId === undefined) return;
    session.asked = at;
    this.changed();
    Promise.all([nas.discBase(discId), nas.session()])
      .then(([base, { token }]) => levels.switchTo(at, { controller, base, token }))
      .catch((err: unknown) => {
        if (this.session !== session || this.stopping) return;
        this.notice(session, `Couldn't switch quality: ${nasErrorText(err)}`);
        this.changed();
      })
      .finally(() => {
        if (session.asked !== at) return;
        const { askedSound } = session;
        const open = this.session === session && !this.stopping;
        const now = levels.get()?.at;
        // the original carries every sound, so one picked with a version that could not be had is had there
        if (open && askedSound !== null && now !== at && now?.level === 'original') controller.selectAudio(askedSound);
        session.asked = null;
        session.askedSound = null;
        if (open) this.changed();
      });
  }

  /** The level session has moved on: the panel's marks follow it, and a refusal is said, also one in the words of the last. */
  private levelChanged(session: Session): void {
    const state = this.levels.get();
    if (this.session !== session || this.stopping || state === null) return;
    if (state.notice !== null) this.notice(session, state.notice);
    this.changed();
  }
}
