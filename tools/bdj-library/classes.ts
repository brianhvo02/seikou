/*
 * Original code for Seikou: counts over the class files of Java archives, for the typed verifier's measurements.
 * Written from the class-file format of the Java Virtual Machine Specification, Java SE 8 (chapter 4, and chapter 6
 * for the instructions' lengths); no other JVM's source was read.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/**
 * npm run bdj-library:classes -- [--distinct]
 *
 * Counts the class files of the three class-library jars and of every jar of the library copies
 * ($BDJ_LIBRARY_DIR/discs/*, every `.jar` under each disc, BACKUP included): classes, class-file versions, methods
 * with code, bytes of code, jsr and ret instructions, methods with a jsr, methods with a StackMapTable, methods the
 * structural check (packages/bdj/src/jvm/native/code-check.ts) refuses, and methods it marks for a return of the
 * wrong kind. --distinct counts each class file once by its bytes (classHash) across the whole library. It prints
 * counts only, never a disc, file, class or method name. Without the copies it says so and exits 0.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClassFile } from '@seikou/bdj/jvm/classfile';
import { checkCode, descriptorSlots, OPCODE_LENGTH } from '@seikou/bdj/jvm/native/code-check';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { libraryDir } from './classify';

/** What classCounts measures over a set of jars. */
export interface ClassCounts {
  /** Class files (`.class` entries). */
  classes: number;
  /** Class files by major version. */
  versions: Record<number, number>;
  /** Methods with a Code attribute. */
  methods: number;
  /** Bytes of bytecode over those methods. */
  codeBytes: number;
  /** jsr and jsr_w instructions. */
  jsr: number;
  /** ret instructions, wide ret included. */
  ret: number;
  /** Methods with at least one jsr or jsr_w. */
  jsrMethods: number;
  /** Methods whose Code attribute carries a StackMapTable. */
  stackMapTable: number;
  /** Methods the structural check refuses. */
  structuralRejects: number;
  /** Methods the structural check accepts with at least one return instruction of another kind than the descriptor's. */
  wrongReturns: number;
}

const ACC_STATIC = 0x0008;

/** A class file's hash: FNV-1a 64 over its bytes, as 16 hex digits. */
export function classHash(bytes: Uint8Array): string {
  // four 16-bit limbs, low first; the prime is 2^40 + 0x1b3
  let h0 = 0x2325, h1 = 0x8422, h2 = 0x9ce4, h3 = 0xcbf2;
  for (let i = 0; i < bytes.length; i++) {
    h0 ^= bytes[i]!;
    // h * 0x1b3 + (h << 40), mod 2^64: h's bits 0 to 7 land in limb 2's high byte, bits 8 to 23 in limb 3
    const a0 = h0 * 0x1b3;
    const a1 = h1 * 0x1b3 + (a0 >>> 16);
    const a2 = h2 * 0x1b3 + (a1 >>> 16) + ((h0 & 0xff) << 8);
    const a3 = h3 * 0x1b3 + (a2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
    h0 = a0 & 0xffff;
    h1 = a1 & 0xffff;
    h2 = a2 & 0xffff;
    h3 = a3 & 0xffff;
  }
  const hex = (v: number): string => v.toString(16).padStart(4, '0');
  return hex(h3) + hex(h2) + hex(h1) + hex(h0);
}

/** The jsr and ret instructions of a method's code, walked by each instruction's length. */
export function walkCode(code: Uint8Array): { jsr: number; ret: number } {
  let jsr = 0;
  let ret = 0;
  let pc = 0;
  while (pc < code.length) {
    const op = code[pc]!;
    let len = OPCODE_LENGTH[op]!;
    if (op === 0xa8 || op === 0xc9) jsr++;
    else if (op === 0xa9) ret++;
    if (op === 0xc4) { // wide
      const sub = code[pc + 1];
      if (sub === 0xa9) ret++;
      len = sub === 0x84 ? 6 : 4;
    } else if (op === 0xaa || op === 0xab) {
      const at = (pc + 4) & ~3;
      if (at + 12 > code.length) break;
      const v = new DataView(code.buffer, code.byteOffset + at);
      len = op === 0xaa ? at - pc + 12 + 4 * (v.getInt32(8) - v.getInt32(4) + 1) : at - pc + 8 + 8 * v.getInt32(4);
    }
    if (len <= 0) break; // an undefined opcode: the structural check refuses the method
    pc += len;
  }
  return { jsr, ret };
}

/** For each method in order, whether its Code attribute carries a StackMapTable (§4.7.4); read from the bytes. */
function stackMapTables(bytes: Uint8Array): boolean[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let p = 8;
  const count = v.getUint16(p); p += 2;
  const utf8 = new Map<number, string>();
  for (let i = 1; i < count; i++) {
    const tag = v.getUint8(p++);
    switch (tag) {
      case 1: {
        const n = v.getUint16(p);
        if (n === 13 || n === 4) utf8.set(i, String.fromCharCode(...bytes.subarray(p + 2, p + 2 + n)));
        p += 2 + n;
        break;
      }
      case 3: case 4: case 9: case 10: case 11: case 12: case 18: p += 4; break;
      case 5: case 6: p += 8; i++; break;
      case 7: case 8: case 16: p += 2; break;
      case 15: p += 3; break;
      default: throw new Error(`constant tag ${tag}`);
    }
  }
  p += 6;
  p += 2 + 2 * v.getUint16(p);
  const skipAttributes = (): void => {
    const n = v.getUint16(p); p += 2;
    for (let i = 0; i < n; i++) p += 6 + v.getUint32(p + 2);
  };
  const fields = v.getUint16(p); p += 2;
  for (let i = 0; i < fields; i++) { p += 6; skipAttributes(); }
  const out: boolean[] = [];
  const methods = v.getUint16(p); p += 2;
  for (let i = 0; i < methods; i++) {
    p += 6;
    let has = false;
    const n = v.getUint16(p); p += 2;
    for (let a = 0; a < n; a++) {
      const len = v.getUint32(p + 2);
      if (utf8.get(v.getUint16(p)) === 'Code') {
        let q = p + 6 + 4;
        q += 4 + v.getUint32(q);
        q += 2 + 8 * v.getUint16(q);
        const m = v.getUint16(q); q += 2;
        for (let k = 0; k < m; k++) {
          if (utf8.get(v.getUint16(q)) === 'StackMapTable') has = true;
          q += 6 + v.getUint32(q + 2);
        }
      }
      p += 6 + len;
    }
    out.push(has);
  }
  return out;
}

/** An empty set of counts. */
function emptyCounts(): ClassCounts {
  return { classes: 0, versions: {}, methods: 0, codeBytes: 0, jsr: 0, ret: 0, jsrMethods: 0, stackMapTable: 0, structuralRejects: 0, wrongReturns: 0 };
}

/** Adds one class file's counts to `c`. */
function countClass(c: ClassCounts, bytes: Uint8Array): void {
  const cf = parseClassFile(bytes);
  const maps = stackMapTables(bytes);
  c.classes++;
  c.versions[cf.major] = (c.versions[cf.major] ?? 0) + 1;
  cf.methods.forEach((m, i) => {
    const code = m.code;
    if (code === null) return;
    c.methods++;
    c.codeBytes += code.code.length;
    if (maps[i]) c.stackMapTable++;
    const w = walkCode(code.code);
    c.jsr += w.jsr;
    c.ret += w.ret;
    if (w.jsr > 0) c.jsrMethods++;
    const slots = descriptorSlots(m.desc);
    const verdict = checkCode({
      code: code.code,
      maxStack: code.maxStack,
      maxLocals: code.maxLocals,
      handlers: code.handlers,
      argSlots: (slots?.args ?? 0) + ((m.access & ACC_STATIC) !== 0 ? 0 : 1),
      desc: m.desc,
      cp: cf.cp,
    });
    if (!verdict.ok) c.structuralRejects++;
    else if (verdict.wrongReturns.length > 0) c.wrongReturns++;
  });
}

/**
 * Counts the class files of `jars` (see ClassCounts). With `distinct`, a class file whose bytes were already counted
 * (in these jars or an earlier call given the same `seen`) is skipped.
 */
export function classCounts(jars: readonly Uint8Array[], opts: { distinct?: boolean; seen?: Set<string> } = {}): ClassCounts {
  const c = emptyCounts();
  const seen = opts.seen ?? new Set<string>();
  for (const jar of jars) {
    const zip = ZipArchive.open(jar);
    for (const name of zip.names) {
      if (!name.endsWith('.class')) continue;
      const bytes = zip.read(name);
      if (bytes === null) throw new Error('a class entry could not be read');
      if (opts.distinct) {
        const h = classHash(bytes);
        if (seen.has(h)) continue;
        seen.add(h);
      }
      countClass(c, bytes);
    }
  }
  return c;
}

/** Every `.jar` file under `dir`, at any depth, in a stable order. */
function jarsUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...jarsUnder(p));
    else if (e.toLowerCase().endsWith('.jar')) out.push(p);
  }
  return out;
}

/** Adds `b`'s counts to `a`. */
function add(a: ClassCounts, b: ClassCounts): void {
  for (const k of ['classes', 'methods', 'codeBytes', 'jsr', 'ret', 'jsrMethods', 'stackMapTable', 'structuralRejects', 'wrongReturns'] as const) a[k] += b[k];
  for (const [v, n] of Object.entries(b.versions)) a.versions[Number(v)] = (a.versions[Number(v)] ?? 0) + n;
}

function main(argv: readonly string[]): void {
  const distinct = argv.includes('--distinct');
  const unknown = argv.filter((a) => a !== '--distinct');
  if (unknown.length > 0) {
    console.error('usage: npm run bdj-library:classes -- [--distinct]');
    process.exit(2);
  }
  const print = (label: string, c: ClassCounts): void => console.log(`${label}: ${JSON.stringify(c)}`);
  const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
  for (const jar of ['rt-bdj.jar', 'libbluray-j2se.jar', 'libbluray-awt-j2se.jar']) {
    print(jar, classCounts([new Uint8Array(readFileSync(join(lib, jar)))]));
  }
  const discs = join(libraryDir(), 'discs');
  if (!existsSync(discs)) {
    console.log('library copies: absent');
    return;
  }
  const total = emptyCounts();
  const seen = new Set<string>();
  let discCount = 0;
  let jarCount = 0;
  for (const d of readdirSync(discs).sort()) {
    if (d.startsWith('.') || !statSync(join(discs, d)).isDirectory()) continue;
    discCount++;
    for (const jar of jarsUnder(join(discs, d))) {
      jarCount++;
      add(total, classCounts([new Uint8Array(readFileSync(jar))], { distinct, seen }));
    }
  }
  print(`library (${discCount} discs, ${jarCount} jars${distinct ? ', distinct class files' : ', every copy'})`, total);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
