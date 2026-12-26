// SPDX-License-Identifier: LGPL-3.0-or-later
import type { LevelId, LevelInfo } from '@seikou/nas/nas-api';
import type { PlaceSaver } from '../../../src/ui/place-saver';
import { promptLines } from '../../../src/ui/place-model';
import { busyMessage, levelRows } from '../../../src/ui/nas/level-model';
import { NAS_MESSAGES, NasBusyError, type NasClient } from '../../../src/ui/nas/nas-client';
import { playLabel, playLaunch, resumeLaunch, type Launch, type PreflightView } from '../../../src/ui/nas/preflight-model';
import { PreflightRun, UNKNOWN_PLAYABILITY, preflightError } from '../../../src/ui/nas/preflight-run';
import { DISC_CHANGED_COPY, START_OVER_LABEL, TRY_AGAIN_LABEL } from '../../../src/ui/nas/resume-model';
import type { VideoCaps } from '../../../src/ui/video-caps';
import type { Navigator, PlayTarget, Screen, ScreenFactories } from '../app-model';
import type { Host } from '../host';
import { nasErrorText } from '../nas-host';
import { NOT_PLAYABLE_TEXT } from '../playable';
import type { Action, ViewState } from '../view-state';

type SheetState = Extract<ViewState, { screen: 'preflight' }>;
type Choice = SheetState['choices'][number];

/** The parts of the NAS client the sheet asks. */
export type PreflightNas = Pick<NasClient, 'manifest' | 'probe' | 'playbackPlaces' | 'continueWatching' | 'levels' | 'onUnpaired'>;

/**
 * Starts playing what the sheet decided on, and puts the player in the sheet's place (`replaceTop`). It rejects when
 * the disc cannot be opened, which the sheet then says. `run` ends when the sheet leaves. `signal` aborts when the
 * sheet leaves in any way but giving its place to the player: the launch then undoes what it did and shows nothing.
 */
export type LaunchPlayback = (launch: Launch, level: LevelInfo, run: PreflightRun, signal: AbortSignal) => Promise<void>;

/** What the sheet has the player do. */
export interface SheetPlayer extends Pick<PlaceSaver, 'forget'> {
  readonly launch: LaunchPlayback;
}

/**
 * What this television plays and shows, as the level rule reads it: HEVC and 10-bit HEVC decoding, whether the display
 * is HDR, and whether the screen is to be treated as a phone's. It never rejects.
 */
export type DeviceCaps = () => Promise<VideoCaps>;

/** A Blu-ray whose video is MPEG-2 or VC-1 has no picture at Original here: the television has no decoder for it. */
const pictureless = (view: PreflightView, level: LevelId): boolean => view.wasmCoding !== null && level === 'original';
const noPicture = (view: PreflightView): boolean => pictureless(view, view.selected.level);

/** What is said while the sheet asks what it decides from, and while the disc opens. */
const CHECKING_TEXT = 'Checking the disc…';
const OPENING_TEXT = 'Opening…';

/** The key of the choice to focus first: the level suggested, where one is, else the first, which is Resume or Play. */
const firstFocus = (choices: readonly Choice[]): string | null => (choices.find((c) => c.action.do === 'level') ?? choices[0])?.key ?? null;

/** The level list's rows for a device that keeps no read-ahead cache. */
function qualityRows(view: PreflightView, connectionMbps: number | null | undefined): SheetState['quality'] {
  const rows = levelRows(view.levelList, {
    durationS: view.original?.durationS ?? 0,
    originalBytes: view.original?.playlistBytes ?? 0,
    connectionMbps: connectionMbps ?? Infinity,
    quotaBytes: 0,
  });
  return rows.map((row, i) => {
    const blank = pictureless(view, row.level);
    return {
      level: row.level,
      label: row.label,
      // the site's words for this one speak of a browser
      detail: blank || view.levelList[i]!.reason === 'unplayable' ? NOT_PLAYABLE_TEXT : row.note,
      shown: !blank && row.level === view.checkedLevel,
      available: !blank && row.available,
    };
  });
}

/**
 * The sheet before something plays, over the screen it was opened from: where to start, at what quality. It asks from
 * the moment it is made, and shows that screen unchanged until it knows whether there is anything to ask or say. With
 * nothing, it launches at once and is never drawn.
 */
export class PreflightScreen implements Screen {
  private run!: PreflightRun;
  private drawn = false;
  private opening = false;
  /** Why the latest launch failed. */
  private failure: string | null = null;
  private disposed = false;
  private readonly launching = new AbortController();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly host: Host,
    private readonly nas: PreflightNas,
    private readonly app: Navigator,
    private readonly make: Pick<ScreenFactories, 'pair'>,
    private readonly target: PlayTarget,
    private readonly under: () => ViewState,
    private readonly player: SheetPlayer,
    private readonly videoCaps: DeviceCaps,
  ) {
    this.unsubscribe = nas.onUnpaired(() => this.toPair());
    this.start();
  }

  state(): ViewState {
    const under = this.under();
    if (!this.drawn) return under;
    const view = this.run.view();
    const settled = this.settled();
    const error = this.run.error();
    const listed = settled && error === null;
    const choices = listed ? this.choices(view) : [];
    const status = this.opening ? 'opening' : settled ? 'ready' : 'checking';
    return {
      screen: 'preflight',
      under,
      heading: this.target.heading,
      sub: this.target.sub,
      choices,
      focus: firstFocus(choices),
      quality: listed && this.levelsLost(view) === null ? qualityRows(view, this.run.inputs().mbps) : [],
      status,
      busy: status === 'opening' ? OPENING_TEXT : status === 'checking' ? CHECKING_TEXT : null,
      message: this.failure ?? (error !== null ? nasErrorText(error) : settled ? this.warning(view) : null),
    };
  }

  /** Takes a choice the sheet offers, or a level; `retry` asks again. */
  act(a: Action): void {
    if (this.disposed || !this.drawn || this.opening) return;
    if (a.do === 'retry') return this.retry();
    if (!this.settled() || this.run.error() !== null) return;
    const view = this.run.view();
    if (a.do === 'level') {
      const level = view.levelList.find((l) => l.level === a.level && l.available && !pictureless(view, l.level));
      if (!level) return;
      this.failure = null;
      this.run.pick(level.level);
      return;
    }
    if (!this.choices(view).some((c) => c.action.do === a.do)) return;
    const inputs = this.run.inputs();
    if (a.do === 'play') void this.open(playLaunch(inputs, view));
    else if (a.do === 'resume') void this.open(resumeLaunch(inputs, view));
    else if (a.do === 'startOver') void this.open(this.run.startOver());
  }

  dispose(replaced = false): void {
    if (this.disposed) return;
    this.disposed = true;
    if (!replaced) this.launching.abort();
    this.unsubscribe();
    this.run.dispose();
  }

  private start(): void {
    this.run = new PreflightRun(
      {
        nas: this.nas,
        places: this.player,
        videoCaps: this.videoCaps,
        // there is no MPEG-2 or VC-1 decoder here
        probeVideoDecoder: () => Promise.resolve(UNKNOWN_PLAYABILITY),
        storageRoom: () => Promise.resolve(0),
        canBuffer: () => false,
        timers: { setTimeout: this.host.setTimer, clearTimeout: this.host.clearTimer },
        language: this.host.language,
        askEveryWait: false,
      },
      this.target,
    );
    this.run.subscribe(() => this.changed());
  }

  private toPair(): void {
    if (!this.disposed) this.app.replaceAll(this.make.pair(this.app, NAS_MESSAGES.unpaired));
  }

  /** Whether everything the sheet decides from is in, or the disc could not be read. */
  private settled(): boolean {
    if (this.run.error() !== null) return true;
    const view = this.run.view();
    if (view.playReady) return true;
    // every level is in, and none can play
    return view.facts !== null && view.placesReady && view.levelState.ready && !view.levelState.playable && view.original !== null;
  }

  /** Why there is nothing to play yet: the disc plays at another level than Original only, and the levels did not come. */
  private levelsLost(view: PreflightView): string | null {
    const error = this.run.levelsError();
    return error !== null && noPicture(view) ? nasErrorText(error) : null;
  }

  /** What is said above the choices. */
  private warning(view: PreflightView): string | null {
    if (!view.levelsKnown) return busyMessage(view.levelList) ?? NOT_PLAYABLE_TEXT;
    if (noPicture(view)) return this.levelsLost(view) ?? NOT_PLAYABLE_TEXT;
    const changed = view.offer.kind === 'changed' ? DISC_CHANGED_COPY : null;
    const slow = view.cannotBuffer ? `This connection is too slow for ${view.selected.label}.` : null;
    return [changed, slow ?? busyMessage(view.levelList)].filter((s) => s !== null).join(' ') || null;
  }

  /**
   * The buttons: Play, or Resume and Start from beginning; then, on a connection too slow for the level, the next one
   * down as a suggestion. Where the levels did not come and nothing plays without them, one that asks again.
   */
  private choices(view: PreflightView): Choice[] {
    if (this.levelsLost(view) !== null) return [{ key: 'retry', label: TRY_AGAIN_LABEL, detail: null, action: { do: 'retry' } }];
    if (!view.levelsKnown || noPicture(view)) return [];
    const { offer } = view;
    const choices: Choice[] = [];
    if (view.playButton) {
      choices.push({ key: 'play', label: playLabel(view.playsWithPauses), detail: null, action: { do: 'play' } });
    } else {
      if (offer.kind === 'ask') {
        const lines = promptLines(offer.place, this.host.now());
        choices.push({ key: 'resume', label: lines.resumeLabel, detail: lines.line, action: { do: 'resume' } });
      }
      choices.push({ key: 'startOver', label: START_OVER_LABEL, detail: null, action: { do: 'startOver' } });
    }
    if (view.cannotBuffer) {
      const at = view.levelList.findIndex((l) => l.level === view.selected.level);
      const lower = qualityRows(view, this.run.inputs().mbps).slice(at + 1).find((row) => row.available);
      if (lower) choices.push({ key: 'level', label: lower.label, detail: lower.detail, action: { do: 'level', level: lower.level } });
    }
    return choices;
  }

  /** Draws the sheet once there is something to ask or say, and launches when there is nothing. */
  private changed(): void {
    if (this.run.error() === NAS_MESSAGES.unpaired) return this.toPair();
    if (!this.drawn) {
      if (this.opening) return;
      const view = this.run.view();
      if (this.settled()) {
        const nothingToAsk =
          this.run.error() === null && view.playButton && view.levelsKnown && view.levelList.filter((l) => l.available && !pictureless(view, l.level)).length === 1 && this.warning(view) === null;
        if (nothingToAsk) return void this.open(playLaunch(this.run.inputs(), view));
      } else if (view.offer.kind !== 'ask' && view.offer.kind !== 'changed') {
        return;
      }
      this.drawn = true;
    }
    this.app.refresh();
  }

  /** Launches; a failure is said on the sheet, which leaves the stack when a launch ends with nothing in its place. */
  private async open(launch: Launch): Promise<void> {
    const { run } = this;
    this.opening = true;
    this.failure = null;
    this.app.refresh();
    try {
      await this.player.launch(launch, run.view().selected, run, this.launching.signal);
    } catch (err) {
      if (this.disposed) return;
      const message = nasErrorText(preflightError(err));
      if (message === NAS_MESSAGES.unpaired) return this.toPair();
      this.host.log(`launch failed: ${message}`);
      this.opening = false;
      this.failure = message;
      this.drawn = true;
      if (err instanceof NasBusyError) run.retryLevels();
      this.app.refresh();
      return;
    }
    if (this.disposed) return;
    this.dispose(true);
    this.app.pop();
  }

  /** After a disc that could not be read, a new run; else the levels again. */
  private retry(): void {
    this.failure = null;
    if (this.run.error() === null) return this.run.retryLevels();
    this.run.dispose();
    this.start();
    this.app.refresh();
  }
}
