// SPDX-License-Identifier: LGPL-3.0-or-later
// The app's script: the site's client and the player on what the app installs (app/Sources/ScriptHost.swift). The app
// calls act, setActive, soundRouteChanged, art and groupCode when something happens, frame sixty times a second, and
// idle between frames while it answers true or nextTimerMs has passed. Screens go out through hostShow as they change.
import { groupCodeInput } from '../../src/ui/nas/nas-client';
import { makeApp } from './app';
import { createNativeEngine, type PlayerNatives } from './engine-host';
import { EngineTimers } from './engine-parts';
import { KeyUnreadableError, type Host } from './host';
import type { MailNatives } from './mail';
import { forgetKeysOfNoPairing } from './nas-host';
import { appNative, sessionPlane } from './native-module';
import type { Action } from './view-state';

/** The functions the app puts on the global object, besides those of `PlayerNatives` under the same names. */
interface AppGlobals extends Omit<PlayerNatives, 'log' | 'java'>, MailNatives {
  say(line: string): void;
  napUs(us: number): void;
  hostShow(state: string): void;
  hostKeepGet(key: string): string | null;
  hostKeepSet(key: string, value: string | null): void;
  /** `{ handle, jwk }` as JSON, or null when the keychain refuses. */
  hostKeysMake(): string | null;
  /** Null when there is no such key; the keychain's error number when it could not be read. */
  hostKeysSign(handle: string, data: Uint8Array): Uint8Array | number | null;
  hostKeysForget(handle: string): void;
  /** Every key's handle. */
  hostKeysAll(): string[];
  /** The answer to `art(ask, …)`: the picture's address, or null when there is none. */
  hostArt(ask: number, address: string | null): void;
  hostHevc(): boolean;
  readonly HOST_LANGUAGE: string;
  readonly HOST_DEVICE_NAME: string;
  /** A NAS to pair with at the start, from the launch arguments of a test. */
  readonly HOST_INVITE?: { readonly nas: string; readonly code: string };
}

/** The address the site looks pairing codes up at, put here by the build (build-js.sh). */
declare const RENDEZVOUS_URL: string;

const app = globalThis as unknown as AppGlobals;
const cJava = appNative();
if (typeof cJava === 'string') app.say(`Java menus are off: ${cJava}`);

const engine = createNativeEngine({
  ...app,
  log: app.say,
  java:
    typeof cJava === 'string'
      ? null
      : {
          mailSend: app.mailSend,
          mailTake: app.mailTake,
          napUs: app.napUs,
          newPlane: () => sessionPlane(cJava),
          classLibrary: async () => ({
            rt: app.readBin('rt-bdj.jar'),
            libbluray: app.readBin('libbluray-j2se.jar'),
            libblurayAwt: app.readBin('libbluray-awt-j2se.jar'),
          }),
        },
});
const { timers } = engine;
/** The screens' timers, on the app's own clock: the engine's stand still while it is held. */
const clock = new EngineTimers(app.now);
Object.assign(globalThis, {
  setTimeout: (fn: () => void, ms?: number) => timers.set(fn, ms),
  clearTimeout: (id: number) => timers.clear(id),
  setInterval: (fn: () => void, ms?: number) => timers.every(fn, ms),
  clearInterval: (id: number) => timers.clear(id),
  setImmediate: (fn: () => void) => timers.soon(fn),
  fetch: engine.fetch,
});

let screen = '';
const host: Host = {
  fetch: engine.fetch,
  now: () => Date.now(),
  setTimer: (fn, ms) => clock.set(fn, ms),
  clearTimer: (h) => clock.clear(h as number),
  keep: { get: (key) => app.hostKeepGet(key), set: (key, value) => app.hostKeepSet(key, value) },
  keys: {
    make() {
      const made = app.hostKeysMake();
      if (made === null) throw new Error('The keychain made no key.');
      return JSON.parse(made) as ReturnType<Host['keys']['make']>;
    },
    sign(handle, data) {
      const signature = app.hostKeysSign(handle, data);
      if (typeof signature === 'number') {
        app.say(`the keychain could not be read: ${signature}`);
        throw new KeyUnreadableError(`The keychain answered ${signature}.`);
      }
      if (signature === null) throw new Error('The key of this pairing is not in the keychain.');
      return signature;
    },
    forget: (handle) => app.hostKeysForget(handle),
  },
  language: app.HOST_LANGUAGE,
  deviceName: app.HOST_DEVICE_NAME,
  show(state) {
    app.hostShow(JSON.stringify(state));
    if (state.screen !== screen) app.say(`screen ${state.screen}`);
    screen = state.screen;
  },
  log: app.say,
};
forgetKeysOfNoPairing(host, app.hostKeysAll());

const tv = makeApp(host, engine, {
  // the hardware decoders of an Apple TV that take HEVC take its 10-bit profile
  videoCaps: async () => ({ hevc: app.hostHevc(), hevc10: app.hostHevc(), phone: false }),
  rendezvousUrl: RENDEZVOUS_URL,
});

Object.assign(globalThis, {
  act: (action: string) => tv.act(JSON.parse(action) as Action),
  // what the code field shows for what was typed, by the site's rule
  groupCode: (typed: string) => groupCodeInput(typed),
  setActive: (on: boolean) => tv.setActive(on),
  soundRouteChanged: () => engine.routeChanged(),
  art: (ask: number, id: string, size: 'small' | 'large') =>
    void Promise.resolve().then(() => tv.art(id, size)).then(
      (address) => app.hostArt(ask, address),
      () => app.hostArt(ask, null),
    ),
  frame() {
    clock.runDue();
    engine.frame();
  },
  idle() {
    clock.runDue();
    return engine.idle();
  },
  nextTimerMs() {
    const waits = [clock.nextMs(), engine.nextTimerMs()].filter((ms) => ms >= 0);
    return waits.length === 0 ? -1 : Math.min(...waits);
  },
});

void tv.start(app.HOST_INVITE);
