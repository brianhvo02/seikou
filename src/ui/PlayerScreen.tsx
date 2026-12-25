import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type MouseEvent, type PointerEvent, type ReactElement } from 'react';
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { AlbumCaption } from './AlbumCaption';
import { ControlBar } from './ControlBar';
import { badgeText, pickAt } from './nas/level-model';
import { levelSessionOf } from './nas/level-session';
import { NasHttpError, type NasClient } from './nas/nas-client';
import { useFansubBatch } from './nas/use-fansub-batch';
import { heldSeasonBatch, holdSeasonBatch } from './nas/season-batch-store';
import type { NasHistory } from './nas/nas-history';
import type { NasRoute } from './nas/nas-route';
import type { PlaceSaver } from './place-saver';
import type { DiscPreferencesStore } from './disc-preferences-store';
import { DiscPreferencesDialog } from './DiscPreferencesDialog';
import { LaunchSettingsApplier } from './place-apply';
import type { PlayingRoute } from './nas/playing-route';
import { RelayBadge } from './nas/RelayBadge';
import type { ShaderModel, ShaderModelState } from './shader-model';
import { collectDroppedFiles, splitPick } from '@seikou/engine/controller/drop-files';
import { extractInWorker } from './mkv-extract-client';
import { expandMkvPicks, markCurrentTrack, MkvPickCache, type MkvListedTrack } from './mkv-pick';
import { resolveDiscPreferences } from './disc-preferences';
import { checkCapabilities } from './capabilities';
import { hdrOverlayOptions } from './hdr-overlay-flags';
import { HdrBadge } from './HdrBadge';
import { FULLSCREEN_HINT_TEXT, evaluateFullscreenHint, fullscreenKind, markFullscreenHintDismissed, safeLocalStorage, toggleFullscreen } from './fullscreen';
import { enterPresentation, exitPresentation, overlayNotice, pollUntil, present, presentBlocked, presentedAs, presentMessage, PRESENTATION_GRACE_MS, type PresentationMode } from './video-presentation';
import { EncodingPrompt } from './EncodingPrompt';
import { keyActionUo, keyToAction, keyWakesControls } from './keyboard';
import { toMenuSpace } from './pointer';
import { classifyTap, controlsMayIdle, controlsShown, DOUBLE_TAP_MS, idleAfterTap, beyondLongPressSlop, isHoverPointer, isMenuLongPress, LONG_PRESS_MS, menuPointerEffect, missedMenuTapShowsControls, offPicture, pairableTap, tapPoint, type PointerPoint, type Tap } from './touch';
import { PlaylistPicker } from './PlaylistPicker';
import { RemotePad } from './RemotePad';
import type { MenuKey } from '@seikou/engine/protocol';
import type { FansubBatchRequest, FansubPick, FansubPickRequest, FansubPickTiming, LevelId, StoredSubtitle } from '@seikou/nas/nas-api';
import { replacesTextSet, StoredSubtitlePicker, type PickPlacement } from './nas/stored-subtitle-pick';
import { encodePickStartUs, forPlaylist, STORED_LIST_TIMEOUT_MS, storedSet } from './nas/subtitle-model';
import { hasSource, loadEncodeSubtitles, type EncodeSubtitleSources } from './nas/encode-subtitles';
import { ENCODE_PLAYLIST_ID } from '@seikou/engine/protocol';
import { defaultQuery, episodeParts, setTracks, type FansubOrigin, type ToshoFile, type ToshoTrack } from './nas/tosho-search-model';
import type { ToshoSearch } from './ToshoSearch';
import type { SubtitleBatch } from './SubtitleMenu';
import type { EncodeEpisode, EncodeShow, TitleDetail } from '@seikou/nas/nas-api';
import { parseEncodeId } from '@seikou/nas/encode-id';
import { chapterAction, countdownHeld, type ChapterAction } from './chapter-actions';
import { ChapterActionButton } from './ChapterActionButton';
import { findEncodeShow, nextEpisode, untilIndexed } from './nas/encodes-model';
import { discTitle, encodeTitle } from './player-title';
import { nameLang } from './name-lang';
import { launchEncode, resumeFinishedPlaces } from './nas/encode-launch';
import type { TrackNames } from './place-model';

const HIDE_CONTROLS_MS = 3000;
const OFFSET_NOTICE_MS = 2000;
const TAP_NOTICE_MS = 6000;
const LIBRARY: NasRoute = { kind: 'library', shelf: null, q: '', filters: {} };
const ENCODES: NasRoute = { kind: 'encodes', q: '' };

/** The names of the audio and subtitle tracks playing (an encode's), which Next episode prefers among a language's. */
function playedTrackNames(s: PlayerSnapshot): TrackNames {
  const audio = s.audioTracks.find((t) => t.index === s.selectedAudio)?.name;
  const sel = s.subtitles?.selected;
  const subtitle = typeof sel === 'object' ? s.subtitles?.pg.find((t) => t.index === sel.pg)?.name : undefined;
  return { ...(audio ? { audio } : {}), ...(subtitle ? { subtitle } : {}) };
}

/** A touch held on the video over a disc menu: where and when it went down, and whether it moved or showed the controls. */
interface Press {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly downAt: number;
  moved: boolean;
  fired: boolean;
  timer: number | null;
}

interface PlayerScreenProps {
  readonly controller: PlayerController;
  readonly snapshot: PlayerSnapshot;
  readonly shaderModel: ShaderModel;
  readonly shaderState: ShaderModelState;
  /** For the "Relayed" badge of a NAS disc; absent where there is no NAS. */
  readonly nas?: NasClient;
  /** Saves the open disc's place (begun by the screen that opened it). */
  readonly places: PlaceSaver;
  /** A NAS disc's playback is in the address bar (playingRoute, once its pre-flight started it); Back closes it. */
  readonly history: NasHistory;
  readonly playingRoute: PlayingRoute;
  /** The person's disc preferences (the Settings menu; a fresh encode's pinned languages); none in tests that don't need them. */
  readonly preferences?: DiscPreferencesStore;
}

/**
 * What the key handlers need to name a key's user operation (keyActionUo), from the controller's latest snapshot rather
 * than the last render, so a key pressed right after a menu opens already goes to the menu.
 */
function uoContext(controller: PlayerController): { playing: boolean; popupShown: boolean } {
  const now = controller.getSnapshot();
  return { playing: (now.engineState === 'playing' || now.engineState === 'buffering') && !now.stillHeld && !(now.scanRate > 0 && now.scanRate < 1), popupShown: now.menuActive && now.popupAvailable };
}

/** A dismissible status message over the picture, with an optional `data-testid`. */
function Notice({ message, onDismiss, testId }: { message: string; onDismiss(): void; testId?: string }): ReactElement {
  return (
    <div className="notice" role="status" data-testid={testId}>
      {message}
      <button type="button" aria-label="Dismiss" onClick={onDismiss}>
        ×
      </button>
    </div>
  );
}

/**
 * The player: the canvas the engine draws on, the control bar (`ControlBar`), notices, and the overlays a disc needs: the
 * playlist picker, the on-screen remote, the encoding prompt for a subtitle file, the Next episode button and chapter
 * action of an encode, and the fullscreen hint on touch devices. It handles keys, mouse, touch (taps, double taps,
 * long presses) and the idle timer that hides the controls; over a disc menu the pointer and keys go to the disc and the
 * bar stays out of the way. `snapshot` drives everything shown. A NAS disc's playlist and time follow in the address
 * bar (`playingRoute`), and Back out of the play route closes the disc; `places` saves the place as the disc plays.
 * `nas` (absent without one) supplies the quality level, stored subtitles and Anime Tosho search of a NAS disc.
 */
export function PlayerScreen({ controller, snapshot, shaderModel, shaderState, nas, places, history, playingRoute, preferences }: PlayerScreenProps): ReactElement {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hdrCanvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [idle, setIdleState] = useState(false);
  /** Whether a hover pointer (moving over a disc menu) hid the controls, rather than the idle timer or a tap: a pause then keeps them hidden, since a real player draws nothing over a menu. */
  const [hiddenByHover, setHiddenByHover] = useState(false);
  const setIdle = (next: boolean, byHover = false): void => {
    setIdleState(next);
    setHiddenByHover(next && byHover);
  };
  const [activity, setActivity] = useState(0);
  const [pressed, setPressed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [caps] = useState(() => checkCapabilities());
  const [fullscreen] = useState(() => fullscreenKind(caps, new URLSearchParams(window.location.search).get('fullscreen')));
  /** Whether the Picture in Picture notice about subtitles and menus was shown for this disc. */
  const pipOverlaysNoticed = useRef(false);
  const [hintVisible, setHintVisible] = useState(() => evaluateFullscreenHint(fullscreen));
  const playing = snapshot.engineState === 'playing';
  /** The latest pointer position waiting for the next animation frame (moves are sent at most once per frame). */
  const pendingMove = useRef<{ x: number; y: number } | null>(null);
  /** Touch state: the previous tap, the delayed single-tap timer, whether the last pointerup was touch (its synthesized click is ignored). */
  const lastTap = useRef<Tap | null>(null);
  const tapTimer = useRef<number | null>(null);
  const idleRef = useRef(idle);
  idleRef.current = idle;
  const lastUpWasTouch = useRef(false);
  /** A touch on the video over a disc menu that may become a long press. */
  const press = useRef<Press | null>(null);
  /** Whether the controls showed at the last render (a tap at the bottom edge of a menu shows hidden ones). */
  const controlsVisibleRef = useRef(true);
  /** The last touch pointerdown on the video: a tap's position comes from it (see tapPoint). */
  const touchDown = useRef<PointerPoint | null>(null);

  useEffect(
    () => () => {
      if (tapTimer.current !== null) window.clearTimeout(tapTimer.current);
      if (press.current?.timer != null) window.clearTimeout(press.current.timer);
    },
    [],
  );

  // The address bar follows a NAS disc's playlist and time (a local or disc-server disc never started playingRoute).
  const { currentPlaylistId, timeUs, engineState } = snapshot;
  useEffect(() => playingRoute.update({ currentPlaylistId, timeUs, engineState }), [playingRoute, currentPlaylistId, timeUs, engineState]);
  // Each snapshot may save the place (PlaceSaver decides which ones do).
  const shaderSet = shaderState.selected;
  useEffect(() => places.observe(snapshot, shaderSet), [places, snapshot, shaderSet]);
  // A resumed (or carried-over) launch's settings, once the disc plays: volume, tracks and subtitle files.
  /** The place is saved before the disc closes: its registers are read while it is still open. */
  const savePlaceAndEnd = useCallback((): void => {
    void places.flushNow({ keepalive: false });
    places.end();
  }, [places]);
  // Back (or Forward) off the play route closes the NAS disc (or encoded episode); the landing screen then shows where it went.
  useEffect(
    () =>
      history.subscribe(() => {
        const here = history.route();
        if (playingRoute.encodeId !== null) {
          if (here?.kind === 'encodePlay' && here.encodeId === playingRoute.encodeId) return;
        } else if (playingRoute.discKey === null || here?.kind === 'play') return;
        playingRoute.stop();
        if (nas) levelSessionOf(nas).end();
        savePlaceAndEnd();
        controller.closeDisc();
      }),
    [history, playingRoute, controller, savePlaceAndEnd, nas],
  );
  // The NAS disc's quality level (the session knows the levels, the version playing and the last switch's notice).
  const levelSession = nas ? levelSessionOf(nas) : null;
  const levelState = useSyncExternalStore(
    useCallback((fn: () => void) => (levelSession ? levelSession.subscribe(fn) : () => undefined), [levelSession]),
    () => (levelSession ? levelSession.get() : null),
  );
  const [switchFailure, setSwitchFailure] = useState<string | null>(null);
  // The engine closed the disc after a failed switch: the level's lease goes with it.
  useEffect(() => {
    if (typeof snapshot.levelSwitch === 'object') levelSession?.end();
  }, [snapshot.levelSwitch, levelSession]);
  // A failure belongs to the disc it happened on: it goes when the session ends or another disc begins.
  const levelDiscId = levelState?.discId ?? null;
  useEffect(() => setSwitchFailure(null), [levelDiscId]);
  const switchTo = (at: { level: LevelId; audio: number }): void => {
    if (!nas || !levelSession || !levelState) return;
    setSwitchFailure(null);
    Promise.all([nas.discBase(levelState.discId), nas.session()])
      .then(([base, session]) => levelSession.switchTo(at, { controller, base, token: session.token }))
      .then(() => setSwitchFailure(null))
      .catch((err: unknown) => setSwitchFailure(`Couldn't switch quality: ${err instanceof Error ? err.message : String(err)}`));
  };
  // The MPEG or VC-1 decoder failed or can't keep up at Original on a NAS disc: the disc switches to the auto choice
  // among the re-encoded levels (once per open, as a Quality menu pick would) instead of playing on without a picture.
  const decoderTrouble = snapshot.videoDecoderTrouble;
  useEffect(() => {
    if (decoderTrouble === null || !levelSession) return;
    const at = levelSession.troubleSwitch({ reason: decoderTrouble, remoteDisc: snapshot.remoteDisc, playingAudio: snapshot.selectedAudio });
    if (at) switchTo(at);
  }, [decoderTrouble, levelSession]); // only a new trouble asks; the rest is read as it stands then
  // At a level the disc program chose an original audio stream the level doesn't carry: the level's audio follows it,
  // as the stream would change at Original, when the original's playlist has it.
  const levelAudioWanted = snapshot.levelAudioWanted;
  useEffect(() => {
    if (!levelAudioWanted || !levelSession || !levelState || levelState.at.level === 'original' || currentPlaylistId === null) return;
    const { stream } = levelAudioWanted;
    if (stream === levelState.at.audio || !levelSession.originalAudio(currentPlaylistId).some((t) => t.number === stream)) return;
    switchTo({ level: levelState.at.level, audio: stream });
  }, [levelAudioWanted, levelSession]); // only a new request asks; the rest is read as it stands then
  const atLevel = levelState !== null && levelState.at.level !== 'original';
  const quality = levelState
    ? {
        state: levelState,
        // from Original, the stream that plays goes on at the level (its number is the original's there)
        onPick: (level: LevelId) => switchTo(pickAt(levelState.at, level, snapshot.selectedAudio)),
        audio:
          atLevel && currentPlaylistId !== null && levelSession
            ? { tracks: levelSession.originalAudio(currentPlaylistId), current: levelState.at.audio, onPick: (n: number) => switchTo({ level: levelState.at.level, audio: n }) }
            : null,
      }
    : null;
  const levelInfo = levelState?.levels.find((l) => l.level === levelState.at.level);
  const badge = levelInfo ? badgeText(levelInfo) : null;
  const originalUnplayable = levelState?.levels.find((l) => l.level === 'original')?.reason === 'unplayable';
  const levelNotice = snapshot.levelSwitch === 'switching' ? 'Switching quality…' : typeof snapshot.levelSwitch === 'object' ? snapshot.levelSwitch.error : (switchFailure ?? levelState?.notice ?? null);
  /** The player's own close: a NAS disc's play route goes back to where Play was pressed (else the library). */
  const closeDisc = (): void => {
    const nasPlayback = playingRoute.discKey !== null;
    const encodePlayback = playingRoute.encodeId !== null;
    playingRoute.stop();
    if (nas) levelSessionOf(nas).end();
    savePlaceAndEnd();
    controller.closeDisc();
    if (nasPlayback) history.back(LIBRARY);
    else if (encodePlayback) history.back(ENCODES);
  };

  // An encoded episode: its show's next episode, the person's countdown setting, and the chapter action at this time.
  const encodeId = snapshot.encodeId;
  const discOpens = controller.discOpens;
  const [nextOf, setNextOf] = useState<{ readonly encodeId: string; readonly next: EncodeEpisode | null; readonly showName: string | null; readonly show: EncodeShow | null } | null>(null);
  useEffect(() => {
    if (!nas || encodeId === null) return;
    const parsed = parseEncodeId(encodeId);
    if (!parsed) return;
    const { title } = parsed;
    let live = true;
    // asked again while the NAS is still indexing its encodes
    const asking = untilIndexed(() => findEncodeShow(nas, title));
    asking.result.then(
      (show) => live && setNextOf({ encodeId, next: show ? nextEpisode(show, encodeId) : null, showName: show?.name ?? null, show }),
      (err: unknown) => {
        console.warn('finding the next episode failed', err);
        if (live) setNextOf({ encodeId, next: null, showName: null, show: null });
      },
    );
    return () => {
      live = false;
      asking.cancel();
    };
  }, [nas, encodeId]);
  const nextUp = encodeId !== null && nextOf?.encodeId === encodeId ? nextOf.next : null;
  // An encoded episode's Subtitles menu sources from the NAS: the stored uploads its source tags match, and the entry
  // (those tags) for the Anime Tosho search.
  const [encodeSubs, setEncodeSubs] = useState<{ readonly encodeId: string; readonly sources: EncodeSubtitleSources | null } | null>(null);
  useEffect(() => {
    if (!nas || encodeId === null) return;
    let live = true;
    const asking = untilIndexed(() => loadEncodeSubtitles(nas, encodeId));
    asking.result.then(
      (sources) => live && setEncodeSubs({ encodeId, sources }),
      (err: unknown) => console.warn("reading the episode's subtitle sources failed", err),
    );
    return () => {
      live = false;
      asking.cancel();
    };
  }, [nas, encodeId, discOpens]);
  const encodeSources = encodeId !== null && encodeSubs?.encodeId === encodeId ? encodeSubs.sources : null;
  const [countdown, setCountdown] = useState<boolean | null>(null);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const closePreferences = useCallback(() => setPreferencesOpen(false), []);
  const encodeOpen = encodeId !== null;
  useEffect(() => {
    if (!nas || !encodeOpen) return;
    let live = true;
    nas.playerSettings().then(
      (s) => live && setCountdown(s.nextEpisodeCountdown),
      (err: unknown) => {
        console.warn('reading the player settings failed', err);
        if (live) setCountdown((c) => c ?? false);
      },
    );
    return () => {
      live = false;
    };
  }, [nas, encodeOpen]);
  const setCountdownSetting = (on: boolean): void => {
    if (!nas) return;
    setCountdown(on);
    nas.putPlayerSettings({ nextEpisodeCountdown: on }).then(
      (s) => setCountdown(s.nextEpisodeCountdown),
      (err: unknown) => {
        setCountdown(!on);
        controller.showNotice('player-settings', `Couldn't save the setting: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  };
  const chapterHere = encodeId === null ? null : chapterAction(snapshot.chapters, snapshot.timeUs, snapshot.durationUs, nextUp !== null);
  const action: ChapterAction | null = chapterHere ?? (encodeId !== null && nextUp !== null && snapshot.engineState === 'ended' ? { kind: 'next-episode' } : null);
  /** Next episode: once per episode, however many times it is asked for (the button and its countdown). */
  const advancing = useRef<string | null>(null);
  const goNext = (): void => {
    const from = controller.getSnapshot();
    const fromId = from.encodeId;
    if (!nas || !nextUp || fromId === null || advancing.current === fromId) return;
    advancing.current = fromId;
    const to = nextUp.id;
    const names = playedTrackNames(from);
    const opens = controller.discOpens;
    // The episode is saved finished before anything moves on, and nothing saves it after (a later save would undo it).
    // Its notes (text files' sizes, the NAS subtitle) stay, should the next episode fail to open and this one play on.
    const finishing = places.finishNow();
    places.end({ keepNotes: true });
    // The address bar goes to the next episode now; nothing follows the old one meanwhile.
    playingRoute.stop();
    history.replace({ kind: 'encodePlay', encodeId: to, timeS: null, resume: false });
    void finishing
      .then((finished) => launchEncode({ nas, controller, places, playingRoute }, to, finished ? { settings: { settings: finished.settings, byLanguage: true, names } } : {}))
      .catch((err: unknown) => {
        advancing.current = null;
        if (controller.getSnapshot().encodeId === fromId && controller.discOpens === opens) {
          // the episode plays on: the address bar and its places follow it again (still finished, as it was saved)
          playingRoute.startEncode(fromId);
          history.replace({ kind: 'encodePlay', encodeId: fromId, timeS: Math.floor(controller.getSnapshot().timeUs / 1e6), resume: false });
          void resumeFinishedPlaces({ nas, controller, places }, fromId, opens).catch((e: unknown) => console.warn('saving the episode again failed', e));
        }
        controller.showNotice('next-episode', `Couldn't open the next episode: ${err instanceof Error ? err.message : String(err)}`);
      });
  };
  /** Subtitle files the user adds go to the engine, and are kept on this device for a resume here. */
  const loadSubtitleFiles = (files: readonly File[]): void => {
    void controller.loadSubtitleFiles(files);
    rememberSubtitleFiles(files);
  };
  // MKVs picked or dropped here are read once (in a worker) and their other text tracks offered in the Subtitles menu.
  const mkvCache = useMemo(() => new MkvPickCache((file) => extractInWorker(file, () => undefined)), []);
  const [mkvTracks, setMkvTracks] = useState<readonly MkvListedTrack[]>([]);
  const discOpensNow = controller.discOpens;
  useEffect(() => {
    mkvCache.clear();
    setMkvTracks([]);
  }, [mkvCache, discOpensNow]);
  /** A pick or a drop: each MKV becomes its track's file and fonts first, then the files go the way they always did. */
  const pickSubtitleFiles = (files: readonly File[]): void => {
    if (!files.some((f) => f.name.toLowerCase().endsWith('.mkv'))) return loadSubtitleFiles(files);
    const language = preferences ? (resolveDiscPreferences(preferences.current(), navigator.language).pgLanguage ?? null) : null;
    const opens = controller.discOpens;
    expandMkvPicks(files, { subtitleLanguage: language }, mkvCache.extract).then(
      (expanded) => {
        if (controller.discOpens !== opens) return; // the disc changed while the file was read: the pick isn't for this one
        for (const message of expanded.notices) controller.showNotice('mkv-subtitles', message);
        setMkvTracks(expanded.tracks);
        if (expanded.files.length > 0) loadSubtitleFiles(expanded.files);
      },
      (err: unknown) => controller.discOpens === opens && controller.showNotice('mkv-subtitles', `Couldn't read the subtitles: ${err instanceof Error ? err.message : String(err)}`),
    );
  };
  const pickMkvTrack = (t: MkvListedTrack): void => {
    const files = mkvCache.filesFor(t.source, t.track.number);
    if (!files) return;
    setMkvTracks((list) => markCurrentTrack(list, t.source, t.track.number));
    loadSubtitleFiles(files);
  };
  const rememberSubtitleFiles = (files: readonly File[]): void => {
    if (replacesTextSet(files)) {
      // a local pick replaces a stored subtitle, and one still loading (picked, or re-added for a resume)
      storedPicker?.supersede();
      launchSettings.supersede();
      setStoredActive(null);
      setFansubActive(null);
    }
    places.addTextFiles(files).catch((err: unknown) => console.warn('keeping the subtitle files failed', err));
  };

  // A NAS disc's stored subtitles (the ones owners uploaded), listed once per open; a local or disc-server disc has none.
  const nasDiscKey = nas ? playingRoute.discKey : null;
  const [stored, setStored] = useState<{ readonly discKey: string; readonly items: readonly StoredSubtitle[] } | null>(null);
  const [storedActive, setStoredActive] = useState<string | null>(null);
  /** The viewer's Anime Tosho pick placed last (its file, and the file and track it is), checked in the search's tracks. */
  const [fansubActive, setFansubActive] = useState<{ readonly fileName: string; readonly fileId: number; readonly track: number } | null>(null);
  useEffect(() => {
    setStored(null);
    setStoredActive(null);
    setFansubActive(null);
    if (!nas || nasDiscKey === null) return;
    let live = true;
    nas.subtitlesForDisc(nasDiscKey, { timeoutMs: STORED_LIST_TIMEOUT_MS }).then(
      (items) => {
        if (live) setStored({ discKey: nasDiscKey, items });
      },
      (err: unknown) => console.warn('listing the stored subtitles failed', err),
    );
    return () => {
      live = false;
    };
  }, [nas, nasDiscKey, discOpens]);
  // The viewer's season batch of Anime Tosho picks (it runs on the NAS regardless): its id, held beyond this disc for the
  // NAS pairing (season-batch-store), and the row it makes in the Subtitles menu while it runs and until dismissed.
  const [batchId, setBatchIdNow] = useState<string | null>(() => (nas ? heldSeasonBatch(nas) : null));
  const setBatchId = (id: string | null): void => {
    if (nas) holdSeasonBatch(nas, id);
    setBatchIdNow(id);
  };
  const seasonBatch = useFansubBatch(nas ?? null, batchId, menuOpen);
  // the NAS has forgotten it (a restart, or an hour after it ended): nothing left to show
  useEffect(() => {
    if (seasonBatch.gone) setBatchId(null);
  }, [seasonBatch.gone]);
  const subtitleBatch: SubtitleBatch | null =
    nas && batchId !== null && seasonBatch.batch
      ? {
          batch: seasonBatch.batch,
          onStop: () => {
            nas.stopBatch(batchId).then(seasonBatch.replace, (err: unknown) => console.warn('stopping the subtitle batch failed', err));
          },
          onDismiss: () => setBatchId(null),
        }
      : null;
  const [storedPicker] = useState(() => (nas ? new StoredSubtitlePicker({ nas, controller, places, snapshot: controller.getSnapshot }) : null));
  /** A stored subtitle picked from the menu (or for Up next): checked once placed. `at`: an encoded episode's placement. */
  const pickStoredWith = (picker: StoredSubtitlePicker, s: StoredSubtitle, at?: PickPlacement): Promise<boolean> =>
    picker.pick(s, undefined, at).then((placed) => {
      if (placed) {
        setStoredActive(s.id);
        setFansubActive(null);
      }
      return placed;
    });
  /** An Anime Tosho track lined up and loaded as the viewer's own pick (the search, or Up next): checked once placed. */
  const pickFansubWith = (picker: StoredSubtitlePicker, req: FansubPickRequest, origin: FansubOrigin, at?: PickPlacement): Promise<FansubPick | null> =>
    picker.pickFansub(req, origin, at).then((placed) => {
      if (placed) {
        setFansubActive({ fileName: placed.fileName, fileId: req.fileId, track: req.track });
        setStoredActive(null);
      }
      return placed;
    });
  /** The menu's pick: it replaces any files still being re-added for a resume. */
  const pickStored = (s: StoredSubtitle): void => {
    launchSettings.supersede();
    if (!storedPicker) return;
    // on a disc's playlist of several episodes, the ones stored for its other chapters load with it
    const set = encodeId === null && storedHere ? storedSet(storedHere, s) : [s];
    if (set.length > 1) {
      void storedPicker.pickSet(set).then((placed) => {
        if (placed) {
          setStoredActive(s.id);
          setFansubActive(null);
        }
      });
      return;
    }
    void pickStoredWith(storedPicker, s, encodePlacement(s));
  };
  /** An encoded episode's placement of a stored subtitle (`storedForEncode`); undefined for a disc's. */
  const encodePlacement = (s: StoredSubtitle): PickPlacement | undefined => {
    if (encodeId === null) return undefined;
    const startUs = encodeSources?.stored.find((x) => x.subtitle.id === s.id)?.startUs ?? 0;
    return { playlistId: ENCODE_PLAYLIST_ID, startUs: () => startUs, source: { discKey: s.attachment.discKey, playlistId: s.attachment.playlistId } };
  };
  const [launchSettings] = useState(
    () =>
      new LaunchSettingsApplier({
        controller,
        places,
        ...(nas && storedPicker
          ? {
              nas,
              pickStored: (s: StoredSubtitle, at?: PickPlacement) => pickStoredWith(storedPicker, s, at),
              pickFansub: (req: FansubPickRequest, origin: FansubOrigin, at?: PickPlacement) => pickFansubWith(storedPicker, req, origin, at),
              loadEncodeSubtitles: (id: string) => loadEncodeSubtitles(nas, id),
            }
          : {}),
        onStoredSubtitle: (id: string) => {
          setStoredActive(id);
          setFansubActive(null);
        },
        onFansubPick: (pick, fansub) => {
          setFansubActive({ fileName: pick.fileName, fileId: fansub.fileId, track: fansub.track });
          setStoredActive(null);
        },
        log: (message, err) => console.warn(message, err),
        ...(preferences ? { discPreferences: () => preferences.current() } : {}),
      }),
  );
  useEffect(() => launchSettings.observe(snapshot), [launchSettings, snapshot]);
  const storedHere =
    encodeId !== null
      ? (encodeSources?.stored.map((x) => x.subtitle) ?? null)
      : stored && currentPlaylistId !== null
        ? forPlaylist(stored.items, stored.discKey, currentPlaylistId)
        : null;
  // checked while its file is still the text set's (Remove takes it away)
  const storedActiveId = storedHere?.find((s) => s.id === storedActive && snapshot.subtitles?.text?.files.some((f) => f.name === s.fileName))?.id ?? null;
  const storedSubtitles = storedHere ? { items: storedHere, activeId: storedActiveId, onPick: pickStored } : null;
  // A NAS disc's Anime Tosho search, for the playlist playing: its box starts with the catalogue title's name
  // when the disc was opened from it (this person sees titles), else the disc's name.
  const about = playingRoute.about;
  // The title over the picture, shown with the controls: an encoded episode's show and episode; a disc's series (when it
  // was opened from one) with the episode its playlist and time are, once the series' episodes are read; else its name.
  const aboutTitleId = nas && nasDiscKey !== null ? (about?.title?.id ?? null) : null;
  const [titleDetail, setTitleDetail] = useState<{ readonly id: string; readonly detail: TitleDetail } | null>(null);
  useEffect(() => {
    if (!nas || aboutTitleId === null) return;
    let live = true;
    nas.title(aboutTitleId).then(
      (detail) => live && setTitleDetail({ id: aboutTitleId, detail }),
      (err: unknown) => console.warn("reading the title's episodes failed", err),
    );
    return () => {
      live = false;
    };
  }, [nas, aboutTitleId]);
  const playerTitle =
    encodeId !== null
      ? encodeTitle(nextOf?.encodeId === encodeId ? nextOf.show : null, encodeId)
      : discTitle(about, titleDetail !== null && titleDetail.id === aboutTitleId ? titleDetail.detail : null, { playlistId: snapshot.currentPlaylistId, timeS: snapshot.timeUs / 1e6 });
  const fansubHere = fansubActive && snapshot.subtitles?.text?.files.some((f) => f.name === fansubActive.fileName) ? fansubActive : null;
  // An encoded episode's search lines a pick up on its source disc's playlist (when the NAS has the disc; else the pick
  // keeps its own timing), with the show's name to start the box, and the release's file of this episode's number.
  const encodeSource = encodeSources && hasSource(encodeSources.entry) ? encodeSources.entry : null;
  /** Starts a season batch and follows it; a batch of this person's already running is followed instead. */
  const startSeasonBatch = (n: NasClient, req: FansubBatchRequest): Promise<void> =>
    n.startBatch(req).then(
      (b) => {
        setBatchId(b.id);
        seasonBatch.replace(b);
      },
      (err: unknown) => {
        if (err instanceof NasHttpError && err.code === 'batch-running' && err.detail.id !== undefined) {
          setBatchId(err.detail.id);
          return;
        }
        throw err;
      },
    );
  /** The request a set of picks is on now, for the search's progress bar. */
  const setStep = useRef<FansubPickRequest | null>(null);
  /** The playing disc playlist's episodes, when it holds several: an Anime Tosho pick then loads a file for each. */
  const episodes = encodeId === null ? episodeParts(snapshot.episodeStarts, snapshot.durationUs) : null;
  const toshoSearch: ToshoSearch | null =
    encodeId !== null
      ? nas && storedPicker && encodeSource
        ? {
            query: defaultQuery(nextOf?.encodeId === encodeId ? nextOf.showName : null, ''),
            search: (q) => nas.searchTosho(q),
            release: (id) =>
              nas.toshoRelease(id, encodeSource.discKey, encodeSource.playlistId).then((listed) => ({
                ...listed,
                matchedFileId: listed.files.find((f) => f.episode === encodeSource.episode)?.id ?? null,
              })),
            pick: (releaseId: number, fileId: number, t: ToshoTrack, _files: readonly ToshoFile[], _matched: number | null, timing?: FansubPickTiming) => {
              // the search's pick replaces any files still being re-added for a resume
              launchSettings.supersede();
              const req = { fileId, track: t.track, discKey: encodeSource.discKey, playlistId: encodeSource.playlistId, ...(timing ? { timing } : {}) };
              const at: PickPlacement = {
                playlistId: ENCODE_PLAYLIST_ID,
                startUs: (p) => encodePickStartUs(p, encodeSource.episodeStartMs),
                source: { discKey: encodeSource.discKey, playlistId: encodeSource.playlistId },
              };
              return pickFansubWith(storedPicker, req, { releaseId, trackName: t.name }, at).then((p) => p !== null);
            },
            pickStage: (fileId: number, track: number) => nas.pickStatus({ fileId, track, discKey: encodeSource.discKey, playlistId: encodeSource.playlistId }),
            // no season batch on an encoded episode yet: Up next onto an encode finds its pick by the file's own
            // episode number and the next encode's source, which the batch's picks don't match (docs/known-issues.md)
            active: fansubHere,
          }
        : null
      : nas && storedPicker && nasDiscKey !== null && currentPlaylistId !== null
      ? {
          query: defaultQuery(about?.title?.name ?? null, about?.discName ?? ''),
          search: (q) => nas.searchTosho(q, about?.title?.id),
          release: (id) => nas.toshoRelease(id, nasDiscKey, currentPlaylistId, episodes?.length),
          pick: (releaseId: number, fileId: number, t: ToshoTrack, files: readonly ToshoFile[], matchedFileId: number | null, timing?: FansubPickTiming) => {
            // the search's pick replaces any files still being re-added for a resume
            launchSettings.supersede();
            const req = { fileId, track: t.track, discKey: nasDiscKey, playlistId: currentPlaylistId, ...(timing ? { timing } : {}) };
            // a playlist of several episodes: each episode gets its own file, counted from the file the NAS matched to the
            // first episode, or (where it matched none) from the picked file as the episode playing
            const file = files.find((f) => f.id === fileId);
            const first = files.find((f) => f.id === matchedFileId) ?? null;
            const tracks = episodes && file ? setTracks(files, file, t, episodes, controller.getSnapshot().timeUs, first) : null;
            if (!episodes || !tracks) return pickFansubWith(storedPicker, req, { releaseId, trackName: t.name }).then((p) => p !== null);
            const picks = tracks.map((x, i) => (x ? { req: { ...req, ...x, part: episodes[i]! }, startUs: episodes[i]!.fromMs * 1000 } : null));
            return storedPicker.pickFansubSet(picks, { releaseId, trackName: t.name }, (r) => (setStep.current = r)).then((placed) => {
              setStep.current = null;
              // an older NAS knows no parts: the one track for the whole title, as before
              if (placed === 'unsupported') return pickFansubWith(storedPicker, req, { releaseId, trackName: t.name }).then((p) => p !== null);
              if (placed) {
                setFansubActive({ fileName: placed.find((p) => p !== null)!.fileName, fileId, track: t.track });
                setStoredActive(null);
              }
              return placed !== null;
            });
          },
          ...(episodes ? { episodes: episodes.length } : {}),
          // a set's bar follows the episode being fetched now
          pickStage: (fileId: number, track: number) => nas.pickStatus(setStep.current ?? { fileId, track, discKey: nasDiscKey, playlistId: currentPlaylistId }),
          otherEpisodes: (releaseId: number, trackName: string) => nas.batchPreview({ releaseId, trackName, discKey: nasDiscKey, playlistId: currentPlaylistId }),
          startBatch: (releaseId: number, trackName: string, timing?: FansubPickTiming) =>
            startSeasonBatch(nas, { releaseId, trackName, discKey: nasDiscKey, playlistId: currentPlaylistId, ...(timing ? { timing } : {}) }),
          active: fansubHere,
        }
      : null;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    controller.attachVideoElement(video);
    return () => {
      exitPresentation(video, document);
      controller.detachVideoElement(video);
    };
  }, [controller]);

  // Picture in Picture and the video's own fullscreen show the element path's <video>: a tap there on the canvas path
  // moves the playlist to the element path first (video-presentation.ts)
  const presentVideo = (mode: PresentationMode): void => {
    const video = videoRef.current;
    if (!video) return;
    if (presentedAs(video, document) === mode) {
      exitPresentation(video, document);
      return;
    }
    const blocked = presentBlocked(mode, controller.getSnapshot());
    if (blocked) {
      controller.showNotice('video-fullscreen', blocked);
      return;
    }
    const ready = (): boolean => controller.getSnapshot().videoElement && video.readyState >= 1;
    void present({
      elementReady: ready,
      preferElement: () => controller.preferElement(),
      waitForElement: (ms) => pollUntil(ready, ms),
      enter: () => enterPresentation(mode, video, caps.pip),
    }).then((result) => {
      const message = presentMessage(mode, result);
      if (message) {
        controller.showNotice(mode === 'pip' ? 'pip' : 'video-fullscreen', message);
        return;
      }
      controller.dismissNotice(mode === 'pip' ? 'pip' : 'video-fullscreen'); // a "tap again" from before
      const overlays = overlayNotice(mode, controller.getSnapshot());
      if (overlays && !pipOverlaysNoticed.current) {
        pipOverlaysNoticed.current = true;
        controller.showNotice('pip-overlays', overlays);
      }
    });
  };
  const toggleAnyFullscreen = (): void => {
    if (fullscreen === 'video') presentVideo('fullscreen');
    else if (fullscreen && rootRef.current) toggleFullscreen(document, rootRef.current, fullscreen);
  };

  // the system shows the element alone: it ends when the element path stops for good (a canvas playlist, or none), and
  // the video's own fullscreen ends when a disc menu comes up, so the menu can be used
  const menuUp = snapshot.menuActive || snapshot.bdjMenuVisible;
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const mode = presentedAs(video, document);
    if (mode === 'fullscreen' && menuUp) exitPresentation(video, document);
    if (!mode || snapshot.videoElement) return;
    const id = window.setTimeout(() => {
      if (!controller.getSnapshot().videoElement) exitPresentation(video, document);
    }, PRESENTATION_GRACE_MS);
    return () => window.clearTimeout(id);
  }, [controller, snapshot.videoElement, menuUp]);
  useEffect(() => {
    pipOverlaysNoticed.current = false;
  }, [snapshot.playlists]);

  useEffect(() => {
    // subtitles and menus over HDR video go here, at graphics white, where the browser can present them so
    const canvas = hdrCanvasRef.current;
    if (canvas) controller.attachHdrCanvas(canvas, hdrOverlayOptions(location.search));
  }, [controller]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    controller.attachCanvas(canvas);
    const observer = new ResizeObserver(([entry]) => {
      const dpr = window.devicePixelRatio || 1;
      controller.resize(entry.contentRect.width * dpr, entry.contentRect.height * dpr);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [controller]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Any key shows the controls again, like mouse movement does, except a key that goes to a disc menu:
      // the bar never comes over the menu.
      const modified = e.ctrlKey || e.metaKey || e.altKey;
      const shown = controller.getSnapshot();
      const inMenu = shown.menuActive || shown.bdjMenuVisible;
      const textEntry = e.target instanceof HTMLTextAreaElement || (e.target instanceof HTMLInputElement && e.target.type !== 'range');
      if (keyWakesControls(modified || textEntry ? null : keyToAction(e.key, { menuActive: inMenu, bdj: shown.bdjActive }), inMenu)) {
        setIdle(false);
        setActivity((a) => a + 1);
      }
      if (modified) return;
      const target = e.target;
      if (target instanceof HTMLTextAreaElement) return;
      if (target instanceof Element && target.closest('.audio-menu-list, .shader-dialog')) return; // an open audio or subtitle menu handles its own keys
      if (controller.getSnapshot().encodingPrompt) return; // the encoding dialog is modal
      if (document.querySelector('.disc-prefs-backdrop')) return; // so is Disc preferences: its own keys only
      if (target instanceof HTMLInputElement) {
        if (target.type !== 'range') return;
        // Only the volume slider keeps its native arrow-key stepping; on the seek bar arrows seek by 10 s.
        if (e.key.startsWith('Arrow') && target.dataset.role === 'volume') return;
      }
      // a BD-J menu on screen takes the arrows, Enter and digits as an HDMV menu does
      const now = controller.getSnapshot();
      const menuActive = now.menuActive || now.bdjMenuVisible;
      if (target instanceof HTMLButtonElement) {
        // A focused button keeps Space and Enter, except that while a disc menu is shown Enter is the menu's OK: after
        // clicking Pop-up or Top Menu the focus stays there, and a second click would close or restart the menu.
        // Dialogs over the player (the picker) keep Enter.
        if (e.key === ' ') return;
        if (e.key === 'Enter' && (!menuActive || target.closest('.picker-backdrop'))) return;
      }
      const action = keyToAction(e.key, { menuActive, bdj: now.bdjActive, audioOnly: now.audioOnly });
      if (!action) return;
      e.preventDefault();
      const op = keyActionUo(action, uoContext(controller));
      if (op && !controller.allow(op)) return;
      switch (action.type) {
        case 'togglePlay':
          controller.togglePlay();
          break;
        case 'seekBy':
          controller.seekBy(action.deltaUs);
          break;
        case 'fastForward':
          controller.fastForward();
          break;
        case 'rewind':
          controller.rewind();
          break;
        case 'frameStep':
          controller.frameStep();
          break;
        case 'frameBack':
          controller.frameBack();
          break;
        case 'slowMotion':
          controller.slowMotion();
          break;
        case 'volumeBy':
          controller.adjustVolume(action.delta);
          break;
        case 'fullscreen':
          toggleAnyFullscreen();
          break;
        case 'cycleAngle':
          controller.cycleAngle();
          break;
        case 'togglePip':
          controller.toggleSecondaryVideo();
          break;
        case 'toggleSecondaryAudio':
          controller.toggleSecondaryAudio();
          break;
        case 'cycleAudio':
          controller.cycleAudio();
          break;
        case 'cycleSubtitles':
          controller.cycleSubtitles();
          break;
        case 'cycleShaders':
          void shaderModel.cycle().catch((e) => console.error('shader cycle failed', e));
          break;
        case 'subtitleOffset':
          controller.shiftSubtitles(action.deltaMs);
          break;
        case 'menuKey':
          // the key's press now and its release at keyup: a BD-J application hears both
          controller.menuKey(action.key, e.repeat, 'press');
          held.add(e.key);
          break;
      }
    };
    /** Menu keys that went down and have not come up. */
    const held = new Set<string>();
    const onKeyUp = (e: KeyboardEvent): void => {
      if (!held.delete(e.key)) return;
      const now = controller.getSnapshot();
      // the context of the release may differ from the press's (the menu closed): the key is named as a menu key would be
      const action = keyToAction(e.key, { menuActive: true, bdj: now.bdjActive });
      if (action?.type === 'menuKey') controller.menuKey(action.key, false, 'release');
    };
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [controller, shaderModel]);

  useEffect(() => {
    if (!pressed) return;
    // The release can land outside the player (or on a control that hid meanwhile), so listen on the window.
    const release = (): void => {
      setPressed(false);
      setActivity((a) => a + 1);
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, [pressed]);

  useEffect(() => {
    // holding a control (e.g. the seek thumb), an open menu, or the remote over a disc menu keeps the controls up
    if (!controlsMayIdle({ playing, pressed, menuOpen, remoteOpen, inMenu: snapshot.menuActive || snapshot.bdjMenuVisible })) return;
    const timer = window.setTimeout(() => {
      if (!idleRef.current) setIdle(true); // controls a hover pointer already hid stay marked as hidden by it
    }, HIDE_CONTROLS_MS);
    return () => window.clearTimeout(timer);
  }, [playing, activity, pressed, menuOpen, remoteOpen, snapshot.menuActive, snapshot.bdjMenuVisible]);

  const trackNotice = snapshot.notices.find((n) => n.code === 'audio-track')?.message;
  useEffect(() => {
    if (!trackNotice) return;
    const timer = window.setTimeout(() => controller.dismissNotice('audio-track'), 3000);
    return () => window.clearTimeout(timer);
  }, [controller, trackNotice]);

  const angleNotice = snapshot.notices.find((n) => n.code === 'angle')?.message;
  useEffect(() => {
    if (!angleNotice) return;
    const timer = window.setTimeout(() => controller.dismissNotice('angle'), 3000);
    return () => window.clearTimeout(timer);
  }, [controller, angleNotice]);

  const offsetNotice = snapshot.notices.find((n) => n.code === 'subtitle-offset')?.message;
  useEffect(() => {
    if (!offsetNotice) return;
    const timer = window.setTimeout(() => controller.dismissNotice('subtitle-offset'), OFFSET_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [controller, offsetNotice]);

  const answerEncoding = useCallback((encoding: string | null) => void controller.answerEncoding(encoding), [controller]);

  /** Dropped subtitle files and fonts (or folders of them) load as the subtitle set; nothing opens in the tab. */
  const onDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (e.dataTransfer.types.includes('Files')) e.preventDefault();
  };
  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    if (snapshot.currentPlaylistId === null) return;
    // read synchronously: the item list is unusable once the event returns
    void collectDroppedFiles(e.dataTransfer.items).then((files) => {
      const { subtitles, fonts } = splitPick(files);
      if (subtitles.length || fonts.length) pickSubtitleFiles([...subtitles, ...fonts]);
    });
  };

  // The first tap a BD-J menu ignores opens the remote, with the controls it sits over, once per menu (with the notice):
  // a remote the user closes stays closed until the next menu.
  // A touch on an HDMV menu that hit no button shows the controls, since a touch has no other way back to them; a mouse click that missed leaves them.
  // (On a BD-J menu the ignored-tap rule below opens the remote with them.)
  const lastMenuClickPointer = useRef('mouse');
  const tapMisses = snapshot.menuTapMisses;
  const seenTapMisses = useRef(tapMisses);
  useEffect(() => {
    if (tapMisses === seenTapMisses.current) return;
    seenTapMisses.current = tapMisses;
    if (!missedMenuTapShowsControls(lastMenuClickPointer.current)) return;
    setIdle(false);
    setActivity((a) => a + 1);
  }, [tapMisses]);

  const remoteRequests = snapshot.bdjRemoteRequests;
  const seenRemoteRequests = useRef(remoteRequests);
  useEffect(() => {
    if (remoteRequests === seenRemoteRequests.current) return;
    seenRemoteRequests.current = remoteRequests;
    setRemoteOpen(true);
    setIdle(false);
    setActivity((a) => a + 1);
  }, [remoteRequests]);

  const tapNotice = snapshot.notices.find((n) => n.code === 'bdj-tap-ignored');
  useEffect(() => {
    if (!tapNotice) return;
    const timer = window.setTimeout(() => controller.dismissNotice('bdj-tap-ignored'), TAP_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [controller, tapNotice]);

  const maskedNotice = snapshot.notices.find((n) => n.code === 'uo-masked');
  useEffect(() => {
    if (!maskedNotice) return;
    const timer = window.setTimeout(() => controller.dismissNotice('uo-masked'), 3000);
    return () => window.clearTimeout(timer);
  }, [controller, maskedNotice]);

  // A BD-J title hears the mouse wherever it is over the picture (BDJ_EVENT_MOUSE), as libbluray's hosts send it.
  const onCanvasPointerMove = (e: PointerEvent<HTMLCanvasElement>): void => {
    if (e.pointerType === 'touch') {
      const p = press.current;
      if (p && p.id === e.pointerId && !p.moved && beyondLongPressSlop(p, { x: e.clientX, y: e.clientY })) {
        p.moved = true; // a drag, not a long press
        if (p.timer !== null) window.clearTimeout(p.timer);
        p.timer = null;
      }
      return;
    }
    if (!(snapshot.menuActive || snapshot.bdjActive)) return;
    const point = toMenuSpace(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
    if (!point) return;
    const first = pendingMove.current === null;
    pendingMove.current = point;
    if (!first) return;
    requestAnimationFrame(() => {
      const p = pendingMove.current;
      pendingMove.current = null;
      if (p) controller.pointer('move', p.x, p.y);
    });
  };

  /** Ends a pending long press (its timer); returns whether it had already shown the controls. */
  const endPress = (pointerId?: number): boolean => {
    const p = press.current;
    if (!p || (pointerId !== undefined && p.id !== pointerId)) return false;
    if (p.timer !== null) window.clearTimeout(p.timer);
    press.current = null;
    return p.fired;
  };

  // A touch held still over a disc menu shows the controls once LONG_PRESS_MS pass, with the finger still down, and is not
  // sent to the disc: the way back to the controls when every tap on the picture goes to the disc.
  // The press starts at the pointerdown's position, as a tap's position does (tapPoint).
  const onCanvasPointerDown = (e: PointerEvent<HTMLCanvasElement>): void => {
    if (e.pointerType !== 'touch') return;
    touchDown.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    endPress();
    const now = controller.getSnapshot();
    if (!(now.menuActive || now.bdjMenuVisible)) return; // outside a menu a long touch is an ordinary tap
    const p: Press = { id: e.pointerId, x: e.clientX, y: e.clientY, downAt: performance.now(), moved: false, fired: false, timer: null };
    p.timer = window.setTimeout(() => {
      p.timer = null;
      const s = controller.getSnapshot();
      if (!isMenuLongPress({ inMenu: s.menuActive || s.bdjMenuVisible, heldMs: performance.now() - p.downAt, moved: p.moved })) return;
      p.fired = true;
      setIdle(false);
      setActivity((a) => a + 1);
    }, LONG_PRESS_MS);
    press.current = p;
  };

  const onCanvasPointerUp = (e: PointerEvent<HTMLCanvasElement>): void => {
    lastUpWasTouch.current = e.pointerType === 'touch';
    if (e.pointerType !== 'touch') return;
    // where the finger went down: iPadOS can report a touch's pointerup at (0, 0) (tapPoint)
    const at = tapPoint(touchDown.current, { id: e.pointerId, x: e.clientX, y: e.clientY });
    touchDown.current = null;
    if (endPress(e.pointerId)) {
      // the long press showed the controls: no click for the disc, and no tap to pair with
      lastTap.current = null;
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const tap: Tap = { x: at.x - rect.left, timeMs: e.timeStamp };
    // the snapshot the engine last sent: the tap is mapped with the canvas rectangle as it is now (after a rotation too)
    const now = controller.getSnapshot();
    const action = classifyTap(lastTap.current, tap, {
      width: rect.width,
      menuActive: now.menuActive,
      bdjMenuVisible: now.bdjMenuVisible,
      offPicture: offPicture(at.x, at.y, rect), // a letterbox or pillarbox band: nothing there reaches the disc
      controlsShown: controlsVisibleRef.current,
    });
    lastTap.current = pairableTap(action, tap);
    if (tapTimer.current !== null) {
      window.clearTimeout(tapTimer.current);
      tapTimer.current = null;
    }
    switch (action) {
      case 'menuClick': {
        const point = toMenuSpace(at.x, at.y, rect);
        if (point) {
          lastMenuClickPointer.current = e.pointerType;
          controller.pointer('click', point.x, point.y);
        }
        break;
      }
      case 'showControls':
        setIdle(false);
        setActivity((a) => a + 1);
        break;
      case 'seekBack':
      case 'seekForward': {
        const op = keyActionUo({ type: 'seekBy', deltaUs: 0 }, uoContext(controller));
        if (op && !controller.allow(op)) break;
        controller.seekBy(action === 'seekForward' ? 10_000_000 : -10_000_000);
        break;
      }
      case 'toggleControls': {
        // Delayed so that the first tap of a double tap doesn't flash the controls.
        tapTimer.current = window.setTimeout(() => {
          tapTimer.current = null;
          const next = idleAfterTap(idleRef.current, controller.getSnapshot().engineState);
          if (next === idleRef.current) return;
          setIdle(next);
          if (!next) setActivity((a) => a + 1);
        }, DOUBLE_TAP_MS);
        break;
      }
      case 'none':
        break;
    }
  };

  const onCanvasClick = (e: MouseEvent<HTMLCanvasElement>): void => {
    if (lastUpWasTouch.current) {
      lastUpWasTouch.current = false; // the click the browser synthesized after a tap, already handled on pointerup
      return;
    }
    const now = controller.getSnapshot();
    if (!(now.menuActive || now.bdjMenuVisible)) {
      controller.togglePlay();
      return;
    }
    const point = toMenuSpace(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
    if (point) {
      lastMenuClickPointer.current = 'mouse'; // a click event from a mouse or pen (a touch's is ignored above)
      controller.pointer('click', point.x, point.y);
    }
  };

  /** A menu key from the control bar or the remote: checked against the UO mask like the keyboard. */
  const sendMenuKey = (key: MenuKey): void => {
    const op = keyActionUo({ type: 'menuKey', key }, uoContext(controller));
    if (op && !controller.allow(op)) return;
    controller.menuKey(key);
  };

  const wake = (): void => {
    setIdle(false);
    setActivity((a) => a + 1);
  };

  const isVideoTouch = (e: PointerEvent<HTMLElement>): boolean => e.pointerType === 'touch' && e.target === canvasRef.current;

  const inMenu = snapshot.menuActive || snapshot.bdjMenuVisible;
  const controlsVisible = controlsShown({ idle, playing, inMenu, hiddenByHover });
  controlsVisibleRef.current = controlsVisible;

  /**
   * A pointer move or press anywhere in the player. Over a disc menu a mouse or pen wakes the bar only at the bottom edge
   * (or over the bar it woke) and hides it at once elsewhere, so the bar never covers the menu; otherwise any move wakes it, and a touch on the
   * video is left to the tap handling.
   */
  const onPlayerPointer = (e: PointerEvent<HTMLDivElement>): void => {
    if (isVideoTouch(e)) return;
    const now = controller.getSnapshot();
    const root = rootRef.current;
    if (!root || !isHoverPointer(e.pointerType) || !(now.menuActive || now.bdjMenuVisible)) {
      wake();
      return;
    }
    const bar = controlsVisible ? root.querySelector('.control-bar') : null;
    const effect = menuPointerEffect({
      y: e.clientY,
      playerBottom: root.getBoundingClientRect().bottom,
      barTop: bar ? bar.getBoundingClientRect().top : null,
      overControls: e.target instanceof Element && e.target.closest('.control-bar, .remote-pad') !== null,
      held: pressed || menuOpen || remoteOpen,
    });
    if (effect === 'wake') wake();
    else if (effect === 'hide') setIdle(true, true);
  };
  // No current playlist (first pick, failed pick) shows the picker — but not while a pick is still loading, nor while a
  // BD-J title runs (Java opens its playlists itself; the Playlists button still opens the picker).
  // An encoded episode has no playlists to pick: its errors show in the notices, and Close is in the bar.
  const showPicker = encodeId === null && (pickerOpen || (snapshot.currentPlaylistId === null && snapshot.engineState !== 'loading' && !snapshot.bdjActive));

  return (
    <div
      ref={rootRef}
      className={`player${controlsVisible ? '' : ' idle'}${inMenu ? ' in-menu' : ''}`}
      data-testid="player"
      data-state={snapshot.engineState}
      data-playlist={snapshot.currentPlaylistId ?? undefined}
      data-audio-tracks={snapshot.audioTracks.length}
      data-menu-active={snapshot.menuActive}
      data-bdj-menu={snapshot.bdjMenuVisible}
      onPointerMove={onPlayerPointer}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onPointerDown={(e) => {
        setPressed(true);
        if (!isVideoTouch(e)) {
          // A touch off the video cancels a pending single tap: it would otherwise hide the controls just woken.
          if (tapTimer.current !== null) {
            window.clearTimeout(tapTimer.current);
            tapTimer.current = null;
          }
          onPlayerPointer(e);
        } // a touch on the video shows or hides the controls on its own, after the double-tap window
      }}
    >
      <video ref={videoRef} className="player-video" data-testid="video-element" muted playsInline hidden={!snapshot.videoElement} />
      <canvas
        ref={canvasRef}
        className={`player-canvas${snapshot.menuActive && snapshot.pointerButton !== null ? ' over-button' : ''}`}
        data-testid="video-canvas"
        onPointerDown={onCanvasPointerDown}
        onPointerMove={onCanvasPointerMove}
        onPointerUp={onCanvasPointerUp}
        onPointerCancel={(e) => endPress(e.pointerId)}
        onContextMenu={(e) => {
          if (press.current) e.preventDefault(); // a long press over a menu shows the controls, not the browser's menu
        }}
        onClick={onCanvasClick}
      />
      <canvas ref={hdrCanvasRef} className="player-hdr-canvas" data-testid="hdr-overlay-canvas" aria-hidden="true" />
      <div className="notices">
        {/* not over a disc menu, whose own buttons may sit in that corner: the title list still closes the disc */}
        {controlsVisible && !showPicker && !menuUp && (
          <div className="player-top">
            <button type="button" className="player-back" data-testid="player-back" aria-label="Back" title="Back" onClick={closeDisc}>
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {playerTitle && (
              <div className="player-title" data-testid="player-title">
                <span className="player-title-name" lang={nameLang(playerTitle.title)}>
                  {playerTitle.title}
                </span>
                {playerTitle.line !== null && (
                  <span className="player-title-line" lang={nameLang(playerTitle.line)}>
                    {playerTitle.line}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        {nas && snapshot.rtcDisc && <RelayBadge nas={nas} />}
        {badge && (
          <span className="level-badge" data-testid="level-badge">
            {badge}
            {originalUnplayable ? " (this disc's video can't play here as it is)" : ''}
          </span>
        )}
        <HdrBadge active={snapshot.videoHdr} />
        {levelNotice && (
          <div className="notice" role="status" data-testid="level-notice">
            {levelNotice}
          </div>
        )}
        {snapshot.error && (
          <div className="error-banner" role="alert" data-testid="error">
            {snapshot.error.message}
          </div>
        )}
        {snapshot.notices.map((n) => (
          <Notice key={n.code} message={n.message} onDismiss={() => controller.dismissNotice(n.code)} />
        ))}
        {hintVisible && (
          <Notice
            message={FULLSCREEN_HINT_TEXT}
            testId="fullscreen-hint"
            onDismiss={() => {
              setHintVisible(false);
              const storage = safeLocalStorage();
              if (storage) markFullscreenHintDismissed(storage);
            }}
          />
        )}
      </div>
      <AlbumCaption audioOnly={snapshot.audioOnly} albumTitle={snapshot.albumTitle} chapters={snapshot.chapters} timeUs={snapshot.timeUs} />
      {snapshot.engineState === 'buffering' && <div className="spinner" aria-label="Buffering" />}
      {showPicker && (
        <PlaylistPicker
          playlists={snapshot.playlists}
          usesBdj={snapshot.usesBdj}
          bdjSupported={snapshot.bdjSupported}
          bdjMissing={snapshot.bdjMissing}
          titles={snapshot.indexTitles?.titles}
          onPickTitle={(title) => {
            setPickerOpen(false);
            controller.playTitle(title);
          }}
          messages={[...(snapshot.error ? [snapshot.error.message] : []), ...snapshot.notices.filter((n) => n.code.startsWith('unsupported-')).map((n) => n.message)]}
          onPick={(id) => {
            setPickerOpen(false);
            controller.playPlaylist(id);
          }}
          onClose={snapshot.currentPlaylistId === null && !snapshot.bdjActive ? undefined : () => setPickerOpen(false)}
          onCloseDisc={closeDisc}
        />
      )}
      {remoteOpen && controlsVisible && (snapshot.indexTitles || snapshot.bdjActive) && <RemotePad onKey={sendMenuKey} colours={snapshot.bdjActive} />}
      {action && (
        <div className="chapter-actions" data-testid="chapter-action">
          <ChapterActionButton
            key={`${encodeId}:${action.kind}`}
            action={action}
            countdown={countdown === true}
            held={countdownHeld(snapshot.engineState)}
            onSkip={(us) => controller.seek(us)}
            onNext={goNext}
          />
        </div>
      )}
      {snapshot.encodingPrompt && <EncodingPrompt fileName={snapshot.encodingPrompt.names.join(', ')} onAnswer={answerEncoding} />}
      {preferences && preferencesOpen && <DiscPreferencesDialog source={preferences} kind={encodeId !== null ? 'encode' : 'disc'} locale={navigator.language} onClose={closePreferences} />}
      <ControlBar
        controller={controller}
        snapshot={snapshot}
        shaderModel={shaderModel}
        shaderState={shaderState}
        visible={controlsVisible}
        onOpenPlaylists={() => setPickerOpen(true)}
        onFullscreen={fullscreen ? toggleAnyFullscreen : undefined}
        onPictureInPicture={caps.pip ? () => presentVideo('pip') : undefined}
        onMenuKey={sendMenuKey}
        remoteOpen={remoteOpen}
        onToggleRemote={() => setRemoteOpen((o) => !o)}
        onMenuOpenChange={setMenuOpen}
        onSubtitleFiles={rememberSubtitleFiles}
        onPickSubtitleFiles={pickSubtitleFiles}
        mkvTracks={mkvTracks}
        onPickMkvTrack={pickMkvTrack}
        storedSubtitles={storedSubtitles}
        toshoSearch={toshoSearch}
        subtitleBatch={subtitleBatch}
        quality={quality}
        encode={encodeId !== null ? { countdown, onCountdown: setCountdownSetting, onClose: closeDisc } : null}
        {...(preferences ? { onPreferences: () => setPreferencesOpen(true) } : {})}
      />
    </div>
  );
}
