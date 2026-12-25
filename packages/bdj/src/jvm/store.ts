/*
 * Original code for Seikou: the one heap of the process's BD-J virtual machines: the block of memory Java objects
 * live in, its collector, the table of classes by id, and the side tables kept per object.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * An object is its offset in the block (collector.ts gives the layout). The accessors of object.ts take no JVM, so
 * there is one block for the process, shared by every Jvm in it; class ids are unique across them all.
 *
 * The block's typed views are the module-level bindings below, replaced whenever the block grows: read them where
 * they are used, never copy one into a field, a closure or a variable that lives across an allocation.
 *
 * A collection runs between the scheduler's slices (collectIfDue) or when asked (collectNow); allocation never
 * collects. A JVM whose threads run on the C loop also collects in the middle of an instruction's work, when a table
 * or a thread's area finds no room (a class's link, a method's code or record, a thread's areas, a new thread:
 * native/tables.ts withTableRetry, native/driver.ts), and the stress mode collects at each of those wherever the work
 * allocates at all. Those collections are made only while a thread's code runs (never from host code outside every
 * thread, whose objects are in no root): a reference JS code keeps across one must be in a root (a slot, the thread's
 * pending exception, its held list). Each Jvm adds a RootSource; JS code that keeps an object across a suspension of its thread (a native's
 * continuation) records it in its thread's held list (hold), which the thread's root source reads.
 */

import { Block, HEADER_BYTES, type BlockBacking } from './block';
import { Collector, collectorCounts, type CollectorMode, type ObjectShape, type RootSource } from './collector';
import { moduleOfBuffer } from './native/module';
import {
  COLLECT_RESERVE_BYTES,
  HEAP_ALLOCATIONS,
  HEAP_HEADER_BYTES,
  HEAP_HEADS,
  HEAP_LIMIT,
  HEAP_LIVE_AFTER,
  HEAP_MARKS,
  HEAP_MARKS_BYTES,
  HEAP_MONITORS,
  HEAP_MONITORS_CAPACITY,
  HEAP_RESERVE,
  HEAP_STREAM_SLOTS,
  HEAP_ROOM,
  HEAP_SIZE,
  HEAP_STARTS,
  HEAP_TOP,
  HEAP_USED,
  MONITOR_COUNT,
  MONITOR_ENTRY_BYTES,
  MONITOR_FLAGS,
  MONITOR_OBJECT,
  MONITOR_OWNER,
  MONITOR_QUEUED,
  OBJECT_LENGTH,
  OBJECT_MONITOR,
  SIZE_CLASS_MAX_BYTES,
  INFLATERS,
  INFLATER_ENTRIES,
  INFLATER_ENTRY_BYTES,
  STREAM_ARENA,
  STREAM_ARENA_BYTES,
  STREAM_SLOTS,
} from './native/layout';
import type { JClass } from './loader';
import type { JThread, Monitor } from './threads';
import type { NativeFrames } from './native/frames';

/** The block as bytes. */
export let I8: Int8Array = new Int8Array(0);
/** The block as unsigned bytes. */
export let U8: Uint8Array = new Uint8Array(0);
/** The block as unsigned 16-bit values (char). */
export let U16: Uint16Array = new Uint16Array(0);
/** The block as signed 16-bit values (short). */
export let I16: Int16Array = new Int16Array(0);
/** The block as signed 32-bit values (int, and the low half of a slot). */
export let I32: Int32Array = new Int32Array(0);
/** The block as unsigned 32-bit values (references, header words). */
export let U32: Uint32Array = new Uint32Array(0);
/** The block as 32-bit floats. */
export let F32: Float32Array = new Float32Array(0);
/** The block as 64-bit floats. */
export let F64: Float64Array = new Float64Array(0);
/** The block as signed 64-bit integers (long). */
export let I64: BigInt64Array = new BigInt64Array(0);

/** Whether every accessor checks that its object is live first (Collector.check): a test mode, off by default. */
export let STRESS = false;

/** How big the heap starts and how big it may grow, in bytes. */
export interface HeapSizes {
  readonly initial: number;
  readonly max: number;
}

const MB = 1024 * 1024;
/** The heap a desktop gets: 16 MB at first, at most 256 MB. */
export const DESKTOP_HEAP: HeapSizes = { initial: 16 * MB, max: 256 * MB };
/** The heap the constrained memory profile gets: 16 MB at first, at most 96 MB. */
export const CONSTRAINED_HEAP: HeapSizes = { initial: 16 * MB, max: 96 * MB };

/**
 * Bytes beyond the maximum the block keeps for making the OutOfMemoryError a full heap throws (and its class, if it is
 * not loaded yet).
 */
const RESERVE = 512 * 1024;
/** The least allocated since the last collection that makes the next one due, whatever the live size. */
const MIN_COLLECT_BYTES = 16 * MB;
/** The least allocated since the last collection for one to run while every thread rests (collectAtRest). */
const REST_COLLECT_BYTES = 4 * MB;

let block: Block | null = null;
let collector: Collector | null = null;
let sizes: HeapSizes | null = null;
/** While above 0, allocation may use the reserve (an OutOfMemoryError is being made). */
let emergency = 0;
/** An allocation failed for room: the next safe point collects. */
let starved = false;
/** Something outside the heap asked for a collection (askForCollection): the next safe point collects. */
let asked = false;
/** Block.grows when the views were last made. */
let viewsAt = 0;
/** The allocations made before the last collection (the header counts those since). */
let allocationsBefore = 0;
/** The bytes allocated before the last collection (the header gives those since: limit less live-after less room). */
let allocatedBefore = 0;
let collections = 0;
let collectMs = 0;
/** How many blocks have been made: a block's number while it is the heap's (heapGeneration). */
let generation = 0;

/** Classes by id; index 0 is never used (a class id of 0 means none). Holds an entry for every class not released. */
export const CLASSES: (JClass | undefined)[] = [undefined];
/** What the collector knows of each class id: a class's objects, or a class's statics object. */
const SHAPES: (ObjectShape | undefined)[] = [undefined];
/** By class id, the bytes an instance takes (rounded up to 8) for a class that is not an array class; 0 otherwise. */
const OBJECT_BYTES: number[] = [0];
const freeIds: number[] = [];
/** Ids of disposed JVMs' classes, released once the next collection has freed their objects. */
let releasing: number[] = [];

/*
 * The side tables. An object's monitor is found through the header's monitor word (+8), and the data natives attach
 * to an object that is not an array through its fourth word (+12, an array's length otherwise): each holds 0 or an
 * index into a table. An array's native data, which nothing attaches today, is kept by offset instead. A table lookup
 * is an array read; a Map's costs several times that without a JIT, and synchronized methods look a monitor up at
 * every call.
 *
 * A monitor's owner and count, and the object it belongs to, are in the block's monitor table (HEAP_MONITORS, the
 * layout's "monitor entry"), which the C loop reads and writes too, so that a monitor taken in either is taken for
 * both; its owner is a thread's token (JThread.token). Its entry and wait sets are JS arrays, in MONITOR_VALUES by the
 * same index; MONITOR_QUEUED is set whenever its entry set may hold a thread, so that code over the block leaves a
 * final release to the scheduler, which hands the monitor on. The table is an untraced object of its own, rooted
 * here, replaced by one twice its size when it is full. Being a heap object, it can be written by bytecode holding a
 * forged reference, so nothing here trusts what it reads from it: which object a monitor belongs to is kept in JS as
 * well (the collector's roots and the sweep go by that copy, and a monitor word naming another object's monitor is
 * no monitor), and a forged owner or count only gives that program's own monitors wrong states.
 */

/** The header word (in 4-byte words from the object's start) holding an object's monitor index. */
export const MONITOR_WORD = OBJECT_MONITOR >>> 2;
/** The header word holding the native data index of an object that is not an array. */
export const DATA_WORD = OBJECT_LENGTH >>> 2;

/*
 * The block's header words this file reads and writes, as indices into its 32-bit views: the allocator's state and the
 * collection accounting live there, not in this module, so that whatever else allocates from the block sees them.
 */
const TOP = HEAP_TOP >>> 2;
const USED = HEAP_USED >>> 2;
const SIZE = HEAP_SIZE >>> 2;
const COLLECTOR_RESERVE = HEAP_RESERVE >>> 2;
const HEADS = HEAP_HEADS >>> 2;
const ROOM = HEAP_ROOM >>> 2;
const LIVE_AFTER = HEAP_LIVE_AFTER >>> 2;
const LIMIT = HEAP_LIMIT >>> 2;
const ALLOCATIONS = HEAP_ALLOCATIONS >>> 2;

/** The bytes allocated since the last collection, from the header (0 before the block exists). */
const allocatedSince = (): number => (block === null ? 0 : I32[LIMIT]! - I32[LIVE_AFTER]! - I32[ROOM]!);
/** The start bitmap's offset: it always follows the header (Block checks the layout). */
const STARTS = HEAP_HEADER_BYTES;
/** Monitors by index (their entry and wait sets, and access to their entries in the block); index 0 is never used. */
export const MONITOR_VALUES: (BlockMonitor | undefined)[] = [undefined];
/** Native data by index; index 0 is never used. */
export const DATA_VALUES: unknown[] = [undefined];
const dataOwners: number[] = [0];
const freeMonitors: number[] = [];
/**
 * The object each monitor belongs to, by index (0: none). The entry's MONITOR_OBJECT word says the same for the C
 * loop, but the table is a heap object a forged reference can write, so the collector's roots, the sweep and every
 * lookup here go by this copy; each collection puts a changed word back (until then the loop leaves that monitor to
 * the code here).
 */
const monitorObjects: number[] = [0];
const freeData: number[] = [];
/** The native data of arrays, by offset. */
export const ARRAY_DATA = new Map<number, unknown>();

/** The header words holding the monitor table's address and its capacity in entries. */
const MONITORS = HEAP_MONITORS >>> 2;
const MONITORS_CAPACITY = HEAP_MONITORS_CAPACITY >>> 2;
/** A monitor entry's words, and the word offsets of its fields. */
const ENTRY_WORDS = MONITOR_ENTRY_BYTES >>> 2;
const OWNER = MONITOR_OWNER >>> 2;
const COUNT = MONITOR_COUNT >>> 2;
const FLAGS = MONITOR_FLAGS >>> 2;
const OBJECT = MONITOR_OBJECT >>> 2;
/** The entries the first monitor table holds. */
const INITIAL_MONITORS = 64;

/** The first word of monitor entry `i` in the 32-bit views (the table has a place for it). */
const entryWord = (i: number): number => (U32[MONITORS]! >>> 2) + i * ENTRY_WORDS;

/** The class id of monitor tables, for the block it was registered in. */
let monitorTableClass: { readonly generation: number; readonly id: number } | null = null;

/**
 * Makes the monitor table hold entry `i`: a table too small is replaced by one at least twice its size (from the
 * reserve when the heap has no room), its entries copied and the header's words updated; the old one is garbage.
 * False, changing nothing, when even the reserve has no room. Never collects.
 */
function monitorRoom(i: number): boolean {
  const capacity = U32[MONITORS_CAPACITY]!;
  if (i < capacity) return true;
  if (monitorTableClass === null || monitorTableClass.generation !== generation) {
    monitorTableClass = { generation, id: registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 4, refElements: false }) };
  }
  const id = monitorTableClass.id;
  const entries = Math.max(INITIAL_MONITORS, 2 * capacity, i + 1);
  const words = entries * ENTRY_WORDS;
  const at = allocate(id, words, false) || inEmergency(() => allocate(id, words, false));
  if (at === 0) return false;
  const table = at + HEADER_BYTES;
  const old = U32[MONITORS]!;
  if (old !== 0) U32.copyWithin(table >>> 2, old >>> 2, (old >>> 2) + capacity * ENTRY_WORDS);
  U32[MONITORS] = table;
  U32[MONITORS_CAPACITY] = entries;
  return true;
}

/**
 * The index of the monitor of the object at `at`: its header's monitor word when that monitor is the object's, else 0
 * (none yet, or a word overwritten from Java).
 */
function monitorIndex(at: number): number {
  const i = U32[(at >>> 2) + MONITOR_WORD]!;
  return i !== 0 && monitorObjects[i] === at ? i : 0;
}

/** The monitor of the object at `at`, or null before it has one of its own. */
export function monitorAt(at: number): BlockMonitor | null {
  const i = monitorIndex(at);
  return i === 0 ? null : MONITOR_VALUES[i]!;
}

/**
 * Gives the object at `at` (with no monitor of its own) a monitor owned by the thread whose token is `owner` (0: free)
 * `count` times, with these entry and wait sets. Its index, or 0 when the heap has no room for the table to grow.
 */
function newMonitor(at: number, owner: number, count: number, entrySet: JThread[], waitSet: JThread[]): number {
  if (monitorRefusals > 0) {
    monitorRefusals--;
    return 0;
  }
  const popped = freeMonitors.pop();
  const i = popped ?? MONITOR_VALUES.length;
  if (!monitorRoom(i)) {
    if (popped !== undefined) freeMonitors.push(popped);
    return 0;
  }
  const e = entryWord(i);
  U32[e + OWNER] = owner;
  U32[e + COUNT] = count;
  U32[e + FLAGS] = entrySet.length > 0 ? MONITOR_QUEUED : 0;
  U32[e + OBJECT] = at;
  MONITOR_VALUES[i] = new BlockMonitor(i, entrySet, waitSet);
  monitorObjects[i] = at;
  U32[(at >>> 2) + MONITOR_WORD] = i;
  return i;
}

/**
 * Gives the object at `at` (with no monitor of its own) a monitor in the state of `m`, whose entry and wait sets it
 * keeps. False when the heap has no room for it.
 */
export function bindMonitor(at: number, m: Monitor): boolean {
  return newMonitor(at, m.owner?.token ?? 0, m.count, m.entrySet, m.waitSet) !== 0;
}

/** Takes the object's monitor away (a monitor word naming another object's monitor is only cleared). */
export function unbindMonitor(at: number): void {
  const i = monitorIndex(at);
  U32[(at >>> 2) + MONITOR_WORD] = 0;
  if (i === 0) return;
  freeMonitor(i);
}

/** Frees monitor `i`: its entry is zeroed and the index may be given again. */
function freeMonitor(i: number): void {
  U32.fill(0, entryWord(i), entryWord(i) + ENTRY_WORDS);
  MONITOR_VALUES[i] = undefined;
  monitorObjects[i] = 0;
  freeMonitors.push(i);
}

/**
 * monitorenter's common case, for the thread whose token is `token`: takes the monitor of the object at `at` when it
 * is free, or enters it again when the thread holds it already, and answers 1; 0 when another thread holds it (the
 * caller blocks); -1 when the object has no monitor yet and the heap has no room for one (OutOfMemoryError); -2,
 * changing nothing, when the thread has entered it 2^32 - 1 times already (the count's limit, the C loop's too).
 */
export function enterMonitor(at: number, token: number): number {
  // monitorIndex and entryWord written out: this runs at every monitorenter and synchronized call
  let i = U32[(at >>> 2) + MONITOR_WORD]!;
  if ((i === 0 || monitorObjects[i] !== at) && (i = newMonitor(at, 0, 0, [], [])) === 0) return -1;
  const e = (U32[MONITORS]! >>> 2) + i * ENTRY_WORDS;
  const owner = U32[e + OWNER]!;
  if (owner === 0) {
    U32[e + OWNER] = token;
    U32[e + COUNT] = 1;
    return 1;
  }
  if (owner !== token) return 0;
  const count = U32[e + COUNT]!;
  if (count === 0xffffffff) return -2;
  U32[e + COUNT] = count + 1;
  return 1;
}

/**
 * monitorexit's common case, for the thread whose token is `token`: leaves the monitor of the object at `at` once and
 * answers 1, freeing it when that was the last entry and no thread may be waiting for it; 0 when the thread does not
 * hold it (IllegalMonitorStateException); 2, changing nothing, when this last entry's release must hand the monitor
 * on (its entry set may hold a thread: the caller releases it).
 */
export function exitMonitor(at: number, token: number): number {
  const i = U32[(at >>> 2) + MONITOR_WORD]!;
  if (i === 0 || monitorObjects[i] !== at) return 0;
  const e = (U32[MONITORS]! >>> 2) + i * ENTRY_WORDS;
  const count = U32[e + COUNT]!;
  if (U32[e + OWNER] !== token || count === 0) return 0;
  if (count > 1) {
    U32[e + COUNT] = count - 1;
    return 1;
  }
  if ((U32[e + FLAGS]! & MONITOR_QUEUED) !== 0) return 2;
  U32[e + OWNER] = 0;
  U32[e + COUNT] = 0;
  return 1;
}

/** The next thread token; 0 is no thread. */
let nextToken = 1;
/** Threads by token, while something else keeps them. */
const threadsByToken = new Map<number, WeakRef<JThread>>();
const forgetThread = new FinalizationRegistry<number>((token) => threadsByToken.delete(token));
/**
 * What a monitor's owner is when its thread is gone (nothing keeps the thread any more): an ended thread no other
 * thread is, so the monitor stays held, as it would by the thread itself.
 */
const GONE = { id: 0, state: 'terminated', retired: true, token: 0 } as const;

/** A token for thread `t`, unique in the process and never 0: what a monitor entry's owner word holds while `t` owns it. */
export function registerThread(t: JThread): number {
  if (nextToken > 0xffffffff) throw new Error('the process has run out of thread tokens');
  const token = nextToken++;
  threadsByToken.set(token, new WeakRef(t));
  forgetThread.register(t, token);
  return token;
}

/** The thread whose token is `token` (not 0). */
function threadOf(token: number): JThread {
  return threadsByToken.get(token)?.deref() ?? (GONE as unknown as JThread);
}

/**
 * A monitor as the scheduler sees it: its owner and count read from and written to its entry in the block's monitor
 * table, and its entry and wait sets.
 */
export class BlockMonitor implements Monitor {
  constructor(
    /** The monitor's index (the object's monitor word). */
    readonly index: number,
    readonly entrySet: JThread[],
    readonly waitSet: JThread[],
  ) {}

  /** The owner's token (JThread.token), 0 when the monitor is free: compare it with a thread's for the owner without finding the thread. */
  get ownerToken(): number {
    return U32[entryWord(this.index) + OWNER]!;
  }

  get owner(): JThread | null {
    const token = U32[entryWord(this.index) + OWNER]!;
    return token === 0 ? null : threadOf(token);
  }

  set owner(t: JThread | null) {
    U32[entryWord(this.index) + OWNER] = t === null ? 0 : t.token;
  }

  get count(): number {
    return U32[entryWord(this.index) + COUNT]!;
  }

  set count(n: number) {
    U32[entryWord(this.index) + COUNT] = n;
  }

  /** Sets MONITOR_QUEUED while the entry set holds a thread, and clears it once it holds none: call after changing it. */
  entrySetChanged(): void {
    U32[entryWord(this.index) + FLAGS] = this.entrySet.length > 0 ? MONITOR_QUEUED : 0;
  }
}

/** Attaches `v` to the object at `at`, which is not an array (`undefined` detaches). */
export function bindData(at: number, v: unknown): void {
  const w = (at >>> 2) + DATA_WORD;
  let i = U32[w]!;
  if (v === undefined) {
    if (i === 0) return;
    U32[w] = 0;
    DATA_VALUES[i] = undefined;
    dataOwners[i] = 0;
    freeData.push(i);
    return;
  }
  if (i === 0) {
    i = freeData.pop() ?? DATA_VALUES.length;
    dataOwners[i] = at;
    U32[w] = i;
  }
  DATA_VALUES[i] = v;
}

/** How many monitors and native data the side tables hold now. */
export function sideTableSizes(): { readonly monitors: number; readonly nativeData: number } {
  return { monitors: MONITOR_VALUES.length - 1 - freeMonitors.length, nativeData: DATA_VALUES.length - 1 - freeData.length + ARRAY_DATA.size };
}
const sweepHooks = new Set<(live: (at: number) => boolean) => void>();
const sources = new Set<RootSource>();
/** What runs when the heap's block now is discarded (onHeapDiscard), cleared with it. */
let discarding: (() => void)[] = [];
/** The JVMs not yet disposed: resetHeap refuses while any is. */
const live = new Set<object>();

/** What a thread lends the heap to record the objects its JS code makes: its held list and its stack depth. */
export interface Holder {
  /** Pairs of (offset or value that may be one, the stack depth when recorded). */
  readonly held: number[];
  /** The thread's frames when the TypeScript interpreter keeps them (read here inline, for the depth, as frameCount does). */
  readonly frames: { readonly length: number };
  /** The thread's frames in the block, when it has them (then `frames` is empty). */
  readonly native: NativeFrames | null;
  /** The natives' scopes open on the thread (pairs; none while the thread's JS code runs outside any). */
  readonly scopes: { readonly length: number };
  /** The thread's number, for the stress mode's report of a leak. */
  readonly id: number;
  /**
   * While above 0, what the thread's JS code allocates is not recorded: an intrinsic's or an exception the interpreter
   * throws, which go straight onto the stack or to a handler. The interpreter counts it up and down around them.
   */
  quiet: number;
}

/** The thread whose JS code is running, which records what it allocates; null when none. */
let holder: Holder | null = null;

function refresh(b: Block): void {
  viewsAt = b.grows;
  I8 = b.i8;
  U8 = new Uint8Array(I8.buffer);
  U16 = b.u16;
  I16 = b.i16;
  I32 = b.i32;
  U32 = b.u32;
  F32 = b.f32;
  F64 = b.f64;
  I64 = b.i64;
}

const shapeOf = (id: number): ObjectShape | undefined => SHAPES[id];

const alive = (t: { readonly state: string; readonly retired: boolean }): boolean => t.state !== 'terminated' && !t.retired;
/** Whether a thread that has not ended holds the monitor, waits to enter it or waits on it. */
const inUse = (m: BlockMonitor, owner: number): boolean => (owner !== 0 && alive(threadOf(owner))) || m.entrySet.some(alive) || m.waitSet.some(alive);

const allRoots: RootSource = {
  roots(exact, maybe, thread, many) {
    for (const s of sources) s.roots(exact, maybe, thread, many);
    const table = U32[MONITORS] ?? 0;
    if (table === 0) return;
    exact(table - HEADER_BYTES);
    // an object whose monitor a live thread holds or waits on stays, whatever else holds it
    for (let i = 1; i < MONITOR_VALUES.length; i++) {
      const m = MONITOR_VALUES[i];
      if (m === undefined) continue;
      // most monitors are held and awaited by no one: those are told apart before the threads are asked
      const owner = U32[entryWord(i) + OWNER]!;
      if ((owner !== 0 || m.entrySet.length > 0 || m.waitSet.length > 0) && inUse(m, owner)) exact(monitorObjects[i]!);
    }
  },
};

/**
 * The block a heap of `s` takes on the C module's memory: the sizes are the room for objects, and the header and the
 * bitmaps (sized for the maximum) come on top of both, so that objects can fill the soft maximum and the reserve stays
 * whole behind it; and so does the C collector's reserve (COLLECT_RESERVE_BYTES, HEAP_RESERVE), which no allocation
 * takes, so that Java's objects have the room they have in a heap of its own. A memory given to `createHeapOn` is made
 * for these.
 */
export function heapBlockSizes(s: HeapSizes): { readonly initialBytes: number; readonly maxBytes: number } {
  return blockSizes(s, COLLECT_RESERVE_BYTES);
}

/** The block a heap of `s` takes with a collector reserve of `reserve` bytes (0 for a heap of its own). */
function blockSizes(s: HeapSizes, reserve: number): { readonly initialBytes: number; readonly maxBytes: number } {
  const max = Block.maxFor(s.max + RESERVE + reserve);
  return { initialBytes: s.initial + Block.overhead(max) + reserve, maxBytes: max };
}

/**
 * The class id of the C collector's shape table (collector.ts): an untraced array of 32-bit words, registered once
 * for the process when a heap is first made on the C module's memory.
 */
let shapeTableClass = 0;

function create(s: HeapSizes, backing?: BlockBacking): Block {
  // a block on the C module's memory is collected by the module's collector, which has a reserve past the top
  const module = backing !== undefined ? (moduleOfBuffer(backing.buffer()) ?? null) : null;
  const reserve = module !== null ? COLLECT_RESERVE_BYTES : 0;
  const { initialBytes, maxBytes } = blockSizes(s, reserve);
  const b = new Block({ initialBytes, maxBytes, backing, collectorReserve: reserve });
  block = b;
  generation++;
  const h = b.i32;
  h[LIMIT] = s.max;
  h[ROOM] = s.max;
  // a WebAssembly module's inflate streams keep their state in the header's arena, every slot free in a new heap
  // (native/streams.ts); no other heap uses it
  if (module !== null && !module.hostStreams) {
    b.i8.fill(0, STREAM_ARENA, STREAM_ARENA + STREAM_ARENA_BYTES);
    h[HEAP_STREAM_SLOTS >>> 2] = STREAM_SLOTS;
  }
  // and the inflaters' table, on either kind of module, empty (native/streams.ts)
  if (module !== null) b.i8.fill(0, INFLATERS, INFLATERS + INFLATER_ENTRIES * INFLATER_ENTRY_BYTES);
  if (module !== null && shapeTableClass === 0) {
    shapeTableClass = registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 4, refElements: false });
  }
  collector = new Collector(b, shapeOf, SHAPES, module, module !== null ? shapeTableClass : 0);
  collector.stress = STRESS;
  collector.mode = collectorMode;
  collector.keepShapeTable = () => live.size > 0;
  b.detachOnGrow = STRESS;
  collector.addRoots(allRoots);
  refresh(b);
  return b;
}

/**
 * Makes the C collector's shape table hold every class id's shape (an allocation) while a JVM is alive; nothing in a
 * heap of its own, or with no JVM (a JVM's construction that fails before it is added leaves the heap as it was).
 */
function ensureShapeTable(): void {
  const b = block;
  if (b === null || collector === null || live.size === 0) return;
  const was = collector.shapeTable;
  collector.ensureShapeTable();
  tableMade(b, was);
}

/**
 * After the shape table may have been made (it was at `was`): the block's views made again if it grew, and, in stress
 * mode, a check that no side table has an entry for the table's memory. None can: the table is never handed to Java,
 * and it is made only where no freed object's entries are left (never between a sweep and dropFreed).
 */
function tableMade(b: Block, was: number): void {
  if (b.grows !== viewsAt) refresh(b);
  const at = collector?.shapeTable ?? 0;
  if (!STRESS || at === 0 || at === was) return;
  const entry = monitorObjects.indexOf(at) > 0 ? 'a monitor' : dataOwners.indexOf(at) > 0 ? 'native data' : ARRAY_DATA.has(at) ? 'array data' : null;
  if (entry !== null) throw new Error(`the shape table was made at ${at}, which still has ${entry}: a freed object's entry was left`);
}

function ensure(): Block {
  return block ?? create(sizes ?? DESKTOP_HEAP);
}

/**
 * Sets the heap's sizes for a new JVM: the first one's sizes (or the desktop's, when it names none) stand. A JVM that
 * names other sizes while another JVM is alive is an error; with none alive, the heap starts again at its sizes.
 */
export function configureHeap(want: HeapSizes | undefined): void {
  if (want === undefined) {
    sizes ??= DESKTOP_HEAP;
    return;
  }
  if (sizes !== null && sizes.initial === want.initial && sizes.max === want.max) return;
  if (block !== null) {
    if (live.size > 0) {
      throw new Error(
        `the BD-J heap is already ${sizes!.max} bytes at most and holds a live JVM's objects; a JVM cannot ask for ${want.max}: dispose the earlier JVM first (Jvm.dispose)`,
      );
    }
    discard();
  }
  sizes = want;
}

function discard(): void {
  const runs = discarding;
  discarding = [];
  for (const run of runs) run();
  block = null;
  collector = null;
  shapeTableClass = 0;
  CLASSES.length = 1;
  SHAPES.length = 1;
  OBJECT_BYTES.length = 1;
  freeIds.length = 0;
  releasing = [];
  MONITOR_VALUES.length = 1;
  monitorObjects.length = 1;
  freeMonitors.length = 0;
  DATA_VALUES.length = 1;
  dataOwners.length = 1;
  freeData.length = 0;
  ARRAY_DATA.clear();
  sources.clear();
  viewsAt = 0;
  starved = false;
  asked = false;
  allocationsBefore = 0;
  allocatedBefore = 0;
  collections = 0;
  collectMs = 0;
  I8 = new Int8Array(0);
  U8 = new Uint8Array(0);
  U16 = new Uint16Array(0);
  I16 = new Int16Array(0);
  I32 = new Int32Array(0);
  U32 = new Uint32Array(0);
  F32 = new Float32Array(0);
  F64 = new Float64Array(0);
  I64 = new BigInt64Array(0);
}

/**
 * Makes the process's heap afresh, of sizes `s`, on `backing` (zeroed memory made for `heapBlockSizes(s)`, such as the
 * C module's), and returns its block. Throws while any JVM is not disposed. The heap is otherwise made on first use in
 * an `ArrayBuffer` of its own. Nothing here clears the backing: memory that held a heap before must be zeroed again
 * (or be new memory) before a heap is made on it again.
 */
export function createHeapOn(s: HeapSizes, backing: BlockBacking): Block {
  if (live.size > 0) throw new Error(`${live.size} JVM(s) are not disposed; the heap cannot be made again`);
  discard();
  sizes = s;
  return create(s, backing);
}

/**
 * Tests: discards the block, the class table and the side tables, and takes `opts` as the sizes of the next heap.
 * Throws while any JVM is not disposed.
 */
export function resetHeap(opts?: HeapSizes): void {
  if (live.size > 0) throw new Error(`${live.size} JVM(s) are not disposed; the heap cannot be reset`);
  discard();
  sizes = opts ?? null;
}

/** Which collector collects a heap on the C module's memory (collector.ts CollectorMode): the C module's by default. */
let collectorMode: CollectorMode = 'c';

/**
 * Tests and measurements: which collector collects a heap on the C module's memory, now and for every heap made
 * after: 'c' (the default), 'typescript', or 'crosscheck' (both markers compared at every collection). A heap that is
 * not on the module's memory is always collected in TypeScript.
 */
export function setCollectorMode(mode: CollectorMode): void {
  collectorMode = mode;
  if (collector) collector.mode = mode;
}

/** How the process's collectors have run (collector.ts collectorCounts): tests and measurements. */
export function collectorStats(): ReturnType<typeof collectorCounts> {
  return collectorCounts();
}

/**
 * Turns the stress test mode on or off: accessors check their object, freed memory is poisoned, and the block's old
 * buffer is detached when it grows (a view kept across an allocation then reads as empty).
 */
export function setStress(on: boolean): void {
  STRESS = on;
  if (collector) collector.stress = on;
  if (block) block.detachOnGrow = on;
}

/**
 * Whether `at` (a value Java code may have forged) is a live object of a Java class: 8-aligned, between the first
 * object and HEAP_TOP (as the C loop's BDJ_REF_OK bounds a reference), its start bit set (Block.isObject: an
 * allocation's start, never the middle of one or a freed one), and its class id one with a class (not the class and
 * method tables' own objects, which the block holds as objects of a class no Java code has). Reads only; false while
 * there is no heap.
 */
export function isObject(at: number): boolean {
  if (block === null) return false;
  const u32 = U32;
  if ((at & 7) !== 0 || at >= u32[HEAP_TOP >>> 2]! || at < u32[HEAP_MARKS >>> 2]! + u32[HEAP_MARKS_BYTES >>> 2]!) return false;
  if ((U8[u32[HEAP_STARTS >>> 2]! + (at >>> 6)]! & (1 << ((at >>> 3) & 7))) === 0) return false;
  return CLASSES[u32[at >>> 2]!] !== undefined;
}

/** Throws unless `at` is a live object's offset (the stress mode's check). */
export function check(at: number): void {
  if (collector === null || !block!.isObject(at)) throw new Error(`${at} is not a live object`);
}

/**
 * The number of the heap's block now, different for every block made (a heap made again gets another); 0 while there
 * is none. What keeps state about the block's contents outside it compares this to know the block is still its own.
 */
export function heapGeneration(): number {
  return block === null ? 0 : generation;
}

/** The sizes of the heap now, or of the next one made (configureHeap; the desktop's when none were named). */
export function configuredHeapSizes(): HeapSizes {
  return sizes ?? DESKTOP_HEAP;
}

/** The memory the heap's block is in now; null while there is no block. */
export function heapBuffer(): ArrayBufferLike | null {
  return block === null ? null : I8.buffer;
}

/**
 * Adds a source of roots read at every collection for as long as the heap's block is this one (a heap made again
 * starts with none): for state of the process's that is not any one JVM's.
 */
export function addHeapRoots(roots: RootSource): void {
  sources.add(roots);
}

/**
 * Runs `run` once, when the heap's block now is discarded (a heap made again, or reset), before anything of it is
 * gone; nothing when there is no block. For what the process keeps outside the block about it, such as a native host's
 * inflate streams (native/streams.ts), which a heap made again would otherwise find still open.
 */
export function onHeapDiscard(run: () => void): void {
  if (block !== null) discarding.push(run);
}

/** Registers a JVM: its roots are read at every collection until it is disposed. */
export function addJvm(owner: object, roots: RootSource): void {
  live.add(owner);
  sources.add(roots);
  ensureShapeTable();
}

/** Disposes a JVM: its roots go, and its classes' ids are released once the next collection has freed its objects. */
export function removeJvm(owner: object, roots: RootSource, classIds: readonly number[]): void {
  live.delete(owner);
  sources.delete(roots);
  for (const id of classIds) releasing.push(id);
}

/**
 * Releases the ids of classes a JVM made and takes back before anything saw them (Loader.forget), once the next
 * collection finds no object with them, as a disposed JVM's are.
 */
export function releaseClassIds(classIds: readonly number[]): void {
  for (const id of classIds) releasing.push(id);
}

/** Gives `cls` a class id and the shape of its objects. */
export function registerClass(cls: JClass | undefined, shape: ObjectShape): number {
  const id = freeIds.pop() ?? CLASSES.length;
  CLASSES[id] = cls;
  SHAPES[id] = shape;
  collector?.shapesChanged(id);
  OBJECT_BYTES[id] = shape.elementBytes > 0 ? 0 : (HEADER_BYTES + 8 * shape.slots + 7) & ~7;
  ensureShapeTable();
  return id;
}

/**
 * The bytes an instance of class id `id` is allocated with (its header and fields, rounded up to 8), as `allocate`
 * and `allocateObject` take them; 0 for an array class.
 */
export function instanceBytes(id: number): number {
  return OBJECT_BYTES[id] ?? 0;
}

/** How many class ids are given to classes and statics objects now, of every JVM (a freed one counts again when reused). */
export function classIdsInUse(): number {
  return CLASSES.length - 1 - freeIds.length;
}

/** The class with this id, if it is registered. */
export function classForId(id: number): JClass | undefined {
  return CLASSES[id];
}

/**
 * Runs `fn` after every collection, before anything allocates again, with a test of whether an offset is still a live
 * object: for tables kept by object, to drop the entries of the objects freed. It must not allocate. Returns its
 * removal.
 */
export function afterSweep(fn: (live: (at: number) => boolean) => void): () => void {
  sweepHooks.add(fn);
  return () => void sweepHooks.delete(fn);
}

/**
 * A new object of class id `id` with `length` elements (0 for an object that is not an array), zeroed, its header
 * written; 0 when there is no room (the caller throws OutOfMemoryError). `record` false leaves it out of the running
 * thread's held list.
 */
export function allocate(id: number, length: number, record: boolean): number {
  const shape = SHAPES[id]!;
  const eb = shape.elementBytes;
  const bytes = eb > 0 ? HEADER_BYTES + length * eb : HEADER_BYTES + 8 * shape.slots;
  const n = bytes < 0x40000000 ? (bytes + 7) & ~7 : Math.ceil(bytes / 8) * 8;
  const b = block ?? ensure();
  // the room may go below 0 only while the reserve is open
  const room = I32[ROOM]! - n;
  if (room < 0 && emergency === 0) {
    starved = true;
    return 0;
  }
  const at = b.alloc(bytes);
  if (at === 0) {
    starved = true;
    return 0;
  }
  if (b.grows !== viewsAt) refresh(b);
  const w = at >>> 2;
  U32[w] = id;
  // the length word of an array; for any other object it is the native-data index, which starts at 0
  if (eb > 0) U32[w + 3] = length;
  I32[ROOM] = room;
  I32[ALLOCATIONS] = I32[ALLOCATIONS]! + 1;
  if (record && holder !== null && holder.quiet === 0) {
    holder.held.push(at, holder.native === null ? holder.frames.length : holder.native.depth());
    if (STRESS) noteHold(holder);
  }
  return at;
}

/**
 * A new instance of class id `id` (not an array class), zeroed, its header written; 0 when there is no room. What
 * `allocate` does, with a small object's span taken from its size class's free list or the never-used end of the
 * block inline: `new` runs it for nearly every object.
 */
export function allocateObject(id: number, record: boolean): number {
  const n = OBJECT_BYTES[id]!;
  // the header's words, through the one view (empty before the block exists, so the first check sends it to allocate)
  const h = I32;
  // the room left before a collection is due, taken down by every allocation (NaN before the block exists)
  const room = h[ROOM]! - n;
  if (n > SIZE_CLASS_MAX_BYTES || !(room >= 0)) return allocate(id, 0, record);
  const k = HEADS + (n >>> 3);
  let at = h[k]!;
  if (at !== 0) {
    h[k] = h[at >>> 2]!;
    const f = F64;
    for (let i = at >>> 3, end = (at + n) >>> 3; i < end; i++) f[i] = 0;
  } else {
    at = h[TOP]!;
    // the collector's reserve stays free past the new top (block.ts Block.alloc)
    if (at + n + h[COLLECTOR_RESERVE]! > h[SIZE]!) return allocate(id, 0, record);
    h[TOP] = at + n;
  }
  U8[STARTS + (at >>> 6)]! |= 1 << ((at >>> 3) & 7);
  h[USED] = h[USED]! + n;
  h[at >>> 2] = id;
  h[ROOM] = room;
  h[ALLOCATIONS] = h[ALLOCATIONS]! + 1;
  if (record && holder !== null && holder.quiet === 0) {
    holder.held.push(at, holder.native === null ? holder.frames.length : holder.native.depth());
    if (STRESS) noteHold(holder);
  }
  return at;
}

/**
 * A class's statics object: a new object of `slots` fields, zeroed, whose `refSlots` hold references, with a class id
 * of its own (a statics object has no Java class). Taken from the reserve when the heap is at its maximum, as class
 * loading cannot wait for a collection; null when even the reserve has no room (the caller throws OutOfMemoryError),
 * with nothing registered. Never recorded in a thread's held list: the class holds it.
 */
export function allocateStatics(slots: number, refSlots: Int32Array): { readonly at: number; readonly id: number } | null {
  const id = registerClass(undefined, { slots, refSlots, elementBytes: 0, refElements: false });
  const refused = staticsRefusals > 0;
  if (refused) staticsRefusals--;
  const at = refused ? 0 : allocate(id, 0, false) || inEmergency(() => allocate(id, 0, false));
  if (at === 0) {
    // no object has the id: it is free again at once
    SHAPES[id] = undefined;
    collector?.shapesChanged(id);
    freeIds.push(id);
    return null;
  }
  return { at, id };
}

/** Tests: how many of the next new monitors `newMonitor` refuses, as if the heap and its reserve had no room. */
let monitorRefusals = 0;

/** Tests: the next `n` objects to get a monitor find no room for it (0 takes it back). */
export function refuseMonitors(n: number): void {
  monitorRefusals = n;
}

/** Tests: how many of the next statics objects `allocateStatics` refuses, as if the heap and its reserve had no room. */
let staticsRefusals = 0;

/** Tests: the next `n` statics objects find no room (0 takes it back). */
export function refuseStatics(n: number): void {
  staticsRefusals = n;
}

/** Runs `fn` with the reserve open, for making the OutOfMemoryError. */
export function inEmergency<T>(fn: () => T): T {
  emergency++;
  try {
    return fn();
  } finally {
    emergency--;
  }
}

/** How many collections have run. */
export function collectionCount(): number {
  return collections;
}

/** Whether no thread's code runs now (no Java code, native or continuation): where a collection is safe. */
export function atSafePoint(): boolean {
  return holder === null;
}

/** Sets the thread whose JS code runs now (or none); returns the one before, to be set back. */
export function setHolder(h: Holder | null): Holder | null {
  const previous = holder;
  holder = h;
  return previous;
}

/** Records `v` in `h`'s held list when it is a number that may be an object (a value JS code keeps). */
export function hold(h: Holder, v: unknown): void {
  if (typeof v === 'number' && v !== 0) {
    h.held.push(v, h.native === null ? h.frames.length : h.native.depth());
    if (STRESS) noteHold(h);
  }
}

/** How many entries a thread may hold outside any native scope before the stress mode calls it a leak. */
const LEAK_LIMIT = 10_000;

/**
 * Stress mode only: throws when a thread holds more than LEAK_LIMIT entries outside any native scope, which is a
 * start chain that keeps running without putting each unit of its work in `inScope` (its holds then last until it
 * ends).
 */
function noteHold(h: Holder): void {
  if (h.scopes.length === 0 && h.held.length > 2 * LEAK_LIMIT) {
    throw new Error(`thread ${h.id} holds more than ${LEAK_LIMIT} objects outside any native scope: a chain that keeps running must put each unit of its work in inScope`);
  }
}

/** The bytes the objects take now, the bytes the block has, the most it may take, and allocation counts. */
export function heapStats(): {
  readonly usedBytes: number;
  readonly blockBytes: number;
  readonly maxBytes: number;
  readonly allocations: number;
  readonly allocatedBytes: number;
  readonly collections: number;
  readonly collectMs: number;
} {
  return {
    usedBytes: block?.usedBytes ?? 0,
    blockBytes: block ? I8.length : 0,
    maxBytes: block !== null ? I32[LIMIT]! : (sizes ?? DESKTOP_HEAP).max,
    allocations: allocationsBefore + (block !== null ? I32[ALLOCATIONS]! : 0),
    allocatedBytes: allocatedBefore + allocatedSince(),
    collections,
    collectMs,
  };
}

/** The live objects now (after a collection, those still reachable): their count, their bytes and the largest. */
export function liveObjects(): { readonly objects: number; readonly bytes: number; readonly largest: number } {
  let objects = 0;
  let bytes = 0;
  let largest = 0;
  block?.objects((at) => {
    const shape = SHAPES[U32[at >>> 2]!]!;
    const length = U32[(at >>> 2) + 3]!;
    const raw = shape.elementBytes > 0 ? HEADER_BYTES + length * shape.elementBytes : HEADER_BYTES + 8 * shape.slots;
    const n = raw <= 8 ? 8 : Math.ceil(raw / 8) * 8;
    objects++;
    bytes += n;
    if (n > largest) largest = n;
  });
  return { objects, bytes, largest };
}

/**
 * Drops the side tables' entries of the objects the sweep freed, as an onFree per object would, once for the whole
 * collection: a call per freed object costs more than the sweep itself without a JIT.
 */
function dropFreed(b: Block): void {
  const live = (at: number): boolean => b.isObject(at);
  for (let i = 1; i < MONITOR_VALUES.length; i++) {
    if (MONITOR_VALUES[i] === undefined) continue;
    const at = monitorObjects[i]!;
    if (live(at)) U32[entryWord(i) + OBJECT] = at;
    else freeMonitor(i);
  }
  for (let i = 1; i < DATA_VALUES.length; i++) {
    if (dataOwners[i] !== 0 && !live(dataOwners[i]!)) {
      DATA_VALUES[i] = undefined;
      dataOwners[i] = 0;
      freeData.push(i);
    }
  }
  for (const at of ARRAY_DATA.keys()) if (!live(at)) ARRAY_DATA.delete(at);
  for (const fn of sweepHooks) fn(live);
}

/**
 * Releases the class ids of disposed JVMs that no object still has. A disposed JVM's objects are normally all freed by
 * the first collection after it goes, but a number on another JVM's stack may equal one's offset and keep it (and
 * what it reaches) a while longer: its class id must not be given to another class until it is gone.
 */
function releaseIds(b: Block): void {
  const pending = new Set(releasing);
  const kept = new Set<number>();
  b.objects((at) => {
    const id = U32[at >>> 2]!;
    if (pending.has(id)) kept.add(id);
  });
  releasing = [];
  for (const id of pending) {
    if (kept.has(id)) {
      releasing.push(id);
      continue;
    }
    CLASSES[id] = undefined;
    SHAPES[id] = undefined;
    freeIds.push(id);
    collector?.shapesChanged(id);
  }
}

/** Collects now: marks from every JVM's roots and frees the rest. Returns the bytes freed. */
export function collectNow(): number {
  if (collector === null || block === null) return 0;
  const t0 = performance.now();
  let n: number;
  try {
    n = collector.collect();
  } finally {
    // a collection never grows the block (the C collector works in the reserve past the top); checked all the same
    if (block.grows !== viewsAt) refresh(block);
  }
  // Nothing allocates between the sweep and dropFreed: an object made there could take a freed object's memory and
  // keep its monitor, native data or array data, as dropFreed would read it as live. The collector allocates nothing
  // while it collects, no onFree is given, dropFreed and the sweep hooks only let go; the shape table is made after.
  dropFreed(block);
  const table = collector.shapeTable;
  if (collector.tidyShapeTable()) tableMade(block, table);
  collectMs += performance.now() - t0;
  collections++;
  allocatedBefore += allocatedSince();
  allocationsBefore += I32[ALLOCATIONS]!;
  const liveBytes = block.usedBytes;
  I32[LIVE_AFTER] = liveBytes;
  I32[ROOM] = I32[LIMIT]! - liveBytes;
  I32[ALLOCATIONS] = 0;
  starved = false;
  asked = false;
  if (releasing.length > 0) releaseIds(block);
  return n;
}

/**
 * Makes a collection due at the next safe point (collectDue), until one runs: for what holds memory the heap does not
 * count but a collection frees (the C module's inflate streams, native/streams.ts).
 */
export function askForCollection(): void {
  if (block !== null) asked = true;
}

/**
 * Whether a collection is due: one was asked for (askForCollection), an allocation failed for room, or the bytes
 * allocated since the last one passed half of what was live after it (at least 16 MB: a menu's animation allocates
 * some 10 MB, and a collection in the middle of it shows), or the heap is three
 * quarters full and a thirty-second of it has been allocated since.
 */
export function collectDue(): boolean {
  if (block === null) return false;
  if (starved || asked) return true;
  const liveAfter = I32[LIVE_AFTER]!;
  const softMax = I32[LIMIT]!;
  const since = allocatedSince();
  if (since >= Math.max(liveAfter / 2, MIN_COLLECT_BYTES)) return true;
  return liveAfter + since > softMax * 0.75 && since >= softMax / 32;
}

/**
 * Collects although none is due yet, when at least 4 MB has been allocated since the last: the scheduler calls it when
 * every thread waits and none wakes soon, so that the collection a menu's next animation would have met in the middle
 * happens while its picture stands still. Whether it collected.
 */
export function collectAtRest(): boolean {
  if (block === null || allocatedSince() < REST_COLLECT_BYTES) return false;
  collectNow();
  return true;
}

/** Collects when one is due (collectDue); the scheduler calls it between slices, when no Java code or native runs. */
export function collectIfDue(): void {
  if (collectDue()) collectNow();
}
