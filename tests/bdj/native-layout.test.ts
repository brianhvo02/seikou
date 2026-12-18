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
import { generate, layoutVersion, type Layout } from '../../tools/bdj-native/gen-layout';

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

  it('the layout\'s version is computed: any number changes it, a description does not, and no entry may take its name', () => {
    const base = layoutVersion(layout());
    const moved = layout();
    moved.sections[1]!.entries[0]!.offset = 4096;
    expect(layoutVersion(moved)).not.toBe(base);
    const resized = layout();
    resized.sections[0]!.entries[2]!.value = 512;
    expect(layoutVersion(resized)).not.toBe(base);
    const reworded = layout();
    reworded.sections[1]!.entries[0]!.doc = 'Reworded.';
    reworded.about = 'Reworded.';
    expect(layoutVersion(reworded)).toBe(base);
    expect(generate(layout()).header).toContain(`#define BDJ_LAYOUT_VERSION 0x${base.toString(16).padStart(8, '0')}u`);
    const taken = layout();
    taken.sections[0]!.entries.push({ name: 'LAYOUT_VERSION', value: 1, doc: 'x.' });
    expect(() => generate(taken)).toThrow(/LAYOUT_VERSION/);
  });

  it('C_CALL_COUNT is one more than the highest call number, and the generator refuses one that is not', () => {
    const entries = layout().sections.flatMap((s) => s.entries);
    const calls = entries.filter((e) => e.name.startsWith('C_CALL_') && e.name !== 'C_CALL_COUNT');
    const count = entries.find((e) => e.name === 'C_CALL_COUNT');
    expect(count?.value).toBe(Math.max(...calls.map((e) => e.value!)) + 1);
    const stale = layout();
    stale.sections.find((s) => s.entries.some((e) => e.name === 'C_CALL_COUNT'))!.entries.find((e) => e.name === 'C_CALL_COUNT')!.value! += 1;
    expect(() => generate(stale)).toThrow(/C_CALL_COUNT/);
  });

  it('the header and the bitmaps\' place agree', () => {
    const entries = layout().sections.flatMap((s) => s.entries);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const heads = byName.get('HEAP_HEADS')!;
    expect(heads.bytes).toBe(4 * byName.get('SIZE_CLASS_COUNT')!.value!);
    const area = byName.get('NATIVE_AREA')!;
    const arena = byName.get('STREAM_ARENA')!;
    const inflaters = byName.get('INFLATERS')!;
    // the C module's area follows the header's words (the allocator's, then the tables'), at the next multiple of 64,
    // the stream arena follows it, the inflaters' table follows that, and the bitmaps follow the table
    const header = layout().sections.find((s) => s.name === 'heap header')!.entries
      .filter((e) => e.offset !== undefined && e.name !== 'NATIVE_AREA' && e.name !== 'STREAM_ARENA' && e.name !== 'INFLATERS');
    const wordsEnd = Math.max(...header.map((e) => e.offset! + e.bytes!));
    expect(wordsEnd).toBeGreaterThanOrEqual(heads.offset! + heads.bytes!);
    expect(area.offset).toBe(Math.ceil(wordsEnd / 64) * 64);
    expect(area.bytes).toBe(byName.get('NATIVE_AREA_BYTES')!.value);
    expect(arena.offset).toBe(area.offset! + area.bytes!);
    expect(arena.bytes).toBe(byName.get('STREAM_ARENA_BYTES')!.value);
    expect(arena.bytes).toBe(byName.get('STREAM_SLOTS')!.value! * byName.get('STREAM_SLOT_BYTES')!.value!);
    expect(arena.offset! % 8 + byName.get('STREAM_SLOT_BYTES')!.value! % 8).toBe(0);
    expect(inflaters.offset).toBe(arena.offset! + arena.bytes!);
    expect(inflaters.bytes).toBe(byName.get('INFLATER_ENTRIES')!.value! * byName.get('INFLATER_ENTRY_BYTES')!.value!);
    expect(inflaters.offset! + inflaters.bytes!).toBe(byName.get('HEAP_HEADER_BYTES')!.value);
    expect(area.offset! % 16).toBe(0);
    expect(byName.get('HEAP_HEADER_BYTES')!.value! % 16).toBe(0);
    expect(byName.get('HEAP_TOP')!.offset).toBe(byName.get('BLOCK_RESERVED_BYTES')!.value);
    expect(byName.get('HEAP_HEADER_BYTES')!.value! % 8).toBe(0);
  });
});
