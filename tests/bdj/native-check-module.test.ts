/*
 * Original code for Seikou: packages/bdj/native/check-module.mjs, the build's check of bdj.wasm, handed small modules
 * made here by hand: one as the module must be passes, and each with one thing wrong about its table, its element
 * segments or its exports is refused.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const CHECK = fileURLToPath(new URL('../../packages/bdj/native/check-module.mjs', import.meta.url));
const EXPORTS = ['bdj_adler32', 'bdj_alloc', 'bdj_assignable', 'bdj_blend', 'bdj_c_call_count', 'bdj_class_record', 'bdj_collect', 'bdj_crc32', 'bdj_fill', 'bdj_fmod', 'bdj_fmodf', 'bdj_fnv64', 'bdj_inflate', 'bdj_inflate_adler', 'bdj_inflate_close', 'bdj_inflate_open', 'bdj_inflate_reset', 'bdj_layout_version', 'bdj_method_record', 'bdj_native_done', 'bdj_pixels_direct', 'bdj_pixels_indexed', 'bdj_plane_copy', 'bdj_png_row', 'bdj_run', 'bdj_select', 'bdj_selftest', 'bdj_slot_check'];
const AREA = 1024;
const AREA_BYTES = 16384;

const uleb = (n: number): number[] => {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
};
const sleb = (n: number): number[] => {
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) return [...out, b];
    out.push(b | 0x80);
  }
};
const str = (s: string): number[] => [...uleb(s.length), ...new TextEncoder().encode(s)];
const vec = (items: number[][]): number[] => [...uleb(items.length), ...items.flat()];
const section = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];
const i32 = (k: number): number[] => [0x41, ...sleb(k), 0x0b];

/** What the hand-made module may carry beside its functions and exports. */
interface Parts {
  readonly tables?: number[][];
  readonly elements?: number[][];
  readonly extraExports?: number[][];
}

/** A module importing env.memory, with one empty function exported under each of EXPORTS' names, and `parts`. */
function module(parts: Parts = {}): Uint8Array {
  const n = EXPORTS.length;
  const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  bytes.push(...section(1, vec([[0x60, 0x00, 0x00]])));
  bytes.push(...section(2, vec([[...str('env'), ...str('memory'), 0x02, 0x00, 0x01]])));
  bytes.push(...section(3, vec(Array.from({ length: n }, () => [0x00]))));
  if (parts.tables) bytes.push(...section(4, vec(parts.tables)));
  bytes.push(...section(7, vec([...EXPORTS.map((name, i) => [...str(name), 0x00, ...uleb(i)]), ...(parts.extraExports ?? [])])));
  if (parts.elements) bytes.push(...section(9, vec(parts.elements)));
  bytes.push(...section(10, vec(Array.from({ length: n }, () => [0x02, 0x00, 0x0b]))));
  return Uint8Array.from(bytes);
}

/** The verifying link's stand-in: __data_end inside the area, __heap_base at its end. */
function verifier(): Uint8Array {
  const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  bytes.push(...section(6, vec([[0x7f, 0x00, ...i32(AREA + 1024)], [0x7f, 0x00, ...i32(AREA + AREA_BYTES)]])));
  bytes.push(...section(7, vec([[...str('__data_end'), 0x03, 0x00], [...str('__heap_base'), 0x03, 0x01]])));
  return Uint8Array.from(bytes);
}

const dir = mkdtempSync(join(tmpdir(), 'bdj-check-module-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const VERIFY = join(dir, 'verify.wasm');
writeFileSync(VERIFY, verifier());

/** check-module's exit status and what it wrote, over `wasm`. */
function check(name: string, wasm: Uint8Array): { status: number | null; text: string } {
  const path = join(dir, `${name}.wasm`);
  writeFileSync(path, wasm);
  expect(WebAssembly.validate(wasm), `${name} is a valid module`).toBe(true);
  const r = spawnSync(process.execPath, [CHECK, path, String(AREA), String(AREA_BYTES), 'check', VERIFY], { encoding: 'utf8' });
  return { status: r.status, text: r.stdout + r.stderr };
}

const FUNCREF = 0x70;
const EXTERNREF = 0x6f;
const table = (type: number, min: number): number[] => [type, 0x00, ...uleb(min)];
/** An active segment of form 0 (table 0) of `count` function indices at `at`. */
const active = (at: number, count: number): number[] => [0x00, ...i32(at), ...vec(Array.from({ length: count }, (_, i) => uleb(i)))];

describe('check-module', () => {
  it('passes a module as it must be: one table of functions of its own, its element segment inside it', () => {
    const r = check('good', module({ tables: [table(FUNCREF, 4)], elements: [active(1, 3)] }));
    expect(r.text).toContain('bdj.wasm: data none');
    expect(r.status).toBe(0);
    expect(check('no-table', module()).status).toBe(0);
  });

  it.each([
    ['two tables', { tables: [table(FUNCREF, 4), table(FUNCREF, 4)] }, 'it has 2 tables'],
    ['a table that is not of functions', { tables: [table(EXTERNREF, 4)] }, 'its table is not a table of functions'],
    ['a passive element segment', { tables: [table(FUNCREF, 4)], elements: [[0x01, 0x00, ...vec([[0x00]])]] }, 'an element segment has the form 1'],
    ['a declarative element segment', { tables: [table(FUNCREF, 4)], elements: [[0x03, 0x00, ...vec([[0x00]])]] }, 'an element segment has the form 3'],
    ['an element segment past the table\'s minimum', { tables: [table(FUNCREF, 4)], elements: [active(2, 3)] }, 'does not fit the table\'s 4 entries'],
    ['an exported table', { tables: [table(FUNCREF, 4)], extraExports: [[...str('table'), 0x01, 0x00]] }, 'it exports table, which is not a function'],
  ] as const)('refuses %s', (name, parts, why) => {
    const r = check(name.replace(/\W+/g, '-'), module(parts));
    expect(r.status).toBe(1);
    expect(r.text).toContain(why);
  });
});
