// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { runBdjWorker, type BdjPort, type BdjWorkerHandle } from '@seikou/bdj/bdj-worker';
import { createGraphicsPlane, planeHash } from '@seikou/bdj/graphics-plane';
import { MemoryBdjStore } from '@seikou/bdj/store/bdj-store';
import { testBdjFonts } from '../../tests/helpers/bdj-fonts';
import { fakeNas } from '../../tests/helpers/fake-nas';
import { fixtureDiscFiles } from '../../tests/helpers/fixture-disc';
import { createNativeEngine, makeController, type JavaNatives } from './engine-host';
import { fakeNatives } from './fake-natives';
import { sendMail, takeMail, type MailNatives } from './mail';

const jar = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`../../packages/bdj-classlib/${name}`, import.meta.url)));
const nextTurn = globalThis.setImmediate;
/** Java's layer on the app's screen. */
const JAVA = 2;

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

/** Java's side of the mail: a BD-J worker for each the app makes, as its own script engine runs them. */
function javaSide(mail: MailNatives, fetch: typeof globalThis.fetch) {
  const workers = new Map<number, { port: BdjPort; handle: BdjWorkerHandle }>();
  const close = (id: number): void => {
    const worker = workers.get(id);
    if (!worker) return;
    workers.delete(id);
    worker.port.postMessage = () => undefined;
    worker.handle.runtime?.close();
  };
  const start = (w: number) => {
    const port: BdjPort = { onmessage: null, postMessage: (m) => sendMail(mail, { w, m }) };
    const handle = runBdjWorker(port, { extraIntrinsics: registerClassLibraryIntrinsics, ...testBdjFonts, createStore: () => new MemoryBdjStore(), fetch });
    const worker = { port, handle };
    workers.set(w, worker);
    return worker;
  };
  return {
    turn() {
      for (const { w, m } of takeMail(mail) as { w: number; m: { type: string } }[]) {
        if (m.type === '$terminate') close(w);
        else (workers.get(w) ?? start(w)).port.onmessage?.({ data: m } as never);
      }
    },
    close: () => [...workers.keys()].forEach(close),
  };
}

/** What libbluray draws on this disc once each step of its key script has settled (tests/bdj/golden). */
const golden = readFileSync(new URL('../../tests/bdj/golden/disc-bdj-menu.arrows.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter((line) => line.includes('"script":"step"'))
  .map((line) => (JSON.parse(line) as { hash?: string }).hash);
const [PLAY_FOCUSED, , CHAPTERS_FOCUSED] = golden;

describe('a disc with Java menus', () => {
  let close = (): void => {};
  // Java shares plain memory with the engine where it has no thread of its own
  beforeEach(() => void vi.stubGlobal('SharedArrayBuffer', ArrayBuffer));
  afterEach(() => {
    close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('draws its menu on the app’s layer, and moves its focus with the remote', async () => {
    const nas = fakeNas(fixtureDiscFiles('disc-bdj-menu'));
    const [mail, javaMail] = mailPair();
    const planes: ArrayBufferLike[] = [];
    const java: JavaNatives = {
      ...mail,
      napUs: () => undefined,
      newPlane: () => {
        planes.push(createGraphicsPlane());
        return planes.at(-1)!;
      },
      classLibrary: async () => ({ rt: jar('rt-bdj.jar'), libbluray: jar('libbluray-j2se.jar'), libblurayAwt: jar('libbluray-awt-j2se.jar') }),
    };
    const fake = fakeNatives(nas.fetch, java);
    /** The plane each time the app was given part of it to draw. */
    const drawn: string[] = [];
    vi.spyOn(fake.natives, 'overlayArgb').mockImplementation((which, plane) => {
      expect(which).toBe(JAVA);
      expect(plane).toBe(planes.at(-1));
      drawn.push(planeHash(plane));
    });
    const engine = createNativeEngine(fake.natives);
    vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => engine.timers.set(fn, ms));
    vi.stubGlobal('clearTimeout', (id: number) => engine.timers.clear(id));
    const javaWorker = javaSide(javaMail, nas.fetch);
    close = javaWorker.close;
    const controller = makeController(engine, engine.audio, 'constrained');

    let at = performance.now();
    const until = async (done: () => boolean, what: string): Promise<void> => {
      const end = at + 60_000;
      while (!done()) {
        const s = controller.getSnapshot();
        if (at > end) throw new Error(`${what} never came: ${JSON.stringify({ state: s.engineState, error: s.error, notices: s.notices, drawn, log: fake.logged })}`);
        const next = performance.now();
        fake.advance(next - at);
        at = next;
        javaWorker.turn();
        engine.idle();
        engine.frame();
        await new Promise<void>((resolve) => nextTurn(resolve));
      }
    };

    controller.openRemote(nas.spec);
    await until(() => drawn.at(-1) === PLAY_FOCUSED, 'the menu');
    expect(controller.getSnapshot()).toMatchObject({ bdjActive: true, bdjMenuVisible: true, error: null });
    expect(engine.programRuns).toBe(true);
    controller.menuKey('down');
    await until(() => drawn.at(-1) === CHAPTERS_FOCUSED, 'the next button');
    controller.menuKey('up');
    await until(() => drawn.at(-1) === PLAY_FOCUSED, 'the first button again');
    controller.menuKey('ok');
    await until(() => controller.getSnapshot().currentPlaylistId === '00000' && !controller.getSnapshot().bdjMenuVisible, 'what Play plays');
    // libbluray's Java logs errors of its own on every disc; the app's side has none
    expect(fake.logged.filter((line) => !line.startsWith('BD-J: '))).toEqual([]);
  }, 180_000);
});
