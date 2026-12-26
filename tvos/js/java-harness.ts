// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { runBdjWorker, type BdjPort, type BdjWorkerHandle } from '@seikou/bdj/bdj-worker';
import { createGraphicsPlane } from '@seikou/bdj/graphics-plane';
import { MemoryBdjStore } from '@seikou/bdj/store/bdj-store';
import { testBdjFonts } from '../../tests/helpers/bdj-fonts';
import type { JavaNatives } from './engine-host';
import { sendMail, takeMail, type MailNatives } from './mail';

/** The app's Java with no thread of its own: it runs in this process, a turn at a time. */
export interface JavaInProcess {
  readonly natives: JavaNatives;
  /** The planes made for Java to draw on, oldest first. */
  readonly planes: readonly ArrayBufferLike[];
  /** Lets Java take its mail. `fetch` is what a BD-J worker made now reads with. */
  turn(fetch: typeof globalThis.fetch): void;
  /** Ends every BD-J worker there is. */
  close(): void;
}

const jar = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`../../packages/bdj-classlib/${name}`, import.meta.url)));

/** The two ends of the app's mail in one process: what one sends, the other takes. A buffer goes over as it is. */
function mailPair(): [app: MailNatives, java: MailNatives] {
  type Letter = readonly [string, readonly ArrayBuffer[]];
  const toJava: Letter[] = [];
  const toApp: Letter[] = [];
  const end = (out: Letter[], back: Letter[]): MailNatives => ({
    mailSend: (json, buffers) => void out.push([json, buffers as ArrayBuffer[]]),
    mailTake: () => back.splice(0),
  });
  return [end(toJava, toApp), end(toApp, toJava)];
}

/**
 * The real class library and JVM behind the app's mail: a BD-J worker for each the app makes, as its own script engine
 * runs them. Java shares plain memory with the engine here, so a test stands `ArrayBuffer` in for `SharedArrayBuffer`.
 */
export function javaInProcess(): JavaInProcess {
  const [app, mail] = mailPair();
  const planes: ArrayBufferLike[] = [];
  const workers = new Map<number, { readonly port: BdjPort; readonly handle: BdjWorkerHandle }>();
  const close = (id: number): void => {
    const worker = workers.get(id);
    if (!worker) return;
    workers.delete(id);
    worker.port.postMessage = () => undefined;
    worker.handle.runtime?.close();
  };
  const start = (w: number, fetch: typeof globalThis.fetch) => {
    const port: BdjPort = { onmessage: null, postMessage: (m) => sendMail(mail, { w, m }) };
    const handle = runBdjWorker(port, { extraIntrinsics: registerClassLibraryIntrinsics, ...testBdjFonts, createStore: () => new MemoryBdjStore(), fetch });
    const worker = { port, handle };
    workers.set(w, worker);
    return worker;
  };
  return {
    planes,
    natives: {
      ...app,
      napUs: () => undefined,
      newPlane: () => {
        const plane = createGraphicsPlane();
        planes.push(plane);
        return plane;
      },
      classLibrary: async () => ({ rt: jar('rt-bdj.jar'), libbluray: jar('libbluray-j2se.jar'), libblurayAwt: jar('libbluray-awt-j2se.jar') }),
    },
    turn(fetch) {
      for (const { w, m } of takeMail(mail) as { w: number; m: { type: string } }[]) {
        if (m.type === '$terminate') close(w);
        else (workers.get(w) ?? start(w, fetch)).port.onmessage?.({ data: m } as never);
      }
    },
    close: () => [...workers.keys()].forEach(close),
  };
}
