/*
 * Original code for Seikou: writes the BD-J block's layout, from packages/bdj/native/layout.json, as a C header
 * (packages/bdj/native/layout.h) and a TypeScript module (packages/bdj/src/jvm/native/layout.ts).
 *
 *   npx tsx tools/bdj-native/gen-layout.ts           writes both files
 *   npx tsx tools/bdj-native/gen-layout.ts --check   writes nothing; exits 1 when either file is not what it would write
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One name of the layout: a field (`offset` and `bytes`) of its section's structure, or a constant (`value`). */
export interface LayoutEntry {
  name: string;
  offset?: number;
  bytes?: number;
  value?: number;
  doc: string;
}

/** A named group of entries; a section's fields must not overlap. */
export interface LayoutSection {
  name: string;
  about?: string;
  entries: LayoutEntry[];
}

/** The layout file's shape. */
export interface Layout {
  licence: string;
  about: string;
  sections: LayoutSection[];
}

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const SOURCE = 'packages/bdj/native/layout.json';
const HEADER = 'packages/bdj/native/layout.h';
const MODULE = 'packages/bdj/src/jvm/native/layout.ts';

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;

/** The name the generator gives the layout's identity; no entry may take it. */
const VERSION_NAME = 'LAYOUT_VERSION';

/**
 * The layout's identity: FNV-1a (32 bits) of every entry's name, offset, size and value in order, as JSON. The
 * descriptions are left out, so rewording one changes nothing; any other change gives another number (almost surely),
 * and a module built from another layout is refused without anyone having to remember to raise a version.
 */
export function layoutVersion(layout: Layout): number {
  const text = JSON.stringify(layout.sections.map((s) => s.entries.map((e) => [e.name, e.offset ?? null, e.bytes ?? null, e.value ?? null])));
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** Throws unless the layout is well formed: unique names, whole numbers, aligned fields that do not overlap. */
function validate(layout: Layout): void {
  if (!/SPDX-License-Identifier: \S+/.test(layout.licence)) throw new Error('layout.json: the licence must be an SPDX line');
  const seen = new Set<string>([VERSION_NAME]);
  for (const section of layout.sections) {
    const fields: { name: string; from: number; to: number }[] = [];
    for (const e of section.entries) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(e.name)) throw new Error(`layout.json: ${e.name} is not an upper-case name`);
      if (seen.has(e.name)) throw new Error(`layout.json: ${e.name} is named twice`);
      seen.add(e.name);
      if (typeof e.doc !== 'string' || e.doc.trim() === '' || e.doc.includes('*/')) throw new Error(`layout.json: ${e.name} needs a one-line doc without */`);
      const isField = e.offset !== undefined;
      if (isField === (e.value !== undefined)) throw new Error(`layout.json: ${e.name} must have an offset or a value, not both`);
      if (isField) {
        if (!isCount(e.offset) || !isCount(e.bytes) || e.bytes === 0) throw new Error(`layout.json: ${e.name} needs a whole offset and a size`);
        if (e.offset % Math.min(e.bytes, 4) !== 0) throw new Error(`layout.json: ${e.name} at ${e.offset} is not aligned`);
        fields.push({ name: e.name, from: e.offset, to: e.offset + e.bytes });
      } else if (!isCount(e.value)) throw new Error(`layout.json: ${e.name} needs a whole value`);
    }
    fields.sort((a, b) => a.from - b.from);
    for (let i = 1; i < fields.length; i++) {
      if (fields[i]!.from < fields[i - 1]!.to) throw new Error(`layout.json: ${fields[i]!.name} and ${fields[i - 1]!.name} overlap`);
    }
  }
  // the C module's per-call counters have a row for every call number: C_CALL_COUNT must follow the highest
  const entries = layout.sections.flatMap((s) => s.entries);
  const calls = entries.filter((e) => e.name.startsWith('C_CALL_') && e.name !== 'C_CALL_COUNT');
  const count = entries.find((e) => e.name === 'C_CALL_COUNT');
  if (calls.length !== 0) {
    const want = Math.max(...calls.map((e) => e.value ?? 0)) + 1;
    if (count?.value !== want) throw new Error(`layout.json: C_CALL_COUNT must be ${want}, one more than the highest C_CALL_ number`);
  }
}

/** Splits `text` into lines of at most `width` characters, each beginning with `prefix`. */
function wrap(text: string, prefix: string, width = 120): string[] {
  const lines: string[] = [];
  let line = prefix;
  for (const word of text.split(/\s+/)) {
    if (line.length > prefix.length && line.length + 1 + word.length > width) {
      lines.push(line);
      line = prefix;
    }
    line += ` ${word}`;
  }
  lines.push(line);
  return lines.map((l) => l.trimEnd());
}

const numberOf = (e: LayoutEntry): number => e.offset ?? e.value!;
const docOf = (e: LayoutEntry, section: LayoutSection): string =>
  e.offset !== undefined ? `The offset of a ${e.bytes}-byte field of the ${section.name}: ${e.doc}` : e.doc;

/** The C header and the TypeScript module for `layout`. */
export function generate(layout: Layout): { header: string; module: string } {
  validate(layout);
  const spdx = layout.licence.trim();
  const banner = [
    ...wrap(`Generated by tools/bdj-native/gen-layout.ts from ${SOURCE}: do not edit; change the JSON and run \`npm run bdj-native:layout\`.`, ' *'),
    ' *',
    ...wrap(layout.about, ' *'),
    ' *',
    ` * ${spdx}`,
  ];

  const h: string[] = ['/*', ...banner, ' */', '', '#ifndef BDJ_LAYOUT_H', '#define BDJ_LAYOUT_H'];
  const ts: string[] = ['/*', ...banner, ' */'];
  for (const section of layout.sections) {
    const title = `${section.name}${section.about ? `: ${section.about}` : ''}`;
    h.push('', ...comment(wrap(title, ' *'), '/*'));
    ts.push('', ...wrap(title, '//'));
    for (const e of section.entries) {
      h.push('', ...comment(wrap(docOf(e, section), ' *'), '/*'), `#define BDJ_${e.name} ${numberOf(e)}`);
      ts.push('', ...comment(wrap(docOf(e, section), ' *'), '/**'), `export const ${e.name} = ${numberOf(e)};`);
    }
  }
  const version = layoutVersion(layout);
  const hex = `0x${version.toString(16).padStart(8, '0')}`;
  const about = `The layout's identity, computed by the generator from every name, offset, size and value above (not the descriptions): the C module reports it (bdj_layout_version), and a host refuses a module whose number differs.`;
  h.push('', ...comment(wrap(about, ' *'), '/*'), `#define BDJ_${VERSION_NAME} ${hex}u`);
  ts.push('', ...comment(wrap(about, ' *'), '/**'), `export const ${VERSION_NAME} = ${hex};`);
  h.push('', '#endif', '');
  ts.push('');
  return { header: h.join('\n'), module: ts.join('\n') };
}

/** A comment opened by `open` (`/*` or `/**`) from wrapped ` *` lines: on one line when it fits, a block otherwise. */
function comment(lines: string[], open: string): string[] {
  const one = `${open}${lines[0]!.slice(2)} */`;
  if (lines.length === 1 && one.length <= 120) return [one];
  return [open, ...lines, ' */'];
}

function main(args: string[]): void {
  const check = args.includes('--check');
  const layout = JSON.parse(readFileSync(resolve(ROOT, SOURCE), 'utf8')) as Layout;
  const out = generate(layout);
  const targets: [string, string][] = [
    [HEADER, out.header],
    [MODULE, out.module],
  ];
  let stale = 0;
  for (const [rel, text] of targets) {
    const path = resolve(ROOT, rel);
    let now: string | null = null;
    try {
      now = readFileSync(path, 'utf8');
    } catch {
      now = null;
    }
    if (now === text) continue;
    if (check) {
      console.error(`${rel} is not what ${SOURCE} gives: run npm run bdj-native:layout`);
      stale++;
    } else {
      writeFileSync(path, text);
      console.log(`wrote ${rel}`);
    }
  }
  if (stale > 0) process.exit(1);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
