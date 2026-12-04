// SPDX-License-Identifier: LGPL-3.0-or-later
import { matrixByHeight } from '../deinterlace/field-input';
import { MvcPictureDecoder, type MvcWasm } from './wasm-mvc';
import type { DecodedPicture } from './wasm-video';

/**
 * The MVC decoder as the video decoder worker drives its decoders: units go in whole (a base view's access unit, with
 * the dependent view's when there is one) and pictures come out as the other decoders give them, a pair marked `stereo`
 * and twice a view's width. A picture's time is its unit's, rounded; it shows until the next one's time.
 */
export class MvcWorkerDecoder {
  private readonly decoder: MvcPictureDecoder;
  /** The time of the last picture given, and the span before it. */
  private lastPtsUs: number | null = null;
  private lastSpanUs = 0;
  /** No picture has come out since the decoder was made or reset: the next is a key picture. */
  private first = true;

  constructor(wasm: MvcWasm, opts: { readonly baseViewIsRight: boolean }) {
    this.decoder = new MvcPictureDecoder(wasm, opts);
  }

  /** One access unit of the base view at `ptsUs`, with the dependent view's unit of the same picture or null. */
  push(bytes: Uint8Array, ptsUs: number, dependent: Uint8Array | null = null): void {
    this.decoder.push(bytes, dependent, ptsUs);
  }

  /** The pictures ready now, in presentation order. */
  drain(): DecodedPicture[] {
    return this.decoder.drain().map((pair) => this.picture(pair));
  }

  /** Ends the stream: every picture still held. */
  flush(): DecodedPicture[] {
    const out = this.decoder.flush().map((pair) => this.picture(pair));
    this.start();
    return out;
  }

  /** Drops what is held (a seek). */
  reset(): void {
    this.decoder.reset();
    this.start();
  }

  /** Every picture is decoded: the dependent view refers to the base view's, so none can be skipped. */
  setSkipNonReference(): void {}

  /** Frees the decoder. */
  close(): void {
    this.decoder.close();
  }

  private start(): void {
    this.lastPtsUs = null;
    this.lastSpanUs = 0;
    this.first = true;
  }

  private picture(pair: ReturnType<MvcPictureDecoder['drain']>[number]): DecodedPicture {
    const ptsUs = Math.round(pair.ptsUs);
    if (this.lastPtsUs !== null && ptsUs > this.lastPtsUs) this.lastSpanUs = ptsUs - this.lastPtsUs;
    this.lastPtsUs = ptsUs;
    const keyFrame = this.first;
    this.first = false;
    return {
      width: pair.width,
      height: pair.height,
      displayWidth: pair.width,
      displayHeight: pair.height,
      data: pair.data,
      ptsUs,
      durationUs: this.lastSpanUs,
      keyFrame,
      matrix: matrixByHeight(pair.height),
      flags: { fieldOrder: null, progressive: true, repeatFirstField: false },
      ...(pair.stereo ? { stereo: true as const } : {}),
    };
  }
}
