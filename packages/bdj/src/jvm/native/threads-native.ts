/*
 * Original code for Seikou: a Java thread's local variables, operand stacks and frames as records in the block, for
 * code over the block's memory to run the thread: the thread's record, its values area and its frame records
 * (layout.json's "thread record", "frame record" and "values" sections; packages/bdj/native/threads.h reads them the
 * same way), with the TypeScript functions that make, grow, read and write them.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * The record. Each thread's record is the payload of a table object of its own (tables.ts tableObject: an int[]-like
 * object the collector does not trace). Objects never move, so the record's address names the thread to the C code
 * for the thread's life (nativeThreadAt). The record points to the two areas, also table objects: the values area
 * (8-byte slots) and the frame records' area.
 *
 * Growth. An area cannot grow in place: growNativeThread allocates larger ones, copies, and writes their addresses
 * into the record; the old ones become garbage. It runs only between runs of the C code for the thread, which exits
 * with EXIT_NEEDS_STACK when a call would not fit.
 *
 * All or nothing. Creating a thread or growing one allocates every object it needs first, never by running a
 * collection and never from the heap's reserve, and enters them only when all are there; with no room it changes
 * nothing and says so (the caller turns that into OutOfMemoryError, or collects and tries again).
 *
 * Roots. One root source for the heap keeps every live native thread's record and areas (exactly), the objects whose
 * monitors its frames hold (FRAME_LOCK) and the exception an unwind holds (THREAD_EXCEPTION), both conservatively,
 * since code that forges references may name no object, and its values conservatively: the low word of
 * every slot from 0 up to the top frame's FRAME_END, as the TypeScript scheduler scans a TypeScript thread's values up to its top frame's `end` (threads.ts Scheduler.roots). A reference
 * is only ever in a slot's low word, and a long's or a double's high word lies in the upper 4 bytes of the same slot,
 * so reading low words only never misses a reference; a long's, a double's or an int's low word that happens to equal
 * a live object's offset keeps that object alive, which a conservative scan may do, while a number naming no live
 * object (a freed one's offset included) keeps nothing.
 *
 * Release. A thread that terminates (JThread's state setter calls finish) or whose virtual machine is disposed
 * (closeNativeThreads) has its record marked dead and stops being a root: the next collection frees its areas and
 * record.
 *
 * What stays in TypeScript, by depth: a frame's continuation (a call a native made); the frame record's flags say
 * which frames have one. The monitor a synchronized method's frame holds is in its record (FRAME_LOCK), for the C loop
 * and TypeScript alike, and the record carries the thread's monitor token (THREAD_TOKEN, JThread.token).
 */

import { F32, F64, I32, I64, U32, addHeapRoots, heapGeneration } from '../store';
import type { JThread } from '../threads';
import type { JMethod } from '../loader';
import type { JObject, JValue, Ref } from '../values';
import type { NativeResult } from '../interpreter';
import type { NativeFrames } from './frames';
import { deepThreadError } from '../collector';
import { methodRecordAt, tableObject, type JvmTables } from './tables';
import {
  FRAME_BASE,
  FRAME_END,
  FRAME_FLAGS,
  FRAME_RESULT_SLOTS,
  FRAME_HAS_CONTINUATION,
  FRAME_HOLDS_LOCK,
  FRAME_LOCK,
  FRAME_MARKER,
  FRAME_METHOD,
  FRAME_NEXT_PC,
  FRAME_PC,
  FRAME_RECORD_BYTES,
  FRAME_SP,
  FRAME_WIDE_RESULT,
  HEAP_MARKS,
  HEAP_MARKS_BYTES,
  HEAP_TOP,
  METHOD_ARG_SLOTS,
  METHOD_FLAGS,
  METHOD_FRAME_SLOTS,
  METHOD_IS_LIVE,
  METHOD_IS_NATIVE,
  METHOD_MAX_LOCALS,
  METHOD_SHAPE,
  SLOT_BYTES,
  SLOT_HIGH,
  TABLE_PAYLOAD,
  THREAD_BASE,
  THREAD_BUDGET,
  THREAD_DEPTH,
  THREAD_EXIT_A,
  THREAD_EXIT_B,
  THREAD_EXCEPTION,
  THREAD_EXIT_KIND,
  THREAD_FLAGS,
  THREAD_TOKEN,
  THREAD_FRAMES,
  THREAD_FRAMES_CAPACITY,
  THREAD_INITIAL_FRAMES,
  THREAD_INITIAL_SLOTS,
  THREAD_IS_DEAD,
  THREAD_IS_LIVE,
  THREAD_MAX_FRAMES,
  THREAD_MAX_SLOTS,
  THREAD_PC,
  THREAD_RECORD_BYTES,
  THREAD_SP,
  THREAD_VALUES,
  THREAD_VALUES_LIMIT,
} from './layout';

/** A continuation a frame keeps: it receives the frame's return value or exception instead of its caller. */
export type FrameContinuation = (ret: JValue | undefined, thrown: JObject | null) => NativeResult;

/** The 32-bit words of a frame record. */
const FRAME_WORDS = FRAME_RECORD_BYTES >>> 2;
/** The 32-bit words of a slot. */
const SLOT_WORDS = SLOT_BYTES >>> 2;

/**
 * A thread's frames in the block: the TypeScript side of its record. `at` is the record's address; the frames'
 * continuations are kept here by depth (the monitors they hold are in their records, FRAME_LOCK).
 */
export class NativeThread implements NativeFrames {
  /** Continuations by depth (FRAME_HAS_CONTINUATION). */
  readonly continuations: (FrameContinuation | undefined)[] = [];
  /** The record and its areas are kept; false once the thread finished or its virtual machine was disposed. */
  live = true;
  /**
   * The top instruction is an allocation that found no room, the slice ended for a collection: the driver carries it
   * out before the loop runs the thread again.
   */
  retrying = false;
  /** The return descriptor of the native call pending at each frame (by index), for the value its chain ends with. */
  readonly returns: string[] = [];

  constructor(
    /** The thread record's address in the block. */
    readonly at: number,
    /** The records of the thread's virtual machine, which name the frames' methods. */
    readonly tables: JvmTables,
    /** The heap's block the record is in (heapGeneration). */
    readonly generation: number,
  ) {}

  /** The frames on the thread. */
  depth(): number {
    return U32[(this.at + THREAD_DEPTH) >>> 2]!;
  }

  /** The method of frame `i` (0 is the outermost). Throws when its record is not this virtual machine's live one. */
  method(i: number): JMethod {
    const id = U32[(frameAt(this.at, i) + FRAME_METHOD) >>> 2]!;
    const m = this.tables.methodById(id);
    if (m === undefined) throw new Error(`frame ${i} of a native thread names method id ${id}, which has no live record`);
    return m;
  }

  /** The pc of frame `i`. */
  pc(i: number): number {
    return U32[(frameAt(this.at, i) + FRAME_PC) >>> 2]!;
  }

  /** The monitors the frames hold, by depth (FRAME_LOCK where FRAME_HOLDS_LOCK is set); null where none. */
  get locks(): (JObject | null)[] {
    const out: (JObject | null)[] = [];
    for (let i = 0, n = this.live ? this.depth() : 0; i < n; i++) out.push(frameLock(frameAt(this.at, i)));
    return out;
  }

  /** The thread has terminated: its record is marked dead and nothing of it is kept any more. */
  finish(): void {
    release(this);
  }
}

/** The address of frame record `i` of the thread whose record is at `rec`, as threads.h's bdj_frame_at. */
function frameAt(rec: number, i: number): number {
  const depth = U32[(rec + THREAD_DEPTH) >>> 2]!;
  if (!(i >= 0 && i < depth)) throw new RangeError(`frame ${i} of a native thread with ${depth} frames`);
  return U32[(rec + THREAD_FRAMES) >>> 2]! + i * FRAME_RECORD_BYTES;
}

/** The object whose monitor the frame record at `f` holds (FRAME_HOLDS_LOCK); null when it holds none. */
function frameLock(f: number): JObject | null {
  return (U32[(f + FRAME_FLAGS) >>> 2]! & FRAME_HOLDS_LOCK) !== 0 ? (U32[(f + FRAME_LOCK) >>> 2]! as JObject) : null;
}

/** The object whose monitor frame `i` of `t` holds (its synchronized method's); null when it holds none. */
export function nativeFrameLock(t: JThread, i: number): JObject | null {
  return frameLock(frameAt(live(t).at, i));
}

/** The heap's native threads, for the block they are in. */
interface Registry {
  readonly generation: number;
  readonly threads: Set<NativeThread>;
}

let registry: Registry | null = null;

/** The registry for the heap's block now, made (with its root source) the first time the block has a native thread. */
function ensureRegistry(): Registry {
  const generation = heapGeneration();
  if (registry !== null && registry.generation === generation) return registry;
  const r: Registry = { generation, threads: new Set() };
  registry = r;
  addHeapRoots({ roots: (exact, maybe, thread) => scan(r, exact, maybe, thread) });
  return r;
}

/**
 * The roots of every live native thread (see the file's head): its record and areas exactly, its monitors, exception
 * and slots conservatively (scanThread), or, given `thread` (the C collector's), its record handed to `thread` for the
 * C code to scan them as scanThread does (packages/bdj/native/collect.c collect_thread). A depth past
 * THREAD_MAX_FRAMES, which only a forged record has, is an error, in both.
 */
function scan(r: Registry, exact: (at: number) => void, maybe: (n: number) => void, thread?: (record: number) => void): void {
  const u32 = U32;
  for (const n of r.threads) {
    const rec = n.at;
    exact(rec - TABLE_PAYLOAD);
    exact(u32[(rec + THREAD_VALUES) >>> 2]! - TABLE_PAYLOAD);
    exact(u32[(rec + THREAD_FRAMES) >>> 2]! - TABLE_PAYLOAD);
    if (thread !== undefined) thread(rec);
    else scanThread(u32, rec, maybe);
  }
}

/**
 * A native thread's conservative roots, from its record at `rec` in the block whose 32-bit view is `u32`: the
 * exception an unwind holds, the objects whose monitors its frames hold, and the low word of every slot up to the top
 * frame's FRAME_END. The record's own words are trusted (the registry's); every other word is read only where a
 * thread's areas can be, among the objects (from the first object to HEAP_TOP), and is 0 anywhere else, so that a
 * forged address reads neither the collector's reserve nor the C module's own area, and both collectors read the same
 * words (collect.c collect_word). Offsets wrap at 32 bits, and an unaligned one reads the 4-aligned word it falls in.
 * Throws deepThreadError for a depth past THREAD_MAX_FRAMES.
 */
export function scanThread(u32: Uint32Array, rec: number, maybe: (n: number) => void): void {
  const first = u32[HEAP_MARKS >>> 2]! + u32[HEAP_MARKS_BYTES >>> 2]!;
  const top = u32[HEAP_TOP >>> 2]!;
  /** A thread area's word at `at`, or 0 outside the objects. */
  const word = (at: number): number => {
    const a = (at >>> 0) & ~3;
    return a >= first && a < top ? u32[a >>> 2]! : 0;
  };
  // the exception an unwind holds; conservatively, since code that forges references can throw one that names no object
  const exc = u32[(rec + THREAD_EXCEPTION) >>> 2]!;
  if (exc !== 0) maybe(exc);
  const depth = u32[(rec + THREAD_DEPTH) >>> 2]!;
  if (depth === 0) return;
  if (depth > THREAD_MAX_FRAMES) throw deepThreadError(rec, depth);
  const frames = u32[(rec + THREAD_FRAMES) >>> 2]!;
  // the monitors the frames hold, which their objects' entries name too while the thread is alive
  for (let i = 0, f = frames; i < depth; i++, f = (f + FRAME_RECORD_BYTES) >>> 0) {
    if ((word(f + FRAME_FLAGS) & FRAME_HOLDS_LOCK) !== 0) maybe(word(f + FRAME_LOCK));
  }
  const end = word(frames + (depth - 1) * FRAME_RECORD_BYTES + FRAME_END);
  // the low word of each slot only (a reference is never anywhere else), among the objects only
  const values = u32[(rec + THREAD_VALUES) >>> 2]! & ~3;
  const stop = Math.min(values + end * SLOT_BYTES, top);
  let w = values;
  if (w < first) w += Math.ceil((first - values) / SLOT_BYTES) * SLOT_BYTES;
  for (; w + 4 <= stop; w += SLOT_BYTES) {
    const v = u32[w >>> 2]!;
    if (v !== 0) maybe(v);
  }
}

/** Marks `n`'s record dead and lets go of it, its areas and monitors. */
function release(n: NativeThread): void {
  if (!n.live) return;
  n.live = false;
  n.continuations.length = 0;
  owners.get(n.tables)?.delete(n);
  const r = registry;
  if (r === null || r.generation !== n.generation || !r.threads.delete(n)) return;
  const u32 = U32;
  u32.fill(0, n.at >>> 2, (n.at + THREAD_RECORD_BYTES) >>> 2);
  u32[(n.at + THREAD_FLAGS) >>> 2] = THREAD_IS_DEAD;
}

/** The words a values area of `slots` slots takes. */
const valuesWords = (slots: number): number => slots * SLOT_WORDS;
/** The words a frame area of `frames` records takes. */
const framesWords = (frames: number): number => frames * FRAME_WORDS;

/**
 * Gives `t` its values and frames in the block: a record and two areas (THREAD_INITIAL_SLOTS slots and
 * THREAD_INITIAL_FRAMES frame records), empty, kept by the heap's root source until the thread terminates or `jvm` is
 * disposed. `t` must have no frames yet, and `jvm` must have been made with the C module. Returns the thread's
 * record, or null when the heap has no room for all three (then nothing was entered anywhere: what was allocated is
 * garbage, and `t` is as before). With `reserve`, the areas may come from the heap's reserve when the heap has no
 * room (a thread's stack is not Java's heap, which the TypeScript interpreter's threads never take from).
 */
export function createNativeThread(jvm: { readonly tables: JvmTables | undefined }, t: JThread, reserve = false): NativeThread | null {
  const tables = jvm.tables;
  if (tables === undefined) throw new Error('a native thread needs a Jvm made with the C module (JvmOptions.native)');
  if (t.native !== null || t.frames.length !== 0) throw new Error(`thread #${t.id} already has frames`);
  const r = ensureRegistry();
  const rec = tableObject(THREAD_RECORD_BYTES >>> 2, reserve);
  const values = rec === 0 ? 0 : tableObject(valuesWords(THREAD_INITIAL_SLOTS), reserve);
  const frames = values === 0 ? 0 : tableObject(framesWords(THREAD_INITIAL_FRAMES), reserve);
  if (frames === 0) return null;
  // nothing below allocates
  const u32 = U32;
  const w = rec >>> 2;
  u32[w + (THREAD_FLAGS >>> 2)] = THREAD_IS_LIVE;
  u32[w + (THREAD_VALUES >>> 2)] = values;
  u32[w + (THREAD_VALUES_LIMIT >>> 2)] = THREAD_INITIAL_SLOTS;
  u32[w + (THREAD_FRAMES >>> 2)] = frames;
  u32[w + (THREAD_FRAMES_CAPACITY >>> 2)] = THREAD_INITIAL_FRAMES;
  u32[w + (THREAD_TOKEN >>> 2)] = t.token;
  const n = new NativeThread(rec, tables, r.generation);
  r.threads.add(n);
  owned(tables).add(n);
  t.native = n;
  return n;
}

/** The native threads of each virtual machine, by its tables. */
const owners = new WeakMap<JvmTables, Set<NativeThread>>();

function owned(tables: JvmTables): Set<NativeThread> {
  let s = owners.get(tables);
  if (s === undefined) owners.set(tables, (s = new Set()));
  return s;
}

/** A disposed virtual machine's native threads: each record is marked dead and nothing of them is kept. */
export function closeNativeThreads(tables: JvmTables): void {
  const s = owners.get(tables);
  if (s === undefined) return;
  for (const n of s) release(n);
  owners.delete(tables);
}

/** The live native threads of the virtual machine `tables` belongs to (tests: what finishing leaves it holding). */
export function nativeThreadCountOf(tables: JvmTables): number {
  return owners.get(tables)?.size ?? 0;
}

/** The heap's live native threads (tests: what finishing and disposing leave). */
export function nativeThreadCount(): number {
  const r = registry;
  return r === null || r.generation !== heapGeneration() ? 0 : r.threads.size;
}

/** The live native record of `t`; throws when it has none. */
function live(t: JThread): NativeThread {
  const n = t.native;
  if (n === null || !n.live) throw new Error(`thread #${t.id} has no live frames in the block`);
  return n;
}

/** The address of `t`'s thread record, which the C code is given to run the thread. Throws unless `t` has a live one. */
export function nativeThreadAt(t: JThread): number {
  return live(t).at;
}

/** What growNativeThread did: grew (or had room already), found no room (nothing changed), or would pass a limit. */
export type GrowResult = 'grown' | 'no-room' | 'overflow';

/**
 * Makes `t`'s areas hold at least `slots` slots and `frames` frame records: each area that is too small is replaced
 * by one at least twice its size (at most THREAD_MAX_SLOTS or THREAD_MAX_FRAMES), its contents copied, and the
 * record updated; the old area is garbage. Call it only while no C code runs for the thread. 'overflow', changing
 * nothing, when either need passes its limit (the caller throws StackOverflowError); 'no-room', changing nothing, when
 * the heap has no room for every new area.
 */
export function growNativeThread(t: JThread, slots: number, frames: number): GrowResult {
  const rec = live(t).at;
  if (slots > THREAD_MAX_SLOTS || frames > THREAD_MAX_FRAMES) return 'overflow';
  const limit = U32[(rec + THREAD_VALUES_LIMIT) >>> 2]!;
  const capacity = U32[(rec + THREAD_FRAMES_CAPACITY) >>> 2]!;
  const newLimit = slots > limit ? Math.min(THREAD_MAX_SLOTS, Math.max(slots, 2 * limit)) : limit;
  const newCapacity = frames > capacity ? Math.min(THREAD_MAX_FRAMES, Math.max(frames, 2 * capacity)) : capacity;
  const values = newLimit > limit ? tableObject(valuesWords(newLimit), false) : 0;
  if (newLimit > limit && values === 0) return 'no-room';
  const records = newCapacity > capacity ? tableObject(framesWords(newCapacity), false) : 0;
  if (newCapacity > capacity && records === 0) return 'no-room';
  // nothing below allocates
  const u32 = U32;
  if (values !== 0) {
    const old = u32[(rec + THREAD_VALUES) >>> 2]!;
    u32.copyWithin(values >>> 2, old >>> 2, (old >>> 2) + valuesWords(limit));
    u32[(rec + THREAD_VALUES) >>> 2] = values;
    u32[(rec + THREAD_VALUES_LIMIT) >>> 2] = newLimit;
  }
  if (records !== 0) {
    const old = u32[(rec + THREAD_FRAMES) >>> 2]!;
    u32.copyWithin(records >>> 2, old >>> 2, (old >>> 2) + framesWords(capacity));
    u32[(rec + THREAD_FRAMES) >>> 2] = records;
    u32[(rec + THREAD_FRAMES_CAPACITY) >>> 2] = newCapacity;
  }
  return 'grown';
}

/** What pushNativeFrame did: pushed the frame, needs larger areas first (growNativeThread), or would pass a limit. */
export type PushResult = 'pushed' | 'grow' | 'overflow';

/**
 * Pushes a frame for `m` on `t` for a call made by bytecode, as the TypeScript interpreter enters one: the call's
 * arguments, at slots `argsBase` onwards of the caller's operand stack (placed with writeSlot and setNativeSp), become
 * the new frame's first locals where they lie; the caller's sp becomes `argsBase` (its arguments taken off); the
 * frame's sp is past its locals (at least its arguments, at least max_locals) and it ends past its operand stack. For
 * a native method, the caller's sp becomes `argsBase` too, and the frame is a marker with no slots at the top frame's
 * end, as the interpreter's marker for a native while it runs. A call a native's continuation makes (an Invoke), and a
 * native it calls, is pushed by pushNativeFrameOnTop instead. The frame starts at pc 0, with no continuation or
 * monitor. 'overflow', changing nothing, at THREAD_MAX_FRAMES frames or when the frame would end past
 * THREAD_MAX_SLOTS (the caller throws StackOverflowError); 'grow', changing nothing, when the frame does not fit the
 * areas now (growNativeThread with what the frame needs, then push again). `m` must have a live record (a method
 * made while Java runs has none, and its calls are TypeScript's).
 */
export function pushNativeFrame(t: JThread, m: JMethod, argsBase: number): PushResult {
  return push(t, m, argsBase);
}

/**
 * Pushes a frame for `m` on `t` for a call a native's continuation makes (an Invoke), as the TypeScript interpreter
 * does: at the top frame's end, past every slot in use, leaving the caller's sp alone. The frame's locals start at
 * its base, where the caller then writes the call's arguments (writeSlot); a native method gets a marker with no
 * slots there. Otherwise as pushNativeFrame, with the same answers.
 */
export function pushNativeFrameOnTop(t: JThread, m: JMethod): PushResult {
  return push(t, m, -1);
}

/** pushNativeFrame, or with `argsBase` -1 pushNativeFrameOnTop. */
function push(t: JThread, m: JMethod, argsBase: number): PushResult {
  const rec = live(t).at;
  const u32 = U32;
  const depth = u32[(rec + THREAD_DEPTH) >>> 2]!;
  if (depth >= THREAD_MAX_FRAMES) return 'overflow';
  const mr = m.id === 0 ? 0 : methodRecordAt(m.id);
  const mflags = mr === 0 ? 0 : u32[(mr + METHOD_FLAGS) >>> 2]!;
  if ((mflags & METHOD_IS_LIVE) === 0) throw new Error(`${m.nativeKey} has no live method record`);
  const frames = u32[(rec + THREAD_FRAMES) >>> 2]!;
  const caller = depth === 0 ? 0 : frames + (depth - 1) * FRAME_RECORD_BYTES;
  const marker = (mflags & METHOD_IS_NATIVE) !== 0;
  const top = caller === 0 ? 0 : u32[(caller + FRAME_END) >>> 2]!;
  let base: number;
  let sp: number;
  let end: number;
  if (marker) {
    base = sp = end = top;
  } else {
    base = argsBase < 0 ? top : argsBase;
    sp = base + Math.max(u32[(mr + METHOD_MAX_LOCALS) >>> 2]!, u32[(mr + METHOD_ARG_SLOTS) >>> 2]!);
    end = base + u32[(mr + METHOD_FRAME_SLOTS) >>> 2]!;
  }
  if (end > THREAD_MAX_SLOTS) return 'overflow';
  if (end > u32[(rec + THREAD_VALUES_LIMIT) >>> 2]! || depth >= u32[(rec + THREAD_FRAMES_CAPACITY) >>> 2]!) return 'grow';
  if (caller !== 0 && argsBase >= 0) u32[(caller + FRAME_SP) >>> 2] = argsBase;
  const f = frames + depth * FRAME_RECORD_BYTES;
  u32[(f + FRAME_METHOD) >>> 2] = m.id;
  u32[(f + FRAME_BASE) >>> 2] = base;
  u32[(f + FRAME_SP) >>> 2] = sp;
  u32[(f + FRAME_PC) >>> 2] = 0;
  u32[(f + FRAME_NEXT_PC) >>> 2] = 0;
  u32[(f + FRAME_END) >>> 2] = end;
  u32[(f + FRAME_FLAGS) >>> 2] = marker ? FRAME_MARKER : 0;
  // the method's own result slots: whoever pushes a frame for a call checks that the call site's are the same
  u32[(f + FRAME_RESULT_SLOTS) >>> 2] = u32[(mr + METHOD_SHAPE) >>> 2]! >>> 16;
  u32[(f + FRAME_LOCK) >>> 2] = 0;
  u32[(rec + THREAD_DEPTH) >>> 2] = depth + 1;
  cacheTop(rec, f);
  t.native!.continuations[depth] = undefined;
  return 'pushed';
}

/**
 * Pushes a native's marker frame on `n`'s thread for a call from bytecode, as pushNativeFrame does for a native `m`
 * whose arguments begin at slot `argsBase` (the caller's sp becomes `argsBase`; the marker has no slots, at the
 * caller's end), with `resultSlots` the method record's result slots (METHOD_SHAPE >>> 16). The caller has checked
 * that `m` is native with a live record and that the thread has a frame. False, changing nothing, when the marker
 * does not fit the frames area now or the thread is at THREAD_MAX_FRAMES (pushNativeFrame then answers).
 */
export function pushNativeMarker(n: NativeThread, m: JMethod, argsBase: number, resultSlots: number): boolean {
  const rec = n.at;
  const u32 = U32;
  const depth = u32[(rec + THREAD_DEPTH) >>> 2]!;
  if (depth >= THREAD_MAX_FRAMES || depth >= u32[(rec + THREAD_FRAMES_CAPACITY) >>> 2]!) return false;
  const frames = u32[(rec + THREAD_FRAMES) >>> 2]!;
  const caller = frames + (depth - 1) * FRAME_RECORD_BYTES;
  const top = u32[(caller + FRAME_END) >>> 2]!;
  u32[(caller + FRAME_SP) >>> 2] = argsBase;
  const f = caller + FRAME_RECORD_BYTES;
  u32[(f + FRAME_METHOD) >>> 2] = m.id;
  u32[(f + FRAME_BASE) >>> 2] = top;
  u32[(f + FRAME_SP) >>> 2] = top;
  u32[(f + FRAME_PC) >>> 2] = 0;
  u32[(f + FRAME_NEXT_PC) >>> 2] = 0;
  u32[(f + FRAME_END) >>> 2] = top;
  u32[(f + FRAME_FLAGS) >>> 2] = FRAME_MARKER;
  u32[(f + FRAME_RESULT_SLOTS) >>> 2] = resultSlots;
  u32[(f + FRAME_LOCK) >>> 2] = 0;
  u32[(rec + THREAD_DEPTH) >>> 2] = depth + 1;
  u32[(rec + THREAD_PC) >>> 2] = 0;
  u32[(rec + THREAD_SP) >>> 2] = top;
  u32[(rec + THREAD_BASE) >>> 2] = top;
  // an index at or past the length reads undefined already
  if (n.continuations.length > depth) n.continuations[depth] = undefined;
  return true;
}

/** Copies frame record `f`'s pc, sp and base into the thread record at `rec` (0 for no frame: zeros). */
function cacheTop(rec: number, f: number): void {
  const u32 = U32;
  u32[(rec + THREAD_PC) >>> 2] = f === 0 ? 0 : u32[(f + FRAME_PC) >>> 2]!;
  u32[(rec + THREAD_SP) >>> 2] = f === 0 ? 0 : u32[(f + FRAME_SP) >>> 2]!;
  u32[(rec + THREAD_BASE) >>> 2] = f === 0 ? 0 : u32[(f + FRAME_BASE) >>> 2]!;
}

/**
 * Pops `t`'s top frame, its continuation and monitor with it (what they call for, the caller does first); the
 * caller's frame is on top again with the sp it had (its arguments' base). Throws when `t` has no frame.
 */
export function popNativeFrame(t: JThread): void {
  const n = live(t);
  const rec = n.at;
  const u32 = U32;
  const depth = u32[(rec + THREAD_DEPTH) >>> 2]!;
  if (depth === 0) throw new Error(`thread #${t.id} has no frame to pop`);
  u32[(rec + THREAD_DEPTH) >>> 2] = depth - 1;
  n.continuations.length = depth - 1;
  cacheTop(rec, depth === 1 ? 0 : u32[(rec + THREAD_FRAMES) >>> 2]! + (depth - 2) * FRAME_RECORD_BYTES);
}

/** The address of `t`'s top frame record; throws when `t` has no live frames or no frame. */
export function nativeTopFrame(t: JThread): number {
  const rec = live(t).at;
  const depth = U32[(rec + THREAD_DEPTH) >>> 2]!;
  if (depth === 0) throw new Error(`thread #${t.id} has no frame`);
  return U32[(rec + THREAD_FRAMES) >>> 2]! + (depth - 1) * FRAME_RECORD_BYTES;
}

/** Sets the top frame's pc and the pc to continue at once its pending call completes (the thread record's copy too). */
export function setNativeFramePc(t: JThread, pc: number, nextPc: number): void {
  const f = nativeTopFrame(t);
  U32[(f + FRAME_PC) >>> 2] = pc;
  U32[(f + FRAME_NEXT_PC) >>> 2] = nextPc;
  U32[(t.native!.at + THREAD_PC) >>> 2] = pc;
}

/**
 * Sets the top frame's sp (the thread record's copy too): how a driver puts values on its operand stack (writeSlot at
 * the sp, then the sp past them), such as a call's arguments before pushNativeFrame. Throws a RangeError for an sp
 * below the frame's base or past its end.
 */
export function setNativeSp(t: JThread, sp: number): void {
  const f = nativeTopFrame(t);
  const u32 = U32;
  if (!(sp >= u32[(f + FRAME_BASE) >>> 2]! && sp <= u32[(f + FRAME_END) >>> 2]!)) throw new RangeError(`sp ${sp} outside the top frame`);
  u32[(f + FRAME_SP) >>> 2] = sp;
  u32[(t.native!.at + THREAD_SP) >>> 2] = sp;
}

/** Gives the top frame the continuation `k` (FRAME_HAS_CONTINUATION), or takes it away (undefined). */
export function setNativeFrameContinuation(t: JThread, k: FrameContinuation | undefined): void {
  const f = nativeTopFrame(t);
  const n = t.native!;
  n.continuations[n.depth() - 1] = k;
  setFlag(f, FRAME_HAS_CONTINUATION, k !== undefined);
}

/** Records that the top frame's synchronized method holds `lock`'s monitor (FRAME_HOLDS_LOCK), or none (null). */
export function setNativeFrameLock(t: JThread, lock: JObject | null): void {
  const f = nativeTopFrame(t);
  U32[(f + FRAME_LOCK) >>> 2] = lock ?? 0;
  setFlag(f, FRAME_HOLDS_LOCK, lock !== null);
}

/** Records whether the native call pending in the top frame returns a double (FRAME_WIDE_RESULT). */
export function setNativeFrameWideResult(t: JThread, wide: boolean): void {
  setFlag(nativeTopFrame(t), FRAME_WIDE_RESULT, wide);
}

function setFlag(f: number, flag: number, on: boolean): void {
  const w = (f + FRAME_FLAGS) >>> 2;
  U32[w] = on ? U32[w]! | flag : U32[w]! & ~flag;
}

/** Frame `i`'s record of `t` as numbers (tests and diagnostics). */
export function nativeFrame(t: JThread, i: number): { method: number; base: number; sp: number; pc: number; nextPc: number; end: number; flags: number; resultSlots: number; lock: number } {
  const f = frameAt(live(t).at, i);
  const u32 = U32;
  return {
    method: u32[(f + FRAME_METHOD) >>> 2]!, base: u32[(f + FRAME_BASE) >>> 2]!, sp: u32[(f + FRAME_SP) >>> 2]!, pc: u32[(f + FRAME_PC) >>> 2]!,
    nextPc: u32[(f + FRAME_NEXT_PC) >>> 2]!, end: u32[(f + FRAME_END) >>> 2]!, flags: u32[(f + FRAME_FLAGS) >>> 2]!,
    resultSlots: u32[(f + FRAME_RESULT_SLOTS) >>> 2]!, lock: u32[(f + FRAME_LOCK) >>> 2]!,
  };
}

/** The thread record of `t` as numbers (tests and diagnostics). */
export function nativeRecord(t: JThread): {
  flags: number; values: number; valuesLimit: number; frames: number; framesCapacity: number; depth: number;
  pc: number; sp: number; base: number; exitKind: number; exitA: number; exitB: number; budget: number;
} {
  const rec = t.native!.at;
  const w = (off: number): number => U32[(rec + off) >>> 2]!;
  return {
    flags: w(THREAD_FLAGS), values: w(THREAD_VALUES), valuesLimit: w(THREAD_VALUES_LIMIT), frames: w(THREAD_FRAMES),
    framesCapacity: w(THREAD_FRAMES_CAPACITY), depth: w(THREAD_DEPTH), pc: w(THREAD_PC), sp: w(THREAD_SP), base: w(THREAD_BASE),
    exitKind: w(THREAD_EXIT_KIND), exitA: w(THREAD_EXIT_A), exitB: w(THREAD_EXIT_B), budget: w(THREAD_BUDGET) | 0,
  };
}

/** The address of slot `at` of `t`'s values area; throws outside the area. */
export function slotAddress(t: JThread, at: number): number {
  const rec = live(t).at;
  if (!(at >= 0 && at < U32[(rec + THREAD_VALUES_LIMIT) >>> 2]!)) throw new RangeError(`slot ${at} is outside thread #${t.id}'s values`);
  return U32[(rec + THREAD_VALUES) >>> 2]! + at * SLOT_BYTES;
}

/**
 * The value in slot `at` of `t` as the TypeScript side holds a value of descriptor `desc`: a long (`J`) a bigint, a
 * reference (`L…;` or an array) an object or null for 0, a float or a double a number, any other (int, short, char,
 * byte, boolean) the int in the slot's low word. A float or a double goes through a JavaScript number, which need not
 * keep a NaN's payload (Java requires only that it stays a NaN). An int-like value is read raw, with no narrowing to
 * its descriptor, so whatever writes a slot (writeSlot, C) must keep it canonical, as `JValue` holds it: a byte, short
 * or int sign-extended to 32 bits, a char zero-extended, a boolean 0 or 1.
 */
export function readSlot(t: JThread, at: number, desc: string): JValue {
  const a = slotAddress(t, at);
  switch (desc.charCodeAt(0)) {
    case 0x4a: // J
      return I64[a >>> 3]!;
    case 0x44: // D
      return F64[a >>> 3]!;
    case 0x46: // F
      return F32[a >>> 2]!;
    case 0x4c: // L
    case 0x5b: { // [
      const r = U32[a >>> 2]!;
      return r === 0 ? null : (r as Ref);
    }
    default:
      return I32[a >>> 2]!;
  }
}

/**
 * Writes `v`, a value of descriptor `desc` as readSlot gives it, into slot `at` of `t`: a long or a double in all 8
 * bytes (its second slot is left as it is), anything else in the low 4 bytes with the high 4 bytes 0 (a float as its
 * IEEE bits, null as 0).
 */
export function writeSlot(t: JThread, at: number, desc: string, v: JValue): void {
  const a = slotAddress(t, at);
  switch (desc.charCodeAt(0)) {
    case 0x4a: // J
      I64[a >>> 3] = v as bigint;
      return;
    case 0x44: // D
      F64[a >>> 3] = v as number;
      return;
    case 0x46: // F
      F32[a >>> 2] = v as number;
      break;
    case 0x4c: // L
    case 0x5b: // [
      U32[a >>> 2] = v === null ? 0 : (v as number);
      break;
    default:
      I32[a >>> 2] = v as number;
  }
  U32[(a + SLOT_HIGH) >>> 2] = 0;
}
