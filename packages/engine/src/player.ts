/*
 * Ported from libbluray src/libbluray/bluray.c (the BD-J title parts: _play_bdj, _start_bdj,
 * _stop_bdj via _play_hdmv, _try_play_title and _try_menu_call at UO restriction RELAXED, bd_set_rate's
 * BDJ_EVENT_RATE, bd_mouse_select's and bd_user_input's BD-J branches); the rest is original.
 * Copyright (C) 2009-2010  John Stebbins
 * Copyright (C) 2010-2017  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { AudioWriter, unmetered, type AudioMeter, type AudioTap } from './audio/audio-writer';
import { OUTPUT_SAMPLE_RATE, RingWriter, ringViews } from './audio/ring';
import type { Mpls, PlayItem, StreamEntry, SubPath } from '@seikou/bdmv/mpls-parser';
import { BDJ_RUNTIME, bdjUnsupportedMessage, type BdjProvider } from './bdj-provider';
import type {
  BackgroundStillLike,
  BdjFailureCode,
  BdjMemoryBudgets,
  BdjPlaybackEvents,
  BdjPlaybackListener,
  BdjPlaybackPort,
  BdjSessionLike,
  ClassLibrarySource,
  EarlyBdjWorkerLike,
  FromBdj,
  GraphicsPlaneReaderLike,
  InputLatencyLike,
  PlayerBdjHostLike,
  StatusBlockWriterLike,
  TapReactionWatchLike,
  VideoArea,
  WorkerLike,
} from './bdj-types';
import { indexUsesBdj, type IndexBdmv } from '@seikou/bdmv/index-parser';
import { CodingType, isVideoCoding } from '@seikou/bdmv/stream-types';
import { MasterClock } from './clock/master-clock';
import { Decimator } from './decode/decimator';
import { Resampler } from './decode/resampler';
import type { AudioKernels } from './audio/kernels';
import { UnsupportedCodecError, type DecoderError } from './decode/decoder';
import { describeAudioDecoding, type AudioDecodeResult, type AudioDecoder, type AudioDecoderFactory } from './decode/audio-decoder';
import type { OutputChannels } from './audio/channel-map';
import { WebCodecsVideoDecoder, canDecodeVideo, canStartStream, type CanvasVideoDecoder, type VideoCodecApi, type VideoUnit } from './decode/video-decoder';
import { probeStereoDecoderSpeed, probeVideoDecoderSpeed, type StereoBench, type VideoBench } from './decode/video-probe';
import { WasmVideoDecoder, frameFromPicture } from './decode/wasm-video-decoder';
import { wasmVideoCodecFor } from './decode/wasm-video';
import type { FromVideoWorker, ToVideoWorker } from './decode/video-worker-protocol';
import { CODING_AV1 } from './decode/av1';
import { CODING_OPUS, browserAudioDecoderApi, createOpusDecoder, opusTrackConfig, type AudioDecoderApi } from './decode/opus-decoder';
import { EncodePipeline, type EncodeSubtitleUnit } from './encode/encode-pipeline';
import { defaultAudioStream, encodeAudioTracks, encodeChapters, encodePlayItem, encodeTimeline, encodeVideoTrack, openEncodeFile } from './encode/encode-session';
import { MkvAssTrack, PgsControl, defaultSubtitle, encodeSubtitleTracks, fontAttachments, resolveMkvAssFonts, shownSubtitle, type EncodeSubtitleTrack } from './encode/mkv-subtitles';
import { MkvReadError, NotMatroskaError, type MatroskaFile, type MkvTrack } from '@seikou/matroska';
import { SOURCE_PACKET_SIZE, TS_PACKET_SIZE } from '@seikou/bdmv/demux/constants';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import { DiscError } from '@seikou/bdmv/byte-source';
import { applyCapabilities, type PlayerCapabilities } from './disc/capabilities';
import { applyDiscProfile } from './disc/disc-profile';
import { applyPlayerSettings, type PlayerSettings } from './disc/player-settings';
import { createByteSource, type DiscSpec, type RemoteDiscSpec } from './disc/disc-spec';
import { levelAudioOf, withOriginalAudio } from './disc/level-program';
import { portFetch, serveFetch } from './disc/port-fetch';
import type { FileSource } from './disc/file-source';
import { RemoteDiscError, TokenRelay } from './disc/http-transport';
import { checkStreamReadable, loadClips, openDisc, peekIndex, playlistPath, readBdid, streamPath, type DiscModel } from './disc/open-disc';
import { CacheFill } from './disc/cache-fill';
import type { DiscManifest } from '@seikou/nas/nas-api';
import type { OverlayPlane } from '@seikou/pg';
import { ReadAheadCache, SEGMENT_BYTES, type LocksLike } from './disc/read-ahead-cache';
import { RemoteSource } from './disc/remote-source';
import { BdVk } from './graphics/graphics-controller';
import { PSR, RegisterFile, SETTING_PSRS, type PsrEvent } from './hdmv/registers';
import { chooseAudioStream, type StreamRules } from './nav/stream-procedures';
import { langToUint32 } from './nav/stream-psrs';
import type { UoOp } from './hdmv/uo-mask';
import { angleClip, dependentClip } from '@seikou/bdmv/mpls-parser';
import { offsetMetadata } from '@seikou/bdmv/codecs/offset-metadata';
import { StereoOffsets } from './playback/stereo-offsets';
import { pipAt, pipRect, pipWindows, videoFormatSize, type PipWindow } from './pip/pip-window';
import { SecondaryVideo } from './pip/secondary-video';
import { Navigator, type DiscNavigator, type IgUnit, type NavigatorEvent, type PlaybackPort, type PlayAt } from './nav/navigator';
import { dvdHasMenu, DvdNavigator, type DvdNavigatorEvent } from './nav/dvd-navigator';
import { itemPackets, lookupSpn, markTitlePkt, nextPlaymark } from './nav/packets';
import { PgStreamControl, subtitlePlayable, type TextStHost } from './nav/subtitles';
import { SubPathTooLargeError } from './nav/subpath-pg';
import type { FreeType } from './fonts/freetype';
import { createTextStGlyphs } from './fonts/textst-glyphs';
import { Timeline, type Chapter } from './nav/timeline';
import { PlaybackPipeline, type PipelineAudioUnit, type PipelineConfig, type PipelineSecondaryUnit, type PipelineSinks, type PipelineUnit, type SessionPipeline } from './playback/pipeline';
import { DvdPipeline } from './playback/dvd-pipeline';
import { dvdTitleCells, type DvdTitleCells } from '@seikou/dvd/model';
import { dvdLanguage } from '@seikou/dvd/language';
import type { Dsi, Pci } from '@seikou/dvd/ps/nav';
import type { DvdClutEntry } from '@seikou/dvd/ifo/pgc';
import { DvdSpuControl } from './nav/dvd-spu-control';
import { HdDvdSpuControl } from './nav/hddvd-spu-control';
import { HdDvdPipeline } from './playback/hddvd-pipeline';
import { VcdPipeline } from './playback/vcd-pipeline';
import { SacdPipeline, sacdAlbumEndUs, sacdChapters, sacdPlaylistAreas, sacdStartUs } from './playback/sacd-pipeline';
import type { SacdArea } from '@seikou/sacd/area';
import { sacdPlaylists, type SacdDisc } from '@seikou/sacd/model';
import { HDDVD_SUBPICTURE_CODEC, hddvdNames } from '@seikou/hddvd/model';
import { bufferRanges } from './playback/buffer-ranges';
import { streamCodingName } from './playback/coding-name';
import { PLAYABLE_AUDIO, audioEntryFor, chooseStreams, onSyncSubPath, videoSpan } from './playback/stream-selection';
import { subPathPlace } from './nav/sub-path';

/** The secondary audio codecs: DTS Express and Dolby Digital Plus. */
const SECONDARY_AUDIO: ReadonlySet<number> = new Set([CodingType.DTSHD_SECONDARY, CodingType.EAC3_SECONDARY]);
import { audioTracks } from './playback/tracks';
import type { FontFile } from '@seikou/ass/font-tables';
import { AssFonts, type FontLoader } from '@seikou/ass/fonts';
import type { DeviceFontSource } from '@seikou/ass/device-fonts';
import type { GlyphMeasurer } from '@seikou/ass/measure';
import { looksLikeAss, parseAss } from '@seikou/ass/parse';
import { AssRenderer, type AssRendererDeps } from '@seikou/ass/renderer';
import { isConstrained, MEMORY_PROFILES, type MemoryProfile, type MemoryProfileName } from './memory-profile';
import { ClockBlockWriter, ClockLine } from './element/clock-block';
import { PresentationClock } from './render/presentation-clock';
import { elementStream } from './element/remux';
import { elementQuery, frameRateOf } from './element/element-query';
import { createGlDeinterlaceBackend, webglSoftwareRenderer } from './deinterlace/gl-backend';
import { FieldBob, type MakeVideoFrame } from './deinterlace/cpu-bob';
import { InterlacedVideo, WOVEN_NO_WEBGL2, WOVEN_OFF, wovenFrameFormat, type DeinterlaceBackendFactory, type DeinterlaceSetting } from './deinterlace/interlaced-video';
import type { DeinterlaceStats, Picture } from './deinterlace/deinterlacer';
import { isInterlacedFormat, type FieldInput } from './deinterlace/field-input';
import type { Clpi } from '@seikou/bdmv/clpi-parser';
import type { ColourDescription } from '@seikou/bdmv/codecs/param-sets';
import { ElementCodecQueries, ElementSession } from './element/element-session';
import type { Mat3 } from '@seikou/ass/transform';
import type { AssTrack } from '@seikou/ass/types';
import { BDJ_STORAGE_MESSAGE, bdjVerifyMessage, ENCODE_FILE, ENCODE_PLAYLIST_ID, HDDVD_MENU_MESSAGE, NO_PICTURE_MESSAGE, VCD_MENU_MESSAGE, type StereoMode, type StereoTelemetry, type AudioTrack, type EncodeSpec, type BufferRequest, type BdjMemoryTelemetry, type DeinterlaceTelemetry, type ElementPreferenceReason, type EngineCommand, type EngineEvent, type FileData, type MenuKey, type NoticeCode, type PlaceState, type PgTrack, type PlaybackState, type ElementQuery, type ElementQueryTelemetry, type HdrOverlayTelemetry, type ShaderSetData, type StartPoint, type SubtitleChoice, type Telemetry, type VideoDecoderSpeed, type VideoPath, type VisualizerMode } from './protocol';
import { AlbumVisualizer } from './visualizer/visualizer';
import type { CompositorLike, DrawnPicture, HdrPresenterOptions, TextRendererLike } from './render/compositor';
import type { HdrOverlayPresenter, HdrPresenterResult } from './render/hdr-presenter';
import { clampGain } from './render/hdr-overlay';
import { streamMaxCll } from './render/tone-map';
import { ShaderStage } from './shaders/stage';
import { UNAVAILABLE, type ShaderBackend } from './shaders/webgl-backend';
import { decodeText, parseSrt } from './subs/srt';
import { TextSubtitleRenderer, type TextRenderOptions } from './subs/text-renderer';
import { episodeStarts, sortByName, TextSet, TextSetRenderer, type SetFile } from './subs/text-set';
import { VideoPresenter } from './render/video-presenter';
import { ParseError } from '@seikou/bdmv/byte-reader';
import { pts90ToUs, ticks45ToUs, usToTicks45 } from './util/time';

const UO_MASKED_MESSAGE = "The disc doesn't allow this here.";
const MENU_PAUSED_MESSAGE = "Disc menus don't respond while paused. Press Play first.";
/** bdjMissing without a BD-J provider. */
const NO_BDJ_RUNTIME: readonly string[] = [BDJ_RUNTIME];
const NO_SUBTITLES_MESSAGE = 'this file has no subtitles we can read';
const SOME_SUBTITLES_MESSAGE = 'Some lines of this file could not be read';
const PLACE_FILES_MESSAGE = "Place each subtitle file at its episode's start in the subtitle menu";
const NO_SHADER_BACKEND_MESSAGE = 'Shaders are unavailable here';
const BDJ_TAP_IGNORED_MESSAGE = "This disc's menu doesn't respond to taps here. Use the remote.";
const MIN_TEXT_SCALE = 0.5;
const MAX_TEXT_SCALE = 2;
/** The operation each menu key is (pop-up depends on whether the pop-up is shown). */
const MENU_KEY_UO: Partial<Record<MenuKey, UoOp>> = {
  up: 'moveUp', down: 'moveDown', left: 'moveLeft', right: 'moveRight', ok: 'activate', topMenu: 'menuCall',
};
const MENU_KEY_VK: Readonly<Record<Exclude<MenuKey, 'topMenu'>, number>> = {
  up: BdVk.UP, down: BdVk.DOWN, left: BdVk.LEFT, right: BdVk.RIGHT, ok: BdVk.ENTER, popup: BdVk.POPUP,
  red: BdVk.RED, green: BdVk.GREEN, yellow: BdVk.YELLOW, blue: BdVk.BLUE,
  '0': BdVk.D0, '1': BdVk.D1, '2': BdVk.D2, '3': BdVk.D3, '4': BdVk.D4, '5': BdVk.D5, '6': BdVk.D6, '7': BdVk.D7, '8': BdVk.D8, '9': BdVk.D9,
};

/** `index.bdmv` title access type 1: a viewer's jump into the title is prohibited (libbluray's `indx_access_prohibited`). */
const TITLE_ACCESS_PROHIBITED = 1;
/** Access type 3: prohibited, and the title's number is not shown (`indx_access_hidden`). */
const TITLE_ACCESS_HIDDEN = 3;

/**
 * Everything the Player takes from its host, so it runs the same in the engine worker and in tests with fakes. Only the
 * first six members are required; the rest default as each says.
 */
export interface PlayerDeps {
  /** Sends an event to the page (postMessage in the worker), transferring `transfer` (the element path's segment bytes). */
  emit(event: EngineEvent, transfer?: Transferable[]): void;
  /** WebCodecs for video (the browser's, or a fake). */
  readonly videoCodecApi: VideoCodecApi;
  /**
   * MPEG-1, MPEG-2 and VC-1 video: starts a decoder worker (decode/video-worker.ts) and says where it loads video.wasm
   * from. Without it (no nested workers here) those playlists play without a picture, with the no-picture notice.
   */
  readonly videoWasm?: { createWorker(): WorkerLike<ToVideoWorker, FromVideoWorker>; readonly wasmUrl: string; /** Where the decoder worker fetches mvc.wasm from (a 3D Blu-ray's two views); without it a 3D playlist plays in 2D. */ readonly mvcWasmUrl?: string; /** The clip probeStereoDecoder decodes; without it that answers null. */ readonly stereoBench?: StereoBench; /** The clips probeVideoDecoder decodes; without them it answers null. */ readonly bench?: VideoBench };
  /** A monotonic clock in milliseconds (performance.now); it drives the master clock when no audio plays. */
  nowMs(): number;
  /** Calls `callback` once at the next frame (requestAnimationFrame, or a 16 ms timer in a worker without it); the render loop started by attachCanvas asks again after every tick. */
  requestFrame(callback: () => void): void;
  /** Makes the compositor for the canvas the page transferred. */
  createCompositor(canvas: OffscreenCanvas): CompositorLike;
  /**
   * Makes the presenter of overlays over HDR video on the page's HDR overlay canvas (WebGPU in extended range,
   * `createWebGpuHdrPresenter`), or says why it can't; `onLost` is called if it stops working later. Without it,
   * overlays over HDR video stay SDR.
   */
  readonly createHdrPresenter?: (canvas: OffscreenCanvas, onLost: (reason: string) => void) => Promise<HdrPresenterResult>;
  /** Makes an audio decoder for a coding type (the WASM decoders, loaded on first use). */
  readonly createAudioDecoder: AudioDecoderFactory;
  /** The sound's loops over every sample, for the mix, the rate converters and the decoders; in script by default. */
  readonly audioKernels?: AudioKernels;
  /** Told around the mix, the rate conversion and the ring's write, for a host that measures them; nothing by default. */
  readonly audioMeter?: AudioMeter;
  /** WebCodecs audio decoding, for an encoded episode's Opus; the browser's (if it has one) by default, null for none. */
  readonly audioDecoderApi?: AudioDecoderApi | null;
  /** What ASS subtitles need from the browser (fonts, measuring, canvases); created once, when the first ASS file loads. */
  readonly createAssDeps?: () => Promise<AssDeps>;
  /** The GPU backend for video shaders, or why there is none; created once, when the first set is chosen. */
  readonly createShaderBackend?: (events: { lost(): void; restored(): void }) => ShaderBackend | string;
  /** The deinterlacer's GPU backend for interlaced video, or null where there is none; WebGL2 (`createGlDeinterlaceBackend`) by default. */
  readonly createDeinterlaceBackend?: DeinterlaceBackendFactory;
  /**
   * The WebGL renderer's name when it draws in software (SwiftShader, llvmpipe and the like), else null; asked once,
   * at the first interlaced session. On a software renderer interlaced frames are made whole on the CPU (FieldBob)
   * instead of by the GPU deinterlacer (webglSoftwareRenderer in gl-backend.ts by default).
   */
  readonly webglSoftwareRenderer?: () => string | null;
  /** Makes a video frame from planes (`new VideoFrame(data, init)` by default): the CPU deinterlacer's pictures. */
  readonly makeVideoFrame?: MakeVideoFrame;
  /**
   * BD-J (bdj-provider.ts): its worker, class library, host and session. Without it, BD-J discs and titles open to the
   * picker with a notice naming the missing BD-J runtime, as when the provider says the browser lacks something.
   */
  readonly bdj?: BdjProvider;
  /** One-shot timer, cancelled by the returned function (the BD-J first-playlist timeout); setTimeout by default. */
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
  /** The wall clock the BD-J start-up timeout counts on (Date.now by default); the timeout notices a host sleep by this clock jumping ahead of the timer ticks, and then starts over. */
  readonly wallMs?: () => number;
  /** The BD-J runtime's log lines: Java's System.out, and with `error` true its System.err and uncaught exceptions. */
  readonly bdjLog?: (line: string, error: boolean) => void;
  /** The engine's own log lines (a resume that falls back, an audio stream a level lacks); dropped by default. */
  readonly log?: (line: string) => void;
  /**
   * The player settings (languages, country, region) every disc's registers start with until a setDiscPreferences
   * command replaces them; none by default (libbluray's defaults).
   */
  readonly playerSettings?: PlayerSettings;
  /**
   * `'libbluray'`: every disc is told what libbluray tells it (a 3D player and display for a 3D disc, every Ultra HD
   * and HDR ability, surround for every codec), as before Seikou answered for itself. For comparisons with libbluray,
   * and for a disc that refuses to play on the real answers. By default the registers say what the player can do
   * (`disc/capabilities.ts`).
   */
  readonly capabilities?: 'libbluray';
  /**
   * `'libbluray'`: navigation where Seikou follows a player and libbluray does not is done libbluray's way, for
   * comparisons with it: the audio and subtitle streams a playlist starts with are the first in the preferred
   * language (by default a player's procedures choose, `nav/stream-procedures.ts`), and PSR8 is refreshed only at a
   * key press or a menu call (by default it follows the picture).
   */
  readonly navigation?: 'libbluray';
  /**
   * FreeType (fonts/freetype.ts), for text subtitle (TextST) streams: loaded the first time one is selected, and a
   * failed load is remembered for the player's life. Without it TextST streams draw nothing and are
   * listed as not playable.
   */
  readonly loadFreeType?: () => Promise<FreeType>;
  /**
   * Seikou's additions to libbluray's TextST drawing (outlined, italic and non-UTF-8 text, forced and continuous
   * dialogs, palette updates, user styles); true by default, false in the libbluray comparisons.
   */
  readonly textStAdditions?: boolean;
  /**
   * Test-only (E2E, ?telemetry=1): telemetry carries the BD-J plane's hash once it settles (bdjPlane.hash), so a
   * browser test can compare it with the libbluray golden's.
   */
  readonly planeHashTelemetry?: boolean;
  /** Test-only (?telemetry=1): telemetry carries BD-J's memory (bdjMemory), which the BD-J worker reports every 5 s. */
  readonly memoryTelemetry?: boolean;
  /**
   * Test-only (?telemetry=1): the captureVideo command is answered with the picture drawn at the asked time, so a browser
   * test can compare the deinterlacer's output with references at its own pixels.
   */
  readonly videoCapture?: boolean;
  /** Reads a NAS disc's files (HttpTransport); the global fetch by default. */
  readonly fetch?: typeof fetch;
  /** A NAS disc's range request size (REMOTE_CHUNK_BYTES) and read-ahead budget (the memory profile's) when set. */
  readonly remoteLimits?: { readonly chunkBytes?: number; readonly readAheadBytes?: number };
  /**
   * The origin's private file system (navigator.storage.getDirectory()), where a NAS disc's on-disk read-ahead cache
   * lives (buffer first); without it NAS discs have none and bufferAhead does nothing.
   */
  readonly readAheadCacheRoot?: () => Promise<FileSystemDirectoryHandle>;
  /** Epoch ms, for the read-ahead cache's age; Date.now by default. */
  readonly epochMs?: () => number;
  /** The read-ahead cache's segment size (SEGMENT_BYTES by default; tests use smaller). */
  readonly readAheadSegmentBytes?: number;
  /** The Web Locks that keep each tab's read-ahead folder its own (navigator.locks by default; null: none). */
  readonly readAheadCacheLocks?: LocksLike | null;
  /**
   * Epoch milliseconds comparable between the worker and the page, stamped on the clock block the video element follows;
   * `performance.timeOrigin + performance.now()` by default.
   */
  readonly elementEpochMs?: () => number;
}

/** A bufferFirst open: it waits for its fill until the target is held, a cancelBuffer, or a close or open drops it. */
interface OpenHold {
  cancelled: boolean;
  abandoned: boolean;
  readonly released: Promise<void>;
  release(): void;
}

/** The audio side of an encoded episode's session: its audio tracks by stream number and their decoders. */
interface EncodeAudio {
  /** TrackEntries of the AudioTracks (index 0 is stream 1). */
  readonly entries: readonly MkvTrack[];
  /** The decoder for an audio stream (a WebCodecs Opus decoder for that track). */
  createDecoder(stream: number): Promise<AudioDecoder>;
}

/** An open encode's own subtitle tracks: the choice, the ASS tracks' events as read, and the PGS track that shows. */
interface EncodeSubs {
  readonly tracks: readonly EncodeSubtitleTrack[];
  /** The tracks' TrackEntries, in the same order. */
  readonly entries: readonly MkvTrack[];
  /** The viewer's pick (1-based subtitle stream), 0 for off or for the added text files. */
  choice: number;
  /** Every ASS track by stream: their events are collected as their blocks are read, whichever shows. */
  readonly ass: Map<number, MkvAssTrack>;
  /** The PGS track that shows and its control; only its blocks are decoded. */
  pgs: { readonly stream: number; readonly control: PgsControl } | null;
  /** The ASS tracks' fonts (the attachments), once loaded. */
  fonts: AssFonts | null;
}

function openHold(): OpenHold {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { cancelled: false, abandoned: false, released, release };
}

/** While a fill follows playback, the play position is looked at again this often (freeing what playback passed). */
const FILL_KICK_MS = 1000;

/** How often the render loop ticks while the page is hidden and its video element shows the playlist (hiddenTicks). */
const HIDDEN_TICK_MS = 200;

const defaultSetTimer = (ms: number, fn: () => void): (() => void) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

/** What the ASS renderer needs from the browser, built by `PlayerDeps.createAssDeps`. */
export interface AssDeps {
  /** Registers font files with the worker's FontFaceSet. */
  readonly loader: FontLoader;
  /** The font used when nothing supplied the family a script names (DejaVu Sans, the same fallback libass's comparison harness uses). */
  readonly defaultFont: FontFile;
  /** Installed fonts for a family nothing supplied (the browser's local()); absent, the default font draws it. */
  readonly deviceFonts?: DeviceFontSource | null;
  /** Measures glyph advances with the browser (canvas `measureText`). */
  readonly measurer: GlyphMeasurer;
  /** Makes a scratch canvas of a size. */
  readonly createCanvas: (w: number, h: number) => OffscreenCanvas;
  /** The Path2D constructor, passed in so tests can stand in for it. */
  readonly Path2D: typeof Path2D;
  /** Whether canvases honour `ctx.filter`. */
  readonly canvasFilter: boolean;
  /** Draws a source canvas into the target through a 3×3 matrix (perspective text transforms); without it such transforms draw flat. */
  readonly warp?: (target: OffscreenCanvasRenderingContext2D, source: OffscreenCanvas, m: Mat3, originX: number, originY: number) => void;
}

/** The user's subtitle set: files in name order, each SRT or ASS, and the fonts its ASS files share. */
interface TextTrack {
  readonly files: readonly SetFile<TextRendererLike>[];
  readonly renderer: TextSetRenderer<TextRendererLike>;
  readonly fonts: AssFonts | null;
  readonly assTracks: readonly AssTrack[];
  /** The playlist placements were last chosen for. */
  placedFor: string | null;
}

/** Decoded frames held for presentation and chunks inside the decoder: kept small (GPU memory, decoder pools). */
const MAX_DECODE_QUEUE = 8;
/** How often the BD-J worker reports its memory in telemetry runs (its stats walk the file tree: kept coarse). */
const BDJ_MEMORY_STATS_MS = 5000;
const MENU_MEMORY_MESSAGE = "This disc's menus need more memory than this device allows.";
/** A text subtitle (or sub-path PG) clip over the constrained profile's preload limit. */
const SUBTITLE_MEMORY_MESSAGE = "This disc's subtitles need more memory than this device allows.";
/** A sub-path clip is read in chunks of 10912 source packets (about 2 MB, a whole number of aligned units). */
const SUB_PATH_CHUNK_BYTES = 10912 * 192;
const NAS_WAITING_MESSAGE = 'Waiting for the NAS drive…';
/** A NAS disc starts (and resumes) playing once this many seconds of stream, at the clip's recording rate, are read ahead of the reader; see remoteReadAhead. */
const REMOTE_START_SECONDS = 3;
/**
 * Read-ahead budget for compressed video waiting to enter the decoder. Discs may multiplex video
 * well ahead of its audio (≥ 0.5 s seen on real discs), so reading must be able to run this far
 * ahead in video to reach the audio that is needed now.
 */
const MAX_ENCODED_VIDEO_US = 2_000_000;
/** The highest angle a playlist can be set to, 0-based (nav_set_angle). */
const MAX_ANGLE = 8;
const MAX_ENCODED_VIDEO_BYTES = 64 * 1024 * 1024;
const AUDIO_PREBUFFER_US = 200_000;
/**
 * Audio that has not come by the time the video read is this far past it is not in the stream (a play item without the
 * selected audio stream, or its PID missing): silence is written in its place. Well above the mux skew of video ahead of
 * audio (≥ 0.5 s seen on real discs, see MAX_ENCODED_VIDEO_US), and below the video read-ahead, so the ring stays fed.
 */
const AUDIO_ABSENT_AFTER_US = 1_500_000;
const TIME_EVENT_INTERVAL_US = 250_000;
const TELEMETRY_INTERVAL_MS = 500;
const HEARTBEAT_TIMEOUT_MS = 500;
const MAX_AUDIO_ERRORS_IN_ROW = 50;
/** Frames up to this far before a seek target are still shown (EP pts are truncated by up to ~5.7 ms). */
const SEEK_TOLERANCE_US = 1_000;
const NEXT_CHAPTER_GUARD_US = 500_000;
const PREV_CHAPTER_RESTART_US = 3_000_000;
/** A still play item is held this close to its end, so the last frame stays on screen. */
const STILL_MARGIN_US = 40_000;
/**
 * A gap after the picture on screen longer than this (us; over two frames at 24 a second) is no next frame but a still
 * or the next item: subtitles then follow the presentation time instead of that picture (subtitleUs).
 */
const PICTURE_GAP_US = 100_000;
/** mpls still_mode 1: a time still of still_time seconds (2 is an infinite still). */
const STILL_TIME = 1;
const SCR_PER_MS = 90;
const INDEX_ID_NONE = 0xffff;
const TITLE_FIRST_PLAY = 0xffff;
/** bd_set_rate's BLURAY_RATE_PAUSED and BLURAY_RATE_NORMAL. */
const RATE_PAUSED = 0;
const RATE_NORMAL = 90_000;
/** UO_MASK_MENU_CALL_INDEX, UO_MASK_TITLE_SEARCH_INDEX */
const UO_INDEX: Partial<Record<UoOp, number>> = { menuCall: 0, titleSearch: 1 };
/**
 * The remote's playback keys a BD-J title can ask for in its key interest table: the table's bit (libbluray's
 * converted order) and the Java key code (HAVi's HRcEvent, `KeyEvent.VK_PAUSE`, org.bluray.ui.event.HRcEvent).
 */
const BDJ_PLAYBACK_KEYS = {
  play: [0, 415],
  next: [4, 425],
  previous: [5, 424],
  pause: [6, 19],
  fastForward: [2, 417],
  rewind: [3, 412],
  secondaryAudio: [8, 463],
  secondaryVideo: [9, 464],
} as const satisfies Record<string, readonly [number, number]>;
/** The playback key that performs each maskable operation of the viewer's controls. */
const BDJ_KEY_OF_UO: Partial<Record<UoOp, keyof typeof BDJ_PLAYBACK_KEYS>> = {
  pauseOn: 'pause', pauseOff: 'play', stillOff: 'play', skipToNextPoint: 'next', skipBackToPreviousPoint: 'previous',
  forwardPlay: 'fastForward', backwardPlay: 'rewind',
  secondaryAudioEnableDisable: 'secondaryAudio', secondaryVideoEnableDisable: 'secondaryVideo',
};
/** The fastest fast forward and reverse, as a multiple of normal speed; the speeds double from 2. */
const SCAN_MAX_RATE = 32;
/** How long each picture of a fast forward or reverse stays before the next is fetched (ms). */
const SCAN_DWELL_MS = 150;
/** How long a fast forward or reverse waits for a picture before it moves on without one (ms). */
const SCAN_WAIT_MS = 1500;
/** The least distance between two pictures of a fast forward or reverse. */
const SCAN_MIN_STEP_US = 500_000;
/** Commands that end a fast forward or reverse before they run. */
const SCAN_ENDED_BY: ReadonlySet<EngineCommand['type']> = new Set<EngineCommand['type']>([
  'play', 'pause', 'seek', 'nextChapter', 'prevChapter', 'playTitle', 'playPlaylist', 'menuCall', 'frameStep', 'slow', 'selectAngle', 'open', 'openEncode', 'close',
]);
/** Commands that end slow motion before they run. */
const SLOW_ENDED_BY: ReadonlySet<EngineCommand['type']> = new Set<EngineCommand['type']>([
  'play', 'pause', 'seek', 'nextChapter', 'prevChapter', 'playTitle', 'playPlaylist', 'menuCall', 'frameStep', 'scan', 'selectAudio', 'selectAngle', 'open', 'openEncode', 'close',
]);
/** The slowest slow motion; the speeds halve from a half. */
const SLOW_MIN_RATE = 1 / 16;

/** A fast forward or reverse in progress: where and when it started at its rate, and the picture it is waiting on. */
interface Scan {
  rate: number;
  /** Playlist time and wall time the rate counts from. */
  anchorUs: number;
  anchorMs: number;
  /** The playlist time of the last picture asked for. */
  lastUs: number;
  /** When the last seek finished, and when its picture showed (null until it does). */
  seekMs: number;
  shownMs: number | null;
  /** A seek is running. */
  busy: boolean;
  readonly session: Session;
}

/** keys.h BD_VK_KEY_PRESSED and BD_VK_KEY_RELEASED: the flags that make a key event its press or its release alone. */
const BD_VK_KEY_PRESSED = 0x80000000;
const BD_VK_KEY_RELEASED = 0x20000000;

/** How long a playback key waits for Java's answer; after that it counts as taken, so the player never acts twice. */
const BDJ_KEY_WAIT_MS = 1000;

/** The masks with no effect under a BD-J title: its keys go to the application whatever the playlist masks. */
const BDJ_UNMASKED: ReadonlySet<UoOp> = new Set<UoOp>(['moveUp', 'moveDown', 'moveLeft', 'moveRight', 'select', 'activate', 'selectAndActivate', 'popupOn', 'popupOff']);

/** Who opened a playlist: the user's pick, the HDMV navigator, or a BD-J title. */
type PlaylistCaller = 'user' | 'navigator' | 'bdj';

/** A BD-J First Play's worker started while the disc opens, with the registers and status block its boot carries. */
interface EarlyBdj {
  readonly worker: EarlyBdjWorkerLike;
  readonly regs: RegisterFile;
  readonly status: StatusBlockWriterLike;
  readonly plane: GraphicsPlaneReaderLike;
  readonly disc: BdjDisc;
}

/**
 * How one BD-J worker reads the disc. On the port route it gets a fetch port of its own in its boot message, which the
 * engine serves with its own port fetch (a worker can't use the engine's port); `stop` ends that relay.
 */
interface BdjDisc {
  readonly port: MessagePort | null;
  readonly stop: () => void;
}

/**
 * A running BD-J title: libbluray's title_type bdj. The worker lives from entering BD-J until it is left (a playlist
 * picked, an HDMV title, the disc closed) or fails; title changes inside BD-J reuse it.
 */
interface BdjTitle {
  /** The provider the title runs on (PlayerDeps.bdj). */
  readonly provider: BdjProvider;
  readonly session: BdjSessionLike;
  readonly host: PlayerBdjHostLike;
  readonly events: BdjPlaybackEvents;
  /** The title registers, shared with the BD-J worker (the navigator's, when HDMV handed over). */
  readonly regs: RegisterFile;
  readonly status: StatusBlockWriterLike;
  /** The graphics plane Java draws into (one per worker: a terminated worker can never write into the next one's). */
  readonly plane: GraphicsPlaneReaderLike;
  /** Cuts the title off from the player: its port, events and callbacks do nothing afterwards. */
  readonly end: () => void;
  /** The title to start once the worker has booted; null once booted. */
  pendingTitle: number | null;
  booted: boolean;
  /** The plane's visible() as last reported in a bdjMenu event. */
  menuVisible: boolean;
  /** How the worker reads the disc: its fetch port and that port's relay, on the port route. */
  readonly disc: BdjDisc;
  /** Taps forwarded to Java, waiting for a reaction (the ignored-tap rule). */
  readonly taps: TapReactionWatchLike;
  /** The BD-J worker's last memory report (memoryTelemetry). */
  memory: Extract<FromBdj, { type: 'memory' }> | null;
}

/** Where a playlist opened again goes on (Player.restartPoint). */
interface RestartPoint {
  readonly playlistId: string;
  readonly owner: PlaylistCaller;
  readonly timeUs: number;
  readonly autoplay: boolean;
  readonly audio: number | null;
  /** The angle that plays, 0-based. */
  readonly angle: number;
  readonly endReported: number | null;
  /** A BD-J still the playlist was held in: met again at the same item, it keeps its end (null: an infinite still). */
  readonly still: { readonly item: number; readonly untilMs: number | null } | null;
}

/** A video unit waiting for the decoder, or for the choice of path (the element path needs its decode time and range). */
type HeldVideoUnit = VideoUnit & { readonly dtsUs?: number; readonly inRange?: boolean };

const STEREO_FAILED_MESSAGE = "The second view of this 3D film can't be read or decoded here, so it plays in 2D.";
const STEREO_SLOW_MESSAGE = "This device can't decode both views of a 3D film in time, so it plays in 2D.";

/** A session's question for the page about its video element, with the colour description its SPS gives (null when none). */
interface ElementQuestion {
  readonly query: ElementQuery;
  readonly colour: ColourDescription | null;
}

/** An interlaced session's way through the deinterlacer. */
interface SessionDeinterlace {
  readonly video: InterlacedVideo;
  /** The stream's frame duration in microseconds. */
  readonly frameDurationUs: number;
  /** The play item of the last frame pushed (-1 since the last seek): a frame of another item ends the stream before it. */
  item: number;
  /** The first frame's size has been checked against the backend's. */
  sized: boolean;
}

/**
 * Whether a WASM-decoded session skips B pictures to keep up: on when a picture arrives later than the clock by more
 * than a frame, off when two pictures in a row arrive at least two frames early; with the playback time it has been on
 * without a break, which reports the decoder slow once it reaches SLOW_DECODE_US.
 */
interface WasmSkip {
  /** The stream's frame duration in microseconds. */
  readonly frameUs: number;
  on: boolean;
  /** Pictures in a row that came at least two frames early, while on. */
  early: number;
  /** Playback time skipping has been on without a break (since it last turned on), in microseconds; 0 while off. */
  onUs: number;
  /** The clock at the last tick that counted it; null when the next tick starts counting afresh. */
  lastUs: number | null;
  /** videoDecoderTrouble 'slow' was sent for this playlist. */
  slowSent: boolean;
  /**
   * Time spent wanting to play (playing, or buffering for a first picture) while the decoder had decoded
   * NO_PICTURE_UNITS units or more since its start or the last seek and made no picture, in microseconds.
   */
  blankUs: number;
  /** The engine's time (nowMs) at the last tick that counted blankUs; null when the next tick starts counting afresh. */
  blankLastMs: number | null;
}

/**
 * Playback time with skipping on without a break after which the decoder counts as slow: brief skipping in heavy scenes
 * starts over each time it turns off, so only a decoder that can't keep up at all reaches it.
 */
const SLOW_DECODE_US = 10_000_000;

/**
 * The most time one tick counts toward the skipping run or the wait for a picture: a tick after a gap (a hidden page,
 * a suspended device) adds no more than this.
 */
const MAX_COUNTED_TICK_US = 250_000;

/**
 * Units decoded with no picture out of them after which the wait for one counts (NO_PICTURE_FAIL_US): more than a
 * second of video at any Blu-ray frame rate, which always holds a picture the decoder can show.
 */
const NO_PICTURE_UNITS = 30;

/**
 * How long a playlist may want to play while its WASM decoder takes units (NO_PICTURE_UNITS or more) and makes no picture
 * before the decoder counts as failed: units it rejects, or a VC-1 stream whose sequence header never comes, would
 * otherwise stay black with no notice. Counted on the engine's time, since a playlist with no picture never starts its
 * clock; a hidden page, a pause and the gap of a suspension count nothing.
 */
const NO_PICTURE_FAIL_US = 5_000_000;

/** Telemetry's videoDecoder: which decoder the session's picture comes from, its decode time and its skipped pictures. */
function videoDecoderTelemetry(decoder: CanvasVideoDecoder | null): Telemetry['videoDecoder'] {
  if (!decoder) return null;
  if (decoder instanceof WasmVideoDecoder) return { kind: 'wasm', decodeMs: decoder.decodeMs, skipped: decoder.skipped };
  return { kind: 'webcodecs', decodeMs: null, skipped: 0 };
}

/** The size of a CLPI video format's frames, for the deinterlacer's backend until the first frame says otherwise. */
const INTERLACED_SIZE: Readonly<Record<number, readonly [number, number]>> = { 1: [720, 480], 2: [720, 576], 4: [1920, 1080] };

interface Session {
  readonly playlistId: string;
  /** The selected angle, 0-based (libbluray `NAV_TITLE.angle`): a play item with fewer angles plays its first. */
  angle: number;
  /** The angle count the page was last told (the play item on screen's), so it is told only of changes. */
  angleCountSent: number;
  /** The playlist's picture-in-picture: its windows and the secondary video they show. Null when it has none the player can show. */
  pip: {
    readonly windows: readonly PipWindow[];
    readonly video: SecondaryVideo;
    /** What the page was last told, as `available:shown`. */
    sent: string;
  } | null;
  /**
   * The playlist's secondary audio (a second stream mixed into the first, such as a picture-in-picture commentary).
   * Null when it has none the player can decode.
   */
  secondaryAudio: {
    /** The coding type of each secondary audio stream (1-based number) carried in the playlist's own clips. */
    readonly streams: ReadonlyMap<number, number>;
    /** The stream the current read mixes in, or null. */
    mixed: number | null;
    decoder: AudioDecoder | null;
    /** The coding type `decoder` was made for. */
    decoderType: number;
    /** The stream could not be decoded: it stays off for this playlist. */
    failed: boolean;
    /** What the page was last told, as `available:on`. */
    sent: string;
  } | null;
  readonly owner: PlaylistCaller;
  readonly timeline: Timeline;
  /** The chapters; an album's move to the track starts of the area that plays (`albumChapters`). */
  chapters: readonly Chapter[];
  readonly tracks: readonly AudioTrack[];
  /**
   * The playlist has sound and no picture at all (a Super Audio CD's album): no video stream, so the reads, the end
   * and the canvas follow the sound alone, and trick play is refused.
   */
  readonly audioOnly: boolean;
  readonly videoCodingType: number;
  /** The play items this session's decoder plays, `start` to `end` (exclusive): those with its video (videoSpan). */
  readonly videoSpan: { readonly start: number; readonly end: number };
  /** The span played out and the playlist is opening again at the next one. */
  spanEnded: boolean;
  /**
   * Present for a 3D playlist (one with a second view): `on` while both views are decoded, `failed` once the second
   * view could not be read or decoded (the playlist then plays in 2D), which eye's the base view is, and the pairs
   * sent to the decoder.
   */
  readonly stereo?: { on: boolean; failed: boolean; readonly baseViewIsRight: boolean; pairs: number; /** The depth offsets read from the dependent view, and each play item's PG streams' offset sequences (STN_table_SS). */ readonly offsets: StereoOffsets; readonly pgSequences: readonly (readonly number[])[] };
  /**
   * WebCodecs for H.264, HEVC and AV1, the WASM decoder for MPEG-1, MPEG-2 and VC-1. Null when the video can't be
   * decoded here (MPEG-2 or VC-1 without the WASM decoder, or after it failed on this disc): the playlist plays without a
   * picture, as in libbluray; also null once the session took the element path (`element`).
   */
  decoder: CanvasVideoDecoder | null;
  /** The WASM decoder's skipping of B pictures to keep up with the clock; null for any other decoder. */
  readonly wasmSkip: WasmSkip | null;
  /** The element path: the video is remuxed for the page's video element instead of decoded here; null on the canvas path. */
  element: ElementSession | null;
  /** Where presentation last started (startAt's target): an element session chosen later begins its video there. */
  startedAtUs: number;
  /** The clip info of the play item the session started in, whose stream attributes say whether its video is HDR; empty for an encode. */
  readonly startClips: readonly Clpi[];
  /** The STN's video frame-rate code (libbluray `bd_video_rate_e`); 0 when unknown. */
  readonly videoRate: number;
  /** The session's video is HDR and plays on the element path (videoHdr). */
  elementHdr: boolean;
  /** The element question the session would have asked, had a shader set not kept it on the canvas: turning the set off asks it. */
  shaderHeldQuery: ElementQuery | null;
  /** The engine's own decoder can't configure the session's video, so a shader set (which needs it) can't keep it off the element path. */
  canvasRefused: boolean;
  /** The session took the element path only because the page preferred it (preferElement): Auto would have kept it on the canvas. */
  byPreference: boolean;
  /** The session's latest question to the page about its video element and its answer, for telemetry; null when it asked none. */
  elementQuery: ElementQueryTelemetry | null;
  /** The STN's video format code (libbluray `bd_video_format_e`); 0 when unknown. */
  readonly videoFormat: number;
  /** The video is interlaced (its CLPI format is 480i, 576i or 1080i) and has a picture. */
  readonly interlaced: boolean;
  /** Its frames go through the deinterlacer; null for progressive video, and for interlaced video drawn woven. */
  deinterlace: SessionDeinterlace | null;
  /** Its fields are made whole on the CPU instead (WebGL draws in software); null otherwise. */
  bob: FieldBob | null;
  /** The M2TS reader, or an encoded episode's Matroska reader. */
  readonly pipeline: SessionPipeline;
  /** The video track's CodecPrivate (an encode's av1C record), which its decoder is configured from; null for a disc. */
  readonly videoCodecPrivate: Uint8Array | null;
  /** An encoded episode's audio, routed by track number (its play item's STN is empty); null for a disc. */
  readonly encode: EncodeAudio | null;
  readonly playItems: readonly PlayItem[];
  /** The playlist's sub-paths (an encode has none). */
  readonly subPaths: readonly SubPath[];
  /** 1-based STN audio stream number; null when the playlist has no playable audio. */
  audioStream: number | null;
  readonly audioDecoders: Map<number, AudioDecoder>;
  readonly audioDecoderLoads: Map<number, Promise<AudioDecoder>>;
  audioErrorsInRow: number;
  /** Coding types whose decoder is unusable this session (not playable, or the load failed); cleared by a seek or switch. */
  readonly failedAudioTypes: Set<number>;
  /** Audio was turned off by too many decode errors; the next seek or switch tries again. */
  audioErrorDisabled: boolean;
  audioActive: boolean;
  decimator: Decimator | null;
  /** The filter for an audio rate that is no whole multiple of 48 kHz. */
  resampler: Resampler | null;
  videoState: 'unconfigured' | 'configuring' | 'configured' | 'failed';
  pendingVideo: HeldVideoUnit[];
  dropBeforeUs: number;
  /** Without a picture: the latest audio PTS delivered since the last start (read-ahead is paced on it and the pipeline's position). */
  audioReadUs: number;
  /** The latest in-range video PTS delivered since the last start (missing audio is filled with silence behind it). */
  videoReadUs: number;
  /** Without a picture: the latest PTS of anything delivered (audio, PG, IG) since the last start; the playlist ends once it has played out. */
  deliveredEndUs: number;
  /** Without a picture: at EOF, the playlist time the reads delivered up to (PlaybackPipeline.doneUs). */
  readEndUs: number;
  /** Without a picture: its first frame (black, with the planes over it) has been composited. */
  blankComposited: boolean;
  eof: boolean;
  flushed: boolean;
  /** Decoder flush issued at end of input (only after the compressed backlog drains). */
  flushStarted: boolean;
  /** Worklet heartbeat when audio was disabled because the output stalled; null if not stalled. */
  audioStalledBeat: number | null;
  /** A seek that moves playback back onto a recovered output is queued. */
  audioRecoveryQueued: boolean;
}


function isMediaError(err: unknown): boolean {
  return err instanceof DiscError || err instanceof UnsupportedCodecError || err instanceof ParseError;
}

/** Owns one disc and at most one playing playlist. Runs inside the engine worker. */
export class Player {
  private source: FileSource | RemoteSource | null = null;
  private disc: DiscModel | null = null;
  private soundsPlayed = 0;
  private session: Session | null = null;
  private state: PlaybackState = 'idle';
  private wantPlaying = false;
  private ring: RingWriter | null = null;
  private audioWriter: AudioWriter | null = null;
  /** The device's night mode choice, given to every audio writer. */
  private nightMode = false;
  /** The device's visualizer choice, for every album played. */
  private visualizerMode: VisualizerMode = 'beam';
  /** The visualizer of the playing album (an audio-only session); null for any other session and between them. */
  private visualizer: AlbumVisualizer | null = null;
  /** What the audio writer is tapped with while an album plays: its sound, as the ring takes it, to the visualizer. */
  private readonly visualizerTap: AudioTap = (pcm, channels, at) => this.visualizer?.push(pcm, channels, at);
  /** When the last picture was presented while playing and visible; null after a pause, a hidden page, a seek or a mode change. */
  private visualizerTickMs: number | null = null;
  /** What the visualizer last drew (mode, result, time, step): a paused album isn't drawn again for nothing. */
  private visualizerDrawn: string | null = null;
  private compositor: CompositorLike | null = null;
  private readonly presenter = new VideoPresenter<VideoFrame | Picture>();
  /** The presenter's `dropped` count at the last pacing report. */
  private pacingDropped = 0;
  /** The playlist time a captureVideo (test-only) waits to read the picture at, or null. */
  private captureAtUs: number | null = null;
  /** The software WebGL renderer's name, null on a GPU; undefined until the first interlaced session asks (webglSoftwareRenderer). */
  private softwareRenderer: string | null | undefined = undefined;
  /** The device's deinterlacing setting (setDeinterlace). */
  private deinterlaceSetting: DeinterlaceSetting = 'auto';
  /** The 3D output chosen, and whether the page found the device decodes a 3D pair in time. */
  private stereoMode: StereoMode = 'off';
  private stereoDecodable = false;
  /**
   * Why the open disc's 3D playlists play in 2D since 3D was last turned on: the 3D decoder fell behind for good, or
   * failed (it could not load, broke on the stream, or gave no picture). Null while nothing has gone wrong.
   */
  private stereoDisabled: 'slow' | 'failed' | null = null;
  /** The 3D mode the compositor was last given; null until it is given one. */
  private compositorStereo: StereoMode | null = null;
  /** The 3D notices shown for the open disc since 3D was last turned on: each is said once. */
  private readonly stereoNotices = new Set<NoticeCode>();
  /** The deinterlacer, kept across interlaced sessions (its GPU backend with it); null before the first. */
  private interlacedVideo: InterlacedVideo | null = null;
  /** Why the playing session's interlaced frames are drawn woven; null when they are deinterlaced, or the video is progressive. */
  private deinterlaceWoven: string | null = null;
  /** Limits for this device; desktop (libbluray's) until the UI says otherwise. */
  private memory: MemoryProfile = MEMORY_PROFILES.desktop;
  private memoryName: MemoryProfileName = 'desktop';
  /** Coded width of the last decoded frame (0 before the first). */
  private codedWidth = 0;
  private readonly clock: MasterClock;
  private seekGeneration = 0;
  private renderLoopStarted = false;
  private lastTimeEmitted = Number.NEGATIVE_INFINITY;
  private lastTelemetryMs = Number.NEGATIVE_INFINITY;
  private lastHeartbeat = -1;
  private lastHeartbeatChangeMs = 0;
  private decoderErrors = 0;
  private offsets: number[] = [];
  private audioDecodeErrors = 0;
  private audioCodec: string | null = null;
  /** The telemetry's `audioDecoding`. */
  private audioDescription: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  /**
   * The disc's menu program: HDMV navigation (First Play, titles, menus) or a DVD's; null for discs without
   * MovieObject.bdmv, BD-J First Play, or after a raw pick.
   */
  private navigator: DiscNavigator | null = null;
  private navRegs: RegisterFile | null = null;
  /**
   * An HDMV place's registers while its playlist plays directly (its title never names the playlist): saved places keep
   * them, and the program they belong to runs on them when the menu or a title is called. Only for `disc`.
   */
  private heldRegs: { readonly disc: DiscModel; readonly regs: RegisterFile } | null = null;
  private navItem = 0;
  /** libbluray's next_mark: index of the first play mark after the presentation position, -1 when none is left. */
  private navNextMark = -1;
  /** Seeks the navigator asked for (PLAY_PI / PLAY_PM) that are queued but have not run: marks are not reported meanwhile. */
  private navSeeksPending = 0;
  /** Presentation is frozen (still image): the clock and audio output are stopped. */
  private held = false;
  /** The pause in force was made by the player on the viewer's or the page's word, not by a disc's program: Play ends it without asking the program. */
  private pausedHere = false;
  /** The seek being made keeps the picture on screen until its own shows (a scan's pictures, a frame step). */
  private keepPicture = false;
  /**
   * Slow motion in progress: the clock runs on the wall clock at `rate` and the session plays without sound
   * (`audio`: whether it had sound, to give it back).
   */
  private slow: { rate: number; readonly session: Session; readonly audio: boolean } | null = null;
  /** The fast forward or reverse in progress, or null. */
  private scan: Scan | null = null;
  /** The play item whose end was reported to the navigator; reset on an item change and on every seek. */
  private navEndReported: number | null = null;
  /**
   * A BD-J title's playlist holds at the end of a still play item (_bd_read_locked returns nothing more): for ever for an
   * infinite still, or until `untilMs` (nowMs) for a time still, after which presentation goes on as bd_read_skip_still
   * lets it. Released by a new playlist, a seek and the end of BD-J.
   */
  private bdjStill: { readonly item: number; readonly untilMs: number | null } | null = null;
  /** The BD-J still a restart let go (RestartPoint.still), until the reopened playlist meets it again or starts elsewhere. */
  private stillCarried: { readonly item: number; readonly untilMs: number | null } | null = null;
  /** What the page was last told of `programWaits`. */
  private programWaiting = false;
  private menuActive = false;
  /** Draw operations of the last repaint of the IG plane. */
  private igDraws = 0;
  private popupAvailable = false;
  /** Bumped by every playlist open and by navigator teardown, so a superseded open stops early. */
  private openGeneration = 0;
  private bdjListener: BdjPlaybackListener | null = null;
  /** PG subtitles of the open disc, on the navigator's registers or, without a navigator, on pgRegs. */
  private pg: PgStreamControl | null = null;
  /** A DVD's subpictures, which PG hands the units of a selected subpicture stream; null on a Blu-ray. */
  private dvdSpu: DvdSpuControl | null = null;
  /** An HD DVD's subtitles, while one is open. */
  private hddvdSpu: HdDvdSpuControl | null = null;
  /** The playlist whose subpicture units `dvdSpu` (or `hddvdSpu`) holds. */
  private dvdSpuPlaylist: string | null = null;
  /** The cells of the DVD title last asked for (its playlist id), for the CLUT of the PGC a subpicture plays in. */
  private dvdCells: { readonly playlistId: string; readonly cells: DvdTitleCells | null } | null = null;
  private pgRegs: RegisterFile | null = null;
  /** The display reports HDR (the page's last word, with the HDR overlay canvas or after); kept across discs. */
  private displayHdr = false;
  /** The picture-in-picture frame and place the next paint draws; null while no window shows. */
  private pipShown: { readonly at: NonNullable<ReturnType<typeof pipAt>>; readonly frame: VideoFrame } | null = null;
  /** The picture-in-picture window changed (another frame, another place, shown or hidden): the next paint redraws. */
  private pipDirty = false;
  /** The angle (0-based) a saved place asked for its playlist, until that playlist opens. */
  private resumeAngle: { readonly playlistId: string; readonly angle: number } | null = null;
  /** The disc ID BD-J's host will need (id.bdmv). */
  private bdjDiscId: string | null = null;
  /** The class library, loading from the first BD-J disc on. */
  private bdjClassLibrary: Promise<ClassLibrarySource> | null = null;
  /** The open disc as the UI gave it (with the latest NAS token, without its fetch port), for the BD-J worker's own disc model. */
  private discSpec: DiscSpec = { kind: 'files', entries: [] };
  /** The open NAS disc's fetch port (the WebRTC route) and the fetch over it, which BD-J workers' relays use too. */
  private discPort: { readonly port: MessagePort; readonly fetch: typeof fetch } | null = null;
  /** Fresh NAS tokens for the open (or opening) disc's reads, asked of the controller. */
  private tokens: TokenRelay | null = null;
  /** The opening (then open) disc's NAS source, which takes token refreshes. */
  private remote: RemoteSource | null = null;
  /** The NAS disc's on-disk read-ahead cache, opening (null: it has none). */
  private cache: Promise<ReadAheadCache | null> | null = null;
  /** Settles once the last closed disc's cache has let go of its folder and lock. */
  private cacheClosed: Promise<void> = Promise.resolve();
  /** The read-ahead cache's fill in progress. */
  private filling: CacheFill | null = null;
  private lastFillKickMs = Number.NEGATIVE_INFINITY;
  /**
   * The last bufferFirst open sent (queued or running): cancelBuffer lets it open at once, a close or another open drops
   * it unopened. Set when the command arrives, so commands sent after it see it before it runs.
   */
  private openHold: OpenHold | null = null;
  private readonly holds = new WeakMap<EngineCommand, OpenHold>();
  private bdj: BdjTitle | null = null;
  /** Taps on a BD-J menu that brought no reaction (telemetry). */
  private bdjTapsIgnored = 0;
  /** The page is hidden (the `visibility` command): a BD-J session's start-up timeout is paused. */
  private pageHidden = false;
  /** The render loop's next tick, waiting for its frame or timer; null while a tick runs or before the loop starts. */
  private pendingTick: (() => void) | null = null;
  /** The open disc's no-picture notice: not sent yet, shown, or cleared by a playlist with a picture (never sent again). */
  private noPictureNotice: 'unsent' | 'shown' | 'cleared' = 'unsent';
  /** The WASM video decoder failed on the open disc (it could not start, or stopped): its later playlists play without a picture. */
  private videoWasmFailed = false;
  /** Why the WASM video decoder failed on this disc (telemetry's videoDecoderFailure); null while it hasn't. */
  private videoWasmFailure: string | null = null;
  /** Audio streams asked for that the playing playlist's STN lacks (a quality level keeps one track), logged once per disc. */
  private missingAudioLogged = new Set<number>();
  /** The original stream last asked for with levelAudioWanted on this version of the disc (asked once until a switch). */
  private levelAudioAsked: number | null = null;
  /** The program's view of the disc at a level (withOriginalAudio), for the model it was made from. */
  private programView: { readonly disc: DiscModel; readonly view: DiscModel } | null = null;
  /** A setLevel under way: resolves once the new version is in place (source, cache, disc model), before its restart. */
  private switching: Promise<void> | null = null;
  /** Bumped by every setLevel: a playlist open that began on an older version goes on, once the switch is done, on the new one. */
  private levelVersion = 0;
  /** The fill running (or starting), to start again on another version of the disc. */
  private fillArgs: { readonly req: BufferRequest; readonly follow: boolean } | null = null;
  /** The open disc's source showed the nas-waiting notice and has not cleared it. */
  private nasWaiting = false;
  /** The open disc's bdj-storage notice has been sent: once per disc open, whatever BD-J sessions the disc runs. */
  private bdjStorageNotice = false;
  /** The open disc's bdj-verify notice has been sent: once per disc open, whatever BD-J sessions the disc runs. */
  private bdjVerifyNotice = false;
  /** Refusals the BD-J worker has reported since the disc opened (telemetry `bdj.verifyRejected`). */
  private bdjVerifyRejected = 0;
  /** The open disc's subtitle-memory notice has been sent: once per disc open. */
  private subtitleMemoryNotice = false;
  /** telemetry bdjPlane.hash: the plane and its version at the last telemetry, and the hash of a settled version. */
  private planeSeen: { plane: GraphicsPlaneReaderLike; version: number; hash: string | null } | null = null;
  /** A BD-J First Play's worker, booting while the disc opens, until enterBdj adopts it. */
  private earlyBdj: EarlyBdj | null = null;
  /**
   * Stopped BD-J workers still saving their storage scopes: a new worker's boot waits for them, so it loads what they
   * saved (the same disc reopened, or BD-J entered again).
   */
  private bdjSaving: Promise<void> = Promise.resolve();
  /** When the open command for this disc arrived (nowMs), and BD-J start-up times since then (telemetry `bdj`). */
  private openedAtMs = 0;
  private bdjStartup: { bootMs: number | null; firstPlaylistMs: number | null; firstFrameMs: number | null } | null = null;
  /** Keys and taps sent to BD-J menus, until their plane change is presented (telemetry `bdj.inputLatencyMs`). */
  private bdjLatency: InputLatencyLike | null;
  private unsubscribePg: (() => void) | null = null;
  /** The PG track list last sent in a 'subtitles' event ('' forces the next one). */
  private sentPgTracks = '';
  /** The TextST user style chosen for the open disc (selectTextStStyle), or null for the disc's own. */
  private textStStyle: number | null = null;
  /** FreeType for TextST, loaded on the first TextST selection; a failed load stays failed. */
  private freeType: Promise<FreeType> | null = null;
  /** The user's subtitle set; it belongs to the open disc (kept across playlists, dropped with the disc). */
  private textTrack: TextTrack | null = null;
  /** The open encoded episode's own subtitles; null for a disc. */
  private encodeSubs: EncodeSubs | null = null;
  private textOn = false;
  private textScale = 1;
  /** Bumped by every subtitle load and by closing the disc: a load that finds it changed is dropped. */
  private textLoadGeneration = 0;
  private assDeps: Promise<AssDeps> | null = null;
  /** A subtitle setting changed: the next paint redraws even when no frame or plane changed. */
  private subtitlesDirty = false;
  /** Video shaders; created with the first set chosen and kept for the page (across discs). */
  private shaderStage: ShaderStage | null = null;
  /** The shader set changed: the next paint redraws the current frame even when nothing else changed. */
  private shadersDirty = false;
  /** The video under the BD-J plane was redrawn without it (no playlist): the next paint draws the plane again. */
  private bdjDirty = false;
  /** The BD-J title's background still, under the video; cleared with the BD-J plane (stopBdj). None without BD-J. */
  private readonly background: BackgroundStillLike | null;
  /** The BD-J title's own sound clips (HSound) that may be sounding: stopped with the title (stopBdj). */
  private readonly bdjSoundKeys = new Set<number>();
  /** Where the BD-J title has the video drawn (null: the whole screen); forgotten with the BD-J plane (stopBdj). */
  private bdjVideoArea: VideoArea | null = null;
  /** The background still or the video's place changed: the next paint redraws the video. */
  private backgroundDirty = false;
  /**
   * Which path H.264 and HEVC video takes (setVideoPath): 'element' every stream the page plays, 'auto' HDR streams
   * only, 'canvas' none. The canvas until the host says otherwise: a host with no video element never answers a question.
   */
  private videoPath: VideoPath = 'canvas';
  /** The player settings every disc's registers start with (setDiscPreferences): `deps.playerSettings` until the page sends its own. */
  private playerSettings: PlayerSettings;
  /** A player's stream selection (`nav/stream-procedures.ts`); null with `deps.navigation` `'libbluray'`. */
  private readonly streamRules: StreamRules | null;
  /** Sessions whose first play item has started its subtitles: only that start is a playlist's start. */
  private readonly pgStartedSessions = new WeakSet<Session>();
  /** The clock block of the page's video element (attachVideoElement), written every tick; null with no element. */
  private clockWriter: ClockBlockWriter | null = null;
  /** Smooths the stepped audio clock into the line the clock block publishes. */
  private readonly clockLine = new ClockLine();
  /** The time the canvas path picks pictures by: the same line through the audio clock's steps (presentUs). */
  private readonly presentClock = new PresentationClock();
  /** The page's answers to whether its video element plays a codec, for the page's life, and the questions still open. */
  private readonly elementQueries: ElementCodecQueries;
  /** The element's presented and dropped frames, totals since its source opened (videoSync); telemetry on the element path. */
  private elementFrames = { presented: 0, dropped: 0, catchUps: 0 };
  /** The compositor went transparent for the element: the next paint clears the canvas even when nothing else changed. */
  private elementDirty = false;
  /** The last videoReset's generation (grows with every reset, across sessions). */
  private elementResets = 0;
  /** The page's video element failed on this disc: its playlists take the canvas path until another disc opens. */
  private elementOff = false;
  /** The page asked for the element path (preferElement): the disc's playlists take it as with 'element', until another disc opens. */
  private elementPreferred = false;
  /** The page wants the showing text as textCue events (setTextCues); the last text sent (undefined: none sent since it asked). */
  private textCuesOn = false;
  private lastCueText: string | null | undefined = undefined;
  /** Why the video element failed on this disc (telemetry's elementFailure); null while it hasn't. */
  private elementFailure: string | null = null;
  /** An HDR stream plays on the element path, as the last videoHdr event said. */
  private videoHdr = false;
  /** The page's HDR overlay canvas and its presenter (attachHdrCanvas); null until the page attached one. */
  private hdrOverlay: {
    readonly canvas: OffscreenCanvas;
    displayHdr: boolean;
    readonly gain: number;
    presenter: HdrOverlayPresenter | null;
    state: HdrOverlayTelemetry['presenter'];
    reason: string | null;
    /** Presenters lost so far: after the first, one more is made at the next chance (rebuild); after the second, none. */
    losses: number;
    /** A presenter lost once may be made again: set at the next HDR element session or when the page shows again. */
    rebuild: boolean;
    /** Time spent in present() on this thread, ms: the last, the sum and the largest, over `count` presents. */
    present: { last: number; sum: number; max: number; count: number };
  } | null = null;
  /** A shader set is chosen and shaders can run here (setVideoShaders): sessions take the canvas path, where the shaders run. */
  private shadersOn = false;

  /** The open disc's audio entries on a synchronous sub-path (syncSubPathAudio). */
  private syncAudio: { readonly disc: DiscModel; readonly entries: WeakSet<StreamEntry> } | null = null;

  constructor(private readonly deps: PlayerDeps) {
    this.playerSettings = deps.playerSettings ?? {};
    const settings = (): PlayerSettings => this.playerSettings;
    this.streamRules = deps.navigation === 'libbluray' ? null : {
      playableAudio: (entry) => (!entry.subPath || this.syncSubPathAudio(entry)) && PLAYABLE_AUDIO.has(entry.codingType),
      // coding type 0 is an HD DVD subtitle stream in a coding the player does not know
      playableSubtitle: (entry) => entry.codingType !== 0 && subtitlePlayable(entry, true),
      get subtitleDisplay() {
        return settings().subtitleDisplay ?? 'auto';
      },
    };
    this.clock = new MasterClock(deps.nowMs);
    this.elementQueries = new ElementCodecQueries((event) => deps.emit(event), (ms, fn) => (deps.setTimer ?? defaultSetTimer)(ms, fn));
    const bdj = deps.bdj;
    this.bdjLatency = bdj?.input.createInputLatency() ?? null;
    this.background = bdj
      ? bdj.createBackgroundStill({
          decode: bdj.decodeImage ?? (() => Promise.reject(new Error('this player has no image decoder'))),
          onChange: (still) => {
            this.compositor?.setBackground?.(still);
            this.backgroundDirty = true;
          },
          onError: (message) => this.deps.bdjLog?.(message, true),
          maxDecodedBytes: () => this.memory.bdjDecodedImageBytes,
        })
      : null;
  }

  /**
   * Once, at the engine worker's start: says whether this device can keep a read-ahead cache (readAheadCache), and
   * clears the caches over 24 hours old.
   */
  async startReadAheadCache(): Promise<void> {
    const root = this.deps.readAheadCacheRoot;
    let available = false;
    if (root) {
      try {
        await root();
        available = true;
        await ReadAheadCache.clearExpired(root, (this.deps.epochMs ?? Date.now)(), this.deps.readAheadCacheLocks);
      } catch {
        // no OPFS here (a private window): NAS discs read only the network
      }
    }
    this.deps.emit({ type: 'readAheadCache', available });
  }

  /**
   * Takes one command from the page. Commands run strictly one at a time, in arrival order, except the ones EngineCommand
   * marks as handled at once (they run now). The returned promise settles when the command has run; a failure is
   * reported as an `error` event, never as a rejection.
   */
  handle(cmd: EngineCommand): Promise<void> {
    // a read waiting for a fresh token holds up the queue, so the token cannot wait in it
    if (cmd.type === 'remoteToken') {
      this.remoteToken(cmd.token);
      return Promise.resolve();
    }
    // the page is going away (pagehide): the BD-J worker saves its storage at once, not behind queued commands
    if (cmd.type === 'flushSaves') {
      this.bdj?.session.flush();
      return Promise.resolve();
    }
    // a hidden page pauses the BD-J start-up timeout at once, whatever the queue holds: the timeout counts only the time the page is visible
    if (cmd.type === 'visibility') {
      this.pageHidden = cmd.hidden;
      if (this.visualizer) this.visualizerTickMs = null;
      // a loop waiting for an animation frame the hidden page won't give is ticked on a timer from now on
      const waiting = this.pendingTick;
      if (waiting && this.hiddenTicks()) (this.deps.setTimer ?? defaultSetTimer)(HIDDEN_TICK_MS, waiting);
      if (cmd.hidden && this.speedProbeRun) this.speedProbeRun.disturbed = true;
      if (cmd.hidden && this.stereoProbeRun) this.stereoProbeRun.disturbed = true;
      this.interlacedVideo?.settlePacing();
      this.session?.bob?.settle();
      this.bdj?.session.setHidden(cmd.hidden);
      if (!cmd.hidden) this.hdrMayRebuild();
      return Promise.resolve();
    }
    if (cmd.type === 'attachHdrCanvas' || cmd.type === 'setDisplayHdr') {
      this.hdrCommand(cmd);
      return Promise.resolve();
    }
    if (
      cmd.type === 'videoElementAnswer' ||
      cmd.type === 'videoBuffered' ||
      cmd.type === 'videoStalled' ||
      cmd.type === 'videoResumed' ||
      cmd.type === 'videoFrameShown' ||
      cmd.type === 'videoElementFailed' ||
      cmd.type === 'videoSync'
    ) {
      this.elementReport(cmd); // the element path's reports: not queued behind a slow open
      return Promise.resolve();
    }
    // a place is saved as the page hides: reading the registers can't wait in the queue behind an open
    if (cmd.type === 'readPlace') {
      this.deps.emit({ type: 'placeState', ...this.readPlace() });
      return Promise.resolve();
    }
    // test-only: the capture is taken as the asked picture is drawn, whatever the queue holds
    if (cmd.type === 'captureVideo') {
      if (this.deps.videoCapture) this.captureAtUs = cmd.atUs;
      return Promise.resolve();
    }
    // the decode speed probe runs on a decoder of its own, so it needn't wait behind the queue
    if (cmd.type === 'probeVideoDecoder') {
      this.probeSpeed();
      return Promise.resolve();
    }
    if (cmd.type === 'probeStereoDecoder') {
      this.probeStereoSpeed();
      return Promise.resolve();
    }
    // a bufferFirst open waits for its fill: cancelling can't wait in the queue behind it
    if (cmd.type === 'cancelBuffer') {
      const hold = this.openHold;
      if (hold) {
        // play now, with pauses: the disc opens at once and its fill goes on ahead of playback
        hold.cancelled = true;
        hold.release();
      } else {
        this.stopFill();
      }
      return Promise.resolve();
    }
    // a disc opening (buffering first, reading its metadata, or queued to) is dropped unopened by what comes after it
    if ((cmd.type === 'open' || cmd.type === 'openEncode' || cmd.type === 'close') && this.openHold) {
      this.openHold.abandoned = true;
      this.openHold.release();
      this.openHold = null;
      this.stopFill();
    }
    if (cmd.type === 'open' || cmd.type === 'openEncode') {
      const hold = openHold();
      this.holds.set(cmd, hold);
      this.openHold = hold;
    }
    this.queue = this.queue.then(() => this.run(cmd));
    return this.queue;
  }

  private async run(cmd: EngineCommand): Promise<void> {
    try {
      const scanning = this.scan !== null;
      if (scanning && SCAN_ENDED_BY.has(cmd.type)) this.endScan();
      if (this.slow && SLOW_ENDED_BY.has(cmd.type)) {
        this.endSlow();
        const s = this.session;
        if (s && (cmd.type === 'play' || cmd.type === 'pause' || cmd.type === 'frameStep')) {
          // the sound comes back with a re-read where the picture is: playing on for Play, held for Pause and a frame step
          if (cmd.type !== 'play') {
            this.pause();
            this.pausedHere = this.state === 'paused';
          }
          await this.pictureKept(() => this.startAt(this.clock.nowUs(), cmd.type === 'play', 'keep'));
          this.bdj?.host.setRate(cmd.type === 'play' ? RATE_NORMAL : RATE_PAUSED);
          if (cmd.type !== 'frameStep') return;
        }
      }
      if (scanning && cmd.type === 'pause') return; // Pause ends it on the picture on screen
      if (scanning && cmd.type === 'play') {
        // Play ends a fast forward or reverse and plays from the picture on screen, whatever the pause masks say
        await this.play();
        this.bdj?.host.setRate(RATE_NORMAL);
        return;
      }
      switch (cmd.type) {
        case 'open':
          await this.open(cmd.disc, cmd.bufferFirst, this.holds.get(cmd) ?? null, cmd.start ?? null);
          break;
        case 'openEncode':
          await this.openEncode(cmd.encode, cmd.startUs ?? 0, this.holds.get(cmd) ?? null);
          break;
        case 'remoteToken':
        case 'cancelBuffer':
        case 'flushSaves':
        case 'visibility':
        case 'readPlace':
        case 'captureVideo':
        case 'probeVideoDecoder':
        case 'probeStereoDecoder':
        case 'videoElementAnswer':
        case 'videoBuffered':
        case 'videoStalled':
        case 'videoResumed':
        case 'videoFrameShown':
        case 'videoElementFailed':
        case 'videoSync':
        case 'attachHdrCanvas':
        case 'setDisplayHdr':
          break; // handled at once
        case 'bufferAhead':
          await this.fill(cmd, false);
          break;
        case 'attachCanvas':
          this.compositor = this.deps.createCompositor(cmd.canvas);
          if (this.shaderStage) this.compositor.setShaderStage?.(this.shaderStage);
          this.compositorStereo = null; // the next paint tells the new compositor
          if (this.background?.current) this.compositor.setBackground?.(this.background.current);
          if (this.bdjVideoArea) this.compositor.setVideoArea?.(this.bdjVideoArea);
          this.hdrSync();
          this.startRenderLoop();
          break;
        case 'attachAudio':
          // a ring is not replaced under a playlist, whose writer and decoders are made for it
          if (this.ring && this.session) break;
          this.ring = new RingWriter(ringViews(cmd.ring));
          this.audioWriter = new AudioWriter(this.ring, this.deps.audioKernels, this.deps.audioMeter);
          if (this.visualizer) this.audioWriter.setTap(this.visualizerTap);
          this.audioWriter.setNightMode(this.nightMode);
          this.syncCapabilities();
          break;
        case 'resize':
          this.compositor?.resize(cmd.width, cmd.height);
          this.repaint();
          break;
        case 'playPlaylist':
          this.stopBdj();
          this.stopNavigator();
          this.heldRegs = null; // a raw pick runs under no title: a resumed title's registers are not its place's
          await this.playPlaylist(cmd.playlistId);
          break;
        case 'playTitle':
          if (this.titleEntryProhibited(cmd.title)) break;
          if (this.bdj) this.bdjPlayTitle(this.bdj, cmd.title);
          else if (!this.refused(cmd.title === 0 ? 'menuCall' : 'titleSearch')) this.playTitle(cmd.title);
          break;
        case 'menuCall':
          if (this.bdj) this.bdjPlayTitle(this.bdj, 0);
          else if (!this.refused('menuCall')) this.playTitle(0);
          break;
        case 'menuKey':
          this.menuKey(cmd.key, cmd.repeat === true, cmd.phase);
          break;
        case 'pointer':
          this.pointer(cmd.kind, cmd.x, cmd.y);
          break;
        case 'play':
          // a pause the player made itself is the player's to end; any other Play is the program's key where it asked for it
          if (!(this.state === 'paused' && this.pausedHere) && (await this.bdjTakesKey('play'))) break;
          // Play during a still releases it (Still Off); from a pause it is Pause Off, and releases a still held under it
          if (this.state === 'paused') {
            if (this.refused('pauseOff')) break;
            this.stillOff();
          } else if (this.stillOff()) break;
          await this.play();
          this.bdj?.host.setRate(RATE_NORMAL);
          break;
        case 'pause':
          if (cmd.system !== true && (await this.bdjTakesKey('pause'))) break;
          if (this.refused('pauseOn')) break;
          this.pause();
          this.pausedHere = this.state === 'paused';
          this.bdj?.host.setRate(RATE_PAUSED);
          break;
        case 'close':
          this.close();
          break;
        case 'setMemoryProfile':
          this.memory = MEMORY_PROFILES[cmd.profile];
          this.memoryName = cmd.profile;
          this.syncCapabilities();
          this.hdrSync(); // the largest HDR overlay layer follows the profile
          break;
        case 'setVideoPath':
          this.videoPath = cmd.path; // from the next session on
          break;
        case 'preferElement':
          if (cmd.on === false) await this.dropElementPreference();
          else await this.preferElement();
          break;
        case 'setTextCues':
          this.textCuesOn = cmd.on;
          this.lastCueText = undefined;
          break;
        case 'setDeinterlace':
          await this.setDeinterlace(cmd.mode);
          break;
        case 'setStereoOutput':
          await this.setStereoOutput(cmd.mode, cmd.decodable);
          break;
        case 'setDiscPreferences':
          this.playerSettings = cmd.settings; // from the next disc open on
          break;
        case 'attachVideoElement':
          await this.attachVideoElement(cmd.clock);
          break;
        case 'setVideoShaders':
          this.setVideoShaders(cmd.set);
          await this.followShaders(cmd.set !== null && this.shaderStage?.available === true);
          break;
        case 'seek':
          if (this.refused('timeSearch')) break;
          cmd = { ...cmd, timeUs: this.viewerSeekTarget(cmd.timeUs) };
          this.notifySeeked(cmd.timeUs);
          // ASS collision memory belongs to what was on screen before the seek
          for (const f of this.textTrack?.files ?? []) if (f.renderer instanceof AssRenderer) f.renderer.reset();
          for (const a of this.encodeSubs?.ass.values() ?? []) a.reset();
          // a stall that stepped interlaced video down to frame rate may have passed: the viewer's seek (or chapter skip,
          // skipChapter) tries field rate again; a disc program's own jumps don't
          this.session?.deinterlace?.video.returnToFieldRate();
          await this.startAt(cmd.timeUs, this.wantPlaying);
          break;
        case 'selectAngle':
          await this.selectAngle(cmd.angle);
          break;
        case 'setSecondaryVideo':
          if (await this.bdjTakesKey('secondaryVideo')) break;
          this.setSecondaryVideo(cmd.on);
          break;
        case 'setSecondaryAudio':
          if (await this.bdjTakesKey('secondaryAudio')) break;
          this.setSecondaryAudio(cmd.on);
          break;
        case 'setNightMode':
          this.nightMode = cmd.on;
          this.audioWriter?.setNightMode(cmd.on);
          break;
        case 'setVisualizer':
          this.setVisualizer(cmd.mode);
          break;
        case 'selectAudio':
          await this.selectAudio(cmd.index);
          break;
        case 'setLevel':
          await this.setLevel(cmd.disc, cmd.audio);
          break;
        case 'selectSubtitle':
          this.selectSubtitle(cmd.choice);
          break;
        case 'selectTextStStyle':
          this.textStStyle = cmd.index;
          this.pg?.selectTextStStyle(cmd.index);
          this.emitSubtitles();
          break;
        case 'addTextSubtitles':
          await this.addTextSubtitles(cmd.files, cmd.encoding, cmd.fonts ?? []);
          break;
        case 'addSubtitleFonts':
          await this.addSubtitleFonts(cmd.fonts);
          break;
        case 'removeTextSubtitle':
          this.dropTextTrack();
          this.textOn = false;
          this.subtitlesChanged();
          break;
        case 'setSubtitleStart':
          if (cmd.startUs === null || Number.isFinite(cmd.startUs)) this.textTrack?.renderer.set.setStart(cmd.file, cmd.startUs);
          this.subtitlesChanged();
          break;
        case 'setSubtitleOffset':
          if (Number.isFinite(cmd.ms)) this.textTrack?.renderer.set.setOffset(cmd.file, cmd.ms);
          this.subtitlesChanged();
          break;
        case 'setSubtitleScale':
          if (Number.isFinite(cmd.scale)) this.textScale = Math.max(MIN_TEXT_SCALE, Math.min(MAX_TEXT_SCALE, cmd.scale));
          this.subtitlesChanged();
          break;
        case 'nextChapter':
          if (await this.bdjTakesKey('next')) break;
          if (this.stillOff()) break; // Next during a still releases it
          if (this.refused('skipToNextPoint')) break;
          await this.skipChapter(1);
          break;
        case 'prevChapter':
          if (await this.bdjTakesKey('previous')) break;
          if (this.refused('skipBackToPreviousPoint')) break;
          await this.skipChapter(-1);
          break;
        case 'scan':
          await this.startScan(cmd.direction === 'forward' ? 1 : -1);
          break;
        case 'frameStep':
          await this.frameStep(cmd.back === true);
          break;
        case 'slow':
          await this.startSlow();
          break;
      }
    } catch (err) {
      this.fail(err);
    }
  }

  /**
   * One render tick (requestAnimationFrame in the worker; called directly by tests): updates playback state, advances
   * the navigator, picks and paints the frame for the clock, feeds the decoder, and sends `time` and `telemetry` events
   * when due.
   */
  tick(): void {
    this.publishClock();
    this.kickFill(false);
    this.navigator?.tick(this.clock.nowUs());
    this.syncProgramWait();
    if (this.bdj) {
      this.bdj.status.setTime45(this.titleTime45());
      this.updateBdjMenu(this.bdj);
    }
    const s = this.session;
    if (!s) {
      // a BD-J menu can show with no playlist playing
      if (this.bdj) {
        this.paint(null, this.clock.nowUs());
        this.maybeEmitTelemetry(null);
      }
      return;
    }
    this.updatePlayback(s);
    this.syncNavigator(s);
    this.syncAngles(s);
    const now = this.clock.nowUs();
    const showUs = this.presentUs();
    this.syncPip(s, showUs);
    this.syncSecondaryAudio(s);
    const frame = this.presenter.select(showUs, this.presentClock.running);
    this.scanTick(s, frame !== null);
    // the offset is measured against the audio clock itself, not the time the picture was picked by
    if (frame && this.state === 'playing') this.offsets.push(now - frame.timestamp);
    this.notePicturePacing(s, frame, showUs);
    // without a picture the first frame is the black one with the planes over it, composited once the playlist plays
    const blank = !this.hasPicture(s) && this.state === 'playing' && !s.blankComposited;
    if (blank) {
      s.blankComposited = true;
      this.bdjDirty = true; // paint composites it now, whether or not a plane changed
    }
    if (frame || blank) this.noteBdjFirstFrame(s);
    // subtitles keep to the picture on screen; the navigator, IG and the playlist's end keep to the clock
    const subtitlesUs = this.subtitleUs(showUs);
    this.pg?.tick(subtitlesUs);
    this.encodeSubs?.pgs?.control.tick(subtitlesUs);
    this.paint(frame, subtitlesUs);
    if (this.textCuesOn) this.sendTextCue(subtitlesUs);
    this.countSkipping(s, now);
    if (this.session === s) this.watchForPicture(s);
    this.feedDecoder(s); // presenting freed decoded-frame slots
    const last = this.presenter.current;
    // without a picture the playlist ends, as libbluray's does on EOF, once the reader is done and what it delivered
    // (audio, PG, IG, and the video read up to where its data ended) has played out, or at its duration if that is first;
    // on the element path, once the end of the last segment has played
    const endUs = s.element
      ? s.element.endUs + 100_000
      : s.decoder
        ? (last?.timestamp ?? 0) + 100_000
        : Math.min(s.timeline.durationUs, Math.max(s.deliveredEndUs + 100_000, s.readEndUs));
    if (this.state === 'playing' && !this.held && s.flushed && this.presenter.size === 0 && now >= endUs) {
      if (s.videoSpan.end < s.playItems.length) {
        // the items from here on have another video: the playlist goes on there, opened again for it
        if (!s.spanEnded) this.openVideoSpan(s, s.timeline.itemStartUs(s.videoSpan.end), true, false);
        return;
      }
      this.wantPlaying = false;
      this.ring?.setPlaying(false);
      this.clock.setRunning(false);
      // With a navigator or a BD-J title, its program decides what follows: the next playlist replaces the session
      if (s.owner === 'bdj') this.bdjListener?.playlistEnded();
      else this.navigator?.playlistEnded();
      if (this.session === s && !this.playNextTrack(s)) this.setState('ended');
    }
    if (this.session !== s) return; // the navigator replaced the session
    this.emitTime(Math.min(now, s.timeline.durationUs), false);
    this.maybeEmitTelemetry(s);
  }

  /**
   * Tells an interlaced session's pacing check what this tick did: the selected picture's lateness and the pictures
   * the presenter dropped since the last tick (`PacingMonitor` has the rule), or, on the CPU path, what it presented and
   * dropped (`FieldBob.notePresentation`), settling it while not playing or hidden. Progressive and woven sessions
   * report nothing.
   */
  private notePicturePacing(s: Session, frame: VideoFrame | Picture | null, nowUs: number): void {
    const dropped = this.presenter.dropped - this.pacingDropped;
    this.pacingDropped = this.presenter.dropped;
    const bob = s.bob;
    if (bob) {
      if (this.state !== 'playing' || this.held || this.pageHidden) {
        bob.settle();
        return;
      }
      const step = bob.step;
      bob.notePresentation(frame ? 1 : 0, dropped);
      if (bob.step !== step) this.deps.log?.(`The CPU deinterlacer can't keep up: ${bob.step === 'frame' ? 'one picture a frame' : 'frames drawn woven'} for this playlist`);
      return;
    }
    const video = s.deinterlace?.video;
    if (!video) return;
    const picture = frame && video.owns(frame) ? frame : null;
    video.observePacing({
      nowMs: this.deps.nowMs(),
      playing: this.state === 'playing' && !this.held,
      shownLateUs: picture ? nowUs - picture.timestamp : null,
      durationUs: picture?.duration ?? 16_683,
      dropped,
    });
  }

  /** Redraws the current picture at once: the video and every plane over it. */
  private repaint(): void {
    if (this.visualizer) this.drawVisualizer(false, true);
    else this.compositor?.drawVideo(this.drawable(this.presenter.current));
    this.drawPip();
    const pg = this.pgPlane();
    if (pg) this.compositor?.drawPg?.(pg);
    const text = this.activeText();
    if (text) this.compositor?.drawText?.(text, this.subtitleUs(this.presentUs()), this.textOptions());
    if (this.navigator?.igPlane) this.compositor?.drawIg?.(this.navigator.igPlane);
    if (this.bdj) this.compositor?.drawBdj?.(this.bdj.plane);
    this.presentOverlays();
  }

  /**
   * Draws the album's visualizer for the sound heard now: the analysis result for the ring frame the audio clock is at
   * (where the audio writer placed the samples of the clock's time), Score at the clock's time. Off draws the
   * background alone. A `presented` picture (a tick's, not a repaint's) paces the steps down under load by the
   * interval since the last one. Nothing is drawn when nothing it shows changed since the last draw (the mode, the
   * result, the step, and for Score the time), unless `force`. Returns whether it drew.
   */
  private drawVisualizer(presented: boolean, force: boolean): boolean {
    const v = this.visualizer;
    const c = this.compositor;
    if (!v || !c?.drawVisualizer) return false;
    if (presented) this.paceVisualizer(v);
    const nowUs = this.clock.nowUs();
    const frame = v.mode !== 'off' && this.audioWriter ? v.frameAt(this.audioWriter.frameAt(nowUs)) : null;
    // only Score moves with the time; Beam is its result alone, and off the background
    const drawn = `${v.mode} ${frame?.stamp ?? '-'} ${v.mode === 'score' ? nowUs : ''} ${v.pacer.step}`;
    if (!force && drawn === this.visualizerDrawn) return false;
    this.visualizerDrawn = drawn;
    c.drawVisualizer(v.mode, frame, nowUs / 1e6, v.pacer.step);
    return true;
  }

  /**
   * The next presented picture starts the intervals afresh after a seek, an area switch or a mode change: the interval
   * across it is not counted, and the pacer forgets the display's interval it had seen. (A pause, a wait or a hidden
   * page only leave out the interval across them: the display's rate is the same after.)
   */
  private restartPacing(): void {
    this.visualizerTickMs = null;
    this.visualizer?.pacer.resetInterval();
  }

  /** A picture is presented now: while playing, the interval since the last one tells the pacer whether it was late. */
  private paceVisualizer(v: AlbumVisualizer): void {
    if (this.state !== 'playing' || this.held) {
      this.visualizerTickMs = null;
      return;
    }
    const nowMs = this.deps.nowMs();
    if (this.visualizerTickMs !== null) v.pacer.note(nowMs - this.visualizerTickMs, nowMs);
    this.visualizerTickMs = nowMs;
  }

  /** The device's visualizer setting, applied at once to the album playing. Score starts its history afresh. */
  private setVisualizer(mode: VisualizerMode): void {
    this.visualizerMode = mode;
    const v = this.visualizer;
    if (!v || v.mode === mode) return;
    v.mode = mode;
    this.restartPacing();
    this.compositor?.clearVisualizer?.();
    this.repaint();
  }

  /** The album's sound analysed and Score's history are forgotten (a seek, an area switch): nothing old is drawn at the new place. */
  private clearVisualizer(): void {
    if (!this.visualizer) return;
    this.visualizer.clear();
    this.restartPacing();
    this.visualizerDrawn = null;
    this.compositor?.clearVisualizer?.();
  }

  /** Sends the showing text as plain text when it differs from what was sent last (setTextCues). */
  private sendTextCue(atUs: number): void {
    const lines = this.activeText()?.plainText?.(atUs, this.textOptions()) ?? [];
    const text = lines.length > 0 ? lines.join('\n') : null;
    if (text === this.lastCueText) return;
    this.lastCueText = text;
    this.deps.emit({ type: 'textCue', text });
  }

  /** The PG plane that shows: the disc's PG stream, or an encode's PGS track. */
  private pgPlane(): OverlayPlane | null {
    return this.pg?.plane ?? this.encodeSubs?.pgs?.control.plane ?? null;
  }

  /** The text that shows: the added subtitle files when picked, else an encode's ASS track that shows. */
  private activeText(): TextRendererLike | null {
    if (this.textOn && this.textTrack) return this.textTrack.renderer;
    const subs = this.encodeSubs;
    return subs ? (subs.ass.get(this.shownEncodeSubtitle(subs)) ?? null) : null;
  }

  /**
   * Video, then the PG plane, the text subtitles (at `subtitlesUs`), the IG plane and the BD-J plane. A change to any of them repaints the
   * video and everything over it (an overlay replaces pixels, it does not blend with what it covered). The BD-J plane
   * changes only when Java flushes (or opens or closes it), so a half-drawn menu never shows.
   */
  private paint(frame: VideoFrame | Picture | null, subtitlesUs: number): void {
    const nav = this.navigator;
    const pg = this.pgPlane();
    const ig = nav?.igPlane ?? null;
    const bdj = this.bdj?.plane ?? null;
    const bdjChanged = bdj !== null && (bdj.pending() || this.bdjDirty);
    this.bdjDirty = false;
    const text = this.compositor?.drawText ? this.activeText() : null;
    const textOpts = this.textOptions();
    const pgChanged = pg !== null && pg.dirty() !== null;
    const igChanged = ig !== null && ig.dirty() !== null;
    const textChanged = this.subtitlesDirty || (text !== null && text.changed(subtitlesUs, textOpts));
    this.subtitlesDirty = false;
    const current = this.presenter.current;
    const stereo = this.compositorStereoMode();
    if (stereo !== this.compositorStereo) {
      this.compositorStereo = stereo;
      this.compositor?.setStereoMode?.(stereo);
      this.shadersDirty = true; // the picture on screen is drawn again the new way, paused or not
    }
    const changed = pgChanged || igChanged || textChanged || bdjChanged || this.shadersDirty || this.backgroundDirty || this.elementDirty || this.pipDirty || this.compositor?.secondaryDirty?.() === true;
    this.pipDirty = false;
    this.shadersDirty = false;
    this.backgroundDirty = false;
    this.elementDirty = false;
    // an album has no picture: its visualizer takes the picture's place at every frame (none while the page is hidden)
    let visualized = false;
    if (this.visualizer) {
      if (this.pageHidden) {
        this.visualizerTickMs = null;
        return;
      }
      // a plane that changed is drawn over a fresh picture
      visualized = this.drawVisualizer(true, changed);
    } else if (frame) this.compositor?.drawVideo(this.drawable(frame));
    else if (changed) this.compositor?.drawVideo(this.drawable(current));
    if (!(frame || changed || visualized)) return;
    this.drawPip();
    // an empty plane needs no per-frame draw
    if (pg && (pg.hasContent || pgChanged)) {
      this.compositor?.setPgOffset?.(this.pgDepth(subtitlesUs));
      if (this.compositor?.drawPg) this.compositor.drawPg(pg);
      else pg.takeDirty();
    }
    if (text) this.compositor?.drawText?.(text, subtitlesUs, textOpts);
    if (ig && (ig.hasContent || igChanged)) {
      if (this.compositor?.drawIg) this.compositor.drawIg(ig);
      else ig.takeDirty();
    }
    if (igChanged && nav) this.igDraws = nav.takeDrawCount();
    if (bdj && (bdjChanged || bdj.visible())) {
      const copied = bdj.copiedVersion();
      this.compositor?.drawBdj?.(bdj);
      // this frame shows what its copy took, which may be a flush that landed after bdjChanged was computed: Java
      // flushes on the BD-J worker's thread (a copy that waited for the writer took nothing, and answers nothing)
      if (bdj.copiedVersion() !== copied) this.bdjLatency?.presented(this.deps.nowMs(), bdj.copiedVersion());
    }
    this.presentOverlays();
  }

  /**
   * What the compositor draws for a presented frame: a decoded frame as it is, a deinterlaced picture drawn by the
   * deinterlacer (paused or held, the same picture as it was shown). Null when the deinterlacer's GPU fails: the session goes on
   * with woven frames.
   */
  private drawable(frame: VideoFrame | Picture | null): VideoFrame | DrawnPicture | null {
    const video = this.interlacedVideo;
    if (!frame || !video?.owns(frame)) {
      if (frame) this.capture(frame as VideoFrame, frame.timestamp, false);
      return frame as VideoFrame | null;
    }
    const drawn = video.render(frame);
    if (!drawn && this.session?.deinterlace?.video === video) this.deinterlaceFailed(this.session);
    if (drawn) this.capture(drawn.image, frame.timestamp, true);
    return drawn;
  }

  /** Answers a waiting captureVideo (test-only) with this picture when it is the first drawn at or after the asked time. */
  private capture(image: VideoFrame | ImageBitmap, timestampUs: number, deinterlaced: boolean): void {
    if (this.captureAtUs === null || timestampUs < this.captureAtUs) return;
    this.captureAtUs = null;
    const width = 'displayWidth' in image ? image.displayWidth : image.width;
    const height = 'displayWidth' in image ? image.displayHeight : image.height;
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(image, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    this.deps.emit({ type: 'videoCapture', timestampUs, width, height, rgba, deinterlaced }, [rgba.buffer]);
  }

  /**
   * The device's deinterlacing setting: `auto` deinterlaces interlaced video, `off` draws its frames woven. Applied at
   * once: an interlaced playlist playing on the canvas opens again at the same time the other way.
   */
  async setDeinterlace(setting: DeinterlaceSetting): Promise<void> {
    if (setting === this.deinterlaceSetting) return;
    this.deinterlaceSetting = setting;
    const s = this.session;
    const disc = this.disc;
    if (!s || !disc || !s.interlaced || !s.decoder || this.state === 'error') return;
    await this.restart(disc, this.restartPoint(s));
  }

  /** Whether a 3D playlist is to be played in 3D: a 3D output is chosen, the device decodes pairs in time and has the decoder. */
  private get stereoWanted(): boolean {
    return this.stereoMode !== 'off' && this.stereoDecodable && this.stereoDisabled === null && this.deps.videoWasm?.mvcWasmUrl !== undefined;
  }

  /**
   * The device's 3D output (the setStereoOutput command). A change between 3D modes is a change of drawing; turning
   * 3D on or off reopens a playing 3D playlist at the same time, with or without its second view, and the open disc's
   * capability registers follow. A 3D disc playing a 2D playlist it chose when it started is told nothing new by this:
   * the `stereo-restart` notice says it must be started again.
   */
  async setStereoOutput(mode: StereoMode, decodable: boolean): Promise<void> {
    const was = this.stereoWanted;
    const first = this.stereoMode === 'off' && mode !== 'off';
    if (first) {
      this.stereoNotices.clear();
      this.stereoDisabled = null;
    }
    this.stereoMode = mode;
    this.stereoDecodable = decodable;
    this.shadersDirty = true; // the picture on screen is drawn again the new way, paused or not
    const wanted = this.stereoWanted;
    if (wanted !== was) this.syncCapabilities();
    const s = this.session;
    const disc = this.disc;
    if (!s || !disc || this.state === 'error') return;
    const playlist3d = s.stereo !== undefined;
    if (!playlist3d) {
      const index = disc.index;
      if (first && wanted && index && index.version[1] === '2' && index.version < '0300' && index.appInfo.contentExistFlag) {
        this.notice('stereo-restart', 'This disc chose its 2D film when it started. Start the disc again to watch it in 3D.');
      }
      return;
    }
    if (mode !== 'off' && !wanted) this.stereoNotice('stereo-slow', STEREO_SLOW_MESSAGE);
    if ((s.stereo!.on && !wanted) || (!s.stereo!.on && wanted && !s.stereo!.failed)) await this.restart(disc, this.restartPoint(s));
  }

  /**
   * The 3D decoder of the session can't show the film (`slow`: it fell behind for good; `failed`: it could not load,
   * broke on the stream, or gave no picture): the disc's 3D playlists play in 2D until 3D is next turned on, with one
   * notice, and the session opens again where it is, through the command queue as the other fallbacks do.
   */
  private stereoBreak(s: Session, why: 'slow' | 'failed', reason: string): void {
    const st = s.stereo;
    if (!st || this.session !== s) return;
    this.deps.log?.(`3D: ${reason}`);
    this.stereoDisabled = why;
    st.on = false;
    st.failed = why === 'failed';
    this.syncCapabilities();
    if (why === 'failed') this.stereoNotice('stereo-failed', STEREO_FAILED_MESSAGE);
    else this.stereoNotice('stereo-slow', STEREO_SLOW_MESSAGE);
    const disc = this.disc;
    this.enqueue(async () => {
      if (this.session === s && this.disc === disc && disc && this.state !== 'error') await this.restart(disc, this.restartPoint(s));
    });
  }

  /**
   * The 3D mode the compositor draws with: the chosen one while a 3D Blu-ray is open and its video is on the canvas
   * (its 2D playlists and menus then show whole in each eye's half, flat on a 3D display), `off` otherwise. A 2D disc
   * is never split, and neither is video in the page's element, over which overlays alone would be.
   */
  private compositorStereoMode(): StereoMode {
    const disc = this.disc;
    const index = disc?.index;
    const disc3d = disc?.format === 'bdmv' && index !== undefined && index.version[1] === '2' && index.version < '0300' && index.appInfo.contentExistFlag;
    if (!disc3d || this.session?.element) return 'off';
    return this.stereoMode;
  }

  /** A 3D notice, once for the open disc until 3D is turned on again. */
  private stereoNotice(code: NoticeCode, message: string): void {
    if (this.stereoNotices.has(code)) return;
    this.stereoNotices.add(code);
    this.notice(code, message);
  }

  /**
   * How far in front of the screen the subtitle on screen sits at `timeUs`, in pixels of a 1920-wide plane: the offset
   * the 3D disc gives the selected PG stream's offset sequence for that picture, 0 when the playlist is not playing in
   * 3D or names no sequence for the stream.
   */
  private pgDepth(timeUs: number): number {
    const s = this.session;
    const st = s?.stereo;
    if (!s || !st?.on) return 0;
    const pid = this.pg?.pid ?? null;
    if (pid === null) return 0;
    const item = s.timeline.locate(timeUs).item.index;
    const stream = s.playItems[item]?.stn.pg.findIndex((e) => e.pid === pid) ?? -1;
    const sequence = stream >= 0 ? (st.pgSequences[item]?.[stream] ?? null) : null;
    return st.offsets.at(timeUs, sequence);
  }

  /** Telemetry's 3D field for the playing session. */
  private stereoTelemetry(s: Session | null): StereoTelemetry | null {
    if (!s) return null;
    const st = s.stereo;
    const playing = st?.on === true;
    const decoder = s.decoder;
    return {
      mode: this.stereoMode,
      playing,
      pairs: st?.pairs ?? 0,
      decodeMs: playing && decoder instanceof WasmVideoDecoder ? decoder.decodeMs : null,
      off: playing ? null : this.stereoMode === 'off' ? 'setting' : !st ? 'not-3d' : st.failed ? 'failed' : 'slow',
    };
  }

  /** The second view of the session's 3D playlist can't be read or decoded: said once, and the playlist goes on in 2D. */
  private stereoFailed(s: Session, reason: string): void {
    const st = s.stereo;
    if (!st || st.failed) return;
    st.failed = true;
    st.on = false;
    this.deps.log?.(`3D: ${reason}`);
    this.stereoNotice('stereo-failed', STEREO_FAILED_MESSAGE);
  }

  /** Telemetry's deinterlacing field: null unless the playing session is interlaced. */
  private deinterlaceTelemetry(s: Session | null): DeinterlaceTelemetry | null {
    if (!s?.interlaced) return null;
    const { setting, woven, stats, cpu } = this.deinterlaceState;
    return { setting, woven, stats, cpu, cpuStep: s.bob?.step ?? null };
  }

  /**
   * The deinterlacing state: the setting, why the playing interlaced video is drawn woven (null when it isn't), the
   * deinterlacer's stats while it runs, and the software WebGL renderer whose device makes fields whole on the CPU
   * instead (null otherwise).
   */
  get deinterlaceState(): { readonly setting: DeinterlaceSetting; readonly woven: string | null; readonly stats: DeinterlaceStats | null; readonly cpu: string | null } {
    const s = this.session;
    const d = s?.deinterlace;
    return { setting: this.deinterlaceSetting, woven: this.deinterlaceWoven, stats: d ? d.video.stats : null, cpu: s?.bob ? (this.softwareRenderer ?? null) : null };
  }

  /**
   * An interlaced session starts: its frames go to the deinterlacer, unless the setting is off, WebGL draws in software
   * or there is no GPU backend (no WebGL2), when they are drawn woven and `deinterlaceWoven` says why.
   */
  private startDeinterlace(s: Session): SessionDeinterlace | null {
    if (this.deinterlaceSetting === 'off') {
      this.deinterlaceWoven = WOVEN_OFF;
      return null;
    }
    // a software renderer can't keep up with the GPU deinterlacer (about 400 ms behind the audio, measured): the
    // session makes its fields whole on the CPU instead (FieldBob; deinterlaceWoven stays null)
    if (this.softwareRenderer === undefined) this.softwareRenderer = (this.deps.webglSoftwareRenderer ?? webglSoftwareRenderer)();
    if (this.softwareRenderer !== null) return null;
    let video = this.interlacedVideo;
    if (video && video.ringSize !== this.memory.deinterlaceRing) {
      video.dispose(); // the memory profile changed
      video = null;
    }
    if (!video) {
      video = new InterlacedVideo({
        createBackend: this.deps.createDeinterlaceBackend ?? createGlDeinterlaceBackend,
        ringSize: this.memory.deinterlaceRing,
        onPictures: (pictures) => this.onPictures(pictures),
      });
      this.interlacedVideo = video;
    }
    const [width, height] = INTERLACED_SIZE[s.videoFormat] ?? [1920, 1080];
    const frameDurationUs = 1e6 / (frameRateOf(s.videoRate) ?? 30_000 / 1001);
    if (!video.start(width, height, frameDurationUs)) {
      this.deinterlaceWoven = WOVEN_NO_WEBGL2;
      return null;
    }
    return { video, frameDurationUs, item: -1, sized: false };
  }

  /** The deinterlacer's pictures go to the presenter while their session plays. */
  private onPictures(pictures: readonly Picture[]): void {
    const current = this.session?.deinterlace?.video === this.interlacedVideo;
    for (const p of pictures) {
      if (current) this.presenter.push(p);
      else p.close();
    }
  }

  /**
   * A decoded interlaced frame of the session goes to the deinterlacer; a frame of a new play item starts a new stream,
   * and a frame of another size than the ring's starts the ring again at its size.
   */
  private onFieldInput(s: Session, input: FieldInput): void {
    const d = s.deinterlace;
    if (this.session !== s || !d) return;
    this.codedWidth = input.planes.width;
    const size = d.video.frameSize;
    if (size?.width !== input.planes.width || size?.height !== input.planes.height) {
      // The first frame is another size than its format's (1440x1080), or a sequence header changed the size (a play
      // item of another format, or within one): the backend is made again for it. The old size's pictures not yet shown
      // can't be drawn on the new one, so they go.
      if (!d.video.start(input.planes.width, input.planes.height, d.frameDurationUs)) {
        this.deinterlaceFailed(s, WOVEN_NO_WEBGL2);
        return;
      }
      if (d.sized) {
        this.presenter.clear();
        d.item = -1;
      }
    }
    d.sized = true;
    const item = s.timeline.locate(input.timestampUs).item.index;
    if (d.item >= 0 && item !== d.item) {
      // a new play item: the frames before it become pictures, and the detector starts over (a failure shows at the push)
      d.video.flush().catch(() => undefined);
    }
    d.item = item;
    if (!d.video.push(input)) {
      this.deinterlaceFailed(s);
      return;
    }
    // a still ended by a sequence end (a DVD menu's one picture under its sound): no frame follows to finish its fields
    if (input.endsSequence) d.video.flush().catch(() => undefined);
  }

  /** A decoded interlaced frame of a session that makes its fields whole on the CPU: its pictures go to the presenter. */
  private onBobInput(s: Session, bob: FieldBob, input: FieldInput): void {
    if (this.session !== s) return;
    this.codedWidth = input.planes.width;
    let pictures: VideoFrame[];
    try {
      pictures = bob.pictures(input);
    } catch (err) {
      this.deinterlaceFailed(s, `The CPU deinterlacer stopped: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const p of pictures) this.presenter.push(p);
  }

  /**
   * The deinterlacer can't go on (its GPU failed, none could be made for the stream's size, the CPU one failed, or the
   * browser decodes to a pixel format it can't read): the session's frames are drawn woven from now on, reread from the
   * current time, and `deinterlaceWoven` says why.
   */
  private deinterlaceFailed(s: Session, reason?: string): void {
    const d = s.deinterlace;
    if (!d && !s.bob) return;
    this.deinterlaceWoven = reason ?? `The deinterlacer stopped: ${d?.video.error?.message ?? 'unknown error'}`;
    this.deps.log?.(`Deinterlacing off for this playlist: ${this.deinterlaceWoven}`);
    s.deinterlace = null;
    s.bob = null;
    d?.video.reset();
    if (s.decoder) s.decoder.onFieldInput = null;
    this.enqueue(async () => {
      if (this.session === s && this.state !== 'error') await this.startAt(this.clock.nowUs(), this.wantPlaying, 'keep');
    });
  }

  /**
   * A frame of the session was presented (by the canvas, or by the video element as the page reports its first): under a
   * BD-J title, the first one after Java's first playlist is the start-up's first frame.
   */
  private noteBdjFirstFrame(s: Session): void {
    const startup = this.bdjStartup;
    if (s.owner === 'bdj' && startup && startup.firstPlaylistMs !== null && startup.firstFrameMs === null) startup.firstFrameMs = this.sinceOpenMs();
  }

  private setVideoShaders(set: ShaderSetData | null): void {
    if (!this.shaderStage) {
      if (!set) {
        this.deps.emit({ type: 'shaderStatus', state: 'off', set: null, error: null });
        return;
      }
      let backend: ShaderBackend | string | undefined;
      try {
        backend = this.deps.createShaderBackend?.({ lost: () => this.shaderStage?.contextLost(), restored: () => this.shaderStage?.contextRestored() });
      } catch {
        backend = UNAVAILABLE; // e.g. OffscreenCanvas or getContext throwing: report unavailable rather than failing playback
      }
      this.shaderStage = new ShaderStage(
        backend ?? NO_SHADER_BACKEND_MESSAGE,
        (status) => this.deps.emit({ type: 'shaderStatus', ...status }),
        () => {
          this.shadersDirty = true;
        },
      );
      this.compositor?.setShaderStage?.(this.shaderStage);
    }
    this.shaderStage.setSet(set);
  }

  /**
   * A shader set turned on or off (`on`: a set is chosen and the stage can run it; where shaders are unavailable a set
   * changes nothing about the path): shaders run on the canvas path only, so a playlist playing on the element path opens
   * again at the same time on the canvas, and one kept on the canvas for the shaders alone opens again on the element
   * path (unless the page has already said it can't play the stream). Either reopen is the one a quality level switch
   * makes, and shows no notice. As at any playlist start, the picture is gone until the new path's first frame, so a
   * BD-J background still shows in that moment.
   */
  private async followShaders(on: boolean): Promise<void> {
    const was = this.shadersOn;
    this.shadersOn = on;
    const s = this.session;
    const disc = this.disc;
    if (was === on || !s || !disc || s.encode || this.state === 'error') return;
    const held = s.shaderHeldQuery;
    const reopen = on ? s.element !== null && !s.canvasRefused : held !== null && this.videoPath !== 'canvas' && !this.elementOff && this.elementQueries.cached(held) !== false;
    if (reopen) await this.restart(disc, this.restartPoint(s));
  }

  /**
   * The page wants the playing playlist on the element path (preferElement): one on the canvas that the element path can
   * carry opens again at the same time there, as a shader set's reopen does (no notice), and the disc's later playlists
   * take the element path too. Answered by elementPreference.
   */
  private async preferElement(): Promise<void> {
    const unavailable = (reason: ElementPreferenceReason): void => this.deps.emit({ type: 'elementPreference', outcome: 'unavailable', reason });
    const s = this.session;
    const disc = this.disc;
    if (!s || !disc || this.state === 'error') return unavailable('no-playlist');
    if (s.element) {
      this.deps.emit({ type: 'elementPreference', outcome: 'element' });
      return;
    }
    if (s.encode) return unavailable('encode');
    if (this.videoPath === 'canvas') return unavailable('canvas');
    if (s.videoCodingType !== CodingType.AVC && s.videoCodingType !== CodingType.HEVC) return unavailable('codec');
    if (this.elementOff) return unavailable('element-failed');
    if (this.shadersOn) return unavailable('shaders');
    if (!this.clockWriter) return unavailable('no-element');
    if (s.elementQuery?.answer === false) return unavailable('refused');
    this.elementPreferred = true;
    this.deps.emit({ type: 'elementPreference', outcome: 'reopening' });
    await this.restart(disc, this.restartPoint(s));
  }

  /**
   * The page no longer wants the element path (preferElement off: Picture in Picture or the video's own fullscreen
   * ended): the disc's playlists take the path the video output setting picks again, and one on the element path only
   * for the preference opens again at the same time on the canvas, where an interlaced stream is deinterlaced again.
   */
  private async dropElementPreference(): Promise<void> {
    if (!this.elementPreferred) return;
    this.elementPreferred = false;
    const s = this.session;
    const disc = this.disc;
    if (s && disc && s.element && s.byPreference && this.state !== 'error') await this.restart(disc, this.restartPoint(s));
  }

  /**
   * Ticks at every frame (requestFrame). A hidden page gets no animation frames, yet the system may still show the page's
   * video element (Picture in Picture): while the page is hidden and no canvas decoder draws, the loop ticks on a timer
   * instead (HIDDEN_TICK_MS), so a playlist's end is still acted on and the element's text cues still change. Each wait
   * runs its tick once, whichever of the frame and the timer comes first.
   */
  private startRenderLoop(): void {
    if (this.renderLoopStarted) return;
    this.renderLoopStarted = true;
    const schedule = (): void => {
      let done = false;
      const run = (): void => {
        if (done) return;
        done = true;
        this.pendingTick = null;
        try {
          this.tick();
        } catch (err) {
          if (this.state !== 'error') this.fail(err); // report once; the loop keeps running so recovery stays possible
        } finally {
          schedule();
        }
      };
      this.pendingTick = run;
      if (this.hiddenTicks()) (this.deps.setTimer ?? defaultSetTimer)(HIDDEN_TICK_MS, run);
      else this.deps.requestFrame(run);
    };
    schedule();
  }

  /**
   * Whether the render loop ticks on a timer: the page is hidden, unless the playlist is drawn on the canvas, which no one
   * sees then (it keeps to animation frames, as before, so the deinterlacer's pacing isn't judged on timer ticks). Between
   * playlists, and while a new one's path is still being chosen, the timer goes on, so the next playlist's element gets
   * the clock and its end is acted on.
   */
  private hiddenTicks(): boolean {
    return this.pageHidden && this.session?.decoder == null;
  }

  private async open(spec: DiscSpec, bufferFirst: BufferRequest | undefined, hold: OpenHold | null, start: StartPoint | null): Promise<void> {
    try {
      if (hold?.abandoned) {
        // dropped while queued: the disc that was open stays as it was until the command that dropped it
        if (spec.kind === 'remote') spec.fetchPort?.close();
        if (spec.kind === 'remote' && spec.fetchPort) this.deps.emit({ type: 'fetchPortClosed' });
        return;
      }
      await this.openDisc(spec, bufferFirst, hold, start);
    } finally {
      if (this.openHold === hold) this.openHold = null;
    }
  }

  /** `start`: the disc opens there, with no First Play and no BD-J (openAt). */
  private async openDisc(spec: DiscSpec, bufferFirst: BufferRequest | undefined, hold: OpenHold | null, start: StartPoint | null): Promise<void> {
    this.openedAtMs = this.deps.nowMs();
    this.elementOff = false;
    this.elementPreferred = false;
    this.elementFailure = null;
    this.bdjStartup = null;
    this.bdjLatency = this.deps.bdj?.input.createInputLatency() ?? null;
    this.bdjTapsIgnored = 0;
    this.noPictureNotice = 'unsent';
    this.videoWasmFailed = false;
    this.stereoNotices.clear();
    this.stereoDisabled = null;
    this.videoWasmFailure = null;
    this.missingAudioLogged = new Set();
    this.levelAudioAsked = null;
    this.bdjStorageNotice = false;
    this.bdjVerifyNotice = false;
    this.bdjVerifyRejected = 0;
    this.subtitleMemoryNotice = false;
    this.stopBdj();
    this.dropEarlyBdj();
    this.stopNavigator();
    this.teardownSession();
    this.dropRemote();
    this.dropEncode();
    this.setState('loading');
    const source = this.createSource(spec);
    // the class library loads, and a BD-J First Play's worker boots, while the disc opens, so BD-J's start-up overlaps reading the disc
    // (not while it buffers first: the disc's First Play waits for that; nor when it opens at a place, with BD-J off)
    const early = this.bdjSupported && !bufferFirst && !start ? await this.startEarlyBdj(source) : null;
    let disc: DiscModel;
    try {
      disc = await openDisc(source);
    } catch (err) {
      this.dropEarlyBdj();
      this.dropRemote(); // its read-ahead would otherwise go on fetching
      if (hold?.abandoned) return; // closed meanwhile: nobody waits for this open's error
      throw err;
    }
    this.source = source;
    this.disc = disc;
    if (bufferFirst && hold && !hold.abandoned) {
      // the fill goes on ahead of playback for as long as the disc is open; the open waits for its target
      const fill = await this.fill(bufferFirst, true);
      if (fill && !hold.cancelled) await Promise.race([fill.reached, hold.released]);
    }
    if (hold?.abandoned) return this.dropUnopened();
    this.soundsPlayed = 0;
    if (disc.usesBdj) this.loadClassLibrary();
    this.bdjDiscId = disc.usesBdj ? ((await readBdid(source))?.discId ?? null) : null;
    if (hold?.abandoned) return this.dropUnopened();
    const pgRegs = new RegisterFile();
    this.pgRegs = pgRegs;
    this.initRegs(pgRegs, disc.index);
    // a DVD's navigator plays on these registers: its PSR1 then picks the audio as a program's does (onPsrEvent)
    pgRegs.onPsrEvent((e) => this.onPsrEvent(e, pgRegs));
    this.bindPg(pgRegs);
    this.resetTextSubtitles();
    this.emitSubtitles();
    this.deps.emit({ type: 'titles', playlists: disc.summaries, usesBdj: disc.usesBdj, bdjSupported: this.bdjSupported, bdjMissing: this.bdjMissing, warnings: disc.warnings, ...(disc.sacd ? { albumTitle: disc.sacd.albumTitle } : {}) });
    if (disc.movieObjects) this.emitIndexTitles(disc);
    // a DVD's menus: the Top Menu and Pop-up keys call its title and root menus; its titles stay in the playlist list
    else if (disc.format === 'dvd' && disc.dvd) this.deps.emit({ type: 'indexTitles', titles: [], hasTopMenu: dvdHasMenu(disc.dvd) });
    // an HD DVD's menus are programs this player does not run: its titles are picked from the list, which the notice
    // explains (a disc opened at a saved place plays at once, with no list to explain)
    else if (disc.format === 'hddvd' && !start) this.notice('hddvd-menu', HDDVD_MENU_MESSAGE);
    // a Video CD with playback control has menus this player does not run: its tracks are picked from the list
    else if (disc.vcd?.playbackControl && !start) this.notice('vcd-menu', VCD_MENU_MESSAGE);
    if (disc.sounds) this.deps.emit({ type: 'soundEffects', clips: disc.sounds.clips.map((c) => ({ channels: c.channels, samples: c.samples })) });
    if (disc.usesBdj && !this.bdjSupported) this.notice('bdj', this.bdjUnsupported('disc'));
    if (start) {
      await this.openAt(disc, start); // no early BD-J worker was started for it
      return;
    }
    // bdjActive goes out before 'idle', so the UI never shows the picker in between
    const bdjFirstPlay = disc.index.firstPlay.kind === 'bdj' && this.bdjSupported;
    if (bdjFirstPlay) this.enterBdj(TITLE_FIRST_PLAY, null, early);
    else this.dropEarlyBdj();
    this.setState('idle');
    if (!bdjFirstPlay && disc.movieObjects && disc.index.firstPlay.kind === 'hdmv') {
      this.navigator = this.createNavigator(disc);
      this.navigator.start();
    } else if (disc.format === 'dvd' && disc.dvd) {
      // a DVD starts at its first-play PGC, which usually goes to its menu
      const nav = this.createDvdNavigator(disc);
      this.navigator = nav;
      nav.start();
    }
  }

  /**
   * Opens an encoded episode in place of the open disc: its Matroska file is read through a NAS source like a disc's
   * (the same transport, token refresh and fetch port; no read-ahead cache), then plays from `startUs`. Like a disc's
   * open it holds an OpenHold: one dropped while queued (another open, an openEncode or a close came after it) opens
   * nothing, and one dropped while its file opens stops there, leaving what came after it to replace the player's state.
   */
  private async openEncode(spec: EncodeSpec, startUs: number, hold: OpenHold | null): Promise<void> {
    try {
      if (hold?.abandoned) {
        spec.fetchPort?.close();
        if (spec.fetchPort) this.deps.emit({ type: 'fetchPortClosed' });
        return;
      }
      this.openedAtMs = this.deps.nowMs();
      this.elementOff = false;
      this.elementPreferred = false;
      this.elementFailure = null;
      this.bdjStartup = null;
      this.noPictureNotice = 'unsent';
      this.videoWasmFailed = false;
      this.videoWasmFailure = null;
      this.missingAudioLogged = new Set();
      this.levelAudioAsked = null;
      this.bdjStorageNotice = false;
      this.bdjVerifyNotice = false;
      this.bdjVerifyRejected = 0;
      this.subtitleMemoryNotice = false;
      this.stopBdj();
      this.dropEarlyBdj();
      this.stopNavigator();
      this.teardownSession();
      this.dropRemote();
      this.stopPg();
      this.pgRegs = null;
      this.source = null;
      this.disc = null;
      this.dropEncode();
      this.resetTextSubtitles();
      this.emitSubtitles();
      this.setState('loading');
      const { encodeId: _encodeId, ...remote } = spec;
      const source = this.createSource({ kind: 'remote', ...remote }, false);
      let file: MatroskaFile;
      try {
        file = await openEncodeFile(source, ENCODE_FILE);
      } catch (err) {
        this.dropRemote();
        if (hold?.abandoned) return; // superseded meanwhile: nobody waits for this open's error
        throw err;
      }
      if (hold?.abandoned) {
        this.dropRemote();
        return;
      }
      this.source = source;
      await this.playEncode(file, source.size(ENCODE_FILE), startUs);
    } finally {
      if (this.openHold === hold) this.openHold = null;
    }
  }

  /**
   * The encode's session: its AV1 track, its audio (the default track, else the first) and its subtitle tracks through
   * EncodePipeline, on a one-item timeline spanning the file. With audio the master clock follows the ring, as for a
   * disc; only an episode without playable audio runs on the wall clock.
   */
  private async playEncode(file: MatroskaFile, size: number, startUs: number): Promise<void> {
    ++this.openGeneration;
    this.teardownSession();
    const video = encodeVideoTrack(file);
    if (!video) {
      this.dropRemote(); // nothing will read it
      this.source = null;
      this.deps.emit({ type: 'error', code: 'no-video', message: 'This episode has no AV1 video track.', paths: [] });
      this.setState('error');
      return;
    }
    const item = encodePlayItem(Math.round(file.durationMs * 1000));
    const timeline = encodeTimeline(item);
    let t = Math.max(0, startUs);
    if (!(t < timeline.durationUs)) {
      this.deps.emit({ type: 'startFailed', reason: 'past-end' });
      t = 0;
    }
    this.navEndReported = null;
    this.releaseBdjStill();
    this.navNextMark = -1;
    this.navItem = 0;
    const api = this.deps.audioDecoderApi === undefined ? browserAudioDecoderApi : this.deps.audioDecoderApi;
    const audio = encodeAudioTracks(file, api !== null);
    const audioStream = defaultAudioStream(audio.tracks, audio.entries);
    const audioActive = audioStream !== null && this.ring !== null;
    if (audioStream !== null && !this.ring) this.notice('audio-disabled', 'Audio output is not available, so video will play without sound.');
    const subtitleTracks = encodeSubtitleTracks(file);
    const subs: EncodeSubs = {
      tracks: subtitleTracks,
      entries: subtitleTracks.map((x) => x.track),
      choice: defaultSubtitle(subtitleTracks.map((x) => x.track)),
      ass: new Map(subtitleTracks.flatMap((x, i) => (x.kind === 'ass' ? [[i + 1, new MkvAssTrack(x.track.codecPrivate!, x.track.defaultDurationNs !== undefined ? Number(x.track.defaultDurationNs) / 1e6 : undefined)] as const] : []))),
      pgs: null,
      fonts: null,
    };
    this.encodeSubs = subs;
    const decoder = new WebCodecsVideoDecoder(this.deps.videoCodecApi);
    const ref: { current: Session | null } = { current: null };
    const pipeline = new EncodePipeline(
      {
        file,
        videoTrack: video.number,
        path: ENCODE_FILE,
        size,
        durationUs: timeline.durationUs,
        audio: audio.entries.map((e) => ({ track: e.number, preRollUs: e.codecId === 'A_OPUS' ? opusTrackConfig(e).seekPreRollUs : 0 })),
        subtitleTracks: subtitleTracks.map((x) => x.track.number),
      },
      {
        video: (u) => {
          if (ref.current && u.inRange && u.ptsUs > ref.current.videoReadUs) ref.current.videoReadUs = u.ptsUs;
          if (ref.current) this.onVideoUnit(ref.current, u);
        },
        audio: (u) => {
          if (ref.current && u.ptsUs > ref.current.audioReadUs) ref.current.audioReadUs = u.ptsUs;
          if (ref.current) this.onAudioUnit(ref.current, u);
        },
        subtitle: (u) => {
          if (ref.current && ref.current === this.session) this.onEncodeSubtitle(subs, u);
        },
        isFull: () => ref.current !== null && this.isFull(ref.current),
        ended: () => {
          if (ref.current) this.onPipelineEnded(ref.current);
        },
        failed: (err) => {
          if (ref.current && ref.current === this.session) this.fail(err);
        },
      },
    );
    const session: Session = {
      playlistId: ENCODE_PLAYLIST_ID,
      angle: 0,
      angleCountSent: 0,
      pip: null,
      secondaryAudio: null,
      owner: 'user',
      timeline,
      chapters: encodeChapters(file),
      tracks: audio.tracks,
      audioOnly: false,
      videoCodingType: CODING_AV1,
      videoSpan: { start: 0, end: 1 },
      spanEnded: false,
      decoder,
      wasmSkip: null,
      pipeline,
      videoCodecPrivate: video.codecPrivate ?? null,
      encode: {
        entries: audio.entries,
        createDecoder: (stream) => createOpusDecoder(api, opusTrackConfig(audio.entries[stream - 1]!), () => this.deps.nowMs()),
      },
      playItems: [item],
      subPaths: [],
      audioStream,
      audioDecoders: new Map(),
      audioDecoderLoads: new Map(),
      audioErrorsInRow: 0,
      failedAudioTypes: new Set(),
      audioErrorDisabled: false,
      audioActive,
      decimator: null,
      resampler: null,
      videoState: 'unconfigured',
      pendingVideo: [],
      dropBeforeUs: 0,
      audioReadUs: -Infinity,
      videoReadUs: -Infinity,
      deliveredEndUs: -Infinity,
      readEndUs: -Infinity,
      blankComposited: false,
      eof: false,
      flushed: false,
      flushStarted: false,
      audioStalledBeat: null,
      audioRecoveryQueued: false,
      element: null,
      startedAtUs: 0,
      startClips: [],
      videoRate: 0,
      elementHdr: false,
      shaderHeldQuery: null,
      canvasRefused: false,
      byPreference: false,
      elementQuery: null,
      videoFormat: 0,
      interlaced: false,
      deinterlace: null,
      bob: null,
    };
    ref.current = session;
    this.deinterlaceWoven = null;
    this.wireDecoder(session, decoder);
    this.session = session;
    this.audioDecodeErrors = 0;
    this.audioCodec = null;
    this.clearAudioDecoding();
    this.sentPgTracks = '';
    this.compositor?.startPlaylist?.(true);
    this.applyEncodeSubtitle(false);
    if (subs.ass.size > 0) void this.loadEncodeFonts(subs, file);
    this.deps.emit({ type: 'chapters', playlistId: ENCODE_PLAYLIST_ID, durationUs: timeline.durationUs, chapters: session.chapters });
    this.emitTracks(session);
    this.emitSubtitles();
    await this.startAt(t, true);
  }

  /** A block of one of the encode's subtitle tracks: an ASS event is added to its track; a PGS display set is decoded if its track shows. */
  private onEncodeSubtitle(subs: EncodeSubs, u: EncodeSubtitleUnit): void {
    if (subs !== this.encodeSubs) return;
    const ass = subs.ass.get(u.stream);
    if (ass) {
      ass.add({ data: u.data, timeMs: u.ptsUs / 1000, ...(u.durationUs !== undefined ? { durationMs: u.durationUs / 1000 } : {}) });
    } else if (subs.pgs?.stream === u.stream) {
      subs.pgs.control.push(u.data, u.ptsUs);
    }
  }

  /** The encode's subtitle stream that shows: the viewer's pick, else a forced track in the audio's language; none while the added files show. */
  private shownEncodeSubtitle(subs: EncodeSubs): number {
    if (this.textOn) return 0;
    const s = this.session;
    const entry = s?.encode && s.audioStream !== null ? s.encode.entries[s.audioStream - 1] : undefined;
    return shownSubtitle(subs.entries, subs.choice, entry?.language ?? null);
  }

  /**
   * Puts the encode's shown subtitle in place: a PGS track gets a fresh control, and with `restart` the read starts again
   * at the current time, so the display set on screen comes back (as a disc's PG switch does). ASS tracks need no
   * re-read: their events are collected whichever shows.
   */
  private applyEncodeSubtitle(restart: boolean): void {
    const subs = this.encodeSubs;
    if (!subs) return;
    const shown = this.shownEncodeSubtitle(subs);
    const pgs = subs.tracks[shown - 1]?.kind === 'pgs' ? shown : 0;
    if ((subs.pgs?.stream ?? 0) === pgs) return;
    subs.pgs?.control.seek();
    subs.pgs = pgs > 0 ? { stream: pgs, control: new PgsControl() } : null;
    const s = this.session;
    if (restart && pgs > 0 && s) {
      this.enqueue(async () => {
        if (this.session === s) await this.startAt(this.clock.nowUs(), this.wantPlaying, 'keep');
      });
    }
  }

  /**
   * The encode's fonts, loaded in the background while it plays (attachments can be large): the header's [Fonts], then
   * the font attachments. Each ASS track gets its renderer once they are ready; until then it draws nothing.
   */
  private async loadEncodeFonts(subs: EncodeSubs, file: MatroskaFile): Promise<void> {
    const pending = this.assDepsOnce();
    if (!pending) return;
    let fonts: AssFonts | null = null;
    try {
      const deps = await pending;
      if (subs !== this.encodeSubs) return;
      fonts = new AssFonts(deps.loader, deps.defaultFont, { deviceFonts: deps.deviceFonts ?? null });
      const tracks = [...subs.ass.values()];
      await fonts.add(tracks.flatMap((a) => a.track.fonts));
      const attached = await Promise.all(fontAttachments(file.attachments).map(async (a) => ({ name: a.name, bytes: await a.data().catch(() => new Uint8Array(0)) })));
      if (subs !== this.encodeSubs) return;
      const { unreadable } = await fonts.add(attached);
      for (const a of tracks) resolveMkvAssFonts(fonts, a.track);
      await fonts.ready();
      if (subs !== this.encodeSubs) return;
      subs.fonts = fonts;
      for (const a of tracks) a.attach(new AssRenderer(a.track, fonts, this.assRendererDeps(deps)), fonts);
      const missing = fonts.missingFamilies();
      fonts = null; // the encode owns them now (dropEncode disposes them)
      if (unreadable.length) this.notice('subtitle-fonts', `Some font files could not be read: ${unreadable.join(', ')}`);
      if (missing.length) this.notice('subtitle-fonts', `Some fonts are missing and were replaced: ${missing.join(', ')}`);
      this.subtitlesDirty = true;
    } catch (err) {
      this.deps.log?.(`The episode's subtitle fonts could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      fonts?.dispose();
    }
  }

  /** Forgets the encode's own subtitles (another open, or a close). */
  private dropEncode(): void {
    this.encodeSubs?.fonts?.dispose();
    this.encodeSubs = null;
  }

  /**
   * Opens the disc at a saved place instead of its First Play. With an HDMV title and the disc's movie objects, the
   * title resumes on its saved registers at the playlist, its program where the place says it was parked or, without
   * that, where a search of the title's objects finds the playlist (Navigator.resumeTitle); when neither finds it, the
   * playlist plays under the first title whose program plays it, as an open with no title does but on the saved
   * registers, and where there is none it plays directly and the registers are held (heldRegs). Without a title, on a disc with movie objects, the
   * playlist plays with the program of the first title that plays it parked behind it, on fresh registers that take the
   * start point's PSRs 1 and 2 (Navigator.launchPlaylist): its menus work, and its end is the player's. Where no title's
   * program plays it, or there are no movie objects, the playlist plays directly with PSRs 1–3 on the private
   * registers. A playlist the disc lacks plays nothing; a time at or past its end plays from the beginning.
   */
  private async openAt(disc: DiscModel, start: StartPoint): Promise<void> {
    const mpls = disc.playlists.get(start.playlistId);
    // a Blu-ray playlist's number, a DVD or HD DVD title's synthetic id (T01, T02…), or an album's (A01)
    const startable = disc.format === 'bdmv' ? /^\d{5}$/ : disc.format === 'sacd' ? /^A\d{2,}$/ : /^T\d{2,}$/;
    if (!mpls || mpls.playItems.length === 0 || !startable.test(start.playlistId)) {
      this.deps.emit({ type: 'startFailed', reason: 'no-playlist' });
      this.setState('idle');
      return;
    }
    const timeline = new Timeline(mpls.playItems, mpls.marks);
    let timeUs = Math.max(0, start.timeUs);
    if (!(timeUs < timeline.durationUs)) {
      this.deps.emit({ type: 'startFailed', reason: 'past-end' });
      timeUs = 0;
    }
    const { item, clipTime45 } = timeline.locate(timeUs);
    const at: PlayAt = { item: item.index, clipTime45 };
    const { hdmv } = start;
    const dvd = start.dvd;
    // the place's angle: a resume starts on new registers, so it is put back as the playlist opens
    const savedAngle = ((start.playback?.psr3 ?? hdmv?.psrs[PSR.ANGLE_NUMBER] ?? 1) & 0xff) - 1;
    this.resumeAngle = savedAngle > 0 ? { playlistId: start.playlistId, angle: savedAngle } : null;
    if (dvd && disc.format === 'dvd' && disc.dvd) {
      // the title resumes under its program, on the saved registers, so its post commands still lead on
      this.setState('idle');
      if (start.playback && this.pgRegs) {
        this.pgRegs.psrWrite(PSR.PRIMARY_AUDIO_ID, start.playback.psr1 >>> 0);
        this.pgRegs.psrWrite(PSR.PG_STREAM, start.playback.psr2 >>> 0);
        this.pgRegs.psrWrite(PSR.ANGLE_NUMBER, start.playback.psr3 >>> 0);
      }
      const nav = this.createDvdNavigator(disc);
      this.navigator = nav;
      if (nav.resumeTitle(dvd.title, at, dvd.registers)) return;
      this.stopNavigator();
      this.deps.log?.(`DVD title ${dvd.title} doesn't play ${start.playlistId}: playing the playlist directly`);
    }
    if (hdmv && disc.movieObjects) {
      // loaded before the navigator and PG subscribe, so no listener sees half-loaded registers
      // idle first, as before First Play: a program that ends without a playlist leaves the picker, not 'loading'
      this.setState('idle');
      const regs = this.newProgramRegs(disc.index, disc.usesBdj);
      regs.load({ psrs: hdmv.psrs, gprs: hdmv.gprs }, SETTING_PSRS);
      const nav = this.createNavigator(disc, regs);
      this.navigator = nav;
      const resumed = nav.resumeTitle(hdmv.title, Number(start.playlistId), at, hdmv.program);
      if (resumed) {
        this.deps.log?.(resumed === 'position' ? `Title ${hdmv.title} resumed at its saved position` : `Title ${hdmv.title} resumed by search`);
        return;
      }
      // the place's title doesn't lead to the playlist (a place saved while it played directly names the title it was
      // resumed under): another title's program may, and with it parked the menus work and the next place has a position
      const other = nav.launchPlaylist(Number(start.playlistId), at);
      if (other !== false) {
        this.deps.log?.(`Title ${hdmv.title} never plays playlist ${start.playlistId}: it plays under ${other === TITLE_FIRST_PLAY ? "First Play's" : `title ${other}'s`} program`);
        return;
      }
      this.stopNavigator();
      regs.psrWrite(PSR.TITLE_NUMBER, hdmv.title); // the title the place belongs to, as resumeTitle would set it
      this.heldRegs = { disc, regs };
      this.deps.log?.(`Title ${hdmv.title} never plays playlist ${start.playlistId}: playing the playlist directly`);
    }
    if (!hdmv && disc.format !== 'dvd' && disc.movieObjects) {
      // no title to resume: the playlist plays with the program of the first title that plays it parked behind it
      this.setState('idle');
      const regs = this.newProgramRegs(disc.index, disc.usesBdj);
      // at a level PSR1 already names the stream the level carries (newProgramRegs)
      const atLevel = levelAudioOf(this.discSpec) !== null;
      const audio = start.playback ? start.playback.psr1 >>> 0 : this.preferredAudio(mpls.playItems[item.index]!, regs);
      if (audio !== null && !atLevel) regs.psrWrite(PSR.PRIMARY_AUDIO_ID, audio);
      if (start.playback) {
        regs.psrWrite(PSR.PG_STREAM, start.playback.psr2 >>> 0); // the angle is put back as the playlist opens (resumeAngle)
      }
      const nav = this.createNavigator(disc, regs);
      this.navigator = nav;
      const title = nav.launchPlaylist(Number(start.playlistId), at);
      if (title !== false) {
        this.deps.log?.(`Playlist ${start.playlistId} plays under ${title === TITLE_FIRST_PLAY ? "First Play's" : `title ${title}'s`} program`);
        return;
      }
      this.stopNavigator();
      this.deps.log?.(`No title's program plays playlist ${start.playlistId}: playing it directly`);
    }
    const playback = start.playback ?? (hdmv ? { psr1: hdmv.psrs[PSR.PRIMARY_AUDIO_ID] ?? 0, psr2: hdmv.psrs[PSR.PG_STREAM] ?? 0, psr3: hdmv.psrs[PSR.ANGLE_NUMBER] ?? 1 } : null);
    if (playback && this.pgRegs) {
      this.pgRegs.psrWrite(PSR.PRIMARY_AUDIO_ID, playback.psr1 >>> 0);
      this.pgRegs.psrWrite(PSR.PG_STREAM, playback.psr2 >>> 0);
      this.pgRegs.psrWrite(PSR.ANGLE_NUMBER, playback.psr3 >>> 0);
    }
    await this.playPlaylist(start.playlistId, at, 'user', playback ? playback.psr1 & 0xfff : null);
  }

  /** The registers a saved place needs: the program's (navigator first, as programRegs), else the private PG registers. */
  private readPlace(): PlaceState {
    if (this.navRegs) {
      const { psrs, gprs } = this.navRegs.snapshot();
      const program = this.navigator instanceof Navigator ? this.navigator.programPosition() : null;
      return { mode: 'hdmv', title: psrs[PSR.TITLE_NUMBER]!, psrs, gprs, program };
    }
    if (this.bdj) return { mode: 'bdj', title: null, psrs: this.bdj.regs.snapshot().psrs, gprs: null };
    const held = this.currentHeldRegs();
    if (held && !this.navigator) {
      const { psrs, gprs } = held.snapshot();
      return { mode: 'hdmv', title: psrs[PSR.TITLE_NUMBER]!, psrs, gprs };
    }
    const psrs = this.pgRegs?.snapshot().psrs ?? [];
    if (this.navigator instanceof DvdNavigator) {
      // a DVD title under its program: the title and the VM's registers, which a resume hands back
      const { title, registers } = this.navigator.placeState();
      return { mode: 'dvd', title, psrs, gprs: title === null ? null : registers };
    }
    return { mode: this.disc?.format === 'dvd' ? 'dvd' : 'none', title: null, psrs, gprs: null };
  }

  /** A close or another open came while the disc opened (read its metadata, or filled): it is dropped unopened. */
  private dropUnopened(): void {
    this.dropEarlyBdj();
    this.dropRemote();
    this.source = null;
    this.disc = null;
  }

  /** The disc's bytes; a NAS disc's waits show a notice, and its 401s ask the controller for a fresh token. */
  private createSource(spec: DiscSpec, cache = true): FileSource | RemoteSource {
    if (spec.kind === 'remote' && spec.fetchPort) {
      const { fetchPort, ...rest } = spec;
      this.discPort = { port: fetchPort, fetch: portFetch(fetchPort) };
      spec = rest;
    }
    this.discSpec = spec;
    const tokens = new TokenRelay(() => this.deps.emit({ type: 'remoteTokenNeeded' }), this.deps.setTimer ?? defaultSetTimer);
    const source: FileSource | RemoteSource = createByteSource(spec, {
      fetch: this.discPort?.fetch ?? this.deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)),
      readAheadBytes: this.deps.remoteLimits?.readAheadBytes ?? this.memory.remoteReadAheadBytes,
      ...(this.deps.remoteLimits?.chunkBytes ? { chunkBytes: this.deps.remoteLimits.chunkBytes } : {}),
      onWaiting: (waiting) => {
        if (this.remote !== source) return; // a disc closed meanwhile
        this.nasWaiting = waiting;
        if (waiting) this.notice('nas-waiting', NAS_WAITING_MESSAGE);
        else this.deps.emit({ type: 'noticeCleared', code: 'nas-waiting' });
      },
      refreshToken: () => tokens.request(),
    });
    if (source instanceof RemoteSource) {
      this.remote = source;
      this.tokens = tokens;
      if (spec.kind === 'remote' && cache) this.cache = this.openCache(source, spec.manifest);
    } else if (this.deps.readAheadCacheRoot) {
      const root = this.deps.readAheadCacheRoot;
      const locks = this.deps.readAheadCacheLocks;
      void this.cacheClosed.then(() => ReadAheadCache.clearAll(root, locks)).catch(() => undefined); // another disc opened
    }
    return source;
  }

  /**
   * The disc's on-disk read-ahead cache, which the source reads before the network; other discs' caches, and this
   * one's when over 24 hours old, are cleared first. Null when there is no cache root or it fails (no OPFS, a private
   * window): the disc then reads only the network.
   */
  private async openCache(source: RemoteSource, manifest: DiscManifest): Promise<ReadAheadCache | null> {
    const root = this.deps.readAheadCacheRoot;
    if (!root) return null;
    const sizes = new Map(manifest.files.map((f) => [f.path.toUpperCase(), f.size]));
    let cache: ReadAheadCache | null = null;
    try {
      await this.cacheClosed; // the disc before let go of its folder: the same disc opened again finds it free
      cache = await ReadAheadCache.open(manifest.discId, {
        root,
        now: this.deps.epochMs ?? Date.now,
        fileSize: (path) => sizes.get(path.toUpperCase()),
        ...(this.deps.readAheadSegmentBytes ? { segmentBytes: this.deps.readAheadSegmentBytes } : {}),
        ...(this.deps.readAheadCacheLocks !== undefined ? { locks: this.deps.readAheadCacheLocks } : {}),
      });
      await cache.clearOthers();
      if (this.remote !== source) {
        // the disc closed meanwhile: the next open waits for this folder too
        const closing = cache.close();
        this.cacheClosed = Promise.all([this.cacheClosed, closing]).then(() => undefined);
        return null;
      }
      source.setCache(cache);
      return cache;
    } catch {
      void cache?.close();
      return null;
    }
  }

  /**
   * Starts filling the read-ahead cache with the request's playlist (the main title's without one), in playback order
   * from `fromSeconds`, reporting bufferProgress. Without `follow` it stops once `targetBytes` are held; with it (a
   * bufferFirst open) it goes on ahead of the play position to the end of the playlist, freeing what playback has
   * passed, until the disc closes. One fill runs at a time: a new one replaces it. Resolves with the fill, or null when
   * there is none (no NAS disc, or no cache: then bufferProgress says 'no-cache').
   */
  private async fill(req: BufferRequest, follow: boolean): Promise<CacheFill | null> {
    this.stopFill();
    this.fillArgs = { req, follow };
    const remote = this.remote;
    const disc = this.disc;
    if (!remote || !disc) return null;
    const noCache = (): null => {
      this.deps.emit({ type: 'bufferProgress', bytes: 0, targetBytes: req.targetBytes, mbps: 0, stopped: 'no-cache' });
      return null;
    };
    const cache = await this.cache;
    if (!cache || this.remote !== remote) return this.remote === remote ? noCache() : null;
    const playlistId = req.playlistId !== undefined && disc.playlists.has(req.playlistId) ? req.playlistId : disc.summaries[0]?.id;
    const mpls = playlistId === undefined ? undefined : disc.playlists.get(playlistId);
    if (!mpls) return null;
    let clips = disc.clips;
    const missing = [...new Set(mpls.playItems.flatMap((p) => [p.clipId, ...p.angleClipIds]))].filter((id) => !clips.has(id));
    try {
      if (missing.length > 0) clips = new Map([...clips, ...(await loadClips(remote, missing))]);
    } catch {
      this.deps.emit({ type: 'bufferProgress', bytes: 0, targetBytes: req.targetBytes, mbps: 0, stopped: 'failed' });
      return null;
    }
    if (this.remote !== remote) return null;
    // Following playback: from the play position while this playlist plays; while another one plays the fill idles
    // (null), and with none playing it keeps the last position (the request's start before playback).
    let lastUs = Math.max(0, req.fromSeconds) * 1e6;
    const position = (): number | null => {
      const s = this.session;
      if (!follow || !s) return lastUs;
      if (s.playlistId !== playlistId) return null;
      lastUs = this.clock.nowUs();
      return lastUs;
    };
    const segmentBytes = this.deps.readAheadSegmentBytes ?? SEGMENT_BYTES;
    const fill = new CacheFill({
      remote,
      cache,
      ranges: () => {
        const at = position();
        return at === null ? null : bufferRanges(mpls, clips, (path) => remote.size(path), at, remote.chunkBytes);
      },
      follow,
      targetBytes: req.targetBytes,
      leadCapBytes: req.targetBytes + segmentBytes,
      segmentBytes,
      progress: (p) => {
        if (this.filling === fill) this.deps.emit({ type: 'bufferProgress', ...p });
      },
      nowMs: () => this.deps.nowMs(),
      setTimer: this.deps.setTimer ?? defaultSetTimer,
      // a flap (nas-lost, a 5xx, a full disk that eviction may free) is retried; these are not
      permanent: (err) => err instanceof RemoteDiscError && (err.reason === 'disc-changed' || err.reason === 'nas-unpaired'),
    });
    this.filling = fill;
    remote.setWriteThrough(follow ? (path, offset, bytes) => fill.keep(path, offset, bytes) : null);
    void fill.run().finally(() => {
      if (this.filling !== fill) return;
      this.filling = null;
      this.fillArgs = null;
      remote.setWriteThrough(null);
    });
    return fill;
  }

  /** Stops the fill; what the cache holds stays. */
  private stopFill(): void {
    this.filling?.stop();
    this.filling = null;
    this.fillArgs = null;
    this.remote?.setWriteThrough(null);
  }

  /** The play position moved: a following fill looks again (now, or at most every FILL_KICK_MS while playing). */
  private kickFill(force: boolean): void {
    if (!this.filling) return;
    const now = this.deps.nowMs();
    if (!force && now - this.lastFillKickMs < FILL_KICK_MS) return;
    this.lastFillKickMs = now;
    this.filling.kick();
  }

  /** A fresh NAS token: for the reads waiting on one, the open disc's source and its BD-J worker, and later BD-J boots. */
  private remoteToken(token: string): void {
    if (this.discSpec.kind !== 'remote' || !this.remote) return;
    this.discSpec = { ...this.discSpec, token };
    this.remote.setToken(token);
    this.tokens?.deliver(token);
    this.earlyBdj?.worker.postMessage({ type: 'remoteToken', token });
    this.bdj?.session.setToken(token);
  }

  /** Forgets the NAS disc: its fetches stop and its read-ahead is freed. */
  private dropRemote(): void {
    this.stopFill();
    this.nasWaiting = false;
    this.remote?.close();
    this.remote = null;
    const closing = this.cache;
    if (closing) this.cacheClosed = closing.then((cache) => cache?.close()).catch(() => undefined);
    this.cache = null;
    this.tokens = null;
    this.discSpec = { kind: 'files', entries: [] };
    if (this.discPort) {
      this.discPort.port.close();
      this.discPort = null;
      this.deps.emit({ type: 'fetchPortClosed' });
    }
  }

  /**
   * Another version of the open NAS disc (a quality level, or the original): the source, the read-ahead cache (its
   * segments are named with each file's size, so the versions' bytes never mix) and the disc model are the new
   * version's, the program (navigator or BD-J title) gets the new model with its state untouched, and the playing
   * playlist starts again on it through playPlaylist, at the current time and paused if it was, so its streams, picture,
   * decoder and compositor are chosen anew. A failure once the switch began leaves the disc closed, with its error.
   * `audio` (a switch to the original): the stream the viewer heard at the level, played when it is playable here, over
   * the program's PSR1, which is then set to it. The end of a still play item, once reported, is not reported again.
   */
  private async setLevel(next: RemoteDiscSpec, audio?: number): Promise<void> {
    const open = this.discSpec;
    const refuse = (message: string): void => this.deps.emit({ type: 'levelChanged', ok: false, message });
    if (next.fetchPort) {
      // never sent with one: the open disc's port goes on serving
      next.fetchPort.close();
      const { fetchPort: _fetchPort, ...rest } = next;
      next = rest;
    }
    if (open.kind !== 'remote' || !this.remote || !this.disc) return refuse('No disc from the NAS is open.');
    if (next.manifest.discId !== open.manifest.discId) return refuse('Another disc is open.');
    const s = this.session;
    const resume = s ? this.restartPoint(s, audio) : null;
    const refill = this.fillArgs;
    const generation = this.openGeneration;
    this.levelVersion++;
    // A program's playlist open (navigator or BD-J, outside the command queue) that meets the switch waits for it and
    // then opens on the new version (playPlaylist): it never reads the closed source, and it is what plays afterwards.
    let switched!: () => void;
    this.switching = new Promise<void>((resolve) => (switched = resolve));
    const release = (): void => {
      this.switching = null;
      switched();
    };
    try {
      this.teardownSession();
      this.stopFill();
      const oldRemote = this.remote;
      const oldCache = this.cache;
      this.remote = null;
      this.cache = null;
      this.tokens = null;
      if (this.nasWaiting) {
        // the old source can no longer say its read landed
        this.nasWaiting = false;
        this.deps.emit({ type: 'noticeCleared', code: 'nas-waiting' });
      }
      oldRemote.close();
      await (await oldCache)?.close();
      const original = next.original ?? open.original;
      const source = this.createSource({ ...next, ...(original ? { original } : {}) });
      const disc = await openDisc(source);
      this.source = source;
      this.disc = disc;
      this.levelAudioAsked = null;
      this.navigator?.replaceDisc(this.programDisc(disc));
      this.bdj?.host.replaceDisc(this.programDisc(disc));
      // at a level the program's PSR1 names the stream the level carries (original numbering): the viewer's pick
      const carried = levelAudioOf(this.discSpec);
      const programRegs = this.programRegs;
      if (carried !== null && programRegs && (programRegs.psrRead(PSR.PRIMARY_AUDIO_ID) & 0xfff) !== carried) programRegs.psrWrite(PSR.PRIMARY_AUDIO_ID, carried);
      // The program started (or stopped) a playlist meanwhile: that one plays. An open already current when the switch
      // began tore the session down, so there is nothing to resume then; a stale one (superseded before) gives up.
      const superseded = generation !== this.openGeneration;
      release(); // before the restart, which opens the playlist like any other
      if (resume && !superseded) {
        const started = await this.restart(disc, resume);
        if (!started) throw new Error(`Playlist ${resume.playlistId} could not be started on this version of the disc.`);
        // the program keeps the track the viewer heard, as an Audio menu pick would leave it
        const regs = this.programRegs;
        if (audio !== undefined && regs && this.session?.playlistId === resume.playlistId && this.session.audioStream === audio) regs.psrWrite(PSR.PRIMARY_AUDIO_ID, audio);
      }
      // failures as a bufferAhead's (the command's catch)
      if (refill && this.remote === source) this.fill(refill.req, refill.follow).catch((err: unknown) => this.fail(err));
    } catch (err) {
      release();
      this.close();
      this.reportError(err);
      this.setState('error');
      refuse(err instanceof Error ? err.message : String(err));
      return;
    }
    this.deps.emit({ type: 'levelChanged', ok: true });
  }

  /**
   * Where the playing playlist `s` goes on when it opens again (another version of the disc, or another video path): its
   * caller, the current time, whether it plays, the audio stream (`audio` when given; else with a program its PSR1
   * decides in playPlaylist, and without one the track that plays) and the end of a still item already reported (which
   * stays reported; a BD-J still the reopen lets go in teardownSession is met again at the same place, with no report to
   * Java, and keeps the end its time still had).
   */
  private restartPoint(s: Session, audio?: number): RestartPoint {
    return {
      playlistId: s.playlistId,
      owner: s.owner,
      timeUs: Math.min(Math.max(0, this.clock.nowUs()), Math.max(0, s.timeline.durationUs - 1)),
      autoplay: this.wantPlaying,
      audio: audio ?? (this.programRegs ? null : s.audioStream),
      angle: s.angle,
      endReported: this.bdjStill ? null : this.navEndReported,
      still: this.bdjStill,
    };
  }

  /**
   * Opens the playlist of `point` again on `disc` at its time, through playPlaylist (streams, picture, decoder or video
   * element and compositor chosen anew; the program is not told of a start). False when it could not start.
   */
  private async restart(disc: DiscModel, point: RestartPoint): Promise<boolean> {
    const mpls = disc.playlists.get(point.playlistId);
    if (!mpls || mpls.playItems.length === 0) throw new DiscError('missing-file', `Playlist ${point.playlistId} is not available.`, [playlistPath(point.playlistId)]);
    const { item, clipTime45 } = new Timeline(mpls.playItems, mpls.marks).locate(point.timeUs);
    return this.playPlaylist(point.playlistId, { item: item.index, clipTime45 }, point.owner, point.audio, { autoplay: point.autoplay, endReported: point.endReported, still: point.still, angle: point.angle });
  }

  /**
   * Opens the session's playlist again at `timeUs`, in a play item whose video is not the session's (another coding
   * type, format or frame rate): decoder, deinterlacing and output are chosen for that item, as a player sets its
   * decoder up again there. `keep`: the re-read is no seek (a still's reported end stays reported).
   */
  private openVideoSpan(s: Session, timeUs: number, autoplay: boolean, keep: boolean): Promise<void> {
    const disc = this.disc;
    if (!disc) return Promise.resolve();
    s.spanEnded = true;
    const point = this.restartPoint(s);
    return this.restart(disc, { ...point, timeUs: Math.min(Math.max(0, timeUs), Math.max(0, s.timeline.durationUs - 1)), autoplay, ...(keep ? {} : { endReported: null, still: null }) }).then(
      () => undefined,
      (err: unknown) => {
        if (this.session === s) this.fail(err);
      },
    );
  }

  /** How a new BD-J worker reads the disc: on the port route, through a fetch port relayed to the engine's own. */
  private bdjDisc(): BdjDisc {
    const route = this.discPort;
    if (!route) return { port: null, stop: () => undefined };
    const { port1, port2 } = new MessageChannel();
    const stopServing = serveFetch(port1, route.fetch);
    return {
      port: port2,
      stop: () => {
        stopServing();
        port1.close();
      },
    };
  }

  /**
   * The disc in a BD-J worker's boot message: the open disc with its latest token, and the worker's fetch port. A NAS
   * disc at a quality level boots on the original version (its manifest, no level query): Java never reads the streams,
   * and its playlists and clip info stay the disc's own.
   */
  private bootDisc(disc: BdjDisc): DiscSpec {
    const spec = this.discSpec;
    if (spec.kind !== 'remote') return spec;
    const { query: _query, original, ...rest } = spec;
    const boot: RemoteDiscSpec = { ...rest, manifest: original ?? spec.manifest };
    return disc.port ? { ...boot, fetchPort: disc.port } : boot;
  }

  /** The BD-J provider when BD-J can run here: there is one, and the browser lacks nothing it needs. */
  private get supportedBdj(): BdjProvider | null {
    const bdj = this.deps.bdj;
    return bdj && bdj.missing.length === 0 ? bdj : null;
  }

  private get bdjSupported(): boolean {
    return this.supportedBdj !== null;
  }

  /** What BD-J lacks here: what the provider says the browser lacks, or (no provider) the BD-J runtime itself. */
  private get bdjMissing(): readonly string[] {
    return this.deps.bdj?.missing ?? NO_BDJ_RUNTIME;
  }

  /** The notice when BD-J cannot run: what it lacks (bdjMissing). */
  private bdjUnsupported(what: 'disc' | 'title'): string {
    return bdjUnsupportedMessage(this.bdjMissing, what);
  }

  /**
   * _fill_disc_info's profile switch (bd_open), then the player settings an application sets with
   * bd_set_player_setting(_str) (the person's disc preferences), as libbluray has them from bd_open for every disc.
   */
  private initRegs(regs: RegisterFile, index: IndexBdmv): void {
    if (this.deps.capabilities === 'libbluray') applyDiscProfile(regs, index);
    else applyCapabilities(regs, index, this.capabilities());
    applyPlayerSettings(regs, this.playerSettings);
  }

  /** What the player can do right now, for the registers a disc asks (disc/capabilities.ts). */
  private capabilities(): PlayerCapabilities {
    return { displayHdr: this.displayHdr, outputChannels: this.ring?.channels ?? 0, losslessAudio: this.memory.losslessAudio, stereo: this.stereoWanted };
  }

  /**
   * The display, the audio output or the memory profile changed: the capability registers of the open disc follow,
   * as a player's do when another television is connected.
   */
  private syncCapabilities(): void {
    const index = this.disc?.index;
    if (!index || this.deps.capabilities === 'libbluray') return;
    const caps = this.capabilities();
    for (const regs of new Set([this.navRegs, this.bdj?.regs ?? null, this.pgRegs, this.heldRegs?.regs ?? null])) {
      if (regs) applyCapabilities(regs, index, caps);
    }
  }

  /** The registers of the disc's program (HDMV or BD-J), shared with a BD-J worker when the disc can run BD-J. */
  private newProgramRegs(index: IndexBdmv, usesBdj: boolean): RegisterFile {
    const bdj = usesBdj ? this.supportedBdj : null;
    const shared = bdj ? new SharedArrayBuffer(bdj.REGISTER_WORDS * 4) : undefined;
    const regs = new RegisterFile(shared ? { shared } : {});
    this.initRegs(regs, index);
    // At a level, PSR1 starts at the stream the level carries (the viewer's pick before playback), so the program's
    // language default doesn't switch the level's audio at once; a stream the program sets itself still does.
    const carried = levelAudioOf(this.discSpec);
    if (carried !== null) regs.psrWrite(PSR.PRIMARY_AUDIO_ID, carried);
    regs.onPsrEvent((e) => this.onPsrEvent(e, regs));
    return regs;
  }

  /**
   * Reads index.bdmv ahead of the rest of the disc: a disc that uses BD-J starts loading the class library, and one
   * whose First Play is BD-J gets its worker, registers and status block now; the worker's boot goes out once the
   * class library is in, so the JVM boots while the disc opens. enterBdj adopts it.
   */
  private async startEarlyBdj(source: FileSource | RemoteSource): Promise<EarlyBdj | null> {
    const index = await peekIndex(source);
    if (!index || !indexUsesBdj(index)) return null;
    this.loadClassLibrary();
    const library = this.bdjClassLibrary;
    const bdj = this.deps.bdj;
    if (index.firstPlay.kind !== 'bdj' || !library || !bdj) return null;
    const early: EarlyBdj = {
      worker: bdj.createEarlyWorker(bdj.createWorker()),
      regs: this.newProgramRegs(index, true),
      status: bdj.createStatusBlock(),
      plane: bdj.createGraphicsPlane(),
      disc: this.bdjDisc(),
    };
    this.earlyBdj = early;
    void (async () => {
      try {
        const [classLibrary, bdid] = await Promise.all([library, readBdid(source), this.bdjSaving]);
        // once adopted, the session sends the same boot itself (the early worker passes only the first)
        if (this.earlyBdj !== early) return;
        early.worker.boot({
          type: 'boot',
          registers: early.regs.shared!,
          status: early.status.buffer,
          plane: early.plane.buffer,
          disc: this.bootDisc(early.disc),
          readAheadBytes: this.memory.bdjRemoteReadAheadBytes,
          discId: bdid?.discId ?? null,
          classLibrary,
          memory: this.bdjBudgets(),
          ...(this.deps.memoryTelemetry ? { memoryStatsMs: BDJ_MEMORY_STATS_MS } : {}),
        });
      } catch {
        // a class library that does not load fails the session (bootBdj)
      }
    })();
    return early;
  }

  /** telemetry bdjMemory: the BD-J worker's last report and the engine's own BD-J buffers. */
  private bdjMemory(): BdjMemoryTelemetry | null {
    const entry = this.bdj;
    if (!entry) return null;
    return {
      jvm: entry.memory?.jvm ?? null,
      freeType: entry.memory?.freeType ?? null,
      planeBytes: entry.plane.buffer.byteLength,
      stillBytes: this.background?.decodedBytes ?? 0,
      compositorBytes: this.compositor?.bdjBytes?.() ?? 0,
    };
  }

  /** The memory profile's budgets the BD-J worker applies. */
  private bdjBudgets(): BdjMemoryBudgets {
    return { classBytes: this.memory.bdjClassCacheBytes, vfsBytes: this.memory.bdjVfsCacheBytes, heapBytes: this.memory.bdjHeapBytes };
  }

  /** Terminates an early BD-J worker no title adopted. */
  private dropEarlyBdj(): void {
    this.earlyBdj?.worker.terminate();
    this.earlyBdj?.disc.stop();
    this.earlyBdj = null;
  }

  /** The program's registers: the navigator's or the BD-J title's. */
  private get programRegs(): RegisterFile | null {
    return this.navRegs ?? this.bdj?.regs ?? null;
  }

  /** The registers a DVD's navigator plays on (the private ones), while one runs; else null. */
  private get dvdNavRegs(): RegisterFile | null {
    return this.navigator instanceof DvdNavigator ? this.pgRegs : null;
  }

  /**
   * Enters BD-J (_play_title → _play_bdj → _start_bdj): a new worker boots, then title `title` starts. `regs`: the
   * navigator's registers when an HDMV title hands over (libbluray has one register file), else new ones.
   */
  private enterBdj(title: number, regs: RegisterFile | null, early: EarlyBdj | null = null): void {
    const { disc, source } = this;
    const bdj = this.deps.bdj;
    this.loadClassLibrary();
    const library = this.bdjClassLibrary;
    if (!disc || !source || !bdj || !library) return;
    if (early && this.earlyBdj !== early) early = null; // dropped meanwhile
    this.earlyBdj = null;
    const programRegs = early?.regs ?? (regs?.shared ? regs : this.newProgramRegs(disc.index, disc.usesBdj));
    const status = early?.status ?? bdj.createStatusBlock();
    const plane = early?.plane ?? bdj.createGraphicsPlane();
    // an early worker's boot (sent or still to come) and the session's carry the same disc: only one reaches the worker
    const bdjDisc = early?.disc ?? this.bdjDisc();
    let entry: BdjTitle | null = null;
    let ended = false;
    const live = (): boolean => !ended;
    const sink = (ev: number, param: number): void => {
      if (live()) entry?.session.event(ev, param);
    };
    const events = bdj.playbackEvents(sink);
    const host: PlayerBdjHostLike = bdj.createPlayerHost({
      port: this.bdjPort(live),
      regs: programRegs,
      disc: this.programDisc(disc),
      ...(this.streamRules ? { streamRules: this.streamRules, asPlayer: true } : {}),
      events,
      psrEvents: sink,
      startTitle: (t) => {
        if (live() && entry) this.startBdjTitle(entry, t);
      },
      playHdmvTitle: (t) => live() && entry !== null && this.bdjToHdmv(entry, t),
      uoMaskChanged: (bits) => {
        status.setUoMask(bits);
        if (live()) this.emitBdjUoMask(host);
      },
    });
    const session = bdj.createSession({
      worker: early?.worker ?? bdj.createWorker(),
      host,
      regs: programRegs.shared!,
      status,
      plane: plane.buffer,
      time45: () => this.titleTime45(),
      onFailed: (code, message) => {
        if (live()) this.bdjFailed(code, message);
      },
      onLog: this.deps.bdjLog,
      onBackground: (image, rect) => {
        if (!live()) return;
        if (image && bdj.decodeImage) this.background?.show(image, rect);
        else this.background?.clear();
      },
      onVideoArea: (area) => {
        if (live()) this.setBdjVideoArea(area);
      },
      onSound: (key, action, clip) => {
        if (!live() || (action !== 'stop' && !clip)) return;
        if (action === 'stop') {
          if (!this.bdjSoundKeys.delete(key)) return;
        } else this.bdjSoundKeys.add(key);
        this.soundsPlayed += action === 'stop' ? 0 : 1;
        this.deps.emit({ type: 'soundClip', key, action, clip: action === 'stop' ? null : clip });
      },
      onTokenNeeded: () => {
        if (live()) this.deps.emit({ type: 'remoteTokenNeeded' });
      },
      onStorageLost: () => {
        if (!live() || this.bdjStorageNotice) return;
        this.bdjStorageNotice = true;
        this.notice('bdj-storage', BDJ_STORAGE_MESSAGE);
      },
      onVerifyRefused: (_kind, reason) => {
        if (!live()) return;
        this.bdjVerifyRejected++;
        if (this.bdjVerifyNotice) return;
        this.bdjVerifyNotice = true;
        this.notice('bdj-verify', bdjVerifyMessage(reason));
      },
      nowMs: () => this.deps.nowMs(),
      setTimer: this.deps.setTimer ?? defaultSetTimer,
      ...(this.deps.wallMs ? { wallMs: this.deps.wallMs } : {}),
      hidden: this.pageHidden,
      memory: this.bdjBudgets(),
      ...(this.deps.memoryTelemetry
        ? {
            memoryStatsMs: BDJ_MEMORY_STATS_MS,
            onMemory: (m: Extract<FromBdj, { type: 'memory' }>) => {
              if (live() && entry) entry.memory = m;
            },
          }
        : {}),
    });
    const taps = bdj.input.createTapReactionWatch({
      setTimer: this.deps.setTimer ?? defaultSetTimer,
      // a plane publication (flush, init, close) or anything Java sent: a call (playback, registers, titles) or a still
      activity: () => plane.version() + session.activity,
      ignored: (notice) => {
        if (!live()) return;
        this.bdjTapsIgnored++;
        this.deps.emit({ type: 'bdjTapIgnored' });
        if (notice) this.notice('bdj-tap-ignored', BDJ_TAP_IGNORED_MESSAGE);
      },
    });
    entry = { provider: bdj, session, host, events, regs: programRegs, status, plane, end: () => void (ended = true), pendingTitle: null, booted: false, menuVisible: false, disc: bdjDisc, taps, memory: null };
    this.bdjStartup ??= { bootMs: null, firstPlaylistMs: null, firstFrameMs: null };
    this.bdj = entry;
    this.bindPg(programRegs);
    this.deps.emit({ type: 'bdjActive', active: true });
    this.deps.emit({ type: 'uoMask', masked: [] });
    void host.handle('selectTitle', [title]); // _play_title: PSR4, then the title's object
    void this.bootBdj(entry, library);
  }

  private async bootBdj(entry: BdjTitle, library: Promise<ClassLibrarySource>): Promise<void> {
    let classes: ClassLibrarySource;
    try {
      classes = await library;
    } catch (err) {
      if (this.bdj === entry) this.bdjFailed('internal', `the class library could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (this.bdj !== entry) return;
    await this.bdjSaving; // a stopped worker's saves, which this one loads
    if (this.bdj !== entry) return;
    await entry.session.boot(this.bootDisc(entry.disc), this.memory.bdjRemoteReadAheadBytes, this.bdjDiscId, classes);
    if (this.bdj !== entry) return;
    entry.booted = true;
    if (this.bdjStartup && this.bdjStartup.bootMs === null) this.bdjStartup.bootMs = this.sinceOpenMs();
    const title = entry.pendingTitle;
    entry.pendingTitle = null;
    if (title !== null) entry.session.start(title);
  }

  /** _start_bdj on a running BD-J: BDJ_EVENT_START, held until the worker has booted. */
  private startBdjTitle(entry: BdjTitle, title: number): void {
    if (entry.booted) entry.session.start(title);
    else entry.pendingTitle = title;
  }

  /**
   * bd_play_title / bd_menu_call (title 0) under a BD-J title: at UO restriction RELAXED only title search and menu call
   * are checked (_try_play_title, _try_menu_call); a refused one is BDJ_EVENT_UO_MASKED for Java.
   */
  private bdjPlayTitle(entry: BdjTitle, title: number): void {
    const op: UoOp = title === 0 ? 'menuCall' : 'titleSearch';
    if (entry.host.isUoMasked(op)) {
      entry.events.uoMasked(UO_INDEX[op]!);
      this.notice('uo-masked', UO_MASKED_MESSAGE);
      return;
    }
    void entry.host.handle('selectTitle', [title]);
  }

  /** _play_hdmv from a BD-J title (_stop_bdj): BD-J stops and the navigator runs the title on the same registers. */
  private bdjToHdmv(entry: BdjTitle, title: number): boolean {
    const disc = this.disc;
    if (!disc?.movieObjects) return false;
    this.stopBdj();
    this.stopNavigator();
    const nav = this.createNavigator(disc, entry.regs);
    this.navigator = nav;
    if (nav.startTitle(title)) return true;
    this.stopNavigator();
    return false;
  }

  /** BD-J failed (or hung): it stops, what is playing keeps playing, and the user chooses a playlist from the picker. */
  private bdjFailed(code: BdjFailureCode, message: string): void {
    this.stopBdj(); // also cancels a playlist Java asked for that is still loading: it does not open behind the picker
    if (!this.session) this.setState('idle');
    this.notice('bdj-failed', `BD-J couldn't start this disc (${code}: ${message}). Choose a playlist to play.`);
  }

  /** Leaves BD-J: the worker is terminated, and nothing it still sends or started reaches the player. */
  private stopBdj(): void {
    const entry = this.bdj;
    if (!entry) return;
    entry.host.dispose();
    entry.end();
    entry.taps.cancel();
    this.bdjLatency?.clearPending();
    this.bdj = null;
    this.planeSeen = null;
    this.releaseBdjStill();
    this.openGeneration++; // a playlist Java asked for that is still loading never opens (as stopNavigator)
    const saved = entry.session.stop();
    this.bdjSaving = Promise.all([this.bdjSaving, saved]).then(() => undefined);
    entry.disc.stop();
    // the menu goes at once (Review Focus 2): nothing of the plane or the background still is drawn again
    this.background?.clear();
    this.setBdjVideoArea(null);
    for (const key of this.bdjSoundKeys) this.deps.emit({ type: 'soundClip', key, action: 'stop', clip: null });
    this.bdjSoundKeys.clear();
    this.backgroundDirty = false; // repainted here
    this.compositor?.clearBdj?.();
    this.repaint();
    if (this.pgRegs && this.navRegs !== entry.regs) this.bindPg(this.pgRegs);
    if (entry.menuVisible) this.deps.emit({ type: 'bdjMenu', visible: false });
    this.deps.emit({ type: 'bdjActive', active: false });
    this.deps.emit({ type: 'uoMask', masked: [] });
  }

  /** The BD-J title placed its video (null: the whole screen again): drawn there from the next paint. */
  private setBdjVideoArea(area: VideoArea | null): void {
    if (area === null && this.bdjVideoArea === null) return;
    this.bdjVideoArea = area;
    this.compositor?.setVideoArea?.(area);
    this.backgroundDirty = true;
  }

  /**
   * The UI hears of the operations the title, the playlist and the play item mask, as under an HDMV title, but for
   * the menu keys: under a BD-J title the cursor, activate and pop-up masks have no effect and the keys go to Java.
   */
  private emitBdjUoMask(host: PlayerBdjHostLike): void {
    // a playback key the title asked for goes to its applications whatever is masked, so its control stays usable
    const asked = (op: UoOp): boolean => {
      const key = BDJ_KEY_OF_UO[op];
      return key !== undefined && host.wantsKey(BDJ_PLAYBACK_KEYS[key][0]);
    };
    this.deps.emit({ type: 'uoMask', masked: [...host.uoMask].filter((op) => !BDJ_UNMASKED.has(op) && !asked(op)) });
  }

  /** bd_tell_time: the title time of the presentation position, in 45 kHz ticks. */
  private titleTime45(): bigint {
    const s = this.session;
    return s ? BigInt(usToTicks45(Math.min(Math.max(0, this.clock.nowUs()), s.timeline.durationUs))) : 0n;
  }

  /** Starts fetching the jars while the rest of the disc opens; a failed load is retried with the next BD-J disc. */
  private loadClassLibrary(): void {
    const bdj = this.deps.bdj;
    if (this.bdjClassLibrary || !bdj) return;
    const loading = bdj.loadClassLibrary();
    this.bdjClassLibrary = loading;
    loading.catch(() => {
      if (this.bdjClassLibrary === loading) this.bdjClassLibrary = null;
    });
  }

  /**
   * Whether the disc's index forbids the viewer to jump into title `title` (access type 1, and 3, which a player
   * does not show either). The disc's own Jump Title and Call Title go where they like; the top menu (0) has no type.
   */
  private titleEntryProhibited(title: number): boolean {
    const access = this.disc?.format === 'dvd' ? undefined : this.disc?.index.titles[title - 1]?.accessType;
    return access === TITLE_ACCESS_PROHIBITED || access === TITLE_ACCESS_HIDDEN;
  }

  private emitIndexTitles(disc: DiscModel): void {
    // the titles a viewer may enter: a player shows no number for a hidden title, and a number nobody can pick is no use in a list
    const titles = disc.index.titles.flatMap((t, i) => (
      (t.object.kind === 'hdmv' || t.object.kind === 'bdj') && t.accessType !== TITLE_ACCESS_PROHIBITED && t.accessType !== TITLE_ACCESS_HIDDEN ? [{ number: i + 1, kind: t.object.kind }] : []
    ));
    const top = disc.index.topMenu;
    const hasTopMenu = top.kind === 'bdj' || (top.kind === 'hdmv' && top.movieObjectId !== INDEX_ID_NONE);
    this.deps.emit({ type: 'indexTitles', titles, hasTopMenu });
  }

  /**
   * The disc model a program reads: at a quality level, the level's with the original's audio streams (a level's
   * playlists list only the stream it carries, as stream 1), so PSR1 keeps the disc's own numbering; else `disc` itself.
   */
  private programDisc(disc: DiscModel): DiscModel {
    const spec = this.discSpec;
    if (spec.kind !== 'remote' || !spec.original || levelAudioOf(spec) === null) return disc;
    if (this.programView?.disc !== disc) this.programView = { disc, view: withOriginalAudio(disc, spec.original) };
    return this.programView.view;
  }

  /**
   * At a quality level, a stream the program or the viewer wants (original numbering) that the level doesn't carry: the
   * page is asked to switch the level's audio (levelAudioWanted), once per stream and version of the disc.
   */
  private wantLevelAudio(stream: number): void {
    if (stream <= 0 || stream === this.levelAudioAsked) return;
    this.levelAudioAsked = stream;
    this.deps.emit({ type: 'levelAudioWanted', stream });
  }

  /**
   * A DVD's navigator: it plays by the private registers PG already follows (PSR1, PSR2), so a title's streams and its
   * place work as they do without it, and draws its buttons' highlight through the subpicture control.
   */
  private createDvdNavigator(disc: DiscModel): DvdNavigator {
    this.menuActive = false;
    this.popupAvailable = false;
    this.igDraws = 0;
    const regs = this.pgRegs ?? new RegisterFile();
    const prefs = this.playerSettings;
    let nav: DvdNavigator | null = null;
    nav = new DvdNavigator({
      disc,
      regs,
      port: this.navigationPort(),
      emit: (e) => {
        if (nav && this.navigator === nav) this.onDvdNavigatorEvent(e);
      },
      nowMs: () => this.deps.nowMs(),
      hidden: () => this.pageHidden,
      waiting: () => this.state === 'loading' || this.state === 'buffering' || this.nasWaiting,
      spu: () => this.dvdSpu,
      settings: { menuLanguage: dvdLanguage(prefs.menuLanguage), audioLanguage: dvdLanguage(prefs.audioLanguage), subpictureLanguage: dvdLanguage(prefs.pgLanguage), country: prefs.country?.toUpperCase() },
    });
    return nav;
  }

  /** A DVD navigator's events: the HDMV ones, and a fallback to the picker with a notice. */
  private onDvdNavigatorEvent(e: DvdNavigatorEvent): void {
    if (e.type !== 'fallback') {
      this.onNavigatorEvent(e);
      return;
    }
    this.stopNavigator();
    this.teardownSession();
    this.setState('idle');
    this.notice('dvd-menu', e.message);
  }

  private createNavigator(disc: DiscModel, regs = this.newProgramRegs(disc.index, disc.usesBdj)): Navigator {
    this.navRegs = regs;
    this.bindPg(regs);
    this.menuActive = false;
    this.popupAvailable = false;
    this.igDraws = 0;
    return new Navigator({
      disc: this.programDisc(disc),
      regs,
      port: this.navigationPort(),
      keepAngle: true,
      liveTime: this.deps.navigation !== 'libbluray',
      navTimer: this.deps.navigation !== 'libbluray',
      menuFallback: this.deps.navigation !== 'libbluray',
      linkEnds: this.deps.navigation !== 'libbluray',
      ...(this.streamRules ? { streamRules: this.streamRules, asPlayer: true } : {}),
      emit: (e) => this.onNavigatorEvent(e),
      nowScr: () => this.deps.nowMs() * SCR_PER_MS,
      preloadSubPathIg: (clipId, signal) => this.preloadSubPathIg(clipId, signal).catch((err: unknown) => {
        if (err instanceof DiscError && err.message === MENU_MEMORY_MESSAGE) this.notice('menu-memory', MENU_MEMORY_MESSAGE);
        throw err;
      }),
    });
  }

  /** _preload_m2ts for an IG sub-path: the whole clip is demuxed into the PES units of every IG PID (0x1400 to 0x141f), in stream order. */
  private async preloadSubPathIg(clipId: string, signal: AbortSignal): Promise<IgUnit[]> {
    const { source, path } = await this.subPathClipSource(clipId, MENU_MEMORY_MESSAGE);
    const reader = new M2tsReader({ source, path, startSpn: 0, pids: new Set(Array.from({ length: 0x20 }, (_, k) => 0x1400 + k)) });
    const cancel = (): void => reader.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    const units: IgUnit[] = [];
    try {
      for (let pes = await reader.next(); pes !== null; pes = await reader.next()) {
        for (const p of pes) units.push({ pid: p.pid, data: p.payload, ptsUs: pts90ToUs(p.pts ?? 0), dtsUs: p.dts === undefined ? undefined : pts90ToUs(p.dts) });
      }
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    if (signal.aborted) throw signal.reason;
    return units;
  }

  /**
   * _preload_m2ts's checks for a sub-path clip (IG, TextST): the source to read it from once a level switch is done,
   * refusing a missing clip or one over the memory profile's preload limit (`constrainedMessage` on the constrained
   * profile, libbluray's own message otherwise).
   */
  private async subPathClipSource(clipId: string, constrainedMessage: string): Promise<{ source: FileSource | RemoteSource; path: string }> {
    while (this.switching) await this.switching; // read from the version a setLevel is putting in place
    const source = this.source;
    const path = streamPath(clipId);
    if (!source || !source.exists(path)) throw new DiscError('missing-file', `Missing sub-path clip ${path}`, [path]);
    if (source.size(path) > this.memory.igPreloadLimitBytes) {
      // desktop keeps libbluray's behaviour and message (PRELOAD_SIZE_LIMIT)
      throw new SubPathTooLargeError(path, isConstrained(this.memoryName) ? constrainedMessage : undefined);
    }
    return { source, path };
  }

  /**
   * _preload_m2ts for a TextST (and sub-path PG) clip: the whole clip read in aligned chunks of about 2 MB, each handed
   * to `onChunk` in order as it arrives.
   */
  private async readSubPathClip(clipId: string, signal: AbortSignal, onChunk: (bytes: Uint8Array) => void): Promise<void> {
    const { source, path } = await this.subPathClipSource(clipId, SUBTITLE_MEMORY_MESSAGE).catch((err: unknown) => {
      if (err instanceof DiscError && err.message === SUBTITLE_MEMORY_MESSAGE && !this.subtitleMemoryNotice) {
        this.subtitleMemoryNotice = true;
        this.notice('subtitle-memory', SUBTITLE_MEMORY_MESSAGE);
      }
      throw err;
    });
    const size = source.size(path);
    for (let offset = 0; offset < size; offset += SUB_PATH_CHUNK_BYTES) {
      signal.throwIfAborted();
      onChunk(await source.read(path, offset, Math.min(SUB_PATH_CHUNK_BYTES, size - offset), signal));
    }
    signal.throwIfAborted();
  }

  /** What PG's TextST half needs: the playing playlist's sub-paths, the disc's reads, FreeType and the clock's place. */
  private textStHost(): TextStHost {
    return {
      additions: this.deps.textStAdditions ?? true,
      subPathClip: (subPathId, subClipId) => this.session?.subPaths[subPathId]?.items[subClipId]?.clipId ?? null,
      subPathAt: (subPathId, subClipId, playlistUs) => {
        const s = this.session;
        const at = s ? subPathPlace(s.subPaths, s.timeline.items, subPathId, subClipId, Math.round((playlistUs * 45) / 1000)) : null;
        return at ? { clipId: at.clipId, clip90: at.clip45 * 2, out90: at.out45 * 2 } : null;
      },
      readSubPathClip: (clipId, signal, onChunk) => this.readSubPathClip(clipId, signal, onChunk),
      clipFontFiles: async (clipId) => {
        const source = this.source;
        if (!source) throw new DiscError('missing-file', 'No disc is open');
        return (await loadClips(source, [clipId])).get(clipId)?.fontFiles ?? [];
      },
      readAuxFont: async (fileId, signal) => {
        const source = this.source;
        const path = `BDMV/AUXDATA/${fileId}.OTF`; // nav_clip_textst_font
        if (!source || !source.exists(path)) return null;
        return source.read(path, 0, source.size(path), signal);
      },
      drawsText: this.deps.loadFreeType !== undefined,
      textStGlyphs: async () => {
        const load = this.deps.loadFreeType;
        if (!load) throw new Error('No FreeType for text subtitles');
        this.freeType ??= load();
        return createTextStGlyphs(await this.freeType);
      },
      locate: (playlistUs) => {
        const s = this.session;
        if (!s || s.encode || s.timeline.items.length === 0) return null;
        const { item, clipTime45 } = s.timeline.locate(playlistUs);
        return { index: item.index, clip90: clipTime45 * 2, in90: item.inTime * 2, out90: item.outTime * 2 };
      },
      changed: () => this.emitSubtitles(),
    };
  }

  /** Drops the navigator (and with it the VM and the registers) and releases a hold. */
  private stopNavigator(): void {
    const nav = this.navigator;
    if (!nav) return;
    this.navigator = null;
    this.navRegs = null;
    this.openGeneration++;
    nav.stop();
    if (this.pgRegs) this.bindPg(this.pgRegs);
    this.setHold(false);
    this.updateMenuState(false, false);
    this.deps.emit({ type: 'uoMask', masked: [] });
  }

  /**
   * A title, or the top menu for 0 (a menu call). After a raw playlist pick stopped the program, the navigator is rebuilt
   * and starts the title directly.
   */
  private playTitle(title: number): void {
    const nav = this.navigator;
    if (nav) {
      if (title === 0) nav.menuCall();
      else nav.playTitle(title);
      return;
    }
    const disc = this.disc;
    if (!disc) return;
    if (disc.format === 'dvd' && disc.dvd) {
      // after a title picked from the picker stopped the program, a fresh one goes to the menu or the title
      const dvd = this.createDvdNavigator(disc);
      this.navigator = dvd;
      if (!(title === 0 ? dvd.titleMenu() : dvd.playTitle(title))) this.stopNavigator();
      return;
    }
    const object = title === 0 ? disc.index.topMenu : disc.index.titles[title - 1]?.object;
    const held = this.takeHeldRegs();
    if (object?.kind === 'bdj' && this.bdjSupported) {
      this.enterBdj(title, held);
      return;
    }
    if (!disc.movieObjects || (disc.index.firstPlay.kind !== 'hdmv' && !this.bdjSupported)) return;
    const hdmv = this.createNavigator(disc, held ?? undefined);
    this.navigator = hdmv;
    if (!hdmv.startTitle(title)) this.stopNavigator();
  }

  /**
   * The held registers of the open disc, with the playback PSRs (audio, PG, angle) the viewer has since chosen on the
   * private registers; null when none are held for it.
   */
  private currentHeldRegs(): RegisterFile | null {
    const held = this.heldRegs;
    if (!held || held.disc !== this.disc) return null;
    if (this.pgRegs) {
      for (const r of [PSR.PRIMARY_AUDIO_ID, PSR.PG_STREAM, PSR.ANGLE_NUMBER]) {
        const v = this.pgRegs.psrRead(r);
        if (held.regs.psrRead(r) !== v) held.regs.psrWrite(r, v);
      }
    }
    return held.regs;
  }

  /** currentHeldRegs, handed to the program that now runs on them (they are no longer held). */
  private takeHeldRegs(): RegisterFile | null {
    const regs = this.currentHeldRegs();
    this.heldRegs = null;
    return regs;
  }

  private menuKey(key: MenuKey, repeat = false, phase?: 'press' | 'release'): void {
    if (this.bdj) {
      this.bdjUserInput(this.bdj, key === 'topMenu' ? BdVk.ROOT_MENU : MENU_KEY_VK[key], repeat, phase);
      return;
    }
    // a key's release and the colour keys mean something to a BD-J application only
    if (phase === 'release' || key === 'red' || key === 'green' || key === 'yellow' || key === 'blue') return;
    const nav = this.navigator;
    if (!nav) {
      // no program runs (a resume or a pick played the playlist directly): Top Menu starts the disc's menu again
      if (key === 'topMenu' && !this.refused('menuCall')) this.playTitle(0);
      return;
    }
    const op = MENU_KEY_UO[key] ?? (key === 'popup' ? (this.menuActive && this.popupAvailable ? 'popupOff' : 'popupOn') : undefined);
    if (op && this.refused(op)) return;
    if (nav instanceof DvdNavigator) {
      // a DVD's Top Menu key is its Title key, Pop-up its Menu key (the title set's root menu)
      if (key === 'topMenu') nav.titleMenu();
      else if (key === 'popup') nav.menuCall();
      else nav.userInput(MENU_KEY_VK[key]);
      return;
    }
    if (key === 'topMenu') this.playTitle(0);
    else if (!this.menuIdleWhilePaused(true)) nav.userInput(MENU_KEY_VK[key]);
  }

  /**
   * While the viewer has paused an HDMV title its menus take no input, as on a player (Pause On leaves the
   * interactive graphics inactive); `tell` says so. A menu call still works: it is not a menu operation.
   */
  private menuIdleWhilePaused(tell: boolean): boolean {
    if (this.state !== 'paused' || !(this.navigator instanceof Navigator)) return false;
    if (tell) this.notice('uo-masked', MENU_PAUSED_MESSAGE);
    return true;
  }

  /**
   * bd_user_input under a BD-J title: the root menu key is a menu call (bd_menu_call, checked against the menu call
   * mask), every other key goes to Java as BDJ_EVENT_VK_KEY, unfiltered by key interest and by the UO mask (libbluray
   * checks neither for BD-J titles at UO restriction RELAXED).
   */
  private bdjUserInput(entry: BdjTitle, vk: number, repeat: boolean, phase?: 'press' | 'release' | 'click'): void {
    const { bdjUserInput, UoRestriction } = entry.provider.input;
    const ctx = { level: UoRestriction.RELAXED, popupShown: false, isUoMasked: (op: UoOp) => entry.host.isUoMasked(op) };
    // a mouse click stays one event: Java makes its pressed, clicked and released from it
    if (this.deps.navigation !== 'libbluray' && phase !== 'click') {
      // A player sends a remote key's press and its release as two events, and no typed event (libbluray, below,
      // sends pressed, typed and released at once). A key with no phase (a tap on the on-screen remote) is both.
      const flags = phase === 'press' ? [BD_VK_KEY_PRESSED] : phase === 'release' ? [BD_VK_KEY_RELEASED] : [BD_VK_KEY_PRESSED, BD_VK_KEY_RELEASED];
      for (const flag of flags) {
        const input = bdjUserInput((vk | flag) >>> 0, ctx);
        if (input.kind !== 'none' && flag === BD_VK_KEY_PRESSED && !repeat) this.bdjLatency?.input(this.deps.nowMs(), entry.plane.version());
        if (input.kind === 'menuCall') this.bdjPlayTitle(entry, 0);
        else if (input.kind === 'event') entry.session.event(input.ev, input.param, repeat ? 'repeat' : undefined);
      }
      return;
    }
    if (phase === 'release') return;
    const input = bdjUserInput(vk, ctx);
    // a held key's repeats are not new presses; the first answer times the press
    if (input.kind !== 'none' && !repeat) this.bdjLatency?.input(this.deps.nowMs(), entry.plane.version());
    if (input.kind === 'menuCall') this.bdjPlayTitle(entry, 0);
    else if (input.kind === 'event') entry.session.event(input.ev, input.param, repeat ? 'repeat' : undefined);
  }

  /** Reports the plane turning visible or empty; a newly visible plane is a new menu for the ignored-tap rule. */
  private updateBdjMenu(entry: BdjTitle): void {
    const visible = entry.plane.visible();
    if (visible === entry.menuVisible) return;
    entry.menuVisible = visible;
    if (visible) {
      entry.taps.menuShown();
      entry.session.menuShown(); // a menu on screen is no hang, even with no playlist selected
    }
    this.deps.emit({ type: 'bdjMenu', visible });
  }

  /** A move selects the button under the pointer (bd_mouse_select) and reports it; a click also activates it. */
  private pointer(kind: 'move' | 'click', x: number, y: number): void {
    const px = Math.max(0, Math.min(0xffff, Math.round(x)));
    const py = Math.max(0, Math.min(0xffff, Math.round(y)));
    const entry = this.bdj;
    if (entry) {
      // bd_mouse_select → BDJ_EVENT_MOUSE; a click is then bd_user_input(BD_VK_MOUSE_ACTIVATE)
      const { BDJ_EVENT_MOUSE, bdjMouseParam } = entry.provider.input;
      entry.session.event(BDJ_EVENT_MOUSE, bdjMouseParam(px, py), kind === 'move' ? 'move' : undefined);
      if (kind === 'move') return;
      this.bdjUserInput(entry, BdVk.MOUSE_ACTIVATE, false, 'click');
      this.updateBdjMenu(entry);
      // only a tap on a shown menu can be ignored (the UI sends others only when the plane is empty)
      if (entry.menuVisible) entry.taps.tap(this.memory.bdjTapWindowMs);
      return;
    }
    const nav = this.navigator;
    if (!nav) return;
    if (this.menuIdleWhilePaused(kind === 'click' && this.menuActive)) return;
    // the button under the pointer on the page shown now, before the move or the activation can change the page
    const hit = nav.hitTest(px, py);
    nav.mouseSelect(px, py);
    if (kind === 'move') {
      this.deps.emit({ type: 'pointerTarget', button: hit });
      return;
    }
    nav.userInput(BdVk.MOUSE_ACTIVATE);
    if (hit === null && this.menuActive) this.deps.emit({ type: 'menuTapMissed' }); // the UI shows its controls for a touch that hit no button, so a tap on empty menu space is not silent
  }

  private onNavigatorEvent(e: NavigatorEvent): void {
    switch (e.type) {
      case 'uoMask':
        this.deps.emit({ type: 'uoMask', masked: [...e.mask] });
        break;
      case 'menu':
        this.updateMenuState(e.active, this.popupAvailable);
        break;
      case 'popup':
        this.updateMenuState(this.menuActive, e.available);
        break;
      case 'bdjTitle':
        if (this.bdjSupported) this.navigatorToBdj(e.title);
        else this.notice('bdj', this.bdjUnsupported('title'));
        break;
      case 'error':
        // The picker shows an 'error' event's message (PlayerScreen reads snapshot.error) once the session is gone.
        this.stopNavigator();
        this.teardownSession();
        this.deps.emit({ type: 'error', code: 'internal', message: e.message, paths: [] });
        this.setState('idle');
        break;
      case 'sound':
        this.soundsPlayed++;
        this.deps.emit({ type: 'soundEffect', id: e.id });
        break;
      default:
        break; // 'title' is for the menu UI
    }
  }

  /**
   * HDMV → BD-J (the navigator's _play_bdj). libbluray keeps the HDMV VM suspended under title_type bdj; here the
   * navigator is dropped once it has returned and the BD-J title runs on its registers, so GPRs and PSRs carry over. An
   * HDMV title selected later gets a new navigator on the same registers (_play_hdmv selects its movie object afresh).
   */
  private navigatorToBdj(title: number): void {
    const nav = this.navigator;
    this.enqueue(async () => {
      if (!nav || this.navigator !== nav) return;
      const regs = this.navRegs;
      this.stopNavigator();
      this.enterBdj(title, regs);
    });
  }

  private updateMenuState(active: boolean, popupAvailable: boolean): void {
    if (active === this.menuActive && popupAvailable === this.popupAvailable) return;
    this.menuActive = active;
    this.popupAvailable = popupAvailable;
    this.deps.emit({ type: 'menuActive', active, popupAvailable });
  }

  private navigationPort(): PlaybackPort {
    return {
      playPlaylist: (id, at) => this.playPlaylistFor('navigator', id, at),
      seekPlayItem: (item) => this.seekPlayItem(item),
      seekMark: (mark) => this.seekMark(mark),
      stopPlaylist: () => this.stopPlaylist(),
      hold: (on) => this.setHold(on),
      currentClipTime45: () => this.currentClipTime45(),
    };
  }

  /** The port a BD-J title (PlayerBdjHost) drives playback through; it does nothing once `live` turns false. */
  bdjPort(live: () => boolean = () => true): BdjPlaybackPort {
    return {
      playPlaylist: (id, at) => {
        if (!live()) return Promise.resolve(false);
        if (this.bdjStartup && this.bdjStartup.firstPlaylistMs === null) this.bdjStartup.firstPlaylistMs = this.sinceOpenMs();
        return this.playPlaylistFor('bdj', id, at);
      },
      seekPlayItem: (item) => {
        if (live()) this.seekPlayItem(item);
      },
      seekMark: (mark) => {
        if (live()) this.seekMark(mark);
      },
      seekTime45: (t) => {
        const s = this.session;
        if (live() && s && t >= 0 && t < s.timeline.duration45) this.enqueueNavSeek(s, ticks45ToUs(t));
      },
      stopPlaylist: () => {
        if (live()) this.stopPlaylist();
      },
      setRate: (rate) =>
        this.enqueue(async () => {
          // repeated starts are harmless: play() while playing changes nothing
          const s = this.session;
          if (!live() || s?.owner !== 'bdj' || this.state === 'ended' || this.state === 'error') return;
          const played = this.playedRate(rate);
          if (played !== 0 && played !== 1 && !this.held) {
            // the program's own fast forward, reverse or slow motion: no key to take and no mask to ask
            if (Math.abs(played) > 1) {
              if (this.slow) {
                this.endSlow();
                await this.pictureKept(() => this.startAt(this.clock.nowUs(), false, 'keep'));
              }
              this.scanAt(s, played);
            } else {
              this.endScan();
              await this.slowAt(s, played);
            }
            return;
          }
          const scanning = this.scan !== null;
          this.endScan();
          if (this.slow) {
            // the sound comes back with a re-read where the picture is
            this.endSlow();
            if (played === 0) this.pause();
            await this.pictureKept(() => this.startAt(this.clock.nowUs(), played !== 0, 'keep'));
            return;
          }
          if (played === 0) {
            if (!scanning) this.pause(); // a scan already holds the picture
          } else await this.play();
        }),
      playedRate: (rate) => (live() ? this.playedRate(rate) : rate === 0 ? 0 : 1),
      currentClipTime45: () => (live() ? this.currentClipTime45() : undefined),
      playlistOpen: () => live() && this.session !== null,
      playSound: (id) => {
        if (!live()) return;
        this.soundsPlayed++;
        this.deps.emit({ type: 'soundEffect', id });
      },
      setListener: (listener) => {
        if (live()) this.bdjListener = listener;
      },
    };
  }

  /** A playlist the navigator or a BD-J title asked for. */
  private async playPlaylistFor(caller: PlaylistCaller, id: string, at: PlayAt): Promise<boolean> {
    try {
      return await this.playPlaylist(id, at, caller);
    } catch (err) {
      // A clip that cannot be opened or decoded is an invalid playlist to the program (_open_playlist returns 0)
      if (!isMediaError(err)) throw err;
      this.reportError(err);
      if (!this.session) this.setState('idle');
      return false;
    }
  }

  private seekPlayItem(item: number): void {
    const s = this.session;
    if (s && item >= 0 && item < s.timeline.items.length) this.enqueueNavSeek(s, s.timeline.itemStartUs(item));
  }

  private seekMark(mark: number): void {
    const s = this.session;
    if (!s) return;
    try {
      this.enqueueNavSeek(s, s.timeline.markTimeUs(mark));
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
    }
  }

  private stopPlaylist(): void {
    this.openGeneration++; // also cancels an open that is still loading
    this.teardownSession();
    this.setState('idle');
  }

  /** _update_time_psr_from_stream: the clip time of the presentation position. */
  private currentClipTime45(): number | undefined {
    return this.session ? this.session.timeline.locate(this.clock.nowUs()).clipTime45 : undefined;
  }

  /** A seek the navigator asked for: the target is applied once the queued commands ran. */
  private enqueueNavSeek(s: Session, timeUs: number): void {
    this.navSeeksPending++;
    this.enqueue(async () => {
      try {
        if (this.session === s) await this.startAt(timeUs, this.wantPlaying);
      } finally {
        this.navSeeksPending--;
      }
    });
  }

  /** A user seek: libbluray's _seek_internal updates the chapter PSR for the packet the target time maps to. */
  private notifySeeked(targetUs: number): void {
    const s = this.session;
    const bdj = s?.owner === 'bdj' ? this.bdjListener : null;
    if (!s || (!this.navigator && !bdj)) return;
    const t = Math.min(Math.max(0, targetUs), Math.max(0, s.timeline.durationUs - 1));
    const at = s.timeline.locate(t);
    if (bdj) bdj.seeked(at.item.index, at.clipTime45);
    else this.navigator?.seeked(at.item.index, at.clipTime45);
  }

  /** Runs `work` after the queued commands, reporting a failure like a command's. */
  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      try {
        await work();
      } catch (err) {
        this.fail(err);
      }
    });
  }

  private setHold(on: boolean): void {
    if (on === this.held) return;
    this.held = on;
    if (on) this.syncProgramWait();
    this.deps.emit({ type: 'still', held: on });
    if (on) {
      this.ring?.setPlaying(false);
      this.clock.setRunning(false);
    } else if (this.state === 'playing') {
      const ring = this.session?.audioActive ? this.ring : null;
      if (ring) {
        ring.setPlaying(true);
        this.lastHeartbeat = ring.heartbeat();
        this.lastHeartbeatChangeMs = this.deps.nowMs();
      } else {
        this.clock.setRunning(true);
      }
    }
  }

  /**
   * PSR1 (primary audio stream) selects the audio and PSR3 the angle: the registers are the single source of both. A
   * program's write to PSR3 (SET_STREAM, BD-J's selectAngle) changes the angle that plays, as on a player; libbluray
   * only reports it to the application (BD_EVENT_ANGLE). While a multi-angle play item is on screen, a change to an
   * angle it does not have is not taken: PSR3 keeps its value (a player's "Procedure when change is requested").
   */
  private onPsrEvent(e: PsrEvent, regs: RegisterFile): void {
    if (e.type !== 'change' || regs !== (this.programRegs ?? this.dvdNavRegs)) return;
    if (e.psr === PSR.ANGLE_NUMBER && regs === this.programRegs) {
      const count = this.session ? this.angleCountOnScreen(this.session) : 1;
      if (count > 1 && (e.newValue & 0xff) > count) {
        const old = e.oldValue & 0xff;
        regs.psrWrite(PSR.ANGLE_NUMBER, old >= 1 && old <= count ? old : 1);
        return;
      }
      const angle = (regs.psrRead(PSR.ANGLE_NUMBER) & 0xff) - 1;
      this.enqueue(() => this.applyAngle(angle));
      return;
    }
    if (e.psr !== PSR.PRIMARY_AUDIO_ID) return;
    const index = regs.psrRead(PSR.PRIMARY_AUDIO_ID) & 0xfff;
    this.enqueue(() => this.applyAudio(index));
  }

  /** Presentation follows the clock: tell the navigator about item and chapter changes and about the end of a still item. */
  private syncNavigator(s: Session): void {
    if (s.owner === 'bdj') {
      this.syncBdj(s);
      return;
    }
    const nav = this.navigator;
    if (!nav || (this.state !== 'playing' && this.state !== 'paused') || this.held) return;
    const now = this.clock.nowUs();
    const { item } = s.timeline.locate(now);
    if (item.index !== this.navItem) {
      this.navItem = item.index;
      this.navEndReported = null;
      nav.playItemChanged(item.index);
    }
    // _playmark_reached: every mark passed since the last look, ENTRY or LINK, is one chapter PSR update
    let marksReached = false;
    // not while a seek of the navigator is still queued: the old position would report marks the program has left behind
    while (this.navSeeksPending === 0 && this.navNextMark >= 0 && now > s.timeline.markTimeUs(this.navNextMark)) {
      marksReached = true;
      this.navNextMark = this.navNextMark + 1 < s.timeline.markCount ? this.navNextMark + 1 : -1;
    }
    if (marksReached) {
      const clipTime45 = s.timeline.locate(now).clipTime45;
      nav.markReached(item.index, lookupSpn(this.disc?.clips.get(s.playItems[item.index]!.clipId), clipTime45, true));
    }
    const stillMode = s.playItems[item.index]?.stillMode ?? 0;
    if (this.state === 'playing' && stillMode !== 0 && this.navEndReported !== item.index && now >= s.timeline.itemStartUs(item.index) + ticks45ToUs(item.outTime - item.inTime) - STILL_MARGIN_US) {
      this.navEndReported = item.index;
      nav.playItemEnded(item.index);
    }
  }

  /** syncNavigator for a BD-J title: item changes, the marks passed and the position (bd_set_scr), and play-item stills. */
  private syncBdj(s: Session): void {
    const listener = this.bdjListener;
    if (!listener || (this.state !== 'playing' && this.state !== 'paused')) return;
    const still = this.bdjStill;
    if (still) {
      // a time still ends as a player's bd_read_skip_still after BD_EVENT_STILL_TIME ends it: on into the next item
      if (still.untilMs === null || this.deps.nowMs() < still.untilMs) return;
      this.releaseBdjStill();
    }
    if (this.held) return;
    const now = this.clock.nowUs();
    const { item, clipTime45 } = s.timeline.locate(now);
    if (item.index !== this.navItem) {
      this.navItem = item.index;
      this.navEndReported = null;
      listener.playItemChanged(item.index);
    }
    const marks: number[] = [];
    while (this.navSeeksPending === 0 && this.navNextMark >= 0 && now > s.timeline.markTimeUs(this.navNextMark)) {
      marks.push(this.navNextMark);
      this.navNextMark = this.navNextMark + 1 < s.timeline.markCount ? this.navNextMark + 1 : -1;
    }
    if (marks.length > 0) listener.marksReached(marks, item.index, lookupSpn(this.disc?.clips.get(s.playItems[item.index]!.clipId), clipTime45, true));
    if (this.navSeeksPending === 0) listener.position(item.index, clipTime45); // not the old position while a seek is queued
    // _bd_read_locked: at the end of a still play item the read stops (BD_EVENT_STILL_TIME), under BD-J as under HDMV
    const pi = s.playItems[item.index];
    if (this.state === 'playing' && pi && pi.stillMode !== 0 && this.navEndReported !== item.index && now >= s.timeline.itemStartUs(item.index) + ticks45ToUs(item.outTime - item.inTime) - STILL_MARGIN_US) {
      this.navEndReported = item.index;
      // the time still's timer runs on wall time (nowMs): libbluray leaves it to the application (BD_EVENT_STILL_TIME)
      const carried = this.stillCarried?.item === item.index ? this.stillCarried : null;
      this.stillCarried = null;
      this.bdjStill = carried ?? { item: item.index, untilMs: pi.stillMode === STILL_TIME ? this.deps.nowMs() + pi.stillTime * 1000 : null };
      this.setHold(true);
    }
  }

  /**
   * Under a BD-J interactive title that asked for `key` in its key interest table, the key goes to the title's
   * applications and the player does not perform the operation or check its mask, as on a player. True when an
   * application received it. False when the title did not ask, or no application received the key (no listener for
   * it and no focused scene): the player then performs the operation under the masks.
   */
  private async bdjTakesKey(key: keyof typeof BDJ_PLAYBACK_KEYS): Promise<boolean> {
    const entry = this.bdj;
    const [bit, code] = BDJ_PLAYBACK_KEYS[key];
    if (!entry?.booted || !entry.host.wantsKey(bit)) return false;
    const taken = await new Promise<boolean>((resolve) => {
      const cancel = (this.deps.setTimer ?? defaultSetTimer)(BDJ_KEY_WAIT_MS, () => resolve(true));
      void entry.session.key(code).then((answer) => {
        cancel();
        resolve(answer);
      });
    });
    return taken || this.bdj !== entry;
  }

  /**
   * Still Off, a player's operation to release a still and go on: it only acts while a play item's still holds the
   * picture (an HDMV title's or a BD-J title's), and not where the disc masks it. True when a still was held, so the
   * key that asked (Play or Next) does nothing else.
   */
  private stillOff(): boolean {
    const nav = this.navigator;
    const held = this.bdjStill !== null || (nav instanceof Navigator && nav.inStill);
    if (!held) return false;
    if (this.refused('stillOff')) return true;
    if (this.bdjStill) this.releaseBdjStill();
    else if (nav instanceof Navigator) nav.stillOff();
    return true;
  }

  /**
   * Where a viewer's seek or chapter skip to `timeUs` lands: at the start of the play item it falls in, when that item
   * is another than the one playing and has `random_access_flag` set, as on a player; else at `timeUs`.
   */
  private viewerSeekTarget(timeUs: number): number {
    const s = this.session;
    if (!s || s.encode || s.playItems.length < 2) return timeUs;
    const target = s.timeline.locate(Math.max(0, timeUs)).item.index;
    if (target === s.timeline.locate(Math.max(0, this.clock.nowUs())).item.index) return timeUs;
    return s.playItems[target]?.randomAccessFlag ? s.timeline.itemStartUs(target) : timeUs;
  }

  private releaseBdjStill(): void {
    if (!this.bdjStill) return;
    this.bdjStill = null;
    this.setHold(false);
  }

  /**
   * _find_next_playmark at read position `sPos` (title packets): the first mark whose packet lies after it. Marks are
   * then reached by time (syncNavigator, syncBdj). Under BD-J (`bdj`) a mark later than the start `startUs` is the next
   * one even when its packet is `sPos` (the same EP interval), as for a player that reports marks by time: libbluray
   * skips it, and a disc that waits for it (a top menu drawn on the mark a quarter second after its loop's start)
   * never goes on. HDMV keeps libbluray's rule: its marks only update the chapter PSR, which is read from the packet.
   */
  private nextMarkAt(mpls: Mpls, sPos: number, timeline: Timeline, startUs: number, bdj: boolean): number {
    const next = nextPlaymark(sPos, mpls.marks, mpls.playItems, this.disc?.clips);
    if (!bdj) return next;
    const end = next < 0 ? timeline.markCount : next;
    for (let k = 0; k < end; k++) if (timeline.markTimeUs(k) > startUs) return k;
    return next;
  }

  /**
   * Whether an audio entry of one of the disc's playlists is on a synchronous sub-path of that playlist (read by the
   * pipeline's second reader). The procedures hand over an entry alone, so the disc's entries are gathered once.
   */
  private syncSubPathAudio(entry: StreamEntry): boolean {
    const disc = this.disc;
    if (!disc) return false;
    if (this.syncAudio?.disc !== disc) {
      const entries = new WeakSet<StreamEntry>();
      for (const mpls of disc.playlists.values()) {
        for (const item of mpls.playItems) for (const e of item.stn.audio) if (onSyncSubPath(e, mpls.subPaths)) entries.add(e);
      }
      this.syncAudio = { disc, entries };
    }
    return this.syncAudio.entries.has(entry);
  }

  /**
   * Without a disc program, the stream _update_clip_psrs would choose for the preferred audio language (PSR16 of the
   * private registers, the person's disc preference): the first playable audio stream of `item` in that language, or
   * null for no preference or none in it (the first playable stream then plays).
   */
  private preferredAudio(item: PlayItem, regs: RegisterFile | null = this.pgRegs): number | null {
    if (regs && this.streamRules && this.disc?.format !== 'dvd') return chooseAudioStream(regs, item.stn.audio, this.streamRules);
    const lang = regs?.psrRead(PSR.AUDIO_LANG) ?? 0xffffff;
    if (lang === 0xffffff) return null;
    const i = item.stn.audio.findIndex((a) => PLAYABLE_AUDIO.has(a.codingType) && langToUint32(a.lang) === lang);
    return i >= 0 ? i + 1 : null;
  }

  /** s_pos after _seek_internal to playlist time `timeUs`: the title packet of the EP map entry at or before it. */
  private titlePktAt(timeline: Timeline, playItems: readonly PlayItem[], timeUs: number): number {
    const clips = this.disc?.clips;
    const { item, clipTime45 } = timeline.locate(timeUs);
    const geometry = itemPackets(playItems, clips)[item.index]!;
    const clip = clips?.get(playItems[item.index]!.clipId);
    return geometry.titlePkt + (clip ? lookupSpn(clip, clipTime45, true) - geometry.startPkt : 0);
  }

  /**
   * s_pos once a playlist opened at `at` (_open_playlist, then bd_seek_playitem / bd_seek_mark / bd_seek): 0 at its
   * start, an item's title_pkt, a mark's, or the packet of a time.
   */
  private openTitlePkt(mpls: Mpls, timeline: Timeline, at: PlayAt, startUs: number): number {
    const clips = this.disc?.clips;
    if (at.item !== undefined && at.item >= 0 && at.item < timeline.items.length) {
      if (at.clipTime45 !== undefined) return this.titlePktAt(timeline, mpls.playItems, startUs);
      return itemPackets(mpls.playItems, clips)[at.item]!.titlePkt;
    }
    if (at.mark !== undefined && at.mark >= 0 && at.mark < mpls.marks.length) {
      return markTitlePkt(mpls.marks[at.mark]!, itemPackets(mpls.playItems, clips), mpls.playItems, clips);
    }
    return 0;
  }

  /**
   * `caller`: the navigator or a BD-J title asked for it. Then the result says whether the playlist exists, and the
   * program is told of the start (playlistStarted) synchronously, before the first await. A BD-J title's playlist opens
   * paused until Java starts it (bdj_wait_start). `audio`: the audio stream to play when it names a playable one (a
   * place's PSR1), over the program's PSR1. `restart`: the playlist that plays starts again on another version of the
   * disc (setLevel): the program is not told of a start, mark tracking goes on, and it plays only when it was playing.
   */
  private async playPlaylist(
    playlistId: string,
    at: PlayAt = {},
    caller: PlaylistCaller = 'user',
    audio: number | null = null,
    restart: Pick<RestartPoint, 'autoplay' | 'endReported' | 'still' | 'angle'> | null = null,
  ): Promise<boolean> {
    const viaNavigator = caller !== 'user';
    let source = this.source;
    let mpls = this.disc?.playlists.get(playlistId);
    if (!source || !mpls || mpls.playItems.length === 0) {
      if (viaNavigator) return false;
      throw new DiscError('missing-file', `Playlist ${playlistId} is not available.`, [playlistPath(playlistId)]);
    }
    const generation = ++this.openGeneration;
    this.teardownSession();
    const timeline = new Timeline(mpls.playItems, mpls.marks);
    const startUs = this.startTimeUs(timeline, at);
    const chapters = timeline.chapters(mpls.marks);
    const startItem = at.item !== undefined && at.item >= 0 && at.item < timeline.items.length ? at.item : timeline.locate(startUs).item.index;
    // a restart goes on where presentation was: the end of a still item already reported is not reported again
    this.navEndReported = restart ? restart.endReported : null;
    this.releaseBdjStill();
    this.stillCarried = restart?.still ?? null;
    const openPkt = this.openTitlePkt(mpls, timeline, at, startUs);
    if (!restart) {
      this.navItem = startItem;
      this.navNextMark = this.nextMarkAt(mpls, openPkt, timeline, startUs, caller === 'bdj');
      if (caller === 'navigator' && this.navigator) this.navigator.playlistStarted(playlistId, startItem);
      if (caller === 'bdj') this.bdjListener?.playlistStarted(playlistId, startItem);
    }
    this.setState('loading');
    // every angle's clip information: an angle change reads another clip of the same item
    const clipIds = [...new Set(mpls.playItems.flatMap((p) => [p.clipId, ...p.angleClipIds]))];
    let clips: Awaited<ReturnType<typeof loadClips>>;
    let version = this.levelVersion;
    // a DVD's titles have no clip information: its pipeline reads the IFO files' cells and NAV packs instead
    const dvd = this.disc?.format === 'dvd' ? (this.disc.dvd ?? null) : null;
    // nor have an HD DVD's: its pipeline reads each clip's time map, loaded when the disc opened
    const hddvd = this.disc?.format === 'hddvd' ? (this.disc.hddvd ?? null) : null;
    // nor has a Video CD's track: its pipeline reads the track's sectors
    const vcd = this.disc?.vcd ?? null;
    // nor a Super Audio CD's album: its pipeline reads an area's sound sectors
    const sacd = this.disc?.format === 'sacd' ? (this.disc.sacd ?? null) : null;
    for (;;) {
      if (dvd || hddvd || vcd || sacd) {
        clips = new Map();
        break;
      }
      let loaded: typeof clips | null = null;
      let failure: unknown = null;
      try {
        loaded = await loadClips(source, clipIds);
        await checkStreamReadable(source, clipIds[0]);
      } catch (err) {
        failure = err;
      }
      if (version === this.levelVersion && !this.switching && source === this.source) {
        if (failure !== null || !loaded) throw failure;
        clips = loaded;
        break;
      }
      // setLevel replaced the disc's version under this open: it goes on, on the new version, once that is in place
      // (a stale open, superseded meanwhile, gives up)
      while (this.switching) await this.switching;
      if (generation !== this.openGeneration) return true;
      const nextSource = this.source;
      const nextMpls = this.disc?.playlists.get(playlistId);
      if (!nextSource || !nextMpls) return true; // the switch failed: the disc closed
      source = nextSource;
      mpls = nextMpls;
      version = this.levelVersion;
    }
    // the clip information of clips that audio on a synchronous sub-path is read from: their EP maps place the second
    // reader. One that can't be read is left out, and its clip is read from its start instead.
    const subAudioClips = [...new Set(mpls.playItems.flatMap((p) => p.stn.audio.filter((e) => onSyncSubPath(e, mpls.subPaths)).flatMap((e) => mpls.subPaths[e.subPathId]!.items.flatMap((i) => i.clips.map((c) => c.clipId)))))].filter((id) => !clips.has(id));
    if (subAudioClips.length > 0) {
      const more = await Promise.all(subAudioClips.map((id) => loadClips(source, [id]).catch(() => null)));
      if (generation !== this.openGeneration) return true;
      clips = new Map([...clips, ...more.flatMap((m) => (m ? [...m] : []))]);
    }
    if (generation !== this.openGeneration) return true; // superseded while loading
    if (dvd && this.dvdSpu) {
      // the subpicture plane is the title set's picture size: 720×576 for PAL, 720×480 for NTSC
      const attributes = dvdTitleCells(dvd, playlistId)?.attributes ?? dvd.titleSets[0]?.attributes;
      if (attributes) this.dvdSpu.resize(720, attributes.video.system === 'pal' ? 576 : 480);
      // units are kept by playlist time: another playlist's (a menu's forced buttons, the last title's subtitles) must
      // never show on this one's clock. The same playlist opened again (a reopen at the same time) keeps them.
      if (this.dvdSpuPlaylist !== playlistId) this.dvdSpu.reset();
      this.dvdSpuPlaylist = playlistId;
    }
    if (this.hddvdSpu) {
      // as a DVD's: a subtitle of the title played before must never show on this one's clock
      if (this.dvdSpuPlaylist !== playlistId) this.hddvdSpu.reset();
      this.dvdSpuPlaylist = playlistId;
    }
    const names = hddvd ? hddvdNames(hddvd, playlistId) : null;

    const choice = chooseStreams(mpls.playItems[0].stn);
    // a Super Audio CD's album has no video stream at all: it plays on its sound alone (every other playlist without a
    // video stream is refused, as before)
    const audioOnly = sacd !== null && mpls.playItems.every((item) => item.stn.video.length === 0);
    // The video is the start item's: each play item has its own stream table, and the session plays the run of items
    // whose video is the same (videoSpan); at an item of another coding type, format or rate the playlist opens again.
    const span = dvd || hddvd || vcd || sacd ? { start: 0, end: mpls.playItems.length } : videoSpan(mpls.playItems, startItem);
    const video = chooseStreams(mpls.playItems[startItem]!.stn).video ?? choice.video;
    const album = sacd ? sacdPlaylists(sacd).summaries.find((p) => p.id === playlistId) : undefined;
    const offered = sacd ? this.sacdOffered(sacd, mpls) : null;
    if (!video && !audioOnly) {
      this.deps.emit({ type: 'error', code: 'no-video', message: 'This playlist has no video stream.', paths: [] });
      if (viaNavigator) {
        this.setState('idle'); // nothing loads any more, and the program may end here
        return false;
      }
      this.setState('error');
      return true;
    }
    if (!choice.audio && choice.unsupportedAudio.length > 0) {
      const codec = [...new Set(choice.unsupportedAudio.map((a) => streamCodingName(a.codingType)))].join(', ');
      this.deps.emit({ type: 'unsupported', kind: 'audio', codec, message: `This playlist's audio (${codec}) can't be played yet, so video will play without sound.` });
    }
    // libbluray opens a playlist whatever its video: one the browser can't decode plays without a picture (audio,
    // subtitles, menus and the clock run), with a notice once per disc. With nothing else playable either it still plays,
    // silent black, as libbluray does (some HDMV programs expect the playlist to run to its end); UnsupportedCodecError stays for a decoder whose configuration fails.
    // MPEG-1, MPEG-2 and VC-1 have a picture through the WASM decoder while it can run here and hasn't failed on this disc.
    const picture = video !== null && canDecodeVideo(video.codingType, this.deps.videoWasm !== undefined && !this.videoWasmFailed);
    // With a disc program (HDMV or BD-J) the audio stream register (PSR1) decides, when it names a playable stream
    let audioIndex = choice.audioIndex;
    let audioEntry = choice.audio;
    // a first item with no audio at all (a silent opening) takes the stream of the first item that has a playable one:
    // the items without it play silence on the audio clock (audioItemStarted)
    let audioItem = mpls.playItems[0];
    if (!audioEntry && choice.unsupportedAudio.length === 0) {
      for (const item of mpls.playItems) {
        const later = chooseStreams(item.stn);
        if (later.audio) {
          audioIndex = later.audioIndex;
          audioEntry = later.audio;
          audioItem = item;
          break;
        }
        if (later.unsupportedAudio.length > 0) break;
      }
    }
    // a DVD's program chooses through PSR1 too (a menu's SetSTN, the title's choice restored after a menu), when it
    // names a stream of the playlist; until then the viewer's language decides
    const dvdAudio = (this.dvdNavRegs?.psrRead(PSR.PRIMARY_AUDIO_ID) ?? 0) & 0xfff;
    const dvdWanted = dvdAudio > 0 && audioEntryFor(mpls.playItems[startItem], dvdAudio, mpls.subPaths) ? dvdAudio : null;
    // an album starts in the area the output can play: its multichannel one on more than two channels, else stereo
    const albumAreas = sacd ? sacdPlaylistAreas(sacd, mpls) : [];
    const albumKind = (this.ring?.channels ?? 2) > 2 ? 'multichannel' : 'stereo';
    const albumWanted = offered ? (offered.find((n) => albumAreas[n - 1]?.kind === albumKind) ?? offered[0] ?? null) : null;
    const wanted = (audio ?? this.programRegs?.psrRead(PSR.PRIMARY_AUDIO_ID) ?? dvdWanted ?? (offered ? albumWanted : this.preferredAudio(mpls.playItems[startItem]!)) ?? 0) & 0xfff;
    // At a level the program's PSR1 counts the original's streams, and the level's one stream is its 1: the stream the
    // level carries plays whatever PSR1 says, and another wanted one asks the page to switch the level's audio.
    const carried = levelAudioOf(this.discSpec);
    const programWants = carried !== null && audio === null && this.programRegs !== null;
    if (programWants && wanted > 0 && wanted !== carried) this.wantLevelAudio(wanted);
    const wantedEntry = wanted > 0 && !programWants ? audioEntryFor(mpls.playItems[startItem], wanted, mpls.subPaths) : null;
    if (wantedEntry && PLAYABLE_AUDIO.has(wantedEntry.codingType) && (!offered || offered.includes(wanted))) {
      audioIndex = wanted;
      audioEntry = wantedEntry;
    } else if (offered) {
      // an album plays only a stream it offers: the first, when the one wanted is not
      audioIndex = offered[0] ?? null;
      audioEntry = audioIndex !== null ? audioEntryFor(mpls.playItems[0], audioIndex) : null;
    }
    // without a program the private registers keep the stream that plays, which a saved place reads (readPlace)
    if (!this.programRegs && audioIndex !== null) this.pgRegs?.psrWrite(PSR.PRIMARY_AUDIO_ID, audioIndex);
    const audioActive = audioEntry !== null && this.ring !== null;
    if (audioEntry && !this.ring) this.notice('audio-disabled', 'Audio output is not available, so video will play without sound.');

    // A 3D playlist (a Blu-ray's, with a second view for some play item): played in 3D when a 3D output is chosen, the
    // device decodes pairs in time, and the second view's clips are there to read (a quality level has none).
    let stereo: Session['stereo'];
    let dependentClips: PipelineConfig['dependentClips'];
    if (!dvd && !hddvd && !vcd && picture && video.codingType === CodingType.AVC) {
      const dependents = mpls.playItems.map((_, i) => dependentClip(mpls, i));
      if (dependents.some((d) => d !== null)) {
        stereo = { on: false, failed: false, baseViewIsRight: mpls.baseViewIsRight, pairs: 0, offsets: new StereoOffsets(1e6 / (frameRateOf(video.rate) ?? 24_000 / 1001)), pgSequences: mpls.dependentVideo.map((d) => d?.pgOffsetSequences ?? []) };
        if (this.stereoWanted) {
          const ids = [...new Set(dependents.flatMap((d) => (d ? [d.clipId] : [])))];
          const there = ids.filter((id) => source.exists(streamPath(id)));
          let loaded: typeof clips | null = null;
          try {
            if (there.length > 0) loaded = await loadClips(source, there);
          } catch (err) {
            this.deps.log?.(`3D: the second view's clip information could not be read: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (generation !== this.openGeneration) return true; // superseded while loading
          if (loaded) {
            clips = new Map([...clips, ...loaded]);
            dependentClips = dependents;
            stereo.on = true;
          } else {
            stereo.failed = true;
            this.stereoNotice('stereo-failed', STEREO_FAILED_MESSAGE);
          }
        } else if (this.stereoDisabled === 'failed') stereo.failed = true; // said when it failed
        else if (this.stereoMode !== 'off') this.stereoNotice('stereo-slow', STEREO_SLOW_MESSAGE);
      }
    }
    // a Video CD's picture is 4:3 whatever its sequence header says of its pixels (a Super Video CD states its shape)
    const decoder = picture && video ? this.createVideoDecoder(video.codingType, { ...(this.disc?.format === 'vcd' ? { displayAspect: 4 / 3 } : {}), stereo: stereo?.on === true }) : null;
    const ref: { current: Session | null } = { current: null };
    const delivered = (ptsUs: number): void => {
      if (ref.current && ptsUs > ref.current.deliveredEndUs) ref.current.deliveredEndUs = ptsUs;
    };
    // picture-in-picture: the windows the playlist lays out for secondary video carried in the main clip
    const windows = dvd || !picture ? [] : pipWindows(mpls, timeline);
    const pip: Session['pip'] =
      windows.length > 0
        ? {
            windows,
            video: new SecondaryVideo({
              // in software where the browser can: a window's luma key reads the frames' planes
              createDecoder: (codingType) => this.createVideoDecoder(codingType, { preferSoftware: true }),
              failed: (message) => this.deps.log?.(`The picture-in-picture video can't be decoded: ${message}`),
            }),
            sent: '',
          }
        : null;
    // secondary audio: the streams the play items carry in their own clips, in a codec the player decodes
    const secondaryStreams = new Map<number, number>();
    if (!dvd) {
      for (const item of mpls.playItems) {
        item.stn.secondaryAudio.forEach((e, n) => {
          if ((e.streamType === 1 || e.streamType === 3) && SECONDARY_AUDIO.has(e.codingType) && !secondaryStreams.has(n + 1)) secondaryStreams.set(n + 1, e.codingType);
        });
      }
    }
    const secondaryAudio: Session['secondaryAudio'] = secondaryStreams.size > 0 ? { streams: secondaryStreams, mixed: null, decoder: null, decoderType: -1, failed: false, sent: '' } : null;
    const sinks: PipelineSinks = {
      video: (u) => {
        if (ref.current && u.inRange && u.ptsUs > ref.current.videoReadUs) ref.current.videoReadUs = u.ptsUs;
        if (ref.current) this.onVideoUnit(ref.current, u);
      },
      audio: (u) => {
        delivered(u.ptsUs);
        if (ref.current && u.ptsUs > ref.current.audioReadUs) ref.current.audioReadUs = u.ptsUs;
        if (ref.current) this.onAudioUnit(ref.current, u);
      },
      ig: (u) => {
        delivered(u.ptsUs);
        // units of a superseded session or a torn-down navigator are dropped
        if (ref.current && ref.current === this.session) this.navigator?.pushIg(u);
      },
      pg: (u) => {
        delivered(u.ptsUs);
        // outside the play item's IN/OUT time PG is filtered out, as libbluray's m2ts_filter does; a DVD's subpicture
        // units go to its subpicture control through the same PSR2 selection
        if (ref.current && ref.current === this.session && u.inRange) this.pg?.push(u);
      },
      // A Blu-ray's pipeline hands over every PG stream in the clip, so a subtitle switch needs no new read, as on a
      // player, which feeds its subtitle decoder by PID beside the others. Off for the comparisons with libbluray,
      // which re-reads.
      ...(this.deps.navigation !== 'libbluray'
        ? {
          pgStreams: (pid: number, u: PipelineUnit) => {
            delivered(u.ptsUs);
            if (ref.current && ref.current === this.session && u.inRange) this.pg?.pushStream(pid, u);
          },
        }
        : {}),
      ...(dvd
        ? {
          nav: (pci: Pci, _dsi: Dsi | null, atUs: number) => {
            const nav = this.navigator;
            if (ref.current && ref.current === this.session && nav instanceof DvdNavigator) nav.pushNav(pci, atUs);
          },
        }
        : {}),
      itemStarted: (index, startUs) => {
        if (ref.current) this.audioItemStarted(ref.current, index);
        if (ref.current) this.pgItemStarted(ref.current, index, startUs);
      },
      ...(pip
        ? {
            secondaryVideo: (u: PipelineSecondaryUnit) => {
              if (ref.current) pip.video.push(u);
            },
          }
        : {}),
      ...(secondaryAudio
        ? {
            secondaryAudio: (u: PipelineSecondaryUnit) => {
              if (ref.current) this.onSecondaryAudioUnit(ref.current, u);
            },
          }
        : {}),
      stereoFailed: (reason) => {
        if (ref.current) this.stereoFailed(ref.current, reason);
      },
      isFull: () => ref.current !== null && this.isFull(ref.current),
      ended: () => {
        pip?.video.end();
        if (ref.current) this.onPipelineEnded(ref.current);
      },
      failed: (err) => {
        if (ref.current && ref.current === this.session) this.fail(err);
      },
    };
    const audioStream = audioActive ? audioIndex : null;
    const angle = dvd ? 0 : this.openingAngle(playlistId, restart?.angle ?? null);
    const pipeline: SessionPipeline = dvd
      ? new DvdPipeline({ dvd, playlistId, playlist: mpls, timeline, source, audioStream, readVideo: picture }, sinks)
      : hddvd
        ? new HdDvdPipeline({ disc: hddvd, playlistId, playlist: mpls, timeline, source, audioStream, readVideo: picture }, sinks)
        : vcd
          ? new VcdPipeline({ disc: vcd, playlistId, playlist: mpls, timeline, audioStream, readVideo: picture }, sinks)
          : sacd
            ? new SacdPipeline({ disc: sacd, source, playlist: mpls, audioStream }, sinks)
            : new PlaybackPipeline({ source, timeline, clips, videoPid: video?.pid ?? 0, endItem: span.end, subPaths: mpls.subPaths, readVideo: picture, playItems: mpls.playItems, audioStream, igStream: this.igStreamNumber(), angle, ...(dependentClips ? { dependentClips } : {}) }, sinks);
    const session: Session = {
      playlistId,
      angle,
      angleCountSent: 0,
      pip,
      secondaryAudio,
      owner: caller,
      timeline,
      chapters: names ? chapters.map((c) => named(c, names.chapters[c.index])) : album ? chapters.map((c) => named(c, album.chapterNames[c.index])) : chapters,
      tracks: album && offered
        ? audioTracks(mpls.playItems[0].stn).filter((t) => offered.includes(t.index)).map((t) => named(t, album.audioNames[t.index - 1]))
        : audioTracks((mpls.playItems[startItem].stn.audio.length > 0 ? mpls.playItems[startItem] : audioItem).stn, undefined, levelAudioOf(this.discSpec) === null ? mpls.subPaths : undefined).map((t) => named(t.playable || !names?.audioCodecs[t.index - 1] ? t : { ...t, codec: names.audioCodecs[t.index - 1]! }, names?.audio[t.index - 1])),
      audioOnly,
      videoCodingType: video?.codingType ?? 0,
      videoSpan: span,
      spanEnded: false,
      ...(stereo ? { stereo } : {}),
      decoder,
      wasmSkip: decoder instanceof WasmVideoDecoder ? { frameUs: 1e6 / (frameRateOf(video?.rate ?? 0) ?? 30_000 / 1001), on: false, early: 0, onUs: 0, lastUs: null, slowSent: false, blankUs: 0, blankLastMs: null } : null,
      pipeline,
      videoCodecPrivate: null,
      encode: null,
      playItems: mpls.playItems,
      subPaths: mpls.subPaths,
      audioStream: audioIndex,
      audioDecoders: new Map(),
      audioDecoderLoads: new Map(),
      audioErrorsInRow: 0,
      failedAudioTypes: new Set(),
      audioErrorDisabled: false,
      audioActive,
      decimator: null,
      resampler: null,
      videoState: 'unconfigured',
      pendingVideo: [],
      dropBeforeUs: 0,
      audioReadUs: -Infinity,
      videoReadUs: -Infinity,
      deliveredEndUs: -Infinity,
      readEndUs: -Infinity,
      blankComposited: false,
      eof: false,
      flushed: false,
      flushStarted: false,
      audioStalledBeat: null,
      audioRecoveryQueued: false,
      element: null,
      startedAtUs: 0,
      startClips: [clips.get(angleClip(mpls.playItems[startItem]!, angle).clipId)].filter((c): c is Clpi => c !== undefined),
      videoRate: video?.rate ?? 0,
      elementHdr: false,
      shaderHeldQuery: null,
      canvasRefused: false,
      byPreference: false,
      elementQuery: null,
      videoFormat: video?.format ?? 0,
      interlaced: decoder !== null && isInterlacedFormat(video?.format ?? 0),
      deinterlace: null,
      bob: null,
    };
    ref.current = session;
    this.deinterlaceWoven = null;
    if (session.interlaced) session.deinterlace = this.startDeinterlace(session);
    if (session.interlaced && !session.deinterlace && this.deinterlaceWoven === null) {
      // WebGL draws in software: the fields are made whole on the CPU, at field rate
      session.bob = new FieldBob(1e6 / (frameRateOf(session.videoRate) ?? 30_000 / 1001) / 2, this.deps.makeVideoFrame);
    }
    if (decoder) this.wireDecoder(session, decoder);
    this.session = session;
    this.audioDecodeErrors = 0;
    this.audioCodec = null;
    this.clearAudioDecoding();
    this.sentPgTracks = '';
    this.compositor?.startPlaylist?.(picture);
    // an album draws no picture: the canvas shows the background, never what was on it before
    if (audioOnly) this.compositor?.drawVideo(null);
    // no visualizer outlives the playlist it was made for, whatever path led here
    this.dropVisualizer();
    // its visualizer starts a step down on a phone, and sees the sound as the ring takes it
    if (audioOnly) {
      this.visualizer = new AlbumVisualizer(this.ring?.sampleRate ?? OUTPUT_SAMPLE_RATE, this.visualizerMode, isConstrained(this.memoryName) ? 1 : 0);
      this.visualizerTickMs = null;
      this.visualizerDrawn = null;
      this.audioWriter?.setTap(this.visualizerTap);
      this.compositor?.clearVisualizer?.();
    }
    // the disc's no-picture notice, only for a playlist that opened (one that failed to open does not use it up)
    if (!picture && video && this.noPictureNotice === 'unsent') {
      this.noPictureNotice = 'shown';
      this.deps.emit({ type: 'unsupported', kind: 'video', codec: streamCodingName(video.codingType), message: NO_PICTURE_MESSAGE, noPicture: true });
    } else if (picture && this.noPictureNotice === 'shown') {
      this.noPictureNotice = 'cleared'; // the picture is back: the notice goes, and this disc does not show it again
      this.deps.emit({ type: 'noticeCleared', code: 'no-picture' });
    }
    if (audioOnly) this.albumChapters(session);
    else this.deps.emit({ type: 'chapters', playlistId, durationUs: timeline.durationUs, chapters: session.chapters, episodeStarts: this.episodeStartsOf(session) });
    this.emitTracks(session);
    if (restart) await this.startAt(startUs, restart.autoplay, 'keep');
    else await this.startAt(startUs, caller !== 'bdj', openPkt);
    return true;
  }

  /** PG follows PSR2 of `regs`: the navigator's, or the disc's private registers when there is no navigator. */
  private bindPg(regs: RegisterFile): void {
    this.stopPg();
    const dvd = this.disc?.format === 'dvd' ? (this.disc.dvd ?? null) : null;
    this.dvdSpu = dvd
      ? new DvdSpuControl(
        { displayFlag: () => (regs.psrRead(PSR.PG_STREAM) >>> 31) === 1, clutAt: (ptsUs) => this.dvdClutAt(ptsUs) },
        { width: 720, height: dvd.titleSets[0]?.attributes.video.system === 'pal' ? 576 : 480 },
      )
      : null;
    const hddvd = this.disc?.format === 'hddvd' ? (this.disc.hddvd ?? null) : null;
    // an HD DVD's subtitles are placed on the playlist's aperture (the picture's size on the discs seen)
    this.hddvdSpu = hddvd ? new HdDvdSpuControl({ displayFlag: () => (regs.psrRead(PSR.PG_STREAM) >>> 31) === 1 }, hddvd.playlist.aperture ?? undefined) : null;
    this.dvdSpuPlaylist = null;
    const subpictures = this.dvdSpu ?? this.hddvdSpu;
    this.pg = new PgStreamControl({
      regs,
      isMasked: (op) => this.masked(op),
      textSt: this.textStHost(),
      ...(this.streamRules && !dvd ? { rules: this.streamRules } : {}), // a DVD's streams are its navigator's to choose
      ...(subpictures ? { dvdSpu: subpictures } : {}),
      pidChanged: () => {
        // like an audio switch: re-read from now with the new PID, so the current subtitle shows without waiting for the next
        const s = this.session;
        if (s) this.enqueue(async () => {
          // a playlist still opening (buffering while its audio decoder loads) is about to play, though wantPlaying waits
          if (this.session === s) await this.startAt(this.clock.nowUs(), this.wantPlaying || this.state === 'buffering', 'keep');
        });
      },
    });
    this.pg.selectTextStStyle(this.textStStyle);
    this.unsubscribePg = regs.onPsrEvent((e) => {
      if (e.type !== 'change' || e.psr !== PSR.PG_STREAM) return;
      // one subtitle choice at a time: the disc program turning a PG stream on hides the text track
      if (this.textOn && (e.newValue & 0x80000000) !== 0) {
        this.textOn = false;
        this.subtitlesDirty = true;
      }
      this.emitSubtitles();
    });
  }

  private stopPg(): void {
    this.unsubscribePg?.();
    this.unsubscribePg = null;
    this.pg?.stop();
    this.pg = null;
    this.dvdSpu = null;
    this.hddvdSpu = null;
    this.dvdCells = null;
  }

  /** The CLUT of the PGC whose cell plays at `ptsUs` of the DVD playlist playing (a title or a menu); null off a DVD. */
  private dvdClutAt(ptsUs: number): readonly DvdClutEntry[] | null {
    const s = this.session;
    const dvd = this.disc?.format === 'dvd' ? this.disc.dvd : undefined;
    if (!s || !dvd) return null;
    if (this.dvdCells?.playlistId !== s.playlistId) this.dvdCells = { playlistId: s.playlistId, cells: dvdTitleCells(dvd, s.playlistId) };
    const title = this.dvdCells.cells;
    if (!title) return null;
    const cell = title.cells[s.timeline.locate(Math.max(0, ptsUs)).item.index] ?? title.cells[0];
    return cell?.pgc.clut ?? null;
  }

  /** The reader opened a play item: _init_pg_stream, the PID for this item, and the track list when it changed. */
  private pgItemStarted(s: Session, index: number, startUs: number): void {
    const pg = this.pg;
    const item = s.playItems[index];
    if (!pg || !item || this.session !== s) return;
    const playlistStart = !this.pgStartedSessions.has(s);
    this.pgStartedSessions.add(s);
    pg.playItemStarted(item, this.programRegs === null, startUs, playlistStart);
    s.pipeline.setPgStream(pg.pid);
    if (JSON.stringify(this.discPgTracks()) !== this.sentPgTracks) this.emitSubtitles();
  }

  /**
   * One choice at a time: a PG stream (the text track hides), the text track (PG's display flag clears, so forced captions
   * stay), or Off. A change the disc's UO mask refuses changes nothing.
   */
  private selectSubtitle(choice: SubtitleChoice): void {
    const subs = this.encodeSubs;
    if (subs) {
      // an encode: its own tracks by stream number, or the added files, one at a time
      if (choice.kind === 'text') {
        if (!this.textTrack) return;
        this.textOn = true;
        subs.choice = 0;
      } else if (choice.kind === 'pg') {
        if (!(choice.stream >= 1 && choice.stream <= subs.tracks.length)) return;
        subs.choice = choice.stream;
        this.textOn = false;
      } else {
        subs.choice = 0;
        this.textOn = false;
      }
      this.applyEncodeSubtitle(true);
      this.subtitlesChanged();
      return;
    }
    const pg = this.pg;
    if (choice.kind === 'text') {
      if (!this.textTrack) return;
      if (pg && !pg.select('off')) this.notice('uo-masked', UO_MASKED_MESSAGE);
      else this.textOn = true;
    } else if (choice.kind === 'pg') {
      // the controller has shown the pick already: what is really on is told again
      if (this.discPgTracks().find((t) => t.index === choice.stream)?.playable === false) return this.subtitlesChanged();
      if (pg?.select({ pg: choice.stream })) this.textOn = false;
      else if (pg?.tracks().some((t) => t.index === choice.stream)) this.notice('uo-masked', UO_MASKED_MESSAGE);
    } else if (!pg || pg.select('off')) {
      this.textOn = false;
    } else {
      this.notice('uo-masked', UO_MASKED_MESSAGE);
    }
    this.subtitlesChanged();
  }

  /** What an AssRenderer draws with: the browser's pieces (AssDeps), this player's clock and its memory limits. */
  private assRendererDeps(deps: AssDeps): AssRendererDeps {
    return {
      measurer: deps.measurer, createCanvas: deps.createCanvas, nowMs: () => this.deps.nowMs(), Path2D: deps.Path2D,
      colorMatrix: 'video', limits: this.memory, canvasFilter: deps.canvasFilter, ...(deps.warp ? { warp: deps.warp } : {}),
    };
  }

  private assDepsOnce(): Promise<AssDeps> | null {
    if (!this.deps.createAssDeps) return null;
    this.assDeps ??= this.deps.createAssDeps();
    return this.assDeps;
  }

  /** Every family a script names (styles and \fn), matched so its faces load before the first frame. */
  private static resolveFamilies(fonts: AssFonts, tracks: readonly AssTrack[]): void {
    for (const t of tracks) {
      // the styles events use, by their Style field or a \r tag (libass's built-in Default is often unused)
      const used = new Set(t.events.map((e) => e.style));
      for (const e of t.events) for (const m of e.text.matchAll(/\\r([^\\}]+)/g)) t.styles.forEach((st, i) => { if (st.name === m[1]) used.add(i); });
      for (const st of t.styles.filter((_, i) => used.has(i))) {
        const family = st.fontName.replace(/^@/, '');
        fonts.resolve({ family, bold: st.bold ? 700 : 400, italic: st.italic ? 100 : 0, vertical: st.fontName.startsWith('@') });
      }
      for (const e of t.events) {
        for (const m of e.text.matchAll(/\\fn([^\\}]*)/g)) {
          const name = m[1]!.trim();
          if (name && name !== '0') fonts.resolve({ family: name.replace(/^@/, ''), bold: 400, italic: 0, vertical: name.startsWith('@') });
        }
      }
    }
  }

  /**
   * Loads a subtitle set: decodes every file (one encoding prompt for the load), parses SRT or ASS, loads the
   * fonts the ASS files name, places the files on the current playlist and selects the text track.
   */
  private async addTextSubtitles(files: readonly FileData[], encoding: string | undefined, fontFiles: readonly FileData[]): Promise<void> {
    if (!this.disc && !this.encodeSubs) return;
    const generation = ++this.textLoadGeneration;
    const decoded: { name: string; text: string }[] = [];
    const needsEncoding: string[] = [];
    for (const f of files) {
      const d = decodeText(new Uint8Array(f.bytes), encoding);
      if ('needsEncoding' in d) needsEncoding.push(f.name);
      else decoded.push({ name: f.name, text: d.text });
    }
    if (needsEncoding.length) {
      this.deps.emit({ type: 'subtitleEncodingNeeded', names: needsEncoding });
      return;
    }
    const parsed: ({ name: string; format: 'srt'; cues: ReturnType<typeof parseSrt>['cues'] } | { name: string; format: 'ass'; track: AssTrack })[] = [];
    for (const { name, text } of decoded) {
      if (looksLikeAss(text)) {
        const track = parseAss(text);
        if (track.trackType === 'unknown' || track.events.length === 0) {
          this.notice('subtitle-file', `${name}: ${NO_SUBTITLES_MESSAGE}`);
          continue;
        }
        if (track.skippedLines * 2 > track.eventLines) this.notice('subtitle-file', SOME_SUBTITLES_MESSAGE);
        parsed.push({ name, format: 'ass', track });
      } else {
        const srt = parseSrt(text);
        if (srt.cues.length === 0) {
          this.notice('subtitle-file', `${name}: ${NO_SUBTITLES_MESSAGE}`);
          continue;
        }
        if (srt.skipped * 2 > srt.blocks) this.notice('subtitle-file', SOME_SUBTITLES_MESSAGE);
        parsed.push({ name, format: 'srt', cues: srt.cues });
      }
    }
    if (!parsed.length) return;

    const assTracks = parsed.flatMap((p) => (p.format === 'ass' ? [p.track] : []));
    let fonts: AssFonts | null = null;
    let deps: AssDeps | null = null;
    let unreadable: readonly string[] = [];
    if (assTracks.length) {
      const pending = this.assDepsOnce();
      if (!pending) return;
      deps = await pending;
      if (generation !== this.textLoadGeneration) return;
      fonts = new AssFonts(deps.loader, deps.defaultFont, { deviceFonts: deps.deviceFonts ?? null });
      // libass registers a script's [Fonts] before other fonts
      await fonts.add(assTracks.flatMap((t) => t.fonts));
      unreadable = (await fonts.add(fontFiles.map((f) => ({ name: f.name, bytes: new Uint8Array(f.bytes) })))).unreadable;
      Player.resolveFamilies(fonts, assTracks);
      await fonts.ready();
      if (generation !== this.textLoadGeneration || (!this.disc && !this.encodeSubs)) {
        fonts.dispose();
        return;
      }
    }

    const setFiles = sortByName(parsed.map((p): SetFile<TextRendererLike> => (p.format === 'srt'
      ? { name: p.name, format: 'srt', cues: p.cues.length, renderer: new TextSubtitleRenderer(p.cues) }
      : {
        name: p.name, format: 'ass', cues: p.track.events.length,
        renderer: new AssRenderer(p.track, fonts!, this.assRendererDeps(deps!)),
      })));
    this.dropTextTrack();
    this.textTrack = { files: setFiles, renderer: new TextSetRenderer(new TextSet(setFiles)), fonts, assTracks, placedFor: null };
    this.placeTextFiles();
    if (unreadable.length) this.notice('subtitle-fonts', `Some font files could not be read: ${unreadable.join(', ')}`);
    const missing = fonts?.missingFamilies() ?? [];
    if (missing.length) this.notice('subtitle-fonts', `Some fonts are missing and were replaced: ${missing.join(', ')}`);
    this.selectSubtitle({ kind: 'text' });
  }

  /** More fonts for the set's ASS files: matched again, loaded, and the ASS files laid out again. */
  private async addSubtitleFonts(fontFiles: readonly FileData[]): Promise<void> {
    const track = this.textTrack;
    if (!track?.fonts) return;
    const generation = this.textLoadGeneration;
    const { unreadable } = await track.fonts.add(fontFiles.map((f) => ({ name: f.name, bytes: new Uint8Array(f.bytes) })));
    Player.resolveFamilies(track.fonts, track.assTracks);
    await track.fonts.ready();
    if (generation !== this.textLoadGeneration || this.textTrack !== track) return;
    for (const f of track.files) if (f.renderer instanceof AssRenderer) f.renderer.fontsChanged();
    if (unreadable.length) this.notice('subtitle-fonts', `Some font files could not be read: ${unreadable.join(', ')}`);
    this.subtitlesChanged();
  }

  /** Placements for the playing playlist: remembered ones, or by its episode starts (a notice when that fails). */
  private placeTextFiles(): void {
    const track = this.textTrack;
    const s = this.session;
    if (!track || !s || track.placedFor === s.playlistId) return;
    track.placedFor = s.playlistId;
    const { placed } = track.renderer.set.usePlaylist(s.playlistId, this.episodeStartsOf(s));
    if (!placed) this.notice('subtitle-file', PLACE_FILES_MESSAGE);
  }

  private episodeStartsOf(s: Session): number[] {
    return episodeStarts(s.timeline.items.map((i) => ({ startUs: ticks45ToUs(i.start), durationUs: ticks45ToUs(i.outTime - i.inTime) })));
  }

  private dropTextTrack(): void {
    this.textTrack?.fonts?.dispose();
    this.textTrack = null;
  }

  /** Forgets the text track and its settings (the disc it belongs to is closing). */
  private resetTextSubtitles(): void {
    this.textLoadGeneration++;
    this.dropTextTrack();
    this.textOn = false;
    this.textScale = 1;
    this.textStStyle = null;
    this.subtitlesDirty = true;
  }

  /** Offsets are per file in the set, which applies them. */
  private textOptions(): TextRenderOptions {
    return { offsetUs: 0, scale: this.textScale };
  }

  private subtitlesChanged(): void {
    this.subtitlesDirty = true;
    this.emitSubtitles();
  }

  /** The disc's subtitle tracks of the play item playing, an HD DVD's with the names its playlist gives them. */
  private discPgTracks(): PgTrack[] {
    const tracks = this.pg?.tracks() ?? [];
    const disc = this.disc;
    const names = disc?.format === 'hddvd' && disc.hddvd && this.session ? hddvdNames(disc.hddvd, this.session.playlistId) : null;
    if (!names) return tracks;
    return tracks.map((t) => {
      // a stream of a coding the player cannot show is listed, greyed out, under the codec the playlist names
      const codec = names.subtitleCodecs[t.index - 1];
      return named(codec === HDDVD_SUBPICTURE_CODEC ? t : { ...t, playable: false as const, ...(codec ? { codec } : {}) }, names.subtitles[t.index - 1]);
    });
  }

  private emitSubtitles(): void {
    const pg = this.pg;
    const subs = this.encodeSubs;
    const tracks: PgTrack[] = subs
      ? subs.tracks.map((x, i) => ({ index: i + 1, language: x.track.language === 'und' ? '' : x.track.language, ...(x.track.name ? { name: x.track.name } : {}) }))
      : this.discPgTracks();
    this.sentPgTracks = JSON.stringify(tracks);
    const { stream, display } = subs ? { stream: subs.choice, display: subs.choice > 0 } : (pg?.selection ?? { stream: 0, display: false });
    this.placeTextFiles();
    const labels = subs ? [] : (pg?.textStStyleLabels ?? []);
    const track = this.textTrack;
    const placements = track?.renderer.set.placements() ?? [];
    this.deps.emit({
      type: 'subtitles',
      pg: tracks,
      text: track
        ? {
          files: track.files.map((f, i) => ({ name: f.name, format: f.format, cues: f.cues, startUs: placements[i]?.startUs ?? null, offsetMs: placements[i]?.offsetMs ?? 0 })),
          missingFonts: track.fonts?.missingFamilies() ?? [],
          episodeStarts: this.session ? this.episodeStartsOf(this.session) : [],
        }
        : null,
      selected: this.textOn && track ? 'text' : display && stream > 0 ? { pg: stream } : 'off',
      scale: this.textScale,
      ...(labels.length > 0 ? { textStStyleLabels: labels, textStStyle: pg?.textStStyle ?? null } : {}),
    });
  }

  /** PSR0, the IG stream number, with a navigator; discs without one show no menus. */
  private igStreamNumber(): number | null {
    const n = this.navRegs?.psrRead(PSR.IG_STREAM_ID) ?? 0;
    return n > 0 ? n : null;
  }

  private startTimeUs(timeline: Timeline, at: PlayAt): number {
    if (at.item !== undefined && at.item >= 0 && at.item < timeline.items.length) {
      const item = timeline.items[at.item]!;
      if (at.clipTime45 === undefined) return timeline.itemStartUs(at.item);
      const offset = Math.min(Math.max(0, at.clipTime45 - item.inTime), item.outTime - item.inTime);
      return ticks45ToUs(item.start + offset);
    }
    if (at.mark !== undefined) {
      try {
        return timeline.markTimeUs(at.mark);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
      }
    }
    return 0;
  }

  /**
   * The session's decoded frames go to the presenter while it is the playing session (a WASM decoder's are timed against
   * the clock first, followDecodeSpeed); its errors to onDecoderError.
   */
  private wireDecoder(session: Session, decoder: CanvasVideoDecoder): void {
    decoder.onOutput = (frame) => {
      if (this.session === session) {
        this.followDecodeSpeed(session, frame.timestamp);
        const d = session.deinterlace;
        if (d && d.item >= 0) {
          // a progressive picture of an interlaced session (a progressive play item): the interlaced frames before it
          // become pictures now, and the next interlaced frame starts a new stream (a failure shows at its push)
          d.item = -1;
          d.video.flush().catch(() => undefined);
        }
        this.codedWidth = frame.codedWidth;
        this.presenter.push(frame);
      } else frame.close();
    };
    decoder.onFieldInput =
      session.deinterlace || session.bob
        ? (input) => {
            this.followDecodeSpeed(session, input.timestampUs);
            if (session.bob) this.onBobInput(session, session.bob, input);
            else this.onFieldInput(session, input);
          }
        : null;
    decoder.onFieldsUnreadable = (format) => {
      if (this.session === session) this.deinterlaceFailed(session, wovenFrameFormat(format));
    };
    decoder.onError = (err) => this.onDecoderError(session, err);
  }

  /** Lets an album's visualizer go, with its tap on the sound and its canvases; nothing when there is none. */
  private dropVisualizer(): void {
    if (!this.visualizer) return;
    this.visualizer = null;
    this.audioWriter?.setTap(null);
    this.compositor?.releaseVisualizer?.();
  }

  private teardownSession(): void {
    const s = this.session;
    if (!s) return;
    this.session = null;
    this.dropVisualizer(); // the album's tap and canvases go with it
    this.endScan();
    this.endSlow();
    this.codedWidth = 0;
    this.releaseBdjStill();
    this.deps.emit({ type: 'playlistCleared' });
    this.seekGeneration++;
    s.pipeline.stop();
    this.pg?.seek();
    this.encodeSubs?.pgs?.control.seek();
    s.decoder?.close();
    s.pip?.video.close();
    s.secondaryAudio?.decoder?.close();
    s.deinterlace?.video.reset();
    if (s.element) {
      // the page releases the element, and the canvas is opaque again until the next playlist says otherwise
      this.deps.emit({ type: 'videoElementStop' });
      this.compositor?.startPlaylist?.(true);
    }
    if (s.elementHdr) this.setVideoHdr(false);
    for (const d of s.audioDecoders.values()) d.close();
    s.audioDecoders.clear();
    this.presenter.clear();
    this.ring?.setPlaying(false);
    this.compositor?.drawVideo(null);
    this.bdjDirty = true;
    this.wantPlaying = false;
  }

  private emitTracks(s: Session): void {
    this.deps.emit({ type: 'tracks', audio: s.tracks, selectedAudio: s.audioStream });
  }

  /** The registers a playlist plays on: the program's, or the player's own when no program runs. */
  private get playbackRegs(): RegisterFile | null {
    return this.programRegs ?? this.pgRegs;
  }

  /**
   * The angle a playlist opens at, 0-based: a reopen's (another version of the disc, another video path), else the one a
   * saved place asked for this playlist, else what PSR3 holds. A playlist start does not change PSR3, as on a player
   * (libbluray's _open_playlist sets it to 1): it is checked against each multi-angle play item as that item starts
   * (`syncAngles`).
   */
  private openingAngle(playlistId: string, reopened: number | null): number {
    const asked = this.resumeAngle?.playlistId === playlistId ? this.resumeAngle.angle : null;
    this.resumeAngle = null;
    const regs = this.playbackRegs;
    const angle = reopened ?? asked ?? ((regs?.psrRead(PSR.ANGLE_NUMBER) ?? 1) & 0xff) - 1;
    const valid = angle >= 0 && angle <= MAX_ANGLE ? angle : 0;
    if (regs && (regs.psrRead(PSR.ANGLE_NUMBER) & 0xff) !== valid + 1) regs.psrWrite(PSR.ANGLE_NUMBER, valid + 1);
    return valid;
  }

  /** The angle count of the play item on screen and the selected angle, 1-based, for the page; sent when either changes. */
  private emitAngles(s: Session, count: number): void {
    s.angleCountSent = count;
    // an item with fewer angles plays its first (_fill_clip), whatever is selected
    this.deps.emit({ type: 'angles', count, selected: count > 1 && s.angle < count ? s.angle + 1 : 1 });
  }

  /** The angle count of the play item on screen: 1 outside a multi-angle item. */
  private angleCountOnScreen(s: Session): number {
    return s.playItems[s.timeline.locate(this.clock.nowUs()).item.index]?.angleCount ?? 1;
  }

  /**
   * Tells the page when the play item on screen has another number of angles: its angle control is there only for a
   * multi-angle item. As a multi-angle item starts, PSR3 is checked against it, as on a player ("Procedure when playback
   * condition is changed"): an angle the item has is kept, any other becomes 1. Outside multi-angle items PSR3 keeps
   * its value and is not used.
   */
  private syncAngles(s: Session): void {
    if (s.encode || this.disc?.format !== 'bdmv') return;
    const count = this.angleCountOnScreen(s);
    if (count === s.angleCountSent) return;
    if (count > 1 && s.angle >= count) {
      this.playbackRegs?.psrWrite(PSR.ANGLE_NUMBER, 1);
      this.enqueue(() => this.applyAngle(0));
    }
    this.emitAngles(s, count);
  }

  /**
   * Picture-in-picture follows PSR14, as audio follows PSR1: its display flag (bit 31) and its secondary video stream
   * number (bits 8 to 15), whoever wrote them (SET_SEC_STREAM, BD-J's PiPControl, the viewer). The window shows while
   * the flag is set and the playlist has a window open for that stream at the picture's time. The register is read
   * every tick, so a change shows at the next picture; what was read of the stream is kept from its last random
   * access point, so no re-read is needed.
   */
  private syncPip(s: Session, showUs: number): void {
    const pip = s.pip;
    if (!pip) return;
    const psr14 = this.playbackRegs?.psrRead(PSR.SECONDARY_AUDIO_VIDEO) ?? 0;
    const display = psr14 >>> 31 === 1;
    const stream = (psr14 >>> 8) & 0xff;
    // while nothing is selected the first stream with a window now is the one the viewer's control would turn on
    const open = pipAt(pip.windows, stream, showUs) ?? pip.windows.map((w) => pipAt(pip.windows, w.stream, showUs)).find((at) => at !== null && !display) ?? null;
    const at = display ? pipAt(pip.windows, stream, showUs) : null;
    pip.video.select(at?.window.stream ?? open?.window.stream ?? pip.video.selected);
    pip.video.show(at !== null, showUs);
    const { frame, changed } = pip.video.tick(showUs, this.presentClock.running);
    const place = at && frame ? { at, frame } : null;
    if (changed || (place === null) !== (this.pipShown === null) || place?.at.place !== this.pipShown?.at.place) this.pipDirty = true;
    this.pipShown = place;
    const sent = `${open !== null}:${at !== null}`;
    if (sent !== pip.sent) {
      pip.sent = sent;
      this.deps.emit({ type: 'secondaryVideo', available: open !== null, shown: at !== null });
    }
  }

  /** The secondary audio stream PSR14 asks for (its flag, bit 30, and stream number, bits 0 to 7), if the playlist has it and it decodes. */
  private wantedSecondaryAudio(s: Session): number | null {
    const sa = s.secondaryAudio;
    if (!sa || sa.failed || !s.audioActive) return null;
    const psr14 = this.playbackRegs?.psrRead(PSR.SECONDARY_AUDIO_VIDEO) ?? 0;
    const stream = psr14 & 0xff;
    return ((psr14 >>> 30) & 1) === 1 && sa.streams.has(stream) ? stream : null;
  }

  /**
   * Before a read starts: the secondary audio stream it will mix in, with its decoder loaded and reset. A decoder that
   * can't be had turns secondary audio off for the playlist.
   */
  private async prepareSecondaryAudio(s: Session): Promise<number | null> {
    const sa = s.secondaryAudio;
    if (!sa) return null;
    const stream = this.wantedSecondaryAudio(s);
    sa.mixed = stream;
    if (stream === null) return null;
    const type = sa.streams.get(stream)!;
    if (sa.decoder && sa.decoderType === type) {
      sa.decoder.reset();
      return stream;
    }
    sa.decoder?.close();
    sa.decoder = null;
    try {
      const decoder = await this.deps.createAudioDecoder(type, { outputChannels: (this.ring?.channels ?? 2) as OutputChannels, lossless: false, nowMs: this.deps.nowMs, log: this.deps.log, kernels: this.deps.audioKernels });
      if (this.session !== s || sa.decoder) {
        decoder.close();
        return sa.mixed;
      }
      sa.decoder = decoder;
      sa.decoderType = type;
    } catch (err) {
      sa.failed = true;
      sa.mixed = null;
      this.deps.log?.(`The secondary audio can't be decoded: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    return stream;
  }

  /**
   * Secondary audio follows PSR14 as the picture-in-picture window does, whoever wrote it (SET_SEC_STREAM, BD-J's
   * SecondaryAudioControl, the viewer). It is mixed into the primary audio before the output's buffer, so a change is
   * a re-read at the current time, as a primary audio switch is.
   */
  private syncSecondaryAudio(s: Session): void {
    const sa = s.secondaryAudio;
    if (!sa) return;
    const wanted = this.wantedSecondaryAudio(s);
    const sent = `${!sa.failed && s.audioActive}:${wanted !== null}`;
    if (sent !== sa.sent) {
      sa.sent = sent;
      this.deps.emit({ type: 'secondaryAudio', available: !sa.failed && s.audioActive, on: wanted !== null });
    }
    if (wanted === sa.mixed || this.state === 'loading' || this.state === 'ended' || this.state === 'error') return;
    sa.mixed = wanted; // the re-read below takes it; set now so the next ticks don't queue another
    this.enqueue(async () => {
      if (this.session !== s || this.state === 'ended' || this.state === 'error') return;
      await this.startAt(this.clock.nowUs(), this.wantPlaying, 'keep');
    });
  }

  /** A unit of a secondary audio stream: the mixed one's is decoded and handed to the writer to add over the primary. */
  private onSecondaryAudioUnit(s: Session, u: PipelineSecondaryUnit): void {
    const sa = s.secondaryAudio;
    const writer = this.audioWriter;
    if (!sa || !writer || !s.audioActive || sa.mixed !== u.stream || !sa.decoder || sa.decoderType !== u.codingType) return;
    try {
      for (const chunk of sa.decoder.decode(u).chunks) writer.enqueueSecondary(chunk);
    } catch (err) {
      // the stream is left out from here: what primary audio waits for it is written as it is
      sa.failed = true;
      writer.setSecondary(false);
      this.deps.log?.(`The secondary audio can't be decoded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The viewer's secondary audio key: turns the mix on or off through PSR14, where the disc allows it (the secondary
   * audio enable/disable user operation). Turning it on while the register names no stream the playlist has selects
   * its first.
   */
  private setSecondaryAudio(on: boolean): void {
    const s = this.session;
    const regs = this.playbackRegs;
    const sa = s?.secondaryAudio;
    if (!s || !sa || sa.failed || !regs) return;
    let psr14 = regs.psrRead(PSR.SECONDARY_AUDIO_VIDEO) >>> 0;
    let stream = psr14 & 0xff;
    if (!sa.streams.has(stream)) stream = Math.min(...sa.streams.keys());
    if (this.programRegs && this.refused('secondaryAudioEnableDisable')) return;
    psr14 = ((psr14 & 0xbfffff00) | stream | (on ? 0x40000000 : 0)) >>> 0;
    regs.psrWrite(PSR.SECONDARY_AUDIO_VIDEO, psr14);
  }

  /** Draws the picture-in-picture window over the video just drawn. */
  private drawPip(): void {
    const shown = this.session?.pip ? this.pipShown : null;
    if (!shown || !this.compositor?.drawSecondaryVideo) return;
    const { frame, at } = shown;
    const size = { width: frame.visibleRect?.width ?? frame.codedWidth, height: frame.visibleRect?.height ?? frame.codedHeight };
    const main = this.session?.playItems[at.window.item]?.stn.video[0];
    this.compositor.drawSecondaryVideo(frame, pipRect(at.place, size, videoFormatSize(main?.format)), at.window.lumaKey);
  }

  /**
   * The viewer's picture-in-picture key: turns the window on or off through PSR14, where the disc allows it
   * (the secondary video enable/disable user operation). Turning it on while the register names no stream with a
   * window now selects the first that has one.
   */
  private setSecondaryVideo(on: boolean): void {
    const s = this.session;
    const regs = this.playbackRegs;
    if (!s?.pip || !regs) return;
    const now = this.presentUs();
    let psr14 = regs.psrRead(PSR.SECONDARY_AUDIO_VIDEO) >>> 0;
    let stream = (psr14 >>> 8) & 0xff;
    if (on && !pipAt(s.pip.windows, stream, now)) {
      const first = s.pip.windows.find((w) => now >= w.startUs && now < w.endUs);
      if (!first) return;
      stream = first.stream;
    }
    if (this.programRegs && this.refused('secondaryVideoEnableDisable')) return;
    psr14 = ((psr14 & 0x7fff00ff) | (stream << 8) | (on ? 0x80000000 : 0)) >>> 0;
    regs.psrWrite(PSR.SECONDARY_AUDIO_VIDEO, psr14);
  }

  /**
   * The viewer's angle change (1-based), as a player's Angle key: only while a multi-angle play item is on screen, for
   * an angle it has, and refused where the disc masks it (bd_select_angle's UO check). The register change selects.
   */
  private async selectAngle(angle: number): Promise<void> {
    const s = this.session;
    if (!s || s.encode || !Number.isInteger(angle)) return;
    const count = this.angleCountOnScreen(s);
    if (count < 2 || angle < 1 || angle > count) return;
    if (this.programRegs && this.refused('angleChange')) return;
    this.playbackRegs?.psrWrite(PSR.ANGLE_NUMBER, angle);
    await this.applyAngle(angle - 1); // a program's register event queued the same change behind this command: it finds nothing to do
  }

  /**
   * Plays angle `angle` (0-based; nav_set_angle takes any up to 8, and an item without it plays its first). Inside a
   * multi-angle item the change is seamless where the pipeline can make it so (at the next angle change point), else a
   * re-read at the current time, as an audio switch is.
   */
  private async applyAngle(angle: number): Promise<void> {
    const s = this.session;
    if (!s || this.state === 'error' || !s.pipeline.setAngle) return;
    if (angle < 0 || angle > MAX_ANGLE || angle === s.angle) return;
    s.angle = angle;
    if (s.angleCountSent > 0) this.emitAngles(s, s.angleCountSent); // before the first tick the page knows no count yet
    const now = this.clock.nowUs();
    if (s.pipeline.setAngle(angle, now) === 'restart' && this.state !== 'ended' && this.state !== 'loading') await this.startAt(now, this.wantPlaying, 'keep');
  }

  /** Switching is a re-seek to the current time with the new stream (a brief video refill). */
  private async selectAudio(index: number): Promise<void> {
    const regs = this.programRegs;
    const s = this.session;
    if (regs) {
      // The register change selects (applyAudio); a masked primaryAudioChange refuses the user's request
      if (this.refused('primaryAudioChange') || !s?.tracks.find((t) => t.index === index)?.playable) return;
      regs.psrWrite(PSR.PRIMARY_AUDIO_ID, index);
      await this.applyAudio(index); // the register event queued the same switch behind this command: it finds nothing to do
      return;
    }
    await this.applyAudio(index);
  }

  private async applyAudio(index: number): Promise<void> {
    const s = this.session;
    if (!s || this.state === 'error') return;
    const carried = s.encode ? null : levelAudioOf(this.discSpec);
    if (carried !== null) {
      // a level carries one stream (original numbering `carried`, its own 1): another is the page's switch to make
      if (index !== carried) this.wantLevelAudio(index);
      return;
    }
    if (index === s.audioStream) return;
    const track = s.tracks.find((t) => t.index === index);
    if (!track && !this.missingAudioLogged.has(index)) {
      // a PSR1 the playlist's STN lacks: ignored
      this.missingAudioLogged.add(index);
      this.deps.log?.(`Playlist ${s.playlistId} has no audio stream ${index}: ignored`);
    }
    if (!track?.playable) return;
    if (s.encode || s.audioOnly) {
      // an encode's decoder belongs to its track, an album's to its area (its channel count): the new one loads in startAt
      for (const d of s.audioDecoders.values()) d.close();
      s.audioDecoders.clear();
      s.audioDecoderLoads.clear();
    }
    s.audioStream = index;
    if (!this.programRegs) this.pgRegs?.psrWrite(PSR.PRIMARY_AUDIO_ID, index);
    s.audioActive = this.ring !== null;
    s.audioErrorDisabled = false;
    s.audioStalledBeat = null;
    if (s.audioOnly) this.albumChapters(s);
    this.emitTracks(s);
    if (this.encodeSubs) {
      // a forced track follows the audio's language; the re-read below brings back a PGS one at once
      this.applyEncodeSubtitle(false);
      this.subtitlesChanged();
    }
    // an album's other area may end before the time: play goes on at its last track's start
    const area = this.sacdArea(s);
    await this.startAt(area ? sacdStartUs(area, this.clock.nowUs()) : this.clock.nowUs(), this.wantPlaying, 'keep');
  }

  /**
   * The audio streams of an album's playlist that this device plays, in stream order: every area, except a DST
   * multichannel area on the constrained profile when the playlist also has a stereo area (DST 5.1 may not decode in
   * time there). A playlist whose only area is DST multichannel offers it: never none.
   */
  private sacdOffered(sacd: SacdDisc, mpls: Mpls): number[] {
    const areas = sacdPlaylistAreas(sacd, mpls);
    const leaveOut = isConstrained(this.memoryName) && areas.some((a) => a.kind === 'stereo');
    return areas.flatMap((area, i) => (leaveOut && area.kind === 'multichannel' && area.frameFormat === 0 ? [] : [i + 1]));
  }

  /**
   * Sends an album's chapters at the track starts of the area it plays, with that area's own end as its length, so a
   * chapter change comes with the sound's track start and the length is the sound's.
   */
  private albumChapters(s: Session): void {
    const area = this.sacdArea(s);
    if (area) s.chapters = sacdChapters(s.chapters, area);
    this.deps.emit({ type: 'chapters', playlistId: s.playlistId, durationUs: area ? sacdAlbumEndUs(area) : s.timeline.durationUs, chapters: s.chapters, audioOnly: true });
  }

  /** The area an album's session plays (its audio stream's); null for any other session. */
  private sacdArea(s: Session): SacdArea | null {
    const sacd = s.audioOnly ? (this.disc?.sacd ?? null) : null;
    const mpls = sacd ? this.disc?.playlists.get(s.playlistId) : undefined;
    if (!sacd || !mpls || s.audioStream === null) return null;
    return sacdPlaylistAreas(sacd, mpls)[s.audioStream - 1] ?? null;
  }

  /**
   * Restarts presentation at `targetUs`. `marks`: where mark tracking resumes (_find_next_playmark): by default from the
   * target's packet (a seek), from the given title packet (a playlist open), or `keep` for a re-read at the current
   * position that libbluray never makes (an audio or subtitle switch, an audio rebase).
   */
  private async startAt(targetUs: number, autoplay: boolean, marks?: number | 'keep'): Promise<void> {
    const s = this.session;
    if (!s) return;
    const targetItem = s.timeline.locate(Math.min(Math.max(0, targetUs), Math.max(0, s.timeline.durationUs - 1))).item.index;
    if (!s.encode && (targetItem < s.videoSpan.start || targetItem >= s.videoSpan.end)) {
      // the target is in a play item of another video: the playlist opens again there
      await this.openVideoSpan(s, targetUs, autoplay, marks === 'keep');
      return;
    }
    const gen = ++this.seekGeneration;
    if (marks !== 'keep' || this.bdjStill) {
      // a re-read at the current position (an audio or subtitle switch, a level's restart) is no seek: the end of a
      // still item reported stays reported. A BD-J still is let go (its release needs the playing state) and met again.
      this.navEndReported = null;
      this.releaseBdjStill();
    }
    const t = Math.min(Math.max(0, targetUs), Math.max(0, s.timeline.durationUs - 1));
    this.clearVisualizer();
    if (marks !== 'keep') {
      const mpls = this.disc?.playlists.get(s.playlistId);
      this.navNextMark = mpls ? this.nextMarkAt(mpls, marks ?? this.titlePktAt(s.timeline, s.playItems, t), s.timeline, t, s.owner === 'bdj') : -1;
    }
    s.pipeline.stop();
    this.navigator?.seekGraphics(); // queued units from the old read position are dropped; the menu stays
    this.pg?.seek(); // GC_CTRL_PG_RESET in _seek_internal: the subtitle on screen goes
    this.encodeSubs?.pgs?.control.seek();
    if (s.videoState === 'configured') s.decoder?.reset();
    this.resetSkipping(s);
    if (s.deinterlace) {
      // the ring is cleared and the detector starts over at the target
      s.deinterlace.video.reset();
      s.deinterlace.item = -1;
    }
    s.startedAtUs = t;
    // the element drops what it holds and starts again at the target; a pending stall goes with it
    s.element?.reset(t, !autoplay);
    s.pendingVideo = [];
    s.audioReadUs = -Infinity;
    s.videoReadUs = -Infinity;
    s.deliveredEndUs = -Infinity;
    s.readEndUs = -Infinity;
    s.decimator?.reset();
    s.resampler?.reset();
    s.eof = false;
    s.flushed = false;
    s.flushStarted = false;
    if (this.audioRecovered(s)) {
      s.audioActive = true;
      s.audioStalledBeat = null;
    }
    s.audioRecoveryQueued = false;
    if (s.audioErrorDisabled && this.ring) {
      s.audioActive = true;
      s.audioErrorDisabled = false;
    }
    s.audioErrorsInRow = 0;
    s.failedAudioTypes.clear();
    for (const d of s.audioDecoders.values()) d.reset();
    // at a target in an item without the stream, the decoder of the next item that has it loads now, as it would here
    const audioType = s.audioActive ? (this.audioCodingTypeAt(s, t) ?? this.nextAudioCodingType(s, t)) : null;
    if (audioType !== null) {
      // The decoder may take a while to load (first WASM compile): stop the old audio and clock and show buffering meanwhile.
      // The clock holds at the target, as libbluray's position moves at once in _seek_internal and _open_playlist: ticks
      // meanwhile (paused, as a BD-J playlist opens) must not report marks or a position of the old place or playlist.
      this.wantPlaying = false;
      this.setState(autoplay ? 'buffering' : 'paused');
      this.presenter.clear(this.keepPicture);
      this.ring?.setPlaying(false);
      this.clock.useWall(t, false);
      try {
        await this.loadAudioDecoder(s, audioType);
      } catch (err) {
        if (gen !== this.seekGeneration) return;
        this.audioUnavailable(s, audioType, err);
      }
      if (gen !== this.seekGeneration) return;
    }
    const secondary = await this.prepareSecondaryAudio(s);
    if (gen !== this.seekGeneration) return;
    s.dropBeforeUs = t - SEEK_TOLERANCE_US;
    s.pip?.video.restart();
    this.pipDirty = true;
    this.presenter.clear(this.keepPicture);
    this.offsets = [];
    this.wantPlaying = autoplay;
    this.setState(autoplay ? 'buffering' : 'paused');

    const ring = this.ring;
    if (s.audioActive && ring && this.audioWriter) {
      ring.setPlaying(false);
      this.clock.useWall(t, false); // the target meanwhile, not the ring's old position (as above)
      this.audioWriter.stop(); // what is queued is the old position's
      await ring.requestDiscard();
      if (gen !== this.seekGeneration) return;
      this.clock.useAudio(ring, t);
      this.audioWriter.start(t);
      this.clearVisualizer(); // what was analysed while the old place drained
      this.audioWriter.setSecondary(secondary !== null);
    } else {
      this.clock.useWall(t, false);
    }
    this.emitTime(t, true);
    s.pipeline.setAudioStream(s.audioActive ? s.audioStream : null);
    s.pipeline.setIgStream(this.igStreamNumber());
    s.pipeline.start(t);
    this.kickFill(true); // a seek outside what the cache holds restarts the fill there
  }

  private async play(): Promise<void> {
    const s = this.session;
    if (!s) return;
    if (this.state === 'ended') {
      await this.startAt(0, true);
      return;
    }
    if (this.state === 'paused' && this.audioRecovered(s)) {
      await this.startAt(this.clock.nowUs(), true, 'keep'); // rebase onto the recovered audio output
      return;
    }
    this.wantPlaying = true;
    // during a still the read is stopped on purpose (_bd_read_locked returns nothing): playing, with the output held
    // until the still ends, not buffering for data that never comes
    if (this.state === 'paused') this.setState(this.held ? 'playing' : 'buffering');
  }

  /** Audio was disabled by a stalled output that has since started running again. */
  private audioRecovered(s: Session): boolean {
    return s.audioStalledBeat !== null && this.ring !== null && this.ring.heartbeat() !== s.audioStalledBeat;
  }

  private close(): void {
    this.stopBdj();
    this.dropEarlyBdj();
    this.stopNavigator();
    this.teardownSession();
    this.stopPg();
    this.pgRegs = null;
    this.dropEncode();
    this.resetTextSubtitles();
    this.emitSubtitles();
    this.dropRemote();
    // the deinterlacer's GPU backend (its ring of plane textures) goes with the disc
    this.interlacedVideo?.dispose();
    this.interlacedVideo = null;
    this.source = null;
    this.disc = null;
    this.setState('idle');
  }

  private pause(): void {
    if (!this.session) return;
    this.wantPlaying = false;
    this.ring?.setPlaying(false);
    this.clock.setRunning(false);
    // the stopped clock's exact time goes out before the state, so a place saved at the pause doesn't trail it
    this.emitTime(Math.min(this.clock.nowUs(), this.session.timeline.durationUs), true);
    if (this.state === 'playing' || this.state === 'buffering') this.setState('paused');
  }

  /**
   * Fast forward or reverse (a player's Forward Play and Backward Play at a speed): playback pauses and pictures are
   * shown in turn, each a seek to where the rate has got to by the wall clock, so a slow source shows fewer pictures
   * and not a slower scan. `scanTick` fetches them. A BD-J title that asked for the key gets it instead.
   */
  private async startScan(direction: 1 | -1): Promise<void> {
    const s = this.session;
    if (!s || this.held || s.audioOnly) return;
    if (this.state !== 'playing' && this.state !== 'paused' && this.state !== 'buffering') return;
    if (await this.bdjTakesKey(direction > 0 ? 'fastForward' : 'rewind')) return;
    if (this.session !== s || this.refused(direction > 0 ? 'forwardPlay' : 'backwardPlay')) return;
    const old = this.scan;
    // the same direction again doubles the speed; the other direction starts over
    const rate = old && Math.sign(old.rate) === direction ? direction * Math.min(Math.abs(old.rate) * 2, SCAN_MAX_RATE) : direction * 2;
    if (this.scanAt(s, rate)) this.bdj?.host.setRate(rate * RATE_NORMAL);
  }

  /** Scans `s` at `rate` (±2 to ±32) from the picture on screen, or changes a scan's speed; false when it already ran at it. */
  private scanAt(s: Session, rate: number): boolean {
    const nowMs = this.deps.nowMs();
    const old = this.scan;
    if (old && old.rate === rate) return false;
    const fromUs = old ? old.lastUs : this.clock.nowUs();
    if (!old) {
      this.pause();
      this.pausedHere = true;
    }
    this.scan = {
      rate, anchorUs: fromUs, anchorMs: nowMs, lastUs: fromUs, session: s,
      seekMs: old?.seekMs ?? nowMs, shownMs: old ? old.shownMs : nowMs - SCAN_DWELL_MS, busy: old?.busy ?? false,
    };
    this.deps.emit({ type: 'scan', rate });
    return true;
  }

  /**
   * The rate the player plays when a program asks for `rate` (1 is normal speed): held at 0, fast forward and reverse
   * at the nearest of 2 to 32 times, slow motion at the nearest of a half to a sixteenth, else normal speed.
   */
  private playedRate(rate: number): number {
    if (!Number.isFinite(rate) || rate === 0) return 0;
    const nearest = (v: number, lowest: number, highest: number): number => Math.min(highest, Math.max(lowest, 2 ** Math.round(Math.log2(v))));
    if (rate < 0) return -nearest(Math.max(-rate, 2), 2, SCAN_MAX_RATE);
    if (rate >= 1.5) return nearest(rate, 2, SCAN_MAX_RATE);
    if (rate < 0.75) return nearest(rate, SLOW_MIN_RATE, 0.5);
    return 1;
  }

  private endScan(): void {
    if (!this.scan) return;
    this.scan = null;
    this.deps.emit({ type: 'scan', rate: 0 });
  }

  /**
   * Fetches the next picture of a fast forward or reverse once the last has been on screen for its dwell (`shown`:
   * a picture was presented this tick), or was waited for long enough. At the playlist's end the scan stops and the
   * end plays out, so the disc's program goes on as after normal play; at its start, playback goes on from there.
   */
  private scanTick(s: Session, shown: boolean): void {
    const sc = this.scan;
    if (!sc) return;
    if (sc.session !== s) {
      this.endScan();
      return;
    }
    if (sc.busy) return;
    const nowMs = this.deps.nowMs();
    if (shown && sc.shownMs === null) sc.shownMs = nowMs;
    if (sc.shownMs !== null ? nowMs - sc.shownMs < SCAN_DWELL_MS : nowMs - sc.seekMs < SCAN_WAIT_MS) return;
    const byRate = sc.anchorUs + sc.rate * (nowMs - sc.anchorMs) * 1000;
    const target = sc.rate > 0 ? Math.max(byRate, sc.lastUs + SCAN_MIN_STEP_US) : Math.min(byRate, sc.lastUs - SCAN_MIN_STEP_US);
    const endUs = s.timeline.durationUs;
    sc.busy = true;
    if (target <= 0 || target >= endUs - SCAN_MIN_STEP_US) {
      const at = target <= 0 ? 0 : Math.max(0, endUs - 100_000);
      this.enqueue(async () => {
        if (this.scan !== sc) return;
        this.endScan();
        this.notifySeeked(at);
        await this.startAt(at, true);
        this.bdj?.host.setRate(RATE_NORMAL);
      });
      return;
    }
    this.enqueue(async () => {
      if (this.scan !== sc) return;
      const at = this.viewerSeekTarget(target);
      if (at !== target) {
        // an item that may only be entered at its start: the scan goes on from there
        sc.anchorUs = at;
        sc.anchorMs = this.deps.nowMs();
      }
      sc.lastUs = at;
      this.notifySeeked(at);
      await this.pictureKept(() => this.startAt(at, false));
      sc.seekMs = this.deps.nowMs();
      sc.shownMs = null;
      sc.busy = false;
    });
  }

  /**
   * Slow motion (Forward Play at a fraction of the speed): the session plays on without sound against the wall
   * clock at the rate, from a re-read where the picture is. `endSlow` gives the sound back; the command that ended
   * it re-reads. On the element path the clock block carries the rate, and the page plays the element at it.
   */
  private async startSlow(): Promise<void> {
    const s = this.session;
    if (!s || this.held || s.audioOnly) return;
    if (this.state !== 'playing' && this.state !== 'paused' && this.state !== 'buffering') return;
    if (this.refused('forwardPlay')) return;
    const old = this.slow;
    const rate = old ? Math.max(old.rate / 2, SLOW_MIN_RATE) : 0.5;
    if (old?.rate === rate) return;
    this.bdj?.host.setRate(rate * RATE_NORMAL);
    await this.slowAt(s, rate);
  }

  /** Plays `s` in slow motion at `rate` (a half to a sixteenth), or changes the speed of slow motion. */
  private async slowAt(s: Session, rate: number): Promise<void> {
    const old = this.slow;
    if (old?.rate === rate) return;
    this.slow = { rate, session: s, audio: old ? old.audio : s.audioActive };
    this.clock.setRate(rate);
    this.deps.emit({ type: 'scan', rate });
    if (old) return;
    s.audioActive = false;
    await this.pictureKept(() => this.startAt(this.clock.nowUs(), true, 'keep'));
  }

  private endSlow(): void {
    const sl = this.slow;
    if (!sl) return;
    this.slow = null;
    this.clock.setRate(1);
    if (sl.audio) sl.session.audioActive = true;
    this.deps.emit({ type: 'scan', rate: 0 });
  }

  /**
   * Frame step: while paused, the picture after the one on screen is shown, by a seek just past it; `back` shows the
   * one before, by a seek one frame period before it.
   */
  private async frameStep(back: boolean): Promise<void> {
    const s = this.session;
    if (!s || this.state !== 'paused' || this.held || s.audioOnly) return;
    if (this.refused(back ? 'backwardPlay' : 'forwardPlay')) return;
    const shown = this.presenter.current?.timestamp;
    const frameUs = 1e6 / (frameRateOf(s.videoRate) ?? 30_000 / 1001);
    const from = shown ?? this.clock.nowUs();
    // back: the seek shows the first picture not earlier than its target less the tolerance, the one a period before
    const target = back ? Math.max(0, from - frameUs + SEEK_TOLERANCE_US / 2) : shown !== undefined ? shown + SEEK_TOLERANCE_US + 1 : from + frameUs;
    if (back && from <= 0) return;
    if (target >= s.timeline.durationUs) return;
    const at = this.viewerSeekTarget(target);
    this.notifySeeked(at);
    await this.pictureKept(() => this.startAt(at, false));
  }

  /** Runs a seek that keeps the picture on screen until the seek's own picture shows. */
  private async pictureKept(seek: () => Promise<void>): Promise<void> {
    this.keepPicture = true;
    try {
      await seek();
    } finally {
      this.keepPicture = false;
    }
  }

  private async skipChapter(direction: 1 | -1): Promise<void> {
    const s = this.session;
    if (!s || s.chapters.length === 0) return;
    const now = this.clock.nowUs();
    let target: number | undefined;
    if (direction > 0) {
      target = s.chapters.find((c) => c.startUs > now + NEXT_CHAPTER_GUARD_US)?.startUs;
    } else {
      target = [...s.chapters].reverse().find((c) => c.startUs < now - PREV_CHAPTER_RESTART_US)?.startUs ?? 0;
    }
    if (target !== undefined) {
      target = this.viewerSeekTarget(target);
      this.notifySeeked(target);
      // a viewer's chapter skip is a seek: it tries field rate again after the frame-rate step, as `seek` does
      s.deinterlace?.video.returnToFieldRate();
      await this.startAt(target, this.wantPlaying);
    }
  }

  private onVideoUnit(s: Session, u: PipelineUnit): void {
    if (s.element) {
      s.element.push({ data: u.data, ptsUs: u.ptsUs, ...(u.dtsUs !== undefined ? { dtsUs: u.dtsUs } : {}), inRange: u.inRange });
      return;
    }
    const decoder = s.decoder;
    if (!decoder) return; // no picture: the pipeline does not read the video PID
    const unit: HeldVideoUnit = {
      data: u.data,
      ptsUs: u.ptsUs,
      discard: !u.inRange || u.ptsUs < s.dropBeforeUs,
      ...(u.key !== undefined ? { key: u.key } : {}),
      ...(u.dtsUs !== undefined ? { dtsUs: u.dtsUs } : {}),
      inRange: u.inRange,
      ...(s.stereo?.on ? { dependent: u.dependent ?? null } : {}),
    };
    if (s.stereo?.on && u.dependent) {
      if (u.inRange) s.stereo.pairs++;
      // the first unit of a group of pictures carries the group's depth offsets
      const offsets = offsetMetadata(u.dependent);
      if (offsets) s.stereo.offsets.add(u.ptsUs, offsets);
    }
    switch (s.videoState) {
      case 'configured':
        s.pendingVideo.push(unit);
        this.feedDecoder(s);
        return;
      case 'failed':
        return;
      case 'configuring':
        s.pendingVideo.push(unit);
        return;
      case 'unconfigured': {
        if (!canStartStream(s.videoCodingType, u.data, u.key)) return;
        s.videoState = 'configuring';
        s.pendingVideo.push(unit);
        const coding = this.elementCoding(s);
        const found = coding ? this.elementQueryFor(s, coding, u) : null;
        if (coding && found && decoder instanceof WebCodecsVideoDecoder) this.choosePath(s, decoder, u, coding, found);
        else this.configureDecoder(s, decoder, u);
      }
    }
  }

  /**
   * Configures the session's decoder from its first unit (the canvas path); the units held meanwhile are fed once it is.
   * A WASM decoder that can't start leaves the playlist without a picture (videoWasmFallback).
   */
  private configureDecoder(s: Session, decoder: CanvasVideoDecoder, u: PipelineUnit): void {
    // the canvas path converts PQ video to SDR for the peak the stream's first access unit gives
    this.compositor?.setHdrPeak?.(s.videoCodingType === CodingType.HEVC ? streamMaxCll(u.data) : null);
    decoder.configure({ codingType: s.videoCodingType, firstUnit: u.data, interlaced: s.interlaced, ...(s.stereo?.on ? { stereo: { baseViewIsRight: s.stereo.baseViewIsRight } } : {}), ...(u.key !== undefined ? { key: u.key } : {}), ...(s.videoCodecPrivate ? { codecPrivate: s.videoCodecPrivate } : {}) }).then(
      () => {
        if (this.session !== s) {
          decoder.close(); // configure() finished after teardown and opened a fresh decoder
          return;
        }
        s.videoState = 'configured';
        this.feedDecoder(s);
      },
      (err: unknown) => {
        if (this.session !== s) return;
        s.videoState = 'failed';
        if (decoder instanceof WasmVideoDecoder) {
          this.videoWasmFallback(s, err instanceof Error ? err.message : String(err));
          return;
        }
        // a playlist the user picked whose decoder can't be configured is gone (playlistCleared), so the picker
        // shows the reason, as for a pick that fails to open; a disc program's playlist stays, in error
        if (err instanceof UnsupportedCodecError && s.owner === 'user') this.teardownSession();
        this.fail(err);
      },
    );
  }

  /** Whether the session has a picture: decoded here (the canvas path) or shown by the page's video element. */
  private hasPicture(s: Session): boolean {
    return s.decoder !== null || s.element !== null;
  }

  /**
   * The remuxer's coding when the session may take the element path: the canvas path isn't asked for, the disc's element
   * hasn't failed, and the video is H.264 or HEVC (an encode's AV1 never). Null takes the canvas path. The page's video
   * element may not be attached yet (a disc that plays on open starts before the player screen is up): the question
   * waits for it (attachVideoElement asks again), up to ELEMENT_QUERY_TIMEOUT_MS.
   */
  private elementCoding(s: Session): 'avc' | 'hevc' | null {
    if (this.videoPath === 'canvas' || s.encode || this.elementOff) return null;
    if (s.videoCodingType === CodingType.AVC) return 'avc';
    if (s.videoCodingType === CodingType.HEVC) return 'hevc';
    return null;
  }

  /**
   * The question for the page about the session's stream, read from its first unit with parameter sets, when the video
   * path may take it to the element: with 'element' every stream the remuxer can read, with 'auto' an HDR one (its clip
   * info or SPS says so) or an SDR one that choosePath finds the engine's own decoder can't configure. Null takes the
   * canvas path without asking; with 'auto', so does a unit the remuxer fails to read, which the canvas path's decoder
   * judges as before. The colour description the stream's SPS gives comes with it, for telemetry.
   */
  private elementQueryFor(s: Session, coding: 'avc' | 'hevc', u: PipelineUnit): ElementQuestion | null {
    let stream: ReturnType<typeof elementStream>;
    try {
      stream = elementStream(coding, u.data);
    } catch (err) {
      if (this.videoPath === 'element') throw err;
      this.deps.log?.(`The video's parameter sets could not be read for the video element: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (!stream) return null;
    return { query: elementQuery(stream, s.startClips, s.videoRate), colour: stream.colour };
  }

  /**
   * The session's first unit with parameter sets came: the question about its stream goes to the page, whose answer
   * (cached per elementQueryKey, `'timeout'` after ELEMENT_QUERY_TIMEOUT_MS) picks the path. The engine's own decoder is
   * asked first when the canvas may keep the stream: an SDR stream under 'auto' stays on the canvas while WebCodecs
   * decodes it, and a shader set keeps any stream there while WebCodecs decodes it (one it can't decode goes to the page
   * all the same, since the shaders need decoded frames). The units read meanwhile wait in pendingVideo.
   */
  private choosePath(s: Session, decoder: WebCodecsVideoDecoder, first: PipelineUnit, coding: 'avc' | 'hevc', found: ElementQuestion): void {
    const sdrAuto = this.videoPath === 'auto' && !found.query.hdr && !this.elementPreferred;
    s.byPreference = this.videoPath === 'auto' && !found.query.hdr && this.elementPreferred;
    const config = { codingType: s.videoCodingType, firstUnit: first.data, ...(first.key !== undefined ? { key: first.key } : {}), ...(s.videoCodecPrivate ? { codecPrivate: s.videoCodecPrivate } : {}) };
    if (!sdrAuto && !this.shadersOn) {
      // the page alone decides; whether WebCodecs could decode it too is noted on the side, so a shader set turned on
      // later doesn't reopen on the canvas a stream that would only come back to the element
      // (asked of a decoder of its own: the session's is closed if the element path is taken, which answers no)
      void new WebCodecsVideoDecoder(this.deps.videoCodecApi).canConfigure(config).then((canvasPlays) => {
        if (!canvasPlays) s.canvasRefused = true;
      });
      this.chooseByPage(s, decoder, first, coding, found);
      return;
    }
    void decoder.canConfigure(config).then((canvasPlays) => {
      if (this.session !== s || s.decoder !== decoder || s.videoState !== 'configuring') return;
      if (!canvasPlays) {
        s.canvasRefused = true;
        this.chooseByPage(s, decoder, first, coding, found);
      } else if (sdrAuto) {
        this.configureDecoder(s, decoder, first);
      } else if (this.shadersOn) {
        s.shaderHeldQuery = found.query; // the canvas only for the shaders: turning them off asks again
        this.configureDecoder(s, decoder, first);
      } else {
        this.chooseByPage(s, decoder, first, coding, found); // the set went off meanwhile
      }
    });
  }

  /**
   * Asks the page (or its cached answer) whether the element plays the stream, and takes that path or the canvas; the
   * question and its answer go into the session's telemetry.
   */
  private chooseByPage(s: Session, decoder: WebCodecsVideoDecoder, first: PipelineUnit, coding: 'avc' | 'hevc', found: ElementQuestion): void {
    const { query, colour } = found;
    const trace: ElementQueryTelemetry = {
      codec: query.codec,
      hdr: query.hdr,
      size: query.width !== undefined && query.height !== undefined ? { width: query.width, height: query.height, ...(query.frameRate !== undefined ? { frameRate: query.frameRate } : {}) } : null,
      mse: null,
      decodingInfo: null,
      answer: null,
      colour: colour ? { primaries: colour.primaries, transfer: colour.transfer, matrix: colour.matrix } : null,
    };
    s.elementQuery = trace;
    const decide = (answer: boolean | 'timeout'): void => {
      if (s.elementQuery === trace) {
        const check = answer === 'timeout' ? null : this.elementQueries.checkOf(query);
        s.elementQuery = { ...trace, mse: check?.mse ?? null, decodingInfo: check?.decodingInfo ?? null, answer };
      }
      if (this.session !== s || s.decoder !== decoder || s.videoState !== 'configuring') return;
      if (answer === true && this.clockWriter && (!this.shadersOn || s.canvasRefused)) this.startElement(s, decoder, coding, query.hdr !== null);
      else {
        // a set turned on while the page was asked keeps the canvas for the shaders alone: turning it off asks again
        if (answer === true && this.clockWriter && this.shadersOn) s.shaderHeldQuery = query;
        this.configureDecoder(s, decoder, first);
      }
    };
    const cached = this.elementQueries.cached(query);
    if (cached !== undefined) decide(cached);
    else void this.elementQueries.askElement(query).then(decide);
  }

  /**
   * The session takes the element path: its decoder goes unused, the element starts at the session's start time
   * (videoReset before the first init), and the units held so far go to the remuxer. `hdr`: the stream is HDR (videoHdr).
   */
  private startElement(s: Session, decoder: WebCodecsVideoDecoder, coding: 'avc' | 'hevc', hdr: boolean): void {
    decoder.close(); // never configured: no WebCodecs decoder was made
    s.decoder = null;
    // the page's video element shows interlaced video as the browser does
    s.deinterlace?.video.reset();
    s.deinterlace = null;
    this.deinterlaceWoven = null;
    s.videoState = 'configured';
    s.elementHdr = hdr;
    if (hdr) this.setVideoHdr(true);
    const element = new ElementSession(coding, {
      emit: (event, transfer) => this.deps.emit(event, transfer),
      nextGeneration: () => ++this.elementResets,
      isCurrent: () => this.session === s,
      durationUs: () => s.timeline.durationUs,
      shown: (size, first) => {
        if (!first) {
          this.compositor?.setElementSize?.(size);
        } else {
          this.compositor?.startPlaylist?.(true, { element: size, hdr });
          this.elementDirty = true;
        }
      },
    });
    s.element = element;
    element.begin(s.startedAtUs, !this.wantPlaying);
    const held = s.pendingVideo;
    s.pendingVideo = [];
    for (const u of held) element.push({ data: u.data, ptsUs: u.ptsUs, ...(u.dtsUs !== undefined ? { dtsUs: u.dtsUs } : {}), inRange: u.inRange ?? true });
    if (s.eof) this.endElement(s);
  }

  /** The element path's end of input: the last segment goes out, then videoEnded. */
  private endElement(s: Session): void {
    s.element?.flush();
    s.flushed = true;
    if (this.session === s) this.deps.emit({ type: 'videoEnded' });
  }

  /**
   * The element failed (`message` says how): the playlist reopens at the same time on the canvas path, with a fresh
   * decoder, the page's element is released, and the disc's later playlists stay on the canvas.
   */
  private async elementFallback(s: Session, message: string): Promise<void> {
    if (this.session !== s || !s.element) return;
    const hdr = s.elementHdr;
    this.elementOff = true;
    this.elementFailure = message;
    s.element = null;
    s.elementHdr = false;
    this.setVideoHdr(false);
    s.decoder = new WebCodecsVideoDecoder(this.deps.videoCodecApi);
    if (s.interlaced) s.deinterlace = this.startDeinterlace(s);
    this.wireDecoder(s, s.decoder);
    s.videoState = 'unconfigured';
    this.deps.emit({ type: 'videoElementStop' });
    this.compositor?.startPlaylist?.(true);
    this.elementDirty = true;
    this.notice(
      'element-failed',
      hdr
        ? "HDR video couldn't play in this browser, so it shows without HDR"
        : `The video couldn’t play through the browser’s video player (${message}), so it plays on the canvas.`,
    );
    await this.startAt(this.clock.nowUs(), this.wantPlaying, 'keep');
  }

  /** Tells the page whether an HDR stream plays on the element path (videoHdr), when that changes. */
  private setVideoHdr(on: boolean): void {
    if (this.videoHdr === on) return;
    this.videoHdr = on;
    this.deps.emit({ type: 'videoHdr', hdr: on });
    if (on) this.hdrMayRebuild();
    this.hdrSync();
  }

  /** attachVideoElement: the engine publishes its clock there; an element session's video starts again at the clock, so the new element gets its init. */
  private async attachVideoElement(clock: SharedArrayBuffer): Promise<void> {
    this.clockWriter = new ClockBlockWriter(clock);
    this.publishClock();
    // questions asked before an element was attached went to no one: the new element's output answers them
    this.elementQueries.askAgain();
    const s = this.session;
    if (s?.element) await this.startAt(this.clock.nowUs(), this.wantPlaying, 'keep');
  }

  /** The page's HDR overlay canvas, or a change of its display: handled at once. */
  private hdrCommand(cmd: Extract<EngineCommand, { type: 'attachHdrCanvas' | 'setDisplayHdr' }>): void {
    if (cmd.displayHdr !== this.displayHdr) {
      this.displayHdr = cmd.displayHdr;
      this.syncCapabilities();
    }
    if (cmd.type === 'setDisplayHdr') {
      if (!this.hdrOverlay || this.hdrOverlay.displayHdr === cmd.displayHdr) return;
      this.hdrOverlay.displayHdr = cmd.displayHdr;
    } else {
      // a second canvas (a remounted player screen) replaces the first and its presenter
      this.hdrOverlay?.presenter?.dispose();
      this.compositor?.setHdrPresenter?.(null, this.hdrPresenterOptions(1));
      this.hdrOverlay = {
        canvas: cmd.canvas,
        displayHdr: cmd.displayHdr,
        gain: clampGain(cmd.gain),
        presenter: null,
        state: 'none',
        reason: null,
        losses: 0,
        rebuild: false,
        present: { last: 0, sum: 0, max: 0, count: 0 },
      };
    }
    this.hdrSync();
  }

  /**
   * Gives the compositor the HDR overlay presenter while the display reports HDR (it uses it only over an HDR stream on
   * the element path), and takes it back otherwise. The presenter is made the first time an HDR element session plays
   * on an HDR display, so no GPU device is opened on an SDR display or for SDR discs. One that couldn't be made isn't
   * tried again for the page's canvas; one lost (iOS loses GPU devices in the background) is made once more, at the next
   * HDR element session or when the page shows again, and a second loss is final.
   */
  private hdrSync(): void {
    const h = this.hdrOverlay;
    if (!h) return;
    const mayMake = h.state === 'none' || (h.state === 'lost' && h.losses === 1 && h.rebuild);
    if (mayMake && h.displayHdr && this.videoHdr && this.deps.createHdrPresenter) {
      h.state = 'pending';
      h.rebuild = false;
      const onLost = (reason: string): void => {
        if (this.hdrOverlay !== h || h.state === 'lost') return;
        h.presenter = null;
        h.state = 'lost';
        h.reason = reason;
        h.losses++;
        this.deps.log?.(`HDR overlays: ${reason}; subtitles and menus over HDR video are drawn as SDR${h.losses === 1 ? ' until the GPU is set up again' : ''}`);
        this.hdrSync();
      };
      void this.deps.createHdrPresenter(h.canvas, onLost).then(
        (made) => this.hdrMade(h, made),
        (err: unknown) => this.hdrMade(h, { reason: String(err) }),
      );
      return;
    }
    this.compositor?.setHdrPresenter?.(h.displayHdr ? h.presenter : null, this.hdrPresenterOptions(h.gain));
    this.elementDirty = true; // the overlays move between the canvases at the next paint
  }

  /** How the compositor uses the presenter: the gain, the memory profile's largest layer, and the page told where it goes. */
  private hdrPresenterOptions(gain: number): HdrPresenterOptions {
    return {
      gain,
      maxPixels: this.memory.hdrOverlayMaxPixels,
      place: (rect, picture, up) => this.deps.emit({ type: 'hdrOverlayPlace', up, rect, picture }),
    };
  }

  /** A presenter lost once may be made again now (the next HDR element session, or the page shown again). */
  private hdrMayRebuild(): void {
    const h = this.hdrOverlay;
    if (!h || h.state !== 'lost' || h.losses !== 1) return;
    h.rebuild = true;
    this.hdrSync();
  }

  /** Ends a paint: the compositor hands an HDR overlay layer to its presenter, timed for telemetry. */
  private presentOverlays(): void {
    const c = this.compositor;
    if (!c?.present) return;
    const h = this.hdrOverlay;
    if (!h || !c.hdrActive?.()) {
      c.present();
      return;
    }
    const t0 = this.deps.nowMs();
    c.present();
    const ms = this.deps.nowMs() - t0;
    const p = h.present;
    p.last = ms;
    p.sum += ms;
    p.max = Math.max(p.max, ms);
    p.count++;
  }

  private hdrMade(h: NonNullable<Player['hdrOverlay']>, made: HdrPresenterResult): void {
    // replaced by another canvas, or lost before this answer came
    if (this.hdrOverlay !== h || h.state !== 'pending') {
      if ('presenter' in made) made.presenter.dispose();
      return;
    }
    if ('presenter' in made) {
      h.presenter = made.presenter;
      h.state = 'webgpu';
    } else {
      h.state = 'unavailable';
      h.reason = made.reason;
      this.deps.log?.(`HDR overlays: ${made.reason}; subtitles and menus over HDR video are drawn as SDR`);
    }
    this.hdrSync();
  }

  private hdrOverlayTelemetry(): HdrOverlayTelemetry | null {
    const h = this.hdrOverlay;
    if (!h) return null;
    const p = h.present;
    return {
      displayHdr: h.displayHdr,
      presenter: h.state,
      reason: h.reason,
      active: this.compositor?.hdrActive?.() ?? false,
      gain: h.gain,
      layer: this.compositor?.hdrLayerSize?.() ?? null,
      presentMs: p.count > 0 ? { last: p.last, mean: p.sum / p.count, max: p.max, count: p.count } : null,
    };
  }

  /** The video element's reports, handled at once. */
  private elementReport(cmd: Extract<EngineCommand, { type: 'videoElementAnswer' | 'videoBuffered' | 'videoStalled' | 'videoResumed' | 'videoFrameShown' | 'videoElementFailed' | 'videoSync' }>): void {
    const s = this.session;
    switch (cmd.type) {
      case 'videoElementAnswer':
        this.elementQueries.answer(cmd, cmd.playable, cmd.check);
        return;
      case 'videoBuffered':
        // a report the page made before the latest reset describes what it has since dropped
        if (!s?.element) return;
        if (s.element.buffered(cmd.generation, cmd.endUs, cmd.segments, this.clock.nowUs()) === 'evicted') {
          // the element dropped video at the playhead that was sent (a ManagedMediaSource evicts under memory pressure):
          // reading starts again at the clock, so the element gets it again
          this.deps.log?.('The video element dropped the video at its playhead: reading it again');
          void this.startAt(this.clock.nowUs(), this.wantPlaying, 'keep');
        }
        return;
      case 'videoStalled':
        // the element ran dry while playing: the audio (or the wall clock) holds, as for a read stall, until it has data
        if (!s?.element || cmd.generation !== s.element.generation || this.state !== 'playing' || this.held) return;
        s.element.stall(cmd.generation);
        if (s.audioActive && this.ring) this.ring.setPlaying(false);
        else this.clock.setRunning(false);
        this.setState('buffering');
        return;
      case 'videoFrameShown':
        // the session's first element frame: the background still stops covering it
        if (!s?.element || cmd.generation < s.element.firstGeneration) return;
        this.noteBdjFirstFrame(s);
        this.compositor?.elementFrameShown?.();
        this.elementDirty = true;
        return;
      case 'videoResumed':
        // nothing to do: while the engine buffers, the page pauses the element, so the resume is decided by the buffered
        // end (elementReady), which videoBuffered reports
        return;
      case 'videoElementFailed':
        this.deps.log?.(`The video element failed: ${cmd.message}`);
        if (!s?.element || cmd.generation < s.element.firstGeneration) return;
        void this.elementFallback(s, cmd.message);
        return;
      case 'videoSync':
        if (!s?.element) return;
        this.offsets.push(...cmd.offsetsUs);
        this.elementFrames = { presented: cmd.presented, dropped: cmd.dropped, catchUps: cmd.catchUps };
        return;
    }
  }

  /**
   * The playlist time the canvas path picks pictures by and judges them late or dropped against: the audio clock
   * smoothed between its steps (PresentationClock), so pictures at field rate, finer than a step, are each shown once.
   * Everything else (audio, subtitles, the navigator, the end of a playlist, telemetry) follows the clock itself.
   */
  private presentUs(): number {
    return this.presentClock.at(this.clock.nowUs(), this.state === 'playing' && !this.held, this.deps.nowMs());
  }

  /**
   * The playlist time subtitles (PG and text) are drawn at: while the clock runs, the time of the picture on screen on
   * the canvas path, so a sign follows what it tracks, a line timed to a cut changes with the picture, and a decoder
   * stall holds them with the picture. `showUs` (the presentation time) otherwise: with no picture, on the element path
   * (whose element follows that time), while the clock is stopped (paused, a still held), and once no newer picture can
   * come soon (the last picture of the playlist, or one followed only after a gap, as a still item's single picture
   * is), so a caption timed after that picture still shows.
   */
  private subtitleUs(showUs: number): number {
    const s = this.session;
    const shown = s?.element ? null : this.presenter.current;
    if (!s || !shown || !this.presentClock.running) return showUs;
    const next = this.presenter.nextTimestamp;
    const noNewer = next === null ? s.flushed : next - shown.timestamp > PICTURE_GAP_US;
    return noNewer ? showUs : shown.timestamp;
  }

  /** Writes the clock to the clock block (when the page gave one): the line through the audio clock's steps, running once it moves. */
  private publishClock(): void {
    const writer = this.clockWriter;
    if (!writer) return;
    const epochMs = this.elementEpochMs();
    const running = this.state === 'playing' && !this.held;
    const slow = this.slow;
    if (slow) {
      // slow motion runs on the wall clock, which has no steps to draw a line through: published as read, with its rate
      this.clockLine.at(0, false, epochMs);
      writer.write(this.clock.nowUs(), running, epochMs, slow.rate);
      return;
    }
    const line = this.clockLine.at(this.clock.nowUs(), running, epochMs);
    writer.write(line.clockUs, line.running, epochMs);
  }

  private elementEpochMs(): number {
    return this.deps.elementEpochMs ? this.deps.elementEpochMs() : performance.timeOrigin + performance.now();
  }

  /** Coding type of the selected audio stream in the play item containing `timeUs`, if playable. */
  private audioCodingTypeAt(s: Session, timeUs: number): number | null {
    if (s.encode) return s.audioStream !== null && s.tracks[s.audioStream - 1]?.playable ? CODING_OPUS : null;
    const entry = audioEntryFor(s.playItems[s.timeline.locate(timeUs).item.index], s.audioStream, s.subPaths);
    return entry && PLAYABLE_AUDIO.has(entry.codingType) ? entry.codingType : null;
  }

  /** Coding type of the selected audio stream in the first item after the one containing `timeUs` that has it, if playable. */
  private nextAudioCodingType(s: Session, timeUs: number): number | null {
    if (s.encode) return null; // one item: audioCodingTypeAt answered
    for (let i = s.timeline.locate(timeUs).item.index + 1; i < s.playItems.length; i++) {
      const entry = audioEntryFor(s.playItems[i], s.audioStream, s.subPaths);
      if (entry) return PLAYABLE_AUDIO.has(entry.codingType) ? entry.codingType : null;
    }
    return null;
  }

  /**
   * A play item without the selected audio stream gets no audio units: its span is silence in the ring, so the output and
   * the audio clock run through it and the next item's audio lands where its PTS says.
   */
  private audioItemStarted(s: Session, index: number): void {
    const item = s.playItems[index];
    if (!s.audioActive || !this.audioWriter || !item || this.session !== s || audioEntryFor(item, s.audioStream, s.subPaths)) return;
    this.audioWriter.fillSilenceTo(s.timeline.itemStartUs(index) + ((item.outTime - item.inTime) * 1000) / 45);
  }

  /** Audio that never came while the video (or, without a picture, the read position) went well past it is silence. */
  private fillMissingAudio(s: Session): void {
    const writer = this.audioWriter;
    if (!s.audioActive || !writer) return;
    this.pullAudio(s); // an asynchronous decoder's output first, so silence never fills where its PCM goes
    const readUs = this.hasPicture(s) ? s.videoReadUs : (s.pipeline.readUs ?? -Infinity);
    let untilUs = readUs - AUDIO_ABSENT_AFTER_US;
    // an asynchronous decoder (an encode's Opus) may still owe PCM for units well behind the read: no silence over it
    for (const d of s.audioDecoders.values()) {
      const pending = d.pendingFromUs?.() ?? null;
      if (pending !== null && pending < untilUs) untilUs = pending;
    }
    writer.fillSilenceTo(untilUs); // drains the queued chunks first
  }

  /**
   * One load per coding type per session (an encode's: its selected track's Opus decoder); a decoder that arrives after
   * teardown, or after an encode's audio switch dropped its load, is closed.
   */
  private loadAudioDecoder(s: Session, codingType: number): Promise<AudioDecoder> {
    let load = s.audioDecoderLoads.get(codingType);
    if (!load) {
      const p =
        s.encode && s.audioStream !== null
          ? s.encode.createDecoder(s.audioStream)
          : this.deps.createAudioDecoder(codingType, {
              outputChannels: (this.ring?.channels ?? 2) as OutputChannels,
              lossless: this.memory.losslessAudio,
              nowMs: this.deps.nowMs,
              log: this.deps.log,
              kernels: this.deps.audioKernels,
              // an album's area tells its decoder how many channels its frames carry
              ...(s.audioOnly ? { streamChannels: this.sacdArea(s)?.channels ?? 2 } : {}),
            });
      load = p;
      s.audioDecoderLoads.set(codingType, p);
      p.then(
        (d) => {
          if (this.session === s && s.audioDecoderLoads.get(codingType) === p) s.audioDecoders.set(codingType, d);
          else d.close();
        },
        () => {
          if (s.audioDecoderLoads.get(codingType) === p) s.audioDecoderLoads.delete(codingType);
        },
      );
    }
    return load;
  }

  private audioUnavailable(s: Session, codingType: number, err: unknown): void {
    const codec = streamCodingName(codingType);
    const reason = err instanceof Error ? err.message : String(err);
    const message = codingType === CODING_OPUS && err instanceof UnsupportedCodecError ? err.message : `${codec} audio can't be played (${reason}), so video will play without sound.`;
    this.deps.emit({ type: 'unsupported', kind: 'audio', codec, message });
    this.disableAudio(s, '', false); // also stops the ring (it still holds the previous track or position) and moves the clock to wall time
  }

  private onAudioUnit(s: Session, u: PipelineAudioUnit): void {
    const writer = this.audioWriter;
    if (!s.audioActive || !writer) return;
    const decoder = s.audioDecoders.get(u.codingType);
    if (!decoder) {
      // A later item switched codec: load its decoder (ready for its next units); give up once if that is impossible.
      const type = u.codingType;
      if (s.failedAudioTypes.has(type)) return;
      if (!PLAYABLE_AUDIO.has(type) && !(s.encode && type === CODING_OPUS)) {
        s.failedAudioTypes.add(type);
        this.audioUnavailable(s, type, new Error(`${streamCodingName(type)} audio is not supported.`));
        return;
      }
      const gen = this.seekGeneration;
      this.loadAudioDecoder(s, type).catch((err: unknown) => {
        // Only the read that saw these units may give up on them: after a seek, startAt owns the outcome.
        if (this.session !== s || this.seekGeneration !== gen || !s.audioActive || s.failedAudioTypes.has(type)) return;
        s.failedAudioTypes.add(type);
        this.audioUnavailable(s, type, err);
      });
      return;
    }
    let result: AudioDecodeResult;
    try {
      result = decoder.decode(u); // out-of-range units still go in, to keep decoder state continuous
    } catch (err) {
      this.audioDecoderFailed(s, err);
      return;
    }
    this.writeAudio(s, result, u.codingType, u.inRange);
  }

  /** A decoder's stream-level failure (UnsupportedCodecError): a notice, and the rest plays without sound. */
  private audioDecoderFailed(s: Session, err: unknown): void {
    if (!(err instanceof UnsupportedCodecError)) throw err;
    this.deps.emit({ type: 'unsupported', kind: 'audio', codec: streamCodingName(err.codingType), message: err.message });
    this.disableAudio(s, err.message, false);
  }

  /**
   * What an asynchronous decoder (an encode's Opus) put out since it was last asked, into the ring; a failure it reports
   * turns audio off at once (no further unit may come while the reader waits for audio).
   */
  private pullAudio(s: Session): void {
    for (const [codingType, decoder] of s.audioDecoders) {
      if (!decoder.takeOutput || !s.audioActive) continue;
      let result: AudioDecodeResult;
      try {
        result = decoder.takeOutput();
      } catch (err) {
        this.audioDecoderFailed(s, err);
        return;
      }
      this.writeAudio(s, result, codingType, true);
    }
  }

  /** An asynchronous decoder has been given units whose PCM has not come out yet. */
  private audioOwed(s: Session): boolean {
    for (const d of s.audioDecoders.values()) if ((d.pendingFromUs?.() ?? null) !== null) return true;
    return false;
  }

  /**
   * Names the stream whose decoder put out PCM (the telemetry's `audioCodec`) and what it puts out (its
   * `audioDecoding`: TrueHD and DTS-HD decoded whole or through their cores, and the decoded layout), and tells the page
   * whenever that changes.
   */
  private clearAudioDecoding(): void {
    if (this.audioDescription === null) return;
    this.audioDescription = null;
    this.deps.emit({ type: 'audioDecoding', description: null, part: null });
  }

  private noteAudioDecoding(s: Session, codingType: number): void {
    this.audioCodec = streamCodingName(codingType);
    const decoding = s.audioDecoders.get(codingType)?.decoding?.() ?? null;
    const description = decoding ? describeAudioDecoding(this.audioCodec, codingType, decoding) : this.audioCodec;
    if (description === this.audioDescription) return;
    this.audioDescription = description;
    this.deps.emit({ type: 'audioDecoding', description, part: decoding?.part ?? null });
  }

  /** Decoded PCM into the ring (at 48 kHz), counting failed frames: too many in a row turn audio off. */
  private writeAudio(s: Session, result: AudioDecodeResult, codingType: number, inRange: boolean): void {
    const writer = this.audioWriter;
    if (!s.audioActive || !writer) return;
    if (result.failedFrames > 0) {
      this.audioDecodeErrors += result.failedFrames;
      s.audioErrorsInRow += result.failedFrames;
      if (s.audioErrorsInRow > MAX_AUDIO_ERRORS_IN_ROW) {
        s.audioErrorDisabled = true;
        this.disableAudio(s, `The ${streamCodingName(codingType)} audio is too damaged to play, so playback continues without sound.`);
        return;
      }
    }
    if (result.chunks.length > 0) {
      s.audioErrorsInRow = 0;
      this.noteAudioDecoding(s, codingType);
    }
    if (!inRange) return;
    const meter = this.deps.audioMeter ?? unmetered;
    for (let chunk of result.chunks) {
      let mixed = false;
      if (chunk.sampleRate !== OUTPUT_SAMPLE_RATE) {
        // Both are linear: fold to fewer output channels first, so the filter runs on 2 channels rather than 6 or 8.
        if (chunk.channels.length > writer.outputLayout.length) {
          chunk = writer.mixToOutput(chunk);
          mixed = true;
        }
        const factor = chunk.sampleRate / OUTPUT_SAMPLE_RATE;
        if (Number.isInteger(factor)) {
          if (!s.decimator || s.decimator.factor !== factor) s.decimator = new Decimator(factor, undefined, this.deps.audioKernels);
          const decimator = s.decimator;
          const input = chunk;
          chunk = meter('mix', () => decimator.process(input));
        } else {
          // 44.1 kHz (a Video CD) and 32 kHz are no whole multiple of the output's rate
          if (!s.resampler || s.resampler.inputRate !== chunk.sampleRate) s.resampler = new Resampler(chunk.sampleRate, this.deps.audioKernels);
          const resampler = s.resampler;
          const input = chunk;
          chunk = meter('mix', () => resampler.process(input));
        }
      }
      writer.enqueue(chunk, mixed);
    }
  }

  private isFull(s: Session): boolean {
    // Rendering can be throttled (background tab); drop late frames here so reading never stalls on them.
    if (this.state === 'playing') this.presenter.dropLate(this.presentUs());
    this.feedDecoder(s);
    this.fillMissingAudio(s); // also drains the queued chunks
    return this.readerBlocked(s) || (s.audioActive && (this.audioWriter?.queuedChunks ?? 0) > 0);
  }

  /** Moves compressed video into the decoder while the decoded-frame and decode-queue caps allow. */
  private feedDecoder(s: Session): void {
    const decoder = s.decoder;
    if (s.videoState !== 'configured' || !decoder) return;
    const d = s.deinterlace;
    if (d && !d.video.pump()) {
      this.deinterlaceFailed(s);
      return;
    }
    // an interlaced stream's decode-ahead waits for the deinterlacer's ring (its pictures hold their frames' slots):
    // a slot for every frame the decoder still owes; the frames that skip it (a progressive play item's) are capped as
    // a progressive stream's are
    // (the cap is read at each step: the frames decoded meanwhile set the coded width it depends on)
    const cap = (): number => this.memory.maxQueuedFrames(this.codedWidth);
    const room = d
      ? (): boolean => d.video.freeSlots() > decoder.queueSize + decoder.fieldInputsPending && this.presenter.count((f) => !d.video.owns(f)) < cap()
      : (): boolean => this.presenter.size < cap();
    let fed = 0;
    while (fed < s.pendingVideo.length && room() && decoder.queueSize < MAX_DECODE_QUEUE) {
      decoder.decode(s.pendingVideo[fed]);
      fed++;
    }
    if (fed > 0) s.pendingVideo = s.pendingVideo.slice(fed);
    if (s.eof && s.pendingVideo.length === 0 && !s.flushStarted) this.flushDecoder(s);
  }

  /** True when the compressed-video backlog has used its read-ahead budget, so reading must wait. */
  private readerBlocked(s: Session): boolean {
    // without a picture, reading keeps the same lead over the clock as with one, on what was delivered: the audio's PTS
    // and a lower bound of the pipeline's position (EP map or byte rate), so the audio never falls behind the clock while
    // reading waits, and reading never runs faster than real time where the position is known
    if (!this.hasPicture(s)) return Math.max(s.audioReadUs, s.pipeline.readUs ?? -Infinity) - this.clock.nowUs() >= MAX_ENCODED_VIDEO_US;
    // on the element path, the lead the element holds over the clock (what it reported buffered), and what was sent but
    // not reported yet (the page's media source may still be opening, or its appends behind)
    if (s.element) return s.element.readerBlocked(this.clock.nowUs(), this.memory.elementLeadUs);
    const pending = s.pendingVideo;
    if (pending.length === 0) return false;
    let min = Infinity;
    let max = -Infinity;
    let bytes = 0;
    for (const u of pending) {
      if (u.ptsUs < min) min = u.ptsUs;
      if (u.ptsUs > max) max = u.ptsUs;
      bytes += u.data.length;
    }
    return max - min >= MAX_ENCODED_VIDEO_US || bytes >= MAX_ENCODED_VIDEO_BYTES;
  }

  /**
   * At the end of a Video CD's track, starts the next playable track, as a player without the disc's menus plays
   * the disc through; false when the disc is no Video CD or the track was its last.
   */
  private playNextTrack(s: Session): boolean {
    const disc = this.disc;
    if (!disc?.vcd || s.owner !== 'user') return false;
    const at = disc.summaries.findIndex((p) => p.id === s.playlistId);
    const next = at < 0 ? undefined : disc.summaries.slice(at + 1).find((p) => p.playable);
    if (!next) return false;
    this.playPlaylist(next.id).catch((err: unknown) => this.fail(err));
    return true;
  }

  private onPipelineEnded(s: Session): void {
    s.eof = true;
    // an asynchronous decoder gives up what it holds; pullAudio hands it on
    for (const d of s.audioDecoders.values()) void d.flush?.();
    // a synchronous one gives up the packet it held for the next (the last E-AC-3 or DTS-HD packet)
    for (const [codingType, d] of s.audioDecoders) {
      if (!d.end || !s.audioActive) continue;
      let result: AudioDecodeResult;
      try {
        result = d.end();
      } catch (err) {
        this.audioDecoderFailed(s, err);
        break;
      }
      this.writeAudio(s, result, codingType, true);
    }
    const sa = s.secondaryAudio;
    if (sa?.decoder?.end && sa.mixed !== null && s.audioActive) {
      try {
        for (const chunk of sa.decoder.end().chunks) this.audioWriter?.enqueueSecondary(chunk);
      } catch {
        // its last packet is left out
      }
    }
    this.audioWriter?.flushHeld(); // no secondary audio will come for what waits on it
    // without a picture the video read counts as delivered too: up to the last item's OUT time when its data was all
    // there (an IG-only menu loop plays to its end), else as far as the reader knows
    if (!this.hasPicture(s)) s.readEndUs = s.pipeline.doneUs ?? -Infinity;
    if (s.element) {
      this.endElement(s);
      return;
    }
    // a decoder still starting (a WASM worker loading its module) takes the held units once it is configured, and
    // feedDecoder flushes it then; counting it flushed now would end the playlist on the picture already on screen
    if (s.videoState === 'configuring') return;
    if (s.videoState !== 'configured') {
      s.flushed = true;
      return;
    }
    this.feedDecoder(s); // flushes once the compressed backlog has drained
  }

  private flushDecoder(s: Session): void {
    s.flushStarted = true;
    const gen = this.seekGeneration;
    if (!s.decoder) return;
    void s.decoder.flush().then(async () => {
      const d = s.deinterlace;
      if (d && this.session === s && this.seekGeneration === gen) {
        // the deinterlacer's last frames become pictures before the end counts
        try {
          await d.video.flush();
        } catch {
          this.deinterlaceFailed(s);
          return;
        }
      }
      if (this.session === s && this.seekGeneration === gen) s.flushed = true;
    });
  }

  /** The measurement probeVideoDecoder has in progress, or the successful one the Player keeps; a failed one is forgotten. */
  private speedProbe: Promise<VideoDecoderSpeed | null> | null = null;
  /** The measurement in flight: `disturbed` once a disc loads or plays or the page hides before it ends (it then counts as failed). */
  private speedProbeRun: { disturbed: boolean } | null = null;

  /**
   * Answers probeVideoDecoder with videoDecoderSpeed. A successful measurement is kept and answers every later ask; a
   * failed or timed-out one is answered null once and forgotten, so the next ask measures again (at most one is in flight
   * at a time: asks meanwhile get its answer). Null, measuring nothing, without a decoder or bench, and while the page is
   * hidden or a disc loads or plays (the measurement would share the device with it). One that a disc's loading or
   * playing, or the page hiding, overlapped is answered null too: its numbers would be too low (an early probe races
   * the person opening a disc).
   */
  private probeSpeed(): void {
    const wasm = this.deps.videoWasm;
    const busy = this.pageHidden || this.state === 'loading' || this.state === 'buffering' || this.state === 'playing';
    if (!wasm || (busy && !this.speedProbe)) {
      this.deps.emit({ type: 'videoDecoderSpeed', speed: null });
      return;
    }
    if (!this.speedProbe) {
      const run = { disturbed: false };
      this.speedProbeRun = run;
      this.speedProbe = probeVideoDecoderSpeed({ videoWasm: wasm, nowMs: () => this.deps.nowMs(), ...(this.deps.setTimer ? { setTimer: this.deps.setTimer } : {}) }).then((speed) => {
        if (this.speedProbeRun === run) this.speedProbeRun = null;
        return run.disturbed ? null : speed;
      });
    }
    const probe = this.speedProbe;
    void probe.then((speed) => {
      if (speed === null && this.speedProbe === probe) this.speedProbe = null;
      this.deps.emit({ type: 'videoDecoderSpeed', speed });
    });
  }

  /** The 3D measurement in progress, or the successful one the Player keeps; a failed one is forgotten. */
  private stereoProbe: Promise<number | null> | null = null;
  /** The 3D measurement in flight: `disturbed` once a disc loads or plays or the page hides before it ends. */
  private stereoProbeRun: { disturbed: boolean } | null = null;

  /**
   * Answers probeStereoDecoder with stereoDecoderSpeed, as probeSpeed does for the other decoders: one measurement at
   * a time, a success kept, a failure (the clip could not be decoded: the module, the stream or the deadline) answered
   * as 0 pictures a second and forgotten, and null without measuring while the page is
   * hidden or a disc loads or plays, or when one of those overlapped the measurement.
   */
  private probeStereoSpeed(): void {
    const wasm = this.deps.videoWasm;
    const busy = this.pageHidden || this.state === 'loading' || this.state === 'buffering' || this.state === 'playing';
    if (!wasm || wasm.mvcWasmUrl === undefined || (busy && !this.stereoProbe)) {
      this.deps.emit({ type: 'stereoDecoderSpeed', speed: null });
      return;
    }
    if (!this.stereoProbe) {
      const run = { disturbed: false };
      this.stereoProbeRun = run;
      this.stereoProbe = probeStereoDecoderSpeed({ videoWasm: wasm, nowMs: () => this.deps.nowMs(), ...(this.deps.setTimer ? { setTimer: this.deps.setTimer } : {}) }).then((fps) => {
        if (this.stereoProbeRun === run) this.stereoProbeRun = null;
        // a measurement a disc or a hidden page overlapped is no answer; one that could not decode the clip is 0
        return run.disturbed ? null : (fps ?? 0);
      });
    }
    const probe = this.stereoProbe;
    const moduleUrl = wasm.mvcWasmUrl;
    void probe.then((fps) => {
      if ((fps === null || fps === 0) && this.stereoProbe === probe) this.stereoProbe = null;
      this.deps.emit({ type: 'stereoDecoderSpeed', speed: fps === null ? null : { fps, moduleUrl } });
    });
  }

  /** The decoder for a stream of this coding type: the WASM decoder for MPEG-1, MPEG-2 and VC-1, WebCodecs otherwise. */
  private createVideoDecoder(codingType: number, opts: { readonly preferSoftware?: boolean; readonly displayAspect?: number; readonly stereo?: boolean } = {}): CanvasVideoDecoder {
    const wasm = this.deps.videoWasm;
    if (!wasm || (wasmVideoCodecFor(codingType) === null && !(opts.stereo && wasm.mvcWasmUrl))) return new WebCodecsVideoDecoder(this.deps.videoCodecApi, opts.preferSoftware !== undefined ? { preferSoftware: opts.preferSoftware } : {});
    return new WasmVideoDecoder({
      createWorker: () => wasm.createWorker(),
      wasmUrl: wasm.wasmUrl,
      ...(wasm.mvcWasmUrl !== undefined ? { mvcWasmUrl: wasm.mvcWasmUrl } : {}),
      makeFrame: frameFromPicture,
      ...(opts.displayAspect !== undefined ? { displayAspect: opts.displayAspect } : {}),
      nowMs: () => this.deps.nowMs(),
      ...(this.deps.setTimer ? { setTimer: this.deps.setTimer } : {}),
    });
  }

  /**
   * A WASM-decoded picture of the session arrived (`ptsUs`) while it plays: later than the clock by more than a frame
   * turns skipping on (the decoder leaves out B pictures), two in a row at least two frames early turn it off.
   */
  private followDecodeSpeed(s: Session, ptsUs: number): void {
    const skip = s.wasmSkip;
    const decoder = s.decoder;
    if (!skip || !(decoder instanceof WasmVideoDecoder) || this.session !== s || this.state !== 'playing') return;
    const lateUs = this.presentUs() - ptsUs;
    if (!skip.on) {
      if (lateUs <= skip.frameUs) return;
      skip.on = true;
      skip.early = 0;
      decoder.setSkipping(true);
      return;
    }
    if (-lateUs < 2 * skip.frameUs) {
      skip.early = 0;
      return;
    }
    if (++skip.early < 2) return;
    skip.on = false;
    skip.early = 0;
    skip.onUs = 0;
    decoder.setSkipping(false);
  }

  /**
   * Adds the playback time since the last tick (at most MAX_COUNTED_TICK_US; nothing while paused or hidden) to the run
   * skipping has been on, and reports the decoder slow once the run reaches SLOW_DECODE_US.
   */
  private countSkipping(s: Session, nowUs: number): void {
    const skip = s.wasmSkip;
    if (!skip) return;
    if (this.state !== 'playing' || this.pageHidden) {
      skip.lastUs = null;
      return;
    }
    if (skip.on && skip.lastUs !== null && nowUs > skip.lastUs) skip.onUs += Math.min(nowUs - skip.lastUs, MAX_COUNTED_TICK_US);
    skip.lastUs = nowUs;
    if (skip.slowSent || skip.onUs < SLOW_DECODE_US) return;
    skip.slowSent = true;
    if (s.stereo?.on) {
      // the 3D decoder can skip nothing (each view refers to the other's pictures): the film goes on in 2D
      this.stereoBreak(s, 'slow', `the decoder has been behind for ${SLOW_DECODE_US / 1e6} s`);
      return;
    }
    this.deps.log?.(`The video decoder has skipped pictures for ${SLOW_DECODE_US / 1e6} s in a row to keep up`);
    this.deps.emit({ type: 'videoDecoderTrouble', reason: 'slow' });
  }

  /**
   * Counts the time a WASM-decoded playlist wants to play while its decoder takes units and makes no picture (each tick
   * at most MAX_COUNTED_TICK_US; nothing while paused or hidden), and at NO_PICTURE_FAIL_US treats the decoder as failed
   * (videoWasmFallback): the playlist goes on without a picture, with the notice.
   */
  private watchForPicture(s: Session): void {
    const skip = s.wasmSkip;
    const decoder = s.decoder;
    if (!skip || !(decoder instanceof WasmVideoDecoder) || s.videoState === 'failed') return;
    const nowMs = this.deps.nowMs();
    if (!this.wantPlaying || this.pageHidden || decoder.unitsWithoutPicture < NO_PICTURE_UNITS) {
      skip.blankLastMs = null;
      if (decoder.unitsWithoutPicture === 0) skip.blankUs = 0;
      return;
    }
    if (skip.blankLastMs !== null && nowMs > skip.blankLastMs) skip.blankUs += Math.min((nowMs - skip.blankLastMs) * 1000, MAX_COUNTED_TICK_US);
    skip.blankLastMs = nowMs;
    if (skip.blankUs < NO_PICTURE_FAIL_US) return;
    s.videoState = 'failed';
    this.videoWasmFallback(s, `no picture came out of ${decoder.unitsWithoutPicture} units in ${NO_PICTURE_FAIL_US / 1e6} s`);
  }

  /** A seek: skipping starts off again, and the time it has been on counts from here. */
  private resetSkipping(s: Session): void {
    const skip = s.wasmSkip;
    if (!skip) return;
    if (skip.on && s.decoder instanceof WasmVideoDecoder) s.decoder.setSkipping(false);
    skip.on = false;
    skip.early = 0;
    skip.onUs = 0;
    skip.lastUs = null;
    skip.blankUs = 0;
    skip.blankLastMs = null;
  }

  /**
   * The WASM video decoder could not start or stopped (`reason`): the disc's playlists play without a picture from now
   * on, this one opening again at the same time that way, with the no-picture notice (shown even when an earlier playlist
   * of the disc cleared it) and videoDecoderTrouble 'failed'.
   */
  private videoWasmFallback(s: Session, reason: string): void {
    if (this.session !== s) return;
    if (s.stereo?.on) {
      // the 3D decoder failed: the film goes on in 2D through WebCodecs; the MPEG-2 and VC-1 decoder is not to blame
      this.stereoBreak(s, 'failed', reason);
      return;
    }
    this.videoWasmFailed = true;
    this.videoWasmFailure = reason;
    this.deps.log?.(`The video decoder failed, so the video plays without a picture: ${reason}`);
    this.deps.emit({ type: 'videoDecoderTrouble', reason: 'failed' });
    if (this.noPictureNotice === 'cleared') this.noPictureNotice = 'unsent';
    const disc = this.disc;
    this.enqueue(async () => {
      if (this.session === s && this.disc === disc && disc && this.state !== 'error') await this.restart(disc, this.restartPoint(s));
    });
  }

  private onDecoderError(s: Session, err: DecoderError): void {
    if (this.session !== s) return;
    this.decoderErrors++;
    if (!err.fatal) {
      this.notice('decoder-recovered', err.message);
      return;
    }
    s.videoState = 'failed';
    if (s.decoder instanceof WasmVideoDecoder) {
      this.videoWasmFallback(s, err.message);
      return;
    }
    s.pipeline.stop();
    this.deps.emit({ type: 'error', code: 'decoder-failed', message: err.message, paths: [] });
    this.pause();
    this.setState('error');
  }

  private updatePlayback(s: Session): void {
    if (this.held) return; // a still image: the output is stopped on purpose, so neither stall detection nor start-up applies
    if (this.state === 'playing' && !s.audioRecoveryQueued && this.audioRecovered(s)) {
      // The stalled output runs again (often just a slow start while another client opened a stream):
      // move back onto it with a seek to the current time, queued like any other command.
      s.audioRecoveryQueued = true;
      void this.handle({ type: 'seek', timeUs: this.clock.nowUs() });
    }
    if (s.audioActive && this.ring) this.fillMissingAudio(s); // the reader may be waiting or done: the ring is fed here too
    // read after the feed: an asynchronous decoder's failure found there has just turned audio off (wall clock)
    const ring = s.audioActive ? this.ring : null;
    if (this.state === 'buffering' && this.wantPlaying) {
      // a blocked reader counts as ready only once an asynchronous decoder (an encode's Opus) owes no PCM: its output
      // comes in a later event-loop task, and starting before it would play silence where it belongs
      const audioReady =
        !ring ||
        s.eof ||
        (this.readerBlocked(s) && !this.audioOwed(s)) ||
        (this.audioWriter?.queuedChunks ?? 0) > 0 ||
        (ring.buffered() * 1e6) / ring.sampleRate >= AUDIO_PREBUFFER_US;
      const videoReady = s.element
        ? s.element.elementReady(this.clock.nowUs(), s.eof)
        : s.decoder === null || this.presenter.size > 0 || this.presenter.current !== null || s.eof || s.videoState === 'failed';
      if (!audioReady || !videoReady || !this.remoteReadAhead(s)) return;
      if (s.element) s.element.stalled = false;
      if (ring) {
        ring.setPlaying(true);
        this.lastHeartbeat = ring.heartbeat();
        this.lastHeartbeatChangeMs = this.deps.nowMs();
      } else {
        this.clock.setRunning(true);
      }
      this.setState('playing');
      return;
    }
    if (this.state !== 'playing' || !ring) return;

    const beat = ring.heartbeat();
    const nowMs = this.deps.nowMs();
    if (beat !== this.lastHeartbeat) {
      this.lastHeartbeat = beat;
      this.lastHeartbeatChangeMs = nowMs;
    } else if (nowMs - this.lastHeartbeatChangeMs > HEARTBEAT_TIMEOUT_MS) {
      this.disableAudio(s, 'Audio output is not running (the browser may have blocked it), so playback continues without sound.');
      s.audioStalledBeat = beat;
      return;
    }
    if (s.eof && (this.audioWriter?.queuedChunks ?? 0) === 0) {
      // Audio is decoded as it arrives, so after EOF everything is in the ring: the video may still need a few frames
      // and the output keeps running (and the clock with it) through silence that is no underrun.
      ring.setDraining(true);
    } else if (!s.eof && ring.buffered() === 0 && !this.readerBlocked(s)) {
      ring.setPlaying(false);
      this.setState('buffering');
    }
  }

  /**
   * A NAS disc starts (and resumes) once REMOTE_START_SECONDS of stream, at the clip's TS_recording_rate, are read
   * ahead of the reader, or read-ahead can go no further (its budget is full, or the clip's file is read to its end).
   */
  private remoteReadAhead(s: Session): boolean {
    const remote = this.remote;
    const reading = s.pipeline.reading;
    if (!remote || !reading || s.eof) return true;
    const ahead = remote.bufferedAhead(reading.path);
    const needed = (REMOTE_START_SECONDS * reading.recordingRate * SOURCE_PACKET_SIZE) / TS_PACKET_SIZE;
    return ahead.bytes >= needed || ahead.toEnd || !remote.readingAhead;
  }

  private disableAudio(s: Session, message: string, notify = true): void {
    if (!s.audioActive) return;
    const now = this.clock.nowUs();
    s.audioActive = false;
    this.ring?.setPlaying(false);
    this.clock.useWall(now, this.state === 'playing');
    if (notify) this.notice('audio-disabled', message);
  }

  private emitTime(timeUs: number, force: boolean): void {
    if (!force && Math.abs(timeUs - this.lastTimeEmitted) < TIME_EVENT_INTERVAL_US) return;
    this.lastTimeEmitted = timeUs;
    this.deps.emit({ type: 'time', timeUs: Math.round(timeUs) });
  }

  /**
   * `s` is null for a BD-J menu shown with no playlist: the playback counters are then 0. The BD-J plane hash
   * (settledPlaneHash) runs on this frame path only in telemetry runs (planeHashTelemetry), once per settled plane
   * version, and may cause a one-frame hitch there.
   */
  private maybeEmitTelemetry(s: Session | null): void {
    const nowMs = this.deps.nowMs();
    if (nowMs - this.lastTelemetryMs < TELEMETRY_INTERVAL_MS) return;
    this.lastTelemetryMs = nowMs;
    const offsets = this.offsets;
    this.offsets = [];
    const ring = this.ring;
    const stats = s?.pipeline.stats ?? { corruptPackets: 0, continuityErrors: 0 };
    this.deps.emit({
      type: 'telemetry',
      telemetry: {
        clockUs: this.clock.nowUs(),
        clockMode: this.clock.mode,
        avOffsetMeanUs: offsets.length > 0 ? offsets.reduce((a, b) => a + b, 0) / offsets.length : null,
        avOffsetMaxAbsUs: offsets.length > 0 ? Math.max(...offsets.map((o) => Math.abs(o))) : null,
        framesInWindow: offsets.length,
        framesPresented: s?.element ? this.elementFrames.presented : this.presenter.presented,
        framesDropped: s?.element ? this.elementFrames.dropped : this.presenter.dropped,
        audioBufferedMs: ring ? (ring.buffered() * 1000) / ring.sampleRate : 0,
        audioUnderruns: ring?.underruns() ?? 0,
        corruptPackets: stats.corruptPackets + this.audioDecodeErrors,
        audioCodec: this.audioCodec,
        audioDecoding: this.audioDescription,
        audioOutputChannels: this.ring?.channels ?? null,
        audioDecodeErrors: this.audioDecodeErrors,
        continuityErrors: stats.continuityErrors,
        decoderErrors: this.decoderErrors,
        openGopStarts: s?.decoder?.openGop?.starts ?? 0,
        leadingPicturesSkipped: s?.decoder?.openGop?.leadingSkipped ?? 0,
        menu: this.menuActive && this.navRegs ? { page: this.navRegs.psrRead(PSR.MENU_PAGE_ID), selectedButton: this.navRegs.psrRead(PSR.SELECTED_BUTTON_ID), buttonsDrawn: this.igDraws } : null,
        igErrors: this.navigator?.igErrors ?? 0,
        soundsPlayed: this.soundsPlayed,
        pg: this.pg?.shown ?? this.encodeSubs?.pgs?.control.shown ?? null,
        pgErrors: this.pg?.errors ?? this.encodeSubs?.pgs?.control.errors ?? 0,
        textst: this.pg?.textSt ?? null,
        pgSubPath: this.pg?.subPathPg ?? null,
        dvdSubpicture: this.pg?.dvdSubpicture ?? null,
        textCue: this.textCueVisible(),
        textFile: this.textOn ? this.textTrack?.renderer.fileAt(this.clock.nowUs())?.file ?? null : null,
        ass: this.assStats(),
        shader: this.shaderStage?.stats ?? null,
        videoPath: s ? (s.element ? 'element' : 'canvas') : null,
        ...(s?.element ? { elementCatchUps: this.elementFrames.catchUps } : {}),
        elementFailure: this.elementFailure,
        videoHdr: this.videoHdr,
        hdrOverlay: this.hdrOverlayTelemetry(),
        elementQuery: s?.elementQuery ?? null,
        deinterlace: this.deinterlaceTelemetry(s),
        stereo: this.stereoTelemetry(s),
        videoDecoder: videoDecoderTelemetry(s?.decoder ?? null),
        videoDecoderFailure: this.videoWasmFailure,
        visualizer: this.visualizer?.telemetry() ?? null,
        bdj: this.bdjStartup ? { ...this.bdjStartup, inputLatencyMs: this.bdjLatency?.stats ?? null, verifyRejected: this.bdjVerifyRejected } : null,
        ...(this.deps.memoryTelemetry ? { bdjMemory: this.bdjMemory() } : {}),
        bdjPlane: this.bdj ? { flushes: this.bdj.plane.flushCount(), tapsIgnored: this.bdjTapsIgnored, ...(this.deps.planeHashTelemetry ? { hash: this.settledPlaneHash(this.bdj.plane) } : {}) } : null,
      },
    });
  }

  /**
   * The plane's hash once no flush, init or close has changed it since the last telemetry; null while it changes (or
   * while the writer holds it: tried again at the next telemetry). Hashed once per settled version.
   */
  private settledPlaneHash(plane: GraphicsPlaneReaderLike): string | null {
    const version = plane.version();
    const seen = this.planeSeen;
    if (!seen || seen.plane !== plane || seen.version !== version) {
      this.planeSeen = { plane, version, hash: null };
      return null;
    }
    seen.hash ??= plane.tryHash();
    return seen.hash;
  }

  private sinceOpenMs(): number {
    return Math.round(this.deps.nowMs() - this.openedAtMs);
  }

  private textCueVisible(): boolean {
    return this.activeText()?.visible(this.clock.nowUs(), this.textOptions()) ?? false;
  }

  private assStats(): { events: number; animated: number; renderMs: number; overBudget: number; renders: number } | null {
    const text = this.activeText();
    const showing = this.textOn ? this.textTrack?.renderer.fileAt(this.clock.nowUs())?.renderer : text instanceof MkvAssTrack ? text.renderer : undefined;
    return showing instanceof AssRenderer ? showing.stats() : null;
  }

  /** A user operation the disc masks here: refused with a notice. Discs without a navigator mask nothing. */
  private refused(op: UoOp): boolean {
    if (!this.masked(op)) return false;
    this.notice('uo-masked', UO_MASKED_MESSAGE);
    return true;
  }

  /**
   * Whether the disc forbids `op` now: an HDMV title's mask, or under a BD-J title the title's mask with the
   * playlist's and the play item's (a player applies those to the viewer's playback operations there too, where
   * libbluray at its default restriction level applies none).
   */
  private masked(op: UoOp): boolean {
    return (this.navigator?.isMasked(op) ?? false) || (this.bdj?.host.isUoMasked(op) ?? false);
  }

  private notice(code: NoticeCode, message: string): void {
    this.deps.emit({ type: 'notice', code, message });
  }

  private setState(state: PlaybackState): void {
    if (state === this.state) return;
    this.state = state;
    if (this.visualizer) this.visualizerTickMs = null; // the interval across a pause or a wait presents nothing
    if (state !== 'paused') this.pausedHere = false;
    if (state === 'loading' || state === 'buffering' || state === 'playing') {
      if (this.speedProbeRun) this.speedProbeRun.disturbed = true;
      if (this.stereoProbeRun) this.stereoProbeRun.disturbed = true;
    }
    // a wait that begins is told before the state it goes with, one that ends after the state of what came next
    if (this.programWaits()) this.syncProgramWait();
    this.deps.emit({ type: 'state', state });
    this.syncProgramWait();
  }

  /** Whether the disc's program waits on something of its own: a still held, or its navigator's own wait (a navigation timer). */
  private programWaits(): boolean {
    return this.held || this.navigator?.waiting === true;
  }

  /** Tells the page when `programWaits` changed. */
  private syncProgramWait(): void {
    const waiting = this.programWaits();
    if (waiting === this.programWaiting) return;
    this.programWaiting = waiting;
    this.deps.emit({ type: 'programWait', waiting });
  }

  private fail(err: unknown): void {
    this.reportError(err);
    this.session?.pipeline.stop();
    this.wantPlaying = false;
    this.ring?.setPlaying(false);
    this.clock.setRunning(false);
    this.setState('error');
  }

  private reportError(err: unknown): void {
    if (err instanceof DiscError) {
      this.deps.emit({ type: 'error', code: err instanceof RemoteDiscError ? err.reason : err.code, message: err.message, paths: err.paths });
    } else if (err instanceof UnsupportedCodecError && err.codingType === CODING_AV1) {
      this.deps.emit({ type: 'unsupported', kind: 'video', codec: 'AV1', message: err.message, reason: 'av1' });
    } else if (err instanceof UnsupportedCodecError) {
      this.deps.emit({ type: 'unsupported', kind: isVideoCoding(err.codingType) ? 'video' : 'audio', codec: streamCodingName(err.codingType), message: err.message });
    } else if (err instanceof MkvReadError || err instanceof NotMatroskaError) {
      this.deps.emit({ type: 'error', code: 'corrupt-disc', message: `The episode's file is damaged: ${err.message}`, paths: [] });
    } else if (err instanceof ParseError) {
      this.deps.emit({ type: 'error', code: 'corrupt-disc', message: `The disc data is damaged: ${err.message}`, paths: [] });
    } else {
      this.deps.emit({ type: 'error', code: 'internal', message: err instanceof Error ? err.message : String(err), paths: [] });
    }
  }
}

/** `item` with the name a disc gives it, when it gives one. */
function named<T extends object>(item: T, name: string | null | undefined): T & { readonly name?: string } {
  return name ? { ...item, name } : item;
}
