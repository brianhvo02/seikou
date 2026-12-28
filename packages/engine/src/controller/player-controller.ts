import { pickedSubtitles, splitPick } from './drop-files';
import type { RemoteDiscSpec } from '../disc/disc-spec';
import type { PlaylistSummary } from '../disc/open-disc';
import type { PlayerSettings } from '../disc/player-settings';
import type { UoOp } from '../hdmv/uo-mask';
import type { Chapter } from '../nav/timeline';
import type { MemoryProfileName } from '../memory-profile';
import type { AudioChannelsChoice } from '../audio/channel-map';
import type { StereoMode, AudioTrack, BufferRequest, ElementPreference, EncodeSpec, EngineCommand, EngineEvent, ErrorCode, MenuKey, PlaceState, PlaybackState, ShaderSetData, ShaderState, StartPoint, SubtitleChoice, Telemetry, VideoDecoderSpeed, VideoPath, DeinterlaceMode, VisualizerMode } from '../protocol';
import { VIDEO_PROBE_DEADLINE_MS } from '../protocol';
import { elementCheck } from './element-caps';
import { type ElementAnswer, ElementVideoOutput, type MediaSourceLike, vttCueText } from './element-output';
import { trackLabel } from './language';
import { DROP_WARN_RATE, DropMeter } from './drop-meter';

/** A message for the user. Notices are kept by `code`: a new one replaces the one with the same code. */
export interface Notice {
  /** Stable identifier (such as `audio-track` or `uo-masked`), used to replace or dismiss the notice. */
  readonly code: string;
  /** The text to show. */
  readonly message: string;
}

/**
 * Everything the UI shows about the player, held by `PlayerController` and replaced (never mutated) on each change, so
 * it can back `useSyncExternalStore`. Nearly all of it is built from engine events by `reduceEvent`; the controller's own
 * methods set the few fields that change at once on the main thread (volume, mute, notices, the level switch).
 */
export interface PlayerSnapshot {
  /** The engine's playback state; `loading` from a disc open until the engine reports a state, `error` once the worker failed. */
  readonly engineState: PlaybackState;
  /** The disc's playlists for the title picker; empty until the engine has read the disc. */
  readonly playlists: readonly PlaylistSummary[];
  /** The disc's index names BD-J objects, so its titles run Java programs. */
  readonly usesBdj: boolean;
  /** The engine runs BD-J titles. */
  readonly bdjSupported: boolean;
  /** What this browser lacks to run BD-J (named in the picker); empty when nothing is missing. */
  readonly bdjMissing: readonly string[];
  /** A BD-J title drives playback: no playlist yet is no reason to show the picker. */
  readonly bdjActive: boolean;
  /** A play item's still holds the picture: `togglePlay` sends Play, which releases it. */
  readonly stillHeld: boolean;
  /**
   * The disc's program waits on something of its own: a still it holds or a navigation timer it set. It goes on by
   * itself when that ends, so nothing playing and no menu up are then no sign that the disc is over.
   */
  readonly programWaiting: boolean;
  /** Fast forward (2 to 32), fast reverse (-2 to -32) or slow motion (1/2 to 1/16) is running at this many times the speed; 0 when none is. */
  readonly scanRate: number;
  /** The BD-J graphics plane shows something: taps, clicks, arrows, Enter and digits go to the disc. */
  readonly bdjMenuVisible: boolean;
  /** Taps on a BD-J menu the disc ignored, counted since the page loaded. */
  readonly bdjTapsIgnored: number;
  /**
   * Times the on-screen remote was opened for an ignored tap, counted since the page loaded: once per menu (from the
   * BD-J plane turning visible), with the notice; a remote the user then closes stays closed until the next menu.
   */
  readonly bdjRemoteRequests: number;
  /** The current BD-J menu has already opened the remote for an ignored tap. */
  readonly bdjRemoteOpenedInMenu: boolean;
  /** The open disc is on the NAS (opened with openRemote). */
  readonly remoteDisc: boolean;
  /** The open NAS disc is read over WebRTC (its base is `rtc://`), so its connection may be relayed. */
  readonly rtcDisc: boolean;
  /** The id of the encoded episode open (openEncode); null while a disc is open, or nothing. */
  readonly encodeId: string | null;
  /** Whether the engine plays video through the page's `<video>` element (from `videoInit` until `videoElementStop` or a close) rather than the canvas. */
  readonly videoElement: boolean;
  /** Whether an HDR stream plays on the element path (the engine's `videoHdr` event; false after a close). */
  readonly videoHdr: boolean;
  /**
   * How the playing audio is decoded (the engine's `audioDecoding` event): `full` for TrueHD or DTS-HD decoded whole,
   * `core` for their cores, `plain` for any other stream, with the telemetry's description; null when no audio plays.
   */
  readonly audioDecoding: { readonly part: 'full' | 'core' | 'plain'; readonly description: string } | null;
  /** Clicks on an HDMV menu that hit no button, counted since the page loaded (a touch that missed shows the controls). */
  readonly menuTapMisses: number;
  /** Problems the engine found while opening the disc that did not stop it (for example an unreadable playlist). */
  readonly warnings: readonly string[];
  /** A Super Audio CD's album title (the `titles` event's); null for any other disc, or an album with none. */
  readonly albumTitle: string | null;
  /**
   * The playlist playing has sound and no picture at all (a Super Audio CD's album): fast forward, fast reverse, slow
   * motion and frame step are refused for it, and its chapters are tracks.
   */
  readonly audioOnly: boolean;
  /** The playlist playing now (its id is the MPLS file name without extension, such as `00001`); `mkv` for an encoded episode; null for none. */
  readonly currentPlaylistId: string | null;
  /** Length of the current playlist in microseconds; 0 when none plays. */
  readonly durationUs: number;
  /** Playback position in the current playlist, microseconds from its start, as the last `time` event said. */
  readonly timeUs: number;
  /** Chapters of the current playlist, in time order. */
  readonly chapters: readonly Chapter[];
  /** The current playlist's episode starts in microseconds (the `chapters` event's); empty for an encode and before a playlist plays. */
  readonly episodeStarts: readonly number[];
  /** Messages to show, at most one per code. */
  readonly notices: readonly Notice[];
  /** The disc could not be opened or played (or the worker failed); `paths` lists the disc files involved. */
  readonly error: { readonly code: ErrorCode; readonly message: string; readonly paths: readonly string[] } | null;
  /** The engine's latest telemetry sample; null until one arrives. */
  readonly telemetry: Telemetry | null;
  /** Output volume, 0 to 1. Kept across discs. */
  readonly volume: number;
  /** The output is muted. Kept across discs. */
  readonly muted: boolean;
  /** The current playlist's audio tracks, with whether each can be decoded. */
  readonly audioTracks: readonly AudioTrack[];
  /** The `index` of the audio track playing; null when there is none. */
  readonly selectedAudio: number | null;
  /** How many camera angles the play item on screen has; 1 outside a multi-angle part of a Blu-ray. */
  readonly angleCount: number;
  /** The angle playing, from 1 to `angleCount`. */
  readonly angle: number;
  /** The Blu-ray has a picture-in-picture window (secondary video) for the picture on screen. */
  readonly secondaryVideoAvailable: boolean;
  /** The picture-in-picture window shows. */
  readonly secondaryVideoShown: boolean;
  /** The Blu-ray's playlist has secondary audio (a second stream mixed into the sound) the player can mix in. */
  readonly secondaryAudioAvailable: boolean;
  /** Secondary audio is mixed into the sound. */
  readonly secondaryAudioOn: boolean;
  /** A disc menu is shown (arrows, Enter, digits and the pointer go to it). */
  readonly menuActive: boolean;
  /** The disc has a pop-up menu that the user can open. */
  readonly popupAvailable: boolean;
  /** The menu button under the pointer, after the last pointer move. */
  readonly pointerButton: number | null;
  /** User operations the disc does not allow at this point (UO mask). */
  readonly uoMask: readonly UoOp[];
  /** HDMV discs: the index titles (for the picker) and whether there is a top menu; null otherwise. */
  readonly indexTitles: IndexTitles | null;
  /** The engine's last 'subtitles' event; null until a disc reports one. */
  readonly subtitles: SubtitlesState | null;
  /** Subtitle files that are not UTF-8 wait for the user to pick their encoding. */
  readonly encodingPrompt: { readonly names: readonly string[] } | null;
  /** The video shader set: its state, name and the error that explains 'error' and 'unavailable'. */
  readonly shaders: { readonly state: ShaderState; readonly set: string | null; readonly error: string | null };
  /** Drop rate while a set is active and the rate is above DROP_WARN_RATE; else null. */
  readonly shaderDropWarning: number | null;
  /** The open NAS disc's read-ahead cache fill (buffer first), as its last bufferProgress said; null before any. */
  readonly buffer: { readonly bytes: number; readonly targetBytes: number; readonly mbps: number; readonly stopped?: 'failed' | 'no-cache' } | null;
  /** Whether this device can keep a read-ahead cache (the engine says at its start; null until then). Kept across discs. */
  readonly readAheadCache: boolean | null;
  /** Why the open's start point could not be used (startFailed); null otherwise, and again on every open. */
  readonly startFailed: 'no-playlist' | 'past-end' | null;
  /** A quality level switch (setLevel): 'switching' until the engine's levelChanged, then 'idle' or its error. */
  readonly levelSwitch: 'idle' | 'switching' | { readonly error: string };
  /**
   * The MPEG-1, MPEG-2 or VC-1 decoder's last trouble on this disc (videoDecoderTrouble): `failed` (the playlist goes on
   * without a picture) or `slow` (it has had to skip pictures for 10 s); null otherwise, and again on every open.
   */
  readonly videoDecoderTrouble: 'failed' | 'slow' | null;
  /**
   * At a quality level, the original audio stream the disc program last wanted that the level doesn't carry
   * (levelAudioWanted), with a count that tells a repeat from the same request; null otherwise, and again on every open.
   */
  readonly levelAudioWanted: { readonly stream: number; readonly seq: number } | null;
}

export type { PlaceState, StartPoint };

/** The engine's last 'subtitles' event. */
export type SubtitlesState = Omit<Extract<EngineEvent, { type: 'subtitles' }>, 'type'>;

/** The largest subtitle offset the controller sends, in milliseconds either way (ten minutes). */
export const MAX_SUBTITLE_OFFSET_MS = 600_000;
/** Far beyond any subtitle file (a feature's SRT is well under 1 MB); larger picks are refused before reading them. */
export const MAX_SUBTITLE_FILE_BYTES = 32 * 1024 * 1024;
/** The most subtitle files one pick loads; the rest are dropped with a notice. */
export const MAX_SUBTITLE_FILES = 64;
/** One font file above this size is skipped. */
const MAX_FONT_BYTES = 64 * 1024 * 1024;
/** The fonts of one pick are kept only up to this total. */
const MAX_FONTS_BYTES = 256 * 1024 * 1024;
/** The smallest text subtitle scale (a multiplier of the default size). */
export const MIN_SUBTITLE_SCALE = 0.5;
/** The largest text subtitle scale. */
export const MAX_SUBTITLE_SCALE = 2;

/** "+0.3 s", "−1.2 s", "0.0 s". */
export function formatSubtitleOffset(ms: number): string {
  const s = (Math.abs(ms) / 1000).toFixed(1);
  return ms > 0 ? `+${s} s` : ms < 0 ? `\u2212${s} s` : `${s} s`;
}

/** The titles in an HDMV disc's `index.bdmv`, for the picker. */
export interface IndexTitles {
  /** Each title by its number in the index and the kind of object that runs it. */
  readonly titles: ReadonlyArray<{ readonly number: number; readonly kind: 'hdmv' | 'bdj' }>;
  /** The index defines a Top Menu title, so `menuCall` has somewhere to go. */
  readonly hasTopMenu: boolean;
}

/** The notice text shown when the disc masks an operation the user tried. */
export const UO_MASKED_MESSAGE = "The disc doesn't allow this here.";

/**
 * The snapshot before any disc opens; opening or closing a disc restarts from it, keeping volume, mute and the cache flag.
 * @internal
 */
export const INITIAL_SNAPSHOT: PlayerSnapshot = {
  engineState: 'idle',
  playlists: [],
  usesBdj: false,
  bdjSupported: false,
  bdjMissing: [],
  bdjActive: false,
  stillHeld: false,
  programWaiting: false,
  scanRate: 0,
  bdjMenuVisible: false,
  bdjTapsIgnored: 0,
  bdjRemoteRequests: 0,
  bdjRemoteOpenedInMenu: false,
  remoteDisc: false,
  rtcDisc: false,
  encodeId: null,
  videoElement: false,
  videoHdr: false,
  audioDecoding: null,
  menuTapMisses: 0,
  warnings: [],
  albumTitle: null,
  audioOnly: false,
  currentPlaylistId: null,
  durationUs: 0,
  timeUs: 0,
  chapters: [],
  episodeStarts: [],
  notices: [],
  error: null,
  telemetry: null,
  volume: 1,
  muted: false,
  audioTracks: [],
  selectedAudio: null,
  angleCount: 1,
  angle: 1,
  secondaryVideoAvailable: false,
  secondaryVideoShown: false,
  secondaryAudioAvailable: false,
  secondaryAudioOn: false,
  menuActive: false,
  popupAvailable: false,
  pointerButton: null,
  uoMask: [],
  indexTitles: null,
  subtitles: null,
  encodingPrompt: null,
  shaders: { state: 'off', set: null, error: null },
  shaderDropWarning: null,
  buffer: null,
  readAheadCache: null,
  startFailed: null,
  levelSwitch: 'idle',
  videoDecoderTrouble: null,
  levelAudioWanted: null,
};

function withNotice(s: PlayerSnapshot, notice: Notice): PlayerSnapshot {
  return { ...s, notices: [...s.notices.filter((n) => n.code !== notice.code), notice] };
}

/**
 * The snapshot after one engine event. Pure, so it is tested without a worker. Events the controller answers itself
 * (token requests, sound effects, port closing, `placeState`) return the snapshot unchanged. A `titles` event resets
 * everything about the previous playlist. A `levelChanged` counts only while a switch is pending.
 */
export function reduceEvent(s: PlayerSnapshot, e: EngineEvent): PlayerSnapshot {
  switch (e.type) {
    case 'titles':
      return { ...s, playlists: e.playlists, usesBdj: e.usesBdj, bdjSupported: e.bdjSupported, bdjMissing: e.bdjMissing ?? [], bdjActive: false, bdjMenuVisible: false, bdjRemoteOpenedInMenu: false, warnings: e.warnings, albumTitle: e.albumTitle ?? null, audioOnly: false, error: null, currentPlaylistId: null, chapters: [], durationUs: 0, timeUs: 0, audioTracks: [], selectedAudio: null, angleCount: 1, angle: 1, secondaryVideoAvailable: false, secondaryVideoShown: false, secondaryAudioAvailable: false, secondaryAudioOn: false, indexTitles: null, subtitles: null, encodingPrompt: null };
    case 'chapters':
      // Notices are not cleared here: the engine emits a playlist's own notices before this event.
      // An album sends its chapters again when its other area takes over (that area's own track starts and length):
      // the place is the same, so the time stays; any other chapters event opens a playlist, at 0.
      return { ...s, currentPlaylistId: e.playlistId, durationUs: e.durationUs, chapters: e.chapters, episodeStarts: e.episodeStarts ?? [], audioOnly: e.audioOnly === true, timeUs: e.audioOnly === true && s.audioOnly && e.playlistId === s.currentPlaylistId ? s.timeUs : 0, error: null };
    case 'tracks':
      return { ...s, audioTracks: e.audio, selectedAudio: e.selectedAudio };
    case 'angles':
      return { ...s, angleCount: e.count, angle: e.selected };
    case 'secondaryVideo':
      return { ...s, secondaryVideoAvailable: e.available, secondaryVideoShown: e.shown };
    case 'secondaryAudio':
      return { ...s, secondaryAudioAvailable: e.available, secondaryAudioOn: e.on };
    case 'state':
      return { ...s, engineState: e.state };
    case 'time':
      return { ...s, timeUs: e.timeUs };
    case 'notice':
      return withNotice(s, { code: e.code, message: e.message });
    case 'noticeCleared':
      return { ...s, notices: s.notices.filter((n) => n.code !== e.code) };
    case 'remoteTokenNeeded':
    case 'fetchPortClosed':
      return s; // handled by the controller
    case 'unsupported':
      return withNotice(s, { code: e.noPicture ? 'no-picture' : e.reason === 'av1' ? 'unsupported-av1' : `unsupported-${e.kind}`, message: e.message });
    case 'error':
      return { ...s, error: { code: e.code, message: e.message, paths: e.paths } };
    case 'telemetry':
      return { ...s, telemetry: e.telemetry };
    case 'menuActive':
      return { ...s, menuActive: e.active, popupAvailable: e.popupAvailable, pointerButton: e.active ? s.pointerButton : null };
    case 'pointerTarget':
      return { ...s, pointerButton: e.button };
    case 'menuTapMissed':
      return { ...s, menuTapMisses: s.menuTapMisses + 1 };
    case 'soundEffects':
    case 'soundEffect':
    case 'soundClip':
      return s; // handed to the audio output by the controller
    case 'subtitles':
      return {
        ...s,
        subtitles: {
          pg: e.pg, text: e.text, selected: e.selected, scale: e.scale,
          ...(e.textStStyleLabels ? { textStStyleLabels: e.textStStyleLabels, textStStyle: e.textStStyle ?? null } : {}),
        },
      };
    case 'subtitleEncodingNeeded':
      return { ...s, encodingPrompt: { names: e.names } };
    case 'uoMask':
      return { ...s, uoMask: e.masked };
    case 'still':
      return { ...s, stillHeld: e.held };
    case 'programWait':
      return { ...s, programWaiting: e.waiting };
    case 'scan':
      return { ...s, scanRate: e.rate };
    case 'bdjActive':
      // once BD-J stops, its menu and the notice about it go
      return e.active ? { ...s, bdjActive: true } : { ...s, bdjActive: false, bdjMenuVisible: false, bdjRemoteOpenedInMenu: false, notices: s.notices.filter((n) => n.code !== 'bdj-tap-ignored') };
    case 'bdjMenu':
      // a plane turning visible is a new menu: its first ignored tap opens the remote again
      return { ...s, bdjMenuVisible: e.visible, bdjRemoteOpenedInMenu: e.visible && !s.bdjMenuVisible ? false : s.bdjRemoteOpenedInMenu };
    case 'bdjTapIgnored':
      return s.bdjRemoteOpenedInMenu
        ? { ...s, bdjTapsIgnored: s.bdjTapsIgnored + 1 }
        : { ...s, bdjTapsIgnored: s.bdjTapsIgnored + 1, bdjRemoteRequests: s.bdjRemoteRequests + 1, bdjRemoteOpenedInMenu: true };
    case 'indexTitles':
      return { ...s, indexTitles: { titles: e.titles, hasTopMenu: e.hasTopMenu } };
    case 'playlistCleared':
      return { ...s, currentPlaylistId: null, durationUs: 0, chapters: [], episodeStarts: [], audioOnly: false, timeUs: 0, audioTracks: [], selectedAudio: null, angleCount: 1, angle: 1, secondaryVideoAvailable: false, secondaryVideoShown: false, secondaryAudioAvailable: false, secondaryAudioOn: false };
    case 'bufferProgress':
      return { ...s, buffer: { bytes: e.bytes, targetBytes: e.targetBytes, mbps: e.mbps, ...(e.stopped ? { stopped: e.stopped } : {}) } };
    case 'readAheadCache':
      return { ...s, readAheadCache: e.available };
    case 'startFailed':
      return { ...s, startFailed: e.reason };
    case 'levelChanged':
      // only the switch this disc is waiting on: a late answer for a disc closed since is no answer for the new one
      return s.levelSwitch !== 'switching' ? s : { ...s, levelSwitch: e.ok ? 'idle' : { error: e.message } };
    case 'placeState':
      return s; // answers readPlace
    case 'videoDecoderTrouble':
      // (a failed decoder's notice comes as 'unsupported' with noPicture.) Before the disc's titles it is a late event
      // from the disc before: no playlist of this one has played yet.
      return s.playlists.length === 0 ? s : { ...s, videoDecoderTrouble: e.reason };
    case 'levelAudioWanted':
      return { ...s, levelAudioWanted: { stream: e.stream, seq: (s.levelAudioWanted?.seq ?? 0) + 1 } };
    case 'videoDecoderSpeed':
      return s; // answers probeVideoDecoder (the controller resolves it)
    case 'stereoDecoderSpeed':
      return s; // answers probeStereoDecoder (the controller resolves it)
    case 'videoCapture':
      return s; // answers captureVideo (test-only; createController hands it to the page)
    case 'videoInit':
      return s.videoElement ? s : { ...s, videoElement: true };
    case 'videoElementStop':
      return s.videoElement ? { ...s, videoElement: false } : s;
    case 'videoHdr':
      return s.videoHdr === e.hdr ? s : { ...s, videoHdr: e.hdr };
    case 'elementPreference':
      return s; // answers preferElement (the controller resolves it)
    case 'textCue':
      return s; // the page's element handler shows it
    case 'audioDecoding':
      return { ...s, audioDecoding: e.part && e.description ? { part: e.part, description: e.description } : null };
    case 'hdrOverlayPlace':
      return s; // the controller places the HDR overlay canvas itself
    case 'videoElementQuery':
    case 'videoSegment':
    case 'videoReset':
    case 'videoEnded':
      return s; // the element path's events; the page's element handler takes them
    case 'shaderStatus':
      return { ...s, shaders: { state: e.state, set: e.set, error: e.error }, shaderDropWarning: e.state === 'active' ? s.shaderDropWarning : null };
  }
}

/**
 * Whether the system shows `video` itself now, with its own controls: Picture in Picture (the standard API or WebKit's
 * presentation mode) or the video's own fullscreen (WebKit's `webkitEnterFullscreen`, or the standard API on the video).
 */
function videoPresented(video: HTMLVideoElement): boolean {
  const v = video as HTMLVideoElement & { webkitPresentationMode?: string; webkitDisplayingFullscreen?: boolean };
  const doc = video.ownerDocument as Document & { pictureInPictureElement?: Element | null };
  return (
    doc.pictureInPictureElement === video ||
    doc.fullscreenElement === video ||
    v.webkitPresentationMode === 'picture-in-picture' ||
    v.webkitPresentationMode === 'fullscreen' ||
    v.webkitDisplayingFullscreen === true
  );
}

/** The browser's media source class: `MediaSource`, else Safari on iPhone's `ManagedMediaSource`; null when neither exists. */
function mediaSourceConstructor(): (new () => unknown) & { isTypeSupported(type: string): boolean } | null {
  const g = globalThis as unknown as { MediaSource?: unknown; ManagedMediaSource?: unknown };
  type C = (new () => unknown) & { isTypeSupported(type: string): boolean };
  return ((g.MediaSource ?? g.ManagedMediaSource) as C | undefined) ?? null;
}

/** The backstop for releasing a replaced NAS disc's fetch port serving, should the engine never report the port closed. */
export const FETCH_PORT_RELEASE_MS = 5_000;

function releaseServing(entry: { release: (() => void) | null; timer: ReturnType<typeof setTimeout> | null }): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  const release = entry.release;
  entry.release = null;
  release?.();
}

/** The answer of the 3D decoder speed probe: pictures a second of the engine's 1080p H.264 clip, and the decoder module's URL. */
export interface StereoDecoderSpeed {
  readonly fps: number;
  readonly moduleUrl: string;
}

/** The part of `Worker` the controller uses, so tests can substitute a fake. The controller owns `onmessage` and the error handlers. */
export interface WorkerLike {
  /** Sends a command; `transfer` lists the objects moved rather than copied (the canvas, byte buffers, a fetch port). */
  postMessage(message: unknown, transfer: Transferable[]): void;
  /** Receives each `EngineEvent`. */
  onmessage: ((event: MessageEvent) => void) | null;
  /** Called when the worker throws or fails to load; the controller then reports an internal error. */
  onerror?: ((event: ErrorEvent) => void) | null;
  /** Called when the worker sent something that could not be deserialised. */
  onmessageerror?: ((event: MessageEvent) => void) | null;
}

/** The part of `AudioOutput` the controller uses; the main-thread audio output. */
export interface AudioOutputLike {
  /** Starts audio (needs a user gesture) and resolves with the shared PCM ring; rejects when it cannot start. */
  ensureStarted(): Promise<SharedArrayBuffer>;
  /** Sets the output gain, 0 to 1. */
  setVolume(volume: number): void;
  /** Mutes or unmutes, keeping the volume. */
  setMuted(muted: boolean): void;
  /** The disc's menu sounds (48 kHz, interleaved 16-bit), replacing earlier ones. */
  loadEffects(clips: ReadonlyArray<{ readonly channels: 1 | 2; readonly samples: Int16Array }>): void;
  /** Plays a loaded sound through the volume and mute; an unknown id is ignored. */
  playEffect(id: number): void;
  /**
   * Plays a BD-J title's own clip (48 kHz, interleaved 16-bit) through the volume and mute, once or until stopped;
   * what `key` was playing stops first.
   */
  playClip?(key: number, clip: { readonly channels: 1 | 2; readonly samples: Int16Array }, loop: boolean): void;
  /** Stops what `key` is playing; an unknown key is ignored. */
  stopClip?(key: number): void;
  /** Reports every change of the audio context's state; 'interrupted' is WebKit's (phone call, Siri). */
  onStateChange(cb: (state: AudioContextState | 'interrupted') => void): void;
  /** How many channels the output may use, taken when it starts (see `AudioOutput.setChannels`). */
  setChannels?(choice: AudioChannelsChoice): void;
  /** The channels the output plays (2, 6 or 8), or null before it started. */
  readonly outputChannels?: number | null;
}

/** Page visibility, injectable so Node tests need no `document`. */
export interface VisibilityLike {
  /** Whether the page is hidden now. */
  hidden(): boolean;
  /** Calls `cb` whenever visibility changes. */
  onChange(cb: () => void): void;
}

const BACKGROUND_PAUSE_MESSAGE = 'Playback paused while the app was in the background.';

function documentVisibility(): VisibilityLike {
  return {
    hidden: () => typeof document !== 'undefined' && document.hidden,
    onChange: (cb) => {
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', cb);
    },
  };
}

/**
 * The part of a `MediaQueryList` the controller reads.
 * @internal
 */
export interface MediaQueryLike {
  readonly matches: boolean;
  addEventListener(type: 'change', listener: () => void): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

/**
 * The main-thread side of the player: it posts `EngineCommand`s to the engine worker and folds the worker's
 * `EngineEvent`s into a `PlayerSnapshot`. It is an external store (`subscribe` and `getSnapshot`) for
 * `useSyncExternalStore`. Call it only from the main thread; the engine runs the playback in the worker and the
 * controller never waits on it, so a method returns at once and its effect shows in a later snapshot. It owns the audio
 * output (volume, mute, menu sounds), starts audio from user gestures, pauses when the platform suspends audio in the
 * background, and keeps each NAS disc's fetch port serving until the engine has closed it.
 * @example ../../examples/player-controller.browser.ts#construct
 */
export class PlayerController {
  private snapshot: PlayerSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  /** The ring the engine has been sent; an output may hand out another. */
  private attachedRing: SharedArrayBuffer | null = null;
  private readonly transferredCanvases = new WeakSet<HTMLCanvasElement>();
  /** Stops following `(dynamic-range: high)` for the attached HDR overlay canvas. */
  private displayHdrOff: (() => void) | null = null;
  /** The HDR overlay canvas, placed over the overlay rectangle the engine presents (hdrOverlayPlace). */
  private hdrCanvas: HTMLCanvasElement | null = null;
  /** Where the picture goes while the HDR overlay is up (fractions of the video canvas's box); null without it. */
  private hdrPicture: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null = null;
  /** The video element carries the placement styles `placeVideo` sets. */
  private videoPlaced = false;
  private videoOutput: { readonly element: HTMLVideoElement; readonly output: ElementVideoOutput } | null = null;
  /** The capability check's answers by elementQueryKey, kept for the page's life across the elements attached. */
  private readonly elementAnswers = new Map<string, Promise<ElementAnswer>>();
  /** The load whose encoding prompt is open: read again when the user picks one (its bytes were transferred). */
  private pendingSubtitleLoad: readonly File[] | null = null;

  private readonly dropMeter = new DropMeter();
  private readonly visibility: VisibilityLike;
  /** The platform suspended audio while the page was hidden and we paused; the notice waits for the page to return. */
  private backgroundPaused = false;
  /** The open NAS disc's token source, asked when the engine's reads get a 401. */
  private refreshToken: (() => Promise<string>) | null = null;
  /**
   * What serves the fetch port of each NAS disc the engine may still read, oldest first. One is released when the
   * engine reports that port closed (fetchPortClosed, after it dropped the disc and aborted its reads), or, as a
   * backstop, FETCH_PORT_RELEASE_MS after its disc was replaced or closed. A released entry stays until its event, so
   * the events and the entries stay in step.
   */
  private readonly servings: Array<{ release: (() => void) | null; timer: ReturnType<typeof setTimeout> | null }> = [];
  private opens = 0;
  private cancels = 0;
  /** readPlace calls waiting for the engine's next placeState. */
  private placeWaiters: Array<{ resolve: (place: PlaceState) => void; reject: (err: Error) => void }> = [];
  /** The worker failed (reportInternalError): it will answer nothing more. */
  private engineFailed: Error | null = null;
  private disposed = false;
  /** preferElement calls waiting for the engine's answer, oldest first (the engine answers in order). */
  private preferWaiters: Array<(answer: ElementPreference) => void> = [];
  /** The decode speed probe asked this page load, with the resolver of its answer. */
  private speedProbe: { readonly promise: Promise<VideoDecoderSpeed | null>; resolve(speed: VideoDecoderSpeed | null): void } | null = null;
  /** The 3D decoder speed probe in flight, or its kept answer. */
  private stereoProbe: { readonly promise: Promise<StereoDecoderSpeed | null>; resolve(speed: StereoDecoderSpeed | null): void } | null = null;

  constructor(
    private readonly worker: WorkerLike,
    private readonly audio: AudioOutputLike,
    private readonly options: {
      readonly nowMs?: () => number;
      readonly visibility?: VisibilityLike;
      readonly failElementAppends?: boolean;
      /** The page's media queries (`window.matchMedia` by default); attachHdrCanvas follows `(dynamic-range: high)`. */
      readonly matchMedia?: (query: string) => MediaQueryLike;
    } = {},
  ) {
    this.visibility = options.visibility ?? documentVisibility();
    audio.onStateChange((state) => this.onAudioState(state));
    this.visibility.onChange(() => {
      if (this.backgroundPaused && !this.visibility.hidden()) this.showBackgroundPause();
    });
    worker.onmessage = (event: MessageEvent<EngineEvent>) => {
      const e = event.data;
      try {
        this.videoOutput?.output.handle(e);
        if (e.type === 'state') this.videoOutput?.output.setPlaying(e.state === 'playing');
      } catch (err) {
        this.reportInternalError(`The video element output failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (e.type === 'soundEffects') audio.loadEffects(e.clips);
      if (e.type === 'hdrOverlayPlace') {
        this.placeHdrCanvas(e.rect, e.up);
        this.hdrPicture = e.picture;
        this.placeVideo();
      }
      else if (e.type === 'soundEffect') audio.playEffect(e.id);
      else if (e.type === 'soundClip') {
        if (e.action === 'stop' || !e.clip) audio.stopClip?.(e.key);
        else audio.playClip?.(e.key, e.clip, e.action === 'loop');
      }
      else if (e.type === 'remoteTokenNeeded') this.answerTokenRequest();
      else if (e.type === 'fetchPortClosed') this.fetchPortClosed();
      else if (e.type === 'placeState') this.placeState(e);
      else if (e.type === 'videoDecoderSpeed') this.speedProbe?.resolve(e.speed);
      else if (e.type === 'stereoDecoderSpeed') this.stereoProbe?.resolve(e.speed);
      else if (e.type === 'elementPreference') {
        const { type: _type, ...answer } = e;
        this.preferWaiters.shift()?.(answer);
      }
      else this.update(this.withDropWarning(reduceEvent(this.snapshot, e), e));
    };
    worker.onerror = (event) => this.reportInternalError(`The player engine stopped unexpectedly: ${event.message || 'unknown error'}`);
    worker.onmessageerror = () => this.reportInternalError('The player engine sent a message that could not be read.');
  }

  /**
   * Nothing here ever suspends the audio context, so any suspension is the platform's. The player pauses (never
   * resumes by itself) when it was playing and audio is suspended while hidden, or interrupted at any time.
   * A running context while hidden (desktop Chrome) keeps playing.
   */
  private onAudioState(state: AudioContextState | 'interrupted'): void {
    const playing = this.snapshot.engineState === 'playing' || this.snapshot.engineState === 'buffering';
    if (!playing) return;
    const hidden = this.visibility.hidden();
    if (state === 'interrupted' || (state === 'suspended' && hidden)) {
      this.post({ type: 'pause', system: true }); // no key press: a disc's program is not asked
      this.backgroundPaused = true;
      if (!hidden) this.showBackgroundPause();
    }
  }

  private showBackgroundPause(): void {
    this.backgroundPaused = false;
    this.update(withNotice(this.snapshot, { code: 'background-pause', message: BACKGROUND_PAUSE_MESSAGE }));
  }

  /** Feeds the drop meter from telemetry while a shader set is active; any shader status change starts a new window. */
  private withDropWarning(s: PlayerSnapshot, e: EngineEvent): PlayerSnapshot {
    if (e.type === 'shaderStatus') {
      this.dropMeter.reset();
      return s;
    }
    if (e.type !== 'telemetry') return s;
    if (s.shaders.state !== 'active') {
      this.dropMeter.reset();
      return s;
    }
    this.dropMeter.push((this.options.nowMs ?? (() => performance.now()))(), e.telemetry.framesPresented, e.telemetry.framesDropped);
    const rate = this.dropMeter.rate();
    const warning = rate !== null && rate > DROP_WARN_RATE ? rate : null;
    return warning === s.shaderDropWarning ? s : { ...s, shaderDropWarning: warning };
  }

  /**
   * Surfaces a failure of the engine worker itself (it can no longer report through events): the snapshot gets an
   * `internal` error and state `error`, and pending `readPlace` calls reject.
   * @example ../../examples/player-controller.browser.ts#reportInternalError
   */
  reportInternalError(message: string): void {
    this.engineFailed = new Error(message);
    const waiters = this.placeWaiters;
    this.placeWaiters = [];
    for (const w of waiters) w.reject(this.engineFailed);
    this.speedProbe?.resolve(null);
    this.stereoProbe?.resolve(null);
    for (const w of this.preferWaiters.splice(0)) w({ outcome: 'unavailable', reason: 'no-playlist' });
    const s = reduceEvent(this.snapshot, { type: 'error', code: 'internal', message, paths: [] });
    this.update({ ...s, engineState: 'error' }); // the engine can't report its own state any more
  }

  /**
   * Registers a listener called after every snapshot change; returns the function that removes it.
   * @example ../../examples/player-controller.browser.ts#subscribe
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * The current snapshot; the same object until something changes.
   * @example ../../examples/player-controller.browser.ts#getSnapshot
   */
  readonly getSnapshot = (): PlayerSnapshot => this.snapshot;

  /**
   * Hands the video canvas to the engine as an `OffscreenCanvas`, after which the worker draws on it and the page can no
   * longer. A canvas is transferred once (React StrictMode runs effects twice, so a second call with it is ignored);
   * a remounted screen brings a new canvas.
   * @example ../../examples/player-controller.browser.ts#attachCanvas
   */
  attachCanvas(canvas: HTMLCanvasElement): void {
    if (this.transferredCanvases.has(canvas)) return;
    this.transferredCanvases.add(canvas);
    const offscreen = canvas.transferControlToOffscreen();
    this.post({ type: 'attachCanvas', canvas: offscreen }, [offscreen]);
  }

  /**
   * Hands the page's HDR overlay canvas to the engine as an `OffscreenCanvas`: a second canvas stacked over the video
   * canvas, transparent and taking no pointer events. Over an HDR stream on the element path, on a display that reports
   * HDR, the engine presents subtitles and menus on it through WebGPU in extended range, their white at graphics white
   * (`gain` times SDR white in linear light, 2.03 by default); where it can't, they stay on the video canvas as SDR. The
   * controller follows `(dynamic-range: high)` and its changes, unless `displayHdr` says what to report (for tests). A
   * canvas is transferred once, as with attachCanvas.
   * @example ../../examples/player-controller.browser.ts#attachHdrCanvas
   */
  attachHdrCanvas(canvas: HTMLCanvasElement, opts: { readonly gain?: number; readonly displayHdr?: boolean } = {}): void {
    if (this.transferredCanvases.has(canvas)) return;
    this.transferredCanvases.add(canvas);
    const offscreen = canvas.transferControlToOffscreen();
    this.hdrCanvas = canvas;
    // shown only while the engine presents an overlay on it (hdrOverlayPlace)
    canvas.style.visibility = 'hidden';
    this.displayHdrOff?.();
    this.displayHdrOff = null;
    const match = this.options.matchMedia ?? (typeof matchMedia === 'function' ? (q: string) => matchMedia(q) : null);
    const query = opts.displayHdr === undefined && match ? match('(dynamic-range: high)') : null;
    const displayHdr = opts.displayHdr ?? query?.matches ?? false;
    this.post({ type: 'attachHdrCanvas', canvas: offscreen, displayHdr, ...(opts.gain !== undefined ? { gain: opts.gain } : {}) }, [offscreen]);
    if (query) {
      const changed = (): void => this.post({ type: 'setDisplayHdr', displayHdr: query.matches });
      query.addEventListener('change', changed);
      this.displayHdrOff = () => query.removeEventListener('change', changed);
    }
  }

  /**
   * Puts the HDR overlay canvas over the overlay rectangle, given as fractions of the video canvas's box, and shows
   * it only while the overlay is `up`: Safari 26 on a Mac paints the canvas black once it has had a WebGPU context,
   * with nothing presented, which hid the video (seen 2026-12-03).
   */
  private placeHdrCanvas(rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }, up: boolean): void {
    const style = this.hdrCanvas?.style;
    if (!style) return;
    style.visibility = up ? '' : 'hidden';
    const pct = (v: number): string => `${(v * 100).toFixed(4)}%`;
    style.left = pct(rect.x);
    style.top = pct(rect.y);
    style.width = pct(rect.width);
    style.height = pct(rect.height);
    style.right = 'auto';
    style.bottom = 'auto';
  }

  /**
   * Puts the video element on the picture's rectangle while the HDR overlay is up, stretched to it, in place of
   * fitting itself in the player's box: fitted, a 16:9 picture's edges fall between screen pixels in most windows, and
   * Chrome then flashes thin white strips beside HDR video under an HDR canvas (seen on a Mac, 2026-12-03). The
   * rectangle is on whole canvas pixels and within half a pixel of the fitted one. The video is also trimmed by one CSS
   * pixel at each edge: on whole pixels too, Chrome flashed thin white lines in the video's own outermost columns
   * (seen 2026-12-27, where trimming the video removed them and trimming the canvas did not). Without the overlay the
   * styles go.
   */
  private placeVideo(): void {
    const style = this.videoOutput?.element.style;
    if (!style) return;
    const rect = this.hdrPicture;
    if (!rect) {
      if (!this.videoPlaced) return;
      this.videoPlaced = false;
      style.left = style.top = style.width = style.height = style.right = style.bottom = style.objectFit = style.clipPath = '';
      return;
    }
    const pct = (v: number): string => `${(v * 100).toFixed(6)}%`;
    this.videoPlaced = true;
    style.left = pct(rect.x);
    style.top = pct(rect.y);
    style.width = pct(rect.width);
    style.height = pct(rect.height);
    style.right = 'auto';
    style.bottom = 'auto';
    style.objectFit = 'fill';
    style.clipPath = 'inset(1px)';
  }

  /**
   * Hands the page's `<video>` element to the engine's element video path: the controller plays the fragmented MP4 the
   * engine sends in it (through `MediaSource`, or `ManagedMediaSource` where that is all there is), keeps it on the
   * engine's clock and tells the engine where the clock is. While the system shows the element itself (Picture in
   * Picture, or the video's own fullscreen), a play, pause or seek from the system's controls plays, pauses or seeks the
   * player. An element is attached once; a different one replaces the first, which is released.
   * @example ../../examples/player-controller.browser.ts#attachVideoElement
   */
  attachVideoElement(video: HTMLVideoElement): void {
    if (this.videoOutput?.element === video) return;
    this.videoOutput?.output.dispose();
    const Ctor = mediaSourceConstructor();
    const output = new ElementVideoOutput({
      video,
      createMediaSource: () => {
        if (!Ctor) return null;
        const source = new Ctor();
        const url = URL.createObjectURL(source as unknown as MediaSource);
        const managed = (globalThis as { ManagedMediaSource?: unknown }).ManagedMediaSource;
        return { source: source as unknown as MediaSourceLike, url, revoke: () => URL.revokeObjectURL(url), managed: managed !== undefined && Ctor === managed };
      },
      playable: ({ codec, hdr, width, height, frameRate }) =>
        elementCheck(
          {
            isTypeSupported: (type) => Ctor?.isTypeSupported(type) ?? false,
            ...(navigator.mediaCapabilities?.decodingInfo
              ? { decodingInfo: (config) => navigator.mediaCapabilities.decodingInfo(config as MediaDecodingConfiguration) }
              : {}),
          },
          codec,
          hdr,
          width !== undefined && height !== undefined ? { width, height, ...(frameRate !== undefined ? { frameRate } : {}) } : undefined,
        ),
      answers: this.elementAnswers,
      presented: () => videoPresented(video),
      ...(typeof VTTCue === 'function' ? { makeCue: (start: number, end: number, text: string) => new VTTCue(start, end, vttCueText(text)) } : {}),
      onTransport: (t) => {
        if (t.kind === 'pause') this.pause();
        else if (t.kind === 'play') this.play();
        else this.seek(t.timeUs);
      },
      ...(this.options.failElementAppends ? { failAppends: true } : {}),
      epochMs: () => performance.timeOrigin + performance.now(),
      timeOrigin: performance.timeOrigin,
      post: (cmd) => this.post(cmd),
      setTimer: (fn, ms) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      animationFrame: (fn) => {
        const id = requestAnimationFrame(fn);
        return () => cancelAnimationFrame(id);
      },
    });
    this.videoOutput = { element: video, output };
    this.videoPlaced = false;
    this.placeVideo();
    this.post({ type: 'attachVideoElement', clock: output.clock });
  }

  /**
   * Releases the output of `video` (its media source, timers and listeners' effects) when it is the attached element;
   * any other element is ignored. The same element can be attached again afterwards.
   * @example ../../examples/player-controller.browser.ts#detachVideoElement
   */
  detachVideoElement(video: HTMLVideoElement): void {
    if (this.videoOutput?.element !== video) return;
    this.videoOutput.output.dispose();
    this.videoOutput = null;
  }

  /**
   * Chooses how the engine presents video: `element` (the page's `<video>`, attached with `attachVideoElement`),
   * `canvas` (decoded frames drawn on the canvas, the default) or `auto` (HDR streams through the `<video>`, the rest on
   * the canvas). A host with a `<video>` element sends `auto` to show HDR. Set it before opening a disc.
   * @example ../../examples/player-controller.browser.ts#setVideoPath
   */
  setVideoPath(path: VideoPath): void {
    this.post({ type: 'setVideoPath', path });
  }

  /**
   * Turns deinterlacing of interlaced video (480i, 576i and 1080i discs, drawn on the canvas) on (`auto`) or off (its
   * frames are drawn woven, as the decoder gives them). Applies at once: a playlist playing reopens at the same time.
   * @example ../../examples/player-controller.browser.ts#setDeinterlace
   */
  setDeinterlace(mode: DeinterlaceMode): void {
    this.post({ type: 'setDeinterlace', mode });
  }

  /**
   * How a 3D Blu-ray is shown: `off` (in 2D), `side-by-side` or `top-bottom` for a 3D television or projector, or
   * `anaglyph` for red and cyan glasses. `decodable` says the device decodes both views in time (the page's speed
   * probe); without it a 3D film plays in 2D whatever the mode. A change between 3D modes applies at once; turning 3D
   * on or off reopens a playing 3D playlist at the same time.
   * @example ../../examples/player-controller.browser.ts#setStereoOutput
   */
  setStereoOutput(mode: StereoMode, decodable: boolean): void {
    this.post({ type: 'setStereoOutput', mode, decodable });
  }

  /**
   * How fast this device decodes a 3D Blu-ray's video through the engine's 3D decoder: pictures per second of the
   * 1080p H.264 clip shipped with the engine (sends `probeStereoDecoder`), with the decoder module's URL. A 3D pair
   * costs about a third more than one of these pictures, and a film needs 24 pairs a second. A successful answer is
   * kept; `fps` is 0 when the clip could not be decoded (not kept). Resolves null (never rejects) when the engine has no 3D decoder, will not measure now (the page is hidden or
   * a disc loads or plays), the measurement failed, or no answer came in time; a null is not kept.
   * @example ../../examples/player-controller.browser.ts#probeStereoDecoder
   */
  probeStereoDecoder(): Promise<StereoDecoderSpeed | null> {
    if (this.stereoProbe) return this.stereoProbe.promise;
    if (this.engineFailed || this.disposed) return Promise.resolve(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolve!: (speed: StereoDecoderSpeed | null) => void;
    const promise = new Promise<StereoDecoderSpeed | null>((r) => (resolve = r));
    const probe = {
      promise,
      resolve: (speed: StereoDecoderSpeed | null): void => {
        clearTimeout(timer);
        if (this.stereoProbe === probe && speed === null) this.stereoProbe = null; // a null isn't kept
        resolve(speed);
      },
    };
    this.stereoProbe = probe;
    timer = setTimeout(() => probe.resolve(null), VIDEO_PROBE_DEADLINE_MS + 5_000);
    this.post({ type: 'probeStereoDecoder' });
    return promise;
  }

  /**
   * How many channels the audio output may use: stereo, or 5.1 or 7.1 where the device offers them (`auto`). It is
   * taken when the output starts (the first play after the page loads), so a change later applies after a reload.
   * @example ../../examples/player-controller.browser.ts#setAudioChannels
   */
  setAudioChannels(choice: AudioChannelsChoice): void {
    this.audio.setChannels?.(choice);
  }

  /**
   * Night mode on or off: speech comes up and loud effects come down, for watching at low volume. It works on every
   * audio the player decodes and applies while playing, within the sound already buffered.
   * @example ../../examples/player-controller.browser.ts#setNightMode
   */
  setNightMode(on: boolean): void {
    this.post({ type: 'setNightMode', on });
  }

  /**
   * How an album's sound is drawn while an audio-only playlist plays: Beam, Score, or Off (the caption on the night
   * background). It applies at once and holds for every album opened later.
   * @example ../../examples/player-controller.browser.ts#setVisualizer
   */
  setVisualizer(mode: VisualizerMode): void {
    this.post({ type: 'setVisualizer', mode });
  }

  /** The channels the audio output plays (2, 6 or 8), or null before it started. */
  get audioOutputChannels(): number | null {
    return this.audio.outputChannels ?? null;
  }

  /**
   * Sets the player settings every disc starts with from the next open (sends `setDiscPreferences`): preferred audio,
   * subtitle and menu languages (ISO 639-2/B), the country and the Blu-ray region (1, 2 or 4 for A, B, C), written to
   * PSR16-20 as libbluray's bd_set_player_setting does. A setting left out keeps libbluray's default.
   * @example ../../examples/player-controller.browser.ts#setDiscPreferences
   */
  setDiscPreferences(settings: PlayerSettings): void {
    this.post({ type: 'setDiscPreferences', settings });
  }

  /**
   * Sets the canvas's drawing size in pixels (sends `resize`); the engine repaints at that size.
   * @example ../../examples/player-controller.browser.ts#resize
   */
  resize(width: number, height: number): void {
    this.post({ type: 'resize', width, height });
  }

  /**
   * Call from user-gesture handlers so the AudioContext is allowed to start. Resolves once the audio ring has been
   * posted to the engine (or at once when that ring already was), and also when audio could not start (a notice says why);
   * it never rejects. A host that opens a disc right after should wait for it: a playlist that starts before the ring
   * arrives plays without sound until the next playlist.
   * @example ../../examples/player-controller.browser.ts#startAudio
   */
  startAudio(): Promise<void> {
    return this.audio.ensureStarted().then(
      (ring) => {
        if (ring === this.attachedRing) return;
        this.attachedRing = ring;
        this.post({ type: 'attachAudio', ring });
      },
      (err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        this.update(withNotice(this.snapshot, { code: 'audio-output', message: `Audio output could not start: ${reason}` }));
      },
    );
  }

  /** How many times a disc was opened or closed: what was waiting on one open can tell that another came since. */
  get discOpens(): number {
    return this.opens;
  }

  /**
   * The registers a saved place needs, as the engine reads them now (its next placeState). The engine answers at once,
   * in command order, so a read made before an open or a close describes the disc that was open when it was made (a
   * save just before switching discs), and resolves; it rejects only once the engine worker has failed.
   * @example ../../examples/player-controller.browser.ts#readPlace
   */
  readPlace(): Promise<PlaceState> {
    if (this.engineFailed) return Promise.reject(this.engineFailed);
    return new Promise((resolve, reject) => {
      this.placeWaiters.push({ resolve, reject });
      this.post({ type: 'readPlace' });
    });
  }

  /**
   * Asks the engine to show the playing playlist in the page's `<video>` (the element path), for Picture in Picture or
   * the video's own fullscreen: `element` when it already plays there, `reopening` when a playlist on the canvas opens
   * again at the same time on the element path (the disc's later playlists take it too, until another disc opens), and
   * `unavailable` with the reason otherwise (see `ElementPreferenceReason`). Resolves `unavailable` (`no-playlist`)
   * when the engine has failed or the controller was disposed. Needs a video element attached with `attachVideoElement`.
   * @example ../../examples/player-controller.browser.ts#preferElement
   */
  preferElement(): Promise<ElementPreference> {
    if (this.engineFailed || this.disposed) return Promise.resolve({ outcome: 'unavailable', reason: 'no-playlist' });
    const answer = new Promise<ElementPreference>((resolve) => this.preferWaiters.push(resolve));
    this.post({ type: 'preferElement' });
    return answer;
  }

  /**
   * How fast this device decodes 1080i MPEG-2 and VC-1 video through the engine's WASM decoder, in pictures per second
   * (the bench clips shipped with the engine, an untimed warm-up and the better of two timed passes each; sends
   * `probeVideoDecoder`). A successful answer is kept: later calls get it without asking again. Resolves null (never
   * rejects) when the engine has no WASM video decoder, will not measure now (the page is hidden or a disc loads or
   * plays), the measurement failed, the engine worker failed, the controller was disposed, or no answer came within the
   * probe's deadline plus a margin (25 s); a null is not kept, so asking again measures again. Ask while no playlist plays.
   * @example ../../examples/player-controller.browser.ts#probeVideoDecoder
   */
  probeVideoDecoder(): Promise<VideoDecoderSpeed | null> {
    if (this.speedProbe) return this.speedProbe.promise;
    if (this.engineFailed || this.disposed) return Promise.resolve(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolve!: (speed: VideoDecoderSpeed | null) => void;
    const promise = new Promise<VideoDecoderSpeed | null>((r) => (resolve = r));
    const probe = {
      promise,
      resolve: (speed: VideoDecoderSpeed | null): void => {
        clearTimeout(timer);
        if (this.speedProbe === probe && speed === null) this.speedProbe = null; // a null isn't kept
        resolve(speed);
      },
    };
    this.speedProbe = probe;
    timer = setTimeout(() => probe.resolve(null), VIDEO_PROBE_DEADLINE_MS + 5_000);
    this.post({ type: 'probeVideoDecoder' });
    return promise;
  }

  /**
   * Ends the controller's pending work: a decode speed probe still waiting is answered null, and later ones answer null at
   * once; a preferElement still waiting, and later ones, answer `unavailable`. It does not close the disc or the worker.
   * @example ../../examples/player-controller.browser.ts#dispose
   */
  dispose(): void {
    this.disposed = true;
    this.speedProbe?.resolve(null);
    this.stereoProbe?.resolve(null);
    for (const w of this.preferWaiters.splice(0)) w({ outcome: 'unavailable', reason: 'no-playlist' });
    this.displayHdrOff?.();
    this.displayHdrOff = null;
  }

  private placeState(e: Extract<EngineEvent, { type: 'placeState' }>): void {
    const { type: _type, ...place } = e;
    const waiters = this.placeWaiters;
    this.placeWaiters = [];
    for (const w of waiters) w.resolve(place);
  }

  /**
   * A notice from the UI itself (the engine's arrive as events), replacing any with the same code.
   * @example ../../examples/player-controller.browser.ts#showNotice
   */
  showNotice(code: string, message: string): void {
    this.update(withNotice(this.snapshot, { code, message }));
  }

  /**
   * Opens a disc from picked files (`[path, file]` pairs, paths like `BDMV/index.bdmv`). Sends `open`; the snapshot
   * restarts from `INITIAL_SNAPSHOT` (keeping volume and mute) with state `loading`, then `titles` or `error` follows.
   * `start`: open at that place instead of running the disc's First Play (`startFailed` says when it can't).
   * @example ../../examples/player-controller.browser.ts#open
   */
  open(entries: ReadonlyArray<readonly [string, File]>, start?: StartPoint): void {
    this.opens++;
    this.refreshToken = null;
    this.supersedeServings();
    this.startAudio();
    this.update({ ...INITIAL_SNAPSHOT, volume: this.snapshot.volume, muted: this.snapshot.muted, readAheadCache: this.snapshot.readAheadCache, engineState: 'loading' });
    this.post({ type: 'open', disc: { kind: 'files', entries }, ...(start ? { start } : {}) });
  }

  /**
   * A disc on the NAS. `refreshToken` gives a fresh session token when the NAS refuses the current one; a token
   * refreshed on schedule goes to the engine through setRemoteToken. A spec's fetch port (the WebRTC route) is
   * transferred to the engine, and `release` (what serves it) runs once the engine has closed that port, after another disc
   * opened or this one closed (or failed to open), so no read of it fails early. With `bufferFirst` the engine fills the
   * disc's read-ahead cache (bufferProgress) before it opens the disc; cancelBuffer opens it at once. `start`: as open's.
   * @example ../../examples/player-controller.browser.ts#openRemote
   */
  openRemote(spec: RemoteDiscSpec, refreshToken?: () => Promise<string>, release?: () => void, bufferFirst?: BufferRequest, start?: StartPoint): void {
    this.opens++;
    this.supersedeServings();
    this.refreshToken = refreshToken ?? null;
    if (spec.fetchPort) this.servings.push({ release: release ?? null, timer: null });
    else release?.(); // nothing crosses to the engine to serve
    this.startAudio();
    this.update({ ...INITIAL_SNAPSHOT, volume: this.snapshot.volume, muted: this.snapshot.muted, readAheadCache: this.snapshot.readAheadCache, engineState: 'loading', remoteDisc: true, rtcDisc: spec.base.startsWith('rtc://') });
    this.post({ type: 'open', disc: spec, ...(bufferFirst ? { bufferFirst } : {}), ...(start ? { start } : {}) }, spec.fetchPort ? [spec.fetchPort] : []);
  }

  /**
   * An encoded episode on the NAS, played from `startUs` (from the start without it). It is read as a NAS disc is:
   * `refreshToken` answers the engine's token requests, and a spec's fetch port (the WebRTC route) is transferred, with
   * `release` run once the engine has closed it. encodeId is set until another disc opens or this one closes.
   * @example ../../examples/player-controller.browser.ts#openEncode
   */
  openEncode(spec: EncodeSpec, refreshToken?: () => Promise<string>, startUs?: number, release?: () => void): void {
    this.opens++;
    this.supersedeServings();
    this.refreshToken = refreshToken ?? null;
    if (spec.fetchPort) this.servings.push({ release: release ?? null, timer: null });
    else release?.();
    this.startAudio();
    this.update({ ...INITIAL_SNAPSHOT, volume: this.snapshot.volume, muted: this.snapshot.muted, readAheadCache: this.snapshot.readAheadCache, engineState: 'loading', remoteDisc: true, rtcDisc: spec.base.startsWith('rtc://'), encodeId: spec.encodeId });
    this.post({ type: 'openEncode', encode: spec, ...(startUs !== undefined ? { startUs } : {}) }, spec.fetchPort ? [spec.fetchPort] : []);
  }

  /**
   * Switches the open NAS disc to another version (a quality level, or the original): same disc id, never with a fetch
   * port (over WebRTC the open disc's port goes on serving). levelSwitch is 'switching' until the engine answers.
   * `audio`: with a switch to the original, the audio stream (original numbering) to keep playing.
   * @example ../../examples/player-controller.browser.ts#setLevel
   */
  setLevel(spec: RemoteDiscSpec, audio?: number): void {
    this.update({ ...this.snapshot, levelSwitch: 'switching' });
    this.post({ type: 'setLevel', disc: spec, ...(audio !== undefined ? { audio } : {}) });
  }

  /**
   * Fetches the open NAS disc's main playlist from `fromSeconds` on into its read-ahead cache, `targetBytes` of it.
   * @example ../../examples/player-controller.browser.ts#bufferAhead
   */
  bufferAhead(fromSeconds: number, targetBytes: number): void {
    this.post({ type: 'bufferAhead', fromSeconds, targetBytes });
  }

  /**
   * Stops the fill; a disc opened with bufferFirst opens at once (it plays now, with pauses).
   * @example ../../examples/player-controller.browser.ts#cancelBuffer
   */
  cancelBuffer(): void {
    this.post({ type: 'cancelBuffer' });
  }

  /** The open disc is being replaced or closed: its serving goes once the engine has closed its port, or after the backstop. */
  private supersedeServings(): void {
    for (const entry of this.servings) {
      if (entry.release && !entry.timer) entry.timer = setTimeout(() => releaseServing(entry), FETCH_PORT_RELEASE_MS);
    }
  }

  /** The engine closed the oldest fetch port it held. */
  private fetchPortClosed(): void {
    const entry = this.servings.shift();
    if (entry) releaseServing(entry);
  }

  /**
   * A fresh session token for the open NAS disc.
   * @example ../../examples/player-controller.browser.ts#setRemoteToken
   */
  setRemoteToken(token: string): void {
    this.post({ type: 'remoteToken', token });
  }

  /** The engine got a 401; without an answer within 10 s it fails the disc as unpaired. */
  private answerTokenRequest(): void {
    this.refreshToken?.().then(
      (token) => this.setRemoteToken(token),
      () => undefined,
    );
  }

  /**
   * Plays a playlist by id, from its start. Sends `playPlaylist` and first drops the previous playlist's notices.
   * @example ../../examples/player-controller.browser.ts#playPlaylist
   */
  playPlaylist(playlistId: string): void {
    this.startAudio();
    // Drop the previous playlist's notices now; the engine handles commands in order, so every notice
    // it emits for the new playlist arrives after this. Disc-level (bdj, the no-picture notice the engine sends once per
    // disc) and device-level (audio-output) notices stay; the picked playlist stops a BD-J title, so its ignored-tap
    // notice goes. Opening a disc clears them all.
    const playlistScoped = (code: string): boolean =>
      code.startsWith('unsupported-') || code === 'audio-disabled' || code === 'decoder-recovered' || code === 'audio-track' || code === 'angle' || code === 'bdj-tap-ignored' || code === 'hddvd-menu' || code === 'vcd-menu';
    this.update({ ...this.snapshot, notices: this.snapshot.notices.filter((n) => !playlistScoped(n.code)) });
    this.post({ type: 'playPlaylist', playlistId });
  }

  /**
   * Starts or resumes playback (sends `play`, and starts audio if it is not running).
   * @example ../../examples/player-controller.browser.ts#play
   */
  play(): void {
    this.startAudio();
    this.post({ type: 'play' });
  }

  /**
   * Pauses playback (sends `pause`). `system` makes it a pause of the host's own and not the viewer's Pause key: a
   * disc's program is not told of it as that key, so it cannot take it. A disc that masks pause refuses either.
   * @example ../../examples/player-controller.browser.ts#pause
   */
  pause(system = false): void {
    this.post(system ? { type: 'pause', system: true } : { type: 'pause' });
  }

  /**
   * Pauses when the state is `playing` or `buffering`, plays otherwise.
   * @example ../../examples/player-controller.browser.ts#togglePlay
   */
  togglePlay(): void {
    const state = this.snapshot.engineState;
    // from slow motion the toggle is Play: back to normal speed
    const slow = this.snapshot.scanRate > 0 && this.snapshot.scanRate < 1;
    if ((state === 'playing' || state === 'buffering') && !this.snapshot.stillHeld && !slow) this.pause();
    else this.play();
  }

  /**
   * Seeks the current playlist to `timeUs` microseconds, clamped to 0 and its duration. The snapshot's `timeUs` follows from the engine.
   * @example ../../examples/player-controller.browser.ts#seek
   */
  seek(timeUs: number): void {
    this.post({ type: 'seek', timeUs: Math.min(Math.max(0, timeUs), this.snapshot.durationUs) });
  }

  /**
   * Seeks relative to the last known position, `deltaUs` microseconds (negative goes back).
   * @example ../../examples/player-controller.browser.ts#seekBy
   */
  seekBy(deltaUs: number): void {
    this.seek(this.snapshot.timeUs + deltaUs);
  }

  /**
   * Fast forward: starts at twice the speed, and each further call doubles it up to 32 times. Pictures are shown in
   * turn with no sound; `play` returns to normal playback and `pause` stops on the picture. The engine refuses it
   * where the disc masks forward play. The snapshot's `scanRate` follows from the engine.
   * @example ../../examples/player-controller.browser.ts#fastForward
   */
  fastForward(): void {
    this.post({ type: 'scan', direction: 'forward' });
  }

  /**
   * Fast reverse: like `fastForward`, backwards (`scanRate` -2 to -32). At the playlist's start playback goes on from there.
   * @example ../../examples/player-controller.browser.ts#rewind
   */
  rewind(): void {
    this.post({ type: 'scan', direction: 'backward' });
  }

  /**
   * While paused, shows the next picture (frame step). Does nothing while playing.
   * @example ../../examples/player-controller.browser.ts#frameStep
   */
  frameStep(): void {
    this.post({ type: 'frameStep' });
  }

  /**
   * While paused, shows the picture before the one on screen. Does nothing while playing.
   * @example ../../examples/player-controller.browser.ts#frameBack
   */
  frameBack(): void {
    this.post({ type: 'frameStep', back: true });
  }

  /**
   * Slow motion: plays at half speed with no sound, and each further call halves the speed down to a sixteenth
   * (`scanRate` 0.5 to 0.0625). `play` and `togglePlay` return to normal speed; `pause` pauses.
   * @example ../../examples/player-controller.browser.ts#slowMotion
   */
  slowMotion(): void {
    this.post({ type: 'slow' });
  }

  /**
   * Seeks to the next chapter (sends `nextChapter`; the engine refuses it where an HDMV or plain-playlist disc's UO mask forbids skipping; a running BD-J title is not checked).
   * @example ../../examples/player-controller.browser.ts#nextChapter
   */
  nextChapter(): void {
    this.post({ type: 'nextChapter' });
  }

  /**
   * Seeks to the previous chapter (sends `prevChapter`; refused like `nextChapter`).
   * @example ../../examples/player-controller.browser.ts#prevChapter
   */
  prevChapter(): void {
    this.post({ type: 'prevChapter' });
  }

  /**
   * Sets the volume, clamped to 0 to 1. Applied on the main thread's audio output; the engine is not told.
   * @example ../../examples/player-controller.browser.ts#setVolume
   */
  setVolume(volume: number): void {
    const v = Math.min(Math.max(0, volume), 1);
    this.audio.setVolume(v);
    this.update({ ...this.snapshot, volume: v });
  }

  /**
   * Volume keys: change the level and unmute, so the change is audible.
   * @example ../../examples/player-controller.browser.ts#adjustVolume
   */
  adjustVolume(delta: number): void {
    if (this.snapshot.muted) this.toggleMute();
    this.setVolume(this.snapshot.volume + delta);
  }

  /**
   * Flips mute on the audio output; the volume is kept.
   * @example ../../examples/player-controller.browser.ts#toggleMute
   */
  toggleMute(): void {
    const muted = !this.snapshot.muted;
    this.audio.setMuted(muted);
    this.update({ ...this.snapshot, muted });
  }

  /**
   * Switches to the audio track with that `index`. Ignored for an unknown or undecodable track or the one already
   * playing. The snapshot's `selectedAudio` changes at once and an `audio-track` notice names the track; the engine's
   * `tracks` event corrects it if the switch is refused.
   * @example ../../examples/player-controller.browser.ts#selectAudio
   */
  selectAudio(index: number): void {
    const track = this.snapshot.audioTracks.find((t) => t.index === index);
    if (!track?.playable || index === this.snapshot.selectedAudio) return;
    this.post({ type: 'selectAudio', index });
    // Shown at once so the next A press moves on; the engine's `tracks` event corrects it if the switch is refused.
    const selected = { ...this.snapshot, selectedAudio: index };
    this.update(withNotice(selected, { code: 'audio-track', message: `Audio: ${trackLabel(track)}` }));
  }

  /**
   * Plays camera angle `angle` (from 1 to the snapshot's `angleCount`) of the multi-angle part on screen, as a
   * player's Angle key does. Ignored outside such a part, for an angle it lacks, or for the one playing. The snapshot's
   * `angle` changes at once and an `angle` notice names it; the engine's `angles` event corrects it if the disc refuses
   * the change. The picture changes at the disc's next angle change point, or after a brief refill.
   * @example ../../examples/player-controller.browser.ts#selectAngle
   */
  selectAngle(angle: number): void {
    const { angleCount } = this.snapshot;
    if (!Number.isInteger(angle) || angle < 1 || angle > angleCount || angle === this.snapshot.angle) return;
    this.post({ type: 'selectAngle', angle });
    this.update(withNotice({ ...this.snapshot, angle }, { code: 'angle', message: `Angle ${angle} of ${angleCount}` }));
  }

  /**
   * Shows or hides the Blu-ray's picture-in-picture window (its secondary video, such as a picture commentary), as a
   * player's PiP key does. Nothing happens while the snapshot's `secondaryVideoAvailable` is false; where the disc
   * forbids the change the engine answers with the `uo-masked` notice.
   * @example ../../examples/player-controller.browser.ts#setSecondaryVideo
   */
  setSecondaryVideo(on: boolean): void {
    if (!this.snapshot.secondaryVideoAvailable || on === this.snapshot.secondaryVideoShown) return;
    this.post({ type: 'setSecondaryVideo', on });
  }

  /**
   * The I key: the picture-in-picture window on or off.
   * @example ../../examples/player-controller.browser.ts#toggleSecondaryVideo
   */
  toggleSecondaryVideo(): void {
    this.setSecondaryVideo(!this.snapshot.secondaryVideoShown);
  }

  /**
   * Mixes the Blu-ray's secondary audio (such as the sound of a picture-in-picture commentary) into the sound, or
   * stops, as a player's secondary audio key does. Nothing happens while the snapshot's `secondaryAudioAvailable` is
   * false; where the disc forbids the change the engine answers with the `uo-masked` notice.
   * @example ../../examples/player-controller.browser.ts#setSecondaryAudio
   */
  setSecondaryAudio(on: boolean): void {
    if (!this.snapshot.secondaryAudioAvailable || on === this.snapshot.secondaryAudioOn) return;
    this.post({ type: 'setSecondaryAudio', on });
  }

  /**
   * The O key: secondary audio on or off.
   * @example ../../examples/player-controller.browser.ts#toggleSecondaryAudio
   */
  toggleSecondaryAudio(): void {
    this.setSecondaryAudio(!this.snapshot.secondaryAudioOn);
  }

  /**
   * The G key: the next angle of the multi-angle part on screen, wrapping around.
   * @example ../../examples/player-controller.browser.ts#cycleAngle
   */
  cycleAngle(): void {
    if (this.snapshot.angleCount < 2) return;
    this.selectAngle((this.snapshot.angle % this.snapshot.angleCount) + 1);
  }

  /**
   * The A key: the next playable track, wrapping around.
   * @example ../../examples/player-controller.browser.ts#cycleAudio
   */
  cycleAudio(): void {
    const playable = this.snapshot.audioTracks.filter((t) => t.playable);
    if (playable.length < 2) return;
    const at = playable.findIndex((t) => t.index === this.snapshot.selectedAudio);
    this.selectAudio(playable[(at + 1) % playable.length].index);
  }

  /**
   * One subtitle choice. Checked against the UO mask like the keys: a change of PG stream is pgChange, turning PG's
   * display on or off is pgEnableDisable (the engine checks the exact register change itself).
   * @example ../../examples/player-controller.browser.ts#selectSubtitle
   */
  selectSubtitle(choice: SubtitleChoice): void {
    const subs = this.snapshot.subtitles;
    const current = subs?.selected ?? 'off';
    const currentPg = typeof current === 'object' ? current.pg : null;
    if (choice.kind === 'pg' && choice.stream === currentPg) return;
    if (choice.kind !== 'pg' && current === (choice.kind === 'text' ? 'text' : 'off')) return;
    const op: UoOp = choice.kind === 'pg' && currentPg !== null ? 'pgChange' : 'pgEnableDisable';
    const touchesPg = choice.kind === 'pg' || currentPg !== null;
    if (touchesPg && !this.allow(op)) return;
    this.post({ type: 'selectSubtitle', choice });
    // shown at once so the next S press moves on; the engine's `subtitles` event corrects it if the change is refused
    if (subs) {
      const selected = choice.kind === 'pg' ? { pg: choice.stream } : choice.kind === 'text' ? ('text' as const) : ('off' as const);
      this.update({ ...this.snapshot, subtitles: { ...subs, selected } });
    }
  }

  /**
   * A text subtitle (TextST) viewer style: its index in `subtitles.textStStyleLabels`, or null for the disc's own. Drawn
   * from the next caption and kept while the disc is open; shown at once in the snapshot's `subtitles.textStStyle`.
   * @example ../../examples/player-controller.browser.ts#selectTextStStyle
   */
  selectTextStStyle(index: number | null): void {
    this.post({ type: 'selectTextStStyle', index });
    const subs = this.snapshot.subtitles;
    if (subs?.textStStyleLabels) this.update({ ...this.snapshot, subtitles: { ...subs, textStStyle: index } });
  }

  /**
   * The S key: Off → each PG track → the subtitle file → Off.
   * @example ../../examples/player-controller.browser.ts#cycleSubtitles
   */
  cycleSubtitles(): void {
    const subs = this.snapshot.subtitles;
    if (!subs) return;
    const order: SubtitleChoice[] = [{ kind: 'off' }, ...subs.pg.map((t): SubtitleChoice => ({ kind: 'pg', stream: t.index })), ...(subs.text ? [{ kind: 'text' } as const] : [])];
    if (order.length < 2) return;
    const sel = subs.selected;
    const at = order.findIndex((c) => (c.kind === 'pg' ? typeof sel === 'object' && sel.pg === c.stream : c.kind === sel));
    this.selectSubtitle(order[(at + 1) % order.length]!);
  }

  /**
   * Loads one subtitle file as the text set; see `loadSubtitleFiles`.
   * @example ../../examples/player-controller.browser.ts#loadSubtitleFile
   */
  async loadSubtitleFile(file: File, encoding?: string): Promise<void> {
    await this.loadSubtitleFiles([file], encoding);
  }

  /**
   * A pick or drop: its subtitle files become the set (sent with its fonts, every buffer transferred); a pick of
   * fonts alone adds them to an ASS set. `encoding` answers an encoding prompt.
   * @example ../../examples/player-controller.browser.ts#loadSubtitleFiles
   */
  async loadSubtitleFiles(files: readonly File[], encoding?: string): Promise<void> {
    const fonts = splitPick(files).fonts;
    const subtitles = pickedSubtitles(files);
    if (!subtitles.length) {
      if (fonts.length && this.snapshot.subtitles?.text?.files.some((f) => f.format === 'ass')) await this.addSubtitleFonts(fonts);
      return;
    }
    if (subtitles.some((f) => f.size > MAX_SUBTITLE_FILE_BYTES)) {
      this.update(withNotice(this.snapshot, { code: 'subtitle-file', message: 'This file is too large to be a subtitle file' }));
      return;
    }
    let picked = subtitles;
    if (picked.length > MAX_SUBTITLE_FILES) {
      picked = picked.slice(0, MAX_SUBTITLE_FILES);
      this.update(withNotice(this.snapshot, { code: 'subtitle-file', message: `Only the first ${MAX_SUBTITLE_FILES} subtitle files were loaded` }));
    }
    const fontData = await this.readFonts(fonts);
    this.pendingSubtitleLoad = [...picked, ...fonts];
    const fileData = await Promise.all(picked.map(async (f) => ({ name: f.name, bytes: await f.arrayBuffer() })));
    const transfer = [...fileData, ...fontData].map((d) => d.bytes);
    this.post({ type: 'addTextSubtitles', files: fileData, ...(fontData.length ? { fonts: fontData } : {}), ...(encoding !== undefined ? { encoding } : {}) }, transfer);
  }

  /**
   * More fonts for the set's ASS files.
   * @example ../../examples/player-controller.browser.ts#addSubtitleFonts
   */
  async addSubtitleFonts(files: readonly File[]): Promise<void> {
    const fonts = await this.readFonts(splitPick(files).fonts);
    if (fonts.length) this.post({ type: 'addSubtitleFonts', fonts }, fonts.map((f) => f.bytes));
  }

  /** Font files within the size limits; the rest are skipped with a notice naming them. */
  private async readFonts(files: readonly File[]): Promise<{ name: string; bytes: ArrayBuffer }[]> {
    const kept: File[] = [];
    const skipped: string[] = [];
    let total = 0;
    for (const f of files) {
      if (f.size > MAX_FONT_BYTES || total + f.size > MAX_FONTS_BYTES) skipped.push(f.name);
      else {
        kept.push(f);
        total += f.size;
      }
    }
    if (skipped.length) this.update(withNotice(this.snapshot, { code: 'subtitle-fonts', message: `Fonts over the size limit were skipped: ${skipped.join(', ')}` }));
    return Promise.all(kept.map(async (f) => ({ name: f.name, bytes: await f.arrayBuffer() })));
  }

  /**
   * Places a file of the text set at a playlist time in microseconds (null: not placed, so the file shows nowhere).
   * @example ../../examples/player-controller.browser.ts#setSubtitleStart
   */
  setSubtitleStart(file: number, startUs: number | null): void {
    this.post({ type: 'setSubtitleStart', file, startUs });
  }

  /** How many times the encoding prompt was cancelled: a load waiting on its answer can tell it won't come. */
  get encodingCancels(): number {
    return this.cancels;
  }

  /**
   * The encoding prompt's answer; null cancels.
   * @example ../../examples/player-controller.browser.ts#answerEncoding
   */
  async answerEncoding(encoding: string | null): Promise<void> {
    const load = this.pendingSubtitleLoad;
    this.pendingSubtitleLoad = null;
    if (encoding === null) this.cancels++;
    this.update({ ...this.snapshot, encodingPrompt: null });
    if (encoding !== null && load) await this.loadSubtitleFiles(load, encoding);
  }

  /**
   * Removes the whole text subtitle set (sends `removeTextSubtitle`).
   * @example ../../examples/player-controller.browser.ts#removeSubtitleFile
   */
  removeSubtitleFile(): void {
    this.post({ type: 'removeTextSubtitle' });
  }

  /**
   * The `[` and `]` keys move the showing subtitle file's cues by `deltaMs`, with a short notice of the new offset.
   * @example ../../examples/player-controller.browser.ts#shiftSubtitles
   */
  shiftSubtitles(deltaMs: number): void {
    const subs = this.snapshot.subtitles;
    const text = subs?.text;
    if (!subs || !text) return;
    const file = this.snapshot.telemetry?.textFile ?? (text.files.length === 1 ? 0 : null);
    if (file !== null) this.shiftSubtitleFile(file, deltaMs);
  }

  /**
   * Moves one file of the set by `deltaMs`, with a short notice of its new offset.
   * @example ../../examples/player-controller.browser.ts#shiftSubtitleFile
   */
  shiftSubtitleFile(file: number, deltaMs: number): void {
    const subs = this.snapshot.subtitles;
    const text = subs?.text;
    const current = text?.files[file];
    if (!subs || !text || !current) return;
    const offsetMs = Math.max(-MAX_SUBTITLE_OFFSET_MS, Math.min(MAX_SUBTITLE_OFFSET_MS, current.offsetMs + deltaMs));
    this.post({ type: 'setSubtitleOffset', file, ms: offsetMs });
    const files = text.files.map((f, i) => (i === file ? { ...f, offsetMs } : f));
    this.update(withNotice({ ...this.snapshot, subtitles: { ...subs, text: { ...text, files } } }, { code: 'subtitle-offset', message: `Subtitles ${formatSubtitleOffset(offsetMs)}` }));
  }

  /**
   * Changes the text subtitle scale by `delta`, clamped to the scale limits and rounded to one decimal; ignored without a text set.
   * @example ../../examples/player-controller.browser.ts#scaleSubtitles
   */
  scaleSubtitles(delta: number): void {
    const subs = this.snapshot.subtitles;
    if (!subs?.text) return;
    const scale = Math.round(Math.max(MIN_SUBTITLE_SCALE, Math.min(MAX_SUBTITLE_SCALE, subs.scale + delta)) * 10) / 10;
    this.post({ type: 'setSubtitleScale', scale });
    this.update({ ...this.snapshot, subtitles: { ...subs, scale } });
  }

  /**
   * The page is going away: a BD-J disc's saved data is stored now rather than after its debounce.
   * @example ../../examples/player-controller.browser.ts#flushSaves
   */
  flushSaves(): void {
    this.post({ type: 'flushSaves' });
  }

  /**
   * The page was hidden or shown (document.hidden): a BD-J title's start-up timeout counts only visible time.
   * @example ../../examples/player-controller.browser.ts#setVisibility
   */
  setVisibility(hidden: boolean): void {
    this.post({ type: 'visibility', hidden });
  }

  /**
   * Tells the engine which memory limits to use (sent once, before a disc opens).
   * @example ../../examples/player-controller.browser.ts#setMemoryProfile
   */
  setMemoryProfile(profile: MemoryProfileName): void {
    this.post({ type: 'setMemoryProfile', profile });
  }

  /**
   * Applies a shader set to the video; null turns shaders off.
   * @example ../../examples/player-controller.browser.ts#setShaderSet
   */
  setShaderSet(set: ShaderSetData | null): void {
    this.post({ type: 'setVideoShaders', set });
  }

  /**
   * An index title of an HDMV disc (its movie object decides what plays).
   * @example ../../examples/player-controller.browser.ts#playTitle
   */
  playTitle(title: number): void {
    this.startAudio();
    this.post({ type: 'playTitle', title });
  }

  /**
   * Top Menu.
   * @example ../../examples/player-controller.browser.ts#menuCall
   */
  menuCall(): void {
    this.startAudio();
    this.post({ type: 'menuCall' });
  }

  /**
   * Whether the disc's current UO mask forbids `op`.
   * @example ../../examples/player-controller.browser.ts#isMasked
   */
  isMasked(op: UoOp): boolean {
    return this.snapshot.uoMask.includes(op);
  }

  /**
   * False (with the engine's notice, shown at once) if the disc masks `op`; the engine still checks every command itself.
   * @example ../../examples/player-controller.browser.ts#allow
   */
  allow(op: UoOp): boolean {
    if (!this.isMasked(op)) return true;
    this.update(withNotice(this.snapshot, { code: 'uo-masked', message: UO_MASKED_MESSAGE }));
    return false;
  }

  /**
   * `repeat`: a held key's auto-repeat. `phase`: `press` as the key goes down and `release` as it comes up, which a
   * BD-J application hears as two events (an HDMV or DVD menu acts on the press and ignores the release); without
   * it the key is pressed and released at once, as a tap on a button is. `red`, `green`, `yellow` and `blue` are
   * the remote's colour keys, for BD-J applications.
   * @example ../../examples/player-controller.browser.ts#menuKey
   */
  menuKey(key: MenuKey, repeat = false, phase?: 'press' | 'release'): void {
    this.post({ type: 'menuKey', key, ...(repeat ? { repeat } : {}), ...(phase ? { phase } : {}) });
  }

  /**
   * (x, y) in the 1920×1080 menu space.
   * @example ../../examples/player-controller.browser.ts#pointer
   */
  pointer(kind: 'move' | 'click', x: number, y: number): void {
    this.post({ type: 'pointer', kind, x, y });
  }

  /**
   * Removes the notice with that code.
   * @example ../../examples/player-controller.browser.ts#dismissNotice
   */
  dismissNotice(code: string): void {
    this.update({ ...this.snapshot, notices: this.snapshot.notices.filter((n) => n.code !== code) });
  }

  /**
   * Closes the open disc (sends `close`) and resets the snapshot, keeping volume, mute and the cache flag.
   * @example ../../examples/player-controller.browser.ts#closeDisc
   */
  closeDisc(): void {
    this.opens++;
    this.refreshToken = null;
    this.supersedeServings();
    this.post({ type: 'close' });
    this.update({ ...INITIAL_SNAPSHOT, volume: this.snapshot.volume, muted: this.snapshot.muted, readAheadCache: this.snapshot.readAheadCache });
  }

  private post(cmd: EngineCommand, transfer: Transferable[] = []): void {
    // a disc's first program may ask what the display can do (an Ultra HD disc's HDR check): the engine is told
    // before it opens one, since the HDR overlay canvas, which also says, may be attached only after
    if (cmd.type === 'open' && !this.displayHdrOff) {
      const match = this.options.matchMedia ?? (typeof matchMedia === 'function' ? (q: string) => matchMedia(q) : null);
      if (match) this.worker.postMessage({ type: 'setDisplayHdr', displayHdr: match('(dynamic-range: high)').matches } satisfies EngineCommand, []);
    }
    this.worker.postMessage(cmd, transfer);
  }

  private update(next: PlayerSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}
