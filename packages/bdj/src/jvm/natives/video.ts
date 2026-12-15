/*
 * Where a playlist's video is drawn. libbluray keeps the rectangle Java sets for the primary video
 * (VideoControl.setVideoArea, reached from BackgroundVideoPresentationControl.setVideoTransformation and
 * AWTVideoSizeControl.setSize) and logs "unimplemented", so the picture always fills the screen; a player draws it
 * where Java asked. This replaces that method: it keeps the rectangle as libbluray's Java does
 * (src/libbluray/bdj/java/org/videolan/media/content/playlist/VideoControl.java and
 * BackgroundVideoPresentationControlImpl.java), then hands it and the clip region (the part of the picture shown,
 * VideoControl.setClipRegion's) to the host. setVideoTransformation is replaced too: libbluray sizes the rectangle from
 * the stream's picture size, which is unknown (0 by 0) until the playlist is prefetched, and by the horizontal factor
 * both ways; here an unknown picture counts as filling the screen, each factor scales its own side and it is the clip
 * region that is scaled, so a
 * transformation set before the start does not shrink the picture to nothing. A playlist player that closes takes its rectangle with it
 * (BDHandler.doClose, which does nothing in libbluray). The picture-in-picture control shares the class and is left
 * as libbluray has it.
 * Copyright (C) 2010  William Hahne
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { ScreenRect } from '../../background';
import type { BdjHost } from '../../host';
import { Invoke, type NativeResult } from '../interpreter';
import type { JClass } from '../loader';
import type { Jvm } from '../jvm';
import { arrayLength, classOf, refAt } from '../object';
import type { JArray, JObject, JValue } from '../values';
import type { NativeTable } from './index';
import { virtual } from './util';

/** The native-table key of VideoControl.setVideoArea(HScreenRectangle), which this file replaces. */
export const SET_VIDEO_AREA = 'org/videolan/media/content/playlist/VideoControl.setVideoArea(Lorg/havi/ui/HScreenRectangle;)V';
/** The native-table key of BackgroundVideoPresentationControlImpl.setVideoTransformation(VideoTransformation), which this file replaces. */
export const SET_VIDEO_TRANSFORMATION = 'org/videolan/media/content/playlist/BackgroundVideoPresentationControlImpl.setVideoTransformation(Lorg/dvb/media/VideoTransformation;)Z';
/** The native-table key of BDHandler.doClose(), which this file replaces. */
export const DO_CLOSE = 'org/videolan/media/content/BDHandler.doClose()Ljavax/media/ControllerErrorEvent;';

const RECT = 'Lorg/havi/ui/HScreenRectangle;';
const PRIMARY_VIDEO = 'org/videolan/media/content/playlist/BackgroundVideoPresentationControlImpl';
const PLAYLIST_PLAYER = 'org/videolan/media/content/playlist/Handler';
/** The whole screen, and the whole picture. */
const WHOLE: ScreenRect = { x: 0, y: 0, width: 1, height: 1 };

const isA = (o: JObject, name: string): boolean => {
  for (let c: JClass | null = classOf(o); c; c = c.superClass) if (c.name === name) return true;
  return false;
};

/** HScreenRectangle's public fields; the whole when there is none. */
function rectOf(jvm: Jvm, r: JObject | null): ScreenRect {
  if (!r) return WHOLE;
  const f = (name: string): number => jvm.getField(r, name, 'F') as number;
  return { x: f('x'), y: f('y'), width: f('width'), height: f('height') };
}

const whole = (r: ScreenRect): boolean => r.x === 0 && r.y === 0 && r.width === 1 && r.height === 1;

/**
 * Replaces VideoControl.setVideoArea and BDHandler.doClose with the versions described above: the primary video's
 * rectangle and clip region go to `host.videoArea`, and null (the whole screen again) when the playlist player whose
 * rectangle is in force closes. Without `host.videoArea` they only keep the field, as libbluray does.
 */
export function registerVideoNatives(table: NativeTable, host: BdjHost): void {
  /** The control whose rectangle the host has now; kept alive, since doClose compares its own controls with it. */
  let inForce: JObject | null = null;
  table.addRoots({
    roots: (exact) => {
      if (inForce !== null) exact(inForce);
    },
  });
  /** VideoControl.setVideoArea: libbluray's body without its "unimplemented" log, then the host. */
  const setVideoArea = (jvm: Jvm, control: JObject, rectangle: JValue): void => {
    jvm.setField(control, 'dstArea', RECT, rectangle);
    if (!host.videoArea || !isA(control, PRIMARY_VIDEO)) return;
    const area = rectOf(jvm, rectangle as JObject | null);
    const clip = rectOf(jvm, jvm.getField(control, 'srcArea', RECT) as JObject | null);
    if (whole(area) && whole(clip)) {
      inForce = null;
      host.videoArea(null);
    } else {
      inForce = control;
      host.videoArea({ area, clip });
    }
  };
  table.replace({
    [SET_VIDEO_AREA]: (ctx, self, rectangle): NativeResult => {
      if (self === null) return ctx.jvm.throwNew('java/lang/NullPointerException');
      setVideoArea(ctx.jvm, self as JObject, rectangle);
      return undefined;
    },
    [SET_VIDEO_TRANSFORMATION]: (ctx, self, transform): NativeResult => {
      const jvm = ctx.jvm;
      if (self === null) return jvm.throwNew('java/lang/NullPointerException');
      if (transform === null) return 0;
      const control = self as JObject;
      const t = transform as JObject;
      const base = jvm.bootClass(PRIMARY_VIDEO);
      const size = (d: JValue | undefined): readonly [number, number] => [jvm.getField(d as JObject, 'width', 'I') as number, jvm.getField(d as JObject, 'height', 'I') as number];
      // libbluray's body: the clip region first (VideoTransformation.getClipRegion's value; pan and scan is never set)
      const clip = jvm.getField(t, 'clip', 'Ljava/awt/Rectangle;');
      return new Invoke(virtual(control, base, 'setClipRegion(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;'), [control, clip], () =>
        new Invoke(virtual(control, base, 'getInputVideoSize()Ljava/awt/Dimension;'), [control], (videoSize) =>
          new Invoke(virtual(control, base, 'getScreenSize()Ljava/awt/Dimension;'), [control], (screenSize) => {
            const [vw, vh] = size(videoSize);
            const [sw, sh] = size(screenSize);
            const position = jvm.getField(t, 'position', 'Lorg/havi/ui/HScreenPoint;') as JObject;
            const h = jvm.getField(t, 'hscaling', 'F') as number;
            const v = jvm.getField(t, 'vscaling', 'F') as number;
            const rectangle = jvm.heap.newObject(jvm.bootClass('org/havi/ui/HScreenRectangle'));
            jvm.setField(rectangle, 'x', 'F', Math.fround(jvm.getField(position, 'x', 'F') as number));
            jvm.setField(rectangle, 'y', 'F', Math.fround(jvm.getField(position, 'y', 'F') as number));
            // the clip region is what is scaled; a picture whose size is not known yet counts as filling the screen
            const shown = rectOf(jvm, jvm.getField(control, 'srcArea', RECT) as JObject | null);
            jvm.setField(rectangle, 'width', 'F', Math.fround(shown.width * (vw > 0 && sw > 0 ? (vw * h) / sw : h)));
            jvm.setField(rectangle, 'height', 'F', Math.fround(shown.height * (vh > 0 && sh > 0 ? (vh * v) / sh : v)));
            setVideoArea(jvm, control, rectangle);
            return 1;
          })));
    },
    [DO_CLOSE]: (ctx, self): NativeResult => {
      if (self === null || inForce === null || !isA(self as JObject, PLAYLIST_PLAYER)) return null;
      const controls = ctx.jvm.getField(self as JObject, 'controls', '[Ljavax/media/Control;') as JArray | null;
      if (controls && Array.from({ length: arrayLength(controls) }, (_, i) => refAt(controls, i)).includes(inForce)) {
        inForce = null;
        host.videoArea?.(null);
      }
      return null;
    },
  });
}
