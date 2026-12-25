// SPDX-License-Identifier: LGPL-3.0-or-later
// Messages between the player's script engine and Java's (Sources/JavaThread.swift): what a browser's postMessage
// does between the engine worker and the BD-J worker. A message goes as JSON with its buffers beside it; the app
// hands a buffer on by address when it is memory both engines may see (the registers, the status block, the graphics
// plane, the class library's mapped files), else as a copy.
declare const mailSend: (json: string, buffers: ArrayBufferLike[]) => void;
declare const mailTake: () => Array<[string, ArrayBuffer[]]>;

const VIEWS: Record<string, new (b: ArrayBuffer, at: number, length: number) => ArrayBufferView> = {
  Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
} as never;

/** Sends `message` to the other engine. A view of part of a buffer goes as a copy of that part alone. */
export function sendMail(message: unknown): void {
  const buffers: ArrayBufferLike[] = [];
  const slots = new Map<ArrayBufferLike, number>();
  const slot = (b: ArrayBufferLike): number => { let i = slots.get(b); if (i === undefined) { i = buffers.length; buffers.push(b); slots.set(b, i); } return i; };
  const json = JSON.stringify(message, (_k, v: unknown) => {
    if (v instanceof ArrayBuffer) return { $buffer: slot(v) };
    if (ArrayBuffer.isView(v)) {
      const whole = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength;
      const view = whole ? v : (v as Uint8Array).slice();
      return { $view: v.constructor.name, buffer: slot(view.buffer), at: view.byteOffset, length: (view as Uint8Array).length };
    }
    if (typeof v === 'number' && !Number.isFinite(v)) return { $number: String(v) };
    return v;
  });
  mailSend(json, buffers);
}

/** The messages that have arrived for this engine, oldest first. */
export function takeMail(): unknown[] {
  const rows = mailTake();
  const out: unknown[] = [];
  for (const [json, buffers] of rows) {
    out.push(JSON.parse(json, (_k, v: any) => {
      if (v !== null && typeof v === 'object') {
        if (typeof v.$buffer === 'number') return buffers[v.$buffer];
        if (typeof v.$view === 'string') return new VIEWS[v.$view]!(buffers[v.buffer]!, v.at, v.length);
        if (typeof v.$number === 'string') return Number(v.$number);
      }
      return v;
    }));
  }
  return out;
}
