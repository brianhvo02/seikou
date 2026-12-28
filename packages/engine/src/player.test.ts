import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMpls, buildSoundBdmv, type IndexSpec } from '../../../tests/helpers/bdmv-builders';
import { asm, buildMovieObjects, imm, reg } from '../../../tests/helpers/hdmv-builders';
import { simpleMenuSegments } from '../../../tests/helpers/ig-builders';
import { clearSegments, subtitleSegments } from '../../../tests/helpers/pg-builders';
import { fakeNas, type FakeNas } from '../../../tests/helpers/fake-nas';
import type { RemoteDiscSpec } from './disc/disc-spec';
import type { MemoryProfileName } from './memory-profile';
import { fixtureDiscFiles } from '../../../tests/helpers/fixture-disc';
import { MvcWorkerDecoder } from './decode/mvc-worker-decoder';
import { loadMvcWasm, type MvcWasm } from './decode/wasm-mvc';
import { WasmVideoCodec as WasmVideoCodecIds } from './decode/wasm-video';
import { loadNodeAudioWasm } from '../../../tests/helpers/audio-wasm';
import { loadFreeType } from './fonts/freetype';
import { MemoryDirectory } from '../../../tests/helpers/memory-fs';
import { CACHE_DIR, safeName } from './disc/read-ahead-cache';
import { avcAu } from '../../../tests/helpers/h264-units';
import { CLIP_START_PTS, buildSyntheticDisc, discEntries, dummyAudioStream, lpcmStream, syntheticClip, type SyntheticAudioStream, type SyntheticClipSpec, type SyntheticDiscSpec, type SyntheticPgStream, type SyntheticPlaylistSpec, type SyntheticSubPathIg } from '../../../tests/helpers/synthetic-disc';
import { readFontFile } from '@seikou/ass/font-tables';
import { createFixedMeasurer } from '@seikou/ass/measure';
import { scriptKernels } from './audio/kernels';
import { Control, createRing, renderQuantum, ringViews, type RingViews } from './audio/ring';
import { findEpBefore, parseClpi, stcSpnRange } from '@seikou/bdmv/clpi-parser';
import { parseMpls, type PlayItem } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { createAudioDecoderFactory, type AudioDecoderFactory } from './decode/audio-decoder';
import type { VideoCodecApi, VideoDecoderLike } from './decode/video-decoder';
import { OverlayPlane } from '@seikou/pg';
import { RegisterFile } from './hdmv/registers';
import { CODING_DVD_LPCM } from '@seikou/dvd/model';
import { strToUint32 } from './disc/player-settings';
import { Navigator } from './nav/navigator';
import { DEFAULT_CHUNK_PACKETS } from '@seikou/bdmv/demux/m2ts-reader';
import { SOURCE_PACKET_SIZE } from '@seikou/bdmv/demux/constants';
import { serveFetch } from './disc/port-fetch';
import type { BdjPlaybackListener } from './bdj-types';
import { Player, type PlayerDeps } from './player';
import type { AudioWriter } from './audio/audio-writer';
import type { PcmChunk } from './decode/lpcm';
import { NO_PICTURE_MESSAGE, VCD_MENU_MESSAGE, type EngineEvent, type PlaybackState, type ShaderSetData, type StartPoint, type Telemetry, type VisualizerMode } from './protocol';
import type { VisualFrame } from './visualizer/analysis';
import { ShaderStage } from './shaders/stage';
import type { DrawnPicture } from './render/compositor';
import type { FrameMetrics, PictureOp } from './deinterlace/cadence';
import { Deinterlacer, type DeinterlaceBackend, type Picture } from './deinterlace/deinterlacer';
import { PgStreamControl } from './nav/subtitles';
import { PresentationClock } from './render/presentation-clock';
import { InterlacedVideo, WOVEN_NO_WEBGL2, WOVEN_OFF, wovenFrameFormat } from './deinterlace/interlaced-video';
import { SIM_COMB_CLEAN, SIM_COMB_HIGH, SIM_DIFF_HIGH, completeFilmFrames, telecine } from './deinterlace/metric-sequences';
import { CadenceDetector } from './deinterlace/cadence';
import { VideoPresenter, type PresentableFrame } from './render/video-presenter';
import type { FieldInput } from './deinterlace/field-input';
import type { WorkerLike } from './bdj-types';
import { PesAssembler } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import type { FromVideoWorker, ToVideoWorker } from './decode/video-worker-protocol';
import { stillTrackPacks } from '../../../tests/helpers/mpeg1-muxer';
import { buildVcd } from '../../../tests/helpers/vcd-builders';
import { VideoWorkerCore, type PictureDecoderLike, type VideoWorkerCoreDeps } from './decode/video-worker-core';
import { WasmVideoDecoder } from './decode/wasm-video-decoder';
import { WasmPictureDecoder, loadVideoWasm, type DecodedPicture, type VideoWasm } from './decode/wasm-video';

const originalPush = VideoPresenter.prototype.push;
import { UNAVAILABLE, type CompiledSet, type ShaderBackend } from './shaders/webgl-backend';

const decoders: FakeDecoder[] = [];
/** Every chunk a fake decoder was given since the last harness(): its timestamp and size in bytes. */
const decodedChunks: Array<{ timestamp: number; bytes: number }> = [];
const fakeCodedWidth = { value: 320 };

class FakeDecoder implements VideoDecoderLike {
  state: CodecState = 'unconfigured';
  decodeQueueSize = 0;
  constructor(private readonly init: VideoDecoderInit) {
    decoders.push(this);
  }
  configure(): void {
    this.state = 'configured';
  }
  decode(chunk: EncodedVideoChunk): void {
    const { timestamp, data } = chunk as unknown as EncodedVideoChunkInit;
    decodedChunks.push({ timestamp, bytes: data.byteLength });
    this.init.output({ timestamp, codedWidth: fakeCodedWidth.value, displayWidth: 320, displayHeight: 180, close: () => undefined } as unknown as VideoFrame);
  }
  async flush(): Promise<void> {}
  reset(): void {
    this.state = 'unconfigured';
  }
  close(): void {
    this.state = 'closed';
  }
}

const fakeApi: VideoCodecApi = {
  create: (init) => new FakeDecoder(init),
  isConfigSupported: async (config) => ({ supported: true, config }),
  makeChunk: (init) => init as unknown as EncodedVideoChunk,
};

/** 5 render quanta = 640 frames at 48 kHz. */
const STEP_MS = 640 / 48;

interface Harness {
  player: Player;
  events: EngineEvent[];
  drawn: number[];
  /** Deinterlaced pictures handed to drawVideo. */
  drawnPictures: DrawnPicture[];
  /** The IG planes handed to drawIg, one entry per call. */
  igDraws: OverlayPlane[];
  /** The PG planes handed to drawPg, one entry per call. */
  pgDraws: OverlayPlane[];
  /** The picture-in-picture windows handed to drawSecondaryVideo, one entry per call. */
  pipDraws: Array<{ timestamp: number; x: number; y: number; lumaKey: number | null }>;
  /** Callbacks the engine registered with requestFrame. */
  frames: Array<() => void>;
  /** Compositor draw calls in order: `video:<timestamp|null>`, `pg`, `ig`. */
  order: string[];
  /** The shader stages handed to setShaderStage, one entry per call. */
  shaderStages: Array<ShaderStage | null>;
  /** The 3D modes handed to setStereoMode, one entry per call. */
  stereoModes: string[];
  /** The disc's files, to open it again. */
  entries: ReturnType<typeof discEntries>;
  /** While `on`, the left channel as the output played it. */
  heard: { on: boolean; left: number[] };
  /** Whether the engine has the ring in its playing state. */
  ringPlaying(): boolean;
  /** Ring frame index of the first non-silent sample of every audible quantum the fake worklet rendered. */
  audibleFrames: number[];
  /** Underruns the fake worklet counted. */
  underruns(): number;
  /** Advance simulated time; the fake worklet consumes audio unless audio: false; ticks unless render: false. */
  play(ms: number, opts?: { render?: boolean; audio?: boolean }): Promise<void>;
  /**
   * Advance simulated time with display ticks every `tickMs` and the fake worklet consuming audio in callbacks of
   * `audioStepMs` (whole render quanta), so the audio clock moves in steps that don't line up with the ticks.
   */
  playStepped(ms: number, opts: { tickMs: number; audioStepMs: number }): Promise<void>;
  /** With `recordText`: each drawText call's time, and the timestamp of the picture on screen then (null for none). */
  textDraws: Array<{ atUs: number; pictureUs: number | null }>;
  /** Each drawVisualizer call, with the frames the fake worklet had played then. */
  visualizerDraws: Array<{ mode: VisualizerMode; frame: VisualFrame | null; timeS: number; step: number; playedFrames: number }>;
  /** clearVisualizer calls. */
  visualizerClears: { count: number };
  /** releaseVisualizer calls. */
  visualizerReleases: { count: number };
  /** The fake wall clock (PlayerDeps.nowMs), in milliseconds. */
  clock: { ms: number };
}

const noWasmFactory = createAudioDecoderFactory(() => Promise.reject(new Error('no wasm in unit tests')));

interface FakeAudioLog {
  decoded: number[];
  resets: number;
  failNext: number;
}

/** LPCM decodes for real; AC-3 decodes to silence 240 frames per unit, failing `failNext` units first. */
function fakeAudioFactory(log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 }, gate?: Promise<void>): AudioDecoderFactory {
  return async (codingType) => {
    if (codingType !== CodingType.AC3) return noWasmFactory(codingType);
    await gate;
    return {
      decode: (u) => {
        if (log.failNext > 0) {
          log.failNext--;
          return { chunks: [], failedFrames: 1 };
        }
        log.decoded.push(u.ptsUs);
        return { chunks: [{ ptsUs: u.ptsUs, sampleRate: 48_000, frames: 240, channels: ['FL', 'FR'], samples: new Float32Array(480) }], failedFrames: 0 };
      },
      reset: () => {
        log.resets++;
      },
      close: () => undefined,
    };
  };
}

async function harness(audio: number | undefined, opts: { corruptAudioPesIndex?: number; videoCodingType?: number; throwOnDraw?: boolean; audioMuxLag90k?: number; frameBytes?: number; playlists?: SyntheticPlaylistSpec[]; secondClipExtra?: Partial<SyntheticClipSpec>; audioStreams?: SyntheticAudioStream[]; secondClipAudioStreams?: SyntheticAudioStream[]; createAudioDecoder?: AudioDecoderFactory; audioKernels?: PlayerDeps['audioKernels']; audioMeter?: PlayerDeps['audioMeter']; movieObjects?: Uint8Array<ArrayBuffer>; dropFiles?: string[]; extraFiles?: Record<string, Uint8Array<ArrayBuffer>>; igUnits?: Array<{ pts: number; payload: Uint8Array }>; subPathIg?: SyntheticSubPathIg; pgStreams?: SyntheticPgStream[]; createAssDeps?: NonNullable<PlayerDeps['createAssDeps']>; createShaderBackend?: PlayerDeps['createShaderBackend']; index?: SyntheticDiscSpec['index']; playerSettings?: PlayerDeps['playerSettings']; capabilities?: PlayerDeps['capabilities']; navigation?: PlayerDeps['navigation']; remote?: FakeNas | ((files: Map<string, Uint8Array<ArrayBuffer>>) => FakeNas); remoteLimits?: PlayerDeps['remoteLimits']; clipSeconds?: number; noOpen?: boolean; cacheRoot?: MemoryDirectory; segmentBytes?: number; mutateFiles?: (files: Map<string, Uint8Array<ArrayBuffer>>) => void; videoCodecApi?: VideoCodecApi; log?: PlayerDeps['log']; videoFormat?: number; clipExtra?: Partial<Pick<SyntheticClipSpec, 'frameTicks' | 'videoRate'>>; createDeinterlaceBackend?: PlayerDeps['createDeinterlaceBackend']; videoCapture?: boolean; webglSoftwareRenderer?: PlayerDeps['webglSoftwareRenderer']; makeVideoFrame?: PlayerDeps['makeVideoFrame']; videoWasm?: (nowMs: () => number) => NonNullable<PlayerDeps['videoWasm']>; setTimer?: PlayerDeps['setTimer']; recordText?: boolean; loadFreeType?: PlayerDeps['loadFreeType']; ringChannels?: 2 | 6 } = {},
  memory?: Exclude<MemoryProfileName, 'desktop'>,
): Promise<Harness> {
  decoders.length = 0;
  decodedChunks.length = 0;
  const files = buildSyntheticDisc({
    clips: [syntheticClip('00001', opts.clipSeconds ?? 4, { audio, corruptAudioPesIndex: opts.corruptAudioPesIndex, frameBytes: opts.frameBytes, audioStreams: opts.audioStreams, igUnits: opts.igUnits, pgStreams: opts.pgStreams }), syntheticClip('00002', 4, { audio, audioMuxLag90k: opts.audioMuxLag90k, frameBytes: opts.frameBytes, audioStreams: opts.secondClipAudioStreams ?? opts.audioStreams })].map((c, i) =>
      ({ ...c, ...(opts.videoFormat !== undefined ? { videoFormat: opts.videoFormat } : {}), ...opts.clipExtra, ...(i === 1 ? opts.secondClipExtra : {}) }),
    ),
    playlists: opts.playlists ?? [{ id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 2, videoCodingType: opts.videoCodingType }],
    movieObjects: opts.movieObjects,
    index: opts.index,
    subPathIg: opts.subPathIg,
  });
  for (const f of opts.dropFiles ?? []) files.delete(f);
  opts.mutateFiles?.(files);
  for (const [path, bytes] of Object.entries(opts.extraFiles ?? {})) files.set(path, bytes);
  const remote = typeof opts.remote === 'function' ? opts.remote(files) : opts.remote;
  const events: EngineEvent[] = [];
  const drawn: number[] = [];
  const drawnPictures: DrawnPicture[] = [];
  const igDraws: OverlayPlane[] = [];
  const pgDraws: OverlayPlane[] = [];
  const pipDraws: Harness['pipDraws'] = [];
  const frames: Array<() => void> = [];
  const order: string[] = [];
  const shaderStages: Array<ShaderStage | null> = [];
  const stereoModes: string[] = [];
  let stage: ShaderStage | null = null;
  const clock = { ms: 1000 };
  const textDraws: Harness['textDraws'] = [];
  const visualizerDraws: Harness['visualizerDraws'] = [];
  const visualizerClears = { count: 0 };
  const visualizerReleases = { count: 0 };
  let ringViewsForDraws: RingViews | null = null;
  const shownUs = (): number | null => (player as unknown as { presenter: { current: { timestamp: number } | null } }).presenter.current?.timestamp ?? null;
  const player: Player = new Player({
    emit: (e) => events.push(e),
    videoCodecApi: opts.videoCodecApi ?? fakeApi,
    nowMs: () => clock.ms,
    requestFrame: (cb) => frames.push(cb),
    createAudioDecoder: opts.createAudioDecoder ?? noWasmFactory,
    ...(opts.audioKernels ? { audioKernels: opts.audioKernels } : {}),
    ...(opts.audioMeter ? { audioMeter: opts.audioMeter } : {}),
    createAssDeps: opts.createAssDeps ?? fakeAssDeps(),
    createShaderBackend: opts.createShaderBackend,
    // no WebGL2 in Node: unless a test passes a fake, interlaced video is drawn woven
    createDeinterlaceBackend: opts.createDeinterlaceBackend ?? (() => null),
    ...(opts.playerSettings ? { playerSettings: opts.playerSettings } : {}),
    ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
    ...(opts.navigation ? { navigation: opts.navigation } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    ...(remote ? { fetch: remote.fetch } : {}),
    ...(opts.remoteLimits ? { remoteLimits: opts.remoteLimits } : {}),
    // a fresh root per test: no locks shared with the tests before
    ...(opts.cacheRoot ? { readAheadCacheRoot: async () => opts.cacheRoot!.asHandle(), readAheadCacheLocks: null } : {}),
    ...(opts.segmentBytes ? { readAheadSegmentBytes: opts.segmentBytes } : {}),
    ...(opts.videoCapture ? { videoCapture: true } : {}),
    // a GPU renderer unless a test says otherwise
    webglSoftwareRenderer: opts.webglSoftwareRenderer ?? (() => null),
    ...(opts.makeVideoFrame ? { makeVideoFrame: opts.makeVideoFrame } : {}),
    ...(opts.videoWasm ? { videoWasm: opts.videoWasm(() => clock.ms) } : {}),
    ...(opts.setTimer ? { setTimer: opts.setTimer } : {}),
    ...(opts.loadFreeType ? { loadFreeType: opts.loadFreeType } : {}),
    createCompositor: () => ({
      resize: () => undefined,
      drawVideo: (f) => {
        if (f && opts.throwOnDraw) throw new Error('draw exploded');
        if (f && 'image' in f) {
          // a deinterlaced picture
          order.push('video:picture');
          stage?.process(f.image, { width: 320, height: 180 }, f.key);
          drawnPictures.push(f);
          return;
        }
        order.push(`video:${f?.timestamp ?? null}`);
        if (f) stage?.process(f, { width: 320, height: 180 });
        if (f) drawn.push(f.timestamp);
      },
      drawSecondaryVideo: (frame, rect, lumaKey) => {
        order.push('pip');
        pipDraws.push({ timestamp: frame.timestamp, x: rect.x, y: rect.y, lumaKey });
      },
      drawIg: (plane) => {
        order.push('ig');
        igDraws.push(plane);
        plane.takeDirty();
      },
      drawPg: (plane) => {
        order.push('pg');
        pgDraws.push(plane);
        plane.takeDirty();
      },
      setStereoMode: (m) => void stereoModes.push(m),
      setShaderStage: (s) => {
        shaderStages.push(s);
        stage = s;
      },
      ...(opts.recordText ? { drawText: (_text: unknown, atUs: number) => void textDraws.push({ atUs, pictureUs: shownUs() }) } : {}),
      drawVisualizer: (mode, frame, timeS, step) => {
        visualizerDraws.push({ mode, frame, timeS, step, playedFrames: ringViewsForDraws ? Number(ringViewsForDraws.counters[1]) : -1 });
      },
      clearVisualizer: () => void visualizerClears.count++,
      releaseVisualizer: () => void visualizerReleases.count++,
    }),
  });
  const heard: Harness['heard'] = { on: false, left: [] };
  const ring = createRing(48_000, 2, opts.ringChannels ?? 2);
  const views: RingViews = ringViews(ring);
  ringViewsForDraws = views;
  if (memory) await player.handle({ type: 'setMemoryProfile', profile: memory });
  await player.handle({ type: 'attachAudio', ring });
  await player.handle({ type: 'attachCanvas', canvas: {} as OffscreenCanvas });
  const entries = discEntries(files);
  if (!opts.noOpen) await player.handle({ type: 'open', disc: remote ? remote.spec : { kind: 'files', entries } });
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  const audibleFrames: number[] = [];
  const nextAudioMs = { value: clock.ms };
  return {
    player,
    events,
    drawn,
    drawnPictures,
    igDraws,
    pgDraws,
    pipDraws,
    frames,
    order,
    shaderStages,
    stereoModes,
    entries,
    ringPlaying: () => Atomics.load(views.control, Control.Playing) === 1,
    audibleFrames,
    heard,
    underruns: () => Atomics.load(views.control, Control.Underruns),
    async play(ms, opts = {}) {
      for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
        clock.ms += STEP_MS;
        if (opts.audio !== false) {
          for (let q = 0; q < 5; q++) {
            const read = Number(views.counters[1]);
            const playing = Atomics.load(views.control, Control.Playing) === 1;
            renderQuantum(views, left, right);
            const i = left.findIndex((v) => v !== 0);
            if (i >= 0 && playing) audibleFrames.push(read + i);
            if (heard.on && playing) heard.left.push(...left);
          }
        }
        if (opts.render !== false) player.tick();
        await new Promise((r) => setTimeout(r, 1));
      }
    },
    async playStepped(ms, { tickMs, audioStepMs }) {
      const quanta = Math.round((audioStepMs * 48) / 128);
      nextAudioMs.value = Math.max(nextAudioMs.value, clock.ms);
      for (let elapsed = 0; elapsed < ms; elapsed += tickMs) {
        clock.ms += tickMs;
        while (nextAudioMs.value <= clock.ms) {
          for (let q = 0; q < quanta; q++) renderQuantum(views, left, right);
          nextAudioMs.value += (quanta * 128) / 48;
        }
        player.tick();
        await new Promise((r) => setTimeout(r, 1));
      }
    },
    textDraws,
    visualizerDraws,
    visualizerClears,
    visualizerReleases,
    clock,
  };
}

const states = (h: Harness): PlaybackState[] => h.events.flatMap((e) => (e.type === 'state' ? [e.state] : []));
const lastState = (h: Harness): PlaybackState | undefined => states(h).at(-1);
const lastTelemetry = (h: Harness): Telemetry | undefined => h.events.flatMap((e) => (e.type === 'telemetry' ? [e.telemetry] : [])).at(-1);

async function untilPlaying(h: Harness): Promise<void> {
  await vi.waitFor(
    async () => {
      await h.play(20);
      expect(lastState(h)).toBe('playing');
    },
    { timeout: 5000 },
  );
}

describe('Player', () => {
  it('opens a disc and lists playlists', async () => {
    const h = await harness(CodingType.LPCM);
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: 'titles', usesBdj: false, playlists: [expect.objectContaining({ id: '00000', durationUs: 8_000_000, chapterCount: 4, playable: true })] }),
    );
  });

  it('reports a render-loop exception once and keeps scheduling frames', async () => {
    const h = await harness(CodingType.LPCM, { throwOnDraw: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await vi.waitFor(
      async () => {
        await h.play(20, { render: false });
        expect(h.events.some((e) => e.type === 'state' && e.state === 'buffering')).toBe(true);
      },
      { timeout: 5000 },
    );
    const scheduled = h.frames.length;
    await vi.waitFor(
      () => {
        h.frames.at(-1)?.();
        expect(h.events.filter((e) => e.type === 'error' && e.code === 'internal')).toHaveLength(1);
      },
      { timeout: 5000 },
    );
    h.frames.at(-1)?.();
    h.frames.at(-1)?.();
    expect(h.frames.length).toBeGreaterThan(scheduled);
    expect(h.events.filter((e) => e.type === 'error' && e.code === 'internal')).toHaveLength(1);
  });

  it('plays AC-3 audio on the audio clock through the decoder factory', async () => {
    const log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 };
    const h = await harness(CodingType.AC3, { createAudioDecoder: fakeAudioFactory(log) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    expect(log.decoded.length).toBeGreaterThan(100);
    expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', audioCodec: 'Dolby Digital (AC-3)', audioDecodeErrors: 0 });
  });

  it('asks the factory for the output channels and the profile\'s lossless choice, and names the decoding', async () => {
    const asked: unknown[] = [];
    const factory: AudioDecoderFactory = async (codingType, options) => {
      asked.push(options && { outputChannels: options.outputChannels, lossless: options.lossless });
      const d = await fakeAudioFactory()(codingType);
      return { ...d, decoding: () => ({ part: 'full', channels: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'] }) };
    };
    const h = await harness(CodingType.AC3, { createAudioDecoder: factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(asked).toEqual([{ outputChannels: 2, lossless: true }]);
    expect(lastTelemetry(h)).toMatchObject({ audioCodec: 'Dolby Digital (AC-3)', audioDecoding: 'Dolby Digital (AC-3), lossless, 7.1', audioOutputChannels: 2 });
    expect(h.events.filter((e) => e.type === 'audioDecoding')).toEqual([{ type: 'audioDecoding', description: 'Dolby Digital (AC-3), lossless, 7.1', part: 'full' }]);
  });

  it.each([['halved', 96_000], ['resampled', 44_100]])('does a 5.1 stream\'s mix to stereo and its %s rate with the host\'s kernels, and tells its meter', async (_how, sampleRate) => {
    const kernels = { mix: vi.fn(scriptKernels.mix), filter: vi.fn(scriptKernels.filter), interleave: vi.fn(scriptKernels.interleave), deinterleave: vi.fn(scriptKernels.deinterleave), add: vi.fn(scriptKernels.add) };
    const metered = { mix: 0, write: 0 };
    const handed: unknown[] = [];
    const frames = Math.floor(sampleRate / 200);
    const createAudioDecoder: AudioDecoderFactory = async (_codingType, options) => {
      handed.push(options?.kernels);
      return {
        decode: (u) => ({ chunks: [{ ptsUs: u.ptsUs, sampleRate, frames, channels: ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'], samples: new Float32Array(frames * 6) }], failedFrames: 0 }),
        reset: () => undefined,
        close: () => undefined,
      };
    };
    const h = await harness(CodingType.AC3, { createAudioDecoder, audioKernels: kernels, audioMeter: (part, run) => (metered[part]++, run()) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(handed).toEqual([kernels]);
    expect(handed[0]).toBe(kernels);
    // six channels in, the ring's two out; the filter then runs on two
    expect(kernels.mix.mock.calls[0]).toMatchObject({ 1: frames, 2: 6, 5: 2 });
    expect(kernels.filter.mock.calls[0]![1]).toBe(2);
    // the mix's part has the mixes and the filter's runs
    expect(metered.mix).toBe(kernels.mix.mock.calls.length + kernels.filter.mock.calls.length);
    expect(metered.write).toBeGreaterThan(0);
  });

  it('plays the cores on the constrained profile', async () => {
    const asked: unknown[] = [];
    const factory: AudioDecoderFactory = async (codingType, options) => {
      asked.push(options?.lossless);
      return fakeAudioFactory()(codingType);
    };
    const h = await harness(CodingType.AC3, { createAudioDecoder: factory }, 'constrained');
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(asked).toEqual([false]);
  });

  it('falls back to the wall clock when the audio decoder cannot load', async () => {
    const h = await harness(CodingType.AC3); // noWasmFactory
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'unsupported', kind: 'audio', codec: 'Dolby Digital (AC-3)' }));
    await untilPlaying(h);
    h.drawn.length = 0;
    await h.play(1000);
    expect(h.drawn.length).toBeGreaterThan(15);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });

  it('resets the audio decoders on seek', async () => {
    const log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 };
    const h = await harness(CodingType.AC3, { createAudioDecoder: fakeAudioFactory(log) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const before = log.resets;
    await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
    expect(log.resets).toBeGreaterThan(before);
  });

  it('disables audio after more than 50 failed frames in a row and retries on the next seek', async () => {
    const log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 };
    const h = await harness(CodingType.AC3, { createAudioDecoder: fakeAudioFactory(log) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    log.failNext = 60;
    // the tiny synthetic clips are fully read ahead by now, so a seek is what makes the pipeline decode again
    await h.player.handle({ type: 'seek', timeUs: 500_000 });
    await h.play(1000);
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'notice', code: 'audio-disabled' }));
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
    expect(lastTelemetry(h)?.audioDecodeErrors).toBeGreaterThan(50);
    await h.player.handle({ type: 'seek', timeUs: 1_000_000 });
    await untilPlaying(h);
    await h.play(1000);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
  });

  it('reports a folder without BDMV', async () => {
    const events: EngineEvent[] = [];
    const player = new Player({ emit: (e) => events.push(e), videoCodecApi: fakeApi, nowMs: () => 0, requestFrame: () => undefined, createCompositor: () => ({ resize: () => undefined, drawVideo: () => undefined }), createAudioDecoder: noWasmFactory });
    await player.handle({ type: 'open', disc: { kind: 'files', entries: [['Stuff/readme.txt', new Blob(['hi'])]] } });
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'not-bdmv' }));
    expect(events.at(-1)).toEqual({ type: 'state', state: 'error' });
  });

  it('plays a DVD title picked from its titles: AC-3 sound on the audio clock, chapters, and a seek', async () => {
    const realAudio = createAudioDecoderFactory(loadNodeAudioWasm);
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: realAudio });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-dvd')) } });
    const titles = h.events.find((e) => e.type === 'titles');
    expect(titles?.type === 'titles' && titles.playlists.map((p) => p.id)).toEqual(['T01', 'T02']);
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T01' });
    await untilPlaying(h);
    await h.play(1500);
    expect(h.events.some((e) => e.type === 'unsupported' && e.codec === 'DVD-Video')).toBe(false);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    const chapters = h.events.find((e) => e.type === 'chapters' && e.playlistId === 'T01');
    expect(chapters?.type === 'chapters' && chapters.chapters.length).toBe(3);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    expect(h.audibleFrames.length).toBeGreaterThan(0);
    await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    await untilPlaying(h);
    await h.play(500);
    const time = h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1)!;
    expect(time).toBeGreaterThan(5_000_000);
    expect(time).toBeLessThan(6_500_000);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it('opens a DVD to its menu: buttons highlighted, a click plays title 1 under the program, Top Menu calls the menu back', async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-dvd')) } });
    expect(h.events.find((e) => e.type === 'indexTitles')).toEqual({ type: 'indexTitles', titles: [], hasTopMenu: true });
    await untilPlaying(h);
    await h.play(600);
    const playlists = (): string[] => h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : []));
    expect(playlists()).toEqual(['Men-1']);
    expect(h.events.filter((e) => e.type === 'menuActive').at(-1)).toMatchObject({ active: true });
    expect(lastTelemetry(h)?.dvdSubpicture).toMatchObject({ substream: 0x20, shown: true });
    // button 1 lies at x 160-559, y 140-209 of the 720x480 16:9 picture: (1000, 400) of the 1920x1080 menu space
    await h.player.handle({ type: 'pointer', kind: 'click', x: 1000, y: 400 });
    await untilPlaying(h);
    await h.play(300);
    expect(playlists().at(-1)).toBe('T01');
    expect(h.events.filter((e) => e.type === 'menuActive').at(-1)).toMatchObject({ active: false });
    await h.player.handle({ type: 'readPlace' });
    expect(h.events.filter((e) => e.type === 'placeState').at(-1)).toMatchObject({ mode: 'dvd', title: 1 });
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await untilPlaying(h);
    await h.play(300);
    expect(playlists().at(-1)).toBe('Men-1');
    expect(h.events.filter((e) => e.type === 'menuActive').at(-1)).toMatchObject({ active: true });
    expect(h.events.some((e) => e.type === 'error' || (e.type === 'notice' && e.code === 'dvd-menu'))).toBe(false);
  }, 30_000);

  it("plays the DVD program's audio choice: a SetSTN mid-title switches it, and the title keeps it after the menu", async () => {
    const real = createAudioDecoderFactory(loadNodeAudioWasm);
    const asked: number[] = [];
    const factory: AudioDecoderFactory = (codingType, options) => {
      asked.push(codingType);
      return real(codingType, options);
    };
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: factory });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-dvd')) } });
    await untilPlaying(h);
    await h.play(600);
    await h.player.handle({ type: 'pointer', kind: 'click', x: 1000, y: 400 });
    await untilPlaying(h);
    await h.play(300);
    const selected = (): number | null | undefined => h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1);
    expect(selected()).toBe(1);
    // a cell command's SetSTN writes PSR1 on the navigator's registers, as the navigator does after any command
    const regs = (h.player as unknown as { pgRegs: RegisterFile }).pgRegs;
    asked.length = 0;
    regs.psrWrite(1, 2);
    await h.play(600);
    expect(selected()).toBe(2);
    expect(asked).toContain(CODING_DVD_LPCM);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    // the menu and back: the title opens with the stream the program chose, and PSR1 keeps it
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await untilPlaying(h);
    await h.play(300);
    await h.player.handle({ type: 'pointer', kind: 'click', x: 1000, y: 400 });
    await untilPlaying(h);
    await h.play(300);
    expect(h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : [])).at(-1)).toBe('T01');
    expect(selected()).toBe(2);
    expect(regs.psrRead(1) & 0xfff).toBe(2);
  }, 30_000);

  it("never shows a DVD menu's subpicture over the title the menu opens", async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-dvd')) } });
    await untilPlaying(h);
    await h.play(600);
    expect(lastTelemetry(h)?.dvdSubpicture).toMatchObject({ substream: 0x20, shown: true });
    await h.player.handle({ type: 'pointer', kind: 'click', x: 1000, y: 400 });
    const p = h.player as unknown as { pgRegs: RegisterFile; dvdSpu: { showing: boolean }; clock: { nowUs(): number }; session: { playlistId: string } | null };
    // the viewer turns title 1's subpictures on: its first unit shows from 1 s to 3 s, and nothing before it
    const before: boolean[] = [];
    let during = false;
    for (let i = 0; i < 50 && !during; i++) {
      await h.play(50);
      if (p.session?.playlistId !== 'T01') continue;
      if ((p.pgRegs.psrRead(2) >>> 31) === 0) p.pgRegs.psrWrite(2, 0x80000001);
      const at = p.clock.nowUs();
      if (at < 900_000) before.push(p.dvdSpu.showing);
      else if (at > 1_100_000 && at < 2_900_000) during = p.dvdSpu.showing;
    }
    expect(before.length).toBeGreaterThan(3);
    expect(before.filter(Boolean)).toEqual([]);
    expect(during).toBe(true);
  }, 30_000);

  it("opens an HD DVD to its title list, with the playlist's names and one notice that its menus are not run", async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-hddvd')) } });
    const titles = h.events.find((e) => e.type === 'titles');
    expect(titles?.type === 'titles' && titles.playlists.map((p) => [p.id, p.name, p.playable])).toEqual([
      ['T01', 'Starfall Wanderer', true],
      ['T02', 'Lantern Road', true],
    ]);
    expect(h.events.filter((e) => e.type === 'notice' && e.code === 'hddvd-menu')).toHaveLength(1);
    expect(h.events.some((e) => e.type === 'indexTitles' || e.type === 'error')).toBe(false);
    // nothing plays until a title is picked
    await h.play(300);
    expect(h.events.filter((e) => e.type === 'state').at(-1)).toEqual({ type: 'state', state: 'idle' });
    expect(h.events.some((e) => e.type === 'chapters')).toBe(false);
  });

  it('plays an HD DVD title: sound on the audio clock, named chapters and tracks, a seek past the join of its clips', async () => {
    const realAudio = createAudioDecoderFactory(loadNodeAudioWasm);
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: realAudio });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-hddvd')) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T01' });
    await untilPlaying(h);
    await h.play(1500);
    expect(h.events.some((e) => e.type === 'error' || e.type === 'unsupported')).toBe(false);
    const chapters = h.events.find((e) => e.type === 'chapters' && e.playlistId === 'T01');
    expect(chapters?.type === 'chapters' && [chapters.durationUs, chapters.chapters]).toEqual([
      8_008_000,
      [
        { index: 0, startUs: 0, name: 'Departure' },
        { index: 1, startUs: 2_502_511, name: 'The Long Dark' },
        { index: 2, startUs: 6_006_000, name: 'Landfall' },
      ],
    ]);
    const tracks = h.events.filter((e) => e.type === 'tracks').at(-1);
    expect(tracks?.type === 'tracks' && [tracks.selectedAudio, tracks.audio.map((a) => [a.index, a.language, a.playable, a.name])]).toEqual([
      1,
      [
        [1, 'eng', true, 'Stereo'],
        [2, 'jpn', true, 'Surround'],
      ],
    ]);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    expect(h.audibleFrames.length).toBeGreaterThan(0);
    await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    await untilPlaying(h);
    await h.play(500);
    const time = h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1)!;
    expect(time).toBeGreaterThan(5_000_000);
    expect(time).toBeLessThan(6_500_000);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it('lists an HD DVD stream of a coding it cannot play under the codec the playlist names, not to be picked, and plays on', async () => {
    const realAudio = createAudioDecoderFactory(loadNodeAudioWasm);
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: realAudio });
    const files = fixtureDiscFiles('disc-hddvd');
    const path = [...files.keys()].find((p) => /VPLST000\.XPL$/i.test(p))!;
    files.set(
      path,
      new TextEncoder().encode(
        new TextDecoder()
          .decode(files.get(path))
        .replace('<AudioAttributeItem index="1" codec="DD+"/>', '<AudioAttributeItem index="1" codec="DD+"/><AudioAttributeItem index="2" codec="DTS-HD"/><SubpictureAttributeItem index="2" codec="Lumen"/>')
        .replaceAll('<Audio track="2" streamNumber="2" mediaAttr="1" description="Surround"/>', '<Audio track="2" streamNumber="2" mediaAttr="2" description="Surround"/><Subtitle track="2" streamNumber="2" mediaAttr="2" description="Signs"/>'),
      ),
    );
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(files) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T01' });
    await untilPlaying(h);
    await h.play(800);
    const tracks = h.events.filter((e) => e.type === 'tracks').at(-1);
    expect(tracks?.type === 'tracks' && tracks.audio.map((a) => [a.index, a.codec, a.playable, a.name])).toEqual([
      [1, 'Dolby Digital Plus (E-AC-3)', true, 'Stereo'],
      [2, 'DTS-HD', false, 'Surround'],
    ]);
    const subtitles = h.events.filter((e) => e.type === 'subtitles').at(-1) as Extract<EngineEvent, { type: 'subtitles' }>;
    expect(subtitles.pg).toEqual([
      { index: 1, language: 'eng', name: 'Captions' },
      { index: 2, language: '', name: 'Signs', playable: false, codec: 'Lumen' },
    ]);
    // picking the one it cannot show changes nothing, and what is on is told again
    const told = subtitleEvents(h).length;
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    expect(subtitleEvents(h).slice(told).map((e) => e.selected)).toEqual([subtitles.selected]);
    expect(subtitles.selected).not.toEqual({ pg: 2 });
    await h.play(500);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(h.audibleFrames.length).toBeGreaterThan(0);
  }, 30_000);

  it("shows an HD DVD title's subtitles between their times when picked, under their name, and switches its audio", async () => {
    const realAudio = createAudioDecoderFactory(loadNodeAudioWasm);
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: realAudio });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-hddvd')) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T01' });
    await untilPlaying(h);
    const subtitles = (): Extract<EngineEvent, { type: 'subtitles' }> => h.events.filter((e) => e.type === 'subtitles').at(-1) as Extract<EngineEvent, { type: 'subtitles' }>;
    expect(subtitles().pg).toEqual([{ index: 1, language: 'eng', name: 'Captions' }]);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    expect(subtitles().selected).toEqual({ pg: 1 });
    const p = h.player as unknown as { clock: { nowUs(): number }; hddvdSpu: { showing: boolean } };
    const before: boolean[] = [];
    const during: boolean[] = [];
    const after: boolean[] = [];
    for (let i = 0; i < 90 && after.length < 3; i++) {
      await h.play(50);
      const at = p.clock.nowUs();
      if (at < 900_000) before.push(p.hddvdSpu.showing);
      else if (at > 1_150_000 && at < 2_900_000) during.push(p.hddvdSpu.showing);
      else if (at > 3_150_000 && at < 4_800_000) after.push(p.hddvdSpu.showing);
    }
    expect(before.filter(Boolean)).toEqual([]);
    expect(during.length).toBeGreaterThan(3);
    expect(during.every(Boolean)).toBe(true);
    expect(after).toEqual([false, false, false]);
    expect(lastTelemetry(h)?.dvdSubpicture).toMatchObject({ substream: 0x20, decoded: 2 });
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await untilPlaying(h);
    await h.play(300);
    expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(2);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it("saves an HD DVD title's place as a playlist and a time, and opens the disc there again", async () => {
    const h = await harness(undefined, { noOpen: true });
    const entries = discEntries(fixtureDiscFiles('disc-hddvd'));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T01' });
    await untilPlaying(h);
    await h.play(400);
    await h.player.handle({ type: 'readPlace' });
    expect(h.events.filter((e) => e.type === 'placeState').at(-1)).toMatchObject({ mode: 'none', title: null });
    await h.player.handle({ type: 'close' });
    h.events.length = 0;
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries }, start: { playlistId: 'T01', timeUs: 5e6, hdmv: null, playback: { psr1: 2, psr2: 0, psr3: 1 } } });
    await untilPlaying(h);
    await h.play(300);
    expect(h.events.some((e) => e.type === 'startFailed' || e.type === 'error')).toBe(false);
    expect(h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : []))).toEqual(['T01']);
    expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(2);
    const time = h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1)!;
    expect(time).toBeGreaterThan(5_000_000);
    expect(time).toBeLessThan(6_000_000);
  }, 30_000);

  it('keeps a playlist opening when a subtitle register change lands while its audio decoder loads', async () => {
    // the DVD menu's button opens title 1 outside the command queue, and its subtitle register changes at once: the
    // restart PG asks for meanwhile must not open the title paused
    const real = createAudioDecoderFactory(loadNodeAudioWasm);
    let release: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    const factory: AudioDecoderFactory = async (codingType, options) => {
      if (gate) await gate;
      return real(codingType, options);
    };
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: factory });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-dvd')) } });
    await untilPlaying(h);
    await h.play(600);
    gate = new Promise((resolve) => (release = resolve));
    await h.player.handle({ type: 'pointer', kind: 'click', x: 1000, y: 400 });
    await h.play(200); // ticks while the decoder loads: PG applies the register change and asks for a restart
    expect(lastState(h)).toBe('buffering');
    release();
    await untilPlaying(h);
    await h.play(300);
    expect(lastState(h)).toBe('playing');
    expect(h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : [])).at(-1)).toBe('T01');
  }, 30_000);

  it('plays a DVD title whose only audio is LPCM, with sound on the audio clock', async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-dvd')) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T02' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.events.filter((e) => e.type === 'error' || (e.type === 'unsupported' && e.kind === 'audio'))).toEqual([]);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place).toMatchObject({ type: 'placeState', mode: 'dvd', title: null, gprs: null });
  });

  it('re-enables audio on the next seek once a stalled output is running again', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1200, { audio: false }); // output stalls → wall-clock fallback
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
    await h.play(100); // the output is running again (heartbeat advances)
    await h.player.handle({ type: 'seek', timeUs: 2_000_000 });
    await untilPlaying(h);
    await h.play(1000);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
  });

  it('keeps unsupported audio off after a seek', async () => {
    const h = await harness(CodingType.EAC3_SECONDARY);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'seek', timeUs: 2_000_000 });
    await untilPlaying(h);
    await h.play(1000);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });

  it('tells the UI the old playlist is gone when picking another one fails', async () => {
    const h = await harness(CodingType.LPCM, {
      playlists: [
        { id: '00000', clipIds: ['00001'] },
        { id: '00001', clipIds: ['00002'] },
      ],
      dropFiles: ['BDMV/STREAM/00002.m2ts'],
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const n = h.events.length;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
    const after = h.events.slice(n);
    expect(after).toContainEqual({ type: 'playlistCleared' });
    expect(after).toContainEqual(expect.objectContaining({ type: 'error', code: 'missing-file' }));
    expect(after.findIndex((e) => e.type === 'playlistCleared')).toBeLessThan(after.findIndex((e) => e.type === 'error'));
    expect(lastState(h)).toBe('error');
  });

  it('closes the disc: stops playback, clears the playlist and reports idle', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'close' });
    expect(h.events.at(-1)).toEqual({ type: 'state', state: 'idle' });
    expect(h.events).toContainEqual({ type: 'playlistCleared' });
    const n = h.events.length;
    await h.play(600);
    expect(h.events.slice(n)).toEqual([]);
  });

  it('keeps audio fed when the multiplex puts video 600 ms ahead of audio (regression: real-disc boundary underrun)', async () => {
    // ~200 KB/frame ≈ 38 Mbps, so each ~2 MB read covers ~0.4 s, as on a real disc.
    const h = await harness(CodingType.LPCM, { audioMuxLag90k: 54_000, frameBytes: 200_000 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const before = lastTelemetry(h)?.audioUnderruns ?? 0;
    await h.play(6000); // crosses into the lagged second clip at 4 s
    const t = lastTelemetry(h);
    expect(t?.clockUs ?? 0).toBeGreaterThan(5_000_000);
    expect((t?.audioUnderruns ?? 0) - before).toBe(0);
  });

  it('plays on the audio clock, in order, across the play-item boundary', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    expect(h.events).toContainEqual({
      type: 'chapters',
      playlistId: '00000',
      durationUs: 8_000_000,
      chapters: [0, 2_000_000, 4_000_000, 6_000_000].map((startUs, index) => ({ index, startUs })),
      episodeStarts: expect.any(Array),
    });
    await untilPlaying(h);
    h.drawn.length = 0;
    await h.play(5000);
    expect(h.drawn.length).toBeGreaterThan(100);
    expect(h.drawn.every((t, i) => i === 0 || t > h.drawn[i - 1])).toBe(true);
    expect(Math.max(...h.drawn)).toBeGreaterThan(4_500_000);
    const telemetry = lastTelemetry(h);
    expect(telemetry?.clockMode).toBe('audio');
    expect(Math.abs(telemetry?.avOffsetMeanUs ?? Infinity)).toBeLessThanOrEqual(20_000);
    expect(telemetry?.bdj).toBeNull(); // no BD-J title ran on this disc
  });

  it('applies only the last of several rapid seeks and never draws earlier frames', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await Promise.all([
      h.player.handle({ type: 'seek', timeUs: 1_000_000 }),
      h.player.handle({ type: 'seek', timeUs: 6_000_000 }),
      h.player.handle({ type: 'seek', timeUs: 3_000_000 }),
    ]);
    h.drawn.length = 0;
    await untilPlaying(h);
    await h.play(300);
    expect(Math.min(...h.drawn)).toBeGreaterThanOrEqual(2_999_000);
    expect(Math.min(...h.drawn)).toBeLessThan(3_100_000);
  });

  it('plays video on the wall clock when the only audio is unsupported', async () => {
    const h = await harness(CodingType.EAC3_SECONDARY);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'unsupported', kind: 'audio', codec: 'Dolby Digital Plus (secondary)' }));
    await untilPlaying(h);
    h.drawn.length = 0;
    await h.play(1000);
    expect(h.drawn.length).toBeGreaterThan(15);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });

  it('keeps reading while rendering is throttled and catches up afterwards', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(2500, { render: false });
    h.player.tick();
    const time = h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1) ?? 0;
    expect(time).toBeGreaterThan(2_400_000);
    expect(h.drawn.at(-1) ?? 0).toBeGreaterThan(time - 100_000);
    expect(lastState(h)).toBe('playing');
  });

  it('falls back to the wall clock when the audio output stops running', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1200, { audio: false });
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'notice', code: 'audio-disabled' }));
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });

  it('goes back to the audio clock by itself once a stalled output runs again, without a seek', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1200, { audio: false }); // e.g. a slow output start while another client opens a stream
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
    await vi.waitFor(
      async () => {
        await h.play(100);
        expect(lastTelemetry(h)?.clockMode).toBe('audio');
      },
      { timeout: 5000 },
    );
    expect(lastState(h)).toBe('playing');
  });

  it('seeking while paused shows the target frame and stays paused', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'pause' });
    expect(lastState(h)).toBe('paused');
    h.drawn.length = 0;
    await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(h.drawn.length).toBeGreaterThan(0);
    });
    expect(h.drawn[0]).toBeGreaterThanOrEqual(4_999_000);
    expect(h.drawn[0]).toBeLessThan(5_100_000);
    await h.play(500);
    expect(lastState(h)).toBe('paused');
    expect(h.drawn).toHaveLength(1); // a paused preview: one frame, no playback
    expect(h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1)).toBe(5_000_000);
  });

  it('jumps to the next chapter', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'nextChapter' });
    expect(h.events).toContainEqual({ type: 'time', timeUs: 2_000_000 });
  });

  it('skips a chapter that starts within the guard instead of landing just ahead', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'seek', timeUs: 1_800_000 });
    await untilPlaying(h);
    const mark = h.events.length;
    await h.player.handle({ type: 'nextChapter' });
    expect(h.events.slice(mark)).toContainEqual({ type: 'time', timeUs: 4_000_000 }); // 2.0 s is under 0.5 s away
  });

  it('leaves the clock running when there is no next chapter', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'seek', timeUs: 6_200_000 });
    await untilPlaying(h);
    await h.play(300);
    const times = (from: number): number[] => h.events.slice(from).flatMap((e) => (e.type === 'time' ? [e.timeUs] : []));
    const before = times(0).at(-1) ?? 0;
    expect(before).toBeGreaterThan(6_300_000);
    const mark = h.events.length;
    await h.player.handle({ type: 'nextChapter' });
    await h.play(600);
    const after = h.events.slice(mark);
    expect(after.filter((e) => e.type === 'state')).toEqual([]);
    const clock = times(mark);
    expect(clock.length).toBeGreaterThan(0);
    // The clock kept advancing from where it was: no seek to a target, no pause.
    expect(clock.every((t, i) => t > (i === 0 ? before : clock[i - 1]))).toBe(true);
    expect((clock.at(-1) ?? 0) - before).toBeGreaterThan(400_000);
  });

  it('reaches the ended state at the end of the playlist', async () => {
    const h = await harness(CodingType.EAC3_SECONDARY);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(8500);
    expect(lastState(h)).toBe('ended');
  });

  it('asks a decoder that holds a packet back for it at the end of input', async () => {
    let ends = 0;
    const factory: AudioDecoderFactory = async (codingType) => {
      const d = await fakeAudioFactory()(codingType);
      return {
        ...d,
        end: () => {
          ends++;
          return { chunks: [], failedFrames: 0 };
        },
      };
    };
    const h = await harness(CodingType.AC3, { createAudioDecoder: factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(ends).toBe(0);
    await h.play(9000);
    expect(lastState(h)).toBe('ended');
    expect(ends).toBe(1);
  });

  it('counts no underruns when the audio runs out at the end of the playlist', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(9000);
    expect(lastState(h)).toBe('ended');
    expect(lastTelemetry(h)?.audioUnderruns).toBe(0);
  });

  describe('video the browser cannot decode', () => {
    const noPicture = (h: Harness) => h.events.filter((e) => e.type === 'unsupported' && e.kind === 'video');
    const times = (h: Harness) => h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : []));

    it.each([
      ['MPEG-2 video', CodingType.MPEG2_VIDEO],
      ['VC-1', CodingType.VC1],
    ])('plays %s without a picture, on the audio clock, with one notice', async (codec, videoCodingType) => {
      const h = await harness(CodingType.LPCM, { videoCodingType });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      const at = times(h).at(-1)!;
      await h.play(1000);
      expect(times(h).at(-1)! - at).toBeGreaterThan(500_000);
      expect(decoders).toHaveLength(0); // no VideoDecoder for that stream
      expect(h.drawn).toEqual([]);
      expect(noPicture(h)).toEqual([{ type: 'unsupported', kind: 'video', codec, message: NO_PICTURE_MESSAGE, noPicture: true }]);
      expect(lastTelemetry(h)?.clockMode).toBe('audio');
      expect(h.events.some((e) => e.type === 'error')).toBe(false);
    });

    it('runs on the wall clock when there is no audio either, and ends at its duration, its video read to the end (R11)', async () => {
      // ~1.2 MB a second of video nobody decodes and nothing else: reading is paced on the clock, and the video read to
      // its OUT time counts as delivered, so the playlist plays its 8 s (an IG-only menu loop does not end early)
      const h = await harness(undefined, { videoCodingType: CodingType.MPEG2_VIDEO, frameBytes: 50_000 });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.play(1000);
      expect(lastTelemetry(h)?.clockMode).toBe('wall');
      expect(times(h).at(-1)).toBeGreaterThan(500_000);
      expect(lastState(h)).toBe('playing');
      await vi.waitFor(async () => {
        await h.play(500);
        expect(lastState(h)).toBe('ended');
      }, { timeout: 10_000 });
      // the clock stops on the tick that ends the playlist (time events come only every 250 ms)
      const endedAt = (h.player as unknown as { clock: { nowUs(): number } }).clock.nowUs();
      expect(Math.abs(endedAt - 8_000_000)).toBeLessThanOrEqual(100_000);
    });

    it('ends a truncated clip at its end of data plus the play-out of what was delivered, not at its duration (R11)', async () => {
      // 00000 is 00001 (4 s) then 00002 (4 s), cut to its first half: the audio delivered ends near 6 s
      const h = await harness(CodingType.LPCM, {
        videoCodingType: CodingType.MPEG2_VIDEO,
        mutateFiles: (files) => {
          const clip = files.get('BDMV/STREAM/00002.m2ts')!;
          files.set('BDMV/STREAM/00002.m2ts', clip.slice(0, Math.floor(clip.length / 2 / 6144) * 6144));
        },
      });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(500);
        expect(lastState(h)).toBe('ended');
      }, { timeout: 15_000 });
      expect(times(h).at(-1)).toBeGreaterThan(5_000_000);
      expect(times(h).at(-1)).toBeLessThan(7_000_000);
      expect(lastTelemetry(h)?.audioUnderruns ?? 0).toBe(0);
    });

    it('keeps the audio fed without a picture at low bitrates, on the audio clock (R10)', async () => {
      // LPCM and ~0.5 MB/s in all, the video dropped: reading paced on what was delivered never lets the audio run dry
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, frameBytes: 12_800, clipSeconds: 16 });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      const from = h.events.length;
      await h.play(12_000);
      expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', audioUnderruns: 0 });
      expect(h.events.slice(from).filter((e) => e.type === 'state' && e.state === 'buffering')).toEqual([]);
    }, 30_000);

    it('clears a picked playlist whose decoder cannot be configured, so the picker shows why (UnsupportedCodecError stays)', async () => {
      const h = await harness(CodingType.LPCM, { videoCodecApi: { ...fakeApi, isConfigSupported: async (config) => ({ supported: false, config }) } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await vi.waitFor(async () => {
        await h.play(50);
        expect(lastState(h)).toBe('error');
      }, { timeout: 5000 });
      const cleared = h.events.findIndex((e) => e.type === 'playlistCleared');
      const unsupported = h.events.findIndex((e) => e.type === 'unsupported' && e.kind === 'video');
      expect(cleared).toBeGreaterThanOrEqual(0);
      expect(cleared).toBeLessThan(unsupported);
      expect(h.events[unsupported]).toMatchObject({ codec: 'H.264/AVC' });
      expect(h.events[unsupported]).not.toHaveProperty('noPicture');
    });

    it('does not use up the disc\'s notice on a playlist that fails to open', async () => {
      const h = await harness(CodingType.LPCM, {
        playlists: [
          { id: '00000', clipIds: ['00001'], videoCodingType: CodingType.MPEG2_VIDEO },
          { id: '00001', clipIds: ['00002'], videoCodingType: CodingType.MPEG2_VIDEO },
        ],
        dropFiles: ['BDMV/STREAM/00001.m2ts'],
      });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      expect(lastState(h)).toBe('error');
      expect(noPicture(h)).toEqual([]);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
      await untilPlaying(h);
      expect(noPicture(h)).toHaveLength(1);
    });

    it('seeks and skips chapters from the clip info', async () => {
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.VC1 });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
      await untilPlaying(h);
      await h.play(300);
      expect(times(h).at(-1)).toBeGreaterThanOrEqual(5_000_000);
      await h.player.handle({ type: 'prevChapter' });
      await untilPlaying(h);
      expect(times(h).at(-1)).toBeLessThan(5_000_000);
      expect(lastTelemetry(h)?.clockMode).toBe('audio');
    });

    it('notifies once per disc: not again for its next playlist, again for another disc (Review Focus 4)', async () => {
      const h = await harness(CodingType.LPCM, {
        playlists: [
          { id: '00000', clipIds: ['00001'], videoCodingType: CodingType.MPEG2_VIDEO },
          { id: '00001', clipIds: ['00002'], videoCodingType: CodingType.VC1 },
        ],
      });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
      await untilPlaying(h);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      expect(noPicture(h)).toHaveLength(1);
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
      await untilPlaying(h);
      expect(noPicture(h)).toHaveLength(2);
      expect(noPicture(h)[1]).toMatchObject({ codec: 'VC-1', message: NO_PICTURE_MESSAGE, noPicture: true });
    });

    it('decodes the picture again for a playlist the browser can decode', async () => {
      const h = await harness(CodingType.LPCM, {
        playlists: [
          { id: '00000', clipIds: ['00001'], videoCodingType: CodingType.MPEG2_VIDEO },
          { id: '00001', clipIds: ['00002'] },
        ],
      });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
      await untilPlaying(h);
      await h.play(500);
      expect(decoders).toHaveLength(1);
      expect(h.drawn.length).toBeGreaterThan(0);
    });

    it('clears the notice when a playlist with a picture starts, and does not show it again for that disc (R9)', async () => {
      const h = await harness(CodingType.LPCM, {
        playlists: [
          { id: '00000', clipIds: ['00001'], videoCodingType: CodingType.MPEG2_VIDEO },
          { id: '00001', clipIds: ['00002'] },
        ],
      });
      const cleared = () => h.events.filter((e) => e.type === 'noticeCleared' && e.code === 'no-picture');
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      expect(cleared()).toHaveLength(0);
      const n = h.events.length;
      await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
      expect(cleared()).toHaveLength(1);
      // sent with the playlist's own notices, before its chapters
      expect(h.events.slice(n).findIndex((e) => e.type === 'noticeCleared')).toBeLessThan(h.events.slice(n).findIndex((e) => e.type === 'chapters'));
      await untilPlaying(h);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
      await untilPlaying(h);
      expect(noPicture(h)).toHaveLength(1);
      expect(cleared()).toHaveLength(1);
      // another disc starts afresh
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      expect(noPicture(h)).toHaveLength(2);
    });

    it('draws PG subtitles over black', async () => {
      const subs = subtitleSegments({ x: 10 }).map((payload) => ({ pts: CLIP_START_PTS + 0.5 * 90_000, payload }));
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, pgStreams: [{ pid: 0x1200, lang: 'eng', units: subs }] });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
      await vi.waitFor(async () => {
        await h.play(100);
        expect(h.pgDraws.some((p) => p.hash() !== EMPTY)).toBe(true);
      }, { timeout: 5000 });
      expect(h.order.every((o) => !o.startsWith('video:') || o === 'video:null')).toBe(true);
    });
  });

  it('serializes commands so a double playPlaylist leaves one live session', async () => {
    const h = await harness(CodingType.LPCM);
    await Promise.all([h.player.handle({ type: 'playPlaylist', playlistId: '00000' }), h.player.handle({ type: 'playPlaylist', playlistId: '00000' })]);
    await untilPlaying(h);
    h.drawn.length = 0;
    await h.play(1000);
    expect(h.drawn.length).toBeGreaterThan(15);
    expect(h.drawn.every((t, i) => i === 0 || t > h.drawn[i - 1])).toBe(true);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(decoders.filter((d) => d.state !== 'closed')).toHaveLength(1);
    expect(decoders.filter((d) => d.state === 'closed').length).toBe(decoders.length - 1);
  });

  it('drops a corrupt LPCM unit without disabling audio', async () => {
    const h = await harness(CodingType.LPCM, { corruptAudioPesIndex: 100 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(2000);
    expect(h.events.some((e) => e.type === 'notice' && e.code === 'audio-disabled')).toBe(false);
    expect(h.events.some((e) => e.type === 'unsupported')).toBe(false);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    expect(lastTelemetry(h)?.corruptPackets).toBeGreaterThanOrEqual(1);
  });

  const twoTracks = (second: number) => [lpcmStream(0x1100, 4, { lang: 'jpn' }), dummyAudioStream(0x1101, second, 4, { lang: 'eng' })];
  const tracksEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'tracks' ? [e] : []));

  it('lists the audio tracks after the chapters and selects the first playable one', async () => {
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.AC3), createAudioDecoder: fakeAudioFactory() });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    const types = h.events.map((e) => e.type);
    expect(types.indexOf('tracks')).toBeGreaterThan(types.indexOf('chapters'));
    expect(tracksEvents(h).at(-1)).toEqual({
      type: 'tracks',
      selectedAudio: 1,
      audio: [
        { index: 1, codec: 'LPCM', language: 'jpn', channels: 'stereo', playable: true },
        { index: 2, codec: 'Dolby Digital (AC-3)', language: 'eng', channels: 'stereo', playable: true },
      ],
    });
  });

  it('switches the audio track at the current time and keeps playing', async () => {
    const log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 };
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.AC3), createAudioDecoder: fakeAudioFactory(log) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1500);
    const at = lastTelemetry(h)?.clockUs ?? 0;
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(tracksEvents(h).at(-1)?.selectedAudio).toBe(2);
    await untilPlaying(h);
    await h.play(800);
    expect(Math.min(...log.decoded)).toBeGreaterThan(at - 1_100_000); // read from the keyframe before the switch point
    expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', audioCodec: 'Dolby Digital (AC-3)' });
  });

  it('a pause reports the exact time before the paused state', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1100);
    await h.player.handle({ type: 'pause' });
    const pausedAt = h.events.findLastIndex((e) => e.type === 'state' && e.state === 'paused');
    const time = h.events.slice(0, pausedAt).findLast((e) => e.type === 'time');
    await h.play(1000); // telemetry while paused reads the stopped clock
    expect(time?.type === 'time' && time.timeUs).toBe(Math.round(lastTelemetry(h)?.clockUs ?? -1));
  });

  it('switching while paused stays paused at the same time', async () => {
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.AC3), createAudioDecoder: fakeAudioFactory() });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    await h.player.handle({ type: 'pause' });
    const pausedAt = lastTelemetry(h)?.clockUs ?? 0;
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await h.play(300);
    expect(lastState(h)).toBe('paused');
    const lastTime = h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1) ?? -1;
    expect(Math.abs(lastTime - pausedAt)).toBeLessThan(300_000);
  });

  it('ignores unplayable, unknown and already-selected tracks', async () => {
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.EAC3_SECONDARY), createAudioDecoder: fakeAudioFactory() });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const before = h.events.length;
    for (const index of [2, 9, 1]) await h.player.handle({ type: 'selectAudio', index });
    expect(h.events.slice(before).filter((e) => e.type === 'tracks' || (e.type === 'state' && e.state === 'buffering'))).toEqual([]);
  });

  it('applies two quick switches in order: the last one wins, with no stale decoder output (commands are serialized)', async () => {
    // Player.handle serializes commands, so the gated load of the first switch finishes before the second runs.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 };
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.AC3), createAudioDecoder: fakeAudioFactory(log, gate) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const toAc3 = h.player.handle({ type: 'selectAudio', index: 2 });
    const back = h.player.handle({ type: 'selectAudio', index: 1 });
    open();
    await Promise.all([toAc3, back]);
    await untilPlaying(h);
    log.decoded.length = 0;
    await h.play(800);
    expect(tracksEvents(h).at(-1)?.selectedAudio).toBe(1);
    expect(log.decoded).toEqual([]);
    expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', audioCodec: 'LPCM' });
  });

  it('brings sound back by switching to a playable track after a decoder failed to load', async () => {
    const h = await harness(undefined, { audioStreams: [dummyAudioStream(0x1100, CodingType.AC3, 4), lpcmStream(0x1101, 4)] }); // noWasmFactory
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await untilPlaying(h);
    await h.play(800);
    expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', audioCodec: 'LPCM' });
  });

  it('stops the ring when the decoder of the switched-to track cannot load, so no stale audio plays on', async () => {
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.AC3) }); // noWasmFactory: AC-3 fails to load
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.ringPlaying()).toBe(true);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(h.events.filter((e) => e.type === 'unsupported')).toHaveLength(1);
    expect(h.ringPlaying()).toBe(false);
    await untilPlaying(h);
    await h.play(800);
    expect(h.ringPlaying()).toBe(false);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });

  it('shows buffering with the old audio stopped while the new track decoder is still loading', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const h = await harness(undefined, { audioStreams: twoTracks(CodingType.AC3), createAudioDecoder: fakeAudioFactory(undefined, gate) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await h.play(20);
    await vi.waitFor(async () => {
      await h.play(20);
      expect(lastState(h)).toBe('playing');
    });
    expect(h.ringPlaying()).toBe(true);
    const switching = h.player.handle({ type: 'selectAudio', index: 2 });
    await h.play(100);
    expect(lastState(h)).toBe('buffering');
    expect(h.ringPlaying()).toBe(false);
    const frozen = lastTelemetry(h)?.clockUs;
    await h.play(100);
    expect(lastTelemetry(h)?.clockUs).toBe(frozen);
    open();
    await switching;
    await untilPlaying(h);
    await h.play(500);
    expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', audioCodec: 'Dolby Digital (AC-3)' });
  });

  it('reports a failing decoder load for a later play item once, with a single load attempt', async () => {
    let loads = 0;
    const h = await harness(undefined, {
      audioStreams: [lpcmStream(0x1100, 4)],
      secondClipAudioStreams: [dummyAudioStream(0x1100, CodingType.AC3, 4)],
      createAudioDecoder: (codingType) => {
        if (codingType === CodingType.AC3) loads++;
        return noWasmFactory(codingType);
      },
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(5500);
    expect(loads).toBe(1);
    expect(h.events.filter((e) => e.type === 'unsupported')).toHaveLength(1);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });

  /** Item 1 LPCM, item 2 AC-3 whose decoder load stays pending until `fail()` rejects it. */
  async function pendingLaterLoad(): Promise<{ h: Harness; fail: () => void }> {
    let reject: (err: Error) => void = () => undefined;
    let requested = false;
    const h = await harness(undefined, {
      audioStreams: [lpcmStream(0x1100, 4)],
      secondClipAudioStreams: [dummyAudioStream(0x1100, CodingType.AC3, 4)],
      createAudioDecoder: (codingType) => {
        if (codingType !== CodingType.AC3) return noWasmFactory(codingType);
        requested = true;
        return new Promise((_, r) => (reject = r));
      },
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    // Steps the playback directly: vi.waitFor's 50 ms polls made the ~1.5 s of playback this needs take ~3.7 s of the 5 s.
    for (let ms = 0; ms < 5000 && !requested; ms += 20) await h.play(20);
    expect(requested).toBe(true); // read-ahead reached item 2
    return { h, fail: () => reject(new Error('offline')) };
  }

  it('ignores a later item’s failed decoder load that lands after the user seeked away', async () => {
    const { h, fail } = await pendingLaterLoad();
    await h.player.handle({ type: 'seek', timeUs: 1_000_000 }); // back into the LPCM item
    await untilPlaying(h);
    fail();
    await h.play(500);
    expect(h.events.filter((e) => e.type === 'unsupported')).toEqual([]);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
  });

  it('reports a failed decoder load once when the user seeks into the item that needs it', async () => {
    const { h, fail } = await pendingLaterLoad();
    const seek = h.player.handle({ type: 'seek', timeUs: 5_000_000 }); // waits on the same pending load
    fail();
    await seek;
    await h.play(300);
    expect(h.events.filter((e) => e.type === 'unsupported')).toHaveLength(1);
  });

  it('reports an unplayable codec in a later play item once without trying to load it', async () => {
    let loads = 0;
    const h = await harness(undefined, {
      audioStreams: [lpcmStream(0x1100, 4)],
      secondClipAudioStreams: [dummyAudioStream(0x1100, CodingType.EAC3_SECONDARY, 4)],
      createAudioDecoder: (codingType) => {
        if (codingType === CodingType.EAC3_SECONDARY) loads++;
        return noWasmFactory(codingType);
      },
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(5500);
    expect(loads).toBe(0);
    expect(h.events.filter((e) => e.type === 'unsupported')).toHaveLength(1);
    expect(lastTelemetry(h)?.clockMode).toBe('wall');
  });
});

describe('Player with HDMV navigation', () => {
  const idle = { cmds: [] };
  const shortPlaylists = [
    { id: '00000', clipIds: ['00001'], chapterEverySeconds: 1 },
    { id: '00001', clipIds: ['00002'], chapterEverySeconds: 1 },
  ];
  const nav = (objects: Array<{ cmds: Uint8Array[] }>, extra: Parameters<typeof harness>[1] = {}, memory?: 'constrained') =>
    harness(CodingType.LPCM, { playlists: shortPlaylists, movieObjects: buildMovieObjects(objects), ...extra }, memory);
  const selectedAudio = (h: Harness) => h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1);
  const chapterIds = (h: Harness) => h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : []));

  it('boots First Play without a playPlaylist command', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle]);
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00000']);
    expect(h.events).toContainEqual({ type: 'indexTitles', titles: [{ number: 1, kind: 'hdmv' }], hasTopMenu: true });
    const types = h.events.map((e) => e.type);
    expect(types.indexOf('indexTitles')).toBeGreaterThan(types.indexOf('titles'));
  });

  it('keeps titles the index closes to the viewer out of the list and refuses a jump into them, while the disc may', async () => {
    const index: IndexSpec = {
      firstPlay: { kind: 'hdmv', movieObjectId: 0 },
      topMenu: { kind: 'hdmv', movieObjectId: 1 },
      titles: [{ kind: 'hdmv', movieObjectId: 2 }, { kind: 'hdmv', movieObjectId: 3, accessType: 1 }, { kind: 'hdmv', movieObjectId: 3, accessType: 3 }],
    };
    // First Play plays playlist 0; title 1 jumps to title 3 (hidden), whose object plays playlist 1
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, { cmds: [asm.jumpTitle(imm(3))] }, { cmds: [asm.playPl(imm(1))] }], { index });
    await untilPlaying(h);
    expect(h.events).toContainEqual({ type: 'indexTitles', titles: [{ number: 1, kind: 'hdmv' }], hasTopMenu: true });
    await h.player.handle({ type: 'playTitle', title: 2 });
    await h.player.handle({ type: 'playTitle', title: 3 });
    await h.play(200);
    expect(chapterIds(h)).toEqual(['00000']); // neither jump was taken
    await h.player.handle({ type: 'playTitle', title: 1 });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(chapterIds(h).at(-1)).toBe('00001'); // the disc's own Jump Title into the hidden title
    });
  });

  it('keeps the time register on the picture while a title plays, with no key pressed', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle]);
    await untilPlaying(h);
    const psr8 = (): number => (h.player as unknown as { navRegs: RegisterFile }).navRegs.psrRead(8);
    const first = psr8();
    await h.play(1000);
    expect(psr8() - first).toBeGreaterThan(0.5 * 45_000); // 45 kHz units
    const libbluray = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { navigation: 'libbluray' });
    await untilPlaying(libbluray);
    const before = (libbluray.player as unknown as { navRegs: RegisterFile }).navRegs.psrRead(8);
    await libbluray.play(1000);
    expect((libbluray.player as unknown as { navRegs: RegisterFile }).navRegs.psrRead(8)).toBe(before);
  });

  it('plays a title at a mark', async () => {
    const h = await nav([idle, idle, { cmds: [asm.playPlPm(imm(1), imm(1))] }]);
    expect(chapterIds(h)).toEqual([]);
    await h.player.handle({ type: 'playTitle', title: 1 });
    await untilPlaying(h);
    await h.play(300);
    expect(chapterIds(h)).toEqual(['00001']);
    expect(Math.abs(h.drawn[0]! - 1_000_000)).toBeLessThanOrEqual(41_667);
  });

  it('starts the next playlist when one ends', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0)), asm.playPl(imm(1))] }, idle, idle]);
    await vi.waitFor(
      async () => {
        await h.play(100);
        expect(chapterIds(h)).toEqual(['00000', '00001']);
      },
      { timeout: 10000 },
    );
    expect(states(h)).not.toContain('ended');
  });

  it('follows a VM setStream into the audio selection', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, { cmds: [asm.setStream(imm(0x80020000), imm(0)), asm.playPl(imm(0))] }], {
      audioStreams: [lpcmStream(0x1100, 4, { lang: 'jpn' }), lpcmStream(0x1101, 4, { lang: 'eng' })],
    });
    await untilPlaying(h);
    expect(selectedAudio(h)).toBe(1);
    await h.player.handle({ type: 'playTitle', title: 1 });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00000', '00000']);
    expect(selectedAudio(h)).toBe(2);
  });

  it('stops the VM when a raw playlist is picked', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0)), asm.playPl(imm(0))] }, idle, idle]);
    await untilPlaying(h);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
    await vi.waitFor(
      async () => {
        await h.play(100);
        expect(lastState(h)).toBe('ended');
      },
      { timeout: 10000 },
    );
    await h.play(500);
    expect(chapterIds(h)).toEqual(['00000', '00001']);
  });

  it('brings the program back for a title or the top menu after a raw playlist pick', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, { cmds: [asm.playPl(imm(0))] }, { cmds: [asm.playPl(imm(1))] }]);
    await untilPlaying(h);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' }); // raw pick: the navigator stops
    await untilPlaying(h);
    await h.player.handle({ type: 'playTitle', title: 1 });
    await vi.waitFor(async () => {
      await h.play(100);
      expect(chapterIds(h)).toEqual(['00000', '00000', '00001']);
    }, { timeout: 5000 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
    await untilPlaying(h);
    await h.player.handle({ type: 'menuCall' });
    await vi.waitFor(async () => {
      await h.play(100);
      expect(chapterIds(h)).toEqual(['00000', '00000', '00001', '00001', '00000']);
    }, { timeout: 5000 });
  });

  describe('menus', () => {
    const menuAt = (seconds: number) => simpleMenuSegments().map((payload) => ({ pts: CLIP_START_PTS + seconds * 90_000, payload }));
    const telemetries = (h: Harness) => h.events.flatMap((e) => (e.type === 'telemetry' ? [e.telemetry] : []));
    const menuEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'menuActive' ? [e] : []));
    const bootMenu = (extra: Parameters<typeof harness>[1] = {}) => nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { igUnits: menuAt(0.2), ...extra });

    /** Buttons 1 and 2 (8x4 at (100, 100) and (100, 200)) jump to title 1, which plays 00001. */
    const inputMenu = async () => {
      const segments = simpleMenuSegments({ cmds: [asm.jumpTitle(imm(1))] }).map((payload) => ({ pts: CLIP_START_PTS + 0.2 * 90_000, payload }));
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, { cmds: [asm.playPl(imm(1))] }], { igUnits: segments });
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
      return h;
    };
    const untilPlaylist = async (h: Harness, id: string) =>
      vi.waitFor(
        async () => {
          await h.play(100);
          expect(chapterIds(h)).toContain(id);
        },
        { timeout: 5000 },
      );

    it('hands the disc sounds over once and plays a button sound on activation', async () => {
      const sounds = buildSoundBdmv([{ channels: 1, samples: new Int16Array(480) }, { channels: 2, samples: new Int16Array(960) }]);
      const segments = simpleMenuSegments({ cmds: [asm.jumpTitle(imm(1))], activatedSound: 1 }).map((payload) => ({ pts: CLIP_START_PTS + 0.2 * 90_000, payload }));
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, { cmds: [asm.playPl(imm(1))] }], { igUnits: segments, extraFiles: { 'BDMV/AUXDATA/sound.bdmv': sounds } });
      const effects = h.events.filter((e) => e.type === 'soundEffects');
      expect(effects).toHaveLength(1);
      expect(effects[0]).toMatchObject({ type: 'soundEffects', clips: [{ channels: 1 }, { channels: 2 }] });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(100);
        expect(lastTelemetry(h)?.menu).not.toBeNull();
      }, { timeout: 5000 });
      expect(lastTelemetry(h)!.soundsPlayed).toBe(0);
      await h.player.handle({ type: 'menuKey', key: 'ok' });
      expect(h.events).toContainEqual({ type: 'soundEffect', id: 1 });
      await h.play(600);
      expect(lastTelemetry(h)!.soundsPlayed).toBe(1);
    });

    it('emits no sounds for a disc without sound.bdmv', async () => {
      const h = await inputMenu();
      expect(h.events.filter((e) => e.type === 'soundEffects')).toEqual([]);
    });

    it('menus take no input while the viewer has paused, and say so', async () => {
      const h = await inputMenu();
      await h.player.handle({ type: 'pause' });
      await h.player.handle({ type: 'menuKey', key: 'down' });
      await h.player.handle({ type: 'menuKey', key: 'ok' });
      expect(h.events.filter((e) => e.type === 'notice')).toEqual(Array(2).fill({ type: 'notice', code: 'uo-masked', message: "Disc menus don't respond while paused. Press Play first." }));
      await h.player.handle({ type: 'play' });
      await untilPlaying(h);
      await h.play(600);
      expect(lastTelemetry(h)!.menu!.selectedButton).toBe(1);
      await h.player.handle({ type: 'menuKey', key: 'down' });
      await h.play(600);
      expect(lastTelemetry(h)!.menu!.selectedButton).toBe(2);
    });

    it('menu keys move the selection and activate a button', async () => {
      const h = await inputMenu();
      await h.player.handle({ type: 'menuKey', key: 'down' });
      await h.play(600); // one telemetry interval
      expect(lastTelemetry(h)!.menu!.selectedButton).toBe(2);
      await h.player.handle({ type: 'menuKey', key: 'ok' });
      await untilPlaylist(h, '00001');
    });

    it('a pointer move reports the button under it and selects it; a click activates it', async () => {
      const h = await inputMenu();
      await h.player.handle({ type: 'pointer', kind: 'move', x: 104, y: 202 });
      expect(h.events.at(-1)).toEqual({ type: 'pointerTarget', button: 2 });
      await h.play(600);
      expect(lastTelemetry(h)!.menu!.selectedButton).toBe(2);
      await h.player.handle({ type: 'pointer', kind: 'move', x: 500, y: 500 });
      expect(h.events.filter((e) => e.type === 'pointerTarget').at(-1)).toEqual({ type: 'pointerTarget', button: null });
      await h.player.handle({ type: 'pointer', kind: 'click', x: 104, y: 102 });
      await untilPlaylist(h, '00001');
    });

    it('reports a click that hits no button as missed, and not one on a button (ruling R13)', async () => {
      const h = await inputMenu();
      await h.player.handle({ type: 'pointer', kind: 'click', x: 500, y: 500 });
      expect(h.events.filter((e) => e.type === 'menuTapMissed')).toHaveLength(1);
      await h.play(600);
      expect(lastTelemetry(h)!.menu).not.toBeNull(); // the menu is still shown, nothing activated
      await h.player.handle({ type: 'pointer', kind: 'move', x: 500, y: 500 });
      expect(h.events.filter((e) => e.type === 'menuTapMissed')).toHaveLength(1); // a move is no tap
      await h.player.handle({ type: 'pointer', kind: 'click', x: 104, y: 102 });
      expect(h.events.filter((e) => e.type === 'menuTapMissed')).toHaveLength(1);
      await untilPlaylist(h, '00001');
    });

    it('ignores menu keys and pointer input without a navigator', async () => {
      const h = await harness(CodingType.LPCM);
      await h.player.handle({ type: 'menuKey', key: 'ok' });
      await h.player.handle({ type: 'pointer', kind: 'click', x: 1, y: 1 });
      expect(h.events.filter((e) => e.type === 'pointerTarget')).toEqual([]);
    });

    it('boots into a menu: telemetry carries the page and the buttons drawn, and menuActive is emitted', async () => {
      const h = await bootMenu();
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
      const menu = lastTelemetry(h)!.menu!;
      expect(menu.page).toBe(0);
      expect(menu.selectedButton).toBe(1);
      expect(menu.buttonsDrawn).toBeGreaterThan(0);
      expect(menuEvents(h)).toContainEqual({ type: 'menuActive', active: true, popupAvailable: false });
      expect(lastTelemetry(h)!.igErrors).toBe(0);
      expect(h.igDraws.length).toBeGreaterThan(0);
      expect(h.igDraws[0]!.width).toBe(1920);
    });

    it('shows a menu whose display set is muxed at the very start of the clip', async () => {
      const h = await bootMenu({ igUnits: menuAt(0) });
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
    });

    it('does not show the menu before the clock reaches its PTS', async () => {
      const h = await bootMenu({ igUnits: menuAt(3) });
      await untilPlaying(h);
      await h.play(500);
      expect(lastTelemetry(h)?.menu ?? null).toBeNull();
      expect(h.igDraws).toEqual([]);
    });

    it('shows a menu whose IG stream lives in a sub-path clip, decoded from the preloaded clip', async () => {
      const h = await bootMenu({ subPathIg: { clipId: '00009', units: menuAt(0.2) } });
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
      const menu = lastTelemetry(h)!.menu!;
      expect(menu.selectedButton).toBe(1);
      expect(menu.buttonsDrawn).toBeGreaterThan(0);
      expect(menuEvents(h)).toContainEqual({ type: 'menuActive', active: true, popupAvailable: false });
      expect(lastTelemetry(h)!.igErrors).toBe(0);
      expect(h.igDraws.length).toBeGreaterThan(0);
    });

    describe('memory profile', () => {
      const MESSAGE = "This disc's menus need more memory than this device allows.";
      const big = { 'BDMV/STREAM/00009.m2ts': new Uint8Array(65 * 1024 * 1024) };
      const memoryNotices = (h: Harness) => h.events.filter((e) => e.type === 'notice' && e.code === 'menu-memory');

      it('tells the user when constrained refuses a 65 MB sub-path clip, and keeps playing', async () => {
        const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { igUnits: menuAt(0.2), subPathIg: { clipId: '00009', units: menuAt(0.2) }, extraFiles: big }, 'constrained');
        await untilPlaying(h);
        await h.play(700);
        expect(memoryNotices(h)).toEqual([{ type: 'notice', code: 'menu-memory', message: MESSAGE }]);
        expect(lastState(h)).toBe('playing');
        expect(lastTelemetry(h)).toMatchObject({ menu: null, igErrors: 1 });
      });

      it('preloads the same clip under desktop without a notice', async () => {
        const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { igUnits: menuAt(0.2), subPathIg: { clipId: '00009', units: menuAt(0.2) }, extraFiles: big });
        await untilPlaying(h);
        await h.play(700);
        expect(memoryNotices(h)).toEqual([]);
        expect(lastTelemetry(h)?.igErrors).toBe(0);
      });

      it('caps the decoded frame queue at 4 for a 3840-wide stream under constrained', async () => {
        fakeCodedWidth.value = 3840;
        try {
          const h = await harness(undefined, {}, 'constrained');
          await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
          await h.play(1500, { render: false, audio: false });
          const size = (h.player as unknown as { presenter: { size: number } }).presenter.size;
          expect(size).toBe(4);
        } finally {
          fakeCodedWidth.value = 320;
        }
      });
    });

    it('keeps playing without a menu when the sub-path clip cannot be read', async () => {
      const h = await bootMenu({ subPathIg: { clipId: '00009', units: menuAt(0.2) }, dropFiles: ['BDMV/STREAM/00009.m2ts'] });
      await untilPlaying(h);
      await h.play(700);
      expect(lastState(h)).toBe('playing');
      expect(lastTelemetry(h)).toMatchObject({ menu: null, igErrors: 1 });
      expect(h.igDraws).toEqual([]);
    });

    it('shows the IG menu over no picture when the menu playlist is MPEG-2 video, and its buttons work', async () => {
      const segments = simpleMenuSegments({ cmds: [asm.jumpTitle(imm(1))] }).map((payload) => ({ pts: CLIP_START_PTS + 0.2 * 90_000, payload }));
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, { cmds: [asm.playPl(imm(1))] }], {
        igUnits: segments,
        playlists: [{ ...shortPlaylists[0]!, videoCodingType: CodingType.MPEG2_VIDEO }, shortPlaylists[1]!],
      });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(100);
        expect(lastTelemetry(h)?.menu).not.toBeNull();
      }, { timeout: 5000 });
      expect(decoders).toHaveLength(0);
      const plane = h.igDraws.at(-1)!;
      expect(plane.hash()).not.toBe(new OverlayPlane(plane.width, plane.height).hash());
      expect(h.order.every((o) => !o.startsWith('video:') || o === 'video:null')).toBe(true);
      expect(h.events).toContainEqual({ type: 'unsupported', kind: 'video', codec: 'MPEG-2 video', message: NO_PICTURE_MESSAGE, noPicture: true });
      await h.player.handle({ type: 'menuKey', key: 'ok' });
      await untilPlaylist(h, '00001');
      await untilPlaying(h);
      expect(decoders).toHaveLength(1); // 00001 is H.264
    });

    it('reports no menu for a disc without IG', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle]);
      await untilPlaying(h);
      await h.play(700);
      expect(lastTelemetry(h)).toMatchObject({ menu: null, igErrors: 0 });
      expect(h.igDraws).toEqual([]);
    });

    it('close while a menu is shown clears the plane and stops menu telemetry', async () => {
      const h = await bootMenu();
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
      const plane = h.igDraws[0]!;
      const emptyHash = new (plane.constructor as new (w: number, h: number) => OverlayPlane)(plane.width, plane.height).hash();
      expect(plane.hash()).not.toBe(emptyHash);
      await h.player.handle({ type: 'close' });
      expect(plane.hash()).toBe(emptyHash);
      expect(menuEvents(h).at(-1)).toMatchObject({ active: false });
      const seen = telemetries(h).length;
      await h.play(1200);
      expect(telemetries(h)).toHaveLength(seen);
    });

    it('a seek keeps the menu that is shown and does not draw units from the old read position', async () => {
      const h = await bootMenu({ igUnits: [...menuAt(0.2), ...simpleMenuSegments({ compositionState: 'normal' }).map((payload) => ({ pts: CLIP_START_PTS + 3 * 90_000, payload }))] });
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
      const activeEvents = menuEvents(h).length;
      await h.player.handle({ type: 'seek', timeUs: 1_000_000 });
      await h.play(1500);
      expect(menuEvents(h)).toHaveLength(activeEvents);
      expect(menuEvents(h).at(-1)).toMatchObject({ active: true });
      expect(lastTelemetry(h)!.menu).not.toBeNull();
    });

    it('stops drawing the IG plane every frame once it is empty', async () => {
      const h = await bootMenu();
      await untilPlaying(h);
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.menu).not.toBeNull();
        },
        { timeout: 5000 },
      );
      const plane = h.igDraws[0]!;
      plane.apply({ cmd: 'clear', pts: -1, x: 0, y: 0, w: 0, h: 0 });
      await h.play(100);
      const after = h.igDraws.length; // the clear itself was painted
      await h.play(500);
      expect(h.igDraws).toHaveLength(after);
    });
  });

  describe('disc profile', () => {
    const hdmvIndex: IndexSpec = { firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [{ kind: 'hdmv', movieObjectId: 0 }] };
    const regsOf = (h: Harness, key: 'navRegs' | 'pgRegs'): { psrRead(i: number): number } => (h.player as unknown as Record<string, { psrRead(i: number): number }>)[key];
    const profile = (r: { psrRead(i: number): number }): number[] => [29, 30, 31, 24, 25].map((i) => r.psrRead(i));
    const movieObjects = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }]);

    it('leaves an ordinary disc at the default profile', async () => {
      const plain = await harness(undefined);
      const nav = await harness(undefined, { movieObjects, index: hdmvIndex });
      expect(profile(regsOf(plain, 'pgRegs'))).toEqual(profile(new RegisterFile()));
      expect(profile(regsOf(nav, 'navRegs'))).toEqual(profile(new RegisterFile()));
    });

    const settingsPsrs = (r: { psrRead(i: number): number }): number[] => [16, 17, 18, 19, 20].map((i) => r.psrRead(i));

    it('writes the disc preferences for an HDMV disc and a disc without a program, region included', async () => {
      const playerSettings = { audioLanguage: 'jpn', pgLanguage: 'eng', menuLanguage: 'fre', country: 'jp', region: 4 } as const;
      const want = [strToUint32('jpn', 3), strToUint32('eng', 3), strToUint32('fre', 3), strToUint32('jp', 2), 4];
      const plain = await harness(undefined, { playerSettings });
      const nav = await harness(undefined, { movieObjects, index: hdmvIndex, playerSettings });
      expect(settingsPsrs(regsOf(plain, 'pgRegs'))).toEqual(want);
      expect(settingsPsrs(regsOf(nav, 'navRegs'))).toEqual(want);
    });

    it('takes the preferences from setDiscPreferences, from the next open on, not for the open disc', async () => {
      const h = await harness(undefined, { movieObjects, index: hdmvIndex, noOpen: true });
      await h.player.handle({ type: 'setDiscPreferences', settings: { audioLanguage: 'jpn', region: 1 } });
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
      expect(settingsPsrs(regsOf(h, 'navRegs')).slice(0, 1)).toEqual([strToUint32('jpn', 3)]);
      expect(regsOf(h, 'navRegs').psrRead(20)).toBe(1);
      await h.player.handle({ type: 'setDiscPreferences', settings: { menuLanguage: 'fre' } });
      expect(regsOf(h, 'navRegs').psrRead(18)).toBe(new RegisterFile().psrRead(18)); // the open disc keeps what it read
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
      expect(regsOf(h, 'navRegs').psrRead(18)).toBe(strToUint32('fre', 3));
      expect(regsOf(h, 'navRegs').psrRead(16)).toBe(new RegisterFile().psrRead(16)); // an empty preference: the default
      expect(regsOf(h, 'navRegs').psrRead(20)).toBe(2);
    });

    it('gives a 0300 index the UHD profile and what this player does with it, with and without a navigator', async () => {
      const uhd = new RegisterFile();
      uhd.psrInitUhd(true);
      const index = { ...hdmvIndex, version: '0300' };
      const plain = await harness(undefined, { index });
      const nav = await harness(undefined, { movieObjects, index });
      for (const r of [regsOf(plain, 'pgRegs'), regsOf(nav, 'navRegs')]) {
        expect(r.psrRead(31)).toBe(uhd.psrRead(31));
        expect([25, 26, 27].map((i) => r.psrRead(i))).toEqual([0x01, 0x01, 0x01]); // no HDR display reported, no Dolby Vision
      }
      await nav.player.handle({ type: 'setDisplayHdr', displayHdr: true });
      expect(regsOf(nav, 'navRegs').psrRead(26)).toBe(0x03);
    });

    it('leaves a 3D disc with a 2D player', async () => {
      const index = { ...hdmvIndex, appInfo: { initialOutputModePreference: 1, contentExistFlag: true } };
      const plain = await harness(undefined, { index });
      const nav = await harness(undefined, { movieObjects, index });
      expect(profile(regsOf(plain, 'pgRegs'))).toEqual(profile(new RegisterFile()));
      expect(profile(regsOf(nav, 'navRegs'))).toEqual(profile(new RegisterFile()));
    });

    it("gives libbluray's profiles when asked to (`capabilities: 'libbluray'`)", async () => {
      const uhd = new RegisterFile();
      uhd.psrInitUhd(true);
      const threeD = new RegisterFile();
      threeD.psrInit3D(1, false);
      const a = await harness(undefined, { movieObjects, index: { ...hdmvIndex, version: '0300' }, capabilities: 'libbluray' });
      const b = await harness(undefined, { movieObjects, index: { ...hdmvIndex, appInfo: { initialOutputModePreference: 1, contentExistFlag: true } }, capabilities: 'libbluray' });
      expect(profile(regsOf(a, 'navRegs'))).toEqual(profile(uhd));
      expect(profile(regsOf(b, 'navRegs'))).toEqual(profile(threeD));
    });

    it('keeps the disc ID only for BD-J discs', async () => {
      const id = new Uint8Array(60);
      id.set([...'BDID0200'].map((c) => c.charCodeAt(0)));
      id.fill(0xab, 44, 60);
      const bdjIndex: IndexSpec = { firstPlay: { kind: 'bdj', name: '00000' }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [] };
      const discId = (h: Harness): unknown => (h.player as unknown as { bdjDiscId: unknown }).bdjDiscId;
      const extraFiles = { 'CERTIFICATE/ID.BDMV': id };
      expect(discId(await harness(undefined, { extraFiles }))).toBeNull();
      expect(discId(await harness(undefined, { index: bdjIndex, extraFiles }))).toBe('ab'.repeat(16));
      expect(discId(await harness(undefined, { index: bdjIndex }))).toBeNull();
    });
  });

  type Internals = { navRegs: { psrRead(i: number): number }; navigator: { processHdmvVmEvent(e: unknown): void }; navNextMark: number; session: unknown; syncNavigator(s: unknown): void };
  const internals = (h: Harness): Internals => h.player as unknown as Internals;

  it('updates the chapter PSR at once on a user seek, backwards too', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle]);
    await untilPlaying(h);
    expect(internals(h).navRegs.psrRead(5)).toBe(1);
    await h.player.handle({ type: 'seek', timeUs: 3_500_000 });
    expect(internals(h).navRegs.psrRead(5)).toBe(4);
    await h.player.handle({ type: 'seek', timeUs: 1_500_000 });
    expect(internals(h).navRegs.psrRead(5)).toBe(2); // not left at the later chapter
    await h.player.handle({ type: 'prevChapter' });
    expect(internals(h).navRegs.psrRead(5)).toBe(1);
    await h.player.handle({ type: 'nextChapter' });
    expect(internals(h).navRegs.psrRead(5)).toBe(2);
  });

  it('reports no marks while a seek asked for by the program is still queued', async () => {
    const reached = vi.spyOn(Navigator.prototype, 'markReached');
    try {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle]);
      await untilPlaying(h);
      await h.play(1300);
      const me = internals(h);
      reached.mockClear();
      me.navNextMark = 1; // as if the old position had a mark due
      me.navigator.processHdmvVmEvent({ type: 7, param: 0, param2: 0 }); // PLAY_PI 0: queues a seek to the start
      me.syncNavigator(me.session);
      expect(reached).not.toHaveBeenCalled();
      await h.play(100);
      me.navNextMark = 0; // the clock is back near 0 after the seek, mark 0 is due
      me.syncNavigator(me.session);
      expect(reached).toHaveBeenCalled(); // the seek ran, reporting is back
    } finally {
      reached.mockRestore();
    }
  });

  it('reads the new position while a seek waits for its audio decoder: no mark of the old position (_seek_internal)', async () => {
    let gate: Promise<void> = Promise.resolve();
    const reached = vi.spyOn(Navigator.prototype, 'markReached');
    try {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], {
        audioStreams: [dummyAudioStream(0x1100, CodingType.AC3, 4)],
        createAudioDecoder: (codingType) => fakeAudioFactory(undefined, gate)(codingType),
      });
      await untilPlaying(h);
      await h.play(3300);
      await h.player.handle({ type: 'pause' });
      let open: () => void = () => undefined;
      gate = new Promise<void>((r) => (open = r));
      reached.mockClear();
      const seeking = h.player.handle({ type: 'seek', timeUs: 500_000 });
      await h.play(100); // paused, its decoder still loading: the navigator is told about the new position only
      expect(reached).not.toHaveBeenCalled();
      expect((h.player as unknown as { clock: { nowUs(): number } }).clock.nowUs()).toBe(500_000);
      open();
      await seeking;
    } finally {
      reached.mockRestore();
    }
  });

  const clockOf = (h: Harness): number => (h.player as unknown as { clock: { nowUs(): number } }).clock.nowUs();

  const statesSince = (h: Harness, from: number): PlaybackState[] => h.events.slice(from).flatMap((e) => (e.type === 'state' ? [e.state] : []));
  const writerOf = (h: Harness): { frameAt(us: number): number } => (h.player as unknown as { audioWriter: { frameAt(us: number): number } }).audioWriter;

  /** Plays on from a playing state and checks the clock ran on the audio output, without buffering or underruns. */
  async function playsThrough(h: Harness, ms: number): Promise<void> {
    const from = h.events.length;
    const underruns = h.underruns();
    const startUs = clockOf(h);
    await h.play(ms);
    expect(statesSince(h, from)).not.toContain('buffering');
    expect((h.player as unknown as { clock: { mode: string } }).clock.mode).toBe('audio');
    expect(clockOf(h) - startUs).toBeGreaterThan(ms * 1000 - 100_000);
    expect(h.underruns() - underruns).toBe(0);
  }

  it('keeps the audio clock running through a play item without the selected audio stream', async () => {
    const h = await harness(CodingType.LPCM, { secondClipAudioStreams: [] });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    h.drawn.length = 0;
    await playsThrough(h, 5000);
    expect(Math.max(...h.drawn)).toBeGreaterThan(clockOf(h) - 100_000); // the second item's video kept up with the clock
    expect(Math.abs(lastTelemetry(h)?.avOffsetMeanUs ?? Infinity)).toBeLessThanOrEqual(20_000);
  });

  it('keeps the audio clock running through a play item whose audio PID never appears', async () => {
    const h = await harness(CodingType.LPCM, { secondClipAudioStreams: [{ ...lpcmStream(0x1100, 4), units: [] }] });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await playsThrough(h, 5000);
  });

  it('keeps the audio clock running without a picture through a play item without audio', async () => {
    const h = await harness(CodingType.LPCM, { secondClipAudioStreams: [], videoCodingType: CodingType.MPEG2_VIDEO });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await playsThrough(h, 5000);
  });

  it('plays a playlist whose first item has no audio on the audio clock, with the later audio in sync', async () => {
    const h = await harness(undefined, { audioStreams: [], secondClipAudioStreams: [lpcmStream(0x1100, 4)] });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await playsThrough(h, 5500);
    const first = h.audibleFrames[0];
    expect(first).toBeDefined();
    // the second item's tone starts where its PTS (4 s) maps in the ring: no earlier, and within a few frames
    expect(Math.abs(first! - writerOf(h).frameAt(4_000_000))).toBeLessThanOrEqual(4);
  });

  it('seeks into a play item without audio and back out of it on the audio clock', async () => {
    const h = await harness(CodingType.LPCM, { secondClipAudioStreams: [] });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    await untilPlaying(h);
    await playsThrough(h, 1500);
    await h.player.handle({ type: 'seek', timeUs: 1_000_000 });
    await untilPlaying(h);
    h.audibleFrames.length = 0;
    await playsThrough(h, 1000);
    expect(h.audibleFrames.length).toBeGreaterThan(0);
  });

  it('keeps the audio clock running after an audio switch, into a play item without the new stream', async () => {
    const h = await harness(undefined, {
      audioStreams: [lpcmStream(0x1100, 4, { lang: 'jpn' }), lpcmStream(0x1101, 4, { lang: 'eng' })],
      secondClipAudioStreams: [lpcmStream(0x1100, 4, { lang: 'jpn' })],
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1500);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await untilPlaying(h);
    await playsThrough(h, 4500);
  });

  it('reads the new position while a seek waits for the ring to discard, into an item with no audio stream', async () => {
    const h = await harness(CodingType.LPCM, { secondClipAudioStreams: [] });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    await h.player.handle({ type: 'pause' });
    const seeking = h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    await h.play(60, { audio: false }); // the worklet renders nothing: the discard is still pending
    expect(clockOf(h)).toBe(5_000_000);
    await h.play(300);
    await seeking;
  });

  it('opens a BD-J playlist paused at its start while its audio decoder loads: no mark or position of the old one', async () => {
    let gate: Promise<void> = Promise.resolve();
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], {
      audioStreams: [dummyAudioStream(0x1100, CodingType.AC3, 4)],
      createAudioDecoder: (codingType) => fakeAudioFactory(undefined, gate)(codingType),
    });
    await untilPlaying(h);
    await h.play(3300); // past the marks at 1, 2 and 3 s
    const marks: number[] = [];
    const positions: Array<[number, number]> = [];
    const listener: BdjPlaybackListener = {
      playlistStarted: () => undefined,
      playItemChanged: () => undefined,
      marksReached: (m) => marks.push(...m),
      position: (item, clipTime45) => positions.push([item, clipTime45]),
      seeked: () => undefined,
      playlistEnded: () => undefined,
    };
    type BdjInternals = { bdjListener: BdjPlaybackListener | null; playPlaylist(id: string, at: object, caller: 'bdj'): Promise<boolean> };
    const me = h.player as unknown as BdjInternals;
    me.bdjListener = listener;
    let open: () => void = () => undefined;
    gate = new Promise<void>((r) => (open = r));
    const opening = me.playPlaylist('00000', {}, 'bdj');
    await h.play(100); // paused (Java's START has not come), the decoder still loading
    expect(clockOf(h)).toBe(0);
    expect(marks.filter((m) => m > 0)).toEqual([]); // the marks at 1 s and later are not passed yet
    const inTime = (me as unknown as { session: { playItems: Array<{ inTime: number }> } }).session.playItems[0]!.inTime;
    expect(positions.length).toBeGreaterThan(0);
    for (const [item, clipTime45] of positions) expect([item, clipTime45]).toEqual([0, inTime]);
    open();
    await opening;
    await h.player.handle({ type: 'play' }); // as Java's selectRate(START)
    await h.play(1500);
    expect(marks.filter((m) => m > 0)).toEqual([1]); // the mark at 1 s, reported once it is reached
  });

  it('reports a BD-J mark after the start point that shares its EP entry, which libbluray never reports', async () => {
    // EP entries every second; marks at 0, 1, 1.25 and 3 s. Java opens at mark 1: the mark at 1.25 s lies in the same
    // EP interval, so libbluray's packet test (_find_next_playmark: pos > s_pos) skips it and reports 3 next. A disc
    // that waits for it (a top menu drawn on the mark just after its loop's start) would wait forever.
    const in45 = 900_000 / 2;
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], {
      playlists: [{ id: '00000', clipIds: ['00001'], marks: [0, 45_000, 56_250, 135_000].map((t) => ({ playItemRef: 0, time: in45 + t })) }, shortPlaylists[1]!],
    });
    await untilPlaying(h);
    const marks: number[] = [];
    const listener: BdjPlaybackListener = {
      playlistStarted: () => undefined,
      playItemChanged: () => undefined,
      marksReached: (m) => marks.push(...m),
      position: () => undefined,
      seeked: () => undefined,
      playlistEnded: () => undefined,
    };
    type BdjInternals = { bdjListener: BdjPlaybackListener | null; playPlaylist(id: string, at: object, caller: 'bdj'): Promise<boolean> };
    const me = h.player as unknown as BdjInternals;
    me.bdjListener = listener;
    await me.playPlaylist('00000', { mark: 1 }, 'bdj');
    await h.player.handle({ type: 'play' }); // as Java's selectRate(START)
    await h.play(600);
    expect(marks).toEqual([2]); // the mark at 1.25 s, a quarter second in; mark 1 is where it started
  });

  const twoLanguages = [lpcmStream(0x1100, 4, { lang: 'jpn' }), lpcmStream(0x1101, 4, { lang: 'eng' })];

  it('a disc without a program starts on the audio stream in the preferred language, as libbluray picks by PSR16', async () => {
    const selected = (h: Harness) => h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1);
    const auto = await harness(CodingType.LPCM, { audioStreams: twoLanguages, playlists: [{ id: '00000', clipIds: ['00001'] }] });
    await auto.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(auto);
    expect(selected(auto)).toBe(1);
    const eng = await harness(CodingType.LPCM, { audioStreams: twoLanguages, playlists: [{ id: '00000', clipIds: ['00001'] }], playerSettings: { audioLanguage: 'eng' } });
    await eng.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(eng);
    expect(selected(eng)).toBe(2);
  });

  it('a playlist starts on a surround stream in the preferred language only where the output has surround, as a player chooses', async () => {
    const selected = (h: Harness) => h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1);
    const audioStreams = [lpcmStream(0x1100, 4, { lang: 'eng' }), dummyAudioStream(0x1101, CodingType.AC3, 4, { lang: 'eng', format: 6 })];
    const opts = { audioStreams, playlists: [{ id: '00000', clipIds: ['00001'] }], createAudioDecoder: fakeAudioFactory() };
    const english = { ...opts, playerSettings: { audioLanguage: 'eng' } };
    const stereo = await harness(undefined, english);
    await stereo.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(stereo);
    expect(selected(stereo)).toBe(1);
    // nothing plays a ring attached here out: the choice is made as the playlist starts
    const startOnSurroundOutput = async (o: Parameters<typeof harness>[1]): Promise<number | null | undefined> => {
      const h = await harness(undefined, o);
      await h.player.handle({ type: 'attachAudio', ring: createRing(48_000, 2, 6) });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      return selected(h);
    };
    expect(await startOnSurroundOutput(english)).toBe(2);
    expect(await startOnSurroundOutput(opts)).toBe(1); // no preferred language: the disc's first stream, surround or not
    expect(await startOnSurroundOutput({ ...english, navigation: 'libbluray' })).toBe(1); // libbluray: the first in the language
  });

  it('routes a user audio change through PSR1', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { audioStreams: twoLanguages });
    await untilPlaying(h);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(selectedAudio(h)).toBe(2);
  });

  it('refuses a user audio change while primaryAudioChange is masked', async () => {
    const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], {
      audioStreams: twoLanguages,
      playlists: [{ id: '00000', clipIds: ['00001'], uoMask: [0, 0, 0x04, 0, 0, 0, 0, 0] }],
    });
    await untilPlaying(h);
    expect(h.events).toContainEqual({ type: 'uoMask', masked: ['primaryAudioChange'] });
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(selectedAudio(h)).toBe(1);
  });

  describe('UO masks', () => {
    const masked = (h: Harness) => h.events.filter((e) => e.type === 'notice' && e.code === 'uo-masked');
    /** First Play plays 00000 with the given 8-byte playlist UO mask table. */
    const maskedPlaylist = async (uoMask: number[]) => {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { playlists: [{ id: '00000', clipIds: ['00001'], uoMask, chapterEverySeconds: 1 }] });
      await untilPlaying(h);
      return h;
    };

    it('refuses a seek while timeSearch is masked: a notice, no seek, no buffering', async () => {
      const h = await maskedPlaylist([0x10, 0, 0, 0, 0, 0, 0, 0]);
      await h.play(500);
      const before = lastTelemetry(h)!.clockUs;
      const statesBefore = states(h).length;
      await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
      await h.play(600);
      expect(masked(h)).toEqual([{ type: 'notice', code: 'uo-masked', message: "The disc doesn't allow this here." }]);
      expect(states(h).slice(statesBefore)).not.toContain('buffering');
      const after = lastTelemetry(h)!.clockUs;
      expect(after).toBeGreaterThan(before);
      expect(after).toBeLessThan(2_500_000);
    });

    describe('fast forward, reverse and frame step', () => {
      const scans = (h: Harness) => h.events.flatMap((e) => (e.type === 'scan' ? [e.rate] : []));
      const clockUs = (h: Harness) => lastTelemetry(h)!.clockUs;

      it('fast forward shows pictures at the rate with playback paused, and Play goes on from there', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.play(300);
        const from = clockUs(h);
        h.drawn.length = 0;
        await h.player.handle({ type: 'scan', direction: 'forward' });
        expect(lastState(h)).toBe('paused');
        await h.play(1000);
        expect(scans(h)).toEqual([2]);
        expect(lastState(h)).toBe('paused');
        expect(clockUs(h)).toBeGreaterThan(from + 1_400_000);
        expect(clockUs(h)).toBeLessThan(from + 2_600_000);
        expect(h.drawn.length).toBeGreaterThan(1);
        expect([...h.drawn].sort((x, y) => x - y)).toEqual(h.drawn);
        await h.player.handle({ type: 'play' });
        expect(scans(h)).toEqual([2, 0]);
        const resumed = clockUs(h);
        await untilPlaying(h);
        await h.play(200);
        expect(clockUs(h)).toBeGreaterThan(resumed);
        expect(masked(h)).toEqual([]);
      });

      it('fast reverse goes back, and at the start playback goes on at normal speed', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
        await untilPlaying(h);
        await h.player.handle({ type: 'scan', direction: 'backward' });
        await h.player.handle({ type: 'scan', direction: 'backward' });
        await h.play(400);
        expect(clockUs(h)).toBeLessThan(2_600_000);
        expect(scans(h)).toEqual([-2, -4]);
        await h.play(1500);
        expect(scans(h)).toEqual([-2, -4, 0]);
        await untilPlaying(h);
        expect(clockUs(h)).toBeLessThan(1_500_000);
      });

      it('Pause ends a fast forward on the picture on screen', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'scan', direction: 'backward' });
        await h.player.handle({ type: 'scan', direction: 'forward' }); // the other direction starts over at twice the speed
        await h.player.handle({ type: 'scan', direction: 'forward' });
        await h.play(300);
        await h.player.handle({ type: 'pause' });
        expect(scans(h)).toEqual([-2, 2, 4, 0]);
        await h.play(300);
        const at = clockUs(h);
        await h.play(500);
        expect(lastState(h)).toBe('paused');
        expect(clockUs(h)).toBe(at);
      });

      it('is refused with a notice where the disc masks forward or backward play', async () => {
        const h = await maskedPlaylist([0, 0x18, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'scan', direction: 'forward' });
        await h.player.handle({ type: 'scan', direction: 'backward' });
        expect(scans(h)).toEqual([]);
        expect(lastState(h)).toBe('playing');
        expect(masked(h)).toHaveLength(2);
      });

      it('the speed doubles up to 32 times and stays there', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        for (let i = 0; i < 7; i++) await h.player.handle({ type: 'scan', direction: 'forward' });
        expect(scans(h)).toEqual([2, 4, 8, 16, 32]);
      });

      it('frame step shows the next picture while paused, and nothing while playing', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.play(300);
        await h.player.handle({ type: 'frameStep' });
        expect(lastState(h)).toBe('playing');
        await h.player.handle({ type: 'pause' });
        await h.play(100);
        const shown = h.drawn.at(-1)!;
        await h.player.handle({ type: 'frameStep' });
        await h.play(200);
        expect(lastState(h)).toBe('paused');
        const next = h.drawn.at(-1)!;
        expect(next).toBeGreaterThan(shown);
        expect(next - shown).toBeLessThan(60_000);
        await h.player.handle({ type: 'frameStep' });
        await h.play(200);
        expect(h.drawn.at(-1)!).toBeGreaterThan(next);
      });
    });

    describe('slow motion and stepping back', () => {
      const scans = (h: Harness) => h.events.flatMap((e) => (e.type === 'scan' ? [e.rate] : []));
      const clockUs = (h: Harness) => lastTelemetry(h)!.clockUs;
      /** Playlist time gained over `ms` of wall time, measured between two telemetry samples. */
      const gained = async (h: Harness, ms: number): Promise<number> => {
        await h.play(600);
        const from = clockUs(h);
        await h.play(ms);
        return clockUs(h) - from;
      };

      it('slow motion plays at half speed, then a quarter, and Play returns to normal speed', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'slow' });
        await untilPlaying(h);
        expect(scans(h)).toEqual([0.5]);
        const half = await gained(h, 1000);
        expect(half).toBeGreaterThan(350_000);
        expect(half).toBeLessThan(650_000);
        await h.player.handle({ type: 'slow' });
        expect(scans(h)).toEqual([0.5, 0.25]);
        const quarter = await gained(h, 1000);
        expect(quarter).toBeGreaterThan(150_000);
        expect(quarter).toBeLessThan(350_000);
        await h.player.handle({ type: 'play' });
        expect(scans(h)).toEqual([0.5, 0.25, 0]);
        await untilPlaying(h);
        const normal = await gained(h, 500);
        expect(normal).toBeGreaterThan(350_000);
        expect(masked(h)).toEqual([]);
      });

      it('the speed halves down to a sixteenth and stays there', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        for (let i = 0; i < 6; i++) await h.player.handle({ type: 'slow' });
        expect(scans(h)).toEqual([0.5, 0.25, 0.125, 0.0625]);
      });

      it('Pause ends slow motion paused, and a fast forward takes over from it', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'slow' });
        await untilPlaying(h);
        await h.player.handle({ type: 'pause' });
        expect(scans(h)).toEqual([0.5, 0]);
        await h.play(300);
        expect(lastState(h)).toBe('paused');
        await h.player.handle({ type: 'slow' });
        await h.player.handle({ type: 'scan', direction: 'forward' });
        expect(scans(h)).toEqual([0.5, 0, 0.5, 0, 2]);
      });

      it('is refused with a notice where the disc masks forward play', async () => {
        const h = await maskedPlaylist([0, 0x10, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'slow' });
        expect(scans(h)).toEqual([]);
        expect(masked(h)).toHaveLength(1);
      });

      it('a step back shows the picture before the one on screen', async () => {
        const h = await maskedPlaylist([0, 0, 0, 0, 0, 0, 0, 0]);
        await h.play(600);
        await h.player.handle({ type: 'pause' });
        await h.play(100);
        const shown = h.drawn.at(-1)!;
        await h.player.handle({ type: 'frameStep', back: true });
        await h.play(200);
        const before = h.drawn.at(-1)!;
        expect(before).toBeLessThan(shown);
        expect(shown - before).toBeLessThan(60_000);
        await h.player.handle({ type: 'frameStep' });
        await h.play(200);
        expect(h.drawn.at(-1)!).toBe(shown);
        expect(lastState(h)).toBe('paused');
      });
    });

    it('the sound comes back after slow motion', async () => {
      const log: FakeAudioLog = { decoded: [], resets: 0, failNext: 0 };
      const h = await harness(CodingType.AC3, { createAudioDecoder: fakeAudioFactory(log) });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.play(300);
      expect(lastTelemetry(h)?.clockMode).toBe('audio');
      await h.player.handle({ type: 'slow' });
      await untilPlaying(h);
      await h.play(700);
      expect(lastTelemetry(h)?.clockMode).toBe('wall');
      await h.player.handle({ type: 'play' });
      await untilPlaying(h);
      await h.play(700);
      expect(lastTelemetry(h)?.clockMode).toBe('audio');
    });

    it('refuses pause while pauseOn is masked and keeps playing', async () => {
      const h = await maskedPlaylist([0, 0x80, 0, 0, 0, 0, 0, 0]);
      await h.player.handle({ type: 'pause' });
      expect(masked(h)).toHaveLength(1);
      expect(lastState(h)).toBe('playing');
    });

    it('refuses next chapter while skipToNextPoint is masked', async () => {
      const h = await maskedPlaylist([0x08, 0, 0, 0, 0, 0, 0, 0]);
      await h.player.handle({ type: 'nextChapter' });
      expect(masked(h)).toHaveLength(1);
      expect(internals(h).navRegs.psrRead(5)).toBe(1);
    });

    it('tells the user when an audio change is refused', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], {
        audioStreams: twoLanguages,
        playlists: [{ id: '00000', clipIds: ['00001'], uoMask: [0, 0, 0x04, 0, 0, 0, 0, 0] }],
      });
      await untilPlaying(h);
      await h.player.handle({ type: 'selectAudio', index: 2 });
      expect(masked(h)).toHaveLength(1);
    });

    it('refuses Play from a pause while pauseOff is masked', async () => {
      const h = await maskedPlaylist([0, 0x40, 0, 0, 0, 0, 0, 0]);
      await h.player.handle({ type: 'pause' });
      expect(lastState(h)).toBe('paused');
      await h.player.handle({ type: 'play' });
      expect(masked(h)).toHaveLength(1);
      expect(lastState(h)).toBe('paused');
    });

    describe('a program that waits', () => {
      const waits = (h: Harness) => h.events.flatMap((e) => (e.type === 'programWait' ? [e.waiting] : []));
      /** The wall clock the navigation timer reads goes by the harness's. */
      const wallClock = (h: () => Harness | null): void => {
        vi.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000 + (h()?.clock.ms ?? 0));
      };
      afterEach(() => void vi.restoreAllMocks());

      it('says so while a navigation timer runs with nothing playing, and no longer once the timer started a playlist', async () => {
        let h: Harness | null = null;
        wallClock(() => h);
        // First Play sets a 3 s timer for movie object 1 and ends; object 1 plays playlist 1
        h = await nav([{ cmds: [asm.setNvTimer(imm(1), imm(3))] }, { cmds: [asm.playPl(imm(1))] }, idle]);
        await h.play(1000);
        expect(waits(h)).toEqual([true]);
        expect(h.events.findLast((e) => e.type === 'state')).toEqual({ type: 'state', state: 'idle' });
        expect(chapterIds(h)).toEqual([]);
        await untilPlaying(h);
        expect(chapterIds(h)).toEqual(['00001']);
        expect(waits(h)).toEqual([true, false]);
        // the wait's end is told after the state of what the timer started
        const ended = h.events.findIndex((e) => e.type === 'programWait' && !e.waiting);
        expect(h.events.slice(0, ended).findLast((e) => e.type === 'state')).toEqual({ type: 'state', state: 'loading' });
      });

      it('says so past a playlist\'s end while the timer runs', async () => {
        let h: Harness | null = null;
        wallClock(() => h);
        h = await nav([{ cmds: [asm.setNvTimer(imm(1), imm(300)), asm.playPl(imm(0))] }, { cmds: [asm.playPl(imm(1))] }, idle]);
        await untilPlaying(h);
        await vi.waitFor(async () => {
          await h!.play(200);
          expect(h!.events.findLast((e) => e.type === 'state')).toEqual({ type: 'state', state: 'ended' });
        }, { timeout: 10_000 });
        expect(waits(h)).toEqual([true]);
      });

      it('says nothing of a timer where the navigation is libbluray\'s, which never runs one', async () => {
        const h = await nav([{ cmds: [asm.setNvTimer(imm(1), imm(3))] }, { cmds: [asm.playPl(imm(1))] }, idle], { navigation: 'libbluray' });
        await h.play(1000);
        expect(waits(h)).toEqual([]);
      });

      it('says so before a still is told, and no longer once the still is released', async () => {
        const h = await nav([{ cmds: [asm.playPl(imm(0)), asm.playPl(imm(1))] }, idle, idle], {
          playlists: [{ id: '00000', clipIds: ['00001'], stills: { 0: { mode: 2 } } }, { id: '00001', clipIds: ['00002'] }],
        });
        await untilPlaying(h);
        await h.play(4500); // into the still
        expect(waits(h)).toEqual([true]);
        const types = h.events.map((e) => e.type);
        expect(types.indexOf('programWait')).toBeLessThan(types.indexOf('still'));
        await h.player.handle({ type: 'play' });
        await vi.waitFor(async () => {
          await h.play(100);
          expect(chapterIds(h)).toContain('00001');
        }, { timeout: 5000 });
        expect(waits(h)).toEqual([true, false]);
      });
    });

    describe('Still Off', () => {
      /** First Play plays 00000, whose one play item ends in an infinite still, then 00001. */
      const stillThenNext = async (uoMask?: number[]) => {
        const h = await nav([{ cmds: [asm.playPl(imm(0)), asm.playPl(imm(1))] }, idle, idle], {
          playlists: [
            { id: '00000', clipIds: ['00001'], stills: { 0: { mode: 2 } }, ...(uoMask ? { uoMask } : {}) },
            { id: '00001', clipIds: ['00002'] },
          ],
        });
        await untilPlaying(h);
        await h.play(4500); // into the still
        expect(chapterIds(h)).not.toContain('00001');
        return h;
      };
      const reaches = async (h: Harness, id: string) =>
        vi.waitFor(async () => {
          await h.play(100);
          expect(chapterIds(h)).toContain(id);
        }, { timeout: 5000 });

      it('Play releases a still, and the program goes on', async () => {
        const h = await stillThenNext();
        await h.player.handle({ type: 'play' });
        await reaches(h, '00001');
        expect(masked(h)).toEqual([]);
      });

      it('Next releases a still', async () => {
        const h = await stillThenNext();
        await h.player.handle({ type: 'nextChapter' });
        await reaches(h, '00001');
      });

      it('is refused where the disc masks stillOff, and the still holds', async () => {
        const h = await stillThenNext([0, 0x20, 0, 0, 0, 0, 0, 0]);
        await h.player.handle({ type: 'play' });
        await h.player.handle({ type: 'nextChapter' });
        expect(masked(h)).toHaveLength(2);
        await h.play(1000);
        expect(chapterIds(h)).not.toContain('00001');
      });
    });

    describe('random_access_flag', () => {
      /** 00000 is two 4 s play items; the second forbids random access when `flagged`. */
      const twoItems = async (flagged: boolean) => {
        const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], {
          playlists: [{ id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 1, ...(flagged ? { noRandomAccess: [1] } : {}) }],
        });
        await untilPlaying(h);
        await h.play(300);
        return h;
      };
      const landed = async (h: Harness): Promise<number> => {
        await vi.waitFor(async () => {
          await h.play(100);
          expect(lastState(h)).toBe('playing');
          expect(lastTelemetry(h)!.clockUs).toBeGreaterThan(3_900_000);
        }, { timeout: 5000 });
        return lastTelemetry(h)!.clockUs;
      };

      it("a viewer's seek into a play item that forbids random access lands at its start", async () => {
        const h = await twoItems(true);
        await h.player.handle({ type: 'seek', timeUs: 6_500_000 });
        expect(await landed(h)).toBeLessThan(5_500_000);
        expect(masked(h)).toEqual([]);
      });

      it('a seek into a play item that allows it lands where asked', async () => {
        const h = await twoItems(false);
        await h.player.handle({ type: 'seek', timeUs: 6_500_000 });
        expect(await landed(h)).toBeGreaterThanOrEqual(6_400_000);
      });

      it('a seek inside the flagged item, once it plays, lands where asked', async () => {
        const h = await twoItems(true);
        await h.player.handle({ type: 'seek', timeUs: 4_200_000 });
        await landed(h);
        await h.player.handle({ type: 'seek', timeUs: 6_500_000 });
        await vi.waitFor(async () => {
          await h.play(100);
          expect(lastTelemetry(h)!.clockUs).toBeGreaterThanOrEqual(6_400_000);
        }, { timeout: 5000 });
      });
    });

    it('allows everything on a disc without a navigator', async () => {
      const h = await harness(CodingType.LPCM);
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'pause' });
      expect(masked(h)).toEqual([]);
    });
  });

  describe('review fixes', () => {
    const noticeCodes = (h: Harness) => h.events.flatMap((e) => (e.type === 'notice' ? [e.code] : []));

    it('keeps a held still frozen on the audio clock', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { playlists: [{ id: '00000', clipIds: ['00001'], stills: { 0: { mode: 2 } } }] });
      await untilPlaying(h);
      await h.play(4500);
      await h.play(1000);
      const frozen = lastTelemetry(h)?.clockUs;
      expect(frozen).toBeGreaterThan(3_900_000);
      expect(frozen).toBeLessThan(4_000_000);
      await h.play(2000, { audio: false }); // a suspended output: the worklet does not run, which is no stall while held
      expect(lastTelemetry(h)?.clockUs).toBe(frozen);
      expect(lastTelemetry(h)?.clockMode).toBe('audio');
      expect(noticeCodes(h)).not.toContain('audio-disabled');
    });

    it('reports the end of a time still once and moves on to the next item', async () => {
      const ended = vi.spyOn(Navigator.prototype, 'playItemEnded');
      const changed = vi.spyOn(Navigator.prototype, 'playItemChanged');
      try {
        const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle], { playlists: [{ id: '00000', clipIds: ['00001', '00002'], stills: { 0: { mode: 1, time: 1 } } }] });
        await untilPlaying(h);
        await h.play(7500);
        expect(ended.mock.calls.filter(([i]) => i === 0)).toHaveLength(1);
        expect(changed.mock.calls.map(([i]) => i)).toEqual([1]);
        expect(lastTelemetry(h)?.clockUs).toBeGreaterThan(4_500_000);
      } finally {
        ended.mockRestore();
        changed.mockRestore();
      }
    });

    it('does not start a playlist whose open was cancelled while loading', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(0))] }, idle, idle]);
      await h.player.handle({ type: 'playTitle', title: 1 }); // jumping to an object stops the playlist that is still loading
      await h.play(500);
      expect(chapterIds(h)).toEqual([]);
      expect(lastState(h)).toBe('idle');
    });

    it('treats a playlist with a missing clip as invalid and lets the program continue', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(1)), asm.playPl(imm(0))] }, idle, idle], { dropFiles: ['BDMV/CLIPINF/00002.clpi'] });
      await untilPlaying(h);
      expect(chapterIds(h)).toEqual(['00000']);
      expect(h.events.some((e) => e.type === 'error' && e.code === 'internal')).toBe(false);
    });

    it('stands idle when the program ends after a playlist with no video stream', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(1))] }, idle, idle], {
        mutateFiles: (files) => void files.set('BDMV/PLAYLIST/00001.mpls', buildMpls({ playItems: [{ clipId: '00002', inTime: 0, outTime: 45_000 }] })),
      });
      await h.play(500);
      expect(h.events).toContainEqual(expect.objectContaining({ type: 'error', code: 'no-video' }));
      expect(lastState(h)).toBe('idle');
    });

    it('plays a program-started playlist of undecodable video without a picture, as a picked one', async () => {
      const h = await nav([{ cmds: [asm.playPl(imm(1))] }, idle, idle], {
        playlists: [
          { id: '00000', clipIds: ['00001'] },
          { id: '00001', clipIds: ['00002'], videoCodingType: CodingType.VC1 },
        ],
      });
      await untilPlaying(h);
      expect(chapterIds(h)).toEqual(['00001']);
      expect(h.events).toContainEqual({ type: 'unsupported', kind: 'video', codec: 'VC-1', message: NO_PICTURE_MESSAGE, noPicture: true });
      expect(h.events.some((e) => e.type === 'error')).toBe(false);
    });
  });
});

// ---- subtitles ----

const EMPTY = new OverlayPlane().hash();
const subtitleEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'subtitles' ? [e] : []));
const visibleAt = (h: Harness, x: number) => (h.pgDraws.at(-1)?.rgba({ x, y: 900, w: 1, h: 1 })[3] ?? 0) === 255;
/** The timestamp of the last video frame drawn: the presentation time (telemetry lags by up to 500 ms). */
const clockUs = (h: Harness) => h.drawn.at(-1) ?? 0;
/** Steps simulated time one render tick at a time (vi.waitFor would wait 50 ms between ticks) until `done`, at most 10 s. */
async function stepUntil(h: Harness, done: () => boolean): Promise<void> {
  for (let ms = 0; !done(); ms += STEP_MS) {
    if (ms > 10_000) throw new Error('condition not reached within 10 s of playback');
    await h.play(STEP_MS);
  }
}
const playUntil = (h: Harness, us: number) => stepUntil(h, () => clockUs(h) >= us);
/** Plays until a telemetry sample taken in [fromUs, toUs) arrives. */
async function telemetryBetween(h: Harness, fromUs: number, toUs: number): Promise<Telemetry> {
  await stepUntil(h, () => (lastTelemetry(h)?.clockUs ?? 0) >= fromUs);
  const t = lastTelemetry(h)!;
  expect(t.clockUs).toBeLessThan(toUs);
  return t;
}
const pgTelemetryBetween = async (h: Harness, fromUs: number, toUs: number): Promise<Telemetry['pg']> => (await telemetryBetween(h, fromUs, toUs)).pg;

describe('Player PG subtitles', () => {
  const at = (seconds: number, segs: Uint8Array[]) => segs.map((payload) => ({ pts: CLIP_START_PTS + Math.round(seconds * 90_000), payload }));
  /** Stream 1 (eng): 1.0–2.0 s at x 100, a forced caption 2.5–2.9 s at x 200, 3.0–3.5 s at x 300. Stream 2 (jpn): 1.1–3.9 s at x 500. */
  const pgStreams: SyntheticPgStream[] = [
    { pid: 0x1200, lang: 'eng', units: [
      ...at(1, subtitleSegments({ x: 100 })), ...at(2, clearSegments(1)),
      ...at(2.5, subtitleSegments({ x: 200, forced: true, compositionNumber: 2 })), ...at(2.9, clearSegments(3)),
      ...at(3, subtitleSegments({ x: 300, compositionNumber: 4 })), ...at(3.5, clearSegments(5)),
    ] },
    { pid: 0x1201, lang: 'jpn', units: [...at(1.1, subtitleSegments({ x: 500 })), ...at(3.9, clearSegments(1))] },
  ];
  it("shows a playlist's subtitles by the Auto setting: in the preferred language, unless the sound is in it", async () => {
    const start = async (opts: Parameters<typeof harness>[1]): Promise<{ selected: unknown; psr2: number }> => {
      const h = await harness(CodingType.LPCM, { pgStreams, ...opts });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      const selected = h.events.flatMap((e) => (e.type === 'subtitles' ? [e.selected] : [])).at(-1);
      return { selected, psr2: (h.player as unknown as { pgRegs: RegisterFile }).pgRegs.psrRead(2) };
    };
    expect((await start({ playerSettings: { pgLanguage: 'jpn' } })).selected).toEqual({ pg: 2 });
    // left to the disc: the stream is the one in the language, but nothing turns it on
    expect(await start({ playerSettings: { pgLanguage: 'jpn', subtitleDisplay: 'disc' } })).toEqual({ selected: 'off', psr2: 0x0fff0002 });
    // Japanese sound: no Japanese subtitles over it
    const sound = { audioStreams: [lpcmStream(0x1100, 4, { lang: 'jpn' })] };
    expect((await start({ ...sound, playerSettings: { pgLanguage: 'jpn' } })).selected).toBe('off');
    expect((await start({})).selected).toBe('off'); // no preference
  });

  async function raw(): Promise<Harness> {
    const h = await harness(CodingType.LPCM, { pgStreams });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    return h;
  }

  it("keeps a disc program's next playlist opening when a subtitle stream is picked while its audio decoder loads", async () => {
    let release: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    const factory: AudioDecoderFactory = async (codingType, options) => {
      if (gate) await gate;
      return noWasmFactory(codingType, options);
    };
    const idle = { cmds: [] };
    const h = await harness(CodingType.LPCM, {
      pgStreams,
      createAudioDecoder: factory,
      playlists: [{ id: '00000', clipIds: ['00001'] }, { id: '00001', clipIds: ['00001'] }],
      movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0)), asm.playPl(imm(1))] }, idle, idle]),
    });
    await untilPlaying(h);
    gate = new Promise((resolve) => (release = resolve));
    const opened = (): string | undefined => h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : [])).at(-1);
    for (let i = 0; i < 120 && opened() !== '00001'; i++) await h.play(100);
    expect(opened()).toBe('00001');
    await h.play(100);
    expect(lastState(h)).toBe('buffering');
    // the program's PG stream changes while the decoder loads: PG asks for a re-read at the new PID
    const regs = (h.player as unknown as { navRegs: RegisterFile }).navRegs;
    regs.psrWrite(2, (0x80000000 | ((regs.psrRead(2) & 0xfff) === 2 ? 1 : 2)) >>> 0);
    await h.play(200);
    gate = null;
    release();
    await h.play(600);
    expect(lastState(h)).toBe('playing');
  });

  it('shows a picked stream at its time on a disc without a navigator, and lists the tracks', async () => {
    const h = await raw();
    expect(subtitleEvents(h).at(-1)).toEqual({ type: 'subtitles', pg: [{ index: 1, language: 'eng' }, { index: 2, language: 'jpn' }], text: null, selected: 'off', scale: 1 });
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    expect(subtitleEvents(h).at(-1)!.selected).toEqual({ pg: 1 });
    expect(await pgTelemetryBetween(h, 1_000_000, 2_000_000)).toEqual({ objectsShown: 1, forced: 0 });
    await playUntil(h, 1_300_000);
    expect(visibleAt(h, 100)).toBe(true);
    await playUntil(h, 2_050_000);
    expect(h.pgDraws.at(-1)!.hash()).toBe(EMPTY);
    expect(await pgTelemetryBetween(h, 2_000_000, 2_500_000)).toEqual({ objectsShown: 0, forced: 0 });
    expect(lastTelemetry(h)!.pgErrors).toBe(0);
  });

  it("subtitles are drawn at the shown picture's time (PG)", async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    const inner = h.player as unknown as { presenter: { current: { timestamp: number } | null }; presentClock: { running: boolean } };
    const seen: Array<{ atUs: number; pictureUs: number | null }> = [];
    const original = PgStreamControl.prototype.tick;
    const tick = vi.spyOn(PgStreamControl.prototype, 'tick').mockImplementation(function (this: PgStreamControl, atUs: number) {
      // while the clock runs; a stopped clock (before it first moves, paused, held) draws them at the clock
      if (inner.presentClock.running) seen.push({ atUs, pictureUs: inner.presenter.current?.timestamp ?? null });
      original.call(this, atUs);
    });
    try {
      await playUntil(h, 2_100_000);
    } finally {
      tick.mockRestore();
    }
    const withPicture = seen.filter((t) => t.pictureUs !== null);
    expect(withPicture.length).toBeGreaterThan(50);
    for (const t of withPicture) expect(t.atUs).toBe(t.pictureUs);
    expect(visibleAt(h, 100)).toBe(false);
  });

  it("a PG caption timed after a still's only picture appears during the still", async () => {
    // a one-second play item of one picture at its IN time, held by an infinite still 40 ms before its end, then the
    // same clip again; a caption half a second after the picture, turned on by the disc program (SET_STREAM: PG 1,
    // shown) so no re-read is made; no audio, so the wall clock runs it and the still holds it
    const caption = at(0.5, subtitleSegments({ x: 100 }));
    const h = await harness(undefined, {
      playlists: [{ id: '00000', clipIds: ['00001', '00001'], stills: { 0: { mode: 2 } } }],
      movieObjects: buildMovieObjects([{ cmds: [asm.setStream(imm(0xc001), imm(0)), asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]),
      clipSeconds: 1 / 24,
      clipExtra: { frameTicks: 90_000 },
      pgStreams: [{ pid: 0x1200, lang: 'eng', units: caption }],
    });
    await untilPlaying(h);
    await h.play(2000);
    expect(new Set(h.drawn)).toEqual(new Set([0])); // the one picture, drawn again as the caption changes
    expect(lastTelemetry(h)?.clockUs).toBeGreaterThan(900_000);
    expect(visibleAt(h, 100)).toBe(true);
  });

  it('a seek clears the subtitle at once and the next one after the target appears', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await playUntil(h, 1_300_000);
    expect(visibleAt(h, 100)).toBe(true);
    await h.player.handle({ type: 'seek', timeUs: 2_050_000 });
    await h.play(STEP_MS);
    expect(h.pgDraws.at(-1)!.hash()).toBe(EMPTY);
    await untilPlaying(h);
    await playUntil(h, 3_100_000);
    expect(visibleAt(h, 300)).toBe(true);
    expect(visibleAt(h, 100)).toBe(false);
  });

  it('a seek into a subtitle whose display set lies before the keyframe shows it at once', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    // stream 2 shows 1.1–3.9 s; a seek to 2.5 s reads from the keyframe at 2 s, after the set at 1.1 s
    await h.player.handle({ type: 'seek', timeUs: 2_500_000 });
    await untilPlaying(h);
    await h.play(STEP_MS);
    expect(clockUs(h)).toBeLessThan(2_700_000);
    expect(visibleAt(h, 500)).toBe(true);
    await playUntil(h, 3_950_000);
    expect(visibleAt(h, 500)).toBe(false);
  });

  it('a paused seek past a subtitle that already ended shows nothing', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    // stream 1: 1.0–2.0 s at x 100; at 2.3 s nothing is up, though the sets at 1 s and 2 s are read again
    await h.player.handle({ type: 'pause' });
    await h.player.handle({ type: 'seek', timeUs: 2_300_000 });
    for (let i = 0; i < 20; i++) await h.play(STEP_MS);
    expect(visibleAt(h, 100)).toBe(false);
  });

  it('switching streams drops the old subtitle at once and shows the new stream\'s current one', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await playUntil(h, 1_300_000);
    expect(visibleAt(h, 100)).toBe(true);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    await h.play(STEP_MS);
    expect(subtitleEvents(h).at(-1)!.selected).toEqual({ pg: 2 });
    // decoded from what was kept of stream 2: no wait for a re-read
    expect(visibleAt(h, 100)).toBe(false);
    expect(visibleAt(h, 500)).toBe(true);
  });

  it('switching streams, turning subtitles on and turning them off read nothing again: picture and sound go on', async () => {
    const h = await raw();
    await playUntil(h, 1_300_000);
    const pipeline = (h.player as unknown as { session: { pipeline: { start(fromUs: number): void } } }).session.pipeline;
    const starts = vi.spyOn(pipeline, 'start');
    const states = (): string[] => h.events.flatMap((e) => (e.type === 'state' ? [e.state] : []));
    const before = states().length;
    // on: the subtitle of stream 1 (1.0 to 2.0 s) is on screen now and shows at once
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await h.play(STEP_MS);
    expect(visibleAt(h, 100)).toBe(true);
    // another stream: its subtitle (1.1 to 3.9 s) replaces it at once
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    await h.play(STEP_MS);
    expect(visibleAt(h, 100)).toBe(false);
    expect(visibleAt(h, 500)).toBe(true);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'off' } });
    await h.play(STEP_MS);
    expect(h.pgDraws.at(-1)!.hash()).toBe(EMPTY);
    await playUntil(h, 1_800_000);
    expect(starts).not.toHaveBeenCalled();
    expect(states().slice(before)).toEqual([]);
  });

  it('stops drawing the PG plane every frame once its subtitle is cleared', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await playUntil(h, 1_300_000);
    const shown = h.pgDraws.length;
    await playUntil(h, 1_800_000);
    expect(h.pgDraws.length).toBeGreaterThan(shown + 10); // drawn with every frame while it is up
    await playUntil(h, 2_100_000); // the clear set at 2 s
    const cleared = h.pgDraws.length;
    await playUntil(h, 2_450_000);
    expect(h.pgDraws.length).toBe(cleared);
  });

  it('with subtitles off shows forced captions only', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'off' } });
    expect(await pgTelemetryBetween(h, 1_000_000, 2_000_000)).toEqual({ objectsShown: 0, forced: 0 });
    expect(visibleAt(h, 100)).toBe(false);
    expect(await pgTelemetryBetween(h, 2_500_000, 2_900_000)).toEqual({ objectsShown: 1, forced: 1 });
    await playUntil(h, 2_600_000);
    expect(visibleAt(h, 200)).toBe(true);
    await playUntil(h, 3_200_000);
    expect(visibleAt(h, 300)).toBe(false);
  });

  it('follows the disc program\'s registers with a navigator and refuses a masked change', async () => {
    const idle = { cmds: [] };
    const h = await harness(CodingType.LPCM, {
      pgStreams,
      movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, idle, idle]),
      playlists: [{ id: '00000', clipIds: ['00001'], uoMask: [0, 0, 0, 0x10, 0, 0, 0, 0] }],
    });
    await untilPlaying(h);
    expect(subtitleEvents(h).at(-1)!.selected).toBe('off');
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    expect(h.events).toContainEqual({ type: 'notice', code: 'uo-masked', message: "The disc doesn't allow this here." });
    expect(subtitleEvents(h).at(-1)!.selected).toBe('off');
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } }); // only the display flag: allowed
    expect(subtitleEvents(h).at(-1)!.selected).toEqual({ pg: 1 });
    await playUntil(h, 1_300_000);
    expect(visibleAt(h, 100)).toBe(true);
  });

  it('clears the plane and forgets the stream when the disc is closed', async () => {
    const h = await raw();
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await playUntil(h, 1_300_000);
    const plane = h.pgDraws.at(-1)!;
    await h.player.handle({ type: 'close' });
    expect(plane.hash()).toBe(EMPTY);
  });
});

describe('Player TextST subtitles', () => {
  it('reads the TextST clip and its font from the disc and draws the first dialog at 1 s', async () => {
    const h = await harness(undefined, { noOpen: true, loadFreeType: () => loadFreeType(readFileSync('packages/engine/wasm/freetype/freetype.wasm')) });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-textst')) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(subtitleEvents(h).at(-1)!.pg.map((t) => t.index)).toEqual([1, 2, 3, 4, 5, 6]);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 3 } });
    await playUntil(h, 1_300_000);
    expect(h.pgDraws.at(-1)!.hasContent).toBe(true);
    await playUntil(h, 1_900_000); // telemetry goes out every half second
    const t = lastTelemetry(h)!.textst;
    expect(t).toMatchObject({ clip: '00011', dialogs: 12, fonts: 1, errors: 0, userStyles: 0, userStyle: null });
    expect(t!.shown).toBeGreaterThanOrEqual(1);
    await playUntil(h, 3_100_000);
    expect(h.pgDraws.at(-1)!.hasContent).toBe(false);
  });

  it('lists the text subtitles as not playable, and refuses to pick one, only where there is no FreeType to draw them with', async () => {
    const listed = async (opts: Parameters<typeof harness>[1]): Promise<Harness> => {
      const h = await harness(undefined, { noOpen: true, ...opts });
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-textst')) } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      return h;
    };
    const playable = (h: Harness): unknown[] => subtitleEvents(h).at(-1)!.pg.map((t) => [t.index, 'playable' in t ? t.playable : 'no key']);
    const without = await listed({});
    expect(playable(without)).toEqual([[1, 'no key'], [2, 'no key'], [3, false], [4, false], [5, false], [6, false]]);
    await without.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    await without.play(200); // the first pick reads the playlist again, and says so
    const before = subtitleEvents(without).length;
    await without.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 3 } });
    // whoever showed the pick at once is told what is really on
    expect(subtitleEvents(without).slice(before).map((e) => e.selected)).toEqual([{ pg: 2 }]);
    const drawn = await listed({ loadFreeType: () => loadFreeType(readFileSync('packages/engine/wasm/freetype/freetype.wasm')) });
    expect(playable(drawn)).toEqual([1, 2, 3, 4, 5, 6].map((index) => [index, 'no key']));
  });

  it('draws PG stream 2 from its sub-path clip as stream 1 draws from the main clip', async () => {
    const planeAt = async (stream: number): Promise<{ hash: string; shown: boolean; sub: unknown }> => {
      const h = await harness(undefined, { noOpen: true });
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-textst')) } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream } });
      await playUntil(h, 1_300_000);
      const plane = h.pgDraws.at(-1)!;
      const shown = plane.hasContent;
      const hash = plane.hash();
      await playUntil(h, 1_900_000); // telemetry goes out every half second
      return { hash, shown, sub: lastTelemetry(h)!.pgSubPath };
    };
    const main = await planeAt(1);
    const sub = await planeAt(2);
    expect(main.shown).toBe(true);
    expect(sub.hash).toBe(main.hash);
    expect(main.sub).toBeNull();
    expect(sub.sub).toBe('ready');
  });

  it('lists the user styles of the stream that has them and draws with the one picked', async () => {
    const h = await harness(undefined, { noOpen: true, loadFreeType: () => loadFreeType(readFileSync('packages/engine/wasm/freetype/freetype.wasm')) });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-textst')) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 4 } });
    await vi.waitFor(() => expect(subtitleEvents(h).at(-1)!.textStStyleLabels).toEqual(['Larger text', 'Higher']));
    await h.player.handle({ type: 'selectTextStStyle', index: 1 });
    expect(subtitleEvents(h).at(-1)!.textStStyle).toBe(1);
    await playUntil(h, 1_300_000);
    expect(lastTelemetry(h)!.textst).toMatchObject({ clip: '00012', userStyles: 2, userStyle: 1 });
  });

  describe('on the constrained profile', () => {
    const SUBTITLE_MEMORY = "This disc's subtitles need more memory than this device allows.";
    const memoryNotices = (h: Harness) => h.events.filter((e) => e.type === 'notice' && e.code === 'subtitle-memory');
    const openBig = async (clip: string): Promise<Harness> => {
      const files = fixtureDiscFiles('disc-textst');
      files.set(`BDMV/STREAM/${clip}.m2ts`, new Uint8Array(65 * 1024 * 1024));
      const h = await harness(undefined, { noOpen: true, loadFreeType: () => loadFreeType(readFileSync('packages/engine/wasm/freetype/freetype.wasm')) }, 'constrained');
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(files) } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      return h;
    };

    it('tells the user once when a TextST clip is over the memory limit', async () => {
      const h = await openBig('00011');
      await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 3 } });
      await vi.waitFor(() => expect(memoryNotices(h)).toEqual([{ type: 'notice', code: 'subtitle-memory', message: SUBTITLE_MEMORY }]));
      await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
      await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 3 } });
      await h.play(300);
      expect(memoryNotices(h)).toHaveLength(1);
    });

    it('tells the user when a sub-path PG clip is over the memory limit', async () => {
      const h = await openBig('00010');
      await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
      await vi.waitFor(() => expect(memoryNotices(h)).toHaveLength(1));
    });
  });
});

/** ASS dependencies for Node: fonts registered by a fake loader that can be held back, glyphs measured by a fixed ratio. */
function fakeAssDeps(gate?: Promise<void>): NonNullable<PlayerDeps['createAssDeps']> {
  return async () => ({
    loader: { load: async () => { await gate; }, unload: () => undefined },
    defaultFont: await readFontFile('DejaVuSans.ttf', new Uint8Array(readFileSync('fixtures/ass/fonts/DejaVuSans.ttf'))),
    measurer: createFixedMeasurer(0.5),
    createCanvas: () => ({}) as OffscreenCanvas,
    Path2D: class {} as unknown as typeof Path2D,
    canvasFilter: true,
  });
}

describe('Player text subtitles', () => {
  /** Cues at 1–2 s and 5–6 s of playlist time. */
  const SRT = '1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:05,000 --> 00:00:06,000\nLater\n';
  const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
  const file = (name: string, text: string) => ({ name, bytes: bytes(text) });
  const notices = (h: Harness) => h.events.filter((e) => e.type === 'notice' && e.code === 'subtitle-file');
  const fontNotices = (h: Harness) => h.events.filter((e) => e.type === 'notice' && e.code === 'subtitle-fonts');
  const fontFile = (name: string, path = 'fixtures/ass/fonts/DejaVuSans.ttf') => ({ name, bytes: new Uint8Array(readFileSync(path)).buffer as ArrayBuffer });
  const ass = (font: string, ...events: string[]) => `[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,${font},64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,3,2,2,40,40,50,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${events.join('\n')}\n`;
  const dialogue = (from: string, to: string, text: string) => `Dialogue: 0,${from},${to},Default,,0,0,0,,${text}`;
  async function raw(opts: Parameters<typeof harness>[1] = {}): Promise<Harness> {
    const h = await harness(CodingType.LPCM, opts);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    return h;
  }
  const lastText = (h: Harness) => subtitleEvents(h).at(-1)!.text;

  it("subtitles are drawn at the shown picture's time (ASS)", async () => {
    const h = await raw({ recordText: true });
    await h.player.handle({ type: 'addTextSubtitles', files: [file('sign.ass', ass('DejaVu Sans', dialogue('0:00:01.00', '0:00:02.00', 'hi')))], fonts: [fontFile('DejaVuSans.ttf')] });
    await playUntil(h, 2_100_000);
    const withPicture = h.textDraws.filter((t) => t.pictureUs !== null);
    expect(withPicture.length).toBeGreaterThan(20);
    for (const t of withPicture) expect(t.atUs).toBe(t.pictureUs);
  });

  it('while the page asks (setTextCues), sends the showing text as plain text on each change, and nothing after', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('sign.ass', ass('DejaVu Sans', dialogue('0:00:01.00', '0:00:02.00', '{\\i1}Hello{\\i0}\\Nthere'), dialogue('0:00:01.00', '0:00:02.00', '{\\pos(10,10)}SIGN')))], fonts: [fontFile('DejaVuSans.ttf')] });
    await h.player.handle({ type: 'setTextCues', on: true });
    await playUntil(h, 2_300_000);
    const cues = () => h.events.flatMap((e) => (e.type === 'textCue' ? [e.text] : []));
    expect(cues()).toEqual([null, 'Hello\nthere', null]);
    await h.player.handle({ type: 'setTextCues', on: false });
    const sent = cues().length;
    await playUntil(h, 2_600_000);
    expect(cues()).toHaveLength(sent);
  });

  it('loads a file, selects it, and reports a visible cue only during its time', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    expect(subtitleEvents(h).at(-1)).toEqual({ type: 'subtitles', pg: [], text: { files: [{ name: 'movie.srt', format: 'srt', cues: 2, startUs: 0, offsetMs: 0 }], missingFonts: [], episodeStarts: [0, 4_000_000] }, selected: 'text', scale: 1 });
    expect((await telemetryBetween(h, 1_000_000, 2_000_000)).textCue).toBe(true);
    expect((await telemetryBetween(h, 2_000_000, 5_000_000)).textCue).toBe(false);
  });

  it('asks once for an encoding for the files of a load that are not UTF-8, and loads them with the one given', async () => {
    const h = await raw();
    const latin = Uint8Array.from([...SRT.replace('Hello', 'Café')].map((c) => c.charCodeAt(0))).buffer as ArrayBuffer;
    await h.player.handle({ type: 'addTextSubtitles', files: [{ name: 'latin.srt', bytes: latin.slice(0) }, file('ok.srt', SRT)] });
    expect(h.events).toContainEqual({ type: 'subtitleEncodingNeeded', names: ['latin.srt'] });
    expect(lastText(h) ?? null).toBeNull();
    await h.player.handle({ type: 'addTextSubtitles', files: [{ name: 'latin.srt', bytes: latin }, file('ok.srt', SRT)], encoding: 'windows-1252' });
    expect(lastText(h)!.files.map((f) => f.name)).toEqual(['latin.srt', 'ok.srt']);
  });

  it('leaves out files without cues with a notice naming them, and keeps the old set when none is readable', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    await h.player.handle({ type: 'addTextSubtitles', files: [file('empty.srt', 'not subtitles at all')] });
    expect(notices(h).at(-1)).toEqual({ type: 'notice', code: 'subtitle-file', message: 'empty.srt: this file has no subtitles we can read' });
    expect(lastText(h)!.files.map((f) => f.name)).toEqual(['movie.srt']);
    await h.player.handle({ type: 'addTextSubtitles', files: [file('bad.srt', '1\nnope\nx\n\n2\nnope\ny\n\n3\n00:00:01,000 --> 00:00:02,000\nok')] });
    expect(notices(h).at(-1)).toEqual({ type: 'notice', code: 'subtitle-file', message: 'Some lines of this file could not be read' });
    expect(lastText(h)!.files).toEqual([{ name: 'bad.srt', format: 'srt', cues: 1, startUs: 0, offsetMs: 0 }]);
  });

  it('shifts a file by its own offset and clamps offset and size', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    await h.player.handle({ type: 'setSubtitleOffset', file: 0, ms: 1000 });
    expect(lastText(h)!.files[0]!.offsetMs).toBe(1000);
    expect((await telemetryBetween(h, 1_000_000, 2_000_000)).textCue).toBe(false);
    expect((await telemetryBetween(h, 2_000_000, 3_000_000)).textCue).toBe(true);
    await h.player.handle({ type: 'setSubtitleOffset', file: 0, ms: -9_999_999 });
    expect(lastText(h)!.files[0]!.offsetMs).toBe(-600_000);
    await h.player.handle({ type: 'setSubtitleScale', scale: 7 });
    expect(subtitleEvents(h).at(-1)!.scale).toBe(2);
    await h.player.handle({ type: 'setSubtitleScale', scale: 0.1 });
    expect(subtitleEvents(h).at(-1)!.scale).toBe(0.5);
  });

  it('hides the text when a PG stream or Off is picked, and removes the track', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'off' } });
    expect(subtitleEvents(h).at(-1)!.selected).toBe('off');
    expect((await telemetryBetween(h, 1_000_000, 2_000_000)).textCue).toBe(false);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'text' } });
    expect(subtitleEvents(h).at(-1)!.selected).toBe('text');
    await h.player.handle({ type: 'removeTextSubtitle' });
    expect(subtitleEvents(h).at(-1)).toMatchObject({ text: null, selected: 'off' });
  });

  it('a PG pick hides the text track, and picking the text again turns PG\'s display flag off', async () => {
    const pgStreams: SyntheticPgStream[] = [{ pid: 0x1200, lang: 'eng', units: subtitleSegments({}).map((payload) => ({ pts: CLIP_START_PTS + 3 * 90_000, payload })) }];
    const h = await raw({ pgStreams });
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    expect(subtitleEvents(h).at(-1)!.selected).toEqual({ pg: 1 });
    expect((await telemetryBetween(h, 1_000_000, 2_000_000)).textCue).toBe(false);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'text' } });
    expect(subtitleEvents(h).at(-1)).toMatchObject({ selected: 'text', pg: [{ index: 1, language: 'eng' }] });
    expect((await telemetryBetween(h, 3_000_000, 4_000_000)).pg).toEqual({ objectsShown: 0, forced: 0 }); // the PG line is not forced
  });

  it('keeps the track across the program\'s playlists and a raw pick, and drops it with the disc', async () => {
    const idle = { cmds: [] };
    const h = await harness(CodingType.LPCM, {
      playlists: [{ id: '00000', clipIds: ['00001'] }, { id: '00001', clipIds: ['00002'] }],
      movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0)), asm.playPl(imm(1))] }, idle, idle]),
    });
    await untilPlaying(h);
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    await stepUntil(h, () => h.events.some((e) => e.type === 'chapters' && e.playlistId === '00001'));
    const switched = h.events.length;
    const sampleAfterSwitch = () => h.events.slice(switched).flatMap((e) => (e.type === 'telemetry' && e.telemetry.clockUs >= 1_000_000 ? [e.telemetry] : []))[0];
    await stepUntil(h, () => sampleAfterSwitch() !== undefined);
    expect(sampleAfterSwitch()!.clockUs).toBeLessThan(2_000_000); // the second playlist's own time
    expect(sampleAfterSwitch()!.textCue).toBe(true);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' }); // a raw pick: same disc
    expect(lastText(h)!.files.map((f) => f.name)).toEqual(['movie.srt']);
    await h.player.handle({ type: 'close' });
    expect(subtitleEvents(h).at(-1)).toMatchObject({ text: null, pg: [] });
    const other = buildSyntheticDisc({ clips: [syntheticClip('00009', 2)], playlists: [{ id: '00009', clipIds: ['00009'] }] });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(other) } });
    expect(subtitleEvents(h).at(-1)).toMatchObject({ text: null, selected: 'off' });
  });

  it('places two files on the two play items and shows each in its own item', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('ep2.srt', SRT), file('ep1.srt', SRT)] });
    expect(lastText(h)!.files.map((f) => [f.name, f.startUs])).toEqual([['ep1.srt', 0], ['ep2.srt', 4_000_000]]);
    expect(await telemetryBetween(h, 1_000_000, 2_000_000)).toMatchObject({ textCue: true, textFile: 0 });
    expect(await telemetryBetween(h, 4_000_000, 5_000_000)).toMatchObject({ textCue: false, textFile: 1 });
    expect(await telemetryBetween(h, 5_000_000, 6_000_000)).toMatchObject({ textCue: true, textFile: 1 }); // file 2's cue at 1 s
  });

  it('places only the first of more files than episodes, with a notice, and moves a file by setSubtitleStart', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('a.srt', SRT), file('b.srt', SRT), file('c.srt', SRT)] });
    expect(lastText(h)!.files.map((f) => f.startUs)).toEqual([0, null, null]);
    expect(notices(h).at(-1)).toEqual({ type: 'notice', code: 'subtitle-file', message: "Place each subtitle file at its episode's start in the subtitle menu" });
    await h.player.handle({ type: 'setSubtitleStart', file: 1, startUs: 2_000_000 });
    expect(lastText(h)!.files.map((f) => f.startUs)).toEqual([0, 2_000_000, null]);
    await h.player.handle({ type: 'setSubtitleOffset', file: 1, ms: 200 });
    expect(lastText(h)!.files.map((f) => f.offsetMs)).toEqual([0, 200, 0]);
  });

  it('loads an ASS file with its font and reports no missing family', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('sign.ass', ass('DejaVu Sans', dialogue('0:00:01.00', '0:00:02.00', 'hi')))], fonts: [fontFile('DejaVuSans.ttf')] });
    expect(lastText(h)).toEqual({ files: [{ name: 'sign.ass', format: 'ass', cues: 1, startUs: 0, offsetMs: 0 }], missingFonts: [], episodeStarts: [0, 4_000_000] });
    expect(fontNotices(h)).toEqual([]);
    const t = await telemetryBetween(h, 1_000_000, 2_000_000);
    expect(t.textCue).toBe(true);
    expect(t.ass).not.toBeNull();
  });

  it('reports a missing family once, and clears it when the font is added', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('sign.ass', ass('DejaVu Serif', dialogue('0:00:01.00', '0:00:02.00', 'hi')))] });
    expect(lastText(h)!.missingFonts).toEqual(['DejaVu Serif']);
    expect(fontNotices(h)).toEqual([{ type: 'notice', code: 'subtitle-fonts', message: 'Some fonts are missing and were replaced: DejaVu Serif' }]);
    await h.player.handle({ type: 'addSubtitleFonts', fonts: [fontFile('DejaVuSerif.ttf', 'fixtures/ass/fonts/DejaVuSerif.ttf')] });
    expect(lastText(h)!.missingFonts).toEqual([]);
    expect(fontNotices(h)).toHaveLength(1);
  });

  it('takes a family nothing supplied from the device, with no missing-font notice', async () => {
    const asked: string[] = [];
    const deviceFonts = { load: async (_css: string, names: readonly string[]) => { asked.push(names[0]!); return names.includes('Starfall Sans') ? { ascent: 0.9, descent: 0.2 } : null; }, unload: () => undefined };
    const base = fakeAssDeps();
    const h = await raw({ createAssDeps: async () => ({ ...(await base()), deviceFonts }) });
    await h.player.handle({ type: 'addTextSubtitles', files: [file('sign.ass', ass('Starfall Sans', dialogue('0:00:01.00', '0:00:02.00', 'hi')))] });
    expect(asked).toContain('Starfall Sans');
    expect(lastText(h)!.missingFonts).toEqual([]);
    expect(fontNotices(h)).toEqual([]);
  });

  it('names unreadable font files', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('sign.ass', ass('DejaVu Sans', dialogue('0:00:01.00', '0:00:02.00', 'hi')))], fonts: [{ name: 'broken.ttf', bytes: new ArrayBuffer(10) }] });
    expect(fontNotices(h)).toContainEqual({ type: 'notice', code: 'subtitle-fonts', message: 'Some font files could not be read: broken.ttf' });
  });

  it('drops a load whose fonts are still loading when the disc closes or another load starts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = await raw({ createAssDeps: fakeAssDeps(gate) });
    const first = h.player.handle({ type: 'addTextSubtitles', files: [file('one.ass', ass('DejaVu Sans', dialogue('0:00:01.00', '0:00:02.00', 'one')))] });
    await new Promise((r) => setTimeout(r, 0));
    const second = h.player.handle({ type: 'addTextSubtitles', files: [file('two.srt', SRT)] });
    release();
    await Promise.all([first, second]);
    expect(lastText(h)!.files.map((f) => f.name)).toEqual(['two.srt']);
    const late = h.player.handle({ type: 'addTextSubtitles', files: [file('three.ass', ass('DejaVu Sans', dialogue('0:00:01.00', '0:00:02.00', 'x')))] });
    await h.player.handle({ type: 'close' });
    await late;
    expect(subtitleEvents(h).at(-1)!.text).toBeNull();
  });

  it('treats an unrecognised file as unreadable, and reports no ASS telemetry for SRT', async () => {
    const h = await raw();
    await h.player.handle({ type: 'addTextSubtitles', files: [file('x.ass', '[Script Info]\nnothing else\n')] });
    expect(notices(h).at(-1)).toEqual({ type: 'notice', code: 'subtitle-file', message: 'x.ass: this file has no subtitles we can read' });
    await h.player.handle({ type: 'addTextSubtitles', files: [file('movie.srt', SRT)] });
    expect((await telemetryBetween(h, 1_000_000, 2_000_000)).ass).toBeNull();
  });
});


describe('Player video shaders', () => {
  const PASS = '//!HOOK MAIN\n//!BIND HOOKED\nvec4 hook() { return HOOKED_tex(HOOKED_pos); }\n';
  const setA: ShaderSetData = { name: 'A', files: [{ name: 'a.glsl', source: PASS }] };

  /** Compiles when `finish()` is called; renders a sentinel image. */
  function fakeShaders() {
    const pending: Array<() => void> = [];
    const created: Array<{ lost(): void; restored(): void }> = [];
    const image = { shaded: true } as unknown as OffscreenCanvas;
    const backend: ShaderBackend = {
      compile: (passes) => new Promise<CompiledSet>((resolve) => pending.push(() => resolve({ passes, dispose: () => undefined }))),
      render: (set) => ({ image, passesRun: set.passes.length, gpuMs: null }),
    };
    return {
      created,
      createShaderBackend: (events: { lost(): void; restored(): void }) => {
        created.push(events);
        return backend;
      },
      finish: async () => {
        for (const p of pending.splice(0)) p();
        await new Promise((r) => setTimeout(r, 0));
      },
    };
  }
  const shaderStatuses = (events: EngineEvent[]) => events.flatMap((e) => (e.type === 'shaderStatus' ? [e] : []));

  it('creates the backend only when a set is chosen, and hands a set chosen before the canvas to the compositor', async () => {
    const shaders = fakeShaders();
    const events: EngineEvent[] = [];
    const stages: Array<ShaderStage | null> = [];
    const player = new Player({
      emit: (e) => events.push(e), videoCodecApi: fakeApi, nowMs: () => 0, requestFrame: () => undefined, createAudioDecoder: noWasmFactory,
      createShaderBackend: shaders.createShaderBackend,
      createCompositor: () => ({ resize: () => undefined, drawVideo: () => undefined, setShaderStage: (s) => stages.push(s) }),
    });
    await player.handle({ type: 'setVideoShaders', set: null });
    expect(shaders.created).toHaveLength(0);
    expect(shaderStatuses(events)).toEqual([{ type: 'shaderStatus', state: 'off', set: null, error: null }]);
    await player.handle({ type: 'setVideoShaders', set: setA });
    expect(shaders.created).toHaveLength(1);
    expect(shaderStatuses(events).at(-1)).toEqual({ type: 'shaderStatus', state: 'compiling', set: 'A', error: null });
    await shaders.finish();
    expect(shaderStatuses(events).at(-1)).toEqual({ type: 'shaderStatus', state: 'active', set: 'A', error: null });
    await player.handle({ type: 'attachCanvas', canvas: {} as OffscreenCanvas });
    expect(stages).toHaveLength(1);
    expect(stages[0]).toBeInstanceOf(ShaderStage);
    await player.handle({ type: 'attachCanvas', canvas: {} as OffscreenCanvas });
    expect(stages).toHaveLength(2);
    expect(stages[1]).toBe(stages[0]);
  });

  it('reports unavailable when the browser has no backend', async () => {
    const h = await harness(CodingType.LPCM, { createShaderBackend: () => 'no WebGL2 here' });
    await h.player.handle({ type: 'setVideoShaders', set: setA });
    expect(shaderStatuses(h.events)).toEqual([{ type: 'shaderStatus', state: 'unavailable', set: 'A', error: 'no WebGL2 here' }]);
  });

  it('reports unavailable when the backend factory throws', async () => {
    const h = await harness(CodingType.LPCM, {
      createShaderBackend: () => {
        throw new Error('OffscreenCanvas failed');
      },
    });
    await h.player.handle({ type: 'setVideoShaders', set: setA });
    expect(shaderStatuses(h.events)).toEqual([{ type: 'shaderStatus', state: 'unavailable', set: 'A', error: UNAVAILABLE }]);
    expect(h.events.some((e) => e.type === 'state' && e.state === 'error')).toBe(false);
  });

  it('reports unavailable without a backend factory', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'setVideoShaders', set: setA });
    expect(shaderStatuses(h.events).at(-1)).toMatchObject({ state: 'unavailable', set: 'A' });
  });

  it('keeps the chosen set across closing and opening a disc, and reports it in telemetry', async () => {
    const shaders = fakeShaders();
    const h = await harness(CodingType.LPCM, { createShaderBackend: shaders.createShaderBackend });
    await h.player.handle({ type: 'setVideoShaders', set: setA });
    await shaders.finish();
    expect(h.shaderStages).toHaveLength(1);
    await h.player.handle({ type: 'close' });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(600); // a telemetry sample after frames were drawn
    expect(h.shaderStages).toEqual([expect.any(ShaderStage)]);
    expect(shaderStatuses(h.events).map((e) => e.state)).toEqual(['compiling', 'active']);
    expect(lastTelemetry(h)!.shader).toEqual({ set: 'A', passesRun: 1, gpuMs: null });
    await h.player.handle({ type: 'setVideoShaders', set: null });
    await h.play(600);
    expect(lastTelemetry(h)!.shader).toBeNull();
  });

  it('activates a set whose compile finishes after the disc closed, and shades the next disc', async () => {
    const shaders = fakeShaders();
    const h = await harness(CodingType.LPCM, { createShaderBackend: shaders.createShaderBackend });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'setVideoShaders', set: setA });
    await h.player.handle({ type: 'close' });
    await shaders.finish(); // no session, no current frame
    expect(shaderStatuses(h.events).at(-1)).toMatchObject({ state: 'active', set: 'A' });
    h.order.length = 0;
    expect(() => h.player.tick()).not.toThrow();
    expect(h.order).toEqual([]);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(600);
    expect(h.order.some((o) => o !== 'video:null')).toBe(true);
    expect(lastTelemetry(h)!.shader).toEqual({ set: 'A', passesRun: 1, gpuMs: null });
  });

  it('repaints the paused frame and its overlays once the set is ready', async () => {
    const shaders = fakeShaders();
    const at = (seconds: number, segs: Uint8Array[]) => segs.map((payload) => ({ pts: CLIP_START_PTS + Math.round(seconds * 90_000), payload }));
    const h = await harness(CodingType.LPCM, { createShaderBackend: shaders.createShaderBackend, pgStreams: [{ pid: 0x1200, lang: 'eng', units: at(1, subtitleSegments({ x: 100 })) }] });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await untilPlaying(h);
    await stepUntil(h, () => clockUs(h) >= 1_300_000);
    await h.player.handle({ type: 'pause' });
    await h.play(200);
    const current = h.drawn.at(-1);
    h.order.length = 0;
    await h.player.handle({ type: 'setVideoShaders', set: setA });
    h.player.tick();
    expect(h.order).toEqual([]); // compiling: nothing to repaint yet
    await shaders.finish();
    h.player.tick();
    expect(h.order).toEqual([`video:${current}`, 'pg']);
    h.order.length = 0;
    h.player.tick();
    expect(h.order).toEqual([]);
  });
});

describe('Player with a disc on the NAS', () => {
  const titlesOf = (h: Harness) => h.events.find((e) => e.type === 'titles');

  it('opens disc1 by HTTP range reads and plays it; the small files come from the manifest', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'));
    const h = await harness(undefined, { remote: nas });
    expect(titlesOf(h)).toMatchObject({ playlists: [expect.objectContaining({ id: '00000' }), expect.objectContaining({ id: '00001' })] });
    expect(nas.requested.every((p) => p.startsWith('BDMV/STREAM/'))).toBe(true); // index, playlists and clip info are inlined
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.drawn.length).toBeGreaterThan(5);
    expect(nas.requested).toContain('BDMV/STREAM/00001.M2TS');
  });

  it('reads a disc through its fetch port (the WebRTC route), not its own fetch: it plays and seeks', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'));
    const { port1, port2 } = new MessageChannel();
    const stop = serveFetch(port1, nas.fetch);
    const ownFetch = vi.fn(async () => {
      throw new TypeError('the engine fetched directly');
    });
    const remote: FakeNas = { ...nas, spec: { ...nas.spec, fetchPort: port2 }, fetch: ownFetch as unknown as typeof fetch };
    try {
      const h = await harness(undefined, { remote });
      expect(titlesOf(h)).toMatchObject({ playlists: [expect.objectContaining({ id: '00000' }), expect.objectContaining({ id: '00001' })] });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.play(300);
      expect(nas.requested).toContain('BDMV/STREAM/00001.M2TS');
      await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
      await untilPlaying(h);
      await h.play(300);
      expect(nas.requested).toContain('BDMV/STREAM/00002.M2TS');
      expect(h.drawn.length).toBeGreaterThan(5);
      expect(ownFetch).not.toHaveBeenCalled();
    } finally {
      stop();
      port1.close();
    }
  });

  it('drops a port disc whose read is held when another disc opens: its port closes first, and no error follows', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'));
    const { port1, port2 } = new MessageChannel();
    const held: AbortSignal[] = [];
    // the main thread's serving: stream reads past the first chunk hang until the engine aborts them
    const stop = serveFetch(port1, (async (input: string | URL | Request, init?: RequestInit) => {
      const from = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range') ?? '')?.[1] ?? 0);
      if (!String(input).includes('/STREAM/') || from === 0) return nas.fetch(input, init);
      held.push(init!.signal!);
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
    }) as typeof fetch);
    const remote: FakeNas = { ...nas, spec: { ...nas.spec, fetchPort: port2 } };
    const h = await harness(undefined, { remote, remoteLimits: { chunkBytes: 64 * 1024 } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    const before = h.events.length;
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
    const after = h.events.slice(before);
    expect(after.filter((e) => e.type === 'fetchPortClosed')).toHaveLength(1);
    // as the controller does: what serves the port stops only once the engine has closed it
    stop();
    port1.close();
    await h.play(200);
    expect(h.events.slice(before).filter((e) => e.type === 'error')).toEqual([]);
    expect(held.every((s) => s.aborted)).toBe(true);
    expect(h.events.slice(before)).toContainEqual(expect.objectContaining({ type: 'titles' }));
  });

  it('closes the fetch port of a disc that fails to open', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'));
    const { port1, port2 } = new MessageChannel();
    const stop = serveFetch(port1, nas.fetch);
    const manifest = { ...nas.spec.manifest, inline: {} }; // index.bdmv must be read, and the NAS has none at that path
    const broken: FakeNas = { ...nas, spec: { ...nas.spec, manifest: { ...manifest, files: manifest.files.filter((f) => !f.path.endsWith('INDEX.BDMV')) }, fetchPort: port2 } };
    try {
      const h = await harness(undefined, { remote: broken, noOpen: true });
      await h.player.handle({ type: 'open', disc: broken.spec });
      expect(h.events.some((e) => e.type === 'error')).toBe(true);
      expect(h.events.filter((e) => e.type === 'fetchPortClosed')).toHaveLength(1);
    } finally {
      stop();
      port1.close();
    }
  });

  it('asks for a fresh token on a 401 while a command waits on the read, and carries on with it', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'), 'fresh');
    const remote = { ...nas, spec: { ...nas.spec, token: 'expired' } };
    const h = await harness(undefined, { remote, noOpen: true });
    const opening = h.player.handle({ type: 'open', disc: remote.spec });
    await vi.waitFor(() => expect(h.events).toContainEqual({ type: 'remoteTokenNeeded' }));
    await h.player.handle({ type: 'remoteToken', token: 'fresh' }); // not queued behind the open
    await opening;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(h.events.filter((e) => e.type === 'remoteTokenNeeded')).toHaveLength(1);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('a disc whose open fails reads only the check\'s bytes of its clip, and nothing goes on fetching', async () => {
    const files = fixtureDiscFiles('disc1');
    const clip = files.get('BDMV/STREAM/00001.m2ts') ?? files.get('BDMV/STREAM/00001.M2TS')!;
    for (let k = 0; k < 32; k++) clip[k * 192 + 4] = 0; // no sync bytes: the open fails as unreadable
    const nas = fakeNas(files);
    const streamRanges: string[] = [];
    const ahead: AbortSignal[] = [];
    const held: FakeNas = {
      ...nas,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const range = new Headers(init?.headers).get('Range') ?? '';
        if (/\/STREAM\//i.test(String(input))) streamRanges.push(range);
        if (/^bytes=0-/.test(range) || !range) return nas.fetch(input, init);
        ahead.push(init!.signal!); // anything further: held until aborted
        return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
      }) as typeof fetch,
    };
    const h = await harness(undefined, { remote: held, remoteLimits: { chunkBytes: 64 * 1024 }, noOpen: true });
    await h.player.handle({ type: 'open', disc: held.spec });
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'error', code: 'unreadable-stream' }));
    expect(streamRanges).toEqual(['bytes=0-6143']); // a peek: the check's aligned unit, no chunk and no read-ahead
    expect(ahead.every((signal) => signal.aborted)).toBe(true);
  });

  it('reports a disc that changed on the NAS with its own code and the copy', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'));
    const changed: FakeNas = { ...nas, fetch: (async () => Response.json({ error: 'disc-changed' }, { status: 404 })) as typeof fetch };
    const h = await harness(undefined, { remote: changed });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    expect(h.events).toContainEqual({ type: 'error', code: 'disc-changed', message: 'This disc changed on the NAS. Open its folder again.', paths: ['BDMV/STREAM/00001.M2TS'] });
  });

  const CHUNK = 64 * 1024;
  /** TS_recording_rate of the 3 s tests, bytes per second: 3 s is 24 chunks of 64 KiB, in 192-byte source packets. */
  const RATE = 500_000;
  const NEEDED_CHUNKS = Math.ceil((3 * RATE * 192) / 188 / CHUNK);
  const READ = DEFAULT_CHUNK_PACKETS * SOURCE_PACKET_SIZE;
  /**
   * The offset that holds read-ahead one chunk short of 3 s when the reader has read up to `reads` reads from the
   * clip's start (the last of them its prefetch, whose chunk it holds; read-ahead is counted after it).
   */
  const gateAfter = (reads: number): number => Math.ceil((reads * READ) / CHUNK) * CHUNK + (NEEDED_CHUNKS - 1) * CHUNK;

  /** A fake NAS whose clips have TS_recording_rate `rate`; reads of a clip at or past its limit wait until it is raised. */
  function gatedNas(files: Map<string, Uint8Array<ArrayBuffer>>, rate: number, limits: Record<string, number>) {
    for (const id of ['00001', '00002']) {
      const clpi = files.get(`BDMV/CLIPINF/${id}.clpi`)!;
      new DataView(clpi.buffer, clpi.byteOffset).setUint32(52, rate);
    }
    const nas = fakeNas(files);
    let waiting: Array<() => void> = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const from = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range') ?? '')?.[1] ?? 0);
      const clip = /(\d{5})\.M2TS/.exec(String(input))?.[1];
      while (clip !== undefined && from >= (limits[clip] ?? Infinity)) await new Promise<void>((r) => waiting.push(r));
      return nas.fetch(input, init);
    }) as typeof globalThis.fetch;
    const raise = (clip: string, limit: number): void => {
      limits[clip] = limit;
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    };
    return { nas: { ...nas, fetch }, raise };
  }

  it("starts the clock only once 3 s of stream at the clip's TS_recording_rate are read ahead", async () => {
    let gate!: ReturnType<typeof gatedNas>;
    const h = await harness(undefined, {
      frameBytes: 70_000, // clips of about 7 MB, well past the gate
      remoteLimits: { chunkBytes: CHUNK },
      remote: (files) => (gate = gatedNas(files, RATE, { '00001': gateAfter(2) })).nas,
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await vi.waitFor(
      async () => {
        await h.play(20);
        expect(lastTelemetry(h)?.framesPresented ?? 0).toBeGreaterThan(0); // the first picture is up: video is ready
      },
      { timeout: 10_000 }, // the 1 s default is too short for the first frame on a loaded CI runner
    );
    await h.play(1000);
    expect(lastState(h)).toBe('buffering');
    expect(states(h)).not.toContain('playing');
    gate.raise('00001', Infinity);
    await untilPlaying(h);
  });

  it('starts short of 3 s once the read-ahead budget is full', async () => {
    // 3 s at 10 MB/s is far more than the 1 MiB budget can hold, and the clip (12 s, about 21 MB) is not read to its
    // end: the reader stops a few seconds in (backpressure) and read-ahead stops 1 MiB after it.
    const h = await harness(undefined, {
      frameBytes: 70_000,
      clipSeconds: 12,
      remoteLimits: { chunkBytes: CHUNK, readAheadBytes: 1024 * 1024 },
      remote: (files) => gatedNas(files, 10_000_000, {}).nas,
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
  });

  it('starts short of 3 s once the clip is read to its end', async () => {
    // 3 s at 10 MB/s is more than the whole clip (about 50 kB).
    const h = await harness(undefined, { remoteLimits: { chunkBytes: CHUNK }, remote: (files) => gatedNas(files, 10_000_000, {}).nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
  });

  it('resumes after an underrun only once 3 s are read ahead again', async () => {
    // The second clip (about 12 MB with LPCM audio) gets the reader's first two reads; once they are played out the
    // output runs dry. Its next two reads then arrive, with read-ahead one chunk short of 3 s after them.
    let gate!: ReturnType<typeof gatedNas>;
    const h = await harness(CodingType.LPCM, {
      frameBytes: 110_000,
      remoteLimits: { chunkBytes: CHUNK },
      remote: (files) => (gate = gatedNas(files, RATE, { '00002': Math.ceil((2 * READ) / CHUNK) * CHUNK })).nas,
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await vi.waitFor(
      async () => {
        await h.play(100);
        expect(lastState(h)).toBe('buffering');
      },
      { timeout: 10_000 },
    );
    const before = states(h).length;
    gate.raise('00002', gateAfter(4));
    await h.play(1500);
    expect(lastState(h)).toBe('buffering');
    expect(states(h).slice(before)).not.toContain('playing');
    expect(h.ringPlaying()).toBe(false);
    gate.raise('00002', Infinity);
    await untilPlaying(h);
  }, 30_000); // its waits allow 10 s; vitest's 5 s default would cut the test off first on a loaded runner

  it('shows "Waiting for the NAS drive…" while a read takes over 3 s, and clears it when the read lands', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc1'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: FakeNas = { ...nas, fetch: (async (input: string | URL | Request, init?: RequestInit) => (await gate, nas.fetch(input, init))) as typeof fetch };
    const h = await harness(undefined, { remote: slow, noOpen: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const picking = h.player.handle({ type: 'open', disc: slow.spec });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.events).toContainEqual({ type: 'notice', code: 'nas-waiting', message: 'Waiting for the NAS drive…' });
      expect(h.events).not.toContainEqual({ type: 'noticeCleared', code: 'nas-waiting' });
      release();
      await vi.advanceTimersByTimeAsync(0);
      await picking;
      expect(h.events).toContainEqual({ type: 'noticeCleared', code: 'nas-waiting' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Player buffering a NAS disc ahead (buffer first)', () => {
  const CHUNK = 64 * 1024;
  const P1 = 'BDMV/STREAM/00001.M2TS';
  const P2 = 'BDMV/STREAM/00002.M2TS';

  /**
   * A fake NAS that logs each range read (path, first byte, and whether it was aborted). Reads of a clip at or past its
   * limit wait until the limit is raised; gate(true) limits every clip to its first chunk (so the open, which reads the
   * main clip's first unit, gets through). `failFrom` makes stream reads at or past it answer that the disc changed.
   */
  function loggedNas(files: Map<string, Uint8Array<ArrayBuffer>>) {
    const nas = fakeNas(files);
    const reads: Array<{ path: string; from: number; aborted?: boolean }> = [];
    const limits = new Map<string, number>();
    let failFrom = Infinity;
    let waiting: Array<() => void> = [];
    const wakeAll = (): void => {
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    };
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = /files\/(.+?)(\?|$)/.exec(String(input))?.[1]?.split('/').map(decodeURIComponent).join('/') ?? '';
      const from = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range') ?? '')?.[1] ?? 0);
      const read: { path: string; from: number; aborted?: boolean } = { path, from };
      reads.push(read);
      init?.signal?.addEventListener('abort', () => (read.aborted = true));
      while (from >= (limits.get(path) ?? limits.get('*') ?? Infinity) && !init?.signal?.aborted) await new Promise<void>((r) => waiting.push(r));
      init?.signal?.throwIfAborted();
      if (path.includes('/STREAM/') && from >= failFrom) return Response.json({ error: 'disc-changed' }, { status: 404 });
      return nas.fetch(input, init);
    }) as typeof globalThis.fetch;
    return {
      nas: { ...nas, fetch },
      reads,
      gate: (on: boolean) => {
        limits.clear();
        if (on) limits.set('*', CHUNK);
        wakeAll();
      },
      limit: (path: string, from: number) => {
        limits.set(path, from);
        wakeAll();
      },
      failFrom: (from: number) => (failFrom = from),
      /** Wakes waiting reads so an aborted one can give up. */
      poke: wakeAll,
    };
  }

  const progress = (h: Harness) => h.events.filter((e): e is Extract<EngineEvent, { type: 'bufferProgress' }> => e.type === 'bufferProgress');
  /** The fill reached its target. */
  const filled = (h: Harness) =>
    vi.waitFor(
      () => {
        const last = progress(h).at(-1);
        expect(last).toBeDefined();
        expect(last!.bytes).toBeGreaterThanOrEqual(last!.targetBytes);
      },
      { timeout: 10_000 },
    );

  async function setup(extra: { noOpen?: boolean; segmentBytes?: number; playlists?: SyntheticPlaylistSpec[]; noCache?: boolean } = {}) {
    let log!: ReturnType<typeof loggedNas>;
    let files!: Map<string, Uint8Array<ArrayBuffer>>;
    const cacheRoot = new MemoryDirectory();
    const h = await harness(undefined, {
      frameBytes: 20_000, // clips of about 2 MB: many chunks, and several keyframes in each EP map
      remoteLimits: { chunkBytes: CHUNK, readAheadBytes: 2 * CHUNK }, // the open's own read-ahead stops at once
      ...(extra.noCache ? {} : { cacheRoot }),
      remote: (f) => ((files = f), (log = loggedNas(f)).nas),
      ...(extra.noOpen ? { noOpen: true } : {}),
      ...(extra.segmentBytes ? { segmentBytes: extra.segmentBytes } : {}),
      ...(extra.playlists ? { playlists: extra.playlists } : {}),
    });
    if (!extra.noOpen) await h.play(50); // the open's reads (the first clip's first unit, and read-ahead) land
    const streamSize = (id: string) => files.get(`BDMV/STREAM/${id}.m2ts`)!.length;
    const spec = (log.nas as FakeNas).spec;
    /** The cache files of `path` on disk (segment files only). */
    const cachedFiles = async (path: string) => {
      const disc = await (await cacheRoot.getDirectoryHandle(CACHE_DIR)).getDirectoryHandle(safeName('d1'));
      return [...disc.entries.keys()].filter((n) => n.startsWith(`${safeName(path)}.`) && n.endsWith('.bin'));
    };
    /** The EP-map chunk a play from `seconds` (in the second clip, of 4 s each) starts reading at. */
    const startChunkAt = (seconds: number) => {
      const [first, item] = parseMpls(files.get('BDMV/PLAYLIST/00000.mpls')!).playItems as [PlayItem, PlayItem];
      const clipTime45 = item.inTime + seconds * 45_000 - (first.outTime - first.inTime);
      const clpi = parseClpi(files.get('BDMV/CLIPINF/00002.clpi')!);
      const spn = findEpBefore(clpi.epMaps[0]!, clipTime45, stcSpnRange(clpi, item.stcId))!.spn;
      expect(spn).toBeGreaterThan(0);
      return Math.floor((spn * SOURCE_PACKET_SIZE) / CHUNK) * CHUNK;
    };
    return { h, log, files, cacheRoot, streamSize, spec, cachedFiles, startChunkAt };
  }

  it('fills the cache from the EP map entry for fromSeconds, reporting progress', async () => {
    const { h, log, streamSize, startChunkAt } = await setup();
    log.reads.length = 0;
    // 5 s is 1 s into the second play item (clips of 4 s)
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 5, targetBytes: Number.MAX_SAFE_INTEGER });
    await filled(h);
    const start = startChunkAt(5);
    const streamReads = log.reads.filter((r) => r.path.includes('/STREAM/'));
    expect(streamReads.every((r) => r.path === P2)).toBe(true);
    expect(Math.min(...streamReads.map((r) => r.from))).toBe(start); // two are in flight at once, so they may log out of order
    const last = progress(h).at(-1)!;
    expect(last.targetBytes).toBe(streamSize('00002') - start); // all there is from there on
    expect(last.stopped).toBeUndefined();
    expect(progress(h).length).toBeGreaterThan(5);
    expect(progress(h).map((p) => p.bytes)).toEqual([...progress(h).map((p) => p.bytes)].sort((a, b) => a - b));
  });

  it('a fill running when setLevel switches the version starts again on the new one, reporting progress', async () => {
    const { h, log, spec } = await setup();
    log.gate(true); // the fill holds at each clip's first chunk
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER });
    await vi.waitFor(() => expect(log.reads.some((r) => r.path.includes('/STREAM/') && r.from >= CHUNK)).toBe(true));
    await h.player.handle({ type: 'setLevel', disc: { ...spec, query: 'level=h264-1080&audio=1' } });
    expect(h.events).toContainEqual({ type: 'levelChanged', ok: true });
    const before = progress(h).length;
    log.reads.length = 0;
    log.gate(false);
    await filled(h);
    expect(progress(h).length).toBeGreaterThan(before);
    expect(progress(h).at(-1)!.stopped).toBeUndefined();
    expect(log.reads.some((r) => r.path.includes('/STREAM/') && r.from === 0)).toBe(true); // from the start, on the new version
  });

  it('then plays from the cache without reading the network', async () => {
    const { h, log } = await setup();
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER });
    await filled(h);
    log.reads.length = 0;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.drawn.length).toBeGreaterThan(5);
    expect(log.reads).toEqual([]);
  });

  it('stops at targetBytes', async () => {
    const { h, log } = await setup();
    log.reads.length = 0;
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 0, targetBytes: 3 * CHUNK });
    await filled(h);
    await h.play(100);
    expect(log.reads.length).toBeLessThanOrEqual(3 + 2); // the target, and what was in flight
    expect(progress(h).at(-1)?.targetBytes).toBe(3 * CHUNK);
  });

  it("fills the request's playlist (an episode's), not the main title's", async () => {
    const { h, log, streamSize } = await setup({
      playlists: [
        { id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 2 },
        { id: '00003', clipIds: ['00002'], chapterEverySeconds: 2 },
      ],
    });
    log.reads.length = 0;
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER, playlistId: '00003' });
    await filled(h);
    const streamReads = log.reads.filter((r) => r.path.includes('/STREAM/'));
    expect(streamReads.every((r) => r.path === P2)).toBe(true);
    expect(Math.min(...streamReads.map((r) => r.from))).toBe(0);
    expect(progress(h).at(-1)!.targetBytes).toBe(streamSize('00002'));
  });

  it('cancelBuffer stops it', async () => {
    const { h, log } = await setup();
    log.reads.length = 0;
    log.gate(true);
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER });
    await vi.waitFor(() => expect(log.reads.length).toBeGreaterThan(0));
    await h.player.handle({ type: 'cancelBuffer' });
    const readsAtCancel = log.reads.length;
    const progressAtCancel = progress(h).length;
    log.gate(false);
    await h.play(200);
    expect(log.reads.length).toBe(readsAtCancel);
    expect(progress(h).length).toBe(progressAtCancel);
  });

  it('says so when this device has no cache, and a bufferFirst open opens at once', async () => {
    const { h, spec } = await setup({ noOpen: true, noCache: true });
    await h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: 4 * CHUNK } });
    expect(progress(h).at(-1)).toMatchObject({ stopped: 'no-cache' });
    expect(h.events.some((e) => e.type === 'titles')).toBe(true);
    await h.player.handle({ type: 'bufferAhead', fromSeconds: 0, targetBytes: 4 * CHUNK });
    expect(progress(h).filter((p) => p.stopped === 'no-cache')).toHaveLength(2);
  });

  it('says so when a read fails for good (the disc changed), and a bufferFirst open then opens', async () => {
    const { h, log, spec } = await setup({ noOpen: true });
    log.failFrom(2 * CHUNK);
    await h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER } });
    expect(progress(h).at(-1)).toMatchObject({ stopped: 'failed' });
    expect(h.events.some((e) => e.type === 'titles')).toBe(true);
  });

  it('tells at its start whether this device can keep a cache', async () => {
    const withCache = await setup({ noOpen: true });
    await withCache.h.player.startReadAheadCache();
    expect(withCache.h.events).toContainEqual({ type: 'readAheadCache', available: true });
    const without = await setup({ noOpen: true, noCache: true });
    await without.h.player.startReadAheadCache();
    expect(without.h.events).toContainEqual({ type: 'readAheadCache', available: false });
  });

  it('opened with bufferFirst, starts the disc only once the cache holds the target', async () => {
    const { h, log, spec } = await setup({ noOpen: true });
    log.gate(true);
    const opening = h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: 4 * CHUNK } });
    await vi.waitFor(() => expect(progress(h).length).toBeGreaterThan(0)); // the fill began
    await h.play(50);
    expect(h.events.some((e) => e.type === 'titles')).toBe(false);
    log.gate(false);
    await opening;
    const titles = h.events.findIndex((e) => e.type === 'titles');
    const reached = h.events.findIndex((e) => e.type === 'bufferProgress' && e.bytes >= 4 * CHUNK);
    expect(reached).toBeGreaterThanOrEqual(0);
    expect(titles).toBeGreaterThan(reached);
  });

  it('opened with bufferFirst, opens at once on cancelBuffer (play now with pauses), and the fill goes on', async () => {
    const { h, log, spec } = await setup({ noOpen: true });
    log.gate(true);
    const opening = h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER } });
    await vi.waitFor(() => expect(progress(h).length).toBeGreaterThan(0)); // the fill began
    await h.player.handle({ type: 'cancelBuffer' }); // not queued behind the open
    await opening;
    expect(h.events.some((e) => e.type === 'titles')).toBe(true);
    const before = log.reads.length;
    log.gate(false);
    await vi.waitFor(() => expect(log.reads.length).toBeGreaterThan(before + 4)); // still filling after the open
  });

  it('opened with bufferFirst, a close while it fills drops the disc without opening it', async () => {
    const { h, log, spec } = await setup({ noOpen: true });
    log.gate(true);
    const opening = h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER } });
    await vi.waitFor(() => expect(progress(h).length).toBeGreaterThan(0)); // the fill began
    const closing = h.player.handle({ type: 'close' });
    log.gate(false);
    await opening;
    await closing;
    expect(h.events.some((e) => e.type === 'titles')).toBe(false);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastState(h)).toBe('idle');
  });

  it('a close while a plain open still reads the disc drops the disc without opening it', async () => {
    const { h, log, spec } = await setup({ noOpen: true });
    log.limit('*', 0); // every read waits: the open is stuck in the disc's metadata
    const opening = h.player.handle({ type: 'open', disc: spec });
    await vi.waitFor(() => expect(log.reads.length).toBeGreaterThan(0));
    const closing = h.player.handle({ type: 'close' });
    log.gate(false);
    await opening;
    await closing;
    expect(h.events.some((e) => e.type === 'titles')).toBe(false);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastState(h)).toBe('idle');
  });

  it('a plain remote open superseded by a second open drops the first: only the second disc emits titles', async () => {
    const { h, log, spec } = await setup({ noOpen: true });
    log.limit('*', 0); // the first open is stuck in its disc's metadata
    const first = h.player.handle({ type: 'open', disc: spec });
    await vi.waitFor(() => expect(log.reads.length).toBeGreaterThan(0));
    const second = fakeNas(fixtureDiscFiles('disc1'));
    const secondOpen = h.player.handle({ type: 'open', disc: second.spec });
    log.gate(false); // the first disc's reads go on, too late
    await first;
    await secondOpen;
    expect(h.events.filter((e) => e.type === 'titles')).toHaveLength(1);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('a close while a local files open still reads drops the disc without titles or an error', async () => {
    const h = await harness(undefined, { noOpen: true });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reading = false;
    /** A blob whose reads wait for the gate. */
    const slow = (blob: Blob): Blob =>
      ({
        size: blob.size,
        type: blob.type,
        slice: (a?: number, b?: number) => {
          const part = blob.slice(a, b);
          return {
            size: part.size,
            arrayBuffer: async () => ((reading = true), await gate, part.arrayBuffer()),
            stream: () => {
              reading = true;
              return new ReadableStream<Uint8Array>({
                async pull(c) {
                  await gate;
                  c.enqueue(new Uint8Array(await part.arrayBuffer()));
                  c.close();
                },
              });
            },
          };
        },
        arrayBuffer: async () => ((reading = true), await gate, blob.arrayBuffer()),
        text: async () => ((reading = true), await gate, blob.text()),
        stream: () => blob.stream(),
      }) as unknown as Blob;
    const entries = h.entries.map(([p, b]) => [p, slow(b)] as [string, Blob]);
    const opening = h.player.handle({ type: 'open', disc: { kind: 'files', entries } });
    await vi.waitFor(() => expect(reading).toBe(true));
    const closing = h.player.handle({ type: 'close' });
    release();
    await opening;
    await closing;
    expect(h.events.some((e) => e.type === 'titles')).toBe(false);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastState(h)).toBe('idle');
  });

  it('opened with bufferFirst, a close sent while the open is still queued drops it, and a queued cancel opens it', async () => {
    const dropped = await setup({ noOpen: true });
    const opening = dropped.h.player.handle({ type: 'open', disc: dropped.spec, bufferFirst: { fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER } });
    const closing = dropped.h.player.handle({ type: 'close' });
    await opening;
    await closing;
    expect(dropped.h.events.some((e) => e.type === 'titles')).toBe(false);

    const cancelled = await setup({ noOpen: true });
    cancelled.log.gate(true);
    const opened = cancelled.h.player.handle({ type: 'open', disc: cancelled.spec, bufferFirst: { fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER } });
    await cancelled.h.player.handle({ type: 'cancelBuffer' });
    await opened;
    expect(cancelled.h.events.some((e) => e.type === 'titles')).toBe(true);
    cancelled.log.gate(false);
  });

  it('after a bufferFirst open, keeps fetching past the cache while playback reads inside it, and frees what playback passed', async () => {
    const SEGMENT = 4 * CHUNK;
    const { h, log, spec, cachedFiles } = await setup({ noOpen: true, segmentBytes: SEGMENT });
    log.limit(P1, 6 * CHUNK); // reads of the first clip from its seventh chunk on wait
    await h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: 4 * CHUNK } });
    // the target (4 chunks) is held and the disc is open; the fill went on to the network beyond what the cache holds
    await vi.waitFor(() => expect(log.reads.some((r) => r.path === P1 && r.from === 6 * CHUNK)).toBe(true));
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await h.play(100);
    expect(log.reads.some((r) => r.path === P1 && r.from === 6 * CHUNK)).toBe(true);
    expect((await cachedFiles(P1)).length).toBeGreaterThan(0);
    log.limit(P1, Infinity);
    await untilPlaying(h);
    await playUntil(h, 4_600_000); // into the second clip
    await h.play(1100); // the fill looks again once a second, and frees what is behind
    await vi.waitFor(async () => expect(await cachedFiles(P1)).toEqual([]), { timeout: 10_000 });
    expect((await cachedFiles(P2)).length).toBeGreaterThan(0);
  }, 30_000);

  it('after a bufferFirst open, holds at most the target plus a segment ahead of a paused player', async () => {
    const SEGMENT = 4 * CHUNK;
    const { h, spec } = await setup({ noOpen: true, segmentBytes: SEGMENT });
    await h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: 4 * CHUNK } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await h.player.handle({ type: 'pause' });
    await h.play(2_000); // the fill looks again every second; a fast link would fill the whole disc meanwhile
    const cap = 4 * CHUNK + SEGMENT;
    expect(Math.max(...progress(h).map((p) => p.bytes))).toBeLessThanOrEqual(cap + CHUNK);
  });

  it('after a bufferFirst open on a link faster than the disc, keeps the lead capped as playback uses it', async () => {
    const SEGMENT = 4 * CHUNK;
    const { h, log, spec } = await setup({ noOpen: true, segmentBytes: SEGMENT });
    await h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: 4 * CHUNK } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await playUntil(h, 6_000_000); // into the second clip
    const cap = 4 * CHUNK + SEGMENT;
    expect(Math.max(...progress(h).map((p) => p.bytes))).toBeLessThanOrEqual(cap + CHUNK);
    expect(log.reads.some((r) => r.path === P2)).toBe(true); // it went on fetching as playback went on
  }, 30_000);

  it('after a bufferFirst open, idles while another playlist plays and follows again when the buffered one plays', async () => {
    const { h, log, spec } = await setup({
      noOpen: true,
      playlists: [
        { id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 2 },
        { id: '00003', clipIds: ['00002'], chapterEverySeconds: 2 },
      ],
    });
    log.limit(P1, 6 * CHUNK); // the fill sticks at the first clip's seventh chunk
    const opening = h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: Number.MAX_SAFE_INTEGER } });
    await vi.waitFor(() => expect(log.reads.some((r) => r.path === P1 && r.from === 6 * CHUNK)).toBe(true));
    await h.player.handle({ type: 'cancelBuffer' });
    await opening;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00003' });
    log.limit(P1, Infinity); // its stuck reads land; nothing more of the first clip is fetched while 00003 plays
    await h.play(1_500);
    expect(log.reads.some((r) => r.path === P1 && r.from >= 8 * CHUNK)).toBe(false);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    // following again: it runs ahead through the first clip, well past what playback has read
    await vi.waitFor(() => expect(log.reads.some((r) => r.path === P1 && r.from >= 20 * CHUNK)).toBe(true), { timeout: 10_000 });
  }, 30_000);

  it('after a bufferFirst open, a seek outside what the cache holds restarts the fill at the seek point', async () => {
    const { h, log, spec, startChunkAt, streamSize } = await setup({ noOpen: true });
    log.limit(P1, 6 * CHUNK); // the fill sticks at the first clip's seventh chunk
    await h.player.handle({ type: 'open', disc: spec, bufferFirst: { fromSeconds: 0, targetBytes: 4 * CHUNK } });
    await vi.waitFor(() => expect(log.reads.some((r) => r.path === P1 && r.from === 6 * CHUNK)).toBe(true));
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await h.player.handle({ type: 'pause' });
    await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    log.poke();
    const start = startChunkAt(5);
    // the fill gives up its stuck fetches of the first clip and runs through the second clip from the seek point
    await vi.waitFor(() => expect(log.reads.some((r) => r.path === P2 && r.from >= start + 8 * CHUNK)).toBe(true), { timeout: 10_000 });
    expect(log.reads.filter((r) => r.path === P2).every((r) => r.from >= start)).toBe(true);
    expect(log.reads.some((r) => r.path === P2 && r.from + CHUNK >= streamSize('00002'))).toBe(true);
  }, 30_000);
});

describe("Player without a picture: reading at the clock's pace (R8)", () => {
  /** A NAS that records the byte ranges asked of the feature clip (00001), with that clip's size. */
  function rangeNas(files: Map<string, Uint8Array<ArrayBuffer>>) {
    const nas = fakeNas(files);
    const ranges: Array<{ start: number; end: number }> = [];
    const size = files.get('BDMV/STREAM/00001.m2ts')!.length;
    const recording: typeof globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('Range') ?? '');
      if (range && decodeURIComponent(String(input)).toUpperCase().includes('/FILES/BDMV/STREAM/00001.M2TS')) ranges.push({ start: Number(range[1]), end: Number(range[2]) + 1 });
      return nas.fetch(input, init);
    }) as typeof globalThis.fetch;
    return { nas: { ...nas, fetch: recording }, ranges, size };
  }
  const furthest = (ranges: ReadonlyArray<{ end: number }>) => Math.max(0, ...ranges.map((r) => r.end));
  const opts = { videoCodingType: CodingType.MPEG2_VIDEO, frameBytes: 50_000, clipSeconds: 20, remoteLimits: { chunkBytes: 64 * 1024, readAheadBytes: 256 * 1024 } };

  it('reads a playlist with no audio and no graphics only the read-ahead window ahead of the clock, through the NAS read-ahead too', async () => {
    let rec!: ReturnType<typeof rangeNas>;
    const h = await harness(undefined, { ...opts, remote: (files) => (rec = rangeNas(files)).nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    // about 1.2 MB a second: the clock at ~1 s, 2 s of read-ahead, one reader chunk (~2 MB) and the NAS budget, of 20 s
    expect(furthest(rec.ranges)).toBeLessThan(rec.size * 0.4);
    await h.play(6000);
    expect(furthest(rec.ranges)).toBeGreaterThan(rec.size * 0.3); // it goes on, at the clock's pace
    expect(furthest(rec.ranges)).toBeLessThan(rec.size * 0.65);
  }, 30_000);

  it('paces the re-read of a menu loop the same way', async () => {
    let rec!: ReturnType<typeof rangeNas>;
    const h = await harness(undefined, {
      ...opts,
      clipSeconds: 6,
      frameBytes: 150_000, // about 3.6 MB a second
      playlists: [{ id: '00000', clipIds: ['00001'], videoCodingType: CodingType.MPEG2_VIDEO }],
      movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0)), asm.goto(0)] }, { cmds: [] }, { cmds: [] }]),
      remote: (files) => (rec = rangeNas(files)).nas,
    });
    const starts = () => h.events.filter((e) => e.type === 'chapters').length;
    await vi.waitFor(async () => {
      await h.play(200);
      expect(starts()).toBe(2); // the program played the loop again
    }, { timeout: 20_000 });
    await h.play(500);
    // the loop's second read, from the clip's start
    const again = rec.ranges.slice(rec.ranges.map((r) => r.start).lastIndexOf(0));
    expect(again.length).toBeLessThan(rec.ranges.length);
    // under a second in: 2 s of read-ahead, a reader chunk and the NAS budget, of 6 s; unpaced it would be the whole clip
    expect(furthest(again)).toBeLessThan(rec.size * 0.8);
    expect(h.events.filter((e) => e.type === 'unsupported')).toHaveLength(1);
  }, 30_000);
});

describe('Player opening at a place (resume)', () => {
  const fixture = (name: string): Array<[string, File]> => discEntries(fixtureDiscFiles(name));
  const chapterIds = (h: Harness): string[] => h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : []));
  const times = (h: Harness): number[] => h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : []));
  const startFailures = (h: Harness): string[] => h.events.flatMap((e) => (e.type === 'startFailed' ? [e.reason] : []));
  async function readPlace(h: Harness): Promise<Extract<EngineEvent, { type: 'placeState' }>> {
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    if (place?.type !== 'placeState') throw new Error('no placeState');
    return place;
  }
  const NAV_EVENTS = new Set(['menuActive', 'uoMask', 'indexTitles']);

  it('opens straight into a playlist at a time, without First Play', async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc1') }, start: { playlistId: '00000', timeUs: 5e6, hdmv: null, playback: { psr1: 1, psr2: 0, psr3: 1 } } });
    await untilPlaying(h);
    expect(chapterIds(h)[0]).toBe('00000');
    expect(times(h)[0]).toBeGreaterThanOrEqual(4.9e6);
    expect(h.events.some((e) => NAV_EVENTS.has(e.type))).toBe(false);
    expect(startFailures(h)).toEqual([]);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'none', title: null, gprs: null });
    expect(place.psrs).toHaveLength(128);
    expect(place.psrs[3]).toBe(1);
  });

  it('resumes an HDMV title with its registers', async () => {
    const h = await harness(undefined, { noOpen: true });
    const psrs = new RegisterFile().snapshot().psrs;
    psrs[4] = 3;
    psrs[16] = 0x123; // a player setting: never restored
    await h.player.handle({
      type: 'open',
      disc: { kind: 'files', entries: fixture('disc-vm') },
      start: { playlistId: '00003', timeUs: 2.5e6, hdmv: { title: 3, psrs, gprs: { 100: 42, 4095: 7 } }, playback: null },
    });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00003']); // title 3's object plays 00003 first, at the saved time
    // (a tick while the open waits for the audio ring can report the clock's old 0 first)
    expect(times(h).at(-1)).toBeGreaterThanOrEqual(2.4e6);
    const place = await readPlace(h);
    expect(place.mode).toBe('hdmv');
    expect(place.title).toBe(3);
    expect(place.gprs).toEqual({ 100: 42, 4095: 7 }); // First Play (which sets r0 to 7 and more) never ran
    expect(place.psrs[16]).not.toBe(0x123);
    expect(startFailures(h)).toEqual([]);
  });

  it('plays under another title that plays the playlist when the place’s title never does', async () => {
    const h = await harness(undefined, { noOpen: true });
    const psrs = new RegisterFile().snapshot().psrs;
    await h.player.handle({
      type: 'open',
      disc: { kind: 'files', entries: fixture('disc-vm') },
      start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 3, psrs, gprs: { 100: 42 } }, playback: null },
    });
    await h.play(500);
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    expect(times(h)[0]).toBeGreaterThanOrEqual(0.9e6);
    // title 1's program plays 00001: it is parked behind the playlist, on the registers the place was resumed with
    expect(await readPlace(h)).toMatchObject({ mode: 'hdmv', title: 1, gprs: { 100: 42 }, program: { launched: true } });
    expect(startFailures(h)).toEqual([]);
  });

  /**
   * First Play jumps to title 1. `reachable`: title 1's object jumps to object 3, which plays 00001 and then 00000, so
   * the title's own object never names the playlist but a search across its jumps finds it. Otherwise title 1 plays only
   * 00000, and a resume of 00001 under it plays the playlist directly. The top menu (object 1) copies GPR 100 into
   * GPR 200 and plays 00000.
   */
  const indirectTitle = (reachable: boolean, log?: PlayerDeps['log']): Promise<Harness> =>
    harness(CodingType.LPCM, {
      playlists: [{ id: '00000', clipIds: ['00001'], chapterEverySeconds: 1 }, { id: '00001', clipIds: ['00002'], chapterEverySeconds: 1 }],
      movieObjects: buildMovieObjects([
        { cmds: [asm.jumpTitle(imm(1))] },
        { cmds: [asm.set('move', reg(200), reg(100)), asm.playPl(imm(0))] },
        { cmds: reachable ? [asm.jumpObject(imm(3))] : [asm.playPl(imm(0))] },
        { cmds: [asm.playPl(imm(1)), asm.playPl(imm(0))] },
      ]),
      noOpen: true,
      log,
    });
  const savedPsrs = (): number[] => {
    const psrs = new RegisterFile().snapshot().psrs;
    psrs[4] = 1;
    return psrs;
  };
  const PARKED = { playing: { object: 3, pc: 0 }, suspended: null, rand: '987654321', nvTimer: null };

  it("a place read mid-playlist carries the program's position", async () => {
    const h = await indirectTitle(true);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1 });
    expect(place.program).toEqual({ playing: { object: 3, pc: 0 }, suspended: null, rand: expect.stringMatching(/^\d+$/), nvTimer: null });
  });

  it('resumes exactly with a saved position, reads the same position back, and the program goes on after the playlist', async () => {
    const logs: string[] = [];
    const h = await indirectTitle(true, (m) => logs.push(m));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 3e6, hdmv: { title: 1, psrs: savedPsrs(), gprs: { 100: 42 }, program: PARKED }, playback: null } });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    expect(times(h).at(-1)).toBeGreaterThanOrEqual(2.9e6);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1, gprs: { 100: 42 } });
    expect(place.program).toEqual(PARKED); // a second resume gets what the first was given
    expect(logs).toContain('Title 1 resumed at its saved position');
    await vi.waitFor(async () => {
      await h.play(50);
      expect(chapterIds(h)).toEqual(['00001', '00000']); // object 3's command after its PLAY_PL
    }, { timeout: 10_000 });
    expect((await readPlace(h)).program?.playing).toEqual({ object: 3, pc: 1 });
  });

  it('resumes by a search across the title’s jumps when the place has no position', async () => {
    const logs: string[] = [];
    const h = await indirectTitle(true, (m) => logs.push(m));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 1, psrs: savedPsrs(), gprs: { 100: 42 } }, playback: null } });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1, gprs: { 100: 42 } });
    expect(place.program?.playing).toEqual({ object: 3, pc: 0 });
    expect(logs).toContain('Title 1 resumed by search');
  });

  it("keeps an HDMV place's registers when its title is resumed by playing the playlist directly", async () => {
    const logs: string[] = [];
    const h = await indirectTitle(false, (m) => logs.push(m));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 1, psrs: savedPsrs(), gprs: { 100: 42 }, program: { ...PARKED, playing: { object: 9, pc: 0 } } }, playback: null } });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1, gprs: { 100: 42 } }); // the next save keeps the disc's registers
    expect('program' in place).toBe(false); // no program runs: nothing to say where it is
    expect(logs).toContain('Title 1 never plays playlist 00001: playing the playlist directly');
  });

  it("a place whose title never plays its playlist resumes under the program of a title that does", async () => {
    const logs: string[] = [];
    // title 1 plays 00001; title 2 plays only 00000, and the place says the playlist ran under it
    const h = await harness(CodingType.LPCM, {
      playlists: [{ id: '00000', clipIds: ['00001'], chapterEverySeconds: 1 }, { id: '00001', clipIds: ['00002'], chapterEverySeconds: 1 }],
      movieObjects: buildMovieObjects([
        { cmds: [asm.jumpTitle(imm(1))] },
        { cmds: [asm.playPl(imm(0))] },
        { cmds: [asm.playPl(imm(1)), asm.playPl(imm(0))] },
        { cmds: [asm.playPl(imm(0))] },
      ]),
      index: { firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 1 }, titles: [{ kind: 'hdmv', movieObjectId: 2 }, { kind: 'hdmv', movieObjectId: 3 }] },
      noOpen: true,
      log: (m) => logs.push(m),
    });
    const psrs = savedPsrs();
    psrs[4] = 2;
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 2, psrs, gprs: { 100: 42 } }, playback: null } });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    expect(times(h).at(-1)).toBeGreaterThanOrEqual(0.9e6);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1, gprs: { 100: 42 } }); // the place's registers, under the title found
    expect(place.program).toMatchObject({ playing: { object: 2, pc: 0 }, launched: true }); // the next save can be resumed exactly
    expect(logs).toContain("Title 2 never plays playlist 00001: it plays under title 1's program");
  });

  it('a playlist picked after a direct resume is not saved under the resumed title', async () => {
    const h = await indirectTitle(false);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 1, psrs: savedPsrs(), gprs: { 100: 42 } }, playback: null } });
    await untilPlaying(h);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001', '00000']);
    expect(await readPlace(h)).toMatchObject({ mode: 'none', title: null, gprs: null }); // a raw pick, as any other
  });

  it('the Top Menu key after a direct resume starts the top menu on the place’s registers', async () => {
    const h = await indirectTitle(false);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 1, psrs: savedPsrs(), gprs: { 100: 42 } }, playback: null } });
    await untilPlaying(h);
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(chapterIds(h)).toEqual(['00001', '00000']);
    }, { timeout: 5000 });
    const place = await readPlace(h);
    expect(place.mode).toBe('hdmv');
    expect(place.gprs).toMatchObject({ 100: 42, 200: 42 }); // the top menu's program saw the saved GPR 100
  });

  it('the Top Menu key starts the disc from First Play when its menu plays nothing without First Play’s variables', async () => {
    // First Play sets GPR 10 and goes to the menu; the menu plays only with it set; no title plays 00001
    const h = await harness(CodingType.LPCM, {
      playlists: [{ id: '00000', clipIds: ['00001'], chapterEverySeconds: 1 }, { id: '00001', clipIds: ['00002'], chapterEverySeconds: 1 }],
      movieObjects: buildMovieObjects([
        { cmds: [asm.set('move', reg(10), imm(1)), asm.jumpTitle(imm(0))] },
        { cmds: [asm.cmp('eq', reg(10), imm(1)), asm.playPl(imm(0))] },
        { cmds: [asm.playPl(imm(0))] },
      ]),
      noOpen: true,
    });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: null, playback: null } });
    await untilPlaying(h);
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(chapterIds(h)).toEqual(['00001', '00000']);
    }, { timeout: 5000 });
    expect(await readPlace(h)).toMatchObject({ mode: 'hdmv', title: 0, gprs: { 10: 1 } });
  });

  const launchStart = (timeUs = 1e6, playback: { psr1: number; psr2: number; psr3: number } | null = null) => ({ playlistId: '00001', timeUs, hdmv: null, playback });

  it('an open at a playlist with no title parks the program of the title that plays it', async () => {
    const logs: string[] = [];
    const h = await indirectTitle(true, (m) => logs.push(m));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: launchStart() });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    expect(times(h)[0]).toBeGreaterThanOrEqual(0.9e6);
    expect(startFailures(h)).toEqual([]);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1 });
    expect(place.program).toMatchObject({ playing: { object: 3, pc: 0 }, launched: true });
    expect(logs).toContain("Playlist 00001 plays under title 1's program");
  });

  it('the launched playlist ends in ended, and plays again after ended', async () => {
    const h = await indirectTitle(true);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: launchStart() });
    await untilPlaying(h);
    await stepUntil(h, () => lastState(h) === 'ended');
    expect(chapterIds(h)).toEqual(['00001']); // object 3's next command did not run
    expect((await readPlace(h)).program).toMatchObject({ playing: { object: 3, pc: 0 }, launched: true });
    await h.player.handle({ type: 'play' });
    await untilPlaying(h);
    await stepUntil(h, () => lastState(h) === 'ended');
    expect(chapterIds(h).every((id) => id === '00001')).toBe(true);
  });

  it('a place saved under a launched playlist resumes launched: its end is the player’s again', async () => {
    const h = await indirectTitle(true);
    const program = { playing: { object: 3, pc: 0 }, suspended: null, rand: '5', nvTimer: null, launched: true };
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: { title: 1, psrs: savedPsrs(), gprs: { 100: 42 }, program }, playback: null } });
    await untilPlaying(h);
    expect((await readPlace(h)).program).toEqual(program);
    await stepUntil(h, () => lastState(h) === 'ended');
    expect(chapterIds(h)).toEqual(['00001']);
  });

  it('Top Menu during a launched playlist runs the menu', async () => {
    const h = await indirectTitle(true);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: launchStart() });
    await untilPlaying(h);
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(chapterIds(h)).toEqual(['00001', '00000']);
    }, { timeout: 5000 });
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 0 });
    expect(place.program?.launched).toBeUndefined();
  });

  it('a menu’s RESUME returns to the launched playlist where it was, still launched', async () => {
    // the top menu only RESUMEs; title 1 plays 00001 with the resume intention, then 00000
    const h = await harness(CodingType.LPCM, {
      playlists: [{ id: '00000', clipIds: ['00001'], chapterEverySeconds: 1 }, { id: '00001', clipIds: ['00002'], chapterEverySeconds: 1 }],
      movieObjects: buildMovieObjects([{ cmds: [] }, { cmds: [asm.resume()] }, { cmds: [asm.playPl(imm(1)), asm.playPl(imm(0))], resumeIntention: true }]),
      noOpen: true,
    });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: launchStart(2e6) });
    await untilPlaying(h);
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(chapterIds(h)).toEqual(['00001', '00001']);
      expect(lastState(h)).toBe('playing');
    }, { timeout: 5000 });
    expect(times(h).at(-1)).toBeGreaterThanOrEqual(1.9e6);
    const place = await readPlace(h);
    expect(place).toMatchObject({ mode: 'hdmv', title: 1 });
    expect(place.program).toMatchObject({ playing: { object: 2, pc: 0 }, launched: true });
    await stepUntil(h, () => lastState(h) === 'ended');
    expect(chapterIds(h)).toEqual(['00001', '00001']);
  });

  const twoTracks = {
    audioStreams: [lpcmStream(0x1100, 4, { lang: 'jpn' }), lpcmStream(0x1101, 4, { lang: 'eng' })],
    pgStreams: [{ pid: 0x1200, lang: 'eng', units: [] }, { pid: 0x1201, lang: 'jpn', units: [] }],
    movieObjects: buildMovieObjects([{ cmds: [] }, { cmds: [] }, { cmds: [asm.playPl(imm(0))] }]),
    noOpen: true,
  };
  const selectedAudio = (h: Harness) => h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : []));

  it('a launched open carries the start point’s audio and subtitle into the program’s registers', async () => {
    const h = await harness(undefined, twoTracks);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00000', timeUs: 1e6, hdmv: null, playback: { psr1: 2, psr2: 0x80000002, psr3: 1 } } });
    await untilPlaying(h);
    expect(selectedAudio(h)).toEqual([2]);
    const subtitles = h.events.filter((e) => e.type === 'subtitles').at(-1);
    expect(subtitles?.type === 'subtitles' && subtitles.selected).toEqual({ pg: 2 });
    const place = await readPlace(h);
    expect(place.mode).toBe('hdmv');
    expect(place.psrs.slice(1, 4)).toEqual([2, 0x80000002, 1]);
  });

  it('a launched open with no saved streams starts on the preferred audio language, as direct playback does', async () => {
    const h = await harness(undefined, { ...twoTracks, playerSettings: { audioLanguage: 'eng' } });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00000', timeUs: 0, hdmv: null, playback: null } });
    await untilPlaying(h);
    expect(selectedAudio(h)).toEqual([2]);
    expect((await readPlace(h)).mode).toBe('hdmv');
  });

  it('an open at a playlist no title plays is direct, as before', async () => {
    const logs: string[] = [];
    const h = await indirectTitle(false, (m) => logs.push(m));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: launchStart() });
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00001']);
    expect(await readPlace(h)).toMatchObject({ mode: 'none', title: null, gprs: null });
    expect(logs).toContain("No title's program plays playlist 00001: playing it directly");
  });

  it('a playlist picked in the player stays a raw pick', async () => {
    const h = await indirectTitle(true);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: launchStart() });
    await untilPlaying(h);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
    await untilPlaying(h);
    expect(await readPlace(h)).toMatchObject({ mode: 'none', title: null, gprs: null });
  });

  it('the Top Menu key after a direct resume with no saved program starts the top menu', async () => {
    const h = await indirectTitle(false);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: null, playback: { psr1: 1, psr2: 0, psr3: 1 } } });
    await untilPlaying(h);
    await h.player.handle({ type: 'menuKey', key: 'topMenu' });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(chapterIds(h)).toEqual(['00001', '00000']);
    }, { timeout: 5000 });
    expect((await readPlace(h)).mode).toBe('hdmv');
  });

  it("opens a DVD straight into a title at a time, with the DVD's registers", async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc-dvd') }, start: { playlistId: 'T01', timeUs: 2e6, hdmv: null, playback: { psr1: 2, psr2: 0, psr3: 1 } } });
    await untilPlaying(h);
    await h.play(300);
    expect(startFailures(h)).toEqual([]);
    expect(chapterIds(h)).toEqual(['T01']);
    expect(times(h)[0]).toBeGreaterThanOrEqual(1.9e6);
    expect(await readPlace(h)).toMatchObject({ mode: 'dvd', title: null, gprs: null });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc-dvd') }, start: { playlistId: '00000', timeUs: 0, hdmv: null, playback: null } });
    expect(startFailures(h)).toEqual(['no-playlist']);
  });

  it('reports a start playlist the disc lacks, and a time past the end', async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc1') }, start: { playlistId: '00042', timeUs: 0, hdmv: null, playback: null } });
    expect(startFailures(h)).toEqual(['no-playlist']);
    expect(chapterIds(h)).toEqual([]);
    expect(lastState(h)).toBe('idle');

    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc1') }, start: { playlistId: '00000', timeUs: 1e12, hdmv: null, playback: null } });
    expect(startFailures(h)).toEqual(['no-playlist', 'past-end']);
    await untilPlaying(h);
    expect(chapterIds(h)).toEqual(['00000']);
    expect(times(h)[0]).toBeLessThan(1e6); // from the beginning
  });

  it('reads the place: mode, title, registers', async () => {
    const h = await harness(undefined, { noOpen: true });
    expect(await readPlace(h)).toEqual({ type: 'placeState', mode: 'none', title: null, psrs: [], gprs: null }); // no disc
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc1') } });
    const none = await readPlace(h);
    expect(none).toMatchObject({ mode: 'none', title: null, gprs: null });
    expect(none.psrs).toHaveLength(128);
    // disc-vm's First Play sets registers, then plays 00000 and jumps to title 1
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc-vm') } });
    await vi.waitFor(async () => {
      await h.play(20);
      expect((await readPlace(h)).title).toBe(1);
    }, { timeout: 5000 });
    const hdmv = await readPlace(h);
    expect(hdmv.mode).toBe('hdmv');
    expect(hdmv.gprs).toMatchObject({ 0: 7, 1: 2 });
    expect(hdmv.psrs[4]).toBe(1);
    // the BD-J case is in player-bdj.test.ts (it needs a BD-J worker)
  });

  it('plays directly with the saved audio stream (PSR1) and PG stream (PSR2)', async () => {
    const audioStreams = [lpcmStream(0x1100, 4, { lang: 'jpn' }), lpcmStream(0x1101, 4, { lang: 'eng' })];
    const h = await harness(undefined, { audioStreams, pgStreams: [{ pid: 0x1200, lang: 'eng', units: [] }, { pid: 0x1201, lang: 'jpn', units: [] }], noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00000', timeUs: 1e6, hdmv: null, playback: { psr1: 2, psr2: 0x80000002, psr3: 1 } } });
    await untilPlaying(h);
    expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : []))).toEqual([2]);
    const subtitles = h.events.filter((e) => e.type === 'subtitles').at(-1);
    expect(subtitles?.type === 'subtitles' && subtitles.selected).toEqual({ pg: 2 });
    const place = await readPlace(h);
    expect(place.psrs.slice(1, 4)).toEqual([2, 0x80000002, 1]);
  });

  it('an HDMV resume whose playlist fails to open, and whose program then ends, leaves the player idle', async () => {
    const h = await harness(CodingType.LPCM, {
      playlists: [{ id: '00000', clipIds: ['00001'], chapterEverySeconds: 1 }, { id: '00001', clipIds: ['00002'], chapterEverySeconds: 1 }],
      movieObjects: buildMovieObjects([{ cmds: [] }, { cmds: [] }, { cmds: [asm.playPl(imm(1))] }]),
      dropFiles: ['BDMV/STREAM/00002.m2ts'],
      noOpen: true,
    });
    const psrs = new RegisterFile().snapshot().psrs;
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 0, hdmv: { title: 1, psrs, gprs: {} }, playback: null } });
    await vi.waitFor(async () => {
      await h.play(20);
      expect(h.events.some((e) => e.type === 'error')).toBe(true); // the missing clip
      expect(lastState(h)).toBe('idle');
    }, { timeout: 5000 });
    expect(chapterIds(h)).toEqual([]);
  });

  it('a later open drops an open at a place: only the second disc emits titles, and nothing plays', async () => {
    const h = await harness(undefined, { noOpen: true });
    const first = h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc1') }, start: { playlistId: '00001', timeUs: 1e6, hdmv: null, playback: null } });
    const second = h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc3') } });
    await first;
    await second;
    const titles = h.events.flatMap((e) => (e.type === 'titles' ? [e.playlists.map((p) => p.id)] : []));
    expect(titles).toEqual([['00000']]);
    expect(chapterIds(h)).toEqual([]);
    expect(startFailures(h)).toEqual([]);
  });

  it('drops a superseded open: only the second disc emits titles', async () => {
    const h = await harness(undefined, { noOpen: true });
    const first = h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc1') } });
    const second = h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc3') } });
    await first;
    await second;
    const titles = h.events.flatMap((e) => (e.type === 'titles' ? [e.playlists.map((p) => p.id)] : []));
    expect(titles).toEqual([['00000']]); // disc3's only playlist; disc1 has 00000 and 00001
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  });
});

describe("Player switching a NAS disc's quality level (setLevel)", () => {
  const LEVEL_QUERY = 'level=h264-1080&audio=1';
  /** Two versions of disc d1 behind one NAS: the original, and a level's (files requests carrying `level=`). */
  function levelNas(original: Map<string, Uint8Array<ArrayBuffer>>, level: Map<string, Uint8Array<ArrayBuffer>>) {
    const a = fakeNas(original);
    const b = fakeNas(level);
    const urls: string[] = [];
    const routed = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      return (new URL(String(input)).searchParams.has('level') ? b : a).fetch(input, init);
    }) as typeof globalThis.fetch;
    const levelSpec: RemoteDiscSpec = { ...b.spec, query: LEVEL_QUERY, original: a.spec.manifest };
    return { nas: { ...a, fetch: routed }, urls, levelSpec };
  }
  function disc(o: { videoCodingType?: number; audioStreams?: SyntheticAudioStream[]; clipSeconds?: number } = {}) {
    const clip = (id: string, seconds: number) => ({ ...syntheticClip(id, seconds, { audioStreams: o.audioStreams }), ...(o.videoCodingType ? { videoCodingType: o.videoCodingType } : {}) });
    return buildSyntheticDisc({
      clips: [clip('00001', o.clipSeconds ?? 10), clip('00002', 4)],
      playlists: [{ id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 2, videoCodingType: o.videoCodingType }],
    });
  }
  const times = (events: readonly EngineEvent[]) => events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : []));

  it('setLevel reads the new version and restarts the playlist at the current time', async () => {
    const files = disc();
    const lv = levelNas(files, disc());
    const h = await harness(undefined, { remote: () => lv.nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(3000);
    const at = times(h.events).at(-1)!;
    expect(at).toBeGreaterThan(2_000_000);
    const before = h.events.length;
    await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
    const after = h.events.slice(before);
    expect(after).toContainEqual({ type: 'levelChanged', ok: true });
    expect(after).toContainEqual(expect.objectContaining({ type: 'chapters', playlistId: '00000' }));
    expect(Math.abs(times(after)[0]! - at)).toBeLessThan(300_000);
    await untilPlaying(h);
    await h.play(500);
    expect(lv.urls.at(-1)).toContain(LEVEL_QUERY);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it('setLevel keeps a paused disc paused at its time', async () => {
    const lv = levelNas(disc(), disc());
    const h = await harness(undefined, { remote: () => lv.nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(2000);
    await h.player.handle({ type: 'pause' });
    const at = times(h.events).at(-1)!;
    await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
    await h.play(300);
    expect(h.events).toContainEqual({ type: 'levelChanged', ok: true });
    expect(lastState(h)).toBe('paused');
    expect(Math.abs(times(h.events).at(-1)! - at)).toBeLessThan(300_000);
  }, 30_000);

  it('setLevel on a no-picture playlist starts the picture on the new version', async () => {
    const lv = levelNas(disc({ videoCodingType: CodingType.MPEG2_VIDEO }), disc());
    const h = await harness(undefined, { remote: () => lv.nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'unsupported', kind: 'video', noPicture: true }));
    expect(h.drawn).toEqual([]);
    await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
    expect(h.events).toContainEqual({ type: 'noticeCleared', code: 'no-picture' });
    await untilPlaying(h);
    await h.play(500);
    expect(decoders.at(-1)?.state).toBe('configured');
    expect(h.drawn.length).toBeGreaterThan(3);
  }, 30_000);

  it("setLevel under an HDMV program: the program's playlist goes on at its time, and the program is not restarted", async () => {
    const program = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const withProgram = (files: Map<string, Uint8Array<ArrayBuffer>>) => files.set('BDMV/MovieObject.bdmv', program);
    const lv = levelNas(withProgram(disc()), withProgram(disc()));
    const h = await harness(undefined, { remote: () => lv.nas });
    await untilPlaying(h);
    await h.play(2000);
    const at = times(h.events).at(-1)!;
    const before = h.events.length;
    await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
    await untilPlaying(h);
    await h.play(300);
    const after = h.events.slice(before);
    expect(after).toContainEqual({ type: 'levelChanged', ok: true });
    expect(after.filter((e) => e.type === 'chapters').map((e) => e.type === 'chapters' && e.playlistId)).toEqual(['00000']);
    expect(Math.abs(times(after)[0]! - at)).toBeLessThan(300_000);
    expect(times(after).at(-1)!).toBeGreaterThan(at);
  }, 30_000);

  for (const order of ['during the switch', 'before the switch, still loading'] as const) {
    it(`a program's playlist started ${order} plays on the new version, with no error`, async () => {
      const two = () =>
        buildSyntheticDisc({
          clips: [syntheticClip('00001', 6), syntheticClip('00002', 4)],
          playlists: [
            { id: '00000', clipIds: ['00001'], chapterEverySeconds: 2 },
            { id: '00001', clipIds: ['00002'], chapterEverySeconds: 2 },
          ],
        });
      const lv = levelNas(two(), two());
      const h = await harness(undefined, { remote: () => lv.nas });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      const port = h.player.bdjPort();
      const before = h.events.length;
      let started: Promise<boolean>;
      let switching: Promise<void>;
      if (order === 'during the switch') {
        switching = h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
        await Promise.resolve();
        started = port.playPlaylist('00001', {});
      } else {
        started = port.playPlaylist('00001', {});
        switching = h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
      }
      await switching;
      expect(await started).toBe(true);
      await h.play(300);
      const after = h.events.slice(before);
      expect(after.filter((e) => e.type === 'error')).toEqual([]);
      expect(after).toContainEqual({ type: 'levelChanged', ok: true });
      expect(after.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : [])).at(-1)).toBe('00001');
      expect(lastState(h)).toBe('paused'); // a BD-J playlist opens paused until Java starts it
      expect(lv.urls.some((u) => u.includes('/STREAM/00002.M2TS') && u.includes(LEVEL_QUERY))).toBe(true);
    }, 30_000);
  }

  it('a stale program open still loading does not stop the restart of the playlist that took over', async () => {
    const two = () =>
      buildSyntheticDisc({
        clips: [syntheticClip('00001', 6), syntheticClip('00002', 4)],
        playlists: [
          { id: '00000', clipIds: ['00001'], chapterEverySeconds: 2 },
          { id: '00001', clipIds: ['00002'], chapterEverySeconds: 2 },
        ],
      });
    const lv = levelNas(two(), two());
    // the old version's reads of X's clip stall (a NAS stall) until they are aborted
    const stalls: string[] = [];
    const stalled = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/STREAM/00002.M2TS') && !String(input).includes('level=')) {
        stalls.push(String(input));
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
      }
      return lv.nas.fetch(input, init);
    }) as typeof fetch;
    const h = await harness(undefined, { remote: () => ({ ...lv.nas, fetch: stalled }) });
    const port = h.player.bdjPort();
    const x = port.playPlaylist('00001', {}); // X: stale once Y starts, its read in flight
    await vi.waitFor(() => expect(stalls.length).toBeGreaterThan(0));
    expect(await port.playPlaylist('00000', {})).toBe(true); // Y
    port.setRate(1);
    await untilPlaying(h);
    await h.play(500);
    const before = h.events.length;
    await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
    expect(await x).toBe(true);
    const after = h.events.slice(before);
    expect(after).toContainEqual({ type: 'levelChanged', ok: true });
    expect(after.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : []))).toEqual(['00000']);
    await untilPlaying(h);
    const drawn = h.drawn.length;
    await h.play(500);
    expect(h.drawn.length).toBeGreaterThan(drawn + 3);
    expect(h.events.slice(before).filter((e) => e.type === 'error')).toEqual([]);
    expect(lv.urls.at(-1)).toContain(LEVEL_QUERY);
  }, 30_000);

  it('setLevel over the WebRTC route keeps reading through the open disc\'s port', async () => {
    const lv = levelNas(disc(), disc());
    const { port1, port2 } = new MessageChannel();
    const stop = serveFetch(port1, lv.nas.fetch);
    const ownFetch = vi.fn(async () => {
      throw new TypeError('the engine fetched directly');
    });
    try {
      const h = await harness(undefined, { remote: () => ({ ...lv.nas, spec: { ...lv.nas.spec, fetchPort: port2 }, fetch: ownFetch as unknown as typeof fetch }) });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
      expect(h.events).toContainEqual({ type: 'levelChanged', ok: true });
      await untilPlaying(h);
      await h.play(300);
      expect(lv.urls.at(-1)).toContain(LEVEL_QUERY);
      expect(ownFetch).not.toHaveBeenCalled();
      expect(h.events.filter((e) => e.type === 'fetchPortClosed')).toEqual([]);
    } finally {
      stop();
      port1.close();
    }
  }, 30_000);

  it('a version that fails to open leaves the disc closed with its error, and answers levelChanged ok: false', async () => {
    const lv = levelNas(disc(), disc());
    const h = await harness(undefined, { remote: () => lv.nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const manifest = { ...lv.levelSpec.manifest, inline: {}, files: lv.levelSpec.manifest.files.filter((f) => !f.path.endsWith('INDEX.BDMV')) };
    const before = h.events.length;
    await h.player.handle({ type: 'setLevel', disc: { ...lv.levelSpec, manifest } });
    const after = h.events.slice(before);
    expect(after.filter((e) => e.type === 'levelChanged')).toEqual([{ type: 'levelChanged', ok: false, message: expect.any(String) }]);
    expect(after).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(lastState(h)).toBe('error');
  }, 30_000);

  it('clears the old version\'s "Waiting for the NAS drive…" notice', async () => {
    const lv = levelNas(disc(), disc());
    let hold = false;
    const held = (async (input: string | URL | Request, init?: RequestInit) => {
      if (hold && String(input).includes('/STREAM/') && !String(input).includes('level=')) {
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
      }
      return lv.nas.fetch(input, init);
    }) as typeof fetch;
    const h = await harness(undefined, { remote: () => ({ ...lv.nas, fetch: held }), remoteLimits: { chunkBytes: 64 * 1024, readAheadBytes: 128 * 1024 } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    hold = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await h.player.handle({ type: 'seek', timeUs: 9_000_000 });
      await vi.advanceTimersByTimeAsync(3_500);
      expect(h.events).toContainEqual({ type: 'notice', code: 'nas-waiting', message: 'Waiting for the NAS drive…' });
      const before = h.events.length;
      await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
      expect(h.events.slice(before)).toContainEqual({ type: 'noticeCleared', code: 'nas-waiting' });
      expect(h.events.slice(before)).toContainEqual({ type: 'levelChanged', ok: true });
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('setLevel refuses another disc', async () => {
    const lv = levelNas(disc(), disc());
    const h = await harness(undefined, { remote: () => lv.nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const other: RemoteDiscSpec = { ...lv.levelSpec, manifest: { ...lv.levelSpec.manifest, discId: 'd2' } };
    await h.player.handle({ type: 'setLevel', disc: other });
    expect(h.events).toContainEqual({ type: 'levelChanged', ok: false, message: 'Another disc is open.' });
    await h.play(300);
    expect(lastState(h)).toBe('playing');
    expect(lv.urls.some((u) => u.includes('level='))).toBe(false);
  }, 30_000);

  it("a switch back to the original under an HDMV program keeps the audio heard at the level, and sets PSR1 to it", async () => {
    const program = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const three = [lpcmStream(0x1100, 10), lpcmStream(0x1101, 10), lpcmStream(0x1102, 10)];
    const lv = levelNas(disc({ audioStreams: three }).set('BDMV/MovieObject.bdmv', program), disc({ audioStreams: [lpcmStream(0x1100, 10)] }).set('BDMV/MovieObject.bdmv', program));
    const h = await harness(undefined, { remote: () => lv.nas });
    await untilPlaying(h);
    // at the level with the original's track 2 (the level's only track)
    await h.player.handle({ type: 'setLevel', disc: { ...lv.levelSpec, query: 'level=h264-1080&audio=2' } });
    await untilPlaying(h);
    const before = h.events.length;
    await h.player.handle({ type: 'setLevel', disc: { ...lv.nas.spec, original: lv.nas.spec.manifest }, audio: 2 });
    await untilPlaying(h);
    await h.play(300);
    const after = h.events.slice(before);
    expect(after).toContainEqual({ type: 'levelChanged', ok: true });
    expect(after.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(2);
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place?.type === 'placeState' && place.psrs[1]! & 0xfff).toBe(2);
    expect(h.events.slice(before).filter((e) => e.type === 'error')).toEqual([]);
  }, 30_000);

  it('a switch during a time still at the end of a play item reports the end to the HDMV program once', async () => {
    const program = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const stillDisc = () =>
      buildSyntheticDisc({
        clips: [syntheticClip('00001', 3), syntheticClip('00002', 4)],
        playlists: [{ id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 2, stills: { 0: { mode: 1, time: 2 } } }],
      }).set('BDMV/MovieObject.bdmv', program);
    const lv = levelNas(stillDisc(), stillDisc());
    const ended = vi.spyOn(Navigator.prototype, 'playItemEnded');
    try {
      const h = await harness(undefined, { remote: () => lv.nas });
      await untilPlaying(h);
      await h.play(3500); // into the still at the end of item 0
      expect(ended.mock.calls.filter(([i]) => i === 0)).toHaveLength(1);
      await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
      expect(h.events).toContainEqual({ type: 'levelChanged', ok: true });
      await h.play(5000); // the still's 2 s run out, on into item 1
      expect(ended.mock.calls.filter(([i]) => i === 0)).toHaveLength(1);
      expect(lastTelemetry(h)?.clockUs).toBeGreaterThan(3_500_000);
    } finally {
      ended.mockRestore();
    }
  }, 30_000);

  it('asks the page once to switch the level audio for a track the level does not carry', async () => {
    const three = [lpcmStream(0x1100, 10), lpcmStream(0x1101, 10), lpcmStream(0x1102, 10)];
    const lv = levelNas(disc({ audioStreams: three }), disc({ audioStreams: [lpcmStream(0x1100, 10)] }));
    const h = await harness(undefined, { remote: () => lv.nas });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'setLevel', disc: lv.levelSpec });
    await untilPlaying(h);
    const tracks = h.events.flatMap((e) => (e.type === 'tracks' ? [e] : [])).at(-1)!;
    expect(tracks.audio.map((t) => t.index)).toEqual([1]);
    const before = h.events.length;
    await h.player.handle({ type: 'selectAudio', index: 3 });
    await h.player.handle({ type: 'selectAudio', index: 3 });
    await h.player.handle({ type: 'selectAudio', index: 1 }); // the stream the level carries: nothing to ask
    await h.play(200);
    const after = h.events.slice(before);
    expect(after.filter((e) => e.type === 'tracks' || e.type === 'error')).toEqual([]);
    expect(after.filter((e) => e.type === 'levelAudioWanted')).toEqual([{ type: 'levelAudioWanted', stream: 3 }]);
    expect(lastState(h)).toBe('playing');
  }, 30_000);

  it("an HDMV program's PSR1 keeps the original's numbering at a level, and a stream the level lacks is asked for", async () => {
    // First Play sets PSR1 to 3 and plays the playlist
    const program = buildMovieObjects([{ cmds: [asm.setStream(imm(0x80030000), imm(0)), asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const three = [lpcmStream(0x1100, 10), lpcmStream(0x1101, 10), lpcmStream(0x1102, 10)];
    const lv = levelNas(disc({ audioStreams: three }).set('BDMV/MovieObject.bdmv', program), disc({ audioStreams: [lpcmStream(0x1100, 10)] }).set('BDMV/MovieObject.bdmv', program));
    // opened at the level carrying the original's stream 2
    const h = await harness(undefined, { remote: () => ({ ...lv.nas, spec: { ...lv.levelSpec, query: 'level=h264-1080&audio=2' } }) });
    await untilPlaying(h);
    await h.play(300);
    expect(h.events.filter((e) => e.type === 'levelAudioWanted')).toEqual([{ type: 'levelAudioWanted', stream: 3 }]);
    expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(1);
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place?.type === 'placeState' && place.psrs[1]! & 0xfff).toBe(3); // not clamped to the level's one stream
    // the page switches the level's audio to 3: PSR1 stays 3 and nothing more is asked
    const before = h.events.length;
    await h.player.handle({ type: 'setLevel', disc: { ...lv.levelSpec, query: 'level=h264-1080&audio=3' } });
    await untilPlaying(h);
    await h.play(300);
    const after = h.events.slice(before);
    expect(after).toContainEqual({ type: 'levelChanged', ok: true });
    expect(after.filter((e) => e.type === 'levelAudioWanted' || e.type === 'error')).toEqual([]);
    await h.player.handle({ type: 'readPlace' });
    const again = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(again?.type === 'placeState' && again.psrs[1]! & 0xfff).toBe(3);
  }, 30_000);

  it("opened at a level, the program's PSR1 starts at the level's stream, so its language default asks for no switch", async () => {
    const program = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const three = [lpcmStream(0x1100, 10), lpcmStream(0x1101, 10), lpcmStream(0x1102, 10)];
    const lv = levelNas(disc({ audioStreams: three }).set('BDMV/MovieObject.bdmv', program), disc({ audioStreams: [lpcmStream(0x1100, 10)] }).set('BDMV/MovieObject.bdmv', program));
    const h = await harness(undefined, { remote: () => ({ ...lv.nas, spec: { ...lv.levelSpec, query: 'level=h264-1080&audio=2' } }) });
    await untilPlaying(h);
    await h.play(300);
    expect(h.events.filter((e) => e.type === 'levelAudioWanted')).toEqual([]);
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place?.type === 'placeState' && place.psrs[1]! & 0xfff).toBe(2);
  }, 30_000);

  it("opened at a level straight at a playlist, the program behind it keeps PSR1 at the level's stream", async () => {
    const program = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const three = [lpcmStream(0x1100, 10), lpcmStream(0x1101, 10), lpcmStream(0x1102, 10)];
    const lv = levelNas(disc({ audioStreams: three }).set('BDMV/MovieObject.bdmv', program), disc({ audioStreams: [lpcmStream(0x1100, 10)] }).set('BDMV/MovieObject.bdmv', program));
    const spec = { ...lv.levelSpec, query: 'level=h264-1080&audio=2' };
    const h = await harness(undefined, { remote: () => ({ ...lv.nas, spec }), noOpen: true });
    // the place's PSR1 names another stream of the original: the level's own stream plays, and nothing is asked
    await h.player.handle({ type: 'open', disc: spec, start: { playlistId: '00000', timeUs: 1e6, hdmv: null, playback: { psr1: 3, psr2: 0, psr3: 1 } } });
    await untilPlaying(h);
    await h.play(300);
    expect(h.events.filter((e) => e.type === 'levelAudioWanted')).toEqual([]);
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place?.type === 'placeState' && place.mode).toBe('hdmv');
    expect(place?.type === 'placeState' && place.psrs[1]! & 0xfff).toBe(2);
  }, 30_000);

  it("a level switch with the Audio menu's pick sets the program's PSR1 to it", async () => {
    const program = buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, { cmds: [] }, { cmds: [] }]);
    const three = [lpcmStream(0x1100, 10), lpcmStream(0x1101, 10), lpcmStream(0x1102, 10)];
    const lv = levelNas(disc({ audioStreams: three }).set('BDMV/MovieObject.bdmv', program), disc({ audioStreams: [lpcmStream(0x1100, 10)] }).set('BDMV/MovieObject.bdmv', program));
    const h = await harness(undefined, { remote: () => lv.nas });
    await untilPlaying(h);
    await h.player.handle({ type: 'setLevel', disc: { ...lv.levelSpec, query: 'level=h264-1080&audio=2' } });
    await untilPlaying(h);
    await h.play(300);
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place?.type === 'placeState' && place.psrs[1]! & 0xfff).toBe(2);
    expect(h.events.filter((e) => e.type === 'levelAudioWanted')).toEqual([]);
  }, 30_000);
});

describe('Player with interlaced video (deinterlacing)', () => {
  const COMBED: FrameMetrics = { combWoven: 0.2, combMatchPrev: 0.2, combMatchNext: 0.2, diffPrev: 0.1, motionTff: 0, motionBff: 0 };
  const W = 64;
  const H = 36;
  /** Units the interlaced decoders were given. */
  const decoded = { count: 0 };

  /** WebCodecs whose frames have I420 planes (as an interlaced stream's are copied out), output at once on decode. */
  const interlacedApi: VideoCodecApi = {
    create: (init) => {
      const dec: VideoDecoderLike = {
        state: 'unconfigured',
        decodeQueueSize: 0,
        configure() {
          (dec as { state: CodecState }).state = 'configured';
        },
        decode(chunk) {
          const { timestamp } = chunk as unknown as EncodedVideoChunkInit;
          decoded.count++;
          const size = W * H * 1.5;
          init.output({
            timestamp,
            duration: 41_708,
            format: 'I420',
            codedWidth: W,
            codedHeight: H,
            displayWidth: W,
            displayHeight: H,
            visibleRect: { width: W, height: H },
            colorSpace: { matrix: 'bt709' },
            allocationSize: () => size,
            copyTo: async (buf: Uint8Array) => {
              buf.fill(timestamp % 251, 0, size);
              new DataView(buf.buffer, buf.byteOffset).setFloat64(0, timestamp); // the frame's id, for the fake backend
              return [{ offset: 0, stride: W }, { offset: W * H, stride: W / 2 }, { offset: W * H * 1.25, stride: W / 2 }];
            },
            close: () => undefined,
          } as unknown as VideoFrame);
        },
        async flush() {},
        reset() {
          (dec as { state: CodecState }).state = 'unconfigured';
        },
        close() {
          (dec as { state: CodecState }).state = 'closed';
        },
      };
      return dec;
    },
    isConfigSupported: async (config) => ({ supported: true, config }),
    makeChunk: (init) => init as unknown as EncodedVideoChunk,
  };

  /** A deinterlace backend that records uploads and the ops it draws; measurements answer at once unless `deferred`. */
  /**
   * A deinterlace backend that records uploads and what it draws (each slot's frame known by the timestamp the fake
   * decoder wrote into its planes). Measurements answer COMBED at once, or `metrics` of the frames' timestamps, or wait
   * in `pending` when `deferred`.
   */
  function fakeDeinterlace(opts: { deferred?: boolean; failRenderAfter?: number; metrics?: (prev: number | null, cur: number, next: number | null) => FrameMetrics } = {}) {
    const made: Array<{ width: number; height: number; ringSize: number }> = [];
    const uploads: number[] = [];
    /** Each upload's pixel format. */
    const formats: string[] = [];
    const ops: PictureOp[] = [];
    /** The timestamp of the frame each slot holds. */
    const slotTs: number[] = [];
    /** Each draw: the op and the timestamps of the frames it reads. */
    const draws: Array<{ op: PictureOp; cur: number; prev: number | null; next: number | null }> = [];
    const pending: Array<(m: FrameMetrics) => void> = [];
    const canvas = { width: W, height: H, transferToImageBitmap: () => ({ width: W, height: H, close: () => undefined }) } as unknown as OffscreenCanvas;
    const ts = (slot: number | null): number | null => (slot === null ? null : slotTs[slot]!);
    const backend: DeinterlaceBackend = {
      upload: (slot, planes) => {
        uploads.push(slot);
        formats.push(planes.format);
        slotTs[slot] = new DataView(planes.data.buffer, planes.data.byteOffset).getFloat64(0);
      },
      measure: (prev, cur, next) => {
        const answer = opts.metrics ? opts.metrics(ts(prev), slotTs[cur]!, ts(next)) : COMBED;
        return new Promise<FrameMetrics>((resolve) => {
          if (opts.deferred) pending.push(resolve);
          else resolve(answer);
        });
      },
      render: (op, slots) => {
        if (opts.failRenderAfter !== undefined && ops.length >= opts.failRenderAfter) throw new Error('context lost');
        ops.push(op);
        draws.push({ op, cur: slotTs[slots.cur]!, prev: ts(slots.prev), next: ts(slots.next) });
        return canvas;
      },
      gpuMs: null,
      dispose: () => undefined,
    };
    const factory: NonNullable<PlayerDeps['createDeinterlaceBackend']> = (width, height, ringSize) => {
      made.push({ width, height, ringSize });
      return backend;
    };
    return { factory, made, uploads, formats, ops, slotTs, draws, pending };
  }

  const presenterSize = (h: Harness): number => (h.player as unknown as { presenter: { size: number } }).presenter.size;

  it("an interlaced playlist's frames go to the deinterlacer, a progressive one's to the presenter", async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(fake.uploads.length).toBeGreaterThan(10);
    expect(h.drawnPictures.length).toBeGreaterThan(10);
    expect(h.drawn).toEqual([]);
    expect(h.player.deinterlaceState.woven).toBeNull();
    expect(h.player.deinterlaceState.stats?.mode).toBe('video');

    const progressive = fakeDeinterlace();
    const p = await harness(CodingType.LPCM, { videoCodecApi: interlacedApi, createDeinterlaceBackend: progressive.factory });
    await p.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(p);
    await p.play(500);
    expect(progressive.made).toEqual([]);
    expect(p.drawnPictures).toEqual([]);
    expect(p.drawn.length).toBeGreaterThan(10);
  });

  it('decode-ahead waits for free ring slots', async () => {
    // measurements never come back: the ring fills with frames waiting for them and nothing frees a slot
    const fake = fakeDeinterlace({ deferred: true });
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    decoded.count = 0;
    await h.play(500);
    expect(fake.uploads).toHaveLength(12);
    await h.play(500);
    expect(fake.uploads).toHaveLength(12);
    // no frame was decoded beyond what the ring holds (none waits parked for a slot)
    expect(decoded.count).toBe(12);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
    expect(h.player.deinterlaceState.woven).toBeNull();
  });

  it('a seek restarts the detector', async () => {
    const rendered: number[] = [];
    const original = Deinterlacer.prototype.render;
    const resetSpy = vi.spyOn(Deinterlacer.prototype, 'reset');
    const drawSpy = vi.spyOn(Deinterlacer.prototype, 'render').mockImplementation(function (this: Deinterlacer, picture: Picture) {
      rendered.push(picture.timestamp);
      return original.call(this, picture);
    });
    try {
      const fake = fakeDeinterlace();
      const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.play(300);
      expect(rendered.some((t) => t < 1_000_000)).toBe(true);
      const resets = resetSpy.mock.calls.length;
      rendered.length = 0;
      await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
      expect(resetSpy.mock.calls.length).toBeGreaterThan(resets);
      await untilPlaying(h);
      await h.play(300);
      expect(rendered.length).toBeGreaterThan(5);
      expect(rendered.every((t) => t >= 3_000_000 - 1_000)).toBe(true);
    } finally {
      resetSpy.mockRestore();
      drawSpy.mockRestore();
    }
  });

  it('pause keeps the picture on screen as it was shown, never another op (a frozen interpolated picture has no comb)', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.player.deinterlaceState.stats?.mode).toBe('video');
    expect(fake.ops.some((op) => op.kind === 'interpolate')).toBe(true);
    await h.player.handle({ type: 'pause' });
    const before = fake.ops.length;
    const shown = fake.ops.at(-1)!;
    const shownBefore = h.drawnPictures.length;
    await h.play(400);
    expect(fake.ops).toHaveLength(before); // nothing is drawn again from the GPU
    expect(fake.ops.at(-1)).toBe(shown);
    expect(shown.kind).toBe('interpolate');
    expect(h.drawnPictures.length).toBe(shownBefore); // and the picture on screen stays as it is
  });

  it('constrained profile keeps 2 pictures queued', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory }, 'constrained');
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(fake.made.every((m) => m.ringSize === 10)).toBe(true);
    await h.play(200);
    expect(h.player.deinterlaceState.stats?.mode).toBe('video');
    let least = Infinity;
    for (let i = 0; i < 150; i++) {
      await h.play(STEP_MS);
      least = Math.min(least, presenterSize(h));
    }
    expect(lastState(h)).toBe('playing');
    expect(least).toBeGreaterThanOrEqual(2);
  });

  it('setting off draws woven frames', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.setDeinterlace('off');
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(fake.made).toEqual([]);
    expect(h.drawnPictures).toEqual([]);
    expect(h.drawn.length).toBeGreaterThan(10);
    expect(h.player.deinterlaceState.woven).toBe(WOVEN_OFF);
  });

  it('the setDeinterlace command and telemetry: stats while deinterlacing, the reason when woven, null for progressive', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'setDeinterlace', mode: 'off' });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1100);
    expect(lastTelemetry(h)?.deinterlace).toEqual({ setting: 'off', stats: null, woven: WOVEN_OFF, cpu: null, cpuStep: null });
    await h.player.handle({ type: 'setDeinterlace', mode: 'auto' });
    await untilPlaying(h);
    await h.play(1100);
    expect(lastTelemetry(h)?.deinterlace).toMatchObject({ setting: 'auto', woven: null, stats: { mode: 'video', fallback: false, frameRate: false } });

    const progressive = await harness(CodingType.LPCM, {});
    await progressive.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(progressive);
    await progressive.play(1100);
    expect(lastTelemetry(progressive)?.deinterlace).toBeNull();
  });

  it('presents every field-rate picture once against an audio clock that moves every 21.3 ms', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, clipExtra: { frameTicks: 3003, videoRate: 4 }, clipSeconds: 8, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    // a 60 Hz display, and Chrome's audio callbacks of 1024 frames at 48 kHz
    const stepped = { tickMs: 1000 / 60, audioStepMs: 1024 / 48 };
    await h.playStepped(1000, stepped);
    const presenter = (h.player as unknown as { presenter: { presented: number; dropped: number } }).presenter;
    const [presented, dropped] = [presenter.presented, presenter.dropped];
    await h.playStepped(3000, stepped);
    expect(h.player.deinterlaceState.stats).toMatchObject({ mode: 'video', frameRate: false });
    expect(presenter.dropped - dropped).toBe(0);
    // 59.94 pictures a second
    expect(presenter.presented - presented).toBeGreaterThanOrEqual(175);
  });

  it('while paused or held the presenter picks by the stopped clock without holding a just-due picture back', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, clipExtra: { frameTicks: 3003, videoRate: 4 }, clipSeconds: 8, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.playStepped(500, { tickMs: 1000 / 60, audioStepMs: 1024 / 48 });
    const select = vi.spyOn(VideoPresenter.prototype, 'select');
    try {
      await h.playStepped(200, { tickMs: 1000 / 60, audioStepMs: 1024 / 48 });
      expect(select.mock.calls.every(([, running]) => running !== false)).toBe(true);
      select.mockClear();
      await h.player.handle({ type: 'pause' });
      await h.play(200);
      expect(select.mock.calls.length).toBeGreaterThan(5);
      expect(select.mock.calls.every(([, running]) => running === false)).toBe(true);
    } finally {
      select.mockRestore();
    }
  });

  it('a device whose ticks stay slow with the cheap path on steps video down to frame rate, and telemetry says so', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory, clipSeconds: 40 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1100);
    expect(lastTelemetry(h)?.deinterlace?.stats).toMatchObject({ mode: 'video', fallback: false, frameRate: false });
    // the display ticks every fourth step (about 53 ms): the device can't keep up, with the cheap path on or not
    const slowTicks = async (ms: number): Promise<void> => {
      for (let t = 0; t < ms; t += 4 * STEP_MS) {
        await h.play(3 * STEP_MS - 1, { render: false });
        await h.play(1);
      }
    };
    let stats = h.player.deinterlaceState.stats;
    for (let s = 0; s < 34 && !stats?.frameRate; s++) {
      await slowTicks(1000);
      stats = h.player.deinterlaceState.stats;
    }
    expect(stats).toMatchObject({ mode: 'video', fallback: true, frameRate: true });
    await h.play(1100);
    expect(lastTelemetry(h)?.deinterlace?.stats).toMatchObject({ mode: 'video', fallback: true, frameRate: true });
    // from now on one picture a frame: the first field (top), drawn cheaply
    const drawn = fake.ops.length;
    await slowTicks(2000);
    const after = fake.ops.slice(drawn);
    expect(after.length).toBeGreaterThan(5);
    expect(after.every((op) => op.kind === 'interpolate' && op.field === 'top')).toBe(true);
  });

  it('a seek returns field rate after the frame-rate step, and a device still too slow steps down again', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory, clipSeconds: 40 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1100);
    const slowTicks = async (ms: number): Promise<void> => {
      for (let t = 0; t < ms; t += 4 * STEP_MS) {
        await h.play(3 * STEP_MS - 1, { render: false });
        await h.play(1);
      }
    };
    const stepDown = async (): Promise<void> => {
      for (let s = 0; s < 34 && !h.player.deinterlaceState.stats?.frameRate; s++) await slowTicks(1000);
      expect(h.player.deinterlaceState.stats).toMatchObject({ mode: 'video', fallback: true, frameRate: true });
    };
    await stepDown();
    // the user seeks: field rate again (the cheap path stays), both fields of each frame drawn at a healthy pace
    await h.player.handle({ type: 'seek', timeUs: 2_000_000 });
    await untilPlaying(h);
    expect(h.player.deinterlaceState.stats).toMatchObject({ mode: 'video', fallback: true, frameRate: false });
    const drawn = fake.ops.length;
    await h.play(1100);
    expect(h.player.deinterlaceState.stats).toMatchObject({ frameRate: false });
    const after = fake.ops.slice(drawn);
    expect(after.some((op) => op.kind === 'interpolate' && op.field === 'bottom')).toBe(true);
    // still too slow: it steps down again after its windows
    await stepDown();
  }, 60_000);

  it('a chapter skip returns field rate after the frame-rate step', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory, clipSeconds: 40 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1100);
    for (let s = 0; s < 34 && !h.player.deinterlaceState.stats?.frameRate; s++) {
      for (let t = 0; t < 1000; t += 4 * STEP_MS) {
        await h.play(3 * STEP_MS - 1, { render: false });
        await h.play(1);
      }
    }
    expect(h.player.deinterlaceState.stats).toMatchObject({ frameRate: true });
    await h.player.handle({ type: 'nextChapter' });
    await untilPlaying(h);
    expect(h.player.deinterlaceState.stats).toMatchObject({ mode: 'video', fallback: true, frameRate: false });
  }, 60_000);

  it('captureVideo (test-only) answers once with the first picture drawn at or after its time, and only in telemetry runs', async () => {
    const drawnImages: unknown[] = [];
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(readonly width: number, readonly height: number) {}
      getContext() {
        return {
          drawImage: (image: unknown) => drawnImages.push(image),
          getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        };
      }
    });
    try {
      const captures = (h: Harness) => h.events.filter((e): e is Extract<EngineEvent, { type: 'videoCapture' }> => e.type === 'videoCapture');
      const fake = fakeDeinterlace();
      const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory, videoCapture: true });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.player.handle({ type: 'captureVideo', atUs: 300_000 });
      await h.play(1000);
      expect(captures(h)).toHaveLength(1);
      const [deinterlaced] = captures(h);
      expect(deinterlaced).toMatchObject({ width: W, height: H, deinterlaced: true });
      expect(deinterlaced!.timestampUs).toBeGreaterThanOrEqual(300_000);
      expect(deinterlaced!.timestampUs).toBeLessThan(300_000 + 33_367);
      expect(deinterlaced!.rgba).toHaveLength(W * H * 4);

      // woven (deinterlacing off): the decoded frame as it is
      await h.player.handle({ type: 'setDeinterlace', mode: 'off' });
      await untilPlaying(h);
      await h.player.handle({ type: 'captureVideo', atUs: 2_000_000 });
      await h.play(1500);
      expect(captures(h)).toHaveLength(2);
      expect(captures(h)[1]).toMatchObject({ width: W, height: H, deinterlaced: false });
      expect(captures(h)[1]!.timestampUs).toBeGreaterThanOrEqual(2_000_000);

      const plain = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fakeDeinterlace().factory });
      await plain.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(plain);
      await plain.player.handle({ type: 'captureVideo', atUs: 0 });
      await plain.play(500);
      expect(captures(plain)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a stale session's decoder saying its frames are unreadable changes nothing for the playing session", async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    const decoderOf = (): { onFieldsUnreadable: ((format: string) => void) | null } | null =>
      (h.player as unknown as { session: { decoder: { onFieldsUnreadable: ((format: string) => void) | null } | null } | null }).session?.decoder ?? null;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(300);
    const stale = decoderOf()!;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' }); // a new session
    await untilPlaying(h);
    await h.play(300);
    expect(decoderOf()).not.toBe(stale);
    const resets = vi.spyOn(InterlacedVideo.prototype, 'reset');
    try {
      stale.onFieldsUnreadable?.('BGRX');
      expect(resets).not.toHaveBeenCalled();
    } finally {
      resets.mockRestore();
    }
    expect(h.player.deinterlaceState.woven).toBeNull();
    const before = fake.ops.length;
    await h.play(300);
    expect(fake.ops.length).toBeGreaterThan(before); // still deinterlacing
  });

  /** The interlaced decoder, its frames in pixel format `format` (4 bytes a pixel, every byte `fill`). */
  const formatApi = (format: string, fill = 128): VideoCodecApi => ({
    ...interlacedApi,
    create: (init) =>
      interlacedApi.create({
        ...init,
        output: (frame) => {
          const f = frame as unknown as Record<string, unknown>;
          init.output({
            ...f,
            format,
            colorSpace: { matrix: 'rgb' },
            allocationSize: () => W * H * 4,
            copyTo: async (buf: Uint8Array) => {
              buf.fill(fill, 0, W * H * 4);
              return [{ offset: 0, stride: W * 4 }];
            },
          } as unknown as VideoFrame);
        },
      }),
  });

  it('frames the decoder gives as RGB (Firefox on macOS) are deinterlaced, converted to I420', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: formatApi('BGRX'), createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    expect(fake.uploads.length).toBeGreaterThan(10);
    expect(new Set(fake.formats)).toEqual(new Set(['I420']));
    expect(h.drawnPictures.length).toBeGreaterThan(10);
    expect(h.player.deinterlaceState.woven).toBeNull();
    expect(lastTelemetry(h)?.decoderErrors).toBe(0);
  });

  it("frames in a format the deinterlacer can't read: woven frames, no decoder error, and telemetry says why", async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: formatApi('RGBP'), createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    expect(fake.uploads).toEqual([]);
    expect(h.drawnPictures).toEqual([]);
    expect(h.drawn.length).toBeGreaterThan(10);
    expect(h.player.deinterlaceState).toMatchObject({ woven: wovenFrameFormat('RGBP'), stats: null });
    expect(lastTelemetry(h)?.decoderErrors).toBe(0);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('a software WebGL renderer: no GPU deinterlacer; the fields are made whole on the CPU, at field rate', async () => {
    const fake = fakeDeinterlace();
    let asked = 0;
    const made: Array<{ timestamp: number; duration: number; format: string; closed: boolean }> = [];
    const renderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)';
    const h = await harness(CodingType.LPCM, {
      videoFormat: 4,
      videoCodecApi: interlacedApi,
      createDeinterlaceBackend: fake.factory,
      webglSoftwareRenderer: () => (asked++, renderer),
      makeVideoFrame: (_data, init) => {
        const f = { timestamp: init.timestamp, duration: init.duration ?? 0, format: init.format, closed: false, displayWidth: init.displayWidth, displayHeight: init.displayHeight, codedWidth: init.codedWidth, codedHeight: init.codedHeight, close: () => void (f.closed = true) };
        made.push(f);
        return f as unknown as VideoFrame;
      },
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(fake.made).toEqual([]);
    expect(h.drawnPictures).toEqual([]);
    expect(h.player.deinterlaceState).toMatchObject({ woven: null, stats: null, cpu: renderer });
    expect(lastTelemetry(h)?.deinterlace).toMatchObject({ woven: null, cpu: renderer, cpuStep: 'field' });
    // two pictures a frame (the clip is 23.976, so a field is 20.85 ms), a field apart, and those drawn are at field times
    const field = 1_001_000 / 48;
    expect(made.length).toBeGreaterThan(10);
    expect(Math.abs(made[0]!.duration - field)).toBeLessThan(2);
    expect(Math.abs(made[1]!.timestamp - made[0]!.timestamp - field)).toBeLessThan(2);
    expect(Math.abs(made[1]!.timestamp - made[0]!.timestamp - field)).toBeLessThan(2);
    expect(new Set(made.map((f) => f.format))).toEqual(new Set(['I420']));
    const steps = h.drawn.slice(1).map((t, i) => t - h.drawn[i]!).filter((d) => d > 0);
    expect(steps.some((d) => Math.abs(d - field) < 50)).toBe(true);
    // decided once: a seek starts no new check
    await h.player.handle({ type: 'seek', timeUs: 1_000_000 });
    await untilPlaying(h);
    await h.play(300);
    expect(asked).toBe(1);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('no WebGL2: woven frames and telemetry says why', async () => {
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: () => null });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.drawnPictures).toEqual([]);
    expect(h.drawn.length).toBeGreaterThan(10);
    expect(h.player.deinterlaceState).toMatchObject({ woven: WOVEN_NO_WEBGL2, stats: null });
  });

  it('a GPU that fails mid-playlist falls back to woven frames for the rest of it', async () => {
    const fake = fakeDeinterlace({ failRenderAfter: 10 });
    const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    expect(fake.ops).toHaveLength(10);
    expect(h.player.deinterlaceState.woven).toContain('context lost');
    await untilPlaying(h);
    const drawn = h.drawn.length;
    await h.play(500);
    expect(h.drawn.length).toBeGreaterThan(drawn + 5);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
  });

  /** The last time reported (a deinterlaced picture is drawn by the backend, not through `drawn`). */
  const timeUs = (h: Harness): number => h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : [])).at(-1) ?? 0;

  it('a play item of another video format opens the playlist again there, with that item\'s decoder and deinterlacing', async () => {
    const fake = fakeDeinterlace();
    // the first clip is 1080p, the second 1080i
    const h = await harness(CodingType.LPCM, { secondClipExtra: { videoFormat: 4 }, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    // progressive: nothing goes through the deinterlacer
    expect(h.player.deinterlaceState.stats).toBeNull();
    expect(fake.uploads).toHaveLength(0);
    await vi.waitFor(async () => {
      await h.play(200);
      expect(lastState(h)).toBe('ended');
    }, { timeout: 20_000 });
    // the second item's frames were deinterlaced, and the clock went on through it to the playlist's end
    expect(fake.uploads.length).toBeGreaterThan(10);
    expect(Math.min(...fake.slotTs.values())).toBeGreaterThanOrEqual(3_900_000);
    expect(timeUs(h)).toBeGreaterThan(7_500_000);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
    // one playlist to the program and the page: the end is reported once
    expect(states(h).filter((st) => st === 'ended')).toHaveLength(1);
  }, 30_000);

  it('a seek into a play item of another video format, and back, plays each with its own', async () => {
    const fake = fakeDeinterlace();
    const h = await harness(CodingType.LPCM, { secondClipExtra: { videoFormat: 4 }, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
    await untilPlaying(h);
    await h.play(500);
    expect(fake.uploads.length).toBeGreaterThan(0);
    expect(timeUs(h)).toBeGreaterThanOrEqual(5_000_000);
    const before = fake.uploads.length;
    await h.player.handle({ type: 'seek', timeUs: 1_000_000 });
    await untilPlaying(h);
    await h.play(500);
    expect(timeUs(h)).toBeLessThan(3_000_000);
    expect(fake.uploads.length).toBe(before);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
  }, 30_000);

  it('a new play item ends the stream before it, and the end of the playlist flushes the deinterlacer', async () => {
    const flushSpy = vi.spyOn(Deinterlacer.prototype, 'flush');
    try {
      const fake = fakeDeinterlace();
      const h = await harness(CodingType.LPCM, { videoFormat: 4, videoCodecApi: interlacedApi, createDeinterlaceBackend: fake.factory });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(200);
        expect(lastState(h)).toBe('ended');
      }, { timeout: 20_000 });
      // one flush at the second play item's first frame, one at the end
      expect(flushSpy.mock.calls.length).toBe(2);
    } finally {
      flushSpy.mockRestore();
    }
  }, 30_000);

  describe('review fixes', () => {
    const idle = { cmds: [] };
    /** First Play plays 00000 under an HDMV program (which holds a still item at its end, as libbluray does). */
    const program = (fake: ReturnType<typeof fakeDeinterlace>, playlists: SyntheticPlaylistSpec[]) =>
      harness(CodingType.LPCM, {
        videoFormat: 4,
        videoCodecApi: interlacedApi,
        createDeinterlaceBackend: fake.factory,
        playlists,
        movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }, idle, idle]),
      });
    /** The first item's last frame: 96 frames at 24 fps from playlist time 0. */
    const LAST_FRAME_US = Math.round((95 * 3750) / 0.09);

    /** The picture on screen is the first item's last frame as it was shown while playing, and stays. */
    async function expectHeldLastFrame(h: Harness, fake: ReturnType<typeof fakeDeinterlace>, holdMs: number): Promise<void> {
      await vi.waitFor(
        async () => {
          await h.play(100);
          expect(lastTelemetry(h)?.clockUs).toBeGreaterThan(3_900_000);
          expect(lastState(h)).toBe('playing');
          const frozen = lastTelemetry(h)!.clockUs;
          await h.play(300);
          expect(lastTelemetry(h)!.clockUs).toBe(frozen); // the program holds the still
        },
        { timeout: 20_000 },
      );
      const shown = fake.draws.at(-1)!;
      expect(shown.op.kind).toBe('interpolate'); // video mode: the picture as it was shown, not woven when it stops
      expect(Math.abs(shown.cur - LAST_FRAME_US)).toBeLessThan(1000);
      const draws = fake.draws.length;
      await h.play(holdMs);
      expect(fake.draws).toHaveLength(draws); // nothing else is drawn while it holds
      expect(lastState(h)).toBe('playing');
    }

    it("a held infinite still at a playlist's end shows its last frame as it was shown, without user input", async () => {
      const fake = fakeDeinterlace();
      const h = await program(fake, [{ id: '00000', clipIds: ['00001'], stills: { 0: { mode: 2 } } }]);
      await untilPlaying(h);
      await h.play(1000);
      expect(fake.ops.some((op) => op.kind === 'interpolate')).toBe(true); // video mode while it plays
      await expectHeldLastFrame(h, fake, 3000);
    }, 40_000);

    it('a held still at the end of an item followed by another shows that item\'s last frame as it was shown, not the next item\'s first', async () => {
      const fake = fakeDeinterlace();
      const h = await program(fake, [{ id: '00000', clipIds: ['00001', '00002'], stills: { 0: { mode: 2 } } }]);
      await untilPlaying(h);
      await expectHeldLastFrame(h, fake, 2000);
      // the next item's frames were decoded meanwhile (the read went on), and wait behind the still
      expect(fake.slotTs.some((t) => t > 4_000_000)).toBe(true);
    }, 40_000);

    // 29.97 frames of hard 3:2 film with the item change mid-cycle (96 frames = 19 cycles and one frame): a cut into
    // another film in another phase, or the same film going on (its film frame split by the change is in neither item whole)
    it.each([
      ['a cut into another film', [telecine(0, 80).slice(0, 96), telecine(1000, 80, 3).slice(0, 96)]],
      ['the same film going on', [telecine(0, 160).slice(0, 96), telecine(0, 160).slice(96, 192)]],
    ] as const)('an item change in the middle of a 3:2 cycle (%s): no wrong field, no duplicate, no drop, no picture across the items', async (_name, items) => {
      const FRAME_TICKS = 3003;
      const frameUs = (FRAME_TICKS / 90) * 1000;
      const frames = [...items[0]!, ...items[1]!];
      expect(frames).toHaveLength(192);
      const index = (ts: number): number => Math.round(ts / frameUs);
      const itemOf = (g: number): number => (g < 96 ? 0 : 1);
      const label = (field: number): string => (field % 2 === 0 ? frames[field >> 1]!.first : frames[field >> 1]!.second);
      // the measurements the GPU would make of these fields, from the frames the deinterlacer gives as neighbours
      const comb = (a: string | undefined, b: string | undefined): number => (a !== undefined && a === b ? SIM_COMB_CLEAN : SIM_COMB_HIGH);
      const fake = fakeDeinterlace({
        metrics: (prev, cur, next) => {
          const f = frames[index(cur)]!;
          const p = prev === null ? undefined : frames[index(prev)];
          const n = next === null ? undefined : frames[index(next)];
          return {
            combWoven: comb(f.first, f.second),
            combMatchPrev: comb(f.first, p?.second),
            combMatchNext: comb(f.second, n?.first),
            diffPrev: p ? ((f.first === p.first ? 0 : SIM_DIFF_HIGH) + (f.second === p.second ? 0 : SIM_DIFF_HIGH)) / 2 : SIM_DIFF_HIGH,
            motionTff: 0.1,
            motionBff: 0.3,
          };
        },
      });
      // every picture as it is queued, with the source fields it shows (frame index × 2, + 1 for the bottom field)
      const queued: Array<{ kind: PictureOp['kind']; fields: number[] }> = [];
      const push = vi.spyOn(VideoPresenter.prototype, 'push').mockImplementation(function (this: VideoPresenter<PresentableFrame>, frame: PresentableFrame) {
        const p = frame as unknown as { op?: PictureOp; slots?: { prev: number | null; cur: number; next: number | null } };
        if (p.op && p.slots) {
          const g = index(fake.slotTs[p.slots.cur]!);
          const op = p.op;
          const fields =
            op.kind === 'weave'
              ? [2 * g, 2 * g + 1]
              : op.kind === 'match'
                ? op.with === 'prev'
                  ? [2 * g, 2 * index(fake.slotTs[p.slots.prev!]!) + 1]
                  : [2 * g + 1, 2 * index(fake.slotTs[p.slots.next!]!)]
                : [op.field === 'top' ? 2 * g : 2 * g + 1];
          queued.push({ kind: op.kind, fields });
        }
        return originalPush.call(this, frame);
      });
      try {
        const h = await harness(CodingType.LPCM, {
          videoFormat: 4,
          clipExtra: { frameTicks: FRAME_TICKS, videoRate: 4 },
          videoCodecApi: interlacedApi,
          createDeinterlaceBackend: fake.factory,
        });
        await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
        await untilPlaying(h);
        await vi.waitFor(
          async () => {
            await h.play(200);
            expect(lastState(h)).toBe('ended');
          },
          { timeout: 30_000 },
        );
        expect(h.player.deinterlaceState.stats?.locks).toBe(2); // film on each side of the cut
        // no picture mixes the two items' fields
        for (const q of queued) expect(new Set(q.fields.map((f) => itemOf(f >> 1))).size).toBe(1);
        // no wrong field: a whole picture's two fields show one moment
        for (const q of queued) if (q.kind !== 'interpolate') expect(label(q.fields[0]!)).toBe(label(q.fields[1]!));
        // no duplicate: no source field is shown twice
        const uses = new Map<number, number>();
        for (const q of queued) for (const f of q.fields) uses.set(f, (uses.get(f) ?? 0) + 1);
        expect([...uses.values()].every((n) => n === 1)).toBe(true);
        // no drop: every film frame each item holds whole is shown
        const shownLabels = new Set(queued.flatMap((q) => q.fields.map(label)));
        for (const item of items) for (const n of completeFilmFrames(item)) expect(shownLabels.has(`f${n}`)).toBe(true);
        // around the cut: the first item's last whole film frame and the second item's first are both shown, in order
        const lastOfFirst = completeFilmFrames(items[0]!).at(-1)!;
        const firstOfSecond = completeFilmFrames(items[1]!)[0]!;
        const order = queued.map((q) => label(q.fields[0]!));
        expect(order.lastIndexOf(`f${lastOfFirst}`)).toBeLessThan(order.indexOf(`f${firstOfSecond}`));
      } finally {
        push.mockRestore();
      }
    }, 60_000);

    it("a deinterlacer replaced while its measurements are in flight hands the new session none of its pictures", async () => {
      for (const replace of ['playlist', 'off'] as const) {
        const fake = fakeDeinterlace({ deferred: true });
        const h = await harness(CodingType.LPCM, {
          videoFormat: 4,
          videoCodecApi: interlacedApi,
          createDeinterlaceBackend: fake.factory,
          playlists: [
            { id: '00000', clipIds: ['00001'] },
            { id: '00001', clipIds: ['00002'] },
          ],
        });
        await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
        await h.play(300);
        const old = fake.pending.splice(0);
        expect(old.length).toBeGreaterThan(5);
        if (replace === 'playlist') await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
        else await h.player.setDeinterlace('off');
        await h.play(100);
        const queued: unknown[] = [];
        const push = vi.spyOn(VideoPresenter.prototype, 'push').mockImplementation(function (this: VideoPresenter<PresentableFrame>, frame: PresentableFrame) {
          queued.push(frame);
          return originalPush.call(this, frame);
        });
        try {
          for (const resolve of old) resolve(COMBED); // the old session's measurements come back late
          await h.play(300);
          // the new session queues only its own frames: its measurements never come back (playlist), or it is woven (off)
          const pictures = queued.filter((f) => typeof (f as { op?: unknown }).op === 'object');
          expect(pictures, replace).toEqual([]);
        } finally {
          push.mockRestore();
        }
      }
    }, 30_000);
  });
});

/** A decoded picture's VideoFrame for Node, which has none (frameFromPicture's I420 init). */
class PictureFrame {
  readonly timestamp: number;
  readonly duration: number | null;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly format = 'I420';
  constructor(_data: BufferSource, init: VideoFrameBufferInit) {
    this.timestamp = init.timestamp;
    this.duration = init.duration ?? null;
    this.codedWidth = init.codedWidth;
    this.codedHeight = init.codedHeight;
    this.displayWidth = init.displayWidth ?? init.codedWidth;
    this.displayHeight = init.displayHeight ?? init.codedHeight;
  }
  close(): void {}
}

/** What each unit costs the fake decoder worker in simulated ms: units that make a picture, and units skipped (B pictures, every other unit while skipping). */
interface UnitCost {
  picture: number;
  skipped: number;
}

/**
 * PlayerDeps.videoWasm over in-process decoder workers: VideoWorkerCore with `openDecoder` (the real video.wasm or a
 * scripted one), each unit answered `cost` of simulated time after the worker is free for it, as a worker that takes
 * that long a unit. `kill()` fires the live workers' error event (a crash).
 */
function fakeVideoWasm(openDecoder: VideoWorkerCoreDeps['openDecoder'], cost: UnitCost = { picture: 0, skipped: 0 }) {
  const live = new Set<WorkerLike<ToVideoWorker, FromVideoWorker>>();
  let created = 0;
  /** The playlist time of every unit sent to a decoder worker, in order. */
  const decoded: number[] = [];
  const deps = (nowMs: () => number): NonNullable<PlayerDeps['videoWasm']> => ({
    wasmUrl: 'video.wasm',
    createWorker: () => {
      created++;
      const outbox: Array<{ at: number; message: FromVideoWorker }> = [];
      const due: number[] = [];
      let busyUntil = 0;
      let lastAt = 0;
      let skipping = false;
      let units = 0;
      let pumping = false;
      const pump = (): void => {
        pumping = false;
        while (outbox.length > 0 && outbox[0]!.at <= nowMs() && live.has(worker)) {
          const { message } = outbox.shift()!;
          worker.onmessage?.({ data: message } as MessageEvent<FromVideoWorker>);
        }
        if (outbox.length > 0 && live.has(worker)) schedule(1);
      };
      const schedule = (ms: number): void => {
        if (pumping) return;
        pumping = true;
        setTimeout(pump, ms);
      };
      const worker: WorkerLike<ToVideoWorker, FromVideoWorker> = {
        onmessage: null,
        onerror: null,
        postMessage: (message) => {
          if (!live.has(worker)) return;
          if (message.type === 'skip') skipping = message.on;
          if (message.type === 'reset' || message.type === 'open') units = 0;
          if (message.type === 'decode') {
            decoded.push(message.ptsUs);
            units++;
            const skippedUnit = skipping && units % 2 === 0;
            busyUntil = Math.max(busyUntil, nowMs()) + (skippedUnit ? cost.skipped : cost.picture);
            due.push(busyUntil);
          }
          core.enqueue(message);
        },
        terminate: () => {
          live.delete(worker);
        },
      };
      live.add(worker);
      const core = new VideoWorkerCore({
        post: (message) => {
          const at = message.type === 'decoded' ? (due.shift() ?? lastAt) : message.type === 'picture' ? (due[0] ?? lastAt) : lastAt;
          lastAt = Math.max(lastAt, at);
          outbox.push({ at: lastAt, message });
          schedule(0);
        },
        openDecoder,
        now: () => 0,
      });
      return worker;
    },
  });
  return {
    deps,
    cost,
    decoded,
    created: () => created,
    live: () => live.size,
    kill: () => {
      for (const w of [...live]) w.onerror?.({ message: 'the decoder worker crashed' } as ErrorEvent);
    },
  };
}

let videoWasmModule: Promise<VideoWasm> | null = null;
/** openDecoder with the committed video.wasm (FFmpeg's decoders), compiled once. */
const realPictures: VideoWorkerCoreDeps['openDecoder'] = async (_url, codec) => {
  videoWasmModule ??= loadVideoWasm(readFileSync(new URL('../wasm/video/video.wasm', import.meta.url)));
  return new WasmPictureDecoder(await videoWasmModule, codec);
};

/**
 * openDecoder with a scripted decoder: one picture a unit, at the unit's time, `size(time)` big, interlaced top field
 * first (or progressive), its planes carrying the time (for the fake deinterlace backend); while skipping, every other
 * unit (a B picture) makes none, as the fake worker counts them.
 */
function scriptedPictures(opts: { interlaced: boolean | ((ptsUs: number) => boolean); size?: (ptsUs: number) => readonly [number, number] }): VideoWorkerCoreDeps['openDecoder'] {
  return async () => {
    let skip = false;
    let units = 0;
    let out: DecodedPicture[] = [];
    const decoder: PictureDecoderLike = {
      push: (_data, ptsUs) => {
        units++;
        if (skip && units % 2 === 0) return;
        const [width, height] = opts.size?.(ptsUs) ?? [64, 36];
        const data = new Uint8Array(width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2));
        new DataView(data.buffer).setFloat64(0, ptsUs);
        out.push({
          width,
          height,
          displayWidth: width,
          displayHeight: height,
          data,
          ptsUs,
          durationUs: 41_708,
          keyFrame: false,
          matrix: 'bt709',
          flags: (typeof opts.interlaced === 'function' ? opts.interlaced(ptsUs) : opts.interlaced)
            ? { fieldOrder: 'tff', progressive: false, repeatFirstField: false }
            : { fieldOrder: null, progressive: true, repeatFirstField: false },
        });
      },
      drain: () => {
        const pictures = out;
        out = [];
        return pictures;
      },
      flush: () => decoder.drain(),
      reset: () => {
        out = [];
        units = 0;
      },
      setSkipNonReference: (on) => {
        skip = on;
      },
      close: () => undefined,
    };
    return decoder;
  };
}

/** A deinterlace backend that records the sizes made and the width of each upload; every frame measures combed. */
function recordingDeinterlace() {
  const made: Array<[number, number]> = [];
  const uploads: number[] = [];
  const combed: FrameMetrics = { combWoven: 0.2, combMatchPrev: 0.2, combMatchNext: 0.2, diffPrev: 0.1, motionTff: 0, motionBff: 0 };
  const factory: NonNullable<PlayerDeps['createDeinterlaceBackend']> = (width, height) => {
    made.push([width, height]);
    const canvas = { width, height, transferToImageBitmap: () => ({ width, height, close: () => undefined }) } as unknown as OffscreenCanvas;
    return {
      upload: (_slot, planes) => {
        uploads.push(planes.width);
      },
      measure: async () => combed,
      render: () => canvas,
      gpuMs: null,
      dispose: () => undefined,
    };
  };
  return { factory, made, uploads };
}

/** A clip of a committed disc rebuilt for buildSyntheticDisc: its MPEG-2 video units with their times, LPCM audio made anew. */
function fixtureMpeg2Clip(disc: string, clipId: string, as: string, videoFormat: number, videoRate: number, frameTicks: number): SyntheticClipSpec {
  const m2ts = fixtureDiscFiles(disc).get(`BDMV/STREAM/${clipId}.m2ts`)!;
  const videoAus: Uint8Array[] = [];
  const pts: number[] = [];
  const dts: number[] = [];
  const asm = new PesAssembler((pes) => {
    if (pes.streamId !== 0xe0 || pes.pts === undefined) return;
    videoAus.push(pes.payload);
    pts.push(pes.pts);
    dts.push(pes.dts ?? pes.pts);
  });
  for (let o = 0; o + 192 <= m2ts.length; o += 192) {
    const pkt = parseSourcePacket(m2ts, o);
    if (pkt) asm.push(pkt);
  }
  asm.flush();
  return {
    clipId: as,
    videoAus,
    keyIndices: videoAus.map((_, i) => i).filter((i) => videoAus[i]![3] === 0xb3),
    startPts: Math.min(...pts),
    pts,
    dts,
    frameTicks,
    videoCodingType: CodingType.MPEG2_VIDEO,
    videoFormat,
    videoRate,
    audio: CodingType.LPCM,
  };
}

describe('Player with MPEG-2 and VC-1 video through the WASM decoder', () => {
  beforeEach(() => {
    vi.stubGlobal('VideoFrame', PictureFrame);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const noPicture = (h: Harness) => h.events.filter((e) => e.type === 'unsupported' && e.kind === 'video');
  const troubles = (h: Harness) => h.events.flatMap((e) => (e.type === 'videoDecoderTrouble' ? [e.reason] : []));
  const times = (h: Harness) => h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : []));
  const fixture = (name: string): Array<[string, File]> => discEntries(fixtureDiscFiles(name));
  async function openFixture(name: string, opts: Parameters<typeof harness>[1] = {}): Promise<Harness> {
    const h = await harness(undefined, { ...opts, noOpen: true });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture(name) } });
    return h;
  }
  const skippingCalls = () => vi.spyOn(WasmVideoDecoder.prototype, 'setSkipping');

  it("late pictures are dropped, and the WASM decoder's lateness judged, at the presentation time, not the stepped clock", async () => {
    // the canvas picks pictures by PresentationClock (the audio clock smoothed between its steps); the two other places
    // that judge a picture late must read the same time, or they would judge by a clock up to a step behind it
    const at = vi.spyOn(PresentationClock.prototype, 'at');
    const proto = Player.prototype as unknown as Record<'isFull' | 'followDecodeSpeed', (...args: unknown[]) => unknown>;
    const readIt = { isFull: [] as boolean[], followDecodeSpeed: [] as boolean[] };
    const spies = (['isFull', 'followDecodeSpeed'] as const).map((name) => {
      const original = proto[name]!;
      return vi.spyOn(proto, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
        const before = at.mock.calls.length;
        const result = original.apply(this, args);
        readIt[name].push(at.mock.calls.length > before);
        return result;
      });
    });
    try {
      const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), { picture: 5, skipped: 5 });
      const h = await openFixture('disc-mpeg2-interlaced', { videoWasm: wasm.deps, createDeinterlaceBackend: recordingDeinterlace().factory });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await h.playStepped(1000, { tickMs: 1000 / 60, audioStepMs: 1024 / 48 });
      expect(readIt.isFull.some(Boolean)).toBe(true);
      expect(readIt.followDecodeSpeed.some(Boolean)).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
      at.mockRestore();
    }
  }, 30_000);

  it('an MPEG-2 playlist plays with a picture through the WASM decoder and shows no no-picture notice', async () => {
    const wasm = fakeVideoWasm(realPictures);
    const h = await openFixture('disc-mpeg2-interlaced', { videoWasm: wasm.deps });
    const sizes: number[][] = [];
    const push = vi.spyOn(VideoPresenter.prototype, 'push').mockImplementation(function (this: VideoPresenter<PresentableFrame>, frame: PresentableFrame) {
      const f = frame as unknown as PictureFrame;
      sizes.push([f.codedWidth, f.codedHeight]);
      return originalPush.call(this, frame);
    });
    try {
      await h.player.handle({ type: 'playPlaylist', playlistId: '00004' }); // 1080p at 23.976
      await untilPlaying(h);
      await h.play(1000);
    } finally {
      push.mockRestore();
    }
    expect(h.drawn.length).toBeGreaterThan(15);
    for (let i = 1; i < h.drawn.length; i++) expect(h.drawn[i]).toBeGreaterThan(h.drawn[i - 1]!);
    expect(sizes[0]).toEqual([1920, 1080]);
    expect(noPicture(h)).toEqual([]);
    expect(troubles(h)).toEqual([]);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(wasm.created()).toBe(1);
  });

  it("a DVD title's MPEG-2 video goes through the WASM decoder to the deinterlacer", async () => {
    const fake = recordingDeinterlace();
    const wasm = fakeVideoWasm(realPictures);
    const h = await openFixture('disc-dvd', { videoWasm: wasm.deps, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'T01' });
    await untilPlaying(h);
    await h.play(1000);
    expect(fake.made.at(-1)).toEqual([720, 480]);
    expect(fake.uploads.length).toBeGreaterThan(15);
    expect(h.drawnPictures.length).toBeGreaterThan(15);
    expect(noPicture(h)).toEqual([]);
    expect(troubles(h)).toEqual([]);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(wasm.created()).toBe(1);
  }, 30_000);

  describe('Video CD and Super Video CD', () => {
    const playlistsOf = (h: Harness) => {
      const titles = h.events.find((e) => e.type === 'titles');
      return titles?.type === 'titles' ? titles.playlists : [];
    };
    const states = (h: Harness) => h.events.flatMap((e) => (e.type === 'state' ? [e.state] : []));
    const chaptersOf = (h: Harness) => h.events.flatMap((e) => (e.type === 'chapters' ? [e.playlistId] : []));

    it('opens a Video CD to its tracks in disc order, with no notice and nothing playing', async () => {
      const h = await openFixture('disc-vcd');
      expect(playlistsOf(h).map((p) => [p.id, p.name, p.playable, Math.round(p.durationUs / 1e6)])).toEqual([
        ['T02', 'Track 1', true, 4],
        ['T03', 'Track 2', true, 6],
      ]);
      expect(h.events.some((e) => e.type === 'notice' || e.type === 'error' || e.type === 'indexTitles')).toBe(false);
      await h.play(300);
      expect(states(h).at(-1)).toBe('idle');
    });

    it('says once that the menus of a disc with playback control are not run', async () => {
      const built = buildVcd({ tracks: [{ packs: stillTrackPacks({ packs: 200 }) }], playbackControl: true });
      const h = await harness(undefined, { noOpen: true });
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(built.files as Map<string, Uint8Array<ArrayBuffer>>) } });
      expect(playlistsOf(h).map((p) => p.id)).toEqual(['T02']);
      expect(h.events.flatMap((e) => (e.type === 'notice' ? [[e.code, e.message]] : []))).toEqual([['vcd-menu', VCD_MENU_MESSAGE]]);
    });

    it('plays a track: the picture at 4:3 from the WASM decoder, 44.1 kHz sound on the audio clock, its entry points as chapters', async () => {
      const wasm = fakeVideoWasm(realPictures);
      const h = await openFixture('disc-vcd', { videoWasm: wasm.deps, createAudioDecoder: createAudioDecoderFactory(loadNodeAudioWasm) });
      const shown: number[][] = [];
      const push = vi.spyOn(VideoPresenter.prototype, 'push').mockImplementation(function (this: VideoPresenter<PresentableFrame>, frame: PresentableFrame) {
        const f = frame as unknown as PictureFrame;
        shown.push([f.codedWidth, f.codedHeight, f.displayWidth, f.displayHeight]);
        return originalPush.call(this, frame);
      });
      try {
        await h.player.handle({ type: 'playPlaylist', playlistId: 'T03' });
        await untilPlaying(h);
        await h.play(1500);
      } finally {
        push.mockRestore();
      }
      expect(h.events.some((e) => e.type === 'error' || e.type === 'unsupported')).toBe(false);
      expect(noPicture(h)).toEqual([]);
      expect(shown[0]).toEqual([352, 240, 352, 264]);
      expect(h.drawn.length).toBeGreaterThan(20);
      expect(lastTelemetry(h)?.clockMode).toBe('audio');
      expect(h.audibleFrames.length).toBeGreaterThan(0);
      const chapters = h.events.find((e) => e.type === 'chapters' && e.playlistId === 'T03');
      expect(chapters?.type === 'chapters' && [chapters.durationUs, chapters.chapters.map((c) => Math.round(c.startUs / 1e5) / 10)]).toEqual([6_000_000, [0, 2, 4]]);
      const tracks = h.events.filter((e) => e.type === 'tracks').at(-1);
      expect(tracks?.type === 'tracks' && [tracks.selectedAudio, tracks.audio.map((a) => [a.index, a.playable])]).toEqual([1, [[1, true], [2, true]]]);
      // a seek lands within a second
      await h.player.handle({ type: 'seek', timeUs: 4_200_000 });
      await untilPlaying(h);
      await h.play(300);
      const time = times(h).at(-1)!;
      expect(time).toBeGreaterThan(4_200_000);
      expect(time).toBeLessThan(5_200_000);
      // the second audio stream can be picked
      await h.player.handle({ type: 'selectAudio', index: 2 });
      await untilPlaying(h);
      await h.play(300);
      expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(2);
      expect(h.events.some((e) => e.type === 'error')).toBe(false);
    }, 30_000);

    it("carries on to the next track at a track's end, and ends after the last", async () => {
      const h = await openFixture('disc-vcd', { createAudioDecoder: createAudioDecoderFactory(loadNodeAudioWasm) });
      await h.player.handle({ type: 'playPlaylist', playlistId: 'T02' });
      await untilPlaying(h);
      await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
      await untilPlaying(h);
      for (let i = 0; i < 40 && chaptersOf(h).at(-1) !== 'T03'; i++) await h.play(100);
      expect(chaptersOf(h)).toEqual(['T02', 'T03']);
      expect(states(h)).not.toContain('ended');
      await untilPlaying(h);
      await h.play(300);
      expect(times(h).at(-1)!).toBeLessThan(1_500_000);
      await h.player.handle({ type: 'seek', timeUs: 5_000_000 });
      await untilPlaying(h);
      for (let i = 0; i < 40 && states(h).at(-1) !== 'ended'; i++) await h.play(100);
      expect(states(h).at(-1)).toBe('ended');
      expect(chaptersOf(h)).toEqual(['T02', 'T03']);
      expect(h.events.some((e) => e.type === 'error')).toBe(false);
    }, 30_000);

    it("opens a Video CD again at a saved place: the track and the time", async () => {
      const h = await harness(undefined, { noOpen: true });
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc-vcd') }, start: { playlistId: 'T03', timeUs: 3e6, hdmv: null, playback: { psr1: 2, psr2: 0, psr3: 1 } } });
      await untilPlaying(h);
      await h.play(300);
      expect(h.events.some((e) => e.type === 'startFailed' || e.type === 'error')).toBe(false);
      expect(chaptersOf(h)).toEqual(['T03']);
      expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(2);
      const time = times(h).at(-1)!;
      expect(time).toBeGreaterThan(3_000_000);
      expect(time).toBeLessThan(4_000_000);
    }, 30_000);

    it("deinterlaces a Super Video CD's picture, says its chapters are not read, and plays its sound", async () => {
      const fake = recordingDeinterlace();
      const h = await openFixture('disc-svcd', { videoWasm: fakeVideoWasm(realPictures).deps, createDeinterlaceBackend: fake.factory, createAudioDecoder: createAudioDecoderFactory(loadNodeAudioWasm) });
      const titles = h.events.find((e) => e.type === 'titles');
      expect(titles?.type === 'titles' && titles.warnings).toHaveLength(1);
      await h.player.handle({ type: 'playPlaylist', playlistId: 'T02' });
      await untilPlaying(h);
      await h.play(1000);
      expect(fake.made.at(-1)).toEqual([480, 480]);
      expect(fake.uploads.length).toBeGreaterThan(15);
      expect(h.player.deinterlaceState.stats?.mode).toBeDefined();
      expect(lastTelemetry(h)?.deinterlace).not.toBeNull();
      expect(noPicture(h)).toEqual([]);
      expect(h.audibleFrames.length).toBeGreaterThan(0);
      expect(h.events.some((e) => e.type === 'error')).toBe(false);
    }, 30_000);
  });

  it("an interlaced MPEG-2 playlist's pictures go to the deinterlacer", async () => {
    for (const [disc, codec] of [['disc-mpeg2-interlaced', 'MPEG-2'], ['disc-vc1', 'VC-1']] as const) {
      const fake = recordingDeinterlace();
      const h = await openFixture(disc, { videoWasm: fakeVideoWasm(realPictures).deps, createDeinterlaceBackend: fake.factory });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' }); // 1080i
      await untilPlaying(h);
      await h.play(1000);
      expect(fake.made.at(-1), codec).toEqual([1920, 1080]);
      expect(fake.uploads.length, codec).toBeGreaterThan(15);
      expect(fake.uploads.every((w) => w === 1920), codec).toBe(true);
      expect(h.drawnPictures.length, codec).toBeGreaterThan(15);
      expect(h.drawn, codec).toEqual([]);
      expect(h.player.deinterlaceState.woven, codec).toBeNull();
      expect(noPicture(h), codec).toEqual([]);
    }
  }, 30_000);

  it('a playlist reopened near its end plays its last second when the reader is done before the new decoder opens', async () => {
    // a slow device: the 4 s playlist reopens (Deinterlacing Off) at 2.9 s, and the reader reaches the clip's end while
    // the new decoder worker is still loading video.wasm
    let opens = 0;
    let release: (() => void) | null = null;
    const gated: VideoWorkerCoreDeps['openDecoder'] = async (url, codec, timeoutMs) => {
      if (++opens === 2) await new Promise<void>((resolve) => (release = resolve));
      return realPictures(url, codec, timeoutMs);
    };
    const h = await openFixture('disc-mpeg2-interlaced', { videoWasm: fakeVideoWasm(gated).deps, createDeinterlaceBackend: recordingDeinterlace().factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' }); // 1080i, 4 s
    await untilPlaying(h);
    await h.play(2900);
    await h.player.handle({ type: 'setDeinterlace', mode: 'off' });
    await vi.waitFor(() => expect(release).not.toBeNull());
    await new Promise((r) => setTimeout(r, 300)); // the reader reads to the end meanwhile; no playback time passes
    const drawn = h.drawn.length;
    release!();
    await h.play(800);
    expect(lastState(h)).not.toBe('ended');
    expect(h.drawn.length - drawn).toBeGreaterThan(10); // woven frames of the last second
    await h.play(1000);
    expect(lastState(h)).toBe('ended');
    expect(times(h).at(-1)!).toBeGreaterThan(3_800_000);
  }, 30_000);

  it('without videoWasm an MPEG-2 playlist plays without a picture and shows the notice', async () => {
    const h = await openFixture('disc-mpeg2-interlaced');
    await h.player.handle({ type: 'playPlaylist', playlistId: '00004' });
    await untilPlaying(h);
    await h.play(1000);
    expect(h.drawn).toEqual([]);
    expect(noPicture(h)).toEqual([{ type: 'unsupported', kind: 'video', codec: 'MPEG-2 video', message: NO_PICTURE_MESSAGE, noPicture: true }]);
    expect(lastTelemetry(h)?.videoDecoder).toBeNull();
  });

  /** `count` pictures of an elementary stream: a start code `00 00 01 <code>` and some payload each. */
  const benchClip = (code: number, count: number): Uint8Array => {
    const bytes: number[] = [];
    for (let i = 0; i < count; i++) bytes.push(0, 0, 1, code, 0x55, 0x66, 0x77);
    return Uint8Array.from(bytes);
  };
  const speedEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'videoDecoderSpeed' ? [e.speed] : []));
  const probe = async (h: Harness): Promise<void> => {
    await h.player.handle({ type: 'probeVideoDecoder' });
    await vi.waitFor(async () => {
      await h.play(20, { render: false, audio: false });
      expect(speedEvents(h)).not.toHaveLength(0);
    }, { timeout: 5000 });
  };

  it("probeVideoDecoder answers with the bench clips' decode rates, and null without videoWasm", async () => {
    const fetched: string[] = [];
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), { picture: 20, skipped: 20 });
    const h = await harness(undefined, {
      noOpen: true,
      videoWasm: (nowMs) => ({
        ...wasm.deps(nowMs),
        bench: {
          mpeg2Url: '/assets/mpeg2.m2v',
          vc1Url: '/assets/vc1.vc1',
          fetchBytes: async (url) => {
            fetched.push(url);
            return url.endsWith('.m2v') ? benchClip(0x00, 15) : benchClip(0x0d, 15);
          },
        },
      }),
    });
    await probe(h);
    expect(fetched.sort()).toEqual(['/assets/mpeg2.m2v', '/assets/vc1.vc1']);
    const [speed] = speedEvents(h);
    expect(speed).toMatchObject({ moduleUrl: 'video.wasm' });
    // 15 pictures at 20 ms of simulated time each: 50 pictures a second, a step of the test clock short of it at worst
    expect(speed!.mpeg2Fps).toBeGreaterThan(45);
    expect(speed!.mpeg2Fps).toBeLessThanOrEqual(50.01);
    expect(speed!.vc1Fps).toBeGreaterThan(45);
    expect(speed!.vc1Fps).toBeLessThanOrEqual(50.01);
    // the probe leaves no decoder worker running
    expect(wasm.live()).toBe(0);

    const without = await harness(undefined, { noOpen: true });
    await without.player.handle({ type: 'probeVideoDecoder' });
    expect(speedEvents(without)).toEqual([null]);
  });

  it('the better of two timed passes is kept, after an untimed warm-up', async () => {
    // each clip is decoded three times in a row (15 units each): the warm-up at 10 ms a unit, which would read 100 fps if it
    // were timed, then 20 ms (50 fps), then 40 ms (25 fps): the better timed pass is the answer
    let calls = 0;
    const cost: UnitCost = { get picture() { return [10, 20, 40][Math.floor((calls++ % 45) / 15)]!; }, skipped: 0 };
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), cost);
    const h = await harness(undefined, {
      noOpen: true,
      videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), bench: { mpeg2Url: 'a', vc1Url: 'b', fetchBytes: async (url) => (url === 'a' ? benchClip(0x00, 15) : benchClip(0x0d, 15)) } }),
    });
    await probe(h);
    const [speed] = speedEvents(h);
    expect(speed!.mpeg2Fps).toBeGreaterThan(45);
    expect(speed!.mpeg2Fps).toBeLessThanOrEqual(50.01);
    expect(speed!.vc1Fps).toBeGreaterThan(45);
    expect(speed!.vc1Fps).toBeLessThanOrEqual(50.01);
    expect(speed!.clips).toBe('a|b');
  });

  it.each([
    ['the page is hidden', async (h: Harness) => h.player.handle({ type: 'visibility', hidden: true })],
    ['a disc is playing', async (h: Harness) => {
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc-mpeg2-interlaced') } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00004' });
      await untilPlaying(h);
    }],
  ])('a probe on a hidden page or during playback answers null and measures nothing (%s)', async (_what, setup) => {
    const wasm = fakeVideoWasm(realPictures);
    const fetched: string[] = [];
    const h = await harness(undefined, {
      noOpen: true,
      videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), bench: { mpeg2Url: 'a', vc1Url: 'b', fetchBytes: async (url) => { fetched.push(url); return benchClip(0, 3); } } }),
    });
    await setup(h);
    const created = wasm.created();
    await h.player.handle({ type: 'probeVideoDecoder' });
    await h.play(40, { render: false, audio: false });
    expect(speedEvents(h)).toEqual([null]);
    expect(fetched).toEqual([]);
    expect(wasm.created()).toBe(created);
  });

  it('a failed or timed-out probe is not kept: the next ask measures again', async () => {
    let reads = 0;
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), { picture: 20, skipped: 20 });
    const h = await harness(undefined, {
      noOpen: true,
      videoWasm: (nowMs) => ({
        ...wasm.deps(nowMs),
        bench: {
          mpeg2Url: 'a',
          vc1Url: 'b',
          // the first probe's first read fails, as a dropped connection would
          fetchBytes: async (url) => {
            if (reads++ === 0) throw new Error('offline');
            return url === 'a' ? benchClip(0x00, 15) : benchClip(0x0d, 15);
          },
        },
      }),
    });
    await probe(h);
    expect(speedEvents(h)).toEqual([null]);
    await h.player.handle({ type: 'probeVideoDecoder' });
    await vi.waitFor(async () => {
      await h.play(20, { render: false, audio: false });
      expect(speedEvents(h)).toHaveLength(2);
    }, { timeout: 5000 });
    expect(speedEvents(h)[1]).toMatchObject({ moduleUrl: 'video.wasm', clips: 'a|b' });
    // a success is kept: a third ask is answered with it, with nothing read again
    const readsAfter = reads;
    await h.player.handle({ type: 'probeVideoDecoder' });
    await vi.waitFor(() => expect(speedEvents(h)).toHaveLength(3), { timeout: 2000 });
    expect(speedEvents(h)[2]).toEqual(speedEvents(h)[1]);
    expect(reads).toBe(readsAfter);
  });

  it('a probe the page hiding overlapped answers null and is not kept: its numbers would be too low', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), { picture: 20, skipped: 20 });
    const h = await harness(undefined, {
      noOpen: true,
      videoWasm: (nowMs) => ({
        ...wasm.deps(nowMs),
        bench: { mpeg2Url: 'a', vc1Url: 'b', fetchBytes: async (url) => (await gate, url === 'a' ? benchClip(0x00, 15) : benchClip(0x0d, 15)) },
      }),
    });
    await h.player.handle({ type: 'probeVideoDecoder' });
    await h.player.handle({ type: 'visibility', hidden: true });
    await h.player.handle({ type: 'visibility', hidden: false });
    release();
    await vi.waitFor(async () => {
      await h.play(20, { render: false, audio: false });
      expect(speedEvents(h)).toEqual([null]);
    }, { timeout: 5000 });
    // asked again with nothing in the way, it measures
    await h.player.handle({ type: 'probeVideoDecoder' });
    await vi.waitFor(async () => {
      await h.play(20, { render: false, audio: false });
      expect(speedEvents(h)).toHaveLength(2);
    }, { timeout: 5000 });
    expect(speedEvents(h)[1]).toMatchObject({ clips: 'a|b' });
  }, 15_000);

  it('a timed-out probe is not kept either: the next ask measures again', async () => {
    const timers: Array<{ ms: number; fn: () => void; live: boolean }> = [];
    let reads = 0;
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), { picture: 20, skipped: 20 });
    const h = await harness(undefined, {
      noOpen: true,
      setTimer: (ms, fn) => {
        const t = { ms, fn, live: true };
        timers.push(t);
        return () => void (t.live = false);
      },
      videoWasm: (nowMs) => ({
        ...wasm.deps(nowMs),
        bench: {
          mpeg2Url: 'a',
          vc1Url: 'b',
          // the first probe's read never answers
          fetchBytes: (url) => (reads++ === 0 ? new Promise<Uint8Array>(() => undefined) : Promise.resolve(url === 'a' ? benchClip(0x00, 15) : benchClip(0x0d, 15))),
        },
      }),
    });
    await h.player.handle({ type: 'probeVideoDecoder' });
    await vi.waitFor(() => expect(timers.some((t) => t.ms === 20_000 && t.live)).toBe(true), { timeout: 2000 });
    timers.find((t) => t.ms === 20_000 && t.live)!.fn();
    await vi.waitFor(() => expect(speedEvents(h)).toEqual([null]), { timeout: 2000 });
    await h.player.handle({ type: 'probeVideoDecoder' });
    await vi.waitFor(async () => {
      await h.play(20, { render: false, audio: false });
      expect(speedEvents(h)).toHaveLength(2);
    }, { timeout: 5000 });
    expect(speedEvents(h)[1]).toMatchObject({ moduleUrl: 'video.wasm', clips: 'a|b' });
  });

  it.each([
    ['its decoder does not open', () => ({ wasm: fakeVideoWasm(() => Promise.reject(new Error('video.wasm did not load'))), fetchBytes: async () => benchClip(0, 15) })],
    ['a clip cannot be fetched', () => ({ wasm: fakeVideoWasm(scriptedPictures({ interlaced: true })), fetchBytes: async (): Promise<Uint8Array> => Promise.reject(new Error('HTTP 404')) })],
    ['a clip decodes to no picture', () => ({ wasm: fakeVideoWasm(scriptedPictures({ interlaced: true })), fetchBytes: async () => new Uint8Array(0) })],
  ])('probeVideoDecoder answers null when %s', async (_what, make) => {
    const { wasm, fetchBytes } = make();
    const h = await harness(undefined, { noOpen: true, videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), bench: { mpeg2Url: 'a', vc1Url: 'b', fetchBytes } }) });
    await probe(h);
    expect(speedEvents(h)).toEqual([null]);
    expect(wasm.live()).toBe(0);
  });

  it.each([
    ['dies while playing', 'kill'],
    ['cannot open its decoder', 'open'],
  ] as const)('a worker that %s falls back to no picture', async (_what, how) => {
    const wasm = fakeVideoWasm(how === 'open' ? () => Promise.reject(new Error('video.wasm did not load')) : realPictures);
    const h = await openFixture('disc-mpeg2-interlaced', { videoWasm: wasm.deps });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00004' });
    await untilPlaying(h);
    if (how === 'kill') {
      await h.play(500);
      expect(h.drawn.length).toBeGreaterThan(5);
      expect(lastTelemetry(h)?.videoDecoderFailure).toBeNull();
      wasm.kill();
    }
    await vi.waitFor(async () => {
      await h.play(50);
      expect(troubles(h)).toEqual(['failed']);
    }, { timeout: 5000 });
    await untilPlaying(h);
    const drawn = h.drawn.length;
    const at = times(h).at(-1)!;
    await h.play(1000);
    expect(times(h).at(-1)! - at).toBeGreaterThan(500_000); // the clock runs on
    expect(h.drawn.length).toBe(drawn); // with no picture
    expect(noPicture(h)).toEqual([{ type: 'unsupported', kind: 'video', codec: 'MPEG-2 video', message: NO_PICTURE_MESSAGE, noPicture: true }]);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastTelemetry(h)).toMatchObject({ clockMode: 'audio', videoDecoder: null });
    // the reason stays in telemetry for the rest of the disc
    expect(lastTelemetry(h)?.videoDecoderFailure).toMatch(how === 'kill' ? /the decoder worker crashed/ : /video\.wasm did not load/);
    expect(lastState(h)).toBe('playing');
    expect(troubles(h)).toEqual(['failed']);
    if (how === 'kill') {
      // and goes with it: the disc opened again starts with none, decoding again
      await h.player.handle({ type: 'open', disc: { kind: 'files', entries: fixture('disc-mpeg2-interlaced') } });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00004' });
      await untilPlaying(h);
      await h.play(500);
      expect(lastTelemetry(h)?.videoDecoderFailure).toBeNull();
    }
  });

  it('a stream that never yields a picture falls back to no picture with the notice', async () => {
    // a decoder that takes every unit and never makes a picture: a VC-1 stream with no sequence header, or units it rejects
    const silent: VideoWorkerCoreDeps['openDecoder'] = async () => ({
      push: () => undefined,
      drain: () => [],
      flush: () => [],
      reset: () => undefined,
      setSkipNonReference: () => undefined,
      close: () => undefined,
    });
    const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.VC1, clipSeconds: 30, videoWasm: fakeVideoWasm(silent).deps });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    // with no picture to start on, the playlist waits in buffering: the bound counts that wait as well as playback
    await h.play(4000);
    expect(troubles(h)).toEqual([]);
    expect(noPicture(h)).toEqual([]);
    let waitedMs = 4000;
    while (troubles(h).length === 0 && waitedMs < 10_000) {
      await h.play(200);
      waitedMs += 200;
    }
    expect(troubles(h)).toEqual(['failed']);
    expect(waitedMs).toBeLessThanOrEqual(7000);
    await untilPlaying(h);
    await h.play(500);
    expect(noPicture(h)).toEqual([{ type: 'unsupported', kind: 'video', codec: 'VC-1', message: NO_PICTURE_MESSAGE, noPicture: true }]);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastTelemetry(h)).toMatchObject({ videoDecoder: null });
    expect(lastTelemetry(h)?.videoDecoderFailure).toMatch(/no picture came out/);
    expect(lastState(h)).toBe('playing');
  }, 30_000);

  it("a playlist starting mid-clip shows its first picture without decoding the clip's video before the keyframe", async () => {
    // the first play item's IN time is 20.5 s into a 26 s clip with an I picture every second: the read starts at the clip's
    // first packet (graphics muxed there), but only the I picture at 20 s and what follows it reach the decoder
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: false }), { picture: 10, skipped: 10 });
    const h = await harness(CodingType.LPCM, {
      clipSeconds: 26,
      videoWasm: wasm.deps,
      playlists: [{ id: '00000', clipIds: ['00001', '00002'], videoCodingType: CodingType.MPEG2_VIDEO, inSeconds: { 0: 20.5 } }],
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(h.drawn.length).toBeGreaterThan(5);
    expect(h.drawn[0]!).toBeGreaterThanOrEqual(0);
    expect(wasm.decoded[0]).toBe(-500_000); // the I picture at or before the IN time
    expect(wasm.decoded.every((t) => t >= -500_000)).toBe(true);
    expect(troubles(h)).toEqual([]);
    expect(noPicture(h)).toEqual([]);
  }, 30_000);

  it('a seek shows no picture before the next I picture', async () => {
    const h = await openFixture('disc-mpeg2-interlaced', { videoWasm: fakeVideoWasm(realPictures).deps });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00004' }); // open GOPs of 12, two B pictures between references
    await untilPlaying(h);
    await h.play(300);
    // the third GOP's I picture is at 24 frames; the two B pictures before it in presentation order follow it on the
    // disc and refer to the GOP before, which a decode starting here never had
    const iPictureUs = Math.round((24 * 3753.75) / 90) * 1000 / 1000;
    const from = h.drawn.length;
    await h.player.handle({ type: 'seek', timeUs: 1_001_000 });
    await untilPlaying(h);
    await h.play(500);
    const after = h.drawn.slice(from);
    expect(after.length).toBeGreaterThan(5);
    expect(Math.abs(after[0]! - 1_001_000)).toBeLessThanOrEqual(1000);
    expect(after.every((t) => t >= iPictureUs * 1000 - 1000)).toBe(true);
  });

  it('pictures late against the clock turn skipping on, and it turns off once caught up', async () => {
    const skip = skippingCalls();
    try {
      // 60 ms a picture is too slow for 24 fps; with B pictures skipped (24 ms each) it about keeps up
      const wasm = fakeVideoWasm(scriptedPictures({ interlaced: false }), { picture: 60, skipped: 24 });
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, videoWasm: wasm.deps });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(100);
        expect(skip.mock.calls.map((c) => c[0])).toContain(true);
      }, { timeout: 5000 });
      expect(lastTelemetry(h)?.videoDecoder?.skipped ?? 0).toBeGreaterThanOrEqual(0);
      wasm.cost.picture = 0;
      wasm.cost.skipped = 0;
      await vi.waitFor(async () => {
        await h.play(100);
        expect(skip.mock.calls.at(-1)?.[0]).toBe(false);
      }, { timeout: 5000 });
      await h.play(500);
      expect(lastTelemetry(h)?.videoDecoder).toMatchObject({ kind: 'wasm' });
      expect(lastTelemetry(h)!.videoDecoder!.skipped).toBeGreaterThan(0);
      expect(skip.mock.calls.at(-1)?.[0]).toBe(false);
      expect(troubles(h)).toEqual([]);
    } finally {
      skip.mockRestore();
    }
  }, 20_000);

  it('a skip is a cadence break for the deinterlacer', async () => {
    const pushed: FieldInput[] = [];
    const original = InterlacedVideo.prototype.push;
    const push = vi.spyOn(InterlacedVideo.prototype, 'push').mockImplementation(function (this: InterlacedVideo, input: FieldInput) {
      pushed.push(input);
      return original.call(this, input);
    });
    try {
      const breaks = vi.spyOn(CadenceDetector.prototype, 'cadenceBreak');
      const fake = recordingDeinterlace();
      const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true }), { picture: 60, skipped: 24 });
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, videoFormat: 4, videoWasm: wasm.deps, createDeinterlaceBackend: fake.factory });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(100);
        expect(pushed.some((i) => i.afterSkip)).toBe(true);
        // the detector gets the break once the marked frame is measured and fed to it
        expect(breaks.mock.calls.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
      // a frame marked afterSkip has a picture missing just before it; one not marked has none missing
      const frameUs = 1e6 * 1001 / 24_000;
      for (let i = 1; i < pushed.length; i++) {
        const gap = pushed[i]!.timestampUs - pushed[i - 1]!.timestampUs;
        if (gap <= 0) continue; // a seek or a new stream
        expect(pushed[i]!.afterSkip === true, `frame at ${pushed[i]!.timestampUs}`).toBe(gap > frameUs * 1.5);
      }
      breaks.mockRestore();
      expect(h.player.deinterlaceState.woven).toBeNull();
    } finally {
      push.mockRestore();
    }
  }, 20_000);

  it('brief skipping in heavy scenes never adds up to slow', async () => {
    const skip = skippingCalls();
    try {
      // heavy scenes of 3 s, too slow for every picture, between light ones of 1.5 s: skipping comes and goes, on for
      // well over 10 s in all but never for 10 s in a row
      const cost: UnitCost = { picture: 60, skipped: 24 };
      const wasm = fakeVideoWasm(scriptedPictures({ interlaced: false }), cost);
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, clipSeconds: 26, videoWasm: wasm.deps });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      for (let scene = 0; scene < 5; scene++) {
        cost.picture = 60;
        cost.skipped = 24;
        await h.play(3000);
        cost.picture = 0;
        cost.skipped = 0;
        await h.play(1500);
      }
      const turns = skip.mock.calls.map((c) => c[0]);
      expect(turns.filter((on) => on).length).toBeGreaterThanOrEqual(4);
      expect(turns.filter((on) => !on).length).toBeGreaterThanOrEqual(4);
      expect(times(h).at(-1)).toBeGreaterThan(20_000_000);
      expect(troubles(h)).toEqual([]);
    } finally {
      skip.mockRestore();
    }
  }, 60_000);

  it('ten seconds of continuous skipping is slow', async () => {
    // too slow even with B pictures skipped (84 ms for two frames of 83.4): skipping stays on, a little behind
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: false }), { picture: 60, skipped: 24 });
    const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, clipSeconds: 16, videoWasm: wasm.deps });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(8000);
    expect(troubles(h)).toEqual([]);
    await h.play(5000);
    expect(troubles(h)).toEqual(['slow']);
    await h.play(2000);
    expect(troubles(h)).toEqual(['slow']);
    expect(noPicture(h)).toEqual([]);
  }, 30_000);

  it('items of different size and scan type each play on their own path', async () => {
    // one playlist: a 1080i item, a 480i item (soft pulldown) and a 1080p item, from disc-mpeg2-interlaced's clips
    const files = buildSyntheticDisc({
      clips: [
        fixtureMpeg2Clip('disc-mpeg2-interlaced', '00001', '00001', 4, 4, 3003),
        fixtureMpeg2Clip('disc-mpeg2-interlaced', '00004', '00002', 1, 4, 4505),
        fixtureMpeg2Clip('disc-mpeg2-interlaced', '00005', '00003', 6, 1, 3754),
      ],
      playlists: [{ id: '00000', clipIds: ['00001', '00002', '00003'], videoCodingType: CodingType.MPEG2_VIDEO }],
    });
    const fake = recordingDeinterlace();
    const h = await harness(undefined, { noOpen: true, videoWasm: fakeVideoWasm(realPictures).deps, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(files) } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await vi.waitFor(async () => {
      await h.play(500);
      expect(times(h).at(-1)).toBeGreaterThan(10_000_000);
    }, { timeout: 20_000 });
    // the 1080i item's frames, then the 480i item's, went to the deinterlacer, its ring made again at each size
    expect(fake.made.slice(-2)).toEqual([[1920, 1080], [720, 480]]);
    expect(fake.uploads.filter((w) => w === 1920).length).toBeGreaterThan(60);
    expect(fake.uploads.filter((w) => w === 720).length).toBeGreaterThan(60);
    // the 1080p item's frames went to the presenter as they are
    expect(h.drawn.length).toBeGreaterThan(30);
    expect(h.drawn.every((t) => t >= 7_900_000)).toBe(true);
    expect(h.player.deinterlaceState.woven).toBeNull();
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 40_000);

  it('telemetry names the decoder in use', async () => {
    const h = await harness(CodingType.LPCM, {
      playlists: [
        { id: '00000', clipIds: ['00001'], videoCodingType: CodingType.MPEG2_VIDEO },
        { id: '00001', clipIds: ['00002'] },
        { id: '00002', clipIds: ['00002'], videoCodingType: CodingType.VC1 },
      ],
      videoWasm: fakeVideoWasm(scriptedPictures({ interlaced: false })).deps,
    });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    expect(lastTelemetry(h)?.videoDecoder).toEqual({ kind: 'wasm', decodeMs: 0, skipped: 0 });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
    await untilPlaying(h);
    await h.play(1000);
    expect(lastTelemetry(h)?.videoDecoder).toEqual({ kind: 'webcodecs', decodeMs: null, skipped: 0 });

    const none = await harness(CodingType.LPCM, { videoCodingType: CodingType.VC1 });
    await none.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(none);
    await none.play(1000);
    expect(lastTelemetry(none)?.videoDecoder).toBeNull();
  });

  it("a progressive item after an interlaced one keeps the presenter's queued-picture cap", async () => {
    // no audio, so nothing but the cap holds decoding back; item 1 (0-4 s) interlaced, item 2 (4-8 s) a progressive sequence
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: (t) => t < 4_000_000 }));
    const fake = recordingDeinterlace();
    const h = await harness(undefined, { videoCodingType: CodingType.MPEG2_VIDEO, videoFormat: 4, videoWasm: wasm.deps, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const presenter = (h.player as unknown as { presenter: { size: number } }).presenter;
    let most = 0;
    for (let i = 0; i < 200 && (times(h).at(-1) ?? 0) < 6_000_000; i++) {
      await h.play(50);
      if ((times(h).at(-1) ?? 0) > 4_500_000) most = Math.max(most, presenter.size);
    }
    expect(times(h).at(-1)).toBeGreaterThan(5_000_000);
    expect(h.drawn.some((t) => t >= 4_000_000)).toBe(true);
    // as for a progressive stream: maxQueuedFrames (8 on desktop) queued, plus what the decoder had in flight (8 at most)
    expect(most).toBeLessThanOrEqual(16);
  }, 20_000);

  it('the last interlaced frames are drawn when a progressive item follows', async () => {
    const rendered: number[] = [];
    const original = Deinterlacer.prototype.render;
    const render = vi.spyOn(Deinterlacer.prototype, 'render').mockImplementation(function (this: Deinterlacer, picture: Picture) {
      rendered.push(picture.timestamp);
      return original.call(this, picture);
    });
    try {
      const wasm = fakeVideoWasm(scriptedPictures({ interlaced: (t) => t < 4_000_000 }));
      const fake = recordingDeinterlace();
      const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, videoFormat: 4, videoWasm: wasm.deps, createDeinterlaceBackend: fake.factory });
      await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
      await untilPlaying(h);
      await vi.waitFor(async () => {
        await h.play(200);
        expect(times(h).at(-1)).toBeGreaterThan(4_500_000);
      }, { timeout: 10_000 });
      // item 1's last frame is at 95 frames of 24 fps; its fields are pictures up to half a frame after it
      expect(Math.max(...rendered)).toBeGreaterThanOrEqual(3_950_000); // 95 frames of 3750 ticks: 3 958 333 µs
      expect(h.drawn.some((t) => t >= 4_000_000)).toBe(true);
    } finally {
      render.mockRestore();
    }
  }, 20_000);

  it("a sequence header that changes the size within an item restarts the deinterlacer's ring at the new size", async () => {
    const fake = recordingDeinterlace();
    const wasm = fakeVideoWasm(scriptedPictures({ interlaced: true, size: (t) => (t < 1_000_000 ? [64, 36] : [32, 18]) }));
    const h = await harness(CodingType.LPCM, { videoCodingType: CodingType.MPEG2_VIDEO, videoFormat: 4, videoWasm: wasm.deps, createDeinterlaceBackend: fake.factory });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await vi.waitFor(async () => {
      await h.play(200);
      expect(times(h).at(-1)).toBeGreaterThan(2_000_000);
    }, { timeout: 10_000 });
    expect(fake.made.slice(-2)).toEqual([[64, 36], [32, 18]]);
    const drawnBefore = h.drawnPictures.length;
    await h.play(500);
    expect(h.drawnPictures.length).toBeGreaterThan(drawnBefore + 5);
    expect(fake.uploads.filter((w) => w === 32).length).toBeGreaterThan(20);
    expect(h.player.deinterlaceState.woven).toBeNull();
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  });
});

describe('Player angles', () => {
  // item 0: 2 s, one angle; item 1: 6 s, two angles (frames under and over 75 kB tell them apart; at that size a read is about a second, as on a disc); item 2: 2 s
  const angleDisc = (opts: { seamless?: boolean; uoMask?: number[]; movieObjects?: Uint8Array<ArrayBuffer> } = {}) => (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
    files.clear();
    const built = buildSyntheticDisc({
      clips: [
        syntheticClip('00001', 2, { audio: CodingType.LPCM }),
        syntheticClip('00002', 6, { audio: CodingType.LPCM, frameBytes: 60_000, angleChangePoints: true }),
        syntheticClip('00003', 6, { audio: CodingType.LPCM, frameBytes: 90_000, angleChangePoints: true }),
        syntheticClip('00004', 2, { audio: CodingType.LPCM }),
      ],
      playlists: [{ id: '00000', clipIds: ['00001', '00002', '00004'], uoMask: opts.uoMask, angles: { 1: { clipIds: ['00003'], seamless: opts.seamless ?? true } } }],
      movieObjects: opts.movieObjects,
      index: opts.movieObjects ? { firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [{ kind: 'hdmv', movieObjectId: 0 }] } : undefined,
    });
    for (const [path, bytes] of built) files.set(path, bytes);
  };
  const angleEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'angles' ? [{ count: e.count, selected: e.selected }] : []));
  /** The angle (1 or 2) of each decoded frame of the multi-angle item at or after `fromUs`, in decode order, as runs. */
  const angleRuns = (fromUs: number, start = 0): number[] => {
    const out: number[] = [];
    for (const c of decodedChunks.slice(start)) {
      if (c.timestamp < Math.max(fromUs, 2_000_000) - 1 || c.timestamp >= 8_000_000 - 1) continue;
      const angle = c.bytes > 75_000 ? 2 : 1;
      if (out.at(-1) !== angle) out.push(angle);
    }
    return out;
  };
  const clockUs = (h: Harness): number => lastTelemetry(h)?.clockUs ?? 0;

  it('tells the page the angles of the play item on screen, and changes angle seamlessly at the next angle change point', async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc() });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(angleEvents(h)).toEqual([{ count: 1, selected: 1 }]);
    // no angle to change to outside the multi-angle item
    await h.player.handle({ type: 'selectAngle', angle: 2 });
    expect(angleEvents(h)).toHaveLength(1);
    await h.play(2200);
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 1 });
    const before = h.events.length;
    await h.player.handle({ type: 'selectAngle', angle: 3 }); // the item has two
    await h.player.handle({ type: 'selectAngle', angle: 2 });
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 2 });
    await h.play(3000);
    // read on in the other angle's clip from a change point: no refill, and each part of the item decoded once
    expect(h.events.slice(before).some((e) => e.type === 'state' && e.state !== 'playing')).toBe(false);
    expect(angleRuns(0)).toEqual([1, 2]);
    const firstOfTwo = decodedChunks.find((c) => c.bytes > 75_000)!.timestamp;
    expect(firstOfTwo % 1_000_000).toBeLessThan(10_000); // an angle change point: a whole second into the item
    await h.play(3500);
    expect(angleEvents(h).at(-1)).toEqual({ count: 1, selected: 1 }); // the last item has one angle
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it('where the item does not allow a seamless change, re-reads at the current time in the new angle', async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc({ seamless: false }) });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(3500);
    const at = clockUs(h);
    const from = decodedChunks.length;
    await h.player.handle({ type: 'selectAngle', angle: 2 });
    await untilPlaying(h);
    await h.play(500);
    expect(angleRuns(0, from)).toEqual([2]);
    expect(Math.min(...decodedChunks.slice(from).map((c) => c.timestamp))).toBeGreaterThan(at - 1_100_000); // from the keyframe before
    expect(clockUs(h)).toBeGreaterThan(at);
  }, 30_000);

  it('an angle selected ahead of the multi-angle item is the one it is read at', async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc({ movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(300);
    expect(angleEvents(h).at(-1)).toEqual({ count: 1, selected: 1 });
    await h.play(2200);
    await h.player.handle({ type: 'selectAngle', angle: 2 });
    await h.play(500);
    // back to the start, with angle 2 still selected: the item's whole length comes from angle 2's clip
    const from = decodedChunks.length;
    await h.player.handle({ type: 'seek', timeUs: 0 });
    await untilPlaying(h);
    await h.play(2600);
    expect(angleRuns(0, from)).toEqual([2]);
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 2 });
    expect((h.player as unknown as { navRegs: { psrRead(i: number): number } }).navRegs.psrRead(3)).toBe(2);
  }, 30_000);

  const psr3 = (h: Harness): number => (h.player as unknown as { navRegs: { psrRead(i: number): number } }).navRegs.psrRead(3);

  it('a playlist starts at the angle its program set before it: a playlist start leaves PSR3 as it is', async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc({ movieObjects: buildMovieObjects([{ cmds: [asm.setStream(imm(0), imm(0x8002)), asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(300);
    expect(psr3(h)).toBe(2);
    expect(angleEvents(h).at(-1)).toEqual({ count: 1, selected: 1 }); // not used outside a multi-angle item
    await h.play(3000);
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 2 });
    expect(angleRuns(0)).toEqual([2]);
    expect(psr3(h)).toBe(2);
  }, 30_000);

  it('an angle the multi-angle item does not have becomes angle 1 as the item starts, and not before', async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc({ movieObjects: buildMovieObjects([{ cmds: [asm.setStream(imm(0), imm(0x8003)), asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(300);
    expect(psr3(h)).toBe(3);
    await h.play(3000);
    expect(psr3(h)).toBe(1);
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 1 });
    expect(angleRuns(0)).toEqual([1]);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it("a program's change to an angle the item on screen does not have is not taken", async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc({ movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(2500);
    await h.player.handle({ type: 'selectAngle', angle: 2 });
    const regs = (h.player as unknown as { navRegs: { psrWrite(i: number, v: number): number } }).navRegs;
    regs.psrWrite(3, 5);
    expect(psr3(h)).toBe(2);
    await h.play(500);
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 2 });
  }, 30_000);

  it("refuses the viewer's change where the disc masks it", async () => {
    const h = await harness(undefined, { mutateFiles: angleDisc({ uoMask: [0, 0, 0x01, 0, 0, 0, 0, 0], movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(2500);
    await h.player.handle({ type: 'selectAngle', angle: 2 });
    await h.play(1500);
    expect(h.events.some((e) => e.type === 'notice' && e.code === 'uo-masked')).toBe(true);
    expect(angleEvents(h).at(-1)).toEqual({ count: 2, selected: 1 });
    expect(angleRuns(0)).toEqual([1]);
  }, 30_000);
});

describe('Player picture-in-picture', () => {
  // one 6 s clip with a secondary video (units of 2 kB, the main video's are 300 bytes); its window is open from 1 s to 5 s
  const pipDisc = (opts: { uoMask?: number[]; movieObjects?: Uint8Array<ArrayBuffer> } = {}) => (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
    files.clear();
    const clip = syntheticClip('00001', 6, { audio: CodingType.LPCM });
    const built = buildSyntheticDisc({
      clips: [{ ...clip, secondaryVideo: [{ pid: 0x1b00, videoAus: clip.videoAus.map((_, i) => avcAu({ idr: i % 24 === 0, fill: 2000 })) }] }],
      playlists: [{ id: '00000', clipIds: ['00001'], uoMask: opts.uoMask, pip: { 0: { x: 1125, y: 525, lumaKey: 2, fromSeconds: 1, seconds: 4 } } }],
      movieObjects: opts.movieObjects,
      index: opts.movieObjects ? { firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [{ kind: 'hdmv', movieObjectId: 0 }] } : undefined,
    });
    for (const [path, bytes] of built) files.set(path, bytes);
  };
  const pipEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'secondaryVideo' ? [{ available: e.available, shown: e.shown }] : []));
  const secondaryDecoded = (from = 0): number[] => decodedChunks.slice(from).filter((c) => c.bytes > 1000).map((c) => c.timestamp);

  it('shows the window when the viewer turns it on, from the picture on screen, and only while the playlist has one open', async () => {
    const h = await harness(undefined, { mutateFiles: pipDisc() });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(pipEvents(h)).toEqual([{ available: false, shown: false }]);
    await h.player.handle({ type: 'setSecondaryVideo', on: true }); // no window yet
    await h.play(1000);
    expect(pipEvents(h).at(-1)).toEqual({ available: true, shown: false });
    expect(secondaryDecoded()).toEqual([]); // nothing is decoded while it is off
    expect(h.pipDraws).toEqual([]);
    await h.player.handle({ type: 'setSecondaryVideo', on: true });
    await h.play(1000);
    expect(pipEvents(h).at(-1)).toEqual({ available: true, shown: true });
    // decoded from the random access point before, drawn from the picture on screen on, at the metadata's place
    expect(Math.min(...secondaryDecoded())).toBe(1_000_000);
    expect(h.pipDraws.length).toBeGreaterThan(10);
    expect(Math.min(...h.pipDraws.map((d) => d.timestamp))).toBeGreaterThan(1_400_000);
    expect(h.pipDraws[0]).toMatchObject({ x: 1125, y: 525, lumaKey: 2 });
    expect(h.order).toContain('pip');
    await h.player.handle({ type: 'setSecondaryVideo', on: false });
    await h.play(100);
    const drawn = h.pipDraws.length;
    await h.play(500);
    expect(h.pipDraws.length).toBe(drawn);
    expect(pipEvents(h).at(-1)).toEqual({ available: true, shown: false });
    await h.player.handle({ type: 'setSecondaryVideo', on: true });
    await h.play(2500);
    // the window closed at 5 s
    expect(Math.max(...h.pipDraws.map((d) => d.timestamp))).toBeLessThan(5_000_000);
    expect(pipEvents(h).at(-1)).toEqual({ available: false, shown: false });
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it("follows the disc program's SET_SEC_STREAM, and comes back after a seek", async () => {
    // secondary video stream 1 with its display flag
    const h = await harness(undefined, { mutateFiles: pipDisc({ movieObjects: buildMovieObjects([{ cmds: [asm.setSecStream(imm(0xc0000001), imm(0)), asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(2000);
    expect(pipEvents(h).at(-1)).toEqual({ available: true, shown: true });
    expect(h.pipDraws.length).toBeGreaterThan(5);
    const drawn = h.pipDraws.length;
    await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
    await untilPlaying(h);
    await h.play(500);
    expect(h.pipDraws.length).toBeGreaterThan(drawn);
    expect(Math.min(...h.pipDraws.slice(drawn).map((d) => d.timestamp))).toBeGreaterThan(2_900_000);
  }, 30_000);

  it("refuses the viewer's change where the disc masks it", async () => {
    // user operation 28, secondary video enable/disable
    const h = await harness(undefined, { mutateFiles: pipDisc({ uoMask: [0, 0, 0, 0x08, 0, 0, 0, 0], movieObjects: buildMovieObjects([{ cmds: [asm.playPl(imm(0))] }]) }) });
    await untilPlaying(h);
    await h.play(1500);
    await h.player.handle({ type: 'setSecondaryVideo', on: true });
    await h.play(500);
    expect(h.events.some((e) => e.type === 'notice' && e.code === 'uo-masked')).toBe(true);
    expect(pipEvents(h).at(-1)).toEqual({ available: true, shown: false });
    expect(h.pipDraws).toEqual([]);
  }, 30_000);
});

describe('Player secondary audio', () => {
  /** The level of a tone of `hz` in the samples (Goertzel), as its amplitude. */
  const tone = (samples: readonly number[], hz: number): number => {
    const w = (2 * Math.PI * hz) / 48_000;
    let re = 0;
    let im = 0;
    samples.forEach((v, i) => {
      re += v * Math.cos(w * i);
      im += v * Math.sin(w * i);
    });
    return (2 * Math.hypot(re, im)) / Math.max(1, samples.length);
  };
  const audioEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'secondaryAudio' ? [{ available: e.available, on: e.on }] : []));
  const listen = async (h: Harness, ms: number): Promise<number[]> => {
    h.heard.left.length = 0;
    h.heard.on = true;
    await h.play(ms);
    h.heard.on = false;
    return [...h.heard.left];
  };

  it('plays an audio stream kept on a synchronous sub-path: listed as playable, read from its own clip', async () => {
    // the harness's playlist again with a second audio stream on a sub-path: each play item's is the other clip's sound
    const built = parseMpls(buildSyntheticDisc({
      clips: [syntheticClip('00001', 4, { audio: CodingType.LPCM }), syntheticClip('00002', 4, { audio: CodingType.LPCM })],
      playlists: [{ id: '00000', clipIds: ['00001', '00002'] }],
    }).get('BDMV/PLAYLIST/00000.mpls')!);
    const other = (n: number) => built.playItems[1 - n]!;
    const mpls = buildMpls({
      playItems: built.playItems.map((p) => ({
        clipId: p.clipId, inTime: p.inTime, outTime: p.outTime, connectionCondition: p.connectionCondition,
        video: [{ pid: 0x1011, codingType: CodingType.AVC }],
        audio: [{ pid: 0x1100, codingType: CodingType.LPCM }, { pid: 0x1100, codingType: CodingType.LPCM, streamType: 2, subPathId: 0, subClipId: 0 }],
      })),
      subPaths: [{ type: 5, items: built.playItems.map((p, n) => ({ clipId: other(n).clipId, inTime: other(n).inTime, outTime: other(n).outTime, syncPlayItemId: n, syncPts: p.inTime })) }],
    });
    const h = await harness(CodingType.LPCM, { extraFiles: { 'BDMV/PLAYLIST/00000.mpls': mpls } });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const tracks = h.events.flatMap((e) => (e.type === 'tracks' ? [e] : [])).at(-1)!;
    expect(tracks.audio.map((t) => t.playable)).toEqual([true, true]);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await untilPlaying(h);
    expect(h.events.flatMap((e) => (e.type === 'tracks' ? [e.selectedAudio] : [])).at(-1)).toBe(2);
    const heard = await listen(h, 800);
    // the tone of the sub-path's clip is heard, and nothing was refused
    expect(heard.some((v) => Math.abs(v) > 0.01)).toBe(true);
    expect(h.events.filter((e) => e.type === 'error' || e.type === 'unsupported')).toEqual([]);
    // through the change of play item, where the sub-path's second item takes over
    await h.player.handle({ type: 'seek', timeUs: 3_500_000 });
    await untilPlaying(h);
    const across = await listen(h, 1200);
    expect(across.slice(-2000).some((v) => Math.abs(v) > 0.01)).toBe(true);
  }, 30_000);

  // disc-pip: LPCM at 440 Hz with a Dolby Digital Plus secondary stream at 880 Hz, off as the disc starts
  it('mixes the secondary stream into the sound when the viewer turns it on, and stops when turned off', async () => {
    const h = await harness(undefined, { noOpen: true, createAudioDecoder: createAudioDecoderFactory(loadNodeAudioWasm) });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-pip')) } });
    await untilPlaying(h);
    const before = await listen(h, 800);
    expect(audioEvents(h)).toEqual([{ available: true, on: false }]);
    expect(tone(before, 440)).toBeGreaterThan(0.1);
    expect(tone(before, 880)).toBeLessThan(0.01);

    await h.player.handle({ type: 'setSecondaryAudio', on: true });
    await h.play(100);
    await untilPlaying(h);
    expect(audioEvents(h).at(-1)).toEqual({ available: true, on: true });
    await h.play(300);
    const mixed = await listen(h, 800);
    expect(tone(mixed, 880)).toBeGreaterThan(0.05); // the tone is at 1/16
    expect(tone(mixed, 440)).toBeGreaterThan(0.1);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');

    await h.player.handle({ type: 'setSecondaryAudio', on: false });
    await h.play(100);
    await untilPlaying(h);
    await h.play(300);
    const after = await listen(h, 800);
    expect(audioEvents(h).at(-1)).toEqual({ available: true, on: false });
    expect(tone(after, 880)).toBeLessThan(0.01);
    expect(tone(after, 440)).toBeGreaterThan(0.1);
    expect(h.underruns()).toBe(0);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it("follows the disc program's SET_SEC_STREAM and refuses the viewer where the disc masks the change", async () => {
    const disc = (files: Map<string, Uint8Array<ArrayBuffer>>): void => {
      files.clear();
      const clip = syntheticClip('00001', 4, { audio: CodingType.LPCM });
      const built = buildSyntheticDisc({
        clips: [{ ...clip, secondaryAudio: [dummyAudioStream(0x1a00, CodingType.DTSHD_SECONDARY, 4)] }],
        // user operation 30, secondary audio enable/disable
        playlists: [{ id: '00000', clipIds: ['00001'], uoMask: [0, 0, 0, 0x02, 0, 0, 0, 0] }],
        // secondary audio stream 1 with its flag
        movieObjects: buildMovieObjects([{ cmds: [asm.setSecStream(imm(0), imm(0xc0010000)), asm.playPl(imm(0))] }]),
        index: { firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 0 }, titles: [{ kind: 'hdmv', movieObjectId: 0 }] },
      });
      for (const [path, bytes] of built) files.set(path, bytes);
    };
    const decoded: number[] = [];
    const factory: AudioDecoderFactory = async (codingType, options) => {
      if (codingType !== CodingType.DTSHD_SECONDARY) return noWasmFactory(codingType, options);
      return {
        decode: (u) => {
          decoded.push(u.ptsUs);
          return { chunks: [{ ptsUs: u.ptsUs, sampleRate: 48_000, frames: 240, channels: ['FL', 'FR'], samples: new Float32Array(480).fill(0.5) }], failedFrames: 0 };
        },
        reset: () => undefined,
        close: () => undefined,
      };
    };
    const h = await harness(undefined, { mutateFiles: disc, createAudioDecoder: factory });
    await untilPlaying(h);
    await h.play(500);
    expect(audioEvents(h)).toEqual([{ available: true, on: true }]);
    expect(decoded.length).toBeGreaterThan(50);
    expect(h.audibleFrames.length).toBeGreaterThan(0);
    await h.player.handle({ type: 'setSecondaryAudio', on: false });
    await h.play(300);
    expect(h.events.some((e) => e.type === 'notice' && e.code === 'uo-masked')).toBe(true);
    expect(audioEvents(h).at(-1)).toEqual({ available: true, on: true });
  }, 30_000);
});

describe('Player capability registers', () => {
  const psr15 = (h: Harness): number => (h.player as unknown as { pgRegs: RegisterFile }).pgRegs.psrRead(15);

  it("say what the output and the decoders do, and follow a change while the disc is open", async () => {
    const h = await harness(CodingType.LPCM);
    // the harness's output is stereo and the desktop profile decodes TrueHD and DTS-HD whole
    expect(psr15(h)).toBe(0x0001 | 0x0004 | 0x0010 | 0x0040 | 0x0100 | 0x0400 | 0x1000 | 0x4000);
    await h.player.handle({ type: 'setMemoryProfile', profile: 'constrained' }); // cores only
    expect(psr15(h)).toBe(0x0001 | 0x0004 | 0x0010 | 0x0040 | 0x0100 | 0x1000);
    await h.player.handle({ type: 'attachAudio', ring: createRing(48_000, 2, 6) });
    expect(psr15(h)).toBe(0x0002 | 0x0008 | 0x0020 | 0x0080 | 0x0200 | 0x2000);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  });
});

describe('Player audio ring', () => {
  const ringOf = (h: Harness): number | undefined => (h.player as unknown as { ring: { readonly channels: number } | null }).ring?.channels;

  it('takes a ring that replaces the first while nothing plays, and keeps its own while a playlist does', async () => {
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'attachAudio', ring: createRing(48_000, 1) });
    await h.player.handle({ type: 'attachAudio', ring: createRing(48_000, 1, 6) });
    expect(ringOf(h)).toBe(6);
    const playing = await harness(CodingType.LPCM);
    await playing.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await playing.player.handle({ type: 'attachAudio', ring: createRing(48_000, 1, 8) });
    expect(ringOf(playing)).toBe(2);
  });
});

describe('Player night mode', () => {
  it('applies night mode to the writer it has and to one made later', async () => {
    const quiet = (): PcmChunk => ({ ptsUs: 0, sampleRate: 48_000, frames: 4, channels: ['FL', 'FR'], samples: new Float32Array(8).fill(0.01) });
    const writerOf = (player: Player): AudioWriter => (player as unknown as { audioWriter: AudioWriter }).audioWriter;
    const h = await harness(undefined, { noOpen: true });
    await h.player.handle({ type: 'setNightMode', on: true });
    const first = createRing(48_000, 1);
    await h.player.handle({ type: 'attachAudio', ring: first });
    writerOf(h.player).start(0);
    writerOf(h.player).enqueue(quiet());
    expect(ringViews(first).data[0]).toBeCloseTo(0.01 * 10 ** (8 / 20), 5);
    await h.player.handle({ type: 'setNightMode', on: false });
    const second = createRing(48_000, 1);
    await h.player.handle({ type: 'attachAudio', ring: second });
    writerOf(h.player).start(0);
    writerOf(h.player).enqueue(quiet());
    expect(ringViews(second).data[0]).toBeCloseTo(0.01, 6);
    await h.player.handle({ type: 'setNightMode', on: true });
    writerOf(h.player).enqueue({ ...quiet(), ptsUs: 1000, frames: 4800, samples: new Float32Array(9600).fill(0.01) });
    expect(ringViews(second).data[(48 + 4799) * 2]).toBeCloseTo(0.01 * 10 ** (8 / 20), 5); // eased in by then
  });
});

describe('Player with a 3D Blu-ray', () => {
  beforeEach(() => {
    vi.stubGlobal('VideoFrame', PictureFrame);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The access units of the synthetic two-view stream (fixtures/synthetic/mvc-es), 96 a view. */
  const threeD = (() => {
    const units = (file: string, delimiter: number): Uint8Array[] => {
      const bytes = new Uint8Array(readFileSync(new URL(`../../../fixtures/synthetic/mvc-es/${file}`, import.meta.url)));
      const starts: number[] = [];
      for (let i = 0; i + 4 < bytes.length; i++) if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1 && (bytes[i + 4]! & 31) === delimiter) starts.push(i);
      return starts.map((at, k) => bytes.subarray(at, starts[k + 1] ?? bytes.length));
    };
    return { base: units('base.264', 9), dependent: units('dependent.264', 24) };
  })();

  let mvcModule: Promise<MvcWasm> | null = null;
  /** A decoder worker's openDecoder with the committed mvc.wasm, recording what was opened. */
  function mvcDecoders() {
    const opened: Array<{ url: string; codec: number; baseViewIsRight: boolean }> = [];
    const openDecoder: VideoWorkerCoreDeps['openDecoder'] = async (url, codec, _timeoutMs, baseViewIsRight) => {
      opened.push({ url, codec, baseViewIsRight: baseViewIsRight === true });
      mvcModule ??= loadMvcWasm(readFileSync(new URL('../wasm/mvc/mvc.wasm', import.meta.url)));
      return new MvcWorkerDecoder(await mvcModule, { baseViewIsRight: baseViewIsRight === true });
    };
    return { opened, openDecoder };
  }
  async function open3d(opts: { mvc?: boolean; dropDependent?: boolean } = {}) {
    const decoders = mvcDecoders();
    const wasm = fakeVideoWasm(decoders.openDecoder);
    const h = await harness(undefined, {
      noOpen: true,
      videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), ...(opts.mvc === false ? {} : { mvcWasmUrl: 'mvc.wasm' }) }),
    });
    const files = fixtureDiscFiles('disc-3d');
    if (opts.dropDependent) files.delete('BDMV/STREAM/00002.m2ts');
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(files) } });
    return { h, wasm, opened: decoders.opened };
  }
  const notices = (h: Harness, code: string) => h.events.filter((e) => e.type === 'notice' && e.code === code);
  const stereoOf = (h: Harness) => lastTelemetry(h)?.stereo ?? null;

  it('plays a 3D playlist through the MVC decoder when a 3D output is chosen and the device decodes it in time', async () => {
    const { h, wasm, opened } = await open3d();
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1500);
    expect(opened).toEqual([{ url: 'mvc.wasm', codec: WasmVideoCodecIds.MVC, baseViewIsRight: false }]);
    expect(wasm.created()).toBe(1);
    expect(h.drawn.length).toBeGreaterThan(10);
    expect(stereoOf(h)).toMatchObject({ mode: 'side-by-side', playing: true, off: null });
    expect(stereoOf(h)!.pairs).toBeGreaterThan(10);
    expect(notices(h, 'stereo-failed')).toEqual([]);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it('plays it in 2D, with no 3D decoder, while 3D is off', async () => {
    const { h, wasm } = await open3d();
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(500);
    expect(wasm.created()).toBe(0);
    expect(stereoOf(h)).toMatchObject({ mode: 'off', playing: false, off: 'setting' });
  }, 30_000);

  it('plays it in 2D and says so once where the device is too slow', async () => {
    const { h, wasm } = await open3d();
    await h.player.handle({ type: 'setStereoOutput', mode: 'anaglyph', decodable: false });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(300);
    expect(wasm.created()).toBe(0);
    expect(notices(h, 'stereo-slow')).toHaveLength(1);
    expect(stereoOf(h)).toMatchObject({ mode: 'anaglyph', playing: false, off: 'slow' });
  }, 30_000);

  it('plays a 2D playlist as ever with a 3D output chosen', async () => {
    const { h, wasm } = await open3d();
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' });
    await untilPlaying(h);
    await h.play(300);
    expect(wasm.created()).toBe(0);
    expect(stereoOf(h)).toMatchObject({ playing: false, off: 'not-3d' });
    expect(notices(h, 'stereo-slow')).toEqual([]);
  }, 30_000);

  it('goes on with the base view and says so once when the dependent clip is missing', async () => {
    const { h } = await open3d({ dropDependent: true });
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1500);
    expect(notices(h, 'stereo-failed')).toHaveLength(1);
    expect(h.drawn.length).toBeGreaterThan(10);
    expect(stereoOf(h)).toMatchObject({ playing: false, off: 'failed' });
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);

  it('turning 3D on while the playlist plays opens it again in 3D once; a change of 3D mode opens nothing', async () => {
    const { h, wasm, opened } = await open3d();
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(1000);
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await untilPlaying(h);
    await h.play(500);
    expect(wasm.created()).toBe(1);
    expect(stereoOf(h)).toMatchObject({ mode: 'side-by-side', playing: true });
    expect(clockUs(h)).toBeGreaterThan(900_000); // it went on where it was
    await h.player.handle({ type: 'setStereoOutput', mode: 'anaglyph', decodable: true });
    await h.play(1200);
    expect(wasm.created()).toBe(1);
    expect(opened).toHaveLength(1);
    expect(stereoOf(h)).toMatchObject({ mode: 'anaglyph', playing: true });
    await h.player.handle({ type: 'setStereoOutput', mode: 'off', decodable: true });
    await untilPlaying(h);
    await h.play(300);
    expect(stereoOf(h)).toMatchObject({ mode: 'off', playing: false, off: 'setting' });
    expect(wasm.live()).toBe(0);
  }, 30_000);

  it('goes back to 2D, saying so once, when the 3D decoder falls behind for good', async () => {
    const decoders = mvcDecoders();
    const wasm = fakeVideoWasm(decoders.openDecoder, { picture: 90, skipped: 90 }); // a picture takes over two frames to decode
    const h = await harness(undefined, { noOpen: true, videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), mvcWasmUrl: 'mvc.wasm' }) });
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    const long = buildSyntheticDisc({
      clips: [
        { clipId: '00001', videoAus: Array.from({ length: 10 }, () => threeD.base).flat(), keyIndices: Array.from({ length: 40 }, (_, i) => i * 24), startPts: CLIP_START_PTS, audio: CodingType.LPCM },
        { clipId: '00002', videoAus: Array.from({ length: 10 }, () => threeD.dependent).flat(), keyIndices: Array.from({ length: 40 }, (_, i) => i * 24), startPts: CLIP_START_PTS, videoPid: 0x1012, videoCodingType: CodingType.MVC },
      ],
      playlists: [{ id: '00000', clipIds: ['00001'], dependentClipIds: ['00002'] }],
    });
    for (const [k, v] of long) files.set(k, v);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(files) } });
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.playStepped(16_000, { tickMs: 1000 / 60, audioStepMs: 1024 / 48 });
    expect(notices(h, 'stereo-slow')).toHaveLength(1);
    expect(stereoOf(h)).toMatchObject({ mode: 'side-by-side', playing: false, off: 'slow' });
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(lastState(h)).toBe('playing');
  }, 60_000);

  it("places the subtitle at the depth the disc gives its stream's offset sequence, picture by picture", async () => {
    // offset metadata as a disc's dependent view carries it at each group of pictures: sequence 1 at 6 pixels in
    // front for the first second, then 2 behind; sequence 0 at the screen
    const ofmd = (value: number): Uint8Array => {
      const user = [0x17, 0xee, 0x8c, 0x60, 0xf8, 0x4d, 0x11, 0xd9, 0x8c, 0xd6, 0x08, 0x00, 0x20, 0x0c, 0x9a, 0x66, 0x4f, 0x46, 0x4d, 0x44, 0x81, 0x00, 0x80, 0x1f, 0xff, 0xf0, 0x82, 24, 0x80, 0x00, ...Array<number>(24).fill(0x80), ...Array<number>(24).fill(value)];
      return Uint8Array.from([0, 0, 0, 1, 6, 37, user.length + 3, 0x40, 5, user.length, ...user, 0x80]);
    };
    const withOffsets = threeD.dependent.map((au, i) => (i % 24 === 0 ? Uint8Array.from([...au.subarray(0, 6), ...ofmd(i < 24 ? 6 : 0x82), ...au.subarray(6)]) : au));
    const subs = subtitleSegments({ x: 10 }).map((payload) => ({ pts: CLIP_START_PTS + 9_000, payload }));
    const decoders = mvcDecoders();
    const wasm = fakeVideoWasm(decoders.openDecoder);
    const h = await harness(undefined, { noOpen: true, videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), mvcWasmUrl: 'mvc.wasm' }) });
    const files = buildSyntheticDisc({
      clips: [
        { clipId: '00001', videoAus: threeD.base, keyIndices: [0, 24, 48, 72], startPts: CLIP_START_PTS, audio: CodingType.LPCM, pgStreams: [{ pid: 0x1200, lang: 'eng', units: subs }, { pid: 0x1201, lang: 'jpn', units: subs }] },
        { clipId: '00002', videoAus: withOffsets, keyIndices: [0, 24, 48, 72], startPts: CLIP_START_PTS, videoPid: 0x1012, videoCodingType: CodingType.MVC },
      ],
      playlists: [{ id: '00000', clipIds: ['00001'], dependentClipIds: ['00002'], pgOffsetSequences: [0, 1] }],
    });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(files) } });
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const depth = (us: number): number => (h.player as unknown as { pgDepth(us: number): number }).pgDepth(us);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 2 } });
    await h.play(1500);
    expect(stereoOf(h)?.playing).toBe(true);
    expect(depth(500_000)).toBe(6);
    expect(depth(1_200_000)).toBe(-2);
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } });
    await h.play(100);
    expect(depth(500_000)).toBe(0); // the first stream's sequence sits at the screen
    await h.player.handle({ type: 'selectSubtitle', choice: { kind: 'off' } });
    await h.play(100);
    expect(depth(500_000)).toBe(0);
  }, 30_000);

  it('splits the picture for a 3D disc only: a 2D disc is drawn whole with a split mode chosen', async () => {
    const flat = await harness(CodingType.LPCM);
    await flat.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await flat.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(flat);
    await flat.play(200);
    expect(flat.stereoModes.at(-1)).toBe('off');
    const { h } = await open3d();
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00001' }); // the 3D disc's 2D playlist: drawn in both halves
    await untilPlaying(h);
    await h.play(200);
    expect(h.stereoModes.at(-1)).toBe('side-by-side');
  }, 30_000);

  it('goes back to 2D once, and says so, when the 3D decoder fails, without blanking other playlists', async () => {
    const tried: string[] = [];
    const wasm = fakeVideoWasm(async (url) => {
      tried.push(url);
      throw new Error('the module could not be fetched');
    });
    const h = await harness(undefined, { noOpen: true, videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), mvcWasmUrl: 'mvc.wasm' }) });
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: discEntries(fixtureDiscFiles('disc-3d')) } });
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await h.play(3000);
    expect(tried).toEqual(['mvc.wasm']); // one try, no loop
    expect(notices(h, 'stereo-failed')).toHaveLength(1);
    expect(notices(h, 'stereo-slow')).toEqual([]);
    expect(h.drawn.length).toBeGreaterThan(10);
    expect(lastState(h)).toBe('playing');
    expect(stereoOf(h)).toMatchObject({ playing: false, off: 'failed' });
    expect(h.events.some((e) => e.type === 'videoDecoderTrouble')).toBe(false);
    // the MPEG-2 and VC-1 decoder is not counted as failed on this disc
    expect((h.player as unknown as { videoWasmFailed: boolean }).videoWasmFailed).toBe(false);
  }, 30_000);

  it('answers the 3D speed probe with 0 when the clip could not be decoded, and null when it would not measure', async () => {
    const wasm = fakeVideoWasm(async () => {
      throw new Error('the module could not be fetched');
    });
    const h = await harness(undefined, { noOpen: true, videoWasm: (nowMs) => ({ ...wasm.deps(nowMs), mvcWasmUrl: 'mvc.wasm', stereoBench: { h264Url: 'clip', fetchBytes: async () => threeD.base[0]! } }) });
    await h.player.handle({ type: 'probeStereoDecoder' });
    await vi.waitFor(() => expect(h.events.some((e) => e.type === 'stereoDecoderSpeed')).toBe(true));
    expect(h.events.find((e) => e.type === 'stereoDecoderSpeed')).toEqual({ type: 'stereoDecoderSpeed', speed: { fps: 0, moduleUrl: 'mvc.wasm' } });
    const none = await harness(undefined, { noOpen: true });
    await none.player.handle({ type: 'probeStereoDecoder' });
    expect(none.events.find((e) => e.type === 'stereoDecoderSpeed')).toEqual({ type: 'stereoDecoderSpeed', speed: null });
  }, 30_000);

  it('plays in 2D where no 3D decoder module was given', async () => {
    const { h, wasm } = await open3d({ mvc: false });
    await h.player.handle({ type: 'setStereoOutput', mode: 'side-by-side', decodable: true });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect(wasm.created()).toBe(0);
    expect(stereoOf(h)).toMatchObject({ playing: false, off: 'slow' });
  }, 30_000);
});

describe('Player on an SACD', () => {
  const SECTOR = 2048;
  const END_US = Math.round((245 * 1e6) / 75);
  const TRACK_3_US = Math.round((185 * 1e6) / 75);
  const times = (h: Harness): number[] => h.events.flatMap((e) => (e.type === 'time' ? [e.timeUs] : []));
  const lastTime = (h: Harness): number => times(h).at(-1) ?? -1;
  const tracksEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'tracks' ? [e] : []));
  const realAudio = createAudioDecoderFactory(loadNodeAudioWasm);
  /** The fixture's files, with `edit` applied to the image first. */
  function album(edit?: (image: Uint8Array) => void): Array<[string, File]> {
    const files = fixtureDiscFiles('disc-sacd');
    if (edit) {
      const image = files.get('disc-sacd.iso')!.slice();
      edit(image);
      files.set('disc-sacd.iso', image);
    }
    return discEntries(files);
  }
  /** The 5.1 area's third track made 30 frames long (its table and the table's copy): that area ends at 215 frames. */
  const shorterSurround = (image: Uint8Array): void => {
    for (const table of [1778, 5392]) image.set([0, 0, 30], table * SECTOR + 2 * SECTOR + 1028 + 4 * 2);
  };
  async function openAlbum(opts: Parameters<typeof harness>[1] = {}, memory?: Exclude<MemoryProfileName, 'desktop'>, entries = album(), start?: StartPoint): Promise<Harness> {
    const h = await harness(undefined, { createAudioDecoder: realAudio, ...opts, noOpen: true }, memory);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries }, ...(start ? { start } : {}) });
    return h;
  }
  async function playAlbum(opts: Parameters<typeof harness>[1] = {}, memory?: Exclude<MemoryProfileName, 'desktop'>, entries = album()): Promise<Harness> {
    const h = await openAlbum(opts, memory, entries);
    await h.player.handle({ type: 'playPlaylist', playlistId: 'A01' });
    await untilPlaying(h);
    return h;
  }

  it('opens the album with its title and plays it to its end on the audio clock, with no picture and no notice of one', async () => {
    const h = await openAlbum();
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'titles', albumTitle: 'Starfall Wanderer', playlists: [expect.objectContaining({ id: 'A01', name: 'Starfall Wanderer' })] }));
    h.order.length = 0;
    await h.player.handle({ type: 'playPlaylist', playlistId: 'A01' });
    expect(h.events).toContainEqual({
      type: 'chapters',
      playlistId: 'A01',
      durationUs: END_US,
      audioOnly: true,
      chapters: [
        { index: 0, startUs: 0, name: 'Lantern Road I' },
        { index: 1, startUs: 1_200_000, name: 'Lantern Road II' },
        { index: 2, startUs: TRACK_3_US, name: 'Lantern Road III' },
      ],
    });
    expect(tracksEvents(h).at(-1)).toEqual({
      type: 'tracks',
      selectedAudio: 1,
      audio: [
        expect.objectContaining({ index: 1, codec: 'DSD', name: 'Stereo', playable: true }),
        expect.objectContaining({ index: 2, codec: 'DSD (DST)', name: '5.1 surround', playable: true }),
      ],
    });
    // the canvas shows the background, not what a disc before left on it
    expect(h.order).toContain('video:null');
    await untilPlaying(h);
    // the clock is the ring's: a second of frames played is a second of album time
    const clockUs = (): number => (h.player as unknown as { clock: { nowUs(): number } }).clock.nowUs();
    const startedAt = clockUs();
    await h.play(1000);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
    expect(h.underruns()).toBe(0);
    expect(Math.abs(clockUs() - startedAt - 1_000_000)).toBeLessThan(50_000);
    expect(h.audibleFrames.length).toBeGreaterThan(0);
    await vi.waitFor(
      async () => {
        await h.play(100);
        expect(lastState(h)).toBe('ended');
      },
      { timeout: 10_000 },
    );
    expect(clockUs()).toBeGreaterThan(END_US - 100_000);
    // it ends once: nothing plays again after it
    await h.play(500);
    const opened = h.events.findIndex((e) => e.type === 'chapters');
    const after = h.events.slice(opened).flatMap((e) => (e.type === 'state' ? [e.state] : []));
    expect(after.filter((st) => st === 'ended')).toHaveLength(1);
    expect(after.slice(after.indexOf('ended'))).toEqual(['ended']);
    expect(h.events.filter((e) => e.type === 'error' || (e.type === 'unsupported' && e.kind === 'video') || e.type === 'notice')).toEqual([]);
    expect(h.drawn).toEqual([]);
  });

  it("skips to the next track's start", async () => {
    const h = await playAlbum();
    await h.player.handle({ type: 'nextChapter' });
    expect(times(h)).toContain(1_200_000);
    await h.play(200);
    expect(lastTime(h)).toBeGreaterThanOrEqual(1_200_000);
    expect(lastTime(h)).toBeLessThan(1_600_000);
  });

  it.each([
    ['inside track 2', 2_000_000],
    ["at track 2's start", 1_200_000],
    ['in the last tenth of a second', END_US - 100_000],
  ])('seeks %s, and pauses there', async (_name, atUs) => {
    const h = await playAlbum();
    await h.player.handle({ type: 'seek', timeUs: atUs });
    await untilPlaying(h);
    expect(times(h)).toContain(atUs);
    await h.player.handle({ type: 'pause' });
    const paused = lastTime(h);
    await h.play(300);
    expect(lastState(h)).toBe('paused');
    expect(lastTime(h)).toBe(paused);
    expect(paused).toBeGreaterThanOrEqual(atUs);
  });

  it('resumes at a place with the area it was playing', async () => {
    const h = await openAlbum({}, undefined, album(), { playlistId: 'A01', timeUs: 2_000_000, hdmv: null, playback: { psr1: 2, psr2: 0, psr3: 1 } });
    await untilPlaying(h);
    expect(times(h)[0]).toBe(2_000_000);
    expect(tracksEvents(h).at(-1)?.selectedAudio).toBe(2);
    await h.play(300);
    await h.player.handle({ type: 'readPlace' });
    const place = h.events.filter((e) => e.type === 'placeState').at(-1);
    expect(place).toMatchObject({ mode: 'none', title: null, gprs: null });
    if (place?.type !== 'placeState') throw new Error('no place');
    expect(place.psrs[1]).toBe(2);
  });

  it('switches area at the same time', async () => {
    const h = await playAlbum();
    await h.player.handle({ type: 'seek', timeUs: 2_000_000 });
    await untilPlaying(h);
    await h.play(200);
    const before = lastTime(h);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(tracksEvents(h).at(-1)?.selectedAudio).toBe(2);
    await untilPlaying(h);
    expect(lastTime(h)).toBeGreaterThanOrEqual(before - 50_000);
    expect(lastTime(h)).toBeLessThan(before + 300_000);
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
  });

  it("goes to the other area's last track when that area ends before the time it is switched at", async () => {
    const h = await playAlbum({}, undefined, album(shorterSurround));
    await h.player.handle({ type: 'seek', timeUs: 3_000_000 });
    await untilPlaying(h);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(times(h).at(-1)).toBe(TRACK_3_US);
    await untilPlaying(h);
    expect(lastTime(h)).toBeLessThan(3_000_000);
  });

  /** The 5.1 area's second track starting 5 frames later (0:01:36): the areas still line up. */
  const nearlyAligned = (image: Uint8Array): void => {
    for (const table of [1778, 5392]) image.set([0, 1, 36], table * SECTOR + 2 * SECTOR + 8 + 4 * 1);
  };
  const chaptersEvents = (h: Harness) => h.events.flatMap((e) => (e.type === 'chapters' ? [e] : []));

  it("marks the chapters at the playing area's own track starts, and moves them when the area changes", async () => {
    const TRACK_2_SURROUND_US = Math.round((95 * 1e6) / 75);
    const h = await playAlbum({ ringChannels: 2 }, undefined, album(nearlyAligned));
    expect(chaptersEvents(h).at(-1)?.chapters.map((c) => c.startUs)).toEqual([0, 1_200_000, TRACK_3_US]);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await untilPlaying(h);
    expect(chaptersEvents(h).at(-1)).toMatchObject({
      playlistId: 'A01',
      durationUs: END_US,
      audioOnly: true,
      chapters: [
        { index: 0, startUs: 0, name: 'Lantern Road I' },
        { index: 1, startUs: TRACK_2_SURROUND_US, name: 'Lantern Road II' },
        { index: 2, startUs: TRACK_3_US, name: 'Lantern Road III' },
      ],
    });
    // the next track is where the 5.1 area's own track starts
    await h.player.handle({ type: 'seek', timeUs: 0 });
    await untilPlaying(h);
    await h.player.handle({ type: 'nextChapter' });
    expect(times(h)).toContain(TRACK_2_SURROUND_US);
    await h.player.handle({ type: 'selectAudio', index: 1 });
    await untilPlaying(h);
    expect(chaptersEvents(h).at(-1)?.chapters.map((c) => c.startUs)).toEqual([0, 1_200_000, TRACK_3_US]);
  });

  it("gives an area's own end as the album's length while it plays", async () => {
    const h = await playAlbum({ ringChannels: 2 }, undefined, album(shorterSurround));
    expect(chaptersEvents(h).at(-1)?.durationUs).toBe(END_US);
    await h.player.handle({ type: 'selectAudio', index: 2 });
    await untilPlaying(h);
    expect(chaptersEvents(h).at(-1)?.durationUs).toBe(Math.round((215 * 1e6) / 75));
  });

  it('starts the stereo area on a stereo output and the 5.1 area on a 5.1 output', async () => {
    const stereo = await playAlbum({ ringChannels: 2 });
    expect(tracksEvents(stereo).at(-1)?.selectedAudio).toBe(1);
    const surround = await playAlbum({ ringChannels: 6 });
    expect(tracksEvents(surround).at(-1)?.selectedAudio).toBe(2);
    await surround.play(300);
    expect(surround.audibleFrames.length).toBeGreaterThan(0);
  });

  it.each(['constrained', 'constrained-lossless'] as const)('offers only the stereo area of a DST album on the %s profile', async (profile) => {
    const h = await playAlbum({ ringChannels: 6 }, profile);
    expect(tracksEvents(h).at(-1)).toEqual({ type: 'tracks', selectedAudio: 1, audio: [expect.objectContaining({ index: 1, name: 'Stereo' })] });
    await h.player.handle({ type: 'selectAudio', index: 2 });
    expect(tracksEvents(h).at(-1)?.selectedAudio).toBe(1);
  });

  /** The stereo area taken out of the master table and its copies: the image has only its 5.1 DST area. */
  const surroundOnly = (image: Uint8Array): void => {
    for (const master of [510, 520, 530]) image.fill(0, master * SECTOR + 64, master * SECTOR + 72);
  };
  /** The 5.1 area's second track moved 80 frames later (0:02:36): the areas no longer line up, so each is a playlist. */
  const unaligned = (image: Uint8Array): void => {
    for (const table of [1778, 5392]) image.set([0, 2, 36], table * SECTOR + 2 * SECTOR + 8 + 4 * 1);
  };

  it('offers and plays the 5.1 DST area of an album that has no other on the constrained profile', async () => {
    const h = await playAlbum({ ringChannels: 2 }, 'constrained', album(surroundOnly));
    expect(tracksEvents(h).at(-1)).toEqual({ type: 'tracks', selectedAudio: 1, audio: [expect.objectContaining({ index: 1, codec: 'DSD (DST)', name: '5.1 surround', playable: true })] });
    await h.play(300);
    expect(h.audibleFrames.length).toBeGreaterThan(0);
  });

  it('offers each area in its own playlist when the areas do not line up, on the constrained profile too', async () => {
    const h = await openAlbum({ ringChannels: 6 }, 'constrained', album(unaligned));
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'titles', playlists: [expect.objectContaining({ id: 'A01', name: 'Stereo' }), expect.objectContaining({ id: 'A02', name: '5.1 surround' })] }));
    await h.player.handle({ type: 'playPlaylist', playlistId: 'A01' });
    await untilPlaying(h);
    expect(tracksEvents(h).at(-1)).toEqual({ type: 'tracks', selectedAudio: 1, audio: [expect.objectContaining({ index: 1, codec: 'DSD', name: 'Stereo' })] });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'A02' });
    await untilPlaying(h);
    expect(tracksEvents(h).at(-1)).toEqual({ type: 'tracks', selectedAudio: 1, audio: [expect.objectContaining({ index: 1, codec: 'DSD (DST)', name: '5.1 surround' })] });
    expect(lastTelemetry(h)?.clockMode).toBe('audio');
  });

  it('refuses fast forward, fast reverse, slow motion and frame step', async () => {
    const h = await playAlbum();
    await h.player.handle({ type: 'scan', direction: 'forward' });
    await h.player.handle({ type: 'scan', direction: 'backward' });
    await h.player.handle({ type: 'slow' });
    expect(lastState(h)).toBe('playing');
    await h.player.handle({ type: 'pause' });
    const paused = lastTime(h);
    await h.player.handle({ type: 'frameStep' });
    await h.play(100);
    expect(h.events.filter((e) => e.type === 'scan')).toEqual([]);
    expect(lastTime(h)).toBe(paused);
  });
  describe('the visualizer', () => {
    const A4 = Math.round(((69 - 36) / 60) * 95);
    const A6 = Math.round(((93 - 36) / 60) * 95);
    const held = (h: Harness): number => (h.player as unknown as { visualizer: { analysis: { held: number } } | null }).visualizer?.analysis.held ?? 0;

    it('draws Beam at every presented frame with a new result, the one for the ring frame the audio clock is at', async () => {
      const h = await playAlbum();
      await h.play(600);
      const before = h.visualizerDraws.length;
      // one tick each, with the sound moving on between them (a result every 800 frames, a tick every 640)
      for (let i = 0; i < 10; i++) await h.play(STEP_MS);
      const stamps = h.visualizerDraws.slice(before).map((d) => d.frame!.stamp);
      expect(stamps.length).toBeGreaterThanOrEqual(7);
      expect(new Set(stamps).size).toBe(stamps.length);
      const playing = h.visualizerDraws.filter((d) => d.frame !== null && d.timeS > 0.2);
      expect(playing.length).toBeGreaterThan(10);
      for (const d of playing) {
        expect(d.mode).toBe('beam');
        // the output's latency is 0 here: the clock's ring frame is the frames played; the result drawn is the latest
        // stamped at or before it, and results come every 800 frames
        expect(d.frame!.stamp).toBeLessThanOrEqual(d.playedFrames);
        expect(d.playedFrames - d.frame!.stamp).toBeLessThan(800);
      }
      expect(playing.at(-1)!.frame!.peak).toBe(A4);
      expect(lastTelemetry(h)?.visualizer).toMatchObject({ mode: 'beam', step: 0, peakBand: A4 });
      expect(lastTelemetry(h)!.visualizer!.level).toBeGreaterThan(0.5);
    });

    it('shows the second track two octaves higher, and no peak in the silence at the end', async () => {
      const h = await playAlbum();
      await h.player.handle({ type: 'seek', timeUs: 1_500_000 });
      await untilPlaying(h);
      await h.play(600);
      expect(lastTelemetry(h)?.visualizer?.peakBand).toBe(A6);
      await h.player.handle({ type: 'seek', timeUs: END_US - 700_000 });
      await untilPlaying(h);
      await h.play(600);
      expect(lastTelemetry(h)?.visualizer?.peakBand).toBe(-1);
    });

    it('leaves the last picture while paused, drawing again only when asked to repaint, and clears the analysis and Score on a seek', async () => {
      const h = await playAlbum();
      await h.player.handle({ type: 'setVisualizer', mode: 'score' });
      await h.play(400);
      await h.player.handle({ type: 'pause' });
      await h.play(50);
      const paused = h.visualizerDraws.at(-1)!;
      const count = h.visualizerDraws.length;
      await h.play(300);
      expect(h.visualizerDraws).toHaveLength(count);
      await h.player.handle({ type: 'resize', width: 800, height: 450 });
      expect(h.visualizerDraws).toHaveLength(count + 1);
      expect(h.visualizerDraws.at(-1)).toEqual(paused);
      await h.play(100);
      expect(h.visualizerDraws).toHaveLength(count + 1);
      expect(paused.frame?.peak).toBe(A4);
      expect(held(h)).toBeGreaterThan(0);
      const clears = h.visualizerClears.count;
      await h.player.handle({ type: 'seek', timeUs: 2_000_000 });
      expect(h.visualizerClears.count).toBeGreaterThan(clears);
      const seekAt = h.visualizerDraws.length;
      await h.player.handle({ type: 'play' });
      await untilPlaying(h);
      await h.play(300);
      // nothing of the first track is drawn at the second's place
      const after = h.visualizerDraws.slice(seekAt);
      expect(after.every((d) => d.frame?.peak !== A4)).toBe(true);
      expect(after.at(-1)!.frame?.peak).toBe(A6);
      expect(after.every((d) => d.mode === 'score' && d.timeS >= 2)).toBe(true);
    });

    it('applies setVisualizer at once and reports it; off draws the background alone, and a switch back draws at once', async () => {
      const h = await playAlbum();
      await h.play(200);
      await h.player.handle({ type: 'pause' });
      await h.player.handle({ type: 'setVisualizer', mode: 'score' });
      expect(h.visualizerDraws.at(-1)?.mode).toBe('score');
      const offAt = h.visualizerDraws.length;
      await h.player.handle({ type: 'setVisualizer', mode: 'off' });
      expect(h.visualizerDraws.at(-1)).toMatchObject({ mode: 'off', frame: null });
      await h.player.handle({ type: 'play' });
      await h.play(600);
      // the background, drawn once: nothing changes on it
      expect(h.visualizerDraws.slice(offAt)).toEqual([expect.objectContaining({ mode: 'off', frame: null })]);
      expect(lastTelemetry(h)?.visualizer).toEqual({ mode: 'off', step: 0, level: 0, peakBand: -1 });
      await h.player.handle({ type: 'setVisualizer', mode: 'beam' });
      expect(h.visualizerDraws.at(-1)).toMatchObject({ mode: 'beam', frame: { peak: A4 } });
      expect(held(h)).toBeGreaterThan(0);
    });

    const step = (h: Harness): number => (h.player as unknown as { visualizer: { pacer: { step: number } } }).visualizer.pacer.step;
    /** A tick 40 ms after the one before: a presented picture late at 60 Hz. */
    const lateTick = (h: Harness): void => {
      h.clock.ms += 40;
      h.player.tick();
    };

    it('steps down after three late presented pictures in a row and back up after a second on time', async () => {
      const h = await playAlbum();
      await h.play(100);
      lateTick(h);
      lateTick(h);
      expect(step(h)).toBe(0);
      lateTick(h);
      expect(step(h)).toBe(1);
      expect(h.visualizerDraws.at(-1)!.step).toBe(1);
      await h.play(500);
      expect(step(h)).toBe(1);
      await h.play(600);
      expect(step(h)).toBe(0);
      expect(h.visualizerDraws.at(-1)!.step).toBe(0);
      await h.play(600);
      expect(lastTelemetry(h)?.visualizer?.step).toBe(0);
    });

    it('does not count the time across a pause or a hidden page, nor a repaint, as a presented picture', async () => {
      const h = await playAlbum();
      await h.play(100);
      await h.player.handle({ type: 'pause' });
      h.clock.ms += 1000;
      h.player.tick();
      h.clock.ms += 1000;
      await h.player.handle({ type: 'play' });
      await untilPlaying(h);
      await h.player.handle({ type: 'visibility', hidden: true });
      h.clock.ms += 1000;
      h.player.tick();
      h.clock.ms += 1000;
      await h.player.handle({ type: 'visibility', hidden: false });
      h.player.tick();
      await h.play(50);
      expect(step(h)).toBe(0);
      // a repaint between two late ticks neither presents a picture nor breaks the run
      lateTick(h);
      lateTick(h);
      h.clock.ms += 5;
      await h.player.handle({ type: 'resize', width: 640, height: 360 });
      h.clock.ms += 35;
      h.player.tick();
      expect(step(h)).toBe(1);
    });

    const frameMs = (h: Harness): number => (h.player as unknown as { visualizer: { pacer: { frameMs: number } } }).visualizer.pacer.frameMs;

    it("takes the display's interval from the pictures it presents, so a steady 30 Hz display stays at full quality, and forgets it at a seek", async () => {
      const h = await playAlbum();
      // from a seek on, the display ticks at 30 Hz
      await h.player.handle({ type: 'seek', timeUs: 0 });
      await h.playStepped(2000, { tickMs: 1000 / 30, audioStepMs: 1024 / 48 });
      expect(lastState(h)).toBe('playing');
      expect(step(h)).toBe(0);
      expect(frameMs(h)).toBeCloseTo(1000 / 30, 3);
      await h.player.handle({ type: 'seek', timeUs: 2_000_000 });
      await untilPlaying(h);
      // what follows is judged afresh, here against the harness's 60 Hz ticks
      expect(frameMs(h)).toBeLessThan(20);
    });

    it('starts a step down on the constrained profile', async () => {
      const h = await playAlbum({}, 'constrained');
      expect(h.visualizerDraws.at(-1)!.step).toBe(1);
    });
  });
});

describe('the visualizer outside an album', () => {
  const hasTap = (h: Harness): boolean => (h.player as unknown as { audioWriter: { hasTap: boolean } }).audioWriter.hasTap;

  it('is never drawn and never fed for a Blu-ray playlist, and telemetry says null', async () => {
    const h = await harness(CodingType.LPCM);
    await h.player.handle({ type: 'setVisualizer', mode: 'score' });
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    await h.play(300);
    expect(h.visualizerDraws).toEqual([]);
    expect((h.player as unknown as { visualizer: unknown }).visualizer).toBeNull();
    expect(hasTap(h)).toBe(false);
    expect(lastTelemetry(h)?.visualizer).toBeNull();
  });

  it('drops a visualizer left behind when a playlist starts, even by a path that skipped the teardown', async () => {
    const h = await harness(CodingType.LPCM);
    const left = { pacer: { resetInterval: () => {} } };
    (h.player as unknown as { visualizer: unknown }).visualizer = left;
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    expect((h.player as unknown as { visualizer: unknown }).visualizer).toBeNull();
    expect(h.visualizerReleases.count).toBe(1);
    expect(hasTap(h)).toBe(false);
  });

  it("lets the album's canvases and tap go when another disc opens, and draws again for the next album", async () => {
    const realAudio = createAudioDecoderFactory(loadNodeAudioWasm);
    const h = await harness(CodingType.LPCM, { createAudioDecoder: realAudio, noOpen: true });
    const album = discEntries(fixtureDiscFiles('disc-sacd'));
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: album } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'A01' });
    await untilPlaying(h);
    await h.play(200);
    expect(hasTap(h)).toBe(true);
    expect(h.visualizerReleases.count).toBe(0);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries } });
    expect(h.visualizerReleases.count).toBe(1);
    expect(hasTap(h)).toBe(false);
    await h.player.handle({ type: 'playPlaylist', playlistId: '00000' });
    await untilPlaying(h);
    const drawn = h.visualizerDraws.length;
    await h.play(200);
    expect(h.visualizerDraws).toHaveLength(drawn);
    await h.player.handle({ type: 'open', disc: { kind: 'files', entries: album } });
    await h.player.handle({ type: 'playPlaylist', playlistId: 'A01' });
    await untilPlaying(h);
    await h.play(300);
    expect(hasTap(h)).toBe(true);
    expect(h.visualizerDraws.length).toBeGreaterThan(drawn + 5);
    expect(h.visualizerDraws.at(-1)!.frame?.peak).toBe(52);
  });
});
