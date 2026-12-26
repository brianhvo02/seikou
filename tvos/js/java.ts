// SPDX-License-Identifier: LGPL-3.0-or-later
// Java's own script engine, on its own thread (app/Sources/Player/JavaThread.swift): the BD-J worker a browser runs
// beside the player, with this thread's timers, its own reads of the disc and the C module. The app calls turn()
// whenever something may be due, then waitMs().
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { runBdjWorker, type BdjPort, type BdjWorkerHandle, type BdjWorkerOptions } from '@seikou/bdj/bdj-worker';
import { GraphicsPlaneWriter, PLANE_LAYOUT } from '@seikou/bdj/graphics-plane';
import { runtimeHeapSizes } from '@seikou/bdj/runtime';
import { MemoryBdjStore } from '@seikou/bdj/store/bdj-store';
import { loadFreeType } from '@seikou/engine/fonts/freetype';
import { fillIntrinsics } from './bdj-fills';
import { appPixelIntrinsics } from './bdj-pixels';
import { EngineTimers, HttpBridge, type NetNatives } from './engine-parts';
import { sendMail, takeMail, type MailNatives } from './mail';
import { appNative, hostModule } from './native-module';

declare const readBin: (name: string) => Uint8Array<ArrayBuffer>;
declare const say: (line: string) => void;
declare const now: () => number;
declare const napUs: (us: number) => void;
declare const netStart: NetNatives['netStart'];
declare const netCancel: NetNatives['netCancel'];
declare const netTake: NetNatives['netTake'];
declare const mailSend: MailNatives['mailSend'];
declare const mailTake: MailNatives['mailTake'];
/** A JPEG file's width, height and RGBA pixels (app/Sources/Player/Jpeg.swift); null for one it cannot decode. */
declare const jpegDecode: ((file: Uint8Array) => readonly [width: number, height: number, rgba: Uint8Array] | null) | undefined;

/** Java's bytecodes at a time: the thread looks at its mail and its reads between slices, and there is no JIT. */
const SLICE = 1000;

const timers = new EngineTimers(now);
const http = new HttpBridge({ netStart, netCancel, netTake });
const g = globalThis as unknown as Record<string, unknown>;
Object.assign(g, {
  setTimeout: (fn: () => void, ms?: number) => timers.set(fn, ms),
  clearTimeout: (id: number) => timers.clear(id),
  setInterval: (fn: () => void, ms?: number) => timers.every(fn, ms),
  clearInterval: (id: number) => timers.clear(id),
  setImmediate: (fn: () => void) => timers.soon(fn),
  fetch: http.fetch,
});

const native = appNative();
if (typeof native === 'string') say(`Java's thread: ${native}`);

// The plane's lock between two engines: the package waits for it with Atomics.wait, which a buffer the app made does
// not allow, so the wait here is a short sleep of the app's. The player's engine holds the lock only while it copies
// the changed rectangle to the screen.
const LOCK = 0;
interface Lockable {
  readonly header: Int32Array;
  acquire(ms: number): boolean;
  release(): void;
}
const writer = GraphicsPlaneWriter.prototype as unknown as Lockable;
writer.acquire = function (ms) {
  const deadline = now() + ms;
  while (Atomics.compareExchange(this.header, LOCK, 0, 1) !== 0) {
    if (now() >= deadline) return false;
    napUs(100);
  }
  return true;
};
writer.release = function () {
  Atomics.store(this.header, LOCK, 0);
};

/** The JPEG files Java loads as images, by the system's decoder, as the browser's decodes them on the site. */
const jpeg: Pick<BdjWorkerOptions, 'decodeJpeg'> =
  typeof jpegDecode !== 'function'
    ? {}
    : {
        decodeJpeg: async (file) => {
          const picture = jpegDecode(file);
          if (!picture) throw new Error('not a JPEG file the app can decode');
          const [width, height, rgba] = picture;
          return { width, height, rgba };
        },
      };

interface Running {
  /** Which of the engine's workers this is. */
  readonly id: number;
  readonly port: BdjPort;
  readonly handle: BdjWorkerHandle;
  closed: boolean;
}
let running: Running | null = null;
/** The heap is on the app's block. */
let heapMade = false;

function start(id: number): Running {
  const port: BdjPort = {
    onmessage: null,
    postMessage: (m) => {
      if (!worker.closed) sendMail({ mailSend }, { w: id, m });
    },
  };
  const handle = runBdjWorker(port, {
    extraIntrinsics: (table) => {
      registerClassLibraryIntrinsics(table);
      table.intrinsify(appPixelIntrinsics);
      table.intrinsify(fillIntrinsics);
    },
    loadFreeType: () => loadFreeType(readBin('freetype.wasm')),
    loadDefaultFont: async () => readBin('default-font.ttf'),
    ...jpeg,
    createStore: () => new MemoryBdjStore(),
    fetch: http.fetch,
  });
  const worker: Running = { id, port, handle, closed: false };
  return worker;
}

function onMail({ w, m }: { w: number; m: { type: string; memory: Parameters<typeof runtimeHeapSizes>[0]; plane: ArrayBuffer } }): void {
  if (m.type === '$terminate') {
    if (running?.id === w) {
      running.closed = true;
      running.handle.runtime?.jvm.threads.halt();
    }
    return;
  }
  if (running?.id !== w) running = start(w);
  if (m.type === 'boot' && typeof native !== 'string') {
    if (!heapMade) {
      // the heap goes on the app's block at the sizes the runtime will ask its JVM for, before the JVM is made
      hostModule(native, runtimeHeapSizes(m.memory));
      g.process = { env: { BDJ_NATIVE: '1' } };
      heapMade = true;
    }
    // the plane arrives as a buffer over the app's mapping; the module's C copy is taken only into this engine's own
    // buffer of that mapping (it compares the buffers), so the writer is given that one
    const own = native.plane_open(PLANE_LAYOUT.headerBytes, PLANE_LAYOUT.width, PLANE_LAYOUT.height);
    if (own.byteLength === m.plane.byteLength) m.plane = own;
    else say("Java's thread: the plane is not the app's mapping; its copy stays in script");
  }
  running.port.onmessage?.({ data: m } as never);
}

/** What is due now: the other engine's messages, reads that ended, timers, and the turns Java's scheduler queued. */
g.turn = (): void => {
  for (const m of takeMail({ mailTake })) {
    try {
      onMail(m as Parameters<typeof onMail>[0]);
    } catch (err) {
      say(`Java's thread: a message failed: ${String((err as Error | null)?.stack ?? err).slice(0, 600)}`);
    }
  }
  http.pump();
  timers.runDue();
  const threads = running?.handle.runtime?.jvm.threads;
  if (threads) threads.slice = SLICE;
  timers.turn();
};

/** Asked after turn()'s promise jobs have run: how long this thread may wait (0: more is queued; -1: nothing is scheduled). */
g.waitMs = (): number => (timers.waiting ? 0 : timers.nextMs());
