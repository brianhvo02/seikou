/*
 * Original code for Seikou: TypeScript's side of the C module's inflate streams (packages/bdj/native/streams.c), one
 * for each java.util.zip.Inflater that has one: the handles, the window each stream's zlib keeps, what keeps that
 * window alive, and the calls.
 *
 * A stream is named by a handle, given out here and taken back when the stream closes. On a WebAssembly module the
 * handle is a slot of the heap header's STREAM_ARENA (1 to HEAP_STREAM_SLOTS, which store.ts sets to STREAM_SLOTS),
 * where C keeps zlib's state out of every Java reference's reach; when every slot is taken no stream opens, and the
 * Inflater runs on the TypeScript inflater instead. Its 32 KiB window is a byte[] of INFLATE_WINDOW_BYTES allocated
 * here (from the heap, never by running a collection) and kept alive by this file's list, read by one root source for
 * each block of the heap. On a native host's module (NativeModule.hostStreams) the handles run to STREAMS_MAX - 1, and
 * the state and window are the host's memory: nothing here is in the heap.
 *
 * Every stream belongs to an owner, a JVM's disposal token (Jvm.owner): disposing the JVM closes its streams, and
 * discarding the heap's block closes every stream still open (onHeapDiscard), so that no handle outlives its heap in
 * a native host's table. A handle C refused to open goes to the bottom of the free list. The class
 * library never ends the Inflater a PNG decode makes, so natives/zip.ts also closes the stream of every Inflater a
 * collection finds dead; and since the heap does not see the slots or the host's memory a stream holds, the streams ask
 * for a collection themselves (askForCollection) when they run short: on a WebAssembly module when an open leaves fewer
 * than SLOTS_SPARE slots free, or finds none, and at least `step` streams have been asked for since the last collection
 * (`step` doubling after each asked-for collection that found no stream's Inflater dead, so that streams all alive at
 * once cannot set off a collection per Inflater; streams ended between opens do not count as found); natively when
 * STREAMS_COLLECT_AT more streams than were open just after the last collection are open. Asking ends the running
 * thread's slice at its next call or return, so the collection runs before the slots left are gone.
 *
 * An Inflater's stream is found by the Inflater's handle (the long its natives are handed, which Inflater.init gives out
 * before there is a stream) in the header's inflaters' table (INFLATERS, layout.json's "inflater entry"), where
 * openInflaterStream enters it with the JVM it belongs to and the Inflater itself, and from which closing the stream, by
 * any road, takes it out. The table is this file's to write and the C loop's to read, so that the loop finds an
 * Inflater's stream from its handle as the natives do; the Inflater's Adler-32 is the C stream's own (streamAdler). Its
 * linear probing is kept free of holes by moving entries back when one is taken out, so a probe ends at the first empty
 * entry. An Inflater whose stream opens with the table three quarters full has its stream closed again at once, and runs
 * on the TypeScript inflater.
 *
 * One more stream per JVM belongs to no Inflater: jarInflater's, through which the class loader reads the class
 * library's jars. It is opened by the first read after byte[]'s class is made, with two byte[] of JAR_CHUNK_BYTES that
 * the entries are copied through (they are JavaScript arrays outside the module's memory), and it stays open, with its
 * window and the two arrays (in Jvm.pinned), for the JVM's life: on a WebAssembly module it holds one of the arena's
 * slots. No collection finds it dead (it is on no Inflater's entry), and its open is no open asked for: it counts only
 * as a stream open, and natively in the count just after the last collection as well, so its open never makes the
 * streams ask for a collection. Its arrays (and on a WebAssembly module its window) are heap allocations like any
 * other, made at that first read, and count towards the heap's own collections as any allocation does.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { Jvm } from '../jvm';
import type { JArray } from '../values';
import type { EntryInflater } from '../zip';
import { HEADER_BYTES } from '../block';
import { I32, U32, U8, addHeapRoots, allocate, askForCollection, collectionCount, heapGeneration, onHeapDiscard } from '../store';
import {
  HEAP_RESULT, HEAP_STREAM_SLOTS, INFLATE_MESSAGE_OTHER, INFLATE_WINDOW_BYTES, INFLATERS, INFLATER_AT, INFLATER_ENTRIES, INFLATER_ENTRY_BYTES, INFLATER_HASH,
  INFLATER_HASH_SHIFT, INFLATER_KEY_HIGH, INFLATER_KEY_LOW, INFLATER_OWNER, INFLATER_STREAM, JAR_CHUNK_BYTES, KERNEL_OK, RESULT_IN, RESULT_MESSAGE, RESULT_OUT,
  RESULT_SUM, RESULT_ZLIB, STREAMS_COLLECT_AT, STREAMS_MAX,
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
  /** The stream's handle in C: an arena slot, 1 to STREAM_SLOTS, on a WebAssembly module; 1 to STREAMS_MAX - 1 natively. */
  readonly handle: number;
  /** On a WebAssembly module, the stream's window (a byte[] of INFLATE_WINDOW_BYTES); 0 on a native host's. */
  readonly window: number;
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
   * For Z_DATA_ERROR, zlib's message (INFLATE_MESSAGES), or null when it named one not on the list (zlib 1.3.1 has
   * none other); null otherwise.
   */
  message: string | null;
}

/** The Inflater a stream serves, as its entry in the inflaters' table holds it. */
interface InflaterKey {
  /** The Inflater's handle's low and high words. */
  readonly low: number;
  readonly high: number;
  /** The class id of its JVM's java/util/zip/Inflater (INFLATER_OWNER). */
  readonly owner: number;
  /** The Inflater's reference (INFLATER_AT). */
  readonly at: number;
}

/** A stream as this file keeps it. */
class Stream implements NativeStream {
  constructor(
    readonly handle: number,
    readonly owner: object,
    readonly nowrap: boolean,
    readonly module: NativeModule,
    readonly window: number,
  ) {}
  open = true;
  /** The Inflater the stream serves, entered in the inflaters' table; null for a stream that serves none. */
  inflater: InflaterKey | null = null;
}

/**
 * On a WebAssembly module, an open that leaves fewer slots free than this asks for a collection (when `step` streams
 * have been asked for since the last one). The two local BD-J discs never have more than a few Inflaters alive at
 * once, so a quarter of the arena still free is room for the opens a slice makes before its collection runs.
 */
export const SLOTS_SPARE = 16;
/** The least streams asked for since the last collection before the next is asked for, and its bound when doubled. */
const STEP_LEAST = 16;
const STEP_MOST = 1024;

/** The streams of the heap's block now (`generation`), by handle. */
let streams: (Stream | undefined)[] = [];
let freeHandles: number[] = [];
let nextHandle = 1;
let openCount = 0;
/** The block these belong to: a heap made again starts with none (closeAll closed them as the block was discarded). */
let generation = 0;
/** The heap's collectionCount when the streams last looked. */
let collectionsSeen = 0;
/** The streams open just after the last collection, and the opens asked for since (those that found no slot too). */
let openAfter = 0;
let askedSince = 0;
/** The streams closed because a collection found their Inflater dead (closeDeadStream), and that count last seen. */
let foundDead = 0;
let foundDeadSeen = 0;
/** Whether the streams asked for a collection that has not run yet; how many asked-for opens make the next ask. */
let asking = false;
let step = STEP_LEAST;
/** The entries in use in the inflaters' table. */
let inflaterEntries = 0;

/** Starts afresh when the heap's block is another than the one the streams were made in. */
function sameBlock(): void {
  const g = heapGeneration();
  if (g === generation) return;
  generation = g;
  streams = [];
  freeHandles = [];
  nextHandle = 1;
  openCount = 0;
  collectionsSeen = collectionCount();
  openAfter = 0;
  askedSince = 0;
  foundDead = 0;
  foundDeadSeen = 0;
  asking = false;
  step = STEP_LEAST;
  inflaterEntries = 0;
  const mine = g;
  addHeapRoots({
    roots: (exact) => {
      if (generation !== mine) return;
      for (const s of streams) if (s !== undefined && s.window !== 0) exact(s.window);
    },
  });
  onHeapDiscard(() => {
    if (generation === mine) closeAll();
  });
}

/**
 * Closes every stream still open, when the heap's block is discarded: a JVM never disposed leaves its streams open, and
 * a native host keeps them in a table of its own that outlives the block, where the next heap's opens would find their
 * handles taken. A WebAssembly stream's state is in the block's own arena, which a new heap starts empty: those are only
 * marked closed.
 */
function closeAll(): void {
  for (const s of streams) {
    if (s === undefined || !s.open) continue;
    s.open = false;
    if (s.module.hostStreams) s.module.inflateClose(s.handle);
  }
  streams = [];
  freeHandles = [];
  nextHandle = 1;
  openCount = 0;
  inflaterEntries = 0;
}

/** Takes in the collections run since the streams last looked: the count they start from again, and the next step. */
function sinceCollection(): void {
  const c = collectionCount();
  if (c === collectionsSeen) return;
  collectionsSeen = c;
  if (foundDead > foundDeadSeen) step = STEP_LEAST;
  else if (asking) step = Math.min(step * 2, STEP_MOST);
  foundDeadSeen = foundDead;
  asking = false;
  openAfter = openCount;
  askedSince = 0;
}

/** After an open of `jvm`'s (`opened` whether it opened), asks for a collection when the streams run short. */
function mayAsk(jvm: Jvm, hostStreams: boolean, last: number, opened: boolean): void {
  askedSince++;
  if (asking) return;
  const short = hostStreams ? openCount - openAfter > STREAMS_COLLECT_AT : (!opened || last - openCount < SLOTS_SPARE) && askedSince >= step;
  if (!short) return;
  asking = true;
  askForCollection();
  jvm.threads.preempt();
}

/**
 * Opens a stream in `jvm`'s C module, raw when `nowrap`, owned by the JVM: on a WebAssembly module in a free slot of
 * the arena, with a window allocated from the heap (never by running a collection), and zlib's inflate set up. Null,
 * with nothing kept, when the JVM has no module, every handle (every slot) is in use, the heap has no room, or C
 * refuses. Counted as kernel 'inflateOpen' (refused when no stream opens); may ask for a collection (the file's head).
 */
export function openStream(jvm: Jvm, nowrap: boolean): NativeStream | null {
  const m = jvm.module;
  if (m === undefined) return null;
  if (m.memory.buffer !== U32.buffer) throw new Error('a stream was asked of a C module whose memory is not the heap\'s');
  sameBlock();
  sinceCollection();
  const last = m.hostStreams ? STREAMS_MAX - 1 : U32[HEAP_STREAM_SLOTS >>> 2]!;
  const s = open(jvm, m, last, nowrap);
  countKernel('inflateOpen', s !== null);
  mayAsk(jvm, m.hostStreams, last, s !== null);
  return s;
}

/**
 * A free handle no greater than `last`, taken from the free list, else the next never given out; 0 when there is none.
 * A heap is on one kind of module, but a test may open a host's streams and a WebAssembly module's in one heap, and a
 * host's handle past the arena's slots must never be offered to the arena (C would refuse it).
 */
function takeHandle(last: number): number {
  let k = freeHandles.length - 1;
  while (k >= 0 && freeHandles[k]! > last) k--;
  if (k < 0) return nextHandle <= last ? nextHandle++ : 0;
  const handle = freeHandles[k]!;
  freeHandles[k] = freeHandles[freeHandles.length - 1]!;
  freeHandles.pop();
  return handle;
}

function open(jvm: Jvm, m: NativeModule, last: number, nowrap: boolean): Stream | null {
  const handle = takeHandle(last);
  if (handle === 0) return null;
  let window = 0;
  if (!m.hostStreams) {
    window = allocate(jvm.loader.arrayOf(jvm.loader.primitive('B')).classId, INFLATE_WINDOW_BYTES, false);
    if (window === 0) {
      freeHandles.push(handle);
      return null;
    }
  }
  if (m.inflateOpen(handle, window, nowrap ? 1 : 0) !== KERNEL_OK) {
    // at the bottom of the free list, so that the next open tries every other freed handle before this one again (a
    // handle never used is taken only once the free list is empty)
    freeHandles.unshift(handle);
    return null;
  }
  const s = new Stream(handle, jvm.owner, nowrap, m, window);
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

/** Starts `s` again from its first byte (zlib's inflateReset); throws if C refuses, which only a forged window makes it. */
export function streamReset(s: NativeStream): void {
  const st = own(s);
  const code = st.module.inflateReset(st.handle);
  if (code !== KERNEL_OK) throw new Error(`inflate stream ${st.handle}: C refused the reset (${code})`);
}

/** Closes `s`: zlib's end, its handle given back, its window no longer kept. Closing it again does nothing. */
export function closeStream(s: NativeStream): void {
  if (!(s instanceof Stream) || !s.open) return;
  s.open = false;
  if (generation !== heapGeneration() || streams[s.handle] !== s) return;
  if (s.inflater !== null) takeEntry(s.inflater);
  s.module.inflateClose(s.handle);
  streams[s.handle] = undefined;
  freeHandles.push(s.handle);
  openCount--;
}

/**
 * Closes `s` because a collection found the Inflater it served dead (natives/zip.ts's sweep hook): as closeStream, and
 * counted, since only such closes tell the streams that an asked-for collection gave slots back.
 */
export function closeDeadStream(s: NativeStream): void {
  if (s instanceof Stream && s.open && generation === heapGeneration() && streams[s.handle] === s) foundDead++;
  closeStream(s);
}

/** The word of field `field` of entry `i` of the inflaters' table, in U32. */
const entryWord = (i: number, field: number): number => (INFLATERS + i * INFLATER_ENTRY_BYTES + field) >>> 2;

/** The entry a probe for the handle `low`, `high` starts at (layout.json's INFLATER_HASH). */
const homeOf = (low: number, high: number): number => Math.imul(low ^ Math.imul(high, INFLATER_HASH), INFLATER_HASH) >>> INFLATER_HASH_SHIFT;

/** The entry of the inflaters' table holding the handle `low`, `high` of the JVM `owner`; -1 when none does. */
function findEntry(low: number, high: number, owner: number): number {
  for (let k = 0, i = homeOf(low, high); k < INFLATER_ENTRIES; k++, i = (i + 1) & (INFLATER_ENTRIES - 1)) {
    if (U32[entryWord(i, INFLATER_STREAM)] === 0) return -1;
    if (U32[entryWord(i, INFLATER_KEY_LOW)] === low && U32[entryWord(i, INFLATER_KEY_HIGH)] === high && U32[entryWord(i, INFLATER_OWNER)] === owner) return i;
  }
  return -1;
}

/** Enters `key` with the stream `handle` in the inflaters' table: false, with nothing written, when it is three quarters full. */
function putEntry(key: InflaterKey, handle: number): boolean {
  if (inflaterEntries >= (INFLATER_ENTRIES >>> 2) * 3) return false;
  let i = homeOf(key.low, key.high);
  while (U32[entryWord(i, INFLATER_STREAM)] !== 0) i = (i + 1) & (INFLATER_ENTRIES - 1);
  U32[entryWord(i, INFLATER_KEY_LOW)] = key.low;
  U32[entryWord(i, INFLATER_KEY_HIGH)] = key.high;
  U32[entryWord(i, INFLATER_OWNER)] = key.owner;
  U32[entryWord(i, INFLATER_AT)] = key.at;
  U32[entryWord(i, INFLATER_STREAM)] = handle;
  inflaterEntries++;
  return true;
}

/**
 * Takes `key`'s entry out of the inflaters' table, moving back each entry after it in its run that a probe would no
 * longer reach past the hole (so that every probe still ends at the first empty entry); nothing when it has none.
 */
function takeEntry(key: InflaterKey): void {
  let hole = findEntry(key.low, key.high, key.owner);
  if (hole < 0) return;
  const mask = INFLATER_ENTRIES - 1;
  for (let j = (hole + 1) & mask; U32[entryWord(j, INFLATER_STREAM)] !== 0; j = (j + 1) & mask) {
    const home = homeOf(U32[entryWord(j, INFLATER_KEY_LOW)]!, U32[entryWord(j, INFLATER_KEY_HIGH)]!);
    // the entry at j stays where it is when its home lies cyclically in (hole, j]
    if (((j - home) & mask) < ((j - hole) & mask)) continue;
    for (let w = 0; w < INFLATER_ENTRY_BYTES; w += 4) U32[entryWord(hole, w)] = U32[entryWord(j, w)]!;
    hole = j;
  }
  for (let w = 0; w < INFLATER_ENTRY_BYTES; w += 4) U32[entryWord(hole, w)] = 0;
  inflaterEntries--;
}

/** The words of an Inflater's handle. */
const keyWords = (handle: bigint): [number, number] => [Number(handle & 0xffffffffn), Number((handle >> 32n) & 0xffffffffn)];

/**
 * Opens a stream (openStream) for the Inflater at `at` whose handle is `handle`, in `jvm`, whose
 * java/util/zip/Inflater's class id is `owner`, and enters it in the inflaters' table: the stream, or null with nothing
 * kept when openStream opens none or the table is three quarters full (the stream closed again then).
 */
export function openInflaterStream(jvm: Jvm, handle: bigint, nowrap: boolean, owner: number, at: number): NativeStream | null {
  const s = openStream(jvm, nowrap) as Stream | null;
  if (s === null) return null;
  const [low, high] = keyWords(handle);
  const key: InflaterKey = { low, high, owner, at };
  if (!putEntry(key, s.handle)) {
    closeStream(s);
    return null;
  }
  s.inflater = key;
  return s;
}

/** The open stream the inflaters' table holds for the handle `handle` of the JVM whose Inflater class id is `owner`; null for none. */
export function inflaterStream(handle: bigint, owner: number): NativeStream | null {
  if (generation !== heapGeneration() || inflaterEntries === 0) return null;
  const [low, high] = keyWords(handle);
  const i = findEntry(low, high, owner);
  if (i < 0) return null;
  const s = streams[U32[entryWord(i, INFLATER_STREAM)]!];
  return s !== undefined && s.open && s.inflater !== null && s.inflater.low === low && s.inflater.high === high && s.inflater.owner === owner ? s : null;
}

/**
 * The Adler-32 Java's Inflater.getAdler answers for `s` (the C stream's own, packages/bdj/native/streams.c), unsigned;
 * throws for a stream not open or one C refuses.
 */
export function streamAdler(s: NativeStream): number {
  const st = own(s);
  const code = st.module.inflateAdler(st.handle);
  if (code !== KERNEL_OK) throw new Error(`inflate stream ${st.handle}: C refused its Adler-32 (${code})`);
  return U32[(HEAP_RESULT + RESULT_SUM) >>> 2]!;
}

/**
 * After a collection's sweep: closes each open stream of `owner` (a JVM's disposal token) that serves an Inflater the
 * sweep freed (`live` false for its reference), as closeDeadStream. Allocates nothing in the heap.
 */
export function closeDeadInflaterStreams(owner: object, live: (at: number) => boolean): void {
  if (generation !== heapGeneration()) return;
  for (const s of streams) if (s !== undefined && s.owner === owner && s.inflater !== null && !live(s.inflater.at)) closeDeadStream(s);
}

/** How many streams of `owner` (a JVM's disposal token) serve an Inflater. */
export function inflaterStreamCount(owner: object): number {
  if (generation !== heapGeneration()) return 0;
  let n = 0;
  for (const s of streams) if (s !== undefined && s.owner === owner && s.inflater !== null) n++;
  return n;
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

/** The stream each JVM's jarInflater opened, by JVM. */
const jarStreams = new WeakMap<Jvm, Stream>();

/**
 * The stream jarInflater opened for `jvm`, while it is open; null before it is opened, after it closes, or when there
 * is none (for tests that leave its arena slot, which every class read changes, out of what they compare).
 */
export function jarStream(jvm: Jvm): NativeStream | null {
  const s = jarStreams.get(jvm);
  return s !== undefined && s.open && generation === heapGeneration() && streams[s.handle] === s ? s : null;
}

/** The inflater jarInflater made for each JVM, so that asking again answers the same one and opens no other stream. */
const jarInflaters = new WeakMap<Jvm, EntryInflater>();

/**
 * The class loader's inflater for `jvm`'s boot jars (ClassPath, ZipArchive.read), one for the JVM's life (asked for
 * again, the same one): zlib in the JVM's C module, through
 * one raw stream and two byte[] of JAR_CHUNK_BYTES. They are made by the first read after byte[]'s class is made
 * (before that every read answers null), and kept for the JVM's life (the file's head); the stream closes with the
 * JVM's others. A read resets the stream and copies the entry through the input array a piece at a time, inflating
 * into the output array, whose every piece's CRC-32 C takes before it is copied out. It answers null, leaving the
 * read to TypeScript, unless the stream ends cleanly with exactly `size` bytes; when the stream or its arrays cannot
 * be had, every read after answers null. Counted as kernel 'jar' (refused: a read C could not do, once set up or
 * failing to be). A read allocates nothing in the heap but at that first set-up (never by running a collection),
 * loads no class and runs no Java, so it can run wherever a class is loaded.
 */
export function jarInflater(jvm: Jvm): EntryInflater {
  const made = jarInflaters.get(jvm);
  if (made !== undefined) return made;
  const inflater = newJarInflater(jvm);
  jarInflaters.set(jvm, inflater);
  return inflater;
}

/** A new jarInflater for `jvm`. */
function newJarInflater(jvm: Jvm): EntryInflater {
  /** Not yet set up, set up, or never to be. */
  let state: 'waiting' | 'ready' | 'off' = 'waiting';
  let stream: Stream | null = null;
  let input = 0;
  let output = 0;
  const setUp = (): boolean => {
    const byteArray = jvm.loader.madeByteArray();
    const m = jvm.module;
    if (byteArray === null || m === undefined) return false;
    state = 'off';
    if (m.memory.buffer !== U32.buffer) return false;
    sameBlock();
    sinceCollection();
    // nothing between these allocations and the pins can run a collection: allocate never does
    const inArr = allocate(byteArray.classId, JAR_CHUNK_BYTES, false);
    const outArr = inArr === 0 ? 0 : allocate(byteArray.classId, JAR_CHUNK_BYTES, false);
    if (outArr === 0) return false;
    const s = open(jvm, m, m.hostStreams ? STREAMS_MAX - 1 : U32[HEAP_STREAM_SLOTS >>> 2]!, true);
    if (s === null) return false;
    // a stream for the JVM's life: part of the count the streams measure their opens from
    openAfter++;
    jvm.pinned.add(inArr as JArray);
    jvm.pinned.add(outArr as JArray);
    stream = s;
    jarStreams.set(jvm, s);
    input = inArr;
    output = outArr;
    state = 'ready';
    return true;
  };
  const refuse = (): null => {
    countKernel('jar', false);
    return null;
  };
  return {
    inflate(raw: Uint8Array, size: number): { readonly data: Uint8Array; readonly crc: number } | null {
      if (state === 'waiting' && !setUp() && state === 'waiting') return null;
      if (state === 'off') return refuse();
      const s = stream!;
      if (!s.open || generation !== heapGeneration() || streams[s.handle] !== s) {
        state = 'off';
        return refuse();
      }
      const m = s.module;
      if (m.inflateReset(s.handle) !== KERNEL_OK) return refuse();
      const out = new Uint8Array(size);
      let outPos = 0;
      let crc = 0;
      let inPos = 0;
      let inOff = 0;
      let inLen = 0;
      for (;;) {
        if (inLen === 0 && inPos < raw.length) {
          const n = Math.min(JAR_CHUNK_BYTES, raw.length - inPos);
          U8.set(raw.subarray(inPos, inPos + n), input + HEADER_BYTES);
          inPos += n;
          inOff = 0;
          inLen = n;
        }
        if (m.inflate(s.handle, input, inOff, inLen, output, 0, JAR_CHUNK_BYTES) !== KERNEL_OK) return refuse();
        const consumed = U32[(HEAP_RESULT + RESULT_IN) >>> 2]!;
        const written = U32[(HEAP_RESULT + RESULT_OUT) >>> 2]!;
        const z = I32[(HEAP_RESULT + RESULT_ZLIB) >>> 2]!;
        if (consumed > inLen || written > JAR_CHUNK_BYTES) return refuse();
        if (written > 0) {
          if (written > size - outPos) return refuse();
          if (m.crc32(crc, output, 0, written) !== KERNEL_OK) return refuse();
          crc = U32[(HEAP_RESULT + RESULT_SUM) >>> 2]!;
          const from = output + HEADER_BYTES;
          out.set(U8.subarray(from, from + written), outPos);
          outPos += written;
        }
        inOff += consumed;
        inLen -= consumed;
        // Z_STREAM_END; anything but Z_OK (a corrupt stream, or no progress: Z_BUF_ERROR) is the TypeScript's to report
        if (z === 1) break;
        if (z !== 0 || (consumed === 0 && written === 0)) return refuse();
      }
      if (outPos !== size) return refuse();
      countKernel('jar', true);
      return { data: out, crc };
    },
  };
}
