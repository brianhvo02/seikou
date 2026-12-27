// SPDX-License-Identifier: LGPL-3.0-or-later
import { Control, type RingViews } from '@seikou/engine/audio/ring';
import type { BdjProvider } from '@seikou/engine/bdj-provider';
import type { GraphicsPlaneReaderLike, WorkerLike } from '@seikou/engine/bdj-types';
import type { VideoCodecApi, VideoDecoderLike } from '@seikou/engine/decode/video-decoder';
import { flagsFromPicStruct, matrixByHeight, matrixFromCoefficients, type PlaneMatrix } from '@seikou/engine/deinterlace/field-input';
import { analyzeAvc, avcIsInterlaced, avcPicStruct, avcTiming, type AvcTiming } from '@seikou/bdmv/codecs/h264';
import { findParameterSets, readHevcSps } from '@seikou/bdmv/codecs/param-sets';
import { PQ_BRIGHT_OVER, PqLikelihood, pqColourTables } from '@seikou/engine/render/graphics-colour';
import { SDR_WHITE_NITS } from '@seikou/engine/render/tone-map';
import type { OverlayPlane } from '@seikou/pg';
import { DEINTERLACE_DELAY, InterlacedFeed, streamPictureUs } from './deinterlace';
import { sendMail, takeMail, type MailNatives } from './mail';

/** An answer to a request: its id, the HTTP status (0 when the network failed), the whole body, and Retry-After or ''. */
export type NetAnswer = readonly [id: number, status: number, body: Uint8Array<ArrayBuffer>, retryAfter: string];

/** The app's HTTP. An empty string stands for a header or a body that is not sent. */
export interface NetNatives {
  /** Starts a request; `id` names it in `netCancel` and in its answer. */
  netStart(id: number, url: string, range: string, authorization: string, body: string, method: string, contentType: string): void;
  /** Drops a request; it is never answered. */
  netCancel(id: number): void;
  /** The answers that have come since the last call. */
  netTake(): readonly NetAnswer[];
}

/** The app's hardware video decoder, which shows each picture itself at its time. Times are microseconds of the playlist. */
export interface VideoNatives {
  /** Takes one access unit. */
  vtDecode(data: Uint8Array, us: number, key: boolean, hevc: boolean): void;
  /** Drops the pictures not shown yet, and does what `vtDeinterlaceReset` does: another stream follows. */
  vtFlush(): void;
  /** The stream has ended: shows the pictures still inside the decoder. */
  vtDrain(): void;
}

/** A measurement's answer: its id, the ten counts in the order `metricsFromCounts` reads them (null when it failed), and the luma's pixels. */
export type MeasureAnswer = readonly [id: number, counts: Uint32Array | null, pixels: number];
/**
 * What the app's deinterlacer has to tell since the last call: the measurements answered, why it stopped ('' while it
 * works), the pictures it sent to the layer, and by how many microseconds the one furthest behind its time was late (0
 * when all were on time).
 */
export type DeinterlaceNews = readonly [answers: readonly MeasureAnswer[], failure: string, shown: number, lateUs: number];

/**
 * The app's side of deinterlacing. Pictures are named by their time in microseconds, slots by number from 0. But for
 * `vtCanDeinterlace`, `vtKeep`, `vtRate`, `vtDeinterlaceReset` and `vtDeinterlaceTake`, which act at once, a call is
 * queued and done in order on the app's own thread; none waits.
 */
export interface DeinterlaceNatives {
  /** Whether the app can deinterlace: a Metal device, and its shaders built. */
  vtCanDeinterlace(): boolean;
  /** Takes one H.264 access unit, as `vtDecode` does, whose picture is kept under its time and not shown. */
  vtKeep(data: Uint8Array, us: number, key: boolean): void;
  /** Puts the kept picture of `us` into `slot`, in place of what it held. Waits in the app, up to 2 s, for the decoder. */
  vtBind(slot: number, us: number): void;
  /** The kept picture of `us` is not wanted. */
  vtForget(us: number): void;
  /** Measures the luma of slot `cur` against `prev` and `next`; answered under `id`. */
  vtMeasure(id: number, prev: number, cur: number, next: number): void;
  /** Draws a picture: rows 0, 2, … of each plane from slot `even`, rows 1, 3, … from `odd`. */
  vtDrawRows(even: number, odd: number): void;
  /** Draws a picture of one field of `cur`, as `DrawPlan`'s `field` says; with `cheap` the other rows are line averages. */
  vtDrawField(prev: number, cur: number, next: number, parity: number, dspParity: number, intra: boolean, cheap: boolean): void;
  /** Sends the picture drawn last to the screen for `us`, lasting `durationUs`. */
  vtShow(us: number, durationUs: number): void;
  /**
   * Asks the television for `fps` pictures a second. Until the next flush or other parameter sets, the app then asks for
   * no rate of its own from the times of the units it shows as decoded.
   */
  vtRate(fps: number): void;
  /**
   * At once: drops every kept picture, every slot and every call still queued, and what `vtDeinterlaceTake` had to tell,
   * a failure included; no measurement asked before it is answered after it, and a `vtBind` still waiting for its
   * picture gives up without a failure. What is kept after it stays.
   */
  vtDeinterlaceReset(): void;
  vtDeinterlaceTake(): DeinterlaceNews;
}

/** The app's layers over the picture: 0 subtitles, 1 the disc's menu, 2 what Java draws. */
export interface OverlayNatives {
  /** A changed rectangle of a palette plane: four bytes a pixel (Y, Cr, Cb, transparency), in BT.601 or BT.709. */
  overlayRect(which: number, ycrcbt: Uint8Array, x: number, y: number, w: number, h: number, planeWidth: number, planeHeight: number, bt601: boolean): void;
  /**
   * A changed rectangle of Java's plane, read from `plane` itself (its header, then ARGB words). With `brightOver`
   * over 0 the pixels are converted as `overlayColours` said, if it has, and the answer counts the rectangle's
   * pixels that are not transparent and those of them with a channel over that code; with 0, and while nothing is
   * converted, they are shown as they are and nothing is answered.
   */
  overlayArgb(which: number, plane: ArrayBufferLike, x: number, y: number, w: number, h: number, planeWidth: number, planeHeight: number, brightOver: number): readonly [opaque: number, bright: number] | undefined;
  overlayHide(which: number): void;
  /**
   * From now on the pixels handed over are an Ultra HD disc's over HDR video, BT.2020 with the PQ curve, and the app
   * converts them by these tables (`PqColourTables`). What it shows already is handed over again by the caller.
   */
  overlayColours(nits: Float32Array, matrix: Float32Array, scale: Float32Array, scaleSteps: number, encode: Uint8Array): void;
  /** From now on the pixels handed over are shown as they are, as at the start. */
  overlayPlain(): void;
}

/**
 * The app's side of the still a disc's Java puts behind its menu, and of where Java has the video. A kept picture is
 * named by a whole number from 1. Rectangles are parts of the 16:9 screen, 0 to 1. `stillDecode` answers at once; the
 * others set a layer and never wait.
 */
export interface StillNatives {
  /** Decodes a PNG, JPEG or GIF file and keeps its picture: its id, width and height, or null when it is none of them, cannot be decoded or is too large. */
  stillDecode(file: Uint8Array): readonly [id: number, width: number, height: number] | null;
  /** The kept picture `id` is not wanted. One that is on the screen stays there until another is shown or it is hidden. */
  stillFree(id: number): void;
  /** Shows the kept picture `id` under the video, stretched to this rectangle, in place of any other. */
  stillShow(id: number, x: number, y: number, width: number, height: number): void;
  /** No still is shown. */
  stillHide(): void;
  /** The video is fitted, whole, into this rectangle. */
  videoPlace(x: number, y: number, width: number, height: number): void;
  /** The video fills the view again. */
  videoWhole(): void;
}

interface Timer {
  readonly due: number;
  readonly fn: () => void;
}

/** Timers and queued turns for a script engine that has none, on the clock `now` in milliseconds. They run when asked. */
export class EngineTimers {
  private readonly timers = new Map<number, Timer>();
  private readonly turns: (() => void)[] = [];
  private next = 1;

  constructor(private readonly now: () => number) {}

  /** `setTimeout`. */
  set(fn: () => void, ms = 0): number {
    this.timers.set(this.next, { due: this.now() + ms, fn });
    return this.next++;
  }

  /** `setInterval`; `clear` stops it. */
  every(fn: () => void, ms = 0): number {
    const id = this.next++;
    const again = (): void => {
      this.timers.set(id, {
        due: this.now() + ms,
        fn: () => {
          again();
          fn();
        },
      });
    };
    again();
    return id;
  }

  /** `clearTimeout` and `clearInterval`. */
  clear(id: number): void {
    this.timers.delete(id);
  }

  /** `setImmediate`: `fn` runs at the next `turn`. */
  soon(fn: () => void): void {
    this.turns.push(fn);
  }

  /** Runs the timers due now. One that throws leaves the others for the next call. */
  runDue(): void {
    const at = this.now();
    const due = [...this.timers].filter(([, timer]) => timer.due <= at);
    for (const [id, timer] of due) {
      if (this.timers.get(id) !== timer) continue;
      this.timers.delete(id);
      timer.fn();
    }
  }

  /** Runs the turns queued so far, and says whether more have been queued since. */
  turn(): boolean {
    for (const fn of this.turns.splice(0)) fn();
    return this.turns.length > 0;
  }

  /** Whether a turn is queued. */
  get waiting(): boolean {
    return this.turns.length > 0;
  }

  /** Milliseconds until the earliest timer is due, or -1 with none. */
  nextMs(): number {
    if (this.timers.size === 0) return -1;
    let due = Infinity;
    for (const timer of this.timers.values()) due = Math.min(due, timer.due);
    return Math.max(0, due - this.now());
  }
}

/** The header `name` of a request, from a plain object or a `Headers`; '' when it has none. */
function headerOf(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? '';
  const pairs = Array.isArray(headers) ? headers : Object.entries(headers);
  return pairs.find(([key]) => key!.toLowerCase() === name.toLowerCase())?.[1] ?? '';
}

function answerOf(status: number, body: Uint8Array<ArrayBuffer>, retryAfter: string): Response {
  const header = (name: string): string | null => (name.toLowerCase() === 'retry-after' && retryAfter !== '' ? retryAfter : null);
  const text = (): string => new TextDecoder().decode(body);
  const answer = {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: header, has: (name: string) => header(name) !== null },
    // the bytes stay readable, so a clone is the answer itself
    clone: () => answer,
    arrayBuffer: async () => body.buffer,
    text: async () => text(),
    json: async () => JSON.parse(text()) as unknown,
  };
  return answer as unknown as Response;
}

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException('aborted', 'AbortError');

/**
 * `fetch` over the app's HTTP, as far as the engine and the NAS client use it: a method, the Range, Authorization and
 * Content-Type headers, a text body (any other is refused), a signal; and of an answer its status, Retry-After and body.
 */
export class HttpBridge {
  private readonly waiting = new Map<number, { resolve(answer: Response): void; reject(err: unknown): void }>();
  private next = 1;

  constructor(private readonly net: NetNatives) {}

  readonly fetch: typeof globalThis.fetch = (input, init = {}) =>
    new Promise((resolve, reject) => {
      const { signal, headers, body } = init;
      if (signal?.aborted) return reject(abortReason(signal));
      if (body != null && typeof body !== 'string') return reject(new TypeError('only a text body can be sent'));
      const id = this.next++;
      this.waiting.set(id, { resolve, reject });
      this.net.netStart(
        id, String(input), headerOf(headers, 'Range'), headerOf(headers, 'Authorization'), body ?? '', init.method ?? 'GET',
        headerOf(headers, 'Content-Type'),
      );
      signal?.addEventListener('abort', () => {
        if (!this.waiting.delete(id)) return;
        this.net.netCancel(id);
        reject(abortReason(signal));
      });
    });

  /** Settles the requests the app has answers for. */
  pump(): void {
    for (const [id, status, body, retryAfter] of this.net.netTake()) {
      const asked = this.waiting.get(id);
      if (!asked) continue;
      this.waiting.delete(id);
      if (status === 0) asked.reject(new TypeError('network failed'));
      else asked.resolve(answerOf(status, body, retryAfter));
    }
  }
}

/** Pictures the engine is not told of yet, so that the hardware decoder has most of a second in hand. */
export const HELD_PICTURES = 12;

/** What the stand-in needs to deinterlace. */
export interface DeinterlaceHost {
  readonly native: DeinterlaceNatives;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
}

/** WebCodecs' decoder over the app's, with what the app's frame loop gives it. */
export interface NativeVideo extends VideoCodecApi {
  /** Takes what the app's deinterlacer has to tell. Each frame and between frames. */
  pump(): void;
  /** One frame of the app's loop: what the pictures shown since the last one say of the pacing. */
  tick(playing: boolean): void;
  /** The viewer seeked or skipped a chapter: video goes back to a picture a field. */
  userSeek(): void;
}

/** A frame's length in microseconds where the stream does not say: 29.97 a second. */
const FRAME_US = 1_001_000 / 30;

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * What the app does with the times of the units it shows as decoded: it counts them for the television's rate until it is
 * told one, and starts anew after a flush or other parameter sets. For all decoders together, as the app has one way out.
 */
interface UnitCount {
  counting: boolean;
  /** The parameter sets of the last key unit given to the app. */
  sets: Uint8Array | null;
}

/** One decoder's H.264 stream as far as deinterlacing goes: which of its units are kept, and the pictures made of them. */
class DeinterlacedStream {
  /** Made at the first interlaced parameter set; it serves every one after it. */
  private feed: InterlacedFeed | null = null;
  private sps: Uint8Array | null = null;
  private timing: AvcTiming | null = null;
  private matrix: PlaneMatrix = 'bt709';
  private interlaced = false;
  private retired = false;
  /** The picture length of the television's mode while there is no feed that has asked for one. */
  private pictureUs = FRAME_US / 2;

  constructor(private readonly host: DeinterlaceHost, private readonly count: UnitCount) {}

  /** Gives the app a unit whose picture is to be kept. False when the unit is to be shown as decoded. */
  keep(data: Uint8Array, us: number, key: boolean): boolean {
    // another parameter set takes effect only at a key unit, and looking for one means reading the whole unit
    if (key) this.readSets(data);
    if (!this.interlaced || !this.feed || this.failed) return false;
    this.host.native.vtKeep(data, us, key);
    this.count.counting = false;
    this.feed.add(us, flagsFromPicStruct(avcPicStruct(data, this.timing!)), this.matrix);
    return true;
  }

  /**
   * The app was given a unit to show as decoded. The units of an interlaced stream come at half the rate of the
   * television's mode for it, so the app is told the rate before it has counted them.
   */
  shown(): void {
    if (!this.interlaced || !this.count.counting) return;
    this.count.counting = false;
    this.host.native.vtRate(1e6 / (this.feed?.askedPictureUs ?? this.pictureUs));
  }

  pump(): void {
    this.feed?.pump();
  }

  tick(playing: boolean): void {
    this.feed?.tick(playing);
  }

  userSeek(): void {
    this.feed?.userSeek();
  }

  /** Units whose pictures the app keeps and that wait for a slot. */
  get waiting(): number {
    return this.feed?.waiting ?? 0;
  }

  /** The end of the stream: settles once every picture kept is shown. Null when there is nothing to wait for. */
  flush(): Promise<void> | null {
    return this.feed && !this.failed ? this.feed.flush() : null;
  }

  reset(): void {
    this.feed?.reset();
  }

  /** Another decoder was made: nothing more of this stream is kept, and what the app keeps from here on is not its to drop. */
  retire(): void {
    this.reset();
    this.pictureUs = this.feed?.askedPictureUs ?? this.pictureUs;
    this.feed = null;
    this.retired = true;
  }

  /** Whether the feed has given up: the decoder's units are shown as decoded from then on. */
  private get failed(): boolean {
    return this.feed !== null && this.feed.failure !== null;
  }

  private readSets(data: Uint8Array): void {
    const { sps, pps } = analyzeAvc(data);
    if (!sps) return;
    const sets = Uint8Array.from([sps, ...pps].flatMap((set) => [...set]));
    if (!(this.count.sets && sameBytes(sets, this.count.sets))) {
      this.count.sets = sets;
      this.count.counting = true;
    }
    if (!(this.sps && sameBytes(sps, this.sps))) this.start(sps.slice());
  }

  /** The units from here on come with other parameters: the frames before them become pictures first. */
  private start(sps: Uint8Array): void {
    this.sps = sps;
    void this.feed?.flush();
    this.interlaced = avcIsInterlaced(sps);
    if (!this.interlaced) return;
    this.timing = avcTiming(sps);
    const { tickSeconds, matrixCoefficients } = this.timing;
    this.matrix = matrixFromCoefficients(matrixCoefficients) ?? matrixByHeight(1080);
    // a tick is a field's length
    const frameDurationUs = tickSeconds === null ? FRAME_US : 2e6 * tickSeconds;
    this.pictureUs = streamPictureUs(frameDurationUs);
    if (this.feed || this.retired || !this.host.native.vtCanDeinterlace()) return;
    this.feed = new InterlacedFeed({ ...this.host, frameDurationUs });
  }
}

/**
 * WebCodecs' video decoder over the app's. The app shows each picture itself, so the engine is told that a picture came
 * out without ever holding one. It hears of the last `held` pictures late, as from a decoder with pictures still inside
 * it: it keeps only a third of a second of them ahead, which a busy moment in the script can outlast. The first picture
 * of a stream is told at once, as playback starts with it and a stream may be shorter than `held` pictures.
 *
 * With `deinterlace`, an interlaced H.264 stream is deinterlaced: the app keeps its pictures, and shows those the
 * engine's deinterlacer makes of them. It is decoded further ahead by as many pictures as that holds back. Without
 * it, and once it has failed, every stream is shown as decoded. Only the decoder made last deinterlaces: the app has one
 * set of slots, and pictures kept for an earlier decoder would wait for ever.
 */
export function hardwareVideo(native: VideoNatives, held = HELD_PICTURES, deinterlace: DeinterlaceHost | null = null): NativeVideo {
  /** The stream of the decoder made last. */
  let latest: DeinterlacedStream | null = null;
  /** Ends the stream of a decoder still open: its units are shown as decoded from then on. */
  let retire: (() => void) | null = null;
  const count: UnitCount = { counting: true, sets: null };
  const flushApp = (): void => {
    native.vtFlush();
    count.counting = true;
  };
  const create = (init: VideoDecoderInit): VideoDecoderLike => {
    // a new decoder is a new stream: pictures left from the last one would keep their later times ahead of the new ones.
    // the app then drops the last one's measurements too, which whoever waits for its end must not wait for
    retire?.();
    flushApp();
    const inside: EncodedVideoChunk[] = [];
    const stream = deinterlace && new DeinterlacedStream(deinterlace, count);
    latest = stream;
    let state: CodecState = 'unconfigured';
    let hevc = false;
    /** The stream's pictures are HDR with the PQ curve, as its first sequence parameter set says. */
    let pq = false;
    let first = true;
    /** Counts the streams begun: a flush from before a reset has nothing left to drain. */
    let streams = 0;
    const forget = (): void => {
      streams++;
      stream?.reset();
    };
    const superseded = (): void => {
      streams++;
      stream?.retire();
    };
    retire = superseded;
    const out = (chunk: EncodedVideoChunk): void =>
      init.output({
        timestamp: chunk.timestamp, displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080, close: () => undefined,
        colorSpace: { transfer: pq ? 'pq' : null },
      } as unknown as VideoFrame);
    return {
      get state() {
        return state;
      },
      // the app's decoder keeps up; what the engine has to wait for is the deinterlacer
      get decodeQueueSize() {
        return stream?.waiting ?? 0;
      },
      configure(config) {
        state = 'configured';
        hevc = /^(hvc|hev)/.test(config.codec);
      },
      decode(chunk) {
        // what makeChunk made: the unit's bytes are still there to read
        const { data } = chunk as unknown as { data: Uint8Array };
        const key = chunk.type === 'key';
        const kept = !hevc && stream !== null && stream.keep(data, chunk.timestamp, key);
        if (!kept) {
          native.vtDecode(data, chunk.timestamp, key, hevc);
          if (!hevc) stream?.shown();
        }
        if (first) {
          first = false;
          pq = hevc && hevcIsPq(data);
          out(chunk);
          return;
        }
        inside.push(chunk);
        const late = kept ? held + DEINTERLACE_DELAY : held;
        while (inside.length > late) out(inside.shift()!);
      },
      async flush() {
        while (inside.length > 0) out(inside.shift()!);
        const ending = stream?.flush();
        if (ending) {
          const of = streams;
          await ending;
          if (of !== streams) return;
        }
        native.vtDrain();
      },
      reset() {
        inside.length = 0;
        first = true;
        state = 'unconfigured';
        forget();
        flushApp();
      },
      close() {
        state = 'closed';
        forget();
        if (retire === superseded) retire = null;
      },
    };
  };
  return {
    create,
    isConfigSupported: async (config) => ({ supported: true, config }),
    makeChunk: (init) => init as unknown as EncodedVideoChunk,
    pump: () => latest?.pump(),
    tick: (playing) => latest?.tick(playing),
    userSeek: () => latest?.userSeek(),
  };
}

/** H.273's code point of the PQ curve (SMPTE ST 2084) among transfer characteristics. */
const TRANSFER_PQ = 16;

/** Whether an H.265 access unit carries a sequence parameter set that says its pictures have the PQ curve. */
export function hevcIsPq(unit: Uint8Array): boolean {
  try {
    const [sps] = findParameterSets(unit, 'hevc').sps;
    return sps !== undefined && readHevcSps(sps).colour?.transfer === TRANSFER_PQ;
  } catch {
    return false;
  }
}

/**
 * Hands the app a palette plane's changed rectangle, if it has one, as the plane holds it; with `whole`, all of the
 * plane. Says whether it did.
 */
export function copyOverlay(native: Pick<OverlayNatives, 'overlayRect'>, which: number, plane: OverlayPlane, whole = false): boolean {
  const changed = plane.takeDirty();
  const dirty = whole ? { x: 0, y: 0, w: plane.width, h: plane.height } : changed;
  if (!dirty) return false;
  const x = Math.max(0, dirty.x);
  const y = Math.max(0, dirty.y);
  const w = Math.min(plane.width, dirty.x + dirty.w) - x;
  const h = Math.min(plane.height, dirty.y + dirty.h) - y;
  if (w <= 0 || h <= 0) return false;
  // the app turns the plane's own bytes into colours: a whole screen took the script a third of a second
  const { px } = plane as unknown as { px: Uint8Array };
  const row = w * 4;
  const raw = new Uint8Array(row * h);
  for (let j = 0; j < h; j++) {
    const at = ((y + j) * plane.width + x) * 4;
    raw.set(px.subarray(at, at + row), j * row);
  }
  native.overlayRect(which, raw, x, y, w, h, plane.width, plane.height, plane.matrix === 'bt601');
  return true;
}

/**
 * How the app reads the colours of the three layers: as they are, or, once a picture of HDR video (the PQ curve) has
 * been shown, as an Ultra HD disc codes its subtitles and menus over such video, BT.2020 with the PQ curve, with
 * graphics white (203 cd/m2) as the layers' white. The reading is kept between playlists and while nothing plays,
 * until a picture says otherwise or the disc is closed; a change has every layer handed over again.
 */
export class OverlayColours {
  private pq = false;
  private readonly whole = [false, false];

  constructor(
    private readonly native: Pick<OverlayNatives, 'overlayColours' | 'overlayPlain'>,
    private readonly redrawJava: () => void,
  ) {}

  /** A picture the player shows (null: none). */
  video(frame: { readonly colorSpace?: { readonly transfer?: string | null } | null } | null): void {
    if (frame) this.set((frame.colorSpace?.transfer ?? null) === 'pq');
  }

  /** The disc is closed: the next one starts with its colours as they are. */
  reset(): void {
    this.set(false);
  }

  /** Whether the palette plane `which` (0 subtitles, 1 the menu) is to be handed over whole now; asked once a change. */
  takeWhole(which: 0 | 1): boolean {
    const whole = this.whole[which]!;
    this.whole[which] = false;
    return whole;
  }

  private set(pq: boolean): void {
    if (pq === this.pq) return;
    this.pq = pq;
    if (pq) {
      const t = pqColourTables(SDR_WHITE_NITS);
      this.native.overlayColours(t.nits, t.matrix, t.scale, t.scaleSteps, t.encode);
    } else this.native.overlayPlain();
    this.whole.fill(true);
    this.redrawJava();
  }
}

/** The app's layer Java's plane is drawn on. */
const BDJ_LAYER = 2;
/** The words of a graphics plane's header read here (`@seikou/bdj/graphics-plane`): its lock, size, dirty rectangle and version. */
const Plane = { Lock: 0, Width: 1, Height: 2, DirtyX0: 3, DirtyY0: 4, DirtyX1: 5, DirtyY1: 6, Version: 9 } as const;
/** A frame waits this long (ms) for Java to let go of the plane. */
const PLANE_WAIT_MS = 3;

/**
 * Java's graphics plane on the app's layer: each frame its changed rectangle, read by the app from the plane itself, as
 * converting a screen of pixels in the script took a quarter of a second. `lock` is given when Java runs on a thread of
 * its own: the plane is then held while it is read, and a frame that cannot have it soon leaves the drawing to the next.
 */
export class BdjPlaneView {
  private current: GraphicsPlaneReaderLike | null = null;
  private visible = false;
  /** The plane judged, and whether what Java draws on it looks coded for HDR: one that doesn't is never converted. */
  private judged: GraphicsPlaneReaderLike | null = null;
  private coded = new PqLikelihood();

  constructor(
    private readonly native: Pick<OverlayNatives, 'overlayArgb' | 'overlayHide'>,
    private readonly lock: { now(): number; napUs(us: number): void } | null,
    private readonly events: { drawn?(width: number, height: number): void; shown?(shown: boolean): void } = {},
  ) {}

  /** Whether Java has something on the screen. */
  get shown(): boolean {
    return this.visible;
  }

  /** Draws what changed. */
  draw(plane: GraphicsPlaneReaderLike): void {
    const header = new Int32Array(plane.buffer, 0, 16);
    const { lock } = this;
    if (lock) {
      const until = lock.now() + PLANE_WAIT_MS;
      while (Atomics.compareExchange(header, Plane.Lock, 0, 1) !== 0) {
        if (lock.now() >= until) return;
        lock.napUs(100);
      }
    }
    try {
      this.copy(plane, header);
    } finally {
      if (lock) Atomics.store(header, Plane.Lock, 0);
    }
    this.show(this.current === plane && plane.visible());
  }

  /** The next drawing hands the whole plane over again: the app reads its colours another way now. */
  redraw(): void {
    this.current = null;
  }

  /** Java has stopped: nothing of it stays on the screen. */
  clear(): void {
    this.current = null;
    this.visible = false;
    this.native.overlayHide(BDJ_LAYER);
  }

  private show(shown: boolean): void {
    if (shown === this.visible) return;
    this.visible = shown;
    if (!shown) this.native.overlayHide(BDJ_LAYER);
    this.events.shown?.(shown);
  }

  private copy(plane: GraphicsPlaneReaderLike, header: Int32Array): void {
    const whole = this.current !== plane;
    let [x0, y0, x1, y1] = [header[Plane.DirtyX0]!, header[Plane.DirtyY0]!, header[Plane.DirtyX1]!, header[Plane.DirtyY1]!];
    if (!whole && x1 < 0) return;
    header[Plane.DirtyX0] = 1920;
    header[Plane.DirtyY0] = 1080;
    header[Plane.DirtyX1] = -1;
    header[Plane.DirtyY1] = -1;
    if (whole) [x0, y0, x1, y1] = [0, 0, 1919, 1079];
    if (x1 < x0 || y1 < y0) return;
    // what copiedVersion() then tells the player
    (plane as unknown as { copied: number }).copied = header[Plane.Version]!;
    this.current = plane;
    const width = header[Plane.Width]!;
    const height = header[Plane.Height]!;
    if (this.judged !== plane) {
      this.judged = plane;
      this.coded = new PqLikelihood();
    }
    const size = [width || 1920, height || 1080] as const;
    const counted = this.native.overlayArgb(BDJ_LAYER, plane.buffer, x0, y0, x1 - x0 + 1, y1 - y0 + 1, ...size, this.coded.likely ? PQ_BRIGHT_OVER : 0);
    // ordinary colours after all: the whole plane again, as Java drew it
    if (counted && !this.coded.add(counted[0], counted[1])) this.native.overlayArgb(BDJ_LAYER, plane.buffer, 0, 0, 1920, 1080, ...size, 0);
    this.events.drawn?.(width, height);
  }
}

/** `AudioNatives.audioPushRing`. */
type PushRing = (ring: Float32Array, at: number, available: number, capacity: number, frames: number) => number;

/** The ring's counters: frames written and frames read. */
const WRITTEN = 0;
const READ = 1;

/**
 * Hands the output `frames` frames of the ring as the audio thread of a browser takes them (`renderChannels`), but the
 * app copies the samples. Answers the peak of what was handed over.
 */
export function pushFromRing(views: RingViews, push: PushRing, frames: number): number {
  const { counters, control, data, capacity } = views;
  Atomics.add(control, Control.Heartbeat, 1);
  if (Atomics.load(control, Control.DiscardRequest) === 1) {
    Atomics.store(counters, READ, Atomics.load(counters, WRITTEN));
    Atomics.store(control, Control.DiscardRequest, 0);
  }
  if (Atomics.load(control, Control.Playing) !== 1) return push(data, 0, 0, capacity, frames);
  const read = Number(Atomics.load(counters, READ));
  const available = Math.max(0, Math.min(frames, Number(Atomics.load(counters, WRITTEN)) - read));
  if (available < frames && Atomics.load(control, Control.Draining) !== 1) Atomics.add(control, Control.Underruns, 1);
  Atomics.store(counters, READ, BigInt(read + frames));
  return push(data, read % capacity, available, capacity, frames);
}

/** How long (ms) a disc's Java has to show something or pick a playlist here before the player gives it up. */
export const JAVA_START_MS = 60_000;

/**
 * `provider` giving a disc JAVA_START_MS, not 20 s, to show something or pick a playlist before the player falls back to its list
 * of titles: with no JIT, Java runs several times slower than in a browser.
 */
export function patientBdj(provider: BdjProvider): BdjProvider {
  return { ...provider, createSession: (deps) => provider.createSession({ ...deps, selectTimeoutMs: JAVA_START_MS }) };
}

/** BD-J workers in Java's own script engine, on its own thread, reached by mail. One runs at a time. */
export class JavaWorkers {
  private current: { readonly id: number; readonly worker: WorkerLike } | null = null;
  private made = 0;

  constructor(private readonly mail: MailNatives) {}

  /** A new worker, in the place of the last: what that one still sends is dropped. */
  createWorker(): WorkerLike {
    const id = ++this.made;
    const send = (m: unknown): void => sendMail(this.mail, { w: id, m });
    const worker: WorkerLike = {
      onmessage: null,
      postMessage: send,
      terminate: () => {
        send({ type: '$terminate' });
        if (this.current?.id === id) this.current = null;
      },
    };
    this.current = { id, worker };
    return worker;
  }

  /** Hands on the messages Java has sent, as a worker's `onmessage` gets them. */
  deliver(): void {
    for (const { w, m } of takeMail(this.mail) as { w: number; m: never }[]) {
      if (this.current?.id === w) this.current.worker.onmessage?.({ data: m } as unknown as MessageEvent);
    }
  }
}
