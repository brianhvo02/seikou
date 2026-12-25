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
 * A method made while Java runs (natives/invoke.ts syntheticMethod: a call site's, a method handle's) has id 0 until
 * a thread in the block calls it, when it is given an id and a record of its own (tableLoneMethod), so that its frame
 * can name it; no vtable or method table holds one, and a call of one is TypeScript's to make.
 *
 * All or nothing. A class's records are written whole or not at all (tableClassLinked), and the loader caches a class
 * only once they are, so every class the loader can return has a live record, and every method it declares one.
 *
 * Memory. Every table (the two directories, their chunks of records, and each record's variable parts: display,
 * vtable, interface table, each interface's method table, code, exception table, ret targets, C call parameters) is
 * an object of one internal class, the heap's table class: an int[]-like object of 32-bit words whose elements the
 * collector does not trace. Tables point to each other by payload address (the object's start plus TABLE_PAYLOAD).
 * One root source for the heap keeps them: the directories, their chunks, and the tables every live record points to,
 * with each live class's statics object. A table is allocated like a class's statics object (store.ts allocateStatics): from the heap, else from its
 * reserve, never by running a collection, so class linking can write tables wherever it happens (inside a native or
 * the interpreter's resolution); with not even the reserve left, NoRoomForTables, which the loader turns into
 * OutOfMemoryError. `codeFor` follows the same rule, and may be called wherever linking may.
 *
 * C calls. A method the C loop finishes itself in its easy cases (METHOD_C_CALL, C_CALLS below) may read the fields
 * and ids of other classes from a parameter table (METHOD_C_PARAMS): a table of the method's own JVM, written once the
 * classes it names are linked (CCall.params), shared by that JVM's methods of the same call and by no other JVM's. A
 * class id is reused once a JVM is disposed, so a table never outlives its JVM: closing the tables forgets them, and
 * the dead records no longer keep them. Until a method's table is written its number is 0 and it waits in its JVM
 * (JvmTables.waitingCCalls), tried again whenever a class of the class loader's own is linked or initialised.
 *
 * Views. The block's views (U32, I32) are read afresh after every allocation: an allocation may grow the block and
 * replace them.
 */

import { isLibraryClass } from '../boundary';
import { JClass, selectMethod, type JMethod } from '../loader';
import { wordCode } from '../interpreter';
import { I32, I8, STRESS, U32, addHeapRoots, allocate, atSafePoint, classForId, collectNow, heapGeneration, inEmergency, instanceBytes, registerClass } from '../store';
import type { RootSource } from '../collector';
import type { NativeModule } from './module';
import { checkMethodCode, type CodeVerdict } from './code-check';
import {
  CLASS_COMPONENT,
  CLASS_DEPTH,
  CLASS_DISPLAY,
  CLASS_ELEMENT_BYTES,
  CLASS_FLAGS,
  CLASS_INSTANCE_BYTES,
  CLASS_INTERFACE_METHODS,
  CLASS_IS_ARRAY,
  CLASS_IS_BOOLEAN_ARRAY,
  CLASS_IS_CHAR_ARRAY,
  CLASS_IS_INT_ARRAY,
  CLASS_IS_STRING,
  CLASS_IS_LIBRARY,
  CLASS_IS_DEAD,
  CLASS_IS_INITIALISED,
  CLASS_IS_INTERFACE,
  CLASS_IS_LIVE,
  CLASS_IS_PRIMITIVE,
  CLASS_IS_REF_ARRAY,
  CLASS_IS_ROOT,
  CLASS_ITABLE,
  CLASS_ITABLE_LENGTH,
  CLASS_MIRROR,
  CLASS_RECORD_BYTES,
  CLASS_SLOTS,
  CLASS_STATICS,
  CLASS_STRING_FIELDS,
  C_CALL_APPEND_STRING,
  C_CALL_ARRAYCOPY,
  C_CALL_GET_CLASS,
  C_CALL_BYTE_RUN,
  C_CALL_BYTES_WIDEN,
  C_PARAMS_BYTE_RUN_AT,
  C_PARAMS_BYTE_RUN_DST,
  C_PARAMS_BYTE_RUN_INDEX,
  C_PARAMS_BYTE_RUN_LIMIT,
  C_PARAMS_BYTE_RUN_MAX,
  C_PARAMS_BYTE_RUN_SRC,
  C_PARAMS_BYTE_RUN_TO_PC,
  C_PARAMS_BYTE_RUN_WORDS,
  C_PARAMS_BYTES_WIDEN_COUNT,
  C_PARAMS_BYTES_WIDEN_DST,
  C_PARAMS_BYTES_WIDEN_OFFSET,
  C_PARAMS_BYTES_WIDEN_SRC,
  C_PARAMS_BYTES_WIDEN_TO_PC,
  C_PARAMS_BYTES_WIDEN_WORDS,
  C_CALL_STRING_FROM_CHARS,
  C_CALL_STRING_LAST_INDEX_OF,
  C_CALL_UNSAFE_GET_OBJECT,
  C_CALL_UNSAFE_PUT_OBJECT,
  C_CALL_UNSAFE_CAS_OBJECT,
  C_CALL_OBJECT_HASH_CODE,
  C_CALL_INT_BITS_TO_FLOAT,
  C_CALL_FLOAT_TO_RAW_INT_BITS,
  C_CALL_CRC32_UPDATE_BYTES,
  C_CALL_PNG_UPDATE_CRC,
  C_CALL_RECTANGLE_INIT,
  C_PARAMS_RECTANGLE_INIT_CLASS,
  C_PARAMS_RECTANGLE_INIT_HEIGHT,
  C_PARAMS_RECTANGLE_INIT_WIDTH,
  C_PARAMS_RECTANGLE_INIT_WORDS,
  C_PARAMS_RECTANGLE_INIT_X,
  C_PARAMS_RECTANGLE_INIT_Y,
  C_CALL_DRAW_SPAN,
  C_CALL_FILL_RECT,
  C_PARAMS_FILL_RECT_ORIGIN_X,
  C_PARAMS_FILL_RECT_ORIGIN_Y,
  C_PARAMS_FILL_RECT_FOREGROUND,
  C_PARAMS_FILL_RECT_ALPHA_COLOR,
  C_PARAMS_FILL_RECT_DVB_COLOR,
  C_PARAMS_FILL_RECT_GET_RGB,
  C_PARAMS_FILL_RECT_GET_RGB_INDEX,
  C_PARAMS_FILL_RECT_WORDS,
  C_PARAMS_DRAW_SPAN_GRAPHICS,
  C_PARAMS_DRAW_SPAN_WIDTH,
  C_PARAMS_DRAW_SPAN_BACK_BUFFER,
  C_PARAMS_DRAW_SPAN_DIRTY,
  C_PARAMS_DRAW_SPAN_COMPOSITE,
  C_PARAMS_DRAW_SPAN_XOR_COLOR,
  C_PARAMS_DRAW_SPAN_ACTUAL_CLIP,
  C_PARAMS_DRAW_SPAN_AREA,
  C_PARAMS_DRAW_SPAN_AREA_X0,
  C_PARAMS_DRAW_SPAN_AREA_Y0,
  C_PARAMS_DRAW_SPAN_AREA_X1,
  C_PARAMS_DRAW_SPAN_AREA_Y1,
  C_PARAMS_DRAW_SPAN_ALPHA_COMPOSITE,
  C_PARAMS_DRAW_SPAN_RULE,
  C_PARAMS_DRAW_SPAN_EXTRA_ALPHA,
  C_PARAMS_DRAW_SPAN_COLOR,
  C_PARAMS_DRAW_SPAN_COLOR_VALUE,
  C_PARAMS_DRAW_SPAN_RECTANGLE,
  C_PARAMS_DRAW_SPAN_RECT_X,
  C_PARAMS_DRAW_SPAN_RECT_Y,
  C_PARAMS_DRAW_SPAN_RECT_WIDTH,
  C_PARAMS_DRAW_SPAN_RECT_HEIGHT,
  C_PARAMS_DRAW_SPAN_WORDS,
  C_CALL_DRAW_IMAGE,
  C_PARAMS_DRAW_IMAGE_GRAPHICS,
  C_PARAMS_DRAW_IMAGE_WIDTH,
  C_PARAMS_DRAW_IMAGE_BACK_BUFFER,
  C_PARAMS_DRAW_IMAGE_DIRTY,
  C_PARAMS_DRAW_IMAGE_COMPOSITE,
  C_PARAMS_DRAW_IMAGE_XOR_COLOR,
  C_PARAMS_DRAW_IMAGE_ACTUAL_CLIP,
  C_PARAMS_DRAW_IMAGE_ORIGIN_X,
  C_PARAMS_DRAW_IMAGE_ORIGIN_Y,
  C_PARAMS_DRAW_IMAGE_AREA,
  C_PARAMS_DRAW_IMAGE_AREA_X0,
  C_PARAMS_DRAW_IMAGE_AREA_Y0,
  C_PARAMS_DRAW_IMAGE_AREA_X1,
  C_PARAMS_DRAW_IMAGE_AREA_Y1,
  C_PARAMS_DRAW_IMAGE_ALPHA_COMPOSITE,
  C_PARAMS_DRAW_IMAGE_RULE,
  C_PARAMS_DRAW_IMAGE_EXTRA_ALPHA,
  C_PARAMS_DRAW_IMAGE_COLOR,
  C_PARAMS_DRAW_IMAGE_COLOR_VALUE,
  C_PARAMS_DRAW_IMAGE_RECTANGLE,
  C_PARAMS_DRAW_IMAGE_RECT_X,
  C_PARAMS_DRAW_IMAGE_RECT_Y,
  C_PARAMS_DRAW_IMAGE_RECT_WIDTH,
  C_PARAMS_DRAW_IMAGE_RECT_HEIGHT,
  C_PARAMS_DRAW_IMAGE_IMAGE,
  C_PARAMS_DRAW_IMAGE_IMAGE_WIDTH,
  C_PARAMS_DRAW_IMAGE_IMAGE_HEIGHT,
  C_PARAMS_DRAW_IMAGE_IMAGE_BACK_BUFFER,
  C_PARAMS_DRAW_IMAGE_CONSUMER,
  C_PARAMS_DRAW_IMAGE_CONSUMER_STATUS,
  C_PARAMS_DRAW_IMAGE_DVB_IMAGE,
  C_PARAMS_DRAW_IMAGE_DVB_BUFFERED,
  C_PARAMS_DRAW_IMAGE_BUFFERED_IMAGE,
  C_PARAMS_DRAW_IMAGE_BUFFERED_PEER,
  C_PARAMS_DRAW_IMAGE_WORDS,
  C_CALL_INFLATE_BYTES,
  C_PARAMS_INFLATE_BYTES_CLASS,
  C_PARAMS_INFLATE_BYTES_BUF,
  C_PARAMS_INFLATE_BYTES_OFF,
  C_PARAMS_INFLATE_BYTES_LEN,
  C_PARAMS_INFLATE_BYTES_FINISHED,
  C_PARAMS_INFLATE_BYTES_NEED_DICT,
  C_PARAMS_INFLATE_BYTES_WORDS,
  C_CALL_TABLE_SIZE_FOR,
  C_CALL_LOWER_CASE_HASH,
  C_CALL_NAME_IS_VALID,
  C_CALL_NORMALIZE,
  C_CALL_PARSE_INT,
  C_CALL_BIG_MUL_ADD,
  C_CALL_BIG_ADD_ONE,
  C_CALL_BIG_DESTRUCTIVE_MUL_ADD,
  C_CALL_B2I_BIG,
  C_CALL_SHA_COMPRESS,
  C_PARAMS_SHA_COMPRESS_CLASS,
  C_PARAMS_SHA_COMPRESS_STATE,
  C_PARAMS_SHA_COMPRESS_W,
  C_PARAMS_SHA_COMPRESS_WORDS,
  C_CALL_ARRAY_LIST_GET,
  C_PARAMS_ARRAY_LIST_GET_CLASS,
  C_PARAMS_ARRAY_LIST_GET_ELEMENT_DATA,
  C_PARAMS_ARRAY_LIST_GET_SIZE,
  C_PARAMS_ARRAY_LIST_GET_WORDS,
  C_CALL_DIRECT_GET_RGB,
  C_PARAMS_DIRECT_GET_RGB_CLASS,
  C_PARAMS_DIRECT_GET_RGB_RED_MASK,
  C_PARAMS_DIRECT_GET_RGB_GREEN_MASK,
  C_PARAMS_DIRECT_GET_RGB_BLUE_MASK,
  C_PARAMS_DIRECT_GET_RGB_ALPHA_MASK,
  C_PARAMS_DIRECT_GET_RGB_LINEAR,
  C_PARAMS_DIRECT_GET_RGB_SUPPORTS_ALPHA,
  C_PARAMS_DIRECT_GET_RGB_PREMULTIPLIED,
  C_PARAMS_DIRECT_GET_RGB_SRGB,
  C_PARAMS_DIRECT_GET_RGB_WORDS,
  C_CALL_SET_PIXELS_BYTES,
  C_CALL_SET_PIXELS_INTS,
  C_PARAMS_SET_PIXELS_BACK_BUFFER,
  C_PARAMS_SET_PIXELS_CLASS,
  C_PARAMS_SET_PIXELS_DIRECT,
  C_PARAMS_SET_PIXELS_EXIT_PC,
  C_PARAMS_SET_PIXELS_WIDTH,
  C_PARAMS_SET_PIXELS_WORDS,
  C_CALL_DIS_READ_INT,
  C_CALL_DIS_READ_UNSIGNED_SHORT,
  C_PARAMS_DIS_READ_CLASS,
  C_PARAMS_DIS_READ_IN,
  C_PARAMS_DIS_READ_STREAM,
  C_PARAMS_DIS_READ_BUF,
  C_PARAMS_DIS_READ_POS,
  C_PARAMS_DIS_READ_COUNT,
  C_PARAMS_DIS_READ_WORDS,
  C_CALL_MANIFEST_READ_LINE,
  C_PARAMS_MANIFEST_READ_LINE_CLASS,
  C_PARAMS_MANIFEST_READ_LINE_BUF,
  C_PARAMS_MANIFEST_READ_LINE_COUNT,
  C_PARAMS_MANIFEST_READ_LINE_POS,
  C_PARAMS_MANIFEST_READ_LINE_WORDS,
  C_CALL_BACK_BUFFER_CLEAR,
  C_PARAMS_BACK_BUFFER_CLEAR_CLASS,
  C_PARAMS_BACK_BUFFER_CLEAR_WIDTH,
  C_PARAMS_BACK_BUFFER_CLEAR_HEIGHT,
  C_PARAMS_BACK_BUFFER_CLEAR_BACK_BUFFER,
  C_PARAMS_BACK_BUFFER_CLEAR_WORDS,
  C_CALL_STRING_FROM_BYTES,
  C_PARAMS_STRING_FROM_BYTES_CHARS,
  C_PARAMS_STRING_FROM_BYTES_WORDS,
  C_CALL_COPY_OF_RANGE_CHARS,
  C_PARAMS_COPY_OF_RANGE_CHARS_CHARS,
  C_PARAMS_COPY_OF_RANGE_CHARS_WORDS,
  C_CALL_CLONE_ARRAY,
  C_CALL_RECTANGLE_INTERSECTION,
  C_CALL_RECTANGLE_IS_EMPTY,
  C_CALL_RECTANGLE_COPY,
  C_CALL_RECTANGLE_SET_BOUNDS_FROM,
  C_CALL_RECTANGLE_SET_BOUNDS,
  C_CALL_RECTANGLE_RESHAPE,
  C_CALL_RECTANGLE_SET_SIZE,
  C_CALL_RECTANGLE_RESIZE,
  C_PARAMS_RECTANGLE_FIELDS_CLASS,
  C_PARAMS_RECTANGLE_FIELDS_X,
  C_PARAMS_RECTANGLE_FIELDS_Y,
  C_PARAMS_RECTANGLE_FIELDS_WIDTH,
  C_PARAMS_RECTANGLE_FIELDS_HEIGHT,
  C_PARAMS_RECTANGLE_FIELDS_WORDS,
  C_PARAMS_RECTANGLE_INTERSECTION_CLASS,
  C_PARAMS_RECTANGLE_INTERSECTION_X,
  C_PARAMS_RECTANGLE_INTERSECTION_Y,
  C_PARAMS_RECTANGLE_INTERSECTION_WIDTH,
  C_PARAMS_RECTANGLE_INTERSECTION_HEIGHT,
  C_PARAMS_RECTANGLE_INTERSECTION_WORDS,
  C_CALL_HASHMAP_HASH,
  C_CALL_MATH_MAX_INT,
  C_CALL_MATH_MIN_INT,
  C_CALL_STRING_CHAR_AT,
  C_CALL_STRING_EQUALS,
  C_CALL_STRING_GET_CHARS,
  C_CALL_STRING_HASH_CODE,
  C_CALL_STRING_INDEX_OF,
  C_CALL_STRING_STARTS_WITH,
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
  HEAP_MARKS,
  HEAP_MARKS_BYTES,
  HEAP_TABLE_CLASS,
  HEAP_TOP,
  METHOD_ARG_SLOTS,
  METHOD_C_CALL,
  METHOD_C_PARAMS,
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
  METHOD_SHAPE,
  METHOD_RET_TARGETS,
  METHOD_CODE_REJECTED,
  METHOD_RETURNS_VOID,
  METHOD_RETURNS_WIDE,
  METHOD_VTABLE_INDEX,
  OBJECT_HEADER_BYTES,
  QUICK_WRONG_RETURN,
  OBJECT_LENGTH,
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
/** Tests: while above 0, the table allocations left before one fails as if the heap had no room. */
let failAfter = 0;
/** Tests: how many table allocations fail, one after another, from the `failAfter`-th. */
let failTimes = 0;

/** The process's table state, for one block of the heap (`heapGeneration`). */
interface State {
  readonly generation: number;
  /** Methods by method id (index 0 unused). */
  readonly methods: (JMethod | undefined)[];
  /** The JVM each method id belongs to. */
  readonly methodOwners: (JvmTables | undefined)[];
  /** The JVM each class id with a live record belongs to. */
  readonly classOwners: (JvmTables | undefined)[];
  readonly freeMethodIds: number[];
  /** The JVMs whose tables are open (openTables, not yet closeTables). */
  open: number;
}

let state: State | null = null;
/** The table class's id, registered once per block: kept apart from `state`, which exists only once the directories do. */
let tableClass: { readonly generation: number; readonly id: number } | null = null;

/**
 * The records one JVM keeps: what it hands the code that runs over the block (`methodById`, `classById`), and what
 * disposing it marks dead.
 */
export class JvmTables {
  /** The class ids of the JVM's classes with records. */
  readonly classIds: number[] = [];
  /** The JVM's method ids. */
  readonly methodIds: number[] = [];
  /** Whether closeTables has closed them. */
  closed = false;
  /** The class loader's own classes some C call waits for that are initialised (tableClassInitialised). */
  readonly initialisedBoot = new Set<string>();
  /**
   * The methods whose C call waits, for classes to be initialised (CCall.needs) or for its parameters (CCall.params):
   * method id to the call's number. Tried again when a class of the class loader's own is linked or initialised.
   */
  readonly waitingCCalls = new Map<number, number>();
  /** The parameter tables written for this JVM (METHOD_C_PARAMS): call number to the table's address. */
  readonly cParams = new Map<number, number>();
  /** The calls whose later parameters (CCall.later) are all in their table. */
  readonly laterDone = new Set<number>();
  /**
   * The class loader's own classes (of the boot jars, not arrays or primitives) and the arrays of primitives whose
   * records this JVM has written, by name ('[C' for char[]): what a call's parameters are found in (ParamFinder).
   */
  readonly bootClasses = new Map<string, JClass>();

  /** `native` is the module whose memory the heap lives on. */
  constructor(readonly native: NativeModule) {}

  /** The method with method id `id`, when its record is live and the method is this JVM's; undefined otherwise. */
  methodById(id: number): JMethod | undefined {
    const s = state;
    if (s === null || s.methodOwners[id] !== this) return undefined;
    const at = methodRecordAt(id);
    return at !== 0 && (U32[(at + METHOD_FLAGS) >>> 2]! & METHOD_IS_LIVE) !== 0 ? s.methods[id] : undefined;
  }

  /**
   * The method with method id `id` when the method is this JVM's, without reading its record: for an id the C loop
   * answered as a method whose record it found live (EXIT_CALL's selected method, a frame's method).
   */
  methodOfLoop(id: number): JMethod | undefined {
    const s = state;
    return s !== null && s.methodOwners[id] === this ? s.methods[id] : undefined;
  }

  /** The class with class id `id`, when its record is live and the class is this JVM's; undefined otherwise. */
  classById(id: number): JClass | undefined {
    const s = state;
    if (s === null || s.classOwners[id] !== this) return undefined;
    const at = classRecordAt(id);
    return at !== 0 && (U32[(at + CLASS_FLAGS) >>> 2]! & CLASS_IS_LIVE) !== 0 ? classForId(id) : undefined;
  }
}

/**
 * Records `cls`'s java.lang.Class object in its class record (CLASS_MIRROR), when `t` has a live record for it: the
 * monitor a synchronized static method of the class takes. Allocates nothing.
 */
export function tableMirrorMade(t: JvmTables, cls: JClass): void {
  const s = state;
  if (s === null || s.classOwners[cls.classId] !== t || cls.mirror === null) return;
  const at = classRecordAt(cls.classId);
  if (at !== 0 && (U32[(at + CLASS_FLAGS) >>> 2]! & CLASS_IS_LIVE) !== 0) U32[(at + CLASS_MIRROR) >>> 2] = cls.mirror;
}

/**
 * The method with method id `id` when its record is live and it belongs to the same virtual machine as `m` (a method
 * with a record); undefined otherwise. What a quick form's method operand may name.
 */
export function methodBeside(m: JMethod, id: number): JMethod | undefined {
  const s = state;
  if (s === null || m.id === 0) return undefined;
  return s.methodOwners[m.id]?.methodById(id);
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
 * Tests: the `n`-th table allocation from now (1 is the next) fails as if the heap and its reserve had no room, and
 * so do the `times` - 1 after it (default once); `undefined` takes it back.
 */
export function failTableAllocation(n: number | undefined, times = 1): void {
  failAfter = n ?? 0;
  failTimes = n === undefined ? 0 : times;
}

/** Whether the next table allocation finds no room, once (withTableRetry's forced first try). */
let forcedFailure = false;

/** Whether the stress mode forces the collections a mid-work allocation may make (on but for a test that turns it off). */
let forcing = true;

/**
 * Tests: whether the stress mode collects at every point in the middle of an instruction's work where one may be made
 * (withTableRetry, a thread's areas growing, a new thread), as if no room were found there; on by default. Off only
 * for a test whose checks need the heap's free lists exactly as its set-up left them.
 */
export function forceMidWorkCollections(on: boolean): void {
  forcing = on;
}

/** Whether the stress mode collects at each point a collection may be made in the middle of an instruction's work. */
export function midWorkCollectionsForced(): boolean {
  return STRESS && forcing;
}

/**
 * Runs `fn`, which writes tables; on NoRoomForTables, a collection and one more try, whose NoRoomForTables is thrown
 * on. Only on a thread (a thread's code runs: store.ts atSafePoint is false), whose JS code holds what it keeps; code
 * outside every thread (a host setting up a call) keeps what it made in nothing the collector sees, so there no room
 * is NoRoomForTables at once. With `force` (the stress mode on the C loop), the first try's first table allocation
 * finds no room, so that the collection is made whenever `fn` writes a table at all: a stress run then finds a
 * reference the caller keeps only in JS across it.
 */
export function withTableRetry<T>(force: boolean, fn: () => T): T {
  const onThread = !atSafePoint();
  forcedFailure = force && forcing && onThread;
  try {
    return fn();
  } catch (e) {
    if (!(e instanceof NoRoomForTables) || !onThread) throw e;
  } finally {
    forcedFailure = false;
  }
  collectNow();
  return fn();
}

/** Tests: the tables' counters, to show that a failed link changed none of them. */
export function tableCounters(): {
  readonly nextMethodId: number;
  readonly freeMethodIds: number;
  readonly directories: readonly number[];
} {
  const words = [HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, HEAP_TABLE_CLASS];
  return {
    nextMethodId: state?.methods.length ?? 0,
    freeMethodIds: state?.freeMethodIds.length ?? 0,
    directories: words.map((w) => U32[w >>> 2]!),
  };
}

/**
 * A new JVM's tables. Throws unless the process's heap is on `native`'s memory; makes the heap's directories and
 * registers their roots the first time a heap keeps tables. Throws NoRoomForTables, having changed nothing in the
 * block's header, when the directories find no room.
 */
export function openTables(native: NativeModule): JvmTables {
  if (I8.length === 0 || I8.buffer !== native.memory.buffer) {
    throw new Error(
      "a Jvm made with the C module needs the process's heap on the module's memory: make it first with createHeapOn(sizes, memoryBacking(native.memory)), on a memory made for heapBlockSizes(sizes), before any Jvm",
    );
  }
  ensureState().open++;
  return new JvmTables(native);
}

/**
 * The state for the heap's block now, made when the block has none yet: both directories are allocated first, and
 * only then are the header's words written and the state published, so a failure leaves no directory word set.
 */
function ensureState(): State {
  const generation = heapGeneration();
  if (state !== null && state.generation === generation) return state;
  if (tableClass === null || tableClass.generation !== generation) {
    tableClass = { generation, id: registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 4, refElements: false }) };
  }
  const chunks = initialChunks;
  const classes = table(chunks);
  const methods = table(chunks);
  const u32 = U32;
  u32[HEAP_TABLE_CLASS >>> 2] = tableClass.id;
  u32[HEAP_CLASS_DIRECTORY >>> 2] = classes;
  u32[HEAP_CLASS_DIRECTORY_CAPACITY >>> 2] = chunks;
  u32[HEAP_METHOD_DIRECTORY >>> 2] = methods;
  u32[HEAP_METHOD_DIRECTORY_CAPACITY >>> 2] = chunks;
  state = { generation, methods: [undefined], methodOwners: [undefined], classOwners: [], freeMethodIds: [], open: 0 };
  addHeapRoots(roots);
  return state;
}

/**
 * A new table of `words` 32-bit words, zeroed; its payload address, or 0 for no words (no table). From the reserve
 * when the heap is at its maximum; throws NoRoomForTables when even that has no room. Never collects.
 */
function table(words: number): number {
  if (words === 0) return 0;
  const at = tableObject(words, true);
  if (at === 0) throw new NoRoomForTables();
  keptAdded(at);
  return at;
}

/**
 * A new table object of `words` (at least 1) 32-bit words, zeroed, its payload address; 0 when there is no room (from
 * the heap, then, when `reserve`, from its reserve), or when a test's failTableAllocation says so. Never collects.
 * The caller keeps it alive through a root source of its own. Needs the heap's tables: a Jvm made with the C module.
 */
export function tableObject(words: number, reserve: boolean): number {
  // a forced failure takes the place of no other: a test's failure due on the same allocation is spent with it
  const forced = forcedFailure;
  forcedFailure = false;
  if (failAfter > 0 && --failAfter === 0) {
    if (--failTimes > 0) failAfter = 1;
    return 0;
  }
  if (forced) return 0;
  const id = tableClass!.id;
  const at = allocate(id, words, false) || (reserve ? inEmergency(() => allocate(id, words, false)) : 0);
  return at === 0 ? 0 : at + TABLE_PAYLOAD;
}

/** Writes `values` into the table at `at` (allocated for them). */
function fill(at: number, values: readonly number[]): void {
  const u32 = U32;
  for (let i = 0; i < values.length; i++) u32[(at >>> 2) + i] = values[i]!;
}

/**
 * The address of record `id` (of `bytes` each) through the directory whose address and capacity are the header words
 * at `directoryWord` and `capacityWord`, as tables.h computes it; 0 when it has no place.
 */
function recordAt(directoryWord: number, capacityWord: number, bytes: number, id: number): number {
  const directory = U32[directoryWord >>> 2]!;
  const chunk = id >>> TABLE_CHUNK_SHIFT;
  if (directory === 0 || chunk >= U32[capacityWord >>> 2]!) return 0;
  const base = U32[(directory >>> 2) + chunk]!;
  return base === 0 ? 0 : base + (id & TABLE_CHUNK_MASK) * bytes;
}

/** The address of class id `id`'s record; 0 when the tables have no place for it. */
export function classRecordAt(id: number): number {
  return recordAt(HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, CLASS_RECORD_BYTES, id);
}

/** The address of method id `id`'s record; 0 when the tables have no place for it. */
export function methodRecordAt(id: number): number {
  return recordAt(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, METHOD_RECORD_BYTES, id);
}

/** What a directory needs for some ids: a larger directory's capacity (0: none) and the chunks it lacks. */
interface Places {
  readonly directoryWord: number;
  readonly capacityWord: number;
  readonly grownCapacity: number;
  readonly chunks: readonly number[];
  readonly chunkWords: number;
}

/** The directory growth and the chunks that `ids` need in the directory at `directoryWord`. */
function placesFor(directoryWord: number, capacityWord: number, bytes: number, ids: Iterable<number>): Places {
  const directory = U32[directoryWord >>> 2]!;
  const capacity = U32[capacityWord >>> 2]!;
  let highest = -1;
  const missing = new Set<number>();
  for (const id of ids) {
    const chunk = id >>> TABLE_CHUNK_SHIFT;
    if (chunk > highest) highest = chunk;
    if (chunk >= capacity || U32[(directory >>> 2) + chunk] === 0) missing.add(chunk);
  }
  return {
    directoryWord,
    capacityWord,
    grownCapacity: highest >= capacity ? Math.max(2 * capacity, highest + 1) : 0,
    chunks: [...missing],
    chunkWords: (TABLE_CHUNK_RECORDS * bytes) >>> 2,
  };
}

/** The tables `places` needs, allocated and not yet entered anywhere. */
function allocatePlaces(places: Places): { readonly directory: number; readonly chunks: readonly number[] } {
  const directory = places.grownCapacity > 0 ? table(places.grownCapacity) : 0;
  return { directory, chunks: places.chunks.map(() => table(places.chunkWords)) };
}

/** Enters what `allocatePlaces` made: the larger directory (the old one's words copied, then swapped in) and the chunks. */
function enterPlaces(places: Places, made: { readonly directory: number; readonly chunks: readonly number[] }): void {
  const u32 = U32;
  if (made.directory !== 0) {
    const old = u32[places.directoryWord >>> 2]!;
    u32.copyWithin(made.directory >>> 2, old >>> 2, (old >>> 2) + u32[places.capacityWord >>> 2]!);
    u32[places.directoryWord >>> 2] = made.directory;
    u32[places.capacityWord >>> 2] = places.grownCapacity;
  }
  const directory = u32[places.directoryWord >>> 2]!;
  places.chunks.forEach((chunk, i) => void (u32[(directory >>> 2) + chunk] = made.chunks[i]!));
  // a directory replaced leaves the old one to go: the kept list is read afresh (new chunks it has already)
  if (made.directory !== 0) keptChanged();
}

/** Throws unless `at` is inside the block's objects: a record or table is never written over the header or bitmaps. */
function checkPlace(at: number): void {
  if (!(at >= U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]! && at < U32[HEAP_TOP >>> 2]!)) {
    throw new Error(`a table record at ${at} would lie outside the block's objects`);
  }
}

/**
 * Writes a record of `bytes` at `at`: zeros, then `words` (pairs of record offset and value). The tables it names were
 * told to the kept list when they were made (table); a caller that names another object (a class's statics), or that
 * ends a record, tells the list itself (keptObject, keptChanged).
 */
function writeRecord(at: number, bytes: number, words: readonly number[]): void {
  checkPlace(at);
  const u32 = U32;
  u32.fill(0, at >>> 2, (at + bytes) >>> 2);
  for (let i = 0; i < words.length; i += 2) u32[(at + words[i]!) >>> 2] = words[i + 1]!;
}

/** Whether a method is one invokeinterface can name: an interface's method that is not static, private or an initialiser. */
const isInterfaceMethod = (m: JMethod): boolean => !m.isStatic && (m.access & 0x0002) === 0 && m.name !== '<clinit>' && m.name !== '<init>';

/** An interface's methods invokeinterface can name, in its slot order (the order it declares them in). */
function interfaceMethods(i: JClass): JMethod[] {
  const list: JMethod[] = [];
  for (const m of i.methods.values()) if (isInterfaceMethod(m)) list.push(m);
  return list;
}

/** A method's flag word. */
function methodFlags(m: JMethod): number {
  let flags = METHOD_IS_LIVE;
  if (m.isStatic) flags |= METHOD_IS_STATIC;
  if (m.isNative) flags |= METHOD_IS_NATIVE;
  if (m.isSynchronized) flags |= METHOD_IS_SYNCHRONIZED;
  if (m.isAbstract) flags |= METHOD_IS_ABSTRACT;
  if (m.intrinsic !== undefined) flags |= METHOD_HAS_INTRINSIC;
  if (m.returnType === 'J' || m.returnType === 'D') flags |= METHOD_RETURNS_WIDE;
  if (m.returnType === 'V') flags |= METHOD_RETURNS_VOID;
  return flags;
}

/**
 * Writes the records of a class just made (by the loader, for a JVM with tables): an id and a record for each method
 * it declares, then its own record. The superclass, interfaces and component class have theirs already.
 *
 * All or nothing: the method ids are chosen without being taken, every table, chunk and larger directory the records
 * need is allocated, and only then is anything entered. NoRoomForTables during the allocations leaves every id,
 * record, directory and the class untouched (what was allocated is entered nowhere, and the collector frees it).
 */
export function tableClassLinked(t: JvmTables, cls: JClass): void {
  const s = state!;
  // the ids the methods will take: the free ones first, from the end of the list, then new ones
  const methods = [...cls.methods.values()];
  const free = s.freeMethodIds;
  const ids = new Map<JMethod, number>();
  let next = s.methods.length;
  methods.forEach((m, k) => ids.set(m, k < free.length ? free[free.length - 1 - k]! : next++));
  const idOf = (m: JMethod): number => ids.get(m) ?? m.id;

  const supers: number[] = [];
  for (let c = cls.superClass; c !== null; c = c.superClass) supers.unshift(c.classId);
  const displayWords = [...supers, cls.classId];
  const vtableWords = cls.vtable.map(idOf);
  const interfaces = [...cls.allInterfaces()].sort((a, b) => a.classId - b.classId);
  // an interface or a primitive class is never a receiver: no method tables
  const receiver = !cls.isInterface && !cls.isPrimitive;
  const methodTables = interfaces.map((i) => (receiver ? interfaceMethods(i).map((m) => { const sel = selectMethod(cls, m); return sel === null ? 0 : idOf(sel); }) : []));
  const methodPlaces = placesFor(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, METHOD_RECORD_BYTES, ids.values());
  const classPlaces = placesFor(HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, CLASS_RECORD_BYTES, [cls.classId]);

  // every allocation, before anything is entered
  const display = table(displayWords.length);
  const vtable = table(vtableWords.length);
  const itable = table(2 * interfaces.length);
  const tables = methodTables.map((words) => table(words.length));
  const madeMethods = allocatePlaces(methodPlaces);
  const madeClass = allocatePlaces(classPlaces);

  // nothing below allocates or throws for want of room
  fill(display, displayWords);
  fill(vtable, vtableWords);
  fill(itable, interfaces.flatMap((i, k) => [i.classId, tables[k]!]));
  tables.forEach((at, k) => fill(at, methodTables[k]!));
  enterPlaces(methodPlaces, madeMethods);
  enterPlaces(classPlaces, madeClass);
  free.length = Math.max(0, free.length - methods.length);

  let slot = 0;
  for (const m of methods) {
    const id = ids.get(m)!;
    s.methods[id] = m;
    s.methodOwners[id] = t;
    m.id = id;
    t.methodIds.push(id);
    const ifaceSlot = cls.isInterface && isInterfaceMethod(m) ? slot++ : -1;
    writeMethodRecord(t, id, m, ifaceSlot);
  }

  const array = cls.componentType !== null;
  let flags = CLASS_IS_LIVE;
  if (cls.isInterface) flags |= CLASS_IS_INTERFACE;
  if (array) flags |= CLASS_IS_ARRAY;
  if (cls.state === 'initialized') flags |= CLASS_IS_INITIALISED;
  if (cls.isPrimitive) flags |= CLASS_IS_PRIMITIVE;
  if (cls.name === 'java/lang/Object' && cls.fromBootJars) flags |= CLASS_IS_ROOT;
  if (array && !cls.componentType.isPrimitive) flags |= CLASS_IS_REF_ARRAY;
  if (array && cls.componentType.isPrimitive && cls.componentType.descriptor === 'Z') flags |= CLASS_IS_BOOLEAN_ARRAY;
  if (array && cls.componentType.isPrimitive && cls.componentType.descriptor === 'C') flags |= CLASS_IS_CHAR_ARRAY;
  if (array && cls.componentType.isPrimitive && cls.componentType.descriptor === 'I') flags |= CLASS_IS_INT_ARRAY;
  const stringFields = stringFieldsOf(cls);
  if (stringFields !== 0 && cls.name === 'java/lang/String') flags |= CLASS_IS_STRING;
  if (!array && !cls.isPrimitive && isLibraryClass(cls)) flags |= CLASS_IS_LIBRARY;
  writeRecord(classRecordAt(cls.classId), CLASS_RECORD_BYTES, [
    CLASS_FLAGS, flags,
    CLASS_SUPER, cls.superClass?.classId ?? 0,
    CLASS_DEPTH, supers.length,
    CLASS_DISPLAY, display,
    CLASS_SLOTS, array ? 0 : cls.instanceFields.length,
    CLASS_ELEMENT_BYTES, cls.elementBytes,
    CLASS_COMPONENT, cls.componentType?.classId ?? 0,
    CLASS_STATICS, cls.statics,
    CLASS_VTABLE, vtable,
    CLASS_VTABLE_LENGTH, vtableWords.length,
    CLASS_ITABLE, itable,
    CLASS_ITABLE_LENGTH, interfaces.length,
    CLASS_INTERFACE_METHODS, cls.isInterface ? slot : 0,
    // what the heap allocates an instance with (store.ts), for a class that has instances of its own shape
    CLASS_INSTANCE_BYTES, !array && !cls.isInterface && !cls.isPrimitive ? instanceBytes(cls.classId) : 0,
    CLASS_MIRROR, cls.mirror ?? 0,
    CLASS_STRING_FIELDS, stringFields,
  ]);
  if (cls.statics !== 0) keptObject(cls.statics);
  s.classOwners[cls.classId] = t;
  t.classIds.push(cls.classId);
  // the class loader's own classes, and the arrays of primitives (whose ids some calls' parameters name)
  if ((cls.fromBootJars && cls.loader === null && !array && !cls.isPrimitive) || (array && cls.componentType!.isPrimitive)) {
    t.bootClasses.set(cls.name, cls);
    // a call waiting for this class's fields or id may have them now
    retryWaitingCCalls(t);
  }
}

/** Writes method `m`'s record, id `id`, whose place exists: `ifaceSlot` its slot among its interface's methods, else -1. */
function writeMethodRecord(t: JvmTables, id: number, m: JMethod, ifaceSlot: number): void {
  const code = m.code;
  const call = cCallOf(m, t);
  writeRecord(methodRecordAt(id), METHOD_RECORD_BYTES, [
    METHOD_FLAGS, methodFlags(m),
    METHOD_CLASS, m.cls.classId,
    METHOD_CODE_LENGTH, code?.code.length ?? 0,
    METHOD_MAX_LOCALS, code?.maxLocals ?? 0,
    METHOD_ARG_SLOTS, m.argSlots,
    // as the interpreter sizes a frame: its locals, at least its arguments, then its operand stack
    METHOD_FRAME_SLOTS, code ? Math.max(code.maxLocals, m.argSlots) + code.maxStack : 0,
    METHOD_VTABLE_INDEX, m.vtableIndex,
    METHOD_INTERFACE, ifaceSlot >= 0 ? m.cls.classId : 0,
    METHOD_INTERFACE_SLOT, ifaceSlot,
    METHOD_SHAPE, methodShape(m),
    METHOD_C_CALL, call,
    // only a table already written for the JVM: none is allocated here (a call waiting for one gets it in retryWaitingCCalls)
    METHOD_C_PARAMS, call === 0 ? 0 : (t.cParams.get(call) ?? 0),
  ]);
}

/**
 * What a call's parameters are resolved against: the class loader's own classes whose records the method's JVM has
 * written (JvmTables.bootClasses). Each answers undefined (or false) for a class not linked yet.
 */
export interface ParamFinder {
  /**
   * The byte offset in an instance of `className`'s instance field `name` of descriptor `desc` (OBJECT_HEADER_BYTES
   * plus 8 bytes a slot, as object.ts addresses a field); undefined when the class is not linked yet or has no such
   * instance field.
   */
  field(className: string, name: string, desc: string): number | undefined;
  /** The method id and vtable index of `className`'s own method `key` (name and descriptor); undefined when the class is not linked yet or declares none. */
  method(className: string, key: string): { id: number; vtableIndex: number } | undefined;
  /** The class id of `className` in the JVM; undefined when it is not linked yet. */
  classId(className: string): number | undefined;
  /** Whether `className` is linked and initialised (its static initialiser has run). */
  initialised(className: string): boolean;
}

/** What a C call stands beside: its number, whether it is a native (else an intrinsic), and the boot classes it waits for. */
interface CCall {
  readonly n: number;
  readonly native: boolean;
  /**
   * For the twin of a loop hook, not of a call: the pc of the hooked goto. The method is then neither native nor has an
   * intrinsic, and gets the number only while that hook is its one loop hook (the class library's bytecode is the one
   * the hook was written for); the C loop asks the twin at the goto.
   */
  readonly hook?: number;
  /** The class loader's own classes that must be initialised first (the intrinsic declines until they are). */
  readonly needs?: readonly string[];
  /**
   * The call's parameters (words 1 onwards of its parameter table, METHOD_C_PARAMS), in the order layout.json's
   * C_PARAMS_<CALL>_ indexes give, resolved in the method's JVM; undefined while any of them cannot be (the method then
   * keeps number 0 and waits).
   */
  readonly params?: (find: ParamFinder) => readonly number[] | undefined;
  /**
   * Parameters the call does not wait for (index and value, undefined while the class is not linked): 0 in the table
   * until then, written into it when a class links (fillLaterParams).
   */
  readonly later?: (find: ParamFinder) => readonly (readonly [number, number | undefined])[];
}

/**
 * The parameters of a call from `values` (index from layout.json's C_PARAMS_ entries to its value): the words from 1
 * to `words` - 1 in index order; undefined when any is undefined.
 */
function paramWords(words: number, values: ReadonlyMap<number, number | undefined>): readonly number[] | undefined {
  const out: number[] = [];
  for (let i = 1; i < words; i++) {
    const v = values.get(i);
    if (v === undefined) return undefined;
    out.push(v);
  }
  return out;
}

const RECTANGLE = 'java/awt/Rectangle';

/** C_CALL_RECTANGLE_INIT's parameters: java/awt/Rectangle's four int fields and its class id. */
const rectangleParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_RECTANGLE_INIT_WORDS, new Map([
    [C_PARAMS_RECTANGLE_INIT_X, f.field(RECTANGLE, 'x', 'I')],
    [C_PARAMS_RECTANGLE_INIT_Y, f.field(RECTANGLE, 'y', 'I')],
    [C_PARAMS_RECTANGLE_INIT_WIDTH, f.field(RECTANGLE, 'width', 'I')],
    [C_PARAMS_RECTANGLE_INIT_HEIGHT, f.field(RECTANGLE, 'height', 'I')],
    [C_PARAMS_RECTANGLE_INIT_CLASS, f.classId(RECTANGLE)],
  ]));

const GRAPHICS = 'java/awt/BDGraphicsBase';
const AREA = 'java/awt/Area';
const ALPHA_COMPOSITE = 'java/awt/AlphaComposite';
const COLOR = 'java/awt/Color';

/**
 * C_CALL_DRAW_SPAN's parameters: the fields drawSpanN's intrinsic reads of BDGraphicsBase, its dirty Area, its
 * AlphaComposite, its XOR Color and its clip Rectangle, and the class ids of those five classes.
 */
const drawSpanParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_DRAW_SPAN_WORDS, new Map([
    [C_PARAMS_DRAW_SPAN_GRAPHICS, f.classId(GRAPHICS)],
    [C_PARAMS_DRAW_SPAN_WIDTH, f.field(GRAPHICS, 'width', 'I')],
    [C_PARAMS_DRAW_SPAN_BACK_BUFFER, f.field(GRAPHICS, 'backBuffer', '[I')],
    [C_PARAMS_DRAW_SPAN_DIRTY, f.field(GRAPHICS, 'dirty', `L${AREA};`)],
    [C_PARAMS_DRAW_SPAN_COMPOSITE, f.field(GRAPHICS, 'composite', `L${ALPHA_COMPOSITE};`)],
    [C_PARAMS_DRAW_SPAN_XOR_COLOR, f.field(GRAPHICS, 'xorColor', `L${COLOR};`)],
    [C_PARAMS_DRAW_SPAN_ACTUAL_CLIP, f.field(GRAPHICS, 'actualClip', `L${RECTANGLE};`)],
    [C_PARAMS_DRAW_SPAN_AREA, f.classId(AREA)],
    [C_PARAMS_DRAW_SPAN_AREA_X0, f.field(AREA, 'x0', 'I')],
    [C_PARAMS_DRAW_SPAN_AREA_Y0, f.field(AREA, 'y0', 'I')],
    [C_PARAMS_DRAW_SPAN_AREA_X1, f.field(AREA, 'x1', 'I')],
    [C_PARAMS_DRAW_SPAN_AREA_Y1, f.field(AREA, 'y1', 'I')],
    [C_PARAMS_DRAW_SPAN_ALPHA_COMPOSITE, f.classId(ALPHA_COMPOSITE)],
    [C_PARAMS_DRAW_SPAN_RULE, f.field(ALPHA_COMPOSITE, 'rule', 'I')],
    [C_PARAMS_DRAW_SPAN_EXTRA_ALPHA, f.field(ALPHA_COMPOSITE, 'extraAlpha', 'F')],
    [C_PARAMS_DRAW_SPAN_COLOR, f.classId(COLOR)],
    [C_PARAMS_DRAW_SPAN_COLOR_VALUE, f.field(COLOR, 'value', 'I')],
    [C_PARAMS_DRAW_SPAN_RECTANGLE, f.classId(RECTANGLE)],
    [C_PARAMS_DRAW_SPAN_RECT_X, f.field(RECTANGLE, 'x', 'I')],
    [C_PARAMS_DRAW_SPAN_RECT_Y, f.field(RECTANGLE, 'y', 'I')],
    [C_PARAMS_DRAW_SPAN_RECT_WIDTH, f.field(RECTANGLE, 'width', 'I')],
    [C_PARAMS_DRAW_SPAN_RECT_HEIGHT, f.field(RECTANGLE, 'height', 'I')],
  ]));

/** C_CALL_FILL_RECT's parameters: drawSpanN's, then BDGraphicsBase's originX, originY and foreground. */
const fillRectParams = (f: ParamFinder): readonly number[] | undefined => {
  const span = drawSpanParams(f);
  const more = [f.field(GRAPHICS, 'originX', 'I'), f.field(GRAPHICS, 'originY', 'I'), f.field(GRAPHICS, 'foreground', `L${COLOR};`)];
  if (span === undefined || more.some((v) => v === undefined) || span.length + more.length + 1 !== C_PARAMS_FILL_RECT_ALPHA_COLOR) return undefined;
  void [C_PARAMS_FILL_RECT_ORIGIN_X, C_PARAMS_FILL_RECT_ORIGIN_Y, C_PARAMS_FILL_RECT_FOREGROUND, C_PARAMS_FILL_RECT_WORDS];
  const rgb = f.method(COLOR, 'getRGB()I');
  if (rgb === undefined || rgb.vtableIndex < 0) return undefined;
  void [C_PARAMS_FILL_RECT_GET_RGB, C_PARAMS_FILL_RECT_GET_RGB_INDEX];
  return [...span, ...(more as number[]), ...fillRectLater(f).map(([, v]) => v ?? 0), rgb.id, rgb.vtableIndex];
};

/** C_CALL_FILL_RECT's parameters it does not wait for: the ids of libbluray's two Color subclasses, once each is linked. */
const fillRectLater = (f: ParamFinder): readonly (readonly [number, number | undefined])[] => [
  [C_PARAMS_FILL_RECT_ALPHA_COLOR, f.classId('javax/tv/graphics/AlphaColor')],
  [C_PARAMS_FILL_RECT_DVB_COLOR, f.classId('org/dvb/ui/DVBColor')],
];

const IMAGE = 'java/awt/BDImage';
const IMAGE_CONSUMER = 'java/awt/BDImageConsumer';

/**
 * C_CALL_DRAW_IMAGE's parameters: drawSpanN's (the graphics object's fields with its originX and originY, its dirty
 * Area's, AlphaComposite's, XOR Color's and clip Rectangle's, and their class ids), then BDImage's width, height and
 * backBuffer, BDImageConsumer's status, and those two classes' ids.
 */
const drawImageParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_DRAW_IMAGE_WORDS, new Map([
    [C_PARAMS_DRAW_IMAGE_GRAPHICS, f.classId(GRAPHICS)],
    [C_PARAMS_DRAW_IMAGE_WIDTH, f.field(GRAPHICS, 'width', 'I')],
    [C_PARAMS_DRAW_IMAGE_BACK_BUFFER, f.field(GRAPHICS, 'backBuffer', '[I')],
    [C_PARAMS_DRAW_IMAGE_DIRTY, f.field(GRAPHICS, 'dirty', `L${AREA};`)],
    [C_PARAMS_DRAW_IMAGE_COMPOSITE, f.field(GRAPHICS, 'composite', `L${ALPHA_COMPOSITE};`)],
    [C_PARAMS_DRAW_IMAGE_XOR_COLOR, f.field(GRAPHICS, 'xorColor', `L${COLOR};`)],
    [C_PARAMS_DRAW_IMAGE_ACTUAL_CLIP, f.field(GRAPHICS, 'actualClip', `L${RECTANGLE};`)],
    [C_PARAMS_DRAW_IMAGE_ORIGIN_X, f.field(GRAPHICS, 'originX', 'I')],
    [C_PARAMS_DRAW_IMAGE_ORIGIN_Y, f.field(GRAPHICS, 'originY', 'I')],
    [C_PARAMS_DRAW_IMAGE_AREA, f.classId(AREA)],
    [C_PARAMS_DRAW_IMAGE_AREA_X0, f.field(AREA, 'x0', 'I')],
    [C_PARAMS_DRAW_IMAGE_AREA_Y0, f.field(AREA, 'y0', 'I')],
    [C_PARAMS_DRAW_IMAGE_AREA_X1, f.field(AREA, 'x1', 'I')],
    [C_PARAMS_DRAW_IMAGE_AREA_Y1, f.field(AREA, 'y1', 'I')],
    [C_PARAMS_DRAW_IMAGE_ALPHA_COMPOSITE, f.classId(ALPHA_COMPOSITE)],
    [C_PARAMS_DRAW_IMAGE_RULE, f.field(ALPHA_COMPOSITE, 'rule', 'I')],
    [C_PARAMS_DRAW_IMAGE_EXTRA_ALPHA, f.field(ALPHA_COMPOSITE, 'extraAlpha', 'F')],
    [C_PARAMS_DRAW_IMAGE_COLOR, f.classId(COLOR)],
    [C_PARAMS_DRAW_IMAGE_COLOR_VALUE, f.field(COLOR, 'value', 'I')],
    [C_PARAMS_DRAW_IMAGE_RECTANGLE, f.classId(RECTANGLE)],
    [C_PARAMS_DRAW_IMAGE_RECT_X, f.field(RECTANGLE, 'x', 'I')],
    [C_PARAMS_DRAW_IMAGE_RECT_Y, f.field(RECTANGLE, 'y', 'I')],
    [C_PARAMS_DRAW_IMAGE_RECT_WIDTH, f.field(RECTANGLE, 'width', 'I')],
    [C_PARAMS_DRAW_IMAGE_RECT_HEIGHT, f.field(RECTANGLE, 'height', 'I')],
    [C_PARAMS_DRAW_IMAGE_IMAGE, f.classId(IMAGE)],
    [C_PARAMS_DRAW_IMAGE_IMAGE_WIDTH, f.field(IMAGE, 'width', 'I')],
    [C_PARAMS_DRAW_IMAGE_IMAGE_HEIGHT, f.field(IMAGE, 'height', 'I')],
    [C_PARAMS_DRAW_IMAGE_IMAGE_BACK_BUFFER, f.field(IMAGE, 'backBuffer', '[I')],
    [C_PARAMS_DRAW_IMAGE_CONSUMER, f.classId(IMAGE_CONSUMER)],
    [C_PARAMS_DRAW_IMAGE_CONSUMER_STATUS, f.field(IMAGE_CONSUMER, 'status', 'I')],
    ...drawImageLater(f).map(([i, v]) => [i, v ?? 0] as const),
  ]));

const DVB_IMAGE = 'org/dvb/ui/DVBBufferedImage';
const BUFFERED_IMAGE = 'java/awt/image/BufferedImage';

/**
 * C_CALL_DRAW_IMAGE's parameters for the buffered images it draws through their peers: each class's id and its field's
 * offset, both undefined (0 in the table) until the class is linked. The call does not wait for them: a disc that
 * never makes such an image never links them.
 */
const drawImageLater = (f: ParamFinder): readonly (readonly [number, number | undefined])[] => {
  const dvb = f.field(DVB_IMAGE, 'bufferedImage', `L${BUFFERED_IMAGE};`);
  const peer = f.field(BUFFERED_IMAGE, 'peer', 'Lsun/awt/image/BufferedImagePeer;');
  return [
    [C_PARAMS_DRAW_IMAGE_DVB_IMAGE, dvb === undefined ? undefined : f.classId(DVB_IMAGE)],
    [C_PARAMS_DRAW_IMAGE_DVB_BUFFERED, dvb],
    [C_PARAMS_DRAW_IMAGE_BUFFERED_IMAGE, peer === undefined ? undefined : f.classId(BUFFERED_IMAGE)],
    [C_PARAMS_DRAW_IMAGE_BUFFERED_PEER, peer],
  ];
};

const INFLATER = 'java/util/zip/Inflater';

/**
 * C_CALL_INFLATE_BYTES's parameters: Inflater's class id (the receiver's class must be assignable to it, and its
 * streams are entered under it in the inflaters' table) and the fields inflateBytes reads and writes.
 */
const inflateParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_INFLATE_BYTES_WORDS, new Map([
    [C_PARAMS_INFLATE_BYTES_CLASS, f.classId(INFLATER)],
    [C_PARAMS_INFLATE_BYTES_BUF, f.field(INFLATER, 'buf', '[B')],
    [C_PARAMS_INFLATE_BYTES_OFF, f.field(INFLATER, 'off', 'I')],
    [C_PARAMS_INFLATE_BYTES_LEN, f.field(INFLATER, 'len', 'I')],
    [C_PARAMS_INFLATE_BYTES_FINISHED, f.field(INFLATER, 'finished', 'Z')],
    [C_PARAMS_INFLATE_BYTES_NEED_DICT, f.field(INFLATER, 'needDict', 'Z')],
  ]));

const SHA = 'sun/security/provider/SHA';

/** C_CALL_SHA_COMPRESS's parameters: SHA's class id (the receiver's class exactly) and the offsets of its state and W. */
const shaParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_SHA_COMPRESS_WORDS, new Map([
    [C_PARAMS_SHA_COMPRESS_CLASS, f.classId(SHA)],
    [C_PARAMS_SHA_COMPRESS_STATE, f.field(SHA, 'state', '[I')],
    [C_PARAMS_SHA_COMPRESS_W, f.field(SHA, 'W', '[I')],
  ]));

const ARRAY_LIST = 'java/util/ArrayList';

/** C_CALL_ARRAY_LIST_GET's parameters: ArrayList's class id (the receiver's class exactly) and its elementData and size. */
const arrayListParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_ARRAY_LIST_GET_WORDS, new Map([
    [C_PARAMS_ARRAY_LIST_GET_CLASS, f.classId(ARRAY_LIST)],
    [C_PARAMS_ARRAY_LIST_GET_ELEMENT_DATA, f.field(ARRAY_LIST, 'elementData', '[Ljava/lang/Object;')],
    [C_PARAMS_ARRAY_LIST_GET_SIZE, f.field(ARRAY_LIST, 'size', 'I')],
  ]));

const DIRECT_COLOR_MODEL = 'java/awt/image/DirectColorModel';

/**
 * C_CALL_DIRECT_GET_RGB's parameters: DirectColorModel's class id (the receiver's class exactly), its four masks and
 * is_LinearRGB, and the supportsAlpha, isAlphaPremultiplied and is_sRGB it inherits from ColorModel.
 */
const directRgbParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_DIRECT_GET_RGB_WORDS, new Map([
    [C_PARAMS_DIRECT_GET_RGB_CLASS, f.classId(DIRECT_COLOR_MODEL)],
    [C_PARAMS_DIRECT_GET_RGB_RED_MASK, f.field(DIRECT_COLOR_MODEL, 'red_mask', 'I')],
    [C_PARAMS_DIRECT_GET_RGB_GREEN_MASK, f.field(DIRECT_COLOR_MODEL, 'green_mask', 'I')],
    [C_PARAMS_DIRECT_GET_RGB_BLUE_MASK, f.field(DIRECT_COLOR_MODEL, 'blue_mask', 'I')],
    [C_PARAMS_DIRECT_GET_RGB_ALPHA_MASK, f.field(DIRECT_COLOR_MODEL, 'alpha_mask', 'I')],
    [C_PARAMS_DIRECT_GET_RGB_LINEAR, f.field(DIRECT_COLOR_MODEL, 'is_LinearRGB', 'Z')],
    [C_PARAMS_DIRECT_GET_RGB_SUPPORTS_ALPHA, f.field(DIRECT_COLOR_MODEL, 'supportsAlpha', 'Z')],
    [C_PARAMS_DIRECT_GET_RGB_PREMULTIPLIED, f.field(DIRECT_COLOR_MODEL, 'isAlphaPremultiplied', 'Z')],
    [C_PARAMS_DIRECT_GET_RGB_SRGB, f.field(DIRECT_COLOR_MODEL, 'is_sRGB', 'Z')],
  ]));

/**
 * The parameters of C_CALL_SET_PIXELS_INTS and C_CALL_SET_PIXELS_BYTES, for the overload whose copy loops end at
 * `exitPc`: that pc, BDImageConsumer's class id (the receiver's class exactly) and the width and backBuffer it
 * inherits, then C_CALL_DIRECT_GET_RGB's own parameters, moved up by C_PARAMS_SET_PIXELS_DIRECT.
 */
const setPixelsParams = (exitPc: number) => (f: ParamFinder): readonly number[] | undefined => {
  const direct = directRgbParams(f);
  if (direct === undefined) return undefined;
  return paramWords(C_PARAMS_SET_PIXELS_WORDS, new Map<number, number | undefined>([
    [C_PARAMS_SET_PIXELS_EXIT_PC, exitPc],
    [C_PARAMS_SET_PIXELS_CLASS, f.classId(IMAGE_CONSUMER)],
    [C_PARAMS_SET_PIXELS_WIDTH, f.field(IMAGE_CONSUMER, 'width', 'I')],
    [C_PARAMS_SET_PIXELS_BACK_BUFFER, f.field(IMAGE_CONSUMER, 'backBuffer', '[I')],
    ...direct.map((v, k): [number, number] => [C_PARAMS_SET_PIXELS_DIRECT + 1 + k, v]),
  ]));
};

/**
 * C_CALL_BYTE_RUN's parameters: the locals of the one loop it is tabled for and the pc after it. They are numbers of
 * the class library's bytecode, the same in every virtual machine, and say nothing else of the method.
 */
const byteRunParams = (o: { to: number; src: number; dst: number; index: number; at: number; limit: number; max: number }) => (): readonly number[] | undefined =>
  paramWords(C_PARAMS_BYTE_RUN_WORDS, new Map([
    [C_PARAMS_BYTE_RUN_TO_PC, o.to],
    [C_PARAMS_BYTE_RUN_SRC, o.src],
    [C_PARAMS_BYTE_RUN_DST, o.dst],
    [C_PARAMS_BYTE_RUN_INDEX, o.index],
    [C_PARAMS_BYTE_RUN_AT, o.at],
    [C_PARAMS_BYTE_RUN_LIMIT, o.limit],
    [C_PARAMS_BYTE_RUN_MAX, o.max],
  ]));

/** C_CALL_BYTES_WIDEN's parameters, as byteRunParams: the locals of the one loop it is tabled for and the pc after it. */
const bytesWidenParams = (o: { to: number; src: number; dst: number; count: number; offset: number }) => (): readonly number[] | undefined =>
  paramWords(C_PARAMS_BYTES_WIDEN_WORDS, new Map([
    [C_PARAMS_BYTES_WIDEN_TO_PC, o.to],
    [C_PARAMS_BYTES_WIDEN_SRC, o.src],
    [C_PARAMS_BYTES_WIDEN_DST, o.dst],
    [C_PARAMS_BYTES_WIDEN_COUNT, o.count],
    [C_PARAMS_BYTES_WIDEN_OFFSET, o.offset],
  ]));

const DATA_INPUT = 'java/io/DataInputStream';
const BYTE_STREAM = 'java/io/ByteArrayInputStream';

/**
 * C_CALL_DIS_READ_INT's and C_CALL_DIS_READ_UNSIGNED_SHORT's parameters (each number its own table): DataInputStream's
 * class id (the receiver's class exactly), the in it inherits from FilterInputStream, ByteArrayInputStream's class id
 * (in's class exactly) and its buf, pos and count. They wait for ByteArrayInputStream to be linked.
 */
const dataInputParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_DIS_READ_WORDS, new Map([
    [C_PARAMS_DIS_READ_CLASS, f.classId(DATA_INPUT)],
    [C_PARAMS_DIS_READ_IN, f.field(DATA_INPUT, 'in', 'Ljava/io/InputStream;')],
    [C_PARAMS_DIS_READ_STREAM, f.classId(BYTE_STREAM)],
    [C_PARAMS_DIS_READ_BUF, f.field(BYTE_STREAM, 'buf', '[B')],
    [C_PARAMS_DIS_READ_POS, f.field(BYTE_STREAM, 'pos', 'I')],
    [C_PARAMS_DIS_READ_COUNT, f.field(BYTE_STREAM, 'count', 'I')],
  ]));

const MANIFEST_STREAM = 'java/util/jar/Manifest$FastInputStream';

/** C_CALL_MANIFEST_READ_LINE's parameters: Manifest$FastInputStream's class id (the receiver's class exactly), its buf, count and pos. */
const readLineParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_MANIFEST_READ_LINE_WORDS, new Map([
    [C_PARAMS_MANIFEST_READ_LINE_CLASS, f.classId(MANIFEST_STREAM)],
    [C_PARAMS_MANIFEST_READ_LINE_BUF, f.field(MANIFEST_STREAM, 'buf', '[B')],
    [C_PARAMS_MANIFEST_READ_LINE_COUNT, f.field(MANIFEST_STREAM, 'count', 'I')],
    [C_PARAMS_MANIFEST_READ_LINE_POS, f.field(MANIFEST_STREAM, 'pos', 'I')],
  ]));

const ROOT_WINDOW = 'java/awt/BDRootWindow';

/** C_CALL_BACK_BUFFER_CLEAR's parameters: BDRootWindow's class id, the width and height it inherits, its backBuffer. */
const backBufferParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_BACK_BUFFER_CLEAR_WORDS, new Map([
    [C_PARAMS_BACK_BUFFER_CLEAR_CLASS, f.classId(ROOT_WINDOW)],
    [C_PARAMS_BACK_BUFFER_CLEAR_WIDTH, f.field(ROOT_WINDOW, 'width', 'I')],
    [C_PARAMS_BACK_BUFFER_CLEAR_HEIGHT, f.field(ROOT_WINDOW, 'height', 'I')],
    [C_PARAMS_BACK_BUFFER_CLEAR_BACK_BUFFER, f.field(ROOT_WINDOW, 'backBuffer', '[I')],
  ]));

const CHARS = '[C';

/** C_CALL_STRING_FROM_BYTES's parameters: the class id of char[], the new value's class. */
const stringFromBytesParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_STRING_FROM_BYTES_WORDS, new Map([[C_PARAMS_STRING_FROM_BYTES_CHARS, f.classId(CHARS)]]));

/** C_CALL_COPY_OF_RANGE_CHARS's parameters: the class id of char[], the original's class exactly and the copy's. */
const copyOfRangeParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_COPY_OF_RANGE_CHARS_WORDS, new Map([[C_PARAMS_COPY_OF_RANGE_CHARS_CHARS, f.classId(CHARS)]]));

/** The parameters of the calls from C_CALL_RECTANGLE_IS_EMPTY to C_CALL_RECTANGLE_RESIZE: java/awt/Rectangle's class id and its four int fields. */
const rectangleFieldsParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_RECTANGLE_FIELDS_WORDS, new Map([
    [C_PARAMS_RECTANGLE_FIELDS_CLASS, f.classId(RECTANGLE)],
    [C_PARAMS_RECTANGLE_FIELDS_X, f.field(RECTANGLE, 'x', 'I')],
    [C_PARAMS_RECTANGLE_FIELDS_Y, f.field(RECTANGLE, 'y', 'I')],
    [C_PARAMS_RECTANGLE_FIELDS_WIDTH, f.field(RECTANGLE, 'width', 'I')],
    [C_PARAMS_RECTANGLE_FIELDS_HEIGHT, f.field(RECTANGLE, 'height', 'I')],
  ]));

/** C_CALL_RECTANGLE_INTERSECTION's parameters: java/awt/Rectangle's class id (both operands' class exactly, and the result's) and its four int fields. */
const intersectionParams = (f: ParamFinder): readonly number[] | undefined =>
  paramWords(C_PARAMS_RECTANGLE_INTERSECTION_WORDS, new Map([
    [C_PARAMS_RECTANGLE_INTERSECTION_CLASS, f.classId(RECTANGLE)],
    [C_PARAMS_RECTANGLE_INTERSECTION_X, f.field(RECTANGLE, 'x', 'I')],
    [C_PARAMS_RECTANGLE_INTERSECTION_Y, f.field(RECTANGLE, 'y', 'I')],
    [C_PARAMS_RECTANGLE_INTERSECTION_WIDTH, f.field(RECTANGLE, 'width', 'I')],
    [C_PARAMS_RECTANGLE_INTERSECTION_HEIGHT, f.field(RECTANGLE, 'height', 'I')],
  ]));

/** The calls the C loop finishes itself in their easy cases (layout.json's C calls), by native-table key. */
const C_CALLS: ReadonlyMap<string, CCall> = new Map([
  ['java/lang/Math.min(II)I', { n: C_CALL_MATH_MIN_INT, native: false }],
  ['java/lang/Math.max(II)I', { n: C_CALL_MATH_MAX_INT, native: false }],
  ['java/lang/System.arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V', { n: C_CALL_ARRAYCOPY, native: true }],
  ['java/lang/String.charAt(I)C', { n: C_CALL_STRING_CHAR_AT, native: false }],
  ['java/lang/String.getChars(II[CI)V', { n: C_CALL_STRING_GET_CHARS, native: false }],
  ['java/lang/String.indexOf(II)I', { n: C_CALL_STRING_INDEX_OF, native: false }],
  ['java/lang/String.hashCode()I', { n: C_CALL_STRING_HASH_CODE, native: false }],
  ['java/lang/String.equals(Ljava/lang/Object;)Z', { n: C_CALL_STRING_EQUALS, native: false }],
  ['java/lang/String.startsWith(Ljava/lang/String;I)Z', { n: C_CALL_STRING_STARTS_WITH, native: false }],
  ['java/lang/AbstractStringBuilder.append(Ljava/lang/String;)Ljava/lang/AbstractStringBuilder;', { n: C_CALL_APPEND_STRING, native: false }],
  ['java/lang/StringBuilder.append(Ljava/lang/String;)Ljava/lang/StringBuilder;', { n: C_CALL_APPEND_STRING, native: false }],
  ['java/util/HashMap.hash(Ljava/lang/Object;)I', { n: C_CALL_HASHMAP_HASH, native: false }],
  ['java/lang/Object.getClass()Ljava/lang/Class;', { n: C_CALL_GET_CLASS, native: true }],
  ['java/lang/String.<init>([CII)V', { n: C_CALL_STRING_FROM_CHARS, native: false, needs: ['java/lang/Math', 'java/util/Arrays'] }],
  ['java/lang/String.lastIndexOf(II)I', { n: C_CALL_STRING_LAST_INDEX_OF, native: false, needs: ['java/lang/Math'] }],
  ['sun/misc/Unsafe.getObject(Ljava/lang/Object;J)Ljava/lang/Object;', { n: C_CALL_UNSAFE_GET_OBJECT, native: true }],
  ['sun/misc/Unsafe.getObjectVolatile(Ljava/lang/Object;J)Ljava/lang/Object;', { n: C_CALL_UNSAFE_GET_OBJECT, native: true }],
  ['sun/misc/Unsafe.putObject(Ljava/lang/Object;JLjava/lang/Object;)V', { n: C_CALL_UNSAFE_PUT_OBJECT, native: true }],
  ['sun/misc/Unsafe.putObjectVolatile(Ljava/lang/Object;JLjava/lang/Object;)V', { n: C_CALL_UNSAFE_PUT_OBJECT, native: true }],
  ['sun/misc/Unsafe.putOrderedObject(Ljava/lang/Object;JLjava/lang/Object;)V', { n: C_CALL_UNSAFE_PUT_OBJECT, native: true }],
  ['sun/misc/Unsafe.compareAndSwapObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z', { n: C_CALL_UNSAFE_CAS_OBJECT, native: true }],
  ['java/lang/Object.hashCode()I', { n: C_CALL_OBJECT_HASH_CODE, native: true }],
  ['java/lang/Float.intBitsToFloat(I)F', { n: C_CALL_INT_BITS_TO_FLOAT, native: true }],
  ['java/lang/Float.floatToRawIntBits(F)I', { n: C_CALL_FLOAT_TO_RAW_INT_BITS, native: true }],
  ['java/util/zip/CRC32.updateBytes(I[BII)I', { n: C_CALL_CRC32_UPDATE_BYTES, native: true }],
  ['sun/awt/image/PNGImageDecoder.update_crc(I[BII)I', { n: C_CALL_PNG_UPDATE_CRC, native: false }],
  ['java/awt/Rectangle.<init>(IIII)V', { n: C_CALL_RECTANGLE_INIT, native: false, params: rectangleParams }],
  ['java/awt/BDGraphicsBase.drawSpanN(IIII)V', { n: C_CALL_DRAW_SPAN, native: false, params: drawSpanParams }],
  ['java/awt/BDGraphicsBase.fillRect(IIII)V', { n: C_CALL_FILL_RECT, native: false, params: fillRectParams, later: fillRectLater }],
  ['java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z', { n: C_CALL_DRAW_IMAGE, native: false, params: drawImageParams, later: drawImageLater }],
  ['java/util/zip/Inflater.inflateBytes(J[BII)I', { n: C_CALL_INFLATE_BYTES, native: true, params: inflateParams }],
  ['java/util/HashMap.tableSizeFor(I)I', { n: C_CALL_TABLE_SIZE_FOR, native: false }],
  ['sun/misc/ASCIICaseInsensitiveComparator.lowerCaseHashCode(Ljava/lang/String;)I', { n: C_CALL_LOWER_CASE_HASH, native: false }],
  ['java/util/jar/Attributes$Name.isValid(Ljava/lang/String;)Z', { n: C_CALL_NAME_IS_VALID, native: false }],
  ['java/io/UnixFileSystem.normalize(Ljava/lang/String;)Ljava/lang/String;', { n: C_CALL_NORMALIZE, native: false }],
  ['java/lang/Integer.parseInt(Ljava/lang/String;I)I', { n: C_CALL_PARSE_INT, native: false, needs: ['java/lang/Character', 'java/lang/CharacterData', 'java/lang/CharacterDataLatin1'] }],
  ['java/math/BigInteger.mulAdd([I[IIII)I', { n: C_CALL_BIG_MUL_ADD, native: false }],
  ['java/math/BigInteger.addOne([IIII)I', { n: C_CALL_BIG_ADD_ONE, native: false }],
  ['java/math/BigInteger.destructiveMulAdd([III)V', { n: C_CALL_BIG_DESTRUCTIVE_MUL_ADD, native: false }],
  ['sun/security/provider/ByteArrayAccess.b2iBig([BI[III)V', { n: C_CALL_B2I_BIG, native: false }],
  ['sun/security/provider/SHA.implCompress0([BI)V', { n: C_CALL_SHA_COMPRESS, native: false, params: shaParams }],
  ['java/util/ArrayList.get(I)Ljava/lang/Object;', { n: C_CALL_ARRAY_LIST_GET, native: false, params: arrayListParams }],
  ['java/awt/image/DirectColorModel.getRGB(I)I', { n: C_CALL_DIRECT_GET_RGB, native: false, params: directRgbParams }],
  // the loop hooks of natives/intrinsics/image.ts (imageLoopHooks), by their gotos and the pcs after their loops
  ['java/awt/BDImageConsumer.setPixels(IIIILjava/awt/image/ColorModel;[III)V', { n: C_CALL_SET_PIXELS_INTS, native: false, hook: 64, params: setPixelsParams(73) }],
  ['java/awt/BDImageConsumer.setPixels(IIIILjava/awt/image/ColorModel;[BII)V', { n: C_CALL_SET_PIXELS_BYTES, native: false, hook: 68, params: setPixelsParams(77) }],
  // two loop hooks of the class library's own, each a loop over a byte[] and a char[] that its locals alone describe
  ['java/io/DataInputStream.readUTF(Ljava/io/DataInput;)Ljava/lang/String;', { n: C_CALL_BYTE_RUN, native: false, hook: 131, params: byteRunParams({ to: 134, src: 2, dst: 3, index: 7, at: 8, limit: 1, max: 127 }) }],
  ['java/lang/String.<init>([BIII)V', { n: C_CALL_BYTES_WIDEN, native: false, hook: 49, params: bytesWidenParams({ to: 52, src: 1, dst: 5, count: 6, offset: 3 }) }],
  ['java/io/DataInputStream.readInt()I', { n: C_CALL_DIS_READ_INT, native: false, params: dataInputParams }],
  ['java/io/DataInputStream.readUnsignedShort()I', { n: C_CALL_DIS_READ_UNSIGNED_SHORT, native: false, params: dataInputParams }],
  ['java/util/jar/Manifest$FastInputStream.readLine([BII)I', { n: C_CALL_MANIFEST_READ_LINE, native: false, params: readLineParams }],
  ['java/awt/BDRootWindow.isBackBufferClear()Z', { n: C_CALL_BACK_BUFFER_CLEAR, native: false, params: backBufferParams }],
  ['java/lang/String.<init>([BIILjava/lang/String;)V', { n: C_CALL_STRING_FROM_BYTES, native: false, needs: ['java/lang/StringCoding', 'java/lang/StringCoding$StringDecoder', 'sun/nio/cs/UTF_8'], params: stringFromBytesParams }],
  ['java/util/Arrays.copyOfRange([CII)[C', { n: C_CALL_COPY_OF_RANGE_CHARS, native: false, needs: ['java/lang/Math'], params: copyOfRangeParams }],
  ['java/lang/Object.clone()Ljava/lang/Object;', { n: C_CALL_CLONE_ARRAY, native: true }],
  ['java/awt/Rectangle.intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;', { n: C_CALL_RECTANGLE_INTERSECTION, native: false, params: intersectionParams }],
  ['java/awt/Rectangle.isEmpty()Z', { n: C_CALL_RECTANGLE_IS_EMPTY, native: false, params: rectangleFieldsParams }],
  ['java/awt/Rectangle.<init>(Ljava/awt/Rectangle;)V', { n: C_CALL_RECTANGLE_COPY, native: false, params: rectangleFieldsParams }],
  ['java/awt/Rectangle.setBounds(Ljava/awt/Rectangle;)V', { n: C_CALL_RECTANGLE_SET_BOUNDS_FROM, native: false, params: rectangleFieldsParams }],
  ['java/awt/Rectangle.setBounds(IIII)V', { n: C_CALL_RECTANGLE_SET_BOUNDS, native: false, params: rectangleFieldsParams }],
  ['java/awt/Rectangle.reshape(IIII)V', { n: C_CALL_RECTANGLE_RESHAPE, native: false, params: rectangleFieldsParams }],
  ['java/awt/Rectangle.setSize(II)V', { n: C_CALL_RECTANGLE_SET_SIZE, native: false, params: rectangleFieldsParams }],
  ['java/awt/Rectangle.resize(II)V', { n: C_CALL_RECTANGLE_RESIZE, native: false, params: rectangleFieldsParams }],
]);

/**
 * Methods with an intrinsic and no C call whose bytecode the C loop runs for less than the call out to the intrinsic
 * costs: a JVM on the loop leaves these intrinsics out (NativeTable.leaveToBytecode). Measured on a disc whose menu
 * calls them some 600 times a frame: 2.4 ms a frame as intrinsics, 0.2 ms as bytecode, with no JIT.
 */
export const BYTECODE_ON_LOOP: readonly string[] = [
  'java/awt/Rectangle.add(Ljava/awt/Rectangle;)V',
  'java/awt/Rectangle.translate(II)V',
  'java/awt/Rectangle.union(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;',
  'java/awt/Rectangle.intersects(Ljava/awt/Rectangle;)Z',
];

/** The classes some C call waits for (CCall.needs), and the calls that wait, by number. */
const NEEDED = new Set([...C_CALLS.values()].flatMap((c) => c.needs ?? []));
/**
 * Each call by its number. The calls sharing a number must share their needs and their parameters, since a method
 * waits, and its table is written, by number: two that differ throw here, when the module loads.
 */
const CALL_BY_NUMBER: ReadonlyMap<number, CCall> = byNumber(C_CALLS);

/** `calls` by number; throws when two of one number differ in their needs or their parameters. */
function byNumber(calls: ReadonlyMap<string, CCall>): ReadonlyMap<number, CCall> {
  const out = new Map<number, CCall>();
  for (const [key, c] of calls) {
    const o = out.get(c.n);
    if (o === undefined) {
      out.set(c.n, c);
    } else if (o.params !== c.params || (o.needs ?? []).join() !== (c.needs ?? []).join()) {
      throw new Error(`C call ${c.n}: ${key} differs from another call of its number in its needs or its parameters`);
    }
  }
  return out;
}

/**
 * A method's METHOD_C_CALL: its C call's number when its class is the class loader's own (no other loader's class of
 * the same name), its class, name and descriptor are exactly the call's, it is not synchronized, and the TypeScript
 * definition the C form stands beside is there (the intrinsic, or the native, which an intrinsic must not replace);
 * else 0. The string and builder calls also need their classes' CLASS_STRING_FIELDS, which the loop tests itself. A
 * call that waits for classes (CCall.needs) is 0 until all of them are initialised in `t`'s virtual machine, and a
 * call with parameters (CCall.params) until `t` has its parameter table (always 0 without `t`): the method is noted in
 * `t`, and retryWaitingCCalls gives it the number then. In the stress mode,
 * Unsafe's put and compare-and-swap of a reference are 0, so that TypeScript's native stores the reference, checking it.
 */
export function cCallOf(m: JMethod, t?: JvmTables): number {
  if (!m.cls.fromBootJars || m.isSynchronized) return 0;
  const c = C_CALLS.get(m.nativeKey);
  if (c === undefined || m.nativeKey !== `${m.cls.name}.${m.name}${m.desc}`) return 0;
  if (STRESS && (c.n === C_CALL_UNSAFE_PUT_OBJECT || c.n === C_CALL_UNSAFE_CAS_OBJECT)) return 0;
  if (c.hook !== undefined) {
    if (m.isNative || m.intrinsic !== undefined || m.loopHooks?.size !== 1 || !m.loopHooks.has(c.hook)) return 0;
  } else if (c.native ? !m.isNative || m.intrinsic !== undefined : m.intrinsic === undefined) return 0;
  const waits = (c.needs !== undefined && (t === undefined || !c.needs.every((name) => t.initialisedBoot.has(name)))) ||
    (c.params !== undefined && (t === undefined || !t.cParams.has(c.n)));
  if (waits) {
    // given once the classes are initialised and the parameters written (retryWaitingCCalls)
    if (t !== undefined && m.id !== 0) t.waitingCCalls.set(m.id, c.n);
    return 0;
  }
  return c.n;
}

/** The class loader's own classes CLASS_STRING_FIELDS describes, with the two fields each packs (low, then high). */
const STRING_FIELD_CLASSES: ReadonlyMap<string, readonly [string, string, string, string]> = new Map([
  ['java/lang/String', ['value', '[C', 'hash', 'I']],
  ['java/lang/AbstractStringBuilder', ['value', '[C', 'count', 'I']],
  ['java/lang/StringBuilder', ['value', '[C', 'count', 'I']],
  ['java/lang/StringBuffer', ['value', '[C', 'count', 'I']],
]);

/**
 * A class's CLASS_STRING_FIELDS: for the class loader's own String and builder classes, the byte offsets in an
 * instance of their two fields (a value char[] in the low 16 bits, String's hash or a builder's count in the high 16),
 * as object.ts addresses an instance field (OBJECT_HEADER_BYTES plus 8 bytes a slot); 0 for any other class, and for
 * one of those whose fields are not both found as instance fields of those descriptors.
 */
function stringFieldsOf(cls: JClass): number {
  const names = cls.fromBootJars ? STRING_FIELD_CLASSES.get(cls.name) : undefined;
  if (names === undefined) return 0;
  const low = cls.findField(names[0], names[1]);
  const high = cls.findField(names[2], names[3]);
  if (!low || !high || low.isStatic || high.isStatic) return 0;
  const at = (slot: number): number => OBJECT_HEADER_BYTES + 8 * slot;
  if (at(low.slot) > 0xfff8 || at(high.slot) > 0xfff8) return 0;
  return (at(low.slot) | (at(high.slot) << 16)) >>> 0;
}

/**
 * Gives a method no class declares (one made while Java runs, such as a native standing for a call site or a
 * signature-polymorphic call: natives/invoke.ts) an id and a record of `t`'s, so that a frame on a thread in the
 * block can name it; nothing for a method that has an id. No class's tables name it, so no instruction selects it:
 * only a call resolved to it reaches it. All or nothing, as tableClassLinked: throws NoRoomForTables having changed
 * nothing.
 */
export function tableLoneMethod(t: JvmTables, m: JMethod): void {
  if (m.id !== 0) return;
  const s = state!;
  const free = s.freeMethodIds;
  const id = free.length > 0 ? free[free.length - 1]! : s.methods.length;
  const places = placesFor(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, METHOD_RECORD_BYTES, [id]);
  const made = allocatePlaces(places);
  // nothing below allocates or throws for want of room
  enterPlaces(places, made);
  if (free.length > 0 && free[free.length - 1] === id) free.length--;
  s.methods[id] = m;
  s.methodOwners[id] = t;
  m.id = id;
  t.methodIds.push(id);
  writeMethodRecord(t, id, m, -1);
}

/**
 * Marks a class's record initialised (its static initialiser has run). For a class of the class loader's own, the
 * methods of its virtual machine whose C call waits take it once everything they wait for is there
 * (retryWaitingCCalls).
 */
export function tableClassInitialised(cls: JClass): void {
  const at = classRecordAt(cls.classId);
  if (at === 0) return;
  const w = (at + CLASS_FLAGS) >>> 2;
  const flags = U32[w]!;
  if ((flags & CLASS_IS_LIVE) === 0) return;
  U32[w] = flags | CLASS_IS_INITIALISED;
  if (!cls.fromBootJars) return;
  const t = state?.classOwners[cls.classId];
  if (t === undefined) return;
  if (NEEDED.has(cls.name)) t.initialisedBoot.add(cls.name);
  retryWaitingCCalls(t);
}

/** What `t`'s calls' parameters are resolved against: its class loader's own linked classes (JvmTables.bootClasses). */
function finderOf(t: JvmTables): ParamFinder {
  return {
    field(className, name, desc) {
      const f = t.bootClasses.get(className)?.findField(name, desc);
      if (!f || f.isStatic) return undefined;
      return OBJECT_HEADER_BYTES + 8 * f.slot;
    },
    classId: (className) => t.bootClasses.get(className)?.classId,
    method(className, key) {
      const m = t.bootClasses.get(className)?.methods.get(key);
      return m === undefined || !m.id ? undefined : { id: m.id, vtableIndex: m.vtableIndex };
    },
    initialised: (className) => t.bootClasses.get(className)?.state === 'initialized',
  };
}

/** The calls with parameters filled in later (CCall.later). */
const LATER_CALLS: readonly CCall[] = [...C_CALLS.values()].filter((c) => c.later !== undefined);

/**
 * Writes into `t`'s parameter tables the parameters their calls did not wait for and whose classes are linked now.
 * A table not made yet takes them when it is made. Nothing once every one is written.
 */
function fillLaterParams(t: JvmTables): void {
  if (state === null || t.closed || t.laterDone.size === LATER_CALLS.length) return;
  for (const c of LATER_CALLS) {
    if (t.laterDone.has(c.n)) continue;
    const table = t.cParams.get(c.n) ?? 0;
    const values = c.later!(finderOf(t));
    if (table !== 0) for (const [i, v] of values) if (v !== undefined) U32[(table >>> 2) + i] = v;
    if (table !== 0 && values.every(([, v]) => v !== undefined)) t.laterDone.add(c.n);
  }
}

/**
 * Gives each method of `t` whose C call waits its number, once what it waits for is there: the classes it needs
 * initialised, and its parameter table, written here on the first such method of its call (a table object of the
 * call number then its parameters, allocated from the heap but never from its reserve and never by a collection) and
 * shared by the JVM's later ones. A method whose parameters cannot be resolved yet, or whose table finds no room, stays
 * waiting, for the next class linked or initialised. Throws nothing; changes only methods whose records are live and
 * `t`'s.
 */
function retryWaitingCCalls(t: JvmTables): void {
  fillLaterParams(t);
  const s = state;
  if (s === null || t.closed || t.waitingCCalls.size === 0) return;
  let finder: ParamFinder | null = null;
  for (const [id, n] of t.waitingCCalls) {
    const c = CALL_BY_NUMBER.get(n)!;
    if (c.needs !== undefined && !c.needs.every((name) => t.initialisedBoot.has(name))) continue;
    const rec = s.methodOwners[id] === t ? methodRecordAt(id) : 0;
    if (rec === 0 || (U32[(rec + METHOD_FLAGS) >>> 2]! & METHOD_IS_LIVE) === 0) {
      t.waitingCCalls.delete(id);
      continue;
    }
    let table = 0;
    if (c.params !== undefined) {
      table = t.cParams.get(n) ?? 0;
      if (table === 0) {
        const words = c.params((finder ??= finderOf(t)));
        if (words === undefined) continue;
        // the record is live and stays so while `t` is open, so the table is kept from here on (eachKept)
        table = tableObject(words.length + 1, false);
        if (table === 0) continue;
        keptAdded(table);
        fill(table, [n, ...words]);
        t.cParams.set(n, table);
      }
    }
    t.waitingCCalls.delete(id);
    // the views afresh: the allocation may have grown the block
    U32[(rec + METHOD_C_PARAMS) >>> 2] = table;
    U32[(rec + METHOD_C_CALL) >>> 2] = n;
  }
}

/** The catch word of an exception table entry whose catch class constant is at `catchType`. */
function catchWord(m: JMethod, catchType: number): number {
  if (catchType === 0) return 0;
  const resolved = m.cls.resolved[catchType];
  return resolved instanceof JClass ? resolved.classId : TABLE_UNRESOLVED | catchType;
}

/** Why each method whose code failed the check (code-check.ts) was rejected. */
const rejections = new WeakMap<JMethod, string>();

/** Why `m`'s code was rejected by the check codeFor makes (its record then has METHOD_CODE_REJECTED); undefined when it was not. */
export function codeRejection(m: JMethod): string | undefined {
  return rejections.get(m);
}

/**
 * The address of `m`'s code in the block when it is written already (codeFor's answer then, without writing
 * anything); 0 when it is not written, or not to be (no live record, the check rejected it).
 */
export function writtenCode(m: JMethod): number {
  if (m.id === 0) return 0;
  const rec = methodRecordAt(m.id);
  if (rec === 0) return 0;
  const flags = U32[(rec + METHOD_FLAGS) >>> 2]!;
  if ((flags & METHOD_IS_LIVE) === 0 || (flags & METHOD_CODE_REJECTED) !== 0) return 0;
  return U32[(rec + METHOD_CODE) >>> 2]!;
}

/**
 * The address of a method's code in the block, written on the first request: its word code (interpreter.ts
 * `wordCode`, one 32-bit word per bytecode byte at the same pcs, no instruction rewritten but each return of another
 * kind than the method's descriptor's, written as QUICK_WRONG_RETURN, constant-pool operands as their indices), with its exception table in the same pcs (an entry's catch word is the class id when the class's
 * constant is resolved by then or once a handler search resolves it, else TABLE_UNRESOLVED with the constant-pool
 * index) and, for a method with jsr, the bitmap of its ret targets. 0 for a method without code or without a record.
 *
 * Before anything is written the code passes the structural check (code-check.ts) once: a method that fails it gets
 * METHOD_CODE_REJECTED in its record and no code, the reason is kept (codeRejection), and 0 is answered then and on
 * every request after it. The tables are allocated before the record changes, as linking allocates (the reserve, never
 * a collection), so it may be called wherever a class may be linked; throws NoRoomForTables, with the record
 * unchanged. The address, once known, is kept on the method (JMethod.loopCode) and answered from there.
 */
export function codeFor(m: JMethod): number {
  const known = m.loopCode;
  if (known !== undefined) return known;
  const code = m.code;
  if (code === null || m.id === 0) return 0;
  const rec = methodRecordAt(m.id);
  if (rec === 0) return 0;
  const flags = U32[(rec + METHOD_FLAGS) >>> 2]!;
  if ((flags & METHOD_IS_LIVE) === 0 || (flags & METHOD_CODE_REJECTED) !== 0) return 0;
  const written = U32[(rec + METHOD_CODE) >>> 2]!;
  if (written !== 0) return (m.loopCode = written);
  const verdict = structureFor(m);
  if (!verdict.ok) {
    rejections.set(m, verdict.reason);
    U32[(rec + METHOD_FLAGS) >>> 2] = flags | METHOD_CODE_REJECTED;
    return 0;
  }
  const words = wordCode(m);
  for (const pc of verdict.wrongReturns) words[pc] = QUICK_WRONG_RETURN;
  const handlers = code.handlers;
  const at = table(words.length);
  const handlerTable = table((handlers.length * HANDLER_BYTES) >>> 2);
  const retTargets = verdict.retTargets === null ? 0 : table(verdict.retTargets.length);
  I32.set(words, at >>> 2);
  if (verdict.retTargets !== null) U32.set(verdict.retTargets, retTargets >>> 2);
  handlers.forEach((h, i) => {
    const e = handlerTable + i * HANDLER_BYTES;
    const u32 = U32;
    u32[(e + HANDLER_START) >>> 2] = h.startPc;
    u32[(e + HANDLER_END) >>> 2] = h.endPc;
    u32[(e + HANDLER_PC) >>> 2] = h.handlerPc;
    u32[(e + HANDLER_CATCH) >>> 2] = catchWord(m, h.catchType);
  });
  checkPlace(rec);
  U32[(rec + METHOD_HANDLERS) >>> 2] = handlerTable;
  U32[(rec + METHOD_HANDLER_COUNT) >>> 2] = handlers.length;
  U32[(rec + METHOD_RET_TARGETS) >>> 2] = retTargets;
  U32[(rec + METHOD_CODE) >>> 2] = at;
  m.loopCode = at;
  return at;
}

/** What codeFor writes a method's code by: the structural check's answer, or what stands in for it. */
function structureFor(m: JMethod): CodeVerdict {
  // the class library's own code was verified when the library was built (tests/bdj/verify-library.test.ts: no
  // method refused, none with a jsr or a return of another kind than its descriptor's): it is written as it is
  if (m.cls.fromBootJars && !m.cls.libraryStandIn) return { ok: true, retTargets: null, wrongReturns: [] };
  // the bytecode verifier accepted it: it proved the depths and a return of the descriptor's kind wherever the code
  // can reach, and kept the ret targets
  if (m.verdict === true && m.retTargets !== undefined) return { ok: true, retTargets: m.retTargets, wrongReturns: [] };
  checkedMethods.count++;
  if (m.cls.fromBootJars) checkedMethods.boot++;
  return checkMethodCode(m);
}

/**
 * Tests: how many methods codeFor has run the structural check on (checkMethodCode) in the process, and how many of
 * those belong to the boot jars (none, while their code is trusted).
 */
export const checkedMethods = { count: 0, boot: 0 };

/**
 * A handler search resolved the catch class of entry `index` of `m`'s exception table: the entry in the block, if the
 * method's code is written, takes the class's id.
 */
export function tableHandlerResolved(m: JMethod, index: number, catchClass: JClass): void {
  if (m.id === 0) return;
  const rec = methodRecordAt(m.id);
  if (rec === 0 || U32[(rec + METHOD_CODE) >>> 2] === 0 || index >= U32[(rec + METHOD_HANDLER_COUNT) >>> 2]!) return;
  const w = (U32[(rec + METHOD_HANDLERS) >>> 2]! + index * HANDLER_BYTES + HANDLER_CATCH) >>> 2;
  if ((U32[w]! & TABLE_UNRESOLVED) !== 0) U32[w] = catchClass.classId;
}

/**
 * Marks a disposed JVM's records dead (all zeros but the dead flag) and frees its method ids. The tables they pointed
 * to are no longer roots, so the next collection frees them; after the last JVM's, the directories too. Once only.
 */
export function closeTables(t: JvmTables): void {
  if (t.closed) return;
  t.closed = true;
  const s = state;
  if (s === null || s.generation !== heapGeneration()) return;
  // the records end: what they kept is read afresh, so that their tables go
  keptChanged();
  for (const id of t.classIds) {
    const at = classRecordAt(id);
    if (at !== 0) writeRecord(at, CLASS_RECORD_BYTES, [CLASS_FLAGS, CLASS_IS_DEAD]);
    if (s.classOwners[id] === t) s.classOwners[id] = undefined;
  }
  for (const id of t.methodIds) {
    const at = methodRecordAt(id);
    if (at !== 0) writeRecord(at, METHOD_RECORD_BYTES, [METHOD_FLAGS, METHOD_IS_DEAD]);
    s.methods[id] = undefined;
    s.methodOwners[id] = undefined;
    s.freeMethodIds.push(id);
  }
  t.classIds.length = 0;
  t.methodIds.length = 0;
  // the parameter tables were the JVM's alone: its dead records name them no more, and the next collection frees them
  t.cParams.clear();
  t.bootClasses.clear();
  t.waitingCCalls.clear();
  // the last JVM gone: every record is dead, and the directories go too (the heap of no JVM keeps nothing), made
  // afresh for the next JVM
  if (--s.open > 0) return;
  keptChanged();
  const u32 = U32;
  u32[HEAP_CLASS_DIRECTORY >>> 2] = 0;
  u32[HEAP_CLASS_DIRECTORY_CAPACITY >>> 2] = 0;
  u32[HEAP_METHOD_DIRECTORY >>> 2] = 0;
  u32[HEAP_METHOD_DIRECTORY_CAPACITY >>> 2] = 0;
  state = null;
}

/*
 * Dispatch answered from the records alone, as code over the block answers it: no JClass or JMethod is read. These
 * are the rules the records are written for.
 */

/** The address of class id `id`'s record when the record is live; 0 for an id with no live record (0, dead, unwritten, beyond the directory). */
function liveClassRecord(id: number): number {
  const at = classRecordAt(id);
  return at !== 0 && (U32[(at + CLASS_FLAGS) >>> 2]! & CLASS_IS_LIVE) !== 0 ? at : 0;
}

/** The address of method id `id`'s record when the record is live; 0 otherwise. */
function liveMethodRecord(id: number): number {
  const at = methodRecordAt(id);
  return at !== 0 && (U32[(at + METHOD_FLAGS) >>> 2]! & METHOD_IS_LIVE) !== 0 ? at : 0;
}

/** Binary search of a class record's interface table for `interfaceId`: the entry's address, or 0. */
function itableEntry(record: number, interfaceId: number): number {
  const table = U32[(record + CLASS_ITABLE) >>> 2]!;
  let lo = 0;
  let hi = U32[(record + CLASS_ITABLE_LENGTH) >>> 2]! - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const id = U32[(table >>> 2) + 2 * mid]!;
    if (id === interfaceId) return table + 8 * mid;
    if (id < interfaceId) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}

/**
 * Whether an object of class `fromId` is an instance of class `toId` (checkcast, instanceof, aastore, a handler's
 * catch class): equal ids; never for a primitive class; for an interface, a search of the sorted interface table (an
 * interface's depth is 0 and its display holds only itself, so the display answers only for a class that is not an
 * interface); java/lang/Object takes any class; an array only to an array, by its component (equal ids when either is
 * primitive, else the same question for the components); otherwise the display: `toId`'s depth at most `fromId`'s and
 * `fromId`'s display holding `toId` at that depth. Arrays reach Cloneable and Serializable through their interface
 * tables. False when either id has no live record (0, dead, unwritten or beyond the directory), equal ids included.
 */
export function recordIsAssignable(fromId: number, toId: number): boolean {
  for (;;) {
    // both records live before anything else, equal ids included
    const from = liveClassRecord(fromId);
    const to = liveClassRecord(toId);
    if (from === 0 || to === 0) return false;
    if (fromId === toId) return true;
    const ff = U32[(from + CLASS_FLAGS) >>> 2]!;
    const tf = U32[(to + CLASS_FLAGS) >>> 2]!;
    if (((ff | tf) & CLASS_IS_PRIMITIVE) !== 0) return false;
    if ((tf & CLASS_IS_INTERFACE) !== 0) return itableEntry(from, toId) !== 0;
    if ((tf & CLASS_IS_ROOT) !== 0) return true;
    if (((ff | tf) & CLASS_IS_ARRAY) !== 0) {
      if ((ff & tf & CLASS_IS_ARRAY) === 0) return false;
      const fc = U32[(from + CLASS_COMPONENT) >>> 2]!;
      const tc = U32[(to + CLASS_COMPONENT) >>> 2]!;
      if (((ff & tf) & CLASS_IS_REF_ARRAY) === 0) return fc === tc;
      fromId = fc;
      toId = tc;
      continue;
    }
    const depth = U32[(to + CLASS_DEPTH) >>> 2]!;
    return depth <= U32[(from + CLASS_DEPTH) >>> 2]! && U32[(U32[(from + CLASS_DISPLAY) >>> 2]! >>> 2) + depth] === toId;
  }
}

/** The words of the table whose payload is at `table` (not 0): its table object's length, in its header. */
function tableLength(table: number): number {
  return U32[(table - TABLE_PAYLOAD + OBJECT_LENGTH) >>> 2]!;
}

/**
 * The receiver's method table entry for interface method `method` (a method record): a method id, or 0 for none,
 * when the receiver has no method table for the interface, or when the slot is outside it.
 */
function interfaceSlot(receiver: number, method: number): number {
  const entry = itableEntry(receiver, U32[(method + METHOD_INTERFACE) >>> 2]!);
  if (entry === 0) return 0;
  const table = U32[(entry + 4) >>> 2]!;
  const slot = U32[(method + METHOD_INTERFACE_SLOT) >>> 2]! | 0;
  return table === 0 || slot < 0 || slot >= tableLength(table) ? 0 : U32[(table >>> 2) + slot]!;
}

/** The receiver's vtable at `index`; 0 when the index is outside it (an empty vtable has none). */
function vtableAt(receiver: number, index: number): number {
  const vtable = U32[(receiver + CLASS_VTABLE) >>> 2]!;
  return vtable === 0 || index < 0 || index >= U32[(receiver + CLASS_VTABLE_LENGTH) >>> 2]! ? 0 : U32[(vtable >>> 2) + index]!;
}

/**
 * `methodId` itself, as a selection answers it, when the method's class is in the receiver's own hierarchy: the
 * receiver's class, a class its display holds (a class that is not an interface), or an interface its interface table
 * holds; else 0. Only the receiver's own record and tables are read (not recordIsAssignable, whose rule that
 * java/lang/Object takes any class would also take another JVM's java/lang/Object).
 */
function itself(receiverId: number, receiver: number, method: number, methodId: number): number {
  const owner = U32[(method + METHOD_CLASS) >>> 2]!;
  if (owner === receiverId) return methodId;
  const flags = U32[(receiver + CLASS_FLAGS) >>> 2]!;
  if ((flags & (CLASS_IS_INTERFACE | CLASS_IS_PRIMITIVE)) !== 0) return 0;
  if (itableEntry(receiver, owner) !== 0) return methodId;
  const depth = U32[(receiver + CLASS_DEPTH) >>> 2]!;
  const display = U32[(receiver + CLASS_DISPLAY) >>> 2]! >>> 2;
  for (let d = 0; d < depth; d++) if (U32[display + d] === owner) return methodId;
  return 0;
}

/**
 * The method invokevirtual runs for resolved method `methodId` on a receiver of class `receiverId`: through the
 * receiver's vtable at the method's vtable index; for an interface's method (vtable index -1, an interface id), the
 * receiver's method table for that interface at the method's slot, or the resolved method itself when that has none;
 * otherwise (a private or final method with no vtable index) the resolved method. The caller throws
 * AbstractMethodError when the method it gets is abstract. 0 when either id has no live record, before any table is
 * read. *
 * The caller guarantees that the method was resolved against a class the receiver's class is assignable to (a quick
 * form's operand, a receiver from the heap). Whatever it is given, the selection never reads outside the receiver's
 * own tables: a vtable index or interface slot outside its table, or a table that is empty, answers 0, and so does a
 * method answered as itself whose class is not in the receiver's display or interface table.
 */
export function recordSelectVirtual(receiverId: number, methodId: number): number {
  // both records live first: a dead or unwritten record has no vtable, and reading one would read the block's header
  const receiver = liveClassRecord(receiverId);
  const method = liveMethodRecord(methodId);
  if (receiver === 0 || method === 0) return 0;
  const index = U32[(method + METHOD_VTABLE_INDEX) >>> 2]! | 0;
  if (index >= 0) return vtableAt(receiver, index);
  if (U32[(method + METHOD_INTERFACE) >>> 2] !== 0) return interfaceSlot(receiver, method) || itself(receiverId, receiver, method, methodId);
  return itself(receiverId, receiver, method, methodId);
}

/**
 * The method invokeinterface runs for resolved method `methodId` on a receiver of class `receiverId` that implements
 * the method's interface (the caller checks that first, with recordIsAssignable, for IncompatibleClassChangeError):
 * for an interface's method, the receiver's method table for that interface at the method's slot, which is the
 * selected method's id, possibly an abstract method's (the class's own abstract declaration), or 0 when none is
 * selected; for a public method of java/lang/Object (no interface id, slot -1), the receiver's vtable at its vtable
 * index. The caller throws AbstractMethodError for 0 and for an abstract method. 0 when either id has no live record,
 * before any table is read. *
 * The caller guarantees that the method was resolved against a class the receiver's class is assignable to (a quick
 * form's operand, a receiver from the heap). Whatever it is given, the selection never reads outside the receiver's
 * own tables: a vtable index or interface slot outside its table, or a table that is empty, answers 0, and so does a
 * method answered as itself whose class is not in the receiver's display or interface table.
 */
export function recordSelectInterface(receiverId: number, methodId: number): number {
  // both records live first: a dead or unwritten record has no vtable, and reading one would read the block's header
  const receiver = liveClassRecord(receiverId);
  const method = liveMethodRecord(methodId);
  if (receiver === 0 || method === 0) return 0;
  if (U32[(method + METHOD_INTERFACE) >>> 2] !== 0) return interfaceSlot(receiver, method);
  return vtableAt(receiver, U32[(method + METHOD_VTABLE_INDEX) >>> 2]! | 0);
}

/**
 * A method's METHOD_SHAPE: its argument slots, this included, in the low 16 bits and its result's slots (0 for void, 2
 * for a long or a double, else 1) above them.
 */
export function methodShape(m: JMethod): number {
  const r = m.returnType;
  const ret = r === 'V' ? 0 : r === 'J' || r === 'D' ? 2 : 1;
  return (m.argSlots | (ret << 16)) >>> 0;
}

/** Calls `visit` with each table object (its start) the tables keep, and each live class's statics object as `statics`. */
function eachKept(visit: (object: number) => void, statics: (at: number) => void): void {
  const st = state;
  // ids past the highest given have no record: their places are zeros
  keptIn(HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, true, st === null ? 0 : st.classOwners.length, visit, statics);
  keptIn(HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, false, st === null ? 0 : st.methods.length, visit, statics);
}

/** eachKept for one directory, its records below id `ids`. */
function keptIn(directoryWord: number, capacityWord: number, isClass: boolean, ids: number, visit: (object: number) => void, statics: (at: number) => void): void {
  const u32 = U32;
  const directory = u32[directoryWord >>> 2]!;
  if (directory === 0) return;
  visit(directory - TABLE_PAYLOAD);
  const bytes = isClass ? CLASS_RECORD_BYTES : METHOD_RECORD_BYTES;
  const live = isClass ? CLASS_IS_LIVE : METHOD_IS_LIVE;
  const capacity = u32[capacityWord >>> 2]!;
  // the parameter tables the methods of one call share, each visited once
  const params = new Set<number>();
  for (let c = 0; c < capacity; c++) {
    const base = u32[(directory >>> 2) + c]!;
    if (base === 0) continue;
    visit(base - TABLE_PAYLOAD);
    const first = c * TABLE_CHUNK_RECORDS;
    const end = Math.min(TABLE_CHUNK_RECORDS, ids - first);
    for (let r = 0; r < end; r++) {
      const w = (base + r * bytes) >>> 2;
      if ((u32[w]! & live) === 0) continue;
      if (isClass) {
        let p = u32[w + (CLASS_DISPLAY >>> 2)]!;
        if (p !== 0) visit(p - TABLE_PAYLOAD);
        p = u32[w + (CLASS_VTABLE >>> 2)]!;
        if (p !== 0) visit(p - TABLE_PAYLOAD);
        const itable = u32[w + (CLASS_ITABLE >>> 2)]!;
        if (itable !== 0) {
          visit(itable - TABLE_PAYLOAD);
          for (let i = 0, n = u32[w + (CLASS_ITABLE_LENGTH >>> 2)]!; i < n; i++) {
            p = u32[(itable >>> 2) + 2 * i + 1]!;
            if (p !== 0) visit(p - TABLE_PAYLOAD);
          }
        }
        const s = u32[w + (CLASS_STATICS >>> 2)]!;
        if (s !== 0) statics(s);
      } else {
        let p = u32[w + (METHOD_CODE >>> 2)]!;
        if (p !== 0) visit(p - TABLE_PAYLOAD);
        p = u32[w + (METHOD_HANDLERS >>> 2)]!;
        if (p !== 0) visit(p - TABLE_PAYLOAD);
        p = u32[w + (METHOD_RET_TARGETS >>> 2)]!;
        if (p !== 0) visit(p - TABLE_PAYLOAD);
        p = u32[w + (METHOD_C_PARAMS >>> 2)]!;
        if (p !== 0 && !params.has(p)) {
          params.add(p);
          visit(p - TABLE_PAYLOAD);
        }
      }
    }
  }
}

/**
 * What eachKept visits, as it was when last read, with the tables made for the records since (keptAdded) after it: read
 * again only after a record was written or a directory changed (keptChanged), so that a collection does not read every
 * record. A table made for a record and then not entered, or replaced in its record, stays in the list, and so alive,
 * until the list is next read again.
 */
let keptCache: { readonly generation: number; objects: Uint32Array; count: number } | null = null;

/** The records or directories changed: the next collection reads what they keep afresh. */
function keptChanged(): void {
  keptCache = null;
}

/** A table was made (its payload at `payload`) that a record will name: the list, when there is one, gains it. */
function keptAdded(payload: number): void {
  keptObject(payload - TABLE_PAYLOAD);
}

/** A record names the live object at `object` from now (a table, or a class's statics): the list, when there is one, gains it. */
function keptObject(object: number): void {
  const cache = keptCache;
  if (cache === null || cache.generation !== heapGeneration()) return;
  if (cache.count === cache.objects.length) {
    const grown = new Uint32Array(2 * cache.objects.length + 16);
    grown.set(cache.objects);
    cache.objects = grown;
  }
  cache.objects[cache.count++] = object;
}

/** The tables' roots: every table they keep, and the statics objects of live classes. */
const roots: RootSource = {
  roots(exact, _maybe, _thread, many) {
    let cache = keptCache;
    if (cache === null || cache.generation !== heapGeneration()) {
      const list: number[] = [];
      const add = (at: number): void => void list.push(at);
      eachKept(add, add);
      cache = keptCache = { generation: heapGeneration(), objects: Uint32Array.from(list), count: list.length };
      // a list read afresh is checked root by root; the collections after it take it whole
      many = undefined;
    }
    const objects = cache.objects;
    // the stress mode's check of a list kept from before: nothing the records keep now may be missing from it
    if (STRESS && many !== undefined) {
      const listed = new Set<number>(objects.subarray(0, cache.count));
      const check = (at: number): void => {
        if (!listed.has(at)) throw new Error(`the tables' kept list lacks the object at ${at}, which a record names`);
      };
      eachKept(check, check);
    }
    if (many !== undefined) many(objects, cache.count);
    else for (let i = 0; i < cache.count; i++) exact(objects[i]!);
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
