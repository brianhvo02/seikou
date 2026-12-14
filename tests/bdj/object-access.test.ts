/*
 * Original code for Seikou: holds the converted files of the BD-J virtual machine to the object accessors.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');

/** Directories and files (relative to the repository) whose code must reach Java objects only through `object.ts`. */
const CONVERTED: string[] = [];

/** Files that may touch an object's representation: the accessors and the heap. */
const ALLOWED = ['packages/bdj/src/jvm/object.ts', 'packages/bdj/src/jvm/heap.ts'];

const FORBIDDEN = /\.(fields|staticValues)\b|\.data\b(?!\w)|\.nativeData\b|\.monitor\b|\.hash\b/;
const EXEMPT = '// not a Java object';

/** Replaces comments with spaces, keeping line structure and string contents out of the way of `//` and `/*` checks. */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      // Keep the exemption marker, which is itself a line comment the checker must see.
      let j = i;
      while (j < src.length && src[j] !== '\n') j++;
      const text = src.slice(i, j);
      out += text.endsWith(EXEMPT) ? EXEMPT_MARK : ' '.repeat(text.length);
      i = j;
    } else if (c === '/' && n === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? src.length : j + 2;
      out += src.slice(i, j).replace(/[^\n]/g, ' ');
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1).replace(/[^\n]/g, ' ');
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
const EXEMPT_MARK = '/*E*/';

/** Findings of one source text: lines that touch an object's representation, and how many lines are exempt. */
export function check(src: string): { violations: { line: number; text: string }[]; exempt: number } {
  const stripped = stripComments(src).split('\n');
  const raw = src.split('\n');
  const violations: { line: number; text: string }[] = [];
  let exempt = 0;
  stripped.forEach((line, idx) => {
    const marked = line.includes(EXEMPT_MARK);
    const code = line.replace(EXEMPT_MARK, '');
    if (!FORBIDDEN.test(code)) return;
    if (marked) exempt++;
    else violations.push({ line: idx + 1, text: raw[idx]!.trim() });
  });
  return { violations, exempt };
}

function sources(path: string): string[] {
  const abs = join(ROOT, path);
  if (statSync(abs).isDirectory()) {
    return readdirSync(abs).flatMap((e) => sources(join(path, e)));
  }
  return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
}

describe('object access convention', () => {
  it('the checker passes clean code, ignores comments, and names offending lines', () => {
    expect(check('const a = 1;\n// o.fields[1] in a comment\n/* x.data\n o.hash */\nfoo(o);\n').violations).toEqual([]);
    const bad = check('const a = 1;\nconst b = o.fields[1];\n');
    expect(bad.violations).toEqual([{ line: 2, text: 'const b = o.fields[1];' }]);
    const ex = check(`const m = x.data ${EXEMPT}\n`);
    expect(ex.violations).toEqual([]);
    expect(ex.exempt).toBe(1);
  });

  it('converted files reach Java objects only through object.ts', () => {
    const files = CONVERTED.flatMap(sources).filter((f) => !ALLOWED.includes(f));
    const found: string[] = [];
    let exempt = 0;
    for (const f of files) {
      const r = check(readFileSync(join(ROOT, f), 'utf8'));
      exempt += r.exempt;
      for (const v of r.violations) found.push(`${f}:${v.line}: ${v.text}`);
    }
    console.log(`object-access: ${files.length} converted files, ${exempt} exempt lines`);
    expect(found).toEqual([]);
  });
});
