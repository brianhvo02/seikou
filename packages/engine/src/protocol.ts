/*
 * The contract between the page (PlayerController, on the main thread) and the engine worker (Player): every message in
 * either direction is a variant of EngineCommand or EngineEvent, all structured-cloneable. Commands run one at a time in
 * the order they arrive, except the ones marked "handled at once". Change this file first when a feature crosses the
 * boundary.
 */

import type { MemoryProfileName } from './memory-profile';
import type { JvmMemoryStats } from './bdj-types';
import type { ClockMode } from './clock/master-clock';
import type { DiscErrorCode } from '@seikou/bdmv/byte-source';
import type { DiscManifest } from '@seikou/nas/nas-api';
import type { DiscSpec, RemoteDiscSpec } from './disc/disc-spec';
import type { RemoteFailure } from './disc/http-transport';
import type { PlaylistSummary } from './disc/open-disc';
import type { PlayerSettings } from './disc/player-settings';
import type { UoOp } from './hdmv/uo-mask';
import type { Chapter } from './nav/timeline';
import type { DeinterlaceStats } from './deinterlace/deinterlacer';

/**
 * What the player is doing: nothing open or between playlists (`idle`), opening a disc (`loading`), `paused`, waiting for
 * data with the picture frozen (`buffering`), `playing`, past the playlist's end (`ended`), or stopped by a failure
 * (`error`).
 */
export type PlaybackState = 'idle' | 'loading' | 'paused' | 'buffering' | 'playing' | 'ended' | 'error';
/**
 * Where a playlist's H.264 or HEVC video is drawn: 'element' (the page's video element, through Media Source Extensions),
 * 'canvas' (decoded by the engine with WebCodecs), or 'auto' (the engine picks: the element for HDR streams, the canvas
 * for the rest). The engine starts at 'canvas'; a host that attaches a video element sends 'auto' (or 'element') to
 * use it. A shader set that can run here takes the canvas whatever the path, for a stream the engine's own decoder can
 * configure (one it can't still goes to the element, without the shaders).
 */
export type VideoPath = 'auto' | 'element' | 'canvas';

/** The answer to preferElement: the playlist already plays on the element path, opens again there, or can't (with why). */
export type ElementPreference = { readonly outcome: 'element' | 'reopening' } | { readonly outcome: 'unavailable'; readonly reason: ElementPreferenceReason };

/**
 * Why the playing playlist can't take the element path when the page asks for it (preferElement): no playlist plays,
 * the Video output setting is Canvas, its video is not H.264 or HEVC (or it is an encode's), a shader set holds the
 * canvas, the element failed on this disc, the page said its element can't play the stream, or no element is attached.
 */
export type ElementPreferenceReason = 'no-playlist' | 'canvas' | 'codec' | 'encode' | 'shaders' | 'element-failed' | 'refused' | 'no-element';

/** The deinterlacing setting: `auto` deinterlaces interlaced video on the canvas path, `off` draws its frames woven. */
export type DeinterlaceMode = 'auto' | 'off';
/**
 * How a 3D Blu-ray's two views are shown: `off` plays the disc in 2D; `side-by-side` and `top-bottom` put the two
 * views in the two halves of the picture, as a 3D television or projector takes them; `anaglyph` overlays them in red
 * and cyan, for coloured glasses.
 */
export type StereoMode = 'off' | 'side-by-side' | 'top-bottom' | 'anaglyph';

/** Telemetry's 3D field. */
export interface StereoTelemetry {
  /** The output chosen. */
  readonly mode: StereoMode;
  /** Both views of the playing playlist are being decoded. */
  readonly playing: boolean;
  /** Pairs sent to the decoder since the playlist opened. */
  readonly pairs: number;
  /** The decoder's mean time per pair in milliseconds; null before any, and while not playing in 3D. */
  readonly decodeMs: number | null;
  /**
   * Why the playing playlist is not in 3D, null when it is: the setting is off, the playlist has no second view, the
   * device does not decode a pair in time (or has no decoder for it), or the second view could not be read or decoded.
   */
  readonly off: 'setting' | 'not-3d' | 'slow' | 'failed' | null;
}

/**
 * What fills the screen while an album with no picture (a Super Audio CD) plays: `beam`, a line of light that pitch
 * bands lift filaments out of; `score`, pitch against the last twelve seconds; `off`, the background alone.
 */
export type VisualizerMode = 'beam' | 'score' | 'off';

/**
 * The visualizer of the playing album: its `mode`, its `step` down under load (0 full; 1 half the filaments and half
 * Score's history across; 2 also half the drawing resolution), and of the picture drawn last the overall `level` (0 to
 * 1) and `peakBand`, the strongest of its 96 pitch bands from C2 (0) to C7 (95), or -1 in silence.
 */
export interface VisualizerTelemetry {
  readonly mode: VisualizerMode;
  readonly step: number;
  readonly level: number;
  readonly peakBand: number;
}

/**
 * What deinterlacing is doing for the playing interlaced playlist: the `setting`, `stats` while the deinterlacer runs
 * (its field order and where it came from, the cadence mode, locks and breaks, GPU time per picture (null where the
 * browser has no timer query), ring size, `fallback` (interpolated fields drawn cheaply) and `frameRate` (video shown
 * one picture a frame, the step after `fallback`)), and `woven`, the reason the frames are drawn woven (the
 * setting is off, no WebGL2, the GPU failed) or null while they are deinterlaced.
 */
export interface DeinterlaceTelemetry {
  readonly setting: DeinterlaceMode;
  readonly stats: DeinterlaceStats | null;
  readonly woven: string | null;
  /**
   * The software WebGL renderer (SwiftShader, llvmpipe) of a device too slow for the GPU deinterlacer, whose interlaced
   * video is made whole field by field on the CPU instead (line interpolation, at field rate, no film detection); null
   * when it isn't.
   */
  readonly cpu: string | null;
  /**
   * How much the CPU path makes of each frame (with `cpu`): `field` (field rate), or after it fell behind, `frame` (one
   * interpolated picture a frame) or `woven` (the frames as decoded); null when the CPU path isn't in use.
   */
  readonly cpuStep: 'field' | 'frame' | 'woven' | null;
}

/**
 * A stream's HDR facts, which the page needs to tell whether its video element can show it: the transfer function
 * (`pq` or `hlg`) and whether the stream carries mastering display metadata.
 */
export interface ElementHdr {
  readonly transfer: 'pq' | 'hlg';
  readonly mastering: boolean;
}

/**
 * What the engine asks the page about a stream before it takes the element path: the codec string, the HDR facts (null
 * for SDR) and, when the engine knows them, the coded picture size and the frame rate (frames per second), so the page
 * can ask the browser about the stream as it is. The page's answer echoes these fields.
 */
export interface ElementQuery {
  readonly codec: string;
  readonly hdr: ElementHdr | null;
  readonly width?: number;
  readonly height?: number;
  readonly frameRate?: number;
}

/**
 * What the page found when it asked the browser whether its video element plays a stream: `mse` is the media source
 * class's `isTypeSupported` answer; `decodingInfo` is Media Capabilities' `supported` for an HDR stream, `'missing'`
 * where the browser has no `decodingInfo`, `'threw'` where it threw, and null when it wasn't asked (an SDR stream, or
 * one `isTypeSupported` refused).
 */
export interface ElementCheck {
  readonly mse: boolean;
  readonly decodingInfo: boolean | 'missing' | 'threw' | null;
}

/**
 * Overlays over HDR video: whether the page's display reports HDR, the presenter's state (`none` before an HDR element
 * session on an HDR display asked for one, or where the engine has no way to make one; `pending` while it is made;
 * `webgpu` once made; `unavailable` when it couldn't be, `lost` when its GPU device was lost, both with `reason`),
 * whether the overlays go through it now (`active`), and the gain on their white.
 */
export interface HdrOverlayTelemetry {
  readonly displayHdr: boolean;
  readonly presenter: 'none' | 'pending' | 'webgpu' | 'unavailable' | 'lost';
  readonly reason: string | null;
  readonly active: boolean;
  readonly gain: number;
  /** In HDR overlay mode, the overlay layer's size in pixels (the overlay rectangle, capped by the memory profile). */
  readonly layer?: { readonly width: number; readonly height: number } | null;
  /** Time spent handing layers to the presenter on the engine's thread, ms (CPU side; the GPU's work is not counted). */
  readonly presentMs?: { readonly last: number; readonly mean: number; readonly max: number; readonly count: number } | null;
}

/**
 * The playing playlist's latest question to the page about its video element, for telemetry: what was asked (`codec`,
 * `hdr`, and `size` with the frame rate when known, else null), what the page found (`mse` and `decodingInfo`, null
 * when the page sent no check, as after a timeout), the `answer` that chose the path (`'timeout'` when the page didn't
 * answer in time, null while it is awaited) and `colour`, the colour description the engine read from the stream's SPS
 * (null when the SPS has none).
 */
export interface ElementQueryTelemetry {
  readonly codec: string;
  readonly hdr: ElementHdr | null;
  readonly size: { readonly width: number; readonly height: number; readonly frameRate?: number } | null;
  readonly mse: boolean | null;
  readonly decodingInfo: ElementCheck['decodingInfo'];
  readonly answer: boolean | 'timeout' | null;
  readonly colour: { readonly primaries: number; readonly transfer: number; readonly matrix: number } | null;
}

/**
 * What a `notice` event is about; the page decides how to show each.
 * - `no-picture`: the disc's video can't be decoded here and plays without a picture (carried by `unsupported`).
 * - `bdj`: the disc or title uses BD-J, which this player or browser can't run.
 * - `bdj-tap-ignored`: a tap on a BD-J menu got no reaction.
 * - `bdj-failed`: BD-J started and failed or hung; the playlist picker takes over.
 * - `bdj-storage`: what a BD-J disc saves won't last (BDJ_STORAGE_MESSAGE).
 * - `bdj-verify`: a BD-J disc's Java code broke a safety rule and that part of it was stopped (bdjVerifyMessage).
 * - `audio-disabled`: audio can't be played (no output, or the stream failed), so playback goes on without sound.
 * - `decoder-recovered`: the video decoder hit an error and resumed at the next key frame.
 * - `uo-masked`: the disc forbids the operation the user asked for here.
 * - `subtitle-file`: a subtitle file the user added could not be read, wholly or in part.
 * - `subtitle-fonts`: fonts for ASS subtitles could not be read or are missing.
 * - `menu-memory`: the disc's menus need more memory than this device allows.
 * - `subtitle-memory`: the disc's text subtitles or sub-path PG track need more memory than this device allows.
 * - `nas-waiting`: a NAS disc's read is waiting for the NAS drive (cleared by `noticeCleared`).
 * - `element-failed`: the page's video element failed, so the disc's video plays on the canvas from then on.
 * - `dvd-menu`: a DVD's menus can't run, so its titles are picked from the list.
 * - `hddvd-menu`: an HD DVD's menus are not run (HDDVD_MENU_MESSAGE); sent once when the disc opens.
 * - `vcd-menu`: a Video CD's playback control menus are not run (VCD_MENU_MESSAGE); sent once when the disc opens.
 * - `stereo-failed`: the second view of a 3D playlist could not be read or decoded, so it plays in 2D.
 * - `stereo-slow`: a 3D output is chosen but this device does not decode both views in time, so the playlist plays in 2D.
 * - `stereo-restart`: 3D was turned on while a 3D disc plays a 2D playlist it chose when it started: the disc must be
 *   started again to show its 3D one.
 */
export type NoticeCode = 'element-failed' | 'no-picture' | 'bdj' | 'bdj-tap-ignored' | 'bdj-failed' | 'bdj-storage' | 'bdj-verify' | 'audio-disabled' | 'decoder-recovered' | 'uo-masked' | 'subtitle-file' | 'subtitle-fonts' | 'menu-memory' | 'subtitle-memory' | 'nas-waiting' | 'dvd-menu' | 'hddvd-menu' | 'vcd-menu' | 'stereo-failed' | 'stereo-slow' | 'stereo-restart';
/** RemoteFailure: a NAS disc changed, the NAS cannot be reached, or this device is no longer paired. */
export type ErrorCode = DiscErrorCode | RemoteFailure | 'corrupt-disc' | 'decoder-failed' | 'no-video' | 'internal';

/**
 * Counters and measurements the engine reports about itself, sent every 500 ms in a `telemetry` event. The page shows
 * some and the end-to-end tests read the rest (`?telemetry=1`). Counters count since the disc opened unless said otherwise.
 */
export interface Telemetry {
  /** The master clock's playlist time, in microseconds. */
  readonly clockUs: number;
  /** Whether the clock follows the audio output or the wall clock. */
  readonly clockMode: ClockMode;
  /** Mean of (clock − frame timestamp) for frames first drawn in this window while playing. */
  readonly avOffsetMeanUs: number | null;
  /** The largest absolute value of the same offsets, in microseconds; null with no frames in the window. */
  readonly avOffsetMaxAbsUs: number | null;
  /** Frames the two offsets above cover: those first drawn since the last telemetry event while playing. */
  readonly framesInWindow: number;
  /** Decoded frames presented; stays 0 for a playlist without a picture (whose bdj.firstFrameMs is its first black frame). */
  readonly framesPresented: number;
  /** Decoded frames closed without being shown because they were already late or stale. */
  readonly framesDropped: number;
  /** Audio waiting in the output ring, in milliseconds. */
  readonly audioBufferedMs: number;
  /** Times the audio output ran out of data while playing. */
  readonly audioUnderruns: number;
  /** Transport packets the demuxer found damaged, plus audio frames that failed to decode. */
  readonly corruptPackets: number;
  /** Coding name of the stream whose decoder last produced PCM, or null before any. */
  readonly audioCodec: string | null;
  /**
   * What that decoder puts out, for people: the coding name, for TrueHD and DTS-HD "lossless" (decoded whole) or the
   * core it plays, and the decoded layout ("Dolby TrueHD, lossless, 7.1"); null before any PCM.
   */
  readonly audioDecoding: string | null;
  /** The audio output's channels (2, 6 or 8), or null before the output is attached. */
  readonly audioOutputChannels: number | null;
  /** Audio frames the decoder rejected. */
  readonly audioDecodeErrors: number;
  /** Transport stream continuity counter breaks (lost packets). */
  readonly continuityErrors: number;
  /** Errors reported by the video decoder, recovered or not. */
  readonly decoderErrors: number;
  /** Decoding restarts on an open-GOP (non-IDR) keyframe in this session, and leading pictures skipped after them. */
  readonly openGopStarts: number;
  readonly leadingPicturesSkipped: number;
  /** Interactive menu state (PSR11, PSR10, draw operations in the last repaint of the IG plane), or null while no menu is open. */
  readonly menu: { readonly page: number; readonly selectedButton: number; readonly buttonsDrawn: number } | null;
  /** Corrupt IG segments dropped. */
  readonly igErrors: number;
  /** Menu sound effects asked for since the disc opened. */
  readonly soundsPlayed: number;
  /** The last PG display set shown: composition objects drawn and how many of them were forced; null before any (and after a reset). */
  readonly pg: { readonly objectsShown: number; readonly forced: number } | null;
  /** Corrupt PG segments dropped. */
  readonly pgErrors: number;
  /**
   * The text subtitle (TextST) stream PSR2 selects, or null with none: its sub-path clip, the dialogs and fonts loaded
   * from it, dialogs shown so far, errors (a failed read, a missing or unreadable font, corrupt segments, strings its
   * character code can't decode), the dialog style's user styles and the one chosen (null: the disc's own).
   */
  readonly textst: {
    readonly clip: string; readonly dialogs: number; readonly fonts: number; readonly shown: number; readonly errors: number;
    readonly userStyles: number; readonly userStyle: number | null;
  } | null;
  /**
   * The read of the PG stream on a sub-path PSR2 selects (an addition: libbluray shows none): reading in the background,
   * read whole, refused as larger than the memory profile's sub-path preload limit, or failed (the last two draw
   * nothing); null when PSR2 selects no such stream.
   */
  readonly pgSubPath: 'reading' | 'ready' | 'too-large' | 'failed' | null;
  /**
   * The DVD subpicture stream PSR2 selects (its substream id, 0x20 + n), the units of it decoded and whether one is
   * drawn now; null when none is.
   */
  readonly dvdSubpicture: { readonly substream: number; readonly decoded: number; readonly shown: boolean } | null;
  /** A text subtitle cue is on screen. */
  readonly textCue: boolean;
  /** Index (name order) of the subtitle set's file showing now, or null. */
  readonly textFile: number | null;
  /** The showing ASS file's last draw (events drawn, how many animate, its time), its draws so far and those over 8 ms; null otherwise. */
  readonly ass: { readonly events: number; readonly animated: number; readonly renderMs: number; readonly overBudget: number; readonly renders: number } | null;
  /** The shader set that shaded the last frame drawn: passes run and GPU time (null without a timer query); null when unshaded. */
  readonly shader: { readonly set: string; readonly passesRun: number; readonly gpuMs: number | null } | null;
  /**
   * BD-J start-up in ms since the disc's open command: the worker booted, Java selected its first playlist, the first
   * frame of that playlist was presented (the measure of how long a BD-J disc takes to reach its menu or feature). Each
   * is null until it happens; the whole is null when no BD-J title has run since the disc opened.
   */
  readonly bdj: BdjTelemetry | null;
  /**
   * While a BD-J title runs: its graphics plane's flushes and the taps on its menu that brought no reaction. `hash` is
   * the plane's hash (tools/bdj-trace's) once it has stayed unchanged for a telemetry interval, else null; only with
   * PlayerDeps.planeHashTelemetry (test-only, ?telemetry=1), as it costs a pass over the whole plane.
   */
  readonly bdjPlane: { readonly flushes: number; readonly tapsIgnored: number; readonly hash?: string | null } | null;
  /** While a BD-J title runs, what it holds in memory; only with PlayerDeps.memoryTelemetry (?telemetry=1). */
  readonly bdjMemory?: BdjMemoryTelemetry | null;
  /** How the playing playlist's video is drawn: on the engine's canvas, or by the page's video element; null with no playlist. */
  readonly videoPath: 'canvas' | 'element' | null;
  /**
   * On the element path, how many catch-ups the page has run since its media source opened: moments at 8% to 25% off
   * speed that remove what a start, resume or seek leaves (or, past 20 ms, a steady-state slip); absent on the canvas path.
   */
  readonly elementCatchUps?: number;
  /**
   * Why the page's video element failed on this disc (the browser's refusal or error, as the page reported it), after
   * which the disc plays on the canvas path; null while it hasn't failed since the disc opened.
   */
  readonly elementFailure: string | null;
  /** An HDR stream plays on the element path (between the videoHdr events that say so). */
  readonly videoHdr: boolean;
  /** Subtitles and menus over HDR video at graphics white; null until the page attached an HDR overlay canvas. */
  readonly hdrOverlay?: HdrOverlayTelemetry | null;
  /**
   * The playing playlist's latest question to the page about its video element and how it was answered, so a stream
   * that plays on the canvas shows why; null when the playlist asked nothing (or none plays).
   */
  readonly elementQuery: ElementQueryTelemetry | null;
  /** Deinterlacing of the playing playlist; null for progressive video (and when none plays). */
  readonly deinterlace: DeinterlaceTelemetry | null;
  /** 3D output: the mode chosen and whether the playing playlist is decoded in 3D; null when none plays. */
  readonly stereo: StereoTelemetry | null;
  /**
   * The decoder of the playing playlist's picture on the canvas path: WebCodecs (H.264, HEVC, AV1) or FFmpeg's in
   * video.wasm (MPEG-1, MPEG-2, VC-1), its mean decode time per unit in ms over the last 30 (null before any, and always
   * for WebCodecs, which doesn't say) and the pictures it skipped to keep up (B pictures; always 0 for WebCodecs); null
   * with no picture decoded here (no playlist, no picture, or the element path).
   */
  readonly videoDecoder: { readonly kind: 'webcodecs' | 'wasm'; readonly decodeMs: number | null; readonly skipped: number } | null;
  /**
   * Why the WASM video decoder (MPEG-1, MPEG-2, VC-1) failed on this disc, whose playlists then play without a picture;
   * null while it hasn't.
   */
  readonly videoDecoderFailure: string | null;
  /** The visualizer drawn from the sound of a playing album (a Super Audio CD); null when no such album plays. */
  readonly visualizer: VisualizerTelemetry | null;
}

/** What BD-J holds in memory, so the budgets of the constrained memory profile can be checked on a device; sizes in bytes. */
export interface BdjMemoryTelemetry {
  /** The JVM's own accounting, as the BD-J worker last reported it (every BDJ_MEMORY_STATS_MS); null before. */
  readonly jvm: JvmMemoryStats | null;
  /** FreeType's WASM memory and open faces in the BD-J worker; null until FreeType is loaded. */
  readonly freeType: { readonly wasmBytes: number; readonly faces: number } | null;
  /** The graphics plane's shared buffer. */
  readonly planeBytes: number;
  /** Decoded background stills, shown and being decoded. */
  readonly stillBytes: number;
  /** The compositor's copy of the plane (canvas and ImageData); 0 while it has none. */
  readonly compositorBytes: number;
}

/** BD-J start-up times in milliseconds since the disc's open command; each is null until it happens. */
export interface BdjStartup {
  /** The BD-J worker finished booting the JVM. */
  readonly bootMs: number | null;
  /** Java selected its first playlist. */
  readonly firstPlaylistMs: number | null;
  /** For a playlist without a picture: its first black frame with the planes (framesPresented stays 0). */
  readonly firstFrameMs: number | null;
}

/** BD-J's start-up times with its menu responsiveness. */
export interface BdjTelemetry extends BdjStartup {
  /**
   * Menu responsiveness since the disc opened (the target is 0.2 s on a computer, 0.5 s on a phone): from a key press or a click/tap reaching the engine to
   * the next presented frame containing a BD-J plane change published after it, in ms (last, largest, and how many
   * inputs were answered); null before any. Pointer moves are not counted.
   */
  readonly inputLatencyMs: { readonly last: number; readonly max: number; readonly count: number } | null;
  /** How many times the worker has said the disc's Java code broke a safety rule and was refused, since the disc opened. */
  readonly verifyRejected: number;
}

/** A set of mpv user shaders, in the order they run. */
export interface ShaderSetData { readonly name: string; readonly files: readonly { readonly name: string; readonly source: string }[] }

/**
 * Where the chosen video shader set stands: `off` (none chosen), `compiling` (frames go on with the previous set or
 * unshaded), `active`, `error` (the set can't run; `error` says why and frames go unshaded) or `unavailable` (WebGL2 or
 * float render targets are missing here).
 */
export type ShaderState = 'off' | 'compiling' | 'active' | 'error' | 'unavailable';

/** A file's name and bytes, transferred with the command. */
export interface FileData { readonly name: string; readonly bytes: ArrayBuffer }

/** One file of the subtitle set, in name order. */
export interface TextFileInfo {
  readonly name: string;
  readonly format: 'srt' | 'ass';
  /** Cues (SRT) or Dialogue events (ASS). */
  readonly cues: number;
  /** Playlist time where the file starts, or null when not placed. */
  readonly startUs: number | null;
  readonly offsetMs: number;
}

/** A subtitle track the user can pick: a disc's PG stream, or one of an encoded episode's ASS or PGS tracks. */
export interface PgTrack {
  /** PG stream number (PSR2), 1-based; for an encoded episode, the 1-based position among its subtitle tracks (ASS and PGS). */
  readonly index: number;
  /** ISO 639-2 code from the STN (an encode's: the track's Language), or ''. */
  readonly language: string;
  /** An encoded episode's track Name, or the name an HD DVD's playlist gives the track; other discs have none. */
  readonly name?: string;
  /**
   * False for a track the player cannot show: one of a coding it has no decoder for (an HD DVD's), or a text subtitle
   * (TextST) stream where the host gave it no FreeType to draw with. It is listed and never picked.
   */
  readonly playable?: false;
  /** That coding as the disc names it, when it does. */
  readonly codec?: string;
}

/** What the viewer picked: a subtitle track by its PgTrack index, the added text files, or no subtitles. */
export type SubtitleChoice = { readonly kind: 'pg'; readonly stream: number } | { readonly kind: 'text' } | { readonly kind: 'off' };

/** A coarse description of an audio track's channel count: one, two, more than two, or unknown (''). */
export type ChannelsLabel = 'mono' | 'stereo' | 'multichannel' | '';

/** An audio track the user can pick. */
export interface AudioTrack {
  /** 1-based position in the STN audio list; for an encoded episode, the 1-based position among its audio tracks. */
  readonly index: number;
  /** The coding's name as `codingName` gives it (`Opus` for an encode's tracks). */
  readonly codec: string;
  /** ISO 639-2 code from the STN (an encode's: the track's Language), or '' if absent. */
  readonly language: string;
  readonly channels: ChannelsLabel;
  /** Whether this player can decode the track (a coding it has a decoder for, on the main path); selectAudio ignores an unplayable one. */
  readonly playable: boolean;
  /** An encoded episode's track Name, when it has one; discs have none. */
  readonly name?: string;
}

/** Remote-control keys for disc menus (BD_VK_*); topMenu is a menu call. */
export type MenuKey = 'up' | 'down' | 'left' | 'right' | 'ok' | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'topMenu' | 'popup' | 'red' | 'green' | 'yellow' | 'blue';

/** What to hold in a NAS disc's read-ahead cache: a playlist from `fromSeconds` on, `targetBytes` of it. */
export interface BufferRequest {
  /** Playlist time to start from, in seconds. */
  readonly fromSeconds: number;
  /** How many bytes of the stream to hold. */
  readonly targetBytes: number;
  /** The playlist to buffer (an episode's); the disc's main title when absent or not on the disc. */
  readonly playlistId?: string;
}

/**
 * Where a disc opens instead of its First Play (resume where you left off): a playlist and a time in it. A BD-J disc
 * opens there directly too, with BD-J off (Menu boots it fresh).
 */
export interface StartPoint {
  /** The playlist's id: its MPLS file name without extension, such as `00001` (PlaylistSummary.id). */
  readonly playlistId: string;
  /** Where in the playlist to start, in microseconds. */
  readonly timeUs: number;
  /**
   * Resume an HDMV title with its registers; null plays the playlist directly. `program` (a place's
   * `PlaceState.program`) puts the title's program back exactly where it was parked; without one, or when it doesn't
   * fit the disc, the program's place is searched for in the title's movie objects.
   */
  readonly hdmv: {
    readonly title: number;
    readonly psrs: readonly number[];
    readonly gprs: Readonly<Record<number, number>>;
    readonly program?: ProgramPosition | null;
  } | null;
  /** PSRs 1–3 (audio, PG, angle) for direct playback; ignored when hdmv is set. */
  readonly playback: { readonly psr1: number; readonly psr2: number; readonly psr3: number } | null;
  /**
   * Resume a DVD title under its program: the disc's title number and the VM's registers as `PlaceState.gprs` holds them
   * for a DVD; absent or null plays the playlist directly.
   */
  readonly dvd?: { readonly title: number; readonly registers: Readonly<Record<number, number>> } | null;
}

/**
 * Where an HDMV program was parked while its playlist played: what a saved place needs, beside the registers, to put the
 * program back exactly (`PlaceState.program`, handed back in `StartPoint.hdmv`). Objects are indexes into the disc's
 * movie objects, a pc a command's index in its object.
 */
export interface ProgramPosition {
  /** The object and command (a PLAY_PL, PLAY_PL_PI or PLAY_PL_PM) that started the playlist; its end continues after it. */
  readonly playing: { readonly object: number; readonly pc: number };
  /** The object and command a RESUME goes back to (a menu call's or CALL_OBJECT's caller), or null. */
  readonly suspended: { readonly object: number; readonly pc: number } | null;
  /** The state of the program's random numbers (RND), a 64-bit number in decimal. */
  readonly rand: string;
  /** The navigation timer: its movie object and the seconds left (0 to 300) when the place was read, or null when unset. */
  readonly nvTimer: { readonly object: number; readonly remainingS: number } | null;
  /**
   * True when the playlist was opened directly and the program was parked behind it: its end is the player's
   * (`ended`), not the program's. Left out otherwise.
   */
  readonly launched?: boolean;
}

/**
 * The registers a saved place needs: the program's (HDMV or BD-J), or the private PG registers with no program. Sent in
 * `placeState`; its `psrs` and `gprs` are what `StartPoint.hdmv` hands back to resume a title.
 */
export interface PlaceState {
  /**
   * Whose registers these are: the HDMV navigator's, the BD-J title's, or the private PG ones of a disc with no program
   * (`dvd` for a DVD's, `none` for any other).
   */
  readonly mode: 'hdmv' | 'bdj' | 'dvd' | 'none';
  /** PSR4 under an HDMV title, the DVD title number under a DVD's program, else null. */
  readonly title: number | null;
  /** All 128 PSRs (empty with no disc open). */
  readonly psrs: number[];
  /**
   * The non-zero GPRs, only under an HDMV title; under a DVD's program the VM's registers (GPRM n at n, counter mode at
   * 16 + n, SPRM n at 32 + n, zeros left out), which `StartPoint.dvd` hands back.
   */
  readonly gprs: Record<number, number> | null;
  /**
   * Under an HDMV title whose program runs: where it is parked while the playlist plays, or null when it is not parked
   * on one. Left out of every other place (no program runs, or it is not an HDMV one).
   */
  readonly program?: ProgramPosition | null;
}

/**
 * An encoded episode on the NAS (a Matroska file of AV1 video): read like a NAS disc, through the same transport, token
 * refresh and fetch port, from its API base. Structured-cloneable (a fetch port is transferred).
 */
export interface EncodeSpec {
  /** The encode's API base, ending with '/': `https://…/bluray/api/encodes/<id>/`, or `rtc://<nasId>/api/encodes/<id>/`. */
  readonly base: string;
  /** The session token, sent as the `t` query parameter of every files request; replaced by a `remoteToken` command. */
  readonly token: string;
  /** The encode's manifest: one file, `EPISODE.MKV`, with its size. */
  readonly manifest: DiscManifest;
  /** Extra query parameters for every files request (without the '?'). */
  readonly query?: string;
  /** As RemoteDiscSpec's: the WebRTC route's port, in the message's transfer list. */
  readonly fetchPort?: MessagePort;
  /** The encode's id on the NAS. */
  readonly encodeId: string;
}

/**
 * The path of an encode's Matroska file in its manifest.
 * @internal
 */
export const ENCODE_FILE = 'EPISODE.MKV';

/**
 * The playlist id an encode's chapters and time are reported under (it has no playlists).
 * @internal
 */
export const ENCODE_PLAYLIST_ID = 'mkv';

/**
 * Everything the page can ask of the engine. Commands are handled in arrival order, one at a time; `remoteToken`,
 * `readPlace`, `cancelBuffer`, `flushSaves`, `visibility` and the video element's reports (`videoElementAnswer`,
 * `videoBuffered`, `videoStalled`, `videoResumed`, `videoFrameShown`, `videoElementFailed`, `videoSync`) are handled at
 * once and never wait behind a slow open.
 * A command that cannot apply (no disc, no playlist, a refused user operation) is ignored.
 */
export type EngineCommand =
  /**
   * Opens a disc (picked files, or a NAS or dev-server disc read by range requests) and answers with `titles`, then runs
   * its First Play or BD-J, or opens at `start`. A disc already open is closed first.
   *
   * `bufferFirst` (a NAS disc, buffer first): the disc's playlists are read, then the playlist is fetched into the
   * read-ahead cache until it holds `targetBytes`, and only then is the disc opened ('titles', First Play). The fill
   * then goes on ahead of the play position to the playlist's end while the disc is open (a seek moves it), freeing
   * what playback has passed. cancelBuffer opens the disc at once (the fill goes on); a close or another open drops it
   * unopened, even while it is still queued. Every other command sent after it waits for it, as the queue does.
   * `start`: the disc opens at that place instead of running First Play (or BD-J); startFailed says when it can't.
   */
  | { readonly type: 'open'; readonly disc: DiscSpec; readonly bufferFirst?: BufferRequest; readonly start?: StartPoint }
  /**
   * Opens an encoded episode in place of the open disc and plays it from `startUs` (from the start without it; a time at
   * or past its end plays from the start, with startFailed 'past-end'). Its chapters are reported under the playlist id
   * 'mkv'. A close or another open replaces it.
   */
  | { readonly type: 'openEncode'; readonly encode: EncodeSpec; readonly startUs?: number }
  /** Answered at once (not queued) with placeState. */
  | { readonly type: 'readPlace' }
  /**
   * Fetch the open NAS disc's playlist (`playlistId`, else its main title) from `fromSeconds` on into its read-ahead
   * cache until it holds `targetBytes` of it, reporting bufferProgress, then stop; it doesn't follow playback (a
   * bufferFirst open's fill does). It replaces any fill running.
   */
  | ({ readonly type: 'bufferAhead' } & BufferRequest)
  /**
   * Handled at once, not queued: a bufferFirst open waiting for its fill opens now (its fill goes on); otherwise the
   * fill stops (what the cache holds stays).
   */
  | { readonly type: 'cancelBuffer' }
  /**
   * Another version (a quality level, or the original) of the open NAS disc: same disc id, another manifest and files
   * query. The engine reads it from then on (source, read-ahead cache, disc model) and starts the playing playlist again
   * on it at the current time, paused if it was; the HDMV program and a BD-J title go on untouched (BD-J keeps reading
   * the original). Never with a fetchPort: over WebRTC the open disc's port goes on serving. Answered by levelChanged.
   * `audio`: the audio stream (the original's numbering) the viewer heard at a level, sent with a switch to the
   * original: the restart plays it when it is playable there, and a disc program's PSR1 is set to it.
   */
  | { readonly type: 'setLevel'; readonly disc: RemoteDiscSpec; readonly audio?: number }
  /** Which path draws H.264 and HEVC video: the page's video element, the canvas, or the engine's choice. */
  | { readonly type: 'setVideoPath'; readonly path: VideoPath }
  /**
   * The page wants the playing playlist on the element path (for Picture in Picture or a video's own fullscreen): a
   * playlist on the canvas that the element path can carry opens again at the same time on the element, and the disc's
   * later playlists take the element path too, until the page sends `on: false` (the presentation ended) or another disc
   * opens. Answered by elementPreference; `on: false` is not answered, and a playlist on the element path only for the
   * preference opens again at the same time on the canvas.
   */
  | { readonly type: 'preferElement'; readonly on?: boolean }
  /**
   * While `on`, the engine sends the text subtitles that show (the added files, or an encode's ASS track) as plain text
   * in textCue events, for the video element's own text track: the page asks while the system shows the element alone
   * (Picture in Picture, a video's own fullscreen), where the canvas's subtitles can't be seen.
   */
  | { readonly type: 'setTextCues'; readonly on: boolean }
  /** Turns deinterlacing of interlaced video on (`auto`) or off; applies at once, reopening an interlaced playlist at the same time. */
  | { readonly type: 'setDeinterlace'; readonly mode: DeinterlaceMode }
  /**
   * The device's 3D output. `decodable` says the page found the device decodes a 3D pair in time (its speed probe);
   * without it a 3D playlist plays in 2D whatever the mode. A change between 3D modes applies at once; turning 3D on
   * or off reopens a playing 3D playlist at the same time, and the open disc's capability registers follow.
   */
  | { readonly type: 'setStereoOutput'; readonly mode: StereoMode; readonly decodable: boolean }
  /**
   * Test-only (E2E, `?telemetry=1`; ignored otherwise): the first video picture drawn at or after playlist time `atUs`
   * (microseconds) is read back at its own size, before any scaling or overlay, and answered by videoCapture. A later
   * captureVideo replaces one still waiting.
   */
  | { readonly type: 'captureVideo'; readonly atUs: number }
  /**
   * Measures how fast this device decodes MPEG-2 and VC-1 video (the bench clips shipped with the engine, decoded through
   * the WASM decoder with no clock), answered by videoDecoderSpeed. Run only when asked, and answered at once, whatever
   * the queue holds; ask while no playlist plays, since the measurement shares the device with it
   * (answered null, and not measured, while the page is hidden or a disc loads or plays).
   */
  | { readonly type: 'probeVideoDecoder' }
  /**
   * Measures how fast this device decodes a 3D Blu-ray's video (the H.264 clip shipped with the engine, through the 3D
   * decoder with no clock), answered by stereoDecoderSpeed. As probeVideoDecoder: run only when asked, answered at once,
   * and answered null without measuring while the page is hidden or a disc loads or plays.
   */
  | { readonly type: 'probeStereoDecoder' }
  /**
   * The player settings (PSR16-20) every disc's registers start with from the next open: the person's disc
   * preferences, resolved by the page. A setting left out keeps libbluray's default.
   */
  | { readonly type: 'setDiscPreferences'; readonly settings: PlayerSettings }
  /** The clock block (packages/engine/src/element/clock-block.ts) the engine publishes its clock through, for the page's video element. */
  | { readonly type: 'attachVideoElement'; readonly clock: SharedArrayBuffer }
  /**
   * The page's answer to videoElementQuery, echoing the query's fields: whether the video element can play that stream,
   * and `check`, what the browser said when the page asked it (absent when the page's check failed). Handled at once,
   * not queued.
   */
  | ({ readonly type: 'videoElementAnswer'; readonly playable: boolean; readonly check?: ElementCheck } & ElementQuery)
  /**
   * The video element's buffered range now ends at `endUs`, in playlist time in microseconds (the page subtracts
   * ELEMENT_TIME_OFFSET_US from media time); when no buffered range holds the playhead (the browser evicted it), `endUs`
   * is the playhead itself. `segments` counts the segments appended since the last reset, so the engine can tell video
   * still on its way from video the element dropped. `generation` echoes the last videoReset's, so the engine ignores a
   * report from before its latest reset. Handled at once.
   */
  | { readonly type: 'videoBuffered'; readonly endUs: number; readonly segments: number; readonly generation: number }
  /** The video element stalled for lack of data; `generation` echoes the last videoReset's (older ones are ignored). Handled at once. */
  | { readonly type: 'videoStalled'; readonly generation: number }
  /** The video element resumed after a stall. Handled at once. */
  | { readonly type: 'videoResumed' }
  /**
   * The video element shows its first frame placed since the reset of `generation` (posted once per reset, paused or
   * playing): from the session's first one on, the BD-J background still is no longer drawn over it. Handled at once.
   */
  | { readonly type: 'videoFrameShown'; readonly generation: number }
  /**
   * The video element or its media source failed (`message` says how; `generation` echoes the last videoReset's, and
   * older ones are ignored): the engine reopens the playlist at the same time on the canvas path and keeps the canvas
   * path for the rest of the disc. Handled at once.
   */
  | { readonly type: 'videoElementFailed'; readonly message: string; readonly generation: number }
  /**
   * Sync measurements from the page: clock minus frame time offsets (microseconds) of frames presented since the last
   * report, with the element's presented and dropped frame counts and its catch-ups, all three totals since its media
   * source opened. Handled at once.
   */
  | { readonly type: 'videoSync'; readonly offsetsUs: readonly number[]; readonly presented: number; readonly dropped: number; readonly catchUps: number }
  /** A fresh session token for the open NAS disc (a scheduled refresh, or the answer to remoteTokenNeeded). Handled at once, not queued. */
  | { readonly type: 'remoteToken'; readonly token: string }
  /** The page's transferred canvas, which the engine draws video, subtitles and menus on. */
  | { readonly type: 'attachCanvas'; readonly canvas: OffscreenCanvas }
  /**
   * The page's HDR overlay canvas, transferred, stacked over the video canvas: over an HDR stream on the element path,
   * while `displayHdr` (the page's `(dynamic-range: high)`), the engine presents subtitles and menus on it through WebGPU
   * in extended range, their white lifted by `gain` (in linear light; 2.03 by default, kept within 1 to 10). Handled at once.
   */
  | { readonly type: 'attachHdrCanvas'; readonly canvas: OffscreenCanvas; readonly displayHdr: boolean; readonly gain?: number }
  /** Whether the page's display reports HDR now (`(dynamic-range: high)` changed). Handled at once. */
  | { readonly type: 'setDisplayHdr'; readonly displayHdr: boolean }
  /** The audio output's shared ring (packages/engine/src/audio/ring.ts) the engine writes PCM into and the AudioWorklet plays from; the clock follows it. */
  | { readonly type: 'attachAudio'; readonly ring: SharedArrayBuffer }
  /** The canvas size in device pixels. */
  | { readonly type: 'resize'; readonly width: number; readonly height: number }
  /** The user's pick from the playlist list: leaves any menu program (HDMV or BD-J) and plays that playlist from its start. `playlistId` is a PlaylistSummary id; one not on the disc fails with a `missing-file` error. */
  | { readonly type: 'playPlaylist'; readonly playlistId: string }
  /**
   * Plays; from `ended` it restarts the playlist. During a still it releases the still. Under a BD-J title that asked
   * for the Play key it goes to the disc's program as that key, unless the player itself had paused.
   */
  | { readonly type: 'play' }
  /**
   * Pauses. Refused (with the `uo-masked` notice) where the disc masks pause. Under a BD-J title that asked for the
   * Pause key it goes to the disc's program as that key, and the player pauses only when the program does not take it;
   * `system` marks a pause that is no key press (the page lost its audio output), which the player always carries out
   * itself where the mask allows.
   */
  | { readonly type: 'pause'; readonly system?: boolean }
  /** Moves to a time in the playing playlist, in microseconds, and keeps playing or staying paused. Refused where the disc masks time search. */
  | { readonly type: 'seek'; readonly timeUs: number }
  /** Plays angle `angle` (1-based) of the multi-angle play item on screen; ignored for an angle it lacks, with no such item on screen, or where the disc masks the change. */
  | { readonly type: 'selectAngle'; readonly angle: number }
  /** Shows or hides the picture-in-picture window (the disc's secondary video); ignored while the playlist has no window open, or where the disc masks the change. */
  | { readonly type: 'setSecondaryVideo'; readonly on: boolean }
  /** Mixes the disc's secondary audio (such as a picture-in-picture commentary) into the sound, or stops; ignored while the playlist has none, or where the disc masks the change. */
  | { readonly type: 'setSecondaryAudio'; readonly on: boolean }
  /** Night mode on or off: louder speech and quieter effects for low volume, on all audio from the next sound written. A device setting; no disc forbids it. */
  | { readonly type: 'setNightMode'; readonly on: boolean }
  /** What fills the screen while an album with no picture plays, applied at once; `beam` until the page sends this. A device setting. */
  | { readonly type: 'setVisualizer'; readonly mode: VisualizerMode }
  /** An AudioTrack's index: a disc's STN stream, or an encoded episode's audio track; playback goes on at the same time. */
  | { readonly type: 'selectAudio'; readonly index: number }
  /**
   * One subtitle choice at a time. For an encoded episode `{ kind: 'pg', stream }` picks its subtitle track `stream` (the
   * index of the PgTrack the subtitles event lists, ASS or PGS alike), and `text` the added files.
   */
  | { readonly type: 'selectSubtitle'; readonly choice: SubtitleChoice }
  /**
   * A text subtitle (TextST) user style by its index in the `subtitles` event's `textStStyleLabels`, or null for the
   * disc's own; used from the next dialog drawn and kept while the disc is open.
   */
  | { readonly type: 'selectTextStStyle'; readonly index: number | null }
  /**
   * A subtitle set (SRT and/or ASS files, placed at episode starts) with fonts for its ASS files; replaces the old set.
   * `encoding` (a TextDecoder label) decodes files whose bytes are neither BOM-marked nor UTF-8; when such a file is
   * sent without one, the engine answers `subtitleEncodingNeeded` and loads nothing.
   */
  | { readonly type: 'addTextSubtitles'; readonly files: readonly FileData[]; readonly encoding?: string; readonly fonts?: readonly FileData[] }
  /** More fonts for the set's ASS files. */
  | { readonly type: 'addSubtitleFonts'; readonly fonts: readonly FileData[] }
  /** Drops the subtitle set and its fonts. */
  | { readonly type: 'removeTextSubtitle' }
  /** Places a file of the set (index in name order) at a playlist time, or unplaces it. */
  | { readonly type: 'setSubtitleStart'; readonly file: number; readonly startUs: number | null }
  /** A file's timing shift, clamped to ±10 minutes. */
  | { readonly type: 'setSubtitleOffset'; readonly file: number; readonly ms: number }
  /** Text subtitle size factor, clamped to 0.5–2. */
  | { readonly type: 'setSubtitleScale'; readonly scale: number }
  /** Skips to the next chapter that starts more than half a second ahead; does nothing after the last. Under an HDMV program it is refused where the disc masks it; otherwise never. */
  | { readonly type: 'nextChapter' }
  /**
   * Fast forward or fast reverse: pictures of the playlist are shown in turn at twice the speed, with no sound, until
   * Play, Pause, a seek or the playlist's end or start. Sent again in the same direction it doubles the speed, up to
   * 32 times; in the other direction it starts over at twice the speed that way. Refused where the disc masks
   * forward or backward play, during a still, while nothing plays and for a playlist with no picture (`audioOnly`).
   */
  | { readonly type: 'scan'; readonly direction: 'forward' | 'backward' }
  /** While paused, shows the next picture, or with `back` the one before. Refused where the disc masks forward (or backward) play, during a still and for a playlist with no picture (`audioOnly`). */
  | { readonly type: 'frameStep'; readonly back?: boolean }
  /**
   * Slow motion: plays at half speed with no sound; sent again it halves the speed, down to a sixteenth. Play returns
   * to normal speed and Pause pauses. Refused where the disc masks forward play, during a still and for a playlist with no picture (`audioOnly`). Where the video
   * plays in the page's video element, the element plays at the rate (the clock block carries it).
   */
  | { readonly type: 'slow' }
  /** Goes to the latest chapter that started more than 3 seconds ago, or to the start of the playlist when there is none. Under an HDMV program it is refused where the disc masks it; otherwise never. */
  | { readonly type: 'prevChapter' }
  /** Starts a title of the disc's index (an `indexTitles` number); 0 = top menu. Refused where the disc masks title search or menu call. */
  | { readonly type: 'playTitle'; readonly title: number }
  /** The remote's Menu key: calls the top menu (same as `playTitle` 0). */
  | { readonly type: 'menuCall' }
  /** `repeat`: a held key's auto-repeat (KeyboardEvent.repeat), which a BD-J title's full input queue may merge. */
  | { readonly type: 'menuKey'; readonly key: MenuKey; readonly repeat?: boolean; readonly phase?: 'press' | 'release' }
  /** In the 1920×1080 menu space. Under a BD-J title a move is BDJ_EVENT_MOUSE, a click also the activate key. */
  | { readonly type: 'pointer'; readonly kind: 'move' | 'click'; readonly x: number; readonly y: number }
  /** Forgets the open disc or episode ("Open another disc"): stops playback, the menu program and BD-J, drops the subtitle set, ends the NAS reads (fill and cache), and returns to `idle`. */
  | { readonly type: 'close' }
  /** Shade the video with this set (compiled in the background), or draw it unshaded (null). Kept across discs. */
  | { readonly type: 'setVideoShaders'; readonly set: ShaderSetData | null }
  /** The device's memory profile (chosen by the page from its capabilities), which sets the engine's cache and queue limits from then on. */
  | { readonly type: 'setMemoryProfile'; readonly profile: MemoryProfileName }
  /**
   * The page is going away (pagehide, or hidden): a BD-J title saves what its disc wrote under /persistent/ and /buda/
   * now rather than at the end of its 2 s debounce. Handled at once, not queued.
   */
  | { readonly type: 'flushSaves' }
  /**
   * The page was hidden or shown again (document.hidden; sent at start and on every visibilitychange). A BD-J title's
   * start-up timeout counts only the time the page is visible, since a hidden page's timers are throttled and the wait
   * would otherwise run out while nobody can see the disc start. Handled at once, not queued.
   */
  | { readonly type: 'visibility'; readonly hidden: boolean };

/**
 * Everything the engine tells the page. Events go out in the order the engine produced them. The page folds them into
 * its snapshot with `reduceEvent` (controller/player-controller.ts); an event the page does not need is ignored.
 */
export type EngineEvent =
  /**
   * The disc is open: its playlists (with which can play), the problems found while reading it (`warnings`, text for the
   * user) and whether it uses BD-J. `bdjSupported`: this engine runs BD-J titles; when the disc uses BD-J and it does
   * not, `bdjMissing` names what is lacking (the BD-J provider or a browser feature) and a `bdj` notice follows.
   * `albumTitle`: a Super Audio CD's album title as its image gives it (null when it gives none); absent for every other
   * disc.
   */
  | { readonly type: 'titles'; readonly playlists: readonly PlaylistSummary[]; readonly usesBdj: boolean; readonly bdjSupported: boolean; readonly bdjMissing?: readonly string[]; readonly warnings: readonly string[]; readonly albumTitle?: string | null }
  /** A BD-J title started (the disc's Java code drives playback and draws its menus) or BD-J stopped. */
  | { readonly type: 'bdjActive'; readonly active: boolean }
  /** A play item's still began to hold the picture, or stopped holding it. While it holds, Play releases it (Still Off). */
  | { readonly type: 'still'; readonly held: boolean }
  /**
   * The disc's program began to wait on something of its own, or stopped waiting: a still it holds (timed, or until the
   * viewer acts) or a navigation timer it set, at whose end it goes on by itself. While it waits, nothing playing and no
   * menu up do not mean the program is over. Sent on changes only: one that begins the wait comes before the `state` it
   * goes with, one that ends it after the `state` of what the program did next. A disc with no program of its own (an
   * HD DVD, a Video CD) and one whose program is Java never wait in this sense, but for a BD-J title's play item still.
   */
  | { readonly type: 'programWait'; readonly waiting: boolean }
  /** Fast forward or reverse (`rate`: ±2 to ±32) or slow motion (`rate`: 1/2 to 1/16) started or changed speed, or stopped (`rate` 0). */
  | { readonly type: 'scan'; readonly rate: number }
  /**
   * The BD-J graphics plane turned visible (any pixel with non-zero alpha) or empty; on changes only, and false when
   * BD-J stops. While it is visible, taps and clicks on the video go to the disc.
   */
  | { readonly type: 'bdjMenu'; readonly visible: boolean }
  /** A tap on a BD-J menu brought no reaction within the window: the UI opens the on-screen remote. */
  | { readonly type: 'bdjTapIgnored' }
  /** For discs with movie objects, sent right after 'titles': the index's HDMV and BD-J titles and whether a top menu exists. */
  | { readonly type: 'indexTitles'; readonly titles: ReadonlyArray<{ readonly number: number; readonly kind: 'hdmv' | 'bdj' }>; readonly hasTopMenu: boolean }
  /**
   * The user operations the disc forbids right now, sent when the set changes (empty when none, and on entering and
   * leaving BD-J). Under a BD-J title only menu call and title search are listed. The page greys the matching controls.
   */
  | { readonly type: 'uoMask'; readonly masked: readonly UoOp[] }
  /** An HDMV interactive menu is on screen (`active`) and whether a pop-up menu can be called (`popupAvailable`); on changes only. */
  | { readonly type: 'menuActive'; readonly active: boolean; readonly popupAvailable: boolean }
  /** Once after 'titles', for a disc with BDMV/AUXDATA/sound.bdmv: the menu sound clips (48 kHz, interleaved 16-bit). */
  | { readonly type: 'soundEffects'; readonly clips: ReadonlyArray<{ readonly channels: 1 | 2; readonly samples: Int16Array }> }
  /** A menu button asked for a sound clip (an index into soundEffects). */
  | { readonly type: 'soundEffect'; readonly id: number }
  /**
   * A BD-J title's own sound clip (48 kHz, interleaved 16-bit; `key` names it): `play` once, `loop` until stopped
   * (both with the `clip`, replacing what the key was playing), or `stop`. Every key is stopped when the title ends.
   */
  | { readonly type: 'soundClip'; readonly key: number; readonly action: 'play' | 'loop' | 'stop'; readonly clip: { readonly channels: 1 | 2; readonly samples: Int16Array } | null }
  /** After a pointer move: the menu button under the pointer, for the cursor. */
  | { readonly type: 'pointerTarget'; readonly button: number | null }
  /** A pointer click on an HDMV menu hit no button of the shown page (the graphics controller's hit test): the disc took no action. */
  | { readonly type: 'menuTapMissed' }
  /**
   * A playlist (or an encode, under the id 'mkv') started: its length in microseconds and its chapters. `episodeStarts`
   * are a disc playlist's episode starts in microseconds (the starts of its play items of five minutes or more, every
   * item's when none is that long), which say where each episode's subtitles go. `audioOnly`: true for a playlist that has sound and no picture at all (a
   * Super Audio CD's album, whose chapters are its tracks), absent otherwise. Fast forward, fast reverse, slow motion
   * and frame step are refused for such a playlist, so the page hides them.
   */
  | { readonly type: 'chapters'; readonly playlistId: string; readonly durationUs: number; readonly chapters: readonly Chapter[]; readonly episodeStarts?: readonly number[]; readonly audioOnly?: true }
  /** The playing playlist's audio tracks, and the `AudioTrack.index` playing now (null when none plays); sent when a playlist starts and when the choice changes. */
  | { readonly type: 'tracks'; readonly audio: readonly AudioTrack[]; readonly selectedAudio: number | null }
  /**
   * The angles of the play item on screen (`count`, 1 for an item with one) and the angle selected, 1-based; sent when a
   * playlist starts, when the play item on screen has another count, and when the selection changes.
   */
  | { readonly type: 'angles'; readonly count: number; readonly selected: number }
  /**
   * Picture-in-picture: whether the playlist has a window (secondary video) open at the picture on screen (`available`)
   * and whether it shows (`shown`); sent when either changes. A playlist without secondary video sends none.
   */
  | { readonly type: 'secondaryVideo'; readonly available: boolean; readonly shown: boolean }
  /**
   * Secondary audio: whether the playlist has a secondary audio stream the player can mix in (`available`) and whether
   * it is mixed in (`on`); sent when either changes. A playlist without secondary audio sends none.
   */
  | { readonly type: 'secondaryAudio'; readonly available: boolean; readonly on: boolean }
  /** Files of a load are not UTF-8 and no encoding was given: ask the user, then send addTextSubtitles again with one. */
  | { readonly type: 'subtitleEncodingNeeded'; readonly names: readonly string[] }
  /**
   * The subtitle picture: sent on disc open and close, playlist start, a play item whose PG tracks differ, every PSR2
   * change and every subtitle command. `pg` lists the tracks to pick (a disc's PG streams, or an encode's ASS and PGS
   * tracks); `text` describes the added subtitle files (null with none): the files in name order, the font families
   * their ASS needs and nothing supplied (`missingFonts`), and the playlist times where episodes start
   * (`episodeStarts`, microseconds, which the page offers as places to put a file); `selected` is what shows now (`pg`
   * is a PgTrack index); `scale` is the text size factor (0.5 to 2). While a text subtitle (TextST) stream with user
   * styles is selected, `textStStyleLabels` names each ("Larger text", "Higher", combined with ", ", or "Style n") and
   * `textStStyle` is the one chosen (null: the disc's own); both are absent otherwise.
   */
  | {
    readonly type: 'subtitles';
    readonly pg: readonly PgTrack[];
    readonly text: { readonly files: readonly TextFileInfo[]; readonly missingFonts: readonly string[]; readonly episodeStarts: readonly number[] } | null;
    readonly selected: 'off' | 'text' | { readonly pg: number };
    readonly scale: number;
    readonly textStStyleLabels?: readonly string[];
    readonly textStStyle?: number | null;
  }
  /** The playback state; sent on changes only. */
  | { readonly type: 'state'; readonly state: PlaybackState }
  /** The playlist time in microseconds: every 250 ms of playlist time while playing, and at once on a pause, seek or start. */
  | { readonly type: 'time'; readonly timeUs: number }
  /** Something the viewer should be told (`message` is for display; `code` says what it is). Whether it persists is the page's call; `noticeCleared` says when its cause is gone. */
  | { readonly type: 'notice'; readonly code: NoticeCode; readonly message: string }
  /**
   * The condition behind a notice of that code is over: 'nas-waiting' once the read landed, 'no-picture' once a
   * playlist with a picture starts.
   */
  | { readonly type: 'noticeCleared'; readonly code: NoticeCode }
  /**
   * The read-ahead cache's fill: bytes held from the start position on, out of `targetBytes` (the request's, or all
   * there is when that is less), and the connection's rate over the fill so far (Mbps). It is over when bytes reach
   * targetBytes (a bufferFirst disc's fill goes on), and with `stopped` when it ended early: a read or a cache write
   * failed, or this device has no cache ('no-cache'). A bufferFirst open then opens the disc without the lead.
   */
  | { readonly type: 'bufferProgress'; readonly bytes: number; readonly targetBytes: number; readonly mbps: number; readonly stopped?: 'failed' | 'no-cache' }
  /** Once, at the engine's start: whether this device can keep a read-ahead cache (OPFS with sync access handles). */
  | { readonly type: 'readAheadCache'; readonly available: boolean }
  /**
   * The answer to setLevel. A failure after the switch began leaves the disc closed, with the usual error event; one
   * before it (another disc is open) changes nothing.
   */
  | { readonly type: 'levelChanged'; readonly ok: true }
  /** The switch was refused or failed; `message` is for display. */
  | { readonly type: 'levelChanged'; readonly ok: false; readonly message: string }
  /** The NAS answered 401: send remoteToken with a fresh token within 10 s, or the disc fails as unpaired. */
  | { readonly type: 'remoteTokenNeeded' }
  /**
   * The engine closed a NAS disc's fetch port (the disc was replaced, closed or failed to open), one event per port, in
   * the order the discs were opened: what serves that port on the main thread can stop now without failing its reads.
   */
  | { readonly type: 'fetchPortClosed' }
  /**
   * The playing audio's decoding changed: `description` as the telemetry's `audioDecoding`, `part` whether TrueHD or
   * DTS-HD is decoded whole (`full`) or through its core (`core`), `plain` for any other stream; both null when no audio
   * plays.
   */
  | { readonly type: 'audioDecoding'; readonly description: string | null; readonly part: 'full' | 'core' | 'plain' | null }
  /**
   * A stream the browser can't decode. With `noPicture` (kind 'video', NO_PICTURE_MESSAGE): the playlist plays without a
   * picture; sent once per disc, it is the disc-level notice 'no-picture'. Otherwise it is the playlist's notice
   * 'unsupported-<kind>'. With `reason` 'av1' (kind 'video', codec 'AV1'): an encoded episode's AV1 video can't be decoded
   * here, so nothing plays.
   */
  | { readonly type: 'unsupported'; readonly kind: 'video' | 'audio'; readonly codec: string; readonly message: string; readonly noPicture?: true; readonly reason?: 'av1' }
  /**
   * Opening or playing failed: `code` says what kind, `message` is for display and `paths` lists the disc files that
   * were missing or unreadable (empty when none apply). The open failed or playback has stopped (state `error` or `idle`).
   */
  | { readonly type: 'error'; readonly code: ErrorCode; readonly message: string; readonly paths: readonly string[] }
  /** Counters and measurements, every 500 ms. */
  | { readonly type: 'telemetry'; readonly telemetry: Telemetry }
  /** The current playlist was torn down (a new pick, a failed pick, or close). */
  | { readonly type: 'playlistCleared' }
  /** On every shader set change and compile result; `error` explains 'error' and 'unavailable'. */
  | { readonly type: 'shaderStatus'; readonly state: ShaderState; readonly set: string | null; readonly error: string | null }
  /** Asks the page whether its video element can play a stream (its codec, HDR facts, and size and frame rate when known); answered by the videoElementAnswer command. */
  | ({ readonly type: 'videoElementQuery' } & ElementQuery)
  /** The initialization segment of the element's fragmented MP4 (`codec` is its codec string, `width` and `height` the size the picture shows at: the coded size with the stream's sample aspect ratio applied). */
  | { readonly type: 'videoInit'; readonly bytes: Uint8Array; readonly codec: string; readonly width: number; readonly height: number }
  /** A media segment covering playlist time `startUs` to `endUs`, in microseconds (the video element plays at media time = playlist time + ELEMENT_TIME_OFFSET_US; the page converts). */
  | { readonly type: 'videoSegment'; readonly bytes: Uint8Array; readonly startUs: number; readonly endUs: number }
  /**
   * Drop what the element holds and restart at playlist time `startUs` (microseconds; the element's media time is that
   * plus ELEMENT_TIME_OFFSET_US), paused or playing. Every element session begins with a videoReset, before its first videoInit.
   * `generation` grows with every reset; the page echoes it in videoBuffered and videoStalled. `durationUs` is the
   * playlist's length, which the page gives its media source, so a system player's scrubber (Picture in Picture, a
   * video's own fullscreen) spans the playlist rather than what has been appended.
   */
  | { readonly type: 'videoReset'; readonly startUs: number; readonly paused: boolean; readonly generation: number; readonly durationUs?: number }
  /** The element's video has ended: no more segments follow. */
  | { readonly type: 'videoEnded' }
  /** The element path stopped (the playlist ended or was replaced, or it fell back to the canvas): the page releases the element. */
  | { readonly type: 'videoElementStop' }
  /** An HDR stream started playing on the element path (`hdr` true), or that stopped: the session ended or fell back to the canvas (`hdr` false). */
  | { readonly type: 'videoHdr'; readonly hdr: boolean }
  /**
   * The answer to preferElement: `element` (the playlist already plays on the element path), `reopening` (it opens again
   * at the same time on the element path; the page's element shows it once the page has appended its first segment), or
   * `unavailable` with the reason.
   */
  | ({ readonly type: 'elementPreference' } & ElementPreference)
  /** The text subtitles showing now as plain text (cues separated by a line break), or null for none; sent on a change while setTextCues is on. */
  | { readonly type: 'textCue'; readonly text: string | null }
  /**
   * Where the HDR overlay canvas goes over the video canvas, as fractions of its width and height: the overlay rectangle
   * the engine presents there (the menu rectangle and the picture's), which moves when the canvas or the picture changes
   * size. The page places that canvas accordingly. `picture` is the picture's rectangle the same way, on whole canvas
   * pixels, which the page gives the video element while the overlay is up (null: the element fits itself). `up` is whether
   * the engine presents an overlay there; the page hides the canvas while it doesn't.
   */
  | {
      readonly type: 'hdrOverlayPlace';
      readonly up: boolean;
      readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
      readonly picture: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
    }
  /** The answer to readPlace. */
  | ({ readonly type: 'placeState' } & PlaceState)
  /**
   * The answer to captureVideo (test-only): the picture shown at `timestampUs` (playlist time), `width` x `height` RGBA,
   * `deinterlaced` when the deinterlacer drew it (else a decoded frame as it is).
   */
  | { readonly type: 'videoCapture'; readonly timestampUs: number; readonly width: number; readonly height: number; readonly rgba: Uint8ClampedArray; readonly deinterlaced: boolean }
  /**
   * An open's start point could not be used: its playlist is not on the disc (nothing plays, the state is idle), or its
   * time is at or past the playlist's end (it plays from the beginning).
   */
  | { readonly type: 'startFailed'; readonly reason: 'no-playlist' | 'past-end' }
  /**
   * The video decoder of MPEG-1, MPEG-2 and VC-1 (video.wasm) is in trouble on the playing playlist: `failed`, it could not
   * start or stopped (the playlist goes on without a picture, with the no-picture notice); `slow`, it has had to skip
   * pictures for 10 s of playback since the playlist started or the last seek (sent once a playlist).
   */
  | { readonly type: 'videoDecoderTrouble'; readonly reason: 'failed' | 'slow' }
  /**
   * At a quality level, the disc program (its PSR1) or the viewer wants original audio stream `stream`, which the level
   * doesn't carry: the page switches the level's audio to it (setLevel) when the original has it. Sent once per stream
   * until the next switch.
   */
  | { readonly type: 'levelAudioWanted'; readonly stream: number }
  /**
   * The answer to probeVideoDecoder: pictures decoded per second of a 1080i MPEG-2 clip and of a 1080i VC-1 clip by the
   * module at `moduleUrl`; null when the engine has no WASM video decoder, the measurement failed or timed out, or it was
   * not run because the page is hidden or a disc is loading or playing.
   */
  | { readonly type: 'videoDecoderSpeed'; readonly speed: VideoDecoderSpeed | null }
  /**
   * The answer to probeStereoDecoder: pictures decoded per second of the 1080p H.264 clip by the 3D decoder (a pair
   * costs about a third more than one of these), with the module's URL; 0 when the clip could not be decoded (the
   * module did not load, the decoder failed, or the deadline passed). Null when it was not measured: no 3D decoder,
   * a hidden page, a disc loading or playing.
   */
  | { readonly type: 'stereoDecoderSpeed'; readonly speed: { readonly fps: number; readonly moduleUrl: string } | null };

/** The whole decode speed probe gives up after this long (20 s) and is answered null; a controller waits a little longer for the answer. */
export const VIDEO_PROBE_DEADLINE_MS = 20_000;

/** How fast the WASM video decoder runs on this device: decoded 1080i pictures per second for each coding, and the module measured. */
export interface VideoDecoderSpeed {
  readonly mpeg2Fps: number;
  readonly vc1Fps: number;
  /** The URL video.wasm was loaded from; a new build has a new URL, so a stored speed names the module it belongs to. */
  readonly moduleUrl: string;
  /** The two clips' URLs, MPEG-2's then VC-1's, joined by `|`: a new clip has a new URL, so a stored speed names the clips it was measured on. */
  readonly clips: string;
}

/**
 * The notice of a playlist whose video (MPEG-2, VC-1) the browser can't decode: it plays without a picture. Sent once per
 * disc (unsupported with noPicture, the notice 'no-picture'), and cleared (noticeCleared 'no-picture') when a playlist with
 * a picture starts; that disc never sends it again.
 * @internal
 */
export const NO_PICTURE_MESSAGE = "This disc's video can't be played here yet, so it will play without a picture.";

/**
 * The notice an HD DVD opens with (`hddvd-menu`): its menus are programs the player does not run.
 * @internal
 */
export const HDDVD_MENU_MESSAGE = "This HD DVD's own menus can't be shown here yet, so its titles are listed instead.";

/**
 * The notice a Video CD with playback control opens with (`vcd-menu`): its menus are not run.
 * @internal
 */
export const VCD_MENU_MESSAGE = "This disc's own menus can't be shown here yet, so its tracks are listed instead.";

/**
 * The message of the notice 'bdj-storage': what a BD-J disc saves won't last. A scope kept in memory only with no copy
 * anywhere, a write refused for room (16 MB per scope, the NAS's quota, the VFS's memory cap), or a NAS put that failed
 * for good. Sent at most once per disc open, whatever BD-J sessions the disc runs; it stays until dismissed or another
 * disc opens.
 * @internal
 */
export const BDJ_STORAGE_MESSAGE = "This disc's saved data can't be kept right now, so progress you make may be lost.";

/**
 * The message of the notice 'bdj-verify': a BD-J disc's Java code broke a safety rule (a bytecode rule, an access rule or
 * a class-level rule) and the player stopped that part of it. `reason` is a fixed code of the player's, never a name from
 * the disc. Sent at most once per disc open; it stays until dismissed or another disc opens.
 * @internal
 */
export function bdjVerifyMessage(reason: string): string {
  return `This disc's Java menu broke a safety rule (${reason}), and that part of it was stopped. If the menu doesn't work, choose a playlist.`;
}
