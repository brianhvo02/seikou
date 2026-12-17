// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * JPEG images loaded in Java. The class library's sun.awt.image.JPEGImageDecoder leaves the decoding to a native
 * method (libjpeg in a JRE); here that native reads the stream to its end, has the host decode the picture (the
 * browser's decoder) and hands the decoder its header and rows as the JRE's native does: sendHeaderInfo once, then
 * sendPixels for each row from the top, as opaque RGB. Without a host decoder, or for bytes it cannot decode, the
 * load fails with sun.awt.image.ImageFormatException, as a damaged file does in a JRE.
 */

import type { BdjHost } from '../../host';
import { Invoke, Suspend, ThrowResult, inScope, type NativeResult } from '../interpreter';
import type { Jvm } from '../jvm';
import { arrayLength, bytes, ints } from '../object';
import type { JArray, JObject, JValue } from '../values';
import type { NativeTable } from './index';
import { each, method, virtual } from './util';

const DECODER = 'sun/awt/image/JPEGImageDecoder';
/** The native-table key of JPEGImageDecoder.readImage(InputStream, byte[]). */
export const READ_IMAGE = `${DECODER}.readImage(Ljava/io/InputStream;[B)V`;
const FORMAT_EXCEPTION = 'sun/awt/image/ImageFormatException';
/** The most pixels of a picture that is handed to Java (an image of 4096 by 4096). */
const MAX_PIXELS = 4096 * 4096;
/** The most bytes read from the stream (a JPEG of the largest picture is far smaller). */
const MAX_BYTES = 64 * 1024 * 1024;

/** Reads `stream` to its end through `buf`, then gives `k` the bytes (null past MAX_BYTES). */
function readAll(jvm: Jvm, stream: JObject, buf: JArray, k: (bytes: Uint8Array | null) => NativeResult): NativeResult {
  const read = virtual(stream, jvm.bootClass('java/io/InputStream'), 'read([BII)I');
  const room = arrayLength(buf);
  const parts: Uint8Array[] = [];
  let total = 0;
  const step = (): NativeResult =>
    new Invoke(read, [stream, buf, 0, room], (n) => {
      const got = n as number;
      if (got < 0) {
        const out = new Uint8Array(total);
        let at = 0;
        for (const p of parts) {
          out.set(p, at);
          at += p.length;
        }
        return k(out);
      }
      if (got > 0) {
        const data = bytes(buf);
        parts.push(new Uint8Array(data.buffer, data.byteOffset, got).slice());
        total += got;
        if (total > MAX_BYTES) return k(null);
      }
      return step();
    });
  return room > 0 ? step() : k(null);
}

/**
 * Registers JPEGImageDecoder's natives: initIDs does nothing, and readImage decodes through `host.decodeJpeg` as
 * described above.
 */
export function registerJpegNatives(table: NativeTable, host: BdjHost): void {
  table.register({
    [`${DECODER}.initIDs(Ljava/lang/Class;)V`]: () => undefined,
    [READ_IMAGE]: (ctx, self, stream, buf): NativeResult => {
      const jvm = ctx.jvm;
      if (self === null || stream === null || buf === null) return jvm.throwNew('java/lang/NullPointerException');
      const decoder = self as JObject;
      const bad = (why: string): NativeResult => jvm.throwNew(FORMAT_EXCEPTION, why);
      const decode = host.decodeJpeg?.bind(host);
      if (!decode) return bad('this player has no JPEG decoder');
      return readAll(jvm, stream as JObject, buf as JArray, (bytes) => {
        if (!bytes) return bad('the JPEG stream is too long');
        const decoded = decode(bytes).then((p) => ({ ok: true as const, p }), () => ({ ok: false as const }));
        let picture: Awaited<typeof decoded> | null = null;
        // a Suspend's promise gives a Java value only: the picture stays here
        return new Suspend(decoded.then((r) => void (picture = r)), (settled): NativeResult => {
          if (settled instanceof ThrowResult) return settled;
          const r = picture as Awaited<typeof decoded> | null;
          if (!r?.ok) return bad('Not a JPEG file, or one the player cannot decode');
          const { width, height, rgba } = r.p;
          if (!(width > 0 && height > 0) || width * height > MAX_PIXELS || rgba.length < width * height * 4) return bad('JPEG picture too large');
          const header = method(jvm.bootClass(DECODER), 'sendHeaderInfo(IIZZZ)Z');
          const pixels = method(jvm.bootClass(DECODER), 'sendPixels([II)Z');
          const intArray = jvm.bootClass('[I');
          // not grey, no alpha, one pass
          return new Invoke(header, [decoder, width, height, 0, 0, 0], () => {
            const rows = Array.from({ length: height }, (_, y) => y);
            let going = true;
            // each row in a scope of its own: its array is let go once sendPixels has it, not at the decode's end
            return each(rows, (y): NativeResult => inScope(ctx.thread, () => {
              if (!going) return undefined;
              const row = jvm.heap.newArray(intArray, width);
              const out = ints(row);
              let at = y * width * 4;
              for (let x = 0; x < width; x++, at += 4) out[x] = (rgba[at]! << 16) | (rgba[at + 1]! << 8) | rgba[at + 2]!;
              return new Invoke(pixels, [decoder, row, y], (more: JValue | undefined) => {
                if (!more) going = false; // the consumer went away (the decoder's `aborted`)
                return undefined;
              });
            }), () => undefined);
          });
        });
      });
    },
  });
}
