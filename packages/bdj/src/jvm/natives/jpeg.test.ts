// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { syntheticSource } from '../../../../../tests/helpers/synthetic-disc';
import type { DecodedPicture } from '../../background';
import type { BdjHost } from '../../host';
import { Invoke } from '../interpreter';
import { Jvm } from '../jvm';
import { ints } from '../object';
import type { JArray, JObject, JValue } from '../values';
import { Vfs } from '../vfs';
import { ZipArchive } from '../zip';
import { keepAlive } from '../../../../../tests/helpers/jvm-asm';
import { READ_IMAGE, registerJpegNatives } from './jpeg';

const file = (rel: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
const RT = file('../../../../bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../../../bdj-classlib/libbluray-j2se.jar'), file('../../../../bdj-classlib/libbluray-awt-j2se.jar'), RT];
/** Bytes that start as a JPEG file does (the toolkit picks the decoder by them); the fake decoder never reads further. */
const jpegBytes = (n: number): Uint8Array<ArrayBuffer> => Uint8Array.from({ length: n }, (_, i) => [0xff, 0xd8, 0xff, 0xe0][i] ?? i & 0xff);

describe('JPEG images loaded in Java (JPEGImageDecoder.readImage)', () => {
  let jvm: Jvm;
  /** The objects the test makes and holds across runs of the scheduler, which the collector cannot see. */
  let keep: <T>(v: T) => T;
  /** What the host's decoder was given, and what it answers (null: it cannot decode). */
  const asked: Uint8Array[] = [];
  let answer: DecodedPicture | null = null;
  let withDecoder = true;
  const logs: string[] = [];

  /** Runs `cls.key`; what it threw (its description), or null. */
  async function call(cls: string, key: string, args: readonly JValue[]): Promise<string | null> {
    const c = jvm.bootClass(cls);
    const m = c.methods.get(key);
    if (!m) throw new Error(`${cls}.${key} is missing`);
    const t = jvm.threads.spawnWith(jvm.mainThread, (t) => jvm.withInit(t, c, () => new Invoke(m, args, () => undefined)));
    const ended = new AbortController();
    t.onTerminate = () => ended.abort();
    let outcome = t.state === 'terminated' ? 'idle' : await jvm.threads.run(ended.signal);
    while (outcome === 'idle' && t.state !== 'terminated' && jvm.threads.timersPending) {
      await jvm.threads.nextTimer();
      outcome = await jvm.threads.run(ended.signal);
    }
    t.onTerminate = null;
    if (t.state !== 'terminated') throw new Error(`${cls}.${key} did not finish (${outcome})`);
    return t.uncaught ? jvm.describe(t.uncaught) : null;
  }

  async function construct(cls: string, desc: string, args: readonly JValue[]): Promise<JObject> {
    const o = keep(jvm.heap.newObject(jvm.bootClass(cls)));
    const thrown = await call(cls, `<init>${desc}`, [o, ...args]);
    if (thrown) throw new Error(thrown);
    return o;
  }

  let files = 0;
  /** Loads `bytes` the way libbluray's toolkit images do (FileImageSource into a BDImageConsumer), on this thread. */
  async function load(bytes: Uint8Array): Promise<{ width: number; height: number; pixels: number[] | null; thrown: string | null }> {
    const path = `/tmp/jpeg-${files++}.jpg`;
    const vfs = jvm.opts.vfs!;
    const h = vfs.open(path, 'w')!;
    vfs.write(h, bytes, 0, bytes.length);
    vfs.close(h);
    const src = await construct('sun/awt/image/FileImageSource', '(Ljava/lang/String;)V', [keep(jvm.heap.newString(path))]);
    const image = await construct('java/awt/BDImageConsumer', '(Ljava/awt/image/ImageProducer;)V', [src]);
    jvm.setField(src, 'awaitingFetch', 'Z', 1); // fetch here, not on an ImageFetcher thread
    await call('sun/awt/image/InputStreamImageSource', 'addConsumer(Ljava/awt/image/ImageConsumer;)V', [src, image]);
    const thrown = await call('sun/awt/image/InputStreamImageSource', 'doFetch()V', [src]);
    const buf = jvm.getField(image, 'backBuffer', '[I') as JArray | null;
    return { width: jvm.getField(image, 'width', 'I') as number, height: jvm.getField(image, 'height', 'I') as number, pixels: buf ? [...ints(buf)].map((p) => p >>> 0) : null, thrown };
  }

  beforeAll(async () => {
    const source = syntheticSource(new Map([['BDMV/index.bdmv', new Uint8Array(1)]]));
    jvm = new Jvm({
      bootJars: BOOT_JARS,
      nowMs: () => Date.now(),
      setTimer: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      stdout: () => {},
      stderr: () => {},
      vfs: new Vfs({ disc: source, discPaths: source.paths(), jdkLib: ZipArchive.open(RT), nowMs: () => 0 }),
    });
    const host = {
      log: () => {},
      decodeJpeg: (bytes: Uint8Array): Promise<DecodedPicture> => {
        asked.push(bytes);
        return answer ? Promise.resolve(answer) : Promise.reject(new Error('not a JPEG'));
      },
    };
    const view = new Proxy(host, { get: (t, key) => (key === 'decodeJpeg' && !withDecoder ? undefined : Reflect.get(t, key)) });
    keep = keepAlive(jvm).keep;
    registerJpegNatives(jvm.natives, view as unknown as BdjHost);
    jvm.natives.register({
      // libbluray's own natives, which this bare JVM does not have
      'java/io/FileInputStream.close0()I': () => 0,
      'org/videolan/Logger.logN(ZLjava/lang/String;ILjava/lang/String;)V': (ctx, _error, _file, _line, msg) => void logs.push(ctx.jvm.heap.jsString(msg as JObject | null) ?? ''),
    });
    await jvm.boot();
  }, 60_000);

  beforeEach(() => {
    asked.length = 0;
    answer = null;
    withDecoder = true;
  });

  it("has the decoder's native", () => {
    expect(jvm.natives.replaced.has(READ_IMAGE)).toBe(false); // a native proper, not a replaced Java method
    expect(jvm.bootClass('sun/awt/image/JPEGImageDecoder').methods.get('readImage(Ljava/io/InputStream;[B)V')!.isNative).toBe(true);
  });

  it("gives the host the whole file and Java the picture's size and opaque pixels", async () => {
    // 3 by 2: red, green, blue over black, white, grey; the decoder's alpha is not Java's to see
    answer = { width: 3, height: 2, rgba: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255, 255, 128, 128, 128, 7) };
    const bytes = jpegBytes(5000); // longer than the decoder's 1024-byte buffer
    const got = await load(bytes);
    expect(logs).toEqual([]);
    expect(got.thrown).toBeNull();
    expect(asked).toEqual([bytes]);
    expect({ width: got.width, height: got.height }).toEqual({ width: 3, height: 2 });
    expect(got.pixels).toEqual([0xffff0000, 0xff00ff00, 0xff0000ff, 0xff000000, 0xffffffff, 0xff808080]);
  });

  it('a file the host cannot decode, or a picture that is too large, loads no image', async () => {
    const none = await load(jpegBytes(64));
    expect(none.pixels).toBeNull();
    answer = { width: 5000, height: 5000, rgba: new Uint8Array(4) };
    expect((await load(jpegBytes(64))).pixels).toBeNull();
    answer = { width: 2, height: 2, rgba: new Uint8Array(4) }; // fewer pixels than it says
    expect((await load(jpegBytes(64))).pixels).toBeNull();
  });

  it('lets go of each row once Java has it: what the thread holds stays bounded, not one row per row of the picture', async () => {
    const height = 300;
    const width = 4;
    const rgba = new Uint8Array(width * height * 4).fill(200);
    // the decoding thread's held list, read whenever the native reads a pixel
    let first = -1;
    let most = 0;
    const thread = (): { held: readonly number[] } | null => jvm.currentThread;
    const watched = new Proxy(rgba, {
      get: (target, key) => {
        const t = thread();
        if (t !== null) {
          if (first < 0) first = t.held.length;
          most = Math.max(most, t.held.length);
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    answer = { width, height, rgba: watched };
    const got = await load(jpegBytes(64));
    expect(got.thrown).toBeNull();
    expect(got.pixels!.length).toBe(width * height);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(most - first).toBeLessThan(8);
  });

  it('without a host decoder a JPEG loads no image, and nothing else fails', async () => {
    withDecoder = false;
    answer = { width: 1, height: 1, rgba: Uint8Array.of(1, 2, 3, 255) };
    const got = await load(jpegBytes(64));
    expect(got.pixels).toBeNull();
    expect(asked).toEqual([]);
  });
});
