/*
 * Original code for Seikou: TypeScript's side of the C module's inflate streams (packages/bdj/native/streams.c), one
 * for each java.util.zip.Inflater that has one: the handles, the state each stream's zlib keeps, what keeps that state
 * alive, and the calls.
 *
 * A stream is named by a handle from 1 to STREAMS_MAX - 1, given out here and taken back when the stream closes. On a
 * WebAssembly module its state is a byte[] of INFLATE_STATE_BYTES allocated here (from the heap, never by running a
 * collection) and named by the handle's word in the stream table, an untraced table object of STREAMS_MAX words of its
 * own class, made with the first stream as store.ts makes the monitor table and found by C through HEAP_STREAMS. The
 * table's words are memory Java can reach, so what keeps the state alive is this file's own list, read by one root
 * source for each block of the heap: the table and every open stream's state array. On a native host's module the
 * state is the host's memory (NativeModule.hostStreams) and nothing here is in the heap.
 *
 * Every stream belongs to an owner, a JVM's disposal token (Jvm.owner): disposing the JVM closes its streams.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { Jvm } from '../jvm';
import type { JArray } from '../values';
import { I32, U32, addHeapRoots, allocate, heapGeneration, registerClass } from '../store';
import {
  HEAP_RESULT, HEAP_STREAMS, INFLATE_MESSAGE_OTHER, INFLATE_STATE_BYTES, KERNEL_OK, OBJECT_HEADER_BYTES, RESULT_IN, RESULT_MESSAGE, RESULT_OUT, RESULT_SUM,
  RESULT_ZLIB, STREAMS_MAX,
} from './layout';
import type { NativeModule } from './module';
import { countKernel } from './kernels';

/**
 * zlib's messages for a corrupt stream, by the index C answers in RESULT_MESSAGE (1 to 15; 0 is none): the texts a
 * DataFormatException carries, in both modes (packages/bdj/src/jvm/zip.ts throws them too).
 */
export const INFLATE_MESSAGES: readonly string[] = [
  '',
  'incorrect header check',
  'unknown compression method',
  'invalid window size',
  'invalid block type',
  'invalid stored block lengths',
  'too many length or distance symbols',
  'invalid code lengths set',
  'invalid bit length repeat',
  'invalid code -- missing end-of-block',
  'invalid literal/lengths set',
  'invalid distances set',
  'invalid literal/length code',
  'invalid distance code',
  'invalid distance too far back',
  'incorrect data check',
];

/** An open inflate stream in the C module. */
export interface NativeStream {
  /** The stream's handle in C, 1 to STREAMS_MAX - 1. */
  readonly handle: number;
  /** The JVM's disposal token (Jvm.owner) the stream belongs to. */
  readonly owner: object;
  /** Raw (no zlib wrapper) rather than zlib-wrapped. */
  readonly nowrap: boolean;
}

/** What one streamInflate call answered: one object, reused by every call (read it before the next). */
export interface InflateAnswer {
  /** KERNEL_OK (0), or the refusal C answered; nothing below holds anything else then. */
  code: number;
  /** Input bytes consumed. */
  consumed: number;
  /** Output bytes written. */
  written: number;
  /** The stream's running Adler-32, unsigned (1 for a raw stream, and while a dictionary is asked for). */
  adler: number;
  /** zlib's return code: Z_OK 0, Z_STREAM_END 1, Z_NEED_DICT 2, Z_STREAM_ERROR -2, Z_DATA_ERROR -3, Z_MEM_ERROR -4, Z_BUF_ERROR -5. */
  zlib: number;
  /**
   * For Z_DATA_ERROR, zlib's message (INFLATE_MESSAGES), or null when it named one not on the list (only a forged
   * state can); null otherwise.
   */
  message: string | null;
}

/** A stream as this file keeps it. */
class Stream implements NativeStream {
  constructor(
    readonly handle: number,
    readonly owner: object,
    readonly nowrap: boolean,
    readonly module: NativeModule,
    /** The state's byte[] on a WebAssembly module; 0 on a native host's. */
    readonly state: number,
  ) {}
  open = true;
}

/** The streams of the heap's block now (`generation`), by handle. */
let streams: (Stream | undefined)[] = [];
let freeHandles: number[] = [];
let nextHandle = 1;
let openCount = 0;
/** The stream table's object (0 before the first stream on a WebAssembly module) and its class id. */
let tableObject = 0;
let tableClass = 0;
/** The block these belong to: a heap made again starts with none (its JVMs were all disposed, closing them). */
let generation = 0;

/** Starts afresh when the heap's block is another than the one the streams were made in. */
function sameBlock(): void {
  const g = heapGeneration();
  if (g === generation) return;
  generation = g;
  streams = [];
  freeHandles = [];
  nextHandle = 1;
  openCount = 0;
  tableObject = 0;
  tableClass = 0;
  const mine = g;
  addHeapRoots({
    roots: (exact) => {
      if (generation !== mine) return;
      if (tableObject !== 0) exact(tableObject);
      for (const s of streams) if (s !== undefined && s.state !== 0) exact(s.state);
    },
  });
}

/** Makes the stream table and names it in HEAP_STREAMS; false, changing nothing, when the heap has no room. */
function makeTable(): boolean {
  if (tableClass === 0) tableClass = registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 4, refElements: false });
  const at = allocate(tableClass, STREAMS_MAX, false);
  if (at === 0) return false;
  tableObject = at;
  U32[HEAP_STREAMS >>> 2] = at + OBJECT_HEADER_BYTES;
  return true;
}

/**
 * Opens a stream in `jvm`'s C module, raw when `nowrap`, owned by the JVM: its state allocated (on a WebAssembly
 * module, a byte[] from the heap; never by running a collection) and zlib's inflate set up over it. Null, with nothing
 * kept, when the JVM has no module, every handle is in use, the heap has no room, or C refuses.
 */
export function openStream(jvm: Jvm, nowrap: boolean): NativeStream | null {
  const m = jvm.module;
  if (m === undefined) return null;
  if (m.memory.buffer !== U32.buffer) throw new Error('a stream was asked of a C module whose memory is not the heap\'s');
  sameBlock();
  const handle = freeHandles.pop() ?? (nextHandle < STREAMS_MAX ? nextHandle++ : 0);
  if (handle === 0) return null;
  let state = 0;
  if (!m.hostStreams) {
    if (tableObject === 0 && !makeTable()) {
      freeHandles.push(handle);
      return null;
    }
    state = allocate(jvm.loader.arrayOf(jvm.loader.primitive('B')).classId, INFLATE_STATE_BYTES, false);
    if (state === 0) {
      freeHandles.push(handle);
      return null;
    }
  }
  if (m.inflateOpen(handle, state, nowrap ? 1 : 0) !== KERNEL_OK) {
    freeHandles.push(handle);
    return null;
  }
  const s = new Stream(handle, jvm.owner, nowrap, m, state);
  streams[handle] = s;
  openCount++;
  return s;
}

const answer: InflateAnswer = { code: 0, consumed: 0, written: 0, adler: 1, zlib: 0, message: null };

/** The stream `s` is, open, in this block; throws for one that is closed or another block's. */
function own(s: NativeStream): Stream {
  if (!(s instanceof Stream) || !s.open || generation !== heapGeneration() || streams[s.handle] !== s) throw new Error(`inflate stream ${s.handle} is not open`);
  return s;
}

/**
 * Inflates on `s` from `inArr[inOff, inOff + inLen)` (null for no input, with `inLen` 0) into `outArr[outOff, outOff +
 * outLen)`, in C (zlib's inflate with Z_PARTIAL_FLUSH): the answer (reused by every call), whose `code` is not KERNEL_OK
 * when C refused the call having written nothing. Counted as kernel 'inflate'.
 */
export function streamInflate(s: NativeStream, inArr: JArray | null, inOff: number, inLen: number, outArr: JArray, outOff: number, outLen: number): InflateAnswer {
  const st = own(s);
  const code = st.module.inflate(st.handle, inArr ?? 0, inOff, inLen, outArr, outOff, outLen);
  answer.code = code;
  if (code !== KERNEL_OK) {
    countKernel('inflate', false);
    answer.consumed = 0;
    answer.written = 0;
    answer.zlib = 0;
    answer.message = null;
    return answer;
  }
  countKernel('inflate', true);
  answer.consumed = U32[(HEAP_RESULT + RESULT_IN) >>> 2]!;
  answer.written = U32[(HEAP_RESULT + RESULT_OUT) >>> 2]!;
  answer.adler = U32[(HEAP_RESULT + RESULT_SUM) >>> 2]!;
  answer.zlib = I32[(HEAP_RESULT + RESULT_ZLIB) >>> 2]!;
  const k = U32[(HEAP_RESULT + RESULT_MESSAGE) >>> 2]!;
  answer.message = k === 0 || k >= INFLATE_MESSAGE_OTHER ? null : INFLATE_MESSAGES[k]!;
  return answer;
}

/** Starts `s` again from its first byte (zlib's inflateReset); throws if C refuses, which only a forged state makes it. */
export function streamReset(s: NativeStream): void {
  const st = own(s);
  const code = st.module.inflateReset(st.handle);
  if (code !== KERNEL_OK) throw new Error(`inflate stream ${st.handle}: C refused the reset (${code})`);
}

/** Closes `s`: zlib's end, its handle given back, its state no longer kept. Closing it again does nothing. */
export function closeStream(s: NativeStream): void {
  if (!(s instanceof Stream) || !s.open) return;
  s.open = false;
  if (generation !== heapGeneration() || streams[s.handle] !== s) return;
  s.module.inflateClose(s.handle);
  streams[s.handle] = undefined;
  freeHandles.push(s.handle);
  openCount--;
}

/** Closes every open stream that belongs to `owner` (a JVM's disposal token). */
export function closeStreamsOf(owner: object): void {
  if (generation !== heapGeneration()) return;
  for (const s of streams) if (s !== undefined && s.owner === owner) closeStream(s);
}

/** How many streams are open in the heap's block now. */
export function openStreamCount(): number {
  return generation === heapGeneration() ? openCount : 0;
}
