/*
 * Original code for Seikou: each class's and each method's record in the block, written for a JVM made with the C
 * module, so that code over the block's memory alone can know a class's shape, ancestors, vtable and interfaces and a
 * method's frame, code and exception table.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * The layout is layout.json's "tables", "class record", "method record" and "exception table entry" sections; the C
 * side finds a record with packages/bdj/native/tables.h, by the same arithmetic as recordAt below.
 *
 * Ids. A class record is indexed by the heap's class id, which is the process's (store.ts registerClass: unique across
 * every live JVM, released after the collection that follows a JVM's disposal, then given to another class). A method
 * id is the process's too, given here when the method's class is linked: unique across every live JVM, never 0, and
 * given again once the JVM that had it is disposed. Disposing a JVM marks its classes' and methods' records dead (all
 * zeros but the dead flag) at once and frees its method ids for reuse; the tables its records pointed to are no longer
 * kept alive, so the next collection frees them. A class id's record is written afresh when the id is given again.
 *
 * Memory. Every table (the two directories, their chunks of records, and each record's variable parts: display,
 * vtable, interface table, each interface's method table, code, exception table) is an object of one internal class,
 * the heap's table class: an int[]-like object of 32-bit words whose elements the collector does not trace. Tables
 * point to each other by payload address (the object's start plus TABLE_PAYLOAD). One root source for the heap keeps
 * them: the directories, their chunks, and the tables every live record points to, with each live class's statics
 * object. A table is allocated like a class's statics object (store.ts allocateStatics): from the heap, else from its
 * reserve, never by running a collection, so class linking can write tables wherever it happens (inside a native or
 * the interpreter's resolution); with not even the reserve left, NoRoomForTables, which the loader turns into
 * OutOfMemoryError. `codeFor` follows the same rule, and may be called wherever linking may.
 *
 * Views. The block's views (U32, I32) are read afresh after every allocation: an allocation may grow the block and
 * replace them.
 */

import { JClass, selectMethod, type JMethod } from '../loader';
import { wordCode } from '../interpreter';
import { I32, I8, U32, addHeapRoots, allocate, classForId, heapGeneration, inEmergency, registerClass } from '../store';
import type { RootSource } from '../collector';
import type { NativeModule } from './module';
import {
  CLASS_COMPONENT,
  CLASS_DEPTH,
  CLASS_DISPLAY,
  CLASS_ELEMENT_BYTES,
  CLASS_FLAGS,
  CLASS_INSTANCE_BYTES,
  CLASS_INTERFACE_METHODS,
  CLASS_IS_ARRAY,
  CLASS_IS_DEAD,
  CLASS_IS_INITIALISED,
  CLASS_IS_INTERFACE,
  CLASS_IS_LIVE,
  CLASS_IS_PRIMITIVE,
  CLASS_IS_REF_ARRAY,
  CLASS_IS_ROOT,
  CLASS_ITABLE,
  CLASS_ITABLE_LENGTH,
  CLASS_RECORD_BYTES,
  CLASS_SLOTS,
  CLASS_STATICS,
  CLASS_SUPER,
  CLASS_VTABLE,
  CLASS_VTABLE_LENGTH,
  HANDLER_BYTES,
  HANDLER_CATCH,
  HANDLER_END,
  HANDLER_PC,
  HANDLER_START,
  HEAP_CLASS_DIRECTORY,
  HEAP_CLASS_DIRECTORY_CAPACITY,
  HEAP_METHOD_DIRECTORY,
  HEAP_METHOD_DIRECTORY_CAPACITY,
  HEAP_TABLE_CLASS,
  METHOD_ARG_SLOTS,
  METHOD_CLASS,
  METHOD_CODE,
  METHOD_CODE_LENGTH,
  METHOD_FLAGS,
  METHOD_FRAME_SLOTS,
  METHOD_HANDLERS,
  METHOD_HANDLER_COUNT,
  METHOD_HAS_INTRINSIC,
  METHOD_INTERFACE,
  METHOD_INTERFACE_SLOT,
  METHOD_IS_ABSTRACT,
  METHOD_IS_DEAD,
  METHOD_IS_LIVE,
  METHOD_IS_NATIVE,
  METHOD_IS_STATIC,
  METHOD_IS_SYNCHRONIZED,
  METHOD_MAX_LOCALS,
  METHOD_RECORD_BYTES,
  METHOD_RETURNS_VOID,
  METHOD_RETURNS_WIDE,
  METHOD_VTABLE_INDEX,
  OBJECT_HEADER_BYTES,
  TABLE_CHUNK_MASK,
  TABLE_CHUNK_RECORDS,
  TABLE_CHUNK_SHIFT,
  TABLE_PAYLOAD,
  TABLE_UNRESOLVED,
} from './layout';

/** The tables found no room in the heap, even in its reserve: the loader throws OutOfMemoryError for it. */
export class NoRoomForTables extends Error {
  constructor() {
    super('no room in the BD-J heap for the tables of a class');
  }
}

/** The chunks a new heap's directories start with, unless a test asks for fewer. */
const DEFAULT_CHUNKS = 16;
let initialChunks = DEFAULT_CHUNKS;

/** The process's table state, for one block of the heap (`heapGeneration`). */
interface State {
  readonly generation: number;
  /** The table class's id. */
  readonly tableId: number;
  /** Methods by method id (index 0 unused). */
  readonly methods: (JMethod | undefined)[];
  readonly freeMethodIds: number[];
}

let state: State | null = null;

/**
 * The records one JVM keeps: what it hands the code that runs over the block (`methodById`, `classById`), and what
 * disposing it marks dead.
 */
export class JvmTables {
  /** The class ids of the JVM's classes with records. */
  readonly classIds: number[] = [];
  /** The JVM's method ids. */
  readonly methodIds: number[] = [];

  /** `native` is the module whose memory the heap lives on. */
  constructor(readonly native: NativeModule) {}

  /** The method with method id `id`; undefined when no live JVM's method has it. */
  methodById(id: number): JMethod | undefined {
    return state?.methods[id];
  }

  /** The class with class id `id`; undefined when no class has it. */
  classById(id: number): JClass | undefined {
    return classForId(id);
  }
}

/** The tables a JVM keeps, if it was made with the C module. */
export function tablesFor(jvm: { readonly tables: JvmTables | undefined }): JvmTables | undefined {
  return jvm.tables;
}

/**
 * Tests: the chunks the directories of the next heap to keep tables start with (`undefined`: the default, 16, room
 * for 4,096 ids each), so that a test can make the directories grow.
 */
export function setInitialTableChunks(n: number | undefined): void {
  initialChunks = n ?? DEFAULT_CHUNKS;
}

/**
 * A new JVM's tables. Throws unless the process's heap is on `native`'s memory; makes the heap's directories and
 * registers their roots the first time a heap keeps tables.
 */
export function openTables(native: NativeModule): JvmTables {
  if (I8.length === 0 || I8.buffer !== native.memory.buffer) {
    throw new Error(
      "a Jvm made with the C module needs the process's heap on the module's memory: make it first with createHeapOn(sizes, memoryBacking(native.memory)), on a memory made for heapBlockSizes(sizes), before any Jvm",
    );
  }
  ensureState();
  return new JvmTables(native);
}

/** The state for the heap's block now, made (with its directories and roots) when the block has none yet. */
function ensureState(): State {
  const generation = heapGeneration();
  if (state !== null && state.generation === generation) return state;
  const tableId = registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 4, refElements: false });
  state = { generation, tableId, methods: [undefined], freeMethodIds: [] };
  U32[HEAP_TABLE_CLASS >>> 2] = tableId;
  const classes = table(initialChunks);
  U32[HEAP_CLASS_DIRECTORY >>> 2] = classes;
  U32[HEAP_CLASS_DIRECTORY_CAPACITY >>> 2] = initialChunks;
  const methods = table(initialChunks);
  U32[HEAP_METHOD_DIRECTORY >>> 2] = methods;
  U32[HEAP_METHOD_DIRECTORY_CAPACITY >>> 2] = initialChunks;
  addHeapRoots(roots);
  return state;
}

/**
 * A new table of `words` 32-bit words, zeroed; its payload address. From the reserve when the heap is at its maximum;
 * throws NoRoomForTables when even that has no room. Never collects.
 */
function table(words: number): number {
  const id = state!.tableId;
  const at = allocate(id, words, false) || inEmergency(() => allocate(id, words, false));
  if (at === 0) throw new NoRoomForTables();
  return at + TABLE_PAYLOAD;
}

/** A new table holding `values`; 0 (no table) when there are none. */
function tableOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const at = table(values.length);
  const u32 = U32;
  for (let i = 0; i < values.length; i++) u32[(at >>> 2) + i] = values[i]!;
  return at;
}

/**
 * The address of record `id` (of `bytes` each) through the directory whose address and capacity are the header words
 * at `directoryWord` and `capacityWord`, as tables.h computes it; 0 when it has no place. With `make`, the directory
 * grows (a larger one replaces it, the old one left to the collector) and the chunk is made as needed.
 */
function recordAt(directoryWord: number, capacityWord: number, bytes: number, id: number, make: boolean): number {
  let directory = U32[directoryWord >>> 2]!;
  const chunk = id >>> TABLE_CHUNK_SHIFT;
  if (directory === 0) return 0;
  const capacity = U32[capacityWord >>> 2]!;
  if (chunk >= capacity) {
    if (!make) return 0;
    const grown = Math.max(2 * capacity, chunk + 1);
    const next = table(grown);
    U32.copyWithin(next >>> 2, directory >>> 2, (directory >>> 2) + capacity);
    U32[directoryWord >>> 2] = next;
    U32[capacityWord >>> 2] = grown;
    directory = next;
  }
  let base = U32[(directory >>> 2) + chunk]!;
  if (base === 0) {
    if (!make) return 0;
    base = table((TABLE_CHUNK_RECORDS * bytes) >>> 2);
    U32[(directory >>> 2) + chunk] = base;
  }
  return base + (id & TABLE_CHUNK_MASK) * bytes;
}

/** The address of class id `id`'s record; 0 when the tables have no place for it. */
export function classRecordAt(id: number): number {
  return recordAt(HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, CLASS_RECORD_BYTES, id, false);
}

/** The address of method id `id`'s record; 0 when the tables have no place for it. */
export function methodRecordAt(id: number): number {
  return recordAt(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, METHOD_RECORD_BYTES, id, false);
}

/** Whether a method is one invokeinterface can name: an interface's method that is not static, private or an initialiser. */
const isInterfaceMethod = (m: JMethod): boolean => !m.isStatic && (m.access & 0x0002) === 0 && m.name !== '<clinit>' && m.name !== '<init>';

/** An interface's methods invokeinterface can name, in its slot order (the order it declares them in). */
function interfaceMethods(i: JClass): JMethod[] {
  const list: JMethod[] = [];
  for (const m of i.methods.values()) if (isInterfaceMethod(m)) list.push(m);
  return list;
}

/** Writes `words` (pairs of record offset and value) at `at`. */
function writeRecord(at: number, words: readonly number[]): void {
  const u32 = U32;
  for (let i = 0; i < words.length; i += 2) u32[(at + words[i]!) >>> 2] = words[i + 1]!;
}

/**
 * Writes the records of a class just made (by the loader, for a JVM with tables): an id and a record for each method
 * it declares, then its own record. The superclass, interfaces and component class have theirs already. Throws
 * NoRoomForTables.
 */
export function tableClassLinked(t: JvmTables, cls: JClass): void {
  const s = state!;
  let slot = 0;
  for (const m of cls.methods.values()) {
    const id = s.freeMethodIds.pop() ?? s.methods.length;
    s.methods[id] = m;
    m.id = id;
    t.methodIds.push(id);
    const ifaceSlot = cls.isInterface && isInterfaceMethod(m) ? slot++ : -1;
    const code = m.code;
    let flags = METHOD_IS_LIVE;
    if (m.isStatic) flags |= METHOD_IS_STATIC;
    if (m.isNative) flags |= METHOD_IS_NATIVE;
    if (m.isSynchronized) flags |= METHOD_IS_SYNCHRONIZED;
    if (m.isAbstract) flags |= METHOD_IS_ABSTRACT;
    if (m.intrinsic !== undefined) flags |= METHOD_HAS_INTRINSIC;
    if (m.returnType === 'J' || m.returnType === 'D') flags |= METHOD_RETURNS_WIDE;
    if (m.returnType === 'V') flags |= METHOD_RETURNS_VOID;
    const at = recordAt(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, METHOD_RECORD_BYTES, id, true);
    U32.fill(0, at >>> 2, (at + METHOD_RECORD_BYTES) >>> 2);
    writeRecord(at, [
      METHOD_FLAGS, flags,
      METHOD_CLASS, cls.classId,
      METHOD_CODE_LENGTH, code?.code.length ?? 0,
      METHOD_MAX_LOCALS, code?.maxLocals ?? 0,
      METHOD_ARG_SLOTS, m.argSlots,
      // as the interpreter sizes a frame: its locals, at least its arguments, then its operand stack
      METHOD_FRAME_SLOTS, code ? Math.max(code.maxLocals, m.argSlots) + code.maxStack : 0,
      METHOD_VTABLE_INDEX, m.vtableIndex,
      METHOD_INTERFACE, ifaceSlot >= 0 ? cls.classId : 0,
      METHOD_INTERFACE_SLOT, ifaceSlot,
    ]);
  }

  const supers: number[] = [];
  for (let c = cls.superClass; c !== null; c = c.superClass) supers.unshift(c.classId);
  const display = tableOf([...supers, cls.classId]);
  const vtable = tableOf(cls.vtable.map((m) => m.id));
  const interfaces = [...cls.allInterfaces()].sort((a, b) => a.classId - b.classId);
  const itableWords: number[] = [];
  for (const i of interfaces) {
    // an interface or a primitive class is never a receiver: no method tables
    const methods = cls.isInterface || cls.isPrimitive ? 0 : tableOf(interfaceMethods(i).map((m) => selectMethod(cls, m)?.id ?? 0));
    itableWords.push(i.classId, methods);
  }
  const itable = tableOf(itableWords);
  const array = cls.componentType !== null;
  const plain = !array && !cls.isInterface && !cls.isPrimitive;
  let flags = CLASS_IS_LIVE;
  if (cls.isInterface) flags |= CLASS_IS_INTERFACE;
  if (array) flags |= CLASS_IS_ARRAY;
  if (cls.state === 'initialized') flags |= CLASS_IS_INITIALISED;
  if (cls.isPrimitive) flags |= CLASS_IS_PRIMITIVE;
  if (cls.name === 'java/lang/Object' && cls.loader === null) flags |= CLASS_IS_ROOT;
  if (array && !cls.componentType.isPrimitive) flags |= CLASS_IS_REF_ARRAY;
  const at = recordAt(HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, CLASS_RECORD_BYTES, cls.classId, true);
  U32.fill(0, at >>> 2, (at + CLASS_RECORD_BYTES) >>> 2);
  writeRecord(at, [
    CLASS_FLAGS, flags,
    CLASS_SUPER, cls.superClass?.classId ?? 0,
    CLASS_DEPTH, supers.length,
    CLASS_DISPLAY, display,
    CLASS_SLOTS, array ? 0 : cls.instanceFields.length,
    CLASS_ELEMENT_BYTES, cls.elementBytes,
    CLASS_COMPONENT, cls.componentType?.classId ?? 0,
    CLASS_STATICS, cls.statics,
    CLASS_VTABLE, vtable,
    CLASS_VTABLE_LENGTH, cls.vtable.length,
    CLASS_ITABLE, itable,
    CLASS_ITABLE_LENGTH, interfaces.length,
    CLASS_INTERFACE_METHODS, cls.isInterface ? slot : 0,
    CLASS_INSTANCE_BYTES, plain ? (OBJECT_HEADER_BYTES + 8 * cls.instanceFields.length + 7) & ~7 : 0,
  ]);
  t.classIds.push(cls.classId);
}

/** Marks a class's record initialised (its static initialiser has run). */
export function tableClassInitialised(cls: JClass): void {
  const at = classRecordAt(cls.classId);
  if (at === 0) return;
  const w = (at + CLASS_FLAGS) >>> 2;
  const flags = U32[w]!;
  if ((flags & CLASS_IS_LIVE) !== 0) U32[w] = flags | CLASS_IS_INITIALISED;
}

/**
 * The address of a method's code in the block, written on the first request: its word code (interpreter.ts
 * `wordCode`, one 32-bit word per bytecode byte at the same pcs, no instruction rewritten, constant-pool operands as
 * their indices), with its exception table in the same pcs (an entry's catch word is the class id when the class's
 * constant is resolved by then, else TABLE_UNRESOLVED with the constant-pool index). 0 for a method without code or
 * without a record. Allocates as linking does (the reserve, never a collection), so it may be called wherever a class
 * may be linked; throws NoRoomForTables.
 */
export function codeFor(m: JMethod): number {
  const code = m.code;
  if (code === null || m.id === 0) return 0;
  const rec = methodRecordAt(m.id);
  if (rec === 0) return 0;
  const written = U32[(rec + METHOD_CODE) >>> 2]!;
  if (written !== 0) return written;
  const words = wordCode(m);
  const at = table(words.length);
  I32.set(words, at >>> 2);
  const handlers = code.handlers;
  const entries: number[] = [];
  for (const h of handlers) {
    const resolved = h.catchType === 0 ? undefined : m.cls.resolved[h.catchType];
    const e = new Array<number>(HANDLER_BYTES >>> 2).fill(0);
    e[HANDLER_START >>> 2] = h.startPc;
    e[HANDLER_END >>> 2] = h.endPc;
    e[HANDLER_PC >>> 2] = h.handlerPc;
    e[HANDLER_CATCH >>> 2] = h.catchType === 0 ? 0 : resolved instanceof JClass ? resolved.classId : TABLE_UNRESOLVED | h.catchType;
    entries.push(...e);
  }
  const handlerTable = tableOf(entries);
  writeRecord(rec, [METHOD_HANDLERS, handlerTable, METHOD_HANDLER_COUNT, handlers.length, METHOD_CODE, at]);
  return at;
}

/**
 * Marks a disposed JVM's records dead (all zeros but the dead flag) and frees its method ids. The tables they pointed
 * to are no longer roots, so the next collection frees them.
 */
export function closeTables(t: JvmTables): void {
  const s = state;
  if (s === null || s.generation !== heapGeneration()) return;
  for (const id of t.classIds) {
    const at = classRecordAt(id);
    if (at === 0) continue;
    U32.fill(0, at >>> 2, (at + CLASS_RECORD_BYTES) >>> 2);
    U32[(at + CLASS_FLAGS) >>> 2] = CLASS_IS_DEAD;
  }
  for (const id of t.methodIds) {
    const at = methodRecordAt(id);
    if (at !== 0) {
      U32.fill(0, at >>> 2, (at + METHOD_RECORD_BYTES) >>> 2);
      U32[(at + METHOD_FLAGS) >>> 2] = METHOD_IS_DEAD;
    }
    s.methods[id] = undefined;
    s.freeMethodIds.push(id);
  }
  t.classIds.length = 0;
  t.methodIds.length = 0;
}

/** Calls `visit` with each table object (its start) the tables keep, and each live class's statics object as `statics`. */
function eachKept(visit: (object: number) => void, statics: (at: number) => void): void {
  const keep = (payload: number): void => {
    if (payload !== 0) visit(payload - TABLE_PAYLOAD);
  };
  for (const [directoryWord, capacityWord, bytes, isClass] of [
    [HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, CLASS_RECORD_BYTES, true],
    [HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, METHOD_RECORD_BYTES, false],
  ] as const) {
    const directory = U32[directoryWord >>> 2]!;
    if (directory === 0) continue;
    keep(directory);
    const capacity = U32[capacityWord >>> 2]!;
    for (let c = 0; c < capacity; c++) {
      const base = U32[(directory >>> 2) + c]!;
      if (base === 0) continue;
      keep(base);
      for (let r = 0; r < TABLE_CHUNK_RECORDS; r++) {
        const at = base + r * bytes;
        const w = at >>> 2;
        if ((U32[w]! & (isClass ? CLASS_IS_LIVE : METHOD_IS_LIVE)) === 0) continue;
        if (isClass) {
          keep(U32[w + (CLASS_DISPLAY >>> 2)]!);
          keep(U32[w + (CLASS_VTABLE >>> 2)]!);
          const itable = U32[w + (CLASS_ITABLE >>> 2)]!;
          keep(itable);
          for (let i = 0, n = U32[w + (CLASS_ITABLE_LENGTH >>> 2)]!; i < n; i++) keep(U32[(itable >>> 2) + 2 * i + 1]!);
          const s = U32[w + (CLASS_STATICS >>> 2)]!;
          if (s !== 0) statics(s);
        } else {
          keep(U32[w + (METHOD_CODE >>> 2)]!);
          keep(U32[w + (METHOD_HANDLERS >>> 2)]!);
        }
      }
    }
  }
}

/** The tables' roots: every table they keep, and the statics objects of live classes. */
const roots: RootSource = {
  roots(exact) {
    eachKept(exact, exact);
  },
};

/** The table memory the heap keeps now: its bytes (object headers included, each rounded to 8), live class and method records. */
export function tableMemory(): { readonly bytes: number; readonly classes: number; readonly methods: number } {
  let bytes = 0;
  eachKept((object) => {
    bytes += (OBJECT_HEADER_BYTES + 4 * U32[(object >>> 2) + 3]! + 7) & ~7;
  }, () => {});
  const live = (directoryWord: number, capacityWord: number, at: (id: number) => number, flag: number): number => {
    if (U32[directoryWord >>> 2] === 0) return 0;
    let n = 0;
    for (let id = 1, end = U32[capacityWord >>> 2]! * TABLE_CHUNK_RECORDS; id < end; id++) {
      const r = at(id);
      if (r !== 0 && (U32[r >>> 2]! & flag) !== 0) n++;
    }
    return n;
  };
  const classes = live(HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, classRecordAt, CLASS_IS_LIVE);
  const methods = live(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, methodRecordAt, METHOD_IS_LIVE);
  return { bytes, classes, methods };
}
