// SPDX-License-Identifier: LGPL-3.0-or-later
import { seikouBdjProvider } from '@seikou/bdj/provider';
import { GraphicsPlaneReader } from '@seikou/bdj/graphics-plane';
import { mixMatrix, outputLayout, type OutputChannels } from '@seikou/engine/audio/channel-map';
import { createRing, OUTPUT_SAMPLE_RATE, ringViews, type RingViews } from '@seikou/engine/audio/ring';
import type { ClassLibrarySource } from '@seikou/engine/bdj-types';
import { PlayerController, type AudioOutputLike, type WorkerLike } from '@seikou/engine/controller/player-controller';
import { createAudioDecoderFactory } from '@seikou/engine/decode/audio-decoder';
import { loadAudioWasm } from '@seikou/engine/decode/wasm-audio';
import type { MemoryProfileName } from '@seikou/engine/memory-profile';
import { Player, type PlayerDeps } from '@seikou/engine/player';
import type { EngineCommand, EngineEvent } from '@seikou/engine/protocol';
import {
  BdjPlaneView, OverlayColours, EngineTimers, HttpBridge, JavaWorkers, copyOverlay, hardwareVideo, patientBdj, pushFromRing,
  type DeinterlaceNatives, type NetNatives, type OverlayNatives, type StillNatives, type VideoNatives,
} from './engine-parts';
import type { MailNatives } from './mail';
import { nativeAudio, type AudioNatives as DecoderNatives } from './native-audio';
import { nativeKernels, type KernelNatives } from './native-kernels';
import { SoundTime, timedDecoders } from './sound-time';
import { StillScreen, tellingUnits } from './stills';

/** What the app reads of the route its sound takes. */
export interface AudioRoute {
  /** The channels the route can be played in: 6 or 8 only when the app knows which loudspeaker each is for. */
  readonly channels: 2 | 6 | 8;
  /** The most channels the route says it can take, and the channels it gave when asked for them. */
  readonly maximum: number;
  readonly given: number;
  /** The CoreAudio channel layout tag, and each channel's label. */
  readonly tag: number;
  readonly labels: readonly number[];
  /** The port's type, such as `HDMI`, never the device's name. */
  readonly port: string;
  /** Why the route could not be asked for its channels, or could not be asked for stereo again; else empty. */
  readonly note: string;
  /** The channels of the engine's output, and its layout's tag as it is: null when it has no layout. */
  readonly engineChannels: number;
  readonly engineTag: number | null;
  /** The labels of that layout's channel descriptions, and its channel bitmap where the tag points to one. */
  readonly described: readonly number[];
  readonly bitmap: number;
  /** Milliseconds the route was waited for after it was asked for its channels. */
  readonly waited: number;
}

/** The app's sound output: 48 kHz. Frames are counted from the app's start. */
export interface AudioNatives {
  /**
   * Queues `frames` frames: `available` of them from the interleaved `ring`, whose frames have the channels last given to
   * `audioOutputConfigure`, whose first is frame `at` and which wraps at `capacity` frames, then silence. Answers the peak.
   */
  audioPushRing(ring: Float32Array, at: number, available: number, capacity: number, frames: number): number;
  /** Frames of what was queued that the output has played. */
  audioPlayed(): number;
  /** Seconds between a frame being played and being heard. */
  audioLatency(): number;
  /** The route as it is now. */
  audioRoute(): AudioRoute;
  /**
   * What `audioPushRing` is given from now on: frames of `ringChannels` channels in the engine's order (`outputLayout`).
   * `fold`, where the route has another layout, is the gains from the ring's channels to the route's (`mixMatrix`, one
   * row for each of the route's); null puts each of the ring's channels on the route's loudspeaker of the same place.
   */
  audioOutputConfigure(ringChannels: number, fold: Float64Array | null): void;
  /** Puts the output away, with what it had queued, so that the route can be asked for its channels again. */
  audioOutputRelease(): void;
}

/** What Java needs of the app when it runs in a script engine of its own, on its own thread. */
export interface JavaNatives extends MailNatives {
  /** Sleeps this thread for `us` microseconds. */
  napUs(us: number): void;
  /** The graphics plane both threads see (`@seikou/bdj/graphics-plane`), cleared for a new session. */
  newPlane(): ArrayBufferLike;
  /** The class library Java boots from. */
  classLibrary(): Promise<ClassLibrarySource>;
}

/**
 * Everything the app installs for the player, called from the script's own thread. Names and arguments are the native
 * side's contract. A function called every frame must not wait.
 */
export interface PlayerNatives extends NetNatives, VideoNatives, DeinterlaceNatives, OverlayNatives, StillNatives, AudioNatives, DecoderNatives, KernelNatives {
  /** A monotonic clock in milliseconds. */
  now(): number;
  log(line: string): void;
  /** One of the app's own files: `audio.wasm`, the engine's sound decoders, for an app built without its own. */
  readBin(name: string): Uint8Array<ArrayBuffer>;
  /** The playlist's time in microseconds that is heard now, each frame, and whether it is moving. */
  vtClock(us: number, playing: boolean): void;
  /** Takes the picture off the screen: nothing is playing. */
  vtClear(): void;
  /** The app is back on the screen: shows again what the system dropped from the decoder meanwhile. */
  vtResume(): void;
  /** Whether the display shows HDR as things are now: the television, or its mode, can change while the app runs. */
  displayHdr(): boolean;
  /** Null where Java cannot run: a disc with Java menus then opens to the player's list of titles. */
  readonly java: JavaNatives | null;
}

/** The player's engine on the app's natives: what the app's frame loop calls, and what holds the time it lives by. */
export interface NativeEngine {
  readonly deps: PlayerDeps;
  /** The app's sound output. */
  readonly audio: AudioOutputLike;
  /** Whether the app decodes sound itself, fast enough for the lossless tracks; else it is audio.wasm that does. */
  readonly nativeSound: boolean;
  /** `fetch` over the app's HTTP. */
  readonly fetch: typeof globalThis.fetch;
  /** The engine's timers, which stand still while it is held: what the script's `setTimeout` is to be. */
  readonly timers: EngineTimers;
  /** One frame, sixty times a second: what has arrived, what is due, the sound, and the picture's clock. */
  frame(): void;
  /** What has arrived and is due between frames, the network's answers and the deinterlacer's. True when there is more to do now. */
  idle(): boolean;
  /** Milliseconds until `idle` has something to do, or -1 when nothing is waited for. */
  nextTimerMs(): number;
  /** Time stands still for the engine, whatever a disc allows of pausing. */
  hold(): void;
  /** Ends a hold: the engine goes on as if no time had passed. */
  release(): void;
  readonly held: boolean;
  /** While held, draws for a moment what a key changed in a menu; nothing plays on. */
  drawHeld(): void;
  /** The app is back on the screen. */
  shown(): void;
  /**
   * The sound's route changed, or the app made its output again: the route is read, and the ring folded to what it has
   * now; a ring of its own comes with the next disc.
   */
  routeChanged(): void;
  /** A disc is about to open: the route is read again, unless one is open still. */
  discOpening(): void;
  /**
   * The player is being given `ring`: from here on it is the one drained. False while a disc is open, whose player keeps
   * the ring it has.
   */
  attachRing(ring: SharedArrayBuffer): boolean;
  /** The ring a disc about to open is to be given first; null when the one drained has the route's channels. */
  ringForOpen(): SharedArrayBuffer | null;
  /** The viewer seeked or skipped a chapter. */
  userSeek(): void;
  /** `player` is what `frame` drives. */
  attach(player: Player): void;
  /** Whether the display shows HDR now. */
  displayHdr(): boolean;
  log(line: string): void;
  /** A disc is opening (true) or has closed (false), which clears the screen. */
  setOpen(open: boolean): void;
}

/** Frames kept queued in the output ahead of what it has played. */
const AHEAD_FRAMES = 0.35 * OUTPUT_SAMPLE_RATE;
/** The most and the fewest frames handed over at once. */
const MAX_PUSH_FRAMES = 24_000;
const MIN_PUSH_FRAMES = 128;
/** The playback clock stands still for up to this long (ms) without having stopped: it moves as sound is handed over. */
const CLOCK_STEP_MS = 400;
/** How long (ms) `drawHeld` draws: a disc's Java takes its time over a key. */
const DRAW_HELD_MS = 1000;
const RING_SECONDS = 2;

/** Reads the sound's route and logs it, unless the line is `said`: the channels it is played in, and the line. */
function logRoute(native: PlayerNatives, said = ''): { channels: AudioRoute['channels']; line: string } {
  const { port, maximum, given, tag, labels, channels, note, engineChannels, engineTag, described, bitmap, waited } = native.audioRoute();
  const read = `sound route: ${port}, up to ${maximum}, given ${given}, layout ${tag} [${labels.join(', ')}], playing ${channels}, `
    + `engine ${engineChannels} tag ${engineTag ?? 'none'} bitmap ${bitmap} [${described.join(', ')}], waited ${waited} ms`;
  const line = note ? `${read} (${note})` : read;
  if (line !== said) native.log(line);
  return { channels, line };
}

/**
 * The gains that play a ring of `ring` channels on a route of `route`, where that takes mixing: a stereo ring on a wider
 * route is its front pair as it is.
 */
function foldFor(ring: OutputChannels, route: OutputChannels): Float64Array | null {
  return ring === route || ring < 6 ? null : mixMatrix(outputLayout(ring), outputLayout(route));
}

/**
 * The sound's rings: the one drained, which has the channels the route had when it was made, and the one the next disc
 * is to have once the route has another count.
 */
class Rings {
  private route: OutputChannels;
  /** The route's last line in the log. */
  private said: string;
  private drained: SharedArrayBuffer;
  views: RingViews;
  /** The ring made for the route's count that the player has yet to take. */
  private made: SharedArrayBuffer | null = null;

  constructor(private readonly native: PlayerNatives) {
    ({ channels: this.route, line: this.said } = logRoute(native));
    this.drained = createRing(OUTPUT_SAMPLE_RATE, RING_SECONDS, this.route);
    this.views = ringViews(this.drained);
    this.configure();
  }

  /** A ring of the route's channels: the drained one while that has them. */
  current(): SharedArrayBuffer {
    if (this.views.channels === this.route) return this.drained;
    if (!this.made || ringViews(this.made).channels !== this.route) this.made = createRing(OUTPUT_SAMPLE_RATE, RING_SECONDS, this.route);
    return this.made;
  }

  drain(ring: SharedArrayBuffer): void {
    if (ring === this.drained) return;
    this.drained = ring;
    this.views = ringViews(ring);
    this.made = null;
    this.configure();
  }

  /** Reads the route. A line like the last is left out, but as a disc opens: a failing output has it read again and again. */
  routeChanged(opening: boolean): void {
    ({ channels: this.route, line: this.said } = logRoute(this.native, opening ? '' : this.said));
    this.configure();
  }

  private configure(): void {
    const ring = this.views.channels as OutputChannels;
    this.native.audioOutputConfigure(ring, foldFor(ring, this.route));
  }
}

/** The app's sound output for the controller: the ring that `frame` drains. The television's own volume is the volume. */
function audioOutput(rings: Rings): AudioOutputLike {
  return {
    ensureStarted: () => Promise.resolve(rings.current()),
    setVolume: () => undefined,
    setMuted: () => undefined,
    loadEffects: () => undefined,
    playEffect: () => undefined,
    onStateChange: () => undefined,
    get outputChannels() {
      return rings.views.channels;
    },
  };
}

/** The engine on `native`. It plays once `makeController` has attached its player. */
export function createNativeEngine(native: PlayerNatives): NativeEngine {
  const { java } = native;
  let awayMs = 0;
  /** When the hold began; null while not held. */
  let heldAt: number | null = null;
  /** The time the engine lives by: the app's, less the time it was held. It stands still while held. */
  const time = (): number => (heldAt ?? native.now()) - awayMs;

  const timers = new EngineTimers(time);
  const http = new HttpBridge(native);
  const workers = java ? new JavaWorkers(java) : null;
  const plane = new BdjPlaneView(native, java ? { now: native.now, napUs: java.napUs } : null);
  const colours = new OverlayColours(native, () => plane.redraw());

  let player: Player | null = null;
  /** The player's next tick, with its own guard around it, which `frame` runs. */
  let tick: (() => void) | null = null;
  let open = false;
  let state = '';
  /** While held, the engine draws until this time of the app's: what the viewer did to a menu shows. */
  let drawUntil = 0;
  /** Timers run from the first frame on, and not while held. */
  let live = false;
  /** Frames handed to the output, and the seconds until the last of them is heard. */
  let pushed = 0;
  let lead = 0;
  /** The playback clock's last time, and when it last moved. */
  let lastUs = -1;
  let movedAt = 0;

  // asked once a script (`nativeAudio`); audio.wasm is only read and compiled when a disc first needs it
  const decoders = nativeAudio(native);
  native.log(`sound decoders: ${decoders ? 'native' : 'audio.wasm (cores)'}`);
  const rings = new Rings(native);
  const soundTime = new SoundTime(native.now, (line) => native.log(line), () => rings.views.channels);

  const stills = new StillScreen(native, (line) => native.log(line));
  // interlaced units go to the app through the deinterlacer's natives, the others through the picture's
  const told = tellingUnits(native, () => stills.unitGiven());
  const video = hardwareVideo(told, undefined, { native: told, nowMs: time, log: (line) => native.log(line) });
  const deps: PlayerDeps = {
    emit: (event) => {
      if (event.type === 'state') state = event.state;
      if (event.type === 'playlistCleared') stills.playlistCleared();
    },
    videoCodecApi: video,
    nowMs: time,
    fetch: http.fetch,
    requestFrame: (run) => {
      tick = run;
    },
    createAudioDecoder: timedDecoders(createAudioDecoderFactory(() => (decoders ? Promise.resolve(decoders) : loadAudioWasm(native.readBin('audio.wasm')))), soundTime.time),
    audioMeter: soundTime.time,
    audioKernels: nativeKernels(native, (line) => native.log(line)),
    createCompositor: () => ({
      resize: () => undefined,
      drawVideo: (frame) => colours.video(frame as { colorSpace?: { transfer?: string | null } | null } | null),
      drawPg: (p) => void copyOverlay(native, 0, p, colours.takeWhole(0)),
      drawIg: (p) => void copyOverlay(native, 1, p, colours.takeWhole(1)),
      drawBdj: (p) => plane.draw(p),
      clearBdj: () => plane.clear(),
      setBackground: (still) => stills.setBackground(still),
      setVideoArea: (area) => stills.setVideoArea(area),
    }),
    ...(java && workers
      ? {
          bdj: patientBdj({
            ...seikouBdjProvider({ missing: [], createWorker: () => workers.createWorker(), loadClassLibrary: () => java.classLibrary(), decodeImage: stills.decode }),
            createGraphicsPlane: () => new GraphicsPlaneReader(java.newPlane() as ArrayBuffer),
          }),
        }
      : {}),
    // what a disc's program prints is not the app's to keep, but its failures are, and a still the engine refused
    bdjLog: (line) => {
      if (/error|exception|fail|background image (could not be decoded|.*is over the memory budget)/i.test(line)) native.log(`BD-J: ${line.slice(0, 160)}`);
    },
    setTimer: (ms, fn) => {
      const id = timers.set(fn, ms);
      return () => timers.clear(id);
    },
  };

  const runTick = (): void => {
    const run = tick;
    tick = null;
    run?.();
  };

  /** Keeps the output AHEAD_FRAMES ahead of what it has played. */
  const pushSound = (): void => {
    const played = native.audioPlayed();
    const need = Math.min(MAX_PUSH_FRAMES, Math.floor(played + AHEAD_FRAMES - pushed));
    if (need >= MIN_PUSH_FRAMES) {
      // of what is handed over, the frames of sound: the rest is the silence of a pause or a wait
      let sound = 0;
      soundTime.time('push', () =>
        pushFromRing(rings.views, (ring, at, available, capacity, frames) => {
          sound = available;
          return native.audioPushRing(ring, at, available, capacity, frames);
        }, need),
      );
      pushed += need;
      soundTime.played(sound);
    }
    lead = (pushed - played) / OUTPUT_SAMPLE_RATE + native.audioLatency();
  };

  const routeChanged = (opening = false): void => {
    rings.routeChanged(opening);
    // the app drops what it had queued when it makes its output again
    pushed = native.audioPlayed();
  };

  return {
    deps,
    audio: audioOutput(rings),
    nativeSound: decoders !== null,
    fetch: http.fetch,
    timers,
    frame() {
      workers?.deliver();
      http.pump();
      video.pump();
      live = heldAt === null;
      if (!live) {
        if (open && native.now() < drawUntil) runTick();
        return;
      }
      const at = time();
      timers.runDue();
      if (!open || !player) return;
      pushSound();
      runTick();
      video.tick(state === 'playing');
      const us = (player as unknown as { clock: { nowUs(): number } }).clock.nowUs();
      if (us !== lastUs) movedAt = at;
      lastUs = us;
      // the ring's sound is heard `lead` later, so the picture is held back by as much
      native.vtClock(us - lead * 1e6, state === 'playing' && at - movedAt < CLOCK_STEP_MS);
    },
    idle() {
      workers?.deliver();
      // the app wakes the script when a request finishes: its answer does not wait for the next frame
      http.pump();
      video.pump();
      if (live) timers.runDue();
      return timers.turn();
    },
    nextTimerMs: () => (timers.waiting ? 0 : live ? timers.nextMs() : -1),
    hold() {
      if (heldAt !== null) return;
      heldAt = native.now();
      drawUntil = 0;
      live = false;
      // the engine's time stands still, so the pacing would see no gap: pictures late on the way back would count
      video.tick(false);
      native.vtClock(lastUs - lead * 1e6, false);
    },
    release() {
      if (heldAt === null) return;
      awayMs += native.now() - heldAt;
      heldAt = null;
      pushed = native.audioPlayed();
    },
    drawHeld() {
      drawUntil = native.now() + DRAW_HELD_MS;
    },
    get held() {
      return heldAt !== null;
    },
    shown: () => native.vtResume(),
    routeChanged: () => routeChanged(),
    discOpening() {
      if (open) return;
      native.audioOutputRelease();
      routeChanged(true);
    },
    attachRing(ring) {
      if (open) return false;
      rings.drain(ring);
      return true;
    },
    ringForOpen() {
      const ring = rings.current();
      return open || ringViews(ring).channels === rings.views.channels ? null : ring;
    },
    userSeek: () => video.userSeek(),
    attach(p) {
      player = p;
    },
    displayHdr: () => native.displayHdr(),
    log: (line) => native.log(line),
    setOpen(next) {
      // the disc before has stopped, and the sound's times start over for this one
      soundTime.stop();
      open = next;
      if (next) {
        // what the output played meanwhile was silence of its own
        pushed = Math.max(pushed, native.audioPlayed());
        return;
      }
      state = '';
      lastUs = -1;
      native.vtClear();
      for (const which of [0, 1, 2]) native.overlayHide(which);
      colours.reset();
      stills.reset();
    },
  };
}

/** What `settled` waits for: a promise of each controller's, renewed with every command. */
const commands = new WeakMap<PlayerController, () => Promise<void>>();

/**
 * The site's controller over a player in this same script: a command reaches the player on the next turn, as from a
 * page to its worker, and the player's events come back the same way.
 */
export function makeController(native: NativeEngine, audio: AudioOutputLike, profile: MemoryProfileName): PlayerController {
  const soon = (fn: () => void): Promise<void> => Promise.resolve().then(fn);
  const worker: WorkerLike = {
    onmessage: null,
    postMessage(message) {
      const before = last;
      last = give(message as EngineCommand).then(() => before);
    },
  };
  let failure = '';
  /** Logs what following the player's events failed with, once in a row. An address's session token is left out. */
  const failed = (err: unknown): void => {
    const line = `player event failed: ${err instanceof Error ? err.message : String(err)}`.replace(/([?&]t=)[^&\s]*/g, '$1…');
    if (line !== failure) native.log(line);
    failure = line;
  };
  const player = new Player({
    ...native.deps,
    emit(event: EngineEvent) {
      native.deps.emit(event);
      void soon(() => worker.onmessage?.({ data: event } as MessageEvent)).catch(failed);
    },
  });
  native.attach(player);

  /** The disc the engine has been asked for last: a close that ends after another open leaves the screen to that one. */
  let opens = 0;
  let last: Promise<void> = Promise.resolve();
  const give = async (command: EngineCommand): Promise<void> => {
    const opened = command.type === 'open' || command.type === 'close' ? ++opens : opens;
    await soon(() => undefined);
    if (command.type === 'attachAudio' && !native.attachRing(command.ring)) return;
    if (command.type === 'open') {
      // a route can change without a word, as when another app's sound ends: each disc is given what it has then
      native.discOpening();
      // opened without the sound having been asked first: the ring its route needs goes to the player ahead of it
      const ring = native.ringForOpen();
      if (ring && native.attachRing(ring)) void player.handle({ type: 'attachAudio', ring });
      native.setOpen(true);
    }
    // interlaced video that stepped down to a picture a frame may keep up again: a disc's own jumps do not come this way
    if (command.type === 'seek' || command.type === 'nextChapter' || command.type === 'prevChapter') native.userSeek();
    await player.handle(command);
    if (command.type === 'close' && opened === opens) native.setOpen(false);
  };

  const controller = new PlayerController(worker, audio, {
    nowMs: native.deps.nowMs,
    visibility: { hidden: () => false, onChange: () => undefined },
    // asked before each disc opens, and only for this: whether the display shows HDR
    matchMedia: () => ({ matches: native.displayHdr(), addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  controller.setMemoryProfile(profile);
  // the engine draws through the app: the canvas is only what makes it start
  worker.postMessage({ type: 'attachCanvas', canvas: {} as OffscreenCanvas } satisfies EngineCommand, []);
  // the output is there from the start: a disc opened without it would begin in silence
  void controller.startAudio();
  commands.set(controller, () => last);
  return controller;
}

/** Settles once the commands given to a controller of `makeController`'s so far have been carried out and told of. */
export async function settled(controller: PlayerController): Promise<void> {
  await commands.get(controller)?.();
  await Promise.resolve();
}
