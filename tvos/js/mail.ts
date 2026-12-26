// SPDX-License-Identifier: LGPL-3.0-or-later

/**
 * The app's side of the messages between the player's script engine and Java's. `mailSend` takes a message as JSON with
 * its buffers beside it, and hands a buffer on by address when it is memory both engines may see (the registers, the
 * status block, the graphics plane), else as a copy. `mailTake` gives the messages that have arrived, oldest first.
 */
export interface MailNatives {
  mailSend(json: string, buffers: ArrayBufferLike[]): void;
  mailTake(): readonly (readonly [json: string, buffers: readonly ArrayBuffer[]])[];
}

type ViewMaker = new (buffer: ArrayBuffer, at: number, length: number) => ArrayBufferView;

const VIEWS: Readonly<Record<string, ViewMaker>> = {
  Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
};

/** Sends `message` to the other engine. A view of part of a buffer goes as a copy of that part alone. */
export function sendMail(native: Pick<MailNatives, 'mailSend'>, message: unknown): void {
  const buffers: ArrayBufferLike[] = [];
  const slots = new Map<ArrayBufferLike, number>();
  const slot = (b: ArrayBufferLike): number => {
    let i = slots.get(b);
    if (i === undefined) {
      i = buffers.length;
      buffers.push(b);
      slots.set(b, i);
    }
    return i;
  };
  const json = JSON.stringify(message, (_key, v: unknown) => {
    if (v instanceof ArrayBuffer) return { $buffer: slot(v) };
    if (ArrayBuffer.isView(v)) {
      const whole = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength;
      const view = whole ? (v as Uint8Array) : (v as Uint8Array).slice();
      return { $view: v.constructor.name, buffer: slot(view.buffer), at: view.byteOffset, length: view.length };
    }
    if (typeof v === 'number' && !Number.isFinite(v)) return { $number: String(v) };
    return v;
  });
  native.mailSend(json, buffers);
}

/** The messages that have arrived for this engine, oldest first. */
export function takeMail(native: Pick<MailNatives, 'mailTake'>): unknown[] {
  return native.mailTake().map(([json, buffers]) =>
    JSON.parse(json, (_key, v: unknown) => {
      if (v === null || typeof v !== 'object') return v;
      const packed = v as { $buffer?: unknown; $view?: unknown; $number?: unknown; buffer: number; at: number; length: number };
      if (typeof packed.$buffer === 'number') return buffers[packed.$buffer];
      if (typeof packed.$view === 'string') return new VIEWS[packed.$view]!(buffers[packed.buffer]!, packed.at, packed.length);
      if (typeof packed.$number === 'string') return Number(packed.$number);
      return v;
    }),
  );
}
