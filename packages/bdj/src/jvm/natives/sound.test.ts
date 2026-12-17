// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildSoundBdmv } from '../../../../../tests/helpers/bdmv-builders';
import { keepAlive, storedZip } from '../../../../../tests/helpers/jvm-asm';
import { syntheticSource } from '../../../../../tests/helpers/synthetic-disc';
import type { BdjSoundClip, SoundAction } from '../../background';
import type { BdjHost } from '../../host';
import { Invoke } from '../interpreter';
import { Jvm } from '../jvm';
import type { JMethod } from '../loader';
import type { JObject, JValue } from '../values';
import { Vfs } from '../vfs';
import { ZipArchive } from '../zip';
import { HSOUND_KEYS, registerSoundNatives } from './sound';
import { byteArray } from './util';
import { classOf } from '../object';

const file = (rel: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
const RT = file('../../../../bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../../../bdj-classlib/libbluray-j2se.jar'), file('../../../../bdj-classlib/libbluray-awt-j2se.jar'), RT];
const HSOUND = 'org/havi/ui/HSound';
const BEEP = buildSoundBdmv([{ channels: 2, samples: Int16Array.of(1, -1, 2, -2) }, { channels: 1, samples: Int16Array.of(9) }]);
const CLICK = buildSoundBdmv([{ channels: 1, samples: Int16Array.of(5, 6, 7) }]);

describe('HSound (a BD-J title playing its own sound clips)', () => {
  let jvm: Jvm;
  const heard: { key: number; action: SoundAction; clip: BdjSoundClip | null }[] = [];
  const logged: string[] = [];
  let withSound = true;
  /** The objects the test makes and holds across runs of the scheduler, which the collector cannot see. */
  let keep: <T>(v: T) => T;

  /** Runs the method; the name of the exception it threw, or null. */
  async function run(key: string, args: readonly JValue[]): Promise<string | null> {
    const c = jvm.bootClass(HSOUND);
    const m: JMethod | undefined = c.methods.get(key);
    if (!m) throw new Error(`HSound.${key} is missing`);
    args.forEach(keep);
    const t = jvm.threads.spawnWith(jvm.mainThread, (t) => jvm.withInit(t, c, () => new Invoke(m, args, () => undefined)));
    const ended = new AbortController();
    t.onTerminate = () => ended.abort();
    if (t.state !== 'terminated') await jvm.threads.run(ended.signal);
    t.onTerminate = null;
    if (t.state !== 'terminated') throw new Error(`HSound.${key} did not finish`);
    return t.uncaught ? classOf(t.uncaught).name : null;
  }

  const sound = (): JObject => keep(jvm.heap.newObject(jvm.bootClass(HSOUND)));
  function url(protocol: string, path: string): JObject {
    const u = keep(jvm.heap.newObject(jvm.bootClass('java/net/URL')));
    jvm.setField(u, 'protocol', 'Ljava/lang/String;', jvm.heap.newString(protocol));
    jvm.setField(u, 'file', 'Ljava/lang/String;', jvm.heap.newString(path));
    return u;
  }
  const load = (s: JObject, u: JValue): Promise<string | null> => run('load(Ljava/net/URL;)V', [s, u]);
  const call = (s: JObject, name: 'play' | 'loop' | 'stop' | 'dispose'): Promise<string | null> => run(`${name}()V`, [s]);
  const said = (): string[] => heard.map((h) => `${h.action} ${h.key}${h.clip ? ` ${h.clip.channels}ch [${Array.from(h.clip.samples).join(',')}]` : ''}`);

  beforeAll(async () => {
    const source = syntheticSource(new Map([
      ['BDMV/JAR/00000/beep.bdmv', new Uint8Array(BEEP)],
      ['BDMV/JAR/00000/notes.txt', new Uint8Array(new TextEncoder().encode('not a sound'))],
      ['BDMV/JAR/00000.jar', new Uint8Array(storedZip([['sounds/click.bdmv', CLICK]]))],
    ]));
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
      log: (_file: string | null, _line: number, msg: string) => void logged.push(msg),
      sound: (key: number, action: SoundAction, clip: BdjSoundClip | null) => void heard.push({ key, action, clip }),
    };
    const view = new Proxy(host, { get: (t, key) => (key === 'sound' && !withSound ? undefined : Reflect.get(t, key)) });
    keep = keepAlive(jvm).keep;
    registerSoundNatives(jvm.natives, view as unknown as BdjHost);
    await jvm.boot();
  }, 60_000);

  beforeEach(() => {
    heard.length = 0;
    logged.length = 0;
    withSound = true;
  });

  it("replaces HSound's methods (libbluray's play nothing)", () => {
    for (const key of Object.values(HSOUND_KEYS)) expect(jvm.natives.replaced.has(key)).toBe(true);
  });

  it('plays the first sound of a file of the disc, once or until stopped, and stops it', async () => {
    const s = sound();
    expect(await load(s, url('file', '/disc/BDMV/JAR/00000/beep.bdmv'))).toBeNull();
    heard.length = 0; // loading stops what the sound was playing
    await call(s, 'play');
    await call(s, 'loop');
    await call(s, 'stop');
    const key = heard[0]!.key;
    expect(said()).toEqual([`play ${key} 2ch [1,-1,2,-2]`, `loop ${key} 2ch [1,-1,2,-2]`, `stop ${key}`]);
    // another HSound has its own key
    const other = sound();
    await load(other, url('file', '/disc/BDMV/JAR/00000/beep.bdmv'));
    heard.length = 0;
    await call(other, 'play');
    expect(heard[0]!.key).not.toBe(key);
  });

  it('loads through the String form, from a jar, and from bytes', async () => {
    const s = sound();
    expect(await run('load(Ljava/lang/String;)V', [s, jvm.heap.newString('/disc/BDMV/JAR/00000/beep.bdmv')])).toBeNull();
    await call(s, 'play');
    expect(said().at(-1)).toMatch(/^play \d+ 2ch \[1,-1,2,-2\]$/);
    expect(await load(s, url('jar', 'file:/disc/BDMV/JAR/00000.jar!/sounds/click.bdmv'))).toBeNull();
    await call(s, 'play');
    expect(said().at(-1)).toMatch(/^play \d+ 1ch \[5,6,7\]$/);
    expect(await run('set([B)V', [s, byteArray(jvm, BEEP)])).toBeNull();
    await call(s, 'play');
    expect(said().at(-1)).toMatch(/^play \d+ 2ch \[1,-1,2,-2\]$/);
  });

  it('a file that cannot be read fails with IOException and leaves the sound empty', async () => {
    const s = sound();
    await load(s, url('file', '/disc/BDMV/JAR/00000/beep.bdmv'));
    expect(await load(s, url('file', '/disc/BDMV/JAR/00000/none.bdmv'))).toBe('java/io/IOException');
    expect(await load(s, url('http', '//example.invalid/a.bdmv'))).toBe('java/io/IOException');
    heard.length = 0;
    await call(s, 'play');
    expect(heard).toEqual([]);
  });

  it('a file or bytes in another format are logged and stay silent', async () => {
    const s = sound();
    expect(await load(s, url('file', '/disc/BDMV/JAR/00000/notes.txt'))).toBeNull();
    expect(await run('set([B)V', [s, byteArray(jvm, new Uint8Array(12))])).toBeNull();
    heard.length = 0;
    await call(s, 'play');
    expect(heard).toEqual([]);
    expect(logged).toEqual([expect.stringContaining('notes.txt is not a sound'), expect.stringContaining('12 bytes are not a sound')]);
  });

  it('a disposed sound stops and plays nothing until it is loaded again; an empty one does nothing', async () => {
    const s = sound();
    await load(s, url('file', '/disc/BDMV/JAR/00000/beep.bdmv'));
    await call(s, 'loop');
    heard.length = 0;
    await call(s, 'dispose');
    await call(s, 'play');
    expect(said()).toEqual([`stop ${heard[0]!.key}`]);
    heard.length = 0;
    const empty = sound();
    await call(empty, 'play');
    await call(empty, 'stop');
    await call(empty, 'dispose');
    expect(heard).toEqual([]);
  });

  it('without a host that plays sounds nothing is heard and nothing fails', async () => {
    withSound = false;
    const s = sound();
    expect(await load(s, url('file', '/disc/BDMV/JAR/00000/beep.bdmv'))).toBeNull();
    expect(await call(s, 'play')).toBeNull();
    expect(await call(s, 'dispose')).toBeNull();
    expect(heard).toEqual([]);
  });
});
