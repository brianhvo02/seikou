// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { VirtualClock, assembleClass, keepAlive } from '../../../../../tests/helpers/jvm-asm';
import type { BdjHost } from '../../host';
import { Invoke } from '../interpreter';
import { Jvm } from '../jvm';
import type { JField, JMethod } from '../loader';
import { classOf, getStatic, setStatic } from '../object';
import { liveObjects } from '../store';
import type { JObject, JValue } from '../values';
import { MEDIA_TIME_POLL_MS, NOTIFY_WHEN, NOTIFY_WHEN_ID, registerMediaTimeNatives } from './media-time';

const file = (rel: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
const BOOT_JARS = [file('../../../../bdj-classlib/libbluray-j2se.jar'), file('../../../../bdj-classlib/libbluray-awt-j2se.jar'), file('../../../../bdj-classlib/rt-bdj.jar')];
const CONTROL = 'org/videolan/media/content/playlist/MediaTimeEventControlImpl';
const EVENT = 'Lorg/davic/media/MediaTimeEvent;';
const ALOAD_1 = 0x2b;
const DUP = 0x59;
const GETSTATIC = 0xb2;
const PUTSTATIC = 0xb3;
const ICONST_1 = 0x04;
const IADD = 0x60;
const NEW = 0xbb;
const INVOKESPECIAL = 0xb7;
const ATHROW = 0xbf;
const RETURN = 0xb1;
const SECOND = 1_000_000_000n;

describe('media-time events (MediaTimeEventControl.notifyWhen)', () => {
  let jvm: Jvm;
  const clock = new VirtualClock();
  /** The playlist's time in 90 kHz ticks, as the host has it. */
  let ticks = 0n;
  let withTime = true;
  const logged: string[] = [];

  async function run(cls: string, key: string, args: readonly JValue[]): Promise<void> {
    const c = jvm.bootClass(cls);
    let m: JMethod | undefined;
    for (let k: typeof c | null = c; k && !m; k = k.superClass) m = k.methods.get(key);
    if (!m) throw new Error(`${cls}.${key} is missing`);
    const method = m;
    const t = jvm.threads.spawnWith(jvm.mainThread, (t) => jvm.withInit(t, c, () => new Invoke(method, args, () => undefined)));
    if (t.state !== 'terminated') await jvm.threads.run();
    if (t.state !== 'terminated') throw new Error(`${cls}.${key} did not finish`);
    if (t.uncaught) throw new Error(`${cls}.${key} threw ${classOf(t.uncaught).name}`);
  }

  const make = (cls: string): JObject => jvm.heap.newObject(jvm.loader.loadBoot(cls) ?? jvm.bootClass(cls));
  const control = (): JObject => make(CONTROL);
  const notify = (c: JObject, listener: JValue, timeNs: bigint, id?: number): Promise<void> =>
    id === undefined
      ? run(CONTROL, 'notifyWhen(Lorg/davic/media/MediaTimeEventListener;J)V', [c, listener, timeNs])
      : run(CONTROL, 'notifyWhen(Lorg/davic/media/MediaTimeEventListener;JI)V', [c, listener, timeNs, id]);
  /** Playback is at `seconds` at the waiting thread's next look. */
  async function lookAt(seconds: number): Promise<void> {
    ticks = BigInt(Math.round(seconds * 90000));
    clock.advanceToNext();
    await jvm.threads.run();
  }
  /** A static field of the listener class L. */
  const fieldOfL = (name: string, desc: string): JField => jvm.bootClass('L').findField(name, desc)!;
  const got = (): JObject | null => getStatic(jvm.bootClass('L'), fieldOfL('got', EVENT)) as JObject | null;
  const count = (): number => getStatic(jvm.bootClass('L'), fieldOfL('count', 'I')) as number;

  beforeAll(async () => {
    jvm = new Jvm({ bootJars: BOOT_JARS, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} });
    const host = { log: (_f: string | null, _l: number, msg: string) => void logged.push(msg), mediaTime: () => ticks };
    const view = new Proxy(host, { get: (t, key) => (key === 'mediaTime' && !withTime ? undefined : Reflect.get(t, key)) });
    registerMediaTimeNatives(jvm.natives, view as unknown as BdjHost);
    await jvm.boot();
    // a listener that keeps the event it was given and counts them
    jvm.loader.define(
      'L',
      assembleClass(
        'L',
        [{
          name: 'receiveMediaTimeEvent', desc: `(${EVENT})V`, access: 0x0001, maxStack: 2, maxLocals: 2,
          code: [ALOAD_1, PUTSTATIC, { c: ['field', 'L', 'got', EVENT] }, GETSTATIC, { c: ['field', 'L', 'count', 'I'] }, ICONST_1, IADD, PUTSTATIC, { c: ['field', 'L', 'count', 'I'] }, RETURN],
        }],
        [['got', EVENT], ['count', 'I']],
      ),
      null,
      null,
    );
    // and one that throws
    jvm.loader.define(
      'Bad',
      assembleClass('Bad', [{
        name: 'receiveMediaTimeEvent', desc: `(${EVENT})V`, access: 0x0001, maxStack: 2, maxLocals: 2,
        code: [NEW, { c: ['class', 'java/lang/IllegalStateException'] }, DUP, INVOKESPECIAL, { c: ['method', 'java/lang/IllegalStateException', '<init>', '()V'] }, ATHROW],
      }]),
      null,
      null,
    );
  }, 60_000);

  beforeEach(async () => {
    // any listener still waiting from the test before is reached and forgotten
    withTime = true;
    for (let i = 0; i < 400 && clock.pending > 0; i++) await lookAt(i / 2);
    ticks = 0n;
    logged.length = 0;
    setStatic(jvm.bootClass('L'), fieldOfL('got', EVENT), null);
    setStatic(jvm.bootClass('L'), fieldOfL('count', 'I'), 0);
  });

  it('replaces both forms of the Java method (libbluray leaves them unimplemented)', () => {
    expect(jvm.natives.replaced.has(NOTIFY_WHEN_ID)).toBe(true);
    expect(jvm.natives.replaced.has(NOTIFY_WHEN)).toBe(true);
  });

  it('tells the listener once, as playback passes the time, with the time, the id and the control', async () => {
    const c = control();
    await notify(c, make('L'), SECOND, 7);
    await lookAt(0.5);
    await lookAt(0.98);
    expect(got()).toBeNull();
    await lookAt(1.01);
    const event = got()!;
    expect(jvm.getField(event, 'eventTime', 'J')).toBe(SECOND);
    expect(jvm.getField(event, 'eventId', 'I')).toBe(7);
    expect(jvm.getField(event, 'source', 'Ljava/lang/Object;')).toBe(c);
    expect(count()).toBe(1);
    // nobody waits any more: the thread that watched the time has ended
    expect(clock.pending).toBe(0);
    expect(MEDIA_TIME_POLL_MS).toBe(20);
  });

  it('the form without an id gives id 0', async () => {
    await notify(control(), make('L'), SECOND / 10n);
    await lookAt(0.11);
    expect(jvm.getField(got()!, 'eventId', 'I')).toBe(0);
  });

  it('a time playback jumps over is not reached, and is when playback comes to it again', async () => {
    await notify(control(), make('L'), 3n * SECOND, 1);
    await lookAt(0.5);
    await lookAt(5); // a seek past it
    expect(got()).toBeNull();
    await lookAt(2.99); // and back before it
    expect(got()).toBeNull();
    await lookAt(3.02);
    expect(count()).toBe(1);
  });

  it('a time already behind, or reached while nothing plays, is not told', async () => {
    ticks = 90000n * 10n;
    await notify(control(), make('L'), SECOND, 1);
    await notify(control(), make('L'), 10n * SECOND, 2);
    await lookAt(10); // stopped at the second listener's time
    await lookAt(10);
    expect(got()).toBeNull();
    await lookAt(10.02); // playing on from it
    expect(jvm.getField(got()!, 'eventId', 'I')).toBe(2);
    expect(count()).toBe(1);
  });

  it('tells several listeners in the order of their times, and goes on after one that throws', async () => {
    await notify(control(), make('L'), 30_000_000n, 3);
    await notify(control(), make('Bad'), 20_000_000n, 2);
    await notify(control(), make('L'), 10_000_000n, 1);
    await lookAt(0.04);
    expect(count()).toBe(2);
    expect(jvm.getField(got()!, 'eventId', 'I')).toBe(3);
    expect(logged).toEqual([expect.stringContaining('a media time listener failed')]);
  });

  it('a watcher that delivers 10,000 events holds no more of them than one delivery needs', async () => {
    const { keep } = keepAlive(jvm);
    const c = keep(control());
    const l = keep(make('L'));
    // a request far ahead keeps the one watching thread alive through every batch
    await notify(c, l, 25n * SECOND, -1);
    const held = (): number => Math.max(0, ...jvm.threads.live.map((t) => t.held.length));
    const samples: { readonly held: number; readonly objects: number }[] = [];
    let ms = 0;
    for (let batch = 0; batch < 10; batch++) {
      for (let i = 0; i < 1000; i++) await notify(c, l, BigInt(ms + 1 + i * 2) * 1_000_000n, i);
      for (const end = ms + 2020; ms < end; ) {
        ms += 20;
        await lookAt(ms / 1000);
      }
      jvm.collect();
      samples.push({ held: held(), objects: liveObjects().objects });
    }
    expect(count()).toBe(10_000);
    console.log(`media-time watcher after 1,000 and 10,000 events: held ${samples[0]!.held} and ${samples.at(-1)!.held}, live objects ${samples[0]!.objects} and ${samples.at(-1)!.objects}`);
    // the watcher's holds and the live objects do not grow with the events delivered
    expect(samples.at(-1)!.held).toBeLessThanOrEqual(samples[0]!.held + 8);
    expect(samples.at(-1)!.objects - samples[0]!.objects).toBeLessThan(100);
    // the request far ahead is reached, and the watcher ends
    while (ms < 25_100) {
      ms += 500;
      await lookAt(ms / 1000);
    }
    expect(clock.pending).toBe(0);
  }, 120_000);

  it('without a host that gives the time, and for no listener, nothing waits', async () => {
    await notify(control(), null, SECOND, 1);
    withTime = false;
    await notify(control(), make('L'), SECOND, 1);
    expect(clock.pending).toBe(0);
  });
});
