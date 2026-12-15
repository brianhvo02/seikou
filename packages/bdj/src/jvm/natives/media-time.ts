/*
 * Media-time events. libbluray's MediaTimeEventControl.notifyWhen logs "unimplemented" and never calls the listener
 * (src/libbluray/bdj/java/org/videolan/media/content/playlist/MediaTimeEventControlImpl.java); a player tells the
 * listener when the playlist's media time reaches the time it gave. This replaces both forms of that method: the
 * request is kept, and one Java thread watches the playlist's time while any is waiting, giving each listener its
 * org.davic.media.MediaTimeEvent (the control as its source) once as playback passes the time. A time playback jumps
 * over is not reached, and a time already behind is reached only when playback comes to it again.
 * Copyright (C) 2010  William Hahne
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { BdjHost } from '../../host';
import { Invoke, andThen, inScope, type NativeResult } from '../interpreter';
import type { Jvm } from '../jvm';
import type { JClass, JMethod } from '../loader';
import type { JThread } from '../threads';
import type { JObject, JValue } from '../values';
import type { NativeTable } from './index';
import { classOf } from '../object';

const CONTROL = 'org/videolan/media/content/playlist/MediaTimeEventControlImpl';
/** The native-table key of notifyWhen(MediaTimeEventListener, long, int), which this file replaces. */
export const NOTIFY_WHEN_ID = `${CONTROL}.notifyWhen(Lorg/davic/media/MediaTimeEventListener;JI)V`;
/** The native-table key of notifyWhen(MediaTimeEventListener, long), which this file replaces. */
export const NOTIFY_WHEN = `${CONTROL}.notifyWhen(Lorg/davic/media/MediaTimeEventListener;J)V`;

const EVENT = 'org/davic/media/MediaTimeEvent';
const RECEIVE = 'receiveMediaTimeEvent(Lorg/davic/media/MediaTimeEvent;)V';
/** How often the waiting thread looks at the playlist's time. */
export const MEDIA_TIME_POLL_MS = 20;
/** Further than this between two looks, playback jumped (a seek, a new playlist): nothing in between was reached. */
const JUMP_NS = 1_000_000_000n;

/** A listener waiting for a media time. */
interface Waiting {
  readonly listener: JObject;
  readonly control: JObject;
  readonly timeNs: bigint;
  readonly id: number;
}

/**
 * Replaces MediaTimeEventControlImpl.notifyWhen with the version described above, reading the playlist's time from
 * `host.mediaTime`. Without it the requests are dropped, as libbluray drops them.
 */
export function registerMediaTimeNatives(table: NativeTable, host: BdjHost): void {
  const waiting: Waiting[] = [];
  /** Requests taken from `waiting` whose events are being delivered. */
  const delivering = new Set<Waiting>();
  // the listeners and controls are kept alive while their requests wait or are delivered
  table.addRoots({
    roots: (exact) => {
      for (const w of waiting) {
        exact(w.listener);
        exact(w.control);
      }
      for (const w of delivering) {
        exact(w.listener);
        exact(w.control);
      }
    },
  });
  let watching = false;
  /** The media time at the last look. */
  let last = 0n;
  /** The playlist's media time in nanoseconds, from the host's 90 kHz ticks. */
  const now = (): bigint => (host.mediaTime!() * 100000n) / 9n;

  /** The listener's receiveMediaTimeEvent, wherever its class has it. */
  const receiver = (listener: JObject): JMethod | undefined => {
    for (let c: JClass | null = classOf(listener); c; c = c.superClass) {
      const m = c.methods.get(RECEIVE);
      if (m) return m;
    }
    return undefined;
  };

  /** Gives `due` their events one after another, then goes on with `k`. A listener that throws is logged. */
  const deliver = (jvm: Jvm, t: JThread, due: readonly Waiting[], k: () => NativeResult): NativeResult => {
    const [w, ...rest] = due;
    if (!w) return k();
    const next = (): NativeResult => {
      delivering.delete(w);
      return deliver(jvm, t, rest, k);
    };
    const receive = receiver(w.listener);
    const cls = jvm.bootClass(EVENT);
    const init = cls.methods.get('<init>(Ljava/lang/Object;JI)V');
    if (!receive || !init) return next();
    const failed = (e: JObject): NativeResult => {
      host.log(CONTROL, 0, `a media time listener failed: ${jvm.describe(e)}`, true);
      return undefined;
    };
    // each delivery in a scope of its own: the watching thread lives as long as anything waits, and what a delivery
    // made (its MediaTimeEvent) must not stay held for all that time
    const delivered = inScope(t, () =>
      jvm.withInit(t, cls, () => {
        const event = jvm.heap.newObject(cls);
        return new Invoke(init, [event, w.control, w.timeNs, w.id], () => new Invoke(receive, [w.listener, event], () => undefined, failed), failed);
      }),
    );
    return andThen(delivered, next);
  };

  /** One look at the time after a wait, and so on while any listener waits. */
  const watch = (jvm: Jvm, t: JThread): NativeResult =>
    andThen(jvm.threads.sleep(t, MEDIA_TIME_POLL_MS), () => {
      const at = now();
      const from = last;
      last = at;
      const due: Waiting[] = [];
      if (at > from && at - from <= JUMP_NS) {
        for (let i = waiting.length - 1; i >= 0; i--) {
          const w = waiting[i]!;
          if (from <= w.timeNs && w.timeNs <= at) due.unshift(...waiting.splice(i, 1));
        }
        due.sort((a, b) => (a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0));
        for (const w of due) delivering.add(w);
      }
      return deliver(jvm, t, due, () => {
        if (waiting.length > 0 && !jvm.threads.isHalted) return watch(jvm, t);
        watching = false;
        return undefined;
      });
    });

  const notifyWhen = (jvm: Jvm, self: JValue, listener: JValue, mediaTime: JValue, id: number): NativeResult => {
    if (self === null) return jvm.throwNew('java/lang/NullPointerException');
    if (!host.mediaTime || listener === null) return undefined;
    waiting.push({ listener: listener as JObject, control: self as JObject, timeNs: mediaTime as bigint, id });
    if (!watching) {
      watching = true;
      last = now();
      jvm.threads.spawnWith(jvm.mainThread, (t) => watch(jvm, t));
    }
    return undefined;
  };

  table.replace({
    [NOTIFY_WHEN_ID]: (ctx, self, listener, mediaTime, id): NativeResult => notifyWhen(ctx.jvm, self, listener, mediaTime, id as number),
    [NOTIFY_WHEN]: (ctx, self, listener, mediaTime): NativeResult => notifyWhen(ctx.jvm, self, listener, mediaTime, 0),
  });
}
