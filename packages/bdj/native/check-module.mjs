/*
 * Original code for Seikou: checks what bdj.wasm holds, for build.sh. Usage:
 *
 *   node check-module.mjs <bdj.wasm> <area offset> <area bytes> data-end   prints where the module's data ends
 *   node check-module.mjs <bdj.wasm> <area offset> <area bytes> check      fails unless the module is as it must be
 *
 * As it must be: its one import is the memory (env.memory); it has no memory, table, start function or elements of
 * its own; it has at most one global, the stack pointer (a mutable i32) starting at the end of the C module's area
 * (when no function moves the stack pointer, wasm-ld leaves the global out and writes its value into the code as a
 * constant); every data segment lies wholly inside the area; every export is a function, and they are exactly the
 * ones named below.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';

const EXPORTS = ['bdj_alloc', 'bdj_class_record', 'bdj_layout_version', 'bdj_method_record', 'bdj_selftest', 'bdj_slot_check'];
const SECTION_NAMES = { 0: 'custom', 1: 'type', 2: 'import', 3: 'function', 4: 'table', 5: 'memory', 6: 'global', 7: 'export', 8: 'start', 9: 'element', 10: 'code', 11: 'data', 12: 'data count' };
const ALLOWED = new Set([0, 1, 2, 3, 6, 7, 10, 11, 12]);

const [path, areaText, bytesText, mode] = process.argv.slice(2);
const area = Number(areaText);
const areaEnd = area + Number(bytesText);
const b = readFileSync(path);
let p = 8;
const fail = (why) => {
  console.error(`check-module: ${path}: ${why}`);
  process.exit(1);
};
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
  if (b[p++] !== 0x41) fail(`${what} is not an i32.const`);
  const k = s();
  if (b[p++] !== 0x0b) fail(`${what} is not a single constant`);
  return k;
};

if (b.readUInt32LE(0) !== 0x6d736100 || b.readUInt32LE(4) !== 1) fail('not a WebAssembly module');
const imports = [];
const globals = [];
const exports = [];
const data = [];
while (p < b.length) {
  const id = b[p++];
  const size = u();
  const end = p + size;
  if (!ALLOWED.has(id)) fail(`it has a ${SECTION_NAMES[id] ?? id} section`);
  if (id === 2) {
    for (let n = u(); n > 0; n--) {
      const mod = name();
      const field = name();
      const kind = b[p++];
      if (kind !== 2) fail(`it imports ${mod}.${field}, which is not a memory`);
      const flags = u();
      u();
      if (flags & 1) u();
      imports.push(`${mod}.${field}`);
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
      u();
      if (kind !== 0) fail(`it exports ${field}, which is not a function`);
      exports.push(field);
    }
  } else if (id === 11) {
    for (let n = u(); n > 0; n--) {
      if (u() !== 0) fail('a data segment is not an active segment of memory 0');
      const at = constI32('a data segment\'s offset');
      const length = u();
      p += length;
      data.push({ at, end: at + length });
    }
  }
  p = end;
}

const dataEnd = data.reduce((e, d) => Math.max(e, d.end), area);
if (mode === 'data-end') {
  console.log(dataEnd);
  process.exit(0);
}
if (mode !== 'check') fail(`no mode ${mode}`);
if (imports.join() !== 'env.memory') fail(`it imports ${imports.join(', ') || 'nothing'}; only env.memory may be`);
if ([...exports].sort().join() !== [...EXPORTS].sort().join()) fail(`it exports ${exports.join(', ')}; expected ${EXPORTS.join(', ')}`);
for (const d of data) if (d.at < area || d.end > areaEnd) fail(`a data segment at ${d.at} to ${d.end} is outside the area ${area} to ${areaEnd}`);
if (globals.length > 1) fail(`it has ${globals.length} globals; only the stack pointer may be one`);
const sp = globals[0];
if (sp !== undefined && (sp.type !== 0x7f || sp.mutable !== 1)) fail('its global is not a mutable i32, so not the stack pointer');
if (sp !== undefined && sp.init !== areaEnd) fail(`the stack starts at ${sp.init}, not at the area's end ${areaEnd}`);
const where = sp !== undefined ? 'the stack pointer a global' : 'no global (the stack pointer folded into the code)';
console.log(`bdj.wasm: data ${data.map((d) => `${d.at}-${d.end}`).join(', ') || 'none'}; stack ${dataEnd}-${areaEnd} growing down from ${areaEnd}; ${where}`);
