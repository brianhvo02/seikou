// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { VideoArea } from '../../background';
import type { BdjHost } from '../../host';
import { Invoke } from '../interpreter';
import { Jvm } from '../jvm';
import type { JMethod } from '../loader';
import { classOf, setRefAt } from '../object';
import type { JArray, JObject, JValue } from '../values';
import { DO_CLOSE, SET_VIDEO_AREA, SET_VIDEO_TRANSFORMATION, registerVideoNatives } from './video';

const file = (rel: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
const BOOT_JARS = [file('../../../../bdj-classlib/libbluray-j2se.jar'), file('../../../../bdj-classlib/libbluray-awt-j2se.jar'), file('../../../../bdj-classlib/rt-bdj.jar')];
const PLAYLIST = 'org/videolan/media/content/playlist';
const RECT = 'Lorg/havi/ui/HScreenRectangle;';

describe("the primary video's rectangle (VideoControl.setVideoArea)", () => {
  let jvm: Jvm;
  const placed: (VideoArea | null)[] = [];
  let withArea = true;

  async function run(cls: string, key: string, args: readonly JValue[]): Promise<void> {
    const c = jvm.bootClass(cls);
    let m: JMethod | undefined;
    for (let k: typeof c | null = c; k && !m; k = k.superClass) m = k.methods.get(key);
    if (!m) throw new Error(`${cls}.${key} is missing`);
    const method = m;
    const t = jvm.threads.spawnWith(jvm.mainThread, (t) => jvm.withInit(t, c, () => new Invoke(method, args, () => undefined)));
    const ended = new AbortController();
    t.onTerminate = () => ended.abort();
    if (t.state !== 'terminated') await jvm.threads.run(ended.signal);
    t.onTerminate = null;
    if (t.state !== 'terminated') throw new Error(`${cls}.${key} did not finish`);
    if (t.uncaught) throw new Error(`${cls}.${key} threw ${classOf(t.uncaught).name}`);
  }

  /** An object of `cls` with the given fields set, without running its constructors. */
  function make(cls: string, fields: Readonly<Record<string, readonly [string, JValue]>> = {}): JObject {
    const o = jvm.heap.newObject(jvm.bootClass(cls));
    for (const [name, [desc, v]] of Object.entries(fields)) jvm.setField(o, name, desc, v);
    return o;
  }

  const rect = (x: number, y: number, w: number, h: number): JObject =>
    make('org/havi/ui/HScreenRectangle', { x: ['F', x], y: ['F', y], width: ['F', w], height: ['F', h] });
  const primary = (clip: JObject | null = null): JObject => make(`${PLAYLIST}/BackgroundVideoPresentationControlImpl`, { srcArea: [RECT, clip] });
  const setArea = (control: JObject, r: JValue): Promise<void> => run(`${PLAYLIST}/VideoControl`, 'setVideoArea(Lorg/havi/ui/HScreenRectangle;)V', [control, r]);
  /** A playlist player holding `control`, as Handler's constructor leaves it. */
  function player(control: JObject): JObject {
    const controls = jvm.heap.newArray(jvm.bootClass('[Ljavax/media/Control;'), 1) as JArray;
    setRefAt(controls, 0, control);
    return make(`${PLAYLIST}/Handler`, { controls: ['[Ljavax/media/Control;', controls] });
  }
  const close = (p: JObject): Promise<void> => run('org/videolan/media/content/BDHandler', 'doClose()Ljavax/media/ControllerErrorEvent;', [p]);

  beforeAll(async () => {
    jvm = new Jvm({
      bootJars: BOOT_JARS,
      nowMs: () => Date.now(),
      setTimer: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      stdout: () => {},
      stderr: () => {},
    });
    const host = { log: () => {}, videoArea: (area: VideoArea | null) => void placed.push(area) };
    const view = new Proxy(host, { get: (t, key) => (key === 'videoArea' && !withArea ? undefined : Reflect.get(t, key)) });
    registerVideoNatives(jvm.natives, view as unknown as BdjHost);
    await jvm.boot();
  }, 60_000);

  beforeEach(() => {
    placed.length = 0;
    withArea = true;
  });

  it('replaces the Java methods (libbluray leaves the rectangle unimplemented)', () => {
    expect(jvm.natives.replaced.has(SET_VIDEO_AREA)).toBe(true);
    expect(jvm.natives.replaced.has(DO_CLOSE)).toBe(true);
    expect(jvm.natives.replaced.has(SET_VIDEO_TRANSFORMATION)).toBe(true);
  });

  it('hands the host the rectangle and the clip region, and keeps the rectangle as libbluray does', async () => {
    const control = primary(rect(0, 0, 0.5, 1));
    const r = rect(0.5, 0.5, 0.25, 0.25);
    await setArea(control, r);
    expect(placed).toEqual([{ area: { x: 0.5, y: 0.5, width: 0.25, height: 0.25 }, clip: { x: 0, y: 0, width: 0.5, height: 1 } }]);
    expect(jvm.getField(control, 'dstArea', RECT)).toBe(r);
  });

  it('the whole picture on the whole screen is no area', async () => {
    const control = primary();
    await setArea(control, rect(0, 0, 0.5, 0.5));
    await setArea(control, rect(0, 0, 1, 1));
    expect(placed[1]).toBeNull();
  });

  it('a transformation set before the playlist is prefetched scales the screen-sized picture, each side by its factor', async () => {
    // a control whose player has no playlist yet: the stream's picture size is not known
    const control = make(`${PLAYLIST}/BackgroundVideoPresentationControlImpl`, { srcArea: [RECT, rect(0, 0, 1, 1)], player: [`L${PLAYLIST}/Handler;`, make(`${PLAYLIST}/Handler`)] });
    const transform = make('org/dvb/media/VideoTransformation', {
      hscaling: ['F', 0.5], vscaling: ['F', 0.25],
      position: ['Lorg/havi/ui/HScreenPoint;', make('org/havi/ui/HScreenPoint', { x: ['F', 0.5], y: ['F', 0.25] })],
    });
    await run(`${PLAYLIST}/BackgroundVideoPresentationControlImpl`, 'setVideoTransformation(Lorg/dvb/media/VideoTransformation;)Z', [control, transform]);
    expect(placed).toEqual([{ area: { x: 0.5, y: 0.25, width: 0.5, height: 0.25 }, clip: { x: 0, y: 0, width: 1, height: 1 } }]);
    // no transformation changes nothing
    await run(`${PLAYLIST}/BackgroundVideoPresentationControlImpl`, 'setVideoTransformation(Lorg/dvb/media/VideoTransformation;)Z', [control, null]);
    expect(placed).toHaveLength(1);
  });

  it('leaves the picture-in-picture control as libbluray has it', async () => {
    const pip = make(`${PLAYLIST}/PiPControlImpl`);
    const r = rect(0.5, 0.5, 0.25, 0.25);
    await setArea(pip, r);
    expect(placed).toEqual([]);
    expect(jvm.getField(pip, 'dstArea', RECT)).toBe(r);
  });

  it('a player that closes takes its rectangle with it; another player closing changes nothing', async () => {
    const control = primary();
    await setArea(control, rect(0, 0, 0.5, 0.5));
    await close(player(primary()));
    expect(placed).toHaveLength(1);
    await close(player(control));
    expect(placed).toEqual([expect.anything(), null]);
    await close(player(control));
    expect(placed).toHaveLength(2);
  });

  it('without a host that places video it only keeps the field', async () => {
    withArea = false;
    const control = primary();
    const r = rect(0, 0, 0.5, 0.5);
    await setArea(control, r);
    expect(placed).toEqual([]);
    expect(jvm.getField(control, 'dstArea', RECT)).toBe(r);
  });
});
