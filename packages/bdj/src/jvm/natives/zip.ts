/*
 * Original code for Seikou: java.util.zip and java.util.jar natives of the BD-J virtual machine. ZipFile handles
 * stand for ZipArchives read whole from the Vfs. An Inflater's handle stands for a stream of zlib's inflate in the C
 * module (native/streams.ts, which finds the stream by the handle in the header's inflaters' table, and keeps its
 * Adler-32 in the stream's own state) when the JVM has one and the stream can be opened, else for a ZInflater over
 * zip.ts's inflateRaw coroutine; a Deflater's for zip.ts's DeflateEncoder; each with the zlib wrapper (RFC 1950) when nowrap is
 * false. The fields the JDK's C code updates (off, len, finished, needDict, setParams) are updated the same way, and a
 * corrupt stream's DataFormatException carries zlib's message whichever inflater ran.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { NativeResult } from '../interpreter';
import type { Jvm } from '../jvm';
import type { Vfs } from '../vfs';
import { DeflateEncoder, ZipArchive, ZipError, adler32, crc32, inflateRaw } from '../zip';
import type { InflateCoroutine, ZipEntry } from '../zip';
import type { NativeStream } from '../native/streams';
import { arrayLength, bytes, classOf, getInt, getRef, setInt } from '../object';
import { closeDeadInflaterStreams, closeStream, inflaterStream, inflaterStreamCount, openInflaterStream, streamAdler, streamInflate, streamReset } from '../native/streams';
import { perClass, slotOf } from './intrinsics/common';
import type { JArray, JObject, JValue } from '../values';
import type { NativeContext, NativeTable } from './index';
import { offHeap } from './unsafe';
import { byteArray, jsStr, none } from './util';
import { absolute, suspendRead } from './io';

interface ZipHandle {
  readonly archive: ZipArchive;
  byName: Map<string, ZipEntry> | null;
  /** The Vfs path it was opened from, and the ZipFile objects that have it open (zip_util's refs). */
  readonly path: string;
  refs: number;
  /** The file's size when opened; for a memory file, the buffer the archive reads (Vfs.peek). */
  readonly size: number;
  readonly peeked: Uint8Array | null;
}

interface Handles {
  next: bigint;
  readonly zips: Map<bigint, ZipHandle>;
  /** zip_util's cache of open zips: an open of a file that is open already, and unchanged, shares its handle. */
  readonly open: Map<string, bigint>;
  readonly entries: Map<bigint, ZipEntry>;
  /** The Inflaters on the TypeScript inflater, by handle (those with a C stream are the inflaters' table's). */
  readonly inflaters: Map<bigint, InflaterEntry>;
  readonly deflaters: Map<bigint, ZDeflater>;
  /** The class id of the JVM's java/util/zip/Inflater (the class loader's own), once asked for: what its C streams are entered under. */
  inflaterClass: number;
}

/**
 * The native state of an Inflater on the TypeScript inflater, made by its first `inflateBytes` (the first of its natives
 * handed the Inflater: `init` only gives out the handle, which carries nowrap, and an Inflater never inflated has no
 * state at all) when the JVM has no C module or no C stream can be opened for it (native/streams.ts openInflaterStream,
 * which records the Inflater and its handle in the inflaters' table otherwise). It records the Inflater (`at`) and its
 * ZInflater (`ts`) for the stream's life. It goes at `end`, at the JVM's disposal, or at the first collection that
 * finds the Inflater at `at` dead (the class library never ends the Inflater of a PNG decode, and finalizers do not
 * run); a C stream goes at the same times (closeDeadInflaterStreams).
 */
interface InflaterEntry {
  readonly nowrap: boolean;
  /** The Inflater's reference. */
  readonly at: number;
  ts: ZInflater;
}

/** The slots of the Inflater fields inflateBytes reads and writes, by the Inflater's class. */
const inflaterSlots = perClass((cls) => ({
  buf: slotOf(cls, 'buf', '[B'),
  off: slotOf(cls, 'off', 'I'),
  len: slotOf(cls, 'len', 'I'),
  finished: slotOf(cls, 'finished', 'Z'),
  needDict: slotOf(cls, 'needDict', 'Z'),
}));

/** zlib's return codes, as the C module's inflate answers them. */
const Z_STREAM_END = 1;
const Z_NEED_DICT = 2;
const Z_DATA_ERROR = -3;
const Z_MEM_ERROR = -4;
const Z_BUF_ERROR = -5;

const perVm = new WeakMap<Jvm, Handles>();

function handles(jvm: Jvm): Handles {
  let h = perVm.get(jvm);
  if (!h) {
    perVm.set(jvm, (h = { next: 1n, zips: new Map(), open: new Map(), entries: new Map(), inflaters: new Map(), deflaters: new Map(), inflaterClass: 0 }));
    const inflaters = h.inflaters;
    const owner = jvm.owner;
    jvm.natives.afterSweep((live) => {
      dropDeadInflaters(inflaters, live);
      closeDeadInflaterStreams(owner, live);
    });
  }
  return h;
}

/** The class id the JVM's Inflaters' C streams are entered under: its java/util/zip/Inflater's. */
function inflaterClassOf(jvm: Jvm, h: Handles): number {
  if (h.inflaterClass === 0) h.inflaterClass = jvm.bootClass('java/util/zip/Inflater').classId;
  return h.inflaterClass;
}

/** The C stream of the Inflater whose handle is `addr`, when the JVM has a C module and the Inflater one open; else null. */
function cStreamOf(jvm: Jvm, h: Handles, addr: bigint): NativeStream | null {
  return jvm.module === undefined ? null : inflaterStream(addr, inflaterClassOf(jvm, h));
}

/**
 * After a collection's sweep: forgets every Inflater on the TypeScript inflater the sweep freed (its C streams are
 * closed beside this, by closeDeadInflaterStreams, which gives back each one's slot, or the host's memory, and stops
 * keeping its window, so the next collection frees the window). Liveness is the Inflater's own: `at` is the object
 * inflateBytes was first called on, and a hook runs after every sweep, before anything is allocated, so the memory at
 * a dead `at` cannot yet be another object's. A live Inflater's state is not touched. Allocates nothing in the heap.
 */
function dropDeadInflaters(inflaters: Map<bigint, InflaterEntry>, live: (at: number) => boolean): void {
  for (const [id, e] of inflaters) if (!live(e.at)) inflaters.delete(id);
}

/**
 * The zips Java has open (ZipFile objects sharing one count once) and the archive bytes they keep beyond the Vfs's own
 * (a memory or /jdk/ file's archive reads the Vfs's bytes), each buffer counted once (Jvm.memoryStats); and the
 * Inflaters with native state (not yet ended, nor found dead by a collection).
 */
export function openZipStats(jvm: Jvm): { readonly handles: number; readonly bytes: number; readonly inflaters: number } {
  const h = perVm.get(jvm);
  const zips = h?.zips;
  const vfsOwn = jvm.opts.vfs?.buffers() ?? new Set<ArrayBufferLike>();
  const buffers = new Set<ArrayBufferLike>();
  for (const z of zips?.values() ?? []) if (!vfsOwn.has(z.archive.bytes.buffer)) buffers.add(z.archive.bytes.buffer);
  let bytes = 0;
  for (const b of buffers) bytes += b.byteLength;
  return { handles: zips?.size ?? 0, bytes, inflaters: (h?.inflaters.size ?? 0) + inflaterStreamCount(jvm.owner) };
}

const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);

/** The bytes of a Java byte[] range, as an unsigned view. */
function bytesOf(a: JValue, off = 0, len?: number): Uint8Array {
  const d = bytes(a as JArray);
  return new Uint8Array(d.buffer, d.byteOffset + off, len ?? d.length - off);
}

function checkRange(jvm: Jvm, a: JValue, off: number, len: number): NativeResult | null {
  if (a === null) return jvm.throwNew('java/lang/NullPointerException');
  const n = arrayLength(a as JArray);
  if (off < 0 || len < 0 || off + len > n) return jvm.throwNew('java/lang/ArrayIndexOutOfBoundsException');
  return null;
}

/** A whole Vfs file; disc files arrive through a promise. */
function readWhole(vfs: Vfs, path: string): Uint8Array | Promise<Uint8Array> | null {
  const h = vfs.open(path, 'r');
  if (!h) return null;
  const out = new Uint8Array(h.size());
  const step = (pos: number): Uint8Array | Promise<Uint8Array> => {
    while (pos < out.length) {
      const r = vfs.read(h, out, pos, out.length - pos);
      if (typeof r !== 'number') return r.then((n) => (n <= 0 ? out.subarray(0, pos) : step(pos + n)));
      if (r <= 0) break;
      pos += r;
    }
    vfs.close(h);
    return out.subarray(0, pos);
  };
  return step(0);
}

/** A corrupt stream, with zlib's message for it (Java's DataFormatException). */
export class DataFormat extends Error {}

/**
 * zlib's inflate over inflateRaw: the RFC 1950 header and Adler-32 trailer unless nowrap, with zlib's messages for a
 * corrupt stream. A header that asks for a preset dictionary sets needDict with its two bytes consumed, and every later
 * call consumes nothing and returns 0 (a dictionary is never set). The Inflater natives' inflater when the C module's
 * is not there; tests hold it to the C module's.
 */
export class ZInflater {
  private raw: InflateCoroutine = inflateRaw();
  /** The bytes inflateRaw holds, of which its `remaining` are the unconsumed tail. */
  private window = new Uint8Array(0);
  private header: number[] = [];
  private trailer: number[] = [];
  /** Input not yet handed to the header, the body or the trailer. */
  private pend = new Uint8Array(0);
  private phase: 'header' | 'dict' | 'body' | 'trailer' | 'done';
  adler = 1;
  needDict = false;
  /** The Java buffer range the unconsumed bytes came from, so a repeated call does not feed them twice. */
  last: { buf: JValue; off: number; len: number } | null = null;

  constructor(readonly nowrap: boolean) {
    this.phase = nowrap ? 'body' : 'header';
  }

  get finished(): boolean {
    return this.phase === 'done';
  }

  /** Unconsumed input bytes, as zlib's avail_in counts them. */
  get remaining(): number {
    return this.pend.length + (this.phase === 'body' ? this.raw.remaining : 0);
  }

  give(input: Uint8Array): void {
    if (input.length === 0) return;
    const merged = new Uint8Array(this.pend.length + input.length);
    merged.set(this.pend);
    merged.set(input, this.pend.length);
    this.pend = merged;
  }

  inflate(out: Uint8Array, offset: number, length: number): number {
    if (this.phase === 'dict') return 0;
    if (this.phase === 'header') {
      while (this.header.length < 2 && this.pend.length > 0) {
        this.header.push(this.pend[0]!);
        this.pend = this.pend.subarray(1);
      }
      if (this.header.length < 2) return 0;
      const [cmf, flg] = this.header as [number, number];
      if (((cmf << 8) | flg) % 31 !== 0) throw new DataFormat('incorrect header check');
      if ((cmf & 15) !== 8) throw new DataFormat('unknown compression method');
      if ((cmf >> 4) + 8 > 15) throw new DataFormat('invalid window size');
      if (flg & 0x20) {
        this.phase = 'dict';
        this.needDict = true;
        return 0;
      }
      this.phase = 'body';
    }
    let n = 0;
    if (this.phase === 'body') {
      if (this.pend.length > 0) {
        const tail = this.window.subarray(this.window.length - this.raw.remaining);
        const merged = new Uint8Array(tail.length + this.pend.length);
        merged.set(tail);
        merged.set(this.pend, tail.length);
        this.window = merged;
        this.raw.push(this.pend);
        this.pend = new Uint8Array(0);
      }
      try {
        n = this.raw.pull(out, offset, length);
      } catch (e) {
        if (e instanceof ZipError) throw new DataFormat(e.message.replace(/^inflate: /, ''));
        throw e;
      }
      if (!this.nowrap) this.adler = adler32(out, offset, offset + n, this.adler);
      if (!this.raw.finished) return n;
      this.pend = this.window.slice(this.window.length - this.raw.remaining);
      this.window = new Uint8Array(0);
      this.phase = this.nowrap ? 'done' : 'trailer';
    }
    if (this.phase === 'trailer') {
      while (this.trailer.length < 4 && this.pend.length > 0) {
        this.trailer.push(this.pend[0]!);
        this.pend = this.pend.subarray(1);
      }
      if (this.trailer.length < 4) return n;
      const [a, b, c, d] = this.trailer as [number, number, number, number];
      if ((((a << 24) | (b << 16) | (c << 8) | d) >>> 0) !== this.adler) throw new DataFormat('incorrect data check');
      this.phase = 'done';
    }
    return n;
  }
}

class ZDeflater {
  enc: DeflateEncoder;
  private headerDone: boolean;
  private trailerDone = false;
  adler = 1;

  constructor(
    public level: number,
    readonly nowrap: boolean,
  ) {
    this.enc = new DeflateEncoder(level);
    this.headerDone = nowrap;
  }

  /** Output queued before and after the encoder's: the zlib header and trailer. */
  private head: number[] = [];
  private tail: number[] = [];

  /** Input arrived since the last flush. */
  dirty = false;

  write(data: Uint8Array): void {
    // zlib refuses input once finishing; the JDK does not check, so it is dropped here.
    if (this.trailerDone || this.enc.done) return;
    this.header();
    if (!this.nowrap) this.adler = adler32(data, 0, data.length, this.adler);
    this.enc.write(data);
    if (data.length > 0) this.dirty = true;
  }

  flush(): void {
    this.header();
    if (this.dirty) this.enc.flush();
    this.dirty = false;
  }

  private header(): void {
    if (!this.headerDone) {
      this.headerDone = true;
      const flevel = this.level === 0 || this.level === 1 ? 0 : this.level >= 2 && this.level <= 5 ? 1 : this.level === 9 ? 3 : 2;
      const cmf = 0x78;
      let flg = flevel << 6;
      flg += (31 - (((cmf << 8) | flg) % 31)) % 31;
      this.head.push(cmf, flg);
    }
  }

  finish(): void {
    this.header();
    this.enc.finish();
    if (!this.trailerDone) {
      this.trailerDone = true;
      if (this.nowrap) return;
      const a = this.adler;
      this.tail.push(a >>> 24, (a >>> 16) & 0xff, (a >>> 8) & 0xff, a & 0xff);
    }
  }

  get done(): boolean {
    return this.enc.done && this.head.length === 0 && this.tail.length === 0;
  }

  read(out: Uint8Array, offset: number, length: number): number {
    let n = 0;
    while (n < length && this.head.length > 0) out[offset + n++] = this.head.shift()!;
    n += this.enc.read(out, offset + n, length - n);
    if (this.enc.done) while (n < length && this.tail.length > 0) out[offset + n++] = this.tail.shift()!;
    return n;
  }
}

function zipException(jvm: Jvm, message: string): NativeResult {
  return jvm.throwNew('java/util/zip/ZipException', message);
}

function zipOf(ctx: NativeContext, h: JValue): ZipHandle | null {
  return handles(ctx.jvm).zips.get(h as bigint) ?? null;
}

function entryOf(ctx: NativeContext, h: JValue): ZipEntry {
  const e = handles(ctx.jvm).entries.get(h as bigint);
  if (!e) throw new Error(`no zip entry ${String(h)}`);
  return e;
}

function newEntryHandle(jvm: Jvm, e: ZipEntry): bigint {
  const h = handles(jvm);
  const id = h.next++;
  h.entries.set(id, e);
  return id;
}

function isMetaName(name: string): boolean {
  return name.length >= 9 && name.slice(0, 9).toUpperCase() === 'META-INF/';
}

/**
 * Registers the java.util.zip natives (ZipFile, Inflater, Deflater, CRC32, Adler32) and the java.util.jar one
 * (JarFile.getMetaInfEntryNames) over zip.ts, as the JDK's zip_util.c behaves: open zips of an unchanged file share a
 * handle, and the error messages are its own.
 */
export function registerZipNatives(natives: NativeTable): void {
  natives.register({
    'java/util/zip/ZipFile.initIDs()V': none,
    'java/util/zip/ZipFile.open(Ljava/lang/String;IJZ)J': (ctx, name) => {
      const jvm = ctx.jvm;
      if (name === null) return jvm.throwNew('java/lang/NullPointerException');
      const vfs = jvm.opts.vfs;
      const path = absolute(jsStr(jvm, name));
      const h = handles(jvm);
      // ZIP_Get_From_Cache: the same file, unchanged since (a memory file's peeked buffer is never written again)
      const peeked = vfs?.peek(path) ?? null;
      const cachedId = h.open.get(path);
      const cached = cachedId === undefined ? undefined : h.zips.get(cachedId);
      if (cachedId !== undefined && cached && vfs) {
        const same = peeked
          ? cached.peeked !== null && cached.peeked.buffer === peeked.buffer && cached.peeked.byteOffset === peeked.byteOffset && cached.peeked.length === peeked.length
          : cached.peeked === null && vfs.stat(path)?.size === cached.size;
        if (same) {
          cached.refs++;
          return cachedId;
        }
      }
      const data = peeked ?? (vfs ? readWhole(vfs, path) : null);
      const open = (bytes: Uint8Array | null): NativeResult => {
        if (bytes === null) return zipException(jvm, 'No such file or directory');
        if (bytes.length === 0) return zipException(jvm, 'zip file is empty');
        let archive: ZipArchive;
        try {
          archive = ZipArchive.open(bytes);
        } catch (e) {
          if (!(e instanceof ZipError)) throw e;
          return zipException(jvm, e.message.includes('end of central directory') ? 'zip END header not found' : 'invalid CEN header (bad signature)');
        }
        const id = h.next++;
        h.zips.set(id, { archive, byName: null, path, refs: 1, size: bytes.length, peeked });
        h.open.set(path, id);
        return id;
      };
      // A read error leaves zip_util's message unset, so the JDK's ZipFile.open throws its generic ZipException.
      return data instanceof Promise ? suspendRead(jvm, data, 'java/util/zip/ZipException', open, 'error in opening zip file') : open(data);
    },
    'java/util/zip/ZipFile.getTotal(J)I': (ctx, h) => zipOf(ctx, h)?.archive.list.length ?? 0,
    'java/util/zip/ZipFile.startsWithLOC(J)Z': (ctx, h) => (zipOf(ctx, h)?.archive.startsWithLoc ? 1 : 0),
    'java/util/zip/ZipFile.getManifestNum(J)I': (ctx, h) =>
      zipOf(ctx, h)?.archive.list.filter((e) => e.name.toUpperCase() === 'META-INF/MANIFEST.MF').length ?? 0,
    'java/util/zip/ZipFile.getEntry(J[B)J': (ctx, h, name) => {
      const z = zipOf(ctx, h);
      if (!z || name === null) return 0n;
      if (!z.byName) {
        z.byName = new Map();
        for (const e of z.archive.list) if (!z.byName.has(latin1(e.nameBytes))) z.byName.set(latin1(e.nameBytes), e);
      }
      const e = z.byName.get(latin1(bytesOf(name)));
      return e ? newEntryHandle(ctx.jvm, e) : 0n;
    },
    'java/util/zip/ZipFile.getNextEntry(JI)J': (ctx, h, i) => {
      const e = zipOf(ctx, h)?.archive.list[i as number];
      return e ? newEntryHandle(ctx.jvm, e) : 0n;
    },
    'java/util/zip/ZipFile.freeEntry(JJ)V': (ctx, _h, e) => void handles(ctx.jvm).entries.delete(e as bigint),
    'java/util/zip/ZipFile.getEntryTime(J)J': (ctx, e) => BigInt(entryOf(ctx, e).dosTime),
    'java/util/zip/ZipFile.getEntryCrc(J)J': (ctx, e) => BigInt(entryOf(ctx, e).crc),
    'java/util/zip/ZipFile.getEntryCSize(J)J': (ctx, e) => BigInt(entryOf(ctx, e).compressedSize),
    'java/util/zip/ZipFile.getEntrySize(J)J': (ctx, e) => BigInt(entryOf(ctx, e).size),
    'java/util/zip/ZipFile.getEntryMethod(J)I': (ctx, e) => entryOf(ctx, e).method,
    'java/util/zip/ZipFile.getEntryFlag(J)I': (ctx, e) => entryOf(ctx, e).flag,
    'java/util/zip/ZipFile.getEntryBytes(JI)[B': (ctx, e, type) => {
      const entry = entryOf(ctx, e);
      const b = type === 0 ? entry.nameBytes : type === 1 ? entry.extra : entry.comment;
      return type !== 0 && b.length === 0 ? null : byteArray(ctx.jvm, b);
    },
    'java/util/zip/ZipFile.getCommentBytes(J)[B': (ctx, h) => {
      const c = zipOf(ctx, h)?.archive.comment;
      return c && c.length > 0 ? byteArray(ctx.jvm, c) : null;
    },
    'java/util/zip/ZipFile.read(JJJ[BII)I': (ctx, h, e, pos, b, off, len) => {
      const z = zipOf(ctx, h);
      const bad = checkRange(ctx.jvm, b, off as number, len as number);
      if (bad) return bad;
      if (!z) return zipException(ctx.jvm, 'ZipFile closed');
      let raw: Uint8Array;
      try {
        raw = z.archive.raw(entryOf(ctx, e));
      } catch (err) {
        if (err instanceof ZipError) return zipException(ctx.jvm, 'invalid LOC header (bad signature)');
        throw err;
      }
      const p = Number(pos as bigint);
      if (p < 0 || p > raw.length - 1) return zipException(ctx.jvm, 'ZIP_Read: specified offset out of range');
      const n = Math.min(len as number, raw.length - p);
      bytesOf(b).set(raw.subarray(p, p + n), off as number);
      return n;
    },
    // ZIP_Close: the archive goes once no ZipFile has it open
    'java/util/zip/ZipFile.close(J)V': (ctx, id) => {
      const h = handles(ctx.jvm);
      const z = h.zips.get(id as bigint);
      if (!z || --z.refs > 0) return;
      h.zips.delete(id as bigint);
      if (h.open.get(z.path) === id) h.open.delete(z.path);
    },
    'java/util/zip/ZipFile.getZipMessage(J)Ljava/lang/String;': () => null,
    'java/util/jar/JarFile.getMetaInfEntryNames()[Ljava/lang/String;': (ctx, self) => {
      const jvm = ctx.jvm;
      const z = zipOf(ctx, jvm.getField(self as JObject, 'jzfile', 'J'));
      const names = z?.archive.list.filter((e) => isMetaName(e.name)).map((e) => jvm.heap.newString(e.name)) ?? [];
      return names.length === 0 ? null : jvm.newArray(jvm.bootClass('java/lang/String'), names);
    },

    'java/util/zip/Inflater.initIDs()V': none,
    // the handle only (nowrap in its low bit): the state is made by the first inflateBytes, which has the Inflater
    'java/util/zip/Inflater.init(Z)J': (ctx, nowrap) => (handles(ctx.jvm).next++ << 1n) | (nowrap === 1 ? 1n : 0n),
    'java/util/zip/Inflater.setDictionary(J[BII)V': (ctx) => ctx.jvm.throwNew('java/lang/IllegalArgumentException', 'preset dictionaries are not supported'),
    'java/util/zip/Inflater.inflateBytes(J[BII)I': (ctx, self, addr, b, off, len) => {
      const jvm = ctx.jvm;
      const bad = checkRange(jvm, b, off as number, len as number);
      if (bad) return bad;
      const h = handles(jvm);
      const o = self as JObject;
      const id = addr as bigint;
      let stream = cStreamOf(jvm, h, id);
      let e = stream === null ? h.inflaters.get(id) : undefined;
      if (stream === null && e === undefined) {
        // an ended Inflater never gets here (Java's ensureOpen throws first): this is the Inflater's first inflate
        const nowrap = (id & 1n) === 1n;
        if (jvm.module !== undefined) stream = openInflaterStream(jvm, id, nowrap, inflaterClassOf(jvm, h), o);
        if (stream === null) h.inflaters.set(id, (e = { nowrap, at: o, ts: new ZInflater(nowrap) }));
      }
      const slots = inflaterSlots(classOf(o));
      const buf = getRef(o, slots.buf) as JArray | null;
      const inOff = getInt(o, slots.off);
      const inLen = getInt(o, slots.len);
      if (stream !== null) {
        const a = streamInflate(stream, buf, buf === null ? 0 : inOff, buf === null ? 0 : inLen, b as JArray, off as number, len as number);
        // C refuses, having written nothing, a forged window, an input range the Inflater's buf, off and len fields name
        // that is not inside a byte[] (reflection can set them), and an output that is no byte[]: Java sees InternalError.
        // Otherwise zlib answers nothing but these for a stream set up as this one is
        if (a.code !== 0) return jvm.throwNew('java/lang/InternalError', `inflate: the C module refused the call (${a.code})`);
        if (a.zlib === Z_DATA_ERROR) {
          if (a.message === null) return jvm.throwNew('java/lang/InternalError', 'inflate: zlib ended with a message not on the list');
          // getAdler then answers what ZInflater's does (the C stream keeps it so): the sum over every byte inflated when
          // the trailer is wrong, the sum before this call for a fault inside the data
          return jvm.throwNew('java/util/zip/DataFormatException', a.message);
        }
        if (a.zlib === Z_MEM_ERROR) return jvm.throwNew('java/lang/OutOfMemoryError');
        if (a.zlib < 0 && a.zlib !== Z_BUF_ERROR) return jvm.throwNew('java/lang/InternalError', `inflate: zlib answered ${a.zlib}`);
        const consumed = buf === null ? 0 : a.consumed;
        setInt(o, slots.off, inOff + consumed);
        setInt(o, slots.len, inLen - consumed);
        if (a.zlib === Z_STREAM_END) setInt(o, slots.finished, 1);
        if (a.zlib === Z_NEED_DICT) setInt(o, slots.needDict, 1);
        return a.written;
      }
      const inf = e!.ts;
      const last = inf.last;
      if (!(last && last.buf === buf && last.off === inOff && last.len === inLen && inf.remaining === inLen) && inLen > 0 && buf !== null) {
        inf.give(bytesOf(buf, inOff, inLen).slice());
      }
      let n: number;
      try {
        n = inf.inflate(bytesOf(b), off as number, len as number);
      } catch (err) {
        if (err instanceof DataFormat) return jvm.throwNew('java/util/zip/DataFormatException', err.message);
        throw err;
      }
      const consumed = Math.max(0, inLen - inf.remaining);
      setInt(o, slots.off, inOff + consumed);
      setInt(o, slots.len, inLen - consumed);
      inf.last = { buf, off: inOff + consumed, len: inLen - consumed };
      if (inf.finished) setInt(o, slots.finished, 1);
      if (inf.needDict) setInt(o, slots.needDict, 1);
      return n;
    },
    'java/util/zip/Inflater.getAdler(J)I': (ctx, addr) => {
      const h = handles(ctx.jvm);
      const stream = cStreamOf(ctx.jvm, h, addr as bigint);
      return (stream !== null ? streamAdler(stream) : (h.inflaters.get(addr as bigint)?.ts.adler ?? 1)) | 0;
    },
    'java/util/zip/Inflater.reset(J)V': (ctx, addr) => {
      const h = handles(ctx.jvm);
      const stream = cStreamOf(ctx.jvm, h, addr as bigint);
      const e = h.inflaters.get(addr as bigint);
      if (stream !== null) streamReset(stream);
      else if (e !== undefined) e.ts = new ZInflater(e.nowrap);
    },
    'java/util/zip/Inflater.end(J)V': (ctx, addr) => {
      const h = handles(ctx.jvm);
      const stream = cStreamOf(ctx.jvm, h, addr as bigint);
      if (stream !== null) closeStream(stream);
      h.inflaters.delete(addr as bigint);
    },

    'java/util/zip/Deflater.initIDs()V': none,
    'java/util/zip/Deflater.init(IIZ)J': (ctx, level, _strategy, nowrap) => {
      const h = handles(ctx.jvm);
      const id = h.next++;
      h.deflaters.set(id, new ZDeflater(level as number, nowrap === 1));
      return id;
    },
    'java/util/zip/Deflater.setDictionary(J[BII)V': (ctx) => ctx.jvm.throwNew('java/lang/IllegalArgumentException', 'preset dictionaries are not supported'),
    'java/util/zip/Deflater.deflateBytes(J[BIII)I': (ctx, self, addr, b, off, len, flush) => {
      const jvm = ctx.jvm;
      const bad = checkRange(jvm, b, off as number, len as number);
      if (bad) return bad;
      const def = handles(jvm).deflaters.get(addr as bigint);
      if (!def) return jvm.throwNew('java/lang/NullPointerException');
      const o = self as JObject;
      if (jvm.getField(o, 'setParams', 'Z') === 1) {
        def.level = jvm.getField(o, 'level', 'I') as number;
        def.enc.level = def.level;
        jvm.setField(o, 'setParams', 'Z', 0);
        return 0;
      }
      const buf = jvm.getField(o, 'buf', '[B');
      const inOff = jvm.getField(o, 'off', 'I') as number;
      const inLen = jvm.getField(o, 'len', 'I') as number;
      if (inLen > 0 && buf !== null) def.write(bytesOf(buf, inOff, inLen));
      jvm.setField(o, 'off', 'I', inOff + inLen);
      jvm.setField(o, 'len', 'I', 0);
      if (jvm.getField(o, 'finish', 'Z') === 1) def.finish();
      else if (flush !== 0) def.flush();
      const n = def.read(bytesOf(b), off as number, len as number);
      if (def.done) jvm.setField(o, 'finished', 'Z', 1);
      return n;
    },
    'java/util/zip/Deflater.getAdler(J)I': (ctx, addr) => (handles(ctx.jvm).deflaters.get(addr as bigint)?.adler ?? 1) | 0,
    'java/util/zip/Deflater.reset(J)V': (ctx, addr) => {
      const h = handles(ctx.jvm);
      const def = h.deflaters.get(addr as bigint);
      if (def) h.deflaters.set(addr as bigint, new ZDeflater(def.level, def.nowrap));
    },
    'java/util/zip/Deflater.end(J)V': (ctx, addr) => void handles(ctx.jvm).deflaters.delete(addr as bigint),

    'java/util/zip/CRC32.update(II)I': (_ctx, crc, b) => crc32(new Uint8Array([(b as number) & 0xff]), 0, 1, (crc as number) >>> 0) | 0,
    'java/util/zip/CRC32.updateBytes(I[BII)I': (ctx, crc, b, off, len) =>
      checkRange(ctx.jvm, b, off as number, len as number) ?? crc32(bytesOf(b), off as number, (off as number) + (len as number), (crc as number) >>> 0) | 0,
    'java/util/zip/CRC32.updateByteBuffer(IJII)I': (ctx, crc, addr, off, len) => {
      const m = direct(ctx.jvm, addr as bigint, off as number, len as number);
      return m ? crc32(m, 0, m.length, (crc as number) >>> 0) | 0 : ctx.jvm.throwNew('java/lang/InternalError', 'bad direct buffer address');
    },
    'java/util/zip/Adler32.update(II)I': (_ctx, a, b) => adler32(new Uint8Array([(b as number) & 0xff]), 0, 1, (a as number) >>> 0) | 0,
    'java/util/zip/Adler32.updateBytes(I[BII)I': (ctx, a, b, off, len) =>
      checkRange(ctx.jvm, b, off as number, len as number) ?? adler32(bytesOf(b), off as number, (off as number) + (len as number), (a as number) >>> 0) | 0,
    'java/util/zip/Adler32.updateByteBuffer(IJII)I': (ctx, a, addr, off, len) => {
      const m = direct(ctx.jvm, addr as bigint, off as number, len as number);
      return m ? adler32(m, 0, m.length, (a as number) >>> 0) | 0 : ctx.jvm.throwNew('java/lang/InternalError', 'bad direct buffer address');
    },
  });
}

function direct(jvm: Jvm, addr: bigint, off: number, len: number): Uint8Array | null {
  const b = offHeap(jvm, addr + BigInt(off), len);
  return b ? new Uint8Array(b.view.buffer, b.view.byteOffset + b.offset, len) : null;
}
