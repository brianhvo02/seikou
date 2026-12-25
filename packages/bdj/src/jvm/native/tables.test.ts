/*
 * Original code for Seikou: tests of the class and method records the BD-J virtual machine keeps in the block for a
 * Jvm made with the C module.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { isLibraryClass } from '../boundary';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryBacking } from '../block';
import { JClass, selectMethod, type JMethod } from '../loader';
import { Jvm, type VerifyMode } from '../jvm';
import { wordCode } from '../interpreter';
import {
  CLASSES,
  STRESS,
  U32,
  collectNow,
  createHeapOn,
  heapBlockSizes,
  instanceBytes,
  refuseStatics,
  registerClass,
  resetHeap,
  setHolder,
  setStress,
  type HeapSizes,
} from '../store';
import { JThread } from '../threads';
import { JavaThrowable } from '../values';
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
  CLASS_STRING_FIELDS,
  C_CALL_APPEND_STRING,
  C_CALL_ARRAYCOPY,
  C_CALL_GET_CLASS,
  C_CALL_FLOAT_TO_RAW_INT_BITS,
  C_CALL_CRC32_UPDATE_BYTES,
  C_CALL_PNG_UPDATE_CRC,
  C_CALL_RECTANGLE_INIT,
  C_CALL_DRAW_SPAN,
  C_CALL_DRAW_IMAGE,
  C_CALL_INFLATE_BYTES,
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
  C_PARAMS_SHA_COMPRESS_WORDS,
  C_CALL_ARRAY_LIST_GET,
  C_PARAMS_ARRAY_LIST_GET_WORDS,
  C_CALL_DIRECT_GET_RGB,
  C_CALL_STRING_FROM_BYTES,
  C_CALL_COPY_OF_RANGE_CHARS,
  C_CALL_CLONE_ARRAY,
  C_CALL_RECTANGLE_INTERSECTION,
  C_CALL_RECTANGLE_IS_EMPTY,
  C_CALL_RECTANGLE_COPY,
  C_CALL_RECTANGLE_SET_BOUNDS_FROM,
  C_CALL_RECTANGLE_SET_BOUNDS,
  C_CALL_RECTANGLE_RESHAPE,
  C_CALL_RECTANGLE_SET_SIZE,
  C_CALL_RECTANGLE_RESIZE,
  C_PARAMS_STRING_FROM_BYTES_WORDS,
  C_PARAMS_COPY_OF_RANGE_CHARS_WORDS,
  C_PARAMS_RECTANGLE_INTERSECTION_WORDS,
  C_PARAMS_DIRECT_GET_RGB_WORDS,
  C_CALL_DIS_READ_INT,
  C_CALL_DIS_READ_UNSIGNED_SHORT,
  C_PARAMS_DIS_READ_WORDS,
  C_CALL_MANIFEST_READ_LINE,
  C_PARAMS_MANIFEST_READ_LINE_WORDS,
  C_CALL_BACK_BUFFER_CLEAR,
  C_PARAMS_BACK_BUFFER_CLEAR_WORDS,
  C_PARAMS_RECTANGLE_INIT_WORDS,
  C_PARAMS_DRAW_SPAN_WORDS,
  C_PARAMS_DRAW_IMAGE_WORDS,
  C_CALL_INT_BITS_TO_FLOAT,
  C_CALL_OBJECT_HASH_CODE,
  C_CALL_STRING_FROM_CHARS,
  C_CALL_STRING_LAST_INDEX_OF,
  C_CALL_UNSAFE_CAS_OBJECT,
  C_CALL_UNSAFE_GET_OBJECT,
  C_CALL_UNSAFE_PUT_OBJECT,
  C_CALL_HASHMAP_HASH,
  C_CALL_MATH_MAX_INT,
  C_CALL_MATH_MIN_INT,
  C_CALL_STRING_CHAR_AT,
  C_CALL_STRING_EQUALS,
  C_CALL_STRING_GET_CHARS,
  C_CALL_STRING_HASH_CODE,
  C_CALL_STRING_INDEX_OF,
  C_CALL_STRING_STARTS_WITH,
  METHOD_C_CALL,
  METHOD_C_PARAMS,
  OBJECT_HEADER_BYTES,
  CLASS_IS_DEAD,
  CLASS_IS_INITIALISED,
  CLASS_IS_INTERFACE,
  CLASS_IS_LIVE,
  CLASS_IS_PRIMITIVE,
  CLASS_IS_REF_ARRAY,
  CLASS_IS_ROOT,
  CLASS_ITABLE,
  CLASS_ITABLE_LENGTH,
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
  HEAP_LIMIT,
  HEAP_MARKS,
  HEAP_MARKS_BYTES,
  HEAP_MAX,
  HEAP_SIZE,
  HEAP_STARTS,
  HEAP_STARTS_BYTES,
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
  METHOD_RETURNS_VOID,
  METHOD_RETURNS_WIDE,
  METHOD_VTABLE_INDEX,
  QUICK_WRONG_RETURN,
  TABLE_CHUNK_RECORDS,
  TABLE_PAYLOAD,
  TABLE_UNRESOLVED,
} from './layout';
import { checkMethodCode } from './code-check';
import { loadNativeModule, type NativeModule } from './module';
import {
  NoRoomForTables,
  cCallOf,
  classRecordAt,
  codeFor,
  failTableAllocation,
  methodRecordAt,
  recordIsAssignable,
  recordSelectInterface,
  recordSelectVirtual,
  setInitialTableChunks,
  tableClassInitialised,
  tableCounters,
  tableMemory,
  tablesFor,
} from './tables';
import { VirtualClock, assembleClass, keepAlive, type AsmMethod, type Const } from '../../../../../tests/helpers/jvm-asm';
import { DECLINE } from '../natives/intrinsics/common';
import { readNativeModule } from '../../../../../tests/helpers/bdj-native';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../../bdj-classlib/rt-bdj.jar'),
];
const SIZES: HeapSizes = { initial: 16 * 1024 * 1024, max: 96 * 1024 * 1024 };

const word = (at: number): number => U32[at >>> 2]!;
const signed = (at: number): number => U32[at >>> 2]! | 0;
const words = (at: number, n: number): number[] => (at === 0 ? [] : Array.from(U32.subarray(at >>> 2, (at >>> 2) + n)));

/** A heap on a fresh C module's memory, the process's from now on. */
async function moduleHeap(): Promise<NativeModule> {
  resetHeap();
  const native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
  createHeapOn(SIZES, memoryBacking(native.memory));
  return native;
}

function newJvm(native?: NativeModule, collectEvery?: number, verify?: VerifyMode): Jvm {
  const clock = new VirtualClock();
  return new Jvm({
    ...(verify ? { verify } : {}),
    bootJars: BOOT,
    nowMs: clock.nowMs,
    setTimer: clock.setTimer,
    stdout: () => {},
    stderr: () => {},
    // the tables are under test, kept while the TypeScript interpreter runs the threads; none without the module
    native: native ?? null,
    typescriptThreads: true,
    ...(collectEvery !== undefined ? { collectEvery } : {}),
  });
}

const ALOAD_0 = 0x2a, ICONST_0 = 0x03, ICONST_1 = 0x04, ICONST_2 = 0x05, IRETURN = 0xac, RETURN = 0xb1, POP = 0x57;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7;
const PUBLIC = 0x0001, STATIC = 0x0008, ABSTRACT = 0x0400;

const init = (sup: string): AsmMethod => ({
  name: '<init>', desc: '()V', access: PUBLIC, maxLocals: 1,
  code: [ALOAD_0, INVOKESPECIAL, { c: ['method', sup, '<init>', '()V'] }, RETURN],
});
const returns = (name: string, value: number, access = PUBLIC): AsmMethod => ({ name, desc: '()I', access, code: [value, IRETURN] });
const count = { c: ['field', 't/A', 'count', 'I'] } as const;

/** The hierarchy: a class, a subclass overriding one method, an interface with two implementers and an abstract one. */
function defineHierarchy(jvm: Jvm): void {
  const define = (name: string, bytes: Uint8Array): JClass => jvm.loader.define(name, bytes, null, null);
  define('t/A', assembleClass('t/A', [
    init('java/lang/Object'),
    returns('f', ICONST_1),
    { name: 'g', desc: '()I', access: PUBLIC, maxLocals: 1, code: [ALOAD_0, INVOKEVIRTUAL, { c: ['method', 't/A', 'f', '()I'] }, IRETURN] },
    { name: '<clinit>', desc: '()V', access: STATIC, code: [ICONST_2, PUTSTATIC, count, RETURN] },
    {
      name: 's', desc: '()I', code: [GETSTATIC, count, IRETURN, POP, ICONST_0, IRETURN],
      handlers: [[0, 3, 3, 'java/lang/RuntimeException'], [0, 3, 3, null]],
    },
    { name: 'n', desc: '(JLjava/lang/Object;)J', access: PUBLIC | 0x0100 },
    { name: 'w', desc: '()D', access: PUBLIC | 0x0020, code: [0x0e, 0xaf], maxLocals: 1 },
  ], [['count', 'I']], 'java/lang/Object', { instanceFields: [['x', 'I'], ['o', 'Ljava/lang/Object;']] }));
  define('t/B', assembleClass('t/B', [init('t/A'), returns('f', ICONST_2)], [], 't/A'));
  define('t/I', assembleClass('t/I', [
    { name: 'h', desc: '()I', access: PUBLIC | ABSTRACT },
    returns('d', ICONST_1),
    returns('k', ICONST_2, PUBLIC | STATIC),
  ], [], 'java/lang/Object', { access: 0x0601 }));
  define('t/C1', assembleClass('t/C1', [init('java/lang/Object'), returns('h', ICONST_1)], [], 'java/lang/Object', { interfaces: ['t/I'] }));
  define('t/C2', assembleClass('t/C2', [init('t/A'), returns('h', ICONST_2), returns('d', ICONST_2)], [], 't/A', { interfaces: ['t/I'] }));
  define('t/Abs', assembleClass('t/Abs', [init('java/lang/Object')], [], 'java/lang/Object', { access: 0x0421, interfaces: ['t/I'] }));
  jvm.loader.loadBoot('[I');
  jvm.loader.loadBoot('[[Ljava/lang/Object;');
}

/** The interface's methods invokeinterface can name, in slot order. */
const interfaceMethods = (i: JClass): JMethod[] =>
  [...i.methods.values()].filter((m) => !m.isStatic && (m.access & 0x0002) === 0 && m.name !== '<clinit>' && m.name !== '<init>');

/** The calls the loop finishes itself, by key: the number, whether it is a native (else an intrinsic), and the classes it waits for. */
const C_CALL_KEYS: Readonly<Record<string, readonly [number, boolean, (readonly string[])?]>> = {
  'java/lang/Math.min(II)I': [C_CALL_MATH_MIN_INT, false],
  'java/lang/Math.max(II)I': [C_CALL_MATH_MAX_INT, false],
  'java/lang/System.arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V': [C_CALL_ARRAYCOPY, true],
  'java/lang/String.charAt(I)C': [C_CALL_STRING_CHAR_AT, false],
  'java/lang/String.getChars(II[CI)V': [C_CALL_STRING_GET_CHARS, false],
  'java/lang/String.indexOf(II)I': [C_CALL_STRING_INDEX_OF, false],
  'java/lang/String.hashCode()I': [C_CALL_STRING_HASH_CODE, false],
  'java/lang/String.equals(Ljava/lang/Object;)Z': [C_CALL_STRING_EQUALS, false],
  'java/lang/String.startsWith(Ljava/lang/String;I)Z': [C_CALL_STRING_STARTS_WITH, false],
  'java/lang/AbstractStringBuilder.append(Ljava/lang/String;)Ljava/lang/AbstractStringBuilder;': [C_CALL_APPEND_STRING, false],
  'java/lang/StringBuilder.append(Ljava/lang/String;)Ljava/lang/StringBuilder;': [C_CALL_APPEND_STRING, false],
  'java/util/HashMap.hash(Ljava/lang/Object;)I': [C_CALL_HASHMAP_HASH, false],
  'java/lang/Object.getClass()Ljava/lang/Class;': [C_CALL_GET_CLASS, true],
  'java/lang/String.<init>([CII)V': [C_CALL_STRING_FROM_CHARS, false, ['java/lang/Math', 'java/util/Arrays']],
  'java/lang/String.lastIndexOf(II)I': [C_CALL_STRING_LAST_INDEX_OF, false, ['java/lang/Math']],
  'sun/misc/Unsafe.getObject(Ljava/lang/Object;J)Ljava/lang/Object;': [C_CALL_UNSAFE_GET_OBJECT, true],
  'sun/misc/Unsafe.getObjectVolatile(Ljava/lang/Object;J)Ljava/lang/Object;': [C_CALL_UNSAFE_GET_OBJECT, true],
  'sun/misc/Unsafe.putObject(Ljava/lang/Object;JLjava/lang/Object;)V': [C_CALL_UNSAFE_PUT_OBJECT, true],
  'sun/misc/Unsafe.putObjectVolatile(Ljava/lang/Object;JLjava/lang/Object;)V': [C_CALL_UNSAFE_PUT_OBJECT, true],
  'sun/misc/Unsafe.putOrderedObject(Ljava/lang/Object;JLjava/lang/Object;)V': [C_CALL_UNSAFE_PUT_OBJECT, true],
  'sun/misc/Unsafe.compareAndSwapObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z': [C_CALL_UNSAFE_CAS_OBJECT, true],
  'java/lang/Object.hashCode()I': [C_CALL_OBJECT_HASH_CODE, true],
  'java/lang/Float.intBitsToFloat(I)F': [C_CALL_INT_BITS_TO_FLOAT, true],
  'java/lang/Float.floatToRawIntBits(F)I': [C_CALL_FLOAT_TO_RAW_INT_BITS, true],
  'java/util/zip/CRC32.updateBytes(I[BII)I': [C_CALL_CRC32_UPDATE_BYTES, true],
  'sun/awt/image/PNGImageDecoder.update_crc(I[BII)I': [C_CALL_PNG_UPDATE_CRC, false],
  'java/awt/Rectangle.<init>(IIII)V': [C_CALL_RECTANGLE_INIT, false],
  'java/awt/BDGraphicsBase.drawSpanN(IIII)V': [C_CALL_DRAW_SPAN, false],
  'java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z': [C_CALL_DRAW_IMAGE, false],
  'java/util/zip/Inflater.inflateBytes(J[BII)I': [C_CALL_INFLATE_BYTES, true],
  'java/util/HashMap.tableSizeFor(I)I': [C_CALL_TABLE_SIZE_FOR, false],
  'sun/misc/ASCIICaseInsensitiveComparator.lowerCaseHashCode(Ljava/lang/String;)I': [C_CALL_LOWER_CASE_HASH, false],
  'java/util/jar/Attributes$Name.isValid(Ljava/lang/String;)Z': [C_CALL_NAME_IS_VALID, false],
  'java/io/UnixFileSystem.normalize(Ljava/lang/String;)Ljava/lang/String;': [C_CALL_NORMALIZE, false],
  'java/lang/Integer.parseInt(Ljava/lang/String;I)I': [C_CALL_PARSE_INT, false, ['java/lang/Character', 'java/lang/CharacterData', 'java/lang/CharacterDataLatin1']],
  'java/math/BigInteger.mulAdd([I[IIII)I': [C_CALL_BIG_MUL_ADD, false],
  'java/math/BigInteger.addOne([IIII)I': [C_CALL_BIG_ADD_ONE, false],
  'java/math/BigInteger.destructiveMulAdd([III)V': [C_CALL_BIG_DESTRUCTIVE_MUL_ADD, false],
  'sun/security/provider/ByteArrayAccess.b2iBig([BI[III)V': [C_CALL_B2I_BIG, false],
  'sun/security/provider/SHA.implCompress0([BI)V': [C_CALL_SHA_COMPRESS, false],
  'java/util/ArrayList.get(I)Ljava/lang/Object;': [C_CALL_ARRAY_LIST_GET, false],
  'java/awt/image/DirectColorModel.getRGB(I)I': [C_CALL_DIRECT_GET_RGB, false],
  'java/io/DataInputStream.readInt()I': [C_CALL_DIS_READ_INT, false],
  'java/io/DataInputStream.readUnsignedShort()I': [C_CALL_DIS_READ_UNSIGNED_SHORT, false],
  'java/util/jar/Manifest$FastInputStream.readLine([BII)I': [C_CALL_MANIFEST_READ_LINE, false],
  'java/awt/BDRootWindow.isBackBufferClear()Z': [C_CALL_BACK_BUFFER_CLEAR, false],
  'java/lang/String.<init>([BIILjava/lang/String;)V': [C_CALL_STRING_FROM_BYTES, false, ['java/lang/StringCoding', 'java/lang/StringCoding$StringDecoder', 'sun/nio/cs/UTF_8']],
  'java/util/Arrays.copyOfRange([CII)[C': [C_CALL_COPY_OF_RANGE_CHARS, false, ['java/lang/Math']],
  'java/lang/Object.clone()Ljava/lang/Object;': [C_CALL_CLONE_ARRAY, true],
  'java/awt/Rectangle.intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;': [C_CALL_RECTANGLE_INTERSECTION, false],
  'java/awt/Rectangle.isEmpty()Z': [C_CALL_RECTANGLE_IS_EMPTY, false],
  'java/awt/Rectangle.<init>(Ljava/awt/Rectangle;)V': [C_CALL_RECTANGLE_COPY, false],
  'java/awt/Rectangle.setBounds(Ljava/awt/Rectangle;)V': [C_CALL_RECTANGLE_SET_BOUNDS_FROM, false],
  'java/awt/Rectangle.setBounds(IIII)V': [C_CALL_RECTANGLE_SET_BOUNDS, false],
  'java/awt/Rectangle.reshape(IIII)V': [C_CALL_RECTANGLE_RESHAPE, false],
  'java/awt/Rectangle.setSize(II)V': [C_CALL_RECTANGLE_SET_SIZE, false],
  'java/awt/Rectangle.resize(II)V': [C_CALL_RECTANGLE_RESIZE, false],
};

/** The CLASS_STRING_FIELDS a class's record should hold: its two fields' byte offsets for the boot String and builders. */
function stringFieldsWant(c: JClass): number {
  const pairs: Record<string, readonly [string, string]> = {
    'java/lang/String': ['value', 'hash'],
    'java/lang/AbstractStringBuilder': ['value', 'count'],
    'java/lang/StringBuilder': ['value', 'count'],
    'java/lang/StringBuffer': ['value', 'count'],
  };
  const pair = c.loader === null ? pairs[c.name] : undefined;
  if (pair === undefined) return 0;
  const low = c.findField(pair[0], '[C');
  const high = c.findField(pair[1], 'I');
  return low && high ? ((16 + 8 * low.slot) | ((16 + 8 * high.slot) << 16)) >>> 0 : 0;
}

/** Checks every record of `jvm`'s classes and methods against the loader's own objects. */
function checkRecords(jvm: Jvm, native: NativeModule): void {
  const classes = jvm.loader.classById;
  for (const c of classes) {
    const r = classRecordAt(c.classId);
    expect(r, c.name).not.toBe(0);
    let flags = CLASS_IS_LIVE;
    if (c.isInterface) flags |= CLASS_IS_INTERFACE;
    if (c.componentType) flags |= CLASS_IS_ARRAY;
    if (c.state === 'initialized') flags |= CLASS_IS_INITIALISED;
    if (c.isPrimitive) flags |= CLASS_IS_PRIMITIVE;
    if (c.name === 'java/lang/Object' && c.loader === null) flags |= CLASS_IS_ROOT;
    if (c.componentType && !c.componentType.isPrimitive) flags |= CLASS_IS_REF_ARRAY;
    if (c.componentType?.isPrimitive && c.componentType.descriptor === 'Z') flags |= CLASS_IS_BOOLEAN_ARRAY;
    if (c.componentType?.isPrimitive && c.componentType.descriptor === 'C') flags |= CLASS_IS_CHAR_ARRAY;
    if (c.componentType?.isPrimitive && c.componentType.descriptor === 'I') flags |= CLASS_IS_INT_ARRAY;
    if (c.name === 'java/lang/String' && c.loader === null) flags |= CLASS_IS_STRING;
    // the class library's own classes, which alone the loop's Unsafe calls answer
    if (!c.componentType && !c.isPrimitive && isLibraryClass(c)) flags |= CLASS_IS_LIBRARY;
    const supers: number[] = [];
    for (let s = c.superClass; s; s = s.superClass) supers.unshift(s.classId);
    const plain = !c.componentType && !c.isInterface && !c.isPrimitive;
    const itable = [...c.allInterfaces()].sort((x, y) => x.classId - y.classId);
    const itableWords = words(word(r + CLASS_ITABLE), 2 * word(r + CLASS_ITABLE_LENGTH));
    expect({
      flags: word(r + CLASS_FLAGS),
      superId: word(r + CLASS_SUPER),
      depth: word(r + CLASS_DEPTH),
      display: words(word(r + CLASS_DISPLAY), word(r + CLASS_DEPTH) + 1),
      slots: word(r + CLASS_SLOTS),
      elementBytes: word(r + CLASS_ELEMENT_BYTES),
      component: word(r + CLASS_COMPONENT),
      statics: word(r + CLASS_STATICS),
      vtable: words(word(r + CLASS_VTABLE), word(r + CLASS_VTABLE_LENGTH)),
      itable: itableWords.filter((_, i) => i % 2 === 0),
      interfaceMethods: word(r + CLASS_INTERFACE_METHODS),
      instanceBytes: word(r + CLASS_INSTANCE_BYTES),
      stringFields: word(r + CLASS_STRING_FIELDS),
    }, c.name).toEqual({
      flags,
      superId: c.superClass?.classId ?? 0,
      depth: supers.length,
      display: [...supers, c.classId],
      slots: c.componentType ? 0 : c.instanceFields.length,
      elementBytes: c.elementBytes,
      component: c.componentType?.classId ?? 0,
      statics: c.statics,
      vtable: c.vtable.map((m) => m.id),
      itable: itable.map((i) => i.classId),
      interfaceMethods: c.isInterface ? interfaceMethods(c).length : 0,
      // what the heap allocates an instance with
      instanceBytes: plain ? instanceBytes(c.classId) : 0,
      stringFields: stringFieldsWant(c),
    });
    // each interface's method table: the method invokeinterface selects for each slot
    itable.forEach((i, k) => {
      const table = itableWords[2 * k + 1]!;
      const want = c.isInterface || c.isPrimitive ? [] : interfaceMethods(i).map((m) => selectMethod(c, m)?.id ?? 0);
      expect(words(table, want.length), `${c.name} for ${i.name}`).toEqual(want);
      if (c.isInterface) expect(table).toBe(0);
    });
    expect(native.classRecord(c.classId)).toBe(r);
    for (const m of c.methods.values()) {
      expect(m.id).toBeGreaterThan(0);
      expect(tablesFor(jvm)!.methodById(m.id)).toBe(m);
      const mr = methodRecordAt(m.id);
      expect(native.methodRecord(m.id)).toBe(mr);
      let mf = METHOD_IS_LIVE;
      if (m.isStatic) mf |= METHOD_IS_STATIC;
      if (m.isNative) mf |= METHOD_IS_NATIVE;
      if (m.isSynchronized) mf |= METHOD_IS_SYNCHRONIZED;
      if (m.isAbstract) mf |= METHOD_IS_ABSTRACT;
      if (m.intrinsic !== undefined) mf |= METHOD_HAS_INTRINSIC;
      if (m.returnType === 'J' || m.returnType === 'D') mf |= METHOD_RETURNS_WIDE;
      if (m.returnType === 'V') mf |= METHOD_RETURNS_VOID;
      const slot = c.isInterface ? interfaceMethods(c).indexOf(m) : -1;
      expect({
        flags: word(mr + METHOD_FLAGS),
        cls: word(mr + METHOD_CLASS),
        codeLength: word(mr + METHOD_CODE_LENGTH),
        maxLocals: word(mr + METHOD_MAX_LOCALS),
        argSlots: word(mr + METHOD_ARG_SLOTS),
        frameSlots: word(mr + METHOD_FRAME_SLOTS),
        vtableIndex: signed(mr + METHOD_VTABLE_INDEX),
        iface: word(mr + METHOD_INTERFACE),
        slot: signed(mr + METHOD_INTERFACE_SLOT),
        cCall: word(mr + METHOD_C_CALL),
      }, m.nativeKey).toEqual({
        flags: mf,
        cls: c.classId,
        codeLength: m.code?.code.length ?? 0,
        maxLocals: m.code?.maxLocals ?? 0,
        argSlots: m.argSlots,
        // the interpreter's own frame size once it has called the method
        frameSlots: m.frameSlots ?? (m.code ? Math.max(m.code.maxLocals, m.argSlots) + m.code.maxStack : 0),
        vtableIndex: m.vtableIndex,
        iface: slot >= 0 ? c.classId : 0,
        slot,
        // the boot class's method, with its intrinsic or as the native the call stands for
        cCall: (() => {
          const k = c.loader === null && !m.isSynchronized ? C_CALL_KEYS[m.nativeKey] : undefined;
          // a call that waits for classes has its number once they are initialised
          const ready = (k?.[2] ?? []).every((name) => jvm.loader.loadBoot(name)?.state === 'initialized');
          // the stress mode leaves Unsafe's put and compare-and-swap of a reference to TypeScript
          const stressed = STRESS && (k?.[0] === C_CALL_UNSAFE_PUT_OBJECT || k?.[0] === C_CALL_UNSAFE_CAS_OBJECT);
          return k !== undefined && ready && !stressed && (k[1] ? m.isNative && m.intrinsic === undefined : m.intrinsic !== undefined) ? k[0] : 0;
        })(),
      });
      if (word(mr + METHOD_CODE) !== 0) checkCode(m);
    }
  }
}

/** The block's copy of `m`'s code and exception table against its word code and its Code attribute. */
function checkCode(m: JMethod): void {
  const mr = methodRecordAt(m.id);
  // the word code, each return of another kind than the descriptor's written as the form that throws
  const want = Array.from(wordCode(m));
  const verdict = checkMethodCode(m);
  if (verdict.ok) for (const pc of verdict.wrongReturns) want[pc] = QUICK_WRONG_RETURN;
  expect(words(word(mr + METHOD_CODE), word(mr + METHOD_CODE_LENGTH)), m.nativeKey).toEqual(want);
  const handlers = m.code!.handlers;
  expect(word(mr + METHOD_HANDLER_COUNT)).toBe(handlers.length);
  const table = word(mr + METHOD_HANDLERS);
  handlers.forEach((h, i) => {
    const e = table + i * HANDLER_BYTES;
    const resolved = h.catchType === 0 ? undefined : m.cls.resolved[h.catchType];
    expect([word(e + HANDLER_START), word(e + HANDLER_END), word(e + HANDLER_PC), word(e + HANDLER_CATCH)]).toEqual([
      h.startPc,
      h.endPc,
      h.handlerPc,
      h.catchType === 0 ? 0 : resolved instanceof JClass ? resolved.classId : TABLE_UNRESOLVED | h.catchType,
    ]);
  });
}

/** For every ordered pair of classes, assignability from the records equals the loader's answer. */
function checkAssignability(jvm: Jvm): number {
  const classes = jvm.loader.classById;
  let pairs = 0;
  const wrong: string[] = [];
  for (const a of classes) {
    for (const b of classes) {
      pairs++;
      if (recordIsAssignable(a.classId, b.classId) !== a.isSubclassOf(b)) wrong.push(`${a.name} -> ${b.name}`);
    }
  }
  expect(wrong.slice(0, 10)).toEqual([]);
  return pairs;
}


/**
 * For every receiver class and every method invokevirtual or invokeinterface can name on it, the records' choice equals
 * the interpreter's: invokevirtual takes selectMethod for an interface's method (or the method itself when none),
 * else the receiver's vtable at the method's index, else the method; invokeinterface takes selectMethod (0 for none).
 */
function checkDispatch(jvm: Jvm): { virtual: number; iface: number } {
  const object = jvm.loader.loadBoot('java/lang/Object')!;
  const objectMethods = [...object.methods.values()].filter((m) => !m.isStatic && (m.access & 0x0001) !== 0 && m.name !== '<init>');
  let virtual = 0;
  let iface = 0;
  const wrong: string[] = [];
  for (const c of jvm.loader.classById) {
    if (c.isInterface || c.isPrimitive) continue;
    const named: JMethod[] = [];
    for (let s: JClass | null = c; s; s = s.superClass) for (const m of s.methods.values()) if (!m.isStatic && m.name !== '<init>' && m.name !== '<clinit>') named.push(m);
    for (const i of c.allInterfaces()) for (const m of i.methods.values()) if (!m.isStatic && (m.access & 0x0002) === 0 && m.name !== '<clinit>') named.push(m);
    for (const m of named) {
      virtual++;
      const want = m.cls.isInterface ? (selectMethod(c, m) ?? m) : m.vtableIndex >= 0 ? c.vtable[m.vtableIndex]! : m;
      if (recordSelectVirtual(c.classId, m.id) !== want.id) wrong.push(`invokevirtual ${c.name} ${m.nativeKey}`);
    }
    for (const m of [...[...c.allInterfaces()].flatMap((i) => [...i.methods.values()].filter((x) => !x.isStatic && (x.access & 0x0002) === 0 && x.name !== '<clinit>')), ...objectMethods]) {
      iface++;
      const want = selectMethod(c, m)?.id ?? 0;
      if (recordSelectInterface(c.classId, m.id) !== want) wrong.push(`invokeinterface ${c.name} ${m.nativeKey}`);
    }
  }
  expect(wrong.slice(0, 10)).toEqual([]);
  return { virtual, iface };
}

/**
 * The invariant code over the block relies on: every class the loader can return (by name, as a primitive, as an
 * array of another) has a live, whole record, and every method it declares a live record (no vtable or method table
 * holds 0 for a method).
 */
function checkReturnable(jvm: Jvm): void {
  const loader = jvm.loader;
  const returnable = new Set<JClass>(loader.classById);
  for (const p of loader['primitives'].values()) returnable.add(p);
  for (const c of [...returnable]) for (let a = c.arrayType; a; a = a.arrayType) returnable.add(a);
  for (const c of returnable) {
    expect(loader.classById, c.name).toContain(c);
    const r = classRecordAt(c.classId);
    expect(r, c.name).not.toBe(0);
    expect(word(r + CLASS_FLAGS) & CLASS_IS_LIVE, c.name).toBe(CLASS_IS_LIVE);
    expect(word(r + CLASS_DISPLAY), c.name).not.toBe(0);
    expect(word(r + CLASS_ELEMENT_BYTES), c.name).toBe(c.elementBytes);
    for (const id of words(word(r + CLASS_VTABLE), word(r + CLASS_VTABLE_LENGTH))) expect(id, c.name).not.toBe(0);
    for (const m of c.methods.values()) expect(word(methodRecordAt(m.id) + METHOD_FLAGS) & METHOD_IS_LIVE, m.nativeKey).toBe(METHOD_IS_LIVE);
  }
}

/** Whether `e` is the OutOfMemoryError the loader throws. */
const isOutOfMemory = (jvm: Jvm, e: unknown): boolean => e instanceof JavaThrowable && jvm.describe(e.obj).startsWith('java.lang.OutOfMemoryError');

/** What a failed link must leave as it was: the tables' counters and the header's table words. */
const tableState = (): unknown => ({ counters: tableCounters(), memory: tableMemory().classes + tableMemory().methods });

/**
 * Makes the `n`-th table allocation of `link` fail for every n until `link` needs no more: each failure is an
 * OutOfMemoryError that changes nothing (`unchanged` holds and `tableState` is as before). Returns the allocations
 * the link makes.
 */
function failEachStep(jvm: Jvm, link: () => void, unchanged: () => void): number {
  for (let n = 1; ; n++) {
    const before = tableState();
    // the n-th allocation and every one after it, so that the try after a collection fails too
    failTableAllocation(n, Infinity);
    let thrown: unknown = null;
    try {
      link();
    } catch (e) {
      thrown = e;
    }
    failTableAllocation(undefined);
    if (thrown === null) return n - 1;
    expect(isOutOfMemory(jvm, thrown), String(thrown)).toBe(true);
    expect(tableState()).toEqual(before);
    unchanged();
  }
}

describe('class and method records in the block', () => {
  let native: NativeModule;
  let jvm: Jvm;
  /** Record addresses of the first classes, taken before the directories grew. */
  let early: { cls: JClass; at: number }[];
  let earlyMethods: { m: JMethod; at: number }[];

  beforeAll(async () => {
    native = await moduleHeap();
    setInitialTableChunks(1);
    // t/A.s's exception table sends both its entries to the method's own ireturn, which is also reached by falling
    // through: a table of that shape is what the records must keep word for word, and no verifier passes the method,
    // so this Jvm runs code no verifier passed (off), whatever BDJ_VERIFY asks
    jvm = newJvm(native, 1, 'off');
    defineHierarchy(jvm);
    expect(word(HEAP_CLASS_DIRECTORY_CAPACITY)).toBe(1);
    early = jvm.loader.classById.map((cls) => ({ cls, at: classRecordAt(cls.classId) }));
    earlyMethods = jvm.loader.classById.flatMap((c) => [...c.methods.values()].map((m) => ({ m, at: methodRecordAt(m.id) })));
    await jvm.boot();
    // enough classes beyond the boot's for several chunks of records
    for (let i = 0; i < 600; i++) {
      const name = `t/G${i}`;
      jvm.loader.define(name, assembleClass(name, [init(i % 2 === 0 ? 't/A' : 't/C1'), returns('f', ICONST_2)], [], i % 2 === 0 ? 't/A' : 't/C1'), null, null);
    }
  }, 120_000);

  afterAll(() => {
    jvm.dispose();
    setInitialTableChunks(undefined);
    resetHeap();
  });

  it('leaves Unsafe put and compare-and-swap of a reference to TypeScript in the stress mode, and only those', () => {
    const unsafe = jvm.loader.loadBoot('sun/misc/Unsafe')!;
    const method = (key: string): JMethod => [...unsafe.methods.values()].find((m) => m.nativeKey === key)!;
    const keys = Object.keys(C_CALL_KEYS).filter((k) => k.startsWith('sun/misc/Unsafe.'));
    const was = STRESS;
    try {
      setStress(false);
      const plain = keys.map((k) => cCallOf(method(k)));
      setStress(true);
      const stressed = keys.map((k) => cCallOf(method(k)));
      expect(plain).toEqual(keys.map((k) => C_CALL_KEYS[k]![0]));
      expect(stressed).toEqual(keys.map((k) => (C_CALL_KEYS[k]![0] === C_CALL_UNSAFE_GET_OBJECT ? C_CALL_UNSAFE_GET_OBJECT : 0)));
    } finally {
      setStress(was);
    }
  });

  it('grows the directories by chunks without moving a record', () => {
    expect(jvm.loader.classById.length).toBeGreaterThan(3 * TABLE_CHUNK_RECORDS);
    expect(word(HEAP_CLASS_DIRECTORY_CAPACITY)).toBeGreaterThan(2);
    expect(word(HEAP_METHOD_DIRECTORY_CAPACITY)).toBeGreaterThan(1);
    for (const { cls, at } of early) expect(classRecordAt(cls.classId)).toBe(at);
    for (const { m, at } of earlyMethods) expect(methodRecordAt(m.id)).toBe(at);
  });

  it('holds what the loader says of every class and method, where C finds it', () => {
    checkRecords(jvm, native);
    const capacity = word(HEAP_CLASS_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS;
    for (let id = 0; id < capacity + 3; id++) expect(native.classRecord(id)).toBe(classRecordAt(id));
    const methods = word(HEAP_METHOD_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS;
    for (let id = 0; id < methods + 3; id++) expect(native.methodRecord(id)).toBe(methodRecordAt(id));
  });

  it('answers assignability for every pair of loaded classes from the display and the interface table', () => {
    expect(checkAssignability(jvm)).toBeGreaterThan(9 * TABLE_CHUNK_RECORDS * TABLE_CHUNK_RECORDS);
  });

  it('selects what invokevirtual and invokeinterface select, for every receiver and every method it can be sent', () => {
    const n = checkDispatch(jvm);
    expect(n.virtual).toBeGreaterThan(10_000);
    expect(n.iface).toBeGreaterThan(5_000);
  });

  it('has a live, whole record for every class the loader can return and every method of it', () => {
    checkReturnable(jvm);
    // the frame sizes the interpreter itself worked out for the methods it has called
    let called = 0;
    for (const c of jvm.loader.classById) {
      for (const m of c.methods.values()) {
        if (m.frameSlots === undefined) continue;
        called++;
        expect(word(methodRecordAt(m.id) + METHOD_FRAME_SLOTS), m.nativeKey).toBe(m.frameSlots);
      }
    }
    expect(called).toBeGreaterThan(300);
  });

  it('keeps the word code and exception table, unchanged when the method runs and is quickened', async () => {
    const a = jvm.loader.loadBoot('t/A')!;
    const s = a.methods.get('s()I')!;
    expect(s.quick).toBeUndefined();
    const at = codeFor(s);
    expect(codeFor(s)).toBe(at);
    expect(word(methodRecordAt(s.id) + METHOD_CODE)).toBe(at);
    checkCode(s);
    const before = words(at, s.code!.code.length);
    // not initialised until s runs
    expect(word(classRecordAt(a.classId) + CLASS_FLAGS) & CLASS_IS_INITIALISED).toBe(0);
    expect(await jvm.callStatic('t/A', 's', '()I')).toBe(2);
    expect(word(classRecordAt(a.classId) + CLASS_FLAGS) & CLASS_IS_INITIALISED).toBe(CLASS_IS_INITIALISED);
    expect(Array.from(s.quick!)).not.toEqual(before);
    expect(words(at, s.code!.code.length)).toEqual(before);
    checkCode(s);
    // abstract and native methods have no code
    expect(codeFor(a.methods.get('n(JLjava/lang/Object;)J')!)).toBe(0);
  });

  it('keeps every record whole across collections', async () => {
    for (const c of jvm.loader.classById) for (const m of c.methods.values()) if (m.code && m.id % 7 === 0) codeFor(m);
    jvm.collect();
    jvm.collect();
    checkRecords(jvm, native);
    checkAssignability(jvm);
    // collections at every slice boundary while Java runs
    expect(await jvm.callStatic('t/A', 's', '()I')).toBe(2);
    checkRecords(jvm, native);
  });

  it('kills a disposed Jvm\'s records and keeps the tables bounded over 200 Jvms', () => {
    const one = (): Jvm => {
      const j = newJvm(native);
      j.loader.define('t/A', assembleClass('t/A', [init('java/lang/Object'), returns('f', ICONST_1)]), null, null);
      return j;
    };
    const round = (n: number): void => {
      for (let i = 0; i < n; i++) {
        const j = one();
        const ids = j.loader.classById.map((c) => c.classId);
        const methods = j.loader.classById.flatMap((c) => [...c.methods.values()].map((m) => m.id));
        for (const m of j.loader.classById.flatMap((c) => [...c.methods.values()])) if (m.code) codeFor(m);
        j.dispose();
        for (const id of ids) expect(word(classRecordAt(id) + CLASS_FLAGS)).toBe(CLASS_IS_DEAD);
        for (const id of methods) expect(word(methodRecordAt(id) + METHOD_FLAGS)).toBe(METHOD_IS_DEAD);
        for (const id of methods) expect(tablesFor(jvm)!.methodById(id)).toBeUndefined();
        collectNow();
      }
    };
    round(20);
    collectNow();
    const mark = (): unknown => ({
      memory: tableMemory().bytes,
      classes: word(HEAP_CLASS_DIRECTORY_CAPACITY),
      methods: word(HEAP_METHOD_DIRECTORY_CAPACITY),
      nextMethodId: tableCounters().nextMethodId,
      classIds: CLASSES.length,
    });
    const after20 = mark();
    round(180);
    collectNow();
    const after200 = mark();
    expect(after200).toEqual(after20);
    checkRecords(jvm, native);
  }, 120_000);

  it('hands a class or method only to the Jvm it belongs to, and none of a disposed one', () => {
    const other = newJvm(native);
    other.loader.define('t/O', assembleClass('t/O', [init('java/lang/Object'), returns('f', ICONST_1)]), null, null);
    const gone = newJvm(native);
    gone.loader.define('t/O', assembleClass('t/O', [init('java/lang/Object'), returns('f', ICONST_1)]), null, null);
    const o = other.loader.loadBoot('t/O')!;
    const g = gone.loader.loadBoot('t/O')!;
    const om = o.methods.get('f()I')!;
    const gm = g.methods.get('f()I')!;
    gone.dispose();
    const mine = tablesFor(jvm)!;
    const theirs = tablesFor(other)!;
    expect(theirs.classById(o.classId)).toBe(o);
    expect(theirs.methodById(om.id)).toBe(om);
    expect(mine.classById(o.classId)).toBeUndefined();
    expect(mine.methodById(om.id)).toBeUndefined();
    const a = jvm.loader.loadBoot('t/A')!;
    expect(mine.classById(a.classId)).toBe(a);
    expect(theirs.classById(a.classId)).toBeUndefined();
    for (const t of [mine, theirs, tablesFor(gone)!]) {
      expect(t.classById(g.classId)).toBeUndefined();
      expect(t.methodById(gm.id)).toBeUndefined();
    }
    other.dispose();
    expect(theirs.classById(o.classId)).toBeUndefined();
    expect(theirs.methodById(om.id)).toBeUndefined();
  });

  it('never selects outside the receiver\'s own tables, whatever live method id it is given', () => {
    const other = newJvm(native);
    defineHierarchy(other);
    const loader = jvm.loader;
    const receivers = new Set<JClass>(loader.classById);
    for (const p of loader['primitives'].values()) receivers.add(p);
    for (const c of [...receivers]) for (let a = c.arrayType; a; a = a.arrayType) receivers.add(a);
    const own = [...loader.classById].flatMap((c) => [...c.methods.values()]);
    const foreign = other.loader.classById.flatMap((c) => [...c.methods.values()]);
    const tables = tablesFor(jvm)!;
    const wrong: string[] = [];
    let pairs = 0;
    let outside = 0;
    for (const r of receivers) {
      // what a selection may answer for this receiver: a method its class or a supertype declares
      const allowed = new Set<number>();
      for (let c: JClass | null = r; c; c = c.superClass) for (const m of c.methods.values()) allowed.add(m.id);
      for (const i of r.allInterfaces()) for (const m of i.methods.values()) allowed.add(m.id);
      const vtableLength = r.vtable.length;
      for (const m of [...own, ...foreign]) {
        pairs++;
        if (m.vtableIndex >= vtableLength) outside++;
        for (const [kind, got] of [['virtual', recordSelectVirtual(r.classId, m.id)], ['interface', recordSelectInterface(r.classId, m.id)]] as const) {
          if (got !== 0 && (!allowed.has(got) || tables.methodById(got) === undefined)) wrong.push(`${kind} ${r.name} ${m.cls.name}.${m.nativeKey}: ${got}`);
        }
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
    expect(pairs).toBeGreaterThan(1_000_000);
    expect(outside).toBeGreaterThan(10_000);

    // the direct cases: an interface receiver and a primitive receiver have no vtable
    const toString = loader.loadBoot('java/lang/Object')!.methods.get('toString()Ljava/lang/String;')!;
    expect(toString.vtableIndex).toBeGreaterThanOrEqual(0);
    for (const r of [loader.loadBoot('t/I')!, loader.primitive('I')]) {
      expect(word(classRecordAt(r.classId) + CLASS_VTABLE)).toBe(0);
      expect(recordSelectVirtual(r.classId, toString.id)).toBe(0);
      expect(recordSelectInterface(r.classId, toString.id)).toBe(0);
    }
    // an index exactly the vtable's length
    const object = loader.loadBoot('java/lang/Object')!;
    const atLength = own.find((m) => m.vtableIndex === object.vtable.length)!;
    expect(atLength).toBeDefined();
    expect(recordSelectVirtual(object.classId, atLength.id)).toBe(0);
    expect(recordSelectInterface(object.classId, atLength.id)).toBe(0);
    // a slot exactly the method table's length (written by hand: no record the tables write has one)
    const c1 = loader.loadBoot('t/C1')!;
    const h = loader.loadBoot('t/I')!.methods.get('h()V') ?? [...loader.loadBoot('t/I')!.methods.values()].find((m) => !m.isStatic && m.isAbstract)!;
    const slotWord = (methodRecordAt(h.id) + METHOD_INTERFACE_SLOT) >>> 2;
    const slot = U32[slotWord]!;
    expect(recordSelectInterface(c1.classId, h.id)).not.toBe(0);
    U32[slotWord] = word(classRecordAt(h.cls.classId) + CLASS_INTERFACE_METHODS);
    try {
      expect(recordSelectInterface(c1.classId, h.id)).toBe(0);
      expect(recordSelectVirtual(c1.classId, h.id)).toBe(h.id);
    } finally {
      U32[slotWord] = slot;
    }
    other.dispose();
  });

  it('answers nothing for an id that is not live: dead, unwritten, 0 or beyond the directory', () => {
    const gone = newJvm(native);
    defineHierarchy(gone);
    const goneClasses = gone.loader.classById.filter((c) => !c.isPrimitive).map((c) => c);
    const deadClasses = goneClasses.map((c) => c.classId);
    const deadMethods = goneClasses.flatMap((c) => [...c.methods.values()].map((m) => m.id));
    // the dead receivers' Object methods and the dead classes' own
    expect(deadClasses.length).toBeGreaterThan(5);
    gone.dispose();
    const object = jvm.loader.loadBoot('java/lang/Object')!;
    const a = jvm.loader.loadBoot('t/A')!;
    const liveClasses = [object.classId, a.classId, jvm.loader.loadBoot('t/C1')!.classId, jvm.loader.loadBoot('[I')!.classId];
    const liveMethods = [...object.methods.values(), ...a.methods.values()].map((m) => m.id);
    // an unwritten class id inside a chunk the directory has: an id with no record yet
    let unwrittenClass = 0;
    while (unwrittenClass === 0) {
      const id = registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 0, refElements: false });
      if (classRecordAt(id) !== 0 && word(classRecordAt(id) + CLASS_FLAGS) === 0) unwrittenClass = id;
    }
    let unwrittenMethod = tableCounters().nextMethodId;
    while (methodRecordAt(unwrittenMethod) === 0 || word(methodRecordAt(unwrittenMethod) + METHOD_FLAGS) !== 0) unwrittenMethod++;
    expect(unwrittenMethod).toBeLessThan(word(HEAP_METHOD_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS);
    const notLiveClasses = [...deadClasses, 0, unwrittenClass, word(HEAP_CLASS_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS];
    const notLiveMethods = [...deadMethods, 0, unwrittenMethod, word(HEAP_METHOD_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS];
    const wrong: string[] = [];
    for (const d of notLiveClasses) {
      if (recordIsAssignable(d, d)) wrong.push(`assignable ${d} ${d}`);
      for (const l of [...liveClasses, ...notLiveClasses]) {
        if (recordIsAssignable(d, l)) wrong.push(`assignable ${d} ${l}`);
        if (recordIsAssignable(l, d)) wrong.push(`assignable ${l} ${d}`);
      }
      for (const m of [...liveMethods, ...notLiveMethods]) {
        if (recordSelectVirtual(d, m) !== 0) wrong.push(`virtual ${d} ${m}: ${recordSelectVirtual(d, m)}`);
        if (recordSelectInterface(d, m) !== 0) wrong.push(`interface ${d} ${m}`);
      }
    }
    for (const m of notLiveMethods) {
      for (const l of liveClasses) {
        if (recordSelectVirtual(l, m) !== 0) wrong.push(`virtual ${l} ${m}`);
        if (recordSelectInterface(l, m) !== 0) wrong.push(`interface ${l} ${m}`);
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
    // the live ones still answer
    expect(recordIsAssignable(a.classId, a.classId)).toBe(true);
    expect(recordIsAssignable(a.classId, object.classId)).toBe(true);
  });

  it('enters a catch class in the block\'s exception table once a handler search resolves it', async () => {
    const runtime = { c: ['class', 'java/lang/RuntimeException'] } as const;
    jvm.loader.define('t/H', assembleClass('t/H', [{
      name: 'c', desc: '()I',
      // new RuntimeException, thrown, caught as an Exception
      code: [0xbb, runtime, 0x59, INVOKESPECIAL, { c: ['method', 'java/lang/RuntimeException', '<init>', '()V'] }, 0xbf, POP, ICONST_1, IRETURN],
      handlers: [[0, 8, 8, 'java/lang/Exception']],
    }]), null, null);
    const c = jvm.loader.loadBoot('t/H')!.methods.get('c()I')!;
    expect(codeFor(c)).not.toBe(0);
    const entry = word(methodRecordAt(c.id) + METHOD_HANDLERS);
    const catchType = c.code!.handlers[0]!.catchType;
    expect(word(entry + HANDLER_CATCH)).toBe(TABLE_UNRESOLVED | catchType);
    expect(await jvm.callStatic('t/H', 'c', '()I')).toBe(1);
    expect(word(entry + HANDLER_CATCH)).toBe(jvm.loader.loadBoot('java/lang/Exception')!.classId);
    checkCode(c);
  });

  it('dispatches from the records as the interpreter does, case by case', async () => {
    const define = (name: string, methods: AsmMethod[], sup = 'java/lang/Object', opts = {}): JClass =>
      jvm.loader.define(name, assembleClass(name, methods, [], sup, opts), null, null);
    const ARETURN = 0xb0, INVOKEINTERFACE = 0xb9, NEW = 0xbb, DUP = 0x59, BIPUSH = 0x10;
    const value = (name: string, v: number, access = PUBLIC): AsmMethod => ({ name, desc: '()I', access, code: [BIPUSH, v, IRETURN] });
    const P = define('p1/P', [init('java/lang/Object'), value('pp', 10, 0), {
      name: 'callPp', desc: '()I', access: PUBLIC, maxLocals: 1, code: [ALOAD_0, INVOKEVIRTUAL, { c: ['method', 'p1/P', 'pp', '()I'] }, IRETURN],
    }]);
    const Q = define('p2/Q', [init('p1/P'), value('pp', 20, 0)], 'p1/P');
    const J = define('t2/J', [{ name: 'j', desc: '()I', access: PUBLIC | ABSTRACT }], 'java/lang/Object', { access: 0x0601 });
    const S = define('t2/S', [init('java/lang/Object'), value('j', 30)]);
    const T = define('t2/T', [init('t2/S')], 't2/S', { interfaces: ['t2/J'] });
    const K = define('t2/K', [], 'java/lang/Object', { access: 0x0601, interfaces: ['t2/J'] });
    const U = define('t2/U', [init('java/lang/Object'), value('j', 40)], 'java/lang/Object', { interfaces: ['t2/K'] });
    const D = define('t2/D', [value('dd', 50)], 'java/lang/Object', { access: 0x0601 });
    const V = define('t2/V', [init('java/lang/Object')], 'java/lang/Object', { interfaces: ['t2/D'] });
    const W = define('t2/W', [init('java/lang/Object'), value('j', 60), {
      name: 'toString', desc: '()Ljava/lang/String;', access: PUBLIC, code: [0x13, { c: ['string', 'W'] }, ARETURN],
    }], 'java/lang/Object', { interfaces: ['t2/J'] });
    const AbsDecl = define('t2/AbsDecl', [init('java/lang/Object'), { name: 'j', desc: '()I', access: PUBLIC | ABSTRACT }], 'java/lang/Object', { access: 0x0421, interfaces: ['t2/J'] });
    const AbsNone = define('t2/AbsNone', [init('java/lang/Object')], 'java/lang/Object', { access: 0x0421, interfaces: ['t2/J'] });
    const AbsSub = define('t2/AbsSub', [init('t2/AbsNone'), value('j', 70)], 't2/AbsNone');
    const make = (cls: string): (number | { c: Const })[] => [NEW, { c: ['class', cls] }, DUP, INVOKESPECIAL, { c: ['method', cls, '<init>', '()V'] }];
    const iface = (cls: string, name: string, desc: string): (number | { c: Const })[] => [INVOKEINTERFACE, { c: ['imethod', cls, name, desc] }, 1, 0];
    define('t2/Run', [
      { name: 'r1', desc: '()I', code: [...make('p2/Q'), INVOKEVIRTUAL, { c: ['method', 'p1/P', 'callPp', '()I'] }, IRETURN] },
      { name: 'r2', desc: '()I', code: [...make('t2/T'), ...iface('t2/J', 'j', '()I'), IRETURN] },
      { name: 'r3', desc: '()I', code: [...make('t2/U'), ...iface('t2/K', 'j', '()I'), IRETURN] },
      { name: 'r4', desc: '()I', code: [...make('t2/V'), ...iface('t2/D', 'dd', '()I'), IRETURN] },
      { name: 'r5', desc: '()Ljava/lang/String;', code: [...make('t2/W'), ...iface('t2/J', 'toString', '()Ljava/lang/String;'), ARETURN] },
      { name: 'r6', desc: '()I', code: [...make('t2/AbsSub'), INVOKEVIRTUAL, { c: ['method', 't2/AbsNone', 'j', '()I'] }, IRETURN] },
    ]);
    const jj = J.methods.get('j()I')!;
    const toString = jvm.loader.loadBoot('java/lang/Object')!.methods.get('toString()Ljava/lang/String;')!;
    const pp = P.methods.get('pp()I')!;
    // a package-private method overridden from another package takes a new vtable slot
    expect(Q.methods.get('pp()I')!.vtableIndex).not.toBe(pp.vtableIndex);
    expect(recordSelectVirtual(Q.classId, pp.id)).toBe(pp.id);
    expect(recordSelectVirtual(Q.classId, Q.methods.get('pp()I')!.id)).toBe(Q.methods.get('pp()I')!.id);
    expect(await jvm.callStatic('t2/Run', 'r1', '()I')).toBe(10);
    // implemented only in a superclass
    expect(recordSelectInterface(T.classId, jj.id)).toBe(S.methods.get('j()I')!.id);
    expect(await jvm.callStatic('t2/Run', 'r2', '()I')).toBe(30);
    // inherited through a superinterface: K.j resolves to J.j
    expect(K.findInterfaceMethod('j', '()I')).toBe(jj);
    expect(recordSelectInterface(U.classId, jj.id)).toBe(U.methods.get('j()I')!.id);
    expect(await jvm.callStatic('t2/Run', 'r3', '()I')).toBe(40);
    // a default method (class files of version 52 may have them)
    expect(recordSelectInterface(V.classId, D.methods.get('dd()I')!.id)).toBe(D.methods.get('dd()I')!.id);
    expect(await jvm.callStatic('t2/Run', 'r4', '()I')).toBe(50);
    // Object's method through an interface reference: no interface id, the vtable
    expect(J.findInterfaceMethod('toString', '()Ljava/lang/String;')).toBe(toString);
    expect(signed(methodRecordAt(toString.id) + METHOD_INTERFACE_SLOT)).toBe(-1);
    expect(recordSelectInterface(W.classId, toString.id)).toBe(W.methods.get('toString()Ljava/lang/String;')!.id);
    expect(jvm.heap.jsString((await jvm.callStatic('t2/Run', 'r5', '()Ljava/lang/String;')) as never)).toBe('W');
    // invokevirtual of an interface's method, through the interface table
    expect(AbsNone.findMethod('j', '()I')).toBe(jj);
    expect(recordSelectVirtual(AbsSub.classId, jj.id)).toBe(AbsSub.methods.get('j()I')!.id);
    expect(await jvm.callStatic('t2/Run', 'r6', '()I')).toBe(70);
    // an abstract class: its own abstract declaration is selected (abstract flag set); none at all is 0
    const declared = recordSelectInterface(AbsDecl.classId, jj.id);
    expect(declared).toBe(AbsDecl.methods.get('j()I')!.id);
    expect(word(methodRecordAt(declared) + METHOD_FLAGS) & METHOD_IS_ABSTRACT).toBe(METHOD_IS_ABSTRACT);
    expect(recordSelectInterface(AbsNone.classId, jj.id)).toBe(0);
    expect(recordSelectVirtual(AbsNone.classId, jj.id)).toBe(jj.id);
    // arrays
    const c = (name: string): number => jvm.loader.loadBoot(name)!.classId;
    const cases: [string, string, boolean][] = [
      ['[Ljava/lang/String;', '[Ljava/lang/Object;', true],
      ['[[Ljava/lang/String;', '[Ljava/lang/Object;', true],
      ['[[I', '[Ljava/lang/Object;', true],
      ['[I', '[Ljava/lang/Object;', false],
      ['[Lt/B;', '[Lt/A;', true],
      ['[Lt/C1;', '[Lt/I;', true],
      ['[Lt/A;', '[Lt/B;', false],
      ['[I', 'java/lang/Cloneable', true],
      ['[[Ljava/lang/String;', 'java/io/Serializable', true],
      ['[Lt/C1;', 'java/lang/Cloneable', true],
      ['[I', '[J', false],
      ['[I', 'java/lang/Object', true],
      ['[I', '[I', true],
    ];
    for (const [from, to, want] of cases) {
      expect(jvm.loader.loadBoot(from)!.isSubclassOf(jvm.loader.loadBoot(to)!), `${from} -> ${to}`).toBe(want);
      expect(recordIsAssignable(c(from), c(to)), `${from} -> ${to}`).toBe(want);
    }
    checkRecords(jvm, native);
  });
});


describe('tables written whole or not at all', () => {
  let native: NativeModule;
  let jvm: Jvm;

  beforeAll(async () => {
    native = await moduleHeap();
    setInitialTableChunks(1);
    jvm = newJvm(native);
    defineHierarchy(jvm);
    await jvm.boot();
    // what making an OutOfMemoryError loads, loaded before any failure is counted
    jvm.heap.outOfMemory();
  }, 120_000);

  afterAll(() => {
    jvm.dispose();
    setInitialTableChunks(undefined);
    resetHeap();
  });

  it('fails each step of linking a class with OutOfMemoryError, changing nothing, then links it whole', () => {
    const CHUNK = TABLE_CHUNK_RECORDS;
    // the method ids pad to the end of the method directory, so that the class's 302 methods need it larger and two
    // new chunks
    expect(tableCounters().freeMethodIds).toBe(0);
    const methodCapacity = word(HEAP_METHOD_DIRECTORY_CAPACITY);
    const padding = methodCapacity * CHUNK - tableCounters().nextMethodId;
    if (padding > 0) {
      const pad: AsmMethod[] = [];
      for (let i = 0; i < padding; i++) pad.push(returns(`p${i}`, ICONST_1));
      jvm.loader.define('t/PadMethods', assembleClass('t/PadMethods', pad), null, null);
    }
    expect(tableCounters().nextMethodId).toBe(methodCapacity * CHUNK);
    // the class ids pad to the end of the class directory, so that each attempt's class id needs it larger and a new
    // chunk (the ids are taken with no record, as a statics object's are)
    const classCapacity = word(HEAP_CLASS_DIRECTORY_CAPACITY);
    let id = 0;
    while (id < classCapacity * CHUNK - 1) id = registerClass(undefined, { slots: 0, refSlots: new Int32Array(0), elementBytes: 0, refElements: false });
    expect(id).toBe(classCapacity * CHUNK - 1);

    const many: AsmMethod[] = [init('t/A'), returns('h', ICONST_1)];
    for (let i = 0; i < 300; i++) many.push(returns(`m${i}`, ICONST_2));
    const bytes = assembleClass('t/Many', many, [], 't/A', { interfaces: ['t/I'] });
    const named = (): JClass[] => jvm.loader.classById.filter((c) => c.name === 't/Many');
    const live = (classId: number): boolean => {
      const r = classRecordAt(classId);
      return r !== 0 && (word(r + CLASS_FLAGS) & CLASS_IS_LIVE) !== 0;
    };
    const steps = failEachStep(jvm, () => void jvm.loader.define('t/Many', bytes, null, null), () => {
      expect(jvm.loader.findLoaded(null, 't/Many')).toBeNull();
      expect(named()).toEqual([]);
      // the classes the failures made have no live record, nor any place in the class directory
      for (const c of CLASSES) {
        if (c?.name !== 't/Many') continue;
        expect(c.classId).toBeGreaterThanOrEqual(classCapacity * CHUNK);
        expect(live(c.classId)).toBe(false);
      }
      expect(word(HEAP_CLASS_DIRECTORY_CAPACITY)).toBe(classCapacity);
      expect(word(HEAP_METHOD_DIRECTORY_CAPACITY)).toBe(methodCapacity);
    });
    // display, vtable, interface table, the method table for t/I, a larger method directory, two method chunks, a
    // larger class directory and a class chunk
    expect(steps).toBe(9);
    expect(word(HEAP_METHOD_DIRECTORY_CAPACITY)).toBeGreaterThanOrEqual(methodCapacity + 2);
    expect(word(HEAP_CLASS_DIRECTORY_CAPACITY)).toBeGreaterThan(classCapacity);
    const made = named();
    expect(made).toHaveLength(1);
    expect(live(made[0]!.classId)).toBe(true);
    const ids = [...made[0]!.methods.values()].map((m) => m.id);
    expect(Math.min(...ids)).toBe(methodCapacity * CHUNK);
    expect(Math.max(...ids)).toBeGreaterThanOrEqual((methodCapacity + 1) * CHUNK);
    checkRecords(jvm, native);
    checkReturnable(jvm);
  });

  it('links a class whose tables find no room once after a collection, whole, on a thread; outside every thread, not', () => {
    // outside every thread no collection is made: what the host keeps in JS is in no root
    failTableAllocation(1);
    try {
      expect(() => jvm.loader.define('t/Outside', assembleClass('t/Outside', [returns('f', ICONST_1)]), null, null)).toThrow();
    } finally {
      failTableAllocation(undefined);
    }
    expect(jvm.loader.findLoaded(null, 't/Outside')).toBeNull();
    const bytes = assembleClass('t/Once', [returns('f', ICONST_1)]);
    const holder = setHolder(new JThread(1 << 28, null));
    failTableAllocation(1);
    try {
      jvm.loader.define('t/Once', bytes, null, null);
    } finally {
      failTableAllocation(undefined);
      setHolder(holder);
    }
    const c = jvm.loader.findLoaded(null, 't/Once')!;
    expect(c).not.toBeNull();
    const r = classRecordAt(c.classId);
    expect(r !== 0 && (word(r + CLASS_FLAGS) & CLASS_IS_LIVE) !== 0).toBe(true);
    checkRecords(jvm, native);
  });

  it('forgets a class whose statics find no room, as it forgets one whose tables find none', () => {
    const bytes = assembleClass('t/Statics', [returns('f', ICONST_1)], [['s', 'I']]);
    const before = tableState();
    refuseStatics(1);
    let thrown: unknown = null;
    try {
      jvm.loader.define('t/Statics', bytes, null, null);
    } catch (e) {
      thrown = e;
    }
    refuseStatics(0);
    expect(isOutOfMemory(jvm, thrown)).toBe(true);
    expect(tableState()).toEqual(before);
    expect(jvm.loader.findLoaded(null, 't/Statics')).toBeNull();
    expect(jvm.loader.classById.filter((c) => c.name === 't/Statics')).toEqual([]);
    // every class in the loader's list has its record
    checkReturnable(jvm);
    const cls = jvm.loader.define('t/Statics', bytes, null, null);
    expect(cls.statics).not.toBe(0);
    checkRecords(jvm, native);
    checkReturnable(jvm);
  });

  it('fails each step of making an array class, and caches it only once whole', () => {
    const e = jvm.loader.define('t/E', assembleClass('t/E', [init('java/lang/Object')]), null, null);
    const steps = failEachStep(jvm, () => void jvm.loader.loadBoot('[Lt/E;'), () => expect(e.arrayType).toBeNull());
    expect(steps).toBeGreaterThanOrEqual(3);
    expect(e.arrayType).not.toBeNull();
    checkRecords(jvm, native);
    checkReturnable(jvm);
  });

  it('fails each step of making a primitive class, and caches it only once whole', () => {
    // a Jvm that has made few primitive classes yet
    const fresh = newJvm(native);
    fresh.heap.outOfMemory();
    const primitives = fresh.loader['primitives'];
    const code = (['Z', 'B', 'C', 'S', 'I', 'J', 'F', 'D'] as const).find((p) => !primitives.has(p));
    expect(code).toBeDefined();
    const steps = failEachStep(fresh, () => void fresh.loader.primitive(code!), () => expect(primitives.has(code!)).toBe(false));
    expect(steps).toBeGreaterThanOrEqual(1);
    expect(primitives.has(code!)).toBe(true);
    checkRecords(fresh, native);
    checkReturnable(fresh);
    fresh.dispose();
  });

  it('writes a method\'s code whole or not at all', () => {
    const s = jvm.loader.loadBoot('t/A')!.methods.get('s()I')!;
    for (const n of [1, 2]) {
      failTableAllocation(n);
      expect(() => codeFor(s)).toThrow(NoRoomForTables);
      failTableAllocation(undefined);
      const r = methodRecordAt(s.id);
      expect([word(r + METHOD_CODE), word(r + METHOD_HANDLERS), word(r + METHOD_HANDLER_COUNT)]).toEqual([0, 0, 0]);
    }
    expect(codeFor(s)).not.toBe(0);
    checkCode(s);
  });
});

describe('parameter tables of C calls, per Jvm', () => {
  const RECT = 'java/awt/Rectangle';
  const KEY = `${RECT}.<init>(IIII)V`;
  let native: NativeModule;

  beforeAll(async () => {
    native = await moduleHeap();
  });

  afterAll(() => {
    failTableAllocation(undefined);
    resetHeap();
  });

  /** A Jvm on the module whose Rectangle.<init>(IIII)V has an intrinsic (one that always declines) for classes defined from now. */
  function standInJvm(): Jvm {
    const jvm = newJvm(native);
    jvm.natives.intrinsify({ [KEY]: () => DECLINE });
    return jvm;
  }

  /**
   * A stand-in java/awt/Rectangle whose instance fields are `fields` in that order, with the constructor the call stands
   * for as its one method (so that the class takes one method id).
   */
  function rectangleBytes(fields: readonly string[]): Uint8Array {
    return assembleClass(RECT, [
      { name: '<init>', desc: '(IIII)V', access: PUBLIC, maxLocals: 5, code: [ALOAD_0, INVOKESPECIAL, { c: ['method', 'java/lang/Object', '<init>', '()V'] }, RETURN] },
    ], [], 'java/lang/Object', { instanceFields: fields.map((f) => [f, 'I'] as [string, string]) });
  }

  /** The words a Rectangle's parameter table must hold in `jvm`: the call, the four fields' offsets as object.ts addresses them, the class id. */
  function wantWords(rect: JClass): number[] {
    const off = (n: string): number => OBJECT_HEADER_BYTES + 8 * rect.findField(n, 'I')!.slot;
    return [C_CALL_RECTANGLE_INIT, off('x'), off('y'), off('width'), off('height'), rect.classId];
  }

  /** Every live method record naming a parameter table, with the table's words. */
  function liveTables(): { id: number; at: number; words: number[] }[] {
    const out: { id: number; at: number; words: number[] }[] = [];
    for (let id = 1, end = word(HEAP_METHOD_DIRECTORY_CAPACITY) * TABLE_CHUNK_RECORDS; id < end; id++) {
      const r = methodRecordAt(id);
      if (r === 0 || (word(r + METHOD_FLAGS) & METHOD_IS_LIVE) === 0 || word(r + METHOD_C_PARAMS) === 0) continue;
      out.push({ id, at: word(r + METHOD_C_PARAMS), words: words(word(r + METHOD_C_PARAMS), C_PARAMS_RECTANGLE_INIT_WORDS) });
    }
    return out;
  }

  it('gives drawSpanN(IIII) its number once the five classes its table names are linked, with their fields\' offsets and their ids', () => {
    const jvm = newJvm(native);
    try {
      const GB = 'java/awt/BDGraphicsBase', AREA = 'java/awt/Area', COMP = 'java/awt/AlphaComposite', COLOR = 'java/awt/Color';
      const gb = jvm.loader.loadBoot(GB)!;
      const m = gb.methods.get('drawSpanN(IIII)V')!;
      expect(m.intrinsic).toBeDefined();
      const t = tablesFor(jvm)!;
      const number = (): number => word(methodRecordAt(m.id) + METHOD_C_CALL);
      for (const name of [AREA, COMP, COLOR, RECT]) {
        // waiting while any class the table names is not linked
        expect(number(), name).toBe([AREA, COMP, COLOR, RECT].every((n) => t.bootClasses.has(n)) ? C_CALL_DRAW_SPAN : 0);
        jvm.loader.loadBoot(name);
      }
      expect(number()).toBe(C_CALL_DRAW_SPAN);
      const cls = (n: string): JClass => jvm.loader.loadBoot(n)!;
      const off = (c: string, n: string, d: string): number => OBJECT_HEADER_BYTES + 8 * cls(c).findField(n, d)!.slot;
      expect(words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), C_PARAMS_DRAW_SPAN_WORDS)).toEqual([
        C_CALL_DRAW_SPAN, gb.classId, off(GB, 'width', 'I'), off(GB, 'backBuffer', '[I'), off(GB, 'dirty', `L${AREA};`),
        off(GB, 'composite', `L${COMP};`), off(GB, 'xorColor', `L${COLOR};`), off(GB, 'actualClip', `L${RECT};`),
        cls(AREA).classId, off(AREA, 'x0', 'I'), off(AREA, 'y0', 'I'), off(AREA, 'x1', 'I'), off(AREA, 'y1', 'I'),
        cls(COMP).classId, off(COMP, 'rule', 'I'), off(COMP, 'extraAlpha', 'F'), cls(COLOR).classId, off(COLOR, 'value', 'I'),
        cls(RECT).classId, off(RECT, 'x', 'I'), off(RECT, 'y', 'I'), off(RECT, 'width', 'I'), off(RECT, 'height', 'I'),
      ]);
      expect(t.cParams.get(C_CALL_DRAW_SPAN)).toBe(word(methodRecordAt(m.id) + METHOD_C_PARAMS));
    } finally {
      jvm.dispose();
    }
  });

  it('gives drawImageN its number once the seven classes its table names are linked, with their fields\' offsets and their ids', () => {
    const jvm = newJvm(native);
    try {
      const GB = 'java/awt/BDGraphicsBase', AREA = 'java/awt/Area', COMP = 'java/awt/AlphaComposite', COLOR = 'java/awt/Color';
      const IMAGE = 'java/awt/BDImage', CONSUMER = 'java/awt/BDImageConsumer';
      const gb = jvm.loader.loadBoot(GB)!;
      const m = gb.methods.get('drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z')!;
      expect(m.intrinsic).toBeDefined();
      const t = tablesFor(jvm)!;
      const number = (): number => word(methodRecordAt(m.id) + METHOD_C_CALL);
      const named = [AREA, COMP, COLOR, RECT, IMAGE, CONSUMER];
      for (const name of named) {
        // waiting while any class the table names is not linked
        expect(number(), name).toBe(named.every((n) => t.bootClasses.has(n)) ? C_CALL_DRAW_IMAGE : 0);
        jvm.loader.loadBoot(name);
      }
      expect(number()).toBe(C_CALL_DRAW_IMAGE);
      const cls = (n: string): JClass => jvm.loader.loadBoot(n)!;
      const off = (c: string, n: string, d: string): number => OBJECT_HEADER_BYTES + 8 * cls(c).findField(n, d)!.slot;
      // the two buffered image classes are not waited for: their four words are 0 until each is linked, then filled in
      const DVB = 'org/dvb/ui/DVBBufferedImage', BUFFERED = 'java/awt/image/BufferedImage';
      const later = (): number[] => words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), C_PARAMS_DRAW_IMAGE_WORDS).slice(31);
      const laterWant = (): number[] => [
        ...(t.bootClasses.has(DVB) ? [cls(DVB).classId, off(DVB, 'bufferedImage', `L${BUFFERED};`)] : [0, 0]),
        ...(t.bootClasses.has(BUFFERED) ? [cls(BUFFERED).classId, off(BUFFERED, 'peer', 'Lsun/awt/image/BufferedImagePeer;')] : [0, 0]),
      ];
      expect(later()).toEqual(laterWant());
      jvm.loader.loadBoot(BUFFERED);
      expect(later()).toEqual(laterWant());
      jvm.loader.loadBoot(DVB);
      expect(later()).toEqual(laterWant());
      expect(later().every((w) => w !== 0)).toBe(true);
      expect(words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), C_PARAMS_DRAW_IMAGE_WORDS).slice(0, 31)).toEqual([
        C_CALL_DRAW_IMAGE, gb.classId, off(GB, 'width', 'I'), off(GB, 'backBuffer', '[I'), off(GB, 'dirty', `L${AREA};`),
        off(GB, 'composite', `L${COMP};`), off(GB, 'xorColor', `L${COLOR};`), off(GB, 'actualClip', `L${RECT};`), off(GB, 'originX', 'I'), off(GB, 'originY', 'I'),
        cls(AREA).classId, off(AREA, 'x0', 'I'), off(AREA, 'y0', 'I'), off(AREA, 'x1', 'I'), off(AREA, 'y1', 'I'),
        cls(COMP).classId, off(COMP, 'rule', 'I'), off(COMP, 'extraAlpha', 'F'), cls(COLOR).classId, off(COLOR, 'value', 'I'),
        cls(RECT).classId, off(RECT, 'x', 'I'), off(RECT, 'y', 'I'), off(RECT, 'width', 'I'), off(RECT, 'height', 'I'),
        cls(IMAGE).classId, off(IMAGE, 'width', 'I'), off(IMAGE, 'height', 'I'), off(IMAGE, 'backBuffer', '[I'),
        cls(CONSUMER).classId, off(CONSUMER, 'status', 'I'),
      ]);
      expect(t.cParams.get(C_CALL_DRAW_IMAGE)).toBe(word(methodRecordAt(m.id) + METHOD_C_PARAMS));
    } finally {
      jvm.dispose();
    }
  });

  it('gives SHA.implCompress0 its number with the SHA class id and the offsets of its state and W', () => {
    const jvm = newJvm(native);
    try {
      const sha = jvm.loader.loadBoot('sun/security/provider/SHA')!;
      const off = (n: string, d: string): number => OBJECT_HEADER_BYTES + 8 * sha.findField(n, d)!.slot;
      const m = sha.methods.get('implCompress0([BI)V')!;
      expect(word(methodRecordAt(m.id) + METHOD_C_CALL)).toBe(C_CALL_SHA_COMPRESS);
      expect(words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), C_PARAMS_SHA_COMPRESS_WORDS)).toEqual([
        C_CALL_SHA_COMPRESS, sha.classId, off('state', '[I'), off('W', '[I'),
      ]);
      expect(tablesFor(jvm)!.cParams.get(C_CALL_SHA_COMPRESS)).toBe(word(methodRecordAt(m.id) + METHOD_C_PARAMS));
    } finally {
      jvm.dispose();
    }
  });

  it('gives the reads of fields, streams and lists their numbers with their classes\' ids and their fields\' offsets', () => {
    const jvm = newJvm(native);
    // stand-ins (always declining) for the class library's intrinsics these calls stand beside
    jvm.natives.intrinsify(Object.fromEntries([
      'java/util/ArrayList.get(I)Ljava/lang/Object;', 'java/awt/image/DirectColorModel.getRGB(I)I', 'java/io/DataInputStream.readInt()I',
      'java/io/DataInputStream.readUnsignedShort()I', 'java/util/jar/Manifest$FastInputStream.readLine([BII)I',
    ].map((k) => [k, () => DECLINE])));
    try {
      const cls = (n: string): JClass => jvm.loader.loadBoot(n)!;
      const off = (c: string, n: string, d: string): number => OBJECT_HEADER_BYTES + 8 * cls(c).findField(n, d)!.slot;
      const table = (c: string, key: string, n: number, w: number): number[] => {
        const m = cls(c).methods.get(key)!;
        expect(word(methodRecordAt(m.id) + METHOD_C_CALL), key).toBe(n);
        return words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), w);
      };
      const AL = 'java/util/ArrayList', DCM = 'java/awt/image/DirectColorModel', DIS = 'java/io/DataInputStream';
      const BAIS = 'java/io/ByteArrayInputStream', FIS = 'java/util/jar/Manifest$FastInputStream', ROOT = 'java/awt/BDRootWindow';
      // the byte stream the stream reads wait for, linked as a class the tables name
      cls(BAIS);
      expect(table(AL, 'get(I)Ljava/lang/Object;', C_CALL_ARRAY_LIST_GET, C_PARAMS_ARRAY_LIST_GET_WORDS)).toEqual([
        C_CALL_ARRAY_LIST_GET, cls(AL).classId, off(AL, 'elementData', '[Ljava/lang/Object;'), off(AL, 'size', 'I'),
      ]);
      expect(table(DCM, 'getRGB(I)I', C_CALL_DIRECT_GET_RGB, C_PARAMS_DIRECT_GET_RGB_WORDS)).toEqual([
        C_CALL_DIRECT_GET_RGB, cls(DCM).classId, off(DCM, 'red_mask', 'I'), off(DCM, 'green_mask', 'I'), off(DCM, 'blue_mask', 'I'),
        off(DCM, 'alpha_mask', 'I'), off(DCM, 'is_LinearRGB', 'Z'), off(DCM, 'supportsAlpha', 'Z'), off(DCM, 'isAlphaPremultiplied', 'Z'),
        off(DCM, 'is_sRGB', 'Z'),
      ]);
      const dis = [cls(DIS).classId, off(DIS, 'in', 'Ljava/io/InputStream;'), cls(BAIS).classId, off(BAIS, 'buf', '[B'), off(BAIS, 'pos', 'I'), off(BAIS, 'count', 'I')];
      expect(table(DIS, 'readInt()I', C_CALL_DIS_READ_INT, C_PARAMS_DIS_READ_WORDS)).toEqual([C_CALL_DIS_READ_INT, ...dis]);
      expect(table(DIS, 'readUnsignedShort()I', C_CALL_DIS_READ_UNSIGNED_SHORT, C_PARAMS_DIS_READ_WORDS)).toEqual([C_CALL_DIS_READ_UNSIGNED_SHORT, ...dis]);
      expect(table(FIS, 'readLine([BII)I', C_CALL_MANIFEST_READ_LINE, C_PARAMS_MANIFEST_READ_LINE_WORDS)).toEqual([
        C_CALL_MANIFEST_READ_LINE, cls(FIS).classId, off(FIS, 'buf', '[B'), off(FIS, 'count', 'I'), off(FIS, 'pos', 'I'),
      ]);
      expect(table(ROOT, 'isBackBufferClear()Z', C_CALL_BACK_BUFFER_CLEAR, C_PARAMS_BACK_BUFFER_CLEAR_WORDS)).toEqual([
        C_CALL_BACK_BUFFER_CLEAR, cls(ROOT).classId, off(ROOT, 'width', 'I'), off(ROOT, 'height', 'I'), off(ROOT, 'backBuffer', '[I'),
      ]);
    } finally {
      jvm.dispose();
    }
  });

  it('gives the calls that allocate their numbers: the char[] class id for String(byte[], int, int, String) and copyOfRange, Rectangle\'s id and offsets for intersection, none for clone', () => {
    const jvm = newJvm(native);
    // stand-ins (always declining) for the class library's intrinsics these calls stand beside
    jvm.natives.intrinsify(Object.fromEntries([
      'java/lang/String.<init>([BIILjava/lang/String;)V', 'java/util/Arrays.copyOfRange([CII)[C', 'java/awt/Rectangle.intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;',
    ].map((k) => [k, () => DECLINE])));
    try {
      const cls = (n: string): JClass => jvm.loader.loadBoot(n)!;
      const record = (c: string, key: string): number => methodRecordAt(cls(c).methods.get(key)!.id);
      const chars = cls('[C').classId;
      // what the two waiting calls wait for, initialised as a title's first decode and first copy would
      // (marked as the loader marks a class whose initialiser has finished, without running the initialisers here)
      for (const n of ['java/lang/Math', 'java/lang/StringCoding', 'java/lang/StringCoding$StringDecoder', 'sun/nio/cs/UTF_8']) {
        expect(word(record('java/lang/String', '<init>([BIILjava/lang/String;)V') + METHOD_C_CALL), `before ${n}`).toBe(0);
        const c = cls(n);
        c.state = 'initialized';
        tableClassInitialised(c);
      }
      const table = (c: string, key: string, n: number, w: number): number[] => {
        expect(word(record(c, key) + METHOD_C_CALL), key).toBe(n);
        return words(word(record(c, key) + METHOD_C_PARAMS), w);
      };
      expect(table('java/lang/String', '<init>([BIILjava/lang/String;)V', C_CALL_STRING_FROM_BYTES, C_PARAMS_STRING_FROM_BYTES_WORDS)).toEqual([C_CALL_STRING_FROM_BYTES, chars]);
      expect(table('java/util/Arrays', 'copyOfRange([CII)[C', C_CALL_COPY_OF_RANGE_CHARS, C_PARAMS_COPY_OF_RANGE_CHARS_WORDS)).toEqual([C_CALL_COPY_OF_RANGE_CHARS, chars]);
      const R = 'java/awt/Rectangle';
      const off = (n: string): number => OBJECT_HEADER_BYTES + 8 * cls(R).findField(n, 'I')!.slot;
      expect(table(R, 'intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;', C_CALL_RECTANGLE_INTERSECTION, C_PARAMS_RECTANGLE_INTERSECTION_WORDS)).toEqual([
        C_CALL_RECTANGLE_INTERSECTION, cls(R).classId, off('x'), off('y'), off('width'), off('height'),
      ]);
      expect(word(record('java/lang/Object', 'clone()Ljava/lang/Object;') + METHOD_C_CALL)).toBe(C_CALL_CLONE_ARRAY);
      expect(word(record('java/lang/Object', 'clone()Ljava/lang/Object;') + METHOD_C_PARAMS)).toBe(0);
    } finally {
      jvm.dispose();
    }
  });

  it('gives inflateBytes its number with the Inflater class id and the offsets of its buf, off, len, finished and needDict', () => {
    const jvm = newJvm(native);
    try {
      const INF = 'java/util/zip/Inflater';
      const inf = jvm.loader.loadBoot(INF)!;
      const m = inf.methods.get('inflateBytes(J[BII)I')!;
      expect(word(methodRecordAt(m.id) + METHOD_C_CALL)).toBe(C_CALL_INFLATE_BYTES);
      const off = (n: string, d: string): number => OBJECT_HEADER_BYTES + 8 * inf.findField(n, d)!.slot;
      expect(words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), C_PARAMS_INFLATE_BYTES_WORDS)).toEqual([
        C_CALL_INFLATE_BYTES, inf.classId, off('buf', '[B'), off('off', 'I'), off('len', 'I'), off('finished', 'Z'), off('needDict', 'Z'),
      ]);
      expect(tablesFor(jvm)!.cParams.get(C_CALL_INFLATE_BYTES)).toBe(word(methodRecordAt(m.id) + METHOD_C_PARAMS));
    } finally {
      jvm.dispose();
    }
  });

  it('keeps the number 0 while the table cannot be written, and gives it at the next class linked', () => {
    const jvm = standInJvm();
    try {
      jvm.loader.loadBoot('java/lang/Object');
      // the n-th table allocation of the link fails: an earlier one fails the link (OutOfMemoryError, the class
      // forgotten); the first n at which the link completes is the parameter table's, which leaves the method waiting
      let rect: JClass | undefined;
      for (let n = 1; rect === undefined; n++) {
        failTableAllocation(n);
        try {
          rect = jvm.loader.defineLibraryClass(RECT, rectangleBytes(['x', 'y', 'width', 'height']));
        } catch (e) {
          expect(isOutOfMemory(jvm, e), String(e)).toBe(true);
        } finally {
          failTableAllocation(undefined);
        }
        expect(n).toBeLessThan(100);
      }
      const m = rect.methods.get('<init>(IIII)V')!;
      const t = tablesFor(jvm)!;
      expect(word(methodRecordAt(m.id) + METHOD_C_CALL)).toBe(0);
      expect(word(methodRecordAt(m.id) + METHOD_C_PARAMS)).toBe(0);
      expect(t.waitingCCalls.get(m.id)).toBe(C_CALL_RECTANGLE_INIT);
      expect(t.cParams.has(C_CALL_RECTANGLE_INIT)).toBe(false);
      // a class of no other loader: not tried again
      jvm.loader.define('t/NotBoot', assembleClass('t/NotBoot', [init('java/lang/Object')], [], 'java/lang/Object'), null, null);
      expect(word(methodRecordAt(m.id) + METHOD_C_CALL)).toBe(0);
      // the next class of the class loader's own: written, and the number given
      jvm.loader.defineLibraryClass('t/Next', assembleClass('t/Next', [init('java/lang/Object')], [], 'java/lang/Object'));
      expect(word(methodRecordAt(m.id) + METHOD_C_CALL)).toBe(C_CALL_RECTANGLE_INIT);
      expect(words(word(methodRecordAt(m.id) + METHOD_C_PARAMS), C_PARAMS_RECTANGLE_INIT_WORDS)).toEqual(wantWords(rect));
      expect(t.waitingCCalls.has(m.id)).toBe(false);
    } finally {
      jvm.dispose();
    }
  });

  it('never names one Jvm\'s table, or its class ids, in another\'s records: a Rectangle on the first one\'s class and method ids gets the new layout', () => {
    // a Jvm open throughout keeps the directories, so that the first Jvm's records stay there, dead
    const keeper = newJvm(native);
    const first = standInJvm();
    const object1 = first.loader.loadBoot('java/lang/Object')!;
    const rect1 = first.loader.defineLibraryClass(RECT, rectangleBytes(['x', 'y', 'width', 'height']));
    // Freed class ids and method ids are given out again last freed first, a class's method ids in their order. A
    // disposed Jvm frees them in the order its classes were linked, so the second Jvm, which links Object first, takes
    // the ids of the first Jvm's last class. A pad linked after Rectangle with Object's one class id and as many methods
    // as Object leaves Rectangle's ids in the middle, where the second Jvm's Rectangle takes them back: its class id,
    // and its one method id (the stand-in has one method).
    const pad = first.loader.defineLibraryClass('t/Pad', assembleClass('t/Pad', Array.from({ length: object1.methods.size }, (_, k) => (
      { name: `p${k}`, desc: '()V', access: PUBLIC | STATIC, maxLocals: 0, code: [RETURN] }
    )), [], 'java/lang/Object'));
    expect(pad.methods.size).toBe(object1.methods.size);
    expect(rect1.methods.size).toBe(1);
    const m1 = rect1.methods.get('<init>(IIII)V')!;
    const table1 = word(methodRecordAt(m1.id) + METHOD_C_PARAMS);
    const want1 = wantWords(rect1);
    expect(words(table1, C_PARAMS_RECTANGLE_INIT_WORDS)).toEqual(want1);
    // the first table kept (by the Jvm open throughout) across the collection below, so that the second table is
    // written elsewhere and an old address left in a record would still read as the first layout
    const held = keepAlive(keeper);
    held.keep(table1 - TABLE_PAYLOAD);
    const t1 = tablesFor(first)!;
    first.dispose();
    expect(t1.cParams.size).toBe(0);
    expect(t1.waitingCCalls.size).toBe(0);
    // the dead record names nothing
    expect(word(methodRecordAt(m1.id) + METHOD_C_PARAMS)).toBe(0);
    expect(word(methodRecordAt(m1.id) + METHOD_C_CALL)).toBe(0);
    // the class ids are free again once a collection finds none of the first Jvm's objects; the table is freed with them
    collectNow();
    const second = standInJvm();
    try {
      second.loader.loadBoot('java/lang/Object');
      // the fields in another order, behind two more: another layout
      const rect2 = second.loader.defineLibraryClass(RECT, rectangleBytes(['pad', 'height', 'other', 'width', 'y', 'x']));
      const m2 = rect2.methods.get('<init>(IIII)V')!;
      // the same ids as the first Jvm's Rectangle
      expect(rect2.classId).toBe(rect1.classId);
      expect(m2.id).toBe(m1.id);
      const table2 = word(methodRecordAt(m2.id) + METHOD_C_PARAMS);
      const want2 = wantWords(rect2);
      expect(want2[5]).toBe(want1[5]);
      expect(want2.slice(1, 5)).not.toEqual(want1.slice(1, 5));
      expect(word(methodRecordAt(m2.id) + METHOD_C_CALL)).toBe(C_CALL_RECTANGLE_INIT);
      expect(words(table2, C_PARAMS_RECTANGLE_INIT_WORDS)).toEqual(want2);
      // the one live record that names a table is the second Jvm's, with its layout; the first table, still the first
      // layout, is named by no live record
      expect(table2).not.toBe(table1);
      expect(words(table1, C_PARAMS_RECTANGLE_INIT_WORDS)).toEqual(want1);
      const live = liveTables();
      expect(live.map((l) => l.id)).toEqual([m2.id]);
      expect(live[0]!.words).toEqual(want2);
      expect(live[0]!.at).toBe(table2);
      expect(live.some((l) => l.at === table1)).toBe(false);
      expect(tablesFor(second)!.cParams.get(C_CALL_RECTANGLE_INIT)).toBe(table2);
    } finally {
      held.release();
      second.dispose();
      keeper.dispose();
    }
  });
});

describe('the directories of a heap', () => {
  afterAll(() => {
    failTableAllocation(undefined);
    resetHeap();
  });

  it('are made whole or not at all, never writing over the header', async () => {
    const native = await moduleHeap();
    const header = (): number[] => Array.from(U32.subarray(0, HEAP_TABLE_CLASS / 4 + 1));
    const before = header();
    failTableAllocation(1);
    expect(() => newJvm(native)).toThrow(NoRoomForTables);
    expect(header()).toEqual(before);
    // the second directory fails: the first is garbage, and the header's table words and limits stay
    failTableAllocation(2);
    expect(() => newJvm(native)).toThrow(NoRoomForTables);
    const after = header();
    for (const w of [HEAP_CLASS_DIRECTORY, HEAP_CLASS_DIRECTORY_CAPACITY, HEAP_METHOD_DIRECTORY, HEAP_METHOD_DIRECTORY_CAPACITY, HEAP_TABLE_CLASS]) {
      expect(after[w / 4], `word ${w}`).toBe(0);
    }
    for (const w of [HEAP_LIMIT, HEAP_SIZE, HEAP_MAX, HEAP_STARTS, HEAP_STARTS_BYTES, HEAP_MARKS, HEAP_MARKS_BYTES]) expect(after[w / 4]).toBe(before[w / 4]);
    failTableAllocation(undefined);
    const jvm = newJvm(native);
    defineHierarchy(jvm);
    checkRecords(jvm, native);
    jvm.dispose();
  });
});

describe('a Jvm without the C module', () => {
  it('keeps no tables and allocates nothing for them', () => {
    resetHeap();
    const jvm = newJvm();
    defineHierarchy(jvm);
    expect([word(HEAP_CLASS_DIRECTORY), word(HEAP_METHOD_DIRECTORY), word(HEAP_TABLE_CLASS)]).toEqual([0, 0, 0]);
    expect(tablesFor(jvm)).toBeUndefined();
    for (const c of jvm.loader.classById) for (const m of c.methods.values()) expect(m.id).toBe(0);
    jvm.dispose();
    resetHeap();
  });

  it('refuses the module while the heap is not on its memory', async () => {
    resetHeap();
    const native = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
    expect(() => newJvm(native)).toThrow(/heap.*module's memory/);
    resetHeap();
  });
});
