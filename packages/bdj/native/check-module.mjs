/*
 * Original code for Seikou: checks what bdj.wasm holds, for build.sh. Usage:
 *
 *   node check-module.mjs <measure.wasm> <area offset> <area bytes> data-end
 *       prints where the module's data ends: the value of the linker's own __data_end, which the measuring link
 *       exports (it counts zero-initialised data, which has no data segment), after checking that every data segment
 *       ends at or before it
 *   node check-module.mjs <bdj.wasm> <area offset> <area bytes> check <verify.wasm>
 *       fails unless bdj.wasm is as it must be; verify.wasm is the same link with __data_end and __heap_base exported
 *
 * As it must be. Its one import is the memory (env.memory); it has no memory or start function of its own; at most one
 * table, of functions, which it defines itself and neither imports nor exports (zlib calls its allocator through
 * function pointers, which in WebAssembly are indices into such a table), and element segments only into that table;
 * every export is a function, and they are exactly the ones named below. Where its data and stack lie, read
 * from the verifying link (the same sources, flags and stack size, so the same layout): __data_end, where all of the
 * data ends, zero-initialised data included, lies inside the area at least 4 KiB below its end; __heap_base, where the
 * stack (which wasm-ld places right after the data) ends and the stack pointer starts, is exactly the area's end; and
 * every data segment lies inside the area and ends at or before __data_end. So all of the module's data and its stack
 * lie inside the area, the stack growing down from the area's end. The stack pointer: wasm-ld makes it a mutable i32
 * global when a function writes it (one that calls another with a frame of its own on the stack), and otherwise
 * writes its start into the code as a constant; the module may have no other global, and the stack pointer's global,
 * when there is one, must start exactly at the area's end. Zero-initialised static data left in .bss cannot pass: for it
 * wasm-ld adds a start function that clears it (the memory being imported), and a start section fails the first check
 * of every link, the measuring one included. build.sh compiles the module's own unit with -fno-zero-initialized-in-bss,
 * so such data (loop.c's C call counters) has an active data segment of zeros inside the area like any other.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';

const EXPORTS = ['bdj_adler32', 'bdj_alloc', 'bdj_assignable', 'bdj_blend', 'bdj_c_call_count', 'bdj_class_record', 'bdj_collect', 'bdj_crc32', 'bdj_fill', 'bdj_fmod', 'bdj_fmodf', 'bdj_fnv64', 'bdj_inflate', 'bdj_inflate_adler', 'bdj_inflate_close', 'bdj_inflate_open', 'bdj_inflate_reset', 'bdj_layout_version', 'bdj_method_record', 'bdj_native_done', 'bdj_pixels_direct', 'bdj_pixels_indexed', 'bdj_plane_copy', 'bdj_png_row', 'bdj_run', 'bdj_select', 'bdj_selftest', 'bdj_slot_check'];
const SECTION_NAMES = { 0: 'custom', 1: 'type', 2: 'import', 3: 'function', 4: 'table', 5: 'memory', 6: 'global', 7: 'export', 8: 'start', 9: 'element', 10: 'code', 11: 'data', 12: 'data count' };
const ALLOWED = new Set([0, 1, 2, 3, 4, 6, 7, 9, 10, 11, 12]);

const [path, areaText, bytesText, mode, verifyPath] = process.argv.slice(2);
const area = Number(areaText);
const areaEnd = area + Number(bytesText);

const fail = (file, why) => {
  console.error(`check-module: ${file}: ${why}`);
  process.exit(1);
};

/** The parts of the module at `file` the checks read: imports, tables, globals, exports, element and data segments. */
function parse(file) {
  const b = readFileSync(file);
  let p = 8;
  const u = () => {
    let n = 0;
    let shift = 0;
    for (;;) {
      const x = b[p++];
      n += (x & 0x7f) * 2 ** shift;
      shift += 7;
      if ((x & 0x80) === 0) return n;
    }
  };
  const s = () => {
    let n = 0;
    let shift = 0;
    let x;
    do {
      x = b[p++];
      n |= (x & 0x7f) << shift;
      shift += 7;
    } while (x & 0x80);
    return shift < 32 && (x & 0x40) !== 0 ? n | (-1 << shift) : n;
  };
  const name = () => {
    const n = u();
    const text = b.subarray(p, p + n).toString('utf8');
    p += n;
    return text;
  };
  /** A constant expression that must be `i32.const k; end`. */
  const constI32 = (what) => {
    if (b[p++] !== 0x41) fail(file, `${what} is not an i32.const`);
    const k = s();
    if (b[p++] !== 0x0b) fail(file, `${what} is not a single constant`);
    return k;
  };

  if (b.readUInt32LE(0) !== 0x6d736100 || b.readUInt32LE(4) !== 1) fail(file, 'not a WebAssembly module');
  const imports = [];
  const tables = [];
  const elements = [];
  const globals = [];
  const exports = [];
  const data = [];
  while (p < b.length) {
    const id = b[p++];
    const size = u();
    const end = p + size;
    if (!ALLOWED.has(id)) fail(file, `it has a ${SECTION_NAMES[id] ?? id} section`);
    if (id === 2) {
      for (let n = u(); n > 0; n--) {
        const mod = name();
        const field = name();
        const kind = b[p++];
        if (kind !== 2) fail(file, `it imports ${mod}.${field}, which is not a memory`);
        const flags = u();
        u();
        if (flags & 1) u();
        imports.push(`${mod}.${field}`);
      }
    } else if (id === 4) {
      for (let n = u(); n > 0; n--) {
        const type = b[p++];
        const flags = u();
        const min = u();
        const max = flags & 1 ? u() : undefined;
        if (flags & ~1) fail(file, 'a table has limits other than a minimum and a maximum');
        tables.push({ type, min, max });
      }
    } else if (id === 9) {
      for (let n = u(); n > 0; n--) {
        // only the two active forms that name functions by index: 0 (table 0) and 2 (a table index, an element kind)
        const flags = u();
        if (flags !== 0 && flags !== 2) fail(file, `an element segment has the form ${flags}, not an active segment of function indices`);
        const table = flags === 2 ? u() : 0;
        const at = constI32('an element segment\'s offset');
        if (flags === 2 && b[p++] !== 0x00) fail(file, 'an element segment\'s elements are not functions');
        const count = u();
        for (let k = 0; k < count; k++) u();
        elements.push({ table, at, count });
      }
    } else if (id === 6) {
      for (let n = u(); n > 0; n--) {
        const type = b[p++];
        const mutable = b[p++];
        globals.push({ type, mutable, init: constI32('a global\'s start') });
      }
    } else if (id === 7) {
      for (let n = u(); n > 0; n--) {
        const field = name();
        const kind = b[p++];
        const index = u();
        exports.push({ field, kind, index });
      }
    } else if (id === 11) {
      for (let n = u(); n > 0; n--) {
        if (u() !== 0) fail(file, 'a data segment is not an active segment of memory 0');
        const at = constI32('a data segment\'s offset');
        const length = u();
        p += length;
        data.push({ at, end: at + length });
      }
    }
    p = end;
  }
  /** The value of the exported global `sym` (a linker symbol the link exported). */
  const symbol = (sym) => {
    const e = exports.find((x) => x.field === sym);
    if (e === undefined || e.kind !== 3 || globals[e.index] === undefined) fail(file, `it does not export the linker's ${sym} as a global`);
    return globals[e.index].init;
  };
  const segmentsEnd = data.reduce((e, d) => Math.max(e, d.end), area);
  return { imports, tables, elements, globals, exports, data, symbol, segmentsEnd };
}

if (mode === 'data-end') {
  const m = parse(path);
  const end = m.symbol('__data_end');
  if (end < m.segmentsEnd) fail(path, `__data_end ${end} is below the end of a data segment ${m.segmentsEnd}`);
  console.log(end);
  process.exit(0);
}
if (mode !== 'check') fail(path, `no mode ${mode}`);
if (verifyPath === undefined) fail(path, 'check needs the verifying link');

const v = parse(verifyPath);
const dataEnd = v.symbol('__data_end');
const stackEnd = v.symbol('__heap_base');
if (dataEnd < area || dataEnd > areaEnd - 4096) fail(verifyPath, `the data ends at ${dataEnd}, not inside the area ${area} to ${areaEnd} with 4 KiB left for the stack`);
if (dataEnd < v.segmentsEnd) fail(verifyPath, `__data_end ${dataEnd} is below the end of a data segment ${v.segmentsEnd}`);
if (stackEnd !== areaEnd) fail(verifyPath, `the stack ends (and its pointer starts) at ${stackEnd}, not at the area's end ${areaEnd}`);

const m = parse(path);
if (m.imports.join() !== 'env.memory') fail(path, `it imports ${m.imports.join(', ') || 'nothing'}; only env.memory may be`);
for (const e of m.exports) if (e.kind !== 0) fail(path, `it exports ${e.field}, which is not a function`);
if (m.tables.length > 1) fail(path, `it has ${m.tables.length} tables; at most one may be`);
for (const t of m.tables) if (t.type !== 0x70) fail(path, 'its table is not a table of functions');
for (const e of m.elements) {
  if (e.table !== 0 || m.tables.length === 0) fail(path, `an element segment is for table ${e.table}, not the module's own table`);
  const t = m.tables[0];
  if (e.at < 0 || e.at + e.count > t.min) fail(path, `an element segment at ${e.at} of ${e.count} does not fit the table's ${t.min} entries`);
}
const names = m.exports.map((e) => e.field);
if ([...names].sort().join() !== [...EXPORTS].sort().join()) fail(path, `it exports ${names.join(', ')}; expected ${EXPORTS.join(', ')}`);
if (JSON.stringify(m.data) !== JSON.stringify(v.data)) fail(path, 'its data segments are not the verifying link\'s');
for (const d of m.data) {
  if (d.at < area || d.end > dataEnd) fail(path, `a data segment at ${d.at} to ${d.end} is outside the area's data, ${area} to ${dataEnd}`);
}
if (m.globals.length > 1) fail(path, `it has ${m.globals.length} globals; only the stack pointer may be one`);
const sp = m.globals[0];
if (sp !== undefined && (sp.type !== 0x7f || sp.mutable !== 1)) fail(path, 'its global is not a mutable i32, so not the stack pointer');
if (sp !== undefined && sp.init !== areaEnd) fail(path, `the stack starts at ${sp.init}, not at the area's end ${areaEnd}`);
const where = sp !== undefined ? 'the stack pointer a global' : 'the stack pointer\'s start a constant in the code (no function writes it)';
console.log(`bdj.wasm: data ${m.data.map((d) => `${d.at}-${d.end}`).join(', ') || 'none'}, all data ending at ${dataEnd}; stack ${(dataEnd + 15) & ~15}-${areaEnd} growing down from ${areaEnd}; ${where}`);
