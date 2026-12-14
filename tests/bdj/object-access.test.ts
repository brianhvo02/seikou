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
const CONVERTED: string[] = [
  'packages/bdj-classlib/intrinsics',
  'packages/bdj/src/jvm/natives/intrinsics',
  'packages/bdj/src/jvm/natives/awt.ts',
  'packages/bdj/src/jvm/natives/fonts.ts',
  'packages/bdj/src/jvm/natives/havi.ts',
  'packages/bdj/src/jvm/natives/index.ts',
  'packages/bdj/src/jvm/natives/invoke.ts',
  'packages/bdj/src/jvm/natives/io.ts',
  'packages/bdj/src/jvm/natives/jpeg.ts',
  'packages/bdj/src/jvm/natives/lang.ts',
  'packages/bdj/src/jvm/natives/libbluray.ts',
  'packages/bdj/src/jvm/natives/media-time.ts',
  'packages/bdj/src/jvm/natives/misc.ts',
  'packages/bdj/src/jvm/natives/net.ts',
  'packages/bdj/src/jvm/natives/reflect.ts',
  'packages/bdj/src/jvm/natives/sound.ts',
  'packages/bdj/src/jvm/natives/strictmath.ts',
  'packages/bdj/src/jvm/natives/unsafe.ts',
  'packages/bdj/src/jvm/natives/util.ts',
  'packages/bdj/src/jvm/natives/video.ts',
  'packages/bdj/src/jvm/natives/zip.ts',
];

/** Files that may touch an object's representation: the accessors and the heap. */
const ALLOWED = ['packages/bdj/src/jvm/object.ts', 'packages/bdj/src/jvm/heap.ts'];

const FORBIDDEN = /\.(fields|staticValues)\b|\.data\b(?!\w)|\.nativeData\b|\.monitor\b|\.hash\b/;
const EXEMPT = '// not a Java object';
/** A string-keyed probe of an object's storage, such as `'data' in v`, which the first check cannot see. */
const PROBE = /['"](data|fields|staticValues|monitor|nativeData|hash)['"]\s+in\b/;

/** What stands in the stripped text for an exempt line's comment. */
const EXEMPT_MARK = '/*E*/';

/**
 * Replaces comments and string contents with spaces, keeping line structure. Quoted strings end at a newline, so a
 * stray quote (in a regular expression, say) cannot hide the lines after it; template literals span lines, and the
 * code inside their `${...}` stays visible.
 */
function stripComments(src: string, keepStrings = false): string {
  let out = '';
  let i = 0;
  const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

  /** Scans code from `i`; in a `${...}` expression, stops at its closing brace. */
  const code = (inExpr: boolean): void => {
    let depth = 0;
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
        out += blank(src.slice(i, j));
        i = j;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
        j = src[j] === c ? j + 1 : j;
        out += keepStrings ? src.slice(i, j) : blank(src.slice(i, j));
        i = j;
      } else if (c === '`') {
        template();
      } else if (inExpr && c === '}' && depth === 0) {
        return;
      } else {
        if (c === '{') depth++;
        else if (c === '}') depth--;
        out += c;
        i++;
      }
    }
  };

  /** Scans a template literal from its opening backtick. */
  const template = (): void => {
    out += ' ';
    i++;
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\') {
        out += blank(src.slice(i, i + 2));
        i += 2;
      } else if (c === '`') {
        out += ' ';
        i++;
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        out += '  ';
        i += 2;
        code(true);
        if (i < src.length) {
          out += ' ';
          i++;
        }
      } else {
        out += c === '\n' || keepStrings ? c : ' ';
        i++;
      }
    }
  };

  code(false);
  return out;
}

/** Findings of one source text: lines that touch an object's representation, and how many lines are exempt. */
export function check(src: string): { violations: { line: number; text: string }[]; exempt: number } {
  const stripped = stripComments(src).split('\n');
  const withStrings = stripComments(src, true).split('\n');
  const raw = src.split('\n');
  const violations: { line: number; text: string }[] = [];
  let exempt = 0;
  stripped.forEach((line, idx) => {
    const marked = line.includes(EXEMPT_MARK);
    const code = line.replace(EXEMPT_MARK, '');
    if (!FORBIDDEN.test(code) && !PROBE.test(withStrings[idx]!.replace(EXEMPT_MARK, ''))) return;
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

  it('string-keyed probes of an object are found, unless exempt or in a comment', () => {
    expect(check("const isArray = (v) => 'data' in v;\n").violations).toEqual([
      { line: 1, text: "const isArray = (v) => 'data' in v;" },
    ]);
    expect(check('if ("nativeData" in o) x();\n').violations.length).toBe(1);
    const ex = check(`const p = 'data' in msg; ${EXEMPT}\n`);
    expect(ex.violations).toEqual([]);
    expect(ex.exempt).toBe(1);
    expect(check("// 'data' in v\n/* 'fields' in v */\nconst k = 'data' + 'in';\n").violations).toEqual([]);
  });

  it('a quote does not hide the lines after it', () => {
    // An apostrophe inside a regular expression, then a violation on the next line.
    expect(check("const r = /it's/;\nconst b = o.fields[1];\n").violations).toEqual([
      { line: 2, text: 'const b = o.fields[1];' },
    ]);
    // An unterminated string ends at the newline.
    expect(check('const s = "open;\nconst b = o.hash;\n').violations).toEqual([{ line: 2, text: 'const b = o.hash;' }]);
    // A quote in a string of the other kind.
    expect(check(`const s = "it's"; const t = 'say "x"';\nfoo(o.data);\n`).violations).toEqual([
      { line: 2, text: 'foo(o.data);' },
    ]);
  });

  it('template literals span lines, and their expressions are code', () => {
    expect(check('const t = `a\n o.fields\n b`;\nok();\n').violations).toEqual([]);
    expect(check('const t = `x ${o.fields[1]} y`;\n').violations).toEqual([
      { line: 1, text: 'const t = `x ${o.fields[1]} y`;' },
    ]);
    expect(check('const t = `x ${f({ a: 1 }, `n ${o.hash}`)} y`;\nconst u = o.data;\n').violations.map((v) => v.line)).toEqual([
      1,
      2,
    ]);
    expect(check('const t = `x ${a} \\` o.data`;\nz();\n').violations).toEqual([]);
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
