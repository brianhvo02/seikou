/*
 * HSound: a sound clip a BD-J application loads itself, from the disc, its jar or saved data. libbluray gives it a
 * JMF player that plays nothing (src/libbluray/bdj/java/org/havi/ui/HSound.java over
 * org/videolan/media/content/audio/Handler.java) and leaves set(byte[]) unimplemented, so these sounds are silent; a
 * player plays them. This replaces HSound's methods: load and set read a clip in the format of sound.bdmv (the first
 * sound of the file), and play, loop, stop and dispose hand it to the host, which mixes it with the playback sound
 * as it does a menu's button sounds. A file that cannot be read fails with IOException; one that is not in the
 * format is logged and stays silent.
 * Copyright (C) 2010  William Hahne
 * Copyright (C) 2013  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { parseSoundBdmv, type SoundClip } from '@seikou/bdmv/sound-parser';
import type { BdjHost } from '../../host';
import type { NativeResult } from '../interpreter';
import type { Jvm } from '../jvm';
import { bytes } from '../object';
import type { JArray, JObject, JValue } from '../values';
import { ZipArchive } from '../zip';
import { urlSource } from './havi';
import type { NativeTable } from './index';
import { readVfsFile } from './io';

const HSOUND = 'org/havi/ui/HSound';
/** The native-table keys of the HSound methods this file replaces. */
export const HSOUND_KEYS = {
  load: `${HSOUND}.load(Ljava/net/URL;)V`,
  set: `${HSOUND}.set([B)V`,
  play: `${HSOUND}.play()V`,
  loop: `${HSOUND}.loop()V`,
  stop: `${HSOUND}.stop()V`,
  dispose: `${HSOUND}.dispose()V`,
} as const;

/** What an HSound holds: the host's name for it and the clip it loaded, if any. */
interface Held {
  readonly key: number;
  clip: SoundClip | null;
}

/** The first sound of a file in the format of sound.bdmv, or null when the bytes are not that. */
function clipOf(bytes: Uint8Array): SoundClip | null {
  try {
    return parseSoundBdmv(bytes).clips[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Replaces HSound's load(URL), set, play, loop, stop and dispose with the versions described above, playing through
 * `host.sound`. Without it the clips are still loaded and nothing is heard, as with libbluray.
 */
export function registerSoundNatives(table: NativeTable, host: BdjHost): void {
  const log = (msg: string): void => host.log(HSOUND, 0, msg, true);
  // by the HSound's offset; an entry goes when the collector frees its HSound, as a weak map's would
  const sounds = new Map<number, Held>();
  table.afterSweep((live) => {
    for (const at of sounds.keys()) if (!live(at)) sounds.delete(at);
  });
  let nextKey = 1;
  const held = (self: JObject): Held => {
    let h = sounds.get(self);
    if (!h) sounds.set(self, (h = { key: nextKey++, clip: null }));
    return h;
  };
  /** A new clip (or none) for the sound: what it was playing stops, as HSound.load's dispose does. */
  const replace = (self: JObject, clip: SoundClip | null): void => {
    const h = held(self);
    host.sound?.(h.key, 'stop', null);
    h.clip = clip;
  };
  const start = (self: JValue, loop: boolean, jvm: Jvm): NativeResult => {
    if (self === null) return jvm.throwNew('java/lang/NullPointerException');
    const h = sounds.get(self as JObject);
    if (h?.clip) host.sound?.(h.key, loop ? 'loop' : 'play', h.clip);
    return undefined;
  };
  const stop = (self: JValue, jvm: Jvm): NativeResult => {
    if (self === null) return jvm.throwNew('java/lang/NullPointerException');
    const h = sounds.get(self as JObject);
    if (h) host.sound?.(h.key, 'stop', null);
    return undefined;
  };

  table.replace({
    [HSOUND_KEYS.load]: (ctx, self, contents): NativeResult => {
      const jvm = ctx.jvm;
      if (self === null || contents === null) return jvm.throwNew('java/lang/NullPointerException');
      const url = contents as JObject;
      const str = (name: string): string => jvm.heap.jsString(jvm.getField(url, name, 'Ljava/lang/String;') as JObject | null) ?? '';
      const spec = `${str('protocol')}:${str('host') ? `//${str('host')}` : ''}${str('file')}`;
      const source = urlSource(str('protocol'), str('file'), spec);
      replace(self as JObject, null);
      const vfs = jvm.opts.vfs;
      if (source.kind !== 'file' || !vfs || vfs.stat(source.path)?.kind !== 'file') return jvm.throwNew('java/io/IOException', `${spec} cannot be read`);
      const { path, entry } = source;
      return readVfsFile(vfs, path, (file) => {
        let bytes = file;
        if (bytes && entry !== undefined) {
          try {
            bytes = ZipArchive.open(bytes).read(entry);
          } catch {
            bytes = null;
          }
        }
        if (!bytes) return jvm.throwNew('java/io/IOException', `${spec} cannot be read`);
        const clip = clipOf(bytes);
        if (!clip) log(`load(): ${spec} is not a sound in the format of sound.bdmv; it stays silent`);
        held(self as JObject).clip = clip;
        return undefined;
      });
    },
    [HSOUND_KEYS.set]: (ctx, self, data): NativeResult => {
      if (self === null || data === null) return ctx.jvm.throwNew('java/lang/NullPointerException');
      const all = bytes(data as JArray);
      const clip = clipOf(new Uint8Array(all.buffer, all.byteOffset, all.length).slice());
      if (!clip) log(`set(): ${all.length} bytes are not a sound in the format of sound.bdmv; it stays silent`);
      replace(self as JObject, clip);
      return undefined;
    },
    [HSOUND_KEYS.play]: (ctx, self): NativeResult => start(self, false, ctx.jvm),
    [HSOUND_KEYS.loop]: (ctx, self): NativeResult => start(self, true, ctx.jvm),
    [HSOUND_KEYS.stop]: (ctx, self): NativeResult => stop(self, ctx.jvm),
    [HSOUND_KEYS.dispose]: (ctx, self): NativeResult => {
      if (self === null) return ctx.jvm.throwNew('java/lang/NullPointerException');
      const h = sounds.get(self as JObject);
      if (h) {
        host.sound?.(h.key, 'stop', null);
        h.clip = null;
      }
      return undefined;
    },
  });
}
