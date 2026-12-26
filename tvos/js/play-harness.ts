// SPDX-License-Identifier: LGPL-3.0-or-later
import { fakeNas } from '../../tests/helpers/fake-nas';
import { fixtureDiscFiles } from '../../tests/helpers/fixture-disc';
import type { DiscManifest, DiscPlaces, PlaybackPlace } from '@seikou/nas/nas-api';
import type { NasClient } from '../../src/ui/nas/nas-client';
import { createNativeEngine, type JavaNatives, type NativeEngine } from './engine-host';
import { fakeHost, type FakeHost } from './fake-host';
import { fakeNatives, type FakeNatives } from './fake-natives';
import type { JavaInProcess } from './java-harness';
import { makeNasClient } from './nas-host';

const API = 'https://nas.example/bluray/api/';

/** What the harness's NAS does; a test changes it as it goes. */
export interface ServedDisc {
  /** No request is answered: the network is gone. */
  lost: boolean;
  /** The session token the NAS takes; another than the client has makes it sign in again. */
  token: string;
  /** Requests whose name (`GET discs/d1/manifest`) is here are answered when it is let go. */
  readonly held: Set<string>;
  /** The person's places of the disc, as the NAS holds them; null for none. */
  places: DiscPlaces | null;
  /** The answer to a request for the disc's manifest at a level, by its path and query; undefined for the disc's own manifest. */
  level(path: string): Response | undefined;
  /** Answers other than the disc's own, by the path after the API's base; undefined for a 404. */
  other(path: string, method: string): Response | undefined;
}

/** A paired app with the real NAS client and engine, over a NAS that serves one committed disc as `d1`. */
export interface PlayHarness {
  readonly fh: FakeHost;
  readonly fake: FakeNatives;
  readonly engine: NativeEngine;
  readonly nas: NasClient;
  readonly served: ServedDisc;
  readonly manifest: DiscManifest;
  /** Every request but the disc's reads, with its query: `DELETE discs/d1/viewing?level=…`. */
  readonly asked: string[];
  /** The places the NAS has taken, oldest first. */
  readonly saved: PlaybackPlace[];
  /** `ms` of the app's frame loop and timers. */
  run(ms: number): Promise<void>;
  /** Runs the loop until `done` answers true, or fails after `ms` of it. */
  until(done: () => boolean, ms?: number): Promise<void>;
  /** The engine's timers as the script's own, until the answer is called. */
  installTimers(): () => void;
}

const nextTurn = globalThis.setImmediate;

/**
 * Sets the harness up on `fixtures/synthetic/<disc>`, its files (by path) changed by `change` first, with `java` when
 * given. Java in this process takes its turn with the app's frame loop; whoever made it closes it.
 */
export function playHarness(disc: string, change: (files: Map<string, Uint8Array<ArrayBuffer>>) => void = () => {}, java: JavaNatives | JavaInProcess | null = null): PlayHarness {
  const files = fixtureDiscFiles(disc);
  change(files);
  const { manifest } = fakeNas(files).spec;
  const asked: string[] = [];
  const saved: PlaybackPlace[] = [];
  let signIns = 0;
  const served: ServedDisc = { lost: false, token: 'tok-0', held: new Set(), places: null, level: () => undefined, other: () => undefined };

  const answer = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const path = url.slice(API.length);
    const name = `${method} ${path.split('?')[0]}`;
    if (!path.startsWith('discs/d1/files/')) asked.push(`${method} ${path}`);
    while (served.held.has(name)) await new Promise<void>((resolve) => nextTurn(resolve));
    if (served.lost) throw new TypeError('no route to host');
    if (path === 'session/challenge') return Response.json({ challenge: 'c' });
    if (path === 'session') {
      served.token = `tok-${++signIns}`;
      return Response.json({ token: served.token, expiresAt: fh.host.now() + 3_600_000 });
    }
    if (path.startsWith('discs/d1/files/')) return fakeNas(files, served.token).fetch(url, init);
    // the probe's token goes in its address, as a read of the disc's does
    const token = new URL(url).searchParams.get('t') ?? new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '');
    if (token !== served.token) return new Response(null, { status: 401 });
    if (name === 'GET discs/d1/manifest') return (path.includes('?level=') ? served.level(path) : undefined) ?? Response.json(manifest);
    if (method === 'PUT' && path.startsWith('me/playback/')) {
      saved.push(JSON.parse(String(init?.body)) as PlaybackPlace);
      return Response.json({});
    }
    if (name === 'GET me/playback/f.lantern' && served.places) return Response.json(served.places);
    if (method === 'DELETE') return new Response('{}');
    return served.other(path, method) ?? new Response(null, { status: 404 });
  };

  const fetch = ((url: string, init?: RequestInit) => answer(String(url), init)) as typeof globalThis.fetch;
  const inProcess = java && 'turn' in java ? java : null;
  const fake = fakeNatives(fetch, java && 'turn' in java ? java.natives : java);
  const engine = createNativeEngine(fake.natives);
  // A sound decoder is compiled on another thread, in the machine's own time: the harness's clock waits for it, or a busy
  // machine would run out of a test's time before the disc has its sound.
  let decoders: Promise<unknown> = Promise.resolve();
  const { createAudioDecoder } = engine.deps;
  Object.assign(engine.deps, {
    createAudioDecoder: (...args: Parameters<typeof createAudioDecoder>) => {
      const decoder = createAudioDecoder(...args);
      decoders = Promise.allSettled([decoders, decoder]);
      return decoder;
    },
  });
  const fh = fakeHost({ fetch: engine.fetch });
  const { handle } = fh.host.keys.make();
  fh.kept.set('pairing', JSON.stringify({ base: API, deviceId: 'device-1', deviceName: 'Attic TV', personName: 'Robin', owner: false, key: { handle } }));
  const nas = makeNasClient(fh.host, undefined);

  const step = async (): Promise<void> => {
    await decoders;
    fake.advance(16);
    fh.advance(16);
    inProcess?.turn(fetch);
    engine.idle();
    engine.frame();
    await new Promise<void>((resolve) => nextTurn(resolve));
  };
  return {
    fh, fake, engine, nas, served, manifest, asked, saved,
    async run(ms) {
      for (let t = 0; t < ms; t += 16) await step();
    },
    async until(done, ms = 20_000) {
      for (let t = 0; t < ms; t += 16) {
        if (done()) return;
        await step();
      }
      throw new Error(`it never came to that; the screen: ${JSON.stringify(fh.shown.at(-1))}; the log: ${fh.logged.join(' | ')}`);
    },
    installTimers() {
      const own = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
      Object.assign(globalThis, {
        setTimeout: (fn: () => void, ms?: number) => engine.timers.set(fn, ms),
        clearTimeout: (id: number) => engine.timers.clear(id),
      });
      return () => void Object.assign(globalThis, own);
    },
  };
}
