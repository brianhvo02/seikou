/*
 * Original code for Seikou: the block's layout file and the two files generated from it stay in step.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generate, type Layout } from '../../tools/bdj-native/gen-layout';

const ROOT = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8');
const layout = (): Layout => JSON.parse(read('packages/bdj/native/layout.json')) as Layout;

describe('the native layout', () => {
  it('the committed layout.h and layout.ts are what the generator writes from layout.json', () => {
    const out = generate(layout());
    expect(out.header).toBe(read('packages/bdj/native/layout.h'));
    expect(out.module).toBe(read('packages/bdj/src/jvm/native/layout.ts'));
  });

  it('the generator\'s check mode passes over the committed files', () => {
    const tsx = resolve(ROOT, 'node_modules/.bin/tsx');
    const run = (): string => execFileSync(tsx, ['tools/bdj-native/gen-layout.ts', '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(run).not.toThrow();
  });

  it('refuses overlapping fields, misaligned fields and repeated names', () => {
    const overlap = layout();
    overlap.sections[1]!.entries[1] = { name: 'HEAP_USED', offset: 10, bytes: 4, doc: 'x.' };
    expect(() => generate(overlap)).toThrow(/overlap|align/);
    const twice = layout();
    twice.sections[0]!.entries.push({ name: 'HEAP_TOP', value: 1, doc: 'x.' });
    expect(() => generate(twice)).toThrow(/HEAP_TOP/);
  });

  it('the header and the bitmaps\' place agree', () => {
    const entries = layout().sections.flatMap((s) => s.entries);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const heads = byName.get('HEAP_HEADS')!;
    expect(heads.bytes).toBe(4 * byName.get('SIZE_CLASS_COUNT')!.value!);
    expect(heads.offset! + heads.bytes!).toBe(byName.get('HEAP_HEADER_BYTES')!.value);
    expect(byName.get('HEAP_TOP')!.offset).toBe(byName.get('BLOCK_RESERVED_BYTES')!.value);
    expect(byName.get('HEAP_HEADER_BYTES')!.value! % 8).toBe(0);
  });
});
