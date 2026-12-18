/*
 * Original code for Seikou: holds the converted files of the BD-J virtual machine to the object accessors.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');

/** Directories and files (relative to the repository) whose code must reach Java objects only through `object.ts`. */
const CONVERTED: string[] = [
  'packages/bdj-classlib/intrinsics',
  'packages/bdj/src',
];

/**
 * Files that may touch an object's representation: the accessors, the heap, the store that owns the block of memory
 * objects live in, and the interpreter, whose instruction loop reads and writes storage inline because, with no
 * JavaScript JIT, a call per field or array instruction costs about as much as the instruction itself. The block and
 * its collector are the storage itself. So is every file under ALLOWED_DIRS: `jvm/native/`, the code that lays out
 * the block for a second party allocating from it and running over the same memory. A file there may import ALL of
 * the storage, views, allocators and side tables included, not only the layout: the driver that will hand the native
 * loop its work reads and writes objects, frames and the allocator's words exactly as the interpreter does, for the
 * same reason (a call per access costs as much as the access without a JavaScript JIT).
 */
const ALLOWED_DIRS = ['packages/bdj/src/jvm/native/'];
const ALLOWED = [
  'packages/bdj/src/jvm/object.ts',
  'packages/bdj/src/jvm/heap.ts',
  'packages/bdj/src/jvm/store.ts',
  'packages/bdj/src/jvm/interpreter.ts',
  'packages/bdj/src/jvm/block.ts',
  'packages/bdj/src/jvm/collector.ts',
];

/** Whether `file` (relative to the repository) may import the storage. */
const allowed = (file: string): boolean => ALLOWED.includes(file) || ALLOWED_DIRS.some((d) => file.startsWith(d));

/** The modules that hold the storage, as paths from the repository without `.ts`. */
const STORE = 'packages/bdj/src/jvm/store';
const STORAGE_MODULES = new Set([
  STORE,
  'packages/bdj/src/jvm/block',
  'packages/bdj/src/jvm/collector',
  'packages/bdj/src/jvm/native/layout',
  // the file layout.ts is generated from: importing it gives the same constants
  'packages/bdj/native/layout.json',
]);

/**
 * What of store.ts is storage, which only the ALLOWED files may import as a value: the block's typed views (an object
 * is an offset into them, so whoever holds a view can read and write any object's bytes and must know the layout),
 * the raw allocators (they hand out bare offsets with only the header written) and the reserve they may open, the heap
 * made on a given memory (createHeapOn hands back its block), the header's word numbers and the side tables they
 * index, with the functions that write those words. Everything else
 * store.ts exports is not storage, and any file may import it: the stress switch and check, heap sizes and figures,
 * JVM and root registration, the class table by id and class registration (a class's shape, no offsets), the
 * held lists and safe points, the collection triggers, sweep hooks, and allocateStatics (a class's statics object,
 * whose fields are then read only through object.ts). Every value block.ts and collector.ts export is storage
 * (Block, HEADER_BYTES, MAX_CLASS_BYTES, Collector, objectBytes); their types are not. Every value of jvm/native/layout.ts
 * (the file generated from packages/bdj/native/layout.json) is storage too: its constants are the block's header words,
 * the bitmaps' places and the object header's words, and whoever knows them knows the object layout. So is
 * anything of packages/bdj/native/layout.json, which holds the same numbers. A type-only import never is: it cannot
 * reach memory.
 */
const STORAGE_NAMES = new Set([
  'I8', 'U8', 'U16', 'I16', 'I32', 'U32', 'F32', 'F64', 'I64',
  'allocate', 'allocateObject', 'inEmergency', 'createHeapOn',
  'MONITOR_WORD', 'DATA_WORD', 'MONITOR_VALUES', 'DATA_VALUES', 'ARRAY_DATA', 'bindMonitor', 'unbindMonitor', 'enterMonitor', 'exitMonitor', 'monitorAt', 'BlockMonitor', 'bindData',
]);

/** Resolves an import's module specifier from `file` to a path from the repository without `.ts`; null for a package outside BD-J. */
function moduleOf(file: string, spec: string): string | null {
  let path: string;
  if (spec.startsWith('.')) path = posix.join(dirname(file), spec);
  else if (spec.startsWith('@seikou/bdj/')) path = `packages/bdj/src/${spec.slice('@seikou/bdj/'.length)}`;
  else return null;
  return path.replace(/\.ts$/, '');
}

/**
 * The storage a source text (the file at `file`, relative to the repository) imports: each `import` or `export ... from`
 * of a storage name (STORAGE_NAMES from store.ts, any value from block.ts or collector.ts), and any namespace or
 * whole-module import of those modules, as `line: text`. Type-only imports and specifiers are skipped.
 * The rule reads imports with a regular expression: `.js` specifiers, template-literal dynamic imports and `require`
 * are not seen (the BD-J sources use none).
 */
export function storageImports(file: string, src: string): string[] {
  const text = stripComments(src, true);
  const found: string[] = [];
  const statement = /\b(import|export)\s+(type\s+)?([^;]*?)\s*from\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (let m = statement.exec(text); m !== null; m = statement.exec(text)) {
    const line = text.slice(0, m.index).split('\n').length;
    const report = (what: string): void => void found.push(`${line}: ${what}`);
    const spec = m[4] ?? m[5]!;
    const mod = moduleOf(file, spec);
    if (mod === null || !STORAGE_MODULES.has(mod)) continue;
    if (m[5] !== undefined) {
      report(`import('${spec}')`);
      continue;
    }
    if (m[2] !== undefined) continue; // import type { ... }
    const clause = m[3]!;
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces === null || /\*/.test(clause.replace(braces[0], ''))) {
      // a namespace (`* as S`), a default or `export *`: the whole module
      if (!/^\s*\{[^}]*\}\s*$/.test(clause)) report(`${clause.trim()} from '${spec}'`);
    }
    for (const item of braces?.[1]!.split(',') ?? []) {
      const t = item.trim();
      if (t === '' || t.startsWith('type ')) continue;
      const name = t.split(/\s+as\s+/)[0]!.trim();
      if (mod !== STORE || STORAGE_NAMES.has(name)) report(`${name} from '${spec}'`);
    }
  }
  return found;
}

/**
 * The files that may read a thread's frames directly (`.frames`): the TypeScript interpreter and its scheduler, which
 * own a TypeScript thread's frames; `jvm/native/`, whose frames.ts answers for a thread of either kind (frames in
 * JavaScript or records in the block); and store.ts, which reads a thread's depth inline, both kinds, in its
 * allocators and `hold`, because without a JavaScript JIT a call to frameCount on every allocation costs. Everything
 * else reads a thread's frames through frames.ts.
 */
const FRAMES_ALLOWED = ['packages/bdj/src/jvm/interpreter.ts', 'packages/bdj/src/jvm/threads.ts', 'packages/bdj/src/jvm/store.ts'];

/** Whether `file` (relative to the repository) may read `.frames`. */
const framesAllowed = (file: string): boolean => FRAMES_ALLOWED.includes(file) || ALLOWED_DIRS.some((d) => file.startsWith(d));

/**
 * The lines of a source text that read a `frames` property, outside comments: `.frames`, a string-keyed `['frames']` or
 * `["frames"]`, and a destructuring that takes it (`{ … frames … } =` on one line).
 */
export function framesReads(src: string): { line: number; text: string }[] {
  const raw = src.split('\n');
  const withStrings = stripComments(src, true).split('\n');
  const found: { line: number; text: string }[] = [];
  stripComments(src).split('\n').forEach((line, idx) => {
    const read =
      /\.frames\b/.test(line) ||
      /\[\s*['"]frames['"]\s*\]/.test(withStrings[idx]!) ||
      /\{[^{}]*\bframes\b[^{}]*\}\s*=(?![=>])/.test(line);
    if (read) found.push({ line: idx + 1, text: raw[idx]!.trim() });
  });
  return found;
}

const FORBIDDEN = /\.(fields|staticValues)\b|\.data\b(?!\w)|\.nativeData\b|\.monitor\b|\.hash\b|\.klass\b/;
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
    expect(check('const c = o.klass;\n').violations).toEqual([{ line: 1, text: 'const c = o.klass;' }]);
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

  it('the import rule finds storage imported as a value, and allows type-only imports and the store\'s other names', () => {
    const f = 'packages/bdj/src/jvm/natives/x.ts';
    expect(storageImports(f, "import { U8, hold } from '../store';\n")).toEqual(["1: U8 from '../store'"]);
    expect(storageImports(f, "import {\n  hold,\n  allocate as a,\n} from '../store';\n")).toEqual(["1: allocate from '../store'"]);
    expect(storageImports(f, "import { hold, setHolder, heapStats, afterSweep, registerClass } from '../store';\n")).toEqual([]);
    expect(storageImports(f, "import type { Block } from '../block';\nimport { type Collector, type RootSource } from '../collector';\n")).toEqual([]);
    expect(storageImports(f, "import { HEADER_BYTES } from '../block';\n")).toEqual(["1: HEADER_BYTES from '../block'"]);
    expect(storageImports(f, "import { HEAP_TOP } from '../native/layout';\n")).toEqual(["1: HEAP_TOP from '../native/layout'"]);
    expect(storageImports('packages/bdj-classlib/intrinsics/y.ts', "import { SLOT_BYTES } from '@seikou/bdj/jvm/native/layout';\n")).toEqual(["1: SLOT_BYTES from '@seikou/bdj/jvm/native/layout'"]);
    expect(storageImports(f, "import layout from '../../../native/layout.json';\n")).toEqual(["1: layout from '../../../native/layout.json'"]);
    expect(storageImports(f, "import { sections } from '../../../native/layout.json';\n")).toEqual(["1: sections from '../../../native/layout.json'"]);
    expect(storageImports(f, "const x = 1;\nimport * as S from '../store';\n")).toEqual(["2: * as S from '../store'"]);
    expect(storageImports(f, "export { I32 } from '../store';\n")).toEqual(["1: I32 from '../store'"]);
    expect(storageImports('packages/bdj-classlib/intrinsics/y.ts', "import { F64 } from '@seikou/bdj/jvm/store';\n")).toEqual(["1: F64 from '@seikou/bdj/jvm/store'"]);
    // another module's names, and comments, are not imports of the storage
    expect(storageImports(f, "import { U8 } from '../other';\n// import { U8 } from '../store';\n")).toEqual([]);
  });

  it('the layout\'s directory may import the storage, and nothing beside it', () => {
    expect(allowed('packages/bdj/src/jvm/native/layout.ts')).toBe(true);
    expect(allowed('packages/bdj/src/jvm/native/driver.ts')).toBe(true);
    expect(allowed('packages/bdj/src/jvm/natives/lang.ts')).toBe(false);
    expect(allowed('packages/bdj/src/jvm/native.ts')).toBe(false);
  });

  it('only the allowed files import the storage', () => {
    const files = CONVERTED.flatMap(sources).filter((f) => !allowed(f));
    const found: string[] = [];
    for (const f of files) for (const v of storageImports(f, readFileSync(join(ROOT, f), 'utf8'))) found.push(`${f}:${v}`);
    expect(found).toEqual([]);
  });

  it('the verifier knows nothing of the block: no import of block.ts, store.ts or the layout, a type included', () => {
    const dir = 'packages/bdj/src/jvm/verify';
    const files = sources(dir);
    expect(files.length).toBeGreaterThanOrEqual(4);
    expect(files.every((f) => !allowed(f))).toBe(true);
    const found: string[] = [];
    for (const f of files) {
      const text = stripComments(readFileSync(join(ROOT, f), 'utf8'), true);
      const statement = /\b(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
      for (let m = statement.exec(text); m !== null; m = statement.exec(text)) {
        const mod = moduleOf(f, m[1] ?? m[2]!);
        if (mod !== null && STORAGE_MODULES.has(mod)) found.push(`${f}: ${m[1] ?? m[2]}`);
      }
    }
    expect(found).toEqual([]);
    // the rule sees a type-only import, which the storage rule lets pass
    expect(storageImports(`${dir}/x.ts`, "import type { Block } from '../block';\n")).toEqual([]);
    expect(moduleOf(`${dir}/x.ts`, '../block')).toBe('packages/bdj/src/jvm/block');
    expect(STORAGE_MODULES.has(moduleOf(`${dir}/x.ts`, '../native/layout')!) && STORAGE_MODULES.has(moduleOf(`${dir}/x.ts`, '../store')!)).toBe(true);
  });

  it('the frames rule finds reads of frames (dotted, string-keyed, destructured), and not comments, strings, declarations or longer names', () => {
    expect(framesReads('const n = t.frames.length;\nconst f = ctx.thread.frames;\nconst g = t?.frames ?? [];\n').map((r) => r.line)).toEqual([1, 2, 3]);
    expect(framesReads('// t.frames\n/* t.frames */\nconst s = "t.frames";\nreadonly frames: Frame[] = [];\nx.framesPresented++;\n')).toEqual([]);
    // a string-keyed read, either quote, and a destructuring
    expect(framesReads("const f = t['frames'];\n").map((r) => r.line)).toEqual([1]);
    expect(framesReads('const f = t[ "frames" ].length;\n').map((r) => r.line)).toEqual([1]);
    expect(framesReads('const { frames } = t;\n').map((r) => r.line)).toEqual([1]);
    expect(framesReads('const { values, frames: fs } = ctx.thread;\nlet { id, frames } = t;\n').map((r) => r.line)).toEqual([1, 2]);
    // an object literal with a frames key, a comparison and a key named in a comment are not reads
    expect(framesReads("const o = { frames: [] };\nif (a == b) {}\n// t['frames']\nconst k = 'frames';\n")).toEqual([]);
    expect(allowed('packages/bdj/src/jvm/native/frames.ts') && framesAllowed('packages/bdj/src/jvm/native/frames.ts')).toBe(true);
    expect(framesAllowed('packages/bdj/src/jvm/natives/lang.ts')).toBe(false);
    expect(framesAllowed('packages/bdj/src/jvm/jvm.ts')).toBe(false);
  });

  it('nothing outside the interpreter, the scheduler and jvm/native/ reads a thread\'s frames', () => {
    const files = CONVERTED.flatMap(sources).filter((f) => !framesAllowed(f));
    const found: string[] = [];
    for (const f of files) for (const r of framesReads(readFileSync(join(ROOT, f), 'utf8'))) found.push(`${f}:${r.line}: ${r.text}`);
    expect(found).toEqual([]);
  });

  it('converted files reach Java objects only through object.ts', () => {
    const files = CONVERTED.flatMap(sources).filter((f) => !allowed(f));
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
