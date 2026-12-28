// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { encodedImageSize } from '@seikou/bdj/background';
import type { ScreenRect } from '@seikou/engine/bdj-types';
import type { FrameMetrics } from '@seikou/engine/deinterlace/cadence';
import { scriptKernels } from '@seikou/engine/audio/kernels';
import { COMB_CELL } from '@seikou/engine/deinterlace/metrics-cpu';
import type { JavaNatives, PlayerNatives } from './engine-host';
import type { DeinterlaceNatives, MeasureAnswer, NetAnswer, StillNatives } from './engine-parts';

/** The app's deinterlacer in memory, with what a test sets and looks at. */
export interface FakeDeinterlace {
  /** What `vtCanDeinterlace` answers; true to begin with. */
  can: boolean;
  /** Every deinterlacing call but `vtCanDeinterlace` and `vtDeinterlaceTake`, as `name arg arg …`, oldest first. */
  readonly calls: string[];
  /** The times of the units given to `vtDecode`, and to `vtKeep`, oldest first. */
  readonly decoded: number[];
  readonly kept: number[];
  /** The time bound to each slot. */
  readonly slots: Map<number, number>;
  /** How many pictures were bound before the one in `slot`: its place in the stream since the last reset. */
  indexOf(slot: number): number;
  /** The counts a measurement is answered with; a clean, still frame by default. Null fails it. */
  counts: (prev: number, cur: number, next: number) => Uint32Array | null;
  /** While false, measurements wait unanswered. */
  answering: boolean;
  /** Reported at the next take, once; a reset drops it. */
  failure: string;
  /** How late each picture shown from now on is. */
  lateUs: number;
  /** The pictures shown: the draw call that made each, its time and duration. */
  readonly shown: { readonly drawn: string; readonly us: number; readonly durationUs: number }[];
  /** The rates asked. */
  readonly rates: number[];
}

/** The pixels the fake says a luma plane has. */
export const FAKE_PIXELS = 1920 * 1080;

/** Counts that `metricsFromCounts` turns back into `m` for a top-field-first stream of `pixels` pixels, with both neighbours present. */
export function countsFor(m: FrameMetrics, pixels: number): Uint32Array {
  const window = 4 * COMB_CELL * COMB_CELL;
  // the evidence for an order is one sum over both neighbours: each is given half
  const evidence = [m.motionTff, m.motionBff, m.motionBff, m.motionTff].map((share) => (share * pixels) / 2);
  // the pairings only a bottom-field-first stream reads comb as the frame does
  const combs = [m.combWoven, m.combMatchPrev, m.combWoven, m.combWoven, m.combMatchNext].map((share) => share * window);
  return Uint32Array.from([...combs, ...evidence, m.diffPrev * pixels * 255], Math.round);
}

/** The deinterlacing calls in memory, and what `FakeNatives` gives a test of them. `decoded` is `vtDecode`'s to fill. */
function fakeDeinterlace(): { readonly natives: DeinterlaceNatives; readonly deinterlace: FakeDeinterlace; readonly drop: () => void } {
  /** The kept pictures not bound yet, by time. */
  const waiting = new Set<number>();
  const places = new Map<number, number>();
  let bound = 0;
  let answers: MeasureAnswer[] = [];
  let drawn: string | null = null;
  let news = { shown: 0, lateUs: 0 };
  const deinterlace: FakeDeinterlace = {
    can: true, calls: [], decoded: [], kept: [], slots: new Map(), shown: [], rates: [],
    indexOf: (slot) => places.get(slot) ?? -1,
    counts: () => new Uint32Array(10),
    answering: true, failure: '', lateUs: 0,
  };
  const call = (name: string, ...args: (number | boolean)[]): string => {
    const line = [name, ...args].join(' ');
    deinterlace.calls.push(line);
    return line;
  };
  /** The first failure is the one told: the app does nothing more after it. */
  const fail = (why: string): void => void (deinterlace.failure ||= why);
  const reads = (...slots: number[]): void => {
    for (const slot of slots) if (!deinterlace.slots.has(slot)) fail(`nothing in slot ${slot}`);
  };
  /** What a reset does, and a flush of the picture with it. */
  const drop = (): void => {
    waiting.clear();
    deinterlace.slots.clear();
    places.clear();
    bound = 0;
    answers = [];
    drawn = null;
    news = { shown: 0, lateUs: 0 };
    deinterlace.failure = '';
  };
  const natives: DeinterlaceNatives = {
    vtCanDeinterlace: () => deinterlace.can,
    vtKeep(data, us, key) {
      call('vtKeep', data.length, us, key);
      deinterlace.kept.push(us);
      waiting.add(us);
    },
    vtBind(slot, us) {
      call('vtBind', slot, us);
      if (!waiting.delete(us)) {
        fail(`no picture for ${us}`);
        return;
      }
      deinterlace.slots.set(slot, us);
      places.set(slot, bound++);
    },
    vtForget(us) {
      call('vtForget', us);
      waiting.delete(us);
    },
    vtMeasure(id, prev, cur, next) {
      call('vtMeasure', id, prev, cur, next);
      reads(prev, cur, next);
      answers.push([id, deinterlace.counts(prev, cur, next), FAKE_PIXELS]);
    },
    vtDrawRows(even, odd) {
      drawn = call('vtDrawRows', even, odd);
      reads(even, odd);
    },
    vtDrawField(prev, cur, next, ...how) {
      drawn = call('vtDrawField', prev, cur, next, ...how);
      reads(prev, cur, next);
    },
    vtShow(us, durationUs) {
      call('vtShow', us, durationUs);
      if (drawn === null) {
        fail('nothing drawn');
        return;
      }
      deinterlace.shown.push({ drawn, us, durationUs });
      drawn = null;
      news = { shown: news.shown + 1, lateUs: Math.max(news.lateUs, deinterlace.lateUs) };
    },
    vtRate(fps) {
      call('vtRate', fps);
      deinterlace.rates.push(fps);
    },
    vtDeinterlaceReset() {
      call('vtDeinterlaceReset');
      drop();
    },
    vtDeinterlaceTake() {
      const { shown, lateUs } = news;
      const { failure } = deinterlace;
      news = { shown: 0, lateUs: 0 };
      deinterlace.failure = '';
      return [deinterlace.answering ? answers.splice(0) : [], failure, shown, lateUs];
    },
  };
  return { natives, deinterlace, drop };
}

/** The app's stills in memory, with what a test sets and looks at. */
export interface FakeStills {
  /** The size `stillDecode` answers for a file, null to refuse it; the size in the file's header by default (`encodedImageSize`). */
  sizeOf: (file: Uint8Array) => { readonly width: number; readonly height: number } | null;
  /** The files given to `stillDecode`, oldest first. */
  readonly files: Uint8Array[];
  /** The kept pictures' sizes, by id. */
  readonly kept: Map<number, { readonly width: number; readonly height: number }>;
  /** The still on the screen and its rectangle; null for none. */
  shown: { readonly id: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** Where the video was placed; null for the whole view. */
  area: ScreenRect | null;
}

/** The still calls in memory, and what `FakeNatives` gives a test of them. Those that change the screen or free a picture go to `calls`. */
function fakeStills(calls: string[]): { readonly natives: StillNatives; readonly stills: FakeStills } {
  const stills: FakeStills = { sizeOf: encodedImageSize, files: [], kept: new Map(), shown: null, area: null };
  let last = 0;
  const call = (name: string, ...args: number[]): void => void calls.push([name, ...args].join(' '));
  const mustKeep = (id: number): void => {
    if (!stills.kept.has(id)) throw new Error(`no still ${id}`);
  };
  const natives: StillNatives = {
    stillDecode(file) {
      stills.files.push(file);
      const size = stills.sizeOf(file);
      if (!size) return null;
      stills.kept.set(++last, { width: size.width, height: size.height });
      return [last, size.width, size.height];
    },
    stillFree(id) {
      call('stillFree', id);
      mustKeep(id);
      stills.kept.delete(id);
    },
    stillShow(id, x, y, width, height) {
      call('stillShow', id, x, y, width, height);
      mustKeep(id);
      stills.shown = { id, x, y, width, height };
    },
    stillHide() {
      call('stillHide');
      stills.shown = null;
    },
    videoPlace(x, y, width, height) {
      call('videoPlace', x, y, width, height);
      stills.area = { x, y, width, height };
    },
    videoWhole() {
      call('videoWhole');
      stills.area = null;
    },
  };
  return { natives, stills };
}

/** What stands in for the app's native side of the player in tests, with what a test looks at. */
export interface FakeNatives {
  readonly natives: PlayerNatives;
  /** The calls that change what is on the screen, by name, oldest first. */
  readonly calls: string[];
  /** The last picture clock the app was given. */
  readonly clock: { us: number; playing: boolean };
  /** Frames of sound handed to the output that were not silence. */
  readonly heard: () => number;
  /** The layer of each palette rectangle drawn, oldest first. */
  readonly overlays: number[];
  /** Every line given to `log`. */
  readonly logged: string[];
  /** The display as the app reports it; a test changes it. */
  readonly display: { hdr: boolean };
  /** What the app was told of deinterlacing, and what it answers. */
  readonly deinterlace: FakeDeinterlace;
  /** The stills the app keeps and shows, and where the video is. */
  readonly stills: FakeStills;
  /** Moves the clock on. The output plays what it was given. */
  readonly advance: (ms: number) => void;
}

/** Natives in memory: no picture and no sound comes out, `fetch` answers the network, and time moves with `advance`. There is no Java unless `java` is given. */
export function fakeNatives(fetch: typeof globalThis.fetch, java: JavaNatives | null = null): FakeNatives {
  const calls: string[] = [];
  const overlays: number[] = [];
  const logged: string[] = [];
  const display = { hdr: false };
  const clock = { us: 0, playing: false };
  const answers: NetAnswer[] = [];
  const running = new Map<number, AbortController>();
  let now = 0;
  let pushed = 0;
  let played = 0;
  let heard = 0;
  const call = (name: string) => () => void calls.push(name);
  const { natives: deinterlacing, deinterlace, drop } = fakeDeinterlace();
  const { natives: stillCalls, stills } = fakeStills(calls);
  const natives: PlayerNatives = {
    now: () => now,
    log: (line) => void logged.push(line),
    displayHdr: () => display.hdr,
    readBin: (name) => new Uint8Array(readFileSync(new URL(`../../packages/engine/wasm/audio/${name}`, import.meta.url))),
    netStart(id, url, range, authorization, body, method, contentType) {
      const stop = new AbortController();
      running.set(id, stop);
      const headers = Object.entries({ Range: range, Authorization: authorization, 'Content-Type': contentType }).filter(([, value]) => value !== '');
      const lost = (): void => void (running.delete(id) && answers.push([id, 0, new Uint8Array(0), '']));
      fetch(url, { method, headers: Object.fromEntries(headers), signal: stop.signal, ...(body === '' ? {} : { body }) }).then(async (res) => {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (running.delete(id)) answers.push([id, res.status, bytes, res.headers.get('Retry-After') ?? '']);
      }).catch(lost);
    },
    netCancel(id) {
      running.get(id)?.abort();
      running.delete(id);
    },
    netTake: () => answers.splice(0),
    vtDecode: (_, us) => void deinterlace.decoded.push(us),
    ...deinterlacing,
    ...stillCalls,
    vtFlush: drop,
    vtDrain: () => {},
    vtClear() {
      calls.push('vtClear');
      drop();
    },
    vtResume: call('vtResume'),
    vtClock(us, playing) {
      clock.us = us;
      clock.playing = playing;
    },
    overlayRect: (which) => void overlays.push(which),
    overlayArgb: () => undefined,
    overlayHide: (which) => void calls.push(`hide ${which}`),
    overlayColours: call('overlayColours'),
    overlayPlain: call('overlayPlain'),
    audioPushRing(_ring, _at, available, _capacity, frames) {
      pushed += frames;
      heard += available;
      return 0;
    },
    audioPlayed: () => played,
    audioLatency: () => 0,
    audioRoute: () => ({
      channels: 2, maximum: 2, given: 2, tag: 0, labels: [], port: 'Speaker', note: '',
      engineChannels: 2, engineTag: null, described: [], bitmap: 0, waited: 0,
    }),
    audioOutputConfigure: () => {},
    audioOutputRelease: () => {},
    // an app built without the sound decoders: the engine plays from audio.wasm
    audioArena: () => null,
    audioOpen: () => 0,
    audioOpenRaw: () => 0,
    audioDecode: () => 0,
    audioChannels: () => 0,
    audioChannel: () => 0,
    audioSampleRate: () => 0,
    audioProfile: () => 0,
    audioReset: () => {},
    audioClose: () => {},
    // the app's sound loops, done here by the engine's own
    kernelMix: (...a) => (scriptKernels.mix(...a), true),
    kernelFilter: (...a) => scriptKernels.filter(...a),
    kernelInterleave: (...a) => (scriptKernels.interleave(...a), true),
    kernelDeinterleave: (...a) => (scriptKernels.deinterleave(...a), true),
    kernelAdd: (...a) => (scriptKernels.add(...a), true),
    java,
  };
  return {
    natives,
    calls,
    overlays,
    logged,
    display,
    deinterlace,
    stills,
    clock,
    heard: () => heard,
    advance(ms) {
      now += ms;
      played = Math.min(pushed, played + ms * 48);
    },
  };
}
