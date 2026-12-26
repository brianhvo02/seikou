// SPDX-License-Identifier: LGPL-3.0-or-later
// The still a disc's Java puts behind its menu, and where Java has the video, on the app's layers. The engine decides
// which still shows, whether it fits the memory and when it goes; the app decodes and keeps the picture, and the
// script holds only its number and size.

import type { DecodeImage, ShownStill, VideoArea } from '@seikou/engine/bdj-types';
import { videoBox, videoClip, wholePicture } from '@seikou/engine/render/video-place';
import type { DeinterlaceNatives, StillNatives, VideoNatives } from './engine-parts';

/** What the engine holds in place of a decoded still: the app keeps the picture. */
export class KeptStill {
  private closed = false;

  constructor(readonly id: number, readonly width: number, readonly height: number, private readonly free: (still: KeptStill) => void) {}

  /** Frees the app's picture; a second call does nothing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.free(this);
  }
}

/** What `StillScreen` asks of the app. */
export interface StillHost extends StillNatives {
  vtClear(): void;
}

/** The stills of a disc's Java and the video's place, on the app's layers. */
export class StillScreen {
  /** The stills decoded and not closed yet. */
  private readonly kept = new Set<KeptStill>();
  private shown = false;
  private placed = false;
  private clipLogged = false;
  /** A stream's units are going to the app: the video's layer is that stream's, and must not be cleared. */
  private open = false;
  /** The video's layer may hold a picture: units were given since it was last cleared. */
  private held = false;

  constructor(private readonly native: StillHost, private readonly log: (line: string) => void) {}

  /** The BD-J provider's `decodeImage`: the app decodes and keeps the picture. Rejects when the app refuses the file. */
  readonly decode: DecodeImage = async (bytes) => {
    const answer = this.native.stillDecode(bytes);
    if (!answer) throw new Error('the app could not decode it');
    const still = new KeptStill(...answer, (closed) => {
      this.kept.delete(closed);
      this.native.stillFree(closed.id);
    });
    this.kept.add(still);
    // the engine reads an image's size and closes it, and hands it back to `setBackground`: no more than this has
    return still as unknown as ImageBitmap;
  };

  /** The compositor's `setBackground`. */
  setBackground(still: ShownStill | null): void {
    const image = still?.image as unknown as KeptStill | undefined;
    if (!still || !image || !this.kept.has(image) || !(still.rect.width > 0 && still.rect.height > 0)) {
      this.native.stillHide();
      this.shown = false;
      return;
    }
    const { x, y, width, height } = still.rect;
    this.native.stillShow(image.id, x, y, width, height);
    this.shown = true;
    this.clearGonePicture();
  }

  /** The compositor's `setVideoArea`. */
  setVideoArea(area: VideoArea | null): void {
    this.placed = area !== null;
    if (!area) {
      this.native.videoWhole();
      return;
    }
    const { x, y, width, height } = videoBox(area);
    this.native.videoPlace(x, y, width, height);
    if (this.clipLogged || wholePicture(videoClip(area))) return;
    this.clipLogged = true;
    this.log('BD-J: the clip region of the video is not applied');
  }

  /** The playlist was torn down: the video's layer may hold its last picture. */
  playlistCleared(): void {
    this.open = false;
    this.clearGonePicture();
  }

  /** A unit of a stream was handed to the app: the video's layer is that stream's from now on. */
  unitGiven(): void {
    this.open = true;
    this.held = true;
  }

  /** A disc has closed: nothing of it stays on the screen or kept. */
  reset(): void {
    if (this.shown) this.native.stillHide();
    for (const still of [...this.kept]) still.close();
    if (this.placed) this.native.videoWhole();
    this.shown = false;
    this.placed = false;
    this.clipLogged = false;
    this.open = false;
    this.held = false;
  }

  /**
   * Removes the last picture of a playlist that has ended from over a still. Never once a unit of the next stream has
   * gone to the app: clearing the layer would drop that stream's pictures from the decoder.
   */
  private clearGonePicture(): void {
    if (!this.shown || this.open || !this.held) return;
    this.native.vtClear();
    this.held = false;
  }
}

/**
 * `native` with `given` called before each `vtDecode` and `vtKeep`. The other members are inherited, not copied: a copy
 * of the answer made with a spread or `Object.keys` would lose them.
 */
export function tellingUnits<N extends Pick<VideoNatives, 'vtDecode'> & Pick<DeinterlaceNatives, 'vtKeep'>>(native: N, given: () => void): N {
  const told = Object.create(native) as N;
  told.vtDecode = (data, us, key, hevc) => {
    given();
    native.vtDecode(data, us, key, hevc);
  };
  told.vtKeep = (data, us, key) => {
    given();
    native.vtKeep(data, us, key);
  };
  return told;
}
